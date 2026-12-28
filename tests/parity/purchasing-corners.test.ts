/**
 * Parity — purchasing (purchasing:*), part 2: supplier payments (single and
 * split), payment and bill voids, open bills, AP aging, the supplier
 * statement and debit notes (retur pembelian). Part 1 is
 * purchasing.test.ts (POs, bills, posting, print-out, the guard).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Clock frozen at T0 (2027-01-15T08:00Z). Period-lock cases book on
 * 2026-12-26 against a close through 2027-01-05, which holds in every zone.
 * The aging buckets work on whole UTC seconds (no local time).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ADMIN_WINDOW,
  DAY,
  insertBill,
  insertStockLevel,
  STAFF_WINDOW,
  signInBoth,
} from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import {
  auditRows,
  caller,
  closePeriod,
  confirmedPo,
  createBill,
  createPostedBill,
  DEBIT_NOTE_KEYS,
  err,
  expectInvalid,
  fx,
  ITEM,
  ITEM_B,
  ITEM_OFF,
  idr,
  insertRate,
  ledger,
  movements,
  NANOID,
  PAYMENT_KEYS,
  pay,
  periodClosed,
  postBill,
  SERVICE,
  SUP,
  SUP_B,
  SUP_GONE,
  seedPurchasing,
  snapshot,
  stdBill,
  stockLevels,
  VENDOR_BILL_KEYS,
  WH,
} from './purchasing-kit'

vi.mock('electron', async () => {
  const { electronMock } = await import('./electron-mock')
  const { tmpdir: tmp } = await import('node:os')
  const { join: j } = await import('node:path')
  const dir = j(tmp(), 'erp-parity-ts-purchasing-corners')
  return { ...electronMock, app: { ...electronMock.app, getPath: () => dir } }
})

const OLD = T0 - 20 * DAY
const BILL = 'BILL-001/2027'

function payment(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: expect.stringMatching(NANOID),
    supplierId: SUP,
    currencyCode: 'IDR',
    amount: '0.0000',
    amountBase: '0.0000',
    appliedToBillId: 'x',
    paidAtUtc: T0,
    method: null,
    reference: null,
    cashAccountCode: null,
    voidedAtUtc: null,
    ...over,
  }
}

describe.each(BACKENDS)('purchasing corners ($name backend)', (backend) => {
  let rootId = ''
  let staffId = ''
  const call = caller(backend)

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    ;({ rootId, staffId } = await signInBoth(backend))
    await seedPurchasing(backend)
  })

  afterEach(async () => {
    await backend.stop()
  })

  async function refused(channel: string, payload: unknown, expected: Envelope): Promise<void> {
    const before = await snapshot(backend)
    expect(await call(channel, payload)).toEqual(expected)
    expect(await snapshot(backend)).toEqual(before)
  }

  async function billRow(id: string): Promise<Record<string, unknown>> {
    const res = await call('purchasing:getVendorBill', { id })
    return res.vendorBill as Record<string, unknown>
  }

  async function payRow(id: string) {
    return backend.sql(
      `SELECT supplier_id, currency_code, amount, amount_base, applied_to_bill_id, paid_at_utc, method, reference,
         cash_account_code, created_by_user_id, created_at, voided_at_utc FROM payments_made WHERE id = ?`,
      [id]
    )
  }

  /** A posted USD bill: 2 × 10.125 at 11 % = 22.48 USD, rate 15750.33. */
  async function usdBill(): Promise<string> {
    await insertRate(backend, {
      id: 'r-usd',
      base: 'USD',
      quote: 'IDR',
      rate: '15750.33',
      asOf: T0 - DAY,
    })
    return createPostedBill(backend, {
      supplierId: SUP_B,
      currencyCode: 'USD',
      lines: [{ itemId: ITEM, qty: '2', unitCost: '10.125', taxRate: '11' }],
    })
  }

  // ── recordPaymentMade ──────────────────────────────────────────────────

  describe('purchasing:recordPaymentMade', () => {
    it('records a partial then the final payment: GL Dr Hutang / Cr Kas, bill flips to paid', async () => {
      const billId = await createPostedBill(backend)
      await backend.setNow(T0 + 10)
      // 74826.37505 is stored half-up as 74826.3751.
      const first = await call('purchasing:recordPaymentMade', {
        supplierId: SUP,
        billId,
        amount: '74826.37505',
        currencyCode: 'IDR',
      })
      const p1 = (first.payment as { id: string }).id
      expect(first).toEqual({
        ok: true,
        payment: payment({
          id: p1,
          amount: '74826.3751',
          amountBase: '74826.3751',
          appliedToBillId: billId,
          paidAtUtc: T0 + 10,
        }),
        vendorBill: stdBill(billId, {
          status: 'posted',
          postedAtUtc: T0,
          amountPaid: '74826.3751',
          balanceDue: '100000.1249',
          balanceDueBase: '100000.1249',
        }),
      })
      expect(Object.keys(first)).toEqual(['ok', 'payment', 'vendorBill'])
      expect(Object.keys(first.payment as object)).toEqual(PAYMENT_KEYS)
      expect(Object.keys(first.vendorBill as object)).toEqual(VENDOR_BILL_KEYS)
      expect(await payRow(p1)).toEqual([
        {
          supplier_id: SUP,
          currency_code: 'IDR',
          amount: '74826.3751',
          amount_base: '74826.3751',
          applied_to_bill_id: billId,
          paid_at_utc: T0 + 10,
          method: null,
          reference: null,
          cash_account_code: null,
          created_by_user_id: rootId,
          created_at: T0 + 10,
          voided_at_utc: null,
        },
      ])
      expect(await ledger(backend, p1, ['payment_made', 'payment_made_void'])).toEqual([
        {
          ts: T0 + 10,
          memo: `Payment for bill ${BILL}`,
          refType: 'payment_made',
          refId: p1,
          postedBy: rootId,
          lines: [idr('2100', '74826.3751', '0.0000'), idr('1100', '0.0000', '74826.3751')],
        },
      ])
      expect(await auditRows(backend, 'payment_made')).toEqual([
        {
          actor: rootId,
          entity: 'payment_made',
          entityId: p1,
          action: 'create',
          before: null,
          after: first.payment,
          ts: T0 + 10,
        },
      ])
      await backend.setNow(T0 + 20)
      const final = await call(
        'purchasing:recordPaymentMade',
        {
          supplierId: SUP,
          billId,
          amount: '100000.1249',
          currencyCode: 'IDR',
          method: 'Transfer BCA',
          reference: 'TRF-001',
          paidAtUtc: T0 - DAY,
        },
        STAFF_WINDOW
      )
      const p2 = (final.payment as { id: string }).id
      expect(final).toEqual({
        ok: true,
        payment: payment({
          id: p2,
          amount: '100000.1249',
          amountBase: '100000.1249',
          appliedToBillId: billId,
          paidAtUtc: T0 - DAY,
          method: 'Transfer BCA',
          reference: 'TRF-001',
        }),
        vendorBill: stdBill(billId, {
          status: 'paid',
          postedAtUtc: T0,
          amountPaid: '174826.5000',
          balanceDue: '0.0000',
          balanceDueBase: '0.0000',
          updatedAt: T0 + 20,
        }),
      })
      // A method other than cash credits Bank 1110; the entry is dated paidAtUtc.
      expect(await ledger(backend, p2, ['payment_made'])).toEqual([
        {
          ts: T0 - DAY,
          memo: `Payment for bill ${BILL}`,
          refType: 'payment_made',
          refId: p2,
          postedBy: staffId,
          lines: [idr('2100', '100000.1249', '0.0000'), idr('1110', '0.0000', '100000.1249')],
        },
      ])
      // The paid flip is not audited on the bill.
      expect((await auditRows(backend, 'vendor_bill', billId)).map((a) => a.action)).toEqual([
        'create',
        'update',
      ])
    })

    it('picks the clearing account: cash words → 1100, other methods → 1110, an explicit code wins', async () => {
      const billId = await createPostedBill(backend)
      const cases: Array<[Record<string, unknown>, string, string | null]> = [
        [{ method: 'Tunai' }, '1100', null],
        [{ method: 'KAS' }, '1100', null],
        [{ method: '' }, '1100', null],
        [{ method: 'giro' }, '1110', null],
        [{ method: 'cash', cashAccountCode: '1110' }, '1110', '1110'],
        [{ cashAccountCode: '1100' }, '1100', '1100'],
      ]
      for (const [extra, code, stored] of cases) {
        const id = await pay(backend, billId, '1', extra)
        expect((await ledger(backend, id, ['payment_made']))[0]?.lines[1]?.code).toBe(code)
        expect((await payRow(id))[0]).toMatchObject({ cash_account_code: stored })
      }
      // An explicit code registers Kas / Bank as cash accounts on the way.
      expect(await backend.sql('SELECT account_id, kind FROM cash_accounts ORDER BY kind')).toEqual(
        [
          { account_id: 'acc-1110', kind: 'bank' },
          { account_id: 'acc-1100', kind: 'cash' },
        ]
      )
      await refused(
        'purchasing:recordPaymentMade',
        { supplierId: SUP, billId, amount: '1', currencyCode: 'IDR', cashAccountCode: '1999' },
        err('PURCHASING_INVALID_INPUT', 'invalid_cash_account: 1999')
      )
      await refused(
        'purchasing:recordPaymentMade',
        { supplierId: SUP, billId, amount: '1', currencyCode: 'IDR', cashAccountCode: '1300' },
        err('PURCHASING_INVALID_INPUT', 'invalid_cash_account: 1300')
      )
    })

    it('a foreign bill: base at the locked rate, the final payment clears the exact booked AP base', async () => {
      const billId = await usdBill()
      // 10.125 × 15750.33 = 159472.09125 → 159472.0913 per unit; AP base 354067.4185
      // while total × rate is 354067.4184.
      expect(await billRow(billId)).toMatchObject({
        totalBase: '354067.4184',
        balanceDueBase: '354067.4185',
      })
      const r1 = await call('purchasing:recordPaymentMade', {
        supplierId: SUP_B,
        billId,
        amount: '10',
        currencyCode: 'USD',
      })
      expect(r1.payment).toMatchObject({ amount: '10.0000', amountBase: '157503.3000' })
      const r2 = await call('purchasing:recordPaymentMade', {
        supplierId: SUP_B,
        billId,
        amount: '12.48',
        currencyCode: 'USD',
        method: 'wire',
      })
      const p2 = (r2.payment as { id: string }).id
      expect(r2.payment).toMatchObject({ amount: '12.4800', amountBase: '196564.1185' })
      expect(r2.vendorBill).toMatchObject({
        status: 'paid',
        amountPaid: '22.4800',
        balanceDue: '0.0000',
        balanceDueBase: '0.0000',
      })
      expect((await ledger(backend, p2, ['payment_made']))[0]?.lines).toEqual([
        fx('2100', '196564.1185', '0.0000', '15750.33', 'USD', '12.4800'),
        fx('1110', '0.0000', '196564.1185', '15750.33', 'USD', '12.4800'),
      ])
    })

    it('pays a large bill in full', async () => {
      const billId = await createPostedBill(backend, {
        lines: [{ itemId: ITEM, qty: '1000000', unitCost: '123456789.1234', taxRate: '11' }],
      })
      const res = await call('purchasing:recordPaymentMade', {
        supplierId: SUP,
        billId,
        amount: '137037035926974',
        currencyCode: 'IDR',
      })
      expect(res.payment).toMatchObject({
        amount: '137037035926974.0000',
        amountBase: '137037035926974.0000',
      })
      expect(res.vendorBill).toMatchObject({ status: 'paid', balanceDue: '0.0000' })
    })

    it('refuses overpayment, wrong currency / supplier, unpaid states and a closed period', async () => {
      const billId = await createPostedBill(backend)
      await refused(
        'purchasing:recordPaymentMade',
        { supplierId: SUP, billId, amount: '174826.50001', currencyCode: 'IDR' },
        err(
          'PURCHASING_OVERPAYMENT',
          'overpayment: requested 174826.5000 > open_balance 174826.5000'
        )
      )
      await refused(
        'purchasing:recordPaymentMade',
        { supplierId: SUP, billId, amount: '1', currencyCode: 'USD' },
        err(
          'PURCHASING_INVALID_INPUT',
          'payment_currency_mismatch: payment USD differs from bill IDR'
        )
      )
      await refused(
        'purchasing:recordPaymentMade',
        { supplierId: SUP_B, billId, amount: '1', currencyCode: 'IDR' },
        err(
          'PURCHASING_INVALID_INPUT',
          'payment_supplier_mismatch: payment supplier differs from the bill supplier'
        )
      )
      await refused(
        'purchasing:recordPaymentMade',
        { supplierId: SUP, billId: 'ghost', amount: '1', currencyCode: 'IDR' },
        err('PURCHASING_NOT_FOUND', 'vendor_bill_not_found: ghost')
      )
      const draft = await createBill(backend)
      await refused(
        'purchasing:recordPaymentMade',
        { supplierId: SUP, billId: draft, amount: '1', currencyCode: 'IDR' },
        err('PURCHASING_BILL_NOT_POSTED', 'vendor_bill_not_posted: cannot pay a draft bill')
      )
      const voided = await createPostedBill(backend)
      await call('purchasing:voidVendorBill', { billId: voided })
      await refused(
        'purchasing:recordPaymentMade',
        { supplierId: SUP, billId: voided, amount: '1', currencyCode: 'IDR' },
        err('PURCHASING_BILL_NOT_POSTED', 'vendor_bill_not_posted: cannot pay a void bill')
      )
      await closePeriod(backend, '2027-01-05')
      await refused(
        'purchasing:recordPaymentMade',
        { supplierId: SUP, billId, amount: '1', currencyCode: 'IDR', paidAtUtc: OLD },
        periodClosed(OLD, '2027-01-05')
      )
      await closePeriod(backend, null)
      await pay(backend, billId, '174826.5')
      // A paid bill is still payable — with nothing left open.
      await refused(
        'purchasing:recordPaymentMade',
        { supplierId: SUP, billId, amount: '1', currencyCode: 'IDR' },
        err('PURCHASING_OVERPAYMENT', 'overpayment: requested 1.0000 > open_balance 0.0000')
      )
    })

    it('rejects a malformed request', async () => {
      const ok = { supplierId: SUP, billId: 'b', amount: '1', currencyCode: 'IDR' }
      await expectInvalid(backend, 'purchasing:recordPaymentMade', [
        null,
        {},
        { ...ok, supplierId: '' },
        { ...ok, billId: '' },
        { ...ok, billId: undefined },
        { ...ok, amount: '0' },
        { ...ok, amount: '-5' },
        { ...ok, amount: 5 },
        { ...ok, amount: '1,5' },
        { ...ok, amount: '1.12345678901' },
        { ...ok, currencyCode: '' },
        { ...ok, method: 5 },
        { ...ok, reference: false },
        { ...ok, paidAtUtc: -1 },
        { ...ok, paidAtUtc: 1.5 },
        { ...ok, cashAccountCode: '11' },
        { ...ok, cashAccountCode: '1100000' },
        { ...ok, cashAccountCode: 'kas' },
      ])
    })
  })

  // ── voidPaymentMade ────────────────────────────────────────────────────

  describe('purchasing:voidPaymentMade', () => {
    it('reverses the entry on the payment date, stamps the void and re-opens a paid bill', async () => {
      const billId = await createPostedBill(backend)
      const p1 = await pay(backend, billId, '74826.5')
      const p2 = await pay(backend, billId, '100000', { paidAtUtc: T0 - 2 * DAY, method: 'bank' })
      await backend.setNow(T0 + 100)
      const res = await call('purchasing:voidPaymentMade', { paymentId: p2 }, STAFF_WINDOW)
      const voided = payment({
        id: p2,
        amount: '100000.0000',
        amountBase: '100000.0000',
        appliedToBillId: billId,
        paidAtUtc: T0 - 2 * DAY,
        method: 'bank',
        voidedAtUtc: T0 + 100,
      })
      expect(res).toEqual({
        ok: true,
        payment: voided,
        vendorBill: stdBill(billId, {
          status: 'posted',
          postedAtUtc: T0,
          amountPaid: '74826.5000',
          balanceDue: '100000.0000',
          balanceDueBase: '100000.0000',
          updatedAt: T0 + 100,
        }),
      })
      expect(Object.keys(res)).toEqual(['ok', 'payment', 'vendorBill'])
      expect(await ledger(backend, p2, ['payment_made', 'payment_made_void'])).toEqual([
        expect.objectContaining({ refType: 'payment_made', ts: T0 - 2 * DAY }),
        {
          ts: T0 - 2 * DAY,
          memo: `Void payment ${p2}`,
          refType: 'payment_made_void',
          refId: p2,
          postedBy: staffId,
          lines: [idr('2100', '0.0000', '100000.0000'), idr('1110', '100000.0000', '0.0000')],
        },
      ])
      expect((await auditRows(backend, 'payment_made', p2))[1]).toEqual({
        actor: staffId,
        entity: 'payment_made',
        entityId: p2,
        action: 'update',
        before: { ...voided, id: p2, voidedAtUtc: null },
        after: { ...voided, id: p2 },
        ts: T0 + 100,
      })
      // A partially paid bill stays posted when its other payment is voided.
      await call('purchasing:voidPaymentMade', { paymentId: p1 })
      expect(await billRow(billId)).toMatchObject({ status: 'posted', amountPaid: '0.0000' })
    })

    it('a legacy payment without a ledger entry is voided without a reversal', async () => {
      await insertBill(backend, {
        id: 'legacy-bill',
        supplierId: SUP,
        number: 'OLD-1',
        total: '500',
        status: 'paid',
        postedAt: T0 - 5 * DAY,
        createdAt: T0 - 5 * DAY,
      })
      await backend.exec(
        `INSERT INTO payments_made (id, supplier_id, currency_code, amount, applied_to_bill_id, paid_at_utc, created_at)
         VALUES ('legacy-pay', ?, 'IDR', '500', 'legacy-bill', ?, ?)`,
        [SUP, T0 - 4 * DAY, T0 - 4 * DAY]
      )
      const res = await call('purchasing:voidPaymentMade', { paymentId: 'legacy-pay' })
      expect(res.payment).toEqual(
        payment({
          id: 'legacy-pay',
          amount: '500',
          amountBase: null,
          appliedToBillId: 'legacy-bill',
          paidAtUtc: T0 - 4 * DAY,
          voidedAtUtc: T0,
        })
      )
      // No stock movements: the AP base falls back to total × rate.
      expect(res.vendorBill).toMatchObject({
        status: 'posted',
        balanceDue: '500.0000',
        balanceDueBase: '500.0000',
      })
      expect(await backend.sql('SELECT COUNT(*) AS n FROM journal_entries')).toEqual([{ n: 0 }])
    })

    it('refuses an unknown or voided payment, a bill no longer open and a closed period', async () => {
      const billId = await createPostedBill(backend)
      const p = await pay(backend, billId, '10', { paidAtUtc: OLD })
      await refused(
        'purchasing:voidPaymentMade',
        { paymentId: 'ghost' },
        err('PURCHASING_NOT_FOUND', 'payment_not_found: ghost')
      )
      await closePeriod(backend, '2027-01-05')
      await refused('purchasing:voidPaymentMade', { paymentId: p }, periodClosed(OLD, '2027-01-05'))
      await closePeriod(backend, null)
      expect((await call('purchasing:voidPaymentMade', { paymentId: p })).ok).toBe(true)
      await refused(
        'purchasing:voidPaymentMade',
        { paymentId: p },
        err('PURCHASING_INVALID_INPUT', 'payment_already_voided')
      )
      const p2 = await pay(backend, billId, '10')
      await backend.exec("UPDATE vendor_bills SET status = 'void' WHERE id = ?", [billId])
      await refused(
        'purchasing:voidPaymentMade',
        { paymentId: p2 },
        err('PURCHASING_INVALID_STATUS_TRANSITION', 'invalid_status_transition: void → posted')
      )
      await expectInvalid(backend, 'purchasing:voidPaymentMade', [null, {}, { paymentId: '' }])
    })
  })

  // ── listBillPayments ───────────────────────────────────────────────────

  describe('purchasing:listBillPayments', () => {
    it('lists every payment of the bill by payment date, voided ones included', async () => {
      const billId = await createPostedBill(backend)
      const a = await pay(backend, billId, '1', { paidAtUtc: T0 - DAY })
      const b = await pay(backend, billId, '2', { paidAtUtc: T0 - 3 * DAY, reference: 'R' })
      const c = await pay(backend, billId, '3', { paidAtUtc: T0 - DAY, cashAccountCode: '1110' })
      await call('purchasing:voidPaymentMade', { paymentId: b })
      const res = await call('purchasing:listBillPayments', { billId }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        payments: [
          payment({
            id: b,
            amount: '2.0000',
            amountBase: '2.0000',
            appliedToBillId: billId,
            paidAtUtc: T0 - 3 * DAY,
            reference: 'R',
            voidedAtUtc: T0,
          }),
          payment({
            id: a,
            amount: '1.0000',
            amountBase: '1.0000',
            appliedToBillId: billId,
            paidAtUtc: T0 - DAY,
          }),
          payment({
            id: c,
            amount: '3.0000',
            amountBase: '3.0000',
            appliedToBillId: billId,
            paidAtUtc: T0 - DAY,
            cashAccountCode: '1110',
          }),
        ],
      })
      expect(Object.keys(res)).toEqual(['ok', 'payments'])
      expect(Object.keys((res.payments as object[])[0] as object)).toEqual(PAYMENT_KEYS)
      expect(await call('purchasing:listBillPayments', { billId: 'ghost' })).toEqual({
        ok: true,
        payments: [],
      })
      await expectInvalid(backend, 'purchasing:listBillPayments', [null, {}, { billId: '' }])
    })
  })

  // ── recordSupplierPayment ──────────────────────────────────────────────

  describe('purchasing:recordSupplierPayment', () => {
    it('splits one payment over several bills: one row, entry and audit per allocation', async () => {
      const b1 = await createPostedBill(backend)
      const b2 = await createPostedBill(backend, {
        lines: [{ itemId: ITEM_B, qty: '1', unitCost: '1000' }],
      })
      await backend.setNow(T0 + 30)
      const res = await call(
        'purchasing:recordSupplierPayment',
        {
          supplierId: SUP,
          paidAtUtc: T0 - DAY,
          cashAccountCode: '1110',
          method: 'transfer',
          reference: 'TRF-9',
          allocations: [
            { billId: b2, amount: '1000' },
            { billId: b1, amount: '0.00005' },
          ],
        },
        STAFF_WINDOW
      )
      const payments = res.payments as Array<{ id: string }>
      const [pb2, pb1] = payments.map((p) => p.id)
      const common = {
        paidAtUtc: T0 - DAY,
        method: 'transfer',
        reference: 'TRF-9',
        cashAccountCode: '1110',
      }
      expect(res).toEqual({
        ok: true,
        payments: [
          payment({
            ...common,
            id: pb2,
            amount: '1000.0000',
            amountBase: '1000.0000',
            appliedToBillId: b2,
          }),
          // 0.00005 is stored half-up as 0.0001.
          payment({
            ...common,
            id: pb1,
            amount: '0.0001',
            amountBase: '0.0001',
            appliedToBillId: b1,
          }),
        ],
        vendorBills: [
          stdBill(b2, {
            documentNumber: 'BILL-002/2027',
            subtotal: '1000.0000',
            taxAmount: '0.0000',
            total: '1000.0000',
            amountPaid: '1000.0000',
            balanceDue: '0.0000',
            totalBase: '1000.0000',
            taxAmountBase: '0.0000',
            balanceDueBase: '0.0000',
            status: 'paid',
            postedAtUtc: T0,
            updatedAt: T0 + 30,
          }),
          stdBill(b1, {
            status: 'posted',
            postedAtUtc: T0,
            amountPaid: '0.0001',
            balanceDue: '174826.4999',
            balanceDueBase: '174826.4999',
          }),
        ],
      })
      expect(Object.keys(res)).toEqual(['ok', 'payments', 'vendorBills'])
      expect((await ledger(backend, pb2 as string, ['payment_made']))[0]).toEqual({
        ts: T0 - DAY,
        memo: 'Payment for bill BILL-002/2027',
        refType: 'payment_made',
        refId: pb2,
        postedBy: staffId,
        lines: [idr('2100', '1000.0000', '0.0000'), idr('1110', '0.0000', '1000.0000')],
      })
      expect((await auditRows(backend, 'payment_made')).map((a) => [a.entityId, a.actor])).toEqual([
        [pb2, staffId],
        [pb1, staffId],
      ])
    })

    it('allocates across currencies, each payment in its own bill currency', async () => {
      const usd = await usdBill()
      await backend.exec('UPDATE vendor_bills SET supplier_id = ? WHERE id = ?', [SUP, usd])
      const idrBill = await createPostedBill(backend)
      const res = await call('purchasing:recordSupplierPayment', {
        supplierId: SUP,
        paidAtUtc: T0,
        cashAccountCode: '1100',
        allocations: [
          { billId: usd, amount: '1' },
          { billId: idrBill, amount: '1' },
        ],
      })
      expect((res.payments as object[]).map((p) => p as Record<string, unknown>)).toEqual([
        expect.objectContaining({
          currencyCode: 'USD',
          amount: '1.0000',
          amountBase: '15750.3300',
        }),
        expect.objectContaining({ currencyCode: 'IDR', amount: '1.0000', amountBase: '1.0000' }),
      ])
    })

    it('is all-or-nothing: a failing allocation rolls back the ones before it', async () => {
      const b1 = await createPostedBill(backend)
      const b2 = await createPostedBill(backend)
      const draft = await createBill(backend)
      const other = await createPostedBill(backend, {
        supplierId: SUP_B,
        fxRateLocked: '2',
        currencyCode: 'USD',
      })
      const base = { supplierId: SUP, paidAtUtc: T0, cashAccountCode: '1100' }
      await refused(
        'purchasing:recordSupplierPayment',
        {
          ...base,
          allocations: [
            { billId: b1, amount: '5' },
            { billId: b2, amount: '999999' },
          ],
        },
        err(
          'PURCHASING_OVERPAYMENT',
          'overpayment: requested 999999.0000 > open_balance 174826.5000'
        )
      )
      await refused(
        'purchasing:recordSupplierPayment',
        {
          ...base,
          allocations: [
            { billId: b1, amount: '5' },
            { billId: b1, amount: '6' },
          ],
        },
        err('PURCHASING_INVALID_INPUT', `duplicate_allocation: ${b1}`)
      )
      await refused(
        'purchasing:recordSupplierPayment',
        {
          ...base,
          allocations: [
            { billId: b1, amount: '5' },
            { billId: draft, amount: '1' },
          ],
        },
        err('PURCHASING_BILL_NOT_POSTED', 'vendor_bill_not_posted: cannot pay a draft bill')
      )
      await refused(
        'purchasing:recordSupplierPayment',
        {
          ...base,
          allocations: [
            { billId: b1, amount: '5' },
            { billId: other, amount: '1' },
          ],
        },
        err(
          'PURCHASING_INVALID_INPUT',
          'payment_supplier_mismatch: payment supplier differs from the bill supplier'
        )
      )
      await refused(
        'purchasing:recordSupplierPayment',
        { ...base, allocations: [{ billId: 'ghost', amount: '1' }] },
        err('PURCHASING_NOT_FOUND', 'vendor_bill_not_found: ghost')
      )
      await refused(
        'purchasing:recordSupplierPayment',
        { ...base, supplierId: SUP_GONE, allocations: [{ billId: b1, amount: '1' }] },
        err('PURCHASING_NOT_FOUND', `supplier_not_found: ${SUP_GONE}`)
      )
      await refused(
        'purchasing:recordSupplierPayment',
        { ...base, cashAccountCode: '1400', allocations: [{ billId: b1, amount: '1' }] },
        err('PURCHASING_INVALID_INPUT', 'invalid_cash_account: 1400')
      )
      await closePeriod(backend, '2027-01-05')
      await refused(
        'purchasing:recordSupplierPayment',
        { ...base, paidAtUtc: OLD, allocations: [{ billId: b1, amount: '1' }] },
        periodClosed(OLD, '2027-01-05')
      )
    })

    it('rejects a malformed request', async () => {
      const ok = {
        supplierId: SUP,
        paidAtUtc: T0,
        cashAccountCode: '1100',
        allocations: [{ billId: 'b', amount: '1' }],
      }
      await expectInvalid(backend, 'purchasing:recordSupplierPayment', [
        null,
        {},
        { ...ok, supplierId: '' },
        { ...ok, paidAtUtc: undefined },
        { ...ok, paidAtUtc: -1 },
        { ...ok, cashAccountCode: undefined },
        { ...ok, cashAccountCode: '11a0' },
        { ...ok, method: 'm'.repeat(51) },
        { ...ok, reference: 'r'.repeat(201) },
        { ...ok, allocations: [] },
        {
          ...ok,
          allocations: Array.from({ length: 201 }, (_, i) => ({ billId: `b${i}`, amount: '1' })),
        },
        { ...ok, allocations: [{ billId: '', amount: '1' }] },
        { ...ok, allocations: [{ billId: 'b', amount: '0' }] },
        { ...ok, allocations: [{ billId: 'b' }] },
      ])
    })
  })

  // ── listOpenBills ──────────────────────────────────────────────────────

  describe('purchasing:listOpenBills', () => {
    it('lists the supplier’s posted bills with a balance, oldest due first', async () => {
      const late = await createPostedBill(backend, { dueAtUtc: T0 + 9 * DAY })
      await backend.setNow(T0 + 1)
      const early = await createPostedBill(backend, { dueAtUtc: T0 - 9 * DAY })
      await backend.setNow(T0 + 2)
      const partly = await createPostedBill(backend, { dueAtUtc: T0 + 9 * DAY })
      await pay(backend, partly, '0.5')
      const paid = await createPostedBill(backend)
      await pay(backend, paid, '174826.5')
      await createBill(backend)
      const voided = await createPostedBill(backend)
      await call('purchasing:voidVendorBill', { billId: voided })
      await createPostedBill(backend, { supplierId: SUP_B, fxRateLocked: '1', currencyCode: 'USD' })
      const res = await call('purchasing:listOpenBills', { supplierId: SUP }, STAFF_WINDOW)
      const list = res.vendorBills as Array<Record<string, unknown>>
      expect(list.map((b) => b.id)).toEqual([early, late, partly])
      expect(list[2]).toEqual(
        stdBill(partly, {
          documentNumber: 'BILL-003/2027',
          status: 'posted',
          createdAt: T0 + 2,
          updatedAt: T0 + 2,
          postedAtUtc: T0 + 2,
          issuedAtUtc: T0 + 2,
          dueAtUtc: T0 + 9 * DAY,
          amountPaid: '0.5000',
          balanceDue: '174826.0000',
          balanceDueBase: '174826.0000',
        })
      )
      expect(Object.keys(res)).toEqual(['ok', 'vendorBills'])
      expect(await call('purchasing:listOpenBills', { supplierId: 'ghost' })).toEqual({
        ok: true,
        vendorBills: [],
      })
      await expectInvalid(backend, 'purchasing:listOpenBills', [null, {}, { supplierId: '' }])
    })
  })

  // ── voidVendorBill ─────────────────────────────────────────────────────

  describe('purchasing:voidVendorBill', () => {
    it('issues the stock out at the receipt cost, re-averages, reverses the GL on the bill date', async () => {
      await insertStockLevel(backend, ITEM, WH, '5')
      const po = await confirmedPo(backend)
      const id = await createPostedBill(backend, { issuedAtUtc: T0 - DAY, purchaseOrderId: po })
      expect(await stockLevels(backend)).toEqual([
        { item_id: ITEM, warehouse_id: WH, qty: '15.0000', avg_cost: '10333.3333' },
        { item_id: ITEM_B, warehouse_id: WH, qty: '3.0000', avg_cost: '2500.5000' },
      ])
      await backend.setNow(T0 + 100)
      const res = await call('purchasing:voidVendorBill', { billId: id }, STAFF_WINDOW)
      const shape = stdBill(id, {
        purchaseOrderId: po,
        status: 'void',
        issuedAtUtc: T0 - DAY,
        dueAtUtc: T0 + 13 * DAY,
        postedAtUtc: T0,
        voidedAtUtc: T0 + 100,
        updatedAt: T0 + 100,
        balanceDue: '0.0000',
        balanceDueBase: '0.0000',
      })
      expect(res).toEqual({ ok: true, vendorBill: shape })
      expect(Object.keys(res.vendorBill as object)).toEqual(VENDOR_BILL_KEYS)
      expect((await movements(backend, id)).slice(2)).toEqual([
        {
          ts_utc: T0 - DAY,
          item_id: ITEM,
          warehouse_id: WH,
          qty_in: '0.0000',
          qty_out: '10.0000',
          unit_cost: '15000.0000',
          ref_type: 'vendor_bill_void',
          ref_id: id,
          created_by_user_id: staffId,
        },
        {
          ts_utc: T0 - DAY,
          item_id: ITEM_B,
          warehouse_id: WH,
          qty_in: '0.0000',
          qty_out: '3.0000',
          unit_cost: '2500.5000',
          ref_type: 'vendor_bill_void',
          ref_id: id,
          created_by_user_id: staffId,
        },
      ])
      // (15 × 10333.3333 − 10 × 15000) / 5 = 999.9999; nothing left → 0.
      expect(await stockLevels(backend)).toEqual([
        { item_id: ITEM, warehouse_id: WH, qty: '5.0000', avg_cost: '999.9999' },
        { item_id: ITEM_B, warehouse_id: WH, qty: '0.0000', avg_cost: '0.0000' },
      ])
      expect((await ledger(backend, id, ['vendor_bill', 'vendor_bill_void']))[1]).toEqual({
        ts: T0 - DAY,
        memo: `Void vendor bill ${BILL}`,
        refType: 'vendor_bill_void',
        refId: id,
        postedBy: staffId,
        lines: [
          idr('1300', '0.0000', '157501.5000'),
          idr('1400', '0.0000', '17325.0000'),
          idr('2100', '174826.5000', '0.0000'),
        ],
      })
      expect((await auditRows(backend, 'vendor_bill', id))[2]).toEqual({
        actor: staffId,
        entity: 'vendor_bill',
        entityId: id,
        action: 'update',
        before: {
          ...shape,
          status: 'posted',
          voidedAtUtc: null,
          updatedAt: T0,
          balanceDue: '174826.5000',
          balanceDueBase: '174826.5000',
        },
        after: shape,
        ts: T0 + 100,
      })
      // TS quirk: the source PO stays billed after the void.
      expect(await backend.sql('SELECT status FROM purchase_orders WHERE id = ?', [po])).toEqual([
        { status: 'billed' },
      ])
      // Voiding again answers the void bill and writes nothing.
      const before = await snapshot(backend)
      expect(await call('purchasing:voidVendorBill', { billId: id })).toEqual(res)
      expect(await snapshot(backend)).toEqual(before)
    })

    it('a goods receipt bill only reverses its entry and frees the receipt', async () => {
      const po = await confirmedPo(backend)
      await backend.exec(
        `INSERT INTO goods_receipts (id, supplier_id, purchase_order_id, warehouse_id, status, issued_at_utc, created_at, updated_at)
         VALUES ('gr-1', ?, ?, ?, 'billed', ?, ?, ?)`,
        [SUP, po, WH, T0, T0, T0]
      )
      await backend.exec(
        "INSERT INTO goods_receipt_lines (id, goods_receipt_id, item_id, qty, unit_cost) VALUES ('grl-1', 'gr-1', ?, '1', '900')",
        [ITEM]
      )
      const id = await createBill(backend, {
        lines: [{ itemId: ITEM, qty: '1', unitCost: '1000' }],
      })
      await backend.exec("UPDATE vendor_bills SET goods_receipt_id = 'gr-1' WHERE id = ?", [id])
      await backend.exec("UPDATE goods_receipts SET bill_id = ? WHERE id = 'gr-1'", [id])
      await postBill(backend, id)
      await backend.setNow(T0 + 5)
      expect((await call('purchasing:voidVendorBill', { billId: id })).ok).toBe(true)
      expect(await movements(backend, id)).toEqual([])
      expect((await ledger(backend, id, ['vendor_bill_void']))[0]?.lines).toEqual([
        idr('2150', '0.0000', '900.0000'),
        idr('5300', '0.0000', '100.0000'),
        idr('2100', '1000.0000', '0.0000'),
      ])
      expect(
        await backend.sql(
          "SELECT status, bill_id, updated_at FROM goods_receipts WHERE id = 'gr-1'"
        )
      ).toEqual([{ status: 'received', bill_id: null, updated_at: T0 + 5 }])
    })

    it('a legacy posted bill without ledger entries or movements voids cleanly', async () => {
      await insertBill(backend, {
        id: 'legacy',
        supplierId: SUP,
        number: 'OLD-7',
        total: '700',
        status: 'posted',
        postedAt: T0 - 3 * DAY,
        createdAt: T0 - 3 * DAY,
      })
      const res = await call('purchasing:voidVendorBill', { billId: 'legacy' })
      expect(res.vendorBill).toMatchObject({ status: 'void', voidedAtUtc: T0, total: '700' })
      expect(await backend.sql('SELECT COUNT(*) AS n FROM journal_entries')).toEqual([{ n: 0 }])
    })

    it('refuses paid, part-paid, debited, draft, unknown, sold-out and closed-period bills', async () => {
      const paid = await createPostedBill(backend)
      await pay(backend, paid, '174826.5')
      await refused(
        'purchasing:voidVendorBill',
        { billId: paid },
        err('PURCHASING_BILL_VOIDED', 'cannot void a paid bill')
      )
      const part = await createPostedBill(backend)
      const p = await pay(backend, part, '1')
      await refused(
        'purchasing:voidVendorBill',
        { billId: part },
        err(
          'PURCHASING_BILL_HAS_PAYMENTS',
          'vendor_bill_has_payments: void the payments before voiding the bill'
        )
      )
      await call('purchasing:voidPaymentMade', { paymentId: p })
      const note = await call('purchasing:createDebitNote', {
        billId: part,
        lines: [{ itemId: ITEM, qty: '1', restock: false }],
      })
      const noteId = (note.debitNote as { id: string }).id
      // A draft note does not block; a posted one does.
      await call('purchasing:postDebitNote', { debitNoteId: noteId })
      await refused(
        'purchasing:voidVendorBill',
        { billId: part },
        err(
          'PURCHASING_BILL_HAS_DEBIT_NOTES',
          'vendor_bill_has_debit_notes: void the debit notes before voiding the bill'
        )
      )
      const draft = await createBill(backend)
      await refused(
        'purchasing:voidVendorBill',
        { billId: draft },
        err('PURCHASING_INVALID_STATUS_TRANSITION', 'invalid_status_transition: draft → void')
      )
      await refused(
        'purchasing:voidVendorBill',
        { billId: 'ghost' },
        err('PURCHASING_NOT_FOUND', 'vendor_bill_not_found: ghost')
      )
      const sold = await createPostedBill(backend)
      await backend.exec("UPDATE stock_levels SET qty = '5' WHERE item_id = ?", [ITEM])
      await refused(
        'purchasing:voidVendorBill',
        { billId: sold },
        err(
          'PURCHASING_INSUFFICIENT_STOCK',
          `insufficient_stock: item ${ITEM} on-hand 5.0000 < requested 10.0000`
        )
      )
      await backend.exec("UPDATE stock_levels SET qty = '100' WHERE item_id = ?", [ITEM])
      const old = await createPostedBill(backend, { issuedAtUtc: OLD })
      await closePeriod(backend, '2027-01-05')
      await refused('purchasing:voidVendorBill', { billId: old }, periodClosed(OLD, '2027-01-05'))
      await expectInvalid(backend, 'purchasing:voidVendorBill', [null, {}, { billId: '' }])
    })
  })

  // ── getAPAgings ────────────────────────────────────────────────────────

  describe('purchasing:getAPAgings', () => {
    function aging(asOf: number, buckets: string[], counts: number[], total: string) {
      return {
        ok: true,
        aging: {
          asOf,
          baseCurrency: 'IDR',
          buckets: {
            current: buckets[0],
            b0_30: buckets[1],
            b31_60: buckets[2],
            b61_90: buckets[3],
            b90Plus: buckets[4],
          },
          counts: {
            current: counts[0],
            b0_30: counts[1],
            b31_60: counts[2],
            b61_90: counts[3],
            b90Plus: counts[4],
          },
          total,
        },
      }
    }

    it('buckets the open AP base by days past due, from the ledger', async () => {
      const ZERO = '0.0000'
      expect(await call('purchasing:getAPAgings', {})).toEqual(
        aging(T0, [ZERO, ZERO, ZERO, ZERO, ZERO], [0, 0, 0, 0, 0], ZERO)
      )
      const small = (due: number) =>
        createPostedBill(backend, {
          issuedAtUtc: T0 - 200 * DAY,
          dueAtUtc: due,
          lines: [{ itemId: ITEM_B, qty: '1', unitCost: '100' }],
        })
      await small(T0) // due today: current
      await small(T0 - 30 * DAY) // exactly 30 days: 1–30
      await small(T0 - 30 * DAY - 1) // 30 days and a second: 31–60
      await small(T0 - 61 * DAY)
      await small(T0 - 91 * DAY)
      const part = await createPostedBill(backend, { issuedAtUtc: T0 - DAY, dueAtUtc: T0 + DAY })
      await pay(backend, part, '74826.5', { paidAtUtc: T0 - 1 })
      // Not in the aging: a draft, a void bill, a fully paid bill.
      await createBill(backend)
      const voided = await createPostedBill(backend)
      await call('purchasing:voidVendorBill', { billId: voided })
      const paid = await createPostedBill(backend)
      await pay(backend, paid, '174826.5')
      const usd = await usdBill()
      await backend.exec('UPDATE vendor_bills SET due_at_utc = ? WHERE id = ?', [T0 - 5 * DAY, usd])
      const res = await call('purchasing:getAPAgings', { asOf: T0 }, STAFF_WINDOW)
      expect(res).toEqual(
        aging(
          T0,
          ['100100.0000', '354167.4185', '100.0000', '100.0000', '100.0000'],
          [2, 2, 1, 1, 1],
          '454567.4185'
        )
      )
      expect(Object.keys(res)).toEqual(['ok', 'aging'])
      expect(Object.keys(res.aging as object)).toEqual([
        'asOf',
        'baseCurrency',
        'buckets',
        'counts',
        'total',
      ])
      // Before the partial payment and before the recent bills were booked.
      expect(await call('purchasing:getAPAgings', { asOf: T0 - 2 })).toEqual(
        aging(
          T0 - 2,
          // Two seconds earlier the 30-days-and-a-second bill is still within 30 days.
          ['174926.5000', '200.0000', '0.0000', '100.0000', '100.0000'],
          [2, 2, 0, 1, 1],
          '175326.5000'
        )
      )
      expect(await call('purchasing:getAPAgings', { asOf: 0 })).toEqual(
        aging(0, [ZERO, ZERO, ZERO, ZERO, ZERO], [0, 0, 0, 0, 0], ZERO)
      )
      await expectInvalid(backend, 'purchasing:getAPAgings', [
        null,
        { asOf: -1 },
        { asOf: 1.5 },
        { asOf: '1' },
      ])
    })
  })

  // ── getSupplierStatement ───────────────────────────────────────────────

  describe('purchasing:getSupplierStatement', () => {
    it('folds bills, payments, debit notes and their voids into a running AP ledger', async () => {
      const b1 = await createPostedBill(backend, {
        issuedAtUtc: T0 - 10 * DAY,
        lines: [{ itemId: ITEM, qty: '10', unitCost: '1000', taxRate: '11' }],
      })
      const b2 = await createPostedBill(backend, {
        issuedAtUtc: T0 - 8 * DAY,
        lines: [{ itemId: ITEM_B, qty: '1', unitCost: '500' }],
      })
      await createBill(backend, { issuedAtUtc: T0 - 9 * DAY })
      const p1 = await pay(backend, b1, '5000', { paidAtUtc: T0 - 5 * DAY, reference: 'TRF-1' })
      const p2 = await pay(backend, b1, '100', { paidAtUtc: T0 - 4 * DAY })
      const note = await call('purchasing:createDebitNote', {
        billId: b1,
        issuedAtUtc: T0 - 3 * DAY,
        reason: 'Rusak',
        lines: [{ itemId: ITEM, qty: '1' }],
      })
      const n1 = (note.debitNote as { id: string }).id
      await call('purchasing:postDebitNote', { debitNoteId: n1 })
      await backend.setNow(T0 - 2 * DAY)
      await call('purchasing:voidPaymentMade', { paymentId: p2 })
      await backend.setNow(T0 - DAY)
      await call('purchasing:voidVendorBill', { billId: b2 })
      await backend.setNow(T0)
      const row = (r: Record<string, unknown>) => ({
        reference: null,
        currencyCode: 'IDR',
        debit: '0.0000',
        credit: '0.0000',
        debitBase: '0.0000',
        creditBase: '0.0000',
        ...r,
      })
      const rows = [
        row({
          date: T0 - 10 * DAY,
          documentNumber: 'BILL-001/2027',
          refType: 'invoice',
          refId: b1,
          credit: '11100.0000',
          creditBase: '11100.0000',
          balanceBase: '11100.0000',
          balance: '11100.0000',
        }),
        row({
          date: T0 - 8 * DAY,
          documentNumber: 'BILL-002/2027',
          refType: 'invoice',
          refId: b2,
          credit: '500.0000',
          creditBase: '500.0000',
          balanceBase: '11600.0000',
          balance: '11600.0000',
        }),
        row({
          date: T0 - 5 * DAY,
          documentNumber: 'BILL-001/2027',
          refType: 'payment',
          refId: p1,
          reference: 'TRF-1',
          debit: '5000.0000',
          debitBase: '5000.0000',
          balanceBase: '6600.0000',
          balance: '6600.0000',
        }),
        row({
          date: T0 - 4 * DAY,
          documentNumber: 'BILL-001/2027',
          refType: 'payment',
          refId: p2,
          debit: '100.0000',
          debitBase: '100.0000',
          balanceBase: '6500.0000',
          balance: '6500.0000',
        }),
        row({
          date: T0 - 3 * DAY,
          documentNumber: 'DN-001/2027',
          refType: 'credit_note',
          refId: n1,
          reference: 'Rusak',
          debit: '1110.0000',
          debitBase: '1110.0000',
          balanceBase: '5390.0000',
          balance: '5390.0000',
        }),
        row({
          date: T0 - 2 * DAY,
          documentNumber: 'BILL-001/2027',
          refType: 'payment_void',
          refId: p2,
          credit: '100.0000',
          creditBase: '100.0000',
          balanceBase: '5490.0000',
          balance: '5490.0000',
        }),
        row({
          date: T0 - DAY,
          documentNumber: 'BILL-002/2027',
          refType: 'invoice_void',
          refId: b2,
          debit: '500.0000',
          debitBase: '500.0000',
          balanceBase: '4990.0000',
          balance: '4990.0000',
        }),
      ]
      const res = await call('purchasing:getSupplierStatement', { supplierId: SUP }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        statement: {
          partyId: SUP,
          partyCode: 'SUP-A',
          partyName: 'PT Alpha Supplies',
          from: null,
          to: null,
          baseCurrency: 'IDR',
          openingBalanceBase: '0.0000',
          closingBalanceBase: '4990.0000',
          openingBalances: [],
          closingBalances: [{ currencyCode: 'IDR', amount: '4990.0000' }],
          rows,
        },
      })
      expect(Object.keys(res.statement as object)).toEqual([
        'partyId',
        'partyCode',
        'partyName',
        'from',
        'to',
        'baseCurrency',
        'openingBalanceBase',
        'closingBalanceBase',
        'openingBalances',
        'closingBalances',
        'rows',
      ])
      expect(Object.keys((res.statement as { rows: object[] }).rows[0] as object)).toEqual([
        'date',
        'documentNumber',
        'refType',
        'refId',
        'reference',
        'currencyCode',
        'debit',
        'credit',
        'debitBase',
        'creditBase',
        'balanceBase',
        'balance',
      ])
      // A range: everything before `from` folds into the opening balance.
      const ranged = await call('purchasing:getSupplierStatement', {
        supplierId: SUP,
        from: T0 - 5 * DAY,
        to: T0 - 3 * DAY,
      })
      expect(ranged).toEqual({
        ok: true,
        statement: {
          partyId: SUP,
          partyCode: 'SUP-A',
          partyName: 'PT Alpha Supplies',
          from: T0 - 5 * DAY,
          to: T0 - 3 * DAY,
          baseCurrency: 'IDR',
          openingBalanceBase: '11600.0000',
          closingBalanceBase: '5390.0000',
          openingBalances: [{ currencyCode: 'IDR', amount: '11600.0000' }],
          closingBalances: [{ currencyCode: 'IDR', amount: '5390.0000' }],
          rows: rows.slice(2, 5),
        },
      })
      // A range with no rows: the closing balance is the opening one.
      expect(
        (await call('purchasing:getSupplierStatement', { supplierId: SUP, from: T0 + DAY }))
          .statement
      ).toMatchObject({
        openingBalanceBase: '4990.0000',
        closingBalanceBase: '4990.0000',
        rows: [],
      })
    })

    it('shows foreign bills in their currency next to the booked base', async () => {
      const usd = await usdBill()
      const res = await call('purchasing:getSupplierStatement', { supplierId: SUP_B })
      expect(res.statement).toMatchObject({
        partyCode: 'SUP-B',
        closingBalanceBase: '354067.4185',
        closingBalances: [{ currencyCode: 'USD', amount: '22.4800' }],
        rows: [
          {
            refId: usd,
            currencyCode: 'USD',
            credit: '22.4800',
            creditBase: '354067.4185',
            balance: '22.4800',
          },
        ],
      })
    })

    it('a deleted supplier still has a statement; an unknown one is NOT_FOUND', async () => {
      expect(
        (await call('purchasing:getSupplierStatement', { supplierId: SUP_GONE })).statement
      ).toMatchObject({ partyName: 'PT Gone', rows: [], closingBalances: [] })
      expect(await call('purchasing:getSupplierStatement', { supplierId: 'ghost' })).toEqual(
        err('PURCHASING_NOT_FOUND', 'supplier_not_found: ghost')
      )
      await expectInvalid(backend, 'purchasing:getSupplierStatement', [
        null,
        {},
        { supplierId: '' },
        { supplierId: SUP, from: -1 },
        { supplierId: SUP, to: 2.5 },
      ])
    })
  })

  // ── debit notes ────────────────────────────────────────────────────────

  describe('purchasing:createDebitNote', () => {
    it('a bill-based note copies cost and tax from the bill, numbers it and audits', async () => {
      const billId = await createPostedBill(backend)
      await backend.setNow(T0 + 50)
      const res = await call(
        'purchasing:createDebitNote',
        { billId, reason: 'Rusak', lines: [{ itemId: ITEM, qty: '2' }] },
        STAFF_WINDOW
      )
      const note = res.debitNote as Record<string, unknown>
      const id = note.id as string
      expect(id).toMatch(NANOID)
      const shape = {
        id,
        documentNumber: 'DN-001/2027',
        supplierId: SUP,
        supplierName: 'PT Alpha Supplies',
        billId,
        billDocumentNumber: BILL,
        currencyCode: 'IDR',
        fxRateLocked: '1',
        subtotal: '30000.0000',
        taxAmount: '3300.0000',
        total: '33300.0000',
        totalBase: null,
        status: 'draft',
        reason: 'Rusak',
        issuedAtUtc: T0 + 50,
        postedAtUtc: null,
        voidedAtUtc: null,
        createdAt: T0 + 50,
        updatedAt: T0 + 50,
      }
      expect(res).toEqual({ ok: true, debitNote: shape })
      expect(Object.keys(res)).toEqual(['ok', 'debitNote'])
      expect(Object.keys(note)).toEqual(DEBIT_NOTE_KEYS)
      const lines = await backend.sql<Record<string, unknown>>(
        'SELECT id, item_id, description, qty, unit_cost, tax_rate, line_subtotal, line_tax, restock FROM purchase_debit_note_lines WHERE debit_note_id = ?',
        [id]
      )
      expect(lines).toEqual([
        {
          id: expect.stringMatching(NANOID),
          item_id: ITEM,
          description: 'Kertas A4',
          qty: '2.0000',
          unit_cost: '15000.0000',
          tax_rate: '11',
          line_subtotal: '30000.0000',
          line_tax: '3300.0000',
          restock: 1,
        },
      ])
      expect(
        await backend.sql('SELECT created_by_user_id FROM purchase_debit_notes WHERE id = ?', [id])
      ).toEqual([{ created_by_user_id: staffId }])
      expect(await auditRows(backend, 'purchase_debit_note')).toEqual([
        {
          actor: staffId,
          entity: 'purchase_debit_note',
          entityId: id,
          action: 'create',
          before: null,
          after: {
            ...shape,
            lines: [
              {
                id: lines[0]?.id,
                debitNoteId: id,
                itemId: ITEM,
                description: 'Kertas A4',
                qty: '2.0000',
                unitCost: '15000.0000',
                taxRate: '11',
                lineSubtotal: '30000.0000',
                lineTax: '3300.0000',
                restock: true,
              },
            ],
          },
          ts: T0 + 50,
        },
      ])
      // Nothing moves until it is posted.
      expect(
        await backend.sql(
          "SELECT COUNT(*) AS n FROM stock_movements WHERE ref_type = 'purchase_debit_note'"
        )
      ).toEqual([{ n: 0 }])
    })

    it('limits each item to the returnable quantity, counting draft and posted notes', async () => {
      const billId = await createPostedBill(backend)
      await call('purchasing:createDebitNote', { billId, lines: [{ itemId: ITEM, qty: '6' }] })
      await refused(
        'purchasing:createDebitNote',
        {
          billId,
          lines: [
            { itemId: ITEM, qty: '3' },
            { itemId: ITEM, qty: '1.5' },
          ],
        },
        err(
          'PURCHASING_RETURN_QTY_EXCEEDED',
          `debit_note_qty_exceeds_returnable: item ${ITEM} requested 4.5000 > returnable 4.0000`
        )
      )
      const ok = await call('purchasing:createDebitNote', {
        billId,
        lines: [
          { itemId: ITEM, qty: '4', description: 'sisa', restock: false },
          { itemId: ITEM_B, qty: '3' },
        ],
      })
      // 4 × 15000 + 3 × 2500.5 = 67501.5, PPN 7425.165 rounded down to 7425.
      expect(ok.debitNote).toMatchObject({ documentNumber: 'DN-002/2027', total: '74926.5000' })
    })

    it('refuses bad bill references and lines, writing nothing', async () => {
      const billId = await createPostedBill(backend)
      const draft = await createBill(backend)
      const cases: Array<[Record<string, unknown>, Envelope]> = [
        [
          { billId: 'ghost', lines: [{ itemId: ITEM, qty: '1' }] },
          err('PURCHASING_NOT_FOUND', 'vendor_bill_not_found: ghost'),
        ],
        [
          { billId: draft, lines: [{ itemId: ITEM, qty: '1' }] },
          err(
            'PURCHASING_BILL_NOT_POSTED',
            'vendor_bill_not_posted: cannot return against a draft bill'
          ),
        ],
        [
          { billId, supplierId: SUP_B, lines: [{ itemId: ITEM, qty: '1' }] },
          err(
            'PURCHASING_INVALID_INPUT',
            'debit_note_supplier_mismatch: supplier differs from the bill'
          ),
        ],
        [
          { billId, lines: [{ qty: '1', unitCost: '5' }] },
          err(
            'PURCHASING_INVALID_INPUT',
            'debit_note_line_item_required: bill-based lines need itemId'
          ),
        ],
        [
          { billId, lines: [{ itemId: SERVICE, qty: '1' }] },
          err('PURCHASING_INVALID_INPUT', `debit_note_item_not_on_bill: ${SERVICE}`),
        ],
        [
          { lines: [{ qty: '1', unitCost: '5' }] },
          err('PURCHASING_INVALID_INPUT', 'debit_note_supplier_required'),
        ],
        [
          { supplierId: 'ghost', lines: [{ qty: '1', unitCost: '5' }] },
          err('PURCHASING_NOT_FOUND', 'supplier_not_found: ghost'),
        ],
        [
          { supplierId: SUP, lines: [{ qty: '1' }] },
          err('PURCHASING_INVALID_INPUT', 'debit_note_unit_cost_required'),
        ],
        [
          { supplierId: SUP, lines: [{ qty: '1', unitCost: '5', restock: true }] },
          err('PURCHASING_INVALID_INPUT', 'debit_note_restock_needs_item'),
        ],
        [
          { supplierId: SUP, lines: [{ itemId: ITEM_OFF, qty: '1', unitCost: '5' }] },
          err('PURCHASING_INVALID_INPUT', `item_inactive: ${ITEM_OFF}`),
        ],
        [
          { supplierId: SUP_B, lines: [{ qty: '1', unitCost: '5' }] },
          err('PURCHASING_FX_RATE_MISSING', 'fx_rate_missing: no USD->IDR rate; pass fxRateLocked'),
        ],
        [
          { supplierId: SUP, fxRateLocked: '3', lines: [{ qty: '1', unitCost: '5' }] },
          err(
            'PURCHASING_INVALID_INPUT',
            'invalid_fx_rate: base-currency documents must use rate 1'
          ),
        ],
      ]
      for (const [payload, expected] of cases) {
        await refused('purchasing:createDebitNote', payload, expected)
      }
    })

    it('a standalone note takes free lines in the supplier currency (or the one given)', async () => {
      const res = await call('purchasing:createDebitNote', {
        supplierId: SUP_B,
        fxRateLocked: '15000.5',
        issuedAtUtc: T0 - DAY,
        lines: [
          { description: 'Potongan harga', qty: '1', unitCost: '10.005', taxRate: '11' },
          { itemId: ITEM, qty: '2', unitCost: '1' },
        ],
      })
      // USD: PPN 10.005 × 11 % = 1.10055 → 1.10.
      expect(res.debitNote).toMatchObject({
        supplierId: SUP_B,
        billId: null,
        billDocumentNumber: null,
        currencyCode: 'USD',
        fxRateLocked: '15000.5',
        subtotal: '12.0050',
        taxAmount: '1.1000',
        total: '13.1050',
        issuedAtUtc: T0 - DAY,
      })
      const id = (res.debitNote as { id: string }).id
      expect(
        await backend.sql(
          'SELECT item_id, description, qty, unit_cost, tax_rate, line_subtotal, line_tax, restock FROM purchase_debit_note_lines WHERE debit_note_id = ? ORDER BY rowid',
          [id]
        )
      ).toEqual([
        {
          item_id: null,
          description: 'Potongan harga',
          qty: '1.0000',
          unit_cost: '10.0050',
          tax_rate: '11',
          line_subtotal: '10.0050',
          line_tax: '1.1000',
          restock: 0,
        },
        {
          item_id: ITEM,
          description: '',
          qty: '2.0000',
          unit_cost: '1.0000',
          tax_rate: '0',
          line_subtotal: '2.0000',
          line_tax: '0.0000',
          restock: 1,
        },
      ])
      const idrNote = await call('purchasing:createDebitNote', {
        supplierId: SUP_B,
        currencyCode: 'IDR',
        lines: [{ qty: '1', unitCost: '5' }],
      })
      expect(idrNote.debitNote).toMatchObject({ currencyCode: 'IDR', fxRateLocked: '1' })
    })

    it('rejects a malformed request', async () => {
      const line = { qty: '1', unitCost: '1' }
      const ok = { supplierId: SUP, lines: [line] }
      await expectInvalid(backend, 'purchasing:createDebitNote', [
        null,
        {},
        { ...ok, lines: [] },
        { ...ok, lines: Array.from({ length: 501 }, () => line) },
        { ...ok, billId: '' },
        { ...ok, supplierId: '' },
        { ...ok, currencyCode: '' },
        { ...ok, fxRateLocked: '0' },
        { ...ok, issuedAtUtc: -1 },
        { ...ok, reason: 'r'.repeat(501) },
        { ...ok, lines: [{ ...line, qty: '0' }] },
        { ...ok, lines: [{ ...line, qty: undefined }] },
        { ...ok, lines: [{ ...line, unitCost: '-1' }] },
        { ...ok, lines: [{ ...line, taxRate: '101' }] },
        { ...ok, lines: [{ ...line, itemId: '' }] },
        { ...ok, lines: [{ ...line, description: 'd'.repeat(501) }] },
        { ...ok, lines: [{ ...line, restock: 'yes' }] },
      ])
    })
  })

  describe('purchasing:postDebitNote', () => {
    async function note(payload: Record<string, unknown>): Promise<string> {
      const res = await call('purchasing:createDebitNote', payload)
      if (res.ok !== true) throw new Error(JSON.stringify(res))
      return (res.debitNote as { id: string }).id
    }

    it('sends the goods back at the receipt cost and books Dr Hutang / Cr Persediaan + PPN', async () => {
      const billId = await createPostedBill(backend, { issuedAtUtc: T0 - 2 * DAY })
      // A later receipt at another cost moves the average; the return still leaves at 15000.
      const later = await createPostedBill(backend, {
        lines: [{ itemId: ITEM, qty: '10', unitCost: '17000' }],
      })
      expect(later).toMatch(NANOID)
      const id = await note({ billId, issuedAtUtc: T0 - DAY, lines: [{ itemId: ITEM, qty: '2' }] })
      await backend.setNow(T0 + 9)
      const res = await call('purchasing:postDebitNote', { debitNoteId: id }, STAFF_WINDOW)
      const shape = {
        id,
        documentNumber: 'DN-001/2027',
        supplierId: SUP,
        supplierName: 'PT Alpha Supplies',
        billId,
        billDocumentNumber: BILL,
        currencyCode: 'IDR',
        fxRateLocked: '1',
        subtotal: '30000.0000',
        taxAmount: '3300.0000',
        total: '33300.0000',
        totalBase: '33300.0000',
        status: 'posted',
        reason: null,
        issuedAtUtc: T0 - DAY,
        postedAtUtc: T0 + 9,
        voidedAtUtc: null,
        createdAt: T0,
        updatedAt: T0 + 9,
      }
      expect(res).toEqual({ ok: true, debitNote: shape })
      expect(Object.keys(res.debitNote as object)).toEqual(DEBIT_NOTE_KEYS)
      expect(await movements(backend, id)).toEqual([
        {
          ts_utc: T0 - DAY,
          item_id: ITEM,
          warehouse_id: WH,
          qty_in: '0.0000',
          qty_out: '2.0000',
          unit_cost: '15000.0000',
          ref_type: 'purchase_debit_note',
          ref_id: id,
          created_by_user_id: staffId,
        },
      ])
      // (20 × 16000 − 2 × 15000) / 18 = 16111.1111.
      expect((await stockLevels(backend))[0]).toEqual({
        item_id: ITEM,
        warehouse_id: WH,
        qty: '18.0000',
        avg_cost: '16111.1111',
      })
      expect(await ledger(backend, id, ['purchase_debit_note'])).toEqual([
        {
          ts: T0 - DAY,
          memo: 'Debit note DN-001/2027',
          refType: 'purchase_debit_note',
          refId: id,
          postedBy: staffId,
          lines: [
            idr('2100', '33300.0000', '0.0000'),
            idr('1300', '0.0000', '30000.0000'),
            idr('1400', '0.0000', '3300.0000'),
          ],
        },
      ])
      expect(await billRow(billId)).toMatchObject({
        status: 'posted',
        amountDebited: '33300.0000',
        balanceDue: '141526.5000',
        balanceDueBase: '141526.5000',
      })
      expect((await auditRows(backend, 'purchase_debit_note', id))[1]).toEqual({
        actor: staffId,
        entity: 'purchase_debit_note',
        entityId: id,
        action: 'update',
        before: {
          ...shape,
          totalBase: null,
          status: 'draft',
          postedAtUtc: null,
          updatedAt: T0,
        },
        after: shape,
        ts: T0 + 9,
      })
    })

    it('price-only lines go to HPP; a note settling the bill marks it paid', async () => {
      const billId = await createPostedBill(backend)
      await pay(backend, billId, '100000')
      const priceOnly = await note({
        billId,
        lines: [{ itemId: ITEM_B, qty: '1', restock: false }],
      })
      await call('purchasing:postDebitNote', { debitNoteId: priceOnly })
      // 2500.5 + 11 % → tax 275 (rounded down).
      expect((await ledger(backend, priceOnly, ['purchase_debit_note']))[0]?.lines).toEqual([
        idr('2100', '2775.5000', '0.0000'),
        idr('1400', '0.0000', '275.0000'),
        idr('5100', '0.0000', '2500.5000'),
      ])
      expect(await movements(backend, priceOnly)).toEqual([])
      // 72051 is still open; this note is worth 4 × 15000 + 2 × 2500.5 = 65001 + PPN 7150.
      // TS quirk: a note may exceed the open balance; the balance clips at zero.
      const rest = await note({
        billId,
        lines: [
          { itemId: ITEM, qty: '4' },
          { itemId: ITEM_B, qty: '2' },
        ],
      })
      const res = await call('purchasing:postDebitNote', { debitNoteId: rest })
      expect(res.debitNote).toMatchObject({ total: '72151.0000', totalBase: '72151.0000' })
      expect(await billRow(billId)).toMatchObject({
        status: 'paid',
        amountDebited: '74926.5000',
        balanceDue: '0.0000',
        balanceDueBase: '0.0000',
      })
    })

    it('a note equal to the open balance clears the exact AP base and flips the bill to paid', async () => {
      // AP base 1.0002 vs total 1.0001 (stored 4-dp line cost, see part 1).
      const billId = await createPostedBill(backend, {
        lines: [{ itemId: SERVICE, qty: '3', unitCost: '0.33335' }],
      })
      const id = await note({ billId, lines: [{ itemId: SERVICE, qty: '3' }] })
      expect((await call('purchasing:getDebitNote', { id })).debitNote).toMatchObject({
        total: '1.0002',
      })
      const res = await call('purchasing:postDebitNote', { debitNoteId: id })
      expect(res.debitNote).toMatchObject({ status: 'posted', totalBase: '1.0002' })
      expect(await billRow(billId)).toMatchObject({
        status: 'paid',
        amountDebited: '1.0002',
        balanceDue: '0.0000',
        balanceDueBase: '0.0000',
      })
      // A service line credits its expense account; no stock moves.
      expect((await ledger(backend, id, ['purchase_debit_note']))[0]?.lines).toEqual([
        idr('2100', '1.0002', '0.0000'),
        idr('5900', '0.0000', '1.0002'),
      ])
    })

    it('a foreign standalone note books the base at its rate; a zero note posts with no entry', async () => {
      await insertStockLevel(backend, ITEM, WH, '10')
      const id = await note({
        supplierId: SUP_B,
        fxRateLocked: '15000',
        lines: [{ itemId: ITEM, qty: '2', unitCost: '1.5', taxRate: '11' }],
      })
      const res = await call('purchasing:postDebitNote', { debitNoteId: id })
      // 3 USD + PPN 0.33 = 3.33 → 49950 base; stock leaves at the moving average 1000.
      expect(res.debitNote).toMatchObject({ total: '3.3300', totalBase: '49950.0000' })
      expect((await ledger(backend, id, ['purchase_debit_note']))[0]?.lines).toEqual([
        fx('2100', '49950.0000', '0.0000', '15000', 'USD', '3.3300'),
        fx('1300', '0.0000', '2000.0000', '15000', 'USD', null),
        fx('1400', '0.0000', '4950.0000', '15000', 'USD', '0.3300'),
        fx('5100', '0.0000', '43000.0000', '15000', 'USD', null),
      ])
      // TS quirk: a zero-value note posts without any journal entry.
      const zero = await note({ supplierId: SUP, lines: [{ qty: '1', unitCost: '0' }] })
      expect(
        (await call('purchasing:postDebitNote', { debitNoteId: zero })).debitNote
      ).toMatchObject({ status: 'posted', totalBase: '0.0000' })
      expect(await ledger(backend, zero, ['purchase_debit_note'])).toEqual([])
    })

    it('refuses a posted, unknown, closed-period, sold-out or no-longer-open note, writing nothing', async () => {
      const billId = await createPostedBill(backend)
      const posted = await note({ billId, lines: [{ itemId: ITEM, qty: '1' }] })
      await call('purchasing:postDebitNote', { debitNoteId: posted })
      await refused(
        'purchasing:postDebitNote',
        { debitNoteId: posted },
        err('PURCHASING_INVALID_STATUS_TRANSITION', 'invalid_status_transition: posted → posted')
      )
      await refused(
        'purchasing:postDebitNote',
        { debitNoteId: 'ghost' },
        err('PURCHASING_NOT_FOUND', 'debit_note_not_found: ghost')
      )
      const old = await note({ billId, issuedAtUtc: OLD, lines: [{ itemId: ITEM, qty: '1' }] })
      await closePeriod(backend, '2027-01-05')
      await refused(
        'purchasing:postDebitNote',
        { debitNoteId: old },
        periodClosed(OLD, '2027-01-05')
      )
      await closePeriod(backend, null)
      const sold = await note({ billId, lines: [{ itemId: ITEM, qty: '2' }] })
      await backend.exec("UPDATE stock_levels SET qty = '1' WHERE item_id = ?", [ITEM])
      await refused(
        'purchasing:postDebitNote',
        { debitNoteId: sold },
        err(
          'PURCHASING_INSUFFICIENT_STOCK',
          `insufficient_stock: item ${ITEM} on-hand 1.0000 < requested 2.0000`
        )
      )
      await backend.exec("UPDATE stock_levels SET qty = '100' WHERE item_id = ?", [ITEM])
      // The stored line grew past what is returnable.
      await backend.exec("UPDATE purchase_debit_note_lines SET qty = '9' WHERE debit_note_id = ?", [
        sold,
      ])
      await refused(
        'purchasing:postDebitNote',
        { debitNoteId: sold },
        err(
          'PURCHASING_RETURN_QTY_EXCEEDED',
          `debit_note_qty_exceeds_returnable: item ${ITEM} requested 9.0000 > returnable 8.0000`
        )
      )
      // The source bill was voided after the draft was made.
      const other = await createPostedBill(backend)
      const orphan = await note({ billId: other, lines: [{ itemId: ITEM_B, qty: '1' }] })
      await call('purchasing:voidVendorBill', { billId: other })
      await refused(
        'purchasing:postDebitNote',
        { debitNoteId: orphan },
        err(
          'PURCHASING_BILL_NOT_POSTED',
          'vendor_bill_not_posted: debit note source bill is not open'
        )
      )
      await expectInvalid(backend, 'purchasing:postDebitNote', [null, {}, { debitNoteId: '' }])
    })
  })

  describe('purchasing:voidDebitNote', () => {
    it('a draft voids without any entry; a posted note reverses and takes the goods back in', async () => {
      const billId = await createPostedBill(backend)
      const d = await call('purchasing:createDebitNote', {
        billId,
        lines: [{ itemId: ITEM, qty: '1' }],
      })
      const draftId = (d.debitNote as { id: string }).id
      await backend.setNow(T0 + 1)
      const dv = await call('purchasing:voidDebitNote', { debitNoteId: draftId }, STAFF_WINDOW)
      expect(dv.debitNote).toMatchObject({
        status: 'void',
        voidedAtUtc: T0 + 1,
        postedAtUtc: null,
        totalBase: null,
        updatedAt: T0 + 1,
      })
      expect(
        await ledger(backend, draftId, ['purchase_debit_note', 'purchase_debit_note_void'])
      ).toEqual([])
      // Voided drafts no longer count against the returnable quantity.
      const p = await call('purchasing:createDebitNote', {
        billId,
        issuedAtUtc: T0 - DAY,
        lines: [
          { itemId: ITEM, qty: '10' },
          { itemId: ITEM_B, qty: '3' },
        ],
      })
      const postedId = (p.debitNote as { id: string }).id
      await call('purchasing:postDebitNote', { debitNoteId: postedId })
      expect(await billRow(billId)).toMatchObject({ status: 'paid' })
      await backend.setNow(T0 + 2)
      const res = await call('purchasing:voidDebitNote', { debitNoteId: postedId })
      expect(res.debitNote).toMatchObject({
        status: 'void',
        voidedAtUtc: T0 + 2,
        postedAtUtc: T0 + 1,
        totalBase: '174826.5000',
      })
      expect(Object.keys(res.debitNote as object)).toEqual(DEBIT_NOTE_KEYS)
      expect((await movements(backend, postedId)).slice(2)).toEqual([
        expect.objectContaining({
          ts_utc: T0 - DAY,
          item_id: ITEM,
          qty_in: '10.0000',
          unit_cost: '15000.0000',
          ref_type: 'purchase_debit_note_void',
        }),
        expect.objectContaining({
          ts_utc: T0 - DAY,
          item_id: ITEM_B,
          qty_in: '3.0000',
          unit_cost: '2500.5000',
          ref_type: 'purchase_debit_note_void',
        }),
      ])
      expect((await ledger(backend, postedId, ['purchase_debit_note_void']))[0]).toEqual({
        ts: T0 - DAY,
        memo: 'Void debit note DN-002/2027',
        refType: 'purchase_debit_note_void',
        refId: postedId,
        postedBy: rootId,
        lines: [
          idr('2100', '0.0000', '174826.5000'),
          idr('1300', '157501.5000', '0.0000'),
          idr('1400', '17325.0000', '0.0000'),
        ],
      })
      expect(await billRow(billId)).toMatchObject({ status: 'posted', amountDebited: '0.0000' })
      expect(
        (await auditRows(backend, 'purchase_debit_note', postedId)).map((a) => a.action)
      ).toEqual(['create', 'update', 'update'])
      // Voiding again answers the void note and writes nothing.
      const before = await snapshot(backend)
      expect(await call('purchasing:voidDebitNote', { debitNoteId: postedId })).toEqual(res)
      expect(await snapshot(backend)).toEqual(before)
    })

    it('refuses an unknown note and a closed period', async () => {
      const billId = await createPostedBill(backend)
      const n = await call('purchasing:createDebitNote', {
        billId,
        issuedAtUtc: OLD,
        lines: [{ itemId: ITEM, qty: '1' }],
      })
      const id = (n.debitNote as { id: string }).id
      await call('purchasing:postDebitNote', { debitNoteId: id })
      await closePeriod(backend, '2027-01-05')
      await refused(
        'purchasing:voidDebitNote',
        { debitNoteId: id },
        periodClosed(OLD, '2027-01-05')
      )
      await refused(
        'purchasing:voidDebitNote',
        { debitNoteId: 'ghost' },
        err('PURCHASING_NOT_FOUND', 'debit_note_not_found: ghost')
      )
      await expectInvalid(backend, 'purchasing:voidDebitNote', [null, {}, { debitNoteId: '' }])
    })
  })

  describe('purchasing:listDebitNotes / getDebitNote / getReturnableLines', () => {
    it('lists newest first with filters and paging; gets one with its lines', async () => {
      const b1 = await createPostedBill(backend)
      const n1 = await call('purchasing:createDebitNote', {
        billId: b1,
        lines: [{ itemId: ITEM, qty: '1' }],
      })
      await backend.setNow(T0 + 1)
      const n2 = await call('purchasing:createDebitNote', {
        supplierId: SUP_B,
        currencyCode: 'IDR',
        lines: [{ qty: '1', unitCost: '5' }],
      })
      await backend.setNow(T0 + 2)
      const n3 = await call('purchasing:createDebitNote', {
        billId: b1,
        lines: [{ itemId: ITEM_B, qty: '1' }],
      })
      const [i1, i2, i3] = [n1, n2, n3].map((n) => (n.debitNote as { id: string }).id)
      await call('purchasing:postDebitNote', { debitNoteId: i1 })
      await call('purchasing:voidDebitNote', { debitNoteId: i3 })
      const ids = async (payload: unknown) =>
        (
          (await call('purchasing:listDebitNotes', payload)).debitNotes as Array<{ id: string }>
        ).map((n) => n.id)
      const all = await call('purchasing:listDebitNotes', {}, STAFF_WINDOW)
      expect((all.debitNotes as Array<{ id: string }>).map((n) => n.id)).toEqual([i3, i2, i1])
      expect(Object.keys(all)).toEqual(['ok', 'debitNotes'])
      expect(Object.keys((all.debitNotes as object[])[0] as object)).toEqual(DEBIT_NOTE_KEYS)
      expect(await ids({ supplierId: SUP })).toEqual([i3, i1])
      expect(await ids({ billId: b1 })).toEqual([i3, i1])
      expect(await ids({ status: ['posted'] })).toEqual([i1])
      expect(await ids({ status: ['draft', 'void'] })).toEqual([i3, i2])
      expect(await ids({ status: [] })).toEqual([i3, i2, i1])
      expect(await ids({ limit: 1, offset: 1 })).toEqual([i2])
      expect(await ids({ billId: 'ghost' })).toEqual([])
      await backend.exec('UPDATE purchase_debit_notes SET deleted_at = ? WHERE id = ?', [T0, i2])
      expect(await ids({})).toEqual([i3, i1])

      const got = await call('purchasing:getDebitNote', { id: i1 }, STAFF_WINDOW)
      const lineId = await backend.sql<{ id: string }>(
        'SELECT id FROM purchase_debit_note_lines WHERE debit_note_id = ?',
        [i1]
      )
      expect(got).toEqual({
        ok: true,
        debitNote: {
          id: i1,
          documentNumber: 'DN-001/2027',
          supplierId: SUP,
          supplierName: 'PT Alpha Supplies',
          billId: b1,
          billDocumentNumber: BILL,
          currencyCode: 'IDR',
          fxRateLocked: '1',
          subtotal: '15000.0000',
          taxAmount: '1650.0000',
          total: '16650.0000',
          totalBase: '16650.0000',
          status: 'posted',
          reason: null,
          issuedAtUtc: T0,
          postedAtUtc: T0 + 2,
          voidedAtUtc: null,
          createdAt: T0,
          updatedAt: T0 + 2,
        },
        lines: [
          {
            id: lineId[0]?.id,
            debitNoteId: i1,
            itemId: ITEM,
            description: 'Kertas A4',
            qty: '1.0000',
            unitCost: '15000.0000',
            taxRate: '11',
            lineSubtotal: '15000.0000',
            lineTax: '1650.0000',
            restock: true,
          },
        ],
      })
      expect(Object.keys(got)).toEqual(['ok', 'debitNote', 'lines'])
      expect(await call('purchasing:getDebitNote', { id: 'ghost' })).toEqual(
        err('PURCHASING_NOT_FOUND', 'debit_note_not_found: ghost')
      )
      expect(await call('purchasing:getDebitNote', { id: i2 })).toEqual(
        err('PURCHASING_NOT_FOUND', `debit_note_not_found: ${i2}`)
      )
      await expectInvalid(backend, 'purchasing:listDebitNotes', [
        null,
        { supplierId: '' },
        { billId: '' },
        { status: ['paid'] },
        { status: ['draft', 'posted', 'void', 'draft'] },
        { limit: -1 },
        { offset: 1.5 },
      ])
      await expectInvalid(backend, 'purchasing:getDebitNote', [null, {}, { id: '' }])
    })

    it('returnable lines: per item, billed − (draft + posted) notes, never below zero', async () => {
      const billId = await createPostedBill(backend, {
        lines: [
          { itemId: ITEM, qty: '4', unitCost: '100', taxRate: '11' },
          { itemId: ITEM_B, qty: '2', unitCost: '50' },
          { itemId: ITEM, qty: '1.5', unitCost: '120', taxRate: '11' },
        ],
      })
      await call('purchasing:createDebitNote', { billId, lines: [{ itemId: ITEM, qty: '2' }] })
      const posted = await call('purchasing:createDebitNote', {
        billId,
        lines: [{ itemId: ITEM_B, qty: '2' }],
      })
      await call('purchasing:postDebitNote', {
        debitNoteId: (posted.debitNote as { id: string }).id,
      })
      const voided = await call('purchasing:createDebitNote', {
        billId,
        lines: [{ itemId: ITEM, qty: '1' }],
      })
      await call('purchasing:voidDebitNote', {
        debitNoteId: (voided.debitNote as { id: string }).id,
      })
      const res = await call('purchasing:getReturnableLines', { billId }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        lines: [
          {
            itemId: ITEM,
            itemName: 'Kertas A4',
            unitCost: '100.0000',
            taxRate: '11',
            billedQty: '5.5000',
            returnedQty: '2.0000',
            returnableQty: '3.5000',
          },
          {
            itemId: ITEM_B,
            itemName: 'Tinta Hitam',
            unitCost: '50.0000',
            taxRate: '0',
            billedQty: '2.0000',
            returnedQty: '2.0000',
            returnableQty: '0.0000',
          },
        ],
      })
      expect(Object.keys(res)).toEqual(['ok', 'lines'])
      expect(Object.keys((res.lines as object[])[0] as object)).toEqual([
        'itemId',
        'itemName',
        'unitCost',
        'taxRate',
        'billedQty',
        'returnedQty',
        'returnableQty',
      ])
      // TS quirk: a draft bill answers its lines too (no status check).
      const draft = await createBill(backend)
      expect((await call('purchasing:getReturnableLines', { billId: draft })).lines).toHaveLength(2)
      expect(await call('purchasing:getReturnableLines', { billId: 'ghost' })).toEqual(
        err('PURCHASING_NOT_FOUND', 'vendor_bill_not_found: ghost')
      )
      await expectInvalid(backend, 'purchasing:getReturnableLines', [null, {}, { billId: '' }])
    })
  })

  it('records belong to no user: staff void a payment the administrator recorded', async () => {
    const billId = await createPostedBill(backend)
    const p = await pay(backend, billId, '1')
    expect(
      (await call('purchasing:voidPaymentMade', { paymentId: p }, STAFF_WINDOW)).payment
    ).toMatchObject({ voidedAtUtc: T0 })
    expect(ADMIN_WINDOW).toBe(1)
  })
})
