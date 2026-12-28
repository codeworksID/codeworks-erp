/**
 * better-sqlite3 main-process singleton (plan todo 8).
 *
 * The entire main process opens exactly ONE database handle for the
 * lifetime of the app. This module owns that handle and enforces the
 * discipline:
 *
 *   - `initDb(dbPath)` — the single creation point. Opens a
 *     `better-sqlite3.Database`, applies the plan-mandated pragma
 *     trio (journal_mode = WAL, foreign_keys = ON, synchronous =
 *     NORMAL), and stores the handle as the module singleton. Does
 *     NOT run migrations.
 *   - `applyMigrations(db, migrationsFolder)` — applies pending
 *     Drizzle SQL migrations against an open handle. Called by
 *     `src/main/index.ts` immediately after `initDb`. Split out from
 *     `initDb` so tests can open a `:memory:` DB without dragging in
 *     the migration runner.
 *   - `getDb()` — returns the singleton. THROWS if `initDb` has not
 *     been called (fail-fast, no silent auto-init, so a missing boot
 *     wiring fails loudly instead of half-booting without a DB).
 *   - `closeDb()` — closes the handle and resets the singleton.
 *     Idempotent (safe to call twice).
 *
 * The renderer NEVER receives this handle — it crosses the IPC
 * boundary only as typed, Zod-validated data (see `src/main/ipc`).
 *
 * The path must be passed explicitly so tests can use `:memory:` or
 * a temp file. The default production path is decided by the caller
 * (`src/main/index.ts`): `path.join(app.getPath('userData'), 'erp.db')`.
 *
 * Encryption-at-rest (plan todo 40): the V1 default is UNENCRYPTED.
 * When `ERP_DB_CIPHER=1` (plus `ERP_DB_PASSPHRASE_FILE`) is set, the
 * open goes through `better-sqlite3-multiple-ciphers` and the pragma
 * trio runs AFTER the cipher key is applied. The encrypted path is
 * async (dynamic import of the opt-in package) — `initDb` still looks
 * synchronous to callers who do not await it, so the plain default is
 * untouched. See `docs/security/encryption-at-rest.md`.
 *
 * Key storage: packaged builds keep the DB key sealed with Electron
 * `safeStorage` in `userData/db-key.bin` (see `resolveDbKey`); the
 * `ERP_DB_PASSPHRASE_FILE` plaintext file is accepted in dev/tests only.
 * Backup snapshots and restore checks open DB files through
 * `openDatabaseFile` so they work in both modes.
 */
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'

import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { currentCompanyId, HOME_COMPANY_ID } from './company-context'
import { closeCompanies, getCompanyDb } from './company-pool'

/** CJS `require` bound to this module — lets us load the opt-in cipher fork synchronously. */
const requireFromHere = createRequire(import.meta.url)

/**
 * Encryption-at-rest env contract (plan todo 40). V1 ships with an
 * UNENCRYPTED SQLite database (defaults OFF). Turning encryption on is
 * a deliberate, opt-in operator decision documented in
 * `docs/security/encryption-at-rest.md`; these two variables are the
 * whole contract:
 *
 *   - `ERP_DB_CIPHER=1`            — run `initDb` against a SQLCipher
 *                                    build of better-sqlite3
 *                                    (`better-sqlite3-multiple-ciphers`)
 *                                    and unlock the file with a key.
 *   - `ERP_DB_PASSPHRASE_FILE`     — path to a file whose FIRST line is
 *                                    the passphrase. Read from a file
 *                                    (never argv, never an env value)
 *                                    so the passphrase does not leak via
 *                                    `ps`, shell history, or the process
 *                                    environment of child processes.
 *
 * The passphrase file is read ONCE per process at `initDb` time. The
 * bytes are trimmed of one trailing newline (a file written by
 * `echo -n` or an editor saves the exact passphrase); the trim is
 * deliberately shallow — ONLY `\n`/`\r\n`, never surrounding
 * whitespace — so a passphrase that legitimately starts or ends with a
 * space stays intact.
 *
 * When `ERP_DB_CIPHER=1` is set but the ciphered package is not
 * installed, `initDb` fails loudly with the exact install command —
 * an encrypted install must not silently degrade to plaintext.
 */
