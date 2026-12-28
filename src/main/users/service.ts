/**
 * User management (admin) — Phase 1, B2.
 *
 *   listUsers       every non-deleted user (never the password hash)
 *   createUser      username + display name + password + role
 *   updateUser      display name / role / active flag
 *   resetPassword   admin sets a new password for a user
 *
 * Security rules:
 *   - Passwords are hashed by the auth service (`hashPassword`: argon2id
 *     with the install pepper) and must pass `checkPasswordPolicy`.
 *   - An admin can never deactivate or demote THEMSELVES, and the LAST
 *     active admin can never be deactivated or demoted (the install would
 *     be locked out of admin functions).
 *   - Deactivating, demoting/promoting or resetting another user's
 *     password revokes that user's sessions (DB `revoked_at` + the
 *     main-side session registry), so the change applies immediately.
 *     `auth/service.ts#authenticate` refuses inactive users.
 *   - Every mutation is audited (entity 'users'); hashes/passwords never
 *     reach the audit row.
 *
 * Several companies (plan multi-company, D9): people are shared by the
 * whole install, roles belong to a company. Everything here reads and
 * changes the role in the caller's current company, and "admin" above
 * means admin of that company. A name, a password or the active flag
 * affects the person everywhere, so changing those needs an admin of every
 * company the person belongs to.
 */
import { nanoid } from 'nanoid'
import { audit } from '../audit/writer'
import { actorCompanyId, getCurrentActor } from '../auth/actor-context'
import {
  ARGON2_PRODUCTION,
  checkPasswordPolicy,
  type HashOptions,
  hashPassword,
  type UserRole,
} from '../auth/service'
import { clearSessionsForUser } from '../auth/session-registry'
import { ensureHomeCompany, memberCompanies, roleIn, syncUserEverywhere } from '../db/company-pool'
import { getHomeDb } from '../db/connection'

export interface ManagedUser {
  id: string
  username: string
  displayName: string | null
  role: UserRole
  isActive: boolean
  createdAt: number
  updatedAt: number
  /** Latest session creation time (unix seconds), or null if never signed in. */
  lastLoginAt: number | null
  /** Whether the person belongs to the caller's current company. */
  member: boolean
}

export type UserErrorCode =
  | 'USERS_NOT_FOUND'
  | 'USERS_USERNAME_TAKEN'
  | 'USERS_INVALID_USERNAME'
  | 'USERS_WEAK_PASSWORD'
  | 'USERS_CANNOT_MODIFY_SELF'
  | 'USERS_LAST_ADMIN'
  | 'USERS_OUTSIDE_ADMIN_SCOPE'
  | 'USERS_LAST_COMPANY'

export class UserManagementError extends Error {
  constructor(
    readonly code: UserErrorCode,
    message: string,
    readonly detail?: string
  ) {
    super(message)
    this.name = 'UserManagementError'
  }
}

interface UserRow {
  id: string
  username: string
  display_name: string | null
  is_active: number
  created_at: number
  updated_at: number
  last_login_at: number | null
}

const USER_SELECT = `SELECT u.id, u.username, u.display_name, u.is_active, u.created_at, u.updated_at,
  (SELECT MAX(s.created_at) FROM sessions s WHERE s.user_id = u.id) AS last_login_at
  FROM users u`

const USERNAME_RE = /^[A-Za-z0-9._-]{3,64}$/

/** The audited shape of a person, with their role in one company. */
function auditedUser(r: UserRow, role: UserRole | null): Omit<ManagedUser, 'member'> {
  return {
    id: r.id,
    username: r.username,
    displayName: r.display_name,
    role: role ?? 'user',
    isActive: r.is_active === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastLoginAt: r.last_login_at,
  }
}

function toUser(r: UserRow, companyId: number): ManagedUser {
  const role = roleIn(companyId, r.id)
  return { ...auditedUser(r, role), member: role !== null }
}

