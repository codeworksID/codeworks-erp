/**
 * SalesPage (Penjualan hub) — lists, filters, aging drill-down, full-page
 * forms, conversions and regressions from the UX critique:
 *   - lines must never leak between documents (immutable state);
 *   - unit price comes from the item's sellPrice (not defaultCost);
 *   - PPN defaults to 11%; Enter submits; dirty forms are guarded;
 *   - money / dates / statuses are formatted + translated in lists.
 *
 * Pages render through the real RouteProvider + RouteView (see
 * sales-fixtures.tsx), so row clicks really open detail routes.
 */
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { requestSalesIntent } from '../src/renderer/pages/sales/salesIntent'
import {
  buildSalesApi,
  creditNote,
  invoice,
  invoiceLine,
  mountRoute,
  NOW_S,
  order,
  quote,
} from './sales-fixtures'

const DAY = 86_400

beforeEach(() => {
  window.localStorage.clear()
})
afterEach(() => {
  vi.restoreAllMocks()
})

async function openTab(name: string) {
  await userEvent.click(await screen.findByTestId(`sales-tab-${name}`))
}

async function pickCustomer(prefix = 'sales-form-customer', id = 'cust-1') {
  await userEvent.click(await screen.findByTestId(prefix))
  await userEvent.click(await screen.findByTestId(`${prefix}-option-${id}`))
}

async function pickItem(idx: number, itemId = 'item-1', prefix = 'sales-form') {
  await userEvent.click(await screen.findByTestId(`${prefix}-line-item-${idx}`))
  await userEvent.click(await screen.findByTestId(`${prefix}-line-item-${idx}-option-${itemId}`))
}

describe('SalesPage — lists', () => {
  it('invoice list shows date, due date, formatted total + balance and translated statuses', async () => {
    const api = buildSalesApi({
      listInvoices: vi.fn(async () => ({
        ok: true,
        invoices: [
          invoice({ amountPaid: '50000.0000', balanceDue: '172000.0000' }),
          invoice({
            id: 'inv-2',
            documentNumber: 'INV-002/2026',
            dueAtUtc: NOW_S - 40 * DAY,
            amountPaid: '0',
            balanceDue: '222000.0000',
          }),
          invoice({
            id: 'inv-3',
            documentNumber: 'INV-003/2026',
            status: 'draft',
            balanceDue: '222000.0000',
          }),
        ],
      })),
    })
    mountRoute(api, 'sales', {}, 'id')
    await openTab('invoices')
    const row0 = await screen.findByTestId('data-table-row-0')
    const table = row0.closest('table') ?? document.body
    const text = table.textContent ?? ''
    expect(text).toContain('Rp 222.000')
    expect(text).toContain('Rp 172.000')
    expect(text).not.toMatch(/222000\.0000|172000\.0000/)
    // Translated (derived) statuses — never raw enums.
    expect(text).toContain('Sebagian Dibayar')
    expect(text).toContain('Jatuh Tempo')
    expect(text).toContain('Draf')
    // Column headers.
    expect(text).toContain('Jatuh Tempo')
    expect(text).toContain('Sisa')
  })

  it('status chips show counts and filter the rows', async () => {
    const api = buildSalesApi({
      listQuotes: vi.fn(async () => ({
        ok: true,
        quotes: [
          quote({ id: 'q1', documentNumber: 'Q-1', status: 'draft' }),
          quote({ id: 'q2', documentNumber: 'Q-2', status: 'sent' }),
          quote({ id: 'q3', documentNumber: 'Q-3', status: 'sent' }),
        ],
      })),
    })
    mountRoute(api, 'sales')
    await openTab('quotes')
    const sentChip = await screen.findByTestId('sales-quotes-filters-status-sent')
    expect(sentChip).toHaveTextContent('2')
    await userEvent.click(sentChip)
    await waitFor(() => expect(screen.queryByText('Q-1')).toBeNull())
    expect(screen.getByText('Q-2')).toBeInTheDocument()
    expect(screen.getByText('Q-3')).toBeInTheDocument()
  })

  it('row click opens the invoice DETAIL ROUTE (not a dialog)', async () => {
    const api = buildSalesApi({
      listInvoices: vi.fn(async () => ({ ok: true, invoices: [invoice()] })),
    })
    mountRoute(api, 'sales')
    await openTab('invoices')
    await userEvent.click(await screen.findByTestId('data-table-row-0'))
    await waitFor(() =>
      expect(screen.getByTestId('probe-route')).toHaveTextContent('invoiceDetail')
    )
    expect(screen.getByTestId('probe-params')).toHaveTextContent('inv-1')
    expect(await screen.findByTestId('invoice-detail-header-number')).toHaveTextContent(
      'INV-001/2026'
    )
  })

  it('empty list shows a CTA that opens the new-document form', async () => {
    mountRoute(buildSalesApi(), 'sales')
    await openTab('orders')
    await userEvent.click(await screen.findByTestId('data-table-empty-action'))
    expect(await screen.findByTestId('sales-form-title')).toHaveTextContent('New sales order')
  })

  it('credit notes tab lists notes with their invoice reference', async () => {
    const api = buildSalesApi({
      listCreditNotes: vi.fn(async () => ({ ok: true, creditNotes: [creditNote()] })),
    })
    mountRoute(api, 'sales')
    await openTab('creditNotes')
    const row = await screen.findByTestId('data-table-row-0')
    expect(row).toHaveTextContent('CN-001/2026')
    expect(row).toHaveTextContent('INV-001/2026')
    expect(row).toHaveTextContent('Rp 111,000')
  })
})

