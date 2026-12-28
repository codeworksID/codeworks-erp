/**
 * Parity — the gate in front of every channel.
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Covered (security requirements of the foundation plan; the ported list
 * below was extended plan by plan until tauri-port-remaining ported the rest):
 *   - Access: every non-public channel answers UNAUTHENTICATED without a
 *     session; every admin channel answers FORBIDDEN to a regular user;
 *     every other signed-in channel lets a regular user past the gate;
 *   - a call from a foreign page or an iframe is FORBIDDEN, public
 *     channels included;
 *   - Ownership: a session belongs to the window that signed in; another
 *     window cannot use it; logout, lock, reload and expiry end it;
 *   - Validation: a bad or oversized payload answers
 *     IPC_VALIDATION_FAILED and nothing is written;
 *   - the gate runs before validation (no schema probing when signed out);
 *   - Rust only: every registry channel is ported (plan
 *     tauri-port-remaining: none answers IPC_HANDLER_NOT_IMPLEMENTED), an
 *     unknown name answers IPC_UNKNOWN_CHANNEL.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BACKENDS,
  type Backend,
  type Envelope,
  login,
  ROOT,
  rustBackend,
  STAFF,
  T0,
} from './harness'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const { ipcChannels } = await import('../../src/shared/ipc')
const { policyFor } = await import('../../src/main/auth/ipc-policy')

const ALL_CHANNELS = Object.keys(ipcChannels).sort()
const PUBLIC_CHANNELS = ALL_CHANNELS.filter((c) => policyFor(c) === 'public')
const ADMIN_CHANNELS = ALL_CHANNELS.filter((c) => policyFor(c) === 'admin')
const AUTHENTICATED_CHANNELS = ALL_CHANNELS.filter((c) => policyFor(c) === 'authenticated')

const ADMIN_WINDOW = 1
const STAFF_WINDOW = 2
const OTHER_WINDOW = 3

/** True when the gate lets `sender` through as a signed-in user. */
async function isSignedIn(backend: Backend, sender: number): Promise<boolean> {
  const res = await backend.invoke('users:list', {}, sender)
  return res.code !== 'UNAUTHENTICATED'
}

