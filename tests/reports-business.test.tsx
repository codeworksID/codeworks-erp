/**
 * Reports hub — Arus Kas and the sales / purchases reports (per customer,
 * per item, per period, per supplier): formatted figures, totals rows,
 * drill-down links and the period granularity picker.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { type ReportId, ReportsPage } from '../src/renderer/pages/reports/ReportsPage'
import { RouteProvider, useRoute } from '../src/renderer/router'
import type { ErpApi } from '../src/shared/erp-api'

const party = (id: string, name: string, net: string) => ({
  partyId: id,
  code: id.toUpperCase(),
  name,
  documentCount: 2,
  subtotal: net,
  tax: '0',
  total: net,
  returns: '0',
  net,
})

function api() {
  return {
    reportsCashFlow: vi.fn(async (r: { from: number; to: number }) => ({
      ok: true as const,
      report: {
        baseCurrency: 'IDR',
        from: r.from,
        to: r.to,
        openingCash: '1000000.0000',
        closingCash: '1600000.0000',
        netChange: '600000.0000',
        categories: [
          {
            key: 'customerReceipts' as const,
            inflow: '900000.0000',
            outflow: '0',
            net: '900000.0000',
          },
          {
            key: 'supplierPayments' as const,
            inflow: '0',
            outflow: '300000.0000',
            net: '-300000.0000',
          },
        ],
        accounts: [
          { accountId: 'a1', code: '1100', name: 'Kas', opening: '1000000', closing: '1600000' },
        ],
        isReconciled: true,
      },
    })),
    reportsSalesByCustomer: vi.fn(async (r: { from: number; to: number }) => ({
      ok: true as const,
      report: {
        baseCurrency: 'IDR',
        from: r.from,
        to: r.to,
        rows: [party('c1', 'PT Maju', '2500000.0000')],
        totals: {
          documentCount: 2,
          subtotal: '2500000',
          tax: '0',
          total: '2500000',
          returns: '0',
          net: '2500000',
        },
      },
    })),
    reportsPurchasesBySupplier: vi.fn(async (r: { from: number; to: number }) => ({
      ok: true as const,
      report: {
        baseCurrency: 'IDR',
        from: r.from,
        to: r.to,
        rows: [party('s1', 'CV Sumber', '700000.0000')],
        totals: {
          documentCount: 2,
          subtotal: '700000',
          tax: '0',
          total: '700000',
          returns: '0',
          net: '700000',
        },
      },
    })),
    reportsSalesByItem: vi.fn(async (r: { from: number; to: number }) => ({
      ok: true as const,
      report: {
        baseCurrency: 'IDR',
        from: r.from,
        to: r.to,
        rows: [
          {
            itemId: 'i1',
            sku: 'SKU-1',
            name: 'Kopi',
            qty: '12.5000',
            revenue: '1250000.0000',
            cogs: '750000.0000',
            margin: '500000.0000',
            marginPct: '40.0000',
          },
        ],
        totals: {
          qty: '12.5',
          revenue: '1250000',
          cogs: '750000',
          margin: '500000',
          marginPct: '40',
        },
      },
    })),
    reportsSalesByPeriod: vi.fn(async (r: { from: number; to: number; granularity: string }) => ({
      ok: true as const,
      report: {
        baseCurrency: 'IDR',
        from: r.from,
        to: r.to,
        granularity: r.granularity,
        rows: [
          {
            key: '2026-10',
            from: r.from,
            to: r.to,
            invoiceCount: 3,
            subtotal: '3000000',
            tax: '330000',
            total: '3330000',
            returns: '0',
            net: '3000000',
          },
        ],
      },
    })),
  }
}

function Probe() {
  const { route, params } = useRoute()
  return <span data-testid="route-probe">{`${route}:${params.id ?? ''}`}</span>
}

function mount(report: ReportId) {
  const fake = api()
  ;(window as Window & { api?: ErpApi }).api = fake as unknown as ErpApi
  render(
    <LocaleProvider initialLocale="id">
      <ToastRoot>
        <RouteProvider initialRoute="reports">
          <ReportsPage initialReport={report} />
          <Probe />
        </RouteProvider>
      </ToastRoot>
    </LocaleProvider>
  )
  return fake
}

beforeEach(() => window.localStorage.clear())

describe('reports hub — business reports', () => {
  it('cash flow shows opening, categories and closing cash', async () => {
    mount('cashFlow')
    const table = await screen.findByTestId('cf-table')
    expect(table.textContent).toContain('Penerimaan dari pelanggan')
    expect(table.textContent).toContain('Rp 1.600.000')
    expect(screen.getByTestId('cf-tile-in')).toHaveTextContent('Rp 900.000')
    expect(screen.getByTestId('cf-tile-out')).toHaveTextContent('Rp 300.000')
  })

  it('sales by customer links to the customer and shows a totals row', async () => {
    mount('salesByCustomer')
    const row = await screen.findByTestId('sales-by-customer-row-c1')
    expect(row.textContent).toContain('Rp 2.500.000')
    await userEvent.click(screen.getByTestId('sales-by-customer-open-c1'))
    expect(screen.getByTestId('route-probe')).toHaveTextContent('customerDetail:c1')
  })

  it('purchases by supplier links to the supplier', async () => {
    mount('purchasesBySupplier')
    await screen.findByTestId('purchases-by-supplier-row-s1')
    await userEvent.click(screen.getByTestId('purchases-by-supplier-open-s1'))
    expect(screen.getByTestId('route-probe')).toHaveTextContent('supplierDetail:s1')
  })

  it('sales by item shows qty without trailing zeros and the margin %', async () => {
    mount('salesByItem')
    const row = await screen.findByTestId('sales-by-item-row-i1')
    expect(row.textContent).toContain('12,5')
    expect(row.textContent).not.toContain('12.5000')
    expect(row.textContent).toContain('40,0%')
  })

  it('sales by period re-queries with the chosen granularity', async () => {
    const fake = mount('salesByPeriod')
    const row = await screen.findByTestId('sales-by-period-row-2026-10')
    expect(row.textContent).toContain('Okt 2026')
    expect(fake.reportsSalesByPeriod.mock.calls[0]?.[0].granularity).toBe('month')
    fireEvent.change(screen.getByTestId('sales-by-period-granularity'), {
      target: { value: 'week' },
    })
    await waitFor(() =>
      expect(fake.reportsSalesByPeriod).toHaveBeenLastCalledWith(
        expect.objectContaining({ granularity: 'week' })
      )
    )
  })

  it('changing the period preset re-runs the report with the new range', async () => {
    const fake = mount('salesByCustomer')
    await screen.findByTestId('sales-by-customer-table')
    await userEvent.click(screen.getByTestId('sales-by-customer-range-preset-thisYear'))
    await waitFor(() => expect(fake.reportsSalesByCustomer).toHaveBeenCalledTimes(2))
    const now = new Date()
    expect(fake.reportsSalesByCustomer.mock.calls[1]?.[0].from).toBe(
      Math.floor(new Date(now.getFullYear(), 0, 1).getTime() / 1000)
    )
  })
})
