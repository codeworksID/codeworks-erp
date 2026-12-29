/**
 * lib/format — money / qty / date formatting and money parsing.
 * Dates are built with the local-time Date constructor so the assertions
 * hold in any TZ (the formatters are local-time by design).
 */
import { describe, expect, it } from 'vitest'
import { formatCurrency } from '../src/renderer/lib/documentTemplateEngine'
import {
  compareDays,
  createFormatters,
  dateInputToEpochSeconds,
  formatAmount,
  formatDate,
  formatDateTime,
  formatMoney,
  formatQty,
  fromDateInputValue,
  parseMoneyInput,
  toDateInputValue,
} from '../src/renderer/lib/format'

describe('formatMoney', () => {
  it('IDR: Rp prefix, 0 dp, id grouping, half-up rounding', () => {
    expect(formatMoney('1500000.0000')).toBe('Rp 1.500.000')
    expect(formatMoney('1500000.5')).toBe('Rp 1.500.001')
    expect(formatMoney(0)).toBe('Rp 0')
    expect(formatMoney('-0.0000')).toBe('Rp 0')
    expect(formatMoney('-2500')).toBe('-Rp 2.500')
  })
  it('non-IDR: code prefix, 2 dp', () => {
    expect(formatMoney('1234.5', 'USD')).toBe('USD 1.234,50')
    expect(formatMoney('1234.5', 'usd', 'en')).toBe('USD 1,234.50')
  })
  it('en locale grouping for IDR', () => {
    expect(formatMoney('1500000', 'IDR', 'en')).toBe('Rp 1,500,000')
  })
  it('garbage / null → zero, never throws', () => {
    expect(formatMoney(null)).toBe('Rp 0')
    expect(formatMoney('abc')).toBe('Rp 0')
  })
  it('documentTemplateEngine.formatCurrency delegates (id style)', () => {
    expect(formatCurrency('1500000.0000', 'IDR')).toBe('Rp 1.500.000')
    expect(formatCurrency('1234.5', 'USD')).toBe('USD 1.234,50')
  })
})

describe('formatQty / formatAmount', () => {
  it('strips trailing zeros', () => {
    expect(formatQty('30.0000')).toBe('30')
    expect(formatQty('1.5000')).toBe('1,5')
    expect(formatQty('1.5000', 'en')).toBe('1.5')
    expect(formatQty('12500.2500')).toBe('12.500,25')
    expect(formatQty('-3.000')).toBe('-3')
  })
  it('formatAmount with fixed dp', () => {
    expect(formatAmount('1500000.5', 'id', 2)).toBe('1.500.000,50')
    expect(formatAmount('1500000.50')).toBe('1.500.000,5')
  })
})

describe('dates', () => {
  const oct12 = new Date(2026, 9, 12, 14, 5)
  const epoch = Math.floor(oct12.getTime() / 1000)

  it('formatDate follows the locale', () => {
    expect(formatDate(epoch, 'id')).toBe('12 Okt 2026')
    expect(formatDate(epoch, 'en')).toBe('12 Oct 2026')
    expect(formatDate(oct12)).toBe('12 Okt 2026')
    expect(formatDate('2026-08-17')).toBe('17 Agu 2026')
    expect(formatDate('2026-05-01', 'id')).toBe('1 Mei 2026')
  })
  it('treats huge numbers as milliseconds', () => {
    expect(formatDate(oct12.getTime())).toBe('12 Okt 2026')
  })
  it('formatDateTime adds 24h time', () => {
    expect(formatDateTime(epoch, 'id')).toBe('12 Okt 2026 14:05')
    expect(formatDateTime(epoch, 'en')).toBe('12 Oct 2026 14:05')
  })
  it('empty / invalid → ""', () => {
    expect(formatDate(null)).toBe('')
    expect(formatDate('not a date')).toBe('')
    expect(formatDateTime(undefined)).toBe('')
  })
  it('toDateInputValue uses LOCAL date parts (no UTC shift)', () => {
    // 00:30 local is still "yesterday" in UTC for any UTC+ zone.
    expect(toDateInputValue(new Date(2026, 0, 1, 0, 30))).toBe('2026-01-01')
    expect(toDateInputValue(new Date(2026, 11, 31, 23, 59))).toBe('2026-12-31')
    expect(toDateInputValue(null)).toBe('')
  })
  it('fromDateInputValue → local midnight / end of day; rejects rollovers', () => {
    const d = fromDateInputValue('2026-10-12')
    expect(d?.getFullYear()).toBe(2026)
    expect(d?.getMonth()).toBe(9)
    expect(d?.getDate()).toBe(12)
    expect(d?.getHours()).toBe(0)
    const end = fromDateInputValue('2026-10-12', { endOfDay: true })
    expect(end?.getHours()).toBe(23)
    expect(end?.getMilliseconds()).toBe(999)
    expect(fromDateInputValue('2026-02-31')).toBeNull()
    expect(fromDateInputValue('')).toBeNull()
    expect(toDateInputValue(fromDateInputValue('2026-03-09'))).toBe('2026-03-09')
  })
  it('dateInputToEpochSeconds', () => {
    expect(dateInputToEpochSeconds('2026-10-12')).toBe(
      Math.floor(new Date(2026, 9, 12).getTime() / 1000)
    )
    expect(dateInputToEpochSeconds('x')).toBeNull()
  })
})

