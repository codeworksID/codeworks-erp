/**
 * Parity — backups and restores of an install with several companies
 * (plan multi-company, 6a, D8).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port, on real
 * files (see backup-env.ts).
 *
 * Covered:
 *   - companies:create makes `<data>/companies/company-2.db`;
 *   - a snapshot holds every company file, listed in the manifest with its
 *     digest; a single-company snapshot keeps today's exact shape;
 *   - company files never hold password hashes (the users copy has '!');
 *   - a start-up restore swaps every company file and keeps the old ones
 *     aside; a snapshot taken before company 2 existed restores company 1
 *     only and moves company 2's file aside without deleting it;
 *   - only an admin of company 1 may back up or restore;
 *   - an archive whose company entries do not match the rule (path, id,
 *     digest) is refused and nothing is swapped;
 *   - a company whose file is missing is unavailable: its sessions answer
 *     COMPANY_NOT_FOUND, a new sign-in falls back to another company, and a
 *     snapshot refuses with backup_company_unavailable.
 */
import { createHash } from 'node:crypto'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type BackupEnv,
  boot,
  dropEnv,
  makeEnv,
  names,
  readZip,
  shutDown,
  writeZip,
} from './backup-env'
import { ADMIN_WINDOW, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, login, ROOT, STAFF, T0 } from './harness'
import { US } from './region-kit'

vi.mock('electron', async () => (await import('./backup-env')).backupElectronMock)

const STAMP = '20270115-080000'

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Files in <data>/companies, without SQLite's -wal / -shm companions. */
function companyFiles(env: BackupEnv): string[] {
  return names(join(env.dataDir, 'companies')).filter(
    (n) => !n.endsWith('-wal') && !n.endsWith('-shm')
  )
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() as string
}

async function readRows<T>(dbBytes: Buffer, env: BackupEnv, sql: string): Promise<T[]> {
  const file = join(env.outside, `probe-${Math.random().toString(36).slice(2)}.db`)
  writeFileSync(file, dbBytes)
  const Database = (await import('better-sqlite3')).default
  const db = new Database(file, { readonly: true })
  try {
    return db.prepare(sql).all() as T[]
  } finally {
    db.close()
  }
}

