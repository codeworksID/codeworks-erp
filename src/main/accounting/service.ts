/**
 * Accounting service (plan todo 22) — the general-ledger backbone.
 *
 * Three tables:
 *   - `chart_of_accounts`  the GL account dictionary (code, name, type,
 *                          parent_id, is_active).
 *   - `journal_entries`    one row per GL entry header.
 *   - `journal_entry_lines` per-account split (one debit OR one credit
 *                          per line, NEVER both).
 *
 * KEystone invariant: for every journal entry, the Σ(debit) across all
 * lines MUST equal the Σ(credit) — computed PER currency so a multi-
 * currency entry is balanced iff EACH currency's debit total equals its
 * credit total. Enforced by `postJournalEntry` BEFORE any insert; a
 * violation throws `unbalanced_journal` and the transaction rolls back
 * (nothing persisted). This is the keystone of accounting correctness
 * — peripheral money modules can have bugs; the GL cannot.
 *
 * Money math runs through `decimal.js` (via `toDecimal` from
 * `fx/rates.ts`). Every debit/credit value is a TEXT string in the DB
 * and a `Decimal` in memory; no `Number()` casts. The invariant check
 * uses `Decimal.equals(other)` for an exact comparison (never `===`
 * on strings — `Decimal.equals` handles scale normalization).
 *
 * AR / AP aging views (the brief's plan §2 case (c)) source from
 * `journal_entry_lines` aggregated by the AR / AP anchor accounts
 * (codes `1200` / `2100` by default, resolved via
 * `findArAccount` / `findApAccount` from the user-created chart). The
 * bucket boundary uses `sales_invoice.due_at_utc` /
 * `vendor_bill.due_at_utc` joined through `ref_type` /
 * `ref_id`. If no AR or AP account exists yet, the function returns
 * zero-valued buckets — never throws — so a fresh chart doesn't break
 * the renderer.
 *
 * Integration seam (sales / purchasing → journal): the brief explicitly
 * permits the additive integration path — this module exports
 * `postSalesInvoiceJournal` and `postVendorBillJournal` so sales and
 * purchasing services can opt-in without being touched in this wave.
 * Each helper:
 *   1. Looks up the AR / AP / Revenue / Inventory accounts by code.
 *   2. Composes a balanced journal entry (debit AR + credit Revenue,
 *      or debit Inventory + credit AP).
 *   3. Calls `postJournalEntry` with `ref_type = 'sales_invoice' |
 *      'vendor_bill'` and `ref_id = <source id>`.
 *
 * Audit: every account CRUD + every journal post emits an
 * `audit_log` row (entity `account` / `journal_entry`, action
 * `create` / `update` / `delete`).
 */

import type Database from 'better-sqlite3'
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { UNLIMITED_ROWS } from '../db/list-limit'
import { toDecimal } from '../fx/rates'
import { baseCurrency } from '../region/service'
import type { DocumentLink } from './doc-ref'
import { createDocumentResolver } from './doc-ref'

// ── Constants ──────────────────────────────────────────────────────────────

/** Decimal places used when projecting balances to strings (4 dp). */
const MONEY_DP = 4

/**
 * Default seeded AR anchor code. The aging view first looks for this
 * code, then falls back to a name-based search so an admin who renumbers
 * the chart (but kept "Piutang" / "Accounts Receivable" in the name)
 * still gets a working aging view.
 */
export const AR_ACCOUNT_CODE = '1200'

/** Default seeded AP anchor code. */
export const AP_ACCOUNT_CODE = '2100'

/** Allowed account-type values (mirrors the SQL CHECK constraint). */
const ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'revenue', 'expense'] as const
export type AccountType = (typeof ACCOUNT_TYPES)[number]

function isAccountType(v: unknown): v is AccountType {
  return typeof v === 'string' && (ACCOUNT_TYPES as readonly string[]).includes(v)
}

// ── Public types ──────────────────────────────────────────────────────────

/** Public account shape (camelCase — mirrors `src/shared/ipc.ts`). */
export interface Account {
  id: string
  code: string
  name: string
  type: AccountType
  parentId: string | null
  isActive: boolean
  createdAt: number
  updatedAt: number
}

/** One line of a journal entry (debit OR credit, not both). */
export interface JournalLine {
  id: string
  journalEntryId: string
  accountId: string
  debit: string
  credit: string
  currencyCode: string
  fxRateLocked: string
  /** Document currency before conversion (system entries), else null. */
  originalCurrencyCode: string | null
  /** Document-currency amount before conversion, else null. */
  originalAmount: string | null
  createdAt: number
}

/** A posted journal entry (header + lines). */
export interface JournalEntry {
  id: string
  tsUtc: number
  memo: string
  refType: string | null
  refId: string | null
  /** Canonical document to open (e.g. 'sales_invoice'); null when unresolved. */
  linkType: string | null
  /** Document id to open (a payment links to its invoice / bill). */
  linkId: string | null
  /** Document number for display; null when unresolved. */
  documentNumber: string | null
  postedByUserId: string | null
  createdAt: number
  lines: JournalLine[]
}

/**
 * Aging buckets (used by both AR and AP views). `current` = not yet
 * due; `b0_30` = 1-30 days OVERDUE (it used to also hold not-yet-due
 * items); amounts are in the base currency.
 */
export interface AgingBuckets {
  current: string
  b0_30: string
  b31_60: string
  b61_90: string
  b90Plus: string
}

export interface AgingCounts {
  current: number
  b0_30: number
  b31_60: number
  b61_90: number
  b90Plus: number
}

export interface AgingReport {
  asOf: number
  baseCurrency: string
  buckets: AgingBuckets
  counts: AgingCounts
  total: string
}

// ── Internal row shapes (snake_case, as stored) ───────────────────────────

interface AccountRow {
  id: string
  code: string
  name: string
  type: string
  parent_id: string | null
  is_active: number
  created_at: number
  updated_at: number
}

interface JournalEntryRow {
  id: string
  ts_utc: number
  memo: string
  ref_type: string | null
  ref_id: string | null
  posted_by_user_id: string | null
  deleted_at: number | null
  created_at: number
}

interface JournalLineRow {
  id: string
  journal_entry_id: string
  account_id: string
  debit: string
  credit: string
  currency_code: string
  fx_rate_locked: string
  original_currency_code: string | null
  original_amount: string | null
  created_at: number
}

const ACCOUNT_COLUMNS =
  'id, code, name, type, parent_id, is_active, created_by_user_id, created_at, updated_at'

const JOURNAL_ENTRY_COLUMNS =
  'id, ts_utc, memo, ref_type, ref_id, posted_by_user_id, deleted_at, created_at'

const JOURNAL_LINE_COLUMNS =
  'id, journal_entry_id, account_id, debit, credit, currency_code, fx_rate_locked, original_currency_code, original_amount, created_at'

