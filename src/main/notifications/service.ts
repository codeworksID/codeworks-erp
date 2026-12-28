/**
 * Derived notifications (Phase 1, B2) — computed on every call, never
 * stored. `listNotifications` returns only the kinds that currently have
 * something to say:
 *
 *   overdueInvoices   open AR items past due (count, total, top 5 by amount)
 *   billsDueSoon      open AP items due within the next 7 days
 *   lowStock          items whose total qty ≤ min_qty
 *   crmActivities     the caller's own due CRM activities (personal)
 *   leaveRequestsPending / expenseClaimsPending
 *                     requests waiting for a decision (admins only)
 *   staleDrafts       draft documents older than 7 days
 *   recurringDue      active recurring invoices whose next run date has come
 *
 * AR / AP use the canonical GL open-item functions, so the numbers agree
 * with every aging screen. Amounts are base currency (IDR) 4-dp strings.
 */
import type Database from 'better-sqlite3'
import Decimal from 'decimal.js'
import { listOpenPayables, listOpenReceivables, type OpenItem } from '../accounting/service'
import { getDb } from '../db/connection'
import { callerIsAdmin } from '../hr/actor'
import { listItemStockTotals } from '../inventory/service'

const DAY = 86_400
const money = (d: Decimal) => d.toFixed(4)

export type NotificationKind =
  | 'overdueInvoices'
  | 'billsDueSoon'
  | 'lowStock'
  | 'expiredLots'
  | 'expiringLots'
  | 'workOrdersOverdue'
  | 'crmActivities'
  | 'leaveRequestsPending'
  | 'expenseClaimsPending'
  | 'staleDrafts'
  | 'recurringDue'

export type NotificationSeverity = 'info' | 'warning' | 'critical'

export interface NotificationEntry {
  /** Target id (document / item / recurring template). */
  id: string
  /** What `id` refers to (e.g. 'sales_invoice', 'item', 'recurring_invoice'). */
  refType: string
  /** Primary label (document number, item name, …). */
  label: string
  /** Secondary label (customer / supplier name, sku, …). */
  sublabel: string | null
  amount: string | null
  /** Relevant date (due date, created date, next run) in unix seconds. */
  dateUtc: number | null
  /** Overdue days / days until due / age in days, when meaningful. */
  days: number | null
  /** lowStock only: total on-hand quantity. */
  qty?: string
}

export interface Notification {
  kind: NotificationKind
  severity: NotificationSeverity
  count: number
  /** Sum of the entries' amounts (base currency) when the kind carries money. */
  total: string | null
  entries: NotificationEntry[]
}

function openEntry(it: OpenItem, days: number): NotificationEntry {
  return {
    id: it.docId,
    refType: it.docType,
    label: it.documentNumber ?? it.docId,
    sublabel: it.partyName,
    amount: money(it.open),
    dateUtc: it.dueAtUtc,
    days,
  }
}

function moneyNotification(
  kind: NotificationKind,
  severity: NotificationSeverity,
  items: OpenItem[],
  daysOf: (it: OpenItem) => number
): Notification | null {
  if (items.length === 0) return null
  let total = new Decimal(0)
  for (const it of items) total = total.plus(it.open)
  const top = [...items].sort((a, b) => b.open.comparedTo(a.open)).slice(0, 5)
  return {
    kind,
    severity,
    count: items.length,
    total: money(total),
    entries: top.map((it) => openEntry(it, daysOf(it))),
  }
}

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(
      (c) => c.name === column
    )
  } catch {
    return false
  }
}

const DRAFT_TABLES: ReadonlyArray<{ table: string; refType: string }> = [
  { table: 'sales_quotes', refType: 'sales_quote' },
  { table: 'sales_orders', refType: 'sales_order' },
  { table: 'sales_invoices', refType: 'sales_invoice' },
  { table: 'sales_credit_notes', refType: 'sales_credit_note' },
  { table: 'purchase_orders', refType: 'purchase_order' },
  { table: 'vendor_bills', refType: 'vendor_bill' },
  { table: 'purchase_debit_notes', refType: 'purchase_debit_note' },
  { table: 'stock_adjustments', refType: 'stock_adjustment' },
  { table: 'stock_transfers', refType: 'stock_transfer' },
]

