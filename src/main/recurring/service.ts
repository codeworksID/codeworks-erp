/**
 * Recurring invoices (faktur berulang).
 *
 * A template holds a customer, currency, invoice lines (`lines_json`) and
 * a schedule: `interval` 'weekly' | 'monthly', `next_run_date` and an
 * optional `end_date` (local calendar dates 'YYYY-MM-DD').
 *
 * `runDueRecurringInvoices({ today })` creates one DRAFT invoice (via
 * `sales/service.ts#createInvoice`, document date = the scheduled run
 * date) for every occurrence with `next_run_date ≤ today` of every active
 * template (catch-up capped at MAX_CATCH_UP per template per run), then
 * advances `next_run_date`; a template whose next date passes `end_date`
 * is deactivated. Each occurrence runs in its own transaction, so one
 * failing template (e.g. a deleted customer or a missing FX rate) does
 * not block the others — its error is reported and its schedule left
 * untouched. Main calls it at boot.
 */
import { nanoid } from 'nanoid'
import { computeDocumentTotals } from '../accounting/tax'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { requireSellableItem } from '../inventory/service'
import { requireActiveCustomer } from '../masters/service'
import { baseCurrency, taxRounding } from '../region/service'
import { createInvoice } from '../sales/service'

export type RecurringInterval = 'weekly' | 'monthly'

export interface RecurringLine {
  itemId: string
  qty: string
  unitPrice: string
  taxRate?: string | undefined
}

export interface RecurringTemplate {
  id: string
  customerId: string
  customerName: string | null
  currencyCode: string
  lines: RecurringLine[]
  interval: RecurringInterval
  nextRunDate: string
  endDate: string | null
  isActive: boolean
  lastInvoiceId: string | null
  createdAt: number
  updatedAt: number
}

export interface RunDueResult {
  created: Array<{ templateId: string; invoiceId: string; runDate: string }>
  errors: Array<{ templateId: string; message: string }>
}

interface Row {
  id: string
  customer_id: string
  customer_name: string | null
  currency_code: string
  lines_json: string
  interval: string
  next_run_date: string
  end_date: string | null
  is_active: number
  last_invoice_id: string | null
  created_at: number
  updated_at: number
}

const SELECT = `r.id, r.customer_id, c.name AS customer_name, r.currency_code, r.lines_json, r.interval,
  r.next_run_date, r.end_date, r.is_active, r.last_invoice_id, r.created_at, r.updated_at`
const FROM = 'recurring_invoices r LEFT JOIN customers c ON c.id = r.customer_id'

/** Upper bound on invoices created per template in one run. */
const MAX_CATCH_UP = 24
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/

function nowUtc(): number {
  return Math.floor(Date.now() / 1000)
}

function parseLines(json: string): RecurringLine[] {
  try {
    const v = JSON.parse(json) as unknown
    return Array.isArray(v) ? (v as RecurringLine[]) : []
  } catch {
    return []
  }
}

