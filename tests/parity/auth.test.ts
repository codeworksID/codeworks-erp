/**
 * Parity — sign-in, first-run setup, throttling and the audit trail.
 *
 * Runs against the Rust core.
 *
 * Covered:
 *   - first run: needsSetup, createInitialAdmin (username and password
 *     rules, exactly once, signs the window in);
 *   - login: response shapes, wrong password, unknown / inactive /
 *     deleted user all look the same;
 *   - throttling: 5 failures lock for 60 s, then 5 min, then 30 min; a
 *     success resets it; failures older than 24 h do not count; a
 *     throttled attempt is not recorded; old attempts are pruned;
 *   - single-user mode: getMode and autoLogin;
 *   - recovery code: made with the current password, works once, is
 *     throttled, ends every session, and is stored only as its sha256;
 *   - Secrets: the password is stored as an argon2id hash, the session
 *     token only as its sha256; neither is returned or audited;
 *   - audit: login, failed login, logout and lock are recorded, and the
 *     hash chain verifies byte for byte.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BACKENDS, type Backend, login, ROOT, rustBackend, STAFF, T0 } from './harness'

const WINDOW = 1
const OTHER_WINDOW = 2
const OWNER = { username: 'owner', password: 'Owner-pass-1' }

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

interface AuditRow {
  id: string
  actor_user_id: string | null
  entity: string
  entity_id: string
  action: string
  before_json: string | null
  after_json: string | null
  ts_utc: number
  prev_hash: string | null
  row_hash: string | null
}

async function auditRows(backend: Backend): Promise<AuditRow[]> {
  return backend.sql<AuditRow>(
    'SELECT id, actor_user_id, entity, entity_id, action, before_json, after_json, ts_utc, prev_hash, row_hash FROM audit_log ORDER BY rowid ASC'
  )
}

/** Same canonical form as `canonicalAuditJson` in src/main/audit/writer.ts. */
function expectedRowHash(prevHash: string, row: AuditRow): string {
  return sha256(
    prevHash +
      JSON.stringify({
        action: row.action,
        actorUserId: row.actor_user_id,
        afterJson: row.after_json,
        beforeJson: row.before_json,
        entity: row.entity,
        entityId: row.entity_id,
        id: row.id,
        tsUtc: row.ts_utc,
      })
  )
}

async function failLogin(backend: Backend, username = ROOT.username) {
  return backend.invoke('auth:login', { username, password: 'wrong-password' }, WINDOW)
}

