/**
 * Cash & bank accounts and bank reconciliation.
 *
 * Cash accounts: any number of cash / bank accounts, each its own
 * 11xx ledger account, registered in `cash_accounts`. Payments may pay
 * from / into any active one; the cash flow report sums them all. 1100
 * Kas and 1110 Bank are registered on first use.
 *
 * Reconciliation (`bank:` channels): import statement rows for one
 * account, match each to the ledger line it corresponds to (one to one,
 * same signed amount), auto-match by amount and date, and book a row
 * that has no ledger line yet (bank fees, interest) straight from the
 * statement. All amounts are IDR; a statement amount is signed: money
 * in > 0, out < 0, the same sign as the ledger line's debit − credit.
 *
 * Voided documents leave an entry and its `<ref>_void` reversal on the
 * account; together they net to zero and never appear on a statement,
 * so both are left out of the book lines to reconcile.
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import {
  createAccount,
  postJournalEntry,
  requireSystemAccount,
  SYSTEM_ACCOUNT_CODES,
} from '../accounting/service'
import { money } from '../accounting/tax'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { toDecimal } from '../fx/rates'
import { baseCurrency } from '../region/service'

export type CashAccountKind = 'cash' | 'bank'

export interface CashAccount {
  accountId: string
  code: string
  name: string
  kind: CashAccountKind
  bankName: string | null
  accountNumber: string | null
  isActive: boolean
  /** Ledger balance (IDR, debit − credit) over all posted entries. */
  balance: string
}

/** Thrown for a bad bank request (stable `code` for the IPC layer). */
export class BankError extends Error {
  constructor(
    readonly code: 'BANK_NOT_FOUND' | 'BANK_INVALID_INPUT' | 'BANK_CONFLICT',
    message: string
  ) {
    super(message)
    this.name = 'BankError'
  }
}

/** Days either side of a statement date that auto-match accepts. */
export const AUTO_MATCH_WINDOW_DAYS = 5

const nowUtc = () => Math.floor(Date.now() / 1000)

/** Register 1100 Kas and 1110 Bank as cash accounts (idempotent). */
export function ensureCashAccounts(): void {
  const db = getDb()
  const add = db.prepare(
    'INSERT OR IGNORE INTO cash_accounts (account_id, kind, created_at) VALUES (?, ?, ?)'
  )
  add.run(requireSystemAccount(SYSTEM_ACCOUNT_CODES.cash), 'cash', nowUtc())
  add.run(requireSystemAccount(SYSTEM_ACCOUNT_CODES.bank), 'bank', nowUtc())
}

interface CashAccountRow {
  account_id: string
  code: string
  name: string
  kind: string
  bank_name: string | null
  account_number: string | null
  is_active: number
  balance: number | null
}

function toCashAccount(r: CashAccountRow): CashAccount {
  return {
    accountId: r.account_id,
    code: r.code,
    name: r.name,
    kind: r.kind === 'cash' ? 'cash' : 'bank',
    bankName: r.bank_name,
    accountNumber: r.account_number,
    isActive: r.is_active === 1,
    balance: money(new Decimal(r.balance ?? 0)),
  }
}

const CASH_ACCOUNT_SELECT = `
  SELECT c.account_id, a.code, a.name, c.kind, c.bank_name, c.account_number, a.is_active,
    (SELECT SUM(CAST(l.debit AS REAL) - CAST(l.credit AS REAL))
       FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
      WHERE l.account_id = c.account_id AND e.deleted_at IS NULL) AS balance
  FROM cash_accounts c JOIN chart_of_accounts a ON a.id = c.account_id`

/** Every cash / bank account (inactive ones only when asked), by code. */
export function listCashAccounts(options: { includeInactive?: boolean } = {}): CashAccount[] {
  ensureCashAccounts()
  const where = options.includeInactive ? '' : 'WHERE a.is_active = 1'
  return (
    getDb().prepare(`${CASH_ACCOUNT_SELECT} ${where} ORDER BY a.code ASC`).all() as CashAccountRow[]
  ).map(toCashAccount)
}

function getCashAccount(accountId: string): CashAccount {
  ensureCashAccounts()
  const row = getDb().prepare(`${CASH_ACCOUNT_SELECT} WHERE c.account_id = ?`).get(accountId) as
    | CashAccountRow
    | undefined
  if (!row) throw new BankError('BANK_NOT_FOUND', `cash_account_not_found: ${accountId}`)
  return toCashAccount(row)
}

