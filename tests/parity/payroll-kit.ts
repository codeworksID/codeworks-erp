/**
 * Parity kit for the payroll add-on (payroll.test.ts, payroll-corners.test.ts).
 *
 * Builders for the exact envelopes `src/main/payroll/service.ts` answers,
 * in its key order, plus ledger and table readers. Nothing here reads the
 * clock: every instant is computed from fixed calendar values.
 */
import { expect } from 'vitest'
import type { Backend, Envelope } from './harness'

export const NANOID = /^[A-Za-z0-9_-]{21}$/
export const GUEST_WINDOW = 3

export const PAYROLL_CHANNELS = [
  'payroll:listEmployees',
  'payroll:createEmployee',
  'payroll:updateEmployee',
  'payroll:listRuns',
  'payroll:getRun',
  'payroll:createRun',
  'payroll:updateLine',
  'payroll:deleteRun',
  'payroll:postRun',
  'payroll:voidRun',
  'payroll:calculateThr',
  'payroll:listLoans',
  'payroll:createLoan',
  'payroll:voidLoan',
  'payroll:getConfig',
  'payroll:setConfig',
] as const

/** A payload each channel accepts (schema-valid; the ids need not exist). */
export const VALID_PAYLOADS: Record<(typeof PAYROLL_CHANNELS)[number], unknown> = {
  'payroll:listEmployees': {},
  'payroll:createEmployee': { name: 'Guard', ptkpStatus: 'TK/0', baseSalary: '1000000' },
  'payroll:updateEmployee': { id: 'emp-x', name: 'Guard' },
  'payroll:listRuns': {},
  'payroll:getRun': { id: 'run-x' },
  'payroll:createRun': { period: '2027-01' },
  'payroll:updateLine': { lineId: 'line-x', bonus: '1' },
  'payroll:deleteRun': { id: 'run-x' },
  'payroll:postRun': { runId: 'run-x', cashAccountCode: '1100' },
  'payroll:voidRun': { id: 'run-x' },
  'payroll:calculateThr': { runId: 'run-x' },
  'payroll:listLoans': {},
  'payroll:createLoan': {
    employeeId: 'emp-x',
    date: 1_800_000_000,
    amount: '1000',
    installment: '100',
    cashAccountCode: '1100',
  },
  'payroll:voidLoan': { id: 'loan-x' },
  'payroll:getConfig': {},
  'payroll:setConfig': { jkk: '0.24' },
}

export function guard(res: Envelope): { ok: unknown; code: unknown } {
  return { ok: res.ok, code: res.code }
}

/** Noon Jakarta on the last day of a month (`periodEndUtc`), month 1-based. */
export function periodEnd(year: number, month: number): number {
  return Math.floor(Date.UTC(year, month, 0, 5) / 1000)
}

/** An instant given as a Jakarta (UTC+7) wall-clock time, month 1-based. */
export function jakarta(year: number, month: number, day: number, hour = 12, minute = 0): number {
  return Math.floor(Date.UTC(year, month - 1, day, hour - 7, minute) / 1000)
}

/** Local midnight (the period-lock cutoff uses local time). */
export function localMidnight(year: number, month: number, day: number): number {
  return Math.floor(new Date(year, month - 1, day).getTime() / 1000)
}

export function payrollError(code: string, message: string): Envelope {
  return { ok: false, code, message }
}

// ── Employees ─────────────────────────────────────────────────────────────

export interface AllowanceShape {
  name: string
  amount: string
  kind: 'fixed' | 'daily'
}

export interface EmployeeShape {
  id: string
  code: string
  name: string
  nik: string | null
  npwp: string | null
  ptkpStatus: string
  position: string | null
  joinDate: number | null
  endDate: number | null
  baseSalary: string
  fixedAllowance: string
  bpjsKesehatan: boolean
  bpjsKetenagakerjaan: boolean
  bankName: string | null
  bankAccount: string | null
  isActive: boolean
  overtimeEligible: boolean
  annualLeave: string
  allowances: AllowanceShape[]
  leaveTaken: string
  loanOutstanding: string
}

export const EMPLOYEE_KEYS = [
  'id',
  'code',
  'name',
  'nik',
  'npwp',
  'ptkpStatus',
  'position',
  'joinDate',
  'endDate',
  'baseSalary',
  'fixedAllowance',
  'bpjsKesehatan',
  'bpjsKetenagakerjaan',
  'bankName',
  'bankAccount',
  'isActive',
  'overtimeEligible',
  'annualLeave',
  'allowances',
  'leaveTaken',
  'loanOutstanding',
]

