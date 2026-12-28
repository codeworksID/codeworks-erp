/**
 * `scripts/migrate-to-encrypted.ts` — one-shot plain → encrypted SQLite
 * wizard (plan todo 40).
 *
 * V1 ships with an UNENCRYPTED SQLite database by default (see
 * `docs/security/encryption-at-rest.md` for the threat model + when
 * encryption matters). When an operator decides the laptop's data
 * needs encryption at rest, this script converts an existing plain
 * `erp.db` into a SQLCipher-encrypted file WITHOUT any manual
 * export/import and WITHOUT the app running:
 *
 *   npx tsx scripts/migrate-to-encrypted.ts --db <path> --passphrase-file <file>
 *
 * Dry-run first (plans, validates, changes nothing):
 *
 *   npx tsx scripts/migrate-to-encrypted.ts --db <path> --passphrase-file <file> --dry-run
 *
 * Pipeline (each step verified before the next touches the live file):
 *
 *   0. (real run only) Open the plain DB read-write, fold the WAL back
 *      into the main file (`PRAGMA wal_checkpoint(TRUNCATE)`), switch
 *      it to `journal_mode=DELETE`, and take an EXCLUSIVE lock for the
 *      whole copy. If the app (or anything else) still has the file
 *      open, this fails fast with "close the app first" — copying a
 *      live WAL database would silently drop committed rows that only
 *      exist in `erp.db-wal`.
 *   1. Open the plain DB read-only and run `PRAGMA integrity_check`.
 *   2. Load the passphrase from the file (never argv — `ps` leak).
 *   3. Create the ciphered sibling file with
 *      `better-sqlite3-multiple-ciphers` (`sqlcipher` dialect +
 *      `legacy=4`), replaying every table's DDL byte-for-byte and
 *      copying all rows inside one transaction. Foreign keys are
 *      re-enabled and checked before the copy is trusted.
 *   4. Verify: per-table row counts match AND `integrity_check` on the
 *      ciphered file returns `ok`. The ciphered file is then PROVEN
 *      to need the passphrase: a second handle opened WITHOUT the key
 *      must fail its first read.
 *   5. Atomic swap: rename the live file to `<db>.plain` (the rollback
 *      copy) and the ciphered sibling into place. Any `-wal` / `-shm` /
 *      `-journal` sidecar files travel with the file they belong to, so
 *      a stale plaintext WAL can never be replayed against (or leak
 *      next to) the encrypted database. The app is then
 *      started with the env block the script prints
 *      (`ERP_DB_CIPHER=1` + `ERP_DB_PASSPHRASE_FILE=...`).
 *      An install with several companies also has
 *      `companies/company-<N>.db` files, opened with the same key. Every
 *      one is copied and verified before the FIRST file is swapped, and a
 *      failed swap puts back the ones already done.
 *   6. `--dry-run` stops after step 4's plan is printed — nothing is
 *      created, renamed, or deleted.
 *
 * The ciphered file is created from scratch (NOT `db.backup()`): a
 * SQLCipher key must be applied to an EMPTY file before any write, and
 * the backup API opens the destination itself. Replaying DDL + rows
 * through one handle that already holds the key is the only faithful
 * way to guarantee every byte lands encrypted. The `__drizzle_migrations`
 * bookkeeping table is copied too, so the schema version travels.
 *
 * The app itself does NOT import this script. The env contract it
 * prints is implemented in `src/main/db/connection.ts` (`initDb` +
 * `loadCipherEnv` + `openCipherDatabase`).
 *
 * Rollback: `<db>.plain` is the unencrypted original. To revert, stop
 * the app, delete the encrypted file, rename `<db>.plain` back to
 * `<db>`, and unset `ERP_DB_CIPHER`. Keep `<db>.plain` until the
 * encrypted boot has been verified once; the script tells you to.
 */
import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

import Database from 'better-sqlite3'
import {
  CIPHER_PACKAGE,
  DB_CIPHER_ENV,
  DB_PASSPHRASE_FILE_ENV,
  isCipherPackageInstalled,
  openCipherDatabase,
} from '../src/main/db/connection'

/**
 * Tables a SQLite database may contain that are framework bookkeeping,
 * not application data. Always copied alongside the user tables so the
 * encrypted file is byte-for-byte faithful (Drizzle re-applies
 * migrations idempotently via this table's hashes).
 */
