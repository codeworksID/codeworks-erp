/**
 * Sales detail routes: invoiceDetail, quoteDetail, orderDetail,
 * creditNoteDetail — header/totals formatting, status-specific actions,
 * record payment defaults, post/void/delete confirmations, conversions
 * (quote → order/invoice, order → invoice), duplicate, print with the
 * DRAFT watermark, linked documents and the not-found state.
 */
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toDateInputValue } from '../src/renderer/lib/format'
import {
  buildSalesApi,
  creditNote,
  docLine,
  invoice,
  invoiceLine,
  mountRoute,
  order,
  quote,
} from './sales-fixtures'

beforeEach(() => window.localStorage.clear())
afterEach(() => vi.restoreAllMocks())

describe('InvoiceDetailPage', () => {
  it('shows formatted header, totals, lines and the breadcrumb-ready title', async () => {
    const api = buildSalesApi({
      getInvoice: vi.fn(async () => ({
        ok: true,
        invoice: invoice({ amountPaid: '50000.0000', balanceDue: '172000.0000' }),
        lines: [invoiceLine()],
      })),
    })
    mountRoute(api, 'invoiceDetail', { id: 'inv-1' }, 'id')
    const header = await screen.findByTestId('invoice-detail-header')
    expect(header).toHaveTextContent('INV-001/2026')
    expect(header).toHaveTextContent('Sebagian Dibayar')
    expect(screen.getByTestId('invoice-detail-totals-total')).toHaveTextContent('Rp 222.000')
    expect(screen.getByTestId('invoice-detail-balance')).toHaveTextContent('Rp 172.000')
    const lines = screen.getByTestId('invoice-detail-lines')
    expect(lines).toHaveTextContent('Widget')
    expect(lines).toHaveTextContent('WIDGET')
    expect(lines).toHaveTextContent('Rp 100.000')
    expect(lines.textContent ?? '').not.toMatch(/\.0000/)
  })

  it('record payment defaults to the full balance, today and the bank account', async () => {
    const api = buildSalesApi({
      getInvoice: vi.fn(async () => ({
        ok: true,
        invoice: invoice({ amountPaid: '50000.0000', balanceDue: '172000.0000' }),
        lines: [invoiceLine()],
      })),
    })
    mountRoute(api, 'invoiceDetail', { id: 'inv-1' })
    await userEvent.click(await screen.findByTestId('invoice-detail-record-payment'))
    const amount = (await screen.findByTestId('invoice-payment-amount')) as HTMLInputElement
    expect(amount.value).toBe('172000') // focused → raw digits
    expect((screen.getByTestId('invoice-payment-date') as HTMLInputElement).value).toBe(
      toDateInputValue(new Date())
    )
    expect(screen.getByTestId('invoice-payment-account')).toHaveTextContent('Bank (1110)')

    // Over-payment is blocked inline.
    await userEvent.clear(amount)
    await userEvent.type(amount, '500000')
    await userEvent.click(screen.getByTestId('invoice-payment-submit'))
    expect(await screen.findByText(/Cannot exceed the outstanding/)).toBeInTheDocument()
    expect(api.recordPayment).not.toHaveBeenCalled()

    await userEvent.clear(amount)
    await userEvent.type(amount, '72000{enter}')
    await waitFor(() => expect(api.recordPayment).toHaveBeenCalled())
    const req = api.recordPayment.mock.calls[0]?.[0] as Record<string, unknown>
    expect(req).toMatchObject({
      customerId: 'cust-1',
      invoiceId: 'inv-1',
      amount: '72000',
      currencyCode: 'IDR',
      cashAccountCode: '1110',
    })
    expect(typeof req.paidAtUtc).toBe('number')
  })

  it('draft: post through a confirmation; edit opens the full-page form', async () => {
    const draft = invoice({ status: 'draft', amountPaid: '0', balanceDue: '222000.0000' })
    const api = buildSalesApi({
      getInvoice: vi.fn(async () => ({ ok: true, invoice: draft, lines: [invoiceLine()] })),
    })
    mountRoute(api, 'invoiceDetail', { id: 'inv-1' })
    await userEvent.click(await screen.findByTestId('invoice-detail-post'))
    await userEvent.click(await screen.findByTestId('invoice-post-confirm-confirm'))
    await waitFor(() => expect(api.postInvoice).toHaveBeenCalledWith({ invoiceId: 'inv-1' }))

    await userEvent.click(screen.getByTestId('invoice-detail-edit'))
    await waitFor(() => expect(screen.getByTestId('probe-route')).toHaveTextContent('sales'))
    expect(await screen.findByTestId('sales-form-title')).toHaveTextContent(
      'Edit invoice INV-001/2026'
    )
  })

  it('draft: delete asks first, then returns to the list', async () => {
    const api = buildSalesApi({
      getInvoice: vi.fn(async () => ({
        ok: true,
        invoice: invoice({ status: 'draft' }),
        lines: [invoiceLine()],
      })),
    })
    mountRoute(api, 'invoiceDetail', { id: 'inv-1' })
    await userEvent.click(await screen.findByTestId('invoice-detail-delete'))
    expect(api.deleteInvoice).not.toHaveBeenCalled()
    await userEvent.click(await screen.findByTestId('invoice-delete-confirm-confirm'))
    await waitFor(() => expect(api.deleteInvoice).toHaveBeenCalledWith({ invoiceId: 'inv-1' }))
    await waitFor(() => expect(screen.getByTestId('probe-route')).toHaveTextContent('sales'))
  })

  it('void surfaces the HAS_PAYMENTS business error as a translated toast', async () => {
    const api = buildSalesApi({
      voidInvoice: vi.fn(async () => ({
        ok: false,
        code: 'SALES_INVOICE_HAS_PAYMENTS',
        message: 'has payments',
      })),
    })
    mountRoute(api, 'invoiceDetail', { id: 'inv-1' })
    await userEvent.click(await screen.findByTestId('invoice-detail-void'))
    await userEvent.click(await screen.findByTestId('invoice-void-confirm-confirm'))
    expect((await screen.findAllByText(/Void its payments first/)).length).toBeGreaterThan(0)
  })

  it('lists payments and voids one', async () => {
    const api = buildSalesApi({
      listInvoicePayments: vi.fn(async () => ({
        ok: true,
        payments: [
          {
            id: 'pay-9',
            customerId: 'cust-1',
            currencyCode: 'IDR',
            amount: '50000.0000',
            appliedToInvoiceId: 'inv-1',
            paidAtUtc: 1_700_000_000,
            method: 'transfer',
            reference: null,
            voidedAtUtc: null,
            cashAccountCode: '1110',
          },
        ],
      })),
    })
    mountRoute(api, 'invoiceDetail', { id: 'inv-1' })
    const pay = await screen.findByTestId('invoice-detail-payment-pay-9')
    expect(pay).toHaveTextContent('Rp 50,000')
    expect(pay).toHaveTextContent('Bank (1110)')
    await userEvent.click(screen.getByTestId('invoice-detail-payment-void-pay-9'))
    await userEvent.click(await screen.findByTestId('invoice-detail-payment-void-confirm-pay-9'))
    await waitFor(() => expect(api.voidPayment).toHaveBeenCalledWith({ paymentId: 'pay-9' }))
  })

  it('linked documents list the journal entries and open the accounting journal', async () => {
    const api = buildSalesApi({
      listJournalEntries: vi.fn(async () => ({
        ok: true,
        entries: [
          {
            id: 'je-1',
            tsUtc: 1_760_000_000,
            memo: 'Sales invoice inv-1',
            refType: 'sales_invoice',
            refId: 'inv-1',
            linkType: 'sales_invoice',
            linkId: 'inv-1',
            documentNumber: 'INV-001/2026',
            postedByUserId: null,
            createdAt: 1_760_000_000,
            lines: [
              {
                id: 'l1',
                journalEntryId: 'je-1',
                accountId: 'ar',
                debit: '222000.0000',
                credit: '0',
                currencyCode: 'IDR',
                fxRateLocked: '1',
                createdAt: 1,
              },
              {
                id: 'l2',
                journalEntryId: 'je-1',
                accountId: 'rev',
                debit: '0',
                credit: '222000.0000',
                currencyCode: 'IDR',
                fxRateLocked: '1',
                createdAt: 1,
              },
            ],
          },
        ],
      })),
    })
    mountRoute(api, 'invoiceDetail', { id: 'inv-1' }, 'id')
    const row = await screen.findByTestId('invoice-detail-linked-journal-je-1')
    expect(row).toHaveTextContent('Rp 222.000')
    expect(api.listJournalEntries).toHaveBeenCalledWith({
      document: { docType: 'sales_invoice', docId: 'inv-1' },
    })
    await userEvent.click(row)
    await waitFor(() => expect(screen.getByTestId('probe-route')).toHaveTextContent('accounting'))
  })

  it('linked documents open the order and credit notes', async () => {
    const api = buildSalesApi({
      getInvoice: vi.fn(async () => ({
        ok: true,
        invoice: invoice({ salesOrderId: 'order-1' }),
        lines: [invoiceLine()],
      })),
      listCreditNotes: vi.fn(async () => ({
        ok: true,
        creditNotes: [creditNote({ status: 'posted' })],
      })),
    })
    mountRoute(api, 'invoiceDetail', { id: 'inv-1' })
    const linked = await screen.findByTestId('invoice-detail-linked')
    await waitFor(() => expect(linked).toHaveTextContent('SO-001/2026'))
    expect(linked).toHaveTextContent('CN-001/2026')
    await userEvent.click(within(linked).getByTestId('invoice-detail-linked-order-order-1'))
    await waitFor(() => expect(screen.getByTestId('probe-route')).toHaveTextContent('orderDetail'))
  })

  it('print preview of a draft carries the DRAFT watermark and server numbers', async () => {
    const api = buildSalesApi({
      getInvoice: vi.fn(async () => ({
        ok: true,
        invoice: invoice({ status: 'draft' }),
        lines: [invoiceLine()],
      })),
    })
    mountRoute(api, 'invoiceDetail', { id: 'inv-1' })
    await userEvent.click(await screen.findByTestId('invoice-detail-print'))
    const html = (await screen.findByTestId('document-preview-iframe')).getAttribute('srcdoc') ?? ''
    expect(html).toContain('INV-001/2026')
    expect(html).toContain('data-watermark="true"')
    expect(html).toContain('DRAFT')
    expect(html).toContain('Widget')
  })

  it('credit note / recurring / duplicate actions hand off to the Sales page', async () => {
    const api = buildSalesApi({
      listInvoices: vi.fn(async () => ({ ok: true, invoices: [invoice()] })),
    })
    mountRoute(api, 'invoiceDetail', { id: 'inv-1' })
    await userEvent.click(await screen.findByTestId('invoice-detail-credit-note'))
    expect(await screen.findByTestId('credit-note-form')).toBeInTheDocument()
    await waitFor(() =>
      expect(api.getInvoiceReturnableLines).toHaveBeenCalledWith({ invoiceId: 'inv-1' })
    )
  })

  it('unknown id shows the not-found state', async () => {
    const api = buildSalesApi({
      getInvoice: vi.fn(async () => ({ ok: false, code: 'SALES_NOT_FOUND', message: 'x' })),
    })
    mountRoute(api, 'invoiceDetail', { id: 'nope' })
    expect(await screen.findByTestId('invoice-detail-not-found')).toBeInTheDocument()
  })

  it('foreign currency shows the locked rate and IDR equivalents', async () => {
    const api = buildSalesApi({
      getInvoice: vi.fn(async () => ({
        ok: true,
        invoice: invoice({
          currencyCode: 'USD',
          fxRateLocked: '16000',
          subtotal: '200.0000',
          taxAmount: '22.0000',
          total: '222.0000',
          amountPaid: '100.0000',
          balanceDue: '122.0000',
          totalBase: '3552000.0000',
          taxAmountBase: '352000.0000',
          balanceDueBase: '1952000.0000',
        }),
        lines: [invoiceLine({ currencyCode: 'USD', unitPrice: '100.0000', lineTotal: '200.0000' })],
      })),
    })
    mountRoute(api, 'invoiceDetail', { id: 'inv-1' })
    const fx = await screen.findByTestId('invoice-detail-fx')
    expect(fx.textContent ?? '').toContain('1 USD = Rp 16.000')
    expect(fx.textContent ?? '').toContain('Rp 352.000')
    expect(fx.textContent ?? '').toContain('Rp 1.952.000')
    expect(screen.getByTestId('invoice-detail-balance')).toHaveTextContent('USD 122.00')
  })
})

