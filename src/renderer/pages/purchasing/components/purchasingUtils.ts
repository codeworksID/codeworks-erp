/**
 * Pure helpers shared by the purchasing list, forms and detail pages.
 *
 * Money math here is display-only (decimal.js); main recomputes and stores
 * every total. Nothing in this file touches `window.api`.
 */

import { standardTaxRate } from '@renderer/components/documents/constants'
import { type LineDraft, normalizeDecimal } from '@renderer/components/documents/lineItems'
import { businessErrorMessage } from '@renderer/lib/businessErrors'
import { toDate, toDateInputValue, toDecimalSafe } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { baseCurrency } from '@renderer/state/Region'
import type { DebitNote, PurchaseOrder, VendorBill } from '@shared/ipc'
import Decimal from 'decimal.js'

/** Default tax rate for a new line: PPN (11%) for IDR, 0 for foreign currency. */
export function defaultTaxRate(currency: string): string {
  return currency.toUpperCase() === 'IDR' ? standardTaxRate() : '0'
}

/**
 * When the currency changes, lines still carrying the old default tax rate
 * follow the new default (11% <-> 0%); manually edited rates are kept.
 * Returns new line objects (immutable).
 */
export function retaxLinesForCurrency(
  lines: readonly LineDraft[],
  fromCurrency: string,
  toCurrency: string
): LineDraft[] {
  const from = defaultTaxRate(fromCurrency)
  const to = defaultTaxRate(toCurrency)
  if (from === to) return lines.slice()
  return lines.map((l) => (l.taxRate === from ? { ...l, taxRate: to } : l))
}

/** Today as a LOCAL "YYYY-MM-DD". */
export function todayInput(now: Date = new Date()): string {
  return toDateInputValue(now)
}

/** "YYYY-MM-DD" + n days (local calendar). Invalid input → ''. */
export function addDaysInput(ymd: string, days: number): string {
  const d = toDate(ymd)
  if (!d) return ''
  return toDateInputValue(new Date(d.getFullYear(), d.getMonth(), d.getDate() + days))
}

type T = (key: string, vars?: Record<string, string | number>) => string

/** businessErrorMessage + the purchasing codes it doesn't know yet. */
export function purchasingErrorMessage(
  t: T,
  res: { code?: string | undefined; message?: string | undefined }
): string {
  const code = res.code ?? ''
  const message = res.message ?? ''
  if (code.endsWith('_NOT_DRAFT')) return t('purchasing.err.notDraft')
  if (code.endsWith('_RETURN_QTY_EXCEEDED')) return t('purchasing.err.returnQtyExceeded')
  if (code.endsWith('_HAS_DEBIT_NOTES')) return t('purchasing.err.hasDebitNotes')
  if (code.endsWith('_INSUFFICIENT_STOCK')) return t('purchasing.err.insufficientStock')
  if (code.endsWith('_OVERPAYMENT')) return t('purchasing.err.overpayment')
  if (message.includes('cannot_delete_po_with_bills')) return t('purchasing.cannotDeleteWithBills')
  const removed = /order_line_received: (.+)$/.exec(message)
  if (removed) return t('purchasing.err.lineReceived', { item: removed[1] ?? '' })
  const below = /order_qty_below_received: (.+) \S+ < (\S+)$/.exec(message)
  if (below) {
    return t('purchasing.err.qtyBelowReceived', {
      item: below[1] ?? '',
      qty: normalizeDecimal(below[2]),
    })
  }
  if (message.includes('order_party_received')) return t('purchasing.err.partyReceived')
  if (message.includes('purchase_order_has_receipts')) {
    return t('commerce.err.purchase_order_has_receipts')
  }
  return businessErrorMessage(t, res)
}

/** Message of an unknown thrown value. */
export function errorText(err: unknown): string {
  return plainError(err)
}

/** Document date of a bill (bill date, falling back to posting / creation). */
export function billDate(b: Pick<VendorBill, 'issuedAtUtc' | 'postedAtUtc' | 'createdAt'>) {
  return b.issuedAtUtc ?? b.postedAtUtc ?? b.createdAt
}

/** Document date of a PO. */
export function poDate(p: Pick<PurchaseOrder, 'issuedAtUtc' | 'createdAt'>) {
  return p.issuedAtUtc ?? p.createdAt
}

