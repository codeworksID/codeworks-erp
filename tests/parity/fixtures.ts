/**
 * Parity fixtures for the base-data plan.
 *
 * Sales, purchasing, inventory and accounting are not ported to Rust yet,
 * so the documents that summaries, notifications and search read are
 * inserted with plain SQL through `backend.exec`. The same statements run
 * against both backends, so both start from identical rows.
 *
 * Every helper takes explicit ids and timestamps: nothing here depends on
 * the clock or on nanoid.
 */
import { type Backend, login, ROOT, STAFF } from './harness'

export const ADMIN_WINDOW = 1
export const STAFF_WINDOW = 2
export const DAY = 86_400

/** Signs in root (admin) on window 1 and staff (user) on window 2. */
export async function signInBoth(backend: Backend): Promise<{ rootId: string; staffId: string }> {
  const root = await backend.seedUser(ROOT)
  const staff = await backend.seedUser(STAFF)
  await login(backend, ROOT, ADMIN_WINDOW)
  await login(backend, STAFF, STAFF_WINDOW)
  return { rootId: root.id, staffId: staff.id }
}

/**
 * Calls a channel and reports a handler failure the same way for both
 * backends. The TypeScript main process lets an unmapped error reject the
 * IPC promise; the Rust core never panics and answers with an
 * `INTERNAL_ERROR` envelope carrying the same message.
 */
export async function invokeOutcome(
  backend: Backend,
  channel: string,
  payload: unknown,
  sender: number
): Promise<
  { kind: 'envelope'; value: Record<string, unknown> } | { kind: 'failure'; message: string }
> {
  try {
    const value = await backend.invoke(channel, payload, sender)
    if (
      backend.name === 'rust' &&
      value.ok === false &&
      value.code === 'INTERNAL_ERROR' &&
      typeof value.message === 'string'
    ) {
      return { kind: 'failure', message: value.message }
    }
    return { kind: 'envelope', value }
  } catch (err) {
    return { kind: 'failure', message: err instanceof Error ? err.message : String(err) }
  }
}

// ── Parties ────────────────────────────────────────────────────────────────

export async function insertCustomer(
  backend: Backend,
  c: { id: string; code: string; name: string; at: number; phone?: string; email?: string }
): Promise<void> {
  await backend.exec(
    'INSERT INTO customers (id, code, name, email, phone, default_currency, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [c.id, c.code, c.name, c.email ?? null, c.phone ?? null, 'IDR', c.at, c.at]
  )
}

export async function insertSupplier(
  backend: Backend,
  s: { id: string; code: string; name: string; at: number }
): Promise<void> {
  await backend.exec(
    'INSERT INTO suppliers (id, code, name, default_currency, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    [s.id, s.code, s.name, 'IDR', s.at, s.at]
  )
}

// ── Sales ──────────────────────────────────────────────────────────────────

export interface InvoiceFixture {
  id: string
  customerId: string
  number: string | null
  total: string
  status: 'draft' | 'posted' | 'paid' | 'void'
  currency?: string
  rate?: string
  postedAt?: number | null
  dueAt?: number | null
  voidedAt?: number | null
  createdAt: number
  updatedAt?: number
  deletedAt?: number | null
}

export async function insertInvoice(backend: Backend, f: InvoiceFixture): Promise<void> {
  await backend.exec(
    `INSERT INTO sales_invoices (id, customer_id, currency_code, fx_rate_locked, subtotal, tax_amount, total, status,
       posted_at_utc, due_at_utc, deleted_at, created_at, updated_at, document_number, voided_at_utc, issued_at_utc)
     VALUES (?, ?, ?, ?, ?, '0', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      f.id,
      f.customerId,
      f.currency ?? 'IDR',
      f.rate ?? '1',
      f.total,
      f.total,
      f.status,
      f.postedAt ?? null,
      f.dueAt ?? null,
      f.deletedAt ?? null,
      f.createdAt,
      f.updatedAt ?? f.createdAt,
      f.number,
      f.voidedAt ?? null,
      f.postedAt ?? f.createdAt,
    ]
  )
}

export async function insertPaymentReceived(
  backend: Backend,
  p: {
    id: string
    customerId: string
    invoiceId: string
    amount: string
    amountBase?: string | null
    paidAt: number
    voidedAt?: number | null
    currency?: string
  }
): Promise<void> {
  await backend.exec(
    `INSERT INTO payments_received (id, customer_id, currency_code, amount, applied_to_invoice_id, paid_at_utc,
       created_at, amount_base, voided_at_utc)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      p.id,
      p.customerId,
      p.currency ?? 'IDR',
      p.amount,
      p.invoiceId,
      p.paidAt,
      p.paidAt,
      p.amountBase ?? null,
      p.voidedAt ?? null,
    ]
  )
}

