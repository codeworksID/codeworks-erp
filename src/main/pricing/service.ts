/**
 * Price lists and sales commission.
 *
 * Price lists: named lists (Grosir, Retail, Reseller …) with a price per
 * item from a minimum quantity (quantity breaks). A customer can be on one
 * list; a sales line for that customer takes the price of the highest
 * break the quantity reaches, else the item's normal selling price.
 *
 * Commission: salespeople with a commission rate (% of the invoice amount
 * before tax, net of posted credit notes). A customer has a default
 * salesperson, copied onto each new invoice and changeable per invoice.
 * The report sums commission per salesperson for a period, on posted or
 * on fully paid invoices; paying it out books Dr Beban Komisi Penjualan /
 * Cr cash or bank.
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import {
  postJournalEntry,
  requireSystemAccount,
  reverseSystemEntries,
  SYSTEM_ACCOUNT_CODES,
} from '../accounting/service'
import { money } from '../accounting/tax'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { cashAccountIdForCode } from '../bank/service'
import { getDb } from '../db/connection'
import { toDecimal } from '../fx/rates'
import { baseCurrency } from '../region/service'

function nowUtc(): number {
  return Math.floor(Date.now() / 1000)
}

// ── Price lists ───────────────────────────────────────────────────────────

export interface PriceListSummary {
  id: string
  name: string
  note: string | null
  isActive: boolean
  itemCount: number
  customerCount: number
}

export interface PriceListItemRow {
  itemId: string
  sku: string
  name: string
  uom: string
  sellPrice: string
  minQty: string
  price: string
}

export interface PriceListDetail extends PriceListSummary {
  items: PriceListItemRow[]
  customers: Array<{ id: string; code: string | null; name: string }>
}

export function listPriceLists(): PriceListSummary[] {
  const rows = getDb()
    .prepare(
      `SELECT p.id, p.name, p.note, p.is_active,
         (SELECT COUNT(DISTINCT item_id) FROM price_list_items WHERE price_list_id = p.id) AS item_count,
         (SELECT COUNT(*) FROM customers WHERE price_list_id = p.id AND deleted_at IS NULL) AS customer_count
       FROM price_lists p ORDER BY p.name COLLATE NOCASE`
    )
    .all() as Array<{
    id: string
    name: string
    note: string | null
    is_active: number
    item_count: number
    customer_count: number
  }>
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    note: r.note,
    isActive: r.is_active === 1,
    itemCount: r.item_count,
    customerCount: r.customer_count,
  }))
}

export function getPriceList(id: string): PriceListDetail {
  const db = getDb()
  const summary = listPriceLists().find((p) => p.id === id)
  if (!summary) throw new Error(`price_list_not_found: ${id}`)
  const items = db
    .prepare(
      `SELECT l.item_id, i.sku, i.name, i.uom, i.sell_price, l.min_qty, l.price
       FROM price_list_items l JOIN items i ON i.id = l.item_id
       WHERE l.price_list_id = ?
       ORDER BY i.name COLLATE NOCASE, CAST(l.min_qty AS REAL)`
    )
    .all(id) as Array<{
    item_id: string
    sku: string
    name: string
    uom: string
    sell_price: string
    min_qty: string
    price: string
  }>
  const customers = db
    .prepare(
      `SELECT id, code, name FROM customers
       WHERE price_list_id = ? AND deleted_at IS NULL ORDER BY name COLLATE NOCASE`
    )
    .all(id) as Array<{ id: string; code: string | null; name: string }>
  return {
    ...summary,
    items: items.map((r) => ({
      itemId: r.item_id,
      sku: r.sku,
      name: r.name,
      uom: r.uom,
      sellPrice: r.sell_price,
      minQty: r.min_qty,
      price: r.price,
    })),
    customers,
  }
}

export function savePriceList(input: {
  id?: string | undefined
  name: string
  note?: string | null | undefined
  isActive?: boolean | undefined
}): PriceListSummary {
  const db = getDb()
  const now = nowUtc()
  const name = input.name.trim()
  if (!name) throw new Error('price_list_name_required')
  const clash = db
    .prepare('SELECT id FROM price_lists WHERE name = ? COLLATE NOCASE AND id <> ?')
    .get(name, input.id ?? '') as { id: string } | undefined
  if (clash) throw new Error('price_list_name_taken')
  const id = input.id ?? nanoid()
  if (input.id) {
    const changed = db
      .prepare(
        'UPDATE price_lists SET name = ?, note = ?, is_active = ?, updated_at = ? WHERE id = ?'
      )
      .run(name, input.note ?? null, input.isActive === false ? 0 : 1, now, id).changes
    if (changed === 0) throw new Error(`price_list_not_found: ${id}`)
  } else {
    db.prepare(
      'INSERT INTO price_lists (id, name, note, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(id, name, input.note ?? null, input.isActive === false ? 0 : 1, now, now)
  }
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'price_list',
    entityId: id,
    action: input.id ? 'update' : 'create',
    after: { name, note: input.note ?? null },
  })
  return listPriceLists().find((p) => p.id === id) as PriceListSummary
}

/** Replace a list's prices. Duplicate (item, min qty) pairs keep the last. */
export function setPriceListItems(input: {
  priceListId: string
  items: ReadonlyArray<{ itemId: string; minQty: string; price: string }>
}): PriceListDetail {
  const db = getDb()
  getPriceList(input.priceListId)
  const rows = new Map<string, { itemId: string; minQty: Decimal; price: Decimal }>()
  for (const it of input.items) {
    const minQty = toDecimal(it.minQty || '1')
    const price = toDecimal(it.price)
    if (!minQty.isFinite() || minQty.lte(0)) throw new Error(`invalid_min_qty: ${it.minQty}`)
    if (!price.isFinite() || price.isNegative()) throw new Error(`invalid_price: ${it.price}`)
    rows.set(`${it.itemId}|${minQty.toString()}`, { itemId: it.itemId, minQty, price })
  }
  db.transaction(() => {
    db.prepare('DELETE FROM price_list_items WHERE price_list_id = ?').run(input.priceListId)
    const ins = db.prepare(
      'INSERT INTO price_list_items (id, price_list_id, item_id, min_qty, price) VALUES (?, ?, ?, ?, ?)'
    )
    for (const r of rows.values()) {
      const item = db
        .prepare('SELECT 1 FROM items WHERE id = ? AND deleted_at IS NULL')
        .get(r.itemId)
      if (!item) throw new Error(`item_not_found: ${r.itemId}`)
      ins.run(nanoid(), input.priceListId, r.itemId, r.minQty.toString(), money(r.price))
    }
    db.prepare('UPDATE price_lists SET updated_at = ? WHERE id = ?').run(
      nowUtc(),
      input.priceListId
    )
  })()
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'price_list',
    entityId: input.priceListId,
    action: 'update',
    after: { items: [...rows.values()].length },
  })
  return getPriceList(input.priceListId)
}

