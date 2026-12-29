/**
 * ExpensesPage: a draft claim shows its total and can be submitted, edits
 * are saved before submitting, and a refused payment stays in the dialog.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { ExpensesPage } from '../src/renderer/pages/hr/ExpensesPage'

type W = { api?: Record<string, unknown> }
const CLAIM = {
  id: 'c1',
  employeeId: 'e1',
  employeeCode: 'EMP-1',
  employeeName: 'Budi',
  status: 'draft',
  title: 'Trip to Bandung',
  note: null,
  total: '250000.0000',
  taxTotal: '0.0000',
  advanceId: null,
  settledFromAdvance: '0.0000',
  payable: '0.0000',
  submittedAt: null,
  decidedByName: null,
  decidedAt: null,
  decisionNote: null,
  approvedAtUtc: null,
  paidAtUtc: null,
  paidCashAccountCode: null,
  createdAt: 1_800_000_000,
  updatedAt: 1_800_000_000,
}
const line = (id: string, amount: string) => ({
  id,
  expenseDate: '2027-01-04',
  categoryId: 'cat1',
  categoryName: 'Travel',
  accountCode: '6100',
  description: null,
  amount,
  taxCodeId: null,
  taxRate: '0.0000',
  taxAmount: '0.0000',
})
const DETAIL = { ...CLAIM, lines: [line('l1', '100000.0000'), line('l2', '150000.0000')] }

function mount(answers: Record<string, unknown> = {}) {
  const all: Record<string, unknown> = {
    'hr:me': { ok: true, employee: { id: 'e1', code: 'EMP-1', name: 'Budi', position: null } },
    'expenses:listClaims': { ok: true, claims: [CLAIM] },
    'expenses:listAdvances': { ok: true, advances: [] },
    'expenses:listCategories': { ok: true, categories: [] },
    'expenses:getClaim': { ok: true, claim: DETAIL },
    'expenses:submitClaim': { ok: true, claim: { ...DETAIL, status: 'submitted' } },
    'taxes:list': { ok: true, taxCodes: [], defaults: { salesCodeId: null, purchaseCodeId: null } },
    ...answers,
  }
  const call = vi.fn(async (channel: string, _request: unknown) => {
    if (channel in all) return all[channel]
    throw new Error(`unexpected channel ${channel}`)
  })
  ;(window as unknown as W).api = {
    call,
    listAttachments: vi.fn(async () => ({ ok: true, attachments: [] })),
  }
  render(
    <LocaleProvider initialLocale="en">
      <ToastRoot>
        <ExpensesPage />
      </ToastRoot>
    </LocaleProvider>
  )
  return call
}

const channelsOf = (call: ReturnType<typeof mount>) => call.mock.calls.map(([channel]) => channel)

afterEach(() => {
  delete (window as unknown as W).api
})

describe('ExpensesPage', () => {
  it('shows the total of a draft and submits it', async () => {
    const call = mount()
    fireEvent.click(await screen.findByTestId('expense-open-c1'))
    expect((await screen.findByTestId('expense-total')).textContent?.replace(/\D/g, '')).toMatch(
      /^250000/
    )
    expect(screen.getByTestId('expense-receipts')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('expense-submit'))
    await waitFor(() => expect(call).toHaveBeenCalledWith('expenses:submitClaim', { id: 'c1' }))
    expect(channelsOf(call)).not.toContain('expenses:saveClaim')
  })

  it('saves an edited draft before submitting it', async () => {
    const call = mount({ 'expenses:saveClaim': { ok: true, claim: DETAIL } })
    fireEvent.click(await screen.findByTestId('expense-open-c1'))
    fireEvent.change(await screen.findByTestId('expense-title'), { target: { value: 'Bogor' } })
    fireEvent.click(screen.getByTestId('expense-submit'))
    await waitFor(() => expect(channelsOf(call)).toContain('expenses:submitClaim'))
    const saved = call.mock.calls.find(([channel]) => channel === 'expenses:saveClaim')?.[1]
    expect(saved).toMatchObject({ id: 'c1', title: 'Bogor' })
    expect(saved).not.toHaveProperty('advanceId')
    expect(channelsOf(call).indexOf('expenses:saveClaim')).toBeLessThan(
      channelsOf(call).indexOf('expenses:submitClaim')
    )
  })

  it('names an amount to pay out only while a claim waits for it', async () => {
    const posted = { ...CLAIM, approvedAtUtc: 1, payable: '75000.0000' }
    mount({
      'expenses:listClaims': {
        ok: true,
        claims: [
          { ...posted, status: 'approved' },
          { ...posted, id: 'c2', status: 'paid', paidAtUtc: 2 },
        ],
      },
    })
    expect(await screen.findByTestId('expense-claim-c1')).toHaveTextContent('75')
    expect(screen.getByTestId('expense-claim-c2')).not.toHaveTextContent('75')
  })

  it('shows why a payment was refused in the dialog', async () => {
    mount({
      'expenses:listClaims': {
        ok: true,
        claims: [{ ...CLAIM, status: 'approved', approvedAtUtc: 1, payable: '250000.0000' }],
      },
      'cashAccounts:list': {
        ok: true,
        accounts: [
          {
            accountId: 'a1',
            code: '1250',
            name: 'Odd',
            kind: 'cash',
            bankName: null,
            accountNumber: null,
            isActive: true,
            balance: '0',
          },
        ],
      },
      'expenses:payClaim': {
        ok: false,
        code: 'EXPENSE_INVALID_INPUT',
        message: 'invalid_cash_account: 1250',
      },
    })
    await userEvent.click(screen.getByTestId('expenses-tab-pay'))
    fireEvent.click(await screen.findByTestId('expense-pay-c1'))
    const confirm = await screen.findByTestId('expense-pay-confirm')
    await waitFor(() => expect(confirm).toBeEnabled())
    fireEvent.click(confirm)
    expect(await screen.findByTestId('expense-pay-error')).toHaveTextContent(
      'Account 1250 is not a cash or bank account.'
    )
  })
})
