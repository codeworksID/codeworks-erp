/**
 * One configurable dashboard widget: card chrome (title, chart-type badge,
 * edit toolbar in customize mode) around a body chosen by data source ×
 * chart type. Bodies that need their own data load it themselves for the
 * dashboard period; GL figures come from the shared dashboard summary.
 */
import { fetchNotifications } from '@renderer/components/notifications/NotificationsBell'
import { NotificationsList } from '@renderer/components/notifications/NotificationsList'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@renderer/components/ui/card'
import { useT } from '@renderer/i18n/LocaleProvider'
import { toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { useReportData } from '@renderer/pages/reports/reportKit'
import { bucketLabel } from '@renderer/pages/reports/reportUtils'
import { useRoute } from '@renderer/router'
import type { DashboardSummary } from '@shared/ipc'
import {
  Activity,
  ArrowDown,
  ArrowUp,
  BarChart3,
  Bell,
  GripVertical,
  LineChart,
  Pencil,
  PieChart as PieIcon,
  Table as TableIcon,
  Trash2,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { AGING_KEYS, AgingChart } from './AgingChart'
import { InventoryWidget } from './InventoryWidget'
import { PipelineChart, pipelineSlices } from './PipelineChart'
import { RecentTransactions } from './RecentTransactions'
import { RevenueChart } from './RevenueChart'
import {
  COL_SPANS,
  type DashboardWidgetConfig,
  type WidgetChartType,
  type WidgetColSpan,
} from './widgetConfig'
import {
  inventoryValue,
  PIPELINE_KEYS,
  type Range,
  useInventoryTotals,
  usePartyStats,
  usePipeline,
} from './widgetData'
import {
  CHART_COLORS,
  GenericBarChart,
  GenericDataTable,
  GenericDonutChart,
  GenericKpiMetric,
} from './widgetRenderers'

export interface DynamicWidgetProps {
  widget: DashboardWidgetConfig
  isEditMode: boolean
  summary: DashboardSummary | null
  range: Range
  refreshKey: number
  onEdit: (widget: DashboardWidgetConfig) => void
  onDelete: (widgetId: string) => void
  onMoveUp: (widgetId: string) => void
  onMoveDown: (widgetId: string) => void
  onSetColSpan: (widgetId: string, colSpan: WidgetColSpan) => void
  isFirst: boolean
  isLast: boolean
}

const CHART_ICON: Record<WidgetChartType, typeof BarChart3> = {
  area_line: LineChart,
  bar_chart: BarChart3,
  pie_donut: PieIcon,
  data_table: TableIcon,
  kpi_metric: Activity,
}

function Skeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div className="flex flex-col gap-2" aria-busy="true" data-testid="widget-skeleton">
      {Array.from({ length: rows }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder rows
        <div key={i} className="h-8 skeleton rounded-md" />
      ))}
    </div>
  )
}

// ── Bodies ─────────────────────────────────────────────────────────────────

function FinancialsBody({
  summary,
  chartType,
}: {
  summary: DashboardSummary
  chartType: WidgetChartType
}) {
  const t = useT()
  const f = useFormatters()
  if (chartType === 'kpi_metric') {
    return (
      <GenericKpiMetric
        title={t('dash.kpi.netProfit')}
        value={summary.netProfit}
        subLabel={t('dash.source.financials.kpiHint')}
        breakdown={[
          { id: 'rev', label: t('dash.kpi.netRevenue'), value: summary.netRevenue },
          { id: 'cogs', label: t('dash.kpi.cogs'), value: summary.cogs },
          { id: 'gross', label: t('dash.kpi.grossProfit'), value: summary.grossProfit },
          { id: 'opex', label: t('dash.kpi.opex'), value: summary.operatingExpenses },
        ]}
      />
    )
  }
  if (chartType === 'data_table') {
    return (
      <GenericDataTable
        headers={[t('dash.table.period'), t('dash.table.netProfit'), t('dash.table.revenue')]}
        limit={12}
        rows={[...summary.series].reverse().map((s) => ({
          id: s.key,
          col1: bucketLabel(s.key, summary.granularity, f.locale, t('dash.chart.weekOf')),
          col2: f.money(s.netProfit),
          amount: s.revenue,
        }))}
      />
    )
  }
  return (
    <RevenueChart
      series={summary.series}
      granularity={summary.granularity}
      variant={chartType === 'area_line' ? 'line' : 'bar'}
    />
  )
}

