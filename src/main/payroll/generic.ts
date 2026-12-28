/**
 * Generic payroll engine (plan global-ready, design D7). Pure: no database,
 * no clock. The Rust port is `crates/erp-core/src/payroll/generic.rs`.
 *
 * Money stays a decimal string end to end. Every figure in the result is
 * rounded half up to the base currency's decimals and printed with exactly
 * that many decimals; brackets are applied without intermediate rounding and
 * only the final tax is rounded.
 */
import Decimal from 'decimal.js'

export interface PayrollSchemeItem {
  /** `/^[A-Z0-9_]{1,20}$/`. */
  code: string
  name: string
  kind: 'earning' | 'deduction' | 'employer'
  calc: 'percent' | 'fixed'
  /** Percent items; null for fixed ones. */
  rate: string | null
  /** Fixed items; null for percent ones. */
  amount: string | null
  /** Percent items; every earning item uses 'wage'. */
  base: 'wage' | 'gross'
  /** Caps the base of percent items. */
  cap: string | null
  /** Deductions only: taken off taxable pay before the income tax. */
  preTax: boolean
}

export interface PayrollScheme {
  items: PayrollSchemeItem[]
  incomeTax: { annualize: boolean; brackets: Array<{ upTo: string | null; rate: string }> }
  workDaysPerMonth: string
  overtimeDivisor: string
  overtimeMultiplier: string
  restdayMultiplier: string
}

export interface GenericPayrollInput {
  /** Salary after pro-rata (shared helper). */
  salary: string
  /** Fixed allowances after pro-rata (shared helper). */
  allowance: string
  dailyAllowance: string
  unpaidDeduction: string
  /** Overtime typed in by hand (money, not hours). */
  overtime: string
  bonus: string
  otherDeduction: string
  loanDeduction: string
  overtimeEligible: boolean
  otWorkdayHours: string
  otRestdayHours: string
}

export interface GenericPayrollResult {
  earnings: string
  overtimePay: string
  dailyAllowance: string
  unpaidDeduction: string
  /** Earnings less the pre-tax deductions. */
  taxableGross: string
  /** Income tax, floored at 0. */
  pph21: string
  netPay: string
  employerBpjs: string
  employeeDeductions: string
  items: Array<{
    code: string
    name: string
    kind: 'earning' | 'deduction' | 'employer'
    amount: string
  }>
}

/** The scheme stored under `payroll.scheme` when nothing was saved yet. */
export const DEFAULT_PAYROLL_SCHEME: PayrollScheme = {
  items: [],
  incomeTax: { annualize: true, brackets: [] },
  workDaysPerMonth: '21',
  overtimeDivisor: '173',
  overtimeMultiplier: '1.5',
  restdayMultiplier: '2',
}

/** Item key order the scheme is stored and answered in. */
const ITEM_KEYS = [
  'code',
  'name',
  'kind',
  'calc',
  'rate',
  'amount',
  'base',
  'cap',
  'preTax',
] as const

/** A deep copy of the default scheme (safe to mutate). */
export function defaultPayrollScheme(): PayrollScheme {
  return {
    items: [],
    incomeTax: { annualize: true, brackets: [] },
    workDaysPerMonth: '21',
    overtimeDivisor: '173',
    overtimeMultiplier: '1.5',
    restdayMultiplier: '2',
  }
}

/** Rebuild a value in canonical key order (unknown keys dropped). */
export function normalizeScheme(scheme: PayrollScheme): PayrollScheme {
  return {
    items: scheme.items.map((item) => {
      const out = {} as Record<(typeof ITEM_KEYS)[number], unknown>
      for (const key of ITEM_KEYS) out[key] = item[key]
      return out as unknown as PayrollSchemeItem
    }),
    incomeTax: {
      annualize: scheme.incomeTax.annualize,
      brackets: scheme.incomeTax.brackets.map((b) => ({ upTo: b.upTo, rate: b.rate })),
    },
    workDaysPerMonth: scheme.workDaysPerMonth,
    overtimeDivisor: scheme.overtimeDivisor,
    overtimeMultiplier: scheme.overtimeMultiplier,
    restdayMultiplier: scheme.restdayMultiplier,
  }
}

/**
 * The first rule the scheme breaks, or null. Checked in this order: per
 * item in list order (duplicate, earning base, missing rate, missing
 * amount), then per bracket (only the last may be open, then ascending),
 * then that the last bracket is open.
 */
