/**
 * Who may call each channel, and which database it runs on.
 *
 * `npm run gen:channels` copies the answers into
 * `crates/erp-core/channels.json`; the Rust core enforces them (`guard.rs`).
 * Nothing in the UI imports this file.
 *
 *   public         works before anyone signs in
 *   authenticated  any signed-in user; also the default for a channel that
 *                  is not listed, so a new one is never public by accident
 *   admin          administrators only
 */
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
  // Single-user mode: the core re-checks "exactly one active admin" itself.
  'auth:getMode': 'public',
  'auth:autoLogin': 'public',
  // Forgot password: the recovery code is the proof, and it is throttled.
  'auth:resetWithRecoveryCode': 'public',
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
  // Everyone else asks an administrator for a new password.
  'auth:createRecoveryCode': 'admin',
  'auth:getRecoveryStatus': 'admin',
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

/**
 * Which database a channel runs on (plan multi-company, D2).
 *
 *   global   the home file (company 1's file, which also holds people,
 *            sign-ins and the list of companies)
 *   company  the file of the company the caller's session is in
 *
 * Anything not listed is `company`, so a new channel can never read
 * another company's data by accident.
 */
export type ChannelScope = 'global' | 'company'

export const GLOBAL_SCOPE_PREFIXES = [
  'app:',
  'auth:',
  'backup:',
  'companies:',
  'offsite:',
  'restore:',
  'support:',
  'updates:',
  'users:',
] as const

export function scopeFor(channel: string): ChannelScope {
  return GLOBAL_SCOPE_PREFIXES.some((p) => channel.startsWith(p)) ? 'global' : 'company'
}
