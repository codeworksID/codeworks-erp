/**
 * Migration 0010 (business-logic remediation) — verifies it applies on top
 * of a database that already holds customer data and that the hand-written
 * parts behave: document-number backfill, partial unique indexes that
 * ignore soft-deleted rows, and the append-only audit_log triggers.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'

const dirs: string[] = []

/** Copy ./drizzle and truncate its journal to the first `count` entries. */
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

describe('migration 0010', () => {
  it('applies over existing data, backfills document numbers, keeps FKs intact', () => {
    closeDb()
    initDb(':memory:')
    const db = getDb()
    applyMigrations(db, partialMigrations(10))
    db.prepare("INSERT INTO currencies (code, name, symbol) VALUES ('IDR','Rupiah','Rp')").run()
    db.prepare(
      "INSERT INTO customers (id, code, name, default_currency, created_at, updated_at) VALUES ('c1','C-1','Cust','IDR',1700000000,1700000000)"
    ).run()
    for (const [id, ts] of [
      ['i1', 1700000000],
      ['i2', 1700000100],
      ['i3', 1735700000],
    ] as const) {
      db.prepare(
        `INSERT INTO sales_invoices (id, customer_id, currency_code, status, created_at, updated_at)
         VALUES (?, 'c1', 'IDR', 'draft', ?, ?)`
      ).run(id, ts, ts)
    }

    applyMigrations(db, resolve('./drizzle'))

    const rows = db
      .prepare('SELECT id, document_number FROM sales_invoices ORDER BY id')
      .all() as Array<{ id: string; document_number: string }>
    expect(rows.map((r) => r.document_number)).toEqual([
      'CDW/INV-001/2023',
      'CDW/INV-002/2023',
      'CDW/INV-001/2025',
    ])
    // Customer row survived (no table rebuild) and is still referenced.
    expect(db.prepare('SELECT COUNT(*) AS n FROM customers').get()).toEqual({ n: 1 })
  })

  it('partial unique indexes ignore soft-deleted rows; audit_log is append-only', () => {
    closeDb()
    initDb(':memory:')
    const db = getDb()
    applyMigrations(db, resolve('./drizzle'))
    db.prepare("INSERT INTO currencies (code, name, symbol) VALUES ('IDR','Rupiah','Rp')").run()
    db.prepare(
      "INSERT INTO customers (id, code, name, default_currency, deleted_at) VALUES ('a','DUP','A','IDR', 1700000000)"
    ).run()
    db.prepare(
      "INSERT INTO customers (id, code, name, default_currency) VALUES ('b','DUP','B','IDR')"
    ).run()
    expect(() =>
      db
        .prepare(
          "INSERT INTO customers (id, code, name, default_currency) VALUES ('c','DUP','C','IDR')"
        )
        .run()
    ).toThrow(/UNIQUE/)

    db.prepare(
      "INSERT INTO audit_log (id, entity, entity_id, action, ts_utc) VALUES ('x','e','1','create',1)"
    ).run()
    expect(() => db.prepare('DELETE FROM audit_log').run()).toThrow(/append-only/)
    expect(() => db.prepare("UPDATE audit_log SET entity = 'z'").run()).toThrow(/append-only/)
  })
})
