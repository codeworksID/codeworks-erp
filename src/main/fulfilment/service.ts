/**
 * Delivery & receiving: surat jalan (delivery orders) and penerimaan
 * barang (goods receipts).
 *
 * Surat jalan: goods leave on shipping, before the invoice.
 *   draft → shipped:  stock issued at moving-average cost,
 *                     Dr 1310 Persediaan Terkirim Belum Ditagih / Cr 1300
 *   shipped → invoiced: "Buat faktur" makes a draft invoice of exactly the
 *                     shipped goods; posting it moves the cost 1310 → HPP
 *                     (see sales/service.ts postInvoice). Voiding / deleting
 *                     that invoice returns the surat jalan to shipped.
 *   shipped → void:   stock back at the original cost, entry reversed.
 * One sales order can ship in several surat jalan (partial delivery); an
 * order with shipped surat jalan is invoiced through them.
 *
 * Goods receipt (always against a PO): goods arrive before the bill.
 *   draft → received: stock in at the PO price (in rupiah at the receipt
 *                     date's rate), Dr 1300 / Cr 2150 Barang Diterima
 *                     Belum Ditagih
 *   received → billed: "Buat tagihan" makes a draft bill of exactly the
 *                     received goods; posting it clears 2150, a price
 *                     difference goes to 5300 (see purchasing/service.ts).
 *   received → void:  stock out at the receipt cost, entry reversed.
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import {
  assertPeriodOpen,
  requireSystemAccount,
  reverseSystemEntries,
  SYSTEM_ACCOUNT_CODES,
} from '../accounting/service'
import { money } from '../accounting/tax'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { resolveLockedRate, toBase, toDecimal } from '../fx/rates'
import { isServiceItem, issueStock, receiveStock } from '../inventory/service'
import { requireActiveCustomer, requireActiveSupplier } from '../masters/service'
import { priceFor } from '../pricing/service'
import { createVendorBill } from '../purchasing/service'
import { baseCurrency } from '../region/service'
import { defaultWarehouseId, postBaseJournal } from '../sales/gl'
import { createInvoice } from '../sales/service'
import { allocateSequence } from '../sequences/service'
import { clearDocumentLots, documentLineLots } from '../stock/document-lots'
import { resolveInboundLots, resolveOutboundLots, reverseMovementLots } from '../stock/lots'

function nowUtc(): number {
  return Math.floor(Date.now() / 1000)
}

const ZERO = new Decimal(0)

function requireWarehouse(id: string | null | undefined): string {
  if (!id) return defaultWarehouseId()
  const row = getDb().prepare('SELECT id FROM warehouses WHERE id = ?').get(id)
  if (!row) throw new Error(`warehouse_not_found: ${id}`)
  return id
}

function requireStockItem(itemId: string): void {
  const row = getDb()
    .prepare('SELECT 1 FROM items WHERE id = ? AND deleted_at IS NULL AND is_active = 1')
    .get(itemId)
  if (!row) throw new Error(`item_not_found: ${itemId}`)
  if (isServiceItem(itemId)) throw new Error(`service_item_not_shippable: ${itemId}`)
}

function positiveQty(qty: string): Decimal {
  const q = toDecimal(qty)
  if (!q.isFinite() || q.lte(0)) throw new Error(`invalid_qty: ${qty}`)
  return q
}

// ── Shapes ────────────────────────────────────────────────────────────────

export type DeliveryStatus = 'draft' | 'shipped' | 'invoiced' | 'void'
export type ReceiptStatus = 'draft' | 'received' | 'billed' | 'void'

export interface FulfilmentLine {
  id: string
  itemId: string
  sku: string
  name: string
  uom: string
  qty: string
  unitCost: string
  orderLineId: string | null
}

export interface DeliveryOrder {
  id: string
  documentNumber: string | null
  customerId: string
  customerName: string
  customerAddress: string | null
  salesOrderId: string | null
  salesOrderNumber: string | null
  warehouseId: string
  warehouseName: string | null
  status: DeliveryStatus
  issuedAtUtc: number
  shipTo: string | null
  driver: string | null
  vehicle: string | null
  note: string | null
  invoiceId: string | null
  invoiceNumber: string | null
  totalQty: string
  lines: FulfilmentLine[]
}

export interface GoodsReceipt {
  id: string
  documentNumber: string | null
  supplierId: string
  supplierName: string
  purchaseOrderId: string
  purchaseOrderNumber: string | null
  warehouseId: string
  warehouseName: string | null
  status: ReceiptStatus
  issuedAtUtc: number
  supplierRef: string | null
  note: string | null
  billId: string | null
  billNumber: string | null
  totalQty: string
  value: string
  lines: FulfilmentLine[]
}

/** An order line with what is already shipped / received and what is left. */
export interface OpenOrderLine {
  orderLineId: string
  itemId: string
  sku: string
  name: string
  uom: string
  ordered: string
  done: string
  remaining: string
}

