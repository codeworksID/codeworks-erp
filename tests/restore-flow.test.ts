/**
 * Restore flow tests (plan todo 28).
 *
 * Covers the atomic restore-via-relaunch contract:
 *   (a) `requestRestore` writes `restore-pending.json` and returns ok.
 *   (b) `performRestore` extracts + integrity-checks + atomic-renames +
 *       deletes the pending file on success (round-trip: snapshot a
 *       seeded db, mutate the live db, restore, assert the live db is
 *       back to the snapshot's rows).
 *   (c) a corrupt snapshot zip aborts with `corrupt_snapshot` and the
 *       pending file is NOT deleted.
 *   (d) a sha256 mismatch aborts before extraction.
 *   (e) the boot sequence runs restore BEFORE the DB is opened — the
 *       swap happens against a closed handle (simulated by calling
 *       `performRestore` against a dbPath with no open better-sqlite3
 *       handle).
 *
 * Everything runs against `mkdtemp` dirs — never real userData.
 */
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ZipFile } from 'yazl'
import { runWithActor } from '../src/main/auth/actor-context'
import {
  performRestore,
  RESTORE_AUDIT_PENDING_FILENAME,
  RESTORE_BACKUP_SUFFIX,
  readRestorePending,
  recordPendingRestoreAudit,
  requestRestore,
} from '../src/main/backup/restore'
import { createSnapshot } from '../src/main/backup/snapshot'

