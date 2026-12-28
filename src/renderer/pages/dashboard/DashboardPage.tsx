/**
 * DashboardPage — headline KPIs from the GL (reports:dashboardSummary:
 * net revenue, gross profit, net profit, AR/AP with overdue, cash & bank)
 * plus a customizable widget grid (revenue chart, notifications, recent
 * activity, aging, top customers, pipeline, inventory…).
 *
 * KPI values never overflow: fluid font size, no-break money strings, and
 * a 3-column grid until there is room for six across.
 */
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { GettingStartedCard } from '@renderer/help/GettingStartedCard'
import { useT } from '@renderer/i18n/LocaleProvider'
import { downloadExcelTemplate } from '@renderer/import/templateUtils'
import { toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { useCountUp } from '@renderer/lib/useCountUp'
import { cn } from '@renderer/lib/utils'
import { useReportData } from '@renderer/pages/reports/reportKit'
import { useRoute } from '@renderer/router'
import type { DashboardSummary } from '@shared/ipc'
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Coins,
  CreditCard,
  FileSpreadsheet,
  Landmark,
  type LucideIcon,
  Plus,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  TrendingUp,
  Wallet,
} from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'
import { overdueOf } from './AgingChart'
import { formatPercent, noBreakMoney, ratioPct } from './chartUtils'
import { DynamicWidget } from './DynamicWidget'
import { TIMEFRAMES, type Timeframe, timeframeRange } from './types'
import { WidgetConfigDialog } from './WidgetConfigDialog'
import {
  type DashboardWidgetConfig,
  DEFAULT_WIDGETS,
  loadSavedWidgets,
  saveWidgetsToStorage,
  type WidgetColSpan,
} from './widgetConfig'

const SPAN_CLASS: Record<WidgetColSpan, string> = {
  4: 'md:col-span-6 xl:col-span-4',
  6: 'md:col-span-6',
  8: 'md:col-span-12 xl:col-span-8',
  12: 'md:col-span-12',
}

