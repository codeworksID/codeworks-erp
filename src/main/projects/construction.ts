/**
 * Construction projects (module `construction`): the RAB budget by
 * category against actual cost, change orders (addendum) that move the
 * contract and the budget, and the down payment (uang muka) that later
 * termins deduct (see billProgress in ./service).
 *
 * Actual cost per category: costs booked to the job (expenses and stock
 * issued) plus linked bills (subtotal, before PPN) by the category chosen
 * when they were linked; a bill linked without one counts as
 * 'unassigned'.
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import { money } from '../accounting/tax'
import { audit } from '../audit/writer'
import { getDb } from '../db/connection'
import { toDecimal } from '../fx/rates'
import {
  billingTotals,
  COST_CATEGORIES,
  type CostCategory,
  changeOrderTotals,
  contractTotal,
  createProjectInvoice,
  dec,
  insertBilling,
  type ProjectBilling,
  ProjectError,
  projectItemId,
  readBilling,
  readRow,
  requireActive,
  requireCategory,
  requireKind,
} from './service'

export interface BudgetLine {
  id: string
  category: CostCategory
  description: string
  qty: string
  unit: string | null
  unitCost: string
  amount: string
}

export interface ChangeOrder {
  id: string
  number: string
  date: number
  description: string
  amount: string
  budgetAmount: string
}

export interface BudgetRow {
  category: CostCategory | 'unassigned' | 'changeOrders'
  budget: string
  actual: string
  /** actual / budget × 100 (null without a budget). */
  usedPct: string | null
}

const nowUtc = () => Math.floor(Date.now() / 1000)

function constructionProject(projectId: string) {
  const project = readRow(projectId)
  requireKind(project, 'construction')
  return project
}

export function listBudgetLines(projectId: string): BudgetLine[] {
  return (
    getDb()
      .prepare(
        'SELECT * FROM project_budget_lines WHERE project_id = ? ORDER BY sort ASC, rowid ASC'
      )
      .all(projectId) as Array<{
      id: string
      category: string
      description: string
      qty: string
      unit: string | null
      unit_cost: string
      amount: string
    }>
  ).map((r) => ({
    id: r.id,
    category: ((COST_CATEGORIES as readonly string[]).includes(r.category)
      ? r.category
      : 'overhead') as CostCategory,
    description: r.description,
    qty: r.qty,
    unit: r.unit,
    unitCost: r.unit_cost,
    amount: r.amount,
  }))
}

