/**
 * Parity — landed costs (plan stock-tracking).
 *
 * The world: a goods receipt of 10 × Kertas @ 1000 and 30 × Tinta @ 2000
 * into MAIN, and a posted freight bill (service item Ongkir, 80 000,
 * expensed to 5900).
 *
 * Covered, on both backends:
 *   - landedCosts:create / get / list: draft with charges and an allocation
 *     preview by quantity, value or weight (each line but the last gets its
 *     share rounded half-up to 4 dp, the last gets the remainder);
 *   - landedCosts:post: average cost raised, the share of units already gone
 *     expensed to 5100, journal Dr 1300 / Dr 5100 / Cr each charge account;
 *     a manual charge with its own account; a direct vendor bill as target;
 *   - landedCosts:void: average restored, journal reversed; refused once the
 *     stock moved;
 *   - landedCosts:update / delete; every refusal, each writing nothing;
 *     payload validation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { insertAccount, signInBoth } from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import { closePeriod } from './purchasing-kit'
import {
  avgCost,
  call,
  err,
  expectInvalid,
  expectRefused,
  guard,
  lineIds,
  netByCode,
  ok,
  P2,
  PLAIN,
  receive,
  SUP,
  SUP_B,
  SVC,
  seedStock,
  state,
  track,
  WH,
} from './stock-kit'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const NANOID = expect.stringMatching(/^[A-Za-z0-9_-]{21}$/)

describe.each(BACKENDS)('landed costs ($name backend)', (backend) => {
  let rootId: string
  let receiptId: string
  let receiptNumber: string | null
  let freightLine: string

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    ;({ rootId } = await signInBoth(backend))
    await seedStock(backend)
    await insertAccount(backend, {
      id: 'acc-2190',
      code: '2190',
      name: 'Utang bea',
      type: 'liability',
    })

    const po = await ok(backend, 'purchasing:createPurchaseOrder', {
      supplierId: SUP,
      currencyCode: 'IDR',
      lines: [
        { itemId: PLAIN, description: 'Kertas', qty: '10', unitPrice: '1000', taxRate: '0' },
        { itemId: P2, description: 'Tinta', qty: '30', unitPrice: '2000', taxRate: '0' },
      ],
    })
    const poId = (po.purchaseOrder as { id: string }).id
    for (const status of ['sent', 'confirmed']) {
      await ok(backend, 'purchasing:updatePurchaseOrderStatus', { id: poId, status })
    }
    const poLines = await backend.sql<{ id: string }>(
      'SELECT id FROM purchase_order_lines WHERE purchase_order_id = ? ORDER BY sort_order',
      [poId]
    )
    const receipt = await ok(backend, 'receipts:create', {
      purchaseOrderId: poId,
      warehouseId: WH,
      issuedAtUtc: T0,
      lines: [
        { orderLineId: poLines[0]?.id, qty: '10' },
        { orderLineId: poLines[1]?.id, qty: '30' },
      ],
    })
    receiptId = (receipt.receipt as { id: string }).id
    await ok(backend, 'receipts:receive', { id: receiptId })
    const rows = await backend.sql<{ document_number: string | null }>(
      'SELECT document_number FROM goods_receipts WHERE id = ?',
      [receiptId]
    )
    receiptNumber = rows[0]?.document_number ?? null

    const bill = await ok(backend, 'purchasing:createVendorBill', {
      supplierId: SUP_B,
      currencyCode: 'IDR',
      lines: [{ itemId: SVC, qty: '1', unitCost: '80000', taxRate: '0' }],
    })
    const billId = (bill.vendorBill as { id: string }).id
    await ok(backend, 'purchasing:postVendorBill', { billId })
    ;[freightLine] = (await lineIds(backend, 'vendor_bill_lines', 'vendor_bill_id', billId)) as [
      string,
    ]
  })

  afterEach(async () => {
    await backend.stop()
  })

  function payload(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      issuedAtUtc: T0,
      method: 'qty',
      targetType: 'goods_receipt',
      targetId: receiptId,
      charges: [{ vendorBillLineId: freightLine }],
      ...over,
    }
  }

  async function create(over: Record<string, unknown> = {}): Promise<Envelope> {
    const res = await ok(backend, 'landedCosts:create', payload(over))
    return res.landedCost as Envelope
  }

  function line(
    itemId: string,
    sku: string,
    itemName: string,
    qty: string,
    lineValue: string,
    weight: string,
    allocated: string,
    posted: Record<string, string> | null = null
  ): Envelope {
    return {
      id: NANOID,
      itemId,
      sku,
      itemName,
      warehouseId: WH,
      qty,
      lineValue,
      weight,
      allocated,
      capitalized: posted?.capitalized ?? null,
      expensed: posted?.expensed ?? null,
      avgBefore: posted?.avgBefore ?? null,
      avgAfter: posted?.avgAfter ?? null,
    }
  }

  describe('create / get / list', () => {
    it('creates a draft with its charges and an allocation preview by quantity', async () => {
      const lc = await create({ note: 'Kapal' })
      const expected = {
        id: NANOID,
        status: 'draft',
        issuedAtUtc: T0,
        method: 'qty',
        targetType: 'goods_receipt',
        targetId: receiptId,
        targetNumber: receiptNumber,
        total: '80000.0000',
        note: 'Kapal',
        postedAtUtc: null,
        voidedAtUtc: null,
        createdByUserId: rootId,
        createdAt: T0,
        updatedAt: T0,
        charges: [
          {
            id: NANOID,
            vendorBillLineId: freightLine,
            description: 'Ongkir',
            amount: '80000.0000',
            accountCode: '5900',
          },
        ],
        lines: [
          line(PLAIN, 'SKU-PLN', 'Kertas', '10.0000', '10000.0000', '0.0000', '20000.0000'),
          line(P2, 'SKU-P2', 'Tinta', '30.0000', '60000.0000', '0.0000', '60000.0000'),
        ],
      }
      expect(lc).toEqual(expected)
      expect(await call(backend, 'landedCosts:get', { id: lc.id })).toEqual({
        ok: true,
        landedCost: lc,
      })
      expect(await call(backend, 'landedCosts:list', {})).toEqual({ ok: true, landedCosts: [lc] })
      expect(await call(backend, 'landedCosts:list', { status: 'posted' })).toEqual({
        ok: true,
        landedCosts: [],
      })
    })

    it('allocates by value and by weight', async () => {
      const byValue = await create({ method: 'value' })
      expect((byValue.lines as Envelope[]).map((l) => l.allocated)).toEqual([
        '11428.5714',
        '68571.4286',
      ])
      await track(backend, PLAIN, 'none', { weightKg: '2' })
      await track(backend, P2, 'none', { weightKg: '0.5' })
      await ok(backend, 'landedCosts:delete', { id: byValue.id })
      const byWeight = await create({ method: 'weight' })
      expect((byWeight.lines as Envelope[]).map((l) => [l.weight, l.allocated])).toEqual([
        ['20.0000', '45714.2857'],
        ['15.0000', '34285.7143'],
      ])
    })

    it('targets a direct vendor bill through the warehouse its stock went into', async () => {
      const bill = await ok(backend, 'purchasing:createVendorBill', {
        supplierId: SUP,
        currencyCode: 'IDR',
        lines: [{ itemId: PLAIN, qty: '5', unitCost: '1000', taxRate: '0' }],
      })
      const billId = (bill.vendorBill as { id: string }).id
      await ok(backend, 'purchasing:postVendorBill', { billId })
      const lc = await create({ targetType: 'vendor_bill', targetId: billId })
      expect(lc.lines).toEqual([
        line(PLAIN, 'SKU-PLN', 'Kertas', '5.0000', '5000.0000', '0.0000', '80000.0000'),
      ])
    })
  })

  describe('post', () => {
    it('raises the average cost and posts Dr 1300 / Cr the charge account', async () => {
      const lc = await create()
      const res = await call(backend, 'landedCosts:post', { id: lc.id })
      expect(res).toEqual({
        ok: true,
        landedCost: {
          ...lc,
          status: 'posted',
          postedAtUtc: T0,
          lines: [
            line(PLAIN, 'SKU-PLN', 'Kertas', '10.0000', '10000.0000', '0.0000', '20000.0000', {
              capitalized: '20000.0000',
              expensed: '0.0000',
              avgBefore: '1000.0000',
              avgAfter: '3000.0000',
            }),
            line(P2, 'SKU-P2', 'Tinta', '30.0000', '60000.0000', '0.0000', '60000.0000', {
              capitalized: '60000.0000',
              expensed: '0.0000',
              avgBefore: '2000.0000',
              avgAfter: '4000.0000',
            }),
          ],
        },
      })
      expect(await avgCost(backend, PLAIN)).toBe('3000.0000')
      expect(await avgCost(backend, P2)).toBe('4000.0000')
      expect(await netByCode(backend, lc.id as string, ['landed_cost'])).toEqual({
        '1300': '80000.0000',
        '5900': '-80000.0000',
      })
      const entries = await backend.sql<{ ts_utc: number }>(
        "SELECT ts_utc FROM journal_entries WHERE ref_type = 'landed_cost' AND ref_id = ?",
        [lc.id]
      )
      expect(entries).toEqual([{ ts_utc: T0 }])
      const audit = await backend.sql<{ action: string }>(
        "SELECT action FROM audit_log WHERE entity = 'landed_cost' AND entity_id = ? ORDER BY rowid",
        [lc.id]
      )
      expect(audit.map((a) => a.action)).toEqual(['create', 'post'])
    })

    it('rounds the new average like a stock receipt when allocating by value', async () => {
      const lc = await create({ method: 'value' })
      await ok(backend, 'landedCosts:post', { id: lc.id })
      expect(await avgCost(backend, PLAIN)).toBe('2142.8571')
      expect(await avgCost(backend, P2)).toBe('4285.7143')
    })

    it('expenses the share of units already gone to 5100', async () => {
      await ok(backend, 'inventory:issueStock', { itemId: PLAIN, warehouseId: WH, qty: '4' })
      const lc = await create()
      const res = await ok(backend, 'landedCosts:post', { id: lc.id })
      const lines = (res.landedCost as Envelope).lines as Envelope[]
      expect(lines[0]).toMatchObject({
        capitalized: '12000.0000',
        expensed: '8000.0000',
        avgBefore: '1000.0000',
        avgAfter: '3000.0000',
      })
      expect(await netByCode(backend, lc.id as string, ['landed_cost'])).toEqual({
        '1300': '72000.0000',
        '5100': '8000.0000',
        '5900': '-80000.0000',
      })
    })

    it('expenses everything for an item with nothing left and keeps its average', async () => {
      await ok(backend, 'inventory:issueStock', { itemId: PLAIN, warehouseId: WH, qty: '10' })
      const lc = await create()
      const res = await ok(backend, 'landedCosts:post', { id: lc.id })
      expect(((res.landedCost as Envelope).lines as Envelope[])[0]).toMatchObject({
        capitalized: '0.0000',
        expensed: '20000.0000',
        avgBefore: '1000.0000',
        avgAfter: '1000.0000',
      })
      expect(await avgCost(backend, PLAIN)).toBe('1000.0000')
    })

    it('credits a manual charge to its own account', async () => {
      const lc = await create({
        charges: [
          { description: 'Bea masuk', amount: '15000', accountCode: '2190' },
          { vendorBillLineId: freightLine },
        ],
      })
      expect(lc.total).toBe('95000.0000')
      expect((lc.charges as Envelope[])[0]).toEqual({
        id: NANOID,
        vendorBillLineId: null,
        description: 'Bea masuk',
        amount: '15000.0000',
        accountCode: '2190',
      })
      await ok(backend, 'landedCosts:post', { id: lc.id })
      expect(await netByCode(backend, lc.id as string, ['landed_cost'])).toEqual({
        '1300': '95000.0000',
        '2190': '-15000.0000',
        '5900': '-80000.0000',
      })
    })
  })

  describe('void', () => {
    it('restores the average and reverses the journal', async () => {
      const lc = await create()
      await ok(backend, 'landedCosts:post', { id: lc.id })
      const res = await ok(backend, 'landedCosts:void', { id: lc.id })
      expect(res.landedCost).toMatchObject({ status: 'void', voidedAtUtc: T0 })
      expect(await avgCost(backend, PLAIN)).toBe('1000.0000')
      expect(await avgCost(backend, P2)).toBe('2000.0000')
      expect(
        await netByCode(backend, lc.id as string, ['landed_cost', 'landed_cost_void'])
      ).toEqual({ '1300': '0.0000', '5900': '0.0000' })
      const again = await create()
      expect(again.status).toBe('draft')
    })

    it('refuses once the stock moved after posting', async () => {
      const lc = await create()
      await ok(backend, 'landedCosts:post', { id: lc.id })
      await receive(backend, PLAIN, '1')
      await expectRefused(
        backend,
        'landedCosts:void',
        { id: lc.id },
        err('LANDED_COST_STOCK_MOVED', 'landed_cost_stock_moved: SKU-PLN')
      )
    })
  })

  describe('update / delete', () => {
    it('recomputes the preview on update and deletes a draft', async () => {
      const lc = await create()
      await backend.setNow(T0 + 60)
      const res = await ok(backend, 'landedCosts:update', {
        id: lc.id,
        ...payload({ method: 'value', note: 'Revisi' }),
      })
      expect(res.landedCost).toMatchObject({ method: 'value', note: 'Revisi', updatedAt: T0 + 60 })
      expect(((res.landedCost as Envelope).lines as Envelope[]).map((l) => l.allocated)).toEqual([
        '11428.5714',
        '68571.4286',
      ])
      expect(await call(backend, 'landedCosts:delete', { id: lc.id })).toEqual({ ok: true })
      for (const t of ['landed_costs', 'landed_cost_charges', 'landed_cost_lines']) {
        expect(await backend.sql(`SELECT * FROM ${t}`), t).toEqual([])
      }
    })
  })

  describe('refusals', () => {
    it('refuses targets that are missing or not received', async () => {
      await expectRefused(
        backend,
        'landedCosts:create',
        payload({ targetId: 'ghost' }),
        err('NOT_FOUND', 'goods_receipt_not_found: ghost')
      )
      await expectRefused(
        backend,
        'landedCosts:create',
        payload({ targetType: 'vendor_bill', targetId: 'ghost' }),
        err('NOT_FOUND', 'vendor_bill_not_found: ghost')
      )
      const freightBill = await backend.sql<{ vendor_bill_id: string }>(
        'SELECT vendor_bill_id FROM vendor_bill_lines WHERE id = ?',
        [freightLine]
      )
      const before = await state(backend)
      const serviceOnly = await call(
        backend,
        'landedCosts:create',
        payload({ targetType: 'vendor_bill', targetId: freightBill[0]?.vendor_bill_id })
      )
      expect(guard(serviceOnly)).toEqual({ ok: false, code: 'LANDED_COST_TARGET_NOT_RECEIVED' })
      expect(await state(backend)).toEqual(before)
    })

    it('refuses charges that are missing, unposted, stock lines or already used', async () => {
      await expectRefused(
        backend,
        'landedCosts:create',
        payload({ charges: [{ vendorBillLineId: 'ghost' }] }),
        err('NOT_FOUND', 'bill_line_not_found: ghost')
      )
      const draft = await ok(backend, 'purchasing:createVendorBill', {
        supplierId: SUP_B,
        currencyCode: 'IDR',
        lines: [{ itemId: SVC, qty: '1', unitCost: '5000', taxRate: '0' }],
      })
      const [draftLine] = await lineIds(
        backend,
        'vendor_bill_lines',
        'vendor_bill_id',
        (draft.vendorBill as { id: string }).id
      )
      const before = await state(backend)
      const unposted = await call(
        backend,
        'landedCosts:create',
        payload({ charges: [{ vendorBillLineId: draftLine }] })
      )
      expect(guard(unposted)).toEqual({ ok: false, code: 'LANDED_COST_BILL_NOT_POSTED' })
      expect(await state(backend)).toEqual(before)
      const stockBill = await ok(backend, 'purchasing:createVendorBill', {
        supplierId: SUP,
        currencyCode: 'IDR',
        lines: [{ itemId: PLAIN, qty: '1', unitCost: '1000', taxRate: '0' }],
      })
      const stockBillId = (stockBill.vendorBill as { id: string }).id
      await ok(backend, 'purchasing:postVendorBill', { billId: stockBillId })
      const [stockLine] = await lineIds(backend, 'vendor_bill_lines', 'vendor_bill_id', stockBillId)
      await expectRefused(
        backend,
        'landedCosts:create',
        payload({ charges: [{ vendorBillLineId: stockLine }] }),
        err('LANDED_COST_NOT_SERVICE', 'landed_cost_not_service: SKU-PLN')
      )
      const first = await create()
      await expectRefused(
        backend,
        'landedCosts:create',
        payload(),
        err('LANDED_COST_CHARGE_USED', `landed_cost_charge_used: ${freightLine}`)
      )
      await ok(backend, 'landedCosts:update', { id: first.id, ...payload() })
      await ok(backend, 'landedCosts:delete', { id: first.id })
      await create()
    })

    it('refuses an unusable account, a weight split without weights and a closed period', async () => {
      const before = await state(backend)
      const account = await call(
        backend,
        'landedCosts:create',
        payload({ charges: [{ description: 'Bea', amount: '1', accountCode: '9999' }] })
      )
      expect(guard(account)).toEqual({ ok: false, code: 'ACCOUNT_INVALID' })
      expect(await state(backend)).toEqual(before)
      await expectRefused(
        backend,
        'landedCosts:create',
        payload({ method: 'weight' }),
        err('LANDED_COST_NO_BASIS', 'landed_cost_no_basis: weight')
      )
      const lc = await create({ issuedAtUtc: T0 - 30 * 86_400 })
      await closePeriod(backend, '2026-12-31')
      const snapshot = await state(backend)
      expect(guard(await call(backend, 'landedCosts:post', { id: lc.id }))).toEqual({
        ok: false,
        code: 'PERIOD_CLOSED',
      })
      expect(await state(backend)).toEqual(snapshot)
    })

    it('refuses the wrong status for each step', async () => {
      const lc = await create()
      await expectRefused(
        backend,
        'landedCosts:void',
        { id: lc.id },
        err('LANDED_COST_NOT_POSTED', `landed_cost_not_posted: ${lc.id}`)
      )
      await ok(backend, 'landedCosts:post', { id: lc.id })
      for (const channel of ['landedCosts:post', 'landedCosts:delete']) {
        await expectRefused(
          backend,
          channel,
          { id: lc.id },
          err('NOT_DRAFT', `landed_cost_not_draft: ${lc.id}`)
        )
      }
      await expectRefused(
        backend,
        'landedCosts:update',
        { id: lc.id, ...payload() },
        err('NOT_DRAFT', `landed_cost_not_draft: ${lc.id}`)
      )
      expect(await call(backend, 'landedCosts:get', { id: 'ghost' })).toEqual(
        err('NOT_FOUND', 'landed_cost_not_found: ghost')
      )
    })
  })

  it('validates the payloads', async () => {
    const manual = { description: 'Bea', amount: '1', accountCode: '2190' }
    await expectInvalid(backend, 'landedCosts:create', [
      payload({ method: 'fifo' }),
      payload({ targetType: 'purchase_order' }),
      payload({ targetId: '' }),
      payload({ charges: [] }),
      payload({ charges: Array.from({ length: 51 }, () => manual) }),
      payload({ charges: [{ ...manual, amount: '0' }] }),
      payload({ charges: [{ ...manual, accountCode: 'abc' }] }),
      payload({ charges: [{ ...manual, description: '' }] }),
      payload({ charges: [{ ...manual, description: 'x'.repeat(201) }] }),
      payload({ charges: [{ vendorBillLineId: '' }] }),
      payload({ note: 'x'.repeat(501) }),
      payload({ issuedAtUtc: -1 }),
    ])
    await expectInvalid(backend, 'landedCosts:list', [{ status: 'open' }])
    for (const channel of [
      'landedCosts:get',
      'landedCosts:post',
      'landedCosts:void',
      'landedCosts:delete',
    ]) {
      await expectInvalid(backend, channel, [{}, { id: '' }])
    }
  })
})
