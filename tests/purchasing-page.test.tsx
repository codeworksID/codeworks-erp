/**
 * PurchasingPage tests — lists, filters, full-page PO / bill forms and the
 * AP aging tab. Rendered through the real RouteView so row clicks and saves
 * land on the actual detail routes.
 *
 * `window.api` is MUTATED onto `window` (never reassigned module-wide).
 */
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildPurchasingApi,
  makeBill,
  makeDebitNote,
  makePo,
  mountRoute,
} from './purchasing-fixtures'

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

async function pickCombobox(testId: string, value: string) {
  await userEvent.click(await screen.findByTestId(testId))
  await userEvent.click(await screen.findByTestId(`${testId}-option-${value}`))
}

describe('PurchasingPage — lists', () => {
  it('shows formatted PO rows with translated status and no raw decimals', async () => {
    const api = buildPurchasingApi({
      listPurchaseOrders: vi.fn(async () => ({
        ok: true,
        purchaseOrders: [
          makePo(),
          makePo({ id: 'po-2', documentNumber: 'PO-002/2026', status: 'confirmed' }),
        ],
      })),
    })
    mountRoute(api, 'purchasing')

    const row = await screen.findByTestId('data-table-row-0')
    expect(row).toHaveTextContent('PO-001/2026')
    expect(row).toHaveTextContent('Toko Sumber Jaya')
    expect(row).toHaveTextContent('Rp 1.665.000')
    expect(row).toHaveTextContent('Draf')
    expect(row).not.toHaveTextContent('1665000.0000')
    // PO list shows the document date (issuedAtUtc) — never raw epoch.
    expect(row.textContent).toMatch(/\d{1,2} [A-Za-z]{3} 2026/)
    expect(row).not.toHaveTextContent('1780000000')
    // No PDF column on the list (PDF lives on the detail page).
    expect(screen.queryByText('PDF', { selector: 'button span' })).toBeNull()
  })

  it('falls back to createdAt when issuedAtUtc is null on the list', async () => {
    const api = buildPurchasingApi({
      listPurchaseOrders: vi.fn(async () => ({
        ok: true,
        purchaseOrders: [
          makePo({
            id: 'po-fb',
            documentNumber: 'PO-009/2026',
            issuedAtUtc: null,
            createdAt: 1_780_000_000,
          }),
        ],
      })),
    })
    mountRoute(api, 'purchasing')
    const row = await screen.findByTestId('data-table-row-0')
    expect(row.textContent).toMatch(/\d{1,2} [A-Za-z]{3} 2026/)
  })

  it('status chips show counts and filter the rows', async () => {
    const api = buildPurchasingApi({
      listPurchaseOrders: vi.fn(async () => ({
        ok: true,
        purchaseOrders: [
          makePo(),
          makePo({ id: 'po-2', documentNumber: 'PO-002/2026', status: 'confirmed' }),
        ],
      })),
    })
    mountRoute(api, 'purchasing')
    await screen.findByTestId('data-table-row-1')

    const chip = screen.getByTestId('purchasing-po-filters-status-confirmed')
    expect(chip).toHaveTextContent('1')
    await userEvent.click(chip)
    await waitFor(() => expect(screen.queryByTestId('data-table-row-1')).toBeNull())
    expect(screen.getByTestId('data-table-row-0')).toHaveTextContent('PO-002/2026')
  })

  it('row click opens the PO detail route', async () => {
    const api = buildPurchasingApi({
      listPurchaseOrders: vi.fn(async () => ({ ok: true, purchaseOrders: [makePo()] })),
    })
    mountRoute(api, 'purchasing')
    await userEvent.click(await screen.findByTestId('data-table-row-0'))
    await waitFor(() =>
      expect(screen.getByTestId('route-probe')).toHaveTextContent('poDetail:po-1')
    )
    expect(await screen.findByTestId('po-detail')).toBeInTheDocument()
  })

  it('bills list shows due date, balance and partial / overdue statuses; overdue quick filter', async () => {
    const api = buildPurchasingApi({
      listVendorBills: vi.fn(async () => ({
        ok: true,
        vendorBills: [
          makeBill({ amountPaid: '665000.0000', balanceDue: '1000000.0000' }),
          makeBill({
            id: 'bill-2',
            documentNumber: 'BILL-002/2026',
            dueAtUtc: 1_700_000_000,
          }),
        ],
      })),
    })
    mountRoute(api, 'purchasing')
    await userEvent.click(await screen.findByTestId('purchasing-tab-bills'))

    const first = await screen.findByTestId('data-table-row-0')
    expect(first).toHaveTextContent('Rp 1.000.000')
    expect(first).toHaveTextContent('Sebagian Dibayar')
    expect(screen.getByTestId('data-table-row-1')).toHaveTextContent('Jatuh Tempo')

    await userEvent.click(screen.getByTestId('purchasing-bill-filters-overdue'))
    await waitFor(() => expect(screen.queryByTestId('data-table-row-1')).toBeNull())
    expect(screen.getByTestId('data-table-row-0')).toHaveTextContent('BILL-002/2026')
  })

  it('debit notes tab lists returns and opens the detail route', async () => {
    const api = buildPurchasingApi({
      listDebitNotes: vi.fn(async () => ({ ok: true, debitNotes: [makeDebitNote()] })),
    })
    mountRoute(api, 'purchasing')
    await userEvent.click(await screen.findByTestId('purchasing-tab-debit-notes'))
    const row = await screen.findByTestId('data-table-row-0')
    expect(row).toHaveTextContent('DN-001/2026')
    expect(row).toHaveTextContent('BILL-001/2026')
    expect(row).toHaveTextContent('Rp 16.650')
    await userEvent.click(row)
    await waitFor(() =>
      expect(screen.getByTestId('route-probe')).toHaveTextContent('debitNoteDetail:dn-1')
    )
  })

  it('empty list shows a CTA that opens the PO form', async () => {
    mountRoute(buildPurchasingApi(), 'purchasing')
    await userEvent.click(await screen.findByTestId('data-table-empty-action'))
    expect(await screen.findByTestId('purchasing-po-form')).toBeInTheDocument()
  })
})

