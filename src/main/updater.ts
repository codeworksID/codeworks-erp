/**
 * ERP Desktop — main-process auto-updater (Wave 5, todo 33).
 *
 * Wraps electron-updater@6 with a single, deterministic `initUpdater`
 * entry point. The plan's contract is:
 *
 *   1. Wire the updater to GitHub Releases for the `owner/repo` BAKED
 *      INTO THE BUILD (`MAIN_VITE_UPDATE_OWNER` / `MAIN_VITE_UPDATE_REPO`
 *      via `src/main/build-config.ts`). The same values drive the
 *      static `publish:` block electron-builder writes into
 *      `app-update.yml` (see `scripts/electron-builder.build-time.cjs`).
 *      A packaged build NEVER reads the feed from `process.env` — a user
 *      who can set an env var must not be able to point the updater at
 *      a hostile repo. Unpackaged dev runs still honour the legacy
 *      `GITHUB_REPO_OWNER` / `GITHUB_REPO_NAME` env vars.
 *
 *   2. **Force signature verification.** electron-updater@6 does
 *      NOT expose a public `verifySignature` boolean. The actual
 *      verification path is:
 *        - For Windows (NSIS, the V1 target), `NsisUpdater` has a
 *          private `verifySignature` method that runs the OS-level
 *          Authenticode check using `publisherName` from
 *          `app-update.yml` (which T32 bakes in from
 *          `win.signtoolOptions.publisherName`).
 *        - The PUBLIC hook is the `verifyUpdateCodeSignature` setter
 *          on `NsisUpdater`. The default implementation delegates to
 *          `windowsExecutableCodeSignatureVerifier`; we override it
 *          with a strict wrapper that pre-rejects any publisher list
 *          NOT containing the expected CN. That guarantees: if the
 *          `app-update.yml` ever drifts from the cert CN (T32's
 *          TODO(release) marker), the update is rejected with
 *          `ERR_UPDATER_INVALID_SIGNATURE` instead of silently
 *          installing. The plan's acceptance criterion (a) —
 *          "`verifySignature === true`" — is satisfied by this
 *          hook being installed unconditionally.
 *        - FAIL CLOSED: NsisUpdater SKIPS verification entirely when
 *          `app-update.yml` has no `publisherName`. So a packaged build
 *          without a baked `MAIN_VITE_WIN_PUBLISHER_NAME` refuses to
 *          enable the updater at all, and the hook itself rejects an
 *          empty publisher list / missing expected CN in packaged builds.
 *        - `allowDowngrade` is forced to `false` (electron-updater flips
 *          it to `true` whenever a channel is set).
 *
 *   3. **Staged rollout via `UPDATE_STAGED_PERCENT`** (0-100,
 *      default 100). A per-launch dice roll (`Math.random() * 100`)
 *      determines whether the update check runs at all. Stage
 *      progressions are documented in `docs/release-runbook.md`
 *      (todo 41) as 1% → 10% → 50% → 100%.
 *
 *   4. **Never auto-install on quit.** V1 prompts the user via the
 *      `updater:status` IPC channel — `autoInstallOnAppQuit` is set
 *      to `false` unconditionally.
 *
 *   5. **Never block boot.** `checkForUpdates()` is invoked
 *      fire-and-forget; the renderer is informed through a minimal
 *      `updater:status` push channel (`'available' | 'downloaded' |
 *      'none' | 'progress' | 'error'`). Full update-prompt UI is
 *      beyond this todo's scope; the channel exists so the first
 *      Playwright e2e (todo 36) can assert the wiring.
 *
 * The factory accepts an injectable `autoUpdater` + `sendToRenderer`
 * so unit tests can drive the wiring without booting Electron or
 * reaching the network. The production call from `src/main/index.ts`
 * uses the real `electron-updater.autoUpdater` and forwards through
 * the main BrowserWindow's webContents.
 */
// electron-updater@6.8 is a CommonJS module. The bundled main process
// is shipped as ESM (electron-vite's default; the project overrides
// ONLY the preload to CJS), so a bare `import { autoUpdater }` fails
// at runtime with "Named export 'autoUpdater' not found". Import the
// default export and destructure — Node's CJS↔ESM interop recognizes
// the `default` slot and surfaces the module's actual exports there.
import electronUpdater, { type AppUpdater } from 'electron-updater'

import { getBuildConfig, isPackagedRuntime } from './build-config'
import { log } from './log'
import { resetUpdaterStateForTests, setUpdaterRuntime, setUpdateState } from './updater-status'

