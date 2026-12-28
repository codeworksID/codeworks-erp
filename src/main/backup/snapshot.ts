/**
 * Hot-safe database snapshots (plan todo 34; consumed by todo 27's
 * backup UI).
 *
 * `createSnapshot()` produces a point-in-time backup of the live ERP
 * database that is **transaction-correct under concurrent reads and
 * writes**. It does so via better-sqlite3's `db.backup(dest)` — the
 * binding for SQLite's `sqlite3_backup` API — which is the ONLY safe
 * way to snapshot a WAL-mode database while it is in use:
 *
 *   - `sqlite3_backup_*` reads the SOURCE through SQLite's own page
 *     cache and WAL, so it always sees a consistent committed state.
 *   - The destination it writes is a standalone, single-file database:
 *     `sqlite3_backup` FOLDS THE WAL IN. The backup file therefore
 *     needs no `-wal`/`-shm` companions and is safe to zip on its own.
 *   - `fs.copyFile` on the live `.db` is deliberately NOT used anywhere
 *     in this module. Copying just the main file (while the WAL holds
 *     un-checkpointed pages) yields a torn or stale snapshot. The
 *     concurrency test (`tests/backup-concurrency.test.ts`) asserts the
 *     snapshot captured DURING a write still opens with correct data —
 *     which a raw `fs.copyFile` would fail.
 *
 * The module is pure Node + better-sqlite3 (no Electron), and every
 * dependency (`db`, `destDir`, `now`) is injectable so the test suite
 * runs against `mkdtemp` dirs with no real `userData`.
 *
 * Scheduling (nightly auto-rotate) is NOT here — that is todo 27's
 * concern, built on top of these create/list/prune primitives.
 *
 * Filenames (UTC, documented): `erp-{yyyymmdd-hhmmss}[-manual][-N].zip`
 * where the stamp is the snapshot instant in **UTC** (not local time —
 * a machine moving timezones or a DST jump can never reorder or collide
 * snapshots). `-manual` marks a user-initiated backup; those never count
 * toward the nightly keep-N rotation. `-N` is a collision suffix when two
 * snapshots land in the same second (the name is reserved with an
 * exclusive create, so concurrent snapshots never overwrite each other).
 *
 * Integrity: every archive carries a `manifest.json` entry with the
 * sha256 of the `erp.db` entry, and a `<zip>.sha256` sidecar holding the
 * archive digest. Restore verifies both (see restore.ts).
 */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, mkdirSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import Database from 'better-sqlite3'
import * as yauzl from 'yauzl'
import { ZipFile } from 'yazl'
import {
  CompanyUnavailableError,
  companyFileName,
  companyIds,
  getCompanyDb,
} from '../db/company-pool'
import { type DbKeyResult, isHomeDb, openDatabaseFile, resolveDbKey } from '../db/connection'

/** Who triggered a snapshot. Manual snapshots are excluded from nightly rotation. */
export type SnapshotKind = 'auto' | 'manual'

/** Metadata for a successfully created snapshot. */
export interface SnapshotMeta {
  ok: true
  /** Absolute path to the `.zip` archive. */
  path: string
  /** Size of the archive in bytes. */
  sizeBytes: number
  /** sha256 hex digest of the archive bytes. */
  sha256: string
  /** Epoch ms of the snapshot (from the UTC filename stamp when listed). */
  createdAt: number
  /** `auto` (nightly scheduler) or `manual` (user-initiated). */
  kind?: SnapshotKind | undefined
}

export interface CreateSnapshotArgs {
  /** The open better-sqlite3 handle to snapshot (the LIVE db). */
  db: Database.Database
  /** Directory the archive is written to (created if missing). */
  destDir: string
  /** Clock injection for the filename stamp (defaults to Date.now). */
  now?: Date | undefined
  /** Defaults to `auto` (counts toward rotation). Pass `manual` for user backups. */
  kind?: SnapshotKind | undefined
  /**
   * Cipher key for an encrypted live DB. Defaults to resolving it from
   * the live DB's directory (no-op / disabled for plaintext installs).
   */
  cipherKey?: DbKeyResult | undefined
  /**
   * The other companies' open databases. Defaults to every company of the
   * install when `db` is the home file, else none.
   */
  companies?: readonly CompanyDb[] | undefined
}

export interface CompanyDb {
  id: number
  db: Database.Database
}

