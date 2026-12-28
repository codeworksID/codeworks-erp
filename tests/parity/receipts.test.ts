/**
 * Parity — goods receipts / penerimaan barang (receipts:*).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Source: src/main/fulfilment/service.ts (receipts half), routed by
 * src/main/ipc/commerce-handlers.ts through modules-dispatch `wrap`
 * (an error with an UPPER_CASE `code`, PeriodClosedError and the
 * account errors become envelopes; every other error rejects the IPC
 * call, which the Rust core answers as INTERNAL_ERROR with the same
 * message — see fixtures.ts `invokeOutcome`).
 *
 * Covered:
 *   - openLines: stock lines only, done = every non-void receipt (drafts
 *     included), remaining floored at 0, unknown PO = empty list;
 *   - create: numbering in the local year of the receipt date, default /
 *     explicit / lazily created warehouse, zero lines dropped, 4-dp
 *     half-up quantities, every error in check order, nothing written on
 *     failure, audit;
 *   - get / list: shapes, ordering, filters, soft-deleted rows;
 *   - delete: draft only, soft delete, number stays used;
 *   - receive: stock in at the PO price in rupiah (FX lookup at the
 *     receipt date, half-up), moving average, Dr 1300 / Cr 2150, period
 *     lock, inactive account, over-receipt at receive time, zero value;
 *   - void: stock out at the receipt cost, mirrored entry, every refusal;
 *   - bill: draft vendor bill at the PO prices and tax, receipt billed;
 *   - request validation and the IPC guard.
 *
 * Fixtures for purchasing (POs), items, warehouses and suppliers are
 * inserted with SQL: purchasing is in the same wave as this module.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ADMIN_WINDOW,
  DAY,
  insertItem,
  insertStockLevel,
  insertSupplier,
  insertWarehouse,
  invokeOutcome,
  STAFF_WINDOW,
  signInBoth,
} from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'

vi.mock('electron', async () => {
  const { electronMock } = await import('./electron-mock')
  const { tmpdir: tmp } = await import('node:os')
  const { join: j } = await import('node:path')
  const dir = j(tmp(), 'erp-parity-ts-receipts')
  return { ...electronMock, app: { ...electronMock.app, getPath: () => dir } }
})

const NANOID = /^[A-Za-z0-9_-]{21}$/
const GUEST_WINDOW = 3
/** 2026-12-31T23:30:00Z: 2026 in UTC and west of it, 2027 in UTC+1 and east. */
const NEW_YEAR_EVE = 1_798_759_800

const RECEIPT_KEYS = [
  'id',
  'documentNumber',
  'supplierId',
  'supplierName',
  'purchaseOrderId',
  'purchaseOrderNumber',
  'warehouseId',
  'warehouseName',
  'status',
  'issuedAtUtc',
  'supplierRef',
  'note',
  'billId',
  'billNumber',
  'totalQty',
  'value',
  'lines',
]
const LINE_KEYS = ['id', 'itemId', 'sku', 'name', 'uom', 'qty', 'unitCost', 'orderLineId']
const OPEN_KEYS = ['orderLineId', 'itemId', 'sku', 'name', 'uom', 'ordered', 'done', 'remaining']

type Receipt = {
  id: string
  documentNumber: string | null
  status: string
  lines: Array<{ id: string }>
  [k: string]: unknown
}

interface PoLine {
  id: string
  itemId: string | null
  qty: string
  price: string
  tax?: string
  description?: string
}

function guard(res: Envelope): { ok: unknown; code: unknown } {
  return { ok: res.ok, code: res.code }
}

