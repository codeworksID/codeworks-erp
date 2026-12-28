/**
 * Inventory operations (Phase 1, B2): warehouses, stock adjustments /
 * stock opname, warehouse-to-warehouse transfers and the stock card.
 *
 * Every write runs inside ONE `db.transaction`, is audited, and the
 * posting paths call `assertPeriodOpen(now)`. Quantities and values are
 * decimal.js strings (4 dp). Stock movements go through the existing
 * `receiveStock` / `issueStock` (moving-average semantics, negative
 * stock blocked by `InsufficientStockError`).
 *
 * Stock adjustment / opname (`stock_adjustments` + lines):
 *   - create (draft) snapshots each line's `system_qty` (on hand at that
 *     moment) and stores `diff_qty = counted_qty − system_qty`.
 *     `kind = 'opname'` with `wholeWarehouse: true` adds EVERY item that
 *     has a stock row in the warehouse; items without an explicit count
 *     default to counted = system (no difference) so the user can fill
 *     counts in later with `updateAdjustment`.
 *   - post applies the SNAPSHOT difference to the current stock (so
 *     sales made between counting and posting are not undone), valued at
 *     the current moving-average cost (item default cost when nothing is
 *     on hand), and posts ONE journal entry for the net value:
 *       gain:  Dr 1300 Persediaan / Cr 5300 Selisih Persediaan
 *       loss:  Dr 5300 Selisih Persediaan / Cr 1300 Persediaan
 *     (ref_type 'stock_adjustment').
 *
 * Stock transfer (`stock_transfers` + lines): post issues each line from
 * the source at its moving-average cost and receives it into the target
 * at that same cost (ref_type 'stock_transfer'); no GL impact.
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import { createDocumentResolver } from '../accounting/doc-ref'
import {
  assertPeriodOpen,
  postJournalEntry,
  requireSystemAccount,
  SYSTEM_ACCOUNT_CODES,
} from '../accounting/service'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { UNLIMITED_ROWS } from '../db/list-limit'
import { toDecimal } from '../fx/rates'
import { baseCurrency } from '../region/service'
import { allocateSequence } from '../sequences/service'
import { clearDocumentLots, documentLineLots } from '../stock/document-lots'
import { resolveInboundLots, resolveOutboundLots } from '../stock/lots'
import { ensureDefaultWarehouse, getStockLevel, issueStock, receiveStock } from './service'

const DP = 4
const q = (d: Decimal): string => d.toFixed(DP)
const ZERO = new Decimal(0)
const nowUtc = () => Math.floor(Date.now() / 1000)

export type InventoryOpErrorCode =
  | 'INVENTORY_NOT_FOUND'
  | 'INVENTORY_INVALID_INPUT'
  | 'INVENTORY_INVALID_STATUS'
  | 'INVENTORY_NOT_DRAFT'
  | 'INVENTORY_DUPLICATE_CODE'

/** Typed error for the operations in this module (handlers map `code`). */
export class InventoryOpError extends Error {
  constructor(
    readonly code: InventoryOpErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'InventoryOpError'
  }
}

function parseQty(value: string, field: string, allowZero: boolean): Decimal {
  let d: Decimal
  try {
    d = toDecimal(value)
  } catch {
    throw new InventoryOpError('INVENTORY_INVALID_INPUT', `invalid_${field}: ${value}`)
  }
  if (!d.isFinite() || d.isNegative() || (!allowZero && d.isZero())) {
    throw new InventoryOpError('INVENTORY_INVALID_INPUT', `invalid_${field}: ${value}`)
  }
  return d
}

type StockItemRow = { id: string; default_cost: string; item_type: string }

/** Services hold no stock: they cannot appear on a stock document. */
function assertStockItem(row: StockItemRow): { id: string; default_cost: string } {
  if (row.item_type === 'service') {
    throw new InventoryOpError('INVENTORY_INVALID_INPUT', `service_item_has_no_stock: ${row.id}`)
  }
  return { id: row.id, default_cost: row.default_cost }
}

function requireItemRow(itemId: string): { id: string; default_cost: string } {
  const row = getDb()
    .prepare('SELECT id, default_cost, item_type FROM items WHERE id = ? AND deleted_at IS NULL')
    .get(itemId) as StockItemRow | undefined
  if (!row) throw new InventoryOpError('INVENTORY_NOT_FOUND', `item_not_found: ${itemId}`)
  return assertStockItem(row)
}

function requireActiveItem(itemId: string): { id: string; default_cost: string } {
  const row = getDb()
    .prepare(
      'SELECT id, default_cost, item_type FROM items WHERE id = ? AND deleted_at IS NULL AND is_active = 1'
    )
    .get(itemId) as StockItemRow | undefined
  if (!row) throw new InventoryOpError('INVENTORY_NOT_FOUND', `item_not_found: ${itemId}`)
  return assertStockItem(row)
}

function assertUniqueItems(ids: string[]): void {
  if (new Set(ids).size !== ids.length) {
    throw new InventoryOpError('INVENTORY_INVALID_INPUT', 'duplicate_item_in_lines')
  }
}

// ── Warehouses ────────────────────────────────────────────────────────────

export interface WarehouseDetail {
  id: string
  code: string
  name: string
  isDefault: boolean
  /** The built-in MAIN warehouse (documents post here; its code is fixed). */
  isSystem: boolean
}