function toShape(r: Row): RecurringTemplate {
  return {
    id: r.id,
    customerId: r.customer_id,
    customerName: r.customer_name,
    currencyCode: r.currency_code,
    lines: parseLines(r.lines_json),
    interval: r.interval as RecurringInterval,
    nextRunDate: r.next_run_date,
    endDate: r.end_date,
    isActive: r.is_active === 1,
    lastInvoiceId: r.last_invoice_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function readRow(id: string): Row | undefined {
  return getDb().prepare(`SELECT ${SELECT} FROM ${FROM} WHERE r.id = ?`).get(id) as Row | undefined
}

function assertDate(value: string, field: string): void {
  const m = DATE_RE.exec(value)
  if (!m) throw new Error(`invalid_${field}: ${value}`)
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  if (d.getMonth() !== Number(m[2]) - 1) throw new Error(`invalid_${field}: ${value}`)
}

/** Local calendar date 'YYYY-MM-DD' for a Date. */
export function localDateString(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** Unix seconds of local midnight of a 'YYYY-MM-DD' date. */
function localMidnightUtc(date: string): number {
  const m = DATE_RE.exec(date) as RegExpExecArray
  return Math.floor(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() / 1000)
}

/** Next scheduled date (monthly keeps the day, clamped to month end). */
export function advanceDate(date: string, interval: RecurringInterval): string {
  const m = DATE_RE.exec(date) as RegExpExecArray
  const y = Number(m[1])
  const mo = Number(m[2]) - 1
  const d = Number(m[3])
  if (interval === 'weekly') return localDateString(new Date(y, mo, d + 7))
  const lastDay = new Date(y, mo + 2, 0).getDate()
  return localDateString(new Date(y, mo + 1, Math.min(d, lastDay)))
}

function validateTemplate(input: {
  customerId: string
  currencyCode: string
  lines: RecurringLine[]
  interval: string
  nextRunDate: string
  endDate?: string | null | undefined
}): void {
  requireActiveCustomer(input.customerId)
  if (input.interval !== 'weekly' && input.interval !== 'monthly') {
    throw new Error(`invalid_interval: ${input.interval}`)
  }
  if (input.lines.length === 0) throw new Error('recurring_has_no_lines')
  for (const l of input.lines) requireSellableItem(l.itemId)
  // Throws invalid_qty / invalid_unit_price / invalid_tax_rate.
  computeDocumentTotals(input.currencyCode, input.lines, {
    pricesIncludeTax: false,
    rounding: taxRounding(),
    baseCurrency: baseCurrency(),
  })
  assertDate(input.nextRunDate, 'next_run_date')
  if (input.endDate) {
    assertDate(input.endDate, 'end_date')
    if (input.endDate < input.nextRunDate) throw new Error('end_date_before_next_run_date')
  }
}

export function listRecurring(
  options: { customerId?: string | undefined } = {}
): RecurringTemplate[] {
  const rows = options.customerId
    ? (getDb()
        .prepare(
          `SELECT ${SELECT} FROM ${FROM} WHERE r.customer_id = ? ORDER BY r.next_run_date ASC`
        )
        .all(options.customerId) as Row[])
    : (getDb().prepare(`SELECT ${SELECT} FROM ${FROM} ORDER BY r.next_run_date ASC`).all() as Row[])
  return rows.map(toShape)
}

export function getRecurring(id: string): RecurringTemplate | null {
  const row = readRow(id)
  return row ? toShape(row) : null
}

export function createRecurring(input: {
  customerId: string
  currencyCode: string
  lines: RecurringLine[]
  interval: RecurringInterval
  nextRunDate: string
  endDate?: string | null | undefined
  isActive?: boolean | undefined
}): RecurringTemplate {
  const db = getDb()
  const id = nanoid()
  const now = nowUtc()
  const actor = getCurrentActorUserId()
  db.transaction(() => {
    validateTemplate(input)
    db.prepare(
      `INSERT INTO recurring_invoices
         (id, customer_id, currency_code, lines_json, interval, next_run_date, end_date, is_active, last_invoice_id, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`
    ).run(
      id,
      input.customerId,
      input.currencyCode,
      JSON.stringify(input.lines),
      input.interval,
      input.nextRunDate,
      input.endDate ?? null,
      input.isActive === false ? 0 : 1,
      actor,
      now,
      now
    )
  })()
  const shape = toShape(readRow(id) as Row)
  audit({
    actorUserId: actor,
    entity: 'recurring_invoice',
    entityId: id,
    action: 'create',
    after: shape,
  })
  return shape
}

export function updateRecurring(input: {
  id: string
  customerId?: string | undefined
  currencyCode?: string | undefined
  lines?: RecurringLine[] | undefined
  interval?: RecurringInterval | undefined
  nextRunDate?: string | undefined
  endDate?: string | null | undefined
  isActive?: boolean | undefined
}): RecurringTemplate {
  const db = getDb()
  const before = readRow(input.id)
  if (!before) throw new Error(`recurring_not_found: ${input.id}`)
  const next = {
    customerId: input.customerId ?? before.customer_id,
    currencyCode: input.currencyCode ?? before.currency_code,
    lines: input.lines ?? parseLines(before.lines_json),
    interval: input.interval ?? (before.interval as RecurringInterval),
    nextRunDate: input.nextRunDate ?? before.next_run_date,
    endDate: input.endDate === undefined ? before.end_date : input.endDate,
    isActive: input.isActive ?? before.is_active === 1,
  }
  db.transaction(() => {
    validateTemplate(next)
    const res = db
      .prepare(
        `UPDATE recurring_invoices SET customer_id = ?, currency_code = ?, lines_json = ?, interval = ?, next_run_date = ?,
           end_date = ?, is_active = ?, updated_at = ? WHERE id = ? AND updated_at = ?`
      )
      .run(
        next.customerId,
        next.currencyCode,
        JSON.stringify(next.lines),
        next.interval,
        next.nextRunDate,
        next.endDate,
        next.isActive ? 1 : 0,
        nowUtc(),
        input.id,
        before.updated_at
      )
    if (res.changes !== 1) throw new Error(`concurrent_modification: recurring ${input.id}`)
  })()
  const after = toShape(readRow(input.id) as Row)
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'recurring_invoice',
    entityId: input.id,
    action: 'update',
    before: toShape(before),
    after,
  })
  return after
}

/** Delete a template (invoices already created stay). */
export function deleteRecurring(id: string): void {
  const db = getDb()
  const before = readRow(id)
  if (!before) throw new Error(`recurring_not_found: ${id}`)
  db.transaction(() => {
    db.prepare('DELETE FROM recurring_invoices WHERE id = ?').run(id)
  })()
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'recurring_invoice',
    entityId: id,
    action: 'delete',
    before: toShape(before),
  })
}