function toAccountShape(row: AccountRow): Account {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    type: isAccountType(row.type) ? row.type : 'asset',
    parentId: row.parent_id,
    isActive: row.is_active === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toJournalEntryShape(
  row: JournalEntryRow,
  lines: JournalLine[],
  resolve: (refType: string | null, refId: string | null) => DocumentLink = () => ({
    refType: row.ref_type,
    refId: row.ref_id,
    linkType: null,
    linkId: null,
    documentNumber: null,
  })
): JournalEntry {
  const link = resolve(row.ref_type, row.ref_id)
  return {
    id: row.id,
    tsUtc: row.ts_utc,
    memo: row.memo,
    refType: row.ref_type,
    refId: row.ref_id,
    linkType: link.linkType,
    linkId: link.linkId,
    documentNumber: link.documentNumber,
    postedByUserId: row.posted_by_user_id,
    createdAt: row.created_at,
    lines,
  }
}

function toJournalLineShape(row: JournalLineRow): JournalLine {
  return {
    id: row.id,
    journalEntryId: row.journal_entry_id,
    accountId: row.account_id,
    debit: row.debit,
    credit: row.credit,
    currencyCode: row.currency_code,
    fxRateLocked: row.fx_rate_locked,
    originalCurrencyCode: row.original_currency_code,
    originalAmount: row.original_amount,
    createdAt: row.created_at,
  }
}

function nowUtc(): number {
  return Math.floor(Date.now() / 1000)
}

function money(value: Decimal): string {
  return value.toFixed(MONEY_DP)
}

// ── Chart-of-accounts CRUD ────────────────────────────────────────────────

/** Thrown when creating an account with a `code` that already exists. */
export class AccountCodeExistsError extends Error {
  constructor(readonly code: string) {
    super(`account_code_exists: ${code}`)
    this.name = 'AccountCodeExistsError'
  }
}

/** Thrown when a posted journal line refers to an account that does not exist. */
export class AccountNotFoundError extends Error {
  constructor(readonly accountId: string) {
    super(`account_not_found: ${accountId}`)
    this.name = 'AccountNotFoundError'
  }
}

/** Thrown when posting to an inactive account. */
export class AccountInactiveError extends Error {
  constructor(readonly accountId: string) {
    super(`account_inactive: ${accountId}`)
    this.name = 'AccountInactiveError'
  }
}

/** Thrown when posting an unbalanced journal entry. */
export class UnbalancedJournalError extends Error {
  constructor(
    readonly currencyCode: string,
    readonly debitTotal: string,
    readonly creditTotal: string
  ) {
    super(`unbalanced_journal: ${currencyCode} debit=${debitTotal} credit=${creditTotal}`)
    this.name = 'UnbalancedJournalError'
  }
}

/** Thrown when a line has both debit AND credit > 0, or neither > 0. */
export class LineMustBeSingleSidedError extends Error {
  constructor(readonly index: number) {
    super(`line_must_be_single_sided: line ${index} has both/neither debit+credit > 0`)
    this.name = 'LineMustBeSingleSidedError'
  }
}

/** Thrown when an account type literal isn't one of the 5 allowed values. */
export class InvalidAccountTypeError extends Error {
  constructor(readonly type: string) {
    super(`invalid_account_type: ${type}`)
    this.name = 'InvalidAccountTypeError'
  }
}

/** Thrown when a journal line amount is negative / not a finite decimal. */
export class InvalidLineAmountError extends Error {
  constructor(
    readonly index: number,
    readonly value: string
  ) {
    super(
      `invalid_line_amount: line ${index} amount ${value} must be a finite, non-negative decimal`
    )
    this.name = 'InvalidLineAmountError'
  }
}

/** Thrown when a write would land in (or alter) a closed accounting period. */
export class PeriodClosedError extends Error {
  constructor(
    readonly tsUtc: number,
    readonly closedThrough: string
  ) {
    super(
      `period_closed: ${new Date(tsUtc * 1000).toISOString()} is on/before closed date ${closedThrough}`
    )
    this.name = 'PeriodClosedError'
  }
}

/** Thrown when editing a system-generated (document-sourced) journal entry. */
export class JournalEntryImmutableError extends Error {
  constructor(
    readonly id: string,
    readonly refType: string
  ) {
    super(
      `journal_entry_immutable: entry ${id} was generated by ${refType}; void the source document instead`
    )
    this.name = 'JournalEntryImmutableError'
  }
}

/**
 * `ref_type` values written by the system (document posting / voids).
 * Entries carrying one are immutable through `updateJournalEntry`, and
 * the manual-post IPC endpoint refuses them so a user cannot forge a
 * document-sourced entry (which the aging views would then trust).
 */
export const SYSTEM_REF_TYPES: ReadonlySet<string> = new Set([
  'sales_invoice',
  'sales_invoice_void',
  'payment_received',
  'payment_received_void',
  'vendor_bill',
  'vendor_bill_void',
  'payment_made',
  'payment_made_void',
  // Phase-1 documents (credit / debit notes, stock adjustments).
  'sales_credit_note',
  'sales_credit_note_void',
  'purchase_debit_note',
  'purchase_debit_note_void',
  'stock_adjustment',
])

export function isSystemRefType(refType: string | null | undefined): boolean {
  return typeof refType === 'string' && SYSTEM_REF_TYPES.has(refType)
}

// ── Period locking ─────────────────────────────────────────────────────────
//
// `settings['accounting.closed_through_date']` holds 'YYYY-MM-DD' (absent
// or null = nothing closed). Every journal post / update and every
// document post / void / payment calls `assertPeriodOpen(ts)` with the
// date the entry is booked on: the document date for a post, the
// original entry's date for a void. A ts on
// or before the end of that day (local time, the same clock the forms
// use for document dates) is rejected with
// `PeriodClosedError`. Changing it is the admin-only IPC
// `accounting:closePeriod`; the key is not exposed through `settings:set`.

export const CLOSED_THROUGH_SETTING_KEY = 'accounting.closed_through_date'

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/

function closedCutoffUtc(date: string): number {
  const m = DATE_RE.exec(date)
  if (!m) throw new Error(`invalid_date: ${date}`)
  // Exclusive cutoff: start of the following day, local time. Document
  // dates are stored at local midnight, so a UTC cutoff would treat the
  // first day after the close as closed east of Greenwich.
  return Math.floor(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1).getTime() / 1000)
}

/** Current closed-through date ('YYYY-MM-DD') or null. */
export function getClosedThroughDate(): string | null {
  const row = getDb()
    .prepare('SELECT value FROM settings WHERE key = ?')
    .get(CLOSED_THROUGH_SETTING_KEY) as { value: string | null } | undefined
  const v = row?.value ?? null
  return v && DATE_RE.test(v) ? v : null
}

/** Throws `PeriodClosedError` when `tsUtc` falls in the closed period. */
export function assertPeriodOpen(tsUtc: number): void {
  const closed = getClosedThroughDate()
  if (closed === null) return
  if (tsUtc < closedCutoffUtc(closed)) throw new PeriodClosedError(tsUtc, closed)
}

/** Set (or clear with null) the closed-through date. Admin only (IPC policy). */
export function closePeriod(input: { throughDate: string | null }): string | null {
  if (input.throughDate !== null) {
    const m = DATE_RE.exec(input.throughDate)
    const d = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null
    if (!m || !d || d.getUTCDate() !== Number(m[3])) {
      throw new Error(`invalid_date: ${input.throughDate}`)
    }
  }
  const db = getDb()
  const before = getClosedThroughDate()
  const actor = getCurrentActorUserId()
  db.prepare(
    `INSERT INTO settings (key, value, updated_at, updated_by_user_id) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at,
       updated_by_user_id = excluded.updated_by_user_id`
  ).run(CLOSED_THROUGH_SETTING_KEY, input.throughDate, nowUtc(), actor)
  audit({
    actorUserId: actor,
    entity: 'accounting_period',
    entityId: CLOSED_THROUGH_SETTING_KEY,
    action: 'update',
    before: { closedThroughDate: before },
    after: { closedThroughDate: input.throughDate },
  })
  return input.throughDate
}

/**
 * Validate journal lines: amounts must be finite non-negative decimals,
 * exactly one side > 0, at least two lines, and Σdebit === Σcredit per
 * currency. Throws the typed errors BEFORE any write.
 */
function validateJournalLines(lines: PostJournalEntryLineInput[]): void {
  if (lines.length < 2) {
    // An entry with < 2 lines cannot balance — reject early.
    throw new LineMustBeSingleSidedError(0)
  }
  const parse = (i: number, v: string): Decimal => {
    let d: Decimal
    try {
      d = toDecimal(v)
    } catch {
      throw new InvalidLineAmountError(i, String(v))
    }
    if (!d.isFinite() || d.isNegative()) throw new InvalidLineAmountError(i, v)
    return d
  }
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    if (!raw) continue
    const debit = parse(i, raw.debit)
    const credit = parse(i, raw.credit)
    if (debit.gt('0') === credit.gt('0')) {
      // both > 0 OR both zero → illegal line shape
      throw new LineMustBeSingleSidedError(i)
    }
  }
  const perCurrency = new Map<string, { debit: Decimal; credit: Decimal }>()
  for (const line of lines) {
    const bucket = perCurrency.get(line.currencyCode) ?? {
      debit: new Decimal('0'),
      credit: new Decimal('0'),
    }
    bucket.debit = bucket.debit.plus(toDecimal(line.debit))
    bucket.credit = bucket.credit.plus(toDecimal(line.credit))
    perCurrency.set(line.currencyCode, bucket)
  }
  for (const [currency, totals] of perCurrency.entries()) {
    if (!totals.debit.equals(totals.credit)) {
      throw new UnbalancedJournalError(
        currency,
        totals.debit.toFixed(MONEY_DP),
        totals.credit.toFixed(MONEY_DP)
      )
    }
  }
}