// ── Surat jalan ───────────────────────────────────────────────────────────

const DO_SELECT = `SELECT d.*, c.name AS customer_name, c.address AS customer_address,
  so.document_number AS so_number, w.name AS warehouse_name, inv.document_number AS invoice_number
  FROM delivery_orders d
  JOIN customers c ON c.id = d.customer_id
  LEFT JOIN sales_orders so ON so.id = d.sales_order_id
  LEFT JOIN warehouses w ON w.id = d.warehouse_id
  LEFT JOIN sales_invoices inv ON inv.id = d.invoice_id`

interface DoRow {
  id: string
  document_number: string | null
  customer_id: string
  customer_name: string
  customer_address: string | null
  sales_order_id: string | null
  so_number: string | null
  warehouse_id: string
  warehouse_name: string | null
  status: DeliveryStatus
  issued_at_utc: number
  ship_to: string | null
  driver: string | null
  vehicle: string | null
  note: string | null
  invoice_id: string | null
  invoice_number: string | null
}

function linesOf(table: 'delivery_order_lines' | 'goods_receipt_lines', docId: string) {
  const fk = table === 'delivery_order_lines' ? 'delivery_order_id' : 'goods_receipt_id'
  const orderFk =
    table === 'delivery_order_lines' ? 'sales_order_line_id' : 'purchase_order_line_id'
  const rows = getDb()
    .prepare(
      `SELECT l.id, l.item_id, i.sku, i.name, i.uom, l.qty, l.unit_cost, l.${orderFk} AS order_line_id
       FROM ${table} l JOIN items i ON i.id = l.item_id
       WHERE l.${fk} = ? ORDER BY l.sort_order ASC`
    )
    .all(docId) as Array<{
    id: string
    item_id: string
    sku: string
    name: string
    uom: string
    qty: string
    unit_cost: string
    order_line_id: string | null
  }>
  return rows.map(
    (r): FulfilmentLine => ({
      id: r.id,
      itemId: r.item_id,
      sku: r.sku,
      name: r.name,
      uom: r.uom,
      qty: r.qty,
      unitCost: r.unit_cost,
      orderLineId: r.order_line_id,
    })
  )
}

function toDelivery(r: DoRow): DeliveryOrder {
  const lines = linesOf('delivery_order_lines', r.id)
  return {
    id: r.id,
    documentNumber: r.document_number,
    customerId: r.customer_id,
    customerName: r.customer_name,
    customerAddress: r.customer_address,
    salesOrderId: r.sales_order_id,
    salesOrderNumber: r.so_number,
    warehouseId: r.warehouse_id,
    warehouseName: r.warehouse_name,
    status: r.status,
    issuedAtUtc: r.issued_at_utc,
    shipTo: r.ship_to,
    driver: r.driver,
    vehicle: r.vehicle,
    note: r.note,
    invoiceId: r.invoice_id,
    invoiceNumber: r.invoice_number,
    totalQty: money(lines.reduce((s, l) => s.plus(toDecimal(l.qty)), ZERO)),
    lines,
  }
}

export function getDelivery(id: string): DeliveryOrder {
  const row = getDb().prepare(`${DO_SELECT} WHERE d.id = ? AND d.deleted_at IS NULL`).get(id) as
    | DoRow
    | undefined
  if (!row) throw new Error(`delivery_order_not_found: ${id}`)
  return toDelivery(row)
}

export function listDeliveries(
  input: { status?: DeliveryStatus | undefined; salesOrderId?: string | undefined } = {}
): DeliveryOrder[] {
  const where = ['d.deleted_at IS NULL']
  const params: unknown[] = []
  if (input.status) {
    where.push('d.status = ?')
    params.push(input.status)
  }
  if (input.salesOrderId) {
    where.push('d.sales_order_id = ?')
    params.push(input.salesOrderId)
  }
  const rows = getDb()
    .prepare(
      `${DO_SELECT} WHERE ${where.join(' AND ')} ORDER BY d.issued_at_utc DESC, d.created_at DESC`
    )
    .all(...params) as DoRow[]
  return rows.map(toDelivery)
}

