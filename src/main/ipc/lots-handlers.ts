/**
 * Handlers for stock lots (`lots:`): item settings, lot list/get/trace and
 * the FEFO suggestion and document lots.
 */
import { forDocument, setDocumentLots } from '../stock/document-lots'
import {
  getItemSettings,
  getLot,
  listLots,
  setItemSettings,
  suggestLots,
  traceLot,
} from '../stock/lots'

// biome-ignore lint/suspicious/noExplicitAny: each request was zod-validated against its channel.
type Req = any
type Wrap = (fn: (d: Req) => unknown) => unknown

export function lotsHandlers(wrap: Wrap): Record<string, unknown> {
  return {
    'lots:getItemSettings': wrap((d: Req) => ({
      ok: true,
      settings: getItemSettings(d.itemId),
    })),
    'lots:setItemSettings': wrap((d: Req) => ({
      ok: true,
      settings: setItemSettings({
        itemId: d.itemId,
        tracking: d.tracking,
        preferredSupplierId: d.preferredSupplierId,
        weightKg: d.weightKg,
      }),
    })),
    'lots:list': wrap((d: Req) => ({
      ok: true,
      lots: listLots({
        ...(d.itemId !== undefined ? { itemId: d.itemId } : {}),
        ...(d.warehouseId !== undefined ? { warehouseId: d.warehouseId } : {}),
        ...(d.expiringWithinDays !== undefined ? { expiringWithinDays: d.expiringWithinDays } : {}),
        ...(d.includeEmpty !== undefined ? { includeEmpty: d.includeEmpty } : {}),
      }),
    })),
    'lots:get': wrap((d: Req) => ({ ok: true, lot: getLot(d.id) })),
    'lots:suggest': wrap((d: Req) => ({
      ok: true,
      ...suggestLots({ itemId: d.itemId, warehouseId: d.warehouseId, qty: d.qty }),
    })),
    'lots:trace': wrap((d: Req) => ({ ok: true, ...traceLot(d.lotId) })),
    'lots:setDocumentLots': wrap((d: Req) => ({
      ok: true,
      lots: setDocumentLots({ docType: d.docType, docId: d.docId, lines: d.lines }),
    })),
    'lots:forDocument': wrap((d: Req) => ({
      ok: true,
      lots: forDocument({ docType: d.docType, docId: d.docId }),
    })),
  }
}