function readUser(id: string): UserRow | undefined {
  return getHomeDb().prepare(`${USER_SELECT} WHERE u.id = ? AND u.deleted_at IS NULL`).get(id) as
    | UserRow
    | undefined
}

function normalizeDisplayName(v: string | null | undefined): string | null {
  const t = (v ?? '').trim()
  return t === '' ? null : t.slice(0, 120)
}

/** Revoke every live session of `userId` (DB + main-side registry). */
export function revokeUserSessions(userId: string): void {
  getHomeDb()
    .prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
    .run(Math.floor(Date.now() / 1000), userId)
  clearSessionsForUser(userId)
}

export function listUsers(): ManagedUser[] {
  ensureHomeCompany()
  const companyId = actorCompanyId()
  return (
    getHomeDb()
      .prepare(`${USER_SELECT} WHERE u.deleted_at IS NULL ORDER BY u.username ASC`)
      .all() as UserRow[]
  ).map((row) => toUser(row, companyId))
}

export async function createManagedUser(
  input: { username: string; displayName?: string | null; password: string; role: UserRole },
  options: HashOptions = ARGON2_PRODUCTION
): Promise<ManagedUser> {
  const username = input.username.trim()
  if (!USERNAME_RE.test(username)) {
    throw new UserManagementError('USERS_INVALID_USERNAME', `invalid_username: ${username}`)
  }
  const policy = checkPasswordPolicy(username, input.password)
  if (policy !== null) {
    throw new UserManagementError('USERS_WEAK_PASSWORD', 'weak_password', policy)
  }
  const hash = await hashPassword(input.password, options)
  const db = getHomeDb()
  const id = nanoid()
  const now = Math.floor(Date.now() / 1000)
  const companyId = actorCompanyId()
  ensureHomeCompany(db, now)
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) {
      throw new UserManagementError('USERS_USERNAME_TAKEN', `username_taken: ${username}`)
    }
    db.prepare(
      `INSERT INTO users (id, username, password_hash, role, display_name, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`
    ).run(
      id,
      username,
      hash,
      companyId === 1 ? input.role : 'user',
      normalizeDisplayName(input.displayName),
      now,
      now
    )
    setMembership(companyId, id, input.role)
    audit({
      actorUserId: null,
      entity: 'users',
      entityId: id,
      action: 'create',
      after: auditedUser(readUser(id) as UserRow, input.role),
    })
  })()
  syncUserEverywhere(id)
  return toUser(readUser(id) as UserRow, companyId)
}

/** Write a membership; in company 1 the role is `users.role` as well. */
export function setMembership(companyId: number, userId: string, role: UserRole): void {
  const db = getHomeDb()
  db.prepare(
    `INSERT INTO company_users (company_id, user_id, role, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (company_id, user_id) DO UPDATE SET role = excluded.role`
  ).run(companyId, userId, role, Math.floor(Date.now() / 1000))
  if (companyId === 1) db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, userId)
}

