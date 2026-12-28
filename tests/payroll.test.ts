/**
 * Payroll (add-on): employees, runs, posting, December true-up, void.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { seedChartOfAccounts } from '../src/main/accounting/service'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { policyFor } from '../src/main/auth/ipc-policy'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import {
  createEmployee,
  createRun,
  getRun,
  postRun,
  setPayrollConfig,
  updateLine,
  voidRun,
} from '../src/main/payroll/service'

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

describe('payroll', () => {
  it('drafts, edits, posts and pays a month', () => {
    const budi = createEmployee({
      name: 'Budi',
      ptkpStatus: 'TK/0',
      baseSalary: '10000000',
      bpjsKesehatan: false,
      bpjsKetenagakerjaan: false,
    })
    createEmployee({
      name: 'Sari',
      ptkpStatus: 'K/1',
      baseSalary: '6000000',
      fixedAllowance: '500000',
    })
    const run = createRun({ period: '2026-03' })
    expect(run.lines).toHaveLength(2)
    expect(() => createRun({ period: '2026-03' })).toThrow(/period_already_has_run/)

    const line = run.lines.find((l) => l.employeeId === budi.id)
    const edited = updateLine({
      lineId: line?.id ?? '',
      overtime: '500000',
      otherDeduction: '250000',
    })
    const b = edited.lines.find((l) => l.employeeId === budi.id)
    // 10.5m → TER A 2.5% = 262,500; net = 10.5m − 262,500 − 250,000.
    expect(b).toMatchObject({
      earnings: '10500000',
      terRate: 2.5,
      pph21: '262500',
      netPay: '9987500',
    })

    const posted = postRun({ runId: run.id, cashAccountCode: '1110' })
    expect(posted.status).toBe('posted')
    const t = posted.totals
    expect(balance('5200')).toBe(Number(t.earnings))
    expect(balance('5210')).toBe(Number(t.employerBpjs))
    expect(balance('1110')).toBe(-Number(t.netPay))
    expect(balance('2310')).toBe(-Number(t.pph21))
    expect(balance('2320')).toBe(-(Number(t.employeeBpjs) + Number(t.employerBpjs)))
    expect(balance('1250')).toBe(-250000)
    expect(() => updateLine({ lineId: line?.id ?? '', bonus: '1' })).toThrow(/run_not_draft/)
  })

  it('December trues up the year with Pasal 17', () => {
    const e = createEmployee({
      name: 'Andi',
      ptkpStatus: 'TK/0',
      baseSalary: '10000000',
      bpjsKesehatan: false,
      bpjsKetenagakerjaan: false,
    })
    for (let m = 1; m <= 11; m++) {
      const run = createRun({ period: `2026-${String(m).padStart(2, '0')}` })
      expect(run.lines[0]?.pph21).toBe('200000')
      postRun({ runId: run.id, cashAccountCode: '1110' })
    }
    const dec = createRun({ period: '2026-12' })
    const line = dec.lines.find((l) => l.employeeId === e.id)
    // Annual 120m − 6m − 54m PTKP = 60m → 3,000,000; 2,200,000 withheld so far.
    expect(line).toMatchObject({ finalPeriod: true, terRate: null, pph21: '800000' })
  })

  it('voids only the latest posted run of the year; config overrides BPJS caps', () => {
    createEmployee({ name: 'Rina', ptkpStatus: 'TK/0', baseSalary: '20000000' })
    setPayrollConfig({ kesCap: '15000000' })
    const jan = createRun({ period: '2026-01' })
    // Kesehatan on the raised 15m cap: 4% = 600,000.
    expect(jan.lines[0]?.kesEmployer).toBe('600000')
    postRun({ runId: jan.id, cashAccountCode: '1110' })
    const feb = createRun({ period: '2026-02' })
    postRun({ runId: feb.id, cashAccountCode: '1110' })
    expect(() => voidRun(jan.id)).toThrow(/later_run_posted/)
    expect(voidRun(feb.id).status).toBe('void')
    expect(getRun(feb.id).status).toBe('void')
    expect(balance('1110')).toBe(-Number(jan.totals.netPay))
  })

  it('payroll: channels need an admin', () => {
    expect(policyFor('payroll:getRun')).toBe('admin')
    expect(policyFor('payroll:listEmployees')).toBe('admin')
  })
})
