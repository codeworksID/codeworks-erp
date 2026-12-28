/**
 * Auth service (plan todo 9) — argon2id password hashing, session
 * tokens, and failed-login throttling, all backed by the Drizzle
 * schema in `src/main/db/schema.ts`.
 *
 * Security invariants:
 *   - Argon2id only (no bcrypt/scrypt/pbkdf2).
 *   - The argon2 "secret" (pepper) is applied on BOTH hash and verify.
 *     New hashes use the per-install pepper configured by main at boot
 *     (`./pepper.ts`); hashes made with a legacy pepper (env
 *     `AUTH_ARGON_PEPPER` or the old public constant) still verify and
 *     are re-hashed with the primary pepper on the next good login.
 *   - Unknown usernames still run a full argon2 verify against a dummy
 *     hash, so a missing account is not distinguishable by timing.
 *   - Session tokens are random (`crypto.randomBytes(32).toString('hex')`)
 *     and only their `sha256` digest is stored in `sessions.token_hash`.
 *     The raw token is returned exactly once, on login.
 *   - Passwords and password hashes are never logged.
 */
import { createHash, randomBytes } from 'node:crypto'
import argon2, { argon2id } from 'argon2'
import { nanoid } from 'nanoid'
import { audit } from '../audit/writer'
import {
  type CompanyRole,
  ensureHomeCompany,
  isCompanyAvailable,
  memberCompanies,
  roleIn,
} from '../db/company-pool'
import { getHomeDb } from '../db/connection'
import type { Actor } from './actor-context'
import { primaryPepper, verificationPeppers } from './pepper'
import { decideThrottle, MAX_FAILURES, PRUNE_AFTER_SECONDS, WINDOW_SECONDS } from './throttle'

export type UserRole = 'admin' | 'user'

export interface AuthUser {
  id: string
  username: string
  role: UserRole
}

export type AuthFailureReason = 'invalid_credentials' | 'throttled'

export type AuthResult =
  | { ok: true; user: AuthUser; token: string; expiresAt: number }
  | { ok: false; reason: AuthFailureReason; retryAfterSeconds?: number }

export interface SessionResult {
  ok: true
  user: AuthUser
  /** Unix epoch seconds. */
  expiresAt: number
}

export type SessionValidation =
  | SessionResult
  | { ok: false; reason: 'invalid' | 'expired' | 'revoked' }

/** Production argon2id cost parameters, per the plan. */
export interface HashOptions {
  type: typeof argon2id
  memoryCost: number
  timeCost: number
  parallelism: number
}

export const ARGON2_PRODUCTION: HashOptions = {
  type: argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
}

export const SESSION_TTL_SECONDS = 12 * 60 * 60

/** Minimum password length for accounts created through the app. */
export const MIN_PASSWORD_LENGTH = 8

/**
 * Password policy for new accounts (first-run admin, future user
 * management). Returns null when acceptable, else a short reason code.
 */
export function checkPasswordPolicy(
  username: string,
  password: string
): null | 'too_short' | 'same_as_username' | 'too_simple' {
  if (password.length < MIN_PASSWORD_LENGTH) return 'too_short'
  if (password.toLowerCase() === username.toLowerCase()) return 'same_as_username'
  // Reject near-constant strings like "aaaaaaaa" / "abababab".
  if (new Set(password).size < 4) return 'too_simple'
  return null
}

/**
 * Hash a password with argon2id + pepper. Uses production cost unless
 * the caller overrides `options` (tests inject a low cost for speed).
 */
export async function hashPassword(
  password: string,
  options: HashOptions = ARGON2_PRODUCTION
): Promise<string> {
  return argon2.hash(password, { ...options, secret: primaryPepper() })
}

/** Verify a password against a stored argon2id hash (same pepper on both sides). */
export async function verifyPassword(
  hash: string,
  password: string,
  pepper?: string
): Promise<boolean> {
  const secret = pepper !== undefined ? Buffer.from(pepper, 'utf8') : primaryPepper()
  return argon2.verify(hash, password, { secret })
}

/**
 * Verify against the primary pepper, then every legacy pepper. Reports
 * whether the hash should be upgraded (legacy pepper or weaker params).
 */
async function verifyWithPeppers(
  hash: string,
  password: string
): Promise<{ ok: boolean; needsRehash: boolean }> {
  const peppers = verificationPeppers()
  for (let i = 0; i < peppers.length; i++) {
    let ok = false
    try {
      ok = await argon2.verify(hash, password, { secret: peppers[i] as Buffer })
    } catch {
      ok = false
    }
    if (ok) {
      const weakParams = argon2.needsRehash(hash, {
        memoryCost: ARGON2_PRODUCTION.memoryCost,
        timeCost: ARGON2_PRODUCTION.timeCost,
      })
      return { ok: true, needsRehash: i > 0 || weakParams }
    }
  }
  return { ok: false, needsRehash: false }
}

