/**
 * Purchasing detail pages — PoDetailPage, BillDetailPage, DebitNoteDetailPage.
 * Rendered via the real RouteView (RouteProvider) so actions that navigate
 * land on the target page.
 */
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dateInputToEpochSeconds, toDateInputValue } from '../src/renderer/lib/format'
import {
  buildPurchasingApi,
  makeBill,
  makeBillLine,
  makeDebitNote,
  makePo,
  mountRoute,
} from './purchasing-fixtures'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('PoDetailPage', () => {
  it('shows header, formatted lines and sends a draft PO', async () => {
    const api = buildPurchasingApi()
    mountRoute(api, 'poDetail', { id: 'po-1' })

    const header = await screen.findByTestId('po-detail-header')
    expect(header).toHaveTextContent('PO-001/2026')
    expect(header).toHaveTextContent('Draf')
    expect(header).toHaveTextContent('Toko Sumber Jaya')
    const line = screen.getByTestId('po-detail-lines-row-0')
    expect(line).toHaveTextContent('Widget')
    expect(line).toHaveTextContent('1.000')
    expect(line).toHaveTextContent('Rp 1.500')
    expect(line).not.toHaveTextContent('1000.0000')

    await userEvent.click(screen.getByTestId('purchasing-po-send'))
    await waitFor(() =>
      expect(api.updatePurchaseOrderStatus).toHaveBeenCalledWith({ id: 'po-1', status: 'sent' })
    )
  })

  it('confirmed PO → "Buat Tagihan" prefills the bill from the server lines', async () => {
    const confirmed = makePo({ status: 'confirmed' })
    const api = buildPurchasingApi({
      getPurchaseOrder: vi.fn(async () => ({
        ok: true,
        purchaseOrder: confirmed,
        lines: confirmed.lines,
      })),
    })
    mountRoute(api, 'poDetail', { id: 'po-1' })

    await userEvent.click(await screen.findByTestId('purchasing-po-create-bill'))
    await waitFor(() =>
      expect((screen.getByTestId('purchasing-bill-line-qty-0') as HTMLInputElement).value).toBe(
        '1000'
      )
    )
    // Lines came from purchasing:getPurchaseOrder (mount + the bill form's own fetch).
    expect(api.getPurchaseOrder).toHaveBeenCalledTimes(2)

    await userEvent.click(screen.getByTestId('purchasing-bill-create'))
    await waitFor(() => expect(api.createVendorBill).toHaveBeenCalled())
    expect(api.createVendorBill.mock.calls[0]?.[0]).toMatchObject({
      supplierId: 'sup-1',
      purchaseOrderId: 'po-1',
      lines: [{ itemId: 'item-1', qty: '1000', unitCost: '1500', taxRate: '11' }],
    })
    await waitFor(() =>
      expect(screen.getByTestId('route-probe')).toHaveTextContent('billDetail:bill-new')
    )
  })

  it('duplicate opens a prefilled new-PO form', async () => {
    const api = buildPurchasingApi()
    mountRoute(api, 'poDetail', { id: 'po-1' })
    await userEvent.click(await screen.findByTestId('po-detail-duplicate'))
    expect(await screen.findByTestId('purchasing-po-create')).toBeInTheDocument()
    await waitFor(() =>
      expect((screen.getByTestId('purchasing-po-line-qty-0') as HTMLInputElement).value).toBe(
        '1000'
      )
    )
    await userEvent.click(screen.getByTestId('purchasing-po-create'))
    await waitFor(() => expect(api.createPurchaseOrder).toHaveBeenCalled())
    await waitFor(() =>
      expect(screen.getByTestId('route-probe')).toHaveTextContent('poDetail:po-new')
    )
  })

  it('edit saves via updatePurchaseOrder', async () => {
    const api = buildPurchasingApi()
    mountRoute(api, 'poDetail', { id: 'po-1' })
    await userEvent.click(await screen.findByTestId('purchasing-po-details-edit'))
    const qty = await screen.findByTestId('purchasing-po-line-qty-0')
    await userEvent.clear(qty)
    await userEvent.type(qty, '12')
    await userEvent.click(screen.getByTestId('purchasing-po-edit-save'))
    await waitFor(() => expect(api.updatePurchaseOrder).toHaveBeenCalled())
    const payload = api.updatePurchaseOrder.mock.calls[0]?.[0] as Record<string, unknown>
    expect(payload).toMatchObject({
      id: 'po-1',
      supplierId: 'sup-1',
      currencyCode: 'IDR',
      lines: [
        { itemId: 'item-1', description: 'Widget', qty: '12', unitPrice: '1500', taxRate: '11' },
      ],
    })
    // The draft's stored document date round-trips back on edit.
    expect(typeof payload.issuedAtUtc).toBe('number')
    const expected = dateInputToEpochSeconds(toDateInputValue(1_780_000_000))
    expect(payload.issuedAtUtc).toBe(expected)
  })

  it('delete asks for confirmation and returns to the list', async () => {
    const api = buildPurchasingApi()
    mountRoute(api, 'poDetail', { id: 'po-1' })
    await userEvent.click(await screen.findByTestId('purchasing-po-details-delete'))
    await userEvent.click(await screen.findByTestId('purchasing-po-confirm-delete-confirm'))
    await waitFor(() => expect(api.deletePurchaseOrder).toHaveBeenCalledWith({ id: 'po-1' }))
    await waitFor(() => expect(screen.getByTestId('route-probe')).toHaveTextContent('purchasing:'))
  })
})

