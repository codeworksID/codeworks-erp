/**
 * Parity kit for the sales group (sales.test.ts, sales-corners.test.ts).
 *
 * Customers, items, warehouse and stock are inserted with plain SQL
 * (inventory is not ported yet), with fixed ids so both backends start
 * from identical rows. Readers return compact, ordered rows of the
 * ledger, stock and audit tables.
 */
import { DAY } from './fixtures'
import { type Backend, type Envelope, T0 } from './harness'

export const CUST_A = 'cust-a'
export const CUST_B = 'cust-b'
export const CUST_GONE = 'cust-gone'
export const ITEM_A = 'item-a'
export const ITEM_B = 'item-b'
export const ITEM_SVC = 'item-svc'
export const ITEM_OFF = 'item-off'
export const ITEM_DEL = 'item-del'
export const WH = 'wh-main'
export const NANOID = /^[A-Za-z0-9_-]{21}$/
/** Default due date of a document dated T0 for a customer without terms. */
export const DUE30 = T0 + 30 * DAY

export async function insertCustomerRow(
  backend: Backend,
  c: {
    id: string
    code: string
    name: string
    terms?: number | null
    currency?: string
    deletedAt?: number | null
    salespersonId?: string | null
  }
): Promise<void> {
  await backend.exec(
    `INSERT INTO customers (id, code, name, default_currency, payment_terms_days, deleted_at, salesperson_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      c.id,
      c.code,
      c.name,
      c.currency ?? 'IDR',
      c.terms ?? null,
      c.deletedAt ?? null,
      c.salespersonId ?? null,
      T0 - DAY,
      T0 - DAY,
    ]
  )
}

export async function insertItemRow(
  backend: Backend,
  i: {
    id: string
    sku: string
    name: string
    cost?: string
    type?: 'stock' | 'service'
    active?: boolean
    deletedAt?: number | null
  }
): Promise<void> {
  await backend.exec(
    `INSERT INTO items (id, sku, name, uom, default_cost, is_active, deleted_at, item_type, created_at, updated_at)
     VALUES (?, ?, ?, 'pcs', ?, ?, ?, ?, ?, ?)`,
    [
      i.id,
      i.sku,
      i.name,
      i.cost ?? '0',
      i.active === false ? 0 : 1,
      i.deletedAt ?? null,
      i.type ?? 'stock',
      T0 - DAY,
      T0 - DAY,
    ]
  )
}

export async function setStock(
  backend: Backend,
  itemId: string,
  qty: string,
  avgCost: string,
  warehouseId = WH
): Promise<void> {
  await backend.exec(
    `INSERT INTO stock_levels (item_id, warehouse_id, qty, avg_cost) VALUES (?, ?, ?, ?)
     ON CONFLICT(item_id, warehouse_id) DO UPDATE SET qty = excluded.qty, avg_cost = excluded.avg_cost`,
    [itemId, warehouseId, qty, avgCost]
  )
}

/**
 * The standard sales world: two live customers (A: no terms ⇒ 30 days,
 * B: 14 days), one soft-deleted customer, stock items A (100 @ 1000.5)
 * and B (10 @ 2500), a service item, an inactive and a deleted item, and
 * the default warehouse MAIN.
 */
export async function seedSales(backend: Backend): Promise<void> {
  await insertCustomerRow(backend, { id: CUST_A, code: 'C-001', name: 'PT Alfa' })
  await insertCustomerRow(backend, { id: CUST_B, code: 'C-002', name: 'CV Beta', terms: 14 })
  await insertCustomerRow(backend, {
    id: CUST_GONE,
    code: 'C-009',
    name: 'PT Hilang',
    deletedAt: T0 - DAY,
  })
  await backend.exec(
    "INSERT INTO warehouses (id, code, name, is_default) VALUES (?, 'MAIN', ?, 1)",
    [WH, 'Gudang Utama']
  )
  await insertItemRow(backend, { id: ITEM_A, sku: 'SKU-A', name: 'Barang A', cost: '900' })
  await insertItemRow(backend, { id: ITEM_B, sku: 'SKU-B', name: 'Barang B', cost: '2400' })
  await insertItemRow(backend, { id: ITEM_SVC, sku: 'SVC-1', name: 'Jasa Pasang', type: 'service' })
  await insertItemRow(backend, { id: ITEM_OFF, sku: 'SKU-OFF', name: 'Nonaktif', active: false })
  await insertItemRow(backend, { id: ITEM_DEL, sku: 'SKU-DEL', name: 'Terhapus', deletedAt: T0 })
  await setStock(backend, ITEM_A, '100.0000', '1000.5000')
  await setStock(backend, ITEM_B, '10.0000', '2500.0000')
}

/** Close the books through `date` (YYYY-MM-DD) with the ported accounting channel. */
export async function closeThrough(
  backend: Backend,
  date: string | null,
  sender: number
): Promise<void> {
  const res = await backend.invoke('accounting:closePeriod', { closedThroughDate: date }, sender)
  if (res.ok !== true) throw new Error(`closePeriod failed: ${JSON.stringify(res)}`)
}

/** Local midnight (unix seconds) of a YYYY-MM-DD date, as the period lock computes it. */
export function localMidnight(date: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  return Math.floor(new Date(y, m - 1, d).getTime() / 1000)
}

// ── Readers ────────────────────────────────────────────────────────────────

export interface GlRow {
  ts: number
  ref: string | null
  refId: string | null
  memo: string
  by: string | null
  code: string
  dr: string
  cr: string
  ccy: string
  rate: string
  origCcy: string | null
  origAmt: string | null
}

/** Every journal line, entry by entry, with the account code. */
export async function journal(backend: Backend): Promise<GlRow[]> {
  return backend.sql<GlRow>(
    `SELECT e.ts_utc AS ts, e.ref_type AS ref, e.ref_id AS refId, e.memo AS memo, e.posted_by_user_id AS by,
            a.code AS code, l.debit AS dr, l.credit AS cr, l.currency_code AS ccy, l.fx_rate_locked AS rate,
            l.original_currency_code AS origCcy, l.original_amount AS origAmt
     FROM journal_entry_lines l
     JOIN journal_entries e ON e.id = l.journal_entry_id
     JOIN chart_of_accounts a ON a.id = l.account_id
     ORDER BY e.rowid, l.rowid`
  )
}

/** Compact GL lines: [ref, refId, ts, code, debit, credit]. */
export async function gl(
  backend: Backend
): Promise<Array<[string | null, string | null, number, string, string, string]>> {
  return (await journal(backend)).map((r) => [r.ref, r.refId, r.ts, r.code, r.dr, r.cr])
}

export async function stockRows(backend: Backend) {
  return backend.sql<{ item_id: string; warehouse_id: string; qty: string; avg_cost: string }>(
    'SELECT item_id, warehouse_id, qty, avg_cost FROM stock_levels ORDER BY item_id, warehouse_id'
  )
}

export async function movementRows(backend: Backend) {
  return backend.sql<{
    ts_utc: number
    item_id: string
    warehouse_id: string
    qty_in: string
    qty_out: string
    unit_cost: string
    ref_type: string | null
    ref_id: string | null
    created_by_user_id: string | null
  }>(
    `SELECT ts_utc, item_id, warehouse_id, qty_in, qty_out, unit_cost, ref_type, ref_id, created_by_user_id
     FROM stock_movements ORDER BY rowid`
  )
}

export interface AuditRow {
  actor: string | null
  entity: string
  entityId: string
  action: string
  before: unknown
  after: unknown
  ts: number
}

/** Audit rows (optionally of one entity), oldest first, JSON parsed. */
export async function auditRows(backend: Backend, entity?: string): Promise<AuditRow[]> {
  const rows = await backend.sql<{
    actor_user_id: string | null
    entity: string
    entity_id: string
    action: string
    before_json: string | null
    after_json: string | null
    ts_utc: number
  }>(
    `SELECT actor_user_id, entity, entity_id, action, before_json, after_json, ts_utc FROM audit_log
     ${entity === undefined ? '' : 'WHERE entity = ?'} ORDER BY rowid`,
    entity === undefined ? [] : [entity]
  )
  return rows.map((r) => ({
    actor: r.actor_user_id,
    entity: r.entity,
    entityId: r.entity_id,
    action: r.action,
    before: r.before_json === null ? null : JSON.parse(r.before_json),
    after: r.after_json === null ? null : JSON.parse(r.after_json),
    ts: r.ts_utc,
  }))
}

/** Entity / action pairs of the audit rows written after row number `from`. */
export async function auditTrail(backend: Backend, from = 0): Promise<string[]> {
  const rows = await backend.sql<{ entity: string; action: string }>(
    'SELECT entity, action FROM audit_log ORDER BY rowid'
  )
  return rows
    .slice(from)
    .filter((r) => r.action !== 'login')
    .map((r) => `${r.entity}:${r.action}`)
}

export async function count(backend: Backend, table: string): Promise<number> {
  const rows = await backend.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
  return rows[0]?.n ?? -1
}

/** Row counts of every table a sales write can touch (for "nothing written"). */
export async function footprint(backend: Backend): Promise<Record<string, number>> {
  const tables = [
    'sales_quotes',
    'sales_quote_lines',
    'sales_orders',
    'sales_order_lines',
    'sales_invoices',
    'sales_invoice_lines',
    'payments_received',
    'sales_credit_notes',
    'sales_credit_note_lines',
    'journal_entries',
    'journal_entry_lines',
    'stock_movements',
    'audit_log',
    'settings',
    'chart_of_accounts',
  ]
  const out: Record<string, number> = {}
  for (const t of tables) out[t] = await count(backend, t)
  return out
}

/** Full-state snapshot of the document tables (for "nothing changed"). */
export async function snapshot(backend: Backend): Promise<unknown> {
  return {
    quotes: await backend.sql('SELECT * FROM sales_quotes ORDER BY id'),
    orders: await backend.sql('SELECT * FROM sales_orders ORDER BY id'),
    invoices: await backend.sql('SELECT * FROM sales_invoices ORDER BY id'),
    invoiceLines: await backend.sql('SELECT * FROM sales_invoice_lines ORDER BY id'),
    payments: await backend.sql('SELECT * FROM payments_received ORDER BY id'),
    notes: await backend.sql('SELECT * FROM sales_credit_notes ORDER BY id'),
    stock: await stockRows(backend),
    counts: await footprint(backend),
  }
}

export async function seqConfig(backend: Backend, type: string): Promise<unknown> {
  const rows = await backend.sql<{ value: string }>('SELECT value FROM settings WHERE key = ?', [
    `sequence.config.${type}`,
  ])
  return rows[0] === undefined ? null : JSON.parse(rows[0].value)
}

export function guard(res: Envelope): { ok: unknown; code: unknown } {
  return { ok: res.ok, code: res.code }
}

// ── Expected shapes ───────────────────────────────────────────────────────

export interface InvoiceShape {
  id: string
  documentNumber: string | null
  customerId: string
  customerName: string | null
  salesOrderId: string | null
  salesQuoteId: string | null
  currencyCode: string
  fxRateLockedAt: number | null
  fxRateLocked: string
  subtotal: string
  taxAmount: string
  total: string
  amountPaid: string
  amountCredited: string
  balanceDue: string
  totalBase: string
  taxAmountBase: string
  balanceDueBase: string
  status: string
  issuedAtUtc: number | null
  postedAtUtc: number | null
  dueAtUtc: number | null
  voidedAtUtc: number | null
  createdAt: number
  updatedAt: number
}

export const INVOICE_KEYS = [
  'id',
  'documentNumber',
  'customerId',
  'customerName',
  'salesOrderId',
  'salesQuoteId',
  'currencyCode',
  'fxRateLockedAt',
  'fxRateLocked',
  'subtotal',
  'taxAmount',
  'total',
  'amountPaid',
  'amountCredited',
  'balanceDue',
  'totalBase',
  'taxAmountBase',
  'balanceDueBase',
  'status',
  'issuedAtUtc',
  'postedAtUtc',
  'dueAtUtc',
  'voidedAtUtc',
  'createdAt',
  'updatedAt',
]

/** An IDR invoice of customer A dated T0, with sensible defaults. */
export function inv(
  o: Pick<InvoiceShape, 'id' | 'documentNumber' | 'subtotal' | 'taxAmount' | 'total'> &
    Partial<InvoiceShape>
): InvoiceShape {
  return {
    id: o.id,
    documentNumber: o.documentNumber,
    customerId: o.customerId ?? CUST_A,
    customerName: o.customerName ?? 'PT Alfa',
    salesOrderId: o.salesOrderId ?? null,
    salesQuoteId: o.salesQuoteId ?? null,
    currencyCode: o.currencyCode ?? 'IDR',
    fxRateLockedAt: o.fxRateLockedAt ?? null,
    fxRateLocked: o.fxRateLocked ?? '1',
    subtotal: o.subtotal,
    taxAmount: o.taxAmount,
    total: o.total,
    amountPaid: o.amountPaid ?? '0.0000',
    amountCredited: o.amountCredited ?? '0.0000',
    balanceDue: o.balanceDue ?? o.total,
    totalBase: o.totalBase ?? o.total,
    taxAmountBase: o.taxAmountBase ?? o.taxAmount,
    balanceDueBase: o.balanceDueBase ?? o.balanceDue ?? o.total,
    status: o.status ?? 'draft',
    issuedAtUtc: o.issuedAtUtc === undefined ? T0 : o.issuedAtUtc,
    postedAtUtc: o.postedAtUtc ?? null,
    dueAtUtc: o.dueAtUtc === undefined ? DUE30 : o.dueAtUtc,
    voidedAtUtc: o.voidedAtUtc ?? null,
    createdAt: o.createdAt ?? T0,
    updatedAt: o.updatedAt ?? o.createdAt ?? T0,
  }
}

export interface DocShape {
  id: string
  documentNumber: string | null
  customerId: string
  customerName: string | null
  currencyCode: string
  fxRateLockedAt: number | null
  subtotal: string
  taxAmount: string
  total: string
  status: string
  issuedAtUtc: number | null
  createdAt: number
  updatedAt: number
}

export const DOC_KEYS = [
  'id',
  'documentNumber',
  'customerId',
  'customerName',
  'currencyCode',
  'fxRateLockedAt',
  'subtotal',
  'taxAmount',
  'total',
  'status',
  'issuedAtUtc',
  'createdAt',
  'updatedAt',
]

/** A quote / sales-order header of customer A created at T0. */
export function doc(
  o: Pick<DocShape, 'id' | 'documentNumber' | 'subtotal' | 'taxAmount' | 'total'> &
    Partial<DocShape>
): DocShape {
  return {
    id: o.id,
    documentNumber: o.documentNumber,
    customerId: o.customerId ?? CUST_A,
    customerName: o.customerName ?? 'PT Alfa',
    currencyCode: o.currencyCode ?? 'IDR',
    fxRateLockedAt: o.fxRateLockedAt ?? null,
    subtotal: o.subtotal,
    taxAmount: o.taxAmount,
    total: o.total,
    status: o.status ?? 'draft',
    issuedAtUtc: o.issuedAtUtc ?? null,
    createdAt: o.createdAt ?? T0,
    updatedAt: o.updatedAt ?? o.createdAt ?? T0,
  }
}

export interface PaymentShape {
  id: string
  customerId: string
  currencyCode: string
  amount: string
  amountBase: string | null
  appliedToInvoiceId: string
  paidAtUtc: number
  method: string | null
  reference: string | null
  cashAccountCode: string | null
  voidedAtUtc: number | null
}

export const PAYMENT_KEYS = [
  'id',
  'customerId',
  'currencyCode',
  'amount',
  'amountBase',
  'appliedToInvoiceId',
  'paidAtUtc',
  'method',
  'reference',
  'cashAccountCode',
  'voidedAtUtc',
]

export function pay(
  o: Pick<PaymentShape, 'id' | 'amount' | 'appliedToInvoiceId'> & Partial<PaymentShape>
): PaymentShape {
  return {
    id: o.id,
    customerId: o.customerId ?? CUST_A,
    currencyCode: o.currencyCode ?? 'IDR',
    amount: o.amount,
    amountBase: o.amountBase === undefined ? o.amount : o.amountBase,
    appliedToInvoiceId: o.appliedToInvoiceId,
    paidAtUtc: o.paidAtUtc ?? T0,
    method: o.method ?? null,
    reference: o.reference ?? null,
    cashAccountCode: o.cashAccountCode ?? null,
    voidedAtUtc: o.voidedAtUtc ?? null,
  }
}

/** The standard two-line invoice request (DPP 40 000, PPN 11 % = 4 400). */
export const STD_LINES = [
  { itemId: ITEM_A, qty: '2', unitPrice: '15000', taxRate: '11' },
  { itemId: ITEM_B, qty: '1', unitPrice: '10000', taxRate: '11' },
]
