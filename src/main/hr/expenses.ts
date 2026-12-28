/**
 * Expense categories, employee claims and cash advances (design D9-D11).
 *
 * Approving a claim books it; paying it settles what the company owes:
 *   approve  Dr expense accounts (net of tax), Dr input tax
 *            Cr 1260 Uang Muka Karyawan (the part an advance covers)
 *            Cr 2330 Utang Reimburse Karyawan (the rest)
 *   pay      Dr 2330 / Cr cash or bank
 *   advance  Dr 1260 / Cr cash or bank; money handed back does the reverse
 * Voids mirror the original entries on their original dates.
 */
import type {
  DecideClaimRequest,
  EmployeeAdvance,
  ExpenseCategory,
  ExpenseClaim,
  ExpenseClaimDetail,
  ExpenseClaimLine,
  ExpenseClaimStatus,
  IssueAdvanceRequest,
  ListAdvancesRequest,
  ListClaimsRequest,
  PayClaimRequest,
  ReturnAdvanceRequest,
  SaveCategoryRequest,
  SaveClaimRequest,
} from '@shared/ipc-modules/expenses'
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import {
  postJournalEntry,
  requireSystemAccount,
  reverseSystemEntries,
  SEED_CHART_ACCOUNTS,
  systemEntryTsUtc,
} from '../accounting/service'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { cashAccountIdForCode } from '../bank/service'
import { clean, nowUtc, patch } from '../crm/visibility'
import { getDb } from '../db/connection'
import { baseCurrency } from '../region/service'
import { ExpenseError, type ExpenseErrorCode } from './errors'
import { listScope, mayAccessEmployee, resolveTargetEmployee } from './target'

const ADVANCES_ACCOUNT = '1260'
const REIMBURSEMENTS_ACCOUNT = '2330'
const INPUT_TAX_ACCOUNT = '1400'

const refuse = (code: ExpenseErrorCode, message: string) => new ExpenseError(code, message)
const invalid = (message: string) => refuse('EXPENSE_INVALID_INPUT', message)
const conflict = (message: string) => refuse('EXPENSE_CONFLICT', message)
const money = (d: Decimal.Value) => new Decimal(d).toFixed(4, Decimal.ROUND_HALF_UP)
const sumOf = (values: string[]) => values.reduce((s, v) => s.plus(v), new Decimal(0))

/** An amount as stored: four decimals, still above zero after rounding. */
function positiveMoney(value: string): string {
  const amount = money(value)
  if (new Decimal(amount).lte(0)) throw invalid('invalid_amount')
  return amount
}

function cashAccount(code: string): string {
  const id = cashAccountIdForCode(code)
  if (id === null) throw invalid(`invalid_cash_account: ${code}`)
  return id
}

function writeAudit(
  entity: string,
  entityId: string,
  action: 'create' | 'update' | 'delete' | 'post' | 'void',
  before: unknown,
  after: unknown
): void {
  audit({ actorUserId: getCurrentActorUserId(), entity, entityId, action, before, after })
}

interface Posting {
  accountId: string
  side: 'debit' | 'credit'
  amount: Decimal
}

function post(tsUtc: number, refType: string, refId: string, memo: string, lines: Posting[]): void {
  const currencyCode = baseCurrency(getDb())
  postJournalEntry({
    tsUtc,
    memo,
    refType,
    refId,
    postedByUserId: getCurrentActorUserId(),
    lines: lines
      .filter((l) => l.amount.gt(0))
      .map((l) => ({
        accountId: l.accountId,
        debit: l.side === 'debit' ? money(l.amount) : '0.0000',
        credit: l.side === 'credit' ? money(l.amount) : '0.0000',
        currencyCode,
      })),
  })
}

/** Mirror a document's entry on its own date; nothing happens without one. */
function reverse(refType: string, refId: string, memo: string): void {
  const tsUtc = systemEntryTsUtc(refType, refId)
  if (tsUtc === null) return
  reverseSystemEntries({
    refType,
    refId,
    tsUtc,
    memo,
    postedByUserId: getCurrentActorUserId(),
  })
}

