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
 * The TypeScript backend reads its data folder, dialogs and secure storage
 * from `backupElectronMock` (register it in each test file with
 * `vi.mock('electron', async () => (await import('./backup-env')).backupElectronMock)`).
 * The Rust backend gets the same answers through bridge ops.
 *
 * `boot()` replays the start-up order of src/main/index.ts on the
 * TypeScript side (restore check, pre-migration copy, open + migrate,
 * restore audit) and simply starts the bridge with `dataDir` on the Rust
 * side, where `erp_core::boot::prepare` + `Core::attach_data_dir` do the same.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { electronMock } from './electron-mock'
import { type Backend, bridgeRequest, MIGRATIONS_DIR } from './harness'

// ── Electron stand-in with a movable data folder ──────────────────────────

const SEAL_PREFIX = Buffer.from('TESTSEAL', 'utf8')

export const mockState = {
  userData: join(tmpdir(), 'erp-parity-ts'),
  /** Answer of the next folder dialog; null = cancelled. */
  folder: null as string | null,
  /** Answer of the next file dialog; null = cancelled. */
  file: null as string | null,
  /** Secure storage (DPAPI / safeStorage) available. */
  sealing: true,
}

/** Reversible stand-in for safeStorage; the Rust bridge uses the same prefix. */
export const FAKE_SAFE_STORAGE = {
  isEncryptionAvailable: () => mockState.sealing,
  encryptString: (plain: string) => Buffer.concat([SEAL_PREFIX, Buffer.from(plain, 'utf8')]),
  decryptString: (sealed: Buffer) => {
    if (!sealed.subarray(0, SEAL_PREFIX.length).equals(SEAL_PREFIX)) {
      throw new Error('not sealed by this PC')
    }
    return sealed.subarray(SEAL_PREFIX.length).toString('utf8')
  },
}

export const backupElectronMock = {
  ...electronMock,
  app: { ...electronMock.app, getPath: () => mockState.userData },
  dialog: {
    showOpenDialog: async (options: { properties?: string[] }) => {
      const answer = options.properties?.includes('openDirectory')
        ? mockState.folder
        : mockState.file
      return answer === null
        ? { canceled: true, filePaths: [] }
        : { canceled: false, filePaths: [answer] }
    },
  },
  safeStorage: FAKE_SAFE_STORAGE,
}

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

/** Newest migration this app ships (index.ts passes the same thunk). */
async function latestMigrationMillis(): Promise<number> {
  const snap = await import('../../src/main/backup/snapshot')
  return Math.max(0, ...snap.readMigrationJournal(MIGRATIONS_DIR).map((e) => e.when))
}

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
  if (backend.name === 'rust') {
    await backend.start({ dbPath: env.dbPath, dataDir: env.dataDir })
    await bridgeRequest('setSealing', { available: sealing })
    await bridgeRequest('setDialog', { folder: null, file: null })
    return
  }

  mockState.userData = env.dataDir
  mockState.sealing = sealing
  mockState.folder = null
  mockState.file = null
  const restore = await import('../../src/main/backup/restore')
  const snap = await import('../../src/main/backup/snapshot')
  const restoreHandler = await import('../../src/main/ipc/restore-handler')

  const pendingFile = join(env.dataDir, restore.RESTORE_PENDING_FILENAME)
  const pending = await restore.readRestorePending(pendingFile)
  if (pending && restoreHandler.isPathInsideBackups(env.backupsDir, pending.snapshotPath)) {
    const latest = await latestMigrationMillis()
    await restore.performRestore({
      snapshotPath: pending.snapshotPath,
      pendingFile,
      dbPath: env.dbPath,
      extractDir: join(env.dataDir, 'restore-extract'),
      latestMigrationMillis: () => latest,
    })
  }

  if (existsSync(env.dbPath)) {
    const Database = (await import('better-sqlite3')).default
    const db = new Database(env.dbPath)
    try {
      const copy = await snap.backupBeforeMigrations(db, env.dataDir, MIGRATIONS_DIR)
      if (!copy.ok) throw new Error(`pre-migration backup failed: ${copy.reason}`)
    } finally {
      db.close()
    }
  }

  await backend.start({ dbPath: env.dbPath })
  const connection = await import('../../src/main/db/connection')
  restore.recordPendingRestoreAudit(connection.getDb(), env.dataDir)
  const offsite = await import('../../src/main/ipc/offsite-handler')
  offsite.setOffsiteSafeStorage(FAKE_SAFE_STORAGE)
}

/** Close the backend (the database file stays). */
export async function shutDown(backend: Backend): Promise<void> {
  await backend.stop()
}

// ── Host answers ──────────────────────────────────────────────────────────

/** What the next folder / file dialog returns (null = cancelled). */
export async function setDialog(
  backend: Backend,
  answers: { folder: string | null; file: string | null }
): Promise<void> {
  if (backend.name === 'rust') {
    await bridgeRequest('setDialog', answers)
    return
  }
  mockState.folder = answers.folder
  mockState.file = answers.file
}

/** Turn secure storage on or off for the running backend. */
export async function setSealing(backend: Backend, available: boolean): Promise<void> {
  if (backend.name === 'rust') {
    await bridgeRequest('setSealing', { available })
    return
  }
  mockState.sealing = available
}

/** Rust only: how many times the core asked the shell to restart. */
export async function restartRequests(): Promise<number> {
  return (await bridgeRequest('restartRequests')) as number
}

/**
 * One nightly run: auto snapshot, off-site copy, then keep the
 * newest 7 auto snapshots. The TypeScript side runs the same three steps
 * as `startBackupScheduler` (src/main/backup/scheduler.ts) with the
 * `afterSnapshot` hook of src/main/index.ts.
 */
export async function runScheduledBackup(
  backend: Backend,
  env: BackupEnv
): Promise<{ path: string }> {
  if (backend.name === 'rust') {
    return (await bridgeRequest('runScheduledBackup')) as { path: string }
  }
  const snap = await import('../../src/main/backup/snapshot')
  const connection = await import('../../src/main/db/connection')
  const offsite = await import('../../src/main/ipc/offsite-handler')
  const meta = await snap.createSnapshot({
    db: connection.getDb(),
    destDir: env.backupsDir,
    kind: 'auto',
  })
  await offsite.copyAfterSnapshot(meta.path)
  await snap.pruneSnapshots({ dir: env.backupsDir, keep: 7, kind: 'auto' })
  return { path: meta.path }
}

/** True when the start-up catch-up backup should run (newest older than 24h or none). */
export async function catchUpDue(backend: Backend, env: BackupEnv): Promise<boolean> {
  if (backend.name === 'rust') {
    return (await bridgeRequest('catchUpDue')) as boolean
  }
  const snap = await import('../../src/main/backup/snapshot')
  const scheduler = await import('../../src/main/backup/scheduler')
  const newest = (await snap.listSnapshots({ dir: env.backupsDir, kind: 'all' }))[0]?.createdAt
  return newest === undefined || Date.now() - newest > scheduler.CATCH_UP_AFTER_MS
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
  const Database = (await import('better-sqlite3')).default
  const { readFileSync } = await import('node:fs')
  const db = new Database(path)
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
