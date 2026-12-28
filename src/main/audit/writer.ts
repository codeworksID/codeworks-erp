/**
 * Audit log writer (plan todo 10) — main-process module.
 *
 * Contract:
 *   `audit(entry)`          Zod-validates the entry and INSERTS it
 *                           synchronously on the DB singleton. Because
 *                           better-sqlite3 is synchronous, the insert
 *                           joins whatever transaction the caller has
 *                           open: business work that rolls back takes
 *                           its audit row with it, and committed work
 *                           can never lose its audit row to a crash
 *                           between commit and a deferred flush. (The
 *                           old setImmediate queue had both problems.)
 *                           Returns `void` — the public signature is
 *                           unchanged.
 *
 *   `auditRowInsert(db, e)` Same, against an explicit handle (used by
 *                           the post-restore audit, which runs before
 *                           any singleton-dependent code).
 *
 *   `verifyAuditChain(db)`  Walk the hash chain and report the first
 *                           broken row (see "Hash chain" below).
 *
 *   `flushSync()`           Kept for API compatibility — a no-op now
 *                           that writes are synchronous. Safe to call on
 *                           quit (it never touches the DB).
 *
 * Actor attribution:
 *   When the caller passes `actorUserId: null/undefined`, the writer
 *   uses `getCurrentActorUserId()` — the authenticated user the IPC
 *   dispatcher bound to this call. Renderer-supplied ids are never
 *   needed. Outside an IPC call (boot, scheduler) the actor is null.
 *
 * Hash chain (tamper evidence):
 *   When `audit_log` has the `prev_hash` / `row_hash` columns (added by
 *   migration together with append-only triggers), every row stores
 *     prev_hash = row_hash of the previous row (by rowid; '' for the first)
 *     row_hash  = sha256(prev_hash + canonicalJson(row fields))
 *   so editing or deleting any row breaks every later link. On older
 *   schemas (columns absent) rows are written without hashes.
 *
 * Retention:
 *   `audit_log` is APPEND-ONLY (BEFORE UPDATE / BEFORE DELETE triggers
 *   abort). Rows are kept for the life of the database — Indonesian
 *   bookkeeping rules require at least 10 years of records, and a
 *   pruned chain could not be verified. `pruneAuditLog` is therefore a
 *   no-op kept only for API compatibility. Archiving, if ever needed,
 *   must be an offline export + new-DB operation, not a DELETE.
 *
 * PII guard:
 *   `before_json` and `after_json` are sanitized before they reach
 *   the DB. Any key matching the denylist (case-insensitive: password,
 *   token, secret, key, hash, cookie, authorization) is stripped from
 *   objects at any depth, except boolean values (a flag such as
 *   `passwordStored` cannot carry a secret). We STRIP rather than throw so a typo in a
 *   nested field doesn't crash the IPC handler; the row still lands
 *   with the PII removed and a console.warn records what was dropped.
 *
 * Tests: `tests/audit-writer.test.ts`.
 */
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { AUDIT_ACTIONS, type AuditAction } from './actions'

/** Zod schema for an audit entry. Coerced at the boundary. */
export const auditEntrySchema = z.object({
  /** null/undefined → the current IPC actor (`getCurrentActorUserId()`). */
  actorUserId: z.string().min(1).nullish(),
  entity: z.string().min(1),
  entityId: z.string().min(1),
  action: z.enum(AUDIT_ACTIONS),
  before: z.unknown().optional(),
  after: z.unknown().optional(),
  tsUtc: z.number().int().nonnegative().optional(),
})

export type AuditEntry = z.input<typeof auditEntrySchema>

/**
 * @deprecated Retention is unlimited (append-only log); kept so old
 * imports compile.
 */
export const DEFAULT_RETENTION_DAYS = 365

/** PII denylist. Case-insensitive substring match. */
const PII_DENYLIST: readonly string[] = [
  'password',
  'token',
  'secret',
  'key',
  'hash',
  'cookie',
  'authorization',
]

