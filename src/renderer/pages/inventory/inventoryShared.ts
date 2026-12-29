/**
 * Inventory screen helpers: warehouse loading, document links for stock
 * movements, translated movement / error labels and decimal helpers.
 */

import { useOptionalLocale } from '@renderer/i18n/LocaleProvider'
import { businessErrorMessage } from '@renderer/lib/businessErrors'
import type { RouteKey } from '@renderer/router'
import { localizeWarehouseLabel, localizeWarehouseName } from '@shared/defaultNames'
import Decimal from 'decimal.js'
import { useCallback, useEffect, useMemo, useState } from 'react'

type T = (key: string, vars?: Record<string, string | number>) => string

export interface WarehouseOption {
  id: string
  code: string
  name: string
  isDefault: boolean
  isSystem: boolean
}

/**
 * The default warehouse (code MAIN) shown in the UI language while it
 * still has its seeded name; renamed warehouses are shown as typed.
 */
export function useLocalizedWarehouses<W extends { code: string; name: string }>(list: W[]): W[] {
  const locale = useOptionalLocale()?.locale ?? 'id'
  return useMemo(
    () => list.map((w) => ({ ...w, name: localizeWarehouseName(w.code, w.name, locale) })),
    [list, locale]
  )
}

/** Display a warehouse name taken from a document (default warehouse → UI language). */
export function useWarehouseLabel(): (name: string) => string {
  const locale = useOptionalLocale()?.locale ?? 'id'
  return useCallback((name: string) => localizeWarehouseLabel(name, locale), [locale])
}

/**
 * Warehouses via inventory:listWarehouses, falling back to the default
 * warehouse (inventory:getDefaultWarehouse) on older mains / failures.
 */
