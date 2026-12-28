/**
 * Projects — shared by two modules:
 *   - `projects` (kind 'services'): IT, consulting, agencies. Team rates,
 *     timesheets, billing by time / milestone / retainer (services.ts).
 *   - `construction` (kind 'construction'): contractors. RAB budget,
 *     change orders, down payment (construction.ts).
 *
 * Both share: a project for one customer with a contract value; linked
 * invoices and bills; progress billing (termin) with retention; tasks and
 * milestones; costs booked straight to the job (expenses and stock
 * issued); tax the customer withholds (PPh 23 / PPh 4(2)); and profit.
 *
 * Progress billing: gross = a % of the contract (or an amount). The
 * invoice is for gross − retention − down-payment recovery, where
 * retention = gross × retention % (held until released) and, on a
 * construction job whose down payment was billed, recovery = gross ×
 * down payment % (capped at what is still outstanding). Billed gross can
 * never exceed the contract (original value plus change orders).
 *
 * Down payment: invoiced up front and booked as revenue; each termin
 * then bills that much less, so total revenue still equals the contract.
 *
 * Profit is read from the ledger: the linked documents (with their
 * returns, voids and the customer's withholding), plus the job's own
 * cost entries (`project_cost`). Labour from timesheets is a management
 * cost shown beside it (salaries are already in the books via payroll).
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import {
  requireSystemAccount,
  reverseSystemEntries,
  SYSTEM_ACCOUNT_CODES,
} from '../accounting/service'
import { money } from '../accounting/tax'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { cashAccountIdForCode } from '../bank/service'
import { getDb } from '../db/connection'
import { toDecimal } from '../fx/rates'
import { createItem, ensureDefaultWarehouse, issueStock, receiveStock } from '../inventory/service'
import { baseCurrency } from '../region/service'
import { postBaseJournal } from '../sales/gl'
import {
  type CreateInvoiceLineInput,
  createInvoice,
  invoiceSettlement,
  readInvoiceRow,
  recordWithholding,
} from '../sales/service'
import { type RawLot, resolveOutboundLots, reverseMovementLots } from '../stock/lots'

export const PROJECT_KINDS = ['services', 'construction'] as const
export type ProjectKind = (typeof PROJECT_KINDS)[number]
export const BILLING_TYPES = ['fixed', 'time', 'retainer'] as const
export type BillingType = (typeof BILLING_TYPES)[number]
export const PROJECT_STATUSES = ['active', 'completed', 'cancelled'] as const
export type ProjectStatus = (typeof PROJECT_STATUSES)[number]
export const TASK_STATUSES = ['todo', 'doing', 'done'] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]
/** RAB / cost categories. */
export const COST_CATEGORIES = [
  'material',
  'labour',
  'subcontract',
  'equipment',
  'overhead',
] as const
export type CostCategory = (typeof COST_CATEGORIES)[number]
export type ProjectDocType = 'sales_invoice' | 'vendor_bill'
export type BillingKind = 'progress' | 'retention' | 'down_payment' | 'time' | 'retainer'

export const TERMIN_ITEM_SKU = 'PROJ-TERMIN'
/** Default account for costs booked to a job (Beban Proyek). */
export const PROJECT_COST_ACCOUNT = '5150'

export class ProjectError extends Error {
  constructor(
    readonly code: 'PROJECT_NOT_FOUND' | 'PROJECT_INVALID_INPUT' | 'PROJECT_CONFLICT',
    message: string
  ) {
    super(message)
    this.name = 'ProjectError'
  }
}

export interface ProjectSummary {
  id: string
  code: string
  name: string
  kind: ProjectKind
  customerId: string
  customerName: string
  status: ProjectStatus
  /** Original contract value. */
  contractValue: string
  /** Σ change orders (construction). */
  changeOrdersTotal: string
  /** contractValue + changeOrdersTotal: what billing is measured against. */
  contractTotal: string
  retentionPct: string
  taxRate: string
  billingType: BillingType
  retainerAmount: string
  downPaymentPct: string
  withholdingRate: string
  startDate: number | null
  endDate: number | null
  notes: string | null
  /** Σ gross of progress billings. */
  billedGross: string
  /** billedGross / contractTotal × 100. */
  billedPct: string
  /** Retention withheld and not yet released. */
  retentionHeld: string
  /** Down payment billed, and what termins have not yet recovered. */
  downPaymentBilled: string
  downPaymentOutstanding: string
  /** Σ RAB lines + change-order budget (construction). */
  budgetTotal: string
  /** Tasks done / all (both kinds). */
  tasksDone: number
  tasksTotal: number
  revenue: string
  costs: string
  /** Timesheet hours × cost rate (management cost, not in the ledger). */
  labourCost: string
  profit: string
}

export interface ProjectDocument {
  docType: ProjectDocType
  docId: string
  documentNumber: string | null
  partyName: string
  status: string
  date: number | null
  subtotal: string
  total: string
  /** Bills: the budget category their cost counts toward. */
  category: CostCategory | null
  /** Invoices: open balance and tax the customer withheld so far. */
  balance: string | null
  withheld: string | null
}

export interface ProjectBilling {
  id: string
  kind: BillingKind
  description: string
  gross: string
  retention: string
  dpRecovery: string
  invoiceId: string
  documentNumber: string | null
  invoiceStatus: string
  createdAt: number
}

export interface ProjectTask {
  id: string
  title: string
  dueDate: number | null
  status: TaskStatus
  isMilestone: boolean
  amount: string
  invoiceId: string | null
  documentNumber: string | null
}

export interface ProjectCost {
  id: string
  kind: 'expense' | 'material'
  category: CostCategory
  date: number
  description: string
  itemId: string | null
  itemName: string | null
  qty: string | null
  unitCost: string | null
  amount: string
  accountCode: string
  cashAccountCode: string | null
  rebillable: boolean
  invoiceId: string | null
  voided: boolean
}

const nowUtc = () => Math.floor(Date.now() / 1000)

export function dec(
  value: string,
  field: string,
  opts: { allowZero?: boolean; max?: number } = {}
): Decimal {
  let d: Decimal
  try {
    d = toDecimal(value)
  } catch {
    throw new ProjectError('PROJECT_INVALID_INPUT', `invalid_${field}: ${value}`)
  }
  if (!d.isFinite() || d.isNegative() || (opts.allowZero === false && d.isZero())) {
    throw new ProjectError('PROJECT_INVALID_INPUT', `invalid_${field}: ${value}`)
  }
  if (opts.max !== undefined && d.gt(opts.max)) {
    throw new ProjectError('PROJECT_INVALID_INPUT', `invalid_${field}: ${value}`)
  }
  return d
}

