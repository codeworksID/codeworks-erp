/**
 * Parity — Retail POS (add-on `pos`): pos:findItems, pos:currentShift,
 * pos:listShifts, pos:openShift, pos:closeShift, pos:sell,
 * pos:listShiftSales.
 *
 * Runs against the Rust core.
 *
 * Covered:
 *   - findItems: exact barcode / SKU (NOCASE) scan first, then LIKE on
 *     name / SKU with %, _ escaped, ORDER BY name (binary), limit (cap 50),
 *     inactive and deleted items hidden, on-hand as a REAL sum, services
 *     without on-hand;
 *   - shifts: one open shift per till, SHIFT-nnnnn numbering from the row
 *     count, the float, live expected cash, close with over / short posted
 *     to 5970 Selisih Kas (none when exact), notes cleanup, audit rows;
 *   - sell: draft → posted → paid sales invoice in one transaction (stock
 *     issued, COGS, PPN, AR, cash and non-cash payments), the walk-in
 *     customer created once, change, every refusal rolled back whole;
 *   - the period lock on sell and on close;
 *   - shifts are not owned: any signed-in user may close or read another
 *     cashier's shift (a known quirk, asserted as it is);
 *   - request validation and the IPC guard (sign-in; staff may use the till).
 *
 * Every instant is T0 (2027-01-15T08:00Z) or a few minutes later: the
 * same local day from UTC-8 to UTC+14, so document numbers (yearly) and
 * the period lock hold in every zone.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ADMIN_WINDOW, invokeOutcome, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import {
  auditFor,
  counts,
  GUEST_WINDOW,
  insertMainWarehouse,
  insertSellItem,
  insertStock,
  journalsFor,
  MAIN_WH,
  moduleError,
  NANOID,
  stockOf,
  unauthenticated,
} from './projects-kit'

const POS_CHANNELS = [
  'pos:findItems',
  'pos:currentShift',
  'pos:listShifts',
  'pos:openShift',
  'pos:closeShift',
  'pos:sell',
  'pos:listShiftSales',
  'pos:scannerStatus',
] as const

/** Tables a refused POS call must leave untouched. */
const WRITTEN = [
  'pos_shifts',
  'pos_sales',
  'sales_invoices',
  'sales_invoice_lines',
  'payments_received',
  'customers',
  'stock_movements',
  'journal_entries',
  'journal_entry_lines',
  'audit_log',
]

interface ShiftView {
  id: string
  number: string
  cashierUserId: string | null
  cashAccountCode: string
  openedAt: number
  openingCash: string
  closedAt: number | null
  expectedCash: string
  countedCash: string | null
  difference: string | null
  salesCount: number
  salesTotal: string
  cashSales: string
  otherSales: string
}

function shift(over: Partial<ShiftView> & { id: string; cashierUserId: string }): ShiftView {
  return {
    number: 'SHIFT-00001',
    cashAccountCode: '1100',
    openedAt: T0,
    openingCash: '500000.0000',
    closedAt: null,
    expectedCash: '500000.0000',
    countedCash: null,
    difference: null,
    salesCount: 0,
    salesTotal: '0.0000',
    cashSales: '0.0000',
    otherSales: '0.0000',
    ...over,
  }
}