const BOOKKEEPING_TABLES = ['__drizzle_migrations'] as const

/** Exit codes — stable contract for scripts/tests that wrap the wizard. */
export const EXIT = {
  OK: 0,
  USAGE: 1,
  CIPHER_UNAVAILABLE: 2,
  FAILED: 3,
} as const

export interface CliOptions {
  dbPath: string
  passphraseFile: string
  dryRun: boolean
}

function usage(): string {
  return [
    'usage: npx tsx scripts/migrate-to-encrypted.ts --db <path> --passphrase-file <file> [--dry-run]',
    '',
    '  --db <path>             the plain SQLite file to convert (the app must be closed)',
    '  --passphrase-file <file> a file whose FIRST LINE is the new passphrase',
    '                           (never pass the passphrase on the command line)',
    '  --dry-run               plan + validate only; create nothing, rename nothing',
    '',
  ].join('\n')
}

export function parseArgs(argv: string[]): CliOptions | { usage: true } {
  const dbIndex = argv.indexOf('--db')
  const passIndex = argv.indexOf('--passphrase-file')
  const dbPath = dbIndex !== -1 ? (argv[dbIndex + 1] as string | undefined) : undefined
  const passphraseFile = passIndex !== -1 ? (argv[passIndex + 1] as string | undefined) : undefined
  const dryRun = argv.includes('--dry-run')

  if (
    dbPath === undefined ||
    dbPath === '' ||
    passphraseFile === undefined ||
    passphraseFile === ''
  ) {
    return { usage: true }
  }
  return { dbPath: resolve(dbPath), passphraseFile: resolve(passphraseFile), dryRun }
}

export function loadPassphraseFile(passphraseFile: string): string {
  const passphrase = readFileSync(passphraseFile, 'utf8').replace(/\r?\n$/, '')
  if (passphrase === '') {
    throw new Error(
      `passphrase file ${passphraseFile} is empty — refusing to encrypt with an empty passphrase`
    )
  }
  return passphrase
}

export function quoteTableName(table: string): string {
  return `"${table.replaceAll('"', '""')}"`
}

/**
 * Every non-internal table in the source DB (alphabetical): the SQLite
 * schema tables (`sqlite_*`) are excluded, as are Drizzle's
 * `__drizzle_migrations` bookkeeping rows (copied separately and
 * always last). A `_journal` table is the WAL journal, never real
 * data.
 */
export function listTables(db: Database.Database): string[] {
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
    )
    .all() as Array<{ name: string }>
  return rows.map((r) => r.name)
}

/**
 * The user-data tables of a source DB — `listTables` minus Drizzle's
 * `__drizzle_migrations` bookkeeping table. This is the list the
 * decision doc and the wizard's "N tables" output use; the migration
 * table is copied too, but as bookkeeping, never as user data.
 */
export function listUserTables(db: Database.Database): string[] {
  return listTables(db).filter((t) => !BOOKKEEPING_TABLES.includes(t as never))
}

/** Split a schema DDL blob into individual statements on `;` boundaries. */
export function splitStatements(sql: string): string[] {
  return sql
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => `${s};`)
}

export interface TablePlan {
  table: string
  sourceRows: number
}

export interface DryRunPlan {
  dbPath: string
  passphraseFile: string
  cipherPath: string
  backupPath: string
  tables: TablePlan[]
  integrity: string
}

/**
 * Inspect the plain DB read-only and return the full migration plan.
 * Throws if the source is unreadable, not a database, or fails
 * `integrity_check`. Used by both the dry-run and the real run so the
 * plan the operator approves is exactly the plan that executes.
 */
export function inspectSource(dbPath: string, passphraseFile: string): DryRunPlan {
  if (!existsSync(dbPath)) {
    throw new Error(`source DB does not exist: ${dbPath}`)
  }
  const db = new Database(dbPath, { readonly: true, fileMustExist: true })
  try {
    const integrity = db.pragma('integrity_check', { simple: true }) as unknown
    if (integrity !== 'ok') {
      throw new Error(`source DB failed integrity_check: ${String(integrity)}`)
    }
    const tables = listUserTables(db)
    return {
      dbPath,
      passphraseFile,
      cipherPath: `${dbPath}.cipher`,
      backupPath: `${dbPath}.plain`,
      tables: tables.map((table) => ({
        table,
        sourceRows: (
          db.prepare(`SELECT count(*) AS n FROM ${quoteTableName(table)}`).get() as {
            n: number
          }
        ).n,
      })),
      integrity: String(integrity),
    }
  } finally {
    db.close()
  }
}

