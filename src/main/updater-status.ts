/**
 * The updater state machine (design D11) without any Electron import.
 *
 * `src/main/updater.ts` owns the electron-updater wiring and feeds this
 * module; the `updates:*` IPC handlers read and drive it. Keeping it
 * electron-free lets the parity backend answer the channels without loading
 * electron-updater (which needs the real Electron `app` at import time).
 */

/** The update lifecycle the renderer sees (design D11). */
export type UpdateState = 'disabled' | 'idle' | 'checking' | 'downloading' | 'ready' | 'error'

/** The `updates:getStatus` answer. */
export interface UpdateStatusResult {
  ok: true
  state: UpdateState
  version: string | null
}

/** The `updates:install` answer. */
export type InstallUpdateResult =
  | { ok: true }
  | { ok: false; code: 'UPDATE_NOT_READY'; message: string }

/** The one updater method install needs; electron-updater's AppUpdater has it. */
export interface InstallUpdater {
  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void
}

interface UpdaterRuntime {
  state: UpdateState
  version: string | null
  updater: InstallUpdater | null
}

let runtime: UpdaterRuntime = { state: 'disabled', version: null, updater: null }
let installTimer: ReturnType<typeof setTimeout> | null = null

/** Attach (or clear) the updater `installUpdate` may quit and install. */
export function setUpdaterRuntime(updater: InstallUpdater | null): void {
  runtime = { ...runtime, updater }
}

/** Move the state machine; `version` is only ever set once an update is ready. */
export function setUpdateState(state: UpdateState, version: string | null): void {
  runtime = { ...runtime, state, version }
}

/** The `updates:getStatus` answer, read from module state (design D11). */
export function getUpdateStatus(): UpdateStatusResult {
  return { ok: true, state: runtime.state, version: runtime.version }
}

/**
 * The `updates:install` answer. Only a downloaded update can be installed;
 * when one is ready the shell answers at once and asks the updater to
 * `quitAndInstall(false, true)` 250 ms later, exactly once.
 */
export function installUpdate(): InstallUpdateResult {
  if (runtime.state !== 'ready' || runtime.updater === null) {
    return { ok: false, code: 'UPDATE_NOT_READY', message: 'No update is ready to install' }
  }
  if (installTimer !== null) {
    return { ok: true }
  }
  const updater = runtime.updater
  installTimer = setTimeout(() => {
    installTimer = null
    updater.quitAndInstall(false, true)
  }, 250)
  return { ok: true }
}

/** Reset the module state between tests. */
export function resetUpdaterStateForTests(): void {
  if (installTimer !== null) {
    clearTimeout(installTimer)
    installTimer = null
  }
  runtime = { state: 'disabled', version: null, updater: null }
}
