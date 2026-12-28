/**
 * Parity — payroll arithmetic corners (src/main/payroll/tax.ts and the
 * line computation in service.ts).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Covered:
 *   - TER brackets A / B / C at their inclusive upper bounds, the 34% top,
 *     half-up rounding of PPh 21, very large salaries;
 *   - BPJS: every contribution rounded half up, the Kesehatan and JP caps,
 *     Kesehatan / Ketenagakerjaan switched off;
 *   - the final period (December, or the month the employee leaves):
 *     Pasal 17 layers up to 35%, PKP rounded down to Rp1.000, biaya
 *     jabatan, year-to-date from posted runs, a refund posted as Dr 2310;
 *   - pro-rata for joining / leaving mid-month on Jakarta calendar days,
 *     the run window edges (and the quirks at them);
 *   - overtime (Kepmenaker 102/2004 multipliers), not-eligible employees,
 *     unpaid days capped at the wage, leave balance;
 *   - THR months of service and rounding;
 *   - postings that cannot balance (zero pay, negative net pay);
 *   - leaveTaken follows the local calendar year (time-zone dependent).
 *
 * Every instant is an explicit UTC or Jakarta wall-clock value.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ADMIN_WINDOW, invokeOutcome, signInBoth } from './fixtures'
import { BACKENDS, T0 } from './harness'
import {
  type EmployeeShape,
  jakarta,
  type LineShape,
  ledger,
  line,
  okField,
  periodEnd,
  snapshot,
  type Totals,
} from './payroll-kit'

vi.mock('electron', async () => {
  const { electronMock } = await import('./electron-mock')
  const { tmpdir: tmp } = await import('node:os')
  const { join: j } = await import('node:path')
  const dir = j(tmp(), 'erp-parity-ts-payroll-corners')
  return { ...electronMock, app: { ...electronMock.app, getPath: () => dir } }
})

interface RunShape {
  id: string
  period: string
  status: string
  paidAt: number | null
  cashAccountCode: string | null
  totals: Totals
  lines: LineShape[]
}

/** No BPJS at all: taxable gross = earnings. */
const NO_BPJS = { bpjsKesehatan: false, bpjsKetenagakerjaan: false }

