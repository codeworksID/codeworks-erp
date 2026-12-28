/**
 * Business-logic remediation tests (agent C): GL wiring, FX to base,
 * payment guards, voids, journal integrity + period lock, atomicity,
 * mixed-currency balances / trial balance, request validation, masters
 * guards, trash restore, aging as-of + `current`, document linkage +
 * numbering, and document-level PPN.
 */
import { resolve } from 'node:path'
import Decimal from 'decimal.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  closePeriod,
  getAccountBalance,
  getAPAgingsFromJournal,
  getARAgingsFromJournal,
  getTrialBalance,
  postJournalEntry,
  seedChartOfAccounts,
  updateJournalEntry,
} from '../src/main/accounting/service'
import { computeDocumentTotals, money } from '../src/main/accounting/tax'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import {
  createItem,
  ensureDefaultWarehouse,
  getStockLevel,
  receiveStock,
  softDeleteItem,
  updateItem,
} from '../src/main/inventory/service'
import {
  handleAccountingPostJournalEntry,
  handleAccountingUpdateJournalEntry,
} from '../src/main/ipc/accounting-handler'
import { createCustomer, createSupplier, softDeleteCustomer } from '../src/main/masters/service'
import { createDebitNote, postDebitNote } from '../src/main/purchasing/debit-notes'
import {
  createPurchaseOrder,
  createVendorBill,
  deletePurchaseOrder,
  getAPAgings,
  listPurchaseOrders,
  postVendorBill,
  recordPaymentMade,
  updatePurchaseOrder,
  updatePurchaseOrderStatus,
  voidPaymentMade,
  voidVendorBill,
} from '../src/main/purchasing/service'
import { createCreditNote, postCreditNote } from '../src/main/sales/credit-notes'
import {
  createInvoice,
  createQuote,
  createSalesOrder,
  getARAgings,
  getInvoice,
  listQuotes,
  postInvoice,
  recordPayment,
  updateQuoteStatus,
  updateSalesOrderStatus,
  voidInvoice,
  voidPayment,
} from '../src/main/sales/service'
import { allocateSequence, peekSequence, updateSequence } from '../src/main/sequences/service'
import { listDeletedRecords, restoreDeletedRecord } from '../src/main/trash/service'
import {
  inventoryReceiveStockRequestSchema,
  salesCreateInvoiceRequestSchema,
  salesRecordPaymentRequestSchema,
} from '../src/shared/ipc'

const DAY = 86_400

function db() {
  return getDb()
}

function journalFor(refType: string, refId: string) {
  return db()
    .prepare(
      `SELECT a.code, l.debit, l.credit, l.currency_code, l.fx_rate_locked, l.original_currency_code, l.original_amount
       FROM journal_entry_lines l
       JOIN journal_entries e ON e.id = l.journal_entry_id
       JOIN chart_of_accounts a ON a.id = l.account_id
       WHERE e.ref_type = ? AND e.ref_id = ? ORDER BY a.code`
    )
    .all(refType, refId) as Array<{
    code: string
    debit: string
    credit: string
    currency_code: string
    fx_rate_locked: string
    original_currency_code: string | null
    original_amount: string | null
  }>
}

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
  getDb()
    .prepare(
      "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES ('fx', 'USD', 'IDR', '15800', 0, 'test')"
    )
    .run()
  ensureDefaultWarehouse()
})

afterEach(() => {
  flushSync()
  resetAuditWriterForTests()
  closeDb()
})

function customer(code = 'C-1', currency = 'IDR') {
  return createCustomer({ code, name: code, defaultCurrency: currency, createdByUserId: null })
}
function supplier(code = 'S-1', currency = 'IDR') {
  return createSupplier({ code, name: code, defaultCurrency: currency, createdByUserId: null })
}
function stockedItem(sku: string, qty = '100', cost = '1000') {
  const item = createItem({ sku, name: sku, defaultCost: cost, createdByUserId: null })
  receiveStock({
    itemId: item.id,
    warehouseId: ensureDefaultWarehouse().id,
    qty,
    unitCost: cost,
    createdByUserId: null,
  })
  return item
}

// ── 1. GL wiring ──────────────────────────────────────────────────────────

