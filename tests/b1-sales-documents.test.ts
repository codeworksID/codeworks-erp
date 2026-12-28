/**
 * Phase-1 (B1) sales backend: document dates + payment terms, draft
 * editing / deletion, payments with date + cash account, multi-invoice
 * receipts, credit notes (retur penjualan), customer statement + summary,
 * list filters.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closePeriod, seedChartOfAccounts } from '../src/main/accounting/service'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import {
  createItem,
  ensureDefaultWarehouse,
  getStockLevel,
  receiveStock,
} from '../src/main/inventory/service'
import { handleSalesDeleteInvoice, handleSalesPostCreditNote } from '../src/main/ipc/sales-handler'
import { createCustomer, updateCustomer } from '../src/main/masters/service'
import {
  createCreditNote,
  getCreditNote,
  getReturnableLines,
  listCreditNotes,
  postCreditNote,
  voidCreditNote,
} from '../src/main/sales/credit-notes'
import {
  createInvoice,
  createQuote,
  createSalesOrder,
  deleteInvoice,
  getARAgings,
  getInvoice,
  getInvoiceLines,
  getSalesOrder,
  listInvoices,
  listOpenInvoices,
  listQuotes,
  postInvoice,
  recordCustomerReceipt,
  recordPayment,
  updateInvoice,
  updateQuote,
  updateSalesOrder,
  updateSalesOrderStatus,
  voidInvoice,
  voidPayment,
} from '../src/main/sales/service'
import { getCustomerStatement, getCustomerSummary } from '../src/main/sales/statement'
import { validateIpcArgs } from '../src/shared/ipc'

const DAY = 86_400
const now = () => Math.floor(Date.now() / 1000)

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
  getDb()
    .prepare(
      "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES ('fx-usd', 'USD', 'IDR', '15000', 0, 'test')"
    )
    .run()
  ensureDefaultWarehouse()
})

afterEach(() => {
  flushSync()
  resetAuditWriterForTests()
  closeDb()
})

function customer(code = 'C1', terms?: number): string {
  return createCustomer({
    code,
    name: `Toko ${code}`,
    email: `${code.toLowerCase()}@example.co.id`,
    phone: '0812-555-0101',
    defaultCurrency: 'IDR',
    ...(terms !== undefined ? { paymentTermsDays: terms } : {}),
    createdByUserId: null,
  }).id
}

function stockedItem(sku = 'SKU-1', qty = '100', cost = '6000'): string {
  const id = createItem({ sku, name: `Barang ${sku}`, defaultCost: cost, createdByUserId: null }).id
  receiveStock({
    itemId: id,
    warehouseId: ensureDefaultWarehouse().id,
    qty,
    unitCost: cost,
    createdByUserId: null,
  })
  return id
}

/** Posted IDR invoice: qty × 10 000 + 11% PPN. */
function postedInvoice(customerId: string, itemId: string, qty = '10') {
  const inv = createInvoice({
    customerId,
    currencyCode: 'IDR',
    lines: [{ itemId, qty, unitPrice: '10000', taxRate: '11' }],
    createdByUserId: null,
  })
  return postInvoice({ invoiceId: inv.id, postedByUserId: null })
}

/** Σ debit − credit per account code for journal entries with a ref. */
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

describe('document date + payment terms', () => {
  it('defaults due date from the customer terms and returns name + dates', () => {
    const c = customer('C1', 14)
    const item = stockedItem()
    const issued = now() - 3 * DAY
    const inv = createInvoice({
      customerId: c,
      currencyCode: 'IDR',
      lines: [{ itemId: item, qty: '1', unitPrice: '1000' }],
      issuedAtUtc: issued,
      createdByUserId: null,
    })
    expect(inv.issuedAtUtc).toBe(issued)
    expect(inv.dueAtUtc).toBe(issued + 14 * DAY)
    expect(inv.customerName).toBe('Toko C1')
    expect(inv.documentNumber).toMatch(/^INV-/)
    // null terms ⇒ 30 days
    const c2 = customer('C2')
    const inv2 = createInvoice({
      customerId: c2,
      currencyCode: 'IDR',
      lines: [{ itemId: item, qty: '1', unitPrice: '1000' }],
      issuedAtUtc: issued,
      createdByUserId: null,
    })
    expect(inv2.dueAtUtc).toBe(issued + 30 * DAY)
  })

  it('rejects invalid payment terms on the customer', () => {
    const c = customer('C1')
    expect(() => updateCustomer(c, { paymentTermsDays: -1 })).toThrow(/invalid_payment_terms/)
    expect(updateCustomer(c, { paymentTermsDays: 45 }).paymentTermsDays).toBe(45)
  })
})

