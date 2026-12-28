/**
 * Restore flow (plan todo 28) — atomic, relaunch-based database restore.
 *
 * The restore is split into two halves that run in DIFFERENT processes:
 *
 *   `requestRestore(...)`  — runs in the LIVE app. Writes a
 *     `restore-pending.json` marker (snapshot path + sha256 + requestedAt
 *     + the requesting actor) and returns. The IPC layer then quits the
 *     app. This function is Electron-free on purpose: the caller owns the
 *     `app.quit()` so the module stays testable under Node.
 *
 *   `performRestore(...)`  — runs at the NEXT boot, BEFORE the database
 *     handle is opened (see src/main/index.ts). It:
 *       1. reads `restore-pending.json` and verifies the snapshot zip's
 *          sha256 against the digest recorded at request time, or the
 *          `<zip>.sha256` sidecar written when the snapshot was created
 *          — mismatch aborts with `sha256_mismatch`;
 *       2. extracts the snapshot's `erp.db` (yauzl) into a temp file
 *          under `extractDir` and checks it against the zip's
 *          `manifest.json` digest (`sha256_mismatch` on drift);
 *       3. verifies the extracted file opens (with the cipher key when
 *          cipher mode is on) and `PRAGMA integrity_check` returns `ok`
 *          — else `corrupt_snapshot`;
 *       4. verifies it is an ERP database (`not_erp_snapshot`) whose
 *          newest applied migration is not newer than this app's journal
 *          (`snapshot_newer_than_app`);
 *       5. writes a pending-audit marker (consumed after boot by
 *          `recordPendingRestoreAudit`, which writes the `restore_db`
 *          audit row INTO the restored DB);
 *       6. checkpoints the live DB (`wal_checkpoint(TRUNCATE)`) with a
 *          short-lived connection, then moves `erp.db` + `erp.db-wal` +
 *          `erp.db-shm` together to `erp.db.bak-pre-restore[-wal|-shm]`
 *          and renames the extracted file onto `erp.db`. No stale
 *          `-wal`/`-shm` is ever left beside the restored file (SQLite
 *          would replay a foreign WAL over it);
 *       7. re-runs `integrity_check` on the swapped-in file and ROLLS BACK
 *          (restores the pre-restore triple) on failure;
 *       8. swaps every company file the same way (plan multi-company, D11):
 *          `manifest.companies` was checked in steps 2-4, before anything
 *          moved. Current company files are set aside as
 *          `.bak-pre-restore`, also when the snapshot holds none;
 *       9. deletes `restore-pending.json` only after a successful swap.
 *
 * SAFETY INVARIANTS (from the plan):
 *   - better-sqlite3 MUST NOT hold the live handle during the swap. The
 *     boot path never opens the DB before calling this.
 *   - The swap uses `fs.rename` ONLY — never `fs.copyFile` (a copy of a
 *     WAL-mode DB is torn/stale). The extracted file is a folded
 *     single-file DB (produced by `db.backup()` in snapshot.ts).
 *   - Restores are whole-snapshot only. No partial / per-table restore.
 *   - The API is path-based; restricting which paths may be requested
 *     (only snapshots inside userData/backups) is the IPC layer's job.
 */
