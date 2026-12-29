/**
 * Parity — projects (add-on `projects` or `construction`): projects:list,
 * get, create, update, linkDocument, unlinkDocument, billProgress,
 * releaseRetention, saveTask, deleteTask, billMilestone, addExpense,
 * issueMaterial, voidCost, recordWithholding.
 *
 * Runs against the Rust core.
 *
 * Covered:
 *   - create / update: PRJ- / KON- codes (max numeric suffix + 1), money
 *     at 4 dp, percentages at 2 dp half-up (max 100), construction forced
 *     to billing type 'fixed', the contract never below what was billed,
 *     audit rows with the full summary (update: before and after);
 *   - list (code order, kind filter) and get (documents, billings, tasks,
 *     cost entries, ledger profit);
 *   - link / unlink invoices and bills (customer check, one project per
 *     document, bill categories, billing invoices stay linked);
 *   - progress billing: percent or amount, 2-dp half-up gross and
 *     retention, the contract cap, voided invoices no longer counting,
 *     draft invoices on the PROJ-TERMIN service item; retention release;
 *   - tasks and milestones (sort order, billed milestones locked);
 *   - job costs: expenses (Dr expense / Cr cash), stock issued at average
 *     cost (Dr 5150 / Cr 1300), voids reversing the journal and stock;
 *   - withholding PPh 23 from a project invoice (sales errors mapped to
 *     PROJECT_CONFLICT);
 *   - records scoped by project: a task / cost of project B addressed
 *     through project A is not found;
 *   - request validation and the IPC guard (sign-in; staff may work);
 *     services and construction projects both work on any install.
 *
 * Every instant is T0 (2027-01-15T08:00Z) or close to it: the same local
 * day from UTC-8 to UTC+14 (document numbers are yearly; the period lock
 * is a local day).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ADMIN_WINDOW,
  DAY,
  insertAccount,
  insertBill,
  insertCustomer,
  insertInvoice,
  insertSupplier,
  invokeOutcome,
  STAFF_WINDOW,
  signInBoth,
} from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import {
  auditFor,
  counts,
  GUEST_WINDOW,
  insertMainWarehouse,
  insertSellItem,
  insertStock,
  journalsFor,
  MAIN_WH,
  moduleError,
  NANOID,
  stockOf,
  unauthenticated,
} from './projects-kit'

const PROJECT_CHANNELS = [
  'projects:list',
  'projects:get',
  'projects:create',
  'projects:update',
  'projects:linkDocument',
  'projects:unlinkDocument',
  'projects:billProgress',
  'projects:releaseRetention',
  'projects:saveTask',
  'projects:deleteTask',
  'projects:billMilestone',
  'projects:addExpense',
  'projects:issueMaterial',
  'projects:voidCost',
  'projects:recordWithholding',
] as const

/** Tables a refused call must leave untouched. */
const WRITTEN = [
  'projects',
  'project_documents',
  'project_billings',
  'project_tasks',
  'project_costs',
  'items',
  'sales_invoices',
  'sales_invoice_lines',
  'payments_received',
  'stock_movements',
  'stock_levels',
  'journal_entries',
  'journal_entry_lines',
  'audit_log',
]

const SUMMARY_KEYS = [
  'id',
  'code',
  'name',
  'kind',
  'customerId',
  'customerName',
  'status',
  'contractValue',
  'changeOrdersTotal',
  'contractTotal',
  'retentionPct',
  'taxRate',
  'billingType',
  'retainerAmount',
  'downPaymentPct',
  'withholdingRate',
  'startDate',
  'endDate',
  'notes',
  'billedGross',
  'billedPct',
  'retentionHeld',
  'downPaymentBilled',
  'downPaymentOutstanding',
  'budgetTotal',
  'tasksDone',
  'tasksTotal',
  'revenue',
  'costs',
  'labourCost',
  'profit',
]

const CREATE: Envelope = {
  name: 'Website',
  kind: 'services',
  customerId: 'cus-1',
  contractValue: '100000000',
  retentionPct: '5',
  withholdingRate: '2',
}

function summary(over: Envelope & { id: unknown }): Envelope {
  return {
    code: 'PRJ-0001',
    name: 'Website',
    kind: 'services',
    customerId: 'cus-1',
    customerName: 'PT Maju',
    status: 'active',
    contractValue: '100000000.0000',
    changeOrdersTotal: '0.0000',
    contractTotal: '100000000.0000',
    retentionPct: '5.00',
    taxRate: '11',
    billingType: 'fixed',
    retainerAmount: '0.0000',
    downPaymentPct: '0.00',
    withholdingRate: '2.00',
    startDate: null,
    endDate: null,
    notes: null,
    billedGross: '0.0000',
    billedPct: '0.00',
    retentionHeld: '0.0000',
    downPaymentBilled: '0.0000',
    downPaymentOutstanding: '0.0000',
    budgetTotal: '0.0000',
    tasksDone: 0,
    tasksTotal: 0,
    revenue: '0.0000',
    costs: '0.0000',
    labourCost: '0.0000',
    profit: '0.0000',
    ...over,
  }
}

function billing(over: Envelope): Envelope {
  return {
    kind: 'progress',
    retention: '0.0000',
    dpRecovery: '0.0000',
    invoiceStatus: 'draft',
    createdAt: T0,
    ...over,
  }
}

