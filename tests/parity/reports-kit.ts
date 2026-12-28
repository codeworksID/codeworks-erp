/**
 * Parity kit — shared fixtures for reports.test.ts, reports-corners.test.ts
 * and budget.test.ts.
 *
 * Every report reads ledger and document rows that belong to modules not
 * ported yet (sales, purchasing, inventory), so the rows are inserted with
 * plain SQL through `backend.exec`. The same statements run on both
 * backends. Every id and timestamp is explicit.
 *
 * Dates: report buckets, the fiscal year and the budget months are LOCAL
 * time. Fixtures are therefore placed with `local(...)`, a local wall-clock
 * instant, so the bucket keys ('2027-01', '2026-12-31') are the same in
 * every zone; the bucket bounds are computed in the test the same way.
 */
import type { Backend, Envelope } from './harness'

/** Unix seconds of a LOCAL wall-clock time (month is 1-based). */
export function local(y: number, m: number, d: number, h = 12, min = 0, s = 0): number {
  return Math.floor(new Date(y, m - 1, d, h, min, s).getTime() / 1000)
}

/** Unix seconds of local midnight that starts `y-m-d`. */
export function dayStart(y: number, m: number, d: number): number {
  return local(y, m, d, 0, 0, 0)
}

/** [first second, last second] of local month `m` of `y`. */
export function monthRange(y: number, m: number): { from: number; to: number } {
  return { from: dayStart(y, m, 1), to: dayStart(y, m + 1, 1) - 1 }
}

export function guard(res: Envelope): { ok: unknown; code: unknown } {
  return { ok: res.ok, code: res.code }
}

export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense'

export async function insertChartAccount(
  backend: Backend,
  a: { id: string; code: string; name: string; type: AccountType; active?: boolean }
): Promise<void> {
  await backend.exec(
    'INSERT INTO chart_of_accounts (id, code, name, type, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0)',
    [a.id, a.code, a.name, a.type, a.active === false ? 0 : 1]
  )
}

/** The chart used by the GL reports (fixed ids). */
export const A = {
  kas: 'acc-1100',
  bank: 'acc-1110',
  ar: 'acc-1200',
  inventory: 'acc-1300',
  ppnIn: 'acc-1400',
  ap: 'acc-2100',
  ppnOut: 'acc-2200',
  capital: 'acc-3100',
  sales: 'acc-4100',
  service: 'acc-4150',
  returns: 'acc-4200',
  cogs: 'acc-5100',
  salary: 'acc-6100',
  rent: 'acc-6200',
} as const

export const CHART: ReadonlyArray<{ id: string; code: string; name: string; type: AccountType }> = [
  { id: A.kas, code: '1100', name: 'Kas', type: 'asset' },
  { id: A.bank, code: '1110', name: 'Bank', type: 'asset' },
  { id: A.ar, code: '1200', name: 'Piutang Usaha', type: 'asset' },
  { id: A.inventory, code: '1300', name: 'Persediaan', type: 'asset' },
  { id: A.ppnIn, code: '1400', name: 'PPN Masukan', type: 'asset' },
  { id: A.ap, code: '2100', name: 'Hutang Usaha', type: 'liability' },
  { id: A.ppnOut, code: '2200', name: 'PPN Keluaran', type: 'liability' },
  { id: A.capital, code: '3100', name: 'Modal Disetor', type: 'equity' },
  { id: A.sales, code: '4100', name: 'Penjualan', type: 'revenue' },
  { id: A.service, code: '4150', name: 'Pendapatan Jasa', type: 'revenue' },
  { id: A.returns, code: '4200', name: 'Retur Penjualan', type: 'revenue' },
  { id: A.cogs, code: '5100', name: 'Harga Pokok Penjualan', type: 'expense' },
  { id: A.salary, code: '6100', name: 'Beban Gaji', type: 'expense' },
  { id: A.rent, code: '6200', name: 'Beban Sewa', type: 'expense' },
]

export async function insertChart(backend: Backend): Promise<void> {
  for (const a of CHART) await insertChartAccount(backend, a)
}

export interface JLine {
  account: string
  debit?: string
  credit?: string
  currency?: string
  rate?: string
}

/**
 * One journal entry. Line ids are `<id>-1`, `<id>-2`, … in the given order
 * (rowid order = insertion order). `createdAt` defaults to `ts`.
 */
