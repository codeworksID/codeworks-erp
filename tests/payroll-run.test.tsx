/** The payroll run: every total under its own column, and paying asks first. */
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { ConfirmHost } from '../src/renderer/components/ui/confirm-host'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { PayrollPage } from '../src/renderer/pages/payroll/PayrollPage'

const LINE = {
  id: 'l1',
  employeeId: 'e1',
  employeeCode: 'EMP-1',
  employeeName: 'Budi',
  ptkpStatus: 'TK/0',
  terCategory: 'A',
  terRate: 0,
  prorateDays: null,
  monthDays: 30,
  salary: '5000000',
  allowance: '500000',
  allowances: [],
  dailyAllowance: '0',
  overtime: '0',
  overtimePay: '200000',
  bonus: '300000',
  thr: '0',
  unpaidDays: '0',
  leaveDays: '0',
  unpaidDeduction: '0',
  otherDeduction: '100000',
  loanDeduction: '50000',
  kesEmployee: '40000',
  jhtEmployee: '0',
  jpEmployee: '0',
  pph21: '10000',
  netPay: '5800000',
}
const RUN = {
  id: 'r1',
  period: '2026-11',
  status: 'draft',
  paidAt: null,
  cashAccountCode: null,
  totals: {
    earnings: '6000000',
    pph21: '10000',
    employeeBpjs: '40000',
    employerBpjs: '0',
    otherDeduction: '100000',
    loanDeduction: '50000',
    netPay: '5800000',
  },
  lines: [LINE],
}

afterEach(() => {
  delete (window as unknown as { api?: unknown }).api
})

const digits = (el: Element | undefined) => (el?.textContent ?? '').replace(/\D/g, '')

it('lines totals up with their columns and confirms before posting', async () => {
  const call = vi.fn(async (channel: string, _request: unknown) => {
    if (channel === 'payroll:listRuns') {
      return { ok: true, runs: [{ ...RUN, employees: 1 }] }
    }
    if (channel === 'payroll:getRun') return { ok: true, run: RUN }
    if (channel === 'cashAccounts:list') {
      return { ok: true, accounts: [{ code: '1110', name: 'Kas', kind: 'cash' }] }
    }
    return { ok: true, run: RUN }
  })
  ;(window as unknown as { api: unknown }).api = { call }
  render(
    <LocaleProvider initialLocale="en">
      <ToastRoot>
        <PayrollPage />
        <ConfirmHost />
      </ToastRoot>
    </LocaleProvider>
  )
  await userEvent.click(await screen.findByTestId('payroll-run-2026-11'))
  const table = await screen.findByTestId('payroll-lines')
  const [head, , foot] = within(table).getAllByRole('row')
  const heads = [...(head?.children ?? [])].map((th) => th.textContent)
  const totals = [...(foot?.children ?? [])]
  expect(totals).toHaveLength(heads.length)
  const cuts = heads.indexOf('Deductions')
  expect(cuts).toBeGreaterThan(0)
  expect(digits(totals[cuts])).toMatch(/^150000/)
  expect(digits(totals[1])).toMatch(/^5500000/)
  expect(digits(totals[2])).toMatch(/^200000/)
  expect(digits(totals[3])).toMatch(/^300000/)

  const posted = () => call.mock.calls.some(([c]) => c === 'payroll:postRun')
  await userEvent.click(screen.getByTestId('payroll-post'))
  const ask = await screen.findByTestId('confirm-action')
  expect(ask.textContent).toMatch(/30/)
  expect(ask.textContent?.replace(/\D/g, '')).toContain('5800000')
  await userEvent.click(within(ask).getByTestId('confirm-action-cancel'))
  expect(posted()).toBe(false)
  await userEvent.click(screen.getByTestId('payroll-post'))
  await userEvent.click(await screen.findByTestId('confirm-action-confirm'))
  await waitFor(() => expect(posted()).toBe(true))
})
