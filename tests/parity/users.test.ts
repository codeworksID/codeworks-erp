/**
 * Parity — user management (users:list / create / update / resetPassword).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Covered:
 *   - list: shape, order, last sign-in, soft-deleted users hidden;
 *   - create: username and password rules, display-name clean-up,
 *     duplicate names;
 *   - update: an admin cannot demote or deactivate themself; changing a
 *     role or deactivating signs that user out everywhere; a display-name
 *     change does not;
 *   - resetPassword: old password stops working, the target is signed
 *     out, resetting your own keeps you signed in;
 *   - the actor is taken from the session, never from the payload;
 *   - every change is audited without secrets;
 *   - plan multi-company: every listed user carries `member` (a member of
 *     the current company); the audit JSON keeps its eight keys.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BACKENDS, type Backend, login, ROOT, STAFF, T0 } from './harness'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const ADMIN_WINDOW = 1
const STAFF_WINDOW = 2

interface ManagedUser {
  id: string
  username: string
  displayName: string | null
  role: 'admin' | 'user'
  isActive: boolean
  createdAt: number
  updatedAt: number
  lastLoginAt: number | null
  member: boolean
}

const USER_KEYS = [
  'createdAt',
  'displayName',
  'id',
  'isActive',
  'lastLoginAt',
  'member',
  'role',
  'updatedAt',
  'username',
]

async function createUser(backend: Backend, payload: Record<string, unknown>) {
  return backend.invoke('users:create', payload, ADMIN_WINDOW)
}

async function isSignedIn(backend: Backend, sender: number): Promise<boolean> {
  return (await backend.invoke('users:list', {}, sender)).code !== 'UNAUTHENTICATED'
}

describe.each(BACKENDS)('user management ($name backend)', (backend) => {
  let rootId = ''
  let staffId = ''

  beforeEach(async () => {
    await backend.start()
    rootId = (await backend.seedUser(ROOT)).id
    staffId = (await backend.seedUser(STAFF)).id
    await backend.setNow(T0)
    await login(backend, ROOT, ADMIN_WINDOW)
  })

  afterEach(async () => {
    await backend.stop()
  })

  describe('users:list', () => {
    it('lists users by username with the last sign-in time', async () => {
      const res = await backend.invoke('users:list', {}, ADMIN_WINDOW)
      expect(res.ok).toBe(true)
      const users = res.users as ManagedUser[]
      expect(users.map((u) => u.username)).toEqual(['root', 'staff'])
      for (const user of users) expect(Object.keys(user).sort()).toEqual(USER_KEYS)
      expect(users[0]).toMatchObject({
        id: rootId,
        displayName: null,
        role: 'admin',
        isActive: true,
        lastLoginAt: T0,
      })
      expect(users[1]).toMatchObject({
        id: staffId,
        displayName: null,
        role: 'user',
        isActive: true,
        lastLoginAt: null,
      })
      expect(Number.isInteger(users[0]?.createdAt)).toBe(true)
      expect(Number.isInteger(users[0]?.updatedAt)).toBe(true)
    })

    it('hides soft-deleted users and shows inactive ones', async () => {
      await backend.exec('UPDATE users SET deleted_at = ? WHERE id = ?', [T0, staffId])
      const sleepy = await backend.seedUser({
        username: 'sleepy',
        password: 'sleepy-pass-1',
        role: 'user',
      })
      await backend.exec('UPDATE users SET is_active = 0 WHERE id = ?', [sleepy.id])
      const res = await backend.invoke('users:list', {}, ADMIN_WINDOW)
      const users = res.users as ManagedUser[]
      expect(users.map((u) => [u.username, u.isActive])).toEqual([
        ['root', true],
        ['sleepy', false],
      ])
    })
  })

  describe('users:create', () => {
    it('creates a user who can then sign in', async () => {
      await backend.setNow(T0 + 100)
      const res = await createUser(backend, {
        username: '  kasir.01  ',
        displayName: '  Sri "Ayu" é/ü  ',
        password: 'Kasir-pass-1',
        role: 'user',
      })
      expect(res.ok).toBe(true)
      const user = res.user as ManagedUser
      expect(Object.keys(user).sort()).toEqual(USER_KEYS)
      expect(user).toMatchObject({
        username: 'kasir.01',
        displayName: 'Sri "Ayu" é/ü',
        role: 'user',
        isActive: true,
        createdAt: T0 + 100,
        updatedAt: T0 + 100,
        lastLoginAt: null,
      })
      expect(user.id).toMatch(/^[A-Za-z0-9_-]{21}$/)

      const signIn = await backend.invoke(
        'auth:login',
        { username: 'kasir.01', password: 'Kasir-pass-1' },
        STAFF_WINDOW
      )
      expect(signIn.ok).toBe(true)
    })

    it('turns an empty or blank display name into null', async () => {
      const blank = await createUser(backend, {
        username: 'blank',
        displayName: '   ',
        password: 'Blank-pass-1',
        role: 'user',
      })
      expect((blank.user as ManagedUser).displayName).toBeNull()
      const missing = await createUser(backend, {
        username: 'missing',
        password: 'Missing-pass-1',
        role: 'admin',
      })
      expect(missing.user as ManagedUser).toMatchObject({ displayName: null, role: 'admin' })
      const explicitNull = await createUser(backend, {
        username: 'nullname',
        displayName: null,
        password: 'Nullname-pass-1',
        role: 'user',
      })
      expect((explicitNull.user as ManagedUser).displayName).toBeNull()
    })

    it('rejects a username with characters outside letters, digits, dot, underscore, dash', async () => {
      const res = await createUser(backend, {
        username: 'bad name',
        password: 'Good-pass-12',
        role: 'user',
      })
      expect(res).toEqual({
        ok: false,
        code: 'USERS_INVALID_USERNAME',
        message: 'invalid_username: bad name',
      })
    })

    it('rejects a weak password with the reason in `detail`', async () => {
      const cases: Array<[string, string, string]> = [
        ['shorty', 'short', 'too_short'],
        ['samename', 'SAMEname', 'same_as_username'],
        ['simple', 'aaaaaaaa', 'too_simple'],
      ]
      for (const [username, password, detail] of cases) {
        const res = await createUser(backend, { username, password, role: 'user' })
        expect(res, password).toEqual({
          ok: false,
          code: 'USERS_WEAK_PASSWORD',
          message: 'weak_password',
          detail,
        })
      }
    })

    it('rejects a username that is taken, including by a soft-deleted user', async () => {
      const taken = await createUser(backend, {
        username: 'staff',
        password: 'Good-pass-12',
        role: 'user',
      })
      expect(taken).toEqual({
        ok: false,
        code: 'USERS_USERNAME_TAKEN',
        message: 'username_taken: staff',
      })
      await backend.exec('UPDATE users SET deleted_at = ? WHERE id = ?', [T0, staffId])
      const stillTaken = await createUser(backend, {
        username: 'staff',
        password: 'Good-pass-12',
        role: 'user',
      })
      expect(stillTaken.code).toBe('USERS_USERNAME_TAKEN')
      const users = await backend.sql<{ n: number }>('SELECT COUNT(*) AS n FROM users')
      expect(users[0]?.n).toBe(2)
    })

    it('an admin creates, updates, lists and resets users', async () => {
      const create = await createUser(backend, {
        username: 'third',
        password: 'Third-pass-1',
        role: 'user',
      })
      expect(create.ok).toBe(true)
      const update = await backend.invoke(
        'users:update',
        { id: staffId, displayName: 'X' },
        ADMIN_WINDOW
      )
      expect(update.ok).toBe(true)
      expect((await backend.invoke('users:list', {}, ADMIN_WINDOW)).ok).toBe(true)
      const reset = await backend.invoke(
        'users:resetPassword',
        { id: staffId, newPassword: 'Fresh-pass-12' },
        ADMIN_WINDOW
      )
      expect(reset.ok).toBe(true)
    })
  })

  describe('users:update', () => {
    it('changes the display name without signing the user out', async () => {
      await login(backend, STAFF, STAFF_WINDOW)
      await backend.setNow(T0 + 50)
      const res = await backend.invoke(
        'users:update',
        { id: staffId, displayName: '  Staf Gudang  ' },
        ADMIN_WINDOW
      )
      expect(res.ok).toBe(true)
      expect(res.user as ManagedUser).toMatchObject({
        id: staffId,
        displayName: 'Staf Gudang',
        role: 'user',
        isActive: true,
        updatedAt: T0 + 50,
      })
      expect(await isSignedIn(backend, STAFF_WINDOW)).toBe(true)

      const cleared = await backend.invoke(
        'users:update',
        { id: staffId, displayName: null },
        ADMIN_WINDOW
      )
      expect((cleared.user as ManagedUser).displayName).toBeNull()
    })

    it('leaves the display name alone when it is not in the payload', async () => {
      await backend.invoke('users:update', { id: staffId, displayName: 'Keep me' }, ADMIN_WINDOW)
      const res = await backend.invoke('users:update', { id: staffId, role: 'user' }, ADMIN_WINDOW)
      expect((res.user as ManagedUser).displayName).toBe('Keep me')
    })

    it('a role change signs the user out everywhere and revokes their sessions', async () => {
      const staff = await login(backend, STAFF, STAFF_WINDOW)
      const res = await backend.invoke('users:update', { id: staffId, role: 'admin' }, ADMIN_WINDOW)
      expect((res.user as ManagedUser).role).toBe('admin')
      expect(await isSignedIn(backend, STAFF_WINDOW)).toBe(false)
      expect(
        await backend.invoke('auth:validateSession', { token: staff.token }, STAFF_WINDOW)
      ).toEqual({ ok: false })
      // Signing in again picks up the new role.
      await login(backend, STAFF, STAFF_WINDOW)
      expect((await backend.invoke('users:list', {}, STAFF_WINDOW)).ok).toBe(true)
    })

    it('deactivating signs the user out and blocks sign-in until reactivated', async () => {
      const staff = await login(backend, STAFF, STAFF_WINDOW)
      const off = await backend.invoke(
        'users:update',
        { id: staffId, isActive: false },
        ADMIN_WINDOW
      )
      expect((off.user as ManagedUser).isActive).toBe(false)
      expect(await isSignedIn(backend, STAFF_WINDOW)).toBe(false)
      expect(
        await backend.invoke('auth:validateSession', { token: staff.token }, STAFF_WINDOW)
      ).toEqual({ ok: false })
      expect(
        await backend.invoke(
          'auth:login',
          { username: STAFF.username, password: STAFF.password },
          STAFF_WINDOW
        )
      ).toEqual({ ok: false, reason: 'invalid_credentials' })

      await backend.invoke('users:update', { id: staffId, isActive: true }, ADMIN_WINDOW)
      await backend.exec('DELETE FROM login_attempts')
      await login(backend, STAFF, STAFF_WINDOW)
    })

    it('an admin cannot demote or deactivate themself', async () => {
      const expected = {
        ok: false,
        code: 'USERS_CANNOT_MODIFY_SELF',
        message: 'cannot_demote_or_deactivate_self',
      }
      expect(
        await backend.invoke('users:update', { id: rootId, role: 'user' }, ADMIN_WINDOW)
      ).toEqual(expected)
      expect(
        await backend.invoke('users:update', { id: rootId, isActive: false }, ADMIN_WINDOW)
      ).toEqual(expected)
      const row = await backend.sql<{ role: string; is_active: number }>(
        'SELECT role, is_active FROM users WHERE id = ?',
        [rootId]
      )
      expect(row).toEqual([{ role: 'admin', is_active: 1 }])
      expect(await isSignedIn(backend, ADMIN_WINDOW)).toBe(true)
    })

    it('refuses to remove the last active admin', async () => {
      // `boss` is the only real admin left once `root` is demoted behind the
      // app's back; root's window still holds its admin session.
      const boss = await backend.seedUser({
        username: 'boss',
        password: 'boss-pass-12',
        role: 'admin',
      })
      await backend.exec("UPDATE users SET role = 'user' WHERE id = ?", [rootId])
      const expected = {
        ok: false,
        code: 'USERS_LAST_ADMIN',
        message: 'cannot_remove_last_active_admin',
      }
      expect(
        await backend.invoke('users:update', { id: boss.id, isActive: false }, ADMIN_WINDOW)
      ).toEqual(expected)
      expect(
        await backend.invoke('users:update', { id: boss.id, role: 'user' }, ADMIN_WINDOW)
      ).toEqual(expected)
      const row = await backend.sql<{ role: string; is_active: number }>(
        'SELECT role, is_active FROM users WHERE id = ?',
        [boss.id]
      )
      expect(row).toEqual([{ role: 'admin', is_active: 1 }])
    })

    it('an admin may still rename themself', async () => {
      const res = await backend.invoke(
        'users:update',
        { id: rootId, displayName: 'Pemilik' },
        ADMIN_WINDOW
      )
      expect(res.user as ManagedUser).toMatchObject({ displayName: 'Pemilik', role: 'admin' })
      expect(await isSignedIn(backend, ADMIN_WINDOW)).toBe(true)
    })

    it('ignores an actor id smuggled into the payload', async () => {
      const res = await backend.invoke(
        'users:update',
        { id: rootId, role: 'user', actorUserId: staffId, userId: staffId },
        ADMIN_WINDOW
      )
      expect(res.code).toBe('USERS_CANNOT_MODIFY_SELF')
    })

    it('answers USERS_NOT_FOUND for an unknown or soft-deleted id', async () => {
      expect(
        await backend.invoke('users:update', { id: 'no-such-id', isActive: false }, ADMIN_WINDOW)
      ).toEqual({ ok: false, code: 'USERS_NOT_FOUND', message: 'user_not_found: no-such-id' })
      await backend.exec('UPDATE users SET deleted_at = ? WHERE id = ?', [T0, staffId])
      const res = await backend.invoke(
        'users:update',
        { id: staffId, displayName: 'Ghost' },
        ADMIN_WINDOW
      )
      expect(res.code).toBe('USERS_NOT_FOUND')
    })
  })

  describe('users:resetPassword', () => {
    it('replaces the password and signs the target out', async () => {
      const staff = await login(backend, STAFF, STAFF_WINDOW)
      const res = await backend.invoke(
        'users:resetPassword',
        { id: staffId, newPassword: 'Fresh-pass-12' },
        ADMIN_WINDOW
      )
      expect(res.ok).toBe(true)
      expect(Object.keys(res.user as ManagedUser).sort()).toEqual(USER_KEYS)
      expect(await isSignedIn(backend, STAFF_WINDOW)).toBe(false)
      expect(
        await backend.invoke('auth:validateSession', { token: staff.token }, STAFF_WINDOW)
      ).toEqual({ ok: false })

      expect(
        await backend.invoke(
          'auth:login',
          { username: STAFF.username, password: STAFF.password },
          STAFF_WINDOW
        )
      ).toEqual({ ok: false, reason: 'invalid_credentials' })
      const fresh = await backend.invoke(
        'auth:login',
        { username: STAFF.username, password: 'Fresh-pass-12' },
        STAFF_WINDOW
      )
      expect(fresh.ok).toBe(true)
    })

    it('keeps the admin signed in when they reset their own password', async () => {
      const res = await backend.invoke(
        'users:resetPassword',
        { id: rootId, newPassword: 'Root-fresh-12' },
        ADMIN_WINDOW
      )
      expect(res.ok).toBe(true)
      expect(await isSignedIn(backend, ADMIN_WINDOW)).toBe(true)
    })

    it('applies the password rules and reports an unknown id', async () => {
      expect(
        await backend.invoke(
          'users:resetPassword',
          { id: staffId, newPassword: 'short' },
          ADMIN_WINDOW
        )
      ).toEqual({
        ok: false,
        code: 'USERS_WEAK_PASSWORD',
        message: 'weak_password',
        detail: 'too_short',
      })
      expect(
        await backend.invoke(
          'users:resetPassword',
          { id: staffId, newPassword: 'STAFF' },
          ADMIN_WINDOW
        )
      ).toMatchObject({ code: 'USERS_WEAK_PASSWORD', detail: 'too_short' })
      expect(
        await backend.invoke(
          'users:resetPassword',
          { id: 'no-such-id', newPassword: 'Fresh-pass-12' },
          ADMIN_WINDOW
        )
      ).toEqual({ ok: false, code: 'USERS_NOT_FOUND', message: 'user_not_found: no-such-id' })
      // The old password still works: nothing was changed.
      await login(backend, STAFF, STAFF_WINDOW)
    })
  })

  describe('audit trail', () => {
    it('records create, update and password reset with the session admin as the actor, and no secrets', async () => {
      await backend.exec('DELETE FROM login_attempts')
      const created = await createUser(backend, {
        username: 'kasir',
        displayName: 'Kasir "Satu"',
        password: 'Kasir-pass-1',
        role: 'user',
      })
      const user = created.user as ManagedUser
      await backend.setNow(T0 + 30)
      const updated = await backend.invoke(
        'users:update',
        { id: user.id, role: 'admin' },
        ADMIN_WINDOW
      )
      const after = updated.user as ManagedUser
      await backend.invoke(
        'users:resetPassword',
        { id: user.id, newPassword: 'Kasir-fresh-12' },
        ADMIN_WINDOW
      )

      const rows = await backend.sql<{
        actor_user_id: string | null
        entity_id: string
        action: string
        before_json: string | null
        after_json: string | null
      }>(
        "SELECT actor_user_id, entity_id, action, before_json, after_json FROM audit_log WHERE entity = 'users' ORDER BY rowid ASC"
      )
      const asJson = (u: ManagedUser) =>
        JSON.stringify({
          id: u.id,
          username: u.username,
          displayName: u.displayName,
          role: u.role,
          isActive: u.isActive,
          createdAt: u.createdAt,
          updatedAt: u.updatedAt,
          lastLoginAt: u.lastLoginAt,
        })
      expect(rows).toEqual([
        {
          actor_user_id: rootId,
          entity_id: user.id,
          action: 'create',
          before_json: null,
          after_json: asJson(user),
        },
        {
          actor_user_id: rootId,
          entity_id: user.id,
          action: 'update',
          before_json: asJson(user),
          after_json: asJson(after),
        },
        {
          actor_user_id: rootId,
          entity_id: user.id,
          action: 'update',
          before_json: null,
          after_json: '{"credentialReset":true,"username":"kasir"}',
        },
      ])
      const text = JSON.stringify(await backend.sql('SELECT * FROM audit_log'))
      expect(text).not.toContain('Kasir-pass-1')
      expect(text).not.toContain('Kasir-fresh-12')
      expect(text).not.toContain('argon2')
    })

    it('writes nothing when a change is refused', async () => {
      const before = await backend.sql<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log')
      await backend.invoke('users:update', { id: rootId, role: 'user' }, ADMIN_WINDOW)
      await createUser(backend, { username: 'staff', password: 'Good-pass-12', role: 'user' })
      await createUser(backend, { username: 'weak', password: 'short', role: 'user' })
      const after = await backend.sql<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log')
      expect(after[0]?.n).toBe(before[0]?.n)
    })
  })
})
