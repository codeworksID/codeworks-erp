import { describe, expect, it } from 'vitest'
import {
  formatUnconverted,
  sumDocs,
  toBaseAmount,
} from '../src/renderer/pages/dashboard/revenueMetrics'

const doc = (total: string, currencyCode: string, status: string, fxRateLocked?: string) => ({
  total,
  currencyCode,
  status,
  ...(fxRateLocked !== undefined ? { fxRateLocked } : {}),
})

describe('dashboard revenue metrics', () => {
  it('counts only posted and paid documents', () => {
    const sum = sumDocs([
      doc('100', 'IDR', 'posted'),
      doc('200', 'IDR', 'paid'),
      doc('400', 'IDR', 'draft'),
      doc('800', 'IDR', 'void'),
    ])
    expect(sum.base.toFixed(0)).toBe('300')
    expect(sum.count).toBe(2)
  })

  it('converts foreign currencies with the locked rate (base units per document unit)', () => {
    expect(toBaseAmount(doc('10', 'USD', 'posted', '16000'))?.toFixed(0)).toBe('160000')
    const sum = sumDocs([doc('1000', 'IDR', 'paid'), doc('10', 'USD', 'paid', '16000')])
    expect(sum.base.toFixed(0)).toBe('161000')
    expect(sum.unconverted).toEqual({})
  })

  it('never adds amounts it cannot convert; keeps them per currency', () => {
    const sum = sumDocs([
      doc('1000', 'IDR', 'paid'),
      doc('10', 'USD', 'paid'),
      doc('5', 'USD', 'posted', '0'),
      doc('20', 'SGD', 'posted', ''),
    ])
    expect(sum.base.toFixed(0)).toBe('1000')
    expect(sum.unconverted.USD?.toFixed(0)).toBe('15')
    expect(sum.unconverted.SGD?.toFixed(0)).toBe('20')
    expect(formatUnconverted(sum)).toBe('USD 15,00 · SGD 20,00')
  })

  it('is decimal-exact (no float drift)', () => {
    const sum = sumDocs([doc('0.1', 'IDR', 'paid'), doc('0.2', 'IDR', 'paid')])
    expect(sum.base.toString()).toBe('0.3')
  })
})