describe('BillDetailPage', () => {
  it('records a payment defaulting to the balance, today and the bank account', async () => {
    const api = buildPurchasingApi()
    mountRoute(api, 'billDetail', { id: 'bill-1' })

    const header = await screen.findByTestId('bill-detail-header')
    expect(header).toHaveTextContent('BILL-001/2026')
    expect(screen.getByTestId('bill-detail-balance')).toHaveTextContent('Rp 1.665.000')

    await userEvent.click(screen.getByTestId('purchasing-bill-record-payment'))
    const amount = (await screen.findByTestId('purchasing-bill-payment-amount')) as HTMLInputElement
    expect(amount.value.replaceAll('.', '')).toBe('1665000')
    expect(screen.getByTestId('purchasing-bill-payment-account')).toHaveTextContent(/Bank|1110/)

    await userEvent.click(screen.getByTestId('purchasing-bill-payment-submit'))
    await waitFor(() => expect(api.recordPaymentMade).toHaveBeenCalled())
    const payload = api.recordPaymentMade.mock.calls[0]?.[0] as Record<string, unknown>
    expect(payload).toMatchObject({
      supplierId: 'sup-1',
      billId: 'bill-1',
      amount: '1665000',
      currencyCode: 'IDR',
      cashAccountCode: '1110',
    })
    expect(typeof payload.paidAtUtc).toBe('number')
  })

  it('draft bill: post after confirmation; edit saves via updateVendorBill', async () => {
    const draft = makeBill({ status: 'draft', documentNumber: null })
    const api = buildPurchasingApi({
      getVendorBill: vi.fn(async () => ({ ok: true, vendorBill: draft, lines: [makeBillLine()] })),
    })
    mountRoute(api, 'billDetail', { id: 'bill-1' })

    await userEvent.click(await screen.findByTestId('purchasing-bill-post'))
    await userEvent.click(await screen.findByTestId('purchasing-bill-confirm-post-confirm'))
    await waitFor(() => expect(api.postVendorBill).toHaveBeenCalledWith({ billId: 'bill-1' }))

    await userEvent.click(await screen.findByTestId('bill-detail-edit'))
    const qty = await screen.findByTestId('purchasing-bill-line-qty-0')
    await userEvent.clear(qty)
    await userEvent.type(qty, '3')
    await userEvent.click(screen.getByTestId('purchasing-bill-edit-save'))
    await waitFor(() => expect(api.updateVendorBill).toHaveBeenCalled())
    expect(api.updateVendorBill.mock.calls[0]?.[0]).toMatchObject({
      billId: 'bill-1',
      supplierId: 'sup-1',
      purchaseOrderId: null,
      lines: [{ itemId: 'item-1', qty: '3', unitCost: '1500', taxRate: '11' }],
    })
  })

  it('creates a debit note from returnable lines and opens it', async () => {
    const api = buildPurchasingApi()
    mountRoute(api, 'billDetail', { id: 'bill-1' })

    await userEvent.click(await screen.findByTestId('bill-detail-debit-note'))
    await waitFor(() =>
      expect(api.getBillReturnableLines).toHaveBeenCalledWith({ billId: 'bill-1' })
    )
    const qty = await screen.findByTestId('purchasing-dn-qty-item-1')
    const submit = screen.getByTestId('purchasing-dn-submit')
    expect(submit).toBeDisabled()

    await userEvent.type(qty, '2000')
    expect(await screen.findByText('Maks. 1.000')).toBeInTheDocument()
    expect(submit).toBeDisabled()

    await userEvent.clear(qty)
    await userEvent.type(qty, '10')
    await userEvent.type(screen.getByTestId('purchasing-dn-reason'), 'Rusak')
    expect(screen.getByTestId('purchasing-dn-total')).toHaveTextContent('Rp 16.650')
    await userEvent.click(submit)

    await waitFor(() => expect(api.createDebitNote).toHaveBeenCalled())
    expect(api.createDebitNote.mock.calls[0]?.[0]).toMatchObject({
      billId: 'bill-1',
      reason: 'Rusak',
      lines: [{ itemId: 'item-1', qty: '10', unitCost: '1500.0000', taxRate: '11', restock: true }],
    })
    await waitFor(() =>
      expect(screen.getByTestId('route-probe')).toHaveTextContent('debitNoteDetail:dn-new')
    )
  })

  it('lists payments with the account and voids one after confirmation', async () => {
    const api = buildPurchasingApi({
      listBillPayments: vi.fn(async () => ({
        ok: true,
        payments: [
          {
            id: 'pay-1',
            supplierId: 'sup-1',
            currencyCode: 'IDR',
            amount: '500000.0000',
            voidedAtUtc: null,
            appliedToBillId: 'bill-1',
            paidAtUtc: 1_780_000_000,
            method: null,
            reference: 'TRF-1',
            cashAccountCode: '1100',
          },
        ],
      })),
    })
    mountRoute(api, 'billDetail', { id: 'bill-1' })
    const payment = await screen.findByTestId('purchasing-bill-payment-pay-1')
    expect(payment).toHaveTextContent('Rp 500.000')
    expect(payment).toHaveTextContent('Kas')
    await userEvent.click(screen.getByTestId('purchasing-bill-payment-void-pay-1'))
    await userEvent.click(await screen.findByTestId('purchasing-bill-confirm-void-payment-confirm'))
    await waitFor(() => expect(api.voidPaymentMade).toHaveBeenCalledWith({ paymentId: 'pay-1' }))
  })
})