/** The persisted fields covered by `row_hash`. */
interface AuditRowFields {
  readonly id: string
  readonly actorUserId: string | null
  readonly entity: string
  readonly entityId: string
  readonly action: AuditAction | string
  readonly beforeJson: string | null
  readonly afterJson: string | null
  readonly tsUtc: number
}

/** Canonical (sorted-key, no whitespace) JSON of the hashed row fields. */
export function canonicalAuditJson(row: AuditRowFields): string {
  return JSON.stringify({
    action: row.action,
    actorUserId: row.actorUserId,
    afterJson: row.afterJson,
    beforeJson: row.beforeJson,
    entity: row.entity,
    entityId: row.entityId,
    id: row.id,
    tsUtc: row.tsUtc,
  })
}

/** row_hash = sha256(prev_hash + canonical JSON). */
export function computeAuditRowHash(prevHash: string, row: AuditRowFields): string {
  return createHash('sha256')
    .update(prevHash + canonicalAuditJson(row))
    .digest('hex')
}

/** True when the connected schema has the hash-chain columns. */
function hasChainColumns(db: Database.Database): boolean {
  const cols = db.prepare("SELECT name FROM pragma_table_info('audit_log')").all() as Array<{
    name: string
  }>
  const names = new Set(cols.map((c) => c.name))
  return names.has('prev_hash') && names.has('row_hash')
}

/**
 * Validate + insert one audit row on an explicit handle. Synchronous;
 * joins the caller's open transaction (nested via SAVEPOINT).
 */
export function auditRowInsert(db: Database.Database, entry: AuditEntry): void {
  const parsed = auditEntrySchema.parse(entry)

  const row: AuditRowFields = {
    id: nanoid(),
    actorUserId: parsed.actorUserId ?? getCurrentActorUserId(),
    entity: parsed.entity,
    entityId: parsed.entityId,
    action: parsed.action,
    beforeJson: parsed.before === undefined ? null : serializePiiSafe(parsed.before),
    afterJson: parsed.after === undefined ? null : serializePiiSafe(parsed.after),
    tsUtc: parsed.tsUtc ?? Math.floor(Date.now() / 1000),
  }

  // Read-prev + insert inside one (possibly nested) transaction so the
  // chain link is taken from the row that actually precedes this one.
  db.transaction(() => {
    if (hasChainColumns(db)) {
      const prev = db
        .prepare('SELECT row_hash AS h FROM audit_log ORDER BY rowid DESC LIMIT 1')
        .get() as { h: string | null } | undefined
      const prevHash = prev?.h ?? ''
      db.prepare(
        'INSERT INTO audit_log (id, actor_user_id, entity, entity_id, action, before_json, after_json, ts_utc, prev_hash, row_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        row.id,
        row.actorUserId,
        row.entity,
        row.entityId,
        row.action,
        row.beforeJson,
        row.afterJson,
        row.tsUtc,
        prevHash,
        computeAuditRowHash(prevHash, row)
      )
    } else {
      db.prepare(
        'INSERT INTO audit_log (id, actor_user_id, entity, entity_id, action, before_json, after_json, ts_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        row.id,
        row.actorUserId,
        row.entity,
        row.entityId,
        row.action,
        row.beforeJson,
        row.afterJson,
        row.tsUtc
      )
    }
  })()
}

/**
 * Write an audit entry NOW, inside the caller's transaction if one is
 * open. Throws `ZodError` synchronously on a bad payload (nothing is
 * written). See the module header for actor defaulting.
 */
export function audit(entry: AuditEntry): void {
  auditRowInsert(getDb(), entry)
}

/**
 * No-op kept for API compatibility: writes are synchronous, so there is
 * never anything queued. Safe to call from `before-quit`.
 */
export function flushSync(): void {
  // Intentionally empty.
}

