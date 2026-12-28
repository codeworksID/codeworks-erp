/**
 * Updater status state machine (design D11, plan global-ready).
 *
 * Contract this file relies on (src/main/updater.ts):
 *   getUpdateStatus(): { ok: true; state: 'disabled' | 'idle' | 'checking' |
 *     'downloading' | 'ready' | 'error'; version: string | null }
 *     The `updates:getStatus` answer, read from module state.
 *   installUpdate(): { ok: true } |
 *     { ok: false; code: 'UPDATE_NOT_READY'; message: 'No update is ready to install' }
 *     The `updates:install` answer. When ready it answers { ok: true } at
 *     once and calls `quitAndInstall(false, true)` on the updater given to
 *     initUpdater 250 ms later (setTimeout), exactly once.
 *   resetUpdaterStateForTests(): void
 *     Back to { state: 'disabled', version: null } with no updater held.
 *   UpdaterLike gains `quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void`.
 *   initUpdater (existing) sets the state: not configured or staged-rollout
 *   skipped -> 'disabled'; then the electron-updater events map as
 *   checking-for-update -> checking, update-available -> downloading,
 *   download-progress -> downloading, update-downloaded(info) -> ready with
 *   version = info.version, update-not-available -> idle, error -> error.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => '/tmp/erp-updater-status-test' },
}))

vi.mock('electron-updater', () => {
  const proxyAutoUpdater = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Real autoUpdater should never be reached in tests')
      },
    }
  )
  return { autoUpdater: proxyAutoUpdater, default: { autoUpdater: proxyAutoUpdater } }
})

const SILENT_LOG = { info() {}, warn() {}, error() {}, debug() {} }
const NOT_READY = {
  ok: false,
  code: 'UPDATE_NOT_READY',
  message: 'No update is ready to install',
}

/** A fake electron-updater that lets the test fire its events. */
function makeFake() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const quitAndInstall = vi.fn((_isSilent: boolean, _isForceRunAfter: boolean) => {})
  const fake = {
    setFeedURL: vi.fn(),
    checkForUpdates: vi.fn(async () => null),
    autoInstallOnAppQuit: true,
    autoDownload: true,
    allowDowngrade: true,
    verifyUpdateCodeSignature: null as
      | ((publishers: string[], path: string) => Promise<string | null>)
      | null,
    on(event: string, listener: (...args: unknown[]) => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
    },
    quitAndInstall,
  }
  const emit = (event: string, ...args: unknown[]) => {
    for (const listener of listeners.get(event) ?? []) listener(...args)
  }
  return { fake, emit, quitAndInstall }
}

async function init(
  fake: ReturnType<typeof makeFake>['fake'],
  env: { owner: string; repo: string; percent: string }
) {
  const updater = await import('../src/main/updater')
  updater.initUpdater({
    autoUpdater: fake,
    log: SILENT_LOG,
    sendToRenderer: () => {},
    env: {
      GITHUB_REPO_OWNER: env.owner,
      GITHUB_REPO_NAME: env.repo,
      UPDATE_STAGED_PERCENT: env.percent,
    },
    expectedPublisher: 'CodeWorks',
    packaged: false,
    defaultOsVerifier: async () => null,
  })
  return updater
}

const CONFIGURED = { owner: 'codeworks', repo: 'erp-desktop', percent: '100' }

beforeEach(async () => {
  const updater = await import('../src/main/updater')
  updater.resetUpdaterStateForTests()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('getUpdateStatus', () => {
  it('is disabled before initUpdater runs', async () => {
    const updater = await import('../src/main/updater')
    expect(updater.getUpdateStatus()).toEqual({ ok: true, state: 'disabled', version: null })
  })

  it('stays disabled when no feed is configured', async () => {
    const { fake, emit } = makeFake()
    const updater = await init(fake, { owner: '', repo: 'erp-desktop', percent: '100' })
    expect(fake.checkForUpdates).not.toHaveBeenCalled()
    expect(updater.getUpdateStatus()).toEqual({ ok: true, state: 'disabled', version: null })
    // No listeners were attached, so events cannot move it.
    emit('update-downloaded', { version: '1.4.0' })
    expect(updater.getUpdateStatus()).toEqual({ ok: true, state: 'disabled', version: null })
  })

  it('stays disabled when the staged rollout skips this launch', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const { fake } = makeFake()
    // dice = 0.5 * 100 = 50 > 0 percent -> skipped.
    const updater = await init(fake, { ...CONFIGURED, percent: '0' })
    expect(fake.checkForUpdates).not.toHaveBeenCalled()
    expect(updater.getUpdateStatus()).toEqual({ ok: true, state: 'disabled', version: null })
  })

  it('follows the updater events', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { fake, emit } = makeFake()
    const updater = await init(fake, CONFIGURED)
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(1)

    emit('checking-for-update')
    expect(updater.getUpdateStatus()).toEqual({ ok: true, state: 'checking', version: null })
    emit('update-available', { version: '1.4.0' })
    expect(updater.getUpdateStatus()).toEqual({ ok: true, state: 'downloading', version: null })
    emit('download-progress', { percent: 42 })
    expect(updater.getUpdateStatus()).toEqual({ ok: true, state: 'downloading', version: null })
    emit('update-downloaded', { version: '1.4.0' })
    expect(updater.getUpdateStatus()).toEqual({ ok: true, state: 'ready', version: '1.4.0' })
  })

  it('maps update-not-available to idle and error to error', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { fake, emit } = makeFake()
    const updater = await init(fake, CONFIGURED)
    emit('checking-for-update')
    emit('update-not-available', { version: '1.0.0' })
    expect(updater.getUpdateStatus()).toEqual({ ok: true, state: 'idle', version: null })
    emit('checking-for-update')
    emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'))
    expect(updater.getUpdateStatus()).toEqual({ ok: true, state: 'error', version: null })
  })
})

describe('installUpdate', () => {
  it('answers UPDATE_NOT_READY and never installs while not ready', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { fake, emit, quitAndInstall } = makeFake()
    const updater = await init(fake, CONFIGURED)
    expect(updater.installUpdate()).toEqual(NOT_READY)
    emit('checking-for-update')
    emit('update-available', { version: '1.4.0' })
    expect(updater.installUpdate()).toEqual(NOT_READY)
    vi.advanceTimersByTime(1_000)
    expect(quitAndInstall).not.toHaveBeenCalled()
  })

  it('answers UPDATE_NOT_READY when the updater is disabled', async () => {
    const updater = await import('../src/main/updater')
    expect(updater.installUpdate()).toEqual(NOT_READY)
  })

  it('answers ok when ready and calls quitAndInstall(false, true) once, 250 ms later', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { fake, emit, quitAndInstall } = makeFake()
    const updater = await init(fake, CONFIGURED)
    emit('update-downloaded', { version: '1.4.0' })

    expect(updater.installUpdate()).toEqual({ ok: true })
    vi.advanceTimersByTime(249)
    expect(quitAndInstall).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(quitAndInstall).toHaveBeenCalledTimes(1)
    expect(quitAndInstall).toHaveBeenCalledWith(false, true)
    vi.advanceTimersByTime(10_000)
    expect(quitAndInstall).toHaveBeenCalledTimes(1)
  })
})
