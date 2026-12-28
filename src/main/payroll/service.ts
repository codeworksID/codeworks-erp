/**
 * Payroll (module `payroll`): employees, monthly runs, posting.
 *
 * A run covers one month ('YYYY-MM') for every active employee: a line
 * per employee computed by `computePayrollLine` (BPJS, PPh 21 by TER or
 * the year-end true-up, net pay). Overtime, bonus / THR and other
 * deductions are edited on the draft; every edit recomputes the line.
 * The last month of the year — December, or the month an employee's end
 * date falls in — is the final period (Pasal 17 true-up).
 *
 * A line also carries attendance (unpaid days deducted at wage / working
 * days; paid leave counted against the yearly entitlement), overtime by
 * the Kepmenaker 102/2004 rates, named allowances (fixed, or per day
 * present), THR (calculateThr), pro-rata pay for joining / leaving
 * mid-month, and the kasbon instalment (employee_loans).
 *
 * Posting (dated the last day of the month, period lock applies) pays
 * the run from a cash / bank account:
 *   Dr 5200 Beban Gaji               earnings (salary + allowances + overtime + bonus)
 *   Dr 5210 Beban BPJS Perusahaan    employer BPJS (Kes, JHT, JP, JKK, JKM)
 *   Cr cash / bank                   net pay
 *   Cr 2310 Utang PPh 21             PPh 21 withheld (a December refund debits it)
 *   Cr 2320 Utang BPJS               employee + employer BPJS
 *   Cr 1250 Piutang Karyawan         other deductions + kasbon instalments
 * Voiding reverses it on the same date.
 *
 * Year-to-date figures for the true-up come from the employee's posted
 * runs earlier in the same year.
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import { currencyDecimals } from '../../shared/reference'
import { postJournalEntry, requireSystemAccount, reverseSystemEntries } from '../accounting/service'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { cashAccountIdForCode } from '../bank/service'
import { getDb } from '../db/connection'
import { getHrConfig } from '../hr/config'
import { unpaidLeaveDue } from '../hr/leave'
import { baseCurrency, effectiveRegion, regionTimezone } from '../region/service'
import { getAllSettings, setSetting } from '../settings/service'
import {
  computeGenericPayrollLine,
  defaultPayrollScheme,
  type GenericPayrollResult,
  normalizeScheme,
  type PayrollScheme,
  schemeProblem,
} from './generic'
import {
  computePayrollLine,
  DEFAULT_PAYROLL_CONFIG,
  overtimePay,
  type PayrollConfig,
  type PayrollLineResult,
  PTKP_STATUSES,
  type PtkpStatus,
  terCategory,
} from './tax'

export const PAYROLL_CONFIG_SETTING = 'payroll.config'
export const PAYROLL_SCHEME_SETTING = 'payroll.scheme'

export const PAYROLL_ACCOUNT_CODES = {
  salary: '5200',
  employerBpjs: '5210',
  pph21: '2310',
  bpjs: '2320',
  advances: '1250',
} as const

export class PayrollError extends Error {
  constructor(
    readonly code:
      | 'PAYROLL_NOT_FOUND'
      | 'PAYROLL_INVALID_INPUT'
      | 'PAYROLL_CONFLICT'
      | 'THR_NOT_AVAILABLE'
      | 'SCHEME_INVALID',
    message: string
  ) {
    super(message)
    this.name = 'PayrollError'
  }
}

const nowUtc = () => Math.floor(Date.now() / 1000)
const PERIOD_RE = /^(\d{4})-(0[1-9]|1[0-2])$/

function amount(value: string | undefined | null, field: string): string {
  const v = (value ?? '0').trim() || '0'
  let d: Decimal
  try {
    d = new Decimal(v)
  } catch {
    throw new PayrollError('PAYROLL_INVALID_INPUT', `invalid_${field}: ${v}`)
  }
  if (!d.isFinite() || d.isNegative()) {
    throw new PayrollError('PAYROLL_INVALID_INPUT', `invalid_${field}: ${v}`)
  }
  return d.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0)
}

// ── Config ───────────────────────────────────────────────────────────────

export function getPayrollConfig(): PayrollConfig {
  const raw = getAllSettings().find((s) => s.key === PAYROLL_CONFIG_SETTING)?.value
  if (!raw) return { ...DEFAULT_PAYROLL_CONFIG }
  try {
    const parsed = JSON.parse(raw) as Partial<PayrollConfig>
    const out = { ...DEFAULT_PAYROLL_CONFIG }
    for (const k of Object.keys(DEFAULT_PAYROLL_CONFIG) as Array<keyof PayrollConfig>) {
      const v = parsed[k]
      if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v)) out[k] = v
    }
    return out
  } catch {
    return { ...DEFAULT_PAYROLL_CONFIG }
  }
}

export function setPayrollConfig(config: Partial<PayrollConfig>): PayrollConfig {
  const next = { ...getPayrollConfig() }
  for (const k of Object.keys(DEFAULT_PAYROLL_CONFIG) as Array<keyof PayrollConfig>) {
    const v = config[k]
    if (v === undefined) continue
    if (!/^\d+(\.\d+)?$/.test(v))
      throw new PayrollError('PAYROLL_INVALID_INPUT', `invalid_${k}: ${v}`)
    next[k] = v
  }
  setSetting({
    key: PAYROLL_CONFIG_SETTING,
    value: JSON.stringify(next),
    actorUserId: getCurrentActorUserId(),
  })
  return next
}

// ── Generic scheme (design D7) ───────────────────────────────────────────

/** The engine the effective country selects: Indonesia keeps today's one. */
export function isGenericPayroll(): boolean {
  return effectiveRegion().country !== 'ID'
}

/** Base-currency decimals the generic engine rounds and prints with. */
export function payrollDecimals(): number {
  return currencyDecimals(baseCurrency())
}

/** The stored scheme (or the default), and the selected engine. */
export function getPayrollScheme(): { mode: 'ID' | 'generic'; scheme: PayrollScheme } {
  const raw = getAllSettings().find((s) => s.key === PAYROLL_SCHEME_SETTING)?.value
  let scheme = defaultPayrollScheme()
  if (raw) {
    try {
      scheme = normalizeScheme(JSON.parse(raw) as PayrollScheme)
    } catch {
      scheme = defaultPayrollScheme()
    }
  }
  return { mode: isGenericPayroll() ? 'generic' : 'ID', scheme }
}