/** Minimal ERP shape: the tables performRestore probes for. */
function addErpTables(db: Database.Database, migrationMillis = 1_000): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS audit_log (
      id TEXT PRIMARY KEY, actor_user_id TEXT REFERENCES users(id), entity TEXT NOT NULL,
      entity_id TEXT NOT NULL, action TEXT NOT NULL, before_json TEXT, after_json TEXT,
      ts_utc INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS __drizzle_migrations (
      id INTEGER PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC);
  `)
  db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(
    'h',
    migrationMillis
  )
}

/** Open a file-backed, WAL-mode DB in a temp dir and seed a table. */
function openSeededDb(dir: string, rows: string[]): Database.Database {
  const db = new Database(join(dir, 'live.db'))
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.exec(
    'CREATE TABLE IF NOT EXISTS ticker (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT NOT NULL)'
  )
  addErpTables(db)
  const insert = db.prepare('INSERT INTO ticker (v) VALUES (?)')
  for (const v of rows) insert.run(v)
  return db
}

function rowValues(db: Database.Database): string[] {
  const rows = db.prepare('SELECT v FROM ticker ORDER BY id ASC').all() as Array<{ v: string }>
  return rows.map((r) => r.v)
}

describe('restore flow (todo 28)', () => {
  let tmpDir: string
  let dbPath: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'erp-restore-'))
    dbPath = join(tmpDir, 'live.db')
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('requestRestore', () => {
    it('(a) writes restore-pending.json with snapshotPath + sha256 and returns ok', async () => {
      const pendingFile = join(tmpDir, 'restore-pending.json')
      const snapshotPath = join(tmpDir, 'backups', 'erp-20260905-030000.zip')
      const sha256 = 'a'.repeat(64)

      const res = await requestRestore({ snapshotPath, pendingFile, dbPath, sha256 })

      expect(res).toEqual({ ok: true })
      expect(existsSync(pendingFile)).toBe(true)

      const raw = JSON.parse(readFileSync(pendingFile, 'utf8')) as {
        snapshotPath: string
        requestedAt: number
        sha256: string
      }
      expect(raw.snapshotPath).toBe(snapshotPath)
      expect(raw.sha256).toBe(sha256)
      expect(typeof raw.requestedAt).toBe('number')
    })
  })

  describe('performRestore', () => {
    it('(b) round-trip: restores the snapshot rows over a mutated live db and deletes the pending file', async () => {
      // Seed the live db, snapshot it, then mutate the live db.
      const seed = openSeededDb(tmpDir, ['alpha', 'beta', 'gamma'])
      const destDir = join(tmpDir, 'backups')
      const meta = await createSnapshot({ db: seed, destDir, now: new Date() })
      seed.prepare('INSERT INTO ticker (v) VALUES (?)').run('delta')
      seed.prepare('DELETE FROM ticker WHERE v = ?').run('alpha')
      seed.close()

      const pendingFile = join(tmpDir, 'restore-pending.json')
      await requestRestore({
        snapshotPath: meta.path,
        pendingFile,
        dbPath,
        sha256: meta.sha256,
      })

      const res = await performRestore({
        snapshotPath: meta.path,
        pendingFile,
        dbPath,
        extractDir: join(tmpDir, 'extract'),
      })

      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.restoredDbPath).toBe(dbPath)
      }

      // Pending file is deleted on success.
      expect(existsSync(pendingFile)).toBe(false)

      // Re-open the live db: rows are back to the snapshot's state.
      const reopened = new Database(dbPath)
      try {
        expect(rowValues(reopened)).toEqual(['alpha', 'beta', 'gamma'])
      } finally {
        reopened.close()
      }
    })

    it('(c) a corrupt snapshot zip aborts with corrupt_snapshot and keeps the pending file', async () => {
      // Write a corrupt (non-zip) snapshot file.
      const corruptZip = join(tmpDir, 'backups', 'corrupt.zip')
      rmSync(join(tmpDir, 'backups'), { recursive: true, force: true })
      const { mkdirSync } = await import('node:fs')
      mkdirSync(join(tmpDir, 'backups'), { recursive: true })
      writeFileSync(corruptZip, 'this is not a zip file')

      const pendingFile = join(tmpDir, 'restore-pending.json')
      await requestRestore({
        snapshotPath: corruptZip,
        pendingFile,
        dbPath,
        // No sha256 recorded → integrity check still aborts at corruption.
      })

      const res = await performRestore({
        snapshotPath: corruptZip,
        pendingFile,
        dbPath,
        extractDir: join(tmpDir, 'extract'),
      })

      expect(res).toEqual({ ok: false, reason: 'corrupt_snapshot' })
      // Pending file NOT deleted — the user can retry / boot reports it.
      expect(existsSync(pendingFile)).toBe(true)
    })

    it('(d) a sha256 mismatch aborts before extraction', async () => {
      const seed = openSeededDb(tmpDir, ['x', 'y'])
      const destDir = join(tmpDir, 'backups')
      const meta = await createSnapshot({ db: seed, destDir, now: new Date() })
      seed.close()

      const pendingFile = join(tmpDir, 'restore-pending.json')
      await requestRestore({
        snapshotPath: meta.path,
        pendingFile,
        dbPath,
        sha256: 'f'.repeat(64), // deliberately wrong
      })

      const res = await performRestore({
        snapshotPath: meta.path,
        pendingFile,
        dbPath,
        extractDir: join(tmpDir, 'extract'),
      })

      expect(res).toEqual({ ok: false, reason: 'sha256_mismatch' })
      expect(existsSync(pendingFile)).toBe(true)
    })

    it('(e) boot ordering: swap happens against a closed handle — the restored db opens clean', async () => {
      // Create a live db that is then CLOSED (simulating boot BEFORE
      // initDb — no better-sqlite3 handle is open during the swap).
      const live = openSeededDb(tmpDir, ['before'])
      const destDir = join(tmpDir, 'backups')
      const meta = await createSnapshot({ db: live, destDir, now: new Date() })
      // Mutate, then close so nothing holds the file open during restore.
      live.prepare('INSERT INTO ticker (v) VALUES (?)').run('after')
      live.close()

      const pendingFile = join(tmpDir, 'restore-pending.json')
      await requestRestore({
        snapshotPath: meta.path,
        pendingFile,
        dbPath,
        sha256: meta.sha256,
      })

      // Simulate the index.ts ordering: no getDb()/initDb is ever called
      // before performRestore. The swap must succeed against a closed file.
      const res = await performRestore({
        snapshotPath: meta.path,
        pendingFile,
        dbPath,
        extractDir: join(tmpDir, 'extract'),
      })

      expect(res.ok).toBe(true)
      expect(existsSync(pendingFile)).toBe(false)

      const reopened = new Database(dbPath)
      try {
        expect(rowValues(reopened)).toEqual(['before'])
      } finally {
        reopened.close()
      }
    })

    it('returns sha256_mismatch when the recorded sha256 does not match the archive bytes', async () => {
      // Extra guard: compute a real snapshot, record a WRONG digest, and
      // confirm the mismatch is detected by comparing the file hash (not
      // the recorded value blindly).
      const seed = openSeededDb(tmpDir, ['only'])
      const destDir = join(tmpDir, 'backups')
      const meta = await createSnapshot({ db: seed, destDir, now: new Date() })
      seed.close()

      const wrongSha = createHash('sha256').update('not the archive').digest('hex')
      const pendingFile = join(tmpDir, 'restore-pending.json')
      await requestRestore({
        snapshotPath: meta.path,
        pendingFile,
        dbPath,
        sha256: wrongSha,
      })

      const res = await performRestore({
        snapshotPath: meta.path,
        pendingFile,
        dbPath,
        extractDir: join(tmpDir, 'extract'),
      })

      expect(res).toEqual({ ok: false, reason: 'sha256_mismatch' })
    })
  })

  describe('hardening (audit fixes)', () => {
    const extractDir = () => join(tmpDir, 'extract')
    const pendingFileOf = () => join(tmpDir, 'restore-pending.json')

    async function snapshotOf(
      setup: (db: Database.Database) => void
    ): Promise<{ path: string; sha256: string }> {
      const srcDir = mkdtempSync(join(tmpdir(), 'erp-restore-src-'))
      try {
        const db = new Database(join(srcDir, 'src.db'))
        db.pragma('journal_mode = WAL')
        setup(db)
        const meta = await createSnapshot({ db, destDir: join(tmpDir, 'backups'), now: new Date() })
        db.close()
        return meta
      } finally {
        rmSync(srcDir, { recursive: true, force: true })
      }
    }

    it('refuses a snapshot that is not an ERP database', async () => {
      const meta = await snapshotOf((db) => db.exec('CREATE TABLE random (x)'))
      await requestRestore({ snapshotPath: meta.path, pendingFile: pendingFileOf(), dbPath })
      const res = await performRestore({
        snapshotPath: meta.path,
        pendingFile: pendingFileOf(),
        dbPath,
        extractDir: extractDir(),
      })
      expect(res).toEqual({ ok: false, reason: 'not_erp_snapshot' })
      expect(existsSync(pendingFileOf())).toBe(true)
      // A failed restore leaves no pending-audit marker behind.
      expect(existsSync(join(tmpDir, RESTORE_AUDIT_PENDING_FILENAME))).toBe(false)
    })

    it('refuses a snapshot whose migrations are newer than the app journal', async () => {
      const meta = await snapshotOf((db) => addErpTables(db, 5_000))
      await requestRestore({ snapshotPath: meta.path, pendingFile: pendingFileOf(), dbPath })
      const res = await performRestore({
        snapshotPath: meta.path,
        pendingFile: pendingFileOf(),
        dbPath,
        extractDir: extractDir(),
        latestMigrationMillis: () => 4_000,
      })
      expect(res).toEqual({ ok: false, reason: 'snapshot_newer_than_app' })

      // Same snapshot against a newer app journal is fine.
      const ok = await performRestore({
        snapshotPath: meta.path,
        pendingFile: pendingFileOf(),
        dbPath,
        extractDir: extractDir(),
        latestMigrationMillis: 5_000,
      })
      expect(ok.ok).toBe(true)
    })

    it('writes a .sha256 sidecar at creation and verifies it when the marker has no digest', async () => {
      const meta = await snapshotOf((db) => addErpTables(db))
      expect(readFileSync(`${meta.path}.sha256`, 'utf8').trim()).toBe(meta.sha256)

      // requestRestore pins the sidecar digest into the marker.
      await requestRestore({ snapshotPath: meta.path, pendingFile: pendingFileOf(), dbPath })
      expect((await readRestorePending(pendingFileOf()))?.sha256).toBe(meta.sha256)

      // Tamper with the archive after the request → mismatch.
      writeFileSync(meta.path, Buffer.concat([readFileSync(meta.path), Buffer.from('x')]))
      const res = await performRestore({
        snapshotPath: meta.path,
        pendingFile: pendingFileOf(),
        dbPath,
        extractDir: extractDir(),
      })
      expect(res).toEqual({ ok: false, reason: 'sha256_mismatch' })
    })

    it('verifies the manifest digest of the erp.db entry', async () => {
      // Hand-built archive: a valid ERP db but a manifest that lies about it.
      const srcDir = mkdtempSync(join(tmpdir(), 'erp-restore-forge-'))
      const dbFile = join(srcDir, 'erp.db')
      const db = new Database(dbFile)
      addErpTables(db)
      db.close()
      const zipPath = join(tmpDir, 'forged.zip')
      const zip = new ZipFile()
      zip.addFile(dbFile, 'erp.db')
      zip.addBuffer(
        Buffer.from(JSON.stringify({ format: 1, dbSha256: 'f'.repeat(64) })),
        'manifest.json'
      )
      zip.end()
      await pipeline(zip.outputStream, createWriteStream(zipPath))
      rmSync(srcDir, { recursive: true, force: true })

      await requestRestore({ snapshotPath: zipPath, pendingFile: pendingFileOf(), dbPath })
      const res = await performRestore({
        snapshotPath: zipPath,
        pendingFile: pendingFileOf(),
        dbPath,
        extractDir: extractDir(),
      })
      expect(res).toEqual({ ok: false, reason: 'sha256_mismatch' })
    })

    it('checkpoints the live WAL into the pre-restore backup and replays no stale WAL', async () => {
      const meta = await snapshotOf((db) => {
        addErpTables(db)
        db.exec('CREATE TABLE ticker (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT NOT NULL)')
        db.prepare("INSERT INTO ticker (v) VALUES ('snap')").run()
      })

      // Build a "crashed" live DB: main file + a WAL holding committed rows.
      const liveDir = mkdtempSync(join(tmpdir(), 'erp-restore-live-'))
      const live = new Database(join(liveDir, 'live.db'))
      live.pragma('journal_mode = WAL')
      live.pragma('wal_autocheckpoint = 0')
      addErpTables(live)
      live.exec('CREATE TABLE ticker (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT NOT NULL)')
      const ins = live.prepare('INSERT INTO ticker (v) VALUES (?)')
      for (let i = 0; i < 50; i++) ins.run(`live-${i}`)
      for (const suffix of ['', '-wal', '-shm']) {
        copyFileSync(join(liveDir, `live.db${suffix}`), `${dbPath}${suffix}`)
      }
      live.close()
      rmSync(liveDir, { recursive: true, force: true })
      expect(existsSync(`${dbPath}-wal`)).toBe(true)

      await requestRestore({ snapshotPath: meta.path, pendingFile: pendingFileOf(), dbPath })
      const res = await performRestore({
        snapshotPath: meta.path,
        pendingFile: pendingFileOf(),
        dbPath,
        extractDir: extractDir(),
      })
      expect(res.ok).toBe(true)

      // Pre-restore backup is complete ON ITS OWN (WAL folded in) — copy
      // just the main file elsewhere and read it.
      const bak = `${dbPath}${RESTORE_BACKUP_SUFFIX}`
      const probeDir = mkdtempSync(join(tmpdir(), 'erp-restore-probe-'))
      copyFileSync(bak, join(probeDir, 'bak.db'))
      const bakDb = new Database(join(probeDir, 'bak.db'))
      try {
        expect((bakDb.prepare('SELECT COUNT(*) AS n FROM ticker').get() as { n: number }).n).toBe(
          50
        )
      } finally {
        bakDb.close()
        rmSync(probeDir, { recursive: true, force: true })
      }

      // The restored file shows ONLY the snapshot rows (no foreign WAL replayed).
      const reopened = new Database(dbPath)
      try {
        expect(rowValues(reopened)).toEqual(['snap'])
      } finally {
        reopened.close()
      }
    })

    it('records the restore_db audit row into the RESTORED db after boot, then removes the marker', async () => {
      const meta = await snapshotOf((db) => {
        addErpTables(db)
        db.prepare("INSERT INTO users (id, username) VALUES ('u-admin', 'admin')").run()
      })
      await runWithActor({ userId: 'u-admin', username: 'admin', role: 'admin' }, () =>
        requestRestore({ snapshotPath: meta.path, pendingFile: pendingFileOf(), dbPath })
      )
      const res = await performRestore({
        snapshotPath: meta.path,
        pendingFile: pendingFileOf(),
        dbPath,
        extractDir: extractDir(),
      })
      expect(res.ok).toBe(true)
      const marker = join(tmpDir, RESTORE_AUDIT_PENDING_FILENAME)
      expect(existsSync(marker)).toBe(true)

      const restored = new Database(dbPath)
      try {
        expect(recordPendingRestoreAudit(restored, tmpDir)).toEqual({ recorded: true })
        const rows = restored
          .prepare(
            "SELECT actor_user_id AS a, after_json AS j FROM audit_log WHERE action = 'restore_db'"
          )
          .all() as Array<{ a: string | null; j: string }>
        expect(rows).toHaveLength(1)
        expect(rows[0]?.a).toBe('u-admin')
        expect(JSON.parse(rows[0]?.j ?? '{}').sha256).toBe(meta.sha256)
        expect(existsSync(marker)).toBe(false)
        // Idempotent: no marker → no second row.
        expect(recordPendingRestoreAudit(restored, tmpDir)).toEqual({ recorded: false })
      } finally {
        restored.close()
      }
    })
  })
})
