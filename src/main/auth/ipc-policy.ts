/**
 * IPC authorization policy + guard.
 *
 * Every `ipcMain.handle` registration in `src/main/ipc/index.ts` is wrapped
 * by `guardIpcHandler`, which, BEFORE the channel handler runs:
 *
 *   1. Validates the sender frame: only the app's own top-level frame
 *      (the packaged `file://…/renderer/` page, or the dev-server origin in
 *      unpackaged builds) may call into main. Anything else (a navigated
 *      frame, an iframe, a stray webContents) is rejected as FORBIDDEN.
 *   2. Looks up the channel's policy — `public | authenticated | admin`.
 *      Channels NOT listed default to `authenticated` (fail closed), so a
 *      new channel is never accidentally public.
 *   3. Resolves the caller's actor from the main-side session registry
 *      (keyed by `event.sender.id`) and rejects with UNAUTHENTICATED /
 *      FORBIDDEN as needed.
 *   4. Runs the handler inside `runWithActor(actor, …)` so services and the
 *      audit writer can read the authenticated user with
 *      `getCurrentActorUserId()` instead of trusting renderer payloads.
 *   5. Company channels (`./channel-scope.ts`) run on the database file of
 *      the company the caller's session is in, never one named by a payload.
 *
 * Electron-free (structural event type) so tests can drive it directly.
 */
import { resolve as resolvePath, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInCompany } from '../db/company-context'
import { isCompanyAvailable } from '../db/company-pool'
import { type Actor, actorCompanyId, isHomeAdmin, runWithActor } from './actor-context'
import { scopeFor } from './channel-scope'
import { clearSession, getSessionActor } from './session-registry'

export type ChannelPolicy = 'public' | 'authenticated' | 'admin'

/**
 * Explicit per-channel policy. Every channel in `src/shared/ipc.ts` was
 * classified deliberately; channels omitted here are `authenticated`.
 */
export const CHANNEL_POLICY: Readonly<Record<string, ChannelPolicy>> = {
  // ── Public: must work before any user exists / before login ──────────
  'auth:login': 'public',
  'auth:validateSession': 'public',
  'auth:logout': 'public',
  'auth:lock': 'public',
  'auth:needsSetup': 'public',
  'auth:createInitialAdmin': 'public',
  // Single-user mode: main re-checks "exactly one active admin" itself.
  'auth:getMode': 'public',
  'auth:autoLogin': 'public',
  'app:healthcheck': 'public',
  // The language switch is on the login screen too.
  'app:setUiLocale': 'public',

  // ── Admin-only ───────────────────────────────────────────────────────
  'backup:createNow': 'admin',
  'backup:list': 'admin',
  'backup:prune': 'admin',
  'restore:listPending': 'admin',
  'restore:request': 'admin',
  'restore:lastResult': 'admin',
  'support:generateBundle': 'admin',
  'trash:list': 'admin',
  'trash:restore': 'admin',
  'import:run': 'admin',
  'audit:list': 'admin',
  'audit:entities': 'admin',
  'sequences:update': 'admin',
  'fx:setRate': 'admin',
  // Purchase requests are decided by administrators.
  'purchaseRequests:approve': 'admin',
  'purchaseRequests:reject': 'admin',
  'purchaseRequests:setConfig': 'admin',
  // CRM pipeline setup, employee links and attendance corrections.
  'crm:saveStages': 'admin',
  'hr:listEmployeeLinks': 'admin',
  'hr:setEmployeeUser': 'admin',
  'attendance:save': 'admin',
  'attendance:delete': 'admin',
  'attendance:importPunches': 'admin',
  'attendance:monthlyReport': 'admin',
  // Leave rules and decisions; expense approval, payment and advances.
  'hr:getConfig': 'admin',
  'hr:setConfig': 'admin',
  'leave:saveTypes': 'admin',
  'leave:setEntitlement': 'admin',
  'leave:decideRequest': 'admin',
  'expenses:saveCategory': 'admin',
  'expenses:decideClaim': 'admin',
  'expenses:payClaim': 'admin',
  'expenses:voidClaim': 'admin',
  'expenses:issueAdvance': 'admin',
  'expenses:returnAdvance': 'admin',
  'expenses:voidAdvance': 'admin',
  // B2: users:* is admin by prefix (see ADMIN_PREFIXES).
  'users:list': 'admin',
  'users:create': 'admin',
  'users:update': 'admin',
  'users:resetPassword': 'admin',
  'company:update': 'admin',
  // E-invoice seller identity and email settings.
  'einvoice:setConfig': 'admin',
  'mail:getSettings': 'admin',
  'mail:setSettings': 'admin',
  'mail:test': 'admin',

  // ── Authenticated (listed for clarity; also the default) ─────────────
  'settings:get': 'authenticated',
  // Per-key role is enforced by the settings allow-list.
  'settings:set': 'authenticated',
  'import:pickFile': 'authenticated',
  'import:previewRows': 'authenticated',
  'assets:runDepreciation': 'admin',
  'assets:dispose': 'admin',
  'cashAccounts:create': 'admin',
  'cashAccounts:update': 'admin',
  // Region, tax and currency setup, and installing an update.
  'region:apply': 'admin',
  'taxes:save': 'admin',
  'taxes:setDefaults': 'admin',
  'currencies:setActive': 'admin',
  'updates:install': 'admin',
  // Several companies in one install.
  'companies:create': 'admin',
  'companies:rename': 'admin',
  'companies:removeMember': 'admin',
  'import:saveMapping': 'authenticated',
  'import:listMappings': 'authenticated',
  'import:deleteMapping': 'authenticated',
}

