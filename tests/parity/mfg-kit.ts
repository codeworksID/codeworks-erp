/**
 * Shared helpers for the manufacturing parity files (boms.test.ts,
 * work-orders.test.ts, production-plan.test.ts).
 *
 * The world is plan 1's stock world (`seedStock`) plus made items:
 *   - FG  'SKU-FG'  Buku   (finished product, made from SUB + PLAIN)
 *   - SUB 'SKU-SUB' Sampul (sub-assembly, made from PLAIN + P2)
 *   - FGL 'SKU-FGL' Obat   (batch-tracked finished product, made from LOT)
 *   - KIT 'SKU-KIT' Paket  (made from the serial item SER)
 * Every id is fixed; nothing here reads the real clock.
 */
import { expect } from 'vitest'
import { ADMIN_WINDOW } from './fixtures'
import { type Backend, type Envelope, T0 } from './harness'
import { insertItemRow } from './sales-kit'
import { DAY, P2, PLAIN, receive, seedStock, WH } from './stock-kit'

export const FG = 'it-fg'
export const SUB = 'it-sub'
export const FGL = 'it-fgl'
export const KIT = 'it-kit'

export const MFG_CHANNELS = [
  'boms:list',
  'boms:get',
  'boms:create',
  'boms:update',
  'boms:delete',
  'boms:explode',
  'workOrders:list',
  'workOrders:get',
  'workOrders:create',
  'workOrders:update',
  'workOrders:delete',
  'workOrders:explode',
  'workOrders:complete',
  'workOrders:void',
  'production:plan',
  'production:createWorkOrders',
] as const

/** Plan 1's world, the made items, and raw stock: PLAIN 100 @ 100, P2 10 @ 2000. */
export async function seedMfg(backend: Backend): Promise<void> {
  await seedStock(backend)
  await insertItemRow(backend, { id: FG, sku: 'SKU-FG', name: 'Buku' })
  await insertItemRow(backend, { id: SUB, sku: 'SKU-SUB', name: 'Sampul' })
  await insertItemRow(backend, { id: FGL, sku: 'SKU-FGL', name: 'Obat' })
  await insertItemRow(backend, { id: KIT, sku: 'SKU-KIT', name: 'Paket' })
  await receive(backend, PLAIN, '100', undefined, WH, '100')
  await receive(backend, P2, '10', undefined, WH, '2000')
}

export function mcall(
  backend: Backend,
  channel: string,
  payload: unknown,
  sender: number = ADMIN_WINDOW
): Promise<Envelope> {
  return backend.invoke(channel, payload, sender)
}

export async function mok(
  backend: Backend,
  channel: string,
  payload: unknown,
  sender: number = ADMIN_WINDOW
): Promise<Envelope> {
  const res = await mcall(backend, channel, payload, sender)
  if (res.ok !== true) throw new Error(`${channel} failed: ${JSON.stringify(res)}`)
  return res
}

/** SUB: per 2 units, 3 PLAIN + 1 P2; labour 50 and overhead 10 per unit. */
export async function subBom(backend: Backend): Promise<string> {
  const res = await mok(backend, 'boms:create', {
    itemId: SUB,
    outputQty: '2',
    labourCost: '50',
    overheadCost: '10',
    lines: [
      { componentItemId: PLAIN, qty: '3' },
      { componentItemId: P2, qty: '1' },
    ],
  })
  return (res.bom as { id: string }).id
}

/** FG: per 1 unit, 1 SUB + 10 PLAIN; labour 500 and overhead 250 per unit. */
export async function fgBom(backend: Backend): Promise<string> {
  const res = await mok(backend, 'boms:create', {
    itemId: FG,
    outputQty: '1',
    labourCost: '500',
    overheadCost: '250',
    lines: [
      { componentItemId: SUB, qty: '1' },
      { componentItemId: PLAIN, qty: '10' },
    ],
  })
  return (res.bom as { id: string }).id
}

/** Creates a draft work order and returns its full shape. */
export async function createWo(
  backend: Backend,
  itemId: string,
  qty: string,
  extra: Record<string, unknown> = {}
): Promise<Envelope> {
  const res = await mok(backend, 'workOrders:create', {
    itemId,
    warehouseId: WH,
    qty,
    issuedAtUtc: T0,
    ...extra,
  })
  return res.workOrder as Envelope
}

const STATE_TABLES = [
  'boms',
  'bom_lines',
  'work_orders',
  'work_order_materials',
  'item_stock_settings',
  'stock_lots',
  'stock_lot_levels',
  'stock_movement_lots',
  'stock_levels',
  'stock_movements',
  'purchase_orders',
  'purchase_order_lines',
  'reorder_po_links',
  'journal_entries',
  'journal_entry_lines',
  'chart_of_accounts',
  'settings',
  'audit_log',
] as const

