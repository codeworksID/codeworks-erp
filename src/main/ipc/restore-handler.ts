/**
 * Restore IPC handlers (plan todo 28).
 *
 * Electron-free handler functions over `src/main/backup/restore.ts`. The
 * one piece of Electron that DOES belong to the restore flow — quitting
 * the app after `restore:request` — is injected via `onRequested` so the
 * module stays testable under Node (the main `ipc/index.ts` passes
 * `() => { setTimeout(() => app.quit(), 250) }`).
 *
 * Paths are injected (`userDataPath`, `dbPath`) so tests use mkdtemp
 * dirs and never touch real userData.
 */
import { existsSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import {
  RESTORE_LAST_RESULT_FILENAME,
  RESTORE_PENDING_FILENAME,
  type RestoreLastResult,
  readLastResult,
  readRestorePending,
  requestRestore,
} from '../backup/restore'

export interface RestoreHandlerDeps {
  /** userData root (production: app.getPath('userData')). */
  userDataPath: string
  /** Live db path (production: userData/erp.db). */
  dbPath: string
  /** Invoked AFTER a successful pending-marker write, to quit the app. */
  onRequested: () => void
  /**
   * The only directory snapshots may be restored from (production:
   * `userData/backups`). Defaults to `<userDataPath>/backups`.
   */
  backupsDir?: string
}

/** Snapshot file names produced by `createSnapshot` (`erp-YYYYMMDD-HHMMSS.zip` etc.). */
const SNAPSHOT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.zip$/

/**
 * Resolve a snapshot NAME (as listed by `backup:list`) to an absolute
 * path strictly inside `backupsDir`. Rejects anything that is not a bare
 * file name: separators, `..`, absolute / drive / UNC paths, odd chars.
 */
export function resolveSnapshotInBackups(
  backupsDir: string,
  snapshotName: string
): { ok: true; path: string } | { ok: false; reason: string } {
  if (
    !SNAPSHOT_NAME_RE.test(snapshotName) ||
    snapshotName.includes('..') ||
    isAbsolute(snapshotName) ||
    basename(snapshotName) !== snapshotName ||
    /[\\/:]/.test(snapshotName)
  ) {
    return { ok: false, reason: 'invalid snapshot name' }
  }
  const root = resolve(backupsDir)
  const full = resolve(root, snapshotName)
  if (dirname(full) !== root) return { ok: false, reason: 'invalid snapshot name' }
  if (!existsSync(full) || !statSync(full).isFile()) {
    return { ok: false, reason: 'snapshot not found' }
  }
  return { ok: true, path: full }
}

/** True when `candidate` is a file directly inside `backupsDir` (boot-time re-check). */
export function isPathInsideBackups(backupsDir: string, candidate: string): boolean {
  return dirname(resolve(candidate)) === resolve(backupsDir)
}

const backupsDirOf = (deps: RestoreHandlerDeps): string =>
  deps.backupsDir ?? join(deps.userDataPath, 'backups')
const pendingFile = (deps: RestoreHandlerDeps): string =>
  join(deps.userDataPath, RESTORE_PENDING_FILENAME)
const lastResultFile = (deps: RestoreHandlerDeps): string =>
  join(deps.userDataPath, RESTORE_LAST_RESULT_FILENAME)

export type RestoreListPendingResponse = { ok: true; pending: boolean }

/** `restore:listPending` — read-only existence check of the marker. */
export async function handleRestoreListPending(
  deps: RestoreHandlerDeps
): Promise<RestoreListPendingResponse> {
  const pending = await readRestorePending(pendingFile(deps))
  return { ok: true, pending: pending !== null }
}

export type RestoreRequestResponse = { ok: true } | { ok: false; reason: string }

/**
 * `restore:request` — write the pending marker for a snapshot chosen BY
 * NAME from `backup:list`; the name is resolved inside the backups dir
 * (no renderer-supplied paths). On success
 * the injected `onRequested` fires (production quits the app after a short
 * delay so the IPC response can flush). The sha256 is NOT re-derived here —
 * the boot path recomputes it from the archive bytes during `performRestore`;
 * the pending file may omit it and still restore.
 */
export async function handleRestoreRequest(
  deps: RestoreHandlerDeps,
  snapshotName: string
): Promise<RestoreRequestResponse> {
  const resolved = resolveSnapshotInBackups(backupsDirOf(deps), snapshotName)
  if (!resolved.ok) return resolved
  const snapshotPath = resolved.path
  const res = await requestRestore({
    snapshotPath,
    pendingFile: pendingFile(deps),
    dbPath: deps.dbPath,
  })
  if (res.ok) {
    audit({
      actorUserId: getCurrentActorUserId(),
      entity: 'backup',
      entityId: snapshotPath,
      action: 'restore_db',
      after: { snapshotPath },
    })
    deps.onRequested()
    return { ok: true }
  }
  return res
}

export type RestoreLastResultResponse = { ok: true; lastRestore: RestoreLastResult | null }

/** `restore:lastResult` — read the banner source (null when none yet). */
export async function handleRestoreLastResult(
  deps: RestoreHandlerDeps
): Promise<RestoreLastResultResponse> {
  const last = await readLastResult(lastResultFile(deps))
  return { ok: true, lastRestore: last }
}