/** Stock lines of a confirmed sales order with what is left to ship. */
export function deliverableLines(salesOrderId: string): OpenOrderLine[] {
  const rows = getDb()
    .prepare(
      `SELECT l.id, l.item_id, i.sku, i.name, i.uom, l.qty,
         coalesce((SELECT SUM(CAST(dl.qty AS REAL)) FROM delivery_order_lines dl
                   JOIN delivery_orders d ON d.id = dl.delivery_order_id
                   WHERE dl.sales_order_line_id = l.id AND d.deleted_at IS NULL
                     AND d.status <> 'void'), 0) AS done
       FROM sales_order_lines l JOIN items i ON i.id = l.item_id
       WHERE l.sales_order_id = ? AND i.item_type <> 'service'
       ORDER BY l.sort_order ASC`
    )
    .all(salesOrderId) as Array<{
    id: string
    item_id: string
    sku: string
    name: string
    uom: string
    qty: string
    done: number
  }>
  return rows.map((r) => {
    const done = new Decimal(r.done)
    return {
      orderLineId: r.id,
      itemId: r.item_id,
      sku: r.sku,
      name: r.name,
      uom: r.uom,
      ordered: r.qty,
      done: money(done),
      remaining: money(Decimal.max(toDecimal(r.qty).minus(done), 0)),
    }
  })
}

export interface DeliveryLineInput {
  itemId: string
  qty: string
  orderLineId?: string | null | undefined
}

export function createDelivery(input: {
  customerId: string
  salesOrderId?: string | null | undefined
  warehouseId?: string | null | undefined
  issuedAtUtc: number
  shipTo?: string | null | undefined
  driver?: string | null | undefined
  vehicle?: string | null | undefined
  note?: string | null | undefined
  lines: readonly DeliveryLineInput[]
}): DeliveryOrder {
  const db = getDb()
  const id = nanoid()
  const now = nowUtc()
  const actor = getCurrentActorUserId()
  if (input.lines.length === 0) throw new Error('delivery_has_no_lines')
  db.transaction(() => {
    requireActiveCustomer(input.customerId)
    const warehouseId = requireWarehouse(input.warehouseId)
    if (input.salesOrderId) {
      const so = db
        .prepare('SELECT customer_id, status FROM sales_orders WHERE id = ? AND deleted_at IS NULL')
        .get(input.salesOrderId) as { customer_id: string; status: string } | undefined
      if (!so) throw new Error(`sales_order_not_found: ${input.salesOrderId}`)
      if (so.customer_id !== input.customerId) throw new Error('sales_order_customer_mismatch')
      if (so.status !== 'confirmed') throw new Error(`sales_order_not_confirmed: ${so.status}`)
    }
    checkAgainstOrder(input.salesOrderId ?? null, input.lines)
    db.prepare(
      `INSERT INTO delivery_orders
         (id, document_number, customer_id, sales_order_id, warehouse_id, status, issued_at_utc,
          ship_to, driver, vehicle, note, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      allocateSequence('delivery_order', new Date(input.issuedAtUtc * 1000)),
      input.customerId,
      input.salesOrderId ?? null,
      warehouseId,
      input.issuedAtUtc,
      input.shipTo ?? null,
      input.driver ?? null,
      input.vehicle ?? null,
      input.note ?? null,
      actor,
      now,
      now
    )
    const ins = db.prepare(
      `INSERT INTO delivery_order_lines (id, delivery_order_id, item_id, sales_order_line_id, qty, sort_order)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    input.lines.forEach((l, i) => {
      requireStockItem(l.itemId)
      ins.run(nanoid(), id, l.itemId, l.orderLineId ?? null, money(positiveQty(l.qty)), i)
    })
  })()
  const doc = getDelivery(id)
  audit({
    actorUserId: actor,
    entity: 'delivery_order',
    entityId: id,
    action: 'create',
    after: doc,
  })
  return doc
}

/** Lines of an order-linked document may not ship more than is left. */
function checkAgainstOrder(salesOrderId: string | null, lines: readonly DeliveryLineInput[]): void {
  if (!salesOrderId) {
    for (const l of lines) {
      if (l.orderLineId) throw new Error('order_line_without_order')
    }
    return
  }
  const open = new Map(deliverableLines(salesOrderId).map((o) => [o.orderLineId, o]))
  const asked = new Map<string, Decimal>()
  for (const l of lines) {
    if (!l.orderLineId) throw new Error('order_line_required: every line must come from the order')
    const o = open.get(l.orderLineId)
    if (!o || o.itemId !== l.itemId) throw new Error(`order_line_not_found: ${l.orderLineId}`)
    asked.set(l.orderLineId, (asked.get(l.orderLineId) ?? ZERO).plus(toDecimal(l.qty)))
  }
  for (const [lineId, qty] of asked) {
    const o = open.get(lineId) as OpenOrderLine
    if (qty.gt(toDecimal(o.remaining))) {
      throw new Error(`qty_exceeds_order: ${o.sku} ${money(qty)} > ${o.remaining}`)
    }
  }
}

function requireDelivery(id: string): DoRow {
  const row = getDb().prepare(`${DO_SELECT} WHERE d.id = ? AND d.deleted_at IS NULL`).get(id) as
    | DoRow
    | undefined
  if (!row) throw new Error(`delivery_order_not_found: ${id}`)
  return row
}

export function deleteDelivery(id: string): void {
  const before = requireDelivery(id)
  if (before.status !== 'draft') throw new Error(`not_draft: surat jalan is ${before.status}`)
  getDb()
    .prepare('UPDATE delivery_orders SET deleted_at = ?, updated_at = ? WHERE id = ?')
    .run(nowUtc(), nowUtc(), id)
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'delivery_order',
    entityId: id,
    action: 'delete',
    before: toDelivery(before),
  })
}

