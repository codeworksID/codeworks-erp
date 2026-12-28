/**
 * Surat jalan & goods receipts (stock moves before the invoice / bill),
 * price lists, sales commission, budgets and purchase requests.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { seedChartOfAccounts } from '../src/main/accounting/service'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { budgetVsActual, createBudget, saveBudgetLines } from '../src/main/budget/service'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import {
  billReceipt,
  createDelivery,
  createReceipt,
  deliverableLines,
  getDelivery,
  getReceipt,
  invoiceDelivery,
  receiveReceipt,
  shipDelivery,
  voidDelivery,
} from '../src/main/fulfilment/service'
import {
  createItem,
  ensureDefaultWarehouse,
  getStockLevel,
  receiveStock,
} from '../src/main/inventory/service'
import { createCustomer, createSupplier } from '../src/main/masters/service'
import {
  assignPriceList,
  assignSalesperson,
  commissionReport,
  payCommission,
  priceFor,
  savePriceList,
  saveSalesperson,
  setPriceListItems,
} from '../src/main/pricing/service'
import {
  approvePurchaseRequest,
  createPurchaseRequest,
  orderPurchaseRequest,
  setAutoApproveLimit,
  submitPurchaseRequest,
} from '../src/main/purchasing/requests'
import {
  createPurchaseOrder,
  getPurchaseOrderLines,
  postVendorBill,
  updatePurchaseOrderStatus,
} from '../src/main/purchasing/service'
import {
  createInvoice,
  createSalesOrder,
  getInvoiceLines,
  postInvoice,
  updateSalesOrderStatus,
  voidInvoice,
} from '../src/main/sales/service'

let wh = ''

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
  wh = ensureDefaultWarehouse().id
})

afterEach(() => {
  flushSync()
  resetAuditWriterForTests()
  closeDb()
})

function balance(code: string): number {
  const row = getDb()
    .prepare(
      `SELECT SUM(CAST(l.debit AS REAL) - CAST(l.credit AS REAL)) AS b
       FROM journal_entry_lines l JOIN chart_of_accounts a ON a.id = l.account_id
       JOIN journal_entries e ON e.id = l.journal_entry_id
       WHERE a.code = ? AND e.deleted_at IS NULL`
    )
    .get(code) as { b: number | null }
  return Math.round(row.b ?? 0)
}

const stock = (itemId: string) => Number(getStockLevel(itemId, wh)?.qty ?? 0)
const now = () => Math.floor(Date.now() / 1000)

function setup() {
  const c = createCustomer({ code: 'C1', name: 'PT Toko', createdByUserId: null })
  const s = createSupplier({ code: 'S1', name: 'PT Pabrik', createdByUserId: null })
  const kopi = createItem({ sku: 'KOPI', name: 'Kopi', sellPrice: '50000', createdByUserId: null })
  const gula = createItem({ sku: 'GULA', name: 'Gula', sellPrice: '20000', createdByUserId: null })
  receiveStock({
    itemId: kopi.id,
    warehouseId: wh,
    qty: '100',
    unitCost: '30000',
    createdByUserId: null,
  })
  receiveStock({
    itemId: gula.id,
    warehouseId: wh,
    qty: '100',
    unitCost: '12000',
    createdByUserId: null,
  })
  return { c, s, kopi, gula }
}

describe('surat jalan', () => {
  it('ships part of an order, invoices it at the order price, cost through 1310', () => {
    const { c, kopi, gula } = setup()
    const so = createSalesOrder({
      customerId: c.id,
      currencyCode: 'IDR',
      lines: [
        { itemId: kopi.id, description: 'Kopi', qty: '10', unitPrice: '55000', taxRate: '0' },
        { itemId: gula.id, description: 'Gula', qty: '5', unitPrice: '21000', taxRate: '0' },
      ],
      createdByUserId: null,
    })
    updateSalesOrderStatus(so.id, 'confirmed')
    const open = deliverableLines(so.id)
    const kopiLine = open.find((l) => l.itemId === kopi.id)
    expect(Number(kopiLine?.remaining)).toBe(10)

    const d1 = createDelivery({
      customerId: c.id,
      salesOrderId: so.id,
      issuedAtUtc: now(),
      driver: 'Budi',
      lines: [{ itemId: kopi.id, qty: '4', orderLineId: kopiLine?.orderLineId }],
    })
    expect(d1.documentNumber).toMatch(/SJ-/)
    shipDelivery(d1.id)
    expect(stock(kopi.id)).toBe(96)
    expect(balance('1310')).toBe(120000)

    // Over-shipping and invoicing the order directly are refused.
    expect(() =>
      createDelivery({
        customerId: c.id,
        salesOrderId: so.id,
        issuedAtUtc: now(),
        lines: [{ itemId: kopi.id, qty: '7', orderLineId: kopiLine?.orderLineId }],
      })
    ).toThrow(/qty_exceeds_order/)
    expect(() =>
      createInvoice({
        customerId: c.id,
        currencyCode: 'IDR',
        salesOrderId: so.id,
        lines: [{ itemId: kopi.id, qty: '1', unitPrice: '1' }],
        createdByUserId: null,
      })
    ).toThrow(/sales_order_has_deliveries/)

    const { invoiceId } = invoiceDelivery({ id: d1.id })
    expect(getDelivery(d1.id).status).toBe('invoiced')
    const line = getInvoiceLines(invoiceId)[0]
    expect([Number(line?.qty), Number(line?.unitPrice)]).toEqual([4, 55000])
    postInvoice({ invoiceId, postedByUserId: null })
    // Stock did not move again; the cost moved from 1310 to HPP.
    expect(stock(kopi.id)).toBe(96)
    expect(balance('1310')).toBe(0)
    expect(balance('5100')).toBe(120000)
    expect(balance('1200')).toBe(220000)

    // Voiding the invoice keeps the goods delivered: back to 1310.
    voidInvoice({ invoiceId, voidedByUserId: null })
    expect(stock(kopi.id)).toBe(96)
    expect(balance('1310')).toBe(120000)
    expect(getDelivery(d1.id).status).toBe('shipped')

    // Cancelling the surat jalan puts the goods back.
    voidDelivery(d1.id)
    expect(stock(kopi.id)).toBe(100)
    expect(balance('1310')).toBe(0)
    expect(Number(deliverableLines(so.id).find((l) => l.itemId === kopi.id)?.remaining)).toBe(10)
  })

  it('a surat jalan without an order is priced from the customer price list', () => {
    const { c, kopi } = setup()
    const list = savePriceList({ name: 'Grosir' })
    setPriceListItems({
      priceListId: list.id,
      items: [
        { itemId: kopi.id, minQty: '1', price: '48000' },
        { itemId: kopi.id, minQty: '12', price: '45000' },
      ],
    })
    assignPriceList({ priceListId: list.id, customerIds: [c.id] })
    expect(Number(priceFor(c.id, kopi.id, '5').price)).toBe(48000)
    expect(priceFor(c.id, kopi.id, '12').source).toBe('priceList')
    expect(Number(priceFor(c.id, kopi.id, '12').price)).toBe(45000)
    expect(priceFor(null, kopi.id, '12')).toEqual({ price: '50000', source: 'item' })

    const d = createDelivery({
      customerId: c.id,
      issuedAtUtc: now(),
      lines: [{ itemId: kopi.id, qty: '12' }],
    })
    shipDelivery(d.id)
    const { invoiceId } = invoiceDelivery({ id: d.id })
    expect(Number(getInvoiceLines(invoiceId)[0]?.unitPrice)).toBe(45000)
  })
})

describe('goods receipt', () => {
  it('receives at the PO price, the bill clears 2150 and books the price difference', () => {
    const { s, kopi } = setup()
    const po = createPurchaseOrder({
      supplierId: s.id,
      currencyCode: 'IDR',
      lines: [
        { itemId: kopi.id, description: 'Kopi', qty: '20', unitPrice: '31000', taxRate: '0' },
      ],
      createdByUserId: null,
    })
    updatePurchaseOrderStatus(po.id, 'sent')
    updatePurchaseOrderStatus(po.id, 'confirmed')
    const poLine = getPurchaseOrderLines(po.id)[0]
    const gr = createReceipt({
      purchaseOrderId: po.id,
      issuedAtUtc: now(),
      supplierRef: 'SJ-PABRIK-77',
      lines: [{ orderLineId: poLine?.id ?? '', qty: '20' }],
    })
    receiveReceipt(gr.id)
    expect(stock(kopi.id)).toBe(120)
    expect(balance('2150')).toBe(-620000)
    expect(Number(getReceipt(gr.id).value)).toBe(620000)

    const { billId } = billReceipt({ id: gr.id })
    // The supplier charged 32,000 instead of 31,000.
    getDb()
      .prepare(
        "UPDATE vendor_bill_lines SET unit_cost = '32000', line_total = '640000' WHERE vendor_bill_id = ?"
      )
      .run(billId)
    getDb()
      .prepare("UPDATE vendor_bills SET subtotal = '640000', total = '640000' WHERE id = ?")
      .run(billId)
    postVendorBill({ billId, postedByUserId: null })
    expect(stock(kopi.id)).toBe(120)
    expect(balance('2150')).toBe(0)
    expect(balance('5300')).toBe(20000)
    expect(balance('2100')).toBe(-640000)
    expect(getReceipt(gr.id).status).toBe('billed')
  })
})

describe('commission', () => {
  it('earned on posted invoices before tax, paid out from cash', () => {
    const { c, gula } = setup()
    const sp = saveSalesperson({ name: 'Andi', commissionRate: '5' })
    assignSalesperson({ salespersonId: sp.id, customerIds: [c.id] })
    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      lines: [{ itemId: gula.id, qty: '10', unitPrice: '20000', taxRate: '11' }],
      createdByUserId: null,
    })
    postInvoice({ invoiceId: inv.id, postedByUserId: null })
    const report = commissionReport({ from: now() - 3600, to: now() + 3600, basis: 'posted' })
    expect(report.rows.find((r) => r.salespersonId === sp.id)).toMatchObject({
      invoiceCount: 1,
      sales: '200000',
      earned: '10000',
      due: '10000',
    })
    expect(
      commissionReport({ from: now() - 3600, to: now() + 3600, basis: 'paid' }).invoices
    ).toHaveLength(0)
    payCommission({
      salespersonId: sp.id,
      amount: '10000',
      paidAtUtc: now(),
      cashAccountCode: '1100',
    })
    expect(balance('5650')).toBe(10000)
    const after = commissionReport({ from: now() - 3600, to: now() + 3600, basis: 'posted' })
    expect(after.rows.find((r) => r.salespersonId === sp.id)?.due).toBe('0')
  })
})

describe('budget', () => {
  it('compares the monthly budget with the ledger', () => {
    const { c, gula } = setup()
    const year = new Date().getFullYear()
    const month = new Date().getMonth() + 1
    const b = createBudget({ year, name: 'Anggaran' })
    const revenue = b.accounts.find((a) => a.code === '4100')
    const months = Array.from({ length: 12 }, () => '1000000')
    saveBudgetLines({
      budgetId: b.id,
      accounts: [{ accountId: revenue?.accountId ?? '', months }],
    })
    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      lines: [{ itemId: gula.id, qty: '30', unitPrice: '20000', taxRate: '0' }],
      createdByUserId: null,
    })
    postInvoice({ invoiceId: inv.id, postedByUserId: null })
    const v = budgetVsActual({ budgetId: b.id, month })
    const row = v.rows.find((r) => r.code === '4100')
    expect(row).toMatchObject({ budgetMonth: '1000000', actualMonth: '600000' })
    expect(row?.budgetYtd).toBe(String(1000000 * month))
    // Next year's budget from this year's actual, +10 %.
    const next = createBudget({
      year: year + 1,
      name: 'Anggaran',
      fromActualYear: year,
      growthPct: '10',
    })
    expect(next.accounts.find((a) => a.code === '4100')?.months[month - 1]).toBe('660000')
  })
})

describe('purchase requests', () => {
  it('submit, approve, then a draft PO', () => {
    const { s, kopi } = setup()
    const pr = createPurchaseRequest({
      note: 'Stok habis',
      lines: [{ itemId: kopi.id, qty: '10', estUnitCost: '30000' }],
    })
    expect(pr.status).toBe('draft')
    expect(Number(pr.estimatedTotal)).toBe(300000)
    expect(submitPurchaseRequest(pr.id).status).toBe('submitted')
    expect(approvePurchaseRequest(pr.id, 'ok').status).toBe('approved')
    const { purchaseOrderId } = orderPurchaseRequest({ id: pr.id, supplierId: s.id })
    const poLine = getPurchaseOrderLines(purchaseOrderId)[0]
    expect([Number(poLine?.qty), Number(poLine?.unitPrice)]).toEqual([10, 30000])

    // Small requests are approved at once under the limit.
    setAutoApproveLimit('500000')
    const small = createPurchaseRequest({ lines: [{ itemId: kopi.id, qty: '1' }] })
    expect(submitPurchaseRequest(small.id).status).toBe('approved')
  })
})
