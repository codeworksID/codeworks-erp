/**
 * Parity kit for the purchasing group (purchasing:*): fixed suppliers,
 * items, a default warehouse and the system ledger accounts (fixed ids, so
 * no lazily created account carries a random id), plus read-back helpers
 * for documents, the ledger, stock and the audit log.
 *
 * Every fixture is plain SQL through `backend.exec`, so both backends start
 * from identical rows. Nothing here reads the clock.
 */
import { expect } from 'vitest'
import { ADMIN_WINDOW, DAY, insertAccount, insertItem, insertWarehouse } from './fixtures'
import { type Backend, type Envelope, T0 } from './harness'

export const NANOID = /^[A-Za-z0-9_-]{21}$/
export const GUEST_WINDOW = 3

export const SUP = 'sup-a'
export const SUP_B = 'sup-b'
export const SUP_GONE = 'sup-gone'
export const ITEM = 'item-a'
export const ITEM_B = 'item-b'
export const SERVICE = 'item-svc'
export const ITEM_OFF = 'item-off'
export const ITEM_GONE = 'item-gone'
export const WH = 'wh-main'

/** Ledger account id per system code (fixed ids, inserted by `seedPurchasing`). */
export const ACC: Record<string, string> = {
  '1100': 'acc-1100',
  '1110': 'acc-1110',
  '1300': 'acc-1300',
  '1400': 'acc-1400',
  '2100': 'acc-2100',
  '2150': 'acc-2150',
  '5100': 'acc-5100',
  '5300': 'acc-5300',
  '5900': 'acc-5900',
}

const ACCOUNTS: Array<{
  code: string
  name: string
  type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense'
}> = [
  { code: '1100', name: 'Kas', type: 'asset' },
  { code: '1110', name: 'Bank', type: 'asset' },
  { code: '1300', name: 'Persediaan', type: 'asset' },
  { code: '1400', name: 'PPN Masukan', type: 'asset' },
  { code: '2100', name: 'Hutang Usaha', type: 'liability' },
  { code: '2150', name: 'Barang Diterima Belum Ditagih', type: 'liability' },
  { code: '5100', name: 'Harga Pokok Penjualan', type: 'expense' },
  { code: '5300', name: 'Selisih Persediaan', type: 'expense' },
  { code: '5900', name: 'Beban Lain-lain', type: 'expense' },
]

export interface SupplierRow {
  id: string
  code: string
  name: string
  currency: string
  terms: number | null
  deletedAt?: number | null
}

export const SUPPLIERS: SupplierRow[] = [
  { id: SUP, code: 'SUP-A', name: 'PT Alpha Supplies', currency: 'IDR', terms: 14 },
  { id: SUP_B, code: 'SUP-B', name: 'CV Beta 100% Jaya', currency: 'USD', terms: null },
  {
    id: SUP_GONE,
    code: 'SUP-X',
    name: 'PT Gone',
    currency: 'IDR',
    terms: 7,
    deletedAt: T0 - DAY,
  },
]