/** Validate and store the scheme through the settings helper (audited on change). */
export function setPayrollScheme(scheme: PayrollScheme): {
  mode: 'ID' | 'generic'
  scheme: PayrollScheme
} {
  const canonical = normalizeScheme(scheme)
  const problem = schemeProblem(canonical)
  if (problem) throw new PayrollError('SCHEME_INVALID', problem)
  setSetting({
    key: PAYROLL_SCHEME_SETTING,
    value: JSON.stringify(canonical),
    actorUserId: getCurrentActorUserId(),
  })
  return { mode: isGenericPayroll() ? 'generic' : 'ID', scheme: canonical }
}

// ── Employees ────────────────────────────────────────────────────────────

export type AllowanceKind = 'fixed' | 'daily'

export interface Allowance {
  name: string
  amount: string
  kind: AllowanceKind
}

export interface Employee {
  id: string
  code: string
  name: string
  nik: string | null
  npwp: string | null
  ptkpStatus: PtkpStatus
  position: string | null
  joinDate: number | null
  endDate: number | null
  baseSalary: string
  /** "Other" fixed allowance (in addition to the named ones). */
  fixedAllowance: string
  bpjsKesehatan: boolean
  bpjsKetenagakerjaan: boolean
  bankName: string | null
  bankAccount: string | null
  isActive: boolean
  overtimeEligible: boolean
  annualLeave: string
  allowances: Allowance[]
  /** Paid leave days taken this calendar year (posted runs). */
  leaveTaken: string
  /** Kasbon still to repay. */
  loanOutstanding: string
}

interface EmployeeRow {
  id: string
  code: string
  name: string
  nik: string | null
  npwp: string | null
  ptkp_status: string
  position: string | null
  join_date: number | null
  end_date: number | null
  base_salary: string
  fixed_allowance: string
  bpjs_kesehatan: number
  bpjs_ketenagakerjaan: number
  bank_name: string | null
  bank_account: string | null
  is_active: number
  overtime_eligible: number
  annual_leave: string
}

const EMPLOYEE_COLUMNS =
  'id, code, name, nik, npwp, ptkp_status, position, join_date, end_date, base_salary, fixed_allowance, bpjs_kesehatan, bpjs_ketenagakerjaan, bank_name, bank_account, is_active, overtime_eligible, annual_leave'

function allowancesOf(employeeId: string): Allowance[] {
  return (
    getDb()
      .prepare(
        'SELECT name, amount, kind FROM employee_allowances WHERE employee_id = ? ORDER BY sort ASC, rowid ASC'
      )
      .all(employeeId) as Array<{ name: string; amount: string; kind: string }>
  ).map((a) => ({ name: a.name, amount: a.amount, kind: a.kind === 'daily' ? 'daily' : 'fixed' }))
}

function leaveTakenIn(employeeId: string, year: string): Decimal {
  const rows = getDb()
    .prepare(
      `SELECT l.leave_days FROM payroll_lines l JOIN payroll_runs r ON r.id = l.run_id
       WHERE l.employee_id = ? AND r.status = 'posted' AND r.period LIKE ?`
    )
    .all(employeeId, `${year}-%`) as Array<{ leave_days: string }>
  return rows.reduce((s, r) => s.plus(r.leave_days || '0'), new Decimal(0))
}

function toEmployee(r: EmployeeRow): Employee {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    nik: r.nik,
    npwp: r.npwp,
    ptkpStatus: (PTKP_STATUSES as readonly string[]).includes(r.ptkp_status)
      ? (r.ptkp_status as PtkpStatus)
      : 'TK/0',
    position: r.position,
    joinDate: r.join_date,
    endDate: r.end_date,
    baseSalary: r.base_salary,
    fixedAllowance: r.fixed_allowance,
    bpjsKesehatan: r.bpjs_kesehatan === 1,
    bpjsKetenagakerjaan: r.bpjs_ketenagakerjaan === 1,
    bankName: r.bank_name,
    bankAccount: r.bank_account,
    isActive: r.is_active === 1,
    overtimeEligible: r.overtime_eligible === 1,
    annualLeave: r.annual_leave,
    allowances: allowancesOf(r.id),
    leaveTaken: leaveTakenIn(r.id, String(new Date().getFullYear())).toFixed(1),
    loanOutstanding: loanBalances(r.id)
      .reduce((s, l) => s.plus(l.outstanding), new Decimal(0))
      .toFixed(0),
  }
}

export function listEmployees(): Employee[] {
  return (
    getDb()
      .prepare(`SELECT ${EMPLOYEE_COLUMNS} FROM employees ORDER BY code ASC`)
      .all() as EmployeeRow[]
  ).map(toEmployee)
}

function readEmployee(id: string): EmployeeRow {
  const row = getDb().prepare(`SELECT ${EMPLOYEE_COLUMNS} FROM employees WHERE id = ?`).get(id) as
    | EmployeeRow
    | undefined
  if (!row) throw new PayrollError('PAYROLL_NOT_FOUND', `employee_not_found: ${id}`)
  return row
}

export interface EmployeeInput {
  name: string
  nik?: string | null
  npwp?: string | null
  ptkpStatus: PtkpStatus
  position?: string | null
  joinDate?: number | null
  endDate?: number | null
  baseSalary: string
  fixedAllowance?: string
  bpjsKesehatan?: boolean
  bpjsKetenagakerjaan?: boolean
  bankName?: string | null
  bankAccount?: string | null
  overtimeEligible?: boolean
  annualLeave?: string
  /** Replaces the named allowances when given. */
  allowances?: Allowance[]
}

function checkPtkp(status: string): PtkpStatus {
  if (!(PTKP_STATUSES as readonly string[]).includes(status)) {
    throw new PayrollError('PAYROLL_INVALID_INPUT', `invalid_ptkp_status: ${status}`)
  }
  return status as PtkpStatus
}

const text = (v: string | null | undefined) => (v ?? '').trim() || null

function days(value: string | undefined | null, field: string, max = 31): string {
  const v = (value ?? '0').trim() || '0'
  let d: Decimal
  try {
    d = new Decimal(v)
  } catch {
    throw new PayrollError('PAYROLL_INVALID_INPUT', `invalid_${field}: ${v}`)
  }
  if (!d.isFinite() || d.isNegative() || d.gt(max)) {
    throw new PayrollError('PAYROLL_INVALID_INPUT', `invalid_${field}: ${v}`)
  }
  return d.toDecimalPlaces(2).toString()
}

function saveAllowances(employeeId: string, list: Allowance[]): void {
  const db = getDb()
  db.prepare('DELETE FROM employee_allowances WHERE employee_id = ?').run(employeeId)
  const insert = db.prepare(
    'INSERT INTO employee_allowances (id, employee_id, name, amount, kind, sort) VALUES (?, ?, ?, ?, ?, ?)'
  )
  list.forEach((a, i) => {
    const name = a.name.trim()
    if (!name) throw new PayrollError('PAYROLL_INVALID_INPUT', 'allowance_name_required')
    insert.run(
      nanoid(),
      employeeId,
      name,
      amount(a.amount, 'allowance'),
      a.kind === 'daily' ? 'daily' : 'fixed',
      i
    )
  })
}

