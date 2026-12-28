/**
 * Support-bundle IPC handler (plan todo 39).
 *
 * Electron-free wrapper over `src/main/support/bundle.ts`, following
 * the `backup-handler.ts` pattern: the handler takes injected deps
 * (`userDataPath`, `getDb`) so tests exercise the real logic without
 * booting `ipcMain` or Electron. Production wiring in
 * `src/main/ipc/index.ts` passes `app.getPath('userData')` + the DB
 * singleton.
 */
import type Database from 'better-sqlite3'
import { generateSupportBundle } from '../support/bundle'

export interface SupportBundleHandlerDeps {
  /** `app.getPath('userData')` in production; a mkdtemp dir in tests. */
  userDataPath: string
  /** The open better-sqlite3 handle accessor (audit excerpt source). */
  getDb: () => Database.Database
  /** The app's version, so an installed app reports the real one. */
  appVersion?: string | undefined
}

export type SupportGenerateBundleResponse =
  | { ok: true; path: string; sizeBytes: number }
  | { ok: false; reason: string }

/**
 * `support:generateBundle` — collect the diagnostics zip.
 * Never throws: every expected condition (missing logs dir,
 * uninitialized DB) degrades inside the generator, and real
 * failures fold into `{ ok: false, reason }`.
 */
export async function handleSupportGenerateBundle(
  deps: SupportBundleHandlerDeps
): Promise<SupportGenerateBundleResponse> {
  const result = await generateSupportBundle({
    userDataPath: deps.userDataPath,
    getDb: deps.getDb,
    appVersion: deps.appVersion,
  })
  if (result.ok) {
    return { ok: true, path: result.path, sizeBytes: result.sizeBytes }
  }
  return { ok: false, reason: result.reason }
}