export async function journal(
  backend: Backend,
  e: {
    id: string
    ts: number
    memo?: string
    refType?: string | null
    refId?: string | null
    deletedAt?: number | null
    createdAt?: number
    lines: JLine[]
  }
): Promise<void> {
  await backend.exec(
    'INSERT INTO journal_entries (id, ts_utc, memo, ref_type, ref_id, deleted_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [
      e.id,
      e.ts,
      e.memo ?? `memo ${e.id}`,
      e.refType ?? null,
      e.refId ?? null,
      e.deletedAt ?? null,
      e.createdAt ?? e.ts,
    ]
  )
  let n = 0
  for (const l of e.lines) {
    n += 1
    await backend.exec(
      `INSERT INTO journal_entry_lines (id, journal_entry_id, account_id, debit, credit, currency_code, fx_rate_locked, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        `${e.id}-${n}`,
        e.id,
        l.account,
        l.debit ?? '0',
        l.credit ?? '0',
        l.currency ?? 'IDR',
        l.rate ?? '1',
        e.createdAt ?? e.ts,
      ]
    )
  }
}

// ── Parties and items ───────────────────────────────────────────────────

export async function customer(
  backend: Backend,
  c: {
    id: string
    code: string
    name: string
    address?: string | null
    email?: string | null
    taxId?: string | null
    taxIdType?: string | null
    taxCountry?: string | null
    nitku?: string | null
    ppnCollector?: string | null
  }
): Promise<void> {
  await backend.exec(
    `INSERT INTO customers (id, code, name, email, address, default_currency, tax_id, tax_id_type, tax_country,
       nitku, ppn_collector, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'IDR', ?, ?, ?, ?, ?, 0, 0)`,
    [
      c.id,
      c.code,
      c.name,
      c.email ?? null,
      c.address === undefined ? 'Jl. Merdeka 1, Jakarta' : c.address,
      c.taxId ?? null,
      c.taxIdType ?? null,
      c.taxCountry ?? null,
      c.nitku ?? null,
      c.ppnCollector ?? null,
    ]
  )
}

export async function supplier(
  backend: Backend,
  s: { id: string; code: string; name: string; taxId?: string | null }
): Promise<void> {
  await backend.exec(
    `INSERT INTO suppliers (id, code, name, address, default_currency, tax_id, created_at, updated_at)
     VALUES (?, ?, ?, 'Jl. Pemasok 2', 'IDR', ?, 0, 0)`,
    [s.id, s.code, s.name, s.taxId ?? null]
  )
}

export async function item(
  backend: Backend,
  i: {
    id: string
    sku: string
    name: string
    uom?: string
    itemType?: 'stock' | 'service'
    efakturOpt?: string | null
    efakturCode?: string | null
    efakturUnit?: string | null
  }
): Promise<void> {
  await backend.exec(
    `INSERT INTO items (id, sku, name, uom, item_type, efaktur_opt, efaktur_code, efaktur_unit, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`,
    [
      i.id,
      i.sku,
      i.name,
      i.uom ?? 'pcs',
      i.itemType ?? 'stock',
      i.efakturOpt ?? null,
      i.efakturCode ?? null,
      i.efakturUnit ?? null,
    ]
  )
}

// ── Documents ───────────────────────────────────────────────────────────

export interface DocLine {
  item: string
  qty: string
  price: string
  taxRate?: string
}

export interface DocFixture {
  id: string
  party: string
  number?: string | null
  status: string
  subtotal: string
  tax: string
  total: string
  currency?: string
  rate?: string
  /** issued_at_utc (the document date). */
  issuedAt?: number | null
  postedAt?: number | null
  createdAt: number
  deletedAt?: number | null
  dueAt?: number | null
  lines?: DocLine[]
}

export async function salesInvoice(backend: Backend, f: DocFixture): Promise<void> {
  await backend.exec(
    `INSERT INTO sales_invoices (id, customer_id, currency_code, fx_rate_locked, subtotal, tax_amount, total, status,
       posted_at_utc, due_at_utc, deleted_at, created_at, updated_at, document_number, issued_at_utc)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      f.id,
      f.party,
      f.currency ?? 'IDR',
      f.rate ?? '1',
      f.subtotal,
      f.tax,
      f.total,
      f.status,
      f.postedAt ?? null,
      f.dueAt ?? null,
      f.deletedAt ?? null,
      f.createdAt,
      f.createdAt,
      f.number === undefined ? `INV-${f.id}` : f.number,
      f.issuedAt === undefined ? f.createdAt : f.issuedAt,
    ]
  )
  let n = 0
  for (const l of f.lines ?? []) {
    n += 1
    await backend.exec(
      `INSERT INTO sales_invoice_lines (id, sales_invoice_id, item_id, qty, unit_price, line_total, tax_rate, currency_code)
       VALUES (?, ?, ?, ?, ?, '0', ?, ?)`,
      [`${f.id}-l${n}`, f.id, l.item, l.qty, l.price, l.taxRate ?? '0', f.currency ?? 'IDR']
    )
  }
}

