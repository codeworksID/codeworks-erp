/**
 * Small building blocks for report bodies: a data-loading hook with
 * stale-response protection and translated error handling, a statement
 * table (sections / subtotals / totals, right-aligned numbers), money and
 * link cells, and summary stat tiles.
 */

import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { businessErrorMessage } from '@renderer/lib/businessErrors'
import { type NumberLike, toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import { baseCurrency } from '@renderer/state/Region'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'

type LoadResult<T> = { ok: true; data: T } | { ok: false; code?: string; message?: string }

/**
 * Load report data whenever `key` changes (a string built from the params).
 * Older in-flight responses are dropped; failures surface as a translated
 * inline error AND a toast (never silent).
 */
export function useReportData<T>(
  key: string,
  load: () => Promise<LoadResult<T>>,
  enabled = true
): { data: T | null; loading: boolean; error: string | null; reload: () => void } {
  const t = useT()
  const toast = useOptionalToast()?.toast ?? null
  const [data, setData] = useState<T | null>(null)
  const [loading, setLoading] = useState<boolean>(enabled)
  const [error, setError] = useState<string | null>(null)
  const [nonce, setNonce] = useState(0)
  const seq = useRef(0)
  const loadRef = useRef(load)
  loadRef.current = load

  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` + `nonce` are the reload triggers; `load` is read through a ref.
  useEffect(() => {
    if (!enabled) {
      setLoading(false)
      setData(null)
      return
    }
    const mine = ++seq.current
    setLoading(true)
    setError(null)
    loadRef
      .current()
      .then((res) => {
        if (mine !== seq.current) return
        if (res.ok) {
          setData(res.data)
        } else {
          const msg = businessErrorMessage(t, res)
          setData(null)
          setError(msg)
          toast?.({ title: t('reportsHub.loadFailed'), description: msg, variant: 'destructive' })
        }
      })
      .catch((err: unknown) => {
        if (mine !== seq.current) return
        const msg = plainError(err)
        setData(null)
        setError(msg)
        toast?.({ title: t('reportsHub.loadFailed'), description: msg, variant: 'destructive' })
      })
      .finally(() => {
        if (mine === seq.current) setLoading(false)
      })
  }, [key, nonce, enabled])

  const reload = useCallback(() => setNonce((n) => n + 1), [])
  return { data, loading, error, reload }
}

/** Unwrap `{ ok, report }` responses into the hook's shape. */
export function fromReport<T>(
  res: { ok: true; report: T } | { ok: false; code: string; message: string }
): LoadResult<T> {
  return res.ok ? { ok: true, data: res.report } : res
}

/** Money text, red when negative; right-aligned tabular. */
export function Money({
  value,
  currency = baseCurrency(),
  className,
  testId,
}: {
  value: NumberLike
  currency?: string | undefined
  className?: string | undefined
  testId?: string | undefined
}) {
  const f = useFormatters()
  const neg = toDecimalSafe(value).isNegative()
  return (
    <span
      className={cn(
        'whitespace-nowrap tabular-nums',
        neg && 'text-red-600 dark:text-red-400',
        className
      )}
      data-testid={testId}
    >
      {value === null || value === undefined || value === '' ? '–' : f.money(value, currency)}
    </span>
  )
}

/** Clickable document / party reference (falls back to plain text without `onOpen`). */
export function LinkCell({
  label,
  onOpen,
  testId,
}: {
  label: string
  onOpen?: (() => void) | undefined
  testId?: string | undefined
}) {
  if (!onOpen) return <span>{label}</span>
  return (
    <button
      type="button"
      onClick={onOpen}
      className="max-w-full truncate text-left font-medium text-primary hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
      data-testid={testId}
    >
      {label}
    </button>
  )
}

export interface TableColumn {
  header: string
  align?: 'left' | 'right' | undefined
  /** Tailwind width class, e.g. 'w-40'. */
  width?: string | undefined
}

export interface TableRow {
  key: string
  kind?: 'section' | 'subtotal' | 'total' | 'normal' | undefined
  cells: ReactNode[]
  testId?: string | undefined
}

/** Statement-style table: sticky header, section bands, bold totals. */
export function ReportTable({
  columns,
  rows,
  testId,
}: {
  columns: readonly TableColumn[]
  rows: readonly TableRow[]
  testId?: string | undefined
}) {
  return (
    <table className="w-full border-collapse text-sm" data-testid={testId}>
      <thead className="sticky top-0 z-10 bg-muted/80 backdrop-blur">
        <tr>
          {columns.map((c) => (
            <th
              key={c.header}
              scope="col"
              className={cn(
                'border-b px-3 py-2 text-xs font-semibold text-muted-foreground',
                c.align === 'right' ? 'text-right' : 'text-left',
                c.width
              )}
            >
              {c.header}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r) =>
          r.kind === 'section' ? (
            <tr key={r.key} className="bg-muted/40" data-testid={r.testId}>
              <td colSpan={columns.length} className="px-3 pt-3 pb-1.5 text-sm font-semibold">
                {r.cells[0]}
              </td>
            </tr>
          ) : (
            <tr
              key={r.key}
              data-testid={r.testId}
              className={cn(
                'border-b border-border/50 last:border-b-0',
                r.kind === 'subtotal' && 'font-semibold',
                r.kind === 'total' && 'border-t-2 border-t-foreground/40 bg-muted/30 font-bold',
                (!r.kind || r.kind === 'normal') && 'hover:bg-muted/30'
              )}
            >
              {columns.map((c, i) => (
                <td
                  key={c.header}
                  className={cn(
                    'px-3 py-1.5 align-top',
                    c.align === 'right' && 'text-right tabular-nums whitespace-nowrap'
                  )}
                >
                  {r.cells[i]}
                </td>
              ))}
            </tr>
          )
        )}
      </tbody>
    </table>
  )
}

/**
 * One statement line: a label plus N money values. Used to build both the
 * on-screen table and the print/CSV document from the same data.
 */
export interface StatementLine {
  key: string
  kind?: 'section' | 'subtotal' | 'total' | 'normal' | undefined
  label: string
  /** Money values (decimal strings); null renders as blank. */
  values?: readonly (string | null | undefined)[] | undefined
  onOpen?: (() => void) | undefined
}

/** StatementLine[] → ReportTable rows (label column + money columns). */
export function statementRows(lines: readonly StatementLine[], idPrefix: string): TableRow[] {
  return lines.map((l) => ({
    key: l.key,
    kind: l.kind,
    testId: `${idPrefix}-${l.key}`,
    cells:
      l.kind === 'section'
        ? [l.label]
        : [
            l.onOpen ? <LinkCell key="l" label={l.label} onOpen={l.onOpen} /> : l.label,
            ...(l.values ?? []).map((v, i) =>
              v === null || v === undefined ? (
                ''
              ) : (
                // biome-ignore lint/suspicious/noArrayIndexKey: fixed column positions
                <Money key={i} value={v} />
              )
            ),
          ],
  }))
}

/** StatementLine[] → print/CSV rows. */
export function statementDocRows(lines: readonly StatementLine[]) {
  return lines.map((l) => ({
    kind: l.kind,
    cells:
      l.kind === 'section'
        ? [l.label]
        : [
            l.label,
            ...(l.values ?? []).map((v) => (v === null || v === undefined ? '' : { money: v })),
          ],
  }))
}

/** Compact summary tile; the value wraps instead of overflowing. */
export function StatTile({
  label,
  value,
  hint,
  tone = 'default',
  testId,
}: {
  label: string
  value: ReactNode
  hint?: ReactNode
  tone?: 'default' | 'positive' | 'negative' | 'warning' | undefined
  testId?: string | undefined
}) {
  return (
    <div
      className={cn(
        'min-w-0 rounded-md border bg-card p-3',
        tone === 'positive' && 'border-emerald-500/30',
        tone === 'negative' && 'border-red-500/30',
        tone === 'warning' && 'border-amber-500/30'
      )}
      data-testid={testId}
    >
      <div className="truncate text-xs text-muted-foreground">{label}</div>
      <div className="mt-0.5 break-words text-base font-semibold tabular-nums leading-snug">
        {value}
      </div>
      {hint && <div className="mt-0.5 text-xs text-muted-foreground">{hint}</div>}
    </div>
  )
}
