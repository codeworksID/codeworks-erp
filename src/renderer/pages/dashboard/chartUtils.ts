/**
 * Chart helpers for the dashboard. Money stays a decimal string until the
 * chart boundary; `toChartNumber` is the single place it becomes a JS
 * number (bar heights, slice angles — never arithmetic that is shown).
 */
import { type FormatLocale, formatMoney, separators, toDecimalSafe } from '@renderer/lib/format'
import { baseCurrency } from '@renderer/state/Region'

/** Decimal string → JS number for chart geometry only. */
export function toChartNumber(v: string | number | null | undefined): number {
  return toDecimalSafe(v).toNumber()
}

type Units = readonly (readonly [number, string])[]

/** id and en write their own short units; the rest follow Intl. */
const COMPACT_UNITS: Readonly<Record<'id' | 'en', Units>> = {
  id: [
    [1e12, 'T'],
    [1e9, 'M'],
    [1e6, 'jt'],
    [1e3, 'rb'],
  ],
  en: [
    [1e12, 'T'],
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'K'],
  ],
}

/**
 * Short money label for axes and tight legends: id "Rp 1,2 jt" / "Rp 3,4 M"
 * (miliar), en "Rp 1.2M" / "Rp 3.4B", ja "¥ 120万". Values below 1.000 fall
 * back to the full format.
 */
export function compactMoney(value: string | number, locale: FormatLocale = 'id'): string {
  const d = toDecimalSafe(value)
  const abs = d.abs()
  if (abs.lt(1000)) return noBreakMoney(formatMoney(d.toFixed(), baseCurrency(), locale))
  const sign = d.isNegative() ? '−' : ''
  const prefix = formatMoney('0', baseCurrency(), locale).split(' ')[0]
  const language = locale.toLowerCase().split('-')[0]
  if (language !== 'id' && language !== 'en') {
    const compact = new Intl.NumberFormat(locale, {
      notation: 'compact',
      maximumFractionDigits: abs.lt(100_000) ? 1 : 0,
    })
    return `${sign}${prefix}\u00a0${compact.format(abs.toNumber())}`
  }
  const [base, unit] = COMPACT_UNITS[language].find(([size]) => abs.gte(size)) ?? [1, '']
  const n = abs.div(base)
  const text = n.gte(100) ? n.toFixed(0) : n.toFixed(1).replace(/\.0$/, '')
  return language === 'id'
    ? `${sign}${prefix}\u00a0${text.replace('.', ',')} ${unit}`
    : `${sign}${prefix}\u00a0${text}${unit}`
}

/**
 * Make a formatted money string unbreakable: "-Rp 1.000" → "−Rp 1.000"
 * with a real minus sign and a no-break space, so a KPI never wraps
 * between the sign / prefix and the digits.
 */
export function noBreakMoney(text: string): string {
  return text.replace(/^-/, '−').replace(/ /g, ' ')
}

/** "12,5%" / "12.5%" with sign for non-zero deltas when `signed`. */
export function formatPercent(value: number, locale: FormatLocale = 'id', signed = false): string {
  if (!Number.isFinite(value)) return '–'
  const text = Math.abs(value).toFixed(1)
  const shown = text.replace('.', separators(locale).decimal)
  const sign = value < 0 ? '−' : signed && value > 0 ? '+' : ''
  return `${sign}${shown}%`
}

/** Ratio a / b as a percentage number (0 when b is zero). */
export function ratioPct(a: string | null | undefined, b: string | null | undefined): number {
  const den = toDecimalSafe(b)
  if (den.isZero()) return 0
  return toDecimalSafe(a).div(den).times(100).toNumber()
}
