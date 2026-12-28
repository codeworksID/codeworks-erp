/**
 * TDD tests for the purchasing service (plan todo 20).
 *
 * Exercises the real `purchase_orders` / `vendor_bills` /
 * `vendor_bill_lines` / `payments_made` schema (via the generated
 * `drizzle/0008_*.sql` migration) and the real service in
 * `src/main/purchasing/service.ts`. Each test opens a fresh `:memory:`
 * database, applies migrations + seeds, and closes the singleton after.
 *
 * Plan-mandated cases (Wave 3, todo 20 acceptance):
 *   (a) PO → bill status transitions valid + invalid rejected
 *   (b) Decimal rounding invariant: line_total = qty × unit_cost
 *       exactly; total = subtotal + tax to 4dp
 *   (c) postVendorBill receives stock (on-hand increases by line qty,
 *       avg_cost updated) + sets posted
 *   (d) payment allocation decrements open balance; full payment → paid
 *   (e) overpayment rejected
 *   (f) AP aging buckets correctly
 *   (g) void restores stock + only when unpaid
 *   (h) a failing receive on post rolls back the whole bill
 *       (no partial receive)
 *
 * Bonus cases (mirroring sales):
 *   - createVendorBill with FX snapshot (fx_rate_locked captured)
 *   - recordPaymentMade > bill total is rejected
 *   - getBillSummary returns open_balance correctly with partial payments
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import { createItem, ensureDefaultWarehouse, softDeleteItem } from '../src/main/inventory/service'
import { createSupplier } from '../src/main/masters/service'
import {
  type CreateVendorBillLineInput,
  createPurchaseOrder,
  createVendorBill,
  generateBillPdf,
  getAPAgings,
  getBillSummary,
  getPurchaseOrder,
  getVendorBill,
  getVendorBillLines,
  listPurchaseOrders,
  postVendorBill,
  recordPaymentMade,
  updatePurchaseOrder,
  updatePurchaseOrderStatus,
  voidVendorBill,
} from '../src/main/purchasing/service'

const ONE_DAY = 86_400

describe('purchasing service (todo 20 — PO → bill → payment → AP aging)', () => {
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

  function makeSupplier(code = 'SUP-1', currency = 'USD'): { id: string } {
    return createSupplier({
      code,
      name: `Supplier ${code}`,
      defaultCurrency: currency,
      createdByUserId: null,
    })
  }

  function makeItem(sku: string, defaultCost = '5.00'): { id: string } {
    return createItem({ sku, name: `Item ${sku}`, defaultCost, createdByUserId: null })
  }

  function makeLines(
    items: Array<{ itemId: string; qty: string; unitCost: string }>
  ): CreateVendorBillLineInput[] {
    return items.map((l) => ({
      itemId: l.itemId,
      qty: l.qty,
      unitCost: l.unitCost,
      taxRate: '0',
    }))
  }

  // (a) Status transitions ---------------------------------------------------

  describe('(a) PO / bill status transitions', () => {
    it('PO: draft → sent → confirmed → billed is allowed', () => {
      const supplier = makeSupplier()
      const po = createPurchaseOrder({
        supplierId: supplier.id,
        currencyCode: 'USD',
        createdByUserId: null,
      })
      expect(po.status).toBe('draft')

      const sent = updatePurchaseOrderStatus(po.id, 'sent')
      expect(sent.status).toBe('sent')

      const confirmed = updatePurchaseOrderStatus(po.id, 'confirmed')
      expect(confirmed.status).toBe('confirmed')

      // Billing the PO (createVendorBill with purchaseOrderId) flips it to 'billed'.
      const item = makeItem('SKU-POTR1')
      createVendorBill({
        supplierId: supplier.id,
        currencyCode: 'USD',
        purchaseOrderId: po.id,
        lines: makeLines([{ itemId: item.id, qty: '2', unitCost: '10.00' }]),
        createdByUserId: null,
      })

      const after = getDb()
        .prepare('SELECT status FROM purchase_orders WHERE id = ?')
        .get(po.id) as {
        status: string
      }
      expect(after.status).toBe('billed')
    })

    it('PO: invalid transitions are rejected (confirmed → draft)', () => {
      const supplier = makeSupplier()
      const po = createPurchaseOrder({
        supplierId: supplier.id,
        currencyCode: 'USD',
        createdByUserId: null,
      })
      updatePurchaseOrderStatus(po.id, 'sent')
      updatePurchaseOrderStatus(po.id, 'confirmed')
      expect(() => updatePurchaseOrderStatus(po.id, 'draft')).toThrow(/invalid_status_transition/)
    })

    it('bill: draft → posted → paid is allowed; void of paid is rejected', () => {
      const supplier = makeSupplier()
      const item = makeItem('SKU-BV1')

      const bill = createVendorBill({
        supplierId: supplier.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '5', unitCost: '10.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })
      expect(bill.status).toBe('draft')

      const posted = postVendorBill({ billId: bill.id, postedByUserId: null })
      expect(posted.status).toBe('posted')

      recordPaymentMade({
        supplierId: supplier.id,
        billId: bill.id,
        amount: '50.00',
        currencyCode: 'USD',
        method: 'bank',
        reference: 'TEST-1',
        paidByUserId: null,
      })
      const fullyPaid = getVendorBill(bill.id)
      expect(fullyPaid?.status).toBe('paid')

      // Cannot void a paid bill.
      expect(() => voidVendorBill({ billId: bill.id, voidedByUserId: null })).toThrow(
        /cannot void a paid bill/
      )
    })
  })

  // (b) Decimal rounding invariant ------------------------------------------

  describe('(b) Decimal arithmetic invariants', () => {
    it('line_total = qty × unit_cost to 4dp; total = subtotal + tax', () => {
      const supplier = makeSupplier()
      const item = makeItem('SKU-D1')

      const bill = createVendorBill({
        supplierId: supplier.id,
        currencyCode: 'USD',
        lines: [{ itemId: item.id, qty: '3.5', unitCost: '12.34', taxRate: '10' }],
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })

      // subtotal = 3.5 * 12.34 = 43.1900 (ex-tax)
      // tax = 43.1900 * 10% = 4.319 → document-level PPN, non-IDR rounded
      // to 2 dp = 4.32; total = 43.1900 + 4.3200 = 47.5100
      expect(bill.subtotal).toBe('43.1900')
      expect(bill.taxAmount).toBe('4.3200')
      expect(bill.total).toBe('47.5100')

      // line_total mirrors sales: qty × unit_cost × (1 + tax_rate/100).
      const lines = getVendorBillLines(bill.id)
      expect(lines[0]?.lineTotal).toBe('47.5100')
    })

    it('IDR with 0 decimal places: 1580000 IDR total is exact', () => {
      const supplier = makeSupplier('SUP-IDR', 'IDR')
      const item = makeItem('SKU-IDR')

      const bill = createVendorBill({
        supplierId: supplier.id,
        currencyCode: 'IDR',
        lines: makeLines([{ itemId: item.id, qty: '100', unitCost: '15800' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })

      expect(bill.subtotal).toBe('1580000.0000')
      expect(bill.total).toBe('1580000.0000')
    })

    it('multi-line total = Σ(line_total) and Σ tax exactly', () => {
      const supplier = makeSupplier()
      const i1 = makeItem('SKU-M1')
      const i2 = makeItem('SKU-M2')

      const bill = createVendorBill({
        supplierId: supplier.id,
        currencyCode: 'USD',
        lines: [
          { itemId: i1.id, qty: '2', unitCost: '10.00', taxRate: '10' },
          { itemId: i2.id, qty: '3', unitCost: '5.00', taxRate: '0' },
        ],
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })

      // line1: 2 * 10 = 20.00; line2: 3 * 5 = 15.00 → subtotal 35.00
      // tax = 20 * 10% = 2.00; total = 37.00
      expect(bill.subtotal).toBe('35.0000')
      expect(bill.taxAmount).toBe('2.0000')
      expect(bill.total).toBe('37.0000')
    })
  })

  // (c) postVendorBill receives stock + sets posted --------------------------

  describe('(c) postVendorBill receives stock + sets posted', () => {
    it('on-hand increases by line qty; avg_cost updated; status = posted', () => {
      const supplier = makeSupplier()
      const item = makeItem('SKU-P1')

      const bill = createVendorBill({
        supplierId: supplier.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '10', unitCost: '20.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })

      const posted = postVendorBill({ billId: bill.id, postedByUserId: null })

      expect(posted.status).toBe('posted')
      expect(posted.postedAtUtc).toBeGreaterThan(0)

      const warehouse = ensureDefaultWarehouse()
      const level = getDb()
        .prepare('SELECT qty, avg_cost FROM stock_levels WHERE item_id = ? AND warehouse_id = ?')
        .get(item.id, warehouse.id) as { qty: string; avg_cost: string }
      expect(level.qty).toBe('10.0000')
      // No prior stock → moving-average = unit_cost converted to the IDR
      // base at the bill's locked rate: 20 USD × 15800 = 316000.
      expect(level.avg_cost).toBe('316000.0000')
    })

    it('multi-line post increments each item on-hand correctly', () => {
      const supplier = makeSupplier()
      const i1 = makeItem('SKU-MI1')
      const i2 = makeItem('SKU-MI2')

      const bill = createVendorBill({
        supplierId: supplier.id,
        currencyCode: 'USD',
        lines: [
          { itemId: i1.id, qty: '5', unitCost: '1.00', taxRate: '0' },
          { itemId: i2.id, qty: '10', unitCost: '2.00', taxRate: '0' },
        ],
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })
      postVendorBill({ billId: bill.id, postedByUserId: null })

      const l1 = getDb().prepare('SELECT qty FROM stock_levels WHERE item_id = ?').get(i1.id) as {
        qty: string
      }
      const l2 = getDb().prepare('SELECT qty FROM stock_levels WHERE item_id = ?').get(i2.id) as {
        qty: string
      }
      expect(l1.qty).toBe('5.0000')
      expect(l2.qty).toBe('10.0000')
    })
  })

  // (d) payment allocation + status paid -----------------------------------

  describe('(d) payment allocation + status paid', () => {
    it('partial payment decrements open balance; status stays posted', () => {
      const supplier = makeSupplier()
      const item = makeItem('SKU-PA1')

      const bill = createVendorBill({
        supplierId: supplier.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '5', unitCost: '100.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })
      postVendorBill({ billId: bill.id, postedByUserId: null })

      const payment = recordPaymentMade({
        supplierId: supplier.id,
        billId: bill.id,
        amount: '200.00',
        currencyCode: 'USD',
        method: 'bank',
        reference: 'PARTIAL-1',
        paidByUserId: null,
      })

      expect(payment.amount).toBe('200.0000')
      const after = getVendorBill(bill.id)
      expect(after?.status).toBe('posted')

      const summary = getBillSummary(bill.id)
      expect(summary.openBalance).toBe('300.0000')
      expect(summary.totalPaid).toBe('200.0000')
    })

    it('full payment (Σ payments ≥ total) flips status to paid', () => {
      const supplier = makeSupplier()
      const item = makeItem('SKU-FP1')

      const bill = createVendorBill({
        supplierId: supplier.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '2', unitCost: '100.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })
      postVendorBill({ billId: bill.id, postedByUserId: null })

      recordPaymentMade({
        supplierId: supplier.id,
        billId: bill.id,
        amount: '150.00',
        currencyCode: 'USD',
        method: 'bank',
        reference: 'P1',
        paidByUserId: null,
      })
      expect(getVendorBill(bill.id)?.status).toBe('posted')

      recordPaymentMade({
        supplierId: supplier.id,
        billId: bill.id,
        amount: '50.00',
        currencyCode: 'USD',
        method: 'bank',
        reference: 'P2',
        paidByUserId: null,
      })
      expect(getVendorBill(bill.id)?.status).toBe('paid')

      const summary = getBillSummary(bill.id)
      expect(summary.openBalance).toBe('0.0000')
      expect(summary.totalPaid).toBe('200.0000')
    })
  })

  // (e) overpayment rejected ------------------------------------------------

  describe('(e) overpayment rejected', () => {
    it('recordPaymentMade rejects when payment > open_balance', () => {
      const supplier = makeSupplier()
      const item = makeItem('SKU-OP1')

      const bill = createVendorBill({
        supplierId: supplier.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '2', unitCost: '100.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })
      postVendorBill({ billId: bill.id, postedByUserId: null })

      expect(() =>
        recordPaymentMade({
          supplierId: supplier.id,
          billId: bill.id,
          amount: '300.00',
          currencyCode: 'USD',
          method: 'bank',
          reference: 'OVERPAY',
          paidByUserId: null,
        })
      ).toThrow(/overpayment/)
    })

    it('partial then over-top-up is rejected', () => {
      const supplier = makeSupplier()
      const item = makeItem('SKU-OP2')

      const bill = createVendorBill({
        supplierId: supplier.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '1', unitCost: '100.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })
      postVendorBill({ billId: bill.id, postedByUserId: null })

      recordPaymentMade({
        supplierId: supplier.id,
        billId: bill.id,
        amount: '60.00',
        currencyCode: 'USD',
        method: 'bank',
        reference: 'PARTIAL',
        paidByUserId: null,
      })

      // Open = 40; 50 is over.
      expect(() =>
        recordPaymentMade({
          supplierId: supplier.id,
          billId: bill.id,
          amount: '50.00',
          currencyCode: 'USD',
          method: 'bank',
          reference: 'TOPUP',
          paidByUserId: null,
        })
      ).toThrow(/overpayment/)
    })
  })

  // (f) AP aging ------------------------------------------------------------

  describe('(f) AP aging buckets', () => {
    it('buckets bills by days past due (0-30 / 31-60 / 61-90 / 90+)', () => {
      const supplier = makeSupplier()
      const item = makeItem('SKU-AP1')

      const asOf = Math.floor(Date.now() / 1000)
      const dueOffsets = [-10, -45, -75, -120]

      for (const daysAgo of dueOffsets) {
        const due = asOf + daysAgo * ONE_DAY
        const bill = createVendorBill({
          supplierId: supplier.id,
          currencyCode: 'USD',
          lines: makeLines([{ itemId: item.id, qty: '1', unitCost: '100.00' }]),
          dueAtUtc: due,
          createdByUserId: null,
        })
        postVendorBill({ billId: bill.id, postedByUserId: null })
      }

      const aging = getAPAgings({ asOf })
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

    it('paid bills are excluded from aging', () => {
      const supplier = makeSupplier()
      const item = makeItem('SKU-AP2')

      const asOf = Math.floor(Date.now() / 1000)
      const due = asOf - 10 * ONE_DAY

      const bill = createVendorBill({
        supplierId: supplier.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '1', unitCost: '100.00' }]),
        dueAtUtc: due,
        createdByUserId: null,
      })
      postVendorBill({ billId: bill.id, postedByUserId: null })
      recordPaymentMade({
        supplierId: supplier.id,
        billId: bill.id,
        amount: '100.00',
        currencyCode: 'USD',
        method: 'bank',
        reference: 'FULL',
        paidByUserId: null,
      })

      const aging = getAPAgings({ asOf })
      expect(aging.total).toBe('0.0000')
      expect(aging.counts.b0_30).toBe(0)
    })
  })

  // (g) void restores stock + only when unpaid -----------------------------

  describe('(g) voidVendorBill restores stock + only when unpaid', () => {
    it('void restores stock and flips status to void', () => {
      const supplier = makeSupplier()
      const item = makeItem('SKU-VR1')
      const warehouse = ensureDefaultWarehouse()

      const bill = createVendorBill({
        supplierId: supplier.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '5', unitCost: '10.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })
      postVendorBill({ billId: bill.id, postedByUserId: null })

      const levelAfterPost = getDb()
        .prepare('SELECT qty FROM stock_levels WHERE item_id = ?')
        .get(item.id) as { qty: string }
      expect(levelAfterPost.qty).toBe('5.0000')

      voidVendorBill({ billId: bill.id, voidedByUserId: null })

      const levelAfterVoid = getDb()
        .prepare('SELECT qty FROM stock_levels WHERE item_id = ?')
        .get(item.id) as { qty: string }
      expect(levelAfterVoid.qty).toBe('0.0000')

      const billRow = getVendorBill(bill.id)
      expect(billRow?.status).toBe('void')
      void warehouse
    })

    it('void is rejected when bill is already paid', () => {
      const supplier = makeSupplier()
      const item = makeItem('SKU-VR2')

      const bill = createVendorBill({
        supplierId: supplier.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '2', unitCost: '50.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })
      postVendorBill({ billId: bill.id, postedByUserId: null })
      recordPaymentMade({
        supplierId: supplier.id,
        billId: bill.id,
        amount: '100.00',
        currencyCode: 'USD',
        method: 'bank',
        reference: 'PAY',
        paidByUserId: null,
      })

      expect(() => voidVendorBill({ billId: bill.id, voidedByUserId: null })).toThrow(
        /cannot void a paid bill/
      )
    })
  })

  // (h) a failing receive on post rolls back the WHOLE post ----------------

  describe('(h) a failing receive rolls back the entire bill post', () => {
    it('when one line item is soft-deleted, NO stock is received for any line and bill stays draft', () => {
      const supplier = makeSupplier()
      const i1 = makeItem('SKU-IS1')
      const i2 = makeItem('SKU-IS2')

      const bill = createVendorBill({
        supplierId: supplier.id,
        currencyCode: 'USD',
        lines: [
          { itemId: i1.id, qty: '5', unitCost: '10.00', taxRate: '0' },
          { itemId: i2.id, qty: '10', unitCost: '5.00', taxRate: '0' },
        ],
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })

      // Soft-delete i2 so receiveStock throws item_not_found during post.
      softDeleteItem(i2.id)

      expect(() => postVendorBill({ billId: bill.id, postedByUserId: null })).toThrow(
        /item_not_found/
      )

      // i1 must NOT have been received (rollback semantics).
      const l1 = getDb().prepare('SELECT qty FROM stock_levels WHERE item_id = ?').get(i1.id) as
        | { qty: string }
        | undefined
      expect(l1 ?? { qty: '0.0000' }).toEqual({ qty: '0.0000' })

      // Bill must remain in draft.
      const billRow = getVendorBill(bill.id)
      expect(billRow?.status).toBe('draft')
      expect(billRow?.postedAtUtc).toBeNull()
    })
  })

  // FX snapshot --------------------------------------------------------------

  describe('FX snapshot at line creation', () => {
    it('createVendorBill captures fxRateLocked + fxRateLockedAt when provided', () => {
      const supplier = makeSupplier()
      const item = makeItem('SKU-FX1')

      const now = Math.floor(Date.now() / 1000)
      const bill = createVendorBill({
        supplierId: supplier.id,
        currencyCode: 'USD',
        fxRateLocked: '15800',
        fxRateLockedAt: now,
        lines: makeLines([{ itemId: item.id, qty: '1', unitCost: '100.00' }]),
        dueAtUtc: now + ONE_DAY,
        createdByUserId: null,
      })

      expect(bill.fxRateLocked).toBe('15800')
      expect(bill.fxRateLockedAt).toBe(now)
    })

    it('createVendorBill defaults fxRateLocked to "1" when omitted (single-currency case)', () => {
      const supplier = makeSupplier('SUP-IDR', 'IDR')
      const item = makeItem('SKU-FX2')

      const bill = createVendorBill({
        supplierId: supplier.id,
        currencyCode: 'IDR',
        lines: makeLines([{ itemId: item.id, qty: '1', unitCost: '100.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })

      expect(bill.fxRateLocked).toBe('1')
    })
  })

  // Bill summary ----------------------------------------------------------

  describe('getBillSummary', () => {
    it('openBalance = total − Σ payments (4dp)', () => {
      const supplier = makeSupplier()
      const item = makeItem('SKU-SUM1')

      const bill = createVendorBill({
        supplierId: supplier.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '3', unitCost: '100.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })
      postVendorBill({ billId: bill.id, postedByUserId: null })

      const summary = getBillSummary(bill.id)
      expect(summary.total).toBe('300.0000')
      expect(summary.totalPaid).toBe('0.0000')
      expect(summary.openBalance).toBe('300.0000')

      recordPaymentMade({
        supplierId: supplier.id,
        billId: bill.id,
        amount: '123.45',
        currencyCode: 'USD',
        method: 'bank',
        reference: 'TX',
        paidByUserId: null,
      })

      const s2 = getBillSummary(bill.id)
      expect(s2.totalPaid).toBe('123.4500')
      expect(s2.openBalance).toBe('176.5500')
    })
  })

  // PDF stub -------------------------------------------------------------

  describe('PDF stub', () => {
    it('generateBillPdf writes a printable HTML file', () => {
      const supplier = makeSupplier()
      const item = makeItem('SKU-PDF1')

      const bill = createVendorBill({
        supplierId: supplier.id,
        currencyCode: 'USD',
        lines: makeLines([{ itemId: item.id, qty: '1', unitCost: '100.00' }]),
        dueAtUtc: Math.floor(Date.now() / 1000) + ONE_DAY,
        createdByUserId: null,
      })

      const result = generateBillPdf(bill.id, '/tmp/erp-purchasing-test')
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error('pdf failed')
      expect(result.path).toContain('vendor-bill-')
      expect(result.path).toContain('.html')
    })

    it('generateBillPdf returns ok:false for a missing bill', () => {
      const result = generateBillPdf('does-not-exist', '/tmp/erp-purchasing-test')
      expect(result.ok).toBe(false)
      if (result.ok) throw new Error('expected failure')
      expect(result.reason).toContain('vendor_bill_not_found')
    })
  })

  // PO document date (Task 2) ------------------------------------------------

  describe('PO document date (issuedAtUtc)', () => {
    it('createPurchaseOrder stores the supplied date and numbers the PO in that year', () => {
      const supplier = makeSupplier()
      const past = Math.floor(new Date(2022, 5, 15, 12).getTime() / 1000)
      const po = createPurchaseOrder({
        supplierId: supplier.id,
        currencyCode: 'USD',
        issuedAtUtc: past,
        createdByUserId: null,
      })
      expect(po.issuedAtUtc).toBe(past)
      expect(po.documentNumber).toMatch(/2022/)
      // Stored on the row as the supplied epoch, not "now".
      const row = getDb()
        .prepare('SELECT issued_at_utc, created_at FROM purchase_orders WHERE id = ?')
        .get(po.id) as { issued_at_utc: number; created_at: number }
      expect(row.issued_at_utc).toBe(past)
      expect(row.created_at).not.toBe(past)
    })

    it('createPurchaseOrder omits issuedAtUtc → row defaults to "now" (no NULL)', () => {
      const supplier = makeSupplier()
      const before = Math.floor(Date.now() / 1000) - 5
      const po = createPurchaseOrder({
        supplierId: supplier.id,
        currencyCode: 'USD',
        createdByUserId: null,
      })
      const after = Math.floor(Date.now() / 1000) + 5
      expect(po.issuedAtUtc).not.toBeNull()
      expect(po.issuedAtUtc).toBeGreaterThanOrEqual(before)
      expect(po.issuedAtUtc).toBeLessThanOrEqual(after)
    })

    it('listPurchaseOrders returns issuedAtUtc (and the date filter uses coalesce)', () => {
      const supplier = makeSupplier()
      const past = Math.floor(new Date(2023, 0, 15, 12).getTime() / 1000)
      createPurchaseOrder({
        supplierId: supplier.id,
        currencyCode: 'USD',
        issuedAtUtc: past,
        createdByUserId: null,
      })
      const rows = listPurchaseOrders({})
      expect(rows.length).toBeGreaterThan(0)
      expect(rows[0]?.issuedAtUtc).toBe(past)

      // coalesce(issued_at_utc, created_at): a from/to filter on 2023
      // must include the back-dated PO regardless of when it was created.
      const from = Math.floor(new Date(2023, 0, 1).getTime() / 1000)
      const to = Math.floor(new Date(2023, 11, 31, 23, 59, 59).getTime() / 1000)
      const in2023 = listPurchaseOrders({ from, to })
      expect(in2023.some((r) => r.issuedAtUtc === past)).toBe(true)
    })

    it('updatePurchaseOrder on a draft accepts a new document date', () => {
      const supplier = makeSupplier()
      const po = createPurchaseOrder({
        supplierId: supplier.id,
        currencyCode: 'USD',
        createdByUserId: null,
      })
      const newDate = Math.floor(new Date(2024, 2, 10, 9).getTime() / 1000)
      const updated = updatePurchaseOrder({ id: po.id, issuedAtUtc: newDate })
      expect(updated.issuedAtUtc).toBe(newDate)
      expect(getPurchaseOrder(po.id)?.issuedAtUtc).toBe(newDate)
    })

    it('updatePurchaseOrder on a sent/confirmed PO rejects an issuedAtUtc change', () => {
      const supplier = makeSupplier()
      const po = createPurchaseOrder({
        supplierId: supplier.id,
        currencyCode: 'USD',
        createdByUserId: null,
      })
      updatePurchaseOrderStatus(po.id, 'sent')
      const newDate = Math.floor(new Date(2024, 2, 10, 9).getTime() / 1000)
      expect(() => updatePurchaseOrder({ id: po.id, issuedAtUtc: newDate })).toThrow(
        /cannot_change_date_on_sent_po/
      )
      // Date is untouched.
      expect(getPurchaseOrder(po.id)?.issuedAtUtc).toBe(po.issuedAtUtc)

      updatePurchaseOrderStatus(po.id, 'confirmed')
      expect(() => updatePurchaseOrder({ id: po.id, issuedAtUtc: newDate })).toThrow(
        /cannot_change_date_on_confirmed_po/
      )
    })
  })
})
