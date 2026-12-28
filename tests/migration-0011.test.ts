/**
 * Migration 0011 (Phase-1 UX overhaul schema) — applies additively on top of
 * a database that already holds data: no table rebuilds, issued_at_utc
 * backfilled, new tables/columns usable, CHECKs enforced.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'

const dirs: string[] = []

function partialMigrations(count: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'erp-mig-'))
  dirs.push(dir)
  cpSync(resolve('./drizzle'), dir, { recursive: true })
  const journalPath = join(dir, 'meta', '_journal.json')
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: unknown[] }
  journal.entries = journal.entries.slice(0, count)
  writeFileSync(journalPath, JSON.stringify(journal))
  return dir
}

afterEach(() => {
  closeDb()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('migration 0011', () => {
  it('is purely additive (no DROP / table rebuild statements)', () => {
    const journal = JSON.parse(readFileSync(resolve('./drizzle/meta/_journal.json'), 'utf8')) as {
      entries: Array<{ idx: number; tag: string }>
    }
    const entry = journal.entries.find((e) => e.idx === 11)
    expect(entry).toBeDefined()
    const sqlText = readFileSync(resolve(`./drizzle/${entry?.tag}.sql`), 'utf8')
    expect(sqlText).not.toMatch(/DROP TABLE|__new_|PRAGMA/i)
  })

  it('applies over existing data and backfills issued_at_utc', () => {
    closeDb()
    initDb(':memory:')
    const db = getDb()
    applyMigrations(db, partialMigrations(11))
    db.prepare("INSERT INTO currencies (code, name, symbol) VALUES ('IDR','Rupiah','Rp')").run()
    db.prepare(
      "INSERT INTO customers (id, code, name, default_currency) VALUES ('c1','C-1','Cust','IDR')"
    ).run()
    db.prepare(
      "INSERT INTO suppliers (id, code, name, default_currency) VALUES ('s1','S-1','Sup','IDR')"
    ).run()
    db.prepare(
      "INSERT INTO items (id, sku, name, default_cost) VALUES ('it1','SKU1','Item','5000')"
    ).run()
    db.prepare(
      `INSERT INTO sales_invoices (id, customer_id, currency_code, status, posted_at_utc, created_at, updated_at)
       VALUES ('i1','c1','IDR','posted',1700000500,1700000000,1700000000),
              ('i2','c1','IDR','draft',NULL,1700000100,1700000100)`
    ).run()
    db.prepare(
      `INSERT INTO vendor_bills (id, supplier_id, currency_code, status, created_at, updated_at)
       VALUES ('b1','s1','IDR','draft',1700000200,1700000200)`
    ).run()

    applyMigrations(db, resolve('./drizzle'))

    expect(
      db.prepare('SELECT id, issued_at_utc AS d FROM sales_invoices ORDER BY id').all()
    ).toEqual([
      { id: 'i1', d: 1700000500 },
      { id: 'i2', d: 1700000100 },
    ])
    expect(db.prepare('SELECT issued_at_utc AS d FROM vendor_bills').get()).toEqual({
      d: 1700000200,
    })
    expect(db.prepare('SELECT sell_price, min_qty FROM items').get()).toEqual({
      sell_price: '0',
      min_qty: null,
    })
    expect(db.prepare('SELECT payment_terms_days AS t FROM customers').get()).toEqual({ t: null })
    expect(db.prepare('SELECT COUNT(*) AS n FROM customers').get()).toEqual({ n: 1 })
  })

  it('creates the new Phase-1 tables with CHECK constraints', () => {
    closeDb()
    initDb(':memory:')
    const db = getDb()
    applyMigrations(db, resolve('./drizzle'))
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string
      }>
    ).map((r) => r.name)
    for (const t of [
      'sales_credit_notes',
      'sales_credit_note_lines',
      'purchase_debit_notes',
      'purchase_debit_note_lines',
      'stock_adjustments',
      'stock_adjustment_lines',
      'stock_transfers',
      'stock_transfer_lines',
      'recurring_invoices',
      'attachments',
    ]) {
      expect(tables).toContain(t)
    }
    db.prepare("INSERT INTO currencies (code, name, symbol) VALUES ('IDR','Rupiah','Rp')").run()
    db.prepare(
      "INSERT INTO customers (id, code, name, default_currency) VALUES ('c1','C-1','Cust','IDR')"
    ).run()
    expect(() =>
      db
        .prepare(
          "INSERT INTO sales_credit_notes (id, customer_id, currency_code, status) VALUES ('x','c1','IDR','bogus')"
        )
        .run()
    ).toThrow(/CHECK/)
    expect(() =>
      db
        .prepare(
          "INSERT INTO recurring_invoices (id, customer_id, currency_code, interval, next_run_date) VALUES ('r','c1','IDR','daily','2026-01-01')"
        )
        .run()
    ).toThrow(/CHECK/)
    const cols = (db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>).map(
      (c) => c.name
    )
    expect(cols).toEqual(expect.arrayContaining(['display_name', 'is_active']))
  })
})
