/**
 * Auth service hardening (security remediation, agent A):
 *   - throttle tiers escalate (60s → 5min → 30min) over a 24h window,
 *     measured from the latest failure; a success resets the run,
 *   - stale `login_attempts` rows are pruned,
 *   - unknown usernames still pay for an argon2 verify,
 *   - per-install pepper: legacy-pepper hashes verify and are re-hashed,
 *   - pepper file creation / reload via a safeStorage stand-in,
 *   - first-run admin creation (policy + single-shot),
 *   - login / failed login / logout are audited.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import argon2 from 'argon2'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushSync } from '../src/main/audit/writer'
import {
  _resetPeppersForTests,
  configurePeppers,
  LEGACY_CONSTANT_PEPPER,
  loadOrCreateInstallPepper,
  PEPPER_FILENAME,
} from '../src/main/auth/pepper'
import {
  ARGON2_PRODUCTION,
  authenticate,
  checkPasswordPolicy,
  createInitialAdmin,
  createUser,
  type HashOptions,
  logout,
  needsInitialSetup,
} from '../src/main/auth/service'
import { decideThrottle, PRUNE_AFTER_SECONDS } from '../src/main/auth/throttle'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'

const FAST: HashOptions = { ...ARGON2_PRODUCTION, memoryCost: 1024, timeCost: 2 }
const NOW = 1_800_000_000

const fail = (t: number) => ({ success: 0, attemptedAt: t })
const ok = (t: number) => ({ success: 1, attemptedAt: t })

describe('decideThrottle — escalating tiers', () => {
  it('allows up to 4 consecutive failures', () => {
    const d = decideThrottle([fail(NOW - 4), fail(NOW - 3), fail(NOW - 2), fail(NOW - 1)], NOW)
    expect(d.throttled).toBe(false)
  })

  it('5 failures → 60s from the LATEST failure', () => {
    // Oldest failure 9s ago, latest 5s ago → wait 60 - 5 = 55s.
    const rows = [1, 2, 3, 4, 5].map((i) => fail(NOW - 10 + i))
    const d = decideThrottle(rows, NOW)
    expect(d.throttled).toBe(true)
    expect(d.retryAfterSeconds).toBe(55)
  })

  it('6 failures → 5 min, 7+ → 30 min (tiers actually escalate)', () => {
    const six = [1, 2, 3, 4, 5, 6].map((i) => fail(NOW - 10 + i))
    expect(decideThrottle(six, NOW).retryAfterSeconds).toBe(5 * 60 - 4)
    const seven = [1, 2, 3, 4, 5, 6, 7].map((i) => fail(NOW - 3600 + i))
    // 7th failure was an hour ago but inside 24h: still the 30-min tier,
    // already elapsed → not throttled.
    expect(decideThrottle(seven, NOW).throttled).toBe(false)
    const sevenRecent = [1, 2, 3, 4, 5, 6, 7].map((i) => fail(NOW - 10 + i))
    expect(decideThrottle(sevenRecent, NOW).retryAfterSeconds).toBe(30 * 60 - 3)
  })

  it('failures older than 15 minutes still count toward escalation (24h window)', () => {
    // 6 failures spread across 3 hours; the last one just now.
    const rows = [0, 1, 2, 3, 4].map((i) => fail(NOW - 3 * 3600 + i * 600)).concat([fail(NOW)])
    expect(decideThrottle(rows, NOW).retryAfterSeconds).toBe(5 * 60)
  })

  it('a successful login resets the run; >24h-old failures are ignored', () => {
    const rows = [fail(NOW - 50), fail(NOW - 40), fail(NOW - 30), fail(NOW - 20), ok(NOW - 10)]
    expect(decideThrottle(rows, NOW).throttled).toBe(false)
    const old = [1, 2, 3, 4, 5].map((i) => fail(NOW - 25 * 3600 + i))
    expect(decideThrottle(old, NOW).throttled).toBe(false)
  })
})

describe('auth service hardening', () => {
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

  it('prunes login_attempts older than the retention window', async () => {
    const db = getDb()
    const stale = Math.floor(Date.now() / 1000) - PRUNE_AFTER_SECONDS - 60
    db.prepare(
      "INSERT INTO login_attempts (id, username, success, attempted_at) VALUES ('old1', 'x', 0, ?)"
    ).run(stale)
    await authenticate({ username: 'nobody', password: 'pw' })
    const ids = db.prepare('SELECT id FROM login_attempts').all() as { id: string }[]
    expect(ids.map((r) => r.id)).not.toContain('old1')
    expect(ids.length).toBe(1)
  })

  it('unknown usernames still run an argon2 verify (not an instant reject)', async () => {
    // Warm the dummy hash so the measurement is the verify alone.
    await authenticate({ username: 'ghost-warm', password: 'x' })
    const start = Date.now()
    const res = await authenticate({ username: 'ghost', password: 'whatever' })
    expect(res).toEqual({ ok: false, reason: 'invalid_credentials' })
    expect(Date.now() - start).toBeGreaterThanOrEqual(5)
  })

  it('legacy-pepper hashes verify under a configured install pepper and are re-hashed', async () => {
    // User created before the install pepper existed (legacy constant).
    await createUser({ username: 'legacy', password: 'legacy-pass-1' }, FAST)
    configurePeppers('install-pepper-abc')

    const res = await authenticate({ username: 'legacy', password: 'legacy-pass-1' })
    expect(res.ok).toBe(true)

    const { password_hash: hash } = getDb()
      .prepare('SELECT password_hash FROM users WHERE username = ?')
      .get('legacy') as { password_hash: string }
    // Now verifies with the install pepper, no longer with the legacy one.
    expect(
      await argon2.verify(hash, 'legacy-pass-1', { secret: Buffer.from('install-pepper-abc') })
    ).toBe(true)
    expect(
      await argon2.verify(hash, 'legacy-pass-1', { secret: Buffer.from(LEGACY_CONSTANT_PEPPER) })
    ).toBe(false)
    // And still logs in afterwards.
    expect((await authenticate({ username: 'legacy', password: 'legacy-pass-1' })).ok).toBe(true)
  })

  it('loadOrCreateInstallPepper creates an encrypted pepper once and reloads it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'erp-pepper-'))
    try {
      const fakeSafe = {
        isEncryptionAvailable: () => true,
        encryptString: (s: string) => Buffer.from(Buffer.from(s).toString('base64')),
        decryptString: (b: Buffer) => Buffer.from(b.toString(), 'base64').toString(),
      }
      const p1 = loadOrCreateInstallPepper({ userDataPath: dir, safeStorage: fakeSafe })
      expect(p1).toMatch(/^[0-9a-f]{64}$/)
      const raw = readFileSync(join(dir, PEPPER_FILENAME))
      expect(String.fromCharCode(raw[0] ?? 0)).toBe('E')
      expect(raw.toString()).not.toContain(p1)
      const p2 = loadOrCreateInstallPepper({ userDataPath: dir, safeStorage: fakeSafe })
      expect(p2).toBe(p1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('password policy: min 8 chars, not the username, not trivially simple', () => {
    expect(checkPasswordPolicy('admin', 'short')).toBe('too_short')
    expect(checkPasswordPolicy('administrator', 'Administrator')).toBe('same_as_username')
    expect(checkPasswordPolicy('admin', 'aaaaaaaa')).toBe('too_simple')
    expect(checkPasswordPolicy('admin', 'Good-pass-1')).toBeNull()
  })

  it('createInitialAdmin works only on an empty users table, exactly once', async () => {
    expect(needsInitialSetup()).toBe(true)
    const first = await createInitialAdmin({ username: 'owner', password: 'Owner-pass-1' }, FAST)
    expect(first).toMatchObject({ ok: true, user: { username: 'owner', role: 'admin' } })
    expect(needsInitialSetup()).toBe(false)

    const second = await createInitialAdmin({ username: 'other', password: 'Other-pass-1' }, FAST)
    expect(second).toEqual({ ok: false, reason: 'already_initialized' })
    const n = (getDb().prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n
    expect(n).toBe(1)
  })

  it('createInitialAdmin rejects a weak password and a bad username', async () => {
    expect(await createInitialAdmin({ username: 'owner', password: 'short' }, FAST)).toMatchObject({
      ok: false,
      reason: 'weak_password',
    })
    expect(
      await createInitialAdmin({ username: 'a b', password: 'Good-pass-1' }, FAST)
    ).toMatchObject({ ok: false, reason: 'invalid_username' })
    expect(needsInitialSetup()).toBe(true)
  })

  it('audits successful login, failed login and logout', async () => {
    const user = await createUser({ username: 'aud', password: 'aud-pass-12' }, FAST)
    await authenticate({ username: 'aud', password: 'wrong' })
    const good = await authenticate({ username: 'aud', password: 'aud-pass-12' })
    if (!good.ok) throw new Error('login failed')
    await logout(good.token)
    flushSync()
    const rows = getDb()
      .prepare(
        "SELECT action, actor_user_id AS actor, after_json AS after FROM audit_log WHERE entity = 'auth' ORDER BY ts_utc, rowid"
      )
      .all() as { action: string; actor: string | null; after: string }[]
    expect(rows.map((r) => r.action)).toEqual(['login', 'login', 'logout'])
    expect(JSON.parse(rows[0]?.after ?? '{}')).toMatchObject({ success: false })
    expect(rows[1]).toMatchObject({ actor: user.id })
    expect(JSON.parse(rows[1]?.after ?? '{}')).toMatchObject({ success: true })
    expect(rows[2]).toMatchObject({ actor: user.id })
  })
})
