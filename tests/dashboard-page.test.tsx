/**
 * DashboardPage tests — GL KPIs from reports:dashboardSummary, bucketed
 * revenue chart, clickable recent transactions with document numbers and
 * translated statuses, the notifications panel and widget customization.
 */
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { DashboardPage } from '../src/renderer/pages/dashboard/DashboardPage'
import { timeframeRange } from '../src/renderer/pages/dashboard/types'
import { STORAGE_KEY } from '../src/renderer/pages/dashboard/widgetConfig'
import { RouteProvider, useRoute } from '../src/renderer/router'
import type { ErpApi } from '../src/shared/erp-api'

const NOW = Math.floor(Date.now() / 1000)
const aging = (current: string, overdue: string) => ({
  asOf: NOW,
  baseCurrency: 'IDR',
  buckets: { current, b0_30: overdue, b31_60: '0', b61_90: '0', b90Plus: '0' },
  counts: { current: 1, b0_30: 1, b31_60: 0, b61_90: 0, b90Plus: 0 },
  total: String(Number(current) + Number(overdue)),
})

function summary(overrides: Record<string, unknown> = {}) {
  return {
    baseCurrency: 'IDR',
    from: NOW - 30 * 86400,
    to: NOW,
    revenue: '862612200.0000',
    salesReturns: '0.0000',
    netRevenue: '862612200.0000',
    cogs: '500000000.0000',
    grossProfit: '362612200.0000',
    operatingExpenses: '100000000.0000',
    netProfit: '262612200.0000',
    ar: aging('1000000', '500000'),
    ap: aging('200000', '0'),
    cash: { cash: '1000000.0000', bank: '9000000.0000', total: '10000000.0000' },
    inventoryValue: '45000000.0000',
    granularity: 'day' as const,
    series: [
      {
        key: '2026-10-01',
        from: NOW - 2 * 86400,
        to: NOW - 86400,
        revenue: '1000000',
        expenses: '400000',
        netProfit: '600000',
      },
      {
        key: '2026-10-02',
        from: NOW - 86400,
        to: NOW,
        revenue: '0',
        expenses: '250000',
        netProfit: '-250000',
      },
    ],
    ...overrides,
  }
}

function buildFakeApi() {
  return {
    getDashboardSummary: vi.fn(async () => ({ ok: true as const, summary: summary() })),
    listNotifications: vi.fn(async () => ({
      ok: true as const,
      generatedAt: NOW,
      notifications: [
        {
          kind: 'overdueInvoices' as const,
          severity: 'critical' as const,
          count: 1,
          total: '500000.0000',
          entries: [
            {
              id: 'inv-9',
              refType: 'sales_invoice',
              label: 'INV-009/2026',
              sublabel: 'PT Maju',
              amount: '500000.0000',
              dateUtc: NOW - 86400 * 3,
              days: 3,
            },
          ],
        },
      ],
    })),
    reportsSalesByCustomer: vi.fn(async () => ({
      ok: true as const,
      report: {
        baseCurrency: 'IDR',
        from: 0,
        to: NOW,
        rows: [
          {
            partyId: 'c1',
            code: 'C1',
            name: 'PT Maju',
            documentCount: 3,
            subtotal: '1',
            tax: '0',
            total: '1',
            returns: '0',
            net: '3000000',
          },
        ],
        totals: {
          documentCount: 3,
          subtotal: '1',
          tax: '0',
          total: '1',
          returns: '0',
          net: '3000000',
        },
      },
    })),
    listInvoices: vi.fn(async () => ({
      ok: true as const,
      invoices: [
        {
          id: 'inv-1',
          documentNumber: 'INV-001/2026',
          customerId: 'nanoid-cust-xyz',
          customerName: 'PT Maju',
          currencyCode: 'IDR',
          fxRateLocked: '1',
          total: '550000.0000',
          amountPaid: '0',
          balanceDue: '550000',
          status: 'posted' as const,
          issuedAtUtc: NOW - 86400,
          postedAtUtc: NOW - 86400,
          dueAtUtc: NOW - 3 * 86400,
          createdAt: NOW - 86400,
        },
      ],
    })),
    listQuotes: vi.fn(async () => ({ ok: true as const, quotes: [] })),
    listOrders: vi.fn(async () => ({ ok: true as const, orders: [] })),
    listVendorBills: vi.fn(async () => ({
      ok: true as const,
      vendorBills: [
        {
          id: 'bill-1',
          documentNumber: 'BILL-001/2026',
          supplierId: 'sup-1',
          supplierName: 'CV Sumber',
          currencyCode: 'IDR',
          total: '220000.0000',
          amountPaid: '220000.0000',
          status: 'paid' as const,
          issuedAtUtc: NOW - 2 * 86400,
          postedAtUtc: NOW - 2 * 86400,
          dueAtUtc: NOW,
          createdAt: NOW - 2 * 86400,
        },
      ],
    })),
    listPurchaseOrders: vi.fn(async () => ({ ok: true as const, purchaseOrders: [] })),
    listStockLevels: vi.fn(async () => ({
      ok: true as const,
      levels: [],
      totals: [
        {
          itemId: 'it-1',
          sku: 'ITEM-01',
          name: 'Widget Pro',
          uom: 'pcs',
          qty: '4',
          avgCost: '10',
          stockValue: '40',
          minQty: '10',
          isLow: true,
        },
      ],
    })),
  }
}

function Probe() {
  const { route, params } = useRoute()
  return <span data-testid="route-probe">{`${route}:${params.id ?? ''}`}</span>
}

function mount(api = buildFakeApi()) {
  ;(window as Window & { api?: ErpApi }).api = api as unknown as ErpApi
  render(
    <LocaleProvider initialLocale="id">
      <ToastRoot>
        <RouteProvider initialRoute="dashboard">
          <DashboardPage />
          <Probe />
        </RouteProvider>
      </ToastRoot>
    </LocaleProvider>
  )
  return api
}