import { createWriteStream, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type Database from 'better-sqlite3'
import * as yauzl from 'yauzl'
import { auditRowInsert } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { companiesDir, companyFileName } from '../db/company-pool'
import { type DbKeyResult, openDatabaseFile, resolveDbKey } from '../db/connection'
import {
  companyEntryName,
  lastAppliedMigrationMillis,
  readSnapshotSha256Sidecar,
  SNAPSHOT_DB_ENTRY,
  SNAPSHOT_MANIFEST_ENTRY,
  type SnapshotCompanyEntry,
  type SnapshotManifest,
  sha256File,
} from './snapshot'

/** The marker file written by `requestRestore` and consumed by `performRestore`. */
export const RESTORE_PENDING_FILENAME = 'restore-pending.json'

/** The rollback file kept next to the live db on a swap. */
export const RESTORE_BACKUP_SUFFIX = '.bak-pre-restore'

/** The result file written by `performRestore` for the renderer banner. */
export const RESTORE_LAST_RESULT_FILENAME = 'restore-last-result.json'

/** Marker telling the next boot to write the `restore_db` audit row into the restored DB. */
export const RESTORE_AUDIT_PENDING_FILENAME = 'restore-audit-pending.json'

/** SQLite companion files that must travel with the main DB file. */
const SIDE_SUFFIXES = ['-wal', '-shm'] as const

/**
 * Tables every ERP database has (created by the first migrations). A
 * snapshot without them is not an ERP DB and is refused.
 */
export const DEFAULT_REQUIRED_TABLES: readonly string[] = [
  '__drizzle_migrations',
  'users',
  'audit_log',
]

export interface RestorePending {
  snapshotPath: string
  requestedAt: number
  sha256?: string | undefined
  /** The authenticated user who requested the restore (audit attribution). */
  requestedBy?: string | null | undefined
}

export interface RequestRestoreArgs {
  snapshotPath: string
  pendingFile: string
  dbPath: string
  sha256?: string | undefined
}

export type RequestRestoreResult = { ok: true } | { ok: false; reason: string }

/**
 * Write the restore marker. Never throws — failures fold into
 * `{ ok: false, reason }`. When the caller passes no digest, the one
 * recorded in the snapshot's `.sha256` sidecar is pinned into the marker.
 */
export async function requestRestore(args: RequestRestoreArgs): Promise<RequestRestoreResult> {
  try {
    const pending: RestorePending = {
      snapshotPath: args.snapshotPath,
      requestedAt: Date.now(),
      requestedBy: getCurrentActorUserId(),
    }
    const sha256 = args.sha256 ?? (await readSnapshotSha256Sidecar(args.snapshotPath)) ?? undefined
    if (sha256 !== undefined) {
      pending.sha256 = sha256
    }
    await mkdir(dirname(args.pendingFile), { recursive: true })
    await writeFile(args.pendingFile, JSON.stringify(pending, null, 2), 'utf8')
    return { ok: true }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return { ok: false, reason }
  }
}

export interface PerformRestoreArgs {
  snapshotPath: string
  pendingFile: string
  dbPath: string
  extractDir: string
  /**
   * Newest migration (`when` / folderMillis) this app ships, or a
   * function returning it (e.g. reading `drizzle/meta/_journal.json`
   * via `readMigrationJournal`). A snapshot whose
   * `__drizzle_migrations` is newer is refused. Omit to skip the check.
   */
  latestMigrationMillis?: number | (() => number | null | undefined) | undefined
  /** Override the ERP table probe (tests). Defaults to DEFAULT_REQUIRED_TABLES. */
  requiredTables?: readonly string[] | undefined
  /** Cipher key; resolved from `dirname(dbPath)` when omitted. */
  cipherKey?: DbKeyResult | undefined
}

export type PerformRestoreResult =
  | { ok: true; restoredDbPath: string }
  | { ok: false; reason: string }

/** Read + parse the pending marker, or null when absent/invalid. */
export async function readRestorePending(pendingFile: string): Promise<RestorePending | null> {
  try {
    const raw = await readFile(pendingFile, 'utf8')
    const parsed = JSON.parse(raw) as Partial<RestorePending>
    if (typeof parsed.snapshotPath !== 'string' || parsed.snapshotPath.length === 0) {
      return null
    }
    return {
      snapshotPath: parsed.snapshotPath,
      requestedAt: typeof parsed.requestedAt === 'number' ? parsed.requestedAt : 0,
      ...(typeof parsed.sha256 === 'string' ? { sha256: parsed.sha256 } : {}),
      ...(typeof parsed.requestedBy === 'string' ? { requestedBy: parsed.requestedBy } : {}),
    }
  } catch {
    return null
  }
}

/** Company entries in a snapshot zip, by the only names we ever write. */
const COMPANY_ENTRY_RE = /^companies\/company-([1-9]\d{0,8})\.db$/

/** Company files in the companies folder (never the ones set aside). */
const COMPANY_FILE_RE = /^company-[1-9]\d*\.db$/

/**
 * Unzip a snapshot's `erp.db`, company files and manifest into
 * `extractDir`. Company files get a name built from their id, so a zip
 * entry can never choose where it lands.
 */
async function unzipSnapshot(
  zipPath: string,
  extractDir: string
): Promise<{ dbFile: string; manifest: SnapshotManifest | null; companies: Map<number, string> }> {
  await mkdir(extractDir, { recursive: true })

  const zipfile = await new Promise<yauzl.ZipFile>((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zf) => {
      if (err) reject(err)
      else resolve(zf)
    })
  })

  const readStream = (entry: yauzl.Entry): Promise<NodeJS.ReadableStream> =>
    new Promise((resolve, reject) => {
      zipfile.openReadStream(entry, (err, rs) => {
        if (err) reject(err)
        else resolve(rs)
      })
    })

  try {
    let dbFile: string | undefined
    let manifest: SnapshotManifest | null = null
    const companies = new Map<number, string>()
    await new Promise<void>((resolve, reject) => {
      zipfile.once('error', reject)
      zipfile.on('entry', (entry: yauzl.Entry) => {
        const name = basename(entry.fileName)
        const companyId = Number(COMPANY_ENTRY_RE.exec(entry.fileName)?.[1] ?? 0)
        const handle = async (): Promise<void> => {
          if (companyId > 1) {
            const dest = join(extractDir, companyFileName(companyId))
            await rm(dest, { force: true })
            await pipeline(await readStream(entry), createWriteStream(dest))
            companies.set(companyId, dest)
          } else if (name === SNAPSHOT_DB_ENTRY && dbFile === undefined) {
            const dest = join(extractDir, SNAPSHOT_DB_ENTRY)
            await rm(dest, { force: true })
            await pipeline(await readStream(entry), createWriteStream(dest))
            dbFile = dest
          } else if (name === SNAPSHOT_MANIFEST_ENTRY && entry.uncompressedSize < 64 * 1024) {
            const chunks: Buffer[] = []
            for await (const chunk of (await readStream(entry)) as AsyncIterable<Buffer>) {
              chunks.push(chunk)
            }
            try {
              manifest = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SnapshotManifest
            } catch {
              manifest = null
            }
          }
        }
        handle().then(() => zipfile.readEntry(), reject)
      })
      zipfile.once('end', () => resolve())
      zipfile.readEntry()
    })
    if (dbFile === undefined) throw new Error('snapshot zip has no erp.db entry')
    return { dbFile, manifest, companies }
  } finally {
    zipfile.close()
  }
}

