/**
 * Sales service (plan todo 19) — the revenue document chain:
 *
 *   quote → sales order → invoice → payment  (+ credit notes, AR aging)
 *
 * Every monetary value flows through decimal.js (never `Number`). The
 * DB stores TEXT for subtotal/total/line_total/amount and the service
 * canonicalises to a 4-dp string.
 *
 * Totals / PPN: computed in main by `accounting/tax.ts#computeDocumentTotals`
 * (document-level tax per rate on the DPP; IDR tax rounded DOWN to whole
 * rupiah, other currencies to 2 dp). The renderer never supplies totals
 * for documents that carry lines.
 *
 * FX: `fx_rate_locked` = base (IDR) units per 1 document unit, resolved
 * at creation by `fx/rates.ts#resolveLockedRate` (explicit rate, else the
 * newest fx_rates row, else the document is rejected). Journal amounts
 * and aging totals are in the base currency.
 *
 * Dates: `issued_at_utc` is the document date (tanggal faktur; defaults
 * to creation time); `due_at_utc` defaults to issued + the customer's
 * `payment_terms_days` (null ⇒ 30). `posted_at_utc` is the posting
 * moment; the GL entry and stock issue are dated `issued_at_utc`, and a
 * void reverses on that same date.
 *
 * Open balance (ONE place: `invoiceSettlement`): total − Σ live payments
 * − Σ posted credit notes applied to the invoice. `balanceDue`, aging,
 * overpayment checks and the paid flip all use it.
 *
 * Side effects run inside ONE `db.transaction` per business operation:
 *   - postInvoice: stock issue per line (moving-average cost) + GL
 *     (Dr AR / Cr Revenue / Cr PPN Keluaran, Dr COGS / Cr Inventory at
 *     the actual issue cost) + guarded status flip.
 *   - recordPayment / recordCustomerReceipt: payment row(s) + GL
 *     (Dr Kas 1100 or Bank 1110 / Cr AR) dated `paidAtUtc` + paid flip.
 *   - voidPayment: reversing GL + `voided_at_utc` + paid → posted.
 *   - voidInvoice: only when there are no live payments / credit notes;
 *     restock at the ORIGINAL issue cost + exact reversing GL entry.
 * Every write is period-locked (`assertPeriodOpen`) and every status
 * UPDATE carries a `WHERE status = ?` guard whose `changes` is checked.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import {
  type AgingReport,
  assertPeriodOpen,
  getARAgingsFromJournal,
  postSalesInvoiceJournal,
  requireSystemAccount,
  reverseSystemEntries,
  SYSTEM_ACCOUNT_CODES,
  systemEntryTsUtc,
} from '../accounting/service'
import { computeDocumentTotals, money } from '../accounting/tax'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { companyExportsDir } from '../db/company-context'
import { getDb } from '../db/connection'
import { UNLIMITED_ROWS } from '../db/list-limit'
import { resolveLockedRate, toBase, toDecimal } from '../fx/rates'
import { isServiceItem, issueStock, receiveStock, requireSellableItem } from '../inventory/service'
import { paymentTermsDaysFor, requireActiveCustomer } from '../masters/service'
import { baseCurrency, taxRounding } from '../region/service'
import { allocateSequence } from '../sequences/service'
import { clearDocumentLots, documentLineLots } from '../stock/document-lots'
import { resolveOutboundLots, reverseMovementLots } from '../stock/lots'
import { requireDocumentTaxCode } from '../taxes/service'
import {
  buildDocFilter,
  type DocListFilter,
  defaultWarehouseId,
  postBaseJournal,
  resolveCashAccountId,
} from './gl'

const SECONDS_PER_DAY = 86_400

function nowUtc(): number {
  return Math.floor(Date.now() / 1000)
}

function actorOr(id: string | null | undefined): string | null {
  return id ?? getCurrentActorUserId()
}

/** Quote status literal. */
export type QuoteStatus = 'draft' | 'sent' | 'accepted' | 'rejected' | 'invoiced'

/** Sales-order status literal. */
export type SalesOrderStatus = 'draft' | 'confirmed' | 'invoiced' | 'cancelled'

/** Invoice status literal. */
export type InvoiceStatus = 'draft' | 'posted' | 'paid' | 'void'

/** Public quote shape (camelCase). */
export interface SalesQuote {
  id: string
  documentNumber: string | null
  customerId: string
  /** Customer display name (joined). */
  customerName: string | null
  currencyCode: string
  fxRateLockedAt: number | null
  subtotal: string
  taxAmount: string
  /** True when the line prices include tax (design D5; only when true). */
  pricesIncludeTax?: boolean
  total: string
  status: QuoteStatus
  issuedAtUtc: number | null
  createdAt: number
  updatedAt: number
  /** Server-side lines (included in list + get responses). */
  lines?: DocumentLine[]
}

/** Public sales-order shape. */
export interface SalesOrder {
  id: string
  documentNumber: string | null
  customerId: string
  customerName: string | null
  currencyCode: string
  fxRateLockedAt: number | null
  subtotal: string
  taxAmount: string
  /** True when the line prices include tax (design D5; only when true). */
  pricesIncludeTax?: boolean
  total: string
  status: SalesOrderStatus
  issuedAtUtc: number | null
  createdAt: number
  updatedAt: number
  /** Server-side lines (included in list + get responses). */
  lines?: DocumentLine[]
}

/** A persisted quote / SO line. */
export interface DocumentLine {
  id: string
  itemId: string | null
  description: string
  qty: string
  unitPrice: string
  taxRate: string
  /** The tax code used (design D5; present only when one was). */
  taxCodeId?: string
  lineTotal: string
}

/** Line input accepted by quote / SO create. */
export interface DocumentLineInput {
  itemId?: string | undefined
  description: string
  qty: string
  unitPrice: string
  taxRate: string
  /** Tax code id (design D5; when set, the code's rate wins). */
  taxCodeId?: string | undefined
}

/** Public invoice shape. */
export interface Invoice {
  id: string
  documentNumber: string | null
  customerId: string
  /** Customer display name (joined). */
  customerName: string | null
  salesOrderId: string | null
  salesQuoteId: string | null
  currencyCode: string
  fxRateLockedAt: number | null
  fxRateLocked: string
  subtotal: string
  taxAmount: string
  /** True when the line prices include tax (design D5; only when true). */
  pricesIncludeTax?: boolean
  total: string
  /** Σ live (non-voided) payments, document currency. */
  amountPaid: string
  /** Σ posted credit notes applied to this invoice, document currency. */
  amountCredited: string
  /** total − amountPaid − amountCredited (never negative), document currency. */
  balanceDue: string
  /** Base-currency (IDR) equivalents at the locked rate — what the books carry. */
  totalBase: string
  taxAmountBase: string
  balanceDueBase: string
  status: InvoiceStatus
  /** Document date (tanggal faktur). */
  issuedAtUtc: number | null
  postedAtUtc: number | null
  dueAtUtc: number | null
  voidedAtUtc: number | null
  createdAt: number
  updatedAt: number
}

/** Public invoice line shape. */
export interface InvoiceLine {
  id: string
  salesInvoiceId: string
  itemId: string
  qty: string
  unitPrice: string
  lineTotal: string
  taxRate: string
  /** The tax code used (design D5; present only when one was). */
  taxCodeId?: string
  currencyCode: string
  fxRateLockedAt: number | null
}

/** Public payment shape. */
export interface PaymentReceived {
  id: string
  customerId: string
  currencyCode: string
  amount: string
  amountBase: string | null
  appliedToInvoiceId: string
  paidAtUtc: number
  method: string | null
  reference: string | null
  /** '1100' Kas / '1110' Bank; null on legacy rows (derived from method). */
  cashAccountCode: string | null
  voidedAtUtc: number | null
}

/** Internal snake_case rows. */
interface QuoteRow {
  id: string
  document_number: string | null
  customer_id: string
  customer_name: string | null
  currency_code: string
  fx_rate_locked_at: number | null
  subtotal: string
  tax_amount: string
  prices_include_tax: number
  total: string
  status: string
  issued_at_utc: number | null
  created_at: number
  updated_at: number
  deleted_at: number | null
}

type OrderRow = QuoteRow

export interface InvoiceRow {
  id: string
  document_number: string | null
  customer_id: string
  customer_name: string | null
  sales_order_id: string | null
  sales_quote_id: string | null
  currency_code: string
  fx_rate_locked_at: number | null
  fx_rate_locked: string
  subtotal: string
  tax_amount: string
  prices_include_tax: number
  total: string
  status: string
  issued_at_utc: number | null
  posted_at_utc: number | null
  due_at_utc: number | null
  voided_at_utc: number | null
  deleted_at: number | null
  created_at: number
  updated_at: number
}

interface InvoiceLineRow {
  id: string
  sales_invoice_id: string
  item_id: string
  qty: string
  unit_price: string
  line_total: string
  tax_rate: string
  tax_code_id?: string | null
  currency_code: string
  fx_rate_locked_at: number | null
}

export interface PaymentRow {
  id: string
  customer_id: string
  currency_code: string
  amount: string
  amount_base: string | null
  applied_to_invoice_id: string
  paid_at_utc: number
  method: string | null
  reference: string | null
  cash_account_code: string | null
  voided_at_utc: number | null
}

interface DocLineRow {
  id: string
  item_id: string | null
  description: string
  qty: string
  unit_price: string
  tax_rate: string
  tax_code_id?: string | null
  line_total: string
}

