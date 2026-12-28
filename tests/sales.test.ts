/**
 * TDD tests for the sales service (plan todo 19).
 *
 * Exercises the real `sales_quotes` / `sales_orders` / `sales_invoices` /
 * `sales_invoice_lines` / `payments_received` schema (via the generated
 * `drizzle/0007_*.sql` migration) and the real service in
 * `src/main/sales/service.ts`. Each test opens a fresh `:memory:`
 * database, applies migrations + seeds, and closes the singleton after.
 *
 * Plan-mandated cases (Wave 3, todo 19 acceptance):
 *   (a) quote → SO → invoice status transitions valid + invalid rejected
 *   (b) Decimal rounding invariant: line_total = qty × unit_price
 *       exactly; total = subtotal + tax to 4dp
 *   (c) postInvoice issues stock (on-hand decreases by line qty) + sets posted
 *   (d) payment allocation decrements open balance; full payment → status paid
 *   (e) overpayment rejected
 *   (f) AR aging buckets correctly (create invoices with different due
 *       dates, assert buckets)
 *   (g) void restores stock + only when unpaid
 *   (h) insufficient_stock on post rolls back the whole invoice post
 *       (no partial stock issue)
 *
 * Bonus cases:
 *   - createInvoice with FX snapshot (fx_rate_locked captured at creation)
 *   - recordPayment > invoice total is rejected
 *   - getInvoiceSummary returns open_balance correctly with partial payments
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import { createItem, ensureDefaultWarehouse, receiveStock } from '../src/main/inventory/service'
import { createCustomer } from '../src/main/masters/service'
import {
  type CreateInvoiceLineInput,
  createInvoice,
  createQuote,
  createSalesOrder,
  generateInvoicePdf,
  getARAgings,
  getInvoice,
  getInvoiceSummary,
  postInvoice,
  recordPayment,
  updateQuoteStatus,
  updateSalesOrderStatus,
  voidInvoice,
} from '../src/main/sales/service'

const ONE_DAY = 86_400

describe('sales service (todo 19 — quote → SO → invoice → payment → AR aging)', () => {
  beforeEach(() => {
    closeDb()
    initDb(':memory:')
    applyMigrations(getDb(), resolve('./drizzle'))
    seedCurrencies(getDb())
    // Foreign-currency documents need a rate to the IDR base (no silent 1:1).
    getDb()
      .prepare(
        "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES ('fx-usd', 'USD', 'IDR', '15800', 0, 'test')"
      )
      .run()
    ensureDefaultWarehouse()
  })

  afterEach(() => {
    flushSync()
    resetAuditWriterForTests()
    closeDb()
  })

  // Test helpers -------------------------------------------------------------

  function makeCustomer(code = 'CUST-1', currency = 'USD'): { id: string } {
    return createCustomer({
      code,
      name: `Customer ${code}`,
      defaultCurrency: currency,
      createdByUserId: null,
    })
  }

  function makeItem(sku: string, defaultCost = '5.00'): { id: string } {
    return createItem({ sku, name: `Item ${sku}`, defaultCost, createdByUserId: null })
  }

  function stockFor(itemId: string, qty: string, warehouseId: string): void {
    receiveStock({
      itemId,
      warehouseId,
      qty,
      unitCost: '1.00',
      createdByUserId: null,
    })
  }

  function makeLines(
    items: Array<{ itemId: string; qty: string; unitPrice: string }>
  ): CreateInvoiceLineInput[] {
    return items.map((l) => ({
      itemId: l.itemId,
      qty: l.qty,
      unitPrice: l.unitPrice,
      taxRate: '0',
    }))
  }

  // (a) Status transitions ---------------------------------------------------

  describe('(a) quote / SO / invoice status transitions', () => {
    it('quote: draft → sent → accepted is allowed', () => {
      const customer = makeCustomer()
      const quote = createQuote({
        customerId: customer.id,
        currencyCode: 'USD',
        createdByUserId: null,
      })
      expect(quote.status).toBe('draft')

      const sent = updateQuoteStatusShim(quote.id, 'sent')
      expect(sent.status).toBe('sent')

      const accepted = updateQuoteStatusShim(quote.id, 'accepted')
      expect(accepted.status).toBe('accepted')
    })

    it('quote: invalid transitions are rejected (sent → accepted) skipped is fine, but rejected → accepted is not', () => {
      const customer = makeCustomer()
      const quote = createQuote({
        customerId: customer.id,
        currencyCode: 'USD',
        createdByUserId: null,
      })
      const rejected = updateQuoteStatusShim(quote.id, 'rejected')
      expect(rejected.status).toBe('rejected')
      expect(() => updateQuoteStatusShim(quote.id, 'accepted')).toThrow(/invalid_status_transition/)
    })

    it('SO: draft → confirmed → invoiced → cancelled is partially allowed', () => {
      const customer = makeCustomer()
      const order = createSalesOrder({
        customerId: customer.id,
        currencyCode: 'USD',
        createdByUserId: null,
      })
      expect(order.status).toBe('draft')

      const confirmed = updateOrderStatusShim(order.id, 'confirmed')
      expect(confirmed.status).toBe('confirmed')

      // Cannot skip 'invoiced' back to 'draft'.
      expect(() => updateOrderStatusShim(order.id, 'draft')).toThrow(/invalid_status_transition/)
    })

    it('invoice: draft → posted → paid is allowed; void of paid is rejected', () => {
      const customer = makeCustomer()
      const item = makeItem('SKU-V1')
      const warehouse = ensureDefaultWarehouse()
      stockFor(item.id, '100', warehouse.id)

      const invoice = createInvoice({
        customerId: customer.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '5', unitPrice: '10.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })
      expect(invoice.status).toBe('draft')

      const posted = postInvoice({ invoiceId: invoice.id, postedByUserId: null })
      expect(posted.status).toBe('posted')

      recordPayment({
        customerId: customer.id,
        invoiceId: invoice.id,
        amount: '50.00',
        currencyCode: 'USD',
        method: 'cash',
        reference: 'TEST-1',
        paidByUserId: null,
      })
      const fullyPaid = getInvoice(invoice.id)
      expect(fullyPaid?.status).toBe('paid')

      // Cannot void a paid invoice.
      expect(() => voidInvoice({ invoiceId: invoice.id, voidedByUserId: null })).toThrow(
        /cannot void a paid invoice/
      )
    })
  })

  // (b) Decimal rounding invariant ------------------------------------------

  describe('(b) Decimal arithmetic invariants', () => {
    it('line_total = qty × unit_price to 4dp; total = subtotal + tax', () => {
      const customer = makeCustomer()
      const item = makeItem('SKU-D1')
      const warehouse = ensureDefaultWarehouse()
      stockFor(item.id, '100', warehouse.id)

      const invoice = createInvoice({
        customerId: customer.id,
        currencyCode: 'USD',
        lines: [{ itemId: item.id, qty: '3.5', unitPrice: '12.34', taxRate: '10' }],
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })

      // line_total = 3.5 * 12.34 = 43.1900 (ex-tax)
      // tax = 43.1900 * 10% = 4.319 → document-level PPN, non-IDR rounded
      // to 2 dp = 4.32; total = 43.1900 + 4.3200 = 47.5100
      expect(invoice.subtotal).toBe('43.1900')
      expect(invoice.taxAmount).toBe('4.3200')
      expect(invoice.total).toBe('47.5100')
    })

    it('IDR with 0 decimal places: 1580000 IDR total is exact', () => {
      const customer = makeCustomer('CUST-IDR', 'IDR')
      const item = makeItem('SKU-IDR')
      const warehouse = ensureDefaultWarehouse()
      stockFor(item.id, '100', warehouse.id)

      const invoice = createInvoice({
        customerId: customer.id,
        currencyCode: 'IDR',
        lines: makeLines([{ itemId: item.id, qty: '100', unitPrice: '15800' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })

      expect(invoice.subtotal).toBe('1580000.0000')
      expect(invoice.total).toBe('1580000.0000')
    })

    it('multi-line total = Σ(line_total) and Σ tax exactly', () => {
      const customer = makeCustomer()
      const i1 = makeItem('SKU-M1')
      const i2 = makeItem('SKU-M2')
      const warehouse = ensureDefaultWarehouse()
      stockFor(i1.id, '100', warehouse.id)
      stockFor(i2.id, '100', warehouse.id)

      const invoice = createInvoice({
        customerId: customer.id,
        currencyCode: 'USD',
        lines: [
          { itemId: i1.id, qty: '2', unitPrice: '10.00', taxRate: '10' },
          { itemId: i2.id, qty: '3', unitPrice: '5.00', taxRate: '0' },
        ],
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })

      // line1: 2 * 10 * 1.10 = 22.00; line2: 3 * 5 = 15.00 → total 37.00
      expect(invoice.total).toBe('37.0000')
      // subtotal = 20 + 15 = 35.00; tax = 2.00; total = 37.00
      expect(invoice.subtotal).toBe('35.0000')
      expect(invoice.taxAmount).toBe('2.0000')
    })
  })

  // (c) postInvoice issues stock + sets posted ------------------------------

  describe('(c) postInvoice issues stock + sets posted', () => {
    it('on-hand decreases by line qty; invoice status = posted', () => {
      const customer = makeCustomer()
      const item = makeItem('SKU-P1')
      const warehouse = ensureDefaultWarehouse()
      stockFor(item.id, '50', warehouse.id)

      const invoice = createInvoice({
        customerId: customer.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '10', unitPrice: '20.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })

      const posted = postInvoice({ invoiceId: invoice.id, postedByUserId: null })

      expect(posted.status).toBe('posted')
      expect(posted.postedAtUtc).toBeGreaterThan(0)

      const level = getDb()
        .prepare('SELECT qty FROM stock_levels WHERE item_id = ? AND warehouse_id = ?')
        .get(item.id, warehouse.id) as { qty: string }
      expect(level.qty).toBe('40.0000')
    })

    it('multi-line post decrements each item on-hand correctly', () => {
      const customer = makeCustomer()
      const i1 = makeItem('SKU-MI1')
      const i2 = makeItem('SKU-MI2')
      const warehouse = ensureDefaultWarehouse()
      stockFor(i1.id, '20', warehouse.id)
      stockFor(i2.id, '30', warehouse.id)

      createInvoice({
        customerId: customer.id,
        currencyCode: 'USD',
        lines: [
          { itemId: i1.id, qty: '5', unitPrice: '1.00', taxRate: '0' },
          { itemId: i2.id, qty: '10', unitPrice: '2.00', taxRate: '0' },
        ],
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })

      // Read invoice id by inspecting the DB (single row)
      const inv = getDb().prepare('SELECT id FROM sales_invoices LIMIT 1').get() as { id: string }
      postInvoice({ invoiceId: inv.id, postedByUserId: null })

      const l1 = getDb().prepare('SELECT qty FROM stock_levels WHERE item_id = ?').get(i1.id) as {
        qty: string
      }
      const l2 = getDb().prepare('SELECT qty FROM stock_levels WHERE item_id = ?').get(i2.id) as {
        qty: string
      }
      expect(l1.qty).toBe('15.0000')
      expect(l2.qty).toBe('20.0000')
    })
  })

  // (d) payment allocation + status paid -----------------------------------

  describe('(d) payment allocation + status paid', () => {
    it('partial payment decrements open balance; status stays posted', () => {
      const customer = makeCustomer()
      const item = makeItem('SKU-PA1')
      const warehouse = ensureDefaultWarehouse()
      stockFor(item.id, '50', warehouse.id)

      const invoice = createInvoice({
        customerId: customer.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '5', unitPrice: '100.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })
      postInvoice({ invoiceId: invoice.id, postedByUserId: null })

      const payment = recordPayment({
        customerId: customer.id,
        invoiceId: invoice.id,
        amount: '200.00',
        currencyCode: 'USD',
        method: 'cash',
        reference: 'PARTIAL-1',
        paidByUserId: null,
      })

      expect(payment.amount).toBe('200.0000')
      const after = getInvoice(invoice.id)
      expect(after?.status).toBe('posted')

      const summary = getInvoiceSummary(invoice.id)
      expect(summary.openBalance).toBe('300.0000')
      expect(summary.totalPaid).toBe('200.0000')
    })

    it('full payment (Σ payments ≥ total) flips status to paid', () => {
      const customer = makeCustomer()
      const item = makeItem('SKU-FP1')
      const warehouse = ensureDefaultWarehouse()
      stockFor(item.id, '50', warehouse.id)

      const invoice = createInvoice({
        customerId: customer.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '2', unitPrice: '100.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })
      postInvoice({ invoiceId: invoice.id, postedByUserId: null })

      recordPayment({
        customerId: customer.id,
        invoiceId: invoice.id,
        amount: '150.00',
        currencyCode: 'USD',
        method: 'cash',
        reference: 'P1',
        paidByUserId: null,
      })
      expect(getInvoice(invoice.id)?.status).toBe('posted')

      recordPayment({
        customerId: customer.id,
        invoiceId: invoice.id,
        amount: '50.00',
        currencyCode: 'USD',
        method: 'cash',
        reference: 'P2',
        paidByUserId: null,
      })
      expect(getInvoice(invoice.id)?.status).toBe('paid')

      const summary = getInvoiceSummary(invoice.id)
      expect(summary.openBalance).toBe('0.0000')
      expect(summary.totalPaid).toBe('200.0000')
    })
  })

  // (e) overpayment rejected ------------------------------------------------

  describe('(e) overpayment rejected', () => {
    it('recordPayment rejects when payment > open_balance', () => {
      const customer = makeCustomer()
      const item = makeItem('SKU-OP1')
      const warehouse = ensureDefaultWarehouse()
      stockFor(item.id, '50', warehouse.id)

      const invoice = createInvoice({
        customerId: customer.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '2', unitPrice: '100.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })
      postInvoice({ invoiceId: invoice.id, postedByUserId: null })

      expect(() =>
        recordPayment({
          customerId: customer.id,
          invoiceId: invoice.id,
          amount: '300.00',
          currencyCode: 'USD',
          method: 'cash',
          reference: 'OVERPAY',
          paidByUserId: null,
        })
      ).toThrow(/overpayment/)
    })

    it('partial then over-top-up is rejected', () => {
      const customer = makeCustomer()
      const item = makeItem('SKU-OP2')
      const warehouse = ensureDefaultWarehouse()
      stockFor(item.id, '50', warehouse.id)

      const invoice = createInvoice({
        customerId: customer.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '1', unitPrice: '100.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })
      postInvoice({ invoiceId: invoice.id, postedByUserId: null })

      recordPayment({
        customerId: customer.id,
        invoiceId: invoice.id,
        amount: '60.00',
        currencyCode: 'USD',
        method: 'cash',
        reference: 'PARTIAL',
        paidByUserId: null,
      })

      // Open = 40; 50 is over.
      expect(() =>
        recordPayment({
          customerId: customer.id,
          invoiceId: invoice.id,
          amount: '50.00',
          currencyCode: 'USD',
          method: 'cash',
          reference: 'TOPUP',
          paidByUserId: null,
        })
      ).toThrow(/overpayment/)
    })
  })

  // (f) AR aging ------------------------------------------------------------

  describe('(f) AR aging buckets', () => {
    it('buckets invoices by days past due (0-30 / 31-60 / 61-90 / 90+)', () => {
      const customer = makeCustomer()
      const item = makeItem('SKU-AR1')
      const warehouse = ensureDefaultWarehouse()
      stockFor(item.id, '500', warehouse.id)

      const asOf = Math.floor(Date.now() / 1000)
      // Four invoices with due dates: -10, -45, -75, -120 days from asOf.
      const dueOffsets = [-10, -45, -75, -120]

      for (const daysAgo of dueOffsets) {
        const due = asOf + daysAgo * ONE_DAY
        const inv = createInvoice({
          customerId: customer.id,
          currencyCode: 'USD',
          lines: makeLines([{ itemId: item.id, qty: '1', unitPrice: '100.00' }]),
          dueAtUtc: due,
          createdByUserId: null,
        })
        postInvoice({ invoiceId: inv.id, postedByUserId: null })
      }

      const aging = getARAgings({ asOf })
      // Aging is reported in the IDR base: 100 USD × 15800.
      expect(aging.buckets.b0_30).toBe('1580000.0000')
      expect(aging.buckets.b31_60).toBe('1580000.0000')
      expect(aging.buckets.b61_90).toBe('1580000.0000')
      expect(aging.buckets.b90Plus).toBe('1580000.0000')
      expect(aging.total).toBe('6320000.0000')
      expect(aging.counts.b0_30).toBe(1)
      expect(aging.counts.b31_60).toBe(1)
      expect(aging.counts.b61_90).toBe(1)
      expect(aging.counts.b90Plus).toBe(1)
    })

    it('paid invoices are excluded from aging', () => {
      const customer = makeCustomer()
      const item = makeItem('SKU-AR2')
      const warehouse = ensureDefaultWarehouse()
      stockFor(item.id, '200', warehouse.id)

      const asOf = Math.floor(Date.now() / 1000)
      const due = asOf - 10 * ONE_DAY

      const inv = createInvoice({
        customerId: customer.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '1', unitPrice: '100.00' }]),
        dueAtUtc: due,
        createdByUserId: null,
      })
      postInvoice({ invoiceId: inv.id, postedByUserId: null })
      recordPayment({
        customerId: customer.id,
        invoiceId: inv.id,
        amount: '100.00',
        currencyCode: 'USD',
        method: 'cash',
        reference: 'FULL',
        paidByUserId: null,
      })

      const aging = getARAgings({ asOf })
      expect(aging.total).toBe('0.0000')
      expect(aging.counts.b0_30).toBe(0)
    })

    it('an invoice created without dueAtUtc defaults to +30 days and lands in aging', () => {
      const customer = makeCustomer()
      const item = makeItem('SKU-AR3')
      const warehouse = ensureDefaultWarehouse()
      stockFor(item.id, '200', warehouse.id)

      const before = Math.floor(Date.now() / 1000)

      const inv = createInvoice({
        customerId: customer.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '1', unitPrice: '100.00' }]),
        createdByUserId: null,
      })

      const after = Math.floor(Date.now() / 1000)

      expect(inv.dueAtUtc).not.toBeNull()
      const due = inv.dueAtUtc as number
      expect(due).toBeGreaterThanOrEqual(before + 30 * ONE_DAY)
      expect(due).toBeLessThanOrEqual(after + 30 * ONE_DAY)

      postInvoice({ invoiceId: inv.id, postedByUserId: null })

      const aging = getARAgings({ asOf: after })
      // Not yet due → `current`, no longer lumped into the 1-30 overdue bucket.
      expect(aging.counts.current).toBe(1)
      expect(aging.counts.b0_30).toBe(0)
      expect(aging.buckets.current).toBe('1580000.0000')
      expect(aging.total).toBe('1580000.0000')
    })
  })

  // (g) void restores stock + only when unpaid -----------------------------

  describe('(g) voidInvoice restores stock + only when unpaid', () => {
    it('void restores stock and flips status to void', () => {
      const customer = makeCustomer()
      const item = makeItem('SKU-VR1')
      const warehouse = ensureDefaultWarehouse()
      stockFor(item.id, '20', warehouse.id)

      const invoice = createInvoice({
        customerId: customer.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '5', unitPrice: '10.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })
      postInvoice({ invoiceId: invoice.id, postedByUserId: null })

      const levelAfterPost = getDb()
        .prepare('SELECT qty FROM stock_levels WHERE item_id = ?')
        .get(item.id) as { qty: string }
      expect(levelAfterPost.qty).toBe('15.0000')

      voidInvoice({ invoiceId: invoice.id, voidedByUserId: null })

      const levelAfterVoid = getDb()
        .prepare('SELECT qty FROM stock_levels WHERE item_id = ?')
        .get(item.id) as { qty: string }
      expect(levelAfterVoid.qty).toBe('20.0000')

      const inv = getInvoice(invoice.id)
      expect(inv?.status).toBe('void')
    })

    it('void is rejected when invoice is already paid', () => {
      const customer = makeCustomer()
      const item = makeItem('SKU-VR2')
      const warehouse = ensureDefaultWarehouse()
      stockFor(item.id, '50', warehouse.id)

      const invoice = createInvoice({
        customerId: customer.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '2', unitPrice: '50.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })
      postInvoice({ invoiceId: invoice.id, postedByUserId: null })
      recordPayment({
        customerId: customer.id,
        invoiceId: invoice.id,
        amount: '100.00',
        currencyCode: 'USD',
        method: 'cash',
        reference: 'PAY',
        paidByUserId: null,
      })

      expect(() => voidInvoice({ invoiceId: invoice.id, voidedByUserId: null })).toThrow(
        /cannot void a paid invoice/
      )
    })
  })

  // (h) insufficient_stock on post rolls back the WHOLE post ---------------

  describe('(h) insufficient_stock rolls back the entire invoice post', () => {
    it('when one line is short on stock, NO stock is issued for any line and invoice stays draft', () => {
      const customer = makeCustomer()
      const i1 = makeItem('SKU-IS1') // plenty
      const i2 = makeItem('SKU-IS2') // short
      const warehouse = ensureDefaultWarehouse()
      stockFor(i1.id, '100', warehouse.id)
      stockFor(i2.id, '1', warehouse.id) // only 1 in stock

      const invoice = createInvoice({
        customerId: customer.id,
        currencyCode: 'USD',
        lines: [
          { itemId: i1.id, qty: '5', unitPrice: '10.00', taxRate: '0' },
          { itemId: i2.id, qty: '10', unitPrice: '5.00', taxRate: '0' },
        ],
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })

      expect(() => postInvoice({ invoiceId: invoice.id, postedByUserId: null })).toThrow(
        /insufficient_stock/
      )

      // i1 must NOT have been decremented (rollback semantics).
      const l1 = getDb().prepare('SELECT qty FROM stock_levels WHERE item_id = ?').get(i1.id) as {
        qty: string
      }
      expect(l1.qty).toBe('100.0000')

      // Invoice must remain in draft.
      const inv = getInvoice(invoice.id)
      expect(inv?.status).toBe('draft')
      expect(inv?.postedAtUtc).toBeNull()
    })
  })

  // FX snapshot --------------------------------------------------------------

  describe('FX snapshot at line creation', () => {
    it('createInvoice captures fxRateLocked + fxRateLockedAt when provided', () => {
      const customer = makeCustomer()
      const item = makeItem('SKU-FX1')
      const warehouse = ensureDefaultWarehouse()
      stockFor(item.id, '10', warehouse.id)

      const now = Math.floor(Date.now() / 1000)
      const invoice = createInvoice({
        customerId: customer.id,
        currencyCode: 'USD',
        fxRateLocked: '15800',
        fxRateLockedAt: now,
        lines: makeLines([{ itemId: item.id, qty: '1', unitPrice: '100.00' }]),
        dueAtUtc: now + ONE_DAY,
        createdByUserId: null,
      })

      expect(invoice.fxRateLocked).toBe('15800')
      expect(invoice.fxRateLockedAt).toBe(now)
    })

    it('createInvoice defaults fxRateLocked to "1" when omitted (single-currency case)', () => {
      const customer = makeCustomer('CUST-IDR', 'IDR')
      const item = makeItem('SKU-FX2')
      const warehouse = ensureDefaultWarehouse()
      stockFor(item.id, '10', warehouse.id)

      const invoice = createInvoice({
        customerId: customer.id,
        currencyCode: 'IDR',
        lines: makeLines([{ itemId: item.id, qty: '1', unitPrice: '100.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })

      expect(invoice.fxRateLocked).toBe('1')
    })
  })

  // Invoice summary ----------------------------------------------------------

  describe('getInvoiceSummary', () => {
    it('openBalance = total − Σ payments (4dp)', () => {
      const customer = makeCustomer()
      const item = makeItem('SKU-SUM1')
      const warehouse = ensureDefaultWarehouse()
      stockFor(item.id, '50', warehouse.id)

      const invoice = createInvoice({
        customerId: customer.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '3', unitPrice: '100.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })
      postInvoice({ invoiceId: invoice.id, postedByUserId: null })

      const summary = getInvoiceSummary(invoice.id)
      expect(summary.total).toBe('300.0000')
      expect(summary.totalPaid).toBe('0.0000')
      expect(summary.openBalance).toBe('300.0000')

      recordPayment({
        customerId: customer.id,
        invoiceId: invoice.id,
        amount: '123.45',
        currencyCode: 'USD',
        method: 'bank',
        reference: 'TX',
        paidByUserId: null,
      })

      const s2 = getInvoiceSummary(invoice.id)
      expect(s2.totalPaid).toBe('123.4500')
      expect(s2.openBalance).toBe('176.5500')
    })
  })

  // IPC handlers + PDF stub -------------------------------------------------

  describe('IPC handlers + PDF stub', () => {
    it('handleSalesGenerateInvoicePdf writes a printable HTML file', async () => {
      const customer = makeCustomer()
      const item = makeItem('SKU-PDF1')
      const warehouse = ensureDefaultWarehouse()
      stockFor(item.id, '10', warehouse.id)

      const invoice = createInvoice({
        customerId: customer.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '1', unitPrice: '100.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })

      const result = generateInvoicePdf(invoice.id, '/tmp/erp-sales-test')
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error('pdf failed')
      expect(result.path).toContain('invoice-')
      expect(result.path).toContain('.html')
    })

    it('handleSalesGenerateInvoicePdf returns ok:false for a missing invoice', () => {
      const result = generateInvoicePdf('does-not-exist', '/tmp/erp-sales-test')
      expect(result.ok).toBe(false)
      if (result.ok) throw new Error('expected failure')
      expect(result.reason).toContain('invoice_not_found')
    })
  })
})

// ── Status update shims for the (a) test block ───────────────────────────

type QuoteStatus = 'draft' | 'sent' | 'accepted' | 'rejected' | 'invoiced'
type OrderStatus = 'draft' | 'confirmed' | 'invoiced' | 'cancelled'

function updateQuoteStatusShim(id: string, status: QuoteStatus): { id: string; status: string } {
  return updateQuoteStatus(id, status)
}

function updateOrderStatusShim(id: string, status: OrderStatus): { id: string; status: string } {
  return updateSalesOrderStatus(id, status)
}