describe.each(BACKENDS)('channel gate ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
    await backend.seedUser(ROOT)
    await backend.seedUser(STAFF)
  })

  afterEach(async () => {
    await backend.stop()
  })

  describe('access', () => {
    it('answers UNAUTHENTICATED on every non-public channel without a session', async () => {
      const nonPublic = ALL_CHANNELS.filter((c) => !PUBLIC_CHANNELS.includes(c))
      expect(nonPublic.length).toBe(405)
      for (const channel of nonPublic) {
        const res = await backend.invoke(channel, {}, OTHER_WINDOW)
        expect(res, channel).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
          reason: 'UNAUTHENTICATED',
          message: `Sign in required for "${channel}"`,
        })
      }
    })

    it('lets a public channel through without a session', async () => {
      const health = await backend.invoke('app:healthcheck', { requestId: 'r1' }, OTHER_WINDOW)
      expect(health).toMatchObject({ ok: true, runtime: 'main' })
      expect(typeof health.appVersion).toBe('string')
      expect(await backend.invoke('auth:needsSetup', {}, OTHER_WINDOW)).toEqual({
        ok: true,
        needsSetup: false,
      })
    })

    it('answers FORBIDDEN to a regular user on every admin channel', async () => {
      await login(backend, STAFF, STAFF_WINDOW)
      expect(ADMIN_CHANNELS.length).toBeGreaterThan(40)
      for (const channel of ADMIN_CHANNELS) {
        const res = await backend.invoke(channel, {}, STAFF_WINDOW)
        expect(res, channel).toEqual({
          ok: false,
          code: 'FORBIDDEN',
          reason: 'FORBIDDEN',
          message: `Administrator role required for "${channel}"`,
        })
      }
    })

    it('lets an admin through on an admin channel', async () => {
      await login(backend, ROOT, ADMIN_WINDOW)
      const res = await backend.invoke('users:list', {}, ADMIN_WINDOW)
      expect(res.ok).toBe(true)
    })

    it('lets a regular user past the gate on every non-admin channel', async () => {
      await login(backend, STAFF, STAFF_WINDOW)
      expect(AUTHENTICATED_CHANNELS.length).toBe(321)
      for (const channel of AUTHENTICATED_CHANNELS) {
        // A handler may throw on an empty payload (TypeScript); only the gate matters here.
        const res = await backend.invoke(channel, {}, STAFF_WINDOW).catch(() => ({}) as Envelope)
        expect(['UNAUTHENTICATED', 'FORBIDDEN'], channel).not.toContain(res.code)
      }
    })

    it('checks the role on an admin write', async () => {
      await login(backend, STAFF, STAFF_WINDOW)
      const res = await backend.invoke('users:create', {}, STAFF_WINDOW)
      expect(res.code).toBe('FORBIDDEN')
    })
  })

  describe('caller identity', () => {
    it('refuses a foreign page, even for a public channel and even with a live session', async () => {
      await login(backend, ROOT, ADMIN_WINDOW)
      const foreign = { id: ADMIN_WINDOW, trusted: false }
      expect(await backend.invoke('users:list', {}, foreign)).toEqual({
        ok: false,
        code: 'FORBIDDEN',
        reason: 'FORBIDDEN',
        message: 'Untrusted IPC sender for "users:list"',
      })
      const publicCall = await backend.invoke(
        'auth:login',
        { username: ROOT.username, password: ROOT.password },
        foreign
      )
      expect(publicCall).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    })

    it('refuses an iframe inside the app page', async () => {
      await login(backend, ROOT, ADMIN_WINDOW)
      const frame = { id: ADMIN_WINDOW, subframe: true }
      expect(await backend.invoke('users:list', {}, frame)).toEqual({
        ok: false,
        code: 'FORBIDDEN',
        reason: 'FORBIDDEN',
        message: 'IPC from a sub-frame is not allowed for "users:list"',
      })
    })
  })

  describe('session ownership', () => {
    it('binds the session to the window that signed in; another window stays signed out', async () => {
      await login(backend, STAFF, STAFF_WINDOW)
      expect(await isSignedIn(backend, STAFF_WINDOW)).toBe(true)
      expect(await isSignedIn(backend, OTHER_WINDOW)).toBe(false)
    })

    it('does not let one user act with another user’s role', async () => {
      await login(backend, ROOT, ADMIN_WINDOW)
      await login(backend, STAFF, STAFF_WINDOW)
      expect((await backend.invoke('users:list', {}, ADMIN_WINDOW)).ok).toBe(true)
      expect((await backend.invoke('users:list', {}, STAFF_WINDOW)).code).toBe('FORBIDDEN')
    })

    it('ends on logout, and the revoked token cannot bind again', async () => {
      const { token } = await login(backend, STAFF, STAFF_WINDOW)
      expect(await backend.invoke('auth:logout', { token }, STAFF_WINDOW)).toEqual({ ok: true })
      expect(await isSignedIn(backend, STAFF_WINDOW)).toBe(false)
      expect(await backend.invoke('auth:validateSession', { token }, STAFF_WINDOW)).toEqual({
        ok: false,
      })
      expect(await isSignedIn(backend, STAFF_WINDOW)).toBe(false)
    })

    it('ends on lock, with or without the token', async () => {
      const first = await login(backend, STAFF, STAFF_WINDOW)
      expect(await backend.invoke('auth:lock', { token: first.token }, STAFF_WINDOW)).toEqual({
        ok: true,
      })
      expect(await isSignedIn(backend, STAFF_WINDOW)).toBe(false)
      expect(
        await backend.invoke('auth:validateSession', { token: first.token }, STAFF_WINDOW)
      ).toEqual({ ok: false })

      const second = await login(backend, STAFF, STAFF_WINDOW)
      expect(await backend.invoke('auth:lock', {}, STAFF_WINDOW)).toEqual({ ok: true })
      expect(await isSignedIn(backend, STAFF_WINDOW)).toBe(false)
      // Locking without the token unbinds the window but does not revoke it.
      const rebind = await backend.invoke(
        'auth:validateSession',
        { token: second.token },
        STAFF_WINDOW
      )
      expect(rebind.ok).toBe(true)
    })

    it('keeps the new session when the pre-lock token is revoked after unlocking', async () => {
      const before = await login(backend, STAFF, STAFF_WINDOW)
      await backend.invoke('auth:lock', { token: before.token }, STAFF_WINDOW)
      const after = await login(backend, STAFF, STAFF_WINDOW)
      await backend.invoke('auth:logout', { token: before.token }, STAFF_WINDOW)
      expect(await isSignedIn(backend, STAFF_WINDOW)).toBe(true)
      await backend.invoke('auth:logout', { token: after.token }, STAFF_WINDOW)
      expect(await isSignedIn(backend, STAFF_WINDOW)).toBe(false)
    })

    it('logging out in one window signs out every window holding that token', async () => {
      const { token } = await login(backend, STAFF, STAFF_WINDOW)
      await backend.invoke('auth:validateSession', { token }, OTHER_WINDOW)
      expect(await isSignedIn(backend, OTHER_WINDOW)).toBe(true)
      await backend.invoke('auth:logout', { token }, STAFF_WINDOW)
      expect(await isSignedIn(backend, STAFF_WINDOW)).toBe(false)
      expect(await isSignedIn(backend, OTHER_WINDOW)).toBe(false)
    })

    it('is restored after a reload by validateSession, for a valid token only', async () => {
      const { token, userId } = await login(backend, STAFF, STAFF_WINDOW)
      await backend.resetSessions()
      expect(await isSignedIn(backend, STAFF_WINDOW)).toBe(false)
      const bad = await backend.invoke('auth:validateSession', { token: 'f'.repeat(64) }, 2)
      expect(bad).toEqual({ ok: false })
      expect(await isSignedIn(backend, STAFF_WINDOW)).toBe(false)
      const good = await backend.invoke('auth:validateSession', { token }, STAFF_WINDOW)
      expect(good).toMatchObject({
        ok: true,
        user: { id: userId, username: 'staff', role: 'user' },
      })
      expect(await isSignedIn(backend, STAFF_WINDOW)).toBe(true)
    })

    it('a failed validateSession unbinds the window it was sent from', async () => {
      await login(backend, STAFF, STAFF_WINDOW)
      await backend.invoke('auth:validateSession', { token: 'not-a-real-token' }, STAFF_WINDOW)
      expect(await isSignedIn(backend, STAFF_WINDOW)).toBe(false)
    })

    it('expires 12 hours after sign-in', async () => {
      await backend.setNow(T0)
      const { token, expiresAt } = await login(backend, STAFF, STAFF_WINDOW)
      expect(expiresAt).toBe(T0 + 43_200)

      await backend.setNow(T0 + 43_199)
      expect(await isSignedIn(backend, STAFF_WINDOW)).toBe(true)

      await backend.setNow(T0 + 43_200)
      expect(await isSignedIn(backend, STAFF_WINDOW)).toBe(false)
      expect(await backend.invoke('auth:validateSession', { token }, STAFF_WINDOW)).toEqual({
        ok: false,
      })
    })
  })

  describe('validation', () => {
    it('rejects a payload with missing fields and writes nothing', async () => {
      await login(backend, ROOT, ADMIN_WINDOW)
      const before = await backend.sql<{ n: number }>('SELECT COUNT(*) AS n FROM users')
      const res = await backend.invoke('users:create', {}, ADMIN_WINDOW)
      expect(res).toMatchObject({ ok: false, code: 'IPC_VALIDATION_FAILED' })
      expect(String(res.message)).toMatch(
        /^IPC payload failed schema validation for channel "users:create"/
      )
      const after = await backend.sql<{ n: number }>('SELECT COUNT(*) AS n FROM users')
      expect(after[0]?.n).toBe(before[0]?.n)
    })

    it('rejects wrong types, unknown enum values and oversized strings', async () => {
      await login(backend, ROOT, ADMIN_WINDOW)
      const good = { username: 'newuser', password: 'SENTINEL-pass-9f3', role: 'user' }
      const bad: Array<[string, unknown]> = [
        ['username too short', { ...good, username: 'ab' }],
        ['username too long', { ...good, username: 'u'.repeat(65) }],
        ['username not a string', { ...good, username: 42 }],
        ['password empty', { ...good, password: '' }],
        ['password too long', { ...good, password: 'p'.repeat(257) }],
        ['role unknown', { ...good, role: 'superuser' }],
        ['role missing', { username: good.username, password: good.password }],
        ['display name too long', { ...good, displayName: 'd'.repeat(121) }],
        ['display name not a string', { ...good, displayName: 7 }],
        ['payload is null', null],
        ['payload is a string', 'users'],
      ]
      for (const [label, payload] of bad) {
        const res = await backend.invoke('users:create', payload, ADMIN_WINDOW)
        expect(res, label).toMatchObject({ ok: false, code: 'IPC_VALIDATION_FAILED' })
        // Secrets: the error names the channel, never a value from the payload.
        expect(String(res.message), label).not.toContain('SENTINEL')
        expect(String(res.message), label).not.toContain('newuser')
      }
      const users = await backend.sql<{ n: number }>('SELECT COUNT(*) AS n FROM users')
      expect(users[0]?.n).toBe(2)
    })

    it('validates the other ported channels too', async () => {
      await login(backend, ROOT, ADMIN_WINDOW)
      const cases: Array<[string, unknown]> = [
        ['auth:login', { username: '', password: 'x' }],
        ['auth:login', { username: 'root' }],
        ['auth:validateSession', { token: '' }],
        ['auth:logout', {}],
        ['auth:lock', { token: '' }],
        ['auth:createInitialAdmin', { username: 'ab', password: 'Long-enough-1' }],
        ['auth:createInitialAdmin', { username: 'owner', password: 'short' }],
        ['auth:createInitialAdmin', { username: 'owner', password: 'p'.repeat(257) }],
        ['users:update', { displayName: 'No id' }],
        ['users:update', { id: '', isActive: true }],
        ['users:update', { id: 'x', isActive: 'yes' }],
        ['users:resetPassword', { id: 'x' }],
        ['users:resetPassword', { id: 'x', newPassword: 'p'.repeat(257) }],
        ['app:healthcheck', {}],
        ['app:healthcheck', { requestId: '' }],
      ]
      for (const [channel, payload] of cases) {
        const res = await backend.invoke(channel, payload, ADMIN_WINDOW)
        expect(res, `${channel} ${JSON.stringify(payload)}`).toMatchObject({
          ok: false,
          code: 'IPC_VALIDATION_FAILED',
        })
        expect(String(res.message)).toContain(`for channel "${channel}"`)
      }
    })

    it('runs the gate before validation, so a signed-out caller learns nothing about the schema', async () => {
      const res = await backend.invoke('users:create', { nonsense: true }, OTHER_WINDOW)
      expect(res.code).toBe('UNAUTHENTICATED')
    })
  })
})

