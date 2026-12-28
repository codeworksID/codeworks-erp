/**
 * Parity — construction projects (add-on `construction`):
 * construction:get, saveBudgetLine, deleteBudgetLine, addChangeOrder,
 * deleteChangeOrder, billDownPayment; plus the construction side of
 * projects:billProgress (down-payment recovery) and
 * projects:recordWithholding (PPh 4(2) final).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Covered:
 *   - the RAB: lines (qty kept as Decimal.toString, money at 4 dp, sort
 *     order), budget vs actual per category from job costs (voided ones
 *     left out) and linked bills (posted / paid only, subtotal, no
 *     category → 'unassigned'), the change-order budget row, usedPct at
 *     1 dp;
 *   - change orders: CO-nnn numbering from the row count, deductions, the
 *     contract never below what was billed, audit on add;
 *   - the down payment: once, before any termin, contract × % at 2 dp,
 *     recovered by later termins (capped at what is outstanding);
 *   - records scoped by project (another project's line / change order);
 *   - only construction projects (a services project answers
 *     project_is_services);
 *   - request validation and the IPC guard (sign-in; staff may work).
 *
 * Every instant is T0 (2027-01-15T08:00Z) or close to it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ADMIN_WINDOW,
  DAY,
  insertBill,
  insertCustomer,
  insertSupplier,
  STAFF_WINDOW,
  signInBoth,
} from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import {
  auditFor,
  counts,
  GUEST_WINDOW,
  journalsFor,
  moduleError,
  NANOID,
  unauthenticated,
} from './projects-kit'

vi.mock('electron', async () => {
  const { electronMock } = await import('./electron-mock')
  const { tmpdir: tmp } = await import('node:os')
  const { join: j } = await import('node:path')
  const dir = j(tmp(), 'erp-parity-ts-construction')
  return { ...electronMock, app: { ...electronMock.app, getPath: () => dir } }
})

const CONSTRUCTION_CHANNELS = [
  'construction:get',
  'construction:saveBudgetLine',
  'construction:deleteBudgetLine',
  'construction:addChangeOrder',
  'construction:deleteChangeOrder',
  'construction:billDownPayment',
] as const

const WRITTEN = [
  'projects',
  'project_documents',
  'project_billings',
  'project_budget_lines',
  'project_change_orders',
  'items',
  'sales_invoices',
  'sales_invoice_lines',
  'journal_entries',
  'audit_log',
]

const CREATE: Envelope = {
  name: 'Gedung Kantor',
  kind: 'construction',
  customerId: 'cus-1',
  contractValue: '1000000000',
  retentionPct: '5',
  downPaymentPct: '20',
  withholdingRate: '2.65',
}

const CATEGORIES = ['material', 'labour', 'subcontract', 'equipment', 'overhead'] as const

function emptyBudget(): Envelope[] {
  return CATEGORIES.map((category) => ({
    category,
    budget: '0.0000',
    actual: '0.0000',
    usedPct: null,
  }))
}

describe.each(BACKENDS)('construction ($name backend)', (backend) => {
  let rootId = ''
  let staffId = ''

  afterEach(async () => {
    await backend.stop()
  })

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  async function create(over: Envelope = {}): Promise<string> {
    const res = await call('projects:create', { ...CREATE, ...over })
    if (res.ok !== true) throw new Error(`create failed: ${JSON.stringify(res)}`)
    return (res.project as { id: string }).id
  }

  async function summaryOf(id: string): Promise<Envelope> {
    const res = await call('projects:get', { id })
    return res.project as Envelope
  }

  async function line(projectId: string, over: Envelope = {}): Promise<Envelope> {
    const res = await call('construction:saveBudgetLine', {
      projectId,
      category: 'material',
      description: 'Semen',
      qty: '100',
      unitCost: '65000',
      ...over,
    })
    if (res.ok !== true) throw new Error(`saveBudgetLine failed: ${JSON.stringify(res)}`)
    return res.line as Envelope
  }

  async function changeOrder(projectId: string, over: Envelope = {}): Promise<Envelope> {
    const res = await call('construction:addChangeOrder', {
      projectId,
      date: T0,
      description: 'Tambah lantai',
      amount: '100000000',
      ...over,
    })
    if (res.ok !== true) throw new Error(`addChangeOrder failed: ${JSON.stringify(res)}`)
    return res.changeOrder as Envelope
  }

  async function snapshot(): Promise<Record<string, number>> {
    return counts(backend, WRITTEN)
  }

  describe('on any install', () => {
    beforeEach(async () => {
      await backend.start()
      await backend.setNow(T0)
      ;({ rootId, staffId } = await signInBoth(backend))
      await insertCustomer(backend, { id: 'cus-1', code: 'C-1', name: 'PT Maju', at: T0 - DAY })
    })

    // ── get ─────────────────────────────────────────────────────────────

    describe('construction:get', () => {
      it('answers an empty RAB: every category at zero, no change orders', async () => {
        const id = await create()
        const res = await call('construction:get', { projectId: id })
        expect(res).toEqual({ ok: true, budgetLines: [], budget: emptyBudget(), changeOrders: [] })
        expect(Object.keys(res)).toEqual(['ok', 'budgetLines', 'budget', 'changeOrders'])
      })

      it('puts budget against actual: job costs, linked bills, change orders, unassigned', async () => {
        const id = await create()
        await line(id, { qty: '3', unitCost: '100' })
        await line(id, { category: 'labour', description: 'Tukang', qty: '1', unitCost: '0' })
        await line(id, { description: 'Pasir', qty: '1', unitCost: '200' })
        await changeOrder(id, { amount: '50', budgetAmount: '40' })
        const expense = async (category: string, amount: string) =>
          (
            (
              await call('projects:addExpense', {
                projectId: id,
                date: T0,
                description: 'x',
                amount,
                category,
                cashAccountCode: '1100',
              })
            ).cost as Envelope
          ).id
        await expense('material', '100')
        await expense('labour', '7.5')
        const voided = await expense('material', '1000')
        await call('projects:voidCost', { projectId: id, id: voided })
        await insertSupplier(backend, { id: 'sup-1', code: 'S-1', name: 'Toko', at: T0 })
        const bills: Array<[string, string, 'draft' | 'posted' | 'paid' | 'void', string | null]> =
          [
            ['b-posted', '60', 'posted', 'material'],
            ['b-paid', '12.345', 'paid', 'overhead'],
            ['b-draft', '999', 'draft', 'material'],
            ['b-void', '999', 'void', 'material'],
            ['b-none', '33', 'posted', null],
          ]
        for (const [billId, total, status, category] of bills) {
          await insertBill(backend, {
            id: billId,
            supplierId: 'sup-1',
            number: billId,
            total,
            status,
            createdAt: T0,
          })
          await call('projects:linkDocument', {
            projectId: id,
            docType: 'vendor_bill',
            docId: billId,
            ...(category === null ? {} : { category }),
          })
        }
        const res = await call('construction:get', { projectId: id })
        expect(res.budget).toEqual([
          // 160 of 500 = 32.0%.
          { category: 'material', budget: '500.0000', actual: '160.0000', usedPct: '32.0' },
          // No budget: usedPct null even with actual cost.
          { category: 'labour', budget: '0.0000', actual: '7.5000', usedPct: null },
          { category: 'subcontract', budget: '0.0000', actual: '0.0000', usedPct: null },
          { category: 'equipment', budget: '0.0000', actual: '0.0000', usedPct: null },
          { category: 'overhead', budget: '0.0000', actual: '12.3450', usedPct: null },
          { category: 'changeOrders', budget: '40.0000', actual: '0.0000', usedPct: '0.0' },
          { category: 'unassigned', budget: '0.0000', actual: '33.0000', usedPct: null },
        ])
        expect(Object.keys((res.budget as Envelope[])[0] as Envelope)).toEqual([
          'category',
          'budget',
          'actual',
          'usedPct',
        ])
        expect((await summaryOf(id)).budgetTotal).toBe('540.0000')
      })

      it('rounds usedPct half-up to 1 dp', async () => {
        const id = await create()
        await line(id, { qty: '3', unitCost: '1' })
        await line(id, { category: 'labour', description: 'L', qty: '8', unitCost: '1' })
        for (const [category, amount] of [
          ['material', '1'],
          ['labour', '1.5'],
        ] as const) {
          await call('projects:addExpense', {
            projectId: id,
            date: T0,
            description: 'x',
            amount,
            category,
            cashAccountCode: '1100',
          })
        }
        const budget = (await call('construction:get', { projectId: id })).budget as Envelope[]
        // 1/3 = 33.33…% → 33.3; 1.5/8 = 18.75% → 18.8.
        expect(budget.slice(0, 2).map((r) => r.usedPct)).toEqual(['33.3', '18.8'])
      })

      it('answers an empty RAB for an unknown or a services project', async () => {
        const svc = await create({ kind: 'services', name: 'Web' })
        // TS quirk: construction:get only reads; it checks neither that the
        // project exists nor its kind.
        for (const projectId of ['nope', svc]) {
          expect(await call('construction:get', { projectId })).toEqual({
            ok: true,
            budgetLines: [],
            budget: emptyBudget(),
            changeOrders: [],
          })
        }
      })
    })

    // ── budget lines ────────────────────────────────────────────────────

    describe('construction:saveBudgetLine / deleteBudgetLine', () => {
      it('adds lines in sort order (amount at 4 dp, qty as given in canonical form)', async () => {
        const id = await create()
        const res = await call('construction:saveBudgetLine', {
          projectId: id,
          category: 'material',
          description: '  Semen 50kg ',
          qty: '2.50',
          unit: '  sak ',
          unitCost: '65000.00005',
        })
        const l1 = res.line as Envelope
        expect(l1.id).toMatch(NANOID)
        expect(res).toEqual({
          ok: true,
          line: {
            id: l1.id,
            category: 'material',
            description: 'Semen 50kg',
            qty: '2.5',
            unit: 'sak',
            unitCost: '65000.0001',
            // 2.5 × 65000.00005 = 162500.000125 → 162500.0001.
            amount: '162500.0001',
          },
        })
        expect(Object.keys(res)).toEqual(['ok', 'line'])
        expect(Object.keys(l1)).toEqual([
          'id',
          'category',
          'description',
          'qty',
          'unit',
          'unitCost',
          'amount',
        ])
        const l2 = await line(id, {
          category: 'labour',
          description: 'Mandor',
          unit: '  ',
          qty: '1',
        })
        expect(l2).toEqual({
          id: l2.id,
          category: 'labour',
          description: 'Mandor',
          qty: '1',
          unit: null,
          unitCost: '65000.0000',
          amount: '65000.0000',
        })
        expect(
          await backend.sql(
            'SELECT id, project_id, sort, created_at FROM project_budget_lines ORDER BY rowid'
          )
        ).toEqual([
          { id: l1.id, project_id: id, sort: 1, created_at: T0 },
          { id: l2.id, project_id: id, sort: 2, created_at: T0 },
        ])
        const got = await call('construction:get', { projectId: id })
        expect(got.budgetLines).toEqual([l1, l2])
        expect((await summaryOf(id)).budgetTotal).toBe('227500.0001')
        // Budget lines write no audit row.
        expect(await auditFor(backend, ['project_budget_line'])).toEqual([])
      })

      it('edits a line in place; a large line stays exact', async () => {
        const id = await create()
        const l = await line(id)
        const res = await call(
          'construction:saveBudgetLine',
          {
            projectId: id,
            id: l.id,
            category: 'equipment',
            description: 'Crane',
            qty: '12345678.9',
            unitCost: '98765432.1',
          },
          STAFF_WINDOW
        )
        expect(res).toEqual({
          ok: true,
          line: {
            id: l.id,
            category: 'equipment',
            description: 'Crane',
            qty: '12345678.9',
            unit: null,
            unitCost: '98765432.1000',
            amount: '1219326311126352.6900',
          },
        })
        expect(await counts(backend, ['project_budget_lines'])).toEqual({ project_budget_lines: 1 })
      })

      it('refuses another project’s line, an unknown line, bad input and a services project', async () => {
        const a = await create()
        const b = await create({ name: 'B' })
        const svc = await create({ kind: 'services', name: 'Web' })
        const theirs = await line(b)
        const before = await snapshot()
        const save = (over: Envelope) =>
          call('construction:saveBudgetLine', {
            projectId: a,
            category: 'material',
            description: 'x',
            qty: '1',
            unitCost: '1',
            ...over,
          })
        expect(await save({ id: theirs.id })).toEqual(
          moduleError('PROJECT_NOT_FOUND', `budget_line_not_found: ${theirs.id}`)
        )
        expect(await save({ id: 'nope' })).toEqual(
          moduleError('PROJECT_NOT_FOUND', 'budget_line_not_found: nope')
        )
        expect(await save({ description: '   ' })).toEqual(
          moduleError('PROJECT_INVALID_INPUT', 'description_required')
        )
        expect(await save({ qty: '0.000' })).toEqual(
          moduleError('PROJECT_INVALID_INPUT', 'invalid_qty: 0.000')
        )
        expect(await save({ projectId: svc })).toEqual(
          moduleError('PROJECT_INVALID_INPUT', 'project_is_services')
        )
        expect(await save({ projectId: 'nope' })).toEqual(
          moduleError('PROJECT_NOT_FOUND', 'project_not_found: nope')
        )
        expect(await snapshot()).toEqual(before)
        expect(await backend.sql('SELECT description FROM project_budget_lines')).toEqual([
          { description: 'Semen' },
        ])
      })

      it('deletes a line; another project’s or an unknown id is a silent no-op', async () => {
        const a = await create()
        const b = await create({ name: 'B' })
        const mine = await line(a)
        const theirs = await line(b)
        // TS quirk: delete answers ok even when no row matched.
        expect(
          await call('construction:deleteBudgetLine', { projectId: a, id: theirs.id })
        ).toEqual({
          ok: true,
        })
        expect(await call('construction:deleteBudgetLine', { projectId: a, id: 'nope' })).toEqual({
          ok: true,
        })
        expect(await counts(backend, ['project_budget_lines'])).toEqual({ project_budget_lines: 2 })
        const res = await call('construction:deleteBudgetLine', { projectId: a, id: mine.id })
        expect(res).toEqual({ ok: true })
        expect(Object.keys(res)).toEqual(['ok'])
        expect(await backend.sql('SELECT id FROM project_budget_lines')).toEqual([
          { id: theirs.id },
        ])
      })

      it('refuses delete on a services or unknown project', async () => {
        const svc = await create({ kind: 'services', name: 'Web' })
        expect(await call('construction:deleteBudgetLine', { projectId: svc, id: 'x' })).toEqual(
          moduleError('PROJECT_INVALID_INPUT', 'project_is_services')
        )
        expect(await call('construction:deleteBudgetLine', { projectId: 'nope', id: 'x' })).toEqual(
          moduleError('PROJECT_NOT_FOUND', 'project_not_found: nope')
        )
      })
    })

    // ── change orders ───────────────────────────────────────────────────

    describe('construction:addChangeOrder / deleteChangeOrder', () => {
      it('adds to the contract and the budget, audited on the project', async () => {
        const id = await create()
        const res = await call('construction:addChangeOrder', {
          projectId: id,
          date: T0 - DAY,
          description: '  Tambah lantai ',
          amount: '100000000.00005',
          budgetAmount: '80000000',
        })
        const co = res.changeOrder as Envelope
        expect(co.id).toMatch(NANOID)
        const expected = {
          id: co.id,
          number: 'CO-001',
          date: T0 - DAY,
          description: 'Tambah lantai',
          amount: '100000000.0001',
          budgetAmount: '80000000.0000',
        }
        expect(res).toEqual({ ok: true, changeOrder: expected })
        expect(Object.keys(res)).toEqual(['ok', 'changeOrder'])
        expect(Object.keys(co)).toEqual([
          'id',
          'number',
          'date',
          'description',
          'amount',
          'budgetAmount',
        ])
        expect(
          await backend.sql('SELECT project_id, created_at FROM project_change_orders')
        ).toEqual([{ project_id: id, created_at: T0 }])
        expect((await auditFor(backend, ['project']))[1]).toEqual({
          actor: rootId,
          entity: 'project',
          entityId: id,
          action: 'update',
          before: null,
          after: { changeOrder: expected },
        })
        const s = await summaryOf(id)
        expect([s.changeOrdersTotal, s.contractTotal, s.budgetTotal]).toEqual([
          '100000000.0001',
          '1100000000.0001',
          '80000000.0000',
        ])
      })

      it('deducts, numbers by row count and lists by date', async () => {
        const id = await create()
        const a = await changeOrder(id, { date: T0, amount: '5000000' })
        const b = await changeOrder(id, {
          date: T0 - DAY,
          description: 'Kurang',
          amount: '2000000',
          budgetAmount: '1500000',
          deduct: true,
        })
        expect(b).toEqual({
          id: b.id,
          number: 'CO-002',
          date: T0 - DAY,
          description: 'Kurang',
          amount: '-2000000.0000',
          budgetAmount: '-1500000.0000',
        })
        expect((await call('construction:get', { projectId: id })).changeOrders).toEqual([b, a])
        const s = await summaryOf(id)
        expect([s.changeOrdersTotal, s.contractTotal, s.budgetTotal]).toEqual([
          '3000000.0000',
          '1003000000.0000',
          '-1500000.0000',
        ])
        // TS quirk: the number is the row count + 1, so after a delete a
        // new change order can repeat an existing number.
        expect(await call('construction:deleteChangeOrder', { projectId: id, id: a.id })).toEqual({
          ok: true,
        })
        const c = await changeOrder(id)
        expect(c.number).toBe('CO-002')
      })

      it('refuses a change order that takes the contract below what was billed', async () => {
        const id = await create({ retentionPct: '0', downPaymentPct: '0' })
        await call('projects:billProgress', { projectId: id, description: 't', percent: '90' })
        const before = await snapshot()
        expect(
          await call('construction:addChangeOrder', {
            projectId: id,
            date: T0,
            description: 'x',
            amount: '100000000.0001',
            deduct: true,
          })
        ).toEqual(moduleError('PROJECT_CONFLICT', 'contract_below_billed'))
        expect(await snapshot()).toEqual(before)
        const co = await changeOrder(id, { amount: '50000000' })
        await call('projects:billProgress', {
          projectId: id,
          description: 't',
          amount: '150000000',
        })
        expect(await call('construction:deleteChangeOrder', { projectId: id, id: co.id })).toEqual(
          moduleError('PROJECT_CONFLICT', 'contract_below_billed')
        )
        expect(await counts(backend, ['project_change_orders'])).toEqual({
          project_change_orders: 1,
        })
      })

      it('refuses bad input, a closed or services project, and another project’s change order', async () => {
        const a = await create()
        const b = await create({ name: 'B' })
        const svc = await create({ kind: 'services', name: 'Web' })
        const theirs = await changeOrder(b)
        const add = (over: Envelope) =>
          call('construction:addChangeOrder', {
            projectId: a,
            date: T0,
            description: 'x',
            amount: '1',
            ...over,
          })
        const before = await snapshot()
        expect(await add({ description: '  ' })).toEqual(
          moduleError('PROJECT_INVALID_INPUT', 'description_required')
        )
        expect(await add({ amount: '0' })).toEqual(
          moduleError('PROJECT_INVALID_INPUT', 'invalid_amount: 0')
        )
        expect(await add({ projectId: svc })).toEqual(
          moduleError('PROJECT_INVALID_INPUT', 'project_is_services')
        )
        expect(await add({ projectId: 'nope' })).toEqual(
          moduleError('PROJECT_NOT_FOUND', 'project_not_found: nope')
        )
        expect(
          await call('construction:deleteChangeOrder', { projectId: a, id: theirs.id })
        ).toEqual(moduleError('PROJECT_NOT_FOUND', `change_order_not_found: ${theirs.id}`))
        expect(
          await call('construction:deleteChangeOrder', { projectId: svc, id: theirs.id })
        ).toEqual(moduleError('PROJECT_INVALID_INPUT', 'project_is_services'))
        expect(await snapshot()).toEqual(before)
        await call('projects:update', { id: a, status: 'completed' })
        const closed = await snapshot()
        expect(await add({})).toEqual(moduleError('PROJECT_CONFLICT', 'project_not_active'))
        expect(await snapshot()).toEqual(closed)
      })

      it('deletes a change order without an audit row', async () => {
        const id = await create()
        const co = await changeOrder(id)
        const audits = (await auditFor(backend, ['project'])).length
        const res = await call(
          'construction:deleteChangeOrder',
          { projectId: id, id: co.id },
          STAFF_WINDOW
        )
        expect(res).toEqual({ ok: true })
        expect(Object.keys(res)).toEqual(['ok'])
        expect(await counts(backend, ['project_change_orders'])).toEqual({
          project_change_orders: 0,
        })
        expect((await auditFor(backend, ['project'])).length).toBe(audits)
        expect((await summaryOf(id)).contractTotal).toBe('1000000000.0000')
      })
    })

    // ── down payment ────────────────────────────────────────────────────

    describe('construction:billDownPayment', () => {
      it('bills contract × down payment % once, as a draft on the PROJ-DP item', async () => {
        const id = await create()
        await changeOrder(id, { amount: '100000000' })
        const res = await call('construction:billDownPayment', {
          projectId: id,
          issuedAtUtc: T0 - 60,
        })
        const b = res.billing as Envelope
        expect(b.id).toMatch(NANOID)
        const expected = {
          id: b.id,
          kind: 'down_payment',
          description: 'Uang muka 20%',
          gross: '220000000.0000',
          retention: '0.0000',
          dpRecovery: '0.0000',
          invoiceId: b.invoiceId,
          documentNumber: 'INV-001/2027',
          invoiceStatus: 'draft',
          createdAt: T0,
        }
        expect(res).toEqual({ ok: true, billing: expected })
        expect(Object.keys(res)).toEqual(['ok', 'billing'])
        expect(
          await backend.sql(
            `SELECT s.subtotal, s.tax_amount, s.total, s.status, s.issued_at_utc, i.sku, i.name, i.uom, i.item_type
               FROM sales_invoices s JOIN sales_invoice_lines l ON l.sales_invoice_id = s.id
               JOIN items i ON i.id = l.item_id`
          )
        ).toEqual([
          {
            subtotal: '220000000.0000',
            tax_amount: '24200000.0000',
            total: '244200000.0000',
            status: 'draft',
            issued_at_utc: T0 - 60,
            sku: 'PROJ-DP',
            name: 'Uang muka proyek',
            uom: 'paket',
            item_type: 'service',
          },
        ])
        expect(await backend.sql('SELECT doc_type, doc_id FROM project_documents')).toEqual([
          { doc_type: 'sales_invoice', doc_id: b.invoiceId },
        ])
        expect(await journalsFor(backend, b.invoiceId as string)).toEqual([])
        expect(await auditFor(backend, ['project_billing'])).toEqual([
          {
            actor: rootId,
            entity: 'project_billing',
            entityId: b.id,
            action: 'create',
            before: null,
            after: expected,
          },
        ])
        const s = await summaryOf(id)
        expect([s.downPaymentBilled, s.downPaymentOutstanding, s.billedGross]).toEqual([
          '220000000.0000',
          '220000000.0000',
          '0.0000',
        ])
        const before = await snapshot()
        expect(await call('construction:billDownPayment', { projectId: id })).toEqual(
          moduleError('PROJECT_CONFLICT', 'down_payment_already_billed')
        )
        expect(await snapshot()).toEqual(before)
      })

      it('rounds the amount half-up to 2 dp and the % in the description to a whole number', async () => {
        const id = await create({ contractValue: '1000.1', downPaymentPct: '12.5' })
        const b = (await call('construction:billDownPayment', { projectId: id }))
          .billing as Envelope
        // 1000.1 × 12.5% = 125.0125 → 125.01; 12.5 → "13".
        expect([b.gross, b.description]).toEqual(['125.0100', 'Uang muka 13%'])
      })

      it('recovers the down payment from later termins, capped at what is outstanding', async () => {
        const id = await create()
        await call('construction:billDownPayment', { projectId: id })
        const t1 = (
          await call('projects:billProgress', { projectId: id, description: 'T1', percent: '50' })
        ).billing as Envelope
        // gross 500 000 000; retention 5% = 25 000 000; recovery 20% = 100 000 000.
        expect([t1.gross, t1.retention, t1.dpRecovery]).toEqual([
          '500000000.0000',
          '25000000.0000',
          '100000000.0000',
        ])
        expect(
          await backend.sql('SELECT subtotal FROM sales_invoices WHERE id = ?', [t1.invoiceId])
        ).toEqual([{ subtotal: '375000000.0000' }])
        await backend.exec('UPDATE projects SET down_payment_pct = ? WHERE id = ?', ['30', id])
        const t2 = (
          await call('projects:billProgress', { projectId: id, description: 'T2', percent: '50' })
        ).billing as Envelope
        // 30% of 500 000 000 = 150 000 000, capped at the 100 000 000 left.
        expect(t2.dpRecovery).toBe('100000000.0000')
        const s = await summaryOf(id)
        expect([s.downPaymentBilled, s.downPaymentOutstanding, s.billedGross, s.billedPct]).toEqual(
          ['200000000.0000', '0.0000', '1000000000.0000', '100.00']
        )
      })

      it('refuses after a termin, at 0 %, on a zero contract, closed or services projects', async () => {
        const termin = await create()
        await call('projects:billProgress', { projectId: termin, description: 't', percent: '1' })
        const noDp = await create({ name: 'NoDP', downPaymentPct: '0' })
        const zero = await create({ name: 'Zero', contractValue: '0' })
        const closed = await create({ name: 'Closed' })
        await call('projects:update', { id: closed, status: 'cancelled' })
        const svc = await create({ kind: 'services', name: 'Web' })
        const before = await snapshot()
        const dp = (projectId: string) => call('construction:billDownPayment', { projectId })
        expect(await dp(termin)).toEqual(moduleError('PROJECT_CONFLICT', 'termin_already_billed'))
        expect(await dp(noDp)).toEqual(
          moduleError('PROJECT_INVALID_INPUT', 'down_payment_pct_is_zero')
        )
        expect(await dp(zero)).toEqual(moduleError('PROJECT_INVALID_INPUT', 'contract_is_zero'))
        expect(await dp(closed)).toEqual(moduleError('PROJECT_CONFLICT', 'project_not_active'))
        expect(await dp(svc)).toEqual(moduleError('PROJECT_INVALID_INPUT', 'project_is_services'))
        expect(await dp('nope')).toEqual(
          moduleError('PROJECT_NOT_FOUND', 'project_not_found: nope')
        )
        expect(await snapshot()).toEqual(before)
      })
    })

    // ── withholding on a construction project ───────────────────────────

    describe('projects:recordWithholding on a construction project', () => {
      it('records PPh 4(2) final: Dr 5810 Beban PPh Final, counted as a cost', async () => {
        const id = await create({ retentionPct: '0', downPaymentPct: '0' })
        const b = (
          await call('projects:billProgress', { projectId: id, description: 't', percent: '10' })
        ).billing as Envelope
        expect((await call('sales:postInvoice', { invoiceId: b.invoiceId })).ok).toBe(true)
        expect(
          await call('projects:recordWithholding', { projectId: id, invoiceId: b.invoiceId })
        ).toEqual({ ok: true })
        const pays = await backend.sql<{ id: string; amount: string; method: string }>(
          'SELECT id, amount, method FROM payments_received'
        )
        // 100 000 000 × 2.65% = 2 650 000.
        expect(pays.map((p) => [p.amount, p.method])).toEqual([
          ['2650000.0000', 'withholding_pph42'],
        ])
        expect((await journalsFor(backend, pays[0]?.id as string))[0]?.lines).toEqual([
          { code: '1200', debit: '0.0000', credit: '2650000.0000' },
          { code: '5810', debit: '2650000.0000', credit: '0.0000' },
        ])
        const s = await summaryOf(id)
        expect([s.revenue, s.costs, s.profit]).toEqual([
          '100000000.0000',
          '2650000.0000',
          '97350000.0000',
        ])
      })
    })

    // ── validation ──────────────────────────────────────────────────────

    describe('request validation', () => {
      const long = (n: number) => 'x'.repeat(n)
      const budgetLine = (over: Envelope): Envelope => ({
        projectId: 'p',
        category: 'material',
        description: 'x',
        qty: '1',
        unitCost: '1',
        ...over,
      })
      const co = (over: Envelope): Envelope => ({
        projectId: 'p',
        date: T0,
        description: 'x',
        amount: '1',
        ...over,
      })
      const CASES: Array<[string, unknown]> = [
        ['construction:get', {}],
        ['construction:get', { projectId: '' }],
        ['construction:get', { projectId: 5 }],
        ['construction:saveBudgetLine', budgetLine({ projectId: '' })],
        ['construction:saveBudgetLine', budgetLine({ id: 5 })],
        ['construction:saveBudgetLine', budgetLine({ category: 'unassigned' })],
        ['construction:saveBudgetLine', budgetLine({ description: '' })],
        ['construction:saveBudgetLine', budgetLine({ description: long(201) })],
        ['construction:saveBudgetLine', budgetLine({ qty: '-1' })],
        ['construction:saveBudgetLine', budgetLine({ qty: 1 })],
        ['construction:saveBudgetLine', budgetLine({ unit: long(21) })],
        ['construction:saveBudgetLine', budgetLine({ unitCost: undefined })],
        ['construction:saveBudgetLine', budgetLine({ unitCost: '1e2' })],
        ['construction:deleteBudgetLine', { projectId: 'p' }],
        ['construction:deleteBudgetLine', { projectId: 'p', id: '' }],
        ['construction:addChangeOrder', co({ date: undefined })],
        ['construction:addChangeOrder', co({ date: -1 })],
        ['construction:addChangeOrder', co({ description: '' })],
        ['construction:addChangeOrder', co({ description: long(301) })],
        ['construction:addChangeOrder', co({ amount: '-5' })],
        ['construction:addChangeOrder', co({ budgetAmount: '-5' })],
        ['construction:addChangeOrder', co({ deduct: 'yes' })],
        ['construction:deleteChangeOrder', { id: 'c' }],
        ['construction:billDownPayment', {}],
        ['construction:billDownPayment', { projectId: 'p', issuedAtUtc: 1.5 }],
      ]

      it('refuses each malformed payload with IPC_VALIDATION_FAILED, writing nothing', async () => {
        await create()
        const before = await snapshot()
        for (const [channel, payload] of CASES) {
          const res = await call(channel, payload)
          expect([channel, res.ok, res.code, typeof res.message]).toEqual([
            channel,
            false,
            'IPC_VALIDATION_FAILED',
            'string',
          ])
        }
        expect(await snapshot()).toEqual(before)
      })
    })

    // ── guard ───────────────────────────────────────────────────────────

    describe('IPC guard', () => {
      it('answers UNAUTHENTICATED without a session', async () => {
        for (const channel of CONSTRUCTION_CHANNELS) {
          expect(await call(channel, {}, GUEST_WINDOW)).toEqual(unauthenticated(channel))
        }
      })

      it('lets a staff user (role user) work on the RAB', async () => {
        const id = await create()
        const res = await call(
          'construction:saveBudgetLine',
          { projectId: id, category: 'overhead', description: 'x', qty: '1', unitCost: '1' },
          STAFF_WINDOW
        )
        expect(res.ok).toBe(true)
        const co = await call(
          'construction:addChangeOrder',
          { projectId: id, date: T0, description: 'x', amount: '1' },
          STAFF_WINDOW
        )
        expect(co.ok).toBe(true)
        expect((await auditFor(backend, ['project']))[1]?.actor).toBe(staffId)
      })
    })
  })
})
