/**
 * ERP Desktop — main-process window factory + Content Security Policy.
 *
 * Two exports, both with explicit dependencies so unit tests can run
 * without a live Electron process:
 *
 * - `createMainWindow({ BrowserWindowCtor, preloadPath, ... })` builds
 *   a BrowserWindow with the security trio
 *   (`contextIsolation: true`, `sandbox: true`,
 *   `nodeIntegration: false`) plus a preload path. The window is
 *   hidden until `ready-to-show`, the menu is auto-hidden, and the
 *   renderer is loaded from the dev server URL (when set) or the
 *   built `index.html`.
 * - `registerContentSecurityPolicy({ webRequest })` registers an
 *   `onHeadersReceived` handler that injects a strict CSP on every
 *   response. The renderer may not reach any external endpoint.
 *
 * - `hardenWebContents(contents, isAllowedUrl)` denies `window.open`,
 *   blocks navigation/redirects away from the app, and refuses
 *   `<webview>` attachment. `installAppWideGuards()` applies it to every
 *   webContents ever created, denies all permission requests, and drops
 *   the default application menu in packaged builds.
 *
 * The security trio and CSP are the two halves of the main-process
 * trust boundary. The CSP allows `'self'` only; the window's preload
 * is the only path into the main process; the preload only exposes a
 * narrow typed bridge. The same production CSP is also declared as a
 * `<meta>` tag in `src/renderer/index.html`, because header injection
 * does not cover `file://` loads.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { BrowserWindow as ElectronBrowserWindow } from 'electron'
import { app, BrowserWindow, dialog, Menu, session, type WebRequest } from 'electron'

/**
 * Dev-server URL, honoured ONLY in unpackaged builds. A packaged app
 * ignores `ELECTRON_RENDERER_URL` so an environment variable can never
 * point the trusted window (and its preload bridge) at remote content.
 */
export function devRendererUrl(): string | undefined {
  if (app?.isPackaged) return undefined
  return process.env.ELECTRON_RENDERER_URL || undefined
}

/** Built renderer directory (`dist/renderer`). */
export function rendererDir(): string {
  return join(__dirname, '../renderer')
}

/**
 * Predicate for URLs the app's own windows may navigate to: the dev
 * server origin (unpackaged only) or `file://` URLs inside the built
 * renderer directory.
 */
export function createAppUrlPredicate(
  devUrl: string | undefined = devRendererUrl(),
  dir: string = rendererDir()
): (url: string) => boolean {
  const devOrigin = devUrl ? new URL(devUrl).origin : null
  const fileRoot = pathToFileURL(dir).href.toLowerCase()
  return (url: string) => {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return false
    }
    if (devOrigin !== null && parsed.origin === devOrigin) return true
    if (parsed.protocol !== 'file:' || parsed.host !== '') return false
    const href = parsed.href.toLowerCase()
    return href === fileRoot || href.startsWith(`${fileRoot}/`)
  }
}

/** Structural subset of `WebContents` used by `hardenWebContents`. */
export interface HardenableWebContents {
  setWindowOpenHandler?: (handler: () => { action: 'deny' }) => void
  on: (event: string, listener: (...args: never[]) => void) => unknown
}

/**
 * Lock a webContents down: no popups, no navigation or redirects away
 * from the app, no `<webview>` tags.
 */
export function hardenWebContents(
  contents: HardenableWebContents,
  isAllowedUrl: (url: string) => boolean = createAppUrlPredicate()
): void {
  contents.setWindowOpenHandler?.(() => ({ action: 'deny' }))
  const guard = (event: { preventDefault: () => void }, url: string) => {
    if (!isAllowedUrl(url)) event.preventDefault()
  }
  contents.on('will-navigate', guard as (...args: never[]) => void)
  contents.on('will-redirect', guard as (...args: never[]) => void)
  contents.on('will-attach-webview', ((event: { preventDefault: () => void }) => {
    event.preventDefault()
  }) as (...args: never[]) => void)
}

/**
 * Process-wide guards. Call once, before the first window is created:
 * - every webContents (current and future) gets `hardenWebContents`;
 * - all permission requests/checks (camera, notifications, …) are denied;
 * - packaged builds have no application menu (no DevTools/reload accelerators).
 */
export function installAppWideGuards(): void {
  const isAllowedUrl = createAppUrlPredicate()
  app.on('web-contents-created', (_event, contents) => {
    hardenWebContents(contents as unknown as HardenableWebContents, isAllowedUrl)
    // The renderer arms `beforeunload` while a form has unsaved changes.
    // Electron would then silently refuse to close the window; ask instead.
    contents.on('will-prevent-unload', (event) => {
      const owner = BrowserWindow.fromWebContents(contents)
      const options = {
        type: 'warning' as const,
        buttons: ['Tetap di sini / Stay', 'Tutup tanpa menyimpan / Close without saving'],
        defaultId: 0,
        cancelId: 0,
        title: 'CodeWorks ERP',
        message: 'Ada perubahan yang belum disimpan.',
        detail: 'You have unsaved changes. Close anyway?',
      }
      const choice = owner
        ? dialog.showMessageBoxSync(owner, options)
        : dialog.showMessageBoxSync(options)
      if (choice === 1) event.preventDefault() // preventDefault here = allow the unload
    })
  })
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => {
    callback(false)
  })
  session.defaultSession.setPermissionCheckHandler(() => false)
  if (app.isPackaged) {
    Menu.setApplicationMenu(null)
  }
}

