/**
 * Inventory service (plan todo 18) — items + single warehouse +
 * stock_levels + stock_movements, all quantity/cost math via
 * decimal.js (never `Number`).
 *
 * Data shape: the DB stores snake_case columns (`default_cost`,
 * `is_active`); the public API returns camelCase (`defaultCost`,
 * `isActive`) matching the shared IPC contract in
 * `src/shared/ipc.ts`. Every mapping happens at the row boundary via
 * `toItemShape` / `toMovementShape`.
 *
 * V1 single-warehouse: `ensureDefaultWarehouse` lazily creates the
 * single default warehouse (`code = 'MAIN'`) idempotently via
 * `INSERT OR IGNORE`. The renderer hides the warehouse picker; V2
 * surfaces it.
 *
 * Cost semantics (locked; consumed by todos 19/20/22):
 *   - On stock-in, the moving-average per-unit cost is recomputed as
 *       avg_cost = ((qty_on_hand * avg_cost) + (qty_in * unit_cost)) / new_qty
 *   - On stock-out, `avg_cost` is UNCHANGED — FIFO and Average both
 *     value stock-out at the moving-average cost.
 *
 * Audit: every create/update/delete of an item and every
 * receive/issue movement is recorded through `audit(...)` from
 * `src/main/audit/writer.ts`.
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import {
  EFAKTUR_CODE_RE,
  EFAKTUR_ITEM_KINDS,
  type EfakturItemKind,
  isEfakturUnitCode,
} from '../../shared/efaktur'
import { requireSystemAccount } from '../accounting/service'
import { audit } from '../audit/writer'
import { getDb } from '../db/connection'
import { UNLIMITED_ROWS } from '../db/list-limit'
import { toDecimal } from '../fx/rates'
import { allocateSequence } from '../sequences/service'
import {
  applyInboundLots,
  applyOutboundLots,
  type ResolvedInboundLot,
  type ResolvedOutboundLot,
} from '../stock/lots'

/** Error thrown when a stock-out would drive on-hand below zero. */
export class InsufficientStockError extends Error {
  constructor(
    readonly itemId: string,
    readonly requested: string,
    readonly onHand: string
  ) {
    super(`insufficient_stock: item ${itemId} on-hand ${onHand} < requested ${requested}`)
    this.name = 'InsufficientStockError'
  }
}

/** Public item shape (camelCase — mirrors `src/shared/ipc.ts`). */
export interface Item {
  id: string
  sku: string
  name: string
  uom: string
  defaultCost: string
  /** Default selling price (decimal string, document currency-agnostic). */
  sellPrice: string
  /** Low-stock threshold (decimal string) or null = no alert. */
  minQty: string | null
  isActive: boolean
  /** Coretax GoodService/Opt: 'A' barang / 'B' jasa; null ⇒ 'A'. */
  efakturOpt: EfakturItemKind | null
  /** 6-digit Kode Barang/Jasa; null ⇒ '000000'. */
  efakturCode: string | null
  /** DJP unit code (UM.xxxx); null ⇒ mapped from `uom`. */
  efakturUnit: string | null
  /** 'stock' (tracked) or 'service' (never touches stock). */
  itemType: ItemType
  /** Where a service item's purchases post; null ⇒ 5900 Beban Lain-lain. */
  expenseAccountId: string | null
  /** Barcode for POS scanning (null = scan the SKU). */
  barcode: string | null
}

/** Item kinds: tracked stock, or a service / expense that has no stock. */
export const ITEM_TYPES = ['stock', 'service'] as const
export type ItemType = (typeof ITEM_TYPES)[number]

/** Expense account a service item's purchases post to when none is set. */
export const DEFAULT_SERVICE_EXPENSE_CODE = '5900'

const ITEM_COLUMNS =
  'id, sku, name, uom, default_cost, sell_price, min_qty, is_active, efaktur_opt, efaktur_code, efaktur_unit, item_type, expense_account_id, barcode, created_at, updated_at, deleted_at'

/** Internal items row (snake_case — as stored in SQLite). */
interface ItemRow {
  id: string
  sku: string
  name: string
  uom: string
  default_cost: string
  sell_price: string
  min_qty: string | null
  is_active: number
  efaktur_opt: string | null
  efaktur_code: string | null
  efaktur_unit: string | null
  item_type: string
  expense_account_id: string | null
  barcode: string | null
  created_at: number
  updated_at: number
  deleted_at: number | null
}