let dummyHashPromise: Promise<string> | null = null

/** A throwaway hash at production cost, used to equalize unknown-user timing. */
function dummyHash(): Promise<string> {
  if (!dummyHashPromise) {
    dummyHashPromise = hashPassword(randomBytes(16).toString('hex'))
  }
  return dummyHashPromise
}

/** Audit without ever letting an audit failure break the auth flow. */
function safeAudit(entry: Parameters<typeof audit>[0]): void {
  try {
    audit(entry)
  } catch (err) {
    console.warn('[auth] audit write failed', err instanceof Error ? err.message : String(err))
  }
}

interface UserRow {
  id: string
  username: string
  password_hash: string
  role: string
}

function toAuthUser(row: UserRow): AuthUser {
  return { id: row.id, username: row.username, role: row.role === 'admin' ? 'admin' : 'user' }
}

/**
 * Create a user. Hashes the password (production cost by default) and
 * inserts a row. Throws on a duplicate username (SQLite unique index).
 */
export async function createUser(
  input: { username: string; password: string; role?: UserRole },
  options: HashOptions = ARGON2_PRODUCTION
): Promise<AuthUser> {
  const db = getHomeDb()
  const hash = await hashPassword(input.password, options)
  const id = nanoid()
  const role = input.role ?? 'user'

  try {
    db.prepare('INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)').run(
      id,
      input.username,
      hash,
      role
    )
  } catch (err) {
    if (err instanceof Error && /unique/i.test(err.message)) {
      throw new Error(`Username already exists: ${input.username}`)
    }
    throw err
  }

  return { id, username: input.username, role }
}

/** Record one login attempt (success 0/1) and prune stale ledger rows. */
function recordAttempt(username: string, success: boolean): void {
  const db = getHomeDb()
  const nowSec = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO login_attempts (id, username, success, attempted_at) VALUES (?, ?, ?, ?)'
  ).run(nanoid(), username, success ? 1 : 0, nowSec)
  db.prepare('DELETE FROM login_attempts WHERE attempted_at < ?').run(nowSec - PRUNE_AFTER_SECONDS)
}

/** Read every attempt row (success + failure) for a username within the throttle window. */
function recentAttempts(username: string): { success: number; attemptedAt: number }[] {
  const db = getHomeDb()
  const nowSec = Math.floor(Date.now() / 1000)
  const rows = db
    .prepare(
      'SELECT success, attempted_at AS attemptedAt FROM login_attempts WHERE username = ? AND attempted_at > ?'
    )
    .all(username, nowSec - WINDOW_SECONDS) as { success: number; attemptedAt: number }[]
  return rows.map((r) => ({ success: r.success, attemptedAt: r.attemptedAt }))
}

/**
 * The company a new sign-in lands in: the one used last if the person
 * still belongs to it, else their first other company. A company whose
 * file is missing is passed over while another one can be opened.
 */
function signInCompany(userId: string): number {
  const last = getHomeDb()
    .prepare(
      'SELECT company_id AS id FROM sessions WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1'
    )
    .get(userId) as { id: number } | undefined
  const members = memberCompanies(userId)
  const candidates =
    last && members.includes(last.id)
      ? [last.id, ...members.filter((id) => id !== last.id)]
      : members
  return candidates.find(isCompanyAvailable) ?? candidates[0] ?? 1
}

/** Who a session acts as: the person, their company and their role there. */
export function sessionActor(token: string): Actor | null {
  const row = getHomeDb()
    .prepare(
      `SELECT s.company_id AS companyId, u.id AS userId, u.username
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?`
    )
    .get(createHash('sha256').update(token).digest('hex')) as
    | { companyId: number; userId: string; username: string }
    | undefined
  if (!row) return null
  const role = roleIn(row.companyId, row.userId)
  if (role === null) return null
  return { ...row, role, homeAdmin: roleIn(1, row.userId) === 'admin' }
}

/**
 * Create a session row; returns the raw token, its expiry (unix seconds)
 * and the person's role in the company the session starts in.
 */