/** Zip entry of a company file, built from the integer id only. */
export function companyEntryName(id: number): string {
  return `companies/${companyFileName(id)}`
}

/** The name (not path) of the single DB file stored inside a snapshot zip. */
export const SNAPSHOT_DB_ENTRY = 'erp.db'

/** The manifest entry written into every snapshot zip. */
export const SNAPSHOT_MANIFEST_ENTRY = 'manifest.json'

/** Suffix of the sidecar file holding the archive's sha256 hex digest. */
export const SNAPSHOT_SHA256_SUFFIX = '.sha256'

/** Shape of `manifest.json` inside a snapshot zip. */
export interface SnapshotManifest {
  format: 1
  kind: SnapshotKind
  createdAt: string
  dbEntry: string
  /** sha256 hex of the uncompressed `erp.db` entry. */
  dbSha256: string
  dbSizeBytes: number
  /** True when the `erp.db` entry is SQLCipher-encrypted. */
  encrypted: boolean
  /** Company files beside the home file; absent when there is only one company. */
  companies?: SnapshotCompanyEntry[]
}

export interface SnapshotCompanyEntry {
  id: number
  entry: string
  sha256: string
  sizeBytes: number
}

/** `yyyymmdd-hhmmss` in UTC — the documented filename convention. */
export function stampUtc(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const y = now.getUTCFullYear()
  const mo = pad(now.getUTCMonth() + 1)
  const d = pad(now.getUTCDate())
  const h = pad(now.getUTCHours())
  const mi = pad(now.getUTCMinutes())
  const s = pad(now.getUTCSeconds())
  return `${y}${mo}${d}-${h}${mi}${s}`
}

/** sha256 hex of a file, streamed (never loads the whole file into memory). */
export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(file), hash)
  return hash.digest('hex')
}

/** Resolve the cipher key for a live handle (disabled for :memory: / temp DBs). */
function keyForHandle(db: Database.Database): DbKeyResult {
  const name = db.name
  if (name === '' || name === ':memory:') return { enabled: false }
  return resolveDbKey({ userDataDir: dirname(name) })
}

/**
 * Copy the live DB into a standalone single-file DB at `dest`.
 *
 * Plain mode: `db.backup()` (sqlite3_backup — hot-safe, folds the WAL in).
 * Cipher mode: `VACUUM INTO`, which writes the target with the source's
 * cipher + key, then the copy is re-opened WITH the key and
 * integrity-checked so a plaintext (or garbage) copy can never be zipped.
 */
async function copyLiveDb(db: Database.Database, dest: string, key: DbKeyResult): Promise<void> {
  if (!key.enabled) {
    await db.backup(dest)
    return
  }
  if ('error' in key) throw new Error(`cipher key unavailable: ${key.error}`)
  db.prepare('VACUUM INTO ?').run(dest)
  const check = openDatabaseFile(dest, { readonly: true, fileMustExist: true, key })
  try {
    if (check.pragma('quick_check', { simple: true }) !== 'ok') {
      throw new Error('encrypted snapshot failed quick_check')
    }
  } finally {
    check.close()
  }
}

/**
 * Reserve a unique archive path with an exclusive create. A second
 * snapshot in the same second gets `-1`, `-2`, … appended.
 */