function staleDrafts(db: Database.Database, now: number): Notification | null {
  const cutoff = now - 7 * DAY
  const entries: NotificationEntry[] = []
  for (const t of DRAFT_TABLES) {
    if (!hasColumn(db, t.table, 'status')) continue
    const del = hasColumn(db, t.table, 'deleted_at') ? 'AND deleted_at IS NULL' : ''
    const rows = db
      .prepare(
        `SELECT id, document_number, created_at FROM ${t.table}
         WHERE status = 'draft' ${del} AND created_at < ? ORDER BY created_at ASC`
      )
      .all(cutoff) as Array<{ id: string; document_number: string | null; created_at: number }>
    for (const r of rows) {
      entries.push({
        id: r.id,
        refType: t.refType,
        label: r.document_number ?? r.id,
        sublabel: null,
        amount: null,
        dateUtc: r.created_at,
        days: Math.floor((now - r.created_at) / DAY),
      })
    }
  }
  if (entries.length === 0) return null
  entries.sort((a, b) => (a.dateUtc ?? 0) - (b.dateUtc ?? 0))
  return {
    kind: 'staleDrafts',
    severity: 'info',
    count: entries.length,
    total: null,
    entries: entries.slice(0, 10),
  }
}

function localDate(ts: number): string {
  const d = new Date(ts * 1000)
  const p = (n: number) => (n < 10 ? `0${n}` : String(n))
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function recurringDue(db: Database.Database, now: number): Notification | null {
  if (!hasColumn(db, 'recurring_invoices', 'next_run_date')) return null
  const today = localDate(now)
  const rows = db
    .prepare(
      `SELECT r.id, r.next_run_date, c.name AS customer_name
       FROM recurring_invoices r LEFT JOIN customers c ON c.id = r.customer_id
       WHERE r.is_active = 1 AND r.next_run_date <= ?
         AND (r.end_date IS NULL OR r.end_date >= r.next_run_date)
       ORDER BY r.next_run_date ASC`
    )
    .all(today) as Array<{ id: string; next_run_date: string; customer_name: string | null }>
  if (rows.length === 0) return null
  return {
    kind: 'recurringDue',
    severity: 'warning',
    count: rows.length,
    total: null,
    entries: rows.slice(0, 10).map((r) => {
      const [y, m, d] = r.next_run_date.split('-').map(Number)
      return {
        id: r.id,
        refType: 'recurring_invoice',
        label: r.customer_name ?? r.id,
        sublabel: r.next_run_date,
        amount: null,
        dateUtc: Math.floor(new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1).getTime() / 1000),
        days: null,
      }
    }),
  }
}

function lowStock(): Notification | null {
  const low = listItemStockTotals().filter((t) => t.isLow)
  if (low.length === 0) return null
  return {
    kind: 'lowStock',
    severity: 'warning',
    count: low.length,
    total: null,
    entries: low.slice(0, 10).map((t) => ({
      id: t.itemId,
      refType: 'item',
      label: t.name,
      sublabel: t.sku,
      amount: null,
      dateUtc: null,
      days: null,
      qty: t.qty,
    })),
  }
}

function utcDate(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(0, 10)
}

function shiftUtcDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + days * DAY * 1000)
    .toISOString()
    .slice(0, 10)
}

function utcMidnight(date: string): number {
  return Math.floor(Date.parse(`${date}T00:00:00.000Z`) / 1000)
}

function utcDayDiff(later: string, earlier: string): number {
  const diff = Date.parse(`${later}T00:00:00.000Z`) - Date.parse(`${earlier}T00:00:00.000Z`)
  return Math.round(diff / (DAY * 1000))
}

interface LotNoticeRow {
  id: string
  lot_no: string
  expiry_date: string
  item_name: string
  sku: string
}

