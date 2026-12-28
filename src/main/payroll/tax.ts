/**
 * Indonesian payroll arithmetic: BPJS contributions and PPh 21 (pure, no DB).
 *
 * PPh 21 (PP 58/2023, PMK 168/2023, from January 2024):
 *   - January–November (and every month that is not the employee's last
 *     of the year): withholding = monthly gross × TER rate, where the TER
 *     category follows the PTKP status (A: TK/0, TK/1, K/0; B: TK/2,
 *     TK/3, K/1, K/2; C: K/3) and the rate comes from the bracket the
 *     gross falls in (`TER_TABLES`, upper bounds inclusive).
 *   - The last month (December, or the month the employee leaves): the
 *     year is recomputed with Pasal 17 — gross for the year − biaya
 *     jabatan (5%, at most Rp500.000 a month worked) − the employee's own
 *     JHT and JP contributions − PTKP, rounded down to Rp1.000, taxed at
 *     5/15/25/30/35% — and that month withholds the annual tax less what
 *     was withheld already (negative = overpaid, refunded to the employee).
 *   - Monthly gross (bruto) = salary + allowances + overtime + bonus/THR +
 *     the employer's JKK, JKM and BPJS Kesehatan contributions (taxable
 *     benefits); the employer's JHT and JP are not part of it.
 *
 * BPJS defaults (configurable, `PayrollConfig`): Kesehatan 4% employer /
 * 1% employee on salary + fixed allowances capped at Rp12.000.000; JHT
 * 3.7% / 2%; JP 2% / 1% capped at the JP wage cap (set yearly by BPJS
 * Ketenagakerjaan — check it each March); JKK by risk class (0.24% for
 * very low risk); JKM 0.3%.
 *
 * Amounts are whole rupiah (half up) — what payslips and e-Bupot show.
 */
import Decimal from 'decimal.js'

export const PTKP_STATUSES = ['TK/0', 'TK/1', 'TK/2', 'TK/3', 'K/0', 'K/1', 'K/2', 'K/3'] as const
export type PtkpStatus = (typeof PTKP_STATUSES)[number]
export type TerCategory = 'A' | 'B' | 'C'

/** Annual PTKP: Rp54 jt, + Rp4,5 jt if married, + Rp4,5 jt per dependent (max 3). */
export function ptkpAmount(status: PtkpStatus): Decimal {
  const married = status.startsWith('K/')
  const dependents = Number(status.slice(-1))
  return new Decimal(54_000_000).plus(married ? 4_500_000 : 0).plus(dependents * 4_500_000)
}

export function terCategory(status: PtkpStatus): TerCategory {
  if (status === 'TK/0' || status === 'TK/1' || status === 'K/0') return 'A'
  if (status === 'K/3') return 'C'
  return 'B'
}

/** [upper bound (inclusive, rupiah), rate %]; the last bracket has no bound. */
type Bracket = readonly [number, number]