/** Every row of every table the new channels can write. */
export async function mstate(backend: Backend): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {}
  for (const t of STATE_TABLES) out[t] = await backend.sql(`SELECT * FROM ${t} ORDER BY rowid`)
  return out
}

/** Every payload must answer IPC_VALIDATION_FAILED and write nothing. */
export async function mexpectInvalid(
  backend: Backend,
  channel: string,
  payloads: unknown[]
): Promise<void> {
  const before = await mstate(backend)
  for (const p of payloads) {
    const res = await mcall(backend, channel, p)
    expect({ ok: res.ok, code: res.code }, JSON.stringify(p).slice(0, 200)).toEqual({
      ok: false,
      code: 'IPC_VALIDATION_FAILED',
    })
  }
  expect(await mstate(backend)).toEqual(before)
}

/** The call must answer exactly `expected` and write nothing. */
export async function mexpectRefused(
  backend: Backend,
  channel: string,
  payload: unknown,
  expected: Envelope
): Promise<void> {
  const before = await mstate(backend)
  const res = await mcall(backend, channel, payload)
  expect(res).toEqual(expected)
  expect(await mstate(backend)).toEqual(before)
}

/** Journal lines [code, debit, credit] of one ref, sorted by code, then debit desc. */
export async function sortedLines(
  backend: Backend,
  refId: string,
  refType: string
): Promise<string[][]> {
  const rows = await backend.sql<{ code: string; debit: string; credit: string }>(
    `SELECT a.code, l.debit, l.credit FROM journal_entry_lines l
     JOIN journal_entries e ON e.id = l.journal_entry_id
     JOIN chart_of_accounts a ON a.id = l.account_id
     WHERE e.ref_id = ? AND e.ref_type = ? AND e.deleted_at IS NULL`,
    [refId, refType]
  )
  const out = rows.map((r) => [r.code, r.debit, r.credit])
  out.sort((a, b) => {
    const byCode = String(a[0]).localeCompare(String(b[0]))
    return byCode !== 0 ? byCode : String(b[1]).localeCompare(String(a[1]))
  })
  return out
}

/** [item_id, ref_type, qty_in, qty_out, unit_cost] of every movement of one ref id. */
export async function movementsOf(backend: Backend, refId: string): Promise<unknown[][]> {
  const rows = await backend.sql<{
    item_id: string
    ref_type: string
    qty_in: string
    qty_out: string
    unit_cost: string
  }>(
    'SELECT item_id, ref_type, qty_in, qty_out, unit_cost FROM stock_movements WHERE ref_id = ? ORDER BY rowid',
    [refId]
  )
  return rows.map((r) => [r.item_id, r.ref_type, r.qty_in, r.qty_out, r.unit_cost])
}

/** Inserts a sales order with one line (status and deleted_at as given). */
export async function insertOrder(
  backend: Backend,
  o: {
    id: string
    lineId: string
    itemId: string
    qty: string
    status: string
    customerId: string
    deletedAt?: number | null
  }
): Promise<void> {
  await backend.exec(
    `INSERT INTO sales_orders (id, customer_id, currency_code, status, issued_at_utc, document_number, created_at, updated_at, deleted_at)
     VALUES (?, ?, 'IDR', ?, ?, ?, ?, ?, ?)`,
    [o.id, o.customerId, o.status, T0 - DAY, `SO-${o.id}`, T0 - DAY, T0 - DAY, o.deletedAt ?? null]
  )
  await backend.exec(
    `INSERT INTO sales_order_lines (id, sales_order_id, item_id, description, qty, unit_price, line_total, sort_order)
     VALUES (?, ?, ?, 'x', ?, '1', ?, 0)`,
    [o.lineId, o.id, o.itemId, o.qty, o.qty]
  )
}

/** Inserts a delivery with one line against a sales order line. */
export async function insertDelivery(
  backend: Backend,
  d: {
    id: string
    customerId: string
    salesOrderId: string
    lineId: string
    itemId: string
    qty: string
    status: string
  }
): Promise<void> {
  await backend.exec(
    `INSERT INTO delivery_orders (id, document_number, customer_id, sales_order_id, warehouse_id, status, issued_at_utc, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [d.id, `DO-${d.id}`, d.customerId, d.salesOrderId, WH, d.status, T0 - DAY, T0 - DAY, T0 - DAY]
  )
  await backend.exec(
    `INSERT INTO delivery_order_lines (id, delivery_order_id, item_id, sales_order_line_id, qty, sort_order)
     VALUES (?, ?, ?, ?, ?, 0)`,
    [`${d.id}-l`, d.id, d.itemId, d.lineId, d.qty]
  )
}