describe.each(BACKENDS)('receipts ($name backend)', (backend) => {
  let rootId = ''
  let staffId = ''

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    ;({ rootId, staffId } = await signInBoth(backend))
    await insertSupplier(backend, { id: 's1', code: 'SUP-001', name: 'PT Pabrik', at: T0 })
    await insertWarehouse(backend, 'wh1')
    await insertItem(backend, { id: 'i1', sku: 'SKU-A', name: 'Baut', at: T0 })
    await insertItem(backend, { id: 'i2', sku: 'SKU-B', name: 'Mur', at: T0 })
    await insertItem(backend, {
      id: 'svc',
      sku: 'SVC-1',
      name: 'Jasa Pasang',
      itemType: 'service',
      at: T0,
    })
    await insertPo('po1', {
      number: 'PO-001/2027',
      lines: [
        { id: 'pl1', itemId: 'i1', qty: '10.0000', price: '1500.5000', tax: '11' },
        { id: 'pl2', itemId: 'i2', qty: '4.5000', price: '2000.0000', tax: '11' },
        { id: 'pl3', itemId: 'svc', qty: '1.0000', price: '50000.0000' },
        { id: 'pl4', itemId: null, qty: '1.0000', price: '10000.0000', description: 'Ongkir' },
      ],
    })
  })

  afterEach(async () => {
    await backend.stop()
  })

  // ── helpers ──────────────────────────────────────────────────────────────

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  async function insertPo(
    id: string,
    o: {
      lines: PoLine[]
      number?: string | null
      status?: string
      currency?: string
      supplierId?: string
      deletedAt?: number | null
    }
  ): Promise<void> {
    await backend.exec(
      `INSERT INTO purchase_orders (id, supplier_id, currency_code, subtotal, total, status, issued_at_utc,
         created_at, updated_at, document_number, deleted_at)
       VALUES (?, ?, ?, '0', '0', ?, ?, ?, ?, ?, ?)`,
      [
        id,
        o.supplierId ?? 's1',
        o.currency ?? 'IDR',
        o.status ?? 'confirmed',
        T0 - DAY,
        T0 - DAY,
        T0 - DAY,
        o.number ?? null,
        o.deletedAt ?? null,
      ]
    )
    for (const [i, l] of o.lines.entries()) {
      await backend.exec(
        `INSERT INTO purchase_order_lines (id, purchase_order_id, item_id, description, qty, unit_price, tax_rate,
           line_total, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, '0', ?)`,
        [l.id, id, l.itemId, l.description ?? '', l.qty, l.price, l.tax ?? '0', i]
      )
    }
  }

  async function create(payload: Record<string, unknown>, sender = ADMIN_WINDOW) {
    const res = await call(
      'receipts:create',
      { purchaseOrderId: 'po1', issuedAtUtc: T0, ...payload },
      sender
    )
    if (res.ok !== true) throw new Error(`create failed: ${JSON.stringify(res)}`)
    return res.receipt as Receipt
  }

  /** A draft for 4 × pl1 and 2.5 × pl2, then received. */
  async function received(): Promise<Receipt> {
    const doc = await create({
      lines: [
        { orderLineId: 'pl1', qty: '4' },
        { orderLineId: 'pl2', qty: '2.5' },
      ],
    })
    const res = await call('receipts:receive', { id: doc.id })
    if (res.ok !== true) throw new Error(`receive failed: ${JSON.stringify(res)}`)
    return res.receipt as Receipt
  }

  async function lineIds(receiptId: string): Promise<string[]> {
    const rows = await backend.sql<{ id: string }>(
      'SELECT id FROM goods_receipt_lines WHERE goods_receipt_id = ? ORDER BY sort_order',
      [receiptId]
    )
    return rows.map((r) => r.id)
  }

  async function accountId(code: string): Promise<string> {
    const rows = await backend.sql<{ id: string }>(
      'SELECT id FROM chart_of_accounts WHERE code = ?',
      [code]
    )
    const id = rows[0]?.id
    if (!id) throw new Error(`no account ${code}`)
    return id
  }

  async function count(table: string): Promise<number> {
    const rows = await backend.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
    return rows[0]?.n ?? -1
  }

  /** Row counts of every table a receipt channel can write. */
  async function snapshot(): Promise<Record<string, number>> {
    const tables = [
      'goods_receipts',
      'goods_receipt_lines',
      'stock_movements',
      'stock_levels',
      'journal_entries',
      'journal_entry_lines',
      'vendor_bills',
      'vendor_bill_lines',
      'audit_log',
      'settings',
      'warehouses',
      'chart_of_accounts',
    ]
    const out: Record<string, number> = {}
    for (const t of tables) out[t] = await count(t)
    return out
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

  async function expectInvalid(channel: string, payloads: unknown[], sender = ADMIN_WINDOW) {
    for (const p of payloads) {
      const res = await call(channel, p, sender)
      expect(guard(res), JSON.stringify(p).slice(0, 200)).toEqual({
        ok: false,
        code: 'IPC_VALIDATION_FAILED',
      })
    }
  }

  async function failure(channel: string, payload: unknown, sender = ADMIN_WINDOW) {
    return invokeOutcome(backend, channel, payload, sender)
  }

  async function closeThrough(date: string): Promise<void> {
    await backend.exec(
      "INSERT INTO settings (key, value, updated_at) VALUES ('accounting.closed_through_date', ?, ?)",
      [date, T0]
    )
  }

  async function stock(itemId: string) {
    return backend.sql(
      'SELECT warehouse_id, qty, avg_cost FROM stock_levels WHERE item_id = ? ORDER BY warehouse_id',
      [itemId]
    )
  }

  function line(
    id: string,
    itemId: string,
    sku: string,
    name: string,
    qty: string,
    unitCost: string,
    orderLineId: string | null
  ) {
    return { id, itemId, sku, name, uom: 'pcs', qty, unitCost, orderLineId }
  }

  function receipt(
    id: string,
    extra: Partial<{
      documentNumber: string | null
      purchaseOrderId: string
      purchaseOrderNumber: string | null
      warehouseId: string
      warehouseName: string | null
      status: string
      issuedAtUtc: number
      supplierRef: string | null
      note: string | null
      billId: string | null
      billNumber: string | null
      totalQty: string
      value: string
      lines: unknown[]
    }>
  ) {
    return {
      id,
      documentNumber: extra.documentNumber ?? 'PB-001/2027',
      supplierId: 's1',
      supplierName: 'PT Pabrik',
      purchaseOrderId: extra.purchaseOrderId ?? 'po1',
      purchaseOrderNumber:
        extra.purchaseOrderNumber === undefined ? 'PO-001/2027' : extra.purchaseOrderNumber,
      warehouseId: extra.warehouseId ?? 'wh1',
      warehouseName: extra.warehouseName === undefined ? 'Gudang wh1' : extra.warehouseName,
      status: extra.status ?? 'draft',
      issuedAtUtc: extra.issuedAtUtc ?? T0,
      supplierRef: extra.supplierRef ?? null,
      note: extra.note ?? null,
      billId: extra.billId ?? null,
      billNumber: extra.billNumber ?? null,
      totalQty: extra.totalQty ?? '0.0000',
      value: extra.value ?? '0.0000',
      lines: extra.lines ?? [],
    }
  }

  // ── receipts:openLines ───────────────────────────────────────────────────

  describe('receipts:openLines', () => {
    it('lists the stock lines of a PO in order, skipping service and item-less lines', async () => {
      const res = await call('receipts:openLines', { purchaseOrderId: 'po1' }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        lines: [
          {
            orderLineId: 'pl1',
            itemId: 'i1',
            sku: 'SKU-A',
            name: 'Baut',
            uom: 'pcs',
            ordered: '10.0000',
            done: '0.0000',
            remaining: '10.0000',
          },
          {
            orderLineId: 'pl2',
            itemId: 'i2',
            sku: 'SKU-B',
            name: 'Mur',
            uom: 'pcs',
            ordered: '4.5000',
            done: '0.0000',
            remaining: '4.5000',
          },
        ],
      })
      expect(Object.keys(res)).toEqual(['ok', 'lines'])
      expect(Object.keys((res.lines as object[])[0] as object)).toEqual(OPEN_KEYS)
    })

    it('counts drafts and received receipts, not void or deleted ones', async () => {
      const draft = await create({ lines: [{ orderLineId: 'pl1', qty: '1.5' }] })
      const recv = await received()
      const voided = await create({ lines: [{ orderLineId: 'pl1', qty: '1' }] })
      await call('receipts:receive', { id: voided.id })
      await call('receipts:void', { id: voided.id })
      const deleted = await create({ lines: [{ orderLineId: 'pl2', qty: '2' }] })
      await call('receipts:delete', { id: deleted.id })
      expect(draft.status).toBe('draft')
      expect(recv.status).toBe('received')
      const res = await call('receipts:openLines', { purchaseOrderId: 'po1' })
      expect(res.lines).toEqual([
        expect.objectContaining({ orderLineId: 'pl1', done: '5.5000', remaining: '4.5000' }),
        expect.objectContaining({ orderLineId: 'pl2', done: '2.5000', remaining: '2.0000' }),
      ])
    })

    it('sums done as REAL and floors remaining at zero when over-received', async () => {
      await create({
        lines: [
          { orderLineId: 'pl1', qty: '0.1' },
          { orderLineId: 'pl1', qty: '0.2' },
        ],
      })
      await create({ lines: [{ orderLineId: 'pl2', qty: '4.5' }] })
      // The PO line shrinks below what is already received.
      await backend.exec("UPDATE purchase_order_lines SET qty = '3.0000' WHERE id = 'pl2'")
      const res = await call('receipts:openLines', { purchaseOrderId: 'po1' })
      expect(res.lines).toEqual([
        expect.objectContaining({ orderLineId: 'pl1', done: '0.3000', remaining: '9.7000' }),
        expect.objectContaining({ ordered: '3.0000', done: '4.5000', remaining: '0.0000' }),
      ])
    })

    it('answers an empty list for an unknown PO (no existence check)', async () => {
      // TS quirk: no purchase_order_not_found here, unlike receipts:create.
      expect(await call('receipts:openLines', { purchaseOrderId: 'ghost' })).toEqual({
        ok: true,
        lines: [],
      })
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('receipts:openLines', [
        {},
        { purchaseOrderId: '' },
        { purchaseOrderId: 5 },
        { purchaseOrderId: null },
        null,
      ])
    })
  })

  // ── receipts:create ──────────────────────────────────────────────────────

  describe('receipts:create', () => {
    it('creates a numbered draft and audits it', async () => {
      const res = await call(
        'receipts:create',
        {
          purchaseOrderId: 'po1',
          issuedAtUtc: T0,
          supplierRef: 'SJ-77',
          note: 'Pagi',
          lines: [
            { orderLineId: 'pl1', qty: '4' },
            { orderLineId: 'pl2', qty: '2.5' },
          ],
        },
        STAFF_WINDOW
      )
      const id = (res.receipt as Receipt).id
      expect(id).toMatch(NANOID)
      const [l1, l2] = await lineIds(id)
      const expected = receipt(id, {
        supplierRef: 'SJ-77',
        note: 'Pagi',
        totalQty: '6.5000',
        lines: [
          line(l1 as string, 'i1', 'SKU-A', 'Baut', '4.0000', '0', 'pl1'),
          line(l2 as string, 'i2', 'SKU-B', 'Mur', '2.5000', '0', 'pl2'),
        ],
      })
      expect(res).toEqual({ ok: true, receipt: expected })
      expect(Object.keys(res)).toEqual(['ok', 'receipt'])
      expect(Object.keys(res.receipt as object)).toEqual(RECEIPT_KEYS)
      expect(Object.keys((res.receipt as Receipt).lines[0] as object)).toEqual(LINE_KEYS)

      expect(
        await backend.sql(
          `SELECT document_number, supplier_id, purchase_order_id, warehouse_id, status, issued_at_utc, supplier_ref,
             note, bill_id, received_at_utc, voided_at_utc, deleted_at, created_by_user_id, created_at, updated_at
           FROM goods_receipts`
        )
      ).toEqual([
        {
          document_number: 'PB-001/2027',
          supplier_id: 's1',
          purchase_order_id: 'po1',
          warehouse_id: 'wh1',
          status: 'draft',
          issued_at_utc: T0,
          supplier_ref: 'SJ-77',
          note: 'Pagi',
          bill_id: null,
          received_at_utc: null,
          voided_at_utc: null,
          deleted_at: null,
          created_by_user_id: staffId,
          created_at: T0,
          updated_at: T0,
        },
      ])
      expect(
        await backend.sql(
          'SELECT item_id, purchase_order_line_id, qty, unit_cost, sort_order FROM goods_receipt_lines ORDER BY sort_order'
        )
      ).toEqual([
        {
          item_id: 'i1',
          purchase_order_line_id: 'pl1',
          qty: '4.0000',
          unit_cost: '0',
          sort_order: 0,
        },
        {
          item_id: 'i2',
          purchase_order_line_id: 'pl2',
          qty: '2.5000',
          unit_cost: '0',
          sort_order: 1,
        },
      ])
      const seq = await backend.sql<{ value: string }>(
        "SELECT value FROM settings WHERE key = 'sequence.config.goods_receipt'"
      )
      expect(JSON.parse(seq[0]?.value ?? 'null')).toEqual({
        pattern: 'PB-[0-999]/[YYYY]',
        nextNumber: 2,
        resetPolicy: 'yearly',
        lastResetKey: '2027',
      })
      expect(await auditRows('goods_receipt')).toEqual([
        { actor: staffId, entityId: id, action: 'create', before: null, after: expected, ts: T0 },
      ])
      // Nothing moves until the receipt is received.
      expect(await count('stock_movements')).toBe(0)
      expect(await count('journal_entries')).toBe(0)
    })

    it('numbers in the local year of the receipt date and counts on', async () => {
      const year = new Date(NEW_YEAR_EVE * 1000).getFullYear()
      const a = await create({
        issuedAtUtc: NEW_YEAR_EVE,
        lines: [{ orderLineId: 'pl1', qty: '1' }],
      })
      expect(a.documentNumber).toBe(`PB-001/${year}`)
      const b = await create({
        issuedAtUtc: NEW_YEAR_EVE,
        lines: [{ orderLineId: 'pl1', qty: '1' }],
      })
      expect(b.documentNumber).toBe(`PB-002/${year}`)
    })

    it('uses the explicit warehouse, else the default, else creates MAIN', async () => {
      await backend.exec(
        "INSERT INTO warehouses (id, code, name, is_default) VALUES ('wh2', 'WH-2', 'Cabang', 0)"
      )
      const explicit = await create({
        warehouseId: 'wh2',
        lines: [{ orderLineId: 'pl1', qty: '1' }],
      })
      expect(explicit).toMatchObject({ warehouseId: 'wh2', warehouseName: 'Cabang' })
      const nulled = await create({ warehouseId: null, lines: [{ orderLineId: 'pl1', qty: '1' }] })
      expect(nulled).toMatchObject({ warehouseId: 'wh1', warehouseName: 'Gudang wh1' })
      const empty = await create({ warehouseId: '', lines: [{ orderLineId: 'pl1', qty: '1' }] })
      expect(empty).toMatchObject({ warehouseId: 'wh1' })

      await backend.exec('UPDATE warehouses SET is_default = 0')
      const main = await create({ lines: [{ orderLineId: 'pl1', qty: '1' }] })
      const rows = await backend.sql<{ id: string }>(
        "SELECT id, code, name, is_default FROM warehouses WHERE code = 'MAIN'"
      )
      expect(rows).toEqual([
        { id: expect.stringMatching(NANOID), code: 'MAIN', name: 'Main Warehouse', is_default: 1 },
      ])
      expect(main).toMatchObject({ warehouseId: rows[0]?.id, warehouseName: 'Main Warehouse' })
    })

    it('drops zero lines, rounds quantities half-up to 4 dp and keeps repeated lines', async () => {
      const doc = await create({
        lines: [
          { orderLineId: 'pl1', qty: '0' },
          { orderLineId: 'pl1', qty: '1.00005' },
          { orderLineId: 'pl2', qty: '0.0000' },
          { orderLineId: 'pl1', qty: '2.00004' },
          { orderLineId: 'pl2', qty: '0.00004' },
        ],
      })
      const ids = await lineIds(doc.id)
      expect(doc.lines).toEqual([
        line(ids[0] as string, 'i1', 'SKU-A', 'Baut', '1.0001', '0', 'pl1'),
        line(ids[1] as string, 'i1', 'SKU-A', 'Baut', '2.0000', '0', 'pl1'),
        // TS quirk: a quantity above zero that rounds to 0.0000 is kept.
        line(ids[2] as string, 'i2', 'SKU-B', 'Mur', '0.0000', '0', 'pl2'),
      ])
      expect(doc.totalQty).toBe('3.0001')
      expect(
        await backend.sql('SELECT sort_order FROM goods_receipt_lines ORDER BY sort_order')
      ).toEqual([{ sort_order: 0 }, { sort_order: 1 }, { sort_order: 2 }])
    })

    it('takes a quantity up to exactly what is left', async () => {
      const doc = await create({
        lines: [
          { orderLineId: 'pl1', qty: '6' },
          { orderLineId: 'pl1', qty: '4' },
          { orderLineId: 'pl2', qty: '4.5' },
        ],
      })
      expect(doc.totalQty).toBe('14.5000')
      const open = await call('receipts:openLines', { purchaseOrderId: 'po1' })
      expect((open.lines as Array<{ remaining: string }>).map((l) => l.remaining)).toEqual([
        '0.0000',
        '0.0000',
      ])
    })

    it('accepts a PO that is sent and a large quantity', async () => {
      await insertPo('po2', {
        status: 'sent',
        number: null,
        lines: [{ id: 'q1', itemId: 'i1', qty: '123456789012.3456', price: '1' }],
      })
      const doc = await create({
        purchaseOrderId: 'po2',
        lines: [{ orderLineId: 'q1', qty: '123456789012.3456' }],
      })
      expect(doc).toMatchObject({
        purchaseOrderId: 'po2',
        purchaseOrderNumber: null,
        totalQty: '123456789012.3456',
      })
    })

    it('refuses every bad request in check order and writes nothing', async () => {
      await insertPo('po-draft', {
        status: 'draft',
        lines: [{ id: 'd1', itemId: 'i1', qty: '1', price: '1' }],
      })
      await insertPo('po-billed', { status: 'billed', lines: [] })
      await insertPo('po-cancelled', { status: 'cancelled', lines: [] })
      await insertPo('po-deleted', { deletedAt: T0, lines: [] })
      await insertSupplier(backend, { id: 's-gone', code: 'SUP-009', name: 'Tutup', at: T0 })
      await backend.exec('UPDATE suppliers SET deleted_at = ? WHERE id = ?', [T0, 's-gone'])
      await insertPo('po-gone', {
        supplierId: 's-gone',
        lines: [{ id: 'g1', itemId: 'i1', qty: '1', price: '1' }],
      })
      await insertPo('po-other', { lines: [{ id: 'o1', itemId: 'i1', qty: '5', price: '1' }] })
      const before = await snapshot()

      const cases: Array<[Record<string, unknown>, string]> = [
        [{ lines: [{ orderLineId: 'pl1', qty: '0' }] }, 'receipt_has_no_lines'],
        // The empty-lines check runs before the PO lookup.
        [
          { purchaseOrderId: 'ghost', lines: [{ orderLineId: 'x', qty: '0.0' }] },
          'receipt_has_no_lines',
        ],
        [
          { purchaseOrderId: 'ghost', lines: [{ orderLineId: 'pl1', qty: '1' }] },
          'purchase_order_not_found: ghost',
        ],
        [
          { purchaseOrderId: 'po-deleted', lines: [{ orderLineId: 'pl1', qty: '1' }] },
          'purchase_order_not_found: po-deleted',
        ],
        [
          { purchaseOrderId: 'po-draft', lines: [{ orderLineId: 'd1', qty: '1' }] },
          'purchase_order_not_open: draft',
        ],
        [
          { purchaseOrderId: 'po-billed', lines: [{ orderLineId: 'x', qty: '1' }] },
          'purchase_order_not_open: billed',
        ],
        [
          { purchaseOrderId: 'po-cancelled', lines: [{ orderLineId: 'x', qty: '1' }] },
          'purchase_order_not_open: cancelled',
        ],
        [
          { purchaseOrderId: 'po-gone', lines: [{ orderLineId: 'g1', qty: '1' }] },
          'supplier_not_found: s-gone',
        ],
        [
          { warehouseId: 'wh-x', lines: [{ orderLineId: 'pl1', qty: '1' }] },
          'warehouse_not_found: wh-x',
        ],
        [{ lines: [{ orderLineId: 'o1', qty: '1' }] }, 'order_line_not_found: o1'],
        [{ lines: [{ orderLineId: 'pl3', qty: '1' }] }, 'order_line_not_found: pl3'],
        [{ lines: [{ orderLineId: 'pl4', qty: '1' }] }, 'order_line_not_found: pl4'],
        [
          { lines: [{ orderLineId: 'pl1', qty: '10.00005' }] },
          'qty_exceeds_order: SKU-A 10.0001 > 10.0000',
        ],
        [
          {
            lines: [
              { orderLineId: 'pl2', qty: '4' },
              { orderLineId: 'pl1', qty: '6' },
              { orderLineId: 'pl2', qty: '0.5001' },
            ],
          },
          'qty_exceeds_order: SKU-B 4.5001 > 4.5000',
        ],
      ]
      for (const [payload, message] of cases) {
        expect(
          await failure('receipts:create', { purchaseOrderId: 'po1', issuedAtUtc: T0, ...payload }),
          message
        ).toEqual({ kind: 'failure', message })
      }
      expect(await snapshot()).toEqual(before)
    })

    it('refuses more than is left once other receipts exist', async () => {
      await create({ lines: [{ orderLineId: 'pl1', qty: '7' }] })
      const before = await snapshot()
      expect(
        await failure('receipts:create', {
          purchaseOrderId: 'po1',
          issuedAtUtc: T0,
          lines: [{ orderLineId: 'pl1', qty: '3.0001' }],
        })
      ).toEqual({ kind: 'failure', message: 'qty_exceeds_order: SKU-A 3.0001 > 3.0000' })
      expect(await snapshot()).toEqual(before)
    })

    it('rejects malformed requests', async () => {
      const ok = {
        purchaseOrderId: 'po1',
        issuedAtUtc: T0,
        lines: [{ orderLineId: 'pl1', qty: '1' }],
      }
      const many = Array.from({ length: 501 }, () => ({ orderLineId: 'pl1', qty: '0' }))
      await expectInvalid('receipts:create', [
        {},
        { ...ok, purchaseOrderId: '' },
        { ...ok, purchaseOrderId: 7 },
        { issuedAtUtc: T0, lines: ok.lines },
        { ...ok, issuedAtUtc: undefined },
        { ...ok, issuedAtUtc: -1 },
        { ...ok, issuedAtUtc: 1.5 },
        { ...ok, issuedAtUtc: String(T0) },
        { ...ok, warehouseId: 5 },
        { ...ok, supplierRef: 'r'.repeat(81) },
        { ...ok, supplierRef: 5 },
        { ...ok, note: 'n'.repeat(501) },
        { ...ok, note: false },
        { ...ok, lines: [] },
        { ...ok, lines: many },
        { ...ok, lines: 'x' },
        { ...ok, lines: [{ orderLineId: '', qty: '1' }] },
        { ...ok, lines: [{ qty: '1' }] },
        { ...ok, lines: [{ orderLineId: 'pl1' }] },
        { ...ok, lines: [{ orderLineId: 'pl1', qty: 1 }] },
        { ...ok, lines: [{ orderLineId: 'pl1', qty: '-1' }] },
        { ...ok, lines: [{ orderLineId: 'pl1', qty: '1.' }] },
        { ...ok, lines: [{ orderLineId: 'pl1', qty: '.5' }] },
        { ...ok, lines: [{ orderLineId: 'pl1', qty: '1e3' }] },
        { ...ok, lines: [{ orderLineId: 'pl1', qty: ' 1' }] },
      ])
      expect(await count('goods_receipts')).toBe(0)
    })

    it('accepts the longest texts', async () => {
      const doc = await create({
        supplierRef: 'r'.repeat(80),
        note: 'n'.repeat(500),
        lines: [{ orderLineId: 'pl1', qty: '1' }],
      })
      expect(doc).toMatchObject({ supplierRef: 'r'.repeat(80), note: 'n'.repeat(500) })
    })
  })

  // ── receipts:get / receipts:list ─────────────────────────────────────────

  describe('receipts:get', () => {
    it('returns one receipt with its lines', async () => {
      const doc = await create({ lines: [{ orderLineId: 'pl2', qty: '1.25' }] })
      const res = await call('receipts:get', { id: doc.id }, STAFF_WINDOW)
      const [l1] = await lineIds(doc.id)
      expect(res).toEqual({
        ok: true,
        receipt: receipt(doc.id, {
          totalQty: '1.2500',
          lines: [line(l1 as string, 'i2', 'SKU-B', 'Mur', '1.2500', '0', 'pl2')],
        }),
      })
      expect(Object.keys(res)).toEqual(['ok', 'receipt'])
    })

    it('fails for an unknown or deleted receipt and validates', async () => {
      const doc = await create({ lines: [{ orderLineId: 'pl1', qty: '1' }] })
      await call('receipts:delete', { id: doc.id })
      expect(await failure('receipts:get', { id: 'ghost' })).toEqual({
        kind: 'failure',
        message: 'goods_receipt_not_found: ghost',
      })
      expect(await failure('receipts:get', { id: doc.id })).toEqual({
        kind: 'failure',
        message: `goods_receipt_not_found: ${doc.id}`,
      })
      await expectInvalid('receipts:get', [{}, { id: '' }, { id: 1 }, { id: null }])
    })

    it('shows a null PO number and warehouse name when they are gone', async () => {
      const doc = await create({ lines: [{ orderLineId: 'pl1', qty: '1' }] })
      await backend.exec(
        "UPDATE goods_receipts SET warehouse_id = 'wh-gone', purchase_order_id = 'po-gone' WHERE id = ?",
        [doc.id]
      )
      const res = await call('receipts:get', { id: doc.id })
      expect(res.receipt).toMatchObject({
        purchaseOrderId: 'po-gone',
        purchaseOrderNumber: null,
        warehouseId: 'wh-gone',
        warehouseName: null,
      })
    })
  })

  describe('receipts:list', () => {
    it('is empty without receipts', async () => {
      expect(await call('receipts:list', {}, STAFF_WINDOW)).toEqual({ ok: true, receipts: [] })
    })

    it('orders by receipt date, then creation time, newest first, and filters', async () => {
      await insertPo('po2', { lines: [{ id: 'q1', itemId: 'i2', qty: '9', price: '100' }] })
      await backend.setNow(T0 + 10)
      const a = await create({
        issuedAtUtc: T0 - 2 * DAY,
        lines: [{ orderLineId: 'pl1', qty: '1' }],
      })
      await backend.setNow(T0 + 20)
      const b = await create({ issuedAtUtc: T0 - DAY, lines: [{ orderLineId: 'pl1', qty: '1' }] })
      await backend.setNow(T0 + 30)
      const c = await create({
        issuedAtUtc: T0 - 2 * DAY,
        lines: [{ orderLineId: 'pl1', qty: '1' }],
      })
      await backend.setNow(T0 + 40)
      const d = await create({
        purchaseOrderId: 'po2',
        issuedAtUtc: T0 - 3 * DAY,
        lines: [{ orderLineId: 'q1', qty: '2' }],
      })
      await call('receipts:receive', { id: b.id })
      await call('receipts:receive', { id: d.id })
      await backend.setNow(T0 + 50)
      const gone = await create({ lines: [{ orderLineId: 'pl2', qty: '1' }] })
      await call('receipts:delete', { id: gone.id })

      const ids = async (payload: unknown) => {
        const res = await call('receipts:list', payload)
        expect(res.ok).toBe(true)
        return (res.receipts as Receipt[]).map((r) => r.id)
      }
      expect(await ids({})).toEqual([b.id, c.id, a.id, d.id])
      expect(await ids({ status: 'draft' })).toEqual([c.id, a.id])
      expect(await ids({ status: 'received' })).toEqual([b.id, d.id])
      expect(await ids({ status: 'void' })).toEqual([])
      expect(await ids({ purchaseOrderId: 'po2' })).toEqual([d.id])
      expect(await ids({ purchaseOrderId: 'po1', status: 'received' })).toEqual([b.id])
      expect(await ids({ purchaseOrderId: 'ghost' })).toEqual([])
      // An empty purchaseOrderId is no filter.
      expect(await ids({ purchaseOrderId: '' })).toEqual([b.id, c.id, a.id, d.id])

      const full = await call('receipts:list', { purchaseOrderId: 'po2' })
      const [dl] = await lineIds(d.id)
      expect(full).toEqual({
        ok: true,
        receipts: [
          receipt(d.id, {
            documentNumber: 'PB-004/2027',
            purchaseOrderId: 'po2',
            purchaseOrderNumber: null,
            status: 'received',
            issuedAtUtc: T0 - 3 * DAY,
            totalQty: '2.0000',
            value: '200.0000',
            lines: [line(dl as string, 'i2', 'SKU-B', 'Mur', '2.0000', '100.0000', 'q1')],
          }),
        ],
      })
      expect(Object.keys(full)).toEqual(['ok', 'receipts'])
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('receipts:list', [
        { status: 'billed ' },
        { status: 'posted' },
        { status: 1 },
        { purchaseOrderId: 5 },
        { purchaseOrderId: null },
        null,
      ])
    })
  })

  // ── receipts:delete ──────────────────────────────────────────────────────

  describe('receipts:delete', () => {
    it('soft-deletes a draft, audits it, and never reuses its number', async () => {
      const doc = await create({ lines: [{ orderLineId: 'pl1', qty: '3' }] })
      await backend.setNow(T0 + 60)
      const res = await call('receipts:delete', { id: doc.id }, STAFF_WINDOW)
      expect(res).toEqual({ ok: true })
      expect(Object.keys(res)).toEqual(['ok'])
      expect(
        await backend.sql(
          'SELECT status, deleted_at, updated_at FROM goods_receipts WHERE id = ?',
          [doc.id]
        )
      ).toEqual([{ status: 'draft', deleted_at: T0 + 60, updated_at: T0 + 60 }])
      expect(await count('goods_receipt_lines')).toBe(1)
      const audit = await auditRows('goods_receipt')
      expect(audit[1]).toEqual({
        actor: staffId,
        entityId: doc.id,
        action: 'delete',
        before: doc,
        after: null,
        ts: T0 + 60,
      })
      expect(await call('receipts:list', {})).toEqual({ ok: true, receipts: [] })
      const next = await create({ lines: [{ orderLineId: 'pl1', qty: '10' }] })
      expect(next.documentNumber).toBe('PB-002/2027')
    })

    it('refuses a receipt that is not a draft or not there', async () => {
      const recv = await received()
      const voided = await create({ lines: [{ orderLineId: 'pl1', qty: '1' }] })
      await call('receipts:receive', { id: voided.id })
      await call('receipts:void', { id: voided.id })
      const billed = await create({ lines: [{ orderLineId: 'pl1', qty: '1' }] })
      await call('receipts:receive', { id: billed.id })
      await call('receipts:bill', { id: billed.id })
      const before = await snapshot()
      for (const [id, status] of [
        [recv.id, 'received'],
        [voided.id, 'void'],
        [billed.id, 'billed'],
      ]) {
        expect(await failure('receipts:delete', { id })).toEqual({
          kind: 'failure',
          message: `not_draft: receipt is ${status}`,
        })
      }
      expect(await failure('receipts:delete', { id: 'ghost' })).toEqual({
        kind: 'failure',
        message: 'goods_receipt_not_found: ghost',
      })
      expect(await snapshot()).toEqual(before)
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('receipts:delete', [{}, { id: '' }, { id: 3 }])
    })
  })

  // ── receipts:receive ─────────────────────────────────────────────────────

  describe('receipts:receive', () => {
    it('puts the goods in stock at the PO price and posts Dr 1300 / Cr 2150', async () => {
      const doc = await create({
        supplierRef: 'SJ-1',
        lines: [
          { orderLineId: 'pl1', qty: '4' },
          { orderLineId: 'pl2', qty: '2.5' },
        ],
      })
      await backend.setNow(T0 + 300)
      const res = await call('receipts:receive', { id: doc.id }, STAFF_WINDOW)
      const [l1, l2] = await lineIds(doc.id)
      const after = receipt(doc.id, {
        status: 'received',
        supplierRef: 'SJ-1',
        totalQty: '6.5000',
        value: '11002.0000',
        lines: [
          line(l1 as string, 'i1', 'SKU-A', 'Baut', '4.0000', '1500.5000', 'pl1'),
          line(l2 as string, 'i2', 'SKU-B', 'Mur', '2.5000', '2000.0000', 'pl2'),
        ],
      })
      expect(res).toEqual({ ok: true, receipt: after })
      expect(Object.keys(res.receipt as object)).toEqual(RECEIPT_KEYS)

      expect(
        await backend.sql(
          'SELECT status, received_at_utc, updated_at, voided_at_utc FROM goods_receipts WHERE id = ?',
          [doc.id]
        )
      ).toEqual([
        {
          status: 'received',
          received_at_utc: T0 + 300,
          updated_at: T0 + 300,
          voided_at_utc: null,
        },
      ])
      expect(await stock('i1')).toEqual([
        { warehouse_id: 'wh1', qty: '4.0000', avg_cost: '1500.5000' },
      ])
      expect(await stock('i2')).toEqual([
        { warehouse_id: 'wh1', qty: '2.5000', avg_cost: '2000.0000' },
      ])
      expect(
        await backend.sql(
          `SELECT ts_utc, item_id, warehouse_id, qty_in, qty_out, unit_cost, ref_type, ref_id, created_by_user_id
           FROM stock_movements ORDER BY rowid`
        )
      ).toEqual([
        {
          ts_utc: T0,
          item_id: 'i1',
          warehouse_id: 'wh1',
          qty_in: '4.0000',
          qty_out: '0.0000',
          unit_cost: '1500.5000',
          ref_type: 'goods_receipt',
          ref_id: doc.id,
          created_by_user_id: staffId,
        },
        {
          ts_utc: T0,
          item_id: 'i2',
          warehouse_id: 'wh1',
          qty_in: '2.5000',
          qty_out: '0.0000',
          unit_cost: '2000.0000',
          ref_type: 'goods_receipt',
          ref_id: doc.id,
          created_by_user_id: staffId,
        },
      ])

      const inv = await accountId('1300')
      const grni = await accountId('2150')
      expect(
        await backend.sql('SELECT code, name, type, is_active FROM chart_of_accounts ORDER BY code')
      ).toEqual([
        { code: '1300', name: 'Persediaan', type: 'asset', is_active: 1 },
        { code: '2150', name: 'Barang Diterima Belum Ditagih', type: 'liability', is_active: 1 },
      ])
      expect(
        await backend.sql(
          'SELECT ts_utc, memo, ref_type, ref_id, posted_by_user_id, deleted_at, created_at FROM journal_entries'
        )
      ).toEqual([
        {
          ts_utc: T0,
          memo: 'Penerimaan barang PB-001/2027',
          ref_type: 'goods_receipt',
          ref_id: doc.id,
          posted_by_user_id: staffId,
          deleted_at: null,
          created_at: T0 + 300,
        },
      ])
      expect(
        await backend.sql(
          `SELECT account_id, debit, credit, currency_code, fx_rate_locked, original_currency_code, original_amount
           FROM journal_entry_lines ORDER BY rowid`
        )
      ).toEqual([
        {
          account_id: inv,
          debit: '11002.0000',
          credit: '0.0000',
          currency_code: 'IDR',
          fx_rate_locked: '1',
          original_currency_code: null,
          original_amount: null,
        },
        {
          account_id: grni,
          debit: '0.0000',
          credit: '11002.0000',
          currency_code: 'IDR',
          fx_rate_locked: '1',
          original_currency_code: null,
          original_amount: null,
        },
      ])

      const audit = await auditRows('goods_receipt')
      expect(audit).toHaveLength(2)
      // TS quirk: `before` re-reads the lines after the transaction, so it
      // shows the draft status with the new costs and value.
      expect(audit[1]).toEqual({
        actor: staffId,
        entityId: doc.id,
        action: 'update',
        before: { ...after, status: 'draft' },
        after,
        ts: T0 + 300,
      })
      const moves = await auditRows('stock_movement')
      expect(moves.map((m) => [m.action, m.actor, m.after.qtyIn, m.after.unitCost])).toEqual([
        ['create', staffId, '4.0000', '1500.5000'],
        ['create', staffId, '2.5000', '2000.0000'],
      ])
      const journal = await auditRows('journal_entry')
      expect(journal.map((j) => [j.action, j.actor, j.after.refType, j.after.refId])).toEqual([
        ['create', staffId, 'goods_receipt', doc.id],
      ])
    })

    it('re-averages existing stock in the receipt warehouse', async () => {
      await insertStockLevel(backend, 'i1', 'wh1', '6') // avg 1000
      const doc = await create({ lines: [{ orderLineId: 'pl1', qty: '3' }] })
      await call('receipts:receive', { id: doc.id })
      // (6 × 1000 + 3 × 1500.5) / 9 = 1166.8333…
      expect(await stock('i1')).toEqual([
        { warehouse_id: 'wh1', qty: '9.0000', avg_cost: '1166.8333' },
      ])
    })

    it('converts a foreign PO at the rate on the receipt date, half-up', async () => {
      await backend.exec(
        "INSERT INTO currencies (code, name, symbol, decimal_places, is_active) SELECT 'USD', 'US Dollar', '$', 2, 1 WHERE NOT EXISTS (SELECT 1 FROM currencies WHERE code = 'USD')"
      )
      await insertPo('po-usd', {
        currency: 'USD',
        lines: [{ id: 'u1', itemId: 'i1', qty: '3', price: '1.2345' }],
      })
      const rate = (id: string, r: string, at: number) =>
        backend.exec(
          "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES (?, 'USD', 'IDR', ?, ?, 'manual')",
          [id, r, at]
        )
      await rate('fx-old', '14000', T0 - 10 * DAY)
      await rate('fx-on', '15000.5', T0 - DAY)
      await rate('fx-late', '16000', T0 + DAY)
      const doc = await create({
        purchaseOrderId: 'po-usd',
        lines: [{ orderLineId: 'u1', qty: '3' }],
      })
      const res = await call('receipts:receive', { id: doc.id })
      // 1.2345 × 15000.5 = 18518.11725 → 18518.1173; × 3 = 55554.3519.
      expect(res.receipt).toMatchObject({
        status: 'received',
        value: '55554.3519',
        lines: [expect.objectContaining({ qty: '3.0000', unitCost: '18518.1173' })],
      })
      expect(
        await backend.sql(
          'SELECT debit, credit, currency_code, fx_rate_locked FROM journal_entry_lines ORDER BY rowid'
        )
      ).toEqual([
        { debit: '55554.3519', credit: '0.0000', currency_code: 'IDR', fx_rate_locked: '1' },
        { debit: '0.0000', credit: '55554.3519', currency_code: 'IDR', fx_rate_locked: '1' },
      ])
      expect(await stock('i1')).toEqual([
        { warehouse_id: 'wh1', qty: '3.0000', avg_cost: '18518.1173' },
      ])
    })

    it('fails for a foreign PO without a rate and changes nothing', async () => {
      await backend.exec(
        "INSERT INTO currencies (code, name, symbol, decimal_places, is_active) SELECT 'USD', 'US Dollar', '$', 2, 1 WHERE NOT EXISTS (SELECT 1 FROM currencies WHERE code = 'USD')"
      )
      await insertPo('po-usd', {
        currency: 'USD',
        lines: [{ id: 'u1', itemId: 'i1', qty: '3', price: '2' }],
      })
      // A rate dated after the receipt does not count.
      await backend.exec(
        "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES ('fx', 'USD', 'IDR', '15000', ?, 'manual')",
        [T0 + 1]
      )
      const doc = await create({
        purchaseOrderId: 'po-usd',
        lines: [{ orderLineId: 'u1', qty: '3' }],
      })
      const before = await snapshot()
      expect(await failure('receipts:receive', { id: doc.id })).toEqual({
        kind: 'failure',
        message: 'fx_rate_missing: no USD->IDR rate; pass fxRateLocked',
      })
      expect(await snapshot()).toEqual(before)
    })

    it('posts a large value exactly', async () => {
      await insertPo('po-big', {
        lines: [{ id: 'b1', itemId: 'i2', qty: '1000', price: '99999999999.9999' }],
      })
      const doc = await create({
        purchaseOrderId: 'po-big',
        lines: [{ orderLineId: 'b1', qty: '1000' }],
      })
      const res = await call('receipts:receive', { id: doc.id })
      expect((res.receipt as { value: string }).value).toBe('99999999999999.9000')
      expect(
        await backend.sql('SELECT debit, credit FROM journal_entry_lines ORDER BY rowid')
      ).toEqual([
        { debit: '99999999999999.9000', credit: '0.0000' },
        { debit: '0.0000', credit: '99999999999999.9000' },
      ])
    })

    it('answers PERIOD_CLOSED inside a closed period and rolls back', async () => {
      const doc = await create({ lines: [{ orderLineId: 'pl1', qty: '2' }] })
      await closeThrough('2027-01-20')
      const before = await snapshot()
      const res = await call('receipts:receive', { id: doc.id })
      expect(res).toEqual({
        ok: false,
        code: 'PERIOD_CLOSED',
        message: `period_closed: ${new Date(T0 * 1000).toISOString()} is on/before closed date 2027-01-20`,
      })
      expect(Object.keys(res)).toEqual(['ok', 'code', 'message'])
      expect(await snapshot()).toEqual(before)
      expect(await backend.sql('SELECT status FROM goods_receipts')).toEqual([{ status: 'draft' }])
    })

    it('receives after a close that ends before the receipt date', async () => {
      const doc = await create({ lines: [{ orderLineId: 'pl1', qty: '2' }] })
      await closeThrough('2027-01-10')
      expect((await call('receipts:receive', { id: doc.id })).ok).toBe(true)
    })

    it('answers ACCOUNT_INVALID when 1300 is inactive and rolls back', async () => {
      await backend.exec(
        "INSERT INTO chart_of_accounts (id, code, name, type, is_active, created_at, updated_at) VALUES ('acc-inv', '1300', 'Persediaan', 'asset', 0, 0, 0)"
      )
      const doc = await create({ lines: [{ orderLineId: 'pl1', qty: '2' }] })
      const before = await snapshot()
      expect(await call('receipts:receive', { id: doc.id })).toEqual({
        ok: false,
        code: 'ACCOUNT_INVALID',
        message: 'account_inactive: acc-inv',
      })
      expect(await snapshot()).toEqual(before)
    })

    it('fails when the PO line shrank below the draft (checked again at receive)', async () => {
      const doc = await create({ lines: [{ orderLineId: 'pl1', qty: '10' }] })
      await backend.exec("UPDATE purchase_order_lines SET qty = '5.0000' WHERE id = 'pl1'")
      const before = await snapshot()
      expect(await failure('receipts:receive', { id: doc.id })).toEqual({
        kind: 'failure',
        message: 'qty_exceeds_order: SKU-A 10.0000 > 5.0000',
      })
      expect(await snapshot()).toEqual(before)
      // The temporary 'void' flip is undone.
      expect(await backend.sql('SELECT status FROM goods_receipts')).toEqual([{ status: 'draft' }])
    })

    it('fails on a zero-value receipt (an entry needs two lines)', async () => {
      await insertPo('po-free', { lines: [{ id: 'f1', itemId: 'i1', qty: '5', price: '0' }] })
      const doc = await create({
        purchaseOrderId: 'po-free',
        lines: [{ orderLineId: 'f1', qty: '5' }],
      })
      const before = await snapshot()
      // TS quirk: free goods cannot be received; the empty entry is refused
      // and the stock movement rolls back with it.
      expect(await failure('receipts:receive', { id: doc.id })).toEqual({
        kind: 'failure',
        message: 'line_must_be_single_sided: line 0 has both/neither debit+credit > 0',
      })
      expect(await snapshot()).toEqual(before)
    })

    it('fails when the item was deleted after the draft', async () => {
      const doc = await create({ lines: [{ orderLineId: 'pl1', qty: '1' }] })
      await backend.exec("UPDATE items SET deleted_at = ? WHERE id = 'i1'", [T0])
      const before = await snapshot()
      expect(await failure('receipts:receive', { id: doc.id })).toEqual({
        kind: 'failure',
        message: 'item_not_found: i1',
      })
      expect(await snapshot()).toEqual(before)
    })

    it('refuses a receipt that is not a draft or not there', async () => {
      const recv = await received()
      const before = await snapshot()
      expect(await failure('receipts:receive', { id: recv.id })).toEqual({
        kind: 'failure',
        message: 'not_draft: receipt is received',
      })
      expect(await failure('receipts:receive', { id: 'ghost' })).toEqual({
        kind: 'failure',
        message: 'goods_receipt_not_found: ghost',
      })
      expect(await snapshot()).toEqual(before)
      await expectInvalid('receipts:receive', [{}, { id: '' }, { id: 1 }])
    })
  })

  // ── receipts:void ────────────────────────────────────────────────────────

  describe('receipts:void', () => {
    it('takes the goods out at the receipt cost and reverses the entry', async () => {
      await insertStockLevel(backend, 'i1', 'wh1', '6') // avg 1000
      const recv = await received()
      await backend.setNow(T0 + 900)
      const res = await call('receipts:void', { id: recv.id }, STAFF_WINDOW)
      const after = { ...recv, status: 'void' }
      expect(res).toEqual({ ok: true, receipt: after })
      expect(Object.keys(res)).toEqual(['ok', 'receipt'])
      expect(
        await backend.sql(
          'SELECT status, voided_at_utc, updated_at FROM goods_receipts WHERE id = ?',
          [recv.id]
        )
      ).toEqual([{ status: 'void', voided_at_utc: T0 + 900, updated_at: T0 + 900 }])
      // 10 × 1200.2 − 4 × 1500.5 = 6000 left for 6 units.
      expect(await stock('i1')).toEqual([
        { warehouse_id: 'wh1', qty: '6.0000', avg_cost: '1000.0000' },
      ])
      expect(await stock('i2')).toEqual([
        { warehouse_id: 'wh1', qty: '0.0000', avg_cost: '0.0000' },
      ])
      expect(
        await backend.sql(
          `SELECT ts_utc, item_id, qty_in, qty_out, unit_cost, ref_type, ref_id, created_by_user_id
           FROM stock_movements WHERE ref_type = 'goods_receipt_void' ORDER BY rowid`
        )
      ).toEqual([
        {
          ts_utc: T0,
          item_id: 'i1',
          qty_in: '0.0000',
          qty_out: '4.0000',
          unit_cost: '1500.5000',
          ref_type: 'goods_receipt_void',
          ref_id: recv.id,
          created_by_user_id: staffId,
        },
        {
          ts_utc: T0,
          item_id: 'i2',
          qty_in: '0.0000',
          qty_out: '2.5000',
          unit_cost: '2000.0000',
          ref_type: 'goods_receipt_void',
          ref_id: recv.id,
          created_by_user_id: staffId,
        },
      ])
      const inv = await accountId('1300')
      const grni = await accountId('2150')
      expect(
        await backend.sql(
          `SELECT e.ts_utc, e.memo, e.ref_type, e.ref_id, e.posted_by_user_id, e.created_at, l.account_id, l.debit, l.credit
           FROM journal_entries e JOIN journal_entry_lines l ON l.journal_entry_id = e.id
           WHERE e.ref_type = 'goods_receipt_void' ORDER BY l.rowid`
        )
      ).toEqual([
        {
          ts_utc: T0,
          memo: 'Batal penerimaan barang PB-001/2027',
          ref_type: 'goods_receipt_void',
          ref_id: recv.id,
          posted_by_user_id: staffId,
          created_at: T0 + 900,
          account_id: inv,
          debit: '0.0000',
          credit: '11002.0000',
        },
        {
          ts_utc: T0,
          memo: 'Batal penerimaan barang PB-001/2027',
          ref_type: 'goods_receipt_void',
          ref_id: recv.id,
          posted_by_user_id: staffId,
          created_at: T0 + 900,
          account_id: grni,
          debit: '11002.0000',
          credit: '0.0000',
        },
      ])
      const audit = await auditRows('goods_receipt')
      expect(audit[audit.length - 1]).toEqual({
        actor: staffId,
        entityId: recv.id,
        action: 'update',
        before: recv,
        after,
        ts: T0 + 900,
      })
      expect(
        (await call('receipts:openLines', { purchaseOrderId: 'po1' })).lines as Array<{
          done: string
        }>
      ).toEqual([
        expect.objectContaining({ done: '0.0000', remaining: '10.0000' }),
        expect.objectContaining({ done: '0.0000', remaining: '4.5000' }),
      ])
    })

    it('reverses a receipt whose item was deleted since', async () => {
      const recv = await received()
      await backend.exec("UPDATE items SET deleted_at = ? WHERE id = 'i2'", [T0])
      expect(((await call('receipts:void', { id: recv.id })).receipt as Receipt).status).toBe(
        'void'
      )
      expect(await stock('i2')).toEqual([
        { warehouse_id: 'wh1', qty: '0.0000', avg_cost: '0.0000' },
      ])
    })

    it('refuses a billed, draft, void or unknown receipt', async () => {
      const recv = await received()
      await call('receipts:bill', { id: recv.id })
      const draft = await create({ lines: [{ orderLineId: 'pl1', qty: '1' }] })
      const voided = await create({ lines: [{ orderLineId: 'pl1', qty: '1' }] })
      await call('receipts:receive', { id: voided.id })
      await call('receipts:void', { id: voided.id })
      const before = await snapshot()
      const cases: Array<[string, string]> = [
        [recv.id, 'receipt_billed: void or delete its bill first'],
        [draft.id, 'not_received: receipt is draft'],
        [voided.id, 'not_received: receipt is void'],
        ['ghost', 'goods_receipt_not_found: ghost'],
      ]
      for (const [id, message] of cases) {
        expect(await failure('receipts:void', { id })).toEqual({ kind: 'failure', message })
      }
      expect(await snapshot()).toEqual(before)
    })

    it('answers PERIOD_CLOSED inside a closed period and rolls back', async () => {
      const recv = await received()
      await closeThrough('2027-01-31')
      const before = await snapshot()
      expect(await call('receipts:void', { id: recv.id })).toEqual({
        ok: false,
        code: 'PERIOD_CLOSED',
        message: `period_closed: ${new Date(T0 * 1000).toISOString()} is on/before closed date 2027-01-31`,
      })
      expect(await snapshot()).toEqual(before)
    })

    it('fails when the goods already left stock and rolls back', async () => {
      const recv = await received()
      await backend.exec("UPDATE stock_levels SET qty = '1.0000' WHERE item_id = 'i2'")
      const before = await snapshot()
      expect(await failure('receipts:void', { id: recv.id })).toEqual({
        kind: 'failure',
        message: 'insufficient_stock: item i2 on-hand 1.0000 < requested 2.5000',
      })
      expect(await snapshot()).toEqual(before)
      expect(await stock('i1')).toEqual([
        { warehouse_id: 'wh1', qty: '4.0000', avg_cost: '1500.5000' },
      ])
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('receipts:void', [{}, { id: '' }, { id: false }])
    })
  })

  // ── receipts:bill ────────────────────────────────────────────────────────

  describe('receipts:bill', () => {
    it('makes a draft bill of the received goods at the PO prices and tax', async () => {
      const recv = await received()
      await backend.setNow(T0 + 1200)
      const res = await call('receipts:bill', { id: recv.id }, STAFF_WINDOW)
      const billId = res.billId as string
      expect(billId).toMatch(NANOID)
      expect(res).toEqual({ ok: true, billId })
      expect(Object.keys(res)).toEqual(['ok', 'billId'])
      expect(
        await backend.sql(
          `SELECT document_number, supplier_id, purchase_order_id, goods_receipt_id, currency_code, fx_rate_locked,
             fx_rate_locked_at, subtotal, tax_amount, total, status, issued_at_utc, posted_at_utc, due_at_utc,
             created_by_user_id, created_at
           FROM vendor_bills`
        )
      ).toEqual([
        {
          document_number: 'BILL-001/2027',
          supplier_id: 's1',
          purchase_order_id: null,
          goods_receipt_id: recv.id,
          currency_code: 'IDR',
          fx_rate_locked: '1',
          fx_rate_locked_at: null,
          subtotal: '11002.0000',
          tax_amount: '1210.0000',
          total: '12212.0000',
          status: 'draft',
          issued_at_utc: T0 + 1200,
          posted_at_utc: null,
          due_at_utc: T0 + 1200 + 30 * DAY,
          created_by_user_id: staffId,
          created_at: T0 + 1200,
        },
      ])
      expect(
        await backend.sql(
          'SELECT item_id, qty, unit_cost, line_total, tax_rate, currency_code FROM vendor_bill_lines ORDER BY rowid'
        )
      ).toEqual([
        {
          item_id: 'i1',
          qty: '4.0000',
          unit_cost: '1500.5000',
          line_total: '6662.0000',
          tax_rate: '11',
          currency_code: 'IDR',
        },
        {
          item_id: 'i2',
          qty: '2.5000',
          unit_cost: '2000.0000',
          line_total: '5550.0000',
          tax_rate: '11',
          currency_code: 'IDR',
        },
      ])
      expect(
        await backend.sql('SELECT status, bill_id, updated_at FROM goods_receipts WHERE id = ?', [
          recv.id,
        ])
      ).toEqual([{ status: 'billed', bill_id: billId, updated_at: T0 + 1200 }])
      const got = await call('receipts:get', { id: recv.id })
      expect(got.receipt).toEqual({
        ...recv,
        status: 'billed',
        billId,
        billNumber: 'BILL-001/2027',
      })
      // The bill posts nothing yet; the receipt writes no audit row of its own.
      expect(await count('journal_entries')).toBe(1)
      expect((await auditRows('goods_receipt')).map((a) => a.action)).toEqual(['create', 'update'])
      expect(await auditRows('vendor_bill')).toEqual([
        expect.objectContaining({
          actor: staffId,
          entityId: billId,
          action: 'create',
          before: null,
        }),
      ])
    })

    it('uses the given bill date', async () => {
      const recv = await received()
      const res = await call('receipts:bill', { id: recv.id, issuedAtUtc: T0 + 5 * DAY })
      expect(
        await backend.sql('SELECT issued_at_utc, due_at_utc FROM vendor_bills WHERE id = ?', [
          res.billId,
        ])
      ).toEqual([{ issued_at_utc: T0 + 5 * DAY, due_at_utc: T0 + 35 * DAY }])
    })

    it('refuses a receipt that is not received and rolls back on a bill error', async () => {
      const draft = await create({ lines: [{ orderLineId: 'pl1', qty: '1' }] })
      const recv = await received()
      const billed = await create({ lines: [{ orderLineId: 'pl1', qty: '1' }] })
      await call('receipts:receive', { id: billed.id })
      await call('receipts:bill', { id: billed.id })
      await backend.exec("UPDATE items SET is_active = 0 WHERE id = 'i2'")
      const before = await snapshot()
      const cases: Array<[string, string]> = [
        [draft.id, 'not_received: receipt is draft'],
        [billed.id, 'not_received: receipt is billed'],
        ['ghost', 'goods_receipt_not_found: ghost'],
        [recv.id, 'item_inactive: i2'],
      ]
      for (const [id, message] of cases) {
        expect(await failure('receipts:bill', { id })).toEqual({ kind: 'failure', message })
      }
      expect(await snapshot()).toEqual(before)
      expect(
        await backend.sql('SELECT status FROM goods_receipts WHERE id = ?', [recv.id])
      ).toEqual([{ status: 'received' }])
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('receipts:bill', [
        {},
        { id: '' },
        { id: 'x', issuedAtUtc: -1 },
        { id: 'x', issuedAtUtc: 2.5 },
        { id: 'x', issuedAtUtc: '1' },
        { id: 'x', issuedAtUtc: null },
      ])
    })
  })

  // ── access ───────────────────────────────────────────────────────────────

  describe('access', () => {
    const payloads: Record<string, unknown> = {
      'receipts:list': {},
      'receipts:get': { id: 'x' },
      'receipts:openLines': { purchaseOrderId: 'po1' },
      'receipts:create': {
        purchaseOrderId: 'po1',
        issuedAtUtc: T0,
        lines: [{ orderLineId: 'pl1', qty: '1' }],
      },
      'receipts:delete': { id: 'x' },
      'receipts:receive': { id: 'x' },
      'receipts:void': { id: 'x' },
      'receipts:bill': { id: 'x' },
    }

    it('every channel needs a signed-in window', async () => {
      for (const [channel, payload] of Object.entries(payloads)) {
        expect(await call(channel, payload, GUEST_WINDOW), channel).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
          reason: 'UNAUTHENTICATED',
          message: `Sign in required for "${channel}"`,
        })
      }
      expect(await count('goods_receipts')).toBe(0)
    })

    it('staff run the whole flow', async () => {
      const doc = await create({ lines: [{ orderLineId: 'pl1', qty: '2' }] }, STAFF_WINDOW)
      for (const channel of ['receipts:list', 'receipts:openLines', 'receipts:get']) {
        expect(
          (await call(channel, { ...(payloads[channel] as object), id: doc.id }, STAFF_WINDOW)).ok,
          channel
        ).toBe(true)
      }
      expect((await call('receipts:receive', { id: doc.id }, STAFF_WINDOW)).ok).toBe(true)
      expect((await call('receipts:bill', { id: doc.id }, STAFF_WINDOW)).ok).toBe(true)
      const other = await create({ lines: [{ orderLineId: 'pl1', qty: '1' }] }, STAFF_WINDOW)
      expect(await call('receipts:delete', { id: other.id }, STAFF_WINDOW)).toEqual({ ok: true })
      const third = await create({ lines: [{ orderLineId: 'pl1', qty: '1' }] }, STAFF_WINDOW)
      await call('receipts:receive', { id: third.id }, STAFF_WINDOW)
      expect((await call('receipts:void', { id: third.id }, STAFF_WINDOW)).ok).toBe(true)
    })

    it('has no owner: a user may change a receipt someone else made', async () => {
      const doc = await create({ lines: [{ orderLineId: 'pl1', qty: '2' }] }, ADMIN_WINDOW)
      const res = await call('receipts:receive', { id: doc.id }, STAFF_WINDOW)
      expect((res.receipt as Receipt).status).toBe('received')
      expect(await backend.sql('SELECT created_by_user_id FROM goods_receipts')).toEqual([
        { created_by_user_id: rootId },
      ])
      expect(await backend.sql('SELECT posted_by_user_id FROM journal_entries')).toEqual([
        { posted_by_user_id: staffId },
      ])
    })
  })
})
