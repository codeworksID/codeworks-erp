/**
 * Work orders: drafts, list, update, delete, explode, complete and void (D6-D11).
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import {
  assertPeriodOpen,
  requireSystemAccount,
  reverseSystemEntries,
  systemEntryTsUtc,
} from '../accounting/service'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { toDecimal } from '../fx/rates'
import { issueStock, receiveStock } from '../inventory/service'
import { baseCurrency } from '../region/service'
import { type BaseGlLine, postBaseJournal } from '../sales/gl'
import { allocateSequence } from '../sequences/service'
import {
  type RawLot,
  type ResolvedOutboundLot,
  resolveInboundLots,
  resolveOutboundLots,
  reverseMovementLots,
  StockLotError,
} from '../stock/lots'
import { bomReachable } from './boms'
import { ManufacturingError } from './errors'

// ── Shapes ──────────────────────────────────────────────────────────────

export type WorkOrderStatus = 'draft' | 'completed' | 'void'

export interface MaterialLot {
  lotNo: string
  qty: string
}

export interface WorkOrderMaterial {
  id: string
  itemId: string
  sku: string
  itemName: string
  uom: string
  requiredQty: string
  consumedQty: string | null
  scrapQty: string | null
  unitCost: string | null
  consumedCost: string | null
  scrapCost: string | null
  lots: MaterialLot[]
}

export interface WorkOrder {
  id: string
  documentNumber: string
  status: WorkOrderStatus
  itemId: string
  sku: string
  itemName: string
  uom: string
  bomId: string
  warehouseId: string
  warehouseCode: string
  qty: string
  labourCostPerUnit: string
  overheadCostPerUnit: string
  issuedAtUtc: number
  dueAtUtc: number | null
  parentWorkOrderId: string | null
  note: string | null
  producedQty: string | null
  materialCost: string | null
  labourCost: string | null
  overheadCost: string | null
  scrapCost: string | null
  totalCost: string | null
  unitCost: string | null
  completedAtUtc: number | null
  voidedAtUtc: number | null
  createdByUserId: string
  createdAt: number
  updatedAt: number
  materials: WorkOrderMaterial[]
  childIds: string[]
  outputLots: MaterialLot[]
}

export interface WorkOrderSummary {
  id: string
  documentNumber: string
  status: WorkOrderStatus
  itemId: string
  sku: string
  itemName: string
  warehouseId: string
  warehouseCode: string
  qty: string
  producedQty: string | null
  issuedAtUtc: number
  dueAtUtc: number | null
  parentWorkOrderId: string | null
  completedAtUtc: number | null
}

export interface CreateWorkOrderInput {
  itemId: string
  warehouseId: string
  qty: string
  issuedAtUtc: number
  dueAtUtc?: number | null | undefined
  note?: string | null | undefined
  parentWorkOrderId?: string | null | undefined
}

export interface WorkOrderMaterialInput {
  itemId: string
  requiredQty: string
}

export interface UpdateWorkOrderInput {
  id: string
  qty?: string | undefined
  warehouseId?: string | undefined
  issuedAtUtc?: number | undefined
  dueAtUtc?: number | null | undefined
  note?: string | null | undefined
  labourCostPerUnit?: string | undefined
  overheadCostPerUnit?: string | undefined
  materials?: WorkOrderMaterialInput[] | undefined
}

export interface ListWorkOrdersInput {
  status?: WorkOrderStatus | undefined
  itemId?: string | undefined
  warehouseId?: string | undefined
}

export interface ExplodeWorkOrderResult {
  workOrder: WorkOrder
  createdIds: string[]
}

export interface CompleteWorkOrderMaterialInput {
  id: string
  consumedQty: string
  scrapQty: string
  lots?: readonly RawLot[] | undefined
}

export interface CompleteWorkOrderInput {
  id: string
  completedAtUtc: number
  producedQty: string
  materials?: readonly CompleteWorkOrderMaterialInput[] | undefined
  outputLots?: readonly RawLot[] | undefined
}

// ── Rows ────────────────────────────────────────────────────────────────

type Db = ReturnType<typeof getDb>

interface ItemRow {
  id: string
  sku: string
  item_type: string
}

interface ActiveBomRow {
  id: string
  output_qty: string
  labour_cost: string
  overhead_cost: string
}

interface ActiveBomLineRow {
  component_item_id: string
  qty: string
}

interface WorkOrderHeaderRow {
  id: string
  document_number: string | null
  status: WorkOrderStatus
  item_id: string
  sku: string
  item_name: string
  uom: string
  bom_id: string | null
  warehouse_id: string
  warehouse_code: string
  qty: string
  labour_cost_per_unit: string
  overhead_cost_per_unit: string
  issued_at_utc: number
  due_at_utc: number | null
  parent_work_order_id: string | null
  note: string | null
  produced_qty: string | null
  material_cost: string | null
  labour_cost: string | null
  overhead_cost: string | null
  scrap_cost: string | null
  total_cost: string | null
  unit_cost: string | null
  completed_at_utc: number | null
  voided_at_utc: number | null
  created_by_user_id: string | null
  created_at: number
  updated_at: number
}

interface MaterialRow {
  id: string
  item_id: string
  sku: string
  item_name: string
  uom: string
  required_qty: string
  consumed_qty: string | null
  scrap_qty: string | null
  unit_cost: string | null
  consumed_cost: string | null
  scrap_cost: string | null
}

interface MovementLotRow {
  lot_no: string
  qty: string
  qty_in: string
  qty_out: string
}

interface WorkOrderSummaryRow {
  id: string
  document_number: string | null
  status: WorkOrderStatus
  item_id: string
  sku: string
  item_name: string
  warehouse_id: string
  warehouse_code: string
  qty: string
  produced_qty: string | null
  issued_at_utc: number
  due_at_utc: number | null
  parent_work_order_id: string | null
  completed_at_utc: number | null
}

interface NewMaterial {
  itemId: string
  requiredQty: Decimal
}

// ── Helpers ─────────────────────────────────────────────────────────────

const MAX_BOM_DEPTH = 20

function nowUtc(): number {
  return Math.floor(Date.now() / 1000)
}

function round4(value: Decimal): Decimal {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
}

function f4(value: Decimal): string {
  return value.toFixed(4)
}

function nullableF4(value: string | null): string | null {
  return value === null ? null : f4(toDecimal(value))
}

function inTransaction<T>(db: Db, fn: () => T): T {
  return db.inTransaction ? fn() : db.transaction(fn)()
}

function liveItem(db: Db, id: string): ItemRow | undefined {
  return db
    .prepare('SELECT id, sku, item_type FROM items WHERE id = ? AND deleted_at IS NULL')
    .get(id) as ItemRow | undefined
}

function warehouseExists(db: Db, id: string): boolean {
  return db.prepare('SELECT 1 FROM warehouses WHERE id = ?').get(id) !== undefined
}

function activeBom(db: Db, itemId: string): ActiveBomRow | undefined {
  return db
    .prepare(
      `SELECT id, output_qty, labour_cost, overhead_cost
       FROM boms WHERE item_id = ? AND is_active = 1`
    )
    .get(itemId) as ActiveBomRow | undefined
}

function activeBomLines(db: Db, bomId: string): ActiveBomLineRow[] {
  return db
    .prepare(
      `SELECT component_item_id, qty
       FROM bom_lines WHERE bom_id = ? ORDER BY sort_order ASC`
    )
    .all(bomId) as ActiveBomLineRow[]
}

function readWorkOrderHeader(db: Db, id: string): WorkOrderHeaderRow | undefined {
  return db
    .prepare(
      `SELECT w.id, w.document_number, w.status, w.item_id, i.sku, i.name AS item_name,
              i.uom, w.bom_id, w.warehouse_id, wh.code AS warehouse_code, w.qty,
              w.labour_cost_per_unit, w.overhead_cost_per_unit, w.issued_at_utc,
              w.due_at_utc, w.parent_work_order_id, w.note, w.produced_qty,
              w.material_cost, w.labour_cost, w.overhead_cost, w.scrap_cost,
              w.total_cost, w.unit_cost, w.completed_at_utc, w.voided_at_utc,
              w.created_by_user_id, w.created_at, w.updated_at
       FROM work_orders w
       JOIN items i ON i.id = w.item_id
       JOIN warehouses wh ON wh.id = w.warehouse_id
       WHERE w.id = ?`
    )
    .get(id) as WorkOrderHeaderRow | undefined
}

function readMaterialRows(db: Db, workOrderId: string): MaterialRow[] {
  return db
    .prepare(
      `SELECT m.id, m.item_id, i.sku, i.name AS item_name, i.uom, m.required_qty,
              m.consumed_qty, m.scrap_qty, m.unit_cost, m.consumed_cost, m.scrap_cost
       FROM work_order_materials m
       JOIN items i ON i.id = m.item_id
       WHERE m.work_order_id = ?
       ORDER BY m.sort_order ASC`
    )
    .all(workOrderId) as MaterialRow[]
}

function readMovementLots(
  db: Db,
  workOrderId: string,
  itemId: string,
  inbound: boolean
): MaterialLot[] {
  const rows = db
    .prepare(
      `SELECT l.lot_no, ml.qty, sm.qty_in, sm.qty_out
       FROM stock_movement_lots ml
       JOIN stock_movements sm ON sm.id = ml.movement_id
       JOIN stock_lots l ON l.id = ml.lot_id
       WHERE sm.ref_type = 'work_order' AND sm.ref_id = ? AND sm.item_id = ?
       ORDER BY ml.rowid ASC`
    )
    .all(workOrderId, itemId) as MovementLotRow[]
  const lots: MaterialLot[] = []
  for (const row of rows) {
    const marker = toDecimal(inbound ? row.qty_in : row.qty_out)
    if (!marker.gt(0)) continue
    lots.push({ lotNo: row.lot_no, qty: f4(toDecimal(row.qty)) })
  }
  return lots
}

function readWorkOrder(db: Db, id: string): WorkOrder {
  const row = readWorkOrderHeader(db, id)
  if (!row) throw new ManufacturingError('NOT_FOUND', `work_order_not_found: ${id}`)
  const materials = readMaterialRows(db, id).map(
    (material): WorkOrderMaterial => ({
      id: material.id,
      itemId: material.item_id,
      sku: material.sku,
      itemName: material.item_name,
      uom: material.uom,
      requiredQty: f4(toDecimal(material.required_qty)),
      consumedQty: nullableF4(material.consumed_qty),
      scrapQty: nullableF4(material.scrap_qty),
      unitCost: nullableF4(material.unit_cost),
      consumedCost: nullableF4(material.consumed_cost),
      scrapCost: nullableF4(material.scrap_cost),
      lots: readMovementLots(db, id, material.item_id, false),
    })
  )
  const childIds = (
    db
      .prepare('SELECT id FROM work_orders WHERE parent_work_order_id = ? ORDER BY rowid ASC')
      .all(id) as Array<{ id: string }>
  ).map((child) => child.id)
  return {
    id: row.id,
    documentNumber: row.document_number ?? '',
    status: row.status,
    itemId: row.item_id,
    sku: row.sku,
    itemName: row.item_name,
    uom: row.uom,
    bomId: row.bom_id ?? '',
    warehouseId: row.warehouse_id,
    warehouseCode: row.warehouse_code,
    qty: f4(toDecimal(row.qty)),
    labourCostPerUnit: f4(toDecimal(row.labour_cost_per_unit)),
    overheadCostPerUnit: f4(toDecimal(row.overhead_cost_per_unit)),
    issuedAtUtc: row.issued_at_utc,
    dueAtUtc: row.due_at_utc,
    parentWorkOrderId: row.parent_work_order_id,
    note: row.note,
    producedQty: nullableF4(row.produced_qty),
    materialCost: nullableF4(row.material_cost),
    labourCost: nullableF4(row.labour_cost),
    overheadCost: nullableF4(row.overhead_cost),
    scrapCost: nullableF4(row.scrap_cost),
    totalCost: nullableF4(row.total_cost),
    unitCost: nullableF4(row.unit_cost),
    completedAtUtc: row.completed_at_utc,
    voidedAtUtc: row.voided_at_utc,
    createdByUserId: row.created_by_user_id ?? '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    materials,
    childIds,
    outputLots: readMovementLots(db, id, row.item_id, true),
  }
}

function insertMaterials(db: Db, workOrderId: string, materials: NewMaterial[]): void {
  const stmt = db.prepare(
    `INSERT INTO work_order_materials
     (id, work_order_id, item_id, required_qty, consumed_qty, scrap_qty, unit_cost,
      consumed_cost, scrap_cost, sort_order)
     VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?)`
  )
  materials.forEach((material, index) => {
    stmt.run(nanoid(), workOrderId, material.itemId, f4(material.requiredQty), index)
  })
}

function snapshotMaterials(db: Db, bom: ActiveBomRow, qty: Decimal): NewMaterial[] {
  const outputQty = toDecimal(bom.output_qty)
  return activeBomLines(db, bom.id).map((line) => ({
    itemId: line.component_item_id,
    requiredQty: round4(toDecimal(line.qty).mul(qty).div(outputQty)),
  }))
}

function stockOnHand(db: Db, itemId: string, warehouseId: string): Decimal {
  const row = db
    .prepare('SELECT qty FROM stock_levels WHERE item_id = ? AND warehouse_id = ?')
    .get(itemId, warehouseId) as { qty: string } | undefined
  return row ? toDecimal(row.qty) : new Decimal(0)
}

function itemTracking(db: Db, itemId: string): string {
  const row = db
    .prepare(
      `SELECT i.item_type, COALESCE(s.tracking, 'none') AS tracking
       FROM items i LEFT JOIN item_stock_settings s ON s.item_id = i.id
       WHERE i.id = ?`
    )
    .get(itemId) as { item_type: string; tracking: string } | undefined
  if (!row || row.item_type === 'service') return 'none'
  return row.tracking
}

function reservedOthers(
  db: Db,
  itemId: string,
  warehouseId: string,
  excludeWorkOrderId: string
): Decimal {
  const rows = db
    .prepare(
      `SELECT m.required_qty
       FROM work_order_materials m
       JOIN work_orders w ON w.id = m.work_order_id
       WHERE m.item_id = ? AND w.warehouse_id = ? AND w.status = 'draft' AND w.id <> ?`
    )
    .all(itemId, warehouseId, excludeWorkOrderId) as Array<{ required_qty: string }>
  let total = new Decimal(0)
  for (const row of rows) total = total.add(toDecimal(row.required_qty))
  return total
}

function childrenQty(db: Db, workOrderId: string, itemId: string): Decimal {
  const rows = db
    .prepare(
      `SELECT qty FROM work_orders
       WHERE parent_work_order_id = ? AND item_id = ? AND status = 'draft'`
    )
    .all(workOrderId, itemId) as Array<{ qty: string }>
  let total = new Decimal(0)
  for (const row of rows) total = total.add(toDecimal(row.qty))
  return total
}

// ── D6 create ───────────────────────────────────────────────────────────

function createWorkOrderAt(input: CreateWorkOrderInput, now: number): WorkOrder {
  const db = getDb()
  const item = liveItem(db, input.itemId)
  if (!item) throw new ManufacturingError('NOT_FOUND', `item_not_found: ${input.itemId}`)
  if (!warehouseExists(db, input.warehouseId)) {
    throw new ManufacturingError('NOT_FOUND', `warehouse_not_found: ${input.warehouseId}`)
  }
  const bom = activeBom(db, item.id)
  if (!bom) throw new ManufacturingError('NO_ACTIVE_BOM', `no_active_bom: ${item.sku}`)

  const qty = round4(toDecimal(input.qty))
  const materials = snapshotMaterials(db, bom, qty)
  const id = nanoid()
  const actorId = getCurrentActorUserId()

  return inTransaction(db, () => {
    const documentNumber = allocateSequence('work_order', new Date(input.issuedAtUtc * 1000))
    db.prepare(
      `INSERT INTO work_orders
       (id, document_number, status, item_id, bom_id, warehouse_id, qty,
        labour_cost_per_unit, overhead_cost_per_unit, issued_at_utc, due_at_utc,
        parent_work_order_id, note, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      documentNumber,
      item.id,
      bom.id,
      input.warehouseId,
      f4(qty),
      f4(toDecimal(bom.labour_cost)),
      f4(toDecimal(bom.overhead_cost)),
      input.issuedAtUtc,
      input.dueAtUtc ?? null,
      input.parentWorkOrderId ?? null,
      input.note ?? null,
      actorId,
      now,
      now
    )
    insertMaterials(db, id, materials)
    const workOrder = readWorkOrder(db, id)
    audit({ entity: 'work_order', entityId: id, action: 'create', after: workOrder })
    return workOrder
  })
}

/** D6 create, exported for `production:createWorkOrders` (TODO 7). */
export function createWorkOrder(input: CreateWorkOrderInput): WorkOrder {
  return createWorkOrderAt(input, nowUtc())
}