/**
 * Check `manifest.companies` against the zip and the archived home file
 * before anything is swapped. Returns the entries to install, or why not.
 */
async function checkCompanies(
  unzipped: { dbFile: string; manifest: SnapshotManifest | null; companies: Map<number, string> },
  key: DbKeyResult
): Promise<Array<{ id: number; file: string }> | 'corrupt_snapshot' | 'sha256_mismatch'> {
  // Read from an untrusted file: every field is checked before use.
  const listed: unknown = unzipped.manifest?.companies ?? []
  if (!Array.isArray(listed)) return 'corrupt_snapshot'
  const wanted: Array<{ id: number; file: string; sha256: string }> = []
  for (const raw of listed) {
    const { id, entry, sha256 } = (raw ?? {}) as Partial<SnapshotCompanyEntry>
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 2) return 'corrupt_snapshot'
    if (entry !== companyEntryName(id) || wanted.some((w) => w.id === id)) return 'corrupt_snapshot'
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return 'corrupt_snapshot'
    const file = unzipped.companies.get(id)
    if (file === undefined) return 'corrupt_snapshot'
    wanted.push({ id, file, sha256 })
  }
  const known = withDbFile(unzipped.dbFile, key, (db) => {
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'companies'")
      .get()
    if (hasTable === undefined) return []
    return (
      db.prepare('SELECT id FROM companies WHERE id > 1 ORDER BY id').all() as Array<{ id: number }>
    ).map((r) => r.id)
  })
  const ids = wanted.map((w) => w.id).sort((a, b) => a - b)
  if (ids.join() !== known.join()) return 'corrupt_snapshot'
  for (const { file, sha256 } of wanted) {
    if ((await sha256File(file)) !== sha256) return 'sha256_mismatch'
    if (!integrityOk(file, key)) return 'corrupt_snapshot'
  }
  return wanted.map(({ id, file }) => ({ id, file }))
}

/**
 * Set every current company file aside and install the archived ones. On
 * failure everything is put back before throwing.
 */
