/**
 * format — the ONE place the renderer turns money, quantities and dates
 * into display text (and parses money typed by the user back).
 *
 * Two layers:
 *   - Pure functions that take the locale explicitly (`formatMoney(v, 'IDR', 'id')`).
 *     Safe in CSV exports, document templates, tests and non-React code.
 *   - `useFormatters()` — a hook that binds the pure functions to the
 *     current app locale (LocaleProvider). Use it in components.
 *
 * Rules (Indonesian SMB first):
 *   - Money is a decimal string (decimal.js); never JS-number arithmetic.
 *     Numbers are accepted for convenience but converted via Decimal.
 *   - Decimals per currency come from `src/shared/data/currencies.json`
 *     (IDR 0, USD 2, JPY 0, KWD 3); an unknown code has 2.
 *   - id, en and en-US keep the original prefix: "Rp 1.500.000" for IDR and
 *     the ISO code for other currencies ("USD 1.234,56"). Every other locale
 *     uses the catalogue symbol: "€ 1.234,50".
 *   - Group / decimal separators follow the locale, grouping by three (in
 *     India by lakh and crore):
 *     id → "1.500.000,50", en → "1,500,000.50", de-DE → "1.234.567,89".
 *   - Dates are LOCAL calendar dates. `toDateInputValue` never goes
 *     through `toISOString()` (that is UTC and shifts the day in WIB).
 *   - Epoch inputs are SECONDS (the DB convention). Values ≥ 1e12 are
 *     treated as milliseconds so a stray `Date.now()` still renders.
 */
import { useOptionalLocale } from '@renderer/i18n/LocaleProvider'
import { baseCurrency } from '@renderer/state/Region'
import { findCurrency, currencyDecimals as referenceCurrencyDecimals } from '@shared/reference'
import Decimal from 'decimal.js'
import { useMemo } from 'react'

/** An app language or any BCP 47 tag ("de-DE"), as `format.locale` may hold. */
export type FormatLocale = string

/** Anything a date formatter accepts. Numbers are epoch SECONDS. */
export type DateLike = number | Date | string | null | undefined

/** Anything a number formatter accepts. Strings are canonical decimals ("1500.0000"). */
export type NumberLike = number | string | null | undefined

/** Locales whose money text keeps the pre-D8 ISO-code prefix. */
const LEGACY_MONEY_LOCALES = new Set(['id', 'id-id', 'en', 'en-us'])

const SEPARATORS = new Map<string, { group: string; decimal: string }>()

/**
 * Group / decimal separators for `locale`, read once from Intl (design D8).
 * A structurally invalid tag falls back to the en separators.
 */
export function separators(locale: string): { group: string; decimal: string } {
  const cached = SEPARATORS.get(locale)
  if (cached) return cached
  let found: { group: string; decimal: string }
  try {
    const parts = new Intl.NumberFormat(locale).formatToParts(1234567.5)
    found = {
      group: parts.find((p) => p.type === 'group')?.value || ',',
      decimal: parts.find((p) => p.type === 'decimal')?.value || '.',
    }
  } catch {
    found = { group: ',', decimal: '.' }
  }
  SEPARATORS.set(locale, found)
  return found
}

/** id and en write their own dates ("12 Okt 2026"); the rest follow Intl. */
const MONTHS_SHORT: Record<'id' | 'en', readonly string[]> = {
  id: ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'],
  en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
}

/** Parse a value into a finite Decimal; null/''/garbage → 0. */
export function toDecimalSafe(val: NumberLike): Decimal {
  if (val === null || val === undefined || val === '') return new Decimal(0)
  try {
    const d = new Decimal(typeof val === 'number' ? val : String(val).trim())
    return d.isFinite() ? d : new Decimal(0)
  } catch {
    return new Decimal(0)
  }
}

/** "id" / "en" for the locales with their own month table, else null. */
function tableLocale(locale: string): 'id' | 'en' | null {
  const language = locale.toLowerCase().split('-')[0]
  return language === 'id' || language === 'en' ? language : null
}

const DATE_FORMATS = new Map<string, Intl.DateTimeFormat>()

