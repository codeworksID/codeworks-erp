/**
 * Fixed assets: register, monthly straight-line depreciation,
 * disposal with gain / loss.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closePeriod, seedChartOfAccounts } from '../src/main/accounting/service'
import {
  createAsset,
  disposeAsset,
  getAsset,
  periodEndUtc,
  runDepreciation,
} from '../src/main/assets/service'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { policyFor } from '../src/main/auth/ipc-policy'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'

const at = (y: number, m: number, d: number) => Math.floor(Date.UTC(y, m - 1, d, 5) / 1000)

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

/** Balance (debit − credit) of an account code over all entries. */
function balance(code: string): string {
  const row = getDb()
    .prepare(
      `SELECT SUM(CAST(l.debit AS REAL) - CAST(l.credit AS REAL)) AS b
       FROM journal_entry_lines l JOIN chart_of_accounts a ON a.id = l.account_id
       JOIN journal_entries e ON e.id = l.journal_entry_id
       WHERE a.code = ? AND e.deleted_at IS NULL`
    )
    .get(code) as { b: number | null }
  return (row.b ?? 0).toFixed(2)
}

describe('fixed assets', () => {
  it('books the purchase and depreciates monthly, the last month absorbing rounding', () => {
    const laptop = createAsset({
      name: 'Laptop',
      acquiredAt: at(2026, 1, 15),
      cost: '10000000',
      salvageValue: '1000000',
      usefulLifeMonths: 7,
      fundingAccountCode: '1110',
    })
    expect(laptop.code).toBe('FA-0001')
    expect(laptop.monthlyAmount).toBe('1285714.2900')
    expect(balance('1600')).toBe('10000000.00')
    expect(balance('1110')).toBe('-10000000.00')

    // Starts the month after acquisition (Feb); through Apr = 3 months.
    expect(runDepreciation({ through: '2026-04' })).toEqual({ posted: 3, assets: 1 })
    expect(runDepreciation({ through: '2026-04' })).toEqual({ posted: 0, assets: 0 })
    // Through the end of life: 7 months total, exactly cost − salvage.
    runDepreciation({ through: '2027-12' })
    const done = getAsset(laptop.id)
    expect(done.schedule.map((r) => r.period)).toEqual([
      '2026-02',
      '2026-03',
      '2026-04',
      '2026-05',
      '2026-06',
      '2026-07',
      '2026-08',
    ])
    expect(done.schedule.at(-1)?.amount).toBe('1285714.2600')
    expect(done.accumulated).toBe('9000000.0000')
    expect(done.bookValue).toBe('1000000.0000')
    expect(balance('5950')).toBe('9000000.00')
    expect(balance('1690')).toBe('-9000000.00')
    // Posted on the last day of the month.
    const ts = getDb()
      .prepare("SELECT ts_utc FROM journal_entries WHERE memo LIKE '%2026-02'")
      .get() as { ts_utc: number }
    expect(ts.ts_utc).toBe(periodEndUtc('2026-02'))
  })

  it('a closed period stops the whole run', () => {
    createAsset({
      name: 'Meja',
      acquiredAt: at(2026, 1, 10),
      cost: '1200000',
      usefulLifeMonths: 12,
    })
    closePeriod({ throughDate: '2026-03-31' })
    expect(() => runDepreciation({ through: '2026-05' })).toThrow(/period_closed/)
    expect(balance('5950')).toBe('0.00')
  })

  it('disposal depreciates to the month before and posts the gain or loss', () => {
    const van = createAsset({
      name: 'Mobil box',
      acquiredAt: at(2026, 1, 5),
      cost: '120000000',
      usefulLifeMonths: 60,
      fundingAccountCode: '3100',
    })
    const sold = disposeAsset({
      id: van.id,
      disposedAt: at(2026, 7, 20),
      proceeds: '115000000',
      cashAccountCode: '1110',
    })
    // Feb–Jun = 5 months × 2,000,000.
    expect(sold.status).toBe('disposed')
    expect(sold.accumulated).toBe('10000000.0000')
    // 115m + 10m accumulated − 120m cost = 5m gain.
    expect(balance('4300')).toBe('-5000000.00')
    expect(balance('1600')).toBe('0.00')
    expect(balance('1690')).toBe('0.00')
    expect(() => disposeAsset({ id: van.id, disposedAt: at(2026, 8, 1), proceeds: '0' })).toThrow(
      /asset_already_disposed/
    )

    const scrap = createAsset({
      name: 'Printer',
      acquiredAt: at(2026, 1, 5),
      cost: '3000000',
      usefulLifeMonths: 30,
    })
    disposeAsset({ id: scrap.id, disposedAt: at(2026, 4, 2), proceeds: '0' })
    // Feb, Mar = 200,000 depreciated; 2,800,000 lost.
    expect(balance('5960')).toBe('2800000.00')
  })

  it('assets: channels need only a signed-in user', () => {
    expect(policyFor('assets:list')).toBe('authenticated')
  })
})
