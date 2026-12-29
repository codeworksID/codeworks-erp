/**
 * Parity — off-site copies to a synced folder (Google Drive / OneDrive /
 * Dropbox for desktop): every `offsite:` channel and the `.erpbak` format.
 *
 * Runs against the Rust core, each on
 * its own temporary data folder (see backup-env.ts). `decryptCopy` below is
 * an independent reader of the format: every copy the core writes must open
 * with it.
 *
 * Covered:
 *   - status shape and key order; folder dialog; configure (folder must be
 *     writable, password at least 8, secure storage required, a key is
 *     kept when no new password is given); disable;
 *   - copyNow and the copy after every backup: file name, header,
 *     encryption, newest 14 kept, unrelated files untouched, last result
 *     recorded on success and failure, audited;
 *   - restore from a picked `.erpbak`: cancelled pick, not a backup, empty,
 *     wrong password, damaged file, success (imported as a manual snapshot
 *     and restored at the next start); the file comes only from the dialog;
 *   - secrets: the password is never stored, audited or returned, and the
 *     key file is sealed;
 *   - a copy made on one PC restores on another, also when the password is
 *     typed in a different Unicode form; so does a copy the Electron app
 *     (0.1.0) made (`golden/electron-offsite.erpbak`).
 */
import { createDecipheriv, scryptSync } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type BackupEnv,
  boot,
  dropEnv,
  makeEnv,
  names,
  restartRequests,
  setDialog,
  setSealing,
  shutDown,
} from './backup-env'
import { ADMIN_WINDOW, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, type Backend, login, ROOT, rustBackend, T0 } from './harness'

const PASSWORD = 'drive-recovery-9'
const STATUS_KEYS = ['folder', 'hasPassword', 'last', 'copies', 'suggestions']
const COPY = 'CodeWorks-ERP-20270115-080000.erpbak'

async function status(backend: Backend): Promise<Record<string, unknown>> {
  const res = await backend.invoke('offsite:getStatus', {}, ADMIN_WINDOW)
  expect(Object.keys(res)).toEqual(['ok', 'status'])
  const s = res.status as Record<string, unknown>
  expect(Object.keys(s)).toEqual(STATUS_KEYS)
  return s
}

async function configure(backend: Backend, env: BackupEnv) {
  return backend.invoke(
    'offsite:configure',
    { folder: env.folder, password: PASSWORD },
    ADMIN_WINDOW
  )
}

async function setProbe(backend: Backend, value: string): Promise<void> {
  await backend.exec(
    "INSERT INTO settings (key, value, updated_at) VALUES ('parity.probe', ?, 0) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [value]
  )
}

async function probe(backend: Backend): Promise<string | null> {
  const rows = await backend.sql<{ value: string }>(
    "SELECT value FROM settings WHERE key = 'parity.probe'"
  )
  return rows[0]?.value ?? null
}

/** Open a copy with nothing but the password, as the file format says. */
function decryptCopy(file: string, password: string): Buffer {
  const bytes = readFileSync(file)
  const dataStart = 13 + bytes.readUInt32BE(9)
  const headerBytes = bytes.subarray(13, dataStart)
  const header = JSON.parse(headerBytes.toString('utf8')) as {
    kdf: { N: number; r: number; p: number }
    salt: string
    iv: string
  }
  const { N, r, p } = header.kdf
  const key = scryptSync(password.normalize('NFC'), Buffer.from(header.salt, 'base64'), 32, {
    N,
    r,
    p,
    maxmem: 256 * N * r,
  })
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(header.iv, 'base64'))
  decipher.setAAD(headerBytes)
  decipher.setAuthTag(bytes.subarray(-16))
  return Buffer.concat([decipher.update(bytes.subarray(dataStart, -16)), decipher.final()])
}

function readHeader(file: string): {
  magic: string
  version: number
  header: Record<string, unknown>
} {
  const bytes = readFileSync(file)
  const len = bytes.readUInt32BE(9)
  return {
    magic: bytes.subarray(0, 8).toString('ascii'),
    version: bytes[8] as number,
    header: JSON.parse(bytes.subarray(13, 13 + len).toString('utf8')) as Record<string, unknown>,
  }
}

/** Every file under `dir`, recursively. */
function allFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...allFiles(p))
    else out.push(p)
  }
  return out
}

