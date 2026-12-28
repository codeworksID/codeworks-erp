/**
 * Landed-cost screens — the purchasing tab, its create/edit dialog with
 * target picker, method radio, charges and allocation preview, plus the
 * ReceiptsTab and BillDetailPage "Add landed cost" shortcuts.
 * Only `window.api` is faked; routing and providers are the real ones.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ReactNode, StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { formatMoney } from '../src/renderer/lib/format'
import { toDateInput, toEpoch } from '../src/renderer/pages/commerce/kit'
import { LandedCostsTab } from '../src/renderer/pages/purchasing/LandedCostsTab'
import {
  ACCOUNTS,
  buildPurchasingApi,
  ITEMS,
  makeBill,
  makeBillLine,
  mountRoute,
} from './purchasing-fixtures'

afterEach(() => {
  vi.restoreAllMocks()
})

const ISSUED_AT = toEpoch('2026-01-15')
const money = (value: string) => formatMoney(value, 'IDR', 'en')

function makeLandedCost(over: Record<string, unknown> = {}) {
  return {
    id: 'lc-1',
    status: 'draft',
    issuedAtUtc: ISSUED_AT,
    method: 'qty',
    targetType: 'goods_receipt',
    targetId: 'gr-1',
    targetNumber: 'GR-001/2026',
    total: '80000.0000',
    note: null,
    postedAtUtc: null,
    voidedAtUtc: null,
    createdByUserId: 'user-1',
    createdAt: ISSUED_AT,
    updatedAt: ISSUED_AT,
    charges: [
      {
        id: 'chg-1',
        vendorBillLineId: 'bl-svc',
        description: 'Ongkir',
        amount: '80000.0000',
        accountCode: '5900',
      },
    ],
    lines: [
      {
        id: 'line-1',
        itemId: 'item-1',
        sku: 'SKU-PLN',
        itemName: 'Kertas',
        warehouseId: 'wh-1',
        qty: '10.0000',
        lineValue: '10000.0000',
        weight: '0.0000',
        allocated: '20000.0000',
        capitalized: null,
        expensed: null,
        avgBefore: null,
        avgAfter: null,
      },
      {
        id: 'line-2',
        itemId: 'item-2',
        sku: 'SKU-P2',
        itemName: 'Tinta',
        warehouseId: 'wh-1',
        qty: '30.0000',
        lineValue: '60000.0000',
        weight: '0.0000',
        allocated: '60000.0000',
        capitalized: null,
        expensed: null,
        avgBefore: null,
        avgAfter: null,
      },
    ],
    ...over,
  }
}

function makeReceipt(over: Record<string, unknown> = {}) {
  return {
    id: 'gr-1',
    documentNumber: 'GR-001/2026',
    supplierId: 'sup-1',
    supplierName: 'Toko Sumber Jaya',
    purchaseOrderId: 'po-1',
    purchaseOrderNumber: 'PO-001/2026',
    warehouseId: 'wh-1',
    warehouseName: 'Gudang Utama',
    status: 'received',
    issuedAtUtc: 1_780_000_000,
    supplierRef: null,
    note: null,
    billId: null,
    billNumber: null,
    totalQty: '10.0000',
    value: '100000.0000',
    lines: [],
    ...over,
  }
}

const SERVICE_ITEM = {
  ...ITEMS[0],
  id: 'svc-1',
  sku: 'FREIGHT',
  name: 'Ongkir',
  itemType: 'service',
}

const SERVICE_LINE = {
  id: 'bl-svc',
  vendorBillId: 'bill-direct',
  itemId: 'svc-1',
  qty: '1.0000',
  unitCost: '80000.0000',
  lineTotal: '80000.0000',
  taxRate: '0',
  currencyCode: 'IDR',
  fxRateLockedAt: null,
}

const DIRECT_BILL = makeBill({
  id: 'bill-direct',
  documentNumber: 'BILL-010/2026',
  status: 'posted',
  purchaseOrderId: null,
})

async function openLandedTab(api: Record<string, unknown>) {
  mountRoute(api, 'purchasing', { tab: 'landed' }, 'en')
  return await screen.findByTestId('landed-costs-tab')
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function renderStrict(ui: ReactNode) {
  return render(
    <StrictMode>
      <LocaleProvider initialLocale="en">
        <ToastRoot>{ui}</ToastRoot>
      </LocaleProvider>
    </StrictMode>
  )
}

describe('LandedCostsTab — list and actions', () => {
  it('shows a mocked draft with its allocated amounts and the Post button', async () => {
    const draft = makeLandedCost()
    const call = vi.fn(async (channel: string) => {
      if (channel === 'landedCosts:list') return { ok: true, landedCosts: [draft] }
      if (channel === 'lots:forDocument') return { ok: true, lots: [] }
      return { ok: true }
    })
    const api = buildPurchasingApi({ call })
    await openLandedTab(api)

    const row = await screen.findByTestId('landed-row-lc-1')
    expect(row).toHaveTextContent('GR-001/2026')
    expect(screen.getByTestId('landed-allocation-lc-1-line-1')).toHaveTextContent(
      money('20000.0000')
    )
    expect(screen.getByTestId('landed-allocation-lc-1-line-2')).toHaveTextContent(
      money('60000.0000')
    )
    expect(screen.getByTestId('landed-post-lc-1')).toHaveTextContent('Post')
    expect(call).toHaveBeenCalledWith('landedCosts:list', {})
  })

  it('loads the draft list inside React.StrictMode and clears the loading state', async () => {
    const draft = makeLandedCost()
    const call = vi.fn(async (channel: string) => {
      if (channel === 'landedCosts:list') return { ok: true, landedCosts: [draft] }
      if (channel === 'lots:forDocument') return { ok: true, lots: [] }
      return { ok: true }
    })
    const api = buildPurchasingApi({ call })
    ;(window as unknown as { api: unknown }).api = api
    renderStrict(<LandedCostsTab />)

    const row = await screen.findByTestId('landed-row-lc-1')
    expect(row).toHaveTextContent('GR-001/2026')
    expect(screen.getByTestId('landed-allocation-lc-1-line-1')).toHaveTextContent(
      money('20000.0000')
    )
    expect(screen.getByTestId('landed-allocation-lc-1-line-2')).toHaveTextContent(
      money('60000.0000')
    )
    expect(screen.queryByTestId('landed-loading')).toBeNull()
  })

  it('reloads with the current status filter when the filter changes during a post', async () => {
    const draft = makeLandedCost({ id: 'lc-draft', status: 'draft' })
    const posted = makeLandedCost({ id: 'lc-posted', status: 'posted' })
    const stale = makeLandedCost({ id: 'lc-stale', status: 'posted' })
    const initial = deferred<unknown>()
    const post = deferred<unknown>()
    const lists: {
      payload: Record<string, unknown>
      result: ReturnType<typeof deferred<unknown>>
    }[] = []
    let listCount = 0
    const call = vi.fn(async (channel: string, payload?: Record<string, unknown>) => {
      if (channel === 'landedCosts:list') {
        listCount += 1
        if (listCount === 1) return await initial.promise
        const result = deferred<unknown>()
        lists.push({ payload: payload ?? {}, result })
        return await result.promise
      }
      if (channel === 'landedCosts:post') return await post.promise
      return { ok: true }
    })
    const api = buildPurchasingApi({ call })
    await openLandedTab(api)

    await act(async () => {
      initial.resolve({ ok: true, landedCosts: [draft, posted] })
    })
    await screen.findByTestId('landed-row-lc-draft')
    await screen.findByTestId('landed-row-lc-posted')

    await userEvent.click(screen.getByTestId('landed-post-lc-draft'))
    await waitFor(() => expect(call).toHaveBeenCalledWith('landedCosts:post', { id: 'lc-draft' }))

    await userEvent.selectOptions(screen.getByTestId('landed-status-filter'), 'posted')
    await waitFor(() => expect(lists).toHaveLength(1))
    expect(lists[0]?.payload).toEqual({ status: 'posted' })

    await act(async () => {
      post.resolve({ ok: true, landedCost: posted })
    })
    await waitFor(() => expect(lists).toHaveLength(2))
    expect(lists[1]?.payload).toEqual({ status: 'posted' })

    await act(async () => {
      lists[1]?.result.resolve({ ok: true, landedCosts: [posted] })
    })
    expect(await screen.findByTestId('landed-row-lc-posted')).toBeInTheDocument()
    expect(screen.queryByTestId('landed-row-lc-draft')).toBeNull()

    await act(async () => {
      lists[0]?.result.resolve({ ok: true, landedCosts: [stale] })
    })
    expect(screen.queryByTestId('landed-row-lc-stale')).toBeNull()
    expect(screen.getByTestId('landed-row-lc-posted')).toBeInTheDocument()
    expect(screen.getByTestId('landed-status-filter')).toHaveValue('posted')
  })

  it('explains LANDED_COST_STOCK_MOVED and names the item', async () => {
    const draft = makeLandedCost()
    const call = vi.fn(async (channel: string) => {
      if (channel === 'landedCosts:list') return { ok: true, landedCosts: [draft] }
      if (channel === 'landedCosts:post') {
        return {
          ok: false,
          code: 'LANDED_COST_STOCK_MOVED',
          message: 'landed_cost_stock_moved: SKU-PLN',
        }
      }
      return { ok: true }
    })
    const api = buildPurchasingApi({ call })
    await openLandedTab(api)

    await userEvent.click(await screen.findByTestId('landed-post-lc-1'))
    expect(await screen.findByText(/Stock of this item has moved.*\(SKU-PLN\)/)).toBeInTheDocument()
    expect(call).toHaveBeenCalledWith('landedCosts:post', { id: 'lc-1' })
  })

  it('queries landedCosts:list with the chosen status filter', async () => {
    const draft = makeLandedCost()
    const posted = makeLandedCost({
      id: 'lc-2',
      status: 'posted',
      targetNumber: 'GR-002/2026',
    })
    const voided = makeLandedCost({
      id: 'lc-3',
      status: 'void',
      targetNumber: 'GR-003/2026',
    })
    const call = vi.fn(async (channel: string, payload?: { status?: string }) => {
      if (channel === 'landedCosts:list') {
        const status = payload?.status
        if (status === 'posted') return { ok: true, landedCosts: [posted] }
        if (status === 'void') return { ok: true, landedCosts: [voided] }
        if (status === 'draft') return { ok: true, landedCosts: [draft] }
        return { ok: true, landedCosts: [draft, posted, voided] }
      }
      return { ok: true }
    })
    const api = buildPurchasingApi({ call })
    await openLandedTab(api)

    await screen.findByTestId('landed-row-lc-1')
    expect(call).toHaveBeenCalledWith('landedCosts:list', {})

    const select = screen.getByTestId('landed-status-filter')
    await userEvent.selectOptions(select, 'posted')
    await waitFor(() => expect(call).toHaveBeenCalledWith('landedCosts:list', { status: 'posted' }))
    expect(await screen.findByTestId('landed-row-lc-2')).toBeInTheDocument()
    expect(screen.queryByTestId('landed-row-lc-1')).toBeNull()

    await userEvent.selectOptions(select, 'void')
    await waitFor(() => expect(call).toHaveBeenCalledWith('landedCosts:list', { status: 'void' }))
    expect(await screen.findByTestId('landed-row-lc-3')).toBeInTheDocument()

    await userEvent.selectOptions(select, 'all')
    await waitFor(() => expect(call).toHaveBeenCalledWith('landedCosts:list', {}))
    expect(await screen.findByTestId('landed-row-lc-1')).toBeInTheDocument()
  })

  it('asks, then voids a posted landed cost and deletes a draft', async () => {
    const ask = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true)
    const posted = makeLandedCost({
      id: 'lc-posted',
      status: 'posted',
      issuedAtUtc: ISSUED_AT + 10,
    })
    const draft = makeLandedCost({ id: 'lc-draft', status: 'draft' })
    let listed = [posted, draft]
    const call = vi.fn(async (channel: string, payload?: { id?: string }) => {
      if (channel === 'landedCosts:list') return { ok: true, landedCosts: listed }
      if (channel === 'landedCosts:void') {
        listed = listed.map((lc) =>
          lc.id === payload?.id ? { ...lc, status: 'void' as const } : lc
        )
        return { ok: true, landedCost: { ...posted, status: 'void' } }
      }
      if (channel === 'landedCosts:delete') {
        listed = listed.filter((lc) => lc.id !== payload?.id)
        return { ok: true }
      }
      return { ok: true }
    })
    const api = buildPurchasingApi({ call })
    await openLandedTab(api)

    await screen.findByTestId('landed-row-lc-posted')
    expect(screen.queryByTestId('landed-post-lc-posted')).toBeNull()
    expect(screen.getByTestId('landed-void-lc-posted')).toHaveTextContent('Void')

    await userEvent.click(screen.getByTestId('landed-void-lc-posted'))
    expect(call).not.toHaveBeenCalledWith('landedCosts:void', { id: 'lc-posted' })
    await userEvent.click(screen.getByTestId('landed-void-lc-posted'))
    await waitFor(() => expect(call).toHaveBeenCalledWith('landedCosts:void', { id: 'lc-posted' }))
    await waitFor(() => expect(screen.queryByTestId('landed-void-lc-posted')).toBeNull())

    await userEvent.click(screen.getByTestId('landed-delete-lc-draft'))
    await waitFor(() => expect(call).toHaveBeenCalledWith('landedCosts:delete', { id: 'lc-draft' }))
    await waitFor(() => expect(screen.queryByTestId('landed-row-lc-draft')).toBeNull())
    ask.mockRestore()
  })
})

describe('LandedCostsTab — create/edit dialog', () => {
  function createDialogApi() {
    const receipts = [
      makeReceipt({ id: 'gr-1', documentNumber: 'GR-001/2026', status: 'received' }),
      makeReceipt({
        id: 'gr-draft',
        documentNumber: 'GR-009/2026',
        status: 'draft',
      }),
      makeReceipt({
        id: 'gr-billed',
        documentNumber: 'GR-008/2026',
        status: 'billed',
      }),
      makeReceipt({
        id: 'gr-linked',
        documentNumber: 'GR-007/2026',
        status: 'billed',
        billId: 'bill-linked',
        billNumber: 'BILL-013/2026',
      }),
    ]
    const bills = [
      DIRECT_BILL,
      makeBill({ id: 'bill-draft', documentNumber: 'BILL-011/2026', status: 'draft' }),
      makeBill({ id: 'bill-paid', documentNumber: 'BILL-012/2026', status: 'paid' }),
      makeBill({
        id: 'bill-linked',
        documentNumber: 'BILL-013/2026',
        status: 'posted',
        purchaseOrderId: null,
      }),
    ]
    const created = makeLandedCost({
      id: 'lc-new',
      total: '250000.0000',
      targetNumber: 'GR-001/2026',
      lines: [
        {
          ...makeLandedCost().lines[0],
          id: 'new-line-1',
          allocated: '100000.0000',
        },
        {
          ...makeLandedCost().lines[1],
          id: 'new-line-2',
          allocated: '150000.0000',
        },
      ],
    })
    const call = vi.fn(async (channel: string, payload?: Record<string, unknown>) => {
      if (channel === 'landedCosts:list') return { ok: true, landedCosts: [] }
      if (channel === 'receipts:list') return { ok: true, receipts }
      if (channel === 'landedCosts:create') return { ok: true, landedCost: created }
      if (channel === 'landedCosts:update') {
        return {
          ok: true,
          landedCost: makeLandedCost({
            id: String(payload?.id ?? 'lc-1'),
            method: (payload?.method as string) ?? 'weight',
            lines: [
              { ...makeLandedCost().lines[0], id: 'upd-line-1', allocated: '83333.3333' },
              {
                ...makeLandedCost().lines[1],
                id: 'upd-line-2',
                allocated: '166666.6667',
              },
            ],
          }),
        }
      }
      return { ok: true }
    })
    const api = buildPurchasingApi({
      call,
      listVendorBills: vi.fn(async () => ({ ok: true, vendorBills: bills })),
      getVendorBill: vi.fn(async ({ id }: { id: string }) => {
        if (id === 'bill-direct') {
          return { ok: true, vendorBill: DIRECT_BILL, lines: [SERVICE_LINE, makeBillLine()] }
        }
        const bill = bills.find((b) => b.id === id) ?? DIRECT_BILL
        return { ok: true, vendorBill: bill, lines: [] }
      }),
      listInventoryItems: vi.fn(async () => ({
        ok: true,
        items: [{ ...ITEMS[0], itemType: 'stock' }, SERVICE_ITEM, ITEMS[1]],
      })),
      listAccounts: vi.fn(async () => ({ ok: true, accounts: ACCOUNTS })),
    })
    return { api, call }
  }

  it('loads the dialog target and account pickers inside React.StrictMode', async () => {
    const { api } = createDialogApi()
    ;(window as unknown as { api: unknown }).api = api
    renderStrict(<LandedCostsTab />)

    await userEvent.click(await screen.findByTestId('landed-new'))
    expect(await screen.findByTestId('landed-dialog')).toBeInTheDocument()

    await userEvent.click(await screen.findByTestId('landed-target-picker'))
    expect(
      await screen.findByTestId('landed-target-picker-option-goods_receipt:gr-1')
    ).toBeInTheDocument()
    expect(
      screen.getByTestId('landed-target-picker-option-vendor_bill:bill-direct')
    ).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('landed-target-picker-option-goods_receipt:gr-1'))

    await userEvent.click(screen.getByTestId('landed-add-manual-charge'))
    await userEvent.click(await screen.findByTestId('landed-manual-account-0'))
    expect(await screen.findByTestId('landed-manual-account-0-option-5900')).toBeInTheDocument()
    expect(screen.queryByTestId('landed-manual-account-0-option-9900')).toBeNull()
  })

  it('picks a target, method, service line and manual charge, then previews the allocation', async () => {
    const { api, call } = createDialogApi()
    await openLandedTab(api)

    await userEvent.click(await screen.findByTestId('landed-new'))
    expect(await screen.findByTestId('landed-dialog')).toBeInTheDocument()

    await userEvent.click(await screen.findByTestId('landed-target-picker'))
    expect(
      await screen.findByTestId('landed-target-picker-option-goods_receipt:gr-1')
    ).toBeInTheDocument()
    expect(screen.queryByTestId('landed-target-picker-option-goods_receipt:gr-draft')).toBeNull()
    expect(screen.queryByTestId('landed-target-picker-option-goods_receipt:gr-billed')).toBeNull()
    expect(
      screen.getByTestId('landed-target-picker-option-vendor_bill:bill-direct')
    ).toBeInTheDocument()
    expect(screen.queryByTestId('landed-target-picker-option-vendor_bill:bill-draft')).toBeNull()
    expect(screen.queryByTestId('landed-target-picker-option-vendor_bill:bill-linked')).toBeNull()
    await userEvent.click(screen.getByTestId('landed-target-picker-option-goods_receipt:gr-1'))

    await userEvent.click(screen.getByTestId('landed-method-value'))
    expect(screen.getByTestId('landed-method-value')).toBeChecked()
    expect(screen.getByTestId('landed-method-qty')).not.toBeChecked()

    fireEvent.change(screen.getByTestId('landed-issued-date'), {
      target: { value: '2026-01-15' },
    })
    await userEvent.type(screen.getByTestId('landed-note'), 'Kapal')

    await userEvent.click(screen.getByTestId('landed-charge-line-picker'))
    await userEvent.click(await screen.findByTestId('landed-charge-line-picker-option-bl-svc'))
    expect(await screen.findByTestId('landed-charge-row-0')).toHaveTextContent('Ongkir')

    await userEvent.click(screen.getByTestId('landed-add-manual-charge'))
    expect(await screen.findByTestId('landed-charge-row-1')).toBeInTheDocument()
    await userEvent.type(screen.getByTestId('landed-manual-description-1'), 'Bea masuk')
    fireEvent.change(screen.getByTestId('landed-manual-amount-1'), {
      target: { value: '170000' },
    })
    await userEvent.click(screen.getByTestId('landed-manual-account-1'))
    expect(await screen.findByTestId('landed-manual-account-1-option-5900')).toBeInTheDocument()
    expect(screen.queryByTestId('landed-manual-account-1-option-9900')).toBeNull()
    await userEvent.click(screen.getByTestId('landed-manual-account-1-option-5900'))

    await userEvent.click(screen.getByTestId('landed-dialog-save'))
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('landedCosts:create', {
        issuedAtUtc: ISSUED_AT,
        method: 'value',
        targetType: 'goods_receipt',
        targetId: 'gr-1',
        charges: [
          { vendorBillLineId: 'bl-svc' },
          { description: 'Bea masuk', amount: '170000', accountCode: '5900' },
        ],
        note: 'Kapal',
      })
    )

    expect(await screen.findByTestId('landed-allocation-preview')).toBeInTheDocument()
    expect(screen.getByTestId('landed-preview-allocated-new-line-1')).toHaveTextContent(
      money('100000.0000')
    )
    expect(screen.getByTestId('landed-preview-allocated-new-line-2')).toHaveTextContent(
      money('150000.0000')
    )
  })

  it('blocks malformed input at dialog validation before calling create', async () => {
    const { api, call } = createDialogApi()
    await openLandedTab(api)

    await userEvent.click(await screen.findByTestId('landed-new'))
    await screen.findByTestId('landed-dialog')
    await userEvent.click(screen.getByTestId('landed-dialog-save'))
    expect(await screen.findByTestId('landed-dialog-error')).toHaveTextContent(
      'Pick a goods receipt or a vendor bill.'
    )
    expect(call).not.toHaveBeenCalledWith('landedCosts:create', expect.anything())

    await userEvent.click(screen.getByTestId('landed-target-picker'))
    await userEvent.click(
      await screen.findByTestId('landed-target-picker-option-goods_receipt:gr-1')
    )
    await userEvent.click(screen.getByTestId('landed-add-manual-charge'))
    await userEvent.type(screen.getByTestId('landed-manual-description-0'), 'Bea masuk')
    await userEvent.click(screen.getByTestId('landed-dialog-save'))
    expect(await screen.findByTestId('landed-dialog-error')).toHaveTextContent(
      'Every manual charge needs a positive amount.'
    )
    expect(call).not.toHaveBeenCalledWith('landedCosts:create', expect.anything())
  })

  it('edits a draft prefilled, updates it and refreshes the allocation preview', async () => {
    const initial = makeLandedCost({
      targetNumber: 'GR-001/2026',
      charges: [
        {
          id: 'chg-1',
          vendorBillLineId: 'bl-svc',
          description: 'Ongkir',
          amount: '80000.0000',
          accountCode: '5900',
        },
        {
          id: 'chg-2',
          vendorBillLineId: null,
          description: 'Bea masuk',
          amount: '170000.0000',
          accountCode: '5900',
        },
      ],
    })
    const call = vi.fn(async (channel: string) => {
      if (channel === 'landedCosts:list') return { ok: true, landedCosts: [initial] }
      if (channel === 'receipts:list') {
        return { ok: true, receipts: [makeReceipt()] }
      }
      if (channel === 'landedCosts:update') {
        return {
          ok: true,
          landedCost: makeLandedCost({
            method: 'weight',
            lines: [
              { ...makeLandedCost().lines[0], id: 'upd-line-1', allocated: '83333.3333' },
              { ...makeLandedCost().lines[1], id: 'upd-line-2', allocated: '166666.6667' },
            ],
          }),
        }
      }
      return { ok: true }
    })
    const api = buildPurchasingApi({
      call,
      listVendorBills: vi.fn(async () => ({ ok: true, vendorBills: [DIRECT_BILL] })),
      getVendorBill: vi.fn(async () => ({
        ok: true,
        vendorBill: DIRECT_BILL,
        lines: [SERVICE_LINE],
      })),
      listInventoryItems: vi.fn(async () => ({
        ok: true,
        items: [{ ...ITEMS[0], itemType: 'stock' }, SERVICE_ITEM],
      })),
      listAccounts: vi.fn(async () => ({ ok: true, accounts: ACCOUNTS })),
    })
    await openLandedTab(api)

    await userEvent.click(await screen.findByTestId('landed-edit-lc-1'))
    await screen.findByTestId('landed-dialog')
    expect(screen.getByTestId('landed-target-picker')).toHaveTextContent('GR-001/2026')
    expect(screen.getByTestId('landed-method-qty')).toBeChecked()
    expect(screen.getByTestId('landed-charge-row-0')).toHaveTextContent('Ongkir')
    expect(screen.getByTestId('landed-manual-description-1')).toHaveValue('Bea masuk')
    expect(screen.getByTestId('landed-preview-allocated-line-1')).toHaveTextContent(
      money('20000.0000')
    )

    await userEvent.click(screen.getByTestId('landed-method-weight'))
    await userEvent.click(screen.getByTestId('landed-dialog-save'))
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('landedCosts:update', {
        id: 'lc-1',
        issuedAtUtc: toEpoch(toDateInput(ISSUED_AT)),
        method: 'weight',
        targetType: 'goods_receipt',
        targetId: 'gr-1',
        charges: [
          { vendorBillLineId: 'bl-svc' },
          { description: 'Bea masuk', amount: '170000.0000', accountCode: '5900' },
        ],
        note: null,
      })
    )
    expect(await screen.findByTestId('landed-preview-allocated-upd-line-1')).toHaveTextContent(
      money('83333.3333')
    )
    expect(screen.getByTestId('landed-preview-allocated-upd-line-2')).toHaveTextContent(
      money('166666.6667')
    )
  })
})

describe('Landed-cost shortcuts', () => {
  it('ReceiptsTab shows Add landed cost only on received rows and prefills the dialog', async () => {
    const receipts = [
      makeReceipt({ id: 'gr-1', documentNumber: 'GR-001/2026', status: 'received' }),
      makeReceipt({
        id: 'gr-2',
        documentNumber: 'GR-002/2026',
        status: 'draft',
      }),
      makeReceipt({
        id: 'gr-3',
        documentNumber: 'GR-003/2026',
        status: 'billed',
        billId: 'bill-3',
        billNumber: 'BILL-003/2026',
      }),
    ]
    const call = vi.fn(async (channel: string) => {
      if (channel === 'receipts:list') return { ok: true, receipts }
      if (channel === 'landedCosts:list') return { ok: true, landedCosts: [] }
      if (channel === 'lots:forDocument') return { ok: true, lots: [] }
      return { ok: true }
    })
    const api = buildPurchasingApi({
      call,
      listWarehouses: vi.fn(async () => ({ ok: true, warehouses: [] })),
    })
    mountRoute(api, 'purchasing', { tab: 'receipts' }, 'en')

    const receivedRow = await screen.findByTestId('receipt-row-GR-001/2026')
    await screen.findByTestId('receipt-row-GR-002/2026')
    await screen.findByTestId('receipt-row-GR-003/2026')

    await userEvent.click(receivedRow)
    const add = await screen.findByTestId('receipt-add-landed-cost')
    expect(add).toHaveTextContent('Add landed cost')

    await userEvent.click(screen.getByTestId('receipt-row-GR-002/2026'))
    expect(screen.queryByTestId('receipt-add-landed-cost')).toBeNull()

    await userEvent.click(screen.getByTestId('receipt-row-GR-003/2026'))
    expect(screen.queryByTestId('receipt-add-landed-cost')).toBeNull()

    await userEvent.click(receivedRow)
    await userEvent.click(await screen.findByTestId('receipt-add-landed-cost'))

    expect(await screen.findByTestId('landed-dialog')).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByTestId('landed-target-picker')).toHaveTextContent('GR-001/2026')
    )
    expect(screen.getByTestId('purchasing-tab-landed-costs')).toHaveAttribute(
      'data-state',
      'active'
    )
    await userEvent.click(screen.getByTestId('landed-dialog-save'))
    expect(await screen.findByTestId('landed-dialog-error')).toHaveTextContent(
      'Add at least one charge.'
    )
    expect(call).not.toHaveBeenCalledWith('landedCosts:create', expect.anything())
  })

  it('BillDetailPage shows Add landed cost on a posted direct bill and opens the prefill', async () => {
    const bill = makeBill({
      id: 'bill-1',
      documentNumber: 'BILL-001/2026',
      status: 'posted',
      purchaseOrderId: null,
    })
    const call = vi.fn(async (channel: string) => {
      if (channel === 'receipts:list') return { ok: true, receipts: [] }
      if (channel === 'landedCosts:list') return { ok: true, landedCosts: [] }
      if (channel === 'lots:forDocument') return { ok: true, lots: [] }
      return { ok: true }
    })
    const api = buildPurchasingApi({
      call,
      getVendorBill: vi.fn(async () => ({
        ok: true,
        vendorBill: bill,
        lines: [makeBillLine()],
      })),
      listVendorBills: vi.fn(async () => ({ ok: true, vendorBills: [bill] })),
    })
    mountRoute(api, 'billDetail', { id: 'bill-1' }, 'en')

    await screen.findByTestId('bill-detail-header')
    const add = await screen.findByTestId('bill-detail-add-landed-cost')
    expect(add).toHaveTextContent('Add landed cost')

    await userEvent.click(add)
    await waitFor(() => expect(screen.getByTestId('route-probe')).toHaveTextContent('purchasing:'))
    expect(await screen.findByTestId('landed-dialog')).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByTestId('landed-target-picker')).toHaveTextContent('BILL-001/2026')
    )
    expect(screen.getByTestId('purchasing-tab-landed-costs')).toHaveAttribute(
      'data-state',
      'active'
    )
    await userEvent.click(screen.getByTestId('landed-dialog-save'))
    expect(await screen.findByTestId('landed-dialog-error')).toHaveTextContent(
      'Add at least one charge.'
    )
    expect(call).not.toHaveBeenCalledWith('landedCosts:create', expect.anything())
  })

  it('BillDetailPage hides Add landed cost on draft bills', async () => {
    const bill = makeBill({
      id: 'bill-1',
      documentNumber: 'BILL-001/2026',
      status: 'draft',
      purchaseOrderId: null,
    })
    const call = vi.fn(async (channel: string) => {
      if (channel === 'receipts:list') return { ok: true, receipts: [] }
      if (channel === 'lots:forDocument') return { ok: true, lots: [] }
      return { ok: true }
    })
    const api = buildPurchasingApi({
      call,
      getVendorBill: vi.fn(async () => ({
        ok: true,
        vendorBill: bill,
        lines: [makeBillLine()],
      })),
    })
    mountRoute(api, 'billDetail', { id: 'bill-1' }, 'en')

    await screen.findByTestId('bill-detail-header')
    expect(screen.queryByTestId('bill-detail-add-landed-cost')).toBeNull()
    expect(call).not.toHaveBeenCalledWith('receipts:list', {})
  })

  it('BillDetailPage hides Add landed cost on a posted bill that has a receipt', async () => {
    const bill = makeBill({
      id: 'bill-1',
      documentNumber: 'BILL-001/2026',
      status: 'posted',
      purchaseOrderId: null,
    })
    let resolveReceipts: ((value: unknown) => void) | undefined
    const receiptsPromise = new Promise((resolve) => {
      resolveReceipts = resolve
    })
    const call = vi.fn((channel: string) => {
      if (channel === 'receipts:list') return receiptsPromise
      if (channel === 'lots:forDocument') return Promise.resolve({ ok: true, lots: [] })
      return Promise.resolve({ ok: true })
    })
    const api = buildPurchasingApi({
      call,
      getVendorBill: vi.fn(async () => ({
        ok: true,
        vendorBill: bill,
        lines: [makeBillLine()],
      })),
    })
    mountRoute(api, 'billDetail', { id: 'bill-1' }, 'en')

    await screen.findByTestId('bill-detail-header')
    await waitFor(() => expect(call).toHaveBeenCalledWith('receipts:list', {}))
    expect(screen.queryByTestId('bill-detail-add-landed-cost')).toBeNull()
    await act(async () => {
      resolveReceipts?.({
        ok: true,
        receipts: [
          makeReceipt({
            id: 'gr-linked',
            status: 'billed',
            billId: 'bill-1',
            billNumber: 'BILL-001/2026',
          }),
        ],
      })
    })
    expect(screen.queryByTestId('bill-detail-add-landed-cost')).toBeNull()
  })
})