export async function insertSupplierRow(backend: Backend, s: SupplierRow): Promise<void> {
  await backend.exec(
    `INSERT INTO suppliers (id, code, name, default_currency, payment_terms_days, deleted_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [s.id, s.code, s.name, s.currency, s.terms, s.deletedAt ?? null, T0 - 30 * DAY, T0 - 30 * DAY]
  )
}

/** Suppliers, items, the default warehouse and the system accounts. */
export async function seedPurchasing(backend: Backend): Promise<void> {
  for (const s of SUPPLIERS) await insertSupplierRow(backend, s)
  const at = T0 - 30 * DAY
  await insertItem(backend, { id: ITEM, sku: 'SKU-A', name: 'Kertas A4', at })
  await insertItem(backend, { id: ITEM_B, sku: 'SKU-B', name: 'Tinta Hitam', at })
  await insertItem(backend, {
    id: SERVICE,
    sku: 'SVC-1',
    name: 'Jasa Servis',
    itemType: 'service',
    at,
  })
  await insertItem(backend, { id: ITEM_OFF, sku: 'SKU-OFF', name: 'Nonaktif', at })
  await backend.exec('UPDATE items SET is_active = 0 WHERE id = ?', [ITEM_OFF])
  await insertItem(backend, { id: ITEM_GONE, sku: 'SKU-GONE', name: 'Dihapus', at })
  await backend.exec('UPDATE items SET deleted_at = ? WHERE id = ?', [at, ITEM_GONE])
  await insertWarehouse(backend, WH)
  for (const a of ACCOUNTS) {
    await insertAccount(backend, { id: ACC[a.code] as string, ...a })
  }
}

/** One fx_rates row (quote units per 1 base, as every fx_rates row). */
export async function insertRate(
  backend: Backend,
  r: { id: string; base: string; quote: string; rate: string; asOf: number }
): Promise<void> {
  await backend.exec(
    'INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES (?, ?, ?, ?, ?, ?)',
    [r.id, r.base, r.quote, r.rate, r.asOf, 'manual']
  )
}

// ── calls ────────────────────────────────────────────────────────────────

export function caller(backend: Backend) {
  return (channel: string, payload: unknown, sender: number = ADMIN_WINDOW) =>
    backend.invoke(channel, payload, sender)
}

export function guard(res: Envelope): { ok: unknown; code: unknown } {
  return { ok: res.ok, code: res.code }
}

export async function expectInvalid(
  backend: Backend,
  channel: string,
  payloads: unknown[],
  sender = ADMIN_WINDOW
): Promise<void> {
  const before = await snapshot(backend)
  for (const p of payloads) {
    const res = await backend.invoke(channel, p, sender)
    expect(guard(res), `${channel} ${JSON.stringify(p).slice(0, 200)}`).toEqual({
      ok: false,
      code: 'IPC_VALIDATION_FAILED',
    })
  }
  expect(await snapshot(backend)).toEqual(before)
}

export function err(code: string, message: string): Envelope {
  return { ok: false, code, message }
}

// ── read-back ────────────────────────────────────────────────────────────

const COUNTED = [
  'purchase_orders',
  'purchase_order_lines',
  'vendor_bills',
  'vendor_bill_lines',
  'payments_made',
  'purchase_debit_notes',
  'purchase_debit_note_lines',
  'stock_movements',
  'stock_levels',
  'journal_entries',
  'journal_entry_lines',
  'audit_log',
  'chart_of_accounts',
  'cash_accounts',
  'warehouses',
] as const

/**
 * Everything a refused call must leave alone: row counts, document states,
 * stock levels and the sequence counters.
 */
export async function snapshot(backend: Backend): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {}
  for (const t of COUNTED) {
    const rows = await backend.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`)
    out[t] = rows[0]?.n
  }
  out.pos = await backend.sql(
    'SELECT id, status, supplier_id, subtotal, total, issued_at_utc, deleted_at, updated_at FROM purchase_orders ORDER BY id'
  )
  out.bills = await backend.sql(
    'SELECT id, status, supplier_id, purchase_order_id, total, posted_at_utc, voided_at_utc, deleted_at, updated_at FROM vendor_bills ORDER BY id'
  )
  out.payments = await backend.sql('SELECT id, voided_at_utc FROM payments_made ORDER BY id')
  out.notes = await backend.sql(
    'SELECT id, status, total_base, posted_at_utc, voided_at_utc FROM purchase_debit_notes ORDER BY id'
  )
  out.stock = await backend.sql(
    'SELECT item_id, warehouse_id, qty, avg_cost FROM stock_levels ORDER BY item_id, warehouse_id'
  )
  out.receipts = await backend.sql('SELECT id, status, bill_id FROM goods_receipts ORDER BY id')
  out.settings = await backend.sql(
    "SELECT key, value FROM settings WHERE key LIKE 'sequence.config.%' ORDER BY key"
  )
  return out
}

export interface LedgerLine {
  code: string
  debit: string
  credit: string
  currency: string
  rate: string
  originalCurrency: string | null
  originalAmount: string | null
}

export interface LedgerEntry {
  ts: number
  memo: string
  refType: string
  refId: string
  postedBy: string | null
  lines: LedgerLine[]
}

/** Journal entries for one document (`refType` and its `_void`), oldest first. */
export async function ledger(
  backend: Backend,
  refId: string,
  refTypes: string[]
): Promise<LedgerEntry[]> {
  const entries = await backend.sql<{
    id: string
    ts_utc: number
    memo: string
    ref_type: string
    ref_id: string
    posted_by_user_id: string | null
  }>(
    `SELECT id, ts_utc, memo, ref_type, ref_id, posted_by_user_id FROM journal_entries
     WHERE ref_id = ? AND ref_type IN (${refTypes.map(() => '?').join(', ')}) AND deleted_at IS NULL
     ORDER BY rowid`,
    [refId, ...refTypes]
  )
  const out: LedgerEntry[] = []
  for (const e of entries) {
    const lines = await backend.sql<{
      code: string
      debit: string
      credit: string
      currency_code: string
      fx_rate_locked: string
      original_currency_code: string | null
      original_amount: string | null
    }>(
      `SELECT a.code, l.debit, l.credit, l.currency_code, l.fx_rate_locked, l.original_currency_code, l.original_amount
       FROM journal_entry_lines l JOIN chart_of_accounts a ON a.id = l.account_id
       WHERE l.journal_entry_id = ? ORDER BY l.rowid`,
      [e.id]
    )
    out.push({
      ts: e.ts_utc,
      memo: e.memo,
      refType: e.ref_type,
      refId: e.ref_id,
      postedBy: e.posted_by_user_id,
      lines: lines.map((l) => ({
        code: l.code,
        debit: l.debit,
        credit: l.credit,
        currency: l.currency_code,
        rate: l.fx_rate_locked,
        originalCurrency: l.original_currency_code,
        originalAmount: l.original_amount,
      })),
    })
  }
  return out
}

