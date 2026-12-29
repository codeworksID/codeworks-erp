/**
 * ReportsPage (reports hub) tests.
 *
 * Covers the critique fixes and the new reports:
 *   - P&L with comparison, formatted numbers (never "34458840.0000"),
 *   - stock summary from listStockLevels totals (no hardcoded 'MAIN'),
 *   - 5-bucket aging incl. "Belum jatuh tempo" + per-party breakdown,
 *   - GL rows linking to documents, date (not unix-seconds) inputs,
 *   - PPN e-Faktur export, Print / CSV through the report channels.
 *
 * `window.api` is MUTATED onto `window` (never reassigned).
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { REPORT_STORAGE_KEY, ReportsPage } from '../src/renderer/pages/reports/ReportsPage'
import { RouteProvider, useRoute } from '../src/renderer/router'
import type { ErpApi } from '../src/shared/erp-api'

const AGING_EMPTY = {
  asOf: 1,
  baseCurrency: 'IDR',
  buckets: { current: '0', b0_30: '0', b31_60: '0', b61_90: '0', b90Plus: '0' },
  counts: { current: 0, b0_30: 0, b31_60: 0, b61_90: 0, b90Plus: 0 },
  total: '0',
}

const NOW = Math.floor(Date.now() / 1000)

function buildFakeApi() {
  return {
    reportsProfitLoss: vi.fn(async (req: { from: number; to: number; compareFrom?: number }) => ({
      ok: true as const,
      report: {
        baseCurrency: 'IDR',
        from: req.from,
        to: req.to,
        compareFrom: req.compareFrom ?? null,
        compareTo: req.compareFrom !== undefined ? req.from - 1 : null,
        sections: [
          {
            key: 'revenue' as const,
            rows: [
              {
                accountId: 'acc-4100',
                code: '4100',
                name: 'Penjualan',
                amount: '34458840.0000',
                compareAmount: req.compareFrom !== undefined ? '30000000.0000' : null,
              },
            ],
            subtotal: '34458840.0000',
            compareSubtotal: req.compareFrom !== undefined ? '30000000.0000' : null,
          },
          { key: 'salesReturns' as const, rows: [], subtotal: '0.0000', compareSubtotal: null },
          {
            key: 'cogs' as const,
            rows: [
              {
                accountId: 'acc-5100',
                code: '5100',
                name: 'HPP',
                amount: '20000000.0000',
                compareAmount: req.compareFrom !== undefined ? '18000000.0000' : null,
              },
            ],
            subtotal: '20000000.0000',
            compareSubtotal: req.compareFrom !== undefined ? '18000000.0000' : null,
          },
          { key: 'expenses' as const, rows: [], subtotal: '1000000.0000', compareSubtotal: null },
        ],
        totals: {
          revenue: '34458840.0000',
          salesReturns: '0.0000',
          netRevenue: '34458840.0000',
          cogs: '20000000.0000',
          grossProfit: '14458840.0000',
          expenses: '1000000.0000',
          netProfit: '13458840.0000',
        },
        compareTotals:
          req.compareFrom !== undefined
            ? {
                revenue: '30000000.0000',
                salesReturns: '0.0000',
                netRevenue: '30000000.0000',
                cogs: '18000000.0000',
                grossProfit: '12000000.0000',
                expenses: '0.0000',
                netProfit: '12000000.0000',
              }
            : null,
      },
    })),
    reportsBalanceSheet: vi.fn(async (req: { asOf: number }) => ({
      ok: true as const,
      report: {
        baseCurrency: 'IDR',
        asOf: req.asOf,
        fiscalYearStart: 0,
        sections: [
          {
            key: 'assets' as const,
            rows: [
              {
                accountId: 'a1',
                code: '1100',
                name: 'Kas',
                amount: '5000000.0000',
                computed: null,
              },
            ],
            subtotal: '5000000.0000',
          },
          { key: 'liabilities' as const, rows: [], subtotal: '0.0000' },
          {
            key: 'equity' as const,
            rows: [
              {
                accountId: null,
                code: null,
                name: 'x',
                amount: '5000000.0000',
                computed: 'currentYearEarnings' as const,
              },
            ],
            subtotal: '5000000.0000',
          },
        ],
        retainedEarnings: '0',
        currentYearEarnings: '5000000.0000',
        totalAssets: '5000000.0000',
        totalLiabilities: '0.0000',
        totalEquity: '5000000.0000',
        totalLiabilitiesAndEquity: '5000000.0000',
        difference: '0',
        isBalanced: true,
      },
    })),
    reportsCashFlow: vi.fn(),
    listAccounts: vi.fn(async () => ({
      ok: true as const,
      accounts: [
        {
          id: 'acc-1100',
          code: '1100',
          name: 'Kas',
          type: 'asset' as const,
          parentId: null,
          isActive: true,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })),
    reportsGeneralLedger: vi.fn(async (req: { accountId: string; from: number; to: number }) => ({
      ok: true as const,
      report: {
        baseCurrency: 'IDR',
        account: { id: req.accountId, code: '1100', name: 'Kas', type: 'asset' as const },
        normalSide: 'debit' as const,
        from: req.from,
        to: req.to,
        openingBalance: '1000000.0000',
        totalDebit: '550000.0000',
        totalCredit: '0.0000',
        closingBalance: '1550000.0000',
        rows: [
          {
            journalEntryId: 'je-1',
            lineId: 'jl-1',
            tsUtc: NOW,
            memo: 'Pembayaran faktur',
            debit: '550000.0000',
            credit: '0.0000',
            balance: '1550000.0000',
            refType: 'payment_received',
            refId: 'pay-1',
            linkType: 'sales_invoice',
            linkId: 'inv-1',
            documentNumber: 'INV-001/2026',
          },
        ],
      },
    })),
    reportsSalesByCustomer: vi.fn(),
    reportsSalesByItem: vi.fn(),
    reportsSalesByPeriod: vi.fn(),
    reportsPurchasesBySupplier: vi.fn(),
    getARAgings: vi.fn(async () => ({
      ok: true as const,
      aging: {
        asOf: NOW,
        baseCurrency: 'IDR',
        buckets: {
          current: '1000000.0000',
          b0_30: '500000.0000',
          b31_60: '0.0000',
          b61_90: '0.0000',
          b90Plus: '250000.0000',
        },
        counts: { current: 1, b0_30: 1, b31_60: 0, b61_90: 0, b90Plus: 1 },
        total: '1750000.0000',
      },
    })),
    getAPAgings: vi.fn(async () => ({ ok: true as const, aging: AGING_EMPTY })),
    listInvoices: vi.fn(async () => ({
      ok: true as const,
      invoices: [
        {
          id: 'inv-a',
          customerId: 'cust-1',
          customerName: 'PT Maju',
          balanceDue: '1000000',
          balanceDueBase: '1000000.0000',
          dueAtUtc: NOW + 86400 * 10,
          issuedAtUtc: NOW - 86400,
          postedAtUtc: NOW - 86400,
        },
        {
          id: 'inv-b',
          customerId: 'cust-1',
          customerName: 'PT Maju',
          balanceDue: '500000',
          balanceDueBase: '500000.0000',
          dueAtUtc: NOW - 86400 * 5,
          issuedAtUtc: NOW - 86400 * 40,
          postedAtUtc: NOW - 86400 * 40,
        },
        {
          id: 'inv-c',
          customerId: 'cust-2',
          customerName: 'CV Jaya',
          balanceDue: '250000',
          balanceDueBase: '250000.0000',
          dueAtUtc: NOW - 86400 * 120,
          issuedAtUtc: NOW - 86400 * 150,
          postedAtUtc: NOW - 86400 * 150,
        },
      ],
    })),
    listVendorBills: vi.fn(async () => ({ ok: true as const, vendorBills: [] })),
    listWarehouses: vi.fn(async () => ({
      ok: true as const,
      warehouses: [
        { id: 'wh-main-uuid', code: 'MAIN', name: 'Gudang Utama', isDefault: true, isSystem: true },
      ],
    })),
    listStockLevels: vi.fn(async () => ({
      ok: true as const,
      levels: [],
      totals: [
        {
          itemId: 'item-1',
          sku: 'WIDGET',
          name: 'Widget',
          uom: 'pcs',
          qty: '42.0000',
          avgCost: '1500.0000',
          stockValue: '63000.0000',
          minQty: '50',
          isLow: true,
        },
      ],
    })),
    getStockLevel: vi.fn(),
    reportsPpnSummary: vi.fn(async (req: { from: number; to: number }) => ({
      ok: true as const,
      report: {
        baseCurrency: 'IDR',
        from: req.from,
        to: req.to,
        months: [
          {
            key: '2026-10',
            from: req.from,
            to: req.to,
            ppnKeluaran: '1100000.0000',
            ppnMasukan: '400000.0000',
            net: '700000.0000',
            status: 'payable' as const,
          },
        ],
        totals: {
          ppnKeluaran: '1100000.0000',
          ppnMasukan: '400000.0000',
          net: '700000.0000',
          status: 'payable' as const,
        },
        invoices: [
          {
            id: 'inv-1',
            documentNumber: 'INV-001/2026',
            dateUtc: NOW,
            partyId: 'cust-1',
            partyName: 'PT Maju',
            npwp: null,
            currencyCode: 'IDR',
            fxRateLocked: '1',
            dpp: '10000000.0000',
            ppn: '1100000.0000',
          },
        ],
        creditNotes: [],
        bills: [],
        debitNotes: [],
      },
    })),
    exportEfaktur: vi.fn(async () => ({
      ok: true as const,
      paths: ['C:\\exports\\efaktur-coretax.xml'],
      invoiceCount: 1,
      lineCount: 2,
      skipped: [{ invoiceId: 'inv-9', documentNumber: 'INV-009', reason: 'no_buyer_id' }],
      warnings: [],
    })),
    reportsPrint: vi.fn(async () => ({ ok: true as const })),
    reportsToPdf: vi.fn(async () => ({ ok: true as const, path: 'C:\\out.pdf' })),
    getCompanyProfile: vi.fn(async () => ({
      ok: true as const,
      profile: { name: 'PT Contoh', address: '', phone: '', email: '', npwp: '' },
    })),
  }
}

type FakeApi = ReturnType<typeof buildFakeApi>

function RouteProbe() {
  const { route, params } = useRoute()
  return <span data-testid="route-probe">{`${route}:${params.id ?? ''}`}</span>
}

function mount(api: FakeApi = buildFakeApi(), locale: 'id' | 'en' = 'id') {
  const w = window as Window & { api?: ErpApi }
  w.api = api as unknown as ErpApi
  render(
    <LocaleProvider initialLocale={locale}>
      <ToastRoot>
        <RouteProvider initialRoute="reports">
          <ReportsPage />
          <RouteProbe />
        </RouteProvider>
      </ToastRoot>
    </LocaleProvider>
  )
  return api
}

async function openReport(id: string) {
  await userEvent.click(await screen.findByTestId(`reports-nav-${id}`))
}

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ReportsPage — hub', () => {
  it('opens Laba Rugi by default with a comparison period and formatted money', async () => {
    const api = mount()
    const table = await screen.findByTestId('pl-table')
    expect(api.reportsProfitLoss).toHaveBeenCalledTimes(1)
    const req = api.reportsProfitLoss.mock.calls[0]?.[0] as
      | { from: number; to: number; compareFrom?: number; compareTo?: number }
      | undefined
    expect(req?.compareFrom).toBeTypeOf('number')
    expect(req?.compareTo).toBeLessThan(req?.from ?? 0)

    expect(table.textContent).toContain('Rp 34.458.840')
    expect(document.body.textContent).not.toContain('34458840.0000')
    // Comparison + change columns.
    expect(within(table).getByText('Pembanding')).toBeInTheDocument()
    expect(screen.getByTestId('pl-netProfit').textContent).toContain('Rp 13.458.840')
    expect(screen.getByTestId('pl-netProfit').textContent).toContain('Rp 1.458.840')
    expect(screen.getByTestId('pl-grossProfit')).toBeInTheDocument()
  })

  it('drops the comparison when "Tanpa pembanding" is chosen', async () => {
    const api = mount()
    await screen.findByTestId('pl-table')
    fireEvent.change(screen.getByTestId('pl-compare'), { target: { value: 'none' } })
    await waitFor(() => expect(api.reportsProfitLoss).toHaveBeenCalledTimes(2))
    expect(api.reportsProfitLoss.mock.calls[1]?.[0]).not.toHaveProperty('compareFrom')
    await waitFor(() => expect(screen.queryByText('Pembanding')).not.toBeInTheDocument())
  })

  it('opens the report named by the route tab param (command palette)', async () => {
    const api = buildFakeApi()
    ;(window as Window & { api?: ErpApi }).api = api as unknown as ErpApi
    render(
      <LocaleProvider initialLocale="id">
        <ToastRoot>
          <RouteProvider initialRoute="reports" initialParams={{ tab: 'balanceSheet' }}>
            <ReportsPage />
          </RouteProvider>
        </ToastRoot>
      </LocaleProvider>
    )
    expect(await screen.findByTestId('bs-table')).toBeInTheDocument()
    expect(api.reportsProfitLoss).not.toHaveBeenCalled()
  })

  it('remembers the last opened report', async () => {
    mount()
    await openReport('balanceSheet')
    expect(window.localStorage.getItem(REPORT_STORAGE_KEY)).toBe('balanceSheet')
  })

  it('balance sheet uses a date picker (never unix seconds) and end-of-day as-of', async () => {
    const api = mount()
    await openReport('balanceSheet')
    const input = (await screen.findByTestId('bs-as-of')) as HTMLInputElement
    expect(input.type).toBe('date')
    expect(document.body.textContent).not.toMatch(/unix/i)
    fireEvent.change(input, { target: { value: '2026-03-31' } })
    await waitFor(() =>
      expect(api.reportsBalanceSheet).toHaveBeenLastCalledWith({
        asOf: Math.floor(new Date(2026, 2, 31, 23, 59, 59, 999).getTime() / 1000),
      })
    )
    expect(await screen.findByTestId('bs-balance-check')).toHaveTextContent('Seimbang')
    expect(screen.getByTestId('bs-table').textContent).toContain('Laba Tahun Berjalan')
  })

  it('stock summary uses listStockLevels totals (no hardcoded MAIN warehouse)', async () => {
    const api = mount()
    await openReport('stockSummary')
    const row = await screen.findByTestId('stock-row-item-1')
    expect(api.listStockLevels).toHaveBeenCalledWith({})
    expect(api.getStockLevel).not.toHaveBeenCalled()
    expect(row.textContent).toContain('42')
    expect(row.textContent).not.toContain('42.0000')
    expect(row.textContent).toContain('Rp 63.000')
    expect(row.textContent).toContain('Stok menipis')
    fireEvent.change(screen.getByTestId('stock-warehouse'), { target: { value: 'wh-main-uuid' } })
    await waitFor(() =>
      expect(api.listStockLevels).toHaveBeenLastCalledWith({ warehouseId: 'wh-main-uuid' })
    )
  })

  it('AR aging shows five buckets incl. "Belum jatuh tempo" and a per-party breakdown', async () => {
    const api = mount()
    await openReport('arAging')
    expect(await screen.findByTestId('ar-aging-bucket-current')).toHaveTextContent(
      'Belum jatuh tempo'
    )
    expect(screen.getByTestId('ar-aging-bucket-current')).toHaveTextContent('Rp 1.000.000')
    expect(screen.getByTestId('ar-aging-bucket-b0_30')).toBeInTheDocument()
    expect(screen.getByTestId('ar-aging-bucket-b90Plus')).toHaveTextContent('Rp 250.000')
    expect(screen.getByTestId('ar-aging-bucket-total')).toHaveTextContent('Rp 1.750.000')
    expect(api.getARAgings).toHaveBeenCalledWith({ asOf: expect.any(Number) })

    const maju = screen.getByTestId('ar-aging-party-cust-1')
    expect(maju.textContent).toContain('Rp 1.500.000')
    // Party totals agree with the ledger total → no reconciliation note.
    expect(screen.queryByTestId('ar-aging-party-note')).not.toBeInTheDocument()
    await userEvent.click(screen.getByTestId('ar-aging-open-cust-2'))
    expect(screen.getByTestId('route-probe')).toHaveTextContent('customerDetail:cust-2')
  })

  it('general ledger rows link to the source document', async () => {
    const api = mount()
    await openReport('generalLedger')
    const link = await screen.findByTestId('gl-doc-jl-1')
    expect(api.reportsGeneralLedger).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'acc-1100' })
    )
    expect(link).toHaveTextContent('INV-001/2026')
    expect(screen.getByTestId('gl-table').textContent).toContain('Rp 1.550.000')
    await userEvent.click(link)
    expect(screen.getByTestId('route-probe')).toHaveTextContent('invoiceDetail:inv-1')
  })

  it('PPN shows the monthly summary and exports e-Faktur for the range', async () => {
    const api = mount()
    await openReport('ppn')
    const month = await screen.findByTestId('ppn-month-2026-10')
    expect(month.textContent).toContain('Okt 2026')
    expect(month.textContent).toContain('Kurang Bayar')
    expect(screen.getByTestId('ppn-docs').textContent).toContain('Tanpa NPWP')
    await userEvent.click(screen.getByTestId('ppn-export-efaktur'))
    await waitFor(() => expect(api.exportEfaktur).toHaveBeenCalledTimes(1))
    const range = api.reportsPpnSummary.mock.calls[0]?.[0]
    expect(api.exportEfaktur).toHaveBeenCalledWith(range)
    const dialog = await screen.findByTestId('efaktur-export-dialog')
    expect(dialog).toHaveTextContent('C:\\exports\\efaktur-coretax.xml')
    expect(dialog).toHaveTextContent('1 faktur siap diimpor ke Coretax.')
    expect(screen.getByTestId('efaktur-skipped')).toHaveTextContent('INV-009')
    expect(screen.getByTestId('efaktur-skipped')).toHaveTextContent('Pelanggan tanpa NPWP atau NIK')
  })

  it('PPN export explains when there are no invoices', async () => {
    const api = buildFakeApi()
    api.exportEfaktur.mockResolvedValueOnce({
      ok: false,
      code: 'EFAKTUR_NO_INVOICES',
      message: 'no invoices',
    } as never)
    mount(api)
    await openReport('ppn')
    await screen.findByTestId('ppn-months')
    await userEvent.click(screen.getByTestId('ppn-export-efaktur'))
    expect(
      await screen.findByText(/Tidak ada faktur terposting pada periode ini/)
    ).toBeInTheDocument()
  })

  it('Print sends formatted HTML through reports:print; CSV downloads numeric values', async () => {
    const api = mount()
    await screen.findByTestId('pl-table')
    await userEvent.click(screen.getByTestId('report-profit-loss-print'))
    await waitFor(() => expect(api.reportsPrint).toHaveBeenCalledTimes(1))
    const { html, title } = (api.reportsPrint.mock.calls[0] as unknown[])[0] as {
      html: string
      title: string
    }
    expect(title).toBe('Laba Rugi')
    expect(html).toContain('PT Contoh')
    expect(html).toContain('Rp 34.458.840')
    expect(html).not.toContain('34458840.0000')

    const created: Blob[] = []
    const urlApi = URL as unknown as {
      createObjectURL?: (b: Blob) => string
      revokeObjectURL?: (u: string) => void
    }
    urlApi.createObjectURL = vi.fn((b: Blob) => {
      created.push(b)
      return 'blob:x'
    })
    urlApi.revokeObjectURL = vi.fn()
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    await userEvent.click(screen.getByTestId('report-profit-loss-csv'))
    expect(created).toHaveLength(1)
    const blob = created[0] as Blob
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.readAsText(blob)
    })
    expect(text).toContain('34458840')
    expect(text).not.toContain('34458840.0000')
    expect(text).toContain('Laba Bersih')
  })

  it('surfaces a backend error inline instead of failing silently', async () => {
    const api = buildFakeApi()
    api.reportsProfitLoss.mockResolvedValue({
      ok: false,
      code: 'REPORT_FAILED',
      message: 'boom',
    } as never)
    mount(api)
    expect(await screen.findByTestId('report-profit-loss-error')).toHaveTextContent('boom')
  })
})