async function reserveZipPath(
  destDir: string,
  stem: string
): Promise<{ path: string; handle: import('node:fs/promises').FileHandle }> {
  for (let n = 0; n < 1000; n++) {
    const name = n === 0 ? `${stem}.zip` : `${stem}-${n}.zip`
    const path = join(destDir, name)
    try {
      const handle = await open(path, 'wx')
      return { path, handle }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
  }
  throw new Error(`could not reserve a unique snapshot name for ${stem}`)
}

/**
 * Every other company of the install. A backup that silently left one out
 * would be worse than none, so an unavailable company fails the snapshot.
 */
function installCompanies(db: Database.Database): CompanyDb[] {
  if (!isHomeDb(db)) return []
  return companyIds().map((id) => {
    try {
      return { id, db: getCompanyDb(id) }
    } catch (err) {
      if (err instanceof CompanyUnavailableError) {
        throw new Error(`backup_company_unavailable: ${id}`)
      }
      throw err
    }
  })
}

/**
 * Create a point-in-time snapshot of the live database.
 *
 * Pipeline: `db.backup(tempDir/erp.db)` (hot-safe, folds WAL in) →
 * the same for every other company → sha256 each → zip `erp.db`,
 * `manifest.json` and `companies/company-<N>.db` into
 * `destDir/erp-{yyyymmdd-hhmmss}[-manual][-N].zip` (UTC stamp) → write
 * the `<zip>.sha256` sidecar → delete the temp file.
 *
 * @returns `{ ok: true, ... }` on success. The caller's `db` stays open
 *          and usable throughout.
 */
export async function createSnapshot(args: CreateSnapshotArgs): Promise<SnapshotMeta> {
  const { db, destDir } = args
  const now = args.now ?? new Date()
  const kind: SnapshotKind = args.kind ?? 'auto'
  const key = args.cipherKey ?? keyForHandle(db)
  const companies = args.companies ?? installCompanies(db)

  await mkdir(destDir, { recursive: true })

  // Back up into a fresh temp dir so `.backup()` owns a clean target
  // and never collides with a stale file.
  const workDir = await mkdtemp(join(tmpdir(), 'erp-snapshot-'))
  const tempDbPath = join(workDir, SNAPSHOT_DB_ENTRY)
  const stem = `erp-${stampUtc(now)}${kind === 'manual' ? '-manual' : ''}`
  let reserved: Awaited<ReturnType<typeof reserveZipPath>> | undefined

  try {
    // Hot-safe, transaction-correct snapshot. NEVER fs.copyFile on the live .db.
    await copyLiveDb(db, tempDbPath, key)
    const companyEntries: SnapshotCompanyEntry[] = []
    for (const company of companies) {
      const copy = join(workDir, companyFileName(company.id))
      await copyLiveDb(company.db, copy, key)
      companyEntries.push({
        id: company.id,
        entry: companyEntryName(company.id),
        sha256: await sha256File(copy),
        sizeBytes: (await stat(copy)).size,
      })
    }

    const manifest: SnapshotManifest = {
      format: 1,
      kind,
      createdAt: now.toISOString(),
      dbEntry: SNAPSHOT_DB_ENTRY,
      dbSha256: await sha256File(tempDbPath),
      dbSizeBytes: (await stat(tempDbPath)).size,
      encrypted: key.enabled,
      ...(companyEntries.length > 0 ? { companies: companyEntries } : {}),
    }

    reserved = await reserveZipPath(destDir, stem)
    const zip = new ZipFile()
    zip.addFile(tempDbPath, SNAPSHOT_DB_ENTRY, { compress: true })
    zip.addBuffer(Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'), SNAPSHOT_MANIFEST_ENTRY)
    for (const { id, entry } of companyEntries) {
      zip.addFile(join(workDir, companyFileName(id)), entry, { compress: true })
    }
    zip.end()
    await pipeline(zip.outputStream, reserved.handle.createWriteStream())
    const zipPath = reserved.path

    const { size } = await stat(zipPath)
    const sha256 = await sha256File(zipPath)
    await writeFile(`${zipPath}${SNAPSHOT_SHA256_SUFFIX}`, `${sha256}\n`, 'utf8')

    return { ok: true, path: zipPath, sizeBytes: size, sha256, createdAt: now.getTime(), kind }
  } catch (err) {
    // Never leave a half-written archive under a real snapshot name.
    if (reserved !== undefined) {
      await reserved.handle.close().catch(() => {})
      await rm(reserved.path, { force: true }).catch(() => {})
    }
    throw err
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

/** Regex matching a snapshot archive filename produced by createSnapshot. */
const SNAPSHOT_FILE_RE =
  /^erp-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(-manual)?(?:-(\d+))?\.zip$/

/** Read the recorded archive digest from the sidecar, or null when absent. */
export async function readSnapshotSha256Sidecar(zipPath: string): Promise<string | null> {
  try {
    const raw = (await readFile(`${zipPath}${SNAPSHOT_SHA256_SUFFIX}`, 'utf8')).trim()
    return /^[0-9a-f]{64}$/.test(raw) ? raw : null
  } catch {
    return null
  }
}

/**
 * List all snapshots in `dir`, newest first (desc by `createdAt`).
 *
 * `createdAt` is derived from the UTC filename stamp; same-second
 * collisions order by their `-N` suffix. The digest comes from the
 * `.sha256` sidecar when present (no full re-read), else it is streamed.
 */
export async function listSnapshots(args: {
  dir: string
  kind?: SnapshotKind | 'all' | undefined
}): Promise<SnapshotMeta[]> {
  const { dir } = args
  const wanted = args.kind ?? 'all'
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }

  const metas: Array<SnapshotMeta & { seq: number }> = []
  for (const name of names) {
    const parsed = parseSnapshotName(name)
    if (parsed === null) continue
    if (wanted !== 'all' && parsed.kind !== wanted) continue
    const path = join(dir, name)
    try {
      const info = await stat(path)
      if (!info.isFile()) continue
      const sha256 = (await readSnapshotSha256Sidecar(path)) ?? (await sha256File(path))
      metas.push({
        ok: true,
        path,
        sizeBytes: info.size,
        sha256,
        createdAt: parsed.createdAt,
        kind: parsed.kind,
        seq: parsed.seq,
      })
    } catch {
      // A snapshot that vanished between readdir and stat is skipped.
    }
  }

  return metas
    .sort((a, b) => b.createdAt - a.createdAt || b.seq - a.seq)
    .map(({ seq: _seq, ...meta }) => meta)
}

/** Parse an `erp-{yyyymmdd-hhmmss}[-manual][-N].zip` name (UTC stamp). */
function parseSnapshotName(
  name: string
): { createdAt: number; kind: SnapshotKind; seq: number } | null {
  const m = SNAPSHOT_FILE_RE.exec(name)
  if (!m) return null
  const [, y, mo, d, h, mi, s, manual, seq] = m
  return {
    createdAt: Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)),
    kind: manual === undefined ? 'auto' : 'manual',
    seq: seq === undefined ? 0 : Number(seq),
  }
}

/**
 * Delete all but the newest `keep` snapshots of `kind` (default `auto`,
 * i.e. the nightly rotation — manual backups are never rotated away
 * unless `kind: 'manual'` or `'all'` is passed explicitly). Returns the
 * deleted paths. The `.sha256` sidecar goes with its archive.
 */
export async function pruneSnapshots(args: {
  dir: string
  keep?: number | undefined
  kind?: SnapshotKind | 'all' | undefined
}): Promise<{ deleted: string[] }> {
  const keep = args.keep ?? 7
  const metas = await listSnapshots({ dir: args.dir, kind: args.kind ?? 'auto' })
  const toDelete = metas.slice(keep)
  const deleted: string[] = []
  for (const meta of toDelete) {
    await rm(meta.path, { force: true }).catch(() => {})
    await rm(`${meta.path}${SNAPSHOT_SHA256_SUFFIX}`, { force: true }).catch(() => {})
    deleted.push(meta.path)
  }
  return { deleted }
}

// ── Migration journal + pre-migration safety copy ───────────────────

/** One entry of drizzle's `meta/_journal.json`. */
export interface JournalEntry {
  tag: string
  when: number
}

/**
 * Read drizzle's migration journal (`<folder>/meta/_journal.json`).
 * Returns `[]` when the file is missing or malformed.
 */
export function readMigrationJournal(migrationsFolder: string): JournalEntry[] {
  try {
    const raw = JSON.parse(
      readFileSync(join(migrationsFolder, 'meta', '_journal.json'), 'utf8')
    ) as { entries?: Array<{ tag?: unknown; when?: unknown }> }
    return (raw.entries ?? [])
      .filter((e) => typeof e.tag === 'string' && typeof e.when === 'number')
      .map((e) => ({ tag: e.tag as string, when: e.when as number }))
  } catch {
    return []
  }
}

/**
 * The `created_at` (folderMillis) of the newest migration applied to
 * `db`, `null` when `__drizzle_migrations` is absent/empty.
 */
export function lastAppliedMigrationMillis(db: Database.Database): number | null {
  try {
    const row = db.prepare('SELECT MAX(created_at) AS m FROM __drizzle_migrations').get() as
      | { m: number | string | null }
      | undefined
    if (row === undefined || row.m === null) return null
    const n = Number(row.m)
    return Number.isFinite(n) ? n : null
  } catch {
    return null
  }
}

/** True when `db` has at least one user table (i.e. it is not a brand-new file). */
function hasUserTables(db: Database.Database): boolean {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
    )
    .get() as { n: number }
  return row.n > 0
}