/** Ledger account id of an active cash account by code, or null. */
export function cashAccountIdForCode(code: string): string | null {
  ensureCashAccounts()
  const row = getDb()
    .prepare(
      'SELECT a.id FROM cash_accounts c JOIN chart_of_accounts a ON a.id = c.account_id WHERE a.code = ? AND a.is_active = 1'
    )
    .get(code) as { id: string } | undefined
  return row?.id ?? null
}

/** Ledger account ids of every cash account (active or not). */
export function cashAccountIds(): string[] {
  ensureCashAccounts()
  return (
    getDb().prepare('SELECT account_id FROM cash_accounts').all() as Array<{
      account_id: string
    }>
  ).map((r) => r.account_id)
}

/** Next free code in 1101..1199 for a new cash / bank account. */
function nextCashCode(): string {
  const used = new Set(
    (
      getDb().prepare("SELECT code FROM chart_of_accounts WHERE code LIKE '11__'").all() as Array<{
        code: string
      }>
    ).map((r) => r.code)
  )
  for (let n = 1101; n <= 1199; n++) {
    if (!used.has(String(n))) return String(n)
  }
  throw new BankError('BANK_CONFLICT', 'no_free_cash_account_code')
}

function cleanText(value: string | null | undefined, max: number): string | null {
  const v = (value ?? '').trim()
  if (v.length > max) throw new BankError('BANK_INVALID_INPUT', `text_too_long: ${max}`)
  return v === '' ? null : v
}

