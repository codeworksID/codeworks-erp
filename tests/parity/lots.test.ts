/**
 * Parity — batch / lot / serial tracking on items and on the immediate
 * stock channels (plan stock-tracking).
 *
 * Covered, on both backends:
 *   - lots:getItemSettings / lots:setItemSettings: defaults, round trip,
 *     refusals (unknown item, service item, unknown supplier, tracking
 *     change while stock is on hand) and payload validation;
 *   - inventory:receiveStock with lots: lot rows, dates, lot levels equal
 *     stock levels, movement lot rows; LOTS_REQUIRED, LOTS_QTY_MISMATCH,
 *     LOTS_DUPLICATE, LOTS_NOT_TRACKED, LOT_DATE_MISMATCH, SERIAL_QTY,
 *     SERIAL_IN_STOCK, each writing nothing;
 *   - inventory:issueStock: FEFO when no lots are given (expired lots are
 *     picked first: warn-only), explicit lots, LOT_NOT_FOUND,
 *     LOT_INSUFFICIENT, SERIALS_REQUIRED;
 *   - lots:suggest, lots:list (filters, status, empty lots), lots:get;
 *   - notifications:list expiredLots / expiringLots, right after lowStock;
 *   - payload validation and the sign-in gate on all 20 new channels.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ADMIN_WINDOW, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import {
  ALL_CHANNELS,
  call,
  err,
  expectInvalid,
  expectRefused,
  GUEST_WINDOW,
  LOT,
  lotLevels,
  movementLots,
  ok,
  PLAIN,
  receive,
  SER,
  SUP,
  SVC,
  seedStock,
  state,
  stockQty,
  track,
  unauthenticated,
  WH,
  WH2,
} from './stock-kit'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

/** A0 expired, A2 expiring in 10 days, A1 fine, A3 without expiry. */
const BATCH = [
  { lotNo: 'A1', qty: '5', expiryDate: '2027-03-01', mfgDate: '2026-12-01' },
  { lotNo: 'A2', qty: '3', expiryDate: '2027-01-25' },
  { lotNo: 'A3', qty: '4' },
  { lotNo: 'A0', qty: '1', expiryDate: '2027-01-10' },
]