export const TER_TABLES: Readonly<Record<TerCategory, readonly Bracket[]>> = {
  A: [
    [5_400_000, 0],
    [5_650_000, 0.25],
    [5_950_000, 0.5],
    [6_300_000, 0.75],
    [6_750_000, 1],
    [7_500_000, 1.25],
    [8_550_000, 1.5],
    [9_650_000, 1.75],
    [10_050_000, 2],
    [10_350_000, 2.25],
    [10_700_000, 2.5],
    [11_050_000, 3],
    [11_600_000, 3.5],
    [12_500_000, 4],
    [13_750_000, 5],
    [15_100_000, 6],
    [16_950_000, 7],
    [19_750_000, 8],
    [24_150_000, 9],
    [26_450_000, 10],
    [28_000_000, 11],
    [30_050_000, 12],
    [32_400_000, 13],
    [35_400_000, 14],
    [39_100_000, 15],
    [43_850_000, 16],
    [47_800_000, 17],
    [51_400_000, 18],
    [56_300_000, 19],
    [62_200_000, 20],
    [68_600_000, 21],
    [77_500_000, 22],
    [89_000_000, 23],
    [103_000_000, 24],
    [125_000_000, 25],
    [157_000_000, 26],
    [206_000_000, 27],
    [337_000_000, 28],
    [454_000_000, 29],
    [550_000_000, 30],
    [695_000_000, 31],
    [910_000_000, 32],
    [1_400_000_000, 33],
    [Number.POSITIVE_INFINITY, 34],
  ],
  B: [
    [6_200_000, 0],
    [6_500_000, 0.25],
    [6_850_000, 0.5],
    [7_300_000, 0.75],
    [9_200_000, 1],
    [10_750_000, 1.5],
    [11_250_000, 2],
    [11_600_000, 2.5],
    [12_600_000, 3],
    [13_600_000, 4],
    [14_950_000, 5],
    [16_400_000, 6],
    [18_450_000, 7],
    [21_850_000, 8],
    [26_000_000, 9],
    [27_700_000, 10],
    [29_350_000, 11],
    [31_450_000, 12],
    [33_950_000, 13],
    [37_100_000, 14],
    [41_100_000, 15],
    [45_800_000, 16],
    [49_500_000, 17],
    [53_800_000, 18],
    [58_500_000, 19],
    [64_000_000, 20],
    [71_000_000, 21],
    [80_000_000, 22],
    [93_000_000, 23],
    [109_000_000, 24],
    [129_000_000, 25],
    [163_000_000, 26],
    [211_000_000, 27],
    [374_000_000, 28],
    [459_000_000, 29],
    [555_000_000, 30],
    [704_000_000, 31],
    [957_000_000, 32],
    [1_405_000_000, 33],
    [Number.POSITIVE_INFINITY, 34],
  ],
  C: [
    [6_600_000, 0],
    [6_950_000, 0.25],
    [7_350_000, 0.5],
    [7_800_000, 0.75],
    [8_850_000, 1],
    [9_800_000, 1.25],
    [10_950_000, 1.5],
    [11_200_000, 1.75],
    [12_050_000, 2],
    [12_950_000, 3],
    [14_150_000, 4],
    [15_550_000, 5],
    [17_050_000, 6],
    [19_500_000, 7],
    [22_700_000, 8],
    [26_600_000, 9],
    [28_100_000, 10],
    [30_100_000, 11],
    [32_600_000, 12],
    [35_400_000, 13],
    [38_900_000, 14],
    [43_000_000, 15],
    [47_400_000, 16],
    [51_200_000, 17],
    [55_800_000, 18],
    [60_400_000, 19],
    [66_700_000, 20],
    [74_500_000, 21],
    [83_200_000, 22],
    [95_600_000, 23],
    [110_000_000, 24],
    [134_000_000, 25],
    [169_000_000, 26],
    [221_000_000, 27],
    [390_000_000, 28],
    [463_000_000, 29],
    [561_000_000, 30],
    [709_000_000, 31],
    [965_000_000, 32],
    [1_419_000_000, 33],
    [Number.POSITIVE_INFINITY, 34],
  ],
}

/** TER rate (%) for a monthly gross. */
export function terRate(category: TerCategory, gross: Decimal): number {
  for (const [upper, rate] of TER_TABLES[category]) {
    if (gross.lte(upper)) return rate
  }
  return 34
}

/** Pasal 17 (UU HPP) on annual taxable income (PKP). */
export function pasal17(pkp: Decimal): Decimal {
  const layers: Array<[number, number]> = [
    [60_000_000, 5],
    [250_000_000, 15],
    [500_000_000, 25],
    [5_000_000_000, 30],
    [Number.POSITIVE_INFINITY, 35],
  ]
  let tax = new Decimal(0)
  let lower = new Decimal(0)
  for (const [upper, rate] of layers) {
    if (pkp.lte(lower)) break
    const slice = Decimal.min(pkp, upper).minus(lower)
    tax = tax.plus(slice.mul(rate).div(100))
    lower = new Decimal(upper === Number.POSITIVE_INFINITY ? pkp : upper)
  }
  return tax
}

export interface PayrollConfig {
  /** Percentages. */
  kesEmployer: string
  kesEmployee: string
  /** Monthly wage cap for BPJS Kesehatan. */
  kesCap: string
  jhtEmployer: string
  jhtEmployee: string
  jpEmployer: string
  jpEmployee: string
  /** Monthly wage cap for JP. */
  jpCap: string
  jkk: string
  jkm: string
  /** Working days in a month (unpaid-day deduction, per-day allowances). */
  workDaysPerMonth: string
  /** Hourly wage = monthly wage / this (Kepmenaker 102/2004: 173). */
  overtimeDivisor: string
}

