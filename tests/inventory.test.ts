/**
 * TDD tests for the inventory service (plan todo 18).
 *
 * Exercises the real `items` / `warehouses` / `stock_levels` /
 * `stock_movements` schema (via the generated `drizzle/0004_*.sql`
 * migration) and the real service in
 * `src/main/inventory/service.ts`. Each test opens a fresh
 * `:memory:` database, applies migrations, and closes the singleton
 * after — mirroring `tests/fx-arithmetic.test.ts`.
 *
 * Plan-mandated cases (Wave 3, todo 18 acceptance):
 *   (a) receiveStock inserts one movement + updates stock_levels
 *   (b) second receive with different unitCost updates avg_cost
 *       correctly via decimal.js (moving-average math pinned to an
 *       exact value)
 *   (c) issueStock decrements qty + records qty_out
 *   (d) rounding invariant: ending qty = start + Σqty_in − Σqty_out
 *       to 4 decimal places
 *   (e) insufficient_stock throws when issuing more than on-hand
 *   (f) soft-deleted item excluded from listItems default view
 *
 * Bonus cases:
 *   - ensureDefaultWarehouse creates the 'MAIN' warehouse on first
 *     use; subsequent calls are idempotent (INSERT OR IGNORE).
 *   - listItems maps DB snake_case → IPC camelCase (`defaultCost`,
 *     `isActive`).
 *   - createItem writes an audit_log row with action 'create' for
 *     the item entity.
 */
import { resolve } from 'node:path'
import Decimal from 'decimal.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import {
  createItem,
  ensureDefaultWarehouse,
  getItem,
  getStockLevel,
  getStockMovements,
  InsufficientStockError,
  issueStock,
  listItems,
  receiveStock,
  softDeleteItem,
  updateItem,
} from '../src/main/inventory/service'
import {
  handleInventoryCreateItem,
  handleInventoryGetDefaultWarehouse,
  handleInventoryGetStockLevel,
  handleInventoryIssueStock,
  handleInventoryListItems,
  handleInventoryReceiveStock,
} from '../src/main/ipc/inventory-handler'
import { validateIpcResponse } from '../src/shared/ipc'

