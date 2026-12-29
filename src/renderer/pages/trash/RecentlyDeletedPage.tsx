/**
 * RecentlyDeletedPage — the recycle bin (admin only).
 *
 * Lists soft-deleted records from `trash:list` — items, customers,
 * suppliers, draft sales invoices, draft/rejected sales quotes, draft sales
 * orders, draft vendor bills, purchase orders and journal entries — plus
 * audit-only deletions (history, not restorable).
 *   - Module chips with counts, search, export of the visible rows.
 *   - "Pulihkan" asks for confirmation, then calls `trash:restore`;
 *     conflicts (code reused, party deleted, closed period) get clear copy.
 *   - "Lihat" shows the pre-deletion snapshot as readable fields.
 */

import { DataTable } from '@renderer/components/DataTable'
import { type ReportColumn, ReportToolbar } from '@renderer/components/ReportToolbar'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { FilterChips } from '@renderer/components/ui/filter-chips'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import { fieldLabel, formatAuditValue } from '@renderer/pages/audit/auditDiff'
import { entityLabel } from '@renderer/pages/audit/entityLabels'
import { DateCell } from '@renderer/pages/shared/Field'
import type { TrashItem } from '@shared/ipc'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import { Eye, RotateCcw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'

type T = (key: string, vars?: Record<string, string | number>) => string

interface TrashRow extends Record<string, unknown> {
  id: string
  entity: string
  entityText: string
  code: string
  name: string
  deletedAt: number
  deletedBy: string
  canRestore: boolean
  raw: TrashItem
}

/** Snapshot keys not worth showing in the readable view. */
const SNAPSHOT_HIDDEN = new Set([
  'id',
  'createdByUserId',
  'created_by_user_id',
  'updatedAt',
  'updated_at',
])

/** Translated copy for a `trash:restore` failure message. */
export function restoreErrorMessage(t: T, error: string): string {
  if (error.startsWith('restore_conflict')) return t('trash.error.conflict')
  if (error.startsWith('restore_party_deleted')) return t('trash.error.partyDeleted')
  if (/period_closed/i.test(error)) return t('errors.periodClosed')
  if (error.startsWith('Unsupported entity')) return t('trash.error.unsupported')
  return t('trash.error.generic', { reason: error })
}

export function RecentlyDeletedPage() {
  const t = useT()
  const f = useFormatters()
  const toastCtx = useOptionalToast()
  const toast = toastCtx?.toast ?? null

  const [items, setItems] = useState<TrashItem[]>([])
  const [olderLeftOut, setOlderLeftOut] = useState(false)
  const [loading, setLoading] = useState<boolean>(true)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<TrashItem | null>(null)
  const [modules, setModules] = useState<string[]>([])
  const [confirmItem, setConfirmItem] = useState<TrashItem | null>(null)
  const [restoringId, setRestoringId] = useState<string | null>(null)
  const [visible, setVisible] = useState<TrashRow[]>([])

  const refreshTrash = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await window.api.listTrash({})
      if (!res.ok) {
        setError(t('trash.error.load', { reason: res.error }))
        return
      }
      setItems(res.items)
      setOlderLeftOut(res.olderLeftOut === true)
    } catch (err) {
      setError(t('trash.error.load', { reason: plainError(err) }))
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    void refreshTrash()
  }, [refreshTrash])

  const restore = useCallback(
    async (item: TrashItem) => {
      setRestoringId(item.id)
      try {
        const res = await window.api.restoreTrash({ entity: item.entity, id: item.id })
        if (!res.ok) {
          toast?.({
            title: t('trash.error.restoreFailed'),
            description: restoreErrorMessage(t, res.error),
            variant: 'destructive',
          })
          return
        }
        if (!res.restored) {
          toast?.({ title: t('trash.alreadyRestored') })
        } else {
          toast?.({ title: t('trash.restored'), description: `${item.code} · ${item.name}` })
        }
        await refreshTrash()
      } catch (err) {
        toast?.({
          title: t('trash.error.restoreFailed'),
          description: plainError(err),
          variant: 'destructive',
        })
      } finally {
        setRestoringId(null)
      }
    },
    [refreshTrash, t, toast]
  )

  const rows = useMemo<TrashRow[]>(
    () =>
      items.map((it) => ({
        id: `${it.entity}:${it.id}`,
        entity: it.entity,
        entityText: entityLabel(it.entity, t),
        code: it.code,
        name: it.name,
        deletedAt: it.deletedAt,
        deletedBy: it.deletedBy ?? t('trash.unknownUser'),
        canRestore: it.canRestore,
        raw: it,
      })),
    [items, t]
  )

  const moduleOptions = useMemo(() => {
    const counts = new Map<string, number>()
    for (const it of items) counts.set(it.entity, (counts.get(it.entity) ?? 0) + 1)
    return [...counts.entries()]
      .map(([value, count]) => ({ value, label: entityLabel(value, t), count }))
      .sort((a, b) => a.label.localeCompare(b.label))
  }, [items, t])

  const filterFn = useCallback(
    (r: TrashRow) => modules.length === 0 || modules.includes(r.entity),
    [modules]
  )

  const columns = useMemo(() => {
    const helper = legacyCreateColumnHelper<TrashRow & RowData>()
    return [
      helper.accessor('entityText', {
        header: t('trash.column.module'),
        size: 150,
        cell: (info) => <Badge variant="outline">{info.getValue()}</Badge>,
      }),
      helper.accessor('code', {
        header: t('trash.column.code'),
        size: 170,
        cell: (info) => <span className="font-mono text-xs font-medium">{info.getValue()}</span>,
      }),
      helper.accessor('name', {
        header: t('trash.column.name'),
        cell: (info) => <span className="line-clamp-1">{info.getValue()}</span>,
      }),
      helper.accessor('deletedBy', {
        header: t('trash.column.deletedBy'),
        size: 130,
        cell: (info) => <span className="text-xs text-muted-foreground">{info.getValue()}</span>,
      }),
      helper.accessor('deletedAt', {
        header: t('trash.column.deletedAt'),
        size: 150,
        cell: (info) => <DateCell value={info.getValue()} withTime className="text-xs" />,
      }),
      helper.display({
        id: 'actions',
        header: () => <span className="sr-only">{t('trash.column.actions')}</span>,
        size: 150,
        cell: (info) => {
          const row = info.row.original as TrashRow
          const busy = restoringId === row.raw.id
          return (
            <div
              role="toolbar"
              className="flex items-center justify-end gap-1"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            >
              {row.canRestore ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 text-xs"
                  disabled={busy}
                  data-testid={`trash-restore-${row.raw.id}`}
                  onClick={() => setConfirmItem(row.raw)}
                >
                  <RotateCcw className={cn('h-3.5 w-3.5', busy && 'animate-spin')} />
                  {t('trash.restore')}
                </Button>
              ) : (
                <span className="text-[0.6875rem] text-muted-foreground">
                  {t('trash.historyOnly')}
                </span>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 text-muted-foreground hover:text-primary"
                title={t('trash.viewSnapshot')}
                aria-label={t('trash.viewSnapshot')}
                data-testid={`trash-snapshot-${row.raw.id}`}
                onClick={() => setSelected(row.raw)}
              >
                <Eye className="h-3.5 w-3.5" />
              </Button>
            </div>
          )
        },
      }),
    ]
  }, [restoringId, t])

  const reportColumns = useMemo<ReportColumn<TrashRow>[]>(
    () => [
      { header: t('trash.column.module'), accessor: (r) => r.entityText },
      { header: t('trash.column.code'), accessor: (r) => r.code },
      { header: t('trash.column.name'), accessor: (r) => r.name },
      { header: t('trash.column.deletedBy'), accessor: (r) => r.deletedBy },
      { header: t('trash.column.deletedAt'), accessor: (r) => f.dateTime(r.deletedAt) },
    ],
    [f, t]
  )

  const snapshotFields = useMemo(
    () =>
      Object.entries(selected?.details ?? {}).filter(
        ([k, v]) => !SNAPSHOT_HIDDEN.has(k) && v !== undefined
      ),
    [selected]
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 p-6" data-testid="recently-deleted-page">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b pb-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight">{t('trash.pageTitle')}</h1>
          <p className="text-sm text-muted-foreground">{t('trash.pageSubtitle')}</p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void refreshTrash()}
            disabled={loading}
            className="gap-1.5"
            data-testid="trash-refresh"
          >
            <RotateCcw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
            {t('trash.refresh')}
          </Button>
          <ReportToolbar<TrashRow>
            tableId="recently-deleted"
            columns={reportColumns}
            data={visible}
          />
        </div>
      </header>

      {error && (
        <div
          role="alert"
          className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {error}
        </div>
      )}

      {moduleOptions.length > 0 && (
        <FilterChips
          options={moduleOptions}
          value={modules}
          onChange={setModules}
          testId="trash-filter"
          ariaLabel={t('trash.column.module')}
        />
      )}

      {olderLeftOut && (
        <p className="text-sm text-muted-foreground" data-testid="trash-older-left-out">
          {t('trash.olderLeftOut')}
        </p>
      )}

      <div className="flex min-h-0 flex-1 flex-col">
        <DataTable<TrashRow>
          columns={columns}
          data={rows}
          loading={loading && items.length === 0}
          filterFn={filterFn}
          onVisibleRowsChange={setVisible}
          onRowClick={(r) => setSelected(r.raw)}
          ariaLabel={t('trash.pageTitle')}
          emptyState={t('trash.emptyTitle')}
          emptyDescription={t('trash.emptyDesc')}
          filterPlaceholder={t('trash.filterPlaceholder')}
        />
      </div>

      <ConfirmDialog
        open={confirmItem !== null}
        onOpenChange={(o) => !o && setConfirmItem(null)}
        title={t('trash.restoreTitle')}
        description={
          confirmItem
            ? t('trash.restoreBody', {
                module: entityLabel(confirmItem.entity, t),
                name: `${confirmItem.code} · ${confirmItem.name}`,
              })
            : ''
        }
        confirmLabel={t('trash.restore')}
        onConfirm={async () => {
          const it = confirmItem
          setConfirmItem(null)
          if (it) await restore(it)
        }}
        testId="trash-restore-confirm"
      />

      <Dialog open={selected !== null} onOpenChange={(o) => !o && setSelected(null)}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{t('trash.snapshotTitle')}</DialogTitle>
            <DialogDescription>
              {selected
                ? t('trash.snapshotMeta', {
                    module: entityLabel(selected.entity, t),
                    by: selected.deletedBy ?? t('trash.unknownUser'),
                    time: f.dateTime(selected.deletedAt),
                  })
                : ''}
            </DialogDescription>
          </DialogHeader>
          {selected && (
            <div className="flex flex-col gap-3" data-testid="trash-snapshot">
              <div className="rounded-md border bg-muted/30 p-3">
                <div className="font-mono text-xs text-muted-foreground">{selected.code}</div>
                <div className="font-semibold">{selected.name}</div>
              </div>
              {snapshotFields.length > 0 ? (
                <dl className="grid grid-cols-[minmax(8rem,auto)_1fr] gap-x-4 gap-y-1.5 text-sm">
                  {snapshotFields.map(([k, v]) => (
                    <div key={k} className="contents">
                      <dt className="text-xs text-muted-foreground">{fieldLabel(k, t)}</dt>
                      <dd className="break-all text-xs">{formatAuditValue(k, v, t, f)}</dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <p className="text-sm text-muted-foreground">{t('trash.noSnapshot')}</p>
              )}
              <DialogFooter className="gap-2">
                {selected.canRestore && (
                  <Button
                    type="button"
                    variant="outline"
                    className="gap-1.5"
                    onClick={() => {
                      const it = selected
                      setSelected(null)
                      setConfirmItem(it)
                    }}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    {t('trash.restore')}
                  </Button>
                )}
                <Button type="button" onClick={() => setSelected(null)}>
                  {t('common.close')}
                </Button>
              </DialogFooter>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