// ── Categories ───────────────────────────────────────────────────────────

interface CategoryRow {
  id: string
  name: string
  account_code: string
  account_name: string | null
  is_active: number
}

const CATEGORY_SELECT = `SELECT c.id, c.name, c.account_code, a.name AS account_name, c.is_active
  FROM expense_categories c LEFT JOIN chart_of_accounts a ON a.code = c.account_code`

const toCategory = (r: CategoryRow): ExpenseCategory => ({
  id: r.id,
  name: r.name,
  accountCode: r.account_code,
  accountName: r.account_name ?? '',
  isActive: r.is_active === 1,
})

export function listExpenseCategories(
  input: { includeInactive?: boolean | undefined } = {}
): ExpenseCategory[] {
  return (
    getDb()
      .prepare(`${CATEGORY_SELECT} WHERE ? = 1 OR c.is_active = 1 ORDER BY c.name, c.rowid`)
      .all(input.includeInactive ? 1 : 0) as CategoryRow[]
  ).map(toCategory)
}

function readCategory(id: string): ExpenseCategory | null {
  const row = getDb().prepare(`${CATEGORY_SELECT} WHERE c.id = ?`).get(id) as
    | CategoryRow
    | undefined
  return row ? toCategory(row) : null
}

/** An active expense account; one of the starter chart is added when absent. */
function requireExpenseAccount(code: string): void {
  const row = getDb()
    .prepare('SELECT type, is_active FROM chart_of_accounts WHERE code = ?')
    .get(code) as { type: string; is_active: number } | undefined
  const type = row
    ? row.is_active === 1 && row.type
    : SEED_CHART_ACCOUNTS.find((a) => a.code === code)?.type
  if (type !== 'expense') throw refuse('ACCOUNT_INVALID', `account_invalid: ${code}`)
  if (!row) requireSystemAccount(code)
}