describe.each(BACKENDS)('pos ($name backend)', (backend) => {
  let rootId = ''
  let staffId = ''

  afterEach(async () => {
    await backend.stop()
  })

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  /** Warehouse MAIN, a stock item (10 @ 8000, barcode 899001) and a service. */
  async function seedShop(): Promise<void> {
    await insertMainWarehouse(backend)
    await insertSellItem(backend, {
      id: 'it-a',
      sku: 'SKU-A',
      name: 'Apel',
      sellPrice: '12500',
      barcode: '899001',
      defaultCost: '8000',
    })
    await insertSellItem(backend, {
      id: 'it-s',
      sku: 'SVC-1',
      name: 'Bungkus',
      sellPrice: '2000',
      itemType: 'service',
    })
    await insertStock(backend, 'it-a', '10', '8000')
  }

  async function openShift(payload: Envelope = { openingCash: '500000' }, sender = ADMIN_WINDOW) {
    const res = await call('pos:openShift', payload, sender)
    expect(res.ok).toBe(true)
    return (res.shift as ShiftView).id
  }

  async function snapshot(): Promise<Record<string, number>> {
    return counts(backend, WRITTEN)
  }

  describe('on any install', () => {
    beforeEach(async () => {
      await backend.start()
      await backend.setNow(T0)
      ;({ rootId, staffId } = await signInBoth(backend))
      await seedShop()
    })

    // ── findItems ───────────────────────────────────────────────────────

    describe('pos:findItems', () => {
      const APEL = {
        id: 'it-a',
        sku: 'SKU-A',
        barcode: '899001',
        name: 'Apel',
        uom: 'pcs',
        sellPrice: '12500.0000',
        itemType: 'stock',
        onHand: '10.0000',
      }

      async function moreItems(): Promise<void> {
        await insertSellItem(backend, {
          id: 'it-x',
          sku: 'X_1',
          name: 'Apel nonaktif',
          isActive: false,
        })
        await insertSellItem(backend, { id: 'it-d', sku: 'D-1', name: 'Apel hapus', deletedAt: T0 })
        await insertSellItem(backend, {
          id: 'it-b',
          sku: 'sku-b',
          name: 'apel b',
          sellPrice: '1.23456',
        })
        await insertSellItem(backend, { id: 'it-c', sku: 'C%1', name: 'C100% Apel' })
        // Stock in two warehouses: on-hand is the sum over all of them.
        await backend.exec(
          "INSERT INTO warehouses (id, code, name, is_default) VALUES ('wh-2', 'WH2', 'Gudang 2', 0)"
        )
        await insertStock(backend, 'it-b', '1.5', '10')
        await insertStock(backend, 'it-b', '2.25', '10', 'wh-2')
      }

      it('answers an exact barcode scan with that one item', async () => {
        const res = await call('pos:findItems', { query: '899001' })
        expect(res).toEqual({ ok: true, items: [APEL] })
        expect(Object.keys(res)).toEqual(['ok', 'items'])
        expect(Object.keys((res.items as Envelope[])[0] as Envelope)).toEqual([
          'id',
          'sku',
          'barcode',
          'name',
          'uom',
          'sellPrice',
          'itemType',
          'onHand',
        ])
      })

      it('matches the SKU exactly regardless of case, after trimming the query', async () => {
        await moreItems()
        expect(await call('pos:findItems', { query: '  sku-a ' })).toEqual({
          ok: true,
          items: [APEL],
        })
      })

      it('falls back to name / SKU contains, ordered by name (binary), active only', async () => {
        await moreItems()
        expect(await call('pos:findItems', { query: 'apel' })).toEqual({
          ok: true,
          items: [
            APEL,
            {
              id: 'it-c',
              sku: 'C%1',
              barcode: null,
              name: 'C100% Apel',
              uom: 'pcs',
              sellPrice: '0.0000',
              itemType: 'stock',
              onHand: '0.0000',
            },
            {
              id: 'it-b',
              sku: 'sku-b',
              barcode: null,
              name: 'apel b',
              uom: 'pcs',
              sellPrice: '1.2346',
              itemType: 'stock',
              onHand: '3.7500',
            },
          ],
        })
      })

      it('applies the limit to the contains search', async () => {
        await moreItems()
        const res = await call('pos:findItems', { query: 'apel', limit: 2 })
        expect((res.items as Envelope[]).map((i) => i.id)).toEqual(['it-a', 'it-c'])
      })

      it('escapes % and _ in the contains search', async () => {
        await moreItems()
        const pct = await call('pos:findItems', { query: '%' })
        expect((pct.items as Envelope[]).map((i) => i.id)).toEqual(['it-c'])
        // The only SKU with "_" is inactive.
        expect(await call('pos:findItems', { query: '_' })).toEqual({ ok: true, items: [] })
        expect(await call('pos:findItems', { query: 'X_1' })).toEqual({ ok: true, items: [] })
      })

      it('answers a service without on-hand', async () => {
        expect(await call('pos:findItems', { query: 'bungkus' })).toEqual({
          ok: true,
          items: [
            {
              id: 'it-s',
              sku: 'SVC-1',
              barcode: null,
              name: 'Bungkus',
              uom: 'pcs',
              sellPrice: '2000.0000',
              itemType: 'service',
              onHand: null,
            },
          ],
        })
      })

      it('answers nothing for a blank query or no match', async () => {
        expect(await call('pos:findItems', { query: '   ' })).toEqual({ ok: true, items: [] })
        expect(await call('pos:findItems', { query: '' })).toEqual({ ok: true, items: [] })
        expect(await call('pos:findItems', { query: 'zzz' })).toEqual({ ok: true, items: [] })
      })
    })

    // ── shifts ──────────────────────────────────────────────────────────

    describe('pos:openShift / pos:currentShift', () => {
      it('answers null while no shift is open', async () => {
        const res = await call('pos:currentShift', {})
        expect(res).toEqual({ ok: true, shift: null })
        expect(Object.keys(res)).toEqual(['ok', 'shift'])
      })

      it('opens a shift on 1100 Kas with the float, audited', async () => {
        const res = await call('pos:openShift', { openingCash: '500000' })
        const id = (res.shift as ShiftView).id
        expect(id).toMatch(NANOID)
        const expected = shift({ id, cashierUserId: rootId })
        expect(res).toEqual({ ok: true, shift: expected })
        expect(Object.keys(res.shift as Envelope)).toEqual([
          'id',
          'number',
          'cashierUserId',
          'cashAccountCode',
          'openedAt',
          'openingCash',
          'closedAt',
          'expectedCash',
          'countedCash',
          'difference',
          'salesCount',
          'salesTotal',
          'cashSales',
          'otherSales',
        ])
        expect(await call('pos:currentShift', {})).toEqual({ ok: true, shift: expected })
        expect(
          await backend.sql(
            `SELECT s.number, s.cashier_user_id, a.code, s.opened_at, s.opening_cash, s.closed_at,
                    s.expected_cash, s.counted_cash, s.difference_entry_id, s.notes
               FROM pos_shifts s JOIN chart_of_accounts a ON a.id = s.cash_account_id`
          )
        ).toEqual([
          {
            number: 'SHIFT-00001',
            cashier_user_id: rootId,
            code: '1100',
            opened_at: T0,
            opening_cash: '500000.0000',
            closed_at: null,
            expected_cash: null,
            counted_cash: null,
            difference_entry_id: null,
            notes: null,
          },
        ])
        // Opening posts nothing: the float is already in the cash account.
        expect(await counts(backend, ['journal_entries'])).toEqual({ journal_entries: 0 })
        expect(await auditFor(backend, ['pos_shift'])).toEqual([
          {
            actor: rootId,
            entity: 'pos_shift',
            entityId: id,
            action: 'create',
            before: null,
            after: expected,
          },
        ])
      })

      it('opens on another cash account (1110 Bank) and rounds the float half-up to 4 dp', async () => {
        const res = await call('pos:openShift', { openingCash: '0.00005', cashAccountCode: '1110' })
        expect(res).toEqual({
          ok: true,
          shift: shift({
            id: (res.shift as ShiftView).id,
            cashierUserId: rootId,
            cashAccountCode: '1110',
            openingCash: '0.0001',
            expectedCash: '0.0001',
          }),
        })
      })

      it('keeps a large float exact', async () => {
        const res = await call('pos:openShift', { openingCash: '123456789012345.6789' })
        expect((res.shift as ShiftView).openingCash).toBe('123456789012345.6789')
        expect((res.shift as ShiftView).expectedCash).toBe('123456789012345.6789')
      })

      it('refuses a second open shift, writing nothing', async () => {
        await openShift()
        const before = await snapshot()
        expect(await call('pos:openShift', { openingCash: '1' }, STAFF_WINDOW)).toEqual(
          moduleError('POS_CONFLICT', 'shift_already_open')
        )
        expect(await snapshot()).toEqual(before)
      })

      it('refuses an account that is not a cash account, writing nothing', async () => {
        const before = await snapshot()
        for (const code of ['4100', '1999']) {
          expect(await call('pos:openShift', { openingCash: '1', cashAccountCode: code })).toEqual(
            moduleError('POS_INVALID_INPUT', `invalid_cash_account: ${code}`)
          )
        }
        // 1100 / 1110 were registered as cash accounts by the lookup.
        expect(await snapshot()).toEqual(before)
      })

      it('numbers shifts from the row count and records the cashier', async () => {
        const first = await openShift()
        await call('pos:closeShift', { countedCash: '500000' })
        await backend.setNow(T0 + 60)
        const res = await call('pos:openShift', { openingCash: '0' }, STAFF_WINDOW)
        expect(res).toEqual({
          ok: true,
          shift: shift({
            id: (res.shift as ShiftView).id,
            number: 'SHIFT-00002',
            cashierUserId: staffId,
            openedAt: T0 + 60,
            openingCash: '0.0000',
            expectedCash: '0.0000',
          }),
        })
        expect((res.shift as ShiftView).id).not.toBe(first)
      })
    })

    // ── sell ────────────────────────────────────────────────────────────

    describe('pos:sell', () => {
      it('rings up a cash sale: invoice posted and paid, stock out, ledger, change', async () => {
        const shiftId = await openShift()
        const res = await call('pos:sell', {
          lines: [
            { itemId: 'it-a', qty: '2', unitPrice: '12500' },
            { itemId: 'it-s', qty: '1', unitPrice: '2000' },
          ],
          taxRate: '11',
          cashTendered: '50000',
        })
        const saleId = res.saleId as string
        const invoiceId = res.invoiceId as string
        expect(saleId).toMatch(NANOID)
        expect(invoiceId).toMatch(NANOID)
        expect(res).toEqual({
          ok: true,
          saleId,
          invoiceId,
          documentNumber: 'INV-001/2027',
          total: '29970.0000',
          cashPaid: '29970.0000',
          otherPaid: '0.0000',
          change: '20030.0000',
        })
        expect(Object.keys(res)).toEqual([
          'ok',
          'saleId',
          'invoiceId',
          'documentNumber',
          'total',
          'cashPaid',
          'otherPaid',
          'change',
        ])

        // The walk-in customer, created on first use.
        const customers = await backend.sql<{ id: string }>(
          'SELECT id, code, name, default_currency, created_by_user_id FROM customers'
        )
        const walkIn = customers[0]?.id as string
        expect(customers).toEqual([
          {
            id: walkIn,
            code: 'POS-UMUM',
            name: 'Pelanggan Umum',
            default_currency: 'IDR',
            created_by_user_id: rootId,
          },
        ])
        expect(
          await backend.sql(
            `SELECT id, document_number, customer_id, currency_code, subtotal, tax_amount, total, status,
                    issued_at_utc, due_at_utc, posted_at_utc, created_by_user_id FROM sales_invoices`
          )
        ).toEqual([
          {
            id: invoiceId,
            document_number: 'INV-001/2027',
            customer_id: walkIn,
            currency_code: 'IDR',
            subtotal: '27000.0000',
            tax_amount: '2970.0000',
            total: '29970.0000',
            status: 'paid',
            issued_at_utc: T0,
            due_at_utc: T0,
            posted_at_utc: T0,
            created_by_user_id: rootId,
          },
        ])
        expect(
          await backend.sql(
            'SELECT item_id, qty, unit_price, line_total, tax_rate FROM sales_invoice_lines ORDER BY rowid'
          )
        ).toEqual([
          {
            item_id: 'it-a',
            qty: '2.0000',
            unit_price: '12500.0000',
            line_total: '27750.0000',
            tax_rate: '11',
          },
          {
            item_id: 'it-s',
            qty: '1.0000',
            unit_price: '2000.0000',
            line_total: '2220.0000',
            tax_rate: '11',
          },
        ])
        const payments = await backend.sql<{ id: string }>(
          `SELECT id, customer_id, amount, amount_base, applied_to_invoice_id, paid_at_utc, method,
                  cash_account_code, created_by_user_id FROM payments_received ORDER BY rowid`
        )
        const payId = payments[0]?.id as string
        expect(payments).toEqual([
          {
            id: payId,
            customer_id: walkIn,
            amount: '29970.0000',
            amount_base: '29970.0000',
            applied_to_invoice_id: invoiceId,
            paid_at_utc: T0,
            method: 'cash',
            cash_account_code: '1100',
            created_by_user_id: rootId,
          },
        ])
        expect(await journalsFor(backend, invoiceId)).toEqual([
          {
            refType: 'sales_invoice',
            ts: T0,
            memo: 'Sales invoice INV-001/2027',
            lines: [
              { code: '1200', debit: '29970.0000', credit: '0.0000' },
              { code: '1300', debit: '0.0000', credit: '16000.0000' },
              { code: '2200', debit: '0.0000', credit: '2970.0000' },
              { code: '4100', debit: '0.0000', credit: '27000.0000' },
              { code: '5100', debit: '16000.0000', credit: '0.0000' },
            ],
          },
        ])
        expect(await journalsFor(backend, payId)).toEqual([
          {
            refType: 'payment_received',
            ts: T0,
            memo: 'Payment for invoice INV-001/2027',
            lines: [
              { code: '1100', debit: '29970.0000', credit: '0.0000' },
              { code: '1200', debit: '0.0000', credit: '29970.0000' },
            ],
          },
        ])
        expect(await stockOf(backend, 'it-a')).toEqual({ qty: '8.0000', avgCost: '8000.0000' })
        expect(
          await backend.sql(
            'SELECT item_id, warehouse_id, qty_in, qty_out, unit_cost, ref_type, ref_id, ts_utc FROM stock_movements'
          )
        ).toEqual([
          {
            item_id: 'it-a',
            warehouse_id: MAIN_WH,
            qty_in: '0.0000',
            qty_out: '2.0000',
            unit_cost: '8000.0000',
            ref_type: 'sales_invoice',
            ref_id: invoiceId,
            ts_utc: T0,
          },
        ])
        expect(await backend.sql('SELECT * FROM pos_sales')).toEqual([
          {
            id: saleId,
            shift_id: shiftId,
            invoice_id: invoiceId,
            total: '29970.0000',
            cash_paid: '29970.0000',
            other_paid: '0.0000',
            other_method: null,
            cash_tendered: '50000.0000',
            change: '20030.0000',
            created_at: T0,
          },
        ])
        // The shift's live totals.
        expect(await call('pos:currentShift', {})).toEqual({
          ok: true,
          shift: shift({
            id: shiftId,
            cashierUserId: rootId,
            expectedCash: '529970.0000',
            salesCount: 1,
            salesTotal: '29970.0000',
            cashSales: '29970.0000',
          }),
        })
        // pos:sell writes no audit row of its own; the sales / masters /
        // inventory services do.
        expect(
          await backend.sql<{ entity: string; action: string }>(
            "SELECT entity, action FROM audit_log WHERE entity NOT IN ('auth', 'pos_shift') ORDER BY rowid"
          )
        ).toEqual([
          { entity: 'customer', action: 'create' },
          { entity: 'sales_invoice', action: 'create' },
          { entity: 'stock_movement', action: 'create' },
          { entity: 'journal_entry', action: 'create' },
          { entity: 'sales_invoice', action: 'update' },
          { entity: 'journal_entry', action: 'create' },
          { entity: 'payment_received', action: 'create' },
        ])
      })

      it('names the walk-in customer in English outside Indonesia', async () => {
        expect(
          await call('region:apply', {
            country: 'US',
            baseCurrency: 'USD',
            timezone: 'America/New_York',
            fiscalYearStartMonth: 1,
          })
        ).toMatchObject({ ok: true })
        await openShift()
        const sold = await call('pos:sell', {
          lines: [{ itemId: 'it-s', qty: '1', unitPrice: '20' }],
          taxRate: '0',
          cashTendered: '20',
        })
        expect(sold).toMatchObject({ ok: true })
        expect(await backend.sql('SELECT code, name FROM customers')).toEqual([
          { code: 'POS-UMUM', name: 'Walk-in customer' },
        ])
      })

      it('splits a non-cash part into 1110 Bank and reuses the walk-in customer', async () => {
        await openShift()
        await call('pos:sell', {
          lines: [{ itemId: 'it-s', qty: '1', unitPrice: '2000' }],
          taxRate: '0',
          cashTendered: '2000',
        })
        const res = await call('pos:sell', {
          lines: [{ itemId: 'it-a', qty: '1', unitPrice: '10000.005' }],
          taxRate: '0',
          other: { method: 'qris', amount: '4000' },
          cashTendered: '10000',
        })
        expect(res).toEqual({
          ok: true,
          saleId: res.saleId,
          invoiceId: res.invoiceId,
          documentNumber: 'INV-002/2027',
          total: '10000.0050',
          cashPaid: '6000.0050',
          otherPaid: '4000.0000',
          change: '3999.9950',
        })
        expect(await counts(backend, ['customers'])).toEqual({ customers: 1 })
        expect(
          await backend.sql(
            'SELECT amount, method, cash_account_code FROM payments_received WHERE applied_to_invoice_id = ? ORDER BY rowid',
            [res.invoiceId]
          )
        ).toEqual([
          { amount: '4000.0000', method: 'qris', cash_account_code: '1110' },
          { amount: '6000.0050', method: 'cash', cash_account_code: '1100' },
        ])
        expect(
          await backend.sql('SELECT status FROM sales_invoices WHERE id = ?', [res.invoiceId])
        ).toEqual([{ status: 'paid' }])
      })

      it('records no cash payment when the non-cash part covers the total', async () => {
        await openShift()
        const res = await call('pos:sell', {
          lines: [{ itemId: 'it-s', qty: '1', unitPrice: '2000' }],
          taxRate: '0',
          other: { method: 'transfer', amount: '2000', accountCode: '1100' },
          cashTendered: '0',
        })
        expect(res).toEqual({
          ok: true,
          saleId: res.saleId,
          invoiceId: res.invoiceId,
          documentNumber: 'INV-001/2027',
          total: '2000.0000',
          cashPaid: '0.0000',
          otherPaid: '2000.0000',
          change: '0.0000',
        })
        expect(
          await backend.sql('SELECT amount, method, cash_account_code FROM payments_received')
        ).toEqual([{ amount: '2000.0000', method: 'transfer', cash_account_code: '1100' }])
        expect(await backend.sql('SELECT other_method FROM pos_sales')).toEqual([
          { other_method: 'transfer' },
        ])
      })

      it('sells to a chosen customer', async () => {
        await openShift()
        await backend.exec(
          "INSERT INTO customers (id, code, name, default_currency, created_at, updated_at) VALUES ('cus-1', 'C-1', 'Budi', 'IDR', 0, 0)"
        )
        const res = await call('pos:sell', {
          lines: [{ itemId: 'it-s', qty: '1', unitPrice: '2000' }],
          taxRate: '0',
          customerId: 'cus-1',
          cashTendered: '2000',
        })
        expect(res.ok).toBe(true)
        expect(await backend.sql('SELECT code FROM customers ORDER BY code')).toEqual([
          { code: 'C-1' },
        ])
        expect(await backend.sql('SELECT customer_id FROM sales_invoices')).toEqual([
          { customer_id: 'cus-1' },
        ])
      })

      it('rounds each amount half-up to 4 dp', async () => {
        await openShift({ openingCash: '0' })
        const a = await call('pos:sell', {
          lines: [{ itemId: 'it-a', qty: '3', unitPrice: '0.00005' }],
          taxRate: '0',
          cashTendered: '1',
        })
        expect([a.total, a.cashPaid, a.change]).toEqual(['0.0002', '0.0002', '0.9998'])
        const b = await call('pos:sell', {
          lines: [{ itemId: 'it-s', qty: '1', unitPrice: '0.00045' }],
          taxRate: '11',
          cashTendered: '0.0005',
        })
        expect([b.total, b.cashPaid, b.change]).toEqual(['0.0005', '0.0005', '0.0000'])
        expect(
          await backend.sql('SELECT subtotal, tax_amount, total FROM sales_invoices ORDER BY rowid')
        ).toEqual([
          { subtotal: '0.0002', tax_amount: '0.0000', total: '0.0002' },
          { subtotal: '0.0005', tax_amount: '0.0000', total: '0.0005' },
        ])
      })

      it('keeps a large sale exact (PPN in IDR rounds down to whole rupiah)', async () => {
        await openShift({ openingCash: '0' })
        const res = await call('pos:sell', {
          lines: [{ itemId: 'it-s', qty: '1', unitPrice: '999999999999.99' }],
          taxRate: '12',
          cashTendered: '2000000000000',
        })
        // 999999999999.99 × 12% = 119999999999.9988 → 119999999999.
        expect([res.total, res.cashPaid, res.change]).toEqual([
          '1119999999998.9900',
          '1119999999998.9900',
          '880000000001.0100',
        ])
        expect(await backend.sql('SELECT subtotal, tax_amount FROM sales_invoices')).toEqual([
          { subtotal: '999999999999.9900', tax_amount: '119999999999.0000' },
        ])
      })

      it('refuses without an open shift, writing nothing', async () => {
        const before = await snapshot()
        expect(
          await call('pos:sell', {
            lines: [{ itemId: 'it-s', qty: '1', unitPrice: '1' }],
            taxRate: '0',
            cashTendered: '1',
          })
        ).toEqual(moduleError('POS_NO_SHIFT', 'no_open_shift'))
        expect(await snapshot()).toEqual(before)
      })

      const SELL_REFUSALS: Array<[string, Envelope, Envelope]> = [
        [
          'a zero quantity',
          {
            lines: [{ itemId: 'it-a', qty: '0', unitPrice: '1' }],
            taxRate: '0',
            cashTendered: '1',
          },
          moduleError('POS_INVALID_INPUT', 'invalid_qty: 0'),
        ],
        [
          'a zero non-cash amount',
          {
            lines: [{ itemId: 'it-a', qty: '1', unitPrice: '1' }],
            taxRate: '0',
            other: { method: 'card', amount: '0.0' },
            cashTendered: '1',
          },
          moduleError('POS_INVALID_INPUT', 'invalid_other_amount: 0.0'),
        ],
        [
          'a non-cash account that is not a cash account',
          {
            lines: [{ itemId: 'it-a', qty: '1', unitPrice: '1' }],
            taxRate: '0',
            other: { method: 'card', amount: '1', accountCode: '4100' },
            cashTendered: '1',
          },
          moduleError('POS_INVALID_INPUT', 'invalid_cash_account: 4100'),
        ],
        [
          'a non-cash part above the total',
          {
            lines: [{ itemId: 'it-a', qty: '1', unitPrice: '100' }],
            taxRate: '0',
            other: { method: 'card', amount: '100.0001' },
            cashTendered: '0',
          },
          moduleError('POS_INVALID_INPUT', 'other_exceeds_total'),
        ],
        [
          'cash short of what is owed',
          {
            lines: [{ itemId: 'it-a', qty: '1', unitPrice: '100' }],
            taxRate: '11',
            cashTendered: '110.9999',
          },
          moduleError('POS_INVALID_INPUT', 'cash_short'),
        ],
        [
          'cash short after the non-cash part',
          {
            lines: [{ itemId: 'it-a', qty: '1', unitPrice: '100' }],
            taxRate: '0',
            other: { method: 'qris', amount: '40' },
            cashTendered: '59.9999',
          },
          moduleError('POS_INVALID_INPUT', 'cash_short'),
        ],
      ]

      for (const [name, payload, error] of SELL_REFUSALS) {
        it(`refuses ${name}, rolling everything back`, async () => {
          await openShift()
          const before = await snapshot()
          expect(await call('pos:sell', payload)).toEqual(error)
          expect(await snapshot()).toEqual(before)
          expect(await stockOf(backend, 'it-a')).toEqual({ qty: '10', avgCost: '8000' })
        })
      }

      it('fails on an unknown item, customer or short stock, rolling everything back', async () => {
        await openShift()
        const before = await snapshot()
        const sell = (lines: Envelope[], extra: Envelope = {}) =>
          invokeOutcome(
            backend,
            'pos:sell',
            { lines, taxRate: '0', cashTendered: '100000', ...extra },
            ADMIN_WINDOW
          )
        expect(await sell([{ itemId: 'nope', qty: '1', unitPrice: '1' }])).toEqual({
          kind: 'failure',
          message: 'item_not_found: nope',
        })
        expect(await sell([{ itemId: 'it-a', qty: '11', unitPrice: '1' }])).toEqual({
          kind: 'failure',
          message: 'insufficient_stock: item it-a on-hand 10.0000 < requested 11.0000',
        })
        expect(
          await sell([{ itemId: 'it-a', qty: '1', unitPrice: '1' }], { customerId: 'zz' })
        ).toEqual({ kind: 'failure', message: 'customer_not_found: zz' })
        expect(await snapshot()).toEqual(before)
        // The sequence was not consumed either.
        const next = await call('pos:sell', {
          lines: [{ itemId: 'it-s', qty: '1', unitPrice: '1' }],
          taxRate: '0',
          cashTendered: '1',
        })
        expect(next.documentNumber).toBe('INV-001/2027')
      })

      it('answers PERIOD_CLOSED inside a closed period, writing nothing', async () => {
        await openShift()
        expect((await call('accounting:closePeriod', { closedThroughDate: '2027-01-15' })).ok).toBe(
          true
        )
        const before = await snapshot()
        expect(
          await call('pos:sell', {
            lines: [{ itemId: 'it-s', qty: '1', unitPrice: '5' }],
            taxRate: '0',
            cashTendered: '5',
          })
        ).toEqual(
          moduleError(
            'PERIOD_CLOSED',
            'period_closed: 2027-01-15T08:00:00.000Z is on/before closed date 2027-01-15'
          )
        )
        expect(await snapshot()).toEqual(before)
      })
    })

    // ── closeShift ──────────────────────────────────────────────────────

    describe('pos:closeShift', () => {
      async function shiftWithSales(): Promise<string> {
        const id = await openShift()
        await call('pos:sell', {
          lines: [{ itemId: 'it-a', qty: '2', unitPrice: '12500' }],
          taxRate: '0',
          cashTendered: '25000',
        })
        await call('pos:sell', {
          lines: [{ itemId: 'it-s', qty: '1', unitPrice: '10000.005' }],
          taxRate: '0',
          other: { method: 'card', amount: '4000' },
          cashTendered: '6000.005',
        })
        return id
      }

      it('posts a cash shortage Dr 5970 / Cr the till account, audited', async () => {
        const id = await shiftWithSales()
        await backend.setNow(T0 + 300)
        const res = await call('pos:closeShift', { countedCash: '500000', notes: '  selisih  ' })
        const closed = shift({
          id,
          cashierUserId: rootId,
          closedAt: T0 + 300,
          expectedCash: '531000.0050',
          countedCash: '500000.0000',
          difference: '-31000.0050',
          salesCount: 2,
          salesTotal: '35000.0050',
          cashSales: '31000.0050',
          otherSales: '4000.0000',
        })
        expect(res).toEqual({ ok: true, shift: closed })
        expect(Object.keys(res)).toEqual(['ok', 'shift'])
        expect(await journalsFor(backend, id)).toEqual([
          {
            refType: 'pos_shift',
            ts: T0 + 300,
            memo: 'Kas kurang SHIFT-00001',
            lines: [
              { code: '1100', debit: '0.0000', credit: '31000.0050' },
              { code: '5970', debit: '31000.0050', credit: '0.0000' },
            ],
          },
        ])
        const rows = await backend.sql<{ entry: string }>(
          `SELECT s.closed_at, s.expected_cash, s.counted_cash, s.notes, e.id AS entry, e.posted_by_user_id
             FROM pos_shifts s JOIN journal_entries e ON e.id = s.difference_entry_id`
        )
        expect(rows).toEqual([
          {
            closed_at: T0 + 300,
            expected_cash: '531000.0050',
            counted_cash: '500000.0000',
            notes: 'selisih',
            entry: rows[0]?.entry,
            posted_by_user_id: rootId,
          },
        ])
        expect(await auditFor(backend, ['pos_shift'])).toEqual([
          expect.objectContaining({ action: 'create' }),
          {
            actor: rootId,
            entity: 'pos_shift',
            entityId: id,
            action: 'update',
            before: null,
            after: closed,
          },
        ])
        expect(await call('pos:currentShift', {})).toEqual({ ok: true, shift: null })
      })

      it('posts a cash overage Dr the till account / Cr 5970 (large values exact)', async () => {
        const id = await openShift({ openingCash: '0.00005' })
        const res = await call('pos:closeShift', { countedCash: '987654321098765.4321' })
        expect((res.shift as ShiftView).difference).toBe('987654321098765.4320')
        expect(await journalsFor(backend, id)).toEqual([
          {
            refType: 'pos_shift',
            ts: T0,
            memo: 'Kas lebih SHIFT-00001',
            lines: [
              { code: '1100', debit: '987654321098765.4320', credit: '0.0000' },
              { code: '5970', debit: '0.0000', credit: '987654321098765.4320' },
            ],
          },
        ])
      })

      it('posts nothing when the count matches; blank notes store null', async () => {
        const id = await shiftWithSales()
        const res = await call('pos:closeShift', { countedCash: '531000.005', notes: '   ' })
        expect((res.shift as ShiftView).difference).toBe('0.0000')
        expect(await journalsFor(backend, id)).toEqual([])
        expect(
          await backend.sql('SELECT difference_entry_id, notes, counted_cash FROM pos_shifts')
        ).toEqual([{ difference_entry_id: null, notes: null, counted_cash: '531000.0050' }])
      })

      it('refuses without an open shift, writing nothing', async () => {
        await openShift()
        await call('pos:closeShift', { countedCash: '500000' })
        const before = await snapshot()
        expect(await call('pos:closeShift', { countedCash: '1' })).toEqual(
          moduleError('POS_NO_SHIFT', 'no_open_shift')
        )
        expect(await snapshot()).toEqual(before)
      })

      it('answers PERIOD_CLOSED for a difference in a closed period, writing nothing', async () => {
        await openShift({ openingCash: '10' })
        await call('accounting:closePeriod', { closedThroughDate: '2027-01-15' })
        const before = await snapshot()
        expect(await call('pos:closeShift', { countedCash: '11' })).toEqual(
          moduleError(
            'PERIOD_CLOSED',
            'period_closed: 2027-01-15T08:00:00.000Z is on/before closed date 2027-01-15'
          )
        )
        expect(await snapshot()).toEqual(before)
        // Without a difference nothing is posted, so it closes.
        const res = await call('pos:closeShift', { countedCash: '10' })
        expect((res.shift as ShiftView).closedAt).toBe(T0)
      })
    })

    // ── lists ───────────────────────────────────────────────────────────

    describe('pos:listShifts / pos:listShiftSales', () => {
      it('answers empty lists', async () => {
        const shifts = await call('pos:listShifts', {})
        expect(shifts).toEqual({ ok: true, shifts: [] })
        expect(Object.keys(shifts)).toEqual(['ok', 'shifts'])
        const sales = await call('pos:listShiftSales', { shiftId: 'nope' })
        expect(sales).toEqual({ ok: true, sales: [] })
        expect(Object.keys(sales)).toEqual(['ok', 'sales'])
      })

      it('lists shifts newest first, with the limit', async () => {
        const first = await openShift()
        await call('pos:closeShift', { countedCash: '500000' })
        await backend.setNow(T0 + 60)
        const second = await openShift({ openingCash: '7' }, STAFF_WINDOW)
        const all = await call('pos:listShifts', {})
        expect(all).toEqual({
          ok: true,
          shifts: [
            shift({
              id: second,
              number: 'SHIFT-00002',
              cashierUserId: staffId,
              openedAt: T0 + 60,
              openingCash: '7.0000',
              expectedCash: '7.0000',
            }),
            shift({
              id: first,
              cashierUserId: rootId,
              closedAt: T0,
              countedCash: '500000.0000',
              difference: '0.0000',
            }),
          ],
        })
        expect(await call('pos:listShifts', { limit: 1 })).toEqual({
          ok: true,
          shifts: [(all.shifts as Envelope[])[0]],
        })
      })

      it('lists a shift’s sales newest first (same second: later row first)', async () => {
        const id = await openShift()
        const a = await call('pos:sell', {
          lines: [{ itemId: 'it-s', qty: '1', unitPrice: '100' }],
          taxRate: '0',
          cashTendered: '100',
        })
        const b = await call('pos:sell', {
          lines: [{ itemId: 'it-s', qty: '2', unitPrice: '100' }],
          taxRate: '0',
          other: { method: 'card', amount: '50' },
          cashTendered: '200',
        })
        await backend.setNow(T0 - 60)
        const c = await call('pos:sell', {
          lines: [{ itemId: 'it-s', qty: '1', unitPrice: '1' }],
          taxRate: '0',
          cashTendered: '1',
        })
        const res = await call('pos:listShiftSales', { shiftId: id })
        expect(res).toEqual({
          ok: true,
          sales: [
            {
              id: b.saleId,
              invoiceId: b.invoiceId,
              documentNumber: 'INV-002/2027',
              total: '200.0000',
              cashPaid: '150.0000',
              otherPaid: '50.0000',
              otherMethod: 'card',
              change: '50.0000',
              createdAt: T0,
            },
            {
              id: a.saleId,
              invoiceId: a.invoiceId,
              documentNumber: 'INV-001/2027',
              total: '100.0000',
              cashPaid: '100.0000',
              otherPaid: '0.0000',
              otherMethod: null,
              change: '0.0000',
              createdAt: T0,
            },
            {
              id: c.saleId,
              invoiceId: c.invoiceId,
              documentNumber: 'INV-003/2027',
              total: '1.0000',
              cashPaid: '1.0000',
              otherPaid: '0.0000',
              otherMethod: null,
              change: '0.0000',
              createdAt: T0 - 60,
            },
          ],
        })
        expect(Object.keys((res.sales as Envelope[])[0] as Envelope)).toEqual([
          'id',
          'invoiceId',
          'documentNumber',
          'total',
          'cashPaid',
          'otherPaid',
          'otherMethod',
          'change',
          'createdAt',
        ])
      })
    })

    // ── ownership ───────────────────────────────────────────────────────

    describe('shifts are per till, not per cashier', () => {
      it('lets another user sell into, read and close a shift someone else opened', async () => {
        // TS quirk: no ownership check — the open shift is the till's, so
        // a second user's sale lands in it and they may close it.
        const id = await openShift()
        const sale = await call(
          'pos:sell',
          {
            lines: [{ itemId: 'it-s', qty: '1', unitPrice: '100' }],
            taxRate: '0',
            cashTendered: '100',
          },
          STAFF_WINDOW
        )
        expect(sale.ok).toBe(true)
        const sales = await call('pos:listShiftSales', { shiftId: id }, STAFF_WINDOW)
        expect((sales.sales as Envelope[]).map((s) => s.id)).toEqual([sale.saleId])
        const res = await call('pos:closeShift', { countedCash: '500101' }, STAFF_WINDOW)
        expect(res).toEqual({
          ok: true,
          shift: shift({
            id,
            cashierUserId: rootId,
            closedAt: T0,
            expectedCash: '500100.0000',
            countedCash: '500101.0000',
            difference: '1.0000',
            salesCount: 1,
            salesTotal: '100.0000',
            cashSales: '100.0000',
          }),
        })
        expect(
          await backend.sql(
            `SELECT s.cashier_user_id, e.posted_by_user_id FROM pos_shifts s
               JOIN journal_entries e ON e.id = s.difference_entry_id`
          )
        ).toEqual([{ cashier_user_id: rootId, posted_by_user_id: staffId }])
        expect((await auditFor(backend, ['pos_shift'])).map((a) => [a.action, a.actor])).toEqual([
          ['create', rootId],
          ['update', staffId],
        ])
        expect(await backend.sql('SELECT created_by_user_id FROM sales_invoices')).toEqual([
          { created_by_user_id: staffId },
        ])
      })
    })

    // ── scanner status ──────────────────────────────────────────────────

    describe('pos:scannerStatus', () => {
      it('lists what is plugged in, for staff too, and writes nothing', async () => {
        const before = await snapshot()
        const res = await call('pos:scannerStatus', {}, STAFF_WINDOW)
        // The devices differ per computer; scanner.rs tests the reading itself.
        // Windows keeps no list where no USB or Bluetooth keyboard was ever used.
        expect(res).toMatchObject({ ok: true, supported: expect.any(Boolean) })
        if (process.platform !== 'win32') expect(res.supported).toBe(false)
        const devices = res.devices as Array<{ id: string; connection: string }>
        expect(new Set(devices.map((d) => d.id)).size).toBe(devices.length)
        for (const d of devices) {
          expect(d.id).toMatch(/^[0-9A-F]{4}:[0-9A-F]{4}$/)
          expect(['usb', 'bluetooth']).toContain(d.connection)
        }
        expect(await snapshot()).toEqual(before)
      })
    })

    // ── validation ──────────────────────────────────────────────────────

    describe('request validation', () => {
      const long = (n: number) => 'x'.repeat(n)
      const line = { itemId: 'it-a', qty: '1', unitPrice: '1' }
      const sale = (over: Envelope): Envelope => ({
        lines: [line],
        taxRate: '0',
        cashTendered: '1',
        ...over,
      })
      const CASES: Array<[string, unknown]> = [
        ['pos:findItems', {}],
        ['pos:findItems', { query: 5 }],
        ['pos:findItems', { query: long(101) }],
        ['pos:findItems', { query: 'a', limit: 0 }],
        ['pos:findItems', { query: 'a', limit: 51 }],
        ['pos:findItems', { query: 'a', limit: 1.5 }],
        ['pos:findItems', { query: 'a', limit: '5' }],
        ['pos:currentShift', 'x'],
        ['pos:scannerStatus', 'x'],
        ['pos:listShifts', { limit: 0 }],
        ['pos:listShifts', { limit: 501 }],
        ['pos:listShifts', { limit: 2.5 }],
        ['pos:listShifts', { limit: 'x' }],
        ['pos:openShift', {}],
        ['pos:openShift', { openingCash: 5 }],
        ['pos:openShift', { openingCash: '-1' }],
        ['pos:openShift', { openingCash: '1e3' }],
        ['pos:openShift', { openingCash: '1.' }],
        ['pos:openShift', { openingCash: '1', cashAccountCode: '11' }],
        ['pos:openShift', { openingCash: '1', cashAccountCode: '1234567' }],
        ['pos:openShift', { openingCash: '1', cashAccountCode: 'abcd' }],
        ['pos:closeShift', {}],
        ['pos:closeShift', { countedCash: '-5' }],
        ['pos:closeShift', { countedCash: '5', notes: long(301) }],
        ['pos:closeShift', { countedCash: '5', notes: 7 }],
        ['pos:sell', { taxRate: '0', cashTendered: '1' }],
        ['pos:sell', sale({ lines: [] })],
        ['pos:sell', sale({ lines: Array.from({ length: 301 }, () => line) })],
        ['pos:sell', sale({ lines: [{ ...line, itemId: '' }] })],
        ['pos:sell', sale({ lines: [{ ...line, qty: '-1' }] })],
        ['pos:sell', sale({ lines: [{ ...line, unitPrice: 'abc' }] })],
        ['pos:sell', sale({ lines: [{ itemId: 'it-a', qty: '1' }] })],
        ['pos:sell', sale({ taxRate: '101' })],
        ['pos:sell', sale({ taxRate: 11 })],
        ['pos:sell', sale({ customerId: '' })],
        ['pos:sell', sale({ other: { method: 'cash', amount: '1' } })],
        ['pos:sell', sale({ other: { method: 'card' } })],
        ['pos:sell', sale({ other: { method: 'card', amount: '1', accountCode: 'x' } })],
        ['pos:sell', sale({ cashTendered: undefined })],
        ['pos:sell', sale({ cashTendered: '1,5' })],
        ['pos:listShiftSales', {}],
        ['pos:listShiftSales', { shiftId: '' }],
      ]

      it('refuses each malformed payload with IPC_VALIDATION_FAILED, writing nothing', async () => {
        await openShift()
        const before = await snapshot()
        for (const [channel, payload] of CASES) {
          const res = await call(channel, payload)
          expect([channel, res.ok, res.code, typeof res.message]).toEqual([
            channel,
            false,
            'IPC_VALIDATION_FAILED',
            'string',
          ])
        }
        expect(await snapshot()).toEqual(before)
      })
    })

    // ── guard ───────────────────────────────────────────────────────────

    describe('IPC guard', () => {
      it('answers UNAUTHENTICATED without a session', async () => {
        for (const channel of POS_CHANNELS) {
          expect(await call(channel, {}, GUEST_WINDOW)).toEqual(unauthenticated(channel))
        }
      })

      it('lets a staff user (role user) use the till', async () => {
        const res = await call('pos:openShift', { openingCash: '1' }, STAFF_WINDOW)
        expect((res.shift as ShiftView).cashierUserId).toBe(staffId)
        expect((await call('pos:findItems', { query: 'apel' }, STAFF_WINDOW)).ok).toBe(true)
      })
    })
  })
})
