/**
 * B2 — user management (admin), inactive-login rejection, session
 * revocation, and the company profile.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { runWithActor } from '../src/main/auth/actor-context'
import {
  ARGON2_PRODUCTION,
  authenticate,
  createUser,
  validateSession,
} from '../src/main/auth/service'
import {
  _resetSessionRegistryForTests,
  bindSession,
  getSessionActor,
} from '../src/main/auth/session-registry'
import { getCompanyProfile } from '../src/main/company/service'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import {
  handleCompanyGet,
  handleCompanyUpdate,
  handleUsersCreate,
  handleUsersList,
  handleUsersResetPassword,
  handleUsersUpdate,
} from '../src/main/ipc/b2-handler'
import { validateIpcResponse } from '../src/shared/ipc'

const FAST = { ...ARGON2_PRODUCTION, memoryCost: 1024, timeCost: 2 }
const deps = { hashOptions: FAST }
let rootId = ''

beforeEach(async () => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  _resetSessionRegistryForTests()
  rootId = (await createUser({ username: 'root', password: 'root-pass-1', role: 'admin' }, FAST)).id
})

afterEach(() => {
  flushSync()
  resetAuditWriterForTests()
  closeDb()
})

const asRoot = <T>(fn: () => T): T =>
  runWithActor({ userId: rootId, username: 'root', role: 'admin' }, fn)

describe('users:*', () => {
  it('creates, lists (no hashes) and validates the password policy / username', async () => {
    const res = await asRoot(() =>
      handleUsersCreate(
        { username: 'kasir1', displayName: 'Kasir Satu', password: 'Rahasia#2026', role: 'user' },
        deps
      )
    )
    expect(res).toMatchObject({
      ok: true,
      user: { username: 'kasir1', displayName: 'Kasir Satu', isActive: true },
    })
    expect(validateIpcResponse('users:create', res).ok).toBe(true)
    const list = handleUsersList()
    expect(list.users.map((u) => u.username)).toEqual(['kasir1', 'root'])
    expect(JSON.stringify(list)).not.toMatch(/argon2|password/i)

    expect(
      await handleUsersCreate({ username: 'kasir1', password: 'Rahasia#2026', role: 'user' }, deps)
    ).toMatchObject({ ok: false, code: 'USERS_USERNAME_TAKEN' })
    expect(
      await handleUsersCreate({ username: 'kasir2', password: 'short', role: 'user' }, deps)
    ).toMatchObject({ ok: false, code: 'USERS_WEAK_PASSWORD', detail: 'too_short' })
    expect(
      await handleUsersCreate(
        { username: 'bad name', password: 'Rahasia#2026', role: 'user' },
        deps
      )
    ).toMatchObject({ ok: false, code: 'USERS_INVALID_USERNAME' })
    // The new user can log in.
    expect((await authenticate({ username: 'kasir1', password: 'Rahasia#2026' })).ok).toBe(true)
  })

  it('cannot deactivate / demote yourself or the last active admin', async () => {
    expect(asRoot(() => handleUsersUpdate({ id: rootId, isActive: false }))).toMatchObject({
      ok: false,
      code: 'USERS_CANNOT_MODIFY_SELF',
    })
    expect(asRoot(() => handleUsersUpdate({ id: rootId, role: 'user' }))).toMatchObject({
      ok: false,
      code: 'USERS_CANNOT_MODIFY_SELF',
    })
    // Another admin acting on root (the only active admin) → last-admin guard.
    const other = await asRoot(() =>
      handleUsersCreate({ username: 'boss', password: 'Rahasia#2026', role: 'user' }, deps)
    )
    if (!other.ok) throw new Error('create failed')
    const asOther = <T>(fn: () => T) =>
      runWithActor({ userId: other.user.id, username: 'boss', role: 'admin' }, fn)
    expect(asOther(() => handleUsersUpdate({ id: rootId, role: 'user' }))).toMatchObject({
      ok: false,
      code: 'USERS_LAST_ADMIN',
    })
    // Promote boss → now root may be demoted by boss.
    expect(asRoot(() => handleUsersUpdate({ id: other.user.id, role: 'admin' })).ok).toBe(true)
    expect(
      asOther(() => handleUsersUpdate({ id: rootId, role: 'user', displayName: 'Mantan' }))
    ).toMatchObject({
      ok: true,
      user: { role: 'user', displayName: 'Mantan' },
    })
  })

  it('deactivating revokes sessions (DB + registry) and login rejects inactive users', async () => {
    const created = await asRoot(() =>
      handleUsersCreate({ username: 'staff', password: 'Rahasia#2026', role: 'user' }, deps)
    )
    if (!created.ok) throw new Error('create failed')
    const login = await authenticate({ username: 'staff', password: 'Rahasia#2026' })
    if (!login.ok) throw new Error('login failed')
    bindSession(
      9,
      { userId: created.user.id, username: 'staff', role: 'user' },
      login.token,
      login.expiresAt
    )
    expect(getSessionActor(9)).not.toBeNull()

    expect(asRoot(() => handleUsersUpdate({ id: created.user.id, isActive: false })).ok).toBe(true)
    expect(getSessionActor(9)).toBeNull()
    expect(await validateSession(login.token)).toMatchObject({ ok: false, reason: 'revoked' })
    expect(await authenticate({ username: 'staff', password: 'Rahasia#2026' })).toMatchObject({
      ok: false,
      reason: 'invalid_credentials',
    })
    // Reactivate → login works again.
    asRoot(() => handleUsersUpdate({ id: created.user.id, isActive: true }))
    expect((await authenticate({ username: 'staff', password: 'Rahasia#2026' })).ok).toBe(true)
  })

  it('resetPassword: policy, new password works, old does not, sessions revoked', async () => {
    const created = await asRoot(() =>
      handleUsersCreate({ username: 'staff', password: 'Rahasia#2026', role: 'user' }, deps)
    )
    if (!created.ok) throw new Error('create failed')
    const login = await authenticate({ username: 'staff', password: 'Rahasia#2026' })
    if (!login.ok) throw new Error('login failed')
    expect(
      await asRoot(() =>
        handleUsersResetPassword({ id: created.user.id, newPassword: 'staff' }, deps)
      )
    ).toMatchObject({ ok: false, code: 'USERS_WEAK_PASSWORD' })
    expect(
      (
        await asRoot(() =>
          handleUsersResetPassword({ id: created.user.id, newPassword: 'BaruLagi#77' }, deps)
        )
      ).ok
    ).toBe(true)
    expect((await validateSession(login.token)).ok).toBe(false)
    expect((await authenticate({ username: 'staff', password: 'Rahasia#2026' })).ok).toBe(false)
    expect((await authenticate({ username: 'staff', password: 'BaruLagi#77' })).ok).toBe(true)
    const auditRows = getDb()
      .prepare("SELECT after_json FROM audit_log WHERE entity = 'users'")
      .all() as Array<{ after_json: string | null }>
    expect(auditRows.some((r) => /BaruLagi|argon2/.test(r.after_json ?? ''))).toBe(false)
  })
})

describe('company:*', () => {
  const LOGO = `data:image/png;base64,${'iVBORw0KGgo'.padEnd(100, 'A')}`

  it('get returns an empty profile by default; update validates and persists (audited)', () => {
    expect(handleCompanyGet().profile).toMatchObject({ name: '', npwp: '' })
    const res = asRoot(() =>
      handleCompanyUpdate({
        name: 'PT Codeworks Indonesia',
        address: 'Jl. Sudirman 1, Jakarta',
        phone: '+62 21 555',
        email: 'finance@codeworks.co.id',
        npwp: '01.234.567.8-901.000',
        logoDataUrl: LOGO,
      })
    )
    expect(res.ok).toBe(true)
    expect(validateIpcResponse('company:update', res).ok).toBe(true)
    expect(getCompanyProfile().name).toBe('PT Codeworks Indonesia')
    expect(getCompanyProfile().logoDataUrl).toBe(LOGO)
    const audit = getDb()
      .prepare("SELECT entity_id, actor_user_id FROM audit_log WHERE entity = 'settings'")
      .all()
    expect(audit).toEqual([{ entity_id: 'company.profile', actor_user_id: rootId }])
  })

  it('rejects a non-image / oversized logo, a bad NPWP and a bad email', () => {
    const base = { name: 'X', address: '', phone: '', email: '', npwp: '' }
    expect(
      handleCompanyUpdate({ ...base, logoDataUrl: 'data:image/svg+xml;base64,AAAA' })
    ).toMatchObject({
      ok: false,
      code: 'INVALID_INPUT',
    })
    expect(
      handleCompanyUpdate({ ...base, logoDataUrl: `data:image/png;base64,${'A'.repeat(430_000)}` })
    ).toMatchObject({ ok: false, code: 'INVALID_INPUT' })
    expect(handleCompanyUpdate({ ...base, npwp: '12345' })).toMatchObject({ ok: false })
    expect(handleCompanyUpdate({ ...base, email: 'not-an-email' })).toMatchObject({ ok: false })
    expect(getCompanyProfile().name).toBe('')
  })
})
