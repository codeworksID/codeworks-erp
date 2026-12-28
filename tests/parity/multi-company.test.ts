/**
 * Parity — several companies in one install (plan multi-company, 6a).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Covered:
 *   - an existing single-company database is company 1, and every user's
 *     role becomes their company-1 role (ensureHomeCompany, D3);
 *   - companies:create (admin of company 1 only), companies:list,
 *     companies:switch, companies:rename, companies:removeMember;
 *   - each company has its own data, sequences and region (one file each);
 *   - IDOR: a user without access to company 2 cannot switch to it, and a
 *     record id from company 2 is "not found" everywhere in company 1;
 *   - roles are per company; admin of company 2 cannot touch an admin of
 *     company 1, and cannot run install-wide channels;
 *   - removing a member signs them out; the last admin and a user's last
 *     company cannot be removed;
 *   - a reload (validateSession) comes back in the same company;
 *   - `auth.auto_login` is install-wide (home file, admin of company 1);
 *   - a record that names a user (CRM owner, HR link) only accepts members
 *     of the current company;
 *   - the only active admin of a company cannot be deactivated;
 *   - all 16 install-wide channels refuse an admin of company 2 only;
 *   - validation and the sign-in gate on the five new channels.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ADMIN_WINDOW, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, type Envelope, login, ROOT, STAFF, T0 } from './harness'
import { regionAnswer, UNSET_ANSWER, US } from './region-kit'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const GUEST_WINDOW = 9
const SOLO_WINDOW = 4
const SOLO = { username: 'solo', password: 'solo-pass-1' }

const IPC_POLICY_PATH: string = '../../src/main/auth/ipc-policy.ts'

/** The 16 install-wide channels (plan multi-company D7). */
const INSTALL_ADMIN_CHANNELS = [
  'backup:createNow',
  'backup:list',
  'backup:prune',
  'restore:lastResult',
  'restore:listPending',
  'restore:request',
  'offsite:configure',
  'offsite:copyNow',
  'offsite:disable',
  'offsite:getStatus',
  'offsite:pickBackupFile',
  'offsite:pickFolder',
  'offsite:restoreFromFile',
  'support:generateBundle',
  'updates:install',
  'companies:create',
]

const COMPANY_KEYS = ['id', 'name', 'role', 'isCurrent', 'country', 'baseCurrency', 'available']

const NEW_CHANNELS = [
  'companies:create',
  'companies:list',
  'companies:removeMember',
  'companies:rename',
  'companies:switch',
]

interface CompanyItem {
  id: number
  name: string
  role: 'admin' | 'user'
  isCurrent: boolean
  country: string
  baseCurrency: string
  available: boolean
}

function home(overrides: Partial<CompanyItem> = {}): CompanyItem {
  return {
    id: 1,
    name: 'Company 1',
    role: 'admin',
    isCurrent: true,
    country: 'ID',
    baseCurrency: 'IDR',
    available: true,
    ...overrides,
  }
}

function beta(overrides: Partial<CompanyItem> = {}): CompanyItem {
  return {
    id: 2,
    name: 'Beta',
    role: 'admin',
    isCurrent: false,
    country: 'US',
    baseCurrency: 'USD',
    available: true,
    ...overrides,
  }
}

function notFound(id: number): Envelope {
  return { ok: false, code: 'COMPANY_NOT_FOUND', message: `company_not_found: ${id}` }
}

function gate(res: Envelope): { ok: unknown; code: unknown } {
  return { ok: res.ok, code: res.code }
}