describe('DebitNoteDetailPage', () => {
  it('shows the return and posts a draft', async () => {
    const api = buildPurchasingApi()
    mountRoute(api, 'debitNoteDetail', { id: 'dn-1' })
    const header = await screen.findByTestId('debit-note-header')
    expect(header).toHaveTextContent('DN-001/2026')
    expect(header).toHaveTextContent('Rusak')
    expect(screen.getByTestId('debit-note-lines-row-0')).toHaveTextContent('Rp 16.650')

    await userEvent.click(screen.getByTestId('debit-note-post'))
    await userEvent.click(await screen.findByTestId('debit-note-confirm-post-confirm'))
    await waitFor(() => expect(api.postDebitNote).toHaveBeenCalledWith({ debitNoteId: 'dn-1' }))
  })

  it('prints the debit note through the document preview', async () => {
    mountRoute(buildPurchasingApi(), 'debitNoteDetail', { id: 'dn-1' })
    await userEvent.click(await screen.findByTestId('debit-note-print'))
    expect(await screen.findByTestId('document-preview-iframe')).toBeInTheDocument()
  })

  it('links back to the source bill', async () => {
    const api = buildPurchasingApi({
      getDebitNote: vi.fn(async () => ({
        ok: true,
        debitNote: makeDebitNote({ status: 'posted' }),
        lines: [],
      })),
    })
    mountRoute(api, 'debitNoteDetail', { id: 'dn-1' })
    expect(screen.queryByTestId('debit-note-post')).toBeNull()
    await userEvent.click(await screen.findByTestId('debit-note-bill-link'))
    await waitFor(() =>
      expect(screen.getByTestId('route-probe')).toHaveTextContent('billDetail:bill-1')
    )
  })
})