interface WarehouseRow {
  id: string
  code: string
  name: string
  is_default: number
}

const MAIN_CODE = 'MAIN'
const WAREHOUSE_CODE_RE = /^[A-Z0-9._-]{1,20}$/

function toWarehouse(r: WarehouseRow): WarehouseDetail {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    isDefault: r.is_default === 1,
    isSystem: r.code === MAIN_CODE,
  }
}

function readWarehouse(id: string): WarehouseRow | undefined {
  return getDb()
    .prepare('SELECT id, code, name, is_default FROM warehouses WHERE id = ?')
    .get(id) as WarehouseRow | undefined
}

function requireWarehouse(id: string): WarehouseRow {
  const row = readWarehouse(id)
  if (!row) throw new InventoryOpError('INVENTORY_NOT_FOUND', `warehouse_not_found: ${id}`)
  return row
}

/** Every warehouse (MAIN is created on first call), default first then by code. */
export function listWarehouses(): WarehouseDetail[] {
  ensureDefaultWarehouse()
  return (
    getDb()
      .prepare(
        'SELECT id, code, name, is_default FROM warehouses ORDER BY is_default DESC, code ASC'
      )
      .all() as WarehouseRow[]
  ).map(toWarehouse)
}

function normalizeCode(code: string): string {
  const c = code.trim().toUpperCase()
  if (!WAREHOUSE_CODE_RE.test(c)) {
    throw new InventoryOpError('INVENTORY_INVALID_INPUT', `invalid_warehouse_code: ${code}`)
  }
  return c
}

export function createWarehouse(input: {
  code: string
  name: string
  isDefault?: boolean | undefined
}): WarehouseDetail {
  const db = getDb()
  ensureDefaultWarehouse()
  const code = normalizeCode(input.code)
  const name = input.name.trim()
  if (!name) throw new InventoryOpError('INVENTORY_INVALID_INPUT', 'warehouse_name_required')
  const id = nanoid()
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM warehouses WHERE code = ?').get(code)) {
      throw new InventoryOpError('INVENTORY_DUPLICATE_CODE', `warehouse_code_exists: ${code}`)
    }
    if (input.isDefault) db.prepare('UPDATE warehouses SET is_default = 0').run()
    db.prepare('INSERT INTO warehouses (id, code, name, is_default) VALUES (?, ?, ?, ?)').run(
      id,
      code,
      name,
      input.isDefault ? 1 : 0
    )
    audit({
      actorUserId: null,
      entity: 'warehouse',
      entityId: id,
      action: 'create',
      after: toWarehouse(readWarehouse(id) as WarehouseRow),
    })
  })()
  return toWarehouse(readWarehouse(id) as WarehouseRow)
}

export function updateWarehouse(input: {
  id: string
  code?: string | undefined
  name?: string | undefined
  isDefault?: boolean | undefined
}): WarehouseDetail {
  const db = getDb()
  db.transaction(() => {
    const before = requireWarehouse(input.id)
    const code = input.code !== undefined ? normalizeCode(input.code) : before.code
    if (before.code === MAIN_CODE && code !== MAIN_CODE) {
      throw new InventoryOpError('INVENTORY_INVALID_INPUT', 'main_warehouse_code_is_fixed')
    }
    if (code !== before.code && db.prepare('SELECT 1 FROM warehouses WHERE code = ?').get(code)) {
      throw new InventoryOpError('INVENTORY_DUPLICATE_CODE', `warehouse_code_exists: ${code}`)
    }
    const name = input.name !== undefined ? input.name.trim() : before.name
    if (!name) throw new InventoryOpError('INVENTORY_INVALID_INPUT', 'warehouse_name_required')
    let isDefault = before.is_default
    if (input.isDefault === true) {
      db.prepare('UPDATE warehouses SET is_default = 0 WHERE id <> ?').run(input.id)
      isDefault = 1
    } else if (input.isDefault === false && before.is_default === 1) {
      // Exactly one warehouse is always the default: the flag moves by
      // marking ANOTHER warehouse as default, never by clearing it here.
      throw new InventoryOpError('INVENTORY_INVALID_INPUT', 'default_warehouse_required')
    }
    db.prepare('UPDATE warehouses SET code = ?, name = ?, is_default = ? WHERE id = ?').run(
      code,
      name,
      isDefault,
      input.id
    )
    audit({
      actorUserId: null,
      entity: 'warehouse',
      entityId: input.id,
      action: 'update',
      before: toWarehouse(before),
      after: toWarehouse(readWarehouse(input.id) as WarehouseRow),
    })
  })()
  return toWarehouse(readWarehouse(input.id) as WarehouseRow)
}

// ── Stock adjustments / opname ────────────────────────────────────────────

export type AdjustmentKind = 'adjustment' | 'opname'
export type DraftPostedStatus = 'draft' | 'posted'

export interface AdjustmentLine {
  id: string
  itemId: string
  sku: string
  name: string
  uom: string
  systemQty: string
  countedQty: string
  diffQty: string
  /** Snapshot cost on drafts; the cost actually applied once posted. */
  unitCost: string
  /** diffQty × unitCost. */
  valueDiff: string
}

export interface Adjustment {
  id: string
  documentNumber: string | null
  warehouseId: string
  warehouseName: string
  kind: AdjustmentKind
  reason: string | null
  status: DraftPostedStatus
  postedAtUtc: number | null
  createdByUserId: string | null
  createdAt: number
  updatedAt: number
  lineCount: number
  totalValueDiff: string
}

