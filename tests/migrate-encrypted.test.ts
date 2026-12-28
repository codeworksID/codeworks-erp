/**
 * Tests for the encryption-at-rest wizard + env contract (plan todo 40).
 *
 * The wizard (`scripts/migrate-to-encrypted.ts`) converts a plain
 * SQLite DB into a SQLCipher-encrypted one. `better-sqlite3-multiple-
 * ciphers` is an OPT-IN install (never a package.json dependency —
 * V1 ships UNENCRYPTED). The suite is therefore split:
 *
 *   - Always-run cases (no cipher package needed): argument parsing,
 *     the dry-run reports the plan and changes NOTHING, and the
 *     wizard's table list equals the real Drizzle schema tables (the
 *     decision doc's claims match the script's behavior).
 *   - Cipher package cases (the "installed" half of the suite, plus a
 *     separate test that runs the script WITHOUT the package to prove
 *     the install-instruction exit): full plain → cipher conversion
 *     on a migrated temp DB, the ciphered file refusing to open
 *     without the passphrase, opening WITH it, and the atomic-rename
 *     swap. These self-skip when the opt-in package is absent so the
 *     default `npm test` (no cipher dep) stays green.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createEncryptedCopy,
  inspectSource,
  listCompanyFiles,
  listUserTables,
  lockSourceForMigration,
  parseArgs,
  releaseSourceLock,
  run,
  swapIntoPlace,
} from '../scripts/migrate-to-encrypted'
import { runInCompany } from '../src/main/db/company-context'
import { createCompanyFile, ensureHomeCompany } from '../src/main/db/company-pool'
import {
  applyMigrations,
  closeDb,
  DB_CIPHER_ENV,
  DB_PASSPHRASE_FILE_ENV,
  getDb,
  getHomeDb,
  initDb,
  loadCipherEnv,
  openCipherDatabase,
} from '../src/main/db/connection'
import * as schema from '../src/main/db/schema'

/** True when the opt-in cipher fork is present in node_modules. */
const CIPHER_AVAILABLE = (() => {
  try {
    createRequire(import.meta.url).resolve('better-sqlite3-multiple-ciphers')
    return true
  } catch {
    return false
  }
})()

const NAME_SYMBOL = Symbol.for('drizzle:Name')

function isDrizzleTable(v: unknown): v is typeof schema.users {
  return typeof v === 'object' && v !== null && NAME_SYMBOL in v
}

/** The 27 real schema tables (source of truth for "the wizard list = the schema"). */
function realSchemaTables(): string[] {
  return Object.values(schema)
    .filter(isDrizzleTable)
    .map((v) => String((v as unknown as Record<symbol, unknown>)[NAME_SYMBOL]))
    .sort()
}

/** Apply the app's own migrations + a few rows to a file-backed temp DB. */
function populatePlainDb(dbPath: string): void {
  const db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.pragma('synchronous = NORMAL')
  migrate(drizzle(db), { migrationsFolder: resolve('./drizzle') })
  db.prepare('INSERT INTO app_meta (key, value) VALUES (?, ?)').run('schema_version', '0')
  db.prepare('INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)').run(
    'u1',
    'alice',
    'x-hash',
    'admin'
  )
  db.prepare('INSERT INTO currencies (code, name, symbol) VALUES (?, ?, ?)').run(
    'USD',
    'US Dollar',
    '$'
  )
  db.close()
}

/**
 * Run `fn` while `require.resolve(request)` behaves as if the package is
 * installed (resolving to plain better-sqlite3) or absent. The wizard's
 * opt-in check only RESOLVES the package; a dry-run never loads it.
 */
async function withCipherPackage<T>(present: boolean, fn: () => Promise<T>): Promise<T> {
  const { Module } = await import('node:module')
  const resolver = Module as typeof Module & {
    _resolveFilename: (request: string, ...rest: unknown[]) => string
  }
  const real = resolver._resolveFilename
  resolver._resolveFilename = function patched(request: string, ...rest: unknown[]): string {
    if (request === 'better-sqlite3-multiple-ciphers') {
      if (present) {
        return (real as (...args: unknown[]) => string).apply(this, ['better-sqlite3', ...rest])
      }
      const err = new Error(`Cannot find module '${request}'`) as NodeJS.ErrnoException
      err.code = 'MODULE_NOT_FOUND'
      throw err
    }
    return (real as (...args: unknown[]) => string).apply(this, [request, ...rest])
  }
  try {
    return await fn()
  } finally {
    resolver._resolveFilename = real
  }
}

