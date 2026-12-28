/**
 * DocumentTotals — the Subtotal / PPN / Total block (forms and detail
 * pages), with optional extra rows (paid, credited, balance) and an FX
 * summary underneath for foreign-currency documents.
 *
 * @example
 * <DocumentTotals currency="IDR" subtotal={tot.subtotal} tax={tot.tax} total={tot.total}
 *   extraRows={[{ label: t('documents.balance'), value: inv.balanceDue, emphasis: true }]} />
 */
import { FxSummary, type FxSummaryProps } from '@renderer/components/fx/FxSummary'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { useRegion } from '@renderer/state/Region'

export interface DocumentTotalsRow {
  label: string
  value: string | null | undefined
  emphasis?: boolean | undefined
  /** Render as a deduction ("− Rp …"). */
  negative?: boolean | undefined
  testId?: string | undefined
}

export interface DocumentTotalsProps {
  currency: string
  subtotal: string | null | undefined
  tax: string | null | undefined
  total: string | null | undefined
  /** Rows appended under Total (Dibayar, Dikreditkan, Sisa…). */
  extraRows?: readonly DocumentTotalsRow[] | undefined
  /** FX summary props for non-IDR documents (omit for IDR). */
  fx?: FxSummaryProps | undefined
  className?: string | undefined
  testId?: string | undefined
}

export function DocumentTotals({
  currency,
  subtotal,
  tax,
  total,
  extraRows,
  fx,
  className,
  testId = 'document-totals',
}: DocumentTotalsProps) {
  const t = useT()
  const f = useFormatters()
  const { taxLabel } = useRegion()
  const row = (r: DocumentTotalsRow, key: string) => (
    <div
      key={key}
      className={cn(
        'flex items-baseline justify-between gap-4 text-sm',
        r.emphasis && 'border-t pt-2 text-base font-semibold'
      )}
      data-testid={r.testId}
    >
      <span className={cn(!r.emphasis && 'text-muted-foreground')}>{r.label}</span>
      <span className={cn('tabular-nums', r.emphasis && 'text-primary')}>
        {r.negative && r.value ? '− ' : ''}
        {r.value === null || r.value === undefined ? '–' : f.money(r.value, currency)}
      </span>
    </div>
  )
  return (
    <div className={cn('flex flex-col gap-2', className)} data-testid={testId}>
      {row({ label: t('documents.subtotal'), value: subtotal, testId: `${testId}-subtotal` }, 's')}
      {row({ label: taxLabel, value: tax, testId: `${testId}-tax` }, 't')}
      {row(
        { label: t('documents.total'), value: total, emphasis: true, testId: `${testId}-total` },
        'g'
      )}
      {extraRows?.map((r, i) => row(r, `x${i}`))}
      {fx && <FxSummary {...fx} />}
    </div>
  )
}