export function DashboardPage() {
  const t = useT()
  const f = useFormatters()
  const { navigate } = useRoute()
  const toast = useOptionalToast()?.toast ?? null

  const [timeframe, setTimeframe] = useState<Timeframe>('30d')
  const [refreshKey, setRefreshKey] = useState(0)
  const [refreshedAt, setRefreshedAt] = useState<Date>(() => new Date())
  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshKey re-anchors "today" on Refresh
  const range = useMemo(() => timeframeRange(timeframe), [timeframe, refreshKey])

  const [widgets, setWidgets] = useState<DashboardWidgetConfig[]>(loadSavedWidgets)
  const [isEditMode, setIsEditMode] = useState(false)
  const [editingWidget, setEditingWidget] = useState<DashboardWidgetConfig | null>(null)
  const [configOpen, setConfigOpen] = useState(false)
  const [dragId, setDragId] = useState<string | null>(null)
  const [overId, setOverId] = useState<string | null>(null)

  const summaryState = useReportData<DashboardSummary>(
    `summary:${range.from}:${range.to}:${refreshKey}`,
    async () => {
      const res = await window.api.getDashboardSummary(range)
      setRefreshedAt(new Date())
      return res.ok ? { ok: true as const, data: res.summary } : res
    }
  )
  const summary = summaryState.data

  const persist = useCallback((next: DashboardWidgetConfig[]) => {
    saveWidgetsToStorage(next)
    return next
  }, [])

  const saveWidget = (updated: DashboardWidgetConfig) => {
    setWidgets((prev) => {
      const idx = prev.findIndex((w) => w.id === updated.id)
      return persist(
        idx >= 0 ? prev.map((w) => (w.id === updated.id ? updated : w)) : [...prev, updated]
      )
    })
    toast?.({ title: t('dash.toast.saved') })
  }
  const deleteWidget = (id: string) => {
    setWidgets((prev) => persist(prev.filter((w) => w.id !== id)))
    toast?.({ title: t('dash.toast.deleted') })
  }
  const move = (id: string, delta: -1 | 1) =>
    setWidgets((prev) => {
      const i = prev.findIndex((w) => w.id === id)
      const j = i + delta
      if (i < 0 || j < 0 || j >= prev.length) return prev
      const next = [...prev]
      const a = next[i]
      const b = next[j]
      if (!a || !b) return prev
      next[i] = b
      next[j] = a
      return persist(next)
    })
  const setSpan = (id: string, colSpan: WidgetColSpan) =>
    setWidgets((prev) => persist(prev.map((w) => (w.id === id ? { ...w, colSpan } : w))))
  const resetLayout = () => {
    setWidgets(persist(DEFAULT_WIDGETS))
    toast?.({ title: t('dash.toast.reset') })
  }
  const drop = (targetId: string, sourceId: string | null) => {
    setDragId(null)
    setOverId(null)
    if (!sourceId || sourceId === targetId) return
    setWidgets((prev) => {
      const from = prev.findIndex((w) => w.id === sourceId)
      const to = prev.findIndex((w) => w.id === targetId)
      if (from < 0 || to < 0) return prev
      const next = [...prev]
      const [removed] = next.splice(from, 1)
      if (removed) next.splice(to, 0, removed)
      return persist(next)
    })
  }

  const template = (entity: 'item' | 'customer' | 'supplier') => {
    downloadExcelTemplate(entity)
    toast?.({ title: t('dash.import.downloaded', { name: t(`dash.import.template.${entity}`) }) })
  }

  return (
    <div className="flex flex-col gap-5 p-6" data-testid="dashboard-page">
      <header className="flex flex-col justify-between gap-3 border-b pb-4 lg:flex-row lg:items-center">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight">{t('nav.dashboard')}</h1>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t('dash.subtitle', { time: f.dateTime(refreshedAt) })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <fieldset
            className="m-0 flex min-w-0 items-center rounded-lg border bg-muted/40 p-0.5 text-xs"
            aria-label={t('dash.period.label')}
            data-testid="dashboard-period"
          >
            {TIMEFRAMES.map((tf) => (
              <button
                key={tf}
                type="button"
                aria-pressed={timeframe === tf}
                onClick={() => setTimeframe(tf)}
                className={cn(
                  'rounded-md px-2.5 py-1 font-medium transition-colors',
                  timeframe === tf
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                )}
                data-testid={`dashboard-period-${tf}`}
              >
                {t(`dash.period.${tf}`)}
              </button>
            ))}
          </fieldset>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="outline" size="sm" data-testid="dashboard-import-menu">
                <FileSpreadsheet className="text-emerald-700 dark:text-emerald-400" />
                {t('dash.import.menu')}
                <ChevronDown className="text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64 text-xs">
              <DropdownMenuLabel className="text-[0.6875rem] text-muted-foreground">
                {t('dash.import.templates')}
              </DropdownMenuLabel>
              {(['item', 'customer', 'supplier'] as const).map((e) => (
                <DropdownMenuItem
                  key={e}
                  onClick={() => template(e)}
                  className="cursor-pointer gap-2 py-2"
                >
                  <FileSpreadsheet className="size-4 text-emerald-700 dark:text-emerald-400" />
                  <span className="flex flex-col">
                    <span className="font-semibold">{t(`dash.import.template.${e}`)}</span>
                    <span className="text-[0.6875rem] text-muted-foreground">
                      {t(`dash.import.columns.${e}`)}
                    </span>
                  </span>
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-[0.6875rem] text-muted-foreground">
                {t('dash.import.goTo')}
              </DropdownMenuLabel>
              <DropdownMenuItem
                onClick={() => navigate('inventory')}
                className="cursor-pointer py-1.5"
              >
                {t('dash.import.toInventory')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => navigate('customers')}
                className="cursor-pointer py-1.5"
              >
                {t('dash.import.toCustomers')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => navigate('suppliers')}
                className="cursor-pointer py-1.5"
              >
                {t('dash.import.toSuppliers')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <Button
            type="button"
            variant={isEditMode ? 'default' : 'outline'}
            size="sm"
            onClick={() => setIsEditMode((v) => !v)}
            aria-pressed={isEditMode}
            data-testid="dashboard-customize"
          >
            <SlidersHorizontal />
            {isEditMode ? t('dash.edit.done') : t('dash.edit.customize')}
          </Button>

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setRefreshKey((k) => k + 1)}
            disabled={summaryState.loading}
            data-testid="dashboard-refresh"
          >
            <RefreshCw className={cn(summaryState.loading && 'animate-spin')} />
            {t('dash.refresh')}
          </Button>
        </div>
      </header>

      {isEditMode && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-blue-200 bg-blue-50/70 p-3 text-xs dark:border-blue-900/60 dark:bg-blue-950/30">
          <span className="text-blue-900 dark:text-blue-200">{t('dash.edit.banner')}</span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setEditingWidget(null)
                setConfigOpen(true)
              }}
              data-testid="dashboard-add-widget"
            >
              <Plus />
              {t('dash.edit.add')}
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={resetLayout}>
              <RotateCcw />
              {t('dash.edit.reset')}
            </Button>
            <Button type="button" size="sm" onClick={() => setIsEditMode(false)}>
              <Check />
              {t('dash.edit.done')}
            </Button>
          </div>
        </div>
      )}

      <GettingStartedCard />

      {summaryState.error && (
        <div
          role="alert"
          className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          data-testid="dashboard-error"
        >
          {summaryState.error}
        </div>
      )}

      <KpiRow summary={summary} loading={summaryState.loading && !summary} />

      <ul className="grid grid-cols-1 gap-5 md:grid-cols-12">
        {widgets.map((widget, idx) => (
          <li
            key={widget.id}
            draggable={isEditMode}
            onDragStart={(e) => {
              e.dataTransfer.setData('text/plain', widget.id)
              setDragId(widget.id)
            }}
            onDragOver={(e) => {
              if (!isEditMode) return
              e.preventDefault()
              if (dragId && dragId !== widget.id) setOverId(widget.id)
            }}
            onDragLeave={() => setOverId(null)}
            onDragEnd={() => {
              setDragId(null)
              setOverId(null)
            }}
            onDrop={(e) => {
              e.preventDefault()
              drop(widget.id, e.dataTransfer.getData('text/plain') || dragId)
            }}
            className={cn(
              'min-w-0',
              SPAN_CLASS[widget.colSpan],
              dragId === widget.id && 'opacity-40',
              overId === widget.id && 'rounded-xl ring-2 ring-blue-500 ring-offset-2'
            )}
          >
            <DynamicWidget
              widget={widget}
              isEditMode={isEditMode}
              summary={summary}
              range={range}
              refreshKey={refreshKey}
              onEdit={(w) => {
                setEditingWidget(w)
                setConfigOpen(true)
              }}
              onDelete={deleteWidget}
              onMoveUp={(id) => move(id, -1)}
              onMoveDown={(id) => move(id, 1)}
              onSetColSpan={setSpan}
              isFirst={idx === 0}
              isLast={idx === widgets.length - 1}
            />
          </li>
        ))}
      </ul>

      <WidgetConfigDialog
        open={configOpen}
        onOpenChange={setConfigOpen}
        widget={editingWidget}
        onSave={saveWidget}
      />
    </div>
  )
}