/** An employee envelope with the service defaults, in the service's key order. */
export function employee(
  p: Partial<EmployeeShape> & Pick<EmployeeShape, 'id' | 'code' | 'name'>
): EmployeeShape {
  return {
    id: p.id,
    code: p.code,
    name: p.name,
    nik: p.nik ?? null,
    npwp: p.npwp ?? null,
    ptkpStatus: p.ptkpStatus ?? 'TK/0',
    position: p.position ?? null,
    joinDate: p.joinDate ?? null,
    endDate: p.endDate ?? null,
    baseSalary: p.baseSalary ?? '0',
    fixedAllowance: p.fixedAllowance ?? '0',
    bpjsKesehatan: p.bpjsKesehatan ?? true,
    bpjsKetenagakerjaan: p.bpjsKetenagakerjaan ?? true,
    bankName: p.bankName ?? null,
    bankAccount: p.bankAccount ?? null,
    isActive: p.isActive ?? true,
    overtimeEligible: p.overtimeEligible ?? true,
    annualLeave: p.annualLeave ?? '12',
    allowances: p.allowances ?? [],
    leaveTaken: p.leaveTaken ?? '0.0',
    loanOutstanding: p.loanOutstanding ?? '0',
  }
}

// ── Run lines ─────────────────────────────────────────────────────────────

export interface PaidAllowanceShape {
  name: string
  kind: 'fixed' | 'daily'
  rate: string
  amount: string
}

export interface LineShape {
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
  taxableGross: string
  terCategory: 'A' | 'B' | 'C'
  terRate: number | null
  pph21: string
  netPay: string
  employerBpjs: string
  salary: string
  allowance: string
  allowances: PaidAllowanceShape[]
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
  id: string
  employeeId: string
  employeeCode: string
  employeeName: string
  ptkpStatus: string
  overtimeEligible: boolean
  leaveBalance: string
  finalPeriod: boolean
}

export const LINE_KEYS = [
  'earnings',
  'overtimePay',
  'dailyAllowance',
  'unpaidDeduction',
  'kesEmployer',
  'kesEmployee',
  'jhtEmployer',
  'jhtEmployee',
  'jpEmployer',
  'jpEmployee',
  'jkk',
  'jkm',
  'taxableGross',
  'terCategory',
  'terRate',
  'pph21',
  'netPay',
  'employerBpjs',
  'salary',
  'allowance',
  'allowances',
  'overtime',
  'bonus',
  'thr',
  'otherDeduction',
  'loanDeduction',
  'unpaidDays',
  'leaveDays',
  'otWorkdayHours',
  'otWorkdayDays',
  'otRestdayHours',
  'otRestdayDays',
  'prorateDays',
  'monthDays',
  'id',
  'employeeId',
  'employeeCode',
  'employeeName',
  'ptkpStatus',
  'overtimeEligible',
  'leaveBalance',
  'finalPeriod',
]

/** A run line with zero defaults, in the order `getRun` builds it. */
export function line(
  p: Partial<LineShape> &
    Pick<LineShape, 'id' | 'employeeId' | 'employeeCode' | 'employeeName'> & {
      salary: string
    }
): LineShape {
  return {
    earnings: p.earnings ?? p.salary,
    overtimePay: p.overtimePay ?? '0',
    dailyAllowance: p.dailyAllowance ?? '0',
    unpaidDeduction: p.unpaidDeduction ?? '0',
    kesEmployer: p.kesEmployer ?? '0',
    kesEmployee: p.kesEmployee ?? '0',
    jhtEmployer: p.jhtEmployer ?? '0',
    jhtEmployee: p.jhtEmployee ?? '0',
    jpEmployer: p.jpEmployer ?? '0',
    jpEmployee: p.jpEmployee ?? '0',
    jkk: p.jkk ?? '0',
    jkm: p.jkm ?? '0',
    taxableGross: p.taxableGross ?? p.earnings ?? p.salary,
    terCategory: p.terCategory ?? 'A',
    terRate: p.terRate === undefined ? 0 : p.terRate,
    pph21: p.pph21 ?? '0',
    netPay: p.netPay ?? p.earnings ?? p.salary,
    employerBpjs: p.employerBpjs ?? '0',
    salary: p.salary,
    allowance: p.allowance ?? '0',
    allowances: p.allowances ?? [],
    overtime: p.overtime ?? '0',
    bonus: p.bonus ?? '0',
    thr: p.thr ?? '0',
    otherDeduction: p.otherDeduction ?? '0',
    loanDeduction: p.loanDeduction ?? '0',
    unpaidDays: p.unpaidDays ?? '0',
    leaveDays: p.leaveDays ?? '0',
    otWorkdayHours: p.otWorkdayHours ?? '0',
    otWorkdayDays: p.otWorkdayDays ?? '0',
    otRestdayHours: p.otRestdayHours ?? '0',
    otRestdayDays: p.otRestdayDays ?? '0',
    prorateDays: p.prorateDays ?? null,
    monthDays: p.monthDays ?? null,
    id: p.id,
    employeeId: p.employeeId,
    employeeCode: p.employeeCode,
    employeeName: p.employeeName,
    ptkpStatus: p.ptkpStatus ?? 'TK/0',
    overtimeEligible: p.overtimeEligible ?? true,
    leaveBalance: p.leaveBalance ?? '12.0',
    finalPeriod: p.finalPeriod ?? false,
  }
}