describe('PurchasingPage — PO form', () => {
  it('creates a PO with item lines (cost from defaultCost, 11% PPN) and opens its detail page', async () => {
    const api = buildPurchasingApi()
    mountRoute(api, 'purchasing')

    await userEvent.click(await screen.findByTestId('purchasing-new-po-button'))
    const save = await screen.findByTestId('purchasing-po-create')
    expect(save).toBeDisabled()
    expect(screen.getByTestId('purchasing-po-why')).toHaveTextContent('Pilih pemasok')

    await pickCombobox('purchasing-po-supplier-select', 'sup-1')
    await pickCombobox('purchasing-po-line-item-0', 'item-1')
    const qty = screen.getByTestId('purchasing-po-line-qty-0')
    await userEvent.clear(qty)
    await userEvent.type(qty, '5')

    // Document date defaults to today; the form must send it on create.
    const dateInput = screen.getByTestId('purchasing-po-date') as HTMLInputElement
    expect(dateInput.value).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    const [y, m, d] = dateInput.value.split('-').map(Number) as [number, number, number]
    const expectedIssuedAtUtc = Math.floor(new Date(y, m - 1, d).getTime() / 1000)

    await userEvent.click(screen.getByTestId('purchasing-po-create'))
    await waitFor(() =>
      expect(api.createPurchaseOrder).toHaveBeenCalledWith({
        supplierId: 'sup-1',
        currencyCode: 'IDR',
        issuedAtUtc: expectedIssuedAtUtc,
        pricesIncludeTax: false,
        lines: [
          { itemId: 'item-1', description: 'Widget', qty: '5', unitPrice: '1500', taxRate: '11' },
        ],
      })
    )
    await waitFor(() =>
      expect(screen.getByTestId('route-probe')).toHaveTextContent('poDetail:po-new')
    )
  })

  it('sends a back-dated PO date on create so the year prefix matches', async () => {
    const api = buildPurchasingApi()
    mountRoute(api, 'purchasing')

    await userEvent.click(await screen.findByTestId('purchasing-new-po-button'))
    await pickCombobox('purchasing-po-supplier-select', 'sup-1')
    await pickCombobox('purchasing-po-line-item-0', 'item-1')
    const qty = screen.getByTestId('purchasing-po-line-qty-0')
    await userEvent.clear(qty)
    await userEvent.type(qty, '2')

    const dateInput = screen.getByTestId('purchasing-po-date') as HTMLInputElement
    await userEvent.clear(dateInput)
    await userEvent.type(dateInput, '2024-03-15')

    await userEvent.click(screen.getByTestId('purchasing-po-create'))
    await waitFor(() => expect(api.createPurchaseOrder).toHaveBeenCalledTimes(1))
    const payload = api.createPurchaseOrder.mock.calls[0]?.[0] as Record<string, unknown>
    expect(typeof payload.issuedAtUtc).toBe('number')
    // Local-midnight epoch is what the renderer sends for a `<input type=date>` value.
    const expected = Math.floor(new Date(2024, 2, 15).getTime() / 1000)
    expect(payload.issuedAtUtc).toBe(expected)
  })

  it('Enter in a field submits the form', async () => {
    const api = buildPurchasingApi()
    mountRoute(api, 'purchasing')
    await userEvent.click(await screen.findByTestId('purchasing-new-po-button'))
    await pickCombobox('purchasing-po-supplier-select', 'sup-1')
    await pickCombobox('purchasing-po-line-item-0', 'item-1')
    await userEvent.type(screen.getByTestId('purchasing-po-line-qty-0'), '{enter}')
    await waitFor(() => expect(api.createPurchaseOrder).toHaveBeenCalledTimes(1))
  })

  it('a USD supplier switches the currency and the default tax to 0%', async () => {
    const api = buildPurchasingApi()
    mountRoute(api, 'purchasing')
    await userEvent.click(await screen.findByTestId('purchasing-new-po-button'))
    await pickCombobox('purchasing-po-supplier-select', 'sup-2')
    expect(screen.getByTestId('purchasing-po-currency-select')).toHaveTextContent('USD')
    expect((screen.getByTestId('purchasing-po-line-tax-0') as HTMLInputElement).value).toBe('0')
  })

  it('"Simpan & Baru" saves and starts a fresh, independent form (no leaked lines)', async () => {
    const api = buildPurchasingApi()
    mountRoute(api, 'purchasing')
    await userEvent.click(await screen.findByTestId('purchasing-new-po-button'))
    await pickCombobox('purchasing-po-supplier-select', 'sup-1')
    await pickCombobox('purchasing-po-line-item-0', 'item-1')
    const qty = screen.getByTestId('purchasing-po-line-qty-0')
    await userEvent.clear(qty)
    await userEvent.type(qty, '7')

    await userEvent.click(screen.getByTestId('purchasing-po-save-new'))
    await waitFor(() => expect(api.createPurchaseOrder).toHaveBeenCalledTimes(1))
    // Still on the form, reset to a single blank line with qty 1.
    await waitFor(() =>
      expect((screen.getByTestId('purchasing-po-line-qty-0') as HTMLInputElement).value).toBe('1')
    )
    expect(screen.getByTestId('purchasing-po-line-item-0')).not.toHaveTextContent('Widget')
    expect(screen.getByTestId('route-probe')).toHaveTextContent('purchasing:')
  })

  it('leaving a dirty form asks to discard changes', async () => {
    mountRoute(buildPurchasingApi(), 'purchasing')
    await userEvent.click(await screen.findByTestId('purchasing-new-po-button'))
    await pickCombobox('purchasing-po-supplier-select', 'sup-1')
    await userEvent.click(screen.getByTestId('purchasing-po-cancel'))
    expect(await screen.findByTestId('purchasing-po-discard')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('purchasing-po-discard-confirm'))
    expect(await screen.findByTestId('purchasing-new-po-button')).toBeInTheDocument()
  })
})

