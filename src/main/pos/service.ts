/**
 * Retail POS (module `pos`).
 *
 * A till sale is an ordinary sales invoice — created, posted and paid in
 * one transaction — so stock, the ledger, PPN, e-Faktur and every report
 * see it like any other sale. It goes to the walk-in customer
 * (`POS-UMUM`, created on first use) unless a customer is chosen.
 *
 * Payment: an optional non-cash part (card / QRIS / transfer, into a
 * bank account) plus cash. Cash tendered above what is owed is change;
 * only the amount kept is recorded as a payment.
 *
 * Shifts: a cashier opens a shift with the float already in the till
 * (no entry: the float is part of the cash account). Closing records the
 * counted cash; expected = float + cash kept by the shift's sales. Any
 * difference is posted to 5970 Selisih Kas (cash over: Dr Kas / Cr
 * Selisih; short: the reverse). One open shift at a time per till.
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import { postJournalEntry, requireSystemAccount, SYSTEM_ACCOUNT_CODES } from '../accounting/service'
import { money } from '../accounting/tax'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { cashAccountIdForCode } from '../bank/service'
import { getDb } from '../db/connection'
import { toDecimal } from '../fx/rates'
import { createCustomer } from '../masters/service'
import { baseCurrency } from '../region/service'
import { defaultWarehouseId } from '../sales/gl'
import { createInvoice, getInvoice, postInvoice, recordPayment } from '../sales/service'
import { setDocumentLots } from '../stock/document-lots'
import { type RawLot, resolveOutboundLots } from '../stock/lots'

export const WALK_IN_CUSTOMER_CODE = 'POS-UMUM'
export const CASH_DIFFERENCE_CODE = '5970'
export const POS_PAYMENT_METHODS = ['cash', 'card', 'qris', 'transfer'] as const
export type PosPaymentMethod = (typeof POS_PAYMENT_METHODS)[number]

export class PosError extends Error {
  constructor(
    readonly code: 'POS_NO_SHIFT' | 'POS_INVALID_INPUT' | 'POS_CONFLICT' | 'POS_NOT_FOUND',
    message: string
  ) {
    super(message)
    this.name = 'PosError'
  }
}

export interface PosShift {
  id: string
  number: string
  cashierUserId: string | null
  cashAccountCode: string
  openedAt: number
  openingCash: string
  closedAt: number | null
  /** Float + cash kept by the shift's sales (live while open). */
  expectedCash: string
  countedCash: string | null
  /** counted − expected (null while open). */
  difference: string | null
  salesCount: number
  salesTotal: string
  cashSales: string
  otherSales: string
}

export interface PosItem {
  id: string
  sku: string
  barcode: string | null
  name: string
  uom: string
  sellPrice: string
  itemType: 'stock' | 'service'
  /** On hand over all warehouses (null for services). */
  onHand: string | null
}

const nowUtc = () => Math.floor(Date.now() / 1000)

function dec(value: string, field: string, allowZero = true): Decimal {
  let d: Decimal
  try {
    d = toDecimal(value)
  } catch {
    throw new PosError('POS_INVALID_INPUT', `invalid_${field}: ${value}`)
  }
  if (!d.isFinite() || d.isNegative() || (!allowZero && d.isZero())) {
    throw new PosError('POS_INVALID_INPUT', `invalid_${field}: ${value}`)
  }
  return d
}

// ── Items ────────────────────────────────────────────────────────────────

const ITEM_SELECT = `
  SELECT i.id, i.sku, i.barcode, i.name, i.uom, i.sell_price, i.item_type,
    (SELECT SUM(CAST(s.qty AS REAL)) FROM stock_levels s WHERE s.item_id = i.id) AS on_hand
  FROM items i WHERE i.deleted_at IS NULL AND i.is_active = 1`

type ItemRow = {
  id: string
  sku: string
  barcode: string | null
  name: string
  uom: string
  sell_price: string
  item_type: string
  on_hand: number | null
}

function toPosItem(r: ItemRow): PosItem {
  const service = r.item_type === 'service'
  return {
    id: r.id,
    sku: r.sku,
    barcode: r.barcode,
    name: r.name,
    uom: r.uom,
    sellPrice: money(toDecimal(r.sell_price)),
    itemType: service ? 'service' : 'stock',
    onHand: service ? null : money(new Decimal(r.on_hand ?? 0)),
  }
}

/**
 * Find sellable items: an exact barcode / SKU match first (a scan), then
 * name / SKU contains-matches (typing), at most `limit`.
 */