/** Ship: issue the stock and book it as delivered, not yet invoiced. */
export function shipDelivery(id: string): DeliveryOrder {
  const db = getDb()
  const before = requireDelivery(id)
  if (before.status !== 'draft') throw new Error(`not_draft: surat jalan is ${before.status}`)
  const actor = getCurrentActorUserId()
  const ts = before.issued_at_utc
  const lines = linesOf('delivery_order_lines', id)
  const lotAllocations = new Map<string, NonNullable<ReturnType<typeof resolveOutboundLots>>>()
  for (const line of lines) {
    const allocation = resolveOutboundLots({
      itemId: line.itemId,
      warehouseId: before.warehouse_id,
      qty: line.qty,
      lots: documentLineLots(db, 'delivery_order', id, line.id),
    })
    if (allocation !== null) lotAllocations.set(line.id, allocation)
  }
  db.transaction(() => {
    assertPeriodOpen(ts)
    // Re-check the order: another surat jalan may have shipped meanwhile.
    if (before.sales_order_id) {
      const others = lines.map((l) => ({
        itemId: l.itemId,
        qty: l.qty,
        orderLineId: l.orderLineId,
      }))
      db.prepare("UPDATE delivery_orders SET status = 'void' WHERE id = ?").run(id)
      try {
        checkAgainstOrder(before.sales_order_id, others)
      } finally {
        db.prepare("UPDATE delivery_orders SET status = 'draft' WHERE id = ?").run(id)
      }
    }
    let cost = ZERO
    const setCost = db.prepare('UPDATE delivery_order_lines SET unit_cost = ? WHERE id = ?')
    for (const l of lines) {
      const allocation = lotAllocations.get(l.id)
      const m = issueStock({
        itemId: l.itemId,
        warehouseId: before.warehouse_id,
        qty: l.qty,
        refType: 'delivery_order',
        refId: id,
        createdByUserId: actor,
        tsUtc: ts,
        ...(allocation !== undefined ? { lotAllocation: allocation } : {}),
      })
      setCost.run(m.unitCost, l.id)
      cost = cost.plus(toDecimal(m.qtyOut).mul(toDecimal(m.unitCost)))
    }
    postBaseJournal({
      refType: 'delivery_order',
      refId: id,
      tsUtc: ts,
      memo: `Surat jalan ${before.document_number ?? id}`,
      postedByUserId: actor,
      currencyCode: baseCurrency(db),
      fxRateLocked: '1',
      lines: [
        {
          accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.deliveredNotInvoiced),
          side: 'debit',
          base: cost,
          original: null,
        },
        {
          accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.inventory),
          side: 'credit',
          base: cost,
          original: null,
        },
      ],
    })
    db.prepare(
      "UPDATE delivery_orders SET status = 'shipped', shipped_at_utc = ?, updated_at = ? WHERE id = ? AND status = 'draft'"
    ).run(nowUtc(), nowUtc(), id)
  })()
  const after = getDelivery(id)
  audit({
    actorUserId: actor,
    entity: 'delivery_order',
    entityId: id,
    action: 'update',
    before: toDelivery(before),
    after,
  })
  return after
}