function toQuoteShape(row: QuoteRow): SalesQuote {
  return {
    id: row.id,
    documentNumber: row.document_number,
    customerId: row.customer_id,
    customerName: row.customer_name,
    currencyCode: row.currency_code,
    fxRateLockedAt: row.fx_rate_locked_at,
    subtotal: row.subtotal,
    taxAmount: row.tax_amount,
    ...(row.prices_include_tax === 1 ? { pricesIncludeTax: true } : {}),
    total: row.total,
    status: row.status as QuoteStatus,
    issuedAtUtc: row.issued_at_utc,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toOrderShape(row: OrderRow): SalesOrder {
  return { ...toQuoteShape(row), status: row.status as SalesOrderStatus }
}

function toInvoiceShape(row: InvoiceRow): Invoice {
  const s = invoiceSettlement(row)
  const due = toDecimal(row.total).minus(s.paid).minus(s.credited)
  const totalBase = toBase(row.total, row.fx_rate_locked)
  const openBase = totalBase.minus(s.paidBase).minus(s.creditedBase)
  const zero = money(new Decimal(0))
  return {
    id: row.id,
    documentNumber: row.document_number,
    customerId: row.customer_id,
    customerName: row.customer_name,
    salesOrderId: row.sales_order_id,
    salesQuoteId: row.sales_quote_id,
    currencyCode: row.currency_code,
    fxRateLockedAt: row.fx_rate_locked_at,
    fxRateLocked: row.fx_rate_locked,
    subtotal: row.subtotal,
    taxAmount: row.tax_amount,
    ...(row.prices_include_tax === 1 ? { pricesIncludeTax: true } : {}),
    total: row.total,
    amountPaid: money(s.paid),
    amountCredited: money(s.credited),
    balanceDue: row.status === 'void' || due.isNegative() ? zero : money(due),
    totalBase: money(totalBase),
    taxAmountBase: money(toBase(row.tax_amount, row.fx_rate_locked)),
    balanceDueBase: row.status === 'void' || openBase.isNegative() ? zero : money(openBase),
    status: row.status as InvoiceStatus,
    issuedAtUtc: row.issued_at_utc,
    postedAtUtc: row.posted_at_utc,
    dueAtUtc: row.due_at_utc,
    voidedAtUtc: row.voided_at_utc,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toLineShape(row: InvoiceLineRow): InvoiceLine {
  return {
    id: row.id,
    salesInvoiceId: row.sales_invoice_id,
    itemId: row.item_id,
    qty: row.qty,
    unitPrice: row.unit_price,
    lineTotal: row.line_total,
    taxRate: row.tax_rate,
    ...(row.tax_code_id !== null && row.tax_code_id !== undefined
      ? { taxCodeId: row.tax_code_id }
      : {}),
    currencyCode: row.currency_code,
    fxRateLockedAt: row.fx_rate_locked_at,
  }
}

function toDocLineShape(row: DocLineRow): DocumentLine {
  return {
    id: row.id,
    itemId: row.item_id,
    description: row.description,
    qty: row.qty,
    unitPrice: row.unit_price,
    taxRate: row.tax_rate,
    ...(row.tax_code_id !== null && row.tax_code_id !== undefined
      ? { taxCodeId: row.tax_code_id }
      : {}),
    lineTotal: row.line_total,
  }
}

export function toPaymentShape(row: PaymentRow): PaymentReceived {
  return {
    id: row.id,
    customerId: row.customer_id,
    currencyCode: row.currency_code,
    amount: row.amount,
    amountBase: row.amount_base,
    appliedToInvoiceId: row.applied_to_invoice_id,
    paidAtUtc: row.paid_at_utc,
    method: row.method,
    reference: row.reference,
    cashAccountCode: row.cash_account_code,
    voidedAtUtc: row.voided_at_utc,
  }
}

/** Quote / SO columns (doc alias `d`, customer alias `p`). */
const QUOTE_SELECT =
  'd.id, d.document_number, d.customer_id, p.name AS customer_name, d.currency_code, d.fx_rate_locked_at, d.subtotal, d.tax_amount, d.prices_include_tax, d.total, d.status, d.issued_at_utc, d.created_at, d.updated_at, d.deleted_at'
const ORDER_SELECT = QUOTE_SELECT
/** Invoice columns (doc alias `d`, customer alias `p`). */
const INVOICE_SELECT =
  'd.id, d.document_number, d.customer_id, p.name AS customer_name, d.sales_order_id, d.sales_quote_id, d.currency_code, d.fx_rate_locked_at, d.fx_rate_locked, d.subtotal, d.tax_amount, d.prices_include_tax, d.total, d.status, d.issued_at_utc, d.posted_at_utc, d.due_at_utc, d.voided_at_utc, d.deleted_at, d.created_at, d.updated_at'
const QUOTE_FROM = 'sales_quotes d LEFT JOIN customers p ON p.id = d.customer_id'
const ORDER_FROM = 'sales_orders d LEFT JOIN customers p ON p.id = d.customer_id'
const INVOICE_FROM = 'sales_invoices d LEFT JOIN customers p ON p.id = d.customer_id'
const LINE_COLUMNS =
  'id, sales_invoice_id, item_id, qty, unit_price, line_total, tax_rate, tax_code_id, currency_code, fx_rate_locked_at'
export const PAYMENT_COLUMNS =
  'id, customer_id, currency_code, amount, amount_base, applied_to_invoice_id, paid_at_utc, method, reference, cash_account_code, voided_at_utc'
const DOC_LINE_COLUMNS =
  'id, item_id, description, qty, unit_price, tax_rate, tax_code_id, line_total'

/** Internal error for an illegal status transition. */
export class InvalidStatusTransitionError extends Error {
  constructor(from: string, to: string) {
    super(`invalid_status_transition: ${from} → ${to}`)
    this.name = 'InvalidStatusTransitionError'
  }
}

/** Internal error for paying more than an invoice's open balance. */
export class OverpaymentError extends Error {
  constructor(requested: string, open: string) {
    super(`overpayment: requested ${requested} > open_balance ${open}`)
    this.name = 'OverpaymentError'
  }
}

/** Thrown when a guarded status UPDATE matched no row (concurrent change). */
export class ConcurrentModificationError extends Error {
  constructor(entity: string, id: string) {
    super(`concurrent_modification: ${entity} ${id} changed while being updated`)
    this.name = 'ConcurrentModificationError'
  }
}

// ── Status-transition tables ──────────────────────────────────────────────

const QUOTE_TRANSITIONS: Record<QuoteStatus, readonly QuoteStatus[]> = {
  draft: ['sent', 'rejected'],
  sent: ['accepted', 'rejected'],
  accepted: ['invoiced', 'rejected'],
  rejected: [],
  invoiced: [],
}

const ORDER_TRANSITIONS: Record<SalesOrderStatus, readonly SalesOrderStatus[]> = {
  draft: ['confirmed', 'cancelled'],
  confirmed: ['invoiced', 'cancelled'],
  invoiced: [],
  cancelled: [],
}

function assertTransition(
  current: QuoteStatus | SalesOrderStatus | InvoiceStatus,
  next: QuoteStatus | SalesOrderStatus | InvoiceStatus,
  table: Record<string, readonly string[]>
): void {
  const allowed = table[current]
  if (!allowed?.includes(next)) {
    throw new InvalidStatusTransitionError(current, next)
  }
}

/** Run a guarded UPDATE and require exactly one affected row. */
export function guardedUpdate(sql: string, params: unknown[], entity: string, id: string): void {
  const res = getDb()
    .prepare(sql)
    .run(...params)
  if (res.changes !== 1) throw new ConcurrentModificationError(entity, id)
}

function assertNonNegativeDecimal(value: string, field: string): string {
  let d: Decimal
  try {
    d = toDecimal(value)
  } catch {
    throw new Error(`invalid_${field}: ${value}`)
  }
  if (!d.isFinite() || d.isNegative()) throw new Error(`invalid_${field}: ${value}`)
  return money(d)
}

function parsePositiveAmount(value: string): Decimal {
  let amount: Decimal
  try {
    amount = toDecimal(value)
  } catch {
    throw new Error(`invalid_amount: ${value}`)
  }
  if (!amount.isFinite() || amount.isNegative() || amount.isZero()) {
    throw new Error(`invalid_amount: ${value}`)
  }
  return amount
}

/** Due date: explicit, else issued + the customer's payment terms. */
function defaultDueAt(customerId: string, issuedAt: number): number {
  return issuedAt + paymentTermsDaysFor('customer', customerId) * SECONDS_PER_DAY
}

// ── Quotes / sales orders (shared header + lines plumbing) ────────────────

interface HeaderTotals {
  subtotal: string
  taxAmount: string
  total: string
}

/** A line whose `taxCodeId` (if any) was resolved to its rate + key. */
export interface ResolvedTaxLine {
  taxCodeId: string | null
  /** `computeDocumentTotals` group key; `code:<id>` when a code was used. */
  taxKey: string | undefined
  taxRate: string
}

/**
 * Resolve every line's `taxCodeId` (design D5): an unknown, inactive,
 * withholding or wrong-kind code throws `invalid_tax_code: <id>` before
 * anything is written. A line with a code takes the code's rate (any
 * payload `taxRate` is ignored); lines without keep theirs.
 */
export function resolveDocumentTaxCodes<
  L extends { taxRate?: string | undefined; taxCodeId?: string | null | undefined },
>(db: ReturnType<typeof getDb>, lines: L[], side: 'sales' | 'purchase'): ResolvedTaxLine[] {
  return lines.map((line) => {
    if (line.taxCodeId === undefined || line.taxCodeId === null) {
      return { taxCodeId: null, taxKey: undefined, taxRate: line.taxRate ?? '0' }
    }
    const code = requireDocumentTaxCode(db, line.taxCodeId, side)
    return { taxCodeId: code.id, taxKey: `code:${code.id}`, taxRate: code.rate }
  })
}

/**
 * The GL tax split for a stored sales invoice (design D5 "Posting"):
 * groups the stored lines exactly like `computeDocumentTotals` (a code
 * keeps its own group), sums each group's tax in DOCUMENT currency and
 * maps it to `outputAccountCode ?? '2200'`; account codes are emitted
 * in ascending order. `undefined` when no line used a code — the caller
 * then posts today's single 2200 credit.
 */
export function salesTaxSplits(
  header: { currency_code: string; fx_rate_locked: string; prices_include_tax?: number },
  lines: Array<{ tax_code_id?: string | null; qty: string; unit_price: string; tax_rate: string }>
): Array<{ accountCode: string; amount: string }> | undefined {
  if (lines.every((l) => l.tax_code_id === null || l.tax_code_id === undefined)) return undefined
  const computed = computeDocumentTotals(
    header.currency_code,
    lines.map((l) => ({
      qty: l.qty,
      unitPrice: l.unit_price,
      taxRate: l.tax_rate,
      ...(l.tax_code_id ? { taxKey: `code:${l.tax_code_id}` } : {}),
    })),
    {
      pricesIncludeTax: header.prices_include_tax === 1,
      rounding: taxRounding(),
      baseCurrency: baseCurrency(),
    }
  )
  // Per-group tax: group by (taxKey, rate) like the engine, sum line tax.
  const db = getDb()
  const perAccount = new Map<string, Decimal>()
  const groups = new Map<string, number[]>()
  lines.forEach((l, i) => {
    const key = l.tax_code_id ? `code:${l.tax_code_id}\u0000${l.tax_rate}` : l.tax_rate.toString()
    const g = groups.get(key) ?? []
    g.push(i)
    groups.set(key, g)
  })
  for (const [key, idxs] of groups) {
    let tax = new Decimal(0)
    for (const i of idxs) tax = tax.plus(computed.lines[i]?.tax ?? new Decimal(0))
    const codeId = key.startsWith('code:') ? key.slice(5, key.indexOf('\u0000')) : null
    let accountCode: string
    if (codeId) {
      const row = db
        .prepare('SELECT output_account_code FROM tax_codes WHERE id = ?')
        .get(codeId) as { output_account_code: string | null } | undefined
      accountCode = row?.output_account_code ?? SYSTEM_ACCOUNT_CODES.ppnKeluaran
    } else {
      accountCode = SYSTEM_ACCOUNT_CODES.ppnKeluaran
    }
    perAccount.set(accountCode, (perAccount.get(accountCode) ?? new Decimal(0)).plus(tax))
  }
  return [...perAccount.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([accountCode, amount]) => ({ accountCode, amount: money(amount) }))
}

/**
 * Resolve header totals: with lines → computed in main (lines are
 * validated: items must be active); without lines → legacy header-only
 * subtotal/total (validated non-negative, no tax).
 */
function resolveHeaderTotals(
  currencyCode: string,
  lines: DocumentLineInput[] | undefined,
  legacy: { subtotal?: string | undefined; total?: string | undefined },
  resolved: ResolvedTaxLine[],
  pricesIncludeTax = false
): { totals: HeaderTotals; computedLines: Array<DocumentLineInput & { lineTotal: string }> } {
  if (lines && lines.length > 0) {
    for (const l of lines) if (l.itemId) requireSellableItem(l.itemId)
    const computed = computeDocumentTotals(
      currencyCode,
      lines.map((l, i) => ({
        qty: l.qty,
        unitPrice: l.unitPrice,
        ...(resolved[i]?.taxKey !== undefined ? { taxKey: resolved[i]?.taxKey } : {}),
        taxRate: resolved[i]?.taxRate ?? l.taxRate,
      })),
      {
        pricesIncludeTax,
        rounding: taxRounding(),
        baseCurrency: baseCurrency(),
      }
    )
    return {
      totals: {
        subtotal: money(computed.subtotal),
        taxAmount: money(computed.taxAmount),
        total: money(computed.total),
      },
      computedLines: lines.map((l, i) => ({
        ...l,
        lineTotal: money((computed.lines[i] as { total: Decimal }).total),
      })),
    }
  }
  const subtotal = assertNonNegativeDecimal(legacy.subtotal ?? '0', 'subtotal')
  const total = assertNonNegativeDecimal(legacy.total ?? legacy.subtotal ?? '0', 'total')
  return {
    totals: {
      subtotal,
      taxAmount: money(toDecimal(total).minus(toDecimal(subtotal)).abs()),
      total,
    },
    computedLines: [],
  }
}

function insertDocLines(
  table: 'sales_quote_lines' | 'sales_order_lines',
  parentColumn: 'sales_quote_id' | 'sales_order_id',
  parentId: string,
  lines: Array<DocumentLineInput & { lineTotal: string }>,
  resolved: ResolvedTaxLine[]
): void {
  const stmt = getDb().prepare(
    `INSERT INTO ${table} (id, ${parentColumn}, item_id, description, qty, unit_price, tax_rate, tax_code_id, line_total, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  lines.forEach((l, i) => {
    stmt.run(
      nanoid(),
      parentId,
      l.itemId ?? null,
      l.description,
      money(toDecimal(l.qty)),
      money(toDecimal(l.unitPrice)),
      resolved[i]?.taxRate ?? toDecimal(l.taxRate).toString(),
      resolved[i]?.taxCodeId ?? null,
      l.lineTotal,
      i
    )
  })
}

function readQuoteRow(id: string): QuoteRow | undefined {
  return getDb().prepare(`SELECT ${QUOTE_SELECT} FROM ${QUOTE_FROM} WHERE d.id = ?`).get(id) as
    | QuoteRow
    | undefined
}

function readOrderRow(id: string): OrderRow | undefined {
  return getDb().prepare(`SELECT ${ORDER_SELECT} FROM ${ORDER_FROM} WHERE d.id = ?`).get(id) as
    | OrderRow
    | undefined
}

/** Optional filters for the quote / SO / invoice list channels. */
export interface SalesListOptions {
  limit?: number | undefined
  offset?: number | undefined
  status?: readonly string[] | undefined
  customerId?: string | undefined
  from?: number | undefined
  to?: number | undefined
  /** Invoices only: posted + past due. */
  overdueOnly?: boolean | undefined
  /** Contains-match on document number / customer name / customer code. */
  search?: string | undefined
}

function toDocFilter(o: SalesListOptions): DocListFilter {
  return {
    status: o.status,
    partyId: o.customerId,
    from: o.from,
    to: o.to,
    overdueOnly: o.overdueOnly,
    search: o.search,
  }
}

// ── Quotes ────────────────────────────────────────────────────────────────

export function createQuote(input: {
  customerId: string
  currencyCode: string
  lines?: DocumentLineInput[] | undefined
  /** Legacy header-only totals (ignored when `lines` is given). */
  subtotal?: string
  total?: string
  fxRateLockedAt?: number
  pricesIncludeTax?: boolean
  createdByUserId: string | null
}): SalesQuote {
  const db = getDb()
  const id = nanoid()
  const now = nowUtc()
  const actor = actorOr(input.createdByUserId)

  db.transaction(() => {
    requireActiveCustomer(input.customerId)
    const resolved = input.lines ? resolveDocumentTaxCodes(db, input.lines, 'sales') : []
    const { totals, computedLines } = resolveHeaderTotals(
      input.currencyCode,
      input.lines,
      input,
      resolved,
      input.pricesIncludeTax
    )
    const documentNumber = allocateSequence('sales_quote')
    db.prepare(
      `INSERT INTO sales_quotes (id, document_number, customer_id, currency_code, fx_rate_locked_at, subtotal, tax_amount, total, status, issued_at_utc, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', NULL, ?, ?, ?)`
    ).run(
      id,
      documentNumber,
      input.customerId,
      input.currencyCode,
      input.fxRateLockedAt ?? null,
      totals.subtotal,
      totals.taxAmount,
      totals.total,
      actor,
      now,
      now
    )
    if (input.pricesIncludeTax) {
      db.prepare('UPDATE sales_quotes SET prices_include_tax = 1 WHERE id = ?').run(id)
    }
    insertDocLines('sales_quote_lines', 'sales_quote_id', id, computedLines, resolved)
  })()

  const shape = toQuoteShape(readQuoteRow(id) as QuoteRow)
  audit({
    actorUserId: actor,
    entity: 'sales_quote',
    entityId: id,
    action: 'create',
    after: { ...shape, lines: getQuoteLines(id) },
  })
  return shape
}

/**
 * Edit a DRAFT quote: customer, currency and/or lines (lines replace the
 * stored ones; totals recomputed in main). Rejected once sent.
 */
export function updateQuote(input: {
  id: string
  customerId?: string | undefined
  currencyCode?: string | undefined
  lines?: DocumentLineInput[] | undefined
}): SalesQuote {
  return updateDraftDocument('quote', input) as SalesQuote
}

export function updateQuoteStatus(id: string, status: QuoteStatus): SalesQuote {
  const db = getDb()
  const before = readQuoteRow(id)
  if (!before) throw new Error(`quote_not_found: ${id}`)

  assertTransition(before.status as QuoteStatus, status, QUOTE_TRANSITIONS)

  const issuedAt = status === 'sent' ? nowUtc() : before.issued_at_utc
  db.transaction(() => {
    guardedUpdate(
      'UPDATE sales_quotes SET status = ?, issued_at_utc = ?, updated_at = ? WHERE id = ? AND status = ?',
      [status, issuedAt, nowUtc(), id, before.status],
      'sales_quote',
      id
    )
  })()

  const afterShape = toQuoteShape(readQuoteRow(id) as QuoteRow)
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'sales_quote',
    entityId: id,
    action: 'update',
    before: toQuoteShape(before),
    after: afterShape,
  })
  return afterShape
}

export function getQuote(id: string): SalesQuote | null {
  const row = readQuoteRow(id)
  if (!row || row.deleted_at !== null) return null
  return toQuoteShape(row)
}

export function getQuoteLines(id: string): DocumentLine[] {
  return (
    getDb()
      .prepare(
        `SELECT ${DOC_LINE_COLUMNS} FROM sales_quote_lines WHERE sales_quote_id = ? ORDER BY sort_order ASC`
      )
      .all(id) as DocLineRow[]
  ).map(toDocLineShape)
}

export function listQuotes(options: SalesListOptions): SalesQuote[] {
  const f = buildDocFilter(toDocFilter(options), {
    partyColumn: 'customer_id',
    hasDue: false,
    now: nowUtc(),
  })
  // Hide soft-deleted rows from the live list (recycle-bin / restore path).
  f.where.push('d.deleted_at IS NULL')
  const where = f.where.length > 0 ? `WHERE ${f.where.join(' AND ')}` : ''
  const rows = getDb()
    .prepare(
      `SELECT ${QUOTE_SELECT} FROM ${QUOTE_FROM} ${where} ORDER BY d.created_at DESC LIMIT ? OFFSET ?`
    )
    .all(...f.params, options.limit ?? UNLIMITED_ROWS, options.offset ?? 0) as QuoteRow[]
  return rows.map((r) => ({ ...toQuoteShape(r), lines: getQuoteLines(r.id) }))
}

// ── Sales orders ───────────────────────────────────────────────────────────

export function createSalesOrder(input: {
  customerId: string
  currencyCode: string
  lines?: DocumentLineInput[] | undefined
  /** Legacy header-only totals (ignored when `lines` is given). */
  subtotal?: string
  total?: string
  fxRateLockedAt?: number
  pricesIncludeTax?: boolean
  createdByUserId: string | null
}): SalesOrder {
  const db = getDb()
  const id = nanoid()
  const now = nowUtc()
  const actor = actorOr(input.createdByUserId)

  db.transaction(() => {
    requireActiveCustomer(input.customerId)
    const resolved = input.lines ? resolveDocumentTaxCodes(db, input.lines, 'sales') : []
    const { totals, computedLines } = resolveHeaderTotals(
      input.currencyCode,
      input.lines,
      input,
      resolved,
      input.pricesIncludeTax
    )
    const documentNumber = allocateSequence('sales_order')
    db.prepare(
      `INSERT INTO sales_orders (id, document_number, customer_id, currency_code, fx_rate_locked_at, subtotal, tax_amount, total, status, issued_at_utc, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', NULL, ?, ?, ?)`
    ).run(
      id,
      documentNumber,
      input.customerId,
      input.currencyCode,
      input.fxRateLockedAt ?? null,
      totals.subtotal,
      totals.taxAmount,
      totals.total,
      actor,
      now,
      now
    )
    if (input.pricesIncludeTax) {
      db.prepare('UPDATE sales_orders SET prices_include_tax = 1 WHERE id = ?').run(id)
    }
    insertDocLines('sales_order_lines', 'sales_order_id', id, computedLines, resolved)
  })()

  const shape = toOrderShape(readOrderRow(id) as OrderRow)
  audit({
    actorUserId: actor,
    entity: 'sales_order',
    entityId: id,
    action: 'create',
    after: { ...shape, lines: getSalesOrderLines(id) },
  })
  return shape
}

/** Edit a DRAFT sales order (customer / currency / lines). */
export function updateSalesOrder(input: {
  id: string
  customerId?: string | undefined
  currencyCode?: string | undefined
  lines?: DocumentLineInput[] | undefined
}): SalesOrder {
  return updateDraftDocument('order', input) as SalesOrder
}

function updateDraftDocument(
  kind: 'quote' | 'order',
  input: {
    id: string
    customerId?: string | undefined
    currencyCode?: string | undefined
    lines?: DocumentLineInput[] | undefined
  }
): SalesQuote | SalesOrder {
  const db = getDb()
  const table = kind === 'quote' ? 'sales_quotes' : 'sales_orders'
  const lineTable = kind === 'quote' ? 'sales_quote_lines' : 'sales_order_lines'
  const parentColumn = kind === 'quote' ? 'sales_quote_id' : 'sales_order_id'
  const entity = kind === 'quote' ? 'sales_quote' : 'sales_order'
  const read = kind === 'quote' ? readQuoteRow : readOrderRow
  const readLines = kind === 'quote' ? getQuoteLines : getSalesOrderLines
  const before = read(input.id)
  if (!before)
    throw new Error(`${kind === 'quote' ? 'quote' : 'sales_order'}_not_found: ${input.id}`)
  if (before.status !== 'draft') throw new Error(`not_draft: ${entity} is ${before.status}`)
  const beforeLines = readLines(input.id)
  const customerId = input.customerId ?? before.customer_id
  const currencyCode = input.currencyCode ?? before.currency_code
  const now = nowUtc()

  db.transaction(() => {
    if (customerId !== before.customer_id) requireActiveCustomer(customerId)
    let totals: HeaderTotals = {
      subtotal: before.subtotal,
      taxAmount: before.tax_amount,
      total: before.total,
    }
    if (input.lines !== undefined) {
      const taxResolved =
        input.lines.length > 0 ? resolveDocumentTaxCodes(db, input.lines, 'sales') : []
      const resolved =
        input.lines.length > 0
          ? resolveHeaderTotals(currencyCode, input.lines, {}, taxResolved)
          : {
              totals: {
                subtotal: money(new Decimal(0)),
                taxAmount: money(new Decimal(0)),
                total: money(new Decimal(0)),
              },
              computedLines: [] as Array<DocumentLineInput & { lineTotal: string }>,
            }
      totals = resolved.totals
      db.prepare(`DELETE FROM ${lineTable} WHERE ${parentColumn} = ?`).run(input.id)
      insertDocLines(lineTable, parentColumn, input.id, resolved.computedLines, taxResolved)
    } else if (currencyCode !== before.currency_code && beforeLines.length > 0) {
      // Currency change re-rounds the tax (IDR vs 2-dp rule).
      const lines = beforeLines.map((l) => ({
        ...(l.itemId ? { itemId: l.itemId } : {}),
        description: l.description,
        qty: l.qty,
        unitPrice: l.unitPrice,
        taxRate: l.taxRate,
        ...(l.taxCodeId ? { taxCodeId: l.taxCodeId } : {}),
      }))
      const taxResolved = resolveDocumentTaxCodes(db, lines, 'sales')
      const resolved = resolveHeaderTotals(currencyCode, lines, {}, taxResolved)
      totals = resolved.totals
    }
    guardedUpdate(
      `UPDATE ${table} SET customer_id = ?, currency_code = ?, subtotal = ?, tax_amount = ?, total = ?, updated_at = ?
       WHERE id = ? AND status = 'draft'`,
      [customerId, currencyCode, totals.subtotal, totals.taxAmount, totals.total, now, input.id],
      entity,
      input.id
    )
  })()

  const afterRow = read(input.id) as QuoteRow
  const afterShape = kind === 'quote' ? toQuoteShape(afterRow) : toOrderShape(afterRow)
  const beforeShape = kind === 'quote' ? toQuoteShape(before) : toOrderShape(before)
  audit({
    actorUserId: getCurrentActorUserId(),
    entity,
    entityId: input.id,
    action: 'update',
    before: { ...beforeShape, lines: beforeLines },
    after: { ...afterShape, lines: readLines(input.id) },
  })
  return afterShape
}

export function updateSalesOrderStatus(id: string, status: SalesOrderStatus): SalesOrder {
  const db = getDb()
  const before = readOrderRow(id)
  if (!before) throw new Error(`sales_order_not_found: ${id}`)

  assertTransition(before.status as SalesOrderStatus, status, ORDER_TRANSITIONS)

  const issuedAt = status === 'confirmed' ? nowUtc() : before.issued_at_utc
  db.transaction(() => {
    guardedUpdate(
      'UPDATE sales_orders SET status = ?, issued_at_utc = ?, updated_at = ? WHERE id = ? AND status = ?',
      [status, issuedAt, nowUtc(), id, before.status],
      'sales_order',
      id
    )
  })()

  const afterShape = toOrderShape(readOrderRow(id) as OrderRow)
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'sales_order',
    entityId: id,
    action: 'update',
    before: toOrderShape(before),
    after: afterShape,
  })
  return afterShape
}

