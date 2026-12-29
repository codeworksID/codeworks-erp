/**
 * Pure helpers for the Sales screens: invoice status / overdue / aging
 * bucket derivation, per-customer aging, due-date defaults and list
 * status options. No React, no IPC — unit-tested in tests/sales-data.test.ts.
 */
import { DEFAULT_PAYMENT_TERMS_DAYS } from '@renderer/components/documents/constants'
import { deriveDisplayStatus } from '@renderer/components/StatusBadge'
import { businessErrorMessage } from '@renderer/lib/businessErrors'
import { fromDateInputValue, toDate, toDateInputValue, toDecimalSafe } from '@renderer/lib/format'
import { toIdr } from '@renderer/lib/fx'
import { baseCurrency } from '@renderer/state/Region'
import type { SalesInvoice } from '@shared/ipc'
import Decimal from 'decimal.js'
import type { AgingBucket } from './salesIntent'

type T = (key: string, vars?: Record<string, string | number>) => string

/** businessErrorMessage + the refusals only the sales forms can meet. */
export function salesErrorMessage(
  t: T,
  res: { code?: string | undefined; message?: string | undefined }
): string {
  if (res.message?.includes('sales_order_has_deliveries')) {
    return t('commerce.err.sales_order_has_deliveries')
  }
  return businessErrorMessage(t, res)
}

export const QUOTE_STATUSES = ['draft', 'sent', 'accepted', 'rejected', 'invoiced'] as const
export const ORDER_STATUSES = ['draft', 'confirmed', 'invoiced', 'cancelled'] as const
/** Display statuses for invoices (partial / overdue are derived). */
export const INVOICE_DISPLAY_STATUSES = [
  'draft',
  'posted',
  'partial',
  'overdue',
  'paid',
  'void',
] as const
export const CREDIT_NOTE_STATUSES = ['draft', 'posted', 'void'] as const
export const AGING_BUCKETS: readonly AgingBucket[] = [
  'current',
  'b0_30',
  'b31_60',
  'b61_90',
  'b90Plus',
]

const DAY = 86_400

type InvoiceLike = Pick<
  SalesInvoice,
  'status' | 'total' | 'amountPaid' | 'balanceDue' | 'dueAtUtc' | 'createdAt' | 'postedAtUtc'
> & {
  issuedAtUtc?: number | null | undefined
  balanceDueBase?: string | undefined
  fxRateLocked?: string | undefined
  currencyCode?: string | undefined
}

/** Document date: issuedAtUtc → postedAtUtc → createdAt. */
export function invoiceDate(inv: InvoiceLike): number {
  return inv.issuedAtUtc ?? inv.postedAtUtc ?? inv.createdAt
}

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate())
}

/** Posted, balance > 0 and the due date is before today. */
export function isInvoiceOverdue(inv: InvoiceLike, now: Date = new Date()): boolean {
  if (inv.status !== 'posted') return false
  if (!toDecimalSafe(inv.balanceDue).gt(0)) return false
  const due = toDate(inv.dueAtUtc)
  return due !== null && startOfDay(due) < startOfDay(now)
}

/** Badge status: draft · posted · partial · overdue · paid · void. */
export function invoiceDisplayStatus(inv: InvoiceLike, now: Date = new Date()): string {
  if (inv.status === 'posted' && !toDecimalSafe(inv.balanceDue).gt(0)) return 'paid'
  const s = deriveDisplayStatus({
    status: inv.status,
    amountPaid: inv.amountPaid,
    total: inv.total,
    dueDate: inv.dueAtUtc,
    now,
  })
  // A partially paid invoice past its due date is still overdue for collection.
  if (s === 'partial' && isInvoiceOverdue(inv, now)) return 'overdue'
  return s
}

