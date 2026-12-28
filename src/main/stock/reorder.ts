/**
 * Reorder rules, suggestions and one-click draft purchase orders (D11).
 */
import Decimal from 'decimal.js'
import { money } from '../accounting/tax'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { toDecimal } from '../fx/rates'
import { createPurchaseOrder, type PurchaseOrderLineInput } from '../purchasing/service'
import { baseCurrency, effectiveRegion } from '../region/service'
import { defaultTaxCodeId } from '../taxes/service'

export type ReorderCode = 'NOT_FOUND' | 'REORDER_NOT_STOCK'

/** A refused reorder call: the exact plan code and message. */
export class ReorderError extends Error {
  constructor(
    readonly code: ReorderCode,
    message: string
  ) {
    super(message)
    this.name = 'ReorderError'
  }
}

export interface ReorderRule {
  itemId: string
  sku: string
  itemName: string
  warehouseId: string
  warehouseCode: string
  warehouseName: string
  reorderLevel: string
  reorderQty: string
}

export interface ReorderSuggestion {
  itemId: string
  sku: string
  itemName: string
  uom: string
  warehouseId: string
  warehouseCode: string
  warehouseName: string
  onHand: string
  onOrder: string
  reorderLevel: string
  reorderQty: string
  suggestedQty: string
  supplierId: string | null
  supplierName: string | null
}

export interface ReorderLineInput {
  itemId: string
  warehouseId: string
  qty: string
  supplierId: string
}

interface RuleRow {
  item_id: string
  sku: string
  item_name: string
  warehouse_id: string
  warehouse_code: string
  warehouse_name: string
  reorder_level: string
  reorder_qty: string
}

interface SuggestionRuleRow extends RuleRow {
  uom: string
  is_default: number
}

interface ItemRow {
  id: string
  sku: string
  name: string
  item_type: string
}

interface WarehouseRow {
  id: string
  code: string
  name: string
}

interface SupplierRow {
  id: string
  default_currency: string
}

interface ValidatedLine {
  itemId: string
  itemName: string
  defaultCost: string
  qty: string
}

interface PurchaseGroup {
  supplierId: string
  warehouseId: string
  defaultCurrency: string
  lines: ValidatedLine[]
}

function nowUtc(): number {
  return Math.floor(Date.now() / 1000)
}

function listRuleShape(row: RuleRow): ReorderRule {
  return {
    itemId: row.item_id,
    sku: row.sku,
    itemName: row.item_name,
    warehouseId: row.warehouse_id,
    warehouseCode: row.warehouse_code,
    warehouseName: row.warehouse_name,
    reorderLevel: money(toDecimal(row.reorder_level)),
    reorderQty: money(toDecimal(row.reorder_qty)),
  }
}

export function listRules(input: {
  itemId?: string | undefined
  warehouseId?: string | undefined
}): ReorderRule[] {
  const db = getDb()
  const where: string[] = []
  const params: string[] = []
  if (input.itemId !== undefined) {
    where.push('r.item_id = ?')
    params.push(input.itemId)
  }
  if (input.warehouseId !== undefined) {
    where.push('r.warehouse_id = ?')
    params.push(input.warehouseId)
  }
  const filter = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
  const rows = db
    .prepare(
      `SELECT r.item_id, i.sku, i.name AS item_name, r.warehouse_id,
              w.code AS warehouse_code, w.name AS warehouse_name,
              r.reorder_level, r.reorder_qty
       FROM reorder_rules r
       JOIN items i ON i.id = r.item_id
       JOIN warehouses w ON w.id = r.warehouse_id
       ${filter}
       ORDER BY i.sku ASC, w.code ASC`
    )
    .all(...params) as RuleRow[]
  return rows.map(listRuleShape)
}

