/**
 * Financial reports computed from the general ledger (Phase 1, B2).
 *
 * Every figure is in the BASE currency (IDR): each journal line is
 * converted with its own locked rate (`lineToBase`), exactly like the
 * trial balance. All money math is decimal.js; outputs are 4-dp strings.
 * Ranges are unix-epoch seconds, BOTH ends inclusive, filtered on the
 * journal entry date (`journal_entries.ts_utc`); soft-deleted entries
 * are ignored.
 *
 *   getProfitLoss      revenue − sales returns (4200) = net revenue;
 *                      − COGS (5100) = gross profit; − other expenses
 *                      (per account) = net profit. Optional comparison
 *                      period.
 *   getBalanceSheet    assets = liabilities + equity, where equity adds
 *                      two computed lines: retained earnings (all P&L
 *                      before the fiscal year) and current-year earnings
 *                      (Jan 1 of asOf's year → asOf). `isBalanced` flag.
 *   getCashFlow        direct method over every cash / bank account
 *                      accounts, grouped by counterpart category.
 *   getGeneralLedger   one account: opening balance, rows with running
 *                      balance and a document link, closing balance.
 *   getDashboardSummary  P&L headline numbers, AR/AP aging (the SAME
 *                      open-item function as every aging screen),
 *                      cash/bank, inventory value and a revenue series.
 */
import type Database from 'better-sqlite3'
import Decimal from 'decimal.js'
import { cashAccountIds, listCashAccounts } from '../bank/service'
import { getDb } from '../db/connection'
import { toDecimal } from '../fx/rates'
import { baseCurrency, effectiveRegion } from '../region/service'
import { autoGranularity, bucketKey, enumerateBuckets, type Granularity } from '../reports/buckets'
import { createDocumentResolver } from './doc-ref'
import {
  type AccountType,
  type AgingReport,
  getAPAgingsFromJournal,
  getARAgingsFromJournal,
  lineToBase,
  SYSTEM_ACCOUNT_CODES,
} from './service'

const DP = 4
const money = (d: Decimal): string => d.toFixed(DP)
const ZERO = new Decimal(0)

interface AccountInfo {
  id: string
  code: string
  name: string
  type: AccountType
}

function loadAccounts(db: Database.Database): Map<string, AccountInfo> {
  const rows = db
    .prepare('SELECT id, code, name, type FROM chart_of_accounts ORDER BY code ASC')
    .all() as AccountInfo[]
  return new Map(rows.map((r) => [r.id, r]))
}

interface LineRow {
  entry_id: string
  ts_utc: number
  account_id: string
  debit: string
  credit: string
  currency_code: string
  fx_rate_locked: string
}

/** Every live line with from ≤ ts ≤ to (from = null → from the beginning). */
function linesInRange(db: Database.Database, from: number | null, to: number): LineRow[] {
  return db
    .prepare(
      `SELECT e.id AS entry_id, e.ts_utc, l.account_id, l.debit, l.credit, l.currency_code, l.fx_rate_locked
       FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
       WHERE e.deleted_at IS NULL AND e.ts_utc >= ? AND e.ts_utc <= ?
       ORDER BY e.ts_utc ASC, e.created_at ASC, l.rowid ASC`
    )
    .all(from ?? Number.MIN_SAFE_INTEGER, to) as LineRow[]
}

/** Base-currency debit − credit of one line. */
function netOf(l: LineRow): Decimal {
  return lineToBase(l.debit, l.currency_code, l.fx_rate_locked).minus(
    lineToBase(l.credit, l.currency_code, l.fx_rate_locked)
  )
}

/** Σ(debit − credit) per account id over [from, to]. */
function netByAccount(
  db: Database.Database,
  from: number | null,
  to: number
): Map<string, Decimal> {
  const out = new Map<string, Decimal>()
  for (const l of linesInRange(db, from, to)) {
    out.set(l.account_id, (out.get(l.account_id) ?? ZERO).plus(netOf(l)))
  }
  return out
}

function isDebitNormal(type: AccountType): boolean {
  return type === 'asset' || type === 'expense'
}

// ── Profit & loss ─────────────────────────────────────────────────────────

export type PlSectionKey = 'revenue' | 'salesReturns' | 'cogs' | 'expenses'

export interface PlRow {
  accountId: string
  code: string
  name: string
  amount: string
  compareAmount: string | null
}

