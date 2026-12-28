/**
 * Boot upgrade of the region (plan global-ready, design D2 "ensureRegion").
 *
 * Contract pinned here:
 *   `ensureRegion(db: Database.Database, now: number): void`, exported from
 *   `src/main/region/service.ts`; `now` is epoch SECONDS and is written to
 *   settings.updated_at and tax_codes.created_at / updated_at.
 *
 * Covered, on a migrated in-memory database with currencies and the chart
 * of accounts seeded (as `src/main/index.ts` does before calling it):
 *   - no users → nothing is written (fresh install stays unconfigured);
 *   - one user → company.region = the ID region JSON, the 5 ID preset tax
 *     codes in preset order, default sales / purchase code settings
 *     pointing at PPN11, tax.rounding = 'down', no audit row;
 *   - a second call changes nothing;
 *   - an existing region is never overwritten and gets no tax codes;
 *   - a region-less database that already has tax codes gets the region
 *     only (codes, default settings and rounding untouched).
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { seedChartOfAccounts } from '../src/main/accounting/service'
import { flushSync } from '../src/main/audit/writer'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import { ensureRegion } from '../src/main/region/service'

const NOW = 1_780_000_000
const ID_REGION =
  '{"country":"ID","baseCurrency":"IDR","timezone":"Asia/Jakarta","fiscalYearStartMonth":1}'
const GB_REGION =
  '{"country":"GB","baseCurrency":"GBP","timezone":"Europe/London","fiscalYearStartMonth":4}'

const db = () => getDb()

function addUser(): void {
  db()
    .prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, 'admin')")
    .run('user-1', 'owner', 'x')
}

function settings(): Array<{ key: string; value: string | null; updated_at: number }> {
  return db().prepare('SELECT key, value, updated_at FROM settings ORDER BY key').all() as Array<{
    key: string
    value: string | null
    updated_at: number
  }>
}

interface TaxRow {
  id: string
  code: string
  name: string
  rate: string
  kind: string
  is_withholding: number
  output_account_code: string | null
  input_account_code: string | null
  is_active: number
  created_at: number
  updated_at: number
}

function taxCodes(): TaxRow[] {
  return db().prepare('SELECT * FROM tax_codes ORDER BY rowid').all() as TaxRow[]
}

function auditCount(): number {
  flushSync()
  return (db().prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }).n
}

describe('ensureRegion (boot upgrade)', () => {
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

  it('writes nothing on a fresh install with no users', () => {
    ensureRegion(db(), NOW)
    expect(settings()).toEqual([])
    expect(taxCodes()).toEqual([])
    expect(auditCount()).toBe(0)
  })

  it('gives an existing database the ID region, the ID tax codes and their defaults', () => {
    addUser()
    ensureRegion(db(), NOW)

    const codes = taxCodes()
    const row = (
      code: string,
      name: string,
      rate: string,
      kind: string,
      withholding: number,
      output: string | null,
      input: string | null
    ) => ({
      code,
      name,
      rate,
      kind,
      is_withholding: withholding,
      output_account_code: output,
      input_account_code: input,
      is_active: 1,
      created_at: NOW,
      updated_at: NOW,
    })
    expect(codes.map(({ id: _id, ...rest }) => rest)).toEqual([
      row('PPN11', 'PPN 11%', '11', 'both', 0, '2200', '1400'),
      row('PPN12', 'PPN 12%', '12', 'both', 0, '2200', '1400'),
      row('PPN0', 'PPN 0%', '0', 'both', 0, '2200', '1400'),
      row('PPH23', 'PPh 23 2%', '2', 'sales', 1, null, '1420'),
      row('PPH42', 'PPh 4(2)', '0', 'sales', 1, null, '5810'),
    ])
    for (const c of codes) expect(c.id.length, c.code).toBeGreaterThan(0)
    expect(new Set(codes.map((c) => c.id)).size).toBe(5)
    const ppn11 = codes.find((c) => c.code === 'PPN11')?.id

    expect(settings()).toEqual([
      { key: 'company.region', value: ID_REGION, updated_at: NOW },
      { key: 'tax.default_purchase_code', value: ppn11, updated_at: NOW },
      { key: 'tax.default_sales_code', value: ppn11, updated_at: NOW },
      { key: 'tax.rounding', value: 'down', updated_at: NOW },
    ])
    expect(auditCount()).toBe(0)
  })

  it('is a no-op the second time', () => {
    addUser()
    ensureRegion(db(), NOW)
    const firstSettings = settings()
    const firstCodes = taxCodes()
    ensureRegion(db(), NOW + 3600)
    expect(settings()).toEqual(firstSettings)
    expect(taxCodes()).toEqual(firstCodes)
    expect(auditCount()).toBe(0)
  })

  it('never overwrites an existing region', () => {
    addUser()
    db()
      .prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run('company.region', GB_REGION, 100)
    ensureRegion(db(), NOW)
    expect(settings()).toEqual([{ key: 'company.region', value: GB_REGION, updated_at: 100 }])
    expect(taxCodes()).toEqual([])
    expect(auditCount()).toBe(0)
  })

  it('leaves existing tax codes alone and only writes the region', () => {
    addUser()
    db()
      .prepare(
        `INSERT INTO tax_codes (id, code, name, rate, kind, is_withholding,
           output_account_code, input_account_code, is_active, created_at, updated_at)
         VALUES ('tc-1', 'MINE', 'Mine 5%', '5', 'both', 0, '2200', '1400', 1, 50, 50)`
      )
      .run()
    ensureRegion(db(), NOW)
    expect(settings()).toEqual([{ key: 'company.region', value: ID_REGION, updated_at: NOW }])
    expect(taxCodes()).toEqual([
      {
        id: 'tc-1',
        code: 'MINE',
        name: 'Mine 5%',
        rate: '5',
        kind: 'both',
        is_withholding: 0,
        output_account_code: '2200',
        input_account_code: '1400',
        is_active: 1,
        created_at: 50,
        updated_at: 50,
      },
    ])
  })
})
