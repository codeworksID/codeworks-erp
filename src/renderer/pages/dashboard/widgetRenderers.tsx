/**
 * Generic widget bodies (bar list, donut, compact table, KPI). Values are
 * decimal strings; they become numbers only for bar widths / slice angles.
 * Every label arrives translated from the caller.
 */
import { useT } from '@renderer/i18n/LocaleProvider'
import { toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { useCountUp } from '@renderer/lib/useCountUp'
import { cn } from '@renderer/lib/utils'
import { type CSSProperties, type ReactNode, useState } from 'react'
import { compactMoney, noBreakMoney, toChartNumber } from './chartUtils'

export const CHART_COLORS = ['#2563eb', '#059669', '#d97706', '#8b5cf6', '#dc2626', '#0284c7']

export interface BarItem {
  id: string
  label: string
  value: string
  subText?: string | undefined
  colorClass?: string | undefined
  onOpen?: (() => void) | undefined
}

function EmptyBody() {
  const t = useT()
  return (
    <div className="flex h-40 items-center justify-center text-xs text-muted-foreground">
      {t('dash.empty')}
    </div>
  )
}

export function GenericBarChart({ items }: { items: readonly BarItem[] }) {
  const f = useFormatters()
  if (items.length === 0) return <EmptyBody />
  const max = Math.max(1, ...items.map((i) => toChartNumber(i.value)))
  return (
    <ul className="flex flex-col gap-2.5">
      {items.map((it, i) => {
        const pct = Math.max(2, (toChartNumber(it.value) / max) * 100)
        const body = (
          <>
            <div className="mb-1 flex items-center justify-between gap-2 text-xs">
              <span className="min-w-0 truncate font-medium" title={it.label}>
                {it.label}
              </span>
              <span className="flex shrink-0 items-center gap-2">
                {it.subText && (
                  <span className="text-[0.6875rem] text-muted-foreground">{it.subText}</span>
                )}
                <span className="whitespace-nowrap font-semibold tabular-nums">
                  {noBreakMoney(f.money(it.value))}
                </span>
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className={cn('grow-x h-full rounded-full', it.colorClass ?? 'bg-primary')}
                style={{ width: `${pct}%`, '--i': i } as CSSProperties}
              />
            </div>
          </>
        )
        return (
          <li key={it.id}>
            {it.onOpen ? (
              <button
                type="button"
                onClick={it.onOpen}
                className="w-full rounded-md p-1.5 text-left hover:bg-muted/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid={`bar-item-${it.id}`}
              >
                {body}
              </button>
            ) : (
              <div className="p-1.5">{body}</div>
            )}
          </li>
        )
      })}
    </ul>
  )
}

export interface SliceItem {
  id: string
  label: string
  value: string
  color: string
  subText?: string | undefined
}

export function GenericDonutChart({
  slices,
  centerLabel,
}: {
  slices: readonly SliceItem[]
  centerLabel: string
}) {
  const f = useFormatters()
  const [hover, setHover] = useState<string | null>(null)
  const total = slices.reduce((a, s) => a + Math.max(0, toChartNumber(s.value)), 0)
  if (slices.length === 0 || total <= 0) return <EmptyBody />
  const totalStr = slices
    .reduce((a, s) => a.plus(toDecimalSafe(s.value)), toDecimalSafe(0))
    .toFixed()
  const r = 40
  const c = 2 * Math.PI * r
  let acc = 0
  return (
    <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
      <div className="relative size-36 shrink-0">
        <svg viewBox="0 0 100 100" className="size-full -rotate-90" aria-hidden>
          <circle
            cx="50"
            cy="50"
            r={r}
            fill="none"
            stroke="currentColor"
            strokeWidth="12"
            className="text-muted"
          />
          {slices.map((s) => {
            const v = Math.max(0, toChartNumber(s.value))
            if (v <= 0) return null
            const frac = v / total
            const el = (
              <circle
                key={s.id}
                cx="50"
                cy="50"
                r={r}
                fill="none"
                stroke={s.color}
                strokeWidth={hover === s.id ? 15 : 12}
                strokeDasharray={`${frac * c} ${c}`}
                strokeDashoffset={-acc * c}
                className="sweep transition-[stroke-width] duration-200"
              />
            )
            acc += frac
            return el
          })}
        </svg>
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
          <span className="text-[0.6875rem] font-semibold text-muted-foreground">
            {centerLabel}
          </span>
          <span className="px-2 text-xs font-bold tabular-nums">
            {compactMoney(totalStr, f.locale)}
          </span>
        </div>
      </div>
      <ul className="flex w-full min-w-0 flex-col gap-1">
        {slices.map((s) => {
          const pct = Math.round((Math.max(0, toChartNumber(s.value)) / total) * 100)
          return (
            <li
              key={s.id}
              onMouseEnter={() => setHover(s.id)}
              onMouseLeave={() => setHover(null)}
              className={cn(
                'flex items-center justify-between gap-2 rounded-md p-1.5 text-xs',
                hover === s.id && 'bg-muted'
              )}
              data-testid={`slice-${s.id}`}
            >
              <span className="flex min-w-0 items-center gap-2">
                <span
                  className="size-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: s.color }}
                />
                <span className="min-w-0 truncate font-medium" title={s.label}>
                  {s.label}
                </span>
              </span>
              <span className="flex shrink-0 flex-col items-end">
                <span className="whitespace-nowrap font-semibold tabular-nums">
                  {noBreakMoney(f.money(s.value))}
                </span>
                <span className="text-[0.6875rem] text-muted-foreground">
                  {s.subText ? `${s.subText} · ` : ''}
                  {pct}%
                </span>
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

export interface TableRowItem {
  id: string
  col1: ReactNode
  col2: ReactNode
  amount: string
  onOpen?: (() => void) | undefined
}

export function GenericDataTable({
  rows,
  headers,
  limit = 8,
}: {
  rows: readonly TableRowItem[]
  headers: readonly [string, string, string]
  limit?: number | undefined
}) {
  const f = useFormatters()
  if (rows.length === 0) return <EmptyBody />
  return (
    <table className="w-full text-xs">
      <thead>
        <tr className="border-b text-left text-muted-foreground">
          <th className="pb-2 font-medium">{headers[0]}</th>
          <th className="pb-2 font-medium">{headers[1]}</th>
          <th className="pb-2 text-right font-medium">{headers[2]}</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-border/60">
        {rows.slice(0, limit).map((r) => (
          <tr
            key={r.id}
            className={cn('transition-colors', r.onOpen && 'hover:bg-muted/40')}
            data-testid={`table-row-${r.id}`}
          >
            <td className="max-w-0 truncate py-2 pr-2 font-medium">
              {r.onOpen ? (
                <button
                  type="button"
                  className="max-w-full truncate text-left text-primary hover:underline"
                  onClick={r.onOpen}
                >
                  {r.col1}
                </button>
              ) : (
                r.col1
              )}
            </td>
            <td className="py-2 pr-2 text-muted-foreground">{r.col2}</td>
            <td className="whitespace-nowrap py-2 text-right font-semibold tabular-nums">
              {noBreakMoney(f.money(r.amount))}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export function GenericKpiMetric({
  title,
  value,
  subLabel,
  breakdown,
}: {
  title: string
  value: string
  subLabel?: string | undefined
  breakdown?: readonly { id: string; label: string; value: string }[] | undefined
}) {
  const f = useFormatters()
  const shown = useCountUp(value)
  const neg = toDecimalSafe(value).isNegative()
  return (
    <div className="flex flex-col gap-3">
      <div className="min-w-0">
        <div className="text-xs font-medium text-muted-foreground">{title}</div>
        <div
          className={cn(
            'mt-1 truncate text-[clamp(1.25rem,2.2vw,1.875rem)] font-semibold tracking-tight tabular-nums',
            neg && 'text-red-600 dark:text-red-400'
          )}
          title={f.money(value)}
        >
          {noBreakMoney(f.money(shown))}
        </div>
        {subLabel && <div className="mt-1 text-xs text-muted-foreground">{subLabel}</div>}
      </div>
      {breakdown && breakdown.length > 0 && (
        <div className="grid grid-cols-1 gap-2 border-t pt-3 sm:grid-cols-2">
          {breakdown.map((b) => (
            <div key={b.id} className="min-w-0 rounded-md border bg-muted/40 p-2">
              <div className="truncate text-[0.6875rem] text-muted-foreground">{b.label}</div>
              <div className="truncate text-sm font-bold tabular-nums" title={f.money(b.value)}>
                {noBreakMoney(f.money(b.value))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