export function schemeProblem(scheme: PayrollScheme): string | null {
  const seen = new Set<string>()
  for (const item of scheme.items) {
    if (seen.has(item.code)) return `duplicate item code: ${item.code}`
    seen.add(item.code)
    if (item.kind === 'earning' && item.base !== 'wage')
      return `earning items must use base wage: ${item.code}`
    if (item.calc === 'percent' && item.rate === null)
      return `rate is required for percent items: ${item.code}`
    if (item.calc === 'fixed' && item.amount === null)
      return `amount is required for fixed items: ${item.code}`
  }
  const brackets = scheme.incomeTax.brackets
  let previous: Decimal | null = null
  for (let i = 0; i < brackets.length; i++) {
    const bracket = brackets[i]
    if (!bracket) break
    if (bracket.upTo === null) {
      if (i !== brackets.length - 1) return 'only the last bracket may be open'
      break
    }
    const upTo = new Decimal(bracket.upTo)
    if (previous !== null && !upTo.gt(previous)) return 'brackets must ascend'
    previous = upTo
  }
  const last = brackets[brackets.length - 1]
  if (last && last.upTo !== null) return 'the last bracket must be open'
  return null
}

/** Compute one generic payroll line (design D7) in base-currency decimals. */
export function computeGenericPayrollLine(
  input: GenericPayrollInput,
  scheme: PayrollScheme,
  decimals: number
): GenericPayrollResult {
  const d = (v: string | null | undefined) => new Decimal(v || '0')
  const fixed = (v: Decimal) => v.toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP).toFixed(decimals)

  const salary = d(input.salary)
  const allowance = d(input.allowance)
  const wage = salary.plus(allowance)
  const daily = d(input.dailyAllowance)
  const unpaid = d(input.unpaidDeduction)

  let otPay = new Decimal(0)
  if (input.overtimeEligible) {
    const divisor = d(scheme.overtimeDivisor)
    const hours = d(input.otWorkdayHours)
      .mul(d(scheme.overtimeMultiplier))
      .plus(d(input.otRestdayHours).mul(d(scheme.restdayMultiplier)))
    otPay = wage
      .div(divisor.gt(0) ? divisor : new Decimal(173))
      .mul(hours)
      .toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP)
  }

  const baseOf = (item: PayrollSchemeItem, gross: Decimal): Decimal => {
    const raw = item.base === 'gross' ? gross : wage
    return item.cap === null ? raw : Decimal.min(raw, d(item.cap))
  }

  const amountOf = (item: PayrollSchemeItem, gross: Decimal): Decimal => {
    if (item.calc === 'percent') {
      return baseOf(item, gross)
        .mul(d(item.rate))
        .div(100)
        .toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP)
    }
    return d(item.amount).toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP)
  }

  let earningItems = new Decimal(0)
  for (const item of scheme.items) {
    if (item.kind === 'earning') earningItems = earningItems.plus(amountOf(item, wage))
  }

  const earnings = salary
    .plus(allowance)
    .plus(daily)
    .plus(d(input.overtime))
    .plus(otPay)
    .plus(d(input.bonus))
    .plus(earningItems)
    .minus(unpaid)

  let deductionItems = new Decimal(0)
  let preTaxDeductions = new Decimal(0)
  let employerItems = new Decimal(0)
  const items: GenericPayrollResult['items'] = []
  for (const item of scheme.items) {
    const amount = amountOf(item, earnings)
    items.push({ code: item.code, name: item.name, kind: item.kind, amount: fixed(amount) })
    if (item.kind === 'deduction') {
      deductionItems = deductionItems.plus(amount)
      if (item.preTax) preTaxDeductions = preTaxDeductions.plus(amount)
    } else if (item.kind === 'employer') {
      employerItems = employerItems.plus(amount)
    }
  }

  const taxable = earnings.minus(preTaxDeductions)
  const assessed = scheme.incomeTax.annualize ? taxable.mul(12) : taxable
  let progressive = new Decimal(0)
  let lower = new Decimal(0)
  for (const bracket of scheme.incomeTax.brackets) {
    const upper = bracket.upTo === null ? assessed : new Decimal(bracket.upTo)
    if (assessed.lte(lower)) break
    progressive = progressive.plus(
      Decimal.min(assessed, upper).minus(lower).mul(bracket.rate).div(100)
    )
    lower = upper
  }
  const tax = Decimal.max(
    (scheme.incomeTax.annualize ? progressive.div(12) : progressive).toDecimalPlaces(
      decimals,
      Decimal.ROUND_HALF_UP
    ),
    0
  )

  const net = earnings
    .minus(deductionItems)
    .minus(tax)
    .minus(d(input.otherDeduction))
    .minus(d(input.loanDeduction))

  return {
    earnings: fixed(earnings),
    overtimePay: fixed(otPay),
    dailyAllowance: fixed(daily),
    unpaidDeduction: fixed(unpaid),
    taxableGross: fixed(taxable),
    pph21: fixed(tax),
    netPay: fixed(net),
    employerBpjs: fixed(employerItems),
    employeeDeductions: fixed(deductionItems),
    items,
  }
}