export function getSalesOrder(id: string): SalesOrder | null {
  const row = readOrderRow(id)
  if (!row || row.deleted_at !== null) return null
  return toOrderShape(row)
}

export function getSalesOrderLines(id: string): DocumentLine[] {
  return (
    getDb()
      .prepare(
        `SELECT ${DOC_LINE_COLUMNS} FROM sales_order_lines WHERE sales_order_id = ? ORDER BY sort_order ASC`
      )
      .all(id) as DocLineRow[]
  ).map(toDocLineShape)
}

export function listSalesOrders(options: SalesListOptions): SalesOrder[] {
  const f = buildDocFilter(toDocFilter(options), {
    partyColumn: 'customer_id',
    hasDue: false,
    now: nowUtc(),
  })
  // Hide soft-deleted rows from the live list (recycle-bin / restore path).
  f.where.push('d.deleted_at IS NULL')
  const where = f.where.length > 0 ? `WHERE ${f.where.join(' AND ')}` : ''
  const rows = getDb()
    .prepare(
      `SELECT ${ORDER_SELECT} FROM ${ORDER_FROM} ${where} ORDER BY d.created_at DESC LIMIT ? OFFSET ?`
    )
    .all(...f.params, options.limit ?? UNLIMITED_ROWS, options.offset ?? 0) as OrderRow[]
  return rows.map((r) => ({ ...toOrderShape(r), lines: getSalesOrderLines(r.id) }))
}

