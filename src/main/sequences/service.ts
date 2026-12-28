/**
 * Document-number / master-code allocator.
 *
 * Main is the single source of truth for numbers (the renderer only
 * previews with the same pure formatter from `src/shared/sequenceFormat.ts`).
 * Each sequence type keeps its config as JSON in the `settings` table
 * under `sequence.config.<type>`:
 *
 *   { pattern, nextNumber, resetPolicy: 'never'|'yearly'|'monthly', lastResetKey? }
 *
 * `allocateSequence` MUST be called inside the caller's create
 * transaction: it reads the config, resets the counter when the period
 * key changed (yearly/monthly), formats the code, skips any number that
 * already exists in the target table (legacy backfilled rows, codes typed
 * by hand), and writes back `nextNumber + 1`. If the surrounding
 * transaction rolls back, the counter rolls back with it — no gaps from
 * failed creates, and SQLite's single-writer lock makes the
 * read-increment-write atomic. The partial UNIQUE index on each
 * `document_number` column is the backstop.
 */

import {
  DEFAULT_RESET_POLICY,
  defaultSequencePattern,
  formatDocumentCode,
  resetPeriodKey,
  SEQUENCE_TYPES,
  type SequenceResetPolicy,
  type SequenceSettings,
  type SequenceType,
  sequenceSettingsKey,
  validateSequencePattern,
} from '../../shared/sequenceFormat'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { effectiveRegion } from '../region/service'

/** Where each sequence's codes live (used to skip already-taken numbers). */
const TARGETS: Record<SequenceType, { table: string; column: string; softDelete: boolean }> = {
  sales_invoice: { table: 'sales_invoices', column: 'document_number', softDelete: false },
  sales_order: { table: 'sales_orders', column: 'document_number', softDelete: false },
  sales_quote: { table: 'sales_quotes', column: 'document_number', softDelete: false },
  purchase_order: { table: 'purchase_orders', column: 'document_number', softDelete: false },
  vendor_bill: { table: 'vendor_bills', column: 'document_number', softDelete: false },
  customer: { table: 'customers', column: 'code', softDelete: true },
  supplier: { table: 'suppliers', column: 'code', softDelete: true },
  inventory_item: { table: 'items', column: 'sku', softDelete: true },
  // Journal entries have no number column yet; the sequence is kept for
  // configuration parity with the renderer but never collides.
  journal_entry: { table: '', column: '', softDelete: false },
  sales_credit_note: { table: 'sales_credit_notes', column: 'document_number', softDelete: false },
  purchase_debit_note: {
    table: 'purchase_debit_notes',
    column: 'document_number',
    softDelete: false,
  },
  stock_adjustment: { table: 'stock_adjustments', column: 'document_number', softDelete: false },
  stock_transfer: { table: 'stock_transfers', column: 'document_number', softDelete: false },
  delivery_order: { table: 'delivery_orders', column: 'document_number', softDelete: false },
  goods_receipt: { table: 'goods_receipts', column: 'document_number', softDelete: false },
  purchase_request: { table: 'purchase_requests', column: 'document_number', softDelete: false },
  work_order: { table: 'work_orders', column: 'document_number', softDelete: false },
}

/** Upper bound on taken-number skips per allocation (defensive). */
const MAX_SKIPS = 100_000

export function isSequenceType(v: unknown): v is SequenceType {
  return typeof v === 'string' && (SEQUENCE_TYPES as readonly string[]).includes(v)
}

function defaults(type: SequenceType): SequenceSettings {
  return {
    pattern: defaultSequencePattern(type, effectiveRegion().country),
    nextNumber: 1,
    resetPolicy: DEFAULT_RESET_POLICY[type],
  }
}

/** Read (and sanitise) the stored config, falling back to defaults. */
export function readSequenceSettings(type: SequenceType): SequenceSettings {
  const row = getDb()
    .prepare('SELECT value FROM settings WHERE key = ?')
    .get(sequenceSettingsKey(type)) as { value: string | null } | undefined
  const base = defaults(type)
  if (!row?.value) return base
  try {
    const parsed = JSON.parse(row.value) as Partial<SequenceSettings>
    const pattern =
      typeof parsed.pattern === 'string' && validateSequencePattern(parsed.pattern) === null
        ? parsed.pattern
        : base.pattern
    const nextNumber =
      typeof parsed.nextNumber === 'number' &&
      Number.isSafeInteger(parsed.nextNumber) &&
      parsed.nextNumber >= 1
        ? parsed.nextNumber
        : base.nextNumber
    const resetPolicy: SequenceResetPolicy =
      parsed.resetPolicy === 'never' ||
      parsed.resetPolicy === 'yearly' ||
      parsed.resetPolicy === 'monthly'
        ? parsed.resetPolicy
        : base.resetPolicy
    return {
      pattern,
      nextNumber,
      resetPolicy,
      ...(typeof parsed.lastResetKey === 'string' ? { lastResetKey: parsed.lastResetKey } : {}),
    }
  } catch {
    return base
  }
}