export function createEmployee(input: EmployeeInput): Employee {
  const name = input.name.trim()
  if (!name) throw new PayrollError('PAYROLL_INVALID_INPUT', 'name_required')
  const db = getDb()
  const count = (db.prepare('SELECT COUNT(*) AS n FROM employees').get() as { n: number }).n
  const id = nanoid()
  const now = nowUtc()
  db.transaction(() => {
    db.prepare(
      `INSERT INTO employees (${EMPLOYEE_COLUMNS}, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
    ).run(
      id,
      `EMP-${String(count + 1).padStart(4, '0')}`,
      name,
      text(input.nik),
      text(input.npwp),
      checkPtkp(input.ptkpStatus),
      text(input.position),
      input.joinDate ?? null,
      input.endDate ?? null,
      amount(input.baseSalary, 'base_salary'),
      amount(input.fixedAllowance, 'fixed_allowance'),
      input.bpjsKesehatan === false ? 0 : 1,
      input.bpjsKetenagakerjaan === false ? 0 : 1,
      text(input.bankName),
      text(input.bankAccount),
      input.overtimeEligible === false ? 0 : 1,
      days(input.annualLeave ?? '12', 'annual_leave', 60),
      now,
      now
    )
    if (input.allowances) saveAllowances(id, input.allowances)
  })()
  const created = toEmployee(readEmployee(id))
  audit({ entity: 'employee', entityId: id, action: 'create', after: created })
  return created
}

export function updateEmployee(
  input: Partial<EmployeeInput> & { id: string; isActive?: boolean }
): Employee {
  const b = toEmployee(readEmployee(input.id))
  const name = input.name === undefined ? b.name : input.name.trim()
  if (!name) throw new PayrollError('PAYROLL_INVALID_INPUT', 'name_required')
  const pick = <K extends keyof Employee>(k: K, v: Employee[K] | undefined): Employee[K] =>
    v === undefined ? b[k] : v
  const db = getDb()
  db.transaction(() => {
    db.prepare(
      `UPDATE employees SET name = ?, nik = ?, npwp = ?, ptkp_status = ?, position = ?, join_date = ?, end_date = ?,
         base_salary = ?, fixed_allowance = ?, bpjs_kesehatan = ?, bpjs_ketenagakerjaan = ?, bank_name = ?,
         bank_account = ?, is_active = ?, overtime_eligible = ?, annual_leave = ?, updated_at = ? WHERE id = ?`
    ).run(
      name,
      input.nik === undefined ? b.nik : text(input.nik),
      input.npwp === undefined ? b.npwp : text(input.npwp),
      input.ptkpStatus === undefined ? b.ptkpStatus : checkPtkp(input.ptkpStatus),
      input.position === undefined ? b.position : text(input.position),
      pick('joinDate', input.joinDate),
      pick('endDate', input.endDate),
      input.baseSalary === undefined ? b.baseSalary : amount(input.baseSalary, 'base_salary'),
      input.fixedAllowance === undefined
        ? b.fixedAllowance
        : amount(input.fixedAllowance, 'fixed_allowance'),
      pick('bpjsKesehatan', input.bpjsKesehatan) ? 1 : 0,
      pick('bpjsKetenagakerjaan', input.bpjsKetenagakerjaan) ? 1 : 0,
      input.bankName === undefined ? b.bankName : text(input.bankName),
      input.bankAccount === undefined ? b.bankAccount : text(input.bankAccount),
      pick('isActive', input.isActive) ? 1 : 0,
      pick('overtimeEligible', input.overtimeEligible) ? 1 : 0,
      input.annualLeave === undefined ? b.annualLeave : days(input.annualLeave, 'annual_leave', 60),
      nowUtc(),
      input.id
    )
    if (input.allowances) saveAllowances(input.id, input.allowances)
  })()
  const after = toEmployee(readEmployee(input.id))
  audit({ entity: 'employee', entityId: input.id, action: 'update', before: b, after })
  return after
}

// ── Kasbon / loans ───────────────────────────────────────────────────────

export interface EmployeeLoan {
  id: string
  employeeId: string
  employeeName: string
  date: number
  amount: string
  installment: string
  note: string | null
  repaid: string
  outstanding: string
  voided: boolean
}

/**
 * Each loan with what is repaid: kasbon deducted in posted runs is
 * applied to the employee's loans oldest first.
 */
function loanBalances(employeeId: string): EmployeeLoan[] {
  const db = getDb()
  const loans = db
    .prepare(
      `SELECT l.*, e.name AS employee_name FROM employee_loans l JOIN employees e ON e.id = l.employee_id
       WHERE l.employee_id = ? ORDER BY l.date ASC, l.rowid ASC`
    )
    .all(employeeId) as Array<{
    id: string
    employee_id: string
    employee_name: string
    date: number
    amount: string
    installment: string
    note: string | null
    voided_at: number | null
  }>
  let pool = (
    db
      .prepare(
        `SELECT l.loan_deduction FROM payroll_lines l JOIN payroll_runs r ON r.id = l.run_id
         WHERE l.employee_id = ? AND r.status = 'posted'`
      )
      .all(employeeId) as Array<{ loan_deduction: string }>
  ).reduce((s, r) => s.plus(r.loan_deduction || '0'), new Decimal(0))
  return loans.map((l) => {
    const amt = new Decimal(l.amount)
    const repaid = l.voided_at !== null ? new Decimal(0) : Decimal.min(pool, amt)
    if (l.voided_at === null) pool = pool.minus(repaid)
    return {
      id: l.id,
      employeeId: l.employee_id,
      employeeName: l.employee_name,
      date: l.date,
      amount: l.amount,
      installment: l.installment,
      note: l.note,
      repaid: repaid.toFixed(0),
      outstanding: l.voided_at !== null ? '0' : amt.minus(repaid).toFixed(0),
      voided: l.voided_at !== null,
    }
  })
}

export function listLoans(employeeId?: string): EmployeeLoan[] {
  const ids = employeeId
    ? [employeeId]
    : (
        getDb().prepare('SELECT DISTINCT employee_id FROM employee_loans').all() as Array<{
          employee_id: string
        }>
      ).map((r) => r.employee_id)
  return ids.flatMap(loanBalances).sort((a, b) => b.date - a.date)
}

/** This month's kasbon instalment: each open loan's instalment, capped at what is left. */
function defaultLoanDeduction(employeeId: string): string {
  return loanBalances(employeeId)
    .filter((l) => !l.voided)
    .reduce(
      (s, l) => s.plus(Decimal.min(new Decimal(l.installment), new Decimal(l.outstanding))),
      new Decimal(0)
    )
    .toFixed(0)
}

/** Pay out a kasbon: Dr 1250 Piutang Karyawan / Cr cash or bank. */
export function createLoan(input: {
  employeeId: string
  date: number
  amount: string
  installment: string
  note?: string | null | undefined
  cashAccountCode: string
}): EmployeeLoan {
  readEmployee(input.employeeId)
  const amt = new Decimal(amount(input.amount, 'amount'))
  if (amt.lte(0)) throw new PayrollError('PAYROLL_INVALID_INPUT', 'invalid_amount')
  const inst = new Decimal(amount(input.installment, 'installment'))
  if (inst.lte(0)) throw new PayrollError('PAYROLL_INVALID_INPUT', 'invalid_installment')
  const cashId = cashAccountIdForCode(input.cashAccountCode)
  if (!cashId) {
    throw new PayrollError(
      'PAYROLL_INVALID_INPUT',
      `invalid_cash_account: ${input.cashAccountCode}`
    )
  }
  const id = nanoid()
  const db = getDb()
  db.transaction(() => {
    db.prepare(
      `INSERT INTO employee_loans (id, employee_id, date, amount, installment, note, cash_account_code, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.employeeId,
      input.date,
      amt.toFixed(0),
      Decimal.min(inst, amt).toFixed(0),
      text(input.note),
      input.cashAccountCode,
      nowUtc()
    )
    postJournalEntry({
      tsUtc: input.date,
      memo: `Kasbon ${text(input.note) ?? ''}`.trim(),
      refType: 'employee_loan',
      refId: id,
      postedByUserId: getCurrentActorUserId(),
      lines: [
        {
          accountId: requireSystemAccount(PAYROLL_ACCOUNT_CODES.advances),
          debit: amt.toFixed(4),
          credit: '0.0000',
          currencyCode: baseCurrency(db),
        },
        {
          accountId: cashId,
          debit: '0.0000',
          credit: amt.toFixed(4),
          currencyCode: baseCurrency(db),
        },
      ],
    })
  })()
  audit({ entity: 'employee_loan', entityId: id, action: 'create', after: { ...input } })
  return loanBalances(input.employeeId).find((l) => l.id === id) as EmployeeLoan
}

/** Void a kasbon nothing has been repaid on (reverses the payout). */
export function voidLoan(id: string): void {
  const row = getDb()
    .prepare('SELECT employee_id, date, voided_at FROM employee_loans WHERE id = ?')
    .get(id) as { employee_id: string; date: number; voided_at: number | null } | undefined
  if (!row) throw new PayrollError('PAYROLL_NOT_FOUND', `loan_not_found: ${id}`)
  if (row.voided_at !== null) return
  const loan = loanBalances(row.employee_id).find((l) => l.id === id)
  if (loan && new Decimal(loan.repaid).gt(0)) {
    throw new PayrollError('PAYROLL_CONFLICT', 'loan_partly_repaid')
  }
  const db = getDb()
  db.transaction(() => {
    reverseSystemEntries({
      refType: 'employee_loan',
      refId: id,
      tsUtc: row.date,
      memo: 'Void kasbon',
      postedByUserId: getCurrentActorUserId(),
    })
    db.prepare('UPDATE employee_loans SET voided_at = ? WHERE id = ?').run(nowUtc(), id)
  })()
  audit({ entity: 'employee_loan', entityId: id, action: 'update', after: { voided: true } })
}

// ── Runs ─────────────────────────────────────────────────────────────────

export interface PaidAllowance {
  name: string
  kind: AllowanceKind
  /** Rate (monthly for fixed, per day for daily). */
  rate: string
  /** What is paid this month (pro-rata / days present). */
  amount: string
}

export interface PayrollLine extends PayrollLineResult {
  id: string
  employeeId: string
  employeeCode: string
  employeeName: string
  ptkpStatus: PtkpStatus
  salary: string
  allowance: string
  overtime: string
  bonus: string
  thr: string
  otherDeduction: string
  loanDeduction: string
  unpaidDays: string
  leaveDays: string
  otWorkdayHours: string
  otWorkdayDays: string
  otRestdayHours: string
  otRestdayDays: string
  overtimeEligible: boolean
  allowances: PaidAllowance[]
  /** Calendar days employed / in the month (null when the whole month). */
  prorateDays: number | null
  monthDays: number | null
  /** Paid leave left before this month. */
  leaveBalance: string
  finalPeriod: boolean
  /** Generic mode only: the scheme items behind the figures. */
  items?: GenericPayrollResult['items']
}

export interface PayrollRun {
  id: string
  period: string
  status: 'draft' | 'posted' | 'void'
  paidAt: number | null
  cashAccountCode: string | null
  totals: {
    earnings: string
    pph21: string
    employeeBpjs: string
    employerBpjs: string
    otherDeduction: string
    loanDeduction: string
    netPay: string
  }
  lines: PayrollLine[]
}

/** Noon (Jakarta) on the last day of a period. */
export function periodEndUtc(period: string): number {
  const m = PERIOD_RE.exec(period)
  if (!m) throw new PayrollError('PAYROLL_INVALID_INPUT', `invalid_period: ${period}`)
  return Math.floor(Date.UTC(Number(m[1]), Number(m[2]), 0, 5) / 1000)
}

function periodStartUtc(period: string): number {
  const m = PERIOD_RE.exec(period) as RegExpExecArray
  return zonedMidnightUtc(Number(m[1]), Number(m[2]))
}

/** Local calendar parts of an epoch in the region's time zone. */
function zonedParts(epoch: number): {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
} {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: regionTimezone(),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date(epoch * 1000))
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value)
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  }
}

