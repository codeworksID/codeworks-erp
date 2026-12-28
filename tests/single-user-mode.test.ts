/**
 * Single-user mode (auth:getMode / auth:autoLogin):
 *   - exactly one active admin + preference on → auto sign-in, audited,
 *   - a second active account, a non-admin sole account, or the
 *     `auth.auto_login` = '0' preference → no auto sign-in,
 *   - deactivating the second account switches it back on,
 *   - a refused auto sign-in creates no session,
 *   - the preference key is admin-only and validated.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushSync } from '../src/main/audit/writer'
import { _resetPeppersForTests } from '../src/main/auth/pepper'
import {
  ARGON2_PRODUCTION,
  AUTO_LOGIN_SETTING,
  autoLogin,
  createUser,
  getAuthMode,
  type HashOptions,
  validateSession,
} from '../src/main/auth/service'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { handleAuthAutoLogin, handleAuthGetMode } from '../src/main/ipc/auth-handler'
import { checkSettingWrite } from '../src/main/settings/allowlist'
import { setSetting } from '../src/main/settings/service'
import { validateIpcResponse } from '../src/shared/ipc'

const FAST: HashOptions = { ...ARGON2_PRODUCTION, memoryCost: 1024, timeCost: 2 }

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  _resetPeppersForTests()
})

afterEach(() => {
  try {
    flushSync()
  } catch {
    // ignore
  }
  _resetPeppersForTests()
  closeDb()
})

describe('single-user mode', () => {
  it('no users yet → nothing to sign in as', async () => {
    expect(getAuthMode()).toEqual({ singleUser: false, autoLoginEnabled: true, autoLogin: false })
    expect(await autoLogin()).toEqual({ ok: false })
  })

  it('one active admin → auto sign-in issues a real session and is audited', async () => {
    const admin = await createUser({ username: 'owner', password: 'x', role: 'admin' }, FAST)
    expect(getAuthMode()).toEqual({ singleUser: true, autoLoginEnabled: true, autoLogin: true })

    const res = await handleAuthAutoLogin()
    expect(validateIpcResponse('auth:autoLogin', res).ok).toBe(true)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.user).toEqual({ id: admin.id, username: 'owner', role: 'admin' })
    expect((await validateSession(res.token)).ok).toBe(true)

    flushSync()
    const row = getDb()
      .prepare("SELECT after_json FROM audit_log WHERE entity = 'auth' AND action = 'login'")
      .get() as { after_json: string }
    expect(JSON.parse(row.after_json)).toMatchObject({ success: true, method: 'auto' })
  })

  it('a second active account turns it off; deactivating it turns it back on', async () => {
    await createUser({ username: 'owner', password: 'x', role: 'admin' }, FAST)
    const staff = await createUser({ username: 'kasir', password: 'x', role: 'user' }, FAST)
    expect(getAuthMode()).toMatchObject({ singleUser: false, autoLogin: false })
    expect(await handleAuthAutoLogin()).toEqual({ ok: false, reason: 'unavailable' })

    getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(staff.id)
    expect(getAuthMode()).toMatchObject({ singleUser: true, autoLogin: true })
  })

  it('a sole non-admin account never signs in automatically', async () => {
    const admin = await createUser({ username: 'owner', password: 'x', role: 'admin' }, FAST)
    await createUser({ username: 'kasir', password: 'x', role: 'user' }, FAST)
    getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(admin.id)
    expect(getAuthMode()).toEqual({ singleUser: true, autoLoginEnabled: true, autoLogin: false })
    expect(await autoLogin()).toEqual({ ok: false })
  })

  it("the admin preference '0' turns it off", async () => {
    await createUser({ username: 'owner', password: 'x', role: 'admin' }, FAST)
    setSetting({ key: AUTO_LOGIN_SETTING, value: '0' })
    expect(handleAuthGetMode()).toEqual({
      ok: true,
      singleUser: true,
      autoLoginEnabled: false,
      autoLogin: false,
    })
    expect(await autoLogin()).toEqual({ ok: false })
    setSetting({ key: AUTO_LOGIN_SETTING, value: '1' })
    expect(getAuthMode().autoLogin).toBe(true)
  })

  it('a refused auto sign-in creates no session', async () => {
    await createUser({ username: 'owner', password: 'x', role: 'user' }, FAST)
    const res = await handleAuthAutoLogin()
    expect(res).toEqual({ ok: false, reason: 'unavailable' })
    const n = (getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n
    expect(n).toBe(0)
  })

  it('the preference key is admin-only and only accepts 0/1', () => {
    expect(checkSettingWrite(AUTO_LOGIN_SETTING, '0', 'admin')).toEqual({ ok: true })
    expect(checkSettingWrite(AUTO_LOGIN_SETTING, '0', 'user')).toMatchObject({
      ok: false,
      reason: 'FORBIDDEN',
    })
    expect(checkSettingWrite(AUTO_LOGIN_SETTING, 'yes', 'admin')).toMatchObject({
      ok: false,
      reason: 'INVALID_VALUE',
    })
  })
})
