/**
 * Parity — payroll (payroll:*): employees, kasbon loans, the
 * BPJS / PPh 21 configuration and the monthly run life cycle.
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Covered here:
 *   - createEmployee / updateEmployee / listEmployees: codes, text cleanup,
 *     whole-rupiah rounding, allowances, audit rows, every error;
 *   - getConfig / setConfig: defaults, merge, the settings row and audit,
 *     a stored value that no longer parses;
 *   - createLoan / voidLoan / listLoans: the 1250 / cash entry, oldest-first
 *     repayment from posted runs, the void reversal, ties and filters;
 *   - createRun / getRun / updateLine / postRun / voidRun / deleteRun /
 *     listRuns / calculateThr: exact lines and totals, the six-account
 *     posting, the reversal, every conflict, the period lock, ordering;
 *   - request validation for all 16 channels, and the IPC guard: no
 *     session, staff.
 *
 * Tax brackets, the December true-up, pro-rata, overtime and THR months
 * are in payroll-corners.test.ts.
 *
 * Payroll is admin-only and no record has an owner: the "IDOR" checks are
 * that a staff user reaches nothing and a second administrator may act on
 * records another administrator created.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ADMIN_WINDOW, DAY, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, type Envelope, login, T0 } from './harness'
import { startWithHost } from './host-kit'
import {
  auditOf,
  EMPLOYEE_KEYS,
  type EmployeeShape,
  employee,
  GUEST_WINDOW,
  guard,
  LINE_KEYS,
  type LineShape,
  ledger,
  line,
  localMidnight,
  NANOID,
  okField,
  PAYROLL_CHANNELS,
  payrollError,
  periodEnd,
  snapshot,
  type Totals,
  VALID_PAYLOADS,
} from './payroll-kit'

vi.mock('electron', async () => (await import('./host-kit')).hostElectronMock('payroll'))

const LABEL = 'payroll'
/** 2027-01-10T08:00:00Z. */
const LOAN_DATE = T0 - 5 * DAY
const PE_JAN = periodEnd(2027, 1)
const PE_FEB = periodEnd(2027, 2)
const PE_DEC26 = periodEnd(2026, 12)