describe('SalesPage — Umur Piutang', () => {
  const AGING = {
    asOf: NOW_S,
    baseCurrency: 'IDR',
    buckets: { current: '222000', b0_30: '0', b31_60: '150000', b61_90: '0', b90Plus: '0' },
    counts: { current: 1, b0_30: 0, b31_60: 1, b61_90: 0, b90Plus: 0 },
    total: '372000',
  }
  const INVOICES = [
    invoice(),
    invoice({
      id: 'inv-old',
      documentNumber: 'INV-OLD/2026',
      customerId: 'cust-2',
      customerName: 'Globex',
      total: '150000.0000',
      balanceDue: '150000.0000',
      dueAtUtc: NOW_S - 45 * DAY,
    }),
  ]

  it('renders 5 buckets + total and a per-customer breakdown', async () => {
    const api = buildSalesApi({
      getARAgings: vi.fn(async () => ({ ok: true, aging: AGING })),
      listInvoices: vi.fn(async () => ({ ok: true, invoices: INVOICES })),
    })
    mountRoute(api, 'sales')
    await openTab('aging')
    for (const b of ['current', 'b0_30', 'b31_60', 'b61_90', 'b90Plus']) {
      expect(await screen.findByTestId(`ar-bucket-${b}`)).toBeInTheDocument()
    }
    expect(screen.getByTestId('ar-bucket-current')).toHaveTextContent('Rp 222,000')
    expect(screen.getByTestId('ar-bucket-current')).toHaveTextContent('1 invoice')
    expect(screen.getByTestId('ar-bucket-total')).toHaveTextContent('Rp 372,000')
    expect(screen.getByTestId('ar-bucket-total')).toHaveTextContent('2 invoices')
    expect(screen.getByTestId('aging-cell-cust-2-b31_60')).toHaveTextContent('Rp 150,000')
  })

  it('clicking a bucket opens the invoice list filtered to that bucket', async () => {
    const api = buildSalesApi({
      getARAgings: vi.fn(async () => ({ ok: true, aging: AGING })),
      listInvoices: vi.fn(async () => ({ ok: true, invoices: INVOICES })),
    })
    mountRoute(api, 'sales')
    await openTab('aging')
    await userEvent.click(await screen.findByTestId('ar-bucket-b31_60'))
    expect(await screen.findByTestId('sales-invoices-bucket-chip')).toHaveTextContent('31–60')
    await waitFor(() => expect(screen.queryByText('INV-001/2026')).toBeNull())
    expect(screen.getByText('INV-OLD/2026')).toBeInTheDocument()
    // Clearing the chip shows everything again.
    await userEvent.click(screen.getByTestId('sales-invoices-bucket-chip'))
    expect(await screen.findByText('INV-001/2026')).toBeInTheDocument()
  })
})