export interface PlSection {
  key: PlSectionKey
  rows: PlRow[]
  subtotal: string
  compareSubtotal: string | null
}

export interface PlTotals {
  revenue: string
  salesReturns: string
  netRevenue: string
  cogs: string
  grossProfit: string
  expenses: string
  netProfit: string
}

export interface ProfitLossReport {
  baseCurrency: string
  from: number
  to: number
  compareFrom: number | null
  compareTo: number | null
  sections: PlSection[]
  totals: PlTotals
  compareTotals: PlTotals | null
}

const COGS_CODES = new Set<string>([SYSTEM_ACCOUNT_CODES.cogs])
const SALES_RETURNS_CODE: string = SYSTEM_ACCOUNT_CODES.salesReturns

/** Which P&L section an account belongs to (null = balance-sheet account). */
function plSectionOf(a: AccountInfo): PlSectionKey | null {
  if (a.type === 'revenue') return a.code === SALES_RETURNS_CODE ? 'salesReturns' : 'revenue'
  if (a.type === 'expense') return COGS_CODES.has(a.code) ? 'cogs' : 'expenses'
  return null
}

/** Signed P&L amount: revenue = credit − debit, returns / expenses = debit − credit. */
function plAmount(section: PlSectionKey, net: Decimal): Decimal {
  return section === 'revenue' ? net.neg() : net
}

function plSums(
  accounts: Map<string, AccountInfo>,
  nets: Map<string, Decimal>
): { perAccount: Map<string, Decimal>; perSection: Record<PlSectionKey, Decimal> } {
  const perAccount = new Map<string, Decimal>()
  const perSection: Record<PlSectionKey, Decimal> = {
    revenue: ZERO,
    salesReturns: ZERO,
    cogs: ZERO,
    expenses: ZERO,
  }
  for (const [id, net] of nets) {
    const a = accounts.get(id)
    if (!a) continue
    const section = plSectionOf(a)
    if (!section) continue
    const amt = plAmount(section, net)
    perAccount.set(id, amt)
    perSection[section] = perSection[section].plus(amt)
  }
  return { perAccount, perSection }
}

function plTotals(s: Record<PlSectionKey, Decimal>): PlTotals {
  const netRevenue = s.revenue.minus(s.salesReturns)
  const grossProfit = netRevenue.minus(s.cogs)
  return {
    revenue: money(s.revenue),
    salesReturns: money(s.salesReturns),
    netRevenue: money(netRevenue),
    cogs: money(s.cogs),
    grossProfit: money(grossProfit),
    expenses: money(s.expenses),
    netProfit: money(grossProfit.minus(s.expenses)),
  }
}

export function getProfitLoss(input: {
  from: number
  to: number
  compareFrom?: number | undefined
  compareTo?: number | undefined
}): ProfitLossReport {
  const db = getDb()
  const accounts = loadAccounts(db)
  const cur = plSums(accounts, netByAccount(db, input.from, input.to))
  const hasCompare = input.compareFrom !== undefined && input.compareTo !== undefined
  const cmp = hasCompare
    ? plSums(accounts, netByAccount(db, input.compareFrom as number, input.compareTo as number))
    : null

  const sectionKeys: PlSectionKey[] = ['revenue', 'salesReturns', 'cogs', 'expenses']
  const sections: PlSection[] = sectionKeys.map((key) => {
    const rows: PlRow[] = []
    for (const a of accounts.values()) {
      if (plSectionOf(a) !== key) continue
      const amount = cur.perAccount.get(a.id)
      const compare = cmp?.perAccount.get(a.id)
      if ((!amount || amount.isZero()) && (!compare || compare.isZero())) continue
      rows.push({
        accountId: a.id,
        code: a.code,
        name: a.name,
        amount: money(amount ?? ZERO),
        compareAmount: cmp ? money(compare ?? ZERO) : null,
      })
    }
    return {
      key,
      rows,
      subtotal: money(cur.perSection[key]),
      compareSubtotal: cmp ? money(cmp.perSection[key]) : null,
    }
  })

  return {
    baseCurrency: baseCurrency(db),
    from: input.from,
    to: input.to,
    compareFrom: hasCompare ? (input.compareFrom as number) : null,
    compareTo: hasCompare ? (input.compareTo as number) : null,
    sections,
    totals: plTotals(cur.perSection),
    compareTotals: cmp ? plTotals(cmp.perSection) : null,
  }
}