export async function creditNote(
  backend: Backend,
  f: DocFixture & { invoiceId?: string | null }
): Promise<void> {
  await backend.exec(
    `INSERT INTO sales_credit_notes (id, document_number, customer_id, invoice_id, currency_code, fx_rate_locked,
       subtotal, tax_amount, total, status, issued_at_utc, posted_at_utc, deleted_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      f.id,
      f.number === undefined ? `CN-${f.id}` : f.number,
      f.party,
      f.invoiceId ?? null,
      f.currency ?? 'IDR',
      f.rate ?? '1',
      f.subtotal,
      f.tax,
      f.total,
      f.status,
      f.issuedAt === undefined ? f.createdAt : f.issuedAt,
      f.postedAt ?? null,
      f.deletedAt ?? null,
      f.createdAt,
      f.createdAt,
    ]
  )
  let n = 0
  for (const l of f.lines ?? []) {
    n += 1
    await backend.exec(
      `INSERT INTO sales_credit_note_lines (id, credit_note_id, item_id, qty, unit_price, tax_rate, line_subtotal)
       VALUES (?, ?, ?, ?, ?, ?, '0')`,
      [`${f.id}-l${n}`, f.id, l.item, l.qty, l.price, l.taxRate ?? '0']
    )
  }
}

export async function vendorBill(backend: Backend, f: DocFixture): Promise<void> {
  await backend.exec(
    `INSERT INTO vendor_bills (id, supplier_id, currency_code, fx_rate_locked, subtotal, tax_amount, total, status,
       posted_at_utc, due_at_utc, deleted_at, created_at, updated_at, document_number, issued_at_utc)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      f.id,
      f.party,
      f.currency ?? 'IDR',
      f.rate ?? '1',
      f.subtotal,
      f.tax,
      f.total,
      f.status,
      f.postedAt ?? null,
      f.dueAt ?? null,
      f.deletedAt ?? null,
      f.createdAt,
      f.createdAt,
      f.number === undefined ? `BILL-${f.id}` : f.number,
      f.issuedAt === undefined ? f.createdAt : f.issuedAt,
    ]
  )
}

export async function debitNote(
  backend: Backend,
  f: DocFixture & { billId?: string | null }
): Promise<void> {
  await backend.exec(
    `INSERT INTO purchase_debit_notes (id, document_number, supplier_id, bill_id, currency_code, fx_rate_locked,
       subtotal, tax_amount, total, status, issued_at_utc, posted_at_utc, deleted_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      f.id,
      f.number === undefined ? `DN-${f.id}` : f.number,
      f.party,
      f.billId ?? null,
      f.currency ?? 'IDR',
      f.rate ?? '1',
      f.subtotal,
      f.tax,
      f.total,
      f.status,
      f.issuedAt === undefined ? f.createdAt : f.issuedAt,
      f.postedAt ?? null,
      f.deletedAt ?? null,
      f.createdAt,
      f.createdAt,
    ]
  )
}

/** One stock movement (COGS source for sales by item). */
export async function movement(
  backend: Backend,
  m: {
    id: string
    item: string
    qtyIn?: string
    qtyOut?: string
    unitCost: string
    refType: string
    refId: string
    at: number
  }
): Promise<void> {
  await backend.exec(
    `INSERT INTO stock_movements (id, ts_utc, item_id, warehouse_id, qty_in, qty_out, unit_cost, ref_type, ref_id)
     VALUES (?, ?, ?, 'wh-1', ?, ?, ?, ?, ?)`,
    [m.id, m.at, m.item, m.qtyIn ?? '0', m.qtyOut ?? '0', m.unitCost, m.refType, m.refId]
  )
}

export async function warehouse(backend: Backend): Promise<void> {
  await backend.exec(
    "INSERT INTO warehouses (id, code, name, is_default) VALUES ('wh-1', 'WH-1', 'Gudang Utama', 1)"
  )
}

export async function stockLevel(
  backend: Backend,
  itemId: string,
  qty: string,
  avgCost: string
): Promise<void> {
  await backend.exec(
    "INSERT INTO stock_levels (item_id, warehouse_id, qty, avg_cost) VALUES (?, 'wh-1', ?, ?)",
    [itemId, qty, avgCost]
  )
}

export interface AuditRow {
  entity: string
  entity_id: string
  action: string
  actor_user_id: string | null
  before_json: string | null
  after_json: string | null
  ts_utc: number
}

export async function auditRows(backend: Backend, entity: string): Promise<AuditRow[]> {
  return backend.sql<AuditRow>(
    `SELECT entity, entity_id, action, actor_user_id, before_json, after_json, ts_utc
     FROM audit_log WHERE entity = ? ORDER BY rowid`,
    [entity]
  )
}
