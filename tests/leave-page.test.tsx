/**
 * LeavePage: balances and requests of the linked user, asking for leave,
 * refusals shown in the dialog, approving, and the payroll setting.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { LeavePage } from '../src/renderer/pages/hr/LeavePage'
import { calendarSpan, isLeaveDays } from '../src/renderer/pages/hr/leave/leaveType'

type W = { api?: Record<string, unknown> }
const TYPE = {
  id: 'lt-annual',
  systemKey: 'annual',
  name: null,
  isPaid: true,
  trackBalance: true,
  daysPerYear: null,
  isActive: true,
  sortOrder: 0,
}
const BALANCE = {
  leaveTypeId: 'lt-annual',
  systemKey: 'annual',
  name: null,
  isPaid: true,
  trackBalance: true,
  entitled: '12.00',
  taken: '2.00',
  pending: '0.00',
  remaining: '10.00',
}
const REQUEST = {
  id: 'r1',
  employeeId: 'e2',
  employeeCode: 'EMP-2',
  employeeName: 'Sari',
  leaveTypeId: 'lt-unpaid',
  leaveTypeKey: 'unpaid',
  leaveTypeName: null,
  isPaid: false,
  startDate: '2027-03-01',
  endDate: '2027-03-02',
  days: '2.00',
  reason: null,
  status: 'submitted',
  requestedByUserId: null,
  decidedByName: null,
  decidedAt: null,
  decisionNote: null,
  deductInPayroll: false,
  payrollRunId: null,
  createdAt: 1,
  updatedAt: 1,
}

function mount(answers: Record<string, unknown> = {}) {
  const all: Record<string, unknown> = {
    'hr:me': { ok: true, employee: { id: 'e1', code: 'EMP-1', name: 'Budi', position: null } },
    'leave:getBalances': { ok: true, employeeId: 'e1', year: 2027, balances: [BALANCE] },
    'leave:listRequests': { ok: true, requests: [] },
    'leave:listTypes': { ok: true, types: [TYPE] },
    ...answers,
  }
  const call = vi.fn(async (channel: string, _request: unknown) => {
    if (channel in all) return all[channel]
    throw new Error(`unexpected channel ${channel}`)
  })
  ;(window as unknown as W).api = { call }
  render(
    <LocaleProvider initialLocale="en">
      <ToastRoot>
        <LeavePage />
      </ToastRoot>
    </LocaleProvider>
  )
  return call
}

async function askForThreeDays() {
  fireEvent.click(await screen.findByTestId('leave-new'))
  await waitFor(() => expect(screen.getByTestId('leave-type')).toHaveTextContent('Annual leave'))
  fireEvent.change(screen.getByTestId('leave-start'), { target: { value: '2027-01-04' } })
  fireEvent.change(screen.getByTestId('leave-end'), { target: { value: '2027-01-06' } })
  expect(screen.getByTestId('leave-days')).toHaveValue(3)
  fireEvent.click(screen.getByTestId('leave-save'))
}

afterEach(() => {
  delete (window as unknown as W).api
})

describe('LeavePage', () => {
  it('shows the days left and sends a request with the calendar span', async () => {
    const call = mount({ 'leave:createRequest': { ok: true, request: REQUEST } })
    expect(await screen.findByTestId('leave-balance-lt-annual')).toHaveTextContent('10')
    await askForThreeDays()
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('leave:createRequest', {
        employeeId: 'e1',
        leaveTypeId: 'lt-annual',
        startDate: '2027-01-04',
        endDate: '2027-01-06',
        days: '3',
        reason: '',
      })
    )
    await waitFor(() => expect(screen.queryByTestId('leave-dialog')).toBeNull())
  })

  it('keeps the dialog open and says how many days are left when refused', async () => {
    mount({
      'leave:createRequest': {
        ok: false,
        code: 'LEAVE_BALANCE_EXCEEDED',
        message: 'leave_balance_exceeded: 1.00',
      },
    })
    await askForThreeDays()
    expect(await screen.findByTestId('leave-dialog-error')).toHaveTextContent(
      'Not enough days left: 1.00 available.'
    )
    expect(screen.getByTestId('leave-dialog')).toBeInTheDocument()
  })

  it('approves a waiting request with a note', async () => {
    const call = mount({
      'leave:listRequests': { ok: true, requests: [REQUEST] },
      'leave:decideRequest': { ok: true, request: { ...REQUEST, status: 'approved' } },
    })
    await userEvent.click(screen.getByTestId('leave-tab-approvals'))
    fireEvent.click(await screen.findByTestId('leave-approve-r1'))
    const dialog = await screen.findByTestId('leave-decide')
    expect(dialog).toHaveTextContent('Sari')
    fireEvent.change(within(dialog).getByTestId('leave-decide-note'), { target: { value: 'ok' } })
    fireEvent.click(within(dialog).getByTestId('leave-decide-confirm'))
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('leave:decideRequest', {
        id: 'r1',
        decision: 'approve',
        note: 'ok',
      })
    )
  })

  it('switches the payroll deduction on', async () => {
    const call = mount({
      'hr:getConfig': { ok: true, config: { unpaidLeavePayroll: false } },
      'hr:setConfig': { ok: true, config: { unpaidLeavePayroll: true } },
    })
    await userEvent.click(screen.getByTestId('leave-tab-settings'))
    fireEvent.click(await screen.findByTestId('leave-unpaid-payroll'))
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('hr:setConfig', { unpaidLeavePayroll: true })
    )
  })

  it('tells an unlinked user to ask an administrator', async () => {
    mount({ 'hr:me': { ok: true, employee: null } })
    expect(await screen.findByTestId('hr-not-linked')).toBeInTheDocument()
    expect(screen.queryByTestId('leave-new')).toBeNull()
  })
})

describe('leave days', () => {
  it('accepts whole and half days only', () => {
    expect(['1', '0.5', '2.50', '10.0'].filter((d) => !isLeaveDays(d))).toEqual([])
    expect(['', '0', '0.0', '0.25', '-1', '1,5'].filter(isLeaveDays)).toEqual([])
  })

  it('counts both ends of the period', () => {
    expect(calendarSpan('2027-02-27', '2027-03-01')).toBe(3)
    expect(calendarSpan('2027-03-02', '2027-03-01')).toBeNull()
    expect(calendarSpan('', '2027-03-01')).toBeNull()
  })
})