/** Active admins of a company who can still sign in. */
function activeAdminCount(companyId: number): number {
  return (
    getHomeDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM company_users m JOIN users u ON u.id = m.user_id
          WHERE m.company_id = ? AND CASE WHEN m.company_id = 1 THEN u.role ELSE m.role END = 'admin'
            AND u.is_active = 1 AND u.deleted_at IS NULL`
      )
      .get(companyId) as { n: number }
  ).n
}

/** True when the company would have no active admin left without `userId`. */
export function isLastActiveAdmin(companyId: number, userId: string): boolean {
  const row = readUser(userId)
  return (
    row?.is_active === 1 &&
    roleIn(companyId, userId) === 'admin' &&
    activeAdminCount(companyId) <= 1
  )
}

/**
 * Changing the person themself (not just their role here) needs an admin
 * of every company they belong to.
 */
function requireAdminEverywhere(targetId: string): void {
  const actor = getCurrentActor()
  if (!actor) return
  const callerRole = (id: number) =>
    id === actorCompanyId(actor) ? actor.role : roleIn(id, actor.userId)
  if (memberCompanies(targetId).some((id) => callerRole(id) !== 'admin')) {
    throw new UserManagementError(
      'USERS_OUTSIDE_ADMIN_SCOPE',
      `user_outside_admin_scope: ${targetId}`
    )
  }
}

export function updateManagedUser(input: {
  id: string
  displayName?: string | null | undefined
  role?: UserRole | undefined
  isActive?: boolean | undefined
}): ManagedUser {
  const db = getHomeDb()
  const actor = getCurrentActor()
  const companyId = actorCompanyId(actor)
  ensureHomeCompany(db)
  db.transaction(() => {
    const before = readUser(input.id)
    if (!before) throw new UserManagementError('USERS_NOT_FOUND', `user_not_found: ${input.id}`)
    if (input.displayName !== undefined || input.isActive !== undefined) {
      requireAdminEverywhere(input.id)
    }
    const roleBefore = roleIn(companyId, input.id)
    const role = input.role ?? roleBefore
    const isActive = input.isActive ?? before.is_active === 1
    const demoting = roleBefore === 'admin' && role !== 'admin'
    const deactivating = before.is_active === 1 && !isActive
    if ((demoting || deactivating) && actor?.userId === input.id) {
      throw new UserManagementError('USERS_CANNOT_MODIFY_SELF', 'cannot_demote_or_deactivate_self')
    }
    // Deactivating signs the person out of every company they administer.
    const affected = deactivating ? memberCompanies(input.id) : demoting ? [companyId] : []
    if (affected.some((id) => isLastActiveAdmin(id, input.id))) {
      throw new UserManagementError('USERS_LAST_ADMIN', 'cannot_remove_last_active_admin')
    }
    const displayName =
      input.displayName === undefined
        ? before.display_name
        : normalizeDisplayName(input.displayName)
    db.prepare('UPDATE users SET display_name = ?, is_active = ?, updated_at = ? WHERE id = ?').run(
      displayName,
      isActive ? 1 : 0,
      Math.floor(Date.now() / 1000),
      input.id
    )
    if (role !== null && role !== roleBefore) setMembership(companyId, input.id, role)
    if (deactivating || role !== roleBefore) revokeUserSessions(input.id)
    audit({
      actorUserId: null,
      entity: 'users',
      entityId: input.id,
      action: 'update',
      before: auditedUser(before, roleBefore),
      after: auditedUser(readUser(input.id) as UserRow, role),
    })
  })()
  syncUserEverywhere(input.id)
  return toUser(readUser(input.id) as UserRow, companyId)
}

export async function resetManagedUserPassword(
  input: { id: string; newPassword: string },
  options: HashOptions = ARGON2_PRODUCTION
): Promise<ManagedUser> {
  ensureHomeCompany()
  const target = readUser(input.id)
  if (!target) throw new UserManagementError('USERS_NOT_FOUND', `user_not_found: ${input.id}`)
  requireAdminEverywhere(input.id)
  const policy = checkPasswordPolicy(target.username, input.newPassword)
  if (policy !== null) {
    throw new UserManagementError('USERS_WEAK_PASSWORD', 'weak_password', policy)
  }
  const hash = await hashPassword(input.newPassword, options)
  const db = getHomeDb()
  const actor = getCurrentActor()
  db.transaction(() => {
    const res = db
      .prepare(
        'UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL'
      )
      .run(hash, Math.floor(Date.now() / 1000), input.id)
    if (res.changes !== 1) {
      throw new UserManagementError('USERS_NOT_FOUND', `user_not_found: ${input.id}`)
    }
    // Sign the user out everywhere — except when an admin resets their own
    // password (keep the current session alive).
    if (actor?.userId !== input.id) revokeUserSessions(input.id)
    audit({
      actorUserId: null,
      entity: 'users',
      entityId: input.id,
      action: 'update',
      after: { credentialReset: true, username: target.username },
    })
  })()
  syncUserEverywhere(input.id)
  return toUser(readUser(input.id) as UserRow, actorCompanyId(actor))
}
