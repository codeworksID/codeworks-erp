/**
 * Electron-free inventory IPC handlers (plan todo 18).
 *
 * Mirrors the `auth-handler` pattern: the handler
 * translates a renderer `window.api` call into an inventory service
 * call and projects the result into the SHARED IPC response shape
 * declared in `src/shared/ipc.ts`. No `electron` import — tests call
 * these functions directly against a real `:memory:` DB.
 *
 * `created_by_user_id` is read from the active session in a later
 * wave (todo 25 AuthContext); V1 handlers accept it as an explicit
 * payload field (defaulting to `null` for the pre-auth window).
 */
import type {
  InventoryCreateItemRequest,
  InventoryCreateItemResponse,
  InventoryGetDefaultWarehouseRequest,
  InventoryGetDefaultWarehouseResponse,
  InventoryGetStockLevelRequest,
  InventoryGetStockLevelResponse,
  InventoryIssueStockRequest,
  InventoryIssueStockResponse,
  InventoryListItemsRequest,
  InventoryListItemsResponse,
  InventoryListStockLevelsRequest,
  InventoryListStockLevelsResponse,
  InventoryListStockMovementsRequest,
  InventoryListStockMovementsResponse,
  InventoryReceiveStockRequest,
  InventoryReceiveStockResponse,
  InventorySoftDeleteItemRequest,
  InventorySoftDeleteItemResponse,
  InventoryUpdateItemRequest,
  InventoryUpdateItemResponse,
} from '../../shared/ipc'
import {
  createItem,
  ensureDefaultWarehouse,
  getStockLevel,
  getStockMovements,
  InsufficientStockError,
  issueStock,
  listItemStockTotals,
  listItems,
  listStockLevels,
  receiveStock,
  softDeleteItem,
  updateItem,
} from '../inventory/service'
import { resolveInboundLots, resolveOutboundLots, StockLotError } from '../stock/lots'

/** Structured error envelope shared by the inventory handlers. */
export type InventoryError = {
  ok: false
  code:
    | 'INVENTORY_INSUFFICIENT_STOCK'
    | 'INVENTORY_INVALID_INPUT'
    | 'INVENTORY_ITEM_NOT_FOUND'
    | 'LOTS_NOT_TRACKED'
    | 'LOTS_NOT_ALLOWED'
    | 'LOTS_REQUIRED'
    | 'LOTS_QTY_MISMATCH'
    | 'LOTS_DUPLICATE'
    | 'SERIAL_QTY'
    | 'SERIAL_IN_STOCK'
    | 'LOT_DATE_MISMATCH'
    | 'LOT_NOT_FOUND'
    | 'LOT_INSUFFICIENT'
    | 'SERIALS_REQUIRED'
  message: string
}

export function handleInventoryListItems(
  request: InventoryListItemsRequest
): InventoryListItemsResponse {
  const items = listItems({
    ...(request.limit !== undefined ? { limit: request.limit } : {}),
    ...(request.offset !== undefined ? { offset: request.offset } : {}),
    ...(request.includeDeleted !== undefined ? { includeDeleted: request.includeDeleted } : {}),
  })
  return { ok: true, items }
}

export function handleInventoryCreateItem(
  request: InventoryCreateItemRequest
): InventoryCreateItemResponse | InventoryError {
  try {
    const item = createItem({
      ...(request.sku !== undefined ? { sku: request.sku } : {}),
      name: request.name,
      ...(request.uom !== undefined ? { uom: request.uom } : {}),
      ...(request.defaultCost !== undefined ? { defaultCost: request.defaultCost } : {}),
      ...(request.sellPrice !== undefined ? { sellPrice: request.sellPrice } : {}),
      ...(request.minQty !== undefined ? { minQty: request.minQty } : {}),
      ...efakturFields(request),
      createdByUserId: null,
    })
    return { ok: true, item }
  } catch (err) {
    if (
      err instanceof Error &&
      /already exists|unique|invalid_|item_has_stock_history/i.test(err.message)
    ) {
      return { ok: false, code: 'INVENTORY_INVALID_INPUT', message: err.message }
    }
    throw err
  }
}

