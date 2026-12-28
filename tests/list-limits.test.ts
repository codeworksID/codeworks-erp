/**
 * UAT-04: list channels have no default row cap. Past 1,000 records the
 * lists used to stop at 1,000 ("1000 of 1000"), hiding the rest from
 * search and from the pickers built on them.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import { createItem, listItems } from '../src/main/inventory/service'
import { createCustomer, listCustomers } from '../src/main/masters/service'

const COUNT = 1_005

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
})

afterEach(() => {
  try {
    flushSync()
  } catch {
    // DB may already be closed.
  }
  resetAuditWriterForTests()
  closeDb()
})

describe('list channels — no default row cap (UAT-04)', () => {
  it('lists every customer and item past 1,000', () => {
    getDb().transaction(() => {
      for (let i = 0; i < COUNT; i++) {
        const n = String(i).padStart(4, '0')
        createCustomer({ code: `C-${n}`, name: `Volume Customer ${i}`, createdByUserId: null })
        createItem({ sku: `SKU-${n}`, name: `Volume Item ${i}`, createdByUserId: null })
      }
    })()
    const customers = listCustomers({})
    expect(customers).toHaveLength(COUNT)
    expect(customers.some((c) => c.name === 'Volume Customer 499')).toBe(true)
    expect(listItems({})).toHaveLength(COUNT)
    // An explicit limit still slices.
    expect(listCustomers({ limit: 10 })).toHaveLength(10)
  })
})
