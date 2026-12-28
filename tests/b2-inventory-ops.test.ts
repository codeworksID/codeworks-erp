/**
 * B2 — inventory operations: item sellPrice / minQty, enriched stock
 * levels, warehouses CRUD, stock adjustment + opname (stock movements +
 * 1300 / 5300 journal, period lock), transfers (average cost, negative
 * stock blocked), stock card, and the idempotent 4200 / 5300 seed.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  closePeriod,
  getAccount,
  getAccountBalance,
  SEED_CHART_ACCOUNTS,
  seedChartOfAccounts,
} from '../src/main/accounting/service'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import {
  createAdjustment,
  createTransfer,
  createWarehouse,
  deleteTransfer,
  getStockCard,
  InventoryOpError,
  listAdjustments,
  listWarehouses,
  postAdjustment,
  postTransfer,
  updateAdjustment,
  updateTransfer,
  updateWarehouse,
} from '../src/main/inventory/operations'
import {
  createItem,
  ensureDefaultWarehouse,
  getStockLevel,
  issueStock,
  listItemStockTotals,
  listStockLevels,
  receiveStock,
  updateItem,
} from '../src/main/inventory/service'
import {
  handleInventoryCreateAdjustment,
  handleInventoryCreateWarehouse,
  handleInventoryDeleteTransfer,
  handleInventoryPostAdjustment,
  handleInventoryPostTransfer,
  handleInventoryUpdateTransfer,
  handleInventoryUpdateWarehouse,
} from '../src/main/ipc/b2-handler'
import { handleInventoryListStockLevels } from '../src/main/ipc/inventory-handler'
import { validateIpcResponse } from '../src/shared/ipc'

let main = ''

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
  main = ensureDefaultWarehouse().id
})

afterEach(() => {
  flushSync()
  resetAuditWriterForTests()
  closeDb()
})

function stocked(sku: string, qty: string, cost: string, minQty: string | null = null) {
  const item = createItem({ sku, name: sku, defaultCost: cost, minQty, createdByUserId: null })
  receiveStock({ itemId: item.id, warehouseId: main, qty, unitCost: cost, createdByUserId: null })
  return item
}

function journalLines(refType: string, refId: string) {
  return getDb()
    .prepare(
      `SELECT a.code, l.debit, l.credit FROM journal_entry_lines l
       JOIN journal_entries e ON e.id = l.journal_entry_id
       JOIN chart_of_accounts a ON a.id = l.account_id
       WHERE e.ref_type = ? AND e.ref_id = ? ORDER BY a.code`
    )
    .all(refType, refId)
}

describe('chart seed', () => {
  it('includes 4200 (revenue) and 5300 (expense) and adds them idempotently to an existing DB', () => {
    expect(SEED_CHART_ACCOUNTS.find((a) => a.code === '4200')?.type).toBe('revenue')
    expect(SEED_CHART_ACCOUNTS.find((a) => a.code === '5300')?.type).toBe('expense')
    getDb().prepare("DELETE FROM chart_of_accounts WHERE code IN ('4200', '5300')").run()
    expect(seedChartOfAccounts(getDb())).toBe(2)
    expect(seedChartOfAccounts(getDb())).toBe(0)
    expect(getAccount('5300')?.name).toBe('Selisih Persediaan')
  })
})

describe('items + stock levels', () => {
  it('stores sellPrice / minQty and reports stockValue + isLow per warehouse and in totals', () => {
    const a = stocked('A', '4', '250', '5')
    const b = stocked('B', '10', '100', '5')
    const c = createItem({
      sku: 'C',
      name: 'C',
      minQty: '1',
      sellPrice: '99',
      createdByUserId: null,
    })
    expect(c.sellPrice).toBe('99')
    expect(c.minQty).toBe('1')
    const updated = updateItem(b.id, { sellPrice: '150', minQty: null })
    expect(updated).toMatchObject({ sellPrice: '150', minQty: null })
    expect(() => updateItem(a.id, { sellPrice: '-1' })).toThrow(/invalid_sell_price/)

    const levels = listStockLevels(main)
    const la = levels.find((l) => l.itemId === a.id)
    expect(la).toMatchObject({ stockValue: '1000.0000', isLow: true, sku: 'A', minQty: '5' })
    expect(levels.find((l) => l.itemId === b.id)?.isLow).toBe(false)

    const totals = listItemStockTotals()
    // C has no stock row at all but a threshold → low with qty 0.
    expect(totals.find((t) => t.itemId === c.id)).toMatchObject({ qty: '0.0000', isLow: true })
    const res = handleInventoryListStockLevels({})
    expect(validateIpcResponse('inventory:listStockLevels', res).ok).toBe(true)
    expect(res.totals?.length).toBe(3)
  })
})

describe('warehouses', () => {
  it('create / update / list; MAIN code fixed; duplicate code rejected', () => {
    const w = createWarehouse({ code: 'gdg-2', name: 'Gudang 2' })
    expect(w).toMatchObject({ code: 'GDG-2', isDefault: false, isSystem: false })
    expect(handleInventoryCreateWarehouse({ code: 'GDG-2', name: 'x' })).toMatchObject({
      ok: false,
      code: 'INVENTORY_DUPLICATE_CODE',
    })
    expect(handleInventoryUpdateWarehouse({ id: main, code: 'OTHER' })).toMatchObject({
      ok: false,
      code: 'INVENTORY_INVALID_INPUT',
    })
    updateWarehouse({ id: w.id, name: 'Gudang Dua', isDefault: true })
    const list = listWarehouses()
    expect(list).toHaveLength(2)
    expect(list.filter((x) => x.isDefault).map((x) => x.id)).toEqual([w.id])
    expect(list.find((x) => x.id === main)?.isSystem).toBe(true)
  })

  it('repairs an install left without a default warehouse', () => {
    getDb().prepare('UPDATE warehouses SET is_default = 0').run()
    expect(ensureDefaultWarehouse().isDefault).toBe(1)
    expect(
      listWarehouses()
        .filter((x) => x.isDefault)
        .map((x) => x.id)
    ).toEqual([main])
  })

  it('never leaves zero default warehouses', () => {
    const w = createWarehouse({ code: 'GDG-3', name: 'Gudang 3' })
    expect(handleInventoryUpdateWarehouse({ id: main, isDefault: false })).toMatchObject({
      ok: false,
      code: 'INVENTORY_INVALID_INPUT',
      message: expect.stringContaining('default_warehouse_required'),
    })
    // Clearing the flag on a non-default warehouse is a harmless no-op.
    updateWarehouse({ id: w.id, name: 'Gudang Tiga', isDefault: false })
    // The flag moves only by another warehouse taking it.
    updateWarehouse({ id: w.id, isDefault: true })
    expect(
      listWarehouses()
        .filter((x) => x.isDefault)
        .map((x) => x.id)
    ).toEqual([w.id])
  })
})

describe('stock adjustment / opname', () => {
  it('draft snapshots system qty; post moves stock at avg cost and posts 1300 vs 5300', () => {
    const a = stocked('A', '10', '100')
    const b = stocked('B', '5', '200')
    const adj = createAdjustment({
      warehouseId: main,
      kind: 'adjustment',
      reason: 'Rusak',
      lines: [
        { itemId: a.id, countedQty: '8' },
        { itemId: b.id, countedQty: '6' },
      ],
    })
    expect(adj.status).toBe('draft')
    expect(adj.documentNumber).toMatch(/ADJ/)
    expect(adj.lines.map((l) => [l.systemQty, l.diffQty])).toEqual([
      ['10.0000', '-2.0000'],
      ['5.0000', '1.0000'],
    ])
    // Draft does not touch stock.
    expect(getStockLevel(a.id, main)?.qty).toBe('10.0000')

    const posted = postAdjustment({ id: adj.id })
    expect(posted.status).toBe('posted')
    expect(getStockLevel(a.id, main)?.qty).toBe('8.0000')
    expect(getStockLevel(b.id, main)?.qty).toBe('6.0000')
    // Net value: −2×100 + 1×200 = 0 → no journal.
    expect(journalLines('stock_adjustment', adj.id)).toEqual([])
    // Re-post is rejected.
    expect(handleInventoryPostAdjustment({ id: adj.id })).toMatchObject({
      ok: false,
      code: 'INVENTORY_INVALID_STATUS',
    })

    const loss = createAdjustment({
      warehouseId: main,
      kind: 'adjustment',
      lines: [{ itemId: a.id, countedQty: '5' }],
    })
    postAdjustment({ id: loss.id })
    expect(journalLines('stock_adjustment', loss.id)).toEqual([
      { code: '1300', debit: '0.0000', credit: '300.0000' },
      { code: '5300', debit: '300.0000', credit: '0.0000' },
    ])
    const gain = createAdjustment({
      warehouseId: main,
      kind: 'adjustment',
      lines: [{ itemId: b.id, countedQty: '7' }],
    })
    postAdjustment({ id: gain.id })
    expect(journalLines('stock_adjustment', gain.id)).toEqual([
      { code: '1300', debit: '200.0000', credit: '0.0000' },
      { code: '5300', debit: '0.0000', credit: '200.0000' },
    ])
    expect(getAccountBalance(getAccount('5300')?.id as string, { asOf: 2 ** 31 })).toBe('100.0000')
    expect(listAdjustments({ status: 'posted' })).toHaveLength(3)
  })

  it('opname counts a whole warehouse; updateAdjustment fills counts; applies the snapshot diff', () => {
    const a = stocked('A', '10', '100')
    const b = stocked('B', '4', '50')
    const op = createAdjustment({
      warehouseId: main,
      kind: 'opname',
      lines: [],
      wholeWarehouse: true,
    })
    expect(op.lines).toHaveLength(2)
    expect(op.lines.every((l) => l.diffQty === '0.0000')).toBe(true)
    const edited = updateAdjustment({
      id: op.id,
      lines: [
        { itemId: a.id, countedQty: '9' },
        { itemId: b.id, countedQty: '4' },
      ],
    })
    expect(edited.totalValueDiff).toBe('-100.0000')
    // A sale after counting: the snapshot diff (−1) is applied on top of it.
    issueStock({ itemId: a.id, warehouseId: main, qty: '3', createdByUserId: null })
    postAdjustment({ id: op.id })
    expect(getStockLevel(a.id, main)?.qty).toBe('6.0000')
    expect(
      handleInventoryCreateAdjustment({
        warehouseId: main,
        kind: 'adjustment',
        lines: [],
        wholeWarehouse: true,
      })
    ).toMatchObject({ ok: false, code: 'INVENTORY_INVALID_INPUT' })
  })

  it('blocks negative stock and respects the period lock (all-or-nothing)', () => {
    const a = stocked('A', '10', '100')
    const adj = createAdjustment({
      warehouseId: main,
      kind: 'adjustment',
      lines: [{ itemId: a.id, countedQty: '2' }],
    })
    issueStock({ itemId: a.id, warehouseId: main, qty: '5', createdByUserId: null })
    // Snapshot diff −8 > on hand 5.
    expect(handleInventoryPostAdjustment({ id: adj.id })).toMatchObject({
      ok: false,
      code: 'INVENTORY_INSUFFICIENT_STOCK',
    })
    const adj2 = createAdjustment({
      warehouseId: main,
      kind: 'adjustment',
      lines: [{ itemId: a.id, countedQty: '6' }],
    })
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
    closePeriod({ throughDate: tomorrow })
    expect(handleInventoryPostAdjustment({ id: adj2.id })).toMatchObject({
      ok: false,
      code: 'PERIOD_CLOSED',
    })
    expect(getStockLevel(a.id, main)?.qty).toBe('5.0000')
  })
})

describe('transfers + stock card', () => {
  it('moves qty at average cost between warehouses, blocks negative stock, no GL', () => {
    const a = stocked('A', '10', '100')
    receiveStock({
      itemId: a.id,
      warehouseId: main,
      qty: '10',
      unitCost: '200',
      createdByUserId: null,
    })
    const w2 = createWarehouse({ code: 'W2', name: 'Gudang 2' })
    const trf = createTransfer({
      fromWarehouseId: main,
      toWarehouseId: w2.id,
      lines: [{ itemId: a.id, qty: '5' }],
    })
    expect(trf.documentNumber).toMatch(/TRF/)
    const posted = postTransfer({ id: trf.id })
    expect(posted.status).toBe('posted')
    expect(getStockLevel(a.id, main)?.qty).toBe('15.0000')
    expect(getStockLevel(a.id, w2.id)).toMatchObject({ qty: '5.0000', avgCost: '150.0000' })
    expect(journalLines('stock_transfer', trf.id)).toEqual([])

    const tooMuch = createTransfer({
      fromWarehouseId: w2.id,
      toWarehouseId: main,
      lines: [{ itemId: a.id, qty: '6' }],
    })
    expect(handleInventoryPostTransfer({ id: tooMuch.id })).toMatchObject({
      ok: false,
      code: 'INVENTORY_INSUFFICIENT_STOCK',
    })
    expect(getStockLevel(a.id, w2.id)?.qty).toBe('5.0000')
    expect(() =>
      createTransfer({
        fromWarehouseId: main,
        toWarehouseId: main,
        lines: [{ itemId: a.id, qty: '1' }],
      })
    ).toThrow(/transfer_same_warehouse/)

    // Stock card across all warehouses: transfer out/in nets to zero.
    const card = getStockCard({ itemId: a.id })
    expect(card.rows).toHaveLength(4)
    expect(card.closingQty).toBe('20.0000')
    expect(card.closingValue).toBe('3000.0000')
    expect(card.rows[2]).toMatchObject({
      refType: 'stock_transfer',
      linkType: 'stock_transfer',
      documentNumber: trf.documentNumber,
      qtyOut: '5.0000',
    })
    // Per warehouse.
    const w2card = getStockCard({ itemId: a.id, warehouseId: w2.id })
    expect(w2card.rows).toHaveLength(1)
    expect(w2card.rows[0]).toMatchObject({ runningQty: '5.0000', avgCost: '150.0000' })
    // from-filter rolls earlier movements into the opening balance.
    const later = getStockCard({ itemId: a.id, warehouseId: main, from: 2 ** 31 })
    expect(later.rows).toHaveLength(0)
    expect(later.openingQty).toBe('15.0000')
  })
})

describe('transfer edit + discard (draft only)', () => {
  function auditRows(entityId: string) {
    return getDb()
      .prepare(
        `SELECT action FROM audit_log WHERE entity = 'stock_transfer' AND entity_id = ? ORDER BY ts_utc`
      )
      .all(entityId) as Array<{ action: string }>
  }

  it('updates a draft: changes warehouses, replaces lines, and writes an audit row', () => {
    const a = stocked('A', '20', '100')
    const b = stocked('B', '10', '50')
    const w2 = createWarehouse({ code: 'W2', name: 'Gudang 2' })
    const w3 = createWarehouse({ code: 'W3', name: 'Gudang 3' })
    const trf = createTransfer({
      fromWarehouseId: main,
      toWarehouseId: w2.id,
      note: 'initial',
      lines: [{ itemId: a.id, qty: '4' }],
    })
    // Change the source to w2, destination to w3, swap lines, and edit the note.
    const updated = updateTransfer({
      id: trf.id,
      fromWarehouseId: w2.id,
      toWarehouseId: w3.id,
      note: 're-routed',
      lines: [
        { itemId: b.id, qty: '3' },
        { itemId: a.id, qty: '1' },
      ],
    })
    expect(updated.status).toBe('draft')
    expect(updated.fromWarehouseId).toBe(w2.id)
    expect(updated.toWarehouseId).toBe(w3.id)
    expect(updated.note).toBe('re-routed')
    expect(updated.lines).toHaveLength(2)
    expect(updated.lines.map((l) => l.itemId).sort()).toEqual([a.id, b.id].sort())

    // Status guard in the WHERE clause: rejects same-warehouse on update.
    expect(() =>
      updateTransfer({
        id: trf.id,
        fromWarehouseId: w2.id,
        toWarehouseId: w2.id,
      })
    ).toThrow(/transfer_same_warehouse/)

    // Rejects an inactive item.
    updateItem(a.id, { isActive: false })
    expect(() => updateTransfer({ id: trf.id, lines: [{ itemId: a.id, qty: '1' }] })).toThrow(
      /item_not_found/
    )

    // Flush audit so we can assert rows were written.
    flushSync()
    const actions = auditRows(trf.id).map((r) => r.action)
    expect(actions).toContain('create')
    expect(actions).toContain('update')
  })

  it('rejects update / delete of a posted transfer with INVENTORY_NOT_DRAFT', () => {
    const a = stocked('A', '10', '100')
    const w2 = createWarehouse({ code: 'W2', name: 'Gudang 2' })
    const trf = createTransfer({
      fromWarehouseId: main,
      toWarehouseId: w2.id,
      lines: [{ itemId: a.id, qty: '3' }],
    })
    postTransfer({ id: trf.id })
    flushSync()

    const upd = handleInventoryUpdateTransfer({
      id: trf.id,
      lines: [{ itemId: a.id, qty: '5' }],
    })
    expect(upd).toMatchObject({ ok: false, code: 'INVENTORY_NOT_DRAFT' })

    const del = handleInventoryDeleteTransfer({ id: trf.id })
    expect(del).toMatchObject({ ok: false, code: 'INVENTORY_NOT_DRAFT' })
    // Header + lines still present.
    expect(
      getDb()
        .prepare('SELECT COUNT(*) AS n FROM stock_transfer_lines WHERE transfer_id = ?')
        .get(trf.id)
    ).toMatchObject({ n: 1 })
  })

  it('deletes a draft: removes lines + header, writes a delete audit row', () => {
    const a = stocked('A', '5', '100')
    const w2 = createWarehouse({ code: 'W2', name: 'Gudang 2' })
    const trf = createTransfer({
      fromWarehouseId: main,
      toWarehouseId: w2.id,
      lines: [{ itemId: a.id, qty: '2' }],
    })
    const res = deleteTransfer({ id: trf.id })
    expect(res).toEqual({ ok: true })
    expect(
      getDb().prepare('SELECT COUNT(*) AS n FROM stock_transfers WHERE id = ?').get(trf.id)
    ).toMatchObject({ n: 0 })
    expect(
      getDb()
        .prepare('SELECT COUNT(*) AS n FROM stock_transfer_lines WHERE transfer_id = ?')
        .get(trf.id)
    ).toMatchObject({ n: 0 })
    flushSync()
    const actions = auditRows(trf.id).map((r) => r.action)
    expect(actions).toEqual(['create', 'delete'])
  })

  it('after editing a draft, posting it still moves stock at the new avg cost', () => {
    const a = stocked('A', '10', '100')
    receiveStock({
      itemId: a.id,
      warehouseId: main,
      qty: '10',
      unitCost: '200',
      createdByUserId: null,
    })
    const w2 = createWarehouse({ code: 'W2', name: 'Gudang 2' })
    const w3 = createWarehouse({ code: 'W3', name: 'Gudang 3' })
    // Initial draft: move 5 from main → w2.
    const trf = createTransfer({
      fromWarehouseId: main,
      toWarehouseId: w2.id,
      lines: [{ itemId: a.id, qty: '5' }],
    })
    // Edit destination to w3, raise qty to 8 (still under available 20 in main).
    updateTransfer({
      id: trf.id,
      toWarehouseId: w3.id,
      lines: [{ itemId: a.id, qty: '8' }],
    })
    const posted = postTransfer({ id: trf.id })
    expect(posted.status).toBe('posted')
    // Source went 20 → 12 at avg cost 150; destination w3 received 8 at 150.
    expect(getStockLevel(a.id, main)?.qty).toBe('12.0000')
    expect(getStockLevel(a.id, w2.id)).toBeNull()
    expect(getStockLevel(a.id, w3.id)).toMatchObject({ qty: '8.0000', avgCost: '150.0000' })
  })

  it('throws InventoryOpError(INVENTORY_NOT_DRAFT) when updating a missing or non-draft row', () => {
    const a = stocked('A', '5', '100')
    const w2 = createWarehouse({ code: 'W2', name: 'Gudang 2' })
    expect(() => updateTransfer({ id: 'nope', fromWarehouseId: main })).toThrow(InventoryOpError)
    expect(() => updateTransfer({ id: 'nope', fromWarehouseId: main })).toThrow(
      /transfer_not_found/
    )
    const trf = createTransfer({
      fromWarehouseId: main,
      toWarehouseId: w2.id,
      lines: [{ itemId: a.id, qty: '1' }],
    })
    postTransfer({ id: trf.id })
    try {
      updateTransfer({ id: trf.id })
      throw new Error('should have thrown')
    } catch (err) {
      expect(err).toBeInstanceOf(InventoryOpError)
      expect((err as InventoryOpError).code).toBe('INVENTORY_NOT_DRAFT')
    }
  })
})