/** Cancel a shipped (not invoiced) surat jalan: goods back into stock. */
export function voidDelivery(id: string): DeliveryOrder {
  const db = getDb()
  const before = requireDelivery(id)
  if (before.status === 'invoiced') {
    throw new Error('delivery_invoiced: void or delete its invoice first')
  }
  if (before.status !== 'shipped') throw new Error(`not_shipped: surat jalan is ${before.status}`)
  const actor = getCurrentActorUserId()
  const ts = before.issued_at_utc
  const movements = db
    .prepare(
      `SELECT id, item_id, warehouse_id, qty_out, unit_cost FROM stock_movements
       WHERE ref_type = 'delivery_order' AND ref_id = ? ORDER BY rowid ASC`
    )
    .all(id) as Array<{
    id: string
    item_id: string
    warehouse_id: string
    qty_out: string
    unit_cost: string
  }>
  db.transaction(() => {
    assertPeriodOpen(ts)
    for (const m of movements) {
      const reversing = receiveStock({
        itemId: m.item_id,
        warehouseId: m.warehouse_id,
        qty: m.qty_out,
        unitCost: m.unit_cost,
        refType: 'delivery_order_void',
        refId: id,
        createdByUserId: actor,
        allowDeletedItem: true,
        tsUtc: ts,
      })
      reverseMovementLots(db, m.id, reversing.id)
    }
    reverseSystemEntries({
      refType: 'delivery_order',
      refId: id,
      tsUtc: ts,
      memo: `Batal surat jalan ${before.document_number ?? id}`,
      postedByUserId: actor,
    })
    db.prepare(
      "UPDATE delivery_orders SET status = 'void', voided_at_utc = ?, updated_at = ? WHERE id = ? AND status = 'shipped'"
    ).run(nowUtc(), nowUtc(), id)
  })()
  const after = getDelivery(id)
  audit({
    actorUserId: actor,
    entity: 'delivery_order',
    entityId: id,
    action: 'update',
    before: toDelivery(before),
    after,
  })
  return after
}

/**
 * Draft invoice of a shipped surat jalan: its goods and quantities, priced
 * from the sales order (when it came from one) or the customer's price.
 */
export function invoiceDelivery(input: { id: string; issuedAtUtc?: number | undefined }): {
  invoiceId: string
} {
  const db = getDb()
  const doc = requireDelivery(input.id)
  if (doc.status !== 'shipped') throw new Error(`not_shipped: surat jalan is ${doc.status}`)
  const lines = linesOf('delivery_order_lines', input.id)
  const order = doc.sales_order_id
    ? (db
        .prepare('SELECT currency_code FROM sales_orders WHERE id = ?')
        .get(doc.sales_order_id) as {
        currency_code: string
      })
    : null
  const priceOf = db.prepare('SELECT unit_price, tax_rate FROM sales_order_lines WHERE id = ?')
  let invoiceId = ''
  db.transaction(() => {
    const invoice = createInvoice({
      customerId: doc.customer_id,
      currencyCode: order?.currency_code ?? baseCurrency(db),
      lines: lines.map((l) => {
        const so = l.orderLineId
          ? (priceOf.get(l.orderLineId) as { unit_price: string; tax_rate: string } | undefined)
          : undefined
        return so
          ? { itemId: l.itemId, qty: l.qty, unitPrice: so.unit_price, taxRate: so.tax_rate }
          : {
              itemId: l.itemId,
              qty: l.qty,
              unitPrice: priceFor(doc.customer_id, l.itemId, l.qty).price,
            }
      }),
      ...(input.issuedAtUtc !== undefined ? { issuedAtUtc: input.issuedAtUtc } : {}),
      createdByUserId: getCurrentActorUserId(),
    })
    invoiceId = invoice.id
    db.prepare('UPDATE sales_invoices SET delivery_order_id = ? WHERE id = ?').run(
      input.id,
      invoiceId
    )
    db.prepare(
      "UPDATE delivery_orders SET status = 'invoiced', invoice_id = ?, updated_at = ? WHERE id = ? AND status = 'shipped'"
    ).run(invoiceId, nowUtc(), input.id)
  })()
  return { invoiceId }
}

// ── Penerimaan barang ─────────────────────────────────────────────────────

const GR_SELECT = `SELECT g.*, s.name AS supplier_name, po.document_number AS po_number,
  w.name AS warehouse_name, b.document_number AS bill_number
  FROM goods_receipts g
  JOIN suppliers s ON s.id = g.supplier_id
  LEFT JOIN purchase_orders po ON po.id = g.purchase_order_id
  LEFT JOIN warehouses w ON w.id = g.warehouse_id
  LEFT JOIN vendor_bills b ON b.id = g.bill_id`

interface GrRow {
  id: string
  document_number: string | null
  supplier_id: string
  supplier_name: string
  purchase_order_id: string
  po_number: string | null
  warehouse_id: string
  warehouse_name: string | null
  status: ReceiptStatus
  issued_at_utc: number
  supplier_ref: string | null
  note: string | null
  bill_id: string | null
  bill_number: string | null
}