describe('SalesPage — new invoice form', () => {
  it('prefills sellPrice + 11% PPN, Enter submits, and opens the new invoice', async () => {
    const api = buildSalesApi()
    mountRoute(api, 'sales')
    await openTab('invoices')
    await userEvent.click(await screen.findByTestId('sales-new-button'))
    await pickCustomer()
    await pickItem(0)

    const price = screen.getByTestId('sales-form-line-price-0') as HTMLInputElement
    expect(price.value).toBe('100,000') // sellPrice, NOT defaultCost (60,000)
    expect((screen.getByTestId('sales-form-line-tax-0') as HTMLInputElement).value).toBe('11')

    const qty = screen.getByTestId('sales-form-line-qty-0')
    await userEvent.clear(qty)
    await userEvent.type(qty, '3{enter}')

    await waitFor(() => expect(api.createInvoice).toHaveBeenCalledTimes(1))
    const req = api.createInvoice.mock.calls[0]?.[0] as Record<string, unknown>
    expect(req).toMatchObject({
      customerId: 'cust-1',
      currencyCode: 'IDR',
      lines: [{ itemId: 'item-1', qty: '3', unitPrice: '100000', taxRate: '11' }],
    })
    expect(typeof req.issuedAtUtc).toBe('number')
    // Due date = issue date + the customer's 14-day terms.
    expect((req.dueAtUtc as number) - (req.issuedAtUtc as number)).toBe(14 * DAY)
    await waitFor(() =>
      expect(screen.getByTestId('probe-route')).toHaveTextContent('invoiceDetail')
    )
    expect(screen.getByTestId('probe-params')).toHaveTextContent('inv-new')
  })

  it('shows inline errors instead of saving when the customer / lines are missing', async () => {
    const api = buildSalesApi()
    mountRoute(api, 'sales')
    await openTab('invoices')
    await userEvent.click(await screen.findByTestId('sales-new-button'))
    await userEvent.click(await screen.findByTestId('sales-form-save'))
    expect(await screen.findByTestId('sales-form-errors')).toHaveTextContent('Fix 2 fields')
    expect(screen.getByText('Choose a customer')).toBeInTheDocument()
    expect(api.createInvoice).not.toHaveBeenCalled()
  })

  it('picking a sales order copies its lines into the invoice', async () => {
    const api = buildSalesApi({
      listOrders: vi.fn(async () => ({ ok: true, orders: [order()] })),
    })
    mountRoute(api, 'sales')
    await openTab('invoices')
    await userEvent.click(await screen.findByTestId('sales-new-button'))
    await userEvent.click(await screen.findByTestId('sales-form-order'))
    await userEvent.click(await screen.findByTestId('sales-form-order-option-order-1'))
    await waitFor(() =>
      expect((screen.getByTestId('sales-form-line-qty-0') as HTMLInputElement).value).toBe('3')
    )
    expect((screen.getByTestId('sales-form-line-price-0') as HTMLInputElement).value).toBe('95,000')
    await userEvent.click(screen.getByTestId('sales-form-save'))
    await waitFor(() => expect(api.createInvoice).toHaveBeenCalled())
    expect(api.createInvoice.mock.calls[0]?.[0]).toMatchObject({
      customerId: 'cust-1',
      salesOrderId: 'order-1',
      lines: [{ itemId: 'item-1', qty: '3', unitPrice: '95000', taxRate: '11' }],
    })
  })

  it('foreign currency: shows the FX summary with the current rate', async () => {
    mountRoute(buildSalesApi(), 'sales')
    await openTab('invoices')
    await userEvent.click(await screen.findByTestId('sales-new-button'))
    await pickCustomer('sales-form-customer', 'cust-2') // USD customer → currency follows
    await pickItem(0)
    const summary = await screen.findByTestId('sales-form-fx-summary')
    await waitFor(() => expect(summary.textContent ?? '').toContain('1 USD = Rp 16.000'))
    expect(screen.getByTestId('sales-form-fx-rate')).toBeInTheDocument()
  })
})