function validateAccountsAndCurrencies(
  db: Database.Database,
  lines: PostJournalEntryLineInput[]
): void {
  const accountIds = Array.from(new Set(lines.map((l) => l.accountId)))
  for (const aid of accountIds) {
    const row = db
      .prepare(`SELECT ${ACCOUNT_COLUMNS} FROM chart_of_accounts WHERE id = ?`)
      .get(aid) as AccountRow | undefined
    if (!row) throw new AccountNotFoundError(aid)
    if (row.is_active !== 1) throw new AccountInactiveError(aid)
  }
  const currencies = new Set<string>(
    (db.prepare('SELECT code FROM currencies').all() as { code: string }[]).map((r) => r.code)
  )
  for (const line of lines) {
    if (!currencies.has(line.currencyCode)) {
      throw new Error(`unknown_currency: ${line.currencyCode}`)
    }
  }
}

function insertJournalLines(
  db: Database.Database,
  entryId: string,
  lines: PostJournalEntryLineInput[],
  now: number
): void {
  const stmt = db.prepare(
    `INSERT INTO journal_entry_lines
     (id, journal_entry_id, account_id, debit, credit, currency_code, fx_rate_locked,
      original_currency_code, original_amount, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  for (const raw of lines) {
    stmt.run(
      nanoid(),
      entryId,
      raw.accountId,
      toDecimal(raw.debit).toFixed(MONEY_DP),
      toDecimal(raw.credit).toFixed(MONEY_DP),
      raw.currencyCode,
      raw.fxRateLocked ?? '1',
      raw.originalCurrencyCode ?? null,
      raw.originalAmount ?? null,
      now
    )
  }
}

function readLines(db: Database.Database, entryId: string): JournalLine[] {
  return (
    db
      .prepare(
        `SELECT ${JOURNAL_LINE_COLUMNS} FROM journal_entry_lines WHERE journal_entry_id = ? ORDER BY rowid ASC`
      )
      .all(entryId) as JournalLineRow[]
  ).map(toJournalLineShape)
}

function auditLine(l: JournalLine): Record<string, string> {
  return {
    accountId: l.accountId,
    debit: l.debit,
    credit: l.credit,
    currencyCode: l.currencyCode,
    fxRateLocked: l.fxRateLocked,
  }
}

export function createAccount(input: {
  code: string
  name: string
  type: AccountType | string
  parentId?: string
  createdByUserId: string | null
}): Account {
  if (!isAccountType(input.type)) {
    throw new InvalidAccountTypeError(input.type)
  }
  const db = getDb()
  const id = nanoid()
  const now = nowUtc()
  try {
    db.prepare(
      `INSERT INTO chart_of_accounts
       (id, code, name, type, parent_id, is_active, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`
    ).run(
      id,
      input.code,
      input.name,
      input.type,
      input.parentId ?? null,
      input.createdByUserId,
      now,
      now
    )
  } catch (err) {
    if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) {
      if (/chart_of_accounts\.code/.test(err.message)) {
        throw new AccountCodeExistsError(input.code)
      }
    }
    throw err
  }
  const row = db
    .prepare(`SELECT ${ACCOUNT_COLUMNS} FROM chart_of_accounts WHERE id = ?`)
    .get(id) as AccountRow
  const shape = toAccountShape(row)
  audit({
    actorUserId: input.createdByUserId,
    entity: 'account',
    entityId: id,
    action: 'create',
    after: shape,
  })
  return shape
}

export function updateAccount(
  id: string,
  input: {
    name?: string
    type?: AccountType | string
    parentId?: string | null
  }
): Account {
  if (input.type !== undefined && !isAccountType(input.type)) {
    throw new InvalidAccountTypeError(input.type)
  }
  const db = getDb()
  const before = db
    .prepare(`SELECT ${ACCOUNT_COLUMNS} FROM chart_of_accounts WHERE id = ?`)
    .get(id) as AccountRow | undefined
  if (!before) {
    throw new AccountNotFoundError(id)
  }
  const now = nowUtc()
  const name = input.name ?? before.name
  const type = input.type ?? before.type
  const parentId = input.parentId === undefined ? before.parent_id : input.parentId

  db.prepare(
    'UPDATE chart_of_accounts SET name = ?, type = ?, parent_id = ?, updated_at = ? WHERE id = ?'
  ).run(name, type, parentId, now, id)

  const after = db
    .prepare(`SELECT ${ACCOUNT_COLUMNS} FROM chart_of_accounts WHERE id = ?`)
    .get(id) as AccountRow
  const beforeShape = toAccountShape(before)
  const afterShape = toAccountShape(after)
  audit({
    actorUserId: null,
    entity: 'account',
    entityId: id,
    action: 'update',
    before: beforeShape,
    after: afterShape,
  })
  return afterShape
}

export function deactivateAccount(id: string): void {
  const db = getDb()
  const before = db
    .prepare(`SELECT ${ACCOUNT_COLUMNS} FROM chart_of_accounts WHERE id = ?`)
    .get(id) as AccountRow | undefined
  if (!before) {
    throw new AccountNotFoundError(id)
  }
  if (before.is_active === 0) return
  const now = nowUtc()
  db.prepare('UPDATE chart_of_accounts SET is_active = 0, updated_at = ? WHERE id = ?').run(now, id)
  const after = db
    .prepare(`SELECT ${ACCOUNT_COLUMNS} FROM chart_of_accounts WHERE id = ?`)
    .get(id) as AccountRow
  audit({
    actorUserId: null,
    entity: 'account',
    entityId: id,
    action: 'update',
    before: toAccountShape(before),
    after: toAccountShape(after),
  })
}

export function listAccounts(options: {
  includeInactive?: boolean
  limit?: number
  offset?: number
}): Account[] {
  const db = getDb()
  const limit = options.limit ?? UNLIMITED_ROWS
  const offset = options.offset ?? 0
  const includeInactive = options.includeInactive ?? false
  const where = includeInactive ? '' : 'WHERE is_active = 1'
  const rows = db
    .prepare(
      `SELECT ${ACCOUNT_COLUMNS} FROM chart_of_accounts ${where} ORDER BY code ASC LIMIT ? OFFSET ?`
    )
    .all(limit, offset) as AccountRow[]
  return rows.map(toAccountShape)
}

export function getAccount(code: string): Account | null {
  const db = getDb()
  const row = db
    .prepare(`SELECT ${ACCOUNT_COLUMNS} FROM chart_of_accounts WHERE code = ?`)
    .get(code) as AccountRow | undefined
  return row ? toAccountShape(row) : null
}

export function getAccountById(id: string): Account | null {
  const db = getDb()
  const row = db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM chart_of_accounts WHERE id = ?`).get(id) as
    | AccountRow
    | undefined
  return row ? toAccountShape(row) : null
}

// ── Journal posting ───────────────────────────────────────────────────────

export interface PostJournalEntryLineInput {
  accountId: string
  debit: string
  credit: string
  currencyCode: string
  fxRateLocked?: string
  originalCurrencyCode?: string | null
  originalAmount?: string | null
}

export interface PostJournalEntryInput {
  tsUtc: number
  memo: string
  refType?: string
  refId?: string
  lines: PostJournalEntryLineInput[]
  postedByUserId: string | null
}

/**
 * Post a balanced journal entry. Throws `InvalidLineAmountError`,
 * `LineMustBeSingleSidedError`, `AccountNotFoundError`,
 * `AccountInactiveError`, `UnbalancedJournalError` or
 * `PeriodClosedError` BEFORE any insert runs. The insert runs inside ONE
 * `db.transaction` (a savepoint when the caller already holds a
 * transaction, so document posting rolls the journal back together
 * with the stock movement).
 *
 * The invariant check runs PER currency: for every distinct currency
 * across the lines, Σdebit must equal Σcredit exactly.
 */
export function postJournalEntry(input: PostJournalEntryInput): JournalEntry {
  const db = getDb()
  validateJournalLines(input.lines)
  validateAccountsAndCurrencies(db, input.lines)
  assertPeriodOpen(input.tsUtc)

  const entryId = nanoid()
  const now = nowUtc()
  const postedBy = input.postedByUserId ?? getCurrentActorUserId()

  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO journal_entries
       (id, ts_utc, memo, ref_type, ref_id, posted_by_user_id, deleted_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`
    ).run(
      entryId,
      input.tsUtc,
      input.memo,
      input.refType ?? null,
      input.refId ?? null,
      postedBy,
      now
    )
    insertJournalLines(db, entryId, input.lines, now)
  })
  tx()

  const headerRow = db
    .prepare(`SELECT ${JOURNAL_ENTRY_COLUMNS} FROM journal_entries WHERE id = ?`)
    .get(entryId) as JournalEntryRow
  const lines = readLines(db, entryId)
  const entry = toJournalEntryShape(headerRow, lines, createDocumentResolver(db))

  audit({
    actorUserId: postedBy,
    entity: 'journal_entry',
    entityId: entryId,
    action: 'create',
    after: {
      id: entry.id,
      tsUtc: entry.tsUtc,
      memo: entry.memo,
      refType: entry.refType,
      refId: entry.refId,
      lines: lines.map(auditLine),
    },
  })

  return entry
}

export interface UpdateJournalEntryInput {
  id: string
  memo: string
  tsUtc?: number
  lines: PostJournalEntryLineInput[]
  actorUserId?: string | null
}

/**
 * Replace a MANUAL journal entry's memo/date/lines. System entries
 * (document-sourced `ref_type`) are immutable; both the old and the new
 * date must be in an open period. The audit row carries the full
 * before/after line arrays.
 */
export function updateJournalEntry(input: UpdateJournalEntryInput): JournalEntry {
  const db = getDb()

  const existingHeader = db
    .prepare(
      `SELECT ${JOURNAL_ENTRY_COLUMNS} FROM journal_entries WHERE id = ? AND deleted_at IS NULL`
    )
    .get(input.id) as JournalEntryRow | undefined
  if (!existingHeader) {
    throw new Error(`journal_entry_not_found: ${input.id}`)
  }
  if (isSystemRefType(existingHeader.ref_type)) {
    throw new JournalEntryImmutableError(input.id, existingHeader.ref_type ?? '')
  }

  validateJournalLines(input.lines)
  validateAccountsAndCurrencies(db, input.lines)
  assertPeriodOpen(existingHeader.ts_utc)
  if (input.tsUtc !== undefined) assertPeriodOpen(input.tsUtc)

  const beforeLines = readLines(db, input.id)
  const now = nowUtc()

  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE journal_entries
       SET memo = ?, ts_utc = COALESCE(?, ts_utc)
       WHERE id = ? AND deleted_at IS NULL`
    ).run(input.memo, input.tsUtc ?? null, input.id)
    db.prepare(`DELETE FROM journal_entry_lines WHERE journal_entry_id = ?`).run(input.id)
    insertJournalLines(db, input.id, input.lines, now)
  })
  tx()

  const headerRow = db
    .prepare(`SELECT ${JOURNAL_ENTRY_COLUMNS} FROM journal_entries WHERE id = ?`)
    .get(input.id) as JournalEntryRow
  const lines = readLines(db, input.id)
  const entry = toJournalEntryShape(headerRow, lines, createDocumentResolver(db))

  audit({
    actorUserId: input.actorUserId ?? getCurrentActorUserId(),
    entity: 'journal_entry',
    entityId: input.id,
    action: 'update',
    before: {
      id: existingHeader.id,
      tsUtc: existingHeader.ts_utc,
      memo: existingHeader.memo,
      lines: beforeLines.map(auditLine),
    },
    after: { id: entry.id, tsUtc: entry.tsUtc, memo: entry.memo, lines: lines.map(auditLine) },
  })

  return entry
}

