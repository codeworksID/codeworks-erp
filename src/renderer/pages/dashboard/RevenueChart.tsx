/**
 * Revenue vs expenses (or net profit) over the dashboard period, from the
 * GL series of reports:dashboardSummary — already bucketed by day (≤ 31
 * days), week (≤ 120 days) or month, so the chart never spikes per
 * document. Bars by default; the "line" chart type draws straight
 * segments (no spline overshoot).
 *
 * Pure HTML/CSS bars (+ a stretch-to-fit SVG polyline for the line mode)
 * so the plot fills whatever height its card has — no blank gap under it.
 */
import { useT } from '@renderer/i18n/LocaleProvider'
import { toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { bucketLabel, bucketShortLabel } from '@renderer/pages/reports/reportUtils'
import type { DashboardSummary } from '@shared/ipc'
import { type CSSProperties, useMemo, useState } from 'react'
import { compactMoney, noBreakMoney, toChartNumber } from './chartUtils'

type Mode = 'compare' | 'profit'

export interface RevenueChartProps {
  series: DashboardSummary['series']
  granularity: DashboardSummary['granularity']
  variant?: 'bar' | 'line' | undefined
}

export function RevenueChart({ series, granularity, variant = 'bar' }: RevenueChartProps) {
  const t = useT()
  const f = useFormatters()
  const [mode, setMode] = useState<Mode>('compare')
  const [hover, setHover] = useState<number | null>(null)

  const totals = useMemo(() => {
    let rev = toDecimalSafe(0)
    let exp = toDecimalSafe(0)
    let net = toDecimalSafe(0)
    for (const s of series) {
      rev = rev.plus(toDecimalSafe(s.revenue))
      exp = exp.plus(toDecimalSafe(s.expenses))
      net = net.plus(toDecimalSafe(s.netProfit))
    }
    return { rev: rev.toFixed(), exp: exp.toFixed(), net: net.toFixed() }
  }, [series])

  const points = series.map((s) => ({
    key: s.key,
    rev: toChartNumber(s.revenue),
    exp: toChartNumber(s.expenses),
    net: toChartNumber(s.netProfit),
  }))
  const values =
    mode === 'compare' ? points.flatMap((p) => [p.rev, p.exp]) : points.map((p) => p.net)
  const max = Math.max(0, ...values)
  const min = Math.min(0, ...values)
  const range = max - min || 1
  const zeroPct = (-min / range) * 100
  const n = points.length
  const labelEvery = n > 24 ? Math.ceil(n / 12) : n > 14 ? 2 : 1
  // Drop a tick whose label would sit on top of its neighbour (a tiny
  // negative minimum next to 0 rendered as two overlapping labels).
  const ticks = (min < 0 ? [max, 0, min] : [max, max / 2, 0]).filter(
    (v, i, all) => i === 0 || Math.abs((all[i - 1] ?? v) - v) / range >= 0.12
  )

  const barStyle = (v: number, i: number) => {
    const h = (Math.abs(v) / range) * 100
    return {
      bottom: `${v >= 0 ? zeroPct : zeroPct - h}%`,
      height: `${h}%`,
      '--i': i,
    } as CSSProperties
  }
  const barShape = (v: number) => (v >= 0 ? 'grow-up rounded-t-[3px]' : 'grow-down rounded-b-[3px]')
  const y = (v: number) => 100 - ((v - min) / range) * 100
  const line = (pick: (p: (typeof points)[number]) => number) =>
    points.map((p, i) => `${((i + 0.5) / Math.max(n, 1)) * 100},${y(pick(p))}`).join(' ')

  const active = hover !== null ? series[hover] : undefined
  const fullLabel = (key: string) => bucketLabel(key, granularity, f.locale, t('dash.chart.weekOf'))

  return (
    <div className="flex h-full min-h-0 flex-col gap-3" data-testid="revenue-chart">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <dl className="flex flex-wrap gap-x-7 gap-y-2">
          <ChartStat
            label={t('dash.chart.revenue')}
            value={totals.rev}
            tone="text-emerald-700 dark:text-emerald-400"
          />
          <ChartStat label={t('dash.chart.expenses')} value={totals.exp} tone="text-foreground" />
          <ChartStat
            label={t('dash.chart.netProfit')}
            value={totals.net}
            tone={
              totals.net.startsWith('-') ? 'text-rose-600 dark:text-rose-400' : 'text-foreground'
            }
          />
        </dl>
        <fieldset className="m-0 flex min-w-0 items-center rounded-lg border bg-muted/40 p-0.5 text-xs">
          {(['compare', 'profit'] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => setMode(m)}
              className={cn(
                'rounded-md px-2.5 py-1 font-medium transition-colors',
                mode === m
                  ? 'bg-background text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              )}
              data-testid={`revenue-chart-mode-${m}`}
            >
              {t(`dash.chart.mode.${m}`)}
            </button>
          ))}
        </fieldset>
      </div>

      {n === 0 ? (
        <div className="flex min-h-[12.5rem] flex-1 items-center justify-center text-sm text-muted-foreground">
          {t('dash.empty')}
        </div>
      ) : (
        <div className="flex min-h-[13.75rem] flex-1 flex-col">
          <div className="relative flex min-h-0 flex-1">
            {/* Y axis */}
            <div
              className="relative w-16 shrink-0 text-[0.6875rem] text-muted-foreground"
              aria-hidden
            >
              {ticks.map((v, i) => (
                <span
                  // biome-ignore lint/suspicious/noArrayIndexKey: fixed tick positions
                  key={i}
                  className="absolute right-2 -translate-y-1/2 whitespace-nowrap tabular-nums"
                  style={{ top: `${y(v)}%` }}
                >
                  {compactMoney(v, f.locale)}
                </span>
              ))}
            </div>
            {/* Plot */}
            <div className="relative min-w-0 flex-1 border-b border-border">
              {ticks.map((v, i) => (
                <div
                  // biome-ignore lint/suspicious/noArrayIndexKey: fixed tick positions
                  key={i}
                  className="pointer-events-none absolute inset-x-0 border-t border-border/50"
                  style={{ top: `${y(v)}%` }}
                  aria-hidden
                />
              ))}
              {variant === 'line' && (
                <svg
                  className="draw pointer-events-none absolute inset-0 h-full w-full"
                  viewBox="0 0 100 100"
                  preserveAspectRatio="none"
                  aria-hidden
                >
                  {mode === 'compare' ? (
                    <>
                      <polyline
                        points={line((p) => p.rev)}
                        fill="none"
                        stroke="#10b981"
                        strokeWidth="2"
                        vectorEffect="non-scaling-stroke"
                      />
                      <polyline
                        points={line((p) => p.exp)}
                        fill="none"
                        stroke="#94a3b8"
                        strokeWidth="2"
                        vectorEffect="non-scaling-stroke"
                      />
                    </>
                  ) : (
                    <polyline
                      points={line((p) => p.net)}
                      fill="none"
                      stroke="var(--primary)"
                      strokeWidth="2"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}
                </svg>
              )}
              <div className="absolute inset-0 flex">
                {points.map((p, i) => {
                  const s = series[i]
                  const aria = s
                    ? `${fullLabel(s.key)}: ${t('dash.chart.revenue')} ${f.money(s.revenue)}, ${t('dash.chart.expenses')} ${f.money(s.expenses)}, ${t('dash.chart.netProfit')} ${f.money(s.netProfit)}`
                    : ''
                  return (
                    <div
                      key={p.key}
                      className={cn('relative flex-1', hover === i && 'bg-muted/50')}
                      onMouseEnter={() => setHover(i)}
                      onMouseLeave={() => setHover(null)}
                      role="img"
                      aria-label={aria}
                      data-testid={`revenue-bucket-${p.key}`}
                    >
                      {variant === 'bar' &&
                        (mode === 'compare' ? (
                          <div className="absolute inset-x-[15%] top-0 bottom-0 flex gap-[8%]">
                            <div className="relative flex-1">
                              <div
                                className={cn('absolute inset-x-0 bg-emerald-500', barShape(p.rev))}
                                style={barStyle(p.rev, i)}
                              />
                            </div>
                            <div className="relative flex-1">
                              <div
                                className={cn(
                                  'absolute inset-x-0 bg-slate-300 dark:bg-slate-600',
                                  barShape(p.exp)
                                )}
                                style={barStyle(p.exp, i)}
                              />
                            </div>
                          </div>
                        ) : (
                          <div className="absolute inset-x-[25%] top-0 bottom-0">
                            <div
                              className={cn(
                                'absolute inset-x-0',
                                barShape(p.net),
                                p.net >= 0 ? 'bg-primary' : 'bg-rose-500'
                              )}
                              style={barStyle(p.net, i)}
                            />
                          </div>
                        ))}
                    </div>
                  )
                })}
              </div>
              {active && hover !== null && (
                <div
                  className="pointer-events-none absolute top-1 z-10 min-w-44 -translate-x-1/2 animate-in fade-in-0 rounded-lg border bg-popover p-3 text-xs shadow-lg duration-150"
                  style={{ left: `${Math.min(80, Math.max(20, ((hover + 0.5) / n) * 100))}%` }}
                  data-testid="revenue-chart-tooltip"
                >
                  <div className="mb-1 font-semibold">{fullLabel(active.key)}</div>
                  <TooltipRow
                    label={t('dash.chart.revenue')}
                    value={active.revenue}
                    dot="bg-emerald-500"
                  />
                  <TooltipRow
                    label={t('dash.chart.expenses')}
                    value={active.expenses}
                    dot="bg-slate-300 dark:bg-slate-600"
                  />
                  <TooltipRow
                    label={t('dash.chart.netProfit')}
                    value={active.netProfit}
                    dot="bg-primary"
                  />
                </div>
              )}
            </div>
          </div>
          {/* X axis */}
          <div className="ml-16 flex pt-1 text-[0.6875rem] text-muted-foreground" aria-hidden>
            {points.map((p, i) => (
              <span key={p.key} className="relative h-4 flex-1">
                {i % labelEvery === 0 && (
                  <span className="absolute left-1/2 -translate-x-1/2 whitespace-nowrap">
                    {bucketShortLabel(p.key, granularity, f.locale)}
                  </span>
                )}
              </span>
            ))}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
            {mode === 'compare' ? (
              <>
                <Legend dot="bg-emerald-500" label={t('dash.chart.revenue')} />
                <Legend dot="bg-slate-300 dark:bg-slate-600" label={t('dash.chart.expenses')} />
              </>
            ) : (
              <Legend dot="bg-primary" label={t('dash.chart.netProfit')} />
            )}
            <span className="ml-auto">{t(`dash.chart.granularity.${granularity}`)}</span>
          </div>
        </div>
      )}
    </div>
  )
}

function ChartStat({ label, value, tone }: { label: string; value: string; tone: string }) {
  const f = useFormatters()
  return (
    <div className="min-w-0">
      <dt className="truncate text-xs font-medium text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          'whitespace-nowrap text-base font-semibold tabular-nums tracking-tight xl:text-lg',
          tone
        )}
        title={f.money(value)}
      >
        {noBreakMoney(f.money(value))}
      </dd>
    </div>
  )
}

function TooltipRow({ label, value, dot }: { label: string; value: string; dot: string }) {
  const f = useFormatters()
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="flex items-center gap-1.5 text-muted-foreground">
        <span className={cn('size-2 rounded-full', dot)} />
        {label}
      </span>
      <span className="font-semibold tabular-nums">{noBreakMoney(f.money(value))}</span>
    </div>
  )
}

function Legend({ dot, label }: { dot: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className={cn('size-2.5 rounded-sm', dot)} />
      {label}
    </span>
  )
}