describe.each(BACKENDS)('payroll corners ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    await signInBoth(backend)
  })

  afterEach(async () => {
    await backend.stop()
  })

  function call(channel: string, payload: unknown) {
    return backend.invoke(channel, payload, ADMIN_WINDOW)
  }

  async function hire(input: Record<string, unknown>): Promise<EmployeeShape> {
    return okField<EmployeeShape>(
      await call('payroll:createEmployee', { ptkpStatus: 'TK/0', ...NO_BPJS, ...input }),
      'employee'
    )
  }

  async function createRun(period: string): Promise<RunShape> {
    return okField<RunShape>(await call('payroll:createRun', { period }), 'run')
  }

  async function edit(
    lineId: string | undefined,
    fields: Record<string, string>
  ): Promise<RunShape> {
    return okField<RunShape>(await call('payroll:updateLine', { lineId, ...fields }), 'run')
  }

  async function post(runId: string): Promise<RunShape> {
    return okField<RunShape>(
      await call('payroll:postRun', { runId, cashAccountCode: '1100' }),
      'run'
    )
  }

  const tax = (l: LineShape | undefined) => [
    l?.employeeCode,
    l?.ptkpStatus,
    l?.terCategory,
    l?.terRate,
    l?.taxableGross,
    l?.pph21,
    l?.netPay,
  ]

  // ── TER ──────────────────────────────────────────────────────────────────

  it('TER brackets: inclusive upper bounds, category by PTKP status, half-up, the 34% top', async () => {
    const cases: Array<[string, string]> = [
      ['TK/0', '5400000'],
      ['TK/1', '5400001'],
      ['K/0', '5400200'],
      ['TK/0', '1400000000'],
      ['TK/0', '1400000001'],
      ['TK/2', '6200000'],
      ['TK/3', '6200001'],
      ['K/1', '9200000'],
      ['K/2', '9200001'],
      ['K/3', '6600000'],
      ['K/3', '6600001'],
      ['K/3', '1419000001'],
    ]
    for (const [i, [ptkpStatus, baseSalary]] of cases.entries()) {
      await hire({ name: `T${i}`, ptkpStatus, baseSalary })
    }
    const run = await createRun('2027-02')
    expect(run.lines.map(tax)).toEqual([
      ['EMP-0001', 'TK/0', 'A', 0, '5400000', '0', '5400000'],
      ['EMP-0002', 'TK/1', 'A', 0.25, '5400001', '13500', '5386501'],
      // 5.400.200 x 0,25% = 13.500,5 -> 13.501.
      ['EMP-0003', 'K/0', 'A', 0.25, '5400200', '13501', '5386699'],
      ['EMP-0004', 'TK/0', 'A', 33, '1400000000', '462000000', '938000000'],
      ['EMP-0005', 'TK/0', 'A', 34, '1400000001', '476000000', '924000001'],
      ['EMP-0006', 'TK/2', 'B', 0, '6200000', '0', '6200000'],
      ['EMP-0007', 'TK/3', 'B', 0.25, '6200001', '15500', '6184501'],
      ['EMP-0008', 'K/1', 'B', 1, '9200000', '92000', '9108000'],
      ['EMP-0009', 'K/2', 'B', 1.5, '9200001', '138000', '9062001'],
      ['EMP-0010', 'K/3', 'C', 0, '6600000', '0', '6600000'],
      ['EMP-0011', 'K/3', 'C', 0.25, '6600001', '16500', '6583501'],
      ['EMP-0012', 'K/3', 'C', 34, '1419000001', '482460000', '936540001'],
    ])
    expect(run.totals).toEqual({
      earnings: '4279200206',
      pph21: '1420749001',
      employeeBpjs: '0',
      employerBpjs: '0',
      otherDeduction: '0',
      loanDeduction: '0',
      netPay: '2858451205',
    })
    // A large run posts with every digit.
    await post(run.id)
    expect((await ledger(backend)).map((r) => [r.code, r.debit, r.credit])).toEqual([
      ['5200', '4279200206.0000', '0.0000'],
      ['1100', '0.0000', '2858451205.0000'],
      ['2310', '0.0000', '1420749001.0000'],
    ])
  })

  // ── BPJS ─────────────────────────────────────────────────────────────────

  it('BPJS: each contribution half up; Kesehatan capped at 12 jt, JP at the JP cap, JHT uncapped', async () => {
    const small = await hire({
      name: 'Kecil',
      baseSalary: '1000625',
      bpjsKesehatan: true,
      bpjsKetenagakerjaan: true,
    })
    const big = await hire({
      name: 'Besar',
      baseSalary: '20000000',
      bpjsKesehatan: true,
      bpjsKetenagakerjaan: true,
    })
    await hire({ name: 'Kes saja', baseSalary: '3000000', bpjsKesehatan: true })
    await hire({ name: 'TK saja', baseSalary: '3000000', bpjsKetenagakerjaan: true })
    const run = await createRun('2027-02')
    const [l1, l2, l3, l4] = run.lines
    expect(l1).toEqual(
      line({
        id: l1?.id ?? '',
        employeeId: small.id,
        employeeCode: 'EMP-0001',
        employeeName: 'Kecil',
        salary: '1000625',
        kesEmployer: '40025',
        // 10.006,25 / 37.023,125 / 20.012,5 / 2.401,5 / 3.001,875.
        kesEmployee: '10006',
        jhtEmployer: '37023',
        jhtEmployee: '20013',
        jpEmployer: '20013',
        jpEmployee: '10006',
        jkk: '2402',
        jkm: '3002',
        taxableGross: '1046054',
        netPay: '960600',
        employerBpjs: '102465',
      })
    )
    expect(l2).toEqual(
      line({
        id: l2?.id ?? '',
        employeeId: big.id,
        employeeCode: 'EMP-0002',
        employeeName: 'Besar',
        salary: '20000000',
        kesEmployer: '480000',
        kesEmployee: '120000',
        jhtEmployer: '740000',
        jhtEmployee: '400000',
        jpEmployer: '210948',
        jpEmployee: '105474',
        jkk: '48000',
        jkm: '60000',
        taxableGross: '20588000',
        terRate: 9,
        pph21: '1852920',
        netPay: '17521606',
        employerBpjs: '1538948',
      })
    )
    expect([l3?.kesEmployer, l3?.kesEmployee, l3?.jhtEmployee, l3?.jkk, l3?.employerBpjs]).toEqual([
      '120000',
      '30000',
      '0',
      '0',
      '120000',
    ])
    expect([l4?.kesEmployer, l4?.jhtEmployer, l4?.jpEmployee, l4?.jkm, l4?.employerBpjs]).toEqual([
      '0',
      '111000',
      '30000',
      '9000',
      '187200',
    ])
    expect(run.totals).toMatchObject({ employeeBpjs: '785499', employerBpjs: '1948613' })
  })

  // ── final period ─────────────────────────────────────────────────────────

  it('December true-up: Pasal 17 layers to 35%, PKP floored to Rp1.000, no TER rate', async () => {
    await hire({ name: 'Floor', ptkpStatus: 'K/0', baseSalary: '100000999' })
    await hire({ name: 'Layers', ptkpStatus: 'K/0', baseSalary: '400000000' })
    await hire({ name: 'Below PTKP', baseSalary: '4000000' })
    await hire({ name: 'Top', baseSalary: '6000000000' })
    await hire({
      name: 'With BPJS',
      ptkpStatus: 'TK/1',
      baseSalary: '80000000',
      bpjsKesehatan: true,
      bpjsKetenagakerjaan: true,
    })
    const run = await createRun('2026-12')
    expect(
      run.lines.map((l) => [l.finalPeriod, l.terCategory, l.terRate, l.pph21, l.netPay])
    ).toEqual([
      // neto 99.500.999 - PTKP 58,5 jt = 41.000.999 -> 41.000.000 x 5%.
      [true, 'A', null, '2050000', '97950999'],
      // PKP 341 jt: 3 jt + 28,5 jt + 22,75 jt.
      [true, 'A', null, '54250000', '345750000'],
      [true, 'A', null, '0', '4000000'],
      // PKP 5.945,5 M: 3 jt + 28,5 jt + 62,5 jt + 1.350 M + 330,925 jt.
      [true, 'A', null, '1774925000', '4225075000'],
      // Bruto 80.912.000 (JKK, JKM, Kes employer); neto after JHT + JP 78.706.526;
      // PKP 20.206.526 -> 20.206.000 x 5%.
      [true, 'A', null, '1010300', '77164226'],
    ])
    expect(run.lines[4]).toMatchObject({
      taxableGross: '80912000',
      jhtEmployee: '1600000',
      jpEmployee: '105474',
      kesEmployee: '120000',
    })
  })

  it('December refund: TER over-withheld earlier in the year comes back as a negative PPh 21 and Dr 2310', async () => {
    const e = await hire({ name: 'Refund', baseSalary: '10000000' })
    const nov = await createRun('2026-11')
    expect(tax(nov.lines[0])).toEqual(['EMP-0001', 'TK/0', 'A', 2, '10000000', '200000', '9800000'])
    await post(nov.id)
    // A draft (not posted) October does not count towards the year to date.
    await createRun('2026-10')
    const dec = await createRun('2026-12')
    expect(dec.lines[0]).toEqual(
      line({
        id: dec.lines[0]?.id ?? '',
        employeeId: e.id,
        employeeCode: 'EMP-0001',
        employeeName: 'Refund',
        salary: '10000000',
        terRate: null,
        pph21: '-200000',
        netPay: '10200000',
        finalPeriod: true,
      })
    )
    expect(dec.totals.pph21).toBe('-200000')
    const posted = await post(dec.id)
    expect(posted.paidAt).toBe(periodEnd(2026, 12))
    expect(
      (await ledger(backend))
        .filter((r) => r.refId === dec.id)
        .map((r) => [r.memo, r.code, r.debit, r.credit])
    ).toEqual([
      ['Payroll 2026-12', '5200', '10000000.0000', '0.0000'],
      ['Payroll 2026-12', '1100', '0.0000', '10200000.0000'],
      ['Payroll 2026-12', '2310', '200000.0000', '0.0000'],
    ])
    // A new year starts from zero.
    expect(tax((await createRun('2027-01')).lines[0])).toEqual([
      'EMP-0001',
      'TK/0',
      'A',
      2,
      '10000000',
      '200000',
      '9800000',
    ])
  })

  // ── pro-rata and the run window ──────────────────────────────────────────

  it('pro-rata on Jakarta calendar days; who is in the March run and why', async () => {
    const pay = {
      baseSalary: '3100000',
      allowances: [{ name: 'Makan', amount: '10000', kind: 'daily' }],
    }
    const joiner = await hire({ name: 'P1 joins 20th', ...pay, joinDate: jakarta(2027, 3, 20, 9) })
    const leaver = await hire({ name: 'P2 leaves 10th', ...pay, endDate: jakarta(2027, 3, 10) })
    const both = await hire({
      name: 'P3 5th to 25th',
      ...pay,
      joinDate: jakarta(2027, 3, 5),
      endDate: jakarta(2027, 3, 25),
    })
    const early = await hire({
      name: 'P4 joins 1 Apr 03:00',
      ...pay,
      joinDate: jakarta(2027, 4, 1, 3),
    })
    await hire({ name: 'P5 joins 1 Apr noon', ...pay, joinDate: jakarta(2027, 4, 1, 12) })
    await hire({ name: 'P6 left 28 Feb 23:59', ...pay, endDate: jakarta(2027, 2, 28, 23, 59) })
    const lastDay = await hire({
      name: 'P7 leaves 1 Mar 00:00',
      ...pay,
      endDate: jakarta(2027, 3, 1, 0),
    })
    const p8 = await hire({ name: 'P8 inactive', ...pay })
    await call('payroll:updateEmployee', { id: p8.id, isActive: false })
    const edge = await hire({
      name: 'P9 leaves 1 Apr noon',
      ...pay,
      endDate: jakarta(2027, 4, 1, 12),
    })

    const run = await createRun('2027-03')
    const view = (l: LineShape) => [
      l.employeeName,
      l.prorateDays,
      l.monthDays,
      l.salary,
      l.allowances[0]?.amount,
      l.finalPeriod,
      l.terRate,
    ]
    expect(run.lines.map(view)).toEqual([
      // 3.100.000 x 12/31; Makan for round(21 x 12/31) = 8 days.
      ['P1 joins 20th', 12, 31, '1200000', '80000', false, 0],
      ['P2 leaves 10th', 10, 31, '1000000', '70000', true, null],
      ['P3 5th to 25th', 21, 31, '2100000', '140000', true, null],
      // TS quirk: joining before noon on the 1st of the next month counts as a full March.
      ['P4 joins 1 Apr 03:00', null, null, '3100000', '210000', false, 0],
      ['P7 leaves 1 Mar 00:00', 1, 31, '100000', '10000', true, null],
      // TS quirk: leaving at noon on 1 April is a full March, yet March is the final period.
      ['P9 leaves 1 Apr noon', null, null, '3100000', '210000', true, null],
    ])
    expect(run.lines.map((l) => l.employeeId)).toEqual([
      joiner.id,
      leaver.id,
      both.id,
      early.id,
      lastDay.id,
      edge.id,
    ])
    expect(
      await backend.sql(
        'SELECT prorate_days, month_days, final_period, salary FROM payroll_lines WHERE employee_id = ?',
        [leaver.id]
      )
    ).toEqual([{ prorate_days: 10, month_days: 31, final_period: 1, salary: '1000000' }])
    // February (28 days): P6 is in it to the last minute, full month.
    const feb = await createRun('2027-02')
    expect(feb.lines.map((l) => [l.employeeName, l.prorateDays, l.salary])).toEqual([
      ['P2 leaves 10th', null, '3100000'],
      ['P6 left 28 Feb 23:59', null, '3100000'],
      // TS quirk: the end date's Jakarta day (1 March) is used as February's last day.
      ['P7 leaves 1 Mar 00:00', 1, '110714'],
      ['P9 leaves 1 Apr noon', null, '3100000'],
    ])
  })

  it('a leap February has 29 days', async () => {
    await hire({ name: 'Leap', baseSalary: '2900000', joinDate: jakarta(2028, 2, 20) })
    const run = await createRun('2028-02')
    expect([run.lines[0]?.prorateDays, run.lines[0]?.monthDays, run.lines[0]?.salary]).toEqual([
      10,
      29,
      '1000000',
    ])
  })

  // ── overtime, attendance ─────────────────────────────────────────────────

  it('overtime: workday 1.5x then 2x, rest day 2x / 3x / 4x, hourly = wage / 173', async () => {
    const o1 = await hire({ name: 'O1', baseSalary: '1730000' })
    await hire({ name: 'O2 not eligible', baseSalary: '1730000', overtimeEligible: false })
    await hire({ name: 'O3', baseSalary: '1000000' })
    const run = await createRun('2027-04')
    const [l1, l2, l3] = run.lines
    const hours = {
      otWorkdayHours: '5',
      otWorkdayDays: '2',
      otRestdayHours: '20',
      otRestdayDays: '2',
    }
    const r1 = await edit(l1?.id, hours)
    // (2 x 1.5 + 3 x 2) + (16 x 2 + 2 x 3 + 2 x 4) = 55 hours x 10.000.
    expect(r1.lines[0]).toEqual(
      line({
        id: l1?.id ?? '',
        employeeId: o1.id,
        employeeCode: 'EMP-0001',
        employeeName: 'O1',
        salary: '1730000',
        overtimePay: '550000',
        earnings: '2280000',
        ...hours,
      })
    )
    const r2 = await edit(l2?.id, hours)
    expect([r2.lines[1]?.overtimePay, r2.lines[1]?.earnings, r2.lines[1]?.otRestdayHours]).toEqual([
      '0',
      '1730000',
      '20',
    ])
    // One workday hour with no day count: 1 x 1.5 x 5.780,35 = 8.670,52.
    const r3 = await edit(l3?.id, { otWorkdayHours: '1' })
    expect(r3.lines[2]?.overtimePay).toBe('8671')
    // 10.5 rest-day hours, one day: 8 x 2 + 1 x 3 + 1.5 x 4 = 25 -> 144.508,67.
    const r4 = await edit(l3?.id, {
      otWorkdayHours: '0',
      otRestdayHours: '10.5',
      otRestdayDays: '0',
    })
    expect([
      r4.lines[2]?.overtimePay,
      r4.lines[2]?.otRestdayHours,
      r4.lines[2]?.otRestdayDays,
    ]).toEqual(['144509', '10.5', '0'])
    // A custom divisor.
    await call('payroll:setConfig', { overtimeDivisor: '200' })
    const r5 = await edit(l1?.id, {})
    expect(r5.lines[0]?.overtimePay).toBe('475750')
    expect(r5.totals.earnings).toBe('5080259')
  })

  it('unpaid days are capped at the wage and leave balance counts posted months only', async () => {
    const e = await hire({
      name: 'Absent',
      baseSalary: '1000000',
      annualLeave: '12',
      allowances: [{ name: 'Makan', amount: '15000', kind: 'daily' }],
    })
    const jan = await createRun('2027-01')
    const capped = await edit(jan.lines[0]?.id, { unpaidDays: '31', bonus: '250000' })
    // 1.000.000 / 21 x 31 = 1.476.190 -> capped at 1.000.000; no day present.
    expect(capped.lines[0]).toMatchObject({
      unpaidDeduction: '1000000',
      dailyAllowance: '0',
      earnings: '250000',
      netPay: '250000',
    })
    await edit(jan.lines[0]?.id, { unpaidDays: '0', leaveDays: '2.5' })
    await post(jan.id)
    const feb = await createRun('2027-02')
    expect(feb.lines[0]?.leaveBalance).toBe('9.5')
    await edit(feb.lines[0]?.id, { leaveDays: '3' })
    // An unposted month does not count, a posted later month does not count either.
    const mar = await createRun('2027-03')
    expect(mar.lines[0]?.leaveBalance).toBe('9.5')
    await post(mar.id)
    expect(
      okField<RunShape>(await call('payroll:getRun', { id: feb.id }), 'run').lines[0]?.leaveBalance
    ).toBe('9.5')
    expect(
      (await call('payroll:listEmployees', {})).employees as Array<{
        id: string
        leaveTaken: string
      }>
    ).toMatchObject([{ id: e.id }])
  })

  it('leaveTaken counts the local calendar year (time-zone dependent)', async () => {
    await hire({ name: 'Cuti', baseSalary: '1000000' })
    const jan = await createRun('2027-01')
    await edit(jan.lines[0]?.id, { leaveDays: '2' })
    await post(jan.id)
    // 2027-01-01T05:00Z: still 2026 west of UTC-5, 2027 east of it.
    const now = Math.floor(Date.UTC(2027, 0, 1, 5) / 1000)
    await backend.setNow(now)
    const year = new Date(now * 1000).getFullYear()
    expect(
      ((await call('payroll:listEmployees', {})).employees as Array<{ leaveTaken: string }>)[0]
        ?.leaveTaken
    ).toBe(year === 2027 ? '2.0' : '0.0')
  })

  // ── THR ──────────────────────────────────────────────────────────────────

  it('THR by months of service on Jakarta dates, pro-rata from one month, half up', async () => {
    await hire({
      name: 'T1 no join date',
      baseSalary: '6000000',
      fixedAllowance: '500000',
      allowances: [
        { name: 'Jabatan', amount: '1000000', kind: 'fixed' },
        { name: 'Makan', amount: '20000', kind: 'daily' },
      ],
    })
    await hire({ name: 'T2 8 months', baseSalary: '1000000', joinDate: jakarta(2026, 7, 15) })
    await hire({ name: 'T3 3 months', baseSalary: '1000002', joinDate: jakarta(2026, 12, 1) })
    await hire({ name: 'T4 this month', baseSalary: '3100000', joinDate: jakarta(2027, 3, 10) })
    await hire({ name: 'T5 years', baseSalary: '2000000', joinDate: jakarta(2020, 1, 1) })
    // Joined 31 March 2026 at 06:00 Jakarta (still 30 March in UTC): exactly 12 months.
    await hire({ name: 'T6 12 months', baseSalary: '1200000', joinDate: jakarta(2026, 3, 31, 6) })
    // Joined 1 April 2026: 11 months, the day of month is not reached.
    await hire({ name: 'T7 11 months', baseSalary: '1200000', joinDate: jakarta(2026, 4, 1) })
    const run = await createRun('2027-03')
    const thr = okField<RunShape>(await call('payroll:calculateThr', { runId: run.id }), 'run')
    expect(thr.lines.map((l) => [l.employeeName, l.thr])).toEqual([
      ['T1 no join date', '7500000'],
      ['T2 8 months', '666667'],
      ['T3 3 months', '250001'],
      ['T4 this month', '0'],
      ['T5 years', '2000000'],
      ['T6 12 months', '1200000'],
      ['T7 11 months', '1100000'],
    ])
    // THR moves T1 from 1,5% to 7%.
    expect(tax(run.lines[0])).toEqual([
      'EMP-0001',
      'TK/0',
      'A',
      1.5,
      '7920000',
      '118800',
      '7801200',
    ])
    expect(tax(thr.lines[0])).toEqual([
      'EMP-0001',
      'TK/0',
      'A',
      7,
      '15420000',
      '1079400',
      '14340600',
    ])
    expect(thr.lines[3]).toMatchObject({ prorateDays: 22, salary: '2200000', thr: '0' })
    // Calculating again gives the same figures; a manual value is overwritten.
    await edit(thr.lines[1]?.id, { thr: '5' })
    expect(okField<RunShape>(await call('payroll:calculateThr', { runId: run.id }), 'run')).toEqual(
      thr
    )
  })

  // ── postings that cannot balance ─────────────────────────────────────────

  it('TS quirk: a run with nothing to pay or a negative net pay fails in the ledger and stays draft', async () => {
    const z = await hire({ name: 'Zero', baseSalary: '0' })
    const run = await createRun('2027-01')
    const before = await snapshot(backend)
    expect(
      await invokeOutcome(
        backend,
        'payroll:postRun',
        { runId: run.id, cashAccountCode: '1100' },
        ADMIN_WINDOW
      )
    ).toEqual({
      kind: 'failure',
      message: 'line_must_be_single_sided: line 0 has both/neither debit+credit > 0',
    })
    expect(await snapshot(backend)).toEqual(before)

    await call('payroll:updateEmployee', { id: z.id, baseSalary: '1000000' })
    await edit(run.lines[0]?.id, { otherDeduction: '1500000' })
    const mid = await snapshot(backend)
    expect(
      await invokeOutcome(
        backend,
        'payroll:postRun',
        { runId: run.id, cashAccountCode: '1100' },
        ADMIN_WINDOW
      )
    ).toEqual({
      kind: 'failure',
      message:
        'invalid_line_amount: line 1 amount -500000.0000 must be a finite, non-negative decimal',
    })
    expect(await snapshot(backend)).toEqual(mid)
    expect((await call('payroll:getRun', { id: run.id })).run).toMatchObject({
      status: 'draft',
      totals: { netPay: '-500000', otherDeduction: '1500000' },
    })
  })
})