async function swapCompanies(
  dbPath: string,
  archived: ReadonlyArray<{ id: number; file: string }>,
  key: DbKeyResult
): Promise<void> {
  const dir = companiesDir(dbPath)
  let current: string[] = []
  try {
    current = readdirSync(dir).filter((name) => COMPANY_FILE_RE.test(name))
  } catch {
    // No folder yet: this install has one company.
  }
  if (archived.length > 0) await mkdir(dir, { recursive: true })
  const undo: Array<() => Promise<void>> = []
  try {
    for (const name of current) {
      const path = join(dir, name)
      checkpointLiveDb(path, key)
      // First drop an older copy, so the undo can only ever bring back this one.
      await removeTriple(`${path}${RESTORE_BACKUP_SUFFIX}`)
      undo.push(async () => {
        if (!fileExists(`${path}${RESTORE_BACKUP_SUFFIX}`)) return
        await moveTriple(`${path}${RESTORE_BACKUP_SUFFIX}`, path)
      })
      await moveTriple(path, `${path}${RESTORE_BACKUP_SUFFIX}`)
    }
    for (const { id, file } of archived) {
      const path = join(dir, companyFileName(id))
      await removeTriple(path)
      undo.push(() => removeTriple(path))
      await rename(file, path)
    }
  } catch (err) {
    for (const step of undo.reverse()) await step().catch(() => {})
    throw err
  }
}

/** Open a candidate DB file (cipher-aware) read-only and run `fn` on it. */
function withDbFile<T>(dbFile: string, key: DbKeyResult, fn: (db: Database.Database) => T): T {
  const db = openDatabaseFile(dbFile, { readonly: true, fileMustExist: true, key })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

/** `PRAGMA integrity_check` on a candidate db file; true when `ok`. */
function integrityOk(dbFile: string, key: DbKeyResult): boolean {
  try {
    return withDbFile(dbFile, key, (db) => db.pragma('integrity_check', { simple: true }) === 'ok')
  } catch {
    return false
  }
}

/** ERP-shape probe: required tables present + migrations not newer than the app. */
function validateErpDb(
  dbFile: string,
  key: DbKeyResult,
  requiredTables: readonly string[],
  latest: number | null | undefined
): 'not_erp_snapshot' | 'snapshot_newer_than_app' | null {
  return withDbFile(dbFile, key, (db) => {
    const names = new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string
        }>
      ).map((r) => r.name)
    )
    if (requiredTables.some((t) => !names.has(t))) return 'not_erp_snapshot'
    if (latest !== null && latest !== undefined && names.has('__drizzle_migrations')) {
      const applied = lastAppliedMigrationMillis(db)
      if (applied !== null && applied > latest) return 'snapshot_newer_than_app'
    }
    return null
  })
}