export async function createSession(
  userId: string,
  now: number = Math.floor(Date.now() / 1000)
): Promise<{ token: string; expiresAt: number; role: CompanyRole }> {
  const db = getHomeDb()
  ensureHomeCompany(db, now)
  const companyId = signInCompany(userId)
  const token = randomBytes(32).toString('hex')
  const tokenHash = createHash('sha256').update(token).digest('hex')
  const expiresAt = now + SESSION_TTL_SECONDS

  db.prepare(
    'INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, company_id) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(nanoid(), userId, tokenHash, now, expiresAt, companyId)

  return { token, expiresAt, role: roleIn(companyId, userId) ?? 'user' }
}

/**
 * Authenticate a username/password pair. On success, issues a session.
 * On failure, records the attempt and applies the throttle policy.
 */
export async function authenticate(input: {
  username: string
  password: string
}): Promise<AuthResult> {
  const db = getHomeDb()
  const nowSec = Math.floor(Date.now() / 1000)

  const decision = decideThrottle(recentAttempts(input.username), nowSec)
  if (decision.throttled) {
    safeAudit({
      actorUserId: null,
      entity: 'auth',
      entityId: input.username,
      action: 'login',
      after: { success: false, outcome: 'throttled' },
    })
    return { ok: false, reason: 'throttled', retryAfterSeconds: decision.retryAfterSeconds }
  }

  const row = db
    .prepare(
      // Inactive (deactivated) accounts are treated exactly like unknown
      // usernames: dummy verify + `invalid_credentials`, no session.
      'SELECT id, username, password_hash, role FROM users WHERE username = ? AND deleted_at IS NULL AND is_active = 1'
    )
    .get(input.username) as UserRow | undefined

  // Constant-ish behavior: verify against a dummy hash when the user
  // does not exist so a missing username isn't distinguishable by timing.
  if (!row) {
    await verifyWithPeppers(await dummyHash(), input.password)
    recordAttempt(input.username, false)
    safeAudit({
      actorUserId: null,
      entity: 'auth',
      entityId: input.username,
      action: 'login',
      after: { success: false, outcome: 'invalid_credentials' },
    })
    return { ok: false, reason: 'invalid_credentials' }
  }

  const verified = await verifyWithPeppers(row.password_hash, input.password)
  recordAttempt(input.username, verified.ok)

  if (!verified.ok) {
    safeAudit({
      actorUserId: null,
      entity: 'auth',
      entityId: row.id,
      action: 'login',
      after: { success: false, outcome: 'invalid_credentials', username: row.username },
    })
    return { ok: false, reason: 'invalid_credentials' }
  }

  // Transparent upgrade: legacy pepper or weaker argon2 params → re-hash
  // with the primary pepper at production cost.
  if (verified.needsRehash) {
    try {
      const upgraded = await hashPassword(input.password)
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(upgraded, row.id)
    } catch (err) {
      console.warn('[auth] password rehash failed', err instanceof Error ? err.message : '')
    }
  }

  const session = await createSession(row.id)
  const user = { ...toAuthUser(row), role: session.role }
  safeAudit({
    actorUserId: row.id,
    entity: 'auth',
    entityId: row.id,
    action: 'login',
    after: { success: true, username: row.username },
  })
  return { ok: true, user, token: session.token, expiresAt: session.expiresAt }
}

/** True while the users table is completely empty (first-run setup pending). */
export function needsInitialSetup(): boolean {
  return totalUserRows() === 0
}

export type CreateInitialAdminResult =
  | { ok: true; user: AuthUser; token: string; expiresAt: number }
  | {
      ok: false
      reason: 'already_initialized' | 'weak_password' | 'invalid_username'
      detail?: string
    }

/**
 * First-run setup: create the first administrator and sign them in.
 * Only succeeds while the users table has ZERO rows (soft-deleted rows
 * included — checked again inside the insert transaction so two racing
 * calls cannot both win).
 */
export async function createInitialAdmin(
  input: { username: string; password: string },
  options: HashOptions = ARGON2_PRODUCTION
): Promise<CreateInitialAdminResult> {
  const username = input.username.trim()
  if (!/^[A-Za-z0-9._-]{3,64}$/.test(username)) {
    return { ok: false, reason: 'invalid_username' }
  }
  const policy = checkPasswordPolicy(username, input.password)
  if (policy !== null) return { ok: false, reason: 'weak_password', detail: policy }
  if (totalUserRows() > 0) return { ok: false, reason: 'already_initialized' }

  const hash = await hashPassword(input.password, options)
  const db = getHomeDb()
  const id = nanoid()
  const inserted = db.transaction(() => {
    if (totalUserRows() > 0) return false
    db.prepare('INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)').run(
      id,
      username,
      hash,
      'admin'
    )
    return true
  })()
  if (!inserted) return { ok: false, reason: 'already_initialized' }

  const session = await createSession(id)
  safeAudit({
    actorUserId: id,
    entity: 'users',
    entityId: id,
    action: 'create',
    after: { username, role: 'admin', firstRun: true },
  })
  return {
    ok: true,
    user: { id, username, role: 'admin' },
    token: session.token,
    expiresAt: session.expiresAt,
  }
}

/** Settings key: '0' turns single-user auto sign-in off (unset/'1' = on). */
export const AUTO_LOGIN_SETTING = 'auth.auto_login'

export interface AuthMode {
  /** Exactly one active (not deleted, not deactivated) account exists. */
  singleUser: boolean
  /** The admin preference (`auth.auto_login`), on unless set to '0'. */
  autoLoginEnabled: boolean
  /** Auto sign-in applies right now: single active admin + preference on. */
  autoLogin: boolean
}

/** The only active account when it is an admin, else null. */
function soleActiveAdmin(): UserRow | null {
  const rows = getHomeDb()
    .prepare(
      'SELECT id, username, password_hash, role FROM users WHERE deleted_at IS NULL AND is_active = 1 LIMIT 2'
    )
    .all() as UserRow[]
  const only = rows.length === 1 ? rows[0] : undefined
  return only && only.role === 'admin' ? only : null
}

/**
 * Single-user mode: a desktop install used by one person (one active
 * admin) skips the login screen. It switches off by itself the moment a
 * second account is active, and an admin can turn it off for good.
 */
export function getAuthMode(): AuthMode {
  const db = getHomeDb()
  const active = (
    db
      .prepare('SELECT COUNT(*) AS n FROM users WHERE deleted_at IS NULL AND is_active = 1')
      .get() as { n: number }
  ).n
  const pref = db.prepare('SELECT value FROM settings WHERE key = ?').get(AUTO_LOGIN_SETTING) as
    | { value: string | null }
    | undefined
  const autoLoginEnabled = pref?.value !== '0'
  const singleUser = active === 1
  return {
    singleUser,
    autoLoginEnabled,
    autoLogin: singleUser && autoLoginEnabled && soleActiveAdmin() !== null,
  }
}

/**
 * Sign the sole admin in without a password — only while `getAuthMode()`
 * says auto sign-in applies (re-checked here, never trusted from the
 * renderer). Audited as a login with `method: 'auto'`.
 */
export async function autoLogin(): Promise<
  { ok: true; user: AuthUser; token: string; expiresAt: number } | { ok: false }
> {
  if (!getAuthMode().autoLogin) return { ok: false }
  const row = soleActiveAdmin()
  if (!row) return { ok: false }
  const session = await createSession(row.id)
  safeAudit({
    actorUserId: row.id,
    entity: 'auth',
    entityId: row.id,
    action: 'login',
    after: { success: true, username: row.username, method: 'auto' },
  })
  return {
    ok: true,
    user: { ...toAuthUser(row), role: session.role },
    token: session.token,
    expiresAt: session.expiresAt,
  }
}

/** Every users row, soft-deleted included (first-run must never re-open). */
function totalUserRows(): number {
  const db = getHomeDb()
  return (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n
}

/**
 * Validate a raw session token → user (or a structured failure). The role
 * is the one in the session's company; a session whose membership is gone
 * counts as revoked.
 */
export async function validateSession(token: string): Promise<SessionValidation> {
  const db = getHomeDb()
  const tokenHash = createHash('sha256').update(token).digest('hex')
  const nowSec = Math.floor(Date.now() / 1000)
  ensureHomeCompany(db, nowSec)

  const row = db
    .prepare(
      `SELECT s.revoked_at AS revokedAt, s.expires_at AS expiresAt, s.company_id AS companyId,
              u.id, u.username
         FROM sessions s
         JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND u.deleted_at IS NULL`
    )
    .get(tokenHash) as
    | {
        revokedAt: number | null
        expiresAt: number
        companyId: number
        id: string
        username: string
      }
    | undefined

  if (!row) return { ok: false, reason: 'invalid' }
  if (row.revokedAt !== null) return { ok: false, reason: 'revoked' }
  if (row.expiresAt <= nowSec) return { ok: false, reason: 'expired' }
  const role = roleIn(row.companyId, row.id)
  if (role === null) return { ok: false, reason: 'revoked' }

  return {
    ok: true,
    user: { id: row.id, username: row.username, role },
    expiresAt: row.expiresAt,
  }
}

/**
 * Revoke a session by token. Idempotent. `reason` distinguishes an
 * explicit logout from an idle lock in the audit trail.
 */
export async function logout(token: string, reason: 'logout' | 'lock' = 'logout'): Promise<void> {
  const db = getHomeDb()
  const tokenHash = createHash('sha256').update(token).digest('hex')
  const live = db
    .prepare('SELECT user_id AS userId FROM sessions WHERE token_hash = ? AND revoked_at IS NULL')
    .get(tokenHash) as { userId: string } | undefined
  db.prepare('UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL').run(
    Math.floor(Date.now() / 1000),
    tokenHash
  )
  if (live) {
    safeAudit({
      actorUserId: live.userId,
      entity: 'auth',
      entityId: live.userId,
      action: 'logout',
      after: { via: reason },
    })
  }
}

// Re-export the throttle constants so tests (and future callers) can
// assert the policy without importing the module twice.
export { MAX_FAILURES, WINDOW_SECONDS }
