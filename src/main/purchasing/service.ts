/**
 * Purchasing service (plan todo 20) — the spend document chain:
 *
 *   purchase order → vendor bill → payment  (+ debit notes, AP aging)
 *
 * Every monetary value flows through decimal.js (never `Number`); the
 * DB stores TEXT and the service canonicalises to 4-dp strings.
 *
 * Totals / PPN: computed in main by `accounting/tax.ts` (document-level
 * PPN on the DPP per rate; IDR rounded DOWN to whole rupiah).
 *
 * FX: `fx_rate_locked` = base (IDR) units per 1 bill unit. On post the
 * line unit cost is converted to the BASE currency BEFORE it reaches
 * `receiveStock`, so the moving-average inventory cost is always in IDR
 * (a USD bill used to inject USD unit costs into an IDR average).
 *
 * Dates: `issued_at_utc` is the bill date (tanggal tagihan; default now);
 * `due_at_utc` defaults to issued + the supplier's `payment_terms_days`
 * (null ⇒ 30). The GL entry and stock receipt are dated `issued_at_utc`;
 * a void reverses on that same date.
 *
 * Open balance (ONE place: `billSettlement`): total − Σ live payments −
 * Σ posted debit notes applied to the bill.
 *
 * Side effects run inside ONE `db.transaction` per business operation:
 *   - createVendorBill: header + lines + source-PO flip (PO must be
 *     `confirmed`, same supplier + currency).
 *   - postVendorBill: stock receipt per line (base unit cost) + GL
 *     (Dr Inventory / Dr PPN Masukan / Cr AP) + guarded status flip.
 *   - recordPaymentMade / recordSupplierPayment: payment(s) + GL (Dr AP /
 *     Cr Kas 1100 or Bank 1110) dated `paidAtUtc` + paid flip.
 *   - voidPaymentMade: reversing GL + `voided_at_utc` + paid → posted.
 *   - voidVendorBill: only without live payments / debit notes; stock
 *     leaves at the ORIGINAL receipt cost (average recomputed) + exact
 *     reversing GL.
 * Every write is period-locked and every status UPDATE is guarded with
 * `WHERE status = ?` + a `changes` check.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import {
  type AgingReport,
  assertPeriodOpen,
  getAPAgingsFromJournal,
  postVendorBillJournal,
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
import {
  expenseAccountForItem,
  isServiceItem,
  issueStock,
  receiveStock,
  requireSellableItem,
} from '../inventory/service'
import { paymentTermsDaysFor, requireActiveSupplier } from '../masters/service'
import { baseCurrency, taxRounding } from '../region/service'
import {
  buildDocFilter,
  type DocListFilter,
  defaultWarehouseId,
  postBaseJournal,
  resolveCashAccountId,
} from '../sales/gl'
import { type ResolvedTaxLine, resolveDocumentTaxCodes } from '../sales/service'
import { allocateSequence } from '../sequences/service'
import { clearDocumentLots, documentLineLots } from '../stock/document-lots'
import { resolveInboundLots, reverseMovementLots } from '../stock/lots'

const SECONDS_PER_DAY = 86_400

function nowUtc(): number {
  return Math.floor(Date.now() / 1000)
}

function actorOr(id: string | null | undefined): string | null {
  return id ?? getCurrentActorUserId()
}

/** Purchase-order status literal. */
export type PurchaseOrderStatus = 'draft' | 'sent' | 'confirmed' | 'billed' | 'cancelled'

/** Vendor-bill status literal. */
export type VendorBillStatus = 'draft' | 'posted' | 'paid' | 'void'

/** Public purchase-order shape (camelCase). */
export interface PurchaseOrder {
  id: string
  documentNumber: string | null
  supplierId: string
  /** Supplier display name (joined). */
  supplierName: string | null
  currencyCode: string
  fxRateLockedAt: number | null
  subtotal: string
  taxAmount: string
  total: string
  status: PurchaseOrderStatus
  issuedAtUtc: number | null
  createdAt: number
  updatedAt: number
  /** Server-side lines (included in list + get responses). */
  lines?: PurchaseOrderLine[]
}

