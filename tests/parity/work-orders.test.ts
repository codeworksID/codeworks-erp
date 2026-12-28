/**
 * Parity — work orders (plan manufacturing).
 *
 * Covered, on both backends:
 *   - workOrders:create snapshots the active BOM (requirements rounded to
 *     4 dp, labour and overhead per unit), takes a WO number, audits;
 *   - workOrders:update (qty re-snapshots, explicit materials, refusals),
 *     workOrders:delete, workOrders:list filters and order;
 *   - workOrders:complete: backflush with actual and scrap quantities,
 *     finished cost = consumed materials at average + labour + overhead,
 *     output unit cost rounded to 4 dp, journal Dr 1300 / Dr 5180 /
 *     Cr 1300 / Cr 5160 / Cr 5170 (Dr 1300 = the stock value, the rounding
 *     remainder joins 5180), the three seeded accounts, stock card
 *     links, a line with nothing used, every refusal writing nothing;
 *   - lots: FEFO or named material lots, output lots required for a
 *     tracked item, serials required, trace through the work order;
 *   - workOrders:void puts stock, lots and the journal back, and refuses a
 *     closed period;
 *   - workOrders:explode creates child work orders for real shortfalls,
 *     recursively, net of other drafts' reservations, idempotently;
 *   - notifications:list workOrdersOverdue right after expiringLots;
 *   - payload validation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import {
  createWo,
  FG,
  FGL,
  fgBom,
  KIT,
  mcall,
  mexpectInvalid,
  mexpectRefused,
  mok,
  movementsOf,
  mstate,
  SUB,
  seedMfg,
  sortedLines,
  subBom,
} from './mfg-kit'
import { closePeriod } from './purchasing-kit'
import {
  avgCost,
  DAY,
  err,
  LOT,
  lotLevels,
  netByCode,
  P2,
  PLAIN,
  receive,
  SER,
  SVC,
  stockQty,
  track,
  WH,
  WH2,
} from './stock-kit'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

describe.each(BACKENDS)('work orders ($name backend)', (backend) => {
  let rootId = ''

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    ;({ rootId } = await signInBoth(backend))
    await seedMfg(backend)
  })

  afterEach(async () => {
    await backend.stop()
  })

  function material(over: Record<string, unknown>): Record<string, unknown> {
    return {
      consumedQty: null,
      scrapQty: null,
      unitCost: null,
      consumedCost: null,
      scrapCost: null,
      lots: [],
      ...over,
    }
  }

  async function lotId(lotNo: string, itemId: string): Promise<string> {
    const rows = await backend.sql<{ id: string }>(
      'SELECT id FROM stock_lots WHERE item_id = ? AND lot_no = ?',
      [itemId, lotNo]
    )
    return rows[0]?.id as string
  }

  describe('create, update, delete, list', () => {
    it('creates a draft from the active BOM with a number, snapshot and audit', async () => {
      const bomId = await subBom(backend)
      const wo = await createWo(backend, SUB, '4', { dueAtUtc: T0 + 7 * DAY, note: 'Lot pertama' })
      const mats = wo.materials as Envelope[]
      expect(wo).toEqual({
        id: wo.id,
        documentNumber: 'WO-001/2027',
        status: 'draft',
        itemId: SUB,
        sku: 'SKU-SUB',
        itemName: 'Sampul',
        uom: 'pcs',
        bomId,
        warehouseId: WH,
        warehouseCode: 'MAIN',
        qty: '4.0000',
        labourCostPerUnit: '50.0000',
        overheadCostPerUnit: '10.0000',
        issuedAtUtc: T0,
        dueAtUtc: T0 + 7 * DAY,
        parentWorkOrderId: null,
        note: 'Lot pertama',
        producedQty: null,
        materialCost: null,
        labourCost: null,
        overheadCost: null,
        scrapCost: null,
        totalCost: null,
        unitCost: null,
        completedAtUtc: null,
        voidedAtUtc: null,
        createdByUserId: rootId,
        createdAt: T0,
        updatedAt: T0,
        materials: [
          material({
            id: mats[0]?.id,
            itemId: PLAIN,
            sku: 'SKU-PLN',
            itemName: 'Kertas',
            uom: 'pcs',
            requiredQty: '6.0000',
          }),
          material({
            id: mats[1]?.id,
            itemId: P2,
            sku: 'SKU-P2',
            itemName: 'Tinta',
            uom: 'pcs',
            requiredQty: '2.0000',
          }),
        ],
        childIds: [],
        outputLots: [],
      })
      expect(await mcall(backend, 'workOrders:get', { id: wo.id })).toEqual({
        ok: true,
        workOrder: wo,
      })
      expect(await mcall(backend, 'sequences:peek', { type: 'work_order' }, STAFF_WINDOW)).toEqual({
        ok: true,
        code: 'WO-002/2027',
      })
      const odd = await createWo(backend, SUB, '1')
      expect((odd.materials as Envelope[]).map((m) => m.requiredQty)).toEqual(['1.5000', '0.5000'])
      const audit = await backend.sql<{ entity_id: string; action: string }>(
        "SELECT entity_id, action FROM audit_log WHERE entity = 'work_order' ORDER BY rowid"
      )
      expect(audit).toEqual([
        { entity_id: wo.id, action: 'create' },
        { entity_id: odd.id, action: 'create' },
      ])
      await backend.setNow(T0 + 60)
      await mok(backend, 'boms:update', {
        id: bomId,
        outputQty: '4',
        labourCost: '1',
        overheadCost: '10',
        lines: [{ componentItemId: PLAIN, qty: '1' }],
      })
      expect(await mcall(backend, 'workOrders:get', { id: wo.id })).toEqual({
        ok: true,
        workOrder: wo,
      })
    })

    it('refuses an unknown item or warehouse and an item without an active BOM', async () => {
      await subBom(backend)
      const base = { itemId: SUB, warehouseId: WH, qty: '1', issuedAtUtc: T0 }
      await mexpectRefused(
        backend,
        'workOrders:create',
        { ...base, itemId: 'ghost' },
        err('NOT_FOUND', 'item_not_found: ghost')
      )
      await mexpectRefused(
        backend,
        'workOrders:create',
        { ...base, warehouseId: 'ghost' },
        err('NOT_FOUND', 'warehouse_not_found: ghost')
      )
      await mexpectRefused(
        backend,
        'workOrders:create',
        { ...base, itemId: FG },
        err('NO_ACTIVE_BOM', 'no_active_bom: SKU-FG')
      )
      await mexpectRefused(
        backend,
        'workOrders:get',
        { id: 'ghost' },
        err('NOT_FOUND', 'work_order_not_found: ghost')
      )
    })

    it('updates a draft: qty re-snapshots, explicit materials replace, costs override', async () => {
      const subId = await subBom(backend)
      const wo = await createWo(backend, SUB, '4')
      await backend.setNow(T0 + 60)
      const resized = await mok(backend, 'workOrders:update', { id: wo.id, qty: '6' })
      expect(resized.workOrder).toMatchObject({
        qty: '6.0000',
        updatedAt: T0 + 60,
        materials: [
          { itemId: PLAIN, requiredQty: '9.0000' },
          { itemId: P2, requiredQty: '3.0000' },
        ],
      })
      const edited = await mok(backend, 'workOrders:update', {
        id: wo.id,
        warehouseId: WH2,
        dueAtUtc: T0 + DAY,
        note: 'ganti',
        labourCostPerUnit: '75',
        overheadCostPerUnit: '0',
        materials: [{ itemId: LOT, requiredQty: '2.5' }],
      })
      expect(edited.workOrder).toMatchObject({
        qty: '6.0000',
        warehouseId: WH2,
        warehouseCode: 'TWO',
        dueAtUtc: T0 + DAY,
        note: 'ganti',
        labourCostPerUnit: '75.0000',
        overheadCostPerUnit: '0.0000',
        materials: [{ itemId: LOT, sku: 'SKU-LOT', requiredQty: '2.5000' }],
      })
      expect(
        await backend.sql(
          'SELECT COUNT(*) AS n FROM work_order_materials WHERE work_order_id = ?',
          [wo.id]
        )
      ).toEqual([{ n: 1 }])
      const update = (over: Record<string, unknown>) => ({ id: wo.id, ...over })
      await mexpectRefused(
        backend,
        'workOrders:update',
        update({ materials: [{ itemId: SVC, requiredQty: '1' }] }),
        err('BOM_NOT_STOCK', 'bom_not_stock: SVC-FRT')
      )
      await mexpectRefused(
        backend,
        'workOrders:update',
        update({
          materials: [
            { itemId: PLAIN, requiredQty: '1' },
            { itemId: PLAIN, requiredQty: '1' },
          ],
        }),
        err('BOM_DUPLICATE', 'bom_duplicate: SKU-PLN')
      )
      await mexpectRefused(
        backend,
        'workOrders:update',
        update({ materials: [{ itemId: SUB, requiredQty: '1' }] }),
        err('BOM_CYCLE', 'bom_cycle: SKU-SUB')
      )
      await mexpectRefused(
        backend,
        'workOrders:update',
        update({ materials: [{ itemId: 'ghost', requiredQty: '1' }] }),
        err('NOT_FOUND', 'item_not_found: ghost')
      )
      await mexpectRefused(
        backend,
        'workOrders:update',
        update({ warehouseId: 'ghost' }),
        err('NOT_FOUND', 'warehouse_not_found: ghost')
      )
      await mexpectRefused(
        backend,
        'workOrders:update',
        { id: 'ghost', qty: '1' },
        err('NOT_FOUND', 'work_order_not_found: ghost')
      )
      await mok(backend, 'boms:update', {
        id: subId,
        outputQty: '2',
        labourCost: '50',
        overheadCost: '10',
        isActive: false,
        lines: [{ componentItemId: PLAIN, qty: '3' }],
      })
      await mexpectRefused(
        backend,
        'workOrders:update',
        update({ qty: '2' }),
        err('NO_ACTIVE_BOM', 'no_active_bom: SKU-SUB')
      )
      expect(await mcall(backend, 'workOrders:delete', { id: wo.id })).toEqual({ ok: true })
      expect(await backend.sql('SELECT COUNT(*) AS n FROM work_order_materials')).toEqual([
        { n: 0 },
      ])
      const audit = await backend.sql<{ action: string }>(
        "SELECT action FROM audit_log WHERE entity = 'work_order' AND entity_id = ? ORDER BY rowid",
        [wo.id]
      )
      expect(audit.map((a) => a.action)).toEqual(['create', 'update', 'update', 'delete'])
    })

    it('lists newest first with filters', async () => {
      await subBom(backend)
      await fgBom(backend)
      const a = await createWo(backend, SUB, '2', { issuedAtUtc: T0 - DAY })
      const b = await createWo(backend, FG, '1')
      const c = await createWo(backend, SUB, '1', { warehouseId: WH2 })
      const all = await mok(backend, 'workOrders:list', {})
      expect(all.workOrders).toEqual([
        {
          id: c.id,
          documentNumber: 'WO-003/2027',
          status: 'draft',
          itemId: SUB,
          sku: 'SKU-SUB',
          itemName: 'Sampul',
          warehouseId: WH2,
          warehouseCode: 'TWO',
          qty: '1.0000',
          producedQty: null,
          issuedAtUtc: T0,
          dueAtUtc: null,
          parentWorkOrderId: null,
          completedAtUtc: null,
        },
        expect.objectContaining({ id: b.id, documentNumber: 'WO-002/2027' }),
        expect.objectContaining({ id: a.id, documentNumber: 'WO-001/2027' }),
      ])
      const ids = async (filter: Record<string, unknown>) =>
        ((await mok(backend, 'workOrders:list', filter)).workOrders as Envelope[]).map((w) => w.id)
      expect(await ids({ itemId: SUB })).toEqual([c.id, a.id])
      expect(await ids({ warehouseId: WH })).toEqual([b.id, a.id])
      expect(await ids({ status: 'completed' })).toEqual([])
      expect(await ids({ status: 'draft', itemId: FG })).toEqual([b.id])
    })
  })

  describe('workOrders:complete', () => {
    it('backflushes actual and scrap quantities and posts the finished cost', async () => {
      await subBom(backend)
      const wo = await createWo(backend, SUB, '4')
      const mats = wo.materials as Envelope[]
      await backend.setNow(T0 + 120)
      const res = await mcall(backend, 'workOrders:complete', {
        id: wo.id,
        completedAtUtc: T0 + 60,
        producedQty: '3',
        materials: [{ id: mats[0]?.id, consumedQty: '6', scrapQty: '1' }],
      })
      expect(res).toEqual({
        ok: true,
        workOrder: {
          ...wo,
          status: 'completed',
          producedQty: '3.0000',
          materialCost: '4600.0000',
          labourCost: '150.0000',
          overheadCost: '30.0000',
          scrapCost: '100.0000',
          totalCost: '4780.0000',
          unitCost: '1593.3333',
          completedAtUtc: T0 + 60,
          updatedAt: T0 + 120,
          materials: [
            {
              ...mats[0],
              consumedQty: '6.0000',
              scrapQty: '1.0000',
              unitCost: '100.0000',
              consumedCost: '600.0000',
              scrapCost: '100.0000',
            },
            {
              ...mats[1],
              consumedQty: '2.0000',
              scrapQty: '0.0000',
              unitCost: '2000.0000',
              consumedCost: '4000.0000',
              scrapCost: '0.0000',
            },
          ],
        },
      })
      expect(await movementsOf(backend, wo.id as string)).toEqual([
        [PLAIN, 'work_order', '0.0000', '7.0000', '100.0000'],
        [P2, 'work_order', '0.0000', '2.0000', '2000.0000'],
        [SUB, 'work_order', '3.0000', '0.0000', '1593.3333'],
      ])
      expect(await stockQty(backend, PLAIN)).toBe('93.0000')
      expect(await stockQty(backend, P2)).toBe('8.0000')
      expect(await stockQty(backend, SUB)).toBe('3.0000')
      expect(await avgCost(backend, SUB)).toBe('1593.3333')
      expect(await sortedLines(backend, wo.id as string, 'work_order')).toEqual([
        ['1300', '4779.9999', '0.0000'],
        ['1300', '0.0000', '4700.0000'],
        ['5160', '0.0000', '150.0000'],
        ['5170', '0.0000', '30.0000'],
        ['5180', '100.0001', '0.0000'],
      ])
      const entry = await backend.sql<{ ts_utc: number; memo: string }>(
        "SELECT ts_utc, memo FROM journal_entries WHERE ref_type = 'work_order' AND ref_id = ?",
        [wo.id]
      )
      expect(entry).toEqual([{ ts_utc: T0 + 60, memo: 'Work order WO-001/2027' }])
      expect(
        await backend.sql(
          "SELECT code, name, type FROM chart_of_accounts WHERE code IN ('5160','5170','5180') ORDER BY code"
        )
      ).toEqual([
        { code: '5160', name: 'Biaya Tenaga Kerja Produksi Diserap', type: 'expense' },
        { code: '5170', name: 'Biaya Overhead Pabrik Diserap', type: 'expense' },
        { code: '5180', name: 'Beban Sisa Produksi', type: 'expense' },
      ])
      const card = await mok(backend, 'inventory:getStockCard', { itemId: SUB, warehouseId: WH })
      expect((card.card as { rows: Envelope[] }).rows[0]).toMatchObject({
        refType: 'work_order',
        refId: wo.id,
        linkType: 'work_order',
        linkId: wo.id,
        documentNumber: 'WO-001/2027',
      })
      const audit = await backend.sql<{ action: string }>(
        "SELECT action FROM audit_log WHERE entity = 'work_order' AND entity_id = ? ORDER BY rowid",
        [wo.id]
      )
      expect(audit.map((a) => a.action)).toEqual(['create', 'post'])
    })

    it('moves nothing for a line with nothing used', async () => {
      await subBom(backend)
      const wo = await createWo(backend, SUB, '2')
      const mats = wo.materials as Envelope[]
      const res = await mok(backend, 'workOrders:complete', {
        id: wo.id,
        completedAtUtc: T0,
        producedQty: '2',
        materials: [{ id: mats[1]?.id, consumedQty: '0', scrapQty: '0' }],
      })
      expect((res.workOrder as { materials: Envelope[] }).materials[1]).toMatchObject({
        itemId: P2,
        consumedQty: '0.0000',
        scrapQty: '0.0000',
        unitCost: '0.0000',
        consumedCost: '0.0000',
        scrapCost: '0.0000',
      })
      expect(res.workOrder).toMatchObject({
        materialCost: '300.0000',
        labourCost: '100.0000',
        overheadCost: '20.0000',
        scrapCost: '0.0000',
        totalCost: '420.0000',
        unitCost: '210.0000',
      })
      expect(await movementsOf(backend, wo.id as string)).toEqual([
        [PLAIN, 'work_order', '0.0000', '3.0000', '100.0000'],
        [SUB, 'work_order', '2.0000', '0.0000', '210.0000'],
      ])
      expect(await stockQty(backend, P2)).toBe('10.0000')
    })

    it('refuses unknown ids, unknown or repeated material lines, short stock, a closed period', async () => {
      await subBom(backend)
      await fgBom(backend)
      const wo = await createWo(backend, SUB, '4')
      const mats = wo.materials as Envelope[]
      const done = { id: wo.id, completedAtUtc: T0, producedQty: '4' }
      await mexpectRefused(
        backend,
        'workOrders:complete',
        { ...done, id: 'ghost' },
        err('NOT_FOUND', 'work_order_not_found: ghost')
      )
      await mexpectRefused(
        backend,
        'workOrders:complete',
        { ...done, materials: [{ id: 'm-ghost', consumedQty: '1', scrapQty: '0' }] },
        err('WORK_ORDER_MATERIAL_UNKNOWN', 'work_order_material_unknown: m-ghost')
      )
      await mexpectRefused(
        backend,
        'workOrders:complete',
        {
          ...done,
          materials: [
            { id: mats[0]?.id, consumedQty: '1', scrapQty: '0' },
            { id: mats[0]?.id, consumedQty: '2', scrapQty: '0' },
          ],
        },
        err('WORK_ORDER_MATERIAL_UNKNOWN', `work_order_material_unknown: ${mats[0]?.id}`)
      )
      await mexpectRefused(
        backend,
        'workOrders:complete',
        { ...done, materials: [{ id: mats[1]?.id, consumedQty: '10', scrapQty: '0.5' }] },
        err('INSUFFICIENT_STOCK', 'insufficient_stock: SKU-P2')
      )
      const fg = await createWo(backend, FG, '1')
      await mexpectRefused(
        backend,
        'workOrders:complete',
        { id: fg.id, completedAtUtc: T0, producedQty: '1' },
        err('INSUFFICIENT_STOCK', 'insufficient_stock: SKU-SUB')
      )
      await closePeriod(backend, '2026-12-31')
      const before = await mstate(backend)
      const closed = await mcall(backend, 'workOrders:complete', {
        ...done,
        completedAtUtc: T0 - 30 * DAY,
      })
      expect({ ok: closed.ok, code: closed.code }).toEqual({ ok: false, code: 'PERIOD_CLOSED' })
      expect(await mstate(backend)).toEqual(before)
      await mok(backend, 'workOrders:complete', done)
      for (const [channel, payload] of [
        ['workOrders:complete', done],
        ['workOrders:update', { id: wo.id, qty: '1' }],
        ['workOrders:delete', { id: wo.id }],
        ['workOrders:explode', { id: wo.id }],
      ] as const) {
        await mexpectRefused(
          backend,
          channel,
          payload,
          err('WORK_ORDER_NOT_DRAFT', `work_order_not_draft: ${wo.id}`)
        )
      }
    })
  })

  describe('workOrders:void', () => {
    it('puts stock and the journal back', async () => {
      await subBom(backend)
      const wo = await createWo(backend, SUB, '4')
      const mats = wo.materials as Envelope[]
      await mok(backend, 'workOrders:complete', {
        id: wo.id,
        completedAtUtc: T0 + 60,
        producedQty: '3',
        materials: [{ id: mats[0]?.id, consumedQty: '6', scrapQty: '1' }],
      })
      await backend.setNow(T0 + 300)
      const res = await mok(backend, 'workOrders:void', { id: wo.id })
      expect(res.workOrder).toMatchObject({
        status: 'void',
        voidedAtUtc: T0 + 300,
        producedQty: '3.0000',
      })
      expect(await movementsOf(backend, wo.id as string)).toEqual([
        [PLAIN, 'work_order', '0.0000', '7.0000', '100.0000'],
        [P2, 'work_order', '0.0000', '2.0000', '2000.0000'],
        [SUB, 'work_order', '3.0000', '0.0000', '1593.3333'],
        [SUB, 'work_order_void', '0.0000', '3.0000', '1593.3333'],
        [PLAIN, 'work_order_void', '7.0000', '0.0000', '100.0000'],
        [P2, 'work_order_void', '2.0000', '0.0000', '2000.0000'],
      ])
      const ts = await backend.sql<{ ts_utc: number }>(
        "SELECT ts_utc FROM stock_movements WHERE ref_type = 'work_order_void' ORDER BY rowid"
      )
      expect(ts.map((r) => r.ts_utc)).toEqual([T0 + 60, T0 + 60, T0 + 60])
      expect(await stockQty(backend, PLAIN)).toBe('100.0000')
      expect(await avgCost(backend, PLAIN)).toBe('100.0000')
      expect(await stockQty(backend, P2)).toBe('10.0000')
      expect(await stockQty(backend, SUB)).toBe('0.0000')
      expect(await netByCode(backend, wo.id as string, ['work_order', 'work_order_void'])).toEqual({
        '1300': '0.0000',
        '5160': '0.0000',
        '5170': '0.0000',
        '5180': '0.0000',
      })
      const reversal = await backend.sql<{ ts_utc: number }>(
        "SELECT ts_utc FROM journal_entries WHERE ref_type = 'work_order_void' AND ref_id = ?",
        [wo.id]
      )
      expect(reversal).toEqual([{ ts_utc: T0 + 60 }])
      const audit = await backend.sql<{ action: string }>(
        "SELECT action FROM audit_log WHERE entity = 'work_order' AND entity_id = ? ORDER BY rowid",
        [wo.id]
      )
      expect(audit.map((a) => a.action)).toEqual(['create', 'post', 'void'])
      await mexpectRefused(
        backend,
        'workOrders:void',
        { id: wo.id },
        err('WORK_ORDER_NOT_COMPLETED', `work_order_not_completed: ${wo.id}`)
      )
    })

    it('refuses a draft, an unknown id, and output that is no longer on hand', async () => {
      await subBom(backend)
      const wo = await createWo(backend, SUB, '2')
      await mexpectRefused(
        backend,
        'workOrders:void',
        { id: wo.id },
        err('WORK_ORDER_NOT_COMPLETED', `work_order_not_completed: ${wo.id}`)
      )
      await mexpectRefused(
        backend,
        'workOrders:void',
        { id: 'ghost' },
        err('NOT_FOUND', 'work_order_not_found: ghost')
      )
      await mok(backend, 'workOrders:complete', { id: wo.id, completedAtUtc: T0, producedQty: '2' })
      await mok(backend, 'inventory:issueStock', { itemId: SUB, warehouseId: WH, qty: '1' })
      await mexpectRefused(
        backend,
        'workOrders:void',
        { id: wo.id },
        err('INSUFFICIENT_STOCK', 'insufficient_stock: SKU-SUB')
      )
    })
  })

  it('refuses a void in a closed period and writes nothing', async () => {
    await subBom(backend)
    const wo = await createWo(backend, SUB, '2')
    await mok(backend, 'workOrders:complete', {
      id: wo.id,
      completedAtUtc: T0 - 30 * DAY,
      producedQty: '2',
    })
    await closePeriod(backend, '2026-12-31')
    const before = await mstate(backend)
    const res = await mcall(backend, 'workOrders:void', { id: wo.id })
    expect({ ok: res.ok, code: res.code }).toEqual({ ok: false, code: 'PERIOD_CLOSED' })
    expect(await mstate(backend)).toEqual(before)
  })

  describe('lots', () => {
    async function seedLots(): Promise<string> {
      await track(backend, LOT, 'batch')
      await track(backend, FGL, 'batch')
      await receive(
        backend,
        LOT,
        '10',
        [
          { lotNo: 'A', qty: '5', expiryDate: '2027-03-01' },
          { lotNo: 'B', qty: '5', expiryDate: '2027-02-01' },
        ],
        WH,
        '1000'
      )
      await mok(backend, 'boms:create', {
        itemId: FGL,
        outputQty: '1',
        labourCost: '0',
        overheadCost: '0',
        lines: [{ componentItemId: LOT, qty: '2' }],
      })
      return (await createWo(backend, FGL, '3')).id as string
    }

    it('takes materials FEFO, receives output lots, traces both, and void restores them', async () => {
      const id = await seedLots()
      const res = await mok(backend, 'workOrders:complete', {
        id,
        completedAtUtc: T0,
        producedQty: '3',
        outputLots: [{ lotNo: 'F1', qty: '3', expiryDate: '2028-01-01' }],
      })
      const wo = res.workOrder as Envelope
      expect(wo).toMatchObject({
        materialCost: '6000.0000',
        totalCost: '6000.0000',
        unitCost: '2000.0000',
        outputLots: [{ lotNo: 'F1', qty: '3.0000' }],
      })
      expect((wo.materials as Envelope[])[0]?.lots).toEqual([
        { lotNo: 'B', qty: '5.0000' },
        { lotNo: 'A', qty: '1.0000' },
      ])
      expect(await lotLevels(backend, LOT)).toEqual([
        ['A', WH, '4.0000'],
        ['B', WH, '0.0000'],
      ])
      expect(await lotLevels(backend, FGL)).toEqual([['F1', WH, '3.0000']])
      const traceB = await mok(backend, 'lots:trace', { lotId: await lotId('B', LOT) })
      const rowsB = traceB.movements as Envelope[]
      expect(rowsB[rowsB.length - 1]).toMatchObject({
        refType: 'work_order',
        refId: id,
        documentNumber: 'WO-001/2027',
        partyType: null,
        partyId: null,
        partyName: null,
        qtyIn: '0.0000',
        qtyOut: '5.0000',
      })
      const traceF = await mok(backend, 'lots:trace', { lotId: await lotId('F1', FGL) })
      expect(traceF.movements).toEqual([
        expect.objectContaining({
          refType: 'work_order',
          documentNumber: 'WO-001/2027',
          qtyIn: '3.0000',
          qtyOut: '0.0000',
        }),
      ])
      await mok(backend, 'workOrders:void', { id })
      expect(await lotLevels(backend, LOT)).toEqual([
        ['A', WH, '5.0000'],
        ['B', WH, '5.0000'],
      ])
      expect(await lotLevels(backend, FGL)).toEqual([['F1', WH, '0.0000']])
      const traceVoid = await mok(backend, 'lots:trace', { lotId: await lotId('B', LOT) })
      const lastVoid = (traceVoid.movements as Envelope[]).at(-1)
      expect(lastVoid).toMatchObject({
        refType: 'work_order_void',
        documentNumber: 'WO-001/2027',
        qtyIn: '5.0000',
      })
    })

    it('refuses missing output lots, an unavailable lot, a lot sum mismatch and missing serials', async () => {
      const id = await seedLots()
      const mats = ((await mok(backend, 'workOrders:get', { id })).workOrder as Envelope)
        .materials as Envelope[]
      const done = { id, completedAtUtc: T0, producedQty: '3' }
      const out = { outputLots: [{ lotNo: 'F1', qty: '3' }] }
      await mexpectRefused(
        backend,
        'workOrders:complete',
        done,
        err('LOTS_REQUIRED', 'lots_required: SKU-FGL')
      )
      await mexpectRefused(
        backend,
        'workOrders:complete',
        {
          ...done,
          ...out,
          materials: [
            { id: mats[0]?.id, consumedQty: '6', scrapQty: '0', lots: [{ lotNo: 'A', qty: '6' }] },
          ],
        },
        err('LOT_INSUFFICIENT', 'lot_insufficient: A')
      )
      await mexpectRefused(
        backend,
        'workOrders:complete',
        {
          ...done,
          ...out,
          materials: [
            { id: mats[0]?.id, consumedQty: '5', scrapQty: '1', lots: [{ lotNo: 'A', qty: '5' }] },
          ],
        },
        err('LOTS_QTY_MISMATCH', 'lots_qty_mismatch: SKU-LOT')
      )
      await mexpectRefused(
        backend,
        'workOrders:complete',
        { ...done, outputLots: [{ lotNo: 'F1', qty: '2' }] },
        err('LOTS_QTY_MISMATCH', 'lots_qty_mismatch: SKU-FGL')
      )
      await track(backend, SER, 'serial')
      await receive(
        backend,
        SER,
        '2',
        [
          { lotNo: 'S1', qty: '1' },
          { lotNo: 'S2', qty: '1' },
        ],
        WH,
        '5000000'
      )
      await mok(backend, 'boms:create', {
        itemId: KIT,
        outputQty: '1',
        labourCost: '0',
        overheadCost: '0',
        lines: [{ componentItemId: SER, qty: '1' }],
      })
      const kit = await createWo(backend, KIT, '1')
      await mexpectRefused(
        backend,
        'workOrders:complete',
        { id: kit.id, completedAtUtc: T0, producedQty: '1' },
        err('SERIALS_REQUIRED', 'serials_required: SKU-SER')
      )
      const kitMat = (kit.materials as Envelope[])[0]?.id
      await mok(backend, 'workOrders:complete', {
        id: kit.id,
        completedAtUtc: T0,
        producedQty: '1',
        materials: [
          { id: kitMat, consumedQty: '1', scrapQty: '0', lots: [{ lotNo: 'S2', qty: '1' }] },
        ],
      })
      expect(await lotLevels(backend, SER)).toEqual([
        ['S1', WH, '1.0000'],
        ['S2', WH, '0.0000'],
      ])
    })
  })

  describe('workOrders:explode', () => {
    it('creates child work orders for real shortfalls, recursively and only once', async () => {
      await subBom(backend)
      await fgBom(backend)
      await mok(backend, 'boms:create', {
        itemId: P2,
        outputQty: '1',
        labourCost: '0',
        overheadCost: '0',
        lines: [{ componentItemId: PLAIN, qty: '1' }],
      })
      await receive(backend, SUB, '1', undefined, WH, '1210')
      await mok(backend, 'inventory:issueStock', { itemId: P2, warehouseId: WH, qty: '10' })
      const a = await createWo(backend, FG, '1')
      const b = await createWo(backend, FG, '4', { dueAtUtc: T0 + 5 * DAY })
      const res = await mok(backend, 'workOrders:explode', { id: b.id })
      const created = res.createdIds as string[]
      expect(created).toHaveLength(2)
      const [cId, dId] = created as [string, string]
      expect(res.workOrder).toMatchObject({ id: b.id, childIds: [cId] })
      const c = (await mok(backend, 'workOrders:get', { id: cId })).workOrder as Envelope
      expect(c).toMatchObject({
        documentNumber: 'WO-003/2027',
        status: 'draft',
        itemId: SUB,
        warehouseId: WH,
        qty: '4.0000',
        issuedAtUtc: T0,
        dueAtUtc: T0 + 5 * DAY,
        parentWorkOrderId: b.id,
        note: null,
        childIds: [dId],
        materials: [
          { itemId: PLAIN, requiredQty: '6.0000' },
          { itemId: P2, requiredQty: '2.0000' },
        ],
      })
      const d = (await mok(backend, 'workOrders:get', { id: dId })).workOrder as Envelope
      expect(d).toMatchObject({
        documentNumber: 'WO-004/2027',
        itemId: P2,
        qty: '2.0000',
        parentWorkOrderId: cId,
        childIds: [],
        materials: [{ itemId: PLAIN, requiredQty: '2.0000' }],
      })
      expect(await mok(backend, 'workOrders:explode', { id: b.id })).toMatchObject({
        createdIds: [],
      })
      expect(await mok(backend, 'workOrders:explode', { id: cId })).toMatchObject({
        createdIds: [],
      })
      const audit = await backend.sql<{ entity_id: string }>(
        "SELECT entity_id FROM audit_log WHERE entity = 'work_order' AND action = 'create' ORDER BY rowid"
      )
      expect(audit.map((r) => r.entity_id)).toEqual([a.id, b.id, cId, dId])
      await mok(backend, 'workOrders:delete', { id: b.id })
      const orphan = (await mok(backend, 'workOrders:get', { id: cId })).workOrder as Envelope
      expect(orphan.parentWorkOrderId).toBeNull()
      const list = await mok(backend, 'workOrders:list', {})
      expect((list.workOrders as Envelope[]).map((w) => w.id)).toEqual([dId, cId, a.id])
      await mexpectRefused(
        backend,
        'workOrders:explode',
        { id: 'ghost' },
        err('NOT_FOUND', 'work_order_not_found: ghost')
      )
    })
  })

  describe('notifications:list', () => {
    it('raises draft work orders past their due date right after expiringLots', async () => {
      await subBom(backend)
      await track(backend, LOT, 'batch')
      await receive(backend, LOT, '1', [{ lotNo: 'E1', qty: '1', expiryDate: '2027-01-20' }])
      const late = await createWo(backend, SUB, '1', { dueAtUtc: T0 - 2 * DAY })
      await createWo(backend, SUB, '2', { dueAtUtc: T0 + DAY })
      const done = await createWo(backend, SUB, '1', { dueAtUtc: T0 - 3 * DAY })
      await mok(backend, 'workOrders:complete', {
        id: done.id,
        completedAtUtc: T0,
        producedQty: '1',
      })
      const later = await createWo(backend, SUB, '3', { dueAtUtc: T0 - 5 * DAY - 60 })
      const res = await mok(backend, 'notifications:list', {}, STAFF_WINDOW)
      const list = res.notifications as Envelope[]
      const kinds = list.map((n) => n.kind)
      expect(kinds.indexOf('expiringLots')).toBeGreaterThanOrEqual(0)
      expect(kinds.indexOf('workOrdersOverdue')).toBe(kinds.indexOf('expiringLots') + 1)
      expect(list.find((n) => n.kind === 'workOrdersOverdue')).toEqual({
        kind: 'workOrdersOverdue',
        severity: 'warning',
        count: 2,
        total: null,
        entries: [
          {
            id: later.id,
            refType: 'work_order',
            label: 'WO-004/2027',
            sublabel: 'Sampul (SKU-SUB)',
            amount: null,
            dateUtc: T0 - 5 * DAY - 60,
            days: 5,
            qty: '3.0000',
          },
          {
            id: late.id,
            refType: 'work_order',
            label: 'WO-001/2027',
            sublabel: 'Sampul (SKU-SUB)',
            amount: null,
            dateUtc: T0 - 2 * DAY,
            days: 2,
            qty: '1.0000',
          },
        ],
      })
    })

    it('raises nothing when no draft is overdue', async () => {
      await subBom(backend)
      await createWo(backend, SUB, '1', { dueAtUtc: T0 + DAY })
      await createWo(backend, SUB, '1')
      const res = await mok(backend, 'notifications:list', {})
      expect((res.notifications as Envelope[]).map((n) => n.kind)).not.toContain(
        'workOrdersOverdue'
      )
    })
  })

  it('validates the payloads', async () => {
    const create = { itemId: SUB, warehouseId: WH, qty: '1', issuedAtUtc: T0 }
    await mexpectInvalid(backend, 'workOrders:create', [
      { ...create, itemId: '' },
      { ...create, warehouseId: '' },
      { ...create, qty: '0' },
      { ...create, qty: '-1' },
      { ...create, issuedAtUtc: -1 },
      { ...create, issuedAtUtc: 1.5 },
      { ...create, dueAtUtc: 'soon' },
      { ...create, note: 'x'.repeat(501) },
      { itemId: SUB, warehouseId: WH, qty: '1' },
    ])
    await mexpectInvalid(backend, 'workOrders:update', [
      { qty: '1' },
      { id: '' },
      { id: 'x', qty: '0' },
      { id: 'x', labourCostPerUnit: '-1' },
      { id: 'x', materials: [] },
      {
        id: 'x',
        materials: Array.from({ length: 201 }, () => ({ itemId: PLAIN, requiredQty: '1' })),
      },
      { id: 'x', materials: [{ itemId: PLAIN, requiredQty: '0' }] },
    ])
    const done = { id: 'x', completedAtUtc: T0, producedQty: '1' }
    await mexpectInvalid(backend, 'workOrders:complete', [
      { ...done, id: '' },
      { ...done, producedQty: '0' },
      { ...done, completedAtUtc: -1 },
      { id: 'x', producedQty: '1' },
      { ...done, materials: [{ id: 'm', consumedQty: '-1', scrapQty: '0' }] },
      { ...done, materials: [{ id: 'm', consumedQty: '1', scrapQty: 'x' }] },
      { ...done, materials: [{ id: '', consumedQty: '1', scrapQty: '0' }] },
      {
        ...done,
        materials: Array.from({ length: 201 }, () => ({
          id: 'm',
          consumedQty: '1',
          scrapQty: '0',
        })),
      },
      { ...done, outputLots: [{ lotNo: 'bad lot', qty: '1' }] },
      { ...done, outputLots: [{ lotNo: 'A', qty: '0' }] },
    ])
    await mexpectInvalid(backend, 'workOrders:list', [
      { status: 'open' },
      { itemId: '' },
      { warehouseId: '' },
    ])
    for (const channel of [
      'workOrders:get',
      'workOrders:delete',
      'workOrders:explode',
      'workOrders:void',
    ]) {
      await mexpectInvalid(backend, channel, [{}, { id: '' }])
    }
  })
})
