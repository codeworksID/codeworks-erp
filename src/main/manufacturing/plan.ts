/**
 * Production plan (D12): what to make and what to buy for a warehouse.
 */
import Decimal from 'decimal.js'
import { getDb } from '../db/connection'
import { toDecimal } from '../fx/rates'
import { defaultWarehouseId } from '../sales/gl'
import { onOrderQty, resolveSupplier } from '../stock/reorder'
import { ManufacturingError } from './errors'
import { createWorkOrder } from './work-orders'

type Db = ReturnType<typeof getDb>

export interface PlanMake {
  itemId: string
  sku: string
  itemName: string
  uom: string
  level: number
  onHand: string
  openWorkOrders: string
  reserved: string
  salesOrderDemand: string
  dependentDemand: string
  reorderLevel: string | null
  reorderQty: string | null
  suggestedQty: string
}

export interface PlanBuy {
  itemId: string
  sku: string
  itemName: string
  uom: string
  onHand: string
  onOrder: string
  reserved: string
  dependentDemand: string
  suggestedQty: string
  supplierId: string | null
  supplierName: string | null
}

export interface ProductionPlan {
  warehouseId: string
  workOrders: PlanMake[]
  purchases: PlanBuy[]
}

export interface ProductionLineInput {
  itemId: string
  qty: string
  dueAtUtc?: number | null | undefined
}

interface CandidateRow {
  id: string
  sku: string
  name: string
  uom: string
  item_type: string
}

interface Candidate {
  id: string
  sku: string
  name: string
  uom: string
  itemType: string
  level: number
}

interface GraphBom {
  outputQty: Decimal
  lines: Array<{ componentItemId: string; qty: Decimal }>
}

interface RuleRow {
  reorder_level: string
  reorder_qty: string
}

function round4(value: Decimal): Decimal {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
}

function f4(value: Decimal): string {
  return round4(value).toFixed(4)
}

function resolvePlanWarehouse(
  db: Db,
  warehouseId: string | undefined
): { id: string; isDefault: boolean } {
  let id: string
  if (warehouseId !== undefined) {
    const row = db.prepare('SELECT id FROM warehouses WHERE id = ?').get(warehouseId)
    if (!row) {
      throw new ManufacturingError('NOT_FOUND', `warehouse_not_found: ${warehouseId}`)
    }
    id = warehouseId
  } else {
    id = defaultWarehouseId()
  }
  const row = db.prepare('SELECT is_default FROM warehouses WHERE id = ?').get(id) as
    | { is_default: number }
    | undefined
  return { id, isDefault: row?.is_default === 1 }
}

function stockOnHand(db: Db, itemId: string, warehouseId: string): Decimal {
  const row = db
    .prepare('SELECT qty FROM stock_levels WHERE item_id = ? AND warehouse_id = ?')
    .get(itemId, warehouseId) as { qty: string } | undefined
  return row ? toDecimal(row.qty) : new Decimal(0)
}

function openWorkOrders(db: Db, itemId: string, warehouseId: string): Decimal {
  const rows = db
    .prepare(
      `SELECT qty FROM work_orders
       WHERE item_id = ? AND warehouse_id = ? AND status = 'draft'`
    )
    .all(itemId, warehouseId) as Array<{ qty: string }>
  let total = new Decimal(0)
  for (const row of rows) total = total.add(toDecimal(row.qty))
  return total
}

function reservedQty(db: Db, itemId: string, warehouseId: string): Decimal {
  const rows = db
    .prepare(
      `SELECT m.required_qty AS qty
       FROM work_order_materials m
       JOIN work_orders w ON w.id = m.work_order_id
       WHERE m.item_id = ? AND w.warehouse_id = ? AND w.status = 'draft'`
    )
    .all(itemId, warehouseId) as Array<{ qty: string }>
  let total = new Decimal(0)
  for (const row of rows) total = total.add(toDecimal(row.qty))
  return total
}

function salesOrderDemand(db: Db, itemId: string): Decimal {
  const lines = db
    .prepare(
      `SELECT l.id AS line_id, l.qty AS qty
       FROM sales_order_lines l
       JOIN sales_orders o ON o.id = l.sales_order_id
       WHERE l.item_id = ?
         AND o.status = 'confirmed'
         AND o.deleted_at IS NULL`
    )
    .all(itemId) as Array<{ line_id: string; qty: string }>
  const deliveredStmt = db.prepare(
    `SELECT dl.qty AS qty
     FROM delivery_order_lines dl
     JOIN delivery_orders d ON d.id = dl.delivery_order_id
     WHERE dl.sales_order_line_id = ?
       AND d.status <> 'void'
       AND d.deleted_at IS NULL`
  )
  let demand = new Decimal(0)
  for (const line of lines) {
    let delivered = new Decimal(0)
    for (const row of deliveredStmt.all(line.line_id) as Array<{ qty: string }>) {
      delivered = delivered.add(toDecimal(row.qty))
    }
    const remaining = toDecimal(line.qty).minus(delivered)
    if (remaining.gt(0)) demand = demand.add(remaining)
  }
  return demand
}

