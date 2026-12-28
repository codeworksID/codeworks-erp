/**
 * B2 — GL financial reports: profit & loss (with comparison), balance
 * sheet (isBalanced + computed earnings), direct cash flow, general
 * ledger (running balance + document links), dashboard summary and the
 * shared open-item / aging function.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  getBalanceSheet,
  getCashFlow,
  getDashboardSummary,
  getGeneralLedger,
  getProfitLoss,
} from '../src/main/accounting/reports'
import {
  getAccount,
  getARAgingsFromJournal,
  listOpenReceivables,
  postJournalEntry,
  seedChartOfAccounts,
} from '../src/main/accounting/service'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import { createItem, ensureDefaultWarehouse, receiveStock } from '../src/main/inventory/service'
import {
  handleReportsDashboardSummary,
  handleReportsGeneralLedger,
  handleReportsProfitLoss,
} from '../src/main/ipc/b2-handler'
import { createCustomer } from '../src/main/masters/service'
import { createInvoice, postInvoice, recordPayment } from '../src/main/sales/service'
import {
  reportsProfitLossRequestSchema,
  reportsProfitLossResponseSchema,
  validateIpcResponse,
} from '../src/shared/ipc'

const DAY = 86_400
// Mid-month timestamps (local) so bucket / fiscal-year math is unambiguous.
const T_JAN = Math.floor(new Date(2025, 0, 15, 12).getTime() / 1000)
const T_FEB = Math.floor(new Date(2025, 1, 15, 12).getTime() / 1000)
const T_MAR = Math.floor(new Date(2025, 2, 15, 12).getTime() / 1000)
const T_PREV_YEAR = Math.floor(new Date(2024, 5, 15, 12).getTime() / 1000)

function acct(code: string): string {
  const a = getAccount(code)
  if (!a) throw new Error(`missing account ${code}`)
  return a.id
}

function post(ts: number, memo: string, lines: Array<[string, string, string]>) {
  return postJournalEntry({
    tsUtc: ts,
    memo,
    postedByUserId: null,
    lines: lines.map(([code, debit, credit]) => ({
      accountId: acct(code),
      debit,
      credit,
      currencyCode: 'IDR',
    })),
  })
}

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
})

afterEach(() => {
  flushSync()
  resetAuditWriterForTests()
  closeDb()
})

function seedLedger() {
  // Prior year: capital 10M, revenue 1M cash (retained earnings 1M).
  post(T_PREV_YEAR, 'capital', [
    ['1110', '10000000', '0'],
    ['3100', '0', '10000000'],
  ])
  post(T_PREV_YEAR + DAY, 'old sale', [
    ['1100', '1000000', '0'],
    ['4100', '0', '1000000'],
  ])
  // Feb: credit sale 2M + PPN 220k, COGS 800k, return 100k, salary 300k.
  post(T_FEB, 'sale', [
    ['1200', '2220000', '0'],
    ['4100', '0', '2000000'],
    ['2200', '0', '220000'],
  ])
  post(T_FEB, 'cogs', [
    ['5100', '800000', '0'],
    ['1300', '0', '800000'],
  ])
  post(T_FEB + DAY, 'return', [
    ['4200', '100000', '0'],
    ['1200', '0', '100000'],
  ])
  post(T_FEB + 2 * DAY, 'salary', [
    ['5200', '300000', '0'],
    ['1100', '0', '300000'],
  ])
  // Jan (comparison period): revenue 500k cash.
  post(T_JAN, 'jan sale', [
    ['1100', '500000', '0'],
    ['4100', '0', '500000'],
  ])
}

describe('reports:profitLoss', () => {
  it('computes revenue − returns − COGS − expenses with subtotals and a comparison period', () => {
    seedLedger()
    const febFrom = Math.floor(new Date(2025, 1, 1).getTime() / 1000)
    const febTo = Math.floor(new Date(2025, 2, 1).getTime() / 1000) - 1
    const janFrom = Math.floor(new Date(2025, 0, 1).getTime() / 1000)
    const r = getProfitLoss({
      from: febFrom,
      to: febTo,
      compareFrom: janFrom,
      compareTo: febFrom - 1,
    })
    expect(r.totals).toEqual({
      revenue: '2000000.0000',
      salesReturns: '100000.0000',
      netRevenue: '1900000.0000',
      cogs: '800000.0000',
      grossProfit: '1100000.0000',
      expenses: '300000.0000',
      netProfit: '800000.0000',
    })
    expect(r.compareTotals?.netProfit).toBe('500000.0000')
    const revenue = r.sections.find((s) => s.key === 'revenue')
    expect(revenue?.rows).toEqual([
      expect.objectContaining({
        code: '4100',
        amount: '2000000.0000',
        compareAmount: '500000.0000',
      }),
    ])
    const expenses = r.sections.find((s) => s.key === 'expenses')
    expect(expenses?.rows.map((x) => x.code)).toEqual(['5200'])
    expect(expenses?.subtotal).toBe('300000.0000')
  })

  it('handler validates the response contract and the request schema rejects from > to', () => {
    seedLedger()
    const res = handleReportsProfitLoss({ from: T_FEB - DAY, to: T_FEB + 3 * DAY })
    expect(validateIpcResponse('reports:profitLoss', res).ok).toBe(true)
    expect(reportsProfitLossResponseSchema.safeParse(res).success).toBe(true)
    expect(reportsProfitLossRequestSchema.safeParse({ from: 10, to: 5 }).success).toBe(false)
    expect(
      reportsProfitLossRequestSchema.safeParse({ from: 1, to: 5, compareFrom: 1 }).success
    ).toBe(false)
  })
})

describe('reports:balanceSheet', () => {
  it('balances assets = liabilities + equity with retained + current-year earnings lines', () => {
    seedLedger()
    const r = getBalanceSheet({ asOf: T_MAR })
    expect(r.isBalanced).toBe(true)
    expect(r.difference).toBe('0.0000')
    // Prior-year P&L = 1M; current year = Jan 500k + Feb 800k.
    expect(r.retainedEarnings).toBe('1000000.0000')
    expect(r.currentYearEarnings).toBe('1300000.0000')
    expect(r.totalAssets).toBe(r.totalLiabilitiesAndEquity)
    const equity = r.sections.find((s) => s.key === 'equity')
    expect(equity?.rows.map((x) => x.computed)).toEqual([
      null,
      'retainedEarnings',
      'currentYearEarnings',
    ])
    const liab = r.sections.find((s) => s.key === 'liabilities')
    expect(liab?.rows).toEqual([expect.objectContaining({ code: '2200', amount: '220000.0000' })])
  })
})

describe('reports:cashFlow', () => {
  it('groups cash movements by category and reconciles opening + net = closing', () => {
    seedLedger()
    // Feb: customer pays 1M by bank, supplier paid 400k, cash→bank transfer (ignored).
    post(T_FEB + 3 * DAY, 'receipt', [
      ['1110', '1000000', '0'],
      ['1200', '0', '1000000'],
    ])
    post(T_FEB + 4 * DAY, 'supplier', [
      ['2100', '400000', '0'],
      ['1110', '0', '400000'],
    ])
    post(T_FEB + 5 * DAY, 'transfer', [
      ['1110', '200000', '0'],
      ['1100', '0', '200000'],
    ])
    const from = Math.floor(new Date(2025, 1, 1).getTime() / 1000)
    const to = Math.floor(new Date(2025, 2, 1).getTime() / 1000) - 1
    const r = getCashFlow({ from, to })
    const cat = Object.fromEntries(r.categories.map((c) => [c.key, c]))
    expect(cat.customerReceipts?.inflow).toBe('1000000.0000')
    expect(cat.supplierPayments?.outflow).toBe('400000.0000')
    expect(cat.expenses?.outflow).toBe('300000.0000')
    // Opening = 10M + 1M + 500k (Jan); net = 1M − 400k − 300k.
    expect(r.openingCash).toBe('11500000.0000')
    expect(r.netChange).toBe('300000.0000')
    expect(r.closingCash).toBe('11800000.0000')
    expect(r.isReconciled).toBe(true)
  })
})

describe('reports:generalLedger', () => {
  it('returns opening, running balance in the normal direction and document links', () => {
    getDb()
      .prepare(
        "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES ('fx', 'USD', 'IDR', '15800', 0, 'test')"
      )
      .run()
    ensureDefaultWarehouse()
    const c = createCustomer({ code: 'C-1', name: 'Toko A', createdByUserId: null })
    const item = createItem({ sku: 'X', name: 'X', defaultCost: '100', createdByUserId: null })
    receiveStock({
      itemId: item.id,
      warehouseId: ensureDefaultWarehouse().id,
      qty: '10',
      unitCost: '100',
      createdByUserId: null,
    })
    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      lines: [{ itemId: item.id, qty: '2', unitPrice: '1000', taxRate: '11' }],
      createdByUserId: null,
    })
    postInvoice({ invoiceId: inv.id, postedByUserId: null })
    const pay = recordPayment({
      customerId: c.id,
      invoiceId: inv.id,
      amount: '500',
      currencyCode: 'IDR',
      paidByUserId: null,
    })
    const now = Math.floor(Date.now() / 1000)
    const res = handleReportsGeneralLedger({
      accountId: acct('1200'),
      from: now - DAY,
      to: now + DAY,
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const r = res.report
    expect(r.normalSide).toBe('debit')
    expect(r.openingBalance).toBe('0.0000')
    expect(r.rows).toHaveLength(2)
    expect(r.rows[0]).toMatchObject({
      debit: '2220.0000',
      balance: '2220.0000',
      linkType: 'sales_invoice',
      linkId: inv.id,
      documentNumber: inv.documentNumber,
    })
    expect(r.rows[1]).toMatchObject({
      credit: '500.0000',
      balance: '1720.0000',
      refType: 'payment_received',
      refId: pay.id,
      linkType: 'sales_invoice',
      linkId: inv.id,
    })
    expect(r.closingBalance).toBe('1720.0000')

    // Revenue account is credit-normal: positive balance.
    const rev = getGeneralLedger({ accountId: acct('4100'), from: now - DAY, to: now + DAY })
    expect(rev.normalSide).toBe('credit')
    expect(rev.closingBalance).toBe('2000.0000')

    // Shared open-item function agrees with the aging.
    const open = listOpenReceivables(now + DAY)
    expect(open).toHaveLength(1)
    expect(open[0]?.open.toFixed(4)).toBe('1720.0000')
    expect(open[0]?.partyName).toBe('Toko A')
    expect(getARAgingsFromJournal({ asOf: now + DAY }).total).toBe('1720.0000')
  })

  it('unknown account → REPORTS_ACCOUNT_NOT_FOUND', () => {
    const res = handleReportsGeneralLedger({ accountId: 'nope', from: 0, to: 10 })
    expect(res).toMatchObject({ ok: false, code: 'REPORTS_ACCOUNT_NOT_FOUND' })
  })
})

describe('reports:dashboardSummary', () => {
  it('returns GL KPIs, cash, aging buckets with current and a bucketed revenue series', () => {
    seedLedger()
    const from = Math.floor(new Date(2025, 1, 1).getTime() / 1000)
    const to = Math.floor(new Date(2025, 2, 1).getTime() / 1000) - 1
    const s = getDashboardSummary({ from, to })
    expect(s.netRevenue).toBe('1900000.0000')
    expect(s.cogs).toBe('800000.0000')
    expect(s.grossProfit).toBe('1100000.0000')
    expect(s.operatingExpenses).toBe('300000.0000')
    expect(s.netProfit).toBe('800000.0000')
    expect(s.granularity).toBe('day')
    expect(s.series).toHaveLength(28)
    const feb15 = s.series.find((p) => p.key === '2025-02-15')
    expect(feb15?.revenue).toBe('2000000.0000')
    expect(feb15?.expenses).toBe('800000.0000')
    expect(s.cash.total).toBe('11200000.0000')
    expect(s.ar.buckets).toHaveProperty('current')
    const res = handleReportsDashboardSummary({ from, to })
    expect(validateIpcResponse('reports:dashboardSummary', res).ok).toBe(true)
    // Long ranges bucket by month.
    expect(getDashboardSummary({ from: T_PREV_YEAR, to: T_MAR }).granularity).toBe('month')
  })
})
