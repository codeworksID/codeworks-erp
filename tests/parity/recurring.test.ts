/**
 * Parity — recurring invoices (recurring:*).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Covered:
 *   - recurring:create / update / delete: the template shape, lines kept as
 *     sent, validation order (customer, items, totals, dates), the
 *     RECURRING_NOT_FOUND / RECURRING_INVALID_INPUT envelopes, audit rows;
 *   - recurring:list: next run date order, customer filter;
 *   - recurring:runDue: draft invoices dated at local midnight of each
 *     run date, monthly day clamping (and its drift), weekly steps, end
 *     dates, the 24-occurrence catch-up cap, per-template errors that leave
 *     the schedule alone, FX locking and PPN rounding, the default "today"
 *     (local date of the frozen clock), audit rows;
 *   - request validation and the IPC guard (signed-in only).
 *
 * Every local-time value (run-date midnights, the default today) is
 * computed in the test from local time, so the file passes in any zone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ADMIN_WINDOW,
  DAY,
  insertCustomer,
  invokeOutcome,
  STAFF_WINDOW,
  signInBoth,
} from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'

vi.mock('electron', async () => {
  const { electronMock } = await import('./electron-mock')
  const { tmpdir: tmp } = await import('node:os')
  const { join: j } = await import('node:path')
  const dir = j(tmp(), 'erp-parity-ts-recurring')
  return { ...electronMock, app: { ...electronMock.app, getPath: () => dir } }
})

const NANOID = /^[A-Za-z0-9_-]{21}$/
const GUEST_WINDOW = 3

const C1 = 'cust-1'
const C2 = 'cust-2'
const CX = 'cust-gone'
const IT_A = 'it-a'
const IT_B = 'it-b'
const OFF = 'it-off'

const TEMPLATE_KEYS = [
  'id',
  'customerId',
  'customerName',
  'currencyCode',
  'lines',
  'interval',
  'nextRunDate',
  'endDate',
  'isActive',
  'lastInvoiceId',
  'createdAt',
  'updatedAt',
]

function guard(res: Envelope): { ok: unknown; code: unknown } {
  return { ok: res.ok, code: res.code }
}

/** Unix seconds of local midnight of 'YYYY-MM-DD' (the invoice date of a run). */
function localMidnight(date: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  return Math.floor(new Date(y, m - 1, d).getTime() / 1000)
}

