/**
 * Parity — Recently Deleted (trash:list, trash:restore) and the audit log
 * viewer (audit:list, audit:entities).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * The deleted documents (items, quotes, orders, invoices, bills, journal
 * entries) belong to later-ported modules, so they are inserted with SQL;
 * the audit rows that enrich them are inserted with SQL too (explicit ids
 * and timestamps). One scenario soft-deletes a customer through the ported
 * masters channel instead.
 *
 * Covered:
 *   - trash:list: every soft-delete table, enrichment from the LATEST delete
 *     audit row (deleter, snapshot name / code / documentNumber / memo),
 *     audit-only deletions (canRestore false, deduplicated, table entities
 *     skipped, the purchase-order exception), newest-first order with a
 *     stable tie, the entity filter;
 *   - trash:restore: each of the nine kinds (row, updated_at, audit before /
 *     after), idempotence, unknown entity, code / SKU conflicts, deleted
 *     party, closed period;
 *   - audit:list: order (ts DESC, id DESC), every filter, paging and total,
 *     the in-payload session token checks;
 *   - audit:entities: distinct, binary-sorted;
 *   - request validation and the IPC guard (auth, admin).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ADMIN_WINDOW,
  DAY,
  insertBill,
  insertCustomer,
  insertInvoice,
  insertItem,
  insertPurchaseOrder,
  insertSalesOrder,
  insertSupplier,
  STAFF_WINDOW,
} from './fixtures'
import { BACKENDS, type Envelope, login, ROOT, STAFF, T0 } from './harness'

vi.mock('electron', async () => {
  const { electronMock } = await import('./electron-mock')
  const { tmpdir: tmp } = await import('node:os')
  const { join: j } = await import('node:path')
  const dir = j(tmp(), 'erp-parity-ts-trash-audit')
  return { ...electronMock, app: { ...electronMock.app, getPath: () => dir } }
})

const GUEST_WINDOW = 3
const PII = ['password', 'token', 'secret', 'key', 'hash', 'cookie', 'authorization']

/** The audit writer's PII filter (keys only, recursive). */
function stripPii(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripPii)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (PII.some((p) => k.toLowerCase().includes(p))) continue
      out[k] = stripPii(v)
    }
    return out
  }
  return value
}