describe('parseMoneyInput', () => {
  it.each([
    ['1.500.000', '1500000'],
    ['1500000', '1500000'],
    ['1.500.000,50', '1500000.5'],
    ['1,500,000.50', '1500000.5'],
    ['Rp 1.500.000', '1500000'],
    ['Rp1.500', '1500'],
    ['1,5', '1.5'],
    ['1.5', '1.5'],
    ['0,500', '0.5'],
    ['-250', '-250'],
    ['(250)', '-250'],
    ['  12 500 ', '12500'],
    ['USD 1,234.56', '1234.56'],
    ['0', '0'],
  ])('id: %s → %s', (raw, expected) => {
    expect(parseMoneyInput(raw)).toBe(expected)
  })
  it('single separator follows the locale hint', () => {
    expect(parseMoneyInput('1.500', 'id')).toBe('1500')
    expect(parseMoneyInput('1.500', 'en')).toBe('1.5')
    expect(parseMoneyInput('1,500', 'en')).toBe('1500')
    expect(parseMoneyInput('1,500', 'id')).toBe('1.5')
  })
  it('a dot before three digits is thousands in a currency without decimals', () => {
    for (const locale of ['en', 'hi', 'ja', 'zh', 'id', 'de']) {
      expect(parseMoneyInput('15.000', locale, 'IDR'), locale).toBe('15000')
      expect(parseMoneyInput('-1.500', locale, 'JPY'), locale).toBe('-1500')
      // Not a thousands group: read as before.
      expect(parseMoneyInput('0.125', locale, 'IDR'), locale).toBe('0.125')
      expect(parseMoneyInput('15.5', locale, 'IDR'), locale).toBe('15.5')
    }
    // The decimal comma keeps working, and so does every other currency.
    expect(parseMoneyInput('234,567', 'id', 'IDR')).toBe('234.567')
    expect(parseMoneyInput('234,567', 'en', 'IDR')).toBe('234567')
    expect(parseMoneyInput('1,234.567', 'en', 'IDR')).toBe('1234.567')
    expect(parseMoneyInput('1.125', 'en', 'USD')).toBe('1.125')
    expect(parseMoneyInput('1.125', 'en', 'KWD')).toBe('1.125')
    expect(parseMoneyInput('1.125', 'en')).toBe('1.125')
  })
  it('compareDays looks at the local day only', () => {
    const at = (d: number, h: number) => new Date(2026, 9, d, h).getTime() / 1000
    expect(compareDays(at(5, 0), at(5, 23))).toBe(0)
    expect(compareDays(at(5, 23), at(6, 0))).toBeLessThan(0)
    expect(compareDays(at(6, 0), at(5, 23))).toBeGreaterThan(0)
  })
  it('rejects garbage and empty', () => {
    expect(parseMoneyInput('')).toBeNull()
    expect(parseMoneyInput('   ')).toBeNull()
    expect(parseMoneyInput('abc')).toBeNull()
    expect(parseMoneyInput('1.2.3,4,5')).toBeNull()
    expect(parseMoneyInput(null)).toBeNull()
  })
})

describe('createFormatters', () => {
  it('binds every formatter to a locale', () => {
    const f = createFormatters('en')
    expect(f.money('1000')).toBe('Rp 1,000')
    expect(f.qty('2.50')).toBe('2.5')
    expect(f.parseMoney('1.500')).toBe('1.5')
  })
})