/** The other companies' files beside the home file, ascending by id. */
export function listCompanyFiles(dbPath: string): string[] {
  const dir = join(dirname(dbPath), 'companies')
  if (!existsSync(dir)) return []
  const id = (name: string) => Number(/^company-(\d+)\.db$/.exec(name)?.[1] ?? Number.NaN)
  return readdirSync(dir)
    .filter((name) => !Number.isNaN(id(name)))
    .sort((a, b) => id(a) - id(b))
    .map((name) => join(dir, name))
}

export function formatPlan(plan: DryRunPlan): string {
  const rows = [
    'migrate-to-encrypted plan',
    `  source DB        ${plan.dbPath}`,
    `  passphrase file  ${plan.passphraseFile}`,
    `  source integrity ${plan.integrity}`,
    `  tables           ${plan.tables.length}`,
    `  would create     ${plan.cipherPath}`,
    `  would keep       ${plan.backupPath} (the plain original — rollback copy)`,
    `  would replace    ${plan.dbPath} with the encrypted file`,
    `  requires         the app to be CLOSED (the real run takes an exclusive lock)`,
    '',
    '  per-table row counts (source):',
    ...plan.tables.map((t) => `    ${t.table}: ${t.sourceRows}`),
    '',
  ]
  return rows.join('\n')
}

/** SQLite sidecar suffixes that belong to a database file. */
const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const

/** Message shown when the source DB is still open elsewhere. */
export function sourceInUseMessage(dbPath: string): string {
  return (
    `the database is in use: ${dbPath}\n` +
    `Close CodeWorks ERP (and any other program that has this file open, e.g. a DB browser) ` +
    `first, then re-run the migration.`
  )
}

function isBusyError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  return (
    (typeof code === 'string' &&
      (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED'))) ||
    /database is locked|database table is locked/i.test(String((err as Error)?.message))
  )
}

/**
 * Open the source DB read-write and make it safe to copy:
 *
 *   1. `PRAGMA wal_checkpoint(TRUNCATE)` folds every committed WAL
 *      frame into the main file (a `busy` result means another
 *      connection is still reading/writing — the app is running);
 *   2. `PRAGMA journal_mode=DELETE` retires the WAL (SQLite refuses
 *      while other connections are open);
 *   3. `BEGIN EXCLUSIVE` holds the file for the rest of the copy so
 *      nothing can write behind our back.
 *
 * Returns the locked handle (the caller reads through it and must
 * `releaseSourceLock` it). Throws `sourceInUseMessage` when the file is
 * busy.
 */
export function lockSourceForMigration(dbPath: string): Database.Database {
  const db = new Database(dbPath, { fileMustExist: true, timeout: 250 })
  try {
    const result = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy?: number }>
    if (result[0]?.busy === 1) {
      throw new Error(sourceInUseMessage(dbPath))
    }
    const mode = String(db.pragma('journal_mode = DELETE', { simple: true })).toLowerCase()
    if (mode !== 'delete') {
      throw new Error(sourceInUseMessage(dbPath))
    }
    db.exec('BEGIN EXCLUSIVE')
    return db
  } catch (err) {
    db.close()
    if (isBusyError(err)) {
      throw new Error(sourceInUseMessage(dbPath))
    }
    throw err
  }
}

/** End the exclusive transaction (read-only work — nothing to commit) and close. */
export function releaseSourceLock(db: Database.Database): void {
  try {
    if (db.inTransaction) db.exec('ROLLBACK')
  } finally {
    db.close()
  }
}

/**
 * Create the encrypted sibling file and verify it. Returns the
 * per-table row counts of the ciphered file on success. Throws on any
 * mismatch or verification failure. The source's CONTENT is never
 * modified; a real run does checkpoint its WAL and switch it to
 * `journal_mode=DELETE` (see `lockSourceForMigration`).
 */
