/**
 * Handlers for the production plan (`production:`).
 */
import { createProductionWorkOrders, planProduction } from '../manufacturing/plan'

// biome-ignore lint/suspicious/noExplicitAny: each request was zod-validated against its channel.
type Req = any
type Wrap = (fn: (d: Req) => unknown) => unknown

export function productionHandlers(wrap: Wrap): Record<string, unknown> {
  return {
    'production:plan': wrap((d: Req) => ({
      ok: true,
      ...planProduction({
        ...(d.warehouseId !== undefined ? { warehouseId: d.warehouseId } : {}),
        ...(d.includeSalesOrders !== undefined ? { includeSalesOrders: d.includeSalesOrders } : {}),
        ...(d.includeReorder !== undefined ? { includeReorder: d.includeReorder } : {}),
      }),
    })),
    'production:createWorkOrders': wrap((d: Req) => ({
      ok: true,
      workOrderIds: createProductionWorkOrders({
        warehouseId: d.warehouseId,
        issuedAtUtc: d.issuedAtUtc,
        lines: d.lines.map((line: Req) => ({
          itemId: line.itemId,
          qty: line.qty,
          ...(line.dueAtUtc !== undefined ? { dueAtUtc: line.dueAtUtc } : {}),
        })),
      }),
    })),
  }
}
