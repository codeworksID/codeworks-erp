/**
 * Phase-1 (B1): purchasing mirror (bill dates/terms, draft edit/delete,
 * supplier payments, debit notes, supplier statement + summary), aging ↔
 * GL agreement, default-warehouse posting, recurring invoices, global
 * search, party-summary handlers.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  listOpenPayables,
  listOpenReceivables,
  seedChartOfAccounts,
} from '../src/main/accounting/service'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import {
  createItem,
  ensureDefaultWarehouse,
  getStockLevel,
  receiveStock,
} from '../src/main/inventory/service'
import {
  handleMastersGetCustomerSummary,
  handleMastersGetSupplierSummary,
} from '../src/main/ipc/masters-handler'
import { handleRecurringCreate, handleSearchGlobal } from '../src/main/ipc/recurring-handler'
import { createCustomer, createSupplier } from '../src/main/masters/service'
import {
  createDebitNote,
  getReturnableBillLines,
  postDebitNote,
  voidDebitNote,
} from '../src/main/purchasing/debit-notes'
import {
  createPurchaseOrder,
  createVendorBill,
  deleteVendorBill,
  getAPAgings,
  getPurchaseOrder,
  getVendorBill,
  listOpenBills,
  listVendorBills,
  postVendorBill,
  recordPaymentMade,
  recordSupplierPayment,
  updatePurchaseOrderStatus,
  updateVendorBill,
} from '../src/main/purchasing/service'
import { getSupplierStatement } from '../src/main/purchasing/statement'
import {
  advanceDate,
  createRecurring,
  deleteRecurring,
  listRecurring,
  runDueRecurringInvoices,
  updateRecurring,
} from '../src/main/recurring/service'
import { createCreditNote, postCreditNote } from '../src/main/sales/credit-notes'
import {
  createInvoice,
  getARAgings,
  getInvoice,
  listInvoices,
  postInvoice,
  recordPayment,
} from '../src/main/sales/service'
import { globalSearch } from '../src/main/search/service'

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

function supplier(code = 'S1', terms?: number): string {
  return createSupplier({
    code,
    name: `PT Pemasok ${code}`,
    ...(terms !== undefined ? { paymentTermsDays: terms } : {}),
    createdByUserId: null,
  }).id
}

function item(sku = 'SKU-1'): string {
  return createItem({ sku, name: `Barang ${sku}`, defaultCost: '5000', createdByUserId: null }).id
}

/** Posted IDR bill: qty × 5 000 + 11% PPN. */
function postedBill(supplierId: string, itemId: string, qty = '10') {
  const b = createVendorBill({
    supplierId,
    currencyCode: 'IDR',
    lines: [{ itemId, qty, unitCost: '5000', taxRate: '11' }],
    createdByUserId: null,
  })
  return postVendorBill({ billId: b.id, postedByUserId: null })
}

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

describe('vendor bills: dates, terms, draft editing', () => {
  it('defaults due date from supplier terms; update / delete drafts release the PO', () => {
    const s = supplier('S1', 21)
    const it1 = item()
    const po = createPurchaseOrder({ supplierId: s, currencyCode: 'IDR', createdByUserId: null })
    updatePurchaseOrderStatus(po.id, 'sent')
    updatePurchaseOrderStatus(po.id, 'confirmed')
    const issued = now() - 2 * DAY
    const bill = createVendorBill({
      supplierId: s,
      currencyCode: 'IDR',
      purchaseOrderId: po.id,
      issuedAtUtc: issued,
      lines: [{ itemId: it1, qty: '1', unitCost: '1000' }],
      createdByUserId: null,
    })
    expect(bill.dueAtUtc).toBe(issued + 21 * DAY)
    expect(bill.supplierName).toBe('PT Pemasok S1')
    expect(getPurchaseOrder(po.id)?.status).toBe('billed')

    const upd = updateVendorBill({
      billId: bill.id,
      purchaseOrderId: null,
      lines: [{ itemId: it1, qty: '2', unitCost: '1500', taxRate: '11' }],
    })
    expect(upd.total).toBe('3330.0000')
    expect(upd.purchaseOrderId).toBeNull()
    expect(getPurchaseOrder(po.id)?.status).toBe('confirmed')

    deleteVendorBill(bill.id)
    expect(getVendorBill(bill.id)).toBeNull()
    expect(() => deleteVendorBill(postedBill(s, it1).id)).toThrow(/not_draft/)
  })

  it('list filters work for bills', () => {
    const s1 = supplier('S1')
    const s2 = supplier('S2')
    const it1 = item()
    const b1 = postedBill(s1, it1)
    createVendorBill({
      supplierId: s2,
      currencyCode: 'IDR',
      lines: [{ itemId: it1, qty: '1', unitCost: '1' }],
      createdByUserId: null,
    })
    expect(listVendorBills({ supplierId: s1 }).map((b) => b.id)).toEqual([b1.id])
    expect(listVendorBills({ status: ['posted'] }).map((b) => b.id)).toEqual([b1.id])
    expect(listVendorBills({ search: 'Pemasok S2' })).toHaveLength(1)
  })
})