describe('draft editing', () => {
  it('updateInvoice replaces lines, recomputes totals and re-derives the due date', () => {
    const c = customer('C1', 7)
    const item = stockedItem()
    const inv = createInvoice({
      customerId: c,
      currencyCode: 'IDR',
      lines: [{ itemId: item, qty: '1', unitPrice: '1000' }],
      createdByUserId: null,
    })
    const issued = now() - DAY
    const updated = updateInvoice({
      invoiceId: inv.id,
      lines: [{ itemId: item, qty: '3', unitPrice: '2000', taxRate: '11' }],
      issuedAtUtc: issued,
    })
    expect(updated.subtotal).toBe('6000.0000')
    expect(updated.taxAmount).toBe('660.0000')
    expect(updated.total).toBe('6660.0000')
    expect(updated.dueAtUtc).toBe(issued + 7 * DAY)
    expect(updated.documentNumber).toBe(inv.documentNumber)
    expect(getInvoiceLines(inv.id)).toHaveLength(1)
  })

  it('updateInvoice swaps the SO link (old SO freed, new consumed); posted invoices are locked', () => {
    const c = customer('C1')
    const item = stockedItem()
    const so1 = createSalesOrder({ customerId: c, currencyCode: 'IDR', createdByUserId: null })
    const so2 = createSalesOrder({ customerId: c, currencyCode: 'IDR', createdByUserId: null })
    updateSalesOrderStatus(so1.id, 'confirmed')
    updateSalesOrderStatus(so2.id, 'confirmed')
    const inv = createInvoice({
      customerId: c,
      currencyCode: 'IDR',
      salesOrderId: so1.id,
      lines: [{ itemId: item, qty: '1', unitPrice: '1000' }],
      createdByUserId: null,
    })
    expect(getSalesOrder(so1.id)?.status).toBe('invoiced')
    updateInvoice({ invoiceId: inv.id, salesOrderId: so2.id })
    expect(getSalesOrder(so1.id)?.status).toBe('confirmed')
    expect(getSalesOrder(so2.id)?.status).toBe('invoiced')
    postInvoice({ invoiceId: inv.id, postedByUserId: null })
    expect(() => updateInvoice({ invoiceId: inv.id, issuedAtUtc: now() })).toThrow(/not_draft/)
  })

  it('deleteInvoice soft-deletes a draft and frees its SO; refuses posted ones', () => {
    const c = customer('C1')
    const item = stockedItem()
    const so = createSalesOrder({ customerId: c, currencyCode: 'IDR', createdByUserId: null })
    updateSalesOrderStatus(so.id, 'confirmed')
    const inv = createInvoice({
      customerId: c,
      currencyCode: 'IDR',
      salesOrderId: so.id,
      lines: [{ itemId: item, qty: '1', unitPrice: '1000' }],
      createdByUserId: null,
    })
    deleteInvoice(inv.id)
    expect(getInvoice(inv.id)).toBeNull()
    expect(getSalesOrder(so.id)?.status).toBe('confirmed')
    const row = getDb()
      .prepare('SELECT deleted_at, sales_order_id FROM sales_invoices WHERE id = ?')
      .get(inv.id) as { deleted_at: number | null; sales_order_id: string | null }
    expect(row.deleted_at).not.toBeNull()
    expect(row.sales_order_id).toBeNull()

    const posted = postedInvoice(c, item, '1')
    expect(handleSalesDeleteInvoice({ invoiceId: posted.id })).toMatchObject({
      ok: false,
      code: 'SALES_NOT_DRAFT',
    })
  })

  it('updateQuote / updateSalesOrder edit drafts only', () => {
    const c = customer('C1')
    const q = createQuote({ customerId: c, currencyCode: 'IDR', createdByUserId: null })
    const q2 = updateQuote({
      id: q.id,
      lines: [{ description: 'Jasa pasang', qty: '2', unitPrice: '50000', taxRate: '11' }],
    })
    expect(q2.total).toBe('111000.0000')
    expect(listQuotes({})[0]?.lines).toHaveLength(1)
    const so = createSalesOrder({ customerId: c, currencyCode: 'IDR', createdByUserId: null })
    updateSalesOrderStatus(so.id, 'confirmed')
    expect(() =>
      updateSalesOrder({
        id: so.id,
        lines: [{ description: 'x', qty: '1', unitPrice: '1', taxRate: '0' }],
      })
    ).toThrow(/not_draft/)
  })
})

