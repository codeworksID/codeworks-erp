/**
 * Shared fixtures for the Sales renderer tests (not a test file itself).
 *
 * `buildSalesApi(overrides)` returns a fake `window.api` with every channel
 * the Sales screens call; `mountWithRouter()` renders a route through the
 * real RouteProvider + RouteView so list → detail navigation, breadcrumbs
 * and the unsaved-changes guard behave as in the app.
 */
import { render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { type RouteKey, RouteProvider, RouteView, useRoute } from '../src/renderer/router'
import type { ErpApi } from '../src/shared/erp-api'

export const CUSTOMERS = [
  {
    id: 'cust-1',
    code: 'CUST-1',
    name: 'Acme',
    email: null,
    phone: null,
    address: 'Jl. Merdeka 1',
    defaultCurrency: 'IDR',
    taxId: null,
    paymentTermsDays: 14,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: 'cust-2',
    code: 'CUST-2',
    name: 'Globex',
    email: null,
    phone: null,
    address: null,
    defaultCurrency: 'USD',
    taxId: null,
    paymentTermsDays: null,
    createdAt: 1,
    updatedAt: 1,
  },
]

export const ITEMS = [
  {
    id: 'item-1',
    sku: 'WIDGET',
    name: 'Widget',
    uom: 'pcs',
    defaultCost: '60000.0000',
    sellPrice: '100000.0000',
    minQty: null,
    isActive: true,
  },
  {
    id: 'item-2',
    sku: 'GADGET',
    name: 'Gadget',
    uom: 'pcs',
    defaultCost: '20000.0000',
    sellPrice: '35000.0000',
    minQty: null,
    isActive: true,
  },
]

const DAY = 86_400
export const NOW_S = Math.floor(Date.now() / 1000)

export function invoice(over: Record<string, unknown> = {}) {
  return {
    id: 'inv-1',
    documentNumber: 'INV-001/2026',
    customerId: 'cust-1',
    customerName: 'Acme',
    salesOrderId: null,
    salesQuoteId: null,
    currencyCode: 'IDR',
    fxRateLockedAt: null,
    fxRateLocked: '1',
    subtotal: '200000.0000',
    taxAmount: '22000.0000',
    total: '222000.0000',
    amountPaid: '0.0000',
    amountCredited: '0.0000',
    balanceDue: '222000.0000',
    status: 'posted',
    issuedAtUtc: NOW_S - 5 * DAY,
    postedAtUtc: NOW_S - 5 * DAY,
    dueAtUtc: NOW_S + 9 * DAY,
    createdAt: NOW_S - 5 * DAY,
    updatedAt: NOW_S - 5 * DAY,
    ...over,
  }
}

export function invoiceLine(over: Record<string, unknown> = {}) {
  return {
    id: 'l1',
    salesInvoiceId: 'inv-1',
    itemId: 'item-1',
    qty: '2.0000',
    unitPrice: '100000.0000',
    lineTotal: '200000.0000',
    taxRate: '11.0000',
    currencyCode: 'IDR',
    fxRateLockedAt: null,
    ...over,
  }
}

export function docLine(over: Record<string, unknown> = {}) {
  return {
    id: 'dl1',
    itemId: 'item-1',
    description: 'Widget',
    qty: '3.0000',
    unitPrice: '95000.0000',
    taxRate: '11.0000',
    lineTotal: '285000.0000',
    ...over,
  }
}

export function quote(over: Record<string, unknown> = {}) {
  return {
    id: 'quote-1',
    documentNumber: 'SQ-001/2026',
    customerId: 'cust-1',
    customerName: 'Acme',
    currencyCode: 'IDR',
    fxRateLockedAt: null,
    subtotal: '285000.0000',
    taxAmount: '31350.0000',
    total: '316350.0000',
    lines: [docLine()],
    status: 'accepted',
    issuedAtUtc: NOW_S - 2 * DAY,
    createdAt: NOW_S - 2 * DAY,
    updatedAt: NOW_S - 2 * DAY,
    ...over,
  }
}

export function order(over: Record<string, unknown> = {}) {
  return {
    ...quote(),
    id: 'order-1',
    documentNumber: 'SO-001/2026',
    status: 'confirmed',
    ...over,
  }
}

export function creditNote(over: Record<string, unknown> = {}) {
  return {
    id: 'cn-1',
    documentNumber: 'CN-001/2026',
    customerId: 'cust-1',
    customerName: 'Acme',
    invoiceId: 'inv-1',
    invoiceDocumentNumber: 'INV-001/2026',
    currencyCode: 'IDR',
    fxRateLocked: '1',
    subtotal: '100000.0000',
    taxAmount: '11000.0000',
    total: '111000.0000',
    totalBase: '111000.0000',
    status: 'draft',
    reason: 'Rusak',
    issuedAtUtc: NOW_S,
    postedAtUtc: null,
    voidedAtUtc: null,
    createdAt: NOW_S,
    updatedAt: NOW_S,
    ...over,
  }
}

export const EMPTY_AGING = {
  asOf: NOW_S,
  baseCurrency: 'IDR',
  buckets: { current: '0', b0_30: '0', b31_60: '0', b61_90: '0', b90Plus: '0' },
  counts: { current: 0, b0_30: 0, b31_60: 0, b61_90: 0, b90Plus: 0 },
  total: '0',
}

type Fn = ReturnType<typeof vi.fn>

/** Fake window.api for the sales screens. Every method is a vi.fn. */
export type FakeSalesApi = ReturnType<typeof buildSalesApi>

export function buildSalesApi(over: Record<string, Fn> = {}) {
  const base = {
    call: vi.fn(async (channel: string) => {
      if (channel === 'delivery:list') return { ok: true, deliveries: [] }
      return { ok: false, code: 'NOT_FOUND', message: `${channel}: not mocked` }
    }),
    listQuotes: vi.fn(async () => ({ ok: true, quotes: [] })),
    listOrders: vi.fn(async () => ({ ok: true, orders: [] })),
    listInvoices: vi.fn(async () => ({ ok: true, invoices: [] })),
    listCreditNotes: vi.fn(async () => ({ ok: true, creditNotes: [] })),
    listCustomers: vi.fn(async () => ({ ok: true, customers: CUSTOMERS })),
    listInventoryItems: vi.fn(async () => ({ ok: true, items: ITEMS })),
    getARAgings: vi.fn(async () => ({ ok: true, aging: EMPTY_AGING })),
    listRecurringInvoices: vi.fn(async () => ({ ok: true, templates: [] })),
    createQuote: vi.fn(async () => ({
      ok: true,
      quote: quote({ id: 'quote-new', status: 'draft' }),
    })),
    updateQuote: vi.fn(async () => ({ ok: true, quote: quote({ status: 'draft' }) })),
    getQuote: vi.fn(async () => ({ ok: true, quote: quote(), lines: [docLine()] })),
    updateQuoteStatus: vi.fn(async () => ({ ok: true, quote: quote() })),
    deleteQuote: vi.fn(async () => ({ ok: true })),
    createOrder: vi.fn(async () => ({
      ok: true,
      order: order({ id: 'order-new', status: 'draft' }),
    })),
    updateSalesOrder: vi.fn(async () => ({ ok: true, order: order({ status: 'draft' }) })),
    getSalesOrder: vi.fn(async () => ({ ok: true, order: order(), lines: [docLine()] })),
    updateOrderStatus: vi.fn(async () => ({ ok: true, order: order() })),
    deleteSalesOrder: vi.fn(async () => ({ ok: true })),
    createInvoice: vi.fn(async () => ({
      ok: true,
      invoice: invoice({ id: 'inv-new', status: 'draft' }),
    })),
    updateInvoice: vi.fn(async () => ({ ok: true, invoice: invoice({ status: 'draft' }) })),
    deleteInvoice: vi.fn(async () => ({ ok: true })),
    getInvoice: vi.fn(async () => ({ ok: true, invoice: invoice(), lines: [invoiceLine()] })),
    postInvoice: vi.fn(async () => ({ ok: true, invoice: invoice() })),
    voidInvoice: vi.fn(async () => ({ ok: true, invoice: invoice({ status: 'void' }) })),
    recordPayment: vi.fn(async () => ({ ok: true, payment: {}, invoice: invoice() })),
    listInvoicePayments: vi.fn(async () => ({ ok: true, payments: [] })),
    voidPayment: vi.fn(async () => ({ ok: true, payment: {}, invoice: invoice() })),
    createCreditNote: vi.fn(async () => ({ ok: true, creditNote: creditNote() })),
    getCreditNote: vi.fn(async () => ({ ok: true, creditNote: creditNote(), lines: [] })),
    postCreditNote: vi.fn(async () => ({ ok: true, creditNote: creditNote({ status: 'posted' }) })),
    voidCreditNote: vi.fn(async () => ({ ok: true, creditNote: creditNote({ status: 'void' }) })),
    getInvoiceReturnableLines: vi.fn(async () => ({
      ok: true,
      lines: [
        {
          itemId: 'item-1',
          itemName: 'Widget',
          unitPrice: '100000.0000',
          taxRate: '11.0000',
          invoicedQty: '2.0000',
          returnedQty: '0.0000',
          returnableQty: '2.0000',
        },
      ],
    })),
    createRecurringInvoice: vi.fn(async () => ({ ok: true, template: {} })),
    updateRecurringInvoice: vi.fn(async () => ({ ok: true, template: {} })),
    deleteRecurringInvoice: vi.fn(async () => ({ ok: true })),
    runDueRecurringInvoices: vi.fn(async () => ({ ok: true, created: [], errors: [] })),
    listAttachments: vi.fn(async () => ({ ok: true, attachments: [] })),
    addAttachment: vi.fn(async () => ({
      ok: false,
      code: 'ATTACHMENT_CANCELLED',
      message: 'cancelled',
    })),
    openAttachment: vi.fn(async () => ({ ok: true })),
    deleteAttachment: vi.fn(async () => ({ ok: true })),
    saveCustomer: vi.fn(async () => ({ ok: true, customer: { ...CUSTOMERS[0], id: 'cust-new' } })),
    createInventoryItem: vi.fn(async () => ({ ok: true, item: { ...ITEMS[0], id: 'item-new' } })),
    getSettings: vi.fn(async () => ({ ok: true, settings: [] })),
    getCompanyProfile: vi.fn(async () => ({
      ok: true,
      profile: { name: '', address: '', phone: '', email: '', npwp: '' },
    })),
    getFxQuote: vi.fn(async () => ({
      ok: true,
      currency: 'USD',
      baseCurrency: 'IDR',
      rate: '16000',
      asOfUtc: NOW_S,
      source: 'manual',
    })),
  }
  return { ...base, ...over } as { [K in keyof typeof base]: Fn } & Record<string, Fn>
}

export function installApi(api: Record<string, unknown> | ErpApi): void {
  ;(window as unknown as { api: unknown }).api = api
}

/** Shows the current route key + exposes navigate for tests. */
export function RouteProbe() {
  const { route, params, navigate } = useRoute()
  return (
    <div>
      <span data-testid="probe-route">{route}</span>
      <span data-testid="probe-params">{JSON.stringify(params)}</span>
      <button type="button" data-testid="probe-go-dashboard" onClick={() => navigate('dashboard')}>
        go
      </button>
    </div>
  )
}

export function Providers({
  children,
  locale = 'en',
}: {
  children: ReactNode
  locale?: 'en' | 'id'
}) {
  return (
    <LocaleProvider initialLocale={locale}>
      <ToastRoot>{children}</ToastRoot>
    </LocaleProvider>
  )
}

/** Render `route` through the real router (RouteView renders the page component). */
export function mountRoute(
  api: FakeSalesApi,
  route: RouteKey,
  params: Record<string, string> = {},
  locale: 'en' | 'id' = 'en'
) {
  installApi(api)
  window.localStorage.clear()
  return render(
    <Providers locale={locale}>
      <RouteProvider initialRoute={route} initialParams={params}>
        <RouteProbe />
        <RouteView isAdmin />
      </RouteProvider>
    </Providers>
  )
}