export const DB_CIPHER_ENV = 'ERP_DB_CIPHER'
export const DB_PASSPHRASE_FILE_ENV = 'ERP_DB_PASSPHRASE_FILE'

/** `better-sqlite3-multiple-ciphers` — drop-in SQLCipher fork (plan todo 40). */
export const CIPHER_PACKAGE = 'better-sqlite3-multiple-ciphers'

/**
 * Load the active cipher config from the environment (plan todo 40).
 *
 * Returns a discriminated union so callers can branch exhaustively:
 *
 *   - `{ enabled: false }`   — `ERP_DB_CIPHER` is unset/not `1`.
 *                              V1 default: open plaintext. NOT an error.
 *   - `{ enabled: true, passphrase, passphraseFile }` — encryption on.
 *   - `{ enabled: true, error }` — encryption was requested but the
 *                              passphrase file is unreadable/empty —
 *                              never a silent fallback to plaintext.
 *
 * This is a pure env read: no module state, no throws. The passphrase
 * is NOT cached at module scope — it is re-read on every call so
 * `initDb` (which runs once per process anyway) always sees the file
 * as it exists at open time, and so tests can point the env at
 * different files without a reset hook.
 */
export type CipherEnv =
  | { enabled: false; passphrase?: never; passphraseFile?: never; error?: never }
  | { enabled: true; passphrase: string; passphraseFile: string; error?: never }
  | { enabled: true; passphrase?: never; passphraseFile?: never; error: string }

export function loadCipherEnv(env: NodeJS.ProcessEnv = process.env): CipherEnv {
  if (env[DB_CIPHER_ENV] !== '1') {
    return { enabled: false }
  }
  const passphraseFile = env[DB_PASSPHRASE_FILE_ENV]
  if (passphraseFile === undefined || passphraseFile === '') {
    return {
      enabled: true,
      error: `${DB_CIPHER_ENV}=1 requires ${DB_PASSPHRASE_FILE_ENV} to point at a passphrase file (see docs/security/encryption-at-rest.md)`,
    }
  }
  let passphrase: string
  try {
    // Trim ONE trailing newline (LF or CRLF) so a file written with a
    // terminal echo/printf does not bake a stray newline into the key.
    passphrase = readFileSync(passphraseFile, 'utf8').replace(/\r?\n$/, '')
  } catch (err) {
    return {
      enabled: true,
      error: `${DB_PASSPHRASE_FILE_ENV}=${passphraseFile} is not readable: ${(err as Error).message}`,
    }
  }
  if (passphrase === '') {
    return {
      enabled: true,
      error: `${DB_PASSPHRASE_FILE_ENV}=${passphraseFile} is empty: refusing to encrypt with an empty passphrase`,
    }
  }
  return { enabled: true, passphrase, passphraseFile }
}

// ── DB key management (safeStorage) ─────────────────────────────────
//
// The passphrase FILE above is a dev/test convenience only: a plaintext
// key sitting next to the database defeats encryption at rest. In a
// packaged build the key lives in `userData/db-key.bin`, a blob sealed
// with Electron `safeStorage` (DPAPI on Windows, Keychain on macOS,
// libsecret/kwallet on Linux) so it is only usable by the same OS user.
//
// Cipher mode is ON when `ERP_DB_CIPHER=1` OR the sealed key blob
// exists (the blob is only ever written when encryption was enabled, so
// its presence means "this install is encrypted" — never silently fall
// back to a plaintext open). Cipher mode is NOT on by default and needs
// a SQLCipher-capable build (`better-sqlite3-multiple-ciphers`); the
// stock better-sqlite3 13 build has no codec.

/** File name of the safeStorage-sealed DB key, inside userData. */
export const DB_KEY_BLOB_FILENAME = 'db-key.bin'

/** The subset of Electron's `safeStorage` this module needs (injectable for tests). */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(sealed: Buffer): string
}

