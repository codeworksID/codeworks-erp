/**
 * ItemsTab — the item catalogue with stock per item.
 *
 *   - Warehouse filter (all / one) drives qty + stock value.
 *   - Columns: SKU, name (+ low-stock badge), unit, stock, stock value,
 *     selling price, cost, a quiet status, actions (stock / edit / delete).
 *   - Chips: all / low stock / out of stock; summary strip with the total
 *     stock value and the low-stock count.
 *   - Row click opens ItemDetailPage (stock card).
 */

import { DataTable } from '@renderer/components/DataTable'
import { type ReportColumn, ReportToolbar } from '@renderer/components/ReportToolbar'
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { FilterChips } from '@renderer/components/ui/filter-chips'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { MappingDialog } from '@renderer/import/MappingDialog'
import { TemplateDownloadButton } from '@renderer/import/TemplateDownloadButton'
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import { MoneyCell, QtyCell, SELECTED_ID_TESTID } from '@renderer/pages/shared/Field'
import { useOptionalRoute } from '@renderer/router'
import type { ImportFileFormat, InventoryItem } from '@shared/ipc'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import Decimal from 'decimal.js'
import { AlertTriangle, Boxes, PackagePlus, Pencil, Plus, Trash2, Upload } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ItemFormDialog } from './ItemFormDialog'
import { dec, type WarehouseOption, warehouseLabel } from './inventoryShared'
import { StockDialog } from './StockDialog'

export interface ItemRow extends Record<string, unknown> {
  id: string
  sku: string
  name: string
  uom: string
  defaultCost: string
  sellPrice: string
  minQty: string | null
  totalStock: string
  stockValue: string
  isLow: boolean
  isActive: boolean
  isDeleted: boolean
}

interface StockTotal {
  qty: string
  stockValue: string
  isLow: boolean
}

const ALL = '__all__'

/**
 * Per-item totals from inventory:listStockLevels. Uses `totals` when main
 * sends it; otherwise sums the per-warehouse `levels` (older mains).
 */
export function stockTotalsFromResponse(res: {
  levels?: ReadonlyArray<{
    itemId: string
    qty: string
    avgCost: string
    stockValue?: string
    minQty?: string | null
  }>
  totals?:
    | ReadonlyArray<{ itemId: string; qty: string; stockValue: string; isLow: boolean }>
    | undefined
}): Record<string, StockTotal> {
  const out: Record<string, StockTotal> = {}
  if (res.totals && res.totals.length > 0) {
    for (const tot of res.totals)
      out[tot.itemId] = { qty: tot.qty, stockValue: tot.stockValue, isLow: tot.isLow }
    return out
  }
  const acc: Record<string, { qty: Decimal; value: Decimal; minQty: string | null | undefined }> =
    {}
  for (const l of res.levels ?? []) {
    const cur = acc[l.itemId] ?? { qty: new Decimal(0), value: new Decimal(0), minQty: l.minQty }
    cur.qty = cur.qty.plus(dec(l.qty))
    cur.value = cur.value.plus(
      l.stockValue !== undefined ? dec(l.stockValue) : dec(l.qty).mul(dec(l.avgCost))
    )
    acc[l.itemId] = cur
  }
  for (const [id, v] of Object.entries(acc)) {
    out[id] = {
      qty: v.qty.toFixed(),
      stockValue: v.value.toFixed(4),
      isLow: v.minQty !== null && v.minQty !== undefined && v.qty.lte(dec(v.minQty)),
    }
  }
  return out
}

