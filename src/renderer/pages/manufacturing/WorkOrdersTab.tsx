/**
 * WorkOrdersTab — the work-order list (D6-D11).
 *
 * Reads `workOrders:list` with status, item and warehouse filters; a row
 * opens the detail drawer (materials, costs, links, actions) and the
 * header button creates a draft.
 */

import { DataTable } from '@renderer/components/DataTable'
import { ItemCombobox } from '@renderer/components/documents/ItemCombobox'
import { Button } from '@renderer/components/ui/button'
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
import { DateCell, Field, QtyCell } from '@renderer/pages/shared/Field'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import { AlertTriangle, Plus, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useWarehouses, type WarehouseOption, warehouseLabel } from '../inventory/inventoryShared'
import {
  manufacturingCall,
  manufacturingErrorMessage,
  useStockItems,
  WORK_ORDER_STATUSES,
  type WorkOrderStatus,
  WorkOrderStatusBadge,
  type WorkOrderSummary,
} from './manufacturingShared'
import { WorkOrderDetailDrawer } from './WorkOrderDetailDrawer'
import { WorkOrderFormDialog } from './WorkOrderFormDialog'

/** Filter values sent to `workOrders:list`; '' means "no filter". */
interface Filters {
  status: WorkOrderStatus | 'all'
  itemId: string
  warehouseId: string
}

const NO_FILTERS: Filters = { status: 'all', itemId: '', warehouseId: '' }

export interface WorkOrdersTabProps {
  /** `{ action: 'new' }` deep link: open the create dialog on mount. */
  openNewOnMount?: boolean | undefined
  /** Called once the deep-linked create was consumed. */
  onOpenNewConsumed?: (() => void) | undefined
}

