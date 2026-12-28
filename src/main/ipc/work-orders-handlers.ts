/**
 * Handlers for work orders (`workOrders:`).
 */
import {
  completeWorkOrder,
  createWorkOrder,
  deleteWorkOrder,
  explodeWorkOrder,
  getWorkOrder,
  listWorkOrders,
  updateWorkOrder,
  voidWorkOrder,
} from '../manufacturing/work-orders'

// biome-ignore lint/suspicious/noExplicitAny: each request was zod-validated against its channel.
type Req = any
type Wrap = (fn: (d: Req) => unknown) => unknown

export function workOrdersHandlers(wrap: Wrap): Record<string, unknown> {
  return {
    'workOrders:list': wrap((d: Req) => ({
      ok: true,
      workOrders: listWorkOrders({
        ...(d.status !== undefined ? { status: d.status } : {}),
        ...(d.itemId !== undefined ? { itemId: d.itemId } : {}),
        ...(d.warehouseId !== undefined ? { warehouseId: d.warehouseId } : {}),
      }),
    })),
    'workOrders:get': wrap((d: Req) => ({ ok: true, workOrder: getWorkOrder(d.id) })),
    'workOrders:create': wrap((d: Req) => ({
      ok: true,
      workOrder: createWorkOrder({
        itemId: d.itemId,
        warehouseId: d.warehouseId,
        qty: d.qty,
        issuedAtUtc: d.issuedAtUtc,
        ...(d.dueAtUtc !== undefined ? { dueAtUtc: d.dueAtUtc } : {}),
        ...(d.note !== undefined ? { note: d.note } : {}),
      }),
    })),
    'workOrders:update': wrap((d: Req) => ({
      ok: true,
      workOrder: updateWorkOrder({
        id: d.id,
        ...(d.qty !== undefined ? { qty: d.qty } : {}),
        ...(d.warehouseId !== undefined ? { warehouseId: d.warehouseId } : {}),
        ...(d.issuedAtUtc !== undefined ? { issuedAtUtc: d.issuedAtUtc } : {}),
        ...(d.dueAtUtc !== undefined ? { dueAtUtc: d.dueAtUtc } : {}),
        ...(d.note !== undefined ? { note: d.note } : {}),
        ...(d.labourCostPerUnit !== undefined ? { labourCostPerUnit: d.labourCostPerUnit } : {}),
        ...(d.overheadCostPerUnit !== undefined
          ? { overheadCostPerUnit: d.overheadCostPerUnit }
          : {}),
        ...(d.materials !== undefined
          ? {
              materials: d.materials.map((line: Req) => ({
                itemId: line.itemId,
                requiredQty: line.requiredQty,
              })),
            }
          : {}),
      }),
    })),
    'workOrders:delete': wrap((d: Req) => {
      deleteWorkOrder(d.id)
      return { ok: true }
    }),
    'workOrders:explode': wrap((d: Req) => ({
      ok: true,
      ...explodeWorkOrder(d.id),
    })),
    'workOrders:complete': wrap((d: Req) => ({
      ok: true,
      workOrder: completeWorkOrder({
        id: d.id,
        completedAtUtc: d.completedAtUtc,
        producedQty: d.producedQty,
        ...(d.materials !== undefined
          ? {
              materials: d.materials.map((line: Req) => ({
                id: line.id,
                consumedQty: line.consumedQty,
                scrapQty: line.scrapQty,
                ...(line.lots !== undefined ? { lots: line.lots } : {}),
              })),
            }
          : {}),
        ...(d.outputLots !== undefined ? { outputLots: d.outputLots } : {}),
      }),
    })),
    'workOrders:void': wrap((d: Req) => ({ ok: true, workOrder: voidWorkOrder(d.id) })),
  }
}