const DEFAULT_CONFIG = {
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

/** Budi: TK/0, Rp8.000.000 + Rp500.000 other + Transport 300.000 fixed + Makan 50.000 daily. */
const BUDI_INPUT = {
  name: '  Budi Santoso  ',
  nik: ' 3171234567890001 ',
  npwp: '12.345.678.9-012.000',
  ptkpStatus: 'TK/0',
  position: 'Staf Gudang',
  baseSalary: '7999999.5',
  fixedAllowance: '500000',
  bankName: 'BCA',
  bankAccount: '1234567890',
  allowances: [
    { name: ' Transport ', amount: '300000', kind: 'fixed' },
    { name: 'Makan', amount: '50000', kind: 'daily' },
  ],
}

/** Ani: K/3, Rp15.000.000, no BPJS Kesehatan, no overtime (JP base capped). */
const ANI_INPUT = {
  name: 'Ani Wijaya',
  ptkpStatus: 'K/3',
  baseSalary: '15000000',
  bpjsKesehatan: false,
  overtimeEligible: false,
  annualLeave: '14.5',
}

describe.each(BACKENDS)('payroll ($name backend)', (backend) => {
  let rootId = ''

  beforeEach(async () => {
    await startWithHost(backend, LABEL)
    await backend.setNow(T0)
    ;({ rootId } = await signInBoth(backend))
  })

  afterEach(async () => {
    await backend.stop()
  })

  // ── helpers ──────────────────────────────────────────────────────────────

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  async function createEmployee(input: Record<string, unknown>): Promise<EmployeeShape> {
    return okField<EmployeeShape>(await call('payroll:createEmployee', input), 'employee')
  }

  async function createRun(period: string): Promise<RunShape> {
    return okField<RunShape>(await call('payroll:createRun', { period }), 'run')
  }

  async function accountId(code: string): Promise<string> {
    const rows = await backend.sql<{ id: string }>(
      'SELECT id FROM chart_of_accounts WHERE code = ?',
      [code]
    )
    const id = rows[0]?.id
    if (!id) throw new Error(`no account ${code}`)
    return id
  }

  interface RunShape {
    id: string
    period: string
    status: string
    paidAt: number | null
    cashAccountCode: string | null
    totals: Totals
    lines: LineShape[]
  }

  function budi(id: string, over: Partial<EmployeeShape> = {}): EmployeeShape {
    return employee({
      id,
      code: 'EMP-0001',
      name: 'Budi Santoso',
      nik: '3171234567890001',
      npwp: '12.345.678.9-012.000',
      position: 'Staf Gudang',
      baseSalary: '8000000',
      fixedAllowance: '500000',
      bankName: 'BCA',
      bankAccount: '1234567890',
      allowances: [
        { name: 'Transport', amount: '300000', kind: 'fixed' },
        { name: 'Makan', amount: '50000', kind: 'daily' },
      ],
      ...over,
    })
  }

  function ani(id: string, over: Partial<EmployeeShape> = {}): EmployeeShape {
    return employee({
      id,
      code: 'EMP-0002',
      name: 'Ani Wijaya',
      ptkpStatus: 'K/3',
      baseSalary: '15000000',
      bpjsKesehatan: false,
      overtimeEligible: false,
      annualLeave: '14.5',
      ...over,
    })
  }

  const BUDI_PAID = [
    { name: 'Transport', kind: 'fixed' as const, rate: '300000', amount: '300000' },
    { name: 'Makan', kind: 'daily' as const, rate: '50000', amount: '1050000' },
  ]

  /** Budi's January line with no edits (and an optional kasbon instalment). */
  function budiLine(ids: { id: string; employeeId: string }, loan = '0'): LineShape {
    return line({
      ...ids,
      employeeCode: 'EMP-0001',
      employeeName: 'Budi Santoso',
      salary: '8000000',
      allowance: '800000',
      allowances: BUDI_PAID,
      dailyAllowance: '1050000',
      earnings: '9850000',
      kesEmployer: '352000',
      kesEmployee: '88000',
      jhtEmployer: '325600',
      jhtEmployee: '176000',
      jpEmployer: '176000',
      jpEmployee: '88000',
      jkk: '21120',
      jkm: '26400',
      taxableGross: '10249520',
      terRate: 2.25,
      pph21: '230614',
      netPay: String(9267386 - Number(loan)),
      employerBpjs: '901120',
      loanDeduction: loan,
    })
  }

  /** Ani's January line: no Kesehatan, JP on the 10.547.400 cap, TER C 5%. */
  function aniLine(ids: { id: string; employeeId: string }): LineShape {
    return line({
      ...ids,
      employeeCode: 'EMP-0002',
      employeeName: 'Ani Wijaya',
      ptkpStatus: 'K/3',
      overtimeEligible: false,
      salary: '15000000',
      jhtEmployer: '555000',
      jhtEmployee: '300000',
      jpEmployer: '210948',
      jpEmployee: '105474',
      jkk: '36000',
      jkm: '45000',
      taxableGross: '15081000',
      terCategory: 'C',
      terRate: 5,
      pph21: '754050',
      netPay: '13840476',
      employerBpjs: '846948',
      leaveBalance: '14.5',
    })
  }

  /** Budi and Ani, a kasbon for Budi (3.000.000 at 1.000.000 a month), January drafted. */
  async function januaryDraft(): Promise<{
    budiId: string
    aniId: string
    loanId: string
    run: RunShape
  }> {
    const b = await createEmployee(BUDI_INPUT)
    const a = await createEmployee(ANI_INPUT)
    const loan = okField<{ id: string }>(
      await call('payroll:createLoan', {
        employeeId: b.id,
        date: LOAN_DATE,
        amount: '3000000',
        installment: '1000000',
        note: 'Beli motor',
        cashAccountCode: '1100',
      }),
      'loan'
    )
    const run = await createRun('2027-01')
    return { budiId: b.id, aniId: a.id, loanId: loan.id, run }
  }

  function lineIds(run: RunShape): Array<{ id: string; employeeId: string }> {
    return run.lines.map((l) => ({ id: l.id, employeeId: l.employeeId }))
  }

  // ── employees ────────────────────────────────────────────────────────────

  describe('payroll:createEmployee / listEmployees', () => {
    it('creates EMP-0001 with trimmed text, half-up whole rupiah, allowances and an audit row', async () => {
      const res = await call('payroll:createEmployee', BUDI_INPUT)
      const created = okField<EmployeeShape>(res, 'employee')
      expect(Object.keys(res)).toEqual(['ok', 'employee'])
      expect(created.id).toMatch(NANOID)
      expect(res).toEqual({ ok: true, employee: budi(created.id) })
      expect(Object.keys(created)).toEqual(EMPLOYEE_KEYS)
      expect(Object.keys(created.allowances[0] ?? {})).toEqual(['name', 'amount', 'kind'])

      expect(
        await backend.sql(
          `SELECT code, name, nik, ptkp_status, position, join_date, end_date, base_salary, fixed_allowance,
                  bpjs_kesehatan, bpjs_ketenagakerjaan, bank_name, bank_account, is_active,
                  overtime_eligible, annual_leave, created_at, updated_at FROM employees`
        )
      ).toEqual([
        {
          code: 'EMP-0001',
          name: 'Budi Santoso',
          nik: '3171234567890001',
          ptkp_status: 'TK/0',
          position: 'Staf Gudang',
          join_date: null,
          end_date: null,
          base_salary: '8000000',
          fixed_allowance: '500000',
          bpjs_kesehatan: 1,
          bpjs_ketenagakerjaan: 1,
          bank_name: 'BCA',
          bank_account: '1234567890',
          is_active: 1,
          overtime_eligible: 1,
          annual_leave: '12',
          created_at: T0,
          updated_at: T0,
        },
      ])
      expect(
        await backend.sql(
          'SELECT employee_id, name, amount, kind, sort FROM employee_allowances ORDER BY sort'
        )
      ).toEqual([
        { employee_id: created.id, name: 'Transport', amount: '300000', kind: 'fixed', sort: 0 },
        { employee_id: created.id, name: 'Makan', amount: '50000', kind: 'daily', sort: 1 },
      ])
      expect(await auditOf(backend, 'employee')).toEqual([
        {
          actor: rootId,
          entity: 'employee',
          entityId: created.id,
          action: 'create',
          before: null,
          after: JSON.stringify(budi(created.id)),
          ts: T0,
        },
      ])
    })

    it('numbers codes by count, defaults the optional fields and lists by code', async () => {
      expect(await call('payroll:listEmployees', {})).toEqual({ ok: true, employees: [] })
      const b = await createEmployee(BUDI_INPUT)
      const a = await createEmployee(ANI_INPUT)
      const c = await createEmployee({
        name: 'Citra',
        ptkpStatus: 'K/0',
        baseSalary: '0',
        nik: '   ',
        position: '',
        bankName: null,
        joinDate: 0,
        endDate: 1_900_000_000,
        annualLeave: '12.345',
        allowances: [],
      })
      expect(c).toEqual(
        employee({
          id: c.id,
          code: 'EMP-0003',
          name: 'Citra',
          ptkpStatus: 'K/0',
          joinDate: 0,
          endDate: 1_900_000_000,
          annualLeave: '12.35',
        })
      )
      // Out of code order on purpose: the list sorts by code.
      await backend.exec("UPDATE employees SET code = 'EMP-0000' WHERE id = ?", [c.id])
      const res = await call('payroll:listEmployees', {})
      expect(Object.keys(res)).toEqual(['ok', 'employees'])
      expect(res).toEqual({
        ok: true,
        employees: [{ ...c, code: 'EMP-0000' }, budi(b.id), ani(a.id)],
      })
    })

    it('accepts the maximum lengths and 20 allowances; a large salary keeps every digit', async () => {
      const allowances = Array.from({ length: 20 }, (_, i) => ({
        name: `${'T'.repeat(78)}${String(i).padStart(2, '0')}`,
        amount: '999999999999.49',
        kind: i % 2 === 0 ? 'fixed' : 'daily',
      }))
      const e = await createEmployee({
        name: 'N'.repeat(160),
        nik: '1'.repeat(20),
        npwp: '2'.repeat(25),
        position: 'P'.repeat(80),
        bankName: 'B'.repeat(80),
        bankAccount: '3'.repeat(40),
        ptkpStatus: 'TK/3',
        baseSalary: '123456789012345678',
        fixedAllowance: '0.5',
        annualLeave: '60',
        allowances,
      })
      expect(e).toEqual(
        employee({
          id: e.id,
          code: 'EMP-0001',
          name: 'N'.repeat(160),
          nik: '1'.repeat(20),
          npwp: '2'.repeat(25),
          position: 'P'.repeat(80),
          bankName: 'B'.repeat(80),
          bankAccount: '3'.repeat(40),
          ptkpStatus: 'TK/3',
          baseSalary: '123456789012345678',
          fixedAllowance: '1',
          annualLeave: '60',
          allowances: allowances.map((a) => ({
            name: a.name,
            amount: '999999999999',
            kind: a.kind as 'fixed' | 'daily',
          })),
        })
      )
    })

    it('refuses a blank name, a blank allowance name and too much annual leave, writing nothing', async () => {
      const before = await snapshot(backend)
      expect(
        await call('payroll:createEmployee', { name: '   ', ptkpStatus: 'TK/0', baseSalary: '1' })
      ).toEqual(payrollError('PAYROLL_INVALID_INPUT', 'name_required'))
      expect(
        await call('payroll:createEmployee', {
          name: 'X',
          ptkpStatus: 'TK/0',
          baseSalary: '1',
          allowances: [
            { name: 'Ok', amount: '1', kind: 'fixed' },
            { name: '  ', amount: '1', kind: 'fixed' },
          ],
        })
      ).toEqual(payrollError('PAYROLL_INVALID_INPUT', 'allowance_name_required'))
      expect(
        await call('payroll:createEmployee', {
          name: 'X',
          ptkpStatus: 'TK/0',
          baseSalary: '1',
          annualLeave: '60.001',
        })
      ).toEqual(payrollError('PAYROLL_INVALID_INPUT', 'invalid_annual_leave: 60.001'))
      expect(await snapshot(backend)).toEqual(before)
      // The failed inserts did not use up a code.
      expect((await createEmployee(ANI_INPUT)).code).toBe('EMP-0001')
    })
  })

  describe('payroll:updateEmployee', () => {
    it('merges the given fields, replaces allowances only when given, and audits before / after', async () => {
      const b = await createEmployee(BUDI_INPUT)
      await backend.setNow(T0 + 60)
      const res = await call('payroll:updateEmployee', {
        id: b.id,
        name: ' Budi S. ',
        nik: null,
        npwp: '',
        position: '  Kepala Gudang ',
        ptkpStatus: 'K/1',
        joinDate: 1_700_000_000,
        baseSalary: '9000000.5',
        bpjsKesehatan: false,
        isActive: false,
        overtimeEligible: false,
        annualLeave: '10.5',
      })
      const after = budi(b.id, {
        name: 'Budi S.',
        nik: null,
        npwp: null,
        position: 'Kepala Gudang',
        ptkpStatus: 'K/1',
        joinDate: 1_700_000_000,
        baseSalary: '9000001',
        bpjsKesehatan: false,
        isActive: false,
        overtimeEligible: false,
        annualLeave: '10.5',
      })
      expect(res).toEqual({ ok: true, employee: after })
      expect(Object.keys(res.employee as object)).toEqual(EMPLOYEE_KEYS)
      expect(
        await backend.sql('SELECT updated_at, created_at FROM employees WHERE id = ?', [b.id])
      ).toEqual([{ updated_at: T0 + 60, created_at: T0 }])
      expect((await auditOf(backend, 'employee'))[1]).toEqual({
        actor: rootId,
        entity: 'employee',
        entityId: b.id,
        action: 'update',
        before: JSON.stringify(budi(b.id)),
        after: JSON.stringify(after),
        ts: T0 + 60,
      })

      // An empty allowance list clears them; omitted keeps them.
      const cleared = await call('payroll:updateEmployee', { id: b.id, allowances: [] })
      expect(cleared).toEqual({ ok: true, employee: { ...after, allowances: [] } })
      expect(await backend.sql('SELECT COUNT(*) AS n FROM employee_allowances')).toEqual([{ n: 0 }])
    })

    it('TS quirk: an update with no changes still bumps updated_at and writes an audit row', async () => {
      const a = await createEmployee(ANI_INPUT)
      await backend.setNow(T0 + 5)
      expect(await call('payroll:updateEmployee', { id: a.id })).toEqual({
        ok: true,
        employee: ani(a.id, { code: 'EMP-0001' }),
      })
      expect(await backend.sql('SELECT updated_at FROM employees')).toEqual([
        { updated_at: T0 + 5 },
      ])
      const rows = await auditOf(backend, 'employee')
      expect(rows.map((r) => [r.action, r.before === r.after])).toEqual([
        ['create', false],
        ['update', true],
      ])
    })

    it('answers not found, a blank name and a bad allowance without writing; a bad allowance rolls back the row', async () => {
      const b = await createEmployee(BUDI_INPUT)
      const before = await snapshot(backend)
      await backend.setNow(T0 + 9)
      expect(await call('payroll:updateEmployee', { id: 'nope', name: 'X' })).toEqual(
        payrollError('PAYROLL_NOT_FOUND', 'employee_not_found: nope')
      )
      expect(await call('payroll:updateEmployee', { id: b.id, name: ' ' })).toEqual(
        payrollError('PAYROLL_INVALID_INPUT', 'name_required')
      )
      expect(
        await call('payroll:updateEmployee', {
          id: b.id,
          name: 'Renamed',
          allowances: [{ name: ' ', amount: '5', kind: 'daily' }],
        })
      ).toEqual(payrollError('PAYROLL_INVALID_INPUT', 'allowance_name_required'))
      expect(await call('payroll:updateEmployee', { id: b.id, annualLeave: '61' })).toEqual(
        payrollError('PAYROLL_INVALID_INPUT', 'invalid_annual_leave: 61')
      )
      expect(await snapshot(backend)).toEqual(before)
      expect(await call('payroll:listEmployees', {})).toEqual({
        ok: true,
        employees: [budi(b.id)],
      })
    })
  })

  // ── config ───────────────────────────────────────────────────────────────

  describe('payroll:getConfig / setConfig', () => {
    it('answers the defaults, merges a partial change, stores JSON and audits the setting', async () => {
      const res = await call('payroll:getConfig', {})
      expect(res).toEqual({ ok: true, config: DEFAULT_CONFIG })
      expect(Object.keys(res.config as object)).toEqual(Object.keys(DEFAULT_CONFIG))
      expect(await backend.sql("SELECT * FROM settings WHERE key = 'payroll.config'")).toEqual([])

      const next = { ...DEFAULT_CONFIG, jkk: '0.54', jpCap: '11086300', workDaysPerMonth: '22' }
      const set = await call('payroll:setConfig', {
        workDaysPerMonth: '22',
        jkk: '0.54',
        jpCap: '11086300',
      })
      expect(set).toEqual({ ok: true, config: next })
      expect(Object.keys(set.config as object)).toEqual(Object.keys(DEFAULT_CONFIG))
      expect(await call('payroll:getConfig', {})).toEqual({ ok: true, config: next })
      expect(
        await backend.sql(
          "SELECT value, updated_at, updated_by_user_id FROM settings WHERE key = 'payroll.config'"
        )
      ).toEqual([{ value: JSON.stringify(next), updated_at: T0, updated_by_user_id: rootId }])
      expect(await auditOf(backend, 'settings')).toEqual([
        {
          actor: rootId,
          entity: 'settings',
          entityId: 'payroll.config',
          action: 'update',
          before: JSON.stringify({ value: null }),
          after: JSON.stringify({ value: JSON.stringify(next) }),
          ts: T0,
        },
      ])
      // The same values again: nothing changes, no second audit row.
      expect(await call('payroll:setConfig', { jkk: '0.54' })).toEqual({ ok: true, config: next })
      expect(await call('payroll:setConfig', {})).toEqual({ ok: true, config: next })
      expect(await auditOf(backend, 'settings')).toHaveLength(1)
    })

    it('ignores stored values that do not parse, field by field, or the whole value when corrupt', async () => {
      await backend.exec(
        "INSERT INTO settings (key, value, updated_at) VALUES ('payroll.config', ?, 0)",
        [JSON.stringify({ kesEmployer: '5', kesEmployee: 2, jkm: '-1', jkk: '1.', extra: '9' })]
      )
      expect(await call('payroll:getConfig', {})).toEqual({
        ok: true,
        config: { ...DEFAULT_CONFIG, kesEmployer: '5' },
      })
      // TS quirk: setConfig writes the cleaned-up merge, dropping the junk keys.
      expect(await call('payroll:setConfig', { kesCap: '13000000' })).toEqual({
        ok: true,
        config: { ...DEFAULT_CONFIG, kesEmployer: '5', kesCap: '13000000' },
      })
      expect(await backend.sql("SELECT value FROM settings WHERE key = 'payroll.config'")).toEqual([
        { value: JSON.stringify({ ...DEFAULT_CONFIG, kesEmployer: '5', kesCap: '13000000' }) },
      ])
      await backend.exec("UPDATE settings SET value = '{not json' WHERE key = 'payroll.config'")
      expect(await call('payroll:getConfig', {})).toEqual({ ok: true, config: DEFAULT_CONFIG })
    })

    it('feeds the run: a higher JKK rate and fewer working days change Budi line', async () => {
      await call('payroll:setConfig', { jkk: '0.54', workDaysPerMonth: '20' })
      await createEmployee(BUDI_INPUT)
      const run = await createRun('2027-01')
      const l = run.lines[0]
      // Makan 50.000 x 20 days; JKK 0.54% of 8.800.000 = 47.520.
      expect([l?.dailyAllowance, l?.jkk, l?.earnings, l?.taxableGross, l?.pph21]).toEqual([
        '1000000',
        '47520',
        '9800000',
        '10225920',
        '230083',
      ])
    })
  })

  // ── loans ────────────────────────────────────────────────────────────────

  describe('payroll:createLoan / voidLoan / listLoans', () => {
    it('pays out a kasbon: Dr 1250 / Cr cash, an audit row of the raw input, the loan envelope', async () => {
      const b = await createEmployee(BUDI_INPUT)
      const payload = {
        employeeId: b.id,
        date: LOAN_DATE,
        amount: '3000000.5',
        installment: '1000000',
        note: '  Beli motor ',
        cashAccountCode: '1100',
      }
      const res = await call('payroll:createLoan', payload)
      const loan = okField<{ id: string }>(res, 'loan')
      expect(loan.id).toMatch(NANOID)
      const expected = {
        id: loan.id,
        employeeId: b.id,
        employeeName: 'Budi Santoso',
        date: LOAN_DATE,
        amount: '3000001',
        installment: '1000000',
        note: 'Beli motor',
        repaid: '0',
        outstanding: '3000001',
        voided: false,
      }
      expect(res).toEqual({ ok: true, loan: expected })
      expect(Object.keys(loan)).toEqual(Object.keys(expected))
      expect(
        await backend.sql(
          'SELECT employee_id, date, amount, installment, note, cash_account_code, created_at, voided_at FROM employee_loans'
        )
      ).toEqual([
        {
          employee_id: b.id,
          date: LOAN_DATE,
          amount: '3000001',
          installment: '1000000',
          note: 'Beli motor',
          cash_account_code: '1100',
          created_at: T0,
          voided_at: null,
        },
      ])
      expect(await ledger(backend)).toEqual([
        {
          ts: LOAN_DATE,
          memo: 'Kasbon Beli motor',
          refType: 'employee_loan',
          refId: loan.id,
          postedBy: rootId,
          code: '1250',
          debit: '3000001.0000',
          credit: '0.0000',
          currency: 'IDR',
        },
        {
          ts: LOAN_DATE,
          memo: 'Kasbon Beli motor',
          refType: 'employee_loan',
          refId: loan.id,
          postedBy: rootId,
          code: '1100',
          debit: '0.0000',
          credit: '3000001.0000',
          currency: 'IDR',
        },
      ])
      // TS quirk: the audit row keeps the raw request (unrounded, untrimmed).
      expect(await auditOf(backend, 'employee_loan')).toEqual([
        {
          actor: rootId,
          entity: 'employee_loan',
          entityId: loan.id,
          action: 'create',
          before: null,
          after: JSON.stringify(payload),
          ts: T0,
        },
      ])
      expect((await call('payroll:listEmployees', {})).employees).toEqual([
        budi(b.id, { loanOutstanding: '3000001' }),
      ])
    })

    it('caps the instalment at the amount, posts from the bank, memo "Kasbon" without a note', async () => {
      const b = await createEmployee(BUDI_INPUT)
      const res = await call('payroll:createLoan', {
        employeeId: b.id,
        date: LOAN_DATE,
        amount: '999999999999',
        installment: '1000000000000',
        cashAccountCode: '1110',
      })
      expect(res).toMatchObject({
        ok: true,
        loan: {
          amount: '999999999999',
          installment: '999999999999',
          note: null,
          outstanding: '999999999999',
        },
      })
      expect((await ledger(backend)).map((r) => [r.memo, r.code, r.debit, r.credit])).toEqual([
        ['Kasbon', '1250', '999999999999.0000', '0.0000'],
        ['Kasbon', '1110', '0.0000', '999999999999.0000'],
      ])
      const audit = await auditOf(backend, 'employee_loan')
      expect(JSON.parse(audit[0]?.after ?? '')).toEqual({
        employeeId: b.id,
        date: LOAN_DATE,
        amount: '999999999999',
        installment: '1000000000000',
        cashAccountCode: '1110',
      })
    })

    it('refuses an unknown employee, zero amounts, an unknown cash account and a closed period', async () => {
      const b = await createEmployee(BUDI_INPUT)
      const base = {
        employeeId: b.id,
        date: LOAN_DATE,
        amount: '1000',
        installment: '100',
        cashAccountCode: '1100',
      }
      const before = await snapshot(backend)
      expect(await call('payroll:createLoan', { ...base, employeeId: 'ghost' })).toEqual(
        payrollError('PAYROLL_NOT_FOUND', 'employee_not_found: ghost')
      )
      expect(await call('payroll:createLoan', { ...base, amount: '0.4' })).toEqual(
        payrollError('PAYROLL_INVALID_INPUT', 'invalid_amount')
      )
      expect(await call('payroll:createLoan', { ...base, installment: '0' })).toEqual(
        payrollError('PAYROLL_INVALID_INPUT', 'invalid_installment')
      )
      expect(await snapshot(backend)).toEqual(before)
      expect(await call('payroll:createLoan', { ...base, cashAccountCode: '1250' })).toEqual(
        payrollError('PAYROLL_INVALID_INPUT', 'invalid_cash_account: 1250')
      )
      // TS quirk: the cash-account lookup registers Kas / Bank even when it refuses.
      expect(
        await backend.sql(
          'SELECT a.code, c.kind FROM cash_accounts c JOIN chart_of_accounts a ON a.id = c.account_id ORDER BY a.code'
        )
      ).toEqual([
        { code: '1100', kind: 'cash' },
        { code: '1110', kind: 'bank' },
      ])

      expect(
        await call('accounting:closePeriod', { closedThroughDate: '2027-01-10' })
      ).toMatchObject({ ok: true })
      const closed = await call('payroll:createLoan', base)
      // LOAN_DATE (2027-01-10T08:00Z) is before the local midnight after 10 January in every zone.
      expect(closed).toEqual({
        ok: false,
        code: 'PERIOD_CLOSED',
        message: `period_closed: ${new Date(LOAN_DATE * 1000).toISOString()} is on/before closed date 2027-01-10`,
      })
      expect(await backend.sql('SELECT COUNT(*) AS n FROM employee_loans')).toEqual([{ n: 0 }])
      expect(await backend.sql('SELECT COUNT(*) AS n FROM journal_entries')).toEqual([{ n: 0 }])
      // A 1100 that is inactive is not a cash account any more.
      await call('accounting:closePeriod', { closedThroughDate: null })
      await backend.exec("UPDATE chart_of_accounts SET is_active = 0 WHERE code = '1100'")
      // TS quirk: registering Kas / Bank trips over the inactive 1100 first.
      expect(await call('payroll:createLoan', base)).toEqual({
        ok: false,
        code: 'ACCOUNT_INVALID',
        message: `account_inactive: ${await accountId('1100')}`,
      })
      // An inactive 1110 is simply not a cash account.
      await backend.exec("UPDATE chart_of_accounts SET is_active = 1 WHERE code = '1100'")
      await backend.exec("UPDATE chart_of_accounts SET is_active = 0 WHERE code = '1110'")
      expect(await call('payroll:createLoan', { ...base, cashAccountCode: '1110' })).toEqual({
        ok: false,
        code: 'ACCOUNT_INVALID',
        message: `account_inactive: ${await accountId('1110')}`,
      })
    })

    it('repays oldest first from posted runs; lists newest first with ties in insertion order', async () => {
      const b = await createEmployee(BUDI_INPUT)
      const a = await createEmployee(ANI_INPUT)
      const mk = async (employeeId: string, date: number, amount: string, installment: string) =>
        okField<{ id: string }>(
          await call('payroll:createLoan', {
            employeeId,
            date,
            amount,
            installment,
            cashAccountCode: '1100',
          }),
          'loan'
        ).id
      const old = await mk(b.id, LOAN_DATE - 10 * DAY, '1000000', '600000')
      const newer = await mk(b.id, LOAN_DATE, '2000000', '500000')
      const twin = await mk(b.id, LOAN_DATE, '50000', '50000')
      const aniLoan = await mk(a.id, LOAN_DATE - 20 * DAY, '700000', '700000')

      const run = await createRun('2027-01')
      // 600.000 + 500.000 + 50.000 for Budi; 700.000 for Ani.
      expect(run.lines.map((l) => l.loanDeduction)).toEqual(['1150000', '700000'])
      expect(run.totals.loanDeduction).toBe('1850000')
      // A draft repays nothing yet.
      expect((await call('payroll:listLoans', { employeeId: b.id })).loans).toMatchObject([
        { id: newer, repaid: '0' },
        { id: twin, repaid: '0' },
        { id: old, repaid: '0' },
      ])
      await call('payroll:postRun', { runId: run.id, cashAccountCode: '1110' })

      const loan = (
        id: string,
        employeeId: string,
        name: string,
        date: number,
        amount: string,
        installment: string,
        repaid: string,
        outstanding: string
      ) => ({
        id,
        employeeId,
        employeeName: name,
        date,
        amount,
        installment,
        note: null,
        repaid,
        outstanding,
        voided: false,
      })
      const budiLoans = [
        loan(newer, b.id, 'Budi Santoso', LOAN_DATE, '2000000', '500000', '150000', '1850000'),
        loan(twin, b.id, 'Budi Santoso', LOAN_DATE, '50000', '50000', '0', '50000'),
        loan(old, b.id, 'Budi Santoso', LOAN_DATE - 10 * DAY, '1000000', '600000', '1000000', '0'),
      ]
      expect(await call('payroll:listLoans', { employeeId: b.id })).toEqual({
        ok: true,
        loans: budiLoans,
      })
      expect(await call('payroll:listLoans', {})).toEqual({
        ok: true,
        loans: [
          ...budiLoans,
          loan(
            aniLoan,
            a.id,
            'Ani Wijaya',
            LOAN_DATE - 20 * DAY,
            '700000',
            '700000',
            '700000',
            '0'
          ),
        ],
      })
      expect(await call('payroll:listLoans', { employeeId: 'nobody' })).toEqual({
        ok: true,
        loans: [],
      })
      // The next month: the old loan is paid off, the others give their instalment.
      const feb = await createRun('2027-02')
      expect(feb.lines.map((l) => l.loanDeduction)).toEqual(['550000', '0'])
      expect((await call('payroll:listEmployees', {})).employees).toMatchObject([
        { loanOutstanding: '1900000' },
        { loanOutstanding: '0' },
      ])

      // Partly repaid loans cannot be voided; nothing is written.
      const before = await snapshot(backend)
      for (const id of [old, newer, aniLoan]) {
        expect(await call('payroll:voidLoan', { id })).toEqual(
          payrollError('PAYROLL_CONFLICT', 'loan_partly_repaid')
        )
      }
      expect(await snapshot(backend)).toEqual(before)
    })

    it('voids an unrepaid kasbon with a reversal on the loan date; voiding again does nothing', async () => {
      const b = await createEmployee(BUDI_INPUT)
      const id = okField<{ id: string }>(
        await call('payroll:createLoan', {
          employeeId: b.id,
          date: LOAN_DATE,
          amount: '400000',
          installment: '100000',
          note: 'Darurat',
          cashAccountCode: '1110',
        }),
        'loan'
      ).id
      await backend.setNow(T0 + 30)
      const res = await call('payroll:voidLoan', { id })
      expect(res).toEqual({ ok: true })
      expect(Object.keys(res)).toEqual(['ok'])
      expect((await ledger(backend)).slice(2)).toEqual([
        {
          ts: LOAN_DATE,
          memo: 'Void kasbon',
          refType: 'employee_loan_void',
          refId: id,
          postedBy: rootId,
          code: '1250',
          debit: '0.0000',
          credit: '400000.0000',
          currency: 'IDR',
        },
        {
          ts: LOAN_DATE,
          memo: 'Void kasbon',
          refType: 'employee_loan_void',
          refId: id,
          postedBy: rootId,
          code: '1110',
          debit: '400000.0000',
          credit: '0.0000',
          currency: 'IDR',
        },
      ])
      expect(await backend.sql('SELECT voided_at FROM employee_loans')).toEqual([
        { voided_at: T0 + 30 },
      ])
      expect((await auditOf(backend, 'employee_loan'))[1]).toEqual({
        actor: rootId,
        entity: 'employee_loan',
        entityId: id,
        action: 'update',
        before: null,
        after: JSON.stringify({ voided: true }),
        ts: T0 + 30,
      })
      expect(await call('payroll:listLoans', {})).toEqual({
        ok: true,
        loans: [
          {
            id,
            employeeId: b.id,
            employeeName: 'Budi Santoso',
            date: LOAN_DATE,
            amount: '400000',
            installment: '100000',
            note: 'Darurat',
            repaid: '0',
            outstanding: '0',
            voided: true,
          },
        ],
      })
      // A voided loan gives no instalment.
      expect((await createRun('2027-01')).lines[0]?.loanDeduction).toBe('0')

      const before = await snapshot(backend)
      expect(await call('payroll:voidLoan', { id })).toEqual({ ok: true })
      expect(await call('payroll:voidLoan', { id: 'missing' })).toEqual(
        payrollError('PAYROLL_NOT_FOUND', 'loan_not_found: missing')
      )
      expect(await snapshot(backend)).toEqual(before)
    })

    it('a void in a closed period answers PERIOD_CLOSED and keeps the loan open', async () => {
      const b = await createEmployee(BUDI_INPUT)
      const id = okField<{ id: string }>(
        await call('payroll:createLoan', {
          employeeId: b.id,
          date: LOAN_DATE,
          amount: '400000',
          installment: '100000',
          cashAccountCode: '1100',
        }),
        'loan'
      ).id
      await call('accounting:closePeriod', { closedThroughDate: '2027-01-10' })
      const before = await snapshot(backend)
      expect(await call('payroll:voidLoan', { id })).toEqual({
        ok: false,
        code: 'PERIOD_CLOSED',
        message: `period_closed: ${new Date(LOAN_DATE * 1000).toISOString()} is on/before closed date 2027-01-10`,
      })
      expect(await snapshot(backend)).toEqual(before)
    })
  })

  // ── runs ─────────────────────────────────────────────────────────────────

  describe('payroll:createRun / getRun', () => {
    it('drafts a line per active employee with BPJS, TER and the kasbon instalment', async () => {
      const { budiId, aniId, run } = await januaryDraft()
      const ids = lineIds(run)
      expect(ids.map((l) => l.employeeId)).toEqual([budiId, aniId])
      for (const l of ids) expect(l.id).toMatch(NANOID)
      const expected = {
        id: run.id,
        period: '2027-01',
        status: 'draft',
        paidAt: null,
        cashAccountCode: null,
        totals: {
          earnings: '24850000',
          pph21: '984664',
          employeeBpjs: '757474',
          employerBpjs: '1748068',
          otherDeduction: '0',
          loanDeduction: '1000000',
          netPay: '22107862',
        },
        lines: [
          budiLine(ids[0] ?? { id: '', employeeId: '' }, '1000000'),
          aniLine(ids[1] ?? { id: '', employeeId: '' }),
        ],
      }
      expect(run).toEqual(expected)
      expect(run.id).toMatch(NANOID)
      expect(Object.keys(run)).toEqual([
        'id',
        'period',
        'status',
        'paidAt',
        'cashAccountCode',
        'totals',
        'lines',
      ])
      expect(Object.keys(run.totals)).toEqual(Object.keys(expected.totals))
      expect(Object.keys(run.lines[0] ?? {})).toEqual(LINE_KEYS)
      expect(Object.keys(run.lines[0]?.allowances[0] ?? {})).toEqual([
        'name',
        'kind',
        'rate',
        'amount',
      ])
      expect(await call('payroll:getRun', { id: run.id })).toEqual({ ok: true, run: expected })

      expect(
        await backend.sql(
          'SELECT period, status, paid_at, cash_account_id, created_at, updated_at FROM payroll_runs'
        )
      ).toEqual([
        {
          period: '2027-01',
          status: 'draft',
          paid_at: null,
          cash_account_id: null,
          created_at: T0,
          updated_at: T0,
        },
      ])
      const stored = await backend.sql<Record<string, unknown>>(
        `SELECT ptkp_status, salary, allowance, overtime, bonus, thr, other_deduction, loan_deduction,
                unpaid_days, leave_days, ot_workday_hours, ot_workday_days, ot_restday_hours, ot_restday_days,
                allowances_json, prorate_days, month_days, final_period, result_json
           FROM payroll_lines WHERE employee_id = ?`,
        [budiId]
      )
      const { allowances, ...rest } = budiLine({ id: '', employeeId: '' }, '1000000')
      expect(stored).toEqual([
        {
          ptkp_status: 'TK/0',
          salary: '8000000',
          allowance: '800000',
          overtime: '0',
          bonus: '0',
          thr: '0',
          other_deduction: '0',
          loan_deduction: '1000000',
          unpaid_days: '0',
          leave_days: '0',
          ot_workday_hours: '0',
          ot_workday_days: '0',
          ot_restday_hours: '0',
          ot_restday_days: '0',
          allowances_json: JSON.stringify(allowances),
          prorate_days: null,
          month_days: null,
          final_period: 0,
          result_json: JSON.stringify(
            Object.fromEntries(LINE_KEYS.slice(0, 18).map((k) => [k, rest[k as keyof typeof rest]]))
          ),
        },
      ])
      // TS quirk: drafting writes no audit row.
      expect(await auditOf(backend, 'payroll_run')).toEqual([])
    })

    it('refuses a second run for the month, no active employees and an unknown run', async () => {
      const before = await snapshot(backend)
      expect(await call('payroll:createRun', { period: '2027-01' })).toEqual(
        payrollError('PAYROLL_INVALID_INPUT', 'no_active_employees')
      )
      const a = await createEmployee(ANI_INPUT)
      await call('payroll:updateEmployee', { id: a.id, isActive: false })
      expect(await call('payroll:createRun', { period: '2027-01' })).toEqual(
        payrollError('PAYROLL_INVALID_INPUT', 'no_active_employees')
      )
      await call('payroll:updateEmployee', { id: a.id, isActive: true })
      const run = await createRun('2027-01')
      const mid = await snapshot(backend)
      expect(await call('payroll:createRun', { period: '2027-01' })).toEqual(
        payrollError('PAYROLL_CONFLICT', 'period_already_has_run')
      )
      expect(await call('payroll:getRun', { id: 'nope' })).toEqual(
        payrollError('PAYROLL_NOT_FOUND', 'payroll_run_not_found: nope')
      )
      expect(await snapshot(backend)).toEqual(mid)
      expect(before).not.toEqual(mid)
      expect(run.lines).toHaveLength(1)
    })

    it('TS quirk: a draft keeps its figures after the employee changes until the line is touched', async () => {
      const a = await createEmployee(ANI_INPUT)
      const run = await createRun('2027-01')
      await call('payroll:updateEmployee', { id: a.id, baseSalary: '5000000', ptkpStatus: 'TK/0' })
      expect(await call('payroll:getRun', { id: run.id })).toEqual({ ok: true, run })
      const touched = okField<RunShape>(
        await call('payroll:updateLine', { lineId: run.lines[0]?.id }),
        'run'
      )
      expect(touched.lines[0]).toMatchObject({
        salary: '5000000',
        ptkpStatus: 'TK/0',
        terCategory: 'A',
        jhtEmployee: '100000',
        jpEmployee: '50000',
        taxableGross: '5027000',
        terRate: 0,
        pph21: '0',
        netPay: '4850000',
      })
    })
  })

  describe('payroll:updateLine', () => {
    it('recomputes attendance, variable pay and deductions; days present drive daily allowances', async () => {
      const { run } = await januaryDraft()
      const ids = lineIds(run)
      const budiIds = ids[0] ?? { id: '', employeeId: '' }
      const res = await call('payroll:updateLine', {
        lineId: budiIds.id,
        overtime: '250000',
        bonus: '1000000',
        unpaidDays: '2',
        leaveDays: '1',
        otherDeduction: '100000.5',
      })
      const updated = line({
        ...budiIds,
        employeeCode: 'EMP-0001',
        employeeName: 'Budi Santoso',
        salary: '8000000',
        allowance: '800000',
        allowances: [
          { name: 'Transport', kind: 'fixed', rate: '300000', amount: '300000' },
          { name: 'Makan', kind: 'daily', rate: '50000', amount: '900000' },
        ],
        dailyAllowance: '900000',
        // 8.800.000 / 21 x 2 = 838.095,24.
        unpaidDeduction: '838095',
        overtime: '250000',
        bonus: '1000000',
        unpaidDays: '2',
        leaveDays: '1',
        otherDeduction: '100001',
        loanDeduction: '1000000',
        earnings: '10111905',
        kesEmployer: '352000',
        kesEmployee: '88000',
        jhtEmployer: '325600',
        jhtEmployee: '176000',
        jpEmployer: '176000',
        jpEmployee: '88000',
        jkk: '21120',
        jkm: '26400',
        taxableGross: '10511425',
        terRate: 2.5,
        // 10.511.425 x 2,5% = 262.785,625.
        pph21: '262786',
        netPay: '8397118',
        employerBpjs: '901120',
      })
      expect(res).toEqual({
        ok: true,
        run: {
          ...run,
          totals: {
            earnings: '25111905',
            pph21: '1016836',
            employeeBpjs: '757474',
            employerBpjs: '1748068',
            otherDeduction: '100001',
            loanDeduction: '1000000',
            netPay: '22237594',
          },
          lines: [updated, run.lines[1]],
        },
      })
      // Untouched fields keep their values on the next edit.
      const again = okField<RunShape>(
        await call('payroll:updateLine', {
          lineId: budiIds.id,
          loanDeduction: '0',
          unpaidDays: '1.005',
        }),
        'run'
      )
      expect(again.lines[0]).toMatchObject({
        overtime: '250000',
        bonus: '1000000',
        leaveDays: '1',
        unpaidDays: '1.01',
        loanDeduction: '0',
        otherDeduction: '100001',
      })
      expect(await auditOf(backend, 'payroll_line')).toEqual([])
    })

    it('refuses days beyond 31, overtime hours beyond 200, unknown lines and posted runs', async () => {
      const { run } = await januaryDraft()
      const lineId = run.lines[0]?.id ?? ''
      const before = await snapshot(backend)
      const bad: Array<[Record<string, string>, string]> = [
        [{ unpaidDays: '31.01' }, 'invalid_unpaid_days: 31.01'],
        [{ leaveDays: '32' }, 'invalid_leave_days: 32'],
        [{ otWorkdayDays: '32' }, 'invalid_ot_workday_days: 32'],
        [{ otRestdayDays: '40' }, 'invalid_ot_restday_days: 40'],
        [{ otWorkdayHours: '200.01' }, 'invalid_ot_workday_hours: 200.01'],
        [{ otRestdayHours: '201' }, 'invalid_ot_restday_hours: 201'],
      ]
      for (const [fields, message] of bad) {
        expect(await call('payroll:updateLine', { lineId, bonus: '5', ...fields })).toEqual(
          payrollError('PAYROLL_INVALID_INPUT', message)
        )
      }
      expect(await call('payroll:updateLine', { lineId: 'ghost' })).toEqual(
        payrollError('PAYROLL_NOT_FOUND', 'payroll_line_not_found: ghost')
      )
      expect(await snapshot(backend)).toEqual(before)
      // The limits themselves are accepted.
      expect(
        (await call('payroll:updateLine', { lineId, unpaidDays: '31', otRestdayHours: '200' })).ok
      ).toBe(true)
      await call('payroll:updateLine', { lineId, unpaidDays: '0', otRestdayHours: '0' })
      await call('payroll:postRun', { runId: run.id, cashAccountCode: '1100' })
      const posted = await snapshot(backend)
      expect(await call('payroll:updateLine', { lineId, bonus: '1' })).toEqual(
        payrollError('PAYROLL_CONFLICT', 'run_not_draft')
      )
      expect(await snapshot(backend)).toEqual(posted)
    })
  })

  describe('payroll:postRun', () => {
    it('posts the six-account entry on the last day of the month and marks the run paid', async () => {
      const { budiId, run } = await januaryDraft()
      await call('payroll:updateLine', {
        lineId: run.lines[0]?.id,
        overtime: '250000',
        bonus: '1000000',
        unpaidDays: '2',
        leaveDays: '1',
        otherDeduction: '100000',
      })
      await backend.setNow(T0 + 120)
      const res = await call('payroll:postRun', { runId: run.id, cashAccountCode: '1110' })
      const posted = okField<RunShape>(res, 'run')
      expect(Object.keys(res)).toEqual(['ok', 'run'])
      const totals = {
        earnings: '25111905',
        pph21: '1016836',
        employeeBpjs: '757474',
        employerBpjs: '1748068',
        otherDeduction: '100000',
        loanDeduction: '1000000',
        netPay: '22237595',
      }
      expect(posted).toMatchObject({
        id: run.id,
        period: '2027-01',
        status: 'posted',
        paidAt: PE_JAN,
        cashAccountCode: '1110',
        totals,
      })
      expect(await call('payroll:getRun', { id: run.id })).toEqual({ ok: true, run: posted })

      const entry = (code: string, debit: string, credit: string) => ({
        ts: PE_JAN,
        memo: 'Payroll 2027-01',
        refType: 'payroll_run',
        refId: run.id,
        postedBy: rootId,
        code,
        debit,
        credit,
        currency: 'IDR',
      })
      expect((await ledger(backend)).slice(2)).toEqual([
        entry('5200', '25111905.0000', '0.0000'),
        entry('5210', '1748068.0000', '0.0000'),
        entry('1110', '0.0000', '22237595.0000'),
        entry('2310', '0.0000', '1016836.0000'),
        entry('2320', '0.0000', '2505542.0000'),
        entry('1250', '0.0000', '1100000.0000'),
      ])
      expect(
        await backend.sql('SELECT status, paid_at, cash_account_id, updated_at FROM payroll_runs')
      ).toEqual([
        {
          status: 'posted',
          paid_at: PE_JAN,
          cash_account_id: await accountId('1110'),
          updated_at: T0 + 120,
        },
      ])
      const { lines: _lines, ...header } = posted
      expect(await auditOf(backend, 'payroll_run')).toEqual([
        {
          actor: rootId,
          entity: 'payroll_run',
          entityId: run.id,
          action: 'update',
          before: null,
          after: JSON.stringify(header),
          ts: T0 + 120,
        },
      ])
      // Leave taken (this local year) and the kasbon repaid show on the employee.
      const year = new Date((T0 + 120) * 1000).getFullYear()
      expect((await call('payroll:listEmployees', {})).employees).toMatchObject([
        { id: budiId, leaveTaken: year === 2027 ? '1.0' : '0.0', loanOutstanding: '2000000' },
        { leaveTaken: '0.0' },
      ])
    })

    it('refuses unknown runs, posted runs, a non-cash account, a closed period and an inactive account', async () => {
      const { run } = await januaryDraft()
      const before = await snapshot(backend)
      expect(await call('payroll:postRun', { runId: 'nope', cashAccountCode: '1100' })).toEqual(
        payrollError('PAYROLL_NOT_FOUND', 'payroll_run_not_found: nope')
      )
      expect(await call('payroll:postRun', { runId: run.id, cashAccountCode: '5200' })).toEqual(
        payrollError('PAYROLL_INVALID_INPUT', 'invalid_cash_account: 5200')
      )
      expect(await snapshot(backend)).toEqual(before)

      await call('accounting:closePeriod', { closedThroughDate: '2027-01-31' })
      const closedSnap = await snapshot(backend)
      expect(await call('payroll:postRun', { runId: run.id, cashAccountCode: '1100' })).toEqual({
        ok: false,
        code: 'PERIOD_CLOSED',
        message: `period_closed: ${new Date(PE_JAN * 1000).toISOString()} is on/before closed date 2027-01-31`,
      })
      expect(await snapshot(backend)).toEqual(closedSnap)
      // TS quirk: the payroll system accounts are registered before the refusal.
      expect(
        await backend.sql(
          "SELECT code, name, type FROM chart_of_accounts WHERE code IN ('5200','5210','2310','2320','1250') ORDER BY code"
        )
      ).toEqual([
        { code: '1250', name: 'Piutang Karyawan', type: 'asset' },
        { code: '2310', name: 'Utang PPh 21', type: 'liability' },
        { code: '2320', name: 'Utang BPJS', type: 'liability' },
        { code: '5200', name: 'Beban Gaji', type: 'expense' },
        { code: '5210', name: 'Beban BPJS Perusahaan', type: 'expense' },
      ])

      // Closed through 30 January: the cutoff is local midnight starting 31 January,
      // so the posting date (31 January 05:00Z) is closed west of UTC-5 and open east of it.
      await call('accounting:closePeriod', { closedThroughDate: '2027-01-30' })
      const reopenedSnap = await snapshot(backend)
      const open = PE_JAN >= localMidnight(2027, 1, 31)
      // An inactive payroll account is refused before the period lock is checked, in every zone.
      await backend.exec("UPDATE chart_of_accounts SET is_active = 0 WHERE code = '5210'")
      expect(await call('payroll:postRun', { runId: run.id, cashAccountCode: '1100' })).toEqual({
        ok: false,
        code: 'ACCOUNT_INVALID',
        message: `account_inactive: ${await accountId('5210')}`,
      })
      expect(await snapshot(backend)).toEqual(reopenedSnap)
      await backend.exec("UPDATE chart_of_accounts SET is_active = 1 WHERE code = '5210'")

      const underLock = await call('payroll:postRun', { runId: run.id, cashAccountCode: '1100' })
      if (open) {
        expect(underLock).toMatchObject({ ok: true, run: { status: 'posted', paidAt: PE_JAN } })
      } else {
        expect(underLock).toEqual({
          ok: false,
          code: 'PERIOD_CLOSED',
          message: `period_closed: ${new Date(PE_JAN * 1000).toISOString()} is on/before closed date 2027-01-30`,
        })
        expect(await snapshot(backend)).toEqual(reopenedSnap)
        await call('accounting:closePeriod', { closedThroughDate: null })
        expect((await call('payroll:postRun', { runId: run.id, cashAccountCode: '1100' })).ok).toBe(
          true
        )
      }
      const postedSnap = await snapshot(backend)
      expect(await call('payroll:postRun', { runId: run.id, cashAccountCode: '1100' })).toEqual(
        payrollError('PAYROLL_CONFLICT', 'run_not_draft')
      )
      expect(await snapshot(backend)).toEqual(postedSnap)
    })
  })

  describe('payroll:voidRun / deleteRun / listRuns', () => {
    it('voids the latest posted run with a reversal, then allows a new run for the month', async () => {
      const { run } = await januaryDraft()
      const posted = okField<RunShape>(
        await call('payroll:postRun', { runId: run.id, cashAccountCode: '1100' }),
        'run'
      )
      await backend.setNow(T0 + 300)
      const res = await call('payroll:voidRun', { id: run.id })
      // TS quirk: a void run keeps paidAt and the cash account.
      expect(res).toEqual({ ok: true, run: { ...posted, status: 'void' } })
      const rows = await ledger(backend)
      const postedLines = rows.filter((r) => r.refType === 'payroll_run')
      const reversal = rows.filter((r) => r.refType === 'payroll_run_void')
      expect(reversal).toEqual(
        postedLines.map((r) => ({
          ...r,
          memo: 'Void payroll 2027-01',
          refType: 'payroll_run_void',
          debit: r.credit,
          credit: r.debit,
        }))
      )
      expect(await backend.sql('SELECT status, updated_at FROM payroll_runs')).toEqual([
        { status: 'void', updated_at: T0 + 300 },
      ])
      // TS quirk: voiding writes no payroll_run audit row (only the journal's).
      expect(await auditOf(backend, 'payroll_run')).toHaveLength(1)
      // The kasbon instalment is outstanding again, and the month is free.
      expect((await call('payroll:listEmployees', {})).employees).toMatchObject([
        { loanOutstanding: '3000000', leaveTaken: '0.0' },
        { loanOutstanding: '0' },
      ])
      const again = await createRun('2027-01')
      expect(again.lines.map((l) => l.loanDeduction)).toEqual(['1000000', '0'])

      const before = await snapshot(backend)
      expect(await call('payroll:voidRun', { id: run.id })).toEqual(
        payrollError('PAYROLL_CONFLICT', 'run_not_posted')
      )
      expect(await call('payroll:voidRun', { id: again.id })).toEqual(
        payrollError('PAYROLL_CONFLICT', 'run_not_posted')
      )
      expect(await call('payroll:voidRun', { id: 'gone' })).toEqual(
        payrollError('PAYROLL_NOT_FOUND', 'payroll_run_not_found: gone')
      )
      expect(await snapshot(backend)).toEqual(before)
    })

    it('refuses to void a month when a later month of the same year is posted; other years do not count', async () => {
      await createEmployee(ANI_INPUT)
      const dec = await createRun('2026-12')
      const jan = await createRun('2027-01')
      const feb = await createRun('2027-02')
      for (const r of [dec, jan, feb]) {
        await call('payroll:postRun', { runId: r.id, cashAccountCode: '1100' })
      }
      const before = await snapshot(backend)
      expect(await call('payroll:voidRun', { id: jan.id })).toEqual(
        payrollError('PAYROLL_CONFLICT', 'later_run_posted')
      )
      expect(await snapshot(backend)).toEqual(before)
      expect((await call('payroll:voidRun', { id: dec.id })).ok).toBe(true)
      expect((await call('payroll:voidRun', { id: feb.id })).ok).toBe(true)
      expect((await call('payroll:voidRun', { id: jan.id })).ok).toBe(true)
      expect(
        (await ledger(backend))
          .filter((r) => r.refType === 'payroll_run_void' && r.code === '5200')
          .map((r) => r.ts)
      ).toEqual([PE_DEC26, PE_FEB, PE_JAN])
    })

    it('a void in a closed period answers PERIOD_CLOSED and keeps the run posted', async () => {
      await createEmployee(ANI_INPUT)
      const run = await createRun('2027-01')
      await call('payroll:postRun', { runId: run.id, cashAccountCode: '1100' })
      await call('accounting:closePeriod', { closedThroughDate: '2027-02-01' })
      const before = await snapshot(backend)
      expect(await call('payroll:voidRun', { id: run.id })).toEqual({
        ok: false,
        code: 'PERIOD_CLOSED',
        message: `period_closed: ${new Date(PE_JAN * 1000).toISOString()} is on/before closed date 2027-02-01`,
      })
      expect(await snapshot(backend)).toEqual(before)
    })

    it('deletes a draft with its lines; refuses posted and unknown runs', async () => {
      await createEmployee(BUDI_INPUT)
      await createEmployee(ANI_INPUT)
      const draft = await createRun('2027-02')
      const res = await call('payroll:deleteRun', { id: draft.id })
      expect(res).toEqual({ ok: true })
      expect(Object.keys(res)).toEqual(['ok'])
      expect(await backend.sql('SELECT COUNT(*) AS n FROM payroll_lines')).toEqual([{ n: 0 }])
      expect(await backend.sql('SELECT COUNT(*) AS n FROM payroll_runs')).toEqual([{ n: 0 }])
      expect(await auditOf(backend, 'payroll_run')).toEqual([])

      const run = await createRun('2027-02')
      await call('payroll:postRun', { runId: run.id, cashAccountCode: '1100' })
      const before = await snapshot(backend)
      expect(await call('payroll:deleteRun', { id: run.id })).toEqual(
        payrollError('PAYROLL_CONFLICT', 'run_not_draft')
      )
      expect(await call('payroll:deleteRun', { id: draft.id })).toEqual(
        payrollError('PAYROLL_NOT_FOUND', `payroll_run_not_found: ${draft.id}`)
      )
      await call('payroll:voidRun', { id: run.id })
      const voided = await snapshot(backend)
      expect(await call('payroll:deleteRun', { id: run.id })).toEqual(
        payrollError('PAYROLL_CONFLICT', 'run_not_draft')
      )
      expect(await snapshot(backend)).toEqual(voided)
      expect(before).not.toEqual(voided)
    })

    it('lists runs newest period first, then newest created, with totals and head counts', async () => {
      expect(await call('payroll:listRuns', {})).toEqual({ ok: true, runs: [] })
      const b = await createEmployee(BUDI_INPUT)
      await createEmployee(ANI_INPUT)
      const jan = await createRun('2027-01')
      await backend.setNow(T0 + 10)
      await call('payroll:postRun', { runId: jan.id, cashAccountCode: '1110' })
      await call('payroll:voidRun', { id: jan.id })
      await backend.setNow(T0 + 20)
      const jan2 = await createRun('2027-01')
      await call('payroll:updateEmployee', { id: b.id, isActive: false })
      const mar = await createRun('2027-03')
      const nov = await createRun('2026-11')
      const res = await call('payroll:listRuns', {})
      const head = (r: RunShape) => {
        const { lines, ...rest } = r
        return { ...rest, employees: lines.length }
      }
      const janVoid = okField<RunShape>(await call('payroll:getRun', { id: jan.id }), 'run')
      expect(res).toEqual({
        ok: true,
        runs: [head(mar), head(jan2), head(janVoid), head(nov)],
      })
      const first = (res.runs as Envelope[])[0] ?? {}
      expect(Object.keys(first)).toEqual([
        'id',
        'period',
        'status',
        'paidAt',
        'cashAccountCode',
        'totals',
        'employees',
      ])
      expect((res.runs as Envelope[]).map((r) => [r.period, r.status, r.employees])).toEqual([
        ['2027-03', 'draft', 1],
        ['2027-01', 'draft', 2],
        ['2027-01', 'void', 2],
        ['2026-11', 'draft', 1],
      ])
    })
  })

  describe('payroll:calculateThr', () => {
    it('sets a full month of wage for 12+ months of service and recomputes the line', async () => {
      const b = await createEmployee(BUDI_INPUT)
      await createEmployee({ ...ANI_INPUT, joinDate: Math.floor(Date.UTC(2026, 9, 1, 2) / 1000) })
      const run = await createRun('2027-03')
      const res = await call('payroll:calculateThr', { runId: run.id })
      const thrRun = okField<RunShape>(res, 'run')
      expect(Object.keys(res)).toEqual(['ok', 'run'])
      // Budi: 8.800.000 (salary + fixed allowances, not the daily Makan).
      // Ani joined 1 Oct 2026: 5 months -> 15.000.000 x 5 / 12 = 6.250.000.
      expect(thrRun.lines.map((l) => [l.employeeId === b.id, l.thr])).toEqual([
        [true, '8800000'],
        [false, '6250000'],
      ])
      expect(thrRun.lines[0]).toMatchObject({
        earnings: '18650000',
        taxableGross: '19049520',
        terRate: 8,
        pph21: '1523962',
        netPay: '16774038',
      })
      expect(thrRun.totals.earnings).toBe('39900000')
      expect(await call('payroll:getRun', { id: run.id })).toEqual({ ok: true, run: thrRun })
      // A manual edit afterwards sticks.
      const edited = okField<RunShape>(
        await call('payroll:updateLine', { lineId: thrRun.lines[1]?.id, thr: '1000000' }),
        'run'
      )
      expect(edited.lines[1]?.thr).toBe('1000000')
    })

    it('refuses unknown and non-draft runs without writing', async () => {
      await createEmployee(ANI_INPUT)
      const run = await createRun('2027-03')
      await call('payroll:postRun', { runId: run.id, cashAccountCode: '1100' })
      const before = await snapshot(backend)
      expect(await call('payroll:calculateThr', { runId: run.id })).toEqual(
        payrollError('PAYROLL_CONFLICT', 'run_not_draft')
      )
      expect(await call('payroll:calculateThr', { runId: 'x' })).toEqual(
        payrollError('PAYROLL_NOT_FOUND', 'payroll_run_not_found: x')
      )
      expect(await snapshot(backend)).toEqual(before)
    })
  })

  // ── request validation ──────────────────────────────────────────────────

  describe('request validation', () => {
    const emp = { name: 'A', ptkpStatus: 'TK/0', baseSalary: '1000' }
    const loan = VALID_PAYLOADS['payroll:createLoan'] as Record<string, unknown>
    const TABLE: Array<[string, unknown]> = [
      ['payroll:listEmployees', null],
      ['payroll:listEmployees', 'x'],
      ['payroll:listRuns', null],
      ['payroll:listRuns', 5],
      ['payroll:getConfig', null],
      ['payroll:getConfig', []],
      ['payroll:createEmployee', {}],
      ['payroll:createEmployee', null],
      ['payroll:createEmployee', { ptkpStatus: 'TK/0', baseSalary: '1' }],
      ['payroll:createEmployee', { ...emp, name: '' }],
      ['payroll:createEmployee', { ...emp, name: 'N'.repeat(161) }],
      ['payroll:createEmployee', { ...emp, name: 5 }],
      ['payroll:createEmployee', { name: 'A', baseSalary: '1' }],
      ['payroll:createEmployee', { ...emp, ptkpStatus: 'TK/4' }],
      ['payroll:createEmployee', { ...emp, ptkpStatus: 'k/0' }],
      ['payroll:createEmployee', { name: 'A', ptkpStatus: 'TK/0' }],
      ['payroll:createEmployee', { ...emp, baseSalary: '-1' }],
      ['payroll:createEmployee', { ...emp, baseSalary: '1e6' }],
      ['payroll:createEmployee', { ...emp, baseSalary: 1000 }],
      ['payroll:createEmployee', { ...emp, baseSalary: '1.000.000' }],
      ['payroll:createEmployee', { ...emp, baseSalary: '' }],
      ['payroll:createEmployee', { ...emp, baseSalary: ' 1' }],
      ['payroll:createEmployee', { ...emp, fixedAllowance: '1.' }],
      ['payroll:createEmployee', { ...emp, fixedAllowance: null }],
      ['payroll:createEmployee', { ...emp, nik: '1'.repeat(21) }],
      ['payroll:createEmployee', { ...emp, nik: 123 }],
      ['payroll:createEmployee', { ...emp, npwp: '2'.repeat(26) }],
      ['payroll:createEmployee', { ...emp, position: 'P'.repeat(81) }],
      ['payroll:createEmployee', { ...emp, bankName: 'B'.repeat(81) }],
      ['payroll:createEmployee', { ...emp, bankAccount: '3'.repeat(41) }],
      ['payroll:createEmployee', { ...emp, joinDate: -1 }],
      ['payroll:createEmployee', { ...emp, joinDate: 1.5 }],
      ['payroll:createEmployee', { ...emp, joinDate: '1700000000' }],
      ['payroll:createEmployee', { ...emp, endDate: -86400 }],
      ['payroll:createEmployee', { ...emp, bpjsKesehatan: 'yes' }],
      ['payroll:createEmployee', { ...emp, bpjsKetenagakerjaan: 1 }],
      ['payroll:createEmployee', { ...emp, overtimeEligible: 'true' }],
      ['payroll:createEmployee', { ...emp, annualLeave: '-1' }],
      ['payroll:createEmployee', { ...emp, annualLeave: 12 }],
      ['payroll:createEmployee', { ...emp, allowances: {} }],
      [
        'payroll:createEmployee',
        {
          ...emp,
          allowances: Array.from({ length: 21 }, () => ({ name: 'A', amount: '1', kind: 'fixed' })),
        },
      ],
      [
        'payroll:createEmployee',
        { ...emp, allowances: [{ name: '', amount: '1', kind: 'fixed' }] },
      ],
      [
        'payroll:createEmployee',
        { ...emp, allowances: [{ name: 'A'.repeat(81), amount: '1', kind: 'fixed' }] },
      ],
      [
        'payroll:createEmployee',
        { ...emp, allowances: [{ name: 'A', amount: 'x', kind: 'fixed' }] },
      ],
      [
        'payroll:createEmployee',
        { ...emp, allowances: [{ name: 'A', amount: '1', kind: 'weekly' }] },
      ],
      ['payroll:createEmployee', { ...emp, allowances: [{ name: 'A', amount: '1' }] }],
      ['payroll:updateEmployee', {}],
      ['payroll:updateEmployee', { id: '' }],
      ['payroll:updateEmployee', { id: 5 }],
      ['payroll:updateEmployee', { id: 'x', isActive: 'no' }],
      ['payroll:updateEmployee', { id: 'x', name: '' }],
      ['payroll:updateEmployee', { id: 'x', baseSalary: '-5' }],
      ['payroll:updateEmployee', { id: 'x', ptkpStatus: 'X' }],
      ['payroll:updateEmployee', { id: 'x', joinDate: -1 }],
      [
        'payroll:updateEmployee',
        {
          id: 'x',
          allowances: Array.from({ length: 21 }, () => ({ name: 'A', amount: '1', kind: 'daily' })),
        },
      ],
      ['payroll:getRun', {}],
      ['payroll:getRun', { id: '' }],
      ['payroll:getRun', { id: 1 }],
      ['payroll:createRun', {}],
      ['payroll:createRun', { period: '2027-13' }],
      ['payroll:createRun', { period: '2027-00' }],
      ['payroll:createRun', { period: '2027-1' }],
      ['payroll:createRun', { period: '27-01' }],
      ['payroll:createRun', { period: '2027-01-01' }],
      ['payroll:createRun', { period: 202701 }],
      ['payroll:createRun', { period: ' 2027-01' }],
      ['payroll:updateLine', {}],
      ['payroll:updateLine', { lineId: '' }],
      ['payroll:updateLine', { lineId: 'l', overtime: '-1' }],
      ['payroll:updateLine', { lineId: 'l', bonus: 1 }],
      ['payroll:updateLine', { lineId: 'l', thr: 'abc' }],
      ['payroll:updateLine', { lineId: 'l', otherDeduction: '1.' }],
      ['payroll:updateLine', { lineId: 'l', loanDeduction: '' }],
      ['payroll:updateLine', { lineId: 'l', unpaidDays: '-1' }],
      ['payroll:updateLine', { lineId: 'l', leaveDays: 'x' }],
      ['payroll:updateLine', { lineId: 'l', otWorkdayHours: 5 }],
      ['payroll:updateLine', { lineId: 'l', otWorkdayDays: '1e1' }],
      ['payroll:updateLine', { lineId: 'l', otRestdayHours: '-' }],
      ['payroll:updateLine', { lineId: 'l', otRestdayDays: null }],
      ['payroll:deleteRun', {}],
      ['payroll:deleteRun', { id: '' }],
      ['payroll:postRun', {}],
      ['payroll:postRun', { runId: '', cashAccountCode: '1100' }],
      ['payroll:postRun', { runId: 'r', cashAccountCode: '11' }],
      ['payroll:postRun', { runId: 'r', cashAccountCode: '1234567' }],
      ['payroll:postRun', { runId: 'r', cashAccountCode: 'abcd' }],
      ['payroll:postRun', { runId: 'r', cashAccountCode: 1100 }],
      ['payroll:postRun', { runId: 'r' }],
      ['payroll:voidRun', {}],
      ['payroll:voidRun', { id: '' }],
      ['payroll:calculateThr', {}],
      ['payroll:calculateThr', { runId: '' }],
      ['payroll:calculateThr', { id: 'r' }],
      ['payroll:listLoans', null],
      ['payroll:listLoans', { employeeId: 5 }],
      ['payroll:createLoan', {}],
      ['payroll:createLoan', { ...loan, employeeId: '' }],
      ['payroll:createLoan', { ...loan, employeeId: undefined }],
      ['payroll:createLoan', { ...loan, date: -1 }],
      ['payroll:createLoan', { ...loan, date: 1.5 }],
      ['payroll:createLoan', { ...loan, date: '1800000000' }],
      ['payroll:createLoan', { ...loan, amount: '-1' }],
      ['payroll:createLoan', { ...loan, amount: 5 }],
      ['payroll:createLoan', { ...loan, installment: 'x' }],
      ['payroll:createLoan', { ...loan, installment: undefined }],
      ['payroll:createLoan', { ...loan, note: 'n'.repeat(201) }],
      ['payroll:createLoan', { ...loan, note: 5 }],
      ['payroll:createLoan', { ...loan, cashAccountCode: '12' }],
      ['payroll:createLoan', { ...loan, cashAccountCode: undefined }],
      ['payroll:voidLoan', {}],
      ['payroll:voidLoan', { id: '' }],
      ['payroll:setConfig', null],
      ['payroll:setConfig', { kesEmployer: '-1' }],
      ['payroll:setConfig', { jkk: 0.24 }],
      ['payroll:setConfig', { jpCap: '1e7' }],
      ['payroll:setConfig', { workDaysPerMonth: '' }],
      ['payroll:setConfig', { overtimeDivisor: '173.' }],
      ['payroll:setConfig', { kesCap: null }],
    ]

    it('answers IPC_VALIDATION_FAILED for each malformed payload and writes nothing', async () => {
      const b = await createEmployee(BUDI_INPUT)
      const run = await createRun('2027-01')
      const before = await snapshot(backend)
      for (const [channel, payload] of TABLE) {
        const res = await call(channel, payload)
        expect(guard(res), `${channel} ${JSON.stringify(payload)}`).toEqual({
          ok: false,
          code: 'IPC_VALIDATION_FAILED',
        })
        expect(res.message, channel).toMatch(
          new RegExp(`^IPC payload failed schema validation for channel "${channel}"`)
        )
      }
      expect(await snapshot(backend)).toEqual(before)
      expect(b.id).toMatch(NANOID)
      expect(run.lines).toHaveLength(1)
    })

    it('ignores unknown keys (the schema strips them)', async () => {
      const res = await call('payroll:createEmployee', { ...emp, code: 'HACK', isActive: false })
      expect(res).toMatchObject({ ok: true, employee: { code: 'EMP-0001', isActive: true } })
      expect(await call('payroll:listRuns', { anything: 1 })).toEqual({ ok: true, runs: [] })
    })
  })

  // ── access ───────────────────────────────────────────────────────────────

  describe('access', () => {
    it('every channel needs a signed-in window', async () => {
      const before = await snapshot(backend)
      for (const channel of PAYROLL_CHANNELS) {
        expect(guard(await call(channel, VALID_PAYLOADS[channel], GUEST_WINDOW)), channel).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
        })
      }
      expect(await snapshot(backend)).toEqual(before)
    })

    it('every channel is admin only: staff cannot read or change another admin records', async () => {
      const b = await createEmployee(BUDI_INPUT)
      const run = await createRun('2027-01')
      const before = await snapshot(backend)
      const targeted: Record<string, unknown> = {
        ...VALID_PAYLOADS,
        'payroll:updateEmployee': { id: b.id, baseSalary: '1' },
        'payroll:getRun': { id: run.id },
        'payroll:updateLine': { lineId: run.lines[0]?.id, bonus: '99' },
        'payroll:deleteRun': { id: run.id },
        'payroll:postRun': { runId: run.id, cashAccountCode: '1100' },
        'payroll:calculateThr': { runId: run.id },
        'payroll:createLoan': {
          ...(VALID_PAYLOADS['payroll:createLoan'] as object),
          employeeId: b.id,
        },
      }
      for (const channel of PAYROLL_CHANNELS) {
        expect(await call(channel, targeted[channel], STAFF_WINDOW), channel).toMatchObject({
          ok: false,
          code: 'FORBIDDEN',
        })
      }
      expect(await snapshot(backend)).toEqual(before)
    })

    it('a second administrator may act on runs the first one drafted; the ledger names who posted', async () => {
      const admin2 = await backend.seedUser({
        username: 'admin2',
        password: 'admin2-pass-1',
        role: 'admin',
      })
      await login(backend, { username: 'admin2', password: 'admin2-pass-1' }, 4)
      await createEmployee(ANI_INPUT)
      const run = await createRun('2027-01')
      expect(
        (await call('payroll:postRun', { runId: run.id, cashAccountCode: '1100' }, 4)).ok
      ).toBe(true)
      expect([...new Set((await ledger(backend)).map((r) => r.postedBy))]).toEqual([admin2.id])
      expect((await auditOf(backend, 'payroll_run')).map((r) => r.actor)).toEqual([admin2.id])
    })
  })
})
