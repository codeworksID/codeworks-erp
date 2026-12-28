/**
 * Parity — bills of materials (plan manufacturing).
 *
 * Covered, on both backends:
 *   - boms:create / get / list / update / delete, exact shapes, 4-dp
 *     decimals, the `made` flag of a line, audit rows;
 *   - refusals: unknown or service item, a second BOM for an item, unknown,
 *     service or duplicate components, the item itself, a cycle through
 *     another BOM, more than 20 levels, deleting a BOM a work order uses;
 *   - boms:explode: multi-level requirements and the cost roll-up
 *     (bought parts at the warehouse average, made parts rolled up with
 *     their labour and overhead), an inactive BOM;
 *   - payload validation, the sign-in gate on all 16 channels, staff access.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import {
  createWo,
  FG,
  fgBom,
  MFG_CHANNELS,
  mcall,
  mexpectInvalid,
  mexpectRefused,
  mok,
  SUB,
  seedMfg,
  subBom,
} from './mfg-kit'
import { insertItemRow } from './sales-kit'
import { err, GUEST_WINDOW, P2, PLAIN, SVC, unauthenticated, WH, WH2 } from './stock-kit'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

describe.each(BACKENDS)('bills of materials ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    await signInBoth(backend)
    await seedMfg(backend)
  })

  afterEach(async () => {
    await backend.stop()
  })

  const fgPayload = (over: Record<string, unknown> = {}) => ({
    itemId: FG,
    outputQty: '1',
    labourCost: '500',
    overheadCost: '250',
    lines: [
      { componentItemId: SUB, qty: '1' },
      { componentItemId: PLAIN, qty: '10' },
    ],
    ...over,
  })

  describe('create, get, list, update, delete', () => {
    it('creates a BOM and returns it with 4-dp values and the made flag', async () => {
      const subId = await subBom(backend)
      const res = await mcall(backend, 'boms:create', { ...fgPayload(), note: 'Buku tulis' })
      expect(res.ok).toBe(true)
      const bom = res.bom as Envelope
      const lines = bom.lines as Envelope[]
      expect(bom).toEqual({
        id: bom.id,
        itemId: FG,
        sku: 'SKU-FG',
        itemName: 'Buku',
        uom: 'pcs',
        outputQty: '1.0000',
        labourCost: '500.0000',
        overheadCost: '250.0000',
        isActive: true,
        note: 'Buku tulis',
        createdAt: T0,
        updatedAt: T0,
        lines: [
          {
            id: lines[0]?.id,
            componentItemId: SUB,
            sku: 'SKU-SUB',
            itemName: 'Sampul',
            uom: 'pcs',
            qty: '1.0000',
            note: null,
            made: true,
          },
          {
            id: lines[1]?.id,
            componentItemId: PLAIN,
            sku: 'SKU-PLN',
            itemName: 'Kertas',
            uom: 'pcs',
            qty: '10.0000',
            note: null,
            made: false,
          },
        ],
      })
      expect(await mcall(backend, 'boms:get', { id: bom.id })).toEqual({ ok: true, bom })
      expect(await mcall(backend, 'boms:list', {})).toEqual({
        ok: true,
        boms: [
          {
            id: bom.id,
            itemId: FG,
            sku: 'SKU-FG',
            itemName: 'Buku',
            uom: 'pcs',
            outputQty: '1.0000',
            labourCost: '500.0000',
            overheadCost: '250.0000',
            isActive: true,
            lineCount: 2,
          },
          {
            id: subId,
            itemId: SUB,
            sku: 'SKU-SUB',
            itemName: 'Sampul',
            uom: 'pcs',
            outputQty: '2.0000',
            labourCost: '50.0000',
            overheadCost: '10.0000',
            isActive: true,
            lineCount: 2,
          },
        ],
      })
      const audit = await backend.sql<{ entity_id: string; action: string }>(
        "SELECT entity_id, action FROM audit_log WHERE entity = 'bom' ORDER BY rowid"
      )
      expect(audit).toEqual([
        { entity_id: subId, action: 'create' },
        { entity_id: bom.id, action: 'create' },
      ])
    })

    it('updates header and lines, filters inactive BOMs, and deletes', async () => {
      const subId = await subBom(backend)
      const fgId = await fgBom(backend)
      await backend.setNow(T0 + 60)
      const res = await mcall(backend, 'boms:update', {
        id: subId,
        outputQty: '4',
        labourCost: '0',
        overheadCost: '7.5',
        isActive: false,
        note: 'v2',
        lines: [{ componentItemId: P2, qty: '2.5' }],
      })
      expect(res.ok).toBe(true)
      expect(res.bom).toMatchObject({
        id: subId,
        outputQty: '4.0000',
        labourCost: '0.0000',
        overheadCost: '7.5000',
        isActive: false,
        note: 'v2',
        createdAt: T0,
        updatedAt: T0 + 60,
        lines: [{ componentItemId: P2, qty: '2.5000', made: false }],
      })
      const kept = await mok(backend, 'boms:update', {
        id: subId,
        outputQty: '4',
        labourCost: '0',
        overheadCost: '7.5',
        lines: [{ componentItemId: P2, qty: '2.5' }],
      })
      expect(kept.bom).toMatchObject({ isActive: false, note: 'v2' })
      const cleared = await mok(backend, 'boms:update', {
        id: subId,
        outputQty: '4',
        labourCost: '0',
        overheadCost: '7.5',
        note: null,
        lines: [{ componentItemId: P2, qty: '2.5' }],
      })
      expect(cleared.bom).toMatchObject({ isActive: false, note: null })
      expect(
        await backend.sql('SELECT COUNT(*) AS n FROM bom_lines WHERE bom_id = ?', [subId])
      ).toEqual([{ n: 1 }])
      const active = await mcall(backend, 'boms:list', {})
      expect((active.boms as Envelope[]).map((b) => b.sku)).toEqual(['SKU-FG'])
      const all = await mcall(backend, 'boms:list', { includeInactive: true })
      expect((all.boms as Envelope[]).map((b) => [b.sku, b.isActive])).toEqual([
        ['SKU-FG', true],
        ['SKU-SUB', false],
      ])
      const byItem = await mcall(backend, 'boms:list', { itemId: SUB, includeInactive: true })
      expect((byItem.boms as Envelope[]).map((b) => b.id)).toEqual([subId])
      const fg = await mcall(backend, 'boms:get', { id: fgId })
      expect((fg.bom as { lines: Envelope[] }).lines[0]?.made).toBe(false)
      expect(await mcall(backend, 'boms:delete', { id: subId })).toEqual({ ok: true })
      expect(
        await backend.sql('SELECT COUNT(*) AS n FROM bom_lines WHERE bom_id = ?', [subId])
      ).toEqual([{ n: 0 }])
      expect(await mcall(backend, 'boms:get', { id: subId })).toEqual(
        err('NOT_FOUND', `bom_not_found: ${subId}`)
      )
      const audit = await backend.sql<{ action: string }>(
        "SELECT action FROM audit_log WHERE entity = 'bom' AND entity_id = ? ORDER BY rowid",
        [subId]
      )
      expect(audit.map((a) => a.action)).toEqual(['create', 'update', 'update', 'update', 'delete'])
    })
  })

  describe('refusals', () => {
    it('refuses unknown or service items, a second BOM, and bad components', async () => {
      await subBom(backend)
      await mexpectRefused(
        backend,
        'boms:create',
        fgPayload({ itemId: 'ghost' }),
        err('NOT_FOUND', 'item_not_found: ghost')
      )
      await mexpectRefused(
        backend,
        'boms:create',
        fgPayload({ itemId: SVC }),
        err('BOM_NOT_STOCK', 'bom_not_stock: SVC-FRT')
      )
      await mexpectRefused(
        backend,
        'boms:create',
        fgPayload({ itemId: SUB }),
        err('BOM_EXISTS', 'bom_exists: SKU-SUB')
      )
      await mexpectRefused(
        backend,
        'boms:create',
        fgPayload({ lines: [{ componentItemId: 'ghost', qty: '1' }] }),
        err('NOT_FOUND', 'item_not_found: ghost')
      )
      await mexpectRefused(
        backend,
        'boms:create',
        fgPayload({ lines: [{ componentItemId: SVC, qty: '1' }] }),
        err('BOM_NOT_STOCK', 'bom_not_stock: SVC-FRT')
      )
      await mexpectRefused(
        backend,
        'boms:create',
        fgPayload({
          lines: [
            { componentItemId: PLAIN, qty: '1' },
            { componentItemId: PLAIN, qty: '2' },
          ],
        }),
        err('BOM_DUPLICATE', 'bom_duplicate: SKU-PLN')
      )
      await mexpectRefused(
        backend,
        'boms:create',
        fgPayload({ lines: [{ componentItemId: FG, qty: '1' }] }),
        err('BOM_CYCLE', 'bom_cycle: SKU-FG')
      )
      await backend.exec('UPDATE items SET deleted_at = ? WHERE id = ?', [T0, P2])
      await mexpectRefused(
        backend,
        'boms:create',
        fgPayload({ lines: [{ componentItemId: P2, qty: '1' }] }),
        err('NOT_FOUND', `item_not_found: ${P2}`)
      )
    })

    it('refuses a cycle through another BOM, on create and on update, even when inactive', async () => {
      const subId = await subBom(backend)
      const fgId = await fgBom(backend)
      await mexpectRefused(
        backend,
        'boms:update',
        {
          id: subId,
          outputQty: '1',
          labourCost: '0',
          overheadCost: '0',
          lines: [{ componentItemId: FG, qty: '1' }],
        },
        err('BOM_CYCLE', 'bom_cycle: SKU-FG')
      )
      await mok(backend, 'boms:update', {
        id: subId,
        outputQty: '2',
        labourCost: '50',
        overheadCost: '10',
        isActive: false,
        lines: [{ componentItemId: PLAIN, qty: '3' }],
      })
      await insertItemRow(backend, { id: 'it-x', sku: 'SKU-X', name: 'X' })
      await mok(backend, 'boms:create', {
        itemId: 'it-x',
        outputQty: '1',
        labourCost: '0',
        overheadCost: '0',
        lines: [{ componentItemId: FG, qty: '1' }],
      })
      await mok(backend, 'boms:update', {
        id: fgId,
        outputQty: '1',
        labourCost: '500',
        overheadCost: '250',
        isActive: false,
        lines: [
          { componentItemId: SUB, qty: '1' },
          { componentItemId: PLAIN, qty: '10' },
        ],
      })
      await mexpectRefused(
        backend,
        'boms:update',
        {
          id: subId,
          outputQty: '1',
          labourCost: '0',
          overheadCost: '0',
          lines: [{ componentItemId: 'it-x', qty: '1' }],
        },
        err('BOM_CYCLE', 'bom_cycle: SKU-X')
      )
      await mexpectRefused(
        backend,
        'boms:update',
        {
          id: 'ghost',
          outputQty: '1',
          labourCost: '0',
          overheadCost: '0',
          lines: [{ componentItemId: PLAIN, qty: '1' }],
        },
        err('NOT_FOUND', 'bom_not_found: ghost')
      )
    })

    it('allows 20 levels below an item and refuses 21', async () => {
      for (let i = 0; i <= 21; i += 1) {
        await insertItemRow(backend, {
          id: `it-d${i}`,
          sku: `SKU-D${String(i).padStart(2, '0')}`,
          name: `D${i}`,
        })
      }
      for (let i = 20; i >= 1; i -= 1) {
        await mok(backend, 'boms:create', {
          itemId: `it-d${i}`,
          outputQty: '1',
          labourCost: '0',
          overheadCost: '0',
          lines: [{ componentItemId: `it-d${i + 1}`, qty: '1' }],
        })
      }
      await mexpectRefused(
        backend,
        'boms:create',
        {
          itemId: 'it-d0',
          outputQty: '1',
          labourCost: '0',
          overheadCost: '0',
          lines: [{ componentItemId: 'it-d1', qty: '1' }],
        },
        err('BOM_TOO_DEEP', 'bom_too_deep: SKU-D00')
      )
    })

    it('counts levels above an item too: a chain can never pass 20 levels', async () => {
      for (let i = 0; i <= 21; i += 1) {
        await insertItemRow(backend, {
          id: `it-d${i}`,
          sku: `SKU-D${String(i).padStart(2, '0')}`,
          name: `D${i}`,
        })
      }
      for (let i = 0; i <= 19; i += 1) {
        await mok(backend, 'boms:create', {
          itemId: `it-d${i}`,
          outputQty: '1',
          labourCost: '0',
          overheadCost: '0',
          lines: [{ componentItemId: `it-d${i + 1}`, qty: '1' }],
        })
      }
      const d10 = await mok(backend, 'boms:list', { itemId: 'it-d10' })
      const d10Id = (d10.boms as Envelope[])[0]?.id
      await mok(backend, 'boms:update', {
        id: d10Id,
        outputQty: '1',
        labourCost: '0',
        overheadCost: '0',
        isActive: false,
        lines: [{ componentItemId: 'it-d11', qty: '1' }],
      })
      await mexpectRefused(
        backend,
        'boms:create',
        {
          itemId: 'it-d20',
          outputQty: '1',
          labourCost: '0',
          overheadCost: '0',
          lines: [{ componentItemId: 'it-d21', qty: '1' }],
        },
        err('BOM_TOO_DEEP', 'bom_too_deep: SKU-D20')
      )
    })

    it('refuses to delete a BOM a work order uses, and unknown ids', async () => {
      const subId = await subBom(backend)
      await createWo(backend, SUB, '2')
      await mexpectRefused(
        backend,
        'boms:delete',
        { id: subId },
        err('BOM_IN_USE', `bom_in_use: ${subId}`)
      )
      await mexpectRefused(
        backend,
        'boms:delete',
        { id: 'ghost' },
        err('NOT_FOUND', 'bom_not_found: ghost')
      )
    })
  })

  describe('boms:explode', () => {
    it('explodes every level and rolls up the cost', async () => {
      await subBom(backend)
      await fgBom(backend)
      expect(await mcall(backend, 'boms:explode', { itemId: FG, qty: '4' })).toEqual({
        ok: true,
        itemId: FG,
        sku: 'SKU-FG',
        itemName: 'Buku',
        qty: '4.0000',
        warehouseId: WH,
        lines: [
          {
            level: 1,
            itemId: SUB,
            sku: 'SKU-SUB',
            itemName: 'Sampul',
            uom: 'pcs',
            qty: '4.0000',
            made: true,
            onHand: '0.0000',
            unitCost: '1210.0000',
            cost: '4840.0000',
          },
          {
            level: 2,
            itemId: PLAIN,
            sku: 'SKU-PLN',
            itemName: 'Kertas',
            uom: 'pcs',
            qty: '6.0000',
            made: false,
            onHand: '100.0000',
            unitCost: '100.0000',
            cost: '600.0000',
          },
          {
            level: 2,
            itemId: P2,
            sku: 'SKU-P2',
            itemName: 'Tinta',
            uom: 'pcs',
            qty: '2.0000',
            made: false,
            onHand: '10.0000',
            unitCost: '2000.0000',
            cost: '4000.0000',
          },
          {
            level: 1,
            itemId: PLAIN,
            sku: 'SKU-PLN',
            itemName: 'Kertas',
            uom: 'pcs',
            qty: '40.0000',
            made: false,
            onHand: '100.0000',
            unitCost: '100.0000',
            cost: '4000.0000',
          },
        ],
        materialCost: '8840.0000',
        labourCost: '2000.0000',
        overheadCost: '1000.0000',
        totalCost: '11840.0000',
        unitCost: '2960.0000',
      })
    })

    it('uses the given warehouse, treats an inactive sub-BOM as bought, and refuses no BOM', async () => {
      const subId = await subBom(backend)
      await fgBom(backend)
      await mok(backend, 'boms:update', {
        id: subId,
        outputQty: '2',
        labourCost: '50',
        overheadCost: '10',
        isActive: false,
        lines: [
          { componentItemId: PLAIN, qty: '3' },
          { componentItemId: P2, qty: '1' },
        ],
      })
      const res = await mcall(backend, 'boms:explode', { itemId: FG, qty: '1', warehouseId: WH2 })
      expect(res).toMatchObject({
        ok: true,
        warehouseId: WH2,
        lines: [
          { level: 1, itemId: SUB, made: false, qty: '1.0000', onHand: '0.0000', cost: '0.0000' },
          { level: 1, itemId: PLAIN, made: false, qty: '10.0000', unitCost: '0.0000' },
        ],
        materialCost: '0.0000',
        totalCost: '750.0000',
        unitCost: '750.0000',
      })
      await mexpectRefused(
        backend,
        'boms:explode',
        { itemId: SUB, qty: '1' },
        err('NO_ACTIVE_BOM', 'no_active_bom: SKU-SUB')
      )
      await mexpectRefused(
        backend,
        'boms:explode',
        { itemId: 'ghost', qty: '1' },
        err('NOT_FOUND', 'item_not_found: ghost')
      )
      await mexpectRefused(
        backend,
        'boms:explode',
        { itemId: FG, qty: '1', warehouseId: 'ghost' },
        err('NOT_FOUND', 'warehouse_not_found: ghost')
      )
    })
  })

  describe('access', () => {
    it('answers UNAUTHENTICATED on all 16 channels when signed out', async () => {
      for (const channel of MFG_CHANNELS) {
        expect(await mcall(backend, channel, {}, GUEST_WINDOW), channel).toEqual(
          unauthenticated(channel)
        )
      }
    })

    it('lets a staff user read and write', async () => {
      await mok(
        backend,
        'boms:create',
        fgPayload({ lines: [{ componentItemId: PLAIN, qty: '1' }] }),
        STAFF_WINDOW
      )
      const list = await mok(backend, 'boms:list', {}, STAFF_WINDOW)
      expect((list.boms as Envelope[]).map((b) => b.sku)).toEqual(['SKU-FG'])
      const wos = await mok(backend, 'workOrders:list', {}, STAFF_WINDOW)
      expect(wos.workOrders).toEqual([])
    })
  })

  it('validates the payloads', async () => {
    const line = { componentItemId: PLAIN, qty: '1' }
    await mexpectInvalid(backend, 'boms:create', [
      fgPayload({ itemId: '' }),
      fgPayload({ outputQty: '0' }),
      fgPayload({ outputQty: 'abc' }),
      fgPayload({ labourCost: '-1' }),
      fgPayload({ overheadCost: '-0.5' }),
      fgPayload({ isActive: 'yes' }),
      fgPayload({ note: 'x'.repeat(501) }),
      fgPayload({ lines: [] }),
      fgPayload({ lines: Array.from({ length: 201 }, () => line) }),
      fgPayload({ lines: [{ ...line, qty: '0' }] }),
      fgPayload({ lines: [{ ...line, componentItemId: '' }] }),
      fgPayload({ lines: [{ ...line, note: 'x'.repeat(201) }] }),
      { outputQty: '1', labourCost: '0', overheadCost: '0', lines: [line] },
    ])
    await mexpectInvalid(backend, 'boms:update', [
      { outputQty: '1', labourCost: '0', overheadCost: '0', lines: [line] },
      { id: '', outputQty: '1', labourCost: '0', overheadCost: '0', lines: [line] },
      { id: 'x', outputQty: '1', labourCost: '0', overheadCost: '0', lines: [] },
    ])
    await mexpectInvalid(backend, 'boms:list', [{ itemId: '' }, { includeInactive: 1 }])
    for (const channel of ['boms:get', 'boms:delete']) {
      await mexpectInvalid(backend, channel, [{}, { id: '' }])
    }
    await mexpectInvalid(backend, 'boms:explode', [
      { itemId: FG },
      { itemId: FG, qty: '0' },
      { itemId: '', qty: '1' },
      { itemId: FG, qty: '1', warehouseId: '' },
    ])
  })
})