/**
 * Soft-delete a sales quote. Refused unless status is draft or rejected
 * (a rejected quote has no business value left but is still restorable);
 * refused if the quote is already invoiced. The row's `deleted_at` is
 * stamped so the recycle bin can offer restore.
 */
export function deleteQuote(input: { id: string }): void {
  const db = getDb()
  const before = readQuoteRow(input.id)
  if (!before || before.deleted_at !== null) throw new Error(`quote_not_found: ${input.id}`)
  if (before.status === 'invoiced') throw new Error('not_draft: quote has already been invoiced')
  if (before.status !== 'draft' && before.status !== 'rejected')
    throw new Error(`not_draft: quote is ${before.status}`)
  const lines = getQuoteLines(input.id)
  const now = nowUtc()
  db.transaction(() => {
    guardedUpdate(
      `UPDATE sales_quotes SET deleted_at = ?, updated_at = ?
       WHERE id = ? AND deleted_at IS NULL AND status IN ('draft','rejected')`,
      [now, now, input.id],
      'sales_quote',
      input.id
    )
  })()
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'sales_quote',
    entityId: input.id,
    action: 'delete',
    before: { ...toQuoteShape(before), lines },
  })
}

/**
 * Soft-delete a sales order. Refused unless the order is still a draft
 * (confirmed/cancelled/invoiced carry downstream effects — refuse). Also
 * refused if any non-void, non-deleted invoice references the SO.
 * The row's `deleted_at` is stamped so the recycle bin can offer restore.
 */
export function deleteSalesOrder(input: { id: string }): void {
  const db = getDb()
  const before = readOrderRow(input.id)
  if (!before || before.deleted_at !== null) throw new Error(`sales_order_not_found: ${input.id}`)
  if (before.status !== 'draft') throw new Error(`not_draft: sales_order is ${before.status}`)
  const referenced = db
    .prepare(
      "SELECT 1 FROM sales_invoices WHERE sales_order_id = ? AND deleted_at IS NULL AND status <> 'void' LIMIT 1"
    )
    .get(input.id)
  if (referenced) throw new Error('not_draft: sales_order already invoiced')
  const lines = getSalesOrderLines(input.id)
  const now = nowUtc()
  db.transaction(() => {
    guardedUpdate(
      `UPDATE sales_orders SET deleted_at = ?, updated_at = ?
       WHERE id = ? AND deleted_at IS NULL AND status = 'draft'`,
      [now, now, input.id],
      'sales_order',
      input.id
    )
  })()
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'sales_order',
    entityId: input.id,
    action: 'delete',
    before: { ...toOrderShape(before), lines },
  })
}

// ── Invoices ───────────────────────────────────────────────────────────────

export interface CreateInvoiceLineInput {
  itemId: string
  qty: string
  unitPrice: string
  taxRate?: string | undefined
  /** Tax code id (design D5; when set, the code's rate wins). */
  taxCodeId?: string | undefined
}

/** Validate + consume a confirmed SO for an invoice (→ invoiced). */
function consumeSalesOrder(
  soId: string,
  customerId: string,
  currencyCode: string,
  now: number
): void {
  const so = readOrderRow(soId)
  if (!so) throw new Error(`sales_order_not_found: ${soId}`)
  if (so.customer_id !== customerId) {
    throw new Error('sales_order_customer_mismatch: invoice customer differs from the order')
  }
  if (so.currency_code !== currencyCode) {
    throw new Error('sales_order_currency_mismatch: invoice currency differs from the order')
  }
  if (so.status !== 'confirmed') throw new InvalidStatusTransitionError(so.status, 'invoiced')
  guardedUpdate(
    "UPDATE sales_orders SET status = 'invoiced', updated_at = ? WHERE id = ? AND status = 'confirmed'",
    [now, soId],
    'sales_order',
    soId
  )
}

/**
 * Release an SO an invoice no longer references: invoiced → confirmed,
 * unless another live (non-deleted, non-void) invoice still points at it.
 */
function releaseSalesOrder(soId: string, exceptInvoiceId: string, now: number): void {
  const other = getDb()
    .prepare(
      "SELECT 1 FROM sales_invoices WHERE sales_order_id = ? AND id <> ? AND deleted_at IS NULL AND status <> 'void' LIMIT 1"
    )
    .get(soId, exceptInvoiceId)
  if (other) return
  getDb()
    .prepare(
      "UPDATE sales_orders SET status = 'confirmed', updated_at = ? WHERE id = ? AND status = 'invoiced'"
    )
    .run(now, soId)
}

/** Quote counterpart of `releaseSalesOrder` (invoiced → accepted). */
function releaseQuote(quoteId: string, exceptInvoiceId: string, now: number): void {
  const other = getDb()
    .prepare(
      "SELECT 1 FROM sales_invoices WHERE sales_quote_id = ? AND id <> ? AND deleted_at IS NULL AND status <> 'void' LIMIT 1"
    )
    .get(quoteId, exceptInvoiceId)
  if (other) return
  getDb()
    .prepare(
      "UPDATE sales_quotes SET status = 'accepted', updated_at = ? WHERE id = ? AND status = 'invoiced'"
    )
    .run(now, quoteId)
}