describe('SalesPage — regressions', () => {
  it('lines never leak into the next new document (Save & New / Cancel)', async () => {
    const api = buildSalesApi()
    mountRoute(api, 'sales')
    await openTab('quotes')
    await userEvent.click(await screen.findByTestId('sales-new-button'))
    await pickCustomer()
    await pickItem(0)
    const qty = screen.getByTestId('sales-form-line-qty-0')
    await userEvent.clear(qty)
    await userEvent.type(qty, '7')
    await userEvent.click(screen.getByTestId('sales-form-add-line'))
    await userEvent.click(screen.getByTestId('sales-form-save-new'))
    await waitFor(() => expect(api.createQuote).toHaveBeenCalledTimes(1))
    expect(api.createQuote.mock.calls[0]?.[0]).toEqual({
      customerId: 'cust-1',
      currencyCode: 'IDR',
      pricesIncludeTax: false,
      lines: [
        { itemId: 'item-1', description: 'Widget', qty: '7', unitPrice: '100000', taxRate: '11' },
      ],
    })

    // The fresh form has exactly one pristine line.
    await waitFor(() => expect(screen.queryByTestId('sales-form-line-1')).toBeNull())
    expect((screen.getByTestId('sales-form-line-qty-0') as HTMLInputElement).value).toBe('1')
    expect((screen.getByTestId('sales-form-line-price-0') as HTMLInputElement).value).toBe('')
    expect((screen.getByTestId('sales-form-line-tax-0') as HTMLInputElement).value).toBe('11')
    expect(screen.getByTestId('sales-form-customer')).toHaveTextContent('Select customer')

    // Cancel (clean form) → list; a new order form starts blank too.
    await userEvent.click(screen.getByTestId('sales-form-cancel'))
    await openTab('orders')
    await userEvent.click(await screen.findByTestId('sales-new-button'))
    expect((screen.getByTestId('sales-form-line-qty-0') as HTMLInputElement).value).toBe('1')
    expect(screen.getByTestId('sales-form-line-total-0')).toHaveTextContent('Rp 0')
  })

  it('a dirty form asks before navigating away (unsaved-changes guard)', async () => {
    mountRoute(buildSalesApi(), 'sales')
    await openTab('quotes')
    await userEvent.click(await screen.findByTestId('sales-new-button'))
    await pickCustomer()
    await userEvent.click(screen.getByTestId('probe-go-dashboard'))
    expect(await screen.findByTestId('unsaved-changes-dialog')).toBeInTheDocument()
    expect(screen.getByTestId('probe-route')).toHaveTextContent('sales')
    // Cancel button asks too.
    await userEvent.click(screen.getByTestId('unsaved-changes-dialog-cancel'))
    await userEvent.click(screen.getByTestId('sales-form-cancel'))
    expect(await screen.findByTestId('sales-form-discard')).toBeInTheDocument()
  })

  it('maps SALES_FX_RATE_MISSING to the translated toast', async () => {
    const api = buildSalesApi({
      createInvoice: vi.fn(async () => ({
        ok: false,
        code: 'SALES_FX_RATE_MISSING',
        message: 'fx_rate_missing',
      })),
    })
    mountRoute(api, 'sales')
    await openTab('invoices')
    await userEvent.click(await screen.findByTestId('sales-new-button'))
    await pickCustomer()
    await pickItem(0)
    await userEvent.click(screen.getByTestId('sales-form-save'))
    expect(await screen.findByText(/Settings → FX Rates/)).toBeInTheDocument()
  })
})