// ── KPI row ──────────────────────────────────────────────────────────────────

function KpiRow({ summary, loading }: { summary: DashboardSummary | null; loading: boolean }) {
  const t = useT()
  const f = useFormatters()
  const { navigate } = useRoute()
  if (loading || !summary) {
    return (
      <div
        className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border bg-border shadow-xs sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6"
        aria-busy="true"
      >
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div key={i} className="flex h-[7.25rem] flex-col gap-3 bg-card p-5">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-6 w-36" />
            <Skeleton className="h-3 w-28" />
          </div>
        ))}
      </div>
    )
  }
  // One size for the whole row: the longest amount decides it.
  const chars = Math.max(
    ...[
      summary.netRevenue,
      summary.grossProfit,
      summary.netProfit,
      summary.ar.total,
      summary.ap.total,
      summary.cash.total,
    ].map((v) => f.money(v).length)
  )
  const pct = (a: string) => formatPercent(ratioPct(a, summary.netRevenue), f.locale)
  return (
    <div
      className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border bg-border shadow-xs sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6"
      data-testid="dashboard-kpis"
    >
      <KpiCard
        chars={chars}
        id="net-revenue"
        icon={TrendingUp}
        label={t('dash.kpi.netRevenue')}
        value={summary.netRevenue}
        hint={t('dash.kpi.netRevenueHint')}
        onOpen={() => navigate('reports')}
      />
      <KpiCard
        chars={chars}
        id="gross-profit"
        icon={Coins}
        label={t('dash.kpi.grossProfit')}
        value={summary.grossProfit}
        hint={t('dash.kpi.marginHint', { pct: pct(summary.grossProfit) })}
        onOpen={() => navigate('reports')}
      />
      <KpiCard
        chars={chars}
        id="net-profit"
        icon={Wallet}
        label={t('dash.kpi.netProfit')}
        value={summary.netProfit}
        hint={t('dash.kpi.marginHint', { pct: pct(summary.netProfit) })}
        onOpen={() => navigate('reports')}
      />
      <KpiCard
        chars={chars}
        id="receivables"
        icon={CreditCard}
        label={t('dash.kpi.receivables')}
        value={summary.ar.total}
        hint={t('dash.kpi.overdueHint', { amount: f.money(overdueOf(summary.ar)) })}
        warn={toDecimalSafe(overdueOf(summary.ar)).gt(0)}
        onOpen={() => navigate('sales')}
      />
      <KpiCard
        chars={chars}
        id="payables"
        icon={Landmark}
        label={t('dash.kpi.payables')}
        value={summary.ap.total}
        hint={t('dash.kpi.overdueHint', { amount: f.money(overdueOf(summary.ap)) })}
        warn={toDecimalSafe(overdueOf(summary.ap)).gt(0)}
        onOpen={() => navigate('purchasing')}
      />
      <KpiCard
        chars={chars}
        id="cash"
        icon={Wallet}
        label={t('dash.kpi.cash')}
        value={summary.cash.total}
        hint={t('dash.kpi.inventoryHint', { amount: f.money(summary.inventoryValue) })}
        onOpen={() => navigate('reports')}
      />
    </div>
  )
}