export interface ProjectRow {
  id: string
  code: string
  name: string
  kind: string
  customer_id: string
  customer_name: string
  status: string
  contract_value: string
  retention_pct: string
  tax_rate: string
  billing_type: string
  retainer_amount: string
  down_payment_pct: string
  withholding_rate: string
  start_date: number | null
  end_date: number | null
  notes: string | null
}

const PROJECT_SELECT = `
  SELECT p.id, p.code, p.name, p.kind, p.customer_id, c.name AS customer_name, p.status,
         p.contract_value, p.retention_pct, p.tax_rate, p.billing_type, p.retainer_amount,
         p.down_payment_pct, p.withholding_rate, p.start_date, p.end_date, p.notes
  FROM projects p JOIN customers c ON c.id = p.customer_id`

export function readRow(id: string): ProjectRow {
  const row = getDb().prepare(`${PROJECT_SELECT} WHERE p.id = ?`).get(id) as ProjectRow | undefined
  if (!row) throw new ProjectError('PROJECT_NOT_FOUND', `project_not_found: ${id}`)
  return row
}

export function kindOf(row: ProjectRow): ProjectKind {
  return row.kind === 'construction' ? 'construction' : 'services'
}

/** Refuse a project of the wrong kind for a kind-specific action. */
export function requireKind(row: ProjectRow, kind: ProjectKind): void {
  if (kindOf(row) !== kind) {
    throw new ProjectError('PROJECT_INVALID_INPUT', `project_is_${kindOf(row)}`)
  }
}

export function requireActive(row: ProjectRow): void {
  if (row.status !== 'active') throw new ProjectError('PROJECT_CONFLICT', 'project_not_active')
}

/** Ledger revenue and costs of everything that belongs to a project. */
function profitOf(projectId: string): { revenue: Decimal; costs: Decimal } {
  const rows = getDb()
    .prepare(
      `WITH docs AS (SELECT doc_type, doc_id FROM project_documents WHERE project_id = ?),
       refs AS (
         SELECT 'sales_invoice' AS t, doc_id AS id FROM docs WHERE doc_type = 'sales_invoice'
         UNION ALL SELECT 'vendor_bill', doc_id FROM docs WHERE doc_type = 'vendor_bill'
         UNION ALL SELECT 'sales_credit_note', n.id FROM sales_credit_notes n
           JOIN docs d ON d.doc_type = 'sales_invoice' AND d.doc_id = n.invoice_id
         UNION ALL SELECT 'purchase_debit_note', n.id FROM purchase_debit_notes n
           JOIN docs d ON d.doc_type = 'vendor_bill' AND d.doc_id = n.bill_id
         UNION ALL SELECT 'payment_received', p.id FROM payments_received p
           JOIN docs d ON d.doc_type = 'sales_invoice' AND d.doc_id = p.applied_to_invoice_id
         UNION ALL SELECT 'project_cost', c.id FROM project_costs c WHERE c.project_id = ?
       )
       SELECT a.type, a.code, r.t AS ref_type,
              SUM(CAST(l.debit AS REAL) - CAST(l.credit AS REAL)) AS net
       FROM refs r
       JOIN journal_entries e ON e.ref_id = r.id AND (e.ref_type = r.t OR e.ref_type = r.t || '_void')
         AND e.deleted_at IS NULL
       JOIN journal_entry_lines l ON l.journal_entry_id = e.id
       JOIN chart_of_accounts a ON a.id = l.account_id
       GROUP BY a.type, a.code, r.t`
    )
    .all(projectId, projectId) as Array<{
    type: string
    code: string
    ref_type: string
    net: number
  }>
  let revenue = new Decimal(0)
  let costs = new Decimal(0)
  for (const r of rows) {
    const net = new Decimal(r.net)
    if (r.type === 'revenue') revenue = revenue.minus(net)
    else if (r.type === 'expense') costs = costs.plus(net)
    else if (
      r.code === SYSTEM_ACCOUNT_CODES.inventory &&
      (r.ref_type === 'vendor_bill' || r.ref_type === 'purchase_debit_note')
    ) {
      costs = costs.plus(net)
    }
  }
  return { revenue, costs }
}

interface BillingTotals {
  /** Σ progress gross (what counts toward the contract). */
  gross: Decimal
  retentionHeld: Decimal
  dpBilled: Decimal
  dpRecovered: Decimal
}

export function billingTotals(projectId: string): BillingTotals {
  const rows = getDb()
    .prepare(
      `SELECT b.kind, b.gross, b.retention, b.dp_recovery FROM project_billings b
       JOIN sales_invoices i ON i.id = b.invoice_id
       WHERE b.project_id = ? AND i.deleted_at IS NULL AND i.status <> 'void'`
    )
    .all(projectId) as Array<{
    kind: string
    gross: string
    retention: string
    dp_recovery: string
  }>
  const t: BillingTotals = {
    gross: new Decimal(0),
    retentionHeld: new Decimal(0),
    dpBilled: new Decimal(0),
    dpRecovered: new Decimal(0),
  }
  for (const r of rows) {
    if (r.kind === 'retention') t.retentionHeld = t.retentionHeld.minus(toDecimal(r.gross))
    else if (r.kind === 'down_payment') t.dpBilled = t.dpBilled.plus(toDecimal(r.gross))
    else if (r.kind === 'progress') {
      t.gross = t.gross.plus(toDecimal(r.gross))
      t.retentionHeld = t.retentionHeld.plus(toDecimal(r.retention))
      t.dpRecovered = t.dpRecovered.plus(toDecimal(r.dp_recovery))
    }
  }
  return t
}

/** Σ change orders (contract and budget). */
export function changeOrderTotals(projectId: string): { amount: Decimal; budget: Decimal } {
  const rows = getDb()
    .prepare('SELECT amount, budget_amount FROM project_change_orders WHERE project_id = ?')
    .all(projectId) as Array<{ amount: string; budget_amount: string }>
  let amount = new Decimal(0)
  let budget = new Decimal(0)
  for (const r of rows) {
    amount = amount.plus(toDecimal(r.amount))
    budget = budget.plus(toDecimal(r.budget_amount))
  }
  return { amount, budget }
}