export async function insertCreditNote(
  backend: Backend,
  n: {
    id: string
    customerId: string
    invoiceId: string | null
    number: string | null
    total: string
    totalBase?: string | null
    status: 'draft' | 'posted' | 'void'
    postedAt?: number | null
    voidedAt?: number | null
    createdAt: number
  }
): Promise<void> {
  await backend.exec(
    `INSERT INTO sales_credit_notes (id, document_number, customer_id, invoice_id, currency_code, fx_rate_locked,
       subtotal, tax_amount, total, total_base, status, issued_at_utc, posted_at_utc, voided_at_utc, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'IDR', '1', ?, '0', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      n.id,
      n.number,
      n.customerId,
      n.invoiceId,
      n.total,
      n.total,
      n.totalBase ?? null,
      n.status,
      n.postedAt ?? n.createdAt,
      n.postedAt ?? null,
      n.voidedAt ?? null,
      n.createdAt,
      n.createdAt,
    ]
  )
}

export async function insertSalesOrder(
  backend: Backend,
  o: { id: string; customerId: string; number: string | null; status: string; createdAt: number }
): Promise<void> {
  await backend.exec(
    `INSERT INTO sales_orders (id, customer_id, currency_code, total, status, created_at, updated_at, document_number)
     VALUES (?, ?, 'IDR', '0', ?, ?, ?, ?)`,
    [o.id, o.customerId, o.status, o.createdAt, o.createdAt, o.number]
  )
}

// ── Purchasing ─────────────────────────────────────────────────────────────

export interface BillFixture {
  id: string
  supplierId: string
  number: string | null
  total: string
  taxAmount?: string
  status: 'draft' | 'posted' | 'paid' | 'void'
  rate?: string
  postedAt?: number | null
  dueAt?: number | null
  voidedAt?: number | null
  createdAt: number
  updatedAt?: number
}

export async function insertBill(backend: Backend, f: BillFixture): Promise<void> {
  const tax = f.taxAmount ?? '0'
  await backend.exec(
    `INSERT INTO vendor_bills (id, supplier_id, currency_code, fx_rate_locked, subtotal, tax_amount, total, status,
       posted_at_utc, due_at_utc, created_at, updated_at, document_number, voided_at_utc, issued_at_utc)
     VALUES (?, ?, 'IDR', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      f.id,
      f.supplierId,
      f.rate ?? '1',
      f.total,
      tax,
      f.total,
      f.status,
      f.postedAt ?? null,
      f.dueAt ?? null,
      f.createdAt,
      f.updatedAt ?? f.createdAt,
      f.number,
      f.voidedAt ?? null,
      f.postedAt ?? f.createdAt,
    ]
  )
}

export async function insertPaymentMade(
  backend: Backend,
  p: {
    id: string
    supplierId: string
    billId: string
    amount: string
    amountBase?: string | null
    paidAt: number
    voidedAt?: number | null
  }
): Promise<void> {
  await backend.exec(
    `INSERT INTO payments_made (id, supplier_id, currency_code, amount, applied_to_bill_id, paid_at_utc, created_at,
       amount_base, voided_at_utc)
     VALUES (?, ?, 'IDR', ?, ?, ?, ?, ?, ?)`,
    [
      p.id,
      p.supplierId,
      p.amount,
      p.billId,
      p.paidAt,
      p.paidAt,
      p.amountBase ?? null,
      p.voidedAt ?? null,
    ]
  )
}

export async function insertDebitNote(
  backend: Backend,
  n: {
    id: string
    supplierId: string
    billId: string | null
    number: string | null
    total: string
    status: 'draft' | 'posted' | 'void'
    postedAt?: number | null
    createdAt: number
  }
): Promise<void> {
  await backend.exec(
    `INSERT INTO purchase_debit_notes (id, document_number, supplier_id, bill_id, currency_code, fx_rate_locked,
       subtotal, tax_amount, total, status, issued_at_utc, posted_at_utc, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'IDR', '1', ?, '0', ?, ?, ?, ?, ?, ?)`,
    [
      n.id,
      n.number,
      n.supplierId,
      n.billId,
      n.total,
      n.total,
      n.status,
      n.postedAt ?? n.createdAt,
      n.postedAt ?? null,
      n.createdAt,
      n.createdAt,
    ]
  )
}

