/**
 * Parity — reorder rules, suggestions and one-click draft purchase orders
 * (plan stock-tracking).
 *
 * Covered, on both backends:
 *   - reorder:saveRule (upsert) / listRules / deleteRule with refusals;
 *   - reorder:suggestions: on hand + on order at or below the reorder level;
 *     suggestedQty = max(reorderQty, level − (on hand + on order)); on order
 *     counts open POs (draft/sent/confirmed) minus received receipt qty, a
 *     PO linked to a warehouse counts only there, an unlinked PO counts for
 *     the default warehouse; supplier = preferred supplier, else the latest
 *     non-cancelled PO supplier, else none;
 *   - reorder:createPurchaseOrders: one draft PO per (supplier, warehouse)
 *     in first-seen order, lines in input order, price = last PO price from
 *     that supplier in that currency else the item's default cost, the
 *     warehouse link row; all or nothing on a bad line;
 *   - payload validation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { signInBoth } from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import {
  call,
  DAY,
  err,
  expectInvalid,
  expectRefused,
  ok,
  P2,
  PLAIN,
  receive,
  SUP,
  SUP_B,
  SVC,
  seedStock,
  track,
  WH,
  WH2,
} from './stock-kit'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

describe.each(BACKENDS)('reorder ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    await signInBoth(backend)
    await seedStock(backend)
    await receive(backend, PLAIN, '3')
    await receive(backend, P2, '6')
  })

  afterEach(async () => {
    await backend.stop()
  })

  async function rule(
    itemId: string,
    warehouseId: string,
    reorderLevel: string,
    reorderQty: string
  ) {
    return ok(backend, 'reorder:saveRule', { itemId, warehouseId, reorderLevel, reorderQty })
  }

  async function seedRules(): Promise<void> {
    await rule(PLAIN, WH, '10', '4')
    await rule(P2, WH, '5', '20')
    await rule(PLAIN, WH2, '3', '6')
  }

  async function po(
    supplierId: string,
    itemId: string,
    qty: string,
    unitPrice: string,
    issuedAtUtc = T0
  ): Promise<string> {
    const res = await ok(backend, 'purchasing:createPurchaseOrder', {
      supplierId,
      currencyCode: 'IDR',
      issuedAtUtc,
      lines: [{ itemId, description: 'x', qty, unitPrice, taxRate: '0' }],
    })
    return (res.purchaseOrder as { id: string }).id
  }

  function suggestion(over: Record<string, unknown>): Envelope {
    return {
      itemId: PLAIN,
      sku: 'SKU-PLN',
      itemName: 'Kertas',
      uom: 'pcs',
      warehouseId: WH,
      warehouseCode: 'MAIN',
      warehouseName: 'Gudang Utama',
      onHand: '3.0000',
      onOrder: '0.0000',
      reorderLevel: '10.0000',
      reorderQty: '4.0000',
      suggestedQty: '7.0000',
      supplierId: null,
      supplierName: null,
      ...over,
    }
  }

  const PLAIN_TWO = {
    warehouseId: WH2,
    warehouseCode: 'TWO',
    warehouseName: 'Gudang Dua',
    onHand: '0.0000',
    reorderLevel: '3.0000',
    reorderQty: '6.0000',
    suggestedQty: '6.0000',
  }

  describe('rules', () => {
    it('saves (upserts), lists and deletes rules', async () => {
      const saved = await rule(PLAIN, WH, '10', '4')
      expect(saved).toEqual({
        ok: true,
        rule: {
          itemId: PLAIN,
          sku: 'SKU-PLN',
          itemName: 'Kertas',
          warehouseId: WH,
          warehouseCode: 'MAIN',
          warehouseName: 'Gudang Utama',
          reorderLevel: '10.0000',
          reorderQty: '4.0000',
        },
      })
      await rule(P2, WH, '5', '20')
      await rule(PLAIN, WH2, '3', '6')
      await rule(PLAIN, WH, '12', '4')
      const list = await call(backend, 'reorder:listRules', {})
      expect(
        (list.rules as Envelope[]).map((r) => [r.sku, r.warehouseCode, r.reorderLevel])
      ).toEqual([
        ['SKU-P2', 'MAIN', '5.0000'],
        ['SKU-PLN', 'MAIN', '12.0000'],
        ['SKU-PLN', 'TWO', '3.0000'],
      ])
      const filtered = await call(backend, 'reorder:listRules', { warehouseId: WH2 })
      expect((filtered.rules as Envelope[]).map((r) => r.sku)).toEqual(['SKU-PLN'])
      const byItem = await call(backend, 'reorder:listRules', { itemId: P2 })
      expect((byItem.rules as Envelope[]).map((r) => r.warehouseCode)).toEqual(['MAIN'])
      expect(
        await call(backend, 'reorder:deleteRule', { itemId: PLAIN, warehouseId: WH2 })
      ).toEqual({
        ok: true,
      })
      expect(
        await backend.sql('SELECT item_id, warehouse_id FROM reorder_rules ORDER BY item_id')
      ).toEqual([
        { item_id: P2, warehouse_id: WH },
        { item_id: PLAIN, warehouse_id: WH },
      ])
      const audit = await backend.sql<{ action: string }>(
        "SELECT action FROM audit_log WHERE entity = 'reorder_rule' ORDER BY rowid"
      )
      expect(audit.map((a) => a.action)).toEqual(['save', 'save', 'save', 'save', 'delete'])
    })

    it('refuses rules for unknown or service items and unknown warehouses', async () => {
      const save = (itemId: string, warehouseId: string) => ({
        itemId,
        warehouseId,
        reorderLevel: '1',
        reorderQty: '1',
      })
      await expectRefused(
        backend,
        'reorder:saveRule',
        save('ghost', WH),
        err('NOT_FOUND', 'item_not_found: ghost')
      )
      await expectRefused(
        backend,
        'reorder:saveRule',
        save(SVC, WH),
        err('REORDER_NOT_STOCK', 'reorder_not_stock: SVC-FRT')
      )
      await expectRefused(
        backend,
        'reorder:saveRule',
        save(PLAIN, 'ghost'),
        err('NOT_FOUND', 'warehouse_not_found: ghost')
      )
      await expectRefused(
        backend,
        'reorder:deleteRule',
        { itemId: PLAIN, warehouseId: WH },
        err('NOT_FOUND', `reorder_rule_not_found: ${PLAIN}`)
      )
    })
  })

  describe('suggestions', () => {
    it('suggests every rule at or below its level with the right quantity', async () => {
      await seedRules()
      expect(await call(backend, 'reorder:suggestions', {})).toEqual({
        ok: true,
        suggestions: [suggestion({}), suggestion(PLAIN_TWO)],
      })
      expect(await call(backend, 'reorder:suggestions', { warehouseId: WH2 })).toEqual({
        ok: true,
        suggestions: [suggestion(PLAIN_TWO)],
      })
    })

    it('names the preferred supplier, else the latest non-cancelled PO supplier', async () => {
      await seedRules()
      await track(backend, PLAIN, 'none', { preferredSupplierId: SUP_B })
      await ok(backend, 'inventory:issueStock', { itemId: P2, warehouseId: WH, qty: '2' })
      await po(SUP, P2, '1', '1900', T0 - DAY)
      const cancelled = await po(SUP_B, P2, '1', '1800', T0)
      await ok(backend, 'purchasing:updatePurchaseOrderStatus', {
        id: cancelled,
        status: 'cancelled',
      })
      const res = await call(backend, 'reorder:suggestions', { warehouseId: WH })
      expect(res).toEqual({
        ok: true,
        suggestions: [
          {
            ...suggestion({}),
            itemId: P2,
            sku: 'SKU-P2',
            itemName: 'Tinta',
            onHand: '4.0000',
            onOrder: '1.0000',
            reorderLevel: '5.0000',
            reorderQty: '20.0000',
            suggestedQty: '20.0000',
            supplierId: SUP,
            supplierName: 'PT Pemasok',
          },
          suggestion({ supplierId: SUP_B, supplierName: 'CV Kedua' }),
        ],
      })
    })

    it('counts linked POs per warehouse, unlinked POs for the default warehouse, minus receipts', async () => {
      await seedRules()
      await po(SUP, PLAIN, '1', '95')
      const res = await ok(backend, 'reorder:createPurchaseOrders', {
        lines: [
          { itemId: PLAIN, warehouseId: WH, qty: '7', supplierId: SUP },
          { itemId: P2, warehouseId: WH, qty: '20', supplierId: SUP },
          { itemId: PLAIN, warehouseId: WH2, qty: '6', supplierId: SUP },
        ],
      })
      const [first, second] = res.purchaseOrderIds as string[]
      expect(await call(backend, 'reorder:suggestions', {})).toEqual({ ok: true, suggestions: [] })
      for (const status of ['sent', 'confirmed']) {
        await ok(backend, 'purchasing:updatePurchaseOrderStatus', { id: second, status })
      }
      const poLine = await backend.sql<{ id: string }>(
        'SELECT id FROM purchase_order_lines WHERE purchase_order_id = ?',
        [second]
      )
      const receipt = await ok(backend, 'receipts:create', {
        purchaseOrderId: second,
        warehouseId: WH2,
        issuedAtUtc: T0,
        lines: [{ orderLineId: poLine[0]?.id, qty: '4' }],
      })
      await ok(backend, 'receipts:receive', { id: (receipt.receipt as { id: string }).id })
      await rule(PLAIN, WH2, '100', '6')
      expect(await call(backend, 'reorder:suggestions', { warehouseId: WH2 })).toEqual({
        ok: true,
        suggestions: [
          suggestion({
            ...PLAIN_TWO,
            onHand: '4.0000',
            onOrder: '2.0000',
            reorderLevel: '100.0000',
            suggestedQty: '94.0000',
            supplierId: SUP,
            supplierName: 'PT Pemasok',
          }),
        ],
      })
      expect(first).not.toBe(second)
    })
  })

  describe('reorder:createPurchaseOrders', () => {
    it('creates one draft PO per supplier and warehouse, with last prices and links', async () => {
      await po(SUP, PLAIN, '1', '95', T0 - DAY)
      const res = await call(backend, 'reorder:createPurchaseOrders', {
        lines: [
          { itemId: PLAIN, warehouseId: WH, qty: '7', supplierId: SUP },
          { itemId: PLAIN, warehouseId: WH2, qty: '6', supplierId: SUP },
          { itemId: P2, warehouseId: WH, qty: '20', supplierId: SUP },
          { itemId: P2, warehouseId: WH, qty: '3', supplierId: SUP_B },
        ],
      })
      expect(res.ok).toBe(true)
      const ids = res.purchaseOrderIds as string[]
      expect(ids).toHaveLength(3)
      const orders = []
      for (const id of ids) {
        const head = await backend.sql<{
          supplier_id: string
          status: string
          currency_code: string
        }>('SELECT supplier_id, status, currency_code FROM purchase_orders WHERE id = ?', [id])
        const lines = await backend.sql(
          'SELECT item_id, description, qty, unit_price FROM purchase_order_lines WHERE purchase_order_id = ? ORDER BY sort_order',
          [id]
        )
        const link = await backend.sql<{ warehouse_id: string }>(
          'SELECT warehouse_id FROM reorder_po_links WHERE purchase_order_id = ?',
          [id]
        )
        orders.push({ ...head[0], warehouse: link[0]?.warehouse_id, lines })
      }
      expect(orders).toEqual([
        {
          supplier_id: SUP,
          status: 'draft',
          currency_code: 'IDR',
          warehouse: WH,
          lines: [
            { item_id: PLAIN, description: 'Kertas', qty: '7.0000', unit_price: '95.0000' },
            { item_id: P2, description: 'Tinta', qty: '20.0000', unit_price: '2000.0000' },
          ],
        },
        {
          supplier_id: SUP,
          status: 'draft',
          currency_code: 'IDR',
          warehouse: WH2,
          lines: [{ item_id: PLAIN, description: 'Kertas', qty: '6.0000', unit_price: '95.0000' }],
        },
        {
          supplier_id: SUP_B,
          status: 'draft',
          currency_code: 'IDR',
          warehouse: WH,
          lines: [{ item_id: P2, description: 'Tinta', qty: '3.0000', unit_price: '2000.0000' }],
        },
      ])
    })

    it('writes nothing when any line is unusable', async () => {
      const good = { itemId: PLAIN, warehouseId: WH, qty: '7', supplierId: SUP }
      await expectRefused(
        backend,
        'reorder:createPurchaseOrders',
        { lines: [good, { ...good, supplierId: 'ghost' }] },
        err('NOT_FOUND', 'supplier_not_found: ghost')
      )
      await expectRefused(
        backend,
        'reorder:createPurchaseOrders',
        { lines: [good, { ...good, itemId: 'ghost' }] },
        err('NOT_FOUND', 'item_not_found: ghost')
      )
      await expectRefused(
        backend,
        'reorder:createPurchaseOrders',
        { lines: [good, { ...good, warehouseId: 'ghost' }] },
        err('NOT_FOUND', 'warehouse_not_found: ghost')
      )
    })
  })

  it('validates the payloads', async () => {
    const save = { itemId: PLAIN, warehouseId: WH, reorderLevel: '1', reorderQty: '1' }
    await expectInvalid(backend, 'reorder:saveRule', [
      { ...save, reorderQty: '0' },
      { ...save, reorderLevel: '-1' },
      { ...save, reorderLevel: 'abc' },
      { reorderLevel: '1', reorderQty: '1', warehouseId: WH },
    ])
    await expectInvalid(backend, 'reorder:deleteRule', [{ itemId: PLAIN }, {}])
    await expectInvalid(backend, 'reorder:suggestions', [{ warehouseId: '' }])
    await expectInvalid(backend, 'reorder:listRules', [{ itemId: '' }])
    const line = { itemId: PLAIN, warehouseId: WH, qty: '1', supplierId: SUP }
    await expectInvalid(backend, 'reorder:createPurchaseOrders', [
      { lines: [] },
      { lines: Array.from({ length: 301 }, () => line) },
      { lines: [{ ...line, qty: '0' }] },
      { lines: [{ itemId: PLAIN, warehouseId: WH, qty: '1' }] },
    ])
  })
})
