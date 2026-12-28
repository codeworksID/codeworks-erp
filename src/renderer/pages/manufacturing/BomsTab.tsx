/**
 * BomsTab — the bills of materials list.
 *
 * Reads `boms:list` (D4) with an "include inactive" switch; a row opens
 * the form dialog for editing, the header button creates one. Every row
 * can be deleted when no work order snapshots it (`BOM_IN_USE`).
 */

import { DataTable } from '@renderer/components/DataTable'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { MoneyCell, QtyCell } from '@renderer/pages/shared/Field'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import { AlertTriangle, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BomFormDialog } from './BomFormDialog'
import {
  type BomSummary,
  manufacturingCall,
  manufacturingErrorMessage,
} from './manufacturingShared'

export interface BomsTabProps {
  /** `{ action: 'new' }` deep link: open the create dialog on mount. */
  openNewOnMount?: boolean | undefined
  /** Called once the deep-linked create was consumed. */
  onOpenNewConsumed?: (() => void) | undefined
}

export function BomsTab({ openNewOnMount, onOpenNewConsumed }: BomsTabProps) {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast
  const [includeInactive, setIncludeInactive] = useState(false)
  const [boms, setBoms] = useState<BomSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  /** The BOM being edited, 'new' for a blank form, null when closed. */
  const [dialog, setDialog] = useState<BomSummary['id'] | 'new' | null>(null)
  const [deleting, setDeleting] = useState<BomSummary | null>(null)
  // Responses from an older query are ignored once a newer request starts.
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
      setBoms([])
      setError(t('manufacturing.boms.unavailable'))
      if (seq === loadSeq.current) setLoading(false)
      return
    }
    try {
      const res = await call('boms:list', includeInactive ? { includeInactive: true } : {})
      if (seq !== loadSeq.current) return
      if (!res.ok) {
        setBoms([])
        setError(manufacturingErrorMessage(t, res))
        return
      }
      setBoms([...res.boms])
    } catch (err) {
      if (seq !== loadSeq.current) return
      setBoms([])
      setError(plainError(err))
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [includeInactive, t])

  useEffect(() => {
    void load()
    return () => {
      loadSeq.current += 1
    }
  }, [load])

  const remove = useCallback(
    async (bom: BomSummary) => {
      const call = manufacturingCall()
      if (!call) return
      const res = await call('boms:delete', { id: bom.id })
      if (!res.ok) {
        toast?.({
          title: t('manufacturing.boms.deleteFailed'),
          description: manufacturingErrorMessage(t, res),
          variant: 'destructive',
        })
        return
      }
      setDeleting(null)
      toast?.({
        title: t('manufacturing.boms.deleted'),
        description: bom.sku,
      })
      void load()
    },
    [load, t, toast]
  )

  const columns = useMemo(() => {
    const helper = legacyCreateColumnHelper<BomSummary & RowData>()
    return [
      helper.accessor('sku', {
        header: t('manufacturing.boms.colItem'),
        cell: (info) => (
          <span className="min-w-0">
            <span className="block truncate font-medium">{info.row.original.itemName}</span>
            <span
              className="block font-mono text-xs text-muted-foreground"
              data-testid={`bom-sku-${info.row.index}`}
            >
              {info.getValue()}
            </span>
          </span>
        ),
      }),
      helper.accessor('outputQty', {
        header: t('manufacturing.boms.colOutputQty'),
        size: 140,
        meta: { align: 'right' },
        cell: (info) => <QtyCell value={info.getValue()} unit={info.row.original.uom} />,
      }),
      helper.accessor('lineCount', {
        header: t('manufacturing.boms.colLines'),
        size: 140,
        meta: { align: 'right' },
        cell: (info) => (
          <span
            className="block text-right tabular-nums"
            data-testid={`bom-lines-${info.row.index}`}
          >
            {f.qty(info.getValue())}
          </span>
        ),
      }),
      helper.accessor('labourCost', {
        header: t('manufacturing.boms.colLabour'),
        size: 130,
        meta: { align: 'right' },
        cell: (info) => <MoneyCell value={info.getValue()} />,
      }),
      helper.accessor('overheadCost', {
        header: t('manufacturing.boms.colOverhead'),
        size: 130,
        meta: { align: 'right' },
        cell: (info) => <MoneyCell value={info.getValue()} />,
      }),
      helper.accessor('isActive', {
        header: t('manufacturing.boms.colStatus'),
        size: 140,
        cell: (info) =>
          info.getValue() ? (
            <Badge variant="success" data-testid="bom-status-active">
              {t('manufacturing.boms.active')}
            </Badge>
          ) : (
            <Badge variant="outline" data-testid="bom-status-inactive">
              {t('manufacturing.boms.inactive')}
            </Badge>
          ),
      }),
      helper.display({
        id: 'actions',
        header: '',
        size: 88,
        cell: (info) => (
          <div className="flex justify-end gap-1">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label={t('manufacturing.boms.edit')}
              onClick={(event) => {
                event.stopPropagation()
                setDialog(info.row.original.id)
              }}
              data-testid={`bom-edit-${info.row.original.id}`}
            >
              <Pencil className="size-4" aria-hidden />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8 text-destructive hover:text-destructive"
              aria-label={t('manufacturing.boms.delete')}
              onClick={(event) => {
                event.stopPropagation()
                setDeleting(info.row.original)
              }}
              data-testid={`bom-delete-${info.row.original.id}`}
            >
              <Trash2 className="size-4" aria-hidden />
            </Button>
          </div>
        ),
      }),
    ]
  }, [f, t])

  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-3"
      data-testid="manufacturing-tab-content-boms"
    >
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex h-9 items-center gap-2 text-sm">
          <input
            type="checkbox"
            role="switch"
            aria-checked={includeInactive}
            checked={includeInactive}
            onChange={(event) => setIncludeInactive(event.target.checked)}
            className="size-4 accent-primary"
            data-testid="boms-include-inactive"
          />
          {t('manufacturing.boms.includeInactive')}
        </label>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void load()}
            disabled={loading}
            data-testid="boms-reload"
          >
            <RefreshCw className="size-4" aria-hidden />
            {t('manufacturing.reload')}
          </Button>
          <Button type="button" size="sm" onClick={() => setDialog('new')} data-testid="boms-new">
            <Plus className="size-4" aria-hidden />
            {t('manufacturing.boms.new')}
          </Button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
          data-testid="boms-error"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}

      {/* A failed read shows the banner only: the table would otherwise claim
          there are no bills of materials, contradicting the error. */}
      {!error && (
        <DataTable
          columns={columns}
          data={boms}
          loading={loading}
          onRowClick={(bom) => setDialog(bom.id)}
          showFilter
          filterPlaceholder={t('manufacturing.boms.filterPlaceholder')}
          emptyState={t('manufacturing.boms.empty')}
          emptyDescription={t('manufacturing.boms.emptyBody')}
          emptyAction={{ label: t('manufacturing.boms.new'), onClick: () => setDialog('new') }}
          ariaLabel={t('manufacturing.boms.title')}
        />
      )}

      {dialog !== null && (
        <BomFormDialog
          key={dialog}
          bomId={dialog === 'new' ? null : dialog}
          onClose={() => setDialog(null)}
          onSaved={() => {
            setDialog(null)
            void load()
          }}
        />
      )}

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={t('manufacturing.boms.deleteTitle')}
        description={t('manufacturing.boms.deleteBody', { sku: deleting?.sku ?? '' })}
        confirmLabel={t('manufacturing.boms.delete')}
        variant="destructive"
        onConfirm={async () => {
          if (deleting) await remove(deleting)
        }}
        testId="bom-delete-dialog"
      />

      <p className="sr-only" aria-live="polite" data-testid="boms-count">
        {t('manufacturing.boms.count', { count: boms.length })}
      </p>
    </div>
  )
}
