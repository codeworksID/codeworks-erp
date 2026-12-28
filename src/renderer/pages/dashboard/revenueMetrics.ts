/**
 * Dashboard money aggregation rules (audit fixes):
 *   - Revenue / expenses count only recognized documents (`posted`,
 *     `paid`); drafts and voids are excluded.
 *   - Amounts in different currencies are never added together. A
 *     document in a foreign currency is converted to the base currency
 *     (IDR) with its own `fxRateLocked` (base units per 1 document unit,
 *     locked by main at creation); when no usable rate is present the
 *     amount is kept in a per-currency bucket and labelled separately.
 *   - Sums use decimal.js; conversion to JS numbers happens only at the
 *     chart/format boundary.
 */

import { baseCurrency } from '@renderer/state/Region'
import Decimal from 'decimal.js'

export const RECOGNIZED_STATUSES: ReadonlySet<string> = new Set(['posted', 'paid'])

export interface MoneyDoc {
  total: string
  currencyCode: string
  status: string
  fxRateLocked?: string | null
}

function dec(value: string | null | undefined): Decimal | null {
  if (value === null || value === undefined || value.trim() === '') return null
  try {
    const d = new Decimal(value.trim())
    return d.isFinite() ? d : null
  } catch {
    return null
  }
}

/** Amount in base currency, or null when the document cannot be converted. */
export function toBaseAmount(doc: MoneyDoc, base: string = baseCurrency()): Decimal | null {
  const total = dec(doc.total) ?? new Decimal(0)
  if (!doc.currencyCode || doc.currencyCode === base) return total
  const rate = dec(doc.fxRateLocked)
  if (!rate || rate.lte(0)) return null
  return total.times(rate)
}

export interface CurrencySum {
  /** Sum of everything that could be expressed in the base currency. */
  base: Decimal
  /** Unconvertible amounts, keyed by currency code (never merged into `base`). */
  unconverted: Record<string, Decimal>
  count: number
}

/** Sum documents whose status passes `include`, keeping currencies apart. */
export function sumDocs(
  docs: readonly MoneyDoc[],
  include: (status: string) => boolean = (s) => RECOGNIZED_STATUSES.has(s),
  base: string = baseCurrency()
): CurrencySum {
  const out: CurrencySum = { base: new Decimal(0), unconverted: {}, count: 0 }
  for (const doc of docs) {
    if (!include(doc.status)) continue
    out.count++
    const converted = toBaseAmount(doc, base)
    if (converted) {
      out.base = out.base.plus(converted)
    } else {
      const prev = out.unconverted[doc.currencyCode] ?? new Decimal(0)
      out.unconverted[doc.currencyCode] = prev.plus(dec(doc.total) ?? 0)
    }
  }
  return out
}

/** Chart-boundary helper: base amount as a JS number (0 when unconvertible). */
export function toBaseNumber(doc: MoneyDoc, base: string = baseCurrency()): number {
  return toBaseAmount(doc, base)?.toNumber() ?? 0
}

/** "USD 1.234,50 · SGD 20,00" label for the unconverted buckets ('' when none). */
export function formatUnconverted(sum: CurrencySum): string {
  return Object.entries(sum.unconverted)
    .filter(([, v]) => !v.isZero())
    .map(([ccy, v]) => {
      const [i = '0', f = '00'] = v.toFixed(2).replace('-', '').split('.')
      return `${v.isNegative() ? '-' : ''}${ccy} ${i.replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${f}`
    })
    .join(' · ')
}
