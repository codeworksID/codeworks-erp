/**
 * Sales pipeline: invoices of the period by displayed status (Lunas,
 * Sebagian Dibayar, Belum Jatuh Tempo, Jatuh Tempo, Draf) as a donut, plus
 * the quote → order → invoice funnel counts.
 */
import { useT } from '@renderer/i18n/LocaleProvider'
import type { PipelineData, PipelineKey } from './widgetData'
import { GenericDonutChart, type SliceItem } from './widgetRenderers'

export const PIPELINE_COLORS: Record<PipelineKey, string> = {
  paid: '#10b981',
  partial: '#f59e0b',
  posted: '#3b82f6',
  overdue: '#ef4444',
  draft: '#94a3b8',
}

export function pipelineSlices(
  data: PipelineData,
  t: (key: string, vars?: Record<string, string | number>) => string
): SliceItem[] {
  return (Object.keys(PIPELINE_COLORS) as PipelineKey[]).map((k) => ({
    id: k,
    label: t(`dash.pipeline.${k}`),
    value: data.buckets[k].amount,
    color: PIPELINE_COLORS[k],
    subText: t('dash.pipeline.invoiceCount', { count: data.buckets[k].count }),
  }))
}

export function PipelineChart({ data }: { data: PipelineData }) {
  const t = useT()
  const pct = (a: number, b: number) => (b > 0 ? Math.min(100, Math.round((a / b) * 100)) : 0)
  return (
    <div className="flex flex-col gap-4" data-testid="pipeline-chart">
      <GenericDonutChart slices={pipelineSlices(data, t)} centerLabel={t('dash.pipeline.total')} />
      <div className="border-t pt-3">
        <div className="mb-2 flex items-center justify-between text-xs">
          <span className="font-semibold">{t('dash.pipeline.funnel')}</span>
          <span className="text-muted-foreground">{t('dash.pipeline.funnelHint')}</span>
        </div>
        <div className="grid grid-cols-3 gap-2 text-center text-xs">
          <FunnelStep label={t('dash.pipeline.quotes')} value={data.quotes} />
          <FunnelStep
            label={t('dash.pipeline.orders')}
            value={data.orders}
            hint={t('dash.pipeline.conversion', { pct: pct(data.orders, data.quotes) })}
          />
          <FunnelStep
            label={t('dash.pipeline.invoices')}
            value={data.invoices}
            hint={t('dash.pipeline.conversion', { pct: pct(data.invoices, data.orders) })}
          />
        </div>
      </div>
    </div>
  )
}

function FunnelStep({
  label,
  value,
  hint,
}: {
  label: string
  value: number
  hint?: string | undefined
}) {
  return (
    <div className="rounded-md border bg-muted/40 p-2">
      <div className="text-[0.6875rem] text-muted-foreground">{label}</div>
      <div className="text-base font-bold tabular-nums">{value}</div>
      {hint && (
        <div className="text-[0.6875rem] font-semibold text-emerald-700 dark:text-emerald-400">
          {hint}
        </div>
      )}
    </div>
  )
}