/**
 * Journal entries that belong to one document: its own postings (incl. the
 * `_void` reversal) plus the entries of payments applied to it — i.e. every
 * entry the document resolver links back to `docId`. Oldest first, so the
 * detail page reads as a timeline (posting → payments → void).
 */
export function listJournalEntriesForDocument(input: {
  docType: 'sales_invoice' | 'vendor_bill'
  docId: string
}): JournalEntry[] {
  const db = getDb()
  const resolve = createDocumentResolver(db)
  const paymentSql =
    input.docType === 'sales_invoice'
      ? 'SELECT id FROM payments_received WHERE applied_to_invoice_id = ?'
      : 'SELECT id FROM payments_made WHERE applied_to_bill_id = ?'
  const refIds = [
    input.docId,
    ...(db.prepare(paymentSql).all(input.docId) as Array<{ id: string }>).map((r) => r.id),
  ]
  const placeholders = refIds.map(() => '?').join(', ')
  const rows = db
    .prepare(
      `SELECT ${JOURNAL_ENTRY_COLUMNS} FROM journal_entries
       WHERE deleted_at IS NULL AND ref_id IN (${placeholders})
       ORDER BY ts_utc ASC, created_at ASC`
    )
    .all(...refIds) as JournalEntryRow[]
  return rows
    .map((row) => {
      const lines = (
        db
          .prepare(
            `SELECT ${JOURNAL_LINE_COLUMNS} FROM journal_entry_lines WHERE journal_entry_id = ? ORDER BY id ASC`
          )
          .all(row.id) as JournalLineRow[]
      ).map(toJournalLineShape)
      return toJournalEntryShape(row, lines, resolve)
    })
    .filter((e) => e.linkId === input.docId)
}

export function listJournalEntries(options: {
  limit?: number
  offset?: number
  accountId?: string
}): JournalEntry[] {
  const db = getDb()
  const limit = options.limit ?? UNLIMITED_ROWS
  const offset = options.offset ?? 0
  // One resolver per call — internal cache so the same invoice/payment
  // id resolves once even when the page renders dozens of entries.
  const resolve = createDocumentResolver(db)

  let rows: JournalEntryRow[]
  if (options.accountId) {
    // Filter to entries that have at least one line on this account.
    rows = db
      .prepare(
        `SELECT ${JOURNAL_ENTRY_COLUMNS} FROM journal_entries
         WHERE deleted_at IS NULL
           AND id IN (SELECT journal_entry_id FROM journal_entry_lines WHERE account_id = ?)
         ORDER BY ts_utc DESC LIMIT ? OFFSET ?`
      )
      .all(options.accountId, limit, offset) as JournalEntryRow[]
  } else {
    rows = db
      .prepare(
        `SELECT ${JOURNAL_ENTRY_COLUMNS} FROM journal_entries
         WHERE deleted_at IS NULL
         ORDER BY ts_utc DESC LIMIT ? OFFSET ?`
      )
      .all(limit, offset) as JournalEntryRow[]
  }

  return rows.map((row) => {
    const lines = (
      db
        .prepare(
          `SELECT ${JOURNAL_LINE_COLUMNS} FROM journal_entry_lines WHERE journal_entry_id = ? ORDER BY id ASC`
        )
        .all(row.id) as JournalLineRow[]
    ).map(toJournalLineShape)
    return toJournalEntryShape(row, lines, resolve)
  })
}

export function getJournalEntry(id: string): JournalEntry | null {
  const db = getDb()
  const row = db
    .prepare(`SELECT ${JOURNAL_ENTRY_COLUMNS} FROM journal_entries WHERE id = ?`)
    .get(id) as JournalEntryRow | undefined
  if (!row || row.deleted_at !== null) return null
  const lines = (
    db
      .prepare(
        `SELECT ${JOURNAL_LINE_COLUMNS} FROM journal_entry_lines WHERE journal_entry_id = ? ORDER BY id ASC`
      )
      .all(id) as JournalLineRow[]
  ).map(toJournalLineShape)
  return toJournalEntryShape(row, lines, createDocumentResolver(db))
}

// ── Balance rollup ────────────────────────────────────────────────────────

/**
 * Base-currency value of one line side. Lines already in the base
 * currency count at face value; any other currency is converted with
 * the line's own locked rate (base units per 1 line unit). Raw amounts
 * in different currencies are NEVER added together.
 */
export function lineToBase(amount: string, currencyCode: string, fxRateLocked: string): Decimal {
  const a = toDecimal(amount)
  if (currencyCode === baseCurrency()) return a
  return a.mul(toDecimal(fxRateLocked || '1'))
}

/**
 * Compute the running balance (Σdebit − Σcredit) for an account at or
 * before `asOf`, in the BASE currency (IDR). Accounts of type
 * asset/expense are "debit-normal" — a positive result is an increase;
 * liability/equity/revenue are "credit-normal" — a positive credit
 * normalises to a negative balance. We return the raw difference;
 * callers decide which side is "good".
 */