describe('GL wiring', () => {
  it('invoice post: Dr AR / Cr Revenue (subtotal) / Cr PPN Keluaran + Dr COGS / Cr Inventory at issue cost', () => {
    const c = customer()
    const item = stockedItem('GL-1', '10', '1500')
    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      lines: [{ itemId: item.id, qty: '2', unitPrice: '10000', taxRate: '11' }],
      createdByUserId: null,
    })
    postInvoice({ invoiceId: inv.id, postedByUserId: null })
    const lines = journalFor('sales_invoice', inv.id)
    const byCode = Object.fromEntries(lines.map((l) => [l.code, l]))
    expect(byCode['1200']?.debit).toBe('22200.0000')
    expect(byCode['4100']?.credit).toBe('20000.0000')
    expect(byCode['2200']?.credit).toBe('2200.0000')
    expect(byCode['5100']?.debit).toBe('3000.0000')
    expect(byCode['1300']?.credit).toBe('3000.0000')
    expect(getTrialBalance({}).isBalanced).toBe(true)
  })

  it('vendor bill post in USD: inventory + journal in IDR at the locked rate, original amounts kept', () => {
    const s = supplier('S-USD', 'USD')
    const item = createItem({ sku: 'FX-1', name: 'fx', createdByUserId: null })
    const bill = createVendorBill({
      supplierId: s.id,
      currencyCode: 'USD',
      fxRateLocked: '16000',
      lines: [{ itemId: item.id, qty: '2', unitCost: '10', taxRate: '11' }],
      createdByUserId: null,
    })
    postVendorBill({ billId: bill.id, postedByUserId: null })
    expect(getStockLevel(item.id, ensureDefaultWarehouse().id)?.avgCost).toBe('160000.0000')
    const byCode = Object.fromEntries(journalFor('vendor_bill', bill.id).map((l) => [l.code, l]))
    expect(byCode['1300']?.debit).toBe('320000.0000')
    expect(byCode['1400']?.debit).toBe('35200.0000') // 2.20 USD tax × 16000
    expect(byCode['2100']?.credit).toBe('355200.0000')
    expect(byCode['2100']?.currency_code).toBe('IDR')
    expect(byCode['2100']?.original_currency_code).toBe('USD')
    expect(byCode['2100']?.original_amount).toBe('22.2000')
  })

  it('payments post Dr Cash/Bank / Cr AR and Dr AP / Cr Cash; sales + journal AR/AP aging agree', () => {
    const c = customer('C-AG', 'USD')
    const item = stockedItem('AG-1', '100', '1000')
    const now = Math.floor(Date.now() / 1000)
    const invs = [-10, -45, 5].map((d) => {
      const inv = createInvoice({
        customerId: c.id,
        currencyCode: 'USD',
        lines: [{ itemId: item.id, qty: '1', unitPrice: '33.33', taxRate: '11' }],
        dueAtUtc: now + d * DAY,
        createdByUserId: null,
      })
      postInvoice({ invoiceId: inv.id, postedByUserId: null })
      return inv
    })
    const payment = recordPayment({
      customerId: c.id,
      invoiceId: (invs[0] as { id: string }).id,
      amount: '10.01',
      currencyCode: 'USD',
      method: 'bank',
      paidByUserId: null,
    })
    const pay = Object.fromEntries(
      journalFor('payment_received', payment.id).map((l) => [l.code, l])
    )
    expect(pay['1110']?.debit).toBe('158158.0000') // bank, 10.01 × 15800
    expect(pay['1200']?.credit).toBe('158158.0000')
    const asOf = now + 60
    const sales = getARAgings({ asOf })
    const gl = getARAgingsFromJournal({ asOf })
    expect(gl.buckets).toEqual(sales.buckets)
    expect(gl.total).toBe(sales.total)
    expect(sales.counts.current).toBe(1)

    const s = supplier('S-AG', 'USD')
    const bill = createVendorBill({
      supplierId: s.id,
      currencyCode: 'USD',
      lines: [{ itemId: item.id, qty: '3', unitCost: '7.77', taxRate: '11' }],
      dueAtUtc: now - 40 * DAY,
      createdByUserId: null,
    })
    postVendorBill({ billId: bill.id, postedByUserId: null })
    recordPaymentMade({
      supplierId: s.id,
      billId: bill.id,
      amount: '5',
      currencyCode: 'USD',
      method: 'cash',
      paidByUserId: null,
    })
    expect(getAPAgingsFromJournal({ asOf }).buckets).toEqual(getAPAgings({ asOf }).buckets)
    expect(getTrialBalance({}).isBalanced).toBe(true)
  })

  it('final payment clears AR exactly in base even with a non-terminating rate', () => {
    const c = customer('C-R', 'USD')
    const item = stockedItem('R-1')
    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'USD',
      fxRateLocked: '15873.33333',
      lines: [{ itemId: item.id, qty: '3', unitPrice: '3.33' }],
      createdByUserId: null,
    })
    postInvoice({ invoiceId: inv.id, postedByUserId: null })
    for (const amount of ['3.33', '3.33', '3.33']) {
      recordPayment({
        customerId: c.id,
        invoiceId: inv.id,
        amount,
        currencyCode: 'USD',
        paidByUserId: null,
      })
    }
    const ar = db().prepare("SELECT id FROM chart_of_accounts WHERE code = '1200'").get() as {
      id: string
    }
    expect(getAccountBalance(ar.id, { asOf: Math.floor(Date.now() / 1000) + 10 })).toBe('0.0000')
    expect(getInvoice(inv.id)?.status).toBe('paid')
  })
})

// ── 2/3. FX + payment guards ───────────────────────────────────────────────

