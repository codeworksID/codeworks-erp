/**
 * Cash & bank accounts and bank reconciliation.
 *
 * Covered:
 *   - 1100 Kas / 1110 Bank are registered; a new bank account gets the
 *     next 11xx code, payments can go into it, and the cash flow report
 *     and dashboard count it; an unknown code is refused;
 *   - an account holding money cannot be deactivated;
 *   - statement import skips duplicates; auto-match pairs rows with the
 *     single same-amount ledger line within the window; a manual match
 *     must have the same amount;
 *   - a voided payment and its reversal stay out of the book lines;
 *   - a bank fee booked from the statement posts and is matched;
 *   - the reconciliation summary; every module channel is routed and
 *     `bank:` needs only a signed-in user.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getCashFlow } from '../src/main/accounting/reports'
import { requireSystemAccount, seedChartOfAccounts } from '../src/main/accounting/service'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { policyFor } from '../src/main/auth/ipc-policy'
import {
  autoMatch,
  createCashAccount,
  importStatement,
  listBookLines,
  listCashAccounts,
  listStatementLines,
  matchStatementLine,
  reconciliationSummary,
  recordFromStatement,
  updateCashAccount,
} from '../src/main/bank/service'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import { createItem, ensureDefaultWarehouse } from '../src/main/inventory/service'
import { routedModuleChannels } from '../src/main/ipc/modules-dispatch'
import { createCustomer } from '../src/main/masters/service'
import { createInvoice, postInvoice, recordPayment, voidPayment } from '../src/main/sales/service'
import { moduleChannels } from '../src/shared/ipc-modules'

const DAY = 86_400
const T0 = Math.floor(Date.UTC(2026, 9, 10, 5) / 1000)

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
  ensureDefaultWarehouse()
})

afterEach(() => {
  flushSync()
  resetAuditWriterForTests()
  closeDb()
})

/** A posted service invoice of `amount` for a fresh customer. */
function postedInvoice(code: string, amount: string) {
  const svc = createItem({
    sku: `JASA-${code}`,
    name: 'Jasa',
    itemType: 'service',
    createdByUserId: null,
  })
  const c = createCustomer({ code, name: `PT ${code}`, createdByUserId: null })
  const inv = createInvoice({
    customerId: c.id,
    currencyCode: 'IDR',
    issuedAtUtc: T0 - DAY,
    lines: [{ itemId: svc.id, qty: '1', unitPrice: amount, taxRate: '0' }],
    createdByUserId: null,
  })
  postInvoice({ invoiceId: inv.id, postedByUserId: null })
  return { customerId: c.id, invoiceId: inv.id }
}

describe('cash & bank accounts', () => {
  it('a new bank account takes payments and shows in cash flow', () => {
    expect(listCashAccounts().map((a) => [a.code, a.kind])).toEqual([
      ['1100', 'cash'],
      ['1110', 'bank'],
    ])
    const mandiri = createCashAccount({
      name: 'Bank Mandiri',
      kind: 'bank',
      bankName: 'Mandiri',
      accountNumber: '123-000-456',
    })
    expect(mandiri.code).toBe('1101')

    const { customerId, invoiceId } = postedInvoice('C1', '750000')
    recordPayment({
      customerId,
      invoiceId,
      amount: '750000',
      currencyCode: 'IDR',
      paidAtUtc: T0,
      cashAccountCode: '1101',
      paidByUserId: null,
    })
    expect(listCashAccounts().find((a) => a.code === '1101')?.balance).toBe('750000.0000')
    expect(() =>
      recordPayment({
        customerId,
        invoiceId,
        amount: '1',
        currencyCode: 'IDR',
        cashAccountCode: '1999',
        paidByUserId: null,
      })
    ).toThrow(/invalid_cash_account/)

    const flow = getCashFlow({ from: T0 - 5 * DAY, to: T0 + DAY })
    expect(flow.accounts.map((a) => a.code)).toContain('1101')
    expect(flow.closingCash).toBe('750000.0000')

    expect(() => updateCashAccount({ accountId: mandiri.accountId, isActive: false })).toThrow(
      /cash_account_has_balance/
    )
  })
})

describe('bank reconciliation', () => {
  it('imports, auto-matches, books a fee and summarises', () => {
    const bank = requireSystemAccount('1110')
    const a = postedInvoice('C2', '500000')
    const b = postedInvoice('C3', '300000')
    const pay = (x: typeof a, amount: string, at: number) =>
      recordPayment({
        customerId: x.customerId,
        invoiceId: x.invoiceId,
        amount,
        currencyCode: 'IDR',
        paidAtUtc: at,
        cashAccountCode: '1110',
        paidByUserId: null,
      })
    pay(a, '500000', T0)
    pay(b, '300000', T0 + DAY)
    // A payment entered twice by mistake, then voided: out of the book lines.
    const dup = pay(postedInvoice('C5', '1000'), '1000', T0)
    voidPayment({ paymentId: dup.id, voidedByUserId: null })
    expect(listBookLines({ accountId: bank }).map((l) => l.amount)).toEqual([
      '500000.0000',
      '300000.0000',
    ])

    const rows = [
      { date: T0 + DAY, description: 'TRF PT C2', amount: '500000' },
      { date: T0 + 2 * DAY, description: 'TRF PT C3', amount: '300000' },
      { date: T0 + 3 * DAY, description: 'BIAYA ADM', amount: '-15000' },
    ]
    expect(importStatement({ accountId: bank, rows })).toMatchObject({ imported: 3, duplicates: 0 })
    expect(importStatement({ accountId: bank, rows })).toMatchObject({ imported: 0, duplicates: 3 })

    expect(autoMatch(bank)).toEqual({ matched: 2 })
    const lines = listStatementLines({ accountId: bank })
    const fee = lines.find((l) => l.description === 'BIAYA ADM')
    expect(fee?.journalLineId).toBeNull()

    // A manual match needs the same amount.
    const free = postedInvoice('C4', '42000')
    pay(free, '42000', T0)
    const book42 = listBookLines({ accountId: bank }).find((l) => l.amount === '42000.0000')
    expect(() =>
      matchStatementLine({
        statementLineId: fee?.id ?? '',
        journalLineId: book42?.journalLineId ?? '',
      })
    ).toThrow(/amounts_differ/)

    recordFromStatement({
      statementLineId: fee?.id ?? '',
      counterAccountId: requireSystemAccount('5900'),
    })
    expect(listStatementLines({ accountId: bank }).every((l) => l.journalLineId !== null)).toBe(
      true
    )

    const s = reconciliationSummary({ accountId: bank, asOf: T0 + 10 * DAY })
    // Ledger: 500k + 300k + 42k − 15k fee. The 42k receipt is not on the statement yet.
    expect(s.bookBalance).toBe('827000.0000')
    expect(s.unmatchedBook).toEqual({ count: 1, total: '42000.0000' })
    expect(s.unmatchedStatement).toEqual({ count: 0, total: '0.0000' })
    expect(s.expectedStatementBalance).toBe('785000.0000')
  })

  it('every module channel is routed; bank: needs only a signed-in user', () => {
    expect(routedModuleChannels().sort()).toEqual(Object.keys(moduleChannels).sort())
    expect(policyFor('bank:autoMatch')).toBe('authenticated')
    expect(policyFor('cashAccounts:list')).toBe('authenticated')
  })
})
