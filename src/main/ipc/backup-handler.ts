/**
 * Backup IPC handlers (plan todo 27).
 *
 * Electron-free handler functions over `src/main/backup/snapshot.ts`.
 * They live in this separate module so tests can exercise the real
 * handler logic without booting `ipcMain` or Electron (same pattern as
 * `auth-handler.ts` / `audit-handler.ts`).
 *
 * Every mutation (create + prune) writes an `audit('backup')` entry via
 * the queued audit writer. The entity/entityId pair is stable
 * (`entity: 'backup'`, `entityId` = the snapshot path or prune batch
 * count) so the Wave-4 audit viewer can drill into backup history.
 *
 * The destDir + getDb are injected — production passes
 * `app.getPath('userData')/backups` + the DB singleton, tests pass a
 * `mkdtemp` dir + a file-backed DB.
 */

import type Database from 'better-sqlite3'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import {
  createSnapshot,
  listSnapshots,
  pruneSnapshots,
  type SnapshotMeta,
} from '../backup/snapshot'

export interface BackupHandlerDeps {
  /** The open better-sqlite3 handle (the live DB). */
  getDb: () => Database.Database
  /** Snapshot destination directory. */
  destDir: string
  /** Runs after a successful snapshot (the off-site copy). Must not throw. */
  afterSnapshot?: ((snapshotZip: string) => Promise<void>) | undefined
}

export type BackupCreateNowResponse =
  | { ok: true; meta: SnapshotMeta }
  | { ok: false; reason: string }

/**
 * `backup:createNow` — hot-safe snapshot into `destDir`, then audit.
 * Never throws: any failure (closed DB, disk error, zip error) is
 * folded into `{ ok: false, reason }`.
 */
export async function handleBackupCreateNow(
  deps: BackupHandlerDeps
): Promise<BackupCreateNowResponse> {
  try {
    const meta = await createSnapshot({ db: deps.getDb(), destDir: deps.destDir, kind: 'manual' })
    audit({
      actorUserId: getCurrentActorUserId(),
      entity: 'backup',
      entityId: meta.path,
      action: 'backup',
      after: { path: meta.path, sizeBytes: meta.sizeBytes, sha256: meta.sha256 },
    })
    await deps.afterSnapshot?.(meta.path)
    return { ok: true, meta }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    console.error('[backup:createNow] handler failed', err)
    return { ok: false, reason }
  }
}

export type BackupListResponse =
  | { ok: true; snapshots: SnapshotMeta[] }
  | { ok: false; reason: string }

/** `backup:list` — snapshots newest-first. Read-only, no audit. */
export async function handleBackupList(deps: BackupHandlerDeps): Promise<BackupListResponse> {
  try {
    const snapshots = await listSnapshots({ dir: deps.destDir })
    return { ok: true, snapshots }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    console.error('[backup:list] handler failed', err)
    return { ok: false, reason }
  }
}

export type BackupPruneResponse = { ok: true; deleted: string[] } | { ok: false; reason: string }

/** `backup:prune` — delete all but the newest `keep` (default 7). Audited. */
export async function handleBackupPrune(
  deps: BackupHandlerDeps,
  keep?: number | undefined
): Promise<BackupPruneResponse> {
  try {
    // An explicit admin prune covers manual snapshots too; the nightly
    // scheduler rotates only 'auto' ones.
    const { deleted } = await pruneSnapshots({ dir: deps.destDir, keep, kind: 'all' })
    if (deleted.length > 0) {
      audit({
        actorUserId: getCurrentActorUserId(),
        entity: 'backup',
        entityId: String(deleted.length),
        action: 'backup',
        after: { deleted, keep: keep ?? 7 },
      })
    }
    return { ok: true, deleted }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    console.error('[backup:prune] handler failed', err)
    return { ok: false, reason }
  }
}