function ruleFor(
  db: Db,
  itemId: string,
  warehouseId: string
): { level: Decimal; qty: Decimal } | null {
  const row = db
    .prepare(
      'SELECT reorder_level, reorder_qty FROM reorder_rules WHERE item_id = ? AND warehouse_id = ?'
    )
    .get(itemId, warehouseId) as RuleRow | undefined
  if (!row) return null
  return { level: toDecimal(row.reorder_level), qty: toDecimal(row.reorder_qty) }
}

export function planProduction(input: {
  warehouseId?: string | undefined
  includeSalesOrders?: boolean | undefined
  includeReorder?: boolean | undefined
}): ProductionPlan {
  const db = getDb()
  const includeSalesOrders = input.includeSalesOrders ?? true
  const includeReorder = input.includeReorder ?? true
  const warehouse = resolvePlanWarehouse(db, input.warehouseId)

  const bomHeaders = db
    .prepare(
      `SELECT b.id, b.item_id, b.output_qty
       FROM boms b
       JOIN items i ON i.id = b.item_id AND i.deleted_at IS NULL
       WHERE b.is_active = 1
       ORDER BY b.item_id ASC`
    )
    .all() as Array<{ id: string; item_id: string; output_qty: string }>
  const bomsByItem = new Map<string, GraphBom>()
  const itemByBomId = new Map<string, string>()
  for (const row of bomHeaders) {
    itemByBomId.set(row.id, row.item_id)
    bomsByItem.set(row.item_id, { outputQty: toDecimal(row.output_qty), lines: [] })
  }
  const bomLines = db
    .prepare(
      `SELECT bl.bom_id AS bom_id, bl.component_item_id AS component_item_id, bl.qty AS qty
       FROM bom_lines bl
       JOIN boms b ON b.id = bl.bom_id
       JOIN items i ON i.id = b.item_id AND i.deleted_at IS NULL
       WHERE b.is_active = 1
       ORDER BY bl.bom_id ASC, bl.sort_order ASC`
    )
    .all() as Array<{ bom_id: string; component_item_id: string; qty: string }>
  for (const row of bomLines) {
    const itemId = itemByBomId.get(row.bom_id)
    if (itemId === undefined) continue
    const bom = bomsByItem.get(itemId)
    if (!bom) continue
    bom.lines.push({ componentItemId: row.component_item_id, qty: toDecimal(row.qty) })
  }

  const candidateRows = db
    .prepare(
      `SELECT i.id, i.sku, i.name, i.uom, i.item_type
       FROM items i
       WHERE i.id IN (
         SELECT b.item_id
         FROM boms b
         JOIN items bi ON bi.id = b.item_id AND bi.deleted_at IS NULL
         WHERE b.is_active = 1
         UNION
         SELECT bl.component_item_id
         FROM bom_lines bl
         JOIN boms b ON b.id = bl.bom_id
         JOIN items bi ON bi.id = b.item_id AND bi.deleted_at IS NULL
         WHERE b.is_active = 1
       )`
    )
    .all() as CandidateRow[]
  const candidates: Candidate[] = candidateRows.map((row) => ({
    id: row.id,
    sku: row.sku,
    name: row.name,
    uom: row.uom,
    itemType: row.item_type,
    level: 0,
  }))

  const levels = new Map<string, number>()
  for (const candidate of candidates) levels.set(candidate.id, 0)
  for (let pass = 0; pass < 21; pass++) {
    let changed = false
    for (const [itemId, bom] of bomsByItem) {
      const parentLevel = levels.get(itemId) ?? 0
      for (const line of bom.lines) {
        const current = levels.get(line.componentItemId) ?? 0
        if (parentLevel + 1 > current) {
          levels.set(line.componentItemId, parentLevel + 1)
          changed = true
        }
      }
    }
    if (!changed) break
  }
  for (const candidate of candidates) candidate.level = levels.get(candidate.id) ?? 0
  candidates.sort((a, b) => {
    if (a.level !== b.level) return a.level - b.level
    return a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0
  })

  const dependent = new Map<string, Decimal>()
  for (const candidate of candidates) dependent.set(candidate.id, new Decimal(0))

  const workOrders: PlanMake[] = []
  const purchases: PlanBuy[] = []
  for (const candidate of candidates) {
    const onHand = stockOnHand(db, candidate.id, warehouse.id)
    const dep = dependent.get(candidate.id) ?? new Decimal(0)
    const bom = bomsByItem.get(candidate.id)
    if (bom) {
      const openWo = openWorkOrders(db, candidate.id, warehouse.id)
      const reserved = reservedQty(db, candidate.id, warehouse.id)
      const soDemand =
        includeSalesOrders && warehouse.isDefault
          ? salesOrderDemand(db, candidate.id)
          : new Decimal(0)
      const rule = includeReorder ? ruleFor(db, candidate.id, warehouse.id) : null
      if (!(soDemand.gt(0) || rule !== null || dep.gt(0))) continue
      const projected = onHand.add(openWo).sub(reserved).sub(soDemand).sub(dep)
      let suggested = new Decimal(0)
      if (rule && projected.lte(rule.level)) {
        const deficit = rule.level.sub(projected)
        suggested = rule.qty.gte(deficit) ? rule.qty : deficit
      } else if (projected.lt(0)) {
        suggested = projected.neg()
      }
      suggested = round4(suggested)
      if (!suggested.gt(0)) continue
      workOrders.push({
        itemId: candidate.id,
        sku: candidate.sku,
        itemName: candidate.name,
        uom: candidate.uom,
        level: candidate.level,
        onHand: f4(onHand),
        openWorkOrders: f4(openWo),
        reserved: f4(reserved),
        salesOrderDemand: f4(soDemand),
        dependentDemand: f4(dep),
        reorderLevel: rule ? f4(rule.level) : null,
        reorderQty: rule ? f4(rule.qty) : null,
        suggestedQty: f4(suggested),
      })
      for (const line of bom.lines) {
        const add = round4(line.qty.mul(suggested).div(bom.outputQty))
        const current = dependent.get(line.componentItemId) ?? new Decimal(0)
        dependent.set(line.componentItemId, current.add(add))
      }
    } else {
      if (candidate.itemType === 'service') continue
      if (!dep.gt(0)) continue
      const onOrder = onOrderQty(db, candidate.id, warehouse.id, warehouse.isDefault)
      const reserved = reservedQty(db, candidate.id, warehouse.id)
      const projected = onHand.add(onOrder).sub(reserved).sub(dep)
      if (!projected.lt(0)) continue
      const supplier = resolveSupplier(db, candidate.id)
      purchases.push({
        itemId: candidate.id,
        sku: candidate.sku,
        itemName: candidate.name,
        uom: candidate.uom,
        onHand: f4(onHand),
        onOrder: f4(onOrder),
        reserved: f4(reserved),
        dependentDemand: f4(dep),
        suggestedQty: f4(projected.neg()),
        supplierId: supplier?.id ?? null,
        supplierName: supplier?.name ?? null,
      })
    }
  }
  purchases.sort((a, b) => (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0))
  return { warehouseId: warehouse.id, workOrders, purchases }
}

