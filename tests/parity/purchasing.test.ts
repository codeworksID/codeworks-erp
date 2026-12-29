/**
 * Parity — purchasing (purchasing:*), part 1: purchase orders, vendor
 * bills (create / read / list / edit / delete / post), the bill print-out
 * and the channel guard. Payments, voids, debit notes, the supplier
 * statement and AP aging are in purchasing-corners.test.ts.
 *
 * Runs against the Rust core.
 *
 * Fixtures are SQL (see purchasing-kit.ts): suppliers, items, the default
 * warehouse and the system accounts with fixed ids. The clock is frozen at
 * T0 (2027-01-15T08:00Z, the 15th in every zone from UTC-12 to UTC+14), so
 * document numbers carry the year 2027 everywhere. Period-lock cases book
 * on 2026-12-26 against a close through 2027-01-05.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DAY, insertStockLevel, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import { startWithHost } from './host-kit'
import {
  ACC,
  auditRows,
  caller,
  closePeriod,
  confirmedPo,
  createBill,
  createPo,
  createPostedBill,
  err,
  expectInvalid,
  fx,
  GUEST_WINDOW,
  guard,
  ITEM,
  ITEM_B,
  ITEM_GONE,
  ITEM_OFF,
  idr,
  insertRate,
  insertSupplierRow,
  ledger,
  movements,
  NANOID,
  PURCHASE_ORDER_KEYS,
  pay,
  periodClosed,
  postBill,
  SERVICE,
  STD_LINES,
  SUP,
  SUP_B,
  SUP_GONE,
  seedPurchasing,
  sequenceSetting,
  snapshot,
  stdBill,
  stdLines,
  stockLevels,
  VENDOR_BILL_KEYS,
  WH,
} from './purchasing-kit'

const OLD = T0 - 20 * DAY

/** The 27 purchasing channels with a payload that passes validation. */
const PAYLOADS: Record<string, unknown> = {
  'purchasing:listPurchaseOrders': {},
  'purchasing:createPurchaseOrder': { supplierId: SUP, currencyCode: 'IDR' },
  'purchasing:updatePurchaseOrderStatus': { id: 'x', status: 'sent' },
  'purchasing:updatePurchaseOrder': { id: 'x' },
  'purchasing:deletePurchaseOrder': { id: 'x' },
  'purchasing:getPurchaseOrder': { id: 'x' },
  'purchasing:createVendorBill': {
    supplierId: SUP,
    currencyCode: 'IDR',
    lines: [{ itemId: ITEM, qty: '1', unitCost: '1' }],
  },
  'purchasing:listVendorBills': {},
  'purchasing:getVendorBill': { id: 'x' },
  'purchasing:updateVendorBill': { billId: 'x' },
  'purchasing:deleteVendorBill': { billId: 'x' },
  'purchasing:postVendorBill': { billId: 'x' },
  'purchasing:voidVendorBill': { billId: 'x' },
  'purchasing:recordPaymentMade': {
    supplierId: SUP,
    billId: 'x',
    amount: '1',
    currencyCode: 'IDR',
  },
  'purchasing:recordSupplierPayment': {
    supplierId: SUP,
    paidAtUtc: T0,
    cashAccountCode: '1100',
    allocations: [{ billId: 'x', amount: '1' }],
  },
  'purchasing:voidPaymentMade': { paymentId: 'x' },
  'purchasing:listBillPayments': { billId: 'x' },
  'purchasing:listOpenBills': { supplierId: SUP },
  'purchasing:getAPAgings': { asOf: T0 },
  'purchasing:generateBillPdf': { billId: 'x' },
  'purchasing:getSupplierStatement': { supplierId: SUP },
  'purchasing:createDebitNote': { supplierId: SUP, lines: [{ qty: '1', unitCost: '1' }] },
  'purchasing:postDebitNote': { debitNoteId: 'x' },
  'purchasing:voidDebitNote': { debitNoteId: 'x' },
  'purchasing:listDebitNotes': {},
  'purchasing:getDebitNote': { id: 'x' },
  'purchasing:getReturnableLines': { billId: 'x' },
}

