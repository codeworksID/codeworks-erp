/**
 * Parity — surat jalan (delivery:*).
 *
 * Runs against the Rust core.
 *
 * Covered:
 *   - delivery:create from a confirmed sales order and for a customer
 *     alone: 4-dp quantities, the yearly `delivery_order` sequence (local
 *     year of the document date), the audit row, every business error in
 *     check order, and that a failed create rolls back the header and the
 *     sequence counter;
 *   - delivery:list (issued DESC, created DESC, filters, deleted rows),
 *     delivery:get, delivery:openLines (REAL sums of draft + shipped +
 *     invoiced surat jalan, void and deleted ones ignored, service lines
 *     hidden);
 *   - delivery:delete (drafts only, soft delete, audit);
 *   - delivery:ship: stock issued at the moving-average cost (4-dp half-up),
 *     Dr 1310 / Cr 1300, period lock, inactive system account, insufficient
 *     stock, the re-check against the order, and a zero-cost shipment;
 *   - delivery:void: stock back at the shipped cost, reversal entry;
 *   - delivery:invoice: a draft invoice priced from the order lines (or the
 *     customer's price list / item price), document-level PPN rounded
 *     down, the invoice and delivery links;
 *   - request validation and the IPC guard (signed-in only).
 *
 * Sales orders, items, stock and price lists come from SQL fixtures (sales
 * and pricing are in the same port wave).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ADMIN_WINDOW,
  DAY,
  insertCustomer,
  insertSalesOrder,
  invokeOutcome,
  STAFF_WINDOW,
  signInBoth,
} from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'

const NANOID = /^[A-Za-z0-9_-]{21}$/
const GUEST_WINDOW = 3
/** Document date: 2027-01-13T08:00:00Z (the 13th in every zone from UTC-8 to UTC+14). */
const D = T0 - 2 * DAY

const C1 = 'cust-1'
const C2 = 'cust-2'
const WH = 'wh-main'
const WH2 = 'wh-two'
const IT_A = 'it-a'
const IT_B = 'it-b'
const SVC = 'it-svc'
const OFF = 'it-off'
const GONE = 'it-gone'
const FREE = 'it-free'
const SO1 = 'so-1'
const SO2 = 'so-draft'
const SO3 = 'so-c2'
const L1 = 'sol-1'
const L2 = 'sol-2'
const L3 = 'sol-3'
const L4 = 'sol-4'

const DELIVERY_KEYS = [
  'id',
  'documentNumber',
  'customerId',
  'customerName',
  'customerAddress',
  'salesOrderId',
  'salesOrderNumber',
  'warehouseId',
  'warehouseName',
  'status',
  'issuedAtUtc',
  'shipTo',
  'driver',
  'vehicle',
  'note',
  'invoiceId',
  'invoiceNumber',
  'totalQty',
  'lines',
]
const LINE_KEYS = ['id', 'itemId', 'sku', 'name', 'uom', 'qty', 'unitCost', 'orderLineId']

function guard(res: Envelope): { ok: unknown; code: unknown } {
  return { ok: res.ok, code: res.code }
}