export function KpiCard({
  id,
  icon: Icon,
  label,
  value,
  hint,
  warn,
  chars,
  onOpen,
}: {
  id: string
  icon: LucideIcon
  label: string
  value: string
  hint?: string | undefined
  /** The hint needs attention (money overdue). */
  warn?: boolean | undefined
  /** Characters the amount must have room for (default: its own length). */
  chars?: number | undefined
  onOpen?: (() => void) | undefined
}) {
  const f = useFormatters()
  const full = f.money(value)
  const shown = useCountUp(value, `kpi-${id}`)
  const neg = toDecimalSafe(value).isNegative()
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group @container flex min-w-0 flex-col gap-1.5 bg-card p-5 text-left transition-colors hover:bg-accent/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      data-testid={`kpi-${id}`}
    >
      <span className="flex w-full items-center gap-2 text-muted-foreground">
        <Icon className="size-4 shrink-0" aria-hidden />
        <span className="min-w-0 truncate text-xs font-medium">{label}</span>
        <ArrowUpRight
          className="ml-auto size-3.5 shrink-0 text-primary opacity-0 transition-opacity group-hover:opacity-100"
          aria-hidden
        />
      </span>
      <span
        className={cn(
          'block w-full truncate whitespace-nowrap font-semibold tracking-tight tabular-nums leading-tight',
          neg && 'text-red-600 dark:text-red-400'
        )}
        // A character of this font is at most 0.6em wide here, so the amount fits its box.
        style={{
          fontSize: `clamp(0.875rem, ${100 / (0.6 * (chars ?? full.length))}cqi, 1.625rem)`,
        }}
        title={full}
        data-testid={`kpi-${id}-value`}
      >
        {noBreakMoney(f.money(shown))}
      </span>
      {hint && (
        <span
          className={cn(
            'block w-full truncate text-xs text-muted-foreground',
            warn && 'text-amber-700 dark:text-amber-400'
          )}
          title={hint}
        >
          {hint}
        </span>
      )}
    </button>
  )
}
