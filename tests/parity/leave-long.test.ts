/**
 * Unpaid leave of more than 31 days: approval splits it into one part per
 * month, so that every payroll run deducts its own share and later requests
 * are no longer held up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BACKENDS, type Envelope, T0 } from './harness'
import { auditActions, EMP_A, linkUsers, ok, STAFF_WINDOW, seedHr, signInAll } from './hr-kit'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

describe.each(BACKENDS)('long unpaid leave ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    const users = await signInAll(backend)
    await seedHr(backend)
    await linkUsers(backend, users)
    await ok(backend, 'hr:setConfig', { unpaidLeavePayroll: true })
  })
  afterEach(async () => {
    await backend.stop()
  })

  async function approved(startDate: string, endDate: string, days: string, type = 'lt-unpaid') {
    const payload = { leaveTypeId: type, startDate, endDate, days, reason: 'Study' }
    const { id } = (await ok(backend, 'leave:createRequest', payload, STAFF_WINDOW))
      .request as Envelope
    return (await ok(backend, 'leave:decideRequest', { id, decision: 'approve', note: 'Fine' }))
      .request as Envelope
  }

  async function requests(): Promise<Envelope[]> {
    const res = await ok(backend, 'leave:listRequests', {}, STAFF_WINDOW)
    return (res.requests as Envelope[]).reverse()
  }

  const spans = (rows: Envelope[]) => rows.map((r) => [r.startDate, r.endDate, r.days])

  async function unpaidDays(period: string): Promise<unknown> {
    const { run } = await ok(backend, 'payroll:createRun', { period })
    const lines = (run as Envelope).lines as Envelope[]
    return lines.find((line) => line.employeeId === EMP_A)?.unpaidDays
  }

  it('splits by month, deducts each month once and lets later leave through', async () => {
    const first = await approved('2027-01-18', '2027-04-09', '60')
    // 82 calendar days; the shares follow the calendar in half days.
    expect(spans([first])).toEqual([['2027-01-18', '2027-01-31', '10.00']])
    const rows = await requests()
    expect(spans(rows)).toEqual([
      ['2027-01-18', '2027-01-31', '10.00'],
      ['2027-02-01', '2027-02-28', '20.50'],
      ['2027-03-01', '2027-03-31', '22.50'],
      ['2027-04-01', '2027-04-09', '7.00'],
    ])
    for (const row of rows) {
      expect(row).toMatchObject({
        status: 'approved',
        deductInPayroll: true,
        payrollRunId: null,
        reason: 'Study',
        decisionNote: 'Fine',
        requestedByUserId: first.requestedByUserId,
        decidedByName: first.decidedByName,
        decidedAt: first.decidedAt,
      })
    }
    expect((await auditActions(backend, ['leave_request'])).map(([, action]) => action)).toEqual([
      'create',
      'create',
      'create',
      'create',
      'update',
    ])

    const later = await approved('2027-04-20', '2027-04-20', '1')
    expect(later.days).toBe('1.00')
    expect(await unpaidDays('2027-01')).toBe('10')
    expect(await unpaidDays('2027-02')).toBe('20.5')
    expect(await unpaidDays('2027-03')).toBe('22.5')
    expect(await unpaidDays('2027-04')).toBe('8')
  })

  it('catches up month by month when the leave is approved late', async () => {
    await approved('2027-01-01', '2027-03-31', '66')
    expect(spans(await requests())).toEqual([
      ['2027-01-01', '2027-01-31', '22.50'],
      ['2027-02-01', '2027-02-28', '20.50'],
      ['2027-03-01', '2027-03-31', '23.00'],
    ])
    expect(await unpaidDays('2027-04')).toBe('22.5')
    expect(await unpaidDays('2027-05')).toBe('20.5')
    expect(await unpaidDays('2027-06')).toBe('23')
  })

  it('joins a month without a share to the next one', async () => {
    // 32 days over 214: 31 January alone would come to 0.1 of a day.
    await approved('2027-01-31', '2027-09-01', '32')
    const rows = await requests()
    expect(spans(rows)[0]).toEqual(['2027-01-31', '2027-02-28', '4.00'])
    expect(spans(rows).at(-1)?.[1]).toBe('2027-09-01')
    expect(rows.reduce((sum, r) => sum + Number(r.days), 0)).toBe(32)
  })

  it('leaves everything else in one piece', async () => {
    const month = await approved('2027-01-15', '2027-02-14', '31')
    expect(spans([month])).toEqual([['2027-01-15', '2027-02-14', '31.00']])
    const sick = await approved('2027-03-01', '2027-04-15', '40', 'lt-sick')
    expect(sick.days).toBe('40.00')
    await ok(backend, 'hr:setConfig', { unpaidLeavePayroll: false })
    const off = await approved('2027-05-01', '2027-06-30', '45')
    expect(off).toMatchObject({ days: '45.00', deductInPayroll: false })
    expect(await requests()).toHaveLength(3)
  })
})