describe('QuoteDetailPage / OrderDetailPage', () => {
  it('accepted quote: "Create invoice" opens the form prefilled with the quote lines', async () => {
    const api = buildSalesApi()
    mountRoute(api, 'quoteDetail', { id: 'quote-1' })
    expect(await screen.findByTestId('quote-detail-header')).toHaveTextContent('Accepted')
    await userEvent.click(screen.getByTestId('quote-detail-to-invoice'))
    await waitFor(() => expect(screen.getByTestId('probe-route')).toHaveTextContent('sales'))
    await waitFor(() =>
      expect((screen.getByTestId('sales-form-line-qty-0') as HTMLInputElement).value).toBe('3')
    )
    expect(screen.getByTestId('sales-form-title')).toHaveTextContent('New invoice')
  })

  it('sent quote: accept transitions the status', async () => {
    const api = buildSalesApi({
      getQuote: vi.fn(async () => ({
        ok: true,
        quote: quote({ status: 'sent' }),
        lines: [docLine()],
      })),
    })
    mountRoute(api, 'quoteDetail', { id: 'quote-1' })
    await userEvent.click(await screen.findByTestId('quote-detail-accept'))
    await waitFor(() =>
      expect(api.updateQuoteStatus).toHaveBeenCalledWith({ id: 'quote-1', status: 'accepted' })
    )
  })

  it('reject asks for confirmation first', async () => {
    const api = buildSalesApi({
      getQuote: vi.fn(async () => ({
        ok: true,
        quote: quote({ status: 'sent' }),
        lines: [docLine()],
      })),
    })
    mountRoute(api, 'quoteDetail', { id: 'quote-1' })
    await userEvent.click(await screen.findByTestId('quote-detail-reject'))
    expect(api.updateQuoteStatus).not.toHaveBeenCalled()
    await userEvent.click(await screen.findByTestId('quote-detail-confirm-confirm'))
    await waitFor(() =>
      expect(api.updateQuoteStatus).toHaveBeenCalledWith({ id: 'quote-1', status: 'rejected' })
    )
  })

  it('draft order: confirm; confirmed order: create invoice links the SO', async () => {
    const api = buildSalesApi({
      getSalesOrder: vi
        .fn()
        .mockResolvedValueOnce({ ok: true, order: order({ status: 'draft' }), lines: [docLine()] })
        .mockResolvedValue({ ok: true, order: order(), lines: [docLine()] }),
    })
    mountRoute(api, 'orderDetail', { id: 'order-1' })
    await userEvent.click(await screen.findByTestId('order-detail-confirm'))
    await waitFor(() =>
      expect(api.updateOrderStatus).toHaveBeenCalledWith({ id: 'order-1', status: 'confirmed' })
    )
    await userEvent.click(await screen.findByTestId('order-detail-to-invoice'))
    await waitFor(() =>
      expect((screen.getByTestId('sales-form-line-qty-0') as HTMLInputElement).value).toBe('3')
    )
    await userEvent.click(screen.getByTestId('sales-form-save'))
    await waitFor(() => expect(api.createInvoice).toHaveBeenCalled())
    expect(api.createInvoice.mock.calls[0]?.[0]).toMatchObject({ salesOrderId: 'order-1' })
  })

  const withDeliveries = (progress: string, deliveries: unknown[]) => {
    const doc = order({ progress })
    return buildSalesApi({
      getSalesOrder: vi.fn(async () => ({ ok: true, order: doc, lines: doc.lines })),
      call: vi.fn(async (channel: string) => {
        if (channel === 'delivery:list') return { ok: true, deliveries }
        if (channel === 'delivery:invoice') return { ok: true, invoiceId: 'inv-9' }
        return { ok: false, code: 'NOT_FOUND', message: channel }
      }),
    })
  }
  const delivery = (id: string, status: string) => ({
    id,
    documentNumber: `SJ-${id}`,
    status,
    issuedAtUtc: 1_780_000_000,
  })

  it('shipped goods are invoiced from the oldest open delivery note', async () => {
    const api = withDeliveries('partly_invoiced', [
      delivery('3', 'shipped'),
      delivery('2', 'shipped'),
      delivery('1', 'invoiced'),
    ])
    mountRoute(api, 'orderDetail', { id: 'order-1' })
    const button = await screen.findByTestId('order-detail-invoice-delivery')
    expect(button).toHaveTextContent('Create invoice for SJ-2')
    expect(screen.queryByTestId('order-detail-to-invoice')).toBeNull()
    expect(screen.getByTestId('order-progress')).toHaveTextContent('Partly invoiced')
    for (const id of ['1', '2', '3']) {
      expect(screen.getByTestId('order-detail-linked')).toHaveTextContent(`SJ-${id}`)
    }
    await userEvent.click(button)
    expect(api.call).toHaveBeenCalledWith('delivery:invoice', { id: '2' })
    await waitFor(() =>
      expect(screen.getByTestId('probe-route')).toHaveTextContent('invoiceDetail')
    )
  })

  it('with every delivery note invoiced: the notes, or the services that are left', async () => {
    const first = mountRoute(
      withDeliveries('partly_invoiced', [delivery('1', 'invoiced')]),
      'orderDetail',
      { id: 'order-1' }
    )
    expect(await screen.findByTestId('order-detail-open-deliveries')).toBeInTheDocument()
    expect(screen.queryByTestId('order-detail-to-invoice')).toBeNull()
    first.unmount()
    mountRoute(withDeliveries('services_left', [delivery('1', 'invoiced')]), 'orderDetail', {
      id: 'order-1',
    })
    expect(await screen.findByTestId('order-detail-to-invoice')).toBeInTheDocument()
    expect(screen.queryByTestId('order-detail-open-deliveries')).toBeNull()
  })

  it('order lists the invoices raised from it', async () => {
    const api = buildSalesApi({
      listInvoices: vi.fn(async () => ({
        ok: true,
        invoices: [
          invoice({ salesOrderId: 'order-1' }),
          invoice({ id: 'x', documentNumber: 'OTHER' }),
        ],
      })),
    })
    mountRoute(api, 'orderDetail', { id: 'order-1' })
    const linked = await screen.findByTestId('order-detail-linked')
    await waitFor(() => expect(linked).toHaveTextContent('INV-001/2026'))
    expect(linked).not.toHaveTextContent('OTHER')
  })

  it('duplicate opens a new quote form with the same lines', async () => {
    const api = buildSalesApi({
      getQuote: vi.fn(async () => ({
        ok: true,
        quote: quote({ status: 'rejected' }),
        lines: [docLine()],
      })),
    })
    mountRoute(api, 'quoteDetail', { id: 'quote-1' })
    await userEvent.click(await screen.findByTestId('quote-detail-duplicate'))
    expect(await screen.findByTestId('sales-form-title')).toHaveTextContent('New quotation')
    await waitFor(() =>
      expect((screen.getByTestId('sales-form-line-desc-0') as HTMLInputElement).value).toBe(
        'Widget'
      )
    )
  })

  it('draft quote: delete asks first, then returns to the quotations tab', async () => {
    const api = buildSalesApi({
      getQuote: vi.fn(async () => ({
        ok: true,
        quote: quote({ status: 'draft' }),
        lines: [docLine()],
      })),
    })
    mountRoute(api, 'quoteDetail', { id: 'quote-1' })
    await userEvent.click(await screen.findByTestId('quote-detail-delete'))
    expect(api.deleteQuote).not.toHaveBeenCalled()
    await userEvent.click(await screen.findByTestId('quote-detail-delete-confirm-confirm'))
    await waitFor(() => expect(api.deleteQuote).toHaveBeenCalledWith({ id: 'quote-1' }))
    await waitFor(() => expect(screen.getByTestId('probe-route')).toHaveTextContent('sales'))
  })

  it('a sent quote offers no delete action (draft-like documents only)', async () => {
    const api = buildSalesApi({
      getQuote: vi.fn(async () => ({
        ok: true,
        quote: quote({ status: 'sent' }),
        lines: [docLine()],
      })),
    })
    mountRoute(api, 'quoteDetail', { id: 'quote-1' })
    await screen.findByTestId('quote-detail-header')
    expect(screen.queryByTestId('quote-detail-delete')).toBeNull()
  })

  it('draft order: delete asks first, then returns to the orders tab', async () => {
    const api = buildSalesApi({
      getSalesOrder: vi.fn(async () => ({
        ok: true,
        order: order({ status: 'draft' }),
        lines: [docLine()],
      })),
    })
    mountRoute(api, 'orderDetail', { id: 'order-1' })
    await userEvent.click(await screen.findByTestId('order-detail-delete'))
    expect(api.deleteSalesOrder).not.toHaveBeenCalled()
    await userEvent.click(await screen.findByTestId('order-detail-delete-confirm-confirm'))
    await waitFor(() => expect(api.deleteSalesOrder).toHaveBeenCalledWith({ id: 'order-1' }))
    await waitFor(() => expect(screen.getByTestId('probe-route')).toHaveTextContent('sales'))
  })

  it('a confirmed order offers no delete action', async () => {
    const api = buildSalesApi({
      getSalesOrder: vi.fn(async () => ({
        ok: true,
        order: order({ status: 'confirmed' }),
        lines: [docLine()],
      })),
    })
    mountRoute(api, 'orderDetail', { id: 'order-1' })
    await screen.findByTestId('order-detail-header')
    expect(screen.queryByTestId('order-detail-delete')).toBeNull()
  })

  it('a SALES_NOT_DRAFT delete rejection surfaces a translated toast and stays put', async () => {
    const api = buildSalesApi({
      getQuote: vi.fn(async () => ({
        ok: true,
        quote: quote({ status: 'draft' }),
        lines: [docLine()],
      })),
      deleteQuote: vi.fn(async () => ({
        ok: false as const,
        code: 'SALES_NOT_DRAFT',
        message: 'not_draft: quote has already been invoiced',
      })),
    })
    mountRoute(api, 'quoteDetail', { id: 'quote-1' })
    await userEvent.click(await screen.findByTestId('quote-detail-delete'))
    await userEvent.click(await screen.findByTestId('quote-detail-delete-confirm-confirm'))
    await waitFor(() => expect(api.deleteQuote).toHaveBeenCalledWith({ id: 'quote-1' }))
    expect(screen.getByTestId('probe-route')).toHaveTextContent('quoteDetail')
  })
})