function lotNotifications(
  db: Database.Database,
  now: number
): [Notification | null, Notification | null] {
  if (!hasColumn(db, 'stock_lots', 'expiry_date')) return [null, null]
  const today = utcDate(now)
  const cutoff = shiftUtcDate(today, 30)
  const rows = db
    .prepare(
      `SELECT l.id, l.lot_no, l.expiry_date, i.name AS item_name, i.sku
       FROM stock_lots l JOIN items i ON i.id = l.item_id
       WHERE l.expiry_date IS NOT NULL
       ORDER BY l.expiry_date ASC, l.lot_no ASC, i.sku ASC, l.id ASC`
    )
    .all() as LotNoticeRow[]
  const expired: NotificationEntry[] = []
  const expiring: NotificationEntry[] = []
  for (const row of rows) {
    const levels = db
      .prepare('SELECT qty FROM stock_lot_levels WHERE lot_id = ?')
      .all(row.id) as Array<{ qty: string }>
    const qty = levels.reduce((sum, level) => sum.add(new Decimal(level.qty)), new Decimal(0))
    if (qty.lte(0)) continue
    const isExpired = row.expiry_date < today
    if (!isExpired && row.expiry_date > cutoff) continue
    const entry: NotificationEntry = {
      id: row.id,
      refType: 'stock_lot',
      label: row.lot_no,
      sublabel: `${row.item_name} (${row.sku})`,
      amount: null,
      dateUtc: utcMidnight(row.expiry_date),
      days: isExpired ? utcDayDiff(today, row.expiry_date) : utcDayDiff(row.expiry_date, today),
      qty: qty.toFixed(4),
    }
    if (isExpired) expired.push(entry)
    else expiring.push(entry)
  }
  const build = (
    kind: NotificationKind,
    severity: NotificationSeverity,
    entries: NotificationEntry[]
  ): Notification | null =>
    entries.length === 0
      ? null
      : {
          kind,
          severity,
          count: entries.length,
          total: null,
          entries: entries.slice(0, 10),
        }
  return [build('expiredLots', 'critical', expired), build('expiringLots', 'warning', expiring)]
}

interface OverdueWorkOrderRow {
  id: string
  document_number: string | null
  due_at_utc: number
  qty: string
  item_name: string
  sku: string
}

function workOrdersOverdue(db: Database.Database, now: number): Notification | null {
  if (!hasColumn(db, 'work_orders', 'due_at_utc')) return null
  const rows = db
    .prepare(
      `SELECT w.id, w.document_number, w.due_at_utc, w.qty, i.name AS item_name, i.sku
       FROM work_orders w JOIN items i ON i.id = w.item_id
       WHERE w.status = 'draft' AND w.due_at_utc IS NOT NULL AND w.due_at_utc < ?
       ORDER BY w.due_at_utc ASC, w.document_number ASC`
    )
    .all(now) as OverdueWorkOrderRow[]
  if (rows.length === 0) return null
  return {
    kind: 'workOrdersOverdue',
    severity: 'warning',
    count: rows.length,
    total: null,
    entries: rows.slice(0, 10).map((row) => ({
      id: row.id,
      refType: 'work_order',
      label: row.document_number ?? '',
      sublabel: `${row.item_name} (${row.sku})`,
      amount: null,
      dateUtc: row.due_at_utc,
      days: Math.floor((now - row.due_at_utc) / DAY),
      qty: new Decimal(row.qty).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
    })),
  }
}

interface DueActivityRow {
  id: string
  subject: string
  related_label: string | null
  due_at_utc: number
}

/** Open activities assigned to the caller whose reminder or due time has come. */
function crmActivities(
  db: Database.Database,
  now: number,
  userId: string | null
): Notification | null {
  if (userId === null || !hasColumn(db, 'crm_activities', 'due_at_utc')) return null
  const rows = db
    .prepare(
      `SELECT a.id, a.subject, COALESCE(l.contact_name, d.title) AS related_label, a.due_at_utc
       FROM crm_activities a
       LEFT JOIN crm_leads l ON l.id = a.lead_id LEFT JOIN crm_deals d ON d.id = a.deal_id
       WHERE a.assigned_user_id = ? AND a.done_at IS NULL
         AND COALESCE(a.remind_at_utc, a.due_at_utc) <= ?
         AND (a.lead_id IS NULL OR l.deleted_at IS NULL)
         AND (a.deal_id IS NULL OR d.deleted_at IS NULL)
       ORDER BY a.due_at_utc, a.rowid`
    )
    .all(userId, now) as DueActivityRow[]
  if (rows.length === 0) return null
  return {
    kind: 'crmActivities',
    severity: rows.some((r) => r.due_at_utc < now) ? 'critical' : 'warning',
    count: rows.length,
    total: null,
    entries: rows.slice(0, 10).map((r) => ({
      id: r.id,
      refType: 'crm_activity',
      label: r.subject,
      sublabel: r.related_label,
      amount: null,
      dateUtc: r.due_at_utc,
      days: Math.floor((now - r.due_at_utc) / DAY),
    })),
  }
}