describe('DashboardPage', () => {
  beforeEach(() => window.localStorage.clear())

  it('shows GL KPIs from reports:dashboardSummary (gross / net profit, no "operating margin")', async () => {
    const api = mount()
    const kpis = await screen.findByTestId('dashboard-kpis')
    expect(api.getDashboardSummary).toHaveBeenCalledWith(timeframeRange('30d'))
    expect(screen.getByTestId('kpi-net-revenue-value').textContent).toBe('Rp 862.612.200')
    expect(screen.getByTestId('kpi-gross-profit-value')).toHaveTextContent('362.612.200')
    expect(screen.getByTestId('kpi-net-profit-value')).toHaveTextContent('262.612.200')
    expect(screen.getByTestId('kpi-receivables')).toHaveTextContent('Rp 1.500.000')
    expect(screen.getByTestId('kpi-receivables')).toHaveTextContent('Lewat jatuh tempo Rp 500.000')
    expect(screen.getByTestId('kpi-cash-value')).toHaveTextContent('10.000.000')
    expect(kpis.textContent).not.toMatch(/Operating Margin|Margin Operasional/i)
    expect(kpis.textContent).toContain('Laba kotor')
    // KPI values never wrap: nowrap + truncate with the full value as a tooltip.
    const value = screen.getByTestId('kpi-net-revenue-value')
    expect(value.className).toContain('whitespace-nowrap')
    expect(value.getAttribute('title')).toBe('Rp 862.612.200')
  })

  it('renders a negative profit with an unbreakable minus sign', async () => {
    const api = buildFakeApi()
    api.getDashboardSummary.mockResolvedValue({
      ok: true as const,
      summary: summary({ netProfit: '-1250000.0000' }),
    })
    mount(api)
    const v = await screen.findByTestId('kpi-net-profit-value')
    expect(v.textContent).toBe('−Rp 1.250.000')
  })

  it('re-queries the summary when the period changes and on Refresh', async () => {
    const api = mount()
    await screen.findByTestId('dashboard-kpis')
    await userEvent.click(screen.getByTestId('dashboard-period-7d'))
    await waitFor(() =>
      expect(api.getDashboardSummary).toHaveBeenLastCalledWith(timeframeRange('7d'))
    )
    const before = api.getDashboardSummary.mock.calls.length
    await userEvent.click(screen.getByTestId('dashboard-refresh'))
    await waitFor(() => expect(api.getDashboardSummary.mock.calls.length).toBeGreaterThan(before))
    expect(api.listNotifications.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('revenue chart draws one bucket per series point and toggles to net profit', async () => {
    mount()
    const chart = await screen.findByTestId('revenue-chart')
    expect(within(chart).getByTestId('revenue-bucket-2026-10-01')).toBeInTheDocument()
    expect(within(chart).getByTestId('revenue-bucket-2026-10-02')).toBeInTheDocument()
    expect(chart.querySelector('path')).toBeNull() // no spline paths
    await userEvent.click(within(chart).getByTestId('revenue-chart-mode-profit'))
    expect(within(chart).getByTestId('revenue-chart-mode-profit')).toHaveAttribute(
      'aria-pressed',
      'true'
    )
  })

  it('recent transactions show document numbers + translated status and open the detail page', async () => {
    mount()
    const row = await screen.findByTestId('recent-row-inv-1')
    expect(row).toHaveTextContent('INV-001/2026')
    expect(row).toHaveTextContent('PT Maju')
    expect(row.textContent).not.toContain('nanoid-cust-xyz')
    expect(row).toHaveTextContent('Jatuh Tempo') // posted + past due → overdue badge
    expect(screen.getByTestId('recent-row-bill-1')).toHaveTextContent('Lunas')
    await userEvent.click(row)
    expect(screen.getByTestId('route-probe')).toHaveTextContent('invoiceDetail:inv-1')
  })

  it('shows the notifications panel and opens an entry', async () => {
    mount()
    const panel = await screen.findByTestId('dashboard-notifications')
    expect(panel).toHaveTextContent('1 faktur lewat jatuh tempo')
    expect(panel).toHaveTextContent('lewat 3 hari')
    await userEvent.click(within(panel).getByTestId('notification-entry-inv-9'))
    expect(screen.getByTestId('route-probe')).toHaveTextContent('invoiceDetail:inv-9')
  })

  it('inventory widget uses each item’s own minimum (backend isLow)', async () => {
    mount()
    const widget = await screen.findByTestId('inventory-widget')
    expect(within(widget).getByTestId('inventory-attention-it-1')).toHaveTextContent('min 10')
  })

  it('customize mode removes a widget and resets the layout (persisted)', async () => {
    mount()
    await screen.findByTestId('dashboard-kpis')
    await userEvent.click(screen.getByTestId('dashboard-customize'))
    await userEvent.click(screen.getByTestId('widget-delete-widget-top-customers'))
    expect(screen.queryByTestId('widget-widget-top-customers')).not.toBeInTheDocument()
    const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '[]') as { id: string }[]
    expect(saved.some((w) => w.id === 'widget-top-customers')).toBe(false)
    await userEvent.click(screen.getByText('Kembalikan tata letak'))
    expect(await screen.findByTestId('widget-widget-top-customers')).toBeInTheDocument()
  })

  it('shows a summary failure inline', async () => {
    const api = buildFakeApi()
    api.getDashboardSummary.mockResolvedValue({
      ok: false,
      code: 'X',
      message: 'db locked',
    } as never)
    mount(api)
    expect(await screen.findByTestId('dashboard-error')).toHaveTextContent('db locked')
  })
})
