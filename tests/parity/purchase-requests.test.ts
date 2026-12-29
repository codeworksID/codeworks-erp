/**
 * Parity — purchase requests (purchaseRequests:*).
 *
 * Runs against the Rust core.
 *
 * Source: src/main/purchasing/requests.ts, routed by
 * src/main/ipc/commerce-handlers.ts through modules-dispatch `wrap`.
 * Only PurchaseRequestForbiddenError carries a code (FORBIDDEN); every
 * other refusal is a plain Error that rejects the IPC call (the Rust core
 * answers INTERNAL_ERROR with the same message, see fixtures.ts
 * `invokeOutcome`).
 *
 *   draft → submitted → approved → ordered
 *                     ↘ rejected
 *   draft / submitted / approved → cancelled
 *
 * Covered:
 *   - create / update: the estimate (typed price, else the item's purchase
 *     price, else its highest average cost as a REAL), 4-dp half-up money
 *     with the total from unrounded values, refusals roll back;
 *   - ownership (fix d7a9cde): only the requester or an administrator may
 *     update, delete, submit or cancel; approve / reject are admin-only by
 *     policy; order has no owner check;
 *   - submit with and without the auto-approve limit (boundary, 'auto');
 *   - approve / reject / cancel transitions and their refusals;
 *   - order: a draft PO at the estimates, PPN 11 % on rupiah suppliers;
 *   - getConfig / setConfig with the settings row and its audit;
 *   - list ordering and filters, request validation, the IPC guard.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ADMIN_WINDOW,
  DAY,
  insertItem,
  insertSupplier,
  insertWarehouse,
  invokeOutcome,
  STAFF_WINDOW,
  signInBoth,
} from './fixtures'
import { BACKENDS, type Envelope, login, type SeedUser, T0 } from './harness'

const NANOID = /^[A-Za-z0-9_-]{21}$/
const CLERK: SeedUser = { username: 'clerk', password: 'clerk-pass-1', role: 'user' }
const CLERK_WINDOW = 3
const GUEST_WINDOW = 4
/** 2026-12-31T23:30:00Z: 2026 in UTC and west of it, 2027 in UTC+1 and east. */
const NEW_YEAR_EVE = 1_798_759_800
const FORBIDDEN_MESSAGE = 'only the requester or an administrator may change this purchase request'
const LIMIT_KEY = 'purchaseRequests.autoApproveLimit'

const CHANNELS = [
  'purchaseRequests:list',
  'purchaseRequests:create',
  'purchaseRequests:update',
  'purchaseRequests:delete',
  'purchaseRequests:submit',
  'purchaseRequests:approve',
  'purchaseRequests:reject',
  'purchaseRequests:cancel',
  'purchaseRequests:order',
  'purchaseRequests:getConfig',
  'purchaseRequests:setConfig',
] as const

const REQUEST_KEYS = [
  'id',
  'documentNumber',
  'status',
  'requestedByUserId',
  'requestedByName',
  'createdAtUtc',
  'neededByUtc',
  'note',
  'estimatedTotal',
  'decidedByName',
  'decidedAtUtc',
  'decisionNote',
  'purchaseOrderId',
  'purchaseOrderNumber',
  'lines',
]
const LINE_KEYS = ['id', 'itemId', 'sku', 'name', 'uom', 'qty', 'estUnitCost', 'note']

type Req = {
  id: string
  status: string
  estimatedTotal: string
  lines: Array<{ id: string }>
  [k: string]: unknown
}

/** The three-line request used by most scenarios (estimate 19974.1356). */
const LINES = [
  { itemId: 'i1', qty: '10' },
  { itemId: 'i2', qty: '2', estUnitCost: '0', note: 'warna hitam' },
  { itemId: 'i3', qty: '1', estUnitCost: '2500' },
]

function guard(res: Envelope): { ok: unknown; code: unknown } {
  return { ok: res.ok, code: res.code }
}

