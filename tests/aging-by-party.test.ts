/**
 * Per-party aging comes from the same GL open items as the aging cards,
 * so the breakdown always adds up — today and for a past as-of date.
 */
import { resolve } from 'node:path'
import Decimal from 'decimal.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getAgingByParty } from '../src/main/accounting/aging-by-party'
import {
  getAPAgingsFromJournal,
  getARAgingsFromJournal,
  seedChartOfAccounts,
} from '../src/main/accounting/service'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedDemoData } from '../src/main/db/demo-seed'
import { seedCurrencies } from '../src/main/db/seed'
import { handleReportsAgingByParty } from '../src/main/ipc/b2-handler'

const DAY = 86_400

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
  seedDemoData(getDb(), null)
})

afterEach(() => closeDb())

function sumParties(parties: Array<{ total: string }>): string {
  return parties.reduce((acc, p) => acc.plus(p.total), new Decimal(0)).toFixed(4)
}

describe('reports:agingByParty', () => {
  for (const daysAgo of [0, 45]) {
    it(`AR and AP breakdowns add up to the aging report (as of ${daysAgo} days ago)`, () => {
      const asOf = Math.floor(Date.now() / 1000) - daysAgo * DAY
      const ar = getAgingByParty({ kind: 'ar', asOf })
      expect(ar.totals.total).toBe(getARAgingsFromJournal({ asOf }).total)
      expect(sumParties(ar.parties)).toBe(new Decimal(ar.totals.total).toFixed(4))
      const ap = getAgingByParty({ kind: 'ap', asOf })
      expect(ap.totals.total).toBe(getAPAgingsFromJournal({ asOf }).total)
      expect(sumParties(ap.parties)).toBe(new Decimal(ap.totals.total).toFixed(4))
    })
  }

  it('groups demo receivables by customer, largest first, with bucketed documents', () => {
    const report = getAgingByParty({ kind: 'ar', asOf: Math.floor(Date.now() / 1000) })
    expect(report.parties.length).toBeGreaterThan(3)
    for (let i = 1; i < report.parties.length; i++) {
      expect(
        new Decimal(report.parties[i - 1]?.total ?? 0).gte(report.parties[i]?.total ?? 0)
      ).toBe(true)
    }
    const items = report.parties.flatMap((p) => p.items)
    expect(items.every((i) => i.documentNumber !== null && i.docType === 'sales_invoice')).toBe(
      true
    )
    expect(new Set(items.map((i) => i.bucket)).size).toBe(5)
  })

  it('is exposed through the IPC handler', () => {
    const res = handleReportsAgingByParty({ kind: 'ap', asOf: Math.floor(Date.now() / 1000) })
    expect(res.ok).toBe(true)
  })
})