interface AdjustmentRow {
  id: string
  document_number: string | null
  warehouse_id: string
  warehouse_name: string | null
  kind: AdjustmentKind
  reason: string | null
  status: DraftPostedStatus
  posted_at_utc: number | null
  created_by_user_id: string | null
  created_at: number
  updated_at: number
}

interface AdjustmentLineRow {
  id: string
  item_id: string
  sku: string | null
  name: string | null
  uom: string | null
  system_qty: string
  counted_qty: string
  diff_qty: string
  unit_cost: string
}

const ADJ_SELECT = `SELECT a.id, a.document_number, a.warehouse_id, w.name AS warehouse_name, a.kind,
  a.reason, a.status, a.posted_at_utc, a.created_by_user_id, a.created_at, a.updated_at
  FROM stock_adjustments a LEFT JOIN warehouses w ON w.id = a.warehouse_id`

function readAdjustmentLines(id: string): AdjustmentLineRow[] {
  return getDb()
    .prepare(
      `SELECT l.id, l.item_id, i.sku, i.name, i.uom, l.system_qty, l.counted_qty, l.diff_qty, l.unit_cost
       FROM stock_adjustment_lines l LEFT JOIN items i ON i.id = l.item_id
       WHERE l.adjustment_id = ? ORDER BY l.rowid ASC`
    )
    .all(id) as AdjustmentLineRow[]
}

function toAdjLine(r: AdjustmentLineRow): AdjustmentLine {
  return {
    id: r.id,
    itemId: r.item_id,
    sku: r.sku ?? '',
    name: r.name ?? '',
    uom: r.uom ?? '',
    systemQty: r.system_qty,
    countedQty: r.counted_qty,
    diffQty: r.diff_qty,
    unitCost: r.unit_cost,
    valueDiff: q(toDecimal(r.diff_qty).mul(toDecimal(r.unit_cost))),
  }
}

function toAdjustment(r: AdjustmentRow, lines: AdjustmentLineRow[]): Adjustment {
  let total = ZERO
  for (const l of lines) total = total.plus(toDecimal(l.diff_qty).mul(toDecimal(l.unit_cost)))
  return {
    id: r.id,
    documentNumber: r.document_number,
    warehouseId: r.warehouse_id,
    warehouseName: r.warehouse_name ?? '',
    kind: r.kind,
    reason: r.reason,
    status: r.status,
    postedAtUtc: r.posted_at_utc,
    createdByUserId: r.created_by_user_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lineCount: lines.length,
    totalValueDiff: q(total),
  }
}

function readAdjustment(id: string): AdjustmentRow | undefined {
  return getDb().prepare(`${ADJ_SELECT} WHERE a.id = ?`).get(id) as AdjustmentRow | undefined
}

/** Current valuation cost: moving average when stock is on hand, else the item default cost. */
function currentCost(itemId: string, warehouseId: string, defaultCost: string): Decimal {
  const level = getStockLevel(itemId, warehouseId)
  if (level && toDecimal(level.qty).gt(0) && toDecimal(level.avgCost).gt(0)) {
    return toDecimal(level.avgCost)
  }
  return toDecimal(defaultCost)
}

interface AdjustmentLineInput {
  itemId: string
  countedQty: string
}

