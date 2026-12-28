/**
 * Budgeting: a yearly budget per income and expense account, by
 * month, compared with the actual figures from the ledger.
 *
 * Actual = credit − debit for income accounts, debit − credit for expense
 * accounts, from posted journal lines in the month (local time, the same
 * clock as the period lock). A new budget can start from last year's
 * actual figures, optionally grown by a percentage.
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { toDecimal } from '../fx/rates'

function nowUtc(): number {
  return Math.floor(Date.now() / 1000)
}

const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const

export interface BudgetSummary {
  id: string
  year: number
  name: string
  income: string
  expense: string
}

export interface BudgetAccountRow {
  accountId: string
  code: string
  name: string
  type: 'revenue' | 'expense'
  /** Twelve monthly amounts, January first. */
  months: string[]
}

export interface BudgetDetail extends BudgetSummary {
  accounts: BudgetAccountRow[]
}

interface AccountRow {
  id: string
  code: string
  name: string
  type: 'revenue' | 'expense'
}

function budgetAccounts(): AccountRow[] {
  return getDb()
    .prepare(
      `SELECT id, code, name, type FROM chart_of_accounts
       WHERE type IN ('revenue','expense') AND is_active = 1
       ORDER BY code ASC`
    )
    .all() as AccountRow[]
}

/** [start, end] unix seconds of a month (local time). */
function monthBounds(year: number, month: number): [number, number] {
  const start = Math.floor(new Date(year, month - 1, 1).getTime() / 1000)
  const end = Math.floor(new Date(year, month, 1).getTime() / 1000) - 1
  return [start, end]
}

/** Actual per account per month for a year: Map<accountId, Decimal[12]>. */
function actualsFor(year: number): Map<string, Decimal[]> {
  const db = getDb()
  const out = new Map<string, Decimal[]>()
  const stmt = db.prepare(
    `SELECT l.account_id, a.type,
       SUM(CAST(l.debit AS REAL)) AS debit, SUM(CAST(l.credit AS REAL)) AS credit
     FROM journal_entry_lines l
     JOIN journal_entries e ON e.id = l.journal_entry_id
     JOIN chart_of_accounts a ON a.id = l.account_id
     WHERE e.deleted_at IS NULL AND a.type IN ('revenue','expense')
       AND e.ts_utc BETWEEN ? AND ?
     GROUP BY l.account_id, a.type`
  )
  for (const m of MONTHS) {
    const [start, end] = monthBounds(year, m)
    const rows = stmt.all(start, end) as Array<{
      account_id: string
      type: string
      debit: number | null
      credit: number | null
    }>
    for (const r of rows) {
      const debit = new Decimal(r.debit ?? 0)
      const credit = new Decimal(r.credit ?? 0)
      const amount = (
        r.type === 'revenue' ? credit.minus(debit) : debit.minus(credit)
      ).toDecimalPlaces(0)
      const months = out.get(r.account_id) ?? MONTHS.map(() => new Decimal(0))
      months[m - 1] = amount
      out.set(r.account_id, months)
    }
  }
  return out
}

export function listBudgets(): BudgetSummary[] {
  const rows = getDb()
    .prepare(
      `SELECT b.id, b.year, b.name,
         coalesce(SUM(CASE WHEN a.type = 'revenue' THEN CAST(l.amount AS REAL) END), 0) AS income,
         coalesce(SUM(CASE WHEN a.type = 'expense' THEN CAST(l.amount AS REAL) END), 0) AS expense
       FROM budgets b
       LEFT JOIN budget_lines l ON l.budget_id = b.id
       LEFT JOIN chart_of_accounts a ON a.id = l.account_id
       GROUP BY b.id ORDER BY b.year DESC, b.name COLLATE NOCASE`
    )
    .all() as Array<{ id: string; year: number; name: string; income: number; expense: number }>
  return rows.map((r) => ({
    id: r.id,
    year: r.year,
    name: r.name,
    income: new Decimal(r.income).toFixed(0),
    expense: new Decimal(r.expense).toFixed(0),
  }))
}