/**
 * Namespace-level admin rules so channels added later by other modules
 * inherit the right policy without touching this table.
 */
const ADMIN_PREFIXES = [
  'backup:',
  'restore:',
  'support:',
  'trash:',
  'audit:',
  'users:',
  // Salaries and tax IDs: administrators only.
  'payroll:',
  'offsite:',
] as const

/**
 * Actions on the whole install (every company's backups, updates, new
 * companies): only an administrator of company 1 may run them.
 */
export const INSTALL_ADMIN_CHANNELS: readonly string[] = [
  'backup:createNow',
  'backup:list',
  'backup:prune',
  'restore:lastResult',
  'restore:listPending',
  'restore:request',
  'offsite:configure',
  'offsite:copyNow',
  'offsite:disable',
  'offsite:getStatus',
  'offsite:pickBackupFile',
  'offsite:pickFolder',
  'offsite:restoreFromFile',
  'support:generateBundle',
  'updates:install',
  'companies:create',
]

export function policyFor(channel: string): ChannelPolicy {
  const explicit = CHANNEL_POLICY[channel]
  if (explicit !== undefined) return explicit
  if (ADMIN_PREFIXES.some((p) => channel.startsWith(p))) return 'admin'
  // Accounting period close / reopen / lock — any channel naming a period.
  if (channel.startsWith('accounting:') && /period/i.test(channel)) return 'admin'
  // User management, whatever namespace it lands in.
  if (/^auth:(create|update|delete|list|reset)User/i.test(channel)) return 'admin'
  return 'authenticated'
}

export type IpcAuthErrorCode = 'UNAUTHENTICATED' | 'FORBIDDEN'

export type IpcAuthError = {
  ok: false
  code: IpcAuthErrorCode
  reason: IpcAuthErrorCode
  message: string
}

function authError(code: IpcAuthErrorCode, message: string): IpcAuthError {
  return { ok: false, code, reason: code, message }
}

export type CompanyNotFound = { ok: false; code: 'COMPANY_NOT_FOUND'; message: string }

/** The one answer for "no such company", "not a member" and "file missing". */
export function companyNotFound(companyId: number): CompanyNotFound {
  return { ok: false, code: 'COMPANY_NOT_FOUND', message: `company_not_found: ${companyId}` }
}

/** Minimal structural view of an `IpcMainInvokeEvent`. */
export interface GuardEvent {
  readonly sender: {
    readonly id: number
    once?: (event: 'destroyed', listener: () => void) => unknown
  }
  readonly senderFrame?: {
    readonly url: string
    readonly parent?: unknown
  } | null
}

