/**
 * Parity — leave types, balances, requests, the unpaid-leave payroll hook
 * and the admins' `leaveRequestsPending` bell entry (plan leave-expenses).
 *
 * Covered, on both backends:
 *   - hr:getConfig / setConfig (`hr.config`, default off);
 *   - leave:listTypes / saveTypes (seeded annual / sick / unpaid; refusals);
 *   - leave:getBalances / setEntitlement: entitlement from the employee's
 *     annual leave, the type, or an override; taken / pending / remaining;
 *   - leave:createRequest: dates, half-day steps, calendar span, overlaps,
 *     balance; employee resolution; leave:listRequests / cancelRequest /
 *     decideRequest and their state rules;
 *   - ownership: staff see and change only their own employee's requests and
 *     balances;
 *   - payroll: setting off → createRun unchanged; on → approved unpaid
 *     requests flagged at approval fill unpaidDays in the next run with
 *     exactly the figures of a hand-entered line; the stamp blocks cancel;
 *     deleteRun / voidRun release it; a later run picks it up again;
 *   - notifications:list `leaveRequestsPending` for admins only;
 *   - gates and validation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BACKENDS, type Envelope, T0 } from './harness'
import {
  ADMIN_WINDOW,
  adminRequired,
  auditActions,
  call,
  EMP_A,
  EMP_B,
  EMP_C,
  EMP_OFF,
  err,
  GUEST_WINDOW,
  KASIR_WINDOW,
  linkUsers,
  NANOID,
  ok,
  STAFF_WINDOW,
  seedHr,
  signInAll,
  type Users,
  unauthenticated,
} from './hr-kit'
import { invalid, LEAVE_EXPENSE_CHANNELS, refused } from './people-kit'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const ID = expect.stringMatching(NANOID)

const TYPES = [
  {
    id: 'lt-annual',
    systemKey: 'annual',
    name: null,
    isPaid: true,
    trackBalance: true,
    daysPerYear: null,
    isActive: true,
    sortOrder: 0,
  },
  {
    id: 'lt-sick',
    systemKey: 'sick',
    name: null,
    isPaid: true,
    trackBalance: false,
    daysPerYear: null,
    isActive: true,
    sortOrder: 1,
  },
  {
    id: 'lt-unpaid',
    systemKey: 'unpaid',
    name: null,
    isPaid: false,
    trackBalance: false,
    daysPerYear: null,
    isActive: true,
    sortOrder: 2,
  },
]

describe.each(BACKENDS)('leave ($name backend)', (backend) => {
  let users: Users

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    users = await signInAll(backend)
    await seedHr(backend)
    await linkUsers(backend, users)
  })

  afterEach(async () => {
    await backend.stop()
  })

  async function request(
    payload: Record<string, unknown>,
    sender: number = STAFF_WINDOW
  ): Promise<Envelope> {
    return (await ok(backend, 'leave:createRequest', payload, sender)).request as Envelope
  }

  async function decide(id: unknown, decision: 'approve' | 'reject', note?: string) {
    const res = await ok(backend, 'leave:decideRequest', {
      id,
      decision,
      ...(note === undefined ? {} : { note }),
    })
    return res.request as Envelope
  }

  async function setConfig(on: boolean): Promise<void> {
    await ok(backend, 'hr:setConfig', { unpaidLeavePayroll: on })
  }

  async function balances(payload: Record<string, unknown>, sender: number = STAFF_WINDOW) {
    return (await ok(backend, 'leave:getBalances', payload, sender)).balances as Envelope[]
  }

  function balance(over: Record<string, unknown>): Envelope {
    return {
      leaveTypeId: 'lt-annual',
      systemKey: 'annual',
      name: null,
      isPaid: true,
      trackBalance: true,
      entitled: '12.00',
      taken: '0.00',
      pending: '0.00',
      remaining: '12.00',
      ...over,
    }
  }

  // ── config and types ─────────────────────────────────────────────────────

  it('config: the unpaid-leave payroll switch is off until an admin turns it on', async () => {
    expect(await call(backend, 'hr:getConfig', {})).toEqual({
      ok: true,
      config: { unpaidLeavePayroll: false },
    })
    expect(await call(backend, 'hr:setConfig', { unpaidLeavePayroll: true })).toEqual({
      ok: true,
      config: { unpaidLeavePayroll: true },
    })
    expect(await call(backend, 'hr:getConfig', {})).toEqual({
      ok: true,
      config: { unpaidLeavePayroll: true },
    })
    const rows = await backend.sql<{ value: string }>(
      "SELECT value FROM settings WHERE key = 'hr.config'"
    )
    expect(JSON.parse(rows[0]?.value ?? 'null')).toEqual({ unpaidLeavePayroll: true })
  })

  it('types: lists the seeded types and saves the list; refusals write nothing', async () => {
    expect(await call(backend, 'leave:listTypes', {}, STAFF_WINDOW)).toEqual({
      ok: true,
      types: TYPES,
    })
    const keep = (t: (typeof TYPES)[number]) => ({
      id: t.id,
      isPaid: t.isPaid,
      trackBalance: t.trackBalance,
      daysPerYear: null,
      isActive: true,
    })
    const [annual, sick, unpaid] = TYPES as [
      (typeof TYPES)[number],
      (typeof TYPES)[number],
      (typeof TYPES)[number],
    ]
    const saved = await ok(backend, 'leave:saveTypes', {
      types: [
        keep(annual),
        { ...keep(sick), name: '  Sakit  ' },
        {
          name: 'Cuti menikah',
          isPaid: true,
          trackBalance: true,
          daysPerYear: '3',
          isActive: true,
        },
        { ...keep(unpaid), isActive: false },
      ],
    })
    expect(saved.types).toEqual([
      annual,
      { ...sick, name: 'Sakit' },
      {
        id: ID,
        systemKey: null,
        name: 'Cuti menikah',
        isPaid: true,
        trackBalance: true,
        daysPerYear: '3.00',
        isActive: true,
        sortOrder: 2,
      },
      { ...unpaid, isActive: false, sortOrder: 3 },
    ])
    expect(
      ((await ok(backend, 'leave:listTypes', {}, STAFF_WINDOW)).types as Envelope[]).length
    ).toBe(3)
    expect(
      ((await ok(backend, 'leave:listTypes', { includeInactive: true })).types as Envelope[]).length
    ).toBe(4)
    const all = ((saved.types as Envelope[]) ?? []).map((t) => ({
      id: t.id,
      isPaid: t.isPaid,
      trackBalance: t.trackBalance,
      daysPerYear: t.daysPerYear,
      isActive: true,
    }))
    const save = (types: unknown[], expected: Envelope) =>
      refused(backend, 'leave:saveTypes', { types }, expected)
    await save([...all, { ...all[0], id: 'nope' }], err('LEAVE_NOT_FOUND', 'type_not_found: nope'))
    await save([...all, all[1]], err('LEAVE_INVALID_INPUT', 'type_duplicate: lt-sick'))
    await save(all.slice(0, 3), err('LEAVE_INVALID_INPUT', 'type_missing: lt-unpaid'))
    await save(
      [...all, { isPaid: true, trackBalance: false, daysPerYear: null, isActive: true }],
      err('LEAVE_INVALID_INPUT', 'type_name_required')
    )
    await save(
      [
        ...all,
        { name: 'Ibadah', isPaid: true, trackBalance: true, daysPerYear: null, isActive: true },
      ],
      err('LEAVE_INVALID_INPUT', 'days_per_year_required')
    )
    await save(
      [
        ...all,
        { name: 'Ibadah', isPaid: true, trackBalance: true, daysPerYear: '1.25', isActive: true },
      ],
      err('LEAVE_INVALID_INPUT', 'invalid_days')
    )
    expect(await auditActions(backend, ['leave_types'])).toEqual([['leave_types', 'save']])
  })

  // ── balances ─────────────────────────────────────────────────────────────

  it('balances: entitlement from the employee, the type or an override; taken and pending', async () => {
    const untracked = (id: string, key: string, isPaid: boolean) => ({
      leaveTypeId: id,
      systemKey: key,
      name: null,
      isPaid,
      trackBalance: false,
      entitled: null,
      taken: '0.00',
      pending: '0.00',
      remaining: null,
    })
    expect(await call(backend, 'leave:getBalances', { year: 2027 }, STAFF_WINDOW)).toEqual({
      ok: true,
      employeeId: EMP_A,
      year: 2027,
      balances: [
        balance({}),
        untracked('lt-sick', 'sick', true),
        untracked('lt-unpaid', 'unpaid', false),
      ],
    })
    const r = await request({
      leaveTypeId: 'lt-annual',
      startDate: '2027-02-01',
      endDate: '2027-02-02',
      days: '2',
    })
    expect((await balances({ year: 2027 }))[0]).toEqual(
      balance({ pending: '2.00', remaining: '10.00' })
    )
    await decide(r.id, 'approve')
    expect((await balances({ year: 2027 }))[0]).toEqual(
      balance({ taken: '2.00', remaining: '10.00' })
    )
    expect(
      await call(backend, 'leave:setEntitlement', {
        employeeId: EMP_A,
        leaveTypeId: 'lt-annual',
        year: 2027,
        days: '14.5',
      })
    ).toEqual({
      ok: true,
      balance: balance({ entitled: '14.50', taken: '2.00', remaining: '12.50' }),
    })
    expect((await balances({ year: 2027 }))[0]).toMatchObject({ entitled: '14.50' })
    await ok(backend, 'leave:setEntitlement', {
      employeeId: EMP_A,
      leaveTypeId: 'lt-annual',
      year: 2027,
      days: null,
    })
    expect((await balances({ year: 2027 }))[0]).toMatchObject({ entitled: '12.00' })
    expect((await balances({ year: 2028 }))[0]).toEqual(balance({}))
    await backend.exec("UPDATE employees SET annual_leave = '14.5' WHERE id = ?", [EMP_B])
    expect((await balances({ year: 2027 }, KASIR_WINDOW))[0]).toEqual(
      balance({ entitled: '14.50', remaining: '14.50' })
    )
    expect((await balances({ year: 2027, employeeId: EMP_B }, ADMIN_WINDOW))[0]).toMatchObject({
      entitled: '14.50',
    })
    const ent = { employeeId: EMP_A, leaveTypeId: 'lt-annual', year: 2027, days: '5' }
    await refused(
      backend,
      'leave:setEntitlement',
      { ...ent, leaveTypeId: 'lt-sick' },
      err('LEAVE_INVALID_INPUT', 'type_not_tracked: lt-sick')
    )
    await refused(
      backend,
      'leave:setEntitlement',
      { ...ent, days: '1.3' },
      err('LEAVE_INVALID_INPUT', 'invalid_days')
    )
    await refused(
      backend,
      'leave:setEntitlement',
      { ...ent, employeeId: 'ghost' },
      err('HR_NOT_FOUND', 'employee_not_found: ghost')
    )
    await refused(
      backend,
      'leave:setEntitlement',
      { ...ent, leaveTypeId: 'nope' },
      err('LEAVE_NOT_FOUND', 'type_not_found: nope')
    )
    await refused(
      backend,
      'leave:getBalances',
      { year: 2027, employeeId: EMP_B },
      err('FORBIDDEN', 'hr_employee_forbidden'),
      STAFF_WINDOW
    )
    await refused(
      backend,
      'leave:getBalances',
      { year: 2027 },
      err('HR_NO_EMPLOYEE_LINK', 'no_employee_link'),
      ADMIN_WINDOW
    )
  })

  // ── requests ─────────────────────────────────────────────────────────────

  it('creates requests and refuses bad dates, days, overlaps and balance overruns', async () => {
    const first = await request({
      leaveTypeId: 'lt-annual',
      startDate: '2027-02-01',
      endDate: '2027-02-03',
      days: '2.5',
      reason: '  liburan  ',
    })
    expect(first).toEqual({
      id: ID,
      employeeId: EMP_A,
      employeeCode: 'EMP-0001',
      employeeName: 'Siti Rahma',
      leaveTypeId: 'lt-annual',
      leaveTypeKey: 'annual',
      leaveTypeName: null,
      isPaid: true,
      startDate: '2027-02-01',
      endDate: '2027-02-03',
      days: '2.50',
      reason: 'liburan',
      status: 'submitted',
      requestedByUserId: users.staffId,
      decidedByName: null,
      decidedAt: null,
      decisionNote: null,
      deductInPayroll: false,
      payrollRunId: null,
      createdAt: T0,
      updatedAt: T0,
    })
    const base = {
      leaveTypeId: 'lt-annual',
      startDate: '2027-03-01',
      endDate: '2027-03-02',
      days: '1',
    }
    const refuse = (payload: Record<string, unknown>, expected: Envelope, sender = STAFF_WINDOW) =>
      refused(backend, 'leave:createRequest', { ...base, ...payload }, expected, sender)
    await refuse({ leaveTypeId: 'nope' }, err('LEAVE_NOT_FOUND', 'type_not_found: nope'))
    await refuse({ endDate: '2027-02-28' }, err('LEAVE_INVALID_INPUT', 'invalid_dates'))
    await refuse(
      { startDate: '2027-12-31', endDate: '2028-01-01' },
      err('LEAVE_INVALID_INPUT', 'invalid_dates')
    )
    await refuse({ days: '0.3' }, err('LEAVE_INVALID_INPUT', 'invalid_days'))
    await refuse({ days: '2.5' }, err('LEAVE_INVALID_INPUT', 'invalid_days'))
    await refuse(
      { startDate: '2027-02-03', endDate: '2027-02-04' },
      err('LEAVE_OVERLAP', `leave_overlap: ${first.id}`)
    )
    await refuse(
      { startDate: '2027-03-01', endDate: '2027-03-12', days: '10' },
      err('LEAVE_BALANCE_EXCEEDED', 'leave_balance_exceeded: 9.50')
    )
    await refuse({ employeeId: EMP_B }, err('FORBIDDEN', 'hr_employee_forbidden'))
    await refuse(
      { employeeId: EMP_OFF },
      err('HR_NOT_FOUND', `employee_not_found: ${EMP_OFF}`),
      ADMIN_WINDOW
    )
    await refuse({}, err('HR_NO_EMPLOYEE_LINK', 'no_employee_link'), ADMIN_WINDOW)
    const sick = await request({
      ...base,
      leaveTypeId: 'lt-sick',
      startDate: '2027-03-01',
      endDate: '2027-03-12',
      days: '10',
    })
    expect(sick).toMatchObject({ days: '10.00', leaveTypeKey: 'sick' })
    const forJoko = await request({ ...base, employeeId: EMP_C }, ADMIN_WINDOW)
    expect(forJoko).toMatchObject({ employeeId: EMP_C, requestedByUserId: users.rootId })
    await ok(backend, 'leave:cancelRequest', { id: first.id }, STAFF_WINDOW)
    const again = await request({
      ...base,
      startDate: '2027-02-03',
      endDate: '2027-02-04',
      days: '2',
    })
    expect(again.status).toBe('submitted')
  })

  it('requests: staff see and change only their own; lists, cancels and decides', async () => {
    const mine = await request({
      leaveTypeId: 'lt-annual',
      startDate: '2027-02-01',
      endDate: '2027-02-01',
      days: '1',
    })
    const theirs = await request(
      { leaveTypeId: 'lt-sick', startDate: '2027-03-01', endDate: '2027-03-01', days: '1' },
      KASIR_WINDOW
    )
    const ids = async (payload: Record<string, unknown>, sender: number) =>
      ((await ok(backend, 'leave:listRequests', payload, sender)).requests as Envelope[]).map(
        (r) => r.id
      )
    expect(await ids({}, KASIR_WINDOW)).toEqual([theirs.id])
    expect(await ids({}, ADMIN_WINDOW)).toEqual([theirs.id, mine.id])
    expect(await ids({ employeeId: EMP_A }, ADMIN_WINDOW)).toEqual([mine.id])
    expect(await ids({ year: 2028 }, ADMIN_WINDOW)).toEqual([])
    await refused(
      backend,
      'leave:listRequests',
      { employeeId: EMP_A },
      err('FORBIDDEN', 'hr_employee_forbidden'),
      KASIR_WINDOW
    )
    await refused(
      backend,
      'leave:cancelRequest',
      { id: mine.id },
      err('LEAVE_NOT_FOUND', `leave_request_not_found: ${mine.id}`),
      KASIR_WINDOW
    )
    await backend.setNow(T0 + 60)
    const rejected = await decide(theirs.id, 'reject', '  sibuk  ')
    expect(rejected).toMatchObject({
      status: 'rejected',
      decidedByName: 'Rina Admin',
      decidedAt: T0 + 60,
      decisionNote: 'sibuk',
      updatedAt: T0 + 60,
    })
    await refused(
      backend,
      'leave:decideRequest',
      { id: theirs.id, decision: 'approve' },
      err('LEAVE_CONFLICT', `leave_not_submitted: ${theirs.id}`)
    )
    await refused(
      backend,
      'leave:cancelRequest',
      { id: theirs.id },
      err('LEAVE_CONFLICT', `leave_not_cancellable: ${theirs.id}`),
      KASIR_WINDOW
    )
    expect(await ids({ status: 'rejected' }, ADMIN_WINDOW)).toEqual([theirs.id])
    expect((await decide(mine.id, 'approve')).status).toBe('approved')
    await refused(
      backend,
      'leave:cancelRequest',
      { id: mine.id },
      err('LEAVE_CONFLICT', `leave_not_cancellable: ${mine.id}`),
      STAFF_WINDOW
    )
    const cancelled = await ok(backend, 'leave:cancelRequest', { id: mine.id })
    expect((cancelled.request as Envelope).status).toBe('cancelled')
    const own = await request({
      leaveTypeId: 'lt-sick',
      startDate: '2027-04-01',
      endDate: '2027-04-01',
      days: '0.5',
    })
    expect(
      ((await ok(backend, 'leave:cancelRequest', { id: own.id }, STAFF_WINDOW)).request as Envelope)
        .status
    ).toBe('cancelled')
    await refused(
      backend,
      'leave:decideRequest',
      { id: 'ghost', decision: 'approve' },
      err('LEAVE_NOT_FOUND', 'leave_request_not_found: ghost')
    )
    expect(await auditActions(backend, ['leave_request'])).toEqual([
      ['leave_request', 'create'],
      ['leave_request', 'create'],
      ['leave_request', 'update'],
      ['leave_request', 'update'],
      ['leave_request', 'update'],
      ['leave_request', 'create'],
      ['leave_request', 'update'],
    ])
  })

  // ── payroll ──────────────────────────────────────────────────────────────

  describe('payroll', () => {
    async function createRun(period: string): Promise<Envelope> {
      return (await ok(backend, 'payroll:createRun', { period })).run as Envelope
    }

    function lineOf(run: Envelope, employeeId: string): Envelope {
      const line = (run.lines as Envelope[]).find((l) => l.employeeId === employeeId)
      if (!line) throw new Error(`no line for ${employeeId}`)
      return line
    }

    function withoutId(line: Envelope): Envelope {
      const { id: _id, ...rest } = line
      return rest
    }

    async function runIdOf(id: unknown): Promise<unknown> {
      const rows = await backend.sql<{ payroll_run_id: string | null }>(
        'SELECT payroll_run_id FROM leave_requests WHERE id = ?',
        [id]
      )
      return rows[0]?.payroll_run_id
    }

    it('unpaid leave flows into the next payroll run only when the setting is on', async () => {
      // A daily meal allowance makes the days present visible (21 work days a month).
      await backend.exec(
        `INSERT INTO employee_allowances (id, employee_id, name, amount, kind, sort)
         VALUES ('al-makan', ?, 'Makan', '50000', 'daily', 0)`,
        [EMP_A]
      )
      const meal = (amount: string) => [{ name: 'Makan', kind: 'daily', rate: '50000', amount }]
      // Off: approved unpaid leave is not flagged and payroll is unchanged.
      const u1 = await request({
        leaveTypeId: 'lt-unpaid',
        startDate: '2027-01-05',
        endDate: '2027-01-06',
        days: '2',
      })
      expect((await decide(u1.id, 'approve')).deductInPayroll).toBe(false)
      const off = await createRun('2027-01')
      expect(lineOf(off, EMP_A)).toMatchObject({
        unpaidDays: '0',
        unpaidDeduction: '0',
        dailyAllowance: '1050000',
        allowances: meal('1050000'),
      })
      expect(await runIdOf(u1.id)).toBeNull()
      await ok(backend, 'payroll:deleteRun', { id: off.id })

      // On: flagged at approval; picked up by the next run.
      await setConfig(true)
      const u2 = await request({
        leaveTypeId: 'lt-unpaid',
        startDate: '2027-01-20',
        endDate: '2027-01-21',
        days: '2',
      })
      expect((await decide(u2.id, 'approve')).deductInPayroll).toBe(true)
      const paid = await request({
        leaveTypeId: 'lt-annual',
        startDate: '2027-01-25',
        endDate: '2027-01-25',
        days: '1',
      })
      expect((await decide(paid.id, 'approve')).deductInPayroll).toBe(false)
      const u3 = await request({
        leaveTypeId: 'lt-unpaid',
        startDate: '2027-02-03',
        endDate: '2027-02-03',
        days: '1',
      })
      expect((await decide(u3.id, 'approve')).deductInPayroll).toBe(true)

      const on = await createRun('2027-01')
      const lineOn = lineOf(on, EMP_A)
      // 6 300 000 / 21 × 2 = 600 000; meals for 21 − 2 = 19 days.
      expect(lineOn).toMatchObject({
        unpaidDays: '2',
        leaveDays: '0',
        unpaidDeduction: '600000',
        dailyAllowance: '950000',
        allowances: meal('950000'),
      })
      expect(lineOf(on, EMP_B)).toMatchObject({ unpaidDays: '0' })
      expect(await runIdOf(u2.id)).toBe(on.id)
      expect(await runIdOf(u1.id)).toBeNull()
      expect(await runIdOf(u3.id)).toBeNull()
      const listed = (await ok(backend, 'leave:listRequests', {}, STAFF_WINDOW))
        .requests as Envelope[]
      expect(listed.find((r) => r.id === u2.id)).toMatchObject({ payrollRunId: on.id })
      await refused(
        backend,
        'leave:cancelRequest',
        { id: u2.id },
        err('LEAVE_CONFLICT', `leave_in_payroll: ${u2.id}`)
      )

      // The same figures as a hand-entered unpaid-days line.
      await ok(backend, 'payroll:deleteRun', { id: on.id })
      expect(await runIdOf(u2.id)).toBeNull()
      await setConfig(false)
      const manual = await createRun('2027-01')
      expect(lineOf(manual, EMP_A)).toMatchObject({ unpaidDays: '0' })
      const edited = (
        await ok(backend, 'payroll:updateLine', {
          lineId: lineOf(manual, EMP_A).id,
          unpaidDays: '2',
        })
      ).run as Envelope
      expect(withoutId(lineOf(edited, EMP_A))).toEqual(withoutId(lineOn))
      expect(await runIdOf(u2.id)).toBeNull()
      await ok(backend, 'payroll:deleteRun', { id: manual.id })

      // Void releases the stamp; the next run picks up everything due.
      await setConfig(true)
      const jan = await createRun('2027-01')
      expect(await runIdOf(u2.id)).toBe(jan.id)
      await ok(backend, 'payroll:postRun', { runId: jan.id, cashAccountCode: '1100' })
      await ok(backend, 'payroll:voidRun', { id: jan.id })
      expect(await runIdOf(u2.id)).toBeNull()
      const feb = await createRun('2027-02')
      expect(lineOf(feb, EMP_A)).toMatchObject({
        unpaidDays: '3',
        unpaidDeduction: '900000',
        dailyAllowance: '900000',
      })
      expect(await runIdOf(u2.id)).toBe(feb.id)
      expect(await runIdOf(u3.id)).toBe(feb.id)
      expect(await runIdOf(u1.id)).toBeNull()

      // A line holds at most 31 days; what does not fit waits for a later run.
      const march = await request({
        leaveTypeId: 'lt-unpaid',
        startDate: '2027-03-01',
        endDate: '2027-03-31',
        days: '31',
      })
      expect((await decide(march.id, 'approve')).deductInPayroll).toBe(true)
      const april = await request({
        leaveTypeId: 'lt-unpaid',
        startDate: '2027-04-01',
        endDate: '2027-04-01',
        days: '1',
      })
      expect((await decide(april.id, 'approve')).deductInPayroll).toBe(true)
      const apr = await createRun('2027-04')
      expect(lineOf(apr, EMP_A)).toMatchObject({
        unpaidDays: '31',
        dailyAllowance: '0',
        allowances: meal('0'),
      })
      expect(await runIdOf(march.id)).toBe(apr.id)
      expect(await runIdOf(april.id)).toBeNull()
    })
  })

  // ── notifications ────────────────────────────────────────────────────────

  it('notifications: leaveRequestsPending for admins only', async () => {
    const r = await request({
      leaveTypeId: 'lt-annual',
      startDate: '2027-02-01',
      endDate: '2027-02-02',
      days: '2',
    })
    const pending = async (sender: number) =>
      ((await ok(backend, 'notifications:list', {}, sender)).notifications as Envelope[]).find(
        (n) => n.kind === 'leaveRequestsPending'
      )
    expect(await pending(ADMIN_WINDOW)).toEqual({
      kind: 'leaveRequestsPending',
      severity: 'info',
      count: 1,
      total: null,
      entries: [
        {
          id: r.id,
          refType: 'leave_request',
          label: 'Siti Rahma',
          sublabel: '2027-02-01..2027-02-02',
          amount: null,
          dateUtc: T0,
          days: null,
        },
      ],
    })
    const kinds = ((await ok(backend, 'notifications:list', {})).notifications as Envelope[]).map(
      (n) => n.kind as string
    )
    const at = kinds.indexOf('leaveRequestsPending')
    for (const after of ['expenseClaimsPending', 'staleDrafts', 'recurringDue']) {
      if (kinds.includes(after)) expect(kinds.indexOf(after), after).toBeGreaterThan(at)
    }
    for (const before of ['lowStock', 'workOrdersOverdue', 'crmActivities']) {
      if (kinds.includes(before)) expect(kinds.indexOf(before), before).toBeLessThan(at)
    }
    expect(await pending(STAFF_WINDOW)).toBeUndefined()
    await decide(r.id, 'approve')
    expect(await pending(ADMIN_WINDOW)).toBeUndefined()
  })

  // ── gates and validation ────────────────────────────────────────────────

  it('sign-in and admin gates', async () => {
    const leave = LEAVE_EXPENSE_CHANNELS.filter(([c]) => !c.startsWith('expenses:'))
    expect(leave).toHaveLength(10)
    for (const [channel] of leave) {
      expect(await call(backend, channel, {}, GUEST_WINDOW)).toEqual(unauthenticated(channel))
    }
    for (const [channel, policy] of leave) {
      const res = await call(backend, channel, {}, STAFF_WINDOW)
      if (policy === 'admin') expect(res, channel).toEqual(adminRequired(channel))
      else expect(['UNAUTHENTICATED', 'FORBIDDEN'], channel).not.toContain(res.code)
    }
  })

  it('validates the payloads', async () => {
    await invalid(backend, 'hr:setConfig', [{}, { unpaidLeavePayroll: 'yes' }])
    await invalid(backend, 'leave:saveTypes', [
      { types: [] },
      { types: [{ id: 'lt-annual', isPaid: true, trackBalance: true, isActive: true }] },
      {
        types: [
          {
            name: 'x'.repeat(61),
            isPaid: true,
            trackBalance: false,
            daysPerYear: null,
            isActive: true,
          },
        ],
      },
      {
        types: [{ name: 'x', isPaid: true, trackBalance: true, daysPerYear: '-1', isActive: true }],
      },
    ])
    await invalid(
      backend,
      'leave:getBalances',
      [{}, { year: 1999 }, { year: 2027.5 }],
      STAFF_WINDOW
    )
    await invalid(backend, 'leave:setEntitlement', [
      { employeeId: EMP_A, leaveTypeId: 'lt-annual', year: 2027 },
      { employeeId: EMP_A, leaveTypeId: 'lt-annual', year: 2027, days: '-1' },
    ])
    const req = {
      leaveTypeId: 'lt-annual',
      startDate: '2027-02-01',
      endDate: '2027-02-01',
      days: '1',
    }
    await invalid(
      backend,
      'leave:createRequest',
      [
        { ...req, days: '0' },
        { ...req, days: '-1' },
        { ...req, startDate: '2027-02-30x' },
        { ...req, endDate: '01-02-2027' },
        { ...req, reason: 'x'.repeat(501) },
        { startDate: '2027-02-01', endDate: '2027-02-01', days: '1' },
      ],
      STAFF_WINDOW
    )
    await invalid(
      backend,
      'leave:listRequests',
      [{ status: 'draft' }, { year: 3000 }],
      STAFF_WINDOW
    )
    await invalid(backend, 'leave:cancelRequest', [{}, { id: '' }], STAFF_WINDOW)
    await invalid(backend, 'leave:decideRequest', [
      { id: 'x', decision: 'maybe' },
      { id: 'x' },
      { id: 'x', decision: 'approve', note: 'x'.repeat(501) },
    ])
  })
})