describe('payments: date, cash account, receipts', () => {
  it('recordPayment honours paidAtUtc and cashAccountCode in the GL', () => {
    const c = customer('C1')
    const item = stockedItem()
    const inv = postedInvoice(c, item, '1') // 11 100
    const paidAt = now() - 2 * DAY
    const p = recordPayment({
      customerId: c,
      invoiceId: inv.id,
      amount: '5000',
      currencyCode: 'IDR',
      method: 'cash', // would map to 1100 …
      cashAccountCode: '1110', // … but the explicit account wins
      paidAtUtc: paidAt,
      paidByUserId: null,
    })
    expect(p.paidAtUtc).toBe(paidAt)
    expect(p.cashAccountCode).toBe('1110')
    expect(glByAccount('payment_received', p.id)).toEqual({
      '1110': '5000.0000',
      '1200': '-5000.0000',
    })
    const ts = getDb()
      .prepare(
        "SELECT ts_utc FROM journal_entries WHERE ref_type = 'payment_received' AND ref_id = ?"
      )
      .get(p.id) as { ts_utc: number }
    expect(ts.ts_utc).toBe(paidAt)
  })

  it('a payment dated in a closed period is rejected', () => {
    const c = customer('C1')
    const inv = postedInvoice(c, stockedItem(), '1')
    closePeriod({ throughDate: '2020-12-31' })
    expect(() =>
      recordPayment({
        customerId: c,
        invoiceId: inv.id,
        amount: '100',
        currencyCode: 'IDR',
        paidAtUtc: Math.floor(Date.UTC(2020, 5, 1) / 1000),
        paidByUserId: null,
      })
    ).toThrow(/period/i)
  })

  it('recordCustomerReceipt allocates across invoices atomically', () => {
    const c = customer('C1')
    const item = stockedItem()
    const a = postedInvoice(c, item, '1') // 11 100
    const b = postedInvoice(c, item, '2') // 22 200
    expect(
      listOpenInvoices(c)
        .map((i) => i.id)
        .sort()
    ).toEqual([a.id, b.id].sort())

    // Second allocation overpays → nothing is recorded.
    expect(() =>
      recordCustomerReceipt({
        customerId: c,
        paidAtUtc: now(),
        cashAccountCode: '1100',
        allocations: [
          { invoiceId: a.id, amount: '11100' },
          { invoiceId: b.id, amount: '99999' },
        ],
      })
    ).toThrow(/overpayment/)
    expect(getInvoice(a.id)?.amountPaid).toBe('0.0000')

    const res = recordCustomerReceipt({
      customerId: c,
      paidAtUtc: now(),
      cashAccountCode: '1100',
      reference: 'TRF-001',
      allocations: [
        { invoiceId: a.id, amount: '11100' },
        { invoiceId: b.id, amount: '10000' },
      ],
    })
    expect(res.payments).toHaveLength(2)
    expect(res.invoices.map((i) => i.status)).toEqual(['paid', 'posted'])
    expect(listOpenInvoices(c).map((i) => i.id)).toEqual([b.id])
    expect(getInvoice(b.id)?.balanceDue).toBe('12200.0000')
  })
})

