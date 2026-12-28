/**
 * Shared helpers for the stock-tracking parity files (lots.test.ts,
 * lot-documents.test.ts, landed-costs.test.ts, reorder.test.ts).
 *
 * The world: customer PT Alfa, suppliers PT Pemasok (SUP) and CV Kedua
 * (SUP_B), warehouses MAIN (default) and TWO, a batch item, a serial item,
 * two plain stock items and a freight service item. Every id is fixed;
 * nothing here reads the real clock.
 */
import { expect } from 'vitest'
import { ADMIN_WINDOW, insertSupplier } from './fixtures'
import { type Backend, type Envelope, T0 } from './harness'
import { insertCustomerRow, insertItemRow } from './sales-kit'

export const GUEST_WINDOW = 3
export const DAY = 86_400

export const CUST = 'cust-a'
export const SUP = 'sup-a'
export const SUP_B = 'sup-b'
export const WH = 'wh-main'
export const WH2 = 'wh-two'
export const LOT = 'it-lot'
export const SER = 'it-ser'
export const PLAIN = 'it-plain'
export const P2 = 'it-p2'
export const SVC = 'it-svc'

/** T0 is 2027-01-15T08:00:00Z, so "today" (UTC) is 2027-01-15. */
export const TODAY = '2027-01-15'

export const ALL_CHANNELS = [
  'lots:getItemSettings',
  'lots:setItemSettings',
  'lots:list',
  'lots:get',
  'lots:suggest',
  'lots:trace',
  'lots:setDocumentLots',
  'lots:forDocument',
  'landedCosts:list',
  'landedCosts:get',
  'landedCosts:create',
  'landedCosts:update',
  'landedCosts:delete',
  'landedCosts:post',
  'landedCosts:void',
  'reorder:listRules',
  'reorder:saveRule',
  'reorder:deleteRule',
  'reorder:suggestions',
  'reorder:createPurchaseOrders',
] as const

export async function seedStock(backend: Backend): Promise<void> {
  await insertCustomerRow(backend, { id: CUST, code: 'C-001', name: 'PT Alfa' })
  await insertSupplier(backend, { id: SUP, code: 'S-001', name: 'PT Pemasok', at: T0 - DAY })
  await insertSupplier(backend, { id: SUP_B, code: 'S-002', name: 'CV Kedua', at: T0 - DAY })
  await backend.exec(
    "INSERT INTO warehouses (id, code, name, is_default) VALUES (?, 'MAIN', 'Gudang Utama', 1)",
    [WH]
  )
  await backend.exec(
    "INSERT INTO warehouses (id, code, name, is_default) VALUES (?, 'TWO', 'Gudang Dua', 0)",
    [WH2]
  )
  await insertItemRow(backend, { id: LOT, sku: 'SKU-LOT', name: 'Vaksin', cost: '1000' })
  await insertItemRow(backend, { id: SER, sku: 'SKU-SER', name: 'Laptop', cost: '5000000' })
  await insertItemRow(backend, { id: PLAIN, sku: 'SKU-PLN', name: 'Kertas', cost: '100' })
  await insertItemRow(backend, { id: P2, sku: 'SKU-P2', name: 'Tinta', cost: '2000' })
  await insertItemRow(backend, { id: SVC, sku: 'SVC-FRT', name: 'Ongkir', type: 'service' })
  await backend.exec("UPDATE items SET sell_price = '15000' WHERE id IN (?, ?)", [LOT, SER])
}

export function call(
  backend: Backend,
  channel: string,
  payload: unknown,
  sender: number = ADMIN_WINDOW
): Promise<Envelope> {
  return backend.invoke(channel, payload, sender)
}

export async function ok(
  backend: Backend,
  channel: string,
  payload: unknown,
  sender: number = ADMIN_WINDOW
): Promise<Envelope> {
  const res = await call(backend, channel, payload, sender)
  if (res.ok !== true) throw new Error(`${channel} failed: ${JSON.stringify(res)}`)
  return res
}

export function err(code: string, message: string): Envelope {
  return { ok: false, code, message }
}

export function guard(res: Envelope): { ok: unknown; code: unknown } {
  return { ok: res.ok, code: res.code }
}

export function unauthenticated(channel: string): Envelope {
  return {
    ok: false,
    code: 'UNAUTHENTICATED',
    reason: 'UNAUTHENTICATED',
    message: `Sign in required for "${channel}"`,
  }
}

/** Sets an item's tracking mode (and optional preferred supplier / weight). */
export async function track(
  backend: Backend,
  itemId: string,
  tracking: 'none' | 'batch' | 'serial',
  extra: { preferredSupplierId?: string | null; weightKg?: string | null } = {}
): Promise<void> {
  await ok(backend, 'lots:setItemSettings', {
    itemId,
    tracking,
    preferredSupplierId: extra.preferredSupplierId ?? null,
    weightKg: extra.weightKg ?? null,
  })
}

/** Receives stock through inventory:receiveStock (optionally with lots). */
export async function receive(
  backend: Backend,
  itemId: string,
  qty: string,
  lots?: Array<Record<string, unknown>>,
  warehouseId = WH,
  unitCost = '1000'
): Promise<void> {
  await ok(backend, 'inventory:receiveStock', {
    itemId,
    warehouseId,
    qty,
    unitCost,
    ...(lots ? { lots } : {}),
  })
}

/** [lot_no, warehouse_id, qty] for every lot level row, sorted. */
export async function lotLevels(backend: Backend, itemId?: string): Promise<unknown[][]> {
  const rows = await backend.sql<{ lot_no: string; warehouse_id: string; qty: string }>(
    `SELECT l.lot_no, v.warehouse_id, v.qty FROM stock_lot_levels v
     JOIN stock_lots l ON l.id = v.lot_id
     ${itemId ? 'WHERE l.item_id = ?' : ''}
     ORDER BY l.lot_no, v.warehouse_id`,
    itemId ? [itemId] : []
  )
  return rows.map((r) => [r.lot_no, r.warehouse_id, r.qty])
}