export const DEFAULT_PAYROLL_CONFIG: PayrollConfig = {
  kesEmployer: '4',
  kesEmployee: '1',
  kesCap: '12000000',
  jhtEmployer: '3.7',
  jhtEmployee: '2',
  jpEmployer: '2',
  jpEmployee: '1',
  jpCap: '10547400',
  jkk: '0.24',
  jkm: '0.3',
  workDaysPerMonth: '21',
  overtimeDivisor: '173',
}

/**
 * Overtime pay (Kepmenaker 102/2004, five-day week). Hourly wage =
 * monthly wage (salary + fixed allowances) / 173.
 *   Workday: the first hour of each day 1.5×, further hours 2×.
 *   Rest day / public holiday: the first 8 hours of each day 2×, the 9th
 *   hour 3×, the 10th hour onwards 4×.
 * Hours and days are monthly totals; rest-day hours beyond 8 a day are
 * taken as spread evenly over the days.
 */
export function overtimePay(input: {
  wage: Decimal
  divisor: string
  workdayHours: string
  workdayDays: string
  restdayHours: string
  restdayDays: string
}): Decimal {
  const d = (v: string) => new Decimal(v || '0')
  const hourly = input.wage.div(d(input.divisor).gt(0) ? d(input.divisor) : 173)
  const wdHours = d(input.workdayHours)
  const wdDays = Decimal.min(d(input.workdayDays), wdHours)
  const wdFirst = wdHours.gt(0) ? Decimal.max(wdDays, 1) : new Decimal(0)
  const workday = Decimal.min(wdFirst, wdHours)
    .mul(1.5)
    .plus(Decimal.max(wdHours.minus(wdFirst), 0).mul(2))
  const rdHours = d(input.restdayHours)
  const rdDays = rdHours.gt(0) ? Decimal.max(d(input.restdayDays), 1) : new Decimal(0)
  const base = Decimal.min(rdHours, rdDays.mul(8))
  const ninth = Decimal.min(Decimal.max(rdHours.minus(base), 0), rdDays)
  const beyond = Decimal.max(rdHours.minus(base).minus(ninth), 0)
  const restday = base.mul(2).plus(ninth.mul(3)).plus(beyond.mul(4))
  return rupiah(hourly.mul(workday.plus(restday)))
}

const rupiah = (d: Decimal) => d.toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
const pct = (base: Decimal, rate: string) => rupiah(base.mul(rate).div(100))

export interface PayrollLineInput {
  ptkp: PtkpStatus
  salary: string
  /** Fixed monthly allowances (BPJS base along with salary). */
  allowance: string
  /** Overtime typed in by hand. */
  overtime: string
  /** Overtime computed from hours (see overtimePay). */
  overtimePay?: string | undefined
  /** Per-day allowances (meal, transport) for days present. */
  dailyAllowance?: string | undefined
  /** Bonus this month. */
  bonus: string
  /** Religious holiday allowance (THR) this month. */
  thr?: string | undefined
  /** Pay withheld for unpaid absence days. */
  unpaidDeduction?: string | undefined
  /** Other deductions from pay. */
  otherDeduction: string
  /** Kasbon instalment. */
  loanDeduction?: string | undefined
  bpjsKesehatan: boolean
  bpjsKetenagakerjaan: boolean
  /** Last month of the year for this employee (December or leaving). */
  finalPeriod: boolean
  /** Months worked this year including this one (for biaya jabatan). */
  monthsWorked: number
  /** Earlier posted months this year. */
  ytd: { gross: string; pph21: string; deductible: string }
}

export interface PayrollLineResult {
  /** Salary + allowances + overtime + bonus + THR − unpaid days. */
  earnings: string
  overtimePay: string
  dailyAllowance: string
  unpaidDeduction: string
  kesEmployer: string
  kesEmployee: string
  jhtEmployer: string
  jhtEmployee: string
  jpEmployer: string
  jpEmployee: string
  jkk: string
  jkm: string
  /** Bruto for PPh 21: earnings + JKK + JKM + Kesehatan (employer). */
  taxableGross: string
  terCategory: TerCategory
  /** TER rate (%) used; null in the final period (Pasal 17). */
  terRate: number | null
  pph21: string
  /** earnings − employee BPJS − PPh 21 − other deductions − kasbon. */
  netPay: string
  /** Employer cost beyond earnings (all employer BPJS). */
  employerBpjs: string
}

