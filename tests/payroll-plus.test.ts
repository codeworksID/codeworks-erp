/**
 * Payroll extras: overtime by Kepmenaker 102/2004, named allowances
 * (fixed / per day present), unpaid days, paid leave balance, pro-rata
 * for joiners, THR by months of service, and kasbon with instalments.
 */
import { resolve } from 'node:path'
import Decimal from 'decimal.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { seedChartOfAccounts } from '../src/main/accounting/service'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import {
  calculateThr,
  createEmployee,
  createLoan,
  createRun,
  getRun,
  listEmployees,
  listLoans,
  postRun,
  updateLine,
  voidLoan,
} from '../src/main/payroll/service'
import { overtimePay } from '../src/main/payroll/tax'

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
})

afterEach(() => {
  flushSync()
  resetAuditWriterForTests()
  closeDb()
})

function balance(code: string): number {
  const row = getDb()
    .prepare(
      `SELECT SUM(CAST(l.debit AS REAL) - CAST(l.credit AS REAL)) AS b
       FROM journal_entry_lines l JOIN chart_of_accounts a ON a.id = l.account_id
       JOIN journal_entries e ON e.id = l.journal_entry_id
       WHERE a.code = ? AND e.deleted_at IS NULL`
    )
    .get(code) as { b: number | null }
  return Math.round(row.b ?? 0)
}

/** Noon Jakarta on a date. */
const day = (y: number, m: number, d: number) => Math.floor(Date.UTC(y, m - 1, d, 5) / 1000)

describe('overtime (Kepmenaker 102/2004)', () => {
  it('workday: first hour of each day 1.5×, then 2×; rest day: 8h 2×, 9th 3×, then 4×', () => {
    // Wage 3,460,000 / 173 = 20,000 an hour.
    const wage = new Decimal(3_460_000)
    const base = { wage, divisor: '173', restdayHours: '0', restdayDays: '0' }
    // 5 hours over 2 days: 2 × 1.5 + 3 × 2 = 9 → 180,000.
    expect(overtimePay({ ...base, workdayHours: '5', workdayDays: '2' }).toNumber()).toBe(180000)
    // 10 hours on one rest day: 8 × 2 + 1 × 3 + 1 × 4 = 23 → 460,000.
    expect(
      overtimePay({
        wage,
        divisor: '173',
        workdayHours: '0',
        workdayDays: '0',
        restdayHours: '10',
        restdayDays: '1',
      }).toNumber()
    ).toBe(460000)
  })
})

describe('payroll extras', () => {
  it('named allowances, unpaid days, overtime on the run line', () => {
    const e = createEmployee({
      name: 'Budi',
      ptkpStatus: 'TK/0',
      baseSalary: '4200000',
      bpjsKesehatan: false,
      bpjsKetenagakerjaan: false,
      allowances: [
        { name: 'Jabatan', amount: '420000', kind: 'fixed' },
        { name: 'Makan', amount: '25000', kind: 'daily' },
      ],
    })
    expect(e.allowances).toHaveLength(2)
    const run = createRun({ period: '2026-03' })
    const line = run.lines[0]
    // 21 working days present → Makan 525,000.
    expect(line).toMatchObject({ allowance: '420000', dailyAllowance: '525000' })

    // Wage 4,620,000; 2 unpaid days → 4,620,000 / 21 × 2 = 440,000; Makan for 19 days.
    // Overtime: 4,620,000 / 173 an hour × (1 × 1.5 + 2 × 2) on one workday.
    const edited = updateLine({
      lineId: line?.id ?? '',
      unpaidDays: '2',
      otWorkdayHours: '3',
      otWorkdayDays: '1',
    }).lines[0]
    const hourly = new Decimal(4_620_000).div(173)
    expect(edited).toMatchObject({
      unpaidDeduction: '440000',
      dailyAllowance: '475000',
      overtimePay: hourly.mul(5.5).toDecimalPlaces(0).toFixed(0),
    })
    const earnings =
      4_200_000 + 420_000 + 475_000 + hourly.mul(5.5).toDecimalPlaces(0).toNumber() - 440_000
    expect(Number(edited?.earnings)).toBe(earnings)
  })

  it('no paid overtime for staff it does not apply to', () => {
    createEmployee({
      name: 'Manajer',
      ptkpStatus: 'TK/0',
      baseSalary: '15000000',
      overtimeEligible: false,
    })
    const run = createRun({ period: '2026-03' })
    const l = updateLine({
      lineId: run.lines[0]?.id ?? '',
      otWorkdayHours: '10',
      otWorkdayDays: '5',
    })
    expect(l.lines[0]?.overtimePay).toBe('0')
  })

  it('pro-rata for a mid-month joiner; THR by months of service', () => {
    createEmployee({
      name: 'Baru',
      ptkpStatus: 'TK/0',
      baseSalary: '6000000',
      joinDate: day(2026, 4, 15),
      bpjsKesehatan: false,
      bpjsKetenagakerjaan: false,
    })
    // April has 30 days; employed 15th–30th = 16 days → 3,200,000.
    const apr = createRun({ period: '2026-04' })
    expect(apr.lines[0]).toMatchObject({ salary: '3200000', prorateDays: 16, monthDays: 30 })
    // 15 Apr → 31 Oct is 6 full months of service → 6,000,000 × 6/12.
    const oct = calculateThr({ runId: createRun({ period: '2026-10' }).id })
    expect(oct.lines[0]?.thr).toBe('3000000')
  })

  it('kasbon: paid out from cash, an instalment deducted each month until repaid', () => {
    const e = createEmployee({
      name: 'Sari',
      ptkpStatus: 'TK/0',
      baseSalary: '5000000',
      bpjsKesehatan: false,
      bpjsKetenagakerjaan: false,
    })
    const loan = createLoan({
      employeeId: e.id,
      date: day(2026, 2, 10),
      amount: '2500000',
      installment: '1000000',
      note: 'Biaya sekolah',
      cashAccountCode: '1100',
    })
    expect(balance('1250')).toBe(2500000)
    const mar = createRun({ period: '2026-03' })
    expect(mar.lines[0]?.loanDeduction).toBe('1000000')
    postRun({ runId: mar.id, cashAccountCode: '1110' })
    expect(balance('1250')).toBe(1500000)
    expect(listEmployees()[0]?.loanOutstanding).toBe('1500000')
    expect(() => voidLoan(loan.id)).toThrow(/partly_repaid/)

    postRun({ runId: createRun({ period: '2026-04' }).id, cashAccountCode: '1110' })
    // Last instalment is only what is left.
    const may = createRun({ period: '2026-05' })
    expect(may.lines[0]?.loanDeduction).toBe('500000')
    postRun({ runId: may.id, cashAccountCode: '1110' })
    expect(listLoans(e.id)[0]).toMatchObject({ repaid: '2500000', outstanding: '0' })
    expect(createRun({ period: '2026-06' }).lines[0]?.loanDeduction).toBe('0')
  })

  it('paid leave counts against the yearly entitlement', () => {
    createEmployee({ name: 'Rina', ptkpStatus: 'TK/0', baseSalary: '5000000' })
    const jan = createRun({ period: '2026-01' })
    expect(jan.lines[0]?.leaveBalance).toBe('12.0')
    updateLine({ lineId: jan.lines[0]?.id ?? '', leaveDays: '3' })
    postRun({ runId: jan.id, cashAccountCode: '1110' })
    expect(getRun(createRun({ period: '2026-02' }).id).lines[0]?.leaveBalance).toBe('9.0')
  })
})
