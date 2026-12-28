/**
 * Parity — restore (restore:request / listPending / lastResult) and the
 * start-up restore that runs before the database opens.
 *
 * Runs against the TypeScript backend (oracle) and the Rust port, each on
 * its own temporary data folder (see backup-env.ts). The TypeScript start-up
 * order is replayed by `boot()` exactly as src/main/index.ts runs it.
 *
 * Covered:
 *   - the request writes restore-pending.json (key order, pinned digest,
 *     session user), is audited, and asks the shell to restart (Rust);
 *   - a snapshot is chosen by NAME only: separators, `..`, drive letters,
 *     hidden names and over-long names are refused; a missing file or a
 *     folder is "snapshot not found"; nothing is written on refusal;
 *   - the next start swaps the database in, keeps the old one as
 *     erp.db.bak-pre-restore, removes the marker, reports success and
 *     audits the restore in the RESTORED database;
 *   - every refusal reason (sha256_mismatch, corrupt_snapshot,
 *     not_erp_snapshot, snapshot_newer_than_app) leaves the database
 *     untouched and the marker in place;
 *   - a marker pointing outside the backups folder, or a damaged marker,
 *     is ignored at start-up;
 *   - a snapshot made by one app restores in the other.
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type BackupEnv,
  boot,
  dropEnv,
  makeEnv,
  names,
  readZip,
  restartRequests,
  shutDown,
  sqliteFile,
  writeZip,
} from './backup-env'
import { ADMIN_WINDOW, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, type Backend, login, ROOT, rustBackend, T0, tsBackend } from './harness'

vi.mock('electron', async () => (await import('./backup-env')).backupElectronMock)

const MARKER = 'restore-pending.json'

async function createNow(backend: Backend): Promise<{ path: string; sha256: string }> {
  const res = await backend.invoke('backup:createNow', {}, ADMIN_WINDOW)
  if (res.ok !== true) throw new Error(`createNow failed: ${JSON.stringify(res)}`)
  return res.meta as { path: string; sha256: string }
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() as string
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

async function reboot(backend: Backend, env: BackupEnv): Promise<void> {
  await shutDown(backend)
  await boot(backend, env)
  await login(backend, ROOT, ADMIN_WINDOW)
}

describe.each(BACKENDS)('restore ($name backend)', (backend) => {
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

  describe('restore:request', () => {
    it('writes the pending marker with the pinned digest and the session user, and audits it', async () => {
      expect(await backend.invoke('restore:listPending', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        pending: false,
      })
      const snap = await createNow(backend)
      const res = await backend.invoke(
        'restore:request',
        { snapshotName: baseName(snap.path), requestedBy: 'someone-else' },
        ADMIN_WINDOW
      )
      expect(res).toEqual({ ok: true })

      const text = readFileSync(join(env.dataDir, MARKER), 'utf8')
      const marker = JSON.parse(text) as Record<string, unknown>
      expect(text).toBe(JSON.stringify(marker, null, 2))
      expect(Object.keys(marker)).toEqual(['snapshotPath', 'requestedAt', 'requestedBy', 'sha256'])
      expect(marker).toEqual({
        snapshotPath: snap.path,
        requestedAt: T0 * 1000,
        requestedBy: rootId,
        sha256: snap.sha256,
      })
      expect(await backend.invoke('restore:listPending', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        pending: true,
      })

      const audit = await backend.sql<Record<string, unknown>>(
        "SELECT actor_user_id, entity, entity_id, action, after_json FROM audit_log WHERE action = 'restore_db'"
      )
      expect(audit).toEqual([
        {
          actor_user_id: rootId,
          entity: 'backup',
          entity_id: snap.path,
          action: 'restore_db',
          after_json: JSON.stringify({ snapshotPath: snap.path }),
        },
      ])
      if (backend.name === 'rust') expect(await restartRequests()).toBe(1)
    })

    it('omits the digest when the snapshot has no sidecar', async () => {
      const snap = await createNow(backend)
      const { rmSync } = await import('node:fs')
      rmSync(`${snap.path}.sha256`)
      expect(
        await backend.invoke('restore:request', { snapshotName: baseName(snap.path) }, ADMIN_WINDOW)
      ).toEqual({ ok: true })
      const marker = JSON.parse(readFileSync(join(env.dataDir, MARKER), 'utf8'))
      expect(Object.keys(marker)).toEqual(['snapshotPath', 'requestedAt', 'requestedBy'])
    })

    it('accepts only a bare snapshot name inside the backups folder', async () => {
      const snap = await createNow(backend)
      copyFileSync(snap.path, join(env.outside, 'erp-outside.zip'))
      const { mkdirSync } = await import('node:fs')
      mkdirSync(join(env.backupsDir, 'folder.zip'))
      const invalid = [
        '../outside/erp-outside.zip',
        'sub/erp.zip',
        'sub\\erp.zip',
        join(env.outside, 'erp-outside.zip'),
        'C:\\erp.zip',
        'C:erp.zip',
        '.hidden.zip',
        'erp..zip',
        'erp.db',
        'erp name.zip',
        `${'a'.repeat(130)}.zip`,
      ]
      for (const snapshotName of invalid) {
        expect(
          await backend.invoke('restore:request', { snapshotName }, ADMIN_WINDOW),
          snapshotName
        ).toEqual({ ok: false, reason: 'invalid snapshot name' })
      }
      for (const snapshotName of ['missing.zip', 'folder.zip']) {
        expect(
          await backend.invoke('restore:request', { snapshotName }, ADMIN_WINDOW),
          snapshotName
        ).toEqual({ ok: false, reason: 'snapshot not found' })
      }
      expect(existsSync(join(env.dataDir, MARKER))).toBe(false)
      expect(
        await backend.sql("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'restore_db'")
      ).toEqual([{ n: 0 }])
      if (backend.name === 'rust') expect(await restartRequests()).toBe(0)
    })

    it('validates the payload before touching files', async () => {
      for (const payload of [
        {},
        { snapshotName: '' },
        { snapshotName: 42 },
        { snapshotName: `${'a'.repeat(157)}.zip` },
      ]) {
        const res = await backend.invoke('restore:request', payload, ADMIN_WINDOW)
        expect(res.code, JSON.stringify(payload)).toBe('IPC_VALIDATION_FAILED')
      }
      expect(existsSync(join(env.dataDir, MARKER))).toBe(false)
    })

    it('refuses a regular user and writes nothing', async () => {
      const snap = await createNow(backend)
      const res = await backend.invoke(
        'restore:request',
        { snapshotName: baseName(snap.path) },
        STAFF_WINDOW
      )
      expect(res.code).toBe('FORBIDDEN')
      expect(existsSync(join(env.dataDir, MARKER))).toBe(false)
      expect((await backend.invoke('restore:listPending', {}, STAFF_WINDOW)).code).toBe('FORBIDDEN')
      expect((await backend.invoke('restore:lastResult', {}, STAFF_WINDOW)).code).toBe('FORBIDDEN')
    })
  })

  describe('start-up restore', () => {
    it('swaps the snapshot in, keeps the old database, reports and audits it', async () => {
      await setProbe(backend, 'in-snapshot')
      const snap = await createNow(backend)
      await setProbe(backend, 'after-snapshot')
      await backend.invoke('restore:request', { snapshotName: baseName(snap.path) }, ADMIN_WINDOW)
      expect(await backend.invoke('restore:lastResult', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        lastRestore: null,
      })

      // Wall-clock time: the TypeScript test clock is frozen at T0 until the reboot.
      const before = Math.floor(performance.timeOrigin + performance.now()) - 1000
      await reboot(backend, env)

      expect(await probe(backend)).toBe('in-snapshot')
      expect(existsSync(join(env.dataDir, MARKER))).toBe(false)
      expect(existsSync(join(env.dataDir, 'erp.db.bak-pre-restore'))).toBe(true)
      expect(await backend.invoke('restore:listPending', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        pending: false,
      })
      const last = await backend.invoke('restore:lastResult', {}, ADMIN_WINDOW)
      expect(Object.keys(last.lastRestore as object)).toEqual(['success', 'at'])
      expect((last.lastRestore as { success: boolean }).success).toBe(true)
      expect((last.lastRestore as { at: number }).at).toBeGreaterThanOrEqual(before)

      const audit = await backend.sql<{
        actor_user_id: string | null
        entity: string
        entity_id: string
        after_json: string
      }>(
        "SELECT actor_user_id, entity, entity_id, after_json FROM audit_log WHERE action = 'restore_db'"
      )
      expect(audit.length).toBe(1)
      expect(audit[0]?.actor_user_id).toBe(rootId)
      expect(audit[0]?.entity).toBe('backup')
      expect(audit[0]?.entity_id).toBe(snap.path)
      const after = JSON.parse(audit[0]?.after_json as string) as Record<string, unknown>
      expect(Object.keys(after)).toEqual([
        'snapshotPath',
        'sha256',
        'requestedAt',
        'restoredAt',
        'requestedBy',
      ])
      expect(after).toMatchObject({
        snapshotPath: snap.path,
        sha256: snap.sha256,
        requestedAt: T0 * 1000,
        requestedBy: rootId,
      })
      expect(after.restoredAt as number).toBeGreaterThanOrEqual(before)
      expect(existsSync(join(env.dataDir, 'restore-audit-pending.json'))).toBe(false)

      // The next start does not audit the same restore again.
      await reboot(backend, env)
      expect(
        await backend.sql("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'restore_db'")
      ).toEqual([{ n: 1 }])
    })

    async function refuse(snapshotName: string, reason: string): Promise<void> {
      await setProbe(backend, 'live')
      expect(await backend.invoke('restore:request', { snapshotName }, ADMIN_WINDOW)).toEqual({
        ok: true,
      })
      await reboot(backend, env)
      expect(await probe(backend)).toBe('live')
      expect(existsSync(join(env.dataDir, 'erp.db.bak-pre-restore'))).toBe(false)
      expect(await backend.invoke('restore:listPending', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        pending: true,
      })
      const last = await backend.invoke('restore:lastResult', {}, ADMIN_WINDOW)
      const lastRestore = last.lastRestore as Record<string, unknown>
      expect(Object.keys(lastRestore)).toEqual(['success', 'reason', 'at'])
      expect(lastRestore.success).toBe(false)
      expect(lastRestore.reason).toBe(reason)
    }

    it('refuses an archive that changed after it was made (sha256_mismatch)', async () => {
      const snap = await createNow(backend)
      writeFileSync(snap.path, Buffer.concat([readFileSync(snap.path), Buffer.from([0])]))
      await refuse(baseName(snap.path), 'sha256_mismatch')
    })

    it('refuses a database entry that does not match the manifest (sha256_mismatch)', async () => {
      const snap = await createNow(backend)
      const entries = await readZip(snap.path)
      const db = entries.find((e) => e.name === 'erp.db')?.data as Buffer
      const manifest = JSON.stringify({ format: 1, dbSha256: '0'.repeat(64) }, null, 2)
      await writeZip(join(env.backupsDir, 'erp-20270101-000000.zip'), [
        { name: 'erp.db', data: db },
        { name: 'manifest.json', data: Buffer.from(manifest) },
      ])
      await refuse('erp-20270101-000000.zip', 'sha256_mismatch')
    })

    it('refuses a file that is not a zip, or a zip without erp.db (corrupt_snapshot)', async () => {
      const { mkdirSync } = await import('node:fs')
      mkdirSync(env.backupsDir, { recursive: true })
      writeFileSync(join(env.backupsDir, 'garbage.zip'), 'this is not a zip archive')
      await refuse('garbage.zip', 'corrupt_snapshot')
    })

    it('refuses a zip without an erp.db entry (corrupt_snapshot)', async () => {
      const { mkdirSync } = await import('node:fs')
      mkdirSync(env.backupsDir, { recursive: true })
      await writeZip(join(env.backupsDir, 'empty.zip'), [
        { name: 'readme.txt', data: Buffer.from('hello') },
      ])
      await refuse('empty.zip', 'corrupt_snapshot')
    })

    it('refuses an erp.db entry that is not a database (corrupt_snapshot)', async () => {
      const { mkdirSync } = await import('node:fs')
      mkdirSync(env.backupsDir, { recursive: true })
      await writeZip(join(env.backupsDir, 'bad.zip'), [
        { name: 'erp.db', data: Buffer.from('SQLite format 3\u0000 but not really a database') },
      ])
      await refuse('bad.zip', 'corrupt_snapshot')
    })

    it('refuses a database that is not an ERP database (not_erp_snapshot)', async () => {
      const { mkdirSync } = await import('node:fs')
      mkdirSync(env.backupsDir, { recursive: true })
      const bytes = await sqliteFile(join(env.outside, 'other.db'), 'CREATE TABLE users (id TEXT);')
      await writeZip(join(env.backupsDir, 'other.zip'), [{ name: 'erp.db', data: bytes }])
      await refuse('other.zip', 'not_erp_snapshot')
    })

    it('refuses a database migrated by a newer app (snapshot_newer_than_app)', async () => {
      const snap = await createNow(backend)
      const entries = await readZip(snap.path)
      const file = join(env.outside, 'newer.db')
      writeFileSync(file, entries.find((e) => e.name === 'erp.db')?.data as Buffer)
      await sqliteFile(
        file,
        "INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('future', 99999999999999)"
      )
      await writeZip(join(env.backupsDir, 'newer.zip'), [
        { name: 'erp.db', data: readFileSync(file) },
      ])
      await refuse('newer.zip', 'snapshot_newer_than_app')
    })

    it('ignores a marker that points outside the backups folder', async () => {
      const snap = await createNow(backend)
      const outsideZip = join(env.outside, baseName(snap.path))
      copyFileSync(snap.path, outsideZip)
      await setProbe(backend, 'live')
      writeFileSync(
        join(env.dataDir, MARKER),
        JSON.stringify({ snapshotPath: outsideZip, requestedAt: 0 }, null, 2)
      )
      await reboot(backend, env)
      expect(await probe(backend)).toBe('live')
      expect(existsSync(join(env.dataDir, MARKER))).toBe(true)
      expect(await backend.invoke('restore:lastResult', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        lastRestore: null,
      })
    })

    it('ignores a damaged marker', async () => {
      await setProbe(backend, 'live')
      writeFileSync(join(env.dataDir, MARKER), '{ not json')
      await reboot(backend, env)
      expect(await probe(backend)).toBe('live')
      expect(await backend.invoke('restore:listPending', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        pending: false,
      })
      expect(await backend.invoke('restore:lastResult', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        lastRestore: null,
      })
    })
  })
})

describe('snapshots move between the two apps', () => {
  // The two backends hash passwords with different peppers, so the restored
  // database is checked with SQL and the result file instead of signing in.
  const pairs: Array<[Backend['name'], Backend['name']]> = [
    ['ts', 'rust'],
    ['rust', 'ts'],
  ]
  const byName = { ts: tsBackend, rust: rustBackend }

  it.each(pairs)('a %s snapshot restores in the %s app', async (fromName, toName) => {
    const from = byName[fromName]
    const to = byName[toName]
    const a = makeEnv()
    const b = makeEnv()
    try {
      await boot(from, a)
      await from.setNow(T0)
      await signInBoth(from)
      await setProbe(from, `made-by-${from.name}`)
      const snap = await createNow(from)
      await shutDown(from)

      await boot(to, b)
      await signInBoth(to)
      await setProbe(to, 'live')
      const { mkdirSync } = await import('node:fs')
      mkdirSync(b.backupsDir, { recursive: true })
      const name = baseName(snap.path)
      copyFileSync(snap.path, join(b.backupsDir, name))
      copyFileSync(`${snap.path}.sha256`, join(b.backupsDir, `${name}.sha256`))
      expect(await to.invoke('restore:request', { snapshotName: name }, ADMIN_WINDOW)).toEqual({
        ok: true,
      })
      await shutDown(to)
      await boot(to, b)
      expect(await probe(to)).toBe(`made-by-${from.name}`)
      const last = JSON.parse(readFileSync(join(b.dataDir, 'restore-last-result.json'), 'utf8'))
      expect(last.success).toBe(true)
      expect(names(b.dataDir)).toContain('erp.db.bak-pre-restore')
    } finally {
      await shutDown(to)
      await shutDown(from)
      dropEnv(a)
      dropEnv(b)
    }
  })
})
