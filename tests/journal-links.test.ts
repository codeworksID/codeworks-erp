import { describe, expect, it } from 'vitest'
import {
  journalEntryAmount,
  journalLinkedItems,
} from '../src/renderer/components/documents/journalLinks'
import type { JournalEntry } from '../src/shared/ipc'

function line(debit: string, credit: string): JournalEntry['lines'][number] {
  return {
    id: `line-${debit}-${credit}`,
    accountId: 'a-1',
    accountCode: '1200',
    accountName: 'Piutang Usaha',
    debit,
    credit,
    currencyCode: 'IDR',
    fxRate: '1',
  } as unknown as JournalEntry['lines'][number]
}

function entry(refType: string, tsUtc: number): JournalEntry {
  return {
    id: `je-${refType}`,
    tsUtc,
    memo: '',
    refType,
    refId: 'inv-1',
    postedByUserId: null,
    createdAt: tsUtc,
    lines: [line('111000.0000', '0.0000'), line('0.0000', '100000.0000'), line('0.5', '11000.5')],
  }
}

describe('journalLinkedItems', () => {
  const posting = entry('sales_invoice', 100)

  it('sums the debit side', () => {
    expect(journalEntryAmount(posting)).toBe('111000.5000')
  })

  it('labels entries by translated kind, in order', () => {
    const items = journalLinkedItems(
      [posting, entry('payment_received', 200), entry('sales_invoice_void', 300)],
      (k) => `T(${k})`
    )
    expect(items.map((i) => i.number)).toEqual([
      'T(accounting.ref.sales_invoice)',
      'T(accounting.ref.payment_received)',
      'T(accounting.ref.sales_invoice) · T(accounting.ref.voidTag)',
    ])
    expect(items[0]).toMatchObject({
      key: 'journal-je-sales_invoice',
      kind: 'journal',
      amount: '111000.5000',
      currency: 'IDR',
      date: 100,
    })
  })
})