describe('FX + payment guards', () => {
  it('rejects a foreign-currency document with no available rate', () => {
    db().prepare('DELETE FROM fx_rates').run()
    const c = customer('C-NR', 'USD')
    const item = stockedItem('NR-1')
    expect(() =>
      createInvoice({
        customerId: c.id,
        currencyCode: 'USD',
        lines: [{ itemId: item.id, qty: '1', unitPrice: '1' }],
        createdByUserId: null,
      })
    ).toThrow(/fx_rate_missing/)
  })

  it('payment currency and customer must match the invoice', () => {
    const c = customer()
    const other = customer('C-2')
    const item = stockedItem('PG-1')
    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      lines: [{ itemId: item.id, qty: '1', unitPrice: '100' }],
      createdByUserId: null,
    })
    postInvoice({ invoiceId: inv.id, postedByUserId: null })
    expect(() =>
      recordPayment({
        customerId: c.id,
        invoiceId: inv.id,
        amount: '10',
        currencyCode: 'USD',
        paidByUserId: null,
      })
    ).toThrow(/payment_currency_mismatch/)
    expect(() =>
      recordPayment({
        customerId: other.id,
        invoiceId: inv.id,
        amount: '10',
        currencyCode: 'IDR',
        paidByUserId: null,
      })
    ).toThrow(/payment_customer_mismatch/)
  })
})

// ── 4. Voids ────────────────────────────────────────────────────────────────

describe('voids', () => {
  it('invoice with payments cannot be voided until the payment is voided; restock at original cost', () => {
    const c = customer()
    const item = stockedItem('V-1', '10', '1000')
    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      lines: [{ itemId: item.id, qty: '4', unitPrice: '5000' }],
      createdByUserId: null,
    })
    postInvoice({ invoiceId: inv.id, postedByUserId: null })
    // A later receipt changes the moving average to (6×1000 + 6×4000)/12 = 2500.
    receiveStock({
      itemId: item.id,
      warehouseId: ensureDefaultWarehouse().id,
      qty: '6',
      unitCost: '4000',
      createdByUserId: null,
    })
    const pay = recordPayment({
      customerId: c.id,
      invoiceId: inv.id,
      amount: '1000',
      currencyCode: 'IDR',
      paidByUserId: null,
    })
    expect(() => voidInvoice({ invoiceId: inv.id, voidedByUserId: null })).toThrow(
      /invoice_has_payments/
    )
    voidPayment({ paymentId: pay.id, voidedByUserId: null })
    expect(getInvoice(inv.id)?.amountPaid).toBe('0.0000')
    softDeleteItem(item.id) // void must still work for a since-deleted item
    voidInvoice({ invoiceId: inv.id, voidedByUserId: null })
    const level = getStockLevel(item.id, ensureDefaultWarehouse().id)
    expect(level?.qty).toBe('16.0000')
    // (12×2500 + 4×1000)/16 = 2125 — restocked at the ORIGINAL 1000.
    expect(level?.avgCost).toBe('2125.0000')
    expect(getTrialBalance({}).isBalanced).toBe(true)
    const ar = db().prepare("SELECT id FROM chart_of_accounts WHERE code = '1200'").get() as {
      id: string
    }
    expect(getAccountBalance(ar.id, { asOf: Math.floor(Date.now() / 1000) + 10 })).toBe('0.0000')
  })

  it('bill void reverses at original cost and recomputes the average', () => {
    const s = supplier()
    const item = stockedItem('BV-1', '10', '1000')
    const bill = createVendorBill({
      supplierId: s.id,
      currencyCode: 'IDR',
      lines: [{ itemId: item.id, qty: '10', unitCost: '3000' }],
      createdByUserId: null,
    })
    postVendorBill({ billId: bill.id, postedByUserId: null })
    expect(getStockLevel(item.id, ensureDefaultWarehouse().id)?.avgCost).toBe('2000.0000')
    const pay = recordPaymentMade({
      supplierId: s.id,
      billId: bill.id,
      amount: '100',
      currencyCode: 'IDR',
      paidByUserId: null,
    })
    expect(() => voidVendorBill({ billId: bill.id, voidedByUserId: null })).toThrow(
      /vendor_bill_has_payments/
    )
    voidPaymentMade({ paymentId: pay.id, voidedByUserId: null })
    voidVendorBill({ billId: bill.id, voidedByUserId: null })
    const level = getStockLevel(item.id, ensureDefaultWarehouse().id)
    expect(level?.qty).toBe('10.0000')
    expect(level?.avgCost).toBe('1000.0000')
    expect(getTrialBalance({}).isBalanced).toBe(true)
  })
})

// ── 5. Journal integrity + period lock ─────────────────────────────────────

