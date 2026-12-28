/**
 * Off-site backup copies: recovery-password encryption, restore
 * import on "another PC", pruning and the admin rules.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { policyFor } from '../src/main/auth/ipc-policy'
import {
  copySnapshotOffsite,
  hasRecoveryPassword,
  importOffsiteBackup,
  listOffsiteCopies,
  OFFSITE_KEEP,
  pruneOffsiteCopies,
  setRecoveryPassword,
  verifyRecoveryPassword,
} from '../src/main/backup/offsite'
import { createSnapshot, listSnapshots } from '../src/main/backup/snapshot'
import type { SafeStorageLike } from '../src/main/db/connection'

/** Stand-in for Electron safeStorage: reversible, but bound to this "PC". */
function fakeSafeStorage(pc: string): SafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(`${pc}:${s}`, 'utf8'),
    decryptString: (b) => {
      const s = b.toString('utf8')
      if (!s.startsWith(`${pc}:`)) throw new Error('sealed on another PC')
      return s.slice(pc.length + 1)
    },
  }
}

let root: string
let pcA: { userDataDir: string; safeStorage: SafeStorageLike }
let folder: string
let snapshotZip: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'erp-offsite-'))
  pcA = { userDataDir: join(root, 'pcA'), safeStorage: fakeSafeStorage('A') }
  folder = join(root, 'GoogleDrive', 'CodeWorks ERP Backup')
  const dbPath = join(root, 'live.db')
  const db = new Database(dbPath)
  db.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('books of PT Maju')")
  const meta = await createSnapshot({
    db,
    destDir: join(pcA.userDataDir, 'backups'),
    kind: 'manual',
    cipherKey: { enabled: false },
  })
  db.close()
  snapshotZip = meta.path
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('off-site backups', () => {
  it('copies encrypted, then restores on another PC with only the password', async () => {
    mkdirSync(pcA.userDataDir, { recursive: true })
    setRecoveryPassword(pcA, 'kunci-rahasia-123')
    expect(hasRecoveryPassword(pcA)).toBe(true)
    expect(verifyRecoveryPassword(pcA, 'kunci-rahasia-123')).toBe(true)
    expect(verifyRecoveryPassword(pcA, 'salah')).toBe(false)

    const { file } = await copySnapshotOffsite({ ...pcA, folder }, snapshotZip)
    // The data never appears in plain text in the synced folder.
    expect(readFileSync(file).includes(Buffer.from('PT Maju'))).toBe(false)
    expect(readFileSync(file).includes(readFileSync(snapshotZip).subarray(0, 64))).toBe(false)

    // PC B: fresh install, no sealed key, different safeStorage.
    const pcB = { userDataDir: join(root, 'pcB'), safeStorage: fakeSafeStorage('B') }
    expect(hasRecoveryPassword(pcB)).toBe(false)
    const backupsB = join(pcB.userDataDir, 'backups')
    await expect(
      importOffsiteBackup({ file, password: 'tebakan-salah', backupsDir: backupsB })
    ).rejects.toMatchObject({ code: 'WRONG_PASSWORD' })
    const { snapshotName } = await importOffsiteBackup({
      file,
      password: 'kunci-rahasia-123',
      backupsDir: backupsB,
    })
    expect(snapshotName).toMatch(/^erp-\d{8}-\d{6}-manual\.zip$/)
    expect(readFileSync(join(backupsB, snapshotName))).toEqual(readFileSync(snapshotZip))
    // It shows up as an ordinary snapshot with a matching digest sidecar.
    const listed = await listSnapshots({ dir: backupsB })
    expect(listed).toHaveLength(1)
  })

  it('rejects damaged and foreign files', async () => {
    mkdirSync(pcA.userDataDir, { recursive: true })
    setRecoveryPassword(pcA, 'kunci-rahasia-123')
    const { file } = await copySnapshotOffsite({ ...pcA, folder }, snapshotZip)
    const bytes = readFileSync(file)
    bytes[bytes.length - 40] = (bytes[bytes.length - 40] ?? 0) ^ 1
    const damaged = join(root, 'damaged.erpbak')
    writeFileSync(damaged, bytes)
    await expect(
      importOffsiteBackup({
        file: damaged,
        password: 'kunci-rahasia-123',
        backupsDir: join(root, 'x'),
      })
    ).rejects.toMatchObject({ code: 'WRONG_PASSWORD' })

    const foreign = join(root, 'photo.erpbak')
    writeFileSync(foreign, 'not a backup at all, just some bytes here')
    await expect(
      importOffsiteBackup({ file: foreign, password: 'x', backupsDir: join(root, 'x') })
    ).rejects.toMatchObject({ code: 'NOT_A_BACKUP' })
  })

  it('needs a password first, refuses short ones, keeps the newest copies', async () => {
    mkdirSync(pcA.userDataDir, { recursive: true })
    await expect(copySnapshotOffsite({ ...pcA, folder }, snapshotZip)).rejects.toMatchObject({
      code: 'NOT_CONFIGURED',
    })
    expect(() => setRecoveryPassword(pcA, 'short')).toThrow(/8 characters/)
    setRecoveryPassword(pcA, 'kunci-rahasia-123')
    for (let i = 0; i < OFFSITE_KEEP + 2; i++) {
      await copySnapshotOffsite(
        { ...pcA, folder, now: new Date(Date.UTC(2026, 10, 1 + i, 20)) },
        snapshotZip
      )
    }
    const copies = await listOffsiteCopies(folder)
    expect(copies).toHaveLength(OFFSITE_KEEP)
    expect(copies[0]?.name).toBe('CodeWorks-ERP-20261116-200000.erpbak')
    expect(await pruneOffsiteCopies(folder, 3)).toHaveLength(OFFSITE_KEEP - 3)
  })

  it('setup, copies and restoring a file are all admin-only', () => {
    expect(policyFor('offsite:restoreFromFile')).toBe('admin')
    expect(policyFor('offsite:configure')).toBe('admin')
    expect(policyFor('offsite:copyNow')).toBe('admin')
  })
})
