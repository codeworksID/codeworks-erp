/**
 * Parity — services projects (services:*, the Projects add-on): the team
 * with bill / cost rates, timesheets, and invoicing by time or retainer.
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Projects themselves (`projects:*`) belong to a later wave, so projects,
 * customers and re-billable costs are inserted with SQL. Members and time
 * go through the services channels.
 *
 * Covered:
 *   - services:get: members (active first, then name in binary order, REAL
 *     hours sum), time (date DESC, rowid DESC, amount at the member's
 *     CURRENT bill rate), unbilled (billable time + re-billable costs that
 *     are not on a live invoice); no project check at all;
 *   - services:saveMember: create / update, trimming, 4-dp half-up rates,
 *     cross-project ids, no audit;
 *   - services:logTime: 2-dp half-up hours, the (0, 24] range, inactive and
 *     foreign members, inactive projects;
 *   - services:deleteTime: billed time is locked until its invoice is
 *     voided or deleted;
 *   - services:billTime / services:billRetainer: the DRAFT sales invoice
 *     (number, lines, tax, due date), the project_documents and
 *     project_billings rows, the service items created on first use, the
 *     audit trail, rollback on failure;
 *   - request validation and the IPC guard (session; staff may use every
 *     channel).
 *
 * Every timestamp is fixed (T0 and offsets of whole days around it), and
 * none of these channels reads local time except the document-number year,
 * which is 2027 in every zone at T0.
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
  const dir = j(tmp(), 'erp-parity-ts-services')
  return { ...electronMock, app: { ...electronMock.app, getPath: () => dir } }
})

const NANOID = expect.stringMatching(/^[A-Za-z0-9_-]{21}$/)
const GUEST_WINDOW = 3
const CUSTOMER = 'cust-1'
const P = 'proj-svc'
const P2 = 'proj-svc-2'
const PC = 'proj-con'
/** Customer payment terms default (masters DEFAULT_PAYMENT_TERMS_DAYS). */
const TERMS = 30 * DAY

const MEMBER_KEYS = ['id', 'name', 'role', 'billRate', 'costRate', 'isActive', 'hours']
const TIME_KEYS = [
  'id',
  'memberId',
  'memberName',
  'date',
  'hours',
  'description',
  'billable',
  'invoiceId',
  'documentNumber',
  'amount',
]
const BILLING_KEYS = [
  'id',
  'kind',
  'description',
  'gross',
  'retention',
  'dpRecovery',
  'invoiceId',
  'documentNumber',
  'invoiceStatus',
  'createdAt',
]

const CHANNELS = [
  'services:get',
  'services:saveMember',
  'services:logTime',
  'services:deleteTime',
  'services:billTime',
  'services:billRetainer',
] as const

const SAMPLE: Record<(typeof CHANNELS)[number], unknown> = {
  'services:get': { projectId: P },
  'services:saveMember': { projectId: P, name: 'X', billRate: '1', costRate: '1' },
  'services:logTime': { projectId: P, memberId: 'm', date: T0, hours: '1' },
  'services:deleteTime': { projectId: P, id: 't' },
  'services:billTime': { projectId: P },
  'services:billRetainer': { projectId: P },
}

/** The whole state the services channels can touch, for "nothing written" checks. */
const STATE_TABLES = [
  'project_members',
  'project_time',
  'project_costs',
  'project_billings',
  'project_documents',
  'sales_invoices',
  'sales_invoice_lines',
  'items',
  'audit_log',
  'settings',
] as const

function guard(res: Envelope): { ok: unknown; code: unknown } {
  return { ok: res.ok, code: res.code }
}

function err(code: string, message: string): Envelope {
  return { ok: false, code, message }
}

const EMPTY_UNBILLED = { hours: '0.00', timeAmount: '0.0000', expenses: '0.0000', total: '0.0000' }