export function handleInventoryUpdateItem(
  request: InventoryUpdateItemRequest
): InventoryUpdateItemResponse | InventoryError {
  try {
    const item = updateItem(request.id, {
      ...(request.sku !== undefined ? { sku: request.sku } : {}),
      ...(request.name !== undefined ? { name: request.name } : {}),
      ...(request.uom !== undefined ? { uom: request.uom } : {}),
      ...(request.defaultCost !== undefined ? { defaultCost: request.defaultCost } : {}),
      ...(request.sellPrice !== undefined ? { sellPrice: request.sellPrice } : {}),
      ...(request.minQty !== undefined ? { minQty: request.minQty } : {}),
      ...(request.isActive !== undefined ? { isActive: request.isActive } : {}),
      ...efakturFields(request),
    })
    return { ok: true, item }
  } catch (err) {
    if (
      err instanceof Error &&
      /already exists|unique|invalid_|item_has_stock_history/i.test(err.message)
    ) {
      return { ok: false, code: 'INVENTORY_INVALID_INPUT', message: err.message }
    }
    if (err instanceof Error && /item_not_found/i.test(err.message)) {
      return { ok: false, code: 'INVENTORY_ITEM_NOT_FOUND', message: err.message }
    }
    throw err
  }
}

/** The Coretax item fields present on a create / update request (null clears). */
function efakturFields(request: InventoryCreateItemRequest | InventoryUpdateItemRequest) {
  return {
    ...(request.efakturOpt !== undefined ? { efakturOpt: request.efakturOpt } : {}),
    ...(request.efakturCode !== undefined ? { efakturCode: request.efakturCode } : {}),
    ...(request.efakturUnit !== undefined ? { efakturUnit: request.efakturUnit } : {}),
    ...(request.itemType !== undefined ? { itemType: request.itemType } : {}),
    ...(request.expenseAccountId !== undefined
      ? { expenseAccountId: request.expenseAccountId }
      : {}),
    ...(request.barcode !== undefined ? { barcode: request.barcode } : {}),
  }
}

export function handleInventoryReceiveStock(
  request: InventoryReceiveStockRequest
): InventoryReceiveStockResponse | InventoryError {
  const warehouse = ensureDefaultWarehouse()
  const warehouseId = request.warehouseId || warehouse.id
  try {
    const lotAllocation = resolveInboundLots({
      itemId: request.itemId,
      warehouseId,
      qty: request.qty,
      ...(request.lots !== undefined ? { lots: request.lots } : {}),
    })
    receiveStock({
      itemId: request.itemId,
      warehouseId,
      qty: request.qty,
      ...(lotAllocation !== null ? { lotAllocation } : {}),
      ...(request.unitCost !== undefined ? { unitCost: request.unitCost } : {}),
      ...(request.refType !== undefined ? { refType: request.refType } : {}),
      ...(request.refId !== undefined ? { refId: request.refId } : {}),
      createdByUserId: null,
    })
    const level = getStockLevel(request.itemId, warehouseId)
    if (!level) {
      return { ok: false, code: 'INVENTORY_ITEM_NOT_FOUND', message: 'stock level not found' }
    }
    return { ok: true, level }
  } catch (err) {
    if (err instanceof StockLotError && isInventoryLotCode(err.code)) {
      return { ok: false, code: err.code, message: err.message }
    }
    if (err instanceof Error && /item_not_found/i.test(err.message)) {
      return { ok: false, code: 'INVENTORY_ITEM_NOT_FOUND', message: err.message }
    }
    throw err
  }
}