export function getBudget(id: string): BudgetDetail {
  const summary = listBudgets().find((b) => b.id === id)
  if (!summary) throw new Error(`budget_not_found: ${id}`)
  const lines = getDb()
    .prepare('SELECT account_id, month, amount FROM budget_lines WHERE budget_id = ?')
    .all(id) as Array<{ account_id: string; month: number; amount: string }>
  const byAccount = new Map<string, string[]>()
  for (const l of lines) {
    const months = byAccount.get(l.account_id) ?? MONTHS.map(() => '0')
    months[l.month - 1] = l.amount
    byAccount.set(l.account_id, months)
  }
  return {
    ...summary,
    accounts: budgetAccounts().map((a) => ({
      accountId: a.id,
      code: a.code,
      name: a.name,
      type: a.type,
      months: byAccount.get(a.id) ?? MONTHS.map(() => '0'),
    })),
  }
}

/**
 * Create a budget for a year. `fromActualYear` fills it from that year's
 * actual figures, grown by `growthPct` (e.g. 10 = +10 %).
 */
export function createBudget(input: {
  year: number
  name: string
  fromActualYear?: number | null | undefined
  growthPct?: string | undefined
}): BudgetDetail {
  const db = getDb()
  const name = input.name.trim()
  if (!name) throw new Error('budget_name_required')
  if (!Number.isInteger(input.year) || input.year < 2000 || input.year > 2100) {
    throw new Error(`invalid_year: ${input.year}`)
  }
  const clash = db
    .prepare('SELECT 1 FROM budgets WHERE year = ? AND name = ? COLLATE NOCASE')
    .get(input.year, name)
  if (clash) throw new Error('budget_name_taken')
  const id = nanoid()
  const now = nowUtc()
  const growth = toDecimal(input.growthPct || '0')
    .div(100)
    .plus(1)
  db.transaction(() => {
    db.prepare(
      'INSERT INTO budgets (id, year, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
    ).run(id, input.year, name, now, now)
    if (input.fromActualYear) {
      const ins = db.prepare(
        'INSERT INTO budget_lines (id, budget_id, account_id, month, amount) VALUES (?, ?, ?, ?, ?)'
      )
      for (const [accountId, months] of actualsFor(input.fromActualYear)) {
        months.forEach((amount, i) => {
          const v = amount.mul(growth).toDecimalPlaces(0)
          if (!v.isZero()) ins.run(nanoid(), id, accountId, i + 1, v.toFixed(0))
        })
      }
    }
  })()
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'budget',
    entityId: id,
    action: 'create',
    after: { year: input.year, name },
  })
  return getBudget(id)
}

/** Replace the monthly amounts of the given accounts. */
export function saveBudgetLines(input: {
  budgetId: string
  accounts: ReadonlyArray<{ accountId: string; months: readonly string[] }>
}): BudgetDetail {
  const db = getDb()
  getBudget(input.budgetId)
  const allowed = new Set(budgetAccounts().map((a) => a.id))
  db.transaction(() => {
    const del = db.prepare('DELETE FROM budget_lines WHERE budget_id = ? AND account_id = ?')
    const ins = db.prepare(
      'INSERT INTO budget_lines (id, budget_id, account_id, month, amount) VALUES (?, ?, ?, ?, ?)'
    )
    for (const a of input.accounts) {
      if (!allowed.has(a.accountId)) throw new Error(`account_not_budgetable: ${a.accountId}`)
      if (a.months.length !== 12) throw new Error('budget_needs_12_months')
      del.run(input.budgetId, a.accountId)
      a.months.forEach((raw, i) => {
        const v = toDecimal(raw || '0')
        if (!v.isFinite()) throw new Error(`invalid_amount: ${raw}`)
        const rounded = v.toDecimalPlaces(0)
        if (!rounded.isZero())
          ins.run(nanoid(), input.budgetId, a.accountId, i + 1, rounded.toFixed(0))
      })
    }
    db.prepare('UPDATE budgets SET updated_at = ? WHERE id = ?').run(nowUtc(), input.budgetId)
  })()
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'budget',
    entityId: input.budgetId,
    action: 'update',
    after: { accounts: input.accounts.length },
  })
  return getBudget(input.budgetId)
}