/** A cached Intl date format; a structurally invalid tag falls back to en. */
export function intlDate(locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale} ${JSON.stringify(options)}`
  let format = DATE_FORMATS.get(key)
  if (!format) {
    try {
      format = new Intl.DateTimeFormat(locale, options)
    } catch {
      format = new Intl.DateTimeFormat('en', options)
    }
    DATE_FORMATS.set(key, format)
  }
  return format
}

/** The twelve short month names in `locale`. */
export function monthNames(locale: string): readonly string[] {
  const table = tableLocale(locale)
  if (table) return MONTHS_SHORT[table]
  const format = intlDate(locale, { month: 'short' })
  return Array.from({ length: 12 }, (_, m) => format.format(new Date(2026, m, 1)))
}

/** "Okt 2026" / "Oct 2026" / "2026年10月". */
export function formatMonth(year: number, month: number, locale: string = 'id'): string {
  const table = tableLocale(locale)
  if (table) return `${MONTHS_SHORT[table][month - 1]} ${year}`
  return intlDate(locale, { month: 'short', year: 'numeric' }).format(new Date(year, month - 1, 1))
}

/** India writes 12,34,567: the last three digits, then pairs. */
function indianGrouping(locale: string): boolean {
  return /^hi(-|$)|-IN$/i.test(locale)
}

function group(intDigits: string, sep: string, locale: string): string {
  if (indianGrouping(locale) && intDigits.length > 3) {
    const head = intDigits.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, sep)
    return `${head}${sep}${intDigits.slice(-3)}`
  }
  return intDigits.replace(/\B(?=(\d{3})+(?!\d))/g, sep)
}

/**
 * Render a Decimal with locale grouping. `dp` fixes the decimals;
 * `undefined` keeps the significant decimals only (trailing zeros stripped).
 */
function renderDecimal(d: Decimal, locale: string, dp?: number): string {
  let v = dp === undefined ? d : d.toDecimalPlaces(dp, Decimal.ROUND_HALF_UP)
  if (v.isZero()) v = new Decimal(0) // normalizes -0
  const { group: g, decimal } = separators(locale)
  const fixed = dp === undefined ? v.abs().toFixed() : v.abs().toFixed(dp)
  const [intPart = '0', fracPart] = fixed.split('.')
  const body = fracPart
    ? `${group(intPart, g, locale)}${decimal}${fracPart}`
    : group(intPart, g, locale)
  return `${v.isNegative() ? '-' : ''}${body}`
}

/** Decimals used for a currency, from currencies.json (unknown code → 2). */
export function currencyDecimals(currency: string): number {
  return referenceCurrencyDecimals(currency.toUpperCase())
}

/**
 * Format money at the currency's decimals (half-up). id / en / en-US keep the
 * original prefixes ("Rp 1.500.000", "USD 1.234,56"); every other locale
 * uses the catalogue symbol ("€ 1.234,50"). Never prints "-0".
 *
 * @example formatMoney('1500000.0000') // "Rp 1.500.000"
 * @example formatMoney('1234.5', 'USD', 'en') // "USD 1,234.50"
 */
export function formatMoney(
  value: NumberLike,
  currency: string = baseCurrency(),
  locale: string = 'id'
): string {
  const code = currency.toUpperCase()
  const body = renderDecimal(toDecimalSafe(value), locale, currencyDecimals(code))
  const negative = body.startsWith('-')
  const legacy = LEGACY_MONEY_LOCALES.has(locale.toLowerCase())
  let prefix = findCurrency(code)?.symbol ?? code
  if (legacy) prefix = code === 'IDR' ? 'Rp' : code
  return `${negative ? '-' : ''}${prefix} ${negative ? body.slice(1) : body}`
}

/**
 * Format a plain amount with grouping but no currency prefix. `dp`
 * defaults to the significant decimals ("1500000.50" → "1.500.000,5").
 */
export function formatAmount(value: NumberLike, locale: string = 'id', dp?: number): string {
  return renderDecimal(toDecimalSafe(value), locale, dp)
}

/**
 * Format a quantity: grouping + trailing zeros stripped.
 * "30.0000" → "30", "1.5000" → "1,5" (id) / "1.5" (en).
 */
export function formatQty(value: NumberLike, locale: string = 'id'): string {
  return renderDecimal(toDecimalSafe(value), locale)
}

/**
 * Coerce a DateLike into a JS Date, or null when empty/invalid.
 * - number: epoch seconds (≥ 1e12 → milliseconds)
 * - "YYYY-MM-DD": LOCAL midnight of that calendar day
 * - other strings: `new Date(str)` (ISO timestamps)
 */
export function toDate(value: DateLike): Date | null {
  if (value === null || value === undefined || value === '') return null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    const d = new Date(Math.abs(value) >= 1e12 ? value : value * 1000)
    return Number.isNaN(d.getTime()) ? null : d
  }
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  if (ymd) {
    const d = new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]))
    return Number.isNaN(d.getTime()) ? null : d
  }
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? null : d
}

/** "12 Okt 2026" (id) / "12 Oct 2026" (en) / "12.10.2026" (de). Empty/invalid → "". */
export function formatDate(value: DateLike, locale: string = 'id'): string {
  const d = toDate(value)
  if (!d) return ''
  const table = tableLocale(locale)
  if (!table) return intlDate(locale, { dateStyle: 'medium' }).format(d)
  return `${d.getDate()} ${MONTHS_SHORT[table][d.getMonth()]} ${d.getFullYear()}`
}

/** "12 Okt 2026 14:05" (24h, local time). Empty/invalid → "". */
export function formatDateTime(value: DateLike, locale: string = 'id'): string {
  const d = toDate(value)
  if (!d) return ''
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${formatDate(d, locale)} ${hh}:${mm}`
}