// ── Public service ──────────────────────────────────────────────────────

export function getWorkOrder(id: string): WorkOrder {
  return readWorkOrder(getDb(), id)
}

export function listWorkOrders(input: ListWorkOrdersInput): WorkOrderSummary[] {
  const db = getDb()
  const where: string[] = []
  const params: string[] = []
  if (input.status !== undefined) {
    where.push('w.status = ?')
    params.push(input.status)
  }
  if (input.itemId !== undefined) {
    where.push('w.item_id = ?')
    params.push(input.itemId)
  }
  if (input.warehouseId !== undefined) {
    where.push('w.warehouse_id = ?')
    params.push(input.warehouseId)
  }
  const filter = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
  const rows = db
    .prepare(
      `SELECT w.id, w.document_number, w.status, w.item_id, i.sku, i.name AS item_name,
              w.warehouse_id, wh.code AS warehouse_code, w.qty, w.produced_qty,
              w.issued_at_utc, w.due_at_utc, w.parent_work_order_id, w.completed_at_utc
       FROM work_orders w
       JOIN items i ON i.id = w.item_id
       JOIN warehouses wh ON wh.id = w.warehouse_id
       ${filter}
       ORDER BY w.issued_at_utc DESC, w.rowid DESC`
    )
    .all(...params) as WorkOrderSummaryRow[]
  return rows.map((row) => ({
    id: row.id,
    documentNumber: row.document_number ?? '',
    status: row.status,
    itemId: row.item_id,
    sku: row.sku,
    itemName: row.item_name,
    warehouseId: row.warehouse_id,
    warehouseCode: row.warehouse_code,
    qty: f4(toDecimal(row.qty)),
    producedQty: nullableF4(row.produced_qty),
    issuedAtUtc: row.issued_at_utc,
    dueAtUtc: row.due_at_utc,
    parentWorkOrderId: row.parent_work_order_id,
    completedAtUtc: row.completed_at_utc,
  }))
}