export function getAccountBalance(accountId: string, options: { asOf: number }): string {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT l.debit, l.credit, l.currency_code, l.fx_rate_locked FROM journal_entry_lines l
       JOIN journal_entries e ON e.id = l.journal_entry_id
       WHERE l.account_id = ? AND e.deleted_at IS NULL AND e.ts_utc <= ?`
    )
    .all(accountId, options.asOf) as Array<{
    debit: string
    credit: string
    currency_code: string
    fx_rate_locked: string
  }>

  let balance = new Decimal('0')
  for (const row of rows) {
    balance = balance
      .plus(lineToBase(row.debit, row.currency_code, row.fx_rate_locked))
      .minus(lineToBase(row.credit, row.currency_code, row.fx_rate_locked))
  }
  return money(balance)
}

/** One trial-balance row (base currency). */
export interface TrialBalanceRow {
  accountId: string
  code: string
  name: string
  type: AccountType
  isActive: boolean
  debit: string
  credit: string
  /** debit − credit (positive = debit balance). */
  balance: string
}

export interface TrialBalance {
  asOf: number
  baseCurrency: string
  rows: TrialBalanceRow[]
  totalDebit: string
  totalCredit: string
  isBalanced: boolean
}

/**
 * Trial balance as of `asOf`, computed in main with decimal.js over
 * EVERY non-deleted journal line (no row cap), converted to the base
 * currency. Accounts with no activity are included with zeros so the
 * renderer can show the whole chart.
 */
export function getTrialBalance(input: { asOf?: number }): TrialBalance {
  const db = getDb()
  const asOf = input.asOf ?? nowUtc()
  const accounts = db
    .prepare(`SELECT ${ACCOUNT_COLUMNS} FROM chart_of_accounts ORDER BY code ASC`)
    .all() as AccountRow[]
  const sums = new Map<string, { debit: Decimal; credit: Decimal }>()
  const lines = db
    .prepare(
      `SELECT l.account_id, l.debit, l.credit, l.currency_code, l.fx_rate_locked
       FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
       WHERE e.deleted_at IS NULL AND e.ts_utc <= ?`
    )
    .iterate(asOf) as IterableIterator<{
    account_id: string
    debit: string
    credit: string
    currency_code: string
    fx_rate_locked: string
  }>
  for (const l of lines) {
    const s = sums.get(l.account_id) ?? { debit: new Decimal(0), credit: new Decimal(0) }
    s.debit = s.debit.plus(lineToBase(l.debit, l.currency_code, l.fx_rate_locked))
    s.credit = s.credit.plus(lineToBase(l.credit, l.currency_code, l.fx_rate_locked))
    sums.set(l.account_id, s)
  }
  let totalDebit = new Decimal(0)
  let totalCredit = new Decimal(0)
  const rows: TrialBalanceRow[] = []
  for (const a of accounts) {
    const s = sums.get(a.id) ?? { debit: new Decimal(0), credit: new Decimal(0) }
    if (a.is_active !== 1 && s.debit.isZero() && s.credit.isZero()) continue
    totalDebit = totalDebit.plus(s.debit)
    totalCredit = totalCredit.plus(s.credit)
    rows.push({
      accountId: a.id,
      code: a.code,
      name: a.name,
      type: isAccountType(a.type) ? a.type : 'asset',
      isActive: a.is_active === 1,
      debit: money(s.debit),
      credit: money(s.credit),
      balance: money(s.debit.minus(s.credit)),
    })
  }
  return {
    asOf,
    baseCurrency: baseCurrency(db),
    rows,
    totalDebit: money(totalDebit),
    totalCredit: money(totalCredit),
    isBalanced: totalDebit.equals(totalCredit),
  }
}

// ── AR / AP aging from journal lines ─────────────────────────────────────

/**
 * Resolve the AR account id from the user-created chart. Tries the
 * canonical code first, then falls back to name-pattern matching on
 * Indonesian / English common names so an admin who renumbered the
 * chart still gets a working aging view. Returns null when no
 * plausible AR account exists.
 */
function findArAccount(db: Database.Database): string | null {
  const byCode = db
    .prepare(`SELECT id FROM chart_of_accounts WHERE code = ?`)
    .get(AR_ACCOUNT_CODE) as { id: string } | undefined
  if (byCode) return byCode.id
  const byName = db
    .prepare(
      `SELECT id FROM chart_of_accounts
       WHERE LOWER(name) LIKE '%piutang%' OR LOWER(name) LIKE '%receivable%' OR LOWER(name) LIKE '%ar %'
       ORDER BY code ASC LIMIT 1`
    )
    .get() as { id: string } | undefined
  return byName?.id ?? null
}

/** Same as `findArAccount` but for AP (2100 / "hutang" / "payable"). */
function findApAccount(db: Database.Database): string | null {
  const byCode = db
    .prepare(`SELECT id FROM chart_of_accounts WHERE code = ?`)
    .get(AP_ACCOUNT_CODE) as { id: string } | undefined
  if (byCode) return byCode.id
  const byName = db
    .prepare(
      `SELECT id FROM chart_of_accounts
       WHERE LOWER(name) LIKE '%hutang%' OR LOWER(name) LIKE '%payable%' OR LOWER(name) LIKE '%ap %'
       ORDER BY code ASC LIMIT 1`
    )
    .get() as { id: string } | undefined
  return byName?.id ?? null
}

const BUCKET_KEYS = ['current', 'b0_30', 'b31_60', 'b61_90', 'b90Plus'] as const
export type BucketKey = (typeof BUCKET_KEYS)[number]

/**
 * Bucket for an open item. `current` = not yet due (due date after
 * asOf); `b0_30` = 1–30 days overdue (the key name is kept for
 * response compatibility); then 31–60 / 61–90 / 90+.
 */
export function agingBucketFor(asOf: number, dueAtUtc: number): BucketKey {
  if (dueAtUtc >= asOf) return 'current'
  const daysOverdue = Math.ceil((asOf - dueAtUtc) / 86_400)
  if (daysOverdue <= 30) return 'b0_30'
  if (daysOverdue <= 60) return 'b31_60'
  if (daysOverdue <= 90) return 'b61_90'
  return 'b90Plus'
}

/** Accumulate open amounts into an AgingReport (decimal-exact). */
export function buildAgingReport(
  asOf: number,
  items: Iterable<{ open: Decimal; dueAtUtc: number }>
): AgingReport {
  const sums: Record<BucketKey, Decimal> = {
    current: new Decimal(0),
    b0_30: new Decimal(0),
    b31_60: new Decimal(0),
    b61_90: new Decimal(0),
    b90Plus: new Decimal(0),
  }
  const counts: Record<BucketKey, number> = {
    current: 0,
    b0_30: 0,
    b31_60: 0,
    b61_90: 0,
    b90Plus: 0,
  }
  for (const it of items) {
    if (it.open.lte(0)) continue
    const k = agingBucketFor(asOf, it.dueAtUtc)
    sums[k] = sums[k].plus(it.open)
    counts[k] += 1
  }
  let total = new Decimal(0)
  for (const k of BUCKET_KEYS) total = total.plus(sums[k])
  return {
    asOf,
    baseCurrency: baseCurrency(),
    buckets: {
      current: money(sums.current),
      b0_30: money(sums.b0_30),
      b31_60: money(sums.b31_60),
      b61_90: money(sums.b61_90),
      b90Plus: money(sums.b90Plus),
    },
    counts,
    total: money(total),
  }
}

/**
 * One open (unsettled) receivable or payable document, computed from
 * the GL. `open` is the base-currency (IDR) amount still owed; only
 * documents with `open > 0` are returned.
 */
export interface OpenItem {
  docId: string
  /** 'sales_invoice' | 'vendor_bill'. */
  docType: 'sales_invoice' | 'vendor_bill'
  documentNumber: string | null
  partyId: string
  partyName: string
  dueAtUtc: number
  open: Decimal
}

interface OpenItemsSpec {
  docType: 'sales_invoice' | 'vendor_bill'
  accountId: string | null
  docRefTypes: [string, string]
  /** Entries whose `ref_id` points at a child row that names the document. */
  mapped: Array<{ refTypes: [string, string]; table: string; docColumn: string }>
  docTable: string
  partyTable: string
  partyColumn: string
  /** +1 for debit-normal (AR), -1 for credit-normal (AP). */
  sign: 1 | -1
}

function arSpec(db: Database.Database): OpenItemsSpec {
  return {
    docType: 'sales_invoice',
    accountId: findArAccount(db),
    docRefTypes: ['sales_invoice', 'sales_invoice_void'],
    mapped: [
      {
        refTypes: ['payment_received', 'payment_received_void'],
        table: 'payments_received',
        docColumn: 'applied_to_invoice_id',
      },
      {
        refTypes: ['sales_credit_note', 'sales_credit_note_void'],
        table: 'sales_credit_notes',
        docColumn: 'invoice_id',
      },
    ],
    docTable: 'sales_invoices',
    partyTable: 'customers',
    partyColumn: 'customer_id',
    sign: 1,
  }
}

function apSpec(db: Database.Database): OpenItemsSpec {
  return {
    docType: 'vendor_bill',
    accountId: findApAccount(db),
    docRefTypes: ['vendor_bill', 'vendor_bill_void'],
    mapped: [
      {
        refTypes: ['payment_made', 'payment_made_void'],
        table: 'payments_made',
        docColumn: 'applied_to_bill_id',
      },
      {
        refTypes: ['purchase_debit_note', 'purchase_debit_note_void'],
        table: 'purchase_debit_notes',
        docColumn: 'bill_id',
      },
    ],
    docTable: 'vendor_bills',
    partyTable: 'suppliers',
    partyColumn: 'supplier_id',
    sign: -1,
  }
}

function tableExists(db: Database.Database, table: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !==
    undefined
  )
}

/**
 * THE canonical open-item computation behind every aging view (AR / AP
 * aging, dashboard buckets, overdue notifications). It sums the
 * AR / AP anchor-account lines dated on/before `asOf` per document:
 * the document's own entries (post + void), payments (via
 * `applied_to_*`) and credit / debit notes (via `invoice_id` /
 * `bill_id`). Base currency.
 */
function listOpenItemsCore(spec: OpenItemsSpec, asOf: number): OpenItem[] {
  const db = getDb()
  if (!spec.accountId) return []
  const mapped = spec.mapped.filter((m) => tableExists(db, m.table))
  const caseParts: string[] = []
  const joins: string[] = []
  const params: Array<string | number> = []
  const refTypes: string[] = [...spec.docRefTypes]
  mapped.forEach((m, i) => {
    caseParts.push(`WHEN e.ref_type IN (?, ?) THEN m${i}.${m.docColumn}`)
    params.push(m.refTypes[0], m.refTypes[1])
    joins.push(`LEFT JOIN ${m.table} m${i} ON m${i}.id = e.ref_id AND e.ref_type IN (?, ?)`)
    refTypes.push(m.refTypes[0], m.refTypes[1])
  })
  const joinParams: string[] = []
  for (const m of mapped) joinParams.push(m.refTypes[0], m.refTypes[1])
  const docIdExpr =
    caseParts.length > 0 ? `CASE ${caseParts.join(' ')} ELSE e.ref_id END` : 'e.ref_id'
  const rows = db
    .prepare(
      `SELECT ${docIdExpr} AS doc_id, l.debit, l.credit, l.currency_code, l.fx_rate_locked
       FROM journal_entry_lines l
       JOIN journal_entries e ON e.id = l.journal_entry_id
       ${joins.join(' ')}
       WHERE l.account_id = ? AND e.deleted_at IS NULL AND e.ts_utc <= ?
         AND e.ref_type IN (${refTypes.map(() => '?').join(', ')})`
    )
    .all(...params, ...joinParams, spec.accountId, asOf, ...refTypes) as Array<{
    doc_id: string | null
    debit: string
    credit: string
    currency_code: string
    fx_rate_locked: string
  }>

  const perDoc = new Map<string, Decimal>()
  for (const r of rows) {
    if (!r.doc_id) continue
    const net = lineToBase(r.debit, r.currency_code, r.fx_rate_locked).minus(
      lineToBase(r.credit, r.currency_code, r.fx_rate_locked)
    )
    perDoc.set(r.doc_id, (perDoc.get(r.doc_id) ?? new Decimal(0)).plus(net.mul(spec.sign)))
  }
  const docStmt = db.prepare(
    `SELECT d.due_at_utc, d.document_number, d.${spec.partyColumn} AS party_id, p.name AS party_name
     FROM ${spec.docTable} d LEFT JOIN ${spec.partyTable} p ON p.id = d.${spec.partyColumn}
     WHERE d.id = ?`
  )
  const items: OpenItem[] = []
  for (const [docId, open] of perDoc) {
    if (open.lte(0)) continue
    const doc = docStmt.get(docId) as
      | {
          due_at_utc: number | null
          document_number: string | null
          party_id: string
          party_name: string | null
        }
      | undefined
    if (!doc || doc.due_at_utc === null) continue
    items.push({
      docId,
      docType: spec.docType,
      documentNumber: doc.document_number,
      partyId: doc.party_id,
      partyName: doc.party_name ?? '',
      dueAtUtc: doc.due_at_utc,
      open,
    })
  }
  items.sort((a, b) => a.dueAtUtc - b.dueAtUtc || a.docId.localeCompare(b.docId))
  return items
}

/** Open receivables (unpaid sales invoices) as of `asOf`, from the GL. */
export function listOpenReceivables(asOf: number): OpenItem[] {
  return listOpenItemsCore(arSpec(getDb()), asOf)
}

/** Open payables (unpaid vendor bills) as of `asOf`, from the GL. */
export function listOpenPayables(asOf: number): OpenItem[] {
  return listOpenItemsCore(apSpec(getDb()), asOf)
}

/**
 * AR aging as of `asOf`: open balances on the AR account per sales
 * invoice, bucketed by days past `due_at_utc`. Every AR aging consumer
 * (accounting page, sales page, dashboard, notifications) should call
 * this so all screens agree. Base currency.
 */
export function getARAgingsFromJournal(input: { asOf: number }): AgingReport {
  return buildAgingReport(input.asOf, listOpenReceivables(input.asOf))
}

/** AP aging as of `asOf` (see `getARAgingsFromJournal`). */
export function getAPAgingsFromJournal(input: { asOf: number }): AgingReport {
  return buildAgingReport(input.asOf, listOpenPayables(input.asOf))
}

// ── Document → GL posting (sales / purchasing) ───────────────────────────
//
// Called by the sales / purchasing services INSIDE their business
// transaction, so a failure anywhere (insufficient stock, closed period,
// missing account) rolls back the stock movement, the status flip and
// the journal together. All amounts are BASE currency; each line keeps
// the document currency + original amount in `original_*` and the
// locked rate in `fx_rate_locked`.

/** System account codes used by document posting (seeded below). */
export const SYSTEM_ACCOUNT_CODES = {
  cash: '1100',
  bank: '1110',
  ar: AR_ACCOUNT_CODE,
  inventory: '1300',
  ppnMasukan: '1400',
  ap: AP_ACCOUNT_CODE,
  ppnKeluaran: '2200',
  revenue: '4100',
  salesReturns: '4200',
  cogs: '5100',
  inventoryVariance: '5300',
  deliveredNotInvoiced: '1310',
  receivedNotBilled: '2150',
  commission: '5650',
} as const

/**
 * Resolve a system account by code, creating it from the seed list if it
 * is missing (existing databases created before the account existed).
 * Throws `AccountInactiveError` when an admin deactivated it — posting
 * must not silently go elsewhere.
 */
export function requireSystemAccount(code: string): string {
  const db = getDb()
  let row = db.prepare('SELECT id, is_active FROM chart_of_accounts WHERE code = ?').get(code) as
    | { id: string; is_active: number }
    | undefined
  if (!row) {
    const seed = SEED_CHART_ACCOUNTS.find((a) => a.code === code)
    if (!seed) throw new AccountNotFoundError(`code ${code}`)
    const now = nowUtc()
    db.prepare(
      `INSERT OR IGNORE INTO chart_of_accounts
       (id, code, name, type, parent_id, is_active, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, 1, NULL, ?, ?)`
    ).run(nanoid(), seed.code, seed.name, seed.type, now, now)
    row = db.prepare('SELECT id, is_active FROM chart_of_accounts WHERE code = ?').get(code) as {
      id: string
      is_active: number
    }
  }
  if (row.is_active !== 1) throw new AccountInactiveError(row.id)
  return row.id
}

/** Cash vs bank clearing account for a payment method string. */
export function cashAccountForMethod(method: string | null | undefined): string {
  const m = (method ?? '').toLowerCase()
  const isCash = m === '' || m === 'cash' || m === 'tunai' || m === 'kas'
  return requireSystemAccount(isCash ? SYSTEM_ACCOUNT_CODES.cash : SYSTEM_ACCOUNT_CODES.bank)
}

interface GlLine {
  accountId: string
  side: 'debit' | 'credit'
  base: Decimal
  /** Document-currency amount (null when not meaningful, e.g. COGS). */
  original: Decimal | null
}

function toPostLines(
  lines: GlLine[],
  currencyCode: string,
  rate: string
): PostJournalEntryLineInput[] {
  return lines
    .filter((l) => l.base.gt(0))
    .map((l) => ({
      accountId: l.accountId,
      debit: l.side === 'debit' ? money(l.base) : '0',
      credit: l.side === 'credit' ? money(l.base) : '0',
      currencyCode: baseCurrency(),
      fxRateLocked: currencyCode === baseCurrency() ? '1' : rate,
      originalCurrencyCode: currencyCode === baseCurrency() ? null : currencyCode,
      originalAmount:
        currencyCode === baseCurrency() || l.original === null ? null : money(l.original),
    }))
}

/**
 * Sales invoice post:
 *   Dr AR            = total (base)
 *   Cr Revenue       = AR − PPN
 *   Cr PPN Keluaran  = tax (base)
 *   Dr COGS / Cr Inventory = actual issue cost (moving average at issue)
 */
export function postSalesInvoiceJournal(
  invoiceId: string,
  input: {
    subtotal: string
    taxAmount: string
    total: string
    currencyCode: string
    fxRateLocked: string
    cogsBase: string
    /** Account the cost leaves: Persediaan, or 1310 for a surat jalan's invoice. */
    cogsCreditCode?: string
    /**
     * Tax split per output account (design D5): `{ accountCode, amount }`
     * in DOCUMENT currency, ordered by account code. Omitted → one line
     * on the default 2200 exactly like before.
     */
    taxSplits?: Array<{ accountCode: string; amount: string }>
    tsUtc: number
    memo?: string
    postedByUserId?: string | null
  }
): JournalEntry {
  const rate = input.fxRateLocked
  const arBase = toBaseAmount(input.total, rate)
  const taxBase = toBaseAmount(input.taxAmount, rate)
  const revenueBase = arBase.minus(taxBase)
  const cogs = toDecimal(input.cogsBase)
  const lines: GlLine[] = [
    {
      accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.ar),
      side: 'debit',
      base: arBase,
      original: toDecimal(input.total),
    },
    {
      accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.revenue),
      side: 'credit',
      base: revenueBase,
      original: toDecimal(input.subtotal),
    },
  ]
  if (input.taxSplits !== undefined && input.taxSplits.length > 0) {
    // One credit per distinct output account (already ordered by code).
    for (const split of input.taxSplits) {
      const amount = toDecimal(split.amount)
      if (amount.isZero()) continue
      lines.push({
        accountId: requireSystemAccount(split.accountCode),
        side: 'credit',
        base: toBaseAmount(split.amount, rate),
        original: amount,
      })
    }
  } else {
    lines.push({
      accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.ppnKeluaran),
      side: 'credit',
      base: taxBase,
      original: toDecimal(input.taxAmount),
    })
  }
  if (cogs.gt(0)) {
    lines.push(
      {
        accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.cogs),
        side: 'debit',
        base: cogs,
        original: null,
      },
      {
        accountId: requireSystemAccount(input.cogsCreditCode ?? SYSTEM_ACCOUNT_CODES.inventory),
        side: 'credit',
        base: cogs,
        original: null,
      }
    )
  }
  return postJournalEntry({
    tsUtc: input.tsUtc,
    memo: input.memo ?? `Sales invoice ${invoiceId}`,
    refType: 'sales_invoice',
    refId: invoiceId,
    postedByUserId: input.postedByUserId ?? null,
    lines: toPostLines(lines, input.currencyCode, rate),
  })
}

/**
 * Vendor bill post:
 *   Dr Inventory    = Σ qty × base unit cost (exactly the stock value received)
 *   Dr PPN Masukan  = tax (base)
 *   Cr AP           = inventory + PPN
 */
export function postVendorBillJournal(
  billId: string,
  input: {
    subtotal: string
    taxAmount: string
    total: string
    currencyCode: string
    fxRateLocked: string
    inventoryBase: string
    /** Account the stock value is debited to: Persediaan, or 2150 for a goods receipt's bill. */
    inventoryDebitCode?: string
    /**
     * Bill price vs goods-receipt cost (base): + debits, − credits
     * Selisih Persediaan.
     */
    priceVariance?: string
    /** Service / expense lines: debited to their own expense accounts. */
    expenses?: ReadonlyArray<{ accountId: string; base: string; original: string }>
    /**
     * Tax split per input account (design D5): `{ accountCode, amount }`
     * in DOCUMENT currency, ordered by account code. Omitted → one line
     * on the default 1400 exactly like before.
     */
    taxSplits?: Array<{ accountCode: string; amount: string }>
    tsUtc: number
    memo?: string
    postedByUserId?: string | null
  }
): JournalEntry {
  const rate = input.fxRateLocked
  const inventoryBase = toDecimal(input.inventoryBase)
  const taxBase = toBaseAmount(input.taxAmount, rate)
  const expenses = input.expenses ?? []
  const expenseBase = expenses.reduce((s, e) => s.plus(toDecimal(e.base)), new Decimal(0))
  const expenseOriginal = expenses.reduce((s, e) => s.plus(toDecimal(e.original)), new Decimal(0))
  const variance = toDecimal(input.priceVariance ?? '0')
  const apBase = inventoryBase.plus(expenseBase).plus(taxBase).plus(variance)
  return postJournalEntry({
    tsUtc: input.tsUtc,
    memo: input.memo ?? `Vendor bill ${billId}`,
    refType: 'vendor_bill',
    refId: billId,
    postedByUserId: input.postedByUserId ?? null,
    lines: toPostLines(
      [
        {
          accountId: requireSystemAccount(
            input.inventoryDebitCode ?? SYSTEM_ACCOUNT_CODES.inventory
          ),
          side: 'debit',
          base: inventoryBase,
          original: toDecimal(input.subtotal).minus(expenseOriginal),
        },
        ...(variance.isZero()
          ? []
          : ([
              {
                accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.inventoryVariance),
                side: variance.isNegative() ? ('credit' as const) : ('debit' as const),
                base: variance.abs(),
                original: null,
              },
            ] as GlLine[])),
        ...expenses.map(
          (e): GlLine => ({
            accountId: e.accountId,
            side: 'debit',
            base: toDecimal(e.base),
            original: toDecimal(e.original),
          })
        ),
        ...(input.taxSplits !== undefined && input.taxSplits.length > 0
          ? input.taxSplits
              .filter((s) => !toDecimal(s.amount).isZero())
              .map(
                (s): GlLine => ({
                  accountId: requireSystemAccount(s.accountCode),
                  side: 'debit',
                  base: toBaseAmount(s.amount, rate),
                  original: toDecimal(s.amount),
                })
              )
          : ([
              {
                accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.ppnMasukan),
                side: 'debit',
                base: taxBase,
                original: toDecimal(input.taxAmount),
              },
            ] as GlLine[])),
        {
          accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.ap),
          side: 'credit',
          base: apBase,
          original: toDecimal(input.total),
        },
      ],
      input.currencyCode,
      rate
    ),
  })
}

/** Customer payment: Dr Cash/Bank / Cr AR (base). */
export function postPaymentReceivedJournal(
  paymentId: string,
  input: {
    amount: string
    amountBase: string
    currencyCode: string
    fxRateLocked: string
    method: string | null
    tsUtc: number
    memo: string
    postedByUserId?: string | null
  }
): JournalEntry {
  const base = toDecimal(input.amountBase)
  const orig = toDecimal(input.amount)
  return postJournalEntry({
    tsUtc: input.tsUtc,
    memo: input.memo,
    refType: 'payment_received',
    refId: paymentId,
    postedByUserId: input.postedByUserId ?? null,
    lines: toPostLines(
      [
        { accountId: cashAccountForMethod(input.method), side: 'debit', base, original: orig },
        {
          accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.ar),
          side: 'credit',
          base,
          original: orig,
        },
      ],
      input.currencyCode,
      input.fxRateLocked
    ),
  })
}

/** Supplier payment: Dr AP / Cr Cash/Bank (base). */
export function postPaymentMadeJournal(
  paymentId: string,
  input: {
    amount: string
    amountBase: string
    currencyCode: string
    fxRateLocked: string
    method: string | null
    tsUtc: number
    memo: string
    postedByUserId?: string | null
  }
): JournalEntry {
  const base = toDecimal(input.amountBase)
  const orig = toDecimal(input.amount)
  return postJournalEntry({
    tsUtc: input.tsUtc,
    memo: input.memo,
    refType: 'payment_made',
    refId: paymentId,
    postedByUserId: input.postedByUserId ?? null,
    lines: toPostLines(
      [
        {
          accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.ap),
          side: 'debit',
          base,
          original: orig,
        },
        { accountId: cashAccountForMethod(input.method), side: 'credit', base, original: orig },
      ],
      input.currencyCode,
      input.fxRateLocked
    ),
  })
}

/**
 * Date of the earliest live system entry for (refType, refId), or null
 * when the document posted none. Voids reverse on this date so the
 * reversal lands in the original's period (and a closed period refuses it).
 */
export function systemEntryTsUtc(refType: string, refId: string): number | null {
  const row = getDb()
    .prepare(
      'SELECT MIN(ts_utc) AS ts FROM journal_entries WHERE ref_type = ? AND ref_id = ? AND deleted_at IS NULL'
    )
    .get(refType, refId) as { ts: number | null } | undefined
  return row?.ts ?? null
}

/**
 * Post the exact mirror (debit ↔ credit) of every system entry with
 * (refType, refId) as ONE reversing entry tagged `${refType}_void`.
 * Returns null when there is nothing to reverse (legacy documents
 * posted before GL wiring). Reversal uses the ORIGINAL amounts, so
 * COGS / inventory reverse at the original issue/receipt cost.
 */
export function reverseSystemEntries(input: {
  refType: string
  refId: string
  tsUtc: number
  memo: string
  postedByUserId?: string | null
}): JournalEntry | null {
  const db = getDb()
  const lines = db
    .prepare(
      `SELECT l.account_id, l.debit, l.credit, l.currency_code, l.fx_rate_locked,
              l.original_currency_code, l.original_amount
       FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
       WHERE e.ref_type = ? AND e.ref_id = ? AND e.deleted_at IS NULL
       ORDER BY e.created_at ASC, l.rowid ASC`
    )
    .all(input.refType, input.refId) as Array<{
    account_id: string
    debit: string
    credit: string
    currency_code: string
    fx_rate_locked: string
    original_currency_code: string | null
    original_amount: string | null
  }>
  if (lines.length === 0) return null
  return postJournalEntry({
    tsUtc: input.tsUtc,
    memo: input.memo,
    refType: `${input.refType}_void`,
    refId: input.refId,
    postedByUserId: input.postedByUserId ?? null,
    lines: lines.map((l) => ({
      accountId: l.account_id,
      debit: l.credit,
      credit: l.debit,
      currencyCode: l.currency_code,
      fxRateLocked: l.fx_rate_locked,
      originalCurrencyCode: l.original_currency_code,
      originalAmount: l.original_amount,
    })),
  })
}

/** amount × rate → base (4 dp, half-up). Mirrors `fx/rates.ts#toBase`. */
function toBaseAmount(amount: string, rate: string): Decimal {
  return toDecimal(amount).mul(toDecimal(rate)).toDecimalPlaces(MONEY_DP, Decimal.ROUND_HALF_UP)
}

// ── First-run seed ────────────────────────────────────────────────────────

/**
 * The canonical Indonesian SAK + generic starter chart. Inserted by
 * `seedChartOfAccounts` (idempotent). Codes follow the
 * Indonesian/accounting convention:
 *
 *   1100  Kas                (Cash, asset)      — cash payments
 *   1110  Bank               (Bank, asset)      — non-cash payments
 *   1200  Piutang Usaha      (AR, asset)        — aging anchor
 *   1300  Persediaan         (Inventory, asset)
 *   1400  PPN Masukan        (Input VAT, asset)
 *   1500  Perlengkapan       (Supplies, asset)
 *   2100  Hutang Usaha       (AP, liability)    — aging anchor
 *   2200  PPN Keluaran       (Output VAT, liability)
 *   3100  Modal Pemilik      (Owner Equity)
 *   4100  Pendapatan         (Revenue)
 *   4200  Retur & Potongan Penjualan (contra revenue, debit-normal)
 *   5100  Harga Pokok Penjualan (COGS, expense)
 *   5200  Beban Gaji         (Salary Expense)
 *   5300  Selisih Persediaan (inventory adjustment differences, expense)
 *   5900  Beban Lain-lain    (Other Expense)
 */
export interface SeedChartAccount {
  code: string
  name: string
  type: AccountType
}

export const SEED_CHART_ACCOUNTS: ReadonlyArray<SeedChartAccount> = [
  { code: '1100', name: 'Kas', type: 'asset' },
  { code: '1110', name: 'Bank', type: 'asset' },
  { code: '1200', name: 'Piutang Usaha', type: 'asset' },
  { code: '1300', name: 'Persediaan', type: 'asset' },
  // Delivered on a surat jalan, not invoiced yet (at cost).
  { code: '1310', name: 'Persediaan Terkirim Belum Ditagih', type: 'asset' },
  { code: '1400', name: 'PPN Masukan', type: 'asset' },
  // PPh 23 a customer withheld from a services invoice (creditable).
  { code: '1420', name: 'PPh 23 Dibayar Dimuka', type: 'asset' },
  // Payroll: advances to employees (kasbon), repaid through payroll.
  { code: '1250', name: 'Piutang Karyawan', type: 'asset' },
  // Expenses: cash advances to employees, settled by their claims.
  { code: '1260', name: 'Uang Muka Karyawan', type: 'asset' },
  { code: '1500', name: 'Perlengkapan', type: 'asset' },
  // Fixed assets: cost, and its contra account (credit balance).
  { code: '1600', name: 'Aset Tetap', type: 'asset' },
  { code: '1690', name: 'Akumulasi Penyusutan', type: 'asset' },
  { code: '2100', name: 'Hutang Usaha', type: 'liability' },
  // Received on a goods receipt, supplier bill not in yet.
  { code: '2150', name: 'Barang Diterima Belum Ditagih', type: 'liability' },
  { code: '2200', name: 'PPN Keluaran', type: 'liability' },
  // Payroll: PPh 21 withheld and BPJS owed, paid over the next month.
  { code: '2310', name: 'Utang PPh 21', type: 'liability' },
  { code: '2320', name: 'Utang BPJS', type: 'liability' },
  // Expenses: approved claims not paid back to the employee yet.
  { code: '2330', name: 'Utang Reimburse Karyawan', type: 'liability' },
  { code: '3100', name: 'Modal Pemilik', type: 'equity' },
  { code: '4100', name: 'Pendapatan', type: 'revenue' },
  // Contra-revenue (debit-normal): sales returns / credit notes.
  { code: '4200', name: 'Retur & Potongan Penjualan', type: 'revenue' },
  { code: '4300', name: 'Pendapatan Lain-lain', type: 'revenue' },
  { code: '5100', name: 'Harga Pokok Penjualan', type: 'expense' },
  // Projects / construction: materials issued and costs booked to a job.
  { code: '5150', name: 'Beban Proyek', type: 'expense' },
  // Manufacturing: applied production labour/overhead and rounding scrap.
  { code: '5160', name: 'Biaya Tenaga Kerja Produksi Diserap', type: 'expense' },
  { code: '5170', name: 'Biaya Overhead Pabrik Diserap', type: 'expense' },
  { code: '5180', name: 'Beban Sisa Produksi', type: 'expense' },
  { code: '5200', name: 'Beban Gaji', type: 'expense' },
  { code: '5210', name: 'Beban BPJS Perusahaan', type: 'expense' },
  // Stock adjustment / opname differences.
  { code: '5300', name: 'Selisih Persediaan', type: 'expense' },
  // Common running costs, for service / expense items on bills.
  { code: '5400', name: 'Beban Sewa', type: 'expense' },
  { code: '5500', name: 'Beban Listrik, Air & Telepon', type: 'expense' },
  { code: '5600', name: 'Beban Transportasi', type: 'expense' },
  // Sales commission paid to salespeople.
  { code: '5650', name: 'Beban Komisi Penjualan', type: 'expense' },
  { code: '5700', name: 'Beban Perlengkapan Kantor', type: 'expense' },
  { code: '5800', name: 'Beban Jasa Profesional', type: 'expense' },
  // Construction: PPh 4(2) final withheld by the customer.
  { code: '5810', name: 'Beban PPh Final', type: 'expense' },
  { code: '5900', name: 'Beban Lain-lain', type: 'expense' },
  { code: '5950', name: 'Beban Penyusutan', type: 'expense' },
  { code: '5960', name: 'Rugi Pelepasan Aset', type: 'expense' },
  // POS: counted cash above / below what the shift's sales say (net).
  { code: '5970', name: 'Selisih Kas', type: 'expense' },
]

/**
 * Idempotently seed the starter chart. Returns the number of rows
 * actually inserted (13 on a fresh DB, 0 after). Safe to call on every
 * boot — existing databases pick up accounts added later (Bank, PPN
 * Masukan, PPN Keluaran) by code without touching renamed rows.
 */
export function seedChartOfAccounts(db: Database.Database): number {
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO chart_of_accounts
     (id, code, name, type, parent_id, is_active, created_by_user_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, 1, NULL, ?, ?)`
  )
  const now = nowUtc()
  let inserted = 0
  for (const account of SEED_CHART_ACCOUNTS) {
    inserted += stmt.run(nanoid(), account.code, account.name, account.type, now, now).changes
  }
  return inserted
}