describe('journal integrity + period lock', () => {
  function accounts() {
    const get = (code: string) =>
      (db().prepare('SELECT id FROM chart_of_accounts WHERE code = ?').get(code) as { id: string })
        .id
    return { cash: get('1100'), rev: get('4100') }
  }

  it('system entries are immutable; manual endpoint refuses system ref types', () => {
    const c = customer()
    const item = stockedItem('J-1')
    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      lines: [{ itemId: item.id, qty: '1', unitPrice: '100' }],
      createdByUserId: null,
    })
    postInvoice({ invoiceId: inv.id, postedByUserId: null })
    const entry = db()
      .prepare("SELECT id FROM journal_entries WHERE ref_type = 'sales_invoice'")
      .get() as { id: string }
    const { cash, rev } = accounts()
    const lines = [
      { accountId: cash, debit: '1', credit: '0', currencyCode: 'IDR' },
      { accountId: rev, debit: '0', credit: '1', currencyCode: 'IDR' },
    ]
    expect(() => updateJournalEntry({ id: entry.id, memo: 'x', lines })).toThrow(
      /journal_entry_immutable/
    )
    const res = handleAccountingUpdateJournalEntry({ id: entry.id, memo: 'x', lines })
    expect(res.ok === false && res.code).toBe('ACCOUNTING_ENTRY_IMMUTABLE')
    const forged = handleAccountingPostJournalEntry({
      tsUtc: 1_700_000_000,
      memo: 'forged',
      refType: 'sales_invoice',
      refId: inv.id,
      lines,
    })
    expect(forged.ok === false && forged.code).toBe('ACCOUNTING_SYSTEM_REF_TYPE')
  })

  it('rejects negative amounts and two-sided lines', () => {
    const { cash, rev } = accounts()
    expect(() =>
      postJournalEntry({
        tsUtc: 1_700_000_000,
        memo: 'neg',
        lines: [
          { accountId: cash, debit: '10', credit: '-10', currencyCode: 'IDR' },
          { accountId: rev, debit: '0', credit: '0.0001', currencyCode: 'IDR' },
        ],
        postedByUserId: null,
      })
    ).toThrow(/invalid_line_amount/)
    expect(() =>
      postJournalEntry({
        tsUtc: 1_700_000_000,
        memo: 'both',
        lines: [
          { accountId: cash, debit: '10', credit: '10', currencyCode: 'IDR' },
          { accountId: rev, debit: '0', credit: '0', currencyCode: 'IDR' },
        ],
        postedByUserId: null,
      })
    ).toThrow(/line_must_be_single_sided/)
  })

  it('period lock blocks backdated journals, edits into/out of the closed period, and document posting', () => {
    const { cash, rev } = accounts()
    const lines = [
      { accountId: cash, debit: '5', credit: '0', currencyCode: 'IDR' },
      { accountId: rev, debit: '0', credit: '5', currencyCode: 'IDR' },
    ]
    const old = postJournalEntry({
      tsUtc: Date.UTC(2024, 0, 15) / 1000,
      memo: 'jan',
      lines,
      postedByUserId: null,
    })
    closePeriod({ throughDate: '2024-01-31' })
    // The cutoff is the local day, the clock the forms date documents with.
    expect(() =>
      postJournalEntry({
        tsUtc: new Date(2024, 0, 31, 23).getTime() / 1000,
        memo: 'late',
        lines,
        postedByUserId: null,
      })
    ).toThrow(/period_closed/)
    postJournalEntry({
      tsUtc: new Date(2024, 1, 1).getTime() / 1000,
      memo: 'feb',
      lines,
      postedByUserId: null,
    })
    expect(() => updateJournalEntry({ id: old.id, memo: 'edit', lines })).toThrow(/period_closed/)

    // Close through the future → document posting is blocked.
    closePeriod({ throughDate: '2999-12-31' })
    const c = customer()
    const item = stockedItem('PL-1')
    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      lines: [{ itemId: item.id, qty: '1', unitPrice: '100' }],
      createdByUserId: null,
    })
    expect(() => postInvoice({ invoiceId: inv.id, postedByUserId: null })).toThrow(/period_closed/)
    expect(getInvoice(inv.id)?.status).toBe('draft')
    expect(getStockLevel(item.id, ensureDefaultWarehouse().id)?.qty).toBe('100.0000')
  })

  it('journal update audits the full before/after line arrays', () => {
    const { cash, rev } = accounts()
    const e = postJournalEntry({
      tsUtc: 1_700_000_000,
      memo: 'm',
      lines: [
        { accountId: cash, debit: '5', credit: '0', currencyCode: 'IDR' },
        { accountId: rev, debit: '0', credit: '5', currencyCode: 'IDR' },
      ],
      postedByUserId: null,
    })
    updateJournalEntry({
      id: e.id,
      memo: 'm2',
      lines: [
        { accountId: cash, debit: '7', credit: '0', currencyCode: 'IDR' },
        { accountId: rev, debit: '0', credit: '7', currencyCode: 'IDR' },
      ],
    })
    flushSync()
    const row = db()
      .prepare(
        "SELECT before_json, after_json FROM audit_log WHERE entity = 'journal_entry' AND action = 'update'"
      )
      .get() as { before_json: string; after_json: string }
    expect(JSON.parse(row.before_json).lines[0].debit).toBe('5.0000')
    expect(JSON.parse(row.after_json).lines[0].debit).toBe('7.0000')
  })
})