export function updateWorkOrder(input: UpdateWorkOrderInput): WorkOrder {
  const db = getDb()
  const id = input.id
  const header = readWorkOrderHeader(db, id)
  if (!header) throw new ManufacturingError('NOT_FOUND', `work_order_not_found: ${id}`)
  if (header.status !== 'draft') {
    throw new ManufacturingError('WORK_ORDER_NOT_DRAFT', `work_order_not_draft: ${id}`)
  }
  if (input.warehouseId !== undefined && !warehouseExists(db, input.warehouseId)) {
    throw new ManufacturingError('NOT_FOUND', `warehouse_not_found: ${input.warehouseId}`)
  }

  let nextMaterials: NewMaterial[] | undefined
  if (input.materials !== undefined) {
    const seen = new Set<string>()
    const list: NewMaterial[] = []
    for (const line of input.materials) {
      const item = liveItem(db, line.itemId)
      if (!item) throw new ManufacturingError('NOT_FOUND', `item_not_found: ${line.itemId}`)
      if (item.item_type === 'service') {
        throw new ManufacturingError('BOM_NOT_STOCK', `bom_not_stock: ${item.sku}`)
      }
      if (seen.has(item.id)) {
        throw new ManufacturingError('BOM_DUPLICATE', `bom_duplicate: ${item.sku}`)
      }
      seen.add(item.id)
      if (item.id === header.item_id || bomReachable(item.id, header.item_id)) {
        throw new ManufacturingError('BOM_CYCLE', `bom_cycle: ${item.sku}`)
      }
      list.push({
        itemId: item.id,
        requiredQty: round4(toDecimal(line.requiredQty)),
      })
    }
    nextMaterials = list
  }

  const storedQty = toDecimal(header.qty)
  const qtyInput = input.qty
  const qty = qtyInput !== undefined ? round4(toDecimal(qtyInput)) : storedQty
  if (nextMaterials === undefined && qtyInput !== undefined && !qty.eq(storedQty)) {
    const bom = activeBom(db, header.item_id)
    if (!bom) {
      throw new ManufacturingError('NO_ACTIVE_BOM', `no_active_bom: ${header.sku}`)
    }
    nextMaterials = snapshotMaterials(db, bom, qty)
  }

  const warehouseId = input.warehouseId ?? header.warehouse_id
  const labourCostPerUnit =
    input.labourCostPerUnit !== undefined
      ? f4(round4(toDecimal(input.labourCostPerUnit)))
      : header.labour_cost_per_unit
  const overheadCostPerUnit =
    input.overheadCostPerUnit !== undefined
      ? f4(round4(toDecimal(input.overheadCostPerUnit)))
      : header.overhead_cost_per_unit
  const issuedAtUtc = input.issuedAtUtc ?? header.issued_at_utc
  const dueAtUtc = input.dueAtUtc !== undefined ? input.dueAtUtc : header.due_at_utc
  const note = input.note !== undefined ? input.note : header.note
  const now = nowUtc()

  return inTransaction(db, () => {
    db.prepare(
      `UPDATE work_orders
       SET qty = ?, warehouse_id = ?, labour_cost_per_unit = ?, overhead_cost_per_unit = ?,
           issued_at_utc = ?, due_at_utc = ?, note = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      f4(qty),
      warehouseId,
      labourCostPerUnit,
      overheadCostPerUnit,
      issuedAtUtc,
      dueAtUtc,
      note,
      now,
      id
    )
    if (nextMaterials !== undefined) {
      db.prepare('DELETE FROM work_order_materials WHERE work_order_id = ?').run(id)
      insertMaterials(db, id, nextMaterials)
    }
    const workOrder = readWorkOrder(db, id)
    audit({ entity: 'work_order', entityId: id, action: 'update', after: workOrder })
    return workOrder
  })
}

export function deleteWorkOrder(id: string): void {
  const db = getDb()
  const before = readWorkOrder(db, id)
  if (before.status !== 'draft') {
    throw new ManufacturingError('WORK_ORDER_NOT_DRAFT', `work_order_not_draft: ${id}`)
  }
  inTransaction(db, () => {
    db.prepare(
      'UPDATE work_orders SET parent_work_order_id = NULL WHERE parent_work_order_id = ?'
    ).run(id)
    db.prepare('DELETE FROM work_order_materials WHERE work_order_id = ?').run(id)
    db.prepare('DELETE FROM work_orders WHERE id = ?').run(id)
    audit({ entity: 'work_order', entityId: id, action: 'delete', before })
  })
}

function explodeAt(
  db: Db,
  workOrderId: string,
  level: number,
  createdIds: string[],
  now: number
): void {
  const header = readWorkOrderHeader(db, workOrderId)
  if (!header) throw new ManufacturingError('NOT_FOUND', `work_order_not_found: ${workOrderId}`)
  for (const material of readMaterialRows(db, workOrderId)) {
    if (activeBom(db, material.item_id) === undefined) continue
    const onHand = stockOnHand(db, material.item_id, header.warehouse_id)
    const reserved = reservedOthers(db, material.item_id, header.warehouse_id, workOrderId)
    const difference = onHand.sub(reserved)
    const available = difference.gt(0) ? difference : new Decimal(0)
    const children = childrenQty(db, workOrderId, material.item_id)
    const short = toDecimal(material.required_qty).sub(available).sub(children)
    if (!short.gt(0)) continue
    if (level + 1 > MAX_BOM_DEPTH) {
      throw new ManufacturingError('BOM_TOO_DEEP', `bom_too_deep: ${material.sku}`)
    }
    const child = createWorkOrderAt(
      {
        itemId: material.item_id,
        warehouseId: header.warehouse_id,
        qty: f4(round4(short)),
        issuedAtUtc: header.issued_at_utc,
        dueAtUtc: header.due_at_utc,
        note: null,
        parentWorkOrderId: workOrderId,
      },
      now
    )
    createdIds.push(child.id)
    explodeAt(db, child.id, level + 1, createdIds, now)
  }
}

export function explodeWorkOrder(id: string): ExplodeWorkOrderResult {
  const db = getDb()
  const header = readWorkOrderHeader(db, id)
  if (!header) throw new ManufacturingError('NOT_FOUND', `work_order_not_found: ${id}`)
  if (header.status !== 'draft') {
    throw new ManufacturingError('WORK_ORDER_NOT_DRAFT', `work_order_not_draft: ${id}`)
  }
  const now = nowUtc()
  const createdIds: string[] = []
  inTransaction(db, () => {
    explodeAt(db, id, 0, createdIds, now)
  })
  return { workOrder: readWorkOrder(db, id), createdIds }
}

// ── D9 completion ───────────────────────────────────────────────────────

interface CompleteMaterialPlan {
  row: MaterialRow
  consumed: Decimal
  scrap: Decimal
  issued: Decimal
  allocation: ResolvedOutboundLot[] | null
}

export function completeWorkOrder(input: CompleteWorkOrderInput): WorkOrder {
  const db = getDb()
  const id = input.id
  const header = readWorkOrderHeader(db, id)
  if (!header) throw new ManufacturingError('NOT_FOUND', `work_order_not_found: ${id}`)
  if (header.status !== 'draft') {
    throw new ManufacturingError('WORK_ORDER_NOT_DRAFT', `work_order_not_draft: ${id}`)
  }
  const completedAtUtc = input.completedAtUtc
  assertPeriodOpen(completedAtUtc)

  const materialRows = readMaterialRows(db, id)
  const knownIds = new Set(materialRows.map((row) => row.id))
  const givenById = new Map<string, CompleteWorkOrderMaterialInput>()
  for (const line of input.materials ?? []) {
    if (!knownIds.has(line.id) || givenById.has(line.id)) {
      throw new ManufacturingError(
        'WORK_ORDER_MATERIAL_UNKNOWN',
        `work_order_material_unknown: ${line.id}`
      )
    }
    givenById.set(line.id, line)
  }

  const producedQty = round4(toDecimal(input.producedQty))
  const plans: CompleteMaterialPlan[] = []
  for (const row of materialRows) {
    const given = givenById.get(row.id)
    const consumed =
      given !== undefined ? round4(toDecimal(given.consumedQty)) : toDecimal(row.required_qty)
    const scrap = given !== undefined ? round4(toDecimal(given.scrapQty)) : new Decimal(0)
    const issued = consumed.add(scrap)
    const lots = given?.lots ?? []
    let allocation: ResolvedOutboundLot[] | null = null
    if (issued.isZero()) {
      if (lots.length > 0) {
        const tracking = itemTracking(db, row.item_id)
        if (tracking === 'none') {
          throw new StockLotError('LOTS_NOT_TRACKED', `lots_not_tracked: ${row.sku}`)
        }
        throw new StockLotError('LOTS_QTY_MISMATCH', `lots_qty_mismatch: ${row.sku}`)
      }
    } else {
      if (stockOnHand(db, row.item_id, header.warehouse_id).lt(issued)) {
        throw new ManufacturingError('INSUFFICIENT_STOCK', `insufficient_stock: ${row.sku}`)
      }
      allocation = resolveOutboundLots({
        itemId: row.item_id,
        warehouseId: header.warehouse_id,
        qty: f4(issued),
        lots,
      })
    }
    plans.push({ row, consumed, scrap, issued, allocation })
  }

  const outputAllocation = resolveInboundLots({
    itemId: header.item_id,
    warehouseId: header.warehouse_id,
    qty: f4(producedQty),
    lots: input.outputLots ?? [],
  })

  const actor = getCurrentActorUserId()
  const now = nowUtc()
  return inTransaction(db, () => {
    let materialCost = new Decimal(0)
    let scrapCost = new Decimal(0)
    for (const plan of plans) {
      if (plan.issued.gt(0)) {
        const movement = issueStock({
          itemId: plan.row.item_id,
          warehouseId: header.warehouse_id,
          qty: f4(plan.issued),
          refType: 'work_order',
          refId: id,
          createdByUserId: actor,
          tsUtc: completedAtUtc,
          ...(plan.allocation !== null ? { lotAllocation: plan.allocation } : {}),
        })
        const unit = toDecimal(movement.unitCost)
        const consumedCost = round4(plan.consumed.mul(unit))
        const scrapLineCost = round4(plan.scrap.mul(unit))
        db.prepare(
          `UPDATE work_order_materials
           SET consumed_qty = ?, scrap_qty = ?, unit_cost = ?, consumed_cost = ?, scrap_cost = ?
           WHERE id = ?`
        ).run(
          f4(plan.consumed),
          f4(plan.scrap),
          f4(unit),
          f4(consumedCost),
          f4(scrapLineCost),
          plan.row.id
        )
        materialCost = materialCost.add(consumedCost)
        scrapCost = scrapCost.add(scrapLineCost)
      } else {
        db.prepare(
          `UPDATE work_order_materials
           SET consumed_qty = ?, scrap_qty = ?, unit_cost = ?, consumed_cost = ?, scrap_cost = ?
           WHERE id = ?`
        ).run('0.0000', '0.0000', '0.0000', '0.0000', '0.0000', plan.row.id)
      }
    }

    const labourCost = round4(producedQty.mul(toDecimal(header.labour_cost_per_unit)))
    const overheadCost = round4(producedQty.mul(toDecimal(header.overhead_cost_per_unit)))
    const totalCost = materialCost.add(labourCost).add(overheadCost)
    const unitCost = round4(totalCost.div(producedQty))
    const stockValue = round4(producedQty.mul(unitCost))
    const remainder = totalCost.sub(stockValue)
    const net5180 = scrapCost.add(remainder)

    receiveStock({
      itemId: header.item_id,
      warehouseId: header.warehouse_id,
      qty: f4(producedQty),
      unitCost: f4(unitCost),
      refType: 'work_order',
      refId: id,
      createdByUserId: actor,
      tsUtc: completedAtUtc,
      ...(outputAllocation !== null ? { lotAllocation: outputAllocation } : {}),
    })

    const creditInventory = materialCost.add(scrapCost)
    const hasJournal =
      stockValue.gt(0) ||
      !net5180.isZero() ||
      creditInventory.gt(0) ||
      labourCost.gt(0) ||
      overheadCost.gt(0)
    if (hasJournal) {
      const inventoryAccount = requireSystemAccount('1300')
      const lines: BaseGlLine[] = []
      if (stockValue.gt(0)) {
        lines.push({
          accountId: inventoryAccount,
          side: 'debit',
          base: stockValue,
          original: null,
        })
      }
      if (!net5180.isZero()) {
        lines.push({
          accountId: requireSystemAccount('5180'),
          side: net5180.gt(0) ? 'debit' : 'credit',
          base: net5180.abs(),
          original: null,
        })
      }
      if (creditInventory.gt(0)) {
        lines.push({
          accountId: inventoryAccount,
          side: 'credit',
          base: creditInventory,
          original: null,
        })
      }
      if (labourCost.gt(0)) {
        lines.push({
          accountId: requireSystemAccount('5160'),
          side: 'credit',
          base: labourCost,
          original: null,
        })
      }
      if (overheadCost.gt(0)) {
        lines.push({
          accountId: requireSystemAccount('5170'),
          side: 'credit',
          base: overheadCost,
          original: null,
        })
      }
      postBaseJournal({
        refType: 'work_order',
        refId: id,
        tsUtc: completedAtUtc,
        memo: `Work order ${header.document_number ?? ''}`,
        postedByUserId: actor,
        currencyCode: baseCurrency(),
        fxRateLocked: '1',
        lines,
      })
    }

    db.prepare(
      `UPDATE work_orders
       SET produced_qty = ?, material_cost = ?, labour_cost = ?, overhead_cost = ?,
           scrap_cost = ?, total_cost = ?, unit_cost = ?, status = 'completed',
           completed_at_utc = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      f4(producedQty),
      f4(materialCost),
      f4(labourCost),
      f4(overheadCost),
      f4(scrapCost),
      f4(totalCost),
      f4(unitCost),
      completedAtUtc,
      now,
      id
    )
    const workOrder = readWorkOrder(db, id)
    audit({ entity: 'work_order', entityId: id, action: 'post', after: workOrder })
    return workOrder
  })
}