export function deleteBudget(id: string): void {
  const db = getDb()
  getBudget(id)
  db.transaction(() => {
    db.prepare('DELETE FROM budget_lines WHERE budget_id = ?').run(id)
    db.prepare('DELETE FROM budgets WHERE id = ?').run(id)
  })()
  audit({ actorUserId: getCurrentActorUserId(), entity: 'budget', entityId: id, action: 'delete' })
}

export interface VarianceRow {
  accountId: string
  code: string
  name: string
  type: 'revenue' | 'expense'
  budgetMonth: string
  actualMonth: string
  budgetYtd: string
  actualYtd: string
  /** Actual − budget (YTD). For expenses, positive means overspent. */
  varianceYtd: string
  /** Actual ÷ budget × 100 (YTD), null without a budget. */
  usedPct: string | null
}

export interface BudgetVsActual {
  budgetId: string
  year: number
  month: number
  rows: VarianceRow[]
  totals: {
    income: { budgetYtd: string; actualYtd: string }
    expense: { budgetYtd: string; actualYtd: string }
    profit: { budgetYtd: string; actualYtd: string }
  }
}

/** Budget vs actual for one month and the year to date through it. */
export function budgetVsActual(input: { budgetId: string; month: number }): BudgetVsActual {
  if (!Number.isInteger(input.month) || input.month < 1 || input.month > 12) {
    throw new Error(`invalid_month: ${input.month}`)
  }
  const budget = getBudget(input.budgetId)
  const actuals = actualsFor(budget.year)
  const zero = new Decimal(0)
  const sum = (xs: readonly Decimal[]) => xs.reduce((s, x) => s.plus(x), zero)
  const tot = {
    income: { b: zero, a: zero },
    expense: { b: zero, a: zero },
  }
  const rows: VarianceRow[] = []
  for (const acc of budget.accounts) {
    const b = acc.months.map((m) => toDecimal(m))
    const a = actuals.get(acc.accountId) ?? MONTHS.map(() => zero)
    const bYtd = sum(b.slice(0, input.month))
    const aYtd = sum(a.slice(0, input.month))
    if (bYtd.isZero() && aYtd.isZero() && sum(b).isZero()) continue
    const key = acc.type === 'revenue' ? 'income' : 'expense'
    tot[key].b = tot[key].b.plus(bYtd)
    tot[key].a = tot[key].a.plus(aYtd)
    rows.push({
      accountId: acc.accountId,
      code: acc.code,
      name: acc.name,
      type: acc.type,
      budgetMonth: (b[input.month - 1] ?? zero).toFixed(0),
      actualMonth: (a[input.month - 1] ?? zero).toFixed(0),
      budgetYtd: bYtd.toFixed(0),
      actualYtd: aYtd.toFixed(0),
      varianceYtd: aYtd.minus(bYtd).toFixed(0),
      usedPct: bYtd.isZero() ? null : aYtd.div(bYtd).mul(100).toFixed(1),
    })
  }
  return {
    budgetId: budget.id,
    year: budget.year,
    month: input.month,
    rows,
    totals: {
      income: { budgetYtd: tot.income.b.toFixed(0), actualYtd: tot.income.a.toFixed(0) },
      expense: { budgetYtd: tot.expense.b.toFixed(0), actualYtd: tot.expense.a.toFixed(0) },
      profit: {
        budgetYtd: tot.income.b.minus(tot.expense.b).toFixed(0),
        actualYtd: tot.income.a.minus(tot.expense.a).toFixed(0),
      },
    },
  }
}