export interface ResolveDbKeyOptions {
  /** Directory holding `db-key.bin` (normally userData = dirname(dbPath)). */
  userDataDir: string
  env?: NodeJS.ProcessEnv | undefined
  /** Electron safeStorage; resolved lazily from `electron` when omitted. */
  safeStorage?: SafeStorageLike | undefined
  /** True in a packaged build — the passphrase-file path is refused there. */
  isPackaged?: boolean | undefined
  /** Create + seal a fresh random key when cipher mode is on but no blob exists. */
  createIfMissing?: boolean | undefined
}

export type DbKeyResult =
  | { enabled: false }
  | { enabled: true; passphrase: string; source: 'safeStorage' | 'passphraseFile' }
  | { enabled: true; error: string }

function lazySafeStorage(): { safeStorage?: SafeStorageLike; isPackaged?: boolean } {
  try {
    const electron = requireFromHere('electron') as typeof import('electron')
    if (typeof electron === 'object' && electron !== null && electron.safeStorage !== undefined) {
      return { safeStorage: electron.safeStorage, isPackaged: electron.app?.isPackaged === true }
    }
  } catch {
    // Not running under Electron (vitest / scripts).
  }
  return {}
}

/**
 * Resolve the DB cipher key. Never throws; never returns a plaintext
 * fallback when encryption was requested.
 *
 * Order: sealed blob (safeStorage) → dev/test passphrase file (refused
 * in packaged builds) → when `createIfMissing`, generate a 256-bit
 * random key and seal it.
 */
export function resolveDbKey(options: ResolveDbKeyOptions): DbKeyResult {
  const env = options.env ?? process.env
  const lazy =
    options.safeStorage === undefined || options.isPackaged === undefined ? lazySafeStorage() : {}
  const safeStorage = options.safeStorage ?? lazy.safeStorage
  const isPackaged = options.isPackaged ?? lazy.isPackaged ?? false
  const blobPath = join(options.userDataDir, DB_KEY_BLOB_FILENAME)
  const blobExists = existsSync(blobPath)

  if (env[DB_CIPHER_ENV] !== '1' && !blobExists) {
    return { enabled: false }
  }

  if (blobExists) {
    if (safeStorage === undefined || !safeStorage.isEncryptionAvailable()) {
      return { enabled: true, error: 'safeStorage is unavailable: cannot unseal the DB key' }
    }
    try {
      const passphrase = safeStorage.decryptString(readFileSync(blobPath))
      if (passphrase === '') return { enabled: true, error: 'sealed DB key is empty' }
      return { enabled: true, passphrase, source: 'safeStorage' }
    } catch (err) {
      return { enabled: true, error: `cannot unseal the DB key: ${(err as Error).message}` }
    }
  }

  // Dev/test only: the plaintext passphrase file.
  if (!isPackaged && env[DB_PASSPHRASE_FILE_ENV]) {
    const fromFile = loadCipherEnv(env)
    if (fromFile.enabled && fromFile.error === undefined) {
      return { enabled: true, passphrase: fromFile.passphrase, source: 'passphraseFile' }
    }
    return { enabled: true, error: fromFile.enabled ? (fromFile.error ?? 'unknown') : 'disabled' }
  }

  if (options.createIfMissing === true) {
    if (safeStorage === undefined || !safeStorage.isEncryptionAvailable()) {
      return { enabled: true, error: 'safeStorage is unavailable: refusing to store a DB key' }
    }
    const passphrase = randomBytes(32).toString('hex')
    mkdirSync(options.userDataDir, { recursive: true })
    writeFileSync(blobPath, safeStorage.encryptString(passphrase), { mode: 0o600 })
    return { enabled: true, passphrase, source: 'safeStorage' }
  }

  return {
    enabled: true,
    error: isPackaged
      ? `${DB_CIPHER_ENV}=1 but no sealed DB key (${DB_KEY_BLOB_FILENAME}) exists`
      : `${DB_CIPHER_ENV}=1 requires ${DB_PASSPHRASE_FILE_ENV} (dev) or a sealed ${DB_KEY_BLOB_FILENAME}`,
  }
}