export interface Totals {
  earnings: string
  pph21: string
  employeeBpjs: string
  employerBpjs: string
  otherDeduction: string
  loanDeduction: string
  netPay: string
}

// ── Database readers ──────────────────────────────────────────────────────

export interface LedgerRow {
  ts: number
  memo: string
  refType: string | null
  refId: string | null
  postedBy: string | null
  code: string
  debit: string
  credit: string
  currency: string
}

/** Every journal line, entry by entry, in insertion order. */
export function ledger(backend: Backend): Promise<LedgerRow[]> {
  return backend.sql<LedgerRow>(
    `SELECT e.ts_utc AS ts, e.memo, e.ref_type AS refType, e.ref_id AS refId,
            e.posted_by_user_id AS postedBy, a.code, l.debit, l.credit, l.currency_code AS currency
       FROM journal_entry_lines l
       JOIN journal_entries e ON e.id = l.journal_entry_id
       JOIN chart_of_accounts a ON a.id = l.account_id
      ORDER BY e.rowid, l.rowid`
  )
}

export interface AuditRow {
  actor: string | null
  entity: string
  entityId: string
  action: string
  before: string | null
  after: string | null
  ts: number
}

export function auditOf(backend: Backend, entity: string): Promise<AuditRow[]> {
  return backend.sql<AuditRow>(
    `SELECT actor_user_id AS actor, entity, entity_id AS entityId, action,
            before_json AS before, after_json AS after, ts_utc AS ts
       FROM audit_log WHERE entity = ? ORDER BY rowid`,
    [entity]
  )
}

/** Row counts of every table payroll writes, to prove a refusal wrote nothing. */
export async function snapshot(backend: Backend): Promise<Record<string, unknown>> {
  const n = async (q: string) => (await backend.sql<{ n: number }>(q))[0]?.n
  return {
    employees: await n('SELECT COUNT(*) AS n FROM employees'),
    employeesUpdated: await n('SELECT COALESCE(MAX(updated_at), 0) AS n FROM employees'),
    allowances: await n('SELECT COUNT(*) AS n FROM employee_allowances'),
    loans: await n('SELECT COUNT(*) AS n FROM employee_loans'),
    loansVoided: await n('SELECT COUNT(*) AS n FROM employee_loans WHERE voided_at IS NOT NULL'),
    runs: await n('SELECT COUNT(*) AS n FROM payroll_runs'),
    runStatuses: (
      await backend.sql<{ s: string }>(
        "SELECT COALESCE(group_concat(status, ','), '') AS s FROM (SELECT status FROM payroll_runs ORDER BY period, created_at)"
      )
    )[0]?.s,
    lines: await n('SELECT COUNT(*) AS n FROM payroll_lines'),
    lineResults: (
      await backend.sql<{ s: string }>(
        "SELECT COALESCE(group_concat(result_json, '|'), '') AS s FROM (SELECT result_json FROM payroll_lines ORDER BY id)"
      )
    )[0]?.s,
    journal: await n('SELECT COUNT(*) AS n FROM journal_entries'),
    journalLines: await n('SELECT COUNT(*) AS n FROM journal_entry_lines'),
    audit: await n('SELECT COUNT(*) AS n FROM audit_log'),
    config: (
      await backend.sql<{ s: string | null }>(
        "SELECT (SELECT value FROM settings WHERE key = 'payroll.config') AS s"
      )
    )[0]?.s,
  }
}

/** The single id-bearing field of an ok envelope, or a failing expectation. */
export function okField<T>(res: Envelope, field: string): T {
  expect(res.ok, JSON.stringify(res).slice(0, 400)).toBe(true)
  return res[field] as T
}