export async function insertPurchaseOrder(
  backend: Backend,
  o: { id: string; supplierId: string; number: string | null; status: string; createdAt: number }
): Promise<void> {
  await backend.exec(
    `INSERT INTO purchase_orders (id, supplier_id, currency_code, total, status, created_at, updated_at, document_number)
     VALUES (?, ?, 'IDR', '0', ?, ?, ?, ?)`,
    [o.id, o.supplierId, o.status, o.createdAt, o.createdAt, o.number]
  )
}

// ── Inventory ──────────────────────────────────────────────────────────────

export async function insertWarehouse(backend: Backend, id: string): Promise<void> {
  await backend.exec('INSERT INTO warehouses (id, code, name, is_default) VALUES (?, ?, ?, 1)', [
    id,
    `WH-${id}`,
    `Gudang ${id}`,
  ])
}

export async function insertItem(
  backend: Backend,
  i: {
    id: string
    sku: string
    name: string
    minQty?: string | null
    itemType?: 'stock' | 'service'
    at: number
  }
): Promise<void> {
  await backend.exec(
    'INSERT INTO items (id, sku, name, uom, min_qty, item_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [i.id, i.sku, i.name, 'pcs', i.minQty ?? null, i.itemType ?? 'stock', i.at, i.at]
  )
}

export async function insertStockLevel(
  backend: Backend,
  itemId: string,
  warehouseId: string,
  qty: string
): Promise<void> {
  await backend.exec(
    'INSERT INTO stock_levels (item_id, warehouse_id, qty, avg_cost) VALUES (?, ?, ?, ?)',
    [itemId, warehouseId, qty, '1000']
  )
}

export async function insertStockMovementIn(
  backend: Backend,
  m: {
    id: string
    itemId: string
    warehouseId: string
    qtyIn: string
    unitCost: string
    refType: string
    refId: string
    at: number
  }
): Promise<void> {
  await backend.exec(
    `INSERT INTO stock_movements (id, ts_utc, item_id, warehouse_id, qty_in, qty_out, unit_cost, ref_type, ref_id)
     VALUES (?, ?, ?, ?, ?, '0', ?, ?, ?)`,
    [m.id, m.at, m.itemId, m.warehouseId, m.qtyIn, m.unitCost, m.refType, m.refId]
  )
}

// ── Accounting ─────────────────────────────────────────────────────────────

export async function insertAccount(
  backend: Backend,
  a: {
    id: string
    code: string
    name: string
    type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense'
  }
): Promise<void> {
  await backend.exec(
    'INSERT INTO chart_of_accounts (id, code, name, type, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)',
    [a.id, a.code, a.name, a.type]
  )
}

/** One journal entry with its lines; amounts are decimal strings. */
export async function insertJournal(
  backend: Backend,
  j: {
    id: string
    ts: number
    refType: string
    refId: string
    lines: Array<{
      id: string
      accountId: string
      debit?: string
      credit?: string
      currency?: string
      rate?: string
    }>
    deletedAt?: number | null
  }
): Promise<void> {
  await backend.exec(
    'INSERT INTO journal_entries (id, ts_utc, memo, ref_type, ref_id, deleted_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [j.id, j.ts, `fixture ${j.refType}`, j.refType, j.refId, j.deletedAt ?? null, j.ts]
  )
  for (const l of j.lines) {
    await backend.exec(
      `INSERT INTO journal_entry_lines (id, journal_entry_id, account_id, debit, credit, currency_code, fx_rate_locked, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        l.id,
        j.id,
        l.accountId,
        l.debit ?? '0',
        l.credit ?? '0',
        l.currency ?? 'IDR',
        l.rate ?? '1',
        j.ts,
      ]
    )
  }
}

export async function insertRecurring(
  backend: Backend,
  r: {
    id: string
    customerId: string
    nextRunDate: string
    endDate?: string | null
    isActive?: boolean
    at: number
  }
): Promise<void> {
  await backend.exec(
    `INSERT INTO recurring_invoices (id, customer_id, currency_code, lines_json, interval, next_run_date, end_date,
       is_active, created_at, updated_at)
     VALUES (?, ?, 'IDR', '[]', 'monthly', ?, ?, ?, ?, ?)`,
    [r.id, r.customerId, r.nextRunDate, r.endDate ?? null, r.isActive === false ? 0 : 1, r.at, r.at]
  )
}