export function WorkOrdersTab({ openNewOnMount, onOpenNewConsumed }: WorkOrdersTabProps) {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const { warehouses } = useWarehouses()
  const { items } = useStockItems()
  const [filters, setFilters] = useState<Filters>(NO_FILTERS)
  const [rows, setRows] = useState<WorkOrderSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [dialog, setDialog] = useState<{ id: string } | 'new' | null>(null)
  // Responses from an older filter are ignored once a newer request starts.
  const loadSeq = useRef(0)
  const consumed = useRef(false)

  useEffect(() => {
    if (!openNewOnMount || consumed.current) return
    consumed.current = true
    setDialog('new')
    onOpenNewConsumed?.()
  }, [onOpenNewConsumed, openNewOnMount])

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    setError(null)
    const call = manufacturingCall()
    if (!call) {
      setRows([])
      setError(t('manufacturing.workOrders.unavailable'))
      if (seq === loadSeq.current) setLoading(false)
      return
    }
    const request = {
      ...(filters.status === 'all' ? {} : { status: filters.status }),
      ...(filters.itemId === '' ? {} : { itemId: filters.itemId }),
      ...(filters.warehouseId === '' ? {} : { warehouseId: filters.warehouseId }),
    }
    try {
      const res = await call('workOrders:list', request)
      if (seq !== loadSeq.current) return
      if (!res.ok) {
        setRows([])
        setError(manufacturingErrorMessage(t, res))
        return
      }
      setRows([...res.workOrders])
    } catch (err) {
      if (seq !== loadSeq.current) return
      setRows([])
      setError(plainError(err))
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [filters, t])

  useEffect(() => {
    void load()
    return () => {
      loadSeq.current += 1
    }
  }, [load])

  const changed = useCallback(
    (message: string, sku?: string) => {
      toast?.({
        title: message,
        ...(sku === undefined ? {} : { description: sku }),
      })
      void load()
    },
    [load, toast]
  )

  const failed = useCallback(
    (res: { code?: string | undefined; message?: string | undefined }) => {
      toast?.({
        title: t('manufacturing.workOrders.actionFailed'),
        description: manufacturingErrorMessage(t, res),
        variant: 'destructive',
      })
    },
    [t, toast]
  )

  const columns = useMemo(() => {
    const helper = legacyCreateColumnHelper<WorkOrderSummary & RowData>()
    return [
      helper.accessor('documentNumber', {
        header: t('manufacturing.workOrders.colNumber'),
        size: 180,
        cell: (info) => (
          <span
            className="font-mono text-xs font-medium"
            data-testid={`work-order-number-${info.row.index}`}
          >
            {info.getValue()}
          </span>
        ),
      }),
      helper.accessor('sku', {
        header: t('manufacturing.workOrders.colItem'),
        meta: { grow: 2 },
        cell: (info) => (
          <span className="min-w-0">
            <span className="block truncate">{info.row.original.itemName}</span>
            <span className="block font-mono text-xs text-muted-foreground">{info.getValue()}</span>
          </span>
        ),
      }),
      helper.accessor('status', {
        header: t('manufacturing.workOrders.colStatus'),
        size: 130,
        cell: (info) => <WorkOrderStatusBadge status={info.getValue()} />,
      }),
      helper.accessor('qty', {
        header: t('manufacturing.workOrders.colQty'),
        size: 110,
        meta: { align: 'right' },
        cell: (info) => <QtyCell value={info.getValue()} />,
      }),
      helper.accessor('producedQty', {
        header: t('manufacturing.workOrders.colProduced'),
        size: 110,
        meta: { align: 'right' },
        cell: (info) => <QtyCell value={info.getValue()} />,
      }),
      helper.accessor('warehouseCode', {
        header: t('manufacturing.workOrders.colWarehouse'),
        size: 150,
        cell: (info) => <span className="text-xs">{info.getValue()}</span>,
      }),
      helper.accessor('issuedAtUtc', {
        header: t('manufacturing.workOrders.colIssued'),
        size: 120,
        cell: (info) => <DateCell value={info.getValue()} />,
      }),
      helper.accessor('dueAtUtc', {
        header: t('manufacturing.workOrders.colDue'),
        size: 120,
        cell: (info) => <DateCell value={info.getValue()} />,
      }),
    ]
  }, [t])

  const draftCount = rows.filter((row) => row.status === 'draft').length

  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-3"
      data-testid="manufacturing-tab-content-work-orders"
    >
      <div className="flex flex-wrap items-end gap-3">
        <Field label={t('manufacturing.workOrders.filterStatus')} className="w-44">
          {(props) => (
            <Select
              value={filters.status}
              onValueChange={(value) =>
                setFilters((prev) => ({ ...prev, status: value as Filters['status'] }))
              }
            >
              <SelectTrigger id={props.id} data-testid="work-orders-filter-status">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('manufacturing.workOrders.allStatuses')}</SelectItem>
                {WORK_ORDER_STATUSES.map((status) => (
                  <SelectItem key={status} value={status}>
                    {t(`manufacturing.workOrders.status.${status}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
        <Field label={t('manufacturing.workOrders.filterItem')} className="w-64">
          {(props) => (
            <ItemCombobox
              items={items}
              value={filters.itemId}
              side="purchase"
              testId="work-orders-filter-item"
              onChange={(value) => setFilters((prev) => ({ ...prev, itemId: value }))}
              id={props.id}
            />
          )}
        </Field>
        <Field label={t('manufacturing.workOrders.filterWarehouse')} className="w-56">
          {(props) => (
            <Select
              value={filters.warehouseId || 'all'}
              onValueChange={(value) =>
                setFilters((prev) => ({ ...prev, warehouseId: value === 'all' ? '' : value }))
              }
            >
              <SelectTrigger id={props.id} data-testid="work-orders-filter-warehouse">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('manufacturing.workOrders.allWarehouses')}</SelectItem>
                {warehouses.map((w: WarehouseOption) => (
                  <SelectItem key={w.id} value={w.id}>
                    {warehouseLabel(w)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setFilters(NO_FILTERS)}
            disabled={
              filters.status === 'all' && filters.itemId === '' && filters.warehouseId === ''
            }
            data-testid="work-orders-clear-filters"
          >
            {t('manufacturing.workOrders.clearFilters')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void load()}
            disabled={loading}
            data-testid="work-orders-reload"
          >
            <RefreshCw className="size-4" aria-hidden />
            {t('manufacturing.reload')}
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => setDialog('new')}
            data-testid="work-orders-new"
          >
            <Plus className="size-4" aria-hidden />
            {t('manufacturing.workOrders.new')}
          </Button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
          data-testid="work-orders-error"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}

      {/* A failed read shows the banner only: the table would otherwise claim
          there are no work orders, contradicting the error. */}
      {!error && (
        <DataTable
          columns={columns}
          data={rows}
          loading={loading}
          onRowClick={(row) => setOpenId(row.id)}
          showFilter
          filterPlaceholder={t('manufacturing.workOrders.filterPlaceholder')}
          emptyState={t('manufacturing.workOrders.empty')}
          emptyDescription={t('manufacturing.workOrders.emptyBody')}
          emptyAction={{
            label: t('manufacturing.workOrders.new'),
            onClick: () => setDialog('new'),
          }}
          ariaLabel={t('manufacturing.workOrders.title')}
        />
      )}

      <p className="sr-only" aria-live="polite" data-testid="work-orders-count">
        {t('manufacturing.workOrders.count', {
          count: rows.length,
          drafts: draftCount,
        })}
      </p>

      {dialog !== null && (
        <WorkOrderFormDialog
          key={dialog === 'new' ? 'new' : dialog.id}
          workOrderId={dialog === 'new' ? null : dialog.id}
          onClose={() => setDialog(null)}
          onSaved={(workOrder) => {
            setDialog(null)
            changed(t('manufacturing.workOrders.saved'), workOrder.documentNumber)
            setOpenId(workOrder.id)
          }}
        />
      )}

      <WorkOrderDetailDrawer
        workOrderId={openId}
        onClose={() => setOpenId(null)}
        onEdit={(id) => setDialog({ id })}
        onChanged={(message, sku) => changed(message, sku)}
        onFailed={failed}
      />
    </div>
  )
}
