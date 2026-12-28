/**
 * Retail POS (add-on): shifts, till sales as posted + paid invoices,
 * change, split payment, barcode lookup, cash over / short.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { seedChartOfAccounts } from '../src/main/accounting/service'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { policyFor } from '../src/main/auth/ipc-policy'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import {
  createItem,
  ensureDefaultWarehouse,
  getStockLevel,
  receiveStock,
} from '../src/main/inventory/service'
import {
  closeShift,
  currentShift,
  findItems,
  listShiftSales,
  openShift,
  sell,
} from '../src/main/pos/service'
import { getInvoice } from '../src/main/sales/service'

let wh = ''

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
  wh = ensureDefaultWarehouse().id
})

afterEach(() => {
  flushSync()
  resetAuditWriterForTests()
  closeDb()
})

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

function stocked(sku: string, price: string, barcode?: string) {
  const item = createItem({
    sku,
    name: `Barang ${sku}`,
    sellPrice: price,
    ...(barcode ? { barcode } : {}),
    createdByUserId: null,
  })
  receiveStock({
    itemId: item.id,
    warehouseId: wh,
    qty: '50',
    unitCost: '1000',
    createdByUserId: null,
  })
  return item
}

describe('POS', () => {
  it('a sale needs an open shift; scanning finds by barcode or SKU', () => {
    const kopi = stocked('KOPI-1', '5000', '8991234567890')
    expect(() =>
      sell({
        lines: [{ itemId: kopi.id, qty: '1', unitPrice: '5000' }],
        taxRate: '0',
        cashTendered: '5000',
      })
    ).toThrow(/no_open_shift/)
    expect(findItems({ query: '8991234567890' }).map((i) => i.id)).toEqual([kopi.id])
    expect(findItems({ query: 'kopi-1' }).map((i) => i.id)).toEqual([kopi.id])
    expect(findItems({ query: 'Barang' })[0]?.onHand).toBe('50.0000')
  })

  it('rings up cash and split sales as posted, paid invoices', () => {
    const kopi = stocked('KOPI-2', '5000')
    const roti = stocked('ROTI-1', '12000')
    openShift({ openingCash: '200000' })
    expect(() => openShift({ openingCash: '0' })).toThrow(/shift_already_open/)

    const cash = sell({
      lines: [
        { itemId: kopi.id, qty: '2', unitPrice: '5000' },
        { itemId: roti.id, qty: '1', unitPrice: '12000' },
      ],
      taxRate: '11',
      cashTendered: '50000',
    })
    // 22,000 + 11% = 24,420; change 25,580.
    expect(cash).toMatchObject({
      total: '24420.0000',
      cashPaid: '24420.0000',
      change: '25580.0000',
    })
    expect(getInvoice(cash.invoiceId)?.status).toBe('paid')
    expect(getStockLevel(kopi.id, wh)?.qty).toBe('48.0000')

    const split = sell({
      lines: [{ itemId: roti.id, qty: '2', unitPrice: '12000' }],
      taxRate: '0',
      other: { method: 'qris', amount: '20000' },
      cashTendered: '4000',
    })
    expect(split).toMatchObject({
      total: '24000.0000',
      otherPaid: '20000.0000',
      cashPaid: '4000.0000',
    })
    expect(() =>
      sell({
        lines: [{ itemId: roti.id, qty: '1', unitPrice: '12000' }],
        taxRate: '0',
        cashTendered: '10000',
      })
    ).toThrow(/cash_short/)

    // Cash kept: 24,420 + 4,000; QRIS to the bank.
    expect(balance('1100')).toBe('28420.00')
    expect(balance('1110')).toBe('20000.00')
    expect(currentShift()).toMatchObject({
      salesCount: 2,
      salesTotal: '48420.0000',
      expectedCash: '228420.0000',
    })
    expect(listShiftSales(currentShift()?.id ?? '')).toHaveLength(2)
  })

  it('closing posts cash over / short to Selisih Kas', () => {
    const kopi = stocked('KOPI-3', '5000')
    openShift({ openingCash: '100000' })
    sell({
      lines: [{ itemId: kopi.id, qty: '1', unitPrice: '5000' }],
      taxRate: '0',
      cashTendered: '5000',
    })
    // Expected 105,000; counted 104,000 → 1,000 short.
    const closed = closeShift({ countedCash: '104000' })
    expect(closed).toMatchObject({ expectedCash: '105000.0000', difference: '-1000.0000' })
    expect(balance('5970')).toBe('1000.00')
    expect(currentShift()).toBeNull()
    expect(() => closeShift({ countedCash: '0' })).toThrow(/no_open_shift/)
  })

  it('pos: channels need only a signed-in user', () => {
    expect(policyFor('pos:sell')).toBe('authenticated')
  })
})
