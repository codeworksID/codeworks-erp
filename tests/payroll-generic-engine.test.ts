/**
 * The generic payroll engine (design D7): `computeGenericPayrollLine` in
 * src/main/payroll/generic.ts. Pure: no database, no clock.
 *
 * Contract (part of the plan; the Rust `payroll/generic.rs` mirrors it):
 *
 *   export interface PayrollSchemeItem {
 *     code: string                              // /^[A-Z0-9_]{1,20}$/
 *     name: string
 *     kind: 'earning' | 'deduction' | 'employer'
 *     calc: 'percent' | 'fixed'
 *     rate: string | null                       // percent items
 *     amount: string | null                     // fixed items
 *     base: 'wage' | 'gross'                    // percent items; earnings always 'wage'
 *     cap: string | null                        // caps the base of percent items
 *     preTax: boolean                           // deductions only
 *   }
 *   export interface PayrollScheme {
 *     items: PayrollSchemeItem[]
 *     incomeTax: { annualize: boolean; brackets: Array<{ upTo: string | null; rate: string }> }
 *     workDaysPerMonth: string
 *     overtimeDivisor: string
 *     overtimeMultiplier: string
 *     restdayMultiplier: string
 *   }
 *   export interface GenericPayrollInput {
 *     salary: string            // after pro-rata (shared helper)
 *     allowance: string         // fixed allowances after pro-rata
 *     dailyAllowance: string    // shared helper
 *     unpaidDeduction: string   // shared helper
 *     overtime: string          // typed in by hand
 *     bonus: string
 *     otherDeduction: string
 *     loanDeduction: string
 *     overtimeEligible: boolean
 *     otWorkdayHours: string
 *     otRestdayHours: string
 *   }
 *   export interface GenericPayrollResult {
 *     earnings: string
 *     overtimePay: string
 *     dailyAllowance: string
 *     unpaidDeduction: string
 *     taxableGross: string      // earnings - pre-tax deductions
 *     pph21: string             // income tax, floored at 0
 *     netPay: string
 *     employerBpjs: string      // sum of employer items
 *     employeeDeductions: string // sum of deduction items
 *     items: Array<{ code: string; name: string; kind: PayrollSchemeItem['kind']; amount: string }>
 *   }
 *   export function computeGenericPayrollLine(
 *     input: GenericPayrollInput,
 *     scheme: PayrollScheme,
 *     decimals: number          // base-currency decimals (currencies.json)
 *   ): GenericPayrollResult
 *
 * Every money string in the result is rounded half-up to `decimals` and
 * printed with exactly that many decimals (toFixed). `items` lists every
 * scheme item in scheme order. Brackets are applied without intermediate
 * rounding; only the final tax (after the / 12) is rounded.
 */
import { describe, expect, it } from 'vitest'
import {
  computeGenericPayrollLine,
  type GenericPayrollInput,
  type PayrollScheme,
  type PayrollSchemeItem,
} from '../src/main/payroll/generic'

const RESULT_KEYS = [
  'earnings',
  'overtimePay',
  'dailyAllowance',
  'unpaidDeduction',
  'taxableGross',
  'pph21',
  'netPay',
  'employerBpjs',
  'employeeDeductions',
  'items',
]

function input(over: Partial<GenericPayrollInput> = {}): GenericPayrollInput {
  return {
    salary: '0',
    allowance: '0',
    dailyAllowance: '0',
    unpaidDeduction: '0',
    overtime: '0',
    bonus: '0',
    otherDeduction: '0',
    loanDeduction: '0',
    overtimeEligible: true,
    otWorkdayHours: '0',
    otRestdayHours: '0',
    ...over,
  }
}

function scheme(over: Partial<PayrollScheme> = {}): PayrollScheme {
  return {
    items: [],
    incomeTax: { annualize: true, brackets: [] },
    workDaysPerMonth: '21',
    overtimeDivisor: '173',
    overtimeMultiplier: '1.5',
    restdayMultiplier: '2',
    ...over,
  }
}

function pct(
  code: string,
  kind: PayrollSchemeItem['kind'],
  rate: string,
  over: Partial<PayrollSchemeItem> = {}
): PayrollSchemeItem {
  return {
    code,
    name: code,
    kind,
    calc: 'percent',
    rate,
    amount: null,
    base: 'wage',
    cap: null,
    preTax: false,
    ...over,
  }
}

function fixed(
  code: string,
  kind: PayrollSchemeItem['kind'],
  amount: string,
  over: Partial<PayrollSchemeItem> = {}
): PayrollSchemeItem {
  return {
    code,
    name: code,
    kind,
    calc: 'fixed',
    rate: null,
    amount,
    base: 'wage',
    cap: null,
    preTax: false,
    ...over,
  }
}