/** Public warehouse shape. */
export interface Warehouse {
  id: string
  code: string
  name: string
  isDefault: number
}

/** Public stock-level shape (qty/avgCost are decimal-precise strings). */
export interface StockLevel {
  itemId: string
  warehouseId: string
  qty: string
  avgCost: string
}

/** Public stock-movement shape. */
export interface StockMovement {
  id: string
  tsUtc: number
  itemId: string
  warehouseId: string
  qtyIn: string
  qtyOut: string
  unitCost: string
  refType: string | null
  refId: string | null
  createdByUserId: string | null
}

/** `Decimal` precision used for quantity/cost outputs (plan: 4 dp). */
const DECIMAL_PLACES = 4

/** Round a Decimal to the canonical 4-dp string form. */
function toQuantityString(value: Decimal): string {
  return value.toFixed(DECIMAL_PLACES)
}

function toItemShape(row: ItemRow): Item {
  return {
    id: row.id,
    sku: row.sku,
    name: row.name,
    uom: row.uom,
    defaultCost: row.default_cost,
    sellPrice: row.sell_price,
    minQty: row.min_qty,
    isActive: row.is_active === 1 && row.deleted_at === null,
    efakturOpt: row.efaktur_opt as EfakturItemKind | null,
    efakturCode: row.efaktur_code,
    efakturUnit: row.efaktur_unit,
    itemType: row.item_type === 'service' ? 'service' : 'stock',
    expenseAccountId: row.expense_account_id,
    barcode: row.barcode,
  }
}

/** Trim a barcode ('' clears it); letters, digits and - only, 4–40 long. */
function normalizeBarcode(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined
  const v = (value ?? '').trim()
  if (v === '') return null
  if (!/^[A-Za-z0-9-]{4,40}$/.test(v)) throw new Error(`invalid_barcode: ${v}`)
  return v
}

/** Thrown when stock would move for a service item (it has no stock). */
export class ServiceItemStockError extends Error {
  constructor(itemId: string) {
    super(`service_item_has_no_stock: ${itemId}`)
    this.name = 'ServiceItemStockError'
  }
}

/** True for a service item (deleted ones included, for reversals). */
export function isServiceItem(itemId: string): boolean {
  const row = getDb().prepare('SELECT item_type FROM items WHERE id = ?').get(itemId) as
    | { item_type: string }
    | undefined
  return row?.item_type === 'service'
}

/**
 * The account a service item's purchase posts to: its own expense
 * account, else 5900 Beban Lain-lain.
 */
export function expenseAccountForItem(itemId: string): string {
  const row = getDb().prepare('SELECT expense_account_id FROM items WHERE id = ?').get(itemId) as
    | { expense_account_id: string | null }
    | undefined
  return row?.expense_account_id ?? requireSystemAccount(DEFAULT_SERVICE_EXPENSE_CODE)
}

/** Validate an item type and expense account ('' or null clears it). */
function normalizeTypeFields(input: {
  itemType?: string | undefined
  expenseAccountId?: string | null | undefined
}): { itemType?: ItemType; expenseAccountId?: string | null } {
  const out: { itemType?: ItemType; expenseAccountId?: string | null } = {}
  if (input.itemType !== undefined) {
    if (!(ITEM_TYPES as readonly string[]).includes(input.itemType)) {
      throw new Error(`invalid_item_type: ${input.itemType}`)
    }
    out.itemType = input.itemType as ItemType
  }
  if (input.expenseAccountId !== undefined) {
    const id = input.expenseAccountId ?? ''
    if (id !== '') {
      const acct = getDb()
        .prepare('SELECT type, is_active FROM chart_of_accounts WHERE id = ?')
        .get(id) as { type: string; is_active: number } | undefined
      if (acct?.is_active !== 1 || acct.type !== 'expense') {
        throw new Error(`invalid_expense_account: ${id}`)
      }
    }
    out.expenseAccountId = id === '' ? null : id
  }
  return out
}