// ── 6/12. Atomicity, linkage, document numbers ─────────────────────────────

describe('atomicity, linkage, numbering', () => {
  it('a failing createInvoice consumes no document number and leaves the SO untouched', () => {
    const c = customer()
    const item = stockedItem('A-1')
    const so = createSalesOrder({ customerId: c.id, currencyCode: 'IDR', createdByUserId: null })
    updateSalesOrderStatus(so.id, 'confirmed')
    const next = peekSequence('sales_invoice')
    expect(() =>
      createInvoice({
        customerId: c.id,
        currencyCode: 'IDR',
        salesOrderId: so.id,
        lines: [
          { itemId: item.id, qty: '1', unitPrice: '1' },
          { itemId: 'missing', qty: '1', unitPrice: '1' },
        ],
        createdByUserId: null,
      })
    ).toThrow(/item_not_found/)
    expect(peekSequence('sales_invoice')).toBe(next)
    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      salesOrderId: so.id,
      lines: [{ itemId: item.id, qty: '1', unitPrice: '1' }],
      createdByUserId: null,
    })
    expect(inv.documentNumber).toBe(next)
    expect(
      (
        db().prepare('SELECT status FROM sales_orders WHERE id = ?').get(so.id) as {
          status: string
        }
      ).status
    ).toBe('invoiced')
    // A draft (unconfirmed) SO cannot be invoiced.
    const so2 = createSalesOrder({ customerId: c.id, currencyCode: 'IDR', createdByUserId: null })
    expect(() =>
      createInvoice({
        customerId: c.id,
        currencyCode: 'IDR',
        salesOrderId: so2.id,
        lines: [{ itemId: item.id, qty: '1', unitPrice: '1' }],
        createdByUserId: null,
      })
    ).toThrow(/invalid_status_transition/)
  })

  it('quote → invoice flips the accepted quote; quote lines are persisted with main-side totals', () => {
    const c = customer()
    const item = stockedItem('Q-1')
    const q = createQuote({
      customerId: c.id,
      currencyCode: 'IDR',
      lines: [
        { itemId: item.id, description: 'Widget', qty: '3', unitPrice: '333', taxRate: '11' },
      ],
      createdByUserId: null,
    })
    expect(q.subtotal).toBe('999.0000')
    expect(q.taxAmount).toBe('109.0000') // 109.89 rounded DOWN to whole rupiah
    const listed = listQuotes({}).find((x) => x.id === q.id)
    expect(listed?.lines?.[0]?.description).toBe('Widget')
    updateQuoteStatus(q.id, 'sent')
    updateQuoteStatus(q.id, 'accepted')
    createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      salesQuoteId: q.id,
      lines: [{ itemId: item.id, qty: '3', unitPrice: '333', taxRate: '11' }],
      createdByUserId: null,
    })
    expect(listQuotes({}).find((x) => x.id === q.id)?.status).toBe('invoiced')
  })

  it('bills only from confirmed POs (PO flips to billed in the same transaction)', () => {
    const s = supplier()
    const item = createItem({ sku: 'PO-1', name: 'po', createdByUserId: null })
    const po = createPurchaseOrder({
      supplierId: s.id,
      currencyCode: 'IDR',
      lines: [{ itemId: item.id, description: 'x', qty: '2', unitPrice: '50', taxRate: '0' }],
      createdByUserId: null,
    })
    expect(po.total).toBe('100.0000')
    expect(() =>
      createVendorBill({
        supplierId: s.id,
        currencyCode: 'IDR',
        purchaseOrderId: po.id,
        lines: [{ itemId: item.id, qty: '2', unitCost: '50' }],
        createdByUserId: null,
      })
    ).toThrow(/invalid_status_transition/)
    expect(db().prepare('SELECT COUNT(*) AS n FROM vendor_bills').get()).toEqual({ n: 0 })
    updatePurchaseOrder({ id: po.id, lines: [] })
    expect(listPurchaseOrders({})[0]?.lines).toEqual([])
    updatePurchaseOrderStatus(po.id, 'sent')
    updatePurchaseOrderStatus(po.id, 'confirmed')
    createVendorBill({
      supplierId: s.id,
      currencyCode: 'IDR',
      purchaseOrderId: po.id,
      lines: [{ itemId: item.id, qty: '2', unitCost: '50' }],
      createdByUserId: null,
    })
    expect(listPurchaseOrders({})[0]?.status).toBe('billed')
  })

  it('sequences: yearly reset, skip taken codes, master code auto-allocation', () => {
    updateSequence({
      type: 'sales_invoice',
      pattern: 'INV/[YYYY]/[0001]',
      nextNumber: 7,
      resetPolicy: 'yearly',
    })
    expect(allocateSequence('sales_invoice', new Date(2025, 5, 1))).toBe('INV/2025/0007')
    expect(allocateSequence('sales_invoice', new Date(2025, 6, 1))).toBe('INV/2025/0008')
    expect(allocateSequence('sales_invoice', new Date(2026, 0, 2))).toBe('INV/2026/0001')
    createCustomer({ code: 'CUST-001', name: 'manual', createdByUserId: null })
    const auto = createCustomer({ code: '', name: 'auto', createdByUserId: null })
    expect(auto.code).toBe('CUST-002')
    const item = createItem({ name: 'auto-sku', createdByUserId: null })
    expect(item.sku).toBe('ITEM-001')
  })
})

