/**
 * Parity — user ↔ employee links, clock in/out, attendance corrections,
 * machine punch import and the monthly report (plan crm-attendance).
 *
 * Covered, on both backends:
 *   - hr:me (linked active employee or null), hr:listEmployeeLinks,
 *     hr:setEmployeeUser (link, relink, unlink, refusals);
 *   - attendance:clockIn / clockOut: once each per region-local day
 *     (Asia/Jakarta: 00:30 local is already the next day), refusals,
 *     no link → HR_NO_EMPLOYEE_LINK;
 *   - attendance:list: staff only their own employee (IDOR → FORBIDDEN),
 *     admins one or all;
 *   - attendance:save / delete (manual corrections) and their refusals;
 *   - attendance:importPunches: case-insensitive code match, inactive and
 *     unknown codes, bad dates/times, merge with app rows, manual rows
 *     kept, re-import changes nothing;
 *   - attendance:monthlyReport;
 *   - the sign-in and admin gates, payload validation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BACKENDS, type Envelope, T0 } from './harness'
import {
  ADMIN_WINDOW,
  adminRequired,
  auditActions,
  CRM_HR_CHANNELS,
  call,
  EMP_A,
  EMP_B,
  EMP_C,
  EMP_OFF,
  err,
  expectInvalid,
  expectRefused,
  GUEST_WINDOW,
  HOUR,
  jakarta,
  KASIR_WINDOW,
  linkUsers,
  NANOID,
  ok,
  STAFF_WINDOW,
  seedHr,
  signInAll,
  state,
  type Users,
  unauthenticated,
} from './hr-kit'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const ID = expect.stringMatching(NANOID)

describe.each(BACKENDS)('attendance ($name backend)', (backend) => {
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

  async function insertRecord(
    id: string,
    employeeId: string,
    workDate: string,
    clockIn: number,
    clockOut: number | null,
    source: 'app' | 'import' | 'manual' = 'app'
  ): Promise<void> {
    await backend.exec(
      `INSERT INTO attendance_records (id, employee_id, work_date, clock_in_utc, clock_out_utc, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, employeeId, workDate, clockIn, clockOut, source, T0 - HOUR, T0 - HOUR]
    )
  }

  async function records(): Promise<unknown[][]> {
    const rows = await backend.sql<{
      employee_id: string
      work_date: string
      clock_in_utc: number
      clock_out_utc: number | null
      source: string
    }>(
      `SELECT r.employee_id, r.work_date, r.clock_in_utc, r.clock_out_utc, r.source
       FROM attendance_records r JOIN employees e ON e.id = r.employee_id
       ORDER BY e.code, r.work_date`
    )
    return rows.map((r) => [r.employee_id, r.work_date, r.clock_in_utc, r.clock_out_utc, r.source])
  }

  // ── links ────────────────────────────────────────────────────────────────

  it('hr:me answers the linked active employee, or null', async () => {
    expect(await call(backend, 'hr:me', {}, STAFF_WINDOW)).toEqual({
      ok: true,
      employee: { id: EMP_A, code: 'EMP-0001', name: 'Siti Rahma', position: 'Sales' },
    })
    expect(await call(backend, 'hr:me', {}, ADMIN_WINDOW)).toEqual({ ok: true, employee: null })
    await backend.exec('UPDATE employees SET is_active = 0 WHERE id = ?', [EMP_B])
    expect(await call(backend, 'hr:me', {}, KASIR_WINDOW)).toEqual({ ok: true, employee: null })
  })

  it('lists and sets employee links; refusals write nothing', async () => {
    const link = (over: Record<string, unknown>) => ({
      employeeId: EMP_C,
      employeeCode: 'EMP-0003',
      employeeName: 'Joko Gudang',
      isActive: true,
      userId: null,
      username: null,
      userDisplayName: null,
      ...over,
    })
    expect(await call(backend, 'hr:listEmployeeLinks', {})).toEqual({
      ok: true,
      links: [
        link({
          employeeId: EMP_A,
          employeeCode: 'EMP-0001',
          employeeName: 'Siti Rahma',
          userId: users.staffId,
          username: 'staff',
          userDisplayName: 'Siti Staf',
        }),
        link({
          employeeId: EMP_B,
          employeeCode: 'EMP-0002',
          employeeName: 'Kiki Putra',
          userId: users.kasirId,
          username: 'kasir',
          userDisplayName: 'Kiki Kasir',
        }),
        link({}),
        link({
          employeeId: EMP_OFF,
          employeeCode: 'EMP-0009',
          employeeName: 'Lama Keluar',
          isActive: false,
        }),
      ],
    })
    const rootLink = link({ userId: users.rootId, username: 'root', userDisplayName: 'Rina Admin' })
    expect(
      await call(backend, 'hr:setEmployeeUser', { employeeId: EMP_C, userId: users.rootId })
    ).toEqual({
      ok: true,
      link: rootLink,
    })
    expect((await ok(backend, 'hr:me', {}, ADMIN_WINDOW)).employee).toMatchObject({ id: EMP_C })
    await expectRefused(
      backend,
      'hr:setEmployeeUser',
      { employeeId: 'ghost', userId: users.rootId },
      err('HR_NOT_FOUND', 'employee_not_found: ghost')
    )
    await expectRefused(
      backend,
      'hr:setEmployeeUser',
      { employeeId: EMP_C, userId: 'ghost' },
      err('HR_NOT_FOUND', 'user_not_found: ghost')
    )
    await expectRefused(
      backend,
      'hr:setEmployeeUser',
      { employeeId: EMP_C, userId: users.staffId },
      err('HR_CONFLICT', `user_already_linked: ${users.staffId}`)
    )
    expect(
      await call(backend, 'hr:setEmployeeUser', { employeeId: EMP_C, userId: users.rootId })
    ).toEqual({
      ok: true,
      link: rootLink,
    })
    const unlinked = await ok(backend, 'hr:setEmployeeUser', { employeeId: EMP_A, userId: null })
    expect(unlinked.link).toEqual(
      link({ employeeId: EMP_A, employeeCode: 'EMP-0001', employeeName: 'Siti Rahma' })
    )
    expect(await call(backend, 'hr:me', {}, STAFF_WINDOW)).toEqual({ ok: true, employee: null })
    expect(await auditActions(backend, ['employee_user'])).toEqual([
      ['employee_user', 'save'],
      ['employee_user', 'save'],
      ['employee_user', 'save'],
    ])
  })

  // ── clock in / out ───────────────────────────────────────────────────────

  it('clock in and out: once each per region-local day; refused without a link', async () => {
    const res = await call(backend, 'attendance:clockIn', { note: '  pagi  ' }, STAFF_WINDOW)
    const record = {
      id: ID,
      employeeId: EMP_A,
      employeeCode: 'EMP-0001',
      employeeName: 'Siti Rahma',
      workDate: '2027-01-15',
      clockInUtc: T0,
      clockOutUtc: null,
      hours: null,
      source: 'app',
      note: 'pagi',
      createdAt: T0,
      updatedAt: T0,
    }
    expect(res).toEqual({ ok: true, record })
    await expectRefused(
      backend,
      'attendance:clockIn',
      {},
      err('ATTENDANCE_ALREADY_CLOCKED_IN', 'already_clocked_in: 2027-01-15'),
      STAFF_WINDOW
    )
    await expectRefused(
      backend,
      'attendance:clockOut',
      {},
      err('ATTENDANCE_NOT_CLOCKED_IN', 'not_clocked_in: 2027-01-15'),
      KASIR_WINDOW
    )
    await expectRefused(
      backend,
      'attendance:clockIn',
      {},
      err('HR_NO_EMPLOYEE_LINK', 'no_employee_link'),
      ADMIN_WINDOW
    )
    const out = T0 + 8 * HOUR + 30 * 60
    await backend.setNow(out)
    expect(await call(backend, 'attendance:clockOut', {}, STAFF_WINDOW)).toEqual({
      ok: true,
      record: { ...record, clockOutUtc: out, hours: '8.50', updatedAt: out },
    })
    await expectRefused(
      backend,
      'attendance:clockOut',
      {},
      err('ATTENDANCE_ALREADY_CLOCKED_OUT', 'already_clocked_out: 2027-01-15'),
      STAFF_WINDOW
    )
    // 00:30 in Jakarta is already 16 January (still 15 January in UTC).
    const nextDay = jakarta(2027, 1, 16, 0, 30)
    await backend.setNow(nextDay)
    const second = await ok(backend, 'attendance:clockIn', {}, STAFF_WINDOW)
    expect(second.record).toMatchObject({ workDate: '2027-01-16', clockInUtc: nextDay, note: null })
    await backend.exec('UPDATE employees SET is_active = 0 WHERE id = ?', [EMP_B])
    await expectRefused(
      backend,
      'attendance:clockIn',
      {},
      err('HR_NO_EMPLOYEE_LINK', 'no_employee_link'),
      KASIR_WINDOW
    )
    expect(await auditActions(backend, ['attendance'])).toEqual([
      ['attendance', 'create'],
      ['attendance', 'update'],
      ['attendance', 'create'],
    ])
  })

  // ── list ─────────────────────────────────────────────────────────────────

  it('attendance:list: staff read only their own employee; admins one or all', async () => {
    await insertRecord('r1', EMP_A, '2027-01-02', jakarta(2027, 1, 2, 8), jakarta(2027, 1, 2, 16))
    await insertRecord('r2', EMP_A, '2027-01-03', jakarta(2027, 1, 3, 8), null)
    await insertRecord('r3', EMP_B, '2027-01-02', jakarta(2027, 1, 2, 9), jakarta(2027, 1, 2, 17))
    await insertRecord('r4', EMP_A, '2027-02-01', jakarta(2027, 2, 1, 8), null)
    const ids = async (payload: unknown, sender: number) =>
      ((await ok(backend, 'attendance:list', payload, sender)).records as Envelope[]).map(
        (r) => r.id
      )
    const mine = await ok(backend, 'attendance:list', { period: '2027-01' }, STAFF_WINDOW)
    expect(mine.records).toEqual([
      {
        id: 'r1',
        employeeId: EMP_A,
        employeeCode: 'EMP-0001',
        employeeName: 'Siti Rahma',
        workDate: '2027-01-02',
        clockInUtc: jakarta(2027, 1, 2, 8),
        clockOutUtc: jakarta(2027, 1, 2, 16),
        hours: '8.00',
        source: 'app',
        note: null,
        createdAt: T0 - HOUR,
        updatedAt: T0 - HOUR,
      },
      {
        id: 'r2',
        employeeId: EMP_A,
        employeeCode: 'EMP-0001',
        employeeName: 'Siti Rahma',
        workDate: '2027-01-03',
        clockInUtc: jakarta(2027, 1, 3, 8),
        clockOutUtc: null,
        hours: null,
        source: 'app',
        note: null,
        createdAt: T0 - HOUR,
        updatedAt: T0 - HOUR,
      },
    ])
    expect(await ids({ period: '2027-01', employeeId: EMP_A }, STAFF_WINDOW)).toEqual(['r1', 'r2'])
    await expectRefused(
      backend,
      'attendance:list',
      { period: '2027-01', employeeId: EMP_B },
      err('FORBIDDEN', 'hr_employee_forbidden'),
      STAFF_WINDOW
    )
    expect(await ids({ period: '2027-01' }, KASIR_WINDOW)).toEqual(['r3'])
    expect(await ids({ period: '2027-01' }, ADMIN_WINDOW)).toEqual(['r1', 'r3', 'r2'])
    expect(await ids({ period: '2027-01', employeeId: EMP_B }, ADMIN_WINDOW)).toEqual(['r3'])
    expect(await ids({ period: '2027-02' }, ADMIN_WINDOW)).toEqual(['r4'])
    await expectRefused(
      backend,
      'attendance:list',
      { period: '2027-01', employeeId: 'ghost' },
      err('HR_NOT_FOUND', 'employee_not_found: ghost')
    )
    await backend.exec('DELETE FROM hr_employee_users WHERE user_id = ?', [users.kasirId])
    await expectRefused(
      backend,
      'attendance:list',
      { period: '2027-01' },
      err('HR_NO_EMPLOYEE_LINK', 'no_employee_link'),
      KASIR_WINDOW
    )
  })

  // ── corrections ──────────────────────────────────────────────────────────

  it('saves and deletes manual corrections; refusals write nothing', async () => {
    const inAt = jakarta(2027, 1, 14, 8, 0)
    const outAt = jakarta(2027, 1, 14, 17, 15)
    const saved = await ok(backend, 'attendance:save', {
      employeeId: EMP_C,
      workDate: '2027-01-14',
      clockInUtc: inAt,
      clockOutUtc: outAt,
      note: 'lupa absen',
    })
    const record = {
      id: ID,
      employeeId: EMP_C,
      employeeCode: 'EMP-0003',
      employeeName: 'Joko Gudang',
      workDate: '2027-01-14',
      clockInUtc: inAt,
      clockOutUtc: outAt,
      hours: '9.25',
      source: 'manual',
      note: 'lupa absen',
      createdAt: T0,
      updatedAt: T0,
    }
    expect(saved.record).toEqual(record)
    const id = (saved.record as Envelope).id as string
    await backend.setNow(T0 + 60)
    const again = await ok(backend, 'attendance:save', {
      employeeId: EMP_C,
      workDate: '2027-01-14',
      clockInUtc: inAt,
      clockOutUtc: null,
    })
    expect(again.record).toEqual({
      ...record,
      id,
      clockOutUtc: null,
      hours: null,
      note: null,
      updatedAt: T0 + 60,
    })
    const base = { employeeId: EMP_C, workDate: '2027-01-14', clockInUtc: inAt, clockOutUtc: null }
    await expectRefused(
      backend,
      'attendance:save',
      { ...base, employeeId: 'ghost' },
      err('HR_NOT_FOUND', 'employee_not_found: ghost')
    )
    // 02:00 on 15 January in Jakarta is still 14 January in UTC.
    await expectRefused(
      backend,
      'attendance:save',
      { ...base, clockInUtc: jakarta(2027, 1, 15, 2, 0) },
      err('ATTENDANCE_INVALID_INPUT', 'clock_in_date_mismatch')
    )
    await expectRefused(
      backend,
      'attendance:save',
      { ...base, clockOutUtc: inAt },
      err('ATTENDANCE_INVALID_INPUT', 'invalid_clock_out')
    )
    await expectRefused(
      backend,
      'attendance:save',
      { ...base, clockOutUtc: inAt + 86_401 },
      err('ATTENDANCE_INVALID_INPUT', 'invalid_clock_out')
    )
    expect(await call(backend, 'attendance:delete', { id })).toEqual({ ok: true })
    await expectRefused(
      backend,
      'attendance:delete',
      { id },
      err('ATTENDANCE_NOT_FOUND', `attendance_not_found: ${id}`)
    )
    expect(await auditActions(backend, ['attendance'])).toEqual([
      ['attendance', 'create'],
      ['attendance', 'update'],
      ['attendance', 'delete'],
    ])
  })

  // ── import ───────────────────────────────────────────────────────────────

  it('imports punches: matches codes case-insensitively, merges, keeps manual rows, is idempotent', async () => {
    await insertRecord('app-a', EMP_A, '2027-01-10', jakarta(2027, 1, 10, 8, 5), null, 'app')
    await insertRecord(
      'man-b',
      EMP_B,
      '2027-01-10',
      jakarta(2027, 1, 10, 9, 0),
      jakarta(2027, 1, 10, 17, 0),
      'manual'
    )
    const rows = [
      { employeeCode: ' emp-0001 ', date: '2027-01-10', time: '17:30' },
      { employeeCode: 'EMP-0001', date: '2027-01-10', time: '07:58' },
      { employeeCode: 'EMP-0002', date: '2027-01-10', time: '08:00' },
      { employeeCode: 'EMP-0003', date: '2027-01-11', time: '08:00:30' },
      { employeeCode: 'EMP-0003', date: '2027-01-11', time: '16:45' },
      { employeeCode: 'EMP-0003', date: '2027-01-12', time: '08:00' },
      { employeeCode: 'EMP-9999', date: '2027-01-10', time: '08:00' },
      { employeeCode: 'EMP-0009', date: '2027-01-10', time: '08:00' },
      { employeeCode: 'EMP-0003', date: '2027-02-30', time: '08:00' },
      { employeeCode: 'EMP-0003', date: '2027-01-13', time: '24:00' },
      { employeeCode: 'EMP-0003', date: '2027-01-11', time: '12:00' },
    ]
    const skipped = [
      { row: 7, code: 'unknown_employee', reason: 'EMP-9999' },
      { row: 8, code: 'unknown_employee', reason: 'EMP-0009' },
      { row: 9, code: 'invalid_row', reason: 'date' },
      { row: 10, code: 'invalid_row', reason: 'time' },
      { row: 3, code: 'manual_kept', reason: '2027-01-10' },
    ]
    expect(await call(backend, 'attendance:importPunches', { rows })).toEqual({
      ok: true,
      created: 2,
      updated: 1,
      unchanged: 0,
      skippedCount: 5,
      skipped,
    })
    const expected = [
      [EMP_A, '2027-01-10', jakarta(2027, 1, 10, 7, 58), jakarta(2027, 1, 10, 17, 30), 'app'],
      [EMP_B, '2027-01-10', jakarta(2027, 1, 10, 9, 0), jakarta(2027, 1, 10, 17, 0), 'manual'],
      [
        EMP_C,
        '2027-01-11',
        jakarta(2027, 1, 11, 8, 0) + 30,
        jakarta(2027, 1, 11, 16, 45),
        'import',
      ],
      [EMP_C, '2027-01-12', jakarta(2027, 1, 12, 8, 0), null, 'import'],
    ]
    expect(await records()).toEqual(expected)
    const before = await state(backend)
    expect(await call(backend, 'attendance:importPunches', { rows })).toEqual({
      ok: true,
      created: 0,
      updated: 0,
      unchanged: 3,
      skippedCount: 5,
      skipped,
    })
    expect(await state(backend)).toEqual(before)
    expect(await auditActions(backend, ['attendance_import'])).toEqual([
      ['attendance_import', 'create'],
    ])
  })

  // ── report ───────────────────────────────────────────────────────────────

  it('monthly report: days present, incomplete days and hours per employee', async () => {
    await insertRecord(
      'r1',
      EMP_A,
      '2027-01-02',
      jakarta(2027, 1, 2, 8),
      jakarta(2027, 1, 2, 16, 30)
    )
    await insertRecord('r2', EMP_A, '2027-01-03', jakarta(2027, 1, 3, 8), null)
    await insertRecord('r3', EMP_B, '2027-01-02', jakarta(2027, 1, 2, 9), jakarta(2027, 1, 2, 17))
    await insertRecord(
      'r4',
      EMP_OFF,
      '2027-01-05',
      jakarta(2027, 1, 5, 8),
      jakarta(2027, 1, 5, 12),
      'manual'
    )
    const day = (
      workDate: string,
      inAt: number,
      outAt: number | null,
      hours: string | null,
      source = 'app'
    ) => ({
      workDate,
      clockInUtc: inAt,
      clockOutUtc: outAt,
      hours,
      source,
    })
    const rowA = {
      employeeId: EMP_A,
      employeeCode: 'EMP-0001',
      employeeName: 'Siti Rahma',
      daysPresent: 2,
      incompleteDays: 1,
      totalHours: '8.50',
      days: [
        day('2027-01-02', jakarta(2027, 1, 2, 8), jakarta(2027, 1, 2, 16, 30), '8.50'),
        day('2027-01-03', jakarta(2027, 1, 3, 8), null, null),
      ],
    }
    const rowB = {
      employeeId: EMP_B,
      employeeCode: 'EMP-0002',
      employeeName: 'Kiki Putra',
      daysPresent: 1,
      incompleteDays: 0,
      totalHours: '8.00',
      days: [day('2027-01-02', jakarta(2027, 1, 2, 9), jakarta(2027, 1, 2, 17), '8.00')],
    }
    const rowC = {
      employeeId: EMP_C,
      employeeCode: 'EMP-0003',
      employeeName: 'Joko Gudang',
      daysPresent: 0,
      incompleteDays: 0,
      totalHours: '0.00',
      days: [],
    }
    expect(await call(backend, 'attendance:monthlyReport', { period: '2027-01' })).toEqual({
      ok: true,
      period: '2027-01',
      employees: [
        rowA,
        rowB,
        rowC,
        {
          employeeId: EMP_OFF,
          employeeCode: 'EMP-0009',
          employeeName: 'Lama Keluar',
          daysPresent: 1,
          incompleteDays: 0,
          totalHours: '4.00',
          days: [
            day('2027-01-05', jakarta(2027, 1, 5, 8), jakarta(2027, 1, 5, 12), '4.00', 'manual'),
          ],
        },
      ],
    })
    expect(
      await call(backend, 'attendance:monthlyReport', { period: '2027-01', employeeId: EMP_B })
    ).toEqual({
      ok: true,
      period: '2027-01',
      employees: [rowB],
    })
    const feb = await ok(backend, 'attendance:monthlyReport', { period: '2027-02' })
    expect((feb.employees as Envelope[]).map((e) => [e.employeeCode, e.daysPresent])).toEqual([
      ['EMP-0001', 0],
      ['EMP-0002', 0],
      ['EMP-0003', 0],
    ])
    await expectRefused(
      backend,
      'attendance:monthlyReport',
      { period: '2027-01', employeeId: 'ghost' },
      err('HR_NOT_FOUND', 'employee_not_found: ghost')
    )
  })

  // ── gates and validation ────────────────────────────────────────────────

  it('sign-in and admin gates', async () => {
    const hr = CRM_HR_CHANNELS.filter(([c]) => !c.startsWith('crm:'))
    expect(hr).toHaveLength(10)
    for (const [channel] of hr) {
      expect(await call(backend, channel, {}, GUEST_WINDOW)).toEqual(unauthenticated(channel))
    }
    for (const [channel, policy] of hr) {
      const res = await call(backend, channel, {}, STAFF_WINDOW)
      if (policy === 'admin') expect(res, channel).toEqual(adminRequired(channel))
      else expect(['UNAUTHENTICATED', 'FORBIDDEN'], channel).not.toContain(res.code)
    }
  })

  it('validates the payloads', async () => {
    await expectInvalid(backend, 'hr:setEmployeeUser', [
      { employeeId: EMP_C },
      { employeeId: '', userId: null },
      { employeeId: EMP_C, userId: 5 },
    ])
    await expectInvalid(backend, 'attendance:clockIn', [{ note: 'x'.repeat(201) }], STAFF_WINDOW)
    await expectInvalid(
      backend,
      'attendance:list',
      [{}, { period: '2027-1' }, { period: '2027-13' }, { period: '2027-01', employeeId: '' }],
      STAFF_WINDOW
    )
    const save = { employeeId: EMP_C, workDate: '2027-01-14', clockInUtc: T0, clockOutUtc: null }
    await expectInvalid(backend, 'attendance:save', [
      { ...save, workDate: '14-01-2027' },
      { ...save, clockInUtc: -1 },
      { ...save, clockInUtc: 1.5 },
      { employeeId: EMP_C, workDate: '2027-01-14', clockInUtc: T0 },
      { ...save, note: 'x'.repeat(201) },
    ])
    await expectInvalid(backend, 'attendance:delete', [{}, { id: '' }])
    const row = { employeeCode: 'EMP-0001', date: '2027-01-10', time: '08:00' }
    await expectInvalid(backend, 'attendance:importPunches', [
      { rows: [] },
      { rows: Array.from({ length: 20_001 }, () => row) },
      { rows: [{ ...row, employeeCode: '' }] },
      { rows: [{ ...row, employeeCode: 'x'.repeat(41) }] },
      { rows: [{ ...row, date: '2027-01-100' }] },
      { rows: [{ ...row, time: '08:00:00:0' }] },
      { rows: [{ employeeCode: 'EMP-0001', date: '2027-01-10' }] },
    ])
    await expectInvalid(backend, 'attendance:monthlyReport', [{}, { period: 'Jan' }])
  })
})