export function createProductionWorkOrders(input: {
  warehouseId: string
  issuedAtUtc: number
  lines: ProductionLineInput[]
}): string[] {
  const db = getDb()
  if (!db.prepare('SELECT 1 FROM warehouses WHERE id = ?').get(input.warehouseId)) {
    throw new ManufacturingError('NOT_FOUND', `warehouse_not_found: ${input.warehouseId}`)
  }
  for (const line of input.lines) {
    const item = db
      .prepare('SELECT id, sku FROM items WHERE id = ? AND deleted_at IS NULL')
      .get(line.itemId) as { id: string; sku: string } | undefined
    if (!item) throw new ManufacturingError('NOT_FOUND', `item_not_found: ${line.itemId}`)
    const bom = db.prepare('SELECT 1 FROM boms WHERE item_id = ? AND is_active = 1').get(item.id)
    if (!bom) throw new ManufacturingError('NO_ACTIVE_BOM', `no_active_bom: ${item.sku}`)
  }
  const run = () =>
    input.lines.map(
      (line) =>
        createWorkOrder({
          itemId: line.itemId,
          warehouseId: input.warehouseId,
          qty: line.qty,
          issuedAtUtc: input.issuedAtUtc,
          ...(line.dueAtUtc !== undefined ? { dueAtUtc: line.dueAtUtc } : {}),
        }).id
    )
  return db.inTransaction ? run() : db.transaction(run)()
}