// ── 7. Mixed currencies ─────────────────────────────────────────────────────

describe('mixed currencies', () => {
  it('account balance and trial balance convert non-base lines with their locked rate', () => {
    const get = (code: string) =>
      (db().prepare('SELECT id FROM chart_of_accounts WHERE code = ?').get(code) as { id: string })
        .id
    postJournalEntry({
      tsUtc: 1_700_000_000,
      memo: 'usd',
      lines: [
        {
          accountId: get('1110'),
          debit: '10',
          credit: '0',
          currencyCode: 'USD',
          fxRateLocked: '15000',
        },
        {
          accountId: get('3100'),
          debit: '0',
          credit: '10',
          currencyCode: 'USD',
          fxRateLocked: '15000',
        },
      ],
      postedByUserId: null,
    })
    postJournalEntry({
      tsUtc: 1_700_000_000,
      memo: 'idr',
      lines: [
        { accountId: get('1110'), debit: '5000', credit: '0', currencyCode: 'IDR' },
        { accountId: get('3100'), debit: '0', credit: '5000', currencyCode: 'IDR' },
      ],
      postedByUserId: null,
    })
    expect(getAccountBalance(get('1110'), { asOf: 1_800_000_000 })).toBe('155000.0000')
    const tb = getTrialBalance({ asOf: 1_800_000_000 })
    expect(tb.baseCurrency).toBe('IDR')
    expect(tb.totalDebit).toBe('155000.0000')
    expect(tb.isBalanced).toBe(true)
  })
})

// ── 8. Validation ───────────────────────────────────────────────────────────

describe('request validation', () => {
  it('rejects NaN / Infinity / exponent / negative money and zero quantities', () => {
    const base = { customerId: 'c', currencyCode: 'IDR' }
    for (const bad of ['NaN', 'Infinity', '1e5', '0x10', 'abc', ' 1', '-1']) {
      expect(
        salesCreateInvoiceRequestSchema.safeParse({
          ...base,
          lines: [{ itemId: 'i', qty: '1', unitPrice: bad }],
        }).success
      ).toBe(false)
    }
    expect(
      salesCreateInvoiceRequestSchema.safeParse({
        ...base,
        lines: [{ itemId: 'i', qty: '0', unitPrice: '1' }],
      }).success
    ).toBe(false)
    expect(
      salesCreateInvoiceRequestSchema.safeParse({
        ...base,
        lines: [{ itemId: 'i', qty: '1', unitPrice: '1', taxRate: '101' }],
      }).success
    ).toBe(false)
    expect(
      salesRecordPaymentRequestSchema.safeParse({
        customerId: 'c',
        invoiceId: 'i',
        amount: '0',
        currencyCode: 'IDR',
      }).success
    ).toBe(false)
    expect(
      inventoryReceiveStockRequestSchema.safeParse({
        itemId: 'i',
        warehouseId: 'w',
        qty: '2.5',
        unitCost: '0',
      }).success
    ).toBe(true)
  })
})

// ── 9/10. Masters + trash ──────────────────────────────────────────────────

describe('masters guards + trash', () => {
  it('soft-deleted customers and inactive items cannot be used on new documents', () => {
    const c = customer()
    const item = stockedItem('M-1')
    updateItem(item.id, { isActive: false })
    expect(() =>
      createInvoice({
        customerId: c.id,
        currencyCode: 'IDR',
        lines: [{ itemId: item.id, qty: '1', unitPrice: '1' }],
        createdByUserId: null,
      })
    ).toThrow(/item_inactive/)
    softDeleteCustomer(c.id)
    expect(() =>
      createQuote({ customerId: c.id, currencyCode: 'IDR', createdByUserId: null })
    ).toThrow(/customer_not_found/)
  })

  it('codes can be reused after soft delete; restore of a clashing code is rejected', () => {
    const c = customer('DUP')
    softDeleteCustomer(c.id)
    customer('DUP')
    expect(() => restoreDeletedRecord({ entity: 'customer', id: c.id })).toThrow(/restore_conflict/)
  })

  it('restores customers (no is_active column), POs are soft-deleted + restorable, audited as restore', () => {
    const c = customer('R-1')
    softDeleteCustomer(c.id)
    const s = supplier()
    const po = createPurchaseOrder({ supplierId: s.id, currencyCode: 'IDR', createdByUserId: null })
    deletePurchaseOrder(po.id)
    expect(listPurchaseOrders({})).toHaveLength(0)
    flushSync()
    const listed = listDeletedRecords()
    expect(listed.filter((r) => r.id === c.id)).toHaveLength(1)
    expect(listed.find((r) => r.id === po.id)?.canRestore).toBe(true)

    expect(restoreDeletedRecord({ entity: 'customer', id: c.id })).toBe(true)
    expect(restoreDeletedRecord({ entity: 'purchase_order', id: po.id })).toBe(true)
    expect(listPurchaseOrders({})).toHaveLength(1)
    flushSync()
    expect(listDeletedRecords().some((r) => r.id === c.id)).toBe(false)
    const actions = db()
      .prepare('SELECT action FROM audit_log WHERE entity_id = ? ORDER BY ts_utc, rowid')
      .all(c.id) as Array<{ action: string }>
    expect(actions.map((a) => a.action)).toContain('restore')
  })

  it('item restore keeps is_active as it was', () => {
    const item = createItem({ sku: 'IA-1', name: 'ia', createdByUserId: null })
    updateItem(item.id, { isActive: false })
    softDeleteItem(item.id)
    restoreDeletedRecord({ entity: 'item', id: item.id })
    expect(
      (
        db().prepare('SELECT is_active FROM items WHERE id = ?').get(item.id) as {
          is_active: number
        }
      ).is_active
    ).toBe(0)
  })
})

