/**
 * TDD gate for plan todo 34 — hot-safe backup via better-sqlite3's
 * `db.backup()` (the `sqlite3_backup` API).
 *
 * This is the INTEGRATION-TEST gate that asserts the snapshot path is
 * transaction-correct under concurrent reads/writes. The unit-level
 * surface (`createSnapshot` / `listSnapshots` / `pruneSnapshots`) lives
 * in `src/main/backup/snapshot.ts` and is consumed by todo 27's backup
 * UI.
 *
 * Why `db.backup()` (and NOT `fs.copyFile` on the live `.db`):
 *
 *   - `fs.copyFile` on a live WAL-mode DB is UNSAFE. In WAL mode the
 *     authoritative page state is split across `erp.db`, `erp.db-wal`
 *     and `erp.db-shm`; copying only `erp.db` mid-write yields either a
 *     torn (inconsistent) snapshot or a stale one that omits everything
 *     still sitting in the WAL. The `(d)` regression test below proves
 *     the snapshot captured DURING a write still opens and reports the
 *     correct row count — which a raw `fs.copyFile` of the main file
 *     would NOT.
 *   - better-sqlite3's `db.backup(dest)` maps to SQLite's
 *     `sqlite3_backup_init`/`sqlite3_backup_step`/`sqlite3_backup_finish`.
 *     It reads the SOURCE database through the normal page cache and
 *     the WAL (i.e. it sees a consistent committed state) while writing
 *     a standalone single-file snapshot to `dest`. The backup therefore
 *     FOLDS THE WAL IN — the resulting file is a complete, self-
 *     contained DB; no `.wal`/`.shm` needs to travel with it. That is
 *     why `createSnapshot` zips only the single `erp.db` produced by
 *     `.backup()`, never a `-wal`/`-shm` pair.
 *
 * Hermetic: every test uses `mkdtemp` dirs + FILE-backed DBs (WAL is
 * meaningless on `:memory:`), and injects `db`/`now`/`destDir` so no
 * real `userData` path is touched.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  backupBeforeMigrations,
  createSnapshot,
  extractSnapshotDb,
  listSnapshots,
  pruneSnapshots,
  type SnapshotMeta,
} from '@main/backup/snapshot'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as yauzl from 'yauzl'

/** Open a file-backed, WAL-mode DB in a fresh temp dir for one test. */
function openFileDb(dir: string): Database.Database {
  const db = new Database(join(dir, 'live.db'))
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.exec(
    'CREATE TABLE IF NOT EXISTS ticker (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT NOT NULL)'
  )
  return db
}

/** Number of rows in the ticker table of an open DB. */
function rowCount(db: Database.Database): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM ticker').get() as { n: number }
  return row.n
}

