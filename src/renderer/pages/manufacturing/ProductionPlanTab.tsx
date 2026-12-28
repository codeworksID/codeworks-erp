/**
 * ProductionPlanTab — what to make and what to buy for one warehouse (D12).
 *
 * Reads `production:plan` for the picked warehouse (the default one when
 * nothing is picked) with the two demand switches, then turns the picked
 * rows into documents:
 *   - "make" rows  → `production:createWorkOrders` (drafts, one per row)
 *   - "buy" rows   → `reorder:createPurchaseOrders` (draft purchase orders)
 *
 * A buy row without a supplier cannot be picked, exactly like the reorder
 * suggestions it shares the channel with. Every refusal (`NO_ACTIVE_BOM`,
 * `NOT_FOUND`, …) goes through the shared manufacturing error copy.
 */

import { DataTable } from '@renderer/components/DataTable'
import { Button } from '@renderer/components/ui/button'
import { Combobox } from '@renderer/components/ui/combobox'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { plainError } from '@renderer/lib/plainError'
import { todayInput, toEpoch } from '@renderer/pages/commerce/kit'
import { Field, QtyCell } from '@renderer/pages/shared/Field'
import { useOptionalRoute } from '@renderer/router'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import { AlertTriangle, Factory, RefreshCw, ShoppingCart } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useWarehouses, warehouseLabel } from '../inventory/inventoryShared'
import {
  manufacturingCall,
  manufacturingErrorMessage,
  type PlanBuy,
  type PlanMake,
  positiveQty,
} from './manufacturingShared'

/** A "make" row as the table renders it: the plan line plus its draft state. */
export interface PlanMakeRow extends PlanMake {
  checked: boolean
  /** Quantity the operator will produce (starts at the suggested one). */
  qty: string
}

/** A "buy" row: the plan line plus its draft state and supplier choice. */
export interface PlanBuyRow extends PlanBuy {
  checked: boolean
  qty: string
  /** Supplier chosen for this row ('' = none yet). */
  supplierId: string
  /** Derived: the stored supplier is gone from the supplier list. */
  supplierMissing: boolean
}

interface SupplierOption {
  id: string
  name: string
  code: string
}

/** A buy row can only be picked once it has a supplier that still exists. */
export function canBuy(row: Pick<PlanBuyRow, 'supplierId' | 'supplierMissing'>): boolean {
  return row.supplierId !== '' && !row.supplierMissing
}

