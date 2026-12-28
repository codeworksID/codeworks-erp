/**
 * Parity — production plan (plan manufacturing).
 *
 * Covered, on both backends:
 *   - production:plan: made items processed by low-level code; demand from
 *     confirmed, non-deleted sales orders minus non-void deliveries (default
 *     warehouse only); supply = on hand + draft work orders (made) or open
 *     POs (bought); reservations of draft work-order materials; reorder rules
 *     of made items; dependent demand through every BOM level; purchase needs
 *     with the plan-1 supplier choice; both switches; another warehouse;
 *   - production:createWorkOrders: drafts in input order, all or nothing;
 *   - reorder:suggestions leaves out items with an active BOM;
 *   - payload validation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { signInBoth } from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import {
  createWo,
  FG,
  fgBom,
  insertDelivery,
  insertOrder,
  mcall,
  mexpectInvalid,
  mexpectRefused,
  mok,
  SUB,
  seedMfg,
  subBom,
} from './mfg-kit'
import { CUST, DAY, err, P2, PLAIN, SUP, WH, WH2 } from './stock-kit'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

describe.each(BACKENDS)('production plan ($name backend)', (backend) => {
  let fgBomId = ''

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    await signInBoth(backend)
    await seedMfg(backend)
    await subBom(backend)
    fgBomId = await fgBom(backend)
    await mok(backend, 'inventory:issueStock', { itemId: P2, warehouseId: WH, qty: '9' })
    await mok(backend, 'purchasing:createPurchaseOrder', {
      supplierId: SUP,
      currencyCode: 'IDR',
      issuedAtUtc: T0,
      lines: [{ itemId: P2, description: 'x', qty: '1', unitPrice: '2000', taxRate: '0' }],
    })
    await createWo(backend, FG, '1')
    await mok(backend, 'reorder:saveRule', {
      itemId: FG,
      warehouseId: WH,
      reorderLevel: '2',
      reorderQty: '1',
    })
    await mok(backend, 'reorder:saveRule', {
      itemId: PLAIN,
      warehouseId: WH,
      reorderLevel: '1000',
      reorderQty: '1',
    })
    await insertOrder(backend, {
      id: 'so-1',
      lineId: 'sol-1',
      itemId: FG,
      qty: '5',
      status: 'confirmed',
      customerId: CUST,
    })
    await insertDelivery(backend, {
      id: 'do-1',
      customerId: CUST,
      salesOrderId: 'so-1',
      lineId: 'sol-1',
      itemId: FG,
      qty: '2',
      status: 'shipped',
    })
    await insertDelivery(backend, {
      id: 'do-2',
      customerId: CUST,
      salesOrderId: 'so-1',
      lineId: 'sol-1',
      itemId: FG,
      qty: '1',
      status: 'void',
    })
    await insertOrder(backend, {
      id: 'so-2',
      lineId: 'sol-2',
      itemId: FG,
      qty: '100',
      status: 'draft',
      customerId: CUST,
    })
    await insertOrder(backend, {
      id: 'so-3',
      lineId: 'sol-3',
      itemId: FG,
      qty: '50',
      status: 'confirmed',
      customerId: CUST,
      deletedAt: T0 - DAY,
    })
    await insertOrder(backend, {
      id: 'so-4',
      lineId: 'sol-4',
      itemId: PLAIN,
      qty: '500',
      status: 'confirmed',
      customerId: CUST,
    })
  })

  afterEach(async () => {
    await backend.stop()
  })

  function made(over: Record<string, unknown>): Envelope {
    return {
      itemId: FG,
      sku: 'SKU-FG',
      itemName: 'Buku',
      uom: 'pcs',
      level: 0,
      onHand: '0.0000',
      openWorkOrders: '1.0000',
      reserved: '0.0000',
      salesOrderDemand: '3.0000',
      dependentDemand: '0.0000',
      reorderLevel: '2.0000',
      reorderQty: '1.0000',
      suggestedQty: '4.0000',
      ...over,
    }
  }

  function sub(over: Record<string, unknown>): Envelope {
    return made({
      itemId: SUB,
      sku: 'SKU-SUB',
      itemName: 'Sampul',
      level: 1,
      openWorkOrders: '0.0000',
      reserved: '1.0000',
      salesOrderDemand: '0.0000',
      reorderLevel: null,
      reorderQty: null,
      ...over,
    })
  }

  describe('production:plan', () => {
    it('nets demand, supply and reservations level by level and lists purchase needs', async () => {
      expect(await mcall(backend, 'production:plan', {})).toEqual({
        ok: true,
        warehouseId: WH,
        workOrders: [made({}), sub({ dependentDemand: '4.0000', suggestedQty: '5.0000' })],
        purchases: [
          {
            itemId: P2,
            sku: 'SKU-P2',
            itemName: 'Tinta',
            uom: 'pcs',
            onHand: '1.0000',
            onOrder: '1.0000',
            reserved: '0.0000',
            dependentDemand: '2.5000',
            suggestedQty: '0.5000',
            supplierId: SUP,
            supplierName: 'PT Pemasok',
          },
        ],
      })
    })

    it('leaves out sales orders or reorder rules when asked', async () => {
      expect(
        await mcall(backend, 'production:plan', { warehouseId: WH, includeSalesOrders: false })
      ).toEqual({
        ok: true,
        warehouseId: WH,
        workOrders: [
          made({ salesOrderDemand: '0.0000', suggestedQty: '1.0000' }),
          sub({ dependentDemand: '1.0000', suggestedQty: '2.0000' }),
        ],
        purchases: [],
      })
      expect(await mcall(backend, 'production:plan', { includeReorder: false })).toEqual({
        ok: true,
        warehouseId: WH,
        workOrders: [
          made({ reorderLevel: null, reorderQty: null, suggestedQty: '2.0000' }),
          sub({ dependentDemand: '2.0000', suggestedQty: '3.0000' }),
        ],
        purchases: [],
      })
    })

    it('counts sales orders only for the default warehouse and refuses an unknown one', async () => {
      expect(await mcall(backend, 'production:plan', { warehouseId: WH2 })).toEqual({
        ok: true,
        warehouseId: WH2,
        workOrders: [],
        purchases: [],
      })
      await mexpectRefused(
        backend,
        'production:plan',
        { warehouseId: 'ghost' },
        err('NOT_FOUND', 'warehouse_not_found: ghost')
      )
    })
  })

  describe('production:createWorkOrders', () => {
    it('creates drafts in input order from each active BOM', async () => {
      const res = await mok(backend, 'production:createWorkOrders', {
        warehouseId: WH,
        issuedAtUtc: T0,
        lines: [
          { itemId: FG, qty: '4' },
          { itemId: SUB, qty: '5', dueAtUtc: T0 + 3 * DAY },
        ],
      })
      const ids = res.workOrderIds as string[]
      expect(ids).toHaveLength(2)
      const fg = (await mok(backend, 'workOrders:get', { id: ids[0] })).workOrder
      const sb = (await mok(backend, 'workOrders:get', { id: ids[1] })).workOrder
      expect(fg).toMatchObject({
        documentNumber: 'WO-002/2027',
        status: 'draft',
        itemId: FG,
        bomId: fgBomId,
        warehouseId: WH,
        qty: '4.0000',
        dueAtUtc: null,
        parentWorkOrderId: null,
        labourCostPerUnit: '500.0000',
        materials: [
          { itemId: SUB, requiredQty: '4.0000' },
          { itemId: PLAIN, requiredQty: '40.0000' },
        ],
      })
      expect(sb).toMatchObject({
        documentNumber: 'WO-003/2027',
        itemId: SUB,
        qty: '5.0000',
        dueAtUtc: T0 + 3 * DAY,
        materials: [
          { itemId: PLAIN, requiredQty: '7.5000' },
          { itemId: P2, requiredQty: '2.5000' },
        ],
      })
      const audit = await backend.sql<{ entity_id: string }>(
        "SELECT entity_id FROM audit_log WHERE entity = 'work_order' AND action = 'create' ORDER BY rowid"
      )
      expect(audit.slice(1).map((a) => a.entity_id)).toEqual(ids)
    })

    it('writes nothing when any line is unusable', async () => {
      const good = { itemId: FG, qty: '1' }
      const base = { warehouseId: WH, issuedAtUtc: T0 }
      await mexpectRefused(
        backend,
        'production:createWorkOrders',
        { ...base, lines: [good, { itemId: PLAIN, qty: '1' }] },
        err('NO_ACTIVE_BOM', 'no_active_bom: SKU-PLN')
      )
      await mexpectRefused(
        backend,
        'production:createWorkOrders',
        { ...base, lines: [good, { itemId: 'ghost', qty: '1' }] },
        err('NOT_FOUND', 'item_not_found: ghost')
      )
      await mexpectRefused(
        backend,
        'production:createWorkOrders',
        { ...base, warehouseId: 'ghost', lines: [good] },
        err('NOT_FOUND', 'warehouse_not_found: ghost')
      )
    })
  })

  it('reorder:suggestions leaves out items with an active BOM', async () => {
    const skus = async () =>
      (
        (await mok(backend, 'reorder:suggestions', { warehouseId: WH })).suggestions as Envelope[]
      ).map((s) => s.sku)
    expect(await skus()).toEqual(['SKU-PLN'])
    await mok(backend, 'boms:update', {
      id: fgBomId,
      outputQty: '1',
      labourCost: '500',
      overheadCost: '250',
      isActive: false,
      lines: [
        { componentItemId: SUB, qty: '1' },
        { componentItemId: PLAIN, qty: '10' },
      ],
    })
    expect(await skus()).toEqual(['SKU-FG', 'SKU-PLN'])
  })

  it('validates the payloads', async () => {
    await mexpectInvalid(backend, 'production:plan', [
      { warehouseId: '' },
      { includeSalesOrders: 'yes' },
      { includeReorder: 1 },
    ])
    const base = { warehouseId: WH, issuedAtUtc: T0, lines: [{ itemId: FG, qty: '1' }] }
    await mexpectInvalid(backend, 'production:createWorkOrders', [
      { ...base, lines: [] },
      { ...base, lines: Array.from({ length: 201 }, () => ({ itemId: FG, qty: '1' })) },
      { ...base, lines: [{ itemId: FG, qty: '0' }] },
      { ...base, lines: [{ itemId: '', qty: '1' }] },
      { ...base, lines: [{ itemId: FG, qty: '1', dueAtUtc: -1 }] },
      { ...base, warehouseId: '' },
      { ...base, issuedAtUtc: -1 },
      { warehouseId: WH, lines: [{ itemId: FG, qty: '1' }] },
    ])
  })
})
