/**
 * Shared fixtures for the purchasing renderer tests (not a test file).
 *
 * `buildPurchasingApi(overrides)` returns a fake `window.api` covering
 * every channel the purchasing list, forms and detail pages call.
 * `mountRoute(route, params)` renders the real RouteView inside a
 * RouteProvider so row clicks / saves that navigate land on the actual
 * detail page; `RouteProbe` exposes the current route for assertions.
 */
import { render } from '@testing-library/react'
import { vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { type RouteKey, RouteProvider, RouteView, useRoute } from '../src/renderer/router'
import type { ErpApi } from '../src/shared/erp-api'

export const SUPPLIERS = [
  {
    id: 'sup-1',
    code: 'SUP-1',
    name: 'Toko Sumber Jaya',
    email: null,
    phone: null,
    address: null,
    defaultCurrency: 'IDR',
    taxId: null,
    paymentTermsDays: null,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: 'sup-2',
    code: 'SUP-2',
    name: 'Acme Global',
    email: null,
    phone: null,
    address: null,
    defaultCurrency: 'USD',
    taxId: null,
    paymentTermsDays: 14,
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
    defaultCost: '1500.0000',
    sellPrice: '2500.0000',
    minQty: null,
    isActive: true,
  },
  {
    id: 'item-2',
    sku: 'BOLT',
    name: 'Baut',
    uom: 'pcs',
    defaultCost: '200.0000',
    sellPrice: '300.0000',
    minQty: null,
    isActive: true,
  },
]

export const ACCOUNTS = [
  {
    id: 'acc-1110',
    code: '1110',
    name: 'Bank',
    type: 'asset',
    parentId: null,
    isActive: true,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: 'acc-5100',
    code: '5100',
    name: 'Harga Pokok Penjualan',
    type: 'expense',
    parentId: null,
    isActive: true,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: 'acc-5900',
    code: '5900',
    name: 'Beban Lain-lain',
    type: 'expense',
    parentId: null,
    isActive: true,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: 'acc-9900',
    code: '9900',
    name: 'Akun Nonaktif',
    type: 'expense',
    parentId: null,
    isActive: false,
    createdAt: 1,
    updatedAt: 1,
  },
]

export function makePo(over: Record<string, unknown> = {}) {
  return {
    id: 'po-1',
    documentNumber: 'PO-001/2026',
    supplierId: 'sup-1',
    supplierName: 'Toko Sumber Jaya',
    currencyCode: 'IDR',
    fxRateLockedAt: null,
    subtotal: '1500000.0000',
    taxAmount: '165000.0000',
    total: '1665000.0000',
    status: 'draft',
    issuedAtUtc: 1_780_000_000,
    createdAt: 1_780_000_000,
    updatedAt: 1_780_000_000,
    lines: [
      {
        id: 'pol-1',
        itemId: 'item-1',
        description: 'Widget',
        qty: '1000.0000',
        unitPrice: '1500.0000',
        taxRate: '11',
        lineTotal: '1665000.0000',
      },
    ],
    ...over,
  }
}

export function makeBill(over: Record<string, unknown> = {}) {
  return {
    id: 'bill-1',
    documentNumber: 'BILL-001/2026',
    supplierId: 'sup-1',
    supplierName: 'Toko Sumber Jaya',
    purchaseOrderId: null,
    currencyCode: 'IDR',
    fxRateLockedAt: null,
    fxRateLocked: '1',
    subtotal: '1500000.0000',
    taxAmount: '165000.0000',
    total: '1665000.0000',
    amountPaid: '0.0000',
    amountDebited: '0.0000',
    balanceDue: '1665000.0000',
    totalBase: '1665000.0000',
    taxAmountBase: '165000.0000',
    balanceDueBase: '1665000.0000',
    status: 'posted',
    issuedAtUtc: 1_780_000_000,
    postedAtUtc: 1_780_000_000,
    dueAtUtc: 4_000_000_000,
    voidedAtUtc: null,
    createdAt: 1_780_000_000,
    updatedAt: 1_780_000_000,
    ...over,
  }
}

export function makeBillLine(over: Record<string, unknown> = {}) {
  return {
    id: 'bl-1',
    vendorBillId: 'bill-1',
    itemId: 'item-1',
    qty: '1000.0000',
    unitCost: '1500.0000',
    lineTotal: '1665000.0000',
    taxRate: '11',
    currencyCode: 'IDR',
    fxRateLockedAt: null,
    ...over,
  }
}

export function makeDebitNote(over: Record<string, unknown> = {}) {
  return {
    id: 'dn-1',
    documentNumber: 'DN-001/2026',
    supplierId: 'sup-1',
    supplierName: 'Toko Sumber Jaya',
    billId: 'bill-1',
    billDocumentNumber: 'BILL-001/2026',
    currencyCode: 'IDR',
    fxRateLocked: '1',
    subtotal: '15000.0000',
    taxAmount: '1650.0000',
    total: '16650.0000',
    totalBase: '16650.0000',
    status: 'draft',
    reason: 'Rusak',
    issuedAtUtc: 1_780_000_000,
    postedAtUtc: null,
    voidedAtUtc: null,
    createdAt: 1_780_000_000,
    updatedAt: 1_780_000_000,
    ...over,
  }
}

type Fn = ReturnType<typeof vi.fn>

export function buildPurchasingApi(over: Record<string, Fn> = {}) {
  const api = {
    listPurchaseOrders: vi.fn(async () => ({ ok: true, purchaseOrders: [] })),
    listVendorBills: vi.fn(async () => ({ ok: true, vendorBills: [] })),
    listDebitNotes: vi.fn(async () => ({ ok: true, debitNotes: [] })),
    listSuppliers: vi.fn(async () => ({ ok: true, suppliers: SUPPLIERS })),
    listInventoryItems: vi.fn(async () => ({ ok: true, items: ITEMS })),
    listAccounts: vi.fn(async () => ({ ok: true, accounts: ACCOUNTS })),
    call: vi.fn(async (channel: string) => {
      if (channel === 'receipts:list') return { ok: true, receipts: [] }
      if (channel === 'landedCosts:list') return { ok: true, landedCosts: [] }
      return { ok: false, code: 'NOT_FOUND', message: `${channel}: not mocked` }
    }),
    getAPAgings: vi.fn(async () => ({
      ok: true,
      aging: {
        asOf: 1,
        baseCurrency: 'IDR',
        buckets: { current: '0', b0_30: '0', b31_60: '0', b61_90: '0', b90Plus: '0' },
        counts: { current: 0, b0_30: 0, b31_60: 0, b61_90: 0, b90Plus: 0 },
        total: '0',
      },
    })),
    createPurchaseOrder: vi.fn(async () => ({ ok: true, purchaseOrder: makePo({ id: 'po-new' }) })),
    updatePurchaseOrder: vi.fn(async () => ({ ok: true, purchaseOrder: makePo() })),
    updatePurchaseOrderStatus: vi.fn(async () => ({ ok: true, purchaseOrder: makePo() })),
    deletePurchaseOrder: vi.fn(async () => ({ ok: true })),
    getPurchaseOrder: vi.fn(async () => ({
      ok: true,
      purchaseOrder: makePo(),
      lines: makePo().lines,
    })),
    createVendorBill: vi.fn(async () => ({
      ok: true,
      vendorBill: makeBill({ id: 'bill-new', status: 'draft' }),
    })),
    updateVendorBill: vi.fn(async () => ({ ok: true, vendorBill: makeBill({ status: 'draft' }) })),
    deleteVendorBill: vi.fn(async () => ({ ok: true })),
    getVendorBill: vi.fn(async () => ({
      ok: true,
      vendorBill: makeBill(),
      lines: [makeBillLine()],
    })),
    postVendorBill: vi.fn(async () => ({ ok: true, vendorBill: makeBill() })),
    voidVendorBill: vi.fn(async () => ({ ok: true, vendorBill: makeBill({ status: 'void' }) })),
    recordPaymentMade: vi.fn(async () => ({ ok: true, payment: {}, vendorBill: makeBill() })),
    listBillPayments: vi.fn(async () => ({ ok: true, payments: [] })),
    voidPaymentMade: vi.fn(async () => ({ ok: true, payment: {}, vendorBill: makeBill() })),
    getBillReturnableLines: vi.fn(async () => ({
      ok: true,
      lines: [
        {
          itemId: 'item-1',
          itemName: 'Widget',
          unitCost: '1500.0000',
          taxRate: '11',
          billedQty: '1000.0000',
          returnedQty: '0.0000',
          returnableQty: '1000.0000',
        },
      ],
    })),
    createDebitNote: vi.fn(async () => ({ ok: true, debitNote: makeDebitNote({ id: 'dn-new' }) })),
    getDebitNote: vi.fn(async () => ({
      ok: true,
      debitNote: makeDebitNote(),
      lines: [
        {
          id: 'dnl-1',
          debitNoteId: 'dn-1',
          itemId: 'item-1',
          description: 'Widget',
          qty: '10.0000',
          unitCost: '1500.0000',
          taxRate: '11',
          lineSubtotal: '15000.0000',
          lineTax: '1650.0000',
          restock: true,
        },
      ],
    })),
    postDebitNote: vi.fn(async () => ({
      ok: true,
      debitNote: makeDebitNote({ status: 'posted' }),
    })),
    voidDebitNote: vi.fn(async () => ({ ok: true, debitNote: makeDebitNote({ status: 'void' }) })),
    listAttachments: vi.fn(async () => ({ ok: true, attachments: [] })),
    peekSequence: vi.fn(async () => ({ ok: true, code: 'PO-099/2026' })),
    getFxQuote: vi.fn(async () => ({ ok: true, rate: '16000', asOfUtc: 1 })),
    saveSupplier: vi.fn(),
    createInventoryItem: vi.fn(),
  }
  return { ...api, ...over } as Record<keyof typeof api, Fn>
}

export function RouteProbe() {
  const { route, params } = useRoute()
  return (
    <span hidden data-testid="route-probe">
      {route}:{params.id ?? ''}
    </span>
  )
}

export function mountRoute(
  api: Record<string, unknown>,
  route: RouteKey,
  params: Record<string, string> = {},
  locale: 'id' | 'en' = 'id'
) {
  ;(window as Window & { api?: ErpApi }).api = api as unknown as ErpApi
  return render(
    <LocaleProvider initialLocale={locale}>
      <ToastRoot>
        <RouteProvider initialRoute={route} initialParams={params}>
          <RouteView isAdmin />
          <RouteProbe />
        </RouteProvider>
      </ToastRoot>
    </LocaleProvider>
  )
}
