/**
 * Manufacturing screen helpers: the translated refusals of the `boms:` /
 * `workOrders:` channels (D13), the work-order status pill, the stock-item
 * list every picker needs and the small amount/qty draft helpers.
 *
 * Warehouses, the module-channel bridge and quantity parsing come from the
 * inventory helpers next door, so one rule lives in one place.
 */
import { Badge } from '@renderer/components/ui/badge'
import { useT } from '@renderer/i18n/LocaleProvider'
import { businessErrorMessage } from '@renderer/lib/businessErrors'
import { toDecimalSafe } from '@renderer/lib/format'
import type { ChannelTypes, InventoryItem } from '@shared/ipc'
import type { ModuleChannelName } from '@shared/ipc-modules'
import { useEffect, useState } from 'react'
import { moduleCall, parseQtyInput } from '../inventory/inventoryShared'

/** The success branch of a module channel response (`{ ok: true, ... }`). */
type OkOf<K extends ModuleChannelName> = Extract<ChannelTypes<K>['response'], { ok: true }>

export type WorkOrderSummary = OkOf<'workOrders:list'>['workOrders'][number]
export type WorkOrder = OkOf<'workOrders:get'>['workOrder']
export type WorkOrderMaterial = WorkOrder['materials'][number]
export type WorkOrderLot = WorkOrder['outputLots'][number]
export type BomSummary = OkOf<'boms:list'>['boms'][number]
export type Bom = OkOf<'boms:get'>['bom']
export type Explosion = Omit<OkOf<'boms:explode'>, 'ok'>
export type ExplosionLine = Explosion['lines'][number]
export type ProductionPlan = Omit<OkOf<'production:plan'>, 'ok'>
/** One "make" row of the production plan (an item with an active BOM). */
export type PlanMake = ProductionPlan['workOrders'][number]
/** One "buy" row of the production plan (a component to purchase). */
export type PlanBuy = ProductionPlan['purchases'][number]

export type WorkOrderStatus = 'draft' | 'completed' | 'void'

export const WORK_ORDER_STATUSES: readonly WorkOrderStatus[] = ['draft', 'completed', 'void']

/** `window.api.call` when the bridge exposes module channels, else null. */
export function manufacturingCall(): Window['api']['call'] | null {
  return moduleCall()
}

/**
 * The identifier a lot refusal carries: `lots_qty_mismatch: BRG-A` →
 * `BRG-A`. The main side always appends it after a colon; an unexpected
 * shape yields '' so the copy still reads as a sentence.
 */
function refusalDetail(message: string | undefined): string {
  const detail = /:\s*(\S+)\s*$/.exec(message ?? '')?.[1]
  return detail ?? ''
}

/**
 * Translated copy of a manufacturing refusal. Unknown codes fall back to
 * the shared business-error mapping, which echoes the server message.
 *
 * The `LOT_*` / `SERIAL_*` / `LOTS_*` codes reach these screens through
 * `workOrders:complete`: the lots the picker collected travel inline, so a
 * mismatch or a duplicate is an ordinary user mistake, not a bug.
 */