describe.each(BACKENDS)('auth ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
  })

  afterEach(async () => {
    await backend.stop()
  })

  describe('recovery code', () => {
    const CODE = /^([0-9A-HJKMNP-TV-Z]{4}-){4}[0-9A-HJKMNP-TV-Z]{4}$/
    const NEW_PASSWORD = 'River-stone-42'

    beforeEach(async () => {
      await backend.seedUser(ROOT)
      await backend.seedUser(STAFF)
      await backend.setNow(T0)
    })

    async function makeCode(): Promise<string> {
      await login(backend, ROOT, WINDOW)
      const res = await backend.invoke(
        'auth:createRecoveryCode',
        { password: ROOT.password },
        WINDOW
      )
      expect(res).toEqual({ ok: true, code: expect.stringMatching(CODE), createdAt: T0 })
      return (res as { code: string }).code
    }
    const reset = (code: string, over: Record<string, string> = {}) =>
      backend.invoke(
        'auth:resetWithRecoveryCode',
        { username: ROOT.username, code, newPassword: NEW_PASSWORD, ...over },
        OTHER_WINDOW
      )
    const signIn = (password: string) =>
      backend.invoke('auth:login', { username: ROOT.username, password }, OTHER_WINDOW)

    it('needs the current password, and an administrator', async () => {
      await login(backend, ROOT, WINDOW)
      expect(await backend.invoke('auth:getRecoveryStatus', {}, WINDOW)).toEqual({
        ok: true,
        createdAt: null,
      })
      expect(
        await backend.invoke('auth:createRecoveryCode', { password: 'not-it' }, WINDOW)
      ).toEqual({ ok: false, reason: 'invalid_password' })
      expect(await backend.sql('SELECT * FROM recovery_codes')).toEqual([])

      const payload = { password: STAFF.password }
      expect(await backend.invoke('auth:createRecoveryCode', payload, 9)).toMatchObject({
        code: 'UNAUTHENTICATED',
      })
      await login(backend, STAFF, OTHER_WINDOW)
      expect(await backend.invoke('auth:createRecoveryCode', payload, OTHER_WINDOW)).toMatchObject({
        code: 'FORBIDDEN',
      })
    })

    it('sets the password, ends every session and hands out the next code', async () => {
      const code = await makeCode()
      // Written down by hand: lower case, no dashes, O for 0 and l for 1.
      const typed = code.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o').replace(/1/g, 'l')
      const res = (await reset(typed)) as { ok: boolean; code: string }
      expect(res).toEqual({ ok: true, code: expect.stringMatching(CODE) })
      expect(res.code).not.toBe(code)

      expect(await backend.invoke('users:list', {}, WINDOW)).toMatchObject({
        code: 'UNAUTHENTICATED',
      })
      expect(await signIn(ROOT.password)).toMatchObject({ ok: false })
      expect(await signIn(NEW_PASSWORD)).toMatchObject({ ok: true })

      expect(await reset(code)).toEqual({ ok: false, reason: 'invalid_code' })
      expect(await reset(res.code, { newPassword: 'Another-pass-7' })).toMatchObject({ ok: true })
    })

    it('answers the same for a wrong code, an unknown name and no code', async () => {
      const code = await makeCode()
      const no = { ok: false, reason: 'invalid_code' }
      expect(await reset('AAAA-AAAA-AAAA-AAAA-AAAA')).toEqual(no)
      expect(await reset(code, { username: 'nobody' })).toEqual(no)
      expect(await reset(code, { username: STAFF.username })).toEqual(no)
      await backend.exec(`UPDATE users SET is_active = 0 WHERE username = '${ROOT.username}'`)
      expect(await reset(code)).toEqual(no)
    })

    it('refuses a weak password without spending the code', async () => {
      const code = await makeCode()
      expect(await reset(code, { newPassword: 'short' })).toEqual({
        ok: false,
        reason: 'weak_password',
        detail: 'too_short',
      })
      expect(await reset(code)).toMatchObject({ ok: true })
    })

    it('throttles wrong codes on their own, and a reset lifts a locked sign-in', async () => {
      const code = await makeCode()
      for (let i = 0; i < 5; i++) await reset('wrong')
      expect(await reset(code)).toEqual({
        ok: false,
        reason: 'throttled',
        retryAfterSeconds: 60,
      })
      expect(await signIn(ROOT.password)).toMatchObject({ ok: true })

      for (let i = 0; i < 5; i++) await failLogin(backend)
      expect(await signIn(ROOT.password)).toMatchObject({ reason: 'throttled' })
      await backend.exec("DELETE FROM login_attempts WHERE username LIKE 'recovery:%'")
      expect(await reset(code)).toMatchObject({ ok: true })
      expect(await signIn(NEW_PASSWORD)).toMatchObject({ ok: true })
    })

    it('goes away when an administrator resets the password for someone', async () => {
      await login(backend, ROOT, WINDOW)
      const [staff] = await backend.sql<{ id: string }>(
        `SELECT id FROM users WHERE username = '${STAFF.username}'`
      )
      const id = staff?.id ?? ''
      await backend.exec(`INSERT INTO recovery_codes VALUES ('${id}', 'x', ${T0})`)
      await backend.invoke('users:resetPassword', { id, newPassword: NEW_PASSWORD }, WINDOW)
      expect(await backend.sql('SELECT * FROM recovery_codes')).toEqual([])
    })

    it('stores only the sha256, and audits neither code nor hash', async () => {
      const code = await makeCode()
      const next = ((await reset(code)) as { code: string }).code
      const hash = sha256(next.replace(/-/g, ''))
      expect(await backend.sql('SELECT code_hash FROM recovery_codes')).toEqual([
        { code_hash: hash },
      ])
      const audited = JSON.stringify(await auditRows(backend))
      expect(audited).toContain('recoveryCodeCreated')
      expect(audited).toContain('recovery_code')
      for (const secret of [code, next, hash, NEW_PASSWORD]) expect(audited).not.toContain(secret)
    })
  })

  describe('first run', () => {
    it('reports needsSetup on an empty install', async () => {
      expect(await backend.invoke('auth:needsSetup', {}, WINDOW)).toEqual({
        ok: true,
        needsSetup: true,
      })
    })

    it('rejects a bad username', async () => {
      for (const username of ['bad name', 'semi;colon', 'näme']) {
        const res = await backend.invoke(
          'auth:createInitialAdmin',
          { username, password: OWNER.password },
          WINDOW
        )
        expect(res, username).toEqual({ ok: false, reason: 'invalid_username' })
      }
    })

    it('rejects a weak password and says why', async () => {
      const cases: Array<[string, string, string]> = [
        ['owner', 'aaaaaaaa', 'too_simple'],
        ['owner', 'abababab', 'too_simple'],
        ['ownerowner', 'OWNERowner', 'same_as_username'],
      ]
      for (const [username, password, detail] of cases) {
        const res = await backend.invoke('auth:createInitialAdmin', { username, password }, WINDOW)
        expect(res, password).toEqual({ ok: false, reason: 'weak_password', detail })
      }
      const users = await backend.sql<{ n: number }>('SELECT COUNT(*) AS n FROM users')
      expect(users[0]?.n).toBe(0)
    })

    it('creates the admin once, trims the username and signs the window in', async () => {
      await backend.setNow(T0)
      const res = await backend.invoke(
        'auth:createInitialAdmin',
        { username: '  owner  ', password: OWNER.password },
        WINDOW
      )
      expect(Object.keys(res).sort()).toEqual(['expiresAt', 'ok', 'token', 'user'])
      expect(res.ok).toBe(true)
      expect(res.expiresAt).toBe(T0 + 43_200)
      expect(String(res.token)).toMatch(/^[0-9a-f]{64}$/)
      const user = res.user as { id: string; username: string; role: string }
      expect(Object.keys(user).sort()).toEqual(['id', 'role', 'username'])
      expect(user.username).toBe('owner')
      expect(user.role).toBe('admin')
      expect(user.id).toMatch(/^[A-Za-z0-9_-]{21}$/)

      expect((await backend.invoke('users:list', {}, WINDOW)).ok).toBe(true)
      expect((await backend.invoke('users:list', {}, OTHER_WINDOW)).code).toBe('UNAUTHENTICATED')
      expect(await backend.invoke('auth:needsSetup', {}, WINDOW)).toEqual({
        ok: true,
        needsSetup: false,
      })

      const again = await backend.invoke(
        'auth:createInitialAdmin',
        { username: 'second', password: 'Another-pass-9' },
        OTHER_WINDOW
      )
      expect(again).toEqual({ ok: false, reason: 'already_initialized' })
      const users = await backend.sql<{ n: number }>('SELECT COUNT(*) AS n FROM users')
      expect(users[0]?.n).toBe(1)
    })

    it('counts a soft-deleted user as "already set up"', async () => {
      const { id } = await backend.seedUser(ROOT)
      await backend.exec('UPDATE users SET deleted_at = ? WHERE id = ?', [T0, id])
      expect(await backend.invoke('auth:needsSetup', {}, WINDOW)).toEqual({
        ok: true,
        needsSetup: false,
      })
      const res = await backend.invoke('auth:createInitialAdmin', OWNER, WINDOW)
      expect(res).toEqual({ ok: false, reason: 'already_initialized' })
    })
  })

  describe('login', () => {
    it('returns the user, a token and the expiry', async () => {
      const { id } = await backend.seedUser(ROOT)
      await backend.setNow(T0)
      const res = await backend.invoke(
        'auth:login',
        { username: ROOT.username, password: ROOT.password },
        WINDOW
      )
      expect(res).toEqual({
        ok: true,
        user: { id, username: 'root', role: 'admin' },
        token: expect.stringMatching(/^[0-9a-f]{64}$/),
        expiresAt: T0 + 43_200,
      })
    })

    it('gives the same answer for a wrong password, an unknown, an inactive and a deleted user', async () => {
      await backend.seedUser(ROOT)
      const inactive = await backend.seedUser({
        username: 'sleepy',
        password: 'sleepy-pass-1',
        role: 'user',
      })
      await backend.exec('UPDATE users SET is_active = 0 WHERE id = ?', [inactive.id])
      const deleted = await backend.seedUser({
        username: 'gone',
        password: 'gone-pass-12',
        role: 'user',
      })
      await backend.exec('UPDATE users SET deleted_at = ? WHERE id = ?', [T0, deleted.id])

      const attempts: Array<[string, string]> = [
        ['root', 'wrong-password'],
        ['nobody', 'whatever-123'],
        ['sleepy', 'sleepy-pass-1'],
        ['gone', 'gone-pass-12'],
        ['ROOT', ROOT.password],
      ]
      for (const [username, password] of attempts) {
        const res = await backend.invoke('auth:login', { username, password }, WINDOW)
        expect(res, username).toEqual({ ok: false, reason: 'invalid_credentials' })
      }
      expect((await backend.invoke('users:list', {}, WINDOW)).code).toBe('UNAUTHENTICATED')
    })

    it('each login gets its own token', async () => {
      await backend.seedUser(ROOT)
      const a = await login(backend, ROOT, WINDOW)
      const b = await login(backend, ROOT, OTHER_WINDOW)
      expect(a.token).not.toBe(b.token)
    })
  })

  describe('throttling', () => {
    beforeEach(async () => {
      await backend.seedUser(ROOT)
      await backend.setNow(T0)
    })

    it('allows 4 failures in a row', async () => {
      for (let i = 0; i < 4; i++) {
        expect(await failLogin(backend)).toEqual({ ok: false, reason: 'invalid_credentials' })
      }
      const ok = await backend.invoke(
        'auth:login',
        { username: ROOT.username, password: ROOT.password },
        WINDOW
      )
      expect(ok.ok).toBe(true)
    })

    it('locks for 60 s after 5 failures, even for the right password, and does not record throttled attempts', async () => {
      for (let i = 0; i < 5; i++) await failLogin(backend)
      expect(await failLogin(backend)).toEqual({
        ok: false,
        reason: 'throttled',
        retryAfterSeconds: 60,
      })
      const right = await backend.invoke(
        'auth:login',
        { username: ROOT.username, password: ROOT.password },
        WINDOW
      )
      expect(right).toEqual({ ok: false, reason: 'throttled', retryAfterSeconds: 60 })

      const rows = await backend.sql<{ n: number }>(
        'SELECT COUNT(*) AS n FROM login_attempts WHERE username = ?',
        [ROOT.username]
      )
      expect(rows[0]?.n).toBe(5)

      await backend.setNow(T0 + 59)
      expect(await failLogin(backend)).toEqual({
        ok: false,
        reason: 'throttled',
        retryAfterSeconds: 1,
      })
    })

    it('escalates to 5 minutes, then 30 minutes, counted from the latest failure', async () => {
      for (let i = 0; i < 5; i++) await failLogin(backend)

      await backend.setNow(T0 + 60)
      expect(await failLogin(backend)).toEqual({ ok: false, reason: 'invalid_credentials' })
      expect(await failLogin(backend)).toEqual({
        ok: false,
        reason: 'throttled',
        retryAfterSeconds: 300,
      })

      await backend.setNow(T0 + 60 + 300)
      expect(await failLogin(backend)).toEqual({ ok: false, reason: 'invalid_credentials' })
      expect(await failLogin(backend)).toEqual({
        ok: false,
        reason: 'throttled',
        retryAfterSeconds: 1800,
      })

      await backend.setNow(T0 + 60 + 300 + 1800)
      expect(await failLogin(backend)).toEqual({ ok: false, reason: 'invalid_credentials' })
      expect(await failLogin(backend)).toEqual({
        ok: false,
        reason: 'throttled',
        retryAfterSeconds: 1800,
      })
    })

    it('a successful login resets the count', async () => {
      for (let i = 0; i < 4; i++) await failLogin(backend)
      await login(backend, ROOT, WINDOW)
      for (let i = 0; i < 4; i++) {
        expect(await failLogin(backend)).toEqual({ ok: false, reason: 'invalid_credentials' })
      }
    })

    it('counts per username', async () => {
      await backend.seedUser(STAFF)
      for (let i = 0; i < 5; i++) await failLogin(backend, ROOT.username)
      const other = await backend.invoke(
        'auth:login',
        { username: STAFF.username, password: STAFF.password },
        WINDOW
      )
      expect(other.ok).toBe(true)
    })

    it('throttles an unknown username the same way', async () => {
      for (let i = 0; i < 5; i++) await failLogin(backend, 'ghost')
      expect(await failLogin(backend, 'ghost')).toEqual({
        ok: false,
        reason: 'throttled',
        retryAfterSeconds: 60,
      })
    })

    it('ignores failures older than 24 hours', async () => {
      for (let i = 0; i < 5; i++) await failLogin(backend)
      await backend.setNow(T0 + 86_400)
      expect(await failLogin(backend)).toEqual({ ok: false, reason: 'invalid_credentials' })
      const ok = await backend.invoke(
        'auth:login',
        { username: ROOT.username, password: ROOT.password },
        WINDOW
      )
      expect(ok.ok).toBe(true)
    })

    it('prunes attempts older than 7 days when a new one is recorded', async () => {
      await failLogin(backend)
      await backend.setNow(T0 + 604_800 + 1)
      await failLogin(backend)
      const rows = await backend.sql<{ attempted_at: number }>(
        'SELECT attempted_at FROM login_attempts ORDER BY attempted_at'
      )
      expect(rows).toEqual([{ attempted_at: T0 + 604_800 + 1 }])
    })
  })

  describe('single-user mode', () => {
    it('offers auto-login when the only active user is an admin', async () => {
      const { id } = await backend.seedUser(ROOT)
      expect(await backend.invoke('auth:getMode', {}, WINDOW)).toEqual({
        ok: true,
        singleUser: true,
        autoLoginEnabled: true,
        autoLogin: true,
      })
      await backend.setNow(T0)
      const res = await backend.invoke('auth:autoLogin', {}, WINDOW)
      expect(res).toEqual({
        ok: true,
        user: { id, username: 'root', role: 'admin' },
        token: expect.stringMatching(/^[0-9a-f]{64}$/),
        expiresAt: T0 + 43_200,
      })
      expect((await backend.invoke('users:list', {}, WINDOW)).ok).toBe(true)
    })

    it('does not offer it with two active users, or when switched off, or for a lone non-admin', async () => {
      await backend.seedUser(ROOT)
      await backend.exec(
        "INSERT INTO settings (key, value, updated_at) VALUES ('auth.auto_login', '0', ?)",
        [T0]
      )
      expect(await backend.invoke('auth:getMode', {}, WINDOW)).toEqual({
        ok: true,
        singleUser: true,
        autoLoginEnabled: false,
        autoLogin: false,
      })
      expect(await backend.invoke('auth:autoLogin', {}, WINDOW)).toEqual({
        ok: false,
        reason: 'unavailable',
      })

      await backend.exec("UPDATE settings SET value = '1' WHERE key = 'auth.auto_login'")
      const staff = await backend.seedUser(STAFF)
      expect(await backend.invoke('auth:getMode', {}, WINDOW)).toEqual({
        ok: true,
        singleUser: false,
        autoLoginEnabled: true,
        autoLogin: false,
      })
      expect(await backend.invoke('auth:autoLogin', {}, WINDOW)).toEqual({
        ok: false,
        reason: 'unavailable',
      })

      await backend.exec('UPDATE users SET is_active = 0 WHERE id <> ?', [staff.id])
      expect(await backend.invoke('auth:getMode', {}, WINDOW)).toEqual({
        ok: true,
        singleUser: true,
        autoLoginEnabled: true,
        autoLogin: false,
      })
      expect((await backend.invoke('users:list', {}, WINDOW)).code).toBe('UNAUTHENTICATED')
    })
  })

  describe('secrets', () => {
    it('stores the password as an argon2id hash and the token only as its sha256', async () => {
      const res = await backend.invoke('auth:createInitialAdmin', OWNER, WINDOW)
      const token = String(res.token)

      const users = await backend.sql<{ password_hash: string }>('SELECT password_hash FROM users')
      expect(users[0]?.password_hash).toMatch(/^\$argon2id\$v=19\$m=\d+,t=\d+,p=\d+\$/)
      expect(users[0]?.password_hash).not.toContain(OWNER.password)

      const sessions = await backend.sql<{ token_hash: string; revoked_at: number | null }>(
        'SELECT token_hash, revoked_at FROM sessions'
      )
      expect(sessions).toEqual([{ token_hash: sha256(token), revoked_at: null }])

      const everything = JSON.stringify([
        await backend.sql('SELECT * FROM sessions'),
        await backend.sql('SELECT * FROM audit_log'),
        await backend.sql('SELECT * FROM login_attempts'),
      ])
      expect(everything).not.toContain(token)
      expect(everything).not.toContain(OWNER.password)
    })

    it('never returns the password hash', async () => {
      await backend.seedUser(ROOT)
      const res = await backend.invoke(
        'auth:login',
        { username: ROOT.username, password: ROOT.password },
        WINDOW
      )
      const list = await backend.invoke('users:list', {}, WINDOW)
      const text = JSON.stringify([res, list])
      expect(text).not.toContain('argon2')
      expect(text).not.toMatch(/password/i)
    })

    it('logout revokes the session row; a second logout is harmless', async () => {
      await backend.seedUser(ROOT)
      await backend.setNow(T0)
      const { token } = await login(backend, ROOT, WINDOW)
      await backend.setNow(T0 + 10)
      expect(await backend.invoke('auth:logout', { token }, WINDOW)).toEqual({ ok: true })
      expect(await backend.invoke('auth:logout', { token }, WINDOW)).toEqual({ ok: true })
      expect(await backend.invoke('auth:logout', { token: 'unknown-token' }, WINDOW)).toEqual({
        ok: true,
      })
      const sessions = await backend.sql<{ revoked_at: number | null }>(
        'SELECT revoked_at FROM sessions'
      )
      expect(sessions).toEqual([{ revoked_at: T0 + 10 }])
    })
  })

  describe('audit trail', () => {
    it('records failed login, login, logout and lock, with a verifiable hash chain', async () => {
      const { id } = await backend.seedUser(ROOT)
      await backend.setNow(T0)
      await failLogin(backend)
      await failLogin(backend, 'ghost')
      const first = await login(backend, ROOT, WINDOW)
      await backend.setNow(T0 + 5)
      await backend.invoke('auth:logout', { token: first.token }, WINDOW)
      const second = await login(backend, ROOT, WINDOW)
      await backend.invoke('auth:lock', { token: second.token }, WINDOW)

      const rows = await auditRows(backend)
      expect(
        rows.map((r) => ({
          actor: r.actor_user_id,
          entity: r.entity,
          entityId: r.entity_id,
          action: r.action,
          before: r.before_json,
          after: r.after_json,
          ts: r.ts_utc,
        }))
      ).toEqual([
        {
          actor: null,
          entity: 'auth',
          entityId: id,
          action: 'login',
          before: null,
          after: '{"success":false,"outcome":"invalid_credentials","username":"root"}',
          ts: T0,
        },
        {
          actor: null,
          entity: 'auth',
          entityId: 'ghost',
          action: 'login',
          before: null,
          after: '{"success":false,"outcome":"invalid_credentials"}',
          ts: T0,
        },
        {
          actor: id,
          entity: 'auth',
          entityId: id,
          action: 'login',
          before: null,
          after: '{"success":true,"username":"root"}',
          ts: T0,
        },
        {
          actor: id,
          entity: 'auth',
          entityId: id,
          action: 'logout',
          before: null,
          after: '{"via":"logout"}',
          ts: T0 + 5,
        },
        {
          actor: id,
          entity: 'auth',
          entityId: id,
          action: 'login',
          before: null,
          after: '{"success":true,"username":"root"}',
          ts: T0 + 5,
        },
        {
          actor: id,
          entity: 'auth',
          entityId: id,
          action: 'logout',
          before: null,
          after: '{"via":"lock"}',
          ts: T0 + 5,
        },
      ])

      let prev = ''
      for (const row of rows) {
        expect(row.id).toMatch(/^[A-Za-z0-9_-]{21}$/)
        expect(row.prev_hash).toBe(prev)
        expect(row.row_hash).toBe(expectedRowHash(prev, row))
        prev = row.row_hash as string
      }
    })

    it('records a throttled attempt and an auto-login', async () => {
      const { id } = await backend.seedUser(ROOT)
      await backend.setNow(T0)
      await backend.invoke('auth:autoLogin', {}, WINDOW)
      for (let i = 0; i < 5; i++) await failLogin(backend)
      await failLogin(backend)
      const rows = await auditRows(backend)
      expect(rows[0]).toMatchObject({
        actor_user_id: id,
        entity: 'auth',
        entity_id: id,
        action: 'login',
        after_json: '{"success":true,"username":"root","method":"auto"}',
      })
      expect(rows[rows.length - 1]).toMatchObject({
        entity: 'auth',
        entity_id: 'root',
        action: 'login',
        after_json: '{"success":false,"outcome":"throttled"}',
      })
    })

    it('records the first-run admin', async () => {
      const res = await backend.invoke('auth:createInitialAdmin', OWNER, WINDOW)
      const id = (res.user as { id: string }).id
      const rows = await auditRows(backend)
      expect(rows.length).toBe(1)
      expect(rows[0]).toMatchObject({
        actor_user_id: id,
        entity: 'users',
        entity_id: id,
        action: 'create',
        before_json: null,
        after_json: '{"username":"owner","role":"admin","firstRun":true}',
      })
    })
  })
})

describe('auth (rust backend only)', () => {
  it('mixes the install pepper into every password hash', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'erp-parity-pepper-'))
    const dbPath = join(dir, 'erp.db')
    const credentials = { username: ROOT.username, password: ROOT.password }
    try {
      await rustBackend.start({ dbPath, pepper: 'pepper-of-install-A' })
      await rustBackend.seedUser(ROOT)
      expect((await rustBackend.invoke('auth:login', credentials, WINDOW)).ok).toBe(true)
      await rustBackend.stop()

      // Same database, different pepper: the right password no longer verifies.
      await rustBackend.start({ dbPath, pepper: 'pepper-of-install-B' })
      expect(await rustBackend.invoke('auth:login', credentials, WINDOW)).toEqual({
        ok: false,
        reason: 'invalid_credentials',
      })
      await rustBackend.stop()

      await rustBackend.start({ dbPath, pepper: 'pepper-of-install-A' })
      expect((await rustBackend.invoke('auth:login', credentials, WINDOW)).ok).toBe(true)
    } finally {
      await rustBackend.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