describe('inventory service (todo 18 — items + warehouses + stock_levels + stock_movements)', () => {
  beforeEach(() => {
    closeDb()
    initDb(':memory:')
    applyMigrations(getDb(), resolve('./drizzle'))
  })

  afterEach(() => {
    // Drain any pending audit-writer queue before closing the DB so a
    // setImmediate flush never fires against a closed handle.
    flushSync()
    resetAuditWriterForTests()
    closeDb()
  })

  describe('ensureDefaultWarehouse', () => {
    it('creates the MAIN warehouse on first call, returns it on subsequent calls', () => {
      const first = ensureDefaultWarehouse()
      expect(first.code).toBe('MAIN')
      expect(first.isDefault).toBe(1)
      expect(first.id).toBeTruthy()

      const second = ensureDefaultWarehouse()
      expect(second.id).toBe(first.id)

      // Exactly one row exists in the warehouses table.
      const count = getDb().prepare('SELECT COUNT(*) AS n FROM warehouses').get() as { n: number }
      expect(count.n).toBe(1)
    })
  })

  describe('createItem / listItems / getItem / updateItem / softDeleteItem', () => {
    it('createItem inserts an items row with default uom / default_cost / is_active; listItems returns it', () => {
      const item = createItem({ sku: 'SKU-1', name: 'Widget', createdByUserId: null })

      expect(item.sku).toBe('SKU-1')
      expect(item.name).toBe('Widget')
      expect(item.uom).toBe('pcs')
      expect(item.defaultCost).toBe('0')
      expect(item.isActive).toBe(true)

      const list = listItems({})
      expect(list).toHaveLength(1)
      expect(list[0]).toEqual(item)
    })

    it('listItems maps DB snake_case → IPC camelCase (defaultCost / isActive)', () => {
      const item = createItem({ sku: 'SKU-2', name: 'Gizmo', createdByUserId: null })

      const list = listItems({})
      expect(list[0]?.defaultCost).toBe('0')
      expect(list[0]?.isActive).toBe(true)
      expect(typeof list[0]?.defaultCost).toBe('string')
      expect(typeof list[0]?.isActive).toBe('boolean')

      // Map shape exactly matches the shared/ipc.ts inventoryItemSchema
      expect(Object.keys(list[0] ?? {}).sort()).toEqual(
        [
          'barcode',
          'defaultCost',
          'efakturCode',
          'efakturOpt',
          'efakturUnit',
          'expenseAccountId',
          'id',
          'isActive',
          'itemType',
          'minQty',
          'name',
          'sellPrice',
          'sku',
          'uom',
        ].sort()
      )

      // Sanity: the underlying DB row has snake_case columns
      const row = getDb()
        .prepare('SELECT default_cost, is_active FROM items WHERE id = ?')
        .get(item.id) as { default_cost: string; is_active: number }
      expect(row.default_cost).toBe('0')
      expect(row.is_active).toBe(1)
    })

    it('listItems supports pagination via limit + offset', () => {
      for (let i = 0; i < 5; i++) {
        createItem({ sku: `SKU-P-${i}`, name: `Item ${i}`, createdByUserId: null })
      }
      const page1 = listItems({ limit: 2, offset: 0 })
      const page2 = listItems({ limit: 2, offset: 2 })
      expect(page1).toHaveLength(2)
      expect(page2).toHaveLength(2)
      expect(page1[0]?.id).not.toBe(page2[0]?.id)
    })

    it('updateItem changes name + default_cost + is_active; persists to DB', () => {
      const item = createItem({
        sku: 'SKU-U',
        name: 'Before',
        uom: 'box',
        defaultCost: '10.00',
        createdByUserId: null,
      })

      const updated = updateItem(item.id, { name: 'After', defaultCost: '12.50' })
      expect(updated.name).toBe('After')
      expect(updated.defaultCost).toBe('12.50')

      const round = getItem(item.id)
      expect(round?.name).toBe('After')
      expect(round?.defaultCost).toBe('12.50')

      const dbRow = getDb()
        .prepare('SELECT updated_at, created_at FROM items WHERE id = ?')
        .get(item.id) as { updated_at: number; created_at: number }
      expect(dbRow.updated_at).toBeGreaterThanOrEqual(dbRow.created_at)
    })

    it('softDeleteItem sets deleted_at; listItems default view excludes it', () => {
      const item = createItem({ sku: 'SKU-D', name: 'Doomed', createdByUserId: null })
      expect(listItems({})).toHaveLength(1)

      softDeleteItem(item.id)

      // Default listItems excludes soft-deleted.
      expect(listItems({})).toHaveLength(0)

      // includeDeleted: true returns the row with isActive=false.
      const withDeleted = listItems({ includeDeleted: true })
      expect(withDeleted).toHaveLength(1)
      expect(withDeleted[0]?.id).toBe(item.id)
      expect(withDeleted[0]?.isActive).toBe(false)
    })

    it('createItem throws on duplicate SKU', () => {
      createItem({ sku: 'SKU-DUP', name: 'First', createdByUserId: null })
      expect(() => createItem({ sku: 'SKU-DUP', name: 'Second', createdByUserId: null })).toThrow(
        /already exists|unique/i
      )
    })
  })

  describe('receiveStock (a) + (b) + moving-average math', () => {
    it('(a) receiveStock inserts one movement with qty_in and updates stock_levels', () => {
      const item = createItem({ sku: 'SKU-R1', name: 'Receivable', createdByUserId: null })
      const warehouse = ensureDefaultWarehouse()

      receiveStock({
        itemId: item.id,
        warehouseId: warehouse.id,
        qty: '10',
        unitCost: '5.00',
        createdByUserId: null,
      })

      const movements = getStockMovements(item.id, {})
      expect(movements).toHaveLength(1)
      expect(movements[0]?.qtyIn).toBe('10.0000')
      expect(movements[0]?.qtyOut).toBe('0.0000')
      expect(movements[0]?.unitCost).toBe('5.0000')

      const level = getStockLevel(item.id, warehouse.id)
      expect(level?.qty).toBe('10.0000')
      expect(level?.avgCost).toBe('5.0000')
    })

    it('(b) second receive with different unitCost updates avg_cost via moving-average math', () => {
      const item = createItem({ sku: 'SKU-R2', name: 'Rec 2', createdByUserId: null })
      const warehouse = ensureDefaultWarehouse()

      // Receive 10 @ 5.00 → qty 10, avg 5.00
      receiveStock({
        itemId: item.id,
        warehouseId: warehouse.id,
        qty: '10',
        unitCost: '5.00',
        createdByUserId: null,
      })

      // Receive 10 @ 7.00 → new qty = 20, new avg = (10*5 + 10*7) / 20 = 6.00
      receiveStock({
        itemId: item.id,
        warehouseId: warehouse.id,
        qty: '10',
        unitCost: '7.00',
        createdByUserId: null,
      })

      const level = getStockLevel(item.id, warehouse.id)
      expect(level?.qty).toBe('20.0000')
      expect(level?.avgCost).toBe('6.0000')

      // Pin to a non-trivial 4-dp value:
      // Receive 5 @ 9.00 → new qty = 25, new avg = (20*6 + 5*9) / 25 = 165/25 = 6.6000
      receiveStock({
        itemId: item.id,
        warehouseId: warehouse.id,
        qty: '5',
        unitCost: '9.00',
        createdByUserId: null,
      })

      const final = getStockLevel(item.id, warehouse.id)
      expect(final?.qty).toBe('25.0000')
      expect(final?.avgCost).toBe('6.6000')
    })

    it('receiveStock defaults unitCost to the item defaultCost when omitted', () => {
      const item = createItem({
        sku: 'SKU-RD',
        name: 'Default-cost',
        defaultCost: '4.25',
        createdByUserId: null,
      })
      const warehouse = ensureDefaultWarehouse()

      receiveStock({
        itemId: item.id,
        warehouseId: warehouse.id,
        qty: '8',
        createdByUserId: null,
      })

      const level = getStockLevel(item.id, warehouse.id)
      expect(level?.qty).toBe('8.0000')
      expect(level?.avgCost).toBe('4.2500')

      const ms = getStockMovements(item.id, {})
      expect(ms[0]?.unitCost).toBe('4.2500')
    })

    it('receiveStock rejects qty of zero', () => {
      const item = createItem({ sku: 'SKU-RZ', name: 'Zero qty', createdByUserId: null })
      const warehouse = ensureDefaultWarehouse()
      expect(() =>
        receiveStock({
          itemId: item.id,
          warehouseId: warehouse.id,
          qty: '0',
          unitCost: '1',
          createdByUserId: null,
        })
      ).toThrow()
    })
  })

  describe('issueStock (c) + insufficient_stock (e)', () => {
    it('(c) issueStock decrements qty + records qty_out (avg_cost unchanged)', () => {
      const item = createItem({ sku: 'SKU-I1', name: 'Issuable', createdByUserId: null })
      const warehouse = ensureDefaultWarehouse()

      receiveStock({
        itemId: item.id,
        warehouseId: warehouse.id,
        qty: '10',
        unitCost: '5.00',
        createdByUserId: null,
      })

      issueStock({
        itemId: item.id,
        warehouseId: warehouse.id,
        qty: '3',
        createdByUserId: null,
      })

      const level = getStockLevel(item.id, warehouse.id)
      expect(level?.qty).toBe('7.0000')
      // avg_cost unchanged — FIFO/Average both consume moving-average for stock-out value.
      expect(level?.avgCost).toBe('5.0000')

      const movements = getStockMovements(item.id, {})
      expect(movements).toHaveLength(2)
      const issue = movements.find((m) => m.qtyOut !== '0.0000')
      expect(issue?.qtyOut).toBe('3.0000')
      expect(issue?.qtyIn).toBe('0.0000')
    })

    it('(e) issueStock throws InsufficientStockError when qty > on-hand', () => {
      const item = createItem({ sku: 'SKU-I2', name: 'Insufficient', createdByUserId: null })
      const warehouse = ensureDefaultWarehouse()

      receiveStock({
        itemId: item.id,
        warehouseId: warehouse.id,
        qty: '5',
        unitCost: '1.00',
        createdByUserId: null,
      })

      expect(() =>
        issueStock({
          itemId: item.id,
          warehouseId: warehouse.id,
          qty: '10',
          createdByUserId: null,
        })
      ).toThrow(InsufficientStockError)

      // Level is unchanged after a failed issue (no partial decrement).
      const level = getStockLevel(item.id, warehouse.id)
      expect(level?.qty).toBe('5.0000')
    })

    it('issueStock throws when on-hand is zero', () => {
      const item = createItem({ sku: 'SKU-I3', name: 'Empty', createdByUserId: null })
      const warehouse = ensureDefaultWarehouse()
      expect(() =>
        issueStock({
          itemId: item.id,
          warehouseId: warehouse.id,
          qty: '1',
          createdByUserId: null,
        })
      ).toThrow(InsufficientStockError)
    })
  })

  describe('(d) Decimal arithmetic rounding invariant', () => {
    it('ending qty = start + Σqty_in − Σqty_out to 4 decimal places', () => {
      const item = createItem({ sku: 'SKU-DR', name: 'Decimal', createdByUserId: null })
      const warehouse = ensureDefaultWarehouse()

      // Series of mixed receives and issues.
      receiveStock({
        itemId: item.id,
        warehouseId: warehouse.id,
        qty: '100.1234',
        unitCost: '1.00',
        createdByUserId: null,
      })
      issueStock({
        itemId: item.id,
        warehouseId: warehouse.id,
        qty: '50.5',
        createdByUserId: null,
      })
      receiveStock({
        itemId: item.id,
        warehouseId: warehouse.id,
        qty: '25.0001',
        unitCost: '2.00',
        createdByUserId: null,
      })
      issueStock({
        itemId: item.id,
        warehouseId: warehouse.id,
        qty: '12.34',
        createdByUserId: null,
      })
      receiveStock({
        itemId: item.id,
        warehouseId: warehouse.id,
        qty: '0.0001',
        unitCost: '3.00',
        createdByUserId: null,
      })

      // Sum via decimal.js: 100.1234 - 50.5 + 25.0001 - 12.34 + 0.0001 = 62.2836
      const movements = getStockMovements(item.id, {})
      let sumIn = new Decimal('0')
      let sumOut = new Decimal('0')
      for (const m of movements) {
        sumIn = sumIn.plus(m.qtyIn)
        sumOut = sumOut.plus(m.qtyOut)
      }
      const expected = sumIn.minus(sumOut).toFixed(4)

      const level = getStockLevel(item.id, warehouse.id)
      expect(level?.qty).toBe(expected)
    })
  })

  describe('audit log wiring', () => {
    it('createItem writes an audit_log row (entity=item, action=create)', () => {
      const item = createItem({ sku: 'SKU-AUD', name: 'Audited', createdByUserId: null })

      // audit() is setImmediate-batched; drain the queue then inspect.
      flushSync()
      resetAuditWriterForTests()

      const rows = getDb()
        .prepare(
          'SELECT entity, entity_id, action FROM audit_log WHERE entity = ? AND entity_id = ?'
        )
        .all('item', item.id) as { entity: string; entity_id: string; action: string }[]

      expect(rows).toHaveLength(1)
      expect(rows[0]?.action).toBe('create')
    })

    it('receiveStock writes an audit_log row for the stock_movement entity', () => {
      const item = createItem({ sku: 'SKU-SM', name: 'StockMover', createdByUserId: null })
      const warehouse = ensureDefaultWarehouse()

      receiveStock({
        itemId: item.id,
        warehouseId: warehouse.id,
        qty: '5',
        unitCost: '2.50',
        createdByUserId: null,
      })

      // Drain the queue and inspect.
      flushSync()
      resetAuditWriterForTests()

      const movements = getDb()
        .prepare('SELECT id FROM stock_movements WHERE item_id = ?')
        .all(item.id) as { id: string }[]
      expect(movements).toHaveLength(1)
      const movementId = movements[0]?.id

      const audits = getDb()
        .prepare(
          'SELECT entity, entity_id, action FROM audit_log WHERE entity = ? AND entity_id = ?'
        )
        .all('stock_movement', movementId) as {
        entity: string
        entity_id: string
        action: string
      }[]
      expect(audits).toHaveLength(1)
      expect(audits[0]?.action).toBe('create')
    })
  })

  describe('IPC integration', () => {
    it('handleInventoryCreateItem returns the shared response shape exactly', () => {
      const response = handleInventoryCreateItem({ sku: 'SKU-IPC', name: 'Ipc Item' })
      const validation = validateIpcResponse('inventory:createItem', response)
      expect(validation.ok).toBe(true)
    })

    it('handleInventoryListItems lists items in the shared camelCase shape', () => {
      handleInventoryCreateItem({ sku: 'SKU-IPC-L', name: 'Listed' })
      const response = handleInventoryListItems({})
      const validation = validateIpcResponse('inventory:listItems', response)
      expect(validation.ok).toBe(true)
      if (validation.ok) {
        expect(validation.data.items).toHaveLength(1)
        expect(validation.data.items[0]?.sku).toBe('SKU-IPC-L')
      }
    })

    it('handleInventoryReceiveStock + handleInventoryGetStockLevel round-trip', () => {
      const created = handleInventoryCreateItem({ sku: 'SKU-IPC-R', name: 'Recv' })
      if (!created.ok) throw new Error('create failed')
      const itemId = created.item.id

      const warehouse = ensureDefaultWarehouse()
      const recv = handleInventoryReceiveStock({
        itemId,
        warehouseId: warehouse.id,
        qty: '10',
        unitCost: '5.00',
      })
      expect(recv.ok).toBe(true)
      if (!recv.ok) return

      const level = handleInventoryGetStockLevel({ itemId, warehouseId: warehouse.id })
      const validation = validateIpcResponse('inventory:getStockLevel', level)
      expect(validation.ok).toBe(true)
      if (validation.ok) {
        expect(validation.data.level?.qty).toBe('10.0000')
      }
    })

    it('handleInventoryIssueStock returns insufficient_stock when over-issuing', () => {
      const created = handleInventoryCreateItem({ sku: 'SKU-IPC-I', name: 'Issue' })
      if (!created.ok) throw new Error('create failed')
      const itemId = created.item.id
      const warehouse = ensureDefaultWarehouse()

      handleInventoryReceiveStock({ itemId, warehouseId: warehouse.id, qty: '2' })

      const issue = handleInventoryIssueStock({ itemId, warehouseId: warehouse.id, qty: '10' })
      expect(issue.ok).toBe(false)
      if (!issue.ok) expect(issue.code).toBe('INVENTORY_INSUFFICIENT_STOCK')
    })
  })

  describe('handleInventoryGetDefaultWarehouse (bug-1 fix)', () => {
    it('returns the row id of the seeded MAIN warehouse', () => {
      const warehouse = ensureDefaultWarehouse()
      const res = handleInventoryGetDefaultWarehouse({})
      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(res.warehouse.id).toBe(warehouse.id)
      expect(res.warehouse.code).toBe('MAIN')
    })

    it('round-trips through the shared IPC response schema', () => {
      const res = handleInventoryGetDefaultWarehouse({})
      const validation = validateIpcResponse('inventory:getDefaultWarehouse', res)
      expect(validation.ok).toBe(true)
    })
  })
})
