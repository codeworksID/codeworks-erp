/**
 * Parity — price lists (pricing:*) and sales commission (commission:*).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Covered:
 *   - pricing:listLists / getList: NOCASE name order, distinct item and
 *     live-customer counts, items by item name then numeric min qty;
 *   - pricing:saveList: create / update, trimming, NOCASE name clash,
 *     omitted fields reset, audit, the empty-id quirk;
 *   - pricing:setItems: replace-all, duplicate breaks keep the last, min
 *     qty as Decimal.toString, prices 4-dp half-up, rollback on a bad item;
 *   - pricing:deleteList / assignCustomers / quote (highest break reached,
 *     inactive lists, item price fallback);
 *   - commission:listSalespeople / saveSalesperson / assignCustomers /
 *     setInvoiceSalesperson;
 *   - commission:report: posted vs paid basis, REAL base × rate, credit
 *     notes, half-up rounding to whole rupiah, row filter, payouts;
 *   - commission:pay / voidPayout: Dr 5650 / Cr cash, period lock, the
 *     inactive account, reversal, idempotent void;
 *   - request validation and the IPC guard (signed-in).
 *
 * Invoices and credit notes come from SQL fixtures (sales is in the same
 * port wave).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ADMIN_WINDOW,
  DAY,
  insertCreditNote,
  insertCustomer,
  insertInvoice,
  invokeOutcome,
  STAFF_WINDOW,
  signInBoth,
} from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'

vi.mock('electron', async () => {
  const { electronMock } = await import('./electron-mock')
  const { tmpdir: tmp } = await import('node:os')
  const { join: j } = await import('node:path')
  const dir = j(tmp(), 'erp-parity-ts-pricing-commission')
  return { ...electronMock, app: { ...electronMock.app, getPath: () => dir } }
})

const NANOID = /^[A-Za-z0-9_-]{21}$/
const GUEST_WINDOW = 3
/** 2027-01-13T08:00:00Z: the 13th in every zone from UTC-8 to UTC+14. */
const D = T0 - 2 * DAY

const C1 = 'cust-1'
const C2 = 'cust-2'
const C3 = 'cust-3'
const CX = 'cust-gone'
const IT_A = 'it-a'
const IT_B = 'it-b'
const IT_C = 'it-c'
const GONE = 'it-gone'

const SUMMARY_KEYS = ['id', 'name', 'note', 'isActive', 'itemCount', 'customerCount']
const SALESPERSON_KEYS = [
  'id',
  'name',
  'phone',
  'commissionRate',
  'isActive',
  'customerCount',
  'customerIds',
]

const PRICING_CHANNELS = [
  'pricing:listLists',
  'pricing:getList',
  'pricing:saveList',
  'pricing:deleteList',
  'pricing:setItems',
  'pricing:assignCustomers',
  'pricing:quote',
  'commission:listSalespeople',
  'commission:saveSalesperson',
  'commission:assignCustomers',
  'commission:setInvoiceSalesperson',
  'commission:report',
  'commission:pay',
  'commission:voidPayout',
] as const

function guard(res: Envelope): { ok: unknown; code: unknown } {
  return { ok: res.ok, code: res.code }
}