/**
 * Create the DRAFT invoices that are due as of `today` (local
 * 'YYYY-MM-DD', default the current local date). Safe to call repeatedly:
 * a template only fires for dates ≤ today and its schedule advances in
 * the same transaction as the invoice it creates.
 */
export function runDueRecurringInvoices(
  options: { today?: string | undefined } = {}
): RunDueResult {
  const today = options.today ?? localDateString()
  assertDate(today, 'today')
  const db = getDb()
  const result: RunDueResult = { created: [], errors: [] }
  const due = db
    .prepare(
      'SELECT id FROM recurring_invoices WHERE is_active = 1 AND next_run_date <= ? ORDER BY next_run_date ASC'
    )
    .all(today) as Array<{ id: string }>

  for (const { id } of due) {
    const createdHere: RunDueResult['created'] = []
    try {
      // One transaction per occurrence: the invoice and the schedule
      // advance commit together; an earlier occurrence stays committed
      // if a later one fails.
      for (let i = 0; i < MAX_CATCH_UP; i++) {
        const fired = db.transaction((): RunDueResult['created'][number] | null => {
          const row = readRow(id)
          if (row?.is_active !== 1 || row.next_run_date > today) return null
          const date = row.next_run_date
          if (row.end_date && date > row.end_date) {
            db.prepare(
              'UPDATE recurring_invoices SET is_active = 0, updated_at = ? WHERE id = ?'
            ).run(nowUtc(), id)
            return null
          }
          const invoice = createInvoice({
            customerId: row.customer_id,
            currencyCode: row.currency_code,
            lines: parseLines(row.lines_json).map((l) => ({
              itemId: l.itemId,
              qty: l.qty,
              unitPrice: l.unitPrice,
              ...(l.taxRate !== undefined ? { taxRate: l.taxRate } : {}),
            })),
            issuedAtUtc: localMidnightUtc(date),
            createdByUserId: null,
          })
          const next = advanceDate(date, row.interval as RecurringInterval)
          const active = !(row.end_date && next > row.end_date)
          db.prepare(
            'UPDATE recurring_invoices SET next_run_date = ?, last_invoice_id = ?, is_active = ?, updated_at = ? WHERE id = ?'
          ).run(next, invoice.id, active ? 1 : 0, nowUtc(), id)
          return { templateId: id, invoiceId: invoice.id, runDate: date }
        })()
        if (!fired) break
        createdHere.push(fired)
      }
    } catch (err) {
      result.errors.push({
        templateId: id,
        message: err instanceof Error ? err.message : String(err),
      })
    }
    result.created.push(...createdHere)
    if (createdHere.length > 0) {
      audit({
        actorUserId: getCurrentActorUserId(),
        entity: 'recurring_invoice',
        entityId: id,
        action: 'update',
        after: { run: createdHere },
      })
    }
  }
  return result
}