/** Open a DB and run one statement — a helper so "refuses to open" assertions are compact. */
function readUsersCount(dbPath: string): number {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true })
  try {
    return (db.prepare('SELECT count(*) AS n FROM users').get() as { n: number }).n
  } finally {
    db.close()
  }
}

describe('migrate-to-encrypted wizard (plan todo 40)', () => {
  let dir: string
  let dbPath: string
  let passFile: string
  const PASSPHRASE = 'correct horse battery staple'

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'erp-encrypt-test-'))
    dbPath = join(dir, 'erp.db')
    passFile = join(dir, 'pass.txt')
    writeFileSync(passFile, `${PASSPHRASE}\n`)
    populatePlainDb(dbPath)
  })

  afterEach(() => {
    closeDb()
    rmSync(dir, { recursive: true, force: true })
    // Never let one test's env leak into the next.
    delete process.env[DB_CIPHER_ENV]
    delete process.env[DB_PASSPHRASE_FILE_ENV]
  })

  describe('argument parsing', () => {
    it('usage when --db or --passphrase-file is missing', () => {
      expect(parseArgs([])).toEqual({ usage: true })
      expect(parseArgs(['--db', 'x.db'])).toEqual({ usage: true })
      expect(parseArgs(['--passphrase-file', 'p.txt'])).toEqual({ usage: true })
    })

    it('resolves both paths and reads --dry-run', () => {
      const parsed = parseArgs(['--db', 'a.db', '--passphrase-file', 'b.txt', '--dry-run'])
      if ('usage' in parsed) throw new Error('expected a parsed result')
      expect(parsed.dryRun).toBe(true)
      expect(parsed.dbPath).toBe(resolve('a.db'))
      expect(parsed.passphraseFile).toBe(resolve('b.txt'))
    })

    it('accepts no flag that could carry the passphrase itself', () => {
      // --passphrase <value> does not exist; the passphrase can only
      // come from a FILE. A passphrase typed on the command line is
      // therefore ignored (and can never leak through `ps`).
      const parsed = parseArgs(['--db', 'a.db', '--passphrase-file', 'b.txt'])
      if ('usage' in parsed) throw new Error('expected a parsed result')
      expect(parsed.passphraseFile).not.toBe(PASSPHRASE)
      expect(parsed.passphraseFile).toBe(resolve('b.txt'))
    })
  })

  describe('env contract (loadCipherEnv)', () => {
    it('defaults to OFF when ERP_DB_CIPHER is unset or not "1"', () => {
      expect(loadCipherEnv({})).toEqual({ enabled: false })
      expect(loadCipherEnv({ [DB_CIPHER_ENV]: '0' })).toEqual({ enabled: false })
      expect(loadCipherEnv({ [DB_CIPHER_ENV]: 'yes' })).toEqual({ enabled: false })
    })

    it('ERP_DB_CIPHER=1 without a passphrase file is an explicit error, not a fallback', () => {
      const result = loadCipherEnv({ [DB_CIPHER_ENV]: '1' })
      expect(result.enabled).toBe(true)
      if (!result.enabled || result.error === undefined) throw new Error('expected error variant')
      expect(result.error).toMatch(/ERP_DB_PASSPHRASE_FILE/)
    })

    it('reads the passphrase from the file, trimming one trailing newline', () => {
      writeFileSync(passFile, 's3cret line\n')
      const result = loadCipherEnv({ [DB_CIPHER_ENV]: '1', [DB_PASSPHRASE_FILE_ENV]: passFile })
      expect(result.enabled).toBe(true)
      if (!result.enabled || result.error !== undefined) throw new Error('expected enabled variant')
      expect(result.passphrase).toBe('s3cret line')
    })

    it('an unreadable or empty passphrase file is an explicit error', () => {
      const missing = loadCipherEnv({
        [DB_CIPHER_ENV]: '1',
        [DB_PASSPHRASE_FILE_ENV]: join(dir, 'nope.txt'),
      })
      if (!missing.enabled || missing.error === undefined) throw new Error('expected error variant')
      expect(missing.error).toMatch(/not readable/)

      writeFileSync(passFile, '\n')
      const empty = loadCipherEnv({ [DB_CIPHER_ENV]: '1', [DB_PASSPHRASE_FILE_ENV]: passFile })
      if (!empty.enabled || empty.error === undefined) throw new Error('expected error variant')
      expect(empty.error).toMatch(/empty/)
    })
  })

  describe('wizard table list matches the real schema', () => {
    it('the 27 schema tables are exactly what the wizard copies', () => {
      const db = new Database(dbPath, { readonly: true, fileMustExist: true })
      const wizardTables = listUserTables(db)
      db.close()

      const real = realSchemaTables()
      // The wizard excludes Drizzle's own bookkeeping table from its
      // data-table list (that table is copied separately and always
      // last), so the schema projection must match 1:1.
      expect(wizardTables).toEqual(real)
      // No hardcoded count: the schema grows with new migrations, and
      // the 1:1 equality above is the real invariant.
      expect(wizardTables.length).toBeGreaterThanOrEqual(27)
      // The plan named these tables in the schema ownership map.
      expect(wizardTables).toEqual(
        expect.arrayContaining([
          'app_meta',
          'users',
          'audit_log',
          'currencies',
          'fx_rates',
          'items',
          'stock_movements',
          'sales_invoices',
          'sales_invoice_lines',
          'vendor_bills',
          'chart_of_accounts',
          'journal_entry_lines',
        ])
      )
    })
  })

  describe('dry-run (a)', () => {
    // Each beforeEach migrates 27 tables to a fresh file-backed DB; under
    // parallel workers that is slow enough to brush vitest's 5s default.
    // These are honest full-migration tests, not stubs.
    it('reports per-table row counts + integrity and changes nothing', () => {
      const plan = inspectSource(dbPath, passFile)
      expect(plan.integrity).toBe('ok')
      const rows = Object.fromEntries(plan.tables.map((t) => [t.table, t.sourceRows]))
      expect(rows.app_meta).toBe(1)
      expect(rows.users).toBe(1)
      expect(rows.currencies).toBe(1)

      const before = readFileSync(dbPath)
      const result = createEncryptedCopy(dbPath, passFile, true)
      expect(result.tables.length).toBe(plan.tables.length)
      // Dry-run creates no sibling files and leaves the source byte-identical.
      expect(readFileSync(dbPath)).toEqual(before)
      expect(existsSync(`${dbPath}.cipher`)).toBe(false)
      expect(existsSync(`${dbPath}.plain`)).toBe(false)
    }, 20_000)

    // Root cause of the old failure (exit 2 instead of 0): `run()`
    // requires the OPT-IN cipher package even for a dry-run (it proves
    // the plan can execute), and this test silently assumed the package
    // was installed. Simulate its presence so the always-run half of the
    // suite is hermetic; the absent path is covered by test (b).
    it('run() with --dry-run exits 0 and does not create the cipher or backup file', async () => {
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
      try {
        const before = readFileSync(dbPath)
        const code = await withCipherPackage(true, () =>
          run({ dbPath, passphraseFile: passFile, dryRun: true })
        )
        expect(code).toBe(0)
        expect(existsSync(`${dbPath}.cipher`)).toBe(false)
        expect(existsSync(`${dbPath}.plain`)).toBe(false)
        // A dry-run does not even checkpoint / switch the journal mode.
        expect(readFileSync(dbPath)).toEqual(before)
        const out = stdoutSpy.mock.calls.map((c) => String(c[0])).join('')
        expect(out).toMatch(/app to be CLOSED/)
      } finally {
        stdoutSpy.mockRestore()
      }
    }, 20_000)
  })

  describe('several companies', () => {
    it('finds the company files in id order and nothing else', () => {
      expect(listCompanyFiles(dbPath)).toEqual([])
      const companies = join(dir, 'companies')
      mkdirSync(companies)
      for (const name of [
        'company-10.db',
        'company-2.db',
        'company-2.db-wal',
        'company-3.db.bak-pre-restore',
        'notes.db',
      ]) {
        writeFileSync(join(companies, name), '')
      }
      expect(listCompanyFiles(dbPath)).toEqual([
        join(companies, 'company-2.db'),
        join(companies, 'company-10.db'),
      ])
    })
  })

  describe('source locking + WAL handling', () => {
    it('checkpoints the WAL, switches to journal_mode=DELETE and holds an exclusive lock', () => {
      const db = lockSourceForMigration(dbPath)
      try {
        expect(String(db.pragma('journal_mode', { simple: true })).toLowerCase()).toBe('delete')
        expect(db.inTransaction).toBe(true)
        expect(existsSync(`${dbPath}-wal`)).toBe(false)
        // A second connection cannot even read while the lock is held.
        const other = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 50 })
        try {
          expect(() => other.prepare('SELECT count(*) FROM users').get()).toThrow(/locked|busy/i)
        } finally {
          other.close()
        }
      } finally {
        releaseSourceLock(db)
      }
    })

    it('refuses with a clear "close the app first" error while the app holds the DB', () => {
      // Simulate the running app: an open WAL connection mid-transaction.
      const app = new Database(dbPath)
      app.pragma('journal_mode = WAL')
      app.exec('BEGIN IMMEDIATE')
      app.prepare('INSERT INTO app_meta (key, value) VALUES (?, ?)').run('k', 'v')
      try {
        expect(() => lockSourceForMigration(dbPath)).toThrow(/Close CodeWorks ERP .* first/)
        expect(() => createEncryptedCopy(dbPath, passFile, false)).toThrow(/in use/)
        expect(existsSync(`${dbPath}.cipher`)).toBe(false)
      } finally {
        app.exec('ROLLBACK')
        app.close()
      }
    })

    it('swapIntoPlace moves -wal/-shm sidecars with the file they belong to', () => {
      const plan = inspectSource(dbPath, passFile)
      // Stand-in for the ciphered file (the swap never opens it) plus a
      // sidecar that must follow it into place.
      copyFileSync(dbPath, plan.cipherPath)
      writeFileSync(`${plan.cipherPath}-wal`, 'cipher-wal')
      swapIntoPlace(plan)
      expect(existsSync(plan.backupPath)).toBe(true)
      expect(existsSync(plan.cipherPath)).toBe(false)
      expect(existsSync(`${plan.cipherPath}-wal`)).toBe(false)
      expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('cipher-wal')
      rmSync(`${dbPath}-wal`)
    })
  })

  describe('missing opt-in package (b)', () => {
    it('exits 2 with the clear install instruction when the cipher package is absent', async () => {
      // `run` detects the missing package through require.resolve in
      // `openCipherDatabase`. Intercept the shared CJS resolution hook
      // so the detection fires even though the fork IS installed in
      // this repo's node_modules (the package is an opt-in extra, so
      // the always-green path must prove the absent behavior too).
      const { Module } = await import('node:module')
      const resolver = Module as typeof Module & {
        _resolveFilename: (request: string, ...rest: unknown[]) => string
      }
      const real = resolver._resolveFilename
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      resolver._resolveFilename = function patched(request: string, ...rest: unknown[]): string {
        if (request === 'better-sqlite3-multiple-ciphers') {
          const err = new Error(`Cannot find module '${request}'`) as NodeJS.ErrnoException
          err.code = 'MODULE_NOT_FOUND'
          throw err
        }
        return (real as (...args: unknown[]) => string).apply(this, [request, ...rest])
      }
      try {
        const code = await run({ dbPath, passphraseFile: passFile, dryRun: true })
        expect(code).toBe(2)
        const written = stderrSpy.mock.calls.map((c) => String(c[0])).join('')
        expect(written).toMatch(/better-sqlite3-multiple-ciphers is not installed/)
        expect(written).toMatch(/npm install better-sqlite3-multiple-ciphers/)
      } finally {
        resolver._resolveFilename = real
        stderrSpy.mockRestore()
      }
    })
  })

  const maybe = CIPHER_AVAILABLE ? describe : describe.skip

  maybe('full conversion (cipher package present)', () => {
    it('creates a ciphered file that refuses to open without the passphrase and reads with it', () => {
      const result = createEncryptedCopy(dbPath, passFile, false)
      // The 27 user tables, each verified row-for-row against the source.
      expect(result.tables.length).toBe(realSchemaTables().length)

      const cipherPath = `${dbPath}.cipher`
      // The source is untouched by the copy step (no backup exists yet).
      expect(readUsersCount(dbPath)).toBe(1)
      expect(existsSync(`${dbPath}.plain`)).toBe(false)

      // Refuses WITHOUT the passphrase.
      expect(() => readUsersCount(cipherPath)).toThrow()

      // Reads WITH the passphrase; integrity ok; content matches.
      const cipher = openCipherDatabase(cipherPath, PASSPHRASE, { readonly: true })
      try {
        expect(cipher.pragma('integrity_check', { simple: true })).toBe('ok')
        const users = cipher.prepare('SELECT username FROM users').get() as { username: string }
        expect(users.username).toBe('alice')
        const meta = cipher
          .prepare("SELECT value FROM app_meta WHERE key = 'schema_version'")
          .get() as { value: string }
        expect(meta.value).toBe('0')
        // Indexes and triggers come along (the audit log stays append-only).
        const rules = (db: Database.Database) =>
          db
            .prepare(
              "SELECT name FROM sqlite_master WHERE type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY name"
            )
            .all()
        const plain = new Database(dbPath, { readonly: true })
        expect(rules(cipher)).toEqual(rules(plain))
        plain.close()
      } finally {
        cipher.close()
      }

      // A wrong passphrase also refuses (not just "no key").
      expect(() => {
        const wrong = openCipherDatabase(cipherPath, 'wrong passphrase', { readonly: true })
        try {
          wrong.prepare('SELECT count(*) FROM users').get()
        } finally {
          wrong.close()
        }
      }).toThrow()
    })

    it('the wizard run() performs the atomic swap and prints the env block', async () => {
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
      try {
        const code = await run({ dbPath, passphraseFile: passFile, dryRun: false })
        expect(code).toBe(0)
        const out = stdoutSpy.mock.calls.map((c) => String(c[0])).join('')
        expect(out).toMatch(/Migration complete/)
        expect(out).toMatch(/SECURELY/)
        expect(out).toMatch(/ERP_DB_CIPHER=1/)
        expect(out).toContain(`ERP_DB_PASSPHRASE_FILE=${passFile}`)
      } finally {
        stdoutSpy.mockRestore()
      }

      // Live path is now ciphered; the plain original is the rollback copy.
      expect(() => readUsersCount(dbPath)).toThrow()
      expect(readUsersCount(`${dbPath}.plain`)).toBe(1)

      const live = openCipherDatabase(dbPath, PASSPHRASE, { readonly: true })
      try {
        expect(live.pragma('integrity_check', { simple: true })).toBe('ok')
        expect((live.prepare('SELECT count(*) AS n FROM users').get() as { n: number }).n).toBe(1)
      } finally {
        live.close()
      }
    })

    it('the app opens every company file with the key of the home file', () => {
      vi.stubEnv(DB_CIPHER_ENV, '1')
      vi.stubEnv(DB_PASSPHRASE_FILE_ENV, passFile)
      try {
        const home = join(dir, 'encrypted', 'erp.db')
        const open = () => {
          initDb(home)
          applyMigrations(getHomeDb(), resolve('./drizzle'))
        }
        open()
        ensureHomeCompany(getHomeDb(), 1)
        createCompanyFile(2, 1)
          .prepare("INSERT INTO app_meta (key, value) VALUES ('which', 'two')")
          .run()
        getHomeDb()
          .prepare("INSERT INTO companies (id, name, created_at) VALUES (2, 'Beta', 1)")
          .run()
        closeDb()
        const file = join(dir, 'encrypted', 'companies', 'company-2.db')
        expect(() => readUsersCount(file)).toThrow()

        open()
        const read = () => getDb().prepare("SELECT value FROM app_meta WHERE key = 'which'").get()
        expect(runInCompany(2, read)).toEqual({ value: 'two' })
        expect(read()).toBeUndefined()
      } finally {
        closeDb()
        vi.unstubAllEnvs()
      }
    })

    it('converts the company files with the same passphrase', async () => {
      const company = join(dir, 'companies', 'company-2.db')
      mkdirSync(join(dir, 'companies'))
      populatePlainDb(company)
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
      try {
        expect(await run({ dbPath, passphraseFile: passFile, dryRun: false })).toBe(0)
      } finally {
        stdoutSpy.mockRestore()
      }
      for (const file of [dbPath, company]) {
        expect(() => readUsersCount(file)).toThrow()
        expect(readUsersCount(`${file}.plain`)).toBe(1)
        const live = openCipherDatabase(file, PASSPHRASE, { readonly: true })
        try {
          expect(live.prepare('SELECT count(*) AS n FROM users').get()).toEqual({ n: 1 })
        } finally {
          live.close()
        }
      }
    })

    it('swaps nothing when one of the files cannot be converted', async () => {
      const company = join(dir, 'companies', 'company-2.db')
      mkdirSync(join(dir, 'companies'))
      populatePlainDb(company)
      // A rollback copy from an earlier run blocks the last swap.
      writeFileSync(`${company}.plain`, 'earlier copy')
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      try {
        expect(await run({ dbPath, passphraseFile: passFile, dryRun: false })).toBe(3)
      } finally {
        stdoutSpy.mockRestore()
        stderrSpy.mockRestore()
      }
      for (const file of [dbPath, company]) {
        expect(readUsersCount(file)).toBe(1)
        expect(existsSync(`${file}.cipher`)).toBe(false)
      }
      expect(existsSync(`${dbPath}.plain`)).toBe(false)
      expect(readFileSync(`${company}.plain`, 'utf8')).toBe('earlier copy')
    })
  })
})
