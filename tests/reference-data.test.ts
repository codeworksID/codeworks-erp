/**
 * Reference data (plan global-ready, design D1 + D4): the JSON files in
 * `src/shared/data/` that both backends read.
 *
 * Covered:
 *   - countries.json: 249 ISO 3166-1 entries, sorted by code, unique,
 *     exact keys, every currency present in currencies.json, spot checks;
 *   - currencies.json: sorted, unique, exact keys, decimals in {0, 2, 3},
 *     IDR 0 'Rp', USD 2 '$', GBP as the design example, JPY 0, KWD 3, EUR 2;
 *   - tax-presets.json: exactly the 16 presets of D4, in order, every
 *     field of every code, and the key order (`taxes:presets` returns the
 *     file verbatim, so key order is part of the answer).
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

interface Country {
  code: string
  name: string
  currency: string
  locale: string
}
interface Currency {
  code: string
  name: string
  symbol: string
  decimals: number
}
interface TaxCode {
  code: string
  name: string
  rate: string
  kind: 'sales' | 'purchase' | 'both'
  isWithholding: boolean
  outputAccountCode: string | null
  inputAccountCode: string | null
}
interface Preset {
  country: string
  name: string
  taxLabel: string
  taxIdLabel: string
  ratesAsOf: string
  rounding: 'half_up' | 'down'
  defaultSales: string | null
  defaultPurchase: string | null
  codes: TaxCode[]
}

const read = <T>(file: string): T =>
  JSON.parse(readFileSync(resolve('src', 'shared', 'data', file), 'utf8')) as T

const sortedUnique = (codes: string[]) => [...new Set(codes)].sort()

describe('countries.json', () => {
  const countries = read<Country[]>('countries.json')
  const currencyCodes = new Set(read<Currency[]>('currencies.json').map((c) => c.code))

  it('has 249 entries, sorted by code, unique, with exactly the four keys', () => {
    expect(countries).toHaveLength(249)
    const codes = countries.map((c) => c.code)
    expect(codes).toEqual(sortedUnique(codes))
    for (const c of countries) {
      expect(Object.keys(c), c.code).toEqual(['code', 'name', 'currency', 'locale'])
      expect(c.code, c.code).toMatch(/^[A-Z]{2}$/)
      expect(c.name.trim().length, c.code).toBeGreaterThan(0)
      expect(c.currency, c.code).toMatch(/^[A-Z]{3}$/)
      expect(c.locale, c.code).toMatch(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/)
    }
  })

  it('names a currency that exists in currencies.json for every country', () => {
    expect(countries.filter((c) => !currencyCodes.has(c.currency)).map((c) => c.code)).toEqual([])
  })

  it('spot checks', () => {
    const by = new Map(countries.map((c) => [c.code, c]))
    expect(by.get('GB')).toEqual({
      code: 'GB',
      name: 'United Kingdom',
      currency: 'GBP',
      locale: 'en-GB',
    })
    expect(by.get('ID')).toEqual({
      code: 'ID',
      name: 'Indonesia',
      currency: 'IDR',
      locale: 'id-ID',
    })
    expect(by.get('US')).toEqual({
      code: 'US',
      name: 'United States',
      currency: 'USD',
      locale: 'en-US',
    })
    expect(by.get('JP')).toMatchObject({ code: 'JP', currency: 'JPY', locale: 'ja-JP' })
    expect(by.get('IN')).toMatchObject({ code: 'IN', name: 'India', currency: 'INR' })
  })
})

describe('currencies.json', () => {
  const currencies = read<Currency[]>('currencies.json')
  const by = new Map(currencies.map((c) => [c.code, c]))

  it('is sorted by code, unique, with exactly the four keys and decimals 0, 2 or 3', () => {
    expect(currencies.length).toBeGreaterThan(150)
    const codes = currencies.map((c) => c.code)
    expect(codes).toEqual(sortedUnique(codes))
    for (const c of currencies) {
      expect(Object.keys(c), c.code).toEqual(['code', 'name', 'symbol', 'decimals'])
      expect(c.code, c.code).toMatch(/^[A-Z]{3}$/)
      expect(c.name.trim().length, c.code).toBeGreaterThan(0)
      expect(c.symbol.trim().length, c.code).toBeGreaterThan(0)
      expect([0, 2, 3], c.code).toContain(c.decimals)
    }
  })

  it('pins IDR, USD, GBP, JPY, KWD and EUR', () => {
    expect(by.get('IDR')).toMatchObject({ code: 'IDR', symbol: 'Rp', decimals: 0 })
    expect(by.get('USD')).toMatchObject({ code: 'USD', symbol: '$', decimals: 2 })
    expect(by.get('GBP')).toEqual({ code: 'GBP', name: 'Pound Sterling', symbol: '£', decimals: 2 })
    expect(by.get('JPY')).toMatchObject({ code: 'JPY', decimals: 0 })
    expect(by.get('KWD')).toMatchObject({ code: 'KWD', decimals: 3 })
    expect(by.get('EUR')).toMatchObject({ code: 'EUR', decimals: 2 })
  })
})

/** A normal (non-withholding) code: kind both, 2200 / 1400. */
const c = (code: string, name: string, rate: string): TaxCode => ({
  code,
  name,
  rate,
  kind: 'both',
  isWithholding: false,
  outputAccountCode: '2200',
  inputAccountCode: '1400',
})

