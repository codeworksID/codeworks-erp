/**
 * Bills of materials (D4) and the multi-level explosion (D5).
 *
 * The reachability and depth walks are exported so work orders can reuse
 * the same cycle check (D7).
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { toDecimal } from '../fx/rates'
import { defaultWarehouseId } from '../sales/gl'
import { ManufacturingError } from './errors'

// ── Shapes ──────────────────────────────────────────────────────────────

export interface BomLineInput {
  componentItemId: string
  qty: string
  note?: string | null | undefined
}

export interface BomBodyInput {
  outputQty: string
  labourCost: string
  overheadCost: string
  isActive?: boolean | undefined
  note?: string | null | undefined
  lines: BomLineInput[]
}

export interface BomLine {
  id: string
  componentItemId: string
  sku: string
  itemName: string
  uom: string
  qty: string
  note: string | null
  made: boolean
}

export interface Bom {
  id: string
  itemId: string
  sku: string
  itemName: string
  uom: string
  outputQty: string
  labourCost: string
  overheadCost: string
  isActive: boolean
  note: string | null
  createdAt: number
  updatedAt: number
  lines: BomLine[]
}

export interface BomSummary {
  id: string
  itemId: string
  sku: string
  itemName: string
  uom: string
  outputQty: string
  labourCost: string
  overheadCost: string
  isActive: boolean
  lineCount: number
}

export interface ExplosionLine {
  level: number
  itemId: string
  sku: string
  itemName: string
  uom: string
  qty: string
  made: boolean
  onHand: string
  unitCost: string
  cost: string
}

export interface Explosion {
  itemId: string
  sku: string
  itemName: string
  qty: string
  warehouseId: string
  lines: ExplosionLine[]
  materialCost: string
  labourCost: string
  overheadCost: string
  totalCost: string
  unitCost: string
}

// ── Internal rows ───────────────────────────────────────────────────────

interface ItemRow {
  id: string
  sku: string
  name: string
  uom: string
  item_type: string
}

interface BomHeaderRow {
  id: string
  item_id: string
  sku: string
  item_name: string
  uom: string
  output_qty: string
  labour_cost: string
  overhead_cost: string
  is_active: number
  note: string | null
  created_at: number
  updated_at: number
}

interface BomLineRow {
  id: string
  component_item_id: string
  sku: string
  item_name: string
  uom: string
  qty: string
  note: string | null
  made: number
}

interface BomSummaryRow {
  id: string
  item_id: string
  sku: string
  item_name: string
  uom: string
  output_qty: string
  labour_cost: string
  overhead_cost: string
  is_active: number
  line_count: number
}

interface GraphEdge {
  parent: string
  component: string
}

interface ActiveBomRow {
  id: string
  output_qty: string
  labour_cost: string
  overhead_cost: string
}

interface ActiveBomLineRow {
  component_item_id: string
  sku: string
  item_name: string
  uom: string
  qty: string
}

interface CheckedLine {
  componentItemId: string
  qty: Decimal
  note: string | null
}

interface Rollup {
  lines: ExplosionLine[]
  materialCost: Decimal
  labourCost: Decimal
  overheadCost: Decimal
  total: Decimal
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

function liveItem(id: string): ItemRow | undefined {
  return getDb()
    .prepare('SELECT id, sku, name, uom, item_type FROM items WHERE id = ? AND deleted_at IS NULL')
    .get(id) as ItemRow | undefined
}

function readHeader(id: string): BomHeaderRow | undefined {
  return getDb()
    .prepare(
      `SELECT b.id, b.item_id, i.sku, i.name AS item_name, i.uom,
              b.output_qty, b.labour_cost, b.overhead_cost, b.is_active,
              b.note, b.created_at, b.updated_at
       FROM boms b
       JOIN items i ON i.id = b.item_id
       WHERE b.id = ?`
    )
    .get(id) as BomHeaderRow | undefined
}

function readLines(bomId: string): BomLine[] {
  const rows = getDb()
    .prepare(
      `SELECT l.id, l.component_item_id, i.sku, i.name AS item_name, i.uom,
              l.qty, l.note,
              EXISTS(
                SELECT 1 FROM boms b
                WHERE b.item_id = l.component_item_id AND b.is_active = 1
              ) AS made
       FROM bom_lines l
       JOIN items i ON i.id = l.component_item_id
       WHERE l.bom_id = ?
       ORDER BY l.sort_order ASC`
    )
    .all(bomId) as BomLineRow[]
  return rows.map((row) => ({
    id: row.id,
    componentItemId: row.component_item_id,
    sku: row.sku,
    itemName: row.item_name,
    uom: row.uom,
    qty: f4(toDecimal(row.qty)),
    note: row.note,
    made: row.made === 1,
  }))
}

function bomShape(row: BomHeaderRow): Bom {
  return {
    id: row.id,
    itemId: row.item_id,
    sku: row.sku,
    itemName: row.item_name,
    uom: row.uom,
    outputQty: f4(toDecimal(row.output_qty)),
    labourCost: f4(toDecimal(row.labour_cost)),
    overheadCost: f4(toDecimal(row.overhead_cost)),
    isActive: row.is_active === 1,
    note: row.note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lines: readLines(row.id),
  }
}

// ── Reusable walks (work orders use the cycle check, D7) ────────────────

/**
 * True when `targetItemId` is `startItemId` or reachable by following
 * BOM lines downward from `startItemId` through ANY BOM (active or not).
 * `ignoreBomItemId` drops the stored lines of that item (an update
 * replaces its own lines with the request).
 */