describe('SalesPage — conversions, edit and duplicate via intents', () => {
  it('quote → invoice carries the quote lines and links salesQuoteId', async () => {
    const api = buildSalesApi()
    requestSalesIntent({ form: { kind: 'invoice', fromQuoteId: 'quote-1' } })
    mountRoute(api, 'sales')
    await waitFor(() =>
      expect((screen.getByTestId('sales-form-line-qty-0') as HTMLInputElement).value).toBe('3')
    )
    expect(screen.getByTestId('sales-form-customer')).toHaveTextContent('Acme')
    await userEvent.click(screen.getByTestId('sales-form-save'))
    await waitFor(() => expect(api.createInvoice).toHaveBeenCalled())
    expect(api.createInvoice.mock.calls[0]?.[0]).toMatchObject({
      salesQuoteId: 'quote-1',
      lines: [{ itemId: 'item-1', qty: '3', unitPrice: '95000' }],
    })
  })

  it('quote → order creates the order with the lines and closes the quote', async () => {
    const api = buildSalesApi()
    requestSalesIntent({ form: { kind: 'order', fromQuoteId: 'quote-1' } })
    mountRoute(api, 'sales')
    await waitFor(() =>
      expect((screen.getByTestId('sales-form-line-qty-0') as HTMLInputElement).value).toBe('3')
    )
    await userEvent.click(screen.getByTestId('sales-form-save'))
    await waitFor(() => expect(api.createOrder).toHaveBeenCalled())
    expect(api.createOrder.mock.calls[0]?.[0]).toMatchObject({
      customerId: 'cust-1',
      lines: [
        { itemId: 'item-1', description: 'Widget', qty: '3', unitPrice: '95000', taxRate: '11' },
      ],
    })
    await waitFor(() =>
      expect(api.updateQuoteStatus).toHaveBeenCalledWith({ id: 'quote-1', status: 'invoiced' })
    )
    await waitFor(() => expect(screen.getByTestId('probe-route')).toHaveTextContent('orderDetail'))
  })

  it('editing a draft invoice loads it and saves through updateInvoice', async () => {
    const api = buildSalesApi({
      getInvoice: vi.fn(async () => ({
        ok: true,
        invoice: invoice({ status: 'draft' }),
        lines: [
          {
            id: 'l1',
            salesInvoiceId: 'inv-1',
            itemId: 'item-1',
            qty: '2.0000',
            unitPrice: '100000.0000',
            lineTotal: '200000.0000',
            taxRate: '11.0000',
            currencyCode: 'IDR',
            fxRateLockedAt: null,
          },
        ],
      })),
    })
    requestSalesIntent({ form: { kind: 'invoice', editId: 'inv-1' } })
    mountRoute(api, 'sales')
    expect(await screen.findByTestId('sales-form-title')).toHaveTextContent(
      'Edit invoice INV-001/2026'
    )
    const qty = await screen.findByTestId('sales-form-line-qty-0')
    expect((qty as HTMLInputElement).value).toBe('2')
    await userEvent.clear(qty)
    await userEvent.type(qty, '5')
    await userEvent.click(screen.getByTestId('sales-form-save'))
    await waitFor(() => expect(api.updateInvoice).toHaveBeenCalled())
    expect(api.updateInvoice.mock.calls[0]?.[0]).toMatchObject({
      invoiceId: 'inv-1',
      customerId: 'cust-1',
      salesOrderId: null,
      lines: [{ itemId: 'item-1', qty: '5', unitPrice: '100000', taxRate: '11' }],
    })
    expect(api.createInvoice).not.toHaveBeenCalled()
  })

  it('duplicate copies customer + lines into a NEW document', async () => {
    const api = buildSalesApi()
    requestSalesIntent({ form: { kind: 'invoice', duplicateId: 'inv-1' } })
    mountRoute(api, 'sales')
    expect(await screen.findByTestId('sales-form-title')).toHaveTextContent('New invoice')
    await waitFor(() =>
      expect((screen.getByTestId('sales-form-line-qty-0') as HTMLInputElement).value).toBe('2')
    )
    await userEvent.click(screen.getByTestId('sales-form-save'))
    await waitFor(() => expect(api.createInvoice).toHaveBeenCalled())
    const req = api.createInvoice.mock.calls[0]?.[0] as Record<string, unknown>
    expect(req).toMatchObject({ customerId: 'cust-1', lines: [{ itemId: 'item-1', qty: '2' }] })
    expect(req.salesOrderId).toBeUndefined()
  })

  it('credit note from an invoice uses the returnable lines and caps the qty', async () => {
    const api = buildSalesApi({
      listInvoices: vi.fn(async () => ({ ok: true, invoices: [invoice()] })),
    })
    requestSalesIntent({ creditNoteFromInvoiceId: 'inv-1' })
    mountRoute(api, 'sales')
    const qty = await screen.findByTestId('credit-note-line-qty-0')
    await waitFor(() => expect((qty as HTMLInputElement).value).toBe('2'))
    expect(api.getInvoiceReturnableLines).toHaveBeenCalledWith({ invoiceId: 'inv-1' })

    await userEvent.clear(qty)
    await userEvent.type(qty, '5')
    await userEvent.click(screen.getByTestId('credit-note-save'))
    expect(await screen.findByText('Max. returnable 2')).toBeInTheDocument()
    expect(api.createCreditNote).not.toHaveBeenCalled()

    await userEvent.clear(qty)
    await userEvent.type(qty, '1')
    await userEvent.type(screen.getByTestId('credit-note-reason'), 'Rusak')
    await userEvent.click(screen.getByTestId('credit-note-save'))
    await waitFor(() => expect(api.createCreditNote).toHaveBeenCalled())
    expect(api.createCreditNote.mock.calls[0]?.[0]).toMatchObject({
      invoiceId: 'inv-1',
      reason: 'Rusak',
      lines: [{ itemId: 'item-1', qty: '1', restock: true, taxRate: '11' }],
    })
    await waitFor(() =>
      expect(screen.getByTestId('probe-route')).toHaveTextContent('creditNoteDetail')
    )
  })
})

