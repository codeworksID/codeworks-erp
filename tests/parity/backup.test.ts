/**
 * Parity — database snapshots (backup:createNow / list / prune), the
 * nightly run and the pre-migration safety copy.
 *
 * Runs against the Rust core, each on
 * its own temporary data folder (see backup-env.ts).
 *
 * Covered:
 *   - snapshot file name (UTC stamp, -manual, -N collision), sidecar,
 *     zip entries and manifest exactly as src/main/backup/snapshot.ts
 *     writes them, and a database inside that opens with the live data;
 *   - list: newest first, kind, digest from the sidecar or the bytes,
 *     foreign file names ignored, missing folder = empty list;
 *   - prune: keep N across both kinds, sidecars go too, audited only when
 *     something was deleted, default keep 7, payload validation;
 *   - nightly run: auto kind, keeps 7 auto generations, never touches
 *     manual ones; catch-up rule (strictly older than 24 h, or none);
 *   - start-up safety copy before pending migrations, none when the
 *     database is new or already up to date;
 *   - every write is audited with the session admin; a regular user is
 *     refused and nothing is written.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type BackupEnv,
  boot,
  catchUpDue,
  dropEnv,
  makeEnv,
  names,
  norm,
  readZip,
  runScheduledBackup,
  shutDown,
  sqliteFile,
} from './backup-env'
import { ADMIN_WINDOW, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, type Backend, PARITY_PEPPER, T0 } from './harness'

const STAMP = '20270115-080000'
const META_KEYS = ['ok', 'path', 'sizeBytes', 'sha256', 'createdAt', 'kind']

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function usernamesIn(dbBytes: Buffer, env: BackupEnv): Promise<string[]> {
  const file = join(env.outside, `probe-${Math.random().toString(36).slice(2)}.db`)
  writeFileSync(file, dbBytes)
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return (
      db.prepare('SELECT username FROM users ORDER BY username').all() as Array<{
        username: string
      }>
    ).map((r) => r.username)
  } finally {
    db.close()
  }
}

async function createNow(backend: Backend) {
  return backend.invoke('backup:createNow', {}, ADMIN_WINDOW)
}

describe.each(BACKENDS)('backups ($name backend)', (backend) => {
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

  describe('backup:createNow', () => {
    it('writes a manual snapshot with sidecar, manifest and the live database', async () => {
      const res = await createNow(backend)
      expect(Object.keys(res)).toEqual(['ok', 'meta'])
      expect(res.ok).toBe(true)
      const meta = res.meta as Record<string, unknown>
      expect(Object.keys(meta)).toEqual(META_KEYS)
      expect(norm(meta.path, env)).toBe(`<root>/data/backups/erp-${STAMP}-manual.zip`)
      expect(meta.createdAt).toBe(T0 * 1000)
      expect(meta.kind).toBe('manual')

      const zipPath = meta.path as string
      const zipBytes = readFileSync(zipPath)
      expect(meta.sizeBytes).toBe(zipBytes.length)
      expect(meta.sha256).toBe(sha256(zipBytes))
      expect(readFileSync(`${zipPath}.sha256`, 'utf8')).toBe(`${sha256(zipBytes)}\n`)
      expect(names(env.backupsDir)).toEqual([
        `erp-${STAMP}-manual.zip`,
        `erp-${STAMP}-manual.zip.sha256`,
      ])

      const entries = await readZip(zipPath)
      expect(entries.map((e) => e.name)).toEqual(['erp.db', 'manifest.json', 'auth-pepper.txt'])
      // Without it nobody could sign in after a restore on another PC.
      const secret = entries[2]?.data as Buffer
      expect(secret.toString('utf8')).toBe(PARITY_PEPPER)
      const db = entries[0]?.data as Buffer
      const manifestData = entries[1]?.data as Buffer
      const manifestText = manifestData.toString('utf8')
      const manifest = JSON.parse(manifestText) as Record<string, unknown>
      expect(manifestText).toBe(JSON.stringify(manifest, null, 2))
      expect(Object.keys(manifest)).toEqual([
        'format',
        'kind',
        'createdAt',
        'dbEntry',
        'dbSha256',
        'dbSizeBytes',
        'encrypted',
        'pepper',
      ])
      expect(manifest).toEqual({
        format: 1,
        kind: 'manual',
        createdAt: '2027-01-15T08:00:00.000Z',
        dbEntry: 'erp.db',
        dbSha256: sha256(db),
        dbSizeBytes: db.length,
        encrypted: false,
        pepper: { entry: 'auth-pepper.txt', sha256: sha256(secret) },
      })
      expect(await usernamesIn(db, env)).toEqual(['root', 'staff'])
    })

    it('adds -1, -2 for snapshots in the same second', async () => {
      await createNow(backend)
      await createNow(backend)
      const third = await createNow(backend)
      expect(norm((third.meta as { path: string }).path, env)).toBe(
        `<root>/data/backups/erp-${STAMP}-manual-2.zip`
      )
      expect(names(env.backupsDir).filter((n) => n.endsWith('.zip'))).toEqual([
        `erp-${STAMP}-manual-1.zip`,
        `erp-${STAMP}-manual-2.zip`,
        `erp-${STAMP}-manual.zip`,
      ])
    })

    it('audits the snapshot with the session admin and no secrets', async () => {
      const res = await createNow(backend)
      const meta = res.meta as { path: string; sizeBytes: number; sha256: string }
      const rows = await backend.sql<Record<string, unknown>>(
        "SELECT actor_user_id, entity, entity_id, action, before_json, after_json, ts_utc FROM audit_log WHERE entity = 'backup'"
      )
      expect(rows).toEqual([
        {
          actor_user_id: rootId,
          entity: 'backup',
          entity_id: meta.path,
          action: 'backup',
          before_json: null,
          after_json: JSON.stringify({
            path: meta.path,
            sizeBytes: meta.sizeBytes,
            sha256: meta.sha256,
          }),
          ts_utc: T0,
        },
      ])
    })

    it('refuses a regular user and writes nothing', async () => {
      const res = await backend.invoke('backup:createNow', {}, STAFF_WINDOW)
      expect(res.code).toBe('FORBIDDEN')
      expect(names(env.backupsDir)).toEqual([])
      expect(
        await backend.sql("SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'backup'")
      ).toEqual([{ n: 0 }])
    })
  })

  describe('backup:list', () => {
    it('lists snapshots newest first with kind and the digest', async () => {
      await createNow(backend)
      await backend.setNow(T0 + 60)
      await createNow(backend)
      await backend.setNow(T0 + 120)
      await runScheduledBackup(backend, env)

      const res = await backend.invoke('backup:list', {}, ADMIN_WINDOW)
      expect(Object.keys(res)).toEqual(['ok', 'snapshots'])
      const snapshots = res.snapshots as Array<Record<string, unknown>>
      for (const s of snapshots) expect(Object.keys(s)).toEqual(META_KEYS)
      expect(norm(snapshots, env).map((s) => [s.path, s.createdAt, s.kind])).toEqual([
        ['<root>/data/backups/erp-20270115-080200.zip', (T0 + 120) * 1000, 'auto'],
        ['<root>/data/backups/erp-20270115-080100-manual.zip', (T0 + 60) * 1000, 'manual'],
        [`<root>/data/backups/erp-${STAMP}-manual.zip`, T0 * 1000, 'manual'],
      ])
      for (const s of snapshots) {
        const bytes = readFileSync(s.path as string)
        expect(s.sha256).toBe(sha256(bytes))
        expect(s.sizeBytes).toBe(bytes.length)
        expect(s.ok).toBe(true)
      }
    })

    it('hashes the archive when the sidecar is missing or not a digest', async () => {
      const a = (await createNow(backend)).meta as { path: string; sha256: string }
      await backend.setNow(T0 + 1)
      const b = (await createNow(backend)).meta as { path: string; sha256: string }
      rmSync(`${a.path}.sha256`)
      writeFileSync(`${b.path}.sha256`, 'not-a-digest\n')
      const res = await backend.invoke('backup:list', {}, ADMIN_WINDOW)
      const byPath = new Map(
        (res.snapshots as Array<{ path: string; sha256: string }>).map((s) => [s.path, s.sha256])
      )
      expect(byPath.get(a.path)).toBe(a.sha256)
      expect(byPath.get(b.path)).toBe(b.sha256)
    })

    it('ignores files that are not snapshots', async () => {
      await createNow(backend)
      for (const name of [
        'erp-2027.zip',
        'erp-20270115-080000.zip.bak',
        'notes.zip',
        'pre-migrate-20270115-080000-000.db',
        'ERP-20270115-080000.zip',
      ]) {
        writeFileSync(join(env.backupsDir, name), 'x')
      }
      const res = await backend.invoke('backup:list', {}, ADMIN_WINDOW)
      expect(norm(res.snapshots as Array<{ path: string }>, env).map((s) => s.path)).toEqual([
        `<root>/data/backups/erp-${STAMP}-manual.zip`,
      ])
    })

    it('answers an empty list when the backups folder does not exist', async () => {
      expect(existsSync(env.backupsDir)).toBe(false)
      expect(await backend.invoke('backup:list', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        snapshots: [],
      })
    })
  })

  describe('backup:prune', () => {
    async function threeSnapshots(): Promise<string[]> {
      const paths: string[] = []
      for (let i = 0; i < 3; i++) {
        await backend.setNow(T0 + i * 60)
        paths.push(((await createNow(backend)).meta as { path: string }).path)
      }
      await backend.setNow(T0 + 600)
      paths.push((await runScheduledBackup(backend, env)).path)
      return paths
    }

    it('keeps the newest N of every kind, removes sidecars and audits the batch', async () => {
      const [m0, m1, , auto] = await threeSnapshots()
      const res = await backend.invoke('backup:prune', { keep: 2 }, ADMIN_WINDOW)
      expect(res).toEqual({ ok: true, deleted: [m1, m0] })
      expect(names(env.backupsDir)).toEqual([
        'erp-20270115-080200-manual.zip',
        'erp-20270115-080200-manual.zip.sha256',
        'erp-20270115-081000.zip',
        'erp-20270115-081000.zip.sha256',
      ])
      expect(auto).toBeDefined()
      const audit = await backend.sql<Record<string, unknown>>(
        "SELECT actor_user_id, entity_id, action, after_json FROM audit_log WHERE entity = 'backup' AND entity_id = '2'"
      )
      expect(audit).toEqual([
        {
          actor_user_id: rootId,
          entity_id: '2',
          action: 'backup',
          after_json: JSON.stringify({ deleted: [m1, m0], keep: 2 }),
        },
      ])
    })

    it('keeps 7 by default and audits nothing when nothing is deleted', async () => {
      await threeSnapshots()
      const before = await backend.sql(
        "SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'backup'"
      )
      expect(await backend.invoke('backup:prune', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        deleted: [],
      })
      expect(
        await backend.sql("SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'backup'")
      ).toEqual(before)
    })

    it('keep 0 deletes every snapshot but leaves other files alone', async () => {
      await threeSnapshots()
      writeFileSync(join(env.backupsDir, 'notes.txt'), 'keep me')
      const res = await backend.invoke('backup:prune', { keep: 0 }, ADMIN_WINDOW)
      expect((res.deleted as string[]).length).toBe(4)
      expect(names(env.backupsDir)).toEqual(['notes.txt'])
    })

    it('rejects a keep that is not a non-negative integer and deletes nothing', async () => {
      await threeSnapshots()
      for (const keep of [-1, 1.5, '2', null, true]) {
        const res = await backend.invoke('backup:prune', { keep }, ADMIN_WINDOW)
        expect(res.code, JSON.stringify(keep)).toBe('IPC_VALIDATION_FAILED')
      }
      expect(names(env.backupsDir).filter((n) => n.endsWith('.zip')).length).toBe(4)
    })
  })

  describe('nightly run', () => {
    it('writes auto snapshots and keeps the newest 7 of them, never manual ones', async () => {
      await createNow(backend)
      for (let i = 1; i <= 9; i++) {
        await backend.setNow(T0 + i * 3600)
        const { path } = await runScheduledBackup(backend, env)
        expect(path.endsWith('.zip')).toBe(true)
      }
      const zips = names(env.backupsDir).filter((n) => n.endsWith('.zip'))
      expect(zips).toEqual([
        `erp-${STAMP}-manual.zip`,
        'erp-20270115-110000.zip',
        'erp-20270115-120000.zip',
        'erp-20270115-130000.zip',
        'erp-20270115-140000.zip',
        'erp-20270115-150000.zip',
        'erp-20270115-160000.zip',
        'erp-20270115-170000.zip',
      ])
      // The nightly run itself is not audited (the TypeScript scheduler is not).
      expect(
        await backend.sql("SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'backup'")
      ).toEqual([{ n: 1 }])
    })

    it('catches up at start when there is no snapshot or the newest is older than 24 hours', async () => {
      expect(await catchUpDue(backend, env)).toBe(true)
      await createNow(backend)
      await backend.setNow(T0 + 3600)
      expect(await catchUpDue(backend, env)).toBe(false)
      await backend.setNow(T0 + 86_400)
      expect(await catchUpDue(backend, env)).toBe(false)
      await backend.setNow(T0 + 86_401)
      expect(await catchUpDue(backend, env)).toBe(true)
    })
  })
})

describe.each(BACKENDS)('pre-migration safety copy ($name backend)', (backend) => {
  let env: BackupEnv

  beforeEach(() => {
    env = makeEnv()
  })

  afterEach(async () => {
    await shutDown(backend)
    dropEnv(env)
  })

  it('copies an existing database with pending migrations before migrating it', async () => {
    await sqliteFile(env.dbPath, 'CREATE TABLE legacy (x TEXT); INSERT INTO legacy VALUES (1);')
    await boot(backend, env)
    const copies = names(env.backupsDir)
    expect(copies.length).toBe(1)
    expect(copies[0]).toMatch(/^pre-migrate-\d{8}-\d{6}-\d{3}\.db$/)
    const copy = new DatabaseSync(join(env.backupsDir, copies[0] as string), { readOnly: true })
    try {
      expect(copy.prepare('SELECT x FROM legacy').all()).toEqual([{ x: '1' }])
      expect(
        copy.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'users'").get()
      ).toEqual({ n: 0 })
    } finally {
      copy.close()
    }
    // The live database was migrated after the copy.
    expect(
      await backend.sql("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'users'")
    ).toEqual([{ n: 1 }])
  })

  it('takes no copy for a brand-new or an up-to-date database', async () => {
    await boot(backend, env)
    expect(names(env.backupsDir)).toEqual([])
    await shutDown(backend)
    await boot(backend, env)
    expect(names(env.backupsDir)).toEqual([])
  })
})