describe('credit notes (retur penjualan)', () => {
  it('validates returnable qty, posts the GL, restocks at issue cost and reduces the balance', () => {
    const c = customer('C1')
    const item = stockedItem('SKU-1', '100', '6000')
    const inv = postedInvoice(c, item, '10') // 100 000 + 11 000 PPN
    expect(() =>
      createCreditNote({ invoiceId: inv.id, lines: [{ itemId: item, qty: '11' }] })
    ).toThrow(/qty_exceeds_returnable/)

    const cn = createCreditNote({
      invoiceId: inv.id,
      reason: 'Barang rusak',
      lines: [{ itemId: item, qty: '4' }],
    })
    expect(cn.status).toBe('draft')
    expect(cn.documentNumber).toMatch(/^CN-/)
    expect(cn.subtotal).toBe('40000.0000')
    expect(cn.taxAmount).toBe('4400.0000')
    expect(getReturnableLines(inv.id)[0]?.returnableQty).toBe('6.0000')

    const before = getStockLevel(item, ensureDefaultWarehouse().id)?.qty
    expect(before).toBe('90.0000')
    const posted = postCreditNote(cn.id)
    expect(posted.status).toBe('posted')
    expect(posted.totalBase).toBe('44400.0000')
    expect(getStockLevel(item, ensureDefaultWarehouse().id)?.qty).toBe('94.0000')
    expect(glByAccount('sales_credit_note', cn.id)).toEqual({
      '4200': '40000.0000',
      '2200': '4400.0000',
      '1200': '-44400.0000',
      '1300': '24000.0000',
      '5100': '-24000.0000',
    })
    const after = getInvoice(inv.id)
    expect(after?.amountCredited).toBe('44400.0000')
    expect(after?.balanceDue).toBe('66600.0000')
    expect(getARAgings({}).total).toBe('66600.0000')

    // Invoice cannot be voided while the credit note is live.
    expect(() => voidInvoice({ invoiceId: inv.id, voidedByUserId: null })).toThrow(
      /invoice_has_credit_notes/
    )
    // Paying the rest flips the invoice to paid.
    recordPayment({
      customerId: c,
      invoiceId: inv.id,
      amount: '66600',
      currencyCode: 'IDR',
      paidByUserId: null,
    })
    expect(getInvoice(inv.id)?.status).toBe('paid')

    // Voiding the credit note re-opens the invoice and takes the stock out again.
    const voided = voidCreditNote(cn.id)
    expect(voided.status).toBe('void')
    expect(getInvoice(inv.id)?.status).toBe('posted')
    expect(getInvoice(inv.id)?.balanceDue).toBe('44400.0000')
    expect(getStockLevel(item, ensureDefaultWarehouse().id)?.qty).toBe('90.0000')
    expect(Object.values(glByAccount('sales_credit_note_void', cn.id))).toContain('-40000.0000')
    expect(listCreditNotes({ invoiceId: inv.id })).toHaveLength(1)
  })

  it('a credit note covering the whole open balance marks the invoice paid', () => {
    const c = customer('C1')
    const item = stockedItem()
    const inv = postedInvoice(c, item, '2')
    const cn = createCreditNote({ invoiceId: inv.id, lines: [{ itemId: item, qty: '2' }] })
    postCreditNote(cn.id)
    expect(getInvoice(inv.id)?.status).toBe('paid')
    expect(getInvoice(inv.id)?.balanceDue).toBe('0.0000')
  })

  it('foreign-currency credit note credits AR at the invoice locked rate', () => {
    const c = createCustomer({
      code: 'USD1',
      name: 'Overseas',
      defaultCurrency: 'USD',
      createdByUserId: null,
    }).id
    const item = stockedItem()
    const inv = postInvoice({
      invoiceId: createInvoice({
        customerId: c,
        currencyCode: 'USD',
        fxRateLocked: '16000',
        lines: [{ itemId: item, qty: '2', unitPrice: '10' }],
        createdByUserId: null,
      }).id,
      postedByUserId: null,
    })
    const cn = createCreditNote({
      invoiceId: inv.id,
      lines: [{ itemId: item, qty: '1', restock: false }],
    })
    expect(cn.fxRateLocked).toBe('16000')
    postCreditNote(cn.id)
    expect(glByAccount('sales_credit_note', cn.id)).toEqual({
      '4200': '160000.0000',
      '1200': '-160000.0000',
    })
    expect(getInvoice(inv.id)?.balanceDueBase).toBe('160000.0000')
  })

  it('standalone credit note needs prices; handler maps errors', () => {
    const c = customer('C1')
    expect(() =>
      createCreditNote({ customerId: c, lines: [{ description: 'Potongan', qty: '1' }] })
    ).toThrow(/unit_price_required/)
    const cn = createCreditNote({
      customerId: c,
      lines: [{ description: 'Potongan harga', qty: '1', unitPrice: '5000', taxRate: '11' }],
    })
    expect(getCreditNote(cn.id)?.lines[0]?.restock).toBe(false)
    expect(handleSalesPostCreditNote({ creditNoteId: cn.id })).toMatchObject({ ok: true })
    expect(handleSalesPostCreditNote({ creditNoteId: cn.id })).toMatchObject({
      ok: false,
      code: 'SALES_INVALID_STATUS_TRANSITION',
    })
  })
})

