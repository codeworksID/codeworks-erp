/**
 * Migration 0012 (Task 4: restorable deleted sales quotes & sales orders) —
 * applies additively on top of a database that already holds data: no
 * table rebuilds, no data loss, the new `deleted_at` columns and their
 * indexes are usable and default to NULL for pre-existing rows.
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

describe('migration 0012', () => {
  it('is purely additive (no DROP / table rebuild statements)', () => {
    const journal = JSON.parse(readFileSync(resolve('./drizzle/meta/_journal.json'), 'utf8')) as {
      entries: Array<{ idx: number; tag: string }>
    }
    const entry = journal.entries.find((e) => e.idx === 12)
    expect(entry).toBeDefined()
    const sqlText = readFileSync(resolve(`./drizzle/${entry?.tag}.sql`), 'utf8')
    expect(sqlText).not.toMatch(/DROP TABLE|__new_|PRAGMA/i)
    // Only ALTER TABLE ... ADD COLUMN and CREATE INDEX statements.
    for (const statement of sqlText.split('--> statement-breakpoint')) {
      const trimmed = statement.trim()
      if (trimmed.length === 0) continue
      expect(trimmed).toMatch(
        /^(ALTER TABLE `sales_(quotes|orders)` ADD `deleted_at` integer;|CREATE INDEX `sales_(quotes|orders)_deleted_at_idx`)/
      )
    }
  })

  it('adds deleted_at + index over existing rows without touching them', () => {
    closeDb()
    initDb(':memory:')
    const db = getDb()
    applyMigrations(db, partialMigrations(12))

    db.prepare("INSERT INTO currencies (code, name, symbol) VALUES ('IDR','Rupiah','Rp')").run()
    db.prepare(
      "INSERT INTO customers (id, code, name, default_currency) VALUES ('c1','C-1','Cust','IDR')"
    ).run()
    db.prepare(
      "INSERT INTO sales_quotes (id, customer_id, currency_code, status, created_at, updated_at) VALUES ('sq-1','c1','IDR','draft',1700000000,1700000000)"
    ).run()
    db.prepare(
      "INSERT INTO sales_orders (id, customer_id, currency_code, status, created_at, updated_at) VALUES ('so-1','c1','IDR','draft',1700000000,1700000000)"
    ).run()

    applyMigrations(db, resolve('./drizzle'))

    const quoteCols = (
      db.prepare('PRAGMA table_info(sales_quotes)').all() as Array<{ name: string }>
    ).map((c) => c.name)
    expect(quoteCols).toContain('deleted_at')
    const orderCols = (
      db.prepare('PRAGMA table_info(sales_orders)').all() as Array<{ name: string }>
    ).map((c) => c.name)
    expect(orderCols).toContain('deleted_at')

    const indexes = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{
        name: string
      }>
    ).map((i) => i.name)
    expect(indexes).toContain('sales_quotes_deleted_at_idx')
    expect(indexes).toContain('sales_orders_deleted_at_idx')

    // No data loss; the new column defaults to NULL for pre-existing rows
    // and a soft-delete round-trip works through the additive schema.
    expect(db.prepare('SELECT id, deleted_at AS d FROM sales_quotes').all()).toEqual([
      { id: 'sq-1', d: null },
    ])
    expect(db.prepare('SELECT id, deleted_at AS d FROM sales_orders').all()).toEqual([
      { id: 'so-1', d: null },
    ])

    db.prepare('UPDATE sales_quotes SET deleted_at = 1700000999 WHERE id = ?').run('sq-1')
    db.prepare('UPDATE sales_orders SET deleted_at = 1700000999 WHERE id = ?').run('so-1')
    expect(db.prepare('SELECT id FROM sales_quotes WHERE deleted_at IS NOT NULL').all()).toEqual([
      { id: 'sq-1' },
    ])
    expect(db.prepare('SELECT id FROM sales_orders WHERE deleted_at IS NOT NULL').all()).toEqual([
      { id: 'so-1' },
    ])
  })
})
