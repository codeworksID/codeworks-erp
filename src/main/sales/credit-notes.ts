/**
 * Sales credit notes (Nota Kredit / Retur Penjualan).
 *
 * A credit note is raised either FROM a posted invoice (lines picked from
 * it; qty ≤ remaining returnable qty per item; price + tax rate copied
 * from the invoice line; same currency + locked rate) or STANDALONE (a
 * customer-level credit with free lines).
 *
 * Lifecycle: draft → posted → void (a draft may also be voided directly).
 *
 * Posting (ONE transaction, dated and period-locked at `issued_at_utc`):
 *   Dr 4200 Retur Penjualan   = AR credit − PPN
 *   Dr 2200 PPN Keluaran      = tax (base)
 *   Cr 1200 Piutang Usaha     = total (base, at the invoice's locked rate;
 *                               a note that settles the invoice clears the
 *                               exact remaining AR base)
 *   restock lines → stock back in at the ORIGINAL issue cost (standalone:
 *   the current moving average / item default cost):
 *   Dr 1300 Persediaan / Cr 5100 HPP.
 * The applied invoice's open balance drops (see `invoiceSettlement`); a
 * fully settled invoice flips to 'paid'.
 *
 * Voiding a posted note reverses the GL entry exactly, issues the
 * restocked units back out at the same cost, and re-opens the invoice.
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import {
  assertPeriodOpen,
  requireSystemAccount,
  reverseSystemEntries,
  SYSTEM_ACCOUNT_CODES,
  systemEntryTsUtc,
} from '../accounting/service'
import { computeDocumentTotals, money } from '../accounting/tax'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { UNLIMITED_ROWS } from '../db/list-limit'
import { resolveLockedRate, toBase, toDecimal } from '../fx/rates'
import { isServiceItem, issueStock, receiveStock, requireSellableItem } from '../inventory/service'
import { requireActiveCustomer } from '../masters/service'
import { baseCurrency, taxRounding } from '../region/service'
import { allocateSequence } from '../sequences/service'
import { documentLineLots } from '../stock/document-lots'
import { resolveInboundLots, reverseMovementLots } from '../stock/lots'
import { type BaseGlLine, defaultWarehouseId, postBaseJournal } from './gl'
import {
  guardedUpdate,
  InvalidStatusTransitionError,
  invoiceSettlement,
  issuedCostByItem,
  readInvoiceRow,
  resolveDocumentTaxCodes,
  syncInvoicePaidStatus,
} from './service'

/** The returns contra-revenue account (B2 seeds it; created lazily). */
export const SALES_RETURNS_ACCOUNT_CODE = '4200'

export type CreditNoteStatus = 'draft' | 'posted' | 'void'

export interface CreditNote {
  id: string
  documentNumber: string | null
  customerId: string
  customerName: string | null
  /** Source invoice (null = standalone credit note). */
  invoiceId: string | null
  invoiceDocumentNumber: string | null
  currencyCode: string
  fxRateLocked: string
  subtotal: string
  taxAmount: string
  /** True when the line prices include tax (design D5; only when true). */
  pricesIncludeTax?: boolean
  total: string
  /** Base (IDR) amount credited to AR; null while draft. */
  totalBase: string | null
  status: CreditNoteStatus
  reason: string | null
  issuedAtUtc: number | null
  postedAtUtc: number | null
  voidedAtUtc: number | null
  createdAt: number
  updatedAt: number
}

export interface CreditNoteLine {
  id: string
  creditNoteId: string
  itemId: string | null
  description: string
  qty: string
  unitPrice: string
  taxRate: string
  lineSubtotal: string
  lineTax: string
  restock: boolean
}

export interface CreditNoteLineInput {
  itemId?: string | undefined
  description?: string | undefined
  qty: string
  /** Required for standalone notes; ignored (copied) for invoice-based ones. */
  unitPrice?: string | undefined
  taxRate?: string | undefined
  /** Tax code id (design D5; when set, the code's rate wins). */
  taxCodeId?: string | undefined
  /** Put the goods back into stock (default: true when an item is given). */
  restock?: boolean | undefined
}

/** What can still be returned from an invoice, per item. */
export interface ReturnableLine {
  itemId: string
  itemName: string | null
  unitPrice: string
  taxRate: string
  /** Tax code the invoice line used (design D5; absent when none). */
  taxCodeId?: string | undefined
  invoicedQty: string
  returnedQty: string
  returnableQty: string
}