describe.each(BACKENDS)('projects ($name backend)', (backend) => {
  let rootId = ''
  let staffId = ''

  afterEach(async () => {
    await backend.stop()
  })

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  async function create(over: Envelope = {}, sender = ADMIN_WINDOW): Promise<string> {
    const res = await call('projects:create', { ...CREATE, ...over }, sender)
    if (res.ok !== true) throw new Error(`create failed: ${JSON.stringify(res)}`)
    return (res.project as { id: string }).id
  }

  async function get(id: string): Promise<Envelope> {
    const res = await call('projects:get', { id })
    if (res.ok !== true) throw new Error(`get failed: ${JSON.stringify(res)}`)
    return res.project as Envelope
  }

  async function bill(projectId: string, over: Envelope = {}): Promise<Envelope> {
    const res = await call('projects:billProgress', {
      projectId,
      description: 'Termin',
      ...over,
    })
    if (res.ok !== true) throw new Error(`billProgress failed: ${JSON.stringify(res)}`)
    return res.billing as Envelope
  }

  async function postInvoice(invoiceId: string): Promise<void> {
    const res = await call('sales:postInvoice', { invoiceId })
    if (res.ok !== true) throw new Error(`post failed: ${JSON.stringify(res)}`)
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
      await insertCustomer(backend, { id: 'cus-2', code: 'C-2', name: 'CV Lain', at: T0 - DAY })
    })

    // ── create ──────────────────────────────────────────────────────────

    describe('projects:create', () => {
      it('creates a services project, audited with its summary', async () => {
        const res = await call('projects:create', {
          ...CREATE,
          name: '  Website  ',
          startDate: T0,
          endDate: T0 + 30 * DAY,
          notes: '  catatan ',
        })
        const project = res.project as Envelope
        const id = project.id as string
        expect(id).toMatch(NANOID)
        const expected = summary({
          id,
          startDate: T0,
          endDate: T0 + 30 * DAY,
          notes: 'catatan',
        })
        expect(res).toEqual({ ok: true, project: expected })
        expect(Object.keys(res)).toEqual(['ok', 'project'])
        expect(Object.keys(project)).toEqual(SUMMARY_KEYS)
        expect(
          await backend.sql(
            `SELECT id, code, name, kind, customer_id, status, contract_value, retention_pct, tax_rate,
                    billing_type, retainer_amount, down_payment_pct, withholding_rate, start_date,
                    end_date, notes, created_at, updated_at FROM projects`
          )
        ).toEqual([
          {
            id,
            code: 'PRJ-0001',
            name: 'Website',
            kind: 'services',
            customer_id: 'cus-1',
            status: 'active',
            contract_value: '100000000.0000',
            retention_pct: '5.00',
            tax_rate: '11',
            billing_type: 'fixed',
            retainer_amount: '0.0000',
            down_payment_pct: '0.00',
            withholding_rate: '2.00',
            start_date: T0,
            end_date: T0 + 30 * DAY,
            notes: 'catatan',
            created_at: T0,
            updated_at: T0,
          },
        ])
        expect(await auditFor(backend, ['project'])).toEqual([
          {
            actor: rootId,
            entity: 'project',
            entityId: id,
            action: 'create',
            before: null,
            after: expected,
          },
        ])
      })

      it('keeps the services billing type and retainer, defaults tax 11 and the rest to zero', async () => {
        const res = await call('projects:create', {
          name: 'Retainer',
          kind: 'services',
          customerId: 'cus-2',
          contractValue: '0',
          billingType: 'retainer',
          retainerAmount: '7500000.5',
          taxRate: '0',
          notes: '   ',
        })
        expect(res).toEqual({
          ok: true,
          project: summary({
            id: (res.project as Envelope).id,
            name: 'Retainer',
            customerId: 'cus-2',
            customerName: 'CV Lain',
            contractValue: '0.0000',
            contractTotal: '0.0000',
            retentionPct: '0.00',
            taxRate: '0',
            billingType: 'retainer',
            retainerAmount: '7500000.5000',
            withholdingRate: '0.00',
          }),
        })
      })

      it('numbers construction projects KON- and forces billing type fixed', async () => {
        await create()
        const res = await call('projects:create', {
          ...CREATE,
          name: 'Gedung',
          kind: 'construction',
          billingType: 'time',
          downPaymentPct: '20',
        })
        expect(res).toEqual({
          ok: true,
          project: summary({
            id: (res.project as Envelope).id,
            code: 'KON-0001',
            name: 'Gedung',
            kind: 'construction',
            billingType: 'fixed',
            downPaymentPct: '20.00',
          }),
        })
        const third = await call('projects:create', CREATE)
        expect((third.project as Envelope).code).toBe('PRJ-0002')
      })

      it('takes the next code after the highest numeric suffix', async () => {
        await backend.exec(
          `INSERT INTO projects (id, code, name, customer_id, created_at, updated_at)
           VALUES ('p-9', 'PRJ-0009', 'Lama', 'cus-1', 0, 0), ('p-x', 'PRJ-ABCD', 'Aneh', 'cus-1', 0, 0)`
        )
        const res = await call('projects:create', CREATE)
        expect((res.project as Envelope).code).toBe('PRJ-0010')
      })

      it('rounds percentages half-up to 2 dp and money to 4 dp; large values exact', async () => {
        const res = await call('projects:create', {
          ...CREATE,
          contractValue: '999999999999999.99995',
          retentionPct: '2.555',
          downPaymentPct: '2.545',
          withholdingRate: '100',
        })
        const p = res.project as Envelope
        expect([p.contractValue, p.retentionPct, p.downPaymentPct, p.withholdingRate]).toEqual([
          '1000000000000000.0000',
          '2.56',
          '2.55',
          '100.00',
        ])
      })

      const REFUSALS: Array<[string, Envelope, Envelope]> = [
        ['a blank name', { name: '   ' }, moduleError('PROJECT_INVALID_INPUT', 'name_required')],
        [
          'an unknown customer',
          { customerId: 'nope' },
          moduleError('PROJECT_INVALID_INPUT', 'customer_not_found: nope'),
        ],
        [
          'a deleted customer',
          { customerId: 'cus-del' },
          moduleError('PROJECT_INVALID_INPUT', 'customer_not_found: cus-del'),
        ],
        [
          'retention above 100',
          { retentionPct: '100.01' },
          moduleError('PROJECT_INVALID_INPUT', 'invalid_retention_pct: 100.01'),
        ],
        [
          'a down payment above 100',
          { downPaymentPct: '101' },
          moduleError('PROJECT_INVALID_INPUT', 'invalid_down_payment_pct: 101'),
        ],
        [
          'withholding above 100',
          { withholdingRate: '250' },
          moduleError('PROJECT_INVALID_INPUT', 'invalid_withholding_rate: 250'),
        ],
      ]

      for (const [name, over, error] of REFUSALS) {
        it(`refuses ${name}, writing nothing`, async () => {
          await backend.exec(
            "INSERT INTO customers (id, code, name, default_currency, created_at, updated_at, deleted_at) VALUES ('cus-del', 'C-D', 'Gone', 'IDR', 0, 0, 1)"
          )
          const before = await snapshot()
          expect(await call('projects:create', { ...CREATE, ...over })).toEqual(error)
          expect(await snapshot()).toEqual(before)
        })
      }
    })

    // ── list / get ──────────────────────────────────────────────────────

    describe('projects:list / projects:get', () => {
      it('answers an empty list', async () => {
        const res = await call('projects:list', {})
        expect(res).toEqual({ ok: true, projects: [] })
        expect(Object.keys(res)).toEqual(['ok', 'projects'])
      })

      it('lists by code, with the kind filter', async () => {
        const kon = await create({ kind: 'construction', name: 'Gedung' })
        const a = await create({ name: 'A' })
        const b = await create({ name: 'B', customerId: 'cus-2' })
        const all = await call('projects:list', {})
        expect((all.projects as Envelope[]).map((p) => [p.code, p.id])).toEqual([
          ['KON-0001', kon],
          ['PRJ-0001', a],
          ['PRJ-0002', b],
        ])
        expect((all.projects as Envelope[])[2]).toEqual(
          summary({
            id: b,
            code: 'PRJ-0002',
            name: 'B',
            customerId: 'cus-2',
            customerName: 'CV Lain',
          })
        )
        const services = await call('projects:list', { kind: 'services' })
        expect((services.projects as Envelope[]).map((p) => p.id)).toEqual([a, b])
        const construction = await call('projects:list', { kind: 'construction' })
        expect((construction.projects as Envelope[]).map((p) => p.id)).toEqual([kon])
      })

      it('answers PROJECT_NOT_FOUND for an unknown id', async () => {
        expect(await call('projects:get', { id: 'nope' })).toEqual(
          moduleError('PROJECT_NOT_FOUND', 'project_not_found: nope')
        )
      })

      it('answers the detail with empty collections', async () => {
        const id = await create()
        const res = await call('projects:get', { id })
        expect(res).toEqual({
          ok: true,
          project: { ...summary({ id }), documents: [], billings: [], tasks: [], costEntries: [] },
        })
        expect(Object.keys(res.project as Envelope)).toEqual([
          ...SUMMARY_KEYS,
          'documents',
          'billings',
          'tasks',
          'costEntries',
        ])
      })
    })

    // ── update ──────────────────────────────────────────────────────────

    describe('projects:update', () => {
      it('merges the given fields, audited with before and after', async () => {
        const id = await create({ notes: 'lama', startDate: T0 })
        await backend.setNow(T0 + 120)
        const res = await call('projects:update', {
          id,
          name: '  Website v2 ',
          status: 'completed',
          contractValue: '150000000.12345',
          retentionPct: '7.5',
          taxRate: '12',
          billingType: 'time',
          retainerAmount: '1',
          downPaymentPct: '0',
          withholdingRate: '4',
          endDate: T0 + DAY,
          notes: null,
        })
        const after = summary({
          id,
          name: 'Website v2',
          status: 'completed',
          contractValue: '150000000.1235',
          contractTotal: '150000000.1235',
          retentionPct: '7.50',
          taxRate: '12',
          billingType: 'time',
          retainerAmount: '1.0000',
          withholdingRate: '4.00',
          startDate: T0,
          endDate: T0 + DAY,
          notes: null,
        })
        expect(res).toEqual({ ok: true, project: after })
        expect(Object.keys(res.project as Envelope)).toEqual(SUMMARY_KEYS)
        expect(await backend.sql('SELECT updated_at, created_at FROM projects')).toEqual([
          { updated_at: T0 + 120, created_at: T0 },
        ])
        const audit = await auditFor(backend, ['project'])
        expect(audit[1]).toEqual({
          actor: rootId,
          entity: 'project',
          entityId: id,
          action: 'update',
          before: summary({ id, notes: 'lama', startDate: T0 }),
          after,
        })
      })

      it('keeps every field when only the id is given', async () => {
        const id = await create({ notes: 'x', startDate: T0 })
        const res = await call('projects:update', { id }, STAFF_WINDOW)
        expect(res).toEqual({ ok: true, project: summary({ id, notes: 'x', startDate: T0 }) })
        expect((await auditFor(backend, ['project']))[1]?.actor).toBe(staffId)
      })

      it('keeps a construction project on billing type fixed', async () => {
        const id = await create({ kind: 'construction' })
        const res = await call('projects:update', { id, billingType: 'retainer' })
        expect((res.project as Envelope).billingType).toBe('fixed')
      })

      it('refuses a contract below what was billed, writing nothing', async () => {
        const id = await create()
        await bill(id, { amount: '60000000' })
        const before = await snapshot()
        expect(await call('projects:update', { id, contractValue: '59999999.9999' })).toEqual(
          moduleError('PROJECT_CONFLICT', 'contract_below_billed')
        )
        expect(await snapshot()).toEqual(before)
        const ok = await call('projects:update', { id, contractValue: '60000000' })
        expect((ok.project as Envelope).billedPct).toBe('100.00')
      })

      const REFUSALS: Array<[string, Envelope, Envelope]> = [
        [
          'an unknown id',
          { id: 'nope' },
          moduleError('PROJECT_NOT_FOUND', 'project_not_found: nope'),
        ],
        ['a blank name', { name: ' ' }, moduleError('PROJECT_INVALID_INPUT', 'name_required')],
        [
          'retention above 100',
          { retentionPct: '100.5' },
          moduleError('PROJECT_INVALID_INPUT', 'invalid_retention_pct: 100.5'),
        ],
        [
          'a down payment above 100',
          { downPaymentPct: '200' },
          moduleError('PROJECT_INVALID_INPUT', 'invalid_down_payment_pct: 200'),
        ],
        [
          'withholding above 100',
          { withholdingRate: '101' },
          moduleError('PROJECT_INVALID_INPUT', 'invalid_withholding_rate: 101'),
        ],
      ]

      for (const [name, over, error] of REFUSALS) {
        it(`refuses ${name}, writing nothing`, async () => {
          const id = await create()
          const before = await snapshot()
          expect(await call('projects:update', { id, ...over })).toEqual(error)
          expect(await snapshot()).toEqual(before)
          expect(await backend.sql('SELECT name, retention_pct FROM projects')).toEqual([
            { name: 'Website', retention_pct: '5.00' },
          ])
        })
      }
    })

    // ── documents ───────────────────────────────────────────────────────

    describe('projects:linkDocument / projects:unlinkDocument', () => {
      async function docs(): Promise<void> {
        await insertInvoice(backend, {
          id: 'inv-1',
          customerId: 'cus-1',
          number: 'INV-X1',
          total: '1110',
          status: 'draft',
          createdAt: T0 - 2 * DAY,
        })
        await insertInvoice(backend, {
          id: 'inv-2',
          customerId: 'cus-2',
          number: 'INV-X2',
          total: '5',
          status: 'draft',
          createdAt: T0,
        })
        await insertInvoice(backend, {
          id: 'inv-del',
          customerId: 'cus-1',
          number: 'INV-D',
          total: '5',
          status: 'draft',
          createdAt: T0,
          deletedAt: T0,
        })
        await insertSupplier(backend, { id: 'sup-1', code: 'S-1', name: 'Toko Besi', at: T0 })
        await insertBill(backend, {
          id: 'bill-1',
          supplierId: 'sup-1',
          number: 'BILL-1',
          total: '2200',
          taxAmount: '200',
          status: 'posted',
          postedAt: T0 - DAY,
          createdAt: T0 - DAY,
        })
      }

      it('links an invoice and a bill (with its category); get shows them by date', async () => {
        await docs()
        const id = await create()
        const res = await call('projects:linkDocument', {
          projectId: id,
          docType: 'sales_invoice',
          docId: 'inv-1',
          category: 'labour',
        })
        expect(res).toEqual({ ok: true })
        expect(Object.keys(res)).toEqual(['ok'])
        expect(
          await call('projects:linkDocument', {
            projectId: id,
            docType: 'vendor_bill',
            docId: 'bill-1',
            category: 'material',
          })
        ).toEqual({ ok: true })
        expect(
          await backend.sql(
            'SELECT project_id, doc_type, doc_id, category, created_at FROM project_documents ORDER BY rowid'
          )
        ).toEqual([
          // An invoice never carries a category.
          {
            project_id: id,
            doc_type: 'sales_invoice',
            doc_id: 'inv-1',
            category: null,
            created_at: T0,
          },
          {
            project_id: id,
            doc_type: 'vendor_bill',
            doc_id: 'bill-1',
            category: 'material',
            created_at: T0,
          },
        ])
        const detail = await get(id)
        expect(detail.documents).toEqual([
          {
            docType: 'sales_invoice',
            docId: 'inv-1',
            documentNumber: 'INV-X1',
            partyName: 'PT Maju',
            status: 'draft',
            date: T0 - 2 * DAY,
            subtotal: '1110',
            total: '1110',
            category: null,
            balance: null,
            withheld: '0.0000',
          },
          {
            docType: 'vendor_bill',
            docId: 'bill-1',
            documentNumber: 'BILL-1',
            partyName: 'Toko Besi',
            status: 'posted',
            date: T0 - DAY,
            subtotal: '2200',
            total: '2200',
            category: 'material',
            balance: null,
            withheld: null,
          },
        ])
        // Linking writes no audit row.
        expect(await auditFor(backend, ['project_document'])).toEqual([])
      })

      it('profit = revenue of linked invoices − linked bills, booked costs and labour; voids drop out', async () => {
        const must = async (channel: string, payload: unknown): Promise<Envelope> => {
          const res = await call(channel, payload)
          if (res.ok !== true) throw new Error(`${channel} failed: ${JSON.stringify(res)}`)
          return res
        }
        const figures = async (id: string) => {
          const p = await get(id)
          return [p.revenue, p.costs, p.labourCost, p.profit]
        }
        await insertMainWarehouse(backend)
        await insertSupplier(backend, { id: 'sup-1', code: 'S-1', name: 'Toko Bangunan', at: T0 })
        await insertSellItem(backend, { id: 'semen', sku: 'SEMEN', name: 'Semen' })
        await insertSellItem(backend, {
          id: 'tukang',
          sku: 'TUKANG',
          name: 'Upah tukang',
          itemType: 'service',
        })
        const id = await create()
        const other = await create({ name: 'Lain' })
        const termin = await bill(id, { percent: '10' })
        // A draft invoice earns nothing yet.
        expect(await figures(id)).toEqual(['0.0000', '0.0000', '0.0000', '0.0000'])
        await postInvoice(termin.invoiceId as string)

        const newBill = async (lines: unknown[], extra: Envelope = {}): Promise<string> => {
          const res = await must('purchasing:createVendorBill', {
            supplierId: 'sup-1',
            currencyCode: 'IDR',
            lines,
            ...extra,
          })
          return (res.vendorBill as { id: string }).id
        }
        const link = (docId: string) =>
          must('projects:linkDocument', { projectId: id, docType: 'vendor_bill', docId })
        const cost = await newBill([
          { itemId: 'semen', qty: '40', unitCost: '60000', taxRate: '11' },
          { itemId: 'tukang', qty: '1', unitCost: '4000000', taxRate: '0' },
        ])
        await link(cost)
        // A linked draft costs nothing; a posted bill without a link neither.
        expect(await figures(id)).toEqual(['9500000.0000', '0.0000', '0.0000', '9500000.0000'])
        const loose = await newBill([{ itemId: 'tukang', qty: '1', unitCost: '7', taxRate: '0' }])
        await must('purchasing:postVendorBill', { billId: loose })
        await must('purchasing:postVendorBill', { billId: cost })
        // Input VAT is no cost: 2,400,000 materials + 4,000,000 labour bill.
        expect(await figures(id)).toEqual([
          '9500000.0000',
          '6400000.0000',
          '0.0000',
          '3100000.0000',
        ])

        // A foreign bill costs its rupiah value at the locked rate.
        const usd = await newBill([{ itemId: 'tukang', qty: '1', unitCost: '10', taxRate: '0' }], {
          currencyCode: 'USD',
          fxRateLocked: '15000',
        })
        await must('purchasing:postVendorBill', { billId: usd })
        await link(usd)
        // Own staff: hours × cost rate, billable or not, on top of the ledger.
        const member = (
          await must('services:saveMember', {
            projectId: id,
            name: 'Andi',
            billRate: '500000',
            costRate: '200000',
          })
        ).member as { id: string }
        const log = (hours: string, billable: boolean) =>
          must('services:logTime', {
            projectId: id,
            memberId: member.id,
            date: T0,
            hours,
            billable,
          })
        await log('1.5', true)
        await log('2', false)
        await must('projects:addExpense', {
          projectId: id,
          date: T0,
          description: 'Bensin',
          category: 'overhead',
          amount: '50000',
          cashAccountCode: '1100',
        })
        expect(await figures(id)).toEqual([
          '9500000.0000',
          '6600000.0000',
          '700000.0000',
          '2200000.0000',
        ])
        // The list shows the same figures, and the other project none of them.
        const listed = (await must('projects:list', {})).projects as Envelope[]
        expect(listed.map((p) => [p.id, p.revenue, p.costs, p.labourCost, p.profit])).toEqual([
          [id, '9500000.0000', '6600000.0000', '700000.0000', '2200000.0000'],
          [other, '0.0000', '0.0000', '0.0000', '0.0000'],
        ])

        await must('purchasing:voidVendorBill', { billId: cost })
        await must('sales:voidInvoice', { invoiceId: termin.invoiceId })
        expect(await figures(id)).toEqual(['0.0000', '200000.0000', '700000.0000', '-900000.0000'])
      })

      it('re-links a bill to the same project to change its category', async () => {
        await docs()
        const id = await create()
        const link = (category: unknown) =>
          call('projects:linkDocument', {
            projectId: id,
            docType: 'vendor_bill',
            docId: 'bill-1',
            ...(category === undefined ? {} : { category }),
          })
        await link('material')
        expect(await link('equipment')).toEqual({ ok: true })
        expect(await backend.sql('SELECT category FROM project_documents')).toEqual([
          { category: 'equipment' },
        ])
        expect(await link(null)).toEqual({ ok: true })
        expect(await backend.sql('SELECT category FROM project_documents')).toEqual([
          { category: null },
        ])
      })

      const LINK_REFUSALS: Array<[string, Envelope, Envelope]> = [
        [
          'an invoice of another customer',
          { docType: 'sales_invoice', docId: 'inv-2' },
          moduleError('PROJECT_INVALID_INPUT', 'invoice_customer_differs'),
        ],
        [
          'an unknown invoice',
          { docType: 'sales_invoice', docId: 'nope' },
          moduleError('PROJECT_NOT_FOUND', 'invoice_not_found: nope'),
        ],
        [
          'a deleted invoice',
          { docType: 'sales_invoice', docId: 'inv-del' },
          moduleError('PROJECT_NOT_FOUND', 'invoice_not_found: inv-del'),
        ],
        [
          'an unknown bill',
          { docType: 'vendor_bill', docId: 'nope' },
          moduleError('PROJECT_NOT_FOUND', 'bill_not_found: nope'),
        ],
      ]

      for (const [name, over, error] of LINK_REFUSALS) {
        it(`refuses ${name}, writing nothing`, async () => {
          await docs()
          const id = await create()
          const before = await snapshot()
          expect(await call('projects:linkDocument', { projectId: id, ...over })).toEqual(error)
          expect(await snapshot()).toEqual(before)
        })
      }

      it('refuses an unknown project and a document already in another project', async () => {
        await docs()
        const a = await create()
        const b = await create({ name: 'B' })
        expect(
          await call('projects:linkDocument', {
            projectId: 'nope',
            docType: 'vendor_bill',
            docId: 'bill-1',
          })
        ).toEqual(moduleError('PROJECT_NOT_FOUND', 'project_not_found: nope'))
        await call('projects:linkDocument', {
          projectId: a,
          docType: 'vendor_bill',
          docId: 'bill-1',
          category: 'labour',
        })
        const before = await snapshot()
        expect(
          await call('projects:linkDocument', {
            projectId: b,
            docType: 'vendor_bill',
            docId: 'bill-1',
            category: 'material',
          })
        ).toEqual(moduleError('PROJECT_CONFLICT', 'document_in_another_project'))
        expect(await snapshot()).toEqual(before)
        expect(await backend.sql('SELECT project_id, category FROM project_documents')).toEqual([
          { project_id: a, category: 'labour' },
        ])
      })

      it('unlinks a document; another project’s id or an unlinked document is a silent no-op', async () => {
        await docs()
        const a = await create()
        const b = await create({ name: 'B' })
        await call('projects:linkDocument', {
          projectId: a,
          docType: 'vendor_bill',
          docId: 'bill-1',
        })
        // TS quirk: unlink neither checks the project exists nor that the
        // document is linked to it; it answers ok and deletes nothing.
        expect(
          await call('projects:unlinkDocument', {
            projectId: b,
            docType: 'vendor_bill',
            docId: 'bill-1',
          })
        ).toEqual({ ok: true })
        expect(
          await call('projects:unlinkDocument', {
            projectId: 'nope',
            docType: 'sales_invoice',
            docId: 'inv-1',
          })
        ).toEqual({ ok: true })
        expect(await counts(backend, ['project_documents'])).toEqual({ project_documents: 1 })
        const res = await call('projects:unlinkDocument', {
          projectId: a,
          docType: 'vendor_bill',
          docId: 'bill-1',
        })
        expect(res).toEqual({ ok: true })
        expect(await counts(backend, ['project_documents'])).toEqual({ project_documents: 0 })
      })

      it('keeps an invoice the project billed linked', async () => {
        const id = await create()
        const b = await bill(id, { percent: '10' })
        const before = await snapshot()
        expect(
          await call('projects:unlinkDocument', {
            projectId: id,
            docType: 'sales_invoice',
            docId: b.invoiceId,
          })
        ).toEqual(moduleError('PROJECT_CONFLICT', 'billing_invoice_stays_linked'))
        expect(await snapshot()).toEqual(before)
      })
    })

    // ── progress billing ────────────────────────────────────────────────

    describe('projects:billProgress / projects:releaseRetention', () => {
      it('bills a percent of the contract as a draft invoice less retention', async () => {
        const id = await create()
        const res = await call('projects:billProgress', {
          projectId: id,
          description: '  Termin 1 ',
          percent: '30',
          issuedAtUtc: T0 - DAY,
        })
        const b = res.billing as Envelope
        expect(b.id).toMatch(NANOID)
        expect(b.invoiceId).toMatch(NANOID)
        const expected = billing({
          id: b.id,
          description: 'Termin 1',
          gross: '30000000.0000',
          retention: '1500000.0000',
          invoiceId: b.invoiceId,
          documentNumber: 'INV-001/2027',
        })
        expect(res).toEqual({ ok: true, billing: expected })
        expect(Object.keys(res)).toEqual(['ok', 'billing'])
        expect(Object.keys(b)).toEqual([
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
        ])
        expect(
          await backend.sql(
            `SELECT document_number, customer_id, subtotal, tax_amount, total, status, issued_at_utc,
                    due_at_utc, posted_at_utc, created_by_user_id FROM sales_invoices`
          )
        ).toEqual([
          {
            document_number: 'INV-001/2027',
            customer_id: 'cus-1',
            subtotal: '28500000.0000',
            tax_amount: '3135000.0000',
            total: '31635000.0000',
            status: 'draft',
            issued_at_utc: T0 - DAY,
            due_at_utc: T0 + 29 * DAY,
            posted_at_utc: null,
            created_by_user_id: rootId,
          },
        ])
        expect(
          await backend.sql(
            `SELECT i.sku, i.name, i.uom, i.item_type, l.qty, l.unit_price, l.tax_rate
               FROM sales_invoice_lines l JOIN items i ON i.id = l.item_id`
          )
        ).toEqual([
          {
            sku: 'PROJ-TERMIN',
            name: 'Termin proyek',
            uom: 'termin',
            item_type: 'service',
            qty: '1.0000',
            unit_price: '28500000.0000',
            tax_rate: '11',
          },
        ])
        expect(
          await backend.sql(
            'SELECT project_id, kind, description, gross, retention, dp_recovery, invoice_id, created_at FROM project_billings'
          )
        ).toEqual([
          {
            project_id: id,
            kind: 'progress',
            description: 'Termin 1',
            gross: '30000000.0000',
            retention: '1500000.0000',
            dp_recovery: '0.0000',
            invoice_id: b.invoiceId,
            created_at: T0,
          },
        ])
        expect(
          await backend.sql('SELECT doc_type, doc_id, category FROM project_documents')
        ).toEqual([{ doc_type: 'sales_invoice', doc_id: b.invoiceId, category: null }])
        // A draft: nothing in the ledger.
        expect(await counts(backend, ['journal_entries'])).toEqual({ journal_entries: 0 })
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
        const detail = await get(id)
        expect([detail.billedGross, detail.billedPct, detail.retentionHeld]).toEqual([
          '30000000.0000',
          '30.00',
          '1500000.0000',
        ])
        expect(detail.billings).toEqual([expected])
      })

      it('bills an amount, defaults a blank description to Termin and reuses the termin item', async () => {
        const id = await create({ retentionPct: '0' })
        await bill(id, { amount: '1' })
        const res = await call('projects:billProgress', {
          projectId: id,
          description: '   ',
          amount: '2500000.55555',
        })
        expect(res).toEqual({
          ok: true,
          billing: billing({
            id: (res.billing as Envelope).id,
            description: 'Termin',
            gross: '2500000.5556',
            invoiceId: (res.billing as Envelope).invoiceId,
            documentNumber: 'INV-002/2027',
          }),
        })
        expect(
          await backend.sql("SELECT COUNT(*) AS n FROM items WHERE sku = 'PROJ-TERMIN'")
        ).toEqual([{ n: 1 }])
      })

      it('rounds gross and retention half-up to 2 dp', async () => {
        const id = await create({ contractValue: '333.33', retentionPct: '2.5' })
        const res = await call('projects:billProgress', {
          projectId: id,
          description: 'x',
          percent: '33.335',
        })
        // 333.33 × 33.335% = 111.1155555 → 111.12; × 2.5% = 2.778 → 2.78.
        expect([(res.billing as Envelope).gross, (res.billing as Envelope).retention]).toEqual([
          '111.1200',
          '2.7800',
        ])
        expect(await backend.sql('SELECT subtotal FROM sales_invoices')).toEqual([
          { subtotal: '108.3400' },
        ])
        const half = await call('projects:billProgress', {
          projectId: id,
          description: 'y',
          amount: '100.1',
        })
        // 100.1 × 2.5% = 2.5025 → 2.50.
        expect((half.billing as Envelope).retention).toBe('2.5000')
      })

      it('bills a large contract exactly', async () => {
        const id = await create({ contractValue: '987654321987654.32', retentionPct: '10' })
        const b = await bill(id, { percent: '100' })
        expect([b.gross, b.retention]).toEqual(['987654321987654.3200', '98765432198765.4300'])
        expect((await get(id)).billedPct).toBe('100.00')
      })

      it('counts only invoices that are not void', async () => {
        const id = await create()
        const b = await bill(id, { percent: '100' })
        await postInvoice(b.invoiceId as string)
        expect((await call('sales:voidInvoice', { invoiceId: b.invoiceId })).ok).toBe(true)
        const detail = await get(id)
        expect([detail.billedGross, detail.retentionHeld]).toEqual(['0.0000', '0.0000'])
        expect((detail.billings as Envelope[])[0]?.invoiceStatus).toBe('void')
        // The whole contract can be billed again.
        expect((await bill(id, { percent: '100' })).gross).toBe('100000000.0000')
      })

      const REFUSALS: Array<[string, Envelope, Envelope]> = [
        [
          'neither percent nor amount',
          {},
          moduleError('PROJECT_INVALID_INPUT', 'percent_or_amount_required'),
        ],
        [
          'a zero percent',
          { percent: '0' },
          moduleError('PROJECT_INVALID_INPUT', 'invalid_percent: 0'),
        ],
        [
          'a percent above 100',
          { percent: '100.01' },
          moduleError('PROJECT_INVALID_INPUT', 'invalid_percent: 100.01'),
        ],
        [
          'a zero amount',
          { amount: '0.00' },
          moduleError('PROJECT_INVALID_INPUT', 'invalid_amount: 0.00'),
        ],
        [
          'more than the contract',
          { amount: '100000000.0001' },
          moduleError('PROJECT_CONFLICT', 'billing_exceeds_contract'),
        ],
      ]

      for (const [name, over, error] of REFUSALS) {
        it(`refuses ${name}, writing nothing`, async () => {
          const id = await create()
          const before = await snapshot()
          expect(
            await call('projects:billProgress', { projectId: id, description: 'x', ...over })
          ).toEqual(error)
          expect(await snapshot()).toEqual(before)
        })
      }

      it('prefers percent over amount when both are given', async () => {
        const id = await create({ retentionPct: '0' })
        const b = await bill(id, { percent: '1', amount: '5' })
        expect(b.gross).toBe('1000000.0000')
      })

      it('refuses past the contract across billings, and an unknown or closed project', async () => {
        const id = await create()
        await bill(id, { percent: '60' })
        const before = await snapshot()
        expect(
          await call('projects:billProgress', { projectId: id, description: 'x', percent: '40.01' })
        ).toEqual(moduleError('PROJECT_CONFLICT', 'billing_exceeds_contract'))
        expect(
          await call('projects:billProgress', { projectId: 'nope', description: 'x', percent: '1' })
        ).toEqual(moduleError('PROJECT_NOT_FOUND', 'project_not_found: nope'))
        await call('projects:update', { id, status: 'cancelled' })
        const afterUpdate = await snapshot()
        expect(
          await call('projects:billProgress', { projectId: id, description: 'x', percent: '1' })
        ).toEqual(moduleError('PROJECT_CONFLICT', 'project_not_active'))
        expect(await snapshot()).toEqual(afterUpdate)
        expect(afterUpdate.audit_log).toBe((before.audit_log ?? 0) + 1)
      })

      it('refuses a billing that retention would swallow whole', async () => {
        const id = await create({ retentionPct: '100' })
        const before = await snapshot()
        expect(
          await call('projects:billProgress', { projectId: id, description: 'x', percent: '10' })
        ).toEqual(moduleError('PROJECT_CONFLICT', 'nothing_left_to_invoice'))
        expect(await snapshot()).toEqual(before)
      })

      it('releases the retention held as a draft invoice, once', async () => {
        const id = await create()
        await bill(id, { percent: '30' })
        await bill(id, { amount: '10000000' })
        const res = await call('projects:releaseRetention', {
          projectId: id,
          description: '  Retensi akhir ',
          issuedAtUtc: T0 + 60,
        })
        const b = res.billing as Envelope
        const expected = billing({
          id: b.id,
          kind: 'retention',
          description: 'Retensi akhir',
          gross: '2000000.0000',
          invoiceId: b.invoiceId,
          documentNumber: 'INV-003/2027',
        })
        expect(res).toEqual({ ok: true, billing: expected })
        expect(Object.keys(res)).toEqual(['ok', 'billing'])
        expect(
          await backend.sql(
            'SELECT subtotal, total, issued_at_utc FROM sales_invoices WHERE id = ?',
            [b.invoiceId]
          )
        ).toEqual([{ subtotal: '2000000.0000', total: '2220000.0000', issued_at_utc: T0 + 60 }])
        expect((await auditFor(backend, ['project_billing']))[2]?.after).toEqual(expected)
        const detail = await get(id)
        expect([detail.billedGross, detail.retentionHeld]).toEqual(['40000000.0000', '0.0000'])
        const before = await snapshot()
        expect(await call('projects:releaseRetention', { projectId: id })).toEqual(
          moduleError('PROJECT_CONFLICT', 'no_retention_held')
        )
        expect(await snapshot()).toEqual(before)
      })

      it('releases retention with the default description, also on a closed project', async () => {
        const id = await create()
        await bill(id, { percent: '10' })
        // TS quirk: release does not require the project to be active.
        await call('projects:update', { id, status: 'completed' })
        const res = await call('projects:releaseRetention', { projectId: id })
        expect([(res.billing as Envelope).description, (res.billing as Envelope).gross]).toEqual([
          'Retensi',
          '500000.0000',
        ])
        expect(await call('projects:releaseRetention', { projectId: 'nope' })).toEqual(
          moduleError('PROJECT_NOT_FOUND', 'project_not_found: nope')
        )
      })
    })

    // ── tasks ───────────────────────────────────────────────────────────

    describe('projects:saveTask / deleteTask / billMilestone', () => {
      it('adds tasks in sort order and edits one', async () => {
        const id = await create()
        const res = await call('projects:saveTask', {
          projectId: id,
          title: '  Desain ',
          dueDate: T0 + DAY,
          isMilestone: true,
          amount: '10000000',
        })
        const t1 = res.task as Envelope
        expect(t1.id).toMatch(NANOID)
        expect(res).toEqual({
          ok: true,
          task: {
            id: t1.id,
            title: 'Desain',
            dueDate: T0 + DAY,
            status: 'todo',
            isMilestone: true,
            amount: '10000000.0000',
            invoiceId: null,
            documentNumber: null,
          },
        })
        expect(Object.keys(res)).toEqual(['ok', 'task'])
        expect(Object.keys(t1)).toEqual([
          'id',
          'title',
          'dueDate',
          'status',
          'isMilestone',
          'amount',
          'invoiceId',
          'documentNumber',
        ])
        const t2 = (
          await call('projects:saveTask', { projectId: id, title: 'Coding', status: 'done' })
        ).task as Envelope
        expect(t2).toEqual({
          id: t2.id,
          title: 'Coding',
          dueDate: null,
          status: 'done',
          isMilestone: false,
          amount: '0.0000',
          invoiceId: null,
          documentNumber: null,
        })
        expect(
          await backend.sql('SELECT id, sort, created_at FROM project_tasks ORDER BY sort')
        ).toEqual([
          { id: t1.id, sort: 1, created_at: T0 },
          { id: t2.id, sort: 2, created_at: T0 },
        ])
        // Edit: omitted dueDate / isMilestone fall back to null / false.
        const edited = await call(
          'projects:saveTask',
          { projectId: id, id: t1.id, title: 'Desain UI', status: 'doing', amount: '0.00005' },
          STAFF_WINDOW
        )
        expect(edited).toEqual({
          ok: true,
          task: {
            id: t1.id,
            title: 'Desain UI',
            dueDate: null,
            status: 'doing',
            isMilestone: false,
            amount: '0.0001',
            invoiceId: null,
            documentNumber: null,
          },
        })
        const detail = await get(id)
        expect([detail.tasksDone, detail.tasksTotal]).toEqual([1, 2])
        expect((detail.tasks as Envelope[]).map((t) => t.id)).toEqual([t1.id, t2.id])
        // Tasks write no audit row.
        expect(await auditFor(backend, ['project_task'])).toEqual([])
      })

      it('refuses a blank title, an unknown project and another project’s task', async () => {
        const a = await create()
        const b = await create({ name: 'B' })
        const task = (await call('projects:saveTask', { projectId: b, title: 'B task' }))
          .task as Envelope
        const before = await snapshot()
        expect(await call('projects:saveTask', { projectId: a, title: '  ' })).toEqual(
          moduleError('PROJECT_INVALID_INPUT', 'title_required')
        )
        expect(await call('projects:saveTask', { projectId: 'nope', title: 'x' })).toEqual(
          moduleError('PROJECT_NOT_FOUND', 'project_not_found: nope')
        )
        expect(
          await call('projects:saveTask', { projectId: a, id: task.id, title: 'stolen' })
        ).toEqual(moduleError('PROJECT_NOT_FOUND', `task_not_found: ${task.id}`))
        expect(await call('projects:deleteTask', { projectId: a, id: task.id })).toEqual(
          moduleError('PROJECT_NOT_FOUND', `task_not_found: ${task.id}`)
        )
        expect(await call('projects:billMilestone', { projectId: a, taskId: task.id })).toEqual(
          moduleError('PROJECT_NOT_FOUND', `task_not_found: ${task.id}`)
        )
        expect(await snapshot()).toEqual(before)
        expect(await backend.sql('SELECT title FROM project_tasks')).toEqual([{ title: 'B task' }])
      })

      it('deletes a task', async () => {
        const id = await create()
        const t = (await call('projects:saveTask', { projectId: id, title: 'x' })).task as Envelope
        const res = await call('projects:deleteTask', { projectId: id, id: t.id })
        expect(res).toEqual({ ok: true })
        expect(Object.keys(res)).toEqual(['ok'])
        expect(await counts(backend, ['project_tasks'])).toEqual({ project_tasks: 0 })
        expect(await call('projects:deleteTask', { projectId: id, id: t.id })).toEqual(
          moduleError('PROJECT_NOT_FOUND', `task_not_found: ${t.id}`)
        )
      })

      it('bills a milestone once; the billed task is locked', async () => {
        const id = await create()
        const t = (
          await call('projects:saveTask', {
            projectId: id,
            title: 'Desain',
            isMilestone: true,
            amount: '10000000',
          })
        ).task as Envelope
        const res = await call('projects:billMilestone', {
          projectId: id,
          taskId: t.id,
          issuedAtUtc: T0 - 60,
        })
        const b = res.billing as Envelope
        expect(res).toEqual({
          ok: true,
          billing: billing({
            id: b.id,
            description: 'Desain',
            gross: '10000000.0000',
            retention: '500000.0000',
            invoiceId: b.invoiceId,
            documentNumber: 'INV-001/2027',
          }),
        })
        expect(Object.keys(res)).toEqual(['ok', 'billing'])
        expect(
          await backend.sql('SELECT invoice_id, amount FROM project_tasks WHERE id = ?', [t.id])
        ).toEqual([{ invoice_id: b.invoiceId, amount: '10000000.0000' }])
        expect(await backend.sql('SELECT issued_at_utc FROM sales_invoices')).toEqual([
          { issued_at_utc: T0 - 60 },
        ])
        // Editing a billed milestone keeps its amount.
        const edited = await call('projects:saveTask', {
          projectId: id,
          id: t.id,
          title: 'Desain',
          isMilestone: true,
          amount: '1',
        })
        expect(edited).toEqual({
          ok: true,
          task: {
            id: t.id,
            title: 'Desain',
            dueDate: null,
            status: 'todo',
            isMilestone: true,
            amount: '10000000.0000',
            invoiceId: b.invoiceId,
            documentNumber: 'INV-001/2027',
          },
        })
        const before = await snapshot()
        expect(await call('projects:billMilestone', { projectId: id, taskId: t.id })).toEqual(
          moduleError('PROJECT_CONFLICT', 'milestone_already_billed')
        )
        expect(await call('projects:deleteTask', { projectId: id, id: t.id })).toEqual(
          moduleError('PROJECT_CONFLICT', 'milestone_already_billed')
        )
        expect(await snapshot()).toEqual(before)
      })

      it('refuses a task that is not a billable milestone, or beyond the contract', async () => {
        const id = await create()
        const plain = (await call('projects:saveTask', { projectId: id, title: 'x', amount: '5' }))
          .task as Envelope
        const zero = (
          await call('projects:saveTask', { projectId: id, title: 'y', isMilestone: true })
        ).task as Envelope
        const huge = (
          await call('projects:saveTask', {
            projectId: id,
            title: 'z',
            isMilestone: true,
            amount: '100000000.01',
          })
        ).task as Envelope
        const before = await snapshot()
        for (const t of [plain, zero]) {
          expect(await call('projects:billMilestone', { projectId: id, taskId: t.id })).toEqual(
            moduleError('PROJECT_INVALID_INPUT', 'not_a_billable_milestone')
          )
        }
        expect(await call('projects:billMilestone', { projectId: id, taskId: huge.id })).toEqual(
          moduleError('PROJECT_CONFLICT', 'billing_exceeds_contract')
        )
        expect(await call('projects:billMilestone', { projectId: id, taskId: 'nope' })).toEqual(
          moduleError('PROJECT_NOT_FOUND', 'task_not_found: nope')
        )
        expect(await snapshot()).toEqual(before)
      })
    })

    // ── costs ───────────────────────────────────────────────────────────

    describe('projects:addExpense / issueMaterial / voidCost', () => {
      const EXPENSE: Envelope = {
        date: T0 - DAY,
        description: '  Sewa genset ',
        amount: '1500000.12345',
        category: 'equipment',
        cashAccountCode: '1100',
      }

      async function stockItem(): Promise<void> {
        await insertMainWarehouse(backend)
        await insertSellItem(backend, { id: 'it-semen', sku: 'SMN', name: 'Semen' })
        await insertStock(backend, 'it-semen', '10', '2500.3333')
      }

      it('books an expense: Dr 5150 Beban Proyek / Cr the cash account, audited', async () => {
        const id = await create()
        const res = await call('projects:addExpense', {
          projectId: id,
          ...EXPENSE,
          rebillable: true,
        })
        const cost = res.cost as Envelope
        expect(cost.id).toMatch(NANOID)
        expect(res).toEqual({
          ok: true,
          cost: {
            id: cost.id,
            kind: 'expense',
            category: 'equipment',
            date: T0 - DAY,
            description: 'Sewa genset',
            itemId: null,
            itemName: null,
            qty: null,
            unitCost: null,
            amount: '1500000.1235',
            accountCode: '5150',
            cashAccountCode: '1100',
            rebillable: true,
            invoiceId: null,
            voided: false,
          },
        })
        expect(Object.keys(res)).toEqual(['ok', 'cost'])
        expect(Object.keys(cost)).toEqual([
          'id',
          'kind',
          'category',
          'date',
          'description',
          'itemId',
          'itemName',
          'qty',
          'unitCost',
          'amount',
          'accountCode',
          'cashAccountCode',
          'rebillable',
          'invoiceId',
          'voided',
        ])
        expect(await journalsFor(backend, cost.id as string)).toEqual([
          {
            refType: 'project_cost',
            ts: T0 - DAY,
            memo: 'PRJ-0001 · Sewa genset',
            lines: [
              { code: '1100', debit: '0.0000', credit: '1500000.1235' },
              { code: '5150', debit: '1500000.1235', credit: '0.0000' },
            ],
          },
        ])
        expect(
          await backend.sql('SELECT posted_by_user_id FROM journal_entries WHERE ref_id = ?', [
            cost.id,
          ])
        ).toEqual([{ posted_by_user_id: rootId }])
        expect(await auditFor(backend, ['project_cost'])).toEqual([
          {
            actor: rootId,
            entity: 'project_cost',
            entityId: cost.id,
            action: 'create',
            before: null,
            // The raw request, not the stored row.
            after: { projectId: id, ...EXPENSE, rebillable: true },
          },
        ])
        const detail = await get(id)
        expect([detail.costs, detail.profit]).toEqual(['1500000.1235', '-1500000.1235'])
        expect(detail.costEntries).toEqual([cost])
      })

      it('books to a chosen expense account and a bank account; large amounts exact', async () => {
        const id = await create()
        await insertAccount(backend, {
          id: 'acc-6100',
          code: '6100',
          name: 'Biaya Lain',
          type: 'expense',
        })
        const res = await call('projects:addExpense', {
          projectId: id,
          ...EXPENSE,
          amount: '987654321098765.4321',
          accountCode: '6100',
          cashAccountCode: '1110',
        })
        const cost = res.cost as Envelope
        expect([cost.accountCode, cost.cashAccountCode, cost.amount, cost.rebillable]).toEqual([
          '6100',
          '1110',
          '987654321098765.4321',
          false,
        ])
        expect((await journalsFor(backend, cost.id as string))[0]?.lines).toEqual([
          { code: '1110', debit: '0.0000', credit: '987654321098765.4321' },
          { code: '6100', debit: '987654321098765.4321', credit: '0.0000' },
        ])
      })

      it('lists cost entries newest date first (same date: later row first)', async () => {
        const id = await create()
        const add = async (date: number, description: string) =>
          (
            (
              await call('projects:addExpense', {
                projectId: id,
                ...EXPENSE,
                date,
                description,
              })
            ).cost as Envelope
          ).id
        const a = await add(T0 - DAY, 'a')
        const b = await add(T0, 'b')
        const c = await add(T0 - DAY, 'c')
        expect(((await get(id)).costEntries as Envelope[]).map((x) => x.id)).toEqual([b, c, a])
      })

      const EXPENSE_REFUSALS: Array<[string, Envelope, Envelope]> = [
        [
          'a blank description',
          { description: '  ' },
          moduleError('PROJECT_INVALID_INPUT', 'description_required'),
        ],
        [
          'a zero amount',
          { amount: '0' },
          moduleError('PROJECT_INVALID_INPUT', 'invalid_amount: 0'),
        ],
        [
          'a revenue account',
          { accountCode: '4100' },
          moduleError('PROJECT_INVALID_INPUT', 'invalid_expense_account: 4100'),
        ],
        [
          'an unknown account',
          { accountCode: '9999' },
          moduleError('PROJECT_INVALID_INPUT', 'invalid_expense_account: 9999'),
        ],
        [
          'an inactive expense account',
          { accountCode: '6200' },
          moduleError('PROJECT_INVALID_INPUT', 'invalid_expense_account: 6200'),
        ],
        [
          'a cash account that is not one',
          { cashAccountCode: '1200' },
          moduleError('PROJECT_INVALID_INPUT', 'invalid_cash_account: 1200'),
        ],
      ]

      for (const [name, over, error] of EXPENSE_REFUSALS) {
        it(`refuses an expense with ${name}, writing nothing`, async () => {
          const id = await create()
          await insertAccount(backend, {
            id: 'acc-4100',
            code: '4100',
            name: 'Pendapatan',
            type: 'revenue',
          })
          await insertAccount(backend, {
            id: 'acc-6200',
            code: '6200',
            name: 'Nonaktif',
            type: 'expense',
          })
          await backend.exec("UPDATE chart_of_accounts SET is_active = 0 WHERE code = '6200'")
          const before = await snapshot()
          expect(await call('projects:addExpense', { projectId: id, ...EXPENSE, ...over })).toEqual(
            error
          )
          expect(await snapshot()).toEqual(before)
        })
      }

      it('refuses an expense on an unknown or inactive project, or in a closed period', async () => {
        const id = await create()
        expect(await call('projects:addExpense', { projectId: 'nope', ...EXPENSE })).toEqual(
          moduleError('PROJECT_NOT_FOUND', 'project_not_found: nope')
        )
        expect((await call('accounting:closePeriod', { closedThroughDate: '2027-01-15' })).ok).toBe(
          true
        )
        const before = await snapshot()
        expect(await call('projects:addExpense', { projectId: id, ...EXPENSE, date: T0 })).toEqual(
          moduleError(
            'PERIOD_CLOSED',
            'period_closed: 2027-01-15T08:00:00.000Z is on/before closed date 2027-01-15'
          )
        )
        expect(await snapshot()).toEqual(before)
        await call('projects:update', { id, status: 'completed' })
        const after = await snapshot()
        expect(await call('projects:addExpense', { projectId: id, ...EXPENSE })).toEqual(
          moduleError('PROJECT_CONFLICT', 'project_not_active')
        )
        expect(await snapshot()).toEqual(after)
      })

      it('issues stock at average cost: Dr 5150 / Cr 1300, amount rounded half-up to 2 dp', async () => {
        await stockItem()
        const id = await create()
        const res = await call('projects:issueMaterial', {
          projectId: id,
          date: T0 - DAY,
          itemId: 'it-semen',
          qty: '3',
        })
        const cost = res.cost as Envelope
        // 3 × 2500.3333 = 7500.9999 → 7501.00.
        expect(res).toEqual({
          ok: true,
          cost: {
            id: cost.id,
            kind: 'material',
            category: 'material',
            date: T0 - DAY,
            description: 'Semen',
            itemId: 'it-semen',
            itemName: 'Semen',
            qty: '3',
            unitCost: '2500.3333',
            amount: '7501.0000',
            accountCode: '5150',
            cashAccountCode: null,
            rebillable: false,
            invoiceId: null,
            voided: false,
          },
        })
        expect(await stockOf(backend, 'it-semen')).toEqual({ qty: '7.0000', avgCost: '2500.3333' })
        expect(
          await backend.sql(
            'SELECT warehouse_id, qty_in, qty_out, unit_cost, ref_type, ref_id, ts_utc FROM stock_movements'
          )
        ).toEqual([
          {
            warehouse_id: MAIN_WH,
            qty_in: '0.0000',
            qty_out: '3.0000',
            unit_cost: '2500.3333',
            ref_type: 'project_cost',
            ref_id: cost.id,
            ts_utc: T0 - DAY,
          },
        ])
        expect(await journalsFor(backend, cost.id as string)).toEqual([
          {
            refType: 'project_cost',
            ts: T0 - DAY,
            memo: 'PRJ-0001 · Semen',
            lines: [
              { code: '1300', debit: '0.0000', credit: '7501.0000' },
              { code: '5150', debit: '7501.0000', credit: '0.0000' },
            ],
          },
        ])
        expect((await auditFor(backend, ['project_cost']))[0]?.after).toEqual({
          projectId: id,
          date: T0 - DAY,
          itemId: 'it-semen',
          qty: '3',
        })
      })

      it('issues with a description and category, qty kept as given', async () => {
        await stockItem()
        const id = await create()
        const res = await call('projects:issueMaterial', {
          projectId: id,
          date: T0,
          itemId: 'it-semen',
          qty: '1.50',
          description: '  Pondasi ',
          category: 'subcontract',
        })
        const cost = res.cost as Envelope
        // 1.5 × 2500.3333 = 3750.49995 → 3750.50.
        expect([cost.description, cost.category, cost.qty, cost.amount]).toEqual([
          'Pondasi',
          'subcontract',
          '1.5',
          '3750.5000',
        ])
      })

      it('refuses an unknown item, a zero qty or an inactive project, writing nothing', async () => {
        await stockItem()
        const id = await create()
        const before = await snapshot()
        const issue = (over: Envelope) =>
          call('projects:issueMaterial', {
            projectId: id,
            date: T0,
            itemId: 'it-semen',
            qty: '1',
            ...over,
          })
        expect(await issue({ itemId: 'nope' })).toEqual(
          moduleError('PROJECT_NOT_FOUND', 'item_not_found: nope')
        )
        expect(await issue({ qty: '0' })).toEqual(
          moduleError('PROJECT_INVALID_INPUT', 'invalid_qty: 0')
        )
        expect(await issue({ projectId: 'nope' })).toEqual(
          moduleError('PROJECT_NOT_FOUND', 'project_not_found: nope')
        )
        expect(await snapshot()).toEqual(before)
      })

      it('takes the goods from the default warehouse, not always from MAIN', async () => {
        await insertMainWarehouse(backend)
        await backend.exec('UPDATE warehouses SET is_default = 0')
        await backend.exec(
          "INSERT INTO warehouses (id, code, name, is_default) VALUES ('wh-2', 'GDG-2', 'Gudang Dua', 1)"
        )
        await insertSellItem(backend, { id: 'semen', sku: 'SEMEN', name: 'Semen' })
        await insertStock(backend, 'semen', '5.0000', '100.0000')
        await insertStock(backend, 'semen', '50.0000', '200.0000', 'wh-2')
        const projectId = await create()
        const res = await call('projects:issueMaterial', {
          projectId,
          date: T0,
          itemId: 'semen',
          qty: '2',
        })
        expect(res).toMatchObject({ ok: true, cost: { amount: '400.0000' } })
        expect((await stockOf(backend, 'semen'))?.qty).toBe('5.0000')
        expect((await stockOf(backend, 'semen', 'wh-2'))?.qty).toBe('48.0000')
      })

      it('fails on short stock or a service item, writing nothing', async () => {
        await stockItem()
        await insertSellItem(backend, {
          id: 'it-svc',
          sku: 'SVC',
          name: 'Jasa',
          itemType: 'service',
        })
        const id = await create()
        const before = await snapshot()
        expect(
          await invokeOutcome(
            backend,
            'projects:issueMaterial',
            { projectId: id, date: T0, itemId: 'it-semen', qty: '10.0001' },
            ADMIN_WINDOW
          )
        ).toEqual({
          kind: 'failure',
          message: 'insufficient_stock: item it-semen on-hand 10.0000 < requested 10.0001',
        })
        expect(
          await invokeOutcome(
            backend,
            'projects:issueMaterial',
            { projectId: id, date: T0, itemId: 'it-svc', qty: '1' },
            ADMIN_WINDOW
          )
        ).toEqual({ kind: 'failure', message: 'service_item_has_no_stock: it-svc' })
        expect(await snapshot()).toEqual(before)
      })

      it('voids an expense: reversing entry, flag set, audited; a second void is a no-op', async () => {
        const id = await create()
        const cost = (await call('projects:addExpense', { projectId: id, ...EXPENSE }))
          .cost as Envelope
        await backend.setNow(T0 + 600)
        const res = await call('projects:voidCost', { projectId: id, id: cost.id }, STAFF_WINDOW)
        expect(res).toEqual({ ok: true })
        expect(Object.keys(res)).toEqual(['ok'])
        expect(await journalsFor(backend, cost.id as string)).toEqual([
          {
            refType: 'project_cost',
            ts: T0 - DAY,
            memo: 'PRJ-0001 · Sewa genset',
            lines: [
              { code: '1100', debit: '0.0000', credit: '1500000.1235' },
              { code: '5150', debit: '1500000.1235', credit: '0.0000' },
            ],
          },
          {
            refType: 'project_cost_void',
            ts: T0 - DAY,
            memo: 'Batal biaya proyek',
            lines: [
              { code: '1100', debit: '1500000.1235', credit: '0.0000' },
              { code: '5150', debit: '0.0000', credit: '1500000.1235' },
            ],
          },
        ])
        expect(
          await backend.sql(
            "SELECT posted_by_user_id FROM journal_entries WHERE ref_type = 'project_cost_void'"
          )
        ).toEqual([{ posted_by_user_id: staffId }])
        expect(await backend.sql('SELECT voided_at FROM project_costs')).toEqual([
          { voided_at: T0 + 600 },
        ])
        expect((await auditFor(backend, ['project_cost']))[1]).toEqual({
          actor: staffId,
          entity: 'project_cost',
          entityId: cost.id,
          action: 'update',
          before: null,
          after: { id: cost.id, voided: true },
        })
        const detail = await get(id)
        expect([detail.costs, (detail.costEntries as Envelope[])[0]?.voided]).toEqual([
          '0.0000',
          true,
        ])
        const before = await snapshot()
        expect(await call('projects:voidCost', { projectId: id, id: cost.id })).toEqual({
          ok: true,
        })
        expect(await snapshot()).toEqual(before)
      })

      it('voids issued stock: units back at their cost', async () => {
        await stockItem()
        const id = await create()
        const cost = (
          await call('projects:issueMaterial', {
            projectId: id,
            date: T0,
            itemId: 'it-semen',
            qty: '4',
          })
        ).cost as Envelope
        expect(await call('projects:voidCost', { projectId: id, id: cost.id })).toEqual({
          ok: true,
        })
        expect(await stockOf(backend, 'it-semen')).toEqual({ qty: '10.0000', avgCost: '2500.3333' })
        expect(
          await backend.sql(
            "SELECT qty_in, qty_out, unit_cost, ref_type, ref_id FROM stock_movements WHERE ref_type = 'project_cost_void'"
          )
        ).toEqual([
          {
            qty_in: '4.0000',
            qty_out: '0.0000',
            unit_cost: '2500.3333',
            ref_type: 'project_cost_void',
            ref_id: cost.id,
          },
        ])
        // TS quirk: the ledger reverses the 2-dp amount (4 × 2500.3333 =
        // 10001.3332 → 10001.33) while the stock comes back at 4-dp cost.
        expect((await journalsFor(backend, cost.id as string))[1]?.lines).toEqual([
          { code: '1300', debit: '10001.3300', credit: '0.0000' },
          { code: '5150', debit: '0.0000', credit: '10001.3300' },
        ])
      })

      it('refuses another project’s cost, an unknown cost and a re-billed one', async () => {
        const a = await create()
        const b = await create({ name: 'B' })
        const cost = (await call('projects:addExpense', { projectId: b, ...EXPENSE }))
          .cost as Envelope
        const before = await snapshot()
        expect(await call('projects:voidCost', { projectId: a, id: cost.id })).toEqual(
          moduleError('PROJECT_NOT_FOUND', `cost_not_found: ${cost.id}`)
        )
        expect(await call('projects:voidCost', { projectId: a, id: 'nope' })).toEqual(
          moduleError('PROJECT_NOT_FOUND', 'cost_not_found: nope')
        )
        expect(await snapshot()).toEqual(before)
        await insertInvoice(backend, {
          id: 'inv-r',
          customerId: 'cus-1',
          number: 'INV-R',
          total: '1',
          status: 'draft',
          createdAt: T0,
        })
        await backend.exec("UPDATE project_costs SET invoice_id = 'inv-r'")
        const rebilled = await snapshot()
        expect(await call('projects:voidCost', { projectId: b, id: cost.id })).toEqual(
          moduleError('PROJECT_CONFLICT', 'cost_already_rebilled')
        )
        expect(await snapshot()).toEqual(rebilled)
      })
    })

    // ── withholding ─────────────────────────────────────────────────────

    describe('projects:recordWithholding', () => {
      async function postedBilling(
        over: Envelope = {}
      ): Promise<{ id: string; invoiceId: string }> {
        const id = await create(over)
        const b = await bill(id, { percent: '30' })
        await postInvoice(b.invoiceId as string)
        return { id, invoiceId: b.invoiceId as string }
      }

      it('records PPh 23 at the project rate on the subtotal (Dr 1420 / Cr 1200)', async () => {
        const { id, invoiceId } = await postedBilling()
        const res = await call('projects:recordWithholding', {
          projectId: id,
          invoiceId,
          reference: 'BP-01',
          paidAtUtc: T0 + 60,
        })
        expect(res).toEqual({ ok: true })
        expect(Object.keys(res)).toEqual(['ok'])
        const pays = await backend.sql<{ id: string }>(
          `SELECT id, customer_id, amount, amount_base, applied_to_invoice_id, paid_at_utc, method,
                  reference, cash_account_code, created_by_user_id FROM payments_received`
        )
        const payId = pays[0]?.id as string
        expect(pays).toEqual([
          {
            id: payId,
            customer_id: 'cus-1',
            // 28 500 000 × 2% = 570 000.
            amount: '570000.0000',
            amount_base: '570000.0000',
            applied_to_invoice_id: invoiceId,
            paid_at_utc: T0 + 60,
            method: 'withholding_pph23',
            reference: 'BP-01',
            cash_account_code: null,
            created_by_user_id: rootId,
          },
        ])
        expect(await journalsFor(backend, payId)).toEqual([
          {
            refType: 'payment_received',
            ts: T0 + 60,
            memo: 'Payment for invoice INV-001/2027',
            lines: [
              { code: '1200', debit: '0.0000', credit: '570000.0000' },
              { code: '1420', debit: '570000.0000', credit: '0.0000' },
            ],
          },
        ])
        const detail = await get(id)
        expect((detail.documents as Envelope[])[0]).toEqual({
          docType: 'sales_invoice',
          docId: invoiceId,
          documentNumber: 'INV-001/2027',
          partyName: 'PT Maju',
          status: 'posted',
          date: T0,
          subtotal: '28500000.0000',
          total: '31635000.0000',
          category: null,
          balance: '31065000.0000',
          withheld: '570000.0000',
        })
        expect([detail.revenue, detail.costs, detail.profit]).toEqual([
          '28500000.0000',
          '0.0000',
          '28500000.0000',
        ])
        expect(
          (await auditFor(backend, ['payment_received'])).map((a) => [a.action, a.actor])
        ).toEqual([['create', rootId]])
      })

      it('rounds the default amount half-up to whole rupiah; takes an explicit amount', async () => {
        const { id, invoiceId } = await postedBilling({
          contractValue: '1000050',
          retentionPct: '0',
          withholdingRate: '2.5',
        })
        // 300 015 × 2.5% = 7500.375 → 7500; explicit 0.00005 → 0.0001.
        await call('projects:recordWithholding', { projectId: id, invoiceId })
        await call('projects:recordWithholding', { projectId: id, invoiceId, amount: '0.00005' })
        expect(
          await backend.sql('SELECT amount, reference FROM payments_received ORDER BY rowid')
        ).toEqual([
          { amount: '7500.0000', reference: null },
          { amount: '0.0001', reference: null },
        ])
        const half = await postedBilling({
          name: 'Half',
          contractValue: '100',
          retentionPct: '0',
          withholdingRate: '1.5',
        })
        // 30 × 1.5% = 0.45 → 0; 0 is refused.
        expect(
          await call('projects:recordWithholding', {
            projectId: half.id,
            invoiceId: half.invoiceId,
          })
        ).toEqual(moduleError('PROJECT_INVALID_INPUT', 'withholding_rate_is_zero'))
      })

      it('refuses an invoice outside the project, a draft and an overpayment (no code → PROJECT_CONFLICT)', async () => {
        const { id, invoiceId } = await postedBilling()
        const other = await create({ name: 'Other' })
        const draft = await bill(id, { percent: '10' })
        await backend.exec(
          "INSERT INTO project_documents (project_id, doc_type, doc_id, created_at) VALUES (?, 'sales_invoice', 'ghost', 0)",
          [id]
        )
        const before = await snapshot()
        expect(await call('projects:recordWithholding', { projectId: other, invoiceId })).toEqual(
          moduleError('PROJECT_NOT_FOUND', 'invoice_not_in_project')
        )
        expect(
          await call('projects:recordWithholding', { projectId: id, invoiceId: 'ghost' })
        ).toEqual(moduleError('PROJECT_NOT_FOUND', 'invoice_not_found'))
        expect(
          await call('projects:recordWithholding', { projectId: id, invoiceId: draft.invoiceId })
        ).toEqual(
          moduleError('PROJECT_CONFLICT', 'invoice_not_posted: cannot settle a draft invoice')
        )
        expect(
          await call('projects:recordWithholding', {
            projectId: id,
            invoiceId,
            amount: '31635000.0001',
          })
        ).toEqual(
          moduleError(
            'PROJECT_CONFLICT',
            'overpayment: requested 31635000.0001 > open_balance 31635000.0000'
          )
        )
        expect(
          await call('projects:recordWithholding', { projectId: id, invoiceId, amount: '0' })
        ).toEqual(moduleError('PROJECT_INVALID_INPUT', 'invalid_amount: 0'))
        expect(await call('projects:recordWithholding', { projectId: 'nope', invoiceId })).toEqual(
          moduleError('PROJECT_NOT_FOUND', 'project_not_found: nope')
        )
        expect(await snapshot()).toEqual(before)
      })

      it('answers PROJECT_CONFLICT for a date in a closed period, writing nothing', async () => {
        const { id, invoiceId } = await postedBilling()
        await call('accounting:closePeriod', { closedThroughDate: '2027-01-15' })
        const before = await snapshot()
        // TS quirk: the period-lock error carries no code, so the handler's
        // own wrapper maps it to PROJECT_CONFLICT before PERIOD_CLOSED could.
        expect(await call('projects:recordWithholding', { projectId: id, invoiceId })).toEqual(
          moduleError(
            'PROJECT_CONFLICT',
            'period_closed: 2027-01-15T08:00:00.000Z is on/before closed date 2027-01-15'
          )
        )
        expect(await snapshot()).toEqual(before)
      })
    })

    // ── validation ──────────────────────────────────────────────────────

    describe('request validation', () => {
      const long = (n: number) => 'x'.repeat(n)
      const createReq = (over: Envelope): Envelope => ({ ...CREATE, ...over })
      const expense = (over: Envelope): Envelope => ({
        projectId: 'p',
        date: T0,
        description: 'x',
        amount: '1',
        category: 'material',
        cashAccountCode: '1100',
        ...over,
      })
      const CASES: Array<[string, unknown]> = [
        ['projects:list', { kind: 'retail' }],
        ['projects:list', 'x'],
        ['projects:get', {}],
        ['projects:get', { id: '' }],
        ['projects:create', createReq({ name: '' })],
        ['projects:create', createReq({ name: long(161) })],
        ['projects:create', createReq({ kind: undefined })],
        ['projects:create', createReq({ kind: 'retail' })],
        ['projects:create', createReq({ customerId: '' })],
        ['projects:create', createReq({ contractValue: undefined })],
        ['projects:create', createReq({ contractValue: '-1' })],
        ['projects:create', createReq({ contractValue: 1000 })],
        ['projects:create', createReq({ retentionPct: '5%' })],
        ['projects:create', createReq({ taxRate: '101' })],
        ['projects:create', createReq({ billingType: 'hourly' })],
        ['projects:create', createReq({ retainerAmount: '1e5' })],
        ['projects:create', createReq({ downPaymentPct: '-5' })],
        ['projects:create', createReq({ withholdingRate: '.5' })],
        ['projects:create', createReq({ startDate: -1 })],
        ['projects:create', createReq({ endDate: 1.5 })],
        ['projects:create', createReq({ notes: long(501) })],
        ['projects:update', { name: 'x' }],
        ['projects:update', { id: 'p', name: '' }],
        ['projects:update', { id: 'p', status: 'archived' }],
        ['projects:update', { id: 'p', contractValue: '1,000' }],
        ['projects:update', { id: 'p', taxRate: 11 }],
        ['projects:linkDocument', { projectId: 'p', docType: 'purchase_order', docId: 'd' }],
        ['projects:linkDocument', { projectId: 'p', docType: 'vendor_bill', docId: '' }],
        ['projects:linkDocument', { projectId: '', docType: 'vendor_bill', docId: 'd' }],
        [
          'projects:linkDocument',
          { projectId: 'p', docType: 'vendor_bill', docId: 'd', category: 'tools' },
        ],
        ['projects:unlinkDocument', { projectId: 'p', docType: 'vendor_bill' }],
        ['projects:billProgress', { projectId: 'p' }],
        ['projects:billProgress', { projectId: 'p', description: long(201), percent: '1' }],
        ['projects:billProgress', { projectId: 'p', description: 'x', percent: '-1' }],
        ['projects:billProgress', { projectId: 'p', description: 'x', amount: 5 }],
        ['projects:billProgress', { projectId: 'p', description: 'x', issuedAtUtc: -5 }],
        ['projects:releaseRetention', { projectId: 'p', description: long(201) }],
        ['projects:releaseRetention', { projectId: 'p', issuedAtUtc: 'now' }],
        ['projects:saveTask', { projectId: 'p', title: '' }],
        ['projects:saveTask', { projectId: 'p', title: long(201) }],
        ['projects:saveTask', { projectId: 'p', title: 'x', status: 'blocked' }],
        ['projects:saveTask', { projectId: 'p', title: 'x', isMilestone: 'yes' }],
        ['projects:saveTask', { projectId: 'p', title: 'x', amount: '-1' }],
        ['projects:saveTask', { projectId: 'p', title: 'x', dueDate: -1 }],
        ['projects:deleteTask', { projectId: 'p' }],
        ['projects:billMilestone', { projectId: 'p', taskId: '' }],
        ['projects:addExpense', expense({ description: '' })],
        ['projects:addExpense', expense({ description: long(201) })],
        ['projects:addExpense', expense({ date: undefined })],
        ['projects:addExpense', expense({ amount: '-3' })],
        ['projects:addExpense', expense({ category: 'food' })],
        ['projects:addExpense', expense({ cashAccountCode: '11' })],
        ['projects:addExpense', expense({ accountCode: 'abc' })],
        ['projects:addExpense', expense({ rebillable: 1 })],
        ['projects:issueMaterial', { projectId: 'p', date: T0, itemId: 'i' }],
        [
          'projects:issueMaterial',
          { projectId: 'p', date: T0, itemId: 'i', qty: '1', category: 'x' },
        ],
        [
          'projects:issueMaterial',
          { projectId: 'p', date: T0, itemId: 'i', qty: '1', description: long(201) },
        ],
        ['projects:voidCost', { projectId: 'p', id: '' }],
        ['projects:recordWithholding', { projectId: 'p' }],
        ['projects:recordWithholding', { projectId: 'p', invoiceId: 'i', amount: 'abc' }],
        ['projects:recordWithholding', { projectId: 'p', invoiceId: 'i', reference: long(101) }],
        ['projects:recordWithholding', { projectId: 'p', invoiceId: 'i', paidAtUtc: 1.5 }],
      ]

      it('refuses each malformed payload with IPC_VALIDATION_FAILED, writing nothing', async () => {
        await create({})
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
        for (const channel of PROJECT_CHANNELS) {
          expect(await call(channel, {}, GUEST_WINDOW)).toEqual(unauthenticated(channel))
        }
      })

      it('lets a staff user (role user) work on projects', async () => {
        const id = await create({}, STAFF_WINDOW)
        expect((await auditFor(backend, ['project']))[0]?.actor).toBe(staffId)
        expect((await call('projects:get', { id }, STAFF_WINDOW)).ok).toBe(true)
      })

      it('creates and edits services and construction projects alike', async () => {
        const kon = await call('projects:create', { ...CREATE, kind: 'construction' })
        expect((kon.project as Envelope).code).toBe('KON-0001')
        const res = await call('projects:create', CREATE)
        expect(res).toEqual({ ok: true, project: summary({ id: (res.project as Envelope).id }) })
        for (const id of [(kon.project as Envelope).id, (res.project as Envelope).id]) {
          expect((await call('projects:update', { id, name: 'Renamed' })).ok).toBe(true)
          expect((await call('projects:saveTask', { projectId: id, title: 'Survey' })).ok).toBe(
            true
          )
        }
        const list = await call('projects:list', {})
        expect((list.projects as Envelope[]).map((p) => p.name)).toEqual(['Renamed', 'Renamed'])
      })
    })
  })
})