// ── Balance sheet ─────────────────────────────────────────────────────────

export type BsSectionKey = 'assets' | 'liabilities' | 'equity'

export interface BsRow {
  /** null for computed lines. */
  accountId: string | null
  code: string | null
  name: string
  amount: string
  /** Set on computed equity lines (renderer translates by this key). */
  computed: 'retainedEarnings' | 'currentYearEarnings' | null
}

export interface BsSection {
  key: BsSectionKey
  rows: BsRow[]
  subtotal: string
}

export interface BalanceSheetReport {
  baseCurrency: string
  asOf: number
  fiscalYearStart: number
  sections: BsSection[]
  retainedEarnings: string
  currentYearEarnings: string
  totalAssets: string
  totalLiabilities: string
  totalEquity: string
  totalLiabilitiesAndEquity: string
  /** totalAssets − totalLiabilitiesAndEquity (0 when balanced). */
  difference: string
  isBalanced: boolean
}

/** Local-time start of the fiscal year containing `tsUtc`. */
export function fiscalYearStart(tsUtc: number): number {
  const d = new Date(tsUtc * 1000)
  const month = effectiveRegion().fiscalYearStartMonth
  const year = d.getMonth() + 1 < month ? d.getFullYear() - 1 : d.getFullYear()
  return Math.floor(new Date(year, month - 1, 1).getTime() / 1000)
}

/** Σ P&L (revenue − returns − expenses) for a set of per-account nets. */
function earningsOf(accounts: Map<string, AccountInfo>, nets: Map<string, Decimal>): Decimal {
  let e = ZERO
  for (const [id, net] of nets) {
    const a = accounts.get(id)
    if (!a) continue
    // revenue (credit-normal) and expense (debit-normal): earnings = −net
    if (a.type === 'revenue' || a.type === 'expense') e = e.minus(net)
  }
  return e
}

export function getBalanceSheet(input: { asOf: number }): BalanceSheetReport {
  const db = getDb()
  const accounts = loadAccounts(db)
  const fyStart = fiscalYearStart(input.asOf)
  const nets = netByAccount(db, null, input.asOf)
  const priorNets = netByAccount(db, null, fyStart - 1)
  const retained = earningsOf(accounts, priorNets)
  const currentYear = earningsOf(accounts, nets).minus(retained)

  const sectionOf = (t: AccountType): BsSectionKey | null =>
    t === 'asset' ? 'assets' : t === 'liability' ? 'liabilities' : t === 'equity' ? 'equity' : null
  const rowsBy: Record<BsSectionKey, BsRow[]> = { assets: [], liabilities: [], equity: [] }
  const sums: Record<BsSectionKey, Decimal> = { assets: ZERO, liabilities: ZERO, equity: ZERO }
  for (const a of accounts.values()) {
    const key = sectionOf(a.type)
    if (!key) continue
    const net = nets.get(a.id) ?? ZERO
    if (net.isZero()) continue
    const amount = key === 'assets' ? net : net.neg()
    rowsBy[key].push({
      accountId: a.id,
      code: a.code,
      name: a.name,
      amount: money(amount),
      computed: null,
    })
    sums[key] = sums[key].plus(amount)
  }
  rowsBy.equity.push(
    {
      accountId: null,
      code: null,
      name: 'Laba Ditahan',
      amount: money(retained),
      computed: 'retainedEarnings',
    },
    {
      accountId: null,
      code: null,
      name: 'Laba Tahun Berjalan',
      amount: money(currentYear),
      computed: 'currentYearEarnings',
    }
  )
  sums.equity = sums.equity.plus(retained).plus(currentYear)
  const liabEq = sums.liabilities.plus(sums.equity)
  const diff = sums.assets.minus(liabEq)
  return {
    baseCurrency: baseCurrency(),
    asOf: input.asOf,
    fiscalYearStart: fyStart,
    sections: (['assets', 'liabilities', 'equity'] as const).map((key) => ({
      key,
      rows: rowsBy[key],
      subtotal: money(sums[key]),
    })),
    retainedEarnings: money(retained),
    currentYearEarnings: money(currentYear),
    totalAssets: money(sums.assets),
    totalLiabilities: money(sums.liabilities),
    totalEquity: money(sums.equity),
    totalLiabilitiesAndEquity: money(liabEq),
    difference: money(diff),
    isBalanced: diff.abs().lt('0.01'),
  }
}