function toReceipt(r: GrRow): GoodsReceipt {
  const lines = linesOf('goods_receipt_lines', r.id)
  return {
    id: r.id,
    documentNumber: r.document_number,
    supplierId: r.supplier_id,
    supplierName: r.supplier_name,
    purchaseOrderId: r.purchase_order_id,
    purchaseOrderNumber: r.po_number,
    warehouseId: r.warehouse_id,
    warehouseName: r.warehouse_name,
    status: r.status,
    issuedAtUtc: r.issued_at_utc,
    supplierRef: r.supplier_ref,
    note: r.note,
    billId: r.bill_id,
    billNumber: r.bill_number,
    totalQty: money(lines.reduce((s, l) => s.plus(toDecimal(l.qty)), ZERO)),
    value: money(lines.reduce((s, l) => s.plus(toDecimal(l.qty).mul(toDecimal(l.unitCost))), ZERO)),
    lines,
  }
}

function requireReceipt(id: string): GrRow {
  const row = getDb().prepare(`${GR_SELECT} WHERE g.id = ? AND g.deleted_at IS NULL`).get(id) as
    | GrRow
    | undefined
  if (!row) throw new Error(`goods_receipt_not_found: ${id}`)
  return row
}

export function getReceipt(id: string): GoodsReceipt {
  return toReceipt(requireReceipt(id))
}

export function listReceipts(
  input: { status?: ReceiptStatus | undefined; purchaseOrderId?: string | undefined } = {}
): GoodsReceipt[] {
  const where = ['g.deleted_at IS NULL']
  const params: unknown[] = []
  if (input.status) {
    where.push('g.status = ?')
    params.push(input.status)
  }
  if (input.purchaseOrderId) {
    where.push('g.purchase_order_id = ?')
    params.push(input.purchaseOrderId)
  }
  const rows = getDb()
    .prepare(
      `${GR_SELECT} WHERE ${where.join(' AND ')} ORDER BY g.issued_at_utc DESC, g.created_at DESC`
    )
    .all(...params) as GrRow[]
  return rows.map(toReceipt)
}

/** Stock lines of a PO with what is already received and what is left. */
export function receivableLines(purchaseOrderId: string): OpenOrderLine[] {
  const rows = getDb()
    .prepare(
      `SELECT l.id, l.item_id, i.sku, i.name, i.uom, l.qty,
         coalesce((SELECT SUM(CAST(gl.qty AS REAL)) FROM goods_receipt_lines gl
                   JOIN goods_receipts g ON g.id = gl.goods_receipt_id
                   WHERE gl.purchase_order_line_id = l.id AND g.deleted_at IS NULL
                     AND g.status <> 'void'), 0) AS done
       FROM purchase_order_lines l JOIN items i ON i.id = l.item_id
       WHERE l.purchase_order_id = ? AND i.item_type <> 'service'
       ORDER BY l.sort_order ASC`
    )
    .all(purchaseOrderId) as Array<{
    id: string
    item_id: string
    sku: string
    name: string
    uom: string
    qty: string
    done: number
  }>
  return rows.map((r) => {
    const done = new Decimal(r.done)
    return {
      orderLineId: r.id,
      itemId: r.item_id,
      sku: r.sku,
      name: r.name,
      uom: r.uom,
      ordered: r.qty,
      done: money(done),
      remaining: money(Decimal.max(toDecimal(r.qty).minus(done), 0)),
    }
  })
}