describe('supplier payments + debit notes', () => {
  it('recordSupplierPayment allocates across bills with the chosen cash account', () => {
    const s = supplier()
    const it1 = item()
    const a = postedBill(s, it1, '1') // 5 550
    const b = postedBill(s, it1, '2') // 11 100
    const res = recordSupplierPayment({
      supplierId: s,
      paidAtUtc: now() - DAY,
      cashAccountCode: '1110',
      allocations: [
        { billId: a.id, amount: '5550' },
        { billId: b.id, amount: '1100' },
      ],
    })
    expect(res.vendorBills.map((v) => v.status)).toEqual(['paid', 'posted'])
    expect(glByAccount('payment_made', res.payments[1]?.id ?? '')).toEqual({
      '2100': '1100.0000',
      '1110': '-1100.0000',
    })
    expect(listOpenBills(s).map((x) => x.id)).toEqual([b.id])
  })

  it('debit note: returnable qty, GL, stock out at bill cost, bill balance, void', () => {
    const s = supplier()
    const it1 = item()
    const bill = postedBill(s, it1, '10') // 50 000 + 5 500
    const wh = ensureDefaultWarehouse().id
    expect(getStockLevel(it1, wh)?.qty).toBe('10.0000')
    expect(() => createDebitNote({ billId: bill.id, lines: [{ itemId: it1, qty: '11' }] })).toThrow(
      /qty_exceeds_returnable/
    )
    const dn = createDebitNote({ billId: bill.id, lines: [{ itemId: it1, qty: '3' }] })
    expect(dn.documentNumber).toMatch(/^DN-/)
    expect(getReturnableBillLines(bill.id)[0]?.returnableQty).toBe('7.0000')
    postDebitNote(dn.id)
    expect(getStockLevel(it1, wh)?.qty).toBe('7.0000')
    expect(glByAccount('purchase_debit_note', dn.id)).toEqual({
      '2100': '16650.0000',
      '1300': '-15000.0000',
      '1400': '-1650.0000',
    })
    expect(getVendorBill(bill.id)?.balanceDue).toBe('38850.0000')
    expect(getAPAgings({}).total).toBe('38850.0000')

    voidDebitNote(dn.id)
    expect(getStockLevel(it1, wh)?.qty).toBe('10.0000')
    expect(getVendorBill(bill.id)?.balanceDue).toBe('55500.0000')
  })

  it('supplier statement + summary', () => {
    const s = supplier('S1', 10)
    const it1 = item()
    const bill = postedBill(s, it1, '2') // 11 100
    recordPaymentMade({
      supplierId: s,
      billId: bill.id,
      amount: '1100',
      currencyCode: 'IDR',
      paidByUserId: null,
    })
    const dn = createDebitNote({ billId: bill.id, lines: [{ itemId: it1, qty: '1' }] })
    postDebitNote(dn.id)
    const st = getSupplierStatement({ supplierId: s })
    expect(st.rows.map((r) => r.refType)).toEqual(['invoice', 'payment', 'credit_note'])
    expect(st.rows[0]?.credit).toBe('11100.0000') // AP: bill is a credit
    expect(st.rows[1]?.debit).toBe('1100.0000')
    expect(st.closingBalanceBase).toBe('4450.0000') // 11 100 − 1 100 − 5 550
    const res = handleMastersGetSupplierSummary({ supplierId: s })
    expect(res).toMatchObject({
      ok: true,
      summary: { outstandingBase: '4450.0000', openDocumentCount: 1 },
    })
    expect(handleMastersGetSupplierSummary({ supplierId: 'nope' })).toMatchObject({
      ok: false,
      code: 'MASTERS_SUPPLIER_NOT_FOUND',
    })
  })
})