/** Insert snapshot lines (system qty + cost now). Caller holds the transaction. */
function writeAdjustmentLines(
  adjustmentId: string,
  warehouseId: string,
  lines: AdjustmentLineInput[],
  wholeWarehouse: boolean
): void {
  const db = getDb()
  const all = [...lines]
  if (wholeWarehouse) {
    const explicit = new Set(lines.map((l) => l.itemId))
    const stocked = db
      .prepare(
        `SELECT s.item_id, s.qty FROM stock_levels s JOIN items i ON i.id = s.item_id
         WHERE s.warehouse_id = ? AND i.deleted_at IS NULL ORDER BY i.sku ASC`
      )
      .all(warehouseId) as Array<{ item_id: string; qty: string }>
    for (const s of stocked) {
      if (!explicit.has(s.item_id)) all.push({ itemId: s.item_id, countedQty: s.qty })
    }
  }
  if (all.length === 0) {
    throw new InventoryOpError('INVENTORY_INVALID_INPUT', 'adjustment_has_no_lines')
  }
  assertUniqueItems(all.map((l) => l.itemId))
  const stmt = db.prepare(
    `INSERT INTO stock_adjustment_lines
     (id, adjustment_id, item_id, system_qty, counted_qty, diff_qty, unit_cost)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
  for (const l of all) {
    const item = requireItemRow(l.itemId)
    const counted = parseQty(l.countedQty, 'counted_qty', true)
    const level = getStockLevel(l.itemId, warehouseId)
    const system = level ? toDecimal(level.qty) : ZERO
    stmt.run(
      nanoid(),
      adjustmentId,
      l.itemId,
      q(system),
      q(counted),
      q(counted.minus(system)),
      q(currentCost(l.itemId, warehouseId, item.default_cost))
    )
  }
}

function adjustmentSnapshot(id: string): Adjustment & { lines: AdjustmentLine[] } {
  const row = readAdjustment(id) as AdjustmentRow
  const lines = readAdjustmentLines(id)
  return { ...toAdjustment(row, lines), lines: lines.map(toAdjLine) }
}

/**
 * Create a DRAFT adjustment / opname. `wholeWarehouse` (opname only)
 * adds every stocked item in the warehouse.
 */
export function createAdjustment(input: {
  warehouseId: string
  kind: AdjustmentKind
  reason?: string | null | undefined
  lines: AdjustmentLineInput[]
  wholeWarehouse?: boolean | undefined
}): Adjustment & { lines: AdjustmentLine[] } {
  const db = getDb()
  if (input.wholeWarehouse && input.kind !== 'opname') {
    throw new InventoryOpError('INVENTORY_INVALID_INPUT', 'whole_warehouse_requires_opname')
  }
  const id = nanoid()
  const now = nowUtc()
  const actor = getCurrentActorUserId()
  db.transaction(() => {
    requireWarehouse(input.warehouseId)
    const docNo = allocateSequence('stock_adjustment')
    db.prepare(
      `INSERT INTO stock_adjustments
       (id, document_number, warehouse_id, kind, reason, status, posted_at_utc, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'draft', NULL, ?, ?, ?)`
    ).run(id, docNo, input.warehouseId, input.kind, input.reason ?? null, actor, now, now)
    writeAdjustmentLines(id, input.warehouseId, input.lines, input.wholeWarehouse === true)
    audit({
      actorUserId: actor,
      entity: 'stock_adjustment',
      entityId: id,
      action: 'create',
      after: adjustmentSnapshot(id),
    })
  })()
  return adjustmentSnapshot(id)
}

/**
 * Edit a DRAFT: change the reason and/or replace the counted lines (the
 * system quantities are re-snapshotted now).
 */
export function updateAdjustment(input: {
  id: string
  reason?: string | null | undefined
  lines?: AdjustmentLineInput[] | undefined
}): Adjustment & { lines: AdjustmentLine[] } {
  const db = getDb()
  db.transaction(() => {
    const before = readAdjustment(input.id)
    if (!before) {
      throw new InventoryOpError('INVENTORY_NOT_FOUND', `adjustment_not_found: ${input.id}`)
    }
    if (before.status !== 'draft') {
      throw new InventoryOpError('INVENTORY_INVALID_STATUS', `adjustment_not_draft: ${input.id}`)
    }
    const beforeSnap = adjustmentSnapshot(input.id)
    const res = db
      .prepare(
        "UPDATE stock_adjustments SET reason = ?, updated_at = ? WHERE id = ? AND status = 'draft'"
      )
      .run(input.reason === undefined ? before.reason : input.reason, nowUtc(), input.id)
    if (res.changes !== 1) {
      throw new InventoryOpError('INVENTORY_INVALID_STATUS', `adjustment_not_draft: ${input.id}`)
    }
    if (input.lines) {
      db.prepare('DELETE FROM stock_adjustment_lines WHERE adjustment_id = ?').run(input.id)
      clearDocumentLots(db, 'stock_adjustment', input.id)
      writeAdjustmentLines(input.id, before.warehouse_id, input.lines, false)
    }
    audit({
      actorUserId: null,
      entity: 'stock_adjustment',
      entityId: input.id,
      action: 'update',
      before: beforeSnap,
      after: adjustmentSnapshot(input.id),
    })
  })()
  return adjustmentSnapshot(input.id)
}

/** Post a draft: stock movements for the differences + the variance journal. */
export function postAdjustment(input: { id: string }): Adjustment & { lines: AdjustmentLine[] } {
  const db = getDb()
  const actor = getCurrentActorUserId()
  db.transaction(() => {
    const before = readAdjustment(input.id)
    if (!before) {
      throw new InventoryOpError('INVENTORY_NOT_FOUND', `adjustment_not_found: ${input.id}`)
    }
    if (before.status !== 'draft') {
      throw new InventoryOpError('INVENTORY_INVALID_STATUS', `adjustment_not_draft: ${input.id}`)
    }
    const now = nowUtc()
    assertPeriodOpen(now)
    const beforeSnap = adjustmentSnapshot(input.id)
    const lineStmt = db.prepare('UPDATE stock_adjustment_lines SET unit_cost = ? WHERE id = ?')
    const gainLots = new Map<string, NonNullable<ReturnType<typeof resolveInboundLots>>>()
    const lossLots = new Map<string, NonNullable<ReturnType<typeof resolveOutboundLots>>>()
    for (const l of readAdjustmentLines(input.id)) {
      const diff = toDecimal(l.diff_qty)
      if (diff.isZero()) continue
      if (diff.gt(0)) {
        const allocation = resolveInboundLots({
          itemId: l.item_id,
          warehouseId: before.warehouse_id,
          qty: q(diff),
          lots: documentLineLots(db, 'stock_adjustment', input.id, l.id),
        })
        if (allocation !== null) gainLots.set(l.id, allocation)
      } else {
        const allocation = resolveOutboundLots({
          itemId: l.item_id,
          warehouseId: before.warehouse_id,
          qty: q(diff.neg()),
          lots: documentLineLots(db, 'stock_adjustment', input.id, l.id),
        })
        if (allocation !== null) lossLots.set(l.id, allocation)
      }
    }
    let net = ZERO
    for (const l of readAdjustmentLines(input.id)) {
      const diff = toDecimal(l.diff_qty)
      if (diff.isZero()) continue
      const item = getDb().prepare('SELECT default_cost FROM items WHERE id = ?').get(l.item_id) as
        | { default_cost: string }
        | undefined
      let cost: Decimal
      if (diff.gt(0)) {
        cost = currentCost(l.item_id, before.warehouse_id, item?.default_cost ?? '0')
        const allocation = gainLots.get(l.id)
        receiveStock({
          itemId: l.item_id,
          warehouseId: before.warehouse_id,
          qty: q(diff),
          unitCost: q(cost),
          refType: 'stock_adjustment',
          refId: input.id,
          createdByUserId: actor,
          allowDeletedItem: true,
          ...(allocation !== undefined ? { lotAllocation: allocation } : {}),
        })
      } else {
        const allocation = lossLots.get(l.id)
        const m = issueStock({
          itemId: l.item_id,
          warehouseId: before.warehouse_id,
          qty: q(diff.neg()),
          refType: 'stock_adjustment',
          refId: input.id,
          createdByUserId: actor,
          allowDeletedItem: true,
          ...(allocation !== undefined ? { lotAllocation: allocation } : {}),
        })
        cost = toDecimal(m.unitCost)
      }
      lineStmt.run(q(cost), l.id)
      net = net.plus(diff.mul(cost))
    }
    const value = net.toDecimalPlaces(DP, Decimal.ROUND_HALF_UP)
    if (!value.isZero()) {
      const inventory = requireSystemAccount(SYSTEM_ACCOUNT_CODES.inventory)
      const variance = requireSystemAccount(SYSTEM_ACCOUNT_CODES.inventoryVariance)
      const abs = q(value.abs())
      const gain = value.gt(0)
      postJournalEntry({
        tsUtc: now,
        memo: `Stock ${before.kind} ${before.document_number ?? input.id}`,
        refType: 'stock_adjustment',
        refId: input.id,
        postedByUserId: actor,
        lines: [
          {
            accountId: gain ? inventory : variance,
            debit: abs,
            credit: '0',
            currencyCode: baseCurrency(db),
          },
          {
            accountId: gain ? variance : inventory,
            debit: '0',
            credit: abs,
            currencyCode: baseCurrency(db),
          },
        ],
      })
    }
    const res = db
      .prepare(
        "UPDATE stock_adjustments SET status = 'posted', posted_at_utc = ?, updated_at = ? WHERE id = ? AND status = 'draft'"
      )
      .run(now, now, input.id)
    if (res.changes !== 1) {
      throw new InventoryOpError('INVENTORY_INVALID_STATUS', `adjustment_not_draft: ${input.id}`)
    }
    audit({
      actorUserId: actor,
      entity: 'stock_adjustment',
      entityId: input.id,
      action: 'update',
      before: beforeSnap,
      after: adjustmentSnapshot(input.id),
    })
  })()
  return adjustmentSnapshot(input.id)
}

export function listAdjustments(
  options: {
    status?: DraftPostedStatus | undefined
    warehouseId?: string | undefined
    limit?: number | undefined
    offset?: number | undefined
  } = {}
): Adjustment[] {
  const where: string[] = []
  const params: Array<string | number> = []
  if (options.status) {
    where.push('a.status = ?')
    params.push(options.status)
  }
  if (options.warehouseId) {
    where.push('a.warehouse_id = ?')
    params.push(options.warehouseId)
  }
  const rows = getDb()
    .prepare(
      `${ADJ_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY a.created_at DESC, a.rowid DESC LIMIT ? OFFSET ?`
    )
    .all(...params, options.limit ?? UNLIMITED_ROWS, options.offset ?? 0) as AdjustmentRow[]
  return rows.map((r) => toAdjustment(r, readAdjustmentLines(r.id)))
}

export function getAdjustment(id: string): (Adjustment & { lines: AdjustmentLine[] }) | null {
  return readAdjustment(id) ? adjustmentSnapshot(id) : null
}

// ── Transfers ─────────────────────────────────────────────────────────────

export interface TransferLine {
  id: string
  itemId: string
  sku: string
  name: string
  uom: string
  qty: string
}

export interface Transfer {
  id: string
  documentNumber: string | null
  fromWarehouseId: string
  fromWarehouseName: string
  toWarehouseId: string
  toWarehouseName: string
  status: DraftPostedStatus
  note: string | null
  postedAtUtc: number | null
  createdByUserId: string | null
  createdAt: number
  updatedAt: number
  lineCount: number
}

interface TransferRow {
  id: string
  document_number: string | null
  from_warehouse_id: string
  from_name: string | null
  to_warehouse_id: string
  to_name: string | null
  status: DraftPostedStatus
  note: string | null
  posted_at_utc: number | null
  created_by_user_id: string | null
  created_at: number
  updated_at: number
}

const TRF_SELECT = `SELECT t.id, t.document_number, t.from_warehouse_id, wf.name AS from_name,
  t.to_warehouse_id, wt.name AS to_name, t.status, t.note, t.posted_at_utc, t.created_by_user_id,
  t.created_at, t.updated_at
  FROM stock_transfers t
  LEFT JOIN warehouses wf ON wf.id = t.from_warehouse_id
  LEFT JOIN warehouses wt ON wt.id = t.to_warehouse_id`

function readTransfer(id: string): TransferRow | undefined {
  return getDb().prepare(`${TRF_SELECT} WHERE t.id = ?`).get(id) as TransferRow | undefined
}

function readTransferLines(id: string): TransferLine[] {
  return (
    getDb()
      .prepare(
        `SELECT l.id, l.item_id, i.sku, i.name, i.uom, l.qty
         FROM stock_transfer_lines l LEFT JOIN items i ON i.id = l.item_id
         WHERE l.transfer_id = ? ORDER BY l.rowid ASC`
      )
      .all(id) as Array<{
      id: string
      item_id: string
      sku: string | null
      name: string | null
      uom: string | null
      qty: string
    }>
  ).map((r) => ({
    id: r.id,
    itemId: r.item_id,
    sku: r.sku ?? '',
    name: r.name ?? '',
    uom: r.uom ?? '',
    qty: r.qty,
  }))
}

function toTransfer(r: TransferRow, lineCount: number): Transfer {
  return {
    id: r.id,
    documentNumber: r.document_number,
    fromWarehouseId: r.from_warehouse_id,
    fromWarehouseName: r.from_name ?? '',
    toWarehouseId: r.to_warehouse_id,
    toWarehouseName: r.to_name ?? '',
    status: r.status,
    note: r.note,
    postedAtUtc: r.posted_at_utc,
    createdByUserId: r.created_by_user_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lineCount,
  }
}

function transferSnapshot(id: string): Transfer & { lines: TransferLine[] } {
  const lines = readTransferLines(id)
  return { ...toTransfer(readTransfer(id) as TransferRow, lines.length), lines }
}

export function createTransfer(input: {
  fromWarehouseId: string
  toWarehouseId: string
  note?: string | null | undefined
  lines: Array<{ itemId: string; qty: string }>
}): Transfer & { lines: TransferLine[] } {
  const db = getDb()
  if (input.fromWarehouseId === input.toWarehouseId) {
    throw new InventoryOpError('INVENTORY_INVALID_INPUT', 'transfer_same_warehouse')
  }
  if (input.lines.length === 0) {
    throw new InventoryOpError('INVENTORY_INVALID_INPUT', 'transfer_has_no_lines')
  }
  assertUniqueItems(input.lines.map((l) => l.itemId))
  const id = nanoid()
  const now = nowUtc()
  const actor = getCurrentActorUserId()
  db.transaction(() => {
    requireWarehouse(input.fromWarehouseId)
    requireWarehouse(input.toWarehouseId)
    const docNo = allocateSequence('stock_transfer')
    db.prepare(
      `INSERT INTO stock_transfers
       (id, document_number, from_warehouse_id, to_warehouse_id, status, note, posted_at_utc, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'draft', ?, NULL, ?, ?, ?)`
    ).run(
      id,
      docNo,
      input.fromWarehouseId,
      input.toWarehouseId,
      input.note ?? null,
      actor,
      now,
      now
    )
    const stmt = db.prepare(
      'INSERT INTO stock_transfer_lines (id, transfer_id, item_id, qty) VALUES (?, ?, ?, ?)'
    )
    for (const l of input.lines) {
      requireItemRow(l.itemId)
      stmt.run(nanoid(), id, l.itemId, q(parseQty(l.qty, 'qty', false)))
    }
    audit({
      actorUserId: actor,
      entity: 'stock_transfer',
      entityId: id,
      action: 'create',
      after: transferSnapshot(id),
    })
  })()
  return transferSnapshot(id)
}

/** Post a draft transfer: move each line at its moving-average cost. Negative stock is blocked. */
export function postTransfer(input: { id: string }): Transfer & { lines: TransferLine[] } {
  const db = getDb()
  const actor = getCurrentActorUserId()
  db.transaction(() => {
    const before = readTransfer(input.id)
    if (!before)
      throw new InventoryOpError('INVENTORY_NOT_FOUND', `transfer_not_found: ${input.id}`)
    if (before.status !== 'draft') {
      throw new InventoryOpError('INVENTORY_INVALID_STATUS', `transfer_not_draft: ${input.id}`)
    }
    const now = nowUtc()
    assertPeriodOpen(now)
    const beforeSnap = transferSnapshot(input.id)
    const lotAllocations = new Map<string, NonNullable<ReturnType<typeof resolveOutboundLots>>>()
    for (const l of readTransferLines(input.id)) {
      const allocation = resolveOutboundLots({
        itemId: l.itemId,
        warehouseId: before.from_warehouse_id,
        qty: l.qty,
        lots: documentLineLots(db, 'stock_transfer', input.id, l.id),
      })
      if (allocation !== null) lotAllocations.set(l.id, allocation)
    }
    for (const l of readTransferLines(input.id)) {
      const allocation = lotAllocations.get(l.id)
      const out = issueStock({
        itemId: l.itemId,
        warehouseId: before.from_warehouse_id,
        qty: l.qty,
        refType: 'stock_transfer',
        refId: input.id,
        createdByUserId: actor,
        allowDeletedItem: true,
        ...(allocation !== undefined ? { lotAllocation: allocation } : {}),
      })
      const inbound = allocation?.map((row) => ({
        lotNo: row.lotNo,
        qty: row.qty,
        expiryDate: null,
        mfgDate: null,
      }))
      receiveStock({
        itemId: l.itemId,
        warehouseId: before.to_warehouse_id,
        qty: l.qty,
        unitCost: out.unitCost,
        refType: 'stock_transfer',
        refId: input.id,
        createdByUserId: actor,
        allowDeletedItem: true,
        ...(inbound !== undefined ? { lotAllocation: inbound } : {}),
      })
    }
    const res = db
      .prepare(
        "UPDATE stock_transfers SET status = 'posted', posted_at_utc = ?, updated_at = ? WHERE id = ? AND status = 'draft'"
      )
      .run(now, now, input.id)
    if (res.changes !== 1) {
      throw new InventoryOpError('INVENTORY_INVALID_STATUS', `transfer_not_draft: ${input.id}`)
    }
    audit({
      actorUserId: actor,
      entity: 'stock_transfer',
      entityId: input.id,
      action: 'update',
      before: beforeSnap,
      after: transferSnapshot(input.id),
    })
  })()
  return transferSnapshot(input.id)
}

/**
 * Update a draft transfer: optional warehouses + note, optionally replace
 * the whole line set. The status guard runs in SQL (`WHERE id = ? AND
 * status = 'draft'`); a row that is no longer a draft makes the UPDATE
 * match zero rows and we surface `INVENTORY_NOT_DRAFT`. Lines (if given)
 * are deleted-and-reinserted in the same transaction; the unique-item
 * guard runs again so a draft cannot be saved with duplicates.
 */
export function updateTransfer(input: {
  id: string
  fromWarehouseId?: string
  toWarehouseId?: string
  note?: string | null | undefined
  lines?: Array<{ itemId: string; qty: string }>
}): Transfer & { lines: TransferLine[] } {
  const db = getDb()
  const actor = getCurrentActorUserId()
  const now = nowUtc()
  db.transaction(() => {
    const before = readTransfer(input.id)
    if (!before) {
      throw new InventoryOpError('INVENTORY_NOT_FOUND', `transfer_not_found: ${input.id}`)
    }
    if (before.status !== 'draft') {
      throw new InventoryOpError('INVENTORY_NOT_DRAFT', `transfer_not_draft: ${input.id}`)
    }
    const beforeSnap = transferSnapshot(input.id)
    const fromId = input.fromWarehouseId ?? before.from_warehouse_id
    const toId = input.toWarehouseId ?? before.to_warehouse_id
    if (fromId === toId) {
      throw new InventoryOpError('INVENTORY_INVALID_INPUT', 'transfer_same_warehouse')
    }
    requireWarehouse(fromId)
    requireWarehouse(toId)
    const note = input.note === undefined ? before.note : input.note
    if (input.lines !== undefined) {
      if (input.lines.length === 0) {
        throw new InventoryOpError('INVENTORY_INVALID_INPUT', 'transfer_has_no_lines')
      }
      assertUniqueItems(input.lines.map((l) => l.itemId))
      const res = db
        .prepare(
          `UPDATE stock_transfers
             SET from_warehouse_id = ?, to_warehouse_id = ?, note = ?, updated_at = ?
           WHERE id = ? AND status = 'draft'`
        )
        .run(fromId, toId, note ?? null, now, input.id)
      if (res.changes !== 1) {
        throw new InventoryOpError('INVENTORY_NOT_DRAFT', `transfer_not_draft: ${input.id}`)
      }
      db.prepare('DELETE FROM stock_transfer_lines WHERE transfer_id = ?').run(input.id)
      clearDocumentLots(db, 'stock_transfer', input.id)
      const stmt = db.prepare(
        'INSERT INTO stock_transfer_lines (id, transfer_id, item_id, qty) VALUES (?, ?, ?, ?)'
      )
      for (const l of input.lines) {
        requireActiveItem(l.itemId)
        stmt.run(nanoid(), input.id, l.itemId, q(parseQty(l.qty, 'qty', false)))
      }
    } else {
      const res = db
        .prepare(
          `UPDATE stock_transfers
             SET from_warehouse_id = ?, to_warehouse_id = ?, note = ?, updated_at = ?
           WHERE id = ? AND status = 'draft'`
        )
        .run(fromId, toId, note ?? null, now, input.id)
      if (res.changes !== 1) {
        throw new InventoryOpError('INVENTORY_NOT_DRAFT', `transfer_not_draft: ${input.id}`)
      }
    }
    audit({
      actorUserId: actor,
      entity: 'stock_transfer',
      entityId: input.id,
      action: 'update',
      before: beforeSnap,
      after: transferSnapshot(input.id),
    })
  })()
  return transferSnapshot(input.id)
}

/**
 * Hard-delete a draft transfer (lines + header). Drafts never moved
 * stock and have no GL impact, so a hard delete is safe; once posted
 * the transfer is immutable and must stay for the audit trail.
 */
export function deleteTransfer(input: { id: string }): { ok: true } {
  const db = getDb()
  const actor = getCurrentActorUserId()
  db.transaction(() => {
    const before = readTransfer(input.id)
    if (!before) {
      throw new InventoryOpError('INVENTORY_NOT_FOUND', `transfer_not_found: ${input.id}`)
    }
    if (before.status !== 'draft') {
      throw new InventoryOpError('INVENTORY_NOT_DRAFT', `transfer_not_draft: ${input.id}`)
    }
    const beforeSnap = transferSnapshot(input.id)
    db.prepare('DELETE FROM stock_transfer_lines WHERE transfer_id = ?').run(input.id)
    clearDocumentLots(db, 'stock_transfer', input.id)
    const res = db
      .prepare(`DELETE FROM stock_transfers WHERE id = ? AND status = 'draft'`)
      .run(input.id)
    if (res.changes !== 1) {
      throw new InventoryOpError('INVENTORY_NOT_DRAFT', `transfer_not_draft: ${input.id}`)
    }
    audit({
      actorUserId: actor,
      entity: 'stock_transfer',
      entityId: input.id,
      action: 'delete',
      before: beforeSnap,
      after: null,
    })
  })()
  return { ok: true }
}

export function listTransfers(
  options: {
    status?: DraftPostedStatus | undefined
    warehouseId?: string | undefined
    limit?: number | undefined
    offset?: number | undefined
  } = {}
): Transfer[] {
  const where: string[] = []
  const params: Array<string | number> = []
  if (options.status) {
    where.push('t.status = ?')
    params.push(options.status)
  }
  if (options.warehouseId) {
    where.push('(t.from_warehouse_id = ? OR t.to_warehouse_id = ?)')
    params.push(options.warehouseId, options.warehouseId)
  }
  const countStmt = getDb().prepare(
    'SELECT COUNT(*) AS n FROM stock_transfer_lines WHERE transfer_id = ?'
  )
  return (
    getDb()
      .prepare(
        `${TRF_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY t.created_at DESC, t.rowid DESC LIMIT ? OFFSET ?`
      )
      .all(...params, options.limit ?? UNLIMITED_ROWS, options.offset ?? 0) as TransferRow[]
  ).map((r) => toTransfer(r, (countStmt.get(r.id) as { n: number }).n))
}

export function getTransfer(id: string): (Transfer & { lines: TransferLine[] }) | null {
  return readTransfer(id) ? transferSnapshot(id) : null
}

// ── Stock card ────────────────────────────────────────────────────────────

export interface StockCardRow {
  movementId: string
  tsUtc: number
  warehouseId: string
  qtyIn: string
  qtyOut: string
  unitCost: string
  /** (qtyIn − qtyOut) × unitCost. */
  value: string
  runningQty: string
  runningValue: string
  /** runningValue / runningQty (0 when nothing on hand). */
  avgCost: string
  refType: string | null
  refId: string | null
  linkType: string | null
  linkId: string | null
  documentNumber: string | null
}

export interface StockCard {
  itemId: string
  sku: string
  name: string
  uom: string
  warehouseId: string | null
  from: number | null
  to: number | null
  openingQty: string
  openingValue: string
  closingQty: string
  closingValue: string
  rows: StockCardRow[]
}

/**
 * Every movement of an item (one warehouse or all), oldest first, with
 * running quantity, value and average cost plus a document link.
 * `from` / `to` are inclusive unix seconds; movements before `from`
 * roll into the opening balance.
 */
export function getStockCard(input: {
  itemId: string
  warehouseId?: string | undefined
  from?: number | undefined
  to?: number | undefined
}): StockCard {
  const db = getDb()
  const item = db.prepare('SELECT id, sku, name, uom FROM items WHERE id = ?').get(input.itemId) as
    | { id: string; sku: string; name: string; uom: string }
    | undefined
  if (!item) throw new InventoryOpError('INVENTORY_NOT_FOUND', `item_not_found: ${input.itemId}`)
  const params: Array<string | number> = [input.itemId]
  let where = 'item_id = ?'
  if (input.warehouseId) {
    where += ' AND warehouse_id = ?'
    params.push(input.warehouseId)
  }
  if (input.to !== undefined) {
    where += ' AND ts_utc <= ?'
    params.push(input.to)
  }
  const movements = db
    .prepare(
      `SELECT id, ts_utc, warehouse_id, qty_in, qty_out, unit_cost, ref_type, ref_id
       FROM stock_movements WHERE ${where} ORDER BY ts_utc ASC, rowid ASC`
    )
    .all(...params) as Array<{
    id: string
    ts_utc: number
    warehouse_id: string
    qty_in: string
    qty_out: string
    unit_cost: string
    ref_type: string | null
    ref_id: string | null
  }>
  const resolve = createDocumentResolver(db)
  let qty = ZERO
  let value = ZERO
  let openingQty = ZERO
  let openingValue = ZERO
  const rows: StockCardRow[] = []
  for (const m of movements) {
    const dq = toDecimal(m.qty_in).minus(toDecimal(m.qty_out))
    const dv = dq.mul(toDecimal(m.unit_cost))
    qty = qty.plus(dq)
    value = value.plus(dv)
    if (input.from !== undefined && m.ts_utc < input.from) {
      openingQty = qty
      openingValue = value
      continue
    }
    const link = resolve(m.ref_type, m.ref_id)
    rows.push({
      movementId: m.id,
      tsUtc: m.ts_utc,
      warehouseId: m.warehouse_id,
      qtyIn: m.qty_in,
      qtyOut: m.qty_out,
      unitCost: m.unit_cost,
      value: q(dv),
      runningQty: q(qty),
      runningValue: q(value),
      avgCost: q(qty.isZero() ? ZERO : value.div(qty)),
      refType: m.ref_type,
      refId: m.ref_id,
      linkType: link.linkType,
      linkId: link.linkId,
      documentNumber: link.documentNumber,
    })
  }
  return {
    itemId: item.id,
    sku: item.sku,
    name: item.name,
    uom: item.uom,
    warehouseId: input.warehouseId ?? null,
    from: input.from ?? null,
    to: input.to ?? null,
    openingQty: q(openingQty),
    openingValue: q(openingValue),
    closingQty: q(qty),
    closingValue: q(value),
    rows,
  }
}