/** Validate the Coretax item fields ('' or null clears to the default). */
function normalizeEfakturFields(input: {
  efakturOpt?: string | null | undefined
  efakturCode?: string | null | undefined
  efakturUnit?: string | null | undefined
}): { efakturOpt?: string | null; efakturCode?: string | null; efakturUnit?: string | null } {
  const out: {
    efakturOpt?: string | null
    efakturCode?: string | null
    efakturUnit?: string | null
  } = {}
  if (input.efakturOpt !== undefined) {
    const v = input.efakturOpt ?? ''
    if (v !== '' && !(EFAKTUR_ITEM_KINDS as readonly string[]).includes(v)) {
      throw new Error(`invalid_efaktur_opt: ${v}`)
    }
    out.efakturOpt = v === '' ? null : v
  }
  if (input.efakturCode !== undefined) {
    const v = (input.efakturCode ?? '').trim()
    if (v !== '' && !EFAKTUR_CODE_RE.test(v)) throw new Error(`invalid_efaktur_code: ${v}`)
    out.efakturCode = v === '' ? null : v
  }
  if (input.efakturUnit !== undefined) {
    const v = (input.efakturUnit ?? '').trim()
    if (v !== '' && !isEfakturUnitCode(v)) throw new Error(`invalid_efaktur_unit: ${v}`)
    out.efakturUnit = v === '' ? null : v
  }
  return out
}

/**
 * Create (idempotently) the single V1 default warehouse.
 *
 * Returns the existing row if present; otherwise inserts
 * `code = 'MAIN'`, `name = 'Main Warehouse'`, `is_default = 1`.
 */
export function ensureDefaultWarehouse(): Warehouse {
  const db = getDb()
  // Repair installs an older build left without any default warehouse
  // (it let the flag be cleared): MAIN takes it back. No-op otherwise.
  db.prepare(
    "UPDATE warehouses SET is_default = 1 WHERE code = 'MAIN' AND NOT EXISTS (SELECT 1 FROM warehouses WHERE is_default = 1)"
  ).run()
  const existing = db
    .prepare('SELECT id, code, name, is_default FROM warehouses WHERE code = ?')
    .get('MAIN') as { id: string; code: string; name: string; is_default: number } | undefined

  if (existing) {
    return {
      id: existing.id,
      code: existing.code,
      name: existing.name,
      isDefault: existing.is_default,
    }
  }

  const id = nanoid()
  db.prepare(
    'INSERT OR IGNORE INTO warehouses (id, code, name, is_default) VALUES (?, ?, ?, ?)'
  ).run(id, 'MAIN', 'Main Warehouse', 1)

  const created = db
    .prepare('SELECT id, code, name, is_default FROM warehouses WHERE code = ?')
    .get('MAIN') as { id: string; code: string; name: string; is_default: number }

  return { id: created.id, code: created.code, name: created.name, isDefault: created.is_default }
}

/**
 * Resolve an item row by id, throwing if absent or soft-deleted.
 * `allowDeleted` is for REVERSAL movements only (voiding a posted
 * document whose item was later soft-deleted must still restock /
 * un-receive it, otherwise the void is impossible).
 */
function requireActiveItem(itemId: string, allowDeleted = false): ItemRow {
  const db = getDb()
  const row = db
    .prepare(
      `SELECT ${ITEM_COLUMNS} FROM items WHERE id = ?${allowDeleted ? '' : ' AND deleted_at IS NULL'}`
    )
    .get(itemId) as ItemRow | undefined
  if (!row) {
    throw new Error(`item_not_found: ${itemId}`)
  }
  return row
}

/** An item that can hold stock (not a service), for stock movements. */
function requireStockItem(itemId: string, allowDeleted = false): ItemRow {
  const row = requireActiveItem(itemId, allowDeleted)
  if (row.item_type === 'service') throw new ServiceItemStockError(itemId)
  return row
}

/** Non-negative finite decimal check for item default costs. */
function assertCost(value: string, field = 'default_cost'): void {
  let d: Decimal
  try {
    d = toDecimal(value)
  } catch {
    throw new Error(`invalid_${field}: ${value}`)
  }
  if (!d.isFinite() || d.isNegative()) throw new Error(`invalid_${field}: ${value}`)
}

/**
 * Create an inventory item. Throws on a duplicate SKU (among non-deleted
 * items). A blank / omitted SKU is allocated from the `inventory_item`
 * sequence inside the insert transaction.
 */
