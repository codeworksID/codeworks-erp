/**
 * Document tax computation (plan global-ready, design D5) on
 * `src/main/accounting/tax.ts`.
 *
 * Contract pinned here:
 *   computeDocumentTotals(
 *     currencyCode: string,
 *     lines: Array<{ qty: string; unitPrice: string; taxRate?: string; taxKey?: string }>,
 *     opts?: {
 *       pricesIncludeTax: boolean
 *       rounding: 'down' | 'half_up'
 *       baseCurrency: string
 *     }
 *   ): ComputedTotals
 *   - `opts` omitted = { pricesIncludeTax: false, rounding: 'down', baseCurrency: 'IDR' }
 *     (today's behaviour; tests/business-remediation.test.ts calls it with two arguments);
 *   - decimals come from src/shared/data/currencies.json (IDR 0, JPY 0, KWD 3;
 *     a code missing from the file → 2), never from an argument;
 *   - tax is rounded DOWN only when rounding = 'down' and currencyCode = baseCurrency,
 *     otherwise half-up, both to the currency's decimals;
 *   - groups key on `taxKey` when given, else on the rate; equal rates under
 *     different keys stay separate.
 */
import Decimal from 'decimal.js'
import { describe, expect, it } from 'vitest'
import { computeDocumentTotals, money } from '../src/main/accounting/tax'

type Opts = { pricesIncludeTax: boolean; rounding: 'down' | 'half_up'; baseCurrency: string }
const ID: Opts = { pricesIncludeTax: false, rounding: 'down', baseCurrency: 'IDR' }
const ID_INCL: Opts = { ...ID, pricesIncludeTax: true }
const HALF_UP_USD: Opts = { pricesIncludeTax: false, rounding: 'half_up', baseCurrency: 'USD' }

/** Totals and lines as 4 dp strings. */
function view(t: ReturnType<typeof computeDocumentTotals>) {
  return {
    subtotal: money(t.subtotal),
    taxAmount: money(t.taxAmount),
    total: money(t.total),
    lines: t.lines.map((l) => [money(l.subtotal), money(l.tax), money(l.total)]),
  }
}

describe('exclusive prices (unchanged)', () => {
  const lines = [
    { qty: '1', unitPrice: '1015', taxRate: '11' },
    { qty: '1', unitPrice: '1015', taxRate: '11' },
    { qty: '3', unitPrice: '100', taxRate: '0' },
  ]

  it('IDR, rounded down, with and without opts (copied from business-remediation)', () => {
    // DPP 2030 × 11% = 223.3 → 223; line 1: 111.65 → 111; line 2 takes 223 − 111 = 112.
    const want = {
      subtotal: '2330.0000',
      taxAmount: '223.0000',
      total: '2553.0000',
      lines: [
        ['1015.0000', '111.0000', '1126.0000'],
        ['1015.0000', '112.0000', '1127.0000'],
        ['300.0000', '0.0000', '300.0000'],
      ],
    }
    expect(view(computeDocumentTotals('IDR', lines))).toEqual(want)
    expect(view(computeDocumentTotals('IDR', lines, ID))).toEqual(want)
    const sum = computeDocumentTotals('IDR', lines, ID).lines.reduce(
      (acc, l) => acc.plus(l.total),
      new Decimal(0)
    )
    expect(money(sum)).toBe('2553.0000')
  })

  it('USD, half-up to 2 dp (copied from business-remediation)', () => {
    // 10.05 × 11% = 1.1055 → 1.11.
    const usd = [{ qty: '1', unitPrice: '10.05', taxRate: '11' }]
    expect(money(computeDocumentTotals('USD', usd).taxAmount)).toBe('1.1100')
    expect(money(computeDocumentTotals('USD', usd, ID).taxAmount)).toBe('1.1100')
    expect(money(computeDocumentTotals('USD', usd, HALF_UP_USD).taxAmount)).toBe('1.1100')
  })

  it('rounds down only when the document is in the base currency', () => {
    // USD base with rounding down: 1.1055 → 1.10.
    const usd = [{ qty: '1', unitPrice: '10.05', taxRate: '11' }]
    expect(money(computeDocumentTotals('USD', usd, { ...ID, baseCurrency: 'USD' }).taxAmount)).toBe(
      '1.1000'
    )
    // IDR document in a USD-base company: 1015 × 11% = 111.65 → half-up 112.
    const idr = [{ qty: '1', unitPrice: '1015', taxRate: '11' }]
    expect(money(computeDocumentTotals('IDR', idr, { ...ID, baseCurrency: 'USD' }).taxAmount)).toBe(
      '112.0000'
    )
    expect(money(computeDocumentTotals('IDR', idr, ID).taxAmount)).toBe('111.0000')
    // half_up never rounds down, even in the base currency.
    expect(money(computeDocumentTotals('IDR', idr, { ...ID, rounding: 'half_up' }).taxAmount)).toBe(
      '112.0000'
    )
  })

  it('a currency missing from currencies.json rounds to 2 dp', () => {
    const zzz = [{ qty: '1', unitPrice: '10.05', taxRate: '11' }]
    expect(money(computeDocumentTotals('ZZZ', zzz, HALF_UP_USD).taxAmount)).toBe('1.1100')
  })
})

