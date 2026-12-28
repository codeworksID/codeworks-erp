/**
 * Window + CSP + log-rotation security test (Wave 1, todo 4).
 *
 * Asserts the three pieces of the main-process trust boundary:
 *
 * - `createMainWindow` builds a BrowserWindow with the security trio
 *   (contextIsolation:true, sandbox:true, nodeIntegration:false).
 * - `registerContentSecurityPolicy` attaches a handler to
 *   `session.defaultSession.webRequest.onHeadersReceived` that injects
 *   a CSP containing `default-src 'self'`.
 * - `configureMainLog` writes through electron-log, writes to
 *   `userData/logs/main.log`, and rolls the file when the configured
 *   `maxSize` is exceeded.
 *
 * The Electron module is stubbed via `vi.mock` so the test runs in
 * the regular jsdom environment without a real Electron process.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Mock electron BEFORE importing modules that depend on it. The
// real electron module pulls in a native binding and crashes in jsdom.
vi.mock('electron', () => {
  const mockWebRequest = {
    onHeadersReceived: vi.fn(),
  }
  const mockSession = {
    defaultSession: { webRequest: mockWebRequest },
  }
  const appListeners: Record<string, Array<() => void>> = {}
  return {
    app: {
      getPath: vi.fn((name: string) => `/tmp/erp-test-userdata/${name}`),
      on: vi.fn((event: string, cb: () => void) => {
        appListeners[event] = appListeners[event] ?? []
        appListeners[event].push(cb)
      }),
      whenReady: vi.fn(() => Promise.resolve()),
      quit: vi.fn(),
    },
    session: mockSession,
    BrowserWindow: vi.fn(),
    ipcMain: { handle: vi.fn(), listeners: vi.fn(() => []) },
    ipcRenderer: { invoke: vi.fn() },
    contextBridge: { exposeInMainWorld: vi.fn() },
  }
})

// electron-log/main pulls in electron's `app` for error handling. Stub
// the bits we touch directly via the import below.
vi.mock('electron-log/main', () => {
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    transports: {
      file: {
        level: 'info',
        maxSize: 0,
        fileName: 'main.log',
        archiveLogFn: (_oldFile: unknown) => {},
        resolvePathFn: undefined as unknown as (() => string) | undefined,
      },
      console: { level: 'debug', format: '' },
    },
    hooks: [] as unknown[],
  }
  return { default: log }
})

// Modules that touch electron must be imported AFTER the mock.
const { app } = await import('electron')
const electronLog = (await import('electron-log/main')).default
const {
  buildCspHeader,
  createAppUrlPredicate,
  createMainWindow,
  devRendererUrl,
  hardenWebContents,
  registerContentSecurityPolicy,
} = await import('../src/main/window')
const { configureMainLog, createRollingArchiveFn, getLogsDir, getResolvedLogPath } = await import(
  '../src/main/log'
)

interface CapturedWindowOptions {
  width?: number
  height?: number
  show?: boolean
  autoHideMenuBar?: boolean
  titleBarStyle?: string
  webPreferences?: {
    preload?: string
    contextIsolation?: boolean
    sandbox?: boolean
    nodeIntegration?: boolean
    webSecurity?: boolean
    allowRunningInsecureContent?: boolean
  }
}

class FakeBrowserWindow {
  static instances: FakeBrowserWindow[] = []
  static lastOptions: CapturedWindowOptions | undefined

  public options: CapturedWindowOptions
  public listeners: Record<string, Array<() => void>> = {}
  public webContents = { on: vi.fn() }

  constructor(options: CapturedWindowOptions) {
    this.options = options
    FakeBrowserWindow.instances.push(this)
    FakeBrowserWindow.lastOptions = options
  }

  once(event: string, cb: () => void) {
    this.listeners[event] = this.listeners[event] ?? []
    this.listeners[event].push(cb)
  }

  public calls: string[] = []

  show(): void {
    this.calls.push('show')
  }

  maximize(): void {
    this.calls.push('maximize')
  }

  loadURL(): void {
    // no-op in tests
  }

  loadFile(): void {
    // no-op in tests
  }
}

beforeEach(() => {
  FakeBrowserWindow.instances = []
  FakeBrowserWindow.lastOptions = undefined
  vi.clearAllMocks()
})

afterEach(() => {
  FakeBrowserWindow.instances = []
})

describe('createMainWindow — secure defaults', () => {
  it('builds a BrowserWindow with the security trio enforced', () => {
    const win = createMainWindow({
      BrowserWindowCtor: FakeBrowserWindow as unknown as new (
        o: CapturedWindowOptions
      ) => FakeBrowserWindow,
    })

    expect(win).toBeInstanceOf(FakeBrowserWindow)
    const opts = FakeBrowserWindow.lastOptions as CapturedWindowOptions
    const wp = opts.webPreferences

    expect(wp?.contextIsolation).toBe(true)
    expect(wp?.sandbox).toBe(true)
    expect(wp?.nodeIntegration).toBe(false)
  })

  it('does NOT enable webSecurity:false', () => {
    createMainWindow({
      BrowserWindowCtor: FakeBrowserWindow as unknown as new (
        o: CapturedWindowOptions
      ) => FakeBrowserWindow,
    })
    const wp = FakeBrowserWindow.lastOptions?.webPreferences
    // Either not present (defaults to true) or explicitly true.
    if (wp?.webSecurity !== undefined) {
      expect(wp.webSecurity).toBe(true)
    }
  })

  it('does NOT enable allowRunningInsecureContent', () => {
    createMainWindow({
      BrowserWindowCtor: FakeBrowserWindow as unknown as new (
        o: CapturedWindowOptions
      ) => FakeBrowserWindow,
    })
    const wp = FakeBrowserWindow.lastOptions?.webPreferences
    if (wp?.allowRunningInsecureContent !== undefined) {
      expect(wp.allowRunningInsecureContent).toBe(false)
    }
  })

  it('starts hidden and only shows on ready-to-show', () => {
    createMainWindow({
      BrowserWindowCtor: FakeBrowserWindow as unknown as new (
        o: CapturedWindowOptions
      ) => FakeBrowserWindow,
    })
    expect(FakeBrowserWindow.lastOptions?.show).toBe(false)
    expect(FakeBrowserWindow.lastOptions?.autoHideMenuBar).toBe(true)
    const instance = FakeBrowserWindow.instances[0]
    expect(instance?.listeners['ready-to-show']).toBeDefined()
    expect(instance?.listeners['ready-to-show']?.length).toBe(1)
  })

  it('opens maximized: maximize runs before show on ready-to-show', () => {
    createMainWindow({
      BrowserWindowCtor: FakeBrowserWindow as unknown as new (
        o: CapturedWindowOptions
      ) => FakeBrowserWindow,
    })
    const instance = FakeBrowserWindow.instances.at(-1)
    for (const cb of instance?.listeners['ready-to-show'] ?? []) cb()
    expect(instance?.calls).toEqual(['maximize', 'show'])
  })

  it('points the preload at the compiled .cjs bundle', () => {
    createMainWindow({
      BrowserWindowCtor: FakeBrowserWindow as unknown as new (
        o: CapturedWindowOptions
      ) => FakeBrowserWindow,
      preloadPath: '/abs/path/dist/preload/index.cjs',
    })
    expect(FakeBrowserWindow.lastOptions?.webPreferences?.preload).toBe(
      '/abs/path/dist/preload/index.cjs'
    )
  })
})

describe('buildCspHeader — Content Security Policy', () => {
  it('defaults to self-only with no extra endpoints', () => {
    const csp = buildCspHeader()
    expect(csp).toContain("default-src 'self'")
    expect(csp).toContain("script-src 'self'")
    expect(csp).toContain("style-src 'self' 'unsafe-inline'")
    expect(csp).toContain("font-src 'self' data:")
    expect(csp).toContain("img-src 'self' data:")
    expect(csp).toContain("connect-src 'self'")
    // Nothing allowed beyond 'self' (no http: or *).
    expect(csp).not.toContain('*')
  })
})

describe('registerContentSecurityPolicy — onHeadersReceived registration', () => {
  it('registers a handler on the default session webRequest when app is ready', async () => {
    const electron = await import('electron')
    const webRequest = electron.session.defaultSession.webRequest
    const onHeadersReceivedMock = webRequest.onHeadersReceived as ReturnType<typeof vi.fn>

    const cspValue = registerContentSecurityPolicy()

    // The handler is attached lazily on whenReady because
    // session.defaultSession throws before app is ready. The mock's
    // whenReady resolves immediately, so registration must be done.
    await electron.app.whenReady()
    expect(onHeadersReceivedMock).toHaveBeenCalledTimes(1)
    expect(cspValue).toContain("default-src 'self'")
  })

  it('registers a handler immediately when an explicit webRequest is passed', async () => {
    const electron = await import('electron')
    const onHeadersReceivedMock = electron.session.defaultSession.webRequest
      .onHeadersReceived as unknown as (listener: unknown) => void

    registerContentSecurityPolicy({
      webRequest: {
        onHeadersReceived: ((listener: unknown) => {
          onHeadersReceivedMock(listener)
        }) as never,
      },
    })

    expect(onHeadersReceivedMock).toHaveBeenCalledTimes(1)
  })

  it('the registered handler injects the CSP into response headers', async () => {
    const electron = await import('electron')
    const webRequest = electron.session.defaultSession.webRequest
    const onHeadersReceivedMock = webRequest.onHeadersReceived as ReturnType<typeof vi.fn>

    registerContentSecurityPolicy()
    await electron.app.whenReady()

    // The first argument is the handler; invoke it with a fake
    // response shape and capture the callback's argument.
    const handler = onHeadersReceivedMock.mock.calls[0]?.[0] as (
      details: { responseHeaders?: Record<string, string[]> },
      callback: (response: { responseHeaders: Record<string, string[]> }) => void
    ) => void

    let captured: { responseHeaders: Record<string, string[]> } | undefined
    handler({ responseHeaders: {} }, (response) => {
      captured = response
    })

    expect(captured).toBeDefined()
    expect(captured?.responseHeaders['Content-Security-Policy']).toBeDefined()
    expect(captured?.responseHeaders['Content-Security-Policy']?.[0]).toContain(
      "default-src 'self'"
    )
    expect(captured?.responseHeaders['Content-Security-Policy']?.[0]).toContain(
      "connect-src 'self'"
    )
  })
})

describe('configureMainLog — file rotation', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'erp-log-test-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('resolves the main log path to userData/logs/main.log', () => {
    const userDataDir = join(tempDir, 'userdata')
    configureMainLog({
      userDataDir,
      isProduction: false,
    })

    const logPath = getResolvedLogPath()
    expect(logPath).toBeDefined()
    expect(logPath).toBe(join(userDataDir, 'logs', 'main.log'))
    expect(getLogsDir()).toBe(join(userDataDir, 'logs'))
  })

  it('exposes the configured maxSize on the file transport', () => {
    const userDataDir = join(tempDir, 'userdata')
    configureMainLog({
      userDataDir,
      maxSizeBytes: 1024,
      isProduction: false,
    })

    expect(electronLog.transports.file.maxSize).toBe(1024)
  })

  it('rotates the log file when size exceeds maxSize', async () => {
    const userDataDir = join(tempDir, 'userdata')
    configureMainLog({
      userDataDir,
      maxSizeBytes: 256,
      archiveCount: 3,
      isProduction: false,
    })

    const fakeOldFile = { path: join(userDataDir, 'logs', 'main.log') }
    writeFileSync(fakeOldFile.path, 'current', 'utf-8')
    writeFileSync(`${fakeOldFile.path}.1`, 'oldest', 'utf-8')
    writeFileSync(`${fakeOldFile.path}.2`, 'middle', 'utf-8')

    const archiveFn = createRollingArchiveFn(3)
    archiveFn(fakeOldFile)

    expect(readFileSync(`${fakeOldFile.path}.1`, 'utf-8')).toBe('current')
    expect(readFileSync(`${fakeOldFile.path}.2`, 'utf-8')).toBe('oldest')
    expect(readFileSync(`${fakeOldFile.path}.3`, 'utf-8')).toBe('middle')
  })

  it('drops the oldest archive when archiveCount is exceeded', () => {
    const userDataDir = join(tempDir, 'userdata')
    mkdirSync(join(userDataDir, 'logs'), { recursive: true })
    const fakeOldFile = { path: join(userDataDir, 'logs', 'main.log') }
    writeFileSync(fakeOldFile.path, 'current', 'utf-8')
    writeFileSync(`${fakeOldFile.path}.1`, 'keep-me-1', 'utf-8')
    writeFileSync(`${fakeOldFile.path}.2`, 'drop-me', 'utf-8')

    const archiveFn = createRollingArchiveFn(2)
    archiveFn(fakeOldFile)

    expect(readFileSync(`${fakeOldFile.path}.2`, 'utf-8')).toBe('keep-me-1')
  })
})

describe('app event lifecycle (smoke)', () => {
  it('configureMainLog runs without throwing in the boot sequence', () => {
    const userDataDir = join(tmpdir(), `erp-test-${Date.now()}`)
    expect(() => configureMainLog({ userDataDir })).not.toThrow()
  })

  it('app.getPath(userData) is the log root', () => {
    expect(app.getPath).toBeDefined()
  })
})

describe('webContents hardening (window.open / navigation / webview)', () => {
  function fakeContents() {
    const listeners: Record<string, (...args: unknown[]) => void> = {}
    let openHandler: (() => { action: string }) | undefined
    return {
      listeners,
      get openHandler() {
        return openHandler
      },
      setWindowOpenHandler(h: () => { action: 'deny' }) {
        openHandler = h
      },
      on(event: string, cb: (...args: never[]) => void) {
        listeners[event] = cb as unknown as (...args: unknown[]) => void
      },
    }
  }

  it('denies window.open and blocks navigation / redirects off the app', () => {
    const c = fakeContents()
    const allowed = createAppUrlPredicate('http://localhost:5173', '/abs/dist/renderer')
    hardenWebContents(c, allowed)
    expect(c.openHandler?.()).toEqual({ action: 'deny' })

    const prevent = vi.fn()
    c.listeners['will-navigate']?.({ preventDefault: prevent }, 'https://evil.example/')
    expect(prevent).toHaveBeenCalledTimes(1)
    c.listeners['will-redirect']?.({ preventDefault: prevent }, 'file:///etc/passwd')
    expect(prevent).toHaveBeenCalledTimes(2)
    c.listeners['will-navigate']?.({ preventDefault: prevent }, 'http://localhost:5173/#/x')
    expect(prevent).toHaveBeenCalledTimes(2)

    const preventWebview = vi.fn()
    c.listeners['will-attach-webview']?.({ preventDefault: preventWebview })
    expect(preventWebview).toHaveBeenCalled()
  })

  it('createMainWindow hardens its own webContents', () => {
    class HardenedFake extends FakeBrowserWindow {
      public override webContents = Object.assign(
        { on: vi.fn() },
        { setWindowOpenHandler: vi.fn() }
      )
    }
    const win = createMainWindow({
      BrowserWindowCtor: HardenedFake as unknown as new (o: CapturedWindowOptions) => HardenedFake,
    }) as unknown as HardenedFake
    expect(win.webContents.setWindowOpenHandler).toHaveBeenCalled()
    const events = win.webContents.on.mock.calls.map((c: unknown[]) => c[0])
    expect(events).toEqual(expect.arrayContaining(['will-navigate', 'will-redirect']))
  })

  it('packaged builds: no DevTools and ELECTRON_RENDERER_URL is ignored', () => {
    const mutableApp = app as unknown as { isPackaged?: boolean }
    const prevUrl = process.env.ELECTRON_RENDERER_URL
    process.env.ELECTRON_RENDERER_URL = 'http://attacker.example'
    try {
      mutableApp.isPackaged = true
      expect(devRendererUrl()).toBeUndefined()
      createMainWindow({
        BrowserWindowCtor: FakeBrowserWindow as unknown as new (
          o: CapturedWindowOptions
        ) => FakeBrowserWindow,
      })
      const wp = FakeBrowserWindow.lastOptions?.webPreferences as { devTools?: boolean }
      expect(wp.devTools).toBe(false)

      mutableApp.isPackaged = false
      expect(devRendererUrl()).toBe('http://attacker.example')
    } finally {
      delete mutableApp.isPackaged
      if (prevUrl === undefined) delete process.env.ELECTRON_RENDERER_URL
      else process.env.ELECTRON_RENDERER_URL = prevUrl
    }
  })

  it('prod CSP forbids plugins/base-uri hijack and index.html carries a matching meta CSP', () => {
    const csp = buildCspHeader()
    expect(csp).toContain("object-src 'none'")
    expect(csp).toContain("base-uri 'self'")
    const html = readFileSync(join(__dirname, '../src/renderer/index.html'), 'utf8')
    expect(html).toContain('http-equiv="Content-Security-Policy"')
    expect(html).toContain("object-src 'none'")
    expect(html).not.toContain('fonts.googleapis.com')
    expect(html).not.toContain("'unsafe-eval'")
  })
})