export function deletePriceList(id: string): void {
  const db = getDb()
  getPriceList(id)
  db.transaction(() => {
    db.prepare('UPDATE customers SET price_list_id = NULL WHERE price_list_id = ?').run(id)
    db.prepare('DELETE FROM price_list_items WHERE price_list_id = ?').run(id)
    db.prepare('DELETE FROM price_lists WHERE id = ?').run(id)
  })()
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'price_list',
    entityId: id,
    action: 'delete',
  })
}

/** Put customers on a list (or take them off with null). */
export function assignPriceList(input: {
  priceListId: string | null
  customerIds: readonly string[]
}): void {
  const db = getDb()
  if (input.priceListId) getPriceList(input.priceListId)
  const stmt = db.prepare('UPDATE customers SET price_list_id = ?, updated_at = ? WHERE id = ?')
  const now = nowUtc()
  db.transaction(() => {
    for (const c of input.customerIds) stmt.run(input.priceListId, now, c)
  })()
}

/**
 * The selling price of an item for a customer and quantity: the customer's
 * (active) price list at the highest break the quantity reaches, else the
 * item's selling price.
 */
export function priceFor(
  customerId: string | null,
  itemId: string,
  qty: string
): { price: string; source: 'priceList' | 'item' } {
  const db = getDb()
  if (customerId) {
    const row = db
      .prepare(
        `SELECT l.price FROM price_list_items l
         JOIN customers c ON c.price_list_id = l.price_list_id
         JOIN price_lists p ON p.id = l.price_list_id AND p.is_active = 1
         WHERE c.id = ? AND l.item_id = ? AND CAST(l.min_qty AS REAL) <= ?
         ORDER BY CAST(l.min_qty AS REAL) DESC LIMIT 1`
      )
      .get(customerId, itemId, toDecimal(qty || '1').toNumber()) as { price: string } | undefined
    if (row) return { price: row.price, source: 'priceList' }
  }
  const item = db.prepare('SELECT sell_price FROM items WHERE id = ?').get(itemId) as
    | { sell_price: string }
    | undefined
  return { price: item?.sell_price ?? '0', source: 'item' }
}