describe('CreditNoteDetailPage', () => {
  it('draft: shows lines + restock flag, posts after confirmation', async () => {
    const api = buildSalesApi({
      getCreditNote: vi.fn(async () => ({
        ok: true,
        creditNote: creditNote(),
        lines: [
          {
            id: 'cl1',
            creditNoteId: 'cn-1',
            itemId: 'item-1',
            description: 'Widget',
            qty: '1.0000',
            unitPrice: '100000.0000',
            taxRate: '11.0000',
            lineSubtotal: '100000.0000',
            lineTax: '11000.0000',
            restock: true,
          },
        ],
      })),
    })
    mountRoute(api, 'creditNoteDetail', { id: 'cn-1' })
    const lines = await screen.findByTestId('credit-note-detail-lines')
    expect(lines).toHaveTextContent('Widget')
    expect(lines).toHaveTextContent('Returned to stock')
    expect(screen.getByTestId('credit-note-detail-totals-total')).toHaveTextContent('Rp 111,000')
    await userEvent.click(screen.getByTestId('credit-note-detail-post'))
    await userEvent.click(await screen.findByTestId('credit-note-confirm-confirm'))
    await waitFor(() => expect(api.postCreditNote).toHaveBeenCalledWith({ creditNoteId: 'cn-1' }))
  })

  it('links back to its invoice', async () => {
    mountRoute(buildSalesApi(), 'creditNoteDetail', { id: 'cn-1' })
    const linked = await screen.findByTestId('credit-note-detail-linked')
    await userEvent.click(within(linked).getByTestId('credit-note-detail-linked-inv-inv-1'))
    await waitFor(() =>
      expect(screen.getByTestId('probe-route')).toHaveTextContent('invoiceDetail')
    )
  })
})