function insertInvoiceLines(
  invoiceId: string,
  currencyCode: string,
  fxRateLockedAt: number | null,
  lines: CreateInvoiceLineInput[],
  totals: ReturnType<typeof computeDocumentTotals>,
  resolved: ResolvedTaxLine[]
): void {
  const stmt = getDb().prepare(
    `INSERT INTO sales_invoice_lines
       (id, sales_invoice_id, item_id, qty, unit_price, line_total, tax_rate, tax_code_id, currency_code, fx_rate_locked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  lines.forEach((line, i) => {
    const c = totals.lines[i] as (typeof totals.lines)[number]
    stmt.run(
      nanoid(),
      invoiceId,
      line.itemId,
      money(c.qty),
      money(c.unitPrice),
      money(c.total),
      c.taxRate.toString(),
      resolved[i]?.taxCodeId ?? null,
      currencyCode,
      fxRateLockedAt
    )
  })
}

/**
 * Create a DRAFT invoice. Inside one transaction: validates the customer
 * (not soft-deleted) and items (active, not deleted), validates and
 * consumes the source SO (must be `confirmed`, same customer + currency
 * → `invoiced`) / quote (must be `accepted`, same customer → `invoiced`),
 * locks the FX rate, computes totals, allocates the document number and
 * inserts header + lines. `issuedAtUtc` (document date) defaults to now;
 * `dueAtUtc` defaults to issued + the customer's payment terms.
 */
export function createInvoice(input: {
  customerId: string
  currencyCode: string
  salesOrderId?: string
  salesQuoteId?: string
  fxRateLocked?: string
  fxRateLockedAt?: number
  lines: CreateInvoiceLineInput[]
  issuedAtUtc?: number
  dueAtUtc?: number
  pricesIncludeTax?: boolean
  createdByUserId: string | null
}): Invoice {
  const db = getDb()
  const id = nanoid()
  const now = nowUtc()
  const actor = actorOr(input.createdByUserId)
  const issuedAt = input.issuedAtUtc ?? now
  if (input.lines.length === 0) throw new Error('invoice_has_no_lines')

  db.transaction(() => {
    requireActiveCustomer(input.customerId)
    for (const line of input.lines) requireSellableItem(line.itemId)
    const dueAtUtc = input.dueAtUtc ?? defaultDueAt(input.customerId, issuedAt)

    if (input.salesOrderId) {
      assertNoDeliveries(input.salesOrderId)
      consumeSalesOrder(input.salesOrderId, input.customerId, input.currencyCode, now)
    }
    if (input.salesQuoteId) {
      const q = readQuoteRow(input.salesQuoteId)
      if (!q) throw new Error(`quote_not_found: ${input.salesQuoteId}`)
      if (q.customer_id !== input.customerId) {
        throw new Error('quote_customer_mismatch: invoice customer differs from the quote')
      }
      if (q.status !== 'accepted') throw new InvalidStatusTransitionError(q.status, 'invoiced')
      guardedUpdate(
        "UPDATE sales_quotes SET status = 'invoiced', updated_at = ? WHERE id = ? AND status = 'accepted'",
        [now, input.salesQuoteId],
        'sales_quote',
        input.salesQuoteId
      )
    }

    const fxRateLocked = resolveLockedRate(input.currencyCode, input.fxRateLocked, now)
    const fxRateLockedAt =
      input.fxRateLockedAt ?? (input.currencyCode === baseCurrency(db) ? null : now)
    const taxResolved = resolveDocumentTaxCodes(db, input.lines, 'sales')
    const totals = computeDocumentTotals(
      input.currencyCode,
      input.lines.map((l, i) => ({
        qty: l.qty,
        unitPrice: l.unitPrice,
        ...(taxResolved[i]?.taxKey !== undefined ? { taxKey: taxResolved[i]?.taxKey } : {}),
        taxRate: taxResolved[i]?.taxRate ?? l.taxRate,
      })),
      {
        pricesIncludeTax: input.pricesIncludeTax ?? false,
        rounding: taxRounding(db),
        baseCurrency: baseCurrency(db),
      }
    )
    const documentNumber = allocateSequence('sales_invoice')

    db.prepare(
      `INSERT INTO sales_invoices
         (id, document_number, customer_id, sales_order_id, sales_quote_id, currency_code, fx_rate_locked_at, fx_rate_locked, subtotal, tax_amount, prices_include_tax, total, status, issued_at_utc, posted_at_utc, due_at_utc, deleted_at, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, NULL, ?, NULL, ?, ?, ?)`
    ).run(
      id,
      documentNumber,
      input.customerId,
      input.salesOrderId ?? null,
      input.salesQuoteId ?? null,
      input.currencyCode,
      fxRateLockedAt,
      fxRateLocked,
      money(totals.subtotal),
      money(totals.taxAmount),
      input.pricesIncludeTax ? 1 : 0,
      money(totals.total),
      issuedAt,
      dueAtUtc,
      actor,
      now,
      now
    )
    insertInvoiceLines(id, input.currencyCode, fxRateLockedAt, input.lines, totals, taxResolved)
    // The customer's salesperson earns the commission (changeable).
    db.prepare(
      'UPDATE sales_invoices SET salesperson_id = (SELECT salesperson_id FROM customers WHERE id = ?) WHERE id = ?'
    ).run(input.customerId, id)
  })()

  const shape = toInvoiceShape(readInvoiceRow(id) as InvoiceRow)
  audit({
    actorUserId: actor,
    entity: 'sales_invoice',
    entityId: id,
    action: 'create',
    after: { ...shape, lines: getInvoiceLines(id) },
  })
  return shape
}

/**
 * Edit a DRAFT invoice. Any omitted field keeps its value.
 *   - `customerId` / `currencyCode`: re-validated; a currency change
 *     re-locks the FX rate (explicit `fxRateLocked` or the newest rate).
 *   - `salesOrderId`: a different SO (or null) releases the old SO back to
 *     `confirmed` and consumes the new one (must be confirmed, same
 *     customer + currency).
 *   - `lines`: replace the stored lines; totals recomputed in main.
 *   - `issuedAtUtc` / `dueAtUtc`: when the due date is omitted but the
 *     document date or customer changes, it is re-derived from the terms.
 */
export function updateInvoice(input: {
  invoiceId: string
  customerId?: string | undefined
  currencyCode?: string | undefined
  salesOrderId?: string | null | undefined
  fxRateLocked?: string | undefined
  lines?: CreateInvoiceLineInput[] | undefined
  issuedAtUtc?: number | undefined
  dueAtUtc?: number | undefined
  pricesIncludeTax?: boolean | undefined
}): Invoice {
  const db = getDb()
  const before = readInvoiceRow(input.invoiceId)
  if (!before || before.deleted_at !== null) {
    throw new Error(`invoice_not_found: ${input.invoiceId}`)
  }
  if (before.status !== 'draft') throw new Error(`not_draft: invoice is ${before.status}`)
  if (input.lines !== undefined && input.lines.length === 0) throw new Error('invoice_has_no_lines')
  const beforeLines = getInvoiceLines(input.invoiceId)
  const now = nowUtc()
  const customerId = input.customerId ?? before.customer_id
  const currencyCode = input.currencyCode ?? before.currency_code
  const salesOrderId = input.salesOrderId === undefined ? before.sales_order_id : input.salesOrderId
  const issuedAt = input.issuedAtUtc ?? before.issued_at_utc ?? before.created_at

  db.transaction(() => {
    if (customerId !== before.customer_id) requireActiveCustomer(customerId)
    if (before.sales_quote_id && customerId !== before.customer_id) {
      throw new Error('quote_customer_mismatch: invoice customer differs from the quote')
    }
    if (salesOrderId !== before.sales_order_id) {
      if (before.sales_order_id) releaseSalesOrder(before.sales_order_id, input.invoiceId, now)
      if (salesOrderId) consumeSalesOrder(salesOrderId, customerId, currencyCode, now)
    } else if (
      salesOrderId &&
      (customerId !== before.customer_id || currencyCode !== before.currency_code)
    ) {
      const so = readOrderRow(salesOrderId)
      if (so && so.customer_id !== customerId) {
        throw new Error('sales_order_customer_mismatch: invoice customer differs from the order')
      }
      if (so && so.currency_code !== currencyCode) {
        throw new Error('sales_order_currency_mismatch: invoice currency differs from the order')
      }
    }

    const relock = currencyCode !== before.currency_code || input.fxRateLocked !== undefined
    const fxRateLocked = relock
      ? resolveLockedRate(currencyCode, input.fxRateLocked, now)
      : before.fx_rate_locked
    const fxRateLockedAt = relock
      ? currencyCode === baseCurrency(db)
        ? null
        : now
      : before.fx_rate_locked_at

    const lines: CreateInvoiceLineInput[] =
      input.lines ??
      beforeLines.map((l) => ({
        itemId: l.itemId,
        qty: l.qty,
        unitPrice: l.unitPrice,
        taxRate: l.taxRate,
        ...(l.taxCodeId !== undefined ? { taxCodeId: l.taxCodeId } : {}),
      }))
    if (input.lines) for (const l of input.lines) requireSellableItem(l.itemId)
    const taxResolved = resolveDocumentTaxCodes(db, lines, 'sales')
    const pricesIncludeTax = (input.pricesIncludeTax ?? before.prices_include_tax === 1) === true
    const totals = computeDocumentTotals(
      currencyCode,
      lines.map((l, i) => ({
        qty: l.qty,
        unitPrice: l.unitPrice,
        ...(taxResolved[i]?.taxKey !== undefined ? { taxKey: taxResolved[i]?.taxKey } : {}),
        taxRate: taxResolved[i]?.taxRate ?? l.taxRate,
      })),
      {
        pricesIncludeTax,
        rounding: taxRounding(db),
        baseCurrency: baseCurrency(db),
      }
    )

    const dueAt =
      input.dueAtUtc ??
      (input.issuedAtUtc !== undefined || customerId !== before.customer_id
        ? defaultDueAt(customerId, issuedAt)
        : before.due_at_utc)

    guardedUpdate(
      `UPDATE sales_invoices SET customer_id = ?, currency_code = ?, sales_order_id = ?, fx_rate_locked = ?, fx_rate_locked_at = ?,
         subtotal = ?, tax_amount = ?, prices_include_tax = ?, total = ?, issued_at_utc = ?, due_at_utc = ?, updated_at = ?
       WHERE id = ? AND status = 'draft' AND deleted_at IS NULL`,
      [
        customerId,
        currencyCode,
        salesOrderId,
        fxRateLocked,
        fxRateLockedAt,
        money(totals.subtotal),
        money(totals.taxAmount),
        pricesIncludeTax ? 1 : 0,
        money(totals.total),
        issuedAt,
        dueAt,
        now,
        input.invoiceId,
      ],
      'sales_invoice',
      input.invoiceId
    )
    db.prepare('DELETE FROM sales_invoice_lines WHERE sales_invoice_id = ?').run(input.invoiceId)
    clearDocumentLots(db, 'sales_invoice', input.invoiceId)
    insertInvoiceLines(input.invoiceId, currencyCode, fxRateLockedAt, lines, totals, taxResolved)
  })()

  const afterShape = toInvoiceShape(readInvoiceRow(input.invoiceId) as InvoiceRow)
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'sales_invoice',
    entityId: input.invoiceId,
    action: 'update',
    before: { ...toInvoiceShape(before), lines: beforeLines },
    after: { ...afterShape, lines: getInvoiceLines(input.invoiceId) },
  })
  return afterShape
}

/**
 * Soft-delete a DRAFT invoice (restorable from the trash as a standalone
 * draft). A linked SO goes back to `confirmed` (and a linked quote back to
 * `accepted`) when no other live invoice references it; the links are
 * cleared so a later restore cannot double-consume the order.
 */
export function deleteInvoice(invoiceId: string): void {
  const db = getDb()
  const before = readInvoiceRow(invoiceId)
  if (!before || before.deleted_at !== null) throw new Error(`invoice_not_found: ${invoiceId}`)
  if (before.status !== 'draft') throw new Error(`not_draft: invoice is ${before.status}`)
  const lines = getInvoiceLines(invoiceId)
  const now = nowUtc()
  db.transaction(() => {
    guardedUpdate(
      `UPDATE sales_invoices SET deleted_at = ?, sales_order_id = NULL, sales_quote_id = NULL, updated_at = ?
       WHERE id = ? AND status = 'draft' AND deleted_at IS NULL`,
      [now, now, invoiceId],
      'sales_invoice',
      invoiceId
    )
    clearDocumentLots(db, 'sales_invoice', invoiceId)
    if (before.sales_order_id) releaseSalesOrder(before.sales_order_id, invoiceId, now)
    if (before.sales_quote_id) releaseQuote(before.sales_quote_id, invoiceId, now)
    releaseDelivery(invoiceId, now)
    db.prepare('UPDATE sales_invoices SET delivery_order_id = NULL WHERE id = ?').run(invoiceId)
  })()
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'sales_invoice',
    entityId: invoiceId,
    action: 'delete',
    before: { ...toInvoiceShape(before), lines },
  })
}

export function readInvoiceRow(id: string): InvoiceRow | undefined {
  return getDb().prepare(`SELECT ${INVOICE_SELECT} FROM ${INVOICE_FROM} WHERE d.id = ?`).get(id) as
    | InvoiceRow
    | undefined
}

export function getInvoice(id: string): Invoice | null {
  const row = readInvoiceRow(id)
  if (!row || row.deleted_at !== null) return null
  return toInvoiceShape(row)
}

/** List invoices (newest first) with optional filters; soft-deleted rows excluded. */
export function listInvoices(options: SalesListOptions): Invoice[] {
  const f = buildDocFilter(toDocFilter(options), {
    partyColumn: 'customer_id',
    hasDue: true,
    now: nowUtc(),
  })
  const where = ['d.deleted_at IS NULL', ...f.where].join(' AND ')
  const rows = getDb()
    .prepare(
      `SELECT ${INVOICE_SELECT} FROM ${INVOICE_FROM} WHERE ${where} ORDER BY d.created_at DESC LIMIT ? OFFSET ?`
    )
    .all(...f.params, options.limit ?? UNLIMITED_ROWS, options.offset ?? 0) as InvoiceRow[]
  return rows.map(toInvoiceShape)
}

/**
 * Posted invoices of a customer that still have an open balance
 * (balanceDue > 0), oldest due date first — for receipt allocation.
 */
export function listOpenInvoices(customerId: string): Invoice[] {
  const rows = getDb()
    .prepare(
      `SELECT ${INVOICE_SELECT} FROM ${INVOICE_FROM}
       WHERE d.customer_id = ? AND d.deleted_at IS NULL AND d.status = 'posted'
       ORDER BY coalesce(d.due_at_utc, d.created_at) ASC, d.created_at ASC`
    )
    .all(customerId) as InvoiceRow[]
  return rows.map(toInvoiceShape).filter((i) => toDecimal(i.balanceDue).gt(0))
}

export function getInvoiceLines(invoiceId: string): InvoiceLine[] {
  const rows = getDb()
    .prepare(
      `SELECT ${LINE_COLUMNS} FROM sales_invoice_lines WHERE sales_invoice_id = ? ORDER BY rowid ASC`
    )
    .all(invoiceId) as InvoiceLineRow[]
  return rows.map(toLineShape)
}

/**
 * Post an invoice: inside ONE transaction, re-check draft status, check
 * the period, issue stock for every line (ref_type 'sales_invoice'),
 * post the GL entry (COGS at the actual moving-average issue cost) and
 * flip the status with a `WHERE status = 'draft'` guard. Any failure
 * (e.g. `InsufficientStockError`) rolls back EVERYTHING.
 */
export function postInvoice(input: { invoiceId: string; postedByUserId: string | null }): Invoice {
  const db = getDb()
  const actor = actorOr(input.postedByUserId)
  const before = readInvoiceRow(input.invoiceId)
  if (!before || before.deleted_at !== null) {
    throw new Error(`invoice_not_found: ${input.invoiceId}`)
  }
  if (before.status !== 'draft') throw new InvalidStatusTransitionError(before.status, 'posted')

  const lines = db
    .prepare(`SELECT ${LINE_COLUMNS} FROM sales_invoice_lines WHERE sales_invoice_id = ?`)
    .all(input.invoiceId) as InvoiceLineRow[]
  if (lines.length === 0) throw new Error('invoice_has_no_lines')

  const warehouse = { id: defaultWarehouseId() }
  const now = nowUtc()
  // GL entry and stock issue carry the invoice date, so the period lock
  // and every dated report see the invoice in the month it was issued.
  const docTs = before.issued_at_utc ?? now
  const delivery = deliveryOf(input.invoiceId)
  // Design D5: when any line used a tax code, the tax credit is split
  // per output account (code → its account, others → 2200), one journal
  // line per distinct account ordered by account code. Documents with
  // no codes keep today's single 2200 line (taxSplits omitted).
  const taxSplits = salesTaxSplits(before, lines)
  const lotAllocations = new Map<string, NonNullable<ReturnType<typeof resolveOutboundLots>>>()
  if (!delivery) {
    for (const line of lines) {
      const allocation = resolveOutboundLots({
        itemId: line.item_id,
        warehouseId: warehouse.id,
        qty: line.qty,
        lots: documentLineLots(db, 'sales_invoice', input.invoiceId, line.id),
      })
      if (allocation !== null) lotAllocations.set(line.id, allocation)
    }
  }

  db.transaction(() => {
    assertPeriodOpen(docTs)
    let cogs = new Decimal(0)
    // A surat jalan's invoice: the goods already left; the cost moves
    // from 1310 to HPP. Its stock lines must be exactly what was shipped.
    if (delivery) cogs = deliveredCost(delivery, lines)
    for (const line of delivery ? [] : lines) {
      // A service line has no stock to issue and no cost of goods.
      if (isServiceItem(line.item_id)) continue
      const allocation = lotAllocations.get(line.id)
      const movement = issueStock({
        itemId: line.item_id,
        warehouseId: warehouse.id,
        qty: line.qty,
        refType: 'sales_invoice',
        refId: input.invoiceId,
        createdByUserId: actor,
        tsUtc: docTs,
        ...(allocation !== undefined ? { lotAllocation: allocation } : {}),
      })
      cogs = cogs.plus(toDecimal(movement.qtyOut).mul(toDecimal(movement.unitCost)))
    }
    guardedUpdate(
      "UPDATE sales_invoices SET status = 'posted', posted_at_utc = ?, updated_at = ? WHERE id = ? AND status = 'draft'",
      [now, now, input.invoiceId],
      'sales_invoice',
      input.invoiceId
    )
    postSalesInvoiceJournal(input.invoiceId, {
      subtotal: before.subtotal,
      taxAmount: before.tax_amount,
      total: before.total,
      currencyCode: before.currency_code,
      fxRateLocked: before.fx_rate_locked,
      cogsBase: money(cogs),
      ...(delivery ? { cogsCreditCode: SYSTEM_ACCOUNT_CODES.deliveredNotInvoiced } : {}),
      ...(taxSplits !== undefined ? { taxSplits } : {}),
      tsUtc: docTs,
      memo: `Sales invoice ${before.document_number ?? input.invoiceId}`,
      postedByUserId: actor,
    })
  })()

  const afterShape = toInvoiceShape(readInvoiceRow(input.invoiceId) as InvoiceRow)
  audit({
    actorUserId: actor,
    entity: 'sales_invoice',
    entityId: input.invoiceId,
    action: 'update',
    before: toInvoiceShape(before),
    after: afterShape,
  })
  return afterShape
}

/**
 * Void a posted invoice. Rejected while ANY live payment or posted credit
 * note exists (void those first). Inside one transaction: restock each
 * item at its ORIGINAL issue cost (looked up from the invoice's stock
 * movements — works even if the item was later soft-deleted), post the
 * exact reversing GL entry, and flip to 'void'.
 */
export function voidInvoice(input: { invoiceId: string; voidedByUserId: string | null }): Invoice {
  const db = getDb()
  const actor = actorOr(input.voidedByUserId)
  const before = readInvoiceRow(input.invoiceId)
  if (!before || before.deleted_at !== null) {
    throw new Error(`invoice_not_found: ${input.invoiceId}`)
  }
  if (before.status === 'paid') throw new Error('cannot void a paid invoice')
  if (before.status === 'void') return toInvoiceShape(before)
  if (before.status !== 'posted') throw new InvalidStatusTransitionError(before.status, 'void')
  const settlement = invoiceSettlement(before)
  if (settlement.paid.gt(0)) {
    throw new Error('invoice_has_payments: void the payments before voiding the invoice')
  }
  if (settlement.credited.gt(0)) {
    throw new Error('invoice_has_credit_notes: void the credit notes before voiding the invoice')
  }

  const now = nowUtc()
  // Reverse on the original entry's date: the void cancels the invoice in
  // its own period, and a closed period refuses it.
  const reverseTs =
    systemEntryTsUtc('sales_invoice', input.invoiceId) ?? before.issued_at_utc ?? now

  // A surat jalan's goods stay delivered: the reversal moves the cost back
  // to 1310 and the surat jalan can be invoiced again.
  const fromDelivery = deliveryOf(input.invoiceId) !== null

  db.transaction(() => {
    assertPeriodOpen(reverseTs)
    if (fromDelivery) releaseDelivery(input.invoiceId, now)
    // Restock into the warehouse each item was issued from, restoring the
    // lots of every original movement.
    const voidMovements = fromDelivery
      ? []
      : (db
          .prepare(
            `SELECT id, item_id, warehouse_id, qty_out, unit_cost FROM stock_movements
             WHERE ref_type = 'sales_invoice' AND ref_id = ? ORDER BY rowid ASC`
          )
          .all(input.invoiceId) as Array<{
          id: string
          item_id: string
          warehouse_id: string
          qty_out: string
          unit_cost: string
        }>)
    for (const m of voidMovements) {
      const reversing = receiveStock({
        itemId: m.item_id,
        warehouseId: m.warehouse_id,
        qty: m.qty_out,
        unitCost: m.unit_cost,
        refType: 'sales_invoice_void',
        refId: input.invoiceId,
        createdByUserId: actor,
        allowDeletedItem: true,
        tsUtc: reverseTs,
      })
      reverseMovementLots(db, m.id, reversing.id)
    }
    reverseSystemEntries({
      refType: 'sales_invoice',
      refId: input.invoiceId,
      tsUtc: reverseTs,
      memo: `Void sales invoice ${before.document_number ?? input.invoiceId}`,
      postedByUserId: actor,
    })
    guardedUpdate(
      "UPDATE sales_invoices SET status = 'void', voided_at_utc = ?, updated_at = ? WHERE id = ? AND status = 'posted'",
      [now, now, input.invoiceId],
      'sales_invoice',
      input.invoiceId
    )
  })()

  const afterShape = toInvoiceShape(readInvoiceRow(input.invoiceId) as InvoiceRow)
  audit({
    actorUserId: actor,
    entity: 'sales_invoice',
    entityId: input.invoiceId,
    action: 'update',
    before: toInvoiceShape(before),
    after: afterShape,
  })
  return afterShape
}

/**
 * Σ qty and Σ value issued per item by an invoice's posting (from its
 * stock movements) — the ORIGINAL issue cost used by voids and returns.
 */
export function issuedCostByItem(
  invoiceId: string
): Map<string, { qty: Decimal; value: Decimal; warehouseId: string }> {
  // An invoice of a surat jalan issued nothing itself: its goods left on
  // the delivery, at the delivery's cost.
  const movements = getDb()
    .prepare(
      `SELECT item_id, warehouse_id, qty_out, unit_cost FROM stock_movements
       WHERE (ref_type = 'sales_invoice' AND ref_id = ?)
          OR (ref_type = 'delivery_order'
              AND ref_id = (SELECT delivery_order_id FROM sales_invoices WHERE id = ?))
       ORDER BY rowid ASC`
    )
    .all(invoiceId, invoiceId) as Array<{
    item_id: string
    warehouse_id: string
    qty_out: string
    unit_cost: string
  }>
  const perItem = new Map<string, { qty: Decimal; value: Decimal; warehouseId: string }>()
  for (const m of movements) {
    const agg = perItem.get(m.item_id) ?? {
      qty: new Decimal(0),
      value: new Decimal(0),
      warehouseId: m.warehouse_id,
    }
    agg.qty = agg.qty.plus(toDecimal(m.qty_out))
    agg.value = agg.value.plus(toDecimal(m.qty_out).mul(toDecimal(m.unit_cost)))
    perItem.set(m.item_id, agg)
  }
  return perItem
}

// ── Surat jalan (delivery order) links ────────────────────────────────────

/** The surat jalan an invoice bills, if any. */
function deliveryOf(invoiceId: string): string | null {
  const row = getDb()
    .prepare('SELECT delivery_order_id AS id FROM sales_invoices WHERE id = ?')
    .get(invoiceId) as { id: string | null } | undefined
  return row?.id ?? null
}

/**
 * Cost of a shipped surat jalan, after checking the invoice's stock lines
 * are exactly what it shipped (prices may differ; items and quantities
 * may not — the stock already left).
 */
function deliveredCost(deliveryOrderId: string, lines: InvoiceLineRow[]): Decimal {
  const shipped = getDb()
    .prepare('SELECT item_id, qty, unit_cost FROM delivery_order_lines WHERE delivery_order_id = ?')
    .all(deliveryOrderId) as Array<{ item_id: string; qty: string; unit_cost: string }>
  const want = new Map<string, Decimal>()
  let cost = new Decimal(0)
  for (const s of shipped) {
    want.set(s.item_id, (want.get(s.item_id) ?? new Decimal(0)).plus(toDecimal(s.qty)))
    cost = cost.plus(toDecimal(s.qty).mul(toDecimal(s.unit_cost)))
  }
  const got = new Map<string, Decimal>()
  for (const l of lines) {
    if (isServiceItem(l.item_id)) continue
    got.set(l.item_id, (got.get(l.item_id) ?? new Decimal(0)).plus(toDecimal(l.qty)))
  }
  const same =
    want.size === got.size && [...want].every(([item, qty]) => got.get(item)?.equals(qty) === true)
  if (!same) {
    throw new Error(
      'invoice_lines_differ_from_delivery: items and quantities must match the surat jalan'
    )
  }
  return cost
}

/** A deleted / voided invoice frees its surat jalan to be invoiced again. */
function releaseDelivery(invoiceId: string, now: number): void {
  getDb()
    .prepare(
      `UPDATE delivery_orders SET status = 'shipped', invoice_id = NULL, updated_at = ?
       WHERE invoice_id = ? AND status = 'invoiced'`
    )
    .run(now, invoiceId)
}

/** An order with shipped surat jalan is invoiced through them, not directly. */
function assertNoDeliveries(salesOrderId: string): void {
  const row = getDb()
    .prepare(
      `SELECT 1 FROM delivery_orders
       WHERE sales_order_id = ? AND status IN ('shipped','invoiced') AND deleted_at IS NULL LIMIT 1`
    )
    .get(salesOrderId)
  if (row) {
    throw new Error('sales_order_has_deliveries: invoice the order through its surat jalan')
  }
}

// ── Open balance: payments + credit notes (the ONE place) ─────────────────

/** Live (non-voided) payment rows for an invoice, optionally as of a time. */
function livePayments(invoiceId: string, asOf?: number): PaymentRow[] {
  const db = getDb()
  if (asOf === undefined) {
    return db
      .prepare(
        `SELECT ${PAYMENT_COLUMNS} FROM payments_received WHERE applied_to_invoice_id = ? AND voided_at_utc IS NULL`
      )
      .all(invoiceId) as PaymentRow[]
  }
  return db
    .prepare(
      `SELECT ${PAYMENT_COLUMNS} FROM payments_received
       WHERE applied_to_invoice_id = ? AND paid_at_utc <= ? AND (voided_at_utc IS NULL OR voided_at_utc > ?)`
    )
    .all(invoiceId, asOf, asOf) as PaymentRow[]
}

/** Posted credit notes applied to an invoice (optionally as of a time). */
function liveCredits(
  invoiceId: string,
  asOf?: number
): Array<{ total: string; total_base: string | null; fx_rate_locked: string }> {
  const db = getDb()
  if (asOf === undefined) {
    return db
      .prepare(
        `SELECT total, total_base, fx_rate_locked FROM sales_credit_notes
         WHERE invoice_id = ? AND status = 'posted' AND deleted_at IS NULL`
      )
      .all(invoiceId) as Array<{ total: string; total_base: string | null; fx_rate_locked: string }>
  }
  return db
    .prepare(
      `SELECT total, total_base, fx_rate_locked FROM sales_credit_notes
       WHERE invoice_id = ? AND deleted_at IS NULL AND status IN ('posted', 'void')
         AND posted_at_utc IS NOT NULL AND posted_at_utc <= ?
         AND (voided_at_utc IS NULL OR voided_at_utc > ?)`
    )
    .all(invoiceId, asOf, asOf) as Array<{
    total: string
    total_base: string | null
    fx_rate_locked: string
  }>
}

function paymentBase(row: PaymentRow, rate: string): Decimal {
  return row.amount_base !== null ? toDecimal(row.amount_base) : toBase(row.amount, rate)
}

/** How much of an invoice is settled (document currency + base). */
export interface InvoiceSettlement {
  paid: Decimal
  credited: Decimal
  paidBase: Decimal
  creditedBase: Decimal
}

/**
 * THE invoice settlement computation: Σ live payments + Σ posted credit
 * notes applied to the invoice, in document currency and in base (each
 * payment's / credit note's booked base amount). `asOf` restricts to
 * events effective at that moment (aging).
 */
export function invoiceSettlement(
  row: { id: string; fx_rate_locked: string },
  asOf?: number
): InvoiceSettlement {
  let paid = new Decimal(0)
  let paidBase = new Decimal(0)
  for (const p of livePayments(row.id, asOf)) {
    paid = paid.plus(toDecimal(p.amount))
    paidBase = paidBase.plus(paymentBase(p, row.fx_rate_locked))
  }
  let credited = new Decimal(0)
  let creditedBase = new Decimal(0)
  for (const c of liveCredits(row.id, asOf)) {
    credited = credited.plus(toDecimal(c.total))
    creditedBase = creditedBase.plus(
      c.total_base !== null ? toDecimal(c.total_base) : toBase(c.total, c.fx_rate_locked)
    )
  }
  return { paid, credited, paidBase, creditedBase }
}

/**
 * Re-sync posted ↔ paid after a settlement change (credit note posted /
 * voided, payment voided): fully settled ⇒ 'paid', otherwise 'posted'.
 * Call inside the caller's transaction.
 */
export function syncInvoicePaidStatus(invoiceId: string, now: number): void {
  const row = readInvoiceRow(invoiceId)
  if (!row || (row.status !== 'posted' && row.status !== 'paid')) return
  const s = invoiceSettlement(row)
  const settled = s.paid.plus(s.credited).gte(toDecimal(row.total))
  if (settled && row.status === 'posted') {
    guardedUpdate(
      "UPDATE sales_invoices SET status = 'paid', updated_at = ? WHERE id = ? AND status = 'posted'",
      [now, invoiceId],
      'sales_invoice',
      invoiceId
    )
  } else if (!settled && row.status === 'paid') {
    guardedUpdate(
      "UPDATE sales_invoices SET status = 'posted', updated_at = ? WHERE id = ? AND status = 'paid'",
      [now, invoiceId],
      'sales_invoice',
      invoiceId
    )
  }
}

// ── Payments ───────────────────────────────────────────────────────────────

interface PaymentOptions {
  amount: Decimal
  paidAt: number
  method: string | null
  reference: string | null
  cashAccountCode: string | null
  actor: string | null
  /** Debit this account instead of a cash account (tax withheld by the customer). */
  debitAccountId?: string | undefined
}

/**
 * Apply one payment to an invoice INSIDE the caller's transaction:
 * overpayment check against the open balance (payments + credit notes),
 * insert, GL Dr Kas/Bank / Cr AR dated `paidAt` (the final payment clears
 * the exact remaining AR base), and the paid flip.
 */
function applyPaymentInTx(invoice: InvoiceRow, o: PaymentOptions): string {
  const db = getDb()
  assertPeriodOpen(o.paidAt)
  const cashAccountId = o.debitAccountId ?? resolveCashAccountId(o.cashAccountCode, o.method)
  const s = invoiceSettlement(invoice)
  const total = toDecimal(invoice.total)
  const openBalance = total.minus(s.paid).minus(s.credited)
  if (o.amount.gt(openBalance)) {
    throw new OverpaymentError(money(o.amount), money(Decimal.max(openBalance, 0)))
  }
  const isFinal = o.amount.equals(openBalance)
  let amountBase = isFinal
    ? toBase(total, invoice.fx_rate_locked).minus(s.paidBase).minus(s.creditedBase)
    : toBase(o.amount, invoice.fx_rate_locked)
  if (amountBase.lte(0)) amountBase = toBase(o.amount, invoice.fx_rate_locked)

  const id = nanoid()
  db.prepare(
    `INSERT INTO payments_received
       (id, customer_id, currency_code, amount, amount_base, applied_to_invoice_id, paid_at_utc, method, reference, cash_account_code, created_by_user_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    invoice.customer_id,
    invoice.currency_code,
    money(o.amount),
    money(amountBase),
    invoice.id,
    o.paidAt,
    o.method,
    o.reference,
    o.cashAccountCode,
    o.actor,
    nowUtc()
  )

  postBaseJournal({
    refType: 'payment_received',
    refId: id,
    tsUtc: o.paidAt,
    memo: `Payment for invoice ${invoice.document_number ?? invoice.id}`,
    postedByUserId: o.actor,
    currencyCode: invoice.currency_code,
    fxRateLocked: invoice.fx_rate_locked,
    lines: [
      { accountId: cashAccountId, side: 'debit', base: amountBase, original: o.amount },
      {
        accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.ar),
        side: 'credit',
        base: amountBase,
        original: o.amount,
      },
    ],
  })

  if (isFinal && invoice.status === 'posted') {
    guardedUpdate(
      "UPDATE sales_invoices SET status = 'paid', updated_at = ? WHERE id = ? AND status = 'posted'",
      [nowUtc(), invoice.id],
      'sales_invoice',
      invoice.id
    )
  }
  return id
}