/** A preset with ratesAsOf 2026-01-01; `dflt` is both default sales and default purchase. */
const p = (
  country: string,
  name: string,
  taxLabel: string,
  taxIdLabel: string,
  rounding: 'half_up' | 'down',
  dflt: string | null,
  codes: TaxCode[]
): Preset => ({
  country,
  name,
  taxLabel,
  taxIdLabel,
  ratesAsOf: '2026-01-01',
  rounding,
  defaultSales: dflt,
  defaultPurchase: dflt,
  codes,
})

// D4 table; names follow "<taxLabel> <rate>%" with the listed exceptions.
const EXPECTED_PRESETS: Preset[] = [
  p('ID', 'Indonesia', 'PPN', 'NPWP', 'down', 'PPN11', [
    c('PPN11', 'PPN 11%', '11'),
    c('PPN12', 'PPN 12%', '12'),
    c('PPN0', 'PPN 0%', '0'),
    {
      code: 'PPH23',
      name: 'PPh 23 2%',
      rate: '2',
      kind: 'sales',
      isWithholding: true,
      outputAccountCode: null,
      inputAccountCode: '1420',
    },
    {
      code: 'PPH42',
      name: 'PPh 4(2)',
      rate: '0',
      kind: 'sales',
      isWithholding: true,
      outputAccountCode: null,
      inputAccountCode: '5810',
    },
  ]),
  p('SG', 'Singapore', 'GST', 'GST Reg. No.', 'half_up', 'GST9', [
    c('GST9', 'GST 9%', '9'),
    c('GST0', 'GST 0%', '0'),
  ]),
  p('MY', 'Malaysia', 'SST', 'SST No.', 'half_up', 'SST10', [
    c('SST10', 'SST 10%', '10'),
    c('SST5', 'SST 5%', '5'),
    c('SVC8', 'Service tax 8%', '8'),
    c('SVC6', 'Service tax 6%', '6'),
    c('SST0', 'SST 0%', '0'),
  ]),
  p('PH', 'Philippines', 'VAT', 'TIN', 'half_up', 'VAT12', [
    c('VAT12', 'VAT 12%', '12'),
    c('VAT0', 'VAT 0%', '0'),
  ]),
  p('TH', 'Thailand', 'VAT', 'Tax ID', 'half_up', 'VAT7', [
    c('VAT7', 'VAT 7%', '7'),
    c('VAT0', 'VAT 0%', '0'),
  ]),
  p('VN', 'Vietnam', 'VAT', 'Tax code', 'half_up', 'VAT10', [
    c('VAT10', 'VAT 10%', '10'),
    c('VAT5', 'VAT 5%', '5'),
    c('VAT0', 'VAT 0%', '0'),
  ]),
  p('AU', 'Australia', 'GST', 'ABN', 'half_up', 'GST10', [
    c('GST10', 'GST 10%', '10'),
    c('GSTFREE', 'GST-free', '0'),
  ]),
  p('NZ', 'New Zealand', 'GST', 'GST No.', 'half_up', 'GST15', [
    c('GST15', 'GST 15%', '15'),
    c('GST0', 'GST 0%', '0'),
  ]),
  p('IN', 'India', 'GST', 'GSTIN', 'half_up', 'GST18', [
    c('GST5', 'GST 5%', '5'),
    c('GST18', 'GST 18%', '18'),
    c('GST40', 'GST 40%', '40'),
    c('GST0', 'GST 0%', '0'),
  ]),
  p('GB', 'United Kingdom', 'VAT', 'VAT No.', 'half_up', 'VAT20', [
    c('VAT20', 'VAT 20%', '20'),
    c('VAT5', 'VAT 5%', '5'),
    c('VAT0', 'VAT 0%', '0'),
  ]),
  p('IE', 'Ireland', 'VAT', 'VAT No.', 'half_up', 'VAT23', [
    c('VAT23', 'VAT 23%', '23'),
    c('VAT135', 'VAT 13.5%', '13.5'),
    c('VAT9', 'VAT 9%', '9'),
    c('VAT0', 'VAT 0%', '0'),
  ]),
  p('DE', 'Germany', 'USt', 'USt-IdNr.', 'half_up', 'UST19', [
    c('UST19', 'USt 19%', '19'),
    c('UST7', 'USt 7%', '7'),
    c('UST0', 'USt 0%', '0'),
  ]),
  p('FR', 'France', 'TVA', 'N° TVA', 'half_up', 'TVA20', [
    c('TVA20', 'TVA 20%', '20'),
    c('TVA10', 'TVA 10%', '10'),
    c('TVA55', 'TVA 5.5%', '5.5'),
    c('TVA21', 'TVA 2.1%', '2.1'),
    c('TVA0', 'TVA 0%', '0'),
  ]),
  p('NL', 'Netherlands', 'BTW', 'BTW-id', 'half_up', 'BTW21', [
    c('BTW21', 'BTW 21%', '21'),
    c('BTW9', 'BTW 9%', '9'),
    c('BTW0', 'BTW 0%', '0'),
  ]),
  p('US', 'United States', 'Sales tax', 'EIN', 'half_up', null, [c('NOTAX', 'No tax', '0')]),
  // Canada names each code by its own tax: GST5 is "GST 5%", the HST codes "HST <rate>%".
  p('CA', 'Canada', 'GST/HST', 'BN', 'half_up', 'GST5', [
    c('GST5', 'GST 5%', '5'),
    c('HST13', 'HST 13%', '13'),
    c('HST14', 'HST 14%', '14'),
    c('HST15', 'HST 15%', '15'),
    c('ZERO', 'Zero-rated', '0'),
  ]),
]