describe('customer statement + summary', () => {
  it('builds opening balance, chronological rows and running balance', () => {
    const c = customer('C1', 10)
    const item = stockedItem()
    const t0 = now() - 40 * DAY
    const old = createInvoice({
      customerId: c,
      currencyCode: 'IDR',
      lines: [{ itemId: item, qty: '1', unitPrice: '10000' }],
      issuedAtUtc: t0,
      createdByUserId: null,
    })
    postInvoice({ invoiceId: old.id, postedByUserId: null })
    const recent = postedInvoice(c, item, '2') // 22 200, issued now
    const p = recordPayment({
      customerId: c,
      invoiceId: old.id,
      amount: '4000',
      currencyCode: 'IDR',
      paidAtUtc: now() - DAY,
      paidByUserId: null,
    })
    voidPayment({ paymentId: p.id, voidedByUserId: null })
    const cn = createCreditNote({ invoiceId: recent.id, lines: [{ itemId: item, qty: '1' }] })
    postCreditNote(cn.id)

    const st = getCustomerStatement({ customerId: c, from: now() - 10 * DAY })
    expect(st.openingBalanceBase).toBe('10000.0000') // the old invoice
    expect(st.rows.map((r) => r.refType)).toEqual([
      'payment',
      'invoice',
      'credit_note',
      'payment_void',
    ])
    expect(st.rows[0]?.credit).toBe('4000.0000')
    expect(st.rows.at(-1)?.balanceBase).toBe(st.closingBalanceBase)
    // 10 000 + 22 200 − 11 100 (credit note) = 21 100
    expect(st.closingBalanceBase).toBe('21100.0000')
    expect(st.closingBalances).toEqual([{ currencyCode: 'IDR', amount: '21100.0000' }])

    const summary = getCustomerSummary(c)
    expect(summary.outstandingBase).toBe('21100.0000')
    expect(summary.overdueBase).toBe('10000.0000') // old invoice due 30 days ago
    expect(summary.openDocumentCount).toBe(2)
    expect(summary.lastActivityAt).not.toBeNull()
  })
})

describe('list filters', () => {
  it('filters invoices by status, customer, date, overdue and search (escaped)', () => {
    const c1 = customer('C1')
    const c2 = createCustomer({ code: 'C2', name: 'PT 100% Jaya_Abadi', createdByUserId: null }).id
    const item = stockedItem()
    const overdue = createInvoice({
      customerId: c1,
      currencyCode: 'IDR',
      lines: [{ itemId: item, qty: '1', unitPrice: '1000' }],
      issuedAtUtc: now() - 60 * DAY,
      createdByUserId: null,
    })
    postInvoice({ invoiceId: overdue.id, postedByUserId: null })
    const draft = createInvoice({
      customerId: c2,
      currencyCode: 'IDR',
      lines: [{ itemId: item, qty: '1', unitPrice: '1000' }],
      createdByUserId: null,
    })
    expect(listInvoices({}).length).toBe(2)
    expect(listInvoices({ status: ['draft'] }).map((i) => i.id)).toEqual([draft.id])
    expect(listInvoices({ customerId: c1 }).map((i) => i.id)).toEqual([overdue.id])
    expect(listInvoices({ overdueOnly: true }).map((i) => i.id)).toEqual([overdue.id])
    expect(listInvoices({ from: now() - DAY }).map((i) => i.id)).toEqual([draft.id])
    expect(listInvoices({ search: '100%' }).map((i) => i.id)).toEqual([draft.id])
    expect(listInvoices({ search: 'a_A' }).map((i) => i.id)).toEqual([draft.id])
    expect(listInvoices({ search: '1%0' })).toHaveLength(0)
    expect(listInvoices({ search: overdue.documentNumber ?? '' }).map((i) => i.id)).toEqual([
      overdue.id,
    ])
  })

  it('IPC schemas accept the new filters and channels', () => {
    expect(validateIpcArgs('sales:listInvoices', {}).ok).toBe(true)
    expect(
      validateIpcArgs('sales:listInvoices', { status: ['posted'], overdueOnly: true, search: 'x' })
        .ok
    ).toBe(true)
    expect(
      validateIpcArgs('sales:recordPayment', {
        customerId: 'c',
        invoiceId: 'i',
        amount: '1',
        currencyCode: 'IDR',
        // Any ledger code passes the schema (main checks it is a cash account).
        cashAccountCode: 'KAS',
      }).ok
    ).toBe(false)
    expect(
      validateIpcArgs('sales:recordCustomerReceipt', {
        customerId: 'c',
        paidAtUtc: 1,
        cashAccountCode: '1110',
        allocations: [{ invoiceId: 'i', amount: '10' }],
      }).ok
    ).toBe(true)
    expect(validateIpcArgs('sales:createCreditNote', { lines: [] }).ok).toBe(false)
    expect(validateIpcArgs('search:global', { query: 'abc' }).ok).toBe(true)
  })
})