export function saveRule(input: {
  itemId: string
  warehouseId: string
  reorderLevel: string
  reorderQty: string
}): ReorderRule {
  const db = getDb()
  const item = db
    .prepare('SELECT id, sku, name, item_type FROM items WHERE id = ? AND deleted_at IS NULL')
    .get(input.itemId) as ItemRow | undefined
  if (!item) throw new ReorderError('NOT_FOUND', `item_not_found: ${input.itemId}`)
  if (item.item_type === 'service') {
    throw new ReorderError('REORDER_NOT_STOCK', `reorder_not_stock: ${item.sku}`)
  }
  const warehouse = db
    .prepare('SELECT id, code, name FROM warehouses WHERE id = ?')
    .get(input.warehouseId) as WarehouseRow | undefined
  if (!warehouse) {
    throw new ReorderError('NOT_FOUND', `warehouse_not_found: ${input.warehouseId}`)
  }
  const reorderLevel = money(toDecimal(input.reorderLevel))
  const reorderQty = money(toDecimal(input.reorderQty))
  const now = nowUtc()
  const after: ReorderRule = {
    itemId: item.id,
    sku: item.sku,
    itemName: item.name,
    warehouseId: warehouse.id,
    warehouseCode: warehouse.code,
    warehouseName: warehouse.name,
    reorderLevel,
    reorderQty,
  }
  db.transaction(() => {
    const existing = db
      .prepare(
        'SELECT reorder_level, reorder_qty FROM reorder_rules WHERE item_id = ? AND warehouse_id = ?'
      )
      .get(input.itemId, input.warehouseId) as
      | { reorder_level: string; reorder_qty: string }
      | undefined
    const before = existing
      ? {
          ...after,
          reorderLevel: money(toDecimal(existing.reorder_level)),
          reorderQty: money(toDecimal(existing.reorder_qty)),
        }
      : undefined
    db.prepare(
      `INSERT INTO reorder_rules (item_id, warehouse_id, reorder_level, reorder_qty, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(item_id, warehouse_id) DO UPDATE SET
         reorder_level = excluded.reorder_level,
         reorder_qty = excluded.reorder_qty,
         updated_at = excluded.updated_at`
    ).run(item.id, warehouse.id, reorderLevel, reorderQty, now)
    audit({
      entity: 'reorder_rule',
      entityId: item.id,
      action: 'save',
      ...(before ? { before } : {}),
      after,
    })
  })()
  return after
}

export function deleteRule(input: { itemId: string; warehouseId: string }): void {
  const db = getDb()
  const row = db
    .prepare(
      `SELECT r.item_id, i.sku, i.name AS item_name, r.warehouse_id,
              w.code AS warehouse_code, w.name AS warehouse_name,
              r.reorder_level, r.reorder_qty
       FROM reorder_rules r
       JOIN items i ON i.id = r.item_id
       JOIN warehouses w ON w.id = r.warehouse_id
       WHERE r.item_id = ? AND r.warehouse_id = ?`
    )
    .get(input.itemId, input.warehouseId) as RuleRow | undefined
  if (!row) {
    throw new ReorderError('NOT_FOUND', `reorder_rule_not_found: ${input.itemId}`)
  }
  const before = listRuleShape(row)
  db.transaction(() => {
    db.prepare('DELETE FROM reorder_rules WHERE item_id = ? AND warehouse_id = ?').run(
      input.itemId,
      input.warehouseId
    )
    audit({
      entity: 'reorder_rule',
      entityId: input.itemId,
      action: 'delete',
      before,
    })
  })()
}

function onHandQty(db: ReturnType<typeof getDb>, itemId: string, warehouseId: string): Decimal {
  const row = db
    .prepare('SELECT qty FROM stock_levels WHERE item_id = ? AND warehouse_id = ?')
    .get(itemId, warehouseId) as { qty: string } | undefined
  return row ? toDecimal(row.qty) : new Decimal(0)
}

function receiptedQty(db: ReturnType<typeof getDb>, purchaseOrderLineId: string): Decimal {
  const rows = db
    .prepare(
      `SELECT grl.qty
       FROM goods_receipt_lines grl
       JOIN goods_receipts gr ON gr.id = grl.goods_receipt_id
       WHERE grl.purchase_order_line_id = ?
         AND gr.status IN ('received', 'billed')`
    )
    .all(purchaseOrderLineId) as Array<{ qty: string }>
  return rows.reduce((sum, row) => sum.add(toDecimal(row.qty)), new Decimal(0))
}