// ── 11. Aging as-of ─────────────────────────────────────────────────────────

describe('aging as-of', () => {
  it('ignores payments after asOf and separates current from 1-30 overdue', () => {
    const c = customer()
    const item = stockedItem('AS-1')
    const now = Math.floor(Date.now() / 1000)
    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      lines: [{ itemId: item.id, qty: '1', unitPrice: '1000' }],
      dueAtUtc: now - 5 * DAY,
      createdByUserId: null,
    })
    postInvoice({ invoiceId: inv.id, postedByUserId: null })
    // Backdate the posting + journal so "before payment" is observable.
    db()
      .prepare('UPDATE sales_invoices SET posted_at_utc = ? WHERE id = ?')
      .run(now - 100, inv.id)
    db()
      .prepare('UPDATE journal_entries SET ts_utc = ? WHERE ref_id = ?')
      .run(now - 100, inv.id)
    recordPayment({
      customerId: c.id,
      invoiceId: inv.id,
      amount: '1000',
      currencyCode: 'IDR',
      paidByUserId: null,
    })
    expect(getARAgings({ asOf: now - 50 }).buckets.b0_30).toBe('1000.0000')
    expect(getARAgingsFromJournal({ asOf: now - 50 }).buckets.b0_30).toBe('1000.0000')
    expect(getARAgings({ asOf: now + 10 }).total).toBe('0.0000')
    // Not posted yet at asOf → excluded.
    expect(getARAgings({ asOf: now - 200 }).total).toBe('0.0000')
  })
})

// ── 13. PPN ─────────────────────────────────────────────────────────────────

describe('document-level PPN', () => {
  it('IDR: tax per rate group on the DPP, rounded DOWN to whole rupiah; lines sum to the total', () => {
    const t = computeDocumentTotals('IDR', [
      { qty: '1', unitPrice: '1015', taxRate: '11' },
      { qty: '1', unitPrice: '1015', taxRate: '11' },
      { qty: '3', unitPrice: '100', taxRate: '0' },
    ])
    // DPP 2030 × 11% = 223.3 → 223 (per-line rounding would give 111+111 = 222).
    expect(money(t.taxAmount)).toBe('223.0000')
    expect(money(t.total)).toBe('2553.0000')
    const sum = t.lines.reduce((acc, l) => acc.plus(l.total), new Decimal(0))
    expect(money(sum)).toBe(money(t.total))
  })

  it('non-IDR: rounded half-up to 2 dp', () => {
    expect(
      money(
        computeDocumentTotals('USD', [{ qty: '1', unitPrice: '10.05', taxRate: '11' }]).taxAmount
      )
    ).toBe('1.1100')
  })
})

// ── 13. Posting dates ────────────────────────────────────────────────────