export function bomReachable(
  startItemId: string,
  targetItemId: string,
  opts?: { ignoreBomItemId?: string | undefined }
): boolean {
  if (startItemId === targetItemId) return true
  const rows = getDb()
    .prepare(
      `SELECT b.item_id AS parent, l.component_item_id AS component
       FROM bom_lines l
       JOIN boms b ON b.id = l.bom_id
       WHERE (? IS NULL OR b.item_id <> ?)`
    )
    .all(opts?.ignoreBomItemId ?? null, opts?.ignoreBomItemId ?? null) as GraphEdge[]
  const down = new Map<string, string[]>()
  for (const row of rows) {
    const list = down.get(row.parent)
    if (list === undefined) down.set(row.parent, [row.component])
    else list.push(row.component)
  }
  const visited = new Set<string>([startItemId])
  const stack = [startItemId]
  while (stack.length > 0) {
    const current = stack.pop() as string
    for (const next of down.get(current) ?? []) {
      if (next === targetItemId) return true
      if (!visited.has(next)) {
        visited.add(next)
        stack.push(next)
      }
    }
  }
  return false
}

function depthWalk(
  start: string,
  adj: Map<string, string[]>,
  memo: Map<string, number>,
  visiting: Set<string>
): number {
  const cached = memo.get(start)
  if (cached !== undefined) return cached
  const nexts = adj.get(start)
  if (nexts === undefined || nexts.length === 0) {
    memo.set(start, 0)
    return 0
  }
  if (visiting.has(start)) return MAX_BOM_DEPTH + 1
  visiting.add(start)
  let max = 0
  for (const next of nexts) {
    const value = depthWalk(next, adj, memo, visiting)
    if (value > max) max = value
    if (max >= MAX_BOM_DEPTH) break
  }
  visiting.delete(start)
  const result = Math.min(1 + max, MAX_BOM_DEPTH + 1)
  memo.set(start, result)
  return result
}

/**
 * Longest BOM chain below (`down`) and above (`up`) an item, counting
 * every BOM (active or not). `overrideComponents` replaces the item's
 * stored BOM lines for the duration of this call.
 */
export function bomDepth(
  itemId: string,
  overrideComponents?: string[]
): { up: number; down: number } {
  const rows = getDb()
    .prepare(
      `SELECT b.item_id AS parent, l.component_item_id AS component
       FROM bom_lines l
       JOIN boms b ON b.id = l.bom_id`
    )
    .all() as GraphEdge[]
  const down = new Map<string, string[]>()
  const up = new Map<string, string[]>()
  const addEdge = (parent: string, component: string): void => {
    const children = down.get(parent)
    if (children === undefined) down.set(parent, [component])
    else children.push(component)
    const parents = up.get(component)
    if (parents === undefined) up.set(component, [parent])
    else parents.push(parent)
  }
  for (const row of rows) {
    if (overrideComponents !== undefined && row.parent === itemId) continue
    addEdge(row.parent, row.component)
  }
  if (overrideComponents !== undefined) {
    for (const component of overrideComponents) addEdge(itemId, component)
  }
  return {
    up: depthWalk(itemId, up, new Map(), new Set()),
    down: depthWalk(itemId, down, new Map(), new Set()),
  }
}