export function manufacturingErrorMessage(
  t: (key: string, vars?: Record<string, string | number>) => string,
  res: { code?: string | undefined; message?: string | undefined }
): string {
  const code = res.code ?? ''
  if (code === 'BOM_EXISTS') return t('manufacturing.err.bomExists')
  if (code === 'BOM_NOT_STOCK') return t('manufacturing.err.bomNotStock')
  if (code === 'BOM_DUPLICATE') return t('manufacturing.err.bomDuplicate')
  if (code === 'BOM_CYCLE') return t('manufacturing.err.bomCycle')
  if (code === 'BOM_TOO_DEEP') return t('manufacturing.err.bomTooDeep')
  if (code === 'BOM_IN_USE') return t('manufacturing.err.bomInUse')
  if (code === 'NO_ACTIVE_BOM') return t('manufacturing.err.noActiveBom')
  if (code === 'WORK_ORDER_NOT_DRAFT') return t('manufacturing.err.notDraft')
  if (code === 'WORK_ORDER_NOT_COMPLETED') return t('manufacturing.err.notCompleted')
  if (code === 'WORK_ORDER_MATERIAL_UNKNOWN') return t('manufacturing.err.materialUnknown')
  if (code === 'INSUFFICIENT_STOCK') return t('manufacturing.err.insufficientStock')
  if (code === 'NOT_BUILT') return t('manufacturing.err.notBuilt')
  if (code === 'ACCOUNT_INVALID') return t('manufacturing.err.accountInvalid')
  if (code === 'LOTS_REQUIRED') return t('manufacturing.err.lotsRequired')
  if (code === 'SERIALS_REQUIRED') return t('manufacturing.err.serialsRequired')
  if (code === 'LOTS_DUPLICATE')
    return t('manufacturing.err.lotsDuplicate', { lotNo: refusalDetail(res.message) })
  if (code === 'LOTS_QTY_MISMATCH')
    return t('manufacturing.err.lotsQtyMismatch', { sku: refusalDetail(res.message) })
  if (code === 'LOTS_NOT_TRACKED')
    return t('manufacturing.err.lotsNotTracked', { sku: refusalDetail(res.message) })
  if (code === 'LOTS_NOT_ALLOWED')
    return t('manufacturing.err.lotsNotAllowed', { sku: refusalDetail(res.message) })
  if (code === 'SERIAL_QTY')
    return t('manufacturing.err.serialQty', { sku: refusalDetail(res.message) })
  if (code === 'SERIAL_IN_STOCK')
    return t('manufacturing.err.serialInStock', { lotNo: refusalDetail(res.message) })
  if (code === 'LOT_DATE_MISMATCH')
    return t('manufacturing.err.lotDateMismatch', { lotNo: refusalDetail(res.message) })
  if (code === 'LOT_INSUFFICIENT')
    return t('manufacturing.err.lotInsufficient', { lotNo: refusalDetail(res.message) })
  if (code === 'LOT_NOT_FOUND')
    return t('manufacturing.err.lotNotFound', { lotNo: refusalDetail(res.message) })
  if (code === 'NOT_FOUND') return t('manufacturing.err.notFound')
  if (code === 'PERIOD_CLOSED') return t('errors.periodClosed')
  return businessErrorMessage(t, res)
}

/** True when a refusal means "pick the lots for this line". */
export function isLotsRequiredCode(code: string | undefined): boolean {
  return code === 'LOTS_REQUIRED' || code === 'SERIALS_REQUIRED'
}

/** The lot tracking the picker needs: 'serial' for serial refusals. */
export function lotsRequiredTracking(code: string | undefined): 'batch' | 'serial' {
  return code === 'SERIALS_REQUIRED' ? 'serial' : 'batch'
}

/** The sku a lot refusal names (`lots_required: <sku>`), else ''. */
export function lotsRequiredSku(message: string | undefined): string {
  const m = /^(?:lots_required|serials_required):\s*(.+)$/.exec(message ?? '')
  return (m?.[1] ?? '').trim()
}

const STATUS_VARIANT: Record<WorkOrderStatus, 'outline' | 'success' | 'destructive'> = {
  draft: 'outline',
  completed: 'success',
  void: 'destructive',
}

/** The coloured pill of a work-order status. */
export function WorkOrderStatusBadge({ status }: { status: WorkOrderStatus }) {
  const t = useT()
  return (
    <Badge variant={STATUS_VARIANT[status]} data-testid={`work-order-status-${status}`}>
      {t(`manufacturing.workOrders.status.${status}`)}
    </Badge>
  )
}

/**
 * Stock items for the pickers (`inventory:listItems`). Service items are
 * dropped: a bill of materials and its components are always stock items.
 */
export function useStockItems(): { items: InventoryItem[]; loading: boolean } {
  const [items, setItems] = useState<InventoryItem[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await window.api?.listInventoryItems({})
        if (cancelled) return
        if (res?.ok) setItems(res.items.filter((i) => i.itemType !== 'service'))
      } catch {
        // An unavailable item list only leaves the pickers empty.
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  return { items, loading }
}

/** A strictly positive quantity draft ('' and invalid text stay invalid). */
export function positiveQty(raw: string): string | null {
  const parsed = parseQtyInput(raw)
  if (parsed === null) return null
  return toDecimalSafe(parsed).gt(0) ? parsed : null
}

/** A non-negative quantity draft ('' counts as invalid). */
export function nonNegativeQty(raw: string): string | null {
  const parsed = parseQtyInput(raw)
  if (parsed === null) return null
  return toDecimalSafe(parsed).gte(0) ? parsed : null
}

/** A non-negative money draft typed in any of the locale formats. */
export function nonNegativeAmount(raw: string): string | null {
  const s = raw
    .trim()
    .replace(/\s+/g, '')
    .replace(/[^0-9.,-]/g, '')
  if (s === '') return '0'
  const normalised = s.replace(',', '.')
  if (!/^\d{1,15}(\.\d{1,10})?$/.test(normalised)) return null
  return toDecimalSafe(normalised).gte(0) ? normalised : null
}
