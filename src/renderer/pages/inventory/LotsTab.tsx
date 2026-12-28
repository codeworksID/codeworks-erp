/**
 * LotsTab — batch / serial lots with their expiry status.
 *
 * Reads `lots:list` (D7) and lets the user narrow it by warehouse, by
 * "expiring within 30 days" and by whether empty lots are kept. A row
 * opens the LotDetailDrawer (levels per warehouse + movement trace).
 */

import { DataTable } from '@renderer/components/DataTable'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useT } from '@renderer/i18n/LocaleProvider'
import { plainError } from '@renderer/lib/plainError'
import { DateCell, Field, QtyCell } from '@renderer/pages/shared/Field'
import type { LotRow } from '@shared/ipc-modules/stock'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import { AlertTriangle, Boxes, CalendarClock, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  inventoryErrorMessage,
  LOT_STATUS_TONE,
  lotStatusLabel,
  type WarehouseOption,
  warehouseLabel,
} from './inventoryShared'
import { LotDetailDrawer } from './LotDetailDrawer'

/** Lots considered "expiring soon" by the shortcut filter (D9). */
export const EXPIRING_WITHIN_DAYS = 30

/** Filter values sent to `lots:list`; absent fields mean "no filter". */
interface LotsQuery {
  warehouseId?: string
  expiringWithinDays?: number
  includeEmpty?: boolean
}

/** The coloured status pill of one lot (red / amber / neutral). */
export function LotStatusBadge({ status }: { status: LotRow['status'] }) {
  const t = useT()
  return (
    <Badge
      variant={LOT_STATUS_TONE[status]}
      dot={status !== 'ok'}
      data-testid={`lot-status-${status}`}
      data-status={status}
    >
      {lotStatusLabel(t, status)}
    </Badge>
  )
}

export interface LotsTabProps {
  warehouses: readonly WarehouseOption[]
}

export function LotsTab({ warehouses }: LotsTabProps) {
  const t = useT()
  const [warehouseId, setWarehouseId] = useState('')
  const [expiringOnly, setExpiringOnly] = useState(false)
  const [includeEmpty, setIncludeEmpty] = useState(false)
  const [lots, setLots] = useState<LotRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [openLotId, setOpenLotId] = useState<string | null>(null)
  // Responses from an older query are ignored once a newer request starts.
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    setError(null)
    const query: LotsQuery = {}
    if (warehouseId) query.warehouseId = warehouseId
    if (expiringOnly) query.expiringWithinDays = EXPIRING_WITHIN_DAYS
    if (includeEmpty) query.includeEmpty = true
    try {
      const res = await window.api.call('lots:list', query)
      if (seq !== loadSeq.current) return
      if (!res.ok) {
        setLots([])
        setError(inventoryErrorMessage(t, res))
        return
      }
      setLots(res.lots)
    } catch (err) {
      if (seq !== loadSeq.current) return
      setLots([])
      setError(plainError(err))
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [expiringOnly, includeEmpty, t, warehouseId])

  useEffect(() => {
    void load()
    return () => {
      loadSeq.current += 1
    }
  }, [load])

  const columns = useMemo(() => {
    const helper = legacyCreateColumnHelper<LotRow & RowData>()
    return [
      helper.accessor('lotNo', {
        header: t('stock.lots.colLot'),
        cell: (info) => (
          <span className="font-mono text-xs font-medium" data-testid={`lot-no-${info.row.index}`}>
            {info.getValue()}
          </span>
        ),
      }),
      helper.accessor('sku', {
        header: t('stock.lots.colItem'),
        cell: (info) => (
          <span className="min-w-0">
            <span className="block truncate">{info.row.original.itemName}</span>
            <span className="block font-mono text-xs text-muted-foreground">{info.getValue()}</span>
          </span>
        ),
      }),
      helper.accessor('expiryDate', {
        header: t('stock.lots.colExpiry'),
        size: 120,
        cell: (info) => <DateCell value={info.getValue()} />,
      }),
      helper.accessor('mfgDate', {
        header: t('stock.lots.colMfg'),
        size: 120,
        cell: (info) => <DateCell value={info.getValue()} />,
      }),
      helper.accessor('qty', {
        header: t('stock.lots.colQty'),
        size: 110,
        meta: { align: 'right' },
        cell: (info) => <QtyCell value={info.getValue()} />,
      }),
      helper.accessor('status', {
        header: t('stock.lots.colStatus'),
        size: 130,
        cell: (info) => <LotStatusBadge status={info.getValue()} />,
      }),
    ]
  }, [t])

  const expiringCount = lots.filter((l) => l.status === 'expiring').length

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="inventory-tab-lots">
      <div className="flex flex-wrap items-end gap-3">
        <Field label={t('inventory.warehouse')} className="w-56">
          {(p) => (
            <Select
              value={warehouseId || 'all'}
              onValueChange={(v) => setWarehouseId(v === 'all' ? '' : v)}
            >
              <SelectTrigger id={p.id} data-testid="lots-warehouse">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('stock.lots.allWarehouses')}</SelectItem>
                {warehouses.map((w) => (
                  <SelectItem key={w.id} value={w.id}>
                    {warehouseLabel(w)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
        <label className="flex h-9 items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={expiringOnly}
            onChange={(e) => setExpiringOnly(e.target.checked)}
            className="size-4 accent-primary"
            data-testid="lots-filter-expiring"
          />
          <span className="flex items-center gap-1.5">
            <CalendarClock className="size-4 text-muted-foreground" aria-hidden />
            {t('stock.lots.expiringSoon', { days: EXPIRING_WITHIN_DAYS })}
          </span>
          {expiringCount > 0 && (
            <Badge variant="warning" data-testid="lots-expiring-count">
              {expiringCount}
            </Badge>
          )}
        </label>
        <label className="flex h-9 items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={includeEmpty}
            onChange={(e) => setIncludeEmpty(e.target.checked)}
            className="size-4 accent-primary"
            data-testid="lots-filter-empty"
          />
          {t('stock.lots.showEmpty')}
        </label>
        <div className="ml-auto flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void load()}
            disabled={loading}
            data-testid="lots-reload"
          >
            <RefreshCw className="size-4" aria-hidden />
            {t('stock.lots.retry')}
          </Button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
          data-testid="lots-error"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span className="min-w-0">
            <span className="block font-medium">{t('stock.lots.errorTitle')}</span>
            <span className="block text-xs" data-testid="lots-error-message">
              {error}
            </span>
          </span>
        </div>
      )}

      {!error && (
        <DataTable<LotRow>
          columns={columns}
          data={lots}
          loading={loading && lots.length === 0}
          onRowClick={(row) => setOpenLotId(row.id)}
          ariaLabel={t('stock.tab.lots')}
          showFilter
          filterPlaceholder={t('stock.lots.filterPlaceholder')}
          emptyState={t('stock.lots.empty')}
          emptyDescription={t('stock.lots.emptyBody')}
          emptyAction={{
            label: t('stock.lots.retry'),
            onClick: () => void load(),
            icon: <Boxes className="size-4" />,
          }}
        />
      )}

      <LotDetailDrawer lotId={openLotId} onClose={() => setOpenLotId(null)} />
    </div>
  )
}