describe.each(BACKENDS)('multi-company backups ($name backend)', (backend) => {
  let env: BackupEnv
  let staffId = ''

  beforeEach(async () => {
    env = makeEnv()
    await boot(backend, env)
    await backend.setNow(T0)
    staffId = (await signInBoth(backend)).staffId
  })

  afterEach(async () => {
    await shutDown(backend)
    dropEnv(env)
  })

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  async function createBeta(): Promise<void> {
    const res = await call('companies:create', { name: 'Beta', ...US })
    expect(res.ok, JSON.stringify(res)).toBe(true)
  }

  async function addCustomer(name: string): Promise<void> {
    const res = await call('masters:saveCustomer', { name })
    expect(res.ok, JSON.stringify(res)).toBe(true)
  }

  async function customerNames(): Promise<string[]> {
    const res = await call('masters:listCustomers', {})
    return (res.customers as Array<{ name: string }>).map((c) => c.name)
  }

  async function createNow(): Promise<{ path: string; sha256: string }> {
    const res = await call('backup:createNow', {})
    if (res.ok !== true) throw new Error(`createNow failed: ${JSON.stringify(res)}`)
    return res.meta as { path: string; sha256: string }
  }

  async function reboot(): Promise<void> {
    await shutDown(backend)
    await boot(backend, env)
    await login(backend, ROOT, ADMIN_WINDOW)
  }

  it('creates the company file under <data>/companies', async () => {
    await createBeta()
    expect(companyFiles(env)).toContain('company-2.db')
  })

  it('snapshots every company file and lists each one in the manifest', async () => {
    await createBeta()
    await call('companies:switch', { companyId: 2 })
    await addCustomer('Beta Customer')

    const meta = await createNow()
    expect(baseName(meta.path)).toBe(`erp-${STAMP}-manual.zip`)
    const entries = await readZip(meta.path)
    expect(entries.map((e) => e.name)).toEqual([
      'erp.db',
      'manifest.json',
      'companies/company-2.db',
    ])
    const homeDb = entries[0]?.data as Buffer
    const companyDb = entries[2]?.data as Buffer
    const manifestBytes = entries[1]?.data as Buffer
    const manifest = JSON.parse(manifestBytes.toString('utf8')) as Record<string, unknown>
    expect(Object.keys(manifest)).toEqual([
      'format',
      'kind',
      'createdAt',
      'dbEntry',
      'dbSha256',
      'dbSizeBytes',
      'encrypted',
      'companies',
    ])
    expect(manifest.dbSha256).toBe(sha256(homeDb))
    expect(manifest.companies).toEqual([
      {
        id: 2,
        entry: 'companies/company-2.db',
        sha256: sha256(companyDb),
        sizeBytes: companyDb.length,
      },
    ])

    // Company 2's file holds its own data and a users copy without hashes.
    expect(await readRows(companyDb, env, 'SELECT name FROM customers')).toEqual([
      { name: 'Beta Customer' },
    ])
    expect(await readRows(homeDb, env, 'SELECT name FROM customers')).toEqual([])
    const users = await readRows<{ username: string; password_hash: string; role: string }>(
      companyDb,
      env,
      'SELECT username, password_hash, role FROM users ORDER BY username'
    )
    expect(users).toEqual([
      { username: 'root', password_hash: '!', role: 'admin' },
      { username: 'staff', password_hash: '!', role: 'user' },
    ])
    expect(await readRows(companyDb, env, 'SELECT COUNT(*) AS n FROM sessions')).toEqual([{ n: 0 }])
  })

  it('restores every company file at start-up and keeps the old ones aside', async () => {
    await createBeta()
    await call('companies:switch', { companyId: 2 })
    await addCustomer('Keep')
    const meta = await createNow()
    await addCustomer('Later')
    expect(await call('restore:request', { snapshotName: baseName(meta.path) })).toEqual({
      ok: true,
    })

    await reboot()
    // The sign-in lands in company 2 (used last).
    expect(await customerNames()).toEqual(['Keep'])
    expect(companyFiles(env)).toEqual(
      expect.arrayContaining(['company-2.db', 'company-2.db.bak-pre-restore'])
    )
    expect(existsSync(join(env.dataDir, 'erp.db.bak-pre-restore'))).toBe(true)
  })

  it('restores a snapshot from before company 2 existed: company 1 only, company 2 kept aside', async () => {
    const old = await createNow()
    await createBeta()
    expect(await call('restore:request', { snapshotName: baseName(old.path) })).toEqual({
      ok: true,
    })
    await reboot()
    const list = await call('companies:list', {})
    expect((list.companies as Array<{ id: number }>).map((c) => c.id)).toEqual([1])
    expect(companyFiles(env)).toEqual(['company-2.db.bak-pre-restore'])
  })

  async function tamperedArchive(
    name: string,
    change: (company: Record<string, unknown>) => void
  ): Promise<void> {
    const meta = await createNow()
    const entries = await readZip(meta.path)
    const manifestBytes = entries[1]?.data as Buffer
    const manifest = JSON.parse(manifestBytes.toString('utf8')) as Record<string, unknown>
    const companies = manifest.companies as Array<Record<string, unknown>>
    change(companies[0] as Record<string, unknown>)
    await writeZip(join(env.backupsDir, name), [
      { name: 'erp.db', data: entries[0]?.data as Buffer },
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) },
      { name: 'companies/company-2.db', data: entries[2]?.data as Buffer },
    ])
  }

  async function expectRefusedRestore(name: string, reason: string): Promise<void> {
    expect(await call('restore:request', { snapshotName: name })).toEqual({ ok: true })
    await reboot()
    const last = await call('restore:lastResult', {})
    expect((last.lastRestore as { success: boolean; reason: string }).success).toBe(false)
    expect((last.lastRestore as { reason: string }).reason).toBe(reason)
    // Nothing was swapped: company 2 still holds its own data, no file was moved aside.
    expect(companyFiles(env)).toEqual(['company-2.db'])
    expect(existsSync(join(env.dataDir, 'erp.db.bak-pre-restore'))).toBe(false)
    expect(existsSync(join(env.dataDir, 'x.db'))).toBe(false)
    await call('companies:switch', { companyId: 2 })
    expect(await customerNames()).toEqual(['Beta Customer'])
  }

  it('refuses an archive whose company entry escapes the companies folder', async () => {
    await createBeta()
    await call('companies:switch', { companyId: 2 })
    await addCustomer('Beta Customer')
    await call('companies:switch', { companyId: 1 })
    await tamperedArchive('erp-20270101-000000.zip', (company) => {
      company.entry = '../x.db'
    })
    await expectRefusedRestore('erp-20270101-000000.zip', 'corrupt_snapshot')
  })

  it('refuses an archive whose company entry does not match its digest', async () => {
    await createBeta()
    await call('companies:switch', { companyId: 2 })
    await addCustomer('Beta Customer')
    await call('companies:switch', { companyId: 1 })
    await tamperedArchive('erp-20270101-000001.zip', (company) => {
      company.sha256 = '0'.repeat(64)
    })
    await expectRefusedRestore('erp-20270101-000001.zip', 'sha256_mismatch')
  })

  it('treats a company whose file is missing as unavailable', async () => {
    await createBeta()
    await call('companies:switch', { companyId: 2 })
    // A new sign-in lands in company 2 (used last); keep its token.
    const { token } = await login(backend, ROOT, ADMIN_WINDOW)
    await shutDown(backend)
    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(join(env.dataDir, 'companies', `company-2.db${suffix}`), { force: true })
    }
    await boot(backend, env)
    await backend.setNow(T0)

    // The old session comes back in company 2, which is unavailable.
    expect((await call('auth:validateSession', { token })).ok).toBe(true)
    const list = await call('companies:list', {})
    expect((list.companies as Array<Record<string, unknown>>)[1]).toEqual({
      id: 2,
      name: 'Beta',
      role: 'admin',
      isCurrent: true,
      country: '',
      baseCurrency: '',
      available: false,
    })
    expect(await call('masters:listCustomers', {})).toEqual({
      ok: false,
      code: 'COMPANY_NOT_FOUND',
      message: 'company_not_found: 2',
    })
    // A snapshot refuses instead of leaving company 2 out.
    expect(await call('backup:createNow', {})).toEqual({
      ok: false,
      reason: 'backup_company_unavailable: 2',
    })
    expect(names(env.backupsDir)).toEqual([])
    // A fresh sign-in falls back to company 1; switching to 2 is refused.
    await login(backend, ROOT, 4)
    const fresh = await call('companies:list', {}, 4)
    expect(
      (fresh.companies as Array<{ id: number; isCurrent: boolean }>).find((c) => c.isCurrent)?.id
    ).toBe(1)
    expect(await call('companies:switch', { companyId: 2 }, 4)).toEqual({
      ok: false,
      code: 'COMPANY_NOT_FOUND',
      message: 'company_not_found: 2',
    })
    // The home file was not touched.
    expect(existsSync(join(env.dataDir, 'companies', 'company-2.db'))).toBe(false)
  })

  it('lets only an admin of company 1 back up or restore', async () => {
    await createBeta()
    await call('companies:switch', { companyId: 2 })
    expect((await call('users:update', { id: staffId, role: 'admin' })).ok).toBe(true)
    await login(backend, STAFF, STAFF_WINDOW)
    await call('companies:switch', { companyId: 2 }, STAFF_WINDOW)
    for (const channel of ['backup:createNow', 'backup:list', 'restore:request']) {
      const res = await call(channel, {}, STAFF_WINDOW)
      expect({ ok: res.ok, code: res.code, message: res.message }, channel).toEqual({
        ok: false,
        code: 'FORBIDDEN',
        message: `Administrator of the main company required for "${channel}"`,
      })
    }
    expect(names(env.backupsDir)).toEqual([])
  })
})