export function ItemsTab({
  warehouses,
  defaultWarehouseId,
  openNewOnMount = false,
  onNewConsumed,
}: {
  warehouses: WarehouseOption[]
  defaultWarehouseId: string
  /** Open the new-item form right away (command palette "Barang Baru"). */
  openNewOnMount?: boolean
  onNewConsumed?: () => void
}) {
  const t = useT()
  const f = useFormatters()
  const route = useOptionalRoute()
  const toast = useOptionalToast()?.toast

  const [items, setItems] = useState<InventoryItem[]>([])
  const [totals, setTotals] = useState<Record<string, StockTotal>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [includeDeleted, setIncludeDeleted] = useState(false)
  const [warehouseFilter, setWarehouseFilter] = useState<string>(ALL)
  const [chips, setChips] = useState<string[]>([])
  const [visibleRows, setVisibleRows] = useState<ItemRow[]>([])
  const [formOpen, setFormOpen] = useState(openNewOnMount)
  const [editing, setEditing] = useState<InventoryItem | null>(null)
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined)
  const [confirmDelete, setConfirmDelete] = useState<InventoryItem | null>(null)
  const [stockItem, setStockItem] = useState<ItemRow | null>(null)
  const [importDialogOpen, setImportDialogOpen] = useState(false)
  const [importFile, setImportFile] = useState<{
    path: string
    fileToken?: string
    fileName?: string
    format: ImportFileFormat
    headers: string[]
  } | null>(null)

  // biome-ignore lint/correctness/useExhaustiveDependencies: run once on mount
  useEffect(() => {
    if (openNewOnMount) onNewConsumed?.()
  }, [])

  const loadTotals = useCallback(async () => {
    try {
      const res = await window.api.listStockLevels(
        warehouseFilter === ALL ? {} : { warehouseId: warehouseFilter }
      )
      if (res?.ok) setTotals(stockTotalsFromResponse(res))
    } catch {
      // Stock is supplementary; the catalogue still renders.
    }
  }, [warehouseFilter])

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await window.api.listInventoryItems({ includeDeleted })
      if (res.ok) setItems(res.items)
      await loadTotals()
    } catch (err) {
      setError(plainError(err))
    } finally {
      setLoading(false)
    }
  }, [includeDeleted, loadTotals])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const rows = useMemo<ItemRow[]>(
    () =>
      items.map((it) => {
        const tot = totals[it.id]
        const qty = tot?.qty ?? '0'
        const minQty = it.minQty ?? null
        return {
          id: it.id,
          sku: it.sku,
          name: it.name,
          uom: it.uom,
          defaultCost: it.defaultCost,
          sellPrice: it.sellPrice ?? '0',
          minQty,
          totalStock: qty,
          stockValue: tot?.stockValue ?? '0',
          isLow: tot ? tot.isLow : minQty !== null && dec(qty).lte(dec(minQty)),
          isActive: it.isActive,
          isDeleted: !it.isActive && includeDeleted,
        }
      }),
    [items, totals, includeDeleted]
  )

  const counts = useMemo(
    () => ({
      low: rows.filter((r) => r.isLow).length,
      out: rows.filter((r) => !dec(r.totalStock).gt(0)).length,
    }),
    [rows]
  )
  const totalValue = useMemo(
    () => rows.reduce((acc, r) => acc.plus(dec(r.stockValue)), new Decimal(0)).toFixed(4),
    [rows]
  )

  const filterFn = useMemo(() => {
    if (chips.length === 0) return undefined
    return (r: ItemRow) =>
      chips.some((c) => (c === 'low' ? r.isLow : c === 'out' ? !dec(r.totalStock).gt(0) : true))
  }, [chips])

  const openEdit = useCallback(
    (id: string) => {
      setSelectedId(id)
      setEditing(items.find((i) => i.id === id) ?? null)
      setFormOpen(true)
    },
    [items]
  )

  const handleDelete = useCallback(async () => {
    if (!confirmDelete) return
    try {
      const res = await window.api.softDeleteInventoryItem({ id: confirmDelete.id })
      if (!res.ok) {
        toast?.({
          title: t('inventory.err.deleteFailed'),
          description: plainError(res),
          variant: 'destructive',
        })
        return
      }
      toast?.({ title: t('inventory.itemDeleted') })
      setConfirmDelete(null)
      setFormOpen(false)
      setSelectedId(undefined)
      await refresh()
    } catch (err) {
      toast?.({
        title: t('inventory.err.deleteFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    }
  }, [confirmDelete, refresh, t, toast])

  const columns = useMemo(() => {
    const helper = legacyCreateColumnHelper<ItemRow & RowData>()
    return [
      helper.accessor('sku', {
        header: t('inventory.sku'),
        size: 110,
        cell: (info) => <span className="font-mono text-xs">{info.getValue()}</span>,
      }),
      helper.accessor('name', {
        header: t('inventory.name'),
        meta: { grow: 2 },
        cell: (info) => {
          const r = info.row.original as ItemRow
          return (
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate font-medium">{r.name}</span>
              {r.itemType === 'service' && (
                <span
                  className="inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[0.6875rem] font-medium text-muted-foreground"
                  data-testid={`inventory-service-${r.id}`}
                >
                  {t('inventory.type.service')}
                </span>
              )}
              {r.isLow && (
                <span
                  className="inline-flex shrink-0 items-center gap-1 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[0.6875rem] font-medium text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-300"
                  data-testid={`inventory-low-${r.id}`}
                >
                  <AlertTriangle className="h-3 w-3" aria-hidden />
                  {t('inventory.list.lowBadge')}
                </span>
              )}
            </span>
          )
        },
      }),
      helper.accessor('uom', { header: t('inventory.list.unit'), size: 105 }),
      helper.accessor((r) => Number(r.totalStock), {
        id: 'totalStock',
        header: t('inventory.list.stock'),
        meta: { align: 'right', label: t('inventory.list.stock') },
        cell: (info) => {
          const r = info.row.original as ItemRow
          return (
            <QtyCell
              value={r.totalStock}
              className={cn(
                'font-semibold',
                r.isLow
                  ? 'text-amber-700 dark:text-amber-300'
                  : !dec(r.totalStock).gt(0) && 'text-muted-foreground'
              )}
            />
          )
        },
      }),
      helper.accessor((r) => Number(r.stockValue), {
        id: 'stockValue',
        header: t('inventory.list.stockValue'),
        meta: { align: 'right', label: t('inventory.list.stockValue') },
        cell: (info) => <MoneyCell value={(info.row.original as ItemRow).stockValue} />,
      }),
      helper.accessor((r) => Number(r.sellPrice), {
        id: 'sellPrice',
        header: t('inventory.list.sellPrice'),
        meta: { align: 'right', label: t('inventory.list.sellPrice') },
        cell: (info) => <MoneyCell value={(info.row.original as ItemRow).sellPrice} />,
      }),
      helper.accessor((r) => Number(r.defaultCost), {
        id: 'defaultCost',
        header: t('inventory.list.cost'),
        meta: { align: 'right', label: t('inventory.list.cost') },
        cell: (info) => (
          <MoneyCell
            value={(info.row.original as ItemRow).defaultCost}
            className="text-muted-foreground"
          />
        ),
      }),
      helper.accessor('isActive', {
        header: t('inventory.list.status'),
        size: 110,
        cell: (info) => {
          const r = info.row.original as ItemRow
          if (r.isDeleted) {
            return (
              <span className="text-xs font-medium text-destructive">{t('inventory.deleted')}</span>
            )
          }
          return r.isActive ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden />
              {t('accounting.active')}
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">{t('accounting.inactive')}</span>
          )
        },
      }),
      helper.display({
        id: 'actions',
        header: () => <span className="sr-only">{t('purchasing.actions')}</span>,
        size: 150,
        cell: (info) => {
          const row = info.row.original as ItemRow
          return (
            <div
              role="toolbar"
              className="flex w-full items-center justify-end gap-1"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1 px-2 text-xs"
                title={t('inventory.list.stockAction')}
                data-testid={`inventory-stock-${row.id}`}
                onClick={() => setStockItem(row)}
              >
                <Boxes className="h-3.5 w-3.5" aria-hidden />
                {t('inventory.list.stockAction')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 text-muted-foreground hover:bg-primary/10 hover:text-primary"
                title={t('common.edit')}
                aria-label={t('common.edit')}
                data-testid={`inventory-edit-${row.id}`}
                onClick={() => openEdit(row.id)}
              >
                <Pencil className="h-3.5 w-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                title={t('common.delete')}
                aria-label={t('common.delete')}
                data-testid={`inventory-delete-${row.id}`}
                onClick={() => {
                  const full = items.find((i) => i.id === row.id)
                  if (full) setConfirmDelete(full)
                }}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          )
        },
      }),
    ]
  }, [items, openEdit, t])

  const reportColumns = useMemo<ReportColumn<ItemRow>[]>(
    () => [
      { header: t('inventory.sku'), accessor: (r) => r.sku },
      { header: t('inventory.name'), accessor: (r) => r.name },
      { header: t('inventory.list.unit'), accessor: (r) => r.uom },
      { header: t('inventory.list.stock'), accessor: (r) => f.qty(r.totalStock) },
      { header: t('inventory.list.stockValue'), accessor: (r) => f.money(r.stockValue) },
      { header: t('inventory.list.sellPrice'), accessor: (r) => f.money(r.sellPrice) },
      { header: t('inventory.list.cost'), accessor: (r) => f.money(r.defaultCost) },
      {
        header: t('inventory.list.status'),
        accessor: (r) =>
          r.isDeleted
            ? t('inventory.deleted')
            : r.isLow
              ? t('inventory.list.lowBadge')
              : r.isActive
                ? t('accounting.active')
                : t('accounting.inactive'),
      },
    ],
    [f, t]
  )

  const handleOpenImport = useCallback(async () => {
    setError(null)
    try {
      const res = await window.api.importPickFile({ entity: 'item' })
      if (!res.ok) {
        if (res.code === 'IMPORT_PICKER_CANCELLED') return
        setError(plainError(res))
        return
      }
      setImportFile({
        path: res.fileToken,
        fileToken: res.fileToken,
        fileName: res.fileName,
        format: res.format,
        headers: res.headers,
      })
      setImportDialogOpen(true)
    } catch (err) {
      setError(plainError(err))
    }
  }, [])

  const handleNew = () => {
    setSelectedId(undefined)
    setEditing(null)
    setFormOpen(true)
  }

  const selectedWarehouse = warehouses.find((w) => w.id === warehouseFilter)

  return (
    <div data-testid="inventory-tab-items" className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <Select value={warehouseFilter} onValueChange={setWarehouseFilter}>
            <SelectTrigger
              className="h-9 w-56"
              data-testid="inventory-warehouse-filter"
              aria-label={t('inventory.warehouse')}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{t('inventory.list.allWarehouses')}</SelectItem>
              {warehouses.map((w) => (
                <SelectItem key={w.id} value={w.id}>
                  {warehouseLabel(w)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <FilterChips
            options={[
              { value: 'low', label: t('inventory.list.chipLow'), count: counts.low },
              { value: 'out', label: t('inventory.list.chipOut'), count: counts.out },
            ]}
            value={chips}
            onChange={setChips}
            allLabel={t('inventory.list.chipAll')}
            testId="inventory-chips"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ReportToolbar<ItemRow>
            tableId="inventory-items"
            columns={reportColumns}
            data={visibleRows}
          />
          <TemplateDownloadButton entity="item" />
          <Button
            type="button"
            onClick={() => void handleOpenImport()}
            variant="outline"
            data-testid="item-import-button"
          >
            <Upload className="h-4 w-4" aria-hidden />
            {t('common.import')}
          </Button>
          <Button type="button" onClick={handleNew} data-testid="inventory-new-item-button">
            <Plus className="h-4 w-4" aria-hidden />
            {t('inventory.newItem')}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-6 gap-y-1 rounded-md border bg-muted/20 px-4 py-2 text-sm">
        <span className="text-muted-foreground">
          {t('inventory.list.totalValue')}:{' '}
          <span
            className="font-semibold tabular-nums text-foreground"
            data-testid="inventory-total-value"
          >
            {f.money(totalValue)}
          </span>
        </span>
        <span className="text-muted-foreground">
          {t('inventory.list.itemCount', { count: rows.length })}
        </span>
        {counts.low > 0 && (
          <span className="inline-flex items-center gap-1 font-medium text-amber-700 dark:text-amber-300">
            <AlertTriangle className="h-3.5 w-3.5" aria-hidden />
            {t('inventory.list.lowCount', { count: counts.low })}
          </span>
        )}
        <span
          className="ml-auto text-xs text-muted-foreground"
          data-testid="inventory-warehouse-label"
        >
          {selectedWarehouse
            ? warehouseLabel(selectedWarehouse)
            : t('inventory.list.allWarehouses')}
        </span>
        <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={includeDeleted}
            onChange={(e) => setIncludeDeleted(e.target.checked)}
            data-testid="inventory-include-deleted"
          />
          {t('inventory.includeDeleted')}
        </label>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {error}
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col">
        <DataTable<ItemRow>
          columns={columns}
          data={rows}
          loading={loading && rows.length === 0}
          onRowClick={(r) => route?.navigate('itemDetail', { id: r.id })}
          {...(filterFn ? { filterFn } : {})}
          onVisibleRowsChange={setVisibleRows}
          ariaLabel={t('inventory.title')}
          emptyState={t('inventory.list.empty')}
          emptyDescription={t('inventory.list.emptyBody')}
          emptyAction={{
            label: t('inventory.newItem'),
            onClick: handleNew,
            icon: <PackagePlus className="h-4 w-4" />,
          }}
          filterPlaceholder={t('inventory.filterPlaceholder')}
        />
      </div>

      <ItemFormDialog
        open={formOpen}
        onOpenChange={setFormOpen}
        item={editing}
        onSaved={(it) => {
          setSelectedId(it.id)
          void refresh()
        }}
        onRequestDelete={(it) => setConfirmDelete(it)}
      />

      <ConfirmDialog
        open={confirmDelete !== null}
        onOpenChange={(open) => !open && setConfirmDelete(null)}
        title={t('inventory.softDelete')}
        description={t('inventory.list.confirmDelete', { name: confirmDelete?.name ?? '' })}
        confirmLabel={t('inventory.softDelete')}
        variant="destructive"
        onConfirm={handleDelete}
        testId="inventory-soft-delete-dialog"
      />

      <StockDialog
        open={stockItem !== null}
        onOpenChange={(open) => !open && setStockItem(null)}
        item={stockItem}
        warehouses={warehouses}
        defaultWarehouseId={defaultWarehouseId}
        onChanged={() => void loadTotals()}
        onOpenCard={(id) => route?.navigate('itemDetail', { id })}
      />

      <span hidden data-testid={SELECTED_ID_TESTID}>
        {selectedId ?? ''}
      </span>

      <MappingDialog
        open={importDialogOpen}
        onOpenChange={(open) => {
          setImportDialogOpen(open)
          if (!open) setImportFile(null)
        }}
        entity="item"
        file={importFile}
        // The dialog closes itself when every row imported and stays open
        // to list the failed rows otherwise; here only refresh the list.
        onImportComplete={() => void refresh()}
      />
    </div>
  )
}