describe('aging agrees with the GL open-item core; default warehouse', () => {
  it('per-document balanceDueBase equals the GL open items (AR + AP, incl. notes)', () => {
    const c = createCustomer({ code: 'C1', name: 'Toko', createdByUserId: null }).id
    const s = supplier()
    const it1 = item()
    receiveStock({
      itemId: it1,
      warehouseId: ensureDefaultWarehouse().id,
      qty: '50',
      unitCost: '4000',
      createdByUserId: null,
    })
    const inv = postInvoice({
      invoiceId: createInvoice({
        customerId: c,
        currencyCode: 'USD',
        fxRateLocked: '15500',
        lines: [{ itemId: it1, qty: '3', unitPrice: '7.33', taxRate: '11' }],
        createdByUserId: null,
      }).id,
      postedByUserId: null,
    })
    recordPayment({
      customerId: c,
      invoiceId: inv.id,
      amount: '5',
      currencyCode: 'USD',
      paidByUserId: null,
    })
    postCreditNote(createCreditNote({ invoiceId: inv.id, lines: [{ itemId: it1, qty: '1' }] }).id)
    const bill = postedBill(s, it1, '4')
    postDebitNote(createDebitNote({ billId: bill.id, lines: [{ itemId: it1, qty: '1' }] }).id)

    const ar = listOpenReceivables(now() + 1)
    expect(ar.map((o) => o.open.toFixed(4))).toEqual([getInvoice(inv.id)?.balanceDueBase])
    const ap = listOpenPayables(now() + 1)
    expect(ap.map((o) => o.open.toFixed(4))).toEqual([getVendorBill(bill.id)?.balanceDueBase])
    expect(getARAgings({}).total).toBe(getInvoice(inv.id)?.balanceDueBase)
  })

  it('posting uses the warehouse flagged is_default', () => {
    const it1 = item()
    getDb()
      .prepare(
        "INSERT INTO warehouses (id, code, name, is_default) VALUES ('wh2', 'WH2', 'Gudang 2', 0)"
      )
      .run()
    getDb()
      .prepare("UPDATE warehouses SET is_default = CASE WHEN id = 'wh2' THEN 1 ELSE 0 END")
      .run()
    const bill = postedBill(supplier(), it1, '5')
    expect(getStockLevel(it1, 'wh2')?.qty).toBe('5.0000')
    // A return leaves the same warehouse even if the default changes later.
    getDb()
      .prepare("UPDATE warehouses SET is_default = CASE WHEN id = 'wh2' THEN 0 ELSE 1 END")
      .run()
    postDebitNote(createDebitNote({ billId: bill.id, lines: [{ itemId: it1, qty: '2' }] }).id)
    expect(getStockLevel(it1, 'wh2')?.qty).toBe('3.0000')
  })
})

