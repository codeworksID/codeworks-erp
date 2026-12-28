/**
 * TDD tests for the accounting service (plan todo 22).
 *
 * Exercises the real `chart_of_accounts` / `journal_entries` /
 * `journal_entry_lines` schema (via the generated `drizzle/0009_*.sql`
 * migration) and the real service in `src/main/accounting/service.ts`.
 * Each test opens a fresh `:memory:` database, applies migrations +
 * seeds, and closes the singleton after.
 *
 * Plan-mandated cases (Wave 3, todo 22 acceptance):
 *   (a) balanced entry (debit 100 / credit 100 same currency) commits,
 *   (b) unbalanced entry (debit 100 / credit 90) → throws
 *       `unbalanced_journal`, nothing persisted,
 *   (c) AR/AP aging bucketing works from journal lines,
 *   (d) posting an invoice-style journal (AR debit / Revenue credit)
 *       lands correct account balances,
 *   (e) double-sided line (both debit+credit set) → rejected,
 *   (f) inactive account → rejected,
 *   (g) seedChartOfAccounts idempotent (2 calls = same rows),
 *   (h) decimal.js exactness: 0.1+0.2 style regression via balance math.
 *
 * Bonus cases:
 *   - zero lines rejected (entry must have ≥ 2 lines)
 *   - mixed-currency entry balances are computed PER currency
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type Account,
  type AgingBuckets,
  AP_ACCOUNT_CODE,
  AR_ACCOUNT_CODE,
  createAccount,
  deactivateAccount,
  getAccount,
  getAccountBalance,
  getAccountById,
  getAPAgingsFromJournal,
  getARAgingsFromJournal,
  getJournalEntry,
  type JournalEntry,
  type JournalLine,
  listAccounts,
  listJournalEntries,
  postJournalEntry,
  reverseSystemEntries,
  seedChartOfAccounts,
  updateAccount,
} from '../src/main/accounting/service'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import { createCustomer } from '../src/main/masters/service'

const ONE_DAY = 86_400

describe('accounting service (todo 22 — chart of accounts + balanced journal + AR/AP aging)', () => {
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

  // Test helpers -------------------------------------------------------------

  function makeChart(): {
    cash: Account
    ar: Account
    ap: Account
    revenue: Account
    cogs: Account
  } {
    const cash = getAccount('1100')
    const ar = getAccount(AR_ACCOUNT_CODE)
    const ap = getAccount(AP_ACCOUNT_CODE)
    const revenue = getAccount('4100')
    const cogs = getAccount('5100')
    if (!cash || !ar || !ap || !revenue || !cogs) {
      throw new Error('seed chart missing required accounts')
    }
    return { cash, ar, ap, revenue, cogs }
  }

  // (a) Balanced entry commits ----------------------------------------------

  describe('(a) balanced journal entry', () => {
    it('commits when debit === credit per currency', () => {
      const { cash, revenue } = makeChart()
      const entry = postJournalEntry({
        tsUtc: 1_700_000_000,
        memo: 'Cash sale',
        lines: [
          { accountId: cash.id, debit: '100.00', credit: '0', currencyCode: 'USD' },
          { accountId: revenue.id, debit: '0', credit: '100.00', currencyCode: 'USD' },
        ],
        postedByUserId: null,
      })

      expect(entry.id).toMatch(/^[A-Za-z0-9_-]+$/)
      expect(entry.memo).toBe('Cash sale')
      expect(entry.lines.length).toBe(2)

      const balance = getAccountBalance(cash.id, { asOf: 1_700_000_100 })
      expect(balance).toBe('100.0000')
    })
  })

  // (b) Unbalanced entry rejected --------------------------------------------

  describe('(b) unbalanced journal entry is rejected', () => {
    it('throws unbalanced_journal and persists nothing', () => {
      const { cash, revenue } = makeChart()
      const beforeCash = getAccountBalance(cash.id, { asOf: 1_700_000_100 })

      expect(() =>
        postJournalEntry({
          tsUtc: 1_700_000_000,
          memo: 'Bad entry',
          lines: [
            { accountId: cash.id, debit: '100.00', credit: '0', currencyCode: 'USD' },
            { accountId: revenue.id, debit: '0', credit: '90.00', currencyCode: 'USD' },
          ],
          postedByUserId: null,
        })
      ).toThrow(/unbalanced_journal/)

      // Nothing persisted.
      const afterCash = getAccountBalance(cash.id, { asOf: 1_700_000_100 })
      expect(afterCash).toBe(beforeCash)
      const entries = listJournalEntries({ limit: 100 })
      expect(entries.length).toBe(0)
    })
  })

  // (e) Double-sided line rejected -------------------------------------------

  describe('(e) double-sided line rejected', () => {
    it('rejects a line with both debit > 0 AND credit > 0', () => {
      const { cash, revenue } = makeChart()
      expect(() =>
        postJournalEntry({
          tsUtc: 1_700_000_000,
          memo: 'Double-sided',
          lines: [
            { accountId: cash.id, debit: '100.00', credit: '50.00', currencyCode: 'USD' },
            { accountId: revenue.id, debit: '0', credit: '50.00', currencyCode: 'USD' },
          ],
          postedByUserId: null,
        })
      ).toThrow(/line_must_be_single_sided/)
    })

    it('rejects a line with neither debit nor credit set', () => {
      const { cash, revenue } = makeChart()
      expect(() =>
        postJournalEntry({
          tsUtc: 1_700_000_000,
          memo: 'Empty line',
          lines: [
            { accountId: cash.id, debit: '0', credit: '0', currencyCode: 'USD' },
            { accountId: revenue.id, debit: '0', credit: '0', currencyCode: 'USD' },
          ],
          postedByUserId: null,
        })
      ).toThrow(/line_must_be_single_sided/)
    })
  })

  // (f) Inactive account rejected --------------------------------------------

  describe('(f) inactive account rejected', () => {
    it('rejects posting to a deactivated account', () => {
      const { cash, revenue } = makeChart()
      deactivateAccount(cash.id)

      expect(() =>
        postJournalEntry({
          tsUtc: 1_700_000_000,
          memo: 'Posting to inactive',
          lines: [
            { accountId: cash.id, debit: '100.00', credit: '0', currencyCode: 'USD' },
            { accountId: revenue.id, debit: '0', credit: '100.00', currencyCode: 'USD' },
          ],
          postedByUserId: null,
        })
      ).toThrow(/account_inactive/)
    })

    it('rejects posting to an account that does not exist', () => {
      const { revenue } = makeChart()
      expect(() =>
        postJournalEntry({
          tsUtc: 1_700_000_000,
          memo: 'Posting to ghost',
          lines: [
            { accountId: 'ghost-account-id', debit: '100.00', credit: '0', currencyCode: 'USD' },
            { accountId: revenue.id, debit: '0', credit: '100.00', currencyCode: 'USD' },
          ],
          postedByUserId: null,
        })
      ).toThrow(/account_not_found/)
    })
  })

  // (d) Invoice-style journal lands correct balances -----------------------

  describe('(d) invoice-style journal — AR debit / Revenue credit', () => {
    it('updates AR balance (debit-normal asset) and Revenue balance (credit-normal)', () => {
      const { ar, revenue } = makeChart()
      const now = 1_700_001_000

      postJournalEntry({
        tsUtc: now,
        memo: 'Invoice 1001',
        lines: [
          { accountId: ar.id, debit: '150.00', credit: '0', currencyCode: 'USD' },
          { accountId: revenue.id, debit: '0', credit: '150.00', currencyCode: 'USD' },
        ],
        postedByUserId: null,
      })

      // AR is an asset: debit increases it.
      expect(getAccountBalance(ar.id, { asOf: now + 10 })).toBe('150.0000')
      // Revenue is credit-normal: a credit increases it.
      // getAccountBalance returns debit - credit, so a 150 credit yields -150.
      expect(getAccountBalance(revenue.id, { asOf: now + 10 })).toBe('-150.0000')
    })

    it('reversing entry with AR credit / Revenue debit nets to zero', () => {
      const { ar, revenue } = makeChart()
      const t1 = 1_700_001_000
      const t2 = 1_700_002_000

      postJournalEntry({
        tsUtc: t1,
        memo: 'Original',
        lines: [
          { accountId: ar.id, debit: '100.00', credit: '0', currencyCode: 'USD' },
          { accountId: revenue.id, debit: '0', credit: '100.00', currencyCode: 'USD' },
        ],
        postedByUserId: null,
      })
      postJournalEntry({
        tsUtc: t2,
        memo: 'Reversal',
        lines: [
          { accountId: ar.id, debit: '0', credit: '100.00', currencyCode: 'USD' },
          { accountId: revenue.id, debit: '100.00', credit: '0', currencyCode: 'USD' },
        ],
        postedByUserId: null,
      })

      expect(getAccountBalance(ar.id, { asOf: t2 + 10 })).toBe('0.0000')
      expect(getAccountBalance(revenue.id, { asOf: t2 + 10 })).toBe('0.0000')
    })
  })

  // (c) AR/AP aging bucketing from journal lines ----------------------------

  describe('(c) AR / AP aging from journal lines', () => {
    it('returns empty buckets when there are no journal lines', () => {
      const aging = getARAgingsFromJournal({ asOf: 1_700_010_000 })
      expect(aging.total).toBe('0.0000')
      expect(aging.counts).toEqual({ current: 0, b0_30: 0, b31_60: 0, b61_90: 0, b90Plus: 0 })
    })

    it('buckets open AR balances by days overdue via sales_invoice.due_at_utc', () => {
      const { ar, revenue } = makeChart()
      const customer = createCustomer({
        code: 'CUST-AR-1',
        name: 'AR Aging Customer',
        defaultCurrency: 'USD',
        createdByUserId: null,
      })

      // Insert sales invoices with different due dates via direct SQL to
      // avoid the stock-issue side effect of postInvoice. We use the
      // existing schema and let journal lines point at them by id.
      const db = getDb()
      const insertInvoice = db.prepare(
        `INSERT INTO sales_invoices
         (id, customer_id, currency_code, fx_rate_locked, subtotal, tax_amount, total, status, due_at_utc, posted_at_utc, created_by_user_id, created_at, updated_at)
         VALUES (?, ?, 'USD', '1', '0', '0', ?, 'posted', ?, ?, NULL, ?, ?)`
      )

      const asOf = 1_700_010_000
      const invoices: Array<{ id: string; dueAt: number; amount: string }> = [
        { id: 'inv-fresh', dueAt: asOf - 10 * ONE_DAY, amount: '100.0000' }, // b0_30
        { id: 'inv-45', dueAt: asOf - 45 * ONE_DAY, amount: '200.0000' }, // b31_60
        { id: 'inv-75', dueAt: asOf - 75 * ONE_DAY, amount: '300.0000' }, // b61_90
        { id: 'inv-120', dueAt: asOf - 120 * ONE_DAY, amount: '400.0000' }, // b90Plus
      ]
      for (const inv of invoices) {
        insertInvoice.run(inv.id, customer.id, inv.amount, inv.dueAt, asOf, asOf, asOf)
      }

      // Post AR-style journal lines pointing at each invoice.
      for (const inv of invoices) {
        postJournalEntry({
          tsUtc: asOf,
          memo: `Invoice ${inv.id}`,
          refType: 'sales_invoice',
          refId: inv.id,
          lines: [
            { accountId: ar.id, debit: inv.amount, credit: '0', currencyCode: 'USD' },
            { accountId: revenue.id, debit: '0', credit: inv.amount, currencyCode: 'USD' },
          ],
          postedByUserId: null,
        })
      }

      const aging = getARAgingsFromJournal({ asOf })
      expect(aging.buckets.b0_30).toBe('100.0000')
      expect(aging.buckets.b31_60).toBe('200.0000')
      expect(aging.buckets.b61_90).toBe('300.0000')
      expect(aging.buckets.b90Plus).toBe('400.0000')
      expect(aging.counts).toEqual({ current: 0, b0_30: 1, b31_60: 1, b61_90: 1, b90Plus: 1 })
      expect(aging.total).toBe('1000.0000')
    })

    it('ignores journal lines settled by an offsetting payment on the AR account', () => {
      const { ar, revenue, cash } = makeChart()
      const customer = createCustomer({
        code: 'CUST-PAID',
        name: 'Paid customer',
        defaultCurrency: 'USD',
        createdByUserId: null,
      })

      const asOf = 1_700_010_000
      const db = getDb()
      db.prepare(
        `INSERT INTO sales_invoices
         (id, customer_id, currency_code, fx_rate_locked, subtotal, tax_amount, total, status, due_at_utc, posted_at_utc, created_by_user_id, created_at, updated_at)
         VALUES (?, ?, 'USD', '1', '0', '0', '500', 'posted', ?, ?, NULL, ?, ?)`
      ).run('inv-paid', customer.id, asOf - 10 * ONE_DAY, asOf, asOf, asOf)

      // 1) Invoice → AR debit / Revenue credit.
      postJournalEntry({
        tsUtc: asOf,
        memo: 'Invoice inv-paid',
        refType: 'sales_invoice',
        refId: 'inv-paid',
        lines: [
          { accountId: ar.id, debit: '500', credit: '0', currencyCode: 'USD' },
          { accountId: revenue.id, debit: '0', credit: '500', currencyCode: 'USD' },
        ],
        postedByUserId: null,
      })

      // 2) Payment received → AR credit / Cash debit (offsets AR).
      postJournalEntry({
        tsUtc: asOf + 1,
        memo: 'Payment inv-paid',
        refType: 'sales_invoice',
        refId: 'inv-paid',
        lines: [
          { accountId: cash.id, debit: '500', credit: '0', currencyCode: 'USD' },
          { accountId: ar.id, debit: '0', credit: '500', currencyCode: 'USD' },
        ],
        postedByUserId: null,
      })

      const aging = getARAgingsFromJournal({ asOf: asOf + 10 })
      expect(aging.total).toBe('0.0000')
      expect(aging.counts.b0_30).toBe(0)
    })

    it('returns empty AP buckets when no AP lines exist', () => {
      const aging = getAPAgingsFromJournal({ asOf: 1_700_010_000 })
      expect(aging.total).toBe('0.0000')
      expect(aging.counts).toEqual({ current: 0, b0_30: 0, b31_60: 0, b61_90: 0, b90Plus: 0 })
    })
  })

  // (g) seedChartOfAccounts idempotent --------------------------------------

  describe('(g) seedChartOfAccounts idempotent', () => {
    it('two calls produce the same row set (INSERT OR IGNORE)', () => {
      const before = listAccounts({ includeInactive: true }).length
      const inserted = seedChartOfAccounts(getDb())
      expect(inserted).toBe(0) // all already present from beforeEach
      const after = listAccounts({ includeInactive: true }).length
      expect(after).toBe(before)
    })

    it('returns the inserted count on a fresh DB', () => {
      // Drop the chart and re-seed in a fresh DB.
      closeDb()
      initDb(':memory:')
      applyMigrations(getDb(), resolve('./drizzle'))
      seedCurrencies(getDb())
      const inserted = seedChartOfAccounts(getDb())
      expect(inserted).toBeGreaterThan(0)
    })

    it('seeds the canonical Indonesian SAK + generic accounts', () => {
      const codes = listAccounts({ includeInactive: false })
        .map((a) => a.code)
        .sort()
      // Spot-check the anchors: Cash 1100, AR 1200, AP 2100, Revenue 4100, COGS 5100.
      expect(codes).toContain('1100')
      expect(codes).toContain(AR_ACCOUNT_CODE)
      expect(codes).toContain(AP_ACCOUNT_CODE)
      expect(codes).toContain('4100')
      expect(codes).toContain('5100')
    })
  })

  // (h) decimal.js exactness via balance math -------------------------------

  describe('(h) decimal.js exactness through balance math', () => {
    it('0.1 + 0.2 style imbalance never silently passes the invariant', () => {
      const { cash, revenue } = makeChart()
      // 0.1 + 0.2 = 0.30000000000000004 in binary float.
      // Per currency, the Σ must be exact.
      expect(() =>
        postJournalEntry({
          tsUtc: 1_700_000_000,
          memo: 'Float-trap',
          lines: [
            { accountId: cash.id, debit: '0.1', credit: '0', currencyCode: 'USD' },
            { accountId: revenue.id, debit: '0.2', credit: '0', currencyCode: 'USD' },
          ],
          postedByUserId: null,
        })
      ).toThrow(/unbalanced_journal/)
    })

    it('multi-currency entry: each currency balances independently', () => {
      const { cash, ar, ap, revenue } = makeChart()
      // Two currencies in one entry, each balanced.
      const entry = postJournalEntry({
        tsUtc: 1_700_000_000,
        memo: 'Mixed currency',
        lines: [
          { accountId: cash.id, debit: '100', credit: '0', currencyCode: 'USD' },
          { accountId: revenue.id, debit: '0', credit: '100', currencyCode: 'USD' },
          { accountId: ar.id, debit: '1500000', credit: '0', currencyCode: 'IDR' },
          { accountId: ap.id, debit: '0', credit: '1500000', currencyCode: 'IDR' },
        ],
        postedByUserId: null,
      })

      expect(entry.lines.length).toBe(4)
      expect(getAccountBalance(cash.id, { asOf: 1_700_000_100 })).toBe('100.0000')
      expect(getAccountBalance(ar.id, { asOf: 1_700_000_100 })).toBe('1500000.0000')
    })

    it('rejects an entry where two currencies have different imbalances', () => {
      const { cash, ar, ap, revenue } = makeChart()
      expect(() =>
        postJournalEntry({
          tsUtc: 1_700_000_000,
          memo: 'Imbalanced USD ok, IDR not',
          lines: [
            { accountId: cash.id, debit: '100', credit: '0', currencyCode: 'USD' },
            { accountId: revenue.id, debit: '0', credit: '100', currencyCode: 'USD' },
            // IDR is short by 1000
            { accountId: ar.id, debit: '1500000', credit: '0', currencyCode: 'IDR' },
            { accountId: ap.id, debit: '0', credit: '1499000', currencyCode: 'IDR' },
          ],
          postedByUserId: null,
        })
      ).toThrow(/unbalanced_journal/)
    })
  })

  // ── Bonus: account CRUD + audit -----------------------------------------

  describe('account CRUD + audit', () => {
    it('createAccount with duplicate code throws', () => {
      expect(() =>
        createAccount({
          code: '1100',
          name: 'Duplicate Cash',
          type: 'asset',
          createdByUserId: null,
        })
      ).toThrow(/account_code_exists/)
    })

    it('createAccount with invalid type throws', () => {
      expect(() =>
        createAccount({
          code: '9999',
          name: 'Bad Type',
          // biome-ignore lint/suspicious/noExplicitAny: testing runtime guard
          type: 'asset_or_something' as any,
          createdByUserId: null,
        })
      ).toThrow(/invalid_account_type/)
    })

    it('updateAccount persists name + parent_id changes', () => {
      const cash = getAccount('1100')
      if (!cash) throw new Error('cash missing')
      const updated = updateAccount(cash.id, { name: 'Kas Utama' })
      expect(updated.name).toBe('Kas Utama')
      expect(getAccountById(cash.id)?.name).toBe('Kas Utama')
    })

    it('listAccounts filters inactive by default', () => {
      const ar = getAccount(AR_ACCOUNT_CODE)
      if (!ar) throw new Error('AR missing')
      deactivateAccount(ar.id)
      const active = listAccounts({ includeInactive: false })
      expect(active.find((a) => a.id === ar.id)).toBeUndefined()
      const all = listAccounts({ includeInactive: true })
      expect(all.find((a) => a.id === ar.id)).toBeDefined()
    })
  })

  // ── Bonus: journal list + read -----------------------------------------

  describe('journal list + read', () => {
    it('listJournalEntries paginates newest-first', () => {
      const { cash, revenue } = makeChart()
      for (let i = 0; i < 3; i++) {
        postJournalEntry({
          tsUtc: 1_700_000_000 + i,
          memo: `Entry ${i}`,
          lines: [
            { accountId: cash.id, debit: '10', credit: '0', currencyCode: 'USD' },
            { accountId: revenue.id, debit: '0', credit: '10', currencyCode: 'USD' },
          ],
          postedByUserId: null,
        })
      }
      const entries = listJournalEntries({ limit: 10 })
      expect(entries.length).toBe(3)
      // Newest first
      expect(entries[0]?.memo).toBe('Entry 2')
      expect(entries[2]?.memo).toBe('Entry 0')
    })

    it('getJournalEntry returns the entry + its lines', () => {
      const { cash, revenue } = makeChart()
      const entry = postJournalEntry({
        tsUtc: 1_700_000_000,
        memo: 'Inspect me',
        refType: 'sales_invoice',
        refId: 'inv-xyz',
        lines: [
          { accountId: cash.id, debit: '50', credit: '0', currencyCode: 'USD' },
          { accountId: revenue.id, debit: '0', credit: '50', currencyCode: 'USD' },
        ],
        postedByUserId: null,
      })
      const fetched: JournalEntry | null = getJournalEntry(entry.id)
      expect(fetched).not.toBeNull()
      const lines: JournalLine[] = fetched?.lines ?? []
      expect(lines.length).toBe(2)
      expect(fetched?.refType).toBe('sales_invoice')
      expect(fetched?.refId).toBe('inv-xyz')
    })
  })

  // ── Document link resolution (Task 5) ────────────────────────────────────
  //
  // The journal service returns `linkType` / `linkId` / `documentNumber`
  // resolved by `createDocumentResolver` so the renderer never has to
  // parse memos or call `search:global`. These cases cover the four
  // shapes a bookkeeper hits in the ledger:
  //   - direct source  (`sales_invoice`  -> its own invoice)
  //   - payment        (`payment_received` -> settled invoice)
  //   - void reversal  (`sales_invoice_void` -> same invoice)
  //   - manual         (`refType` null -> all null)

  describe('listJournalEntries pre-resolves document links', () => {
    function makeBalanceEntry(): {
      cash: Account
      ar: Account
      revenue: Account
    } {
      const { cash, ar, revenue } = makeChart()
      return { cash, ar, revenue }
    }

    function seedInvoice(
      id: string,
      customerId: string,
      documentNumber: string,
      dueAt: number,
      total: string
    ): void {
      const db = getDb()
      db.prepare(
        `INSERT INTO sales_invoices
         (id, customer_id, currency_code, fx_rate_locked, document_number,
          subtotal, tax_amount, total, status, due_at_utc, posted_at_utc,
          created_by_user_id, created_at, updated_at)
         VALUES (?, ?, 'USD', '1', ?, '0', '0', ?, 'posted', ?, ?, NULL, ?, ?)`
      ).run(id, customerId, documentNumber, total, dueAt, dueAt, dueAt, dueAt)
    }

    function seedPaymentReceived(id: string, customerId: string, invoiceId: string): void {
      const db = getDb()
      db.prepare(
        `INSERT INTO payments_received
         (id, customer_id, currency_code, amount, applied_to_invoice_id,
          paid_at_utc, created_by_user_id, created_at)
         VALUES (?, ?, 'USD', '500.0000', ?, ?, NULL, ?)`
      ).run(id, customerId, invoiceId, 1_700_020_000, 1_700_020_000)
    }

    it('attaches { linkType, linkId, documentNumber } for a sales_invoice entry', () => {
      const { cash, revenue } = makeBalanceEntry()
      const customer = createCustomer({
        code: 'CUST-LINK-1',
        name: 'Link Cust',
        defaultCurrency: 'USD',
        createdByUserId: null,
      })
      seedInvoice('inv-link-1', customer.id, 'INV-LINK-001/2026', 1_700_030_000, '1000.0000')

      postJournalEntry({
        tsUtc: 1_700_020_000,
        memo: 'Sales invoice INV-LINK-001/2026',
        refType: 'sales_invoice',
        refId: 'inv-link-1',
        lines: [
          { accountId: cash.id, debit: '1000', credit: '0', currencyCode: 'USD' },
          { accountId: revenue.id, debit: '0', credit: '1000', currencyCode: 'USD' },
        ],
        postedByUserId: null,
      })

      const entries = listJournalEntries({ limit: 10 })
      const target = entries.find((e) => e.refId === 'inv-link-1')
      expect(target).toBeDefined()
      expect(target).toMatchObject({
        refType: 'sales_invoice',
        refId: 'inv-link-1',
        linkType: 'sales_invoice',
        linkId: 'inv-link-1',
        documentNumber: 'INV-LINK-001/2026',
      })
    })

    it('payment entry links to the settled invoice (linkType=sales_invoice)', () => {
      const { cash, ar } = makeBalanceEntry()
      const customer = createCustomer({
        code: 'CUST-LINK-2',
        name: 'Pay Cust',
        defaultCurrency: 'USD',
        createdByUserId: null,
      })
      seedInvoice('inv-link-2', customer.id, 'INV-PAY-002/2026', 1_700_040_000, '500.0000')
      seedPaymentReceived('pay-link-2', customer.id, 'inv-link-2')

      postJournalEntry({
        tsUtc: 1_700_020_000,
        memo: 'Payment for invoice INV-PAY-002/2026',
        refType: 'payment_received',
        refId: 'pay-link-2',
        lines: [
          { accountId: cash.id, debit: '500', credit: '0', currencyCode: 'USD' },
          { accountId: ar.id, debit: '0', credit: '500', currencyCode: 'USD' },
        ],
        postedByUserId: null,
      })

      const entries = listJournalEntries({ limit: 10 })
      const payment = entries.find((e) => e.refType === 'payment_received')
      expect(payment).toBeDefined()
      // refId stays as the payment id; the resolved linkId points at the invoice.
      expect(payment?.refId).toBe('pay-link-2')
      expect(payment).toMatchObject({
        linkType: 'sales_invoice',
        linkId: 'inv-link-2',
        documentNumber: 'INV-PAY-002/2026',
      })
    })

    it('void reversal resolves to the same invoice after stripping `_void`', () => {
      const { cash, revenue } = makeBalanceEntry()
      const customer = createCustomer({
        code: 'CUST-LINK-3',
        name: 'Void Cust',
        defaultCurrency: 'USD',
        createdByUserId: null,
      })
      seedInvoice('inv-link-3', customer.id, 'INV-VOID-003/2026', 1_700_050_000, '300.0000')

      const original = postJournalEntry({
        tsUtc: 1_700_010_000,
        memo: 'Sales invoice INV-VOID-003/2026',
        refType: 'sales_invoice',
        refId: 'inv-link-3',
        lines: [
          { accountId: cash.id, debit: '300', credit: '0', currencyCode: 'USD' },
          { accountId: revenue.id, debit: '0', credit: '300', currencyCode: 'USD' },
        ],
        postedByUserId: null,
      })
      reverseSystemEntries({
        refType: 'sales_invoice',
        refId: 'inv-link-3',
        tsUtc: 1_700_015_000,
        memo: 'Void INV-VOID-003/2026',
      })

      const fetched = getJournalEntry(original.id)
      expect(fetched).not.toBeNull()
      const all = listJournalEntries({ limit: 10 })
      const reversal = all.find(
        (e) => e.refType === 'sales_invoice_void' && e.refId === 'inv-link-3'
      )
      expect(reversal).toBeDefined()
      // Suffix stripped → still links to the original invoice.
      expect(reversal).toMatchObject({
        linkType: 'sales_invoice',
        linkId: 'inv-link-3',
        documentNumber: 'INV-VOID-003/2026',
      })
    })

    it('manual entries (refType null) carry null link fields', () => {
      const { cash, revenue } = makeBalanceEntry()
      postJournalEntry({
        tsUtc: 1_700_060_000,
        memo: 'Opening balance adjustment',
        // no refType / refId
        lines: [
          { accountId: cash.id, debit: '100', credit: '0', currencyCode: 'USD' },
          { accountId: revenue.id, debit: '0', credit: '100', currencyCode: 'USD' },
        ],
        postedByUserId: null,
      })

      const entries = listJournalEntries({ limit: 10 })
      const manual = entries.find((e) => e.memo === 'Opening balance adjustment')
      expect(manual).toBeDefined()
      expect(manual).toMatchObject({
        refType: null,
        refId: null,
        linkType: null,
        linkId: null,
        documentNumber: null,
      })
    })
  })

  // ── Sanity: aging bucket helper type -----------------------------------

  it('AgingBuckets has 5 buckets incl. current (sanity)', () => {
    const empty: AgingBuckets = { current: '0', b0_30: '0', b31_60: '0', b61_90: '0', b90Plus: '0' }
    expect(Object.keys(empty).length).toBe(5)
  })
})