export function createEncryptedCopy(
  dbPath: string,
  passphraseFile: string,
  dryRun: boolean
): { tables: TablePlan[] } {
  const plan = inspectSource(dbPath, passphraseFile)
  if (dryRun) {
    return { tables: plan.tables }
  }

  const cipherPath = plan.cipherPath
  if (existsSync(cipherPath)) {
    throw new Error(`refusing to overwrite existing file: ${cipherPath} (delete it first)`)
  }
  const passphrase = loadPassphraseFile(passphraseFile)

  // Read through the exclusively-locked handle: no other process can
  // write between the copy and the verification.
  const plain = lockSourceForMigration(dbPath)
  let cipher: Database.Database | undefined
  try {
    cipher = openCipherDatabase(cipherPath, passphrase)

    // `listTables` already returns every table INCLUDING Drizzle's
    // `__drizzle_migrations` bookkeeping ledger — that ledger must
    // travel too so the ciphered DB keeps its schema version.
    const tables = listTables(plain)

    // Foreign keys OFF during the copy so tables copy in alphabetical
    // order regardless of their FK graph; synchronous OFF for speed
    // (the file is verified before it is trusted). The data is checked
    // with foreign_key_check + integrity_check after the copy.
    cipher.pragma('foreign_keys = OFF')
    cipher.pragma('synchronous = OFF')
    cipher.exec('BEGIN IMMEDIATE')
    try {
      // Replay each table's DDL byte-for-byte, then copy its rows.
      // Using the source's own CREATE statements (rather than
      // `PRAGMA table_info`) preserves CHECK constraints, FKs,
      // defaults, and AUTOINCREMENT exactly.
      for (const table of tables) {
        const ddl = (
          plain
            .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`)
            .get(table) as { sql: string | null }
        ).sql
        if (ddl === null || ddl === '') {
          throw new Error(`source table ${quoteTableName(table)} has no schema SQL — cannot copy`)
        }
        for (const stmt of splitStatements(ddl)) {
          cipher.exec(stmt)
        }
      }
      for (const table of tables) {
        const cols = (
          plain.prepare(`PRAGMA table_info(${quoteTableName(table)})`).all() as Array<{
            name: string
          }>
        ).map((c) => c.name)
        if (cols.length === 0) continue
        const columnList = cols.map((c) => quoteTableName(c)).join(', ')
        const placeholders = cols.map(() => '?').join(', ')
        const insert = cipher.prepare(
          `INSERT INTO ${quoteTableName(table)} (${columnList}) VALUES (${placeholders})`
        )
        const rows = plain.prepare(`SELECT * FROM ${quoteTableName(table)}`).all() as Array<
          Record<string, unknown>
        >
        for (const row of rows) {
          insert.run(...cols.map((c) => row[c]))
        }
      }
      cipher.exec('COMMIT')
    } catch (err) {
      if (cipher.inTransaction) cipher.exec('ROLLBACK')
      throw err
    }

    // Indexes and triggers live as their OWN sqlite_master rows; replay
    // them too, or the encrypted file would lose the app's indexes and the
    // rules that keep the audit log append-only. A trigger body contains
    // semicolons, so every statement runs whole. They come after the rows:
    // a trigger must not fire on the copy.
    const indexRows = plain
      .prepare(
        `SELECT sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY type, name`
      )
      .all() as Array<{ sql: string }>
    cipher.exec('BEGIN IMMEDIATE')
    try {
      for (const row of indexRows) {
        cipher.exec(row.sql)
      }
      cipher.exec('COMMIT')
    } catch (err) {
      if (cipher.inTransaction) cipher.exec('ROLLBACK')
      throw err
    }

    // Restore the runtime pragmas, then verify the copy is trustworthy
    // before anything is renamed.
    cipher.pragma('journal_mode = WAL')
    cipher.pragma('foreign_keys = ON')
    cipher.pragma('synchronous = NORMAL')

    const fkViolations = cipher.pragma('foreign_key_check') as unknown as unknown[]
    if (fkViolations.length > 0) {
      throw new Error(`ciphered copy has ${fkViolations.length} foreign-key violations`)
    }
    const integrity = cipher.pragma('integrity_check', { simple: true }) as unknown
    if (integrity !== 'ok') {
      throw new Error(`ciphered copy failed integrity_check: ${String(integrity)}`)
    }

    // Row-count comparison against the source — over EVERY copied
    // table (user tables + the bookkeeping ledger). The reported list
    // is the user tables only (the count the operator approves in the
    // dry-run plan).
    const verifiedRows: TablePlan[] = []
    for (const t of tables) {
      const n = (
        cipher.prepare(`SELECT count(*) AS n FROM ${quoteTableName(t)}`).get() as {
          n: number
        }
      ).n
      const source = (
        plain.prepare(`SELECT count(*) AS n FROM ${quoteTableName(t)}`).get() as {
          n: number
        }
      ).n
      if (n !== source) {
        throw new Error(
          `row-count mismatch on ${quoteTableName(t)}: source=${source} cipher=${n} — aborting, nothing was renamed`
        )
      }
      if (!BOOKKEEPING_TABLES.includes(t as never)) {
        verifiedRows.push({ table: t, sourceRows: n })
      }
    }

    // Prove the file NEEDS the passphrase: an unkeyed handle must fail
    // its first read. If it reads, the encryption step silently failed.
    try {
      const probe = new Database(cipherPath, { readonly: true, fileMustExist: true })
      try {
        probe.pragma('integrity_check')
        throw new Error('internal: unkeyed probe unexpectedly succeeded')
      } finally {
        probe.close()
      }
    } catch (err) {
      const message = (err as Error).message
      if (message.startsWith('internal:')) throw err
      // Expected: SQLite refuses to treat the encrypted bytes as a
      // database without the key.
    }

    return { tables: verifiedRows }
  } finally {
    if (cipher !== undefined) cipher.close()
    releaseSourceLock(plain)
  }
}

/** Move `<from>-wal|-shm|-journal` to `<to>-…` (or delete when `to` is null). */
function moveSidecars(from: string, to: string | null): void {
  for (const suffix of SIDECAR_SUFFIXES) {
    const src = `${from}${suffix}`
    if (!existsSync(src)) continue
    if (to === null) {
      unlinkSync(src)
    } else {
      renameSync(src, `${to}${suffix}`)
    }
  }
}

/**
 * The atomic swap: `<db>` → `<db>.plain`, `<db>.cipher` → `<db>`.
 * Never runs in dry-run mode.
 */
export function swapIntoPlace(plan: DryRunPlan): void {
  if (existsSync(plan.backupPath)) {
    throw new Error(
      `refusing to overwrite existing rollback copy ${plan.backupPath} — ` +
        `delete it manually first (it may be a previous migration's backup)`
    )
  }
  for (const suffix of SIDECAR_SUFFIXES) {
    if (existsSync(`${plan.backupPath}${suffix}`)) {
      throw new Error(
        `refusing to overwrite existing ${plan.backupPath}${suffix} — delete it manually first`
      )
    }
  }
  // Re-check the lock right before the rename: the app must not have
  // been started between the copy and the swap.
  releaseSourceLock(lockSourceForMigration(plan.dbPath))

  renameSync(plan.dbPath, plan.backupPath)
  try {
    // Sidecars follow the file they belong to: the plaintext ones go
    // with the rollback copy, never next to the encrypted file.
    moveSidecars(plan.dbPath, plan.backupPath)
    renameSync(plan.cipherPath, plan.dbPath)
    moveSidecars(plan.cipherPath, plan.dbPath)
  } catch (err) {
    // Put the original back — the swap must be all-or-nothing.
    moveSidecars(plan.backupPath, plan.dbPath)
    renameSync(plan.backupPath, plan.dbPath)
    throw err
  }
}

/**
 * Encrypt every file, then swap them all in. Nothing is swapped until every
 * copy is verified; when a swap fails, the files already swapped go back to
 * their plain originals, so the install never ends up half encrypted.
 */
export function encryptAll(plans: readonly DryRunPlan[]): void {
  const copied: DryRunPlan[] = []
  const swapped: DryRunPlan[] = []
  try {
    for (const plan of plans) {
      const result = createEncryptedCopy(plan.dbPath, plan.passphraseFile, false)
      copied.push(plan)
      process.stdout.write(`ciphered copy created and verified: ${plan.dbPath}\n`)
      for (const t of result.tables) {
        process.stdout.write(`  ${t.table}: ${t.sourceRows} rows\n`)
      }
    }
    for (const plan of plans) {
      swapIntoPlace(plan)
      swapped.push(plan)
    }
    process.stdout.write('\n')
  } catch (err) {
    for (const plan of swapped.reverse()) {
      renameSync(plan.dbPath, plan.cipherPath)
      renameSync(plan.backupPath, plan.dbPath)
    }
    for (const plan of copied) {
      if (existsSync(plan.cipherPath)) unlinkSync(plan.cipherPath)
    }
    throw err
  }
}

export function printEnvBlock(plan: DryRunPlan): string {
  const dir = dirname(plan.dbPath)
  const file = basename(plan.passphraseFile)
  return [
    'Start the app with encryption enabled:',
    '',
    `  set ${DB_CIPHER_ENV}=1`,
    `  set ${DB_PASSPHRASE_FILE_ENV}=${plan.passphraseFile}`,
    '',
    `  # in the packaged app's working dir this is the userData path:`,
    `  #   ${dir}\\erp.db`,
    '',
    `Keep the passphrase file OUT of the app directory: ${file} is`,
    `read once at boot, then the app never re-reads it.`,
    '',
  ].join('\n')
}

export function printPostMigration(plan: DryRunPlan): string {
  return [
    `Migration complete. The live file is now encrypted:`,
    `  ${plan.dbPath}`,
    ``,
    `The unencrypted original is kept for rollback:`,
    `  ${plan.backupPath}`,
    ``,
    `Verify the app boots ONCE against the encrypted file, then SECURELY`,
    `delete the rollback copy — it is your whole database in PLAINTEXT,`,
    `and a plain \`del\` leaves the bytes recoverable on disk:`,
    ``,
    `  del ${plan.backupPath}`,
    `  cipher /w:${dirname(plan.backupPath)}      (Windows: wipe free space afterwards)`,
    ``,
    `  (or use Sysinternals \`sdelete\`; on SSDs prefer full-disk encryption`,
    `  such as BitLocker, since overwriting cannot be guaranteed there.)`,
    `Also delete any ${basename(plan.backupPath)}-wal / -shm / -journal files next to it.`,
    ``,
    `⚠️  Losing the passphrase loses everything. There is no recovery,`,
    `no support backdoor, and no "forgot my passphrase" flow. Keep it`,
    `in a password manager and keep a snapshot backup (Settings ▸`,
    `Backup) taken BEFORE the swap — a snapshot is the only way back`,
    `once the rollback copy is gone.`,
    ``,
  ].join('\n')
}

export async function run(options: CliOptions): Promise<number> {
  try {
    // Fail fast with the install instruction when the opt-in package
    // is missing — even a dry-run needs it to prove the plan. The
    // synchronous check mirrors the require the actual open uses, so
    // tests can exercise the absent path deterministically.
    if (!isCipherPackageInstalled()) {
      process.stderr.write(
        `${CIPHER_PACKAGE} is not installed.\n` +
          `Encryption-at-rest is an OPT-IN extra — install it, then re-run:\n\n` +
          `  npm install ${CIPHER_PACKAGE}\n` +
          `  npm run rebuild:native\n\n` +
          `See docs/security/encryption-at-rest.md for the full opt-in path.\n`
      )
      return EXIT.CIPHER_UNAVAILABLE
    }

    const plan = inspectSource(options.dbPath, options.passphraseFile)
    const plans = [
      plan,
      ...listCompanyFiles(options.dbPath).map((file) =>
        inspectSource(file, options.passphraseFile)
      ),
    ]
    for (const each of plans) process.stdout.write(formatPlan(each))
    if (options.dryRun) {
      process.stdout.write('\n(dry-run — no files were created, renamed, or deleted)\n')
      return EXIT.OK
    }
    process.stdout.write('\n')

    encryptAll(plans)
    process.stdout.write(printEnvBlock(plan))
    for (const each of plans) process.stdout.write(printPostMigration(each))
    return EXIT.OK
  } catch (err) {
    process.stderr.write(`migrate-to-encrypted: ${(err as Error).message}\n`)
    return EXIT.FAILED
  }
}

// Run when invoked directly via `npx tsx scripts/migrate-to-encrypted.ts`.
// The `process.argv[1]` check is the standard "am I the main module"
// guard — it lets tests `import { run, parseArgs, ... }` and exercise
// the pipeline without re-entering the CLI.
if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const parsed = parseArgs(process.argv.slice(2))
  if ('usage' in parsed) {
    process.stderr.write(usage())
    process.exitCode = EXIT.USAGE
  } else {
    const code = await run(parsed)
    if (code !== 0) process.exit(code)
  }
}