/** JSON column → value; a malformed fixture snapshot stays a string. */
function parseJson(text: string | null): unknown {
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

interface TrashItem {
  id: string
  entity: string
  code: string
  name: string
  deletedAt: number
  deletedBy: string | null
  canRestore: boolean
  details: Record<string, unknown> | null
}

function item(
  over: Partial<TrashItem> & Pick<TrashItem, 'id' | 'entity' | 'code' | 'name' | 'deletedAt'>
): TrashItem {
  return { deletedBy: null, canRestore: true, details: null, ...over }
}

const KINDS = [
  ['item', 'I1', 'items'],
  ['customer', 'C1', 'customers'],
  ['supplier', 'S1', 'suppliers'],
  ['purchase_order', 'PO1', 'purchase_orders'],
  ['sales_invoice', 'INV1', 'sales_invoices'],
  ['sales_quote', 'Q1', 'sales_quotes'],
  ['sales_order', 'SO1', 'sales_orders'],
  ['vendor_bill', 'B1', 'vendor_bills'],
  ['journal_entry', 'J1', 'journal_entries'],
] as const

describe.each(BACKENDS)('trash and audit ($name backend)', (backend) => {
  let rootId = ''
  let staffId = ''
  let rootToken = ''
  let staffToken = ''

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    rootId = (await backend.seedUser(ROOT)).id
    staffId = (await backend.seedUser(STAFF)).id
    rootToken = (await login(backend, ROOT, ADMIN_WINDOW)).token
    staffToken = (await login(backend, STAFF, STAFF_WINDOW)).token
  })

  afterEach(async () => {
    await backend.stop()
  })

  // ── helpers ──────────────────────────────────────────────────────────────

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  async function count(table: string): Promise<number> {
    const rows = await backend.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
    return rows[0]?.n ?? -1
  }

  async function softDelete(table: string, id: string, at: number): Promise<void> {
    await backend.exec(`UPDATE ${table} SET deleted_at = ? WHERE id = ?`, [at, id])
  }

  async function auditFixture(r: {
    id: string
    actor: string | null
    entity: string
    entityId: string
    action: string
    before?: string | null
    after?: string | null
    ts: number
  }): Promise<void> {
    await backend.exec(
      'INSERT INTO audit_log (id, actor_user_id, entity, entity_id, action, before_json, after_json, ts_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [r.id, r.actor, r.entity, r.entityId, r.action, r.before ?? null, r.after ?? null, r.ts]
    )
  }

  async function insertQuote(q: {
    id: string
    customerId: string
    number: string | null
    at: number
  }): Promise<void> {
    await backend.exec(
      `INSERT INTO sales_quotes (id, customer_id, currency_code, status, document_number, created_at, updated_at)
       VALUES (?, ?, 'IDR', 'draft', ?, ?, ?)`,
      [q.id, q.customerId, q.number, q.at, q.at]
    )
  }

  async function insertEntry(e: {
    id: string
    ts: number
    memo: string
    refId: string | null
  }): Promise<void> {
    await backend.exec(
      'INSERT INTO journal_entries (id, ts_utc, memo, ref_type, ref_id, deleted_at, created_at) VALUES (?, ?, ?, NULL, ?, NULL, ?)',
      [e.id, e.ts, e.memo, e.refId, e.ts]
    )
  }

  /**
   * One soft-deleted row of every restorable kind, two live parties
   * (C2 'Toko Baru', S2 'CV Sumber') and the delete audit rows of the
   * list scenario.
   */
  async function seed(): Promise<void> {
    const at = T0 - 30 * DAY
    await insertCustomer(backend, { id: 'C1', code: 'C-001', name: 'Toko Maju', at })
    await insertCustomer(backend, { id: 'C2', code: 'C-002', name: 'Toko Baru', at })
    await insertSupplier(backend, { id: 'S1', code: 'S-001', name: 'Pemasok Jaya', at })
    await insertSupplier(backend, { id: 'S2', code: 'S-002', name: 'CV Sumber', at })
    await insertItem(backend, { id: 'I1', sku: 'SKU-1', name: 'Baut', at })
    await insertPurchaseOrder(backend, {
      id: 'PO1',
      supplierId: 'S2',
      number: 'PO-0001',
      status: 'draft',
      createdAt: at,
    })
    await insertInvoice(backend, {
      id: 'INV1',
      customerId: 'C2',
      number: null,
      total: '1000',
      status: 'draft',
      createdAt: at,
    })
    await insertQuote({ id: 'Q1', customerId: 'C2', number: 'SQ-0001', at })
    await insertSalesOrder(backend, {
      id: 'SO1',
      customerId: 'C2',
      number: 'SO-0001',
      status: 'draft',
      createdAt: at,
    })
    await insertBill(backend, {
      id: 'B1',
      supplierId: 'S2',
      number: 'BILL-1',
      total: '500',
      status: 'draft',
      createdAt: at,
    })
    await insertEntry({ id: 'J1', ts: T0 - 20 * DAY, memo: 'Koreksi', refId: null })
    await insertEntry({ id: 'J2', ts: T0 - 2 * DAY, memo: 'Biaya', refId: 'REF-9' })

    await softDelete('items', 'I1', T0 - 100)
    await softDelete('customers', 'C1', T0 - 200)
    await softDelete('suppliers', 'S1', T0 - 300)
    await softDelete('purchase_orders', 'PO1', T0 - 400)
    await softDelete('sales_invoices', 'INV1', T0 - 500)
    await softDelete('sales_quotes', 'Q1', T0 - 600)
    await softDelete('sales_orders', 'SO1', T0 - 700)
    await softDelete('vendor_bills', 'B1', T0 - 800)
    await softDelete('journal_entries', 'J1', T0 - 900)
    await softDelete('journal_entries', 'J2', T0 - 950)

    const del = (
      id: string,
      actor: string | null,
      entity: string,
      entityId: string,
      before: string | null,
      ts: number
    ) => auditFixture({ id, actor, entity, entityId, action: 'delete', before, ts })
    await del(
      'a01',
      staffId,
      'item',
      'I1',
      '{"sku":"SKU-OLD","name":"Baut Lama","qty":"5"}',
      T0 - 100
    )
    await del('a02', rootId, 'customer', 'C1', '{"code":"C-OLD","name":"Nama Lama"}', T0 - 250)
    await del('a03', rootId, 'customer', 'C1', '{"name":"Nama Baru"}', T0 - 210)
    await del('a04', rootId, 'purchase_order', 'PO1', '{"name":"Pesanan Lama"}', T0 - 400)
    await del(
      'a05',
      rootId,
      'sales_order',
      'SO1',
      '{"documentNumber":"SO-LAMA","total":"10"}',
      T0 - 700
    )
    await del('a06', rootId, 'vendor_bill', 'B1', '{not json', T0 - 800)
    await del('a07', staffId, 'journal_entry', 'J1', '{"memo":"Memo Lama","code":5}', T0 - 900)
    // Audit-only deletions.
    await del('a08', rootId, 'warehouse', 'W1', '{"code":"GD-1","name":"Gudang"}', T0 - 50)
    await del('a09', rootId, 'warehouse', 'W1', '{"name":"Lama"}', T0 - 70)
    await del('a10', null, 'attachment', 'A1', null, T0 - 100)
    await del('a11', staffId, 'purchase_order', 'PO-GONE', '{"documentNumber":"PO-0009"}', T0 - 80)
    await del('a12', rootId, 'customer', 'C2', '{"name":"Hidup Lagi"}', T0 - 90)
    await auditFixture({
      id: 'a13',
      actor: rootId,
      entity: 'warehouse',
      entityId: 'W2',
      action: 'update',
      before: '{"name":"x"}',
      ts: T0 - 40,
    })
  }

  const EXPECTED: TrashItem[] = [
    item({
      id: 'W1',
      entity: 'warehouse',
      code: 'GD-1',
      name: 'Gudang',
      deletedAt: T0 - 50,
      deletedBy: 'root',
      canRestore: false,
      details: { code: 'GD-1', name: 'Gudang' },
    }),
    item({
      id: 'PO-GONE',
      entity: 'purchase_order',
      code: 'PO-0009',
      name: 'purchase_order',
      deletedAt: T0 - 80,
      deletedBy: 'staff',
      canRestore: false,
      details: { documentNumber: 'PO-0009' },
    }),
    item({
      id: 'I1',
      entity: 'item',
      code: 'SKU-OLD',
      name: 'Baut Lama',
      deletedAt: T0 - 100,
      deletedBy: 'staff',
      details: { sku: 'SKU-OLD', name: 'Baut Lama', qty: '5' },
    }),
    item({
      id: 'A1',
      entity: 'attachment',
      code: 'A1',
      name: 'attachment',
      deletedAt: T0 - 100,
      canRestore: false,
    }),
    item({
      id: 'C1',
      entity: 'customer',
      code: 'C-001',
      name: 'Nama Baru',
      deletedAt: T0 - 200,
      deletedBy: 'root',
      details: { name: 'Nama Baru' },
    }),
    item({
      id: 'S1',
      entity: 'supplier',
      code: 'S-001',
      name: 'Pemasok Jaya',
      deletedAt: T0 - 300,
    }),
    item({
      id: 'PO1',
      entity: 'purchase_order',
      code: 'PO-0001',
      name: 'Pesanan Lama',
      deletedAt: T0 - 400,
      deletedBy: 'root',
      details: { name: 'Pesanan Lama' },
    }),
    item({
      id: 'INV1',
      entity: 'sales_invoice',
      code: 'INV1',
      name: 'Toko Baru',
      deletedAt: T0 - 500,
    }),
    item({
      id: 'Q1',
      entity: 'sales_quote',
      code: 'SQ-0001',
      name: 'Toko Baru',
      deletedAt: T0 - 600,
    }),
    item({
      id: 'SO1',
      entity: 'sales_order',
      code: 'SO-LAMA',
      name: 'Toko Baru',
      deletedAt: T0 - 700,
      deletedBy: 'root',
      details: { documentNumber: 'SO-LAMA', total: '10' },
    }),
    item({
      id: 'B1',
      entity: 'vendor_bill',
      code: 'BILL-1',
      name: 'CV Sumber',
      deletedAt: T0 - 800,
      deletedBy: 'root',
    }),
    item({
      id: 'J1',
      entity: 'journal_entry',
      code: 'J1',
      name: 'Memo Lama',
      deletedAt: T0 - 900,
      deletedBy: 'staff',
      details: { memo: 'Memo Lama', code: 5 },
    }),
    item({ id: 'J2', entity: 'journal_entry', code: 'REF-9', name: 'Biaya', deletedAt: T0 - 950 }),
  ]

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
      before: parseJson(r.before_json),
      after: parseJson(r.after_json),
      ts: r.ts_utc,
    }))
  }

  async function deletedAt(table: string, id: string): Promise<number | null> {
    const rows = await backend.sql<{ d: number | null }>(
      `SELECT deleted_at AS d FROM ${table} WHERE id = ?`,
      [id]
    )
    return rows[0]?.d ?? null
  }

  async function expectInvalid(channel: string, payloads: unknown[], sender = ADMIN_WINDOW) {
    const before = await count('audit_log')
    for (const p of payloads) {
      const res = await call(channel, p, sender)
      expect({ ok: res.ok, code: res.code }, JSON.stringify(p)?.slice(0, 200)).toEqual({
        ok: false,
        code: 'IPC_VALIDATION_FAILED',
      })
    }
    expect(await count('audit_log')).toBe(before)
  }

  // ── trash:list ───────────────────────────────────────────────────────────

  describe('trash:list', () => {
    it('is empty with nothing deleted', async () => {
      const res = await call('trash:list', {})
      expect(res).toEqual({ ok: true, items: [] })
      expect(Object.keys(res)).toEqual(['ok', 'items'])
    })

    it('lists every kind, enriched from the latest delete audit row, newest first', async () => {
      await seed()
      const res = await call('trash:list', {})
      expect(res).toEqual({ ok: true, items: EXPECTED })
      for (const row of res.items as object[]) {
        expect(Object.keys(row)).toEqual([
          'id',
          'entity',
          'code',
          'name',
          'deletedAt',
          'deletedBy',
          'canRestore',
          'details',
        ])
      }
    })

    it('filters by entity; an empty filter means all (TS quirk), unknown means none', async () => {
      await seed()
      const byId = (ids: string[]) => EXPECTED.filter((e) => ids.includes(e.id))
      expect(await call('trash:list', { entity: 'customer' })).toEqual({
        ok: true,
        items: byId(['C1']),
      })
      expect(await call('trash:list', { entity: 'purchase_order' })).toEqual({
        ok: true,
        items: byId(['PO-GONE', 'PO1']),
      })
      expect(await call('trash:list', { entity: 'journal_entry' })).toEqual({
        ok: true,
        items: byId(['J1', 'J2']),
      })
      expect(await call('trash:list', { entity: 'warehouse' })).toEqual({
        ok: true,
        items: byId(['W1']),
      })
      expect(await call('trash:list', { entity: '' })).toEqual({ ok: true, items: EXPECTED })
      expect(await call('trash:list', { entity: 'Customer' })).toEqual({ ok: true, items: [] })
      expect(await call('trash:list', { entity: 'nope' })).toEqual({ ok: true, items: [] })
    })

    it('follows a customer soft-deleted through masters, then forgets it once restored', async () => {
      const saved = await call('masters:saveCustomer', { code: 'C-100', name: 'Toko Sejahtera' })
      expect(saved.ok).toBe(true)
      const id = (saved.customer as { id: string }).id
      await backend.setNow(T0 + 60)
      expect(await call('masters:softDeleteCustomer', { id }, STAFF_WINDOW)).toEqual({ ok: true })
      const snapshot = (await auditRows('customer')).find((r) => r.action === 'delete')
      expect(snapshot).toMatchObject({ actor: staffId, entityId: id, ts: T0 + 60 })
      expect(await call('trash:list', {})).toEqual({
        ok: true,
        items: [
          item({
            id,
            entity: 'customer',
            code: 'C-100',
            name: 'Toko Sejahtera',
            deletedAt: T0 + 60,
            deletedBy: 'staff',
            details: (snapshot?.before ?? null) as Record<string, unknown> | null,
          }),
        ],
      })
      expect(await call('trash:restore', { entity: 'customer', id })).toEqual({
        ok: true,
        restored: true,
      })
      expect(await call('trash:list', {})).toEqual({ ok: true, items: [] })
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('trash:list', [null, 'x', { entity: 5 }, { entity: null }])
    })
  })

  // ── trash:restore ────────────────────────────────────────────────────────

  describe('trash:restore', () => {
    it('restores each kind: clears deleted_at, stamps updated_at, audits before / after', async () => {
      await seed()
      await backend.setNow(T0 + 500)
      for (const [entity, id, table] of KINDS) {
        const [before] = await backend.sql(`SELECT * FROM ${table} WHERE id = ?`, [id])
        const res = await call('trash:restore', { entity, id })
        expect(res, entity).toEqual({ ok: true, restored: true })
        expect(Object.keys(res)).toEqual(['ok', 'restored'])
        const [after] = await backend.sql(`SELECT * FROM ${table} WHERE id = ?`, [id])
        expect(after, entity).toEqual({
          ...before,
          deleted_at: null,
          ...(entity === 'journal_entry' ? {} : { updated_at: T0 + 500 }),
        })
        const rows = (await auditRows(entity)).filter((r) => r.action === 'restore')
        expect(rows, entity).toEqual([
          {
            actor: rootId,
            entityId: id,
            action: 'restore',
            before: stripPii(before),
            after: stripPii(after),
            ts: T0 + 500,
          },
        ])
      }
      // Only the audit-only deletions remain (PO1's old audit row is now hidden).
      expect(await call('trash:list', {})).toEqual({
        ok: true,
        items: [EXPECTED[0], EXPECTED[1], EXPECTED[3], { ...EXPECTED[12] }],
      })
    })

    it('answers restored:false for a live or missing row, writing nothing', async () => {
      await seed()
      await call('trash:restore', { entity: 'item', id: 'I1' })
      const before = await count('audit_log')
      for (const payload of [
        { entity: 'item', id: 'I1' },
        { entity: 'customer', id: 'C2' },
        { entity: 'item', id: 'missing' },
        { entity: 'journal_entry', id: 'nope' },
      ]) {
        expect(await call('trash:restore', payload)).toEqual({ ok: true, restored: false })
      }
      expect(await count('audit_log')).toBe(before)
    })

    it('refuses an entity it cannot restore', async () => {
      await seed()
      const before = await count('audit_log')
      for (const entity of ['warehouse', 'attachment', 'Item', 'fixed_asset']) {
        expect(await call('trash:restore', { entity, id: 'W1' })).toEqual({
          ok: false,
          error: `Unsupported entity for restoration: ${entity}`,
        })
      }
      expect(await count('audit_log')).toBe(before)
    })

    it('refuses when a live row now uses the same SKU or code', async () => {
      await seed()
      const at = T0 - DAY
      await insertItem(backend, { id: 'I9', sku: 'SKU-1', name: 'Baut Baru', at })
      await insertCustomer(backend, { id: 'C9', code: 'C-001', name: 'Lain', at })
      await insertSupplier(backend, { id: 'S9', code: 'S-001', name: 'Lain', at })
      const before = await count('audit_log')
      for (const [entity, id, column, value] of [
        ['item', 'I1', 'sku', 'SKU-1'],
        ['customer', 'C1', 'code', 'C-001'],
        ['supplier', 'S1', 'code', 'S-001'],
      ] as const) {
        expect(await call('trash:restore', { entity, id })).toEqual({
          ok: false,
          error: `restore_conflict: another active record already uses ${column} "${value}"`,
        })
      }
      expect(await deletedAt('items', 'I1')).toBe(T0 - 100)
      expect(await deletedAt('customers', 'C1')).toBe(T0 - 200)
      expect(await deletedAt('suppliers', 'S1')).toBe(T0 - 300)
      expect(await count('audit_log')).toBe(before)
      // A deleted twin does not block.
      await softDelete('items', 'I9', T0)
      expect(await call('trash:restore', { entity: 'item', id: 'I1' })).toEqual({
        ok: true,
        restored: true,
      })
    })

    it('refuses a document whose customer / supplier is deleted (not for orders to suppliers)', async () => {
      await seed()
      await softDelete('customers', 'C2', T0 - 10)
      await softDelete('suppliers', 'S2', T0 - 10)
      const before = await count('audit_log')
      for (const [entity, id, party] of [
        ['sales_invoice', 'INV1', 'customer'],
        ['sales_quote', 'Q1', 'customer'],
        ['sales_order', 'SO1', 'customer'],
        ['vendor_bill', 'B1', 'supplier'],
      ] as const) {
        expect(await call('trash:restore', { entity, id })).toEqual({
          ok: false,
          error: `restore_party_deleted: restore the ${party} first`,
        })
      }
      expect(await count('audit_log')).toBe(before)
      expect(await deletedAt('sales_invoices', 'INV1')).toBe(T0 - 500)
      // TS quirk: a purchase order is restored even with its supplier deleted.
      expect(await call('trash:restore', { entity: 'purchase_order', id: 'PO1' })).toEqual({
        ok: true,
        restored: true,
      })
    })

    it('refuses a journal entry dated in a closed period', async () => {
      await seed()
      expect(
        await call('accounting:closePeriod', { closedThroughDate: '2027-01-10' })
      ).toMatchObject({ ok: true })
      const before = await count('audit_log')
      expect(await call('trash:restore', { entity: 'journal_entry', id: 'J1' })).toEqual({
        ok: false,
        error: `period_closed: ${new Date((T0 - 20 * DAY) * 1000).toISOString()} is on/before closed date 2027-01-10`,
      })
      expect(await deletedAt('journal_entries', 'J1')).toBe(T0 - 900)
      expect(await count('audit_log')).toBe(before)
      expect(await call('trash:restore', { entity: 'journal_entry', id: 'J2' })).toEqual({
        ok: true,
        restored: true,
      })
    })

    it('rejects malformed requests', async () => {
      await seed()
      await expectInvalid('trash:restore', [
        null,
        {},
        { entity: 'item' },
        { id: 'I1' },
        { entity: '', id: 'I1' },
        { entity: 'item', id: '' },
        { entity: 1, id: 'I1' },
        { entity: 'item', id: 1 },
      ])
      expect(await deletedAt('items', 'I1')).toBe(T0 - 100)
    })
  })

  // ── audit:list ───────────────────────────────────────────────────────────

  describe('audit:list', () => {
    type Row = {
      id: string
      actorUserId: string | null
      actorUsername: string | null
      entity: string
      entityId: string
      action: string
      beforeJson: string | null
      afterJson: string | null
      tsUtc: number
    }

    let logins: Row[] = []

    /** Five fixture rows after the two T0 login rows. */
    async function seedAudit(): Promise<Record<string, Row>> {
      const ids = await backend.sql<{ id: string; actor: string }>(
        "SELECT id, actor_user_id AS actor FROM audit_log WHERE action = 'login'"
      )
      logins = ids
        .map((r) => ({
          id: r.id,
          actorUserId: r.actor,
          actorUsername: r.actor === rootId ? 'root' : 'staff',
          entity: 'auth',
          entityId: r.actor,
          action: 'login',
          beforeJson: null,
          afterJson: `{"success":true,"username":"${r.actor === rootId ? 'root' : 'staff'}"}`,
          tsUtc: T0,
        }))
        .sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      const rows: Array<
        [string, string | null, string, string, string, string | null, string | null, number]
      > = [
        ['aud-01', rootId, 'item', 'I1', 'create', null, '{"sku":"A"}', T0 + 10],
        ['aud-02', staffId, 'item', 'I1', 'update', '{"sku":"A"}', '{"sku":"B"}', T0 + 20],
        ['aud-03', null, 'customer', 'C1', 'delete', '{"name":"x"}', null, T0 + 20],
        ['aud-04', rootId, 'customer', 'C2', 'create', null, '{"name":"y"}', T0 + 30],
        ['aud-05', staffId, 'Zeta', 'Z1', 'backup', null, null, T0 + 40],
      ]
      const out: Record<string, Row> = {}
      for (const [id, actor, entity, entityId, action, before, after, ts] of rows) {
        await auditFixture({ id, actor, entity, entityId, action, before, after, ts })
        out[id] = {
          id,
          actorUserId: actor,
          actorUsername: actor === rootId ? 'root' : actor === staffId ? 'staff' : null,
          entity,
          entityId,
          action,
          beforeJson: before,
          afterJson: after,
          tsUtc: ts,
        }
      }
      return out
    }

    const list = (extra: Record<string, unknown> = {}, sender = ADMIN_WINDOW) =>
      call('audit:list', { sessionToken: rootToken, ...extra }, sender)

    it('lists newest first (ts, then id descending) with the actor username', async () => {
      const r = await seedAudit()
      const all = [r['aud-05'], r['aud-04'], r['aud-03'], r['aud-02'], r['aud-01'], ...logins]
      const res = await list()
      expect(res).toEqual({ ok: true, rows: all, total: 7 })
      expect(Object.keys(res)).toEqual(['ok', 'rows', 'total'])
      expect(Object.keys((res.rows as object[])[0] ?? {})).toEqual([
        'id',
        'actorUserId',
        'actorUsername',
        'entity',
        'entityId',
        'action',
        'beforeJson',
        'afterJson',
        'tsUtc',
      ])
      // Reading writes nothing.
      expect(await count('audit_log')).toBe(7)
    })

    it('filters by entity, action, actor (partial, case-insensitive) and an inclusive range', async () => {
      const r = await seedAudit()
      const cases: Array<[Record<string, unknown>, Array<Row | undefined>]> = [
        [{ entity: ' item ' }, [r['aud-02'], r['aud-01']]],
        [{ entity: 'zeta' }, []],
        [{ action: 'delete' }, [r['aud-03']]],
        [{ action: ' create' }, [r['aud-04'], r['aud-01']]],
        [
          { actorUsername: 'TAF' },
          [r['aud-05'], r['aud-02'], ...logins.filter((l) => l.actorUsername === 'staff')],
        ],
        // TS quirk: LIKE wildcards in the name are not escaped.
        [{ actorUsername: '%' }, [r['aud-05'], r['aud-04'], r['aud-02'], r['aud-01'], ...logins]],
        [
          { actorUsername: 'r__t' },
          [r['aud-04'], r['aud-01'], ...logins.filter((l) => l.actorUsername === 'root')],
        ],
        [{ fromUtc: T0 + 20 }, [r['aud-05'], r['aud-04'], r['aud-03'], r['aud-02']]],
        [{ toUtc: T0 + 10 }, [r['aud-01'], ...logins]],
        [{ fromUtc: T0 + 20, toUtc: T0 + 20 }, [r['aud-03'], r['aud-02']]],
        [{ entity: 'customer', fromUtc: T0 + 25 }, [r['aud-04']]],
        [{ entity: 'item', actorUsername: 'root' }, [r['aud-01']]],
        // Blank strings and a zero bound are no filter at all.
        [
          { entity: '', action: '  ', actorUsername: '', fromUtc: 0, toUtc: 0 },
          [r['aud-05'], r['aud-04'], r['aud-03'], r['aud-02'], r['aud-01'], ...logins],
        ],
        [{ fromUtc: T0 + 41 }, []],
      ]
      for (const [filter, rows] of cases) {
        expect(await list(filter), JSON.stringify(filter)).toEqual({
          ok: true,
          rows,
          total: rows.length,
        })
      }
    })

    it('pages with limit / offset; total counts every match', async () => {
      const r = await seedAudit()
      expect(await list({ limit: 2, offset: 1 })).toEqual({
        ok: true,
        rows: [r['aud-04'], r['aud-03']],
        total: 7,
      })
      expect(await list({ limit: 1 })).toEqual({ ok: true, rows: [r['aud-05']], total: 7 })
      expect(await list({ offset: 6 })).toEqual({ ok: true, rows: [logins[1]], total: 7 })
      expect(await list({ offset: 50, limit: 500 })).toEqual({ ok: true, rows: [], total: 7 })
      expect(await list({ entity: 'item', limit: 1, offset: 1 })).toEqual({
        ok: true,
        rows: [r['aud-01']],
        total: 2,
      })
    })

    it('caps a page at 100 rows by default', async () => {
      for (let i = 0; i < 105; i++) {
        await auditFixture({
          id: `bulk-${String(i).padStart(3, '0')}`,
          actor: null,
          entity: 'bulk',
          entityId: String(i),
          action: 'create',
          ts: T0 + 1000 + i,
        })
      }
      const res = await list({ entity: 'bulk' })
      const rows = res.rows as Row[]
      expect({ ok: res.ok, total: res.total, n: rows.length }).toEqual({
        ok: true,
        total: 105,
        n: 100,
      })
      expect([rows[0]?.id, rows[99]?.id]).toEqual(['bulk-104', 'bulk-005'])
    })

    it('checks the token in the payload: unknown → invalid_session, staff → forbidden', async () => {
      await seedAudit()
      expect(await list({ sessionToken: 'not-a-token' })).toEqual({
        ok: false,
        reason: 'invalid_session',
      })
      // TS quirk: an admin window passing a staff token is refused by the handler.
      expect(await list({ sessionToken: staffToken })).toEqual({ ok: false, reason: 'forbidden' })
      expect(await call('audit:entities', { sessionToken: 'not-a-token' })).toEqual({
        ok: false,
        reason: 'invalid_session',
      })
      expect(await call('audit:entities', { sessionToken: staffToken })).toEqual({
        ok: false,
        reason: 'forbidden',
      })
    })

    it('rejects malformed requests', async () => {
      const t = { sessionToken: rootToken }
      await expectInvalid('audit:list', [
        null,
        {},
        { sessionToken: '' },
        { sessionToken: 5 },
        { ...t, entity: 5 },
        { ...t, action: null },
        { ...t, actorUsername: 1 },
        { ...t, fromUtc: -1 },
        { ...t, fromUtc: 1.5 },
        { ...t, toUtc: '1' },
        { ...t, limit: 0 },
        { ...t, limit: 501 },
        { ...t, limit: 2.5 },
        { ...t, offset: -1 },
        { ...t, offset: 0.5 },
      ])
      expect((await list({ limit: 500, offset: 0 })).ok).toBe(true)
    })
  })

  // ── audit:entities ───────────────────────────────────────────────────────

  describe('audit:entities', () => {
    it('lists the distinct entities in binary order', async () => {
      for (const [id, entity] of [
        ['e1', 'item'],
        ['e2', 'Zeta'],
        ['e3', 'item'],
        ['e4', 'alpha'],
        ['e5', '_meta'],
      ] as const) {
        await auditFixture({ id, actor: null, entity, entityId: 'x', action: 'create', ts: T0 })
      }
      const res = await call('audit:entities', { sessionToken: rootToken })
      expect(res).toEqual({ ok: true, entities: ['Zeta', '_meta', 'alpha', 'auth', 'item'] })
      expect(Object.keys(res)).toEqual(['ok', 'entities'])
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('audit:entities', [null, {}, { sessionToken: '' }, { sessionToken: 1 }])
    })
  })

  // ── access ───────────────────────────────────────────────────────────────

  describe('access', () => {
    const payloads = (): Record<string, unknown> => ({
      'trash:list': {},
      'trash:restore': { entity: 'item', id: 'I1' },
      'audit:list': { sessionToken: rootToken },
      'audit:entities': { sessionToken: rootToken },
    })

    function guardError(code: string, channel: string): Envelope {
      const message =
        code === 'UNAUTHENTICATED'
          ? `Sign in required for "${channel}"`
          : `Administrator role required for "${channel}"`
      return { ok: false, code, reason: code, message }
    }

    it('every channel needs a signed-in window, then an admin', async () => {
      await seed()
      for (const [channel, payload] of Object.entries(payloads())) {
        expect(await call(channel, payload, GUEST_WINDOW)).toEqual(
          guardError('UNAUTHENTICATED', channel)
        )
        expect(await call(channel, payload, STAFF_WINDOW)).toEqual(guardError('FORBIDDEN', channel))
      }
      expect(await deletedAt('items', 'I1')).toBe(T0 - 100)
    })

    it('an admin reaches every channel', async () => {
      await seed()
      for (const [channel, payload] of Object.entries(payloads())) {
        expect((await call(channel, payload)).ok, channel).toBe(true)
      }
      expect(await deletedAt('items', 'I1')).toBeNull()
    })
  })
})