/** Unix seconds of local midnight on the first of the month. */
function zonedMidnightUtc(year: number, month: number): number {
  const guess = Math.floor(Date.UTC(year, month - 1, 1, 0, 0, 0) / 1000)
  const offsetAt = (epoch: number): number => {
    const p = zonedParts(epoch)
    return (
      Math.floor(Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000) - epoch
    )
  }
  let ts = guess
  for (let i = 0; i < 2; i++) ts = guess - offsetAt(ts)
  return ts
}

function daysInMonth(period: string): number {
  const m = PERIOD_RE.exec(period) as RegExpExecArray
  return new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate()
}

/** Day of month in the region's time zone. */
function localDay(epoch: number): number {
  return zonedParts(epoch).day
}

/** Calendar days employed this month, when joining or leaving mid-month. */
function prorationOf(e: Employee, period: string): { days: number; month: number } | null {
  const month = daysInMonth(period)
  const start = periodStartUtc(period)
  const end = periodEndUtc(period) + 86_400
  let first = 1
  let last = month
  if (e.joinDate !== null && e.joinDate >= start && e.joinDate < end) first = localDay(e.joinDate)
  if (e.endDate !== null && e.endDate >= start && e.endDate < end) last = localDay(e.endDate)
  const worked = Math.max(0, last - first + 1)
  return worked >= month ? null : { days: worked, month }
}