export interface SenderTrustOptions {
  /** Dev-server origin (unpackaged builds only), e.g. `http://localhost:5173`. */
  readonly devOrigin?: string | undefined
  /** Absolute directory holding the built renderer (`dist/renderer`). */
  readonly rendererDir: string
}

/**
 * Build a predicate that accepts only the app's own renderer URLs:
 * `file:` URLs inside `rendererDir`, or (dev only) the dev-server origin.
 */
export function createSenderUrlValidator(opts: SenderTrustOptions): (url: string) => boolean {
  const isWin = process.platform === 'win32'
  const norm = (p: string) => {
    const r = resolvePath(p)
    return isWin ? r.toLowerCase() : r
  }
  const rendererRoot = norm(opts.rendererDir)
  return (url: string) => {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return false
    }
    if (opts.devOrigin && parsed.origin === new URL(opts.devOrigin).origin) return true
    if (parsed.protocol !== 'file:') return false
    // Reject UNC-style file://host/share URLs outright.
    if (parsed.host !== '') return false
    let filePath: string
    try {
      filePath = norm(fileURLToPath(parsed))
    } catch {
      return false
    }
    return filePath === rendererRoot || filePath.startsWith(rendererRoot + sep)
  }
}

export interface GuardOptions {
  /** Returns true when the sender frame URL belongs to the app. */
  readonly isTrustedSenderUrl: (url: string) => boolean
}

/** webContents ids that already have a `destroyed` cleanup listener. */
const watchedSenders = new Set<number>()

/** Drop the session binding when the webContents goes away (once per id). */
function watchSender(event: GuardEvent): void {
  const id = event.sender.id
  if (watchedSenders.has(id) || typeof event.sender.once !== 'function') return
  watchedSenders.add(id)
  event.sender.once('destroyed', () => {
    clearSession(id)
    watchedSenders.delete(id)
  })
}

/**
 * Decide whether `event` may invoke `channel`. Returns the actor (null for
 * public channels with no session) or a structured auth error.
 */
export function authorizeIpc(
  channel: string,
  event: GuardEvent,
  opts: GuardOptions
): { ok: true; actor: Actor | null } | IpcAuthError {
  const frame = event.senderFrame
  if (!frame || !opts.isTrustedSenderUrl(frame.url)) {
    return authError('FORBIDDEN', `Untrusted IPC sender for "${channel}"`)
  }
  // Only the top-level frame may call into main (no iframes).
  if (frame.parent !== undefined && frame.parent !== null) {
    return authError('FORBIDDEN', `IPC from a sub-frame is not allowed for "${channel}"`)
  }

  const actor = getSessionActor(event.sender.id)
  const policy = policyFor(channel)
  if (policy === 'public') return { ok: true, actor }
  if (!actor) return authError('UNAUTHENTICATED', `Sign in required for "${channel}"`)
  if (policy === 'admin' && actor.role !== 'admin') {
    return authError('FORBIDDEN', `Administrator role required for "${channel}"`)
  }
  if (INSTALL_ADMIN_CHANNELS.includes(channel) && !isHomeAdmin(actor)) {
    return authError('FORBIDDEN', `Administrator of the main company required for "${channel}"`)
  }
  return { ok: true, actor }
}

/**
 * Wrap a channel handler with sender validation, the policy check and
 * `runWithActor`. The wrapped handler receives the same `(event, payload)`.
 */
export function guardIpcHandler<E extends GuardEvent, R>(
  channel: string,
  handler: (event: E, payload: unknown) => R,
  opts: GuardOptions
): (event: E, payload: unknown) => R | IpcAuthError | CompanyNotFound {
  return (event: E, payload: unknown) => {
    const decision = authorizeIpc(channel, event, opts)
    if (!decision.ok) return decision
    watchSender(event)
    const { actor } = decision
    const run = () => handler(event, payload)
    if (!actor || scopeFor(channel) === 'global') return runWithActor(actor, run, event.sender.id)
    const companyId = actorCompanyId(actor)
    if (!isCompanyAvailable(companyId)) return companyNotFound(companyId)
    return runWithActor(actor, () => runInCompany(companyId, run), event.sender.id)
  }
}