/**
 * The CSP value the application applies to every response. Every
 * directive is `'self'`-only — the renderer cannot load scripts,
 * styles, fonts, images, or connections from anywhere else.
 */
export function buildCspHeader(isDev = false): string {
  if (isDev) {
    return [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
      "style-src 'self' 'unsafe-inline'",
      "font-src 'self' data:",
      "img-src 'self' data:",
      "connect-src 'self' ws: http:",
    ].join('; ')
  }
  // Keep in sync with the <meta> CSP in src/renderer/index.html.
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ')
}

export interface RegisterCspOptions {
  /** Override the webRequest target. Defaults to `session.defaultSession.webRequest`. */
  readonly webRequest?: Pick<WebRequest, 'onHeadersReceived'>
  /** Whether dev server mode is active (defaults to checking process.env.ELECTRON_RENDERER_URL). */
  readonly isDev?: boolean
}

/**
 * Register the Content-Security-Policy header on every response served
 * by the default session. Returns the CSP value so callers (and tests)
 * can verify the exact string applied.
 *
 * Calling twice replaces the previous handler — there is exactly one
 * CSP source of truth per session.
 */
export function registerContentSecurityPolicy(options: RegisterCspOptions = {}): string {
  const isDev = options.isDev ?? Boolean(devRendererUrl())
  const cspValue = buildCspHeader(isDev)

  // `session.defaultSession` throws before app.whenReady() resolves.
  const register = () => {
    const target = options.webRequest ?? session.defaultSession.webRequest
    target.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [cspValue],
        },
      })
    })
  }
  if (options.webRequest !== undefined) {
    register()
  } else {
    app.whenReady().then(register)
  }

  return cspValue
}

export interface CreateMainWindowOptions {
  /** BrowserWindow class to instantiate (defaults to electron.BrowserWindow). */
  readonly BrowserWindowCtor?: new (
    options: BrowserWindowConstructorOptions
  ) => unknown
  /** Path to the compiled preload bundle. */
  readonly preloadPath?: string
  /** Dev-server URL (when set, takes priority over `indexHtmlPath`). */
  readonly rendererUrl?: string
  /** Built renderer entry HTML (used in production). */
  readonly indexHtmlPath?: string
}

/**
 * Subset of `BrowserWindowConstructorOptions` we actually use, typed
 * structurally so test doubles don't need to extend the full class.
 */
interface BrowserWindowConstructorOptions {
  title?: string
  icon?: string
  width?: number
  height?: number
  minWidth?: number
  minHeight?: number
  show?: boolean
  autoHideMenuBar?: boolean
  titleBarStyle?: 'default' | 'hidden' | 'hiddenInset' | 'customButtonsOnHover'
  webPreferences?: {
    preload?: string
    contextIsolation?: boolean
    sandbox?: boolean
    nodeIntegration?: boolean
    webSecurity?: boolean
    allowRunningInsecureContent?: boolean
    devTools?: boolean
    webviewTag?: boolean
  }
}

/**
 * Build a secure main-process BrowserWindow. The security trio
 * (contextIsolation + sandbox + nodeIntegration:false) is enforced on
 * every call — tests assert on it directly.
 */
export function createMainWindow(options: CreateMainWindowOptions = {}): ElectronBrowserWindow {
  const Ctor =
    options.BrowserWindowCtor ??
    (require('electron').BrowserWindow as new (
      o: BrowserWindowConstructorOptions
    ) => unknown)
  const preloadPath = options.preloadPath ?? join(__dirname, '../preload/index.cjs')
  const rendererUrl = options.rendererUrl ?? devRendererUrl()
  const indexHtmlPath = options.indexHtmlPath ?? join(__dirname, '../renderer/index.html')
  // Packaged builds take the taskbar icon from the executable (see
  // electron-builder.yml). Dev runs have no branded executable, so point the
  // window at the PNG in the project root.
  const devIcon =
    app && !app.isPackaged && typeof app.getAppPath === 'function'
      ? join(app.getAppPath(), 'resources', 'icon.png')
      : undefined

  const win = new Ctor({
    title: 'CodeWorks ERP',
    ...(devIcon ? { icon: devIcon } : {}),
    width: 1280,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    titleBarStyle: 'default',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      // No DevTools in packaged builds.
      devTools: !app?.isPackaged,
    },
  }) as ElectronBrowserWindow

  hardenWebContents(
    win.webContents as unknown as HardenableWebContents,
    createAppUrlPredicate(rendererUrl, join(indexHtmlPath, '..'))
  )

  // Open maximized (fills the screen, keeps the taskbar and window
  // controls). Maximize before showing so the window never flashes at its
  // restore size; width/height above remain the size used on "restore".
  win.once('ready-to-show', () => {
    win.maximize()
    win.show()
  })

  if (rendererUrl) {
    void win.loadURL(rendererUrl)
  } else {
    void win.loadFile(indexHtmlPath)
  }

  return win
}
