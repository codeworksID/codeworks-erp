/**
 * Payroll arithmetic: TER brackets, Pasal 17, the December true-up and
 * BPJS caps (src/main/payroll/tax.ts).
 */
import Decimal from 'decimal.js'
import { describe, expect, it } from 'vitest'
import {
  computePayrollLine,
  type PayrollLineInput,
  pasal17,
  ptkpAmount,
  TER_TABLES,
  terCategory,
  terRate,
} from '../src/main/payroll/tax'

const base: PayrollLineInput = {
  ptkp: 'TK/0',
  salary: '10000000',
  allowance: '0',
  overtime: '0',
  bonus: '0',
  otherDeduction: '0',
  bpjsKesehatan: false,
  bpjsKetenagakerjaan: false,
  finalPeriod: false,
  monthsWorked: 1,
  ytd: { gross: '0', pph21: '0', deductible: '0' },
}

describe('TER tables', () => {
  it('have the published number of brackets and rising bounds', () => {
    expect(TER_TABLES.A).toHaveLength(44)
    expect(TER_TABLES.B).toHaveLength(40)
    expect(TER_TABLES.C).toHaveLength(41)
    for (const table of Object.values(TER_TABLES)) {
      for (let i = 1; i < table.length; i++) {
        expect((table[i] as [number, number])[0]).toBeGreaterThan(
          (table[i - 1] as [number, number])[0]
        )
      }
    }
  })

  it('upper bounds are inclusive; categories follow PTKP', () => {
    expect(terRate('A', new Decimal(5_400_000))).toBe(0)
    expect(terRate('A', new Decimal(5_400_001))).toBe(0.25)
    expect(terRate('A', new Decimal(30_160_000))).toBe(13)
    expect(terRate('B', new Decimal(6_200_001))).toBe(0.25)
    expect(terRate('B', new Decimal(1_405_000_001))).toBe(34)
    expect(terRate('C', new Decimal(6_600_000))).toBe(0)
    expect(terRate('C', new Decimal(1_419_000_001))).toBe(34)
    expect(['TK/0', 'TK/1', 'K/0'].map((s) => terCategory(s as 'TK/0'))).toEqual(['A', 'A', 'A'])
    expect(['TK/2', 'TK/3', 'K/1', 'K/2'].map((s) => terCategory(s as 'TK/2'))).toEqual([
      'B',
      'B',
      'B',
      'B',
    ])
    expect(terCategory('K/3')).toBe('C')
  })
})

describe('PTKP and Pasal 17', () => {
  it('PTKP amounts', () => {
    expect(ptkpAmount('TK/0').toNumber()).toBe(54_000_000)
    expect(ptkpAmount('K/0').toNumber()).toBe(58_500_000)
    expect(ptkpAmount('K/3').toNumber()).toBe(72_000_000)
  })

  it('progressive layers', () => {
    expect(pasal17(new Decimal(60_000_000)).toNumber()).toBe(3_000_000)
    expect(pasal17(new Decimal(100_000_000)).toNumber()).toBe(9_000_000)
    // 3m + 28.5m + 62.5m + 30% of 500m = 244m.
    expect(pasal17(new Decimal(1_000_000_000)).toNumber()).toBe(244_000_000)
  })
})

describe('computePayrollLine', () => {
  it('Jan–Nov uses TER on the monthly gross', () => {
    const r = computePayrollLine(base)
    expect(r).toMatchObject({ terCategory: 'A', terRate: 2, pph21: '200000', netPay: '9800000' })
  })

  it('December trues the year up with Pasal 17', () => {
    // 11 × 200,000 withheld; annual 120m − 6m biaya jabatan − 54m PTKP = 60m → 3m.
    const dec = computePayrollLine({
      ...base,
      finalPeriod: true,
      monthsWorked: 12,
      ytd: { gross: '110000000', pph21: '2200000', deductible: '0' },
    })
    expect(dec).toMatchObject({ terRate: null, pph21: '800000', netPay: '9200000' })
  })

  it('BPJS: caps, employer benefits in the PPh 21 gross, employee shares deducted', () => {
    const r = computePayrollLine({
      ...base,
      salary: '15000000',
      allowance: '1000000',
      bpjsKesehatan: true,
      bpjsKetenagakerjaan: true,
    })
    // Kesehatan on the 12m cap; JP on the 10,547,400 cap; JHT, JKK, JKM on 16m.
    expect(r).toMatchObject({
      kesEmployer: '480000',
      kesEmployee: '120000',
      jhtEmployee: '320000',
      jhtEmployer: '592000',
      jpEmployee: '105474',
      jpEmployer: '210948',
      jkk: '38400',
      jkm: '48000',
    })
    // Bruto = 16m + 38,400 + 48,000 + 480,000 = 16,566,400 → TER A 7%.
    expect(r.taxableGross).toBe('16566400')
    expect(r.terRate).toBe(7)
    expect(r.pph21).toBe('1159648')
    expect(r.netPay).toBe(String(16_000_000 - 120_000 - 320_000 - 105_474 - 1_159_648))
  })
})
