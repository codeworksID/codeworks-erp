/**
 * Purchase debit notes (Nota Debit / Retur Pembelian) — mirror of
 * `sales/credit-notes.ts` for suppliers / vendor bills.
 *
 * Bill-based notes copy unit cost + tax rate from the bill line and are
 * limited to the remaining returnable qty per item; standalone notes take
 * free lines (unitCost required).
 *
 * Posting (ONE transaction, dated and period-locked at `issued_at_utc`):
 *   restock lines → the goods LEAVE stock at the ORIGINAL bill receipt cost
 *   (base, `reverseAtUnitCost`; standalone: the moving average).
 *   Dr 2100 Hutang Usaha   = base(subtotal) + PPN base
 *   Cr 1300 Persediaan     = Σ value of the units issued out
 *   Cr 1400 PPN Masukan    = tax (base)
 *   Cr/Dr 5100 HPP         = base(subtotal) − inventory value (price-only
 *                            lines without restock and rounding)
 * The bill's open balance drops (`billSettlement`); fully settled ⇒ paid.
 * Voiding reverses the GL exactly and receives the units back at the same
 * cost.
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
import {
  expenseAccountForItem,
  isServiceItem,
  issueStock,
  receiveStock,
  requireSellableItem,
} from '../inventory/service'
import { requireActiveSupplier } from '../masters/service'
import { baseCurrency, taxRounding } from '../region/service'
import { type BaseGlLine, defaultWarehouseId, postBaseJournal } from '../sales/gl'
import { resolveDocumentTaxCodes } from '../sales/service'
import { allocateSequence } from '../sequences/service'
import { documentLineLots } from '../stock/document-lots'
import { resolveOutboundLots, reverseMovementLots } from '../stock/lots'
import {
  billApBase,
  billSettlement,
  guardedUpdate,
  InvalidStatusTransitionError,
  readBillRow,
  syncBillPaidStatus,
} from './service'

export type DebitNoteStatus = 'draft' | 'posted' | 'void'

export interface DebitNote {
  id: string
  documentNumber: string | null
  supplierId: string
  supplierName: string | null
  /** Source bill (null = standalone debit note). */
  billId: string | null
  billDocumentNumber: string | null
  currencyCode: string
  fxRateLocked: string
  subtotal: string
  taxAmount: string
  /** True when the line prices include tax (design D5; only when true). */
  pricesIncludeTax?: boolean
  total: string
  /** Base (IDR) amount debited to AP; null while draft. */
  totalBase: string | null
  status: DebitNoteStatus
  reason: string | null
  issuedAtUtc: number | null
  postedAtUtc: number | null
  voidedAtUtc: number | null
  createdAt: number
  updatedAt: number
}

export interface DebitNoteLine {
  id: string
  debitNoteId: string
  itemId: string | null
  description: string
  qty: string
  unitCost: string
  taxRate: string
  lineSubtotal: string
  lineTax: string
  restock: boolean
}

export interface DebitNoteLineInput {
  itemId?: string | undefined
  description?: string | undefined
  qty: string
  /** Required for standalone notes; copied from the bill otherwise. */
  unitCost?: string | undefined
  taxRate?: string | undefined
  /** Tax code id (design D5; when set, the code's rate wins). */
  taxCodeId?: string | undefined
  /** Send the goods back out of stock (default: true when an item is given). */
  restock?: boolean | undefined
}

export interface ReturnableBillLine {
  itemId: string
  itemName: string | null
  unitCost: string
  taxRate: string
  /** Tax code the bill line used (design D5; absent when none). */
  taxCodeId?: string | undefined
  billedQty: string
  returnedQty: string
  returnableQty: string
}