describe.each(BACKENDS)('off-site copies ($name backend)', (backend) => {
  let env: BackupEnv
  let rootId = ''

  beforeEach(async () => {
    env = makeEnv()
    await boot(backend, env)
    await backend.setNow(T0)
    rootId = (await signInBoth(backend)).rootId
  })

  afterEach(async () => {
    await shutDown(backend)
    dropEnv(env)
  })

  describe('status and setup', () => {
    it('reports nothing set up yet', async () => {
      const s = await status(backend)
      expect(s).toMatchObject({ folder: null, hasPassword: false, last: null, copies: [] })
      for (const suggestion of s.suggestions as Array<Record<string, unknown>>) {
        expect(Object.keys(suggestion)).toEqual(['provider', 'path'])
        expect(['google', 'onedrive', 'dropbox']).toContain(suggestion.provider)
      }
    })

    it('returns the folder chosen in the dialog, or null when cancelled', async () => {
      expect(await backend.invoke('offsite:pickFolder', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        path: null,
      })
      await setDialog(backend, { folder: env.folder, file: null })
      expect(await backend.invoke('offsite:pickFolder', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        path: env.folder,
      })
    })

    it('saves the folder and a sealed key, never the password', async () => {
      const res = await configure(backend, env)
      expect(Object.keys(res)).toEqual(['ok', 'status'])
      expect(res.status).toMatchObject({
        folder: env.folder,
        hasPassword: true,
        last: null,
        copies: [],
      })
      expect(existsSync(env.folder)).toBe(true)
      expect(names(env.folder)).toEqual([])

      const sealed = readFileSync(join(env.dataDir, 'offsite-key.bin'))
      expect(sealed.subarray(0, 8).toString('utf8')).toBe('TESTSEAL')
      const inner = JSON.parse(sealed.subarray(8).toString('utf8')) as Record<string, string>
      expect(Object.keys(inner)).toEqual(['salt', 'key', 'check'])
      expect(Buffer.from(inner.salt as string, 'base64').length).toBe(16)
      expect(Buffer.from(inner.key as string, 'base64').length).toBe(32)
      expect(inner.check).toMatch(/^[0-9a-f]{16}$/)
      expect(sealed.includes(Buffer.from(PASSWORD))).toBe(false)

      expect(
        await backend.sql(
          "SELECT value, updated_by_user_id FROM settings WHERE key = 'backup.offsite.dir'"
        )
      ).toEqual([{ value: env.folder, updated_by_user_id: rootId }])
      expect(
        await backend.sql(
          "SELECT actor_user_id, entity_id, action, before_json, after_json FROM audit_log WHERE entity = 'settings'"
        )
      ).toEqual([
        {
          actor_user_id: rootId,
          entity_id: 'backup.offsite.dir',
          action: 'update',
          before_json: JSON.stringify({ value: null }),
          after_json: JSON.stringify({ value: env.folder }),
        },
      ])
    })

    it('keeps the existing key when configured again without a password', async () => {
      await configure(backend, env)
      const key = readFileSync(join(env.dataDir, 'offsite-key.bin'))
      const other = join(env.root, 'onedrive')
      const res = await backend.invoke('offsite:configure', { folder: other }, ADMIN_WINDOW)
      expect(res.status).toMatchObject({ folder: other, hasPassword: true })
      expect(readFileSync(join(env.dataDir, 'offsite-key.bin')).equals(key)).toBe(true)
    })

    it('needs a recovery password the first time', async () => {
      expect(
        await backend.invoke('offsite:configure', { folder: env.folder }, ADMIN_WINDOW)
      ).toEqual({
        ok: false,
        code: 'NOT_CONFIGURED',
        message: 'Set a recovery password first',
      })
      expect(await backend.sql("SELECT * FROM settings WHERE key = 'backup.offsite.dir'")).toEqual(
        []
      )
    })

    it('refuses when secure storage is not available', async () => {
      await setSealing(backend, false)
      expect(await configure(backend, env)).toEqual({
        ok: false,
        code: 'KEY_UNAVAILABLE',
        message: 'Secure storage is not available on this PC',
      })
      expect(existsSync(join(env.dataDir, 'offsite-key.bin'))).toBe(false)
      expect(await backend.sql("SELECT * FROM settings WHERE key = 'backup.offsite.dir'")).toEqual(
        []
      )
    })

    it('refuses a folder that cannot be written', async () => {
      const blocker = join(env.root, 'blocker')
      writeFileSync(blocker, 'a file, not a folder')
      const folder = join(blocker, 'sub')
      const res = await backend.invoke(
        'offsite:configure',
        { folder, password: PASSWORD },
        ADMIN_WINDOW
      )
      expect(res.ok).toBe(false)
      expect(res.code).toBe('FOLDER_NOT_WRITABLE')
      expect(String(res.message).startsWith(`Cannot write to ${folder}: `)).toBe(true)
      expect(existsSync(join(env.dataDir, 'offsite-key.bin'))).toBe(false)
    })

    it('validates the payload and writes nothing', async () => {
      for (const payload of [
        {},
        { folder: '' },
        { folder: 'x'.repeat(1025) },
        { folder: env.folder, password: 'short77' },
        { folder: env.folder, password: 'p'.repeat(201) },
        { folder: env.folder, password: null },
        { folder: 42 },
      ]) {
        const res = await backend.invoke('offsite:configure', payload, ADMIN_WINDOW)
        expect(res.code, JSON.stringify(payload).slice(0, 60)).toBe('IPC_VALIDATION_FAILED')
      }
      expect(existsSync(env.folder)).toBe(false)
      expect(existsSync(join(env.dataDir, 'offsite-key.bin'))).toBe(false)
    })

    it('turns copies off, forgets the key and keeps the copies', async () => {
      await configure(backend, env)
      await backend.invoke('offsite:copyNow', {}, ADMIN_WINDOW)
      expect(await backend.invoke('offsite:disable', {}, ADMIN_WINDOW)).toEqual({ ok: true })
      expect(existsSync(join(env.dataDir, 'offsite-key.bin'))).toBe(false)
      expect(names(env.folder)).toEqual([COPY])
      const s = await status(backend)
      expect(s).toMatchObject({ folder: null, hasPassword: false, copies: [] })
      expect(
        await backend.sql("SELECT value FROM settings WHERE key = 'backup.offsite.dir'")
      ).toEqual([{ value: null }])
    })

    it('refuses a regular user', async () => {
      for (const channel of [
        'offsite:getStatus',
        'offsite:pickFolder',
        'offsite:configure',
        'offsite:disable',
        'offsite:copyNow',
        'offsite:pickBackupFile',
        'offsite:restoreFromFile',
      ]) {
        const res = await backend.invoke(
          channel,
          { folder: env.folder, password: PASSWORD },
          STAFF_WINDOW
        )
        expect(res.code, channel).toBe('FORBIDDEN')
      }
      expect(existsSync(env.folder)).toBe(false)
    })
  })

  describe('copies', () => {
    it('needs a folder before copying, and makes no snapshot then', async () => {
      expect(await backend.invoke('offsite:copyNow', {}, ADMIN_WINDOW)).toEqual({
        ok: false,
        code: 'NOT_CONFIGURED',
        message: 'Choose a backup folder first',
      })
      expect(names(env.backupsDir)).toEqual([])
    })

    it('backs up, writes an encrypted copy, records and audits it', async () => {
      await configure(backend, env)
      const res = await backend.invoke('offsite:copyNow', {}, ADMIN_WINDOW)
      const file = join(env.folder, COPY)
      expect(res).toEqual({ ok: true, file })
      const snapshot = join(env.backupsDir, 'erp-20270115-080000-manual.zip')
      expect(existsSync(snapshot)).toBe(true)

      const { magic, version, header } = readHeader(file)
      expect(magic).toBe('CWERPBAK')
      expect(version).toBe(1)
      expect(Object.keys(header)).toEqual(['kdf', 'salt', 'iv', 'createdAt', 'source'])
      expect(header.kdf).toEqual({ name: 'scrypt', N: 32768, r: 8, p: 1 })
      expect(Buffer.from(header.salt as string, 'base64').length).toBe(16)
      expect(Buffer.from(header.iv as string, 'base64').length).toBe(12)
      expect(header.createdAt).toBe('2027-01-15T08:00:00.000Z')
      expect(header.source).toBe('erp-20270115-080000-manual.zip')
      expect(decryptCopy(file, PASSWORD).equals(readFileSync(snapshot))).toBe(true)

      const last = { at: T0 * 1000, ok: true, file: COPY }
      expect(JSON.parse(readFileSync(join(env.dataDir, 'offsite-last.json'), 'utf8'))).toEqual(last)
      const s = await status(backend)
      expect(s.last).toEqual(last)
      expect(Object.keys(s.last as object)).toEqual(['at', 'ok', 'file'])
      expect(s.copies).toEqual([
        { name: COPY, sizeBytes: statSync(file).size, createdAt: T0 * 1000 },
      ])

      expect(
        await backend.sql<Record<string, unknown>>(
          "SELECT actor_user_id, entity_id, action, after_json FROM audit_log WHERE entity = 'backup'"
        )
      ).toEqual([
        {
          actor_user_id: rootId,
          entity_id: file,
          action: 'backup',
          after_json: JSON.stringify({ path: snapshot, offsite: file }),
        },
      ])
    })

    it('adds -1 for a second copy in the same second', async () => {
      await configure(backend, env)
      await backend.invoke('offsite:copyNow', {}, ADMIN_WINDOW)
      const res = await backend.invoke('offsite:copyNow', {}, ADMIN_WINDOW)
      expect(res).toEqual({
        ok: true,
        file: join(env.folder, 'CodeWorks-ERP-20270115-080000-1.erpbak'),
      })
      expect(names(env.folder)).toEqual(['CodeWorks-ERP-20270115-080000-1.erpbak', COPY])
    })

    it('copies after every backup and keeps the newest 14, leaving other files alone', async () => {
      await configure(backend, env)
      writeFileSync(join(env.folder, 'notes.txt'), 'mine')
      writeFileSync(join(env.folder, 'CodeWorks-ERP-old.erpbak'), 'not ours')
      for (let i = 0; i < 16; i++) {
        await backend.setNow(T0 + i * 60)
        const res = await backend.invoke('backup:createNow', {}, ADMIN_WINDOW)
        expect(res.ok).toBe(true)
      }
      const copies = names(env.folder).filter((n) => /^CodeWorks-ERP-\d{8}-\d{6}\.erpbak$/.test(n))
      expect(copies.length).toBe(14)
      expect(copies[0]).toBe('CodeWorks-ERP-20270115-080200.erpbak')
      expect(copies[13]).toBe('CodeWorks-ERP-20270115-081500.erpbak')
      expect(names(env.folder)).toContain('notes.txt')
      expect(names(env.folder)).toContain('CodeWorks-ERP-old.erpbak')
      const s = await status(backend)
      expect((s.copies as Array<{ name: string }>).map((c) => c.name)).toEqual(
        [...copies].reverse()
      )
    })

    it('records a failed copy without failing the backup', async () => {
      await configure(backend, env)
      await setSealing(backend, false)
      expect(await backend.invoke('offsite:copyNow', {}, ADMIN_WINDOW)).toEqual({
        ok: false,
        code: 'NOT_CONFIGURED',
        message: 'Set a recovery password first',
      })
      expect(names(env.backupsDir)).toContain('erp-20270115-080000-manual.zip')
      const s = await status(backend)
      expect(s.last).toEqual({ at: T0 * 1000, ok: false, error: 'Set a recovery password first' })
      expect(s.hasPassword).toBe(false)

      await backend.setNow(T0 + 60)
      expect((await backend.invoke('backup:createNow', {}, ADMIN_WINDOW)).ok).toBe(true)
      expect(names(env.folder)).toEqual([])
    })
  })

  describe('restore from a file', () => {
    async function makeCopy(): Promise<string> {
      await configure(backend, env)
      await setProbe(backend, 'in-copy')
      const res = await backend.invoke('offsite:copyNow', {}, ADMIN_WINDOW)
      await setProbe(backend, 'live')
      return res.file as string
    }

    it('answers null when the file dialog is cancelled', async () => {
      expect(await backend.invoke('offsite:pickBackupFile', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        name: null,
        createdAt: null,
      })
      expect(
        await backend.invoke('offsite:restoreFromFile', { password: PASSWORD }, ADMIN_WINDOW)
      ).toEqual({
        ok: false,
        code: 'NOT_A_BACKUP',
        message: 'Choose a backup file first',
      })
    })

    it('refuses a file that is not a backup', async () => {
      const file = join(env.outside, 'holiday.erpbak')
      writeFileSync(file, 'just some text that is long enough to have a header')
      await setDialog(backend, { folder: null, file })
      expect(await backend.invoke('offsite:pickBackupFile', {}, ADMIN_WINDOW)).toEqual({
        ok: false,
        code: 'NOT_A_BACKUP',
        message: 'Not a CodeWorks ERP backup file',
      })
      expect(
        await backend.invoke('offsite:restoreFromFile', { password: PASSWORD }, ADMIN_WINDOW)
      ).toEqual({
        ok: false,
        code: 'NOT_A_BACKUP',
        message: 'Choose a backup file first',
      })
    })

    it('refuses a backup with no data in it', async () => {
      const file = await makeCopy()
      const bytes = readFileSync(file)
      const len = bytes.readUInt32BE(9)
      const empty = join(env.outside, 'empty.erpbak')
      writeFileSync(empty, Buffer.concat([bytes.subarray(0, 13 + len), Buffer.alloc(16)]))
      await setDialog(backend, { folder: null, file: empty })
      expect((await backend.invoke('offsite:pickBackupFile', {}, ADMIN_WINDOW)).ok).toBe(true)
      expect(
        await backend.invoke('offsite:restoreFromFile', { password: PASSWORD }, ADMIN_WINDOW)
      ).toEqual({
        ok: false,
        code: 'NOT_A_BACKUP',
        message: 'Backup file is empty',
      })
    })

    it('refuses a wrong password or a damaged file and leaves nothing behind', async () => {
      const file = await makeCopy()
      const before = names(env.backupsDir)
      await setDialog(backend, { folder: null, file })
      expect(await backend.invoke('offsite:pickBackupFile', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        name: COPY,
        createdAt: '2027-01-15T08:00:00.000Z',
      })
      const wrong = await backend.invoke(
        'offsite:restoreFromFile',
        { password: 'not-the-password' },
        ADMIN_WINDOW
      )
      expect(wrong).toEqual({
        ok: false,
        code: 'WRONG_PASSWORD',
        message: 'Wrong password, or the file is damaged',
      })

      const bytes = readFileSync(file)
      bytes[bytes.length - 40] = (bytes[bytes.length - 40] as number) ^ 0xff
      const damaged = join(env.outside, 'damaged.erpbak')
      writeFileSync(damaged, bytes)
      await setDialog(backend, { folder: null, file: damaged })
      await backend.invoke('offsite:pickBackupFile', {}, ADMIN_WINDOW)
      expect(
        (await backend.invoke('offsite:restoreFromFile', { password: PASSWORD }, ADMIN_WINDOW)).code
      ).toBe('WRONG_PASSWORD')

      expect(names(env.backupsDir)).toEqual(before)
      expect(existsSync(join(env.dataDir, 'restore-pending.json'))).toBe(false)
      expect(await restartRequests()).toBe(0)
    })

    it('imports the copy as a manual snapshot and restores it at the next start', async () => {
      const file = await makeCopy()
      await setDialog(backend, { folder: null, file })
      await backend.invoke('offsite:pickBackupFile', {}, ADMIN_WINDOW)
      expect(
        await backend.invoke(
          'offsite:restoreFromFile',
          { password: PASSWORD, file: join(env.outside, 'ignored.erpbak') },
          ADMIN_WINDOW
        )
      ).toEqual({ ok: true })
      const imported = 'erp-20270115-080000-manual-1.zip'
      expect(names(env.backupsDir)).toContain(imported)
      const sidecar = readFileSync(join(env.backupsDir, `${imported}.sha256`), 'utf8')
      expect(sidecar).toMatch(/^[0-9a-f]{64}\n$/)
      const marker = JSON.parse(readFileSync(join(env.dataDir, 'restore-pending.json'), 'utf8'))
      expect(marker.snapshotPath).toBe(join(env.backupsDir, imported))
      expect(await restartRequests()).toBe(1)

      // The pick is used once.
      expect(
        await backend.invoke('offsite:restoreFromFile', { password: PASSWORD }, ADMIN_WINDOW)
      ).toEqual({ ok: false, code: 'NOT_A_BACKUP', message: 'Choose a backup file first' })

      await shutDown(backend)
      await boot(backend, env)
      await login(backend, ROOT, ADMIN_WINDOW)
      expect(await probe(backend)).toBe('in-copy')
    })

    it('restores a picked copy', async () => {
      const file = await makeCopy()
      await setDialog(backend, { folder: null, file })
      expect((await backend.invoke('offsite:pickBackupFile', {}, ADMIN_WINDOW)).ok).toBe(true)
      expect(
        await backend.invoke('offsite:restoreFromFile', { password: PASSWORD }, ADMIN_WINDOW)
      ).toEqual({ ok: true })
    })

    it('validates the password field', async () => {
      for (const payload of [
        {},
        { password: '' },
        { password: 'p'.repeat(201) },
        { password: 7 },
      ]) {
        const res = await backend.invoke('offsite:restoreFromFile', payload, ADMIN_WINDOW)
        expect(res.code, JSON.stringify(payload).slice(0, 40)).toBe('IPC_VALIDATION_FAILED')
      }
    })
  })

  it('never stores, audits or returns the recovery password', async () => {
    const responses: unknown[] = []
    responses.push(await configure(backend, env))
    responses.push(await backend.invoke('offsite:copyNow', {}, ADMIN_WINDOW))
    responses.push(await backend.invoke('offsite:getStatus', {}, ADMIN_WINDOW))
    const file = join(env.folder, COPY)
    await setDialog(backend, { folder: null, file })
    responses.push(await backend.invoke('offsite:pickBackupFile', {}, ADMIN_WINDOW))
    responses.push(
      await backend.invoke(
        'offsite:restoreFromFile',
        { password: 'wrong-password-1' },
        ADMIN_WINDOW
      )
    )
    expect(JSON.stringify(responses)).not.toContain(PASSWORD)
    expect(JSON.stringify(responses)).not.toContain('wrong-password-1')
    const audit = await backend.sql('SELECT before_json, after_json FROM audit_log')
    expect(JSON.stringify(audit)).not.toContain(PASSWORD)
    const settings = await backend.sql('SELECT key, value FROM settings')
    expect(JSON.stringify(settings)).not.toContain(PASSWORD)
    await shutDown(backend)
    for (const path of allFiles(env.root)) {
      expect(readFileSync(path).includes(Buffer.from(PASSWORD)), path).toBe(false)
    }
  })
})