function requirePayableInvoice(invoiceId: string, customerId: string): InvoiceRow {
  const invoice = readInvoiceRow(invoiceId)
  if (!invoice || invoice.deleted_at !== null) {
    throw new Error(`invoice_not_found: ${invoiceId}`)
  }
  if (invoice.status !== 'posted' && invoice.status !== 'paid') {
    throw new Error(`invoice_not_posted: cannot pay a ${invoice.status} invoice`)
  }
  if (customerId !== invoice.customer_id) {
    throw new Error('payment_customer_mismatch: payment customer differs from the invoice customer')
  }
  return invoice
}

function readPayment(id: string): PaymentReceived {
  return toPaymentShape(
    getDb()
      .prepare(`SELECT ${PAYMENT_COLUMNS} FROM payments_received WHERE id = ?`)
      .get(id) as PaymentRow
  )
}

/**
 * Record a payment against an invoice. The payment must be in the
 * invoice's currency and from the invoice's customer. Rejects
 * overpayment (> open balance). `paidAtUtc` (payment date, default now)
 * dates the GL entry and is period-locked; `cashAccountCode` ('1100' Kas /
 * '1110' Bank) picks the debit account (default: derived from `method`).
 */
export function recordPayment(input: {
  customerId: string
  invoiceId: string
  amount: string
  currencyCode: string
  method?: string
  reference?: string
  paidAtUtc?: number
  cashAccountCode?: string
  paidByUserId: string | null
}): PaymentReceived {
  const db = getDb()
  const actor = actorOr(input.paidByUserId)
  const invoice = requirePayableInvoice(input.invoiceId, input.customerId)
  if (input.currencyCode !== invoice.currency_code) {
    throw new Error(
      `payment_currency_mismatch: payment ${input.currencyCode} differs from invoice ${invoice.currency_code}`
    )
  }
  const amount = parsePositiveAmount(input.amount)

  let id = ''
  db.transaction(() => {
    const fresh = readInvoiceRow(input.invoiceId) as InvoiceRow
    id = applyPaymentInTx(fresh, {
      amount,
      paidAt: input.paidAtUtc ?? nowUtc(),
      method: input.method ?? null,
      reference: input.reference ?? null,
      cashAccountCode: input.cashAccountCode ?? null,
      actor,
    })
  })()

  const shape = readPayment(id)
  audit({
    actorUserId: actor,
    entity: 'payment_received',
    entityId: id,
    action: 'create',
    after: shape,
  })
  return shape
}