function AgingBody({
  summary,
  chartType,
}: {
  summary: DashboardSummary
  chartType: WidgetChartType
}) {
  const t = useT()
  const f = useFormatters()
  if (chartType === 'kpi_metric') {
    return (
      <GenericKpiMetric
        title={t('dash.aging.netWorking')}
        value={toDecimalSafe(summary.ar.total).minus(toDecimalSafe(summary.ap.total)).toFixed()}
        subLabel={t('dash.aging.netWorkingHint')}
        breakdown={[
          { id: 'ar', label: t('dash.aging.receivables'), value: summary.ar.total },
          { id: 'ap', label: t('dash.aging.payables'), value: summary.ap.total },
          { id: 'cash', label: t('dash.aging.cash'), value: summary.cash.total },
        ]}
      />
    )
  }
  if (chartType === 'data_table') {
    return (
      <GenericDataTable
        headers={[t('dash.table.age'), t('dash.aging.payables'), t('dash.aging.receivables')]}
        rows={AGING_KEYS.map((k) => ({
          id: k,
          col1: t(`dash.aging.bucket.${k}`),
          col2: f.money(summary.ap.buckets[k]),
          amount: summary.ar.buckets[k],
        }))}
      />
    )
  }
  return <AgingChart summary={summary} />
}

function PartyBody({
  kind,
  chartType,
  range,
  refreshKey,
}: {
  kind: 'customer' | 'supplier'
  chartType: WidgetChartType
  range: Range
  refreshKey: number
}) {
  const t = useT()
  const { navigate } = useRoute()
  const { data, loading } = usePartyStats(kind, range, refreshKey)
  if (loading && !data) return <Skeleton />
  const rows = [...(data?.rows ?? [])].sort((a, b) =>
    toDecimalSafe(b.net).comparedTo(toDecimalSafe(a.net))
  )
  const route = kind === 'customer' ? 'customerDetail' : 'supplierDetail'
  const docs = (n: number) =>
    t(kind === 'customer' ? 'dash.party.invoices' : 'dash.party.bills', { count: n })
  if (chartType === 'pie_donut') {
    return (
      <GenericDonutChart
        centerLabel={t('dash.party.total')}
        slices={rows.slice(0, 6).map((r, i) => ({
          id: r.partyId,
          label: r.name,
          value: r.net,
          color:
            CHART_COLORS[(i + (kind === 'supplier' ? 2 : 0)) % CHART_COLORS.length] ?? '#2563eb',
          subText: docs(r.documentCount),
        }))}
      />
    )
  }
  if (chartType === 'kpi_metric') {
    return (
      <GenericKpiMetric
        title={t(kind === 'customer' ? 'dash.party.salesTotal' : 'dash.party.purchasesTotal')}
        value={data?.totals.net ?? '0'}
        subLabel={t('dash.party.partyCount', { count: rows.length })}
        breakdown={rows.slice(0, 4).map((r) => ({ id: r.partyId, label: r.name, value: r.net }))}
      />
    )
  }
  if (chartType === 'data_table') {
    return (
      <GenericDataTable
        headers={[
          t(kind === 'customer' ? 'dash.party.customer' : 'dash.party.supplier'),
          t('dash.party.documents'),
          t('dash.party.net'),
        ]}
        rows={rows.map((r) => ({
          id: r.partyId,
          col1: r.name,
          col2: docs(r.documentCount),
          amount: r.net,
          onOpen: () => navigate(route, { id: r.partyId }),
        }))}
      />
    )
  }
  return (
    <GenericBarChart
      items={rows.slice(0, 6).map((r) => ({
        id: r.partyId,
        label: r.name,
        value: r.net,
        subText: docs(r.documentCount),
        colorClass: kind === 'customer' ? 'bg-blue-600' : 'bg-amber-600',
        onOpen: () => navigate(route, { id: r.partyId }),
      }))}
    />
  )
}

