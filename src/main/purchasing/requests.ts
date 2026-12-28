/**
 * Purchase requests: staff ask for goods, an administrator approves
 * or rejects, and an approved request becomes a draft purchase order.
 *
 *   draft → submitted → approved → ordered
 *                     ↘ rejected
 *   draft / submitted / approved → cancelled
 *
 * A request whose estimated total is at or below the auto-approve limit
 * (setting `purchaseRequests.autoApproveLimit`, rupiah; empty = always
 * ask) is approved the moment it is submitted.
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import { money } from '../accounting/tax'
import { audit } from '../audit/writer'
import { getCurrentActor, getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { toDecimal } from '../fx/rates'
import { requireActiveSupplier } from '../masters/service'
import { baseCurrency, effectiveRegion } from '../region/service'
import { allocateSequence } from '../sequences/service'
import { getAllSettings, setSetting } from '../settings/service'
import { defaultTaxCodeId } from '../taxes/service'
import { createPurchaseOrder } from './service'

function nowUtc(): number {
  return Math.floor(Date.now() / 1000)
}

export const AUTO_APPROVE_KEY = 'purchaseRequests.autoApproveLimit'

export type PurchaseRequestStatus =
  | 'draft'
  | 'submitted'
  | 'approved'
  | 'rejected'
  | 'ordered'
  | 'cancelled'

export interface PurchaseRequestLine {
  id: string
  itemId: string
  sku: string
  name: string
  uom: string
  qty: string
  estUnitCost: string
  note: string | null
}

export interface PurchaseRequest {
  id: string
  documentNumber: string | null
  status: PurchaseRequestStatus
  requestedByUserId: string | null
  requestedByName: string | null
  createdAtUtc: number
  neededByUtc: number | null
  note: string | null
  estimatedTotal: string
  decidedByName: string | null
  decidedAtUtc: number | null
  decisionNote: string | null
  purchaseOrderId: string | null
  purchaseOrderNumber: string | null
  lines: PurchaseRequestLine[]
}

const PR_SELECT = `SELECT r.*, coalesce(u.display_name, u.username) AS requested_by_name,
  coalesce(d.display_name, d.username) AS decided_by_name, po.document_number AS po_number
  FROM purchase_requests r
  LEFT JOIN users u ON u.id = r.requested_by_user_id
  LEFT JOIN users d ON d.id = r.decided_by_user_id
  LEFT JOIN purchase_orders po ON po.id = r.purchase_order_id`

interface PrRow {
  id: string
  document_number: string | null
  status: PurchaseRequestStatus
  requested_by_user_id: string | null
  requested_by_name: string | null
  created_at: number
  needed_by_utc: number | null
  note: string | null
  estimated_total: string
  decided_by_name: string | null
  decided_at_utc: number | null
  decision_note: string | null
  purchase_order_id: string | null
  po_number: string | null
}

function toRequest(r: PrRow): PurchaseRequest {
  const lines = getDb()
    .prepare(
      `SELECT l.id, l.item_id, i.sku, i.name, i.uom, l.qty, l.est_unit_cost, l.note
       FROM purchase_request_lines l JOIN items i ON i.id = l.item_id
       WHERE l.purchase_request_id = ? ORDER BY l.sort_order ASC`
    )
    .all(r.id) as Array<{
    id: string
    item_id: string
    sku: string
    name: string
    uom: string
    qty: string
    est_unit_cost: string
    note: string | null
  }>
  return {
    id: r.id,
    documentNumber: r.document_number,
    status: r.status,
    requestedByUserId: r.requested_by_user_id,
    requestedByName: r.requested_by_name,
    createdAtUtc: r.created_at,
    neededByUtc: r.needed_by_utc,
    note: r.note,
    estimatedTotal: r.estimated_total,
    decidedByName: r.decided_by_name,
    decidedAtUtc: r.decided_at_utc,
    decisionNote: r.decision_note,
    purchaseOrderId: r.purchase_order_id,
    purchaseOrderNumber: r.po_number,
    lines: lines.map((l) => ({
      id: l.id,
      itemId: l.item_id,
      sku: l.sku,
      name: l.name,
      uom: l.uom,
      qty: l.qty,
      estUnitCost: l.est_unit_cost,
      note: l.note,
    })),
  }
}

function requireRequest(id: string): PrRow {
  const row = getDb().prepare(`${PR_SELECT} WHERE r.id = ? AND r.deleted_at IS NULL`).get(id) as
    | PrRow
    | undefined
  if (!row) throw new Error(`purchase_request_not_found: ${id}`)
  return row
}

/** Refusal for a request someone else asked for (mapped to FORBIDDEN by the IPC layer). */
export class PurchaseRequestForbiddenError extends Error {
  readonly code = 'FORBIDDEN'
  constructor() {
    super('only the requester or an administrator may change this purchase request')
    this.name = 'PurchaseRequestForbiddenError'
  }
}

/**
 * Only the requester or an administrator may edit, delete, submit or
 * cancel a request. Outside an IPC call (no actor: boot, tests that call
 * the service directly) there is nobody to check.
 */
