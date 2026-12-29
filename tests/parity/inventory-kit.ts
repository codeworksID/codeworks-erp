/**
 * Shared helpers for the inventory parity files (inventory.test.ts and
 * inventory-corners.test.ts). Every helper takes the backend explicitly;
 * nothing here reads the clock or depends on nanoid.
 */
import { expect } from 'vitest'
import { ADMIN_WINDOW } from './fixtures'
import type { Backend, Envelope } from './harness'

/** A generated nanoid (21 chars of the URL alphabet). */
export const NANOID = expect.stringMatching(/^[A-Za-z0-9_-]{21}$/)

export const ITEM_KEYS = [
  'id',
  'sku',
  'name',
  'uom',
  'defaultCost',
  'sellPrice',
  'minQty',
  'isActive',
  'efakturOpt',
  'efakturCode',
  'efakturUnit',
  'itemType',
  'expenseAccountId',
  'barcode',
]

export const WAREHOUSE_KEYS = ['id', 'code', 'name', 'isDefault', 'isSystem']

export const ADJUSTMENT_KEYS = [
  'id',
  'documentNumber',
  'warehouseId',
  'warehouseName',
  'kind',
  'reason',
  'status',
  'postedAtUtc',
  'createdByUserId',
  'createdAt',
  'updatedAt',
  'lineCount',
  'totalValueDiff',
]
export const ADJUSTMENT_LINE_KEYS = [
  'id',
  'itemId',
  'sku',
  'name',
  'uom',
  'systemQty',
  'countedQty',
  'diffQty',
  'unitCost',
  'valueDiff',
]

export const TRANSFER_KEYS = [
  'id',
  'documentNumber',
  'fromWarehouseId',
  'fromWarehouseName',
  'toWarehouseId',
  'toWarehouseName',
  'status',
  'note',
  'postedAtUtc',
  'createdByUserId',
  'createdAt',
  'updatedAt',
  'lineCount',
]
export const TRANSFER_LINE_KEYS = ['id', 'itemId', 'sku', 'name', 'uom', 'qty']

export const MOVEMENT_KEYS = [
  'id',
  'tsUtc',
  'itemId',
  'warehouseId',
  'qtyIn',
  'qtyOut',
  'unitCost',
  'refType',
  'refId',
  'createdByUserId',
]

export type Row = Record<string, unknown>

export function call(
  backend: Backend,
  channel: string,
  payload: unknown,
  sender: number = ADMIN_WINDOW
): Promise<Envelope> {
  return backend.invoke(channel, payload, sender)
}

/** Calls a channel that must succeed and returns the envelope. */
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

/** The expected public item shape with the create defaults. */
export function itemShape(id: unknown, sku: string, name: string, extra: Row = {}): Row {
  return {
    id,
    sku,
    name,
    uom: 'pcs',
    defaultCost: '0',
    sellPrice: '0',
    minQty: null,
    isActive: true,
    efakturOpt: null,
    efakturCode: null,
    efakturUnit: null,
    itemType: 'stock',
    expenseAccountId: null,
    barcode: null,
    ...extra,
  }
}

/** Creates an item through inventory:createItem and returns its id. */
export async function newItem(
  backend: Backend,
  payload: Row,
  sender: number = ADMIN_WINDOW
): Promise<string> {
  const res = await ok(backend, 'inventory:createItem', payload, sender)
  return (res.item as { id: string }).id
}

/**
 * A deleted item that still has stock. The app refuses to make one now, but
 * files from before that rule can hold them.
 */
export async function tombstone(backend: Backend, id: string): Promise<void> {
  await backend.exec('UPDATE items SET deleted_at = 1 WHERE id = ?', [id])
}

/** The MAIN warehouse id (created on first call). */
export async function mainWarehouse(backend: Backend): Promise<string> {
  const res = await ok(backend, 'inventory:getDefaultWarehouse', {})
  return (res.warehouse as { id: string }).id
}

/** Creates a warehouse through inventory:createWarehouse and returns its id. */
export async function newWarehouse(backend: Backend, code: string, name: string): Promise<string> {
  const res = await ok(backend, 'inventory:createWarehouse', { code, name })
  return (res.warehouse as { id: string }).id
}

export async function receive(
  backend: Backend,
  itemId: string,
  warehouseId: string,
  qty: string,
  unitCost?: string,
  extra: Row = {}
): Promise<Envelope> {
  return ok(backend, 'inventory:receiveStock', {
    itemId,
    warehouseId,
    qty,
    ...(unitCost !== undefined ? { unitCost } : {}),
    ...extra,
  })
}