export interface OpenDatabaseFileOptions {
  readonly?: boolean | undefined
  fileMustExist?: boolean | undefined
  /** Cipher key result; resolved from `dirname(dbFile)` when omitted. */
  key?: DbKeyResult | undefined
}

/**
 * Open an arbitrary DB file (snapshot, restore candidate, pre-restore
 * checkpoint) the same way the live DB is opened: through the cipher
 * fork with the key when cipher mode is on, plain better-sqlite3
 * otherwise. Throws when cipher mode is on but the key is unavailable.
 */
export function openDatabaseFile(
  dbFile: string,
  options: OpenDatabaseFileOptions = {}
): Database.Database {
  const key = options.key ?? { enabled: false }
  if (key.enabled) {
    if ('error' in key) throw new Error(`cipher key unavailable: ${key.error}`)
    return openCipherDatabase(dbFile, key.passphrase, {
      readonly: options.readonly === true,
      nativeBinding: resolveNativeBinding(),
    })
  }
  return new Database(dbFile, {
    readonly: options.readonly === true,
    fileMustExist: options.fileMustExist === true,
    nativeBinding: resolveNativeBinding(),
  })
}

/**
 * The runtime surface a SQLCipher-capable `Database` adds over plain
 * better-sqlite3: the `key()`/`rekey()` helpers. Only the opt-in fork
 * (better-sqlite3-multiple-ciphers) implements them; the interface
 * keeps the plain `Database` type honest about what cipher handles can
 * do.
 */
export interface CipherDatabase extends Database.Database {
  /** Unlock a SQLCipher-encrypted database with a raw byte key. */
  key(key: Buffer): number
  /** Encrypt (or re-encrypt) the database with a raw byte key. */
  rekey(key: Buffer): number
}

/**
 * True when the opt-in cipher package resolves from this project.
 * Synchronous (module-bound require.resolve) so callers — the wizard's
 * pre-flight, `initDb` — can fail fast with the install instruction
 * before any ESM dynamic import is attempted.
 */
export function isCipherPackageInstalled(): boolean {
  try {
    requireFromHere.resolve(CIPHER_PACKAGE)
    return true
  } catch {
    return false
  }
}

/**
 * Open the SQLCipher fork of better-sqlite3 and unlock the file with a
 * passphrase (plan todo 40).
 *
 * Used by the operator-facing migration wizard
 * (`scripts/migrate-to-encrypted.ts`), by the encrypted-mode smoke
 * test, and by `initDb` when `ERP_DB_CIPHER=1`. The cipher pragma
 * sequence MUST run before anything else touches the file, and the
 * passphrase is passed as a raw byte buffer via the fork's `key()`
 * helper (NOT interpolated into a `PRAGMA key = '...'` string) so
 * quoting/escaping bugs cannot corrupt the key and the passphrase
 * never appears in an error message.
 *
 * The caller is responsible for `close()` on the returned handle.
 *
 * @throws if the package is not installed (prints the opt-in install
 *         command), the file cannot be opened, or the key is rejected
 *         (a wrong passphrase surfaces on the first real read).
 */