export function onOrderQty(
  db: ReturnType<typeof getDb>,
  itemId: string,
  warehouseId: string,
  isDefault: boolean
): Decimal {
  const lines = db
    .prepare(
      `SELECT pol.id AS line_id, pol.qty AS qty
       FROM purchase_order_lines pol
       JOIN purchase_orders po ON po.id = pol.purchase_order_id
       LEFT JOIN reorder_po_links link ON link.purchase_order_id = po.id
       WHERE pol.item_id = ?
         AND po.deleted_at IS NULL
         AND po.status IN ('draft', 'sent', 'confirmed')
         AND (link.warehouse_id = ? OR (link.purchase_order_id IS NULL AND ? = 1))`
    )
    .all(itemId, warehouseId, isDefault ? 1 : 0) as Array<{ line_id: string; qty: string }>
  let total = new Decimal(0)
  for (const line of lines) {
    const remaining = toDecimal(line.qty).minus(receiptedQty(db, line.line_id))
    if (remaining.gt(0)) total = total.add(remaining)
  }
  return total
}

export function resolveSupplier(
  db: ReturnType<typeof getDb>,
  itemId: string
): { id: string; name: string } | null {
  const settings = db
    .prepare('SELECT preferred_supplier_id FROM item_stock_settings WHERE item_id = ?')
    .get(itemId) as { preferred_supplier_id: string | null } | undefined
  if (settings?.preferred_supplier_id) {
    const supplier = db
      .prepare('SELECT id, name FROM suppliers WHERE id = ? AND deleted_at IS NULL')
      .get(settings.preferred_supplier_id) as { id: string; name: string } | undefined
    if (supplier) return supplier
  }
  const latest = db
    .prepare(
      `SELECT po.supplier_id AS supplier_id, s.name AS supplier_name,
              s.deleted_at AS supplier_deleted_at
       FROM purchase_order_lines pol
       JOIN purchase_orders po ON po.id = pol.purchase_order_id
       LEFT JOIN suppliers s ON s.id = po.supplier_id
       WHERE pol.item_id = ?
         AND po.deleted_at IS NULL
         AND po.status != 'cancelled'
       ORDER BY po.issued_at_utc DESC, po.rowid DESC
       LIMIT 1`
    )
    .get(itemId) as
    | { supplier_id: string; supplier_name: string | null; supplier_deleted_at: number | null }
    | undefined
  if (latest && latest.supplier_deleted_at === null && latest.supplier_name !== null) {
    return { id: latest.supplier_id, name: latest.supplier_name }
  }
  return null
}

export function suggestions(input: { warehouseId?: string | undefined }): ReorderSuggestion[] {
  const db = getDb()
  const baseSelect = `SELECT r.item_id, i.sku, i.name AS item_name, i.uom,
                             r.warehouse_id, w.code AS warehouse_code,
                             w.name AS warehouse_name, r.reorder_level,
                             r.reorder_qty, w.is_default
                      FROM reorder_rules r
                      JOIN items i ON i.id = r.item_id
                      JOIN warehouses w ON w.id = r.warehouse_id`
  const baseFilter = `i.is_active = 1 AND i.deleted_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM boms b WHERE b.item_id = r.item_id AND b.is_active = 1)`
  const rows = (
    input.warehouseId !== undefined
      ? db
          .prepare(
            `${baseSelect} WHERE ${baseFilter} AND r.warehouse_id = ? ORDER BY i.sku ASC, w.code ASC`
          )
          .all(input.warehouseId)
      : db.prepare(`${baseSelect} WHERE ${baseFilter} ORDER BY i.sku ASC, w.code ASC`).all()
  ) as SuggestionRuleRow[]
  const out: ReorderSuggestion[] = []
  for (const row of rows) {
    const onHand = onHandQty(db, row.item_id, row.warehouse_id)
    const onOrder = onOrderQty(db, row.item_id, row.warehouse_id, row.is_default === 1)
    const level = toDecimal(row.reorder_level)
    const total = onHand.add(onOrder)
    if (total.gt(level)) continue
    const reorderQty = toDecimal(row.reorder_qty)
    const deficit = level.minus(total)
    const suggested = reorderQty.gte(deficit) ? reorderQty : deficit
    const supplier = resolveSupplier(db, row.item_id)
    out.push({
      itemId: row.item_id,
      sku: row.sku,
      itemName: row.item_name,
      uom: row.uom,
      warehouseId: row.warehouse_id,
      warehouseCode: row.warehouse_code,
      warehouseName: row.warehouse_name,
      onHand: money(onHand),
      onOrder: money(onOrder),
      reorderLevel: money(level),
      reorderQty: money(reorderQty),
      suggestedQty: money(suggested),
      supplierId: supplier?.id ?? null,
      supplierName: supplier?.name ?? null,
    })
  }
  return out
}