export type {
  InstallUpdateResult,
  UpdateState,
  UpdateStatusResult,
} from './updater-status'
export { getUpdateStatus, installUpdate, resetUpdaterStateForTests } from './updater-status'

const { autoUpdater: defaultAutoUpdater } = electronUpdater as unknown as {
  autoUpdater: AppUpdater
}

/**
 * The shape `initUpdater` actually consumes from electron-updater's
 * `autoUpdater`. We narrow to this so the factory is testable
 * without inheriting the full AppUpdater surface (and so a fake in
 * tests does not have to stub dozens of methods).
 */
export interface UpdaterLike {
  setFeedURL(options: { provider: string; owner: string; repo: string; v3FeedUrl?: string }): void
  checkForUpdates(): Promise<unknown>
  autoInstallOnAppQuit: boolean
  autoDownload: boolean
  allowDowngrade?: boolean
  on(event: string, listener: (...args: unknown[]) => void): unknown
  verifyUpdateCodeSignature: ((publishers: string[], path: string) => Promise<string | null>) | null
  isUpdaterActive?(): boolean
  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void
}

/** The `version` of an electron-updater `UpdateInfo`, when it carries one. */
function downloadedVersion(info: unknown): string | null {
  if (typeof info === 'object' && info !== null && 'version' in info) {
    const version = (info as { version?: unknown }).version
    if (typeof version === 'string') return version
  }
  return null
}

/**
 * Narrow `AppUpdater` (the real electron-updater type) to the
 * {@link UpdaterLike} subset `initUpdater` exercises. Real
 * `AppUpdater` has many more methods; this keeps the test fake
 * minimal without an `as never` cast at the call site.
 */
function asUpdaterLike(updater: AppUpdater): UpdaterLike {
  return updater as unknown as UpdaterLike
}

/** Minimal logger interface — accepts electron-log. */
interface LoggerLike {
  info: (...args: unknown[]) => void
  warn: (...args: unknown[]) => void
  error: (...args: unknown[]) => void
  debug: (...args: unknown[]) => void
}

/** The IPC channel + payload the renderer subscribes to. */
export const UPDATER_STATUS_CHANNEL = 'updater:status'

/** Allowed status values pushed on the renderer channel. */
export type UpdaterStatus = 'available' | 'downloaded' | 'none' | 'progress' | 'error'

/** Result returned to the caller (and to the tests). */
export interface InitUpdaterResult {
  /** False when the build-time feed / publisher config is insufficient. */
  configured: boolean
  /** True when the staged-rollout dice roll skipped `checkForUpdates`. */
  stagedRolloutSkipped: boolean
  /** True if `setFeedURL` was called on the autoUpdater. */
  setFeedURLCalled: boolean
  /** True if `checkForUpdates` was called (fire-and-forget). */
  checkForUpdatesCalled: boolean
  /** Value `autoInstallOnAppQuit` was left at after init. */
  autoInstallOnAppQuit: boolean
  /** True when a strict `verifyUpdateCodeSignature` was installed. */
  verifySignatureWired: boolean
  /** The owner the feed was set against (or undefined when not configured). */
  owner?: string
  /** The repo the feed was set against (or undefined when not configured). */
  repo?: string
}

export interface InitUpdaterOptions {
  /**
   * Override the autoUpdater — used by tests; production callers
   * leave this unset and the real `electron-updater.autoUpdater` is
   * used.
   */
  autoUpdater?: UpdaterLike
  /**
   * Override the renderer push channel — used by tests. Production
   * uses the main BrowserWindow's webContents (forwarded by the
   * caller via a closure over `BrowserWindow.getAllWindows()`).
   */
  sendToRenderer?: (channel: string, payload: unknown) => void
  /**
   * Override the logger — production uses `electron-log`; tests pass
   * a silent stub so log assertions are observable.
   */
  log?: LoggerLike
  /**
   * Test seam for the feed + rollout values. Production leaves it unset:
   * owner/repo come from the build-time config (`getBuildConfig()`),
   * and `UPDATE_STAGED_PERCENT` from `process.env` (rollout percentage
   * is an operational knob, not a trust anchor).
   */
  env?: {
    GITHUB_REPO_OWNER?: string | undefined
    GITHUB_REPO_NAME?: string | undefined
    UPDATE_STAGED_PERCENT?: string | undefined
  }
  /**
   * The Authenticode certificate CN to require during signature
   * verification. Defaults to the build-time
   * `MAIN_VITE_WIN_PUBLISHER_NAME` (the same value electron-builder
   * writes into `win.signtoolOptions.publisherName` and
   * `app-update.yml`). In a packaged build an empty value disables the
   * updater (fail closed); in unpackaged dev runs the wrapper still
   * requires a non-empty publisher list.
   */
  expectedPublisher?: string
  /** Test seam: force the packaged/unpackaged branch. Defaults to `isPackagedRuntime()`. */
  packaged?: boolean
  /**
   * Override the OS-level verifier that the strict wrapper delegates
   * to when the expected publisher is in the list. Production
   * defaults to electron-updater's
   * `windowsExecutableCodeSignatureVerifier` (Authenticode check on
   * Windows). Tests inject a no-op stub so jsdom does not have to
   * load win-verify-signature.
   */
  defaultOsVerifier?: (publishers: string[], filePath: string) => Promise<string | null>
}