export function createItem(input: {
  sku?: string | undefined
  name: string
  uom?: string
  defaultCost?: string
  sellPrice?: string | undefined
  minQty?: string | null | undefined
  efakturOpt?: string | null | undefined
  efakturCode?: string | null | undefined
  efakturUnit?: string | null | undefined
  itemType?: string | undefined
  expenseAccountId?: string | null | undefined
  barcode?: string | null | undefined
  createdByUserId: string | null
}): Item {
  const db = getDb()
  const id = nanoid()
  const now = Math.floor(Date.now() / 1000)
  const uom = input.uom ?? 'pcs'
  const defaultCost = input.defaultCost ?? '0'
  assertCost(defaultCost)
  const sellPrice = input.sellPrice ?? '0'
  assertCost(sellPrice, 'sell_price')
  const minQty = input.minQty ?? null
  if (minQty !== null) assertCost(minQty, 'min_qty')
  const efaktur = normalizeEfakturFields(input)
  const typeFields = normalizeTypeFields(input)
  const barcode = normalizeBarcode(input.barcode) ?? null
  let sku = input.sku?.trim() ?? ''

  try {
    db.transaction(() => {
      if (sku === '') sku = allocateSequence('inventory_item')
      db.prepare(
        'INSERT INTO items (id, sku, name, uom, default_cost, sell_price, min_qty, is_active, efaktur_opt, efaktur_code, efaktur_unit, item_type, expense_account_id, barcode, created_by_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        id,
        sku,
        input.name,
        uom,
        defaultCost,
        sellPrice,
        minQty,
        efaktur.efakturOpt ?? null,
        efaktur.efakturCode ?? null,
        efaktur.efakturUnit ?? null,
        typeFields.itemType ?? 'stock',
        typeFields.expenseAccountId ?? null,
        barcode,
        input.createdByUserId,
        now,
        now
      )
    })()
  } catch (err) {
    if (err instanceof Error && /unique/i.test(err.message)) {
      throw new Error(`SKU already exists: ${sku}`)
    }
    throw err
  }

  const row = db.prepare(`SELECT ${ITEM_COLUMNS} FROM items WHERE id = ?`).get(id) as ItemRow

  audit({
    actorUserId: input.createdByUserId,
    entity: 'item',
    entityId: id,
    action: 'create',
    after: toItemShape(row),
  })

  return toItemShape(row)
}

/** Update an item's mutable fields. Returns the refreshed item. */
export function updateItem(
  id: string,
  input: {
    sku?: string
    name?: string
    uom?: string
    defaultCost?: string
    sellPrice?: string
    /** null clears the low-stock threshold. */
    minQty?: string | null
    isActive?: boolean
    efakturOpt?: string | null
    efakturCode?: string | null
    efakturUnit?: string | null
    itemType?: string
    /** null clears it (service purchases then post to 5900). */
    expenseAccountId?: string | null
    /** null clears it. */
    barcode?: string | null
  }
): Item {
  const db = getDb()
  const before = requireActiveItem(id)
  const now = Math.floor(Date.now() / 1000)

  const sku = input.sku?.trim() ? input.sku.trim() : before.sku
  const name = input.name ?? before.name
  const uom = input.uom ?? before.uom
  const defaultCost = input.defaultCost ?? before.default_cost
  assertCost(defaultCost)
  const sellPrice = input.sellPrice ?? before.sell_price
  assertCost(sellPrice, 'sell_price')
  const minQty = input.minQty === undefined ? before.min_qty : input.minQty
  if (minQty !== null) assertCost(minQty, 'min_qty')
  const isActive = input.isActive === undefined ? before.is_active : input.isActive ? 1 : 0
  const efaktur = normalizeEfakturFields(input)
  const efakturOpt = efaktur.efakturOpt === undefined ? before.efaktur_opt : efaktur.efakturOpt
  const efakturCode = efaktur.efakturCode === undefined ? before.efaktur_code : efaktur.efakturCode
  const efakturUnit = efaktur.efakturUnit === undefined ? before.efaktur_unit : efaktur.efakturUnit
  const typeFields = normalizeTypeFields(input)
  const itemType = typeFields.itemType ?? (before.item_type as ItemType)
  const expenseAccountId =
    typeFields.expenseAccountId === undefined
      ? before.expense_account_id
      : typeFields.expenseAccountId
  const nextBarcode = normalizeBarcode(input.barcode)
  const barcode = nextBarcode === undefined ? before.barcode : nextBarcode
  // A stock item with history keeps its stock card: it cannot become a
  // service (its stock would vanish from the books).
  if (itemType === 'service' && before.item_type !== 'service') {
    const moved = db.prepare('SELECT 1 FROM stock_movements WHERE item_id = ? LIMIT 1').get(id)
    if (moved) throw new Error(`item_has_stock_history: ${id}`)
  }

  try {
    db.prepare(
      'UPDATE items SET sku = ?, name = ?, uom = ?, default_cost = ?, sell_price = ?, min_qty = ?, is_active = ?, efaktur_opt = ?, efaktur_code = ?, efaktur_unit = ?, item_type = ?, expense_account_id = ?, barcode = ?, updated_at = ? WHERE id = ?'
    ).run(
      sku,
      name,
      uom,
      defaultCost,
      sellPrice,
      minQty,
      isActive,
      efakturOpt,
      efakturCode,
      efakturUnit,
      itemType,
      expenseAccountId,
      barcode,
      now,
      id
    )
  } catch (err) {
    if (err instanceof Error && /unique/i.test(err.message)) {
      throw new Error(`SKU already exists: ${sku}`)
    }
    throw err
  }

  const after = db.prepare(`SELECT ${ITEM_COLUMNS} FROM items WHERE id = ?`).get(id) as ItemRow

  audit({
    actorUserId: null,
    entity: 'item',
    entityId: id,
    action: 'update',
    before: toItemShape(before),
    after: toItemShape(after),
  })

  return toItemShape(after)
}