function writeSequenceSettings(type: SequenceType, value: SequenceSettings): void {
  getDb()
    .prepare(
      `INSERT INTO settings (key, value, updated_at, updated_by_user_id) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at,
         updated_by_user_id = excluded.updated_by_user_id`
    )
    .run(
      sequenceSettingsKey(type),
      JSON.stringify(value),
      Math.floor(Date.now() / 1000),
      getCurrentActorUserId()
    )
}

/** Apply the yearly/monthly reset to a config for `date` (pure). */
function effective(cfg: SequenceSettings, date: Date): SequenceSettings {
  const key = resetPeriodKey(cfg.resetPolicy, date)
  if (key === undefined) return cfg
  if (cfg.lastResetKey === undefined) {
    // First use under a resetting policy: adopt the current period
    // without throwing away a counter the admin configured.
    return { ...cfg, lastResetKey: key }
  }
  if (cfg.lastResetKey !== key) return { ...cfg, nextNumber: 1, lastResetKey: key }
  return cfg
}

function isTaken(type: SequenceType, code: string): boolean {
  const t = TARGETS[type]
  if (!t.table) return false
  const where = t.softDelete ? ' AND deleted_at IS NULL' : ''
  return (
    getDb().prepare(`SELECT 1 FROM ${t.table} WHERE ${t.column} = ?${where} LIMIT 1`).get(code) !==
    undefined
  )
}

/**
 * Allocate (consume) the next code for `type`. Call INSIDE the create
 * transaction (see header).
 */
export function allocateSequence(type: SequenceType, date: Date = new Date()): string {
  const db = getDb()
  const run = db.transaction((): string => {
    const cfg = effective(readSequenceSettings(type), date)
    let n = cfg.nextNumber
    let code = formatDocumentCode(cfg.pattern, n, date)
    let skips = 0
    while (isTaken(type, code)) {
      n += 1
      skips += 1
      if (skips > MAX_SKIPS) throw new Error(`sequence_exhausted: ${type}`)
      code = formatDocumentCode(cfg.pattern, n, date)
    }
    writeSequenceSettings(type, { ...cfg, nextNumber: n + 1 })
    return code
  })
  return run()
}

/** Preview the next code WITHOUT consuming it. */
export function peekSequence(type: SequenceType, date: Date = new Date()): string {
  const cfg = effective(readSequenceSettings(type), date)
  let n = cfg.nextNumber
  let code = formatDocumentCode(cfg.pattern, n, date)
  let skips = 0
  while (isTaken(type, code) && skips < MAX_SKIPS) {
    n += 1
    skips += 1
    code = formatDocumentCode(cfg.pattern, n, date)
  }
  return code
}

export interface SequenceListEntry {
  type: SequenceType
  pattern: string
  nextNumber: number
  resetPolicy: SequenceResetPolicy
  preview: string
}

export function listSequences(date: Date = new Date()): SequenceListEntry[] {
  return SEQUENCE_TYPES.map((type) => {
    const cfg = readSequenceSettings(type)
    return {
      type,
      pattern: cfg.pattern,
      nextNumber: cfg.nextNumber,
      resetPolicy: cfg.resetPolicy,
      preview: peekSequence(type, date),
    }
  })
}

/** Admin update. Returns an error reason or null on success. */
export function updateSequence(input: {
  type: SequenceType
  pattern: string
  nextNumber: number
  resetPolicy: SequenceResetPolicy
}): string | null {
  const err = validateSequencePattern(input.pattern)
  if (err) return err
  if (!Number.isSafeInteger(input.nextNumber) || input.nextNumber < 1) {
    return 'nextNumber must be a positive integer'
  }
  const before = readSequenceSettings(input.type)
  const after: SequenceSettings = {
    pattern: input.pattern,
    nextNumber: input.nextNumber,
    resetPolicy: input.resetPolicy,
    // Changing the policy restarts period tracking from "now".
    ...(input.resetPolicy === before.resetPolicy && before.lastResetKey !== undefined
      ? { lastResetKey: before.lastResetKey }
      : {}),
  }
  writeSequenceSettings(input.type, after)
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'sequence',
    entityId: input.type,
    action: 'update',
    before,
    after,
  })
  return null
}