function localDate(sec: number): string {
  const d = new Date(sec * 1000)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

describe.each(BACKENDS)('recurring ($name backend)', (backend) => {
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

  async function count(table: string, where = '1 = 1'): Promise<number> {
    const rows = await backend.sql<{ n: number }>(
      `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`
    )
    return rows[0]?.n ?? -1
  }

  async function seed(): Promise<void> {
    const at = T0 - 30 * DAY
    await insertCustomer(backend, { id: C1, code: 'C-001', name: 'Toko Maju', at })
    await backend.exec('UPDATE customers SET payment_terms_days = 7 WHERE id = ?', [C1])
    await insertCustomer(backend, { id: C2, code: 'C-002', name: 'CV Sentosa', at })
    await insertCustomer(backend, { id: CX, code: 'C-003', name: 'Arsip', at })
    const item = async (id: string, sku: string, name: string, active = 1) =>
      backend.exec(
        `INSERT INTO items (id, sku, name, uom, sell_price, is_active, created_at, updated_at)
         VALUES (?, ?, ?, 'bln', '0', ?, ?, ?)`,
        [id, sku, name, active, at, at]
      )
    await item(IT_A, 'SEWA-01', 'Sewa gudang')
    await item(IT_B, 'JASA-01', 'Jasa kebersihan')
    await item(OFF, 'OLD-01', 'Nonaktif', 0)
  }

  const LINES = [
    { itemId: IT_A, qty: '1', unitPrice: '1500000.99', taxRate: '11' },
    { itemId: IT_B, qty: '2.5', unitPrice: '100000' },
  ]

  function payload(extra: Record<string, unknown> = {}) {
    return {
      customerId: C1,
      currencyCode: 'IDR',
      lines: LINES,
      interval: 'monthly',
      nextRunDate: '2027-01-31',
      ...extra,
    }
  }

  async function create(extra: Record<string, unknown> = {}, sender = ADMIN_WINDOW) {
    const res = await call('recurring:create', payload(extra), sender)
    if (res.ok !== true) throw new Error(`create failed: ${JSON.stringify(res)}`)
    return res.template as Record<string, unknown> & { id: string }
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
      templates: await backend.sql('SELECT * FROM recurring_invoices ORDER BY rowid'),
      invoices: await count('sales_invoices'),
      lines: await count('sales_invoice_lines'),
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

  /** A template row inserted directly (schedules in the past, odd states). */
  async function rawTemplate(t: {
    id: string
    customerId?: string
    currency?: string
    lines?: unknown[]
    interval: 'weekly' | 'monthly'
    next: string
    end?: string | null
    active?: boolean
  }): Promise<void> {
    await backend.exec(
      `INSERT INTO recurring_invoices (id, customer_id, currency_code, lines_json, interval, next_run_date, end_date,
         is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        t.id,
        t.customerId ?? C1,
        t.currency ?? 'IDR',
        JSON.stringify(t.lines ?? [{ itemId: IT_B, qty: '1', unitPrice: '1000' }]),
        t.interval,
        t.next,
        t.end ?? null,
        t.active === false ? 0 : 1,
        T0 - DAY,
        T0 - DAY,
      ]
    )
  }

  // ── recurring:create ─────────────────────────────────────────────────────

  describe('recurring:create', () => {
    it('stores a template with its lines as sent and audits it', async () => {
      const res = await call(
        'recurring:create',
        payload({ endDate: '2027-12-31', isActive: true }),
        STAFF_WINDOW
      )
      expect(res.ok).toBe(true)
      const t = res.template as Record<string, unknown>
      expect(t.id).toMatch(NANOID)
      const expected = {
        id: t.id,
        customerId: C1,
        customerName: 'Toko Maju',
        currencyCode: 'IDR',
        lines: LINES,
        interval: 'monthly',
        nextRunDate: '2027-01-31',
        endDate: '2027-12-31',
        isActive: true,
        lastInvoiceId: null,
        createdAt: T0,
        updatedAt: T0,
      }
      expect(res).toEqual({ ok: true, template: expected })
      expect(Object.keys(res)).toEqual(['ok', 'template'])
      expect(Object.keys(t)).toEqual(TEMPLATE_KEYS)
      expect(Object.keys((t.lines as Envelope[])[0] ?? {})).toEqual([
        'itemId',
        'qty',
        'unitPrice',
        'taxRate',
      ])
      expect(Object.keys((t.lines as Envelope[])[1] ?? {})).toEqual(['itemId', 'qty', 'unitPrice'])
      expect(await backend.sql('SELECT * FROM recurring_invoices')).toEqual([
        {
          id: t.id,
          customer_id: C1,
          currency_code: 'IDR',
          lines_json: JSON.stringify(LINES),
          interval: 'monthly',
          next_run_date: '2027-01-31',
          end_date: '2027-12-31',
          is_active: 1,
          last_invoice_id: null,
          created_by_user_id: staffId,
          created_at: T0,
          updated_at: T0,
        },
      ])
      expect(await auditRows('recurring_invoice')).toEqual([
        { actor: staffId, entityId: t.id, action: 'create', before: null, after: expected, ts: T0 },
      ])
      expect(await count('sales_invoices')).toBe(0)
    })

    it('defaults to active with no end date; an inactive one may be created', async () => {
      const a = await create()
      expect(a).toMatchObject({ endDate: null, isActive: true })
      const b = await create({
        isActive: false,
        endDate: null,
        interval: 'weekly',
        currencyCode: 'USD',
      })
      expect(b).toMatchObject({
        endDate: null,
        isActive: false,
        interval: 'weekly',
        currencyCode: 'USD',
      })
      // The end date may equal the first run date; a past date is allowed.
      expect(
        (
          await call(
            'recurring:create',
            payload({ nextRunDate: '2020-02-29', endDate: '2020-02-29' })
          )
        ).ok
      ).toBe(true)
    })

    it('answers RECURRING_INVALID_INPUT for each business error in check order, writing nothing', async () => {
      await backend.exec('UPDATE customers SET deleted_at = ? WHERE id = ?', [T0 - DAY, CX])
      const before = await snapshot()
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ customerId: 'nope', nextRunDate: '2027-02-30' }, 'customer_not_found: nope'],
        [{ customerId: CX }, `customer_not_found: ${CX}`],
        [
          { lines: [{ itemId: 'ghost', qty: '1', unitPrice: '1' }], nextRunDate: '2027-02-30' },
          'item_not_found: ghost',
        ],
        [{ lines: [...LINES, { itemId: OFF, qty: '1', unitPrice: '1' }] }, `item_inactive: ${OFF}`],
        [{ nextRunDate: '2027-02-29', endDate: '2027-13-01' }, 'invalid_next_run_date: 2027-02-29'],
        [{ nextRunDate: '2027-00-10' }, 'invalid_next_run_date: 2027-00-10'],
        [{ endDate: '2027-04-31' }, 'invalid_end_date: 2027-04-31'],
        [{ endDate: '2027-01-30' }, 'end_date_before_next_run_date'],
        [{ currencyCode: 'ZZZ' }, 'FOREIGN KEY constraint failed'],
      ]
      for (const [extra, message] of cases) {
        expect(await call('recurring:create', payload(extra)), message).toEqual({
          ok: false,
          code: 'RECURRING_INVALID_INPUT',
          message,
        })
      }
      expect(await snapshot()).toEqual(before)
    })

    it('rejects malformed payloads', async () => {
      const line = { itemId: IT_A, qty: '1', unitPrice: '1' }
      await expectInvalid('recurring:create', [
        null,
        {},
        payload({ customerId: '' }),
        payload({ customerId: undefined }),
        payload({ currencyCode: '' }),
        payload({ currencyCode: 5 }),
        payload({ lines: [] }),
        payload({ lines: Array.from({ length: 201 }, () => line) }),
        payload({ lines: [{ ...line, itemId: '' }] }),
        payload({ lines: [{ ...line, qty: '0' }] }),
        payload({ lines: [{ ...line, qty: '-1' }] }),
        payload({ lines: [{ ...line, qty: 'abc' }] }),
        payload({ lines: [{ ...line, qty: '1234567890123456' }] }),
        payload({ lines: [{ ...line, qty: '1.12345678901' }] }),
        payload({ lines: [{ ...line, unitPrice: '-1' }] }),
        payload({ lines: [{ ...line, unitPrice: 1 }] }),
        payload({ lines: [{ ...line, taxRate: '100.01' }] }),
        payload({ lines: [{ ...line, taxRate: '-1' }] }),
        payload({ interval: 'daily' }),
        payload({ interval: undefined }),
        payload({ nextRunDate: '2027-1-31' }),
        payload({ nextRunDate: '31-01-2027' }),
        payload({ nextRunDate: undefined }),
        payload({ endDate: '2027/12/31' }),
        payload({ endDate: 5 }),
        payload({ isActive: 'yes' }),
      ])
      // The edges of the line rules are accepted.
      expect(
        (
          await call(
            'recurring:create',
            payload({
              lines: [{ itemId: IT_A, qty: '0.0000000001', unitPrice: '0', taxRate: '100' }],
            })
          )
        ).ok
      ).toBe(true)
    })
  })

  // ── recurring:list ───────────────────────────────────────────────────────

  describe('recurring:list', () => {
    it('lists by next run date with an optional customer filter', async () => {
      expect(await call('recurring:list', {})).toEqual({ ok: true, templates: [] })
      const a = await create({ nextRunDate: '2027-03-01' })
      const b = await create({ nextRunDate: '2027-02-01', customerId: C2 })
      const c = await create({ nextRunDate: '2027-02-15', isActive: false })
      const res = await call('recurring:list', {}, STAFF_WINDOW)
      expect(Object.keys(res)).toEqual(['ok', 'templates'])
      expect(res).toEqual({ ok: true, templates: [b, c, a] })
      expect(await call('recurring:list', { customerId: C1 })).toEqual({
        ok: true,
        templates: [c, a],
      })
      expect(await call('recurring:list', { customerId: 'nobody' })).toEqual({
        ok: true,
        templates: [],
      })
      // A customer deleted later still shows by name.
      await backend.exec('UPDATE customers SET deleted_at = ? WHERE id = ?', [T0, C2])
      expect((await call('recurring:list', { customerId: C2 })).templates).toEqual([b])
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid('recurring:list', [null, { customerId: '' }, { customerId: 5 }])
    })
  })

  // ── recurring:update ─────────────────────────────────────────────────────

  describe('recurring:update', () => {
    it('merges the given fields, keeps the rest, and audits before and after', async () => {
      const t = await create({ endDate: '2027-12-31' })
      await backend.setNow(T0 + 60)
      const res = await call(
        'recurring:update',
        { id: t.id, interval: 'weekly', isActive: false, endDate: null },
        STAFF_WINDOW
      )
      const after = { ...t, interval: 'weekly', isActive: false, endDate: null, updatedAt: T0 + 60 }
      expect(res).toEqual({ ok: true, template: after })
      expect(Object.keys(res)).toEqual(['ok', 'template'])
      expect(Object.keys(res.template as Envelope)).toEqual(TEMPLATE_KEYS)
      expect(
        await backend.sql(
          'SELECT interval, end_date, is_active, created_by_user_id, updated_at FROM recurring_invoices'
        )
      ).toEqual([
        {
          interval: 'weekly',
          end_date: null,
          is_active: 0,
          created_by_user_id: rootId,
          updated_at: T0 + 60,
        },
      ])
      expect((await auditRows('recurring_invoice'))[1]).toEqual({
        actor: staffId,
        entityId: t.id,
        action: 'update',
        before: t,
        after,
        ts: T0 + 60,
      })
      await backend.setNow(T0 + 120)
      const lines = [{ itemId: IT_B, qty: '3', unitPrice: '5', taxRate: '0' }]
      expect(
        await call('recurring:update', {
          id: t.id,
          customerId: C2,
          currencyCode: 'USD',
          lines,
          nextRunDate: '2027-02-28',
          endDate: '2027-03-31',
        })
      ).toEqual({
        ok: true,
        template: {
          ...after,
          customerId: C2,
          customerName: 'CV Sentosa',
          currencyCode: 'USD',
          lines,
          nextRunDate: '2027-02-28',
          endDate: '2027-03-31',
          updatedAt: T0 + 120,
        },
      })
      // An empty update only bumps updated_at.
      await backend.setNow(T0 + 180)
      expect(((await call('recurring:update', { id: t.id })).template as Envelope).updatedAt).toBe(
        T0 + 180
      )
    })

    it('answers RECURRING_NOT_FOUND and RECURRING_INVALID_INPUT, changing nothing', async () => {
      const t = await create({ endDate: '2027-06-30' })
      await backend.exec('UPDATE customers SET deleted_at = ? WHERE id = ?', [T0 - DAY, CX])
      const before = await snapshot()
      expect(await call('recurring:update', { id: 'nope', interval: 'weekly' })).toEqual({
        ok: false,
        code: 'RECURRING_NOT_FOUND',
        message: 'recurring_not_found: nope',
      })
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ customerId: CX }, `customer_not_found: ${CX}`],
        [{ lines: [{ itemId: OFF, qty: '1', unitPrice: '1' }] }, `item_inactive: ${OFF}`],
        // The stored end date still applies to a new first run date.
        [{ nextRunDate: '2027-07-01' }, 'end_date_before_next_run_date'],
        [{ endDate: '2027-01-01' }, 'end_date_before_next_run_date'],
        [{ nextRunDate: '2027-06-31' }, 'invalid_next_run_date: 2027-06-31'],
        [{ currencyCode: 'ZZZ' }, 'FOREIGN KEY constraint failed'],
      ]
      for (const [extra, message] of cases) {
        expect(await call('recurring:update', { id: t.id, ...extra }), message).toEqual({
          ok: false,
          code: 'RECURRING_INVALID_INPUT',
          message,
        })
      }
      expect(await snapshot()).toEqual(before)
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid('recurring:update', [
        null,
        {},
        { id: '' },
        { id: 5 },
        { id: 'x', customerId: '' },
        { id: 'x', currencyCode: '' },
        { id: 'x', lines: [] },
        { id: 'x', lines: [{ itemId: IT_A, qty: '0', unitPrice: '1' }] },
        { id: 'x', interval: 'yearly' },
        { id: 'x', nextRunDate: '2027-01-1' },
        { id: 'x', nextRunDate: null },
        { id: 'x', endDate: 'never' },
        { id: 'x', isActive: null },
      ])
    })
  })

  // ── recurring:delete ─────────────────────────────────────────────────────

  describe('recurring:delete', () => {
    it('deletes a template, keeps its invoices, and audits the before shape', async () => {
      const t = await create({ nextRunDate: '2027-01-10' })
      await call('recurring:runDue', { today: '2027-01-10' })
      const before = (await call('recurring:list', {})).templates as Envelope[]
      await backend.setNow(T0 + 60)
      const res = await call('recurring:delete', { id: t.id }, STAFF_WINDOW)
      expect(res).toEqual({ ok: true })
      expect(Object.keys(res)).toEqual(['ok'])
      expect(await count('recurring_invoices')).toBe(0)
      expect(await count('sales_invoices')).toBe(1)
      expect((await auditRows('recurring_invoice')).at(-1)).toEqual({
        actor: staffId,
        entityId: t.id,
        action: 'delete',
        before: before[0],
        after: null,
        ts: T0 + 60,
      })
      const snap = await snapshot()
      expect(await call('recurring:delete', { id: t.id })).toEqual({
        ok: false,
        code: 'RECURRING_NOT_FOUND',
        message: `recurring_not_found: ${t.id}`,
      })
      expect(await snapshot()).toEqual(snap)
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid('recurring:delete', [null, {}, { id: '' }, { id: 5 }])
    })
  })

  // ── recurring:runDue ─────────────────────────────────────────────────────

  describe('recurring:runDue', () => {
    it('creates every due occurrence as a draft invoice dated at local midnight', async () => {
      const t = await create({ nextRunDate: '2027-01-31' })
      await backend.setNow(T0 + 60)
      const res = await call('recurring:runDue', { today: '2027-03-27' }, STAFF_WINDOW)
      expect(Object.keys(res)).toEqual(['ok', 'created', 'errors'])
      const created = res.created as Array<{ invoiceId: string }>
      expect(created).toHaveLength(2)
      for (const c of created) expect(c.invoiceId).toMatch(NANOID)
      const [first, second] = created.map((c) => c.invoiceId)
      expect(res).toEqual({
        ok: true,
        // Monthly keeps the day, clamped to the month end: 31 Jan → 28 Feb.
        created: [
          { templateId: t.id, invoiceId: first, runDate: '2027-01-31' },
          { templateId: t.id, invoiceId: second, runDate: '2027-02-28' },
        ],
        errors: [],
      })
      expect(Object.keys((res.created as Envelope[])[0] ?? {})).toEqual([
        'templateId',
        'invoiceId',
        'runDate',
      ])
      const jan = localMidnight('2027-01-31')
      const feb = localMidnight('2027-02-28')
      expect(
        await backend.sql(
          `SELECT id, document_number, customer_id, currency_code, fx_rate_locked, fx_rate_locked_at, subtotal,
                  tax_amount, total, status, issued_at_utc, due_at_utc, posted_at_utc, created_by_user_id, created_at
           FROM sales_invoices ORDER BY rowid`
        )
      ).toEqual(
        [
          [first, 'INV-001/2027', jan],
          [second, 'INV-002/2027', feb],
        ].map(([id, number, issued]) => ({
          id,
          document_number: number,
          customer_id: C1,
          currency_code: 'IDR',
          fx_rate_locked: '1',
          fx_rate_locked_at: null,
          // 1500000.99 + 250000; PPN 11 % of 1500000.99 = 165000.1089 → 165000 (down)
          subtotal: '1750000.9900',
          tax_amount: '165000.0000',
          total: '1915000.9900',
          status: 'draft',
          issued_at_utc: issued,
          due_at_utc: (issued as number) + 7 * DAY,
          posted_at_utc: null,
          created_by_user_id: staffId,
          created_at: T0 + 60,
        }))
      )
      expect(
        await backend.sql(
          'SELECT item_id, qty, unit_price, line_total, tax_rate FROM sales_invoice_lines WHERE sales_invoice_id = ? ORDER BY rowid',
          [first]
        )
      ).toEqual([
        {
          item_id: IT_A,
          qty: '1.0000',
          unit_price: '1500000.9900',
          line_total: '1665000.9900',
          tax_rate: '11',
        },
        {
          item_id: IT_B,
          qty: '2.5000',
          unit_price: '100000.0000',
          line_total: '250000.0000',
          tax_rate: '0',
        },
      ])
      // 28 Feb → 28 Mar (TS quirk: the clamped day sticks, the schedule drifts off the 31st).
      expect(
        await backend.sql(
          'SELECT next_run_date, last_invoice_id, is_active, updated_at FROM recurring_invoices'
        )
      ).toEqual([
        { next_run_date: '2027-03-28', last_invoice_id: second, is_active: 1, updated_at: T0 + 60 },
      ])
      const audit = await auditRows('recurring_invoice')
      expect(audit.at(-1)).toEqual({
        actor: staffId,
        entityId: t.id,
        action: 'update',
        before: null,
        after: {
          run: [
            { templateId: t.id, invoiceId: first, runDate: '2027-01-31' },
            { templateId: t.id, invoiceId: second, runDate: '2027-02-28' },
          ],
        },
        ts: T0 + 60,
      })
      expect(
        (await auditRows('sales_invoice')).map((a) => [a.actor, a.entityId, a.action])
      ).toEqual([
        [staffId, first, 'create'],
        [staffId, second, 'create'],
      ])
      // Nothing posts: drafts only.
      expect(await count('journal_entries')).toBe(0)
      // A second run the same day finds nothing due.
      const snap = await snapshot()
      expect(await call('recurring:runDue', { today: '2027-03-27' })).toEqual({
        ok: true,
        created: [],
        errors: [],
      })
      expect(await snapshot()).toEqual(snap)
    })

    it('runs templates in next-run order: weekly steps, end dates, inactive and future ones skipped', async () => {
      await rawTemplate({ id: 'w', interval: 'weekly', next: '2027-03-01', end: '2027-03-10' })
      await rawTemplate({ id: 'm', interval: 'monthly', next: '2027-02-15', customerId: C2 })
      await rawTemplate({ id: 'off', interval: 'weekly', next: '2027-01-01', active: false })
      await rawTemplate({ id: 'later', interval: 'weekly', next: '2027-03-16' })
      // Already past its end: switched off without an invoice and without an error.
      await rawTemplate({ id: 'ended', interval: 'monthly', next: '2027-03-05', end: '2027-03-01' })
      const res = await call('recurring:runDue', { today: '2027-03-15' })
      const created = res.created as Array<{
        templateId: string
        invoiceId: string
        runDate: string
      }>
      expect(created.map((c) => [c.templateId, c.runDate])).toEqual([
        ['m', '2027-02-15'],
        ['m', '2027-03-15'],
        ['w', '2027-03-01'],
        ['w', '2027-03-08'],
      ])
      expect(res.errors).toEqual([])
      expect(
        await backend.sql(
          'SELECT id, next_run_date, is_active, last_invoice_id FROM recurring_invoices ORDER BY id'
        )
      ).toEqual([
        { id: 'ended', next_run_date: '2027-03-05', is_active: 0, last_invoice_id: null },
        { id: 'later', next_run_date: '2027-03-16', is_active: 1, last_invoice_id: null },
        {
          id: 'm',
          next_run_date: '2027-04-15',
          is_active: 1,
          last_invoice_id: created[1]?.invoiceId,
        },
        { id: 'off', next_run_date: '2027-01-01', is_active: 0, last_invoice_id: null },
        // 15 Mar is past the end date: the template switches off with its last invoice.
        {
          id: 'w',
          next_run_date: '2027-03-15',
          is_active: 0,
          last_invoice_id: created[3]?.invoiceId,
        },
      ])
      expect(
        await backend.sql(
          'SELECT document_number, customer_id, issued_at_utc FROM sales_invoices ORDER BY rowid'
        )
      ).toEqual([
        {
          document_number: 'INV-001/2027',
          customer_id: C2,
          issued_at_utc: localMidnight('2027-02-15'),
        },
        {
          document_number: 'INV-002/2027',
          customer_id: C2,
          issued_at_utc: localMidnight('2027-03-15'),
        },
        {
          document_number: 'INV-003/2027',
          customer_id: C1,
          issued_at_utc: localMidnight('2027-03-01'),
        },
        {
          document_number: 'INV-004/2027',
          customer_id: C1,
          issued_at_utc: localMidnight('2027-03-08'),
        },
      ])
      // One audit row per template that fired; none for the one switched off.
      expect((await auditRows('recurring_invoice')).map((a) => a.entityId)).toEqual(['m', 'w'])
    })

    it('stops at 24 occurrences per template per run', async () => {
      await rawTemplate({ id: 'old', interval: 'weekly', next: '2026-01-01' })
      const res = await call('recurring:runDue', { today: '2027-03-15' })
      const created = res.created as Array<{ runDate: string }>
      expect(created).toHaveLength(24)
      expect(created[0]?.runDate).toBe('2026-01-01')
      expect(created[23]?.runDate).toBe('2026-06-11')
      expect(await backend.sql('SELECT next_run_date, is_active FROM recurring_invoices')).toEqual([
        { next_run_date: '2026-06-18', is_active: 1 },
      ])
      expect(await count('sales_invoices')).toBe(24)
      // The next run picks up where it stopped.
      expect(
        ((await call('recurring:runDue', { today: '2027-03-15' })).created as unknown[]).length
      ).toBe(24)
    })

    it('reports a failing template and leaves its schedule alone while others run', async () => {
      await rawTemplate({
        id: 'a-bad-customer',
        interval: 'monthly',
        next: '2027-01-01',
        customerId: CX,
      })
      await backend.exec('UPDATE customers SET deleted_at = ? WHERE id = ?', [T0 - DAY, CX])
      await rawTemplate({
        id: 'b-inactive-item',
        interval: 'monthly',
        next: '2027-01-02',
        lines: [{ itemId: OFF, qty: '1', unitPrice: '1' }],
      })
      await rawTemplate({
        id: 'c-no-rate',
        interval: 'monthly',
        next: '2027-01-03',
        currency: 'USD',
      })
      await rawTemplate({ id: 'd-good', interval: 'monthly', next: '2027-01-04' })
      const res = await call('recurring:runDue', { today: '2027-01-15' })
      expect(res).toEqual({
        ok: true,
        created: [
          {
            templateId: 'd-good',
            invoiceId: (res.created as Array<{ invoiceId: string }>)[0]?.invoiceId,
            runDate: '2027-01-04',
          },
        ],
        errors: [
          { templateId: 'a-bad-customer', message: `customer_not_found: ${CX}` },
          { templateId: 'b-inactive-item', message: `item_inactive: ${OFF}` },
          {
            templateId: 'c-no-rate',
            message: 'fx_rate_missing: no USD->IDR rate; pass fxRateLocked',
          },
        ],
      })
      expect(
        await backend.sql('SELECT id, next_run_date, is_active FROM recurring_invoices ORDER BY id')
      ).toEqual([
        { id: 'a-bad-customer', next_run_date: '2027-01-01', is_active: 1 },
        { id: 'b-inactive-item', next_run_date: '2027-01-02', is_active: 1 },
        { id: 'c-no-rate', next_run_date: '2027-01-03', is_active: 1 },
        { id: 'd-good', next_run_date: '2027-02-04', is_active: 1 },
      ])
      // The failed attempts consumed no invoice number.
      expect(await backend.sql('SELECT document_number FROM sales_invoices')).toEqual([
        { document_number: 'INV-001/2027' },
      ])
    })

    it('locks the FX rate for a foreign template and rounds its PPN half-up to cents', async () => {
      expect((await call('fx:setRate', { base: 'USD', quote: 'IDR', rate: '16250.5' })).ok).toBe(
        true
      )
      await create({
        currencyCode: 'USD',
        nextRunDate: '2027-01-15',
        lines: [{ itemId: IT_A, qty: '1', unitPrice: '10.05', taxRate: '10' }],
      })
      const res = await call('recurring:runDue', { today: '2027-01-15' })
      expect((res.created as unknown[]).length).toBe(1)
      expect(
        await backend.sql(
          'SELECT currency_code, fx_rate_locked, fx_rate_locked_at, subtotal, tax_amount, total FROM sales_invoices'
        )
      ).toEqual([
        {
          currency_code: 'USD',
          fx_rate_locked: '16250.5',
          fx_rate_locked_at: T0,
          subtotal: '10.0500',
          // 1.005 → 1.01
          tax_amount: '1.0100',
          total: '11.0600',
        },
      ])
    })

    it("defaults today to the frozen clock's local date and refuses an impossible date", async () => {
      const today = localDate(T0)
      const tomorrow = localDate(T0 + DAY)
      await create({ nextRunDate: today })
      await create({ nextRunDate: tomorrow })
      const res = await call('recurring:runDue', {})
      expect((res.created as Array<{ runDate: string }>).map((c) => c.runDate)).toEqual([today])
      expect(res.errors).toEqual([])
      const snap = await snapshot()
      expect(
        await invokeOutcome(backend, 'recurring:runDue', { today: '2027-02-30' }, ADMIN_WINDOW)
      ).toEqual({
        kind: 'failure',
        message: 'invalid_today: 2027-02-30',
      })
      expect(await snapshot()).toEqual(snap)
    })

    it('rejects malformed payloads', async () => {
      await expectInvalid('recurring:runDue', [
        null,
        { today: '' },
        { today: '2027-1-15' },
        { today: 20270115 },
        { today: null },
      ])
    })
  })

  // ── access ───────────────────────────────────────────────────────────────

  describe('access', () => {
    const payloads: Record<string, unknown> = {
      'recurring:list': {},
      'recurring:create': payload(),
      'recurring:update': { id: 'x' },
      'recurring:delete': { id: 'x' },
      'recurring:runDue': { today: '2027-03-01' },
    }

    it('every channel needs a signed-in window', async () => {
      await rawTemplate({ id: 'due', interval: 'monthly', next: '2027-01-01' })
      const before = await snapshot()
      for (const [channel, p] of Object.entries(payloads)) {
        expect(guard(await call(channel, p, GUEST_WINDOW)), channel).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
        })
      }
      expect(await snapshot()).toEqual(before)
    })

    it('works for staff on anyone’s template', async () => {
      const t = await create()
      expect((await call('recurring:list', {}, STAFF_WINDOW)).ok).toBe(true)
      // Staff edits and runs the admin's template: TypeScript has no owner check.
      expect(
        (await call('recurring:update', { id: t.id, nextRunDate: '2027-01-01' }, STAFF_WINDOW)).ok
      ).toBe(true)
      expect(
        (
          (await call('recurring:runDue', { today: '2027-01-01' }, STAFF_WINDOW))
            .created as unknown[]
        ).length
      ).toBe(1)
      expect(await call('recurring:delete', { id: t.id }, STAFF_WINDOW)).toEqual({ ok: true })
    })
  })
})
