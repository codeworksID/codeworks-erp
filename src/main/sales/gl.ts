/**
 * Small GL + query helpers shared by the sales and purchasing services
 * (payments with an explicit cash account, credit / debit notes, list
 * filters). The accounting service owns `postJournalEntry`; these helpers
 * only shape balanced base-currency lines the same way the accounting
 * document posters do (base amount on the line, document currency +
 * original amount in `original_*`, locked rate in `fx_rate_locked`).
 */
import type Decimal from 'decimal.js'
import {
  cashAccountForMethod,
  type JournalEntry,
  type PostJournalEntryLineInput,
  postJournalEntry,
} from '../accounting/service'
import { money } from '../accounting/tax'
import { cashAccountIdForCode } from '../bank/service'
import { getDb } from '../db/connection'
import { ensureDefaultWarehouse } from '../inventory/service'
import { baseCurrency } from '../region/service'

/**
 * Resolve the clearing account id for a payment: the explicit
 * `cashAccountCode` (any active cash / bank account — 1100 Kas, 1110
 * Bank or one added in Accounting › Cash & bank) when given, else
 * derived from the method string exactly as before (cash/tunai/kas/blank
 * → 1100, anything else → 1110).
 */
export function resolveCashAccountId(
  cashAccountCode: string | null | undefined,
  method: string | null | undefined
): string {
  if (cashAccountCode) {
    const id = cashAccountIdForCode(cashAccountCode)
    if (id === null) throw new Error(`invalid_cash_account: ${cashAccountCode}`)
    return id
  }
  return cashAccountForMethod(method)
}

export interface BaseGlLine {
  /** Account id (from requireSystemAccount / resolveCashAccountId). */
  accountId: string
  side: 'debit' | 'credit'
  /** Base-currency (IDR) amount. Zero / negative lines are dropped. */
  base: Decimal
  /** Document-currency amount (null when not meaningful, e.g. COGS). */
  original: Decimal | null
}

/**
 * Post one balanced journal entry from base-currency lines. Runs inside
 * the caller's transaction (postJournalEntry uses a savepoint).
 */
export function postBaseJournal(input: {
  refType: string
  refId: string
  tsUtc: number
  memo: string
  postedByUserId: string | null
  currencyCode: string
  fxRateLocked: string
  lines: BaseGlLine[]
}): JournalEntry {
  const foreign = input.currencyCode !== baseCurrency()
  const lines: PostJournalEntryLineInput[] = input.lines
    .filter((l) => l.base.gt(0))
    .map((l) => ({
      accountId: l.accountId,
      debit: l.side === 'debit' ? money(l.base) : '0',
      credit: l.side === 'credit' ? money(l.base) : '0',
      currencyCode: baseCurrency(),
      fxRateLocked: foreign ? input.fxRateLocked : '1',
      originalCurrencyCode: foreign ? input.currencyCode : null,
      originalAmount: foreign && l.original !== null ? money(l.original) : null,
    }))
  return postJournalEntry({
    tsUtc: input.tsUtc,
    memo: input.memo,
    refType: input.refType,
    refId: input.refId,
    postedByUserId: input.postedByUserId,
    lines,
  })
}

/**
 * The warehouse documents post stock into / out of: the row flagged
 * `is_default = 1` (multi-warehouse support), falling back to the lazily
 * created MAIN warehouse. Reversals (voids / returns) use the warehouse
 * of the original movement instead.
 */
export function defaultWarehouseId(): string {
  const row = getDb()
    .prepare('SELECT id FROM warehouses WHERE is_default = 1 ORDER BY code ASC LIMIT 1')
    .get() as { id: string } | undefined
  return row?.id ?? ensureDefaultWarehouse().id
}

// ── List filters ──────────────────────────────────────────────────────────

/** Escape `%`, `_` and the escape char itself for a `LIKE ? ESCAPE '\'`. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`)
}

/** `%term%` pattern for a contains-match (use with `ESCAPE '\'`). */
export function containsPattern(value: string): string {
  return `%${escapeLike(value.trim())}%`
}

/**
 * Optional list filters accepted by the document list channels. Every
 * field is optional; an empty object keeps the historical behaviour.
 *   status      — document statuses to include (any of).
 *   partyId     — customerId / supplierId.
 *   from / to   — document date range (unix seconds, inclusive) on
 *                 `coalesce(issued_at_utc, created_at)`.
 *   overdueOnly — only open (posted) documents past their due date.
 *   search      — contains-match on document number or party name/code.
 */
export interface DocListFilter {
  status?: readonly string[] | undefined
  partyId?: string | undefined
  from?: number | undefined
  to?: number | undefined
  overdueOnly?: boolean | undefined
  search?: string | undefined
}

/**
 * Build the WHERE fragments for a document table aliased `d`, whose party
 * table is aliased `p` (joined by the caller). `hasDue` enables
 * `overdueOnly` (invoices / bills only).
 */
export function buildDocFilter(
  filter: DocListFilter,
  opts: { partyColumn: string; hasDue: boolean; now: number }
): { where: string[]; params: unknown[] } {
  const where: string[] = []
  const params: unknown[] = []
  if (filter.status && filter.status.length > 0) {
    where.push(`d.status IN (${filter.status.map(() => '?').join(', ')})`)
    params.push(...filter.status)
  }
  if (filter.partyId) {
    where.push(`d.${opts.partyColumn} = ?`)
    params.push(filter.partyId)
  }
  if (filter.from !== undefined) {
    where.push('coalesce(d.issued_at_utc, d.created_at) >= ?')
    params.push(filter.from)
  }
  if (filter.to !== undefined) {
    where.push('coalesce(d.issued_at_utc, d.created_at) <= ?')
    params.push(filter.to)
  }
  if (filter.overdueOnly && opts.hasDue) {
    where.push("d.status = 'posted' AND d.due_at_utc IS NOT NULL AND d.due_at_utc < ?")
    params.push(opts.now)
  }
  const search = filter.search?.trim()
  if (search) {
    const pat = containsPattern(search)
    where.push(
      "(d.document_number LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\' OR p.code LIKE ? ESCAPE '\\')"
    )
    params.push(pat, pat, pat)
  }
  return { where, params }
}
