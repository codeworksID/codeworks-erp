/**
 * Backup IPC handler integration tests (plan todo 27).
 *
 * Exercises the real `handleBackupCreateNow` / `handleBackupList` /
 * `handleBackupPrune` against a temp file-backed DB + temp destDir —
 * the same hermetic pattern as `tests/audit-writer.test.ts`. The
 * `db.backup()` path is exercised end-to-end (a round trip), while the
 * deeper concurrency guarantees stay with `tests/backup-concurrency.test.ts`.
 *
 * The audit writer drains into the SINGLETON `getDb()`, so these tests
 * init the singleton (with migrations, to satisfy the `audit_log` table)
 * and inject the SAME handle as the snapshot source — matching how the
 * production main process wires it.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { createSnapshot } from '../src/main/backup/snapshot'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import {
  type BackupHandlerDeps,
  handleBackupCreateNow,
  handleBackupList,
  handleBackupPrune,
} from '../src/main/ipc/backup-handler'

describe('backup IPC handlers (todo 27)', () => {
  let tmpDir: string
  let deps: BackupHandlerDeps

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'erp-backup-ipc-'))
    closeDb()
    // File-backed so WAL is meaningful for db.backup().
    initDb(join(tmpDir, 'live.db'))
    applyMigrations(getDb(), resolve('./drizzle'))
    getDb().exec('CREATE TABLE IF NOT EXISTS ticker (id INTEGER PRIMARY KEY, v TEXT)')
    deps = {
      getDb: () => getDb(),
      destDir: join(tmpDir, 'backups'),
    }
  })

  afterEach(async () => {
    await new Promise<void>((r) => setImmediate(r))
    flushSync()
    resetAuditWriterForTests()
    closeDb()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('createNow writes a snapshot file and returns ok + meta', async () => {
    const res = await handleBackupCreateNow(deps)

    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.meta.ok).toBe(true)
      expect(existsSync(res.meta.path)).toBe(true)
      expect(res.meta.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(res.meta.sizeBytes).toBeGreaterThan(0)
    }
  })

  it('list returns snapshots newest-first after multiple createNow calls', async () => {
    // Filename stamp is second-resolution, so use distinct injected
    // clocks via createSnapshot to avoid same-second collisions.
    const base = new Date(2026, 8, 5, 3, 0, 0, 0)
    await createSnapshot({ db: getDb(), destDir: deps.destDir, now: base })
    await createSnapshot({
      db: getDb(),
      destDir: deps.destDir,
      now: new Date(base.getTime() + 1000),
    })

    const res = await handleBackupList(deps)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.snapshots).toHaveLength(2)
      expect(res.snapshots[0]?.createdAt).toBeGreaterThanOrEqual(res.snapshots[1]?.createdAt ?? 0)
    }
  })

  it('prune deletes all but the newest 7 and returns the deleted paths', async () => {
    // 9 snapshots → prune keeps 7, deletes 2.
    const base = new Date(2026, 8, 1, 3, 0, 0, 0)
    for (let i = 0; i < 9; i++) {
      await createSnapshot({
        db: getDb(),
        destDir: deps.destDir,
        now: new Date(base.getTime() + i * 86_400_000),
      })
    }

    const res = await handleBackupPrune(deps, 7)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.deleted).toHaveLength(2)
    }

    const after = await handleBackupList(deps)
    if (after.ok) {
      expect(after.snapshots).toHaveLength(7)
    }
  })

  it('prune with keep=0 deletes everything', async () => {
    await handleBackupCreateNow(deps)
    const res = await handleBackupPrune(deps, 0)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.deleted).toHaveLength(1)
    }
    const after = await handleBackupList(deps)
    if (after.ok) {
      expect(after.snapshots).toHaveLength(0)
    }
  })
})
