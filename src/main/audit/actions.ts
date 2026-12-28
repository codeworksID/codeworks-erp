/**
 * Audit action enumeration (plan todo 10).
 *
 * The 13 verbs the `audit_log.action` CHECK constraint accepts. The
 * plan text listed `'restore'` twice; we split it into:
 *   - `'restore'`    — entity-level restoration (undoing a soft-delete).
 *   - `'restore_db'` — database-level restore from a backup file.
 *
 * Adding a verb requires lockstep updates in three places (no
 * compile-time link between the SQL CHECK and this TS enum):
 *   1. `auditLog` table's CHECK constraint in `src/main/db/schema.ts`,
 *   2. `AUDIT_ACTIONS` below,
 *   3. `auditEntrySchema` in `src/main/audit/writer.ts`.
 */
export const AUDIT_ACTIONS = [
  'create',
  'update',
  'save',
  'post',
  'void',
  'delete',
  'restore',
  'login',
  'logout',
  'license_activate',
  'license_deactivate',
  'backup',
  'restore_db',
] as const

export type AuditAction = (typeof AUDIT_ACTIONS)[number]

export function isAuditAction(value: unknown): value is AuditAction {
  return typeof value === 'string' && (AUDIT_ACTIONS as readonly string[]).includes(value)
}