/** Earlier posted months of the year for an employee (for the true-up). */
function ytdFor(
  employeeId: string,
  period: string
): {
  gross: string
  pph21: string
  deductible: string
  months: number
} {
  const year = period.slice(0, 4)
  const rows = getDb()
    .prepare(
      `SELECT l.result_json FROM payroll_lines l JOIN payroll_runs r ON r.id = l.run_id
       WHERE l.employee_id = ? AND r.status = 'posted' AND r.period LIKE ? AND r.period < ?`
    )
    .all(employeeId, `${year}-%`, period) as Array<{ result_json: string }>
  let gross = new Decimal(0)
  let pph = new Decimal(0)
  let deductible = new Decimal(0)
  for (const r of rows) {
    const res = JSON.parse(r.result_json) as PayrollLineResult
    gross = gross.plus(res.taxableGross)
    pph = pph.plus(res.pph21)
    deductible = deductible.plus(res.jhtEmployee).plus(res.jpEmployee)
  }
  return {
    gross: gross.toFixed(0),
    pph21: pph.toFixed(0),
    deductible: deductible.toFixed(0),
    months: rows.length,
  }
}

function isFinalPeriod(e: Employee, period: string): boolean {
  if (period.endsWith('-12')) return true
  if (e.endDate === null) return false
  return e.endDate >= periodStartUtc(period) && e.endDate <= periodEndUtc(period) + 86_400
}

/** Everything a line is computed from (stored on the line). */
interface LineInputs {
  salary: string
  allowance: string
  allowances: PaidAllowance[]
  overtime: string
  bonus: string
  thr: string
  otherDeduction: string
  loanDeduction: string
  unpaidDays: string
  leaveDays: string
  otWorkdayHours: string
  otWorkdayDays: string
  otRestdayHours: string
  otRestdayDays: string
  prorateDays: number | null
  monthDays: number | null
}

/** Full-month wage (salary + fixed allowances), before pro-rata. */
function fullWage(e: Employee): Decimal {
  return e.allowances
    .filter((a) => a.kind === 'fixed')
    .reduce((s, a) => s.plus(a.amount), new Decimal(e.baseSalary).plus(e.fixedAllowance))
}

/** In generic mode the scheme's work days drive pay, unpaid days and pro-rata. */
function genericConfig(config: PayrollConfig): PayrollConfig {
  if (!isGenericPayroll()) return config
  const { scheme } = getPayrollScheme()
  return { ...config, workDaysPerMonth: scheme.workDaysPerMonth }
}

/** Salary and allowances for the month: pro-rata, daily allowances for days present. */
function payFor(
  e: Employee,
  period: string,
  unpaidDays: string,
  leaveDays: string,
  config: PayrollConfig
): Pick<LineInputs, 'salary' | 'allowance' | 'allowances' | 'prorateDays' | 'monthDays'> {
  const pr = prorationOf(e, period)
  const ratio = pr ? new Decimal(pr.days).div(pr.month) : new Decimal(1)
  const round = (d: Decimal) => d.toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
  const workDays = new Decimal(config.workDaysPerMonth || '21')
  const present = Decimal.max(
    round(workDays.mul(ratio))
      .minus(unpaidDays || '0')
      .minus(leaveDays || '0'),
    0
  )
  const paid: PaidAllowance[] = []
  let fixed = round(new Decimal(e.fixedAllowance).mul(ratio))
  for (const a of e.allowances) {
    const amt =
      a.kind === 'daily'
        ? round(new Decimal(a.amount).mul(present))
        : round(new Decimal(a.amount).mul(ratio))
    if (a.kind === 'fixed') fixed = fixed.plus(amt)
    paid.push({ name: a.name, kind: a.kind, rate: a.amount, amount: amt.toFixed(0) })
  }
  return {
    salary: round(new Decimal(e.baseSalary).mul(ratio)).toFixed(0),
    allowance: fixed.toFixed(0),
    allowances: paid,
    prorateDays: pr ? pr.days : null,
    monthDays: pr ? pr.month : null,
  }
}

function compute(
  e: Employee,
  period: string,
  v: LineInputs,
  config: PayrollConfig
): { result: PayrollLineResult | GenericPayrollResult; finalPeriod: boolean } {
  const { scheme } = getPayrollScheme()
  if (isGenericPayroll()) {
    const workDays = new Decimal(scheme.workDaysPerMonth || '21')
    const unpaidDeduction = workDays.gt(0)
      ? fullWage(e)
          .div(workDays)
          .mul(v.unpaidDays || '0')
          .toDecimalPlaces(payrollDecimals(), Decimal.ROUND_HALF_UP)
      : new Decimal(0)
    const daily = v.allowances
      .filter((a) => a.kind === 'daily')
      .reduce((s, a) => s.plus(a.amount), new Decimal(0))
    const result = computeGenericPayrollLine(
      {
        salary: v.salary,
        allowance: v.allowance,
        dailyAllowance: daily.toFixed(payrollDecimals()),
        unpaidDeduction: unpaidDeduction.toFixed(payrollDecimals()),
        overtime: v.overtime,
        bonus: v.bonus,
        otherDeduction: v.otherDeduction,
        loanDeduction: v.loanDeduction,
        overtimeEligible: e.overtimeEligible,
        otWorkdayHours: v.otWorkdayHours,
        otRestdayHours: v.otRestdayHours,
      },
      scheme,
      payrollDecimals()
    )
    return { result, finalPeriod: false }
  }
  const ytd = ytdFor(e.id, period)
  const finalPeriod = isFinalPeriod(e, period)
  const wage = fullWage(e)
  const workDays = new Decimal(config.workDaysPerMonth || '21')
  const unpaidDeduction = workDays.gt(0)
    ? wage
        .div(workDays)
        .mul(v.unpaidDays || '0')
        .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    : new Decimal(0)
  const otPay = e.overtimeEligible
    ? overtimePay({
        wage,
        divisor: config.overtimeDivisor,
        workdayHours: v.otWorkdayHours,
        workdayDays: v.otWorkdayDays,
        restdayHours: v.otRestdayHours,
        restdayDays: v.otRestdayDays,
      })
    : new Decimal(0)
  const daily = v.allowances
    .filter((a) => a.kind === 'daily')
    .reduce((s, a) => s.plus(a.amount), new Decimal(0))
  const result = computePayrollLine(
    {
      ptkp: e.ptkpStatus,
      salary: v.salary,
      allowance: v.allowance,
      overtime: v.overtime,
      overtimePay: otPay.toFixed(0),
      dailyAllowance: daily.toFixed(0),
      bonus: v.bonus,
      thr: v.thr,
      unpaidDeduction: unpaidDeduction.toFixed(0),
      otherDeduction: v.otherDeduction,
      loanDeduction: v.loanDeduction,
      bpjsKesehatan: e.bpjsKesehatan,
      bpjsKetenagakerjaan: e.bpjsKetenagakerjaan,
      finalPeriod,
      monthsWorked: ytd.months + 1,
      ytd,
    },
    config
  )
  return { result, finalPeriod }
}

