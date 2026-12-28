/**
 * Journal entries per document (invoice / bill detail "linked documents"):
 * the document's postings, its void reversal and its payments — nothing else.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { listJournalEntriesForDocument, seedChartOfAccounts } from '../src/main/accounting/service'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedDemoData } from '../src/main/db/demo-seed'
import { seedCurrencies } from '../src/main/db/seed'
import { handleAccountingListJournalEntries } from '../src/main/ipc/accounting-handler'
import {
  journalEntryAmount,
  journalLinkedItems,
} from '../src/renderer/components/documents/journalLinks'

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
  seedDemoData(getDb(), null)
})

afterEach(() => closeDb())

function idWhere(sql: string): string {
  return (getDb().prepare(sql).get() as { id: string }).id
}

describe('listJournalEntriesForDocument', () => {
  it('a paid invoice lists its posting and its payment, oldest first, all linked to it', () => {
    const id = idWhere("SELECT id FROM sales_invoices WHERE status = 'paid' LIMIT 1")
    const entries = listJournalEntriesForDocument({ docType: 'sales_invoice', docId: id })
    const kinds = entries.map((e) => e.refType)
    expect(kinds[0]).toBe('sales_invoice')
    expect(kinds).toContain('payment_received')
    expect(entries.every((e) => e.linkId === id)).toBe(true)
    for (let i = 1; i < entries.length; i++) {
      expect(entries[i]?.tsUtc ?? 0).toBeGreaterThanOrEqual(entries[i - 1]?.tsUtc ?? 0)
    }
  })

  it('a voided invoice includes its reversal', () => {
    const id = idWhere("SELECT id FROM sales_invoices WHERE status = 'void' LIMIT 1")
    const kinds = listJournalEntriesForDocument({ docType: 'sales_invoice', docId: id }).map(
      (e) => e.refType
    )
    expect(kinds).toContain('sales_invoice')
    expect(kinds.some((k) => k?.endsWith('_void'))).toBe(true)
  })

  it('a paid bill lists its posting and payment; a draft invoice has none', () => {
    const bill = idWhere("SELECT id FROM vendor_bills WHERE status = 'paid' LIMIT 1")
    const kinds = listJournalEntriesForDocument({ docType: 'vendor_bill', docId: bill }).map(
      (e) => e.refType
    )
    expect(kinds).toContain('vendor_bill')
    expect(kinds).toContain('payment_made')
    const draft = idWhere("SELECT id FROM sales_invoices WHERE status = 'draft' LIMIT 1")
    expect(listJournalEntriesForDocument({ docType: 'sales_invoice', docId: draft })).toEqual([])
  })

  it('is reachable through accounting:listJournalEntries with a document filter', () => {
    const id = idWhere("SELECT id FROM sales_invoices WHERE status = 'paid' LIMIT 1")
    const res = handleAccountingListJournalEntries({
      document: { docType: 'sales_invoice', docId: id },
    })
    expect(res.ok).toBe(true)
    expect(res.entries.length).toBeGreaterThanOrEqual(2)
  })
})

describe('journalLinkedItems', () => {
  it('labels entries by translated kind and sums the debit side', () => {
    const id = idWhere("SELECT id FROM sales_invoices WHERE status = 'paid' LIMIT 1")
    const entries = listJournalEntriesForDocument({ docType: 'sales_invoice', docId: id })
    const items = journalLinkedItems(entries, (k) => `T(${k})`)
    expect(items[0]).toMatchObject({ kind: 'journal', currency: 'IDR' })
    const first = entries[0]
    if (!first) throw new Error('expected a journal entry')
    expect(items[0]?.number).toBe('T(accounting.ref.sales_invoice)')
    expect(items[0]?.amount).toBe(journalEntryAmount(first))
    expect(Number(items[0]?.amount)).toBeGreaterThan(0)
  })
})