/** Document date of a debit note. */
export function debitNoteDate(d: Pick<DebitNote, 'issuedAtUtc' | 'postedAtUtc' | 'createdAt'>) {
  return d.issuedAtUtc ?? d.postedAtUtc ?? d.createdAt
}

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate())
}

/** Whole days a due date is past `now` (≤ 0 = not yet due). */
export function daysOverdue(dueAtUtc: number | null | undefined, now: Date = new Date()): number {
  const due = toDate(dueAtUtc ?? null)
  if (!due) return 0
  const ms = startOfDay(now).getTime() - startOfDay(due).getTime()
  return Math.round(ms / 86_400_000)
}

/** Posted bill with something left to pay. */
export function isOpenBill(b: Pick<VendorBill, 'status' | 'balanceDue'>): boolean {
  return b.status === 'posted' && toDecimalSafe(b.balanceDue).gt(0)
}

/** Open bill whose due date has passed. */
export function isOverdueBill(
  b: Pick<VendorBill, 'status' | 'balanceDue' | 'dueAtUtc'>,
  now: Date = new Date()
): boolean {
  return isOpenBill(b) && daysOverdue(b.dueAtUtc, now) > 0
}

export const AGING_BUCKETS = ['current', 'b0_30', 'b31_60', 'b61_90', 'b90Plus'] as const
export type AgingBucket = (typeof AGING_BUCKETS)[number]

/** Bucket for a bill: not yet due, 1–30, 31–60, 61–90, > 90 days overdue. */
export function agingBucketOf(dueAtUtc: number | null | undefined, now: Date = new Date()) {
  const days = daysOverdue(dueAtUtc, now)
  let bucket: AgingBucket = 'current'
  if (days > 90) bucket = 'b90Plus'
  else if (days > 60) bucket = 'b61_90'
  else if (days > 30) bucket = 'b31_60'
  else if (days > 0) bucket = 'b0_30'
  return bucket
}

export interface SupplierAgingRow extends Record<string, unknown> {
  supplierId: string
  supplierName: string
  current: string
  b0_30: string
  b31_60: string
  b61_90: string
  b90Plus: string
  total: string
  billCount: number
}

/**
 * Per-supplier AP aging from the open bills, in base currency (IDR) using
 * each bill's `balanceDueBase` (falls back to balanceDue for IDR bills).
 * Sorted by total outstanding, largest first.
 */
export function supplierAging(
  bills: readonly VendorBill[],
  now: Date = new Date()
): SupplierAgingRow[] {
  const acc = new Map<
    string,
    { name: string; sums: Record<AgingBucket, Decimal>; total: Decimal; count: number }
  >()
  for (const b of bills) {
    if (!isOpenBill(b)) continue
    const amount = toDecimalSafe(
      b.balanceDueBase ?? (b.currencyCode === baseCurrency() ? b.balanceDue : '0')
    )
    const entry = acc.get(b.supplierId) ?? {
      name: b.supplierName ?? b.supplierId,
      sums: {
        current: new Decimal(0),
        b0_30: new Decimal(0),
        b31_60: new Decimal(0),
        b61_90: new Decimal(0),
        b90Plus: new Decimal(0),
      },
      total: new Decimal(0),
      count: 0,
    }
    const bucket = agingBucketOf(b.dueAtUtc, now)
    entry.sums[bucket] = entry.sums[bucket].plus(amount)
    entry.total = entry.total.plus(amount)
    entry.count += 1
    acc.set(b.supplierId, entry)
  }
  return [...acc.entries()]
    .map(([supplierId, e]) => ({
      supplierId,
      supplierName: e.name,
      current: e.sums.current.toFixed(4),
      b0_30: e.sums.b0_30.toFixed(4),
      b31_60: e.sums.b31_60.toFixed(4),
      b61_90: e.sums.b61_90.toFixed(4),
      b90Plus: e.sums.b90Plus.toFixed(4),
      total: e.total.toFixed(4),
      billCount: e.count,
    }))
    .sort((a, b) => new Decimal(b.total).comparedTo(new Decimal(a.total)))
}

/** Stable JSON snapshot for dirty-checking a form draft (ignores line keys). */
export function draftSignature(value: unknown): string {
  return JSON.stringify(value, (k, v) => (k === 'key' ? undefined : v))
}