const TIERS = [
  { upTo: '1000', rate: '0' },
  { upTo: '2500', rate: '10' },
  { upTo: null, rate: '25' },
]

describe('computeGenericPayrollLine', () => {
  it('with no items and no brackets pays the wage untaxed, in key order', () => {
    const res = computeGenericPayrollLine(input({ salary: '3000', allowance: '200' }), scheme(), 2)
    expect(res).toEqual({
      earnings: '3200.00',
      overtimePay: '0.00',
      dailyAllowance: '0.00',
      unpaidDeduction: '0.00',
      taxableGross: '3200.00',
      pph21: '0.00',
      netPay: '3200.00',
      employerBpjs: '0.00',
      employeeDeductions: '0.00',
      items: [],
    })
    expect(Object.keys(res)).toEqual(RESULT_KEYS)
  })

  it('applies brackets to the monthly figure when annualize is off', () => {
    // 1000 x 0% + 1500 x 10% + 500 x 25% = 0 + 150 + 125 = 275.
    const res = computeGenericPayrollLine(
      input({ salary: '3000' }),
      scheme({ incomeTax: { annualize: false, brackets: TIERS } }),
      2
    )
    expect([res.taxableGross, res.pph21, res.netPay]).toEqual(['3000.00', '275.00', '2725.00'])
  })

  it('annualizes: x12, brackets, /12, then rounds once (half-up)', () => {
    // 6000 x 12 = 72000; 1000 x 0 + 1500 x 10% + 69500 x 25% = 150 + 17375 = 17525;
    // 17525 / 12 = 1460.41666.. -> 1460.42.
    const res = computeGenericPayrollLine(
      input({ salary: '6000' }),
      scheme({ incomeTax: { annualize: true, brackets: TIERS } }),
      2
    )
    expect([res.pph21, res.netPay]).toEqual(['1460.42', '4539.58'])
    // A taxable figure inside the first, untaxed bracket: no tax.
    const low = computeGenericPayrollLine(
      input({ salary: '80' }),
      scheme({ incomeTax: { annualize: true, brackets: TIERS } }),
      2
    )
    expect(low.pph21).toBe('0.00')
  })

  it('caps the base of percent items; wage vs gross base; employer items do not touch net', () => {
    // wage 5000, bonus 1000 -> gross 6000.
    // A: 10% of min(wage 5000, cap 4000) = 400; B: 10% of gross 6000 = 600;
    // C: 2% of min(gross 6000, cap 5500) = 110; ER: 3% of wage 5000 = 150.
    const res = computeGenericPayrollLine(
      input({ salary: '5000', bonus: '1000' }),
      scheme({
        items: [
          pct('A', 'deduction', '10', { cap: '4000' }),
          pct('B', 'deduction', '10', { base: 'gross' }),
          pct('C', 'deduction', '2', { base: 'gross', cap: '5500' }),
          pct('ER', 'employer', '3'),
        ],
      }),
      2
    )
    expect(res).toEqual({
      earnings: '6000.00',
      overtimePay: '0.00',
      dailyAllowance: '0.00',
      unpaidDeduction: '0.00',
      taxableGross: '6000.00',
      pph21: '0.00',
      netPay: '4890.00',
      employerBpjs: '150.00',
      employeeDeductions: '1110.00',
      items: [
        { code: 'A', name: 'A', kind: 'deduction', amount: '400.00' },
        { code: 'B', name: 'B', kind: 'deduction', amount: '600.00' },
        { code: 'C', name: 'C', kind: 'deduction', amount: '110.00' },
        { code: 'ER', name: 'ER', kind: 'employer', amount: '150.00' },
      ],
    })
  })

  it('pre-tax deductions lower taxable pay; others only net pay', () => {
    // wage 4000; PEN 5% = 200 pre-tax; UNION fixed 50 after tax.
    // taxable 3800 (monthly brackets): 1000 x 0 + 1500 x 10% + 1300 x 25% = 150 + 325 = 475.
    // net = 4000 - 250 - 475 = 3275.
    const res = computeGenericPayrollLine(
      input({ salary: '4000' }),
      scheme({
        items: [pct('PEN', 'deduction', '5', { preTax: true }), fixed('UNION', 'deduction', '50')],
        incomeTax: { annualize: false, brackets: TIERS },
      }),
      2
    )
    expect([res.taxableGross, res.pph21, res.employeeDeductions, res.netPay]).toEqual([
      '3800.00',
      '475.00',
      '250.00',
      '3275.00',
    ])
  })

  it('earning items: fixed amounts and percent of wage join earnings and the gross base', () => {
    // wage 2000; MEAL fixed 99.995 -> 100.00; BONUS 10% of min(2000, cap 1500) = 150.
    // gross = 2000 + 100 + 150 = 2250; NI 10% of gross = 225.
    const res = computeGenericPayrollLine(
      input({ salary: '2000' }),
      scheme({
        items: [
          fixed('MEAL', 'earning', '99.995'),
          pct('BONUS', 'earning', '10', { cap: '1500' }),
          pct('NI', 'deduction', '10', { base: 'gross' }),
        ],
      }),
      2
    )
    expect([res.earnings, res.employeeDeductions, res.netPay]).toEqual([
      '2250.00',
      '225.00',
      '2025.00',
    ])
    expect(res.items.map((i) => i.amount)).toEqual(['100.00', '150.00', '225.00'])
  })

  it('rounds half-up to the currency decimals: 0 for JPY, 2 for GBP', () => {
    // 333333 x 1.25% = 4166.6625 -> 4167 (0 dp) / 4166.66 (2 dp).
    const s = scheme({ items: [pct('SI', 'deduction', '1.25')] })
    const yen = computeGenericPayrollLine(input({ salary: '333333' }), s, 0)
    expect(yen).toMatchObject({
      earnings: '333333',
      employeeDeductions: '4167',
      netPay: '329166',
      pph21: '0',
      items: [{ code: 'SI', name: 'SI', kind: 'deduction', amount: '4167' }],
    })
    const pound = computeGenericPayrollLine(input({ salary: '333333' }), s, 2)
    expect(pound).toMatchObject({
      earnings: '333333.00',
      employeeDeductions: '4166.66',
      netPay: '329166.34',
      items: [{ amount: '4166.66' }],
    })
    // Tax rounding at 0 dp: 1001 x 12 = 12012; 11012 x 10% = 1101.2 / 12 = 91.766.. -> 92.
    const taxed = computeGenericPayrollLine(
      input({ salary: '1001' }),
      scheme({
        incomeTax: {
          annualize: true,
          brackets: [
            { upTo: '1000', rate: '0' },
            { upTo: null, rate: '10' },
          ],
        },
      }),
      0
    )
    expect(taxed.pph21).toBe('92')
  })

  it('overtime from hours for eligible employees only, on the wage', () => {
    // wage 3460 / 173 = 20 an hour; 10 h x 1.5 + 4 h x 2 = 23 -> 460.
    const s = scheme()
    const v = { salary: '3000', allowance: '460', otWorkdayHours: '10', otRestdayHours: '4' }
    const paid = computeGenericPayrollLine(input(v), s, 2)
    expect([paid.overtimePay, paid.earnings]).toEqual(['460.00', '3920.00'])
    const not = computeGenericPayrollLine(input({ ...v, overtimeEligible: false }), s, 2)
    expect([not.overtimePay, not.earnings]).toEqual(['0.00', '3460.00'])
    // Other multipliers from the scheme: 10 x 2 + 4 x 3 = 32 -> 640.
    const custom = computeGenericPayrollLine(
      input(v),
      scheme({ overtimeMultiplier: '2', restdayMultiplier: '3' }),
      2
    )
    expect(custom.overtimePay).toBe('640.00')
  })

  it('earnings add daily allowance, manual overtime and bonus and subtract unpaid days; net subtracts other and loan', () => {
    // 3000 + 100 + 210 + 50 + 300 - 142.86 = 3517.14; net = 3517.14 - 20 - 30 = 3467.14.
    const res = computeGenericPayrollLine(
      input({
        salary: '3000',
        allowance: '100',
        dailyAllowance: '210',
        overtime: '50',
        bonus: '300',
        unpaidDeduction: '142.86',
        otherDeduction: '20',
        loanDeduction: '30',
      }),
      scheme(),
      2
    )
    expect(res).toMatchObject({
      earnings: '3517.14',
      dailyAllowance: '210.00',
      unpaidDeduction: '142.86',
      taxableGross: '3517.14',
      netPay: '3467.14',
    })
  })

  it('floors negative tax at 0 when pre-tax deductions exceed earnings', () => {
    // earnings 100; PEN fixed 300 pre-tax -> taxable -200; tax would be -20 -> 0.
    const res = computeGenericPayrollLine(
      input({ salary: '100' }),
      scheme({
        items: [fixed('PEN', 'deduction', '300', { preTax: true })],
        incomeTax: { annualize: false, brackets: [{ upTo: null, rate: '10' }] },
      }),
      2
    )
    expect([res.taxableGross, res.pph21, res.netPay]).toEqual(['-200.00', '0.00', '-200.00'])
  })

  it('fixed items ignore the cap and the rate', () => {
    const res = computeGenericPayrollLine(
      input({ salary: '1000' }),
      scheme({ items: [fixed('X', 'employer', '75.5', { cap: '10', rate: '50' })] }),
      2
    )
    expect(res.employerBpjs).toBe('75.50')
    expect(res.items).toEqual([{ code: 'X', name: 'X', kind: 'employer', amount: '75.50' }])
  })
})