function readRun(id: string): {
  id: string
  period: string
  status: string
  paid_at: number | null
  cash_account_id: string | null
} {
  const row = getDb()
    .prepare('SELECT id, period, status, paid_at, cash_account_id FROM payroll_runs WHERE id = ?')
    .get(id) as
    | {
        id: string
        period: string
        status: string
        paid_at: number | null
        cash_account_id: string | null
      }
    | undefined
  if (!row) throw new PayrollError('PAYROLL_NOT_FOUND', `payroll_run_not_found: ${id}`)
  return row
}

interface LineRow {
  id: string
  run_id: string
  employee_id: string
  code: string
  name: string
  ptkp_status: string
  salary: string
  allowance: string
  overtime: string
  bonus: string
  thr: string
  other_deduction: string
  loan_deduction: string
  unpaid_days: string
  leave_days: string
  ot_workday_hours: string
  ot_workday_days: string
  ot_restday_hours: string
  ot_restday_days: string
  allowances_json: string
  prorate_days: number | null
  month_days: number | null
  final_period: number
  result_json: string
  overtime_eligible: number
  annual_leave: string
}

const LINE_SELECT = `
  SELECT l.*, e.code, e.name, e.overtime_eligible, e.annual_leave
  FROM payroll_lines l JOIN employees e ON e.id = l.employee_id`

function inputsOf(r: LineRow): LineInputs {
  return {
    salary: r.salary,
    allowance: r.allowance,
    allowances: JSON.parse(r.allowances_json || '[]') as PaidAllowance[],
    overtime: r.overtime,
    bonus: r.bonus,
    thr: r.thr,
    otherDeduction: r.other_deduction,
    loanDeduction: r.loan_deduction,
    unpaidDays: r.unpaid_days,
    leaveDays: r.leave_days,
    otWorkdayHours: r.ot_workday_hours,
    otWorkdayDays: r.ot_workday_days,
    otRestdayHours: r.ot_restday_hours,
    otRestdayDays: r.ot_restday_days,
    prorateDays: r.prorate_days,
    monthDays: r.month_days,
  }
}

export function getRun(id: string): PayrollRun {
  const run = readRun(id)
  const year = run.period.slice(0, 4)
  const rows = getDb()
    .prepare(`${LINE_SELECT} WHERE l.run_id = ? ORDER BY e.code ASC`)
    .all(id) as LineRow[]
  const genericDeductions = new Map<string, Decimal>()
  const lines: PayrollLine[] = rows.map((r) => {
    const res = JSON.parse(r.result_json) as Partial<PayrollLineResult> &
      Partial<GenericPayrollResult>
    const taken = getDb()
      .prepare(
        `SELECT COALESCE(SUM(CAST(l.leave_days AS REAL)), 0) AS n FROM payroll_lines l
         JOIN payroll_runs x ON x.id = l.run_id
         WHERE l.employee_id = ? AND x.status = 'posted' AND x.period LIKE ? AND x.period < ?`
      )
      .get(r.employee_id, `${year}-%`, run.period) as { n: number }
    const common = {
      ...inputsOf(r),
      id: r.id,
      employeeId: r.employee_id,
      employeeCode: r.code,
      employeeName: r.name,
      ptkpStatus: r.ptkp_status as PtkpStatus,
      overtimeEligible: r.overtime_eligible === 1,
      leaveBalance: new Decimal(r.annual_leave || '0').minus(taken.n).toFixed(1),
      finalPeriod: r.final_period === 1,
    }
    if (Array.isArray(res.items)) {
      const g = res as GenericPayrollResult
      genericDeductions.set(r.id, new Decimal(g.employeeDeductions))
      return {
        earnings: g.earnings,
        overtimePay: g.overtimePay,
        dailyAllowance: g.dailyAllowance,
        unpaidDeduction: g.unpaidDeduction,
        kesEmployer: '0',
        kesEmployee: '0',
        jhtEmployer: '0',
        jhtEmployee: '0',
        jpEmployer: '0',
        jpEmployee: '0',
        jkk: '0',
        jkm: '0',
        taxableGross: g.taxableGross,
        terCategory: terCategory(r.ptkp_status as PtkpStatus),
        terRate: null,
        pph21: g.pph21,
        netPay: g.netPay,
        employerBpjs: g.employerBpjs,
        ...common,
        items: g.items,
      }
    }
    return {
      ...(res as PayrollLineResult),
      // Lines from before 0021 have no breakdown: default the new figures.
      overtimePay: res.overtimePay ?? '0',
      dailyAllowance: res.dailyAllowance ?? '0',
      unpaidDeduction: res.unpaidDeduction ?? '0',
      ...common,
    }
  })
  const decimals = isGenericPayroll() ? payrollDecimals() : 0
  const sum = (f: (l: PayrollLine) => string | Decimal) =>
    lines.reduce((s, l) => s.plus(f(l)), new Decimal(0)).toFixed(decimals)
  const code = run.cash_account_id
    ? ((
        getDb()
          .prepare('SELECT code FROM chart_of_accounts WHERE id = ?')
          .get(run.cash_account_id) as { code: string } | undefined
      )?.code ?? null)
    : null
  return {
    id: run.id,
    period: run.period,
    status: run.status === 'posted' ? 'posted' : run.status === 'void' ? 'void' : 'draft',
    paidAt: run.paid_at,
    cashAccountCode: code,
    totals: {
      earnings: sum((l) => l.earnings),
      pph21: sum((l) => l.pph21),
      employeeBpjs: sum(
        (l) =>
          genericDeductions.get(l.id) ??
          new Decimal(l.kesEmployee).plus(l.jhtEmployee).plus(l.jpEmployee)
      ),
      employerBpjs: sum((l) => l.employerBpjs),
      otherDeduction: sum((l) => l.otherDeduction),
      loanDeduction: sum((l) => l.loanDeduction),
      netPay: sum((l) => l.netPay),
    },
    lines,
  }
}

