/**
 * Handlers for bills of materials (`boms:`).
 */
import {
  createBom,
  deleteBom,
  explodeBom,
  getBom,
  listBoms,
  updateBom,
} from '../manufacturing/boms'

// biome-ignore lint/suspicious/noExplicitAny: each request was zod-validated against its channel.
type Req = any
type Wrap = (fn: (d: Req) => unknown) => unknown

export function bomsHandlers(wrap: Wrap): Record<string, unknown> {
  return {
    'boms:list': wrap((d: Req) => ({
      ok: true,
      boms: listBoms({
        ...(d.itemId !== undefined ? { itemId: d.itemId } : {}),
        ...(d.includeInactive !== undefined ? { includeInactive: d.includeInactive } : {}),
      }),
    })),
    'boms:get': wrap((d: Req) => ({ ok: true, bom: getBom(d.id) })),
    'boms:create': wrap((d: Req) => ({
      ok: true,
      bom: createBom({
        itemId: d.itemId,
        outputQty: d.outputQty,
        labourCost: d.labourCost,
        overheadCost: d.overheadCost,
        ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
        ...(d.note !== undefined ? { note: d.note } : {}),
        lines: d.lines.map((l: Req) => ({
          componentItemId: l.componentItemId,
          qty: l.qty,
          ...(l.note !== undefined ? { note: l.note } : {}),
        })),
      }),
    })),
    'boms:update': wrap((d: Req) => ({
      ok: true,
      bom: updateBom({
        id: d.id,
        outputQty: d.outputQty,
        labourCost: d.labourCost,
        overheadCost: d.overheadCost,
        ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
        ...(d.note !== undefined ? { note: d.note } : {}),
        lines: d.lines.map((l: Req) => ({
          componentItemId: l.componentItemId,
          qty: l.qty,
          ...(l.note !== undefined ? { note: l.note } : {}),
        })),
      }),
    })),
    'boms:delete': wrap((d: Req) => {
      deleteBom({ id: d.id })
      return { ok: true }
    }),
    'boms:explode': wrap((d: Req) => ({
      ok: true,
      ...explodeBom({
        itemId: d.itemId,
        qty: d.qty,
        ...(d.warehouseId !== undefined ? { warehouseId: d.warehouseId } : {}),
      }),
    })),
  }
}