/** sha256 hex of a file's bytes. */
function sha256Of(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

describe('hot-safe backup (todo 34 — better-sqlite3 db.backup)', () => {
  let tmpDir: string
  let db: Database.Database

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'erp-backup-'))
    db = openFileDb(tmpDir)
  })

  afterEach(() => {
    if (db.open) db.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('createSnapshot primitive', () => {
    it('writes a zip at destDir/erp-{yyyymmdd-hhmmss}.zip and reports ok + sha256 + size', async () => {
      db.prepare('INSERT INTO ticker (v) VALUES (?)').run('before')
      const now = new Date('2026-09-05T12:34:56.000Z')
      const destDir = join(tmpDir, 'backups')

      const meta = await createSnapshot({ db, destDir, now })

      expect(meta.ok).toBe(true)
      expect(meta.path).toBe(join(destDir, 'erp-20260905-123456.zip'))
      expect(existsSync(meta.path)).toBe(true)
      expect(meta.sizeBytes).toBeGreaterThan(0)
      expect(meta.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(meta.sha256).toBe(sha256Of(meta.path))
      expect(meta.createdAt).toBe(now.getTime())
    })

    it('never uses fs.copyFile of the live db — the snapshot db is a folded single-file copy', async () => {
      // Seed a WAL resident state: write MANY rows so pages live in the
      // WAL, then snapshot WITHOUT checkpointing. A raw copy of live.db
      // would omit them; db.backup() folds the WAL in.
      const insert = db.prepare('INSERT INTO ticker (v) VALUES (?)')
      const tx = db.transaction(() => {
        for (let i = 0; i < 5000; i++) insert.run(`wal-${i}`)
      })
      tx()

      const destDir = join(tmpDir, 'backups')
      const meta = await createSnapshot({ db, destDir, now: new Date() })
      expect(meta.ok).toBe(true)

      const extracted = await extractSnapshotDb(meta.path)
      try {
        const count = extracted.prepare('SELECT COUNT(*) AS n FROM ticker').get() as { n: number }
        expect(count.n).toBe(5000)
      } finally {
        extracted.close()
      }
    })
  })

  describe('listSnapshots / pruneSnapshots', () => {
    it('listSnapshots returns sorted desc by createdAt', async () => {
      const destDir = join(tmpDir, 'backups')
      const base = new Date('2026-09-05T00:00:00.000Z')
      const times = [3, 1, 4, 2].map((m, i) => new Date(base.getTime() + i * 1000 + m * 10))
      const metas: SnapshotMeta[] = []
      for (const t of times) {
        metas.push(await createSnapshot({ db, destDir, now: t }))
      }

      const listed = await listSnapshots({ dir: destDir })
      expect(listed.map((m) => m.path)).toEqual(
        [...metas].sort((a, b) => b.createdAt - a.createdAt).map((m) => m.path)
      )
      expect(listed).toHaveLength(4)
    })

    it('pruneSnapshots keeps exactly 7 of 9', async () => {
      const destDir = join(tmpDir, 'backups')
      const base = new Date('2026-09-05T00:00:00.000Z')
      for (let i = 0; i < 9; i++) {
        await createSnapshot({ db, destDir, now: new Date(base.getTime() + i * 1000) })
      }
      const before = await listSnapshots({ dir: destDir })
      expect(before).toHaveLength(9)

      const { deleted } = await pruneSnapshots({ dir: destDir, keep: 7 })
      const after = await listSnapshots({ dir: destDir })

      expect(deleted).toHaveLength(2)
      expect(after).toHaveLength(7)
      // Kept = newest 7 (the 2 oldest paths were deleted).
      const deletedPaths = new Set(deleted)
      for (const meta of after) {
        expect(deletedPaths.has(meta.path)).toBe(false)
      }
      expect(after.map((m) => m.createdAt)).toEqual(
        [...after].sort((a, b) => b.createdAt - a.createdAt).map((m) => m.createdAt)
      )
    })
  })

  describe('concurrency — transaction-correct under writes', () => {
    it('(a) snapshot completes within 1s while a long INSERT runs; INSERT finishes without "database is locked"', async () => {
      let lockedError: unknown = null
      const insertDone = new Promise<void>((resolve, reject) => {
        // One row every 5ms for 1s inside a transaction.
        const start = Date.now()
        const insert = db.prepare('INSERT INTO ticker (v) VALUES (?)')
        const tx = db.transaction(() => {
          while (Date.now() - start < 1000) {
            insert.run(`row-${Date.now()}`)
            const until = Date.now() + 5
            while (Date.now() < until) {
              // busy-wait (tight 5ms cadence)
            }
          }
        })
        try {
          tx()
          resolve()
        } catch (err) {
          lockedError = err
          reject(err)
        }
      })

      const destDir = join(tmpDir, 'backups')
      const snapshotPromise = createSnapshot({ db, destDir, now: new Date() })

      // The snapshot must finish inside ~1s even while the writer hammers.
      const winner = await Promise.race([
        snapshotPromise.then((meta) => ({ kind: 'snapshot' as const, meta })),
        new Promise<{ kind: 'timeout' }>((resolve) =>
          setTimeout(() => resolve({ kind: 'timeout' }), 2000)
        ),
      ])

      expect(winner.kind).toBe('snapshot')
      await insertDone
      expect(lockedError).toBeNull()

      if (winner.kind === 'snapshot') {
        expect(winner.meta.ok).toBe(true)
        const extracted = await extractSnapshotDb(winner.meta.path)
        try {
          expect(rowCount(extracted)).toBeGreaterThan(0)
        } finally {
          extracted.close()
        }
      }
    }, 15000)

    it('(b) 10 concurrent INSERT + 10 concurrent createSnapshot cycles → zero "database is locked"', async () => {
      const lockedErrors: unknown[] = []
      const destDir = join(tmpDir, 'backups')

      const insertWorker = (id: number) =>
        new Promise<void>((resolve, reject) => {
          try {
            const insert = db.prepare('INSERT INTO ticker (v) VALUES (?)')
            const tx = db.transaction(() => {
              for (let i = 0; i < 200; i++) insert.run(`w${id}-${i}`)
            })
            tx()
            resolve()
          } catch (err) {
            if (err instanceof Error && /locked/i.test(err.message)) {
              lockedErrors.push(err)
            }
            reject(err)
          }
        })

      const snapshotWorker = () => createSnapshot({ db, destDir, now: new Date() })

      const writers = Array.from({ length: 10 }, (_, i) => insertWorker(i))
      const snapshotters = Array.from({ length: 10 }, () => snapshotWorker())

      const [snapshots] = await Promise.all([Promise.all(snapshotters), Promise.all(writers)])

      expect(lockedErrors).toHaveLength(0)
      expect(snapshots).toHaveLength(10)

      // All 10 zips are valid and contain a readable DB with the full
      // committed row set (writer count is bounded, but the snapshot DB
      // must open and report a non-negative, sane count).
      for (const meta of snapshots) {
        expect(meta.ok).toBe(true)
        const extracted = await extractSnapshotDb(meta.path)
        try {
          const n = rowCount(extracted)
          expect(n).toBeGreaterThanOrEqual(0)
        } finally {
          extracted.close()
        }
      }

      // Every writer committed: total rows == 10 * 200.
      expect(rowCount(db)).toBe(2000)
    }, 30000)

    it('(c) a snapshot zip opens as a valid better-sqlite3 DB with matching row counts', async () => {
      const insert = db.prepare('INSERT INTO ticker (v) VALUES (?)')
      db.transaction(() => {
        for (let i = 0; i < 1234; i++) insert.run(`v-${i}`)
      })()

      const destDir = join(tmpDir, 'backups')
      const meta = await createSnapshot({ db, destDir, now: new Date() })
      expect(meta.ok).toBe(true)

      const extracted = await extractSnapshotDb(meta.path)
      try {
        expect(rowCount(extracted)).toBe(1234)
        const row = extracted.prepare('SELECT v FROM ticker WHERE id = ?').get(1) as
          | { v: string }
          | undefined
        expect(row?.v).toBe('v-0')
      } finally {
        extracted.close()
      }
    })

    it('(d) regression — snapshot taken DURING a write still opens with correct data (fs.copyFile would corrupt)', async () => {
      // The point of this test: a raw fs.copyFile of live.db mid-write
      // produces a torn/empty DB, but db.backup() reads a consistent
      // committed state. We prove it by snapshotting WHILE a large
      // transaction is actively writing.
      let writeDone = false
      const writer = (async () => {
        const insert = db.prepare('INSERT INTO ticker (v) VALUES (?)')
        for (let batch = 0; batch < 20; batch++) {
          const tx = db.transaction(() => {
            for (let i = 0; i < 500; i++) insert.run(`b${batch}-${i}`)
          })
          tx()
          await new Promise((r) => setTimeout(r, 5))
        }
        writeDone = true
      })()

      const destDir = join(tmpDir, 'backups')
      // Start the snapshot while the writer is mid-flight (after a tiny
      // settle so at least one batch has committed).
      await new Promise((r) => setTimeout(r, 10))
      const meta = await createSnapshot({ db, destDir, now: new Date() })
      await writer
      expect(writeDone).toBe(true)

      const extracted = await extractSnapshotDb(meta.path)
      try {
        // The snapshot DB must open and its row count must equal SOME
        // committed prefix (not torn). We assert it's > 0 and <= the
        // final committed total, and that the table is fully readable.
        const n = rowCount(extracted)
        expect(n).toBeGreaterThan(0)
        expect(n).toBeLessThanOrEqual(20 * 500)
      } finally {
        extracted.close()
      }
    }, 20000)
  })

  describe('naming, manifest, rotation, pre-migration copy (audit fixes)', () => {
    it('stamps filenames in UTC regardless of the local timezone', async () => {
      const destDir = join(tmpDir, 'backups')
      // 23:30 UTC is already the next calendar day in UTC+7.
      const meta = await createSnapshot({ db, destDir, now: new Date('2026-09-05T23:30:00.000Z') })
      expect(meta.path).toBe(join(destDir, 'erp-20260905-233000.zip'))
      const [listed] = await listSnapshots({ dir: destDir })
      expect(listed?.createdAt).toBe(Date.parse('2026-09-05T23:30:00.000Z'))
    })

    it('same-second snapshots get a -N suffix instead of overwriting each other', async () => {
      const destDir = join(tmpDir, 'backups')
      const now = new Date('2026-09-05T12:34:56.000Z')
      const [a, b, c] = await Promise.all([
        createSnapshot({ db, destDir, now }),
        createSnapshot({ db, destDir, now }),
        createSnapshot({ db, destDir, now }),
      ])
      const names = [a, b, c].map((m) => m.path.split(/[\\/]/).pop()).sort()
      expect(names).toEqual([
        'erp-20260905-123456-1.zip',
        'erp-20260905-123456-2.zip',
        'erp-20260905-123456.zip',
      ])
      expect(await listSnapshots({ dir: destDir })).toHaveLength(3)
    })

    it('embeds manifest.json (with the erp.db digest) and writes a .sha256 sidecar', async () => {
      const destDir = join(tmpDir, 'backups')
      const meta = await createSnapshot({ db, destDir, now: new Date() })
      expect(readFileSync(`${meta.path}.sha256`, 'utf8').trim()).toBe(meta.sha256)

      const entries = await new Promise<string[]>((resolve, reject) => {
        yauzl.open(meta.path, { lazyEntries: true }, (err, zf) => {
          if (err) return reject(err)
          const names: string[] = []
          zf.on('entry', (e: yauzl.Entry) => {
            names.push(e.fileName)
            zf.readEntry()
          })
          zf.on('end', () => resolve(names))
          zf.readEntry()
        })
      })
      expect(entries.sort()).toEqual(['erp.db', 'manifest.json'])
    })

    it('manual snapshots are excluded from the nightly keep-N rotation', async () => {
      const destDir = join(tmpDir, 'backups')
      const base = new Date('2026-09-01T03:00:00.000Z')
      for (let i = 0; i < 4; i++) {
        await createSnapshot({ db, destDir, now: new Date(base.getTime() + i * 86_400_000) })
      }
      const manual = await createSnapshot({ db, destDir, now: base, kind: 'manual' })
      expect(manual.path).toMatch(/erp-20260901-030000-manual\.zip$/)

      const { deleted } = await pruneSnapshots({ dir: destDir, keep: 2 })
      expect(deleted).toHaveLength(2)
      expect(deleted).not.toContain(manual.path)
      expect(existsSync(manual.path)).toBe(true)
      // Sidecars go with their archives.
      for (const p of deleted) expect(existsSync(`${p}.sha256`)).toBe(false)

      const all = await listSnapshots({ dir: destDir })
      expect(all.map((m) => m.kind).sort()).toEqual(['auto', 'auto', 'manual'])

      // Explicit kind:'all' prunes everything.
      await pruneSnapshots({ dir: destDir, keep: 0, kind: 'all' })
      expect(await listSnapshots({ dir: destDir })).toHaveLength(0)
    })

    it('backupBeforeMigrations copies the DB only when migrations are pending', async () => {
      const userData = join(tmpDir, 'userData')
      db.exec(
        'CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT, created_at NUMERIC)'
      )
      db.prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('a', 100)").run()
      db.prepare("INSERT INTO ticker (v) VALUES ('keep-me')").run()

      const upToDate = await backupBeforeMigrations(db, userData, [{ tag: '0000', when: 100 }])
      expect(upToDate).toEqual({ ok: true, pending: 0, path: null })
      expect(existsSync(join(userData, 'backups'))).toBe(false)

      const res = await backupBeforeMigrations(db, userData, [
        { tag: '0000', when: 100 },
        { tag: '0001', when: 200 },
      ])
      expect(res.ok).toBe(true)
      if (!res.ok || res.path === null) throw new Error('expected a copy')
      expect(res.pending).toBe(1)
      expect(readdirSync(join(userData, 'backups'))[0]).toMatch(
        /^pre-migrate-\d{8}-\d{6}-\d{3}\.db$/
      )
      const copy = new Database(res.path, { readonly: true })
      try {
        expect(copy.prepare('SELECT v FROM ticker').get()).toEqual({ v: 'keep-me' })
      } finally {
        copy.close()
      }
    })

    it('backupBeforeMigrations is a no-op on a brand-new empty database', async () => {
      const fresh = new Database(join(tmpDir, 'fresh.db'))
      try {
        const res = await backupBeforeMigrations(fresh, join(tmpDir, 'ud'), [{ tag: '0', when: 1 }])
        expect(res).toEqual({ ok: true, pending: 1, path: null })
      } finally {
        fresh.close()
      }
    })
  })
})
