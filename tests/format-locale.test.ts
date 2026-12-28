/**
 * lib/format with any BCP 47 locale (plan global-ready, design D8).
 *
 * Covered:
 *   - id and en keep today's exact output (money prefix, grouping, months);
 *     en-US is the same as en;
 *   - other locales take their group / decimal separators from
 *     Intl.NumberFormat(locale).formatToParts(1234567.5), always grouping by
 *     three, with digits taken from the decimal string;
 *   - money in a locale other than id / en / en-US is "<symbol> <number>"
 *     with the symbol from currencies.json ("£ 1,234.50" in en-GB);
 *   - decimals come from currencies.json: JPY 0, KWD 3;
 *   - values beyond 2^53 keep every digit;
 *   - parseMoneyInput reads what the formatters write in de-DE and fr-FR.
 *
 * Contract chosen here (D8 leaves it open): the "<symbol> <number>" rule
 * applies to every locale except id, en and en-US, which keep the ISO
 * code prefix for non-IDR currencies ("USD 1,234.50"), as
 * tests/format.test.ts pins today.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  createFormatters,
  currencyDecimals,
  formatAmount,
  formatDate,
  formatMoney,
  formatMonth,
  formatQty,
  monthNames,
  parseMoneyInput,
} from '../src/renderer/lib/format'

/** Symbol of a currency in currencies.json (read on use, so the legacy pins run on their own). */
function symbol(code: string): string {
  const currencies = JSON.parse(
    readFileSync(resolve('src', 'shared', 'data', 'currencies.json'), 'utf8')
  ) as Array<{ code: string; symbol: string }>
  return currencies.find((c) => c.code === code)?.symbol ?? '?'
}

/** Separators the design reads from Intl. */
function seps(locale: string): { group: string; decimal: string } {
  const parts = new Intl.NumberFormat(locale).formatToParts(1234567.5)
  return {
    group: parts.find((p) => p.type === 'group')?.value ?? '',
    decimal: parts.find((p) => p.type === 'decimal')?.value ?? '',
  }
}

/** "1234567.89" written with the locale's separators, grouped by three. */
function expected(locale: string, intDigits: string, frac: string): string {
  const { group, decimal } = seps(locale)
  const grouped = intDigits.replace(/\B(?=(\d{3})+(?!\d))/g, group)
  return frac ? `${grouped}${decimal}${frac}` : grouped
}

const OTHER_LOCALES = ['de-DE', 'fr-FR', 'es-ES', 'pt-BR', 'zh-CN'] as const

describe('id and en are unchanged', () => {
  it('money, amounts and quantities', () => {
    expect(formatMoney('1500000.0000')).toBe('Rp 1.500.000')
    expect(formatMoney('1500000', 'IDR', 'en')).toBe('Rp 1,500,000')
    expect(formatMoney('1234.5', 'USD')).toBe('USD 1.234,50')
    expect(formatMoney('1234.5', 'usd', 'en')).toBe('USD 1,234.50')
    expect(formatMoney('-2500')).toBe('-Rp 2.500')
    expect(formatAmount('1500000.5', 'id', 2)).toBe('1.500.000,50')
    expect(formatQty('1.5000', 'en')).toBe('1.5')
  })

  it('en-US formats exactly like en, dates included', () => {
    expect(formatMoney('1234.5', 'USD', 'en-US')).toBe('USD 1,234.50')
    expect(formatMoney('1500000', 'IDR', 'en-US')).toBe('Rp 1,500,000')
    expect(formatAmount('1234567.891', 'en-US', 2)).toBe('1,234,567.89')
    expect(formatAmount('1234567.891', 'en', 2)).toBe('1,234,567.89')
    expect(formatDate('2026-10-12', 'en-US')).toBe('12 Oct 2026')
    expect(formatDate('2026-10-12', 'id')).toBe('12 Okt 2026')
  })
})

describe('separators from Intl', () => {
  it('pins de-DE exactly', () => {
    // 1234567.891 at 2 dp, half-up → 1234567.89.
    expect(formatAmount('1234567.891', 'de-DE', 2)).toBe('1.234.567,89')
  })

  it.each(OTHER_LOCALES)('%s uses its Intl group and decimal separators', (locale) => {
    const { group, decimal } = seps(locale)
    expect(group).not.toBe('')
    expect(decimal).not.toBe('')
    expect(formatAmount('1234567.891', locale, 2)).toBe(expected(locale, '1234567', '89'))
    expect(formatQty('12500.2500', locale)).toBe(expected(locale, '12500', '25'))
    expect(formatAmount('-1234.5', locale, 2)).toBe(`-${expected(locale, '1234', '50')}`)
  })

  it('always groups by three, even where Intl would not group four digits (es-ES)', () => {
    expect(formatAmount('1234.5', 'es-ES', 2)).toBe('1.234,50')
  })

  it('createFormatters binds a BCP 47 locale', () => {
    const f = createFormatters('de-DE')
    expect(f.locale).toBe('de-DE')
    expect(f.amount('1234567.891', 2)).toBe('1.234.567,89')
    expect(f.parseMoney('1.234,5')).toBe('1234.5')
  })
})