function fileExists(p: string): boolean {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/**
 * Fold the live DB's WAL into the main file with a short-lived
 * connection so the pre-restore backup is complete on its own. Best
 * effort: a corrupt/locked live DB still gets moved aside (with its
 * WAL/SHM) by the swap below.
 */
function checkpointLiveDb(dbPath: string, key: DbKeyResult): void {
  if (!fileExists(dbPath)) return
  try {
    const db = openDatabaseFile(dbPath, { fileMustExist: true, key })
    try {
      db.pragma('wal_checkpoint(TRUNCATE)')
    } finally {
      db.close()
    }
  } catch {
    // Fall through — the -wal/-shm are moved together with the db file.
  }
}

/** Move `from[-wal|-shm]` → `to[-wal|-shm]` (main file first). Missing files are skipped. */
async function moveTriple(from: string, to: string): Promise<void> {
  for (const suffix of ['', ...SIDE_SUFFIXES]) {
    if (fileExists(`${from}${suffix}`)) {
      await rm(`${to}${suffix}`, { force: true })
      await rename(`${from}${suffix}`, `${to}${suffix}`)
    }
  }
}

async function removeTriple(p: string): Promise<void> {
  for (const suffix of ['', ...SIDE_SUFFIXES]) {
    await rm(`${p}${suffix}`, { force: true })
  }
}

/**
 * Replace `dbPath` with `source` using rename-only swaps, keeping the
 * old db + its WAL/SHM as `dbPath.bak-pre-restore[-wal|-shm]`.
 * Returns a rollback function that puts the original triple back.
 *
 * The caller guarantees no open better-sqlite3 handle on `dbPath`.
 */
async function atomicSwap(source: string, dbPath: string): Promise<() => Promise<void>> {
  const bak = `${dbPath}${RESTORE_BACKUP_SUFFIX}`
  const hadOriginal = fileExists(dbPath)

  const rollback = async (): Promise<void> => {
    await removeTriple(dbPath).catch(() => {})
    if (hadOriginal && fileExists(bak)) {
      await moveTriple(bak, dbPath).catch(() => {})
    }
  }

  try {
    if (hadOriginal) {
      await removeTriple(bak)
      await moveTriple(dbPath, bak)
    }
    // No stale companions may sit next to the restored file: SQLite would
    // treat a leftover -wal as belonging to the new db and replay it.
    for (const suffix of SIDE_SUFFIXES) await rm(`${dbPath}${suffix}`, { force: true })
    for (const suffix of SIDE_SUFFIXES) await rm(`${source}${suffix}`, { force: true })
    await rename(source, dbPath)
  } catch (err) {
    await rollback()
    throw err
  }
  return rollback
}

/** Resolve the `latestMigrationMillis` arg (number or thunk). */
function resolveLatest(
  arg: PerformRestoreArgs['latestMigrationMillis']
): number | null | undefined {
  return typeof arg === 'function' ? arg() : arg
}

/**
 * Perform the boot-time restore. See the module header for the exact
 * step order. Never throws — every failure folds into a discriminated
 * result. The `restore-last-result.json` file is written so the
 * renderer can surface a banner on the next launch.
 */
export async function performRestore(args: PerformRestoreArgs): Promise<PerformRestoreResult> {
  const { snapshotPath, pendingFile, dbPath, extractDir } = args
  const stateDir = dirname(pendingFile)
  const lastResultFile = join(stateDir, RESTORE_LAST_RESULT_FILENAME)
  const auditMarker = join(stateDir, RESTORE_AUDIT_PENDING_FILENAME)
  const fail = async (reason: string): Promise<PerformRestoreResult> => {
    await writeLastResultTo(lastResultFile, { success: false, reason, at: Date.now() }).catch(
      () => {}
    )
    return { ok: false, reason }
  }

  const pending = await readRestorePending(pendingFile)
  if (!pending) return fail('error')

  // 1. Archive digest: the one pinned at request time, else the sidecar
  //    written at snapshot creation. Legacy archives (pre-manifest) have
  //    neither and fall through to the manifest/integrity/ERP checks.
  let archiveSha: string
  try {
    archiveSha = await sha256File(snapshotPath)
  } catch {
    return fail('corrupt_snapshot')
  }
  const expected =
    pending.sha256 !== undefined && pending.sha256.length > 0
      ? pending.sha256
      : await readSnapshotSha256Sidecar(snapshotPath)
  if (expected !== null && expected !== archiveSha) return fail('sha256_mismatch')

  let key: DbKeyResult
  try {
    key = args.cipherKey ?? resolveDbKey({ userDataDir: dirname(dbPath) })
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err))
  }

  let extracted: string | undefined
  let extractedCompanies: string[] = []
  const dropExtracted = async (): Promise<void> => {
    for (const file of [extracted, ...extractedCompanies]) {
      if (file !== undefined) await rm(file, { force: true }).catch(() => {})
    }
  }
  let swapped = false
  try {
    const unzipped = await unzipSnapshot(snapshotPath, extractDir)
    extracted = unzipped.dbFile
    extractedCompanies = [...unzipped.companies.values()]

    // 2. Entry digest from the in-zip manifest.
    if (unzipped.manifest !== null && typeof unzipped.manifest.dbSha256 === 'string') {
      if ((await sha256File(extracted)) !== unzipped.manifest.dbSha256) {
        await dropExtracted()
        return fail('sha256_mismatch')
      }
    }

    // 3. Integrity.
    if (!integrityOk(extracted, key)) {
      await dropExtracted()
      return fail('corrupt_snapshot')
    }

    // 4. ERP shape + schema version.
    const shape = validateErpDb(
      extracted,
      key,
      args.requiredTables ?? DEFAULT_REQUIRED_TABLES,
      resolveLatest(args.latestMigrationMillis)
    )
    if (shape !== null) {
      await dropExtracted()
      return fail(shape)
    }

    const companies = await checkCompanies(unzipped, key)
    if (typeof companies === 'string') {
      await dropExtracted()
      return fail(companies)
    }

    // 5. Pending-audit marker — the restored DB gets its own audit row
    //    after boot (the live DB, where request-time auditing happened,
    //    is about to be replaced).
    const marker: RestoreAuditPending = {
      snapshotPath,
      sha256: archiveSha,
      requestedAt: pending.requestedAt,
      requestedBy: pending.requestedBy ?? null,
      restoredAt: Date.now(),
    }
    await writeFile(auditMarker, JSON.stringify(marker, null, 2), 'utf8')

    // 6. Checkpoint + swap.
    checkpointLiveDb(dbPath, key)
    const rollback = await atomicSwap(extracted, dbPath)
    swapped = true

    // 7. Post-swap verification; roll back on failure.
    if (!integrityOk(dbPath, key)) {
      await rollback()
      await rm(auditMarker, { force: true }).catch(() => {})
      return fail('post_swap_integrity_failed')
    }

    // 8. The other companies, all or nothing together with the home file.
    try {
      await swapCompanies(dbPath, companies, key)
    } catch (err) {
      await rollback()
      await rm(auditMarker, { force: true }).catch(() => {})
      throw err
    }
    await dropExtracted()

    // 9. Done.
    await unlink(pendingFile).catch(() => {})
    await writeLastResultTo(lastResultFile, { success: true, at: Date.now() })
    return { ok: true, restoredDbPath: dbPath }
  } catch (err) {
    // A zip that can't be read at all (or yields no usable erp.db entry)
    // is a corrupt snapshot, not a transient error.
    const reason =
      err instanceof Error && /central directory|not a zip|end of|snapshot zip/i.test(err.message)
        ? 'corrupt_snapshot'
        : err instanceof Error
          ? err.message
          : String(err)
    if (!swapped) await rm(auditMarker, { force: true }).catch(() => {})
    await dropExtracted()
    return fail(reason)
  }
}