describe.each(BACKENDS)('lot tracking ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    await signInBoth(backend)
    await seedStock(backend)
  })

  afterEach(async () => {
    await backend.stop()
  })

  async function lotId(lotNo: string, itemId = LOT): Promise<string> {
    const rows = await backend.sql<{ id: string }>(
      'SELECT id FROM stock_lots WHERE item_id = ? AND lot_no = ?',
      [itemId, lotNo]
    )
    const id = rows[0]?.id
    if (!id) throw new Error(`no lot ${lotNo}`)
    return id
  }

  async function seedBatch(): Promise<void> {
    await track(backend, LOT, 'batch')
    await receive(backend, LOT, '13', BATCH)
  }

  describe('lots:getItemSettings / lots:setItemSettings', () => {
    it('defaults to untracked and round-trips every field', async () => {
      expect(await call(backend, 'lots:getItemSettings', { itemId: LOT })).toEqual({
        ok: true,
        settings: { itemId: LOT, tracking: 'none', preferredSupplierId: null, weightKg: null },
      })
      const set = await call(backend, 'lots:setItemSettings', {
        itemId: LOT,
        tracking: 'batch',
        preferredSupplierId: SUP,
        weightKg: '2.5',
      })
      const settings = {
        itemId: LOT,
        tracking: 'batch',
        preferredSupplierId: SUP,
        weightKg: '2.5000',
      }
      expect(set).toEqual({ ok: true, settings })
      expect(await call(backend, 'lots:getItemSettings', { itemId: LOT })).toEqual({
        ok: true,
        settings,
      })
      const audit = await backend.sql<{ entity_id: string; action: string }>(
        "SELECT entity_id, action FROM audit_log WHERE entity = 'item_stock_settings' ORDER BY rowid"
      )
      expect(audit).toEqual([{ entity_id: LOT, action: 'update' }])
    })

    it('refuses settings that do not fit the item and writes nothing', async () => {
      const base = { tracking: 'batch', preferredSupplierId: null, weightKg: null }
      await expectRefused(
        backend,
        'lots:setItemSettings',
        { ...base, itemId: 'ghost' },
        err('NOT_FOUND', 'item_not_found: ghost')
      )
      await expectRefused(
        backend,
        'lots:setItemSettings',
        { ...base, itemId: SVC },
        err('TRACKING_NOT_STOCK', 'tracking_not_stock: SVC-FRT')
      )
      await expectRefused(
        backend,
        'lots:setItemSettings',
        { ...base, itemId: LOT, preferredSupplierId: 'ghost' },
        err('NOT_FOUND', 'supplier_not_found: ghost')
      )
      expect(await call(backend, 'lots:getItemSettings', { itemId: 'ghost' })).toEqual(
        err('NOT_FOUND', 'item_not_found: ghost')
      )
    })

    it('locks the tracking mode while the item has stock, but other fields stay editable', async () => {
      await receive(backend, PLAIN, '5')
      await expectRefused(
        backend,
        'lots:setItemSettings',
        { itemId: PLAIN, tracking: 'batch', preferredSupplierId: null, weightKg: null },
        err('TRACKING_LOCKED', 'tracking_locked: SKU-PLN')
      )
      expect(
        await call(backend, 'lots:setItemSettings', {
          itemId: PLAIN,
          tracking: 'none',
          preferredSupplierId: SUP,
          weightKg: '1',
        })
      ).toEqual({
        ok: true,
        settings: { itemId: PLAIN, tracking: 'none', preferredSupplierId: SUP, weightKg: '1.0000' },
      })
    })

    it('validates the payload', async () => {
      const good = { itemId: LOT, tracking: 'batch', preferredSupplierId: null, weightKg: null }
      await expectInvalid(backend, 'lots:setItemSettings', [
        { ...good, tracking: 'fifo' },
        { ...good, weightKg: '-1' },
        { ...good, weightKg: 'abc' },
        { tracking: 'batch', preferredSupplierId: null, weightKg: null },
        { ...good, itemId: '' },
      ])
      await expectInvalid(backend, 'lots:getItemSettings', [{}, { itemId: '' }])
    })
  })

  describe('receiving into lots', () => {
    it('writes lots with their dates, lot levels equal to stock, and movement lot rows', async () => {
      await seedBatch()
      expect(await lotLevels(backend, LOT)).toEqual([
        ['A0', WH, '1.0000'],
        ['A1', WH, '5.0000'],
        ['A2', WH, '3.0000'],
        ['A3', WH, '4.0000'],
      ])
      expect(await stockQty(backend, LOT)).toBe('13.0000')
      expect(
        await backend.sql(
          'SELECT lot_no, expiry_date, mfg_date FROM stock_lots WHERE item_id = ? ORDER BY lot_no',
          [LOT]
        )
      ).toEqual([
        { lot_no: 'A0', expiry_date: '2027-01-10', mfg_date: null },
        { lot_no: 'A1', expiry_date: '2027-03-01', mfg_date: '2026-12-01' },
        { lot_no: 'A2', expiry_date: '2027-01-25', mfg_date: null },
        { lot_no: 'A3', expiry_date: null, mfg_date: null },
      ])
      expect(await movementLots(backend, LOT)).toEqual([
        [null, WH, 'A0', '1.0000', '0'],
        [null, WH, 'A1', '5.0000', '0'],
        [null, WH, 'A2', '3.0000', '0'],
        [null, WH, 'A3', '4.0000', '0'],
      ])
    })

    it('adds to an existing lot and fills a missing date, but refuses a different date', async () => {
      await track(backend, LOT, 'batch')
      await receive(backend, LOT, '2', [{ lotNo: 'A3', qty: '2' }])
      await receive(backend, LOT, '1', [{ lotNo: 'A3', qty: '1', expiryDate: '2027-05-05' }])
      await receive(backend, LOT, '1', [{ lotNo: 'A3', qty: '1', expiryDate: '2027-05-05' }])
      await receive(backend, LOT, '1', [{ lotNo: 'A3', qty: '1' }])
      expect(await lotLevels(backend, LOT)).toEqual([['A3', WH, '5.0000']])
      expect(
        await backend.sql('SELECT expiry_date FROM stock_lots WHERE lot_no = ?', ['A3'])
      ).toEqual([{ expiry_date: '2027-05-05' }])
      await expectRefused(
        backend,
        'inventory:receiveStock',
        {
          itemId: LOT,
          warehouseId: WH,
          qty: '1',
          lots: [{ lotNo: 'A3', qty: '1', expiryDate: '2027-06-06' }],
        },
        err('LOT_DATE_MISMATCH', 'lot_date_mismatch: A3')
      )
    })

    it('refuses lots that do not add up and writes nothing', async () => {
      await track(backend, LOT, 'batch')
      await track(backend, SER, 'serial')
      const recv = (itemId: string, qty: string, lots?: unknown[]) => ({
        itemId,
        warehouseId: WH,
        qty,
        unitCost: '1000',
        ...(lots ? { lots } : {}),
      })
      await expectRefused(
        backend,
        'inventory:receiveStock',
        recv(LOT, '2'),
        err('LOTS_REQUIRED', 'lots_required: SKU-LOT')
      )
      await expectRefused(
        backend,
        'inventory:receiveStock',
        recv(LOT, '2', [{ lotNo: 'A1', qty: '1' }]),
        err('LOTS_QTY_MISMATCH', 'lots_qty_mismatch: SKU-LOT')
      )
      await expectRefused(
        backend,
        'inventory:receiveStock',
        recv(LOT, '2', [
          { lotNo: 'A1', qty: '1' },
          { lotNo: 'A1', qty: '1' },
        ]),
        err('LOTS_DUPLICATE', 'lots_duplicate: A1')
      )
      await expectRefused(
        backend,
        'inventory:receiveStock',
        recv(PLAIN, '1', [{ lotNo: 'A1', qty: '1' }]),
        err('LOTS_NOT_TRACKED', 'lots_not_tracked: SKU-PLN')
      )
      await expectRefused(
        backend,
        'inventory:receiveStock',
        recv(SER, '2', [{ lotNo: 'S1', qty: '2' }]),
        err('SERIAL_QTY', 'serial_qty: SKU-SER')
      )
      await receive(backend, SER, '1', [{ lotNo: 'S1', qty: '1' }])
      await expectRefused(
        backend,
        'inventory:receiveStock',
        recv(SER, '1', [{ lotNo: 'S1', qty: '1' }]),
        err('SERIAL_IN_STOCK', 'serial_in_stock: S1')
      )
    })

    it('validates lot entries', async () => {
      await track(backend, LOT, 'batch')
      const recv = (lots: unknown) => ({ itemId: LOT, warehouseId: WH, qty: '1', lots })
      await expectInvalid(backend, 'inventory:receiveStock', [
        recv([{ lotNo: '', qty: '1' }]),
        recv([{ lotNo: 'has space', qty: '1' }]),
        recv([{ lotNo: 'X'.repeat(61), qty: '1' }]),
        recv([{ lotNo: 'A1', qty: '0' }]),
        recv([{ lotNo: 'A1', qty: '1', expiryDate: '2027-13-01' }]),
        recv([{ lotNo: 'A1', qty: '1', expiryDate: '27-01-01' }]),
        recv([{ lotNo: 'A1', qty: '1', mfgDate: '2027/01/01' }]),
        recv(Array.from({ length: 501 }, (_, i) => ({ lotNo: `L${i}`, qty: '1' }))),
      ])
    })
  })

  describe('issuing from lots', () => {
    it('suggests FEFO allocations, expired lots first, then by expiry, undated last', async () => {
      await seedBatch()
      const a = async (lotNo: string, expiryDate: string | null, qty: string) => ({
        lotId: await lotId(lotNo),
        lotNo,
        expiryDate,
        qty,
      })
      expect(
        await call(backend, 'lots:suggest', { itemId: LOT, warehouseId: WH, qty: '6' })
      ).toEqual({
        ok: true,
        allocations: [
          await a('A0', '2027-01-10', '1.0000'),
          await a('A2', '2027-01-25', '3.0000'),
          await a('A1', '2027-03-01', '2.0000'),
        ],
        shortQty: '0.0000',
      })
      expect(
        await call(backend, 'lots:suggest', { itemId: LOT, warehouseId: WH, qty: '20' })
      ).toEqual({
        ok: true,
        allocations: [
          await a('A0', '2027-01-10', '1.0000'),
          await a('A2', '2027-01-25', '3.0000'),
          await a('A1', '2027-03-01', '5.0000'),
          await a('A3', null, '4.0000'),
        ],
        shortQty: '7.0000',
      })
      expect(
        await call(backend, 'lots:suggest', { itemId: LOT, warehouseId: WH2, qty: '1' })
      ).toEqual({ ok: true, allocations: [], shortQty: '1.0000' })
    })

    it('refuses a suggestion for an untracked item or a fractional serial quantity', async () => {
      await track(backend, SER, 'serial')
      expect(
        await call(backend, 'lots:suggest', { itemId: PLAIN, warehouseId: WH, qty: '1' })
      ).toEqual(err('LOTS_NOT_TRACKED', 'lots_not_tracked: SKU-PLN'))
      expect(
        await call(backend, 'lots:suggest', { itemId: SER, warehouseId: WH, qty: '1.5' })
      ).toEqual(err('SERIAL_QTY', 'serial_qty: SKU-SER'))
    })

    it('issues FEFO when no lots are given, and exactly the named lots otherwise', async () => {
      await seedBatch()
      await ok(backend, 'inventory:issueStock', { itemId: LOT, warehouseId: WH, qty: '5' })
      expect(await lotLevels(backend, LOT)).toEqual([
        ['A0', WH, '0.0000'],
        ['A1', WH, '4.0000'],
        ['A2', WH, '0.0000'],
        ['A3', WH, '4.0000'],
      ])
      await ok(backend, 'inventory:issueStock', {
        itemId: LOT,
        warehouseId: WH,
        qty: '2',
        lots: [{ lotNo: 'A3', qty: '2' }],
      })
      expect(await lotLevels(backend, LOT)).toEqual([
        ['A0', WH, '0.0000'],
        ['A1', WH, '4.0000'],
        ['A2', WH, '0.0000'],
        ['A3', WH, '2.0000'],
      ])
      expect(await stockQty(backend, LOT)).toBe('6.0000')
      expect((await movementLots(backend, LOT)).slice(4)).toEqual([
        [null, WH, 'A0', '0', '1.0000'],
        [null, WH, 'A1', '0', '1.0000'],
        [null, WH, 'A2', '0', '3.0000'],
        [null, WH, 'A3', '0', '2.0000'],
      ])
    })

    it('refuses an unknown lot, a short lot and a serial issue without serials', async () => {
      await seedBatch()
      await track(backend, SER, 'serial')
      await receive(backend, SER, '1', [{ lotNo: 'S1', qty: '1' }])
      const issue = (itemId: string, qty: string, lots?: unknown[]) => ({
        itemId,
        warehouseId: WH,
        qty,
        ...(lots ? { lots } : {}),
      })
      await expectRefused(
        backend,
        'inventory:issueStock',
        issue(LOT, '1', [{ lotNo: 'ZZ', qty: '1' }]),
        err('LOT_NOT_FOUND', 'lot_not_found: ZZ')
      )
      await expectRefused(
        backend,
        'inventory:issueStock',
        issue(LOT, '5', [{ lotNo: 'A3', qty: '5' }]),
        err('LOT_INSUFFICIENT', 'lot_insufficient: A3')
      )
      await expectRefused(
        backend,
        'inventory:issueStock',
        issue(SER, '1'),
        err('SERIALS_REQUIRED', 'serials_required: SKU-SER')
      )
      await ok(backend, 'inventory:issueStock', issue(SER, '1', [{ lotNo: 'S1', qty: '1' }]))
      expect(await lotLevels(backend, SER)).toEqual([['S1', WH, '0.0000']])
    })
  })

  describe('lots:list / lots:get', () => {
    async function row(lotNo: string, expiryDate: string | null, qty: string, status: string) {
      return {
        id: await lotId(lotNo),
        itemId: LOT,
        sku: 'SKU-LOT',
        itemName: 'Vaksin',
        lotNo,
        expiryDate,
        mfgDate: lotNo === 'A1' ? '2026-12-01' : null,
        qty,
        status,
      }
    }

    it('lists lots with stock by expiry, with status, filters and empty lots on request', async () => {
      await seedBatch()
      await receive(backend, LOT, '2', [{ lotNo: 'B9', qty: '2' }], WH2)
      expect(await call(backend, 'lots:list', {})).toEqual({
        ok: true,
        lots: [
          await row('A0', '2027-01-10', '1.0000', 'expired'),
          await row('A2', '2027-01-25', '3.0000', 'expiring'),
          await row('A1', '2027-03-01', '5.0000', 'ok'),
          await row('A3', null, '4.0000', 'ok'),
          await row('B9', null, '2.0000', 'ok'),
        ],
      })
      expect(await call(backend, 'lots:list', { expiringWithinDays: 30 })).toEqual({
        ok: true,
        lots: [
          await row('A0', '2027-01-10', '1.0000', 'expired'),
          await row('A2', '2027-01-25', '3.0000', 'expiring'),
        ],
      })
      expect(await call(backend, 'lots:list', { warehouseId: WH2 })).toEqual({
        ok: true,
        lots: [await row('B9', null, '2.0000', 'ok')],
      })
      expect(await call(backend, 'lots:list', { itemId: SER })).toEqual({ ok: true, lots: [] })
      await ok(backend, 'inventory:issueStock', {
        itemId: LOT,
        warehouseId: WH,
        qty: '1',
        lots: [{ lotNo: 'A0', qty: '1' }],
      })
      const noEmpty = (await call(backend, 'lots:list', {})).lots as Envelope[]
      expect(noEmpty.map((l) => l.lotNo)).toEqual(['A2', 'A1', 'A3', 'B9'])
      const withEmpty = (await call(backend, 'lots:list', { includeEmpty: true }))
        .lots as Envelope[]
      expect(withEmpty[0]).toEqual(await row('A0', '2027-01-10', '0.0000', 'expired'))
    })

    it('returns one lot with its level per warehouse', async () => {
      await seedBatch()
      await ok(backend, 'inventory:createWarehouse', { code: 'AAA', name: 'Gudang A' })
      await receive(backend, LOT, '2', [{ lotNo: 'A1', qty: '2' }], WH2)
      expect(await call(backend, 'lots:get', { id: await lotId('A1') })).toEqual({
        ok: true,
        lot: {
          ...(await row('A1', '2027-03-01', '7.0000', 'ok')),
          levels: [
            {
              warehouseId: WH,
              warehouseCode: 'MAIN',
              warehouseName: 'Gudang Utama',
              qty: '5.0000',
            },
            { warehouseId: WH2, warehouseCode: 'TWO', warehouseName: 'Gudang Dua', qty: '2.0000' },
          ],
        },
      })
      expect(await call(backend, 'lots:get', { id: 'ghost' })).toEqual(
        err('NOT_FOUND', 'lot_not_found: ghost')
      )
    })

    it('validates the payloads', async () => {
      await expectInvalid(backend, 'lots:list', [
        { expiringWithinDays: -1 },
        { expiringWithinDays: 3651 },
        { expiringWithinDays: 1.5 },
        { includeEmpty: 'yes' },
      ])
      await expectInvalid(backend, 'lots:get', [{}, { id: '' }])
      await expectInvalid(backend, 'lots:suggest', [
        { itemId: LOT, warehouseId: WH, qty: '0' },
        { itemId: LOT, qty: '1' },
        { warehouseId: WH, qty: '1' },
      ])
      await expectInvalid(backend, 'lots:trace', [{}, { lotId: '' }])
    })
  })

  describe('notifications:list', () => {
    it('raises expired lots as critical and lots expiring within 30 days as a warning', async () => {
      await seedBatch()
      await receive(backend, LOT, '1', [{ lotNo: 'Z0', qty: '1', expiryDate: '2027-01-01' }])
      await ok(backend, 'inventory:issueStock', {
        itemId: LOT,
        warehouseId: WH,
        qty: '1',
        lots: [{ lotNo: 'Z0', qty: '1' }],
      })
      await backend.exec("UPDATE items SET min_qty = '5' WHERE id = ?", [PLAIN])
      await receive(backend, PLAIN, '1')
      const res = await call(backend, 'notifications:list', {}, STAFF_WINDOW)
      expect(res.ok).toBe(true)
      const list = res.notifications as Envelope[]
      const kinds = list.map((n) => n.kind)
      expect(kinds.indexOf('lowStock')).toBeGreaterThanOrEqual(0)
      expect(kinds.indexOf('expiredLots')).toBe(kinds.indexOf('lowStock') + 1)
      expect(kinds.indexOf('expiringLots')).toBe(kinds.indexOf('lowStock') + 2)
      const byKind = Object.fromEntries(list.map((n) => [n.kind, n]))
      expect(byKind.expiredLots).toEqual({
        kind: 'expiredLots',
        severity: 'critical',
        count: 1,
        total: null,
        entries: [
          {
            id: await lotId('A0'),
            refType: 'stock_lot',
            label: 'A0',
            sublabel: 'Vaksin (SKU-LOT)',
            amount: null,
            dateUtc: Date.UTC(2027, 0, 10) / 1000,
            days: 5,
            qty: '1.0000',
          },
        ],
      })
      expect(byKind.expiringLots).toEqual({
        kind: 'expiringLots',
        severity: 'warning',
        count: 1,
        total: null,
        entries: [
          {
            id: await lotId('A2'),
            refType: 'stock_lot',
            label: 'A2',
            sublabel: 'Vaksin (SKU-LOT)',
            amount: null,
            dateUtc: Date.UTC(2027, 0, 25) / 1000,
            days: 10,
            qty: '3.0000',
          },
        ],
      })
    })

    it('adds no lot kinds when no lot is near its expiry', async () => {
      await track(backend, LOT, 'batch')
      await receive(backend, LOT, '1', [{ lotNo: 'F1', qty: '1', expiryDate: '2027-03-01' }])
      const res = await call(backend, 'notifications:list', {}, STAFF_WINDOW)
      const kinds = (res.notifications as Envelope[]).map((n) => n.kind)
      expect(kinds).not.toContain('expiredLots')
      expect(kinds).not.toContain('expiringLots')
    })
  })

  describe('access', () => {
    it('refuses every new channel to a signed-out window and writes nothing', async () => {
      expect(ALL_CHANNELS.length).toBe(20)
      const before = await state(backend)
      for (const channel of ALL_CHANNELS) {
        expect(await call(backend, channel, {}, GUEST_WINDOW), channel).toEqual(
          unauthenticated(channel)
        )
      }
      expect(await state(backend)).toEqual(before)
    })

    it('lets a regular user past the gate on every new channel', async () => {
      for (const channel of ALL_CHANNELS) {
        const res = await call(backend, channel, {}, STAFF_WINDOW).catch(() => ({}) as Envelope)
        expect(['UNAUTHENTICATED', 'FORBIDDEN'], channel).not.toContain(res.code)
      }
      expect(
        await call(backend, 'lots:getItemSettings', { itemId: LOT }, STAFF_WINDOW)
      ).toMatchObject({ ok: true })
      expect(ADMIN_WINDOW).toBe(1)
    })
  })
})