/**
 * @deprecated `audit_log` is append-only (DELETE is blocked by a
 * trigger) and retention is unlimited — see the module header. Always
 * returns 0 and never touches the DB.
 */
export function pruneAuditLog(_options?: { retentionDays?: number; nowUtc?: number }): number {
  return 0
}

/** Result of `verifyAuditChain`. */
export type AuditChainVerification =
  | { ok: true; checked: number; chained: boolean }
  | {
      ok: false
      checked: number
      brokenAt: {
        id: string
        rowid: number
        reason: 'prev_mismatch' | 'hash_mismatch' | 'missing_hash'
      }
    }

/**
 * Walk `audit_log` in insertion (rowid) order and verify every link.
 * Rows written before the chain columns existed (leading rows with a
 * NULL `row_hash`) are skipped; once the chain starts, every row must
 * carry a hash whose `prev_hash` equals the previous row's `row_hash`
 * and whose `row_hash` recomputes. Returns the FIRST broken row.
 */
export function verifyAuditChain(db: Database.Database): AuditChainVerification {
  if (!hasChainColumns(db)) return { ok: true, checked: 0, chained: false }
  const rows = db
    .prepare(
      `SELECT rowid AS rowid, id, actor_user_id AS actorUserId, entity, entity_id AS entityId,
              action, before_json AS beforeJson, after_json AS afterJson, ts_utc AS tsUtc,
              prev_hash AS prevHash, row_hash AS rowHash
         FROM audit_log ORDER BY rowid ASC`
    )
    .iterate() as IterableIterator<
    AuditRowFields & { rowid: number; prevHash: string | null; rowHash: string | null }
  >

  let started = false
  let prev = ''
  let checked = 0
  for (const r of rows) {
    if (!started && r.rowHash === null) continue
    started = true
    checked++
    if (r.rowHash === null) {
      return { ok: false, checked, brokenAt: { id: r.id, rowid: r.rowid, reason: 'missing_hash' } }
    }
    if ((r.prevHash ?? '') !== prev) {
      return { ok: false, checked, brokenAt: { id: r.id, rowid: r.rowid, reason: 'prev_mismatch' } }
    }
    if (computeAuditRowHash(prev, r) !== r.rowHash) {
      return { ok: false, checked, brokenAt: { id: r.id, rowid: r.rowid, reason: 'hash_mismatch' } }
    }
    prev = r.rowHash
  }
  return { ok: true, checked, chained: started }
}

/**
 * TEST-ONLY — kept for API compatibility (there is no queue to reset).
 */
export function resetAuditWriterForTests(): void {
  // Intentionally empty.
}

// ── PII sanitizer ──────────────────────────────────────────────────

/**
 * JSON-stringify a value with PII keys stripped at every nesting
 * level. Returns `null` for `undefined` / `null` so the writer can
 * persist the absence of state without a sentinel string.
 *
 * We strip rather than throw because:
 *   - A typo in a nested field shouldn't crash an IPC handler
 *     mid-business-flow.
 *   - The audit trail still lands; an investigator just sees the
 *     sensitive bits redacted.
 *   - A `console.warn` records what was dropped so a developer can
 *     notice the leak in dev builds.
 */
export function serializePiiSafe(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const sanitized = stripPii(value, [])
  return JSON.stringify(sanitized)
}

function stripPii(value: unknown, path: ReadonlyArray<string | number>): unknown {
  if (Array.isArray(value)) {
    return value.map((item, idx) => stripPii(item, [...path, idx]))
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isPiiKey(k) && typeof v !== 'boolean') {
        console.warn(
          `[audit] PII denylist stripped key "${k}" at path ${JSON.stringify([...path, k].join('.'))}`
        )
        continue
      }
      out[k] = stripPii(v, [...path, k])
    }
    return out
  }
  return value
}

function isPiiKey(key: string): boolean {
  const lower = key.toLowerCase()
  return PII_DENYLIST.some((needle) => lower.includes(needle))
}