/** Local calendar date 'YYYY-MM-DD' of a unix instant (the period lock is local). */
function localDate(sec: number): string {
  const d = new Date(sec * 1000)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

describe.each(BACKENDS)('delivery ($name backend)', (backend) => {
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

  async function item(
    id: string,
    sku: string,
    name: string,
    opts: { uom?: string; sell?: string; type?: string; active?: number; deleted?: number } = {}
  ): Promise<void> {
    await backend.exec(
      `INSERT INTO items (id, sku, name, uom, sell_price, item_type, is_active, deleted_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        sku,
        name,
        opts.uom ?? 'pcs',
        opts.sell ?? '0',
        opts.type ?? 'stock',
        opts.active ?? 1,
        opts.deleted ?? null,
        T0 - 30 * DAY,
        T0 - 30 * DAY,
      ]
    )
  }

  async function stock(itemId: string, wh: string, qty: string, avg: string): Promise<void> {
    await backend.exec(
      'INSERT INTO stock_levels (item_id, warehouse_id, qty, avg_cost) VALUES (?, ?, ?, ?)',
      [itemId, wh, qty, avg]
    )
  }

  async function orderLine(
    id: string,
    soId: string,
    itemId: string,
    qty: string,
    price: string,
    tax: string,
    sort: number
  ): Promise<void> {
    await backend.exec(
      `INSERT INTO sales_order_lines (id, sales_order_id, item_id, qty, unit_price, tax_rate, line_total, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, soId, itemId, qty, price, tax, '0', sort]
    )
  }

  async function seed(): Promise<void> {
    await insertCustomer(backend, { id: C1, code: 'C-001', name: 'Toko Maju', at: T0 - 30 * DAY })
    await backend.exec('UPDATE customers SET address = ?, payment_terms_days = 14 WHERE id = ?', [
      'Jl. Merdeka 1, Bandung',
      C1,
    ])
    await insertCustomer(backend, { id: C2, code: 'C-002', name: 'CV Sentosa', at: T0 - 30 * DAY })
    await backend.exec(
      "INSERT INTO warehouses (id, code, name, is_default) VALUES (?, 'WH-MAIN', 'Gudang Utama', 1)",
      [WH]
    )
    await backend.exec(
      "INSERT INTO warehouses (id, code, name, is_default) VALUES (?, 'WH-TWO', 'Gudang Dua', 0)",
      [WH2]
    )
    await item(IT_A, 'A-001', 'Semen 50kg', { uom: 'sak', sell: '65000' })
    await item(IT_B, 'B-001', 'Besi 10mm', { uom: 'btg', sell: '120000' })
    await item(SVC, 'S-001', 'Ongkos kirim', { type: 'service', sell: '50000' })
    await item(OFF, 'X-001', 'Barang nonaktif', { active: 0 })
    await item(GONE, 'X-002', 'Barang terhapus', { deleted: T0 - DAY })
    await item(FREE, 'F-001', 'Barang gratis')
    // 5-dp average: the issue cost rounds half-up to 1234.5679.
    await stock(IT_A, WH, '100.0000', '1234.56785')
    await stock(IT_B, WH, '10.0000', '2000.0000')
    await stock(IT_A, WH2, '3.0000', '1000.0000')
    await stock(FREE, WH, '5.0000', '0.0000')
    await insertSalesOrder(backend, {
      id: SO1,
      customerId: C1,
      number: 'SO-007/2027',
      status: 'confirmed',
      createdAt: T0 - 5 * DAY,
    })
    await orderLine(L1, SO1, IT_A, '10', '19999.99', '11', 0)
    await orderLine(L2, SO1, IT_B, '5', '50000', '11', 1)
    await orderLine(L3, SO1, SVC, '1', '50000', '0', 2)
    await insertSalesOrder(backend, {
      id: SO2,
      customerId: C1,
      number: 'SO-008/2027',
      status: 'draft',
      createdAt: T0 - 5 * DAY,
    })
    await insertSalesOrder(backend, {
      id: SO3,
      customerId: C2,
      number: null,
      status: 'confirmed',
      createdAt: T0 - 5 * DAY,
    })
    await orderLine(L4, SO3, IT_A, '1', '70000', '0', 0)
  }

  function orderPayload(lines?: unknown[]) {
    return {
      customerId: C1,
      salesOrderId: SO1,
      issuedAtUtc: D,
      shipTo: 'Proyek Dago 7',
      driver: 'Budi',
      vehicle: 'D 1234 XY',
      note: 'Bongkar pagi',
      lines: lines ?? [
        { itemId: IT_A, qty: '4', orderLineId: L1 },
        { itemId: IT_B, qty: '2.5', orderLineId: L2 },
      ],
    }
  }

  function freePayload(lines?: unknown[], extra: Record<string, unknown> = {}) {
    return {
      customerId: C2,
      issuedAtUtc: D,
      lines: lines ?? [{ itemId: IT_A, qty: '0.3333' }],
      ...extra,
    }
  }

  async function create(payload: unknown, sender = ADMIN_WINDOW): Promise<Record<string, unknown>> {
    const res = await call('delivery:create', payload, sender)
    if (res.ok !== true) throw new Error(`create failed: ${JSON.stringify(res)}`)
    return res.delivery as Record<string, unknown>
  }

  async function createShipped(payload: unknown = orderPayload()): Promise<string> {
    const doc = await create(payload)
    const res = await call('delivery:ship', { id: doc.id })
    if (res.ok !== true) throw new Error(`ship failed: ${JSON.stringify(res)}`)
    return doc.id as string
  }

  async function lineIds(deliveryId: string): Promise<string[]> {
    const rows = await backend.sql<{ id: string }>(
      'SELECT id FROM delivery_order_lines WHERE delivery_order_id = ? ORDER BY sort_order',
      [deliveryId]
    )
    return rows.map((r) => r.id)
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

  async function ledger(refId: string) {
    return backend.sql(
      `SELECT e.ref_type, e.ts_utc, e.memo, e.posted_by_user_id, a.code, l.debit, l.credit,
              l.currency_code, l.fx_rate_locked, l.original_currency_code, l.original_amount
       FROM journal_entry_lines l
       JOIN journal_entries e ON e.id = l.journal_entry_id
       JOIN chart_of_accounts a ON a.id = l.account_id
       WHERE e.ref_id = ? ORDER BY e.rowid, l.rowid`,
      [refId]
    )
  }

  async function levels() {
    return backend.sql(
      'SELECT item_id, warehouse_id, qty, avg_cost FROM stock_levels ORDER BY item_id, warehouse_id'
    )
  }

  async function movements() {
    return backend.sql(
      `SELECT ts_utc, item_id, warehouse_id, qty_in, qty_out, unit_cost, ref_type, ref_id, created_by_user_id
       FROM stock_movements ORDER BY rowid`
    )
  }

  async function sequenceSetting(type: string): Promise<unknown> {
    const rows = await backend.sql<{ value: string }>('SELECT value FROM settings WHERE key = ?', [
      `sequence.config.${type}`,
    ])
    return rows[0] ? JSON.parse(rows[0].value) : null
  }

  async function snapshot() {
    return {
      deliveries: await backend.sql('SELECT * FROM delivery_orders ORDER BY rowid'),
      lines: await backend.sql('SELECT * FROM delivery_order_lines ORDER BY rowid'),
      levels: await levels(),
      movements: await count('stock_movements'),
      journals: await count('journal_entries'),
      invoices: await count('sales_invoices'),
      audit: await count('audit_log'),
      settings: await backend.sql('SELECT key, value FROM settings ORDER BY key'),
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

  /** The order-linked surat jalan of `orderPayload()` as returned right after create. */
  function draftDoc(id: string, ids: string[], number = 'SJ-001/2027') {
    return {
      id,
      documentNumber: number,
      customerId: C1,
      customerName: 'Toko Maju',
      customerAddress: 'Jl. Merdeka 1, Bandung',
      salesOrderId: SO1,
      salesOrderNumber: 'SO-007/2027',
      warehouseId: WH,
      warehouseName: 'Gudang Utama',
      status: 'draft',
      issuedAtUtc: D,
      shipTo: 'Proyek Dago 7',
      driver: 'Budi',
      vehicle: 'D 1234 XY',
      note: 'Bongkar pagi',
      invoiceId: null,
      invoiceNumber: null,
      totalQty: '6.5000',
      lines: [
        {
          id: ids[0],
          itemId: IT_A,
          sku: 'A-001',
          name: 'Semen 50kg',
          uom: 'sak',
          qty: '4.0000',
          unitCost: '0',
          orderLineId: L1,
        },
        {
          id: ids[1],
          itemId: IT_B,
          sku: 'B-001',
          name: 'Besi 10mm',
          uom: 'btg',
          qty: '2.5000',
          unitCost: '0',
          orderLineId: L2,
        },
      ],
    }
  }

  // ── delivery:create ──────────────────────────────────────────────────────

  describe('delivery:create', () => {
    it('creates a draft from a confirmed order: rows, number, sequence, audit', async () => {
      const res = await call('delivery:create', orderPayload())
      expect(res.ok).toBe(true)
      expect(Object.keys(res)).toEqual(['ok', 'delivery'])
      const doc = res.delivery as Record<string, unknown>
      expect(doc.id).toMatch(NANOID)
      const ids = await lineIds(doc.id as string)
      expect(ids).toHaveLength(2)
      for (const l of ids) expect(l).toMatch(NANOID)
      expect(res).toEqual({ ok: true, delivery: draftDoc(doc.id as string, ids) })
      expect(Object.keys(doc)).toEqual(DELIVERY_KEYS)
      expect(Object.keys((doc.lines as Record<string, unknown>[])[0] ?? {})).toEqual(LINE_KEYS)

      expect(
        await backend.sql(
          `SELECT document_number, customer_id, sales_order_id, warehouse_id, status, issued_at_utc, ship_to,
                  driver, vehicle, note, invoice_id, shipped_at_utc, voided_at_utc, deleted_at,
                  created_by_user_id, created_at, updated_at FROM delivery_orders`
        )
      ).toEqual([
        {
          document_number: 'SJ-001/2027',
          customer_id: C1,
          sales_order_id: SO1,
          warehouse_id: WH,
          status: 'draft',
          issued_at_utc: D,
          ship_to: 'Proyek Dago 7',
          driver: 'Budi',
          vehicle: 'D 1234 XY',
          note: 'Bongkar pagi',
          invoice_id: null,
          shipped_at_utc: null,
          voided_at_utc: null,
          deleted_at: null,
          created_by_user_id: rootId,
          created_at: T0,
          updated_at: T0,
        },
      ])
      expect(
        await backend.sql(
          'SELECT item_id, sales_order_line_id, qty, unit_cost, sort_order FROM delivery_order_lines ORDER BY sort_order'
        )
      ).toEqual([
        { item_id: IT_A, sales_order_line_id: L1, qty: '4.0000', unit_cost: '0', sort_order: 0 },
        { item_id: IT_B, sales_order_line_id: L2, qty: '2.5000', unit_cost: '0', sort_order: 1 },
      ])
      expect(await sequenceSetting('delivery_order')).toEqual({
        pattern: 'SJ-[0-999]/[YYYY]',
        nextNumber: 2,
        resetPolicy: 'yearly',
        lastResetKey: '2027',
      })
      expect(await auditRows('delivery_order')).toEqual([
        {
          actor: rootId,
          entityId: doc.id,
          action: 'create',
          before: null,
          after: draftDoc(doc.id as string, ids),
          ts: T0,
        },
      ])
      // Nothing moves on create.
      expect(await count('stock_movements')).toBe(0)
      expect(await count('journal_entries')).toBe(0)
    })

    it('creates a customer-only draft in the default warehouse with empty text as null', async () => {
      const doc = await create(
        freePayload(undefined, { shipTo: null, warehouseId: null }),
        STAFF_WINDOW
      )
      const ids = await lineIds(doc.id as string)
      expect(doc).toEqual({
        id: doc.id,
        documentNumber: 'SJ-001/2027',
        customerId: C2,
        customerName: 'CV Sentosa',
        customerAddress: null,
        salesOrderId: null,
        salesOrderNumber: null,
        warehouseId: WH,
        warehouseName: 'Gudang Utama',
        status: 'draft',
        issuedAtUtc: D,
        shipTo: null,
        driver: null,
        vehicle: null,
        note: null,
        invoiceId: null,
        invoiceNumber: null,
        totalQty: '0.3333',
        lines: [
          {
            id: ids[0],
            itemId: IT_A,
            sku: 'A-001',
            name: 'Semen 50kg',
            uom: 'sak',
            qty: '0.3333',
            unitCost: '0',
            orderLineId: null,
          },
        ],
      })
      expect(
        await backend.sql('SELECT created_by_user_id FROM delivery_orders WHERE id = ?', [doc.id])
      ).toEqual([{ created_by_user_id: staffId }])
    })

    it('uses an explicit warehouse, rounds quantities half-up to 4 dp and numbers in sequence', async () => {
      const a = await create(freePayload([{ itemId: IT_A, qty: '1.23455' }], { warehouseId: WH2 }))
      expect(a).toMatchObject({
        documentNumber: 'SJ-001/2027',
        warehouseId: WH2,
        warehouseName: 'Gudang Dua',
        totalQty: '1.2346',
      })
      const b = await create(
        freePayload([
          { itemId: IT_A, qty: '999999999999999.9999' },
          { itemId: IT_A, qty: '0.00004' },
          { itemId: IT_B, qty: '2' },
        ])
      )
      expect(b.documentNumber).toBe('SJ-002/2027')
      expect((b.lines as Array<{ qty: string }>).map((l) => l.qty)).toEqual([
        '999999999999999.9999',
        '0.0000',
        '2.0000',
      ])
      expect(b.totalQty).toBe('1000000000000001.9999')
      expect(await sequenceSetting('delivery_order')).toMatchObject({ nextNumber: 3 })
    })

    it('skips a number already taken and numbers by the local year of the document date', async () => {
      await backend.exec(
        `INSERT INTO delivery_orders (id, document_number, customer_id, warehouse_id, status, issued_at_utc, created_at, updated_at)
         VALUES ('legacy', 'SJ-001/2027', ?, ?, 'void', ?, ?, ?)`,
        [C1, WH, D, T0, T0]
      )
      const a = await create(freePayload())
      expect(a.documentNumber).toBe('SJ-002/2027')
      // 2026-06-15: a different year resets the yearly counter.
      const b = await create(freePayload(undefined, { issuedAtUtc: 1_781_524_800 }))
      expect(b.documentNumber).toBe('SJ-001/2026')
      expect(await sequenceSetting('delivery_order')).toEqual({
        pattern: 'SJ-[0-999]/[YYYY]',
        nextNumber: 2,
        resetPolicy: 'yearly',
        lastResetKey: '2026',
      })
    })

    it('answers each business error in check order and writes nothing', async () => {
      await backend.exec('UPDATE customers SET deleted_at = ? WHERE id = ?', [T0 - DAY, C2])
      const before = await snapshot()
      const cases: Array<[unknown, string]> = [
        [{ ...orderPayload(), customerId: 'nope' }, 'customer_not_found: nope'],
        [freePayload(), `customer_not_found: ${C2}`],
        [{ ...orderPayload(), warehouseId: 'wh-x' }, 'warehouse_not_found: wh-x'],
        [{ ...orderPayload(), salesOrderId: 'so-x' }, 'sales_order_not_found: so-x'],
        [{ ...orderPayload(), salesOrderId: SO3 }, 'sales_order_customer_mismatch'],
        [{ ...orderPayload(), salesOrderId: SO2 }, 'sales_order_not_confirmed: draft'],
        [
          {
            ...orderPayload(),
            salesOrderId: null,
            lines: [{ itemId: IT_A, qty: '1', orderLineId: L1 }],
          },
          'order_line_without_order',
        ],
        [
          orderPayload([{ itemId: IT_A, qty: '1' }]),
          'order_line_required: every line must come from the order',
        ],
        [orderPayload([{ itemId: IT_A, qty: '1', orderLineId: 'x' }]), 'order_line_not_found: x'],
        [
          orderPayload([{ itemId: IT_B, qty: '1', orderLineId: L1 }]),
          `order_line_not_found: ${L1}`,
        ],
        // The service line is not deliverable, so it is not an open order line.
        [orderPayload([{ itemId: SVC, qty: '1', orderLineId: L3 }]), `order_line_not_found: ${L3}`],
        [
          orderPayload([
            { itemId: IT_A, qty: '6', orderLineId: L1 },
            { itemId: IT_A, qty: '4.5', orderLineId: L1 },
          ]),
          'qty_exceeds_order: A-001 10.5000 > 10.0000',
        ],
      ]
      for (const [payload, message] of cases) {
        expect(await outcome('delivery:create', payload), message).toEqual({
          kind: 'failure',
          message,
        })
      }
      expect(await snapshot()).toEqual(before)
    })

    it('rolls the header and the sequence back when a line fails', async () => {
      const before = await snapshot()
      const cases: Array<[unknown[], string]> = [
        [[{ itemId: 'missing', qty: '1' }], 'item_not_found: missing'],
        [[{ itemId: OFF, qty: '1' }], `item_not_found: ${OFF}`],
        [[{ itemId: GONE, qty: '1' }], `item_not_found: ${GONE}`],
        [[{ itemId: SVC, qty: '1' }], `service_item_not_shippable: ${SVC}`],
        [
          [
            { itemId: IT_A, qty: '1' },
            { itemId: IT_B, qty: '0' },
          ],
          'invalid_qty: 0',
        ],
        [[{ itemId: IT_A, qty: '0.0000' }], 'invalid_qty: 0.0000'],
      ]
      for (const [lines, message] of cases) {
        expect(
          await outcome('delivery:create', { customerId: C1, issuedAtUtc: D, lines }),
          message
        ).toEqual({ kind: 'failure', message })
      }
      expect(await snapshot()).toEqual(before)
      expect(await sequenceSetting('delivery_order')).toBeNull()
    })

    it('rejects malformed payloads', async () => {
      const base = freePayload()
      const many = Array.from({ length: 501 }, () => ({ itemId: IT_A, qty: '1' }))
      await expectInvalid('delivery:create', [
        null,
        'x',
        {},
        { ...base, customerId: undefined },
        { ...base, customerId: '' },
        { ...base, customerId: 5 },
        { ...base, salesOrderId: 5 },
        { ...base, warehouseId: 5 },
        { ...base, issuedAtUtc: undefined },
        { ...base, issuedAtUtc: -1 },
        { ...base, issuedAtUtc: 1.5 },
        { ...base, issuedAtUtc: '1800000000' },
        { ...base, shipTo: 'x'.repeat(501) },
        { ...base, shipTo: 5 },
        { ...base, driver: 'x'.repeat(121) },
        { ...base, vehicle: 'x'.repeat(61) },
        { ...base, note: 'x'.repeat(501) },
        { ...base, lines: undefined },
        { ...base, lines: [] },
        { ...base, lines: many },
        { ...base, lines: 'x' },
        { ...base, lines: [{ itemId: '', qty: '1' }] },
        { ...base, lines: [{ qty: '1' }] },
        { ...base, lines: [{ itemId: IT_A }] },
        { ...base, lines: [{ itemId: IT_A, qty: 1 }] },
        { ...base, lines: [{ itemId: IT_A, qty: '-1' }] },
        { ...base, lines: [{ itemId: IT_A, qty: '1e3' }] },
        { ...base, lines: [{ itemId: IT_A, qty: '1.' }] },
        { ...base, lines: [{ itemId: IT_A, qty: '.5' }] },
        { ...base, lines: [{ itemId: IT_A, qty: '' }] },
        { ...base, lines: [{ itemId: IT_A, qty: '1', orderLineId: 5 }] },
      ])
    })

    it('accepts the text limits exactly', async () => {
      const doc = await create(
        freePayload(undefined, {
          shipTo: 's'.repeat(500),
          driver: 'd'.repeat(120),
          vehicle: 'v'.repeat(60),
          note: 'n'.repeat(500),
        })
      )
      expect([
        (doc.shipTo as string).length,
        (doc.driver as string).length,
        (doc.vehicle as string).length,
        (doc.note as string).length,
      ]).toEqual([500, 120, 60, 500])
    })
  })

  // ── delivery:list / get ──────────────────────────────────────────────────

  describe('delivery:list and delivery:get', () => {
    it('lists newest document date first, then newest created, without deleted rows', async () => {
      expect(await call('delivery:list', {})).toEqual({ ok: true, deliveries: [] })
      const a = await create(freePayload())
      await backend.setNow(T0 + 60)
      const b = await create(freePayload())
      await backend.setNow(T0 + 120)
      const c = await create(freePayload(undefined, { issuedAtUtc: D - DAY }))
      const d = await create(orderPayload([{ itemId: IT_A, qty: '1', orderLineId: L1 }]))
      const gone = await create(freePayload(undefined, { issuedAtUtc: D + DAY }))
      expect((await call('delivery:delete', { id: gone.id })).ok).toBe(true)
      const res = await call('delivery:list', {})
      expect(Object.keys(res)).toEqual(['ok', 'deliveries'])
      const docs = res.deliveries as Array<Record<string, unknown>>
      expect(docs.map((x) => x.id)).toEqual([d.id, b.id, a.id, c.id])
      expect(docs[0]).toEqual(d)
      expect(Object.keys(docs[0] ?? {})).toEqual(DELIVERY_KEYS)

      expect(
        ((await call('delivery:list', { salesOrderId: SO1 })).deliveries as Envelope[]).map(
          (x) => x.id
        )
      ).toEqual([d.id])
      expect((await call('delivery:list', { salesOrderId: 'none' })).deliveries).toEqual([])
      // An empty filter string means no filter.
      expect((await call('delivery:list', { salesOrderId: '' })).deliveries).toHaveLength(4)
      expect((await call('delivery:list', { status: 'shipped' })).deliveries).toEqual([])
      await call('delivery:ship', { id: a.id })
      const shipped = (await call('delivery:list', { status: 'shipped' }, STAFF_WINDOW))
        .deliveries as Envelope[]
      expect(shipped.map((x) => x.id)).toEqual([a.id])
      expect(
        (
          (await call('delivery:list', { status: 'draft', salesOrderId: SO1 }))
            .deliveries as Envelope[]
        ).map((x) => x.id)
      ).toEqual([d.id])
    })

    it('gets one surat jalan and reports a missing or deleted one', async () => {
      const doc = await create(orderPayload())
      const res = await call('delivery:get', { id: doc.id }, STAFF_WINDOW)
      expect(res).toEqual({ ok: true, delivery: doc })
      expect(Object.keys(res)).toEqual(['ok', 'delivery'])
      expect(await outcome('delivery:get', { id: 'nope' })).toEqual({
        kind: 'failure',
        message: 'delivery_order_not_found: nope',
      })
      await call('delivery:delete', { id: doc.id })
      expect(await outcome('delivery:get', { id: doc.id })).toEqual({
        kind: 'failure',
        message: `delivery_order_not_found: ${doc.id}`,
      })
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid('delivery:list', [
        null,
        { status: 'bogus' },
        { status: 5 },
        { salesOrderId: 5 },
      ])
      await expectInvalid('delivery:get', [null, {}, { id: '' }, { id: 5 }])
    })
  })

  // ── delivery:openLines ───────────────────────────────────────────────────

  describe('delivery:openLines', () => {
    it('shows ordered, done and remaining per stock line of the order', async () => {
      const res = await call('delivery:openLines', { salesOrderId: SO1 }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        lines: [
          {
            orderLineId: L1,
            itemId: IT_A,
            sku: 'A-001',
            name: 'Semen 50kg',
            uom: 'sak',
            ordered: '10',
            done: '0.0000',
            remaining: '10.0000',
          },
          {
            orderLineId: L2,
            itemId: IT_B,
            sku: 'B-001',
            name: 'Besi 10mm',
            uom: 'btg',
            ordered: '5',
            done: '0.0000',
            remaining: '5.0000',
          },
        ],
      })
      expect(Object.keys(res)).toEqual(['ok', 'lines'])
      expect(Object.keys((res.lines as Envelope[])[0] ?? {})).toEqual([
        'orderLineId',
        'itemId',
        'sku',
        'name',
        'uom',
        'ordered',
        'done',
        'remaining',
      ])
    })

    it('counts drafts and shipped ones as REAL sums, ignores void and deleted ones', async () => {
      // 0.1 + 0.2 as REAL is 0.30000000000000004: rounded to 4 dp.
      await create(orderPayload([{ itemId: IT_A, qty: '0.1', orderLineId: L1 }]))
      await createShipped(orderPayload([{ itemId: IT_A, qty: '0.2', orderLineId: L1 }]))
      const voided = await createShipped(
        orderPayload([{ itemId: IT_B, qty: '5', orderLineId: L2 }])
      )
      await call('delivery:void', { id: voided })
      const deleted = await create(orderPayload([{ itemId: IT_B, qty: '1', orderLineId: L2 }]))
      await call('delivery:delete', { id: deleted.id })
      await create(orderPayload([{ itemId: IT_B, qty: '3.33335', orderLineId: L2 }]))
      const lines = (await call('delivery:openLines', { salesOrderId: SO1 })).lines as Envelope[]
      expect(lines.map((l) => [l.ordered, l.done, l.remaining])).toEqual([
        ['10', '0.3000', '9.7000'],
        ['5', '3.3334', '1.6666'],
      ])
    })

    it('never shows a negative remainder and answers [] for an unknown order', async () => {
      // An over-delivery inserted directly (older data): remaining is clamped at 0.
      await backend.exec(
        `INSERT INTO delivery_orders (id, document_number, customer_id, sales_order_id, warehouse_id, status, issued_at_utc, created_at, updated_at)
         VALUES ('old', 'OLD-1', ?, ?, ?, 'shipped', ?, ?, ?)`,
        [C2, SO3, WH, D, T0, T0]
      )
      await backend.exec(
        "INSERT INTO delivery_order_lines (id, delivery_order_id, item_id, sales_order_line_id, qty, sort_order) VALUES ('old-l', 'old', ?, ?, '1.5', 0)",
        [IT_A, L4]
      )
      expect(await call('delivery:openLines', { salesOrderId: SO3 })).toEqual({
        ok: true,
        lines: [
          {
            orderLineId: L4,
            itemId: IT_A,
            sku: 'A-001',
            name: 'Semen 50kg',
            uom: 'sak',
            ordered: '1',
            done: '1.5000',
            remaining: '0.0000',
          },
        ],
      })
      // No status check: a draft order's lines are listed too.
      expect(
        ((await call('delivery:openLines', { salesOrderId: SO2 })).lines as unknown[]).length
      ).toBe(0)
      expect(await call('delivery:openLines', { salesOrderId: 'nope' })).toEqual({
        ok: true,
        lines: [],
      })
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid('delivery:openLines', [
        null,
        {},
        { salesOrderId: '' },
        { salesOrderId: 1 },
      ])
    })
  })

  // ── delivery:delete ──────────────────────────────────────────────────────

  describe('delivery:delete', () => {
    it('soft-deletes a draft and writes a delete audit row with the before shape', async () => {
      const doc = await create(orderPayload())
      await backend.setNow(T0 + 300)
      const res = await call('delivery:delete', { id: doc.id }, STAFF_WINDOW)
      expect(res).toEqual({ ok: true })
      expect(Object.keys(res)).toEqual(['ok'])
      expect(
        await backend.sql(
          'SELECT status, deleted_at, updated_at FROM delivery_orders WHERE id = ?',
          [doc.id]
        )
      ).toEqual([{ status: 'draft', deleted_at: T0 + 300, updated_at: T0 + 300 }])
      expect(await count('delivery_order_lines')).toBe(2)
      const audit = await auditRows('delivery_order')
      expect(audit[1]).toEqual({
        actor: staffId,
        entityId: doc.id,
        action: 'delete',
        before: doc,
        after: null,
        ts: T0 + 300,
      })
      // The number stays consumed.
      expect((await create(orderPayload())).documentNumber).toBe('SJ-002/2027')
    })

    it('refuses a shipped, invoiced or void one, a missing one and a second delete', async () => {
      const doc = await create(freePayload())
      await call('delivery:delete', { id: doc.id })
      const shipped = await createShipped()
      const invoiced = await createShipped(freePayload([{ itemId: IT_B, qty: '1' }]))
      await call('delivery:invoice', { id: invoiced })
      const voided = await createShipped(freePayload([{ itemId: IT_B, qty: '1' }]))
      await call('delivery:void', { id: voided })
      const before = await snapshot()
      const cases: Array<[string, string]> = [
        [doc.id as string, `delivery_order_not_found: ${doc.id}`],
        ['nope', 'delivery_order_not_found: nope'],
        [shipped, 'not_draft: surat jalan is shipped'],
        [invoiced, 'not_draft: surat jalan is invoiced'],
        [voided, 'not_draft: surat jalan is void'],
      ]
      for (const [id, message] of cases) {
        expect(await outcome('delivery:delete', { id }), message).toEqual({
          kind: 'failure',
          message,
        })
      }
      expect(await snapshot()).toEqual(before)
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid('delivery:delete', [null, {}, { id: '' }, { id: 5 }])
    })
  })

  // ── delivery:ship ────────────────────────────────────────────────────────

  describe('delivery:ship', () => {
    it('issues stock at the average cost, posts Dr 1310 / Cr 1300 and marks it shipped', async () => {
      const doc = await create(orderPayload())
      const ids = await lineIds(doc.id as string)
      await backend.setNow(T0 + 600)
      const res = await call('delivery:ship', { id: doc.id }, STAFF_WINDOW)
      const draft = draftDoc(doc.id as string, ids)
      const shipped = {
        ...draft,
        status: 'shipped',
        lines: [
          { ...draft.lines[0], unitCost: '1234.5679' },
          { ...draft.lines[1], unitCost: '2000.0000' },
        ],
      }
      expect(res).toEqual({ ok: true, delivery: shipped })
      expect(Object.keys(res)).toEqual(['ok', 'delivery'])
      expect(Object.keys(res.delivery as Envelope)).toEqual(DELIVERY_KEYS)

      expect(
        await backend.sql(
          'SELECT status, shipped_at_utc, updated_at, voided_at_utc FROM delivery_orders WHERE id = ?',
          [doc.id]
        )
      ).toEqual([
        { status: 'shipped', shipped_at_utc: T0 + 600, updated_at: T0 + 600, voided_at_utc: null },
      ])
      expect(await levels()).toEqual([
        { item_id: IT_A, warehouse_id: WH, qty: '96.0000', avg_cost: '1234.5679' },
        { item_id: IT_A, warehouse_id: WH2, qty: '3.0000', avg_cost: '1000.0000' },
        { item_id: IT_B, warehouse_id: WH, qty: '7.5000', avg_cost: '2000.0000' },
        { item_id: FREE, warehouse_id: WH, qty: '5.0000', avg_cost: '0.0000' },
      ])
      expect(await movements()).toEqual([
        {
          ts_utc: D,
          item_id: IT_A,
          warehouse_id: WH,
          qty_in: '0.0000',
          qty_out: '4.0000',
          unit_cost: '1234.5679',
          ref_type: 'delivery_order',
          ref_id: doc.id,
          created_by_user_id: staffId,
        },
        {
          ts_utc: D,
          item_id: IT_B,
          warehouse_id: WH,
          qty_in: '0.0000',
          qty_out: '2.5000',
          unit_cost: '2000.0000',
          ref_type: 'delivery_order',
          ref_id: doc.id,
          created_by_user_id: staffId,
        },
      ])
      // 4 × 1234.5679 + 2.5 × 2000 = 9938.2716
      const posting = {
        ref_type: 'delivery_order',
        ts_utc: D,
        memo: 'Surat jalan SJ-001/2027',
        posted_by_user_id: staffId,
        currency_code: 'IDR',
        fx_rate_locked: '1',
        original_currency_code: null,
        original_amount: null,
      }
      expect(await ledger(doc.id as string)).toEqual([
        { ...posting, code: '1310', debit: '9938.2716', credit: '0.0000' },
        { ...posting, code: '1300', debit: '0.0000', credit: '9938.2716' },
      ])
      expect(
        await backend.sql(
          "SELECT code, name, type FROM chart_of_accounts WHERE code IN ('1300', '1310') ORDER BY code"
        )
      ).toEqual([
        { code: '1300', name: 'Persediaan', type: 'asset' },
        { code: '1310', name: 'Persediaan Terkirim Belum Ditagih', type: 'asset' },
      ])
      const audit = await auditRows('delivery_order')
      expect(audit).toHaveLength(2)
      expect(audit[1]).toEqual({
        actor: staffId,
        entityId: doc.id,
        action: 'update',
        // TS quirk: the before shape is built after the commit, so its lines
        // already carry the shipped unit costs (status and the rest are the draft's).
        before: { ...draft, lines: shipped.lines },
        after: shipped,
        ts: T0 + 600,
      })
      const journalAudit = await auditRows('journal_entry')
      expect(journalAudit.map((a) => [a.actor, a.action, a.after.refType, a.after.refId])).toEqual([
        [staffId, 'create', 'delivery_order', doc.id],
      ])
    })

    it('rounds a fractional cost half-up and handles a large shipment', async () => {
      const small = await createShipped(freePayload([{ itemId: IT_A, qty: '0.3333' }]))
      // 0.3333 × 1234.5679 = 411.48148107 → 411.4815
      expect((await ledger(small)).map((l) => [l.code, l.debit, l.credit])).toEqual([
        ['1310', '411.4815', '0.0000'],
        ['1300', '0.0000', '411.4815'],
      ])
      await stock(IT_B, WH2, '1000000.0000', '999999999.9999')
      const big = await createShipped(
        freePayload([{ itemId: IT_B, qty: '1000000' }], { warehouseId: WH2 })
      )
      expect((await ledger(big)).map((l) => [l.code, l.debit, l.credit])).toEqual([
        ['1310', '999999999999900.0000', '0.0000'],
        ['1300', '0.0000', '999999999999900.0000'],
      ])
      expect(
        await backend.sql(
          'SELECT qty, avg_cost FROM stock_levels WHERE item_id = ? AND warehouse_id = ?',
          [IT_B, WH2]
        )
      ).toEqual([{ qty: '0.0000', avg_cost: '999999999.9999' }])
    })

    it('refuses a closed period with PERIOD_CLOSED and leaves everything as it was', async () => {
      const doc = await create(orderPayload())
      expect((await call('accounting:closePeriod', { closedThroughDate: localDate(D) })).ok).toBe(
        true
      )
      const before = await snapshot()
      expect(await call('delivery:ship', { id: doc.id })).toEqual({
        ok: false,
        code: 'PERIOD_CLOSED',
        message: `period_closed: ${new Date(D * 1000).toISOString()} is on/before closed date ${localDate(D)}`,
      })
      expect(await snapshot()).toEqual(before)
      // The day before is still open.
      expect(
        (await call('accounting:closePeriod', { closedThroughDate: localDate(D - DAY) })).ok
      ).toBe(true)
      expect((await call('delivery:ship', { id: doc.id })).ok).toBe(true)
    })

    it('answers ACCOUNT_INVALID when 1310 is inactive', async () => {
      const doc = await create(orderPayload())
      await backend.exec(
        "INSERT INTO chart_of_accounts (id, code, name, type, is_active, created_at, updated_at) VALUES ('acc-1310', '1310', 'Terkirim', 'asset', 0, 0, 0)"
      )
      const before = await snapshot()
      expect(await call('delivery:ship', { id: doc.id })).toEqual({
        ok: false,
        code: 'ACCOUNT_INVALID',
        message: 'account_inactive: acc-1310',
      })
      expect(await snapshot()).toEqual(before)
    })

    it('refuses insufficient stock, an over-shipped order, a zero cost and a non-draft', async () => {
      const short = await create(freePayload([{ itemId: IT_B, qty: '10.0001' }]))
      // Two drafts for the whole of L2, then the order line shrinks to 4:
      // the first ships, the second no longer fits.
      const first = await create(orderPayload([{ itemId: IT_B, qty: '3', orderLineId: L2 }]))
      const second = await create(orderPayload([{ itemId: IT_B, qty: '2', orderLineId: L2 }]))
      expect((await call('delivery:ship', { id: first.id })).ok).toBe(true)
      await backend.exec("UPDATE sales_order_lines SET qty = '4' WHERE id = ?", [L2])
      const zero = await create(freePayload([{ itemId: FREE, qty: '1' }]))
      const before = await snapshot()
      const cases: Array<[unknown, string]> = [
        [short.id, `insufficient_stock: item ${IT_B} on-hand 7.0000 < requested 10.0001`],
        [second.id, 'qty_exceeds_order: B-001 2.0000 > 1.0000'],
        // TS quirk: a shipment whose cost is zero posts an empty entry and fails.
        [zero.id, 'line_must_be_single_sided: line 0 has both/neither debit+credit > 0'],
        [first.id, 'not_draft: surat jalan is shipped'],
        ['nope', 'delivery_order_not_found: nope'],
      ]
      for (const [id, message] of cases) {
        expect(await outcome('delivery:ship', { id }), message).toEqual({
          kind: 'failure',
          message,
        })
      }
      expect(await snapshot()).toEqual(before)
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid('delivery:ship', [null, {}, { id: '' }, { id: 5 }])
    })
  })

  // ── delivery:void ────────────────────────────────────────────────────────

  describe('delivery:void', () => {
    it('puts the goods back at the shipped cost and reverses the entry', async () => {
      const id = await createShipped()
      const shipped = (await call('delivery:get', { id })).delivery as Record<string, unknown>
      await backend.setNow(T0 + 900)
      const res = await call('delivery:void', { id }, STAFF_WINDOW)
      expect(res).toEqual({ ok: true, delivery: { ...shipped, status: 'void' } })
      expect(Object.keys(res)).toEqual(['ok', 'delivery'])
      expect(
        await backend.sql(
          'SELECT status, shipped_at_utc, voided_at_utc, updated_at FROM delivery_orders WHERE id = ?',
          [id]
        )
      ).toEqual([
        { status: 'void', shipped_at_utc: T0, voided_at_utc: T0 + 900, updated_at: T0 + 900 },
      ])
      expect(await levels()).toEqual([
        { item_id: IT_A, warehouse_id: WH, qty: '100.0000', avg_cost: '1234.5679' },
        { item_id: IT_A, warehouse_id: WH2, qty: '3.0000', avg_cost: '1000.0000' },
        { item_id: IT_B, warehouse_id: WH, qty: '10.0000', avg_cost: '2000.0000' },
        { item_id: FREE, warehouse_id: WH, qty: '5.0000', avg_cost: '0.0000' },
      ])
      expect((await movements()).slice(2)).toEqual([
        {
          ts_utc: D,
          item_id: IT_A,
          warehouse_id: WH,
          qty_in: '4.0000',
          qty_out: '0.0000',
          unit_cost: '1234.5679',
          ref_type: 'delivery_order_void',
          ref_id: id,
          created_by_user_id: staffId,
        },
        {
          ts_utc: D,
          item_id: IT_B,
          warehouse_id: WH,
          qty_in: '2.5000',
          qty_out: '0.0000',
          unit_cost: '2000.0000',
          ref_type: 'delivery_order_void',
          ref_id: id,
          created_by_user_id: staffId,
        },
      ])
      expect(
        (await ledger(id)).map((l) => [
          l.ref_type,
          l.memo,
          l.posted_by_user_id,
          l.code,
          l.debit,
          l.credit,
        ])
      ).toEqual([
        ['delivery_order', 'Surat jalan SJ-001/2027', rootId, '1310', '9938.2716', '0.0000'],
        ['delivery_order', 'Surat jalan SJ-001/2027', rootId, '1300', '0.0000', '9938.2716'],
        // The reversal keeps the line order and swaps the sides.
        [
          'delivery_order_void',
          'Batal surat jalan SJ-001/2027',
          staffId,
          '1310',
          '0.0000',
          '9938.2716',
        ],
        [
          'delivery_order_void',
          'Batal surat jalan SJ-001/2027',
          staffId,
          '1300',
          '9938.2716',
          '0.0000',
        ],
      ])
      const audit = await auditRows('delivery_order')
      expect(audit.map((a) => [a.action, a.actor])).toEqual([
        ['create', rootId],
        ['update', rootId],
        ['update', staffId],
      ])
      expect(audit[2]).toMatchObject({ before: shipped, after: { ...shipped, status: 'void' } })
      // The order's quantities are free again.
      const open = (await call('delivery:openLines', { salesOrderId: SO1 })).lines as Envelope[]
      expect(open.map((l) => l.remaining)).toEqual(['10.0000', '5.0000'])
    })

    it('re-averages the cost when the stock moved meanwhile', async () => {
      const id = await createShipped(freePayload([{ itemId: IT_B, qty: '2.5' }]))
      // After shipping: 7.5 @ 2000. New stock at another cost: 10 @ 2350.
      await backend.exec(
        "UPDATE stock_levels SET qty = '17.5000', avg_cost = '2200.0000' WHERE item_id = ? AND warehouse_id = ?",
        [IT_B, WH]
      )
      expect((await call('delivery:void', { id })).ok).toBe(true)
      // (17.5 × 2200 + 2.5 × 2000) / 20 = 2175
      expect(
        await backend.sql(
          'SELECT qty, avg_cost FROM stock_levels WHERE item_id = ? AND warehouse_id = ?',
          [IT_B, WH]
        )
      ).toEqual([{ qty: '20.0000', avg_cost: '2175.0000' }])
    })

    it('refuses a draft, an invoiced, a void and a missing one, and a closed period', async () => {
      const draft = await create(freePayload())
      const invoiced = await createShipped(freePayload([{ itemId: IT_B, qty: '1' }]))
      await call('delivery:invoice', { id: invoiced })
      const voided = await createShipped(freePayload([{ itemId: IT_B, qty: '1' }]))
      await call('delivery:void', { id: voided })
      const shipped = await createShipped(freePayload([{ itemId: IT_B, qty: '1' }]))
      await call('accounting:closePeriod', { closedThroughDate: localDate(D) })
      const before = await snapshot()
      const cases: Array<[unknown, string]> = [
        [draft.id, 'not_shipped: surat jalan is draft'],
        [invoiced, 'delivery_invoiced: void or delete its invoice first'],
        [voided, 'not_shipped: surat jalan is void'],
        ['nope', 'delivery_order_not_found: nope'],
      ]
      for (const [id, message] of cases) {
        expect(await outcome('delivery:void', { id }), message).toEqual({
          kind: 'failure',
          message,
        })
      }
      expect(await call('delivery:void', { id: shipped })).toEqual({
        ok: false,
        code: 'PERIOD_CLOSED',
        message: `period_closed: ${new Date(D * 1000).toISOString()} is on/before closed date ${localDate(D)}`,
      })
      expect(await snapshot()).toEqual(before)
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid('delivery:void', [null, {}, { id: '' }, { id: 5 }])
    })
  })

  // ── delivery:invoice ─────────────────────────────────────────────────────

  describe('delivery:invoice', () => {
    it('makes a draft invoice priced from the order lines with PPN rounded down', async () => {
      const id = await createShipped()
      const shipped = (await call('delivery:get', { id })).delivery as Record<string, unknown>
      await backend.setNow(T0 + 1200)
      const res = await call('delivery:invoice', { id }, STAFF_WINDOW)
      expect(res.ok).toBe(true)
      expect(Object.keys(res)).toEqual(['ok', 'invoiceId'])
      const invoiceId = res.invoiceId as string
      expect(invoiceId).toMatch(NANOID)
      expect(res).toEqual({ ok: true, invoiceId })
      expect(
        await backend.sql(
          `SELECT document_number, customer_id, sales_order_id, delivery_order_id, currency_code, fx_rate_locked,
                  fx_rate_locked_at, subtotal, tax_amount, total, status, issued_at_utc, due_at_utc, posted_at_utc,
                  salesperson_id, created_by_user_id, created_at, updated_at
           FROM sales_invoices`
        )
      ).toEqual([
        {
          document_number: 'INV-001/2027',
          customer_id: C1,
          sales_order_id: SO1,
          delivery_order_id: id,
          currency_code: 'IDR',
          fx_rate_locked: '1',
          fx_rate_locked_at: null,
          // 4 × 19999.99 + 2.5 × 50000 = 204999.96; 11 % = 22549.9956 → 22549.
          // The order's untaxed service (50000) comes along on its first invoice.
          subtotal: '254999.9600',
          tax_amount: '22549.0000',
          total: '277548.9600',
          status: 'draft',
          issued_at_utc: T0 + 1200,
          due_at_utc: T0 + 1200 + 14 * DAY,
          posted_at_utc: null,
          salesperson_id: null,
          created_by_user_id: staffId,
          created_at: T0 + 1200,
          updated_at: T0 + 1200,
        },
      ])
      expect(
        await backend.sql(
          'SELECT item_id, qty, unit_price, line_total, tax_rate, currency_code FROM sales_invoice_lines ORDER BY rowid'
        )
      ).toEqual([
        {
          item_id: IT_A,
          qty: '4.0000',
          unit_price: '19999.9900',
          line_total: '88798.9600',
          tax_rate: '11',
          currency_code: 'IDR',
        },
        {
          item_id: IT_B,
          qty: '2.5000',
          unit_price: '50000.0000',
          line_total: '138750.0000',
          tax_rate: '11',
          currency_code: 'IDR',
        },
        {
          item_id: SVC,
          qty: '1.0000',
          unit_price: '50000.0000',
          line_total: '50000.0000',
          tax_rate: '0',
          currency_code: 'IDR',
        },
      ])
      expect(
        await backend.sql(
          'SELECT status, invoice_id, updated_at FROM delivery_orders WHERE id = ?',
          [id]
        )
      ).toEqual([{ status: 'invoiced', invoice_id: invoiceId, updated_at: T0 + 1200 }])
      expect(await call('delivery:get', { id })).toEqual({
        ok: true,
        delivery: {
          ...shipped,
          status: 'invoiced',
          invoiceId,
          invoiceNumber: 'INV-001/2027',
        },
      })
      // Part of the order is still to be delivered, so it stays open.
      expect((await call('sales:getOrder', { id: SO1 })).order).toMatchObject({
        status: 'confirmed',
        progress: 'partly_invoiced',
      })
      // TS quirk: invoicing writes the invoice's audit row but none for the surat jalan.
      expect((await auditRows('delivery_order')).map((a) => a.action)).toEqual(['create', 'update'])
      const inv = await auditRows('sales_invoice')
      expect(inv.map((a) => [a.actor, a.entityId, a.action])).toEqual([
        [staffId, invoiceId, 'create'],
      ])
      // No posting yet: only the shipment entry exists.
      expect(await count('journal_entries')).toBe(1)
      expect(await sequenceSetting('sales_invoice')).toEqual({
        pattern: 'INV-[0-999]/[YYYY]',
        nextNumber: 2,
        resetPolicy: 'yearly',
        lastResetKey: '2027',
      })
    })

    it('prices a customer-only surat jalan from the price list, else the item price, on the given date', async () => {
      await backend.exec(
        "INSERT INTO price_lists (id, name, is_active, created_at, updated_at) VALUES ('pl', 'Grosir', 1, 0, 0)"
      )
      await backend.exec(
        "INSERT INTO price_list_items (id, price_list_id, item_id, min_qty, price) VALUES ('pli-1', 'pl', ?, '1', '61000.0000'), ('pli-2', 'pl', ?, '3', '59500.5000')",
        [IT_A, IT_A]
      )
      await backend.exec(
        "UPDATE customers SET price_list_id = 'pl', salesperson_id = 'sp' WHERE id = ?",
        [C2]
      )
      await backend.exec(
        "INSERT INTO salespeople (id, name, commission_rate, created_at, updated_at) VALUES ('sp', 'Rina', '2', 0, 0)"
      )
      const id = await createShipped(
        freePayload([
          { itemId: IT_A, qty: '3' },
          { itemId: IT_B, qty: '1' },
        ])
      )
      const res = await call('delivery:invoice', { id, issuedAtUtc: D })
      expect(res.ok).toBe(true)
      expect(
        await backend.sql(
          'SELECT customer_id, subtotal, tax_amount, total, issued_at_utc, due_at_utc, salesperson_id FROM sales_invoices'
        )
      ).toEqual([
        {
          customer_id: C2,
          subtotal: '298501.5000',
          tax_amount: '0.0000',
          total: '298501.5000',
          issued_at_utc: D,
          due_at_utc: D + 30 * DAY,
          salesperson_id: 'sp',
        },
      ])
      expect(
        await backend.sql(
          'SELECT item_id, qty, unit_price, tax_rate FROM sales_invoice_lines ORDER BY rowid'
        )
      ).toEqual([
        { item_id: IT_A, qty: '3.0000', unit_price: '59500.5000', tax_rate: '0' },
        { item_id: IT_B, qty: '1.0000', unit_price: '120000.0000', tax_rate: '0' },
      ])
    })

    it('refuses anything but shipped and rolls back when the invoice cannot be made', async () => {
      const draft = await create(freePayload())
      const invoiced = await createShipped(freePayload([{ itemId: IT_B, qty: '1' }]))
      await call('delivery:invoice', { id: invoiced })
      const voided = await createShipped(freePayload([{ itemId: IT_B, qty: '1' }]))
      await call('delivery:void', { id: voided })
      const inactive = await createShipped(freePayload([{ itemId: IT_B, qty: '1' }]))
      const lost = await createShipped(orderPayload([{ itemId: IT_A, qty: '1', orderLineId: L1 }]))
      await backend.exec('UPDATE items SET is_active = 0 WHERE id = ?', [IT_B])
      await backend.exec('UPDATE customers SET deleted_at = ? WHERE id = ?', [T0, C1])
      const before = await snapshot()
      const cases: Array<[unknown, string]> = [
        [draft.id, 'not_shipped: surat jalan is draft'],
        [invoiced, 'not_shipped: surat jalan is invoiced'],
        [voided, 'not_shipped: surat jalan is void'],
        ['nope', 'delivery_order_not_found: nope'],
        [inactive, `item_inactive: ${IT_B}`],
        [lost, `customer_not_found: ${C1}`],
      ]
      for (const [id, message] of cases) {
        expect(await outcome('delivery:invoice', { id }), message).toEqual({
          kind: 'failure',
          message,
        })
      }
      expect(await snapshot()).toEqual(before)
      expect(await sequenceSetting('sales_invoice')).toMatchObject({ nextNumber: 2 })
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid('delivery:invoice', [
        null,
        {},
        { id: '' },
        { id: 5 },
        { id: 'x', issuedAtUtc: -1 },
        { id: 'x', issuedAtUtc: 1.5 },
        { id: 'x', issuedAtUtc: '1' },
      ])
    })
  })

  // ── the invoice of a surat jalan (sales:*) ───────────────────────────────

  describe('the invoice of a surat jalan', () => {
    /** Debit minus credit of one account over every live entry. */
    async function balance(code: string): Promise<string> {
      const rows = await backend.sql<{ b: number | null }>(
        `SELECT SUM(CAST(l.debit AS REAL) - CAST(l.credit AS REAL)) AS b
         FROM journal_entry_lines l
         JOIN journal_entries e ON e.id = l.journal_entry_id
         JOIN chart_of_accounts a ON a.id = l.account_id
         WHERE a.code = ? AND e.deleted_at IS NULL`,
        [code]
      )
      return (rows[0]?.b ?? 0).toFixed(4)
    }

    async function invoiced(payload?: unknown): Promise<{ id: string; invoiceId: string }> {
      const id = await createShipped(payload)
      const res = await call('delivery:invoice', { id })
      if (res.ok !== true) throw new Error(`invoice failed: ${JSON.stringify(res)}`)
      return { id, invoiceId: res.invoiceId as string }
    }

    async function must(channel: string, payload: unknown): Promise<Envelope> {
      const res = await call(channel, payload)
      if (res.ok !== true) throw new Error(`${channel} failed: ${JSON.stringify(res)}`)
      return res
    }

    async function deliveryLink(id: string) {
      return backend.sql('SELECT status, invoice_id FROM delivery_orders WHERE id = ?', [id])
    }

    async function lines(refId: string) {
      return (await ledger(refId)).map((l) => [l.ref_type, l.code, l.debit, l.credit])
    }

    it('posting moves the cost from 1310 to 5100 and no stock; voiding puts it back', async () => {
      const { id, invoiceId } = await invoiced()
      expect([await balance('1310'), await balance('5100')]).toEqual(['9938.2716', '0.0000'])
      const stockBefore = await levels()
      const movesBefore = await movements()
      expect(movesBefore).toHaveLength(2)
      // The average moves after shipping: the invoice still books the shipped cost.
      await backend.exec(
        "UPDATE stock_levels SET avg_cost = '9999.0000' WHERE item_id = ? AND warehouse_id = ?",
        [IT_A, WH2]
      )
      const stockAfterEdit = await levels()
      expect(stockAfterEdit).not.toEqual(stockBefore)

      await must('sales:postInvoice', { invoiceId })
      expect(await movements()).toEqual(movesBefore)
      expect(await levels()).toEqual(stockAfterEdit)
      const posted = await lines(invoiceId)
      expect([...posted].sort()).toEqual(
        [
          ['sales_invoice', '1200', '277548.9600', '0.0000'],
          ['sales_invoice', '4100', '0.0000', '254999.9600'],
          ['sales_invoice', '2200', '0.0000', '22549.0000'],
          ['sales_invoice', '5100', '9938.2716', '0.0000'],
          ['sales_invoice', '1310', '0.0000', '9938.2716'],
        ].sort()
      )
      expect([
        await balance('1310'),
        await balance('5100'),
        await balance('1300'),
        await balance('1200'),
      ]).toEqual(['0.0000', '9938.2716', '-9938.2716', '277548.9600'])
      expect(await deliveryLink(id)).toEqual([{ status: 'invoiced', invoice_id: invoiceId }])
      // The surat jalan stays closed while its invoice is posted.
      expect(await outcome('delivery:void', { id })).toEqual({
        kind: 'failure',
        message: 'delivery_invoiced: void or delete its invoice first',
      })

      await must('sales:voidInvoice', { invoiceId })
      expect(await movements()).toEqual(movesBefore)
      expect(await levels()).toEqual(stockAfterEdit)
      // The reversal keeps the line order and swaps the sides.
      expect((await lines(invoiceId)).slice(posted.length)).toEqual(
        posted.map(([, code, debit, credit]) => ['sales_invoice_void', code, credit, debit])
      )
      expect([
        await balance('1310'),
        await balance('5100'),
        await balance('1300'),
        await balance('1200'),
        await balance('4100'),
        await balance('2200'),
      ]).toEqual(['9938.2716', '0.0000', '-9938.2716', '0.0000', '0.0000', '0.0000'])
      expect(await deliveryLink(id)).toEqual([{ status: 'shipped', invoice_id: null }])

      // It can be invoiced again, or cancelled: the goods come back once.
      const again = (await must('delivery:invoice', { id })).invoiceId as string
      expect(again).not.toBe(invoiceId)
      await must('sales:deleteInvoice', { invoiceId: again })
      expect(await deliveryLink(id)).toEqual([{ status: 'shipped', invoice_id: null }])
      await must('delivery:void', { id })
      expect([await balance('1310'), await balance('1300')]).toEqual(['0.0000', '0.0000'])
      expect(await movements()).toHaveLength(4)
      const open = (await call('delivery:openLines', { salesOrderId: SO1 })).lines as Envelope[]
      expect(open.map((l) => l.remaining)).toEqual(['10.0000', '5.0000'])
    })

    it('an order with a shipped surat jalan cannot be invoiced directly', async () => {
      const payload = {
        customerId: C1,
        currencyCode: 'IDR',
        salesOrderId: SO1,
        lines: [{ itemId: IT_A, qty: '1', unitPrice: '1' }],
      }
      const refusal = {
        ok: false,
        code: 'SALES_INVALID_INPUT',
        message: 'sales_order_has_deliveries: invoice the order through its surat jalan',
      }
      const id = await createShipped()
      let before = await snapshot()
      expect(await call('sales:createInvoice', payload)).toEqual(refusal)
      expect(await snapshot()).toEqual(before)
      // Still refused once the surat jalan is invoiced.
      const { invoiceId } = await must('delivery:invoice', { id })
      before = await snapshot()
      expect(await call('sales:createInvoice', payload)).toEqual(refusal)
      expect(await snapshot()).toEqual(before)
      // A void surat jalan no longer holds the order.
      await must('sales:deleteInvoice', { invoiceId })
      await must('delivery:void', { id })
      expect((await call('sales:createInvoice', payload)).ok).toBe(true)
    })

    it('a draft surat jalan does not hold the order', async () => {
      await create(orderPayload())
      const res = await call('sales:createInvoice', {
        customerId: C1,
        currencyCode: 'IDR',
        salesOrderId: SO1,
        lines: [{ itemId: IT_A, qty: '1', unitPrice: '1' }],
      })
      expect(res.ok).toBe(true)
    })

    it('posting refuses items or quantities that differ from what was shipped', async () => {
      const { id, invoiceId } = await invoiced()
      const a = (qty: string) => ({ itemId: IT_A, qty, unitPrice: '20000', taxRate: '0' })
      const b = (qty: string) => ({ itemId: IT_B, qty, unitPrice: '50000', taxRate: '0' })
      const wrong: Array<[string, unknown[]]> = [
        ['more', [a('5'), b('2.5')]],
        ['less', [a('4'), b('2.4999')]],
        ['a missing item', [a('4')]],
        ['an extra item', [a('4'), b('2.5'), { itemId: FREE, qty: '1', unitPrice: '1' }]],
        ['another item', [a('4'), { itemId: FREE, qty: '2.5', unitPrice: '1' }]],
      ]
      for (const [name, changed] of wrong) {
        await must('sales:updateInvoice', { invoiceId, lines: changed })
        const before = await snapshot()
        expect(await call('sales:postInvoice', { invoiceId }), name).toEqual({
          ok: false,
          code: 'SALES_INVALID_INPUT',
          message:
            'invoice_lines_differ_from_delivery: items and quantities must match the surat jalan',
        })
        expect(await snapshot(), name).toEqual(before)
        expect(await backend.sql('SELECT status, posted_at_utc FROM sales_invoices')).toEqual([
          { status: 'draft', posted_at_utc: null },
        ])
      }
      // Prices, split lines and added services may differ.
      await must('sales:updateInvoice', {
        invoiceId,
        lines: [a('1.5'), b('2.5'), a('2.5'), { itemId: SVC, qty: '1', unitPrice: '50000' }],
      })
      await must('sales:postInvoice', { invoiceId })
      expect([await balance('1310'), await balance('5100'), await balance('1200')]).toEqual([
        '0.0000',
        '9938.2716',
        '255000.0000',
      ])
      expect(await count('stock_movements')).toBe(2)
      expect(await deliveryLink(id)).toEqual([{ status: 'invoiced', invoice_id: invoiceId }])
    })
  })

  // ── access ───────────────────────────────────────────────────────────────

  describe('access', () => {
    const payloads: Record<string, unknown> = {
      'delivery:list': {},
      'delivery:get': { id: 'x' },
      'delivery:openLines': { salesOrderId: SO1 },
      'delivery:create': { customerId: C1, issuedAtUtc: D, lines: [{ itemId: IT_A, qty: '1' }] },
      'delivery:delete': { id: 'x' },
      'delivery:ship': { id: 'x' },
      'delivery:void': { id: 'x' },
      'delivery:invoice': { id: 'x' },
    }

    it('every channel needs a signed-in window', async () => {
      const before = await snapshot()
      for (const [channel, payload] of Object.entries(payloads)) {
        expect(guard(await call(channel, payload, GUEST_WINDOW)), channel).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
        })
      }
      expect(await snapshot()).toEqual(before)
    })

    it('works for staff, with no ownership check', async () => {
      const doc = await create(orderPayload())
      // Staff acts on the admin's surat jalan: TypeScript has no owner check.
      expect((await call('delivery:ship', { id: doc.id }, STAFF_WINDOW)).ok).toBe(true)
      expect((await call('delivery:list', {}, STAFF_WINDOW)).ok).toBe(true)
      expect((await call('delivery:openLines', { salesOrderId: SO1 }, STAFF_WINDOW)).ok).toBe(true)
      expect((await call('delivery:invoice', { id: doc.id }, STAFF_WINDOW)).ok).toBe(true)
      const other = await create(freePayload(), STAFF_WINDOW)
      expect(await call('delivery:delete', { id: other.id }, ADMIN_WINDOW)).toEqual({ ok: true })
      const third = await createShipped(freePayload([{ itemId: IT_B, qty: '1' }]))
      expect((await call('delivery:void', { id: third }, STAFF_WINDOW)).ok).toBe(true)
    })
  })
})