/** [ref_type, warehouse_id, lot_no, qty_in, qty_out] per movement lot row, in movement order. */
export async function movementLots(backend: Backend, itemId: string): Promise<unknown[][]> {
  const rows = await backend.sql<{
    ref_type: string | null
    warehouse_id: string
    lot_no: string
    qty: string
    qty_in: string
  }>(
    `SELECT m.ref_type, m.warehouse_id, l.lot_no, ml.qty, m.qty_in FROM stock_movement_lots ml
     JOIN stock_movements m ON m.id = ml.movement_id
     JOIN stock_lots l ON l.id = ml.lot_id
     WHERE m.item_id = ? ORDER BY m.rowid, l.lot_no`,
    [itemId]
  )
  return rows.map((r) => [
    r.ref_type,
    r.warehouse_id,
    r.lot_no,
    r.qty_in !== '0.0000' ? r.qty : '0',
    r.qty_in !== '0.0000' ? '0' : r.qty,
  ])
}

export async function stockQty(
  backend: Backend,
  itemId: string,
  warehouseId = WH
): Promise<string | null> {
  const rows = await backend.sql<{ qty: string }>(
    'SELECT qty FROM stock_levels WHERE item_id = ? AND warehouse_id = ?',
    [itemId, warehouseId]
  )
  return rows[0]?.qty ?? null
}

export async function avgCost(
  backend: Backend,
  itemId: string,
  warehouseId = WH
): Promise<string | null> {
  const rows = await backend.sql<{ avg_cost: string }>(
    'SELECT avg_cost FROM stock_levels WHERE item_id = ? AND warehouse_id = ?',
    [itemId, warehouseId]
  )
  return rows[0]?.avg_cost ?? null
}

/** Line ids of a document line table, in display order. */
export async function lineIds(
  backend: Backend,
  table: string,
  fk: string,
  docId: string
): Promise<string[]> {
  const rows = await backend.sql<{ id: string }>(
    `SELECT id FROM ${table} WHERE ${fk} = ? ORDER BY rowid`,
    [docId]
  )
  return rows.map((r) => r.id)
}

const STATE_TABLES = [
  'item_stock_settings',
  'stock_lots',
  'stock_lot_levels',
  'stock_movement_lots',
  'document_line_lots',
  'stock_levels',
  'stock_movements',
  'landed_costs',
  'landed_cost_charges',
  'landed_cost_lines',
  'reorder_rules',
  'reorder_po_links',
  'purchase_orders',
  'purchase_order_lines',
  'sales_invoices',
  'goods_receipts',
  'delivery_orders',
  'journal_entries',
  'journal_entry_lines',
  'audit_log',
] as const

/** Every row of every table the new channels can write. */
export async function state(backend: Backend): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {}
  for (const t of STATE_TABLES) out[t] = await backend.sql(`SELECT * FROM ${t} ORDER BY rowid`)
  return out
}

/** Every payload must answer IPC_VALIDATION_FAILED and write nothing. */
export async function expectInvalid(
  backend: Backend,
  channel: string,
  payloads: unknown[]
): Promise<void> {
  const before = await state(backend)
  for (const p of payloads) {
    const res = await call(backend, channel, p)
    expect(guard(res), JSON.stringify(p).slice(0, 200)).toEqual({
      ok: false,
      code: 'IPC_VALIDATION_FAILED',
    })
  }
  expect(await state(backend)).toEqual(before)
}

/** The call must answer exactly `expected` and write nothing. */
export async function expectRefused(
  backend: Backend,
  channel: string,
  payload: unknown,
  expected: Envelope
): Promise<void> {
  const before = await state(backend)
  const res = await call(backend, channel, payload)
  expect(res).toEqual(expected)
  expect(await state(backend)).toEqual(before)
}

/** Net debit minus credit per account code over the journals of one ref id. */
export async function netByCode(
  backend: Backend,
  refId: string,
  refTypes: string[]
): Promise<Record<string, string>> {
  const rows = await backend.sql<{ code: string; debit: string; credit: string }>(
    `SELECT a.code, l.debit, l.credit FROM journal_entry_lines l
     JOIN journal_entries e ON e.id = l.journal_entry_id
     JOIN chart_of_accounts a ON a.id = l.account_id
     WHERE e.ref_id = ? AND e.ref_type IN (${refTypes.map(() => '?').join(', ')})
       AND e.deleted_at IS NULL`,
    [refId, ...refTypes]
  )
  const net: Record<string, number> = {}
  for (const r of rows) {
    net[r.code] = (net[r.code] ?? 0) + Math.round((Number(r.debit) - Number(r.credit)) * 10_000)
  }
  const out: Record<string, string> = {}
  for (const code of Object.keys(net).sort()) out[code] = ((net[code] ?? 0) / 10_000).toFixed(4)
  return out
}

/** Journal lines [code, debit, credit] of one ref, in line order. */
export async function journalLines(
  backend: Backend,
  refId: string,
  refType: string
): Promise<unknown[][]> {
  const rows = await backend.sql<{ code: string; debit: string; credit: string }>(
    `SELECT a.code, l.debit, l.credit FROM journal_entry_lines l
     JOIN journal_entries e ON e.id = l.journal_entry_id
     JOIN chart_of_accounts a ON a.id = l.account_id
     WHERE e.ref_id = ? AND e.ref_type = ? AND e.deleted_at IS NULL ORDER BY l.rowid`,
    [refId, refType]
  )
  return rows.map((r) => [r.code, r.debit, r.credit])
}