function assertMayChange(row: { requested_by_user_id: string | null }): void {
  const actor = getCurrentActor()
  if (actor === null || actor.role === 'admin') return
  if (actor.userId !== row.requested_by_user_id) throw new PurchaseRequestForbiddenError()
}

export function getPurchaseRequest(id: string): PurchaseRequest {
  return toRequest(requireRequest(id))
}

export function listPurchaseRequests(
  input: { status?: PurchaseRequestStatus | undefined } = {}
): PurchaseRequest[] {
  const where = ['r.deleted_at IS NULL']
  const params: unknown[] = []
  if (input.status) {
    where.push('r.status = ?')
    params.push(input.status)
  }
  const rows = getDb()
    .prepare(`${PR_SELECT} WHERE ${where.join(' AND ')} ORDER BY r.created_at DESC`)
    .all(...params) as PrRow[]
  return rows.map(toRequest)
}

export interface RequestLineInput {
  itemId: string
  qty: string
  estUnitCost?: string | undefined
  note?: string | null | undefined
}

function writeLines(requestId: string, lines: readonly RequestLineInput[]): Decimal {
  const db = getDb()
  if (lines.length === 0) throw new Error('purchase_request_has_no_lines')
  db.prepare('DELETE FROM purchase_request_lines WHERE purchase_request_id = ?').run(requestId)
  const ins = db.prepare(
    `INSERT INTO purchase_request_lines (id, purchase_request_id, item_id, qty, est_unit_cost, note, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
  // Estimate: the typed price, else the item's purchase price, else its
  // average cost in stock.
  const costOf = db.prepare(
    `SELECT CASE WHEN CAST(i.default_cost AS REAL) > 0 THEN i.default_cost
              ELSE coalesce((SELECT MAX(CAST(avg_cost AS REAL)) FROM stock_levels WHERE item_id = i.id), 0)
            END AS default_cost
     FROM items i WHERE i.id = ? AND i.deleted_at IS NULL AND i.is_active = 1`
  )
  let total = new Decimal(0)
  lines.forEach((l, i) => {
    const item = costOf.get(l.itemId) as { default_cost: string } | undefined
    if (!item) throw new Error(`item_not_found: ${l.itemId}`)
    const qty = toDecimal(l.qty)
    if (!qty.isFinite() || qty.lte(0)) throw new Error(`invalid_qty: ${l.qty}`)
    const cost = toDecimal(
      l.estUnitCost && Number(l.estUnitCost) > 0 ? l.estUnitCost : String(item.default_cost || 0)
    )
    if (!cost.isFinite() || cost.isNegative()) throw new Error(`invalid_cost: ${l.estUnitCost}`)
    total = total.plus(qty.mul(cost))
    ins.run(nanoid(), requestId, l.itemId, money(qty), money(cost), l.note ?? null, i)
  })
  return total
}

export function createPurchaseRequest(input: {
  neededByUtc?: number | null | undefined
  note?: string | null | undefined
  lines: readonly RequestLineInput[]
}): PurchaseRequest {
  const db = getDb()
  const id = nanoid()
  const now = nowUtc()
  const actor = getCurrentActorUserId()
  db.transaction(() => {
    db.prepare(
      `INSERT INTO purchase_requests
         (id, document_number, status, requested_by_user_id, needed_by_utc, note, created_at, updated_at)
       VALUES (?, ?, 'draft', ?, ?, ?, ?, ?)`
    ).run(
      id,
      allocateSequence('purchase_request'),
      actor,
      input.neededByUtc ?? null,
      input.note ?? null,
      now,
      now
    )
    const total = writeLines(id, input.lines)
    db.prepare('UPDATE purchase_requests SET estimated_total = ? WHERE id = ?').run(
      money(total),
      id
    )
  })()
  const after = getPurchaseRequest(id)
  audit({ actorUserId: actor, entity: 'purchase_request', entityId: id, action: 'create', after })
  return after
}

export function updatePurchaseRequest(input: {
  id: string
  neededByUtc?: number | null | undefined
  note?: string | null | undefined
  lines: readonly RequestLineInput[]
}): PurchaseRequest {
  const db = getDb()
  const before = requireRequest(input.id)
  assertMayChange(before)
  if (before.status !== 'draft') throw new Error(`not_draft: request is ${before.status}`)
  db.transaction(() => {
    const total = writeLines(input.id, input.lines)
    db.prepare(
      'UPDATE purchase_requests SET needed_by_utc = ?, note = ?, estimated_total = ?, updated_at = ? WHERE id = ?'
    ).run(input.neededByUtc ?? null, input.note ?? null, money(total), nowUtc(), input.id)
  })()
  const after = getPurchaseRequest(input.id)
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'purchase_request',
    entityId: input.id,
    action: 'update',
    before: toRequest(before),
    after,
  })
  return after
}

export function deletePurchaseRequest(id: string): void {
  const before = requireRequest(id)
  assertMayChange(before)
  if (before.status !== 'draft') throw new Error(`not_draft: request is ${before.status}`)
  getDb()
    .prepare('UPDATE purchase_requests SET deleted_at = ?, updated_at = ? WHERE id = ?')
    .run(nowUtc(), nowUtc(), id)
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'purchase_request',
    entityId: id,
    action: 'delete',
    before: toRequest(before),
  })
}

export function getAutoApproveLimit(): string | null {
  const row = getAllSettings().find((s) => s.key === AUTO_APPROVE_KEY)
  const v = row?.value?.trim()
  return v ? v : null
}

export function setAutoApproveLimit(limit: string | null): void {
  if (limit !== null) {
    const v = toDecimal(limit)
    if (!v.isFinite() || v.isNegative()) throw new Error(`invalid_limit: ${limit}`)
  }
  setSetting({ key: AUTO_APPROVE_KEY, value: limit, actorUserId: getCurrentActorUserId() })
}

function move(
  id: string,
  from: readonly PurchaseRequestStatus[],
  to: PurchaseRequestStatus,
  extra: { decided?: boolean; note?: string | null | undefined } = {}
): PurchaseRequest {
  const db = getDb()
  const before = requireRequest(id)
  if (!from.includes(before.status)) {
    throw new Error(`invalid_status_transition: ${before.status} → ${to}`)
  }
  const actor = getCurrentActorUserId()
  const now = nowUtc()
  if (extra.decided) {
    db.prepare(
      `UPDATE purchase_requests SET status = ?, decided_by_user_id = ?, decided_at_utc = ?,
         decision_note = ?, updated_at = ? WHERE id = ? AND status = ?`
    ).run(to, actor, now, extra.note ?? null, now, id, before.status)
  } else {
    db.prepare(
      'UPDATE purchase_requests SET status = ?, updated_at = ? WHERE id = ? AND status = ?'
    ).run(to, now, id, before.status)
  }
  const after = getPurchaseRequest(id)
  audit({
    actorUserId: actor,
    entity: 'purchase_request',
    entityId: id,
    action: 'update',
    before: toRequest(before),
    after,
  })
  return after
}

/** Send for approval; approved at once when within the auto-approve limit. */
export function submitPurchaseRequest(id: string): PurchaseRequest {
  assertMayChange(requireRequest(id))
  const submitted = move(id, ['draft'], 'submitted')
  const limit = getAutoApproveLimit()
  if (limit !== null && toDecimal(submitted.estimatedTotal).lte(toDecimal(limit))) {
    getDb()
      .prepare(
        `UPDATE purchase_requests SET status = 'approved', decided_at_utc = ?, decision_note = ?
         WHERE id = ? AND status = 'submitted'`
      )
      .run(nowUtc(), 'auto', id)
    return getPurchaseRequest(id)
  }
  return submitted
}

export function approvePurchaseRequest(id: string, note?: string | null): PurchaseRequest {
  return move(id, ['submitted'], 'approved', { decided: true, note })
}

export function rejectPurchaseRequest(id: string, note?: string | null): PurchaseRequest {
  return move(id, ['submitted'], 'rejected', { decided: true, note })
}

export function cancelPurchaseRequest(id: string): PurchaseRequest {
  assertMayChange(requireRequest(id))
  return move(id, ['draft', 'submitted', 'approved'], 'cancelled')
}

/** Turn an approved request into a draft PO for a supplier (prices editable there). */
export function orderPurchaseRequest(input: { id: string; supplierId: string }): {
  purchaseOrderId: string
} {
  const db = getDb()
  const before = getPurchaseRequest(input.id)
  if (before.status !== 'approved') {
    throw new Error(`invalid_status_transition: ${before.status} → ordered`)
  }
  const supplier = requireActiveSupplier(input.supplierId)
  let purchaseOrderId = ''
  db.transaction(() => {
    const orderCurrency = supplier.defaultCurrency || baseCurrency(db)
    // Design D5 defaults: the default purchase code when set; otherwise
    // 11 % only when the company is in Indonesia and the order is in the
    // base currency; else 0 %.
    const defaultCodeId = defaultTaxCodeId(db, 'purchase')
    const indonesian = effectiveRegion(db).country === 'ID'
    const isBase = orderCurrency === baseCurrency(db)
    const po = createPurchaseOrder({
      supplierId: input.supplierId,
      currencyCode: orderCurrency,
      lines: before.lines.map((l) => ({
        itemId: l.itemId,
        description: l.note ? `${l.name}: ${l.note}` : l.name,
        qty: l.qty,
        unitPrice: l.estUnitCost,
        taxRate: defaultCodeId ? '0' : indonesian && isBase ? '11' : '0',
        ...(defaultCodeId ? { taxCodeId: defaultCodeId } : {}),
      })),
      createdByUserId: getCurrentActorUserId(),
    })
    purchaseOrderId = po.id
    db.prepare(
      `UPDATE purchase_requests SET status = 'ordered', purchase_order_id = ?, updated_at = ?
       WHERE id = ? AND status = 'approved'`
    ).run(purchaseOrderId, nowUtc(), input.id)
  })()
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'purchase_request',
    entityId: input.id,
    action: 'update',
    after: { status: 'ordered', purchaseOrderId },
  })
  return { purchaseOrderId }
}