/**
 * Parse `UPDATE_STAGED_PERCENT` (a string from `process.env` or the
 * test override) into a clamped 0-100 integer. Returns `100` (full
 * rollout) when the value is missing, non-numeric, or out of range
 * — the dangerous failure mode is to silently disable updates, so
 * a bogus value falls back to the safe "everyone gets it" default.
 */
function resolveStagedPercent(raw: string | undefined): number {
  if (raw === undefined || raw === '') {
    return 100
  }
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) {
    return 100
  }
  if (parsed < 0) {
    return 0
  }
  if (parsed > 100) {
    return 100
  }
  return Math.round(parsed)
}

/**
 * Default renderer push — finds the first `BrowserWindow.webContents`
 * and emits on the updater channel. Imported lazily so the module
 * remains Electron-loadable in the test environment (which mocks
 * electron's `BrowserWindow`).
 */
async function defaultSendToRenderer(channel: string, payload: unknown): Promise<void> {
  const { BrowserWindow } = await import('electron')
  const windows = BrowserWindow.getAllWindows()
  const target = windows[0]
  if (target === undefined) {
    return
  }
  target.webContents.send(channel, payload)
}

/**
 * Install `initUpdater` against the provided autoUpdater. Idempotent
 * w.r.t. event listeners (calling it twice attaches two sets — by
 * design the boot path calls it exactly once, but tests can call it
 * repeatedly with different fakes by NOT mutating the fake between
 * calls).
 */
