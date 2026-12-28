/**
 * Parity — inventory items, stock movements, stock levels and warehouses
 * (inventory:*). Adjustments, transfers and the stock card live in
 * inventory-corners.test.ts.
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Covered:
 *   - createItem / updateItem / softDeleteItem / listItems: the exact item
 *     envelope, SKU from the `inventory_item` sequence (skipping live codes
 *     only), Coretax / barcode / service-type validation, every refusal
 *     (nothing written), audit rows;
 *   - receiveStock / issueStock: moving-average cost (4 dp, half-up, the
 *     stored rounded average feeds the next receipt), default cost,
 *     insufficient stock, unmapped failures, audit;
 *   - getStockLevel / listStockLevels (levels + per-item totals, low-stock
 *     flag) / listStockMovements (ts DESC, id DESC);
 *   - getDefaultWarehouse / listWarehouses / createWarehouse /
 *     updateWarehouse: MAIN created on demand, exactly one default;
 *   - request validation and the IPC guard (signed in, staff).
 *
 * The clock is frozen at T0 (2027-01-15T08:00Z); nothing here depends on
 * the local time zone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ADMIN_WINDOW, insertAccount, invokeOutcome, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, T0 } from './harness'
import {
  auditRows,
  auditTrail,
  call,
  count,
  dbState,
  expectInvalid,
  expectRefused,
  ITEM_KEYS,
  itemShape,
  MOVEMENT_KEYS,
  mainWarehouse,
  NANOID,
  newItem,
  newWarehouse,
  ok,
  receive,
  settingValue,
  stockRow,
  WAREHOUSE_KEYS,
} from './inventory-kit'

vi.mock('electron', async () => {
  const { electronMock } = await import('./electron-mock')
  const { tmpdir: tmp } = await import('node:os')
  const { join: j } = await import('node:path')
  const dir = j(tmp(), 'erp-parity-ts-inventory')
  return { ...electronMock, app: { ...electronMock.app, getPath: () => dir } }
})

const GUEST_WINDOW = 3
const EXP = 'acc-exp'
const REV = 'acc-rev'

const ALL_CHANNELS: ReadonlyArray<readonly [string, unknown]> = [
  ['inventory:listItems', {}],
  ['inventory:createItem', { name: 'x' }],
  ['inventory:updateItem', { id: 'x' }],
  ['inventory:softDeleteItem', { id: 'x' }],
  ['inventory:receiveStock', { itemId: 'x', warehouseId: 'w', qty: '1' }],
  ['inventory:issueStock', { itemId: 'x', warehouseId: 'w', qty: '1' }],
  ['inventory:getStockLevel', { itemId: 'x', warehouseId: 'w' }],
  ['inventory:listStockLevels', {}],
  ['inventory:listStockMovements', { itemId: 'x' }],
  ['inventory:getDefaultWarehouse', {}],
  ['inventory:listWarehouses', {}],
  ['inventory:createWarehouse', { code: 'W', name: 'W' }],
  ['inventory:updateWarehouse', { id: 'x' }],
  ['inventory:createAdjustment', { warehouseId: 'w', kind: 'adjustment', lines: [] }],
  ['inventory:updateAdjustment', { id: 'x' }],
  ['inventory:postAdjustment', { id: 'x' }],
  ['inventory:listAdjustments', {}],
  ['inventory:getAdjustment', { id: 'x' }],
  [
    'inventory:createTransfer',
    { fromWarehouseId: 'a', toWarehouseId: 'b', lines: [{ itemId: 'x', qty: '1' }] },
  ],
  ['inventory:updateTransfer', { id: 'x' }],
  ['inventory:deleteTransfer', { id: 'x' }],
  ['inventory:postTransfer', { id: 'x' }],
  ['inventory:listTransfers', {}],
  ['inventory:getTransfer', { id: 'x' }],
  ['inventory:getStockCard', { itemId: 'x' }],
]

describe.each(BACKENDS)('inventory ($name backend)', (backend) => {
  let rootId = ''
  let staffId = ''

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    ;({ rootId, staffId } = await signInBoth(backend))
  })

  afterEach(async () => {
    await backend.stop()
  })

  function c(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return call(backend, channel, payload, sender)
  }

  async function itemRow(id: string) {
    const rows = await backend.sql(
      `SELECT sku, name, uom, default_cost, sell_price, min_qty, is_active, efaktur_opt, efaktur_code,
         efaktur_unit, item_type, expense_account_id, barcode, created_by_user_id, created_at,
         updated_at, deleted_at
       FROM items WHERE id = ?`,
      [id]
    )
    return rows[0]
  }

  async function accounts(): Promise<void> {
    await insertAccount(backend, { id: EXP, code: '6100', name: 'Biaya Jasa', type: 'expense' })
    await insertAccount(backend, { id: REV, code: '4100', name: 'Pendapatan', type: 'revenue' })
  }

  const invalid = (message: string) => ({ ok: false, code: 'INVENTORY_INVALID_INPUT', message })
  const notFound = (message: string) => ({ ok: false, code: 'INVENTORY_ITEM_NOT_FOUND', message })

  // ── inventory:createItem ─────────────────────────────────────────────────

  describe('inventory:createItem', () => {
    it('creates an item with the defaults, allocates ITEM-001 and audits it', async () => {
      const res = await c('inventory:createItem', { name: 'Baut M8' })
      expect(res).toEqual({ ok: true, item: itemShape(NANOID, 'ITEM-001', 'Baut M8') })
      expect(Object.keys(res)).toEqual(['ok', 'item'])
      const item = res.item as { id: string }
      expect(Object.keys(item)).toEqual(ITEM_KEYS)
      expect(await itemRow(item.id)).toEqual({
        sku: 'ITEM-001',
        name: 'Baut M8',
        uom: 'pcs',
        default_cost: '0',
        sell_price: '0',
        min_qty: null,
        is_active: 1,
        efaktur_opt: null,
        efaktur_code: null,
        efaktur_unit: null,
        item_type: 'stock',
        expense_account_id: null,
        barcode: null,
        // TS quirk: the handler passes createdByUserId null; only the audit row names the actor.
        created_by_user_id: null,
        created_at: T0,
        updated_at: T0,
        deleted_at: null,
      })
      expect(await settingValue(backend, 'sequence.config.inventory_item')).toBe(
        '{"pattern":"ITEM-[0-999]","nextNumber":2,"resetPolicy":"never"}'
      )
      expect(await auditRows(backend, 'item')).toEqual([
        {
          actor: rootId,
          entityId: item.id,
          action: 'create',
          before: null,
          after: itemShape(item.id, 'ITEM-001', 'Baut M8'),
          ts: T0,
        },
      ])
    })

    it('stores every field: trimmed SKU / Coretax / barcode, untrimmed name, costs verbatim', async () => {
      await accounts()
      const res = await c('inventory:createItem', {
        sku: '  SKU-9 ',
        name: ' Kabel NYM ',
        uom: 'm',
        defaultCost: '1500.50',
        sellPrice: '2000',
        minQty: '10.5',
        efakturOpt: 'B',
        efakturCode: '123456',
        efakturUnit: ' UM.0033 ',
        itemType: 'stock',
        expenseAccountId: EXP,
        barcode: ' 8991-ABC ',
      })
      const expected = itemShape(NANOID, 'SKU-9', ' Kabel NYM ', {
        uom: 'm',
        defaultCost: '1500.50',
        sellPrice: '2000',
        minQty: '10.5',
        efakturOpt: 'B',
        efakturCode: '123456',
        efakturUnit: 'UM.0033',
        expenseAccountId: EXP,
        barcode: '8991-ABC',
      })
      expect(res).toEqual({ ok: true, item: expected })
      expect(Object.keys(res.item as object)).toEqual(ITEM_KEYS)
      // An explicit SKU never touches the sequence.
      expect(await settingValue(backend, 'sequence.config.inventory_item')).toBeNull()
    })

    it('blank Coretax / barcode values clear to null; money strings are kept as typed', async () => {
      const res = await c('inventory:createItem', {
        sku: 'BIG',
        name: 'Big',
        // TS quirk: item costs are stored verbatim (no 4-dp normalisation).
        defaultCost: '999999999999999.9999999999',
        sellPrice: '0.00005',
        minQty: null,
        efakturOpt: null,
        efakturCode: '  ',
        efakturUnit: '',
        expenseAccountId: null,
        barcode: '   ',
      })
      expect(res).toEqual({
        ok: true,
        item: itemShape(NANOID, 'BIG', 'Big', {
          defaultCost: '999999999999999.9999999999',
          sellPrice: '0.00005',
        }),
      })
    })

    it('a blank SKU takes the next free sequence number; soft-deleted SKUs count as free', async () => {
      await newItem(backend, { sku: 'ITEM-001', name: 'One' })
      const two = await newItem(backend, { sku: 'ITEM-002', name: 'Two' })
      expect((await c('inventory:softDeleteItem', { id: two })).ok).toBe(true)
      const res = await c('inventory:createItem', { sku: '   ', name: 'Auto' })
      expect(res).toEqual({ ok: true, item: itemShape(NANOID, 'ITEM-002', 'Auto') })
      const res2 = await c('inventory:createItem', { name: 'Auto 2' })
      expect(res2).toEqual({ ok: true, item: itemShape(NANOID, 'ITEM-003', 'Auto 2') })
      expect(await settingValue(backend, 'sequence.config.inventory_item')).toBe(
        '{"pattern":"ITEM-[0-999]","nextNumber":4,"resetPolicy":"never"}'
      )
      expect(await backend.sql('SELECT sku, deleted_at FROM items ORDER BY rowid')).toEqual([
        { sku: 'ITEM-001', deleted_at: null },
        { sku: 'ITEM-002', deleted_at: T0 },
        { sku: 'ITEM-002', deleted_at: null },
        { sku: 'ITEM-003', deleted_at: null },
      ])
    })

    it('a duplicate live SKU is refused and nothing is written', async () => {
      await newItem(backend, { sku: 'A1', name: 'A' })
      await expectRefused(
        backend,
        'inventory:createItem',
        { sku: ' A1 ', name: 'again' },
        invalid('SKU already exists: A1')
      )
    })

    it('every service-side refusal answers INVENTORY_INVALID_INPUT and writes nothing', async () => {
      await accounts()
      await backend.exec(
        "INSERT INTO chart_of_accounts (id, code, name, type, is_active, created_at, updated_at) VALUES ('acc-off', '6200', 'Off', 'expense', 0, 0, 0)"
      )
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ efakturCode: '12a456' }, 'invalid_efaktur_code: 12a456'],
        [{ efakturCode: '12345' }, 'invalid_efaktur_code: 12345'],
        [{ efakturUnit: 'UM.9999' }, 'invalid_efaktur_unit: UM.9999'],
        [{ barcode: 'ab' }, 'invalid_barcode: ab'],
        [{ barcode: 'ab cd' }, 'invalid_barcode: ab cd'],
        [{ expenseAccountId: 'nope' }, 'invalid_expense_account: nope'],
        [{ expenseAccountId: REV }, `invalid_expense_account: ${REV}`],
        [{ expenseAccountId: 'acc-off' }, 'invalid_expense_account: acc-off'],
        // Validation order: costs, then Coretax, then type / account, then barcode.
        [{ efakturCode: '1', barcode: 'x' }, 'invalid_efaktur_code: 1'],
        [{ expenseAccountId: 'nope', barcode: 'x' }, 'invalid_expense_account: nope'],
        // TS quirk: '-0' passes the schema's sign check but decimal.js calls it negative.
        [{ defaultCost: '-0' }, 'invalid_default_cost: -0'],
        [{ sellPrice: '-0.000' }, 'invalid_sell_price: -0.000'],
        [{ minQty: '-0' }, 'invalid_min_qty: -0'],
        [{ defaultCost: '-0', efakturCode: '1' }, 'invalid_default_cost: -0'],
      ]
      for (const [extra, message] of cases) {
        await expectRefused(
          backend,
          'inventory:createItem',
          { sku: 'X-1', name: 'X', ...extra },
          invalid(message)
        )
      }
    })

    it('staff and admin create stock and service items', async () => {
      expect(
        await c('inventory:createItem', { name: 'Barang', itemType: 'stock' }, STAFF_WINDOW)
      ).toEqual({ ok: true, item: itemShape(NANOID, 'ITEM-001', 'Barang') })
      await accounts()
      expect(
        await c('inventory:createItem', {
          name: 'Jasa pasang',
          itemType: 'service',
          expenseAccountId: EXP,
        })
      ).toEqual({
        ok: true,
        item: itemShape(NANOID, 'ITEM-002', 'Jasa pasang', {
          itemType: 'service',
          expenseAccountId: EXP,
        }),
      })
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid(backend, 'inventory:createItem', [
        null,
        'x',
        {},
        { name: '' },
        { name: 5 },
        { name: 'x', sku: 5 },
        { name: 'x', uom: '' },
        { name: 'x', defaultCost: '-1' },
        { name: 'x', defaultCost: '1e5' },
        { name: 'x', defaultCost: 5 },
        { name: 'x', defaultCost: ' 5' },
        { name: 'x', defaultCost: '1234567890123456' },
        { name: 'x', defaultCost: '1.12345678901' },
        { name: 'x', sellPrice: 'abc' },
        { name: 'x', sellPrice: null },
        { name: 'x', minQty: '-0.5' },
        { name: 'x', efakturOpt: 'C' },
        { name: 'x', efakturCode: '1234567' },
        { name: 'x', efakturUnit: 'UM.00330000' },
        { name: 'x', itemType: 'goods' },
        { name: 'x', expenseAccountId: '' },
        { name: 'x', barcode: 'B'.repeat(41) },
      ])
    })
  })

  // ── inventory:updateItem ─────────────────────────────────────────────────

  describe('inventory:updateItem', () => {
    it('updates the given fields, keeps the rest, stamps updated_at and audits before / after', async () => {
      const id = await newItem(backend, { sku: 'A-1', name: 'Alpha', defaultCost: '100' })
      await backend.setNow(T0 + 60)
      const res = await c(
        'inventory:updateItem',
        {
          id,
          name: 'Alpha 2',
          sellPrice: '150',
          minQty: '5',
          isActive: false,
          barcode: 'BAR-0001',
        },
        STAFF_WINDOW
      )
      const after = itemShape(id, 'A-1', 'Alpha 2', {
        defaultCost: '100',
        sellPrice: '150',
        minQty: '5',
        isActive: false,
        barcode: 'BAR-0001',
      })
      expect(res).toEqual({ ok: true, item: after })
      expect(Object.keys(res.item as object)).toEqual(ITEM_KEYS)
      expect(await itemRow(id)).toMatchObject({
        is_active: 0,
        created_at: T0,
        updated_at: T0 + 60,
        deleted_at: null,
      })
      const audit = await auditRows(backend, 'item')
      expect(audit[1]).toEqual({
        actor: staffId,
        entityId: id,
        action: 'update',
        before: itemShape(id, 'A-1', 'Alpha', { defaultCost: '100' }),
        after,
        ts: T0 + 60,
      })
    })

    it('merge rules: blank SKU keeps the old one, null / blank values clear', async () => {
      await accounts()
      const id = await newItem(backend, {
        sku: 'A-1',
        name: 'Alpha',
        minQty: '3',
        efakturOpt: 'A',
        efakturCode: '000000',
        efakturUnit: 'UM.0018',
        expenseAccountId: EXP,
        barcode: 'CODE-1',
      })
      const res = await c('inventory:updateItem', {
        id,
        // TS quirk: a whitespace-only SKU passes the schema (min 1) and is ignored.
        sku: '   ',
        minQty: null,
        efakturOpt: null,
        efakturCode: '',
        efakturUnit: null,
        expenseAccountId: null,
        barcode: '',
      })
      expect(res).toEqual({ ok: true, item: itemShape(id, 'A-1', 'Alpha') })
      const res2 = await c('inventory:updateItem', { id, sku: ' A-2 ', uom: 'box' })
      expect(res2).toEqual({ ok: true, item: itemShape(id, 'A-2', 'Alpha', { uom: 'box' }) })
    })

    it('stock / service switches: allowed without stock history, refused with it', async () => {
      const id = await newItem(backend, { sku: 'S-1', name: 'S' })
      expect(await c('inventory:updateItem', { id, itemType: 'service' })).toEqual({
        ok: true,
        item: itemShape(id, 'S-1', 'S', { itemType: 'service' }),
      })
      expect(await c('inventory:updateItem', { id, itemType: 'stock' })).toEqual({
        ok: true,
        item: itemShape(id, 'S-1', 'S'),
      })
      const main = await mainWarehouse(backend)
      await receive(backend, id, main, '1', '1')
      await expectRefused(
        backend,
        'inventory:updateItem',
        { id, itemType: 'service' },
        invalid(`item_has_stock_history: ${id}`)
      )
    })

    it('every refusal and its envelope; nothing written', async () => {
      const a = await newItem(backend, { sku: 'A-1', name: 'A' })
      const b = await newItem(backend, { sku: 'B-1', name: 'B' })
      const gone = await newItem(backend, { sku: 'G-1', name: 'G' })
      await ok(backend, 'inventory:softDeleteItem', { id: gone })
      await expectRefused(
        backend,
        'inventory:updateItem',
        { id: 'nope', name: 'x' },
        notFound('item_not_found: nope')
      )
      await expectRefused(
        backend,
        'inventory:updateItem',
        { id: gone, name: 'x' },
        notFound(`item_not_found: ${gone}`)
      )
      // TS quirk: the INVALID_INPUT pattern (/unique/i) is tested first, so an
      // unknown id containing "unique" comes back as INVALID_INPUT.
      await expectRefused(
        backend,
        'inventory:updateItem',
        { id: 'not-unique' },
        invalid('item_not_found: not-unique')
      )
      await expectRefused(
        backend,
        'inventory:updateItem',
        { id: a, sku: 'B-1' },
        invalid('SKU already exists: B-1')
      )
      await expectRefused(
        backend,
        'inventory:updateItem',
        { id: a, efakturUnit: 'pcs' },
        invalid('invalid_efaktur_unit: pcs')
      )
      await expectRefused(
        backend,
        'inventory:updateItem',
        { id: a, defaultCost: '-0' },
        invalid('invalid_default_cost: -0')
      )
      // A soft-deleted item's SKU is free again.
      expect(await c('inventory:updateItem', { id: b, sku: 'G-1' })).toEqual({
        ok: true,
        item: itemShape(b, 'G-1', 'B'),
      })
    })

    it('rejects malformed payloads', async () => {
      const id = await newItem(backend, { sku: 'A-1', name: 'A' })
      await expectInvalid(backend, 'inventory:updateItem', [
        {},
        { id: '' },
        { id: 5 },
        { id, sku: '' },
        { id, name: '' },
        { id, uom: '' },
        { id, defaultCost: '-5' },
        { id, sellPrice: '1,5' },
        { id, minQty: 'abc' },
        { id, isActive: 'no' },
        { id, efakturOpt: 'X' },
        { id, efakturCode: '1234567' },
        { id, itemType: 'other' },
        { id, expenseAccountId: '' },
        { id, barcode: 'Z'.repeat(41) },
      ])
    })
  })

  // ── inventory:softDeleteItem ─────────────────────────────────────────────

  describe('inventory:softDeleteItem', () => {
    it('stamps deleted_at (even with stock on hand) and audits the before image', async () => {
      const id = await newItem(backend, { sku: 'A-1', name: 'A', defaultCost: '5' })
      const main = await mainWarehouse(backend)
      await receive(backend, id, main, '2')
      await backend.setNow(T0 + 30)
      const res = await c('inventory:softDeleteItem', { id }, STAFF_WINDOW)
      expect(res).toEqual({ ok: true })
      expect(Object.keys(res)).toEqual(['ok'])
      expect(await itemRow(id)).toMatchObject({
        is_active: 1,
        updated_at: T0 + 30,
        deleted_at: T0 + 30,
      })
      expect(await stockRow(backend, id, main)).toEqual({ qty: '2.0000', avg_cost: '5.0000' })
      expect((await auditRows(backend, 'item'))[1]).toEqual({
        actor: staffId,
        entityId: id,
        action: 'delete',
        before: itemShape(id, 'A-1', 'A', { defaultCost: '5' }),
        after: null,
        ts: T0 + 30,
      })
    })

    it('unknown and already-deleted items are not found; nothing written', async () => {
      const id = await newItem(backend, { sku: 'A-1', name: 'A' })
      await ok(backend, 'inventory:softDeleteItem', { id })
      await expectRefused(
        backend,
        'inventory:softDeleteItem',
        { id },
        notFound(`item_not_found: ${id}`)
      )
      await expectRefused(
        backend,
        'inventory:softDeleteItem',
        { id: 'nope' },
        notFound('item_not_found: nope')
      )
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid(backend, 'inventory:softDeleteItem', [{}, { id: '' }, { id: 1 }, null])
    })
  })

  // ── inventory:listItems ──────────────────────────────────────────────────

  describe('inventory:listItems', () => {
    it('orders by SKU (binary), hides deleted rows unless asked, pages with limit / offset', async () => {
      expect(await c('inventory:listItems', {})).toEqual({ ok: true, items: [] })
      const b = await newItem(backend, { sku: 'b', name: 'lower b' })
      const A = await newItem(backend, { sku: 'A', name: 'upper A' })
      const a = await newItem(backend, { sku: 'a', name: 'lower a' })
      const b2 = await newItem(backend, { sku: 'B-2', name: 'upper B' })
      await ok(backend, 'inventory:softDeleteItem', { id: a })
      const live = await c('inventory:listItems', {}, STAFF_WINDOW)
      expect(live).toEqual({
        ok: true,
        items: [
          itemShape(A, 'A', 'upper A'),
          itemShape(b2, 'B-2', 'upper B'),
          itemShape(b, 'b', 'lower b'),
        ],
      })
      expect(Object.keys(live)).toEqual(['ok', 'items'])
      expect(await c('inventory:listItems', { includeDeleted: true })).toEqual({
        ok: true,
        items: [
          itemShape(A, 'A', 'upper A'),
          itemShape(b2, 'B-2', 'upper B'),
          itemShape(a, 'a', 'lower a', { isActive: false }),
          itemShape(b, 'b', 'lower b'),
        ],
      })
      expect(
        await c('inventory:listItems', { includeDeleted: false, limit: 2, offset: 1 })
      ).toEqual({
        ok: true,
        items: [itemShape(b2, 'B-2', 'upper B'), itemShape(b, 'b', 'lower b')],
      })
      expect(await c('inventory:listItems', { offset: 2 })).toEqual({
        ok: true,
        items: [itemShape(b, 'b', 'lower b')],
      })
      expect(await c('inventory:listItems', { limit: 0 })).toEqual({ ok: true, items: [] })
      expect(await c('inventory:listItems', { offset: 10 })).toEqual({ ok: true, items: [] })
    })

    it('an inactive item stays listed with isActive false', async () => {
      const id = await newItem(backend, { sku: 'A', name: 'A' })
      await ok(backend, 'inventory:updateItem', { id, isActive: false })
      expect(await c('inventory:listItems', {})).toEqual({
        ok: true,
        items: [itemShape(id, 'A', 'A', { isActive: false })],
      })
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid(backend, 'inventory:listItems', [
        null,
        { limit: -1 },
        { limit: 1.5 },
        { limit: '1' },
        { offset: -1 },
        { offset: '0' },
        { includeDeleted: 'yes' },
      ])
    })
  })

  // ── inventory:getDefaultWarehouse / listWarehouses ──────────────────────

  describe('inventory:getDefaultWarehouse', () => {
    it('creates MAIN on first call, idempotently, without an audit row', async () => {
      expect(await count(backend, 'warehouses')).toBe(0)
      const res = await c('inventory:getDefaultWarehouse', {}, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        warehouse: { id: NANOID, code: 'MAIN', name: 'Main Warehouse' },
      })
      expect(Object.keys(res)).toEqual(['ok', 'warehouse'])
      expect(Object.keys(res.warehouse as object)).toEqual(['id', 'code', 'name'])
      const id = (res.warehouse as { id: string }).id
      expect(await c('inventory:getDefaultWarehouse', {})).toEqual(res)
      expect(await backend.sql('SELECT id, code, name, is_default FROM warehouses')).toEqual([
        { id, code: 'MAIN', name: 'Main Warehouse', is_default: 1 },
      ])
      expect(await auditTrail(backend)).toEqual([])
    })

    it('repairs a MAIN that lost the default flag when no warehouse has it', async () => {
      await backend.exec(
        "INSERT INTO warehouses (id, code, name, is_default) VALUES ('wh-main', 'MAIN', 'Gudang Utama', 0), ('wh-2', 'W2', 'Dua', 0)"
      )
      expect(await c('inventory:getDefaultWarehouse', {})).toEqual({
        ok: true,
        warehouse: { id: 'wh-main', code: 'MAIN', name: 'Gudang Utama' },
      })
      expect(await backend.sql('SELECT id, is_default FROM warehouses ORDER BY id')).toEqual([
        { id: 'wh-2', is_default: 0 },
        { id: 'wh-main', is_default: 1 },
      ])
    })

    it('leaves the flag alone when another warehouse is default; adds MAIN as a second default', async () => {
      await backend.exec(
        "INSERT INTO warehouses (id, code, name, is_default) VALUES ('wh-2', 'W2', 'Dua', 1)"
      )
      const res = await c('inventory:getDefaultWarehouse', {})
      const id = (res.warehouse as { id: string }).id
      // TS quirk: MAIN is created with is_default = 1 although W2 already is the default.
      expect(
        await backend.sql('SELECT id, code, is_default FROM warehouses ORDER BY rowid')
      ).toEqual([
        { id: 'wh-2', code: 'W2', is_default: 1 },
        { id, code: 'MAIN', is_default: 1 },
      ])
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid(backend, 'inventory:getDefaultWarehouse', [null, 'x', 5])
    })
  })

  describe('inventory:listWarehouses', () => {
    it('creates MAIN when needed and lists default first, then by code', async () => {
      const first = await c('inventory:listWarehouses', {}, STAFF_WINDOW)
      const main = await mainWarehouse(backend)
      expect(first).toEqual({
        ok: true,
        warehouses: [
          { id: main, code: 'MAIN', name: 'Main Warehouse', isDefault: true, isSystem: true },
        ],
      })
      expect(Object.keys((first.warehouses as object[])[0] as object)).toEqual(WAREHOUSE_KEYS)
      const b = await newWarehouse(backend, 'B', 'Bee')
      const a = await newWarehouse(backend, 'A', 'Aa')
      const z = (
        (
          await ok(backend, 'inventory:createWarehouse', {
            code: 'Z',
            name: 'Zed',
            isDefault: true,
          })
        ).warehouse as { id: string }
      ).id
      expect(await c('inventory:listWarehouses', {})).toEqual({
        ok: true,
        warehouses: [
          { id: z, code: 'Z', name: 'Zed', isDefault: true, isSystem: false },
          { id: a, code: 'A', name: 'Aa', isDefault: false, isSystem: false },
          { id: b, code: 'B', name: 'Bee', isDefault: false, isSystem: false },
          { id: main, code: 'MAIN', name: 'Main Warehouse', isDefault: false, isSystem: true },
        ],
      })
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid(backend, 'inventory:listWarehouses', [null, 7])
    })
  })

  // ── inventory:createWarehouse ────────────────────────────────────────────

  describe('inventory:createWarehouse', () => {
    it('normalises the code, trims the name and audits the row', async () => {
      const res = await c(
        'inventory:createWarehouse',
        { code: ' gd-2.a_b ', name: '  Gudang Dua ' },
        STAFF_WINDOW
      )
      expect(res).toEqual({
        ok: true,
        warehouse: {
          id: NANOID,
          code: 'GD-2.A_B',
          name: 'Gudang Dua',
          isDefault: false,
          isSystem: false,
        },
      })
      expect(Object.keys(res)).toEqual(['ok', 'warehouse'])
      expect(Object.keys(res.warehouse as object)).toEqual(WAREHOUSE_KEYS)
      const id = (res.warehouse as { id: string }).id
      expect(
        await backend.sql('SELECT code, name, is_default FROM warehouses ORDER BY rowid')
      ).toEqual([
        { code: 'MAIN', name: 'Main Warehouse', is_default: 1 },
        { code: 'GD-2.A_B', name: 'Gudang Dua', is_default: 0 },
      ])
      expect(await auditRows(backend, 'warehouse')).toEqual([
        {
          actor: staffId,
          entityId: id,
          action: 'create',
          before: null,
          after: { id, code: 'GD-2.A_B', name: 'Gudang Dua', isDefault: false, isSystem: false },
          ts: T0,
        },
      ])
    })

    it('isDefault moves the default flag off every other warehouse', async () => {
      const main = await mainWarehouse(backend)
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      const res = await c('inventory:createWarehouse', {
        code: 'W3',
        name: 'Tiga',
        isDefault: true,
      })
      const w3 = (res.warehouse as { id: string }).id
      expect(res).toEqual({
        ok: true,
        warehouse: { id: w3, code: 'W3', name: 'Tiga', isDefault: true, isSystem: false },
      })
      expect(await backend.sql('SELECT id, is_default FROM warehouses ORDER BY rowid')).toEqual([
        { id: main, is_default: 0 },
        { id: w2, is_default: 0 },
        { id: w3, is_default: 1 },
      ])
    })

    it('every refusal; nothing written', async () => {
      await mainWarehouse(backend)
      const bad = (message: string) => ({ ok: false, code: 'INVENTORY_INVALID_INPUT', message })
      const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
        [{ code: 'a b', name: 'x' }, bad('invalid_warehouse_code: a b')],
        [{ code: 'gd/2', name: 'x' }, bad('invalid_warehouse_code: gd/2')],
        [{ code: '   ', name: 'x' }, bad('invalid_warehouse_code:    ')],
        [{ code: 'gudang', name: '   ' }, bad('warehouse_name_required')],
        [{ code: 'a b', name: '   ' }, bad('invalid_warehouse_code: a b')],
        [
          { code: ' main ', name: 'Again' },
          { ok: false, code: 'INVENTORY_DUPLICATE_CODE', message: 'warehouse_code_exists: MAIN' },
        ],
      ]
      for (const [payload, expected] of cases) {
        await expectRefused(backend, 'inventory:createWarehouse', payload, expected)
      }
    })

    it('TS quirk: a refused create still creates the MAIN warehouse first', async () => {
      const res = await c('inventory:createWarehouse', { code: 'a b', name: 'x' })
      expect(res).toEqual({
        ok: false,
        code: 'INVENTORY_INVALID_INPUT',
        message: 'invalid_warehouse_code: a b',
      })
      expect(await backend.sql('SELECT code, is_default FROM warehouses')).toEqual([
        { code: 'MAIN', is_default: 1 },
      ])
      expect(await auditRows(backend, 'warehouse')).toEqual([])
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid(backend, 'inventory:createWarehouse', [
        {},
        { code: 'A' },
        { name: 'A' },
        { code: '', name: 'A' },
        { code: 'A'.repeat(21), name: 'A' },
        { code: 'A', name: '' },
        { code: 'A', name: 'n'.repeat(121) },
        { code: 'A', name: 'A', isDefault: 'yes' },
        { code: 5, name: 'A' },
      ])
    })
  })

  // ── inventory:updateWarehouse ────────────────────────────────────────────

  describe('inventory:updateWarehouse', () => {
    it('renames, recodes and takes the default flag; audits before / after', async () => {
      const main = await mainWarehouse(backend)
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      await backend.setNow(T0 + 5)
      const res = await c(
        'inventory:updateWarehouse',
        { id: w2, code: ' gd-3 ', name: ' Baru ', isDefault: true },
        STAFF_WINDOW
      )
      const after = { id: w2, code: 'GD-3', name: 'Baru', isDefault: true, isSystem: false }
      expect(res).toEqual({ ok: true, warehouse: after })
      expect(Object.keys(res.warehouse as object)).toEqual(WAREHOUSE_KEYS)
      expect(
        await backend.sql('SELECT id, code, name, is_default FROM warehouses ORDER BY rowid')
      ).toEqual([
        { id: main, code: 'MAIN', name: 'Main Warehouse', is_default: 0 },
        { id: w2, code: 'GD-3', name: 'Baru', is_default: 1 },
      ])
      expect((await auditRows(backend, 'warehouse'))[1]).toEqual({
        actor: staffId,
        entityId: w2,
        action: 'update',
        before: { id: w2, code: 'W2', name: 'Dua', isDefault: false, isSystem: false },
        after,
        ts: T0 + 5,
      })
    })

    it('MAIN keeps its code (case-insensitively), a no-op update is still audited', async () => {
      const main = await mainWarehouse(backend)
      const res = await c('inventory:updateWarehouse', { id: main, code: ' main ', name: 'Pusat' })
      expect(res).toEqual({
        ok: true,
        warehouse: { id: main, code: 'MAIN', name: 'Pusat', isDefault: true, isSystem: true },
      })
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      expect(await c('inventory:updateWarehouse', { id: w2, isDefault: false })).toEqual({
        ok: true,
        warehouse: { id: w2, code: 'W2', name: 'Dua', isDefault: false, isSystem: false },
      })
      const audit = await auditRows(backend, 'warehouse')
      expect(audit.map((a) => [a.entityId, a.action])).toEqual([
        [main, 'update'],
        [w2, 'create'],
        [w2, 'update'],
      ])
      expect(audit[2]?.before).toEqual(audit[2]?.after)
    })

    it('every refusal; nothing written', async () => {
      const main = await mainWarehouse(backend)
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      const bad = (message: string) => ({ ok: false, code: 'INVENTORY_INVALID_INPUT', message })
      const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
        [
          { id: 'nope', code: 'bad code' },
          { ok: false, code: 'INVENTORY_NOT_FOUND', message: 'warehouse_not_found: nope' },
        ],
        [{ id: main, code: 'PUSAT' }, bad('main_warehouse_code_is_fixed')],
        [{ id: w2, code: 'x y' }, bad('invalid_warehouse_code: x y')],
        [
          { id: w2, code: 'main' },
          { ok: false, code: 'INVENTORY_DUPLICATE_CODE', message: 'warehouse_code_exists: MAIN' },
        ],
        [{ id: w2, name: '  ' }, bad('warehouse_name_required')],
        [{ id: main, isDefault: false }, bad('default_warehouse_required')],
        [{ id: main, code: 'PUSAT', name: ' ' }, bad('main_warehouse_code_is_fixed')],
      ]
      for (const [payload, expected] of cases) {
        await expectRefused(backend, 'inventory:updateWarehouse', payload, expected)
      }
    })

    it('rejects malformed payloads', async () => {
      const main = await mainWarehouse(backend)
      await expectInvalid(backend, 'inventory:updateWarehouse', [
        {},
        { id: '' },
        { id: main, code: '' },
        { id: main, code: 'C'.repeat(21) },
        { id: main, name: '' },
        { id: main, name: 'n'.repeat(121) },
        { id: main, isDefault: 1 },
      ])
    })
  })

  // ── inventory:receiveStock ───────────────────────────────────────────────

  describe('inventory:receiveStock', () => {
    it('first receipt: movement, level, audit; the handler stores no creator', async () => {
      const id = await newItem(backend, { sku: 'A-1', name: 'A', defaultCost: '100' })
      const main = await mainWarehouse(backend)
      const res = await c(
        'inventory:receiveStock',
        { itemId: id, warehouseId: main, qty: '10', unitCost: '120' },
        STAFF_WINDOW
      )
      expect(res).toEqual({
        ok: true,
        level: { itemId: id, warehouseId: main, qty: '10.0000', avgCost: '120.0000' },
      })
      expect(Object.keys(res)).toEqual(['ok', 'level'])
      expect(Object.keys(res.level as object)).toEqual(['itemId', 'warehouseId', 'qty', 'avgCost'])
      const moves = await backend.sql<Record<string, unknown> & { id: string }>(
        'SELECT * FROM stock_movements'
      )
      expect(moves).toEqual([
        {
          id: NANOID,
          ts_utc: T0,
          item_id: id,
          warehouse_id: main,
          qty_in: '10.0000',
          qty_out: '0.0000',
          unit_cost: '120.0000',
          ref_type: null,
          ref_id: null,
          // TS quirk: the receive / issue handlers pass createdByUserId null.
          created_by_user_id: null,
        },
      ])
      const mid = moves[0]?.id as string
      expect(await auditRows(backend, 'stock_movement')).toEqual([
        {
          actor: staffId,
          entityId: mid,
          action: 'create',
          before: null,
          after: {
            id: mid,
            itemId: id,
            warehouseId: main,
            qtyIn: '10.0000',
            qtyOut: '0.0000',
            unitCost: '120.0000',
          },
          ts: T0,
        },
      ])
    })

    it('moving average: default cost when unitCost is omitted; ref fields stored', async () => {
      const id = await newItem(backend, { sku: 'A-1', name: 'A', defaultCost: '100' })
      const main = await mainWarehouse(backend)
      await receive(backend, id, main, '10', '120')
      const res = await c('inventory:receiveStock', {
        itemId: id,
        warehouseId: main,
        qty: '5',
        refType: 'manual',
        refId: 'R-1',
      })
      // (10 × 120 + 5 × 100) / 15 = 113.3333…
      expect(res).toEqual({
        ok: true,
        level: { itemId: id, warehouseId: main, qty: '15.0000', avgCost: '113.3333' },
      })
      expect(
        await backend.sql(
          'SELECT qty_in, unit_cost, ref_type, ref_id FROM stock_movements ORDER BY rowid'
        )
      ).toEqual([
        { qty_in: '10.0000', unit_cost: '120.0000', ref_type: null, ref_id: null },
        { qty_in: '5.0000', unit_cost: '100.0000', ref_type: 'manual', ref_id: 'R-1' },
      ])
    })

    it('rounding: 4 dp half-up, and the next average starts from the stored rounded value', async () => {
      const id = await newItem(backend, { sku: 'R-1', name: 'R' })
      const main = await mainWarehouse(backend)
      expect(await receive(backend, id, main, '2', '1.00005')).toEqual({
        ok: true,
        level: { itemId: id, warehouseId: main, qty: '2.0000', avgCost: '1.0001' },
      })
      // (2 × 1.0001 + 2 × 0) / 4 = 0.50005 → 0.5001 (the exact 1.00005 would give 0.5000).
      expect(await receive(backend, id, main, '2', '0')).toEqual({
        ok: true,
        level: { itemId: id, warehouseId: main, qty: '4.0000', avgCost: '0.5001' },
      })
      expect(
        await backend.sql('SELECT qty_in, unit_cost FROM stock_movements ORDER BY rowid')
      ).toEqual([
        { qty_in: '2.0000', unit_cost: '1.0001' },
        { qty_in: '2.0000', unit_cost: '0.0000' },
      ])
    })

    it('large quantities: 15-digit receipts, the average rounds up to 1.0000', async () => {
      const id = await newItem(backend, { sku: 'L-1', name: 'L' })
      const main = await mainWarehouse(backend)
      expect(await receive(backend, id, main, '999999999999999', '1')).toEqual({
        ok: true,
        level: { itemId: id, warehouseId: main, qty: '999999999999999.0000', avgCost: '1.0000' },
      })
      // 999999999999999 / 1000000000000000 = 0.999999999999999 → 1.0000
      expect(await receive(backend, id, main, '1', '0')).toEqual({
        ok: true,
        level: { itemId: id, warehouseId: main, qty: '1000000000000000.0000', avgCost: '1.0000' },
      })
      expect(await receive(backend, id, main, '0.5', '999999999999999.9999')).toEqual({
        ok: true,
        level: {
          itemId: id,
          warehouseId: main,
          qty: '1000000000000000.5000',
          avgCost: '1.5000',
        },
      })
    })

    it('TS quirk: a quantity below 0.00005 is stored as 0.0000 on the movement and the level', async () => {
      const id = await newItem(backend, { sku: 'T-1', name: 'T' })
      const main = await mainWarehouse(backend)
      expect(await receive(backend, id, main, '0.00001', '5')).toEqual({
        ok: true,
        level: { itemId: id, warehouseId: main, qty: '0.0000', avgCost: '5.0000' },
      })
      expect(await backend.sql('SELECT qty_in FROM stock_movements')).toEqual([
        { qty_in: '0.0000' },
      ])
    })

    it('refusals: unknown / deleted item answers ITEM_NOT_FOUND; nothing written', async () => {
      const main = await mainWarehouse(backend)
      const gone = await newItem(backend, { sku: 'G-1', name: 'G' })
      await ok(backend, 'inventory:softDeleteItem', { id: gone })
      await expectRefused(
        backend,
        'inventory:receiveStock',
        { itemId: 'nope', warehouseId: main, qty: '1' },
        notFound('item_not_found: nope')
      )
      await expectRefused(
        backend,
        'inventory:receiveStock',
        { itemId: gone, warehouseId: main, qty: '1' },
        notFound(`item_not_found: ${gone}`)
      )
    })

    it('unmapped failures: service item, unknown warehouse, a "-0" cost; nothing written', async () => {
      const main = await mainWarehouse(backend)
      const svc = await newItem(backend, { sku: 'S-1', name: 'S', itemType: 'service' })
      const id = await newItem(backend, { sku: 'A-1', name: 'A' })
      const before = await dbState(backend)
      expect(
        await invokeOutcome(
          backend,
          'inventory:receiveStock',
          { itemId: svc, warehouseId: main, qty: '1' },
          ADMIN_WINDOW
        )
      ).toEqual({ kind: 'failure', message: `service_item_has_no_stock: ${svc}` })
      expect(
        await invokeOutcome(
          backend,
          'inventory:receiveStock',
          { itemId: id, warehouseId: 'nope', qty: '1' },
          ADMIN_WINDOW
        )
      ).toEqual({ kind: 'failure', message: 'FOREIGN KEY constraint failed' })
      // TS quirk: '-0' passes the schema but decimal.js calls it negative.
      expect(
        await invokeOutcome(
          backend,
          'inventory:receiveStock',
          { itemId: id, warehouseId: main, qty: '1', unitCost: '-0' },
          ADMIN_WINDOW
        )
      ).toEqual({ kind: 'failure', message: 'invalid_unit_cost: -0' })
      expect(await dbState(backend)).toEqual(before)
    })

    it('TS quirk: a refused receipt still creates the MAIN warehouse', async () => {
      const res = await c('inventory:receiveStock', { itemId: 'nope', warehouseId: 'w', qty: '1' })
      expect(res).toEqual(notFound('item_not_found: nope'))
      expect(await backend.sql('SELECT code, name, is_default FROM warehouses')).toEqual([
        { code: 'MAIN', name: 'Main Warehouse', is_default: 1 },
      ])
    })

    it('rejects malformed payloads', async () => {
      const id = await newItem(backend, { sku: 'A-1', name: 'A' })
      const main = await mainWarehouse(backend)
      const base = { itemId: id, warehouseId: main, qty: '1' }
      await expectInvalid(backend, 'inventory:receiveStock', [
        {},
        { warehouseId: main, qty: '1' },
        { ...base, itemId: '' },
        { itemId: id, qty: '1' },
        { ...base, warehouseId: '' },
        { itemId: id, warehouseId: main },
        { ...base, qty: '0' },
        { ...base, qty: '0.000' },
        { ...base, qty: '-0' },
        { ...base, qty: '-1' },
        { ...base, qty: 1 },
        { ...base, qty: '1e3' },
        { ...base, qty: '1234567890123456' },
        { ...base, qty: '1.12345678901' },
        { ...base, qty: '.5' },
        { ...base, unitCost: '-1' },
        { ...base, unitCost: 'x' },
        { ...base, refType: 5 },
        { ...base, refId: null },
      ])
    })
  })

  // ── inventory:issueStock ─────────────────────────────────────────────────

  describe('inventory:issueStock', () => {
    it('issues at the moving average, keeps the average, audits', async () => {
      const id = await newItem(backend, { sku: 'A-1', name: 'A' })
      const main = await mainWarehouse(backend)
      await receive(backend, id, main, '10', '120')
      await backend.setNow(T0 + 1)
      const res = await c(
        'inventory:issueStock',
        { itemId: id, warehouseId: main, qty: '4', refType: 'manual', refId: 'X-9' },
        STAFF_WINDOW
      )
      expect(res).toEqual({
        ok: true,
        level: { itemId: id, warehouseId: main, qty: '6.0000', avgCost: '120.0000' },
      })
      expect(Object.keys(res)).toEqual(['ok', 'level'])
      const moves = await backend.sql<Record<string, unknown> & { id: string }>(
        'SELECT * FROM stock_movements ORDER BY rowid'
      )
      expect(moves[1]).toEqual({
        id: NANOID,
        ts_utc: T0 + 1,
        item_id: id,
        warehouse_id: main,
        qty_in: '0.0000',
        qty_out: '4.0000',
        unit_cost: '120.0000',
        ref_type: 'manual',
        ref_id: 'X-9',
        created_by_user_id: null,
      })
      const mid = moves[1]?.id as string
      expect((await auditRows(backend, 'stock_movement'))[1]).toEqual({
        actor: staffId,
        entityId: mid,
        action: 'create',
        before: null,
        after: {
          id: mid,
          itemId: id,
          warehouseId: main,
          qtyIn: '0.0000',
          qtyOut: '4.0000',
          unitCost: '120.0000',
        },
        ts: T0 + 1,
      })
    })

    it('issuing everything leaves qty 0 and the old average; one more unit is refused', async () => {
      const id = await newItem(backend, { sku: 'A-1', name: 'A' })
      const main = await mainWarehouse(backend)
      await receive(backend, id, main, '3', '7.25')
      expect(await c('inventory:issueStock', { itemId: id, warehouseId: main, qty: '3' })).toEqual({
        ok: true,
        level: { itemId: id, warehouseId: main, qty: '0.0000', avgCost: '7.2500' },
      })
      await expectRefused(
        backend,
        'inventory:issueStock',
        { itemId: id, warehouseId: main, qty: '0.0001' },
        {
          ok: false,
          code: 'INVENTORY_INSUFFICIENT_STOCK',
          message: `insufficient_stock: item ${id} on-hand 0.0000 < requested 0.0001`,
        }
      )
    })

    it('rounding: 4-dp half-up on the movement and the remaining level', async () => {
      const id = await newItem(backend, { sku: 'R-1', name: 'R' })
      const main = await mainWarehouse(backend)
      await receive(backend, id, main, '2', '3')
      // TS quirk: the exact comparison refuses 2.00004 against 2.0000 but prints both as 2.0000.
      await expectRefused(
        backend,
        'inventory:issueStock',
        { itemId: id, warehouseId: main, qty: '2.00004' },
        {
          ok: false,
          code: 'INVENTORY_INSUFFICIENT_STOCK',
          message: `insufficient_stock: item ${id} on-hand 2.0000 < requested 2.0000`,
        }
      )
      // 2 − 1.00005 = 0.99995 → 1.0000 left, 1.0001 out (the two no longer add up to 2).
      expect(
        await c('inventory:issueStock', { itemId: id, warehouseId: main, qty: '1.00005' })
      ).toEqual({
        ok: true,
        level: { itemId: id, warehouseId: main, qty: '1.0000', avgCost: '3.0000' },
      })
      expect(
        await backend.sql('SELECT qty_out FROM stock_movements WHERE qty_out <> ? ORDER BY rowid', [
          '0.0000',
        ])
      ).toEqual([{ qty_out: '1.0001' }])
    })

    it('large quantities', async () => {
      const id = await newItem(backend, { sku: 'L-1', name: 'L' })
      const main = await mainWarehouse(backend)
      await receive(backend, id, main, '999999999999999', '2.5')
      expect(
        await c('inventory:issueStock', {
          itemId: id,
          warehouseId: main,
          qty: '999999999999998.9999',
        })
      ).toEqual({
        ok: true,
        level: { itemId: id, warehouseId: main, qty: '0.0001', avgCost: '2.5000' },
      })
    })

    it('refusals: no stock row, unknown / deleted item; nothing written', async () => {
      const id = await newItem(backend, { sku: 'A-1', name: 'A' })
      const main = await mainWarehouse(backend)
      await receive(backend, id, main, '1', '1')
      const gone = await newItem(backend, { sku: 'G-1', name: 'G' })
      await receive(backend, gone, main, '5', '1')
      await ok(backend, 'inventory:softDeleteItem', { id: gone })
      await expectRefused(
        backend,
        'inventory:issueStock',
        { itemId: id, warehouseId: 'nope', qty: '1' },
        {
          ok: false,
          code: 'INVENTORY_INSUFFICIENT_STOCK',
          message: `insufficient_stock: item ${id} on-hand 0.0000 < requested 1.0000`,
        }
      )
      await expectRefused(
        backend,
        'inventory:issueStock',
        { itemId: 'nope', warehouseId: main, qty: '1' },
        notFound('item_not_found: nope')
      )
      await expectRefused(
        backend,
        'inventory:issueStock',
        { itemId: gone, warehouseId: main, qty: '1' },
        notFound(`item_not_found: ${gone}`)
      )
    })

    it('a service item is an unmapped failure; nothing written', async () => {
      const main = await mainWarehouse(backend)
      const svc = await newItem(backend, { sku: 'S-1', name: 'S', itemType: 'service' })
      const before = await dbState(backend)
      expect(
        await invokeOutcome(
          backend,
          'inventory:issueStock',
          { itemId: svc, warehouseId: main, qty: '1' },
          ADMIN_WINDOW
        )
      ).toEqual({ kind: 'failure', message: `service_item_has_no_stock: ${svc}` })
      expect(await dbState(backend)).toEqual(before)
    })

    it('rejects malformed payloads', async () => {
      const id = await newItem(backend, { sku: 'A-1', name: 'A' })
      const main = await mainWarehouse(backend)
      await receive(backend, id, main, '5', '1')
      const base = { itemId: id, warehouseId: main, qty: '1' }
      await expectInvalid(backend, 'inventory:issueStock', [
        {},
        { ...base, itemId: '' },
        { itemId: id, qty: '1' },
        { itemId: id, warehouseId: main },
        { ...base, qty: '0' },
        { ...base, qty: '-0.0' },
        { ...base, qty: '-2' },
        { ...base, qty: 2 },
        { ...base, qty: 'NaN' },
        { ...base, qty: 'Infinity' },
        { ...base, refType: 1 },
        { ...base, refId: false },
      ])
    })
  })

  // ── inventory:getStockLevel ──────────────────────────────────────────────

  describe('inventory:getStockLevel', () => {
    it('returns the level, or null for any missing pair', async () => {
      const id = await newItem(backend, { sku: 'A-1', name: 'A' })
      const main = await mainWarehouse(backend)
      expect(await c('inventory:getStockLevel', { itemId: id, warehouseId: main })).toEqual({
        ok: true,
        level: null,
      })
      await receive(backend, id, main, '2.5', '4')
      const res = await c(
        'inventory:getStockLevel',
        { itemId: id, warehouseId: main },
        STAFF_WINDOW
      )
      expect(res).toEqual({
        ok: true,
        level: { itemId: id, warehouseId: main, qty: '2.5000', avgCost: '4.0000' },
      })
      expect(Object.keys(res)).toEqual(['ok', 'level'])
      expect(await c('inventory:getStockLevel', { itemId: 'nope', warehouseId: 'nope' })).toEqual({
        ok: true,
        level: null,
      })
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid(backend, 'inventory:getStockLevel', [
        {},
        { itemId: 'a' },
        { warehouseId: 'w' },
        { itemId: '', warehouseId: 'w' },
        { itemId: 'a', warehouseId: '' },
        { itemId: 1, warehouseId: 'w' },
      ])
    })
  })

  // ── inventory:listStockLevels ────────────────────────────────────────────

  describe('inventory:listStockLevels', () => {
    async function scenario() {
      const main = await mainWarehouse(backend)
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      const a = await newItem(backend, { sku: 'A-1', name: 'Alpha', minQty: '5' })
      const b = await newItem(backend, { sku: 'B-1', name: 'Beta', uom: 'kg' })
      const cc = await newItem(backend, { sku: 'C-1', name: 'Gamma', minQty: '10' })
      await newItem(backend, { sku: 'S-1', name: 'Service', itemType: 'service', minQty: '1' })
      const d = await newItem(backend, { sku: 'D-1', name: 'Deleted' })
      await receive(backend, a, main, '3', '10')
      await receive(backend, a, w2, '4', '20')
      await receive(backend, b, main, '2', '7.5')
      await receive(backend, d, main, '1', '1')
      await ok(backend, 'inventory:softDeleteItem', { id: d })
      return { main, w2, a, b, cc, d }
    }

    function level(
      itemId: string,
      warehouseId: string,
      qty: string,
      avgCost: string,
      sku: string,
      name: string,
      uom: string,
      minQty: string | null,
      stockValue: string,
      isLow: boolean
    ) {
      return { itemId, warehouseId, qty, avgCost, sku, name, uom, minQty, stockValue, isLow }
    }

    function total(
      itemId: string,
      sku: string,
      name: string,
      uom: string,
      qty: string,
      avgCost: string,
      stockValue: string,
      minQty: string | null,
      isLow: boolean
    ) {
      return { itemId, sku, name, uom, qty, avgCost, stockValue, minQty, isLow }
    }

    it('all warehouses: levels by SKU (deleted items included), totals for live stock items', async () => {
      const { main, w2, a, b, cc, d } = await scenario()
      const res = await c('inventory:listStockLevels', {}, STAFF_WINDOW)
      expect(Object.keys(res)).toEqual(['ok', 'levels', 'totals'])
      const levels = res.levels as Array<{ sku: string; warehouseId: string }>
      // Rows of one SKU in several warehouses have no defined order (ORDER BY sku only).
      const sorted = [...levels].sort((x, y) =>
        x.sku === y.sku ? (x.warehouseId < y.warehouseId ? -1 : 1) : 0
      )
      const aRows = [
        level(a, main, '3.0000', '10.0000', 'A-1', 'Alpha', 'pcs', '5', '30.0000', true),
        level(a, w2, '4.0000', '20.0000', 'A-1', 'Alpha', 'pcs', '5', '80.0000', true),
      ].sort((x, y) => (x.warehouseId < y.warehouseId ? -1 : 1))
      expect(sorted).toEqual([
        ...aRows,
        level(b, main, '2.0000', '7.5000', 'B-1', 'Beta', 'kg', null, '15.0000', false),
        // TS quirk: the levels list joins items without the deleted_at filter.
        level(d, main, '1.0000', '1.0000', 'D-1', 'Deleted', 'pcs', null, '1.0000', false),
      ])
      expect(Object.keys(levels[0] as object)).toEqual([
        'itemId',
        'warehouseId',
        'qty',
        'avgCost',
        'sku',
        'name',
        'uom',
        'minQty',
        'stockValue',
        'isLow',
      ])
      expect(res.totals).toEqual([
        // 110 / 7 = 15.714285… → 15.7143; 7 > 5 so not low in total.
        total(a, 'A-1', 'Alpha', 'pcs', '7.0000', '15.7143', '110.0000', '5', false),
        total(b, 'B-1', 'Beta', 'kg', '2.0000', '7.5000', '15.0000', null, false),
        total(cc, 'C-1', 'Gamma', 'pcs', '0.0000', '0.0000', '0.0000', '10', true),
      ])
      expect(Object.keys((res.totals as object[])[0] as object)).toEqual([
        'itemId',
        'sku',
        'name',
        'uom',
        'qty',
        'avgCost',
        'stockValue',
        'minQty',
        'isLow',
      ])
    })

    it('one warehouse; an unknown or empty warehouse id', async () => {
      const { main, w2, a, b, cc } = await scenario()
      expect(await c('inventory:listStockLevels', { warehouseId: w2 })).toEqual({
        ok: true,
        levels: [level(a, w2, '4.0000', '20.0000', 'A-1', 'Alpha', 'pcs', '5', '80.0000', true)],
        totals: [
          total(a, 'A-1', 'Alpha', 'pcs', '4.0000', '20.0000', '80.0000', '5', true),
          total(b, 'B-1', 'Beta', 'kg', '0.0000', '0.0000', '0.0000', null, false),
          total(cc, 'C-1', 'Gamma', 'pcs', '0.0000', '0.0000', '0.0000', '10', true),
        ],
      })
      expect((await c('inventory:listStockLevels', { warehouseId: main })).totals).toEqual([
        total(a, 'A-1', 'Alpha', 'pcs', '3.0000', '10.0000', '30.0000', '5', true),
        total(b, 'B-1', 'Beta', 'kg', '2.0000', '7.5000', '15.0000', null, false),
        total(cc, 'C-1', 'Gamma', 'pcs', '0.0000', '0.0000', '0.0000', '10', true),
      ])
      expect(await c('inventory:listStockLevels', { warehouseId: 'nope' })).toEqual({
        ok: true,
        levels: [],
        totals: [
          total(a, 'A-1', 'Alpha', 'pcs', '0.0000', '0.0000', '0.0000', '5', true),
          total(b, 'B-1', 'Beta', 'kg', '0.0000', '0.0000', '0.0000', null, false),
          total(cc, 'C-1', 'Gamma', 'pcs', '0.0000', '0.0000', '0.0000', '10', true),
        ],
      })
      // TS quirk: an empty warehouseId passes the schema and means "every warehouse".
      const all = await c('inventory:listStockLevels', {})
      const empty = await c('inventory:listStockLevels', { warehouseId: '' })
      expect(empty.totals).toEqual(all.totals)
      expect((empty.levels as unknown[]).length).toBe(4)
    })

    it('low-stock boundary and value rounding', async () => {
      const main = await mainWarehouse(backend)
      const eq = await newItem(backend, { sku: 'E-1', name: 'Eq', minQty: '3' })
      const above = await newItem(backend, { sku: 'E-2', name: 'Above', minQty: '2.9999' })
      const tiny = await newItem(backend, { sku: 'E-3', name: 'Tiny' })
      await receive(backend, eq, main, '3', '1')
      await receive(backend, above, main, '3', '1')
      // 0.5 × 0.0001 = 0.00005 → 0.0001 (half-up)
      await receive(backend, tiny, main, '0.5', '0.0001')
      const res = await c('inventory:listStockLevels', { warehouseId: main })
      expect(res).toEqual({
        ok: true,
        levels: [
          level(eq, main, '3.0000', '1.0000', 'E-1', 'Eq', 'pcs', '3', '3.0000', true),
          level(above, main, '3.0000', '1.0000', 'E-2', 'Above', 'pcs', '2.9999', '3.0000', false),
          level(tiny, main, '0.5000', '0.0001', 'E-3', 'Tiny', 'pcs', null, '0.0001', false),
        ],
        totals: [
          total(eq, 'E-1', 'Eq', 'pcs', '3.0000', '1.0000', '3.0000', '3', true),
          total(above, 'E-2', 'Above', 'pcs', '3.0000', '1.0000', '3.0000', '2.9999', false),
          // Totals keep the exact value 0.00005, so the average is 0.00005 / 0.5 = 0.0001.
          total(tiny, 'E-3', 'Tiny', 'pcs', '0.5000', '0.0001', '0.0001', null, false),
        ],
      })
    })

    it('empty database', async () => {
      expect(await c('inventory:listStockLevels', {})).toEqual({ ok: true, levels: [], totals: [] })
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid(backend, 'inventory:listStockLevels', [null, { warehouseId: 5 }])
    })
  })

  // ── inventory:listStockMovements ─────────────────────────────────────────

  describe('inventory:listStockMovements', () => {
    it('newest first, with limit; unknown item is empty', async () => {
      const id = await newItem(backend, { sku: 'A-1', name: 'A' })
      const other = await newItem(backend, { sku: 'B-1', name: 'B' })
      const main = await mainWarehouse(backend)
      await receive(backend, id, main, '5', '2')
      await backend.setNow(T0 + 10)
      await ok(backend, 'inventory:issueStock', { itemId: id, warehouseId: main, qty: '1.5' })
      await backend.setNow(T0 + 20)
      await receive(backend, id, main, '1', '3', { refType: 'manual', refId: 'M-1' })
      await receive(backend, other, main, '1', '1')
      const ids = (
        await backend.sql<{ id: string }>(
          'SELECT id FROM stock_movements WHERE item_id = ? ORDER BY rowid',
          [id]
        )
      ).map((r) => r.id)
      const mv = (
        i: number,
        tsUtc: number,
        qtyIn: string,
        qtyOut: string,
        unitCost: string,
        refType: string | null = null,
        refId: string | null = null
      ) => ({
        id: ids[i],
        tsUtc,
        itemId: id,
        warehouseId: main,
        qtyIn,
        qtyOut,
        unitCost,
        refType,
        refId,
        createdByUserId: null,
      })
      const res = await c('inventory:listStockMovements', { itemId: id }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        movements: [
          mv(2, T0 + 20, '1.0000', '0.0000', '3.0000', 'manual', 'M-1'),
          mv(1, T0 + 10, '0.0000', '1.5000', '2.0000'),
          mv(0, T0, '5.0000', '0.0000', '2.0000'),
        ],
      })
      expect(Object.keys(res)).toEqual(['ok', 'movements'])
      expect(Object.keys((res.movements as object[])[0] as object)).toEqual(MOVEMENT_KEYS)
      expect(await c('inventory:listStockMovements', { itemId: id, limit: 2 })).toEqual({
        ok: true,
        movements: [
          mv(2, T0 + 20, '1.0000', '0.0000', '3.0000', 'manual', 'M-1'),
          mv(1, T0 + 10, '0.0000', '1.5000', '2.0000'),
        ],
      })
      expect(await c('inventory:listStockMovements', { itemId: 'nope' })).toEqual({
        ok: true,
        movements: [],
      })
    })

    it('ties on the timestamp are ordered by id descending', async () => {
      const id = await newItem(backend, { sku: 'A-1', name: 'A' })
      const main = await mainWarehouse(backend)
      for (let i = 0; i < 6; i += 1) await receive(backend, id, main, '1', String(i))
      const ids = (await backend.sql<{ id: string }>('SELECT id FROM stock_movements')).map(
        (r) => r.id
      )
      const res = await c('inventory:listStockMovements', { itemId: id })
      expect((res.movements as Array<{ id: string }>).map((m) => m.id)).toEqual(
        [...ids].sort().reverse()
      )
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid(backend, 'inventory:listStockMovements', [
        {},
        { itemId: '' },
        { itemId: 'a', limit: 0 },
        { itemId: 'a', limit: -1 },
        { itemId: 'a', limit: 1.5 },
        { itemId: 'a', limit: '5' },
      ])
    })
  })

  // ── access ───────────────────────────────────────────────────────────────

  describe('access', () => {
    it('every inventory channel refuses a window with no session and writes nothing', async () => {
      const before = await dbState(backend)
      for (const [channel, payload] of ALL_CHANNELS) {
        const res = await c(channel, payload, GUEST_WINDOW)
        expect({ channel, res }).toEqual({
          channel,
          res: {
            ok: false,
            code: 'UNAUTHENTICATED',
            reason: 'UNAUTHENTICATED',
            message: `Sign in required for "${channel}"`,
          },
        })
      }
      expect(await dbState(backend)).toEqual(before)
    })

    it('the guard runs before validation', async () => {
      const res = await c('inventory:createItem', { name: '' }, GUEST_WINDOW)
      expect({ ok: res.ok, code: res.code }).toEqual({ ok: false, code: 'UNAUTHENTICATED' })
    })

    it('staff: no inventory channel needs the admin role', async () => {
      const S = STAFF_WINDOW
      const main = await mainWarehouse(backend)
      const item = await newItem(backend, { sku: 'F-1', name: 'Free', defaultCost: '2' }, S)
      const extra = await newItem(backend, { sku: 'F-2', name: 'Free 2' }, S)
      const results: Array<[string, unknown]> = []
      const run = async (channel: string, payload: unknown) => {
        const res = await c(channel, payload, S)
        results.push([channel, res.ok])
        return res
      }
      await run('inventory:listItems', {})
      await run('inventory:updateItem', { id: item, name: 'Free item' })
      await run('inventory:receiveStock', { itemId: item, warehouseId: main, qty: '10' })
      await run('inventory:issueStock', { itemId: item, warehouseId: main, qty: '1' })
      await run('inventory:getStockLevel', { itemId: item, warehouseId: main })
      await run('inventory:listStockLevels', {})
      await run('inventory:listStockMovements', { itemId: item })
      await run('inventory:getDefaultWarehouse', {})
      await run('inventory:listWarehouses', {})
      const wh = await run('inventory:createWarehouse', { code: 'F2', name: 'Free WH' })
      const w2 = (wh.warehouse as { id: string }).id
      await run('inventory:updateWarehouse', { id: w2, name: 'Free WH 2' })
      const adj = await run('inventory:createAdjustment', {
        warehouseId: main,
        kind: 'adjustment',
        lines: [{ itemId: item, countedQty: '8' }],
      })
      const adjId = (adj.adjustment as { id: string }).id
      await run('inventory:updateAdjustment', { id: adjId, reason: 'hitung ulang' })
      await run('inventory:postAdjustment', { id: adjId })
      await run('inventory:listAdjustments', {})
      await run('inventory:getAdjustment', { id: adjId })
      const trf = await run('inventory:createTransfer', {
        fromWarehouseId: main,
        toWarehouseId: w2,
        lines: [{ itemId: item, qty: '2' }],
      })
      const trfId = (trf.transfer as { id: string }).id
      await run('inventory:updateTransfer', { id: trfId, note: 'pindah' })
      await run('inventory:postTransfer', { id: trfId })
      await run('inventory:listTransfers', {})
      await run('inventory:getTransfer', { id: trfId })
      const del = await run('inventory:createTransfer', {
        fromWarehouseId: main,
        toWarehouseId: w2,
        lines: [{ itemId: item, qty: '1' }],
      })
      await run('inventory:deleteTransfer', { id: (del.transfer as { id: string }).id })
      await run('inventory:getStockCard', { itemId: item })
      await run('inventory:softDeleteItem', { id: extra })
      expect(results.every(([, okFlag]) => okFlag === true)).toBe(true)
      expect(new Set(['inventory:createItem', ...results.map(([ch]) => ch)])).toEqual(
        new Set(ALL_CHANNELS.map(([ch]) => ch))
      )
      expect(await stockRow(backend, item, main)).toEqual({ qty: '6.0000', avg_cost: '2.0000' })
      expect(await stockRow(backend, item, w2)).toEqual({ qty: '2.0000', avg_cost: '2.0000' })
    })
  })
})