export function saveBudgetLine(input: {
  projectId: string
  id?: string | undefined
  category: CostCategory
  description: string
  qty: string
  unit?: string | null | undefined
  unitCost: string
}): BudgetLine {
  constructionProject(input.projectId)
  const description = input.description.trim()
  if (!description) throw new ProjectError('PROJECT_INVALID_INPUT', 'description_required')
  const category = requireCategory(input.category)
  const qty = dec(input.qty, 'qty', { allowZero: false })
  const unitCost = dec(input.unitCost, 'unit_cost')
  const amount = money(qty.mul(unitCost))
  const db = getDb()
  let id = input.id
  if (id) {
    const res = db
      .prepare(
        `UPDATE project_budget_lines SET category = ?, description = ?, qty = ?, unit = ?,
           unit_cost = ?, amount = ? WHERE id = ? AND project_id = ?`
      )
      .run(
        category,
        description,
        qty.toString(),
        input.unit?.trim() || null,
        money(unitCost),
        amount,
        id,
        input.projectId
      )
    if (res.changes === 0)
      throw new ProjectError('PROJECT_NOT_FOUND', `budget_line_not_found: ${id}`)
  } else {
    id = nanoid()
    const sort = (
      db
        .prepare(
          'SELECT COALESCE(MAX(sort), 0) + 1 AS s FROM project_budget_lines WHERE project_id = ?'
        )
        .get(input.projectId) as { s: number }
    ).s
    db.prepare(
      `INSERT INTO project_budget_lines (id, project_id, category, description, qty, unit, unit_cost, amount, sort, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.projectId,
      category,
      description,
      qty.toString(),
      input.unit?.trim() || null,
      money(unitCost),
      amount,
      sort,
      nowUtc()
    )
  }
  return listBudgetLines(input.projectId).find((l) => l.id === id) as BudgetLine
}

export function deleteBudgetLine(input: { projectId: string; id: string }): void {
  constructionProject(input.projectId)
  getDb()
    .prepare('DELETE FROM project_budget_lines WHERE id = ? AND project_id = ?')
    .run(input.id, input.projectId)
}

/** Budget vs actual per category (plus unassigned bills and change-order budget). */
export function budgetVsActual(projectId: string): BudgetRow[] {
  const db = getDb()
  const budget = new Map<string, Decimal>()
  for (const l of listBudgetLines(projectId)) {
    budget.set(l.category, (budget.get(l.category) ?? new Decimal(0)).plus(toDecimal(l.amount)))
  }
  const actual = new Map<string, Decimal>()
  const add = (k: string, v: Decimal) => actual.set(k, (actual.get(k) ?? new Decimal(0)).plus(v))
  for (const c of db
    .prepare(
      'SELECT category, amount FROM project_costs WHERE project_id = ? AND voided_at IS NULL'
    )
    .all(projectId) as Array<{ category: string; amount: string }>) {
    add(c.category, toDecimal(c.amount))
  }
  for (const b of db
    .prepare(
      `SELECT d.category, v.subtotal FROM project_documents d
       JOIN vendor_bills v ON v.id = d.doc_id
       WHERE d.project_id = ? AND d.doc_type = 'vendor_bill' AND v.deleted_at IS NULL
         AND v.status NOT IN ('void', 'draft')`
    )
    .all(projectId) as Array<{ category: string | null; subtotal: string }>) {
    add(b.category ?? 'unassigned', toDecimal(b.subtotal))
  }
  const row = (category: BudgetRow['category'], b: Decimal, a: Decimal): BudgetRow => ({
    category,
    budget: money(b),
    actual: money(a),
    usedPct: b.gt(0) ? a.div(b).mul(100).toFixed(1) : null,
  })
  const rows: BudgetRow[] = COST_CATEGORIES.map((c) =>
    row(c, budget.get(c) ?? new Decimal(0), actual.get(c) ?? new Decimal(0))
  )
  const coBudget = changeOrderTotals(projectId).budget
  if (!coBudget.isZero()) rows.push(row('changeOrders', coBudget, new Decimal(0)))
  const unassigned = actual.get('unassigned')
  if (unassigned && !unassigned.isZero()) {
    rows.push(row('unassigned', new Decimal(0), unassigned))
  }
  return rows
}

export function listChangeOrders(projectId: string): ChangeOrder[] {
  return (
    getDb()
      .prepare(
        'SELECT * FROM project_change_orders WHERE project_id = ? ORDER BY date ASC, rowid ASC'
      )
      .all(projectId) as Array<{
      id: string
      number: string
      date: number
      description: string
      amount: string
      budget_amount: string
    }>
  ).map((r) => ({
    id: r.id,
    number: r.number,
    date: r.date,
    description: r.description,
    amount: r.amount,
    budgetAmount: r.budget_amount,
  }))
}

/**
 * Add a change order: `amount` is added to the contract (`deduct` makes
 * it a reduction), `budgetAmount` to the budget the same way.
 */
export function addChangeOrder(input: {
  projectId: string
  date: number
  description: string
  amount: string
  budgetAmount?: string | undefined
  deduct?: boolean | undefined
}): ChangeOrder {
  const project = constructionProject(input.projectId)
  requireActive(project)
  const description = input.description.trim()
  if (!description) throw new ProjectError('PROJECT_INVALID_INPUT', 'description_required')
  const sign = input.deduct ? -1 : 1
  const amount = dec(input.amount, 'amount', { allowZero: false }).mul(sign)
  const budgetAmount = dec(input.budgetAmount ?? '0', 'budget_amount').mul(sign)
  if (contractTotal(project).plus(amount).lt(billingTotals(project.id).gross)) {
    throw new ProjectError('PROJECT_CONFLICT', 'contract_below_billed')
  }
  const db = getDb()
  const n = (
    db
      .prepare('SELECT COUNT(*) AS n FROM project_change_orders WHERE project_id = ?')
      .get(project.id) as { n: number }
  ).n
  const id = nanoid()
  db.prepare(
    `INSERT INTO project_change_orders (id, project_id, number, date, description, amount, budget_amount, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    project.id,
    `CO-${String(n + 1).padStart(3, '0')}`,
    input.date,
    description,
    money(amount),
    money(budgetAmount),
    nowUtc()
  )
  const created = listChangeOrders(project.id).find((c) => c.id === id) as ChangeOrder
  audit({
    entity: 'project',
    entityId: project.id,
    action: 'update',
    after: { changeOrder: created },
  })
  return created
}

export function deleteChangeOrder(input: { projectId: string; id: string }): void {
  const project = constructionProject(input.projectId)
  const row = getDb()
    .prepare('SELECT amount FROM project_change_orders WHERE id = ? AND project_id = ?')
    .get(input.id, input.projectId) as { amount: string } | undefined
  if (!row) throw new ProjectError('PROJECT_NOT_FOUND', `change_order_not_found: ${input.id}`)
  if (contractTotal(project).minus(toDecimal(row.amount)).lt(billingTotals(project.id).gross)) {
    throw new ProjectError('PROJECT_CONFLICT', 'contract_below_billed')
  }
  getDb().prepare('DELETE FROM project_change_orders WHERE id = ?').run(input.id)
}

/** Invoice the down payment (contract × down payment %), once (DRAFT). */
export function billDownPayment(input: {
  projectId: string
  issuedAtUtc?: number | undefined
}): ProjectBilling {
  const project = constructionProject(input.projectId)
  requireActive(project)
  const pct = toDecimal(project.down_payment_pct)
  if (pct.lte(0)) throw new ProjectError('PROJECT_INVALID_INPUT', 'down_payment_pct_is_zero')
  const totals = billingTotals(project.id)
  if (totals.dpBilled.gt(0))
    throw new ProjectError('PROJECT_CONFLICT', 'down_payment_already_billed')
  if (totals.gross.gt(0)) throw new ProjectError('PROJECT_CONFLICT', 'termin_already_billed')
  const amount = contractTotal(project).mul(pct).div(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
  if (amount.lte(0)) throw new ProjectError('PROJECT_INVALID_INPUT', 'contract_is_zero')
  let id = ''
  getDb().transaction(() => {
    const invoiceId = createProjectInvoice(
      project,
      [
        {
          itemId: projectItemId('PROJ-DP', 'Uang muka proyek', 'paket'),
          qty: '1',
          unitPrice: money(amount),
        },
      ],
      input.issuedAtUtc
    )
    id = insertBilling({
      projectId: project.id,
      kind: 'down_payment',
      description: `Uang muka ${pct.toFixed(0)}%`,
      gross: amount,
      invoiceId,
    })
  })()
  return readBilling(project.id, id)
}