/** Soft-delete an item by stamping `deleted_at`. */
export function softDeleteItem(id: string): void {
  const db = getDb()
  const before = requireActiveItem(id)
  const now = Math.floor(Date.now() / 1000)

  db.prepare('UPDATE items SET deleted_at = ?, updated_at = ? WHERE id = ?').run(now, now, id)

  audit({
    actorUserId: null,
    entity: 'item',
    entityId: id,
    action: 'delete',
    before: toItemShape(before),
  })
}

/** List items with optional pagination + soft-delete toggle. */
export function listItems(options: {
  limit?: number
  offset?: number
  includeDeleted?: boolean
}): Item[] {
  const db = getDb()
  const limit = options.limit ?? UNLIMITED_ROWS
  const offset = options.offset ?? 0
  const includeDeleted = options.includeDeleted ?? false

  const where = includeDeleted ? '' : 'WHERE deleted_at IS NULL'
  const rows = db
    .prepare(`SELECT ${ITEM_COLUMNS} FROM items ${where} ORDER BY sku ASC LIMIT ? OFFSET ?`)
    .all(limit, offset) as ItemRow[]

  return rows.map(toItemShape)
}

/** Look up a single item by SKU (or null). */
export function getItem(id: string): Item | null {
  const db = getDb()
  const row = db
    .prepare(`SELECT ${ITEM_COLUMNS} FROM items WHERE id = ? AND deleted_at IS NULL`)
    .get(id) as ItemRow | undefined
  return row ? toItemShape(row) : null
}

/** Read the current on-hand row for (item, warehouse), or null. */
function getStockLevelRow(
  itemId: string,
  warehouseId: string
): {
  itemId: string
  warehouseId: string
  qty: string
  avgCost: string
} | null {
  const db = getDb()
  const row = db
    .prepare(
      'SELECT item_id, warehouse_id, qty, avg_cost FROM stock_levels WHERE item_id = ? AND warehouse_id = ?'
    )
    .get(itemId, warehouseId) as
    | { item_id: string; warehouse_id: string; qty: string; avg_cost: string }
    | undefined
  if (!row) return null
  return {
    itemId: row.item_id,
    warehouseId: row.warehouse_id,
    qty: row.qty,
    avgCost: row.avg_cost,
  }
}

/**
 * Receive stock into a warehouse (stock-in).
 *
 * Inserts a movement row (`qty_in = qty`, `qty_out = 0`) and upserts
 * `stock_levels`: `qty += qty` and
 * `avg_cost = ((qty_on_hand * avg_cost) + (qty * unit_cost)) / new_qty`
 * via decimal.js. `unitCost` defaults to the item's `default_cost`.
 */
