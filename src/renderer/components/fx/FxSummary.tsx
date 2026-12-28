/**
 * IDR equivalents for a foreign-currency document: the rate in use and
 * each amount converted. Renders nothing for IDR documents.
 *
 * `rateSource` says where the rate came from so the user knows whether
 * it is final (`locked` on a saved document), what they typed
 * (`entered`), or the latest recorded rate a new document would lock
 * (`current`).
 */
import { useT } from '@renderer/i18n/LocaleProvider'
import { formatCurrency } from '@renderer/lib/documentTemplateEngine'
import { parseRate, toIdr } from '@renderer/lib/fx'
import { cn } from '@renderer/lib/utils'
import { useBaseCurrency } from '@renderer/state/Region'

export interface FxSummaryProps {
  currency: string
  rate: string | null | undefined
  rateSource: 'locked' | 'entered' | 'current'
  /** Epoch seconds the `current` rate is effective from. */
  rateAsOfUtc?: number | null
  /** Label → document-currency amount. Pre-converted IDR values win when given. */
  amounts: Array<{ label: string; amount: string | null | undefined; idr?: string | null }>
  className?: string
  testId?: string
}

export function FxSummary({
  currency,
  rate,
  rateSource,
  rateAsOfUtc,
  amounts,
  className,
  testId,
}: FxSummaryProps) {
  const t = useT()
  const base = useBaseCurrency()
  if (!currency || currency === base) return null
  const usable = parseRate(rate)

  if (usable === null) {
    return (
      <div
        className={cn(
          'rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-300',
          className
        )}
        data-testid={testId}
      >
        {t('fx.noRate', { currency })}
      </div>
    )
  }

  const asOf =
    rateSource === 'current' && rateAsOfUtc
      ? new Date(rateAsOfUtc * 1000).toLocaleDateString()
      : null

  return (
    <div
      className={cn('rounded-md border bg-muted/40 p-3 text-xs flex flex-col gap-1.5', className)}
      data-testid={testId}
    >
      <div className="flex justify-between gap-2">
        <span className="text-muted-foreground">{t(`fx.rateSource.${rateSource}`)}</span>
        <span className="font-mono tabular-nums">
          1 {currency} = {formatCurrency(usable, base)}
          {asOf ? ` · ${asOf}` : ''}
        </span>
      </div>
      {amounts.map((a) => {
        const idr = a.idr ?? toIdr(a.amount, usable)
        return (
          <div key={a.label} className="flex justify-between gap-2">
            <span className="text-muted-foreground">
              {t('fx.inBase', { label: a.label }).replace('IDR', base)}
            </span>
            <span className="font-mono tabular-nums font-medium">
              {idr === null ? '–' : formatCurrency(idr, base)}
            </span>
          </div>
        )
      })}
    </div>
  )
}