/** Aging bucket by days past due (`current` = not yet due / no due date). */
export function agingBucketOf(
  dueAtUtc: number | null | undefined,
  now: Date = new Date()
): AgingBucket {
  const due = toDate(dueAtUtc)
  if (!due) return 'current'
  const days = Math.floor((startOfDay(now).getTime() - startOfDay(due).getTime()) / (DAY * 1000))
  if (days <= 0) return 'current'
  if (days <= 30) return 'b0_30'
  if (days <= 60) return 'b31_60'
  if (days <= 90) return 'b61_90'
  return 'b90Plus'
}

/** Open = posted with a positive balance. */
export function isOpenInvoice(inv: InvoiceLike): boolean {
  return inv.status === 'posted' && toDecimalSafe(inv.balanceDue).gt(0)
}

/** Outstanding balance in IDR (server base value, else converted at the locked rate). */
export function invoiceBalanceBase(inv: InvoiceLike): string {
  if (inv.balanceDueBase !== undefined) return toDecimalSafe(inv.balanceDueBase).toFixed(4)
  if (!inv.currencyCode || inv.currencyCode === baseCurrency())
    return toDecimalSafe(inv.balanceDue).toFixed(4)
  return toDecimalSafe(toIdr(inv.balanceDue, inv.fxRateLocked)).toFixed(4)
}

export interface CustomerAgingRow {
  customerId: string
  customerName: string
  buckets: Record<AgingBucket, string>
  total: string
  count: number
}

/** Per-customer open balances (IDR) by bucket, largest total first. */
export function buildCustomerAging(
  invoices: readonly (InvoiceLike & {
    customerId: string
    customerName?: string | null | undefined
  })[],
  now: Date = new Date()
): CustomerAgingRow[] {
  const map = new Map<
    string,
    { name: string; buckets: Record<AgingBucket, Decimal>; total: Decimal; count: number }
  >()
  for (const inv of invoices) {
    if (!isOpenInvoice(inv)) continue
    const bal = new Decimal(invoiceBalanceBase(inv))
    const b = agingBucketOf(inv.dueAtUtc, now)
    let entry = map.get(inv.customerId)
    if (!entry) {
      entry = {
        name: inv.customerName ?? inv.customerId,
        buckets: {
          current: new Decimal(0),
          b0_30: new Decimal(0),
          b31_60: new Decimal(0),
          b61_90: new Decimal(0),
          b90Plus: new Decimal(0),
        },
        total: new Decimal(0),
        count: 0,
      }
      map.set(inv.customerId, entry)
    }
    entry.buckets[b] = entry.buckets[b].plus(bal)
    entry.total = entry.total.plus(bal)
    entry.count += 1
  }
  return [...map.entries()]
    .map(([customerId, e]) => ({
      customerId,
      customerName: e.name,
      buckets: {
        current: e.buckets.current.toFixed(4),
        b0_30: e.buckets.b0_30.toFixed(4),
        b31_60: e.buckets.b31_60.toFixed(4),
        b61_90: e.buckets.b61_90.toFixed(4),
        b90Plus: e.buckets.b90Plus.toFixed(4),
      },
      total: e.total.toFixed(4),
      count: e.count,
    }))
    .sort((a, b) => new Decimal(b.total).cmp(a.total))
}

/** Due date input value = issue date + terms (null terms ⇒ 30 days). */
export function dueDateFromTerms(
  issueDateInput: string,
  termsDays: number | null | undefined
): string {
  const base = fromDateInputValue(issueDateInput) ?? new Date()
  const days = termsDays ?? DEFAULT_PAYMENT_TERMS_DAYS
  return toDateInputValue(new Date(base.getFullYear(), base.getMonth(), base.getDate() + days))
}

/** 'YYYY-MM-DD' one interval after `from` (local calendar). */
export function addInterval(fromInput: string, interval: 'weekly' | 'monthly'): string {
  const d = fromDateInputValue(fromInput) ?? new Date()
  return toDateInputValue(
    interval === 'weekly'
      ? new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7)
      : new Date(d.getFullYear(), d.getMonth() + 1, d.getDate())
  )
}

/** Sort key for money columns (display always uses the decimal string). */
export function sortableAmount(v: string | null | undefined): number {
  return toDecimalSafe(v).toNumber()
}