export function findItems(input: { query: string; limit?: number }): PosItem[] {
  const q = input.query.trim()
  if (!q) return []
  const db = getDb()
  const exact = db
    .prepare(`${ITEM_SELECT} AND (i.barcode = ? OR i.sku = ? COLLATE NOCASE) LIMIT 1`)
    .get(q, q) as ItemRow | undefined
  if (exact) return [toPosItem(exact)]
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
  return (
    db
      .prepare(
        `${ITEM_SELECT} AND (i.name LIKE ? ESCAPE '\\' OR i.sku LIKE ? ESCAPE '\\') ORDER BY i.name ASC LIMIT ?`
      )
      .all(like, like, Math.min(input.limit ?? 20, 50)) as ItemRow[]
  ).map(toPosItem)
}

// ── Shifts ───────────────────────────────────────────────────────────────

type ShiftRow = {
  id: string
  number: string
  cashier_user_id: string | null
  cash_account_id: string
  cash_code: string
  opened_at: number
  opening_cash: string
  closed_at: number | null
  expected_cash: string | null
  counted_cash: string | null
}

const SHIFT_SELECT = `
  SELECT s.id, s.number, s.cashier_user_id, s.cash_account_id, a.code AS cash_code, s.opened_at,
         s.opening_cash, s.closed_at, s.expected_cash, s.counted_cash
  FROM pos_shifts s JOIN chart_of_accounts a ON a.id = s.cash_account_id`

function shiftTotals(shiftId: string) {
  const r = getDb()
    .prepare(
      `SELECT COUNT(*) AS n, SUM(CAST(total AS REAL)) AS total, SUM(CAST(cash_paid AS REAL)) AS cash,
              SUM(CAST(other_paid AS REAL)) AS other
       FROM pos_sales WHERE shift_id = ?`
    )
    .get(shiftId) as { n: number; total: number | null; cash: number | null; other: number | null }
  return {
    count: r.n,
    total: new Decimal(r.total ?? 0),
    cash: new Decimal(r.cash ?? 0),
    other: new Decimal(r.other ?? 0),
  }
}

function toShift(r: ShiftRow): PosShift {
  const totals = shiftTotals(r.id)
  const expected = r.expected_cash
    ? toDecimal(r.expected_cash)
    : toDecimal(r.opening_cash).plus(totals.cash)
  return {
    id: r.id,
    number: r.number,
    cashierUserId: r.cashier_user_id,
    cashAccountCode: r.cash_code,
    openedAt: r.opened_at,
    openingCash: money(toDecimal(r.opening_cash)),
    closedAt: r.closed_at,
    expectedCash: money(expected),
    countedCash: r.counted_cash,
    difference: r.counted_cash === null ? null : money(toDecimal(r.counted_cash).minus(expected)),
    salesCount: totals.count,
    salesTotal: money(totals.total),
    cashSales: money(totals.cash),
    otherSales: money(totals.other),
  }
}

function openShiftRow(): ShiftRow | undefined {
  return getDb()
    .prepare(`${SHIFT_SELECT} WHERE s.closed_at IS NULL ORDER BY s.opened_at DESC LIMIT 1`)
    .get() as ShiftRow | undefined
}

/** The open shift, or null. */
export function currentShift(): PosShift | null {
  const row = openShiftRow()
  return row ? toShift(row) : null
}

export function listShifts(input: { limit?: number } = {}): PosShift[] {
  return (
    getDb()
      .prepare(`${SHIFT_SELECT} ORDER BY s.opened_at DESC LIMIT ?`)
      .all(Math.min(input.limit ?? 50, 500)) as ShiftRow[]
  ).map(toShift)
}

