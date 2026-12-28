/**
 * Add / edit a dashboard widget: optional custom title (empty = the
 * translated default), data source, chart type (only those the source
 * supports) and width.
 */
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import { useT } from '@renderer/i18n/LocaleProvider'
import { cn } from '@renderer/lib/utils'
import {
  Activity,
  BarChart3,
  Check,
  LayoutGrid,
  LineChart,
  PieChart as PieIcon,
  Table as TableIcon,
} from 'lucide-react'
import { type FormEvent, useEffect, useState } from 'react'
import {
  CHART_TYPES,
  COL_SPANS,
  DATA_SOURCES,
  type DashboardWidgetConfig,
  SUPPORTED_CHARTS,
  type WidgetChartType,
  type WidgetColSpan,
  type WidgetDataSource,
} from './widgetConfig'

interface WidgetConfigDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  widget: DashboardWidgetConfig | null
  onSave: (widget: DashboardWidgetConfig) => void
}

const CHART_ICON: Record<WidgetChartType, typeof BarChart3> = {
  area_line: LineChart,
  bar_chart: BarChart3,
  pie_donut: PieIcon,
  data_table: TableIcon,
  kpi_metric: Activity,
}

export function WidgetConfigDialog({
  open,
  onOpenChange,
  widget,
  onSave,
}: WidgetConfigDialogProps) {
  const t = useT()
  const [title, setTitle] = useState('')
  const [dataSource, setDataSource] = useState<WidgetDataSource>('financials')
  const [chartType, setChartType] = useState<WidgetChartType>('bar_chart')
  const [colSpan, setColSpan] = useState<WidgetColSpan>(8)

  // Re-seed the form every time the dialog opens so a cancelled edit never leaks.
  useEffect(() => {
    if (!open) return
    setTitle(widget?.title ?? '')
    setDataSource(widget?.dataSource ?? 'financials')
    setChartType(widget?.chartType ?? 'bar_chart')
    setColSpan(widget?.colSpan ?? 8)
  }, [widget, open])

  const supported = SUPPORTED_CHARTS[dataSource]

  const pickSource = (ds: WidgetDataSource) => {
    setDataSource(ds)
    if (!SUPPORTED_CHARTS[ds].includes(chartType))
      setChartType(SUPPORTED_CHARTS[ds][0] ?? 'data_table')
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    onSave({
      id: widget?.id ?? `widget-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title: title.trim(),
      dataSource,
      chartType,
      colSpan,
    })
    onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <form onSubmit={submit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <LayoutGrid className="size-5 text-primary" />
              {widget ? t('dash.config.editTitle') : t('dash.config.addTitle')}
            </DialogTitle>
            <DialogDescription>{t('dash.config.description')}</DialogDescription>
          </DialogHeader>

          <div className="grid gap-2">
            <Label htmlFor="widget-title">{t('dash.config.title')}</Label>
            <Input
              id="widget-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t(`dash.source.${dataSource}.title`)}
              className="h-9"
              data-testid="widget-config-title"
            />
          </div>

          <div className="grid gap-2">
            <Label htmlFor="widget-source">{t('dash.config.source')}</Label>
            <select
              id="widget-source"
              value={dataSource}
              onChange={(e) => pickSource(e.target.value as WidgetDataSource)}
              className="h-9 rounded-md border border-input bg-card px-2 text-sm"
              data-testid="widget-config-source"
            >
              {DATA_SOURCES.map((ds) => (
                <option key={ds} value={ds}>
                  {t(`dash.source.${ds}.label`)}
                </option>
              ))}
            </select>
            <p className="text-xs text-muted-foreground">
              {t(`dash.source.${dataSource}.description`)}
            </p>
          </div>

          <fieldset className="grid gap-2">
            <legend className="mb-2 text-sm font-medium">{t('dash.config.chart')}</legend>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {CHART_TYPES.map((type) => {
                const ok = supported.includes(type)
                const selected = chartType === type
                const Icon = CHART_ICON[type]
                return (
                  <button
                    key={type}
                    type="button"
                    disabled={!ok}
                    aria-pressed={selected}
                    onClick={() => setChartType(type)}
                    className={cn(
                      'flex flex-col items-start gap-1 rounded-lg border p-2.5 text-left transition-all',
                      !ok && 'cursor-not-allowed border-dashed opacity-40',
                      ok && selected && 'border-primary bg-primary/5 ring-1 ring-primary',
                      ok && !selected && 'hover:bg-muted/50'
                    )}
                    data-testid={`widget-config-chart-${type}`}
                  >
                    <span className="flex w-full items-center justify-between">
                      <Icon className="size-4 text-primary" />
                      {selected && <Check className="size-3.5 text-primary" />}
                    </span>
                    <span className="mt-1 text-xs font-semibold">
                      {t(`dash.chart.type.${type}`)}
                    </span>
                  </button>
                )
              })}
            </div>
          </fieldset>

          <fieldset className="grid gap-2">
            <legend className="mb-2 text-sm font-medium">{t('dash.config.width')}</legend>
            <div className="grid grid-cols-4 gap-2">
              {COL_SPANS.map((span) => (
                <button
                  key={span}
                  type="button"
                  aria-pressed={colSpan === span}
                  onClick={() => setColSpan(span)}
                  className={cn(
                    'rounded-lg border p-2 text-center text-xs font-semibold transition-all',
                    colSpan === span
                      ? 'border-primary bg-primary/5 text-primary ring-1 ring-primary'
                      : 'hover:bg-muted/50'
                  )}
                >
                  {t(`dash.config.span.${span}`)}
                </button>
              ))}
            </div>
          </fieldset>

          <DialogFooter className="gap-2 sm:gap-0">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" data-testid="widget-config-save">
              {widget ? t('dash.config.save') : t('dash.config.add')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