/** Leave requests waiting for a decision. */
function leaveRequestsPending(db: Database.Database): Notification | null {
  if (!hasColumn(db, 'leave_requests', 'start_date')) return null
  const rows = db
    .prepare(
      `SELECT r.id, e.name, r.start_date, r.end_date, r.created_at
       FROM leave_requests r JOIN employees e ON e.id = r.employee_id
       WHERE r.status = 'submitted' ORDER BY r.created_at, r.rowid`
    )
    .all() as Array<{
    id: string
    name: string
    start_date: string
    end_date: string
    created_at: number
  }>
  if (rows.length === 0) return null
  return {
    kind: 'leaveRequestsPending',
    severity: 'info',
    count: rows.length,
    total: null,
    entries: rows.slice(0, 10).map((r) => ({
      id: r.id,
      refType: 'leave_request',
      label: r.name,
      sublabel: `${r.start_date}..${r.end_date}`,
      amount: null,
      dateUtc: r.created_at,
      days: null,
    })),
  }
}

/** Expense claims waiting for a decision. */
function expenseClaimsPending(db: Database.Database): Notification | null {
  if (!hasColumn(db, 'expense_claims', 'submitted_at')) return null
  const rows = db
    .prepare(
      `SELECT c.id, c.title, e.name, c.total, c.submitted_at
       FROM expense_claims c JOIN employees e ON e.id = c.employee_id
       WHERE c.status = 'submitted' ORDER BY c.submitted_at, c.rowid`
    )
    .all() as Array<{
    id: string
    title: string
    name: string
    total: string
    submitted_at: number
  }>
  if (rows.length === 0) return null
  return {
    kind: 'expenseClaimsPending',
    severity: 'info',
    count: rows.length,
    total: money(rows.reduce((sum, r) => sum.plus(r.total), new Decimal(0))),
    entries: rows.slice(0, 10).map((r) => ({
      id: r.id,
      refType: 'expense_claim',
      label: r.title,
      sublabel: r.name,
      amount: r.total,
      dateUtc: r.submitted_at,
      days: null,
    })),
  }
}

/** Build the notification list; `userId` is the caller, for the personal kinds. */
export function listNotifications(
  input: { now?: number; userId?: string | null } = {}
): Notification[] {
  const db = getDb()
  const now = input.now ?? Math.floor(Date.now() / 1000)
  const out: Array<Notification | null> = []
  const overdue = listOpenReceivables(now).filter((it) => it.dueAtUtc < now)
  out.push(
    moneyNotification('overdueInvoices', 'critical', overdue, (it) =>
      Math.ceil((now - it.dueAtUtc) / DAY)
    )
  )
  const soon = listOpenPayables(now).filter(
    (it) => it.dueAtUtc >= now && it.dueAtUtc <= now + 7 * DAY
  )
  out.push(
    moneyNotification('billsDueSoon', 'warning', soon, (it) =>
      Math.floor((it.dueAtUtc - now) / DAY)
    )
  )
  out.push(lowStock())
  const [expiredLots, expiringLots] = lotNotifications(db, now)
  out.push(expiredLots)
  out.push(expiringLots)
  out.push(workOrdersOverdue(db, now))
  out.push(crmActivities(db, now, input.userId ?? null))
  if (callerIsAdmin()) {
    out.push(leaveRequestsPending(db))
    out.push(expenseClaimsPending(db))
  }
  out.push(staleDrafts(db, now))
  out.push(recurringDue(db, now))
  return out.filter((n): n is Notification => n !== null)
}
