/**
 * Pure purchasing helpers: tax defaults, immutable re-tax, date math,
 * aging buckets, per-supplier aging, error mapping, PO → bill line prefill.
 */
import { describe, expect, it } from 'vitest'
import { createEmptyLine } from '../src/renderer/components/documents/lineItems'
import { poLinesToBillDrafts } from '../src/renderer/pages/purchasing/components/BillForm'
import {
  addDaysInput,
  agingBucketOf,
  daysOverdue,
  defaultTaxRate,
  isOverdueBill,
  purchasingErrorMessage,
  retaxLinesForCurrency,
  supplierAging,
} from '../src/renderer/pages/purchasing/components/purchasingUtils'
import type { VendorBill } from '../src/shared/ipc'
import { ITEMS, makeBill } from './purchasing-fixtures'

const NOW = new Date(2026, 9, 12, 10, 0, 0)
const sec = (d: Date) => Math.floor(d.getTime() / 1000)
const daysAgo = (n: number) => sec(new Date(2026, 9, 12 - n, 12, 0, 0))

describe('tax defaults', () => {
  it('11% PPN for IDR, 0 for foreign currency', () => {
    expect(defaultTaxRate('IDR')).toBe('11')
    expect(defaultTaxRate('usd')).toBe('0')
  })

  it('retax only moves lines still on the old default and returns new objects', () => {
    const a = { ...createEmptyLine('11'), key: 'a' }
    const b = { ...createEmptyLine('11'), key: 'b', taxRate: '5' }
    const input = [a, b]
    const out = retaxLinesForCurrency(input, 'IDR', 'USD')
    expect(out.map((l) => l.taxRate)).toEqual(['0', '5'])
    expect(out[0]).not.toBe(a)
    expect(a.taxRate).toBe('11')
    expect(input).toEqual([a, b])
  })
})

describe('dates & aging', () => {
  it('adds days on the local calendar', () => {
    expect(addDaysInput('2026-01-31', 30)).toBe('2026-03-02')
    expect(addDaysInput('', 30)).toBe('')
  })

  it('buckets by days overdue', () => {
    expect(daysOverdue(daysAgo(0), NOW)).toBe(0)
    expect(agingBucketOf(sec(new Date(2026, 9, 20)), NOW)).toBe('current')
    expect(agingBucketOf(daysAgo(1), NOW)).toBe('b0_30')
    expect(agingBucketOf(daysAgo(30), NOW)).toBe('b0_30')
    expect(agingBucketOf(daysAgo(31), NOW)).toBe('b31_60')
    expect(agingBucketOf(daysAgo(75), NOW)).toBe('b61_90')
    expect(agingBucketOf(daysAgo(91), NOW)).toBe('b90Plus')
    expect(agingBucketOf(null, NOW)).toBe('current')
  })

  it('only open posted bills past due are overdue', () => {
    const past = makeBill({ dueAtUtc: daysAgo(5) }) as unknown as VendorBill
    expect(isOverdueBill(past, NOW)).toBe(true)
    expect(isOverdueBill({ ...past, status: 'paid' }, NOW)).toBe(false)
    expect(isOverdueBill({ ...past, balanceDue: '0' }, NOW)).toBe(false)
  })

  it('aggregates open bills per supplier in base currency, largest first', () => {
    const bills = [
      makeBill({ id: 'a', balanceDueBase: '100', dueAtUtc: daysAgo(-3) }),
      makeBill({ id: 'b', balanceDueBase: '50', dueAtUtc: daysAgo(45) }),
      makeBill({
        id: 'c',
        supplierId: 'sup-2',
        supplierName: 'Acme Global',
        currencyCode: 'USD',
        balanceDue: '10',
        balanceDueBase: '160000',
        dueAtUtc: daysAgo(100),
      }),
      makeBill({ id: 'd', status: 'draft' }),
      makeBill({ id: 'e', status: 'paid', balanceDue: '0', balanceDueBase: '0' }),
    ] as unknown as VendorBill[]
    const rows = supplierAging(bills, NOW)
    expect(rows.map((r) => r.supplierId)).toEqual(['sup-2', 'sup-1'])
    expect(rows[0]).toMatchObject({ b90Plus: '160000.0000', total: '160000.0000', billCount: 1 })
    expect(rows[1]).toMatchObject({
      current: '100.0000',
      b31_60: '50.0000',
      total: '150.0000',
      billCount: 2,
    })
  })
})

describe('purchasingErrorMessage', () => {
  const t = (k: string) => k
  it('maps the purchasing-specific codes', () => {
    expect(purchasingErrorMessage(t, { code: 'PURCHASING_NOT_DRAFT' })).toBe(
      'purchasing.err.notDraft'
    )
    expect(purchasingErrorMessage(t, { code: 'PURCHASING_RETURN_QTY_EXCEEDED' })).toBe(
      'purchasing.err.returnQtyExceeded'
    )
    expect(
      purchasingErrorMessage(t, {
        code: 'PURCHASING_INVALID_INPUT',
        message: 'cannot_delete_po_with_bills',
      })
    ).toBe('purchasing.cannotDeleteWithBills')
    expect(purchasingErrorMessage(t, { code: 'PURCHASING_PERIOD_CLOSED' })).toBe(
      'errors.periodClosed'
    )
  })
})

describe('poLinesToBillDrafts', () => {
  it('keeps PO costs, falls back to the item defaultCost and skips item-less lines', () => {
    const { lines, skipped } = poLinesToBillDrafts(
      [
        {
          id: '1',
          itemId: 'item-1',
          description: 'Widget',
          qty: '2.0000',
          unitPrice: '1750.0000',
          taxRate: '11',
          lineTotal: '0',
        },
        {
          id: '2',
          itemId: 'item-2',
          description: 'Baut',
          qty: '5.0000',
          unitPrice: '0.0000',
          taxRate: '11',
          lineTotal: '0',
        },
        {
          id: '3',
          itemId: null,
          description: 'Ongkos kirim',
          qty: '1',
          unitPrice: '50000',
          taxRate: '0',
          lineTotal: '50000',
        },
      ],
      ITEMS
    )
    expect(skipped).toBe(1)
    expect(lines.map((l) => [l.itemId, l.qty, l.unitPrice, l.taxRate])).toEqual([
      ['item-1', '2', '1750', '11'],
      ['item-2', '5', '200', '11'],
    ])
    expect(new Set(lines.map((l) => l.key)).size).toBe(2)
  })
})
