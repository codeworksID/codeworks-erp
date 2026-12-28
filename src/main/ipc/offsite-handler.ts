/**
 * `offsite:` handlers (off-site backup copies and restore from a
 * `.erpbak` file). Electron-free: dialogs, `safeStorage`, the
 * DB and the restore request are injected by `registerIpcHandlers`.
 *
 * The folder lives in settings (`backup.offsite.dir`), so it comes back
 * with a restored database; the sealed key does not (it is per PC), so
 * a restored install asks for the recovery password again.
 */
import type Database from 'better-sqlite3'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import {
  assertWritableFolder,
  clearRecoveryPassword,
  copySnapshotOffsite,
  hasRecoveryPassword,
  importOffsiteBackup,
  listOffsiteCopies,
  OFFSITE_DIR_SETTING,
  OffsiteError,
  readBackupHeader,
  readLastResult,
  setRecoveryPassword,
  suggestedFolders,
} from '../backup/offsite'
import { createSnapshot } from '../backup/snapshot'
import type { SafeStorageLike } from '../db/connection'
import { getAllSettings, setSetting } from '../settings/service'

export interface OffsiteIpcDeps {
  userDataDir: string
  backupsDir: string
  safeStorage?: SafeStorageLike | undefined
  getDb: () => Database.Database
  pickFolder: () => Promise<string | null>
  pickFile: () => Promise<string | null>
  requestRestore: (snapshotName: string) => Promise<{ ok: true } | { ok: false; reason: string }>
}

let deps: OffsiteIpcDeps | null = null
/** Electron safeStorage, handed over at boot (tests mock `electron` without it). */
let safe: SafeStorageLike | undefined
/** The `.erpbak` the user picked last; restore only ever reads this one. */
let pickedFile: string | null = null

export function setOffsiteDeps(d: OffsiteIpcDeps | null): void {
  deps = d
  pickedFile = null
}

export function setOffsiteSafeStorage(s: SafeStorageLike | undefined): void {
  safe = s
}

function need(): OffsiteIpcDeps {
  if (!deps) throw new Error('offsite handlers are not configured')
  return deps.safeStorage || !safe ? deps : { ...deps, safeStorage: safe }
}

export function offsiteFolder(): string | null {
  const row = getAllSettings().find((s) => s.key === OFFSITE_DIR_SETTING)
  return row?.value ? row.value : null
}

type Envelope<T> = ({ ok: true } & T) | { ok: false; code: string; message: string }

async function run<T>(fn: () => Promise<T>): Promise<Envelope<T>> {
  try {
    return { ok: true, ...(await fn()) }
  } catch (err) {
    if (err instanceof OffsiteError) return { ok: false, code: err.code, message: err.message }
    console.error('[offsite] handler failed', err)
    return {
      ok: false,
      code: 'OFFSITE_FAILED',
      message: err instanceof Error ? err.message : String(err),
    }
  }
}

async function status() {
  const d = need()
  const folder = offsiteFolder()
  return {
    folder,
    hasPassword: hasRecoveryPassword(d),
    last: await readLastResult(d.userDataDir),
    copies: folder ? (await listOffsiteCopies(folder)).slice(0, 30) : [],
    suggestions: suggestedFolders(),
  }
}

/**
 * Copy a fresh snapshot off-site when a folder and password are set.
 * Used after the nightly and manual backups; never throws (the outcome
 * is recorded for the Backup page).
 */
export async function copyAfterSnapshot(snapshotZip: string): Promise<void> {
  if (!deps) return
  const d = need()
  const folder = offsiteFolder()
  if (!folder || !hasRecoveryPassword(d)) return
  await copySnapshotOffsite({ ...d, folder }, snapshotZip).catch((err) =>
    console.warn('[offsite] copy failed', err)
  )
}

export const offsiteHandlers = {
  'offsite:getStatus': () => run(async () => ({ status: await status() })),
  'offsite:pickFolder': () => run(async () => ({ path: await need().pickFolder() })),
  'offsite:configure': (req: { folder: string; password?: string | undefined }) =>
    run(async () => {
      const d = need()
      await assertWritableFolder(req.folder)
      if (req.password !== undefined) setRecoveryPassword(d, req.password)
      else if (!hasRecoveryPassword(d)) {
        throw new OffsiteError('NOT_CONFIGURED', 'Set a recovery password first')
      }
      setSetting({
        key: OFFSITE_DIR_SETTING,
        value: req.folder,
        actorUserId: getCurrentActorUserId(),
      })
      return { status: await status() }
    }),
  'offsite:disable': () =>
    run(async () => {
      const d = need()
      setSetting({ key: OFFSITE_DIR_SETTING, value: null, actorUserId: getCurrentActorUserId() })
      clearRecoveryPassword(d)
      return {}
    }),
  'offsite:copyNow': () =>
    run(async () => {
      const d = need()
      const folder = offsiteFolder()
      if (!folder) throw new OffsiteError('NOT_CONFIGURED', 'Choose a backup folder first')
      const meta = await createSnapshot({ db: d.getDb(), destDir: d.backupsDir, kind: 'manual' })
      const { file } = await copySnapshotOffsite({ ...d, folder }, meta.path)
      audit({
        actorUserId: getCurrentActorUserId(),
        entity: 'backup',
        entityId: file,
        action: 'backup',
        after: { path: meta.path, offsite: file },
      })
      return { file }
    }),
  'offsite:pickBackupFile': () =>
    run(async () => {
      const path = await need().pickFile()
      if (!path) return { name: null, createdAt: null }
      const { header } = await readBackupHeader(path)
      pickedFile = path
      return { name: path.split(/[\\/]/).pop() ?? path, createdAt: header.createdAt }
    }),
  'offsite:restoreFromFile': (req: { password: string }) =>
    run(async () => {
      const d = need()
      if (!pickedFile) throw new OffsiteError('NOT_A_BACKUP', 'Choose a backup file first')
      const { snapshotName } = await importOffsiteBackup({
        file: pickedFile,
        password: req.password,
        backupsDir: d.backupsDir,
      })
      const res = await d.requestRestore(snapshotName)
      if (!res.ok) throw new Error(res.reason)
      pickedFile = null
      return {}
    }),
} as const