function PipelineBody({
  chartType,
  range,
  refreshKey,
}: {
  chartType: WidgetChartType
  range: Range
  refreshKey: number
}) {
  const t = useT()
  const { data, loading } = usePipeline(range, refreshKey)
  if (loading && !data) return <Skeleton />
  if (!data) return null
  if (chartType === 'bar_chart') {
    return (
      <GenericBarChart
        items={pipelineSlices(data, t).map((s) => ({
          id: s.id,
          label: s.label,
          value: s.value,
          subText: s.subText,
        }))}
      />
    )
  }
  if (chartType === 'kpi_metric') {
    const total = PIPELINE_KEYS.reduce(
      (a, k) => a.plus(toDecimalSafe(data.buckets[k].amount)),
      toDecimalSafe(0)
    ).toFixed()
    return (
      <GenericKpiMetric
        title={t('dash.pipeline.total')}
        value={total}
        subLabel={t('dash.pipeline.summary', {
          invoices: data.invoices,
          orders: data.orders,
          quotes: data.quotes,
        })}
        breakdown={pipelineSlices(data, t).map((s) => ({
          id: s.id,
          label: s.label,
          value: s.value,
        }))}
      />
    )
  }
  if (chartType === 'data_table') {
    return (
      <GenericDataTable
        headers={[t('dash.table.status'), t('dash.party.documents'), t('dash.table.amount')]}
        rows={pipelineSlices(data, t).map((s) => ({
          id: s.id,
          col1: s.label,
          col2: s.subText,
          amount: s.value,
        }))}
      />
    )
  }
  return <PipelineChart data={data} />
}

function InventoryBody({
  chartType,
  refreshKey,
}: {
  chartType: WidgetChartType
  refreshKey: number
}) {
  const t = useT()
  const f = useFormatters()
  const { navigate } = useRoute()
  const { data, loading } = useInventoryTotals(refreshKey)
  if (loading && !data) return <Skeleton />
  const rows = data ?? []
  const byValue = [...rows].sort((a, b) =>
    toDecimalSafe(b.stockValue).comparedTo(toDecimalSafe(a.stockValue))
  )
  if (chartType === 'bar_chart') {
    return (
      <GenericBarChart
        items={byValue.slice(0, 6).map((r) => ({
          id: r.itemId,
          label: `${r.sku} · ${r.name}`,
          value: r.stockValue,
          subText: `${f.qty(r.qty)} ${r.uom}`,
          colorClass: 'bg-purple-600',
          onOpen: () => navigate('itemDetail', { id: r.itemId }),
        }))}
      />
    )
  }
  if (chartType === 'pie_donut') {
    return (
      <GenericDonutChart
        centerLabel={t('dash.inventory.totalValue')}
        slices={byValue.slice(0, 6).map((r, i) => ({
          id: r.itemId,
          label: r.name,
          value: r.stockValue,
          color: CHART_COLORS[(i + 3) % CHART_COLORS.length] ?? '#8b5cf6',
        }))}
      />
    )
  }
  if (chartType === 'kpi_metric') {
    return (
      <GenericKpiMetric
        title={t('dash.inventory.totalValue')}
        value={inventoryValue(rows)}
        subLabel={t('dash.inventory.itemCount', { count: rows.length })}
        breakdown={byValue
          .slice(0, 4)
          .map((r) => ({ id: r.itemId, label: r.name, value: r.stockValue }))}
      />
    )
  }
  return <InventoryWidget rows={rows} />
}

function NotificationsBody({ refreshKey }: { refreshKey: number }) {
  const { data, loading } = useReportData(`notifications:${refreshKey}`, async () => ({
    ok: true as const,
    data: await fetchNotifications(),
  }))
  return (
    <div className="max-h-[27.5rem] overflow-y-auto pr-1">
      <NotificationsList
        notifications={data ?? []}
        loading={loading}
        testId="dashboard-notifications"
      />
    </div>
  )
}

// ── Card ───────────────────────────────────────────────────────────────────