/** Contract value including change orders. */
export function contractTotal(row: ProjectRow): Decimal {
  return toDecimal(row.contract_value).plus(changeOrderTotals(row.id).amount)
}

function budgetLinesTotal(projectId: string): Decimal {
  const rows = getDb()
    .prepare('SELECT amount FROM project_budget_lines WHERE project_id = ?')
    .all(projectId) as Array<{ amount: string }>
  return rows.reduce((s, r) => s.plus(toDecimal(r.amount)), new Decimal(0))
}

/** Timesheet hours × cost rate. */
export function labourCostOf(projectId: string): Decimal {
  const rows = getDb()
    .prepare(
      `SELECT t.hours, m.cost_rate FROM project_time t
       JOIN project_members m ON m.id = t.member_id WHERE t.project_id = ?`
    )
    .all(projectId) as Array<{ hours: string; cost_rate: string }>
  return rows.reduce(
    (s, r) => s.plus(toDecimal(r.hours).mul(toDecimal(r.cost_rate))),
    new Decimal(0)
  )
}

function toSummary(r: ProjectRow): ProjectSummary {
  const totals = billingTotals(r.id)
  const co = changeOrderTotals(r.id)
  const contract = toDecimal(r.contract_value).plus(co.amount)
  const { revenue, costs } = profitOf(r.id)
  const labour = labourCostOf(r.id)
  const tasks = getDb()
    .prepare(
      `SELECT COUNT(*) AS n, SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done
       FROM project_tasks WHERE project_id = ?`
    )
    .get(r.id) as { n: number; done: number | null }
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    kind: kindOf(r),
    customerId: r.customer_id,
    customerName: r.customer_name,
    status: (PROJECT_STATUSES as readonly string[]).includes(r.status)
      ? (r.status as ProjectStatus)
      : 'active',
    contractValue: money(toDecimal(r.contract_value)),
    changeOrdersTotal: money(co.amount),
    contractTotal: money(contract),
    retentionPct: r.retention_pct,
    taxRate: r.tax_rate,
    billingType: (BILLING_TYPES as readonly string[]).includes(r.billing_type)
      ? (r.billing_type as BillingType)
      : 'fixed',
    retainerAmount: money(toDecimal(r.retainer_amount)),
    downPaymentPct: r.down_payment_pct,
    withholdingRate: r.withholding_rate,
    startDate: r.start_date,
    endDate: r.end_date,
    notes: r.notes,
    billedGross: money(totals.gross),
    billedPct: contract.isZero() ? '0.00' : totals.gross.div(contract).mul(100).toFixed(2),
    retentionHeld: money(totals.retentionHeld),
    downPaymentBilled: money(totals.dpBilled),
    downPaymentOutstanding: money(Decimal.max(totals.dpBilled.minus(totals.dpRecovered), 0)),
    budgetTotal: money(budgetLinesTotal(r.id).plus(co.budget)),
    tasksDone: tasks.done ?? 0,
    tasksTotal: tasks.n,
    revenue: money(revenue),
    costs: money(costs),
    labourCost: money(labour),
    profit: money(revenue.minus(costs).minus(labour)),
  }
}

export function listProjects(input: { kind?: ProjectKind | undefined } = {}): ProjectSummary[] {
  const rows = (
    input.kind
      ? getDb().prepare(`${PROJECT_SELECT} WHERE p.kind = ? ORDER BY p.code ASC`).all(input.kind)
      : getDb().prepare(`${PROJECT_SELECT} ORDER BY p.code ASC`).all()
  ) as ProjectRow[]
  return rows.map(toSummary)
}

function nextCode(kind: ProjectKind): string {
  const prefix = kind === 'construction' ? 'KON-' : 'PRJ-'
  const rows = getDb()
    .prepare('SELECT code FROM projects WHERE code LIKE ?')
    .all(`${prefix}%`) as Array<{ code: string }>
  const max = rows.reduce((m, r) => Math.max(m, Number(r.code.slice(4)) || 0), 0)
  return `${prefix}${String(max + 1).padStart(4, '0')}`
}

function requireCustomer(customerId: string): void {
  const row = getDb()
    .prepare('SELECT 1 FROM customers WHERE id = ? AND deleted_at IS NULL')
    .get(customerId)
  if (!row) throw new ProjectError('PROJECT_INVALID_INPUT', `customer_not_found: ${customerId}`)
}

export interface ProjectInput {
  name: string
  customerId: string
  kind?: ProjectKind
  contractValue: string
  retentionPct?: string
  taxRate?: string
  billingType?: BillingType
  retainerAmount?: string
  downPaymentPct?: string
  withholdingRate?: string
  startDate?: number | null
  endDate?: number | null
  notes?: string | null
}