export function createReceipt(input: {
  purchaseOrderId: string
  warehouseId?: string | null | undefined
  issuedAtUtc: number
  supplierRef?: string | null | undefined
  note?: string | null | undefined
  lines: ReadonlyArray<{ orderLineId: string; qty: string }>
}): GoodsReceipt {
  const db = getDb()
  const id = nanoid()
  const now = nowUtc()
  const actor = getCurrentActorUserId()
  const lines = input.lines.filter((l) => toDecimal(l.qty || '0').gt(0))
  if (lines.length === 0) throw new Error('receipt_has_no_lines')
  db.transaction(() => {
    const po = db
      .prepare(
        'SELECT supplier_id, status FROM purchase_orders WHERE id = ? AND deleted_at IS NULL'
      )
      .get(input.purchaseOrderId) as { supplier_id: string; status: string } | undefined
    if (!po) throw new Error(`purchase_order_not_found: ${input.purchaseOrderId}`)
    if (po.status !== 'sent' && po.status !== 'confirmed') {
      throw new Error(`purchase_order_not_open: ${po.status}`)
    }
    requireActiveSupplier(po.supplier_id)
    const warehouseId = requireWarehouse(input.warehouseId)
    checkReceiptQty(input.purchaseOrderId, lines)
    db.prepare(
      `INSERT INTO goods_receipts
         (id, document_number, supplier_id, purchase_order_id, warehouse_id, status, issued_at_utc,
          supplier_ref, note, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      allocateSequence('goods_receipt', new Date(input.issuedAtUtc * 1000)),
      po.supplier_id,
      input.purchaseOrderId,
      warehouseId,
      input.issuedAtUtc,
      input.supplierRef ?? null,
      input.note ?? null,
      actor,
      now,
      now
    )
    const itemOf = db.prepare('SELECT item_id FROM purchase_order_lines WHERE id = ?')
    const ins = db.prepare(
      `INSERT INTO goods_receipt_lines (id, goods_receipt_id, item_id, purchase_order_line_id, qty, sort_order)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    lines.forEach((l, i) => {
      const { item_id } = itemOf.get(l.orderLineId) as { item_id: string }
      ins.run(nanoid(), id, item_id, l.orderLineId, money(positiveQty(l.qty)), i)
    })
  })()
  const doc = getReceipt(id)
  audit({ actorUserId: actor, entity: 'goods_receipt', entityId: id, action: 'create', after: doc })
  return doc
}

function checkReceiptQty(
  purchaseOrderId: string,
  lines: ReadonlyArray<{ orderLineId: string; qty: string }>
): void {
  const open = new Map(receivableLines(purchaseOrderId).map((o) => [o.orderLineId, o]))
  const asked = new Map<string, Decimal>()
  for (const l of lines) {
    if (!open.has(l.orderLineId)) throw new Error(`order_line_not_found: ${l.orderLineId}`)
    asked.set(l.orderLineId, (asked.get(l.orderLineId) ?? ZERO).plus(positiveQty(l.qty)))
  }
  for (const [lineId, qty] of asked) {
    const o = open.get(lineId) as OpenOrderLine
    if (qty.gt(toDecimal(o.remaining))) {
      throw new Error(`qty_exceeds_order: ${o.sku} ${money(qty)} > ${o.remaining}`)
    }
  }
}

export function deleteReceipt(id: string): void {
  const before = requireReceipt(id)
  if (before.status !== 'draft') throw new Error(`not_draft: receipt is ${before.status}`)
  const db = getDb()
  clearDocumentLots(db, 'goods_receipt', id)
  db.prepare('UPDATE goods_receipts SET deleted_at = ?, updated_at = ? WHERE id = ?').run(
    nowUtc(),
    nowUtc(),
    id
  )
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'goods_receipt',
    entityId: id,
    action: 'delete',
    before: toReceipt(before),
  })
}

/** Receive: stock in at the PO price (rupiah), owed to the supplier on 2150. */
export function receiveReceipt(id: string): GoodsReceipt {
  const db = getDb()
  const before = requireReceipt(id)
  if (before.status !== 'draft') throw new Error(`not_draft: receipt is ${before.status}`)
  const actor = getCurrentActorUserId()
  const ts = before.issued_at_utc
  const lines = linesOf('goods_receipt_lines', id)
  const lotAllocations = lines.map((line) =>
    resolveInboundLots({
      itemId: line.itemId,
      warehouseId: before.warehouse_id,
      qty: line.qty,
      lots: documentLineLots(db, 'goods_receipt', id, line.id),
    })
  )
  const po = db
    .prepare('SELECT currency_code FROM purchase_orders WHERE id = ?')
    .get(before.purchase_order_id) as { currency_code: string }
  const rate = resolveLockedRate(po.currency_code, undefined, ts)
  const priceOf = db.prepare('SELECT unit_price FROM purchase_order_lines WHERE id = ?')
  db.transaction(() => {
    assertPeriodOpen(ts)
    const others = lines.map((l) => ({ orderLineId: l.orderLineId ?? '', qty: l.qty }))
    db.prepare("UPDATE goods_receipts SET status = 'void' WHERE id = ?").run(id)
    try {
      checkReceiptQty(before.purchase_order_id, others)
    } finally {
      db.prepare("UPDATE goods_receipts SET status = 'draft' WHERE id = ?").run(id)
    }
    let value = ZERO
    const setCost = db.prepare('UPDATE goods_receipt_lines SET unit_cost = ? WHERE id = ?')
    for (let index = 0; index < lines.length; index += 1) {
      const l = lines[index] as FulfilmentLine
      const allocation = lotAllocations[index]
      const { unit_price } = priceOf.get(l.orderLineId) as { unit_price: string }
      const unitCost = toBase(unit_price, rate).toFixed(4)
      const m = receiveStock({
        itemId: l.itemId,
        warehouseId: before.warehouse_id,
        qty: l.qty,
        unitCost,
        refType: 'goods_receipt',
        refId: id,
        createdByUserId: actor,
        tsUtc: ts,
        ...(allocation !== null && allocation !== undefined ? { lotAllocation: allocation } : {}),
      })
      setCost.run(unitCost, l.id)
      value = value.plus(toDecimal(m.qtyIn).mul(toDecimal(m.unitCost)))
    }
    postBaseJournal({
      refType: 'goods_receipt',
      refId: id,
      tsUtc: ts,
      memo: `Penerimaan barang ${before.document_number ?? id}`,
      postedByUserId: actor,
      currencyCode: baseCurrency(db),
      fxRateLocked: '1',
      lines: [
        {
          accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.inventory),
          side: 'debit',
          base: value,
          original: null,
        },
        {
          accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.receivedNotBilled),
          side: 'credit',
          base: value,
          original: null,
        },
      ],
    })
    db.prepare(
      "UPDATE goods_receipts SET status = 'received', received_at_utc = ?, updated_at = ? WHERE id = ? AND status = 'draft'"
    ).run(nowUtc(), nowUtc(), id)
  })()
  const after = getReceipt(id)
  audit({
    actorUserId: actor,
    entity: 'goods_receipt',
    entityId: id,
    action: 'update',
    before: toReceipt(before),
    after,
  })
  return after
}