describe('SalesPage — prices that include tax', () => {
  const INSIDE = {
    pricesIncludeTax: true,
    subtotal: '150000.0000',
    taxAmount: '16500.0000',
    total: '166500.0000',
  }
  const LINE = { qty: '10.0000', unitPrice: '16650.0000', taxRate: '11' }

  it('unticking a draft invoice shows the new total and is sent as false', async () => {
    const draft = invoice({ status: 'draft', ...INSIDE })
    const api = buildSalesApi({
      listInvoices: vi.fn(async () => ({ ok: true, invoices: [draft] })),
      getInvoice: vi.fn(async () => ({ ok: true, invoice: draft, lines: [invoiceLine(LINE)] })),
    })
    requestSalesIntent({ form: { kind: 'invoice', editId: 'inv-1' } })
    mountRoute(api, 'sales')
    const tick = await screen.findByTestId('sales-form-prices-include-tax')
    await waitFor(() => expect(tick).toBeChecked())
    const total = () => screen.getByTestId('sales-form-totals-total')
    expect(total()).toHaveTextContent('Rp 166,500')
    await userEvent.click(tick)
    expect(total()).toHaveTextContent('Rp 184,815')
    await userEvent.click(screen.getByTestId('sales-form-save'))
    await waitFor(() => expect(api.updateInvoice).toHaveBeenCalled())
    expect(api.updateInvoice.mock.calls[0]?.[0]).toMatchObject({ pricesIncludeTax: false })
  })

  it('a credit note follows its invoice and the tick cannot be changed', async () => {
    const api = buildSalesApi({
      listInvoices: vi.fn(async () => ({ ok: true, invoices: [invoice(INSIDE)] })),
      getInvoiceReturnableLines: vi.fn(async () => ({
        ok: true,
        lines: [
          {
            itemId: 'item-1',
            itemName: 'Widget',
            unitPrice: '16650.0000',
            taxRate: '11',
            invoicedQty: '10.0000',
            returnedQty: '0.0000',
            returnableQty: '10.0000',
          },
        ],
      })),
    })
    requestSalesIntent({ creditNoteFromInvoiceId: 'inv-1' })
    mountRoute(api, 'sales')
    const tick = await screen.findByTestId('credit-note-prices-include-tax')
    await waitFor(() => expect(tick).toBeChecked())
    expect(tick).toBeDisabled()
    await screen.findByTestId('credit-note-line-qty-0')
    await userEvent.click(screen.getByTestId('credit-note-save'))
    await waitFor(() => expect(api.createCreditNote).toHaveBeenCalled())
    expect(api.createCreditNote.mock.calls[0]?.[0]).toMatchObject({ pricesIncludeTax: true })
  })

  it('a template made from such an invoice keeps the tick', async () => {
    const source = invoice(INSIDE)
    const api = buildSalesApi({
      listInvoices: vi.fn(async () => ({ ok: true, invoices: [source] })),
      getInvoice: vi.fn(async () => ({ ok: true, invoice: source, lines: [invoiceLine(LINE)] })),
    })
    requestSalesIntent({ tab: 'recurring', recurringFromInvoiceId: 'inv-1' })
    mountRoute(api, 'sales')
    await waitFor(() => expect(screen.getByTestId('recurring-prices-include-tax')).toBeChecked())
    expect(screen.getByTestId('recurring-totals-total')).toHaveTextContent('Rp 166,500')
    await userEvent.click(screen.getByTestId('recurring-save'))
    await waitFor(() => expect(api.createRecurringInvoice).toHaveBeenCalled())
    expect(api.createRecurringInvoice.mock.calls[0]?.[0]).toMatchObject({ pricesIncludeTax: true })
  })
})