export function useWarehouses(): {
  warehouses: WarehouseOption[]
  defaultId: string
  loading: boolean
  reload: () => Promise<void>
} {
  const [rawWarehouses, setWarehouses] = useState<WarehouseOption[]>([])
  const warehouses = useLocalizedWarehouses(rawWarehouses)
  const [loading, setLoading] = useState(true)

  const reload = useCallback(async () => {
    setLoading(true)
    try {
      const res = await window.api.listWarehouses({})
      if (res?.ok && Array.isArray(res.warehouses) && res.warehouses.length > 0) {
        setWarehouses(res.warehouses)
        return
      }
      throw new Error('no_warehouses')
    } catch {
      try {
        const res = await window.api.getDefaultWarehouse({})
        setWarehouses([{ ...res.warehouse, isDefault: true, isSystem: true }])
      } catch {
        setWarehouses([])
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  const defaultId = warehouses.find((w) => w.isDefault)?.id ?? warehouses[0]?.id ?? ''
  return { warehouses, defaultId, loading, reload }
}

export function warehouseLabel(w: { code: string; name: string }): string {
  return `${w.code} · ${w.name}`
}

/** Detail route for a document link type (stock card / GL rows). */
export function docRouteFor(
  linkType: string | null
): Extract<
  RouteKey,
  | 'invoiceDetail'
  | 'billDetail'
  | 'creditNoteDetail'
  | 'debitNoteDetail'
  | 'orderDetail'
  | 'quoteDetail'
  | 'poDetail'
> | null {
  switch (linkType) {
    case 'sales_invoice':
      return 'invoiceDetail'
    case 'vendor_bill':
      return 'billDetail'
    case 'sales_credit_note':
      return 'creditNoteDetail'
    case 'purchase_debit_note':
      return 'debitNoteDetail'
    case 'sales_order':
      return 'orderDetail'
    case 'sales_quote':
      return 'quoteDetail'
    case 'purchase_order':
      return 'poDetail'
    default:
      return null
  }
}

/** Translated label for a stock movement's ref type. */
export function movementTypeLabel(t: T, refType: string | null): string {
  const base = refType?.endsWith('_void') ? refType.slice(0, -5) : refType
  const voided = refType?.endsWith('_void') ?? false
  let label: string
  switch (base) {
    case 'sales_invoice':
      label = t('inventory.move.salesInvoice')
      break
    case 'vendor_bill':
      label = t('inventory.move.vendorBill')
      break
    case 'sales_credit_note':
      label = t('inventory.move.salesReturn')
      break
    case 'purchase_debit_note':
      label = t('inventory.move.purchaseReturn')
      break
    case 'stock_adjustment':
      label = t('inventory.move.adjustment')
      break
    case 'stock_transfer':
      label = t('inventory.move.transfer')
      break
    case 'goods_receipt':
      label = t('inventory.move.goodsReceipt')
      break
    case 'delivery_order':
      label = t('inventory.move.deliveryOrder')
      break
    case 'work_order':
      label = t('inventory.move.workOrder')
      break
    case 'project_cost':
      label = t('inventory.move.projectCost')
      break
    case 'landed_cost':
      label = t('inventory.move.landedCost')
      break
    case 'receipt':
    case 'manual_receipt':
      label = t('inventory.move.receive')
      break
    case 'issue':
    case 'manual_issue':
      label = t('inventory.move.issue')
      break
    case null:
    case undefined:
    case '':
    case 'manual':
    case 'stock_movement':
      label = t('inventory.move.manual')
      break
    default:
      // A kind this version does not know: never show its internal name.
      label = t('inventory.move.other')
  }
  return voided ? t('inventory.move.voided', { label }) : label
}

/** Map inventory / B2 error envelopes to translated copy. */
export function inventoryErrorMessage(
  t: T,
  res: { code?: string | undefined; message?: string | undefined }
): string {
  const msg = res.message ?? ''
  const code = res.code ?? ''
  if (/insufficient/i.test(msg) || code.endsWith('INSUFFICIENT_STOCK')) {
    return t('inventory.err.insufficient')
  }
  if (msg.startsWith('warehouse_code_exists') || code === 'INVENTORY_DUPLICATE_CODE') {
    return t('inventory.err.duplicateWarehouseCode')
  }
  if (msg.startsWith('invalid_warehouse_code')) return t('inventory.err.invalidWarehouseCode')
  if (msg.startsWith('main_warehouse_code_is_fixed')) return t('inventory.err.mainCodeFixed')
  if (msg.startsWith('default_warehouse_required')) return t('inventory.err.defaultRequired')
  if (msg.startsWith('transfer_same_warehouse')) return t('inventory.err.sameWarehouse')
  if (msg.startsWith('duplicate_item_in_lines')) return t('inventory.err.duplicateItem')
  if (msg.includes('has_no_lines')) return t('inventory.err.noLines')
  if (code === 'INVENTORY_INVALID_STATUS' || msg.includes('not_draft')) {
    return t('inventory.err.notDraft')
  }
  return businessErrorMessage(t, res)
}

export function dec(v: string | null | undefined): Decimal {
  try {
    return new Decimal(v === null || v === undefined || v === '' ? '0' : v)
  } catch {
    return new Decimal(0)
  }
}

/** Lot expiry statuses coming from `lots:list` / `lots:get` (D7/D9). */
export type LotStatus = 'expired' | 'expiring' | 'ok'

/**
 * `window.api.call` when the exposed bridge has module channels, else null.
 * Older preloads (and isolated component tests that build a small api
 * double) do not define it; callers then keep their defaults instead of
 * throwing. Same convention as `NotificationsBell`'s `api?.listNotifications`.
 */
export function moduleCall(): Window['api']['call'] | null {
  const api = window.api as Window['api'] | undefined
  return typeof api?.call === 'function' ? api.call : null
}

/** Badge tone of a lot status: expired = red, expiring = amber, ok = neutral. */
export const LOT_STATUS_TONE: Record<LotStatus, 'destructive' | 'warning' | 'outline'> = {
  expired: 'destructive',
  expiring: 'warning',
  ok: 'outline',
}

/** Translated label of a lot status. */
export function lotStatusLabel(t: T, status: LotStatus): string {
  return t(`stock.lots.status.${status}`)
}

/** Valid non-negative quantity typed by a user ("1,5" accepted). */
export function parseQtyInput(raw: string): string | null {
  const s = raw.trim().replace(',', '.')
  if (!/^\d{1,12}(\.\d{1,4})?$/.test(s)) return null
  return new Decimal(s).toFixed()
}