export function voidReceipt(id: string): GoodsReceipt {
  const db = getDb()
  const before = requireReceipt(id)
  if (before.status === 'billed') throw new Error('receipt_billed: void or delete its bill first')
  if (before.status !== 'received') throw new Error(`not_received: receipt is ${before.status}`)
  const actor = getCurrentActorUserId()
  const ts = before.issued_at_utc
  const movements = db
    .prepare(
      `SELECT id, item_id, warehouse_id, qty_in, unit_cost FROM stock_movements
       WHERE ref_type = 'goods_receipt' AND ref_id = ? ORDER BY rowid ASC`
    )
    .all(id) as Array<{
    id: string
    item_id: string
    warehouse_id: string
    qty_in: string
    unit_cost: string
  }>
  db.transaction(() => {
    assertPeriodOpen(ts)
    for (const m of movements) {
      const reversing = issueStock({
        itemId: m.item_id,
        warehouseId: m.warehouse_id,
        qty: m.qty_in,
        refType: 'goods_receipt_void',
        refId: id,
        createdByUserId: actor,
        allowDeletedItem: true,
        reverseAtUnitCost: m.unit_cost,
        tsUtc: ts,
      })
      reverseMovementLots(db, m.id, reversing.id)
    }
    reverseSystemEntries({
      refType: 'goods_receipt',
      refId: id,
      tsUtc: ts,
      memo: `Batal penerimaan barang ${before.document_number ?? id}`,
      postedByUserId: actor,
    })
    db.prepare(
      "UPDATE goods_receipts SET status = 'void', voided_at_utc = ?, updated_at = ? WHERE id = ? AND status = 'received'"
    ).run(nowUtc(), nowUtc(), id)
  })()
  const after = getReceipt(id)
  audit({
    actorUserId: actor,
    entity: 'goods_receipt',
    entityId: id,
    action: 'update',
    before: toReceipt(before),
    after,
  })
  return after
}

/** Draft bill of a received goods receipt, at the PO prices. */
export function billReceipt(input: { id: string; issuedAtUtc?: number | undefined }): {
  billId: string
} {
  const db = getDb()
  const doc = requireReceipt(input.id)
  if (doc.status !== 'received') throw new Error(`not_received: receipt is ${doc.status}`)
  const lines = linesOf('goods_receipt_lines', input.id)
  const po = db
    .prepare('SELECT currency_code FROM purchase_orders WHERE id = ?')
    .get(doc.purchase_order_id) as { currency_code: string }
  const priceOf = db.prepare('SELECT unit_price, tax_rate FROM purchase_order_lines WHERE id = ?')
  let billId = ''
  db.transaction(() => {
    const bill = createVendorBill({
      supplierId: doc.supplier_id,
      currencyCode: po.currency_code,
      lines: lines.map((l) => {
        const p = priceOf.get(l.orderLineId) as { unit_price: string; tax_rate: string }
        return { itemId: l.itemId, qty: l.qty, unitCost: p.unit_price, taxRate: p.tax_rate }
      }),
      ...(input.issuedAtUtc !== undefined ? { issuedAtUtc: input.issuedAtUtc } : {}),
      createdByUserId: getCurrentActorUserId(),
    })
    billId = bill.id
    db.prepare('UPDATE vendor_bills SET goods_receipt_id = ? WHERE id = ?').run(input.id, billId)
    db.prepare(
      "UPDATE goods_receipts SET status = 'billed', bill_id = ?, updated_at = ? WHERE id = ? AND status = 'received'"
    ).run(billId, nowUtc(), input.id)
  })()
  return { billId }
}