// ── Salespeople ───────────────────────────────────────────────────────────

export interface Salesperson {
  id: string
  name: string
  phone: string | null
  commissionRate: string
  isActive: boolean
  customerCount: number
  customerIds: string[]
}

export function listSalespeople(): Salesperson[] {
  const owned = new Map<string, string[]>()
  for (const c of getDb()
    .prepare(
      'SELECT id, salesperson_id FROM customers WHERE salesperson_id IS NOT NULL AND deleted_at IS NULL'
    )
    .all() as Array<{ id: string; salesperson_id: string }>) {
    owned.set(c.salesperson_id, [...(owned.get(c.salesperson_id) ?? []), c.id])
  }
  const rows = getDb()
    .prepare(
      `SELECT s.id, s.name, s.phone, s.commission_rate, s.is_active,
         (SELECT COUNT(*) FROM customers WHERE salesperson_id = s.id AND deleted_at IS NULL) AS customer_count
       FROM salespeople s ORDER BY s.name COLLATE NOCASE`
    )
    .all() as Array<{
    id: string
    name: string
    phone: string | null
    commission_rate: string
    is_active: number
    customer_count: number
  }>
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    phone: r.phone,
    commissionRate: r.commission_rate,
    isActive: r.is_active === 1,
    customerCount: r.customer_count,
    customerIds: owned.get(r.id) ?? [],
  }))
}