/**
 * LOCAL "YYYY-MM-DD" for `<input type="date">`. Never uses toISOString
 * (UTC would shift the day for UTC+7 users before 07:00). Empty → "".
 */
export function toDateInputValue(value: DateLike): string {
  const d = toDate(value)
  if (!d) return ''
  const y = String(d.getFullYear()).padStart(4, '0')
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/**
 * Parse a `<input type="date">` value into a LOCAL Date at 00:00:00.000
 * (or 23:59:59.999 with `{ endOfDay: true }`, for inclusive range ends).
 * Invalid/empty → null.
 */
export function fromDateInputValue(
  value: string | null | undefined,
  opts: { endOfDay?: boolean } = {}
): Date | null {
  if (!value) return null
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2]) - 1
  const day = Number(m[3])
  const d = opts.endOfDay ? new Date(y, mo, day, 23, 59, 59, 999) : new Date(y, mo, day)
  // Reject rollovers like 2026-02-31.
  if (d.getFullYear() !== y || d.getMonth() !== mo || d.getDate() !== day) return null
  return d
}

/** `fromDateInputValue` as epoch SECONDS (the DB convention), or null. */
export function dateInputToEpochSeconds(
  value: string | null | undefined,
  opts: { endOfDay?: boolean } = {}
): number | null {
  const d = fromDateInputValue(value, opts)
  return d ? Math.floor(d.getTime() / 1000) : null
}

/**
 * Orders two epoch-second stamps by LOCAL calendar day only (< 0: `a` is
 * earlier, 0: same day). The clock time of a document date means nothing,
 * so lists sort by this and keep their order of entry within a day.
 */
export function compareDays(a: number, b: number): number {
  return new Date(a * 1000).setHours(0, 0, 0, 0) - new Date(b * 1000).setHours(0, 0, 0, 0)
}

/**
 * Parse money typed by a user into a canonical decimal string
 * ("1500000.5"), or null when empty/invalid. Accepts:
 *   "1.500.000" · "1500000" · "1.500.000,50" · "1,500,000.50" · "Rp 1.500" · "-250" · "(250)"
 *
 * Separator rules:
 *   - both "." and "," present → the LAST one is the decimal separator;
 *   - the same separator repeated → grouping;
 *   - a single separator is resolved with the locale hint:
 *       id: "," is decimal; "." is grouping only when followed by exactly 3 digits.
 *       en: "." is decimal; "," is grouping only when followed by exactly 3 digits.
 *   - with `currency` given and that currency having no decimals (IDR, JPY),
 *     "15.000" is fifteen thousand in every locale: a dot before exactly 3
 *     digits is a thousands mark, not a fraction nobody types. The decimal
 *     comma of id / de still works ("234,567" → 234.567).
 */