describe('recurring invoices', () => {
  function setup() {
    const c = createCustomer({ code: 'C1', name: 'Langganan', createdByUserId: null }).id
    const it1 = item()
    return { c, it1 }
  }

  it('advanceDate clamps monthly to month end; weekly adds 7 days', () => {
    expect(advanceDate('2026-01-31', 'monthly')).toBe('2026-02-28')
    expect(advanceDate('2026-12-15', 'monthly')).toBe('2027-01-15')
    expect(advanceDate('2026-02-25', 'weekly')).toBe('2026-03-04')
  })

  it('runDue creates drafts for due occurrences (catch-up), advances and respects end date', () => {
    const { c, it1 } = setup()
    const t = createRecurring({
      customerId: c,
      currencyCode: 'IDR',
      lines: [{ itemId: it1, qty: '1', unitPrice: '250000', taxRate: '11' }],
      interval: 'monthly',
      nextRunDate: '2026-01-10',
      endDate: '2026-03-10',
    })
    const res = runDueRecurringInvoices({ today: '2026-02-15' })
    expect(res.errors).toEqual([])
    expect(res.created.map((x) => x.runDate)).toEqual(['2026-01-10', '2026-02-10'])
    expect(listInvoices({ status: ['draft'] })).toHaveLength(2)
    expect(listRecurring()[0]?.nextRunDate).toBe('2026-03-10')
    // Idempotent for the same day.
    expect(runDueRecurringInvoices({ today: '2026-02-15' }).created).toHaveLength(0)
    const last = runDueRecurringInvoices({ today: '2026-12-31' })
    expect(last.created.map((x) => x.runDate)).toEqual(['2026-03-10'])
    const after = listRecurring()[0]
    expect(after?.isActive).toBe(false)
    expect(after?.lastInvoiceId).toBe(last.created[0]?.invoiceId)
    const inv = getInvoice(last.created[0]?.invoiceId ?? '')
    expect(inv?.status).toBe('draft')
    expect(inv?.total).toBe('277500.0000')
    updateRecurring({ id: t.id, isActive: true, endDate: null })
    deleteRecurring(t.id)
    expect(listRecurring()).toHaveLength(0)
  })

  it('a failing template does not block others; handler validates input', () => {
    const { c, it1 } = setup()
    const good = createRecurring({
      customerId: c,
      currencyCode: 'IDR',
      lines: [{ itemId: it1, qty: '1', unitPrice: '1000' }],
      interval: 'weekly',
      nextRunDate: '2026-01-01',
    })
    const c2 = createCustomer({ code: 'C2', name: 'Hilang', createdByUserId: null }).id
    const bad = createRecurring({
      customerId: c2,
      currencyCode: 'IDR',
      lines: [{ itemId: it1, qty: '1', unitPrice: '1000' }],
      interval: 'weekly',
      nextRunDate: '2026-01-01',
    })
    getDb().prepare('UPDATE customers SET deleted_at = 1 WHERE id = ?').run(c2)
    const res = runDueRecurringInvoices({ today: '2026-01-01' })
    expect(res.created.map((x) => x.templateId)).toEqual([good.id])
    expect(res.errors.map((e) => e.templateId)).toEqual([bad.id])
    expect(
      handleRecurringCreate({
        customerId: c,
        currencyCode: 'IDR',
        lines: [{ itemId: it1, qty: '1', unitPrice: '1' }],
        interval: 'monthly',
        nextRunDate: '2026-02-30',
      })
    ).toMatchObject({ ok: false, code: 'RECURRING_INVALID_INPUT' })
  })

  it('updating a template lines changes what the next run generates', () => {
    const { c, it1 } = setup()
    const t = createRecurring({
      customerId: c,
      currencyCode: 'IDR',
      lines: [{ itemId: it1, qty: '1', unitPrice: '1000', taxRate: '11' }],
      interval: 'weekly',
      nextRunDate: '2099-12-31',
    })
    // Edit the lines BEFORE the next due run.
    const it2 = item('SKU-2')
    const updated = updateRecurring({
      id: t.id,
      lines: [
        { itemId: it2, qty: '3', unitPrice: '5000', taxRate: '11' },
        { itemId: it1, qty: '2', unitPrice: '2500', taxRate: '11' },
      ],
    })
    expect(updated.lines).toEqual([
      { itemId: it2, qty: '3', unitPrice: '5000', taxRate: '11' },
      { itemId: it1, qty: '2', unitPrice: '2500', taxRate: '11' },
    ])
    // Now run due; the generated invoice must reflect the updated lines
    // (qty × price with PPN), not the original single-line draft.
    const res = runDueRecurringInvoices({ today: '2099-12-31' })
    expect(res.errors).toEqual([])
    expect(res.created).toHaveLength(1)
    const invoice = getInvoice(res.created[0]?.invoiceId ?? '')
    expect(invoice).toBeDefined()
    // 3 × 5000 + 2 × 2500 = 20 000; + 11% PPN = 22 200.
    expect(invoice?.subtotal).toBe('20000.0000')
    expect(invoice?.taxAmount).toBe('2200.0000')
    expect(invoice?.total).toBe('22200.0000')
    expect(listInvoices({ status: ['draft'] })).toHaveLength(1)
  })
})

describe('global search', () => {
  it('finds customers, items and documents; escapes LIKE wildcards', () => {
    const c = createCustomer({
      code: 'CUST-77',
      name: 'Toko Maju_Jaya',
      email: 'maju@contoh.id',
      phone: '0812-999',
      createdByUserId: null,
    }).id
    createCustomer({ code: 'CUST-78', name: 'Toko MajuXJaya', createdByUserId: null })
    const it1 = createItem({ sku: 'BRG-100%', name: 'Kabel', createdByUserId: null }).id
    const inv = createInvoice({
      customerId: c,
      currencyCode: 'IDR',
      lines: [{ itemId: it1, qty: '1', unitPrice: '1' }],
      createdByUserId: null,
    })
    const byName = globalSearch({ query: 'maju_jaya' })
    const customers = byName.find((g) => g.entity === 'customer')?.hits ?? []
    expect(customers.map((h) => h.id)).toEqual([c]) // '_' is literal, not a wildcard
    expect(byName.find((g) => g.entity === 'invoice')?.hits[0]).toMatchObject({
      id: inv.id,
      route: 'invoiceDetail',
      status: 'draft',
    })
    expect(globalSearch({ query: '0812-999' })[0]?.entity).toBe('customer')
    expect(globalSearch({ query: '100%' }).find((g) => g.entity === 'item')?.hits[0]).toMatchObject(
      {
        id: it1,
        route: 'itemDetail',
      }
    )
    expect(globalSearch({ query: inv.documentNumber ?? '' })[0]?.hits[0]?.id).toBe(inv.id)
    expect(handleSearchGlobal({ query: '   ' })).toEqual({ ok: true, groups: [] })
    expect(handleMastersGetCustomerSummary({ customerId: c })).toMatchObject({ ok: true })
  })
})