export type BackupBeforeMigrationsResult =
  | { ok: true; pending: number; path: string | null }
  | { ok: false; pending: number; reason: string }

/**
 * Pre-migration safety copy. When the journal has migrations newer than
 * the newest one applied to `db`, take a hot-safe `db.backup()` copy to
 * `userData/backups/pre-migrate-<utc stamp>.db` BEFORE the migrator runs.
 * A brand-new (empty) DB or an up-to-date DB is a no-op.
 *
 * `journal` is the journal entries (from `readMigrationJournal`) or the
 * migrations folder to read them from. The caller should abort boot (or
 * at least not migrate) when this returns `ok: false`.
 */
export async function backupBeforeMigrations(
  db: Database.Database,
  userDataDir: string,
  journal: readonly JournalEntry[] | string,
  now: Date = new Date()
): Promise<BackupBeforeMigrationsResult> {
  const entries = typeof journal === 'string' ? readMigrationJournal(journal) : journal
  const last = lastAppliedMigrationMillis(db)
  const pending = entries.filter((e) => last === null || e.when > last).length
  if (pending === 0 || !hasUserTables(db)) {
    return { ok: true, pending, path: null }
  }
  try {
    const dir = join(userDataDir, 'backups')
    await mkdir(dir, { recursive: true })
    const stamp = `${stampUtc(now)}-${String(now.getUTCMilliseconds()).padStart(3, '0')}`
    const dest = join(dir, `pre-migrate-${stamp}.db`)
    await copyLiveDb(db, dest, keyForHandle(db))
    return { ok: true, pending, path: dest }
  } catch (err) {
    return { ok: false, pending, reason: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * The same safety copy for a company file (plan multi-company, D11), as
 * `pre-migrate-company-<N>-<stamp>.db`. Synchronous, because company files
 * open on first use inside a call: `VACUUM INTO` writes a consistent copy
 * with the source's cipher. Throws when the copy fails, so the file is
 * never migrated without one.
 */
export function copyBeforeCompanyMigrations(
  db: Database.Database,
  userDataDir: string,
  migrationsFolder: string,
  companyId: number,
  now: Date = new Date()
): string | null {
  const last = lastAppliedMigrationMillis(db)
  const pending = readMigrationJournal(migrationsFolder).some((e) => last === null || e.when > last)
  if (!pending || !hasUserTables(db)) return null
  const dir = join(userDataDir, 'backups')
  mkdirSync(dir, { recursive: true })
  const stamp = `${stampUtc(now)}-${String(now.getUTCMilliseconds()).padStart(3, '0')}`
  const dest = join(dir, `pre-migrate-company-${companyId}-${stamp}.db`)
  db.prepare('VACUUM INTO ?').run(dest)
  return dest
}

/**
 * Extract the `erp.db` entry of a snapshot archive into a temp file and
 * open it as a better-sqlite3 handle.
 *
 * This is a TEST / future-restore helper: it proves a snapshot is a
 * valid zip containing a readable single-file DB (todo 28's restore
 * flow will build its atomic-swap on top of the same unzip step).
 * The caller owns the returned handle and the temp file.
 */
export async function extractSnapshotDb(zipPath: string): Promise<Database.Database> {
  const entryPath = await unzipDbToTemp(zipPath)
  const db = new Database(entryPath)
  return db
}

/** Unzip a snapshot's `erp.db` entry to a fresh temp file; return its path. */
async function unzipDbToTemp(zipPath: string): Promise<string> {
  const zipfile = await new Promise<yauzl.ZipFile>((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zf) => {
      if (err) reject(err)
      else resolve(zf)
    })
  })

  try {
    const entry = await new Promise<yauzl.Entry>((resolve, reject) => {
      zipfile.once('error', reject)
      zipfile.readEntry()
      zipfile.once('entry', (e) => resolve(e))
      zipfile.once('end', () => reject(new Error('snapshot zip is empty')))
    })

    const destPath = join(await mkdtemp(join(tmpdir(), 'erp-extract-')), basename(entry.fileName))
    const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) => {
      zipfile.openReadStream(entry, (err, rs) => {
        if (err) reject(err)
        else resolve(rs)
      })
    })
    await pipeline(stream, createWriteStream(destPath))
    return destPath
  } finally {
    zipfile.close()
  }
}