describe('tax-presets.json', () => {
  const presets = read<Preset[]>('tax-presets.json')

  it('holds exactly the 16 presets of the design, in order', () => {
    expect(presets.map((x) => x.country)).toEqual([
      'ID',
      'SG',
      'MY',
      'PH',
      'TH',
      'VN',
      'AU',
      'NZ',
      'IN',
      'GB',
      'IE',
      'DE',
      'FR',
      'NL',
      'US',
      'CA',
    ])
    expect(presets).toEqual(EXPECTED_PRESETS)
  })

  it('keeps the key order of the design (the file is answered verbatim)', () => {
    for (const preset of presets) {
      expect(Object.keys(preset), preset.country).toEqual([
        'country',
        'name',
        'taxLabel',
        'taxIdLabel',
        'ratesAsOf',
        'rounding',
        'defaultSales',
        'defaultPurchase',
        'codes',
      ])
      for (const code of preset.codes) {
        expect(Object.keys(code), `${preset.country} ${code.code}`).toEqual([
          'code',
          'name',
          'rate',
          'kind',
          'isWithholding',
          'outputAccountCode',
          'inputAccountCode',
        ])
      }
    }
  })

  it('every preset country exists in countries.json and every default names one of its codes', () => {
    const countryCodes = new Set(read<Country[]>('countries.json').map((x) => x.code))
    for (const preset of presets) {
      expect(countryCodes.has(preset.country), preset.country).toBe(true)
      const codes = preset.codes.map((x) => x.code)
      expect(new Set(codes).size, preset.country).toBe(codes.length)
      for (const d of [preset.defaultSales, preset.defaultPurchase]) {
        if (d !== null) expect(codes, preset.country).toContain(d)
      }
    }
  })
})
