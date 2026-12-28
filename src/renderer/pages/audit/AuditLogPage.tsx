/**
 * AuditLogPage — admin-only audit log viewer (plan todo 30).
 *
 * Read-only surface over the `audit_log` table:
 *   - Filters: entity (translated), action, actor, local date range.
 *   - Table: Waktu · Pelaku · Aksi · Entitas · Data (document number /
 *     code — name resolved from the snapshot, linked to its detail page)
 *     · Perubahan (changed field names).
 *   - Server-side pagination in the table card footer (never overlaps
 *     rows: the table fills the remaining height above it).
 *   - "Detail" opens a before/after diff (changed fields highlighted,
 *     "show all fields" toggle) with the raw JSON one click away.
 *
 * Admin gate: a non-admin user is redirected to the dashboard with a 403
 * toast; the handler enforces `role === 'admin'` server-side as well.
 * The audit log is append-only — no mutation path exists in the UI.
 */

import { useAuth } from '@renderer/auth/AuthContext'
import { DataTable, type DataTableProps } from '@renderer/components/DataTable'
import { type ReportColumn, ReportToolbar } from '@renderer/components/ReportToolbar'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import { type DateRange, DateRangePicker } from '@renderer/components/ui/date-range-picker'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { dateInputToEpochSeconds, useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import { useRoute } from '@renderer/router'
import type { AuditLogEntry } from '@shared/ipc'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import { ChevronLeft, ChevronRight, RotateCcw, ScrollText } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { changedFieldLabels, diffSnapshots, fieldLabel, formatAuditValue } from './auditDiff'
import { describeSnapshot, entityLabel, entityRoute, parseSnapshot } from './entityLabels'

/** Rows per server page (the IPC schema caps at 500). */
const PAGE_SIZE = 100

/** Mirrors `AUDIT_ACTIONS` in `src/main/audit/actions.ts`. */
const AUDIT_ACTIONS_LIST = [
  'create',
  'update',
  'save',
  'post',
  'void',
  'delete',
  'restore',
  'login',
  'logout',
  'license_activate',
  'license_deactivate',
  'backup',
  'restore_db',
] as const

const ACTION_VARIANT: Readonly<
  Record<string, 'success' | 'info' | 'destructive' | 'warning' | 'secondary'>
> = {
  create: 'success',
  update: 'info',
  save: 'info',
  post: 'success',
  void: 'destructive',
  delete: 'destructive',
  restore: 'warning',
  restore_db: 'warning',
}

type AuditRow = AuditLogEntry & {
  readonly entityText: string
  readonly subject: string | null
  readonly changes: string[]
  readonly actionText: string
}

const SESSION_TOKEN_KEY = 'erp.session'

/** Read the persisted session token (raw, not the sha256 hash). */
function readSessionToken(): string {
  try {
    return window.localStorage.getItem(SESSION_TOKEN_KEY) ?? ''
  } catch {
    return ''
  }
}

export function AuditLogPage() {
  const t = useT()
  const f = useFormatters()
  const { user, status } = useAuth()
  const toastCtx = useOptionalToast()
  const toast = toastCtx?.toast ?? null
  const { navigate } = useRoute()

  const [entity, setEntity] = useState<string>('')
  const [action, setAction] = useState<string>('')
  const [actor, setActor] = useState<string>('')
  const [range, setRange] = useState<DateRange>({ from: '', to: '' })

  const [entities, setEntities] = useState<string[]>([])
  const [rows, setRows] = useState<AuditLogEntry[]>([])
  const [total, setTotal] = useState<number>(0)
  const [offset, setOffset] = useState<number>(0)
  const [loading, setLoading] = useState<boolean>(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [detail, setDetail] = useState<AuditRow | null>(null)

  const isAdmin = user?.role === 'admin'

  // Admin gate: redirect + 403 toast once auth has settled.
  useEffect(() => {
    if (status === 'loading') return
    if (!isAdmin) {
      toast?.({
        title: t('auditLog.forbidden'),
        description: t('auditLog.forbiddenDetail'),
        variant: 'destructive',
      })
      navigate('dashboard')
    }
  }, [isAdmin, status, toast, t, navigate])

  const refresh = useCallback(async () => {
    const token = readSessionToken()
    if (!token) {
      setLoadError(t('auditLog.errorSession'))
      return
    }
    setLoading(true)
    setLoadError(null)
    try {
      const payload: {
        sessionToken: string
        entity?: string
        action?: string
        actorUsername?: string
        fromUtc?: number
        toUtc?: number
        limit: number
        offset: number
      } = { sessionToken: token, limit: PAGE_SIZE, offset }
      if (entity.trim()) payload.entity = entity.trim()
      if (action.trim()) payload.action = action.trim()
      if (actor.trim()) payload.actorUsername = actor.trim()
      const fromUtc = dateInputToEpochSeconds(range.from)
      const toUtc = dateInputToEpochSeconds(range.to, { endOfDay: true })
      if (fromUtc !== null) payload.fromUtc = fromUtc
      if (toUtc !== null) payload.toUtc = toUtc

      const res = await window.api.auditList(payload)
      if (res.ok) {
        setRows(res.rows)
        setTotal(res.total)
      } else {
        setLoadError(t('auditLog.errorLoad', { reason: t(`audit.reason.${res.reason}`) }))
        setRows([])
        setTotal(0)
      }
    } catch (err) {
      setLoadError(plainError(err))
    } finally {
      setLoading(false)
    }
  }, [entity, action, actor, range, offset, t])

  useEffect(() => {
    if (!isAdmin) return
    const token = readSessionToken()
    if (!token) return
    void window.api
      .auditListEntities({ sessionToken: token })
      .then((res) => {
        if (res.ok) setEntities(res.entities)
      })
      .catch(() => {
        // The dropdown simply stays empty.
      })
  }, [isAdmin])

  useEffect(() => {
    if (!isAdmin) return
    void refresh()
  }, [refresh, isAdmin])

  const actionText = useCallback(
    (raw: string) => {
      const key = `auditLog.action.${raw}`
      const label = t(key)
      return label === key ? raw : label
    },
    [t]
  )

  const tableRows = useMemo<AuditRow[]>(
    () =>
      rows.map((row) => {
        const before = parseSnapshot(row.beforeJson)
        const after = parseSnapshot(row.afterJson)
        return {
          ...row,
          entityText: entityLabel(row.entity, t),
          subject: describeSnapshot(after) ?? describeSnapshot(before),
          changes:
            row.action === 'update' ? changedFieldLabels(diffSnapshots(before, after), t) : [],
          actionText: actionText(row.action),
        }
      }),
    [rows, t, actionText]
  )

  const columns = useMemo<DataTableProps<AuditRow>['columns']>(() => {
    const helper = legacyCreateColumnHelper<AuditRow & RowData>()
    return [
      helper.accessor('tsUtc', {
        header: t('auditLog.column.timestamp'),
        size: 150,
        cell: (info) => (
          <span className="whitespace-nowrap text-xs tabular-nums" data-testid="audit-row-ts">
            {f.dateTime(info.getValue())}
          </span>
        ),
      }),
      helper.accessor('actorUsername', {
        header: t('auditLog.column.actor'),
        size: 120,
        cell: (info) =>
          info.getValue() ?? (
            <span className="text-muted-foreground">{t('auditLog.systemActor')}</span>
          ),
      }),
      helper.accessor('actionText', {
        header: t('auditLog.column.action'),
        size: 120,
        cell: (info) => {
          const r = info.row.original as AuditRow
          return (
            <Badge variant={ACTION_VARIANT[r.action] ?? 'secondary'} data-testid="audit-row-action">
              {info.getValue()}
            </Badge>
          )
        },
      }),
      helper.accessor('entityText', {
        header: t('auditLog.column.entity'),
        size: 150,
        cell: (info) => <span data-testid="audit-row-entity">{info.getValue()}</span>,
      }),
      helper.accessor('subject', {
        header: t('audit.column.record'),
        cell: (info) => {
          const r = info.row.original as AuditRow
          return <RecordCell row={r} />
        },
      }),
      helper.display({
        id: 'changes',
        header: t('audit.column.changes'),
        cell: (info) => {
          const r = info.row.original as AuditRow
          const hasSnapshot = r.beforeJson !== null || r.afterJson !== null
          return (
            <div className="flex items-center justify-between gap-2">
              <span className="line-clamp-1 text-xs text-muted-foreground">
                {r.changes.length > 0
                  ? t('audit.changedFields', {
                      count: r.changes.length,
                      fields: r.changes.slice(0, 3).join(', '),
                    })
                  : '–'}
              </span>
              {hasSnapshot && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 shrink-0 text-xs"
                  onClick={(e) => {
                    e.stopPropagation()
                    setDetail(r)
                  }}
                  data-testid={`audit-row-detail-${r.id}`}
                >
                  {t('audit.viewChanges')}
                </Button>
              )}
            </div>
          )
        },
      }),
    ]
  }, [f, t])

  const reportColumns = useMemo<ReportColumn<AuditRow>[]>(
    () => [
      { header: t('auditLog.column.timestamp'), accessor: (r) => f.dateTime(r.tsUtc) },
      {
        header: t('auditLog.column.actor'),
        accessor: (r) => r.actorUsername ?? t('auditLog.systemActor'),
      },
      { header: t('auditLog.column.action'), accessor: (r) => r.actionText },
      { header: t('auditLog.column.entity'), accessor: (r) => r.entityText },
      { header: t('audit.column.record'), accessor: (r) => r.subject ?? r.entityId },
      { header: t('audit.column.changes'), accessor: (r) => r.changes.join(', ') },
    ],
    [f, t]
  )

  const resetFilters = useCallback(() => {
    setEntity('')
    setAction('')
    setActor('')
    setRange({ from: '', to: '' })
    setOffset(0)
  }, [])

  const pageStart = total === 0 ? 0 : offset + 1
  const pageEnd = total === 0 ? 0 : Math.min(offset + rows.length, total)

  if (!isAdmin && status !== 'loading') {
    return (
      <div className="flex h-full items-center justify-center p-6" data-testid="audit-forbidden">
        <p className="text-sm text-muted-foreground">{t('auditLog.forbiddenDetail')}</p>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 p-6" data-testid="audit-log-page">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b pb-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <ScrollText className="size-5" aria-hidden />
            <h1 className="text-2xl font-semibold tracking-tight">{t('auditLog.title')}</h1>
          </div>
          <p className="text-sm text-muted-foreground" data-testid="audit-total">
            {t('auditLog.totalRows', { count: total })}
          </p>
        </div>
        <div className="flex items-center gap-2" data-testid="audit-log-toolbar">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="gap-1.5"
            onClick={() => void refresh()}
            disabled={loading}
            data-testid="audit-filter-refresh"
          >
            <RotateCcw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
            {loading ? t('auditLog.refreshing') : t('auditLog.filters.refresh')}
          </Button>
          <ReportToolbar<AuditRow> tableId="audit-log" columns={reportColumns} data={tableRows} />
        </div>
      </header>

      <section
        className="flex flex-wrap items-end gap-3 rounded-lg border bg-card p-3"
        data-testid="audit-log-filters-card"
        aria-label={t('auditLog.filters.title')}
      >
        <div className="flex w-48 flex-col gap-1">
          <Label htmlFor="audit-filter-entity" className="text-xs">
            {t('auditLog.column.entity')}
          </Label>
          <Select
            value={entity || '__ALL__'}
            onValueChange={(v) => {
              setEntity(v === '__ALL__' ? '' : v)
              setOffset(0)
            }}
          >
            <SelectTrigger id="audit-filter-entity" data-testid="audit-filter-entity">
              <SelectValue placeholder={t('auditLog.filters.allEntities')} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__ALL__">{t('auditLog.filters.allEntities')}</SelectItem>
              {entities.map((e) => (
                <SelectItem key={e} value={e} data-testid={`audit-filter-entity-option-${e}`}>
                  {entityLabel(e, t)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex w-44 flex-col gap-1">
          <Label htmlFor="audit-filter-action" className="text-xs">
            {t('auditLog.column.action')}
          </Label>
          <Select
            value={action || '__ALL__'}
            onValueChange={(v) => {
              setAction(v === '__ALL__' ? '' : v)
              setOffset(0)
            }}
          >
            <SelectTrigger id="audit-filter-action" data-testid="audit-filter-action">
              <SelectValue placeholder={t('auditLog.filters.allActions')} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__ALL__">{t('auditLog.filters.allActions')}</SelectItem>
              {AUDIT_ACTIONS_LIST.map((a) => (
                <SelectItem key={a} value={a} data-testid={`audit-filter-action-option-${a}`}>
                  {actionText(a)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex w-44 flex-col gap-1">
          <Label htmlFor="audit-filter-actor" className="text-xs">
            {t('auditLog.column.actor')}
          </Label>
          <Input
            id="audit-filter-actor"
            data-testid="audit-filter-actor"
            value={actor}
            onChange={(e) => {
              setActor(e.target.value)
              setOffset(0)
            }}
            placeholder={t('auditLog.filters.actorPlaceholder')}
          />
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium">{t('audit.filters.period')}</span>
          <DateRangePicker
            value={range}
            onChange={(r) => {
              setRange(r)
              setOffset(0)
            }}
            testId="audit-filter"
          />
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={resetFilters}
          data-testid="audit-filter-reset"
        >
          {t('auditLog.filters.reset')}
        </Button>
      </section>

      <section
        className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border bg-card"
        data-testid="audit-log-table-card"
      >
        <div className="flex min-h-0 flex-1 flex-col p-3">
          {loadError !== null ? (
            <p className="text-sm text-destructive" data-testid="audit-load-error" role="alert">
              {loadError}
            </p>
          ) : (
            <DataTable<AuditRow>
              columns={columns}
              data={tableRows}
              loading={loading && rows.length === 0}
              onRowClick={(r) => (r.beforeJson !== null || r.afterJson !== null) && setDetail(r)}
              emptyState={t('auditLog.empty')}
              emptyDescription={t('audit.emptyDesc')}
              ariaLabel={t('auditLog.title')}
              showFooter={false}
            />
          )}
        </div>
        <footer
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t px-3 py-2 text-xs text-muted-foreground"
          data-testid="audit-pagination"
        >
          <span>{t('auditLog.pageRange', { start: pageStart, end: pageEnd, total })}</span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="gap-1"
              onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
              disabled={offset === 0 || loading}
              data-testid="audit-pagination-prev"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              {t('auditLog.prev')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="gap-1"
              onClick={() => setOffset(offset + PAGE_SIZE)}
              disabled={offset + PAGE_SIZE >= total || loading}
              data-testid="audit-pagination-next"
            >
              {t('auditLog.next')}
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        </footer>
      </section>

      <AuditDiffDialog row={detail} onClose={() => setDetail(null)} />
    </div>
  )
}

/** "Data" cell: readable identifier, linked to the record's detail page when it has one. */
function RecordCell({ row }: { row: AuditRow }) {
  const t = useT()
  const { navigate } = useRoute()
  const route = entityRoute(row.entity)
  const text = row.subject
  const canOpen = route !== null && row.action !== 'delete'
  if (!text) {
    return (
      <span
        className="font-mono text-[0.6875rem] text-muted-foreground"
        data-testid="audit-row-entityId"
      >
        {row.entityId.length > 12 ? `${row.entityId.slice(0, 8)}…` : row.entityId}
      </span>
    )
  }
  if (!canOpen || !route) {
    return (
      <span className="line-clamp-1" data-testid="audit-row-subject">
        {text}
      </span>
    )
  }
  return (
    <button
      type="button"
      className="line-clamp-1 text-left text-primary hover:underline"
      onClick={(e) => {
        e.stopPropagation()
        navigate(route, { id: row.entityId })
      }}
      title={t('audit.openRecord')}
      data-testid="audit-row-subject"
    >
      {text}
    </button>
  )
}

function AuditDiffDialog({ row, onClose }: { row: AuditRow | null; onClose: () => void }) {
  const t = useT()
  const f = useFormatters()
  const [showAll, setShowAll] = useState(false)
  const [showRaw, setShowRaw] = useState(false)

  useEffect(() => {
    if (row) {
      setShowAll(row.action !== 'update')
      setShowRaw(false)
    }
  }, [row])

  const before = useMemo(() => (row ? parseSnapshot(row.beforeJson) : null), [row])
  const after = useMemo(() => (row ? parseSnapshot(row.afterJson) : null), [row])
  const diff = useMemo(() => diffSnapshots(before, after), [before, after])
  const visible = showAll ? diff : diff.filter((d) => d.changed)
  const isSnapshotOnly = before === null || after === null

  const pretty = (json: string | null) => {
    if (json === null) return '–'
    try {
      return JSON.stringify(JSON.parse(json), null, 2)
    } catch {
      return json
    }
  }

  return (
    <Dialog open={row !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        className="max-h-[85vh] overflow-y-auto sm:max-w-3xl"
        data-testid="audit-diff-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {row ? `${row.actionText} · ${row.entityText}` : ''}
            {row?.subject ? ` · ${row.subject}` : ''}
          </DialogTitle>
          <DialogDescription>
            {row
              ? t('audit.detailMeta', {
                  actor: row.actorUsername ?? t('auditLog.systemActor'),
                  time: f.dateTime(row.tsUtc),
                })
              : ''}
          </DialogDescription>
        </DialogHeader>

        {row && (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {!isSnapshotOnly && (
                <Button
                  type="button"
                  size="sm"
                  variant={showAll ? 'secondary' : 'outline'}
                  onClick={() => setShowAll((v) => !v)}
                  data-testid="audit-diff-toggle-all"
                >
                  {showAll ? t('audit.onlyChanged') : t('audit.showAllFields')}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant={showRaw ? 'secondary' : 'ghost'}
                onClick={() => setShowRaw((v) => !v)}
                data-testid="audit-diff-toggle-raw"
              >
                {showRaw ? t('audit.hideRaw') : t('audit.showRaw')}
              </Button>
            </div>

            {showRaw ? (
              <div className="grid grid-cols-1 gap-2 md:grid-cols-2" data-testid="audit-raw-json">
                {(['before', 'after'] as const).map((side) => (
                  <div key={side} className="min-w-0">
                    <div className="mb-1 text-xs font-medium text-muted-foreground">
                      {t(side === 'before' ? 'auditLog.column.before' : 'auditLog.column.after')}
                    </div>
                    <pre className="max-h-80 overflow-auto rounded-md border bg-muted p-2 font-mono text-[0.6875rem] leading-relaxed">
                      {pretty(side === 'before' ? row.beforeJson : row.afterJson)}
                    </pre>
                  </div>
                ))}
              </div>
            ) : visible.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('audit.noChanges')}</p>
            ) : (
              <div className="overflow-x-auto rounded-md border">
                <table className="w-full text-sm" data-testid="audit-diff-table">
                  <thead>
                    <tr className="border-b bg-muted/40 text-xs text-muted-foreground">
                      <th className="w-1/4 px-3 py-2 text-left font-medium">{t('audit.field')}</th>
                      {before !== null && (
                        <th className="px-3 py-2 text-left font-medium">
                          {t('auditLog.column.before')}
                        </th>
                      )}
                      {after !== null && (
                        <th className="px-3 py-2 text-left font-medium">
                          {t('auditLog.column.after')}
                        </th>
                      )}
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {visible.map((d) => (
                      <tr
                        key={d.key}
                        className={cn(d.changed && 'bg-amber-50/60 dark:bg-amber-950/20')}
                        data-testid={`audit-diff-row-${d.key}`}
                        data-changed={d.changed ? 'true' : undefined}
                      >
                        <td className="px-3 py-1.5 align-top text-xs font-medium">
                          {fieldLabel(d.key, t)}
                        </td>
                        {before !== null && (
                          <td
                            className={cn(
                              'break-all px-3 py-1.5 align-top text-xs',
                              d.changed &&
                                'text-red-700 line-through decoration-red-400/60 dark:text-red-400'
                            )}
                          >
                            {formatAuditValue(d.key, d.before, t, f)}
                          </td>
                        )}
                        {after !== null && (
                          <td
                            className={cn(
                              'break-all px-3 py-1.5 align-top text-xs',
                              d.changed && 'font-semibold text-emerald-700 dark:text-emerald-400'
                            )}
                          >
                            {formatAuditValue(d.key, d.after, t, f)}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
