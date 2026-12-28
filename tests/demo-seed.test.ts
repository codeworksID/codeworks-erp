/**
 * The dev demo dataset seeds through the real services: every module has
 * data, the books balance, aging spreads over the buckets, and a second
 * run is a no-op.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getTrialBalance, seedChartOfAccounts } from '../src/main/accounting/service'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { isDemoSeeded, seedDemoData } from '../src/main/db/demo-seed'
import { seedCurrencies } from '../src/main/db/seed'
import { getAPAgings } from '../src/main/purchasing/service'
import { getARAgings } from '../src/main/sales/service'

function count(sql: string): number {
  return (getDb().prepare(sql).get() as { n: number }).n
}

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
})

afterEach(() => {
  closeDb()
})

describe('dev demo seed', () => {
  it('fills every module and keeps the books balanced', () => {
    const result = seedDemoData(getDb(), null)
    expect(result.seeded).toBe(true)

    expect(count('SELECT COUNT(*) n FROM suppliers')).toBe(6)
    expect(count('SELECT COUNT(*) n FROM customers')).toBe(8)
    expect(count('SELECT COUNT(*) n FROM items')).toBe(12)
    expect(count('SELECT COUNT(*) n FROM purchase_orders')).toBe(20)
    expect(count("SELECT COUNT(*) n FROM vendor_bills WHERE status IN ('posted','paid')")).toBe(15)
    expect(count('SELECT COUNT(*) n FROM sales_quotes WHERE deleted_at IS NULL')).toBe(11)
    expect(count('SELECT COUNT(*) n FROM sales_orders')).toBe(18)
    expect(count("SELECT COUNT(*) n FROM sales_invoices WHERE status = 'paid'")).toBeGreaterThan(15)
    expect(count("SELECT COUNT(*) n FROM sales_invoices WHERE status = 'draft'")).toBe(1)
    expect(count("SELECT COUNT(*) n FROM sales_invoices WHERE status = 'void'")).toBe(1)
    expect(count("SELECT COUNT(*) n FROM sales_invoices WHERE currency_code = 'USD'")).toBe(3)
    expect(count('SELECT COUNT(*) n FROM payments_received')).toBeGreaterThan(15)
    expect(count('SELECT COUNT(*) n FROM payments_made')).toBeGreaterThan(8)
    expect(count('SELECT COUNT(*) n FROM fx_rates')).toBe(4)
    // Every document has a number from the sequences.
    expect(count('SELECT COUNT(*) n FROM sales_invoices WHERE document_number IS NULL')).toBe(0)

    // History spans ~6 months (dashboard trends).
    const oldest = getDb().prepare('SELECT MIN(posted_at_utc) t FROM sales_invoices').get() as {
      t: number
    }
    expect(Date.now() / 1000 - oldest.t).toBeGreaterThan(170 * 86_400)

    // No negative stock anywhere.
    expect(count('SELECT COUNT(*) n FROM stock_levels WHERE CAST(qty AS REAL) < 0')).toBe(0)

    const tb = getTrialBalance({})
    expect(tb.isBalanced).toBe(true)

    // Receivables spread over the aging buckets; payables open too.
    const ar = getARAgings({})
    expect(Number(ar.buckets.current)).toBeGreaterThan(0)
    expect(Number(ar.buckets.b0_30)).toBeGreaterThan(0)
    expect(Number(ar.buckets.b31_60)).toBeGreaterThan(0)
    expect(Number(ar.buckets.b61_90)).toBeGreaterThan(0)
    expect(Number(ar.buckets.b90Plus)).toBeGreaterThan(0)
    expect(Number(getAPAgings({}).total)).toBeGreaterThan(0)

    // AR in the ledger equals the aging report.
    const arAccount = tb.rows.find((r) => r.code === '1200')
    expect(arAccount?.balance).toBe(ar.total)
  })

  it('includes the v2 features: returns, opname, transfer, recurring, prices, terms, company', () => {
    seedDemoData(getDb(), null)
    expect(count("SELECT COUNT(*) n FROM sales_credit_notes WHERE status = 'posted'")).toBe(1)
    expect(count("SELECT COUNT(*) n FROM purchase_debit_notes WHERE status = 'posted'")).toBe(1)
    expect(count("SELECT COUNT(*) n FROM stock_adjustments WHERE status = 'posted'")).toBe(1)
    expect(count("SELECT COUNT(*) n FROM stock_transfers WHERE status = 'posted'")).toBe(1)
    expect(count("SELECT COUNT(*) n FROM stock_transfers WHERE status = 'draft'")).toBe(1)
    expect(count('SELECT COUNT(*) n FROM sales_quotes WHERE deleted_at IS NOT NULL')).toBe(1)
    expect(
      count(
        "SELECT COUNT(*) n FROM purchase_orders WHERE status = 'draft' AND issued_at_utc < created_at - 86400"
      )
    ).toBe(1)
    expect(count('SELECT COUNT(*) n FROM warehouses')).toBe(2)
    expect(count('SELECT COUNT(*) n FROM recurring_invoices WHERE is_active = 1')).toBe(1)
    expect(count("SELECT COUNT(*) n FROM items WHERE sell_price = '0'")).toBe(0)
    expect(count('SELECT COUNT(*) n FROM customers WHERE payment_terms_days IS NULL')).toBe(0)
    const company = getDb()
      .prepare("SELECT value FROM settings WHERE key = 'company.profile'")
      .get() as { value: string } | undefined
    expect(company?.value).toContain('PT CodeWorks Demo Nusantara')
    expect(getTrialBalance({}).isBalanced).toBe(true)
  })

  it('upgrades a v1-seeded database with only the v2 extras', () => {
    seedDemoData(getDb(), null)
    // Simulate a database seeded by the previous version.
    getDb().exec('DELETE FROM recurring_invoices')
    getDb().prepare("UPDATE settings SET value = '1' WHERE key = 'dev.demo_seed_version'").run()
    const invoices = count('SELECT COUNT(*) n FROM sales_invoices')
    expect(seedDemoData(getDb(), null).seeded).toBe(true)
    expect(count('SELECT COUNT(*) n FROM sales_invoices')).toBe(invoices)
    expect(count('SELECT COUNT(*) n FROM recurring_invoices')).toBe(1)
    expect(isDemoSeeded(getDb())).toBe(true)
  })

  it('upgrades a v2-seeded database with only the v3 extras', () => {
    seedDemoData(getDb(), null)
    getDb().exec(
      "DELETE FROM stock_transfer_lines WHERE transfer_id IN (SELECT id FROM stock_transfers WHERE status = 'draft')"
    )
    getDb().exec("DELETE FROM stock_transfers WHERE status = 'draft'")
    getDb().prepare("UPDATE settings SET value = '2' WHERE key = 'dev.demo_seed_version'").run()
    const pos = count('SELECT COUNT(*) n FROM purchase_orders')
    expect(seedDemoData(getDb(), null).seeded).toBe(true)
    expect(count("SELECT COUNT(*) n FROM stock_transfers WHERE status = 'draft'")).toBe(1)
    // Back-dated PO and deleted quote already existed — not duplicated.
    expect(count('SELECT COUNT(*) n FROM purchase_orders')).toBe(pos)
    expect(count('SELECT COUNT(*) n FROM sales_quotes WHERE deleted_at IS NOT NULL')).toBe(1)
    expect(isDemoSeeded(getDb())).toBe(true)
  })

  it('runs once: a second call is a no-op', () => {
    seedDemoData(getDb(), null)
    expect(isDemoSeeded(getDb())).toBe(true)
    const invoices = count('SELECT COUNT(*) n FROM sales_invoices')
    expect(seedDemoData(getDb(), null).seeded).toBe(false)
    expect(count('SELECT COUNT(*) n FROM sales_invoices')).toBe(invoices)
  })

  it('restores the real clock even though it pins Date.now while seeding', () => {
    const before = Date.now()
    seedDemoData(getDb(), null)
    expect(Date.now()).toBeGreaterThanOrEqual(before)
  })
})