describe('channel gate (rust backend only)', () => {
  beforeEach(async () => {
    await rustBackend.start()
    await rustBackend.seedUser(ROOT)
    await login(rustBackend, ROOT, ADMIN_WINDOW)
  })

  afterEach(async () => {
    await rustBackend.stop()
  })

  it('has every registry channel ported: none answers IPC_HANDLER_NOT_IMPLEMENTED', async () => {
    expect(ALL_CHANNELS.length).toBe(415)
    const notPorted: string[] = []
    for (const channel of ALL_CHANNELS) {
      const res = await rustBackend.invoke(channel, {}, ADMIN_WINDOW)
      if (res.code === 'IPC_HANDLER_NOT_IMPLEMENTED') notPorted.push(channel)
    }
    expect(notPorted).toEqual([])
  })

  it('answers IPC_UNKNOWN_CHANNEL for a name outside the registry, signed in or not', async () => {
    const expected = {
      ok: false,
      code: 'IPC_UNKNOWN_CHANNEL',
      message: 'Unknown IPC channel "nope:nothing"',
    }
    expect(await rustBackend.invoke('nope:nothing', {}, ADMIN_WINDOW)).toEqual(expected)
    expect(await rustBackend.invoke('nope:nothing', {}, OTHER_WINDOW)).toEqual(expected)
  })

  it('still refuses a foreign page before looking at the channel name', async () => {
    const res = await rustBackend.invoke('nope:nothing', {}, { id: 9, trusted: false })
    expect(res.code).toBe('FORBIDDEN')
  })
})