export function saveExpenseCategory(input: SaveCategoryRequest): ExpenseCategory {
  const db = getDb()
  const name = input.name.trim()
  const before = input.id === undefined ? null : readCategory(input.id)
  if (input.id !== undefined && before === null) {
    throw refuse('EXPENSE_NOT_FOUND', `category_not_found: ${input.id}`)
  }
  const key = name.toLowerCase()
  const taken = listExpenseCategories({ includeInactive: true }).some(
    (c) => c.id !== input.id && c.name.toLowerCase() === key
  )
  if (taken) throw conflict('category_name_taken')
  const id = before?.id ?? nanoid()
  const active = (input.isActive ?? true) ? 1 : 0
  const now = nowUtc()
  return db.transaction(() => {
    requireExpenseAccount(input.accountCode)
    if (before) {
      db.prepare(
        'UPDATE expense_categories SET name = ?, account_code = ?, is_active = ?, updated_at = ? WHERE id = ?'
      ).run(name, input.accountCode, active, now, id)
    } else {
      db.prepare(
        `INSERT INTO expense_categories (id, name, account_code, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(id, name, input.accountCode, active, now, now)
    }
    const after = readCategory(id) as ExpenseCategory
    writeAudit('expense_category', id, before ? 'update' : 'create', before ?? undefined, after)
    return after
  })()
}

// ── Advances: reading ────────────────────────────────────────────────────

interface AdvanceRow {
  id: string
  employee_id: string
  employee_code: string
  employee_name: string
  issued_at_utc: number
  amount: string
  cash_account_code: string
  note: string | null
  status: 'open' | 'closed' | 'void'
  created_at: number
}

const ADVANCE_SELECT = `SELECT a.*, e.code AS employee_code, e.name AS employee_name,
    c.code AS cash_account_code
  FROM employee_advances a JOIN employees e ON e.id = a.employee_id
  JOIN chart_of_accounts c ON c.id = a.cash_account_id`

function toAdvance(r: AdvanceRow): EmployeeAdvance {
  const used = getDb()
    .prepare('SELECT kind, amount FROM employee_advance_settlements WHERE advance_id = ?')
    .all(r.id) as Array<{ kind: 'claim' | 'return'; amount: string }>
  const of = (kind: string) => sumOf(used.filter((u) => u.kind === kind).map((u) => u.amount))
  const settled = of('claim')
  const returned = of('return')
  return {
    id: r.id,
    employeeId: r.employee_id,
    employeeCode: r.employee_code,
    employeeName: r.employee_name,
    issuedAtUtc: r.issued_at_utc,
    amount: r.amount,
    settled: money(settled),
    returned: money(returned),
    open: money(new Decimal(r.amount).minus(settled).minus(returned)),
    cashAccountCode: r.cash_account_code,
    note: r.note,
    status: r.status,
    createdAt: r.created_at,
  }
}

function findAdvance(id: string): EmployeeAdvance | null {
  const row = getDb().prepare(`${ADVANCE_SELECT} WHERE a.id = ?`).get(id) as AdvanceRow | undefined
  return row ? toAdvance(row) : null
}

function readAdvance(id: string): EmployeeAdvance {
  const advance = findAdvance(id)
  if (advance === null) throw refuse('EXPENSE_NOT_FOUND', `advance_not_found: ${id}`)
  return advance
}

function setAdvanceStatus(id: string, status: EmployeeAdvance['status']): void {
  getDb()
    .prepare('UPDATE employee_advances SET status = ?, updated_at = ? WHERE id = ?')
    .run(status, nowUtc(), id)
}

function addSettlement(input: {
  id: string
  advanceId: string
  kind: 'claim' | 'return'
  claimId: string | null
  amount: string
  cashAccountId: string | null
  atUtc: number
}): void {
  getDb()
    .prepare(
      `INSERT INTO employee_advance_settlements (id, advance_id, kind, claim_id, amount,
         cash_account_id, at_utc, created_at)
       VALUES (@id, @advanceId, @kind, @claimId, @amount, @cashAccountId, @atUtc, @now)`
    )
    .run({ ...input, now: nowUtc() })
}

// ── Claims ───────────────────────────────────────────────────────────────

interface ClaimRow {
  id: string
  employee_id: string
  employee_code: string
  employee_name: string
  status: ExpenseClaimStatus
  title: string
  note: string | null
  total: string
  tax_total: string
  advance_id: string | null
  settled_from_advance: string
  payable: string
  submitted_at: number | null
  decided_by_name: string | null
  decided_at: number | null
  decision_note: string | null
  approved_at_utc: number | null
  paid_at_utc: number | null
  paid_cash_account_code: string | null
  created_at: number
  updated_at: number
}

const CLAIM_SELECT = `SELECT c.*, e.code AS employee_code, e.name AS employee_name,
    COALESCE(u.display_name, u.username) AS decided_by_name, a.code AS paid_cash_account_code
  FROM expense_claims c JOIN employees e ON e.id = c.employee_id
  LEFT JOIN users u ON u.id = c.decided_by_user_id
  LEFT JOIN chart_of_accounts a ON a.id = c.paid_cash_account_id`

function toClaim(r: ClaimRow): ExpenseClaim {
  return {
    id: r.id,
    employeeId: r.employee_id,
    employeeCode: r.employee_code,
    employeeName: r.employee_name,
    status: r.status,
    title: r.title,
    note: r.note,
    total: r.total,
    taxTotal: r.tax_total,
    advanceId: r.advance_id,
    settledFromAdvance: r.settled_from_advance,
    payable: r.payable,
    submittedAt: r.submitted_at,
    decidedByName: r.decided_by_name,
    decidedAt: r.decided_at,
    decisionNote: r.decision_note,
    approvedAtUtc: r.approved_at_utc,
    paidAtUtc: r.paid_at_utc,
    paidCashAccountCode: r.paid_cash_account_code,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function claimLines(claimId: string): ExpenseClaimLine[] {
  return getDb()
    .prepare(
      `SELECT l.id, l.expense_date AS expenseDate, l.category_id AS categoryId,
              c.name AS categoryName, c.account_code AS accountCode, l.description, l.amount,
              l.tax_code_id AS taxCodeId, l.tax_rate AS taxRate, l.tax_amount AS taxAmount
       FROM expense_claim_lines l JOIN expense_categories c ON c.id = l.category_id
       WHERE l.claim_id = ? ORDER BY l.sort_order`
    )
    .all(claimId) as ExpenseClaimLine[]
}

/** Status of a claim the caller may see; null for any other id. */
export function visibleClaimStatus(id: string): ExpenseClaimStatus | null {
  const row = getDb()
    .prepare('SELECT employee_id, status FROM expense_claims WHERE id = ?')
    .get(id) as { employee_id: string; status: ExpenseClaimStatus } | undefined
  return row && mayAccessEmployee(row.employee_id) ? row.status : null
}

export function getExpenseClaim(id: string): ExpenseClaimDetail {
  if (visibleClaimStatus(id) === null) {
    throw refuse('EXPENSE_NOT_FOUND', `claim_not_found: ${id}`)
  }
  const row = getDb().prepare(`${CLAIM_SELECT} WHERE c.id = ?`).get(id) as ClaimRow
  return { ...toClaim(row), lines: claimLines(id) }
}

export function listExpenseClaims(input: ListClaimsRequest): ExpenseClaim[] {
  const rows = getDb()
    .prepare(
      `${CLAIM_SELECT}
       WHERE (@employee IS NULL OR c.employee_id = @employee)
         AND (@status IS NULL OR c.status = @status)
       ORDER BY c.created_at DESC, c.rowid DESC`
    )
    .all({ employee: listScope(input.employeeId), status: input.status ?? null }) as ClaimRow[]
  return rows.map(toClaim)
}

function draftClaim(id: string): ExpenseClaimDetail {
  const claim = getExpenseClaim(id)
  if (claim.status !== 'draft') throw conflict(`claim_not_draft: ${id}`)
  return claim
}

/** Check a line against its category and tax code; the tax is inside the amount. */
function prepareLine(line: SaveClaimRequest['lines'][number]) {
  const category = readCategory(line.categoryId)
  if (!category?.isActive) throw invalid(`category_not_found: ${line.categoryId}`)
  const taxCodeId = line.taxCodeId ?? null
  let rate = new Decimal(0)
  if (taxCodeId !== null) {
    const code = getDb()
      .prepare('SELECT rate FROM tax_codes WHERE id = ? AND is_active = 1')
      .get(taxCodeId) as { rate: string } | undefined
    if (!code) throw invalid(`tax_code_not_found: ${taxCodeId}`)
    rate = new Decimal(code.rate)
  }
  const amount = positiveMoney(line.amount)
  const tax = new Decimal(amount)
    .mul(rate)
    .div(rate.plus(100))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
  return {
    expenseDate: line.expenseDate,
    categoryId: line.categoryId,
    description: clean(line.description),
    amount,
    taxCodeId,
    taxRate: money(rate),
    taxAmount: money(tax),
  }
}

export function saveExpenseClaim(input: SaveClaimRequest): ExpenseClaimDetail {
  const db = getDb()
  const before = input.id === undefined ? null : draftClaim(input.id)
  if (before && input.employeeId !== undefined && input.employeeId !== before.employeeId) {
    throw invalid('employee_fixed')
  }
  const employeeId =
    before?.employeeId ?? resolveTargetEmployee(input.employeeId, { requireActive: true }).id
  if (input.advanceId) {
    const advance = findAdvance(input.advanceId)
    if (advance?.status !== 'open' || advance.employeeId !== employeeId) {
      throw invalid(`advance_not_open: ${input.advanceId}`)
    }
  }
  const lines = input.lines.map(prepareLine)

  const id = before?.id ?? nanoid()
  const now = nowUtc()
  const header = {
    id,
    title: input.title.trim(),
    note: input.note === undefined ? (before?.note ?? null) : clean(input.note),
    total: money(sumOf(lines.map((l) => l.amount))),
    taxTotal: money(sumOf(lines.map((l) => l.taxAmount))),
    advanceId: patch(input.advanceId, before?.advanceId ?? null),
    now,
  }
  return db.transaction(() => {
    if (before) {
      db.prepare(
        `UPDATE expense_claims SET title = @title, note = @note, total = @total,
           tax_total = @taxTotal, advance_id = @advanceId, updated_at = @now WHERE id = @id`
      ).run(header)
      db.prepare('DELETE FROM expense_claim_lines WHERE claim_id = ?').run(id)
    } else {
      db.prepare(
        `INSERT INTO expense_claims (id, employee_id, status, title, note, total, tax_total,
           advance_id, created_by_user_id, created_at, updated_at)
         VALUES (@id, @employeeId, 'draft', @title, @note, @total, @taxTotal, @advanceId,
           @createdBy, @now, @now)`
      ).run({ ...header, employeeId, createdBy: getCurrentActorUserId() })
    }
    const insert = db.prepare(
      `INSERT INTO expense_claim_lines (id, claim_id, expense_date, category_id, description,
         amount, tax_code_id, tax_rate, tax_amount, sort_order)
       VALUES (@id, @claimId, @expenseDate, @categoryId, @description, @amount, @taxCodeId,
         @taxRate, @taxAmount, @sortOrder)`
    )
    lines.forEach((line, sortOrder) => {
      insert.run({ ...line, id: nanoid(), claimId: id, sortOrder })
    })
    const after = getExpenseClaim(id)
    writeAudit('expense_claim', id, before ? 'update' : 'create', before ?? undefined, after)
    return after
  })()
}

export function deleteExpenseClaim(id: string): void {
  const db = getDb()
  const before = draftClaim(id)
  db.transaction(() => {
    db.prepare('DELETE FROM expense_claim_lines WHERE claim_id = ?').run(id)
    db.prepare('DELETE FROM expense_claims WHERE id = ?').run(id)
    writeAudit('expense_claim', id, 'delete', before, undefined)
  })()
}

/** Run a change on a claim and record it, all or nothing. */
function changeClaim(
  before: ExpenseClaimDetail,
  action: 'update' | 'post' | 'void',
  change: (now: number) => void
): ExpenseClaimDetail {
  return getDb().transaction(() => {
    change(nowUtc())
    const after = getExpenseClaim(before.id)
    writeAudit('expense_claim', before.id, action, before, after)
    return after
  })()
}

export function submitExpenseClaim(id: string): ExpenseClaimDetail {
  return changeClaim(draftClaim(id), 'update', (now) => {
    getDb()
      .prepare(
        "UPDATE expense_claims SET status = 'submitted', submitted_at = ?, updated_at = ? WHERE id = ?"
      )
      .run(now, now, id)
  })
}

export function cancelExpenseClaim(id: string): ExpenseClaimDetail {
  const claim = getExpenseClaim(id)
  if (claim.status !== 'draft' && claim.status !== 'submitted') {
    throw conflict(`claim_not_cancellable: ${id}`)
  }
  return changeClaim(claim, 'update', (now) => {
    getDb()
      .prepare("UPDATE expense_claims SET status = 'cancelled', updated_at = ? WHERE id = ?")
      .run(now, id)
  })
}

/** Expense and input-tax debits of a claim, each account once, by code. */
function claimDebits(claim: ExpenseClaimDetail): Posting[] {
  const expense = new Map<string, Decimal>()
  const tax = new Map<string, Decimal>()
  const add = (map: Map<string, Decimal>, code: string, amount: Decimal) =>
    map.set(code, (map.get(code) ?? new Decimal(0)).plus(amount))
  const inputAccount = getDb().prepare('SELECT input_account_code FROM tax_codes WHERE id = ?')
  for (const line of claim.lines) {
    add(expense, line.accountCode, new Decimal(line.amount).minus(line.taxAmount))
    if (line.taxCodeId === null) continue
    const row = inputAccount.get(line.taxCodeId) as { input_account_code: string | null }
    add(tax, row.input_account_code ?? INPUT_TAX_ACCOUNT, new Decimal(line.taxAmount))
  }
  return [expense, tax].flatMap((map) =>
    [...map.entries()]
      .filter(([, amount]) => amount.gt(0))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([code, amount]) => ({
        accountId: requireSystemAccount(code),
        side: 'debit' as const,
        amount,
      }))
  )
}

export function decideExpenseClaim(input: DecideClaimRequest): ExpenseClaimDetail {
  const db = getDb()
  const { id } = input
  const claim = getExpenseClaim(id)
  if (claim.status !== 'submitted') throw conflict(`claim_not_submitted: ${id}`)
  const decidedBy = getCurrentActorUserId()
  const note = clean(input.note)
  if (input.decision === 'reject') {
    return changeClaim(claim, 'update', (now) => {
      db.prepare(
        `UPDATE expense_claims SET status = 'rejected', decided_by_user_id = ?, decided_at = ?,
           decision_note = ?, updated_at = ? WHERE id = ?`
      ).run(decidedBy, now, note, now, id)
    })
  }
  return changeClaim(claim, 'post', (now) => {
    const tsUtc = input.approvedAtUtc ?? now
    const total = new Decimal(claim.total)
    const advance = claim.advanceId === null ? null : findAdvance(claim.advanceId)
    const open = advance?.status === 'open' ? new Decimal(advance.open) : new Decimal(0)
    const settled = Decimal.min(total, open)
    const payable = total.minus(settled)
    const lines = claimDebits(claim)
    if (settled.gt(0)) {
      lines.push({
        accountId: requireSystemAccount(ADVANCES_ACCOUNT),
        side: 'credit',
        amount: settled,
      })
    }
    if (payable.gt(0)) {
      lines.push({
        accountId: requireSystemAccount(REIMBURSEMENTS_ACCOUNT),
        side: 'credit',
        amount: payable,
      })
    }
    post(tsUtc, 'expense_claim', id, `Expense claim ${claim.employeeCode}`, lines)
    if (advance && settled.gt(0)) {
      addSettlement({
        id: nanoid(),
        advanceId: advance.id,
        kind: 'claim',
        claimId: id,
        amount: money(settled),
        cashAccountId: null,
        atUtc: tsUtc,
      })
      if (settled.eq(open)) setAdvanceStatus(advance.id, 'closed')
    }
    const paid = payable.isZero()
    db.prepare(
      `UPDATE expense_claims SET status = ?, settled_from_advance = ?, payable = ?,
         approved_at_utc = ?, paid_at_utc = ?, decided_by_user_id = ?, decided_at = ?,
         decision_note = ?, updated_at = ? WHERE id = ?`
    ).run(
      paid ? 'paid' : 'approved',
      money(settled),
      money(payable),
      tsUtc,
      paid ? tsUtc : null,
      decidedBy,
      now,
      note,
      now,
      id
    )
  })
}

export function payExpenseClaim(input: PayClaimRequest): ExpenseClaimDetail {
  const { id, paidAtUtc } = input
  const claim = getExpenseClaim(id)
  if (claim.status !== 'approved') throw conflict(`claim_not_approved: ${id}`)
  const cashId = cashAccount(input.cashAccountCode)
  return changeClaim(claim, 'post', (now) => {
    const amount = new Decimal(claim.payable)
    post(paidAtUtc, 'expense_claim_payment', id, `Expense claim payment ${claim.employeeCode}`, [
      { accountId: requireSystemAccount(REIMBURSEMENTS_ACCOUNT), side: 'debit', amount },
      { accountId: cashId, side: 'credit', amount },
    ])
    getDb()
      .prepare(
        `UPDATE expense_claims SET status = 'paid', paid_at_utc = ?, paid_cash_account_id = ?,
           updated_at = ? WHERE id = ?`
      )
      .run(paidAtUtc, cashId, now, id)
  })
}

export function voidExpenseClaim(id: string): ExpenseClaimDetail {
  const db = getDb()
  const claim = getExpenseClaim(id)
  if (claim.status !== 'approved' && claim.status !== 'paid') {
    throw conflict(`claim_not_posted: ${id}`)
  }
  return changeClaim(claim, 'void', (now) => {
    const { employeeCode } = claim
    reverse('expense_claim_payment', id, `Void expense claim payment ${employeeCode}`)
    reverse('expense_claim', id, `Void expense claim ${employeeCode}`)
    db.prepare('DELETE FROM employee_advance_settlements WHERE claim_id = ?').run(id)
    const advance = claim.advanceId === null ? null : findAdvance(claim.advanceId)
    if (advance?.status === 'closed' && new Decimal(advance.open).gt(0)) {
      setAdvanceStatus(advance.id, 'open')
    }
    db.prepare("UPDATE expense_claims SET status = 'void', updated_at = ? WHERE id = ?").run(
      now,
      id
    )
  })
}

// ── Advances ─────────────────────────────────────────────────────────────

export function listEmployeeAdvances(input: ListAdvancesRequest): EmployeeAdvance[] {
  const rows = getDb()
    .prepare(
      `${ADVANCE_SELECT}
       WHERE (@employee IS NULL OR a.employee_id = @employee)
         AND (@status IS NULL OR a.status = @status)
       ORDER BY a.issued_at_utc DESC, a.rowid DESC`
    )
    .all({ employee: listScope(input.employeeId), status: input.status ?? null }) as AdvanceRow[]
  return rows.map(toAdvance)
}

export function issueEmployeeAdvance(input: IssueAdvanceRequest): EmployeeAdvance {
  const db = getDb()
  const employee = resolveTargetEmployee(input.employeeId, { requireActive: true })
  const amount = positiveMoney(input.amount)
  const cashId = cashAccount(input.cashAccountCode)
  const id = nanoid()
  const now = nowUtc()
  return db.transaction(() => {
    db.prepare(
      `INSERT INTO employee_advances (id, employee_id, issued_at_utc, amount, cash_account_id,
         note, status, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`
    ).run(
      id,
      employee.id,
      input.issuedAtUtc,
      amount,
      cashId,
      clean(input.note),
      getCurrentActorUserId(),
      now,
      now
    )
    post(input.issuedAtUtc, 'employee_advance', id, `Employee advance ${employee.code}`, [
      {
        accountId: requireSystemAccount(ADVANCES_ACCOUNT),
        side: 'debit',
        amount: new Decimal(amount),
      },
      { accountId: cashId, side: 'credit', amount: new Decimal(amount) },
    ])
    const advance = readAdvance(id)
    writeAudit('employee_advance', id, 'create', undefined, advance)
    return advance
  })()
}

export function returnEmployeeAdvance(input: ReturnAdvanceRequest): EmployeeAdvance {
  const before = readAdvance(input.advanceId)
  const { id } = before
  if (before.status !== 'open') throw conflict(`advance_not_open: ${id}`)
  const amount = new Decimal(positiveMoney(input.amount))
  if (amount.gt(before.open)) throw invalid(`advance_return_exceeds: ${before.open}`)
  const cashId = cashAccount(input.cashAccountCode)
  return getDb().transaction(() => {
    const settlementId = nanoid()
    addSettlement({
      id: settlementId,
      advanceId: id,
      kind: 'return',
      claimId: null,
      amount: money(amount),
      cashAccountId: cashId,
      atUtc: input.returnedAtUtc,
    })
    post(
      input.returnedAtUtc,
      'employee_advance_return',
      settlementId,
      `Employee advance return ${before.employeeCode}`,
      [
        { accountId: cashId, side: 'debit', amount },
        { accountId: requireSystemAccount(ADVANCES_ACCOUNT), side: 'credit', amount },
      ]
    )
    if (amount.eq(before.open)) setAdvanceStatus(id, 'closed')
    const after = readAdvance(id)
    writeAudit('employee_advance', id, 'update', before, after)
    return after
  })()
}

export function voidEmployeeAdvance(id: string): EmployeeAdvance {
  const db = getDb()
  const before = readAdvance(id)
  const used = db.prepare('SELECT 1 FROM employee_advance_settlements WHERE advance_id = ?').get(id)
  if (used) throw conflict(`advance_has_settlements: ${id}`)
  if (before.status !== 'open') throw conflict(`advance_not_open: ${id}`)
  return db.transaction(() => {
    reverse('employee_advance', id, `Void employee advance ${before.employeeCode}`)
    setAdvanceStatus(id, 'void')
    const after = readAdvance(id)
    writeAudit('employee_advance', id, 'void', before, after)
    return after
  })()
}