// ── D11 void ────────────────────────────────────────────────────────────

interface WorkOrderMovementRow {
  id: string
  item_id: string
  warehouse_id: string
  qty_in: string
  qty_out: string
  unit_cost: string
}

export function voidWorkOrder(id: string): WorkOrder {
  const db = getDb()
  const header = readWorkOrderHeader(db, id)
  if (!header) throw new ManufacturingError('NOT_FOUND', `work_order_not_found: ${id}`)
  if (header.status !== 'completed') {
    throw new ManufacturingError('WORK_ORDER_NOT_COMPLETED', `work_order_not_completed: ${id}`)
  }
  const reverseTs = systemEntryTsUtc('work_order', id) ?? header.completed_at_utc ?? nowUtc()
  assertPeriodOpen(reverseTs)
  const producedQty = toDecimal(header.produced_qty ?? '0')
  if (stockOnHand(db, header.item_id, header.warehouse_id).lt(producedQty)) {
    throw new ManufacturingError('INSUFFICIENT_STOCK', `insufficient_stock: ${header.sku}`)
  }

  const movements = db
    .prepare(
      `SELECT id, item_id, warehouse_id, qty_in, qty_out, unit_cost
       FROM stock_movements
       WHERE ref_type = 'work_order' AND ref_id = ?
       ORDER BY rowid ASC`
    )
    .all(id) as WorkOrderMovementRow[]
  const outputMovement = movements.find(
    (movement) => movement.item_id === header.item_id && toDecimal(movement.qty_in).gt(0)
  )
  const materialMovements = movements.filter((movement) => toDecimal(movement.qty_out).gt(0))

  const actor = getCurrentActorUserId()
  const now = nowUtc()
  return inTransaction(db, () => {
    if (outputMovement !== undefined) {
      const reversing = issueStock({
        itemId: header.item_id,
        warehouseId: header.warehouse_id,
        qty: f4(producedQty),
        reverseAtUnitCost: f4(toDecimal(outputMovement.unit_cost)),
        refType: 'work_order_void',
        refId: id,
        createdByUserId: actor,
        tsUtc: reverseTs,
        allowDeletedItem: true,
      })
      reverseMovementLots(db, outputMovement.id, reversing.id)
    }
    for (const movement of materialMovements) {
      const reversing = receiveStock({
        itemId: movement.item_id,
        warehouseId: movement.warehouse_id,
        qty: f4(toDecimal(movement.qty_out)),
        unitCost: f4(toDecimal(movement.unit_cost)),
        refType: 'work_order_void',
        refId: id,
        createdByUserId: actor,
        tsUtc: reverseTs,
        allowDeletedItem: true,
      })
      reverseMovementLots(db, movement.id, reversing.id)
    }
    reverseSystemEntries({
      refType: 'work_order',
      refId: id,
      tsUtc: reverseTs,
      memo: 'Work order void',
      postedByUserId: actor,
    })
    db.prepare(
      "UPDATE work_orders SET status = 'void', voided_at_utc = ?, updated_at = ? WHERE id = ?"
    ).run(now, now, id)
    const workOrder = readWorkOrder(db, id)
    audit({ entity: 'work_order', entityId: id, action: 'void', after: workOrder })
    return workOrder
  })
}