describe.each(BACKENDS)('purchase-requests ($name backend)', (backend) => {
  let rootId = ''
  let staffId = ''
  let clerkId = ''

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    ;({ rootId, staffId } = await signInBoth(backend))
    clerkId = (await backend.seedUser(CLERK)).id
    await login(backend, CLERK, CLERK_WINDOW)
    await insertSupplier(backend, { id: 's1', code: 'SUP-001', name: 'PT Kertas', at: T0 })
    await insertWarehouse(backend, 'wa')
    await backend.exec(
      "INSERT INTO warehouses (id, code, name, is_default) VALUES ('wb', 'WH-B', 'Gudang B', 0)"
    )
    await insertItem(backend, { id: 'i1', sku: 'SKU-A', name: 'Kertas', at: T0 })
    await backend.exec("UPDATE items SET default_cost = '1500.50' WHERE id = 'i1'")
    await insertItem(backend, { id: 'i2', sku: 'SKU-B', name: 'Tinta', at: T0 })
    await backend.exec(
      "INSERT INTO stock_levels (item_id, warehouse_id, qty, avg_cost) VALUES ('i2', 'wa', '5', '999'), ('i2', 'wb', '1', '1234.5678')"
    )
    await insertItem(backend, { id: 'i3', sku: 'SKU-C', name: 'Map', at: T0 })
  })

  afterEach(async () => {
    await backend.stop()
  })

  // ── helpers ──────────────────────────────────────────────────────────────

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  async function create(
    payload: Record<string, unknown> = {},
    sender = STAFF_WINDOW
  ): Promise<Req> {
    const res = await call('purchaseRequests:create', { lines: LINES, ...payload }, sender)
    if (res.ok !== true) throw new Error(`create failed: ${JSON.stringify(res)}`)
    return res.request as Req
  }

  async function step(
    channel: string,
    payload: Record<string, unknown>,
    sender = ADMIN_WINDOW
  ): Promise<Req> {
    const res = await call(channel, payload, sender)
    if (res.ok !== true) throw new Error(`${channel} failed: ${JSON.stringify(res)}`)
    return res.request as Req
  }

  /** A staff request moved to `status`. */
  async function at(status: string, sender = STAFF_WINDOW): Promise<Req> {
    const r = await create({}, sender)
    if (status === 'draft') return r
    if (status === 'cancelled') return step('purchaseRequests:cancel', { id: r.id }, sender)
    await step('purchaseRequests:submit', { id: r.id }, sender)
    if (status === 'submitted') return get(r.id)
    if (status === 'rejected') return step('purchaseRequests:reject', { id: r.id })
    await step('purchaseRequests:approve', { id: r.id })
    if (status === 'ordered') {
      await call('purchaseRequests:order', { id: r.id, supplierId: 's1' }, sender)
    }
    return get(r.id)
  }

  async function get(id: string): Promise<Req> {
    const res = await call('purchaseRequests:list', {})
    const found = (res.requests as Req[]).find((r) => r.id === id)
    if (!found) throw new Error(`no request ${id}`)
    return found
  }

  async function lineIds(requestId: string): Promise<string[]> {
    const rows = await backend.sql<{ id: string }>(
      'SELECT id FROM purchase_request_lines WHERE purchase_request_id = ? ORDER BY sort_order',
      [requestId]
    )
    return rows.map((r) => r.id)
  }

  async function count(table: string): Promise<number> {
    const rows = await backend.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
    return rows[0]?.n ?? -1
  }

  /** Every row a purchase-request channel can write. */
  async function snapshot() {
    return {
      requests: await backend.sql('SELECT * FROM purchase_requests ORDER BY rowid'),
      lines: await backend.sql('SELECT * FROM purchase_request_lines ORDER BY rowid'),
      orders: await count('purchase_orders'),
      orderLines: await count('purchase_order_lines'),
      settings: await backend.sql('SELECT * FROM settings ORDER BY key'),
      audit: await count('audit_log'),
    }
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

  function failure(channel: string, payload: unknown, sender = ADMIN_WINDOW) {
    return invokeOutcome(backend, channel, payload, sender)
  }

  function forbidden() {
    return { ok: false, code: 'FORBIDDEN', message: FORBIDDEN_MESSAGE }
  }

  function prLine(
    id: string,
    itemId: string,
    sku: string,
    name: string,
    qty: string,
    estUnitCost: string,
    note: string | null = null
  ) {
    return { id, itemId, sku, name, uom: 'pcs', qty, estUnitCost, note }
  }

  async function standardLines(requestId: string) {
    const [a, b, c] = await lineIds(requestId)
    return [
      prLine(a as string, 'i1', 'SKU-A', 'Kertas', '10.0000', '1500.5000'),
      prLine(b as string, 'i2', 'SKU-B', 'Tinta', '2.0000', '1234.5678', 'warna hitam'),
      prLine(c as string, 'i3', 'SKU-C', 'Map', '1.0000', '2500.0000'),
    ]
  }

  function request(
    id: string,
    extra: Partial<{
      documentNumber: string | null
      status: string
      requestedByUserId: string | null
      requestedByName: string | null
      createdAtUtc: number
      neededByUtc: number | null
      note: string | null
      estimatedTotal: string
      decidedByName: string | null
      decidedAtUtc: number | null
      decisionNote: string | null
      purchaseOrderId: string | null
      purchaseOrderNumber: string | null
      lines: unknown[]
    }>
  ) {
    return {
      id,
      documentNumber: extra.documentNumber === undefined ? 'PR-001/2027' : extra.documentNumber,
      status: extra.status ?? 'draft',
      requestedByUserId: extra.requestedByUserId === undefined ? staffId : extra.requestedByUserId,
      requestedByName: extra.requestedByName === undefined ? 'staff' : extra.requestedByName,
      createdAtUtc: extra.createdAtUtc ?? T0,
      neededByUtc: extra.neededByUtc ?? null,
      note: extra.note ?? null,
      estimatedTotal: extra.estimatedTotal ?? '19974.1356',
      decidedByName: extra.decidedByName ?? null,
      decidedAtUtc: extra.decidedAtUtc ?? null,
      decisionNote: extra.decisionNote ?? null,
      purchaseOrderId: extra.purchaseOrderId ?? null,
      purchaseOrderNumber: extra.purchaseOrderNumber ?? null,
      lines: extra.lines ?? [],
    }
  }

  // ── purchaseRequests:create ──────────────────────────────────────────────

  describe('purchaseRequests:create', () => {
    it('creates a numbered draft with estimated costs and audits it', async () => {
      const res = await call(
        'purchaseRequests:create',
        { neededByUtc: T0 + 7 * DAY, note: 'Untuk kantor', lines: LINES },
        STAFF_WINDOW
      )
      const id = (res.request as Req).id
      expect(id).toMatch(NANOID)
      const expected = request(id, {
        neededByUtc: T0 + 7 * DAY,
        note: 'Untuk kantor',
        lines: await standardLines(id),
      })
      expect(res).toEqual({ ok: true, request: expected })
      expect(Object.keys(res)).toEqual(['ok', 'request'])
      expect(Object.keys(res.request as object)).toEqual(REQUEST_KEYS)
      expect(Object.keys((res.request as Req).lines[0] as object)).toEqual(LINE_KEYS)

      expect(
        await backend.sql(
          `SELECT document_number, status, requested_by_user_id, needed_by_utc, note, estimated_total, decided_by_user_id,
             decided_at_utc, decision_note, purchase_order_id, deleted_at, created_at, updated_at FROM purchase_requests`
        )
      ).toEqual([
        {
          document_number: 'PR-001/2027',
          status: 'draft',
          requested_by_user_id: staffId,
          needed_by_utc: T0 + 7 * DAY,
          note: 'Untuk kantor',
          estimated_total: '19974.1356',
          decided_by_user_id: null,
          decided_at_utc: null,
          decision_note: null,
          purchase_order_id: null,
          deleted_at: null,
          created_at: T0,
          updated_at: T0,
        },
      ])
      expect(
        await backend.sql(
          'SELECT item_id, qty, est_unit_cost, note, sort_order FROM purchase_request_lines ORDER BY sort_order'
        )
      ).toEqual([
        { item_id: 'i1', qty: '10.0000', est_unit_cost: '1500.5000', note: null, sort_order: 0 },
        {
          item_id: 'i2',
          qty: '2.0000',
          est_unit_cost: '1234.5678',
          note: 'warna hitam',
          sort_order: 1,
        },
        { item_id: 'i3', qty: '1.0000', est_unit_cost: '2500.0000', note: null, sort_order: 2 },
      ])
      const seq = await backend.sql<{ value: string }>(
        "SELECT value FROM settings WHERE key = 'sequence.config.purchase_request'"
      )
      expect(JSON.parse(seq[0]?.value ?? 'null')).toEqual({
        pattern: 'PR-[0-999]/[YYYY]',
        nextNumber: 2,
        resetPolicy: 'yearly',
        lastResetKey: '2027',
      })
      expect(await auditRows('purchase_request')).toEqual([
        { actor: staffId, entityId: id, action: 'create', before: null, after: expected, ts: T0 },
      ])
    })

    it('numbers in the local year of the creation time', async () => {
      await backend.setNow(NEW_YEAR_EVE)
      const year = new Date(NEW_YEAR_EVE * 1000).getFullYear()
      const a = await create()
      const b = await create()
      expect([a.documentNumber, b.documentNumber]).toEqual([`PR-001/${year}`, `PR-002/${year}`])
      expect(a.createdAtUtc).toBe(NEW_YEAR_EVE)
    })

    it('rounds half-up to 4 dp and totals the unrounded amounts', async () => {
      const r = await create({
        lines: [
          { itemId: 'i3', qty: '2.00005', estUnitCost: '3' },
          { itemId: 'i3', qty: '1', estUnitCost: '0.00005' },
        ],
      })
      const [a, b] = await lineIds(r.id)
      // 2.00005 × 3 + 0.00005 = 6.0002 (the stored lines give 6.0004).
      expect(r.lines).toEqual([
        prLine(a as string, 'i3', 'SKU-C', 'Map', '2.0001', '3.0000'),
        prLine(b as string, 'i3', 'SKU-C', 'Map', '1.0000', '0.0001'),
      ])
      expect(r.estimatedTotal).toBe('6.0002')
    })

    it('keeps a large estimate exact', async () => {
      const r = await create({
        lines: [{ itemId: 'i3', qty: '3', estUnitCost: '33333333333333.3333' }],
      })
      expect(r.estimatedTotal).toBe('99999999999999.9999')
      expect(r.lines).toEqual([expect.objectContaining({ estUnitCost: '33333333333333.3333' })])
    })

    it('estimates 0 for an item without a price or stock, and reads REAL average costs', async () => {
      await backend.exec("UPDATE stock_levels SET avg_cost = '0.1' WHERE warehouse_id = 'wb'")
      await backend.exec("UPDATE stock_levels SET avg_cost = '0.05' WHERE warehouse_id = 'wa'")
      const r = await create({
        lines: [
          { itemId: 'i3', qty: '4' },
          { itemId: 'i2', qty: '3' },
        ],
      })
      expect(r.lines).toEqual([
        expect.objectContaining({ itemId: 'i3', estUnitCost: '0.0000' }),
        expect.objectContaining({ itemId: 'i2', estUnitCost: '0.1000' }),
      ])
      expect(r.estimatedTotal).toBe('0.3000')
    })

    it('treats a non-positive purchase price as missing and accepts the longest texts', async () => {
      await backend.exec("UPDATE items SET default_cost = '-5' WHERE id = 'i2'")
      const r = await create({
        note: 'n'.repeat(500),
        lines: [{ itemId: 'i2', qty: '1', note: 'x'.repeat(200) }],
      })
      expect(r).toMatchObject({ note: 'n'.repeat(500), estimatedTotal: '1234.5678' })
      expect(r.lines).toEqual([
        expect.objectContaining({ estUnitCost: '1234.5678', note: 'x'.repeat(200) }),
      ])
    })

    it('refuses a bad line, rolls back and keeps the number free', async () => {
      await insertItem(backend, { id: 'i-off', sku: 'SKU-OFF', name: 'Lama', at: T0 })
      await backend.exec("UPDATE items SET is_active = 0 WHERE id = 'i-off'")
      await insertItem(backend, { id: 'i-del', sku: 'SKU-DEL', name: 'Hapus', at: T0 })
      await backend.exec("UPDATE items SET deleted_at = ? WHERE id = 'i-del'", [T0])
      await insertItem(backend, { id: 'i-neg', sku: 'SKU-NEG', name: 'Minus', at: T0 })
      await backend.exec(
        "INSERT INTO stock_levels (item_id, warehouse_id, qty, avg_cost) VALUES ('i-neg', 'wa', '1', '-2')"
      )
      const before = await snapshot()
      const cases: Array<[unknown[], string]> = [
        [[{ itemId: 'ghost', qty: '1' }], 'item_not_found: ghost'],
        [
          [
            { itemId: 'i1', qty: '1' },
            { itemId: 'i-off', qty: '1' },
          ],
          'item_not_found: i-off',
        ],
        [[{ itemId: 'i-del', qty: '1' }], 'item_not_found: i-del'],
        [[{ itemId: 'i1', qty: '0' }], 'invalid_qty: 0'],
        [
          [
            { itemId: 'i1', qty: '1' },
            { itemId: 'i3', qty: '0.0000' },
          ],
          'invalid_qty: 0.0000',
        ],
        // TS quirk: the message names the typed price, which was not given.
        [[{ itemId: 'i-neg', qty: '1' }], 'invalid_cost: undefined'],
      ]
      for (const [lines, message] of cases) {
        expect(await failure('purchaseRequests:create', { lines }, STAFF_WINDOW), message).toEqual({
          kind: 'failure',
          message,
        })
      }
      expect(await snapshot()).toEqual(before)
      expect((await create()).documentNumber).toBe('PR-001/2027')
    })

    it('takes the requester and the approver from the session, never from the payload', async () => {
      const spoof = {
        requestedByUserId: rootId,
        requestedByName: 'root',
        createdByUserId: rootId,
        actorUserId: rootId,
        status: 'approved',
        documentNumber: 'PR-999/2027',
      }
      const r = await create({ lines: [{ itemId: 'i1', qty: '1' }], ...spoof })
      expect(r).toMatchObject({
        requestedByUserId: staffId,
        requestedByName: 'staff',
        status: 'draft',
        documentNumber: 'PR-001/2027',
      })
      const stored = async () =>
        backend.sql(
          'SELECT requested_by_user_id, decided_by_user_id, status FROM purchase_requests WHERE id = ?',
          [r.id]
        )
      expect(await stored()).toEqual([
        { requested_by_user_id: staffId, decided_by_user_id: null, status: 'draft' },
      ])
      expect((await auditRows('purchase_request')).map((a) => a.actor)).toEqual([staffId])

      // Claiming to be the requester does not open someone else's request.
      const hijack = {
        id: r.id,
        requestedByUserId: clerkId,
        actorUserId: staffId,
        lines: [{ itemId: 'i1', qty: '99' }],
      }
      const before = await snapshot()
      expect(await call('purchaseRequests:update', hijack, CLERK_WINDOW)).toEqual({
        ok: false,
        code: 'FORBIDDEN',
        message: FORBIDDEN_MESSAGE,
      })
      expect(await snapshot()).toEqual(before)

      // An edit keeps the requester; the approver is whoever approves.
      const edited = { id: r.id, lines: [{ itemId: 'i1', qty: '2' }], requestedByUserId: rootId }
      await step('purchaseRequests:update', edited, STAFF_WINDOW)
      await step('purchaseRequests:submit', { id: r.id }, STAFF_WINDOW)
      await step('purchaseRequests:approve', { id: r.id, decidedByUserId: staffId })
      expect(await stored()).toEqual([
        { requested_by_user_id: staffId, decided_by_user_id: rootId, status: 'approved' },
      ])
    })

    it('rejects malformed requests', async () => {
      const line = { itemId: 'i1', qty: '1' }
      await expectInvalid(
        'purchaseRequests:create',
        [
          {},
          { lines: [] },
          { lines: Array.from({ length: 201 }, () => line) },
          { lines: 'x' },
          { lines: [{ qty: '1' }] },
          { lines: [{ itemId: '', qty: '1' }] },
          { lines: [{ itemId: 5, qty: '1' }] },
          { lines: [{ itemId: 'i1' }] },
          { lines: [{ itemId: 'i1', qty: 1 }] },
          { lines: [{ itemId: 'i1', qty: '-1' }] },
          { lines: [{ itemId: 'i1', qty: '1,5' }] },
          { lines: [{ itemId: 'i1', qty: '' }] },
          { lines: [{ ...line, estUnitCost: '' }] },
          { lines: [{ ...line, estUnitCost: null }] },
          { lines: [{ ...line, estUnitCost: '-1' }] },
          { lines: [{ ...line, estUnitCost: 10 }] },
          { lines: [{ ...line, note: 'x'.repeat(201) }] },
          { lines: [{ ...line, note: 3 }] },
          { lines: [line], note: 'n'.repeat(501) },
          { lines: [line], note: 1 },
          { lines: [line], neededByUtc: -1 },
          { lines: [line], neededByUtc: 1.5 },
          { lines: [line], neededByUtc: String(T0) },
          null,
        ],
        STAFF_WINDOW
      )
      expect(await count('purchase_requests')).toBe(0)
    })
  })

  // ── purchaseRequests:list ────────────────────────────────────────────────

  describe('purchaseRequests:list', () => {
    it('is empty without requests', async () => {
      expect(await call('purchaseRequests:list', {}, STAFF_WINDOW)).toEqual({
        ok: true,
        requests: [],
      })
    })

    it('lists every requester newest first, filters by status, hides deleted ones', async () => {
      await backend.exec("UPDATE users SET display_name = 'Bu Admin' WHERE id = ?", [rootId])
      const a = await create({}, STAFF_WINDOW)
      await backend.setNow(T0 + 10)
      const b = await create({}, CLERK_WINDOW)
      await backend.setNow(T0 + 20)
      const c = await create({}, ADMIN_WINDOW)
      await backend.setNow(T0 + 30)
      const gone = await create({}, STAFF_WINDOW)
      await call('purchaseRequests:delete', { id: gone.id }, STAFF_WINDOW)
      await step('purchaseRequests:submit', { id: b.id }, CLERK_WINDOW)
      await backend.setNow(T0 + 40)
      await step('purchaseRequests:approve', { id: b.id, note: 'ok' })

      const ids = async (payload: unknown, sender = STAFF_WINDOW) => {
        const res = await call('purchaseRequests:list', payload, sender)
        expect(res.ok).toBe(true)
        return (res.requests as Req[]).map((r) => r.id)
      }
      expect(await ids({})).toEqual([c.id, b.id, a.id])
      expect(await ids({}, CLERK_WINDOW)).toEqual([c.id, b.id, a.id])
      expect(await ids({ status: 'draft' })).toEqual([c.id, a.id])
      expect(await ids({ status: 'approved' })).toEqual([b.id])
      expect(await ids({ status: 'ordered' })).toEqual([])

      const res = await call('purchaseRequests:list', { status: 'approved' })
      expect(res).toEqual({
        ok: true,
        requests: [
          request(b.id, {
            documentNumber: 'PR-002/2027',
            status: 'approved',
            requestedByUserId: clerkId,
            requestedByName: 'clerk',
            createdAtUtc: T0 + 10,
            decidedByName: 'Bu Admin',
            decidedAtUtc: T0 + 40,
            decisionNote: 'ok',
            lines: await standardLines(b.id),
          }),
        ],
      })
      expect(Object.keys(res)).toEqual(['ok', 'requests'])
      expect(
        ((await call('purchaseRequests:list', { status: 'draft' })).requests as Req[])[0]
      ).toMatchObject({
        requestedByUserId: rootId,
        requestedByName: 'Bu Admin',
      })
    })

    it('shows a null name for a request without a known requester', async () => {
      await backend.exec(
        "INSERT INTO purchase_requests (id, document_number, status, requested_by_user_id, estimated_total, created_at, updated_at) VALUES ('legacy', NULL, 'submitted', NULL, '0', ?, ?)",
        [T0, T0]
      )
      expect(await call('purchaseRequests:list', {})).toEqual({
        ok: true,
        requests: [
          request('legacy', {
            documentNumber: null,
            status: 'submitted',
            requestedByUserId: null,
            requestedByName: null,
            estimatedTotal: '0',
          }),
        ],
      })
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('purchaseRequests:list', [
        { status: 'open' },
        { status: 1 },
        { status: null },
        null,
      ])
    })
  })

  // ── purchaseRequests:update ──────────────────────────────────────────────

  describe('purchaseRequests:update', () => {
    it('replaces the lines, the dates and the note of a draft', async () => {
      const r = await create({ neededByUtc: T0 + DAY, note: 'lama' })
      const oldLines = await lineIds(r.id)
      await backend.setNow(T0 + 100)
      const res = await call(
        'purchaseRequests:update',
        {
          id: r.id,
          neededByUtc: T0 + 9 * DAY,
          note: 'baru',
          lines: [
            { itemId: 'i3', qty: '2', estUnitCost: '1000.25' },
            { itemId: 'i1', qty: '1', note: 'A4' },
          ],
        },
        STAFF_WINDOW
      )
      const [a, b] = await lineIds(r.id)
      expect(oldLines).not.toContain(a)
      const after = request(r.id, {
        neededByUtc: T0 + 9 * DAY,
        note: 'baru',
        estimatedTotal: '3501.0000',
        lines: [
          prLine(a as string, 'i3', 'SKU-C', 'Map', '2.0000', '1000.2500'),
          prLine(b as string, 'i1', 'SKU-A', 'Kertas', '1.0000', '1500.5000', 'A4'),
        ],
      })
      expect(res).toEqual({ ok: true, request: after })
      expect(Object.keys(res.request as object)).toEqual(REQUEST_KEYS)
      expect(await count('purchase_request_lines')).toBe(2)
      expect(
        await backend.sql(
          'SELECT needed_by_utc, note, estimated_total, created_at, updated_at FROM purchase_requests'
        )
      ).toEqual([
        {
          needed_by_utc: T0 + 9 * DAY,
          note: 'baru',
          estimated_total: '3501.0000',
          created_at: T0,
          updated_at: T0 + 100,
        },
      ])
      const audit = await auditRows('purchase_request')
      // TS quirk: `before` re-reads the lines after the change, so it holds
      // the old header with the NEW lines.
      expect(audit[1]).toEqual({
        actor: staffId,
        entityId: r.id,
        action: 'update',
        before: { ...after, neededByUtc: T0 + DAY, note: 'lama', estimatedTotal: '19974.1356' },
        after,
        ts: T0 + 100,
      })
    })

    it('clears the note and the date when they are left out', async () => {
      const r = await create({ neededByUtc: T0 + DAY, note: 'lama' })
      const res = await call('purchaseRequests:update', { id: r.id, lines: LINES }, STAFF_WINDOW)
      expect(res.request).toMatchObject({
        neededByUtc: null,
        note: null,
        estimatedTotal: '19974.1356',
      })
    })

    it('lets an administrator change a staff request', async () => {
      const r = await create()
      const res = await call('purchaseRequests:update', {
        id: r.id,
        lines: [{ itemId: 'i3', qty: '1' }],
      })
      expect(res.request).toMatchObject({ requestedByUserId: staffId, estimatedTotal: '0.0000' })
      expect((await auditRows('purchase_request'))[1]?.actor).toBe(rootId)
    })

    it('refuses a request that is not a draft or not there', async () => {
      const submitted = await at('submitted')
      const approved = await at('approved')
      const rejected = await at('rejected')
      const ordered = await at('ordered')
      const cancelled = await at('cancelled')
      const deleted = await create()
      await call('purchaseRequests:delete', { id: deleted.id }, STAFF_WINDOW)
      const before = await snapshot()
      for (const r of [submitted, approved, rejected, ordered, cancelled]) {
        expect(
          await failure('purchaseRequests:update', { id: r.id, lines: LINES }, STAFF_WINDOW)
        ).toEqual({
          kind: 'failure',
          message: `not_draft: request is ${r.status}`,
        })
      }
      for (const id of ['ghost', deleted.id]) {
        expect(
          await failure('purchaseRequests:update', { id, lines: LINES }, STAFF_WINDOW)
        ).toEqual({
          kind: 'failure',
          message: `purchase_request_not_found: ${id}`,
        })
      }
      expect(await snapshot()).toEqual(before)
    })

    it('rolls back the old lines when a new line is bad', async () => {
      const r = await create()
      const before = await snapshot()
      expect(
        await failure(
          'purchaseRequests:update',
          {
            id: r.id,
            note: 'x',
            lines: [
              { itemId: 'i1', qty: '1' },
              { itemId: 'ghost', qty: '1' },
            ],
          },
          STAFF_WINDOW
        )
      ).toEqual({ kind: 'failure', message: 'item_not_found: ghost' })
      expect(await snapshot()).toEqual(before)
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('purchaseRequests:update', [
        { lines: LINES },
        { id: '', lines: LINES },
        { id: 'x' },
        { id: 'x', lines: [] },
        { id: 'x', lines: [{ itemId: 'i1', qty: 'abc' }] },
        { id: 'x', lines: LINES, note: 'n'.repeat(501) },
        { id: 'x', lines: LINES, neededByUtc: -5 },
      ])
    })
  })

  // ── purchaseRequests:delete ──────────────────────────────────────────────

  describe('purchaseRequests:delete', () => {
    it('soft-deletes a draft and audits it', async () => {
      const r = await create()
      await backend.setNow(T0 + 50)
      const res = await call('purchaseRequests:delete', { id: r.id }, STAFF_WINDOW)
      expect(res).toEqual({ ok: true })
      expect(Object.keys(res)).toEqual(['ok'])
      expect(
        await backend.sql('SELECT status, deleted_at, updated_at FROM purchase_requests')
      ).toEqual([{ status: 'draft', deleted_at: T0 + 50, updated_at: T0 + 50 }])
      expect(await count('purchase_request_lines')).toBe(3)
      expect((await auditRows('purchase_request'))[1]).toEqual({
        actor: staffId,
        entityId: r.id,
        action: 'delete',
        before: r,
        after: null,
        ts: T0 + 50,
      })
      // The number stays used.
      expect((await create()).documentNumber).toBe('PR-002/2027')
    })

    it('refuses a request that is not a draft or not there', async () => {
      const submitted = await at('submitted')
      const cancelled = await at('cancelled')
      const before = await snapshot()
      for (const r of [submitted, cancelled]) {
        expect(await failure('purchaseRequests:delete', { id: r.id }, STAFF_WINDOW)).toEqual({
          kind: 'failure',
          message: `not_draft: request is ${r.status}`,
        })
      }
      expect(await failure('purchaseRequests:delete', { id: 'ghost' }, STAFF_WINDOW)).toEqual({
        kind: 'failure',
        message: 'purchase_request_not_found: ghost',
      })
      expect(await snapshot()).toEqual(before)
      await expectInvalid('purchaseRequests:delete', [{}, { id: '' }, { id: 1 }])
    })
  })

  // ── ownership ────────────────────────────────────────────────────────────

  describe('ownership', () => {
    const changes = (id: string): Array<[string, Record<string, unknown>]> => [
      ['purchaseRequests:update', { id, lines: [{ itemId: 'i3', qty: '1' }] }],
      ['purchaseRequests:delete', { id }],
      ['purchaseRequests:submit', { id }],
      ['purchaseRequests:cancel', { id }],
    ]

    it("another staff user may not change a staff user's request", async () => {
      const r = await create()
      const before = await snapshot()
      for (const [channel, payload] of changes(r.id)) {
        const res = await call(channel, payload, CLERK_WINDOW)
        expect(res, channel).toEqual(forbidden())
        expect(Object.keys(res)).toEqual(['ok', 'code', 'message'])
      }
      expect(await snapshot()).toEqual(before)
    })

    it("a staff user may not change an administrator's request", async () => {
      const r = await create({}, ADMIN_WINDOW)
      const before = await snapshot()
      for (const [channel, payload] of changes(r.id)) {
        expect(await call(channel, payload, STAFF_WINDOW), channel).toEqual(forbidden())
      }
      expect(await snapshot()).toEqual(before)
    })

    it('a request without a requester belongs to administrators only', async () => {
      await backend.exec(
        "INSERT INTO purchase_requests (id, status, requested_by_user_id, created_at, updated_at) VALUES ('legacy', 'draft', NULL, ?, ?)",
        [T0, T0]
      )
      await backend.exec(
        "INSERT INTO purchase_request_lines (id, purchase_request_id, item_id, qty, est_unit_cost, sort_order) VALUES ('ll', 'legacy', 'i3', '1.0000', '5.0000', 0)"
      )
      const before = await snapshot()
      for (const [channel, payload] of changes('legacy')) {
        expect(await call(channel, payload, STAFF_WINDOW), channel).toEqual(forbidden())
      }
      expect(await snapshot()).toEqual(before)
      const res = await call('purchaseRequests:submit', { id: 'legacy' })
      expect(res.request).toMatchObject({
        status: 'submitted',
        requestedByUserId: null,
        estimatedTotal: '0',
      })
    })

    it('checks ownership after existence and before the status', async () => {
      const submitted = await at('submitted')
      const ordered = await at('ordered')
      const before = await snapshot()
      for (const r of [submitted, ordered]) {
        for (const [channel, payload] of changes(r.id)) {
          expect(await call(channel, payload, CLERK_WINDOW), `${channel} ${r.status}`).toEqual(
            forbidden()
          )
        }
      }
      for (const [channel, payload] of changes('ghost')) {
        expect(await failure(channel, payload, CLERK_WINDOW), channel).toEqual({
          kind: 'failure',
          message: 'purchase_request_not_found: ghost',
        })
      }
      expect(await snapshot()).toEqual(before)
    })

    it('the requester and an administrator may change it', async () => {
      const own = await create({}, CLERK_WINDOW)
      expect((await step('purchaseRequests:submit', { id: own.id }, CLERK_WINDOW)).status).toBe(
        'submitted'
      )
      expect((await step('purchaseRequests:cancel', { id: own.id }, CLERK_WINDOW)).status).toBe(
        'cancelled'
      )
      const staffs = await create()
      expect((await step('purchaseRequests:submit', { id: staffs.id }, ADMIN_WINDOW)).status).toBe(
        'submitted'
      )
      expect((await step('purchaseRequests:cancel', { id: staffs.id }, ADMIN_WINDOW)).status).toBe(
        'cancelled'
      )
      const third = await create()
      expect(await call('purchaseRequests:delete', { id: third.id }, ADMIN_WINDOW)).toEqual({
        ok: true,
      })
    })

    it('anyone signed in may order an approved request (no owner check)', async () => {
      const r = await at('approved')
      // TS quirk: purchaseRequests:order has no ownership check.
      const res = await call('purchaseRequests:order', { id: r.id, supplierId: 's1' }, CLERK_WINDOW)
      expect(res).toEqual({ ok: true, purchaseOrderId: expect.stringMatching(NANOID) })
      expect(await backend.sql('SELECT created_by_user_id FROM purchase_orders')).toEqual([
        { created_by_user_id: clerkId },
      ])
    })

    it('approve and reject are for administrators only', async () => {
      const r = await at('submitted')
      const before = await snapshot()
      for (const channel of ['purchaseRequests:approve', 'purchaseRequests:reject']) {
        for (const sender of [STAFF_WINDOW, CLERK_WINDOW]) {
          expect(await call(channel, { id: r.id }, sender)).toEqual({
            ok: false,
            code: 'FORBIDDEN',
            reason: 'FORBIDDEN',
            message: `Administrator role required for "${channel}"`,
          })
        }
      }
      expect(await snapshot()).toEqual(before)
    })
  })

  // ── purchaseRequests:submit ──────────────────────────────────────────────

  describe('purchaseRequests:submit', () => {
    it('sends a draft for approval when no limit is set', async () => {
      const r = await create()
      await backend.setNow(T0 + 60)
      const res = await call('purchaseRequests:submit', { id: r.id }, STAFF_WINDOW)
      const after = request(r.id, { status: 'submitted', lines: r.lines })
      expect(res).toEqual({ ok: true, request: after })
      expect(Object.keys(res)).toEqual(['ok', 'request'])
      expect(
        await backend.sql(
          'SELECT status, decided_by_user_id, decided_at_utc, decision_note, updated_at FROM purchase_requests'
        )
      ).toEqual([
        {
          status: 'submitted',
          decided_by_user_id: null,
          decided_at_utc: null,
          decision_note: null,
          updated_at: T0 + 60,
        },
      ])
      expect((await auditRows('purchase_request'))[1]).toEqual({
        actor: staffId,
        entityId: r.id,
        action: 'update',
        before: r,
        after,
        ts: T0 + 60,
      })
    })

    it('approves at once at or below the limit, and asks above it', async () => {
      await call('purchaseRequests:setConfig', { autoApproveLimit: '19974.1356' })
      const r = await create()
      await backend.setNow(T0 + 60)
      const res = await call('purchaseRequests:submit', { id: r.id }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        request: request(r.id, {
          status: 'approved',
          decidedAtUtc: T0 + 60,
          decisionNote: 'auto',
          lines: r.lines,
        }),
      })
      expect(
        await backend.sql(
          'SELECT status, decided_by_user_id, decided_at_utc, decision_note, updated_at FROM purchase_requests'
        )
      ).toEqual([
        {
          status: 'approved',
          decided_by_user_id: null,
          decided_at_utc: T0 + 60,
          decision_note: 'auto',
          updated_at: T0 + 60,
        },
      ])
      // TS quirk: the auto-approval writes no audit row of its own; the
      // only row says 'submitted'.
      const audit = await auditRows('purchase_request')
      expect(audit.map((a) => [a.action, a.after?.status])).toEqual([
        ['create', 'draft'],
        ['update', 'submitted'],
      ])

      await call('purchaseRequests:setConfig', { autoApproveLimit: '19974.1355' })
      const above = await create()
      expect((await step('purchaseRequests:submit', { id: above.id }, STAFF_WINDOW)).status).toBe(
        'submitted'
      )
      await call('purchaseRequests:setConfig', { autoApproveLimit: '0' })
      const free = await create({ lines: [{ itemId: 'i3', qty: '1' }] })
      expect((await step('purchaseRequests:submit', { id: free.id }, STAFF_WINDOW)).status).toBe(
        'approved'
      )
    })

    it('ignores a blank stored limit', async () => {
      await backend.exec('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)', [
        LIMIT_KEY,
        '   ',
        T0,
      ])
      const r = await create({ lines: [{ itemId: 'i3', qty: '1' }] })
      expect((await step('purchaseRequests:submit', { id: r.id }, STAFF_WINDOW)).status).toBe(
        'submitted'
      )
    })

    it('refuses a request that is not a draft or not there', async () => {
      const submitted = await at('submitted')
      const approved = await at('approved')
      const cancelled = await at('cancelled')
      const before = await snapshot()
      for (const r of [submitted, approved, cancelled]) {
        expect(await failure('purchaseRequests:submit', { id: r.id }, STAFF_WINDOW)).toEqual({
          kind: 'failure',
          message: `invalid_status_transition: ${r.status} → submitted`,
        })
      }
      expect(await failure('purchaseRequests:submit', { id: 'ghost' }, STAFF_WINDOW)).toEqual({
        kind: 'failure',
        message: 'purchase_request_not_found: ghost',
      })
      expect(await snapshot()).toEqual(before)
      await expectInvalid('purchaseRequests:submit', [{}, { id: '' }, { id: 2 }])
    })
  })

  // ── purchaseRequests:approve / reject ────────────────────────────────────

  describe('purchaseRequests:approve and reject', () => {
    for (const [channel, status] of [
      ['purchaseRequests:approve', 'approved'],
      ['purchaseRequests:reject', 'rejected'],
    ] as const) {
      it(`${channel} decides a submitted request`, async () => {
        const r = await at('submitted')
        await backend.setNow(T0 + 70)
        const res = await call(channel, { id: r.id, note: 'Sesuai anggaran' })
        const after = request(r.id, {
          status,
          decidedByName: 'root',
          decidedAtUtc: T0 + 70,
          decisionNote: 'Sesuai anggaran',
          lines: r.lines,
        })
        expect(res).toEqual({ ok: true, request: after })
        expect(Object.keys(res.request as object)).toEqual(REQUEST_KEYS)
        expect(
          await backend.sql(
            'SELECT status, decided_by_user_id, decided_at_utc, decision_note, updated_at FROM purchase_requests'
          )
        ).toEqual([
          {
            status,
            decided_by_user_id: rootId,
            decided_at_utc: T0 + 70,
            decision_note: 'Sesuai anggaran',
            updated_at: T0 + 70,
          },
        ])
        const audit = await auditRows('purchase_request')
        expect(audit[audit.length - 1]).toEqual({
          actor: rootId,
          entityId: r.id,
          action: 'update',
          before: r,
          after,
          ts: T0 + 70,
        })
      })

      it(`${channel} stores a missing or null note as null, also on the admin's own request`, async () => {
        const a = await at('submitted', ADMIN_WINDOW)
        expect((await step(channel, { id: a.id })).decisionNote).toBe(null)
        const b = await at('submitted')
        expect((await step(channel, { id: b.id, note: null })).decisionNote).toBe(null)
      })

      it(`${channel} refuses a request that is not submitted or not there`, async () => {
        const draft = await at('draft')
        const approved = await at('approved')
        const rejected = await at('rejected')
        const ordered = await at('ordered')
        const cancelled = await at('cancelled')
        const before = await snapshot()
        for (const r of [draft, approved, rejected, ordered, cancelled]) {
          expect(await failure(channel, { id: r.id })).toEqual({
            kind: 'failure',
            message: `invalid_status_transition: ${r.status} → ${status}`,
          })
        }
        expect(await failure(channel, { id: 'ghost' })).toEqual({
          kind: 'failure',
          message: 'purchase_request_not_found: ghost',
        })
        expect(await snapshot()).toEqual(before)
      })

      it(`${channel} rejects malformed requests`, async () => {
        await expectInvalid(channel, [
          {},
          { id: '' },
          { id: 'x', note: 'n'.repeat(301) },
          { id: 'x', note: 5 },
        ])
        // 300 characters pass validation and reach the service.
        expect(await failure(channel, { id: 'x', note: 'n'.repeat(300) })).toEqual({
          kind: 'failure',
          message: 'purchase_request_not_found: x',
        })
      })
    }
  })

  // ── purchaseRequests:cancel ──────────────────────────────────────────────

  describe('purchaseRequests:cancel', () => {
    it('cancels a draft, submitted or approved request', async () => {
      for (const status of ['draft', 'submitted', 'approved']) {
        const r = await at(status)
        await backend.setNow(T0 + 80)
        const res = await call('purchaseRequests:cancel', { id: r.id }, STAFF_WINDOW)
        const after = { ...r, status: 'cancelled' }
        expect(res, status).toEqual({ ok: true, request: after })
        const audit = await auditRows('purchase_request')
        expect(audit[audit.length - 1]).toEqual({
          actor: staffId,
          entityId: r.id,
          action: 'update',
          before: r,
          after,
          ts: T0 + 80,
        })
        await backend.setNow(T0)
      }
      expect(
        await backend.sql('SELECT status, updated_at FROM purchase_requests ORDER BY rowid')
      ).toEqual([
        { status: 'cancelled', updated_at: T0 + 80 },
        { status: 'cancelled', updated_at: T0 + 80 },
        { status: 'cancelled', updated_at: T0 + 80 },
      ])
    })

    it('refuses a rejected, ordered, cancelled or unknown request', async () => {
      const rejected = await at('rejected')
      const ordered = await at('ordered')
      const cancelled = await at('cancelled')
      const before = await snapshot()
      for (const r of [rejected, ordered, cancelled]) {
        expect(await failure('purchaseRequests:cancel', { id: r.id }, STAFF_WINDOW)).toEqual({
          kind: 'failure',
          message: `invalid_status_transition: ${r.status} → cancelled`,
        })
      }
      expect(await failure('purchaseRequests:cancel', { id: 'ghost' }, STAFF_WINDOW)).toEqual({
        kind: 'failure',
        message: 'purchase_request_not_found: ghost',
      })
      expect(await snapshot()).toEqual(before)
      await expectInvalid('purchaseRequests:cancel', [{}, { id: '' }, { id: [] }])
    })
  })

  // ── purchaseRequests:order ───────────────────────────────────────────────

  describe('purchaseRequests:order', () => {
    it('turns an approved request into a draft PO at the estimates with PPN 11 %', async () => {
      const r = await at('approved')
      await backend.setNow(T0 + 90)
      const res = await call('purchaseRequests:order', { id: r.id, supplierId: 's1' }, STAFF_WINDOW)
      const poId = res.purchaseOrderId as string
      expect(poId).toMatch(NANOID)
      expect(res).toEqual({ ok: true, purchaseOrderId: poId })
      expect(Object.keys(res)).toEqual(['ok', 'purchaseOrderId'])
      expect(
        await backend.sql(
          `SELECT id, document_number, supplier_id, currency_code, fx_rate_locked_at, subtotal, tax_amount, total, status,
             issued_at_utc, created_by_user_id, created_at, updated_at, deleted_at FROM purchase_orders`
        )
      ).toEqual([
        {
          id: poId,
          document_number: 'PO-001/2027',
          supplier_id: 's1',
          currency_code: 'IDR',
          fx_rate_locked_at: null,
          subtotal: '19974.1356',
          tax_amount: '2197.0000',
          total: '22171.1356',
          status: 'draft',
          issued_at_utc: T0 + 90,
          created_by_user_id: staffId,
          created_at: T0 + 90,
          updated_at: T0 + 90,
          deleted_at: null,
        },
      ])
      expect(
        await backend.sql(
          'SELECT item_id, description, qty, unit_price, tax_rate, line_total, sort_order FROM purchase_order_lines ORDER BY sort_order'
        )
      ).toEqual([
        {
          item_id: 'i1',
          description: 'Kertas',
          qty: '10.0000',
          unit_price: '1500.5000',
          tax_rate: '11',
          line_total: '16655.0000',
          sort_order: 0,
        },
        {
          item_id: 'i2',
          description: 'Tinta: warna hitam',
          qty: '2.0000',
          unit_price: '1234.5678',
          tax_rate: '11',
          line_total: '2740.1356',
          sort_order: 1,
        },
        {
          item_id: 'i3',
          description: 'Map',
          qty: '1.0000',
          unit_price: '2500.0000',
          tax_rate: '11',
          line_total: '2776.0000',
          sort_order: 2,
        },
      ])
      expect(
        await backend.sql('SELECT status, purchase_order_id, updated_at FROM purchase_requests')
      ).toEqual([{ status: 'ordered', purchase_order_id: poId, updated_at: T0 + 90 }])
      const audit = await auditRows('purchase_request')
      expect(audit[audit.length - 1]).toEqual({
        actor: staffId,
        entityId: r.id,
        action: 'update',
        before: null,
        after: { status: 'ordered', purchaseOrderId: poId },
        ts: T0 + 90,
      })
      expect(await auditRows('purchase_order')).toEqual([
        expect.objectContaining({ actor: staffId, entityId: poId, action: 'create', before: null }),
      ])
      expect(await get(r.id)).toEqual({
        ...r,
        status: 'ordered',
        purchaseOrderId: poId,
        purchaseOrderNumber: 'PO-001/2027',
      })
    })

    it('orders from a foreign-currency supplier in its currency without tax', async () => {
      await backend.exec(
        "INSERT INTO suppliers (id, code, name, default_currency, created_at, updated_at) VALUES ('s-usd', 'SUP-002', 'Acme', 'USD', ?, ?)",
        [T0, T0]
      )
      const r = await at('approved')
      const res = await call(
        'purchaseRequests:order',
        { id: r.id, supplierId: 's-usd' },
        STAFF_WINDOW
      )
      // TS quirk: the rupiah estimates become USD unit prices as they are.
      expect(
        await backend.sql(
          'SELECT currency_code, subtotal, tax_amount, total FROM purchase_orders WHERE id = ?',
          [res.purchaseOrderId]
        )
      ).toEqual([
        { currency_code: 'USD', subtotal: '19974.1356', tax_amount: '0.0000', total: '19974.1356' },
      ])
      expect(
        await backend.sql(
          'SELECT tax_rate, unit_price FROM purchase_order_lines ORDER BY sort_order'
        )
      ).toEqual([
        { tax_rate: '0', unit_price: '1500.5000' },
        { tax_rate: '0', unit_price: '1234.5678' },
        { tax_rate: '0', unit_price: '2500.0000' },
      ])
    })

    it('refuses a request that is not approved, an unknown supplier or a retired item', async () => {
      const draft = await at('draft')
      const submitted = await at('submitted')
      const ordered = await at('ordered')
      const cancelled = await at('cancelled')
      const approved = await at('approved')
      await insertSupplier(backend, { id: 's-gone', code: 'SUP-009', name: 'Tutup', at: T0 })
      await backend.exec("UPDATE suppliers SET deleted_at = ? WHERE id = 's-gone'", [T0])
      const before = await snapshot()
      for (const r of [draft, submitted, ordered, cancelled]) {
        expect(await failure('purchaseRequests:order', { id: r.id, supplierId: 's1' })).toEqual({
          kind: 'failure',
          message: `invalid_status_transition: ${r.status} → ordered`,
        })
      }
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ id: 'ghost', supplierId: 's1' }, 'purchase_request_not_found: ghost'],
        // The status is checked before the supplier.
        [{ id: draft.id, supplierId: 'nobody' }, 'invalid_status_transition: draft → ordered'],
        [{ id: approved.id, supplierId: 'nobody' }, 'supplier_not_found: nobody'],
        [{ id: approved.id, supplierId: 's-gone' }, 'supplier_not_found: s-gone'],
      ]
      for (const [payload, message] of cases) {
        expect(await failure('purchaseRequests:order', payload), message).toEqual({
          kind: 'failure',
          message,
        })
      }
      await backend.exec("UPDATE items SET is_active = 0 WHERE id = 'i2'")
      const beforeItem = await snapshot()
      expect(
        await failure('purchaseRequests:order', { id: approved.id, supplierId: 's1' })
      ).toEqual({
        kind: 'failure',
        message: 'item_inactive: i2',
      })
      expect(await snapshot()).toEqual(beforeItem)
      expect(beforeItem.orders).toBe(before.orders)
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('purchaseRequests:order', [
        {},
        { id: 'x' },
        { supplierId: 's1' },
        { id: '', supplierId: 's1' },
        { id: 'x', supplierId: '' },
        { id: 'x', supplierId: 1 },
      ])
    })
  })

  // ── purchaseRequests:getConfig / setConfig ───────────────────────────────

  describe('purchaseRequests:getConfig and setConfig', () => {
    it('starts without a limit and stores, keeps and clears one', async () => {
      const res = await call('purchaseRequests:getConfig', {}, STAFF_WINDOW)
      expect(res).toEqual({ ok: true, autoApproveLimit: null })
      expect(Object.keys(res)).toEqual(['ok', 'autoApproveLimit'])

      await backend.setNow(T0 + 5)
      const set = await call('purchaseRequests:setConfig', { autoApproveLimit: '500000.50' })
      expect(set).toEqual({ ok: true })
      expect(
        await backend.sql('SELECT key, value, updated_at, updated_by_user_id FROM settings')
      ).toEqual([
        { key: LIMIT_KEY, value: '500000.50', updated_at: T0 + 5, updated_by_user_id: rootId },
      ])
      expect(await call('purchaseRequests:getConfig', {}, STAFF_WINDOW)).toEqual({
        ok: true,
        autoApproveLimit: '500000.50',
      })
      // The same value again changes nothing and writes no audit row.
      await backend.setNow(T0 + 6)
      expect(await call('purchaseRequests:setConfig', { autoApproveLimit: '500000.50' })).toEqual({
        ok: true,
      })
      await backend.setNow(T0 + 7)
      expect(await call('purchaseRequests:setConfig', { autoApproveLimit: null })).toEqual({
        ok: true,
      })
      expect(await backend.sql('SELECT value, updated_at FROM settings')).toEqual([
        { value: null, updated_at: T0 + 7 },
      ])
      expect(await call('purchaseRequests:getConfig', {})).toEqual({
        ok: true,
        autoApproveLimit: null,
      })
      expect(await auditRows('settings')).toEqual([
        {
          actor: rootId,
          entityId: LIMIT_KEY,
          action: 'update',
          before: { value: null },
          after: { value: '500000.50' },
          ts: T0 + 5,
        },
        {
          actor: rootId,
          entityId: LIMIT_KEY,
          action: 'update',
          before: { value: '500000.50' },
          after: { value: null },
          ts: T0 + 7,
        },
      ])
    })

    it('clearing an unset limit writes nothing', async () => {
      const audit = await count('audit_log')
      expect(await call('purchaseRequests:setConfig', { autoApproveLimit: null })).toEqual({
        ok: true,
      })
      expect(await count('settings')).toBe(0)
      expect(await count('audit_log')).toBe(audit)
    })

    it('reads a blank stored value as no limit and trims it', async () => {
      await backend.exec('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)', [
        LIMIT_KEY,
        '',
        T0,
      ])
      expect(await call('purchaseRequests:getConfig', {})).toEqual({
        ok: true,
        autoApproveLimit: null,
      })
      await backend.exec('UPDATE settings SET value = ? WHERE key = ?', [' 750 ', LIMIT_KEY])
      expect(await call('purchaseRequests:getConfig', {})).toEqual({
        ok: true,
        autoApproveLimit: '750',
      })
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('purchaseRequests:setConfig', [
        {},
        { autoApproveLimit: '' },
        { autoApproveLimit: '-1' },
        { autoApproveLimit: 'abc' },
        { autoApproveLimit: '1.' },
        { autoApproveLimit: 100 },
      ])
      expect(await count('settings')).toBe(0)
    })
  })

  // ── access ───────────────────────────────────────────────────────────────

  describe('access', () => {
    const payloads: Record<(typeof CHANNELS)[number], unknown> = {
      'purchaseRequests:list': {},
      'purchaseRequests:create': { lines: [{ itemId: 'i1', qty: '1' }] },
      'purchaseRequests:update': { id: 'x', lines: [{ itemId: 'i1', qty: '1' }] },
      'purchaseRequests:delete': { id: 'x' },
      'purchaseRequests:submit': { id: 'x' },
      'purchaseRequests:approve': { id: 'x' },
      'purchaseRequests:reject': { id: 'x' },
      'purchaseRequests:cancel': { id: 'x' },
      'purchaseRequests:order': { id: 'x', supplierId: 's1' },
      'purchaseRequests:getConfig': {},
      'purchaseRequests:setConfig': { autoApproveLimit: '1' },
    }

    it('every channel needs a signed-in window', async () => {
      for (const channel of CHANNELS) {
        expect(await call(channel, payloads[channel], GUEST_WINDOW), channel).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
          reason: 'UNAUTHENTICATED',
          message: `Sign in required for "${channel}"`,
        })
      }
      expect(await count('purchase_requests')).toBe(0)
    })

    it('setConfig is for administrators only', async () => {
      expect(
        await call('purchaseRequests:setConfig', { autoApproveLimit: '1' }, STAFF_WINDOW)
      ).toEqual({
        ok: false,
        code: 'FORBIDDEN',
        reason: 'FORBIDDEN',
        message: 'Administrator role required for "purchaseRequests:setConfig"',
      })
      expect(await count('settings')).toBe(0)
    })

    it('every channel passes the guard; the role check still applies', async () => {
      const r = await create()
      expect(guard(await call('purchaseRequests:approve', { id: r.id }, STAFF_WINDOW))).toEqual({
        ok: false,
        code: 'FORBIDDEN',
      })
      expect((await call('purchaseRequests:submit', { id: r.id }, STAFF_WINDOW)).ok).toBe(true)
      for (const channel of CHANNELS) {
        // A thrown handler error (kind 'failure') also means the guard let it through.
        const out = await invokeOutcome(backend, channel, payloads[channel], ADMIN_WINDOW)
        const code = out.kind === 'envelope' ? out.value.code : undefined
        expect(['FORBIDDEN', 'UNAUTHENTICATED'], channel).not.toContain(code)
      }
    })
  })
})