export function createProject(input: ProjectInput): ProjectSummary {
  const kind: ProjectKind = input.kind ?? 'services'
  if (!(PROJECT_KINDS as readonly string[]).includes(kind)) {
    throw new ProjectError('PROJECT_INVALID_INPUT', `invalid_kind: ${kind}`)
  }
  const name = input.name.trim()
  if (!name) throw new ProjectError('PROJECT_INVALID_INPUT', 'name_required')
  requireCustomer(input.customerId)
  const contract = dec(input.contractValue, 'contract_value')
  const retention = dec(input.retentionPct ?? '0', 'retention_pct', { max: 100 })
  const billingType = input.billingType ?? 'fixed'
  if (!(BILLING_TYPES as readonly string[]).includes(billingType)) {
    throw new ProjectError('PROJECT_INVALID_INPUT', `invalid_billing_type: ${billingType}`)
  }
  const id = nanoid()
  const now = nowUtc()
  getDb()
    .prepare(
      `INSERT INTO projects (id, code, name, kind, customer_id, status, contract_value, retention_pct,
         tax_rate, billing_type, retainer_amount, down_payment_pct, withholding_rate,
         start_date, end_date, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      nextCode(kind),
      name,
      kind,
      input.customerId,
      money(contract),
      retention.toFixed(2),
      input.taxRate === undefined ? '11' : dec(input.taxRate, 'tax_rate', { max: 100 }).toString(),
      kind === 'services' ? billingType : 'fixed',
      money(dec(input.retainerAmount ?? '0', 'retainer_amount')),
      dec(input.downPaymentPct ?? '0', 'down_payment_pct', { max: 100 }).toFixed(2),
      dec(input.withholdingRate ?? '0', 'withholding_rate', { max: 100 }).toFixed(2),
      input.startDate ?? null,
      input.endDate ?? null,
      input.notes?.trim() || null,
      now,
      now
    )
  const created = toSummary(readRow(id))
  audit({ entity: 'project', entityId: id, action: 'create', after: created })
  return created
}

export function updateProject(
  input: Partial<Omit<ProjectInput, 'customerId' | 'kind'>> & { id: string; status?: ProjectStatus }
): ProjectSummary {
  const before = readRow(input.id)
  const name = input.name === undefined ? before.name : input.name.trim()
  if (!name) throw new ProjectError('PROJECT_INVALID_INPUT', 'name_required')
  const contract =
    input.contractValue === undefined
      ? toDecimal(before.contract_value)
      : dec(input.contractValue, 'contract_value')
  if (contract.plus(changeOrderTotals(input.id).amount).lt(billingTotals(input.id).gross)) {
    throw new ProjectError('PROJECT_CONFLICT', 'contract_below_billed')
  }
  if (
    input.status !== undefined &&
    !(PROJECT_STATUSES as readonly string[]).includes(input.status)
  ) {
    throw new ProjectError('PROJECT_INVALID_INPUT', `invalid_status: ${input.status}`)
  }
  if (
    input.billingType !== undefined &&
    !(BILLING_TYPES as readonly string[]).includes(input.billingType)
  ) {
    throw new ProjectError('PROJECT_INVALID_INPUT', `invalid_billing_type: ${input.billingType}`)
  }
  const pct = (v: string | undefined, prev: string, field: string) =>
    v === undefined ? prev : dec(v, field, { max: 100 }).toFixed(2)
  getDb()
    .prepare(
      `UPDATE projects SET name = ?, status = ?, contract_value = ?, retention_pct = ?, tax_rate = ?,
         billing_type = ?, retainer_amount = ?, down_payment_pct = ?, withholding_rate = ?,
         start_date = ?, end_date = ?, notes = ?, updated_at = ? WHERE id = ?`
    )
    .run(
      name,
      input.status ?? before.status,
      money(contract),
      pct(input.retentionPct, before.retention_pct, 'retention_pct'),
      input.taxRate === undefined
        ? before.tax_rate
        : dec(input.taxRate, 'tax_rate', { max: 100 }).toString(),
      kindOf(before) === 'services' ? (input.billingType ?? before.billing_type) : 'fixed',
      input.retainerAmount === undefined
        ? before.retainer_amount
        : money(dec(input.retainerAmount, 'retainer_amount')),
      pct(input.downPaymentPct, before.down_payment_pct, 'down_payment_pct'),
      pct(input.withholdingRate, before.withholding_rate, 'withholding_rate'),
      input.startDate === undefined ? before.start_date : input.startDate,
      input.endDate === undefined ? before.end_date : input.endDate,
      input.notes === undefined ? before.notes : input.notes?.trim() || null,
      nowUtc(),
      input.id
    )
  const after = toSummary(readRow(input.id))
  audit({
    entity: 'project',
    entityId: input.id,
    action: 'update',
    before: toSummary(before),
    after,
  })
  return after
}

// ── Detail ──────────────────────────────────────────────────────────────

function documentsOf(id: string): ProjectDocument[] {
  const db = getDb()
  const invoices = db
    .prepare(
      `SELECT 'sales_invoice' AS doc_type, i.id, i.document_number, c.name AS party, i.status,
              coalesce(i.issued_at_utc, i.created_at) AS date, i.subtotal, i.total, d.category,
              (SELECT COALESCE(SUM(CAST(p.amount AS REAL)), 0) FROM payments_received p
                 WHERE p.applied_to_invoice_id = i.id AND p.voided_at_utc IS NULL
                   AND p.method LIKE 'withholding_%') AS withheld
       FROM project_documents d JOIN sales_invoices i ON i.id = d.doc_id
       JOIN customers c ON c.id = i.customer_id
       WHERE d.project_id = ? AND d.doc_type = 'sales_invoice' AND i.deleted_at IS NULL`
    )
    .all(id)
  const bills = db
    .prepare(
      `SELECT 'vendor_bill' AS doc_type, b.id, b.document_number, s.name AS party, b.status,
              coalesce(b.issued_at_utc, b.created_at) AS date, b.subtotal, b.total, d.category,
              NULL AS withheld
       FROM project_documents d JOIN vendor_bills b ON b.id = d.doc_id
       JOIN suppliers s ON s.id = b.supplier_id
       WHERE d.project_id = ? AND d.doc_type = 'vendor_bill' AND b.deleted_at IS NULL`
    )
    .all(id)
  return (
    [...invoices, ...bills] as Array<{
      doc_type: ProjectDocType
      id: string
      document_number: string | null
      party: string
      status: string
      date: number | null
      subtotal: string
      total: string
      category: string | null
      withheld: number | null
    }>
  )
    .map((r) => {
      const isInvoice = r.doc_type === 'sales_invoice'
      const inv =
        isInvoice && (r.status === 'posted' || r.status === 'paid') ? readInvoiceRow(r.id) : null
      const settled = inv ? invoiceSettlement(inv) : null
      const open = settled
        ? Decimal.max(toDecimal(r.total).minus(settled.paid).minus(settled.credited), 0)
        : null
      return {
        docType: r.doc_type,
        docId: r.id,
        documentNumber: r.document_number,
        partyName: r.party,
        status: r.status,
        date: r.date,
        subtotal: r.subtotal,
        total: r.total,
        category: (COST_CATEGORIES as readonly string[]).includes(r.category ?? '')
          ? (r.category as CostCategory)
          : null,
        balance: open === null ? null : money(open),
        withheld: isInvoice ? money(new Decimal(r.withheld ?? 0)) : null,
      }
    })
    .sort((a, b) => (a.date ?? 0) - (b.date ?? 0))
}

function billingsOf(id: string): ProjectBilling[] {
  return (
    getDb()
      .prepare(
        `SELECT b.id, b.kind, b.description, b.gross, b.retention, b.dp_recovery, b.invoice_id,
                i.document_number, i.status AS invoice_status, b.created_at
         FROM project_billings b JOIN sales_invoices i ON i.id = b.invoice_id
         WHERE b.project_id = ? ORDER BY b.created_at ASC, b.rowid ASC`
      )
      .all(id) as Array<{
      id: string
      kind: string
      description: string
      gross: string
      retention: string
      dp_recovery: string
      invoice_id: string
      document_number: string | null
      invoice_status: string
      created_at: number
    }>
  ).map((r) => ({
    id: r.id,
    kind: (['progress', 'retention', 'down_payment', 'time', 'retainer'].includes(r.kind)
      ? r.kind
      : 'progress') as BillingKind,
    description: r.description,
    gross: r.gross,
    retention: r.retention,
    dpRecovery: r.dp_recovery,
    invoiceId: r.invoice_id,
    documentNumber: r.document_number,
    invoiceStatus: r.invoice_status,
    createdAt: r.created_at,
  }))
}

function tasksOf(id: string): ProjectTask[] {
  return (
    getDb()
      .prepare(
        `SELECT t.id, t.title, t.due_date, t.status, t.is_milestone, t.amount, t.invoice_id,
                i.document_number
         FROM project_tasks t LEFT JOIN sales_invoices i ON i.id = t.invoice_id
         WHERE t.project_id = ? ORDER BY t.sort ASC, t.due_date IS NULL, t.due_date ASC, t.rowid ASC`
      )
      .all(id) as Array<{
      id: string
      title: string
      due_date: number | null
      status: string
      is_milestone: number
      amount: string
      invoice_id: string | null
      document_number: string | null
    }>
  ).map((r) => ({
    id: r.id,
    title: r.title,
    dueDate: r.due_date,
    status: ((TASK_STATUSES as readonly string[]).includes(r.status)
      ? r.status
      : 'todo') as TaskStatus,
    isMilestone: r.is_milestone === 1,
    amount: r.amount,
    invoiceId: r.invoice_id,
    documentNumber: r.document_number,
  }))
}

function costsOf(id: string): ProjectCost[] {
  return (
    getDb()
      .prepare(
        `SELECT c.*, it.name AS item_name FROM project_costs c
         LEFT JOIN items it ON it.id = c.item_id
         WHERE c.project_id = ? ORDER BY c.date DESC, c.rowid DESC`
      )
      .all(id) as Array<{
      id: string
      kind: string
      category: string
      date: number
      description: string
      item_id: string | null
      item_name: string | null
      qty: string | null
      unit_cost: string | null
      amount: string
      account_code: string
      cash_account_code: string | null
      rebillable: number
      invoice_id: string | null
      voided_at: number | null
    }>
  ).map((r) => ({
    id: r.id,
    kind: r.kind === 'material' ? 'material' : 'expense',
    category: ((COST_CATEGORIES as readonly string[]).includes(r.category)
      ? r.category
      : 'overhead') as CostCategory,
    date: r.date,
    description: r.description,
    itemId: r.item_id,
    itemName: r.item_name,
    qty: r.qty,
    unitCost: r.unit_cost,
    amount: r.amount,
    accountCode: r.account_code,
    cashAccountCode: r.cash_account_code,
    rebillable: r.rebillable === 1,
    invoiceId: r.invoice_id,
    voided: r.voided_at !== null,
  }))
}

export type ProjectDetail = ProjectSummary & {
  documents: ProjectDocument[]
  billings: ProjectBilling[]
  tasks: ProjectTask[]
  /** Costs booked straight to the job (the summary's `costs` is the ledger total). */
  costEntries: ProjectCost[]
}

export function getProject(id: string): ProjectDetail {
  const row = readRow(id)
  return {
    ...toSummary(row),
    documents: documentsOf(id),
    billings: billingsOf(id),
    tasks: tasksOf(id),
    costEntries: costsOf(id),
  }
}

// ── Documents ───────────────────────────────────────────────────────────

/** Link an existing invoice (same customer) or bill to a project. */
export function linkDocument(input: {
  projectId: string
  docType: ProjectDocType
  docId: string
  category?: CostCategory | null | undefined
}): void {
  const project = readRow(input.projectId)
  const db = getDb()
  if (input.docType === 'sales_invoice') {
    const inv = db
      .prepare('SELECT customer_id FROM sales_invoices WHERE id = ? AND deleted_at IS NULL')
      .get(input.docId) as { customer_id: string } | undefined
    if (!inv) throw new ProjectError('PROJECT_NOT_FOUND', `invoice_not_found: ${input.docId}`)
    if (inv.customer_id !== project.customer_id) {
      throw new ProjectError('PROJECT_INVALID_INPUT', 'invoice_customer_differs')
    }
  } else if (input.docType === 'vendor_bill') {
    const bill = db
      .prepare('SELECT 1 FROM vendor_bills WHERE id = ? AND deleted_at IS NULL')
      .get(input.docId)
    if (!bill) throw new ProjectError('PROJECT_NOT_FOUND', `bill_not_found: ${input.docId}`)
  } else {
    throw new ProjectError('PROJECT_INVALID_INPUT', `invalid_doc_type: ${String(input.docType)}`)
  }
  const category =
    input.docType === 'vendor_bill' && input.category ? requireCategory(input.category) : null
  const existing = db
    .prepare('SELECT project_id FROM project_documents WHERE doc_type = ? AND doc_id = ?')
    .get(input.docType, input.docId) as { project_id: string } | undefined
  if (existing) {
    if (existing.project_id !== input.projectId) {
      throw new ProjectError('PROJECT_CONFLICT', 'document_in_another_project')
    }
    db.prepare(
      'UPDATE project_documents SET category = ? WHERE project_id = ? AND doc_type = ? AND doc_id = ?'
    ).run(category, input.projectId, input.docType, input.docId)
    return
  }
  db.prepare(
    'INSERT INTO project_documents (project_id, doc_type, doc_id, category, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(input.projectId, input.docType, input.docId, category, nowUtc())
}

/** Unlink a document (an invoice the project created stays linked). */
export function unlinkDocument(input: {
  projectId: string
  docType: ProjectDocType
  docId: string
}): void {
  const db = getDb()
  const billed =
    db
      .prepare('SELECT 1 FROM project_billings WHERE project_id = ? AND invoice_id = ?')
      .get(input.projectId, input.docId) ??
    db
      .prepare('SELECT 1 FROM project_time WHERE project_id = ? AND invoice_id = ?')
      .get(input.projectId, input.docId)
  if (billed) throw new ProjectError('PROJECT_CONFLICT', 'billing_invoice_stays_linked')
  db.prepare(
    'DELETE FROM project_documents WHERE project_id = ? AND doc_type = ? AND doc_id = ?'
  ).run(input.projectId, input.docType, input.docId)
}

export function requireCategory(value: string): CostCategory {
  if (!(COST_CATEGORIES as readonly string[]).includes(value)) {
    throw new ProjectError('PROJECT_INVALID_INPUT', `invalid_category: ${value}`)
  }
  return value as CostCategory
}

// ── Invoices the project creates ────────────────────────────────────────

/** A service item used on project invoices (created on first use). */
export function projectItemId(sku: string, name: string, uom: string): string {
  const row = getDb()
    .prepare('SELECT id FROM items WHERE sku = ? AND deleted_at IS NULL')
    .get(sku) as { id: string } | undefined
  if (row) return row.id
  return createItem({
    sku,
    name,
    uom,
    itemType: 'service',
    createdByUserId: getCurrentActorUserId(),
  }).id
}

/** Create a DRAFT invoice for the project's customer and link it. Call inside a transaction. */
export function createProjectInvoice(
  project: ProjectRow,
  lines: Array<Omit<CreateInvoiceLineInput, 'taxRate'>>,
  issuedAtUtc: number | undefined
): string {
  const invoice = createInvoice({
    customerId: project.customer_id,
    currencyCode: baseCurrency(),
    ...(issuedAtUtc !== undefined ? { issuedAtUtc } : {}),
    lines: lines.map((l) => ({ ...l, taxRate: project.tax_rate })),
    createdByUserId: getCurrentActorUserId(),
  })
  getDb()
    .prepare(
      "INSERT INTO project_documents (project_id, doc_type, doc_id, created_at) VALUES (?, 'sales_invoice', ?, ?)"
    )
    .run(project.id, invoice.id, nowUtc())
  return invoice.id
}

/** Record a billing row for an invoice the project created. Call inside a transaction. */
export function insertBilling(input: {
  projectId: string
  kind: BillingKind
  description: string
  gross: Decimal
  retention?: Decimal
  dpRecovery?: Decimal
  invoiceId: string
}): string {
  const id = nanoid()
  getDb()
    .prepare(
      `INSERT INTO project_billings
         (id, project_id, kind, description, gross, retention, dp_recovery, invoice_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.projectId,
      input.kind,
      input.description,
      money(input.gross),
      money(input.retention ?? new Decimal(0)),
      money(input.dpRecovery ?? new Decimal(0)),
      input.invoiceId,
      nowUtc()
    )
  return id
}

export function readBilling(projectId: string, billingId: string): ProjectBilling {
  const billing = billingsOf(projectId).find((b) => b.id === billingId) as ProjectBilling
  audit({ entity: 'project_billing', entityId: billingId, action: 'create', after: billing })
  return billing
}

function terminItemId(): string {
  return projectItemId(TERMIN_ITEM_SKU, 'Termin proyek', 'termin')
}

/**
 * Bill progress: `percent` of the contract (or `amount`). Creates a
 * DRAFT invoice for gross − retention − down-payment recovery.
 */
export function billProgress(input: {
  projectId: string
  description: string
  percent?: string
  amount?: string
  issuedAtUtc?: number
}): ProjectBilling {
  const project = readRow(input.projectId)
  requireActive(project)
  const contract = contractTotal(project)
  let gross: Decimal
  if (input.percent !== undefined) {
    gross = contract
      .mul(dec(input.percent, 'percent', { allowZero: false, max: 100 }))
      .div(100)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
  } else if (input.amount !== undefined) {
    gross = dec(input.amount, 'amount', { allowZero: false })
  } else {
    throw new ProjectError('PROJECT_INVALID_INPUT', 'percent_or_amount_required')
  }
  const totals = billingTotals(project.id)
  if (totals.gross.plus(gross).gt(contract)) {
    throw new ProjectError('PROJECT_CONFLICT', 'billing_exceeds_contract')
  }
  const retention = gross
    .mul(toDecimal(project.retention_pct))
    .div(100)
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
  const dpOutstanding = totals.dpBilled.minus(totals.dpRecovered)
  const dpRecovery = dpOutstanding.gt(0)
    ? Decimal.min(
        gross
          .mul(toDecimal(project.down_payment_pct))
          .div(100)
          .toDecimalPlaces(2, Decimal.ROUND_HALF_UP),
        dpOutstanding
      )
    : new Decimal(0)
  const net = gross.minus(retention).minus(dpRecovery)
  if (net.lte(0)) throw new ProjectError('PROJECT_CONFLICT', 'nothing_left_to_invoice')
  const description = input.description.trim() || 'Termin'
  let id = ''
  getDb().transaction(() => {
    const invoiceId = createProjectInvoice(
      project,
      [{ itemId: terminItemId(), qty: '1', unitPrice: money(net) }],
      input.issuedAtUtc
    )
    id = insertBilling({
      projectId: project.id,
      kind: 'progress',
      description,
      gross,
      retention,
      dpRecovery,
      invoiceId,
    })
  })()
  return readBilling(project.id, id)
}

/** Invoice all retention held so far (a DRAFT invoice, linked). */
export function releaseRetention(input: {
  projectId: string
  description?: string
  issuedAtUtc?: number
}): ProjectBilling {
  const project = readRow(input.projectId)
  const held = billingTotals(project.id).retentionHeld
  if (held.lte(0)) throw new ProjectError('PROJECT_CONFLICT', 'no_retention_held')
  let id = ''
  getDb().transaction(() => {
    const invoiceId = createProjectInvoice(
      project,
      [{ itemId: terminItemId(), qty: '1', unitPrice: money(held) }],
      input.issuedAtUtc
    )
    id = insertBilling({
      projectId: project.id,
      kind: 'retention',
      description: input.description?.trim() || 'Retensi',
      gross: held,
      invoiceId,
    })
  })()
  return readBilling(project.id, id)
}

// ── Tasks & milestones ──────────────────────────────────────────────────

export function saveTask(input: {
  projectId: string
  id?: string | undefined
  title: string
  dueDate?: number | null | undefined
  status?: TaskStatus | undefined
  isMilestone?: boolean | undefined
  amount?: string | undefined
}): ProjectTask {
  readRow(input.projectId)
  const title = input.title.trim()
  if (!title) throw new ProjectError('PROJECT_INVALID_INPUT', 'title_required')
  const status = input.status ?? 'todo'
  if (!(TASK_STATUSES as readonly string[]).includes(status)) {
    throw new ProjectError('PROJECT_INVALID_INPUT', `invalid_status: ${status}`)
  }
  const amount = money(dec(input.amount ?? '0', 'amount'))
  const db = getDb()
  let id = input.id
  if (id) {
    const existing = db
      .prepare('SELECT invoice_id FROM project_tasks WHERE id = ? AND project_id = ?')
      .get(id, input.projectId) as { invoice_id: string | null } | undefined
    if (!existing) throw new ProjectError('PROJECT_NOT_FOUND', `task_not_found: ${id}`)
    db.prepare(
      `UPDATE project_tasks SET title = ?, due_date = ?, status = ?, is_milestone = ?,
         amount = CASE WHEN invoice_id IS NULL THEN ? ELSE amount END WHERE id = ?`
    ).run(title, input.dueDate ?? null, status, input.isMilestone ? 1 : 0, amount, id)
  } else {
    id = nanoid()
    const sort = (
      db
        .prepare('SELECT COALESCE(MAX(sort), 0) + 1 AS s FROM project_tasks WHERE project_id = ?')
        .get(input.projectId) as { s: number }
    ).s
    db.prepare(
      `INSERT INTO project_tasks (id, project_id, title, due_date, status, is_milestone, amount, sort, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.projectId,
      title,
      input.dueDate ?? null,
      status,
      input.isMilestone ? 1 : 0,
      amount,
      sort,
      nowUtc()
    )
  }
  return tasksOf(input.projectId).find((t) => t.id === id) as ProjectTask
}

export function deleteTask(input: { projectId: string; id: string }): void {
  const row = getDb()
    .prepare('SELECT invoice_id FROM project_tasks WHERE id = ? AND project_id = ?')
    .get(input.id, input.projectId) as { invoice_id: string | null } | undefined
  if (!row) throw new ProjectError('PROJECT_NOT_FOUND', `task_not_found: ${input.id}`)
  if (row.invoice_id) throw new ProjectError('PROJECT_CONFLICT', 'milestone_already_billed')
  getDb().prepare('DELETE FROM project_tasks WHERE id = ?').run(input.id)
}

/** Bill a milestone's amount as a termin (counts toward the contract). */
export function billMilestone(input: {
  projectId: string
  taskId: string
  issuedAtUtc?: number
}): ProjectBilling {
  const task = getDb()
    .prepare('SELECT * FROM project_tasks WHERE id = ? AND project_id = ?')
    .get(input.taskId, input.projectId) as
    | { title: string; is_milestone: number; amount: string; invoice_id: string | null }
    | undefined
  if (!task) throw new ProjectError('PROJECT_NOT_FOUND', `task_not_found: ${input.taskId}`)
  if (task.invoice_id) throw new ProjectError('PROJECT_CONFLICT', 'milestone_already_billed')
  if (task.is_milestone !== 1 || toDecimal(task.amount).lte(0)) {
    throw new ProjectError('PROJECT_INVALID_INPUT', 'not_a_billable_milestone')
  }
  const billing = billProgress({
    projectId: input.projectId,
    description: task.title,
    amount: task.amount,
    ...(input.issuedAtUtc !== undefined ? { issuedAtUtc: input.issuedAtUtc } : {}),
  })
  getDb()
    .prepare('UPDATE project_tasks SET invoice_id = ? WHERE id = ?')
    .run(billing.invoiceId, input.taskId)
  return billing
}

// ── Costs booked to the job ─────────────────────────────────────────────

function requireExpenseAccount(code: string): string {
  const row = getDb()
    .prepare('SELECT id, type, is_active FROM chart_of_accounts WHERE code = ?')
    .get(code) as { id: string; type: string; is_active: number } | undefined
  if (code === PROJECT_COST_ACCOUNT && !row) return requireSystemAccount(code)
  if (row?.type !== 'expense' || row.is_active !== 1) {
    throw new ProjectError('PROJECT_INVALID_INPUT', `invalid_expense_account: ${code}`)
  }
  return row.id
}

/**
 * An expense paid for the job from a cash / bank account:
 * Dr expense (default Beban Proyek) / Cr the cash account. `rebillable`
 * costs can be passed on to the customer on the next time invoice.
 */
export function addExpense(input: {
  projectId: string
  date: number
  description: string
  amount: string
  category: CostCategory
  cashAccountCode: string
  accountCode?: string | undefined
  rebillable?: boolean | undefined
}): ProjectCost {
  const project = readRow(input.projectId)
  requireActive(project)
  const description = input.description.trim()
  if (!description) throw new ProjectError('PROJECT_INVALID_INPUT', 'description_required')
  const amount = dec(input.amount, 'amount', { allowZero: false })
  const category = requireCategory(input.category)
  const accountCode = input.accountCode || PROJECT_COST_ACCOUNT
  const expenseId = requireExpenseAccount(accountCode)
  const cashId = cashAccountIdForCode(input.cashAccountCode)
  if (cashId === null) {
    throw new ProjectError(
      'PROJECT_INVALID_INPUT',
      `invalid_cash_account: ${input.cashAccountCode}`
    )
  }
  const id = nanoid()
  const actor = getCurrentActorUserId()
  getDb().transaction(() => {
    getDb()
      .prepare(
        `INSERT INTO project_costs (id, project_id, kind, category, date, description, amount,
           account_code, cash_account_code, rebillable, created_at)
         VALUES (?, ?, 'expense', ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        project.id,
        category,
        input.date,
        description,
        money(amount),
        accountCode,
        input.cashAccountCode,
        input.rebillable ? 1 : 0,
        nowUtc()
      )
    postBaseJournal({
      refType: 'project_cost',
      refId: id,
      tsUtc: input.date,
      memo: `${project.code} · ${description}`,
      postedByUserId: actor,
      currencyCode: baseCurrency(),
      fxRateLocked: '1',
      lines: [
        { accountId: expenseId, side: 'debit', base: amount, original: null },
        { accountId: cashId, side: 'credit', base: amount, original: null },
      ],
    })
  })()
  audit({ entity: 'project_cost', entityId: id, action: 'create', after: { ...input } })
  return costsOf(project.id).find((c) => c.id === id) as ProjectCost
}

/**
 * Stock used on the job: issued from the default warehouse at its
 * average cost. Dr Beban Proyek / Cr Persediaan.
 */
export function issueMaterial(input: {
  projectId: string
  date: number
  itemId: string
  qty: string
  description?: string | undefined
  category?: CostCategory | undefined
  lots?: RawLot[] | undefined
}): ProjectCost {
  const project = readRow(input.projectId)
  requireActive(project)
  const qty = dec(input.qty, 'qty', { allowZero: false })
  const category = requireCategory(input.category ?? 'material')
  const item = getDb()
    .prepare('SELECT name FROM items WHERE id = ? AND deleted_at IS NULL')
    .get(input.itemId) as { name: string } | undefined
  if (!item) throw new ProjectError('PROJECT_NOT_FOUND', `item_not_found: ${input.itemId}`)
  const id = nanoid()
  const actor = getCurrentActorUserId()
  getDb().transaction(() => {
    const warehouseId = ensureDefaultWarehouse().id
    const allocation = resolveOutboundLots({
      itemId: input.itemId,
      warehouseId,
      qty: qty.toString(),
      lots: input.lots ?? [],
    })
    const movement = issueStock({
      itemId: input.itemId,
      warehouseId,
      qty: qty.toString(),
      refType: 'project_cost',
      refId: id,
      createdByUserId: actor,
      tsUtc: input.date,
      ...(allocation !== null ? { lotAllocation: allocation } : {}),
    })
    const unitCost = toDecimal(movement.unitCost)
    const amount = qty.mul(unitCost).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    const description = input.description?.trim() || item.name
    getDb()
      .prepare(
        `INSERT INTO project_costs (id, project_id, kind, category, date, description, item_id, qty,
           unit_cost, amount, account_code, created_at)
         VALUES (?, ?, 'material', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        project.id,
        category,
        input.date,
        description,
        input.itemId,
        qty.toString(),
        movement.unitCost,
        money(amount),
        PROJECT_COST_ACCOUNT,
        nowUtc()
      )
    postBaseJournal({
      refType: 'project_cost',
      refId: id,
      tsUtc: input.date,
      memo: `${project.code} · ${description}`,
      postedByUserId: actor,
      currencyCode: baseCurrency(),
      fxRateLocked: '1',
      lines: [
        {
          accountId: requireSystemAccount(PROJECT_COST_ACCOUNT),
          side: 'debit',
          base: amount,
          original: null,
        },
        {
          accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.inventory),
          side: 'credit',
          base: amount,
          original: null,
        },
      ],
    })
  })()
  audit({ entity: 'project_cost', entityId: id, action: 'create', after: { ...input } })
  return costsOf(project.id).find((c) => c.id === id) as ProjectCost
}

/** Void a cost: reverse its journal (and return issued stock at its cost). */
export function voidCost(input: { projectId: string; id: string }): void {
  const row = getDb()
    .prepare('SELECT * FROM project_costs WHERE id = ? AND project_id = ?')
    .get(input.id, input.projectId) as
    | {
        kind: string
        item_id: string | null
        qty: string | null
        unit_cost: string | null
        invoice_id: string | null
        voided_at: number | null
        date: number
      }
    | undefined
  if (!row) throw new ProjectError('PROJECT_NOT_FOUND', `cost_not_found: ${input.id}`)
  if (row.voided_at !== null) return
  if (row.invoice_id) throw new ProjectError('PROJECT_CONFLICT', 'cost_already_rebilled')
  const actor = getCurrentActorUserId()
  getDb().transaction(() => {
    if (row.kind === 'material' && row.item_id && row.qty) {
      const movements = getDb()
        .prepare(
          `SELECT id, item_id, warehouse_id, qty_out, unit_cost FROM stock_movements
           WHERE ref_type = 'project_cost' AND ref_id = ? ORDER BY rowid ASC`
        )
        .all(input.id) as Array<{
        id: string
        item_id: string
        warehouse_id: string
        qty_out: string
        unit_cost: string
      }>
      for (const m of movements) {
        const reversing = receiveStock({
          itemId: m.item_id,
          warehouseId: m.warehouse_id,
          qty: m.qty_out,
          unitCost: m.unit_cost,
          refType: 'project_cost_void',
          refId: input.id,
          createdByUserId: actor,
        })
        reverseMovementLots(getDb(), m.id, reversing.id)
      }
    }
    reverseSystemEntries({
      refType: 'project_cost',
      refId: input.id,
      tsUtc: row.date,
      postedByUserId: actor,
      memo: 'Void project cost',
    })
    getDb().prepare('UPDATE project_costs SET voided_at = ? WHERE id = ?').run(nowUtc(), input.id)
  })()
  audit({
    entity: 'project_cost',
    entityId: input.id,
    action: 'update',
    after: { id: input.id, voided: true },
  })
}

// ── Tax the customer withholds ──────────────────────────────────────────

/**
 * Record the PPh the customer withheld from a project invoice: PPh 23 on
 * a services project, PPh 4(2) final on a construction project. Default
 * amount: the invoice subtotal (before PPN) × the project's rate.
 */
export function recordProjectWithholding(input: {
  projectId: string
  invoiceId: string
  amount?: string | undefined
  reference?: string | undefined
  paidAtUtc?: number | undefined
  /** Optional active withholding tax code (design D5). */
  taxCodeId?: string | undefined
}) {
  const project = readRow(input.projectId)
  const linked = getDb()
    .prepare(
      "SELECT 1 FROM project_documents WHERE project_id = ? AND doc_type = 'sales_invoice' AND doc_id = ?"
    )
    .get(project.id, input.invoiceId)
  if (!linked) throw new ProjectError('PROJECT_NOT_FOUND', 'invoice_not_in_project')
  const invoice = readInvoiceRow(input.invoiceId)
  if (!invoice) throw new ProjectError('PROJECT_NOT_FOUND', 'invoice_not_found')
  const amount =
    input.amount !== undefined
      ? dec(input.amount, 'amount', { allowZero: false })
      : toDecimal(invoice.subtotal)
          .mul(toDecimal(project.withholding_rate))
          .div(100)
          .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
  if (amount.lte(0)) throw new ProjectError('PROJECT_INVALID_INPUT', 'withholding_rate_is_zero')
  return recordWithholding({
    invoiceId: input.invoiceId,
    kind: kindOf(project) === 'construction' ? 'pph42' : 'pph23',
    amount: money(amount),
    reference: input.reference,
    paidAtUtc: input.paidAtUtc,
    ...(input.taxCodeId !== undefined ? { taxCodeId: input.taxCodeId } : {}),
    actorUserId: getCurrentActorUserId(),
  })
}