interface CreditNoteRow {
  id: string
  document_number: string | null
  customer_id: string
  customer_name: string | null
  invoice_id: string | null
  invoice_document_number: string | null
  currency_code: string
  fx_rate_locked: string
  subtotal: string
  tax_amount: string
  prices_include_tax: number
  total: string
  total_base: string | null
  status: string
  reason: string | null
  issued_at_utc: number | null
  posted_at_utc: number | null
  voided_at_utc: number | null
  deleted_at: number | null
  created_at: number
  updated_at: number
}

interface CreditNoteLineRow {
  id: string
  credit_note_id: string
  item_id: string | null
  description: string
  qty: string
  unit_price: string
  tax_rate: string
  tax_code_id: string | null
  line_subtotal: string
  line_tax: string
  restock: number
}

const SELECT = `d.id, d.document_number, d.customer_id, p.name AS customer_name, d.invoice_id,
  i.document_number AS invoice_document_number, d.currency_code, d.fx_rate_locked, d.subtotal,
  d.tax_amount, d.prices_include_tax, d.total, d.total_base, d.status, d.reason, d.issued_at_utc, d.posted_at_utc,
  d.voided_at_utc, d.deleted_at, d.created_at, d.updated_at`
const FROM = `sales_credit_notes d
  LEFT JOIN customers p ON p.id = d.customer_id
  LEFT JOIN sales_invoices i ON i.id = d.invoice_id`
const LINE_COLUMNS =
  'id, credit_note_id, item_id, description, qty, unit_price, tax_rate, tax_code_id, line_subtotal, line_tax, restock'

function nowUtc(): number {
  return Math.floor(Date.now() / 1000)
}