function checkLines(bomItemId: string, lines: BomLineInput[]): CheckedLine[] {
  const seen = new Set<string>()
  const checked: CheckedLine[] = []
  for (const line of lines) {
    const item = liveItem(line.componentItemId)
    if (!item) {
      throw new ManufacturingError('NOT_FOUND', `item_not_found: ${line.componentItemId}`)
    }
    if (item.item_type === 'service') {
      throw new ManufacturingError('BOM_NOT_STOCK', `bom_not_stock: ${item.sku}`)
    }
    if (seen.has(item.id)) {
      throw new ManufacturingError('BOM_DUPLICATE', `bom_duplicate: ${item.sku}`)
    }
    seen.add(item.id)
    if (bomReachable(item.id, bomItemId, { ignoreBomItemId: bomItemId })) {
      throw new ManufacturingError('BOM_CYCLE', `bom_cycle: ${item.sku}`)
    }
    checked.push({
      componentItemId: item.id,
      qty: round4(toDecimal(line.qty)),
      note: line.note ?? null,
    })
  }
  return checked
}

function assertDepth(bomItemId: string, sku: string, lines: CheckedLine[]): void {
  const depth = bomDepth(
    bomItemId,
    lines.map((line) => line.componentItemId)
  )
  if (depth.up + depth.down > MAX_BOM_DEPTH) {
    throw new ManufacturingError('BOM_TOO_DEEP', `bom_too_deep: ${sku}`)
  }
}

// ── Channels ────────────────────────────────────────────────────────────

export function listBoms(input: {
  itemId?: string | undefined
  includeInactive?: boolean | undefined
}): BomSummary[] {
  const where: string[] = []
  const params: string[] = []
  if (!input.includeInactive) where.push('b.is_active = 1')
  if (input.itemId !== undefined) {
    where.push('b.item_id = ?')
    params.push(input.itemId)
  }
  const filter = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
  const rows = getDb()
    .prepare(
      `SELECT b.id, b.item_id, i.sku, i.name AS item_name, i.uom,
              b.output_qty, b.labour_cost, b.overhead_cost, b.is_active,
              (SELECT COUNT(*) FROM bom_lines l WHERE l.bom_id = b.id) AS line_count
       FROM boms b
       JOIN items i ON i.id = b.item_id
       ${filter}
       ORDER BY i.sku ASC`
    )
    .all(...params) as BomSummaryRow[]
  return rows.map((row) => ({
    id: row.id,
    itemId: row.item_id,
    sku: row.sku,
    itemName: row.item_name,
    uom: row.uom,
    outputQty: f4(toDecimal(row.output_qty)),
    labourCost: f4(toDecimal(row.labour_cost)),
    overheadCost: f4(toDecimal(row.overhead_cost)),
    isActive: row.is_active === 1,
    lineCount: row.line_count,
  }))
}

export function getBom(id: string): Bom {
  const header = readHeader(id)
  if (!header) throw new ManufacturingError('NOT_FOUND', `bom_not_found: ${id}`)
  return bomShape(header)
}