export function openCipherDatabase(
  dbPath: string,
  passphrase: string,
  options: { readonly?: boolean; nativeBinding?: string | undefined } = {}
): CipherDatabase {
  // Loaded via module-bound require (NOT a static import) so the plain
  // build and the entire V1-default test suite work when the opt-in
  // package is absent. The fork is CJS; `require` keeps this function
  // synchronous so `initDb` stays sync in BOTH modes.
  if (!isCipherPackageInstalled()) {
    throw new Error(
      `${CIPHER_PACKAGE} is not installed. Encryption-at-rest is an OPT-IN extra; ` +
        `install it with:\n\n` +
        `  npm install ${CIPHER_PACKAGE}\n` +
        `  npm run rebuild:native\n\n` +
        `See docs/security/encryption-at-rest.md for the full opt-in path.`
    )
  }
  // The fork's default export is the `Database` class itself
  // (better-sqlite3-compatible). The @types package for the fork is
  // not installed; the value is structurally identical to the plain
  // Database, which is what we type it as.
  const CipherDatabaseCtor = requireFromHere(CIPHER_PACKAGE) as typeof Database
  const db = new CipherDatabaseCtor(dbPath, {
    readonly: options.readonly === true,
    // fileMustExist is NOT passed for the create path: the wizard
    // opens a brand-new sibling file (which must be created, then
    // keyed before any write). For existing files (cipher mode boot,
    // verification) the plain better-sqlite3 open below throws
    // "unable to open database file" anyway when the file is missing,
    // so the caller's error message still surfaces.
    ...(options.nativeBinding === undefined ? {} : { nativeBinding: options.nativeBinding }),
  }) as CipherDatabase
  // SQLCipher-compatible cipher mode (the fork's default is sqleet;
  // this project pins the SQLCipher dialect for ecosystem tooling).
  // Order matters: cipher + legacy BEFORE key.
  db.pragma("cipher = 'sqlcipher'")
  db.pragma('legacy = 4')
  db.key(Buffer.from(passphrase, 'utf8'))
  return db
}

/**
 * Explicit path to the Electron-ABI native addon when running inside a
 * packaged app.
 *
 * electron-rebuild compiles better-sqlite3 against Electron's ABI but
 * writes the artifact to `bin/<platform>-<arch>-<modules>/` (prebuildify
 * layout) while leaving `build/Release/` at the Node-ABI build from
 * `npm install`. better-sqlite3's loader defaults to `build/Release/`
 * via `bindings()` unless a `nativeBinding` option is passed — so a
 * packaged Electron app would load the Node-ABI `.node` and crash with
 * "was compiled against a different Node.js version".
 *
 * The packaged app resolves its own path via `app.getAppPath()`. Electron
 * runs with `ELECTRON_RUN_AS_NODE` only under test tooling, which has no
 * business opening the real DB. In dev (electron-vite / vitest under
 * Node), the plain `new Database(path)` path is used and this option is
 * left undefined.
 */
export function resolveNativeBinding(): string | undefined {
  if (process.env.ELECTRON_RUN_AS_NODE === '1') {
    return undefined
  }
  try {
    const { app } = require('electron') as typeof import('electron')
    const appPath = app.getAppPath()
    const addonRelPath = join(
      'node_modules',
      'better-sqlite3',
      'bin',
      `${process.platform}-${process.arch}-${process.versions.modules}`
    )
    // `statx` can transiently ENOENT on some storage layers right after
    // electron-builder unpacks native modules; an open is ground truth.
    for (const candidate of [
      resolve(join(appPath, addonRelPath, 'better_sqlite3.node')),
      // smart-unpack puts .node files in app.asar.unpacked/ — NOT visible
      // via app.getAppPath().
      resolve(join(appPath, '..', 'app.asar.unpacked', addonRelPath, 'better_sqlite3.node')),
    ]) {
      try {
        const fd = openSync(candidate, 'r')
        closeSync(fd)
        return candidate
      } catch {
        // try next candidate
      }
    }
    return undefined
  } catch {
    return undefined
  }
}

let database: Database.Database | undefined

/** The migrations folder last applied to the home file; company files use it too. */
let migrationsFolderOfHome: string | undefined

const NOT_INITIALIZED =
  'DB not initialized: call initDb(dbPath) before getDb(). ' +
  'This is a fail-fast guard — the main process must open the DB ' +
  'before any IPC handler or service can touch it.'

/**
 * Open (or replace) the singleton database handle.
 *
 * Creates the parent directory if it does not exist (so the default
 * `userData/erp.db` path works on first run). Applies the pragma trio
 * synchronously before returning. Does NOT run migrations — call
 * `applyMigrations(db, folder)` separately.
 *
 * @throws if a database is already open (re-init guard — the caller
 *         must `closeDb()` first).
 */