export interface AuditRow {
  actor: string | null
  entityId: string
  action: string
  before: unknown
  after: unknown
  ts: number
}

export async function auditRows(backend: Backend, entity: string): Promise<AuditRow[]> {
  const rows = await backend.sql<{
    actor_user_id: string | null
    entity_id: string
    action: string
    before_json: string | null
    after_json: string | null
    ts_utc: number
  }>(
    'SELECT actor_user_id, entity_id, action, before_json, after_json, ts_utc FROM audit_log WHERE entity = ? ORDER BY rowid',
    [entity]
  )
  return rows.map((r) => ({
    actor: r.actor_user_id,
    entityId: r.entity_id,
    action: r.action,
    before: r.before_json === null ? null : JSON.parse(r.before_json),
    after: r.after_json === null ? null : JSON.parse(r.after_json),
    ts: r.ts_utc,
  }))
}

/** Audit entities written after the sign-in rows, in order. */
export async function auditTrail(backend: Backend): Promise<Array<[string, string]>> {
  const rows = await backend.sql<{ entity: string; action: string }>(
    "SELECT entity, action FROM audit_log WHERE entity NOT IN ('auth', 'users') ORDER BY rowid"
  )
  return rows.map((r) => [r.entity, r.action])
}

export async function count(backend: Backend, table: string): Promise<number> {
  const rows = await backend.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
  return rows[0]?.n ?? -1
}

const STATE_TABLES = [
  'items',
  'warehouses',
  'stock_levels',
  'stock_movements',
  'stock_adjustments',
  'stock_adjustment_lines',
  'stock_transfers',
  'stock_transfer_lines',
  'journal_entries',
  'journal_entry_lines',
  'chart_of_accounts',
  'settings',
  'audit_log',
] as const

/** Every row of every table an inventory channel can write (for "nothing written" checks). */
export async function dbState(backend: Backend): Promise<Record<string, Row[]>> {
  const out: Record<string, Row[]> = {}
  for (const t of STATE_TABLES) {
    out[t] = await backend.sql(`SELECT * FROM ${t} ORDER BY rowid`)
  }
  return out
}

/** Every payload must answer IPC_VALIDATION_FAILED and write nothing. */
export async function expectInvalid(
  backend: Backend,
  channel: string,
  payloads: unknown[],
  sender: number = ADMIN_WINDOW
): Promise<void> {
  const before = await dbState(backend)
  for (const p of payloads) {
    const res = await call(backend, channel, p, sender)
    expect({ ok: res.ok, code: res.code }, JSON.stringify(p).slice(0, 200)).toEqual({
      ok: false,
      code: 'IPC_VALIDATION_FAILED',
    })
  }
  expect(await dbState(backend)).toEqual(before)
}

/** Calls a channel, expects exactly `expected` and that nothing was written. */
export async function expectRefused(
  backend: Backend,
  channel: string,
  payload: unknown,
  expected: Row,
  sender: number = ADMIN_WINDOW
): Promise<void> {
  const before = await dbState(backend)
  const res = await call(backend, channel, payload, sender)
  expect(res).toEqual(expected)
  expect(await dbState(backend)).toEqual(before)
}

export async function settingValue(backend: Backend, key: string): Promise<string | null> {
  const rows = await backend.sql<{ value: string | null }>(
    'SELECT value FROM settings WHERE key = ?',
    [key]
  )
  return rows.length === 0 ? null : (rows[0]?.value ?? null)
}

export async function stockRow(
  backend: Backend,
  itemId: string,
  warehouseId: string
): Promise<Row | undefined> {
  const rows = await backend.sql(
    'SELECT qty, avg_cost FROM stock_levels WHERE item_id = ? AND warehouse_id = ?',
    [itemId, warehouseId]
  )
  return rows[0]
}

/** Movement rows of an item, oldest first (rowid order). */
export async function movementRows(backend: Backend, itemId: string): Promise<Row[]> {
  return backend.sql(
    `SELECT ts_utc, warehouse_id, qty_in, qty_out, unit_cost, ref_type, ref_id, created_by_user_id
     FROM stock_movements WHERE item_id = ? ORDER BY rowid`,
    [itemId]
  )
}

/** Account id by code. */
export async function accountId(backend: Backend, code: string): Promise<string> {
  const rows = await backend.sql<{ id: string }>(
    'SELECT id FROM chart_of_accounts WHERE code = ?',
    [code]
  )
  const id = rows[0]?.id
  if (!id) throw new Error(`no account ${code}`)
  return id
}