/** Payment methods that record tax the customer withheld (not cash). */
export const WITHHOLDING_METHODS = {
  pph23: { method: 'withholding_pph23', accountCode: '1420' },
  pph42: { method: 'withholding_pph42', accountCode: '5810' },
} as const
export type WithholdingKind = keyof typeof WITHHOLDING_METHODS

/**
 * Record tax the customer withheld (PPh 23 on services, PPh 4(2) final
 * on construction). It settles that part of the invoice like a payment:
 * Dr PPh 23 Dibayar Dimuka (1420) or Beban PPh Final (5810) / Cr AR.
 * Voided like any payment.
 */
export function recordWithholding(input: {
  invoiceId: string
  kind: WithholdingKind
  amount: string
  reference?: string | undefined
  paidAtUtc?: number | undefined
  /** Optional active withholding tax code (design D5); its input account replaces the default debit. */
  taxCodeId?: string | undefined
  actorUserId: string | null
}): PaymentReceived {
  const db = getDb()
  const actor = actorOr(input.actorUserId)
  const invoice = readInvoiceRow(input.invoiceId)
  if (!invoice || invoice.deleted_at !== null) {
    throw new Error(`invoice_not_found: ${input.invoiceId}`)
  }
  if (invoice.status !== 'posted' && invoice.status !== 'paid') {
    throw new Error(`invoice_not_posted: cannot settle a ${invoice.status} invoice`)
  }
  const spec = WITHHOLDING_METHODS[input.kind]
  let debitAccountCode: string = spec.accountCode
  if (input.taxCodeId !== undefined) {
    const code = requireDocumentTaxCode(db, input.taxCodeId, 'sales', { withholding: true })
    debitAccountCode = code.inputAccountCode ?? spec.accountCode
  }
  const amount = parsePositiveAmount(input.amount)
  let id = ''
  db.transaction(() => {
    id = applyPaymentInTx(readInvoiceRow(input.invoiceId) as InvoiceRow, {
      amount,
      paidAt: input.paidAtUtc ?? nowUtc(),
      method: spec.method,
      reference: input.reference ?? null,
      cashAccountCode: null,
      actor,
      debitAccountId: requireSystemAccount(debitAccountCode),
    })
  })()
  const shape = readPayment(id)
  audit({
    actorUserId: actor,
    entity: 'payment_received',
    entityId: id,
    action: 'create',
    after: shape,
  })
  return shape
}