describe('off-site copies move between PCs', () => {
  it.each(['this app', 'the Electron app'] as const)(
    'a copy made by %s restores with the password in another Unicode form',
    async (madeBy) => {
      const backend = rustBackend
      const composed = 'caf\u00e9-recovery'
      const decomposed = 'cafe\u0301-recovery'
      const a = makeEnv()
      const b = makeEnv()
      try {
        let copy = join('tests', 'parity', 'golden', 'electron-offsite.erpbak')
        let expected = 'made-by-electron'
        if (madeBy === 'this app') {
          expected = 'copied-by-rust'
          await boot(backend, a)
          await backend.setNow(T0)
          await signInBoth(backend)
          await setProbe(backend, expected)
          const made = await backend.invoke(
            'offsite:configure',
            { folder: a.folder, password: composed },
            ADMIN_WINDOW
          )
          expect(made.ok).toBe(true)
          copy = (await backend.invoke('offsite:copyNow', {}, ADMIN_WINDOW)).file as string
          await shutDown(backend)
        }

        await boot(backend, b)
        await backend.setNow(T0 + 3600)
        await signInBoth(backend)
        await setProbe(backend, 'live')
        await setDialog(backend, { folder: null, file: copy })
        expect((await backend.invoke('offsite:pickBackupFile', {}, ADMIN_WINDOW)).ok).toBe(true)
        expect(
          await backend.invoke('offsite:restoreFromFile', { password: decomposed }, ADMIN_WINDOW)
        ).toEqual({ ok: true })
        await shutDown(backend)
        await boot(backend, b)
        expect(await probe(backend)).toBe(expected)
      } finally {
        await shutDown(backend)
        dropEnv(a)
        dropEnv(b)
      }
    }
  )

  it('suggests only sync folders that exist, one per provider', async () => {
    const env = makeEnv()
    try {
      await boot(rustBackend, env)
      await rustBackend.setNow(T0)
      await signInBoth(rustBackend)
      const found = (await status(rustBackend)).suggestions as Array<{
        provider: string
        path: string
      }>
      const order = ['google', 'onedrive', 'dropbox']
      expect(found.map((s) => s.provider)).toEqual(
        order.filter((p) => found.some((s) => s.provider === p))
      )
      for (const s of found) expect(existsSync(s.path), s.path).toBe(true)
    } finally {
      await shutDown(rustBackend)
      dropEnv(env)
    }
  })
})