/** A persisted PO line. */
export interface PurchaseOrderLine {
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

/** PO line input. */
export interface PurchaseOrderLineInput {
  itemId?: string | undefined
  description: string
  qty: string
  unitPrice: string
  taxRate: string
  /** Tax code id (design D5; when set, the code's rate wins). */
  taxCodeId?: string | undefined
}

/** Public vendor-bill shape. */
export interface VendorBill {
  id: string
  documentNumber: string | null
  supplierId: string
  /** Supplier display name (joined). */
  supplierName: string | null
  purchaseOrderId: string | null
  currencyCode: string
  fxRateLockedAt: number | null
  fxRateLocked: string
  subtotal: string
  taxAmount: string
  /** True when the line prices include tax (design D5; only when true). */
  pricesIncludeTax?: boolean
  total: string
  /** Σ live (non-voided) payments, bill currency. */
  amountPaid: string
  /** Σ posted debit notes (retur pembelian) applied to the bill, bill currency. */
  amountDebited: string
  /** total − amountPaid − amountDebited (never negative), bill currency. */
  balanceDue: string
  /** Base-currency (IDR) equivalents at the locked rate — what the books carry. */
  totalBase: string
  taxAmountBase: string
  balanceDueBase: string
  status: VendorBillStatus
  /** Bill date (tanggal tagihan). */
  issuedAtUtc: number | null
  postedAtUtc: number | null
  dueAtUtc: number | null
  voidedAtUtc: number | null
  createdAt: number
  updatedAt: number
}

/** Public vendor-bill line shape. */
export interface VendorBillLine {
  id: string
  vendorBillId: string
  itemId: string
  qty: string
  unitCost: string
  lineTotal: string
  taxRate: string
  /** The tax code used (design D5; present only when one was). */
  taxCodeId?: string
  currencyCode: string
  fxRateLockedAt: number | null
}

/** Public payment shape. */
export interface PaymentMade {
  id: string
  supplierId: string
  currencyCode: string
  amount: string
  amountBase: string | null
  appliedToBillId: string
  paidAtUtc: number
  method: string | null
  reference: string | null
  /** '1100' Kas / '1110' Bank; null on legacy rows (derived from method). */
  cashAccountCode: string | null
  voidedAtUtc: number | null
}

/** Internal snake_case rows. */
interface PurchaseOrderRow {
  id: string
  document_number: string | null
  supplier_id: string
  supplier_name: string | null
  currency_code: string
  fx_rate_locked_at: number | null
  subtotal: string
  tax_amount: string
  total: string
  status: string
  issued_at_utc: number | null
  deleted_at: number | null
  created_at: number
  updated_at: number
}

export interface VendorBillRow {
  id: string
  document_number: string | null
  supplier_id: string
  supplier_name: string | null
  purchase_order_id: string | null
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

interface VendorBillLineRow {
  id: string
  vendor_bill_id: string
  item_id: string
  qty: string
  unit_cost: string
  line_total: string
  tax_rate: string
  tax_code_id: string | null
  currency_code: string
  fx_rate_locked_at: number | null
}

interface PaymentRow {
  id: string
  supplier_id: string
  currency_code: string
  amount: string
  amount_base: string | null
  applied_to_bill_id: string
  paid_at_utc: number
  method: string | null
  reference: string | null
  cash_account_code: string | null
  voided_at_utc: number | null
}

interface PoLineRow {
  id: string
  item_id: string | null
  description: string
  qty: string
  unit_price: string
  tax_rate: string
  tax_code_id: string | null
  line_total: string
}

function toPurchaseOrderShape(row: PurchaseOrderRow): PurchaseOrder {
  return {
    id: row.id,
    documentNumber: row.document_number,
    supplierId: row.supplier_id,
    supplierName: row.supplier_name,
    currencyCode: row.currency_code,
    fxRateLockedAt: row.fx_rate_locked_at,
    subtotal: row.subtotal,
    taxAmount: row.tax_amount,
    total: row.total,
    status: row.status as PurchaseOrderStatus,
    issuedAtUtc: row.issued_at_utc,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toVendorBillShape(row: VendorBillRow): VendorBill {
  const s = billSettlement(row)
  const due = toDecimal(row.total).minus(s.paid).minus(s.debited)
  const apBase = row.status === 'draft' ? toBase(row.total, row.fx_rate_locked) : billApBase(row)
  const openBase = apBase.minus(s.paidBase).minus(s.debitedBase)
  const zero = money(new Decimal(0))
  return {
    id: row.id,
    documentNumber: row.document_number,
    supplierId: row.supplier_id,
    supplierName: row.supplier_name,
    purchaseOrderId: row.purchase_order_id,
    currencyCode: row.currency_code,
    fxRateLockedAt: row.fx_rate_locked_at,
    fxRateLocked: row.fx_rate_locked,
    subtotal: row.subtotal,
    taxAmount: row.tax_amount,
    ...(row.prices_include_tax === 1 ? { pricesIncludeTax: true } : {}),
    total: row.total,
    amountPaid: money(s.paid),
    amountDebited: money(s.debited),
    balanceDue: row.status === 'void' || due.isNegative() ? zero : money(due),
    totalBase: money(toBase(row.total, row.fx_rate_locked)),
    taxAmountBase: money(toBase(row.tax_amount, row.fx_rate_locked)),
    balanceDueBase: row.status === 'void' || openBase.isNegative() ? zero : money(openBase),
    status: row.status as VendorBillStatus,
    issuedAtUtc: row.issued_at_utc,
    postedAtUtc: row.posted_at_utc,
    dueAtUtc: row.due_at_utc,
    voidedAtUtc: row.voided_at_utc,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toLineShape(row: VendorBillLineRow): VendorBillLine {
  return {
    id: row.id,
    vendorBillId: row.vendor_bill_id,
    itemId: row.item_id,
    qty: row.qty,
    unitCost: row.unit_cost,
    lineTotal: row.line_total,
    taxRate: row.tax_rate,
    ...(row.tax_code_id !== null ? { taxCodeId: row.tax_code_id } : {}),
    currencyCode: row.currency_code,
    fxRateLockedAt: row.fx_rate_locked_at,
  }
}

function toPaymentShape(row: PaymentRow): PaymentMade {
  return {
    id: row.id,
    supplierId: row.supplier_id,
    currencyCode: row.currency_code,
    amount: row.amount,
    amountBase: row.amount_base,
    appliedToBillId: row.applied_to_bill_id,
    paidAtUtc: row.paid_at_utc,
    method: row.method,
    reference: row.reference,
    cashAccountCode: row.cash_account_code,
    voidedAtUtc: row.voided_at_utc,
  }
}

function toPoLineShape(row: PoLineRow): PurchaseOrderLine {
  return {
    id: row.id,
    itemId: row.item_id,
    description: row.description,
    qty: row.qty,
    unitPrice: row.unit_price,
    taxRate: row.tax_rate,
    ...(row.tax_code_id !== null ? { taxCodeId: row.tax_code_id } : {}),
    lineTotal: row.line_total,
  }
}

/** PO columns (doc alias `d`, supplier alias `p`). */
const PO_SELECT =
  'd.id, d.document_number, d.supplier_id, p.name AS supplier_name, d.currency_code, d.fx_rate_locked_at, d.subtotal, d.tax_amount, d.total, d.status, d.issued_at_utc, d.deleted_at, d.created_at, d.updated_at'
const PO_FROM = 'purchase_orders d LEFT JOIN suppliers p ON p.id = d.supplier_id'
/** Bill columns (doc alias `d`, supplier alias `p`). */
const BILL_SELECT =
  'd.id, d.document_number, d.supplier_id, p.name AS supplier_name, d.purchase_order_id, d.currency_code, d.fx_rate_locked_at, d.fx_rate_locked, d.subtotal, d.tax_amount, d.prices_include_tax, d.total, d.status, d.issued_at_utc, d.posted_at_utc, d.due_at_utc, d.voided_at_utc, d.deleted_at, d.created_at, d.updated_at'
const BILL_FROM = 'vendor_bills d LEFT JOIN suppliers p ON p.id = d.supplier_id'
const LINE_COLUMNS =
  'id, vendor_bill_id, item_id, qty, unit_cost, line_total, tax_rate, tax_code_id, currency_code, fx_rate_locked_at'
const PAYMENT_COLUMNS =
  'id, supplier_id, currency_code, amount, amount_base, applied_to_bill_id, paid_at_utc, method, reference, cash_account_code, voided_at_utc'
const PO_LINE_COLUMNS =
  'id, item_id, description, qty, unit_price, tax_rate, tax_code_id, line_total'

/** Internal error for an illegal status transition. */
export class InvalidStatusTransitionError extends Error {
  constructor(from: string, to: string) {
    super(`invalid_status_transition: ${from} → ${to}`)
    this.name = 'InvalidStatusTransitionError'
  }
}

/** Internal error for paying more than a bill's open balance. */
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

const PO_TRANSITIONS: Record<PurchaseOrderStatus, readonly PurchaseOrderStatus[]> = {
  draft: ['sent', 'cancelled'],
  sent: ['confirmed', 'cancelled'],
  confirmed: ['billed', 'cancelled'],
  billed: [],
  cancelled: [],
}

function assertTransition(
  current: PurchaseOrderStatus | VendorBillStatus,
  next: PurchaseOrderStatus | VendorBillStatus,
  table: Record<string, readonly string[]>
): void {
  const allowed = table[current]
  if (!allowed?.includes(next)) {
    throw new InvalidStatusTransitionError(current, next)
  }
}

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

/** Due date: issued + the supplier's payment terms. */
function defaultDueAt(supplierId: string, issuedAt: number): number {
  return issuedAt + paymentTermsDaysFor('supplier', supplierId) * SECONDS_PER_DAY
}

/** Optional filters for the PO / bill list channels. */
export interface PurchasingListOptions {
  limit?: number | undefined
  offset?: number | undefined
  status?: readonly string[] | undefined
  supplierId?: string | undefined
  from?: number | undefined
  to?: number | undefined
  /** Bills only: posted + past due. */
  overdueOnly?: boolean | undefined
  /** Contains-match on document number / supplier name / supplier code. */
  search?: string | undefined
}

function toDocFilter(o: PurchasingListOptions): DocListFilter {
  return {
    status: o.status,
    partyId: o.supplierId,
    from: o.from,
    to: o.to,
    overdueOnly: o.overdueOnly,
    search: o.search,
  }
}

// ── Purchase orders ────────────────────────────────────────────────────────

function readPoRow(id: string): PurchaseOrderRow | undefined {
  return getDb().prepare(`SELECT ${PO_SELECT} FROM ${PO_FROM} WHERE d.id = ?`).get(id) as
    | PurchaseOrderRow
    | undefined
}

/** Totals + lines for a PO (computed in main; legacy header-only fallback). */
function resolvePoTotals(
  currencyCode: string,
  lines: PurchaseOrderLineInput[] | undefined,
  legacy: {
    subtotal?: string | undefined
    total?: string | undefined
    /** Update path: `lines: []` clears the lines and zeroes the totals. */
    clearWithEmptyLines?: boolean
  },
  resolved: ResolvedTaxLine[],
  pricesIncludeTax = false
): {
  subtotal: string
  taxAmount: string
  total: string
  lines: Array<PurchaseOrderLineInput & { lineTotal: string }> | null
} {
  if (lines !== undefined && (lines.length > 0 || legacy.clearWithEmptyLines === true)) {
    for (const l of lines) if (l.itemId) requireSellableItem(l.itemId)
    const c = computeDocumentTotals(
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
      subtotal: money(c.subtotal),
      taxAmount: money(c.taxAmount),
      total: money(c.total),
      lines: lines.map((l, i) => ({
        ...l,
        lineTotal: money((c.lines[i] as { total: Decimal }).total),
      })),
    }
  }
  const subtotal = assertNonNegativeDecimal(legacy.subtotal ?? '0', 'subtotal')
  const total = assertNonNegativeDecimal(legacy.total ?? legacy.subtotal ?? '0', 'total')
  return {
    subtotal,
    taxAmount: money(toDecimal(total).minus(toDecimal(subtotal)).abs()),
    total,
    lines: null,
  }
}

function replacePoLines(
  poId: string,
  lines: Array<PurchaseOrderLineInput & { lineTotal: string }>,
  resolved: ResolvedTaxLine[]
): void {
  const db = getDb()
  db.prepare('DELETE FROM purchase_order_lines WHERE purchase_order_id = ?').run(poId)
  const stmt = db.prepare(
    `INSERT INTO purchase_order_lines (id, purchase_order_id, item_id, description, qty, unit_price, tax_rate, tax_code_id, line_total, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  lines.forEach((l, i) => {
    stmt.run(
      nanoid(),
      poId,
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

export function createPurchaseOrder(input: {
  supplierId: string
  currencyCode: string
  /** Document date in seconds since epoch (UTC). Drives numbering; defaults to now. */
  issuedAtUtc?: number
  lines?: PurchaseOrderLineInput[] | undefined
  /** Legacy header-only totals (ignored when `lines` is given). */
  subtotal?: string
  total?: string
  fxRateLockedAt?: number
  pricesIncludeTax?: boolean
  createdByUserId: string | null
}): PurchaseOrder {
  const db = getDb()
  const id = nanoid()
  const now = nowUtc()
  const actor = actorOr(input.createdByUserId)
  const issuedAt = input.issuedAtUtc ?? now

  db.transaction(() => {
    requireActiveSupplier(input.supplierId)
    const resolved = input.lines ? resolveDocumentTaxCodes(db, input.lines, 'purchase') : []
    const t = resolvePoTotals(
      input.currencyCode,
      input.lines,
      input,
      resolved,
      input.pricesIncludeTax
    )
    // Number the PO in the year of the document date so back-dated POs get
    // the right numbering prefix (e.g. PO-2024-...).
    const documentNumber = allocateSequence('purchase_order', new Date(issuedAt * 1000))
    db.prepare(
      `INSERT INTO purchase_orders (id, document_number, supplier_id, currency_code, fx_rate_locked_at, subtotal, tax_amount, total, status, issued_at_utc, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)`
    ).run(
      id,
      documentNumber,
      input.supplierId,
      input.currencyCode,
      input.fxRateLockedAt ?? null,
      t.subtotal,
      t.taxAmount,
      t.total,
      issuedAt,
      actor,
      now,
      now
    )
    if (t.lines) replacePoLines(id, t.lines, resolved)
  })()

  const shape = toPurchaseOrderShape(readPoRow(id) as PurchaseOrderRow)
  audit({
    actorUserId: actor,
    entity: 'purchase_order',
    entityId: id,
    action: 'create',
    after: { ...shape, lines: getPurchaseOrderLines(id) },
  })
  return shape
}

export function updatePurchaseOrderStatus(id: string, status: PurchaseOrderStatus): PurchaseOrder {
  const before = readPoRow(id)
  if (!before || before.deleted_at !== null) throw new Error(`purchase_order_not_found: ${id}`)

  assertTransition(before.status as PurchaseOrderStatus, status, PO_TRANSITIONS)

  const issuedAt = status === 'sent' ? nowUtc() : before.issued_at_utc
  getDb().transaction(() => {
    guardedUpdate(
      'UPDATE purchase_orders SET status = ?, issued_at_utc = ?, updated_at = ? WHERE id = ? AND status = ? AND deleted_at IS NULL',
      [status, issuedAt, nowUtc(), id, before.status],
      'purchase_order',
      id
    )
  })()

  const afterShape = toPurchaseOrderShape(readPoRow(id) as PurchaseOrderRow)
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'purchase_order',
    entityId: id,
    action: 'update',
    before: toPurchaseOrderShape(before),
    after: afterShape,
  })
  return afterShape
}

export function getPurchaseOrder(id: string): PurchaseOrder | null {
  const row = readPoRow(id)
  return row && row.deleted_at === null ? toPurchaseOrderShape(row) : null
}

export function getPurchaseOrderLines(id: string): PurchaseOrderLine[] {
  return (
    getDb()
      .prepare(
        `SELECT ${PO_LINE_COLUMNS} FROM purchase_order_lines WHERE purchase_order_id = ? ORDER BY sort_order ASC`
      )
      .all(id) as PoLineRow[]
  ).map(toPoLineShape)
}

export function listPurchaseOrders(options: PurchasingListOptions): PurchaseOrder[] {
  const f = buildDocFilter(toDocFilter(options), {
    partyColumn: 'supplier_id',
    hasDue: false,
    now: nowUtc(),
  })
  const where = ['d.deleted_at IS NULL', ...f.where].join(' AND ')
  const rows = getDb()
    .prepare(
      `SELECT ${PO_SELECT} FROM ${PO_FROM} WHERE ${where} ORDER BY d.created_at DESC LIMIT ? OFFSET ?`
    )
    .all(...f.params, options.limit ?? UNLIMITED_ROWS, options.offset ?? 0) as PurchaseOrderRow[]
  return rows.map((r) => ({ ...toPurchaseOrderShape(r), lines: getPurchaseOrderLines(r.id) }))
}

/**
 * Edit a PO (supplier / currency / lines / document date). Only while it
 * is not yet billed or cancelled; a date edit (issuedAtUtc) is only
 * allowed while the PO is still `draft`. With `lines`, totals are
 * recomputed in main and the stored lines are replaced in the same
 * transaction.
 */
export function updatePurchaseOrder(input: {
  id: string
  supplierId?: string
  currencyCode?: string
  /** Document date in seconds since epoch (UTC). DRAFT only. */
  issuedAtUtc?: number
  lines?: PurchaseOrderLineInput[] | undefined
  subtotal?: string
  total?: string
  pricesIncludeTax?: boolean | undefined
}): PurchaseOrder {
  const db = getDb()
  const before = readPoRow(input.id)
  if (!before || before.deleted_at !== null) {
    throw new Error(`purchase_order_not_found: ${input.id}`)
  }
  if (before.status === 'billed' || before.status === 'cancelled') {
    throw new Error(`cannot_edit_${before.status}_po`)
  }
  if (input.issuedAtUtc !== undefined && before.status !== 'draft') {
    throw new Error(`cannot_change_date_on_${before.status}_po`)
  }
  const now = nowUtc()
  const supplierId = input.supplierId ?? before.supplier_id
  const currencyCode = input.currencyCode ?? before.currency_code
  const issuedAt = input.issuedAtUtc ?? before.issued_at_utc
  const beforeLines = getPurchaseOrderLines(input.id)

  db.transaction(() => {
    if (supplierId !== before.supplier_id) requireActiveSupplier(supplierId)
    const hasLegacy = input.subtotal !== undefined || input.total !== undefined
    const resolved =
      input.lines !== undefined
        ? resolveDocumentTaxCodes(db, input.lines, 'purchase')
        : ([] as ResolvedTaxLine[])
    const t =
      input.lines !== undefined || hasLegacy
        ? resolvePoTotals(
            currencyCode,
            input.lines,
            {
              subtotal: input.subtotal ?? before.subtotal,
              total: input.total ?? before.total,
              clearWithEmptyLines: true,
            },
            resolved,
            input.pricesIncludeTax
          )
        : {
            subtotal: before.subtotal,
            taxAmount: before.tax_amount,
            total: before.total,
            lines: null,
          }
    guardedUpdate(
      `UPDATE purchase_orders SET supplier_id = ?, currency_code = ?, subtotal = ?, tax_amount = ?, total = ?, issued_at_utc = ?, updated_at = ?
       WHERE id = ? AND status = ? AND deleted_at IS NULL`,
      [
        supplierId,
        currencyCode,
        t.subtotal,
        t.taxAmount,
        t.total,
        issuedAt,
        now,
        input.id,
        before.status,
      ],
      'purchase_order',
      input.id
    )
    if (t.lines) replacePoLines(input.id, t.lines, resolved)
  })()

  const afterShape = toPurchaseOrderShape(readPoRow(input.id) as PurchaseOrderRow)
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'purchase_order',
    entityId: input.id,
    action: 'update',
    before: { ...toPurchaseOrderShape(before), lines: beforeLines },
    after: { ...afterShape, lines: getPurchaseOrderLines(input.id) },
  })
  return afterShape
}

/**
 * Soft-delete a PO (stamps `deleted_at`; restorable from the trash).
 * Rejected when any vendor bill references it.
 */
export function deletePurchaseOrder(id: string): void {
  const db = getDb()
  const before = readPoRow(id)
  if (!before || before.deleted_at !== null) throw new Error(`purchase_order_not_found: ${id}`)

  const bill = db.prepare('SELECT id FROM vendor_bills WHERE purchase_order_id = ?').get(id)
  if (bill) {
    throw new Error('cannot_delete_po_with_bills')
  }

  const now = nowUtc()
  db.transaction(() => {
    guardedUpdate(
      'UPDATE purchase_orders SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
      [now, now, id],
      'purchase_order',
      id
    )
  })()
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'purchase_order',
    entityId: id,
    action: 'delete',
    before: { ...toPurchaseOrderShape(before), lines: getPurchaseOrderLines(id) },
  })
}

// ── Vendor bills ───────────────────────────────────────────────────────────

export interface CreateVendorBillLineInput {
  itemId: string
  qty: string
  unitCost: string
  taxRate?: string | undefined
  /** Tax code id (design D5; when set, the code's rate wins). */
  taxCodeId?: string | undefined
}

export function readBillRow(id: string): VendorBillRow | undefined {
  return getDb().prepare(`SELECT ${BILL_SELECT} FROM ${BILL_FROM} WHERE d.id = ?`).get(id) as
    | VendorBillRow
    | undefined
}

/** Validate + consume a confirmed PO for a bill (→ billed). */
function consumePurchaseOrder(
  poId: string,
  supplierId: string,
  currencyCode: string,
  now: number
): void {
  const po = readPoRow(poId)
  if (!po || po.deleted_at !== null) throw new Error(`purchase_order_not_found: ${poId}`)
  if (po.supplier_id !== supplierId) {
    throw new Error('purchase_order_supplier_mismatch: bill supplier differs from the PO')
  }
  if (po.currency_code !== currencyCode) {
    throw new Error('purchase_order_currency_mismatch: bill currency differs from the PO')
  }
  if (po.status !== 'confirmed') throw new InvalidStatusTransitionError(po.status, 'billed')
  guardedUpdate(
    "UPDATE purchase_orders SET status = 'billed', updated_at = ? WHERE id = ? AND status = 'confirmed'",
    [now, poId],
    'purchase_order',
    poId
  )
}

/** billed → confirmed when no other live bill references the PO. */
function releasePurchaseOrder(poId: string, exceptBillId: string, now: number): void {
  const other = getDb()
    .prepare(
      "SELECT 1 FROM vendor_bills WHERE purchase_order_id = ? AND id <> ? AND deleted_at IS NULL AND status <> 'void' LIMIT 1"
    )
    .get(poId, exceptBillId)
  if (other) return
  getDb()
    .prepare(
      "UPDATE purchase_orders SET status = 'confirmed', updated_at = ? WHERE id = ? AND status = 'billed'"
    )
    .run(now, poId)
}

function insertBillLines(
  billId: string,
  currencyCode: string,
  fxRateLockedAt: number | null,
  lines: CreateVendorBillLineInput[],
  totals: ReturnType<typeof computeDocumentTotals>,
  resolved: ResolvedTaxLine[]
): void {
  const stmt = getDb().prepare(
    `INSERT INTO vendor_bill_lines
       (id, vendor_bill_id, item_id, qty, unit_cost, line_total, tax_rate, tax_code_id, currency_code, fx_rate_locked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  lines.forEach((line, i) => {
    const c = totals.lines[i] as (typeof totals.lines)[number]
    stmt.run(
      nanoid(),
      billId,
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

function billTotals(
  currencyCode: string,
  lines: CreateVendorBillLineInput[],
  resolved: ResolvedTaxLine[],
  pricesIncludeTax = false
) {
  return computeDocumentTotals(
    currencyCode,
    lines.map((l, i) => ({
      qty: l.qty,
      unitPrice: l.unitCost,
      ...(resolved[i]?.taxKey !== undefined ? { taxKey: resolved[i]?.taxKey } : {}),
      taxRate: resolved[i]?.taxRate ?? l.taxRate,
    })),
    { pricesIncludeTax, rounding: taxRounding(), baseCurrency: baseCurrency() }
  )
}

/**
 * The GL tax split for a stored vendor bill (design D5 "Posting"):
 * groups the stored lines like `computeDocumentTotals`, sums each
 * group's tax in DOCUMENT currency and maps it to
 * `inputAccountCode ?? '1400'`, ordered by account code. `undefined`
 * when no line used a code — the caller then posts today's single 1400
 * debit.
 */
function billTaxSplits(
  header: { currency_code: string; fx_rate_locked: string; prices_include_tax?: number },
  lines: Array<{
    tax_code_id?: string | null
    qty: string
    unit_cost: string
    tax_rate: string
  }>
): Array<{ accountCode: string; amount: string }> | undefined {
  if (lines.every((l) => l.tax_code_id === null || l.tax_code_id === undefined)) return undefined
  const computed = computeDocumentTotals(
    header.currency_code,
    lines.map((l) => ({
      qty: l.qty,
      unitPrice: l.unit_cost,
      taxRate: l.tax_rate,
      ...(l.tax_code_id ? { taxKey: `code:${l.tax_code_id}` } : {}),
    })),
    {
      pricesIncludeTax: header.prices_include_tax === 1,
      rounding: taxRounding(),
      baseCurrency: baseCurrency(),
    }
  )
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
      const r = db.prepare('SELECT input_account_code FROM tax_codes WHERE id = ?').get(codeId) as
        | { input_account_code: string | null }
        | undefined
      accountCode = r?.input_account_code ?? SYSTEM_ACCOUNT_CODES.ppnMasukan
    } else {
      accountCode = SYSTEM_ACCOUNT_CODES.ppnMasukan
    }
    perAccount.set(accountCode, (perAccount.get(accountCode) ?? new Decimal(0)).plus(tax))
  }
  return [...perAccount.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([accountCode, amount]) => ({ accountCode, amount: money(amount) }))
}

/**
 * Create a DRAFT vendor bill. One transaction: supplier (not deleted)
 * and items (active) are validated; a source PO must be `confirmed` for
 * the same supplier + currency and flips to `billed` (guarded); FX rate
 * locked; totals computed; document number allocated. `issuedAtUtc`
 * (bill date) defaults to now; `dueAtUtc` to issued + supplier terms.
 */
export function createVendorBill(input: {
  supplierId: string
  currencyCode: string
  purchaseOrderId?: string
  fxRateLocked?: string
  fxRateLockedAt?: number
  lines: CreateVendorBillLineInput[]
  issuedAtUtc?: number
  dueAtUtc?: number
  pricesIncludeTax?: boolean
  createdByUserId: string | null
}): VendorBill {
  const db = getDb()
  const id = nanoid()
  const now = nowUtc()
  const actor = actorOr(input.createdByUserId)
  const issuedAt = input.issuedAtUtc ?? now
  if (input.lines.length === 0) throw new Error('vendor_bill_has_no_lines')

  db.transaction(() => {
    requireActiveSupplier(input.supplierId)
    for (const line of input.lines) requireSellableItem(line.itemId)
    const dueAtUtc = input.dueAtUtc ?? defaultDueAt(input.supplierId, issuedAt)

    if (input.purchaseOrderId) {
      assertNoReceipts(input.purchaseOrderId)
      consumePurchaseOrder(input.purchaseOrderId, input.supplierId, input.currencyCode, now)
    }

    const fxRateLocked = resolveLockedRate(input.currencyCode, input.fxRateLocked, now)
    const fxRateLockedAt =
      input.fxRateLockedAt ?? (input.currencyCode === baseCurrency(db) ? null : now)
    const taxResolved = resolveDocumentTaxCodes(db, input.lines, 'purchase')
    const totals = billTotals(input.currencyCode, input.lines, taxResolved, input.pricesIncludeTax)
    const documentNumber = allocateSequence('vendor_bill')

    db.prepare(
      `INSERT INTO vendor_bills
         (id, document_number, supplier_id, purchase_order_id, currency_code, fx_rate_locked_at, fx_rate_locked, subtotal, tax_amount, prices_include_tax, total, status, issued_at_utc, posted_at_utc, due_at_utc, deleted_at, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, NULL, ?, NULL, ?, ?, ?)`
    ).run(
      id,
      documentNumber,
      input.supplierId,
      input.purchaseOrderId ?? null,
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
    insertBillLines(id, input.currencyCode, fxRateLockedAt, input.lines, totals, taxResolved)
  })()

  const shape = toVendorBillShape(readBillRow(id) as VendorBillRow)
  audit({
    actorUserId: actor,
    entity: 'vendor_bill',
    entityId: id,
    action: 'create',
    after: { ...shape, lines: getVendorBillLines(id) },
  })
  return shape
}

/**
 * Edit a DRAFT vendor bill (supplier, currency, PO link, lines, dates).
 * Mirrors `sales/service.ts#updateInvoice`: a changed PO link releases the
 * old PO (billed → confirmed) and consumes the new one; a currency change
 * re-locks the rate; the due date is re-derived from the terms when the
 * bill date or supplier changes and no explicit due date is given.
 */
export function updateVendorBill(input: {
  billId: string
  supplierId?: string | undefined
  currencyCode?: string | undefined
  purchaseOrderId?: string | null | undefined
  fxRateLocked?: string | undefined
  lines?: CreateVendorBillLineInput[] | undefined
  issuedAtUtc?: number | undefined
  dueAtUtc?: number | undefined
  pricesIncludeTax?: boolean | undefined
}): VendorBill {
  const db = getDb()
  const before = readBillRow(input.billId)
  if (!before || before.deleted_at !== null) {
    throw new Error(`vendor_bill_not_found: ${input.billId}`)
  }
  if (before.status !== 'draft') throw new Error(`not_draft: vendor bill is ${before.status}`)
  if (input.lines !== undefined && input.lines.length === 0) {
    throw new Error('vendor_bill_has_no_lines')
  }
  const beforeLines = getVendorBillLines(input.billId)
  const now = nowUtc()
  const supplierId = input.supplierId ?? before.supplier_id
  const currencyCode = input.currencyCode ?? before.currency_code
  const poId =
    input.purchaseOrderId === undefined ? before.purchase_order_id : input.purchaseOrderId
  const issuedAt = input.issuedAtUtc ?? before.issued_at_utc ?? before.created_at

  db.transaction(() => {
    if (supplierId !== before.supplier_id) requireActiveSupplier(supplierId)
    if (poId !== before.purchase_order_id) {
      if (before.purchase_order_id)
        releasePurchaseOrder(before.purchase_order_id, input.billId, now)
      if (poId) consumePurchaseOrder(poId, supplierId, currencyCode, now)
    } else if (
      poId &&
      (supplierId !== before.supplier_id || currencyCode !== before.currency_code)
    ) {
      const po = readPoRow(poId)
      if (po && po.supplier_id !== supplierId) {
        throw new Error('purchase_order_supplier_mismatch: bill supplier differs from the PO')
      }
      if (po && po.currency_code !== currencyCode) {
        throw new Error('purchase_order_currency_mismatch: bill currency differs from the PO')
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
    const lines: CreateVendorBillLineInput[] =
      input.lines ??
      beforeLines.map((l) => ({
        itemId: l.itemId,
        qty: l.qty,
        unitCost: l.unitCost,
        taxRate: l.taxRate,
        ...(l.taxCodeId !== undefined ? { taxCodeId: l.taxCodeId } : {}),
      }))
    if (input.lines) for (const l of input.lines) requireSellableItem(l.itemId)
    const taxResolved = resolveDocumentTaxCodes(db, lines, 'purchase')
    const pricesIncludeTax = (input.pricesIncludeTax ?? before.prices_include_tax === 1) === true
    const totals = billTotals(currencyCode, lines, taxResolved, pricesIncludeTax)
    const dueAt =
      input.dueAtUtc ??
      (input.issuedAtUtc !== undefined || supplierId !== before.supplier_id
        ? defaultDueAt(supplierId, issuedAt)
        : before.due_at_utc)

    guardedUpdate(
      `UPDATE vendor_bills SET supplier_id = ?, currency_code = ?, purchase_order_id = ?, fx_rate_locked = ?, fx_rate_locked_at = ?,
         subtotal = ?, tax_amount = ?, prices_include_tax = ?, total = ?, issued_at_utc = ?, due_at_utc = ?, updated_at = ?
       WHERE id = ? AND status = 'draft' AND deleted_at IS NULL`,
      [
        supplierId,
        currencyCode,
        poId,
        fxRateLocked,
        fxRateLockedAt,
        money(totals.subtotal),
        money(totals.taxAmount),
        pricesIncludeTax ? 1 : 0,
        money(totals.total),
        issuedAt,
        dueAt,
        now,
        input.billId,
      ],
      'vendor_bill',
      input.billId
    )
    db.prepare('DELETE FROM vendor_bill_lines WHERE vendor_bill_id = ?').run(input.billId)
    clearDocumentLots(db, 'vendor_bill', input.billId)
    insertBillLines(input.billId, currencyCode, fxRateLockedAt, lines, totals, taxResolved)
  })()

  const afterShape = toVendorBillShape(readBillRow(input.billId) as VendorBillRow)
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'vendor_bill',
    entityId: input.billId,
    action: 'update',
    before: { ...toVendorBillShape(before), lines: beforeLines },
    after: { ...afterShape, lines: getVendorBillLines(input.billId) },
  })
  return afterShape
}

/**
 * Soft-delete a DRAFT vendor bill. A linked PO goes back to `confirmed`
 * (when no other live bill references it) and the link is cleared.
 */
export function deleteVendorBill(billId: string): void {
  const db = getDb()
  const before = readBillRow(billId)
  if (!before || before.deleted_at !== null) throw new Error(`vendor_bill_not_found: ${billId}`)
  if (before.status !== 'draft') throw new Error(`not_draft: vendor bill is ${before.status}`)
  const lines = getVendorBillLines(billId)
  const now = nowUtc()
  db.transaction(() => {
    guardedUpdate(
      `UPDATE vendor_bills SET deleted_at = ?, purchase_order_id = NULL, updated_at = ?
       WHERE id = ? AND status = 'draft' AND deleted_at IS NULL`,
      [now, now, billId],
      'vendor_bill',
      billId
    )
    if (before.purchase_order_id) releasePurchaseOrder(before.purchase_order_id, billId, now)
    clearDocumentLots(db, 'vendor_bill', billId)
    releaseReceipt(billId, now)
    db.prepare('UPDATE vendor_bills SET goods_receipt_id = NULL WHERE id = ?').run(billId)
  })()
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'vendor_bill',
    entityId: billId,
    action: 'delete',
    before: { ...toVendorBillShape(before), lines },
  })
}

export function getVendorBill(id: string): VendorBill | null {
  const row = readBillRow(id)
  if (!row || row.deleted_at !== null) return null
  return toVendorBillShape(row)
}

/** List bills (newest first) with optional filters; soft-deleted rows excluded. */
export function listVendorBills(options: PurchasingListOptions): VendorBill[] {
  const f = buildDocFilter(toDocFilter(options), {
    partyColumn: 'supplier_id',
    hasDue: true,
    now: nowUtc(),
  })
  const where = ['d.deleted_at IS NULL', ...f.where].join(' AND ')
  const rows = getDb()
    .prepare(
      `SELECT ${BILL_SELECT} FROM ${BILL_FROM} WHERE ${where} ORDER BY d.created_at DESC LIMIT ? OFFSET ?`
    )
    .all(...f.params, options.limit ?? UNLIMITED_ROWS, options.offset ?? 0) as VendorBillRow[]
  return rows.map(toVendorBillShape)
}

/** Posted bills of a supplier with balanceDue > 0, oldest due first. */
export function listOpenBills(supplierId: string): VendorBill[] {
  const rows = getDb()
    .prepare(
      `SELECT ${BILL_SELECT} FROM ${BILL_FROM}
       WHERE d.supplier_id = ? AND d.deleted_at IS NULL AND d.status = 'posted'
       ORDER BY coalesce(d.due_at_utc, d.created_at) ASC, d.created_at ASC`
    )
    .all(supplierId) as VendorBillRow[]
  return rows.map(toVendorBillShape).filter((b) => toDecimal(b.balanceDue).gt(0))
}

export function getVendorBillLines(billId: string): VendorBillLine[] {
  const rows = getDb()
    .prepare(
      `SELECT ${LINE_COLUMNS} FROM vendor_bill_lines WHERE vendor_bill_id = ? ORDER BY rowid ASC`
    )
    .all(billId) as VendorBillLineRow[]
  return rows.map(toLineShape)
}

/**
 * Post a vendor bill. One transaction: re-check draft + period, RECEIVE
 * stock for every line at the BASE-currency unit cost
 * (unit_cost × fx_rate_locked, 4 dp), post Dr Inventory (exactly the
 * received stock value) / Dr PPN Masukan / Cr AP, and flip the status
 * with a `WHERE status = 'draft'` guard. Any failure rolls back
 * EVERYTHING (bill stays draft, no partial receive).
 */
export function postVendorBill(input: {
  billId: string
  postedByUserId: string | null
}): VendorBill {
  const db = getDb()
  const actor = actorOr(input.postedByUserId)
  const before = readBillRow(input.billId)
  if (!before || before.deleted_at !== null) {
    throw new Error(`vendor_bill_not_found: ${input.billId}`)
  }
  if (before.status !== 'draft') throw new InvalidStatusTransitionError(before.status, 'posted')

  const lines = db
    .prepare(`SELECT ${LINE_COLUMNS} FROM vendor_bill_lines WHERE vendor_bill_id = ?`)
    .all(input.billId) as VendorBillLineRow[]
  if (lines.length === 0) throw new Error('vendor_bill_has_no_lines')

  const warehouse = { id: defaultWarehouseId() }
  const now = nowUtc()
  // GL entry and stock receipt carry the bill date (see postInvoice).
  const docTs = before.issued_at_utc ?? now
  const receipt = receiptOf(input.billId)
  const taxSplits = billTaxSplits(before, lines)
  const lotAllocations = new Map<string, NonNullable<ReturnType<typeof resolveInboundLots>>>()
  if (!receipt) {
    for (const line of lines) {
      if (isServiceItem(line.item_id)) continue
      const allocation = resolveInboundLots({
        itemId: line.item_id,
        warehouseId: warehouse.id,
        qty: line.qty,
        lots: documentLineLots(db, 'vendor_bill', input.billId, line.id),
      })
      if (allocation !== null) lotAllocations.set(line.id, allocation)
    }
  }

  db.transaction(() => {
    assertPeriodOpen(docTs)
    let inventoryBase = new Decimal(0)
    // A goods receipt's bill: the stock already arrived (Dr Persediaan /
    // Cr 2150); the bill clears 2150, a price difference goes to 5300.
    let priceVariance = new Decimal(0)
    if (receipt) {
      inventoryBase = receivedValue(receipt, lines)
      const billed = lines
        .filter((l) => !isServiceItem(l.item_id))
        .reduce(
          (s, l) =>
            s.plus(
              toBase(money(toDecimal(l.qty).mul(toDecimal(l.unit_cost))), before.fx_rate_locked)
            ),
          new Decimal(0)
        )
      priceVariance = billed.minus(inventoryBase)
    }
    // Service / expense lines: no stock, the cost goes to the item's
    // expense account (base and document-currency amounts per account).
    const expenses = new Map<string, { base: Decimal; original: Decimal }>()
    for (const line of lines) {
      if (isServiceItem(line.item_id)) {
        const accountId = expenseAccountForItem(line.item_id)
        const amount = toDecimal(line.qty).mul(toDecimal(line.unit_cost))
        const prev = expenses.get(accountId) ?? { base: new Decimal(0), original: new Decimal(0) }
        expenses.set(accountId, {
          base: prev.base.plus(toBase(money(amount), before.fx_rate_locked)),
          original: prev.original.plus(amount),
        })
        continue
      }
      if (receipt) continue
      const unitCostBase = toBase(line.unit_cost, before.fx_rate_locked)
      const allocation = lotAllocations.get(line.id)
      const movement = receiveStock({
        itemId: line.item_id,
        warehouseId: warehouse.id,
        qty: line.qty,
        unitCost: unitCostBase.toFixed(4),
        refType: 'vendor_bill',
        refId: input.billId,
        createdByUserId: actor,
        tsUtc: docTs,
        ...(allocation !== undefined ? { lotAllocation: allocation } : {}),
      })
      inventoryBase = inventoryBase.plus(
        toDecimal(movement.qtyIn).mul(toDecimal(movement.unitCost))
      )
    }
    guardedUpdate(
      "UPDATE vendor_bills SET status = 'posted', posted_at_utc = ?, updated_at = ? WHERE id = ? AND status = 'draft'",
      [now, now, input.billId],
      'vendor_bill',
      input.billId
    )
    postVendorBillJournal(input.billId, {
      subtotal: before.subtotal,
      taxAmount: before.tax_amount,
      total: before.total,
      currencyCode: before.currency_code,
      fxRateLocked: before.fx_rate_locked,
      inventoryBase: money(inventoryBase),
      ...(receipt
        ? {
            inventoryDebitCode: SYSTEM_ACCOUNT_CODES.receivedNotBilled,
            priceVariance: money(priceVariance),
          }
        : {}),
      expenses: [...expenses].map(([accountId, e]) => ({
        accountId,
        base: money(e.base),
        original: money(e.original),
      })),
      ...(taxSplits !== undefined ? { taxSplits } : {}),
      tsUtc: docTs,
      memo: `Vendor bill ${before.document_number ?? input.billId}`,
      postedByUserId: actor,
    })
  })()

  const afterShape = toVendorBillShape(readBillRow(input.billId) as VendorBillRow)
  audit({
    actorUserId: actor,
    entity: 'vendor_bill',
    entityId: input.billId,
    action: 'update',
    before: toVendorBillShape(before),
    after: afterShape,
  })
  return afterShape
}

/**
 * Void a posted bill. Rejected while any live payment or posted debit note
 * exists (void them first). One transaction: the received units leave at
 * their ORIGINAL receipt cost (from the bill's stock movements; the moving
 * average is recomputed — see `issueStock`'s `reverseAtUnitCost`), the GL
 * entry is reversed exactly, status → void.
 */
export function voidVendorBill(input: {
  billId: string
  voidedByUserId: string | null
}): VendorBill {
  const db = getDb()
  const actor = actorOr(input.voidedByUserId)
  const before = readBillRow(input.billId)
  if (!before || before.deleted_at !== null) {
    throw new Error(`vendor_bill_not_found: ${input.billId}`)
  }
  if (before.status === 'paid') throw new Error('cannot void a paid bill')
  if (before.status === 'void') return toVendorBillShape(before)
  if (before.status !== 'posted') throw new InvalidStatusTransitionError(before.status, 'void')
  const settlement = billSettlement(before)
  if (settlement.paid.gt(0)) {
    throw new Error('vendor_bill_has_payments: void the payments before voiding the bill')
  }
  if (settlement.debited.gt(0)) {
    throw new Error('vendor_bill_has_debit_notes: void the debit notes before voiding the bill')
  }

  const now = nowUtc()
  // Reverse on the original entry's date (see voidInvoice).
  const reverseTs = systemEntryTsUtc('vendor_bill', input.billId) ?? before.issued_at_utc ?? now

  db.transaction(() => {
    assertPeriodOpen(reverseTs)
    // A goods receipt's goods stay received: only the GL entry reverses
    // (back to 2150) and the receipt can be billed again. Its bill has no
    // stock movements of its own, so the loop below does nothing.
    releaseReceipt(input.billId, now)
    // Units leave the warehouse they were received into.
    const movements = db
      .prepare(
        `SELECT id, item_id, warehouse_id, qty_in, unit_cost FROM stock_movements
         WHERE ref_type = 'vendor_bill' AND ref_id = ? ORDER BY rowid ASC`
      )
      .all(input.billId) as Array<{
      id: string
      item_id: string
      warehouse_id: string
      qty_in: string
      unit_cost: string
    }>
    for (const m of movements) {
      const reversing = issueStock({
        itemId: m.item_id,
        warehouseId: m.warehouse_id,
        qty: m.qty_in,
        refType: 'vendor_bill_void',
        refId: input.billId,
        createdByUserId: actor,
        allowDeletedItem: true,
        reverseAtUnitCost: m.unit_cost,
        tsUtc: reverseTs,
      })
      reverseMovementLots(db, m.id, reversing.id)
    }
    reverseSystemEntries({
      refType: 'vendor_bill',
      refId: input.billId,
      tsUtc: reverseTs,
      memo: `Void vendor bill ${before.document_number ?? input.billId}`,
      postedByUserId: actor,
    })
    guardedUpdate(
      "UPDATE vendor_bills SET status = 'void', voided_at_utc = ?, updated_at = ? WHERE id = ? AND status = 'posted'",
      [now, now, input.billId],
      'vendor_bill',
      input.billId
    )
  })()

  const afterShape = toVendorBillShape(readBillRow(input.billId) as VendorBillRow)
  audit({
    actorUserId: actor,
    entity: 'vendor_bill',
    entityId: input.billId,
    action: 'update',
    before: toVendorBillShape(before),
    after: afterShape,
  })
  return afterShape
}

// ── Goods receipt (penerimaan barang) links ───────────────────────────────

/** The goods receipt a bill bills, if any. */
function receiptOf(billId: string): string | null {
  const row = getDb()
    .prepare('SELECT goods_receipt_id AS id FROM vendor_bills WHERE id = ?')
    .get(billId) as { id: string | null } | undefined
  return row?.id ?? null
}

/**
 * Value (base) a goods receipt put into stock, after checking the bill's
 * stock lines are exactly what was received (prices may differ).
 */
function receivedValue(goodsReceiptId: string, lines: VendorBillLineRow[]): Decimal {
  const received = getDb()
    .prepare('SELECT item_id, qty, unit_cost FROM goods_receipt_lines WHERE goods_receipt_id = ?')
    .all(goodsReceiptId) as Array<{ item_id: string; qty: string; unit_cost: string }>
  const want = new Map<string, Decimal>()
  let value = new Decimal(0)
  for (const r of received) {
    want.set(r.item_id, (want.get(r.item_id) ?? new Decimal(0)).plus(toDecimal(r.qty)))
    value = value.plus(toDecimal(r.qty).mul(toDecimal(r.unit_cost)))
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
      'bill_lines_differ_from_receipt: items and quantities must match the goods receipt'
    )
  }
  return value
}

/** A deleted / voided bill frees its goods receipt to be billed again. */
function releaseReceipt(billId: string, now: number): void {
  getDb()
    .prepare(
      `UPDATE goods_receipts SET status = 'received', bill_id = NULL, updated_at = ?
       WHERE bill_id = ? AND status = 'billed'`
    )
    .run(now, billId)
}

/** A PO with goods received is billed through its receipts, not directly. */
function assertNoReceipts(purchaseOrderId: string): void {
  const row = getDb()
    .prepare(
      `SELECT 1 FROM goods_receipts
       WHERE purchase_order_id = ? AND status IN ('received','billed') AND deleted_at IS NULL LIMIT 1`
    )
    .get(purchaseOrderId)
  if (row) {
    throw new Error('purchase_order_has_receipts: bill the order through its goods receipts')
  }
}

// ── Open balance: payments + debit notes (the ONE place) ──────────────────

function livePayments(billId: string, asOf?: number): PaymentRow[] {
  const db = getDb()
  if (asOf === undefined) {
    return db
      .prepare(
        `SELECT ${PAYMENT_COLUMNS} FROM payments_made WHERE applied_to_bill_id = ? AND voided_at_utc IS NULL`
      )
      .all(billId) as PaymentRow[]
  }
  return db
    .prepare(
      `SELECT ${PAYMENT_COLUMNS} FROM payments_made
       WHERE applied_to_bill_id = ? AND paid_at_utc <= ? AND (voided_at_utc IS NULL OR voided_at_utc > ?)`
    )
    .all(billId, asOf, asOf) as PaymentRow[]
}

function liveDebits(
  billId: string,
  asOf?: number
): Array<{ total: string; total_base: string | null; fx_rate_locked: string }> {
  const db = getDb()
  if (asOf === undefined) {
    return db
      .prepare(
        `SELECT total, total_base, fx_rate_locked FROM purchase_debit_notes
         WHERE bill_id = ? AND status = 'posted' AND deleted_at IS NULL`
      )
      .all(billId) as Array<{ total: string; total_base: string | null; fx_rate_locked: string }>
  }
  return db
    .prepare(
      `SELECT total, total_base, fx_rate_locked FROM purchase_debit_notes
       WHERE bill_id = ? AND deleted_at IS NULL AND status IN ('posted', 'void')
         AND posted_at_utc IS NOT NULL AND posted_at_utc <= ?
         AND (voided_at_utc IS NULL OR voided_at_utc > ?)`
    )
    .all(billId, asOf, asOf) as Array<{
    total: string
    total_base: string | null
    fx_rate_locked: string
  }>
}

function paymentBase(row: PaymentRow, rate: string): Decimal {
  return row.amount_base !== null ? toDecimal(row.amount_base) : toBase(row.amount, rate)
}

export interface BillSettlement {
  paid: Decimal
  debited: Decimal
  paidBase: Decimal
  debitedBase: Decimal
}

/**
 * THE bill settlement computation: Σ live payments + Σ posted debit notes
 * applied to the bill (bill currency + booked base). `asOf` restricts to
 * events effective at that moment (aging).
 */
export function billSettlement(
  row: { id: string; fx_rate_locked: string },
  asOf?: number
): BillSettlement {
  let paid = new Decimal(0)
  let paidBase = new Decimal(0)
  for (const p of livePayments(row.id, asOf)) {
    paid = paid.plus(toDecimal(p.amount))
    paidBase = paidBase.plus(paymentBase(p, row.fx_rate_locked))
  }
  let debited = new Decimal(0)
  let debitedBase = new Decimal(0)
  for (const d of liveDebits(row.id, asOf)) {
    debited = debited.plus(toDecimal(d.total))
    debitedBase = debitedBase.plus(
      d.total_base !== null ? toDecimal(d.total_base) : toBase(d.total, d.fx_rate_locked)
    )
  }
  return { paid, debited, paidBase, debitedBase }
}

/** posted ↔ paid re-sync after a settlement change (inside the caller's tx). */
export function syncBillPaidStatus(billId: string, now: number): void {
  const row = readBillRow(billId)
  if (!row || (row.status !== 'posted' && row.status !== 'paid')) return
  const s = billSettlement(row)
  const settled = s.paid.plus(s.debited).gte(toDecimal(row.total))
  if (settled && row.status === 'posted') {
    guardedUpdate(
      "UPDATE vendor_bills SET status = 'paid', updated_at = ? WHERE id = ? AND status = 'posted'",
      [now, billId],
      'vendor_bill',
      billId
    )
  } else if (!settled && row.status === 'paid') {
    guardedUpdate(
      "UPDATE vendor_bills SET status = 'posted', updated_at = ? WHERE id = ? AND status = 'paid'",
      [now, billId],
      'vendor_bill',
      billId
    )
  }
}

/**
 * AP base amount of a posted bill exactly as the GL booked it:
 * Σ qty × base unit cost (inventory) + PPN in base. Legacy bills
 * without movements fall back to total × rate.
 */
export function billApBase(row: VendorBillRow): Decimal {
  const movements = getDb()
    .prepare(
      "SELECT qty_in, unit_cost FROM stock_movements WHERE ref_type = 'vendor_bill' AND ref_id = ?"
    )
    .all(row.id) as Array<{ qty_in: string; unit_cost: string }>
  if (movements.length === 0) return toBase(row.total, row.fx_rate_locked)
  let inv = new Decimal(0)
  for (const m of movements) inv = inv.plus(toDecimal(m.qty_in).mul(toDecimal(m.unit_cost)))
  return inv
    .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
    .plus(toBase(row.tax_amount, row.fx_rate_locked))
}

// ── Payments ───────────────────────────────────────────────────────────────

interface PaymentOptions {
  amount: Decimal
  paidAt: number
  method: string | null
  reference: string | null
  cashAccountCode: string | null
  actor: string | null
}

/** Apply one payment to a bill INSIDE the caller's transaction. */
function applyPaymentInTx(bill: VendorBillRow, o: PaymentOptions): string {
  const db = getDb()
  assertPeriodOpen(o.paidAt)
  const cashAccountId = resolveCashAccountId(o.cashAccountCode, o.method)
  const s = billSettlement(bill)
  const openBalance = toDecimal(bill.total).minus(s.paid).minus(s.debited)
  if (o.amount.gt(openBalance)) {
    throw new OverpaymentError(money(o.amount), money(Decimal.max(openBalance, 0)))
  }
  const isFinal = o.amount.equals(openBalance)
  let amountBase = isFinal
    ? billApBase(bill).minus(s.paidBase).minus(s.debitedBase)
    : toBase(o.amount, bill.fx_rate_locked)
  if (amountBase.lte(0)) amountBase = toBase(o.amount, bill.fx_rate_locked)

  const id = nanoid()
  db.prepare(
    `INSERT INTO payments_made
       (id, supplier_id, currency_code, amount, amount_base, applied_to_bill_id, paid_at_utc, method, reference, cash_account_code, created_by_user_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    bill.supplier_id,
    bill.currency_code,
    money(o.amount),
    money(amountBase),
    bill.id,
    o.paidAt,
    o.method,
    o.reference,
    o.cashAccountCode,
    o.actor,
    nowUtc()
  )

  postBaseJournal({
    refType: 'payment_made',
    refId: id,
    tsUtc: o.paidAt,
    memo: `Payment for bill ${bill.document_number ?? bill.id}`,
    postedByUserId: o.actor,
    currencyCode: bill.currency_code,
    fxRateLocked: bill.fx_rate_locked,
    lines: [
      {
        accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.ap),
        side: 'debit',
        base: amountBase,
        original: o.amount,
      },
      { accountId: cashAccountId, side: 'credit', base: amountBase, original: o.amount },
    ],
  })

  if (isFinal && bill.status === 'posted') {
    guardedUpdate(
      "UPDATE vendor_bills SET status = 'paid', updated_at = ? WHERE id = ? AND status = 'posted'",
      [nowUtc(), bill.id],
      'vendor_bill',
      bill.id
    )
  }
  return id
}

function requirePayableBill(billId: string, supplierId: string): VendorBillRow {
  const bill = readBillRow(billId)
  if (!bill || bill.deleted_at !== null) throw new Error(`vendor_bill_not_found: ${billId}`)
  if (bill.status !== 'posted' && bill.status !== 'paid') {
    throw new Error(`vendor_bill_not_posted: cannot pay a ${bill.status} bill`)
  }
  if (supplierId !== bill.supplier_id) {
    throw new Error('payment_supplier_mismatch: payment supplier differs from the bill supplier')
  }
  return bill
}

function readPayment(id: string): PaymentMade {
  return toPaymentShape(
    getDb()
      .prepare(`SELECT ${PAYMENT_COLUMNS} FROM payments_made WHERE id = ?`)
      .get(id) as PaymentRow
  )
}

/**
 * Record a payment against a bill. Same currency + supplier as the bill
 * required; overpayment rejected. `paidAtUtc` (default now) dates the GL
 * entry and is period-locked; `cashAccountCode` ('1100' | '1110') picks
 * the credit account (default: derived from `method`).
 */
export function recordPaymentMade(input: {
  supplierId: string
  billId: string
  amount: string
  currencyCode: string
  method?: string
  reference?: string
  paidAtUtc?: number
  cashAccountCode?: string
  paidByUserId: string | null
}): PaymentMade {
  const db = getDb()
  const actor = actorOr(input.paidByUserId)
  const bill = requirePayableBill(input.billId, input.supplierId)
  if (input.currencyCode !== bill.currency_code) {
    throw new Error(
      `payment_currency_mismatch: payment ${input.currencyCode} differs from bill ${bill.currency_code}`
    )
  }
  const amount = parsePositiveAmount(input.amount)

  let id = ''
  db.transaction(() => {
    id = applyPaymentInTx(readBillRow(input.billId) as VendorBillRow, {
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
    entity: 'payment_made',
    entityId: id,
    action: 'create',
    after: shape,
  })
  return shape
}

/**
 * Record ONE supplier payment split across several bills in a single
 * transaction (all-or-nothing); one `payments_made` row + GL entry per
 * allocation, each in its bill's currency.
 */
export function recordSupplierPayment(input: {
  supplierId: string
  paidAtUtc: number
  cashAccountCode: string
  method?: string | undefined
  reference?: string | undefined
  allocations: Array<{ billId: string; amount: string }>
  paidByUserId?: string | null
}): { payments: PaymentMade[]; vendorBills: VendorBill[] } {
  const db = getDb()
  const actor = actorOr(input.paidByUserId ?? null)
  if (input.allocations.length === 0) throw new Error('payment_has_no_allocations')
  const seen = new Set<string>()
  for (const a of input.allocations) {
    if (seen.has(a.billId)) throw new Error(`duplicate_allocation: ${a.billId}`)
    seen.add(a.billId)
  }
  const ids: string[] = []
  db.transaction(() => {
    requireActiveSupplier(input.supplierId)
    for (const a of input.allocations) {
      const bill = requirePayableBill(a.billId, input.supplierId)
      ids.push(
        applyPaymentInTx(bill, {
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
      entity: 'payment_made',
      entityId: p.id,
      action: 'create',
      after: p,
    })
  }
  const vendorBills = input.allocations.map((a) =>
    toVendorBillShape(readBillRow(a.billId) as VendorBillRow)
  )
  return { payments, vendorBills }
}

/**
 * Void a supplier payment: reversing GL (Dr Cash/Bank / Cr AP), stamp
 * `voided_at_utc`, re-open a 'paid' bill to 'posted' (unless debit notes
 * still settle it).
 */
export function voidPaymentMade(input: { paymentId: string; voidedByUserId: string | null }): {
  payment: PaymentMade
  vendorBill: VendorBill
} {
  const db = getDb()
  const actor = actorOr(input.voidedByUserId)
  const before = db
    .prepare(`SELECT ${PAYMENT_COLUMNS} FROM payments_made WHERE id = ?`)
    .get(input.paymentId) as PaymentRow | undefined
  if (!before) throw new Error(`payment_not_found: ${input.paymentId}`)
  if (before.voided_at_utc !== null) throw new Error('payment_already_voided')
  const bill = readBillRow(before.applied_to_bill_id)
  if (!bill) throw new Error(`vendor_bill_not_found: ${before.applied_to_bill_id}`)
  if (bill.status !== 'posted' && bill.status !== 'paid') {
    throw new InvalidStatusTransitionError(bill.status, 'posted')
  }

  const now = nowUtc()
  // Reverse on the payment's own entry date (see voidVendorBill).
  const reverseTs = systemEntryTsUtc('payment_made', input.paymentId) ?? before.paid_at_utc
  db.transaction(() => {
    assertPeriodOpen(reverseTs)
    reverseSystemEntries({
      refType: 'payment_made',
      refId: input.paymentId,
      tsUtc: reverseTs,
      memo: `Void payment ${input.paymentId}`,
      postedByUserId: actor,
    })
    guardedUpdate(
      'UPDATE payments_made SET voided_at_utc = ? WHERE id = ? AND voided_at_utc IS NULL',
      [now, input.paymentId],
      'payment_made',
      input.paymentId
    )
    syncBillPaidStatus(bill.id, now)
  })()

  const payment = readPayment(input.paymentId)
  audit({
    actorUserId: actor,
    entity: 'payment_made',
    entityId: input.paymentId,
    action: 'update',
    before: toPaymentShape(before),
    after: payment,
  })
  return { payment, vendorBill: toVendorBillShape(readBillRow(bill.id) as VendorBillRow) }
}

export function listBillPayments(billId: string): PaymentMade[] {
  return (
    getDb()
      .prepare(
        `SELECT ${PAYMENT_COLUMNS} FROM payments_made WHERE applied_to_bill_id = ? ORDER BY paid_at_utc ASC, rowid ASC`
      )
      .all(billId) as PaymentRow[]
  ).map(toPaymentShape)
}

/** Per-bill payment summary (total, paid, open). */
export interface BillSummary {
  billId: string
  total: string
  totalPaid: string
  openBalance: string
  status: VendorBillStatus
}

export function getBillSummary(billId: string): BillSummary {
  const bill = getVendorBill(billId)
  if (!bill) throw new Error(`vendor_bill_not_found: ${billId}`)
  return {
    billId,
    total: bill.total,
    totalPaid: bill.amountPaid,
    openBalance: bill.balanceDue,
    status: bill.status,
  }
}

// ── AP aging ───────────────────────────────────────────────────────────────

/** AP aging result: open balance (BASE currency) bucketed by days past due. */
export type APAging = AgingReport

/**
 * AP aging as of `asOf` (default now), base currency. Delegates to the
 * single GL-based core (`accounting/service.ts#getAPAgingsFromJournal`,
 * which nets bill, payment and debit-note entries on the AP account) so
 * every screen agrees. `current` = not yet due.
 */
export function getAPAgings(input: { asOf?: number }): APAging {
  return getAPAgingsFromJournal({ asOf: input.asOf ?? nowUtc() })
}

// ── PDF stub ───────────────────────────────────────────────────────────────

export interface GenerateBillPdfResult {
  ok: true
  path: string
}

export interface GenerateBillPdfError {
  ok: false
  reason: string
}

export type GenerateBillPdfResponse = GenerateBillPdfResult | GenerateBillPdfError

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Generate a printable HTML for a vendor bill and write it to
 * `userData/exports/vendor-bill-{id}.html`, returning the absolute path.
 * All interpolated values are HTML-escaped.
 */
export function generateBillPdf(billId: string, userDataPath: string): GenerateBillPdfResponse {
  const bill = getVendorBill(billId)
  if (!bill) return { ok: false, reason: `vendor_bill_not_found: ${billId}` }

  const lines = getVendorBillLines(billId)
  const supplier = getDb()
    .prepare('SELECT code, name FROM suppliers WHERE id = ?')
    .get(bill.supplierId) as { code: string; name: string } | undefined

  const rows = lines
    .map(
      (l) => `<tr>
        <td>${esc(l.itemId)}</td>
        <td>${esc(l.qty)}</td>
        <td>${esc(l.unitCost)}</td>
        <td>${esc(l.taxRate)}</td>
        <td style="text-align:right">${esc(l.lineTotal)}</td>
      </tr>`
    )
    .join('\n')

  const title = bill.documentNumber ?? bill.id
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Vendor Bill ${esc(title)}</title>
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
<h1>Vendor Bill</h1>
<div class="muted">${esc(title)}</div>
<div>Supplier: ${esc(supplier?.name ?? bill.supplierId)} (${esc(supplier?.code ?? '')})</div>
<div>Currency: ${esc(bill.currencyCode)} · FX locked: ${esc(bill.fxRateLocked)} @ ${esc(bill.fxRateLockedAt ?? '-')}</div>
<div>Status: ${esc(bill.status)} · Due: ${esc(bill.dueAtUtc ?? '-')}</div>
<table>
<thead><tr><th>Item</th><th>Qty</th><th>Unit</th><th>Tax %</th><th style="text-align:right">Total</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
<div class="totals">
  <div>Subtotal: ${esc(bill.subtotal)}</div>
  <div>Tax: ${esc(bill.taxAmount)}</div>
  <div><strong>Total: ${esc(bill.total)}</strong></div>
</div>
</body>
</html>`

  const dir = companyExportsDir(userDataPath)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `vendor-bill-${bill.id}.html`)
  writeFileSync(path, html, 'utf8')
  return { ok: true, path }
}