/** One base-currency (IDR) ledger line. */
export function idr(code: string, debit: string, credit: string): LedgerLine {
  return {
    code,
    debit,
    credit,
    currency: 'IDR',
    rate: '1',
    originalCurrency: null,
    originalAmount: null,
  }
}

/** One ledger line of a foreign document (base amount, locked rate, original amount). */
export function fx(
  code: string,
  debit: string,
  credit: string,
  rate: string,
  ccy: string,
  original: string | null
): LedgerLine {
  return {
    code,
    debit,
    credit,
    currency: 'IDR',
    rate,
    originalCurrency: ccy,
    originalAmount: original,
  }
}

export async function movements(backend: Backend, refId: string) {
  return backend.sql(
    `SELECT ts_utc, item_id, warehouse_id, qty_in, qty_out, unit_cost, ref_type, ref_id, created_by_user_id
     FROM stock_movements WHERE ref_id = ? ORDER BY rowid`,
    [refId]
  )
}

export async function stockLevels(backend: Backend) {
  return backend.sql(
    'SELECT item_id, warehouse_id, qty, avg_cost FROM stock_levels ORDER BY item_id, warehouse_id'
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

export async function auditRows(
  backend: Backend,
  entity: string,
  entityId?: string
): Promise<AuditRow[]> {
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
     WHERE entity = ?${entityId === undefined ? '' : ' AND entity_id = ?'} ORDER BY rowid`,
    entityId === undefined ? [entity] : [entity, entityId]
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

export async function sequenceSetting(backend: Backend, type: string): Promise<unknown> {
  const rows = await backend.sql<{ value: string }>('SELECT value FROM settings WHERE key = ?', [
    `sequence.config.${type}`,
  ])
  return rows[0] === undefined ? null : JSON.parse(rows[0].value)
}

// ── expected shapes ──────────────────────────────────────────────────────

export const VENDOR_BILL_KEYS = [
  'id',
  'documentNumber',
  'supplierId',
  'supplierName',
  'purchaseOrderId',
  'currencyCode',
  'fxRateLockedAt',
  'fxRateLocked',
  'subtotal',
  'taxAmount',
  'total',
  'amountPaid',
  'amountDebited',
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

export const PURCHASE_ORDER_KEYS = [
  'id',
  'documentNumber',
  'supplierId',
  'supplierName',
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

export const PAYMENT_KEYS = [
  'id',
  'supplierId',
  'currencyCode',
  'amount',
  'amountBase',
  'appliedToBillId',
  'paidAtUtc',
  'method',
  'reference',
  'cashAccountCode',
  'voidedAtUtc',
]

export const DEBIT_NOTE_KEYS = [
  'id',
  'documentNumber',
  'supplierId',
  'supplierName',
  'billId',
  'billDocumentNumber',
  'currencyCode',
  'fxRateLocked',
  'subtotal',
  'taxAmount',
  'total',
  'totalBase',
  'status',
  'reason',
  'issuedAtUtc',
  'postedAtUtc',
  'voidedAtUtc',
  'createdAt',
  'updatedAt',
]

// ── the standard documents ───────────────────────────────────────────────

/**
 * The standard IDR bill: 10 × 15000 + 3 × 2500.5 at 11 % PPN.
 * DPP 157501.5 → PPN 17325.165 rounded DOWN to 17325 (IDR rule);
 * line shares 16500 and the remainder 825.
 */
export const STD_LINES = [
  { itemId: ITEM, qty: '10', unitCost: '15000', taxRate: '11' },
  { itemId: ITEM_B, qty: '3', unitCost: '2500.5', taxRate: '11' },
]

/** The standard IDR draft bill (see STD_LINES) as the channels show it. */
export function stdBill(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    documentNumber: 'BILL-001/2027',
    supplierId: SUP,
    supplierName: 'PT Alpha Supplies',
    purchaseOrderId: null,
    currencyCode: 'IDR',
    fxRateLockedAt: null,
    fxRateLocked: '1',
    subtotal: '157501.5000',
    taxAmount: '17325.0000',
    total: '174826.5000',
    amountPaid: '0.0000',
    amountDebited: '0.0000',
    balanceDue: '174826.5000',
    totalBase: '174826.5000',
    taxAmountBase: '17325.0000',
    balanceDueBase: '174826.5000',
    status: 'draft',
    issuedAtUtc: T0,
    postedAtUtc: null,
    dueAtUtc: T0 + 14 * DAY,
    voidedAtUtc: null,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  }
}

export function stdLines(billId: string, ids: string[]): Record<string, unknown>[] {
  return [
    {
      id: ids[0],
      vendorBillId: billId,
      itemId: ITEM,
      qty: '10.0000',
      unitCost: '15000.0000',
      lineTotal: '166500.0000',
      taxRate: '11',
      currencyCode: 'IDR',
      fxRateLockedAt: null,
    },
    {
      id: ids[1],
      vendorBillId: billId,
      itemId: ITEM_B,
      qty: '3.0000',
      unitCost: '2500.5000',
      lineTotal: '8326.5000',
      taxRate: '11',
      currencyCode: 'IDR',
      fxRateLockedAt: null,
    },
  ]
}

export async function createBill(
  backend: Backend,
  payload: Record<string, unknown> = {}
): Promise<string> {
  const res = await backend.invoke(
    'purchasing:createVendorBill',
    { supplierId: SUP, currencyCode: 'IDR', lines: STD_LINES, ...payload },
    ADMIN_WINDOW
  )
  if (res.ok !== true) throw new Error(`createVendorBill failed: ${JSON.stringify(res)}`)
  return (res.vendorBill as { id: string }).id
}

export async function postBill(backend: Backend, billId: string): Promise<Envelope> {
  const res = await backend.invoke('purchasing:postVendorBill', { billId }, ADMIN_WINDOW)
  if (res.ok !== true) throw new Error(`postVendorBill failed: ${JSON.stringify(res)}`)
  return res
}

export async function createPostedBill(
  backend: Backend,
  payload: Record<string, unknown> = {}
): Promise<string> {
  const id = await createBill(backend, payload)
  await postBill(backend, id)
  return id
}

export async function pay(
  backend: Backend,
  billId: string,
  amount: string,
  extra: Record<string, unknown> = {}
): Promise<string> {
  const res = await backend.invoke(
    'purchasing:recordPaymentMade',
    { supplierId: SUP, billId, amount, currencyCode: 'IDR', ...extra },
    ADMIN_WINDOW
  )
  if (res.ok !== true) throw new Error(`recordPaymentMade failed: ${JSON.stringify(res)}`)
  return (res.payment as { id: string }).id
}

export async function createPo(
  backend: Backend,
  payload: Record<string, unknown> = {}
): Promise<string> {
  const res = await backend.invoke(
    'purchasing:createPurchaseOrder',
    {
      supplierId: SUP,
      currencyCode: 'IDR',
      lines: [
        { itemId: ITEM, description: 'Kertas', qty: '10', unitPrice: '15000', taxRate: '11' },
      ],
      ...payload,
    },
    ADMIN_WINDOW
  )
  if (res.ok !== true) throw new Error(`createPurchaseOrder failed: ${JSON.stringify(res)}`)
  return (res.purchaseOrder as { id: string }).id
}

/** A PO moved draft → sent → confirmed. */
export async function confirmedPo(
  backend: Backend,
  payload: Record<string, unknown> = {}
): Promise<string> {
  const id = await createPo(backend, payload)
  for (const status of ['sent', 'confirmed']) {
    const res = await backend.invoke(
      'purchasing:updatePurchaseOrderStatus',
      { id, status },
      ADMIN_WINDOW
    )
    if (res.ok !== true) throw new Error(`PO ${status} failed: ${JSON.stringify(res)}`)
  }
  return id
}

export async function closePeriod(backend: Backend, date: string | null): Promise<void> {
  const res = await backend.invoke(
    'accounting:closePeriod',
    { closedThroughDate: date },
    ADMIN_WINDOW
  )
  if (res.ok !== true) throw new Error(`closePeriod failed: ${JSON.stringify(res)}`)
}

export function periodClosed(ts: number, date: string): Envelope {
  return err(
    'PURCHASING_PERIOD_CLOSED',
    `period_closed: ${new Date(ts * 1000).toISOString()} is on/before closed date ${date}`
  )
}