export function computePayrollLine(
  input: PayrollLineInput,
  config: PayrollConfig = DEFAULT_PAYROLL_CONFIG
): PayrollLineResult {
  const d = (v: string) => new Decimal(v || '0')
  const salary = d(input.salary)
  const allowance = d(input.allowance)
  const otPay = d(input.overtimePay ?? '0')
  const daily = d(input.dailyAllowance ?? '0')
  const unpaid = Decimal.min(d(input.unpaidDeduction ?? '0'), salary.plus(allowance))
  const earnings = salary
    .plus(allowance)
    .plus(daily)
    .plus(d(input.overtime))
    .plus(otPay)
    .plus(d(input.bonus))
    .plus(d(input.thr ?? '0'))
    .minus(unpaid)
  const wage = salary.plus(allowance)
  const zero = new Decimal(0)

  const kesBase = Decimal.min(wage, d(config.kesCap))
  const kesEmployer = input.bpjsKesehatan ? pct(kesBase, config.kesEmployer) : zero
  const kesEmployee = input.bpjsKesehatan ? pct(kesBase, config.kesEmployee) : zero
  const tk = input.bpjsKetenagakerjaan
  const jhtEmployer = tk ? pct(wage, config.jhtEmployer) : zero
  const jhtEmployee = tk ? pct(wage, config.jhtEmployee) : zero
  const jpBase = Decimal.min(wage, d(config.jpCap))
  const jpEmployer = tk ? pct(jpBase, config.jpEmployer) : zero
  const jpEmployee = tk ? pct(jpBase, config.jpEmployee) : zero
  const jkk = tk ? pct(wage, config.jkk) : zero
  const jkm = tk ? pct(wage, config.jkm) : zero

  const taxableGross = earnings.plus(jkk).plus(jkm).plus(kesEmployer)
  const category = terCategory(input.ptkp)
  let rate: number | null = null
  let pph21: Decimal
  if (!input.finalPeriod) {
    rate = terRate(category, taxableGross)
    pph21 = rupiah(taxableGross.mul(rate).div(100))
  } else {
    const annualGross = d(input.ytd.gross).plus(taxableGross)
    const months = Math.max(1, Math.min(12, input.monthsWorked))
    const biayaJabatan = Decimal.min(annualGross.mul(5).div(100), 500_000 * months)
    const deductible = d(input.ytd.deductible).plus(jhtEmployee).plus(jpEmployee)
    const neto = annualGross.minus(biayaJabatan).minus(deductible)
    const pkpRaw = neto.minus(ptkpAmount(input.ptkp))
    const pkp = pkpRaw.gt(0) ? pkpRaw.div(1000).floor().mul(1000) : zero
    pph21 = rupiah(pasal17(pkp)).minus(d(input.ytd.pph21))
  }
  const netPay = earnings
    .minus(kesEmployee)
    .minus(jhtEmployee)
    .minus(jpEmployee)
    .minus(pph21)
    .minus(d(input.otherDeduction))
    .minus(d(input.loanDeduction ?? '0'))
  const s = (x: Decimal) => x.toFixed(0)
  return {
    earnings: s(earnings),
    overtimePay: s(otPay),
    dailyAllowance: s(daily),
    unpaidDeduction: s(unpaid),
    kesEmployer: s(kesEmployer),
    kesEmployee: s(kesEmployee),
    jhtEmployer: s(jhtEmployer),
    jhtEmployee: s(jhtEmployee),
    jpEmployer: s(jpEmployer),
    jpEmployee: s(jpEmployee),
    jkk: s(jkk),
    jkm: s(jkm),
    taxableGross: s(taxableGross),
    terCategory: category,
    terRate: rate,
    pph21: s(pph21),
    netPay: s(netPay),
    employerBpjs: s(kesEmployer.plus(jhtEmployer).plus(jpEmployer).plus(jkk).plus(jkm)),
  }
}