describe('SalesPage — Faktur Berulang', () => {
  const TEMPLATE = {
    id: 'tpl-1',
    customerId: 'cust-1',
    customerName: 'Acme',
    currencyCode: 'IDR',
    lines: [{ itemId: 'item-1', qty: '1', unitPrice: '100000', taxRate: '11' }],
    interval: 'monthly',
    nextRunDate: '2099-01-01',
    endDate: null,
    isActive: true,
    lastInvoiceId: null,
    createdAt: 1,
    updatedAt: 1,
  }

  it('lists templates and pauses one', async () => {
    const api = buildSalesApi({
      listRecurringInvoices: vi.fn(async () => ({ ok: true, templates: [TEMPLATE] })),
    })
    mountRoute(api, 'sales')
    await openTab('recurring')
    const row = await screen.findByTestId('data-table-row-0')
    expect(row).toHaveTextContent('Acme')
    expect(row).toHaveTextContent('Monthly')
    expect(row).toHaveTextContent('Rp 111,000')
    await userEvent.click(within(row).getByTestId('recurring-toggle-tpl-1'))
    await waitFor(() =>
      expect(api.updateRecurringInvoice).toHaveBeenCalledWith({ id: 'tpl-1', isActive: false })
    )
  })

  it('"run now" makes the template due today and runs it', async () => {
    const api = buildSalesApi({
      listRecurringInvoices: vi.fn(async () => ({ ok: true, templates: [TEMPLATE] })),
      runDueRecurringInvoices: vi.fn(async () => ({
        ok: true,
        created: [{ templateId: 'tpl-1', invoiceId: 'inv-9', runDate: '2026-10-12' }],
        errors: [],
      })),
    })
    mountRoute(api, 'sales')
    await openTab('recurring')
    await userEvent.click(await screen.findByTestId('recurring-run-tpl-1'))
    await waitFor(() => expect(api.runDueRecurringInvoices).toHaveBeenCalled())
    expect(api.updateRecurringInvoice.mock.calls[0]?.[0]).toMatchObject({
      id: 'tpl-1',
      isActive: true,
    })
    await waitFor(() =>
      expect(screen.getByTestId('probe-route')).toHaveTextContent('invoiceDetail')
    )
  })

  it('creates a template from an invoice', async () => {
    const api = buildSalesApi({
      listInvoices: vi.fn(async () => ({ ok: true, invoices: [invoice()] })),
    })
    requestSalesIntent({ tab: 'recurring', recurringFromInvoiceId: 'inv-1' })
    mountRoute(api, 'sales')
    expect(await screen.findByTestId('recurring-dialog')).toBeInTheDocument()
    // Wait for the source-invoice prefill to land (customer + lines from getInvoice).
    await waitFor(() => expect(screen.getByTestId('recurring-customer')).toHaveTextContent('Acme'))
    await userEvent.click(screen.getByTestId('recurring-save'))
    await waitFor(() => expect(api.createRecurringInvoice).toHaveBeenCalled())
    expect(api.createRecurringInvoice.mock.calls[0]?.[0]).toMatchObject({
      customerId: 'cust-1',
      currencyCode: 'IDR',
      interval: 'monthly',
      lines: [{ itemId: 'item-1', qty: '2', unitPrice: '100000', taxRate: '11' }],
    })
  })

  it('edits a template lines + schedule and calls updateRecurring with the new lines', async () => {
    const api = buildSalesApi({
      listRecurringInvoices: vi.fn(async () => ({ ok: true, templates: [TEMPLATE] })),
    })
    mountRoute(api, 'sales')
    await openTab('recurring')
    await userEvent.click(await screen.findByTestId('recurring-edit-tpl-1'))
    expect(await screen.findByTestId('recurring-dialog')).toBeInTheDocument()
    // Wait for the edit prefill: customer "Acme" lands, lines loaded.
    await waitFor(() => expect(screen.getByTestId('recurring-customer')).toHaveTextContent('Acme'))
    // Bump the qty on the existing line from 1 → 5 (to verify a real edit
    // round-trips through updateRecurring).
    const qty = screen.getByTestId('recurring-lines-line-qty-0') as HTMLInputElement
    await userEvent.clear(qty)
    await userEvent.type(qty, '5')
    // Switch the interval from monthly → weekly.
    await userEvent.click(screen.getByTestId('recurring-interval'))
    await userEvent.click(await screen.findByTestId('recurring-interval-option-weekly'))
    await userEvent.click(screen.getByTestId('recurring-save'))
    await waitFor(() => expect(api.updateRecurringInvoice).toHaveBeenCalled())
    const body = api.updateRecurringInvoice.mock.calls.at(-1)?.[0]
    expect(body).toMatchObject({
      id: 'tpl-1',
      customerId: 'cust-1',
      currencyCode: 'IDR',
      interval: 'weekly',
    })
    // Lines array sent carries the new qty for the same item.
    expect(body?.lines).toEqual([
      { itemId: 'item-1', qty: '5', unitPrice: '100000', taxRate: '11' },
    ])
  })

  it('creates a template from scratch (no source invoice)', async () => {
    const api = buildSalesApi()
    mountRoute(api, 'sales')
    await openTab('recurring')
    await userEvent.click(await screen.findByTestId('recurring-new'))
    expect(await screen.findByTestId('recurring-dialog')).toBeInTheDocument()
    // Pick customer + item on the empty form.
    await pickCustomer('recurring-customer', 'cust-1')
    await pickItem(0, 'item-1', 'recurring-lines')
    // Save → createRecurring (NOT update).
    await userEvent.click(screen.getByTestId('recurring-save'))
    await waitFor(() => expect(api.createRecurringInvoice).toHaveBeenCalled())
    const body = api.createRecurringInvoice.mock.calls[0]?.[0]
    expect(body).toMatchObject({
      customerId: 'cust-1',
      currencyCode: 'IDR',
      interval: 'monthly',
    })
    expect(body?.lines).toHaveLength(1)
    expect(body?.lines[0]).toMatchObject({ itemId: 'item-1' })
  })

  it('blocks saving an empty template (no customer, no lines)', async () => {
    const api = buildSalesApi()
    mountRoute(api, 'sales')
    await openTab('recurring')
    await userEvent.click(await screen.findByTestId('recurring-new'))
    expect(await screen.findByTestId('recurring-dialog')).toBeInTheDocument()
    // Submit without picking a customer or item → must NOT call create.
    await userEvent.click(screen.getByTestId('recurring-save'))
    // Wait a tick so the click would have propagated if save was called.
    await new Promise((r) => setTimeout(r, 50))
    expect(api.createRecurringInvoice).not.toHaveBeenCalled()
    expect(api.updateRecurringInvoice).not.toHaveBeenCalled()
    // Inline errors are visible (customer + lines + per-line item).
    expect(screen.getByText('Pick a customer')).toBeInTheDocument()
    expect(screen.getByText('At least one line is required')).toBeInTheDocument()
  })
})