export function ProductionPlanTab() {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const route = useOptionalRoute()
  const { warehouses } = useWarehouses()
  const [warehouseId, setWarehouseId] = useState('')
  const [includeSalesOrders, setIncludeSalesOrders] = useState(true)
  const [includeReorder, setIncludeReorder] = useState(true)
  const [makeRows, setMakeRows] = useState<PlanMakeRow[]>([])
  const [buyRows, setBuyRows] = useState<PlanBuyRow[]>([])
  /** The warehouse the last answer was computed for (the create target). */
  const [planWarehouseId, setPlanWarehouseId] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [creating, setCreating] = useState<'workOrders' | 'purchaseOrders' | null>(null)
  const [suppliers, setSuppliers] = useState<SupplierOption[]>([])
  const [suppliersReady, setSuppliersReady] = useState(false)
  // Responses from an older filter are ignored once a newer request starts.
  const loadSeq = useRef(0)

  // The supplier list of the buy-row pickers. A bridge without it (older
  // preload, isolated component test) just leaves the pickers empty.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await window.api?.listSuppliers({})
        if (cancelled || !res?.ok) return
        setSuppliers(res.suppliers)
      } catch {
        // No supplier list: the pickers stay empty.
      } finally {
        if (!cancelled) setSuppliersReady(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    setError(null)
    const call = manufacturingCall()
    if (!call) {
      setMakeRows([])
      setBuyRows([])
      setError(t('manufacturing.plan.unavailable'))
      if (seq === loadSeq.current) setLoading(false)
      return
    }
    const request = {
      ...(warehouseId === '' ? {} : { warehouseId }),
      includeSalesOrders,
      includeReorder,
    }
    try {
      const res = await call('production:plan', request)
      if (seq !== loadSeq.current) return
      if (!res.ok) {
        setMakeRows([])
        setBuyRows([])
        setError(manufacturingErrorMessage(t, res))
        return
      }
      setPlanWarehouseId(res.warehouseId)
      setMakeRows(res.workOrders.map((row) => ({ ...row, checked: false, qty: row.suggestedQty })))
      setBuyRows(
        res.purchases.map((row) => ({
          ...row,
          checked: false,
          qty: row.suggestedQty,
          supplierId: row.supplierId ?? '',
          supplierMissing: false,
        }))
      )
    } catch (err) {
      if (seq !== loadSeq.current) return
      setMakeRows([])
      setBuyRows([])
      setError(plainError(err))
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [includeReorder, includeSalesOrders, t, warehouseId])

  useEffect(() => {
    void load()
    return () => {
      loadSeq.current += 1
    }
  }, [load])

  // A supplier the plan suggested may have been soft-deleted since. Derived,
  // never stored: it only turns true once the list really arrived.
  const supplierIds = useMemo(() => new Set(suppliers.map((s) => s.id)), [suppliers])
  const viewBuyRows = useMemo<PlanBuyRow[]>(
    () =>
      buyRows.map((row) => ({
        ...row,
        supplierMissing:
          suppliersReady && row.supplierId !== '' && !supplierIds.has(row.supplierId),
      })),
    [buyRows, supplierIds, suppliersReady]
  )

  const supplierOptions = useMemo(
    () => suppliers.map((s) => ({ value: s.id, label: s.name, description: s.code })),
    [suppliers]
  )

  const patchMake = useCallback((itemId: string, patch: Partial<PlanMakeRow>) => {
    setMakeRows((prev) => prev.map((r) => (r.itemId === itemId ? { ...r, ...patch } : r)))
  }, [])

  const patchBuy = useCallback((itemId: string, patch: Partial<PlanBuyRow>) => {
    setBuyRows((prev) => prev.map((r) => (r.itemId === itemId ? { ...r, ...patch } : r)))
  }, [])

  const pickedMake = makeRows.filter((r) => r.checked)
  const pickableBuy = viewBuyRows.filter(canBuy)
  const pickedBuy = pickableBuy.filter((r) => r.checked)
  const allMakePicked = makeRows.length > 0 && makeRows.every((r) => r.checked)
  const allBuyPicked = pickableBuy.length > 0 && pickableBuy.every((r) => r.checked)

  const toggleAllMake = useCallback(() => {
    setMakeRows((prev) => prev.map((r) => ({ ...r, checked: !allMakePicked })))
  }, [allMakePicked])

  const toggleAllBuy = useCallback(() => {
    const keys = new Set(pickableBuy.map((r) => r.itemId))
    setBuyRows((prev) =>
      prev.map((r) => (keys.has(r.itemId) ? { ...r, checked: !allBuyPicked } : r))
    )
  }, [allBuyPicked, pickableBuy])

  /** Refuse before the call when a picked quantity cannot be produced. */
  const hasInvalidQty = useCallback(
    (rows: { sku: string; itemName: string; qty: string }[]): boolean => {
      const invalid = rows.find((r) => positiveQty(r.qty) === null)
      if (!invalid) return false
      toast?.({
        title: t('manufacturing.plan.invalidQty'),
        description: `${invalid.sku} · ${invalid.itemName}`,
        variant: 'destructive',
      })
      return true
    },
    [t, toast]
  )

  const createWorkOrders = useCallback(async () => {
    const call = manufacturingCall()
    if (creating !== null || !call) return
    if (pickedMake.length === 0) {
      toast?.({ title: t('manufacturing.plan.noMakeSelected'), variant: 'destructive' })
      return
    }
    if (hasInvalidQty(pickedMake)) return
    setCreating('workOrders')
    try {
      const res = await call('production:createWorkOrders', {
        warehouseId: planWarehouseId || warehouseId,
        issuedAtUtc: toEpoch(todayInput()),
        lines: pickedMake.map((r) => ({
          itemId: r.itemId,
          qty: positiveQty(r.qty) ?? r.qty,
        })),
      })
      if (!res.ok) {
        toast?.({
          title: t('manufacturing.plan.workOrdersCreateFailed'),
          description: manufacturingErrorMessage(t, res),
          variant: 'destructive',
        })
        return
      }
      // The drafts live on the work-orders tab of this same page.
      toast?.({
        title: t('manufacturing.plan.workOrdersCreated', { count: res.workOrderIds.length }),
        description: (
          <button
            type="button"
            className="text-left font-medium text-primary underline underline-offset-4"
            onClick={() => route?.navigate('manufacturing', { tab: 'workOrders' })}
            data-testid="production-plan-work-orders-link"
          >
            {t('manufacturing.plan.openWorkOrders')}
          </button>
        ),
      })
      await load()
    } catch (err) {
      toast?.({
        title: t('manufacturing.plan.workOrdersCreateFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setCreating(null)
    }
  }, [creating, hasInvalidQty, load, pickedMake, planWarehouseId, route, t, toast, warehouseId])

  const createPurchaseOrders = useCallback(async () => {
    const call = manufacturingCall()
    if (creating !== null || !call) return
    if (pickedBuy.length === 0) {
      toast?.({ title: t('manufacturing.plan.noBuySelected'), variant: 'destructive' })
      return
    }
    if (hasInvalidQty(pickedBuy)) return
    setCreating('purchaseOrders')
    try {
      const target = planWarehouseId || warehouseId
      const res = await call('reorder:createPurchaseOrders', {
        lines: pickedBuy.map((r) => ({
          itemId: r.itemId,
          warehouseId: target,
          qty: positiveQty(r.qty) ?? r.qty,
          supplierId: r.supplierId,
        })),
      })
      if (!res.ok) {
        toast?.({
          title: t('manufacturing.plan.purchaseOrdersCreateFailed'),
          description: manufacturingErrorMessage(t, res),
          variant: 'destructive',
        })
        return
      }
      // One toast per new draft PO so each links to its own detail page.
      for (const id of res.purchaseOrderIds) {
        toast?.({
          title: t('manufacturing.plan.purchaseOrderCreated'),
          description: (
            <button
              type="button"
              className="text-left font-medium text-primary underline underline-offset-4"
              onClick={() => route?.navigate('poDetail', { id })}
              data-testid={`production-plan-po-link-${id}`}
            >
              {t('manufacturing.plan.openPurchaseOrder')}
            </button>
          ),
        })
      }
      await load()
    } catch (err) {
      toast?.({
        title: t('manufacturing.plan.purchaseOrdersCreateFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setCreating(null)
    }
  }, [creating, hasInvalidQty, load, pickedBuy, planWarehouseId, route, t, toast, warehouseId])

  const makeColumns = useMemo(() => {
    const helper = legacyCreateColumnHelper<PlanMakeRow & RowData>()
    return [
      helper.display({
        id: 'pick',
        // The select-all control lives in the section header: a checkbox
        // inside the header's sort button would nest interactive elements.
        header: () => <span className="sr-only">{t('manufacturing.plan.pick')}</span>,
        size: 44,
        cell: (info) => {
          const row = info.row.original
          return (
            <input
              type="checkbox"
              className="size-4 accent-primary"
              checked={row.checked}
              onChange={(e) => patchMake(row.itemId, { checked: e.target.checked })}
              aria-label={`${row.sku} ${row.itemName}`}
              data-testid={`production-plan-make-pick-${row.itemId}`}
            />
          )
        },
      }),
      helper.accessor('sku', {
        header: t('manufacturing.plan.colItem'),
        cell: (info) => (
          <span className="min-w-0">
            <span className="block truncate">{info.row.original.itemName}</span>
            <span className="block font-mono text-xs text-muted-foreground">{info.getValue()}</span>
          </span>
        ),
      }),
      helper.accessor('level', {
        header: t('manufacturing.plan.colLevel'),
        size: 100,
        meta: { align: 'right' },
      }),
      helper.accessor('onHand', {
        header: t('manufacturing.plan.colOnHand'),
        size: 130,
        meta: { align: 'right' },
        cell: (info) => <QtyCell value={info.getValue()} />,
      }),
      helper.accessor('openWorkOrders', {
        header: t('manufacturing.plan.colOpenWorkOrders'),
        size: 150,
        meta: { align: 'right' },
        cell: (info) => <QtyCell value={info.getValue()} />,
      }),
      helper.accessor('reserved', {
        header: t('manufacturing.plan.colReserved'),
        size: 130,
        meta: { align: 'right' },
        cell: (info) => <QtyCell value={info.getValue()} />,
      }),
      helper.accessor('salesOrderDemand', {
        header: t('manufacturing.plan.colSalesDemand'),
        size: 150,
        meta: { align: 'right' },
        cell: (info) => <QtyCell value={info.getValue()} />,
      }),
      helper.accessor('dependentDemand', {
        header: t('manufacturing.plan.colDependentDemand'),
        size: 150,
        meta: { align: 'right' },
        cell: (info) => <QtyCell value={info.getValue()} />,
      }),
      helper.accessor('qty', {
        header: t('manufacturing.plan.makeQty'),
        size: 110,
        meta: { align: 'right' },
        cell: (info) => {
          const row = info.row.original
          const invalid = positiveQty(row.qty) === null
          return (
            <div className="flex flex-col gap-1">
              <Input
                value={row.qty}
                onChange={(e) => patchMake(row.itemId, { qty: e.target.value })}
                inputMode="decimal"
                className="h-8 text-right tabular-nums"
                aria-label={t('manufacturing.plan.makeQty')}
                aria-invalid={invalid || undefined}
                data-testid={`production-plan-make-qty-${row.itemId}`}
              />
              {invalid && (
                <span
                  className="text-xs text-destructive"
                  data-testid="production-plan-qty-invalid"
                >
                  {t('manufacturing.plan.qtyInvalid')}
                </span>
              )}
            </div>
          )
        },
      }),
    ]
  }, [patchMake, t])

  const buyColumns = useMemo(() => {
    const helper = legacyCreateColumnHelper<PlanBuyRow & RowData>()
    return [
      helper.display({
        id: 'pick',
        header: () => <span className="sr-only">{t('manufacturing.plan.pick')}</span>,
        size: 44,
        cell: (info) => {
          const row = info.row.original
          const pickable = canBuy(row)
          return (
            <input
              type="checkbox"
              className="size-4 accent-primary disabled:cursor-not-allowed"
              // A row that lost its supplier shows unchecked while its stored
              // choice stays, so re-picking a supplier restores it.
              checked={pickable && row.checked}
              disabled={!pickable}
              onChange={(e) => patchBuy(row.itemId, { checked: e.target.checked })}
              aria-label={`${row.sku} ${row.itemName}`}
              data-testid={`production-plan-buy-pick-${row.itemId}`}
            />
          )
        },
      }),
      helper.accessor('sku', {
        header: t('manufacturing.plan.colItem'),
        cell: (info) => (
          <span className="min-w-0">
            <span className="block truncate">{info.row.original.itemName}</span>
            <span className="block font-mono text-xs text-muted-foreground">{info.getValue()}</span>
          </span>
        ),
      }),
      helper.accessor('onHand', {
        header: t('manufacturing.plan.colOnHand'),
        size: 130,
        meta: { align: 'right' },
        cell: (info) => <QtyCell value={info.getValue()} />,
      }),
      helper.accessor('onOrder', {
        header: t('manufacturing.plan.colOnOrder'),
        size: 130,
        meta: { align: 'right' },
        cell: (info) => <QtyCell value={info.getValue()} />,
      }),
      helper.accessor('reserved', {
        header: t('manufacturing.plan.colReserved'),
        size: 130,
        meta: { align: 'right' },
        cell: (info) => <QtyCell value={info.getValue()} />,
      }),
      helper.accessor('dependentDemand', {
        header: t('manufacturing.plan.colDependentDemand'),
        size: 150,
        meta: { align: 'right' },
        cell: (info) => <QtyCell value={info.getValue()} />,
      }),
      helper.accessor('qty', {
        header: t('manufacturing.plan.buyQty'),
        size: 110,
        meta: { align: 'right' },
        cell: (info) => {
          const row = info.row.original
          const invalid = positiveQty(row.qty) === null
          return (
            <div className="flex flex-col gap-1">
              <Input
                value={row.qty}
                onChange={(e) => patchBuy(row.itemId, { qty: e.target.value })}
                inputMode="decimal"
                className="h-8 text-right tabular-nums"
                aria-label={t('manufacturing.plan.buyQty')}
                aria-invalid={invalid || undefined}
                data-testid={`production-plan-buy-qty-${row.itemId}`}
              />
              {invalid && (
                <span
                  className="text-xs text-destructive"
                  data-testid="production-plan-qty-invalid"
                >
                  {t('manufacturing.plan.qtyInvalid')}
                </span>
              )}
            </div>
          )
        },
      }),
      helper.accessor('supplierId', {
        header: t('manufacturing.plan.colSupplier'),
        cell: (info) => {
          const row = info.row.original
          const value = row.supplierMissing ? '' : row.supplierId
          return (
            <div className="flex min-w-[10rem] flex-col gap-1">
              <Combobox
                options={supplierOptions}
                value={value || null}
                onChange={(v) => patchBuy(row.itemId, { supplierId: v })}
                placeholder={t('manufacturing.plan.supplierNone')}
                clearable
                className="h-8"
                aria-label={`${t('manufacturing.plan.colSupplier')} ${row.sku}`}
                testId={`production-plan-buy-supplier-${row.itemId}`}
              />
              {row.supplierMissing && (
                <span className="flex items-center gap-1 text-xs text-destructive">
                  <AlertTriangle className="size-3 shrink-0" aria-hidden />
                  {t('manufacturing.plan.supplierGone')}
                </span>
              )}
            </div>
          )
        },
      }),
    ]
  }, [patchBuy, supplierOptions, t])

  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-4"
      data-testid="manufacturing-tab-content-plan"
    >
      <div className="flex flex-wrap items-end gap-3">
        <Field label={t('manufacturing.plan.warehouse')} className="w-56">
          {(props) => (
            <Select
              value={warehouseId === '' ? 'default' : warehouseId}
              onValueChange={(value) => setWarehouseId(value === 'default' ? '' : value)}
            >
              <SelectTrigger id={props.id} data-testid="production-plan-warehouse">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="default">{t('manufacturing.plan.defaultWarehouse')}</SelectItem>
                {warehouses.map((w) => (
                  <SelectItem key={w.id} value={w.id}>
                    {warehouseLabel(w)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
        <label className="flex h-9 items-center gap-2 text-sm text-muted-foreground">
          <input
            type="checkbox"
            role="switch"
            aria-checked={includeSalesOrders}
            checked={includeSalesOrders}
            onChange={(e) => setIncludeSalesOrders(e.target.checked)}
            className="size-4 accent-primary"
            data-testid="production-plan-include-sales-orders"
          />
          {t('manufacturing.plan.includeSalesOrders')}
        </label>
        <label className="flex h-9 items-center gap-2 text-sm text-muted-foreground">
          <input
            type="checkbox"
            role="switch"
            aria-checked={includeReorder}
            checked={includeReorder}
            onChange={(e) => setIncludeReorder(e.target.checked)}
            className="size-4 accent-primary"
            data-testid="production-plan-include-reorder"
          />
          {t('manufacturing.plan.includeReorder')}
        </label>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void load()}
            disabled={loading}
            data-testid="production-plan-reload"
          >
            <RefreshCw className="size-4" aria-hidden />
            {t('manufacturing.reload')}
          </Button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
          data-testid="production-plan-error"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}

      {/* A failed read shows the banner only: the tables would otherwise claim
          there is nothing to make or buy, contradicting the error. */}
      {!error && (
        <>
          <section className="flex min-h-0 flex-col gap-2" data-testid="production-plan-make">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="flex items-center gap-1.5 text-sm font-semibold">
                <Factory className="size-4 text-muted-foreground" aria-hidden />
                {t('manufacturing.plan.makeTitle')}
                <span className="ml-2 text-xs font-normal text-muted-foreground">
                  {t('manufacturing.plan.selectedCount', { count: pickedMake.length })}
                </span>
              </h2>
              <div className="flex items-center gap-2">
                <label className="flex h-8 items-center gap-2 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    className="size-4 accent-primary"
                    checked={allMakePicked}
                    disabled={makeRows.length === 0}
                    onChange={toggleAllMake}
                    aria-label={t('manufacturing.plan.selectAllMake')}
                    data-testid="production-plan-make-select-all"
                  />
                  {t('manufacturing.plan.selectAllMake')}
                </label>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void createWorkOrders()}
                  disabled={creating !== null || loading}
                  data-testid="production-plan-create-work-orders"
                >
                  <Factory className="size-4" aria-hidden />
                  {t('manufacturing.plan.createWorkOrders')}
                </Button>
              </div>
            </div>
            <DataTable
              columns={makeColumns}
              data={makeRows}
              loading={loading}
              showFilter={false}
              showFooter={false}
              minHeight={120}
              maxHeight="22rem"
              ariaLabel={t('manufacturing.plan.makeTitle')}
              emptyState={t('manufacturing.plan.makeEmpty')}
              emptyDescription={t('manufacturing.plan.makeEmptyBody')}
            />
          </section>

          <section className="flex min-h-0 flex-col gap-2" data-testid="production-plan-buy">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="flex items-center gap-1.5 text-sm font-semibold">
                <ShoppingCart className="size-4 text-muted-foreground" aria-hidden />
                {t('manufacturing.plan.buyTitle')}
                <span className="ml-2 text-xs font-normal text-muted-foreground">
                  {t('manufacturing.plan.selectedCount', { count: pickedBuy.length })}
                </span>
              </h2>
              <div className="flex items-center gap-2">
                <label className="flex h-8 items-center gap-2 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    className="size-4 accent-primary"
                    checked={allBuyPicked}
                    disabled={pickableBuy.length === 0}
                    onChange={toggleAllBuy}
                    aria-label={t('manufacturing.plan.selectAllBuy')}
                    data-testid="production-plan-buy-select-all"
                  />
                  {t('manufacturing.plan.selectAllBuy')}
                </label>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void createPurchaseOrders()}
                  disabled={creating !== null || loading}
                  data-testid="production-plan-create-purchase-orders"
                >
                  <ShoppingCart className="size-4" aria-hidden />
                  {t('manufacturing.plan.createPurchaseOrders')}
                </Button>
              </div>
            </div>
            <DataTable
              columns={buyColumns}
              data={viewBuyRows}
              loading={loading}
              showFilter={false}
              showFooter={false}
              minHeight={120}
              maxHeight="22rem"
              ariaLabel={t('manufacturing.plan.buyTitle')}
              emptyState={t('manufacturing.plan.buyEmpty')}
              emptyDescription={t('manufacturing.plan.buyEmptyBody')}
            />
          </section>
        </>
      )}
    </div>
  )
}
