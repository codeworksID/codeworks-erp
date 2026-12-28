/**
 * Customers "new" dialog: shows a non-consuming peekSequence suggestion and
 * submits an empty code so main allocates it (no localStorage counters).
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { CustomersPage } from '../src/renderer/pages/masters/Customers'

type W = { api?: Record<string, unknown> }

afterEach(() => {
  delete (window as unknown as W).api
  vi.restoreAllMocks()
})

describe('CustomersPage — sequence-driven codes', () => {
  it('suggests the next code via peekSequence and lets main allocate on save', async () => {
    const saveCustomer = vi.fn(async () => ({
      ok: true,
      customer: {
        id: 'c1',
        code: 'CUST-007',
        name: 'Acme',
        email: null,
        phone: null,
        address: null,
        defaultCurrency: 'IDR',
        taxId: null,
        createdAt: 1,
        updatedAt: 1,
      },
    }))
    const peekSequence = vi.fn(async () => ({ ok: true, code: 'CUST-007' }))
    ;(window as unknown as W).api = {
      listCustomers: vi.fn(async () => ({ ok: true, customers: [] })),
      saveCustomer,
      peekSequence,
    }
    window.localStorage.clear()
    render(
      <LocaleProvider initialLocale="en">
        <ToastRoot>
          <CustomersPage />
        </ToastRoot>
      </LocaleProvider>
    )

    await userEvent.click(await screen.findByTestId('customer-new-button'))
    const codeInput = (await screen.findByTestId('customer-code-input')) as HTMLInputElement
    await waitFor(() => expect(codeInput.placeholder).toBe('CUST-007'))
    expect(codeInput.value).toBe('')
    expect(peekSequence).toHaveBeenCalledWith({ type: 'customer' })

    fireEvent.change(screen.getByTestId('customer-name-input'), { target: { value: 'Acme' } })
    await userEvent.click(screen.getByTestId('customer-save'))

    await waitFor(() => expect(saveCustomer).toHaveBeenCalled())
    const calls = saveCustomer.mock.calls as unknown as Array<[{ code: string; name: string }]>
    const payload = calls[0]?.[0] ?? { code: 'missing', name: '' }
    expect(payload.code).toBe('')
    expect(payload.name).toBe('Acme')
    expect(Object.keys(window.localStorage).filter((k) => k.startsWith('erp_sequence_'))).toEqual(
      []
    )
  })
})