describe.each(BACKENDS)('services ($name backend)', (backend) => {
  let staffId = ''

  async function boot(): Promise<void> {
    await backend.start()
    await backend.setNow(T0)
    ;({ staffId } = await signInBoth(backend))
    await insertCustomer(backend, { id: CUSTOMER, code: 'C-001', name: 'PT Pelanggan', at: T0 })
    await insertProject(P, { code: 'JSA-001', name: 'Website', retainer: '5000000' })
    await insertProject(P2, { code: 'JSA-002', name: 'Aplikasi' })
    await insertProject(PC, { code: 'KON-001', name: 'Gedung', kind: 'construction' })
  }

  afterEach(async () => {
    await backend.stop()
  })

  // ── helpers ──────────────────────────────────────────────────────────────

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  async function insertProject(
    id: string,
    o: {
      code: string
      name: string
      kind?: string
      status?: string
      retainer?: string
      taxRate?: string
      customerId?: string
    }
  ): Promise<void> {
    await backend.exec(
      `INSERT INTO projects (id, code, name, kind, customer_id, status, contract_value, retention_pct, tax_rate,
         billing_type, retainer_amount, down_payment_pct, withholding_rate, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '0.0000', '0.00', ?, 'time', ?, '0.00', '0.00', ?, ?)`,
      [
        id,
        o.code,
        o.name,
        o.kind ?? 'services',
        o.customerId ?? CUSTOMER,
        o.status ?? 'active',
        o.taxRate ?? '11',
        o.retainer ?? '0',
        T0 - DAY,
        T0 - DAY,
      ]
    )
  }

  async function insertCost(
    id: string,
    amount: string,
    o: {
      projectId?: string
      rebillable?: boolean
      voidedAt?: number | null
      invoiceId?: string | null
    } = {}
  ): Promise<void> {
    await backend.exec(
      `INSERT INTO project_costs (id, project_id, kind, category, date, description, amount, account_code,
         rebillable, invoice_id, voided_at, created_at)
       VALUES (?, ?, 'expense', 'overhead', ?, ?, ?, '5150', ?, ?, ?, ?)`,
      [
        id,
        o.projectId ?? P,
        T0 - DAY,
        `Biaya ${id}`,
        amount,
        o.rebillable === false ? 0 : 1,
        o.invoiceId ?? null,
        o.voidedAt ?? null,
        T0 - DAY,
      ]
    )
  }

  async function addMember(
    name: string,
    billRate: string,
    costRate = '0',
    projectId = P,
    role: string | null = null
  ): Promise<string> {
    const res = await call('services:saveMember', { projectId, name, role, billRate, costRate })
    if (res.ok !== true) throw new Error(`saveMember failed: ${JSON.stringify(res)}`)
    return (res.member as { id: string }).id
  }

  async function logHours(
    memberId: string,
    date: number,
    hours: string,
    o: { projectId?: string; billable?: boolean; description?: string } = {}
  ): Promise<string> {
    const res = await call('services:logTime', {
      projectId: o.projectId ?? P,
      memberId,
      date,
      hours,
      ...(o.billable !== undefined ? { billable: o.billable } : {}),
      ...(o.description !== undefined ? { description: o.description } : {}),
    })
    if (res.ok !== true) throw new Error(`logTime failed: ${JSON.stringify(res)}`)
    return (res.entry as { id: string }).id
  }

  async function state(): Promise<Record<string, unknown[]>> {
    const out: Record<string, unknown[]> = {}
    for (const t of STATE_TABLES) {
      out[t] = await backend.sql(`SELECT * FROM ${t} ORDER BY rowid`)
    }
    return out
  }

  async function count(table: string): Promise<number> {
    const rows = await backend.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
    return rows[0]?.n ?? -1
  }

  async function auditRows() {
    const rows = await backend.sql<{
      actor_user_id: string | null
      entity: string
      entity_id: string
      action: string
      before_json: string | null
      after_json: string | null
      ts_utc: number
    }>(
      `SELECT actor_user_id, entity, entity_id, action, before_json, after_json, ts_utc
         FROM audit_log WHERE entity <> 'auth' ORDER BY rowid`
    )
    return rows.map((r) => ({
      actor: r.actor_user_id,
      entity: r.entity,
      entityId: r.entity_id,
      action: r.action,
      before: r.before_json === null ? null : JSON.parse(r.before_json),
      after: r.after_json === null ? null : JSON.parse(r.after_json),
      ts: r.ts_utc,
    }))
  }

  async function itemId(sku: string): Promise<string> {
    const rows = await backend.sql<{ id: string }>('SELECT id FROM items WHERE sku = ?', [sku])
    const id = rows[0]?.id
    if (!id) throw new Error(`no item ${sku}`)
    return id
  }

  async function expectInvalid(channel: string, payloads: unknown[]): Promise<void> {
    const before = await state()
    for (const p of payloads) {
      const res = await call(channel, p)
      expect(guard(res), JSON.stringify(p)?.slice(0, 200)).toEqual({
        ok: false,
        code: 'IPC_VALIDATION_FAILED',
      })
    }
    expect(await state()).toEqual(before)
  }

  /** Calls `channel`, expects `expected`, and checks nothing was written. */
  async function expectRefused(
    channel: string,
    payload: unknown,
    expected: Envelope,
    sender: number = ADMIN_WINDOW
  ): Promise<void> {
    const before = await state()
    expect(await call(channel, payload, sender)).toEqual(expected)
    expect(await state()).toEqual(before)
  }

  function member(
    id: string,
    name: string,
    billRate: string,
    costRate: string,
    hours = '0.00',
    o: { role?: string | null; isActive?: boolean } = {}
  ) {
    return {
      id,
      name,
      role: o.role ?? null,
      billRate,
      costRate,
      isActive: o.isActive ?? true,
      hours,
    }
  }

  function time(
    id: string,
    memberId: string,
    memberName: string,
    date: number,
    hours: string,
    amount: string,
    o: {
      description?: string | null
      billable?: boolean
      invoiceId?: string | null
      documentNumber?: string | null
    } = {}
  ) {
    return {
      id,
      memberId,
      memberName,
      date,
      hours,
      description: o.description ?? null,
      billable: o.billable ?? true,
      invoiceId: o.invoiceId ?? null,
      documentNumber: o.documentNumber ?? null,
      amount,
    }
  }

  // ── services:get ─────────────────────────────────────────────────────────

  describe('services:get', () => {
    beforeEach(boot)

    it('answers an empty project with zero unbilled amounts', async () => {
      const res = await call('services:get', { projectId: P })
      expect(res).toEqual({ ok: true, members: [], time: [], unbilled: EMPTY_UNBILLED })
      expect(Object.keys(res)).toEqual(['ok', 'members', 'time', 'unbilled'])
      expect(Object.keys(res.unbilled as object)).toEqual([
        'hours',
        'timeAmount',
        'expenses',
        'total',
      ])
    })

    it('does not check the project at all: unknown and construction projects answer empty', async () => {
      // TS quirk: services:get never reads the project row, so an unknown id
      // and a construction project both answer an empty success.
      for (const projectId of ['no-such-project', PC]) {
        expect(await call('services:get', { projectId })).toEqual({
          ok: true,
          members: [],
          time: [],
          unbilled: EMPTY_UNBILLED,
        })
      }
    })

    it('lists members active first then by name (binary order), with REAL hour sums', async () => {
      const budi = await addMember('Budi', '100000', '50000')
      const ani = await addMember('ani', '200000', '80000')
      const citra = await addMember('Citra', '300000', '90000')
      await logHours(budi, T0 - DAY, '0.10')
      await logHours(budi, T0 - DAY, '0.20')
      await logHours(budi, T0, '1.25', { billable: false })
      await logHours(citra, T0, '2')
      expect(
        (
          await call('services:saveMember', {
            projectId: P,
            id: citra,
            name: 'Citra',
            billRate: '300000',
            costRate: '90000',
            isActive: false,
          })
        ).ok
      ).toBe(true)
      const res = await call('services:get', { projectId: P })
      expect(res.members).toEqual([
        member(budi, 'Budi', '100000.0000', '50000.0000', '1.55'),
        member(ani, 'ani', '200000.0000', '80000.0000'),
        member(citra, 'Citra', '300000.0000', '90000.0000', '2.00', { isActive: false }),
      ])
      expect(Object.keys((res.members as object[])[0] as object)).toEqual(MEMBER_KEYS)
    })

    it('lists time by date DESC then newest first, priced at the current bill rate', async () => {
      const budi = await addMember('Budi', '100000')
      const t1 = await logHours(budi, T0 - 2 * DAY, '1')
      const t2 = await logHours(budi, T0, '2', { description: 'Rapat' })
      const t3 = await logHours(budi, T0, '3', { billable: false })
      const t4 = await logHours(budi, T0 - DAY, '4')
      const res = await call('services:get', { projectId: P })
      expect(res.time).toEqual([
        time(t3, budi, 'Budi', T0, '3.00', '300000.0000', { billable: false }),
        time(t2, budi, 'Budi', T0, '2.00', '200000.0000', { description: 'Rapat' }),
        time(t4, budi, 'Budi', T0 - DAY, '4.00', '400000.0000'),
        time(t1, budi, 'Budi', T0 - 2 * DAY, '1.00', '100000.0000'),
      ])
      expect(Object.keys((res.time as object[])[0] as object)).toEqual(TIME_KEYS)
      expect(res.unbilled).toEqual({
        hours: '7.00',
        timeAmount: '700000.0000',
        expenses: '0.0000',
        total: '700000.0000',
      })
      // TS quirk: the amount follows the member's CURRENT rate and name, so a
      // re-rate rewrites every listed amount, billed time included.
      await call('services:saveMember', {
        projectId: P,
        id: budi,
        name: 'Budi S',
        billRate: '150000.5',
        costRate: '0',
      })
      const after = await call('services:get', { projectId: P })
      expect((after.time as Array<{ memberName: string; amount: string }>)[0]).toEqual(
        time(t3, budi, 'Budi S', T0, '3.00', '450001.5000', { billable: false })
      )
      expect(after.unbilled).toEqual({
        hours: '7.00',
        timeAmount: '1050003.5000',
        expenses: '0.0000',
        total: '1050003.5000',
      })
    })

    it('counts only re-billable, live, unbilled costs as expenses', async () => {
      await insertCost('k1', '125000.5')
      await insertCost('k2', '0.00005')
      await insertCost('k3', '999', { rebillable: false })
      await insertCost('k4', '777', { voidedAt: T0 })
      await insertCost('k5', '888', { projectId: P2 })
      expect((await call('services:get', { projectId: P })).unbilled).toEqual({
        hours: '0.00',
        timeAmount: '0.0000',
        expenses: '125000.5001',
        total: '125000.5001',
      })
    })

    it('shows billed time with its invoice, and unbilled again once the invoice is void or deleted', async () => {
      const budi = await addMember('Budi', '100000')
      const t1 = await logHours(budi, T0, '2')
      await insertCost('k1', '5000')
      const bill = await call('services:billTime', { projectId: P, includeExpenses: true })
      const invoiceId = (bill.billing as { invoiceId: string }).invoiceId
      const billed = await call('services:get', { projectId: P })
      expect(billed.time).toEqual([
        time(t1, budi, 'Budi', T0, '2.00', '200000.0000', {
          invoiceId,
          documentNumber: 'INV-001/2027',
        }),
      ])
      expect(billed.unbilled).toEqual(EMPTY_UNBILLED)
      expect(billed.members).toEqual([member(budi, 'Budi', '100000.0000', '0.0000', '2.00')])

      await backend.exec("UPDATE sales_invoices SET status = 'void' WHERE id = ?", [invoiceId])
      const voided = await call('services:get', { projectId: P })
      expect(voided.time).toEqual([time(t1, budi, 'Budi', T0, '2.00', '200000.0000')])
      expect(voided.unbilled).toEqual({
        hours: '2.00',
        timeAmount: '200000.0000',
        expenses: '5000.0000',
        total: '205000.0000',
      })

      await backend.exec(
        "UPDATE sales_invoices SET status = 'draft', deleted_at = ? WHERE id = ?",
        [T0, invoiceId]
      )
      expect((await call('services:get', { projectId: P })).unbilled).toEqual(voided.unbilled)
    })

    it('rejects a malformed request', async () => {
      await expectInvalid('services:get', [
        {},
        { projectId: '' },
        { projectId: 1 },
        { projectId: null },
        null,
        'proj',
      ])
    })
  })

  // ── services:saveMember ──────────────────────────────────────────────────

  describe('services:saveMember', () => {
    beforeEach(boot)

    it('creates a member: trimmed text, 4-dp half-up rates, created_at, no audit', async () => {
      const res = await call('services:saveMember', {
        projectId: P,
        name: '  Budi Santoso  ',
        role: '  Developer ',
        billRate: '150000.00005',
        costRate: '999999999999.99995',
      })
      const id = (res.member as { id: string }).id
      expect(res).toEqual({
        ok: true,
        member: {
          id: NANOID,
          name: 'Budi Santoso',
          role: 'Developer',
          billRate: '150000.0001',
          costRate: '1000000000000.0000',
          isActive: true,
          hours: '0.00',
        },
      })
      expect(Object.keys(res)).toEqual(['ok', 'member'])
      expect(Object.keys(res.member as object)).toEqual(MEMBER_KEYS)
      expect(await backend.sql('SELECT * FROM project_members')).toEqual([
        {
          id,
          project_id: P,
          name: 'Budi Santoso',
          role: 'Developer',
          bill_rate: '150000.0001',
          cost_rate: '1000000000000.0000',
          is_active: 1,
          created_at: T0,
        },
      ])
      expect(await auditRows()).toEqual([])
    })

    it('rounds half-up at the 4th decimal and stores a blank role as null', async () => {
      const res = await call('services:saveMember', {
        projectId: P,
        name: 'Ani',
        role: '   ',
        billRate: '0.00004',
        costRate: '12.34565',
      })
      expect(res.member).toEqual(member(expect.any(String), 'Ani', '0.0000', '12.3457'))
      const omitted = await call('services:saveMember', {
        projectId: P,
        name: 'Citra',
        billRate: '1',
        costRate: '2',
      })
      expect((omitted.member as { role: unknown }).role).toBeNull()
    })

    it('ignores isActive on create (always active)', async () => {
      const res = await call('services:saveMember', {
        projectId: P,
        name: 'Dedi',
        billRate: '1',
        costRate: '1',
        isActive: false,
      })
      expect((res.member as { isActive: boolean }).isActive).toBe(true)
    })

    it('treats an empty id as a new member', async () => {
      // TS quirk: `id: ''` is falsy, so it inserts a new member.
      const res = await call('services:saveMember', {
        projectId: P,
        id: '',
        name: 'Eka',
        billRate: '1',
        costRate: '1',
      })
      expect(res.ok).toBe(true)
      expect((res.member as { id: string }).id).toMatch(/^[A-Za-z0-9_-]{21}$/)
      expect(await count('project_members')).toBe(1)
    })

    it('updates every field; an omitted isActive re-activates; created_at is kept', async () => {
      const id = await addMember('Budi', '100', '50', P, 'Dev')
      await backend.setNow(T0 + 500)
      const res = await call('services:saveMember', {
        projectId: P,
        id,
        name: ' Budi S ',
        role: null,
        billRate: '200.5',
        costRate: '75',
        isActive: false,
      })
      expect(res).toEqual({
        ok: true,
        member: member(id, 'Budi S', '200.5000', '75.0000', '0.00', { isActive: false }),
      })
      const again = await call('services:saveMember', {
        projectId: P,
        id,
        name: 'Budi S',
        role: 'Lead',
        billRate: '200.5',
        costRate: '75',
      })
      expect(again.member).toEqual(
        member(id, 'Budi S', '200.5000', '75.0000', '0.00', { role: 'Lead' })
      )
      expect(await backend.sql('SELECT * FROM project_members')).toEqual([
        {
          id,
          project_id: P,
          name: 'Budi S',
          role: 'Lead',
          bill_rate: '200.5000',
          cost_rate: '75.0000',
          is_active: 1,
          created_at: T0,
        },
      ])
      expect(await auditRows()).toEqual([])
    })

    it('saves members on a project that is no longer active', async () => {
      // TS quirk: saveMember does not require an active project.
      await backend.exec("UPDATE projects SET status = 'completed' WHERE id = ?", [P])
      expect((await call('services:saveMember', SAMPLE['services:saveMember'])).ok).toBe(true)
    })

    it('treats any kind other than construction as services', async () => {
      // TS quirk: kindOf() maps every value except 'construction' to services.
      await insertProject('proj-odd', { code: 'X-1', name: 'Odd', kind: 'other' })
      const res = await call('services:saveMember', {
        projectId: 'proj-odd',
        name: 'Fajar',
        billRate: '1',
        costRate: '1',
      })
      expect(res.ok).toBe(true)
    })

    it('refuses an unknown project, a construction project, a blank name and a foreign member id', async () => {
      const other = await addMember('Lain', '1', '1', P2)
      await expectRefused(
        'services:saveMember',
        { projectId: 'nope', name: 'X', billRate: '1', costRate: '1' },
        err('PROJECT_NOT_FOUND', 'project_not_found: nope')
      )
      await expectRefused(
        'services:saveMember',
        { projectId: PC, name: 'X', billRate: '1', costRate: '1' },
        err('PROJECT_INVALID_INPUT', 'project_is_construction')
      )
      await expectRefused(
        'services:saveMember',
        { projectId: P, name: '   ', billRate: '1', costRate: '1' },
        err('PROJECT_INVALID_INPUT', 'name_required')
      )
      await expectRefused(
        'services:saveMember',
        { projectId: P, id: 'ghost', name: 'X', billRate: '1', costRate: '1' },
        err('PROJECT_NOT_FOUND', 'member_not_found: ghost')
      )
      // A member of another project cannot be edited through this one.
      await expectRefused(
        'services:saveMember',
        { projectId: P, id: other, name: 'Hacked', billRate: '9', costRate: '9' },
        err('PROJECT_NOT_FOUND', `member_not_found: ${other}`),
        STAFF_WINDOW
      )
    })

    it('accepts the length limits exactly', async () => {
      const res = await call('services:saveMember', {
        projectId: P,
        name: 'n'.repeat(120),
        role: 'r'.repeat(80),
        billRate: '0',
        costRate: '0',
      })
      expect(res.member).toEqual(
        member(expect.any(String), 'n'.repeat(120), '0.0000', '0.0000', '0.00', {
          role: 'r'.repeat(80),
        })
      )
    })

    it('rejects a malformed request', async () => {
      const ok = { projectId: P, name: 'X', billRate: '1', costRate: '1' }
      await expectInvalid('services:saveMember', [
        {},
        { ...ok, projectId: undefined },
        { ...ok, projectId: '' },
        { ...ok, id: 5 },
        { ...ok, name: undefined },
        { ...ok, name: '' },
        { ...ok, name: 'n'.repeat(121) },
        { ...ok, name: 7 },
        { ...ok, role: 'r'.repeat(81) },
        { ...ok, role: 3 },
        { ...ok, billRate: undefined },
        { ...ok, billRate: 1 },
        { ...ok, billRate: '-1' },
        { ...ok, billRate: '1e5' },
        { ...ok, billRate: '1.' },
        { ...ok, billRate: '.5' },
        { ...ok, billRate: ' 1' },
        { ...ok, billRate: '1,5' },
        { ...ok, costRate: undefined },
        { ...ok, costRate: 'abc' },
        { ...ok, isActive: 'yes' },
        { ...ok, isActive: 1 },
        null,
      ])
    })
  })

  // ── services:logTime ─────────────────────────────────────────────────────

  describe('services:logTime', () => {
    beforeEach(boot)

    it('logs hours rounded half-up to 2 dp, trimmed description, billable by default', async () => {
      const budi = await addMember('Budi', '150000.0001')
      await backend.setNow(T0 + 60)
      const res = await call('services:logTime', {
        projectId: P,
        memberId: budi,
        date: T0 - DAY,
        hours: '1.005',
        description: '  Analisis  ',
      })
      const id = (res.entry as { id: string }).id
      expect(res).toEqual({
        ok: true,
        entry: {
          id: NANOID,
          memberId: budi,
          memberName: 'Budi',
          date: T0 - DAY,
          hours: '1.01',
          description: 'Analisis',
          billable: true,
          invoiceId: null,
          documentNumber: null,
          amount: '151500.0001',
        },
      })
      expect(Object.keys(res)).toEqual(['ok', 'entry'])
      expect(Object.keys(res.entry as object)).toEqual(TIME_KEYS)
      expect(await backend.sql('SELECT * FROM project_time')).toEqual([
        {
          id,
          project_id: P,
          member_id: budi,
          date: T0 - DAY,
          hours: '1.01',
          description: 'Analisis',
          billable: 1,
          invoice_id: null,
          created_at: T0 + 60,
        },
      ])
      expect(await auditRows()).toEqual([])
    })

    it('rounds 1.004 down, accepts exactly 24 hours, stores blank descriptions as null, billable false', async () => {
      const budi = await addMember('Budi', '1000')
      const a = await call('services:logTime', {
        projectId: P,
        memberId: budi,
        date: 0,
        hours: '1.004',
        description: '   ',
      })
      expect(a.entry).toEqual(time(expect.any(String), budi, 'Budi', 0, '1.00', '1000.0000'))
      const b = await call('services:logTime', {
        projectId: P,
        memberId: budi,
        date: T0,
        hours: '24',
        description: null,
        billable: false,
      })
      expect(b.entry).toEqual(
        time(expect.any(String), budi, 'Budi', T0, '24.00', '24000.0000', {
          billable: false,
        })
      )
      const tiny = await call('services:logTime', {
        projectId: P,
        memberId: budi,
        date: T0,
        hours: '0.001',
      })
      // TS quirk: 0.001 passes the "not zero" check, then is stored as 0.00.
      expect(tiny.entry).toEqual(time(expect.any(String), budi, 'Budi', T0, '0.00', '0.0000'))
    })

    it('refuses zero, over 24 hours, unknown / foreign / inactive members and inactive projects', async () => {
      const budi = await addMember('Budi', '1')
      const other = await addMember('Lain', '1', '0', P2)
      const ok = { projectId: P, memberId: budi, date: T0, hours: '1' }
      await expectRefused(
        'services:logTime',
        { ...ok, hours: '0' },
        err('PROJECT_INVALID_INPUT', 'invalid_hours: 0')
      )
      await expectRefused(
        'services:logTime',
        { ...ok, hours: '0.000' },
        err('PROJECT_INVALID_INPUT', 'invalid_hours: 0.000')
      )
      await expectRefused(
        'services:logTime',
        { ...ok, hours: '24.01' },
        err('PROJECT_INVALID_INPUT', 'invalid_hours: 24.01')
      )
      await expectRefused(
        'services:logTime',
        { ...ok, memberId: 'ghost' },
        err('PROJECT_NOT_FOUND', 'member_not_found: ghost')
      )
      await expectRefused(
        'services:logTime',
        { ...ok, memberId: other },
        err('PROJECT_NOT_FOUND', `member_not_found: ${other}`),
        STAFF_WINDOW
      )
      await expectRefused(
        'services:logTime',
        { ...ok, projectId: 'nope' },
        err('PROJECT_NOT_FOUND', 'project_not_found: nope')
      )
      await expectRefused(
        'services:logTime',
        { ...ok, projectId: PC },
        err('PROJECT_INVALID_INPUT', 'project_is_construction')
      )
      await call('services:saveMember', {
        projectId: P,
        id: budi,
        name: 'Budi',
        billRate: '1',
        costRate: '0',
        isActive: false,
      })
      await expectRefused('services:logTime', ok, err('PROJECT_CONFLICT', 'member_inactive'))
      for (const status of ['completed', 'cancelled']) {
        await backend.exec('UPDATE projects SET status = ? WHERE id = ?', [status, P])
        // The project status is checked before the hours and the member.
        await expectRefused(
          'services:logTime',
          { ...ok, hours: '0', memberId: 'ghost' },
          err('PROJECT_CONFLICT', 'project_not_active')
        )
      }
    })

    it('rejects a malformed request', async () => {
      const ok = { projectId: P, memberId: 'm', date: T0, hours: '1' }
      await expectInvalid('services:logTime', [
        {},
        { ...ok, projectId: '' },
        { ...ok, memberId: '' },
        { ...ok, memberId: undefined },
        { ...ok, date: undefined },
        { ...ok, date: -1 },
        { ...ok, date: 1.5 },
        { ...ok, date: '1800000000' },
        { ...ok, hours: undefined },
        { ...ok, hours: 1 },
        { ...ok, hours: '-1' },
        { ...ok, hours: '1e1' },
        { ...ok, hours: ' 1' },
        { ...ok, hours: '' },
        { ...ok, description: 'd'.repeat(301) },
        { ...ok, description: 5 },
        { ...ok, billable: 'no' },
        null,
      ])
    })
  })

  // ── services:deleteTime ──────────────────────────────────────────────────

  describe('services:deleteTime', () => {
    beforeEach(boot)

    it('deletes unbilled time (on any project status), with no audit', async () => {
      const budi = await addMember('Budi', '1')
      const t1 = await logHours(budi, T0, '1')
      const t2 = await logHours(budi, T0, '2')
      // TS quirk: deleteTime does not require an active project.
      await backend.exec("UPDATE projects SET status = 'cancelled' WHERE id = ?", [P])
      const res = await call('services:deleteTime', { projectId: P, id: t1 }, STAFF_WINDOW)
      expect(res).toEqual({ ok: true })
      expect(Object.keys(res)).toEqual(['ok'])
      expect(await backend.sql('SELECT id FROM project_time')).toEqual([{ id: t2 }])
      expect(await auditRows()).toEqual([])
    })

    it('refuses billed time until its invoice is voided', async () => {
      const budi = await addMember('Budi', '1000')
      const t1 = await logHours(budi, T0, '1')
      const bill = await call('services:billTime', { projectId: P })
      const invoiceId = (bill.billing as { invoiceId: string }).invoiceId
      await expectRefused(
        'services:deleteTime',
        { projectId: P, id: t1 },
        err('PROJECT_CONFLICT', 'time_already_billed')
      )
      await backend.exec("UPDATE sales_invoices SET status = 'void' WHERE id = ?", [invoiceId])
      expect(await call('services:deleteTime', { projectId: P, id: t1 })).toEqual({ ok: true })
      expect(await count('project_time')).toBe(0)
    })

    it('refuses unknown time, time of another project, unknown and construction projects', async () => {
      const other = await addMember('Lain', '1', '0', P2)
      const foreign = await logHours(other, T0, '1', { projectId: P2 })
      await expectRefused(
        'services:deleteTime',
        { projectId: P, id: 'ghost' },
        err('PROJECT_NOT_FOUND', 'time_not_found: ghost')
      )
      await expectRefused(
        'services:deleteTime',
        { projectId: P, id: foreign },
        err('PROJECT_NOT_FOUND', `time_not_found: ${foreign}`),
        STAFF_WINDOW
      )
      await expectRefused(
        'services:deleteTime',
        { projectId: 'nope', id: foreign },
        err('PROJECT_NOT_FOUND', 'project_not_found: nope')
      )
      await expectRefused(
        'services:deleteTime',
        { projectId: PC, id: foreign },
        err('PROJECT_INVALID_INPUT', 'project_is_construction')
      )
    })

    it('rejects a malformed request', async () => {
      await expectInvalid('services:deleteTime', [
        {},
        { projectId: P },
        { id: 't' },
        { projectId: P, id: '' },
        { projectId: '', id: 't' },
        { projectId: P, id: 9 },
        null,
      ])
    })
  })

  // ── services:billTime ────────────────────────────────────────────────────

  describe('services:billTime', () => {
    beforeEach(boot)

    it('creates a DRAFT invoice: one line per member, expenses, links, billing row and audit trail', async () => {
      const budi = await addMember('Budi', '150000.0001')
      const ani = await addMember('Ani', '200000')
      const zero = await addMember('Magang', '0')
      const b1 = await logHours(budi, T0 - DAY, '1.005')
      const a1 = await logHours(ani, T0, '5')
      const a2 = await logHours(ani, T0, '3')
      const a3 = await logHours(ani, T0, '2', { billable: false })
      const z1 = await logHours(zero, T0, '4')
      await insertCost('k1', '125000.5')
      await insertCost('k2', '1000', { rebillable: false })
      await backend.setNow(T0 + 120)

      const res = await call(
        'services:billTime',
        { projectId: P, includeExpenses: true },
        STAFF_WINDOW
      )
      const billing = res.billing as { id: string; invoiceId: string }
      const inv = billing.invoiceId
      expect(res).toEqual({
        ok: true,
        billing: {
          id: NANOID,
          kind: 'time',
          description: 'Jasa per jam',
          gross: '1876500.5001',
          retention: '0.0000',
          dpRecovery: '0.0000',
          invoiceId: NANOID,
          documentNumber: 'INV-001/2027',
          invoiceStatus: 'draft',
          createdAt: T0 + 120,
        },
      })
      expect(Object.keys(res)).toEqual(['ok', 'billing'])
      expect(Object.keys(res.billing as object)).toEqual(BILLING_KEYS)

      const jasa = await itemId('PROJ-JASA')
      const reimb = await itemId('PROJ-REIMB')
      expect(
        await backend.sql(
          `SELECT sku, name, uom, default_cost, sell_price, is_active, item_type, created_by_user_id,
                  created_at, updated_at, deleted_at
             FROM items ORDER BY rowid`
        )
      ).toEqual(
        [
          ['PROJ-JASA', 'Jasa profesional', 'jam'],
          ['PROJ-REIMB', 'Penggantian biaya', 'paket'],
        ].map(([sku, name, uom]) => ({
          sku,
          name,
          uom,
          default_cost: '0',
          sell_price: '0',
          is_active: 1,
          item_type: 'service',
          created_by_user_id: staffId,
          created_at: T0 + 120,
          updated_at: T0 + 120,
          deleted_at: null,
        }))
      )
      expect(
        await backend.sql(
          `SELECT id, document_number, customer_id, sales_order_id, sales_quote_id, currency_code,
                  fx_rate_locked_at, fx_rate_locked, subtotal, tax_amount, total, status, issued_at_utc,
                  posted_at_utc, due_at_utc, deleted_at, voided_at_utc, created_by_user_id, created_at,
                  updated_at, salesperson_id
             FROM sales_invoices`
        )
      ).toEqual([
        {
          id: inv,
          document_number: 'INV-001/2027',
          customer_id: CUSTOMER,
          sales_order_id: null,
          sales_quote_id: null,
          currency_code: 'IDR',
          fx_rate_locked_at: null,
          fx_rate_locked: '1',
          subtotal: '1876500.5001',
          tax_amount: '206415.0000',
          total: '2082915.5001',
          status: 'draft',
          issued_at_utc: T0 + 120,
          posted_at_utc: null,
          due_at_utc: T0 + 120 + TERMS,
          deleted_at: null,
          voided_at_utc: null,
          created_by_user_id: staffId,
          created_at: T0 + 120,
          updated_at: T0 + 120,
          salesperson_id: null,
        },
      ])
      // Lines: members in the order their time was first read (rowid), the
      // zero-rate member skipped, then one line per re-billable cost.
      expect(
        await backend.sql(
          `SELECT item_id, qty, unit_price, line_total, tax_rate, currency_code, fx_rate_locked_at
             FROM sales_invoice_lines WHERE sales_invoice_id = ? ORDER BY rowid`,
          [inv]
        )
      ).toEqual(
        [
          { item_id: jasa, qty: '1.0100', unit_price: '150000.0001', line_total: '168165.0001' },
          { item_id: jasa, qty: '8.0000', unit_price: '200000.0000', line_total: '1776000.0000' },
          { item_id: reimb, qty: '1.0000', unit_price: '125000.5000', line_total: '138750.5000' },
        ].map((l) => ({ ...l, tax_rate: '11', currency_code: 'IDR', fx_rate_locked_at: null }))
      )
      expect(await backend.sql('SELECT id, invoice_id FROM project_time ORDER BY rowid')).toEqual([
        { id: b1, invoice_id: inv },
        { id: a1, invoice_id: inv },
        { id: a2, invoice_id: inv },
        { id: a3, invoice_id: null },
        { id: z1, invoice_id: null },
      ])
      expect(await backend.sql('SELECT id, invoice_id FROM project_costs ORDER BY rowid')).toEqual([
        { id: 'k1', invoice_id: inv },
        { id: 'k2', invoice_id: null },
      ])
      expect(await backend.sql('SELECT * FROM project_documents')).toEqual([
        {
          project_id: P,
          doc_type: 'sales_invoice',
          doc_id: inv,
          created_at: T0 + 120,
          category: null,
        },
      ])
      expect(await backend.sql('SELECT * FROM project_billings')).toEqual([
        {
          id: billing.id,
          project_id: P,
          kind: 'time',
          description: 'Jasa per jam',
          gross: '1876500.5001',
          retention: '0.0000',
          dp_recovery: '0.0000',
          invoice_id: inv,
          created_at: T0 + 120,
        },
      ])
      // No ledger posting for a draft.
      expect(await count('journal_entries')).toBe(0)

      const audit = await auditRows()
      expect(audit.map((a) => [a.entity, a.entityId, a.action, a.actor, a.ts])).toEqual([
        ['item', jasa, 'create', staffId, T0 + 120],
        ['item', reimb, 'create', staffId, T0 + 120],
        ['sales_invoice', inv, 'create', staffId, T0 + 120],
        ['project_billing', billing.id, 'create', staffId, T0 + 120],
      ])
      expect(audit[0]?.after).toEqual({
        id: jasa,
        sku: 'PROJ-JASA',
        name: 'Jasa profesional',
        uom: 'jam',
        defaultCost: '0',
        sellPrice: '0',
        minQty: null,
        isActive: true,
        efakturOpt: null,
        efakturCode: null,
        efakturUnit: null,
        itemType: 'service',
        expenseAccountId: null,
        barcode: null,
      })
      const invAudit = audit[2]?.after as Record<string, unknown>
      expect({ ...invAudit, lines: undefined }).toEqual({
        id: inv,
        documentNumber: 'INV-001/2027',
        customerId: CUSTOMER,
        customerName: 'PT Pelanggan',
        salesOrderId: null,
        salesQuoteId: null,
        currencyCode: 'IDR',
        fxRateLockedAt: null,
        fxRateLocked: '1',
        subtotal: '1876500.5001',
        taxAmount: '206415.0000',
        total: '2082915.5001',
        amountPaid: '0.0000',
        amountCredited: '0.0000',
        balanceDue: '2082915.5001',
        totalBase: '2082915.5001',
        taxAmountBase: '206415.0000',
        balanceDueBase: '2082915.5001',
        status: 'draft',
        issuedAtUtc: T0 + 120,
        postedAtUtc: null,
        dueAtUtc: T0 + 120 + TERMS,
        voidedAtUtc: null,
        createdAt: T0 + 120,
        updatedAt: T0 + 120,
        lines: undefined,
      })
      expect((invAudit.lines as unknown[]).length).toBe(3)
      expect(audit[3]?.after).toEqual(res.billing)
      expect(await call('services:get', { projectId: P })).toMatchObject({
        unbilled: {
          // TS quirk: the zero-rate member's hours stay "unbilled" forever.
          hours: '4.00',
          timeAmount: '0.0000',
          expenses: '0.0000',
          total: '0.0000',
        },
      })
    })

    it('leaves expenses alone without includeExpenses, uses issuedAtUtc, reuses the service item', async () => {
      const budi = await addMember('Budi', '100000')
      await logHours(budi, T0, '2')
      await insertCost('k1', '5000')
      const issued = T0 - 10 * DAY
      const first = await call('services:billTime', { projectId: P, issuedAtUtc: issued })
      expect(first.billing).toMatchObject({ gross: '200000.0000', createdAt: T0 })
      const inv = (first.billing as { invoiceId: string }).invoiceId
      expect(
        await backend.sql(
          'SELECT subtotal, tax_amount, total, issued_at_utc, due_at_utc FROM sales_invoices WHERE id = ?',
          [inv]
        )
      ).toEqual([
        {
          subtotal: '200000.0000',
          tax_amount: '22000.0000',
          total: '222000.0000',
          issued_at_utc: issued,
          due_at_utc: issued + TERMS,
        },
      ])
      expect(await backend.sql('SELECT invoice_id FROM project_costs')).toEqual([
        { invoice_id: null },
      ])
      // Nothing left but the expense, which is not asked for.
      await expectRefused(
        'services:billTime',
        { projectId: P, includeExpenses: false },
        err('PROJECT_CONFLICT', 'nothing_to_bill')
      )
      const second = await call('services:billTime', { projectId: P, includeExpenses: true })
      expect(second.billing).toMatchObject({
        kind: 'time',
        gross: '5000.0000',
        documentNumber: 'INV-002/2027',
      })
      expect(
        await backend.sql("SELECT sku FROM items WHERE sku LIKE 'PROJ-%' ORDER BY rowid")
      ).toEqual([{ sku: 'PROJ-JASA' }, { sku: 'PROJ-REIMB' }])
    })

    it('bills large amounts exactly and rounds the gross half-up', async () => {
      const big = await addMember('Senior', '999999999.99995')
      await logHours(big, T0, '24')
      const res = await call('services:billTime', { projectId: P })
      // money(999999999.99995) = 1000000000.0000 per hour; the gross uses the stored rate.
      expect(res.billing).toMatchObject({ gross: '24000000000.0000' })
      expect(await backend.sql('SELECT subtotal, tax_amount, total FROM sales_invoices')).toEqual([
        { subtotal: '24000000000.0000', tax_amount: '2640000000.0000', total: '26640000000.0000' },
      ])
    })

    it('rebills time whose invoice was voided, with the next document number', async () => {
      const budi = await addMember('Budi', '1000')
      const t1 = await logHours(budi, T0, '1')
      const first = await call('services:billTime', { projectId: P })
      const inv1 = (first.billing as { invoiceId: string }).invoiceId
      await backend.exec("UPDATE sales_invoices SET status = 'void' WHERE id = ?", [inv1])
      const second = await call('services:billTime', { projectId: P })
      const inv2 = (second.billing as { invoiceId: string }).invoiceId
      expect(inv2).not.toBe(inv1)
      expect(second.billing).toMatchObject({
        documentNumber: 'INV-002/2027',
        gross: '1000.0000',
      })
      expect(await backend.sql('SELECT invoice_id FROM project_time WHERE id = ?', [t1])).toEqual([
        { invoice_id: inv2 },
      ])
      expect(await count('project_billings')).toBe(2)
    })

    it('nothing to bill: answers PROJECT_CONFLICT but has already created the hour item', async () => {
      const zero = await addMember('Magang', '0')
      await logHours(zero, T0, '3')
      await logHours(zero, T0, '1', { billable: false })
      const before = await state()
      expect(await call('services:billTime', { projectId: P })).toEqual(
        err('PROJECT_CONFLICT', 'nothing_to_bill')
      )
      // TS quirk: the PROJ-JASA item is created before the empty check and
      // outside the transaction, so a refused call still writes it (+ audit).
      const after = await state()
      expect({ ...after, items: [], audit_log: [] }).toEqual({
        ...before,
        items: [],
        audit_log: [],
      })
      expect(await backend.sql('SELECT sku FROM items')).toEqual([{ sku: 'PROJ-JASA' }])
      expect((await auditRows()).map((a) => [a.entity, a.action])).toEqual([['item', 'create']])
      // A second refusal reuses the item.
      await expectRefused(
        'services:billTime',
        { projectId: P, includeExpenses: true },
        err('PROJECT_CONFLICT', 'nothing_to_bill')
      )
    })

    it('refuses unknown, construction and inactive projects before writing anything', async () => {
      await expectRefused(
        'services:billTime',
        { projectId: 'nope' },
        err('PROJECT_NOT_FOUND', 'project_not_found: nope')
      )
      await expectRefused(
        'services:billTime',
        { projectId: PC },
        err('PROJECT_INVALID_INPUT', 'project_is_construction')
      )
      await backend.exec("UPDATE projects SET status = 'completed' WHERE id = ?", [P])
      await expectRefused(
        'services:billTime',
        { projectId: P },
        err('PROJECT_CONFLICT', 'project_not_active')
      )
      expect(await count('items')).toBe(0)
    })

    it('fails unmapped when the customer is deleted: invoice rolled back, the hour item kept', async () => {
      const budi = await addMember('Budi', '1000')
      await logHours(budi, T0, '1')
      await backend.exec('UPDATE customers SET deleted_at = ? WHERE id = ?', [T0, CUSTOMER])
      const outcome = await invokeOutcome(
        backend,
        'services:billTime',
        { projectId: P },
        ADMIN_WINDOW
      )
      expect(outcome).toEqual({ kind: 'failure', message: `customer_not_found: ${CUSTOMER}` })
      expect(await count('sales_invoices')).toBe(0)
      expect(await count('project_billings')).toBe(0)
      expect(await count('project_documents')).toBe(0)
      expect(await backend.sql('SELECT invoice_id FROM project_time')).toEqual([
        { invoice_id: null },
      ])
      // TS quirk: the item was created outside the transaction.
      expect(await backend.sql('SELECT sku FROM items')).toEqual([{ sku: 'PROJ-JASA' }])
    })

    it('fails unmapped when the hour item is inactive, and writes nothing', async () => {
      const budi = await addMember('Budi', '1000')
      await logHours(budi, T0, '1')
      await backend.exec(
        `INSERT INTO items (id, sku, name, uom, item_type, is_active, created_at, updated_at)
         VALUES ('jasa-off', 'PROJ-JASA', 'Jasa', 'jam', 'service', 0, ?, ?)`,
        [T0, T0]
      )
      const before = await state()
      const outcome = await invokeOutcome(
        backend,
        'services:billTime',
        { projectId: P },
        ADMIN_WINDOW
      )
      expect(outcome).toEqual({ kind: 'failure', message: 'item_inactive: jasa-off' })
      expect(await state()).toEqual(before)
    })

    it('rejects a malformed request', async () => {
      await expectInvalid('services:billTime', [
        {},
        { projectId: '' },
        { projectId: P, includeExpenses: 'yes' },
        { projectId: P, issuedAtUtc: -1 },
        { projectId: P, issuedAtUtc: 1.5 },
        { projectId: P, issuedAtUtc: '1' },
        null,
      ])
    })
  })

  // ── services:billRetainer ────────────────────────────────────────────────

  describe('services:billRetainer', () => {
    beforeEach(boot)

    it('creates a one-line DRAFT invoice, a retainer billing and two audit rows', async () => {
      await backend.setNow(T0 + 30)
      const res = await call(
        'services:billRetainer',
        { projectId: P, description: '  Retainer Januari  ' },
        STAFF_WINDOW
      )
      const billing = res.billing as { id: string; invoiceId: string }
      expect(res).toEqual({
        ok: true,
        billing: {
          id: NANOID,
          kind: 'retainer',
          description: 'Retainer Januari',
          gross: '5000000.0000',
          retention: '0.0000',
          dpRecovery: '0.0000',
          invoiceId: NANOID,
          documentNumber: 'INV-001/2027',
          invoiceStatus: 'draft',
          createdAt: T0 + 30,
        },
      })
      expect(Object.keys(res.billing as object)).toEqual(BILLING_KEYS)
      const retainerItem = await itemId('PROJ-RETAINER')
      expect(
        await backend.sql('SELECT name, uom, item_type FROM items WHERE id = ?', [retainerItem])
      ).toEqual([{ name: 'Retainer bulanan', uom: 'bulan', item_type: 'service' }])
      expect(
        await backend.sql(
          'SELECT subtotal, tax_amount, total, status, issued_at_utc, due_at_utc, created_by_user_id FROM sales_invoices'
        )
      ).toEqual([
        {
          subtotal: '5000000.0000',
          tax_amount: '550000.0000',
          total: '5550000.0000',
          status: 'draft',
          issued_at_utc: T0 + 30,
          due_at_utc: T0 + 30 + TERMS,
          created_by_user_id: staffId,
        },
      ])
      expect(
        await backend.sql('SELECT item_id, qty, unit_price, line_total FROM sales_invoice_lines')
      ).toEqual([
        {
          item_id: retainerItem,
          qty: '1.0000',
          unit_price: '5000000.0000',
          line_total: '5550000.0000',
        },
      ])
      expect(await backend.sql('SELECT doc_type, doc_id FROM project_documents')).toEqual([
        { doc_type: 'sales_invoice', doc_id: billing.invoiceId },
      ])
      expect(
        await backend.sql(
          'SELECT kind, description, gross, retention, dp_recovery, invoice_id, created_at FROM project_billings'
        )
      ).toEqual([
        {
          kind: 'retainer',
          description: 'Retainer Januari',
          gross: '5000000.0000',
          retention: '0.0000',
          dp_recovery: '0.0000',
          invoice_id: billing.invoiceId,
          created_at: T0 + 30,
        },
      ])
      const audit = await auditRows()
      expect(audit.map((a) => [a.entity, a.entityId, a.action, a.actor, a.ts])).toEqual([
        ['item', retainerItem, 'create', staffId, T0 + 30],
        ['sales_invoice', billing.invoiceId, 'create', staffId, T0 + 30],
        ['project', P, 'update', staffId, T0 + 30],
        ['project_billing', billing.id, 'create', staffId, T0 + 30],
      ])
      expect(audit[2]?.before).toBeNull()
      expect(audit[2]?.after).toEqual({ retainer: billing.id })
      expect(audit[3]?.after).toEqual(res.billing)
      expect(await count('journal_entries')).toBe(0)
    })

    it('defaults the description, rounds the retainer half-up, bills every call again', async () => {
      await backend.exec(
        "UPDATE projects SET retainer_amount = '1234567890123.00005' WHERE id = ?",
        [P]
      )
      const issued = T0 + 3 * DAY
      const a = await call('services:billRetainer', { projectId: P, issuedAtUtc: issued })
      expect(a.billing).toMatchObject({
        description: 'Retainer',
        gross: '1234567890123.0001',
        documentNumber: 'INV-001/2027',
      })
      const b = await call('services:billRetainer', { projectId: P, description: '   ' })
      expect(b.billing).toMatchObject({
        description: 'Retainer',
        gross: '1234567890123.0001',
        documentNumber: 'INV-002/2027',
      })
      expect(
        await backend.sql(
          'SELECT subtotal, tax_amount, total, issued_at_utc, due_at_utc FROM sales_invoices ORDER BY rowid'
        )
      ).toEqual([
        {
          subtotal: '1234567890123.0001',
          tax_amount: '135802467913.0000',
          total: '1370370358036.0001',
          issued_at_utc: issued,
          due_at_utc: issued + TERMS,
        },
        {
          subtotal: '1234567890123.0001',
          tax_amount: '135802467913.0000',
          total: '1370370358036.0001',
          issued_at_utc: T0,
          due_at_utc: T0 + TERMS,
        },
      ])
      expect(
        await backend.sql("SELECT COUNT(*) AS n FROM items WHERE sku = 'PROJ-RETAINER'")
      ).toEqual([{ n: 1 }])
    })

    it('refuses a zero retainer, unknown / construction / inactive projects, writing nothing', async () => {
      await expectRefused(
        'services:billRetainer',
        { projectId: P2 },
        err('PROJECT_INVALID_INPUT', 'retainer_amount_is_zero')
      )
      await expectRefused(
        'services:billRetainer',
        { projectId: 'nope' },
        err('PROJECT_NOT_FOUND', 'project_not_found: nope')
      )
      await expectRefused(
        'services:billRetainer',
        { projectId: PC },
        err('PROJECT_INVALID_INPUT', 'project_is_construction')
      )
      await backend.exec("UPDATE projects SET status = 'cancelled' WHERE id = ?", [P])
      await expectRefused(
        'services:billRetainer',
        { projectId: P },
        err('PROJECT_CONFLICT', 'project_not_active')
      )
    })

    it('fails unmapped when the customer is deleted and rolls everything back', async () => {
      await backend.exec('UPDATE customers SET deleted_at = ? WHERE id = ?', [T0, CUSTOMER])
      const before = await state()
      expect(
        await invokeOutcome(backend, 'services:billRetainer', { projectId: P }, ADMIN_WINDOW)
      ).toEqual({ kind: 'failure', message: `customer_not_found: ${CUSTOMER}` })
      expect(await state()).toEqual(before)
    })

    it('rejects a malformed request', async () => {
      await expectInvalid('services:billRetainer', [
        {},
        { projectId: '' },
        { projectId: P, description: 'd'.repeat(201) },
        { projectId: P, description: 5 },
        { projectId: P, issuedAtUtc: -5 },
        { projectId: P, issuedAtUtc: 'now' },
        null,
      ])
    })
  })

  // ── access ───────────────────────────────────────────────────────────────

  describe('access', () => {
    beforeEach(boot)

    it('every channel needs a signed-in window', async () => {
      const before = await state()
      for (const channel of CHANNELS) {
        expect(guard(await call(channel, SAMPLE[channel], GUEST_WINDOW)), channel).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
        })
      }
      expect(await state()).toEqual(before)
    })

    it('staff may use every channel (no admin-only channel here)', async () => {
      const id = await (async () => {
        const r = await call(
          'services:saveMember',
          { projectId: P, name: 'S', billRate: '1', costRate: '1' },
          STAFF_WINDOW
        )
        return (r.member as { id: string }).id
      })()
      const t = await call(
        'services:logTime',
        { projectId: P, memberId: id, date: T0, hours: '1' },
        STAFF_WINDOW
      )
      expect(t.ok).toBe(true)
      expect((await call('services:get', { projectId: P }, STAFF_WINDOW)).ok).toBe(true)
      expect((await call('services:billRetainer', { projectId: P }, STAFF_WINDOW)).ok).toBe(true)
    })
  })
})