/** Add a cash or bank account (its own new 11xx ledger account). */
export function createCashAccount(input: {
  name: string
  kind: CashAccountKind
  bankName?: string | null
  accountNumber?: string | null
}): CashAccount {
  const name = cleanText(input.name, 120)
  if (name === null) throw new BankError('BANK_INVALID_INPUT', 'name_required')
  if (input.kind !== 'cash' && input.kind !== 'bank') {
    throw new BankError('BANK_INVALID_INPUT', `invalid_kind: ${String(input.kind)}`)
  }
  const bankName = cleanText(input.bankName, 120)
  const accountNumber = cleanText(input.accountNumber, 60)
  const db = getDb()
  let accountId = ''
  db.transaction(() => {
    ensureCashAccounts()
    const account = createAccount({
      code: nextCashCode(),
      name,
      type: 'asset',
      createdByUserId: getCurrentActorUserId(),
    })
    accountId = account.id
    db.prepare(
      'INSERT INTO cash_accounts (account_id, kind, bank_name, account_number, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(accountId, input.kind, bankName, accountNumber, nowUtc())
  })()
  const created = getCashAccount(accountId)
  audit({ entity: 'cash_account', entityId: accountId, action: 'create', after: created })
  return created
}

/**
 * Rename, edit bank details, or (de)activate a cash account. A cash
 * account still holding money cannot be deactivated (it would vanish
 * from payment forms while carrying a balance).
 */
export function updateCashAccount(input: {
  accountId: string
  name?: string
  bankName?: string | null
  accountNumber?: string | null
  isActive?: boolean
}): CashAccount {
  const before = getCashAccount(input.accountId)
  const db = getDb()
  const name = input.name === undefined ? before.name : cleanText(input.name, 120)
  if (name === null) throw new BankError('BANK_INVALID_INPUT', 'name_required')
  if (input.isActive === false && !new Decimal(before.balance).isZero()) {
    throw new BankError('BANK_CONFLICT', 'cash_account_has_balance')
  }
  db.transaction(() => {
    db.prepare(
      'UPDATE chart_of_accounts SET name = ?, is_active = ?, updated_at = ? WHERE id = ?'
    ).run(
      name,
      input.isActive === undefined ? (before.isActive ? 1 : 0) : input.isActive ? 1 : 0,
      nowUtc(),
      input.accountId
    )
    db.prepare(
      'UPDATE cash_accounts SET bank_name = ?, account_number = ? WHERE account_id = ?'
    ).run(
      input.bankName === undefined ? before.bankName : cleanText(input.bankName, 120),
      input.accountNumber === undefined ? before.accountNumber : cleanText(input.accountNumber, 60),
      input.accountId
    )
  })()
  const after = getCashAccount(input.accountId)
  audit({ entity: 'cash_account', entityId: input.accountId, action: 'update', before, after })
  return after
}

// ── Reconciliation ──────────────────────────────────────────────────

export interface StatementRowInput {
  /** Unix seconds (the statement's transaction date). */
  date: number
  description: string
  reference?: string | null
  /** Signed decimal string: money in > 0, out < 0. */
  amount: string
}

export interface StatementLine {
  id: string
  accountId: string
  txDate: number
  description: string
  reference: string | null
  amount: string
  journalLineId: string | null
  /** The matched ledger line's entry memo and date (null when unmatched). */
  matchedMemo: string | null
  matchedDate: number | null
}

export interface BookLine {
  journalLineId: string
  journalEntryId: string
  tsUtc: number
  memo: string
  refType: string | null
  refId: string | null
  /** Signed: debit − credit (money in > 0). */
  amount: string
  /** The statement line this book line is reconciled with, if any. */
  statementLineId: string | null
}

function requireReconcilable(accountId: string): void {
  getCashAccount(accountId)
}

function parseAmount(raw: string): Decimal {
  let d: Decimal
  try {
    d = new Decimal(raw.trim())
  } catch {
    throw new BankError('BANK_INVALID_INPUT', `invalid_amount: ${raw}`)
  }
  if (!d.isFinite() || d.isZero())
    throw new BankError('BANK_INVALID_INPUT', `invalid_amount: ${raw}`)
  return d.toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
}

/**
 * Import statement rows for one account. A row identical to one already
 * imported for the account (same date, amount, description and
 * reference) is skipped, so re-importing an overlapping statement is safe.
 */
export function importStatement(input: { accountId: string; rows: StatementRowInput[] }): {
  importId: string
  imported: number
  duplicates: number
} {
  requireReconcilable(input.accountId)
  if (input.rows.length === 0) throw new BankError('BANK_INVALID_INPUT', 'no_rows')
  const rows = input.rows.map((r) => ({
    date: Math.trunc(r.date),
    description: cleanText(r.description, 300) ?? '',
    reference: cleanText(r.reference, 120),
    amount: money(parseAmount(r.amount)),
  }))
  const db = getDb()
  const importId = nanoid()
  let imported = 0
  let duplicates = 0
  const exists = db.prepare(
    `SELECT 1 FROM bank_statement_lines WHERE account_id = ? AND tx_date = ? AND amount = ?
       AND description = ? AND coalesce(reference, '') = coalesce(?, '') LIMIT 1`
  )
  const insert = db.prepare(
    `INSERT INTO bank_statement_lines (id, account_id, tx_date, description, reference, amount, import_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
  db.transaction(() => {
    for (const r of rows) {
      if (exists.get(input.accountId, r.date, r.amount, r.description, r.reference)) {
        duplicates += 1
        continue
      }
      insert.run(
        nanoid(),
        input.accountId,
        r.date,
        r.description,
        r.reference,
        r.amount,
        importId,
        nowUtc()
      )
      imported += 1
    }
  })()
  audit({
    entity: 'bank_statement',
    entityId: importId,
    action: 'create',
    after: { accountId: input.accountId, imported, duplicates },
  })
  return { importId, imported, duplicates }
}

/** Statement rows for an account in a date range (oldest first). */
export function listStatementLines(input: {
  accountId: string
  from?: number
  to?: number
}): StatementLine[] {
  requireReconcilable(input.accountId)
  const rows = getDb()
    .prepare(
      `SELECT s.id, s.account_id, s.tx_date, s.description, s.reference, s.amount, s.journal_line_id,
              e.memo AS matched_memo, e.ts_utc AS matched_date
       FROM bank_statement_lines s
       LEFT JOIN journal_entry_lines l ON l.id = s.journal_line_id
       LEFT JOIN journal_entries e ON e.id = l.journal_entry_id
       WHERE s.account_id = ? AND s.tx_date >= ? AND s.tx_date <= ?
       ORDER BY s.tx_date ASC, s.rowid ASC`
    )
    .all(input.accountId, input.from ?? 0, input.to ?? Number.MAX_SAFE_INTEGER) as Array<{
    id: string
    account_id: string
    tx_date: number
    description: string
    reference: string | null
    amount: string
    journal_line_id: string | null
    matched_memo: string | null
    matched_date: number | null
  }>
  return rows.map((r) => ({
    id: r.id,
    accountId: r.account_id,
    txDate: r.tx_date,
    description: r.description,
    reference: r.reference,
    amount: r.amount,
    journalLineId: r.journal_line_id,
    matchedMemo: r.matched_memo,
    matchedDate: r.matched_date,
  }))
}

/**
 * Ledger lines on a cash account in a date range (oldest first), less
 * voided documents and their reversals (they net to zero and never
 * reach a bank statement).
 */
export function listBookLines(input: {
  accountId: string
  from?: number
  to?: number
}): BookLine[] {
  requireReconcilable(input.accountId)
  const rows = getDb()
    .prepare(
      `SELECT l.id AS line_id, e.id AS entry_id, e.ts_utc, e.memo, e.ref_type, e.ref_id,
              l.debit, l.credit, s.id AS statement_line_id
       FROM journal_entry_lines l
       JOIN journal_entries e ON e.id = l.journal_entry_id
       LEFT JOIN bank_statement_lines s ON s.journal_line_id = l.id
       WHERE l.account_id = ? AND e.deleted_at IS NULL
         AND e.ts_utc >= ? AND e.ts_utc <= ?
         AND NOT (e.ref_type IS NOT NULL AND e.ref_type LIKE '%\\_void' ESCAPE '\\')
         AND NOT EXISTS (
           SELECT 1 FROM journal_entries v
           WHERE v.ref_type = e.ref_type || '_void' AND v.ref_id = e.ref_id AND v.deleted_at IS NULL)
       ORDER BY e.ts_utc ASC, l.rowid ASC`
    )
    .all(input.accountId, input.from ?? 0, input.to ?? Number.MAX_SAFE_INTEGER) as Array<{
    line_id: string
    entry_id: string
    ts_utc: number
    memo: string
    ref_type: string | null
    ref_id: string | null
    debit: string
    credit: string
    statement_line_id: string | null
  }>
  return rows.map((r) => ({
    journalLineId: r.line_id,
    journalEntryId: r.entry_id,
    tsUtc: r.ts_utc,
    memo: r.memo,
    refType: r.ref_type,
    refId: r.ref_id,
    amount: money(toDecimal(r.debit).minus(toDecimal(r.credit))),
    statementLineId: r.statement_line_id,
  }))
}

function readStatementLine(id: string): {
  id: string
  account_id: string
  tx_date: number
  description: string
  amount: string
  journal_line_id: string | null
} {
  const row = getDb()
    .prepare(
      'SELECT id, account_id, tx_date, description, amount, journal_line_id FROM bank_statement_lines WHERE id = ?'
    )
    .get(id) as
    | {
        id: string
        account_id: string
        tx_date: number
        description: string
        amount: string
        journal_line_id: string | null
      }
    | undefined
  if (!row) throw new BankError('BANK_NOT_FOUND', `statement_line_not_found: ${id}`)
  return row
}

/** Match a statement row to a ledger line on the same account with the same signed amount. */
export function matchStatementLine(input: {
  statementLineId: string
  journalLineId: string
}): void {
  const s = readStatementLine(input.statementLineId)
  if (s.journal_line_id !== null)
    throw new BankError('BANK_CONFLICT', 'statement_line_already_matched')
  const book = listBookLines({ accountId: s.account_id }).find(
    (b) => b.journalLineId === input.journalLineId
  )
  if (!book) throw new BankError('BANK_NOT_FOUND', `book_line_not_found: ${input.journalLineId}`)
  if (book.statementLineId !== null)
    throw new BankError('BANK_CONFLICT', 'book_line_already_matched')
  if (!toDecimal(book.amount).equals(toDecimal(s.amount))) {
    throw new BankError('BANK_INVALID_INPUT', 'amounts_differ')
  }
  getDb()
    .prepare('UPDATE bank_statement_lines SET journal_line_id = ? WHERE id = ?')
    .run(input.journalLineId, input.statementLineId)
}

/** Undo a match (the ledger entry itself is untouched). */
export function unmatchStatementLine(statementLineId: string): void {
  readStatementLine(statementLineId)
  getDb()
    .prepare('UPDATE bank_statement_lines SET journal_line_id = NULL WHERE id = ?')
    .run(statementLineId)
}

/**
 * Match every unmatched statement row of an account to the single
 * unmatched ledger line with the same amount within
 * `AUTO_MATCH_WINDOW_DAYS` (closest date first). Rows with no such line,
 * or with two equally close candidates, are left for the user.
 */
export function autoMatch(accountId: string): { matched: number } {
  requireReconcilable(accountId)
  const window = AUTO_MATCH_WINDOW_DAYS * 86_400
  const statement = listStatementLines({ accountId }).filter((s) => s.journalLineId === null)
  const free = listBookLines({ accountId }).filter((b) => b.statementLineId === null)
  const taken = new Set<string>()
  const update = getDb().prepare('UPDATE bank_statement_lines SET journal_line_id = ? WHERE id = ?')
  let matched = 0
  getDb().transaction(() => {
    for (const s of statement) {
      const amount = toDecimal(s.amount)
      const candidates = free
        .filter(
          (b) =>
            !taken.has(b.journalLineId) &&
            toDecimal(b.amount).equals(amount) &&
            Math.abs(b.tsUtc - s.txDate) <= window
        )
        .map((b) => ({ b, gap: Math.abs(b.tsUtc - s.txDate) }))
        .sort((x, y) => x.gap - y.gap)
      const best = candidates[0]
      if (!best) continue
      if (candidates[1] && candidates[1].gap === best.gap) continue
      update.run(best.b.journalLineId, s.id)
      taken.add(best.b.journalLineId)
      matched += 1
    }
  })()
  return { matched }
}

/**
 * Book an unmatched statement row that has no ledger line yet (bank fee,
 * interest, a transfer) against `counterAccountId`, dated the statement
 * date, and match it. Money in: Dr cash account / Cr counter; out: the
 * reverse. The period lock applies.
 */
export function recordFromStatement(input: {
  statementLineId: string
  counterAccountId: string
  memo?: string
}): { journalEntryId: string } {
  const s = readStatementLine(input.statementLineId)
  if (s.journal_line_id !== null)
    throw new BankError('BANK_CONFLICT', 'statement_line_already_matched')
  if (input.counterAccountId === s.account_id) {
    throw new BankError('BANK_INVALID_INPUT', 'counter_account_is_the_cash_account')
  }
  const amount = toDecimal(s.amount)
  const abs = money(amount.abs())
  const moneyIn = amount.gt(0)
  let entryId = ''
  getDb().transaction(() => {
    const entry = postJournalEntry({
      tsUtc: s.tx_date,
      memo: (input.memo ?? '').trim() || s.description,
      refType: 'bank_statement',
      refId: s.id,
      postedByUserId: getCurrentActorUserId(),
      lines: [
        {
          accountId: s.account_id,
          debit: moneyIn ? abs : '0',
          credit: moneyIn ? '0' : abs,
          currencyCode: baseCurrency(),
        },
        {
          accountId: input.counterAccountId,
          debit: moneyIn ? '0' : abs,
          credit: moneyIn ? abs : '0',
          currencyCode: baseCurrency(),
        },
      ],
    })
    entryId = entry.id
    const line = entry.lines.find((l) => l.accountId === s.account_id)
    if (!line) throw new Error('posted entry has no cash line')
    getDb()
      .prepare('UPDATE bank_statement_lines SET journal_line_id = ? WHERE id = ?')
      .run(line.id, s.id)
  })()
  return { journalEntryId: entryId }
}

/** Delete an unmatched statement row (a wrong import). */
export function deleteStatementLine(statementLineId: string): void {
  const s = readStatementLine(statementLineId)
  if (s.journal_line_id !== null) throw new BankError('BANK_CONFLICT', 'statement_line_matched')
  getDb().prepare('DELETE FROM bank_statement_lines WHERE id = ?').run(statementLineId)
}

export interface ReconciliationSummary {
  accountId: string
  asOf: number
  /** Ledger balance up to `asOf` (all entries, voids included). */
  bookBalance: string
  /** Sum of book lines up to `asOf` not yet matched to the statement. */
  unmatchedBook: { count: number; total: string }
  /** Sum of statement rows up to `asOf` not yet matched to the ledger. */
  unmatchedStatement: { count: number; total: string }
  /** Book balance less unmatched book lines plus unmatched statement rows: what the bank should show. */
  expectedStatementBalance: string
}

/** Where reconciliation stands for an account as of a date. */
export function reconciliationSummary(input: {
  accountId: string
  asOf: number
}): ReconciliationSummary {
  requireReconcilable(input.accountId)
  const bookRow = getDb()
    .prepare(
      `SELECT SUM(CAST(l.debit AS REAL) - CAST(l.credit AS REAL)) AS bal
       FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
       WHERE l.account_id = ? AND e.deleted_at IS NULL AND e.ts_utc <= ?`
    )
    .get(input.accountId, input.asOf) as { bal: number | null }
  const bookBalance = new Decimal(bookRow.bal ?? 0)
  const book = listBookLines({ accountId: input.accountId, to: input.asOf }).filter(
    (b) => b.statementLineId === null
  )
  const statement = listStatementLines({ accountId: input.accountId, to: input.asOf }).filter(
    (s) => s.journalLineId === null
  )
  const sum = (xs: string[]) => xs.reduce((t, x) => t.plus(toDecimal(x)), new Decimal(0))
  const bookTotal = sum(book.map((b) => b.amount))
  const statementTotal = sum(statement.map((s) => s.amount))
  return {
    accountId: input.accountId,
    asOf: input.asOf,
    bookBalance: money(bookBalance),
    unmatchedBook: { count: book.length, total: money(bookTotal) },
    unmatchedStatement: { count: statement.length, total: money(statementTotal) },
    expectedStatementBalance: money(bookBalance.minus(bookTotal).plus(statementTotal)),
  }
}