// ── Cash flow (direct method) ─────────────────────────────────────────────

export type CashFlowCategory =
  | 'customerReceipts'
  | 'supplierPayments'
  | 'expenses'
  | 'capital'
  | 'other'

export const CASH_FLOW_CATEGORIES: readonly CashFlowCategory[] = [
  'customerReceipts',
  'supplierPayments',
  'expenses',
  'capital',
  'other',
]

export interface CashFlowReport {
  baseCurrency: string
  from: number
  to: number
  openingCash: string
  closingCash: string
  netChange: string
  categories: Array<{ key: CashFlowCategory; inflow: string; outflow: string; net: string }>
  accounts: Array<{
    accountId: string
    code: string
    name: string
    opening: string
    closing: string
  }>
  /** opening + net change === closing (always true for a balanced GL). */
  isReconciled: boolean
}

function categorize(refType: string | null, counterparts: AccountInfo[]): CashFlowCategory {
  const base = refType?.replace(/_void$/, '') ?? ''
  if (base === 'payment_received' || base === 'sales_credit_note') return 'customerReceipts'
  if (base === 'payment_made' || base === 'purchase_debit_note') return 'supplierPayments'
  const codes = new Set(counterparts.map((a) => a.code))
  if (codes.has(SYSTEM_ACCOUNT_CODES.ar) || counterparts.some((a) => a.type === 'revenue')) {
    return 'customerReceipts'
  }
  if (
    codes.has(SYSTEM_ACCOUNT_CODES.ap) ||
    codes.has(SYSTEM_ACCOUNT_CODES.inventory) ||
    codes.has(SYSTEM_ACCOUNT_CODES.ppnMasukan)
  ) {
    return 'supplierPayments'
  }
  if (counterparts.some((a) => a.type === 'equity')) return 'capital'
  if (counterparts.some((a) => a.type === 'expense')) return 'expenses'
  return 'other'
}

export function getCashFlow(input: { from: number; to: number }): CashFlowReport {
  const db = getDb()
  const accounts = loadAccounts(db)
  // Every registered cash / bank account (1100 Kas, 1110 Bank and any
  // added in Accounting › Cash & bank).
  const cashIdSet = new Set(cashAccountIds())
  const cashAccounts = [...accounts.values()].filter((a) => cashIdSet.has(a.id))
  const cashIds = new Set(cashAccounts.map((a) => a.id))

  const openingNets = netByAccount(db, null, input.from - 1)
  const closingNets = netByAccount(db, null, input.to)

  const lines = linesInRange(db, input.from, input.to)
  const byEntry = new Map<string, LineRow[]>()
  for (const l of lines) {
    const arr = byEntry.get(l.entry_id) ?? []
    arr.push(l)
    byEntry.set(l.entry_id, arr)
  }
  const refTypeStmt = db.prepare('SELECT ref_type FROM journal_entries WHERE id = ?')
  const inflow: Record<CashFlowCategory, Decimal> = {
    customerReceipts: ZERO,
    supplierPayments: ZERO,
    expenses: ZERO,
    capital: ZERO,
    other: ZERO,
  }
  const outflow = { ...inflow }
  for (const [entryId, entryLines] of byEntry) {
    let cashNet = ZERO
    const counterparts: AccountInfo[] = []
    for (const l of entryLines) {
      if (cashIds.has(l.account_id)) cashNet = cashNet.plus(netOf(l))
      else {
        const a = accounts.get(l.account_id)
        if (a) counterparts.push(a)
      }
    }
    if (cashNet.isZero()) continue // no cash effect (or cash ↔ bank transfer)
    const ref = refTypeStmt.get(entryId) as { ref_type: string | null } | undefined
    const cat = categorize(ref?.ref_type ?? null, counterparts)
    if (cashNet.gt(0)) inflow[cat] = inflow[cat].plus(cashNet)
    else outflow[cat] = outflow[cat].plus(cashNet.neg())
  }

  let opening = ZERO
  let closing = ZERO
  const accRows = cashAccounts.map((a) => {
    const o = openingNets.get(a.id) ?? ZERO
    const c = closingNets.get(a.id) ?? ZERO
    opening = opening.plus(o)
    closing = closing.plus(c)
    return { accountId: a.id, code: a.code, name: a.name, opening: money(o), closing: money(c) }
  })
  let netChange = ZERO
  const categories = CASH_FLOW_CATEGORIES.map((key) => {
    const net = inflow[key].minus(outflow[key])
    netChange = netChange.plus(net)
    return { key, inflow: money(inflow[key]), outflow: money(outflow[key]), net: money(net) }
  })
  return {
    baseCurrency: baseCurrency(db),
    from: input.from,
    to: input.to,
    openingCash: money(opening),
    closingCash: money(closing),
    netChange: money(netChange),
    categories,
    accounts: accRows,
    isReconciled: opening.plus(netChange).equals(closing),
  }
}

