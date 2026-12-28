/**
 * Per-IPC-call actor context.
 *
 * The IPC dispatcher resolves the caller's session (main-side, keyed by
 * `event.sender.id`) and runs the handler inside `runWithActor`. Anything
 * downstream (services, the audit writer) can read the authenticated actor
 * with `getCurrentActor()` instead of trusting an id supplied by the renderer.
 *
 * Outside an IPC call (boot, scheduler, tests) the actor is `null`.
 */

import { AsyncLocalStorage } from 'node:async_hooks'

export type ActorRole = 'admin' | 'user'

export interface Actor {
  userId: string
  username: string
  /** The role in the company the session is in. */
  role: ActorRole
  /** The company the session is in; company 1 when absent. */
  companyId?: number | undefined
  /** Whether the person is an administrator of company 1 (the main company). */
  homeAdmin?: boolean | undefined
}

interface CallContext {
  readonly actor: Actor | null
  /** The window (webContents id) that made the call. */
  readonly senderId: number | undefined
}

const storage = new AsyncLocalStorage<CallContext>()

export function runWithActor<T>(actor: Actor | null, fn: () => T, senderId?: number): T {
  return storage.run({ actor, senderId }, fn)
}

export function getCurrentActor(): Actor | null {
  return storage.getStore()?.actor ?? null
}

/** The window that made the current IPC call, if any. */
export function getCurrentSenderId(): number | undefined {
  return storage.getStore()?.senderId
}

/** The company the caller's session is in (company 1 outside a call). */
export function actorCompanyId(actor: Actor | null = getCurrentActor()): number {
  return actor?.companyId ?? 1
}

/** True when the actor administers company 1, which owns install-wide actions. */
export function isHomeAdmin(actor: Actor): boolean {
  return actor.homeAdmin ?? (actorCompanyId(actor) === 1 && actor.role === 'admin')
}

/** Convenience for audit rows: the authenticated user id, or null. */
export function getCurrentActorUserId(): string | null {
  return getCurrentActor()?.userId ?? null
}
