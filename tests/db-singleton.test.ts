/**
 * TDD tests for the better-sqlite3 + Drizzle main-process DB singleton
 * (plan todo 8). The tests drive the connection.ts contract end-to-end:
 *
 *  - Singleton: getDb() returns the same instance on repeat calls.
 *  - Fail-fast: getDb() throws if initDb() hasn't been called.
 *  - Idempotent close: closeDb() resets the singleton; calling it
 *    twice does not throw.
 *  - Re-init guard: initDb() throws if a DB is already open.
 *  - Pragmas: journal_mode = WAL on a file-backed DB, foreign_keys = 1,
 *    synchronous = NORMAL — exactly the plan-mandated trio.
 *  - Schema bootstrap: applyMigrations creates the `app_meta` table
 *    from the committed `drizzle/0000_*.sql`, and the table survives
 *    a close + reopen cycle.
 *
 * Note on :memory: + WAL: an in-memory DB always reports
 * `journal_mode = "memory"` (WAL is meaningless without a file). The
 * WAL assertion therefore uses a temp file under mkdtempSync; the
 * singleton/throws assertions use `:memory:` because the in-memory
 * path doesn't care about WAL.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { applyMigrations, closeDb, getDb, initDb } from '@main/db/connection'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

describe('db/connection (todo 8 — singleton + WAL + pragmas)', () => {
  // Each test gets its own temp dir to keep the file-backed WAL
  // assertion deterministic; the singleton resets between tests via
  // the afterEach closeDb().
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'erp-db-test-'))
  })

  afterEach(() => {
    // Always reset the singleton so the next test starts clean even
    // if a case forgot to closeDb() explicitly.
    closeDb()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('fail-fast', () => {
    it('getDb() throws when initDb() has not been called', () => {
      expect(() => getDb()).toThrow(/initDb/)
    })

    it('getDb() throws again after closeDb() resets the singleton', () => {
      initDb(':memory:')
      const first = getDb()
      expect(first).toBeDefined()
      closeDb()
      expect(() => getDb()).toThrow(/initDb/)
    })
  })

  describe('singleton discipline', () => {
    it('getDb() returns the same instance on every call', () => {
      initDb(':memory:')
      const a = getDb()
      const b = getDb()
      expect(a).toBe(b)
    })

    it('initDb() twice without closeDb() throws (re-init guard)', () => {
      initDb(':memory:')
      expect(() => initDb(':memory:')).toThrow(/already/i)
    })

    it('closeDb() is idempotent — a second closeDb() does not throw', () => {
      initDb(':memory:')
      closeDb()
      expect(() => closeDb()).not.toThrow()
    })
  })

  describe('pragma configuration', () => {
    it('journal_mode is wal on a file-backed DB (WAL is meaningless for :memory:)', () => {
      const dbPath = join(tmpDir, 'erp.db')
      initDb(dbPath)
      const mode = getDb().pragma('journal_mode', { simple: true })
      expect(mode).toBe('wal')
    })

    it('foreign_keys is 1', () => {
      initDb(':memory:')
      const fk = getDb().pragma('foreign_keys', { simple: true })
      expect(fk).toBe(1)
    })

    it('synchronous is NORMAL (= 1)', () => {
      initDb(':memory:')
      const sync = getDb().pragma('synchronous', { simple: true })
      expect(sync).toBe(1) // NORMAL = 1 in SQLite
    })

    it('the parent directory is auto-created on initDb(filePath)', () => {
      const nestedDir = join(tmpDir, 'nested', 'data')
      const dbPath = join(nestedDir, 'erp.db')
      initDb(dbPath)
      // The DB file itself must exist (better-sqlite3 creates the file).
      expect(() => getDb().prepare('SELECT 1 AS ok').get()).not.toThrow()
    })
  })

  describe('schema bootstrap', () => {
    it('applyMigrations creates the base `app_meta` table and it is insertable', () => {
      initDb(':memory:')
      applyMigrations(getDb(), resolve('./drizzle'))

      const db = getDb()
      db.prepare('INSERT INTO app_meta (key, value) VALUES (?, ?)').run('schema_version', '0')
      const row = db.prepare('SELECT value FROM app_meta WHERE key = ?').get('schema_version') as
        | { value: string }
        | undefined

      expect(row?.value).toBe('0')
    })

    it('applyMigrations is idempotent: a second call does not duplicate', () => {
      initDb(':memory:')
      const drizzleDir = resolve('./drizzle')
      applyMigrations(getDb(), drizzleDir)

      const count = () =>
        (getDb().prepare('SELECT COUNT(*) AS n FROM __drizzle_migrations').get() as { n: number }).n

      const first = count()
      expect(first).toBeGreaterThan(0)
      expect(() => applyMigrations(getDb(), drizzleDir)).not.toThrow()
      expect(count()).toBe(first)
    })

    it('a second initDb after closeDb re-opens the same DB file with rows intact', () => {
      const dbPath = join(tmpDir, 'erp.db')
      initDb(dbPath)
      applyMigrations(getDb(), resolve('./drizzle'))
      getDb()
        .prepare('INSERT INTO app_meta (key, value) VALUES (?, ?)')
        .run('setup_completed', 'true')
      closeDb()

      // Re-open — better-sqlite3 persists state in the file, so the
      // row should survive the close. Re-applying the migration is
      // a no-op because Drizzle tracks applied hashes.
      initDb(dbPath)
      applyMigrations(getDb(), resolve('./drizzle'))
      const row = getDb()
        .prepare('SELECT value FROM app_meta WHERE key = ?')
        .get('setup_completed') as { value: string } | undefined
      expect(row?.value).toBe('true')
    })
  })
})
