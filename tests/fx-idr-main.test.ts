/**
 * Foreign-currency → IDR: the rate lookup new documents use, manual rate
 * dates in local time, and the IDR figures main returns on invoices and
 * bills (what the UI displays and the books carry).
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getTrialBalance, seedChartOfAccounts } from '../src/main/accounting/service'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import { handleFxQuote } from '../src/main/fx/handler'
import { findRateToBase, resolveLockedRate, setManualRate } from '../src/main/fx/rates'
import { createItem, ensureDefaultWarehouse } from '../src/main/inventory/service'
import { createCustomer, createSupplier } from '../src/main/masters/service'
import {
  createVendorBill,
  getVendorBill,
  postVendorBill,
  recordPaymentMade,
} from '../src/main/purchasing/service'
import {
  createInvoice,
  getARAgings,
  getInvoice,
  postInvoice,
  recordPayment,
} from '../src/main/sales/service'

function insertRate(base: string, quote: string, rate: string, asOf: number): void {
  getDb()
    .prepare(
      'INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(`${base}${quote}${asOf}`, base, quote, rate, asOf, 'test')
}

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
  ensureDefaultWarehouse()
})

afterEach(() => {
  closeDb()
})

describe('findRateToBase / fx:quote', () => {
  it('returns null (not a throw) when no rate exists, and 1 for IDR', () => {
    expect(findRateToBase('USD')).toBeNull()
    expect(findRateToBase('IDR')?.rate).toBe('1')
    expect(handleFxQuote({ currency: 'usd' })).toMatchObject({
      ok: true,
      currency: 'USD',
      baseCurrency: 'IDR',
      rate: null,
    })
  })

  it('uses the newest row, preferring a newer inverse row over an older direct one', () => {
    insertRate('USD', 'IDR', '15000', 100)
    expect(findRateToBase('USD', 1_000)?.rate).toBe('15000')
    insertRate('IDR', 'USD', '0.0000625', 500) // 1 / 16000
    expect(findRateToBase('USD', 1_000)?.rate).toBe('16000')
    // A rate effective later than the lookup time is ignored.
    insertRate('USD', 'IDR', '17000', 2_000)
    expect(findRateToBase('USD', 1_000)?.rate).toBe('16000')
    expect(resolveLockedRate('USD', null, 1_000)).toBe('16000')
  })

  it('fx:quote reports the rate and when it took effect', () => {
    insertRate('USD', 'IDR', '16250', 1_700_000_000)
    expect(handleFxQuote({ currency: 'USD' })).toMatchObject({
      rate: '16250',
      asOfUtc: 1_700_000_000,
    })
  })
})

describe('setManualRate dates', () => {
  it('a rate dated today applies immediately (local midnight, not 07:00 WIB)', () => {
    const now = new Date()
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    const res = setManualRate({ base: 'USD', quote: 'IDR', rate: '16000', date: today })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const localMidnight =
      new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000
    expect(res.rate.asOfUtc).toBe(localMidnight)
    expect(res.rate.asOfUtc).toBeLessThanOrEqual(Math.floor(Date.now() / 1000))
    expect(findRateToBase('USD')?.rate).toBe('16000')
  })

  it('rejects impossible calendar dates', () => {
    const res = setManualRate({ base: 'USD', quote: 'IDR', rate: '16000', date: '2026-02-30' })
    expect(res).toMatchObject({ ok: false, reason: 'INVALID_DATE' })
  })
})

describe('IDR figures on foreign-currency documents', () => {
  it('a USD invoice reports total, tax and open balance in IDR at the locked rate', () => {
    insertRate('USD', 'IDR', '16000', 0)
    const c = createCustomer({
      code: 'C1',
      name: 'Cust',
      defaultCurrency: 'USD',
      createdByUserId: null,
    })
    const item = createItem({ sku: 'I1', name: 'Item', createdByUserId: null })
    getDb()
      .prepare("UPDATE stock_levels SET qty = '10', avg_cost = '800000' WHERE item_id = ?")
      .run(item.id)
    getDb()
      .prepare(
        "INSERT OR IGNORE INTO stock_levels (item_id, warehouse_id, qty, avg_cost) SELECT ?, id, '10', '800000' FROM warehouses LIMIT 1"
      )
      .run(item.id)

    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'USD',
      lines: [{ itemId: item.id, qty: '2', unitPrice: '100', taxRate: '11' }],
      createdByUserId: null,
    })
    expect(inv).toMatchObject({
      total: '222.0000',
      fxRateLocked: '16000',
      totalBase: '3552000.0000',
      taxAmountBase: '352000.0000',
      balanceDueBase: '3552000.0000',
    })

    postInvoice({ invoiceId: inv.id, postedByUserId: null })
    recordPayment({
      invoiceId: inv.id,
      customerId: c.id,
      amount: '100',
      currencyCode: 'USD',
      paidByUserId: null,
    })
    const after = getInvoice(inv.id)
    expect(after?.balanceDue).toBe('122.0000')
    expect(after?.balanceDueBase).toBe('1952000.0000')
    // The UI figure matches the AR aging and the ledger.
    expect(getARAgings({}).total).toBe('1952000.0000')
    const ar = getTrialBalance({}).rows.find((r) => r.code === '1200')
    expect(ar?.balance).toBe('1952000.0000')
  })

  it('a USD bill reports IDR figures and its explicit rate wins over the table', () => {
    insertRate('USD', 'IDR', '16000', 0)
    const s = createSupplier({
      code: 'S1',
      name: 'Sup',
      defaultCurrency: 'USD',
      createdByUserId: null,
    })
    const item = createItem({ sku: 'I2', name: 'Item 2', createdByUserId: null })
    const bill = createVendorBill({
      supplierId: s.id,
      currencyCode: 'USD',
      fxRateLocked: '15500',
      lines: [{ itemId: item.id, qty: '10', unitCost: '50', taxRate: '11' }],
      createdByUserId: null,
    })
    expect(bill).toMatchObject({
      fxRateLocked: '15500',
      totalBase: '8602500.0000', // 555 × 15500
      taxAmountBase: '852500.0000',
    })
    postVendorBill({ billId: bill.id, postedByUserId: null })
    recordPaymentMade({
      billId: bill.id,
      supplierId: s.id,
      amount: '55',
      currencyCode: 'USD',
      paidByUserId: null,
    })
    expect(getVendorBill(bill.id)?.balanceDueBase).toBe('7750000.0000') // 500 × 15500
  })

  it('IDR documents carry identical base figures', () => {
    const c = createCustomer({
      code: 'C2',
      name: 'Lokal',
      defaultCurrency: 'IDR',
      createdByUserId: null,
    })
    const item = createItem({ sku: 'I3', name: 'Item 3', createdByUserId: null })
    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      lines: [{ itemId: item.id, qty: '1', unitPrice: '1000000', taxRate: '11' }],
      createdByUserId: null,
    })
    expect(inv.totalBase).toBe(inv.total)
    expect(inv.balanceDueBase).toBe(inv.total)
  })
})