export function openShift(input: { openingCash: string; cashAccountCode?: string }): PosShift {
  if (openShiftRow()) throw new PosError('POS_CONFLICT', 'shift_already_open')
  const opening = dec(input.openingCash, 'opening_cash')
  const code = input.cashAccountCode ?? SYSTEM_ACCOUNT_CODES.cash
  const cashAccountId = cashAccountIdForCode(code)
  if (!cashAccountId) throw new PosError('POS_INVALID_INPUT', `invalid_cash_account: ${code}`)
  const db = getDb()
  const id = nanoid()
  const count = (db.prepare('SELECT COUNT(*) AS n FROM pos_shifts').get() as { n: number }).n
  db.prepare(
    `INSERT INTO pos_shifts (id, number, cashier_user_id, cash_account_id, opened_at, opening_cash)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    `SHIFT-${String(count + 1).padStart(5, '0')}`,
    getCurrentActorUserId(),
    cashAccountId,
    nowUtc(),
    money(opening)
  )
  const shift = currentShift() as PosShift
  audit({ entity: 'pos_shift', entityId: id, action: 'create', after: shift })
  return shift
}

/** Close the open shift with the counted cash; posts any difference. */
export function closeShift(input: { countedCash: string; notes?: string }): PosShift {
  const row = openShiftRow()
  if (!row) throw new PosError('POS_NO_SHIFT', 'no_open_shift')
  const counted = dec(input.countedCash, 'counted_cash')
  const expected = toDecimal(row.opening_cash).plus(shiftTotals(row.id).cash)
  const diff = counted.minus(expected)
  const db = getDb()
  const now = nowUtc()
  db.transaction(() => {
    let entryId: string | null = null
    if (!diff.isZero()) {
      const abs = money(diff.abs())
      const over = diff.gt(0)
      const differenceAccount = requireSystemAccount(CASH_DIFFERENCE_CODE)
      entryId = postJournalEntry({
        tsUtc: now,
        memo: `Cash ${over ? 'over' : 'short'} ${row.number}`,
        refType: 'pos_shift',
        refId: row.id,
        postedByUserId: getCurrentActorUserId(),
        lines: [
          {
            accountId: row.cash_account_id,
            debit: over ? abs : '0',
            credit: over ? '0' : abs,
            currencyCode: baseCurrency(db),
          },
          {
            accountId: differenceAccount,
            debit: over ? '0' : abs,
            credit: over ? abs : '0',
            currencyCode: baseCurrency(db),
          },
        ],
      }).id
    }
    db.prepare(
      `UPDATE pos_shifts SET closed_at = ?, expected_cash = ?, counted_cash = ?, difference_entry_id = ?, notes = ?
       WHERE id = ? AND closed_at IS NULL`
    ).run(now, money(expected), money(counted), entryId, input.notes?.trim() || null, row.id)
  })()
  const closed = toShift(getDb().prepare(`${SHIFT_SELECT} WHERE s.id = ?`).get(row.id) as ShiftRow)
  audit({ entity: 'pos_shift', entityId: row.id, action: 'update', after: closed })
  return closed
}

// ── Sales ────────────────────────────────────────────────────────────────

function walkInCustomerId(): string {
  const row = getDb()
    .prepare('SELECT id FROM customers WHERE code = ? AND deleted_at IS NULL')
    .get(WALK_IN_CUSTOMER_CODE) as { id: string } | undefined
  if (row) return row.id
  return createCustomer({
    code: WALK_IN_CUSTOMER_CODE,
    name: 'Pelanggan Umum',
    createdByUserId: getCurrentActorUserId(),
  }).id
}

export interface PosSaleInput {
  lines: Array<{ itemId: string; qty: string; unitPrice: string; lots?: RawLot[] | undefined }>
  /** PPN % applied to every line ('0' when the shop is not PKP). */
  taxRate: string
  /** Optional sales-side tax code (design D5; its rate wins over `taxRate`). */
  taxCodeId?: string
  customerId?: string
  /** Non-cash part, paid into `otherAccountCode` (default 1110 Bank). */
  other?: { method: Exclude<PosPaymentMethod, 'cash'>; amount: string; accountCode?: string }
  /** Cash handed over (≥ what is left after `other`). */
  cashTendered: string
}

export interface PosSaleResult {
  saleId: string
  invoiceId: string
  documentNumber: string | null
  total: string
  cashPaid: string
  otherPaid: string
  change: string
}

/** Ring up a sale in the open shift: invoice, post, pay — all or nothing. */
export function sell(input: PosSaleInput): PosSaleResult {
  const shift = openShiftRow()
  if (!shift) throw new PosError('POS_NO_SHIFT', 'no_open_shift')
  if (input.lines.length === 0) throw new PosError('POS_INVALID_INPUT', 'no_lines')
  for (const l of input.lines) {
    dec(l.qty, 'qty', false)
    dec(l.unitPrice, 'unit_price')
  }
  const tendered = dec(input.cashTendered, 'cash_tendered')
  const otherAmount = input.other ? dec(input.other.amount, 'other_amount', false) : new Decimal(0)
  const otherCode = input.other?.accountCode ?? SYSTEM_ACCOUNT_CODES.bank
  if (input.other && !cashAccountIdForCode(otherCode)) {
    throw new PosError('POS_INVALID_INPUT', `invalid_cash_account: ${otherCode}`)
  }
  const db = getDb()
  const actor = getCurrentActorUserId()
  const now = nowUtc()
  const saleId = nanoid()
  let result: PosSaleResult | null = null

  db.transaction(() => {
    const warehouseId = defaultWarehouseId()
    for (const l of input.lines) {
      resolveOutboundLots({
        itemId: l.itemId,
        warehouseId,
        qty: l.qty,
        lots: l.lots ?? [],
      })
    }
    const customerId = input.customerId ?? walkInCustomerId()
    let invoice: ReturnType<typeof createInvoice>
    try {
      invoice = createInvoice({
        customerId,
        currencyCode: baseCurrency(db),
        issuedAtUtc: now,
        dueAtUtc: now,
        lines: input.lines.map((l) => ({
          itemId: l.itemId,
          qty: l.qty,
          unitPrice: l.unitPrice,
          taxRate: input.taxRate,
          ...(input.taxCodeId !== undefined ? { taxCodeId: input.taxCodeId } : {}),
        })),
        createdByUserId: actor,
      })
    } catch (err) {
      if (err instanceof Error && /^invalid_tax_code:/.test(err.message)) {
        throw new PosError('POS_INVALID_INPUT', err.message)
      }
      throw err
    }
    const invoiceLineIds = db
      .prepare('SELECT id FROM sales_invoice_lines WHERE sales_invoice_id = ? ORDER BY rowid ASC')
      .all(invoice.id) as Array<{ id: string }>
    const lotInputs: Array<{ lineId: string; lots: RawLot[] }> = []
    input.lines.forEach((l, index) => {
      if (l.lots === undefined || l.lots.length === 0) return
      const line = invoiceLineIds[index]
      if (line) lotInputs.push({ lineId: line.id, lots: l.lots })
    })
    if (lotInputs.length > 0) {
      setDocumentLots({ docType: 'sales_invoice', docId: invoice.id, lines: lotInputs })
    }
    postInvoice({ invoiceId: invoice.id, postedByUserId: actor })
    const total = toDecimal(invoice.total)
    if (otherAmount.gt(total)) throw new PosError('POS_INVALID_INPUT', 'other_exceeds_total')
    const cashDue = total.minus(otherAmount)
    if (tendered.lt(cashDue)) throw new PosError('POS_INVALID_INPUT', 'cash_short')
    const change = tendered.minus(cashDue)
    if (otherAmount.gt(0) && input.other) {
      recordPayment({
        customerId,
        invoiceId: invoice.id,
        amount: money(otherAmount),
        currencyCode: baseCurrency(db),
        method: input.other.method,
        paidAtUtc: now,
        cashAccountCode: otherCode,
        paidByUserId: actor,
      })
    }
    if (cashDue.gt(0)) {
      recordPayment({
        customerId,
        invoiceId: invoice.id,
        amount: money(cashDue),
        currencyCode: baseCurrency(db),
        method: 'cash',
        paidAtUtc: now,
        cashAccountCode: shift.cash_code,
        paidByUserId: actor,
      })
    }
    db.prepare(
      `INSERT INTO pos_sales (id, shift_id, invoice_id, total, cash_paid, other_paid, other_method, cash_tendered, change, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      saleId,
      shift.id,
      invoice.id,
      money(total),
      money(cashDue),
      money(otherAmount),
      input.other?.method ?? null,
      money(tendered),
      money(change),
      now
    )
    result = {
      saleId,
      invoiceId: invoice.id,
      documentNumber: getInvoice(invoice.id)?.documentNumber ?? null,
      total: money(total),
      cashPaid: money(cashDue),
      otherPaid: money(otherAmount),
      change: money(change),
    }
  })()
  return result as unknown as PosSaleResult
}

/** Sales rung up in a shift (newest first). */
export function listShiftSales(shiftId: string): Array<{
  id: string
  invoiceId: string
  documentNumber: string | null
  total: string
  cashPaid: string
  otherPaid: string
  otherMethod: string | null
  change: string
  createdAt: number
}> {
  return (
    getDb()
      .prepare(
        `SELECT p.id, p.invoice_id, i.document_number, p.total, p.cash_paid, p.other_paid, p.other_method, p.change, p.created_at
         FROM pos_sales p JOIN sales_invoices i ON i.id = p.invoice_id
         WHERE p.shift_id = ? ORDER BY p.created_at DESC, p.rowid DESC`
      )
      .all(shiftId) as Array<{
      id: string
      invoice_id: string
      document_number: string | null
      total: string
      cash_paid: string
      other_paid: string
      other_method: string | null
      change: string
      created_at: number
    }>
  ).map((r) => ({
    id: r.id,
    invoiceId: r.invoice_id,
    documentNumber: r.document_number,
    total: r.total,
    cashPaid: r.cash_paid,
    otherPaid: r.other_paid,
    otherMethod: r.other_method,
    change: r.change,
    createdAt: r.created_at,
  }))
}