export function initDb(dbPath: string): Database.Database {
  if (database) {
    throw new Error('DB already initialized: closeDb() before calling initDb() again.')
  }

  // `:memory:` has no parent directory to create; `dirname(':memory:')`
  // is `.` which mkdirSync tolerates. For real file paths this ensures
  // the `userData` directory exists before better-sqlite3 opens it.
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true })
  }

  // Encryption-at-rest (plan todo 40): when ERP_DB_CIPHER=1, initDb
  // opens through the SQLCipher fork and applies the key BEFORE the
  // pragma trio. Default (env absent) is the plain better-sqlite3 open
  // — V1 ships UNENCRYPTED. An unreadable/empty passphrase file throws
  // (never a silent fallback to plaintext).
  //
  // The key comes from the safeStorage-sealed blob in userData (packaged
  // builds) or the dev/test passphrase file — see `resolveDbKey`.
  const cipher: DbKeyResult =
    dbPath === ':memory:'
      ? { enabled: false }
      : resolveDbKey({
          userDataDir: dirname(dbPath),
          // Only mint a new key for a brand-new DB — keying an existing
          // plaintext file would just fail with "not a database".
          createIfMissing: !existsSync(dbPath),
        })
  if (cipher.enabled) {
    if ('error' in cipher) {
      throw new Error(`initDb: ${cipher.error}`)
    }
    const db = openCipherDatabase(dbPath, cipher.passphrase, {
      nativeBinding: resolveNativeBinding(),
    })
    db.pragma('journal_mode = WAL')
    db.pragma('foreign_keys = ON')
    db.pragma('synchronous = NORMAL')
    database = db
    return database
  }

  const db = new Database(dbPath, { nativeBinding: resolveNativeBinding() })

  // Plan-mandated pragma trio. Order matters: journal_mode must be set
  // before any write; foreign_keys must be set per-connection (SQLite
  // does not persist it); synchronous = NORMAL is the WAL-safe
  // durability/performance tradeoff.
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.pragma('synchronous = NORMAL')

  database = db
  return database
}

/**
 * Apply all pending Drizzle SQL migrations from `migrationsFolder`
 * (which contains `meta/_journal.json` + `NNNN_*.sql` files emitted
 * by `drizzle-kit generate`). Idempotent: Drizzle records applied
 * hashes in `__drizzle_migrations` and skips already-applied entries.
 *
 * Pass an explicit handle (typically `getDb()`) so this function is
 * testable against any open DB, not just the singleton.
 */
export function applyMigrations(db: Database.Database, migrationsFolder: string): void {
  const drizzleDb = drizzle(db)
  migrate(drizzleDb, { migrationsFolder: resolve(migrationsFolder) })
  if (db === database) migrationsFolderOfHome = resolve(migrationsFolder)
}

/** The folder company files are migrated from (set by the home's migration). */
export function homeMigrationsFolder(): string {
  if (migrationsFolderOfHome === undefined) {
    throw new Error('The home database has not been migrated yet')
  }
  return migrationsFolderOfHome
}

/**
 * The home file: company 1's data plus the install-wide tables (users,
 * sessions, login_attempts, companies, company_users). Read and write
 * those tables through this handle only.
 *
 * @throws if `initDb` has not been called yet (or has been closed).
 */
export function getHomeDb(): Database.Database {
  if (!database) {
    throw new Error(NOT_INITIALIZED)
  }
  return database
}

/** True when `db` is the open home file. */
export function isHomeDb(db: Database.Database): boolean {
  return database !== undefined && db === database
}

/**
 * The database of the company the current call works in (see
 * `./company-context.ts`); the home file outside any company.
 *
 * @throws if `initDb` has not been called yet (or has been closed).
 */
export function getDb(): Database.Database {
  const home = getHomeDb()
  const id = currentCompanyId()
  return id === undefined || id === HOME_COMPANY_ID ? home : getCompanyDb(id)
}

/**
 * Close the singleton database handle and reset it. Idempotent.
 */
export function closeDb(): void {
  if (database) {
    closeCompanies()
    database.close()
    database = undefined
    migrationsFolderOfHome = undefined
  }
}