describe('inclusive prices', () => {
  it('single line, IDR rounded down', () => {
    // g = 1000; 1000 × 11 / 111 = 99.099… → 99; subtotal 901.
    expect(
      view(computeDocumentTotals('IDR', [{ qty: '1', unitPrice: '1000', taxRate: '11' }], ID_INCL))
    ).toEqual({
      subtotal: '901.0000',
      taxAmount: '99.0000',
      total: '1000.0000',
      lines: [['901.0000', '99.0000', '1000.0000']],
    })
  })

  it('single line, USD half-up', () => {
    // g = 100; 1100 / 111 = 9.9099… → 9.91; subtotal 90.09.
    expect(
      view(
        computeDocumentTotals('USD', [{ qty: '2', unitPrice: '50', taxRate: '11' }], {
          ...HALF_UP_USD,
          pricesIncludeTax: true,
        })
      )
    ).toEqual({
      subtotal: '90.0900',
      taxAmount: '9.9100',
      total: '100.0000',
      lines: [['90.0900', '9.9100', '100.0000']],
    })
  })

  it('multi-line group, USD half-up: the last line takes the remainder', () => {
    // g = 10.05 each; per line 110.55 / 111 = 0.99594… → 1.00;
    // G = 30.15; 331.65 / 111 = 2.98783… → 2.99; last line 2.99 − 2.00 = 0.99.
    const lines = [1, 2, 3].map(() => ({ qty: '1', unitPrice: '10.05', taxRate: '11' }))
    expect(
      view(computeDocumentTotals('USD', lines, { ...HALF_UP_USD, pricesIncludeTax: true }))
    ).toEqual({
      subtotal: '27.1600',
      taxAmount: '2.9900',
      total: '30.1500',
      lines: [
        ['9.0500', '1.0000', '10.0500'],
        ['9.0500', '1.0000', '10.0500'],
        ['9.0600', '0.9900', '10.0500'],
      ],
    })
  })

  it('several groups, IDR rounded down, groups in first-appearance order', () => {
    // 11 % group (lines 1 and 4): g = 1009 → 11099 / 111 = 99.99… → 99;
    //   G = 2018 → 22198 / 111 = 199.98… → 199; line 4 takes 199 − 99 = 100.
    // 0 % line: no tax. 12 % line: 1120 × 12 / 112 = 120 exactly.
    // subtotal 910 + 500 + 1000 + 909 = 3319; tax 199 + 120 = 319; total 3638 = Σ gross.
    const lines = [
      { qty: '1', unitPrice: '1009', taxRate: '11' },
      { qty: '1', unitPrice: '500', taxRate: '0' },
      { qty: '1', unitPrice: '1120', taxRate: '12' },
      { qty: '1', unitPrice: '1009', taxRate: '11' },
    ]
    expect(view(computeDocumentTotals('IDR', lines, ID_INCL))).toEqual({
      subtotal: '3319.0000',
      taxAmount: '319.0000',
      total: '3638.0000',
      lines: [
        ['910.0000', '99.0000', '1009.0000'],
        ['500.0000', '0.0000', '500.0000'],
        ['1000.0000', '120.0000', '1120.0000'],
        ['909.0000', '100.0000', '1009.0000'],
      ],
    })
  })
})

describe('tax-code groups', () => {
  it('keeps equal rates under different codes in separate groups', () => {
    // Separate: 111.65 → 111 twice = 222 (one rate group would give 223).
    const lines = [
      { qty: '1', unitPrice: '1015', taxRate: '11', taxKey: 'code:A' },
      { qty: '1', unitPrice: '1015', taxRate: '11', taxKey: 'code:B' },
    ]
    expect(view(computeDocumentTotals('IDR', lines, ID))).toEqual({
      subtotal: '2030.0000',
      taxAmount: '222.0000',
      total: '2252.0000',
      lines: [
        ['1015.0000', '111.0000', '1126.0000'],
        ['1015.0000', '111.0000', '1126.0000'],
      ],
    })
  })

  it('a code line and a plain line at the same rate are separate groups too', () => {
    const lines = [
      { qty: '1', unitPrice: '1015', taxRate: '11', taxKey: 'code:A' },
      { qty: '1', unitPrice: '1015', taxRate: '11' },
    ]
    expect(money(computeDocumentTotals('IDR', lines, ID).taxAmount)).toBe('222.0000')
  })

  it('lines sharing a code share one group', () => {
    const lines = [
      { qty: '1', unitPrice: '1015', taxRate: '11', taxKey: 'code:A' },
      { qty: '1', unitPrice: '1015', taxRate: '11', taxKey: 'code:A' },
    ]
    expect(view(computeDocumentTotals('IDR', lines, ID)).taxAmount).toBe('223.0000')
  })
})

describe('currency decimals from currencies.json', () => {
  it('JPY: 0 dp', () => {
    const jpy = [{ qty: '1', unitPrice: '1015', taxRate: '11' }]
    // 111.65 → half-up 112; with rounding down in a JPY-base company → 111.
    expect(money(computeDocumentTotals('JPY', jpy, HALF_UP_USD).taxAmount)).toBe('112.0000')
    expect(money(computeDocumentTotals('JPY', jpy, { ...ID, baseCurrency: 'JPY' }).taxAmount)).toBe(
      '111.0000'
    )
  })

  it('KWD: 3 dp', () => {
    const kwd = [{ qty: '1', unitPrice: '10.005', taxRate: '11' }]
    // 10.005 × 11% = 1.10055 → half-up 1.101; down (KWD base) 1.100.
    expect(view(computeDocumentTotals('KWD', kwd, HALF_UP_USD))).toEqual({
      subtotal: '10.0050',
      taxAmount: '1.1010',
      total: '11.1060',
      lines: [['10.0050', '1.1010', '11.1060']],
    })
    expect(money(computeDocumentTotals('KWD', kwd, { ...ID, baseCurrency: 'KWD' }).taxAmount)).toBe(
      '1.1000'
    )
  })
})
