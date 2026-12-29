/**
 * Customers / suppliers (R-Masters): list balances + row navigation,
 * command-palette actions, detail summary, statement (kartu piutang) and
 * the multi-invoice receipt allocation dialog.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConfirmHost } from '../src/renderer/components/ui/confirm-host'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { CustomerDetailPage } from '../src/renderer/pages/masters/CustomerDetailPage'
import { CustomersPage } from '../src/renderer/pages/masters/Customers'
import { buildPartyPayload, PartyFormDialog } from '../src/renderer/pages/masters/PartyFormDialog'
import {
  PartyPaymentDialog,
  paymentDateToEpoch,
} from '../src/renderer/pages/masters/PartyPaymentDialog'
import { PartyStatementView } from '../src/renderer/pages/masters/PartyStatement'
import {
  aggregateBalances,
  autoAllocate,
  sumDecimals,
} from '../src/renderer/pages/masters/partyConfig'
import { SuppliersPage } from '../src/renderer/pages/masters/Suppliers'
import { RouteProvider, useRoute } from '../src/renderer/router'

type W = { api?: Record<string, unknown> }
const setApi = (api: Record<string, unknown>) => {
  ;(window as unknown as W).api = api
}

afterEach(() => {
  delete (window as unknown as W).api
  vi.restoreAllMocks()
})

const NOW = new Date(2026, 9, 12, 10, 0, 0)
const day = (y: number, m: number, d: number) => Math.floor(new Date(y, m - 1, d).getTime() / 1000)

const customer = {
  id: 'c1',
  code: 'CUST-001',
  name: 'PT Maju Jaya',
  email: 'finance@maju.co.id',
  phone: '021-555',
  address: 'Jl. Sudirman 1',
  defaultCurrency: 'IDR',
  taxId: null,
  paymentTermsDays: 14,
  createdAt: day(2026, 1, 5),
  updatedAt: day(2026, 1, 5),
}

function invoice(id: string, balance: string, due: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    documentNumber: `INV-${id}`,
    customerId: 'c1',
    customerName: 'PT Maju Jaya',
    salesOrderId: null,
    currencyCode: 'IDR',
    fxRateLockedAt: null,
    fxRateLocked: '1',
    subtotal: balance,
    taxAmount: '0',
    total: balance,
    amountPaid: '0',
    balanceDue: balance,
    balanceDueBase: balance,
    status: 'posted',
    issuedAtUtc: due - 14 * 86400,
    postedAtUtc: due - 14 * 86400,
    dueAtUtc: due,
    createdAt: due - 14 * 86400,
    updatedAt: due - 14 * 86400,
    ...extra,
  }
}

function RouteProbe() {
  const { route, params } = useRoute()
  return (
    <span data-testid="probe">
      {route}:{params.id ?? ''}
    </span>
  )
}

function wrap(node: ReactNode, route?: { key: string; params?: Record<string, string> }) {
  const inner = route ? (
    <RouteProvider
      initialRoute={route.key as never}
      {...(route.params ? { initialParams: route.params } : {})}
    >
      {node}
      <RouteProbe />
    </RouteProvider>
  ) : (
    node
  )
  return render(
    <LocaleProvider initialLocale="en">
      <ToastRoot>{inner}</ToastRoot>
    </LocaleProvider>
  )
}

describe('party helpers', () => {
  it('autoAllocate pays the oldest due documents first and never over-allocates', () => {
    const docs = [
      { id: 'b', balanceDue: '300', dueAtUtc: 200, issuedAtUtc: 10 },
      { id: 'a', balanceDue: '500', dueAtUtc: 100, issuedAtUtc: 20 },
      { id: 'c', balanceDue: '100', dueAtUtc: null, issuedAtUtc: 5 },
    ]
    expect(autoAllocate(docs, '650')).toEqual({ a: '500', b: '150', c: '0' })
    expect(autoAllocate(docs, '5000')).toEqual({ a: '500', b: '300', c: '100' })
    expect(autoAllocate(docs, '')).toEqual({ a: '0', b: '0', c: '0' })
    expect(sumDecimals(['0.1', '0.2', 'x'])).toBe('0.3')
  })

  it('aggregateBalances sums outstanding and overdue per party (base currency)', () => {
    const today = day(2026, 10, 12)
    const map = aggregateBalances(
      [
        {
          partyId: 'c1',
          id: '1',
          documentNumber: null,
          currencyCode: 'IDR',
          total: '100',
          balanceDue: '100',
          balanceDueBase: '100',
          issuedAtUtc: 0,
          dueAtUtc: today - 86400,
        },
        {
          partyId: 'c1',
          id: '2',
          documentNumber: null,
          currencyCode: 'USD',
          total: '10',
          balanceDue: '10',
          balanceDueBase: '160000',
          issuedAtUtc: 0,
          dueAtUtc: today + 86400,
        },
        {
          partyId: 'c2',
          id: '3',
          documentNumber: null,
          currencyCode: 'IDR',
          total: '5',
          balanceDue: '0',
          balanceDueBase: '0',
          issuedAtUtc: 0,
          dueAtUtc: 0,
        },
      ],
      NOW
    )
    expect(map.get('c1')).toEqual({ outstanding: '160100.0000', overdue: '100.0000', openCount: 2 })
    expect(map.has('c2')).toBe(false)
  })

  it('buildPartyPayload sends payment terms and clears them on edit', () => {
    const base = {
      code: '',
      name: ' Acme ',
      email: '',
      phone: '',
      address: '',
      defaultCurrency: 'IDR',
      taxId: '',
      paymentTermsDays: '45',
    }
    expect(buildPartyPayload(base)).toEqual({
      code: '',
      name: 'Acme',
      defaultCurrency: 'IDR',
      paymentTermsDays: 45,
    })
    expect(
      buildPartyPayload({ ...base, id: 'c1', paymentTermsDays: '' }).paymentTermsDays
    ).toBeNull()
  })

  it('buildPartyPayload drops a country / NITKU left over from another ID type', () => {
    const draft = {
      id: 'c1',
      code: 'C-1',
      name: 'Acme',
      email: '',
      phone: '',
      address: '',
      defaultCurrency: 'IDR',
      taxId: '0021112223444000',
      paymentTermsDays: '',
      taxIdType: 'tin',
      taxCountry: 'SGP',
      nitku: '0021112223444000000001',
      ppnCollector: '',
    }
    expect(buildPartyPayload(draft)).toMatchObject({
      taxIdType: 'tin',
      taxCountry: null,
      nitku: '0021112223444000000001',
    })
    expect(buildPartyPayload({ ...draft, taxIdType: 'passport' })).toMatchObject({
      taxCountry: 'SGP',
      nitku: null,
    })
    expect(buildPartyPayload(draft, 'supplier')).not.toHaveProperty('taxIdType')
  })
})

describe('CustomersPage — list', () => {
  it('shows outstanding / overdue balances and opens the detail route on row click', async () => {
    setApi({
      listCustomers: vi.fn(async () => ({ ok: true, customers: [customer] })),
      listInvoices: vi.fn(async () => ({
        ok: true,
        invoices: [
          invoice('1', '1500000', day(2020, 1, 1)),
          invoice('2', '500000', day(2099, 1, 1)),
        ],
      })),
    })
    wrap(<CustomersPage />, { key: 'customers' })
    const row = await screen.findByTestId('data-table-row-0')
    await waitFor(() => expect(within(row).getByText('Rp 2,000,000')).toBeInTheDocument())
    expect(within(row).getByText('Rp 1,500,000')).toBeInTheDocument()
    expect(within(row).getByText('14 days')).toBeInTheDocument()
    await userEvent.click(within(row).getByText('PT Maju Jaya'))
    await waitFor(() => expect(screen.getByTestId('probe')).toHaveTextContent('customerDetail:c1'))
  })

  it("action 'new' opens the create dialog with the payment-terms field", async () => {
    setApi({
      listCustomers: vi.fn(async () => ({ ok: true, customers: [] })),
      listInvoices: vi.fn(async () => ({ ok: true, invoices: [] })),
      peekSequence: vi.fn(async () => ({ ok: true, code: 'CUST-002' })),
    })
    wrap(<CustomersPage />, { key: 'customers', params: { action: 'new' } })
    expect(await screen.findByTestId('customer-form-dialog')).toBeInTheDocument()
    expect(screen.getByTestId('customer-terms-input')).toBeInTheDocument()
  })

  it("supplier action 'payBills' asks for the supplier first, then opens the allocation dialog", async () => {
    const supplier = { ...customer, id: 's1', code: 'SUP-001', name: 'CV Sumber' }
    setApi({
      listSuppliers: vi.fn(async () => ({ ok: true, suppliers: [supplier] })),
      listVendorBills: vi.fn(async () => ({ ok: true, vendorBills: [] })),
      listOpenBills: vi.fn(async () => ({ ok: true, vendorBills: [] })),
    })
    wrap(<SuppliersPage />, { key: 'suppliers', params: { action: 'payBills' } })
    expect(await screen.findByTestId('party-pick-dialog')).toBeInTheDocument()
    expect(screen.getByTestId('party-pick-continue')).toBeDisabled()
    await userEvent.click(screen.getByTestId('party-pick'))
    await userEvent.click(await screen.findByTestId('party-pick-option-s1'))
    await userEvent.click(screen.getByTestId('party-pick-continue'))
    expect(await screen.findByTestId('party-payment-dialog')).toBeInTheDocument()
    expect(await screen.findByTestId('party-payment-empty')).toHaveTextContent(/no unpaid bills/)
  })
})

describe('PartyFormDialog', () => {
  it('is clean again after Save & new, and points out an NPWP of the wrong length', async () => {
    setApi({
      saveCustomer: vi.fn(async () => ({ ok: true, customer })),
      getSettings: vi.fn(async () => ({ ok: true, settings: [] })),
      call: vi.fn(async () => ({ ok: false, code: 'X', message: 'x' })),
    })
    const onOpenChange = vi.fn()
    wrap(
      <>
        <PartyFormDialog kind="customer" open onOpenChange={onOpenChange} />
        <ConfirmHost />
      </>
    )
    const taxId = screen.getByTestId('customer-taxid-input')
    await userEvent.type(taxId, '01.234')
    expect(screen.getByTestId('npwp-warning')).toHaveTextContent('15 or 16 digits')
    await userEvent.type(taxId, '.567.8-901.000')
    expect(screen.queryByTestId('npwp-warning')).toBeNull()

    const name = screen.getByTestId('customer-name-input')
    await userEvent.type(name, 'PT Maju Jaya')
    await userEvent.click(screen.getByTestId('customer-save-new'))
    await waitFor(() => expect(name).toHaveValue(''))
    // The first Escape takes the "saved" message away.
    await userEvent.keyboard('{Escape}{Escape}')
    expect(screen.queryByTestId('confirm-action')).toBeNull()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})

describe('PartyPaymentDialog', () => {
  it('dates a payment on another day at the start of that day', () => {
    expect(paymentDateToEpoch('2026-10-05', NOW)).toBe(day(2026, 10, 5))
    expect(paymentDateToEpoch('2026-10-12', NOW)).toBe(NOW.getTime() / 1000)
  })

  it('defaults to the open total, auto-allocates oldest first and submits the allocations', async () => {
    const recordCustomerReceipt = vi.fn(async () => ({ ok: true, payments: [], invoices: [] }))
    setApi({
      listOpenInvoices: vi.fn(async () => ({
        ok: true,
        invoices: [
          invoice('new', '300000', day(2026, 11, 1)),
          invoice('old', '200000', day(2026, 9, 1)),
        ],
      })),
      recordCustomerReceipt,
    })
    const onDone = vi.fn()
    wrap(
      <PartyPaymentDialog
        kind="customer"
        partyId="c1"
        partyName="PT Maju Jaya"
        open
        onOpenChange={() => {}}
        onDone={onDone}
        now={NOW}
      />
    )
    await waitFor(() =>
      expect(screen.getByTestId('party-payment-total')).toHaveTextContent('Rp 500,000')
    )
    // Partial payment: the overdue (older) invoice is paid first.
    const amount = screen.getByTestId('party-payment-amount')
    fireEvent.focus(amount)
    fireEvent.change(amount, { target: { value: '250000' } })
    fireEvent.blur(amount)
    await waitFor(() =>
      expect(screen.getByTestId('party-payment-total')).toHaveTextContent('Rp 250,000')
    )
    await userEvent.click(screen.getByTestId('party-payment-submit'))
    await waitFor(() => expect(recordCustomerReceipt).toHaveBeenCalled())
    const req = (recordCustomerReceipt.mock.calls[0] as unknown as [Record<string, unknown>])[0]
    expect(req).toMatchObject({
      customerId: 'c1',
      cashAccountCode: '1110',
      allocations: [
        { invoiceId: 'new', amount: '50000' },
        { invoiceId: 'old', amount: '200000' },
      ],
    })
    expect(onDone).toHaveBeenCalled()
  })

  it('maps a business error to a translated message', async () => {
    setApi({
      listOpenInvoices: vi.fn(async () => ({
        ok: true,
        invoices: [invoice('a', '1000', day(2026, 9, 1))],
      })),
      recordCustomerReceipt: vi.fn(async () => ({
        ok: false,
        code: 'SALES_PERIOD_CLOSED',
        message: 'period_closed',
      })),
    })
    wrap(
      <PartyPaymentDialog
        kind="customer"
        partyId="c1"
        partyName="X"
        open
        onOpenChange={() => {}}
        now={NOW}
      />
    )
    await waitFor(() => expect(screen.getByTestId('party-payment-submit')).toBeEnabled())
    await userEvent.click(screen.getByTestId('party-payment-submit'))
    expect((await screen.findAllByText(/closed accounting period/)).length).toBeGreaterThan(0)
  })
})

describe('PartyStatementView (kartu piutang)', () => {
  it('renders opening, movements with running balance and closing; invoice numbers link to the detail', async () => {
    const getCustomerStatement = vi.fn(async () => ({
      ok: true,
      statement: {
        partyId: 'c1',
        partyCode: 'CUST-001',
        partyName: 'PT Maju Jaya',
        from: null,
        to: null,
        baseCurrency: 'IDR',
        openingBalanceBase: '100000',
        closingBalanceBase: '350000',
        openingBalances: [],
        closingBalances: [],
        rows: [
          {
            date: day(2026, 3, 1),
            documentNumber: 'INV-9',
            refType: 'invoice',
            refId: 'i9',
            reference: null,
            currencyCode: 'IDR',
            debit: '400000',
            credit: '0',
            debitBase: '400000',
            creditBase: '0',
            balanceBase: '500000',
            balance: '500000',
          },
          {
            date: day(2026, 3, 9),
            documentNumber: 'INV-9',
            refType: 'payment',
            refId: 'p1',
            reference: 'TRF 123',
            currencyCode: 'IDR',
            debit: '0',
            credit: '150000',
            debitBase: '0',
            creditBase: '150000',
            balanceBase: '350000',
            balance: '350000',
          },
        ],
      },
    }))
    setApi({ getCustomerStatement })
    wrap(<PartyStatementView kind="customer" partyId="c1" partyName="PT Maju Jaya" now={NOW} />, {
      key: 'customerDetail',
      params: { id: 'c1' },
    })
    const r0 = await screen.findByTestId('statement-row-0')
    expect(within(r0).getByText('Invoice')).toBeInTheDocument()
    expect(within(r0).getByText('Rp 500,000')).toBeInTheDocument()
    expect(within(screen.getByTestId('statement-row-1')).getByText(/TRF 123/)).toBeInTheDocument()
    expect(screen.getByTestId('statement-opening')).toHaveTextContent('Rp 100,000')
    expect(screen.getByTestId('statement-closing')).toHaveTextContent('Rp 350,000')
    // Range defaults to 1 Jan → today (local, inclusive end of day).
    const req = (getCustomerStatement.mock.calls[0] as unknown as [{ from: number; to: number }])[0]
    expect(req.from).toBe(day(2026, 1, 1))
    expect(req.to).toBe(day(2026, 10, 13) - 1)
    await userEvent.click(within(r0).getByText('INV-9'))
    await waitFor(() => expect(screen.getByTestId('probe')).toHaveTextContent('invoiceDetail:i9'))
  })
})

describe('CustomerDetailPage', () => {
  it('shows the summary cards and the documents tab', async () => {
    setApi({
      listCustomers: vi.fn(async () => ({ ok: true, customers: [customer] })),
      getCustomerSummary: vi.fn(async () => ({
        ok: true,
        summary: {
          partyId: 'c1',
          baseCurrency: 'IDR',
          outstandingBase: '2000000',
          overdueBase: '1500000',
          openDocumentCount: 2,
          lastActivityAt: day(2026, 9, 30),
        },
      })),
      listInvoices: vi.fn(async () => ({
        ok: true,
        invoices: [invoice('1', '1500000', day(2020, 1, 1))],
      })),
    })
    wrap(<CustomerDetailPage />, { key: 'customerDetail', params: { id: 'c1' } })
    expect(await screen.findByTestId('party-name')).toHaveTextContent('PT Maju Jaya')
    await waitFor(() =>
      expect(screen.getByTestId('summary-outstanding-value')).toHaveTextContent('Rp 2,000,000')
    )
    expect(screen.getByTestId('summary-overdue-value')).toHaveTextContent('Rp 1,500,000')
    expect(screen.getByTestId('summary-open-value')).toHaveTextContent('2')
    expect(screen.getByTestId('summary-activity-value')).toHaveTextContent('30 Sep 2026')
    const row = await screen.findByTestId('data-table-row-0')
    expect(within(row).getByText('INV-1')).toBeInTheDocument()
    expect(within(row).getByTestId('status-badge')).toHaveAttribute('data-status', 'overdue')
  })

  it('shows a not-found card for an unknown id', async () => {
    setApi({
      listCustomers: vi.fn(async () => ({ ok: true, customers: [] })),
      getCustomerSummary: vi.fn(async () => ({
        ok: false,
        code: 'MASTERS_CUSTOMER_NOT_FOUND',
        message: 'x',
      })),
      listInvoices: vi.fn(async () => ({ ok: true, invoices: [] })),
    })
    wrap(<CustomerDetailPage />, { key: 'customerDetail', params: { id: 'nope' } })
    expect(await screen.findByTestId('party-not-found')).toBeInTheDocument()
  })
})
