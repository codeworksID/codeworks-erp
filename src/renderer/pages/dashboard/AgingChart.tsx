/**
 * Kas & umur piutang/hutang widget: cash/bank and AR/AP totals as
 * stacked rows (label left, amount right — numbers never share a narrow
 * column, so they cannot overlap), then the five aging buckets with AR
 * and AP bars. Data: reports:dashboardSummary (same open-item buckets as
 * the Sales / Purchasing aging tabs and the reports hub).
 */
import { useT } from '@renderer/i18n/LocaleProvider'
import { toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import type { DashboardSummary } from '@shared/ipc'
import { noBreakMoney, toChartNumber } from './chartUtils'

export const AGING_KEYS = ['current', 'b0_30', 'b31_60', 'b61_90', 'b90Plus'] as const

/** Overdue part of an aging report (total − not-yet-due). */
export function overdueOf(aging: DashboardSummary['ar']): string {
  return toDecimalSafe(aging.total).minus(toDecimalSafe(aging.buckets.current)).toFixed()
}

export function AgingChart({ summary }: { summary: DashboardSummary }) {
  const t = useT()
  const f = useFormatters()
  const { ar, ap, cash } = summary
  const max = Math.max(
    1,
    ...AGING_KEYS.flatMap((k) => [toChartNumber(ar.buckets[k]), toChartNumber(ap.buckets[k])])
  )
  const net = toDecimalSafe(ar.total).minus(toDecimalSafe(ap.total)).toFixed()

  return (
    <div className="flex flex-col gap-4" data-testid="aging-widget">
      <dl className="flex flex-col divide-y divide-border/60 rounded-lg border">
        <SummaryRow
          label={t('dash.aging.cash')}
          value={cash.total}
          hint={t('dash.aging.cashHint', { cash: f.money(cash.cash), bank: f.money(cash.bank) })}
        />
        <SummaryRow
          label={t('dash.aging.receivables')}
          value={ar.total}
          hint={t('dash.aging.overdue', { amount: f.money(overdueOf(ar)) })}
          tone="text-emerald-700 dark:text-emerald-400"
        />
        <SummaryRow
          label={t('dash.aging.payables')}
          value={ap.total}
          hint={t('dash.aging.overdue', { amount: f.money(overdueOf(ap)) })}
          tone="text-blue-700 dark:text-blue-400"
        />
        <SummaryRow label={t('dash.aging.netWorking')} value={net} />
      </dl>

      <div className="flex items-center gap-4 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm bg-emerald-500" />
          {t('dash.aging.ar')}
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm bg-blue-500" />
          {t('dash.aging.ap')}
        </span>
      </div>

      <ul className="flex flex-col gap-3">
        {AGING_KEYS.map((k) => {
          const arV = toChartNumber(ar.buckets[k])
          const apV = toChartNumber(ap.buckets[k])
          const critical = k === 'b90Plus' && (arV > 0 || apV > 0)
          return (
            <li key={k} className="flex flex-col gap-1" data-testid={`aging-bucket-${k}`}>
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className={cn('font-medium', critical && 'text-red-600 dark:text-red-400')}>
                  {t(`dash.aging.bucket.${k}`)}
                </span>
                <span className="text-muted-foreground">
                  {t('dash.aging.counts', { ar: ar.counts[k], ap: ap.counts[k] })}
                </span>
              </div>
              <BarRow value={ar.buckets[k]} pct={(arV / max) * 100} color="bg-emerald-500" />
              <BarRow value={ap.buckets[k]} pct={(apV / max) * 100} color="bg-blue-500" />
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function SummaryRow({
  label,
  value,
  hint,
  tone,
}: {
  label: string
  value: string
  hint?: string | undefined
  tone?: string | undefined
}) {
  const f = useFormatters()
  const neg = toDecimalSafe(value).isNegative()
  return (
    <div className="flex items-start justify-between gap-3 px-3 py-2">
      <div className="min-w-0">
        <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
        {hint && <div className="text-[0.6875rem] text-muted-foreground">{hint}</div>}
      </div>
      <dd
        className={cn(
          'shrink-0 whitespace-nowrap text-sm font-semibold tabular-nums',
          neg ? 'text-red-600 dark:text-red-400' : tone
        )}
      >
        {noBreakMoney(f.money(value))}
      </dd>
    </div>
  )
}

function BarRow({ value, pct, color }: { value: string; pct: number; color: string }) {
  const f = useFormatters()
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
        <div
          className={cn('grow-x h-full rounded-full', color)}
          style={{ width: `${pct > 0 ? Math.max(2, pct) : 0}%` }}
        />
      </div>
      <span className="w-28 shrink-0 whitespace-nowrap text-right text-[0.6875rem] tabular-nums">
        {noBreakMoney(f.money(value))}
      </span>
    </div>
  )
}