describe('PurchasingPage — bill form', () => {
  it('linking a confirmed PO loads its lines from the server and defaults dates', async () => {
    const confirmed = makePo({ id: 'po-c', documentNumber: 'PO-007/2026', status: 'confirmed' })
    const api = buildPurchasingApi({
      listPurchaseOrders: vi.fn(async () => ({ ok: true, purchaseOrders: [confirmed] })),
      getPurchaseOrder: vi.fn(async () => ({
        ok: true,
        purchaseOrder: confirmed,
        lines: [
          {
            id: 'pol-9',
            itemId: 'item-2',
            description: 'Baut',
            qty: '40.0000',
            unitPrice: '0.0000',
            taxRate: '11',
            lineTotal: '0.0000',
          },
        ],
      })),
    })
    mountRoute(api, 'purchasing')
    await userEvent.click(await screen.findByTestId('purchasing-tab-bills'))
    await userEvent.click(await screen.findByTestId('purchasing-new-bill-button'))

    await pickCombobox('purchasing-bill-supplier-select', 'sup-1')
    await pickCombobox('purchasing-bill-po-select', 'po-c')
    await waitFor(() => expect(api.getPurchaseOrder).toHaveBeenCalledWith({ id: 'po-c' }))
    await waitFor(() =>
      expect((screen.getByTestId('purchasing-bill-line-qty-0') as HTMLInputElement).value).toBe(
        '40'
      )
    )
    // PO line had no cost → the item's defaultCost is used.
    expect(screen.getByTestId('purchasing-bill-line-total-0')).toHaveTextContent('Rp 8.880')

    const billDate = (screen.getByTestId('purchasing-bill-date') as HTMLInputElement).value
    const due = (screen.getByTestId('purchasing-bill-due-date') as HTMLInputElement).value
    expect(billDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    const diffDays =
      (new Date(`${due}T00:00:00`).getTime() - new Date(`${billDate}T00:00:00`).getTime()) /
      86_400_000
    expect(Math.round(diffDays)).toBe(30)

    await userEvent.click(screen.getByTestId('purchasing-bill-create'))
    await waitFor(() => expect(api.createVendorBill).toHaveBeenCalled())
    const payload = api.createVendorBill.mock.calls[0]?.[0] as Record<string, unknown>
    expect(payload).toMatchObject({
      supplierId: 'sup-1',
      currencyCode: 'IDR',
      purchaseOrderId: 'po-c',
      lines: [{ itemId: 'item-2', qty: '40', unitCost: '200', taxRate: '11' }],
    })
    expect(typeof payload.issuedAtUtc).toBe('number')
    expect(typeof payload.dueAtUtc).toBe('number')
    await waitFor(() =>
      expect(screen.getByTestId('route-probe')).toHaveTextContent('billDetail:bill-new')
    )
  })

  it('supplier payment terms drive the due date', async () => {
    const api = buildPurchasingApi()
    mountRoute(api, 'purchasing')
    await userEvent.click(await screen.findByTestId('purchasing-tab-bills'))
    await userEvent.click(await screen.findByTestId('purchasing-new-bill-button'))
    await pickCombobox('purchasing-bill-supplier-select', 'sup-2')
    const billDate = (screen.getByTestId('purchasing-bill-date') as HTMLInputElement).value
    const due = (screen.getByTestId('purchasing-bill-due-date') as HTMLInputElement).value
    const diff =
      (new Date(`${due}T00:00:00`).getTime() - new Date(`${billDate}T00:00:00`).getTime()) /
      86_400_000
    expect(Math.round(diff)).toBe(14)
    expect(screen.getByTestId('purchasing-bill-fx-rate')).toBeInTheDocument()
  })

  it('bill lines are never shared between two new bills', async () => {
    const api = buildPurchasingApi()
    mountRoute(api, 'purchasing')
    await userEvent.click(await screen.findByTestId('purchasing-tab-bills'))
    await userEvent.click(await screen.findByTestId('purchasing-new-bill-button'))
    await pickCombobox('purchasing-bill-supplier-select', 'sup-1')
    await pickCombobox('purchasing-bill-line-item-0', 'item-1')
    const qty = screen.getByTestId('purchasing-bill-line-qty-0')
    await userEvent.clear(qty)
    await userEvent.type(qty, '9')
    await userEvent.click(screen.getByTestId('purchasing-bill-save-new'))
    await waitFor(() => expect(api.createVendorBill).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect((screen.getByTestId('purchasing-bill-line-qty-0') as HTMLInputElement).value).toBe('1')
    )
    const first = api.createVendorBill.mock.calls[0]?.[0] as { lines: Array<{ qty: string }> }
    expect(first.lines[0]?.qty).toBe('9')
  })
})

describe('PurchasingPage — AP aging', () => {
  it('renders 5 buckets + total and a per-supplier breakdown linking to the supplier', async () => {
    const api = buildPurchasingApi({
      getAPAgings: vi.fn(async () => ({
        ok: true,
        aging: {
          asOf: 1,
          baseCurrency: 'IDR',
          buckets: {
            current: '1665000',
            b0_30: '0',
            b31_60: '0',
            b61_90: '0',
            b90Plus: '500000',
          },
          counts: { current: 1, b0_30: 0, b31_60: 0, b61_90: 0, b90Plus: 1 },
          total: '2165000',
        },
      })),
      listVendorBills: vi.fn(async () => ({
        ok: true,
        vendorBills: [
          makeBill(),
          makeBill({
            id: 'bill-2',
            dueAtUtc: 1_600_000_000,
            balanceDue: '500000.0000',
            balanceDueBase: '500000.0000',
          }),
        ],
      })),
    })
    mountRoute(api, 'purchasing')
    await userEvent.click(await screen.findByTestId('purchasing-tab-ap'))

    for (const id of [
      'ap-bucket-current',
      'ap-bucket-0-30',
      'ap-bucket-31-60',
      'ap-bucket-61-90',
      'ap-bucket-90-plus',
    ]) {
      expect(await screen.findByTestId(id)).toBeInTheDocument()
    }
    expect(screen.getByTestId('ap-bucket-total')).toHaveTextContent('Rp 2.165.000')
    expect(screen.getByTestId('ap-bucket-total')).toHaveTextContent('2 tagihan')

    const row = await screen.findByTestId('data-table-row-0')
    expect(within(row).getByText('Toko Sumber Jaya')).toBeInTheDocument()
    expect(row).toHaveTextContent('Rp 2.165.000')
    await userEvent.click(row)
    await waitFor(() =>
      expect(screen.getByTestId('route-probe')).toHaveTextContent('supplierDetail:sup-1')
    )
  })
})

describe('PurchasingPage — quick-action route params', () => {
  it("{action:'new', tab:'bills'} opens the new-bill form on arrival", async () => {
    mountRoute(buildPurchasingApi(), 'purchasing', { action: 'new', tab: 'bills' })
    expect(await screen.findByTestId('purchasing-bill-supplier-select')).toBeInTheDocument()
  })

  it('without action it shows the requested tab, not a form', async () => {
    mountRoute(buildPurchasingApi(), 'purchasing', { tab: 'bills' })
    await waitFor(() => expect(screen.queryByTestId('purchasing-bill-supplier-select')).toBeNull())
  })
})