// ── General ledger ────────────────────────────────────────────────────────

export interface GeneralLedgerRow {
  journalEntryId: string
  lineId: string
  tsUtc: number
  memo: string
  debit: string
  credit: string
  /** Running balance in the account's NORMAL direction (see `normalSide`). */
  balance: string
  refType: string | null
  refId: string | null
  /** Canonical document to open (payments link to the invoice / bill). */
  linkType: string | null
  linkId: string | null
  documentNumber: string | null
}

export interface GeneralLedgerReport {
  baseCurrency: string
  account: { id: string; code: string; name: string; type: AccountType }
  /** 'debit' for asset / expense accounts, else 'credit'. Balances are positive on this side. */
  normalSide: 'debit' | 'credit'
  from: number
  to: number
  openingBalance: string
  totalDebit: string
  totalCredit: string
  closingBalance: string
  rows: GeneralLedgerRow[]
}

export class ReportAccountNotFoundError extends Error {
  constructor(readonly accountId: string) {
    super(`account_not_found: ${accountId}`)
    this.name = 'ReportAccountNotFoundError'
  }
}

export function getGeneralLedger(input: {
  accountId: string
  from: number
  to: number
}): GeneralLedgerReport {
  const db = getDb()
  const account = db
    .prepare('SELECT id, code, name, type FROM chart_of_accounts WHERE id = ?')
    .get(input.accountId) as AccountInfo | undefined
  if (!account) throw new ReportAccountNotFoundError(input.accountId)
  const sign = isDebitNormal(account.type) ? 1 : -1

  const opening = (
    db
      .prepare(
        `SELECT l.debit, l.credit, l.currency_code, l.fx_rate_locked
         FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
         WHERE l.account_id = ? AND e.deleted_at IS NULL AND e.ts_utc < ?`
      )
      .all(account.id, input.from) as LineRow[]
  ).reduce((acc, l) => acc.plus(netOf(l)), ZERO)

  const rows = db
    .prepare(
      `SELECT l.id AS line_id, e.id AS entry_id, e.ts_utc, e.memo, e.ref_type, e.ref_id,
              l.debit, l.credit, l.currency_code, l.fx_rate_locked
       FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
       WHERE l.account_id = ? AND e.deleted_at IS NULL AND e.ts_utc >= ? AND e.ts_utc <= ?
       ORDER BY e.ts_utc ASC, e.created_at ASC, l.rowid ASC`
    )
    .all(account.id, input.from, input.to) as Array<
    LineRow & {
      line_id: string
      memo: string
      ref_type: string | null
      ref_id: string | null
    }
  >

  const resolve = createDocumentResolver(db)
  let running = opening.mul(sign)
  let totalDebit = ZERO
  let totalCredit = ZERO
  const out: GeneralLedgerRow[] = rows.map((r) => {
    const debit = lineToBase(r.debit, r.currency_code, r.fx_rate_locked)
    const credit = lineToBase(r.credit, r.currency_code, r.fx_rate_locked)
    totalDebit = totalDebit.plus(debit)
    totalCredit = totalCredit.plus(credit)
    running = running.plus(debit.minus(credit).mul(sign))
    const link = resolve(r.ref_type, r.ref_id)
    return {
      journalEntryId: r.entry_id,
      lineId: r.line_id,
      tsUtc: r.ts_utc,
      memo: r.memo,
      debit: money(debit),
      credit: money(credit),
      balance: money(running),
      refType: r.ref_type,
      refId: r.ref_id,
      linkType: link.linkType,
      linkId: link.linkId,
      documentNumber: link.documentNumber,
    }
  })
  return {
    baseCurrency: baseCurrency(),
    account: { id: account.id, code: account.code, name: account.name, type: account.type },
    normalSide: sign === 1 ? 'debit' : 'credit',
    from: input.from,
    to: input.to,
    openingBalance: money(opening.mul(sign)),
    totalDebit: money(totalDebit),
    totalCredit: money(totalCredit),
    closingBalance: money(running),
    rows: out,
  }
}