function toShape(r: CreditNoteRow): CreditNote {
  return {
    id: r.id,
    documentNumber: r.document_number,
    customerId: r.customer_id,
    customerName: r.customer_name,
    invoiceId: r.invoice_id,
    invoiceDocumentNumber: r.invoice_document_number,
    currencyCode: r.currency_code,
    fxRateLocked: r.fx_rate_locked,
    subtotal: r.subtotal,
    taxAmount: r.tax_amount,
    ...(r.prices_include_tax === 1 ? { pricesIncludeTax: true } : {}),
    total: r.total,
    totalBase: r.total_base,
    status: r.status as CreditNoteStatus,
    reason: r.reason,
    issuedAtUtc: r.issued_at_utc,
    postedAtUtc: r.posted_at_utc,
    voidedAtUtc: r.voided_at_utc,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function toLineShape(r: CreditNoteLineRow): CreditNoteLine {
  return {
    id: r.id,
    creditNoteId: r.credit_note_id,
    itemId: r.item_id,
    description: r.description,
    qty: r.qty,
    unitPrice: r.unit_price,
    taxRate: r.tax_rate,
    ...(r.tax_code_id !== null ? { taxCodeId: r.tax_code_id } : {}),
    lineSubtotal: r.line_subtotal,
    lineTax: r.line_tax,
    restock: r.restock === 1,
  }
}

function readRow(id: string): CreditNoteRow | undefined {
  return getDb().prepare(`SELECT ${SELECT} FROM ${FROM} WHERE d.id = ?`).get(id) as
    | CreditNoteRow
    | undefined
}

function readLines(id: string): CreditNoteLineRow[] {
  return getDb()
    .prepare(
      `SELECT ${LINE_COLUMNS} FROM sales_credit_note_lines WHERE credit_note_id = ? ORDER BY rowid ASC`
    )
    .all(id) as CreditNoteLineRow[]
}

/** Σ qty per item already on live (draft/posted) credit notes of an invoice. */
function returnedQtyByItem(invoiceId: string, excludeNoteId?: string): Map<string, Decimal> {
  const rows = getDb()
    .prepare(
      `SELECT l.item_id, l.qty FROM sales_credit_note_lines l
       JOIN sales_credit_notes n ON n.id = l.credit_note_id
       WHERE n.invoice_id = ? AND n.deleted_at IS NULL AND n.status IN ('draft', 'posted')
         AND n.id <> ? AND l.item_id IS NOT NULL`
    )
    .all(invoiceId, excludeNoteId ?? '') as Array<{ item_id: string; qty: string }>
  const out = new Map<string, Decimal>()
  for (const r of rows)
    out.set(r.item_id, (out.get(r.item_id) ?? new Decimal(0)).plus(toDecimal(r.qty)))
  return out
}

/** Per-item returnable quantities of a posted invoice (for the return picker). */
export function getReturnableLines(invoiceId: string): ReturnableLine[] {
  const inv = readInvoiceRow(invoiceId)
  if (!inv || inv.deleted_at !== null) throw new Error(`invoice_not_found: ${invoiceId}`)
  const lines = getDb()
    .prepare(
      `SELECT l.item_id, it.name AS item_name, l.qty, l.unit_price, l.tax_rate, l.tax_code_id
       FROM sales_invoice_lines l LEFT JOIN items it ON it.id = l.item_id
       WHERE l.sales_invoice_id = ? ORDER BY l.rowid ASC`
    )
    .all(invoiceId) as Array<{
    item_id: string
    item_name: string | null
    qty: string
    unit_price: string
    tax_rate: string
    tax_code_id: string | null
  }>
  const returned = returnedQtyByItem(invoiceId)
  const byItem = new Map<string, ReturnableLine & { _inv: Decimal }>()
  for (const l of lines) {
    const prev = byItem.get(l.item_id)
    if (prev) {
      prev._inv = prev._inv.plus(toDecimal(l.qty))
      continue
    }
    byItem.set(l.item_id, {
      itemId: l.item_id,
      itemName: l.item_name,
      unitPrice: l.unit_price,
      taxRate: l.tax_rate,
      ...(l.tax_code_id !== null ? { taxCodeId: l.tax_code_id } : {}),
      invoicedQty: '0',
      returnedQty: '0',
      returnableQty: '0',
      _inv: toDecimal(l.qty),
    })
  }
  return [...byItem.values()].map(({ _inv, ...r }) => {
    const ret = returned.get(r.itemId) ?? new Decimal(0)
    const left = Decimal.max(_inv.minus(ret), 0)
    return { ...r, invoicedQty: money(_inv), returnedQty: money(ret), returnableQty: money(left) }
  })
}

interface ResolvedLine {
  itemId: string | null
  description: string
  qty: string
  unitPrice: string
  taxRate: string
  taxCodeId: string | null | undefined
  restock: boolean
}

/** Validate invoice-based lines against the remaining returnable qty. */
function resolveInvoiceLines(
  invoiceId: string,
  lines: CreditNoteLineInput[],
  excludeNoteId?: string
): ResolvedLine[] {
  const returnable = new Map(getReturnableLines(invoiceId).map((r) => [r.itemId, r] as const))
  // Recompute availability excluding the note being (re)validated.
  if (excludeNoteId) {
    const returned = returnedQtyByItem(invoiceId, excludeNoteId)
    for (const [itemId, r] of returnable) {
      const left = Decimal.max(toDecimal(r.invoicedQty).minus(returned.get(itemId) ?? 0), 0)
      returnable.set(itemId, { ...r, returnableQty: money(left) })
    }
  }
  const requested = new Map<string, Decimal>()
  return lines.map((l) => {
    if (!l.itemId)
      throw new Error('credit_note_line_item_required: invoice-based lines need itemId')
    const src = returnable.get(l.itemId)
    if (!src) throw new Error(`credit_note_item_not_on_invoice: ${l.itemId}`)
    const qty = toDecimal(l.qty)
    if (!qty.isFinite() || qty.lte(0)) throw new Error(`invalid_qty: ${l.qty}`)
    const total = (requested.get(l.itemId) ?? new Decimal(0)).plus(qty)
    requested.set(l.itemId, total)
    if (total.gt(toDecimal(src.returnableQty))) {
      throw new Error(
        `credit_note_qty_exceeds_returnable: item ${l.itemId} requested ${money(total)} > returnable ${src.returnableQty}`
      )
    }
    return {
      itemId: l.itemId,
      description: l.description ?? src.itemName ?? '',
      qty: money(qty),
      unitPrice: src.unitPrice,
      taxRate: src.taxRate,
      taxCodeId: l.taxCodeId ?? src.taxCodeId,
      restock: l.restock ?? true,
    }
  })
}

function resolveStandaloneLines(lines: CreditNoteLineInput[]): ResolvedLine[] {
  return lines.map((l) => {
    if (l.unitPrice === undefined) throw new Error('credit_note_unit_price_required')
    if (l.itemId) requireSellableItem(l.itemId)
    const restock = l.restock ?? Boolean(l.itemId)
    if (restock && !l.itemId) throw new Error('credit_note_restock_needs_item')
    return {
      itemId: l.itemId ?? null,
      description: l.description ?? '',
      qty: l.qty,
      unitPrice: l.unitPrice,
      taxRate: l.taxRate ?? '0',
      taxCodeId: l.taxCodeId ?? null,
      restock,
    }
  })
}

/**
 * Create a DRAFT credit note. With `invoiceId`: the invoice must be
 * posted/paid; customer/currency/rate come from it; lines are validated
 * against the remaining returnable qty. Without: `customerId` +
 * `currencyCode` are required and every line needs `unitPrice`.
 */
export function createCreditNote(input: {
  invoiceId?: string | undefined
  customerId?: string | undefined
  currencyCode?: string | undefined
  fxRateLocked?: string | undefined
  issuedAtUtc?: number | undefined
  reason?: string | undefined
  pricesIncludeTax?: boolean | undefined
  lines: CreditNoteLineInput[]
}): CreditNote {
  const db = getDb()
  if (input.lines.length === 0) throw new Error('credit_note_has_no_lines')
  const id = nanoid()
  const now = nowUtc()
  const actor = getCurrentActorUserId()

  db.transaction(() => {
    let customerId: string
    let currencyCode: string
    let rate: string
    let lines: ResolvedLine[]
    if (input.invoiceId) {
      const inv = readInvoiceRow(input.invoiceId)
      if (!inv || inv.deleted_at !== null) throw new Error(`invoice_not_found: ${input.invoiceId}`)
      if (inv.status !== 'posted' && inv.status !== 'paid') {
        throw new Error(`invoice_not_posted: cannot return against a ${inv.status} invoice`)
      }
      if (input.customerId && input.customerId !== inv.customer_id) {
        throw new Error('credit_note_customer_mismatch: customer differs from the invoice')
      }
      customerId = inv.customer_id
      currencyCode = inv.currency_code
      rate = inv.fx_rate_locked
      lines = resolveInvoiceLines(input.invoiceId, input.lines)
    } else {
      if (!input.customerId) throw new Error('credit_note_customer_required')
      const c = requireActiveCustomer(input.customerId)
      customerId = input.customerId
      currencyCode = input.currencyCode ?? c.defaultCurrency
      rate = resolveLockedRate(currencyCode, input.fxRateLocked, now)
      lines = resolveStandaloneLines(input.lines)
    }
    const taxResolved = resolveDocumentTaxCodes(db, lines, 'sales')
    const totals = computeDocumentTotals(
      currencyCode,
      lines.map((l, i) => ({
        qty: l.qty,
        unitPrice: l.unitPrice,
        ...(taxResolved[i]?.taxKey !== undefined ? { taxKey: taxResolved[i]?.taxKey } : {}),
        taxRate: taxResolved[i]?.taxRate ?? l.taxRate,
      })),
      {
        pricesIncludeTax: input.pricesIncludeTax ?? false,
        rounding: taxRounding(),
        baseCurrency: baseCurrency(),
      }
    )
    const documentNumber = allocateSequence('sales_credit_note')
    db.prepare(
      `INSERT INTO sales_credit_notes
         (id, document_number, customer_id, invoice_id, currency_code, fx_rate_locked, subtotal, tax_amount, prices_include_tax, total,
          status, reason, issued_at_utc, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)`
    ).run(
      id,
      documentNumber,
      customerId,
      input.invoiceId ?? null,
      currencyCode,
      currencyCode === baseCurrency(db) ? '1' : rate,
      money(totals.subtotal),
      money(totals.taxAmount),
      input.pricesIncludeTax ? 1 : 0,
      money(totals.total),
      input.reason ?? null,
      input.issuedAtUtc ?? now,
      actor,
      now,
      now
    )
    const stmt = db.prepare(
      `INSERT INTO sales_credit_note_lines
         (id, credit_note_id, item_id, description, qty, unit_price, tax_rate, tax_code_id, line_subtotal, line_tax, restock)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    lines.forEach((l, i) => {
      const c = totals.lines[i] as (typeof totals.lines)[number]
      stmt.run(
        nanoid(),
        id,
        l.itemId,
        l.description,
        money(c.qty),
        money(c.unitPrice),
        c.taxRate.toString(),
        taxResolved[i]?.taxCodeId ?? null,
        money(c.subtotal),
        money(c.tax),
        l.restock ? 1 : 0
      )
    })
  })()

  const shape = toShape(readRow(id) as CreditNoteRow)
  audit({
    actorUserId: actor,
    entity: 'sales_credit_note',
    entityId: id,
    action: 'create',
    after: { ...shape, lines: readLines(id).map(toLineShape) },
  })
  return shape
}

/** Unit cost (base) at which a returned item goes back into stock. */
function restockUnitCost(invoiceId: string | null, itemId: string, warehouseId: string): string {
  if (invoiceId) {
    const agg = issuedCostByItem(invoiceId).get(itemId)
    if (agg?.qty.gt(0)) return agg.value.div(agg.qty).toFixed(4)
  }
  const level = getDb()
    .prepare('SELECT avg_cost FROM stock_levels WHERE item_id = ? AND warehouse_id = ?')
    .get(itemId, warehouseId) as { avg_cost: string } | undefined
  if (level && toDecimal(level.avg_cost).gt(0)) return toDecimal(level.avg_cost).toFixed(4)
  const item = getDb().prepare('SELECT default_cost FROM items WHERE id = ?').get(itemId) as
    | { default_cost: string }
    | undefined
  return toDecimal(item?.default_cost ?? '0').toFixed(4)
}

/** Post a draft credit note (see module header for the GL). */
export function postCreditNote(creditNoteId: string): CreditNote {
  const db = getDb()
  const actor = getCurrentActorUserId()
  const before = readRow(creditNoteId)
  if (!before || before.deleted_at !== null) {
    throw new Error(`credit_note_not_found: ${creditNoteId}`)
  }
  if (before.status !== 'draft') throw new InvalidStatusTransitionError(before.status, 'posted')
  const lines = readLines(creditNoteId)
  const now = nowUtc()
  // GL entry and restock carry the credit note date.
  const docTs = before.issued_at_utc ?? now

  db.transaction(() => {
    assertPeriodOpen(docTs)
    const rate = before.fx_rate_locked
    const total = toDecimal(before.total)
    let crBase = toBase(before.total, rate)
    if (before.invoice_id) {
      const inv = readInvoiceRow(before.invoice_id)
      if (!inv || inv.deleted_at !== null || (inv.status !== 'posted' && inv.status !== 'paid')) {
        throw new Error(`invoice_not_posted: credit note source invoice is not open`)
      }
      // Re-check returnable qty (other notes may have been posted since).
      resolveInvoiceLines(
        before.invoice_id,
        lines.map((l) => ({ itemId: l.item_id ?? undefined, qty: l.qty })),
        creditNoteId
      )
      const s = invoiceSettlement(inv)
      const docOpen = toDecimal(inv.total).minus(s.paid).minus(s.credited)
      if (total.equals(docOpen)) {
        const baseOpen = toBase(inv.total, inv.fx_rate_locked)
          .minus(s.paidBase)
          .minus(s.creditedBase)
        if (baseOpen.gt(0)) crBase = baseOpen
      }
    }
    const taxBase = Decimal.min(toBase(before.tax_amount, rate), crBase)
    const returnsBase = crBase.minus(taxBase)

    // Design D5: with tax codes, the tax debit splits per output account
    // (`outputAccountCode ?? '2200'`), one line per distinct account in
    // document currency, ordered by account code. No codes → today's
    // single 2200 debit.
    const taxDebitLines: BaseGlLine[] = []
    if (lines.some((l) => l.tax_code_id !== null)) {
      const perAccount = new Map<string, Decimal>()
      for (const l of lines) {
        let accountCode: string = SYSTEM_ACCOUNT_CODES.ppnKeluaran
        if (l.tax_code_id !== null) {
          const row = db
            .prepare('SELECT output_account_code FROM tax_codes WHERE id = ?')
            .get(l.tax_code_id) as { output_account_code: string | null } | undefined
          accountCode = row?.output_account_code ?? SYSTEM_ACCOUNT_CODES.ppnKeluaran
        }
        perAccount.set(
          accountCode,
          (perAccount.get(accountCode) ?? new Decimal(0)).plus(toDecimal(l.line_tax))
        )
      }
      for (const [accountCode, amount] of [...perAccount.entries()].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0
      )) {
        const base = Decimal.min(toBase(money(amount), rate), crBase)
        taxDebitLines.push({
          accountId: requireSystemAccount(accountCode),
          side: 'debit',
          base,
          original: amount,
        })
      }
    } else {
      taxDebitLines.push({
        accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.ppnKeluaran),
        side: 'debit',
        base: taxBase,
        original: toDecimal(before.tax_amount),
      })
    }

    const restockLots = new Map<string, NonNullable<ReturnType<typeof resolveInboundLots>>>()
    for (const l of lines) {
      if (l.restock !== 1 || !l.item_id || isServiceItem(l.item_id)) continue
      const issued = before.invoice_id
        ? issuedCostByItem(before.invoice_id).get(l.item_id)
        : undefined
      const warehouseId = issued?.warehouseId ?? defaultWarehouseId()
      const allocation = resolveInboundLots({
        itemId: l.item_id,
        warehouseId,
        qty: l.qty,
        lots: documentLineLots(db, 'sales_credit_note', creditNoteId, l.id),
      })
      if (allocation !== null) restockLots.set(l.id, allocation)
    }
    let inventoryBase = new Decimal(0)
    for (const l of lines) {
      // Services have nothing to put back on the shelf.
      if (l.restock !== 1 || !l.item_id || isServiceItem(l.item_id)) continue
      // Back into the warehouse the invoice issued from (else the default).
      const issued = before.invoice_id
        ? issuedCostByItem(before.invoice_id).get(l.item_id)
        : undefined
      const warehouseId = issued?.warehouseId ?? defaultWarehouseId()
      const unitCost = restockUnitCost(before.invoice_id, l.item_id, warehouseId)
      const allocation = restockLots.get(l.id)
      const m = receiveStock({
        itemId: l.item_id,
        warehouseId,
        qty: l.qty,
        unitCost,
        refType: 'sales_credit_note',
        refId: creditNoteId,
        createdByUserId: actor,
        allowDeletedItem: true,
        tsUtc: docTs,
        ...(allocation !== undefined ? { lotAllocation: allocation } : {}),
      })
      inventoryBase = inventoryBase.plus(toDecimal(m.qtyIn).mul(toDecimal(m.unitCost)))
    }
    inventoryBase = inventoryBase.toDecimalPlaces(4, Decimal.ROUND_HALF_UP)

    const gl: BaseGlLine[] = [
      {
        accountId: requireSystemAccount(SALES_RETURNS_ACCOUNT_CODE),
        side: 'debit',
        base: returnsBase,
        original: toDecimal(before.subtotal),
      },
      ...taxDebitLines,
      {
        accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.ar),
        side: 'credit',
        base: crBase,
        original: total,
      },
    ]
    if (inventoryBase.gt(0)) {
      gl.push(
        {
          accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.inventory),
          side: 'debit',
          base: inventoryBase,
          original: null,
        },
        {
          accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.cogs),
          side: 'credit',
          base: inventoryBase,
          original: null,
        }
      )
    }
    if (crBase.gt(0) || inventoryBase.gt(0)) {
      postBaseJournal({
        refType: 'sales_credit_note',
        refId: creditNoteId,
        tsUtc: docTs,
        memo: `Credit note ${before.document_number ?? creditNoteId}`,
        postedByUserId: actor,
        currencyCode: before.currency_code,
        fxRateLocked: rate,
        lines: gl,
      })
    }
    guardedUpdate(
      "UPDATE sales_credit_notes SET status = 'posted', posted_at_utc = ?, total_base = ?, updated_at = ? WHERE id = ? AND status = 'draft'",
      [now, money(crBase), now, creditNoteId],
      'sales_credit_note',
      creditNoteId
    )
    if (before.invoice_id) syncInvoicePaidStatus(before.invoice_id, now)
  })()

  const after = toShape(readRow(creditNoteId) as CreditNoteRow)
  audit({
    actorUserId: actor,
    entity: 'sales_credit_note',
    entityId: creditNoteId,
    action: 'update',
    before: toShape(before),
    after,
  })
  return after
}

/**
 * Void a credit note. Draft → void (nothing to reverse). Posted → reverse
 * the GL entry exactly, issue restocked units back out at their receipt
 * cost (fails with insufficient_stock if they were sold meanwhile), and
 * re-open the invoice when it is no longer fully settled.
 */
export function voidCreditNote(creditNoteId: string): CreditNote {
  const db = getDb()
  const actor = getCurrentActorUserId()
  const before = readRow(creditNoteId)
  if (!before || before.deleted_at !== null) {
    throw new Error(`credit_note_not_found: ${creditNoteId}`)
  }
  if (before.status === 'void') return toShape(before)
  const now = nowUtc()

  db.transaction(() => {
    if (before.status === 'draft') {
      guardedUpdate(
        "UPDATE sales_credit_notes SET status = 'void', voided_at_utc = ?, updated_at = ? WHERE id = ? AND status = 'draft'",
        [now, now, creditNoteId],
        'sales_credit_note',
        creditNoteId
      )
      return
    }
    // Reverse on the original entry's date: the void cancels the note in
    // its own period, and a closed period refuses it.
    const reverseTs =
      systemEntryTsUtc('sales_credit_note', creditNoteId) ?? before.issued_at_utc ?? now
    assertPeriodOpen(reverseTs)
    const movements = db
      .prepare(
        `SELECT id, item_id, warehouse_id, qty_in, unit_cost FROM stock_movements
         WHERE ref_type = 'sales_credit_note' AND ref_id = ? ORDER BY rowid ASC`
      )
      .all(creditNoteId) as Array<{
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
        refType: 'sales_credit_note_void',
        refId: creditNoteId,
        createdByUserId: actor,
        allowDeletedItem: true,
        reverseAtUnitCost: m.unit_cost,
        tsUtc: reverseTs,
      })
      reverseMovementLots(db, m.id, reversing.id)
    }
    reverseSystemEntries({
      refType: 'sales_credit_note',
      refId: creditNoteId,
      tsUtc: reverseTs,
      memo: `Void credit note ${before.document_number ?? creditNoteId}`,
      postedByUserId: actor,
    })
    guardedUpdate(
      "UPDATE sales_credit_notes SET status = 'void', voided_at_utc = ?, updated_at = ? WHERE id = ? AND status = 'posted'",
      [now, now, creditNoteId],
      'sales_credit_note',
      creditNoteId
    )
    if (before.invoice_id) syncInvoicePaidStatus(before.invoice_id, now)
  })()

  const after = toShape(readRow(creditNoteId) as CreditNoteRow)
  audit({
    actorUserId: actor,
    entity: 'sales_credit_note',
    entityId: creditNoteId,
    action: 'update',
    before: toShape(before),
    after,
  })
  return after
}

export function getCreditNote(
  id: string
): { creditNote: CreditNote; lines: CreditNoteLine[] } | null {
  const row = readRow(id)
  if (!row || row.deleted_at !== null) return null
  return { creditNote: toShape(row), lines: readLines(id).map(toLineShape) }
}

/** List credit notes (newest first) with optional filters. */
export function listCreditNotes(options: {
  customerId?: string | undefined
  invoiceId?: string | undefined
  status?: readonly string[] | undefined
  limit?: number | undefined
  offset?: number | undefined
}): CreditNote[] {
  const where = ['d.deleted_at IS NULL']
  const params: unknown[] = []
  if (options.customerId) {
    where.push('d.customer_id = ?')
    params.push(options.customerId)
  }
  if (options.invoiceId) {
    where.push('d.invoice_id = ?')
    params.push(options.invoiceId)
  }
  if (options.status && options.status.length > 0) {
    where.push(`d.status IN (${options.status.map(() => '?').join(', ')})`)
    params.push(...options.status)
  }
  const rows = getDb()
    .prepare(
      `SELECT ${SELECT} FROM ${FROM} WHERE ${where.join(' AND ')} ORDER BY d.created_at DESC LIMIT ? OFFSET ?`
    )
    .all(...params, options.limit ?? UNLIMITED_ROWS, options.offset ?? 0) as CreditNoteRow[]
  return rows.map(toShape)
}