export function listRuns(): Array<Omit<PayrollRun, 'lines'> & { employees: number }> {
  const ids = getDb()
    .prepare('SELECT id FROM payroll_runs ORDER BY period DESC, created_at DESC')
    .all() as Array<{
    id: string
  }>
  return ids.map(({ id }) => {
    const { lines, ...run } = getRun(id)
    return { ...run, employees: lines.length }
  })
}

/** Draft a run for a month with a line per active employee employed that month. */
export function createRun(input: { period: string }): PayrollRun {
  if (!PERIOD_RE.test(input.period)) {
    throw new PayrollError('PAYROLL_INVALID_INPUT', `invalid_period: ${input.period}`)
  }
  const db = getDb()
  const clash = db
    .prepare("SELECT 1 FROM payroll_runs WHERE period = ? AND status <> 'void'")
    .get(input.period)
  if (clash) throw new PayrollError('PAYROLL_CONFLICT', 'period_already_has_run')
  const start = periodStartUtc(input.period)
  const end = periodEndUtc(input.period) + 86_400
  const staff = listEmployees().filter(
    (e) =>
      e.isActive &&
      (e.joinDate === null || e.joinDate < end) &&
      (e.endDate === null || e.endDate >= start)
  )
  if (staff.length === 0) throw new PayrollError('PAYROLL_INVALID_INPUT', 'no_active_employees')
  const config = genericConfig(getPayrollConfig())
  const id = nanoid()
  const now = nowUtc()
  db.transaction(() => {
    db.prepare(
      "INSERT INTO payroll_runs (id, period, status, created_at, updated_at) VALUES (?, ?, 'draft', ?, ?)"
    ).run(id, input.period, now, now)
    const deductLeave = getHrConfig().unpaidLeavePayroll
    const stamp = db.prepare('UPDATE leave_requests SET payroll_run_id = ? WHERE id = ?')
    for (const e of staff) {
      const unpaid = deductLeave
        ? unpaidLeaveDue(e.id, input.period)
        : { days: '0', requestIds: [] }
      for (const requestId of unpaid.requestIds) stamp.run(id, requestId)
      const v: LineInputs = {
        ...payFor(e, input.period, unpaid.days, '0', config),
        overtime: '0',
        bonus: '0',
        thr: '0',
        otherDeduction: '0',
        loanDeduction: defaultLoanDeduction(e.id),
        unpaidDays: unpaid.days,
        leaveDays: '0',
        otWorkdayHours: '0',
        otWorkdayDays: '0',
        otRestdayHours: '0',
        otRestdayDays: '0',
      }
      writeLine(nanoid(), id, e, input.period, v, config, true)
    }
  })()
  return getRun(id)
}

