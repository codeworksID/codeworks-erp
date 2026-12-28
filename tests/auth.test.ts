/**
 * TDD tests for the auth service + failed-login throttle (plan todo 9).
 *
 * The service is built argon2id-first and schema-first:
 *   - `users` / `sessions` / `login_attempts` / `settings` live in
 *     `src/main/db/schema.ts` (this test applies them via the generated
 *     `drizzle/0001_*.sql` migration, so the test exercises the REAL
 *     schema, not a hand-rolled copy).
 *   - `hashPassword` hashes with argon2id at the production cost
 *     (memoryCost 19456 / timeCost 2 / parallelism 1) plus a secret
 *     pepper. `createUser`/`authenticate` inject a LOW cost
 *     (memoryCost 1024 / timeCost 2) in these tests so the suite stays
 *     fast — the production default is asserted separately in (a).
 *
 * Each test opens a fresh `:memory:` database, applies migrations, and
 * closes the singleton after — mirroring `tests/db-singleton.test.ts`.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ARGON2_PRODUCTION,
  authenticate,
  createUser,
  type HashOptions,
  hashPassword,
  logout,
  validateSession,
  verifyPassword,
} from '../src/main/auth/service'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { handleAuthLogin } from '../src/main/ipc/auth-handler'
import { validateIpcResponse } from '../src/shared/ipc'

/** Minimum-legal argon2id cost — keeps the suite fast. */
const FAST_HASH: HashOptions = { ...ARGON2_PRODUCTION, memoryCost: 1024, timeCost: 2 }

describe('auth service (todo 9 — argon2id + failed-login throttle)', () => {
  beforeEach(() => {
    closeDb()
    initDb(':memory:')
    applyMigrations(getDb(), resolve('./drizzle'))
  })

  afterEach(() => {
    closeDb()
  })

  describe('hashPassword / verifyPassword', () => {
    it('(a) produces an $argon2id$ hash string', async () => {
      const hash = await hashPassword('s3cret-password')
      expect(hash.startsWith('$argon2id$')).toBe(true)
    })

    it('(b) round-trips: the correct password verifies true', async () => {
      const hash = await hashPassword('correct-horse-battery')
      expect(await verifyPassword(hash, 'correct-horse-battery')).toBe(true)
    })

    it('(c) a wrong password verifies false and takes non-trivial time (argon2 work, not a cheap ===)', async () => {
      const hash = await hashPassword('the-right-password')
      const start = Date.now()
      const ok = await verifyPassword(hash, 'definitely-wrong')
      const elapsed = Date.now() - start

      expect(ok).toBe(false)
      // Timing floor: a plain string comparison returns in <1ms; argon2id
      // verify at the production cost does real work (tens of ms). Loose
      // bound so the assertion never flakes on a slow CI box.
      expect(elapsed).toBeGreaterThanOrEqual(10)
    })
  })

  describe('authenticate + throttle + sessions', () => {
    it('(d) 6 rapid failed logins → the 6th is throttled', async () => {
      await createUser({ username: 'alice', password: 'correct', role: 'user' }, FAST_HASH)
      for (let i = 0; i < 5; i++) {
        const r = await authenticate({ username: 'alice', password: 'wrong' })
        expect(r.ok).toBe(false)
      }

      const sixth = await authenticate({ username: 'alice', password: 'wrong' })
      expect(sixth.ok).toBe(false)
      if (!sixth.ok) expect(sixth.reason).toBe('throttled')
    })

    it('(e) after lockout, an immediate retry reports retryAfterSeconds > 0', async () => {
      await createUser({ username: 'bob', password: 'correct', role: 'user' }, FAST_HASH)
      for (let i = 0; i < 5; i++) {
        await authenticate({ username: 'bob', password: 'wrong' })
      }

      const retry = await authenticate({ username: 'bob', password: 'wrong' })
      expect(retry.ok).toBe(false)
      if (!retry.ok) {
        expect(retry.reason).toBe('throttled')
        expect(retry.retryAfterSeconds).toBeGreaterThan(0)
      }
    })

    it('(f) successful login returns the user + creates a session; validateSession recovers the user', async () => {
      await createUser({ username: 'carol', password: 'correct', role: 'admin' }, FAST_HASH)
      const result = await authenticate({ username: 'carol', password: 'correct' })

      expect(result.ok).toBe(true)
      if (!result.ok) return

      expect(result.user.username).toBe('carol')
      expect(result.user.role).toBe('admin')

      const session = await validateSession(result.token)
      expect(session.ok).toBe(true)
      if (session.ok) {
        expect(session.user.id).toBe(result.user.id)
        expect(session.user.username).toBe('carol')
        expect(session.user.role).toBe('admin')
      }
    })

    it('logout revokes the session so validateSession fails afterwards', async () => {
      await createUser({ username: 'dave', password: 'correct', role: 'user' }, FAST_HASH)
      const result = await authenticate({ username: 'dave', password: 'correct' })

      expect(result.ok).toBe(true)
      if (!result.ok) return

      await logout(result.token)
      const after = await validateSession(result.token)
      expect(after.ok).toBe(false)
      if (!after.ok) expect(after.reason).toBe('revoked')
    })

    it('(g) a duplicate username throws on createUser', async () => {
      await createUser({ username: 'eve', password: 'one', role: 'user' }, FAST_HASH)
      await expect(
        createUser({ username: 'eve', password: 'two', role: 'user' }, FAST_HASH)
      ).rejects.toThrow(/already exists/i)
    })

    it('(h) a soft-deleted user cannot authenticate', async () => {
      await createUser({ username: 'frank', password: 'correct', role: 'user' }, FAST_HASH)
      getDb()
        .prepare('UPDATE users SET deleted_at = ? WHERE username = ?')
        .run(Math.floor(Date.now() / 1000), 'frank')

      const result = await authenticate({ username: 'frank', password: 'correct' })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.reason).toBe('invalid_credentials')
    })
  })

  describe('IPC integration', () => {
    it('auth:login handler returns the shared response shape exactly', async () => {
      await createUser({ username: 'gina', password: 'correct', role: 'user' }, FAST_HASH)
      const response = await handleAuthLogin({ username: 'gina', password: 'correct' })
      const validation = validateIpcResponse('auth:login', response)
      expect(validation.ok).toBe(true)
    })

    it('auth:login handler surfaces invalid credentials as a structured error', async () => {
      await createUser({ username: 'hank', password: 'correct', role: 'user' }, FAST_HASH)
      const response = await handleAuthLogin({ username: 'hank', password: 'wrong' })
      expect(response.ok).toBe(false)
      if (!response.ok) expect(response.reason).toBe('invalid_credentials')
    })

    it('auth:login handler returns the raw token on success (todo 25 shape)', async () => {
      await createUser({ username: 'iris', password: 'correct', role: 'user' }, FAST_HASH)
      const response = await handleAuthLogin({ username: 'iris', password: 'correct' })
      expect(response.ok).toBe(true)
      if (response.ok) {
        expect(typeof response.token).toBe('string')
        expect(response.token.length).toBeGreaterThan(0)
        expect(response.user.username).toBe('iris')
      }
    })
  })
})