export function DynamicWidget({
  widget,
  isEditMode,
  summary,
  range,
  refreshKey,
  onEdit,
  onDelete,
  onMoveUp,
  onMoveDown,
  onSetColSpan,
  isFirst,
  isLast,
}: DynamicWidgetProps) {
  const t = useT()
  const title = widget.title || t(`dash.source.${widget.dataSource}.title`)
  const Icon = widget.dataSource === 'notifications' ? Bell : CHART_ICON[widget.chartType]

  const needsSummary = widget.dataSource === 'financials' || widget.dataSource === 'cash_flow_aging'
  let body: ReactNode
  if (needsSummary && !summary) {
    body = <Skeleton rows={6} />
  } else if (widget.dataSource === 'financials' && summary) {
    body = <FinancialsBody summary={summary} chartType={widget.chartType} />
  } else if (widget.dataSource === 'cash_flow_aging' && summary) {
    body = <AgingBody summary={summary} chartType={widget.chartType} />
  } else if (widget.dataSource === 'customers' || widget.dataSource === 'suppliers') {
    body = (
      <PartyBody
        kind={widget.dataSource === 'customers' ? 'customer' : 'supplier'}
        chartType={widget.chartType}
        range={range}
        refreshKey={refreshKey}
      />
    )
  } else if (widget.dataSource === 'sales_pipeline') {
    body = <PipelineBody chartType={widget.chartType} range={range} refreshKey={refreshKey} />
  } else if (widget.dataSource === 'inventory') {
    body = <InventoryBody chartType={widget.chartType} refreshKey={refreshKey} />
  } else if (widget.dataSource === 'recent_activity') {
    body = <RecentTransactions refreshKey={refreshKey} />
  } else if (widget.dataSource === 'notifications') {
    body = <NotificationsBody refreshKey={refreshKey} />
  }

  return (
    <Card
      className={cn(
        'flex h-full flex-col border-border/80 shadow-xs transition-shadow',
        isEditMode && 'border-blue-400 ring-2 ring-blue-500/40'
      )}
      data-testid={`widget-${widget.id}`}
    >
      {isEditMode && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-t-xl border-b border-blue-200 bg-blue-50/80 px-3 py-2 text-xs dark:border-blue-900/60 dark:bg-blue-950/40">
          <div className="flex min-w-0 items-center gap-1.5 font-medium text-blue-800 dark:text-blue-300">
            <span
              className="cursor-grab rounded p-1 text-blue-600 hover:bg-blue-200/60 active:cursor-grabbing dark:text-blue-400 dark:hover:bg-blue-900/60"
              title={t('dash.edit.drag')}
            >
              <GripVertical className="size-4" aria-hidden />
            </span>
            <span className="truncate">{t(`dash.source.${widget.dataSource}.label`)}</span>
          </div>
          <div className="flex items-center gap-1">
            <div className="mr-1 flex items-center rounded-md border bg-background p-0.5">
              {COL_SPANS.map((span) => (
                <button
                  key={span}
                  type="button"
                  onClick={() => onSetColSpan(widget.id, span)}
                  aria-pressed={widget.colSpan === span}
                  className={cn(
                    'rounded px-1.5 py-0.5 text-[0.6875rem] font-semibold transition-colors',
                    widget.colSpan === span
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                  title={t('dash.edit.widthTitle', { span })}
                >
                  {span === 12 ? t('dash.edit.full') : `${span}/12`}
                </button>
              ))}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={isFirst}
              onClick={() => onMoveUp(widget.id)}
              className="h-7 w-7 p-0"
              title={t('dash.edit.moveUp')}
              aria-label={t('dash.edit.moveUp')}
            >
              <ArrowUp className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={isLast}
              onClick={() => onMoveDown(widget.id)}
              className="h-7 w-7 p-0"
              title={t('dash.edit.moveDown')}
              aria-label={t('dash.edit.moveDown')}
            >
              <ArrowDown className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onEdit(widget)}
              className="h-7 gap-1 bg-background px-2 text-xs"
              data-testid={`widget-edit-${widget.id}`}
            >
              <Pencil className="size-3" />
              {t('dash.edit.edit')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onDelete(widget.id)}
              className="h-7 w-7 p-0 text-destructive hover:bg-destructive/10"
              title={t('dash.edit.delete')}
              aria-label={t('dash.edit.delete')}
              data-testid={`widget-delete-${widget.id}`}
            >
              <Trash2 className="size-3.5" />
            </Button>
          </div>
        </div>
      )}

      <CardHeader className="px-5 pb-0 pt-5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <CardTitle className="truncate text-base font-semibold">{title}</CardTitle>
          </div>
          {widget.dataSource !== 'notifications' && widget.dataSource !== 'recent_activity' && (
            <Badge
              variant="outline"
              className="shrink-0 text-[0.6875rem] font-normal text-muted-foreground"
            >
              {t(`dash.chart.type.${widget.chartType}`)}
            </Badge>
          )}
        </div>
        <CardDescription className="text-xs">
          {t(`dash.source.${widget.dataSource}.description`)}
        </CardDescription>
      </CardHeader>

      <CardContent className="flex min-h-0 flex-1 flex-col px-5 pb-5 pt-4">{body}</CardContent>
    </Card>
  )
}