export function parseMoneyInput(
  raw: string | null | undefined,
  locale: string = 'id',
  currency?: string | undefined
): string | null {
  if (raw === null || raw === undefined) return null
  let s = String(raw).trim()
  if (!s) return null
  let negative = false
  if (/^\(.*\)$/.test(s)) {
    negative = true
    s = s.slice(1, -1)
  }
  s = s.replace(/rp|idr|[a-z]{3}(?=\s|\d|$)/gi, '').replace(/[\s ']/g, '')
  if (s.startsWith('-')) {
    negative = !negative
    s = s.slice(1)
  } else if (s.endsWith('-')) {
    negative = !negative
    s = s.slice(0, -1)
  }
  if (!s || !/^[\d.,]+$/.test(s)) return null

  const lastDot = s.lastIndexOf('.')
  const lastComma = s.lastIndexOf(',')
  let intPart = s
  let fracPart = ''
  const split = (sepIdx: number, groupSep: string) => {
    intPart = s.slice(0, sepIdx).split(groupSep).join('')
    fracPart = s.slice(sepIdx + 1)
  }

  if (lastDot >= 0 && lastComma >= 0) {
    if (lastDot > lastComma) split(lastDot, ',')
    else split(lastComma, '.')
  } else if (lastDot >= 0 || lastComma >= 0) {
    const sep = lastDot >= 0 ? '.' : ','
    const count = s.split(sep).length - 1
    const idx = s.lastIndexOf(sep)
    const after = s.length - idx - 1
    const head = s.slice(0, idx)
    const decimalSep = separators(locale).decimal
    const dotIsThousands = sep === '.' && currency !== undefined && currencyDecimals(currency) === 0
    const isGrouping =
      count > 1 ||
      ((sep !== decimalSep || dotIsThousands) && after === 3 && head !== '' && !/^0+$/.test(head))
    if (isGrouping) intPart = s.split(sep).join('')
    else split(idx, sep === '.' ? ',' : '.')
  }

  if (/[.,]/.test(fracPart) || /[.,]/.test(intPart)) return null
  if (intPart === '' && fracPart === '') return null
  const canonical = `${intPart || '0'}${fracPart ? `.${fracPart}` : ''}`
  if (!/^\d+(\.\d+)?$/.test(canonical)) return null
  let d = new Decimal(canonical)
  if (negative) d = d.negated()
  if (d.isZero()) d = new Decimal(0)
  return d.toFixed()
}

/** Formatters bound to one locale (what `useFormatters()` returns). */
export interface BoundFormatters {
  locale: FormatLocale
  money: (value: NumberLike, currency?: string) => string
  amount: (value: NumberLike, dp?: number) => string
  qty: (value: NumberLike) => string
  date: (value: DateLike) => string
  dateTime: (value: DateLike) => string
  parseMoney: (raw: string | null | undefined, currency?: string | undefined) => string | null
}

/** `createFormatters` result: the exact tag bound, not just the app locale. */
export type LocaleFormatters<L extends string = FormatLocale> = Omit<BoundFormatters, 'locale'> & {
  readonly locale: L
}

/** Bind every formatter to `locale` (non-React callers, CSV exports). */
export function createFormatters<L extends string>(locale: L): LocaleFormatters<L> {
  return {
    locale,
    money: (v, c = baseCurrency()) => formatMoney(v, c, locale),
    amount: (v, dp) => formatAmount(v, locale, dp),
    qty: (v) => formatQty(v, locale),
    date: (v) => formatDate(v, locale),
    dateTime: (v) => formatDateTime(v, locale),
    parseMoney: (raw, currency) => parseMoneyInput(raw, locale, currency),
  }
}

/**
 * Formatters bound to the current app locale. Falls back to "id" outside
 * a LocaleProvider (isolated component tests), so it never throws.
 */
export function useFormatters(): BoundFormatters {
  const ctx = useOptionalLocale()
  const locale: FormatLocale = ctx?.formatLocale ?? ctx?.locale ?? 'id'
  return useMemo(() => createFormatters(locale), [locale])
}

/** The current formatting locale ("id" outside a provider). */
export function useFormatLocale(): FormatLocale {
  const ctx = useOptionalLocale()
  return ctx?.formatLocale ?? ctx?.locale ?? 'id'
}