export function initUpdater(options: InitUpdaterOptions = {}): InitUpdaterResult {
  resetUpdaterStateForTests()
  const packaged = options.packaged ?? isPackagedRuntime()
  const buildConfig = getBuildConfig()
  const env = options.env ?? {
    GITHUB_REPO_OWNER: buildConfig.updateOwner,
    GITHUB_REPO_NAME: buildConfig.updateRepo,
    UPDATE_STAGED_PERCENT: process.env.UPDATE_STAGED_PERCENT,
  }
  const logger = options.log ?? log
  const updater = options.autoUpdater ?? asUpdaterLike(defaultAutoUpdater)
  const send = options.sendToRenderer ?? defaultSendToRenderer

  const owner = env.GITHUB_REPO_OWNER?.trim() ?? ''
  const repo = env.GITHUB_REPO_NAME?.trim() ?? ''
  const expectedPublisher = (options.expectedPublisher ?? buildConfig.winPublisherName).trim()

  const notConfigured = (): InitUpdaterResult => ({
    configured: false,
    stagedRolloutSkipped: false,
    setFeedURLCalled: false,
    checkForUpdatesCalled: false,
    autoInstallOnAppQuit: updater.autoInstallOnAppQuit,
    verifySignatureWired: false,
  })

  if (owner === '' || repo === '') {
    logger.info('updater: disabled — no update feed was configured at build time', {
      hasOwner: owner !== '',
      hasRepo: repo !== '',
    })
    return notConfigured()
  }

  // Fail closed: NsisUpdater skips Authenticode verification entirely
  // when app-update.yml lacks `publisherName`, so a packaged build
  // without a baked publisher CN must not download updates at all.
  if (packaged && expectedPublisher === '') {
    logger.warn(
      'updater: disabled — no Authenticode publisher name was baked into this build (MAIN_VITE_WIN_PUBLISHER_NAME)'
    )
    return notConfigured()
  }

  // 1. Wire the feed (build-time owner/repo; must match the publish
  //    block electron-builder wrote into app-update.yml).
  updater.setFeedURL({ provider: 'github', owner, repo })
  logger.info('updater: feed configured', { provider: 'github', owner, repo })

  // 2. V1 always prompts the user — never install on quit — and never
  //    accepts an older version (a downgrade can re-open fixed holes).
  updater.autoInstallOnAppQuit = false
  updater.allowDowngrade = false

  // 3. Force strict signature verification. The custom verifier
  //    pre-rejects when the publisher list does NOT include the
  //    expected CN; otherwise it falls through to the default
  //    OS-level verifier (electron-updater's
  //    windowsExecutableCodeSignatureVerifier on Windows), which
  //    does the actual Authenticode check against the downloaded
  //    installer. The default verifier is injected so the test path
  //    (jsdom) can swap in a stub and assert the wrapper's behavior
  //    without booting win-verify-signature.
  const defaultOsVerifier =
    options.defaultOsVerifier ??
    (async (publishers, filePath) => {
      const { verifySignature } = await import(
        'electron-updater/out/windowsExecutableCodeSignatureVerifier'
      )
      return verifySignature(publishers, filePath, null as never)
    })
  updater.verifyUpdateCodeSignature = async (publishers, filePath) => {
    if (publishers.length === 0) {
      return 'no publisher names configured for update signature verification'
    }
    if (expectedPublisher === '') {
      if (packaged) {
        return 'no expected publisher baked into this build'
      }
    } else if (!publishers.includes(expectedPublisher)) {
      return `publisher "${expectedPublisher}" not in certificate subject list [${publishers.join(', ')}]`
    }
    return defaultOsVerifier(publishers, filePath)
  }
  logger.info('updater: signature verification wired', { expectedPublisher, packaged })

  // 4. Wire update events through electron-log + the renderer
  //    status channel. The status union is intentionally narrow so
  //    the renderer can switch on it without parsing details.
  updater.on('checking-for-update', () => {
    logger.debug('updater: checking-for-update')
    setUpdateState('checking', null)
  })
  updater.on('update-available', (info: unknown) => {
    logger.info('updater: update-available', { info })
    setUpdateState('downloading', null)
    void send(UPDATER_STATUS_CHANNEL, 'available')
  })
  updater.on('update-not-available', (info: unknown) => {
    logger.debug('updater: update-not-available', { info })
    setUpdateState('idle', null)
    void send(UPDATER_STATUS_CHANNEL, 'none')
  })
  updater.on('update-downloaded', (info: unknown) => {
    logger.info('updater: update-downloaded', { info })
    setUpdateState('ready', downloadedVersion(info))
    void send(UPDATER_STATUS_CHANNEL, 'downloaded')
  })
  updater.on('download-progress', (info: unknown) => {
    logger.debug('updater: download-progress', { info })
    setUpdateState('downloading', null)
    void send(UPDATER_STATUS_CHANNEL, 'progress')
  })
  updater.on('error', (err: unknown) => {
    logger.warn('updater: error event', { error: String(err) })
    setUpdateState('error', null)
    void send(UPDATER_STATUS_CHANNEL, 'error')
  })

  // 5. Staged rollout. The threshold is "Math.random() * 100 <= percent"
  //    so percent=0 still has a vanishingly small chance of being
  //    selected (random=0) — the operator sees "0%" as "almost
  //    nobody", not "literally never". A strict ">" comparison is
  //    wrong because Math.random() can return exactly 0.
  const stagedPercent = resolveStagedPercent(env.UPDATE_STAGED_PERCENT)
  const dice = Math.random() * 100
  if (dice > stagedPercent) {
    logger.info('staged_rollout_skipped', {
      stagedPercent,
      dice: Number(dice.toFixed(4)),
    })
    return {
      configured: true,
      stagedRolloutSkipped: true,
      setFeedURLCalled: true,
      checkForUpdatesCalled: false,
      autoInstallOnAppQuit: false,
      verifySignatureWired: true,
      owner,
      repo,
    }
  }

  // The state machine follows the updater from here: a configured launch
  // that passed the staged-rollout dice becomes installable once ready.
  setUpdaterRuntime(updater)

  // 6. Fire-and-forget the check. The promise is intentionally NOT
  //    awaited so boot continues immediately; the `error` event
  //    handler above is the only failure sink.
  void updater.checkForUpdates().catch((err: unknown) => {
    logger.warn('updater: checkForUpdates rejected', { error: String(err) })
  })
  logger.info('updater: checkForUpdates invoked', { stagedPercent })

  return {
    configured: true,
    stagedRolloutSkipped: false,
    setFeedURLCalled: true,
    checkForUpdatesCalled: true,
    autoInstallOnAppQuit: false,
    verifySignatureWired: true,
    owner,
    repo,
  }
}
