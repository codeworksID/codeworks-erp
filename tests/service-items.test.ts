/**
 * Service / expense items: items that never touch stock.
 *
 * Covered:
 *   - a sale of a service posts revenue only (no stock movement, no COGS);
 *   - a bill mixing a stock item and services posts the stock to
 *     Inventory and each service to its expense account (else 5900);
 *   - a debit note on a service line credits the expense, not COGS;
 *   - a credit note on a service line restocks nothing;
 *   - services cannot appear on stock documents or receive stock, and a
 *     stock item with history cannot become a service;
 *   - an unset e-Faktur kind exports a service as 'B' (jasa).
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { requireSystemAccount, seedChartOfAccounts } from '../src/main/accounting/service'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { updateCompanyProfile } from '../src/main/company/service'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import { createAdjustment } from '../src/main/inventory/operations'
import {
  createItem,
  ensureDefaultWarehouse,
  getStockLevel,
  receiveStock,
  updateItem,
} from '../src/main/inventory/service'
import { createCustomer, createSupplier } from '../src/main/masters/service'
import { createDebitNote, postDebitNote } from '../src/main/purchasing/debit-notes'
import { createVendorBill, postVendorBill } from '../src/main/purchasing/service'
import { buildCoretaxXml } from '../src/main/reports/efaktur'
import { createCreditNote, postCreditNote } from '../src/main/sales/credit-notes'
import { createInvoice, postInvoice } from '../src/main/sales/service'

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

function glByAccount(refType: string, refId: string): Record<string, string> {
  const rows = getDb()
    .prepare(
      `SELECT a.code, l.debit, l.credit FROM journal_entry_lines l
       JOIN journal_entries e ON e.id = l.journal_entry_id
       JOIN chart_of_accounts a ON a.id = l.account_id
       WHERE e.ref_type = ? AND e.ref_id = ?`
    )
    .all(refType, refId) as Array<{ code: string; debit: string; credit: string }>
  const out: Record<string, number> = {}
  for (const r of rows) out[r.code] = (out[r.code] ?? 0) + Number(r.debit) - Number(r.credit)
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.toFixed(4)]))
}

const movementsFor = (refId: string) =>
  getDb().prepare('SELECT COUNT(*) AS n FROM stock_movements WHERE ref_id = ?').get(refId) as {
    n: number
  }

function service(sku: string, expenseCode?: string) {
  return createItem({
    sku,
    name: `Jasa ${sku}`,
    itemType: 'service',
    ...(expenseCode ? { expenseAccountId: requireSystemAccount(expenseCode) } : {}),
    createdByUserId: null,
  })
}

describe('service items', () => {
  it('a sale of a service posts revenue only', () => {
    const consult = service('JASA-1')
    const c = createCustomer({ code: 'C1', name: 'PT Klien', createdByUserId: null })
    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      lines: [{ itemId: consult.id, qty: '2', unitPrice: '500000', taxRate: '11' }],
      createdByUserId: null,
    })
    postInvoice({ invoiceId: inv.id, postedByUserId: null })
    expect(movementsFor(inv.id).n).toBe(0)
    expect(glByAccount('sales_invoice', inv.id)).toEqual({
      '1200': '1110000.0000',
      '4100': '-1000000.0000',
      '2200': '-110000.0000',
    })
  })

  it('a mixed bill posts stock to Inventory and services to their expense accounts', () => {
    const goods = createItem({ sku: 'BRG-1', name: 'Barang', createdByUserId: null })
    const rent = service('SEWA', '5400')
    const misc = service('LAIN')
    const s = createSupplier({ code: 'S1', name: 'PT Pemasok', createdByUserId: null })
    const bill = createVendorBill({
      supplierId: s.id,
      currencyCode: 'IDR',
      lines: [
        { itemId: goods.id, qty: '10', unitCost: '1000', taxRate: '11' },
        { itemId: rent.id, qty: '1', unitCost: '3000000', taxRate: '0' },
        { itemId: misc.id, qty: '2', unitCost: '25000', taxRate: '0' },
      ],
      createdByUserId: null,
    })
    postVendorBill({ billId: bill.id, postedByUserId: null })
    expect(getStockLevel(goods.id, wh)?.qty).toBe('10.0000')
    expect(glByAccount('vendor_bill', bill.id)).toEqual({
      '1300': '10000.0000',
      '5400': '3000000.0000',
      '5900': '50000.0000',
      '1400': '1100.0000',
      '2100': '-3061100.0000',
    })

    // A supplier credit on the rent line reduces Beban Sewa, not COGS.
    const dn = createDebitNote({ billId: bill.id, lines: [{ itemId: rent.id, qty: '1' }] })
    postDebitNote(dn.id)
    expect(movementsFor(dn.id).n).toBe(0)
    expect(glByAccount('purchase_debit_note', dn.id)).toEqual({
      '2100': '3000000.0000',
      '5400': '-3000000.0000',
    })
  })

  it('a credit note on a service line restocks nothing', () => {
    const consult = service('JASA-2')
    const c = createCustomer({ code: 'C2', name: 'PT Dua', createdByUserId: null })
    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      lines: [{ itemId: consult.id, qty: '1', unitPrice: '200000', taxRate: '0' }],
      createdByUserId: null,
    })
    postInvoice({ invoiceId: inv.id, postedByUserId: null })
    const cn = createCreditNote({ invoiceId: inv.id, lines: [{ itemId: consult.id, qty: '1' }] })
    postCreditNote(cn.id)
    expect(movementsFor(cn.id).n).toBe(0)
    expect(glByAccount('sales_credit_note', cn.id)).toEqual({
      '4200': '200000.0000',
      '1200': '-200000.0000',
    })
  })

  it('services hold no stock; a stock item with history cannot become one', () => {
    const consult = service('JASA-3')
    expect(() =>
      receiveStock({
        itemId: consult.id,
        warehouseId: wh,
        qty: '1',
        unitCost: '1',
        createdByUserId: null,
      })
    ).toThrow(/service_item_has_no_stock/)
    expect(() =>
      createAdjustment({
        warehouseId: wh,
        kind: 'adjustment',
        lines: [{ itemId: consult.id, countedQty: '1' }],
      })
    ).toThrow(/service_item_has_no_stock/)

    const goods = createItem({ sku: 'BRG-2', name: 'Barang 2', createdByUserId: null })
    receiveStock({
      itemId: goods.id,
      warehouseId: wh,
      qty: '1',
      unitCost: '1',
      createdByUserId: null,
    })
    expect(() => updateItem(goods.id, { itemType: 'service' })).toThrow(/item_has_stock_history/)
    const fresh = createItem({ sku: 'BRG-3', name: 'Barang 3', createdByUserId: null })
    expect(updateItem(fresh.id, { itemType: 'service' }).itemType).toBe('service')
  })

  it('e-Faktur exports an unset service line as jasa (B)', () => {
    updateCompanyProfile({
      name: 'PT Penjual',
      address: 'Jl. Gudang 1',
      phone: '',
      email: '',
      npwp: '0012345678901000',
      nitku: '',
      logoDataUrl: null,
    })
    const consult = service('JASA-4')
    const c = createCustomer({
      code: 'C3',
      name: 'PT Tiga',
      taxId: '0021112223444000',
      address: 'Jl. Tiga',
      createdByUserId: null,
    })
    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      lines: [{ itemId: consult.id, qty: '1', unitPrice: '100000', taxRate: '11' }],
      createdByUserId: null,
    })
    postInvoice({ invoiceId: inv.id, postedByUserId: null })
    const now = Math.floor(Date.now() / 1000)
    const xml = buildCoretaxXml({ from: now - 86_400, to: now + 86_400 }).files[0] ?? ''
    expect(xml).toContain('<Opt>B</Opt>')
  })
})