describe.each(BACKENDS)('multi-company ($name backend)', (backend) => {
  let rootId = ''
  let staffId = ''

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    ;({ rootId, staffId } = await signInBoth(backend))
  })

  afterEach(async () => {
    await backend.stop()
  })

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  async function companies(sender: number): Promise<CompanyItem[]> {
    const res = await call('companies:list', {}, sender)
    expect(res.ok, JSON.stringify(res)).toBe(true)
    return res.companies as CompanyItem[]
  }

  async function createBeta(): Promise<Envelope> {
    return call('companies:create', { name: '  Beta  ', ...US })
  }

  async function switchTo(id: number, sender: number = ADMIN_WINDOW): Promise<Envelope> {
    return call('companies:switch', { companyId: id }, sender)
  }

  async function saveCustomer(name: string, sender: number): Promise<{ id: string; code: string }> {
    const res = await call('masters:saveCustomer', { name }, sender)
    expect(res.ok, JSON.stringify(res)).toBe(true)
    return res.customer as { id: string; code: string }
  }

  async function customerNames(sender: number): Promise<string[]> {
    const res = await call('masters:listCustomers', {}, sender)
    expect(res.ok, JSON.stringify(res)).toBe(true)
    return (res.customers as Array<{ name: string }>).map((c) => c.name)
  }

  async function signedIn(sender: number): Promise<boolean> {
    return (await call('companies:list', {}, sender)).code !== 'UNAUTHENTICATED'
  }

  // ── Migration of an existing install ──────────────────────────────────────

  describe('an existing install', () => {
    it('is company 1, and each user keeps their role there', async () => {
      const list = await companies(ADMIN_WINDOW)
      expect(list).toEqual([home()])
      expect(Object.keys(list[0] as object)).toEqual(COMPANY_KEYS)
      expect(await companies(STAFF_WINDOW)).toEqual([home({ role: 'user' })])

      expect(await backend.sql('SELECT id, name FROM companies ORDER BY id')).toEqual([
        { id: 1, name: 'Company 1' },
      ])
      expect(
        await backend.sql(
          'SELECT company_id, user_id, role FROM company_users ORDER BY role, user_id'
        )
      ).toEqual([
        { company_id: 1, user_id: rootId, role: 'admin' },
        { company_id: 1, user_id: staffId, role: 'user' },
      ])
      expect(
        await backend.sql(
          'SELECT DISTINCT company_id FROM sessions WHERE revoked_at IS NULL ORDER BY company_id'
        )
      ).toEqual([{ company_id: 1 }])
    })

    it('names company 1 after the company profile when one is set', async () => {
      // A fresh database whose profile is set before anyone signs in.
      await backend.stop()
      await backend.start()
      await backend.setNow(T0)
      await backend.exec(
        "INSERT INTO settings (key, value, updated_at) VALUES ('company.profile', ?, 0)",
        [JSON.stringify({ name: '  PT Alpha  ' })]
      )
      await signInBoth(backend)
      expect((await companies(ADMIN_WINDOW))[0]?.name).toBe('PT Alpha')
    })

    it('gives a user added later (no membership yet) their company-1 role', async () => {
      const late = await backend.seedUser({
        username: 'late',
        password: 'late-pass-1',
        role: 'admin',
      })
      const res = await call('users:list', {}, ADMIN_WINDOW)
      expect(res.ok).toBe(true)
      const row = (res.users as Array<Record<string, unknown>>).find((u) => u.id === late.id)
      expect(row).toMatchObject({ role: 'admin', member: true })
      expect(
        await backend.sql('SELECT company_id, role FROM company_users WHERE user_id = ?', [late.id])
      ).toEqual([{ company_id: 1, role: 'admin' }])
    })
  })

  // ── Create, list, switch ──────────────────────────────────────────────────

  describe('companies:create / list / switch', () => {
    it('creates company 2 with its own region; the creator is its admin and stays in company 1', async () => {
      const res = await createBeta()
      expect(res).toEqual({ ok: true, company: beta() })
      expect(await companies(ADMIN_WINDOW)).toEqual([home(), beta()])
      // Staff has no access to company 2.
      expect(await companies(STAFF_WINDOW)).toEqual([home({ role: 'user' })])
      // Company 1 is untouched.
      expect(await call('region:get', {})).toEqual(UNSET_ANSWER)

      const audit = await backend.sql<{
        actor_user_id: string
        entity_id: string
        action: string
        after_json: string
      }>(
        "SELECT actor_user_id, entity_id, action, after_json FROM audit_log WHERE entity = 'company' AND entity_id = '2'"
      )
      expect(audit.length).toBe(1)
      expect(audit[0]).toMatchObject({ actor_user_id: rootId, entity_id: '2', action: 'create' })
      expect(JSON.parse(audit[0]?.after_json as string)).toEqual({
        id: 2,
        name: 'Beta',
        country: 'US',
        baseCurrency: 'USD',
      })
      expect(
        await backend.sql(
          'SELECT company_id, user_id, role FROM company_users WHERE company_id = 2'
        )
      ).toEqual([{ company_id: 2, user_id: rootId, role: 'admin' }])
    })

    it('switches the session; every channel then reads company 2', async () => {
      await createBeta()
      expect(await switchTo(2)).toEqual({ ok: true, company: beta({ isCurrent: true }) })
      expect(await companies(ADMIN_WINDOW)).toEqual([
        home({ isCurrent: false }),
        beta({ isCurrent: true }),
      ])
      expect(await call('region:get', {})).toEqual(regionAnswer(US))
      expect(await customerNames(ADMIN_WINDOW)).toEqual([])
      expect(
        await backend.sql(
          'SELECT company_id FROM sessions WHERE user_id = ? AND revoked_at IS NULL',
          [rootId]
        )
      ).toEqual([{ company_id: 2 }])
      // Switching back.
      expect(await switchTo(1)).toEqual({ ok: true, company: home() })
      expect(await call('region:get', {})).toEqual(UNSET_ANSWER)
    })

    it('keeps data and numbering apart per company', async () => {
      await createBeta()
      await switchTo(2)
      const b = await saveCustomer('Beta Customer', ADMIN_WINDOW)
      await switchTo(1)
      const a = await saveCustomer('Alpha Customer', ADMIN_WINDOW)
      // Each company has its own sequence.
      expect(a.code).toBe('CUST-001')
      expect(b.code).toBe('CUST-001')
      expect(await customerNames(ADMIN_WINDOW)).toEqual(['Alpha Customer'])
      expect(await customerNames(STAFF_WINDOW)).toEqual(['Alpha Customer'])
      await switchTo(2)
      expect(await customerNames(ADMIN_WINDOW)).toEqual(['Beta Customer'])
      // Company 2 rows never land in the company-1 file.
      expect(await backend.sql('SELECT name FROM customers ORDER BY name')).toEqual([
        { name: 'Alpha Customer' },
      ])
    })

    it('comes back in the same company after a reload', async () => {
      await createBeta()
      await switchTo(2)
      const token = (await login(backend, ROOT, ADMIN_WINDOW)).token
      // A new sign-in lands in the company used last.
      expect((await companies(ADMIN_WINDOW)).find((c) => c.isCurrent)?.id).toBe(2)
      await backend.resetSessions()
      const res = await call('auth:validateSession', { token })
      expect(res.ok).toBe(true)
      expect((res.user as { role: string }).role).toBe('admin')
      expect((await companies(ADMIN_WINDOW)).find((c) => c.isCurrent)?.id).toBe(2)
      expect(await call('region:get', {})).toEqual(regionAnswer(US))
    })

    it('renames the current company', async () => {
      expect(await call('companies:rename', { name: ' Alpha ' })).toEqual({
        ok: true,
        company: home({ name: 'Alpha' }),
      })
      expect(await companies(STAFF_WINDOW)).toEqual([home({ name: 'Alpha', role: 'user' })])
      expect(
        await backend.sql(
          "SELECT entity_id, action FROM audit_log WHERE entity = 'company' AND entity_id = '1'"
        )
      ).toEqual([{ entity_id: '1', action: 'update' }])
    })
  })

  // ── Cross-company access (IDOR) ───────────────────────────────────────────

  describe('a user without access to company 2', () => {
    let betaCustomerId = ''

    beforeEach(async () => {
      await createBeta()
      await switchTo(2)
      betaCustomerId = (await saveCustomer('Beta Customer', ADMIN_WINDOW)).id
      await switchTo(1)
      await saveCustomer('Alpha Customer', ADMIN_WINDOW)
    })

    it('cannot switch to it, to a company that does not exist, or with a bad id', async () => {
      expect(await switchTo(2, STAFF_WINDOW)).toEqual(notFound(2))
      expect(await switchTo(999, STAFF_WINDOW)).toEqual(notFound(999))
      for (const bad of [
        { companyId: 0 },
        { companyId: -1 },
        { companyId: '2' },
        { companyId: 1.5 },
        {},
      ]) {
        expect((await call('companies:switch', bad, STAFF_WINDOW)).code, JSON.stringify(bad)).toBe(
          'IPC_VALIDATION_FAILED'
        )
      }
      expect(
        await call('companies:switch', { companyId: 2, extra: 1 }, STAFF_WINDOW)
      ).toMatchObject({
        code: 'IPC_VALIDATION_FAILED',
      })
      // Still in company 1.
      expect(await customerNames(STAFF_WINDOW)).toEqual(['Alpha Customer'])
      expect(
        await backend.sql(
          'SELECT company_id FROM sessions WHERE user_id = ? AND revoked_at IS NULL',
          [staffId]
        )
      ).toEqual([{ company_id: 1 }])
    })

    it('gets "not found" for a company-2 record id on read, update and delete', async () => {
      const missing = {
        ok: false,
        code: 'MASTERS_CUSTOMER_NOT_FOUND',
        message: `customer_not_found: ${betaCustomerId}`,
      }
      expect(
        await call('masters:getCustomerSummary', { customerId: betaCustomerId }, STAFF_WINDOW)
      ).toEqual(missing)
      expect(
        await call('masters:saveCustomer', { id: betaCustomerId, name: 'Hijack' }, STAFF_WINDOW)
      ).toMatchObject({ ok: false, code: 'MASTERS_CUSTOMER_NOT_FOUND' })
      expect(
        await call('masters:softDeleteCustomer', { id: betaCustomerId }, STAFF_WINDOW)
      ).toEqual(missing)
      // The record is intact in company 2.
      await switchTo(2)
      expect(await customerNames(ADMIN_WINDOW)).toEqual(['Beta Customer'])
    })

    it('does not see it in companies:list, and an admin of company 1 who is not a member cannot reach it either', async () => {
      expect((await companies(STAFF_WINDOW)).map((c) => c.id)).toEqual([1])
      await call('users:update', { id: staffId, role: 'admin' })
      await login(backend, STAFF, STAFF_WINDOW)
      // Admin in company 1, still no membership in company 2.
      expect(await companies(STAFF_WINDOW)).toEqual([home()])
      expect(await switchTo(2, STAFF_WINDOW)).toEqual(notFound(2))
    })
  })

  // ── Roles are per company ─────────────────────────────────────────────────

  describe('roles per company', () => {
    beforeEach(async () => {
      await createBeta()
      await switchTo(2)
      // Root makes staff an admin of company 2 (staff stays a user in company 1).
      const res = await call('users:update', { id: staffId, role: 'admin' })
      expect(res.ok, JSON.stringify(res)).toBe(true)
      expect(res.user).toMatchObject({ id: staffId, role: 'admin', member: true })
    })

    it('signs the user out on a role change; they sign in to company 1 as a user', async () => {
      expect(await signedIn(STAFF_WINDOW)).toBe(false)
      await login(backend, STAFF, STAFF_WINDOW)
      expect(await companies(STAFF_WINDOW)).toEqual([
        home({ role: 'user' }),
        beta({ role: 'admin' }),
      ])
      expect(gate(await call('audit:list', {}, STAFF_WINDOW))).toEqual({
        ok: false,
        code: 'FORBIDDEN',
      })
      await switchTo(2, STAFF_WINDOW)
      expect((await call('audit:list', {}, STAFF_WINDOW)).code).not.toBe('FORBIDDEN')
      // users:list shows the role in the current company.
      const listed = await call('users:list', {}, STAFF_WINDOW)
      const byId = new Map(
        (listed.users as Array<{ id: string; role: string; member: boolean }>).map((u) => [u.id, u])
      )
      expect(byId.get(staffId)).toMatchObject({ role: 'admin', member: true })
      expect(byId.get(rootId)).toMatchObject({ role: 'admin', member: true })
      await switchTo(1)
      const inHome = await call('users:list', {}, ADMIN_WINDOW)
      const homeStaff = (inHome.users as Array<{ id: string; role: string }>).find(
        (u) => u.id === staffId
      )
      expect(homeStaff).toMatchObject({ role: 'user', member: true })
    })

    it('an admin of company 2 cannot run install-wide channels', async () => {
      await login(backend, STAFF, STAFF_WINDOW)
      await switchTo(2, STAFF_WINDOW)
      const exported = (await import(IPC_POLICY_PATH)) as { INSTALL_ADMIN_CHANNELS: string[] }
      expect([...exported.INSTALL_ADMIN_CHANNELS].sort()).toEqual(
        [...INSTALL_ADMIN_CHANNELS].sort()
      )
      for (const channel of INSTALL_ADMIN_CHANNELS) {
        expect(await call(channel, {}, STAFF_WINDOW), channel).toEqual({
          ok: false,
          code: 'FORBIDDEN',
          reason: 'FORBIDDEN',
          message: `Administrator of the main company required for "${channel}"`,
        })
      }
      expect(await call('companies:create', { name: 'Gamma', ...US }, STAFF_WINDOW)).toEqual({
        ok: false,
        code: 'FORBIDDEN',
        reason: 'FORBIDDEN',
        message: 'Administrator of the main company required for "companies:create"',
      })
      expect(await backend.sql('SELECT id FROM companies ORDER BY id')).toEqual([
        { id: 1 },
        { id: 2 },
      ])
    })

    it('an admin of company 2 cannot reset, rename or deactivate an admin of company 1', async () => {
      await login(backend, STAFF, STAFF_WINDOW)
      await switchTo(2, STAFF_WINDOW)
      const outside = {
        ok: false,
        code: 'USERS_OUTSIDE_ADMIN_SCOPE',
        message: `user_outside_admin_scope: ${rootId}`,
      }
      const before = await backend.sql(
        'SELECT password_hash, display_name, is_active FROM users WHERE id = ?',
        [rootId]
      )
      expect(
        await call('users:resetPassword', { id: rootId, newPassword: 'taken-over-1' }, STAFF_WINDOW)
      ).toEqual(outside)
      expect(await call('users:update', { id: rootId, displayName: 'x' }, STAFF_WINDOW)).toEqual(
        outside
      )
      expect(await call('users:update', { id: rootId, isActive: false }, STAFF_WINDOW)).toEqual(
        outside
      )
      expect(
        await backend.sql('SELECT password_hash, display_name, is_active FROM users WHERE id = ?', [
          rootId,
        ])
      ).toEqual(before)
      expect(await signedIn(ADMIN_WINDOW)).toBe(true)
    })

    it('an admin of company 2 may change roles inside company 2 only', async () => {
      await login(backend, STAFF, STAFF_WINDOW)
      await switchTo(2, STAFF_WINDOW)
      const res = await call('users:update', { id: rootId, role: 'user' }, STAFF_WINDOW)
      expect(res).toMatchObject({ ok: true, user: { id: rootId, role: 'user', member: true } })
      await login(backend, ROOT, ADMIN_WINDOW)
      expect(await companies(ADMIN_WINDOW)).toEqual([
        home({ isCurrent: false }),
        beta({ role: 'user', isCurrent: true }),
      ])
      // Root is still admin of company 1.
      expect(await backend.sql('SELECT role FROM users WHERE id = ?', [rootId])).toEqual([
        { role: 'admin' },
      ])
      expect(
        await backend.sql(
          'SELECT company_id, role FROM company_users WHERE user_id = ? ORDER BY company_id',
          [rootId]
        )
      ).toEqual([
        { company_id: 1, role: 'admin' },
        { company_id: 2, role: 'user' },
      ])
    })
  })

  describe('deactivation', () => {
    it('refuses to deactivate the only active admin of a company', async () => {
      expect((await createBeta()).ok).toBe(true)
      expect((await switchTo(2)).ok).toBe(true)
      const boss = await call('users:create', {
        username: 'boss',
        password: 'boss-pass-12',
        role: 'admin',
      })
      expect(boss.user).toMatchObject({ role: 'admin', member: true })
      const bossId = (boss.user as { id: string }).id
      // Boss is a member of company 2 only.
      expect(
        await backend.sql('SELECT company_id, role FROM company_users WHERE user_id = ?', [bossId])
      ).toEqual([{ company_id: 2, role: 'admin' }])
      // Root becomes inactive behind the app's back; its window keeps its session.
      await backend.exec('UPDATE users SET is_active = 0 WHERE id = ?', [rootId])
      // From company 1, where boss has no role: only the "only active admin of any company" rule can refuse.
      expect((await switchTo(1)).ok).toBe(true)
      expect(await call('users:update', { id: bossId, isActive: false })).toEqual({
        ok: false,
        code: 'USERS_LAST_ADMIN',
        message: 'cannot_remove_last_active_admin',
      })
      expect(await backend.sql('SELECT is_active FROM users WHERE id = ?', [bossId])).toEqual([
        { is_active: 1 },
      ])
    })
  })

  // ── Members ───────────────────────────────────────────────────────────────

  describe('members', () => {
    beforeEach(async () => {
      await createBeta()
      await switchTo(2)
    })

    it('users:create adds the user to the current company only', async () => {
      const res = await call('users:create', { ...SOLO, role: 'user' })
      expect(res.ok, JSON.stringify(res)).toBe(true)
      const soloId = (res.user as { id: string }).id
      expect(res.user).toMatchObject({ role: 'user', member: true })
      await login(backend, SOLO, SOLO_WINDOW)
      expect(await companies(SOLO_WINDOW)).toEqual([beta({ role: 'user', isCurrent: true })])
      expect(await call('region:get', {}, SOLO_WINDOW)).toEqual(regionAnswer(US))
      await switchTo(1)
      const listed = await call('users:list', {})
      const solo = (listed.users as Array<{ id: string; role: string; member: boolean }>).find(
        (u) => u.id === soloId
      )
      expect(solo).toMatchObject({ role: 'user', member: false })
      // Not a member of company 1: home users.role is 'user'.
      expect(await backend.sql('SELECT role FROM users WHERE id = ?', [soloId])).toEqual([
        { role: 'user' },
      ])
    })

    it('removes a member and signs them out', async () => {
      await call('users:update', { id: staffId, role: 'user' })
      await login(backend, STAFF, STAFF_WINDOW)
      await switchTo(2, STAFF_WINDOW)
      expect(await call('companies:removeMember', { userId: staffId })).toEqual({ ok: true })
      expect(await signedIn(STAFF_WINDOW)).toBe(false)
      await login(backend, STAFF, STAFF_WINDOW)
      expect(await companies(STAFF_WINDOW)).toEqual([home({ role: 'user' })])
      const audit = await backend.sql<{ entity: string; action: string; after_json: string }>(
        "SELECT entity, action, after_json FROM audit_log WHERE entity = 'users' AND entity_id = ? ORDER BY rowid DESC LIMIT 1",
        [staffId]
      )
      expect(audit[0]).toMatchObject({ entity: 'users', action: 'update' })
      expect(JSON.parse(audit[0]?.after_json as string)).toEqual({ companyId: 2, member: false })
    })

    it('refuses to remove the last admin, a non-member, or a user whose only company it is', async () => {
      expect(await call('companies:removeMember', { userId: rootId })).toEqual({
        ok: false,
        code: 'USERS_LAST_ADMIN',
        message: 'cannot_remove_last_active_admin',
      })
      expect(await call('companies:removeMember', { userId: staffId })).toEqual({
        ok: false,
        code: 'USERS_NOT_FOUND',
        message: `user_not_found: ${staffId}`,
      })
      const solo = await call('users:create', { ...SOLO, role: 'user' })
      const soloId = (solo.user as { id: string }).id
      expect(await call('companies:removeMember', { userId: soloId })).toEqual({
        ok: false,
        code: 'USERS_LAST_COMPANY',
        message: `user_last_company: ${soloId}`,
      })
      expect(
        await backend.sql('SELECT COUNT(*) AS n FROM company_users WHERE company_id = 2')
      ).toEqual([{ n: 2 }])
    })

    it('an admin cannot demote themself in the current company', async () => {
      expect(await call('users:update', { id: rootId, role: 'user' })).toMatchObject({
        ok: false,
        code: 'USERS_CANNOT_MODIFY_SELF',
      })
      expect(
        await backend.sql('SELECT role FROM company_users WHERE company_id = 2 AND user_id = ?', [
          rootId,
        ])
      ).toEqual([{ role: 'admin' }])
    })
  })

  // ── Install-wide setting ──────────────────────────────────────────────────

  describe('install-wide setting', () => {
    it('keeps auth.auto_login in the home file; only an admin of company 1 sets it', async () => {
      await createBeta()
      await switchTo(2)
      expect(await call('settings:set', { key: 'auth.auto_login', value: '0' })).toEqual({
        ok: true,
        changed: true,
      })
      expect(await backend.sql("SELECT value FROM settings WHERE key = 'auth.auto_login'")).toEqual(
        [{ value: '0' }]
      )
      const listed = await call('settings:get', {})
      expect(
        (listed.settings as Array<{ key: string; value: string | null }>).filter(
          (r) => r.key === 'auth.auto_login'
        )
      ).toEqual([{ key: 'auth.auto_login', value: '0', updatedAt: T0 }])

      // An admin of company 2 only may not change it.
      await call('users:update', { id: staffId, role: 'admin' })
      await login(backend, STAFF, STAFF_WINDOW)
      await switchTo(2, STAFF_WINDOW)
      expect(
        await call('settings:set', { key: 'auth.auto_login', value: '1' }, STAFF_WINDOW)
      ).toEqual({
        ok: false,
        reason: 'FORBIDDEN',
        message: 'Not allowed to change "auth.auto_login"',
      })
      expect(await backend.sql("SELECT value FROM settings WHERE key = 'auth.auto_login'")).toEqual(
        [{ value: '0' }]
      )
    })
  })

  // ── People named on records must belong to the company ────────────────────

  describe('records that name a user', () => {
    it('refuse a user who is not a member of the current company (CRM owner)', async () => {
      await createBeta()
      await switchTo(2)
      expect(await call('crm:saveLead', { contactName: 'Prospect', ownerUserId: staffId })).toEqual(
        { ok: false, code: 'CRM_INVALID_INPUT', message: `owner_not_found: ${staffId}` }
      )
      // Once staff is a member, the same call works.
      await call('users:update', { id: staffId, role: 'user' })
      const res = await call('crm:saveLead', { contactName: 'Prospect', ownerUserId: staffId })
      expect(res.ok, JSON.stringify(res)).toBe(true)
    })

    it('refuse linking an employee to a user who is not a member (HR link)', async () => {
      await createBeta()
      await switchTo(2)
      const created = await call('payroll:createEmployee', {
        name: 'Alice Smith',
        ptkpStatus: 'TK/0',
        baseSalary: '3000',
      })
      expect(created.ok, JSON.stringify(created)).toBe(true)
      const employeeId = (created.employee as { id: string }).id
      expect(await call('hr:setEmployeeUser', { employeeId, userId: staffId })).toEqual({
        ok: false,
        code: 'HR_NOT_FOUND',
        message: `user_not_found: ${staffId}`,
      })
      await call('users:update', { id: staffId, role: 'user' })
      const linked = await call('hr:setEmployeeUser', { employeeId, userId: staffId })
      expect(linked.ok, JSON.stringify(linked)).toBe(true)
    })
  })

  // ── Gate and validation ───────────────────────────────────────────────────

  describe('access and validation', () => {
    it('needs a session for every new channel', async () => {
      for (const channel of NEW_CHANNELS) {
        expect(gate(await call(channel, {}, GUEST_WINDOW)), channel).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
        })
      }
    })

    it('keeps create, rename and removeMember for admins', async () => {
      for (const channel of ['companies:create', 'companies:rename', 'companies:removeMember']) {
        expect(gate(await call(channel, {}, STAFF_WINDOW)), channel).toEqual({
          ok: false,
          code: 'FORBIDDEN',
        })
      }
      expect((await call('companies:list', {}, STAFF_WINDOW)).ok).toBe(true)
    })

    it('validates companies:create and writes nothing on a refusal', async () => {
      const bad: unknown[] = [
        {},
        { ...US },
        { name: '', ...US },
        { name: '    ', ...US },
        { name: 'x'.repeat(121), ...US },
        { name: 'Beta', ...US, fiscalYearStartMonth: 13 },
        { name: 'Beta', ...US, country: 'us' },
        { name: 'Beta', ...US, baseCurrency: 'US' },
        { name: 'Beta', ...US, extra: true },
      ]
      for (const payload of bad) {
        expect((await call('companies:create', payload)).code, JSON.stringify(payload)).toBe(
          'IPC_VALIDATION_FAILED'
        )
      }
      expect(await call('companies:create', { name: 'Beta', ...US, country: 'XX' })).toEqual({
        ok: false,
        code: 'UNKNOWN_COUNTRY',
        message: 'Unknown country: XX',
      })
      expect(await call('companies:create', { name: 'Beta', ...US, baseCurrency: 'ZZZ' })).toEqual({
        ok: false,
        code: 'UNKNOWN_CURRENCY',
        message: 'Unknown currency: ZZZ',
      })
      expect(
        await call('companies:create', { name: 'Beta', ...US, timezone: 'Mars/Olympus' })
      ).toEqual({ ok: false, code: 'INVALID_TIMEZONE', message: 'Unknown time zone: Mars/Olympus' })
      expect(await backend.sql('SELECT id FROM companies ORDER BY id')).toEqual([{ id: 1 }])
      expect(
        await backend.sql("SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'company'")
      ).toEqual([{ n: 0 }])
      // A name of exactly 120 characters is accepted.
      expect((await call('companies:create', { name: 'y'.repeat(120), ...US })).ok).toBe(true)
    })

    it('validates rename and removeMember', async () => {
      for (const payload of [
        {},
        { name: '' },
        { name: '   ' },
        { name: 'z'.repeat(121) },
        { name: 'A', x: 1 },
      ]) {
        expect((await call('companies:rename', payload)).code, JSON.stringify(payload)).toBe(
          'IPC_VALIDATION_FAILED'
        )
      }
      for (const payload of [{}, { userId: '' }, { userId: 5 }, { userId: 'a', x: 1 }]) {
        expect((await call('companies:removeMember', payload)).code, JSON.stringify(payload)).toBe(
          'IPC_VALIDATION_FAILED'
        )
      }
      expect((await call('companies:list', { x: 1 })).code).toBe('IPC_VALIDATION_FAILED')
      expect(await backend.sql('SELECT name FROM companies')).toEqual([{ name: 'Company 1' }])
    })
  })
})