function isInventoryLotCode(
  code: StockLotError['code']
): code is Extract<InventoryError['code'], StockLotError['code']> {
  return code !== 'NOT_FOUND' && code !== 'TRACKING_NOT_STOCK' && code !== 'TRACKING_LOCKED'
}

export function handleInventoryIssueStock(
  request: InventoryIssueStockRequest
): InventoryIssueStockResponse | InventoryError {
  const warehouse = ensureDefaultWarehouse()
  const warehouseId = request.warehouseId || warehouse.id
  try {
    const lotAllocation = resolveOutboundLots({
      itemId: request.itemId,
      warehouseId,
      qty: request.qty,
      ...(request.lots !== undefined ? { lots: request.lots } : {}),
    })
    issueStock({
      itemId: request.itemId,
      warehouseId,
      qty: request.qty,
      ...(lotAllocation !== null ? { lotAllocation } : {}),
      ...(request.refType !== undefined ? { refType: request.refType } : {}),
      ...(request.refId !== undefined ? { refId: request.refId } : {}),
      createdByUserId: null,
    })
    const level = getStockLevel(request.itemId, warehouseId)
    if (!level) {
      return { ok: false, code: 'INVENTORY_ITEM_NOT_FOUND', message: 'stock level not found' }
    }
    return { ok: true, level }
  } catch (err) {
    if (err instanceof StockLotError && isInventoryLotCode(err.code)) {
      return { ok: false, code: err.code, message: err.message }
    }
    if (err instanceof InsufficientStockError) {
      return { ok: false, code: 'INVENTORY_INSUFFICIENT_STOCK', message: err.message }
    }
    if (err instanceof Error && /item_not_found/i.test(err.message)) {
      return { ok: false, code: 'INVENTORY_ITEM_NOT_FOUND', message: err.message }
    }
    throw err
  }
}

export function handleInventoryGetStockLevel(
  request: InventoryGetStockLevelRequest
): InventoryGetStockLevelResponse {
  const level = getStockLevel(request.itemId, request.warehouseId)
  return { ok: true, level }
}

export function handleInventoryListStockLevels(
  request: InventoryListStockLevelsRequest
): InventoryListStockLevelsResponse {
  const levels = listStockLevels(request.warehouseId)
  const totals = listItemStockTotals(request.warehouseId)
  return { ok: true, levels, totals }
}

export function handleInventoryListStockMovements(
  request: InventoryListStockMovementsRequest
): InventoryListStockMovementsResponse {
  const movements = getStockMovements(request.itemId, {
    ...(request.limit !== undefined ? { limit: request.limit } : {}),
  })
  return { ok: true, movements }
}

/**
 * Resolve the V1 default warehouse row id. Renderer needs this on
 * mount so the receive / issue forms always submit a valid id, never
 * the bare `MAIN` code (which fails the `stock_movements.warehouse_id`
 * FK constraint).
 */
export function handleInventoryGetDefaultWarehouse(
  _request: InventoryGetDefaultWarehouseRequest
): InventoryGetDefaultWarehouseResponse {
  const w = ensureDefaultWarehouse()
  return { ok: true, warehouse: { id: w.id, code: w.code, name: w.name } }
}

/**
 * `inventory:softDeleteItem` — stamps `deleted_at` on the item row.
 * Mirrors the masters `softDeleteCustomer` / `softDeleteSupplier`
 * pattern (see `src/main/masters/service.ts`). Already-deleted rows
 * and unknown ids both surface as `INVENTORY_ITEM_NOT_FOUND`.
 */
export function handleInventorySoftDeleteItem(
  request: InventorySoftDeleteItemRequest
): InventorySoftDeleteItemResponse | InventoryError {
  try {
    softDeleteItem(request.id)
    return { ok: true }
  } catch (err) {
    if (err instanceof Error && /item_not_found/i.test(err.message)) {
      return { ok: false, code: 'INVENTORY_ITEM_NOT_FOUND', message: err.message }
    }
    throw err
  }
}