function writeLine(
  lineId: string,
  runId: string,
  e: Employee,
  period: string,
  v: LineInputs,
  config: PayrollConfig,
  insert: boolean
): void {
  const { result, finalPeriod } = compute(e, period, v, config)
  const values = [
    e.ptkpStatus,
    v.salary,
    v.allowance,
    v.overtime,
    v.bonus,
    v.thr,
    v.otherDeduction,
    v.loanDeduction,
    v.unpaidDays,
    v.leaveDays,
    v.otWorkdayHours,
    v.otWorkdayDays,
    v.otRestdayHours,
    v.otRestdayDays,
    JSON.stringify(v.allowances),
    v.prorateDays,
    v.monthDays,
    finalPeriod ? 1 : 0,
    JSON.stringify(result),
  ]
  if (insert) {
    getDb()
      .prepare(
        `INSERT INTO payroll_lines (ptkp_status, salary, allowance, overtime, bonus, thr, other_deduction,
           loan_deduction, unpaid_days, leave_days, ot_workday_hours, ot_workday_days, ot_restday_hours,
           ot_restday_days, allowances_json, prorate_days, month_days, final_period, result_json,
           id, run_id, employee_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(...values, lineId, runId, e.id)
  } else {
    getDb()
      .prepare(
        `UPDATE payroll_lines SET ptkp_status = ?, salary = ?, allowance = ?, overtime = ?, bonus = ?, thr = ?,
           other_deduction = ?, loan_deduction = ?, unpaid_days = ?, leave_days = ?, ot_workday_hours = ?,
           ot_workday_days = ?, ot_restday_hours = ?, ot_restday_days = ?, allowances_json = ?,
           prorate_days = ?, month_days = ?, final_period = ?, result_json = ? WHERE id = ?`
      )
      .run(...values, lineId)
  }
}

export interface LineUpdate {
  lineId: string
  overtime?: string
  bonus?: string
  thr?: string
  otherDeduction?: string
  loanDeduction?: string
  unpaidDays?: string
  leaveDays?: string
  otWorkdayHours?: string
  otWorkdayDays?: string
  otRestdayHours?: string
  otRestdayDays?: string
}

/** Edit a draft line's variable pay, attendance and overtime, and recompute it. */
export function updateLine(input: LineUpdate): PayrollRun {
  const db = getDb()
  const row = db.prepare(`${LINE_SELECT} WHERE l.id = ?`).get(input.lineId) as LineRow | undefined
  if (!row) throw new PayrollError('PAYROLL_NOT_FOUND', `payroll_line_not_found: ${input.lineId}`)
  const run = readRun(row.run_id)
  if (run.status !== 'draft') throw new PayrollError('PAYROLL_CONFLICT', 'run_not_draft')
  const e = toEmployee(readEmployee(row.employee_id))
  const cur = inputsOf(row)
  const money = (k: keyof LineUpdate, field: string, prev: string) =>
    input[k] === undefined ? prev : amount(input[k] as string, field)
  const day = (k: keyof LineUpdate, field: string, prev: string, max = 31) =>
    input[k] === undefined ? prev : days(input[k] as string, field, max)
  const config = genericConfig(getPayrollConfig())
  const unpaidDays = day('unpaidDays', 'unpaid_days', cur.unpaidDays)
  const leaveDays = day('leaveDays', 'leave_days', cur.leaveDays)
  const next: LineInputs = {
    ...cur,
    // Days present change the per-day allowances.
    ...payFor(e, run.period, unpaidDays, leaveDays, config),
    overtime: money('overtime', 'overtime', cur.overtime),
    bonus: money('bonus', 'bonus', cur.bonus),
    thr: money('thr', 'thr', cur.thr),
    otherDeduction: money('otherDeduction', 'other_deduction', cur.otherDeduction),
    loanDeduction: money('loanDeduction', 'loan_deduction', cur.loanDeduction),
    unpaidDays,
    leaveDays,
    otWorkdayHours: day('otWorkdayHours', 'ot_workday_hours', cur.otWorkdayHours, 200),
    otWorkdayDays: day('otWorkdayDays', 'ot_workday_days', cur.otWorkdayDays),
    otRestdayHours: day('otRestdayHours', 'ot_restday_hours', cur.otRestdayHours, 200),
    otRestdayDays: day('otRestdayDays', 'ot_restday_days', cur.otRestdayDays),
  }
  writeLine(row.id, run.id, e, run.period, next, config, false)
  return getRun(run.id)
}

/**
 * THR (Permenaker 6/2016): one month's wage (salary + fixed allowances)
 * after 12 months of service, pro-rata (months / 12) from one month.
 * Sets it on every line of a draft run; it can still be edited.
 */
export function calculateThr(input: { runId: string }): PayrollRun {
  if (isGenericPayroll())
    throw new PayrollError('THR_NOT_AVAILABLE', 'THR applies only to companies in Indonesia')
  const run = readRun(input.runId)
  if (run.status !== 'draft') throw new PayrollError('PAYROLL_CONFLICT', 'run_not_draft')
  const end = periodEndUtc(run.period)
  const rows = getDb().prepare(`${LINE_SELECT} WHERE l.run_id = ?`).all(run.id) as LineRow[]
  const config = getPayrollConfig()
  getDb().transaction(() => {
    for (const r of rows) {
      const e = toEmployee(readEmployee(r.employee_id))
      let months = 12
      if (e.joinDate !== null) {
        const a = zonedParts(e.joinDate)
        const b = zonedParts(end)
        months = (b.year - a.year) * 12 + (b.month - a.month) - (b.day < a.day ? 1 : 0)
      }
      const thr =
        months < 1
          ? new Decimal(0)
          : fullWage(e).mul(Math.min(months, 12)).div(12).toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
      writeLine(r.id, run.id, e, run.period, { ...inputsOf(r), thr: thr.toFixed(0) }, config, false)
    }
  })()
  return getRun(run.id)
}

export function deleteRun(id: string): void {
  const run = readRun(id)
  if (run.status !== 'draft') throw new PayrollError('PAYROLL_CONFLICT', 'run_not_draft')
  const db = getDb()
  db.transaction(() => {
    db.prepare('UPDATE leave_requests SET payroll_run_id = NULL WHERE payroll_run_id = ?').run(id)
    db.prepare('DELETE FROM payroll_lines WHERE run_id = ?').run(id)
    db.prepare('DELETE FROM payroll_runs WHERE id = ?').run(id)
  })()
}

/** Post and pay a draft run from a cash / bank account. */
export function postRun(input: { runId: string; cashAccountCode: string }): PayrollRun {
  const run = getRun(input.runId)
  if (run.status !== 'draft') throw new PayrollError('PAYROLL_CONFLICT', 'run_not_draft')
  const cashId = cashAccountIdForCode(input.cashAccountCode)
  if (!cashId)
    throw new PayrollError(
      'PAYROLL_INVALID_INPUT',
      `invalid_cash_account: ${input.cashAccountCode}`
    )
  const t = run.totals
  const pph = new Decimal(t.pph21)
  const bpjs = new Decimal(t.employeeBpjs).plus(t.employerBpjs)
  const ts = periodEndUtc(run.period)
  const line = (accountId: string, debit: Decimal, credit: Decimal) => ({
    accountId,
    debit: debit.toFixed(4),
    credit: credit.toFixed(4),
    currencyCode: baseCurrency(),
  })
  const zero = new Decimal(0)
  const acc = (code: string) => requireSystemAccount(code)
  const lines = [
    line(acc(PAYROLL_ACCOUNT_CODES.salary), new Decimal(t.earnings), zero),
    line(acc(PAYROLL_ACCOUNT_CODES.employerBpjs), new Decimal(t.employerBpjs), zero),
    line(cashId, zero, new Decimal(t.netPay)),
    // A December over-withholding refund debits the PPh 21 payable.
    pph.gte(0)
      ? line(acc(PAYROLL_ACCOUNT_CODES.pph21), zero, pph)
      : line(acc(PAYROLL_ACCOUNT_CODES.pph21), pph.abs(), zero),
    line(acc(PAYROLL_ACCOUNT_CODES.bpjs), zero, bpjs),
    // Other deductions and kasbon instalments repay employee advances.
    line(
      acc(PAYROLL_ACCOUNT_CODES.advances),
      zero,
      new Decimal(t.otherDeduction).plus(t.loanDeduction)
    ),
  ].filter((l) => l.debit !== '0.0000' || l.credit !== '0.0000')
  const db = getDb()
  db.transaction(() => {
    postJournalEntry({
      tsUtc: ts,
      memo: `Payroll ${run.period}`,
      refType: 'payroll_run',
      refId: run.id,
      postedByUserId: getCurrentActorUserId(),
      lines,
    })
    db.prepare(
      "UPDATE payroll_runs SET status = 'posted', paid_at = ?, cash_account_id = ?, updated_at = ? WHERE id = ? AND status = 'draft'"
    ).run(ts, cashId, nowUtc(), run.id)
  })()
  const after = getRun(run.id)
  audit({
    entity: 'payroll_run',
    entityId: run.id,
    action: 'update',
    after: { ...after, lines: undefined },
  })
  return after
}

/** Void a posted run: reverses its entry on the same date. */
export function voidRun(id: string): PayrollRun {
  const run = readRun(id)
  if (run.status !== 'posted') throw new PayrollError('PAYROLL_CONFLICT', 'run_not_posted')
  const later = getDb()
    .prepare(
      "SELECT 1 FROM payroll_runs WHERE status = 'posted' AND period > ? AND substr(period, 1, 4) = substr(?, 1, 4)"
    )
    .get(run.period, run.period)
  if (later) throw new PayrollError('PAYROLL_CONFLICT', 'later_run_posted')
  const db = getDb()
  db.transaction(() => {
    reverseSystemEntries({
      refType: 'payroll_run',
      refId: id,
      tsUtc: periodEndUtc(run.period),
      memo: `Void payroll ${run.period}`,
      postedByUserId: getCurrentActorUserId(),
    })
    db.prepare("UPDATE payroll_runs SET status = 'void', updated_at = ? WHERE id = ?").run(
      nowUtc(),
      id
    )
    db.prepare('UPDATE leave_requests SET payroll_run_id = NULL WHERE payroll_run_id = ?').run(id)
  })()
  return getRun(id)
}