function latestUnitPrice(
  db: ReturnType<typeof getDb>,
  itemId: string,
  supplierId: string,
  currency: string
): string | null {
  const row = db
    .prepare(
      `SELECT pol.unit_price AS unit_price
       FROM purchase_order_lines pol
       JOIN purchase_orders po ON po.id = pol.purchase_order_id
       WHERE pol.item_id = ?
         AND po.supplier_id = ?
         AND po.currency_code = ?
         AND po.deleted_at IS NULL
         AND po.status != 'cancelled'
       ORDER BY po.issued_at_utc DESC, po.rowid DESC, pol.sort_order DESC
       LIMIT 1`
    )
    .get(itemId, supplierId, currency) as { unit_price: string } | undefined
  return row ? row.unit_price : null
}

export function createPurchaseOrders(input: { lines: ReorderLineInput[] }): string[] {
  const db = getDb()
  const suppliers = new Map<string, SupplierRow>()
  const items = new Map<string, { id: string; name: string; defaultCost: string }>()
  const warehouses = new Set<string>()
  const groups: PurchaseGroup[] = []
  const groupByKey = new Map<string, PurchaseGroup>()

  for (const line of input.lines) {
    let supplier = suppliers.get(line.supplierId)
    if (!supplier) {
      const row = db
        .prepare('SELECT id, default_currency FROM suppliers WHERE id = ? AND deleted_at IS NULL')
        .get(line.supplierId) as SupplierRow | undefined
      if (!row) throw new ReorderError('NOT_FOUND', `supplier_not_found: ${line.supplierId}`)
      supplier = row
      suppliers.set(line.supplierId, supplier)
    }
    let item = items.get(line.itemId)
    if (!item) {
      const row = db
        .prepare(
          'SELECT id, name, default_cost FROM items WHERE id = ? AND is_active = 1 AND deleted_at IS NULL'
        )
        .get(line.itemId) as { id: string; name: string; default_cost: string } | undefined
      if (!row) throw new ReorderError('NOT_FOUND', `item_not_found: ${line.itemId}`)
      item = { id: row.id, name: row.name, defaultCost: row.default_cost }
      items.set(line.itemId, item)
    }
    if (!warehouses.has(line.warehouseId)) {
      const row = db.prepare('SELECT id FROM warehouses WHERE id = ?').get(line.warehouseId)
      if (!row) {
        throw new ReorderError('NOT_FOUND', `warehouse_not_found: ${line.warehouseId}`)
      }
      warehouses.add(line.warehouseId)
    }
    const key = `${line.supplierId}\u0000${line.warehouseId}`
    let group = groupByKey.get(key)
    if (!group) {
      group = {
        supplierId: supplier.id,
        warehouseId: line.warehouseId,
        defaultCurrency: supplier.default_currency,
        lines: [],
      }
      groupByKey.set(key, group)
      groups.push(group)
    }
    group.lines.push({
      itemId: item.id,
      itemName: item.name,
      defaultCost: item.defaultCost,
      qty: line.qty,
    })
  }

  const purchaseOrderIds: string[] = []
  const defaultCodeId = defaultTaxCodeId(db, 'purchase')
  const indonesian = effectiveRegion(db).country === 'ID'
  const base = baseCurrency(db)
  const now = nowUtc()
  db.transaction(() => {
    for (const group of groups) {
      const currency = group.defaultCurrency || base
      const isBase = currency === base
      const taxRate = defaultCodeId ? '0' : indonesian && isBase ? '11' : '0'
      const poLines: PurchaseOrderLineInput[] = group.lines.map((line) => {
        const lastPrice = latestUnitPrice(db, line.itemId, group.supplierId, currency)
        const unitPrice = lastPrice ?? (isBase ? line.defaultCost : '0')
        return {
          itemId: line.itemId,
          description: line.itemName,
          qty: line.qty,
          unitPrice,
          taxRate,
          ...(defaultCodeId ? { taxCodeId: defaultCodeId } : {}),
        }
      })
      const po = createPurchaseOrder({
        supplierId: group.supplierId,
        currencyCode: currency,
        issuedAtUtc: now,
        lines: poLines,
        createdByUserId: getCurrentActorUserId(),
      })
      db.prepare(
        'INSERT INTO reorder_po_links (purchase_order_id, warehouse_id) VALUES (?, ?)'
      ).run(po.id, group.warehouseId)
      purchaseOrderIds.push(po.id)
    }
  })()
  return purchaseOrderIds
}