describe('SalesPage — route params (command palette)', () => {
  it("navigate('sales', { tab, action: 'new' }) opens that tab's new form", async () => {
    mountRoute(buildSalesApi(), 'sales', { tab: 'orders', action: 'new' })
    expect(await screen.findByTestId('sales-form-title')).toHaveTextContent('New sales order')
  })

  it("navigate('sales', { tab: 'aging' }) opens the aging tab", async () => {
    mountRoute(buildSalesApi(), 'sales', { tab: 'aging' })
    expect(await screen.findByTestId('aging-tab')).toBeInTheDocument()
  })
})

describe('SalesPage — Umur Piutang from reports:agingByParty', () => {
  it('uses the GL per-customer report for the breakdown and bucket drill-down', async () => {
    const totals = {
      asOf: NOW_S,
      baseCurrency: 'IDR',
      buckets: { current: '0', b0_30: '0', b31_60: '0', b61_90: '90000', b90Plus: '0' },
      counts: { current: 0, b0_30: 0, b31_60: 0, b61_90: 1, b90Plus: 0 },
      total: '90000',
    }
    const api = buildSalesApi({
      listInvoices: vi.fn(async () => ({
        ok: true,
        invoices: [invoice(), invoice({ id: 'inv-2', documentNumber: 'INV-002/2026' })],
      })),
      reportsAgingByParty: vi.fn(async () => ({
        ok: true,
        report: {
          kind: 'ar',
          asOf: NOW_S,
          baseCurrency: 'IDR',
          totals,
          parties: [
            {
              partyId: 'cust-1',
              partyName: 'Acme GL',
              buckets: totals.buckets,
              counts: totals.counts,
              total: '90000',
              items: [
                {
                  docId: 'inv-2',
                  docType: 'sales_invoice',
                  documentNumber: 'INV-002/2026',
                  dueAtUtc: NOW_S,
                  open: '90000',
                  bucket: 'b61_90',
                },
              ],
            },
          ],
        },
      })),
    })
    mountRoute(api, 'sales')
    await openTab('aging')
    expect(await screen.findByText('Acme GL')).toBeInTheDocument()
    expect(screen.getByTestId('aging-cell-cust-1-b61_90')).toHaveTextContent('Rp 90,000')
    expect(screen.getByTestId('ar-bucket-b61_90')).toHaveTextContent('Rp 90,000')
    await userEvent.click(screen.getByTestId('ar-bucket-b61_90'))
    await waitFor(() => expect(screen.queryByText('INV-001/2026')).toBeNull())
    expect(screen.getByText('INV-002/2026')).toBeInTheDocument()
  })
})