function localDate(sec: number): string {
  const d = new Date(sec * 1000)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

describe.each(BACKENDS)('pricing-commission ($name backend)', (backend) => {
  let rootId = ''
  let staffId = ''

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    ;({ rootId, staffId } = await signInBoth(backend))
    await seed()
  })

  afterEach(async () => {
    await backend.stop()
  })

  // ── helpers ──────────────────────────────────────────────────────────────

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  function outcome(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return invokeOutcome(backend, channel, payload, sender)
  }

  async function count(table: string, where = '1 = 1'): Promise<number> {
    const rows = await backend.sql<{ n: number }>(
      `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`
    )
    return rows[0]?.n ?? -1
  }

  async function seed(): Promise<void> {
    const at = T0 - 30 * DAY
    await insertCustomer(backend, { id: C1, code: 'C-001', name: 'toko Maju', at })
    await insertCustomer(backend, { id: C2, code: 'C-002', name: 'Bintang Jaya', at })
    await insertCustomer(backend, { id: C3, code: 'C-003', name: 'CV Sentosa', at })
    await insertCustomer(backend, { id: CX, code: 'C-004', name: 'Arsip Lama', at })
    await backend.exec('UPDATE customers SET deleted_at = ? WHERE id = ?', [T0 - DAY, CX])
    const item = async (id: string, sku: string, name: string, sell: string, deleted = false) =>
      backend.exec(
        `INSERT INTO items (id, sku, name, uom, sell_price, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, 'pcs', ?, ?, ?, ?)`,
        [id, sku, name, sell, deleted ? T0 - DAY : null, at, at]
      )
    await item(IT_A, 'A-001', 'semen 50kg', '65000')
    await item(IT_B, 'B-001', 'Besi 10mm', '120000.5')
    await item(IT_C, 'C-001', 'Cat tembok', '0')
    await item(GONE, 'X-001', 'Terhapus', '1', true)
  }

  async function auditRows(entity: string) {
    const rows = await backend.sql<{
      actor_user_id: string | null
      entity_id: string
      action: string
      before_json: string | null
      after_json: string | null
      ts_utc: number
    }>(
      'SELECT actor_user_id, entity_id, action, before_json, after_json, ts_utc FROM audit_log WHERE entity = ? ORDER BY rowid',
      [entity]
    )
    return rows.map((r) => ({
      actor: r.actor_user_id,
      entityId: r.entity_id,
      action: r.action,
      before: r.before_json === null ? null : JSON.parse(r.before_json),
      after: r.after_json === null ? null : JSON.parse(r.after_json),
      ts: r.ts_utc,
    }))
  }

  async function snapshot() {
    return {
      lists: await backend.sql('SELECT * FROM price_lists ORDER BY rowid'),
      items: await backend.sql('SELECT * FROM price_list_items ORDER BY rowid'),
      customers: await backend.sql(
        'SELECT id, price_list_id, salesperson_id, updated_at FROM customers ORDER BY id'
      ),
      salespeople: await backend.sql('SELECT * FROM salespeople ORDER BY rowid'),
      invoices: await backend.sql('SELECT id, salesperson_id FROM sales_invoices ORDER BY id'),
      payouts: await backend.sql('SELECT * FROM commission_payouts ORDER BY rowid'),
      journals: await count('journal_entries'),
      audit: await count('audit_log'),
    }
  }

  async function expectInvalid(channel: string, payloads: unknown[]) {
    const before = await snapshot()
    for (const p of payloads) {
      const res = await call(channel, p)
      expect(guard(res), JSON.stringify(p).slice(0, 200)).toEqual({
        ok: false,
        code: 'IPC_VALIDATION_FAILED',
      })
    }
    expect(await snapshot()).toEqual(before)
  }

  async function saveList(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = await call('pricing:saveList', payload)
    if (res.ok !== true) throw new Error(`saveList failed: ${JSON.stringify(res)}`)
    return res.list as Record<string, unknown>
  }

  async function saveSalesperson(payload: Record<string, unknown>): Promise<string> {
    const res = await call('commission:saveSalesperson', payload)
    if (res.ok !== true) throw new Error(`saveSalesperson failed: ${JSON.stringify(res)}`)
    return (res.salesperson as { id: string }).id
  }

  /** Grosir list with breaks on A (1, 3, 10) and B (1), C1 + C2 on it. */
  async function grosir(): Promise<string> {
    const id = (await saveList({ name: 'Grosir', note: 'Toko bangunan' })).id as string
    const res = await call('pricing:setItems', {
      priceListId: id,
      items: [
        { itemId: IT_A, minQty: '10', price: '58000' },
        { itemId: IT_A, minQty: '1', price: '61000' },
        { itemId: IT_A, minQty: '3', price: '59500.5' },
        { itemId: IT_B, minQty: '2.5', price: '110000' },
      ],
    })
    expect(res.ok).toBe(true)
    expect(
      (await call('pricing:assignCustomers', { priceListId: id, customerIds: [C1, C2] })).ok
    ).toBe(true)
    return id
  }

  async function ledger(refId: string) {
    return backend.sql<{
      ref_type: string
      ts_utc: number
      memo: string
      posted_by_user_id: string | null
      code: string
      debit: string
      credit: string
      currency_code: string
    }>(
      `SELECT e.ref_type, e.ts_utc, e.memo, e.posted_by_user_id, a.code, l.debit, l.credit, l.currency_code
       FROM journal_entry_lines l
       JOIN journal_entries e ON e.id = l.journal_entry_id
       JOIN chart_of_accounts a ON a.id = l.account_id
       WHERE e.ref_id = ? ORDER BY e.rowid, l.rowid`,
      [refId]
    )
  }

  // ── pricing:listLists / getList ──────────────────────────────────────────

  describe('pricing:listLists and pricing:getList', () => {
    it('lists by name ignoring case with distinct item and live customer counts', async () => {
      expect(await call('pricing:listLists', {})).toEqual({ ok: true, lists: [] })
      const g = await grosir()
      const r = (await saveList({ name: 'retail', isActive: false })).id as string
      const a = (await saveList({ name: 'Apex' })).id as string
      await call('pricing:assignCustomers', { priceListId: r, customerIds: [CX] })
      const res = await call('pricing:listLists', {}, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        lists: [
          { id: a, name: 'Apex', note: null, isActive: true, itemCount: 0, customerCount: 0 },
          {
            id: g,
            name: 'Grosir',
            note: 'Toko bangunan',
            isActive: true,
            itemCount: 2,
            customerCount: 2,
          },
          // The deleted customer is on it but not counted.
          { id: r, name: 'retail', note: null, isActive: false, itemCount: 0, customerCount: 0 },
        ],
      })
      expect(Object.keys(res)).toEqual(['ok', 'lists'])
      expect(Object.keys((res.lists as Envelope[])[0] ?? {})).toEqual(SUMMARY_KEYS)
    })

    it('gets a list with items by item name then numeric min qty, and live customers by name', async () => {
      const g = await grosir()
      const res = await call('pricing:getList', { id: g }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        list: {
          id: g,
          name: 'Grosir',
          note: 'Toko bangunan',
          isActive: true,
          itemCount: 2,
          customerCount: 2,
          items: [
            {
              itemId: IT_B,
              sku: 'B-001',
              name: 'Besi 10mm',
              uom: 'pcs',
              sellPrice: '120000.5',
              minQty: '2.5',
              price: '110000.0000',
            },
            {
              itemId: IT_A,
              sku: 'A-001',
              name: 'semen 50kg',
              uom: 'pcs',
              sellPrice: '65000',
              minQty: '1',
              price: '61000.0000',
            },
            {
              itemId: IT_A,
              sku: 'A-001',
              name: 'semen 50kg',
              uom: 'pcs',
              sellPrice: '65000',
              minQty: '3',
              price: '59500.5000',
            },
            {
              itemId: IT_A,
              sku: 'A-001',
              name: 'semen 50kg',
              uom: 'pcs',
              sellPrice: '65000',
              minQty: '10',
              price: '58000.0000',
            },
          ],
          customers: [
            { id: C2, code: 'C-002', name: 'Bintang Jaya' },
            { id: C1, code: 'C-001', name: 'toko Maju' },
          ],
        },
      })
      expect(Object.keys(res.list as Envelope)).toEqual([...SUMMARY_KEYS, 'items', 'customers'])
      expect(await outcome('pricing:getList', { id: 'nope' })).toEqual({
        kind: 'failure',
        message: 'price_list_not_found: nope',
      })
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid('pricing:listLists', [null, 'x'])
      await expectInvalid('pricing:getList', [null, {}, { id: '' }, { id: 5 }])
    })
  })

  // ── pricing:saveList ─────────────────────────────────────────────────────

  describe('pricing:saveList', () => {
    it('creates a list, trimming the name, with an audit row', async () => {
      const res = await call(
        'pricing:saveList',
        { name: '  Grosir  ', note: 'Catatan' },
        STAFF_WINDOW
      )
      expect(res.ok).toBe(true)
      const list = res.list as Record<string, unknown>
      expect(list.id).toMatch(NANOID)
      expect(res).toEqual({
        ok: true,
        list: {
          id: list.id,
          name: 'Grosir',
          note: 'Catatan',
          isActive: true,
          itemCount: 0,
          customerCount: 0,
        },
      })
      expect(Object.keys(res)).toEqual(['ok', 'list'])
      expect(Object.keys(list)).toEqual(SUMMARY_KEYS)
      expect(await backend.sql('SELECT * FROM price_lists')).toEqual([
        {
          id: list.id,
          name: 'Grosir',
          note: 'Catatan',
          is_active: 1,
          created_at: T0,
          updated_at: T0,
        },
      ])
      expect(await auditRows('price_list')).toEqual([
        {
          actor: staffId,
          entityId: list.id,
          action: 'create',
          before: null,
          after: { name: 'Grosir', note: 'Catatan' },
          ts: T0,
        },
      ])
    })

    it('updates in place; omitted note becomes null and omitted isActive becomes true', async () => {
      const id = (await saveList({ name: 'Grosir', note: 'x', isActive: false })).id as string
      await backend.setNow(T0 + 60)
      expect(await call('pricing:saveList', { id, name: 'grosir besar' })).toEqual({
        ok: true,
        list: {
          id,
          name: 'grosir besar',
          note: null,
          isActive: true,
          itemCount: 0,
          customerCount: 0,
        },
      })
      expect(
        await backend.sql('SELECT name, note, is_active, created_at, updated_at FROM price_lists')
      ).toEqual([
        { name: 'grosir besar', note: null, is_active: 1, created_at: T0, updated_at: T0 + 60 },
      ])
      // Renaming to its own name in another case is no clash.
      expect(
        (await call('pricing:saveList', { id, name: 'GROSIR BESAR', isActive: false })).list
      ).toMatchObject({ name: 'GROSIR BESAR', isActive: false })
      expect((await auditRows('price_list')).map((a) => [a.action, a.entityId, a.after])).toEqual([
        ['create', id, { name: 'Grosir', note: 'x' }],
        ['update', id, { name: 'grosir besar', note: null }],
        ['update', id, { name: 'GROSIR BESAR', note: null }],
      ])
    })

    it('answers a blank name, a name taken in any case and an unknown id, writing nothing', async () => {
      const a = (await saveList({ name: 'Grosir' })).id as string
      await saveList({ name: 'Retail' })
      const before = await snapshot()
      const cases: Array<[unknown, string]> = [
        [{ name: '   ' }, 'price_list_name_required'],
        [{ name: ' grosir ' }, 'price_list_name_taken'],
        [{ id: a, name: 'RETAIL' }, 'price_list_name_taken'],
        [{ id: 'nope', name: 'Baru' }, 'price_list_not_found: nope'],
      ]
      for (const [payload, message] of cases) {
        expect(await outcome('pricing:saveList', payload), message).toEqual({
          kind: 'failure',
          message,
        })
      }
      expect(await snapshot()).toEqual(before)
    })

    it("TS quirk: an empty id inserts a list with id '' and then fails on the audit row", async () => {
      const res = await outcome('pricing:saveList', { id: '', name: 'Kosong' })
      expect(res.kind).toBe('failure')
      expect(await backend.sql('SELECT id, name FROM price_lists')).toEqual([
        { id: '', name: 'Kosong' },
      ])
      expect(await count('audit_log', "entity = 'price_list'")).toBe(0)
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid('pricing:saveList', [
        null,
        {},
        { name: '' },
        { name: 5 },
        { name: 'x'.repeat(81) },
        { name: 'ok', note: 'x'.repeat(301) },
        { name: 'ok', note: 5 },
        { name: 'ok', isActive: 'yes' },
        { name: 'ok', id: 5 },
      ])
      // The limits themselves are accepted.
      expect(
        (await call('pricing:saveList', { name: 'n'.repeat(80), note: 'x'.repeat(300) })).ok
      ).toBe(true)
    })
  })

  // ── pricing:setItems ─────────────────────────────────────────────────────

  describe('pricing:setItems', () => {
    it('replaces the prices: duplicates keep the last, min qty normalised, prices 4-dp half-up', async () => {
      const id = (await saveList({ name: 'Grosir' })).id as string
      await call('pricing:setItems', {
        priceListId: id,
        items: [{ itemId: IT_C, minQty: '1', price: '5' }],
      })
      await backend.setNow(T0 + 60)
      const res = await call(
        'pricing:setItems',
        {
          priceListId: id,
          items: [
            { itemId: IT_A, minQty: '1', price: '100' },
            { itemId: IT_A, minQty: '010', price: '1234.56785' },
            { itemId: IT_A, minQty: '1.0', price: '200' },
            { itemId: IT_B, minQty: '2.50', price: '99999999999999.99995' },
            { itemId: IT_B, minQty: '0.0001', price: '0' },
          ],
        },
        STAFF_WINDOW
      )
      expect(Object.keys(res)).toEqual(['ok', 'list'])
      expect(res).toEqual({
        ok: true,
        list: {
          id,
          name: 'Grosir',
          note: null,
          isActive: true,
          itemCount: 2,
          customerCount: 0,
          items: [
            {
              itemId: IT_B,
              sku: 'B-001',
              name: 'Besi 10mm',
              uom: 'pcs',
              sellPrice: '120000.5',
              minQty: '0.0001',
              price: '0.0000',
            },
            {
              itemId: IT_B,
              sku: 'B-001',
              name: 'Besi 10mm',
              uom: 'pcs',
              sellPrice: '120000.5',
              minQty: '2.5',
              price: '100000000000000.0000',
            },
            {
              itemId: IT_A,
              sku: 'A-001',
              name: 'semen 50kg',
              uom: 'pcs',
              sellPrice: '65000',
              minQty: '1',
              price: '200.0000',
            },
            {
              itemId: IT_A,
              sku: 'A-001',
              name: 'semen 50kg',
              uom: 'pcs',
              sellPrice: '65000',
              minQty: '10',
              price: '1234.5679',
            },
          ],
          customers: [],
        },
      })
      // Insert order follows the first occurrence of each (item, min qty) key.
      expect(
        await backend.sql('SELECT item_id, min_qty, price FROM price_list_items ORDER BY rowid')
      ).toEqual([
        { item_id: IT_A, min_qty: '1', price: '200.0000' },
        { item_id: IT_A, min_qty: '10', price: '1234.5679' },
        { item_id: IT_B, min_qty: '2.5', price: '100000000000000.0000' },
        { item_id: IT_B, min_qty: '0.0001', price: '0.0000' },
      ])
      expect(await backend.sql('SELECT updated_at FROM price_lists')).toEqual([
        { updated_at: T0 + 60 },
      ])
      expect((await auditRows('price_list')).slice(1)).toEqual([
        {
          actor: rootId,
          entityId: id,
          action: 'update',
          before: null,
          after: { items: 1 },
          ts: T0,
        },
        {
          actor: staffId,
          entityId: id,
          action: 'update',
          before: null,
          after: { items: 4 },
          ts: T0 + 60,
        },
      ])
      // An empty list clears every price.
      expect(
        ((await call('pricing:setItems', { priceListId: id, items: [] })).list as Envelope).items
      ).toEqual([])
      expect(await count('price_list_items')).toBe(0)
    })

    it('refuses an unknown list, a zero min qty and a deleted item, keeping the old prices', async () => {
      const id = await grosir()
      const before = await snapshot()
      const cases: Array<[unknown, string]> = [
        [{ priceListId: 'nope', items: [] }, 'price_list_not_found: nope'],
        [
          { priceListId: id, items: [{ itemId: IT_A, minQty: '0', price: '1' }] },
          'invalid_min_qty: 0',
        ],
        [
          { priceListId: id, items: [{ itemId: IT_A, minQty: '0.00', price: '1' }] },
          'invalid_min_qty: 0.00',
        ],
        [
          {
            priceListId: id,
            items: [
              { itemId: IT_A, minQty: '1', price: '1' },
              { itemId: GONE, minQty: '1', price: '1' },
            ],
          },
          `item_not_found: ${GONE}`,
        ],
        [
          { priceListId: id, items: [{ itemId: 'missing', minQty: '1', price: '1' }] },
          'item_not_found: missing',
        ],
      ]
      for (const [payload, message] of cases) {
        expect(await outcome('pricing:setItems', payload), message).toEqual({
          kind: 'failure',
          message,
        })
      }
      expect(await snapshot()).toEqual(before)
    })

    it('rejects malformed payloads', async () => {
      const id = await grosir()
      const ok = { itemId: IT_A, minQty: '1', price: '1' }
      await expectInvalid('pricing:setItems', [
        null,
        {},
        { priceListId: id },
        { priceListId: '', items: [] },
        { priceListId: id, items: 'x' },
        { priceListId: id, items: Array.from({ length: 5001 }, () => ok) },
        { priceListId: id, items: [{ ...ok, itemId: '' }] },
        { priceListId: id, items: [{ ...ok, minQty: '' }] },
        { priceListId: id, items: [{ ...ok, minQty: '-1' }] },
        { priceListId: id, items: [{ ...ok, minQty: 1 }] },
        { priceListId: id, items: [{ ...ok, price: '-1' }] },
        { priceListId: id, items: [{ ...ok, price: '1e3' }] },
        { priceListId: id, items: [{ ...ok, price: '1.' }] },
        { priceListId: id, items: [{ itemId: IT_A, minQty: '1' }] },
      ])
    })
  })

  // ── pricing:deleteList / assignCustomers ─────────────────────────────────

  describe('pricing:deleteList and pricing:assignCustomers', () => {
    it('deletes a list, its prices and its customer links, with a bare audit row', async () => {
      const id = await grosir()
      const keep = (await saveList({ name: 'Retail' })).id as string
      await backend.setNow(T0 + 60)
      const res = await call('pricing:deleteList', { id }, STAFF_WINDOW)
      expect(res).toEqual({ ok: true })
      expect(Object.keys(res)).toEqual(['ok'])
      expect(await backend.sql('SELECT id FROM price_lists')).toEqual([{ id: keep }])
      expect(await count('price_list_items')).toBe(0)
      // TS quirk: unlinking the customers does not touch their updated_at.
      expect(
        await backend.sql(
          'SELECT id, price_list_id, updated_at FROM customers WHERE id IN (?, ?) ORDER BY id',
          [C1, C2]
        )
      ).toEqual([
        { id: C1, price_list_id: null, updated_at: T0 },
        { id: C2, price_list_id: null, updated_at: T0 },
      ])
      expect((await auditRows('price_list')).at(-1)).toEqual({
        actor: staffId,
        entityId: id,
        action: 'delete',
        before: null,
        after: null,
        ts: T0 + 60,
      })
      const before = await snapshot()
      for (const target of [id, 'nope']) {
        expect(await outcome('pricing:deleteList', { id: target })).toEqual({
          kind: 'failure',
          message: `price_list_not_found: ${target}`,
        })
      }
      expect(await snapshot()).toEqual(before)
    })

    it('puts customers on a list or takes them off, ignoring unknown ids, with no audit row', async () => {
      const id = (await saveList({ name: 'Grosir' })).id as string
      const audit = await count('audit_log')
      await backend.setNow(T0 + 60)
      expect(
        await call(
          'pricing:assignCustomers',
          { priceListId: id, customerIds: [C1, CX, 'ghost'] },
          STAFF_WINDOW
        )
      ).toEqual({ ok: true })
      expect(
        await backend.sql('SELECT id, price_list_id, updated_at FROM customers ORDER BY id')
      ).toEqual([
        { id: C1, price_list_id: id, updated_at: T0 + 60 },
        { id: C2, price_list_id: null, updated_at: T0 - 30 * DAY },
        { id: C3, price_list_id: null, updated_at: T0 - 30 * DAY },
        // A deleted customer is updated too.
        { id: CX, price_list_id: id, updated_at: T0 + 60 },
      ])
      await backend.setNow(T0 + 120)
      expect(
        await call('pricing:assignCustomers', { priceListId: null, customerIds: [C1] })
      ).toEqual({
        ok: true,
      })
      expect(
        await backend.sql('SELECT price_list_id, updated_at FROM customers WHERE id = ?', [C1])
      ).toEqual([{ price_list_id: null, updated_at: T0 + 120 }])
      expect(await call('pricing:assignCustomers', { priceListId: id, customerIds: [] })).toEqual({
        ok: true,
      })
      expect(await count('audit_log')).toBe(audit)
      const before = await snapshot()
      expect(
        await outcome('pricing:assignCustomers', { priceListId: 'nope', customerIds: [C2] })
      ).toEqual({
        kind: 'failure',
        message: 'price_list_not_found: nope',
      })
      // TS quirk: an empty-string list id is falsy, so it is not looked up and is stored as is.
      expect(await call('pricing:assignCustomers', { priceListId: '', customerIds: [C3] })).toEqual(
        { ok: true }
      )
      expect(await backend.sql('SELECT price_list_id FROM customers WHERE id = ?', [C3])).toEqual([
        { price_list_id: '' },
      ])
      expect((await snapshot()).lists).toEqual(before.lists)
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid('pricing:deleteList', [null, {}, { id: '' }, { id: 5 }])
      await expectInvalid('pricing:assignCustomers', [
        null,
        {},
        { customerIds: [] },
        { priceListId: 5, customerIds: [] },
        { priceListId: null },
        { priceListId: null, customerIds: [''] },
        { priceListId: null, customerIds: [5] },
        { priceListId: null, customerIds: Array.from({ length: 5001 }, () => C1) },
      ])
    })
  })

  // ── pricing:quote ────────────────────────────────────────────────────────

  describe('pricing:quote', () => {
    it('takes the highest break the quantity reaches, else the item price', async () => {
      const id = await grosir()
      const res = await call(
        'pricing:quote',
        {
          customerId: C1,
          lines: [
            { itemId: IT_A, qty: '0.5' },
            { itemId: IT_A, qty: '1' },
            { itemId: IT_A, qty: '2.9999' },
            { itemId: IT_A, qty: '3' },
            { itemId: IT_A, qty: '10.5' },
            { itemId: IT_A, qty: '0' },
            { itemId: IT_B, qty: '2' },
            { itemId: IT_B, qty: '2.5' },
            { itemId: IT_C, qty: '1' },
            { itemId: 'ghost', qty: '1' },
          ],
        },
        STAFF_WINDOW
      )
      expect(Object.keys(res)).toEqual(['ok', 'prices'])
      expect(res).toEqual({
        ok: true,
        prices: [
          { itemId: IT_A, price: '65000', source: 'item' },
          { itemId: IT_A, price: '61000.0000', source: 'priceList' },
          { itemId: IT_A, price: '61000.0000', source: 'priceList' },
          { itemId: IT_A, price: '59500.5000', source: 'priceList' },
          { itemId: IT_A, price: '58000.0000', source: 'priceList' },
          { itemId: IT_A, price: '65000', source: 'item' },
          { itemId: IT_B, price: '120000.5', source: 'item' },
          { itemId: IT_B, price: '110000.0000', source: 'priceList' },
          { itemId: IT_C, price: '0', source: 'item' },
          { itemId: 'ghost', price: '0', source: 'item' },
        ],
      })
      expect(Object.keys((res.prices as Envelope[])[0] ?? {})).toEqual([
        'itemId',
        'price',
        'source',
      ])
      // No customer, a customer off the list, an unknown customer: item prices.
      const itemOnly = [{ itemId: IT_A, price: '65000', source: 'item' }]
      for (const customerId of [null, C3, 'ghost']) {
        expect(
          await call('pricing:quote', { customerId, lines: [{ itemId: IT_A, qty: '5' }] })
        ).toEqual({
          ok: true,
          prices: itemOnly,
        })
      }
      // An inactive list no longer prices.
      await call('pricing:saveList', { id, name: 'Grosir', isActive: false })
      expect(
        await call('pricing:quote', { customerId: C1, lines: [{ itemId: IT_A, qty: '5' }] })
      ).toEqual({
        ok: true,
        prices: itemOnly,
      })
      expect(await call('pricing:quote', { customerId: C1, lines: [] })).toEqual({
        ok: true,
        prices: [],
      })
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid('pricing:quote', [
        null,
        {},
        { lines: [] },
        { customerId: 5, lines: [] },
        { customerId: null },
        { customerId: null, lines: [{ itemId: '', qty: '1' }] },
        { customerId: null, lines: [{ itemId: IT_A, qty: '' }] },
        { customerId: null, lines: [{ itemId: IT_A, qty: '-1' }] },
        { customerId: null, lines: [{ itemId: IT_A }] },
        {
          customerId: null,
          lines: Array.from({ length: 501 }, () => ({ itemId: IT_A, qty: '1' })),
        },
      ])
    })
  })

  // ── commission:listSalespeople / saveSalesperson ─────────────────────────

  describe('commission:listSalespeople and commission:saveSalesperson', () => {
    it('creates a salesperson with the rate as Decimal.toString and an audit row', async () => {
      const res = await call(
        'commission:saveSalesperson',
        { name: '  Andi ', phone: '0812', commissionRate: '05.50' },
        STAFF_WINDOW
      )
      expect(res.ok).toBe(true)
      const sp = res.salesperson as Record<string, unknown>
      expect(sp.id).toMatch(NANOID)
      expect(res).toEqual({
        ok: true,
        salesperson: {
          id: sp.id,
          name: 'Andi',
          phone: '0812',
          commissionRate: '5.5',
          isActive: true,
          customerCount: 0,
          customerIds: [],
        },
      })
      expect(Object.keys(res)).toEqual(['ok', 'salesperson'])
      expect(Object.keys(sp)).toEqual(SALESPERSON_KEYS)
      expect(await backend.sql('SELECT * FROM salespeople')).toEqual([
        {
          id: sp.id,
          name: 'Andi',
          phone: '0812',
          commission_rate: '5.5',
          is_active: 1,
          created_at: T0,
          updated_at: T0,
        },
      ])
      expect(await auditRows('salesperson')).toEqual([
        {
          actor: staffId,
          entityId: sp.id,
          action: 'create',
          before: null,
          after: { name: 'Andi', commissionRate: '5.5' },
          ts: T0,
        },
      ])
    })

    it('updates, resets omitted fields, allows 0 and 100, and lists by name with owned customers', async () => {
      const a = await saveSalesperson({
        name: 'budi',
        phone: '1',
        commissionRate: '100',
        isActive: false,
      })
      const b = await saveSalesperson({ name: 'Andi', commissionRate: '0' })
      await backend.setNow(T0 + 60)
      expect(
        await call('commission:saveSalesperson', { id: a, name: 'Budi', commissionRate: '12.250' })
      ).toEqual({
        ok: true,
        salesperson: {
          id: a,
          name: 'Budi',
          phone: null,
          commissionRate: '12.25',
          isActive: true,
          customerCount: 0,
          customerIds: [],
        },
      })
      expect(
        await backend.sql('SELECT updated_at, created_at FROM salespeople WHERE id = ?', [a])
      ).toEqual([{ updated_at: T0 + 60, created_at: T0 }])
      // A second salesperson may share a name.
      const c = await saveSalesperson({ name: 'andi', commissionRate: '1' })
      await call('commission:assignCustomers', { salespersonId: a, customerIds: [C3, C1, CX] })
      const res = await call('commission:listSalespeople', {}, STAFF_WINDOW)
      expect(Object.keys(res)).toEqual(['ok', 'salespeople'])
      const list = res.salespeople as Array<Record<string, unknown>>
      expect(list.map((s) => s.id).slice(2)).toEqual([a])
      expect(new Set(list.slice(0, 2).map((s) => s.id))).toEqual(new Set([b, c]))
      expect(list[2]).toEqual({
        id: a,
        name: 'Budi',
        phone: null,
        commissionRate: '12.25',
        isActive: true,
        customerCount: 2,
        // Customer table order (rowid), deleted customers left out.
        customerIds: [C1, C3],
      })
      expect((await auditRows('salesperson')).map((x) => [x.action, x.entityId, x.after])).toEqual([
        ['create', a, { name: 'budi', commissionRate: '100' }],
        ['create', b, { name: 'Andi', commissionRate: '0' }],
        ['update', a, { name: 'Budi', commissionRate: '12.25' }],
        ['create', c, { name: 'andi', commissionRate: '1' }],
      ])
    })

    it('lists nobody at first', async () => {
      expect(await call('commission:listSalespeople', {})).toEqual({ ok: true, salespeople: [] })
    })

    it('answers a blank name, a rate over 100 and an unknown id, writing nothing', async () => {
      await saveSalesperson({ name: 'Andi', commissionRate: '1' })
      const before = await snapshot()
      const cases: Array<[unknown, string]> = [
        [{ name: '  ', commissionRate: '1' }, 'salesperson_name_required'],
        [{ name: 'X', commissionRate: '100.01' }, 'invalid_commission_rate: 100.01'],
        [{ id: 'nope', name: 'X', commissionRate: '1' }, 'salesperson_not_found: nope'],
      ]
      for (const [payload, message] of cases) {
        expect(await outcome('commission:saveSalesperson', payload), message).toEqual({
          kind: 'failure',
          message,
        })
      }
      expect(await snapshot()).toEqual(before)
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid('commission:listSalespeople', [null])
      await expectInvalid('commission:saveSalesperson', [
        null,
        {},
        { name: 'X' },
        { commissionRate: '1' },
        { name: '', commissionRate: '1' },
        { name: 'x'.repeat(81), commissionRate: '1' },
        { name: 'X', commissionRate: '' },
        { name: 'X', commissionRate: '-1' },
        { name: 'X', commissionRate: 5 },
        { name: 'X', commissionRate: '1', phone: 'x'.repeat(41) },
        { name: 'X', commissionRate: '1', phone: 5 },
        { name: 'X', commissionRate: '1', isActive: 1 },
        { name: 'X', commissionRate: '1', id: 5 },
      ])
    })
  })

  // ── commission:assignCustomers / setInvoiceSalesperson ───────────────────

  describe('commission:assignCustomers and commission:setInvoiceSalesperson', () => {
    it("sets customers' salesperson, copied onto new invoices, and clears it with null", async () => {
      const sp = await saveSalesperson({ name: 'Andi', commissionRate: '2' })
      const audit = await count('audit_log')
      await backend.setNow(T0 + 60)
      expect(
        await call(
          'commission:assignCustomers',
          { salespersonId: sp, customerIds: [C1, 'ghost'] },
          STAFF_WINDOW
        )
      ).toEqual({ ok: true })
      expect(
        await backend.sql('SELECT salesperson_id, updated_at FROM customers WHERE id = ?', [C1])
      ).toEqual([{ salesperson_id: sp, updated_at: T0 + 60 }])
      expect(
        await call('commission:assignCustomers', { salespersonId: null, customerIds: [C1] })
      ).toEqual({
        ok: true,
      })
      expect(await backend.sql('SELECT salesperson_id FROM customers WHERE id = ?', [C1])).toEqual([
        { salesperson_id: null },
      ])
      expect(await count('audit_log')).toBe(audit)
      const before = await snapshot()
      expect(
        await outcome('commission:assignCustomers', { salespersonId: 'nope', customerIds: [C1] })
      ).toEqual({
        kind: 'failure',
        message: 'salesperson_not_found: nope',
      })
      expect(await snapshot()).toEqual(before)
    })

    it('sets or clears the salesperson of one invoice in any status', async () => {
      const sp = await saveSalesperson({ name: 'Andi', commissionRate: '2' })
      await insertInvoice(backend, {
        id: 'inv-1',
        customerId: C1,
        number: 'INV-1',
        total: '1000',
        status: 'posted',
        createdAt: D,
        postedAt: D,
      })
      await insertInvoice(backend, {
        id: 'inv-void',
        customerId: C1,
        number: 'INV-2',
        total: '1000',
        status: 'void',
        createdAt: D,
      })
      await insertInvoice(backend, {
        id: 'inv-gone',
        customerId: C1,
        number: null,
        total: '1000',
        status: 'draft',
        createdAt: D,
        deletedAt: T0,
      })
      const audit = await count('audit_log')
      expect(
        await call(
          'commission:setInvoiceSalesperson',
          { invoiceId: 'inv-1', salespersonId: sp },
          STAFF_WINDOW
        )
      ).toEqual({ ok: true })
      expect(
        await call('commission:setInvoiceSalesperson', { invoiceId: 'inv-void', salespersonId: sp })
      ).toEqual({
        ok: true,
      })
      expect(
        await backend.sql('SELECT id, salesperson_id FROM sales_invoices ORDER BY id')
      ).toEqual([
        { id: 'inv-1', salesperson_id: sp },
        { id: 'inv-gone', salesperson_id: null },
        { id: 'inv-void', salesperson_id: sp },
      ])
      expect(
        await call('commission:setInvoiceSalesperson', {
          invoiceId: 'inv-void',
          salespersonId: null,
        })
      ).toEqual({
        ok: true,
      })
      expect(await count('audit_log')).toBe(audit)
      const before = await snapshot()
      const cases: Array<[unknown, string]> = [
        [{ invoiceId: 'inv-1', salespersonId: 'nope' }, 'salesperson_not_found: nope'],
        [{ invoiceId: 'inv-gone', salespersonId: sp }, 'invoice_not_found: inv-gone'],
        [{ invoiceId: 'ghost', salespersonId: null }, 'invoice_not_found: ghost'],
      ]
      for (const [payload, message] of cases) {
        expect(await outcome('commission:setInvoiceSalesperson', payload), message).toEqual({
          kind: 'failure',
          message,
        })
      }
      expect(await snapshot()).toEqual(before)
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid('commission:assignCustomers', [
        null,
        {},
        { salespersonId: null },
        { salespersonId: 5, customerIds: [] },
        { salespersonId: null, customerIds: [''] },
        { salespersonId: null, customerIds: Array.from({ length: 5001 }, () => C1) },
      ])
      await expectInvalid('commission:setInvoiceSalesperson', [
        null,
        {},
        { invoiceId: 'x' },
        { invoiceId: '', salespersonId: null },
        { invoiceId: 5, salespersonId: null },
        { invoiceId: 'x', salespersonId: 5 },
      ])
    })
  })

  // ── commission:report ────────────────────────────────────────────────────

  describe('commission:report', () => {
    const FROM = T0 - 10 * DAY
    const TO = T0

    async function reportFixtures(): Promise<{
      andi: string
      budi: string
      citra: string
      dewi: string
    }> {
      const andi = await saveSalesperson({ name: 'Andi', commissionRate: '2.5' })
      const budi = await saveSalesperson({ name: 'budi', commissionRate: '10', isActive: false })
      const citra = await saveSalesperson({ name: 'Citra', commissionRate: '5' })
      const dewi = await saveSalesperson({ name: 'Dewi', commissionRate: '3', isActive: false })
      const inv = async (
        id: string,
        number: string | null,
        sp: string | null,
        subtotal: string,
        status: 'draft' | 'posted' | 'paid' | 'void',
        at: number,
        extra: { currency?: string; rate?: string; deletedAt?: number } = {}
      ) => {
        await insertInvoice(backend, {
          id,
          customerId: C1,
          number,
          total: subtotal,
          status,
          createdAt: at,
          postedAt: status === 'draft' ? null : at,
          ...(extra.currency ? { currency: extra.currency } : {}),
          ...(extra.rate ? { rate: extra.rate } : {}),
          ...(extra.deletedAt ? { deletedAt: extra.deletedAt } : {}),
        })
        await backend.exec('UPDATE sales_invoices SET salesperson_id = ? WHERE id = ?', [sp, id])
      }
      // 1234 × 2.5 % = 30.85 → 31
      await inv('i1', 'INV-002', andi, '1234', 'posted', FROM + DAY)
      // 1000.5 → 1001 (half-up); × 2.5 % = 25.025 → 25
      await inv('i2', 'INV-001', andi, '1000.5', 'paid', FROM + DAY)
      // USD 100 at 15000.5 = 1500050; × 10 % = 150005
      await inv('i3', 'INV-003', budi, '100', 'posted', FROM + 2 * DAY, {
        currency: 'USD',
        rate: '15000.5',
      })
      // 1010 − 200 posted credit = 810 (the draft credit note is ignored); × 10 % = 81
      await inv('i4', 'INV-004', budi, '1010', 'paid', FROM + 3 * DAY)
      await insertCreditNote(backend, {
        id: 'cn-1',
        customerId: C1,
        invoiceId: 'i4',
        number: 'CN-1',
        total: '200',
        status: 'posted',
        postedAt: FROM + 3 * DAY,
        createdAt: FROM + 3 * DAY,
      })
      await insertCreditNote(backend, {
        id: 'cn-2',
        customerId: C1,
        invoiceId: 'i4',
        number: 'CN-2',
        total: '500',
        status: 'draft',
        createdAt: FROM + 3 * DAY,
      })
      // 1010 × 5 % = 50.5 → 51 (half-up)
      await inv('i5', 'INV-005', citra, '1010', 'posted', FROM + 4 * DAY)
      // No salesperson: listed with commission 0.
      await inv('i6', 'INV-006', null, '5000', 'posted', FROM + 4 * DAY)
      // Credited past its amount: base clamps at 0.
      await inv('i7', 'INV-007', citra, '100', 'posted', TO)
      await insertCreditNote(backend, {
        id: 'cn-3',
        customerId: C1,
        invoiceId: 'i7',
        number: 'CN-3',
        total: '150',
        status: 'posted',
        postedAt: TO,
        createdAt: TO,
      })
      // Left out: draft, void, deleted, before the period, after it.
      await inv('x1', 'X-1', andi, '999', 'draft', FROM + DAY)
      await inv('x2', 'X-2', andi, '999', 'void', FROM + DAY)
      await inv('x3', 'X-3', andi, '999', 'posted', FROM + DAY, { deletedAt: T0 })
      await inv('x4', 'X-4', andi, '999', 'posted', FROM - 1)
      await inv('x5', 'X-5', andi, '999', 'posted', TO + 1)
      // No issue date: the creation date counts (FROM itself, inclusive).
      await inv('i8', 'INV-008', andi, '400', 'posted', FROM)
      await backend.exec('UPDATE sales_invoices SET issued_at_utc = NULL WHERE id = ?', ['i8'])
      return { andi, budi, citra, dewi }
    }

    it('sums posted and paid invoices per salesperson with REAL bases rounded half-up', async () => {
      const { andi, budi, citra } = await reportFixtures()
      const paid = await call('commission:pay', {
        salespersonId: andi,
        amount: '20',
        paidAtUtc: FROM + 5 * DAY,
        cashAccountCode: '1100',
      })
      expect(paid.ok).toBe(true)
      const payout = (await backend.sql<{ id: string }>('SELECT id FROM commission_payouts'))[0]?.id
      await call('commission:pay', {
        salespersonId: budi,
        amount: '500',
        paidAtUtc: FROM + 5 * DAY,
        cashAccountCode: '1100',
      })
      const voided = (
        await backend.sql<{ id: string }>('SELECT id FROM commission_payouts WHERE amount = ?', [
          '500.0000',
        ])
      )[0]?.id
      await call('commission:voidPayout', { id: voided })
      // Outside the period: not listed, not counted.
      await call('commission:pay', {
        salespersonId: citra,
        amount: '7',
        paidAtUtc: TO + 1,
        cashAccountCode: '1100',
      })
      const res = await call(
        'commission:report',
        { from: FROM, to: TO, basis: 'posted' },
        STAFF_WINDOW
      )
      expect(Object.keys(res)).toEqual(['ok', 'report'])
      expect(Object.keys(res.report as Envelope)).toEqual([
        'from',
        'to',
        'basis',
        'rows',
        'invoices',
        'payouts',
      ])
      expect(res).toEqual({
        ok: true,
        report: {
          from: FROM,
          to: TO,
          basis: 'posted',
          rows: [
            {
              salespersonId: andi,
              name: 'Andi',
              rate: '2.5',
              invoiceCount: 3,
              sales: '2635',
              earned: '66',
              paid: '20',
              due: '46',
            },
            {
              salespersonId: budi,
              name: 'budi',
              rate: '10',
              invoiceCount: 2,
              sales: '1500860',
              earned: '150086',
              paid: '0',
              due: '150086',
            },
            {
              salespersonId: citra,
              name: 'Citra',
              rate: '5',
              invoiceCount: 2,
              sales: '1010',
              earned: '51',
              paid: '0',
              due: '51',
            },
          ],
          invoices: [
            {
              invoiceId: 'i8',
              documentNumber: 'INV-008',
              issuedAtUtc: FROM,
              customerName: 'toko Maju',
              status: 'posted',
              salespersonId: andi,
              base: '400',
              commission: '10',
            },
            {
              invoiceId: 'i2',
              documentNumber: 'INV-001',
              issuedAtUtc: FROM + DAY,
              customerName: 'toko Maju',
              status: 'paid',
              salespersonId: andi,
              base: '1001',
              commission: '25',
            },
            {
              invoiceId: 'i1',
              documentNumber: 'INV-002',
              issuedAtUtc: FROM + DAY,
              customerName: 'toko Maju',
              status: 'posted',
              salespersonId: andi,
              base: '1234',
              commission: '31',
            },
            {
              invoiceId: 'i3',
              documentNumber: 'INV-003',
              issuedAtUtc: FROM + 2 * DAY,
              customerName: 'toko Maju',
              status: 'posted',
              salespersonId: budi,
              base: '1500050',
              commission: '150005',
            },
            {
              invoiceId: 'i4',
              documentNumber: 'INV-004',
              issuedAtUtc: FROM + 3 * DAY,
              customerName: 'toko Maju',
              status: 'paid',
              salespersonId: budi,
              base: '810',
              commission: '81',
            },
            {
              invoiceId: 'i5',
              documentNumber: 'INV-005',
              issuedAtUtc: FROM + 4 * DAY,
              customerName: 'toko Maju',
              status: 'posted',
              salespersonId: citra,
              base: '1010',
              commission: '51',
            },
            {
              invoiceId: 'i6',
              documentNumber: 'INV-006',
              issuedAtUtc: FROM + 4 * DAY,
              customerName: 'toko Maju',
              status: 'posted',
              salespersonId: null,
              base: '5000',
              commission: '0',
            },
            {
              invoiceId: 'i7',
              documentNumber: 'INV-007',
              issuedAtUtc: TO,
              customerName: 'toko Maju',
              status: 'posted',
              salespersonId: citra,
              base: '0',
              commission: '0',
            },
          ],
          payouts: [
            {
              id: payout,
              salespersonId: andi,
              salespersonName: 'Andi',
              paidAtUtc: FROM + 5 * DAY,
              amount: '20.0000',
              cashAccountCode: '1100',
              note: null,
              voided: false,
            },
            {
              id: voided,
              salespersonId: budi,
              salespersonName: 'budi',
              paidAtUtc: FROM + 5 * DAY,
              amount: '500.0000',
              cashAccountCode: '1100',
              note: null,
              voided: true,
            },
          ],
        },
      })
    })

    it('counts only fully paid invoices on the paid basis and drops idle inactive people', async () => {
      const { andi, budi, citra } = await reportFixtures()
      // Overpaid: due never goes below 0.
      await call('commission:pay', {
        salespersonId: citra,
        amount: '1000',
        paidAtUtc: TO,
        cashAccountCode: '1100',
      })
      const res = await call('commission:report', { from: FROM, to: TO, basis: 'paid' })
      const report = res.report as {
        rows: unknown[]
        invoices: Array<{ invoiceId: string }>
        basis: string
      }
      expect(report.basis).toBe('paid')
      expect(report.invoices.map((i) => i.invoiceId)).toEqual(['i2', 'i4'])
      expect(report.rows).toEqual([
        {
          salespersonId: andi,
          name: 'Andi',
          rate: '2.5',
          invoiceCount: 1,
          sales: '1001',
          earned: '25',
          paid: '0',
          due: '25',
        },
        {
          salespersonId: budi,
          name: 'budi',
          rate: '10',
          invoiceCount: 1,
          sales: '810',
          earned: '81',
          paid: '0',
          due: '81',
        },
        {
          salespersonId: citra,
          name: 'Citra',
          rate: '5',
          invoiceCount: 0,
          sales: '0',
          earned: '0',
          paid: '1000',
          due: '0',
        },
      ])
    })

    it('answers an empty report with only the active salespeople', async () => {
      const a = await saveSalesperson({ name: 'Zed', commissionRate: '1' })
      await saveSalesperson({ name: 'Idle', commissionRate: '1', isActive: false })
      expect(await call('commission:report', { from: 0, to: 1, basis: 'paid' })).toEqual({
        ok: true,
        report: {
          from: 0,
          to: 1,
          basis: 'paid',
          rows: [
            {
              salespersonId: a,
              name: 'Zed',
              rate: '1',
              invoiceCount: 0,
              sales: '0',
              earned: '0',
              paid: '0',
              due: '0',
            },
          ],
          invoices: [],
          payouts: [],
        },
      })
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid('commission:report', [
        null,
        {},
        { from: 0, to: 1 },
        { from: 0, to: 1, basis: 'all' },
        { from: -1, to: 1, basis: 'paid' },
        { from: 0, to: 1.5, basis: 'paid' },
        { from: '0', to: 1, basis: 'paid' },
        { to: 1, basis: 'paid' },
      ])
    })
  })

  // ── commission:pay / voidPayout ──────────────────────────────────────────

  describe('commission:pay and commission:voidPayout', () => {
    it('pays out: payout row, Dr 5650 / Cr cash, cash accounts registered, audit rows', async () => {
      const sp = await saveSalesperson({ name: 'Andi', commissionRate: '2' })
      await backend.setNow(T0 + 60)
      const res = await call(
        'commission:pay',
        {
          salespersonId: sp,
          amount: '100.00005',
          paidAtUtc: D,
          cashAccountCode: '1110',
          note: 'Januari',
        },
        STAFF_WINDOW
      )
      expect(res).toEqual({ ok: true })
      expect(Object.keys(res)).toEqual(['ok'])
      const rows = await backend.sql<Record<string, unknown>>('SELECT * FROM commission_payouts')
      const id = rows[0]?.id as string
      expect(id).toMatch(NANOID)
      expect(rows).toEqual([
        {
          id,
          salesperson_id: sp,
          paid_at_utc: D,
          amount: '100.0001',
          cash_account_code: '1110',
          note: 'Januari',
          voided_at_utc: null,
          created_by_user_id: staffId,
          created_at: T0 + 60,
        },
      ])
      expect(await ledger(id)).toEqual([
        {
          ref_type: 'commission_payout',
          ts_utc: D,
          memo: 'Komisi: Januari',
          posted_by_user_id: staffId,
          code: '5650',
          debit: '100.0001',
          credit: '0.0000',
          currency_code: 'IDR',
        },
        {
          ref_type: 'commission_payout',
          ts_utc: D,
          memo: 'Komisi: Januari',
          posted_by_user_id: staffId,
          code: '1110',
          debit: '0.0000',
          credit: '100.0001',
          currency_code: 'IDR',
        },
      ])
      expect(
        await backend.sql(
          'SELECT a.code, c.kind FROM cash_accounts c JOIN chart_of_accounts a ON a.id = c.account_id ORDER BY a.code'
        )
      ).toEqual([
        { code: '1100', kind: 'cash' },
        { code: '1110', kind: 'bank' },
      ])
      expect(await auditRows('commission_payout')).toEqual([
        {
          actor: staffId,
          entityId: id,
          action: 'create',
          before: null,
          after: { salespersonId: sp, amount: '100.0001' },
          ts: T0 + 60,
        },
      ])
      expect(
        (await auditRows('journal_entry')).map((a) => [a.actor, a.after.refType, a.after.refId])
      ).toEqual([[staffId, 'commission_payout', id]])
    })

    it('uses the default memo and keeps a large amount exact', async () => {
      const sp = await saveSalesperson({ name: 'Andi', commissionRate: '2' })
      await call('commission:pay', {
        salespersonId: sp,
        amount: '999999999999.99995',
        paidAtUtc: D,
        cashAccountCode: '1100',
      })
      const id = (
        await backend.sql<{ id: string; amount: string }>(
          'SELECT id, amount FROM commission_payouts'
        )
      )[0]
      expect(id?.amount).toBe('1000000000000.0000')
      expect((await ledger(id?.id ?? '')).map((l) => [l.memo, l.code, l.debit, l.credit])).toEqual([
        ['Komisi penjualan', '5650', '1000000000000.0000', '0.0000'],
        ['Komisi penjualan', '1100', '0.0000', '1000000000000.0000'],
      ])
    })

    it('answers each error in check order and posts nothing', async () => {
      const sp = await saveSalesperson({ name: 'Andi', commissionRate: '2' })
      const ok = { salespersonId: sp, amount: '10', paidAtUtc: D, cashAccountCode: '1100' }
      const before = await snapshot()
      const cases: Array<[unknown, string]> = [
        [{ ...ok, salespersonId: 'nope', amount: '0' }, 'salesperson_not_found: nope'],
        [{ ...ok, amount: '0' }, 'invalid_amount: 0'],
        [{ ...ok, amount: '0.0000', cashAccountCode: '9999' }, 'invalid_amount: 0.0000'],
      ]
      for (const [payload, message] of cases) {
        expect(await outcome('commission:pay', payload), message).toEqual({
          kind: 'failure',
          message,
        })
      }
      expect(await snapshot()).toEqual(before)
      expect(await count('chart_of_accounts')).toBe(0)
      // TS quirk: the cash-account lookup registers 1100 / 1110 before it fails.
      expect(await outcome('commission:pay', { ...ok, cashAccountCode: '9999' })).toEqual({
        kind: 'failure',
        message: 'invalid_cash_account: 9999',
      })
      expect(await snapshot()).toEqual(before)
      expect(await count('cash_accounts')).toBe(2)
      // A ledger account that is not a cash account is refused too.
      await backend.exec(
        "INSERT INTO chart_of_accounts (id, code, name, type, created_at, updated_at) VALUES ('acc-4100', '4100', 'Pendapatan', 'revenue', 0, 0)"
      )
      expect(await outcome('commission:pay', { ...ok, cashAccountCode: '4100' })).toEqual({
        kind: 'failure',
        message: 'invalid_cash_account: 4100',
      })
      // TS quirk: an inactive 1110 Bank makes every payout fail, even one from 1100 Kas,
      // because registering the cash accounts requires both system accounts.
      await backend.exec("UPDATE chart_of_accounts SET is_active = 0 WHERE code = '1110'")
      const bank = (
        await backend.sql<{ id: string }>("SELECT id FROM chart_of_accounts WHERE code = '1110'")
      )[0]?.id
      for (const code of ['1110', '1100']) {
        expect(await call('commission:pay', { ...ok, cashAccountCode: code })).toEqual({
          ok: false,
          code: 'ACCOUNT_INVALID',
          message: `account_inactive: ${bank}`,
        })
      }
      expect(await snapshot()).toEqual(before)
    })

    it('answers PERIOD_CLOSED and ACCOUNT_INVALID with the payout rolled back', async () => {
      const sp = await saveSalesperson({ name: 'Andi', commissionRate: '2' })
      const ok = { salespersonId: sp, amount: '10', paidAtUtc: D, cashAccountCode: '1100' }
      await call('accounting:closePeriod', { closedThroughDate: localDate(D) })
      // Registers the cash accounts first so the snapshot below is stable.
      await call('cashAccounts:list', {})
      const before = await snapshot()
      expect(await call('commission:pay', ok)).toEqual({
        ok: false,
        code: 'PERIOD_CLOSED',
        message: `period_closed: ${new Date(D * 1000).toISOString()} is on/before closed date ${localDate(D)}`,
      })
      await call('accounting:closePeriod', { closedThroughDate: null })
      await backend.exec(
        "INSERT INTO chart_of_accounts (id, code, name, type, is_active, created_at, updated_at) VALUES ('acc-5650', '5650', 'Komisi', 'expense', 0, 0, 0)"
      )
      expect(await call('commission:pay', ok)).toEqual({
        ok: false,
        code: 'ACCOUNT_INVALID',
        message: 'account_inactive: acc-5650',
      })
      const after = await snapshot()
      expect({ ...after, audit: 0 }).toEqual({ ...before, audit: 0 })
      // Only reopening the period was audited.
      expect(after.audit).toBe(before.audit + 1)
    })

    it('voids a payout with a reversal, once; a second void is a no-op', async () => {
      const sp = await saveSalesperson({ name: 'Andi', commissionRate: '2' })
      await call('commission:pay', {
        salespersonId: sp,
        amount: '250',
        paidAtUtc: D,
        cashAccountCode: '1100',
      })
      const id = (await backend.sql<{ id: string }>('SELECT id FROM commission_payouts'))[0]
        ?.id as string
      await backend.setNow(T0 + 60)
      const res = await call('commission:voidPayout', { id }, STAFF_WINDOW)
      expect(res).toEqual({ ok: true })
      expect(Object.keys(res)).toEqual(['ok'])
      expect(await backend.sql('SELECT voided_at_utc, amount FROM commission_payouts')).toEqual([
        { voided_at_utc: T0 + 60, amount: '250.0000' },
      ])
      expect(
        (await ledger(id)).map((l) => [
          l.ref_type,
          l.ts_utc,
          l.memo,
          l.posted_by_user_id,
          l.code,
          l.debit,
          l.credit,
        ])
      ).toEqual([
        ['commission_payout', D, 'Komisi penjualan', rootId, '5650', '250.0000', '0.0000'],
        ['commission_payout', D, 'Komisi penjualan', rootId, '1100', '0.0000', '250.0000'],
        [
          'commission_payout_void',
          D,
          'Batal pembayaran komisi',
          staffId,
          '5650',
          '0.0000',
          '250.0000',
        ],
        [
          'commission_payout_void',
          D,
          'Batal pembayaran komisi',
          staffId,
          '1100',
          '250.0000',
          '0.0000',
        ],
      ])
      expect((await auditRows('commission_payout')).at(-1)).toEqual({
        actor: staffId,
        entityId: id,
        action: 'update',
        before: null,
        after: { voided: true },
        ts: T0 + 60,
      })
      const before = await snapshot()
      expect(await call('commission:voidPayout', { id })).toEqual({ ok: true })
      expect(await snapshot()).toEqual(before)
      expect(await outcome('commission:voidPayout', { id: 'nope' })).toEqual({
        kind: 'failure',
        message: 'commission_payout_not_found: nope',
      })
    })

    it('refuses to void in a closed period', async () => {
      const sp = await saveSalesperson({ name: 'Andi', commissionRate: '2' })
      await call('commission:pay', {
        salespersonId: sp,
        amount: '250',
        paidAtUtc: D,
        cashAccountCode: '1100',
      })
      const id = (await backend.sql<{ id: string }>('SELECT id FROM commission_payouts'))[0]
        ?.id as string
      await call('accounting:closePeriod', { closedThroughDate: localDate(D) })
      const before = await snapshot()
      expect(await call('commission:voidPayout', { id })).toEqual({
        ok: false,
        code: 'PERIOD_CLOSED',
        message: `period_closed: ${new Date(D * 1000).toISOString()} is on/before closed date ${localDate(D)}`,
      })
      expect(await snapshot()).toEqual(before)
    })

    it('rejects malformed payloads', async () => {
      const sp = await saveSalesperson({ name: 'Andi', commissionRate: '2' })
      const ok = { salespersonId: sp, amount: '10', paidAtUtc: D, cashAccountCode: '1100' }
      await expectInvalid('commission:pay', [
        null,
        {},
        { ...ok, salespersonId: '' },
        { ...ok, salespersonId: undefined },
        { ...ok, amount: '-1' },
        { ...ok, amount: '' },
        { ...ok, amount: 10 },
        { ...ok, paidAtUtc: -1 },
        { ...ok, paidAtUtc: 1.5 },
        { ...ok, paidAtUtc: undefined },
        { ...ok, cashAccountCode: '11' },
        { ...ok, cashAccountCode: '1234567' },
        { ...ok, cashAccountCode: 'KAS' },
        { ...ok, cashAccountCode: 1100 },
        { ...ok, note: 'x'.repeat(201) },
        { ...ok, note: 5 },
      ])
      await expectInvalid('commission:voidPayout', [null, {}, { id: '' }, { id: 5 }])
    })
  })

  // ── access ───────────────────────────────────────────────────────────────

  describe('access', () => {
    const payloads: Record<string, unknown> = {
      'pricing:listLists': {},
      'pricing:getList': { id: 'x' },
      'pricing:saveList': { name: 'X' },
      'pricing:deleteList': { id: 'x' },
      'pricing:setItems': { priceListId: 'x', items: [] },
      'pricing:assignCustomers': { priceListId: null, customerIds: [C1] },
      'pricing:quote': { customerId: null, lines: [] },
      'commission:listSalespeople': {},
      'commission:saveSalesperson': { name: 'X', commissionRate: '1' },
      'commission:assignCustomers': { salespersonId: null, customerIds: [C1] },
      'commission:setInvoiceSalesperson': { invoiceId: 'x', salespersonId: null },
      'commission:report': { from: 0, to: 1, basis: 'posted' },
      'commission:pay': { salespersonId: 'x', amount: '1', paidAtUtc: D, cashAccountCode: '1100' },
      'commission:voidPayout': { id: 'x' },
    }

    it('every channel needs a signed-in window', async () => {
      const before = await snapshot()
      for (const channel of PRICING_CHANNELS) {
        expect(guard(await call(channel, payloads[channel], GUEST_WINDOW)), channel).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
        })
      }
      expect(await snapshot()).toEqual(before)
    })

    it('every channel passes the guard for admin and staff', async () => {
      await grosir()
      for (const channel of PRICING_CHANNELS) {
        for (const sender of [ADMIN_WINDOW, STAFF_WINDOW]) {
          // A thrown handler error (kind 'failure') also means the guard let it through.
          const out = await invokeOutcome(backend, channel, payloads[channel], sender)
          const code = out.kind === 'envelope' ? out.value.code : undefined
          expect(['FORBIDDEN', 'UNAUTHENTICATED'], channel).not.toContain(code)
        }
      }
    })

    it('staff may use every channel on records anyone made', async () => {
      const list = await grosir()
      const sp = await saveSalesperson({ name: 'Andi', commissionRate: '2' })
      expect(
        (await call('pricing:saveList', { id: list, name: 'Grosir 2' }, STAFF_WINDOW)).ok
      ).toBe(true)
      expect(
        (
          await call(
            'commission:saveSalesperson',
            { id: sp, name: 'A', commissionRate: '3' },
            STAFF_WINDOW
          )
        ).ok
      ).toBe(true)
      expect((await call('pricing:deleteList', { id: list }, STAFF_WINDOW)).ok).toBe(true)
    })
  })
})