interface DebitNoteRow {
  id: string
  document_number: string | null
  supplier_id: string
  supplier_name: string | null
  bill_id: string | null
  bill_document_number: string | null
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

interface DebitNoteLineRow {
  id: string
  debit_note_id: string
  item_id: string | null
  description: string
  qty: string
  unit_cost: string
  tax_rate: string
  tax_code_id: string | null
  line_subtotal: string
  line_tax: string
  restock: number
}

const SELECT = `d.id, d.document_number, d.supplier_id, p.name AS supplier_name, d.bill_id,
  b.document_number AS bill_document_number, d.currency_code, d.fx_rate_locked, d.subtotal,
  d.tax_amount, d.prices_include_tax, d.total, d.total_base, d.status, d.reason, d.issued_at_utc, d.posted_at_utc,
  d.voided_at_utc, d.deleted_at, d.created_at, d.updated_at`
const FROM = `purchase_debit_notes d
  LEFT JOIN suppliers p ON p.id = d.supplier_id
  LEFT JOIN vendor_bills b ON b.id = d.bill_id`
const LINE_COLUMNS =
  'id, debit_note_id, item_id, description, qty, unit_cost, tax_rate, tax_code_id, line_subtotal, line_tax, restock'

function nowUtc(): number {
  return Math.floor(Date.now() / 1000)
}

function toShape(r: DebitNoteRow): DebitNote {
  return {
    id: r.id,
    documentNumber: r.document_number,
    supplierId: r.supplier_id,
    supplierName: r.supplier_name,
    billId: r.bill_id,
    billDocumentNumber: r.bill_document_number,
    currencyCode: r.currency_code,
    fxRateLocked: r.fx_rate_locked,
    subtotal: r.subtotal,
    taxAmount: r.tax_amount,
    ...(r.prices_include_tax === 1 ? { pricesIncludeTax: true } : {}),
    total: r.total,
    totalBase: r.total_base,
    status: r.status as DebitNoteStatus,
    reason: r.reason,
    issuedAtUtc: r.issued_at_utc,
    postedAtUtc: r.posted_at_utc,
    voidedAtUtc: r.voided_at_utc,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function toLineShape(r: DebitNoteLineRow): DebitNoteLine {
  return {
    id: r.id,
    debitNoteId: r.debit_note_id,
    itemId: r.item_id,
    description: r.description,
    qty: r.qty,
    unitCost: r.unit_cost,
    taxRate: r.tax_rate,
    ...(r.tax_code_id !== null ? { taxCodeId: r.tax_code_id } : {}),
    lineSubtotal: r.line_subtotal,
    lineTax: r.line_tax,
    restock: r.restock === 1,
  }
}

function readRow(id: string): DebitNoteRow | undefined {
  return getDb().prepare(`SELECT ${SELECT} FROM ${FROM} WHERE d.id = ?`).get(id) as
    | DebitNoteRow
    | undefined
}

function readLines(id: string): DebitNoteLineRow[] {
  return getDb()
    .prepare(
      `SELECT ${LINE_COLUMNS} FROM purchase_debit_note_lines WHERE debit_note_id = ? ORDER BY rowid ASC`
    )
    .all(id) as DebitNoteLineRow[]
}

function returnedQtyByItem(billId: string, excludeNoteId?: string): Map<string, Decimal> {
  const rows = getDb()
    .prepare(
      `SELECT l.item_id, l.qty FROM purchase_debit_note_lines l
       JOIN purchase_debit_notes n ON n.id = l.debit_note_id
       WHERE n.bill_id = ? AND n.deleted_at IS NULL AND n.status IN ('draft', 'posted')
         AND n.id <> ? AND l.item_id IS NOT NULL`
    )
    .all(billId, excludeNoteId ?? '') as Array<{ item_id: string; qty: string }>
  const out = new Map<string, Decimal>()
  for (const r of rows)
    out.set(r.item_id, (out.get(r.item_id) ?? new Decimal(0)).plus(toDecimal(r.qty)))
  return out
}

/** Per-item returnable quantities of a posted bill. */
export function getReturnableBillLines(
  billId: string,
  excludeNoteId?: string
): ReturnableBillLine[] {
  const bill = readBillRow(billId)
  if (!bill || bill.deleted_at !== null) throw new Error(`vendor_bill_not_found: ${billId}`)
  const lines = getDb()
    .prepare(
      `SELECT l.item_id, it.name AS item_name, l.qty, l.unit_cost, l.tax_rate, l.tax_code_id
       FROM vendor_bill_lines l LEFT JOIN items it ON it.id = l.item_id
       WHERE l.vendor_bill_id = ? ORDER BY l.rowid ASC`
    )
    .all(billId) as Array<{
    item_id: string
    item_name: string | null
    qty: string
    unit_cost: string
    tax_rate: string
    tax_code_id: string | null
  }>
  const returned = returnedQtyByItem(billId, excludeNoteId)
  const byItem = new Map<string, { row: (typeof lines)[number]; qty: Decimal }>()
  for (const l of lines) {
    const prev = byItem.get(l.item_id)
    if (prev) prev.qty = prev.qty.plus(toDecimal(l.qty))
    else byItem.set(l.item_id, { row: l, qty: toDecimal(l.qty) })
  }
  return [...byItem.values()].map(({ row, qty }) => {
    const ret = returned.get(row.item_id) ?? new Decimal(0)
    return {
      itemId: row.item_id,
      itemName: row.item_name,
      unitCost: row.unit_cost,
      taxRate: row.tax_rate,
      ...(row.tax_code_id !== null ? { taxCodeId: row.tax_code_id } : {}),
      billedQty: money(qty),
      returnedQty: money(ret),
      returnableQty: money(Decimal.max(qty.minus(ret), 0)),
    }
  })
}

interface ResolvedLine {
  itemId: string | null
  description: string
  qty: string
  unitCost: string
  taxRate: string
  taxCodeId: string | null | undefined
  restock: boolean
}

function resolveBillLines(
  billId: string,
  lines: DebitNoteLineInput[],
  excludeNoteId?: string
): ResolvedLine[] {
  const returnable = new Map(
    getReturnableBillLines(billId, excludeNoteId).map((r) => [r.itemId, r] as const)
  )
  const requested = new Map<string, Decimal>()
  return lines.map((l) => {
    if (!l.itemId) throw new Error('debit_note_line_item_required: bill-based lines need itemId')
    const src = returnable.get(l.itemId)
    if (!src) throw new Error(`debit_note_item_not_on_bill: ${l.itemId}`)
    const qty = toDecimal(l.qty)
    if (!qty.isFinite() || qty.lte(0)) throw new Error(`invalid_qty: ${l.qty}`)
    const total = (requested.get(l.itemId) ?? new Decimal(0)).plus(qty)
    requested.set(l.itemId, total)
    if (total.gt(toDecimal(src.returnableQty))) {
      throw new Error(
        `debit_note_qty_exceeds_returnable: item ${l.itemId} requested ${money(total)} > returnable ${src.returnableQty}`
      )
    }
    return {
      itemId: l.itemId,
      description: l.description ?? src.itemName ?? '',
      qty: money(qty),
      unitCost: src.unitCost,
      taxRate: src.taxRate,
      taxCodeId: l.taxCodeId ?? src.taxCodeId,
      restock: l.restock ?? true,
    }
  })
}

function resolveStandaloneLines(lines: DebitNoteLineInput[]): ResolvedLine[] {
  return lines.map((l) => {
    if (l.unitCost === undefined) throw new Error('debit_note_unit_cost_required')
    if (l.itemId) requireSellableItem(l.itemId)
    const restock = l.restock ?? Boolean(l.itemId)
    if (restock && !l.itemId) throw new Error('debit_note_restock_needs_item')
    return {
      itemId: l.itemId ?? null,
      description: l.description ?? '',
      qty: l.qty,
      unitCost: l.unitCost,
      taxRate: l.taxRate ?? '0',
      taxCodeId: l.taxCodeId ?? null,
      restock,
    }
  })
}

/** Create a DRAFT debit note (bill-based or standalone). */
export function createDebitNote(input: {
  billId?: string | undefined
  supplierId?: string | undefined
  currencyCode?: string | undefined
  fxRateLocked?: string | undefined
  issuedAtUtc?: number | undefined
  reason?: string | undefined
  pricesIncludeTax?: boolean | undefined
  lines: DebitNoteLineInput[]
}): DebitNote {
  const db = getDb()
  if (input.lines.length === 0) throw new Error('debit_note_has_no_lines')
  const id = nanoid()
  const now = nowUtc()
  const actor = getCurrentActorUserId()

  db.transaction(() => {
    let supplierId: string
    let currencyCode: string
    let rate: string
    let lines: ResolvedLine[]
    if (input.billId) {
      const bill = readBillRow(input.billId)
      if (!bill || bill.deleted_at !== null)
        throw new Error(`vendor_bill_not_found: ${input.billId}`)
      if (bill.status !== 'posted' && bill.status !== 'paid') {
        throw new Error(`vendor_bill_not_posted: cannot return against a ${bill.status} bill`)
      }
      if (input.supplierId && input.supplierId !== bill.supplier_id) {
        throw new Error('debit_note_supplier_mismatch: supplier differs from the bill')
      }
      supplierId = bill.supplier_id
      currencyCode = bill.currency_code
      rate = bill.fx_rate_locked
      lines = resolveBillLines(input.billId, input.lines)
    } else {
      if (!input.supplierId) throw new Error('debit_note_supplier_required')
      const s = requireActiveSupplier(input.supplierId)
      supplierId = input.supplierId
      currencyCode = input.currencyCode ?? s.defaultCurrency
      rate = resolveLockedRate(currencyCode, input.fxRateLocked, now)
      lines = resolveStandaloneLines(input.lines)
    }
    const taxResolved = resolveDocumentTaxCodes(db, lines, 'purchase')
    const totals = computeDocumentTotals(
      currencyCode,
      lines.map((l, i) => ({
        qty: l.qty,
        unitPrice: l.unitCost,
        ...(taxResolved[i]?.taxKey !== undefined ? { taxKey: taxResolved[i]?.taxKey } : {}),
        taxRate: taxResolved[i]?.taxRate ?? l.taxRate,
      })),
      {
        pricesIncludeTax: input.pricesIncludeTax ?? false,
        rounding: taxRounding(),
        baseCurrency: baseCurrency(),
      }
    )
    const documentNumber = allocateSequence('purchase_debit_note')
    db.prepare(
      `INSERT INTO purchase_debit_notes
         (id, document_number, supplier_id, bill_id, currency_code, fx_rate_locked, subtotal, tax_amount, prices_include_tax, total,
          status, reason, issued_at_utc, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)`
    ).run(
      id,
      documentNumber,
      supplierId,
      input.billId ?? null,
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
      `INSERT INTO purchase_debit_note_lines
         (id, debit_note_id, item_id, description, qty, unit_cost, tax_rate, tax_code_id, line_subtotal, line_tax, restock)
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

  const shape = toShape(readRow(id) as DebitNoteRow)
  audit({
    actorUserId: actor,
    entity: 'purchase_debit_note',
    entityId: id,
    action: 'create',
    after: { ...shape, lines: readLines(id).map(toLineShape) },
  })
  return shape
}

/** Original receipt cost (base) + warehouse of an item on a bill, if any. */
function billReceipt(
  billId: string,
  itemId: string
): { cost: string; warehouseId: string } | undefined {
  const rows = getDb()
    .prepare(
      // A goods receipt's bill received nothing itself: use the receipt's cost.
      `SELECT warehouse_id, qty_in, unit_cost FROM stock_movements
       WHERE item_id = ?
         AND ((ref_type = 'vendor_bill' AND ref_id = ?)
           OR (ref_type = 'goods_receipt'
               AND ref_id = (SELECT goods_receipt_id FROM vendor_bills WHERE id = ?)))
       ORDER BY rowid ASC`
    )
    .all(itemId, billId, billId) as Array<{
    warehouse_id: string
    qty_in: string
    unit_cost: string
  }>
  let qty = new Decimal(0)
  let value = new Decimal(0)
  for (const r of rows) {
    qty = qty.plus(toDecimal(r.qty_in))
    value = value.plus(toDecimal(r.qty_in).mul(toDecimal(r.unit_cost)))
  }
  const first = rows[0]
  return qty.gt(0) && first
    ? { cost: value.div(qty).toFixed(4), warehouseId: first.warehouse_id }
    : undefined
}

/** Post a draft debit note (see module header for the GL). */
export function postDebitNote(debitNoteId: string): DebitNote {
  const db = getDb()
  const actor = getCurrentActorUserId()
  const before = readRow(debitNoteId)
  if (!before || before.deleted_at !== null) {
    throw new Error(`debit_note_not_found: ${debitNoteId}`)
  }
  if (before.status !== 'draft') throw new InvalidStatusTransitionError(before.status, 'posted')
  const lines = readLines(debitNoteId)
  const now = nowUtc()
  // GL entry and stock issue carry the debit note date.
  const docTs = before.issued_at_utc ?? now
  const lotAllocations = new Map<string, NonNullable<ReturnType<typeof resolveOutboundLots>>>()
  for (const l of lines) {
    if (l.restock !== 1 || !l.item_id || isServiceItem(l.item_id)) continue
    const receipt = before.bill_id ? billReceipt(before.bill_id, l.item_id) : undefined
    const allocation = resolveOutboundLots({
      itemId: l.item_id,
      warehouseId: receipt?.warehouseId ?? defaultWarehouseId(),
      qty: l.qty,
      lots: documentLineLots(db, 'purchase_debit_note', debitNoteId, l.id),
    })
    if (allocation !== null) lotAllocations.set(l.id, allocation)
  }

  db.transaction(() => {
    assertPeriodOpen(docTs)
    const rate = before.fx_rate_locked
    const taxBase = toBase(before.tax_amount, rate)
    let subtotalBase = toBase(before.subtotal, rate)
    if (before.bill_id) {
      const bill = readBillRow(before.bill_id)
      if (
        !bill ||
        bill.deleted_at !== null ||
        (bill.status !== 'posted' && bill.status !== 'paid')
      ) {
        throw new Error('vendor_bill_not_posted: debit note source bill is not open')
      }
      resolveBillLines(
        before.bill_id,
        lines.map((l) => ({ itemId: l.item_id ?? undefined, qty: l.qty })),
        debitNoteId
      )
      // A note that settles the bill clears the exact remaining AP base.
      const s = billSettlement(bill)
      const docOpen = toDecimal(bill.total).minus(s.paid).minus(s.debited)
      if (toDecimal(before.total).equals(docOpen)) {
        const baseOpen = billApBase(bill).minus(s.paidBase).minus(s.debitedBase)
        if (baseOpen.minus(taxBase).gt(0)) subtotalBase = baseOpen.minus(taxBase)
      }
    }

    let inventoryBase = new Decimal(0)
    // Service lines: the supplier credit reduces the expense they were
    // booked to (not COGS), and no stock moves.
    const expenseCredits = new Map<string, Decimal>()
    for (const l of lines) {
      if (l.item_id && isServiceItem(l.item_id)) {
        const accountId = expenseAccountForItem(l.item_id)
        const base = toBase(l.line_subtotal, rate)
        expenseCredits.set(accountId, (expenseCredits.get(accountId) ?? new Decimal(0)).plus(base))
      }
    }
    for (const l of lines) {
      if (l.restock !== 1 || !l.item_id || isServiceItem(l.item_id)) continue
      // Out of the warehouse the bill received into, at the receipt cost.
      const receipt = before.bill_id ? billReceipt(before.bill_id, l.item_id) : undefined
      const cost = receipt?.cost
      const allocation = lotAllocations.get(l.id)
      const m = issueStock({
        itemId: l.item_id,
        warehouseId: receipt?.warehouseId ?? defaultWarehouseId(),
        qty: l.qty,
        refType: 'purchase_debit_note',
        refId: debitNoteId,
        createdByUserId: actor,
        allowDeletedItem: true,
        ...(cost !== undefined ? { reverseAtUnitCost: cost } : {}),
        ...(allocation !== undefined ? { lotAllocation: allocation } : {}),
        tsUtc: docTs,
      })
      inventoryBase = inventoryBase.plus(toDecimal(m.qtyOut).mul(toDecimal(m.unitCost)))
    }
    inventoryBase = inventoryBase.toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
    const apBase = subtotalBase.plus(taxBase)
    let expenseBase = new Decimal(0)
    for (const base of expenseCredits.values()) expenseBase = expenseBase.plus(base)
    const cogsAdj = subtotalBase.minus(inventoryBase).minus(expenseBase)

    // Design D5: with tax codes, the tax credit splits per input account
    // (`inputAccountCode ?? '1400'`), one line per distinct account in
    // document currency ordered by account code. No codes → today's
    // single 1400 credit.
    const taxCreditLines: BaseGlLine[] = []
    if (lines.some((l) => l.tax_code_id !== null)) {
      const perAccount = new Map<string, Decimal>()
      for (const l of lines) {
        let accountCode: string = SYSTEM_ACCOUNT_CODES.ppnMasukan
        if (l.tax_code_id !== null) {
          const r = db
            .prepare('SELECT input_account_code FROM tax_codes WHERE id = ?')
            .get(l.tax_code_id) as { input_account_code: string | null } | undefined
          accountCode = r?.input_account_code ?? SYSTEM_ACCOUNT_CODES.ppnMasukan
        }
        perAccount.set(
          accountCode,
          (perAccount.get(accountCode) ?? new Decimal(0)).plus(toDecimal(l.line_tax))
        )
      }
      for (const [accountCode, amount] of [...perAccount.entries()].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0
      )) {
        taxCreditLines.push({
          accountId: requireSystemAccount(accountCode),
          side: 'credit',
          base: toBase(money(amount), rate),
          original: amount,
        })
      }
    } else {
      taxCreditLines.push({
        accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.ppnMasukan),
        side: 'credit',
        base: taxBase,
        original: toDecimal(before.tax_amount),
      })
    }

    const gl: BaseGlLine[] = [
      {
        accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.ap),
        side: 'debit',
        base: apBase,
        original: toDecimal(before.total),
      },
      {
        accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.inventory),
        side: 'credit',
        base: inventoryBase,
        original: null,
      },
      ...taxCreditLines,
      ...[...expenseCredits].map(
        ([accountId, base]): BaseGlLine => ({ accountId, side: 'credit', base, original: null })
      ),
    ]
    if (!cogsAdj.isZero()) {
      gl.push({
        accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.cogs),
        side: cogsAdj.gt(0) ? 'credit' : 'debit',
        base: cogsAdj.abs(),
        original: null,
      })
    }
    if (apBase.gt(0) || inventoryBase.gt(0)) {
      postBaseJournal({
        refType: 'purchase_debit_note',
        refId: debitNoteId,
        tsUtc: docTs,
        memo: `Debit note ${before.document_number ?? debitNoteId}`,
        postedByUserId: actor,
        currencyCode: before.currency_code,
        fxRateLocked: rate,
        lines: gl,
      })
    }
    guardedUpdate(
      "UPDATE purchase_debit_notes SET status = 'posted', posted_at_utc = ?, total_base = ?, updated_at = ? WHERE id = ? AND status = 'draft'",
      [now, money(apBase), now, debitNoteId],
      'purchase_debit_note',
      debitNoteId
    )
    if (before.bill_id) syncBillPaidStatus(before.bill_id, now)
  })()

  const after = toShape(readRow(debitNoteId) as DebitNoteRow)
  audit({
    actorUserId: actor,
    entity: 'purchase_debit_note',
    entityId: debitNoteId,
    action: 'update',
    before: toShape(before),
    after,
  })
  return after
}

/** Void a debit note (draft: no GL; posted: exact reversal + stock back in). */
export function voidDebitNote(debitNoteId: string): DebitNote {
  const db = getDb()
  const actor = getCurrentActorUserId()
  const before = readRow(debitNoteId)
  if (!before || before.deleted_at !== null) {
    throw new Error(`debit_note_not_found: ${debitNoteId}`)
  }
  if (before.status === 'void') return toShape(before)
  const now = nowUtc()

  db.transaction(() => {
    if (before.status === 'draft') {
      guardedUpdate(
        "UPDATE purchase_debit_notes SET status = 'void', voided_at_utc = ?, updated_at = ? WHERE id = ? AND status = 'draft'",
        [now, now, debitNoteId],
        'purchase_debit_note',
        debitNoteId
      )
      return
    }
    // Reverse on the original entry's date (see voidCreditNote).
    const reverseTs =
      systemEntryTsUtc('purchase_debit_note', debitNoteId) ?? before.issued_at_utc ?? now
    assertPeriodOpen(reverseTs)
    const movements = db
      .prepare(
        `SELECT id, item_id, warehouse_id, qty_out, unit_cost FROM stock_movements
         WHERE ref_type = 'purchase_debit_note' AND ref_id = ? ORDER BY rowid ASC`
      )
      .all(debitNoteId) as Array<{
      id: string
      item_id: string
      warehouse_id: string
      qty_out: string
      unit_cost: string
    }>
    for (const m of movements) {
      const reversing = receiveStock({
        itemId: m.item_id,
        warehouseId: m.warehouse_id,
        qty: m.qty_out,
        unitCost: m.unit_cost,
        refType: 'purchase_debit_note_void',
        refId: debitNoteId,
        createdByUserId: actor,
        allowDeletedItem: true,
        tsUtc: reverseTs,
      })
      reverseMovementLots(db, m.id, reversing.id)
    }
    reverseSystemEntries({
      refType: 'purchase_debit_note',
      refId: debitNoteId,
      tsUtc: reverseTs,
      memo: `Void debit note ${before.document_number ?? debitNoteId}`,
      postedByUserId: actor,
    })
    guardedUpdate(
      "UPDATE purchase_debit_notes SET status = 'void', voided_at_utc = ?, updated_at = ? WHERE id = ? AND status = 'posted'",
      [now, now, debitNoteId],
      'purchase_debit_note',
      debitNoteId
    )
    if (before.bill_id) syncBillPaidStatus(before.bill_id, now)
  })()

  const after = toShape(readRow(debitNoteId) as DebitNoteRow)
  audit({
    actorUserId: actor,
    entity: 'purchase_debit_note',
    entityId: debitNoteId,
    action: 'update',
    before: toShape(before),
    after,
  })
  return after
}

export function getDebitNote(id: string): { debitNote: DebitNote; lines: DebitNoteLine[] } | null {
  const row = readRow(id)
  if (!row || row.deleted_at !== null) return null
  return { debitNote: toShape(row), lines: readLines(id).map(toLineShape) }
}

export function listDebitNotes(options: {
  supplierId?: string | undefined
  billId?: string | undefined
  status?: readonly string[] | undefined
  limit?: number | undefined
  offset?: number | undefined
}): DebitNote[] {
  const where = ['d.deleted_at IS NULL']
  const params: unknown[] = []
  if (options.supplierId) {
    where.push('d.supplier_id = ?')
    params.push(options.supplierId)
  }
  if (options.billId) {
    where.push('d.bill_id = ?')
    params.push(options.billId)
  }
  if (options.status && options.status.length > 0) {
    where.push(`d.status IN (${options.status.map(() => '?').join(', ')})`)
    params.push(...options.status)
  }
  const rows = getDb()
    .prepare(
      `SELECT ${SELECT} FROM ${FROM} WHERE ${where.join(' AND ')} ORDER BY d.created_at DESC LIMIT ? OFFSET ?`
    )
    .all(...params, options.limit ?? UNLIMITED_ROWS, options.offset ?? 0) as DebitNoteRow[]
  return rows.map(toShape)
}