describe('money with symbols and currency decimals', () => {
  it('en-GB: "£ 1,234.50"', () => {
    expect(formatMoney('1234.5', 'GBP', 'en-GB')).toBe('£ 1,234.50')
  })

  it('de-DE: euro and rupiah symbols', () => {
    expect(formatMoney('1234.5', 'EUR', 'de-DE')).toBe(`${symbol('EUR')} 1.234,50`)
    expect(formatMoney('1500000', 'IDR', 'de-DE')).toBe('Rp 1.500.000')
    expect(formatMoney('-1234.5', 'EUR', 'de-DE')).toBe(`-${symbol('EUR')} 1.234,50`)
  })

  it('JPY has 0 decimals, KWD 3 (half-up)', () => {
    expect(currencyDecimals('JPY')).toBe(0)
    expect(currencyDecimals('KWD')).toBe(3)
    expect(currencyDecimals('IDR')).toBe(0)
    expect(currencyDecimals('USD')).toBe(2)
    // 1234.5 → 1235 (0 dp, half-up).
    expect(formatMoney('1234.5', 'JPY', 'de-DE')).toBe(`${symbol('JPY')} 1.235`)
    // 1234.5675 → 1234.568 (3 dp, half-up).
    expect(formatMoney('1234.5675', 'KWD', 'de-DE')).toBe(`${symbol('KWD')} 1.234,568`)
    expect(formatMoney('1234.5675', 'KWD', 'en-GB')).toBe(`${symbol('KWD')} 1,234.568`)
  })
})

describe('precision and parsing', () => {
  it('keeps every digit beyond 2^53', () => {
    const huge = '123456789012345678901234.56'
    expect(formatAmount(huge, 'de-DE', 2)).toBe('123.456.789.012.345.678.901.234,56')
    expect(formatAmount(huge, 'en-US', 2)).toBe('123,456,789,012,345,678,901,234.56')
    expect(formatMoney(huge, 'EUR', 'de-DE')).toBe(
      `${symbol('EUR')} 123.456.789.012.345.678.901.234,56`
    )
  })

  it('parseMoneyInput round-trips de-DE output and uses its decimal comma as the hint', () => {
    const cases: Array<[string, string]> = [
      ['1234567.89', '1234567.89'],
      ['0.5', '0.5'],
      ['1500000', '1500000'],
      ['-250.75', '-250.75'],
    ]
    for (const [value, parsed] of cases) {
      expect(parseMoneyInput(formatAmount(value, 'de-DE', 2), 'de-DE'), value).toBe(parsed)
    }
    expect(parseMoneyInput('1.500', 'de-DE')).toBe('1500')
    expect(parseMoneyInput('1,5', 'de-DE')).toBe('1.5')
  })

  it('parseMoneyInput reads fr-FR output (narrow no-break space grouping)', () => {
    expect(parseMoneyInput(formatAmount('1234567.89', 'fr-FR', 2), 'fr-FR')).toBe('1234567.89')
  })
})

describe('dates and numbers in the other languages', () => {
  it('writes dates the local way', () => {
    expect(formatDate('2026-10-05', 'de-DE')).toBe('05.10.2026')
    expect(formatDate('2026-10-05', 'ja-JP')).toBe('2026/10/05')
    expect(formatDate('2026-10-05', 'es-ES')).toContain('oct')
    expect(formatMonth(2026, 10, 'de-DE')).toContain('Okt')
    expect(formatMonth(2026, 10, 'id')).toBe('Okt 2026')
    expect(monthNames('en')[4]).toBe('May')
    expect(monthNames('es')[0]).toMatch(/^ene/)
  })

  it('groups by lakh and crore in India, and reads it back', () => {
    expect(formatAmount('12345678.5', 'hi-IN', 2)).toBe('1,23,45,678.50')
    expect(formatAmount('1234567', 'en-IN')).toBe('12,34,567')
    expect(formatAmount('-999', 'hi-IN')).toBe('-999')
    expect(formatAmount('100000', 'hi')).toBe('1,00,000')
    expect(parseMoneyInput('1,23,45,678.50', 'hi-IN')).toBe('12345678.5')
    expect(parseMoneyInput('1,00,000', 'hi-IN')).toBe('100000')
  })
})
