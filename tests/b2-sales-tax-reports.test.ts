/**
 * B2 — sales / purchasing reports and the PPN summary (the Coretax
 * e-Faktur export is covered by efaktur-coretax.test.ts).
 * Documents are created through the real sales / purchasing services.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { seedChartOfAccounts } from '../src/main/accounting/service'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import { createItem, ensureDefaultWarehouse, receiveStock } from '../src/main/inventory/service'
import { handleReportsPpnSummary, handleReportsSalesByCustomer } from '../src/main/ipc/b2-handler'
import { createCustomer, createSupplier } from '../src/main/masters/service'
import { createVendorBill, postVendorBill } from '../src/main/purchasing/service'
import {
  getPpnSummary,
  getPurchasesBySupplier,
  getSalesByCustomer,
  getSalesByItem,
  getSalesByPeriod,
} from '../src/main/reports/business'
import { createInvoice, postInvoice, voidInvoice } from '../src/main/sales/service'
import { validateIpcResponse } from '../src/shared/ipc'

const DAY = 86_400
let now = 0
let range = { from: 0, to: 0 }
let tmp = ''

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
  getDb()
    .prepare(
      "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES ('fx', 'USD', 'IDR', '16000', 0, 'test')"
    )
    .run()
  ensureDefaultWarehouse()
  now = Math.floor(Date.now() / 1000)
  range = { from: now - DAY, to: now + DAY }
  tmp = mkdtempSync(join(tmpdir(), 'erp-b2-'))
})

afterEach(() => {
  flushSync()
  resetAuditWriterForTests()
  closeDb()
  rmSync(tmp, { recursive: true, force: true })
})

function stocked(sku: string, cost: string) {
  const item = createItem({ sku, name: `Barang ${sku}`, defaultCost: cost, createdByUserId: null })
  receiveStock({
    itemId: item.id,
    warehouseId: ensureDefaultWarehouse().id,
    qty: '100',
    unitCost: cost,
    createdByUserId: null,
  })
  return item
}

function seedSales() {
  const a = createCustomer({
    code: 'C-A',
    name: 'PT Alpha',
    taxId: '01.234.567.8-901.000',
    address: 'Jl. Merdeka 1\nJakarta',
    createdByUserId: null,
  })
  const b = createCustomer({
    code: 'C-B',
    name: '=Beta',
    defaultCurrency: 'USD',
    createdByUserId: null,
  })
  const x = stocked('X', '600')
  const y = stocked('Y', '1000')
  const inv1 = createInvoice({
    customerId: a.id,
    currencyCode: 'IDR',
    lines: [
      { itemId: x.id, qty: '2', unitPrice: '1000', taxRate: '11' },
      { itemId: y.id, qty: '1', unitPrice: '3000', taxRate: '11' },
    ],
    createdByUserId: null,
  })
  postInvoice({ invoiceId: inv1.id, postedByUserId: null })
  const inv2 = createInvoice({
    customerId: b.id,
    currencyCode: 'USD',
    fxRateLocked: '16000',
    lines: [{ itemId: x.id, qty: '1', unitPrice: '1', taxRate: '11' }],
    createdByUserId: null,
  })
  postInvoice({ invoiceId: inv2.id, postedByUserId: null })
  // Draft and void invoices are excluded.
  createInvoice({
    customerId: a.id,
    currencyCode: 'IDR',
    lines: [{ itemId: x.id, qty: '9', unitPrice: '1000' }],
    createdByUserId: null,
  })
  const v = createInvoice({
    customerId: a.id,
    currencyCode: 'IDR',
    lines: [{ itemId: x.id, qty: '5', unitPrice: '1000', taxRate: '11' }],
    createdByUserId: null,
  })
  postInvoice({ invoiceId: v.id, postedByUserId: null })
  voidInvoice({ invoiceId: v.id, voidedByUserId: null })
  return { a, b, x, y, inv1, inv2 }
}

describe('sales reports', () => {
  it('salesByCustomer: base-currency DPP / tax / total, posted only', () => {
    const { a, b } = seedSales()
    const r = getSalesByCustomer(range)
    const ra = r.rows.find((x) => x.partyId === a.id)
    expect(ra).toMatchObject({
      documentCount: 1,
      subtotal: '5000.0000',
      tax: '550.0000',
      total: '5550.0000',
      net: '5000.0000',
    })
    const rb = r.rows.find((x) => x.partyId === b.id)
    // USD 1 + 11% at 16,000 → DPP 16,000; PPN 0.11 USD → 1,760.
    expect(rb).toMatchObject({ subtotal: '16000.0000', tax: '1760.0000', total: '17760.0000' })
    expect(r.totals.documentCount).toBe(2)
    expect(
      validateIpcResponse('reports:salesByCustomer', handleReportsSalesByCustomer(range)).ok
    ).toBe(true)
  })

  it('salesByItem: qty, revenue, COGS at actual issue cost, margin', () => {
    const { x, y } = seedSales()
    const r = getSalesByItem(range)
    const rx = r.rows.find((i) => i.itemId === x.id)
    // X: 2 × 1000 IDR + 1 × 1 USD (16,000) = 18,000 revenue; COGS 3 × 600.
    expect(rx).toMatchObject({
      qty: '3.0000',
      revenue: '18000.0000',
      cogs: '1800.0000',
      margin: '16200.0000',
    })
    expect(rx?.marginPct).toBe('90.00')
    const ry = r.rows.find((i) => i.itemId === y.id)
    expect(ry).toMatchObject({ qty: '1.0000', revenue: '3000.0000', cogs: '1000.0000' })
    expect(r.totals.revenue).toBe('21000.0000')
  })

  it('salesByPeriod: day buckets with zero-filled empty days', () => {
    seedSales()
    const r = getSalesByPeriod({ ...range, granularity: 'day' })
    expect(r.rows.length).toBeGreaterThanOrEqual(2)
    const total = r.rows.reduce((s, row) => s + row.invoiceCount, 0)
    expect(total).toBe(2)
    expect(r.rows.some((row) => row.invoiceCount === 0)).toBe(true)
  })

  it('purchasesBySupplier', () => {
    const s = createSupplier({ code: 'S-1', name: 'CV Pemasok', createdByUserId: null })
    const item = createItem({ sku: 'P', name: 'P', createdByUserId: null })
    const bill = createVendorBill({
      supplierId: s.id,
      currencyCode: 'IDR',
      lines: [{ itemId: item.id, qty: '10', unitCost: '500', taxRate: '11' }],
      createdByUserId: null,
    })
    postVendorBill({ billId: bill.id, postedByUserId: null })
    const r = getPurchasesBySupplier(range)
    expect(r.rows).toEqual([
      expect.objectContaining({
        partyId: s.id,
        subtotal: '5000.0000',
        tax: '550.0000',
        documentCount: 1,
      }),
    ])
  })
})

describe('PPN', () => {
  it('ppnSummary: keluaran vs masukan per month and document lists', () => {
    const { inv1 } = seedSales()
    const s = createSupplier({ code: 'S-1', name: 'CV Pemasok', createdByUserId: null })
    const item = createItem({ sku: 'P', name: 'P', createdByUserId: null })
    const bill = createVendorBill({
      supplierId: s.id,
      currencyCode: 'IDR',
      lines: [{ itemId: item.id, qty: '10', unitCost: '500', taxRate: '11' }],
      createdByUserId: null,
    })
    postVendorBill({ billId: bill.id, postedByUserId: null })
    const r = getPpnSummary(range)
    expect(r.totals.ppnKeluaran).toBe('2310.0000')
    expect(r.totals.ppnMasukan).toBe('550.0000')
    expect(r.totals.net).toBe('1760.0000')
    expect(r.totals.status).toBe('payable')
    expect(r.invoices).toHaveLength(2)
    expect(r.invoices.find((i) => i.id === inv1.id)).toMatchObject({
      npwp: '01.234.567.8-901.000',
      dpp: '5000.0000',
      ppn: '550.0000',
    })
    expect(r.bills).toHaveLength(1)
    expect(validateIpcResponse('reports:ppnSummary', handleReportsPpnSummary(range)).ok).toBe(true)
  })
})