export function saveSalesperson(input: {
  id?: string | undefined
  name: string
  phone?: string | null | undefined
  commissionRate: string
  isActive?: boolean | undefined
}): Salesperson {
  const db = getDb()
  const name = input.name.trim()
  if (!name) throw new Error('salesperson_name_required')
  const rate = toDecimal(input.commissionRate || '0')
  if (!rate.isFinite() || rate.isNegative() || rate.gt(100)) {
    throw new Error(`invalid_commission_rate: ${input.commissionRate}`)
  }
  const now = nowUtc()
  const id = input.id ?? nanoid()
  const active = input.isActive === false ? 0 : 1
  if (input.id) {
    const changed = db
      .prepare(
        'UPDATE salespeople SET name = ?, phone = ?, commission_rate = ?, is_active = ?, updated_at = ? WHERE id = ?'
      )
      .run(name, input.phone ?? null, rate.toString(), active, now, id).changes
    if (changed === 0) throw new Error(`salesperson_not_found: ${id}`)
  } else {
    db.prepare(
      `INSERT INTO salespeople (id, name, phone, commission_rate, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(id, name, input.phone ?? null, rate.toString(), active, now, now)
  }
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'salesperson',
    entityId: id,
    action: input.id ? 'update' : 'create',
    after: { name, commissionRate: rate.toString() },
  })
  return listSalespeople().find((s) => s.id === id) as Salesperson
}

function requireSalesperson(id: string): void {
  const row = getDb().prepare('SELECT 1 FROM salespeople WHERE id = ?').get(id)
  if (!row) throw new Error(`salesperson_not_found: ${id}`)
}

/** Default salesperson of customers (copied onto their new invoices). */
export function assignSalesperson(input: {
  salespersonId: string | null
  customerIds: readonly string[]
}): void {
  const db = getDb()
  if (input.salespersonId) requireSalesperson(input.salespersonId)
  const stmt = db.prepare('UPDATE customers SET salesperson_id = ?, updated_at = ? WHERE id = ?')
  const now = nowUtc()
  db.transaction(() => {
    for (const c of input.customerIds) stmt.run(input.salespersonId, now, c)
  })()
}

/** Who earns the commission on one invoice. */
export function setInvoiceSalesperson(input: {
  invoiceId: string
  salespersonId: string | null
}): void {
  if (input.salespersonId) requireSalesperson(input.salespersonId)
  const changed = getDb()
    .prepare('UPDATE sales_invoices SET salesperson_id = ? WHERE id = ? AND deleted_at IS NULL')
    .run(input.salespersonId, input.invoiceId).changes
  if (changed === 0) throw new Error(`invoice_not_found: ${input.invoiceId}`)
}

// ── Commission ────────────────────────────────────────────────────────────

export type CommissionBasis = 'posted' | 'paid'

export interface CommissionInvoice {
  invoiceId: string
  documentNumber: string | null
  issuedAtUtc: number
  customerName: string
  status: string
  salespersonId: string | null
  /** Invoice amount before tax, base currency, net of credit notes. */
  base: string
  commission: string
}

export interface CommissionRow {
  salespersonId: string
  name: string
  rate: string
  invoiceCount: number
  sales: string
  earned: string
  paid: string
  due: string
}

export interface CommissionPayout {
  id: string
  salespersonId: string
  salespersonName: string
  paidAtUtc: number
  amount: string
  cashAccountCode: string
  note: string | null
  voided: boolean
}

export interface CommissionReport {
  from: number
  to: number
  basis: CommissionBasis
  rows: CommissionRow[]
  invoices: CommissionInvoice[]
  payouts: CommissionPayout[]
}

/**
 * Commission for invoices dated in [from, to]: posted (or only fully paid)
 * invoices, amount before tax in rupiah minus posted credit notes, times
 * the salesperson's rate. `paid` is what was paid out in the period.
 */
export function commissionReport(input: {
  from: number
  to: number
  basis: CommissionBasis
}): CommissionReport {
  const db = getDb()
  const statuses = input.basis === 'paid' ? "('paid')" : "('posted','paid')"
  const invoices = db
    .prepare(
      `SELECT d.id, d.document_number, coalesce(d.issued_at_utc, d.created_at) AS issued_at,
         d.status, d.salesperson_id, c.name AS customer_name,
         CAST(d.subtotal AS REAL) * CAST(d.fx_rate_locked AS REAL) AS base,
         coalesce((SELECT SUM(CAST(n.subtotal AS REAL) * CAST(n.fx_rate_locked AS REAL))
                   FROM sales_credit_notes n
                   WHERE n.invoice_id = d.id AND n.status = 'posted' AND n.deleted_at IS NULL), 0) AS credited
       FROM sales_invoices d JOIN customers c ON c.id = d.customer_id
       WHERE d.deleted_at IS NULL AND d.status IN ${statuses}
         AND coalesce(d.issued_at_utc, d.created_at) BETWEEN ? AND ?
       ORDER BY issued_at ASC, d.document_number ASC`
    )
    .all(input.from, input.to) as Array<{
    id: string
    document_number: string | null
    issued_at: number
    status: string
    salesperson_id: string | null
    customer_name: string
    base: number
    credited: number
  }>
  const people = listSalespeople()
  const rateOf = new Map(people.map((p) => [p.id, toDecimal(p.commissionRate)]))
  const rows = new Map<string, { count: number; sales: Decimal; earned: Decimal }>()
  const out: CommissionInvoice[] = invoices.map((r) => {
    const base = Decimal.max(new Decimal(r.base).minus(r.credited), 0).toDecimalPlaces(0)
    const rate = r.salesperson_id ? (rateOf.get(r.salesperson_id) ?? new Decimal(0)) : null
    const commission = rate ? base.mul(rate).div(100).toDecimalPlaces(0) : new Decimal(0)
    if (r.salesperson_id) {
      const agg = rows.get(r.salesperson_id) ?? {
        count: 0,
        sales: new Decimal(0),
        earned: new Decimal(0),
      }
      agg.count += 1
      agg.sales = agg.sales.plus(base)
      agg.earned = agg.earned.plus(commission)
      rows.set(r.salesperson_id, agg)
    }
    return {
      invoiceId: r.id,
      documentNumber: r.document_number,
      issuedAtUtc: r.issued_at,
      customerName: r.customer_name,
      status: r.status,
      salespersonId: r.salesperson_id,
      base: base.toFixed(0),
      commission: commission.toFixed(0),
    }
  })
  const payouts = listPayouts(input.from, input.to)
  const paidBy = new Map<string, Decimal>()
  for (const p of payouts) {
    if (p.voided) continue
    paidBy.set(p.salespersonId, (paidBy.get(p.salespersonId) ?? new Decimal(0)).plus(p.amount))
  }
  return {
    from: input.from,
    to: input.to,
    basis: input.basis,
    rows: people
      .filter((p) => rows.has(p.id) || paidBy.has(p.id) || p.isActive)
      .map((p) => {
        const agg = rows.get(p.id)
        const earned = agg?.earned ?? new Decimal(0)
        const paid = paidBy.get(p.id) ?? new Decimal(0)
        return {
          salespersonId: p.id,
          name: p.name,
          rate: p.commissionRate,
          invoiceCount: agg?.count ?? 0,
          sales: (agg?.sales ?? new Decimal(0)).toFixed(0),
          earned: earned.toFixed(0),
          paid: paid.toFixed(0),
          due: Decimal.max(earned.minus(paid), 0).toFixed(0),
        }
      }),
    invoices: out,
    payouts,
  }
}

function listPayouts(from: number, to: number): CommissionPayout[] {
  const rows = getDb()
    .prepare(
      `SELECT p.id, p.salesperson_id, s.name, p.paid_at_utc, p.amount, p.cash_account_code, p.note, p.voided_at_utc
       FROM commission_payouts p JOIN salespeople s ON s.id = p.salesperson_id
       WHERE p.paid_at_utc BETWEEN ? AND ?
       ORDER BY p.paid_at_utc ASC`
    )
    .all(from, to) as Array<{
    id: string
    salesperson_id: string
    name: string
    paid_at_utc: number
    amount: string
    cash_account_code: string
    note: string | null
    voided_at_utc: number | null
  }>
  return rows.map((r) => ({
    id: r.id,
    salespersonId: r.salesperson_id,
    salespersonName: r.name,
    paidAtUtc: r.paid_at_utc,
    amount: r.amount,
    cashAccountCode: r.cash_account_code,
    note: r.note,
    voided: r.voided_at_utc !== null,
  }))
}

/** Pay commission out of a cash / bank account: Dr 5650 / Cr cash. */
export function payCommission(input: {
  salespersonId: string
  amount: string
  paidAtUtc: number
  cashAccountCode: string
  note?: string | null | undefined
}): CommissionPayout {
  const db = getDb()
  requireSalesperson(input.salespersonId)
  const amount = toDecimal(input.amount)
  if (!amount.isFinite() || amount.lte(0)) throw new Error(`invalid_amount: ${input.amount}`)
  const cashId = cashAccountIdForCode(input.cashAccountCode)
  if (!cashId) throw new Error(`invalid_cash_account: ${input.cashAccountCode}`)
  const id = nanoid()
  const actor = getCurrentActorUserId()
  db.transaction(() => {
    db.prepare(
      `INSERT INTO commission_payouts
         (id, salesperson_id, paid_at_utc, amount, cash_account_code, note, created_by_user_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.salespersonId,
      input.paidAtUtc,
      money(amount),
      input.cashAccountCode,
      input.note ?? null,
      actor,
      nowUtc()
    )
    postJournalEntry({
      tsUtc: input.paidAtUtc,
      memo: input.note ? `Komisi: ${input.note}` : 'Komisi penjualan',
      refType: 'commission_payout',
      refId: id,
      postedByUserId: actor,
      lines: [
        {
          accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.commission),
          debit: money(amount),
          credit: '0',
          currencyCode: baseCurrency(db),
        },
        {
          accountId: cashId,
          debit: '0',
          credit: money(amount),
          currencyCode: baseCurrency(db),
        },
      ],
    })
  })()
  audit({
    actorUserId: actor,
    entity: 'commission_payout',
    entityId: id,
    action: 'create',
    after: { salespersonId: input.salespersonId, amount: money(amount) },
  })
  return listPayouts(input.paidAtUtc, input.paidAtUtc).find((p) => p.id === id) as CommissionPayout
}

export function voidCommissionPayout(id: string): void {
  const db = getDb()
  const row = db
    .prepare('SELECT paid_at_utc, voided_at_utc FROM commission_payouts WHERE id = ?')
    .get(id) as { paid_at_utc: number; voided_at_utc: number | null } | undefined
  if (!row) throw new Error(`commission_payout_not_found: ${id}`)
  if (row.voided_at_utc !== null) return
  const actor = getCurrentActorUserId()
  db.transaction(() => {
    reverseSystemEntries({
      refType: 'commission_payout',
      refId: id,
      tsUtc: row.paid_at_utc,
      memo: 'Batal pembayaran komisi',
      postedByUserId: actor,
    })
    db.prepare('UPDATE commission_payouts SET voided_at_utc = ? WHERE id = ?').run(nowUtc(), id)
  })()
  audit({
    actorUserId: actor,
    entity: 'commission_payout',
    entityId: id,
    action: 'update',
    after: { voided: true },
  })
}
