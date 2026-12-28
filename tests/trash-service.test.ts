/**
 * Trash service — soft-deleted draft invoices, vendor bills, sales
 * quotes and sales orders are listed as restorable (with document number
 * + party name), restore clears the tombstone, is audited, and refuses
 * when the party is itself deleted.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { seedChartOfAccounts } from '../src/main/accounting/service'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import { createItem, ensureDefaultWarehouse } from '../src/main/inventory/service'
import { handleSalesDeleteOrder, handleSalesDeleteQuote } from '../src/main/ipc/sales-handler'
import {
  createCustomer,
  createSupplier,
  softDeleteCustomer,
  softDeleteSupplier,
} from '../src/main/masters/service'
import {
  createVendorBill,
  deleteVendorBill,
  getVendorBill,
  listVendorBills,
} from '../src/main/purchasing/service'
import {
  createInvoice,
  createQuote,
  createSalesOrder,
  deleteInvoice,
  deleteQuote,
  deleteSalesOrder,
  getInvoice,
  getQuote,
  getSalesOrder,
  listInvoices,
  listQuotes,
  listSalesOrders,
  updateQuoteStatus,
  updateSalesOrderStatus,
} from '../src/main/sales/service'
import { globalSearch } from '../src/main/search/service'
import { listDeletedRecords, restoreDeletedRecord } from '../src/main/trash/service'

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
  ensureDefaultWarehouse()
})

afterEach(() => {
  flushSync()
  resetAuditWriterForTests()
  closeDb()
})

function draftInvoice() {
  const c = createCustomer({
    code: 'C-T',
    name: 'PT Pelanggan',
    defaultCurrency: 'IDR',
    createdByUserId: null,
  })
  const item = createItem({ sku: 'T-1', name: 'Barang', defaultCost: '100', createdByUserId: null })
  const inv = createInvoice({
    customerId: c.id,
    currencyCode: 'IDR',
    lines: [{ itemId: item.id, qty: '1', unitPrice: '1000' }],
    createdByUserId: null,
  })
  return { c, inv }
}

function draftBill() {
  const s = createSupplier({
    code: 'S-T',
    name: 'CV Pemasok',
    defaultCurrency: 'IDR',
    createdByUserId: null,
  })
  const item = createItem({ sku: 'B-1', name: 'Bahan', defaultCost: '100', createdByUserId: null })
  const bill = createVendorBill({
    supplierId: s.id,
    currencyCode: 'IDR',
    lines: [{ itemId: item.id, qty: '1', unitCost: '500' }],
    createdByUserId: null,
  })
  return { s, bill }
}

function draftQuote() {
  const c = createCustomer({
    code: 'C-Q',
    name: 'PT Penawaran',
    defaultCurrency: 'IDR',
    createdByUserId: null,
  })
  const quote = createQuote({ customerId: c.id, currencyCode: 'IDR', createdByUserId: null })
  return { c, quote }
}

function draftOrder() {
  const c = createCustomer({
    code: 'C-O',
    name: 'PT Pesanan',
    defaultCurrency: 'IDR',
    createdByUserId: null,
  })
  const order = createSalesOrder({ customerId: c.id, currencyCode: 'IDR', createdByUserId: null })
  return { c, order }
}

describe('trash service — documents', () => {
  it('lists a deleted draft invoice as restorable and restores it', () => {
    const { inv } = draftInvoice()
    deleteInvoice(inv.id)
    flushSync()
    expect(listInvoices({})).toHaveLength(0)

    const listed = listDeletedRecords().filter((r) => r.id === inv.id)
    expect(listed).toHaveLength(1)
    expect(listed[0]?.entity).toBe('sales_invoice')
    expect(listed[0]?.canRestore).toBe(true)
    expect(listed[0]?.code).toBe(inv.documentNumber)

    expect(restoreDeletedRecord({ entity: 'sales_invoice', id: inv.id })).toBe(true)
    expect(getInvoice(inv.id)?.status).toBe('draft')
    flushSync()
    expect(listDeletedRecords().some((r) => r.id === inv.id)).toBe(false)
  })

  it('lists a deleted draft vendor bill (with supplier name) and restores it, audited', () => {
    const { bill } = draftBill()
    deleteVendorBill(bill.id)
    flushSync()
    expect(listVendorBills({})).toHaveLength(0)

    const row = listDeletedRecords({ entity: 'vendor_bill' }).find((r) => r.id === bill.id)
    expect(row?.canRestore).toBe(true)
    expect(row?.code).toBe(bill.documentNumber)

    expect(restoreDeletedRecord({ entity: 'vendor_bill', id: bill.id })).toBe(true)
    expect(getVendorBill(bill.id)).not.toBeNull()
    flushSync()
    const actions = getDb()
      .prepare('SELECT action FROM audit_log WHERE entity = ? AND entity_id = ?')
      .all('vendor_bill', bill.id) as Array<{ action: string }>
    expect(actions.map((a) => a.action)).toEqual(expect.arrayContaining(['delete', 'restore']))
    // Not listed twice (audit-only history is skipped for table-backed entities).
    expect(listDeletedRecords().filter((r) => r.id === bill.id)).toHaveLength(0)
  })

  it('lists a deleted draft sales quote (with customer name) and restores it', () => {
    const { c, quote } = draftQuote()
    deleteQuote({ id: quote.id })
    flushSync()
    // Hidden from the live list and the detail getter (returns null).
    expect(listQuotes({})).toHaveLength(0)
    expect(getQuote(quote.id)).toBeNull()

    const row = listDeletedRecords({ entity: 'sales_quote' }).find((r) => r.id === quote.id)
    expect(row?.canRestore).toBe(true)
    expect(row?.code).toBe(quote.documentNumber)
    expect(row?.name).toBe(c.name)

    expect(restoreDeletedRecord({ entity: 'sales_quote', id: quote.id })).toBe(true)
    expect(getQuote(quote.id)?.status).toBe('draft')
    expect(listQuotes({})).toHaveLength(1)
    flushSync()
    const actions = getDb()
      .prepare('SELECT action FROM audit_log WHERE entity = ? AND entity_id = ?')
      .all('sales_quote', quote.id) as Array<{ action: string }>
    expect(actions.map((a) => a.action)).toEqual(expect.arrayContaining(['delete', 'restore']))
  })

  it('lists a deleted draft sales order and restores it', () => {
    const { c, order } = draftOrder()
    deleteSalesOrder({ id: order.id })
    flushSync()
    expect(listSalesOrders({})).toHaveLength(0)
    expect(getSalesOrder(order.id)).toBeNull()

    const row = listDeletedRecords({ entity: 'sales_order' }).find((r) => r.id === order.id)
    expect(row?.canRestore).toBe(true)
    expect(row?.code).toBe(order.documentNumber)
    expect(row?.name).toBe(c.name)

    expect(restoreDeletedRecord({ entity: 'sales_order', id: order.id })).toBe(true)
    expect(getSalesOrder(order.id)?.status).toBe('draft')
    expect(listSalesOrders({})).toHaveLength(1)
    flushSync()
    const actions = getDb()
      .prepare('SELECT action FROM audit_log WHERE entity = ? AND entity_id = ?')
      .all('sales_order', order.id) as Array<{ action: string }>
    expect(actions.map((a) => a.action)).toEqual(expect.arrayContaining(['delete', 'restore']))
  })

  it('refuses to delete a converted quote or order', () => {
    // Quote that already reached the terminal `invoiced` state.
    const { quote } = draftQuote()
    updateQuoteStatus(quote.id, 'sent')
    updateQuoteStatus(quote.id, 'accepted')
    updateQuoteStatus(quote.id, 'invoiced')
    expect(() => deleteQuote({ id: quote.id })).toThrow(/not_draft/)

    // Order past draft (confirmed) carries downstream effects.
    const { order } = draftOrder()
    updateSalesOrderStatus(order.id, 'confirmed')
    expect(() => deleteSalesOrder({ id: order.id })).toThrow(/not_draft/)
    // Still visible: nothing was tombstoned.
    expect(getSalesOrder(order.id)).not.toBeNull()
  })

  it('refuses to delete an order already referenced by an invoice', () => {
    const c = createCustomer({
      code: 'C-X',
      name: 'PT Terinvoice',
      defaultCurrency: 'IDR',
      createdByUserId: null,
    })
    const item = createItem({
      sku: 'X-1',
      name: 'Barang X',
      defaultCost: '100',
      createdByUserId: null,
    })
    const line = {
      itemId: item.id,
      description: 'Barang X',
      qty: '1',
      unitPrice: '1000',
      taxRate: '11',
    }
    const order = createSalesOrder({
      customerId: c.id,
      currencyCode: 'IDR',
      lines: [line],
      createdByUserId: null,
    })
    updateSalesOrderStatus(order.id, 'confirmed')
    // An invoice raised from the order points at it (SO → invoiced).
    createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      salesOrderId: order.id,
      lines: [line],
      createdByUserId: null,
    })
    expect(() => deleteSalesOrder({ id: order.id })).toThrow(/not_draft/)
  })

  it('deletes a rejected quote (still draft-like) but not a sent one', () => {
    const { quote } = draftQuote()
    updateQuoteStatus(quote.id, 'sent')
    updateQuoteStatus(quote.id, 'rejected')
    expect(() => deleteQuote({ id: quote.id })).not.toThrow()
    expect(getQuote(quote.id)).toBeNull()
    expect(listDeletedRecords({ entity: 'sales_quote' }).some((r) => r.id === quote.id)).toBe(true)
  })

  it('drops a deleted quote / order from global search, and brings them back on restore', () => {
    const { quote } = draftQuote()
    const { order } = draftOrder()
    const qNo = quote.documentNumber ?? ''
    const oNo = order.documentNumber ?? ''

    expect(globalSearch({ query: qNo }).find((g) => g.entity === 'quote')?.hits[0]?.id).toBe(
      quote.id
    )
    expect(globalSearch({ query: oNo }).find((g) => g.entity === 'order')?.hits[0]?.id).toBe(
      order.id
    )

    deleteQuote({ id: quote.id })
    deleteSalesOrder({ id: order.id })
    expect(globalSearch({ query: qNo }).find((g) => g.entity === 'quote')).toBeUndefined()
    expect(globalSearch({ query: oNo }).find((g) => g.entity === 'order')).toBeUndefined()

    restoreDeletedRecord({ entity: 'sales_quote', id: quote.id })
    restoreDeletedRecord({ entity: 'sales_order', id: order.id })
    expect(globalSearch({ query: qNo }).find((g) => g.entity === 'quote')?.hits[0]?.id).toBe(
      quote.id
    )
    expect(globalSearch({ query: oNo }).find((g) => g.entity === 'order')?.hits[0]?.id).toBe(
      order.id
    )
  })

  it('the sales handlers map delete refusals to the sales error envelope', () => {
    const { quote } = draftQuote()
    expect(handleSalesDeleteQuote({ id: quote.id })).toEqual({ ok: true })
    // Already tombstoned → not found.
    expect(handleSalesDeleteQuote({ id: quote.id })).toMatchObject({
      ok: false,
      code: 'SALES_NOT_FOUND',
    })

    const { order } = draftOrder()
    updateSalesOrderStatus(order.id, 'confirmed')
    expect(handleSalesDeleteOrder({ id: order.id })).toMatchObject({
      ok: false,
      code: 'SALES_NOT_DRAFT',
    })
    expect(handleSalesDeleteOrder({ id: 'nope' })).toMatchObject({
      ok: false,
      code: 'SALES_NOT_FOUND',
    })
  })

  it('restoring a second time is a no-op (false)', () => {
    const { bill } = draftBill()
    deleteVendorBill(bill.id)
    expect(restoreDeletedRecord({ entity: 'vendor_bill', id: bill.id })).toBe(true)
    expect(restoreDeletedRecord({ entity: 'vendor_bill', id: bill.id })).toBe(false)
  })

  it('refuses to restore a document whose party is deleted', () => {
    const { c, inv } = draftInvoice()
    deleteInvoice(inv.id)
    softDeleteCustomer(c.id)
    expect(() => restoreDeletedRecord({ entity: 'sales_invoice', id: inv.id })).toThrow(
      /restore_party_deleted/
    )

    const { s, bill } = draftBill()
    deleteVendorBill(bill.id)
    softDeleteSupplier(s.id)
    expect(() => restoreDeletedRecord({ entity: 'vendor_bill', id: bill.id })).toThrow(
      /restore_party_deleted/
    )

    const { c: cq, quote } = draftQuote()
    deleteQuote({ id: quote.id })
    softDeleteCustomer(cq.id)
    expect(() => restoreDeletedRecord({ entity: 'sales_quote', id: quote.id })).toThrow(
      /restore_party_deleted/
    )

    const { c: co, order } = draftOrder()
    deleteSalesOrder({ id: order.id })
    softDeleteCustomer(co.id)
    expect(() => restoreDeletedRecord({ entity: 'sales_order', id: order.id })).toThrow(
      /restore_party_deleted/
    )
  })
})