describe('posting dates', () => {
  /** Local midnight, the way the document forms store a picked date. */
  const day = (y: number, m: number, d: number) => new Date(y, m - 1, d).getTime() / 1000

  function entryTs(refType: string, refId: string) {
    return (
      db()
        .prepare('SELECT ts_utc FROM journal_entries WHERE ref_type = ? AND ref_id = ?')
        .all(refType, refId) as Array<{ ts_utc: number }>
    ).map((r) => r.ts_utc)
  }
  function movementTs(refType: string, refId: string) {
    return (
      db()
        .prepare('SELECT ts_utc FROM stock_movements WHERE ref_type = ? AND ref_id = ?')
        .all(refType, refId) as Array<{ ts_utc: number }>
    ).map((r) => r.ts_utc)
  }

  it('bills, invoices, credit notes and debit notes post on their document date', () => {
    const c = customer()
    const s = supplier()
    const item = stockedItem('PD-1')
    const bill = createVendorBill({
      supplierId: s.id,
      currencyCode: 'IDR',
      issuedAtUtc: day(2024, 9, 20),
      lines: [{ itemId: item.id, qty: '5', unitCost: '1000', taxRate: '11' }],
      createdByUserId: null,
    })
    postVendorBill({ billId: bill.id, postedByUserId: null })
    expect(entryTs('vendor_bill', bill.id)).toEqual([day(2024, 9, 20)])
    expect(movementTs('vendor_bill', bill.id)).toEqual([day(2024, 9, 20)])

    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      issuedAtUtc: day(2024, 9, 25),
      lines: [{ itemId: item.id, qty: '2', unitPrice: '1500' }],
      createdByUserId: null,
    })
    postInvoice({ invoiceId: inv.id, postedByUserId: null })
    expect(entryTs('sales_invoice', inv.id)).toEqual([day(2024, 9, 25)])
    expect(movementTs('sales_invoice', inv.id)).toEqual([day(2024, 9, 25)])

    const cn = createCreditNote({
      invoiceId: inv.id,
      issuedAtUtc: day(2024, 10, 3),
      lines: [{ itemId: item.id, qty: '1' }],
    })
    postCreditNote(cn.id)
    expect(entryTs('sales_credit_note', cn.id)).toEqual([day(2024, 10, 3)])
    expect(movementTs('sales_credit_note', cn.id)).toEqual([day(2024, 10, 3)])

    const dn = createDebitNote({
      billId: bill.id,
      issuedAtUtc: day(2024, 10, 4),
      lines: [{ itemId: item.id, qty: '1' }],
    })
    postDebitNote(dn.id)
    expect(entryTs('purchase_debit_note', dn.id)).toEqual([day(2024, 10, 4)])
    expect(movementTs('purchase_debit_note', dn.id)).toEqual([day(2024, 10, 4)])
  })

  it('a void reverses on the original entry date, stock included', () => {
    const c = customer()
    const item = stockedItem('PD-2')
    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      issuedAtUtc: day(2024, 3, 10),
      lines: [{ itemId: item.id, qty: '3', unitPrice: '1500' }],
      createdByUserId: null,
    })
    postInvoice({ invoiceId: inv.id, postedByUserId: null })
    const pay = recordPayment({
      customerId: c.id,
      invoiceId: inv.id,
      amount: '100',
      currencyCode: 'IDR',
      paidAtUtc: day(2024, 3, 12),
      paidByUserId: null,
    })
    voidPayment({ paymentId: pay.id, voidedByUserId: null })
    expect(entryTs('payment_received_void', pay.id)).toEqual([day(2024, 3, 12)])

    voidInvoice({ invoiceId: inv.id, voidedByUserId: null })
    expect(entryTs('sales_invoice_void', inv.id)).toEqual([day(2024, 3, 10)])
    expect(movementTs('sales_invoice_void', inv.id)).toEqual([day(2024, 3, 10)])
  })

  it('a closed period refuses documents dated in it and voids booked in it', () => {
    const c = customer()
    const s = supplier()
    const item = stockedItem('PD-3')
    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      issuedAtUtc: day(2024, 1, 15),
      lines: [{ itemId: item.id, qty: '1', unitPrice: '1500' }],
      createdByUserId: null,
    })
    postInvoice({ invoiceId: inv.id, postedByUserId: null })
    const pay = recordPayment({
      customerId: c.id,
      invoiceId: inv.id,
      amount: '100',
      currencyCode: 'IDR',
      paidAtUtc: day(2024, 1, 20),
      paidByUserId: null,
    })
    const bill = createVendorBill({
      supplierId: s.id,
      currencyCode: 'IDR',
      issuedAtUtc: day(2024, 1, 10),
      lines: [{ itemId: item.id, qty: '1', unitCost: '1000' }],
      createdByUserId: null,
    })
    postVendorBill({ billId: bill.id, postedByUserId: null })
    closePeriod({ throughDate: '2024-01-31' })

    // Drafts may carry a closed date; posting them may not.
    const late = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      issuedAtUtc: day(2024, 1, 25),
      lines: [{ itemId: item.id, qty: '1', unitPrice: '1500' }],
      createdByUserId: null,
    })
    expect(() => postInvoice({ invoiceId: late.id, postedByUserId: null })).toThrow(/period_closed/)
    expect(getInvoice(late.id)?.status).toBe('draft')
    expect(() => voidPayment({ paymentId: pay.id, voidedByUserId: null })).toThrow(/period_closed/)
    expect(() => voidVendorBill({ billId: bill.id, voidedByUserId: null })).toThrow(/period_closed/)

    // The first day after the close is open (local day, not UTC).
    const feb = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      issuedAtUtc: day(2024, 2, 1),
      lines: [{ itemId: item.id, qty: '1', unitPrice: '1500' }],
      createdByUserId: null,
    })
    expect(postInvoice({ invoiceId: feb.id, postedByUserId: null }).status).toBe('posted')
  })
})
