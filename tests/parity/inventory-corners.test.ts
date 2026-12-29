/**
 * Parity — inventory documents: stock adjustments / opname, warehouse
 * transfers and the stock card (inventory:*). Items, stock movements and
 * warehouses live in inventory.test.ts.
 *
 * Runs against the Rust core.
 *
 * Covered:
 *   - createAdjustment / updateAdjustment: draft snapshots (system qty and
 *     cost at that moment), whole-warehouse opname, ADJ-001/2027 from
 *     the `stock_adjustment` sequence, every refusal rolled back (sequence
 *     included), audit;
 *   - postAdjustment: the snapshot difference applied to current stock at
 *     the current average, the 1300 / 5300 variance journal (gain / loss /
 *     none, half-up 4 dp), period lock, inactive accounts, insufficient
 *     stock rollback, deleted items, a service item (INTERNAL_ERROR);
 *   - list / get adjustments and transfers (order, ties, filters, paging);
 *   - create / update / delete / post transfer: average-cost moves, no GL,
 *     the different not-draft codes, rollback on insufficient stock;
 *   - getStockCard: running quantity / value / average, opening balance,
 *     warehouse and date filters, document links;
 *   - no ownership: a staff user edits / posts / deletes an admin's draft.
 *
 * T0 is 2027-01-15T08:00Z, a 2027 date in every zone from UTC-12 to
 * UTC+14, so the yearly sequences read 2027 everywhere. The period lock
 * uses whole days around T0 that hold in every zone.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ADMIN_WINDOW, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, T0 } from './harness'
import {
  ADJUSTMENT_KEYS,
  ADJUSTMENT_LINE_KEYS,
  accountId,
  auditRows,
  auditTrail,
  call,
  dbState,
  expectInvalid,
  expectRefused,
  mainWarehouse,
  movementRows,
  NANOID,
  newItem,
  newWarehouse,
  ok,
  type Row,
  receive,
  settingValue,
  stockRow,
  TRANSFER_KEYS,
  TRANSFER_LINE_KEYS,
  tombstone,
} from './inventory-kit'

const ADJ_SEQ = 'sequence.config.stock_adjustment'
const TRF_SEQ = 'sequence.config.stock_transfer'

describe.each(BACKENDS)('inventory corners ($name backend)', (backend) => {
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

  const err = (code: string, message: string) => ({ ok: false, code, message })

  interface Base {
    main: string
    a: string
    b: string
    cc: string
  }

  /** MAIN; A-1 Alpha (10 @ 20, default 50), B-1 Beta (kg, no stock, default 7.5), C-1 Gamma (4 @ 3). */
  async function base(): Promise<Base> {
    const main = await mainWarehouse(backend)
    const a = await newItem(backend, { sku: 'A-1', name: 'Alpha', defaultCost: '50' })
    const b = await newItem(backend, { sku: 'B-1', name: 'Beta', uom: 'kg', defaultCost: '7.5' })
    const cc = await newItem(backend, { sku: 'C-1', name: 'Gamma', defaultCost: '1' })
    await receive(backend, a, main, '10', '20')
    await receive(backend, cc, main, '4', '3')
    return { main, a, b, cc }
  }

  function line(
    itemId: string,
    sku: string,
    name: string,
    uom: string,
    systemQty: string,
    countedQty: string,
    diffQty: string,
    unitCost: string,
    valueDiff: string
  ): Row {
    return {
      id: NANOID,
      itemId,
      sku,
      name,
      uom,
      systemQty,
      countedQty,
      diffQty,
      unitCost,
      valueDiff,
    }
  }

  function adjustment(fields: Row, lines?: Row[]): Row {
    return {
      id: NANOID,
      documentNumber: 'ADJ-001/2027',
      warehouseId: '',
      warehouseName: 'Main Warehouse',
      kind: 'adjustment',
      reason: null,
      status: 'draft',
      postedAtUtc: null,
      createdByUserId: rootId,
      createdAt: T0,
      updatedAt: T0,
      lineCount: lines?.length ?? 0,
      totalValueDiff: '0.0000',
      ...fields,
      ...(lines ? { lines } : {}),
    }
  }

  async function newAdjustment(payload: Row, sender: number = ADMIN_WINDOW): Promise<string> {
    const res = await ok(backend, 'inventory:createAdjustment', payload, sender)
    return (res.adjustment as { id: string }).id
  }

  async function closeThrough(date: string): Promise<void> {
    const res = await c('accounting:closePeriod', { closedThroughDate: date })
    expect(res.ok).toBe(true)
  }

  async function journal(refId: string) {
    const entries = await backend.sql<Row & { id: string }>(
      'SELECT id, ts_utc, memo, ref_type, ref_id, posted_by_user_id, deleted_at, created_at FROM journal_entries WHERE ref_id = ?',
      [refId]
    )
    const lines = await backend.sql(
      `SELECT a.code, l.debit, l.credit, l.currency_code, l.fx_rate_locked, l.original_currency_code,
         l.original_amount, l.created_at
       FROM journal_entry_lines l JOIN chart_of_accounts a ON a.id = l.account_id
       WHERE l.journal_entry_id IN (SELECT id FROM journal_entries WHERE ref_id = ?) ORDER BY l.rowid`,
      [refId]
    )
    return { entries, lines }
  }

  function jline(code: string, debit: string, credit: string, at: number): Row {
    return {
      code,
      debit,
      credit,
      currency_code: 'IDR',
      fx_rate_locked: '1',
      original_currency_code: null,
      original_amount: null,
      created_at: at,
    }
  }

  // ── inventory:createAdjustment ───────────────────────────────────────────

  describe('inventory:createAdjustment', () => {
    it('snapshots system qty and cost per line, numbers the draft and audits it', async () => {
      const { main, a, b } = await base()
      const res = await c(
        'inventory:createAdjustment',
        {
          warehouseId: main,
          kind: 'adjustment',
          reason: 'Rusak',
          lines: [
            { itemId: a, countedQty: '8' },
            { itemId: b, countedQty: '2.5' },
          ],
        },
        STAFF_WINDOW
      )
      const expected = adjustment(
        {
          warehouseId: main,
          reason: 'Rusak',
          createdByUserId: staffId,
          totalValueDiff: '-21.2500',
        },
        [
          line(a, 'A-1', 'Alpha', 'pcs', '10.0000', '8.0000', '-2.0000', '20.0000', '-40.0000'),
          // No stock on hand: the item default cost.
          line(b, 'B-1', 'Beta', 'kg', '0.0000', '2.5000', '2.5000', '7.5000', '18.7500'),
        ]
      )
      expect(res).toEqual({ ok: true, adjustment: expected })
      expect(Object.keys(res)).toEqual(['ok', 'adjustment'])
      const adj = res.adjustment as Row & { id: string; lines: Row[] }
      expect(Object.keys(adj)).toEqual([...ADJUSTMENT_KEYS, 'lines'])
      expect(Object.keys(adj.lines[0] as object)).toEqual(ADJUSTMENT_LINE_KEYS)
      expect(
        await backend.sql(
          'SELECT document_number, warehouse_id, kind, reason, status, posted_at_utc, created_by_user_id, created_at, updated_at FROM stock_adjustments'
        )
      ).toEqual([
        {
          document_number: 'ADJ-001/2027',
          warehouse_id: main,
          kind: 'adjustment',
          reason: 'Rusak',
          status: 'draft',
          posted_at_utc: null,
          created_by_user_id: staffId,
          created_at: T0,
          updated_at: T0,
        },
      ])
      expect(
        await backend.sql(
          'SELECT adjustment_id, item_id, system_qty, counted_qty, diff_qty, unit_cost FROM stock_adjustment_lines ORDER BY rowid'
        )
      ).toEqual([
        {
          adjustment_id: adj.id,
          item_id: a,
          system_qty: '10.0000',
          counted_qty: '8.0000',
          diff_qty: '-2.0000',
          unit_cost: '20.0000',
        },
        {
          adjustment_id: adj.id,
          item_id: b,
          system_qty: '0.0000',
          counted_qty: '2.5000',
          diff_qty: '2.5000',
          unit_cost: '7.5000',
        },
      ])
      expect(await settingValue(backend, ADJ_SEQ)).toBe(
        '{"pattern":"ADJ-[0-999]/[YYYY]","nextNumber":2,"resetPolicy":"yearly","lastResetKey":"2027"}'
      )
      // A draft moves no stock.
      expect(await stockRow(backend, a, main)).toEqual({ qty: '10.0000', avg_cost: '20.0000' })
      expect(await auditRows(backend, 'stock_adjustment')).toEqual([
        { actor: staffId, entityId: adj.id, action: 'create', before: null, after: adj, ts: T0 },
      ])
      const second = await c('inventory:createAdjustment', {
        warehouseId: main,
        kind: 'opname',
        lines: [{ itemId: a, countedQty: '10' }],
      })
      expect((second.adjustment as Row).documentNumber).toBe('ADJ-002/2027')
    })

    it('opname over the whole warehouse: explicit counts first, then every stocked live item by SKU', async () => {
      const { main, a, cc } = await base()
      const d = await newItem(backend, { sku: '0-D', name: 'Delta', defaultCost: '9' })
      await receive(backend, d, main, '1', '4')
      await ok(backend, 'inventory:issueStock', { itemId: d, warehouseId: main, qty: '1' })
      const gone = await newItem(backend, { sku: 'G-1', name: 'Gone' })
      await receive(backend, gone, main, '1', '1')
      await tombstone(backend, gone)
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      const elsewhere = await newItem(backend, { sku: 'E-1', name: 'Elsewhere' })
      await receive(backend, elsewhere, w2, '3', '1')
      const res = await c('inventory:createAdjustment', {
        warehouseId: main,
        kind: 'opname',
        reason: null,
        lines: [{ itemId: cc, countedQty: '5' }],
        wholeWarehouse: true,
      })
      expect(res).toEqual({
        ok: true,
        adjustment: adjustment({ warehouseId: main, kind: 'opname', totalValueDiff: '3.0000' }, [
          line(cc, 'C-1', 'Gamma', 'pcs', '4.0000', '5.0000', '1.0000', '3.0000', '3.0000'),
          // Nothing on hand: valued at the default cost.
          line(d, '0-D', 'Delta', 'pcs', '0.0000', '0.0000', '0.0000', '9.0000', '0.0000'),
          line(a, 'A-1', 'Alpha', 'pcs', '10.0000', '10.0000', '0.0000', '20.0000', '0.0000'),
        ]),
      })
    })

    it('every refusal rolls back (sequence included)', async () => {
      const { main, a } = await base()
      const svc = await newItem(backend, { sku: 'S-1', name: 'S', itemType: 'service' })
      const gone = await newItem(backend, { sku: 'G-1', name: 'G' })
      await ok(backend, 'inventory:softDeleteItem', { id: gone })
      const empty = await newWarehouse(backend, 'EMPTY', 'Kosong')
      const bad = (message: string) => err('INVENTORY_INVALID_INPUT', message)
      const cases: Array<[Row, Row]> = [
        [
          { warehouseId: 'nope', kind: 'opname', lines: [], wholeWarehouse: true },
          err('INVENTORY_NOT_FOUND', 'warehouse_not_found: nope'),
        ],
        [
          { warehouseId: 'nope', kind: 'adjustment', lines: [], wholeWarehouse: true },
          bad('whole_warehouse_requires_opname'),
        ],
        [{ warehouseId: main, kind: 'adjustment', lines: [] }, bad('adjustment_has_no_lines')],
        [
          { warehouseId: empty, kind: 'opname', lines: [], wholeWarehouse: true },
          bad('adjustment_has_no_lines'),
        ],
        [
          {
            warehouseId: main,
            kind: 'adjustment',
            lines: [
              { itemId: a, countedQty: '1' },
              { itemId: a, countedQty: '2' },
            ],
          },
          bad('duplicate_item_in_lines'),
        ],
        [
          {
            warehouseId: main,
            kind: 'adjustment',
            lines: [
              { itemId: a, countedQty: '1' },
              { itemId: 'nope', countedQty: '2' },
            ],
          },
          err('INVENTORY_NOT_FOUND', 'item_not_found: nope'),
        ],
        [
          { warehouseId: main, kind: 'adjustment', lines: [{ itemId: gone, countedQty: '1' }] },
          err('INVENTORY_NOT_FOUND', `item_not_found: ${gone}`),
        ],
        [
          { warehouseId: main, kind: 'adjustment', lines: [{ itemId: svc, countedQty: '1' }] },
          bad(`service_item_has_no_stock: ${svc}`),
        ],
        // TS quirk: '-0' passes the schema but decimal.js calls it negative.
        [
          { warehouseId: main, kind: 'adjustment', lines: [{ itemId: a, countedQty: '-0' }] },
          bad('invalid_counted_qty: -0'),
        ],
      ]
      for (const [payload, expected] of cases) {
        await expectRefused(backend, 'inventory:createAdjustment', payload, expected)
      }
      expect(await settingValue(backend, ADJ_SEQ)).toBeNull()
    })

    it('rejects malformed payloads', async () => {
      const { main, a } = await base()
      const l = [{ itemId: a, countedQty: '1' }]
      await expectInvalid(backend, 'inventory:createAdjustment', [
        {},
        { kind: 'adjustment', lines: l },
        { warehouseId: '', kind: 'adjustment', lines: l },
        { warehouseId: main, lines: l },
        { warehouseId: main, kind: 'count', lines: l },
        { warehouseId: main, kind: 'adjustment' },
        { warehouseId: main, kind: 'adjustment', lines: 'x' },
        { warehouseId: main, kind: 'adjustment', lines: l, reason: 'r'.repeat(501) },
        { warehouseId: main, kind: 'adjustment', lines: l, reason: 5 },
        { warehouseId: main, kind: 'adjustment', lines: l, wholeWarehouse: 'yes' },
        { warehouseId: main, kind: 'adjustment', lines: [{ itemId: '', countedQty: '1' }] },
        { warehouseId: main, kind: 'adjustment', lines: [{ itemId: a }] },
        { warehouseId: main, kind: 'adjustment', lines: [{ itemId: a, countedQty: '-1' }] },
        { warehouseId: main, kind: 'adjustment', lines: [{ itemId: a, countedQty: '1e2' }] },
        { warehouseId: main, kind: 'adjustment', lines: [{ itemId: a, countedQty: 1 }] },
        {
          warehouseId: main,
          kind: 'adjustment',
          lines: Array.from({ length: 5001 }, (_, i) => ({ itemId: `i${i}`, countedQty: '1' })),
        },
      ])
    })
  })

  // ── inventory:updateAdjustment ───────────────────────────────────────────

  describe('inventory:updateAdjustment', () => {
    it('replaces the lines with a fresh snapshot and clears the reason; audits before / after', async () => {
      const { main, a, b } = await base()
      const id = await newAdjustment({
        warehouseId: main,
        kind: 'adjustment',
        reason: 'awal',
        lines: [{ itemId: b, countedQty: '1' }],
      })
      const before = (await ok(backend, 'inventory:getAdjustment', { id })).adjustment
      await ok(backend, 'inventory:issueStock', { itemId: a, warehouseId: main, qty: '1' })
      await backend.setNow(T0 + 100)
      const res = await c(
        'inventory:updateAdjustment',
        { id, reason: null, lines: [{ itemId: a, countedQty: '8' }] },
        STAFF_WINDOW
      )
      const after = adjustment(
        { warehouseId: main, updatedAt: T0 + 100, totalValueDiff: '-20.0000' },
        [line(a, 'A-1', 'Alpha', 'pcs', '9.0000', '8.0000', '-1.0000', '20.0000', '-20.0000')]
      )
      expect(res).toEqual({ ok: true, adjustment: after })
      expect(Object.keys(res.adjustment as object)).toEqual([...ADJUSTMENT_KEYS, 'lines'])
      expect(await backend.sql('SELECT item_id FROM stock_adjustment_lines')).toEqual([
        { item_id: a },
      ])
      const audit = await auditRows(backend, 'stock_adjustment')
      expect(audit[1]).toEqual({
        actor: staffId,
        entityId: id,
        action: 'update',
        before,
        after: res.adjustment,
        ts: T0 + 100,
      })
    })

    it('reason only: the lines (and their snapshot) stay; an omitted reason is kept', async () => {
      const { main, a } = await base()
      const id = await newAdjustment({
        warehouseId: main,
        kind: 'opname',
        reason: 'awal',
        lines: [{ itemId: a, countedQty: '12' }],
      })
      await receive(backend, a, main, '5', '50')
      const lines = [
        line(a, 'A-1', 'Alpha', 'pcs', '10.0000', '12.0000', '2.0000', '20.0000', '40.0000'),
      ]
      expect(await c('inventory:updateAdjustment', { id, reason: 'hitung ulang' })).toEqual({
        ok: true,
        adjustment: adjustment(
          { warehouseId: main, kind: 'opname', reason: 'hitung ulang', totalValueDiff: '40.0000' },
          lines
        ),
      })
      expect(await c('inventory:updateAdjustment', { id })).toEqual({
        ok: true,
        adjustment: adjustment(
          { warehouseId: main, kind: 'opname', reason: 'hitung ulang', totalValueDiff: '40.0000' },
          lines
        ),
      })
    })

    it('refusals: unknown, posted, bad lines (reason change rolled back too)', async () => {
      const { main, a, cc } = await base()
      const id = await newAdjustment({
        warehouseId: main,
        kind: 'adjustment',
        lines: [{ itemId: a, countedQty: '10' }],
      })
      const posted = await newAdjustment({
        warehouseId: main,
        kind: 'adjustment',
        lines: [{ itemId: cc, countedQty: '4' }],
      })
      await ok(backend, 'inventory:postAdjustment', { id: posted })
      await expectRefused(
        backend,
        'inventory:updateAdjustment',
        { id: 'nope', reason: 'x' },
        err('INVENTORY_NOT_FOUND', 'adjustment_not_found: nope')
      )
      await expectRefused(
        backend,
        'inventory:updateAdjustment',
        { id: posted, reason: 'x' },
        err('INVENTORY_INVALID_STATUS', `adjustment_not_draft: ${posted}`)
      )
      await expectRefused(
        backend,
        'inventory:updateAdjustment',
        {
          id,
          reason: 'x',
          lines: [
            { itemId: cc, countedQty: '1' },
            { itemId: cc, countedQty: '1' },
          ],
        },
        err('INVENTORY_INVALID_INPUT', 'duplicate_item_in_lines')
      )
      await expectRefused(
        backend,
        'inventory:updateAdjustment',
        { id, reason: 'x', lines: [{ itemId: 'nope', countedQty: '1' }] },
        err('INVENTORY_NOT_FOUND', 'item_not_found: nope')
      )
    })

    it('rejects malformed payloads', async () => {
      const { main, a } = await base()
      const id = await newAdjustment({
        warehouseId: main,
        kind: 'adjustment',
        lines: [{ itemId: a, countedQty: '1' }],
      })
      await expectInvalid(backend, 'inventory:updateAdjustment', [
        {},
        { id: '' },
        { id, lines: [] },
        { id, lines: [{ itemId: a, countedQty: 'x' }] },
        { id, reason: 'r'.repeat(501) },
        { id, reason: 1 },
      ])
    })
  })

  // ── inventory:postAdjustment ─────────────────────────────────────────────

  describe('inventory:postAdjustment', () => {
    it('loss: applies the snapshot difference at the current average, posts Dr 5300 / Cr 1300', async () => {
      const { main, a, b } = await base()
      const id = await newAdjustment(
        {
          warehouseId: main,
          kind: 'adjustment',
          reason: 'Rusak',
          lines: [
            { itemId: a, countedQty: '8' },
            { itemId: b, countedQty: '2.5' },
          ],
        },
        STAFF_WINDOW
      )
      const draft = (await ok(backend, 'inventory:getAdjustment', { id })).adjustment
      // The average moves between counting and posting: 20 units @ 25.
      await receive(backend, a, main, '10', '30')
      await backend.setNow(T0 + 200)
      const res = await c('inventory:postAdjustment', { id })
      const posted = adjustment(
        {
          warehouseId: main,
          reason: 'Rusak',
          status: 'posted',
          postedAtUtc: T0 + 200,
          createdByUserId: staffId,
          updatedAt: T0 + 200,
          totalValueDiff: '-31.2500',
        },
        [
          line(a, 'A-1', 'Alpha', 'pcs', '10.0000', '8.0000', '-2.0000', '25.0000', '-50.0000'),
          line(b, 'B-1', 'Beta', 'kg', '0.0000', '2.5000', '2.5000', '7.5000', '18.7500'),
        ]
      )
      expect(res).toEqual({ ok: true, adjustment: posted })
      expect(Object.keys(res.adjustment as object)).toEqual([...ADJUSTMENT_KEYS, 'lines'])
      expect(await stockRow(backend, a, main)).toEqual({ qty: '18.0000', avg_cost: '25.0000' })
      expect(await stockRow(backend, b, main)).toEqual({ qty: '2.5000', avg_cost: '7.5000' })
      const mv = (await movementRows(backend, a)).at(-1)
      expect(mv).toEqual({
        ts_utc: T0 + 200,
        warehouse_id: main,
        qty_in: '0.0000',
        qty_out: '2.0000',
        unit_cost: '25.0000',
        ref_type: 'stock_adjustment',
        ref_id: id,
        // The document paths record the session actor on the movement.
        created_by_user_id: rootId,
      })
      expect(await movementRows(backend, b)).toEqual([
        {
          ts_utc: T0 + 200,
          warehouse_id: main,
          qty_in: '2.5000',
          qty_out: '0.0000',
          unit_cost: '7.5000',
          ref_type: 'stock_adjustment',
          ref_id: id,
          created_by_user_id: rootId,
        },
      ])
      const j = await journal(id)
      expect(j.entries).toEqual([
        {
          id: NANOID,
          ts_utc: T0 + 200,
          memo: 'Penyesuaian stok ADJ-001/2027',
          ref_type: 'stock_adjustment',
          ref_id: id,
          posted_by_user_id: rootId,
          deleted_at: null,
          created_at: T0 + 200,
        },
      ])
      expect(j.lines).toEqual([
        jline('5300', '31.2500', '0.0000', T0 + 200),
        jline('1300', '0.0000', '31.2500', T0 + 200),
      ])
      expect(
        await backend.sql(
          "SELECT code, name, type, parent_id, is_active, created_by_user_id, created_at FROM chart_of_accounts WHERE code IN ('1300', '5300') ORDER BY code"
        )
      ).toEqual([
        {
          code: '1300',
          name: 'Persediaan',
          type: 'asset',
          parent_id: null,
          is_active: 1,
          created_by_user_id: null,
          created_at: T0,
        },
        {
          code: '5300',
          name: 'Selisih Persediaan',
          type: 'expense',
          parent_id: null,
          is_active: 1,
          created_by_user_id: null,
          created_at: T0 + 200,
        },
      ])
      const trail = (await auditTrail(backend)).slice(-4)
      expect(trail).toEqual([
        ['stock_movement', 'create'],
        ['stock_movement', 'create'],
        ['journal_entry', 'create'],
        ['stock_adjustment', 'update'],
      ])
      const audit = await auditRows(backend, 'stock_adjustment')
      expect(audit.at(-1)).toEqual({
        actor: rootId,
        entityId: id,
        action: 'update',
        before: draft,
        after: posted,
        ts: T0 + 200,
      })
      const entryAudit = (await auditRows(backend, 'journal_entry')).slice(-1)
      expect(entryAudit).toEqual([
        {
          actor: rootId,
          entityId: j.entries[0]?.id,
          action: 'create',
          before: null,
          after: {
            id: j.entries[0]?.id,
            tsUtc: T0 + 200,
            memo: 'Penyesuaian stok ADJ-001/2027',
            refType: 'stock_adjustment',
            refId: id,
            lines: [
              {
                accountId: await accountId(backend, '5300'),
                debit: '31.2500',
                credit: '0.0000',
                currencyCode: 'IDR',
                fxRateLocked: '1',
              },
              {
                accountId: await accountId(backend, '1300'),
                debit: '0.0000',
                credit: '31.2500',
                currencyCode: 'IDR',
                fxRateLocked: '1',
              },
            ],
          },
          ts: T0 + 200,
        },
      ])
    })

    it('gain on an opname: Dr 1300 / Cr 5300, memo names the kind', async () => {
      const { main, cc } = await base()
      const id = await newAdjustment({
        warehouseId: main,
        kind: 'opname',
        lines: [{ itemId: cc, countedQty: '6.5' }],
      })
      const res = await c('inventory:postAdjustment', { id }, STAFF_WINDOW)
      expect((res.adjustment as Row).totalValueDiff).toBe('7.5000')
      expect(await stockRow(backend, cc, main)).toEqual({ qty: '6.5000', avg_cost: '3.0000' })
      const j = await journal(id)
      expect(j.entries).toMatchObject([
        { memo: 'Stok opname ADJ-001/2027', posted_by_user_id: staffId },
      ])
      expect(j.lines).toEqual([
        jline('1300', '7.5000', '0.0000', T0),
        jline('5300', '0.0000', '7.5000', T0),
      ])
    })

    it('no net value: no journal; zero lines keep their snapshot cost and move nothing', async () => {
      const { main, a, cc } = await base()
      const w = await newItem(backend, { sku: 'W-1', name: 'W' })
      await receive(backend, w, main, '2', '3')
      const id = await newAdjustment({
        warehouseId: main,
        kind: 'opname',
        lines: [
          { itemId: cc, countedQty: '5' },
          { itemId: w, countedQty: '1' },
        ],
        wholeWarehouse: true,
      })
      // A's average changes after counting; its zero line keeps the snapshot cost.
      await receive(backend, a, main, '10', '40')
      const res = await c('inventory:postAdjustment', { id })
      expect(res).toEqual({
        ok: true,
        adjustment: adjustment(
          {
            warehouseId: main,
            kind: 'opname',
            status: 'posted',
            postedAtUtc: T0,
            totalValueDiff: '0.0000',
          },
          [
            line(cc, 'C-1', 'Gamma', 'pcs', '4.0000', '5.0000', '1.0000', '3.0000', '3.0000'),
            line(w, 'W-1', 'W', 'pcs', '2.0000', '1.0000', '-1.0000', '3.0000', '-3.0000'),
            line(a, 'A-1', 'Alpha', 'pcs', '10.0000', '10.0000', '0.0000', '20.0000', '0.0000'),
          ]
        ),
      })
      expect(await journal(id)).toEqual({ entries: [], lines: [] })
      expect(await stockRow(backend, a, main)).toEqual({ qty: '20.0000', avg_cost: '30.0000' })
      expect(
        await backend.sql('SELECT COUNT(*) AS n FROM stock_movements WHERE ref_id = ?', [id])
      ).toEqual([{ n: 2 }])
      expect(
        await backend.sql("SELECT COUNT(*) AS n FROM chart_of_accounts WHERE code = '5300'")
      ).toEqual([{ n: 0 }])
    })

    it('rounding: 0.5 × 0.0001 posts 0.0001 (half-up); large values post in full', async () => {
      const main = await mainWarehouse(backend)
      const r = await newItem(backend, { sku: 'R-1', name: 'R' })
      await receive(backend, r, main, '10', '0.0001')
      const id = await newAdjustment({
        warehouseId: main,
        kind: 'adjustment',
        lines: [{ itemId: r, countedQty: '10.5' }],
      })
      const res = await c('inventory:postAdjustment', { id })
      expect(res.adjustment).toMatchObject({
        totalValueDiff: '0.0001',
        lines: [{ diffQty: '0.5000', unitCost: '0.0001', valueDiff: '0.0001' }],
      })
      expect((await journal(id)).lines).toEqual([
        jline('1300', '0.0001', '0.0000', T0),
        jline('5300', '0.0000', '0.0001', T0),
      ])
      const big = await newItem(backend, { sku: 'L-1', name: 'L', defaultCost: '99999.9999' })
      const id2 = await newAdjustment({
        warehouseId: main,
        kind: 'adjustment',
        lines: [{ itemId: big, countedQty: '100000000000000' }],
      })
      const res2 = await c('inventory:postAdjustment', { id: id2 })
      expect(res2.adjustment).toMatchObject({
        documentNumber: 'ADJ-002/2027',
        totalValueDiff: '9999999990000000000.0000',
      })
      expect((await journal(id2)).lines).toEqual([
        jline('1300', '9999999990000000000.0000', '0.0000', T0),
        jline('5300', '0.0000', '9999999990000000000.0000', T0),
      ])
      expect(await stockRow(backend, big, main)).toEqual({
        qty: '100000000000000.0000',
        avg_cost: '99999.9999',
      })
    })

    it('a soft-deleted item still posts (reversal path)', async () => {
      const { main, a } = await base()
      const id = await newAdjustment({
        warehouseId: main,
        kind: 'adjustment',
        lines: [{ itemId: a, countedQty: '9' }],
      })
      await tombstone(backend, a)
      const res = await c('inventory:postAdjustment', { id })
      expect(res.adjustment).toMatchObject({
        status: 'posted',
        lines: [{ sku: 'A-1', name: 'Alpha', diffQty: '-1.0000', unitCost: '20.0000' }],
      })
      expect(await stockRow(backend, a, main)).toEqual({ qty: '9.0000', avg_cost: '20.0000' })
    })

    it('refusals: unknown, already posted, insufficient stock, closed period, inactive account', async () => {
      const { main, a, cc } = await base()
      const id = await newAdjustment({
        warehouseId: main,
        kind: 'adjustment',
        lines: [
          { itemId: cc, countedQty: '5' },
          { itemId: a, countedQty: '8' },
        ],
      })
      await expectRefused(
        backend,
        'inventory:postAdjustment',
        { id: 'nope' },
        err('INVENTORY_NOT_FOUND', 'adjustment_not_found: nope')
      )
      // Sold between counting and posting: 1 left, the snapshot says remove 2.
      await ok(backend, 'inventory:issueStock', { itemId: a, warehouseId: main, qty: '9' })
      await expectRefused(
        backend,
        'inventory:postAdjustment',
        { id },
        err(
          'INVENTORY_INSUFFICIENT_STOCK',
          `insufficient_stock: item ${a} on-hand 1.0000 < requested 2.0000`
        )
      )
      await receive(backend, a, main, '9', '20')
      await backend.exec("UPDATE chart_of_accounts SET is_active = 0 WHERE code = '5300'")
      const [variance] = await backend.sql<{ id: string }>(
        "SELECT id FROM chart_of_accounts WHERE code = '5300'"
      )
      await expectRefused(
        backend,
        'inventory:postAdjustment',
        { id },
        err('ACCOUNT_INACTIVE', `account_inactive: ${variance?.id}`)
      )
      await backend.exec("UPDATE chart_of_accounts SET is_active = 1 WHERE code = '5300'")
      await closeThrough('2027-01-15')
      await expectRefused(
        backend,
        'inventory:postAdjustment',
        { id },
        err(
          'PERIOD_CLOSED',
          'period_closed: 2027-01-15T08:00:00.000Z is on/before closed date 2027-01-15'
        )
      )
      await closeThrough('2027-01-13')
      expect((await c('inventory:postAdjustment', { id })).ok).toBe(true)
      await expectRefused(
        backend,
        'inventory:postAdjustment',
        { id },
        err('INVENTORY_INVALID_STATUS', `adjustment_not_draft: ${id}`)
      )
    })

    it('TS quirk: an item turned into a service after counting fails as INTERNAL_ERROR, rolled back', async () => {
      const { main, a, b } = await base()
      const id = await newAdjustment({
        warehouseId: main,
        kind: 'adjustment',
        lines: [
          { itemId: a, countedQty: '9' },
          { itemId: b, countedQty: '1' },
        ],
      })
      await ok(backend, 'inventory:updateItem', { id: b, itemType: 'service' })
      await expectRefused(
        backend,
        'inventory:postAdjustment',
        { id },
        err('INTERNAL_ERROR', `service_item_has_no_stock: ${b}`)
      )
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid(backend, 'inventory:postAdjustment', [{}, { id: '' }, { id: 1 }, null])
    })
  })

  // ── inventory:listAdjustments / getAdjustment ────────────────────────────

  describe('inventory:listAdjustments and getAdjustment', () => {
    it('newest first (ties by insertion, newest first), filters, paging, no lines', async () => {
      const { main, a } = await base()
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      await receive(backend, a, w2, '1', '1')
      const l = [{ itemId: a, countedQty: '10' }]
      const first = await newAdjustment({ warehouseId: main, kind: 'adjustment', lines: l })
      const second = await newAdjustment({
        warehouseId: w2,
        kind: 'opname',
        lines: [{ itemId: a, countedQty: '2' }],
      })
      await backend.setNow(T0 - 50)
      const older = await newAdjustment({ warehouseId: main, kind: 'adjustment', lines: l })
      await backend.setNow(T0)
      await ok(backend, 'inventory:postAdjustment', { id: second })
      const head = (id: string, fields: Row) =>
        adjustment({ id, warehouseId: main, lineCount: 1, ...fields })
      const rows = {
        second: head(second, {
          documentNumber: 'ADJ-002/2027',
          warehouseId: w2,
          warehouseName: 'Dua',
          kind: 'opname',
          status: 'posted',
          postedAtUtc: T0,
          totalValueDiff: '1.0000',
        }),
        first: head(first, { documentNumber: 'ADJ-001/2027' }),
        older: head(older, {
          documentNumber: 'ADJ-003/2027',
          createdAt: T0 - 50,
          updatedAt: T0 - 50,
        }),
      }
      const res = await c('inventory:listAdjustments', {}, STAFF_WINDOW)
      expect(res).toEqual({ ok: true, adjustments: [rows.second, rows.first, rows.older] })
      expect(Object.keys(res)).toEqual(['ok', 'adjustments'])
      expect(Object.keys((res.adjustments as object[])[0] as object)).toEqual(ADJUSTMENT_KEYS)
      expect(await c('inventory:listAdjustments', { status: 'draft' })).toEqual({
        ok: true,
        adjustments: [rows.first, rows.older],
      })
      expect(await c('inventory:listAdjustments', { status: 'posted', warehouseId: main })).toEqual(
        { ok: true, adjustments: [] }
      )
      expect(await c('inventory:listAdjustments', { warehouseId: w2 })).toEqual({
        ok: true,
        adjustments: [rows.second],
      })
      expect(await c('inventory:listAdjustments', { limit: 1, offset: 1 })).toEqual({
        ok: true,
        adjustments: [rows.first],
      })
      expect(await c('inventory:listAdjustments', { offset: 3 })).toEqual({
        ok: true,
        adjustments: [],
      })

      const got = await c('inventory:getAdjustment', { id: first }, STAFF_WINDOW)
      expect(got).toEqual({
        ok: true,
        adjustment: {
          ...rows.first,
          lines: [
            line(a, 'A-1', 'Alpha', 'pcs', '10.0000', '10.0000', '0.0000', '20.0000', '0.0000'),
          ],
        },
      })
      expect(Object.keys(got)).toEqual(['ok', 'adjustment'])
      expect(await c('inventory:getAdjustment', { id: 'nope' })).toEqual({
        ok: true,
        adjustment: null,
      })
    })

    it('an empty database lists nothing', async () => {
      expect(await c('inventory:listAdjustments', {})).toEqual({ ok: true, adjustments: [] })
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid(backend, 'inventory:listAdjustments', [
        null,
        { status: 'void' },
        { warehouseId: '' },
        { limit: 0 },
        { limit: 5001 },
        { limit: 1.5 },
        { offset: -1 },
      ])
      await expectInvalid(backend, 'inventory:getAdjustment', [{}, { id: '' }, { id: 5 }])
    })
  })

  // ── transfers ────────────────────────────────────────────────────────────

  function transfer(fields: Row, lines?: Row[]): Row {
    return {
      id: NANOID,
      documentNumber: 'TRF-001/2027',
      fromWarehouseId: '',
      fromWarehouseName: 'Main Warehouse',
      toWarehouseId: '',
      toWarehouseName: 'Dua',
      status: 'draft',
      note: null,
      postedAtUtc: null,
      createdByUserId: rootId,
      createdAt: T0,
      updatedAt: T0,
      lineCount: lines?.length ?? 0,
      ...fields,
      ...(lines ? { lines } : {}),
    }
  }

  function tline(itemId: string, sku: string, name: string, uom: string, qty: string): Row {
    return { id: NANOID, itemId, sku, name, uom, qty }
  }

  async function newTransfer(payload: Row, sender: number = ADMIN_WINDOW): Promise<string> {
    const res = await ok(backend, 'inventory:createTransfer', payload, sender)
    return (res.transfer as { id: string }).id
  }

  describe('inventory:createTransfer', () => {
    it('creates a numbered draft (no stock moves) and audits it', async () => {
      const { main, a, b } = await base()
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      const res = await c(
        'inventory:createTransfer',
        {
          fromWarehouseId: main,
          toWarehouseId: w2,
          note: 'Kirim',
          // More than on hand is fine for a draft.
          lines: [
            { itemId: a, qty: '2.5' },
            { itemId: b, qty: '99' },
          ],
        },
        STAFF_WINDOW
      )
      const expected = transfer(
        {
          fromWarehouseId: main,
          toWarehouseId: w2,
          note: 'Kirim',
          createdByUserId: staffId,
        },
        [tline(a, 'A-1', 'Alpha', 'pcs', '2.5000'), tline(b, 'B-1', 'Beta', 'kg', '99.0000')]
      )
      expect(res).toEqual({ ok: true, transfer: expected })
      expect(Object.keys(res)).toEqual(['ok', 'transfer'])
      const trf = res.transfer as Row & { id: string; lines: Row[] }
      expect(Object.keys(trf)).toEqual([...TRANSFER_KEYS, 'lines'])
      expect(Object.keys(trf.lines[0] as object)).toEqual(TRANSFER_LINE_KEYS)
      expect(
        await backend.sql(
          'SELECT document_number, from_warehouse_id, to_warehouse_id, status, note, posted_at_utc, created_by_user_id, created_at, updated_at FROM stock_transfers'
        )
      ).toEqual([
        {
          document_number: 'TRF-001/2027',
          from_warehouse_id: main,
          to_warehouse_id: w2,
          status: 'draft',
          note: 'Kirim',
          posted_at_utc: null,
          created_by_user_id: staffId,
          created_at: T0,
          updated_at: T0,
        },
      ])
      expect(
        await backend.sql(
          'SELECT transfer_id, item_id, qty FROM stock_transfer_lines ORDER BY rowid'
        )
      ).toEqual([
        { transfer_id: trf.id, item_id: a, qty: '2.5000' },
        { transfer_id: trf.id, item_id: b, qty: '99.0000' },
      ])
      expect(await settingValue(backend, TRF_SEQ)).toBe(
        '{"pattern":"TRF-[0-999]/[YYYY]","nextNumber":2,"resetPolicy":"yearly","lastResetKey":"2027"}'
      )
      expect(await stockRow(backend, a, w2)).toBeUndefined()
      expect(await auditRows(backend, 'stock_transfer')).toEqual([
        { actor: staffId, entityId: trf.id, action: 'create', before: null, after: trf, ts: T0 },
      ])
    })

    it('every refusal rolls back (sequence included)', async () => {
      const { main, a } = await base()
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      const svc = await newItem(backend, { sku: 'S-1', name: 'S', itemType: 'service' })
      const gone = await newItem(backend, { sku: 'G-1', name: 'G' })
      await ok(backend, 'inventory:softDeleteItem', { id: gone })
      const bad = (message: string) => err('INVENTORY_INVALID_INPUT', message)
      const ln = (itemId: string, qty = '1') => ({ itemId, qty })
      const cases: Array<[Row, Row]> = [
        [
          { fromWarehouseId: 'nope', toWarehouseId: 'nope', lines: [ln(a), ln(a)] },
          bad('transfer_same_warehouse'),
        ],
        [
          { fromWarehouseId: 'x', toWarehouseId: 'y', lines: [ln(a), ln(a)] },
          bad('duplicate_item_in_lines'),
        ],
        [
          { fromWarehouseId: 'nope', toWarehouseId: 'nada', lines: [ln('zzz')] },
          err('INVENTORY_NOT_FOUND', 'warehouse_not_found: nope'),
        ],
        [
          { fromWarehouseId: main, toWarehouseId: 'nada', lines: [ln(a)] },
          err('INVENTORY_NOT_FOUND', 'warehouse_not_found: nada'),
        ],
        [
          { fromWarehouseId: main, toWarehouseId: w2, lines: [ln(a), ln('zzz')] },
          err('INVENTORY_NOT_FOUND', 'item_not_found: zzz'),
        ],
        [
          { fromWarehouseId: main, toWarehouseId: w2, lines: [ln(gone)] },
          err('INVENTORY_NOT_FOUND', `item_not_found: ${gone}`),
        ],
        [
          { fromWarehouseId: main, toWarehouseId: w2, lines: [ln(svc)] },
          bad(`service_item_has_no_stock: ${svc}`),
        ],
      ]
      for (const [payload, expected] of cases) {
        await expectRefused(backend, 'inventory:createTransfer', payload, expected)
      }
      expect(await settingValue(backend, TRF_SEQ)).toBeNull()
    })

    it('TS quirk: create accepts an inactive item, update refuses it as not found', async () => {
      const { main, a } = await base()
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      await ok(backend, 'inventory:updateItem', { id: a, isActive: false })
      const id = await newTransfer({
        fromWarehouseId: main,
        toWarehouseId: w2,
        lines: [{ itemId: a, qty: '1' }],
      })
      await expectRefused(
        backend,
        'inventory:updateTransfer',
        { id, lines: [{ itemId: a, qty: '2' }] },
        err('INVENTORY_NOT_FOUND', `item_not_found: ${a}`)
      )
    })

    it('rejects malformed payloads', async () => {
      const { main, a } = await base()
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      const l = [{ itemId: a, qty: '1' }]
      await expectInvalid(backend, 'inventory:createTransfer', [
        {},
        { toWarehouseId: w2, lines: l },
        { fromWarehouseId: '', toWarehouseId: w2, lines: l },
        { fromWarehouseId: main, toWarehouseId: '', lines: l },
        { fromWarehouseId: main, toWarehouseId: w2, lines: [] },
        { fromWarehouseId: main, toWarehouseId: w2 },
        { fromWarehouseId: main, toWarehouseId: w2, lines: l, note: 'n'.repeat(501) },
        { fromWarehouseId: main, toWarehouseId: w2, lines: [{ itemId: a, qty: '0' }] },
        { fromWarehouseId: main, toWarehouseId: w2, lines: [{ itemId: a, qty: '-0' }] },
        { fromWarehouseId: main, toWarehouseId: w2, lines: [{ itemId: a, qty: '-1' }] },
        { fromWarehouseId: main, toWarehouseId: w2, lines: [{ itemId: '', qty: '1' }] },
        { fromWarehouseId: main, toWarehouseId: w2, lines: [{ itemId: a }] },
        {
          fromWarehouseId: main,
          toWarehouseId: w2,
          lines: Array.from({ length: 5001 }, (_, i) => ({ itemId: `i${i}`, qty: '1' })),
        },
      ])
    })
  })

  describe('inventory:updateTransfer', () => {
    it('moves the destination, clears the note, replaces the lines; audits the actor', async () => {
      const { main, a, b, cc } = await base()
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      const w3 = await newWarehouse(backend, 'W3', 'Tiga')
      const id = await newTransfer({
        fromWarehouseId: main,
        toWarehouseId: w2,
        note: 'awal',
        lines: [{ itemId: a, qty: '1' }],
      })
      const before = (await ok(backend, 'inventory:getTransfer', { id })).transfer
      await backend.setNow(T0 + 7)
      const res = await c(
        'inventory:updateTransfer',
        {
          id,
          toWarehouseId: w3,
          note: null,
          lines: [
            { itemId: cc, qty: '3' },
            { itemId: b, qty: '0.00005' },
          ],
        },
        STAFF_WINDOW
      )
      const after = transfer(
        { fromWarehouseId: main, toWarehouseId: w3, toWarehouseName: 'Tiga', updatedAt: T0 + 7 },
        // 0.00005 → 0.0001 (half-up)
        [tline(cc, 'C-1', 'Gamma', 'pcs', '3.0000'), tline(b, 'B-1', 'Beta', 'kg', '0.0001')]
      )
      expect(res).toEqual({ ok: true, transfer: after })
      expect(Object.keys(res.transfer as object)).toEqual([...TRANSFER_KEYS, 'lines'])
      expect((await auditRows(backend, 'stock_transfer'))[1]).toEqual({
        actor: staffId,
        entityId: id,
        action: 'update',
        before,
        after: res.transfer,
        ts: T0 + 7,
      })
      // Header only: the lines stay; an omitted note is kept.
      expect(
        await c('inventory:updateTransfer', { id, fromWarehouseId: w2, note: 'balik' })
      ).toEqual({
        ok: true,
        transfer: transfer(
          {
            fromWarehouseId: w2,
            fromWarehouseName: 'Dua',
            toWarehouseId: w3,
            toWarehouseName: 'Tiga',
            note: 'balik',
            updatedAt: T0 + 7,
          },
          [tline(cc, 'C-1', 'Gamma', 'pcs', '3.0000'), tline(b, 'B-1', 'Beta', 'kg', '0.0001')]
        ),
      })
      expect((await c('inventory:updateTransfer', { id })).transfer).toMatchObject({
        note: 'balik',
      })
    })

    it('refusals: unknown, posted (NOT_DRAFT), same warehouse, unknown warehouse, bad lines', async () => {
      const { main, a, cc } = await base()
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      const id = await newTransfer({
        fromWarehouseId: main,
        toWarehouseId: w2,
        lines: [{ itemId: a, qty: '1' }],
      })
      const posted = await newTransfer({
        fromWarehouseId: main,
        toWarehouseId: w2,
        lines: [{ itemId: cc, qty: '1' }],
      })
      await ok(backend, 'inventory:postTransfer', { id: posted })
      const svc = await newItem(backend, { sku: 'S-1', name: 'S', itemType: 'service' })
      const cases: Array<[Row, Row]> = [
        [{ id: 'nope' }, err('INVENTORY_NOT_FOUND', 'transfer_not_found: nope')],
        [{ id: posted, note: 'x' }, err('INVENTORY_NOT_DRAFT', `transfer_not_draft: ${posted}`)],
        [{ id, toWarehouseId: main }, err('INVENTORY_INVALID_INPUT', 'transfer_same_warehouse')],
        [{ id, toWarehouseId: 'nada' }, err('INVENTORY_NOT_FOUND', 'warehouse_not_found: nada')],
        [
          {
            id,
            note: 'x',
            lines: [
              { itemId: cc, qty: '1' },
              { itemId: cc, qty: '2' },
            ],
          },
          err('INVENTORY_INVALID_INPUT', 'duplicate_item_in_lines'),
        ],
        [
          {
            id,
            note: 'x',
            lines: [
              { itemId: cc, qty: '1' },
              { itemId: 'zzz', qty: '2' },
            ],
          },
          err('INVENTORY_NOT_FOUND', 'item_not_found: zzz'),
        ],
        [
          { id, lines: [{ itemId: svc, qty: '1' }] },
          err('INVENTORY_INVALID_INPUT', `service_item_has_no_stock: ${svc}`),
        ],
      ]
      for (const [payload, expected] of cases) {
        await expectRefused(backend, 'inventory:updateTransfer', payload, expected)
      }
    })

    it('rejects malformed payloads', async () => {
      const { main, a } = await base()
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      const id = await newTransfer({
        fromWarehouseId: main,
        toWarehouseId: w2,
        lines: [{ itemId: a, qty: '1' }],
      })
      await expectInvalid(backend, 'inventory:updateTransfer', [
        {},
        { id: '' },
        { id, fromWarehouseId: '' },
        { id, toWarehouseId: '' },
        { id, note: 'n'.repeat(501) },
        { id, lines: [] },
        { id, lines: [{ itemId: a, qty: '0' }] },
      ])
    })
  })

  describe('inventory:deleteTransfer', () => {
    it('hard-deletes a draft with its lines; audits the before image', async () => {
      const { main, a } = await base()
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      const keep = await newTransfer({
        fromWarehouseId: main,
        toWarehouseId: w2,
        lines: [{ itemId: a, qty: '2' }],
      })
      const id = await newTransfer({
        fromWarehouseId: main,
        toWarehouseId: w2,
        lines: [{ itemId: a, qty: '1' }],
      })
      const before = (await ok(backend, 'inventory:getTransfer', { id })).transfer
      const res = await c('inventory:deleteTransfer', { id }, STAFF_WINDOW)
      expect(res).toEqual({ ok: true })
      expect(Object.keys(res)).toEqual(['ok'])
      expect(await backend.sql('SELECT id FROM stock_transfers')).toEqual([{ id: keep }])
      expect(await backend.sql('SELECT transfer_id FROM stock_transfer_lines')).toEqual([
        { transfer_id: keep },
      ])
      expect((await auditRows(backend, 'stock_transfer')).at(-1)).toEqual({
        actor: staffId,
        entityId: id,
        action: 'delete',
        before,
        after: null,
        ts: T0,
      })
      // The number is not given back.
      expect(await settingValue(backend, TRF_SEQ)).toBe(
        '{"pattern":"TRF-[0-999]/[YYYY]","nextNumber":3,"resetPolicy":"yearly","lastResetKey":"2027"}'
      )
    })

    it('refusals: unknown, posted; nothing written', async () => {
      const { main, a } = await base()
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      const id = await newTransfer({
        fromWarehouseId: main,
        toWarehouseId: w2,
        lines: [{ itemId: a, qty: '1' }],
      })
      await ok(backend, 'inventory:postTransfer', { id })
      await expectRefused(
        backend,
        'inventory:deleteTransfer',
        { id: 'nope' },
        err('INVENTORY_NOT_FOUND', 'transfer_not_found: nope')
      )
      await expectRefused(
        backend,
        'inventory:deleteTransfer',
        { id },
        err('INVENTORY_NOT_DRAFT', `transfer_not_draft: ${id}`)
      )
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid(backend, 'inventory:deleteTransfer', [{}, { id: '' }, { id: 2 }])
    })
  })

  describe('inventory:postTransfer', () => {
    it('moves each line at the source average and re-averages the target; no journal', async () => {
      const { main, a, cc } = await base()
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      await receive(backend, a, w2, '2', '50')
      const id = await newTransfer({
        fromWarehouseId: main,
        toWarehouseId: w2,
        lines: [
          { itemId: a, qty: '4' },
          { itemId: cc, qty: '1' },
        ],
      })
      await backend.setNow(T0 + 30)
      const res = await c('inventory:postTransfer', { id }, STAFF_WINDOW)
      const posted = transfer(
        {
          fromWarehouseId: main,
          toWarehouseId: w2,
          status: 'posted',
          postedAtUtc: T0 + 30,
          updatedAt: T0 + 30,
        },
        [tline(a, 'A-1', 'Alpha', 'pcs', '4.0000'), tline(cc, 'C-1', 'Gamma', 'pcs', '1.0000')]
      )
      expect(res).toEqual({ ok: true, transfer: posted })
      expect(Object.keys(res.transfer as object)).toEqual([...TRANSFER_KEYS, 'lines'])
      expect(await stockRow(backend, a, main)).toEqual({ qty: '6.0000', avg_cost: '20.0000' })
      // (2 × 50 + 4 × 20) / 6 = 30
      expect(await stockRow(backend, a, w2)).toEqual({ qty: '6.0000', avg_cost: '30.0000' })
      expect(await stockRow(backend, cc, w2)).toEqual({ qty: '1.0000', avg_cost: '3.0000' })
      const moved = await backend.sql(
        `SELECT item_id, warehouse_id, qty_in, qty_out, unit_cost, ts_utc, created_by_user_id
         FROM stock_movements WHERE ref_type = 'stock_transfer' AND ref_id = ? ORDER BY rowid`,
        [id]
      )
      expect(moved).toEqual([
        {
          item_id: a,
          warehouse_id: main,
          qty_in: '0.0000',
          qty_out: '4.0000',
          unit_cost: '20.0000',
          ts_utc: T0 + 30,
          created_by_user_id: staffId,
        },
        {
          item_id: a,
          warehouse_id: w2,
          qty_in: '4.0000',
          qty_out: '0.0000',
          unit_cost: '20.0000',
          ts_utc: T0 + 30,
          created_by_user_id: staffId,
        },
        {
          item_id: cc,
          warehouse_id: main,
          qty_in: '0.0000',
          qty_out: '1.0000',
          unit_cost: '3.0000',
          ts_utc: T0 + 30,
          created_by_user_id: staffId,
        },
        {
          item_id: cc,
          warehouse_id: w2,
          qty_in: '1.0000',
          qty_out: '0.0000',
          unit_cost: '3.0000',
          ts_utc: T0 + 30,
          created_by_user_id: staffId,
        },
      ])
      expect(
        await backend.sql(
          "SELECT COUNT(*) AS n FROM journal_entries WHERE ref_type <> 'stock_movement'"
        )
      ).toEqual([{ n: 0 }])
      expect((await auditTrail(backend)).slice(-5)).toEqual([
        ['stock_movement', 'create'],
        ['stock_movement', 'create'],
        ['stock_movement', 'create'],
        ['stock_movement', 'create'],
        ['stock_transfer', 'update'],
      ])
      expect((await auditRows(backend, 'stock_transfer')).at(-1)).toMatchObject({
        actor: staffId,
        action: 'update',
        after: posted,
      })
    })

    it('rounding at the target (half-up) and large quantities', async () => {
      const main = await mainWarehouse(backend)
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      const r = await newItem(backend, { sku: 'R-1', name: 'R' })
      await receive(backend, r, main, '3', '0.0001')
      await receive(backend, r, w2, '1', '0')
      const id = await newTransfer({
        fromWarehouseId: main,
        toWarehouseId: w2,
        lines: [{ itemId: r, qty: '3' }],
      })
      await ok(backend, 'inventory:postTransfer', { id })
      // (1 × 0 + 3 × 0.0001) / 4 = 0.000075 → 0.0001
      expect(await stockRow(backend, r, w2)).toEqual({ qty: '4.0000', avg_cost: '0.0001' })
      const big = await newItem(backend, { sku: 'L-1', name: 'L' })
      await receive(backend, big, main, '999999999999999', '12345.6789')
      const id2 = await newTransfer({
        fromWarehouseId: main,
        toWarehouseId: w2,
        lines: [{ itemId: big, qty: '999999999999999' }],
      })
      expect((await c('inventory:postTransfer', { id: id2 })).transfer).toMatchObject({
        documentNumber: 'TRF-002/2027',
        status: 'posted',
      })
      expect(await stockRow(backend, big, main)).toEqual({ qty: '0.0000', avg_cost: '12345.6789' })
      expect(await stockRow(backend, big, w2)).toEqual({
        qty: '999999999999999.0000',
        avg_cost: '12345.6789',
      })
    })

    it('a soft-deleted item still moves', async () => {
      const { main, a } = await base()
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      const id = await newTransfer({
        fromWarehouseId: main,
        toWarehouseId: w2,
        lines: [{ itemId: a, qty: '1' }],
      })
      await tombstone(backend, a)
      expect((await c('inventory:postTransfer', { id })).ok).toBe(true)
      expect(await stockRow(backend, a, w2)).toEqual({ qty: '1.0000', avg_cost: '20.0000' })
    })

    it('refusals: unknown, insufficient (earlier lines rolled back), closed period, posted (INVALID_STATUS)', async () => {
      const { main, a, cc } = await base()
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      const id = await newTransfer({
        fromWarehouseId: main,
        toWarehouseId: w2,
        lines: [
          { itemId: a, qty: '1' },
          { itemId: cc, qty: '4.5' },
        ],
      })
      await expectRefused(
        backend,
        'inventory:postTransfer',
        { id: 'nope' },
        err('INVENTORY_NOT_FOUND', 'transfer_not_found: nope')
      )
      await expectRefused(
        backend,
        'inventory:postTransfer',
        { id },
        err(
          'INVENTORY_INSUFFICIENT_STOCK',
          `insufficient_stock: item ${cc} on-hand 4.0000 < requested 4.5000`
        )
      )
      await receive(backend, cc, main, '1', '3')
      await closeThrough('2027-01-15')
      await expectRefused(
        backend,
        'inventory:postTransfer',
        { id },
        err(
          'PERIOD_CLOSED',
          'period_closed: 2027-01-15T08:00:00.000Z is on/before closed date 2027-01-15'
        )
      )
      await closeThrough('2027-01-13')
      expect((await c('inventory:postTransfer', { id })).ok).toBe(true)
      await expectRefused(
        backend,
        'inventory:postTransfer',
        { id },
        err('INVENTORY_INVALID_STATUS', `transfer_not_draft: ${id}`)
      )
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid(backend, 'inventory:postTransfer', [{}, { id: '' }, null])
    })
  })

  describe('inventory:listTransfers and getTransfer', () => {
    it('newest first, either-side warehouse filter, status, paging; lineCount without lines', async () => {
      const { main, a, cc } = await base()
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      const w3 = await newWarehouse(backend, 'W3', 'Tiga')
      const t1 = await newTransfer({
        fromWarehouseId: main,
        toWarehouseId: w2,
        lines: [
          { itemId: a, qty: '1' },
          { itemId: cc, qty: '1' },
        ],
      })
      const t2 = await newTransfer({
        fromWarehouseId: w2,
        toWarehouseId: w3,
        note: 'n',
        lines: [{ itemId: a, qty: '1' }],
      })
      await backend.setNow(T0 + 1)
      const t3 = await newTransfer({
        fromWarehouseId: main,
        toWarehouseId: w3,
        lines: [{ itemId: a, qty: '1' }],
      })
      await ok(backend, 'inventory:postTransfer', { id: t1 })
      const rows = {
        t3: transfer({
          id: t3,
          documentNumber: 'TRF-003/2027',
          fromWarehouseId: main,
          toWarehouseId: w3,
          toWarehouseName: 'Tiga',
          createdAt: T0 + 1,
          updatedAt: T0 + 1,
          lineCount: 1,
        }),
        t2: transfer({
          id: t2,
          documentNumber: 'TRF-002/2027',
          fromWarehouseId: w2,
          fromWarehouseName: 'Dua',
          toWarehouseId: w3,
          toWarehouseName: 'Tiga',
          note: 'n',
          lineCount: 1,
        }),
        t1: transfer({
          id: t1,
          fromWarehouseId: main,
          toWarehouseId: w2,
          status: 'posted',
          postedAtUtc: T0 + 1,
          updatedAt: T0 + 1,
          lineCount: 2,
        }),
      }
      const res = await c('inventory:listTransfers', {}, STAFF_WINDOW)
      expect(res).toEqual({ ok: true, transfers: [rows.t3, rows.t2, rows.t1] })
      expect(Object.keys(res)).toEqual(['ok', 'transfers'])
      expect(Object.keys((res.transfers as object[])[0] as object)).toEqual(TRANSFER_KEYS)
      expect(await c('inventory:listTransfers', { warehouseId: w2 })).toEqual({
        ok: true,
        transfers: [rows.t2, rows.t1],
      })
      expect(await c('inventory:listTransfers', { warehouseId: w3, status: 'draft' })).toEqual({
        ok: true,
        transfers: [rows.t3, rows.t2],
      })
      expect(await c('inventory:listTransfers', { status: 'posted', limit: 1 })).toEqual({
        ok: true,
        transfers: [rows.t1],
      })
      expect(await c('inventory:listTransfers', { limit: 2, offset: 2 })).toEqual({
        ok: true,
        transfers: [rows.t1],
      })
      expect(await c('inventory:listTransfers', { warehouseId: 'nope' })).toEqual({
        ok: true,
        transfers: [],
      })
      const got = await c('inventory:getTransfer', { id: t1 }, STAFF_WINDOW)
      expect(got).toEqual({
        ok: true,
        transfer: {
          ...rows.t1,
          lines: [
            tline(a, 'A-1', 'Alpha', 'pcs', '1.0000'),
            tline(cc, 'C-1', 'Gamma', 'pcs', '1.0000'),
          ],
        },
      })
      expect(Object.keys(got)).toEqual(['ok', 'transfer'])
      expect(await c('inventory:getTransfer', { id: 'nope' })).toEqual({ ok: true, transfer: null })
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid(backend, 'inventory:listTransfers', [
        null,
        { status: 'void' },
        { warehouseId: '' },
        { limit: 0 },
        { limit: 5001 },
        { offset: 0.5 },
      ])
      await expectInvalid(backend, 'inventory:getTransfer', [{}, { id: '' }])
    })
  })

  // ── inventory:getStockCard ───────────────────────────────────────────────

  describe('inventory:getStockCard', () => {
    function cardRow(fields: Row): Row {
      return {
        movementId: NANOID,
        tsUtc: T0,
        warehouseId: '',
        qtyIn: '0.0000',
        qtyOut: '0.0000',
        unitCost: '0.0000',
        value: '0.0000',
        runningQty: '0.0000',
        runningValue: '0.0000',
        avgCost: '0.0000',
        refType: null,
        refId: null,
        linkType: null,
        linkId: null,
        documentNumber: null,
        ...fields,
      }
    }

    async function scenario() {
      const main = await mainWarehouse(backend)
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      const a = await newItem(backend, { sku: 'A-1', name: 'Alpha', uom: 'box', defaultCost: '50' })
      await backend.setNow(T0 - 100)
      await receive(backend, a, main, '10', '20')
      await backend.setNow(T0)
      await ok(backend, 'inventory:issueStock', { itemId: a, warehouseId: main, qty: '4' })
      await receive(backend, a, w2, '5', '30')
      await backend.setNow(T0 + 50)
      const adj = await newAdjustment({
        warehouseId: main,
        kind: 'opname',
        lines: [{ itemId: a, countedQty: '7' }],
      })
      await ok(backend, 'inventory:postAdjustment', { id: adj })
      await backend.setNow(T0 + 100)
      await receive(backend, a, main, '1', '25', { refType: 'manual', refId: 'X-1' })
      return { main, w2, a, adj }
    }

    it('every warehouse: oldest first with running quantity, value and average', async () => {
      const { main, w2, a, adj } = await scenario()
      const res = await c('inventory:getStockCard', { itemId: a }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        card: {
          itemId: a,
          sku: 'A-1',
          name: 'Alpha',
          uom: 'box',
          warehouseId: null,
          from: null,
          to: null,
          openingQty: '0.0000',
          openingValue: '0.0000',
          closingQty: '13.0000',
          closingValue: '315.0000',
          rows: [
            cardRow({
              tsUtc: T0 - 100,
              warehouseId: main,
              qtyIn: '10.0000',
              unitCost: '20.0000',
              value: '200.0000',
              runningQty: '10.0000',
              runningValue: '200.0000',
              avgCost: '20.0000',
            }),
            cardRow({
              warehouseId: main,
              qtyOut: '4.0000',
              unitCost: '20.0000',
              value: '-80.0000',
              runningQty: '6.0000',
              runningValue: '120.0000',
              avgCost: '20.0000',
            }),
            cardRow({
              warehouseId: w2,
              qtyIn: '5.0000',
              unitCost: '30.0000',
              value: '150.0000',
              runningQty: '11.0000',
              runningValue: '270.0000',
              // 270 / 11 = 24.5454…
              avgCost: '24.5455',
            }),
            cardRow({
              tsUtc: T0 + 50,
              warehouseId: main,
              qtyIn: '1.0000',
              unitCost: '20.0000',
              value: '20.0000',
              runningQty: '12.0000',
              runningValue: '290.0000',
              avgCost: '24.1667',
              refType: 'stock_adjustment',
              refId: adj,
              linkType: 'stock_adjustment',
              linkId: adj,
              documentNumber: 'ADJ-001/2027',
            }),
            cardRow({
              tsUtc: T0 + 100,
              warehouseId: main,
              qtyIn: '1.0000',
              unitCost: '25.0000',
              value: '25.0000',
              runningQty: '13.0000',
              runningValue: '315.0000',
              avgCost: '24.2308',
              refType: 'manual',
              refId: 'X-1',
            }),
          ],
        },
      })
      expect(Object.keys(res)).toEqual(['ok', 'card'])
      const card = res.card as Row & { rows: Row[] }
      expect(Object.keys(card)).toEqual([
        'itemId',
        'sku',
        'name',
        'uom',
        'warehouseId',
        'from',
        'to',
        'openingQty',
        'openingValue',
        'closingQty',
        'closingValue',
        'rows',
      ])
      expect(Object.keys(card.rows[0] as object)).toEqual([
        'movementId',
        'tsUtc',
        'warehouseId',
        'qtyIn',
        'qtyOut',
        'unitCost',
        'value',
        'runningQty',
        'runningValue',
        'avgCost',
        'refType',
        'refId',
        'linkType',
        'linkId',
        'documentNumber',
      ])
      const ids = (
        await backend.sql<{ id: string }>(
          'SELECT id FROM stock_movements WHERE item_id = ? ORDER BY ts_utc, rowid',
          [a]
        )
      ).map((r) => r.id)
      expect(card.rows.map((r) => r.movementId)).toEqual(ids)
    })

    it('one warehouse and a date window: earlier movements roll into the opening balance', async () => {
      const { main, a, adj } = await scenario()
      expect(
        await c('inventory:getStockCard', { itemId: a, warehouseId: main, from: T0, to: T0 + 50 })
      ).toEqual({
        ok: true,
        card: {
          itemId: a,
          sku: 'A-1',
          name: 'Alpha',
          uom: 'box',
          warehouseId: main,
          from: T0,
          to: T0 + 50,
          openingQty: '10.0000',
          openingValue: '200.0000',
          closingQty: '7.0000',
          closingValue: '140.0000',
          rows: [
            cardRow({
              warehouseId: main,
              qtyOut: '4.0000',
              unitCost: '20.0000',
              value: '-80.0000',
              runningQty: '6.0000',
              runningValue: '120.0000',
              avgCost: '20.0000',
            }),
            cardRow({
              tsUtc: T0 + 50,
              warehouseId: main,
              qtyIn: '1.0000',
              unitCost: '20.0000',
              value: '20.0000',
              runningQty: '7.0000',
              runningValue: '140.0000',
              avgCost: '20.0000',
              refType: 'stock_adjustment',
              refId: adj,
              linkType: 'stock_adjustment',
              linkId: adj,
              documentNumber: 'ADJ-001/2027',
            }),
          ],
        },
      })
      const late = await c('inventory:getStockCard', { itemId: a, from: T0 + 1000 })
      expect(late.card).toMatchObject({
        from: T0 + 1000,
        to: null,
        openingQty: '13.0000',
        openingValue: '315.0000',
        closingQty: '13.0000',
        closingValue: '315.0000',
        rows: [],
      })
      // from after to: everything up to `to` is opening, no rows.
      expect(
        (await c('inventory:getStockCard', { itemId: a, from: T0 + 60, to: T0 })).card
      ).toMatchObject({ openingQty: '11.0000', openingValue: '270.0000', rows: [] })
    })

    it('document links: known types, voids, payments, unknown documents and types', async () => {
      const main = await mainWarehouse(backend)
      const a = await newItem(backend, { sku: 'A-1', name: 'Alpha' })
      const trf = await newWarehouse(backend, 'W2', 'Dua')
      const tid = await newTransfer({
        fromWarehouseId: main,
        toWarehouseId: trf,
        lines: [{ itemId: a, qty: '1' }],
      })
      const refs: Array<[string, string]> = [
        ['sales_invoice', 'inv-missing'],
        ['sales_invoice_void', 'inv-missing'],
        ['stock_transfer', tid],
        ['payment_received', 'pay-missing'],
        ['mystery', 'm-1'],
      ]
      for (const [refType, refId] of refs) {
        await receive(backend, a, main, '1', '1', { refType, refId })
      }
      await receive(backend, a, main, '1', '1', { refType: 'sales_invoice' })
      const res = await c('inventory:getStockCard', { itemId: a })
      const links = (res.card as { rows: Row[] }).rows.map((r) => [
        r.refType,
        r.refId,
        r.linkType,
        r.linkId,
        r.documentNumber,
      ])
      expect(links).toEqual([
        ['sales_invoice', 'inv-missing', 'sales_invoice', 'inv-missing', null],
        ['sales_invoice_void', 'inv-missing', 'sales_invoice', 'inv-missing', null],
        ['stock_transfer', tid, 'stock_transfer', tid, 'TRF-001/2027'],
        ['payment_received', 'pay-missing', null, null, null],
        ['mystery', 'm-1', null, null, null],
        // A ref type without an id links nowhere.
        ['sales_invoice', null, null, null, null],
      ])
    })

    it('rounding and large values; a deleted item still has a card; an unknown one does not', async () => {
      const main = await mainWarehouse(backend)
      const r = await newItem(backend, { sku: 'R-1', name: 'R' })
      await receive(backend, r, main, '0.5', '0.0001')
      await receive(backend, r, main, '999999999999999', '99999.9999')
      await tombstone(backend, r)
      const res = await c('inventory:getStockCard', { itemId: r })
      expect(
        (res.card as { rows: Row[] }).rows.map((x) => [x.value, x.runningValue, x.avgCost])
      ).toEqual([
        // 0.5 × 0.0001 = 0.00005 → 0.0001
        ['0.0001', '0.0001', '0.0001'],
        // TS quirk: decimal.js keeps 20 significant digits, so the exact
        // 99999999899999900000.0001 loses its last 0.0001.
        ['99999999899999900000.0000', '99999999899999900000.0000', '99999.9999'],
      ])
      await expectRefused(
        backend,
        'inventory:getStockCard',
        { itemId: 'nope' },
        err('INVENTORY_NOT_FOUND', 'item_not_found: nope')
      )
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid(backend, 'inventory:getStockCard', [
        {},
        { itemId: '' },
        { itemId: 'a', warehouseId: '' },
        { itemId: 'a', from: -1 },
        { itemId: 'a', from: 1.5 },
        { itemId: 'a', to: '5' },
      ])
    })
  })

  // ── ownership ────────────────────────────────────────────────────────────

  describe('ownership', () => {
    it("no ownership check: staff edits and posts an admin's adjustment, deletes an admin's transfer", async () => {
      const { main, a } = await base()
      const w2 = await newWarehouse(backend, 'W2', 'Dua')
      const adj = await newAdjustment({
        warehouseId: main,
        kind: 'adjustment',
        lines: [{ itemId: a, countedQty: '9' }],
      })
      const upd = await c('inventory:updateAdjustment', { id: adj, reason: 'staff' }, STAFF_WINDOW)
      expect(upd.adjustment).toMatchObject({ reason: 'staff', createdByUserId: rootId })
      const posted = await c('inventory:postAdjustment', { id: adj }, STAFF_WINDOW)
      expect(posted.adjustment).toMatchObject({ status: 'posted', createdByUserId: rootId })
      expect((await journal(adj)).entries).toMatchObject([{ posted_by_user_id: staffId }])
      const trf = await newTransfer({
        fromWarehouseId: main,
        toWarehouseId: w2,
        lines: [{ itemId: a, qty: '1' }],
      })
      expect(await c('inventory:deleteTransfer', { id: trf }, STAFF_WINDOW)).toEqual({ ok: true })
      const audit = await auditRows(backend, 'stock_adjustment')
      expect(audit.map((x) => [x.action, x.actor])).toEqual([
        ['create', rootId],
        ['update', staffId],
        ['update', staffId],
      ])
      expect((await auditRows(backend, 'stock_transfer')).map((x) => [x.action, x.actor])).toEqual([
        ['create', rootId],
        ['delete', staffId],
      ])
    })
  })

  // ── the default warehouse ────────────────────────────────────────────────

  describe('a default warehouse other than MAIN', () => {
    it('documents move stock there; a return goes back where the goods came from', async () => {
      const main = await mainWarehouse(backend)
      const two = await newWarehouse(backend, 'GDG-2', 'Gudang Dua')
      const setDefault = (id: string) =>
        ok(backend, 'inventory:updateWarehouse', { id, isDefault: true })
      await setDefault(two)
      const a = await newItem(backend, { sku: 'A-1', name: 'Alpha' })
      const supplier = (await ok(backend, 'masters:saveSupplier', { name: 'PT Pemasok' }))
        .supplier as Row
      const customer = (await ok(backend, 'masters:saveCustomer', { name: 'Toko' })).customer as Row

      const newBill = await ok(backend, 'purchasing:createVendorBill', {
        supplierId: supplier.id,
        currencyCode: 'IDR',
        lines: [{ itemId: a, qty: '10', unitCost: '100', taxRate: '0' }],
      })
      const billId = (newBill.vendorBill as Row).id
      await ok(backend, 'purchasing:postVendorBill', { billId })
      expect(await stockRow(backend, a, two)).toEqual({ qty: '10.0000', avg_cost: '100.0000' })
      expect(await stockRow(backend, a, main)).toBeUndefined()

      const newInvoice = await ok(backend, 'sales:createInvoice', {
        customerId: customer.id,
        currencyCode: 'IDR',
        lines: [{ itemId: a, qty: '4', unitPrice: '150', taxRate: '0' }],
      })
      const invoiceId = (newInvoice.invoice as Row).id
      await ok(backend, 'sales:postInvoice', { invoiceId })
      expect(await stockRow(backend, a, two)).toEqual({ qty: '6.0000', avg_cost: '100.0000' })

      // The default changes afterwards: returns still use the first warehouse.
      await setDefault(main)
      const credit = await ok(backend, 'sales:createCreditNote', {
        invoiceId,
        lines: [{ itemId: a, qty: '1' }],
      })
      await ok(backend, 'sales:postCreditNote', {
        creditNoteId: (credit.creditNote as Row).id,
      })
      expect(await stockRow(backend, a, two)).toEqual({ qty: '7.0000', avg_cost: '100.0000' })
      const debit = await ok(backend, 'purchasing:createDebitNote', {
        billId,
        lines: [{ itemId: a, qty: '2' }],
      })
      await ok(backend, 'purchasing:postDebitNote', { debitNoteId: (debit.debitNote as Row).id })
      expect(await stockRow(backend, a, two)).toEqual({ qty: '5.0000', avg_cost: '100.0000' })
      expect(await stockRow(backend, a, main)).toBeUndefined()
      expect((await movementRows(backend, a)).map((m) => [m.warehouse_id, m.ref_type])).toEqual([
        [two, 'vendor_bill'],
        [two, 'sales_invoice'],
        [two, 'sales_credit_note'],
        [two, 'purchase_debit_note'],
      ])
    })
  })

  it('a snapshot of every table is unchanged by a read-only tour', async () => {
    const { main, a } = await base()
    const before = await dbState(backend)
    for (const [channel, payload] of [
      ['inventory:listAdjustments', {}],
      ['inventory:getAdjustment', { id: 'x' }],
      ['inventory:listTransfers', {}],
      ['inventory:getTransfer', { id: 'x' }],
      ['inventory:getStockCard', { itemId: a, warehouseId: main }],
      ['inventory:listStockLevels', {}],
      ['inventory:listStockMovements', { itemId: a }],
      ['inventory:getStockLevel', { itemId: a, warehouseId: main }],
      ['inventory:listItems', { includeDeleted: true }],
      ['inventory:listWarehouses', {}],
      ['inventory:getDefaultWarehouse', {}],
    ] as const) {
      expect((await c(channel, payload, STAFF_WINDOW)).ok).toBe(true)
    }
    expect(await dbState(backend)).toEqual(before)
  })
})