// ── Dashboard summary ─────────────────────────────────────────────────────

export interface DashboardSeriesPoint {
  key: string
  from: number
  to: number
  /** Net revenue (revenue − sales returns). */
  revenue: string
  /** COGS + operating expenses. */
  expenses: string
  netProfit: string
}

export interface DashboardSummary {
  baseCurrency: string
  from: number
  to: number
  revenue: string
  salesReturns: string
  netRevenue: string
  cogs: string
  grossProfit: string
  operatingExpenses: string
  netProfit: string
  ar: AgingReport
  ap: AgingReport
  cash: { cash: string; bank: string; total: string }
  inventoryValue: string
  granularity: Granularity
  series: DashboardSeriesPoint[]
}

/** Σ qty × avg_cost over every stock level (current valuation, base currency). */
export function getInventoryValue(db: Database.Database = getDb()): string {
  let total = ZERO
  for (const r of db.prepare('SELECT qty, avg_cost FROM stock_levels').iterate() as Iterable<{
    qty: string
    avg_cost: string
  }>) {
    total = total.plus(toDecimal(r.qty).mul(toDecimal(r.avg_cost)))
  }
  return money(total)
}

export function getDashboardSummary(input: { from: number; to: number }): DashboardSummary {
  const db = getDb()
  const accounts = loadAccounts(db)
  const pl = getProfitLoss({ from: input.from, to: input.to })

  const granularity = autoGranularity(input.from, input.to)
  const buckets = enumerateBuckets(input.from, input.to, granularity)
  const rev = new Map<string, Decimal>()
  const exp = new Map<string, Decimal>()
  for (const l of linesInRange(db, input.from, input.to)) {
    const a = accounts.get(l.account_id)
    if (!a) continue
    const section = plSectionOf(a)
    if (!section) continue
    const k = bucketKey(l.ts_utc, granularity)
    const amt = plAmount(section, netOf(l))
    if (section === 'revenue') rev.set(k, (rev.get(k) ?? ZERO).plus(amt))
    else if (section === 'salesReturns') rev.set(k, (rev.get(k) ?? ZERO).minus(amt))
    else exp.set(k, (exp.get(k) ?? ZERO).plus(amt))
  }
  const series = buckets.map((b) => {
    const r = rev.get(b.key) ?? ZERO
    const e = exp.get(b.key) ?? ZERO
    return {
      key: b.key,
      from: b.from,
      to: b.to,
      revenue: money(r),
      expenses: money(e),
      netProfit: money(r.minus(e)),
    }
  })

  const balanceOf = (code: string): Decimal => {
    const a = [...accounts.values()].find((x) => x.code === code)
    if (!a) return ZERO
    return (
      db
        .prepare(
          `SELECT l.debit, l.credit, l.currency_code, l.fx_rate_locked
           FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
           WHERE l.account_id = ? AND e.deleted_at IS NULL AND e.ts_utc <= ?`
        )
        .all(a.id, input.to) as LineRow[]
    ).reduce((acc, l) => acc.plus(netOf(l)), ZERO)
  }
  // Every cash / bank account, split by kind (inactive ones hold no money).
  let cash = ZERO
  let bank = ZERO
  for (const a of listCashAccounts({ includeInactive: true })) {
    if (a.kind === 'cash') cash = cash.plus(balanceOf(a.code))
    else bank = bank.plus(balanceOf(a.code))
  }

  return {
    baseCurrency: baseCurrency(),
    from: input.from,
    to: input.to,
    revenue: pl.totals.revenue,
    salesReturns: pl.totals.salesReturns,
    netRevenue: pl.totals.netRevenue,
    cogs: pl.totals.cogs,
    grossProfit: pl.totals.grossProfit,
    operatingExpenses: pl.totals.expenses,
    netProfit: pl.totals.netProfit,
    ar: getARAgingsFromJournal({ asOf: input.to }),
    ap: getAPAgingsFromJournal({ asOf: input.to }),
    cash: { cash: money(cash), bank: money(bank), total: money(cash.plus(bank)) },
    inventoryValue: getInventoryValue(db),
    granularity,
    series,
  }
}
