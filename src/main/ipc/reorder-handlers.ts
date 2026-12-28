/**
 * Handlers for reorder rules (`reorder:`): rules, suggestions and
 * draft purchase orders.
 */
import {
  createPurchaseOrders,
  deleteRule,
  listRules,
  saveRule,
  suggestions,
} from '../stock/reorder'

// biome-ignore lint/suspicious/noExplicitAny: each request was zod-validated against its channel.
type Req = any
type Wrap = (fn: (d: Req) => unknown) => unknown

export function reorderHandlers(wrap: Wrap): Record<string, unknown> {
  return {
    'reorder:listRules': wrap((d: Req) => ({
      ok: true,
      rules: listRules({
        ...(d.itemId !== undefined ? { itemId: d.itemId } : {}),
        ...(d.warehouseId !== undefined ? { warehouseId: d.warehouseId } : {}),
      }),
    })),
    'reorder:saveRule': wrap((d: Req) => ({
      ok: true,
      rule: saveRule({
        itemId: d.itemId,
        warehouseId: d.warehouseId,
        reorderLevel: d.reorderLevel,
        reorderQty: d.reorderQty,
      }),
    })),
    'reorder:deleteRule': wrap((d: Req) => {
      deleteRule({ itemId: d.itemId, warehouseId: d.warehouseId })
      return { ok: true }
    }),
    'reorder:suggestions': wrap((d: Req) => ({
      ok: true,
      suggestions: suggestions(d.warehouseId !== undefined ? { warehouseId: d.warehouseId } : {}),
    })),
    'reorder:createPurchaseOrders': wrap((d: Req) => ({
      ok: true,
      purchaseOrderIds: createPurchaseOrders({
        lines: d.lines.map((l: Req) => ({
          itemId: l.itemId,
          warehouseId: l.warehouseId,
          qty: l.qty,
          supplierId: l.supplierId,
        })),
      }),
    })),
  }
}