describe.each(BACKENDS)('purchasing ($name backend)', (backend) => {
  let rootId = ''
  let staffId = ''
  let dataDir = ''
  const call = caller(backend)

  beforeEach(async () => {
    dataDir = await startWithHost(backend, 'purchasing')
    await backend.setNow(T0)
    ;({ rootId, staffId } = await signInBoth(backend))
    await seedPurchasing(backend)
  })

  afterEach(async () => {
    await backend.stop()
  })

  async function billLineIds(billId: string): Promise<string[]> {
    const rows = await backend.sql<{ id: string }>(
      'SELECT id FROM vendor_bill_lines WHERE vendor_bill_id = ? ORDER BY rowid',
      [billId]
    )
    return rows.map((r) => r.id)
  }

  async function poLines(poId: string) {
    return backend.sql(
      'SELECT id, item_id, description, qty, unit_price, tax_rate, line_total, sort_order FROM purchase_order_lines WHERE purchase_order_id = ? ORDER BY sort_order',
      [poId]
    )
  }

  async function poStatus(poId: string): Promise<unknown> {
    return backend.sql('SELECT status, updated_at FROM purchase_orders WHERE id = ?', [poId])
  }

  async function refused(channel: string, payload: unknown, expected: Envelope): Promise<void> {
    const before = await snapshot(backend)
    expect(await call(channel, payload)).toEqual(expected)
    expect(await snapshot(backend)).toEqual(before)
  }

  // ── createPurchaseOrder ────────────────────────────────────────────────

  describe('purchasing:createPurchaseOrder', () => {
    const LINES = [
      { itemId: ITEM, description: 'Kertas', qty: '5', unitPrice: '1000.555', taxRate: '11' },
      { description: 'Ongkir', qty: '1', unitPrice: '25000', taxRate: '0' },
    ]

    it('creates a draft PO with lines, totals computed in main, a number and an audit row', async () => {
      const res = await call('purchasing:createPurchaseOrder', {
        supplierId: SUP,
        currencyCode: 'IDR',
        issuedAtUtc: T0 - 2 * DAY,
        fxRateLockedAt: 123,
        lines: LINES,
      })
      const po = res.purchaseOrder as Record<string, unknown>
      const id = po.id as string
      expect(id).toMatch(NANOID)
      // DPP at 11 %: 5 × 1000.555 = 5002.775 → PPN 550.30525 rounded DOWN to 550.
      const shape = {
        id,
        documentNumber: 'PO-001/2027',
        supplierId: SUP,
        supplierName: 'PT Alpha Supplies',
        currencyCode: 'IDR',
        fxRateLockedAt: 123,
        subtotal: '30002.7750',
        taxAmount: '550.0000',
        total: '30552.7750',
        status: 'draft',
        issuedAtUtc: T0 - 2 * DAY,
        createdAt: T0,
        updatedAt: T0,
      }
      expect(res).toEqual({ ok: true, purchaseOrder: shape })
      expect(Object.keys(res)).toEqual(['ok', 'purchaseOrder'])
      expect(Object.keys(po)).toEqual(PURCHASE_ORDER_KEYS)
      expect(
        await backend.sql(
          'SELECT document_number, supplier_id, currency_code, fx_rate_locked_at, subtotal, tax_amount, total, status, issued_at_utc, created_by_user_id, created_at, updated_at, deleted_at FROM purchase_orders'
        )
      ).toEqual([
        {
          document_number: 'PO-001/2027',
          supplier_id: SUP,
          currency_code: 'IDR',
          fx_rate_locked_at: 123,
          subtotal: '30002.7750',
          tax_amount: '550.0000',
          total: '30552.7750',
          status: 'draft',
          issued_at_utc: T0 - 2 * DAY,
          created_by_user_id: rootId,
          created_at: T0,
          updated_at: T0,
          deleted_at: null,
        },
      ])
      const lines = await poLines(id)
      expect(lines).toEqual([
        {
          id: expect.stringMatching(NANOID),
          item_id: ITEM,
          description: 'Kertas',
          qty: '5.0000',
          unit_price: '1000.5550',
          tax_rate: '11',
          line_total: '5552.7750',
          sort_order: 0,
        },
        {
          id: expect.stringMatching(NANOID),
          item_id: null,
          description: 'Ongkir',
          qty: '1.0000',
          unit_price: '25000.0000',
          tax_rate: '0',
          line_total: '25000.0000',
          sort_order: 1,
        },
      ])
      expect(await sequenceSetting(backend, 'purchase_order')).toEqual({
        pattern: 'PO-[0-999]/[YYYY]',
        nextNumber: 2,
        resetPolicy: 'yearly',
        lastResetKey: '2027',
      })
      expect(await auditRows(backend, 'purchase_order')).toEqual([
        {
          actor: rootId,
          entity: 'purchase_order',
          entityId: id,
          action: 'create',
          before: null,
          after: {
            ...shape,
            lines: lines.map((l) => ({
              id: l.id,
              itemId: l.item_id,
              description: l.description,
              qty: l.qty,
              unitPrice: l.unit_price,
              taxRate: l.tax_rate,
              lineTotal: l.line_total,
            })),
          },
          ts: T0,
        },
      ])
    })

    it('defaults the date to now and numbers each PO in the year of its own date', async () => {
      const a = await call('purchasing:createPurchaseOrder', {
        supplierId: SUP,
        currencyCode: 'IDR',
      })
      expect(a.purchaseOrder).toMatchObject({
        documentNumber: 'PO-001/2027',
        issuedAtUtc: T0,
        fxRateLockedAt: null,
      })
      // 2026-06-15T12:00Z: June 15 in every zone. The yearly counter resets
      // for 2026, then resets again for 2027 and skips the number taken.
      const mid2026 = Date.UTC(2026, 5, 15, 12) / 1000
      const b = await call('purchasing:createPurchaseOrder', {
        supplierId: SUP,
        currencyCode: 'IDR',
        issuedAtUtc: mid2026,
      })
      expect(b.purchaseOrder).toMatchObject({ documentNumber: 'PO-001/2026' })
      const c = await call('purchasing:createPurchaseOrder', {
        supplierId: SUP,
        currencyCode: 'IDR',
      })
      expect(c.purchaseOrder).toMatchObject({ documentNumber: 'PO-002/2027' })
      expect(await sequenceSetting(backend, 'purchase_order')).toEqual({
        pattern: 'PO-[0-999]/[YYYY]',
        nextNumber: 3,
        resetPolicy: 'yearly',
        lastResetKey: '2027',
      })
    })

    it('legacy header-only totals: tax = |total − subtotal|, no lines', async () => {
      const a = await call('purchasing:createPurchaseOrder', {
        supplierId: SUP,
        currencyCode: 'IDR',
        subtotal: '1000',
        total: '1110.5',
      })
      expect(a.purchaseOrder).toMatchObject({
        subtotal: '1000.0000',
        taxAmount: '110.5000',
        total: '1110.5000',
      })
      // TS quirk: a total below the subtotal stores a positive tax (abs).
      const b = await call('purchasing:createPurchaseOrder', {
        supplierId: SUP,
        currencyCode: 'IDR',
        subtotal: '1000',
        total: '900',
      })
      expect(b.purchaseOrder).toMatchObject({
        subtotal: '1000.0000',
        taxAmount: '100.0000',
        total: '900.0000',
      })
      // Only a subtotal: the total copies it. `lines: []` on create falls back to the header too.
      const c = await call('purchasing:createPurchaseOrder', {
        supplierId: SUP,
        currencyCode: 'IDR',
        subtotal: '250.12345',
        lines: [],
      })
      expect(c.purchaseOrder).toMatchObject({
        subtotal: '250.1235',
        taxAmount: '0.0000',
        total: '250.1235',
      })
      const d = await call('purchasing:createPurchaseOrder', {
        supplierId: SUP,
        currencyCode: 'IDR',
      })
      expect(d.purchaseOrder).toMatchObject({
        subtotal: '0.0000',
        taxAmount: '0.0000',
        total: '0.0000',
      })
      expect(await backend.sql('SELECT COUNT(*) AS n FROM purchase_order_lines')).toEqual([
        { n: 0 },
      ])
    })

    it('rounds half-up to 4 dp, PPN by rate group, foreign currency to 2 dp, large values exact', async () => {
      const a = await call('purchasing:createPurchaseOrder', {
        supplierId: SUP,
        currencyCode: 'IDR',
        lines: [
          { description: 'a', qty: '1', unitPrice: '2.00005', taxRate: '0' },
          { description: 'b', qty: '1000000', unitPrice: '123456789.1234', taxRate: '11' },
          { description: 'c', qty: '3', unitPrice: '0.3', taxRate: '12' },
        ],
      })
      expect(a.purchaseOrder).toMatchObject({
        subtotal: '123456789123402.9001',
        taxAmount: '13580246803574.0000',
        total: '137037035926976.9001',
      })
      const id = (a.purchaseOrder as { id: string }).id
      expect(
        (await poLines(id)).map((l) => [l.qty, l.unit_price, l.tax_rate, l.line_total])
      ).toEqual([
        ['1.0000', '2.0001', '0', '2.0001'],
        ['1000000.0000', '123456789.1234', '11', '137037035926974.0000'],
        ['3.0000', '0.3000', '12', '0.9000'],
      ])
      // USD: PPN half-up to 2 dp; the last line of a group takes the remainder.
      const b = await call('purchasing:createPurchaseOrder', {
        supplierId: SUP_B,
        currencyCode: 'USD',
        lines: [
          { description: 'x', qty: '1', unitPrice: '0.05', taxRate: '11' },
          { description: 'y', qty: '1', unitPrice: '0.05', taxRate: '11' },
        ],
      })
      expect(b.purchaseOrder).toMatchObject({
        currencyCode: 'USD',
        subtotal: '0.1000',
        taxAmount: '0.0100',
        total: '0.1100',
      })
      const bId = (b.purchaseOrder as { id: string }).id
      expect((await poLines(bId)).map((l) => l.line_total)).toEqual(['0.0600', '0.0500'])
    })

    it('refuses an unknown or deleted supplier and unusable items, writing nothing', async () => {
      await refused(
        'purchasing:createPurchaseOrder',
        { supplierId: 'ghost', currencyCode: 'IDR' },
        err('PURCHASING_NOT_FOUND', 'supplier_not_found: ghost')
      )
      await refused(
        'purchasing:createPurchaseOrder',
        { supplierId: SUP_GONE, currencyCode: 'IDR' },
        err('PURCHASING_NOT_FOUND', `supplier_not_found: ${SUP_GONE}`)
      )
      const line = { description: 'x', qty: '1', unitPrice: '1', taxRate: '0' }
      await refused(
        'purchasing:createPurchaseOrder',
        { supplierId: SUP, currencyCode: 'IDR', lines: [{ ...line, itemId: ITEM_OFF }] },
        err('PURCHASING_INVALID_INPUT', `item_inactive: ${ITEM_OFF}`)
      )
      await refused(
        'purchasing:createPurchaseOrder',
        { supplierId: SUP, currencyCode: 'IDR', lines: [{ ...line, itemId: ITEM_GONE }] },
        err('PURCHASING_NOT_FOUND', `item_not_found: ${ITEM_GONE}`)
      )
      await refused(
        'purchasing:createPurchaseOrder',
        { supplierId: SUP, currencyCode: 'IDR', lines: [{ ...line, itemId: 'nope' }] },
        err('PURCHASING_NOT_FOUND', 'item_not_found: nope')
      )
      // An unknown currency fails on the foreign key (the counter rolls back too).
      await refused(
        'purchasing:createPurchaseOrder',
        { supplierId: SUP, currencyCode: 'XYZ' },
        err('PURCHASING_INVALID_INPUT', 'FOREIGN KEY constraint failed')
      )
      expect(await sequenceSetting(backend, 'purchase_order')).toBe(null)
    })

    it('rejects a malformed request', async () => {
      const line = { description: 'x', qty: '1', unitPrice: '1', taxRate: '0' }
      const ok = { supplierId: SUP, currencyCode: 'IDR' }
      await expectInvalid(backend, 'purchasing:createPurchaseOrder', [
        null,
        'x',
        {},
        { currencyCode: 'IDR' },
        { supplierId: SUP },
        { ...ok, supplierId: '' },
        { ...ok, supplierId: 5 },
        { ...ok, currencyCode: '' },
        { ...ok, issuedAtUtc: -1 },
        { ...ok, issuedAtUtc: 1.5 },
        { ...ok, issuedAtUtc: '1' },
        { ...ok, fxRateLockedAt: -1 },
        { ...ok, subtotal: '-1' },
        { ...ok, subtotal: '1e5' },
        { ...ok, total: 'abc' },
        { ...ok, total: 10 },
        { ...ok, lines: 'x' },
        { ...ok, lines: [{ ...line, qty: '0' }] },
        { ...ok, lines: [{ ...line, qty: '-1' }] },
        { ...ok, lines: [{ ...line, qty: '1.12345678901' }] },
        { ...ok, lines: [{ ...line, qty: '1234567890123456' }] },
        { ...ok, lines: [{ ...line, unitPrice: '-0.01' }] },
        { ...ok, lines: [{ ...line, unitPrice: ' 1' }] },
        { ...ok, lines: [{ ...line, taxRate: '100.01' }] },
        { ...ok, lines: [{ ...line, taxRate: undefined }] },
        { ...ok, lines: [{ ...line, description: 'd'.repeat(501) }] },
        { ...ok, lines: [{ ...line, description: undefined }] },
        { ...ok, lines: [{ ...line, itemId: '' }] },
        { ...ok, lines: Array.from({ length: 501 }, () => line) },
      ])
    })
  })

  // ── getPurchaseOrder ───────────────────────────────────────────────────

  describe('purchasing:getPurchaseOrder', () => {
    it('returns the PO and its lines in line order', async () => {
      const id = await createPo(backend, {
        lines: [
          { description: 'b', qty: '2', unitPrice: '10', taxRate: '0' },
          { itemId: ITEM, description: 'a', qty: '1', unitPrice: '5', taxRate: '11' },
        ],
      })
      const ids = (await poLines(id)).map((l) => l.id)
      const res = await call('purchasing:getPurchaseOrder', { id }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        purchaseOrder: {
          id,
          documentNumber: 'PO-001/2027',
          supplierId: SUP,
          supplierName: 'PT Alpha Supplies',
          currencyCode: 'IDR',
          fxRateLockedAt: null,
          subtotal: '25.0000',
          taxAmount: '0.0000',
          total: '25.0000',
          status: 'draft',
          issuedAtUtc: T0,
          createdAt: T0,
          updatedAt: T0,
        },
        lines: [
          {
            id: ids[0],
            itemId: null,
            description: 'b',
            qty: '2.0000',
            unitPrice: '10.0000',
            taxRate: '0',
            lineTotal: '20.0000',
          },
          {
            id: ids[1],
            itemId: ITEM,
            description: 'a',
            qty: '1.0000',
            unitPrice: '5.0000',
            taxRate: '11',
            lineTotal: '5.0000',
          },
        ],
      })
      expect(Object.keys(res)).toEqual(['ok', 'purchaseOrder', 'lines'])
      expect(Object.keys((res.lines as object[])[0] as object)).toEqual([
        'id',
        'itemId',
        'description',
        'qty',
        'unitPrice',
        'taxRate',
        'lineTotal',
      ])
    })

    it('shows a deleted supplier name, and answers NOT_FOUND for unknown and deleted POs', async () => {
      const id = await createPo(backend)
      await backend.exec('UPDATE suppliers SET deleted_at = ? WHERE id = ?', [T0, SUP])
      expect((await call('purchasing:getPurchaseOrder', { id })).purchaseOrder).toMatchObject({
        supplierName: 'PT Alpha Supplies',
      })
      expect(await call('purchasing:getPurchaseOrder', { id: 'ghost' })).toEqual(
        err('PURCHASING_NOT_FOUND', 'purchase_order_not_found: ghost')
      )
      await backend.exec('UPDATE purchase_orders SET deleted_at = ? WHERE id = ?', [T0, id])
      expect(await call('purchasing:getPurchaseOrder', { id })).toEqual(
        err('PURCHASING_NOT_FOUND', `purchase_order_not_found: ${id}`)
      )
      await expectInvalid(backend, 'purchasing:getPurchaseOrder', [{}, { id: '' }, { id: 1 }, null])
    })
  })

  // ── listPurchaseOrders ─────────────────────────────────────────────────

  describe('purchasing:listPurchaseOrders', () => {
    async function three(): Promise<[string, string, string]> {
      const p1 = await createPo(backend, { issuedAtUtc: T0 - 5 * DAY })
      await backend.setNow(T0 + 10)
      const p2 = await createPo(backend, {
        supplierId: SUP_B,
        currencyCode: 'USD',
        issuedAtUtc: T0 - 3 * DAY,
      })
      await backend.setNow(T0 + 20)
      const p3 = await createPo(backend, { issuedAtUtc: T0 - DAY })
      await call('purchasing:updatePurchaseOrderStatus', { id: p3, status: 'sent' })
      return [p1, p2, p3]
    }

    async function ids(payload: unknown): Promise<string[]> {
      const res = await call('purchasing:listPurchaseOrders', payload)
      expect(res.ok).toBe(true)
      return (res.purchaseOrders as Array<{ id: string }>).map((p) => p.id)
    }

    it('lists newest first with lines, excluding deleted POs', async () => {
      const [p1, p2, p3] = await three()
      const res = await call('purchasing:listPurchaseOrders', {}, STAFF_WINDOW)
      const list = res.purchaseOrders as Array<Record<string, unknown>>
      expect(list.map((p) => p.id)).toEqual([p3, p2, p1])
      const lineId = ((await poLines(p1))[0] as { id: string }).id
      expect(list[2]).toEqual({
        id: p1,
        documentNumber: 'PO-001/2027',
        supplierId: SUP,
        supplierName: 'PT Alpha Supplies',
        currencyCode: 'IDR',
        fxRateLockedAt: null,
        subtotal: '150000.0000',
        taxAmount: '16500.0000',
        total: '166500.0000',
        status: 'draft',
        issuedAtUtc: T0 - 5 * DAY,
        createdAt: T0,
        updatedAt: T0,
        lines: [
          {
            id: lineId,
            itemId: ITEM,
            description: 'Kertas',
            qty: '10.0000',
            unitPrice: '15000.0000',
            taxRate: '11',
            lineTotal: '166500.0000',
          },
        ],
      })
      expect(Object.keys(list[2] as object)).toEqual([...PURCHASE_ORDER_KEYS, 'lines'])
      expect(list[0]).toMatchObject({ status: 'sent', issuedAtUtc: T0 + 20, updatedAt: T0 + 20 })
      await call('purchasing:deletePurchaseOrder', { id: p2 })
      expect(await ids({})).toEqual([p3, p1])
    })

    it('filters by status, supplier, date range and search; pages with limit / offset', async () => {
      const [p1, p2, p3] = await three()
      expect(await ids({ status: ['sent'] })).toEqual([p3])
      expect(await ids({ status: ['draft', 'sent'] })).toEqual([p3, p2, p1])
      expect(await ids({ status: [] })).toEqual([p3, p2, p1])
      expect(await ids({ supplierId: SUP_B })).toEqual([p2])
      // from / to on coalesce(issued_at_utc, created_at), inclusive. p3's date is now T0 + 20 (sent).
      expect(await ids({ from: T0 - 3 * DAY })).toEqual([p3, p2])
      expect(await ids({ to: T0 - 3 * DAY })).toEqual([p2, p1])
      expect(await ids({ from: T0 - 4 * DAY, to: T0 })).toEqual([p2])
      expect(await ids({ search: 'po-002' })).toEqual([p2])
      expect(await ids({ search: '  ALPHA ' })).toEqual([p3, p1])
      expect(await ids({ search: 'SUP-B' })).toEqual([p2])
      // `%` and `_` are literal: only "CV Beta 100% Jaya" contains a percent sign.
      expect(await ids({ search: '%' })).toEqual([p2])
      expect(await ids({ search: '_' })).toEqual([])
      expect(await ids({ search: '   ' })).toEqual([p3, p2, p1])
      expect(await ids({ search: 'zzz' })).toEqual([])
      // overdueOnly does not apply to purchase orders.
      expect(await ids({ overdueOnly: true })).toEqual([p3, p2, p1])
      expect(await ids({ limit: 1 })).toEqual([p3])
      expect(await ids({ limit: 2, offset: 1 })).toEqual([p2, p1])
      expect(await ids({ offset: 2 })).toEqual([p1])
      expect(await ids({ limit: 0 })).toEqual([])
      expect(await ids({ offset: 5 })).toEqual([])
      expect(await ids({ supplierId: SUP, status: ['draft'], search: 'alpha' })).toEqual([p1])
    })

    it('ties on created_at keep insertion order; an empty book lists nothing', async () => {
      expect(await call('purchasing:listPurchaseOrders', {})).toEqual({
        ok: true,
        purchaseOrders: [],
      })
      const a = await createPo(backend)
      const b = await createPo(backend)
      const c = await createPo(backend)
      expect(await ids({})).toEqual([a, b, c])
    })

    it('rejects a malformed request', async () => {
      await expectInvalid(backend, 'purchasing:listPurchaseOrders', [
        null,
        { limit: -1 },
        { limit: 1.5 },
        { offset: -1 },
        { offset: '1' },
        { supplierId: '' },
        { status: 'draft' },
        { status: [''] },
        { status: ['x'.repeat(21)] },
        { status: Array.from({ length: 11 }, () => 'draft') },
        { from: -1 },
        { to: 1.5 },
        { overdueOnly: 'yes' },
        { search: 's'.repeat(101) },
        { search: 5 },
      ])
    })
  })

  // ── updatePurchaseOrderStatus ──────────────────────────────────────────

  describe('purchasing:updatePurchaseOrderStatus', () => {
    it('moves draft → sent (re-dating the PO to now) → confirmed → cancelled, with audit rows', async () => {
      const id = await createPo(backend, { issuedAtUtc: T0 - 5 * DAY })
      await backend.setNow(T0 + 100)
      const sent = await call('purchasing:updatePurchaseOrderStatus', { id, status: 'sent' })
      // TS quirk: sending a PO overwrites its document date with the send time.
      expect(sent).toEqual({
        ok: true,
        purchaseOrder: {
          id,
          documentNumber: 'PO-001/2027',
          supplierId: SUP,
          supplierName: 'PT Alpha Supplies',
          currencyCode: 'IDR',
          fxRateLockedAt: null,
          subtotal: '150000.0000',
          taxAmount: '16500.0000',
          total: '166500.0000',
          status: 'sent',
          issuedAtUtc: T0 + 100,
          createdAt: T0,
          updatedAt: T0 + 100,
        },
      })
      expect(Object.keys(sent.purchaseOrder as object)).toEqual(PURCHASE_ORDER_KEYS)
      await backend.setNow(T0 + 200)
      const confirmed = await call(
        'purchasing:updatePurchaseOrderStatus',
        { id, status: 'confirmed' },
        STAFF_WINDOW
      )
      expect(confirmed.purchaseOrder).toMatchObject({
        status: 'confirmed',
        issuedAtUtc: T0 + 100,
        updatedAt: T0 + 200,
      })
      await backend.setNow(T0 + 300)
      expect(
        (await call('purchasing:updatePurchaseOrderStatus', { id, status: 'cancelled' }))
          .purchaseOrder
      ).toMatchObject({ status: 'cancelled', updatedAt: T0 + 300 })
      const audits = await auditRows(backend, 'purchase_order', id)
      expect(audits.map((a) => [a.action, a.actor, a.ts])).toEqual([
        ['create', rootId, T0],
        ['update', rootId, T0 + 100],
        ['update', staffId, T0 + 200],
        ['update', rootId, T0 + 300],
      ])
      expect(audits[1]).toMatchObject({
        before: { status: 'draft', issuedAtUtc: T0 - 5 * DAY, updatedAt: T0 },
        after: sent.purchaseOrder as object,
      })
      expect(Object.keys(audits[1]?.before as object)).toEqual(PURCHASE_ORDER_KEYS)
    })

    it('confirmed → billed by hand, and draft → cancelled', async () => {
      const a = await confirmedPo(backend)
      expect(
        (await call('purchasing:updatePurchaseOrderStatus', { id: a, status: 'billed' }))
          .purchaseOrder
      ).toMatchObject({ status: 'billed' })
      const b = await createPo(backend)
      expect(
        (await call('purchasing:updatePurchaseOrderStatus', { id: b, status: 'cancelled' }))
          .purchaseOrder
      ).toMatchObject({ status: 'cancelled' })
    })

    it('refuses an illegal transition and an unknown or deleted PO, writing nothing', async () => {
      const draft = await createPo(backend)
      const billed = await confirmedPo(backend)
      await call('purchasing:updatePurchaseOrderStatus', { id: billed, status: 'billed' })
      const cases: Array<[string, string, string]> = [
        [draft, 'confirmed', 'draft → confirmed'],
        [draft, 'billed', 'draft → billed'],
        [draft, 'draft', 'draft → draft'],
        [billed, 'cancelled', 'billed → cancelled'],
        [billed, 'confirmed', 'billed → confirmed'],
      ]
      for (const [id, status, text] of cases) {
        await refused(
          'purchasing:updatePurchaseOrderStatus',
          { id, status },
          err('PURCHASING_INVALID_STATUS_TRANSITION', `invalid_status_transition: ${text}`)
        )
      }
      await refused(
        'purchasing:updatePurchaseOrderStatus',
        { id: 'ghost', status: 'sent' },
        err('PURCHASING_NOT_FOUND', 'purchase_order_not_found: ghost')
      )
      await call('purchasing:deletePurchaseOrder', { id: draft })
      await refused(
        'purchasing:updatePurchaseOrderStatus',
        { id: draft, status: 'sent' },
        err('PURCHASING_NOT_FOUND', `purchase_order_not_found: ${draft}`)
      )
    })

    it('rejects a malformed request', async () => {
      await expectInvalid(backend, 'purchasing:updatePurchaseOrderStatus', [
        null,
        { id: 'x' },
        { status: 'sent' },
        { id: '', status: 'sent' },
        { id: 'x', status: 'paid' },
        { id: 'x', status: 'SENT' },
        { id: 1, status: 'sent' },
      ])
    })
  })

  // ── updatePurchaseOrder ────────────────────────────────────────────────

  describe('purchasing:updatePurchaseOrder', () => {
    it('replaces lines and recomputes totals, changes supplier / currency / date on a draft', async () => {
      const id = await createPo(backend, { issuedAtUtc: T0 - 5 * DAY })
      const beforeLines = await poLines(id)
      await backend.setNow(T0 + 50)
      const res = await call('purchasing:updatePurchaseOrder', {
        id,
        supplierId: SUP_B,
        currencyCode: 'USD',
        issuedAtUtc: T0 - 4 * DAY,
        lines: [
          { description: 'p', qty: '2', unitPrice: '10.125', taxRate: '11' },
          { itemId: ITEM_B, description: 'q', qty: '1', unitPrice: '1', taxRate: '0' },
        ],
      })
      // USD: PPN 20.25 × 11 % = 2.2275 → 2.23 (half-up, 2 dp).
      const shape = {
        id,
        documentNumber: 'PO-001/2027',
        supplierId: SUP_B,
        supplierName: 'CV Beta 100% Jaya',
        currencyCode: 'USD',
        fxRateLockedAt: null,
        subtotal: '21.2500',
        taxAmount: '2.2300',
        total: '23.4800',
        status: 'draft',
        issuedAtUtc: T0 - 4 * DAY,
        createdAt: T0,
        updatedAt: T0 + 50,
      }
      expect(res).toEqual({ ok: true, purchaseOrder: shape })
      expect(Object.keys(res.purchaseOrder as object)).toEqual(PURCHASE_ORDER_KEYS)
      const afterLines = await poLines(id)
      expect(afterLines.map((l) => [l.item_id, l.description, l.line_total, l.sort_order])).toEqual(
        [
          [null, 'p', '22.4800', 0],
          [ITEM_B, 'q', '1.0000', 1],
        ]
      )
      expect(afterLines.some((l) => l.id === beforeLines[0]?.id)).toBe(false)
      const toLine = (l: Record<string, unknown>) => ({
        id: l.id,
        itemId: l.item_id,
        description: l.description,
        qty: l.qty,
        unitPrice: l.unit_price,
        taxRate: l.tax_rate,
        lineTotal: l.line_total,
      })
      const audit = (await auditRows(backend, 'purchase_order', id))[1]
      expect(audit).toEqual({
        actor: rootId,
        entity: 'purchase_order',
        entityId: id,
        action: 'update',
        before: {
          ...shape,
          supplierId: SUP,
          supplierName: 'PT Alpha Supplies',
          currencyCode: 'IDR',
          subtotal: '150000.0000',
          taxAmount: '16500.0000',
          total: '166500.0000',
          issuedAtUtc: T0 - 5 * DAY,
          updatedAt: T0,
          lines: beforeLines.map(toLine),
        },
        after: { ...shape, lines: afterLines.map(toLine) },
        ts: T0 + 50,
      })
    })

    it('`lines: []` clears the lines and zeroes the totals; header totals keep the old lines', async () => {
      const id = await createPo(backend)
      const lines = await poLines(id)
      // TS quirk: header-only totals overwrite the totals but leave the stored lines.
      const legacy = await call('purchasing:updatePurchaseOrder', { id, subtotal: '100' })
      expect(legacy.purchaseOrder).toMatchObject({
        subtotal: '100.0000',
        taxAmount: '166400.0000',
        total: '166500.0000',
      })
      expect(await poLines(id)).toEqual(lines)
      const cleared = await call('purchasing:updatePurchaseOrder', { id, lines: [] })
      expect(cleared.purchaseOrder).toMatchObject({
        subtotal: '0.0000',
        taxAmount: '0.0000',
        total: '0.0000',
      })
      expect(await poLines(id)).toEqual([])
      // Only the id: nothing changes but updated_at, and an audit row is written.
      await backend.setNow(T0 + 9)
      const touch = await call('purchasing:updatePurchaseOrder', { id })
      expect(touch.purchaseOrder).toMatchObject({ total: '0.0000', updatedAt: T0 + 9 })
      expect((await auditRows(backend, 'purchase_order', id)).length).toBe(4)
    })

    it('a sent or confirmed PO may be edited but not re-dated; billed and cancelled are locked', async () => {
      const sent = await createPo(backend)
      await call('purchasing:updatePurchaseOrderStatus', { id: sent, status: 'sent' })
      expect(
        (await call('purchasing:updatePurchaseOrder', { id: sent, subtotal: '5', total: '5' }))
          .purchaseOrder
      ).toMatchObject({ status: 'sent', total: '5.0000' })
      await refused(
        'purchasing:updatePurchaseOrder',
        { id: sent, issuedAtUtc: T0 },
        err('PURCHASING_INVALID_INPUT', 'cannot_change_date_on_sent_po')
      )
      const confirmed = await confirmedPo(backend)
      await refused(
        'purchasing:updatePurchaseOrder',
        { id: confirmed, issuedAtUtc: T0 },
        err('PURCHASING_INVALID_INPUT', 'cannot_change_date_on_confirmed_po')
      )
      await call('purchasing:updatePurchaseOrderStatus', { id: confirmed, status: 'cancelled' })
      await refused(
        'purchasing:updatePurchaseOrder',
        { id: confirmed, subtotal: '1' },
        err('PURCHASING_INVALID_INPUT', 'cannot_edit_cancelled_po')
      )
      const billed = await confirmedPo(backend)
      await createBill(backend, { purchaseOrderId: billed })
      await refused(
        'purchasing:updatePurchaseOrder',
        { id: billed, subtotal: '1' },
        err('PURCHASING_INVALID_INPUT', 'cannot_edit_billed_po')
      )
    })

    it('refuses unknown POs, suppliers and items, writing nothing', async () => {
      const id = await createPo(backend)
      await refused(
        'purchasing:updatePurchaseOrder',
        { id: 'ghost' },
        err('PURCHASING_NOT_FOUND', 'purchase_order_not_found: ghost')
      )
      await refused(
        'purchasing:updatePurchaseOrder',
        { id, supplierId: SUP_GONE },
        err('PURCHASING_NOT_FOUND', `supplier_not_found: ${SUP_GONE}`)
      )
      await refused(
        'purchasing:updatePurchaseOrder',
        {
          id,
          lines: [{ itemId: ITEM_OFF, description: 'x', qty: '1', unitPrice: '1', taxRate: '0' }],
        },
        err('PURCHASING_INVALID_INPUT', `item_inactive: ${ITEM_OFF}`)
      )
      await call('purchasing:deletePurchaseOrder', { id })
      await refused(
        'purchasing:updatePurchaseOrder',
        { id, subtotal: '1' },
        err('PURCHASING_NOT_FOUND', `purchase_order_not_found: ${id}`)
      )
    })

    it('rejects a malformed request', async () => {
      const line = { description: 'x', qty: '1', unitPrice: '1', taxRate: '0' }
      await expectInvalid(backend, 'purchasing:updatePurchaseOrder', [
        null,
        {},
        { id: '' },
        { id: 'x', supplierId: '' },
        { id: 'x', currencyCode: '' },
        { id: 'x', issuedAtUtc: -5 },
        { id: 'x', subtotal: '-1' },
        { id: 'x', total: 'NaN' },
        { id: 'x', lines: [{ ...line, qty: '0' }] },
        { id: 'x', lines: [{ ...line, taxRate: '101' }] },
        { id: 'x', lines: Array.from({ length: 501 }, () => line) },
      ])
    })
  })

  // ── deletePurchaseOrder ────────────────────────────────────────────────

  describe('purchasing:deletePurchaseOrder', () => {
    it('soft-deletes the PO (lines kept) with an audit row holding the lines', async () => {
      const id = await createPo(backend)
      const lines = await poLines(id)
      await backend.setNow(T0 + 30)
      const res = await call('purchasing:deletePurchaseOrder', { id }, STAFF_WINDOW)
      expect(res).toEqual({ ok: true })
      expect(Object.keys(res)).toEqual(['ok'])
      expect(
        await backend.sql(
          'SELECT status, deleted_at, updated_at FROM purchase_orders WHERE id = ?',
          [id]
        )
      ).toEqual([{ status: 'draft', deleted_at: T0 + 30, updated_at: T0 + 30 }])
      expect((await poLines(id)).length).toBe(1)
      const audit = (await auditRows(backend, 'purchase_order', id))[1]
      expect(audit).toMatchObject({
        actor: staffId,
        action: 'delete',
        after: null,
        ts: T0 + 30,
        before: { id, status: 'draft', updatedAt: T0, lines: [{ id: lines[0]?.id }] },
      })
      expect(await call('purchasing:deletePurchaseOrder', { id })).toEqual(
        err('PURCHASING_NOT_FOUND', `purchase_order_not_found: ${id}`)
      )
    })

    it('refuses while any bill references the PO — even a void one; a deleted bill frees it', async () => {
      const po = await confirmedPo(backend)
      const billId = await createPostedBill(backend, { purchaseOrderId: po })
      await refused(
        'purchasing:deletePurchaseOrder',
        { id: po },
        err('PURCHASING_INVALID_INPUT', 'cannot_delete_po_with_bills')
      )
      // TS quirk: a void bill still blocks the delete (the check ignores status).
      expect((await call('purchasing:voidVendorBill', { billId })).ok).toBe(true)
      await refused(
        'purchasing:deletePurchaseOrder',
        { id: po },
        err('PURCHASING_INVALID_INPUT', 'cannot_delete_po_with_bills')
      )
      const po2 = await confirmedPo(backend)
      const draft = await createBill(backend, { purchaseOrderId: po2 })
      await call('purchasing:deleteVendorBill', { billId: draft })
      expect(await call('purchasing:deletePurchaseOrder', { id: po2 })).toEqual({ ok: true })
      await refused(
        'purchasing:deletePurchaseOrder',
        { id: 'ghost' },
        err('PURCHASING_NOT_FOUND', 'purchase_order_not_found: ghost')
      )
      await expectInvalid(backend, 'purchasing:deletePurchaseOrder', [null, {}, { id: '' }])
    })
  })

  // ── createVendorBill ───────────────────────────────────────────────────

  describe('purchasing:createVendorBill', () => {
    it('creates a draft IDR bill: PPN rounded down, due from the supplier terms, number, audit', async () => {
      const res = await call('purchasing:createVendorBill', {
        supplierId: SUP,
        currencyCode: 'IDR',
        issuedAtUtc: T0 - DAY,
        lines: STD_LINES,
      })
      const vb = res.vendorBill as Record<string, unknown>
      const id = vb.id as string
      expect(id).toMatch(NANOID)
      const shape = stdBill(id, { issuedAtUtc: T0 - DAY, dueAtUtc: T0 + 13 * DAY })
      expect(res).toEqual({ ok: true, vendorBill: shape })
      expect(Object.keys(res)).toEqual(['ok', 'vendorBill'])
      expect(Object.keys(vb)).toEqual(VENDOR_BILL_KEYS)
      expect(
        await backend.sql(
          `SELECT document_number, supplier_id, purchase_order_id, currency_code, fx_rate_locked_at, fx_rate_locked,
             subtotal, tax_amount, total, status, issued_at_utc, posted_at_utc, due_at_utc, voided_at_utc, deleted_at,
             goods_receipt_id, created_by_user_id, created_at, updated_at FROM vendor_bills`
        )
      ).toEqual([
        {
          document_number: 'BILL-001/2027',
          supplier_id: SUP,
          purchase_order_id: null,
          currency_code: 'IDR',
          fx_rate_locked_at: null,
          fx_rate_locked: '1',
          subtotal: '157501.5000',
          tax_amount: '17325.0000',
          total: '174826.5000',
          status: 'draft',
          issued_at_utc: T0 - DAY,
          posted_at_utc: null,
          due_at_utc: T0 + 13 * DAY,
          voided_at_utc: null,
          deleted_at: null,
          goods_receipt_id: null,
          created_by_user_id: rootId,
          created_at: T0,
          updated_at: T0,
        },
      ])
      const lineIds = await billLineIds(id)
      expect(lineIds.every((l) => NANOID.test(l))).toBe(true)
      const lines = stdLines(id, lineIds)
      expect(await sequenceSetting(backend, 'vendor_bill')).toEqual({
        pattern: 'BILL-[0-999]/[YYYY]',
        nextNumber: 2,
        resetPolicy: 'yearly',
        lastResetKey: '2027',
      })
      expect(await auditRows(backend, 'vendor_bill')).toEqual([
        {
          actor: rootId,
          entity: 'vendor_bill',
          entityId: id,
          action: 'create',
          before: null,
          after: { ...shape, lines },
          ts: T0,
        },
      ])
      // Nothing is booked or received while the bill is a draft.
      expect(await backend.sql('SELECT COUNT(*) AS n FROM journal_entries')).toEqual([{ n: 0 }])
      expect(await backend.sql('SELECT COUNT(*) AS n FROM stock_movements')).toEqual([{ n: 0 }])
    })

    it('numbers by the creation year, not the bill date; terms null → 30 days; explicit due date', async () => {
      // TS quirk: unlike a PO, a back-dated bill is numbered in the current year.
      const mid2026 = Date.UTC(2026, 5, 15, 12) / 1000
      const res = await call('purchasing:createVendorBill', {
        supplierId: SUP,
        currencyCode: 'IDR',
        issuedAtUtc: mid2026,
        lines: STD_LINES,
      })
      expect(res.vendorBill).toMatchObject({
        documentNumber: 'BILL-001/2027',
        issuedAtUtc: mid2026,
        dueAtUtc: mid2026 + 14 * DAY,
      })
      await insertSupplierRow(backend, {
        id: 'sup-c',
        code: 'SUP-C',
        name: 'PT Tanpa Termin',
        currency: 'IDR',
        terms: null,
      })
      const c = await call('purchasing:createVendorBill', {
        supplierId: 'sup-c',
        currencyCode: 'IDR',
        lines: STD_LINES,
      })
      expect(c.vendorBill).toMatchObject({
        documentNumber: 'BILL-002/2027',
        issuedAtUtc: T0,
        dueAtUtc: T0 + 30 * DAY,
      })
      const d = await call('purchasing:createVendorBill', {
        supplierId: SUP,
        currencyCode: 'IDR',
        dueAtUtc: 5,
        lines: STD_LINES,
      })
      expect(d.vendorBill).toMatchObject({ documentNumber: 'BILL-003/2027', dueAtUtc: 5 })
      // Supplier terms of 0 days: due on the bill date.
      await backend.exec('UPDATE suppliers SET payment_terms_days = 0 WHERE id = ?', [SUP])
      const e = await call('purchasing:createVendorBill', {
        supplierId: SUP,
        currencyCode: 'IDR',
        lines: STD_LINES,
      })
      expect(e.vendorBill).toMatchObject({ dueAtUtc: T0 })
    })

    it('locks the FX rate of a foreign bill: the newest rate at or before now, else the inverse', async () => {
      await insertRate(backend, {
        id: 'r1',
        base: 'USD',
        quote: 'IDR',
        rate: '15000',
        asOf: T0 - 9 * DAY,
      })
      await insertRate(backend, {
        id: 'r2',
        base: 'USD',
        quote: 'IDR',
        rate: '15750.50',
        asOf: T0 - DAY,
      })
      await insertRate(backend, {
        id: 'r3',
        base: 'USD',
        quote: 'IDR',
        rate: '99999',
        asOf: T0 + DAY,
      })
      const res = await call('purchasing:createVendorBill', {
        supplierId: SUP_B,
        currencyCode: 'USD',
        lines: [{ itemId: ITEM, qty: '2', unitCost: '10.125', taxRate: '11' }],
      })
      const id = (res.vendorBill as { id: string }).id
      // 20.25 USD + PPN 2.2275 → 2.23 = 22.48 USD; base = × 15750.5, half-up 4 dp.
      expect(res).toEqual({
        ok: true,
        vendorBill: {
          id,
          documentNumber: 'BILL-001/2027',
          supplierId: SUP_B,
          supplierName: 'CV Beta 100% Jaya',
          purchaseOrderId: null,
          currencyCode: 'USD',
          fxRateLockedAt: T0,
          fxRateLocked: '15750.5',
          subtotal: '20.2500',
          taxAmount: '2.2300',
          total: '22.4800',
          amountPaid: '0.0000',
          amountDebited: '0.0000',
          balanceDue: '22.4800',
          totalBase: '354071.2400',
          taxAmountBase: '35123.6150',
          balanceDueBase: '354071.2400',
          status: 'draft',
          issuedAtUtc: T0,
          postedAtUtc: null,
          dueAtUtc: T0 + 30 * DAY,
          voidedAtUtc: null,
          createdAt: T0,
          updatedAt: T0,
        },
      })
      expect(
        await backend.sql('SELECT currency_code, fx_rate_locked_at FROM vendor_bill_lines')
      ).toEqual([{ currency_code: 'USD', fx_rate_locked_at: T0 }])
      // Only an inverse (IDR → EUR) row: 1 / 0.00005 = 20000.
      await backend.exec("INSERT INTO currencies (code, name, symbol) VALUES ('EUR', 'Euro', 'E')")
      await insertRate(backend, {
        id: 'r4',
        base: 'IDR',
        quote: 'EUR',
        rate: '0.00005',
        asOf: T0 - DAY,
      })
      const eur = await call('purchasing:createVendorBill', {
        supplierId: SUP_B,
        currencyCode: 'EUR',
        fxRateLockedAt: 77,
        lines: [{ itemId: ITEM, qty: '1', unitCost: '0.00005' }],
      })
      // unit cost 0.00005 is stored half-up as 0.0001; the subtotal likewise.
      expect(eur.vendorBill).toMatchObject({
        fxRateLocked: '20000',
        fxRateLockedAt: 77,
        subtotal: '0.0001',
        taxAmount: '0.0000',
        total: '0.0001',
        totalBase: '2.0000',
      })
    })

    it('uses an explicit rate verbatim; refuses a missing rate and a base rate other than 1', async () => {
      const res = await call('purchasing:createVendorBill', {
        supplierId: SUP_B,
        currencyCode: 'USD',
        fxRateLocked: '16000.250',
        lines: [{ itemId: ITEM, qty: '1', unitCost: '1' }],
      })
      expect(res.vendorBill).toMatchObject({ fxRateLocked: '16000.25', totalBase: '16000.2500' })
      const one = await call('purchasing:createVendorBill', {
        supplierId: SUP,
        currencyCode: 'IDR',
        fxRateLocked: '1.000',
        lines: STD_LINES,
      })
      expect(one.vendorBill).toMatchObject({ fxRateLocked: '1', fxRateLockedAt: null })
      await refused(
        'purchasing:createVendorBill',
        { supplierId: SUP_B, currencyCode: 'JPY', lines: STD_LINES },
        err('PURCHASING_FX_RATE_MISSING', 'fx_rate_missing: no JPY->IDR rate; pass fxRateLocked')
      )
      await refused(
        'purchasing:createVendorBill',
        { supplierId: SUP_B, currencyCode: 'XYZ', fxRateLocked: '2', lines: STD_LINES },
        err('PURCHASING_INVALID_INPUT', 'FOREIGN KEY constraint failed')
      )
      await refused(
        'purchasing:createVendorBill',
        { supplierId: SUP, currencyCode: 'IDR', fxRateLocked: '2', lines: STD_LINES },
        err('PURCHASING_INVALID_INPUT', 'invalid_fx_rate: base-currency documents must use rate 1')
      )
    })

    it('bills a confirmed PO of the same supplier and currency, flipping it to billed', async () => {
      const po = await confirmedPo(backend)
      await backend.setNow(T0 + 40)
      const res = await call('purchasing:createVendorBill', {
        supplierId: SUP,
        currencyCode: 'IDR',
        purchaseOrderId: po,
        lines: STD_LINES,
      })
      expect(res.vendorBill).toMatchObject({ purchaseOrderId: po, createdAt: T0 + 40 })
      expect(await poStatus(po)).toEqual([{ status: 'billed', updated_at: T0 + 40 }])
      // The PO flip itself is not audited.
      expect((await auditRows(backend, 'purchase_order', po)).length).toBe(3)
    })

    it('refuses a PO that is not confirmed, of another supplier / currency, unknown, or with receipts', async () => {
      const draft = await createPo(backend)
      await refused(
        'purchasing:createVendorBill',
        { supplierId: SUP, currencyCode: 'IDR', purchaseOrderId: draft, lines: STD_LINES },
        err('PURCHASING_INVALID_STATUS_TRANSITION', 'invalid_status_transition: draft → billed')
      )
      const po = await confirmedPo(backend)
      await refused(
        'purchasing:createVendorBill',
        { supplierId: SUP_B, currencyCode: 'IDR', purchaseOrderId: po, lines: STD_LINES },
        err(
          'PURCHASING_INVALID_INPUT',
          'purchase_order_supplier_mismatch: bill supplier differs from the PO'
        )
      )
      await refused(
        'purchasing:createVendorBill',
        {
          supplierId: SUP,
          currencyCode: 'USD',
          fxRateLocked: '1',
          purchaseOrderId: po,
          lines: STD_LINES,
        },
        err(
          'PURCHASING_INVALID_INPUT',
          'purchase_order_currency_mismatch: bill currency differs from the PO'
        )
      )
      await refused(
        'purchasing:createVendorBill',
        { supplierId: SUP, currencyCode: 'IDR', purchaseOrderId: 'ghost', lines: STD_LINES },
        err('PURCHASING_NOT_FOUND', 'purchase_order_not_found: ghost')
      )
      await createBill(backend, { purchaseOrderId: po })
      await refused(
        'purchasing:createVendorBill',
        { supplierId: SUP, currencyCode: 'IDR', purchaseOrderId: po, lines: STD_LINES },
        err('PURCHASING_INVALID_STATUS_TRANSITION', 'invalid_status_transition: billed → billed')
      )
      const withReceipt = await confirmedPo(backend)
      await backend.exec(
        `INSERT INTO goods_receipts (id, supplier_id, purchase_order_id, warehouse_id, status, issued_at_utc, created_at, updated_at)
         VALUES ('gr-1', ?, ?, ?, 'received', ?, ?, ?)`,
        [SUP, withReceipt, WH, T0, T0, T0]
      )
      await refused(
        'purchasing:createVendorBill',
        { supplierId: SUP, currencyCode: 'IDR', purchaseOrderId: withReceipt, lines: STD_LINES },
        err(
          'PURCHASING_INVALID_INPUT',
          'purchase_order_has_receipts: bill the order through its goods receipts'
        )
      )
      // A draft (not yet received) receipt does not block.
      await backend.exec("UPDATE goods_receipts SET status = 'draft' WHERE id = 'gr-1'")
      expect(
        (
          await call('purchasing:createVendorBill', {
            supplierId: SUP,
            currencyCode: 'IDR',
            purchaseOrderId: withReceipt,
            lines: STD_LINES,
          })
        ).ok
      ).toBe(true)
    })

    it('refuses unknown / deleted suppliers and unusable items, writing nothing', async () => {
      for (const [supplierId, lines, expected] of [
        ['ghost', STD_LINES, err('PURCHASING_NOT_FOUND', 'supplier_not_found: ghost')],
        [SUP_GONE, STD_LINES, err('PURCHASING_NOT_FOUND', `supplier_not_found: ${SUP_GONE}`)],
        [
          SUP,
          [{ itemId: ITEM_OFF, qty: '1', unitCost: '1' }],
          err('PURCHASING_INVALID_INPUT', `item_inactive: ${ITEM_OFF}`),
        ],
        [
          SUP,
          [...STD_LINES, { itemId: ITEM_GONE, qty: '1', unitCost: '1' }],
          err('PURCHASING_NOT_FOUND', `item_not_found: ${ITEM_GONE}`),
        ],
      ] as const) {
        await refused(
          'purchasing:createVendorBill',
          { supplierId, currencyCode: 'IDR', lines },
          expected
        )
      }
      expect(await sequenceSetting(backend, 'vendor_bill')).toBe(null)
    })

    it('rejects a malformed request', async () => {
      const line = { itemId: ITEM, qty: '1', unitCost: '1' }
      const ok = { supplierId: SUP, currencyCode: 'IDR', lines: [line] }
      await expectInvalid(backend, 'purchasing:createVendorBill', [
        null,
        {},
        { ...ok, lines: undefined },
        { ...ok, lines: [] },
        { ...ok, lines: Array.from({ length: 501 }, () => line) },
        { ...ok, supplierId: '' },
        { ...ok, supplierId: undefined },
        { ...ok, currencyCode: '' },
        { ...ok, purchaseOrderId: '' },
        { ...ok, fxRateLocked: '0' },
        { ...ok, fxRateLocked: '-1' },
        { ...ok, fxRateLocked: 1 },
        { ...ok, fxRateLockedAt: -1 },
        { ...ok, issuedAtUtc: 1.5 },
        { ...ok, dueAtUtc: -1 },
        { ...ok, lines: [{ ...line, itemId: '' }] },
        { ...ok, lines: [{ ...line, itemId: undefined }] },
        { ...ok, lines: [{ ...line, qty: '0' }] },
        { ...ok, lines: [{ ...line, qty: '0.0' }] },
        { ...ok, lines: [{ ...line, qty: 1 }] },
        { ...ok, lines: [{ ...line, unitCost: '-1' }] },
        { ...ok, lines: [{ ...line, unitCost: 'Infinity' }] },
        { ...ok, lines: [{ ...line, unitCost: undefined }] },
        { ...ok, lines: [{ ...line, taxRate: '100.5' }] },
        { ...ok, lines: [{ ...line, taxRate: '-1' }] },
      ])
    })
  })

  // ── getVendorBill ──────────────────────────────────────────────────────

  describe('purchasing:getVendorBill', () => {
    it('returns the bill and its lines in insertion order', async () => {
      const id = await createBill(backend)
      const res = await call('purchasing:getVendorBill', { id }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        vendorBill: stdBill(id),
        lines: stdLines(id, await billLineIds(id)),
      })
      expect(Object.keys(res)).toEqual(['ok', 'vendorBill', 'lines'])
      expect(Object.keys((res.lines as object[])[0] as object)).toEqual([
        'id',
        'vendorBillId',
        'itemId',
        'qty',
        'unitCost',
        'lineTotal',
        'taxRate',
        'currencyCode',
        'fxRateLockedAt',
      ])
    })

    it('answers NOT_FOUND for an unknown or deleted bill and validates', async () => {
      const id = await createBill(backend)
      expect(await call('purchasing:getVendorBill', { id: 'ghost' })).toEqual(
        err('PURCHASING_NOT_FOUND', 'vendor_bill_not_found: ghost')
      )
      await call('purchasing:deleteVendorBill', { billId: id })
      expect(await call('purchasing:getVendorBill', { id })).toEqual(
        err('PURCHASING_NOT_FOUND', `vendor_bill_not_found: ${id}`)
      )
      await expectInvalid(backend, 'purchasing:getVendorBill', [
        null,
        {},
        { id: '' },
        { billId: id },
      ])
    })
  })

  // ── listVendorBills ────────────────────────────────────────────────────

  describe('purchasing:listVendorBills', () => {
    async function ids(payload: unknown): Promise<string[]> {
      const res = await call('purchasing:listVendorBills', payload)
      expect(res.ok).toBe(true)
      return (res.vendorBills as Array<{ id: string }>).map((b) => b.id)
    }

    it('lists newest first with settlement figures; filters, overdue, search, paging', async () => {
      expect(await call('purchasing:listVendorBills', {})).toEqual({ ok: true, vendorBills: [] })
      // b1: posted, due the day before (overdue). b2: posted, due later. b3: draft, overdue date.
      const b1 = await createPostedBill(backend, { issuedAtUtc: T0 - 20 * DAY, dueAtUtc: T0 - DAY })
      await backend.setNow(T0 + 10)
      const b2 = await createPostedBill(backend, { issuedAtUtc: T0 - 2 * DAY })
      await backend.setNow(T0 + 20)
      await insertRate(backend, { id: 'r', base: 'USD', quote: 'IDR', rate: '15000', asOf: 0 })
      const b3 = await createBill(backend, {
        supplierId: SUP_B,
        currencyCode: 'USD',
        issuedAtUtc: T0 - 10 * DAY,
        dueAtUtc: T0 - 5,
      })
      await pay(backend, b1, '100.25')
      const res = await call('purchasing:listVendorBills', {}, STAFF_WINDOW)
      const list = res.vendorBills as Array<Record<string, unknown>>
      expect(list.map((b) => b.id)).toEqual([b3, b2, b1])
      expect(list[2]).toEqual(
        stdBill(b1, {
          status: 'posted',
          issuedAtUtc: T0 - 20 * DAY,
          dueAtUtc: T0 - DAY,
          postedAtUtc: T0,
          amountPaid: '100.2500',
          balanceDue: '174726.2500',
          balanceDueBase: '174726.2500',
        })
      )
      expect(Object.keys(list[0] as object)).toEqual(VENDOR_BILL_KEYS)
      expect(await ids({ status: ['posted'] })).toEqual([b2, b1])
      expect(await ids({ status: ['draft', 'void'] })).toEqual([b3])
      expect(await ids({ supplierId: SUP_B })).toEqual([b3])
      expect(await ids({ overdueOnly: true })).toEqual([b1])
      expect(await ids({ overdueOnly: false })).toEqual([b3, b2, b1])
      // On the day it is due it is not late yet.
      await backend.setNow(T0 - DAY + 60)
      expect(await ids({ overdueOnly: true })).toEqual([])
      await backend.setNow(T0 + 20)
      expect(await ids({ from: T0 - 10 * DAY })).toEqual([b3, b2])
      expect(await ids({ to: T0 - 10 * DAY })).toEqual([b3, b1])
      expect(await ids({ search: 'bill-002' })).toEqual([b2])
      expect(await ids({ search: '100%' })).toEqual([b3])
      expect(await ids({ search: 'sup-a' })).toEqual([b2, b1])
      expect(await ids({ limit: 1, offset: 1 })).toEqual([b2])
      expect(await ids({ limit: 0 })).toEqual([])
      // An overdue bill stops being overdue once paid in full.
      await pay(backend, b1, '174726.25')
      expect(await ids({ overdueOnly: true })).toEqual([])
      await call('purchasing:deleteVendorBill', { billId: b3 })
      expect(await ids({})).toEqual([b2, b1])
    })

    it('rejects a malformed request', async () => {
      await expectInvalid(backend, 'purchasing:listVendorBills', [
        null,
        { limit: -1 },
        { offset: 0.5 },
        { supplierId: '' },
        { status: 'posted' },
        { status: Array.from({ length: 11 }, () => 'posted') },
        { from: '1' },
        { overdueOnly: 1 },
        { search: 'x'.repeat(101) },
      ])
    })
  })

  // ── updateVendorBill ───────────────────────────────────────────────────

  describe('purchasing:updateVendorBill', () => {
    it('replaces the lines (new ids), recomputes totals and audits before / after with lines', async () => {
      const id = await createBill(backend)
      const beforeIds = await billLineIds(id)
      await backend.setNow(T0 + 70)
      const res = await call('purchasing:updateVendorBill', {
        billId: id,
        lines: [{ itemId: ITEM_B, qty: '4', unitCost: '1000', taxRate: '12' }],
      })
      const shape = stdBill(id, {
        subtotal: '4000.0000',
        taxAmount: '480.0000',
        total: '4480.0000',
        balanceDue: '4480.0000',
        totalBase: '4480.0000',
        taxAmountBase: '480.0000',
        balanceDueBase: '4480.0000',
        updatedAt: T0 + 70,
      })
      expect(res).toEqual({ ok: true, vendorBill: shape })
      expect(Object.keys(res.vendorBill as object)).toEqual(VENDOR_BILL_KEYS)
      const afterIds = await billLineIds(id)
      expect(afterIds.length).toBe(1)
      expect(beforeIds).not.toContain(afterIds[0])
      const audit = (await auditRows(backend, 'vendor_bill', id))[1]
      expect(audit).toEqual({
        actor: rootId,
        entity: 'vendor_bill',
        entityId: id,
        action: 'update',
        before: { ...stdBill(id), lines: stdLines(id, beforeIds) },
        after: {
          ...shape,
          lines: [
            {
              id: afterIds[0],
              vendorBillId: id,
              itemId: ITEM_B,
              qty: '4.0000',
              unitCost: '1000.0000',
              lineTotal: '4480.0000',
              taxRate: '12',
              currencyCode: 'IDR',
              fxRateLockedAt: null,
            },
          ],
        },
        ts: T0 + 70,
      })
    })

    it('TS quirk: an update with only the bill id rewrites the lines with new ids', async () => {
      const id = await createBill(backend)
      const beforeIds = await billLineIds(id)
      const res = await call('purchasing:updateVendorBill', { billId: id })
      expect(res).toEqual({ ok: true, vendorBill: stdBill(id) })
      const afterIds = await billLineIds(id)
      expect(afterIds.length).toBe(2)
      expect(afterIds.some((l) => beforeIds.includes(l))).toBe(false)
    })

    it('re-derives the due date on a new supplier or bill date; an explicit due date wins', async () => {
      const id = await createBill(backend, { dueAtUtc: 9 })
      // Lines and currency unchanged: the due date stays.
      expect(
        (await call('purchasing:updateVendorBill', { billId: id, fxRateLocked: '1' })).vendorBill
      ).toMatchObject({ dueAtUtc: 9 })
      expect(
        (await call('purchasing:updateVendorBill', { billId: id, issuedAtUtc: T0 - 2 * DAY }))
          .vendorBill
      ).toMatchObject({ issuedAtUtc: T0 - 2 * DAY, dueAtUtc: T0 + 12 * DAY })
      expect(
        (
          await call('purchasing:updateVendorBill', {
            billId: id,
            supplierId: SUP_B,
            fxRateLocked: '1',
          })
        ).vendorBill
      ).toMatchObject({
        supplierId: SUP_B,
        supplierName: 'CV Beta 100% Jaya',
        dueAtUtc: T0 + 28 * DAY,
      })
      expect(
        (await call('purchasing:updateVendorBill', { billId: id, supplierId: SUP, dueAtUtc: 3 }))
          .vendorBill
      ).toMatchObject({ supplierId: SUP, dueAtUtc: 3 })
    })

    it('a currency change re-locks the rate (and the lines); back to IDR clears the lock time', async () => {
      await insertRate(backend, {
        id: 'r',
        base: 'USD',
        quote: 'IDR',
        rate: '15500',
        asOf: T0 - DAY,
      })
      const id = await createBill(backend)
      await backend.setNow(T0 + 5)
      const usd = await call('purchasing:updateVendorBill', {
        billId: id,
        currencyCode: 'USD',
        lines: [{ itemId: ITEM, qty: '1', unitCost: '3.333', taxRate: '11' }],
      })
      // PPN 0.36663 → 0.37 (2 dp half-up for a foreign document).
      expect(usd.vendorBill).toMatchObject({
        currencyCode: 'USD',
        fxRateLocked: '15500',
        fxRateLockedAt: T0 + 5,
        subtotal: '3.3330',
        taxAmount: '0.3700',
        total: '3.7030',
        totalBase: '57396.5000',
        taxAmountBase: '5735.0000',
      })
      expect(
        await backend.sql('SELECT currency_code, fx_rate_locked_at FROM vendor_bill_lines')
      ).toEqual([{ currency_code: 'USD', fx_rate_locked_at: T0 + 5 }])
      await backend.setNow(T0 + 6)
      const manual = await call('purchasing:updateVendorBill', {
        billId: id,
        fxRateLocked: '16000',
      })
      expect(manual.vendorBill).toMatchObject({ fxRateLocked: '16000', fxRateLockedAt: T0 + 6 })
      const back = await call('purchasing:updateVendorBill', { billId: id, currencyCode: 'IDR' })
      expect(back.vendorBill).toMatchObject({
        currencyCode: 'IDR',
        fxRateLocked: '1',
        fxRateLockedAt: null,
        taxAmount: '0.0000',
        total: '3.3330',
      })
      await refused(
        'purchasing:updateVendorBill',
        { billId: id, currencyCode: 'JPY' },
        err('PURCHASING_FX_RATE_MISSING', 'fx_rate_missing: no JPY->IDR rate; pass fxRateLocked')
      )
    })

    it('links, switches and unlinks the source PO (billed ↔ confirmed)', async () => {
      const id = await createBill(backend)
      const p1 = await confirmedPo(backend)
      const p2 = await confirmedPo(backend)
      await backend.setNow(T0 + 1)
      expect(
        (await call('purchasing:updateVendorBill', { billId: id, purchaseOrderId: p1 })).vendorBill
      ).toMatchObject({ purchaseOrderId: p1 })
      expect(await poStatus(p1)).toEqual([{ status: 'billed', updated_at: T0 + 1 }])
      await backend.setNow(T0 + 2)
      await call('purchasing:updateVendorBill', { billId: id, purchaseOrderId: p2 })
      expect(await poStatus(p1)).toEqual([{ status: 'confirmed', updated_at: T0 + 2 }])
      expect(await poStatus(p2)).toEqual([{ status: 'billed', updated_at: T0 + 2 }])
      // The linked PO's supplier / currency must keep matching.
      await refused(
        'purchasing:updateVendorBill',
        { billId: id, supplierId: SUP_B },
        err(
          'PURCHASING_INVALID_INPUT',
          'purchase_order_supplier_mismatch: bill supplier differs from the PO'
        )
      )
      await refused(
        'purchasing:updateVendorBill',
        { billId: id, currencyCode: 'USD', fxRateLocked: '2' },
        err(
          'PURCHASING_INVALID_INPUT',
          'purchase_order_currency_mismatch: bill currency differs from the PO'
        )
      )
      await backend.setNow(T0 + 3)
      expect(
        (await call('purchasing:updateVendorBill', { billId: id, purchaseOrderId: null }))
          .vendorBill
      ).toMatchObject({ purchaseOrderId: null })
      expect(await poStatus(p2)).toEqual([{ status: 'confirmed', updated_at: T0 + 3 }])
      // A PO still billed by another live bill is not released.
      const other = await createBill(backend, { purchaseOrderId: p2 })
      await call('purchasing:updateVendorBill', { billId: id, purchaseOrderId: p1 })
      await backend.exec('UPDATE vendor_bills SET purchase_order_id = ? WHERE id = ?', [p2, id])
      await call('purchasing:updateVendorBill', { billId: id, purchaseOrderId: null })
      expect(await poStatus(p2)).toEqual([{ status: 'billed', updated_at: T0 + 3 }])
      expect(other).toMatch(NANOID)
      await refused(
        'purchasing:updateVendorBill',
        { billId: id, purchaseOrderId: 'ghost' },
        err('PURCHASING_NOT_FOUND', 'purchase_order_not_found: ghost')
      )
    })

    it('refuses a bill that is not a draft, unknown or deleted bills, and bad references', async () => {
      const posted = await createPostedBill(backend)
      await refused(
        'purchasing:updateVendorBill',
        { billId: posted },
        err('PURCHASING_NOT_DRAFT', 'not_draft: vendor bill is posted')
      )
      await refused(
        'purchasing:updateVendorBill',
        { billId: 'ghost' },
        err('PURCHASING_NOT_FOUND', 'vendor_bill_not_found: ghost')
      )
      const draft = await createBill(backend)
      await refused(
        'purchasing:updateVendorBill',
        { billId: draft, supplierId: SUP_GONE },
        err('PURCHASING_NOT_FOUND', `supplier_not_found: ${SUP_GONE}`)
      )
      await refused(
        'purchasing:updateVendorBill',
        { billId: draft, lines: [{ itemId: ITEM_OFF, qty: '1', unitCost: '1' }] },
        err('PURCHASING_INVALID_INPUT', `item_inactive: ${ITEM_OFF}`)
      )
      await refused(
        'purchasing:updateVendorBill',
        { billId: draft, fxRateLocked: '3' },
        err('PURCHASING_INVALID_INPUT', 'invalid_fx_rate: base-currency documents must use rate 1')
      )
      await call('purchasing:deleteVendorBill', { billId: draft })
      await refused(
        'purchasing:updateVendorBill',
        { billId: draft },
        err('PURCHASING_NOT_FOUND', `vendor_bill_not_found: ${draft}`)
      )
    })

    it('rejects a malformed request', async () => {
      const line = { itemId: ITEM, qty: '1', unitCost: '1' }
      await expectInvalid(backend, 'purchasing:updateVendorBill', [
        null,
        {},
        { billId: '' },
        { billId: 'x', supplierId: '' },
        { billId: 'x', currencyCode: '' },
        { billId: 'x', purchaseOrderId: '' },
        { billId: 'x', fxRateLocked: '0' },
        { billId: 'x', lines: [] },
        { billId: 'x', lines: [{ ...line, qty: '-2' }] },
        { billId: 'x', lines: [{ ...line, taxRate: '101' }] },
        { billId: 'x', lines: Array.from({ length: 501 }, () => line) },
        { billId: 'x', issuedAtUtc: -1 },
        { billId: 'x', dueAtUtc: 'soon' },
      ])
    })
  })

  // ── deleteVendorBill ───────────────────────────────────────────────────

  describe('purchasing:deleteVendorBill', () => {
    it('soft-deletes a draft, unlinks and releases its PO and goods receipt, audits', async () => {
      const po = await confirmedPo(backend)
      const id = await createBill(backend, { purchaseOrderId: po })
      await backend.exec(
        `INSERT INTO goods_receipts (id, supplier_id, purchase_order_id, warehouse_id, status, issued_at_utc, bill_id, created_at, updated_at)
         VALUES ('gr-1', ?, ?, ?, 'billed', ?, ?, ?, ?)`,
        [SUP, po, WH, T0, id, T0, T0]
      )
      await backend.exec("UPDATE vendor_bills SET goods_receipt_id = 'gr-1' WHERE id = ?", [id])
      const lines = stdLines(id, await billLineIds(id))
      await backend.setNow(T0 + 80)
      const res = await call('purchasing:deleteVendorBill', { billId: id }, STAFF_WINDOW)
      expect(res).toEqual({ ok: true })
      expect(Object.keys(res)).toEqual(['ok'])
      expect(
        await backend.sql(
          'SELECT status, deleted_at, purchase_order_id, goods_receipt_id, updated_at FROM vendor_bills WHERE id = ?',
          [id]
        )
      ).toEqual([
        {
          status: 'draft',
          deleted_at: T0 + 80,
          purchase_order_id: null,
          goods_receipt_id: null,
          updated_at: T0 + 80,
        },
      ])
      expect(await poStatus(po)).toEqual([{ status: 'confirmed', updated_at: T0 + 80 }])
      expect(
        await backend.sql(
          "SELECT status, bill_id, updated_at FROM goods_receipts WHERE id = 'gr-1'"
        )
      ).toEqual([{ status: 'received', bill_id: null, updated_at: T0 + 80 }])
      expect((await billLineIds(id)).length).toBe(2)
      expect((await auditRows(backend, 'vendor_bill', id))[1]).toEqual({
        actor: staffId,
        entity: 'vendor_bill',
        entityId: id,
        action: 'delete',
        before: { ...stdBill(id, { purchaseOrderId: po }), goodsReceiptId: 'gr-1', lines },
        after: null,
        ts: T0 + 80,
      })
    })

    it('refuses a posted, unknown or already deleted bill', async () => {
      const posted = await createPostedBill(backend)
      await refused(
        'purchasing:deleteVendorBill',
        { billId: posted },
        err('PURCHASING_NOT_DRAFT', 'not_draft: vendor bill is posted')
      )
      await refused(
        'purchasing:deleteVendorBill',
        { billId: 'ghost' },
        err('PURCHASING_NOT_FOUND', 'vendor_bill_not_found: ghost')
      )
      const draft = await createBill(backend)
      expect(await call('purchasing:deleteVendorBill', { billId: draft })).toEqual({ ok: true })
      await refused(
        'purchasing:deleteVendorBill',
        { billId: draft },
        err('PURCHASING_NOT_FOUND', `vendor_bill_not_found: ${draft}`)
      )
      await expectInvalid(backend, 'purchasing:deleteVendorBill', [
        null,
        {},
        { billId: '' },
        { id: 'x' },
      ])
    })
  })

  // ── postVendorBill ─────────────────────────────────────────────────────

  describe('purchasing:postVendorBill', () => {
    it('receives stock at cost, books Dr Persediaan + PPN Masukan / Cr Hutang on the bill date', async () => {
      const id = await createBill(backend, { issuedAtUtc: T0 - DAY })
      await backend.setNow(T0 + 60)
      const res = await call('purchasing:postVendorBill', { billId: id }, STAFF_WINDOW)
      const shape = stdBill(id, {
        status: 'posted',
        issuedAtUtc: T0 - DAY,
        dueAtUtc: T0 + 13 * DAY,
        postedAtUtc: T0 + 60,
        updatedAt: T0 + 60,
      })
      expect(res).toEqual({ ok: true, vendorBill: shape })
      expect(Object.keys(res.vendorBill as object)).toEqual(VENDOR_BILL_KEYS)
      expect(await movements(backend, id)).toEqual([
        {
          ts_utc: T0 - DAY,
          item_id: ITEM,
          warehouse_id: WH,
          qty_in: '10.0000',
          qty_out: '0.0000',
          unit_cost: '15000.0000',
          ref_type: 'vendor_bill',
          ref_id: id,
          created_by_user_id: staffId,
        },
        {
          ts_utc: T0 - DAY,
          item_id: ITEM_B,
          warehouse_id: WH,
          qty_in: '3.0000',
          qty_out: '0.0000',
          unit_cost: '2500.5000',
          ref_type: 'vendor_bill',
          ref_id: id,
          created_by_user_id: staffId,
        },
      ])
      expect(await stockLevels(backend)).toEqual([
        { item_id: ITEM, warehouse_id: WH, qty: '10.0000', avg_cost: '15000.0000' },
        { item_id: ITEM_B, warehouse_id: WH, qty: '3.0000', avg_cost: '2500.5000' },
      ])
      expect(await ledger(backend, id, ['vendor_bill', 'vendor_bill_void'])).toEqual([
        {
          ts: T0 - DAY,
          memo: 'Vendor bill BILL-001/2027',
          refType: 'vendor_bill',
          refId: id,
          postedBy: staffId,
          lines: [
            idr('1300', '157501.5000', '0.0000'),
            idr('1400', '17325.0000', '0.0000'),
            idr('2100', '0.0000', '174826.5000'),
          ],
        },
      ])
      expect(await auditRows(backend, 'vendor_bill', id)).toEqual([
        expect.objectContaining({ action: 'create' }),
        {
          actor: staffId,
          entity: 'vendor_bill',
          entityId: id,
          action: 'update',
          before: stdBill(id, { issuedAtUtc: T0 - DAY, dueAtUtc: T0 + 13 * DAY }),
          after: shape,
          ts: T0 + 60,
        },
      ])
      const moveIds = await backend.sql<{ id: string }>(
        'SELECT id FROM stock_movements ORDER BY rowid'
      )
      expect(
        (await auditRows(backend, 'stock_movement')).map((a) => [a.actor, a.entityId, a.after])
      ).toEqual([
        [
          staffId,
          moveIds[0]?.id,
          {
            id: moveIds[0]?.id,
            itemId: ITEM,
            warehouseId: WH,
            qtyIn: '10.0000',
            qtyOut: '0.0000',
            unitCost: '15000.0000',
          },
        ],
        [
          staffId,
          moveIds[1]?.id,
          {
            id: moveIds[1]?.id,
            itemId: ITEM_B,
            warehouseId: WH,
            qtyIn: '3.0000',
            qtyOut: '0.0000',
            unitCost: '2500.5000',
          },
        ],
      ])
      const entry = await backend.sql<{ id: string }>('SELECT id FROM journal_entries')
      expect((await auditRows(backend, 'journal_entry')).map((a) => [a.actor, a.entityId])).toEqual(
        [[staffId, entry[0]?.id]]
      )
    })

    it('re-averages existing stock; a USD bill receives at the base unit cost', async () => {
      await insertStockLevel(backend, ITEM, WH, '5')
      await insertRate(backend, {
        id: 'r',
        base: 'USD',
        quote: 'IDR',
        rate: '15750.5',
        asOf: T0 - DAY,
      })
      const id = await createBill(backend, {
        supplierId: SUP_B,
        currencyCode: 'USD',
        lines: [{ itemId: ITEM, qty: '2', unitCost: '10.125', taxRate: '11' }],
      })
      const res = await call('purchasing:postVendorBill', { billId: id })
      expect(res.vendorBill).toMatchObject({
        status: 'posted',
        totalBase: '354071.2400',
        balanceDueBase: '354071.2400',
      })
      // 10.125 × 15750.5 = 159473.8125 per unit; (5 × 1000 + 2 × 159473.8125) / 7.
      expect(await movements(backend, id)).toEqual([
        expect.objectContaining({ qty_in: '2.0000', unit_cost: '159473.8125' }),
      ])
      expect(await stockLevels(backend)).toEqual([
        { item_id: ITEM, warehouse_id: WH, qty: '7.0000', avg_cost: '46278.2321' },
      ])
      expect((await ledger(backend, id, ['vendor_bill']))[0]?.lines).toEqual([
        fx('1300', '318947.6250', '0.0000', '15750.5', 'USD', '20.2500'),
        fx('1400', '35123.6150', '0.0000', '15750.5', 'USD', '2.2300'),
        fx('2100', '0.0000', '354071.2400', '15750.5', 'USD', '22.4800'),
      ])
    })

    it('books service lines to their expense account and skips a zero tax line', async () => {
      await backend.exec('UPDATE items SET expense_account_id = ? WHERE id = ?', [
        ACC['5300'],
        ITEM_B,
      ])
      await backend.exec("UPDATE items SET item_type = 'service' WHERE id = ?", [ITEM_B])
      const id = await createBill(backend, {
        lines: [
          { itemId: SERVICE, qty: '1', unitCost: '500000' },
          { itemId: ITEM_B, qty: '2', unitCost: '1250.25' },
          { itemId: SERVICE, qty: '2', unitCost: '0.5' },
          { itemId: ITEM, qty: '1', unitCost: '100' },
        ],
      })
      await postBill(backend, id)
      expect(await movements(backend, id)).toEqual([
        expect.objectContaining({ item_id: ITEM, qty_in: '1.0000', unit_cost: '100.0000' }),
      ])
      expect((await ledger(backend, id, ['vendor_bill']))[0]?.lines).toEqual([
        idr('1300', '100.0000', '0.0000'),
        idr('5900', '500001.0000', '0.0000'),
        idr('5300', '2500.5000', '0.0000'),
        idr('2100', '0.0000', '502601.5000'),
      ])
    })

    it('a goods receipt bill clears 2150 at the received cost and books the price difference to 5300', async () => {
      const po = await confirmedPo(backend)
      await backend.exec(
        `INSERT INTO goods_receipts (id, supplier_id, purchase_order_id, warehouse_id, status, issued_at_utc, created_at, updated_at)
         VALUES ('gr-1', ?, ?, ?, 'billed', ?, ?, ?)`,
        [SUP, po, WH, T0, T0, T0]
      )
      await backend.exec(
        "INSERT INTO goods_receipt_lines (id, goods_receipt_id, item_id, qty, unit_cost) VALUES ('grl-1', 'gr-1', ?, '10', '14000')",
        [ITEM]
      )
      const id = await createBill(backend, {
        lines: [
          { itemId: ITEM, qty: '6', unitCost: '15000', taxRate: '11' },
          { itemId: ITEM, qty: '4', unitCost: '15000', taxRate: '11' },
          { itemId: SERVICE, qty: '1', unitCost: '1000' },
        ],
      })
      await backend.exec("UPDATE vendor_bills SET goods_receipt_id = 'gr-1' WHERE id = ?", [id])
      const res = await call('purchasing:postVendorBill', { billId: id })
      expect(res.vendorBill).toMatchObject({ status: 'posted', total: '167500.0000' })
      // The goods arrived with the receipt: the bill moves no stock of its own.
      expect(await movements(backend, id)).toEqual([])
      expect((await ledger(backend, id, ['vendor_bill']))[0]?.lines).toEqual([
        idr('2150', '140000.0000', '0.0000'),
        idr('5300', '10000.0000', '0.0000'),
        idr('5900', '1000.0000', '0.0000'),
        idr('1400', '16500.0000', '0.0000'),
        idr('2100', '0.0000', '167500.0000'),
      ])
      // Quantities that differ from the receipt are refused.
      const other = await createBill(backend, {
        lines: [{ itemId: ITEM, qty: '9', unitCost: '15000' }],
      })
      await backend.exec("UPDATE vendor_bills SET goods_receipt_id = 'gr-1' WHERE id = ?", [other])
      await refused(
        'purchasing:postVendorBill',
        { billId: other },
        err(
          'PURCHASING_INVALID_INPUT',
          'bill_lines_differ_from_receipt: items and quantities must match the goods receipt'
        )
      )
    })

    it('TS quirk: the GL books the stored 4-dp line costs, so AP can differ from the bill total', async () => {
      // 3 × 0.33335 = 1.00005 → total 1.0001; the line cost is stored as 0.3334 → stock 1.0002.
      const id = await createBill(backend, {
        lines: [{ itemId: ITEM, qty: '3', unitCost: '0.33335' }],
      })
      const res = await call('purchasing:postVendorBill', { billId: id })
      expect(res.vendorBill).toMatchObject({
        total: '1.0001',
        totalBase: '1.0001',
        balanceDue: '1.0001',
        balanceDueBase: '1.0002',
      })
      expect((await ledger(backend, id, ['vendor_bill']))[0]?.lines).toEqual([
        idr('1300', '1.0002', '0.0000'),
        idr('2100', '0.0000', '1.0002'),
      ])
    })

    it('posts a large bill exactly', async () => {
      const id = await createBill(backend, {
        lines: [{ itemId: ITEM, qty: '1000000', unitCost: '123456789.1234', taxRate: '11' }],
      })
      const res = await call('purchasing:postVendorBill', { billId: id })
      expect(res.vendorBill).toMatchObject({
        subtotal: '123456789123400.0000',
        taxAmount: '13580246803574.0000',
        total: '137037035926974.0000',
        balanceDueBase: '137037035926974.0000',
      })
      expect((await ledger(backend, id, ['vendor_bill']))[0]?.lines).toEqual([
        idr('1300', '123456789123400.0000', '0.0000'),
        idr('1400', '13580246803574.0000', '0.0000'),
        idr('2100', '0.0000', '137037035926974.0000'),
      ])
      expect(await stockLevels(backend)).toEqual([
        { item_id: ITEM, warehouse_id: WH, qty: '1000000.0000', avg_cost: '123456789.1234' },
      ])
    })

    it('refuses a posted, unknown, deleted, closed-period or zero-value bill, writing nothing', async () => {
      const posted = await createPostedBill(backend)
      await refused(
        'purchasing:postVendorBill',
        { billId: posted },
        err('PURCHASING_INVALID_STATUS_TRANSITION', 'invalid_status_transition: posted → posted')
      )
      await refused(
        'purchasing:postVendorBill',
        { billId: 'ghost' },
        err('PURCHASING_NOT_FOUND', 'vendor_bill_not_found: ghost')
      )
      const deleted = await createBill(backend)
      await call('purchasing:deleteVendorBill', { billId: deleted })
      await refused(
        'purchasing:postVendorBill',
        { billId: deleted },
        err('PURCHASING_NOT_FOUND', `vendor_bill_not_found: ${deleted}`)
      )
      const old = await createBill(backend, { issuedAtUtc: OLD })
      await closePeriod(backend, '2027-01-05')
      await refused('purchasing:postVendorBill', { billId: old }, periodClosed(OLD, '2027-01-05'))
      await closePeriod(backend, null)
      // TS quirk: a bill worth nothing cannot be posted — the empty journal is refused.
      const zero = await createBill(backend, { lines: [{ itemId: ITEM, qty: '1', unitCost: '0' }] })
      await refused(
        'purchasing:postVendorBill',
        { billId: zero },
        err(
          'PURCHASING_INVALID_INPUT',
          'line_must_be_single_sided: line 0 has both/neither debit+credit > 0'
        )
      )
      const empty = await createBill(backend)
      await backend.exec('DELETE FROM vendor_bill_lines WHERE vendor_bill_id = ?', [empty])
      await refused(
        'purchasing:postVendorBill',
        { billId: empty },
        err('PURCHASING_NOT_FOUND', 'vendor_bill_has_no_lines')
      )
      // A deactivated system account blocks the post.
      const live = await createBill(backend)
      await backend.exec('UPDATE chart_of_accounts SET is_active = 0 WHERE id = ?', [ACC['1400']])
      await refused(
        'purchasing:postVendorBill',
        { billId: live },
        err('PURCHASING_INVALID_INPUT', `account_inactive: ${ACC['1400']}`)
      )
      await expectInvalid(backend, 'purchasing:postVendorBill', [
        null,
        {},
        { billId: '' },
        { billId: 3 },
      ])
    })
  })

  // ── generateBillPdf ────────────────────────────────────────────────────

  describe('purchasing:generateBillPdf', () => {
    it('writes an HTML print-out with every value escaped into <app data>/exports', async () => {
      await insertSupplierRow(backend, {
        id: 'sup-x',
        code: `S&"<'>`,
        name: `PT <Kilat> & "Co" 's`,
        currency: 'IDR',
        terms: 10,
      })
      const id = await createBill(backend, {
        supplierId: 'sup-x',
        issuedAtUtc: T0 - DAY,
        lines: [{ itemId: ITEM, qty: '2', unitCost: '1.5', taxRate: '11' }],
      })
      const res = await call('purchasing:generateBillPdf', { billId: id }, STAFF_WINDOW)
      const path = join(dataDir, 'exports', `vendor-bill-${id}.html`)
      expect(res).toEqual({ ok: true, path })
      expect(Object.keys(res)).toEqual(['ok', 'path'])
      const rows = `<tr>
        <td>${ITEM}</td>
        <td>2.0000</td>
        <td>1.5000</td>
        <td>11</td>
        <td style="text-align:right">3.0000</td>
      </tr>`
      expect(readFileSync(path, 'utf8')).toBe(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Vendor Bill BILL-001/2027</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 720px; margin: 2rem auto; color: #111; }
  h1 { font-size: 1.4rem; margin-bottom: 0.25rem; }
  .muted { color: #666; }
  table { width: 100%; border-collapse: collapse; margin-top: 1rem; }
  th, td { border: 1px solid #ccc; padding: 0.4rem 0.6rem; text-align: left; }
  th { background: #f5f5f5; }
  .totals { margin-top: 1rem; text-align: right; }
  .totals div { padding: 0.15rem 0; }
</style>
</head>
<body>
<h1>Vendor Bill</h1>
<div class="muted">BILL-001/2027</div>
<div>Supplier: PT &lt;Kilat&gt; &amp; &quot;Co&quot; &#39;s (S&amp;&quot;&lt;&#39;&gt;)</div>
<div>Currency: IDR · FX locked: 1 @ -</div>
<div>Status: draft · Due: ${T0 + 9 * DAY}</div>
<table>
<thead><tr><th>Item</th><th>Qty</th><th>Unit</th><th>Tax %</th><th style="text-align:right">Total</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
<div class="totals">
  <div>Subtotal: 3.0000</div>
  <div>Tax: 0.0000</div>
  <div><strong>Total: 3.0000</strong></div>
</div>
</body>
</html>`)
      // Nothing is written to the database (no audit, no state change).
      const before = await snapshot(backend)
      expect(await call('purchasing:generateBillPdf', { billId: id })).toEqual({ ok: true, path })
      expect(await snapshot(backend)).toEqual(before)
    })

    it('answers ok:false with a reason for an unknown or deleted bill; validates', async () => {
      expect(await call('purchasing:generateBillPdf', { billId: 'ghost' })).toEqual({
        ok: false,
        reason: 'vendor_bill_not_found: ghost',
      })
      const id = await createBill(backend)
      await call('purchasing:deleteVendorBill', { billId: id })
      expect(await call('purchasing:generateBillPdf', { billId: id })).toEqual({
        ok: false,
        reason: `vendor_bill_not_found: ${id}`,
      })
      await expectInvalid(backend, 'purchasing:generateBillPdf', [null, {}, { billId: '' }])
    })
  })

  // ── access ─────────────────────────────────────────────────────────────

  describe('access', () => {
    it('lists every purchasing channel of the manifest', async () => {
      expect(Object.keys(PAYLOADS).sort()).toHaveLength(27)
    })

    it('every channel needs a signed-in window, and nothing is written', async () => {
      const before = await snapshot(backend)
      for (const [channel, payload] of Object.entries(PAYLOADS)) {
        expect(guard(await call(channel, payload, GUEST_WINDOW)), channel).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
        })
      }
      expect(await snapshot(backend)).toEqual(before)
    })

    it('no channel is admin-only: a staff user creates, posts and pays a bill', async () => {
      const res = await call(
        'purchasing:createVendorBill',
        PAYLOADS['purchasing:createVendorBill'],
        STAFF_WINDOW
      )
      const id = (res.vendorBill as { id: string }).id
      expect((await call('purchasing:postVendorBill', { billId: id }, STAFF_WINDOW)).ok).toBe(true)
      expect(
        (
          await call(
            'purchasing:recordPaymentMade',
            { supplierId: SUP, billId: id, amount: '1', currencyCode: 'IDR' },
            STAFF_WINDOW
          )
        ).vendorBill
      ).toMatchObject({ status: 'paid' })
      // Records are not owned: staff may act on a bill the administrator created.
      const rootBill = await createBill(backend)
      expect(await call('purchasing:deleteVendorBill', { billId: rootBill }, STAFF_WINDOW)).toEqual(
        { ok: true }
      )
      expect((await call('purchasing:getAPAgings', { asOf: T0 }, STAFF_WINDOW)).ok).toBe(true)
    })

    it('staff read the AP aging; the document channels answer', async () => {
      const id = await createBill(backend)
      expect((await call('purchasing:getAPAgings', { asOf: T0 }, STAFF_WINDOW)).ok).toBe(true)
      expect((await call('purchasing:postVendorBill', { billId: id })).vendorBill).toMatchObject({
        status: 'posted',
      })
      expect((await call('purchasing:listVendorBills', {}, STAFF_WINDOW)).ok).toBe(true)
      expect(
        (await call('purchasing:createPurchaseOrder', PAYLOADS['purchasing:createPurchaseOrder']))
          .ok
      ).toBe(true)
    })

    it('the guard runs before validation: a malformed payload without a session is UNAUTHENTICATED', async () => {
      expect(guard(await call('purchasing:createVendorBill', { lines: [] }, GUEST_WINDOW))).toEqual(
        {
          ok: false,
          code: 'UNAUTHENTICATED',
        }
      )
      expect(staffId).toMatch(NANOID)
    })
  })
})