export function receiveStock(input: {
  itemId: string
  warehouseId: string
  qty: string
  unitCost?: string
  refType?: string
  refId?: string
  createdByUserId: string | null
  /** Reversal movement: permit a soft-deleted item. */
  allowDeletedItem?: boolean
  /** Movement date: the source document's date. Default now. */
  tsUtc?: number
  /** Resolved inbound lot allocation (validated before any write). */
  lotAllocation?: ResolvedInboundLot[]
}): StockMovement {
  const db = getDb()
  const item = requireStockItem(input.itemId, input.allowDeletedItem === true)

  const qty = toDecimal(input.qty)
  if (qty.isZero() || qty.isNegative()) {
    throw new Error(`invalid_qty: ${input.qty}`)
  }

  const unitCost = toDecimal(input.unitCost ?? item.default_cost)
  if (!unitCost.isFinite() || unitCost.isNegative()) {
    throw new Error(`invalid_unit_cost: ${input.unitCost ?? item.default_cost}`)
  }
  const tsUtc = input.tsUtc ?? Math.floor(Date.now() / 1000)
  const movementId = nanoid()

  const level = getStockLevelRow(input.itemId, input.warehouseId)
  const oldQty = level ? toDecimal(level.qty) : new Decimal('0')
  const oldAvg = level ? toDecimal(level.avgCost) : new Decimal('0')

  const newQty = oldQty.plus(qty)
  const newAvg = oldQty.mul(oldAvg).plus(qty.mul(unitCost)).div(newQty)

  const qtyString = toQuantityString(qty)
  const unitCostString = unitCost.toFixed(DECIMAL_PLACES)
  const newQtyString = toQuantityString(newQty)
  const newAvgString = toQuantityString(newAvg)
  const zeroString = toQuantityString(new Decimal('0'))

  const tx = db.transaction(() => {
    db.prepare(
      'INSERT INTO stock_movements (id, ts_utc, item_id, warehouse_id, qty_in, qty_out, unit_cost, ref_type, ref_id, created_by_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      movementId,
      tsUtc,
      input.itemId,
      input.warehouseId,
      qtyString,
      zeroString,
      unitCostString,
      input.refType ?? null,
      input.refId ?? null,
      input.createdByUserId
    )

    db.prepare(
      'INSERT INTO stock_levels (item_id, warehouse_id, qty, avg_cost) VALUES (?, ?, ?, ?) ON CONFLICT(item_id, warehouse_id) DO UPDATE SET qty = excluded.qty, avg_cost = excluded.avg_cost'
    ).run(input.itemId, input.warehouseId, newQtyString, newAvgString)

    if (input.lotAllocation !== undefined && input.lotAllocation.length > 0) {
      applyInboundLots(db, {
        movementId,
        itemId: input.itemId,
        warehouseId: input.warehouseId,
        entries: input.lotAllocation,
        now: Math.floor(Date.now() / 1000),
      })
    }
  })
  tx()

  audit({
    actorUserId: input.createdByUserId,
    entity: 'stock_movement',
    entityId: movementId,
    action: 'create',
    after: {
      id: movementId,
      itemId: input.itemId,
      warehouseId: input.warehouseId,
      qtyIn: qtyString,
      qtyOut: zeroString,
      unitCost: unitCostString,
    },
  })

  return {
    id: movementId,
    tsUtc,
    itemId: input.itemId,
    warehouseId: input.warehouseId,
    qtyIn: qtyString,
    qtyOut: zeroString,
    unitCost: unitCostString,
    refType: input.refType ?? null,
    refId: input.refId ?? null,
    createdByUserId: input.createdByUserId,
  }
}

/**
 * Issue stock out of a warehouse (stock-out).
 *
 * Inserts a movement row (`qty_out = qty`, `qty_in = 0`, `unit_cost`
 * = current moving-average) and decrements `stock_levels.qty`.
 * `avg_cost` is left UNCHANGED. Throws `InsufficientStockError` when
 * `qty > on-hand`.
 *
 * `reverseAtUnitCost` (purchase-return / bill-void path): the units
 * leave at the ORIGINAL receipt cost instead of the moving average, and
 * the average is recomputed so the remaining stock keeps its true
 * value: avg' = (qty·avg − out·cost) / (qty − out), floored at 0 (and 0
 * when nothing remains).
 */