/**
 * Record ONE customer receipt split across several invoices, all in a
 * single transaction (all-or-nothing). Each allocation becomes its own
 * `payments_received` row + GL entry (so it can be voided individually),
 * in the invoice's currency. Invoices must belong to `customerId`; an
 * invoice may appear at most once.
 */
export function recordCustomerReceipt(input: {
  customerId: string
  paidAtUtc: number
  cashAccountCode: string
  method?: string | undefined
  reference?: string | undefined
  allocations: Array<{ invoiceId: string; amount: string }>
  paidByUserId?: string | null
}): { payments: PaymentReceived[]; invoices: Invoice[] } {
  const db = getDb()
  const actor = actorOr(input.paidByUserId ?? null)
  if (input.allocations.length === 0) throw new Error('receipt_has_no_allocations')
  const seen = new Set<string>()
  for (const a of input.allocations) {
    if (seen.has(a.invoiceId)) throw new Error(`duplicate_allocation: ${a.invoiceId}`)
    seen.add(a.invoiceId)
  }
  const ids: string[] = []
  db.transaction(() => {
    requireActiveCustomer(input.customerId)
    for (const a of input.allocations) {
      const invoice = requirePayableInvoice(a.invoiceId, input.customerId)
      ids.push(
        applyPaymentInTx(invoice, {
          amount: parsePositiveAmount(a.amount),
          paidAt: input.paidAtUtc,
          method: input.method ?? null,
          reference: input.reference ?? null,
          cashAccountCode: input.cashAccountCode,
          actor,
        })
      )
    }
  })()
  const payments = ids.map(readPayment)
  for (const p of payments) {
    audit({
      actorUserId: actor,
      entity: 'payment_received',
      entityId: p.id,
      action: 'create',
      after: p,
    })
  }
  const invoices = input.allocations.map((a) =>
    toInvoiceShape(readInvoiceRow(a.invoiceId) as InvoiceRow)
  )
  return { payments, invoices }
}

/**
 * Void a customer payment: reversing GL entry (Dr AR / Cr Cash/Bank),
 * stamp `voided_at_utc`, and re-open a 'paid' invoice to 'posted' (unless
 * credit notes still settle it).
 */
export function voidPayment(input: { paymentId: string; voidedByUserId: string | null }): {
  payment: PaymentReceived
  invoice: Invoice
} {
  const db = getDb()
  const actor = actorOr(input.voidedByUserId)
  const before = db
    .prepare(`SELECT ${PAYMENT_COLUMNS} FROM payments_received WHERE id = ?`)
    .get(input.paymentId) as PaymentRow | undefined
  if (!before) throw new Error(`payment_not_found: ${input.paymentId}`)
  if (before.voided_at_utc !== null) throw new Error('payment_already_voided')
  const invoice = readInvoiceRow(before.applied_to_invoice_id)
  if (!invoice) throw new Error(`invoice_not_found: ${before.applied_to_invoice_id}`)
  if (invoice.status !== 'posted' && invoice.status !== 'paid') {
    throw new InvalidStatusTransitionError(invoice.status, 'posted')
  }

  const now = nowUtc()
  // Reverse on the payment's own entry date (see voidInvoice).
  const reverseTs = systemEntryTsUtc('payment_received', input.paymentId) ?? before.paid_at_utc
  db.transaction(() => {
    assertPeriodOpen(reverseTs)
    reverseSystemEntries({
      refType: 'payment_received',
      refId: input.paymentId,
      tsUtc: reverseTs,
      memo: `Void payment ${input.paymentId}`,
      postedByUserId: actor,
    })
    guardedUpdate(
      'UPDATE payments_received SET voided_at_utc = ? WHERE id = ? AND voided_at_utc IS NULL',
      [now, input.paymentId],
      'payment_received',
      input.paymentId
    )
    syncInvoicePaidStatus(invoice.id, now)
  })()

  const payment = readPayment(input.paymentId)
  audit({
    actorUserId: actor,
    entity: 'payment_received',
    entityId: input.paymentId,
    action: 'update',
    before: toPaymentShape(before),
    after: payment,
  })
  return { payment, invoice: toInvoiceShape(readInvoiceRow(invoice.id) as InvoiceRow) }
}

export function listInvoicePayments(invoiceId: string): PaymentReceived[] {
  return (
    getDb()
      .prepare(
        `SELECT ${PAYMENT_COLUMNS} FROM payments_received WHERE applied_to_invoice_id = ? ORDER BY paid_at_utc ASC, rowid ASC`
      )
      .all(invoiceId) as PaymentRow[]
  ).map(toPaymentShape)
}

/** Per-invoice payment summary (total, paid, open). */
export interface InvoiceSummary {
  invoiceId: string
  total: string
  totalPaid: string
  openBalance: string
  status: InvoiceStatus
}

export function getInvoiceSummary(invoiceId: string): InvoiceSummary {
  const invoice = getInvoice(invoiceId)
  if (!invoice) throw new Error(`invoice_not_found: ${invoiceId}`)
  return {
    invoiceId,
    total: invoice.total,
    totalPaid: invoice.amountPaid,
    openBalance: invoice.balanceDue,
    status: invoice.status,
  }
}

// ── AR aging ───────────────────────────────────────────────────────────────

/** AR aging result: open balance (BASE currency) bucketed by days past due. */
export type ARAging = AgingReport

/**
 * AR aging as of `asOf` (default now), base currency. Delegates to the
 * single GL-based core (`accounting/service.ts#getARAgingsFromJournal`,
 * which nets invoice, payment and credit-note entries on the AR account)
 * so every screen shows the same numbers. `current` = not yet due;
 * `b0_30` = 1–30 days overdue.
 */
export function getARAgings(input: { asOf?: number }): ARAging {
  return getARAgingsFromJournal({ asOf: input.asOf ?? nowUtc() })
}

// ── PDF stub ───────────────────────────────────────────────────────────────

export interface GenerateInvoicePdfResult {
  ok: true
  path: string
}

export interface GenerateInvoicePdfError {
  ok: false
  reason: string
}

export type GenerateInvoicePdfResponse = GenerateInvoicePdfResult | GenerateInvoicePdfError

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Generate a printable HTML for an invoice and write it to
 * `userData/exports/invoice-{id}.html`, returning the absolute path.
 * All interpolated values are HTML-escaped. `userDataPath` is
 * injectable so tests can point at a temp dir.
 */
export function generateInvoicePdf(
  invoiceId: string,
  userDataPath: string
): GenerateInvoicePdfResponse {
  const invoice = getInvoice(invoiceId)
  if (!invoice) return { ok: false, reason: `invoice_not_found: ${invoiceId}` }

  const lines = getInvoiceLines(invoiceId)
  const customer = getDb()
    .prepare('SELECT code, name FROM customers WHERE id = ?')
    .get(invoice.customerId) as { code: string; name: string } | undefined

  const rows = lines
    .map(
      (l) => `<tr>
        <td>${esc(l.itemId)}</td>
        <td>${esc(l.qty)}</td>
        <td>${esc(l.unitPrice)}</td>
        <td>${esc(l.taxRate)}</td>
        <td style="text-align:right">${esc(l.lineTotal)}</td>
      </tr>`
    )
    .join('\n')

  const title = invoice.documentNumber ?? invoice.id
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Invoice ${esc(title)}</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 720px; margin: 2rem auto; color: #111; }
  h1 { font-size: 1.4rem; margin-bottom: 0.25rem; }
  .muted { color: #666; }
  table { width: 100%; border-collapse: collapse; margin-top: 1rem; }
  th, td { border: 1px solid #ccc; padding: 0.4rem 0.6rem; text-align: left; }
  th { background: #f5f5f5; }
  .totals { margin-top: 1rem; text-align: right; }
  .totals div { padding: 0.15rem 0; }
</style>
</head>
<body>
<h1>Invoice</h1>
<div class="muted">${esc(title)}</div>
<div>Customer: ${esc(customer?.name ?? invoice.customerId)} (${esc(customer?.code ?? '')})</div>
<div>Currency: ${esc(invoice.currencyCode)} · FX locked: ${esc(invoice.fxRateLocked)} @ ${esc(invoice.fxRateLockedAt ?? '-')}</div>
<div>Status: ${esc(invoice.status)} · Due: ${esc(invoice.dueAtUtc ?? '-')}</div>
<table>
<thead><tr><th>Item</th><th>Qty</th><th>Unit</th><th>Tax %</th><th style="text-align:right">Total</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
<div class="totals">
  <div>Subtotal: ${esc(invoice.subtotal)}</div>
  <div>Tax: ${esc(invoice.taxAmount)}</div>
  <div><strong>Total: ${esc(invoice.total)}</strong></div>
</div>
</body>
</html>`

  const dir = companyExportsDir(userDataPath)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `invoice-${invoice.id}.html`)
  writeFileSync(path, html, 'utf8')
  return { ok: true, path }
}