export function createBom(input: { itemId: string } & BomBodyInput): Bom {
  const db = getDb()
  const item = liveItem(input.itemId)
  if (!item) throw new ManufacturingError('NOT_FOUND', `item_not_found: ${input.itemId}`)
  if (item.item_type === 'service') {
    throw new ManufacturingError('BOM_NOT_STOCK', `bom_not_stock: ${item.sku}`)
  }
  const existing = db.prepare('SELECT id FROM boms WHERE item_id = ?').get(item.id)
  if (existing) throw new ManufacturingError('BOM_EXISTS', `bom_exists: ${item.sku}`)
  const lines = checkLines(item.id, input.lines)
  assertDepth(item.id, item.sku, lines)

  const id = nanoid()
  const now = nowUtc()
  const outputQty = round4(toDecimal(input.outputQty))
  const labourCost = round4(toDecimal(input.labourCost))
  const overheadCost = round4(toDecimal(input.overheadCost))
  const isActive = input.isActive ?? true
  const note = input.note ?? null

  db.transaction(() => {
    db.prepare(
      `INSERT INTO boms (id, item_id, output_qty, labour_cost, overhead_cost,
                         is_active, note, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      item.id,
      f4(outputQty),
      f4(labourCost),
      f4(overheadCost),
      isActive ? 1 : 0,
      note,
      getCurrentActorUserId(),
      now,
      now
    )
    const insertLine = db.prepare(
      `INSERT INTO bom_lines (id, bom_id, component_item_id, qty, note, sort_order)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    lines.forEach((line, index) => {
      insertLine.run(nanoid(), id, line.componentItemId, f4(line.qty), line.note, index)
    })
    const bom = getBom(id)
    audit({ entity: 'bom', entityId: id, action: 'create', after: bom })
  })()

  return getBom(id)
}

export function updateBom(input: { id: string } & BomBodyInput): Bom {
  const db = getDb()
  const existing = readHeader(input.id)
  if (!existing) throw new ManufacturingError('NOT_FOUND', `bom_not_found: ${input.id}`)
  const lines = checkLines(existing.item_id, input.lines)
  assertDepth(existing.item_id, existing.sku, lines)
  const before = bomShape(existing)

  const now = nowUtc()
  const outputQty = round4(toDecimal(input.outputQty))
  const labourCost = round4(toDecimal(input.labourCost))
  const overheadCost = round4(toDecimal(input.overheadCost))
  const isActive = input.isActive !== undefined ? input.isActive : existing.is_active === 1
  const note = input.note !== undefined ? input.note : existing.note

  db.transaction(() => {
    db.prepare(
      `UPDATE boms
       SET output_qty = ?, labour_cost = ?, overhead_cost = ?,
           is_active = ?, note = ?, updated_at = ?
       WHERE id = ?`
    ).run(f4(outputQty), f4(labourCost), f4(overheadCost), isActive ? 1 : 0, note, now, existing.id)
    db.prepare('DELETE FROM bom_lines WHERE bom_id = ?').run(existing.id)
    const insertLine = db.prepare(
      `INSERT INTO bom_lines (id, bom_id, component_item_id, qty, note, sort_order)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    lines.forEach((line, index) => {
      insertLine.run(nanoid(), existing.id, line.componentItemId, f4(line.qty), line.note, index)
    })
    const after = getBom(existing.id)
    audit({ entity: 'bom', entityId: existing.id, action: 'update', before, after })
  })()

  return getBom(existing.id)
}

export function deleteBom(input: { id: string }): void {
  const db = getDb()
  const existing = readHeader(input.id)
  if (!existing) throw new ManufacturingError('NOT_FOUND', `bom_not_found: ${input.id}`)
  const used = db.prepare('SELECT 1 FROM work_orders WHERE bom_id = ? LIMIT 1').get(input.id)
  if (used) throw new ManufacturingError('BOM_IN_USE', `bom_in_use: ${input.id}`)
  const before = bomShape(existing)

  db.transaction(() => {
    db.prepare('DELETE FROM bom_lines WHERE bom_id = ?').run(input.id)
    db.prepare('DELETE FROM boms WHERE id = ?').run(input.id)
    audit({ entity: 'bom', entityId: input.id, action: 'delete', before })
  })()
}

function activeBom(itemId: string): ActiveBomRow | undefined {
  return getDb()
    .prepare(
      `SELECT id, output_qty, labour_cost, overhead_cost
       FROM boms
       WHERE item_id = ? AND is_active = 1`
    )
    .get(itemId) as ActiveBomRow | undefined
}

function activeBomLines(bomId: string): ActiveBomLineRow[] {
  return getDb()
    .prepare(
      `SELECT l.component_item_id, i.sku, i.name AS item_name, i.uom, l.qty
       FROM bom_lines l
       JOIN items i ON i.id = l.component_item_id
       WHERE l.bom_id = ?
       ORDER BY l.sort_order ASC`
    )
    .all(bomId) as ActiveBomLineRow[]
}

function stockState(itemId: string, warehouseId: string): { onHand: Decimal; avg: Decimal } {
  const row = getDb()
    .prepare('SELECT qty, avg_cost FROM stock_levels WHERE item_id = ? AND warehouse_id = ?')
    .get(itemId, warehouseId) as { qty: string; avg_cost: string } | undefined
  if (!row) return { onHand: new Decimal(0), avg: new Decimal(0) }
  return { onHand: toDecimal(row.qty), avg: toDecimal(row.avg_cost) }
}

function rollup(itemId: string, qty: Decimal, level: number, warehouseId: string): Rollup {
  if (level > MAX_BOM_DEPTH) {
    throw new ManufacturingError('BOM_TOO_DEEP', `bom_too_deep: ${itemId}`)
  }
  const bom = activeBom(itemId)
  if (!bom) throw new ManufacturingError('NO_ACTIVE_BOM', `no_active_bom: ${itemId}`)
  const outputQty = toDecimal(bom.output_qty)
  const lines: ExplosionLine[] = []
  let materialCost = new Decimal(0)

  for (const line of activeBomLines(bom.id)) {
    const req = round4(toDecimal(line.qty).mul(qty).div(outputQty))
    const stock = stockState(line.component_item_id, warehouseId)
    if (activeBom(line.component_item_id) !== undefined) {
      const child = rollup(line.component_item_id, req, level + 1, warehouseId)
      const unitCost = req.isZero() ? new Decimal(0) : round4(child.total.div(req))
      lines.push({
        level: level + 1,
        itemId: line.component_item_id,
        sku: line.sku,
        itemName: line.item_name,
        uom: line.uom,
        qty: f4(req),
        made: true,
        onHand: f4(stock.onHand),
        unitCost: f4(unitCost),
        cost: f4(child.total),
      })
      lines.push(...child.lines)
      materialCost = materialCost.add(child.total)
    } else {
      const cost = round4(req.mul(stock.avg))
      lines.push({
        level: level + 1,
        itemId: line.component_item_id,
        sku: line.sku,
        itemName: line.item_name,
        uom: line.uom,
        qty: f4(req),
        made: false,
        onHand: f4(stock.onHand),
        unitCost: f4(stock.avg),
        cost: f4(cost),
      })
      materialCost = materialCost.add(cost)
    }
  }

  const labourCost = round4(qty.mul(toDecimal(bom.labour_cost)))
  const overheadCost = round4(qty.mul(toDecimal(bom.overhead_cost)))
  return {
    lines,
    materialCost,
    labourCost,
    overheadCost,
    total: materialCost.add(labourCost).add(overheadCost),
  }
}

export function explodeBom(input: {
  itemId: string
  qty: string
  warehouseId?: string | undefined
}): Explosion {
  const db = getDb()
  const item = liveItem(input.itemId)
  if (!item) throw new ManufacturingError('NOT_FOUND', `item_not_found: ${input.itemId}`)

  let warehouseId: string
  if (input.warehouseId !== undefined) {
    const warehouse = db.prepare('SELECT id FROM warehouses WHERE id = ?').get(input.warehouseId)
    if (!warehouse) {
      throw new ManufacturingError('NOT_FOUND', `warehouse_not_found: ${input.warehouseId}`)
    }
    warehouseId = input.warehouseId
  } else {
    warehouseId = defaultWarehouseId()
  }

  if (!activeBom(item.id)) {
    throw new ManufacturingError('NO_ACTIVE_BOM', `no_active_bom: ${item.sku}`)
  }
  const qty = toDecimal(input.qty)
  const rolled = rollup(item.id, qty, 0, warehouseId)
  const unitCost = qty.isZero() ? new Decimal(0) : round4(rolled.total.div(qty))
  return {
    itemId: item.id,
    sku: item.sku,
    itemName: item.name,
    qty: f4(qty),
    warehouseId,
    lines: rolled.lines,
    materialCost: f4(rolled.materialCost),
    labourCost: f4(rolled.labourCost),
    overheadCost: f4(rolled.overheadCost),
    totalCost: f4(rolled.total),
    unitCost: f4(unitCost),
  }
}