export function issueStock(input: {
  itemId: string
  warehouseId: string
  qty: string
  refType?: string
  refId?: string
  createdByUserId: string | null
  /** Reversal movement: permit a soft-deleted item. */
  allowDeletedItem?: boolean
  /** Remove the units at this cost (reversing a receipt) and re-average. */
  reverseAtUnitCost?: string
  /** Movement date: the source document's date. Default now. */
  tsUtc?: number
  /** Resolved outbound lot allocation (validated before any write). */
  lotAllocation?: ResolvedOutboundLot[]
}): StockMovement {
  const db = getDb()
  requireStockItem(input.itemId, input.allowDeletedItem === true)

  const qty = toDecimal(input.qty)
  if (qty.isZero() || qty.isNegative()) {
    throw new Error(`invalid_qty: ${input.qty}`)
  }

  const level = getStockLevelRow(input.itemId, input.warehouseId)
  const onHand = level ? toDecimal(level.qty) : new Decimal('0')

  if (qty.gt(onHand)) {
    throw new InsufficientStockError(input.itemId, toQuantityString(qty), toQuantityString(onHand))
  }

  const tsUtc = input.tsUtc ?? Math.floor(Date.now() / 1000)
  const movementId = nanoid()
  const newQty = onHand.minus(qty)
  const newQtyString = toQuantityString(newQty)
  const qtyString = toQuantityString(qty)
  const oldAvg = level ? toDecimal(level.avgCost) : new Decimal('0')
  let unitCostString = oldAvg.toFixed(DECIMAL_PLACES)
  let newAvgString = toQuantityString(oldAvg)
  if (input.reverseAtUnitCost !== undefined) {
    const reverseCost = toDecimal(input.reverseAtUnitCost)
    unitCostString = reverseCost.toFixed(DECIMAL_PLACES)
    if (newQty.isZero()) {
      newAvgString = toQuantityString(new Decimal('0'))
    } else {
      const remainingValue = onHand.mul(oldAvg).minus(qty.mul(reverseCost))
      const avg = remainingValue.isNegative() ? new Decimal('0') : remainingValue.div(newQty)
      newAvgString = toQuantityString(avg)
    }
  }
  const zeroString = toQuantityString(new Decimal('0'))

  const tx = db.transaction(() => {
    db.prepare(
      'INSERT INTO stock_movements (id, ts_utc, item_id, warehouse_id, qty_in, qty_out, unit_cost, ref_type, ref_id, created_by_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      movementId,
      tsUtc,
      input.itemId,
      input.warehouseId,
      zeroString,
      qtyString,
      unitCostString,
      input.refType ?? null,
      input.refId ?? null,
      input.createdByUserId
    )

    db.prepare(
      'UPDATE stock_levels SET qty = ?, avg_cost = ? WHERE item_id = ? AND warehouse_id = ?'
    ).run(newQtyString, newAvgString, input.itemId, input.warehouseId)

    if (input.lotAllocation !== undefined && input.lotAllocation.length > 0) {
      applyOutboundLots(db, {
        movementId,
        warehouseId: input.warehouseId,
        entries: input.lotAllocation,
      })
    }
  })
  tx()

  audit({
    actorUserId: input.createdByUserId,
    entity: 'stock_movement',
    entityId: movementId,
    action: 'create',
    after: {
      id: movementId,
      itemId: input.itemId,
      warehouseId: input.warehouseId,
      qtyIn: zeroString,
      qtyOut: qtyString,
      unitCost: unitCostString,
    },
  })

  return {
    id: movementId,
    tsUtc,
    itemId: input.itemId,
    warehouseId: input.warehouseId,
    qtyIn: zeroString,
    qtyOut: qtyString,
    unitCost: unitCostString,
    refType: input.refType ?? null,
    refId: input.refId ?? null,
    createdByUserId: input.createdByUserId,
  }
}

/** Read the current stock level for (item, warehouse). */
export function getStockLevel(itemId: string, warehouseId: string): StockLevel | null {
  return getStockLevelRow(itemId, warehouseId)
}

/** A stock level row enriched with item data, valuation and the low-stock flag. */
export interface StockLevelDetail extends StockLevel {
  sku: string
  name: string
  uom: string
  minQty: string | null
  /** qty × avgCost (base currency, 4 dp). */
  stockValue: string
  /** True when the item has a threshold and qty ≤ minQty (per warehouse row). */
  isLow: boolean
}

/** Per-item totals across the selected warehouse(s). */
export interface ItemStockTotal {
  itemId: string
  sku: string
  name: string
  uom: string
  qty: string
  /** stockValue / qty (0 when nothing on hand). */
  avgCost: string
  stockValue: string
  minQty: string | null
  /** True when the item has a threshold and its TOTAL qty ≤ minQty. */
  isLow: boolean
}

function isLowQty(qty: Decimal, minQty: string | null): boolean {
  return minQty !== null && qty.lte(toDecimal(minQty))
}

/**
 * List stock levels — every warehouse, or only `warehouseId` — with the
 * item's sku/name, `stockValue` (qty × avgCost) and `isLow`.
 */
