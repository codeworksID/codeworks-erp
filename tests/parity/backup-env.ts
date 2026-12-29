/**
 * Parity environment for plan tauri-port-backup.
 *
 * Backups work on real files, so every scenario gets its own temporary
 * folder per backend:
 *
 *   <root>/data            the app data folder (userData / Tauri app data)
 *   <root>/data/erp.db     the database file
 *   <root>/data/backups    snapshots
 *   <root>/drive/...       the "Google Drive" folder for off-site copies
 *   <root>/outside         a folder outside the app data folder
 *
 * The bridge gets its dialogs and secure storage through bridge ops.
 *
 * `boot()` starts the bridge with `dataDir`, where `erp_core::boot::prepare`
 * and `Core::attach_data_dir` run the start-up order: restore check,
 * pre-migration copy, open + migrate, restore audit.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type Backend, bridgeRequest } from './harness'

// ── Per-scenario folders ──────────────────────────────────────────────────

export interface BackupEnv {
  readonly root: string
  readonly dataDir: string
  readonly dbPath: string
  readonly backupsDir: string
  /** The synced cloud folder chosen in offsite:configure. */
  readonly folder: string
  readonly outside: string
}

export function makeEnv(): BackupEnv {
  const root = mkdtempSync(join(tmpdir(), 'erp-bk-'))
  const dataDir = join(root, 'data')
  const outside = join(root, 'outside')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(outside, { recursive: true })
  return {
    root,
    dataDir,
    dbPath: join(dataDir, 'erp.db'),
    backupsDir: join(dataDir, 'backups'),
    folder: join(root, 'drive', 'CodeWorks ERP Backup'),
    outside,
  }
}

export function dropEnv(env: BackupEnv): void {
  try {
    rmSync(env.root, { recursive: true, force: true })
  } catch {
    // A file still held open on Windows; the OS temp cleaner takes it.
  }
}

/** Sorted file names in `dir`, or [] when it does not exist. */
export function names(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : []
}

/** Replace the scenario root with `<root>` and use `/` separators. */
export function norm<T>(value: T, env: BackupEnv): T {
  const text = JSON.stringify(value)
  const rootJson = JSON.stringify(env.root).slice(1, -1)
  const out = text.split(rootJson).join('<root>').replace(/\\\\/g, '/')
  return JSON.parse(out) as T
}

// ── Start-up ──────────────────────────────────────────────────────────────

/**
 * Start a backend on `env` the way the app starts: a pending restore is
 * applied before the database opens, a safety copy is taken before
 * migrations, and a restore is audited in the restored database.
 */
export async function boot(
  backend: Backend,
  env: BackupEnv,
  options: { sealing?: boolean } = {}
): Promise<void> {
  const sealing = options.sealing ?? true
  await backend.start({ dbPath: env.dbPath, dataDir: env.dataDir })
  await bridgeRequest('setSealing', { available: sealing })
  await bridgeRequest('setDialog', { folder: null, file: null })
}

/** Close the backend (the database file stays). */
export async function shutDown(backend: Backend): Promise<void> {
  await backend.stop()
}

// ── Host answers ──────────────────────────────────────────────────────────

/** What the next folder / file dialog returns (null = cancelled). */
export async function setDialog(
  _backend: Backend,
  answers: { folder: string | null; file: string | null }
): Promise<void> {
  await bridgeRequest('setDialog', answers)
}

/** Turn secure storage on or off for the running backend. */
export async function setSealing(_backend: Backend, available: boolean): Promise<void> {
  await bridgeRequest('setSealing', { available })
}

/** How many times the core asked the shell to restart. */
export async function restartRequests(): Promise<number> {
  return (await bridgeRequest('restartRequests')) as number
}

/** One nightly run: auto snapshot, off-site copy, then keep the newest 7 auto snapshots. */
export async function runScheduledBackup(
  _backend: Backend,
  _env: BackupEnv
): Promise<{ path: string }> {
  return (await bridgeRequest('runScheduledBackup')) as { path: string }
}

/** True when the start-up catch-up backup should run (newest older than 24h or none). */
export async function catchUpDue(_backend: Backend, _env: BackupEnv): Promise<boolean> {
  return (await bridgeRequest('catchUpDue')) as boolean
}

// ── Hand-made archives ────────────────────────────────────────────────────

/** Write a zip with the given entries (deflated), like yazl does in the app. */
export async function writeZip(
  path: string,
  entries: ReadonlyArray<{ name: string; data: Buffer }>
): Promise<void> {
  const { ZipFile } = await import('yazl')
  const { createWriteStream } = await import('node:fs')
  const { pipeline } = await import('node:stream/promises')
  const zip = new ZipFile()
  for (const entry of entries) zip.addBuffer(entry.data, entry.name, { compress: true })
  zip.end()
  await pipeline(zip.outputStream, createWriteStream(path))
}

/** A small SQLite file built with plain SQL (for "not an ERP database" cases). */
export async function sqliteFile(path: string, sql: string): Promise<Buffer> {
  const { readFileSync } = await import('node:fs')
  const db = new DatabaseSync(path)
  try {
    db.exec(sql)
  } finally {
    db.close()
  }
  return readFileSync(path)
}

/** Every entry of a zip, in archive order. */
export async function readZip(path: string): Promise<Array<{ name: string; data: Buffer }>> {
  const yauzl = await import('yauzl')
  const zip = await new Promise<import('yauzl').ZipFile>((resolve, reject) => {
    yauzl.open(path, { lazyEntries: true }, (err, zf) => (err ? reject(err) : resolve(zf)))
  })
  const out: Array<{ name: string; data: Buffer }> = []
  await new Promise<void>((resolve, reject) => {
    zip.on('error', reject)
    zip.on('end', () => resolve())
    zip.on('entry', (entry: import('yauzl').Entry) => {
      zip.openReadStream(entry, (err, stream) => {
        if (err) return reject(err)
        const chunks: Buffer[] = []
        stream.on('data', (c: Buffer) => chunks.push(c))
        stream.on('end', () => {
          out.push({ name: entry.fileName, data: Buffer.concat(chunks) })
          zip.readEntry()
        })
        stream.on('error', reject)
      })
    })
    zip.readEntry()
  })
  zip.close()
  return out
}

export function writeText(path: string, text: string): void {
  writeFileSync(path, text, 'utf8')
}
