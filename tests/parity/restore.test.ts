/**
 * Parity — restore (restore:request / listPending / lastResult) and the
 * start-up restore that runs before the database opens.
 *
 * Runs against the Rust core, each on
 * its own temporary data folder (see backup-env.ts). `boot()`
 * runs the real start-up order.
 *
 * Covered:
 *   - the request writes restore-pending.json (key order, pinned digest,
 *     session user), is audited, and asks the shell to restart (Rust);
 *   - a snapshot is chosen by NAME only: separators, `..`, drive letters,
 *     hidden names and over-long names are refused; a missing file or a
 *     folder is "snapshot not found"; nothing is written on refusal;
 *   - the next start swaps the database in, keeps the old one as
 *     erp.db.bak-pre-restore-<stamp>, removes the marker, reports success
 *     and audits the restore in the RESTORED database;
 *   - every refusal reason (sha256_mismatch, corrupt_snapshot,
 *     not_erp_snapshot, snapshot_newer_than_app) leaves the database
 *     untouched, uses the request up and is reported;
 *   - a marker pointing outside the backups folder, or a damaged marker,
 *     is refused at start-up the same way;
 *   - a snapshot made by one app restores in the other.
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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
import { BACKENDS, type Backend, login, ROOT, rustBackend, T0 } from './harness'

const MARKER = 'restore-pending.json'

async function createNow(backend: Backend): Promise<{ path: string; sha256: string }> {
  const res = await backend.invoke('backup:createNow', {}, ADMIN_WINDOW)
  if (res.ok !== true) throw new Error(`createNow failed: ${JSON.stringify(res)}`)
  return res.meta as { path: string; sha256: string }
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() as string
}

/** The main database set aside by a restore; every restore has its own name. */
function keptDatabases(env: BackupEnv): string[] {
  return names(env.dataDir).filter((n) => /^erp\.db\.bak-pre-restore-\d{8}-\d{6}(-\d+)?$/.test(n))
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
      // The books as they are now are saved first.
      expect(names(env.backupsDir)).toContain('erp-20270115-080000-manual-1.zip')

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
      expect(await restartRequests()).toBe(1)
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
      expect(await restartRequests()).toBe(0)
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

      // Wall-clock time: the test clock is frozen at T0 until the reboot.
      const before = Math.floor(performance.timeOrigin + performance.now()) - 1000
      await reboot(backend, env)

      expect(await probe(backend)).toBe('in-snapshot')
      expect(existsSync(join(env.dataDir, MARKER))).toBe(false)
      expect(keptDatabases(env)).toHaveLength(1)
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
      expect(keptDatabases(env)).toEqual([])
      // One try per request: it must not run days later over new work.
      expect(await backend.invoke('restore:listPending', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        pending: false,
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

    async function expectInvalidRequest(): Promise<void> {
      expect(existsSync(join(env.dataDir, MARKER))).toBe(false)
      const last = await backend.invoke('restore:lastResult', {}, ADMIN_WINDOW)
      expect(last.lastRestore).toMatchObject({ success: false, reason: 'invalid_request' })
    }

    it('refuses a marker that points outside the backups folder', async () => {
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
      await expectInvalidRequest()
    })

    it('refuses a damaged marker', async () => {
      await setProbe(backend, 'live')
      writeFileSync(join(env.dataDir, MARKER), '{ not json')
      await reboot(backend, env)
      expect(await probe(backend)).toBe('live')
      await expectInvalidRequest()
    })
  })
})

describe('snapshots move between installs', () => {
  // Signing in afterwards is covered in crates/erp-core/src/restore/tests_other_pc.rs.
  it.each(['this app', 'the Electron app'] as const)(
    'a snapshot made by %s restores on another install',
    async (madeBy) => {
      const backend = rustBackend
      const a = makeEnv()
      const b = makeEnv()
      try {
        let source = join('tests', 'parity', 'golden', 'electron-snapshot.zip')
        let expected = 'made-by-electron'
        if (madeBy === 'this app') {
          expected = 'made-by-rust'
          await boot(backend, a)
          await backend.setNow(T0)
          await signInBoth(backend)
          await setProbe(backend, expected)
          source = (await createNow(backend)).path
          await shutDown(backend)
        }

        await boot(backend, b)
        await signInBoth(backend)
        await setProbe(backend, 'live')
        mkdirSync(b.backupsDir, { recursive: true })
        const name = 'erp-20270115-080000-manual.zip'
        copyFileSync(source, join(b.backupsDir, name))
        const digest = createHash('sha256').update(readFileSync(source)).digest('hex')
        writeFileSync(join(b.backupsDir, `${name}.sha256`), `${digest}\n`)
        expect(
          await backend.invoke('restore:request', { snapshotName: name }, ADMIN_WINDOW)
        ).toEqual({ ok: true })
        await shutDown(backend)
        await boot(backend, b)
        expect(await probe(backend)).toBe(expected)
        const last = JSON.parse(readFileSync(join(b.dataDir, 'restore-last-result.json'), 'utf8'))
        expect(last.success).toBe(true)
        // A backup of an older version has no password secret: whoever asked signs in.
        expect(last.signInAs).toBe(madeBy === 'this app' ? undefined : ROOT.username)
        if (madeBy !== 'this app') await login(backend, ROOT, ADMIN_WINDOW)
        expect(keptDatabases(b)).toHaveLength(1)
      } finally {
        await shutDown(backend)
        dropEnv(a)
        dropEnv(b)
      }
    }
  )
})