export function listStockLevels(warehouseId?: string): StockLevelDetail[] {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT s.item_id, s.warehouse_id, s.qty, s.avg_cost, i.sku, i.name, i.uom, i.min_qty
       FROM stock_levels s JOIN items i ON i.id = s.item_id
       ${warehouseId ? 'WHERE s.warehouse_id = ?' : ''}
       ORDER BY i.sku ASC`
    )
    .all(...(warehouseId ? [warehouseId] : [])) as Array<{
    item_id: string
    warehouse_id: string
    qty: string
    avg_cost: string
    sku: string
    name: string
    uom: string
    min_qty: string | null
  }>
  return rows.map((r) => {
    const qty = toDecimal(r.qty)
    return {
      itemId: r.item_id,
      warehouseId: r.warehouse_id,
      qty: r.qty,
      avgCost: r.avg_cost,
      sku: r.sku,
      name: r.name,
      uom: r.uom,
      minQty: r.min_qty,
      stockValue: toQuantityString(qty.mul(toDecimal(r.avg_cost))),
      isLow: isLowQty(qty, r.min_qty),
    }
  })
}

/**
 * Per-item totals over all warehouses (or one), for every live stock
 * item (services hold no stock) — items with no stock row count as qty
 * 0, so an item with a threshold and nothing on hand is reported low.
 */
export function listItemStockTotals(warehouseId?: string): ItemStockTotal[] {
  const db = getDb()
  const items = db
    .prepare(
      "SELECT id, sku, name, uom, min_qty FROM items WHERE deleted_at IS NULL AND item_type = 'stock' ORDER BY sku ASC"
    )
    .all() as Array<{ id: string; sku: string; name: string; uom: string; min_qty: string | null }>
  const sums = new Map<string, { qty: Decimal; value: Decimal }>()
  const levels = db
    .prepare(
      `SELECT item_id, qty, avg_cost FROM stock_levels ${warehouseId ? 'WHERE warehouse_id = ?' : ''}`
    )
    .all(...(warehouseId ? [warehouseId] : [])) as Array<{
    item_id: string
    qty: string
    avg_cost: string
  }>
  for (const l of levels) {
    const s = sums.get(l.item_id) ?? { qty: new Decimal(0), value: new Decimal(0) }
    s.qty = s.qty.plus(toDecimal(l.qty))
    s.value = s.value.plus(toDecimal(l.qty).mul(toDecimal(l.avg_cost)))
    sums.set(l.item_id, s)
  }
  return items.map((i) => {
    const s = sums.get(i.id) ?? { qty: new Decimal(0), value: new Decimal(0) }
    return {
      itemId: i.id,
      sku: i.sku,
      name: i.name,
      uom: i.uom,
      qty: toQuantityString(s.qty),
      avgCost: toQuantityString(s.qty.isZero() ? new Decimal(0) : s.value.div(s.qty)),
      stockValue: toQuantityString(s.value),
      minQty: i.min_qty,
      isLow: isLowQty(s.qty, i.min_qty),
    }
  })
}

/** List movements for an item (most recent first). */
export function getStockMovements(itemId: string, options: { limit?: number }): StockMovement[] {
  const db = getDb()
  const limit = options.limit ?? UNLIMITED_ROWS
  const rows = db
    .prepare(
      'SELECT id, ts_utc, item_id, warehouse_id, qty_in, qty_out, unit_cost, ref_type, ref_id, created_by_user_id FROM stock_movements WHERE item_id = ? ORDER BY ts_utc DESC, id DESC LIMIT ?'
    )
    .all(itemId, limit) as {
    id: string
    ts_utc: number
    item_id: string
    warehouse_id: string
    qty_in: string
    qty_out: string
    unit_cost: string
    ref_type: string | null
    ref_id: string | null
    created_by_user_id: string | null
  }[]

  return rows.map((r) => ({
    id: r.id,
    tsUtc: r.ts_utc,
    itemId: r.item_id,
    warehouseId: r.warehouse_id,
    qtyIn: r.qty_in,
    qtyOut: r.qty_out,
    unitCost: r.unit_cost,
    refType: r.ref_type,
    refId: r.ref_id,
    createdByUserId: r.created_by_user_id,
  }))
}

/**
 * Guard for document creation: the item must exist, not be soft-deleted
 * and be active. (Posting / voiding an EXISTING document does not use
 * this — see `allowDeletedItem` on the stock movement functions.)
 * Throws `item_not_found` / `item_inactive`.
 */
export function requireSellableItem(itemId: string): void {
  const row = getDb().prepare('SELECT is_active, deleted_at FROM items WHERE id = ?').get(itemId) as
    | { is_active: number; deleted_at: number | null }
    | undefined
  if (!row || row.deleted_at !== null) throw new Error(`item_not_found: ${itemId}`)
  if (row.is_active !== 1) throw new Error(`item_inactive: ${itemId}`)
}