// ── Post-boot audit of the restore ──────────────────────────────────

/** Shape of the pending-audit marker written during the swap. */
export interface RestoreAuditPending {
  snapshotPath: string
  sha256: string
  requestedAt: number
  requestedBy: string | null
  restoredAt: number
}

/**
 * After boot (DB open + migrations applied), write the `restore_db`
 * audit row into the RESTORED database and remove the marker. Safe to
 * call on every boot — a missing marker is a no-op. The requesting user
 * is attributed only when that user exists in the restored DB (the
 * audit FK would reject an unknown id); otherwise the id is kept in
 * `after`.
 *
 * @param markerDir directory holding the marker (userData — the
 *        directory of `restore-pending.json`).
 */
export function recordPendingRestoreAudit(
  db: Database.Database,
  markerDir: string
): { recorded: boolean } {
  const markerFile = join(markerDir, RESTORE_AUDIT_PENDING_FILENAME)
  let marker: Partial<RestoreAuditPending>
  try {
    if (!fileExists(markerFile)) return { recorded: false }
    marker = JSON.parse(readFileSync(markerFile, 'utf8')) as Partial<RestoreAuditPending>
  } catch {
    marker = {}
  }
  const requestedBy = typeof marker.requestedBy === 'string' ? marker.requestedBy : null
  let actor: string | null = null
  if (requestedBy !== null) {
    try {
      const row = db.prepare('SELECT id FROM users WHERE id = ?').get(requestedBy)
      actor = row === undefined ? null : requestedBy
    } catch {
      actor = null
    }
  }
  auditRowInsert(db, {
    actorUserId: actor,
    entity: 'backup',
    entityId: typeof marker.snapshotPath === 'string' ? marker.snapshotPath : 'unknown',
    action: 'restore_db',
    after: {
      snapshotPath: marker.snapshotPath ?? null,
      sha256: marker.sha256 ?? null,
      requestedAt: marker.requestedAt ?? null,
      restoredAt: marker.restoredAt ?? null,
      requestedBy,
    },
  })
  rmSync(markerFile, { force: true })
  return { recorded: true }
}

/** The `restore-last-result.json` shape read by the renderer banner. */
export interface RestoreLastResult {
  success: boolean
  reason?: string | undefined
  at: number
}

/** Write a last-result JSON at an explicit path (used by tests + boot). */
export async function writeLastResultTo(path: string, result: RestoreLastResult): Promise<void> {
  await mkdir(dirname(path), { recursive: true }).catch(() => {})
  await writeFile(path, JSON.stringify(result, null, 2), 'utf8')
}

/** Read the last-result file (returns null when absent/invalid). */
export async function readLastResult(path: string): Promise<RestoreLastResult | null> {
  try {
    const raw = await readFile(path, 'utf8')
    const parsed = JSON.parse(raw) as Partial<RestoreLastResult>
    if (typeof parsed.success !== 'boolean') return null
    return {
      success: parsed.success,
      ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
      at: typeof parsed.at === 'number' ? parsed.at : 0,
    }
  } catch {
    return null
  }
}
