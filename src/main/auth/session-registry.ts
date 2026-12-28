/**
 * Main-side session registry — the ONLY source of truth for "who is the
 * renderer calling as".
 *
 * Sessions are keyed by `webContents.id` (`event.sender.id` in an IPC
 * handler). A binding is created when:
 *   - `auth:login` succeeds,
 *   - `auth:createInitialAdmin` succeeds (first-run setup),
 *   - `auth:validateSession` succeeds for a stored token (re-bind after a
 *     renderer reload — the webContents id survives a reload, but the
 *     renderer has to prove it still holds a valid, unexpired token).
 *
 * A binding is removed on `auth:logout`, `auth:lock`, expiry, and when the
 * webContents is destroyed. The renderer can never set or forge a binding:
 * it only ever sends credentials or a token, and main decides.
 *
 * Pure module (no Electron import) so the dispatcher policy is unit-testable.
 */
import { createHash } from 'node:crypto'
import type { Actor } from './actor-context'

interface BoundSession {
  readonly actor: Actor
  /** sha256 of the raw session token (never the token itself). */
  readonly tokenHash: string
  /** Unix epoch seconds. */
  readonly expiresAt: number
}

const sessions = new Map<number, BoundSession>()

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** Bind (or replace) the session for a webContents. */
export function bindSession(
  senderId: number,
  actor: Actor,
  token: string,
  expiresAt: number
): void {
  sessions.set(senderId, {
    actor: { ...actor },
    tokenHash: hashSessionToken(token),
    expiresAt,
  })
}

/**
 * Resolve the actor bound to a webContents, or null when there is no
 * binding or it has expired (an expired binding is dropped eagerly).
 */
export function getSessionActor(
  senderId: number,
  nowSec: number = Math.floor(Date.now() / 1000)
): Actor | null {
  const bound = sessions.get(senderId)
  if (!bound) return null
  if (bound.expiresAt <= nowSec) {
    sessions.delete(senderId)
    return null
  }
  return bound.actor
}

/**
 * Move a window's session to another company. Returns the session's token
 * hash (to update its row), or null when the window has no session.
 */
export function switchSessionCompany(
  senderId: number,
  company: { companyId: number; role: Actor['role']; homeAdmin: boolean }
): string | null {
  const bound = sessions.get(senderId)
  if (!bound) return null
  sessions.set(senderId, { ...bound, actor: { ...bound.actor, ...company } })
  return bound.tokenHash
}

/** Remove the binding for one webContents (logout / lock / destroyed). */
export function clearSession(senderId: number): void {
  sessions.delete(senderId)
}

/** Remove every binding that uses this raw token (token revoked). */
export function clearSessionsForToken(token: string): void {
  const tokenHash = hashSessionToken(token)
  for (const [id, bound] of sessions) {
    if (bound.tokenHash === tokenHash) sessions.delete(id)
  }
}

/**
 * Remove every binding that belongs to `userId` (user deactivated,
 * demoted or password reset by an admin). Returns how many were removed.
 */
export function clearSessionsForUser(userId: string): number {
  let removed = 0
  for (const [id, bound] of sessions) {
    if (bound.actor.userId === userId) {
      sessions.delete(id)
      removed++
    }
  }
  return removed
}

/** Test-only: drop every binding. */
export function _resetSessionRegistryForTests(): void {
  sessions.clear()
}
