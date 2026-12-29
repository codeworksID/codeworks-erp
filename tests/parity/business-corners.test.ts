/**
 * Parity — corners that span modules, ported from the main-process unit
 * tests (b1-purchasing-recurring-search, purchasing, list-limits,
 * company-context) before that code goes.
 *
 * Runs against the Rust core.
 *
 * Covered:
 *   - open receivables and payables of USD documents, with a payment and a
 *     return, equal the ledger on 1200 / 2100 and every aging report;
 *   - a bill with a deleted item posts nothing at all;
 *   - lists have no default row cap (UAT-04): 1,005 rows all come back;
 *   - each company exports to its own folder.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ADMIN_WINDOW, DAY, signInBoth } from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import { startWithHost } from './host-kit'
import { dbState, mainWarehouse, newItem, ok, type Row, receive, stockRow } from './inventory-kit'
import { ID } from './region-kit'

/** A few more than the old cap of 1,000. */
const MANY = 1_005

describe.each(BACKENDS)('business corners ($name backend)', (backend) => {
  let dataDir = ''

  beforeEach(async () => {
    dataDir = await startWithHost(backend, 'business')
    await backend.setNow(T0)
    await signInBoth(backend)
  })

  afterEach(async () => {
    await backend.stop()
  })

  const call = (channel: string, payload: unknown): Promise<Envelope> =>
    backend.invoke(channel, payload, ADMIN_WINDOW)
  const must = (channel: string, payload: unknown): Promise<Envelope> =>
    ok(backend, channel, payload)

  async function customer(name = 'Toko Maju'): Promise<string> {
    return ((await must('masters:saveCustomer', { name })).customer as { id: string }).id
  }

  async function supplier(name = 'PT Pemasok'): Promise<string> {
    return ((await must('masters:saveSupplier', { name })).supplier as { id: string }).id
  }

  async function newInvoice(payload: Row): Promise<string> {
    const res = await must('sales:createInvoice', payload)
    return (res.invoice as { id: string }).id
  }

  async function newBill(payload: Row): Promise<string> {
    const res = await must('purchasing:createVendorBill', payload)
    return (res.vendorBill as { id: string }).id
  }

  // ── AR / AP documents and the ledger ─────────────────────────────────────

  describe('USD documents and the ledger', () => {
    /** Debit minus credit of one account, from the trial balance. */
    async function ledger(code: string): Promise<string> {
      const res = await must('accounting:getTrialBalance', {})
      const row = (res.rows as Array<{ code: string; balance: string }>).find(
        (r) => r.code === code
      )
      return Number(row?.balance ?? 0).toFixed(4)
    }

    const negated = (value: string): string => (0 - Number(value)).toFixed(4)

    async function agingTotal(channel: string): Promise<string> {
      return ((await must(channel, { asOf: T0 + 1 })).aging as { total: string }).total
    }

    async function partyTotals(kind: 'ar' | 'ap') {
      const res = await must('reports:agingByParty', { kind, asOf: T0 + 1 })
      const report = res.report as {
        totals: { total: string }
        parties: Array<{ total: string }>
      }
      return { total: report.totals.total, parties: report.parties.map((p) => p.total) }
    }

    it('open balances equal the ledger after a payment and a return, for AR and AP', async () => {
      const warehouse = await mainWarehouse(backend)
      const item = await newItem(backend, { sku: 'SKU-1', name: 'Barang' })
      await receive(backend, item, warehouse, '50', '4000')
      const customerId = await customer()
      const supplierId = await supplier()

      const invoiceId = await newInvoice({
        customerId,
        currencyCode: 'USD',
        fxRateLocked: '15500',
        lines: [{ itemId: item, qty: '3', unitPrice: '7.33', taxRate: '11' }],
      })
      await must('sales:postInvoice', { invoiceId })
      await must('sales:recordPayment', {
        customerId,
        invoiceId,
        amount: '5',
        currencyCode: 'USD',
      })
      const credit = await must('sales:createCreditNote', {
        invoiceId,
        lines: [{ itemId: item, qty: '1' }],
      })
      await must('sales:postCreditNote', { creditNoteId: (credit.creditNote as Row).id })

      const billId = await newBill({
        supplierId,
        currencyCode: 'USD',
        fxRateLocked: '15750.33',
        lines: [{ itemId: item, qty: '4', unitCost: '3.33', taxRate: '11' }],
      })
      await must('purchasing:postVendorBill', { billId })
      await must('purchasing:recordPaymentMade', {
        supplierId,
        billId,
        amount: '2.5',
        currencyCode: 'USD',
      })
      const debit = await must('purchasing:createDebitNote', {
        billId,
        lines: [{ itemId: item, qty: '1' }],
      })
      await must('purchasing:postDebitNote', { debitNoteId: (debit.debitNote as Row).id })

      const invoice = (await must('sales:getInvoice', { id: invoiceId })).invoice as Row
      const bill = (await must('purchasing:getVendorBill', { id: billId })).vendorBill as Row
      // 24.41 − 5 − 8.14 = 11.27 USD; 14.79 − 2.5 − 3.70 = 8.59 USD.
      expect([invoice.total, invoice.balanceDue]).toEqual(['24.4100', '11.2700'])
      expect([bill.total, bill.balanceDue]).toEqual(['14.7900', '8.5900'])
      const ar = invoice.balanceDueBase as string
      const ap = bill.balanceDueBase as string
      expect([ar, ap]).toEqual(['174685.0000', '135295.3347'])

      expect(await ledger('1200')).toBe(ar)
      expect(await ledger('2100')).toBe(negated(ap))
      expect(await agingTotal('sales:getARAgings')).toBe(ar)
      expect(await agingTotal('purchasing:getAPAgings')).toBe(ap)
      expect(await agingTotal('accounting:getARAgings')).toBe(ar)
      expect(await agingTotal('accounting:getAPAgings')).toBe(ap)
      expect(await partyTotals('ar')).toEqual({ total: ar, parties: [ar] })
      expect(await partyTotals('ap')).toEqual({ total: ap, parties: [ap] })

      // Settling the rest clears the ledger to exactly zero.
      await must('sales:recordPayment', {
        customerId,
        invoiceId,
        amount: '11.27',
        currencyCode: 'USD',
      })
      await must('purchasing:recordPaymentMade', {
        supplierId,
        billId,
        amount: '8.59',
        currencyCode: 'USD',
      })
      expect([await ledger('1200'), await ledger('2100')]).toEqual(['0.0000', '0.0000'])
      expect((await partyTotals('ar')).parties).toEqual([])
      expect((await partyTotals('ap')).parties).toEqual([])
    })
  })

  // ── documents with a deleted item ────────────────────────────────────────

  describe('an item deleted before posting', () => {
    it('the bill posts nothing for any line and stays a draft', async () => {
      const warehouse = await mainWarehouse(backend)
      const kept = await newItem(backend, { sku: 'SKU-1', name: 'Tetap' })
      const gone = await newItem(backend, { sku: 'SKU-2', name: 'Dihapus' })
      const billId = await newBill({
        supplierId: await supplier(),
        currencyCode: 'IDR',
        lines: [
          { itemId: kept, qty: '5', unitCost: '10', taxRate: '0' },
          { itemId: gone, qty: '10', unitCost: '5', taxRate: '0' },
        ],
      })
      await must('inventory:softDeleteItem', { id: gone })

      const before = await dbState(backend)
      expect(await call('purchasing:postVendorBill', { billId })).toEqual({
        ok: false,
        code: 'PURCHASING_NOT_FOUND',
        message: `item_not_found: ${gone}`,
      })
      expect(await dbState(backend)).toEqual(before)
      expect(await stockRow(backend, kept, warehouse)).toBeUndefined()
      const bill = (await must('purchasing:getVendorBill', { id: billId })).vendorBill
      expect(bill).toMatchObject({ status: 'draft', postedAtUtc: null })
      // The draft can still be opened, corrected and posted.
      await must('purchasing:updateVendorBill', {
        billId,
        lines: [{ itemId: kept, qty: '5', unitCost: '10', taxRate: '0' }],
      })
      await must('purchasing:postVendorBill', { billId })
      expect(await stockRow(backend, kept, warehouse)).toEqual({
        qty: '5.0000',
        avg_cost: '10.0000',
      })
    })

    it('a posted bill can still be voided after its item was deleted', async () => {
      const warehouse = await mainWarehouse(backend)
      const item = await newItem(backend, { sku: 'SKU-1', name: 'Dihapus' })
      const billId = await newBill({
        supplierId: await supplier(),
        currencyCode: 'IDR',
        lines: [{ itemId: item, qty: '5', unitCost: '10', taxRate: '0' }],
      })
      await must('purchasing:postVendorBill', { billId })
      // The app refuses to delete an item with stock; older files can hold one.
      expect((await call('inventory:softDeleteItem', { id: item })).ok).toBe(false)
      await backend.exec('UPDATE items SET deleted_at = ? WHERE id = ?', [T0, item])
      await must('purchasing:voidVendorBill', { billId })
      expect(await stockRow(backend, item, warehouse)).toMatchObject({ qty: '0.0000' })
    })
  })

  // ── lists past 1,000 rows ────────────────────────────────────────────────

  describe('lists past 1,000 rows', () => {
    /** One INSERT … SELECT over the numbers 0 … MANY − 1 (as `n`). */
    async function fill(insert: string, select: string, params: unknown[] = []): Promise<void> {
      await backend.exec(
        `WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM seq WHERE n < ${MANY - 1})
         INSERT INTO ${insert} SELECT ${select} FROM seq`,
        params
      )
    }

    it('customers, suppliers, items, documents and journal entries all come back', async () => {
      const at = T0 - DAY
      await fill(
        'customers (id, code, name, default_currency, created_at, updated_at)',
        `'c' || n, printf('C-%04d', n), 'Volume Customer ' || n, 'IDR', ${at}, ${at}`
      )
      await fill(
        'suppliers (id, code, name, default_currency, created_at, updated_at)',
        `'s' || n, printf('S-%04d', n), 'Volume Supplier ' || n, 'IDR', ${at}, ${at}`
      )
      await fill(
        'items (id, sku, name, created_at, updated_at)',
        `'i' || n, printf('SKU-%04d', n), 'Volume Item ' || n, ${at}, ${at}`
      )
      await fill(
        `sales_invoices (id, customer_id, currency_code, fx_rate_locked, subtotal, tax_amount, total, status,
           created_at, updated_at, document_number, issued_at_utc)`,
        `'inv' || n, 'c' || n, 'IDR', '1', '10', '0', '10', 'draft', ${at} + n, ${at}, 'INV-' || n, ${at}`
      )
      await fill(
        `vendor_bills (id, supplier_id, currency_code, fx_rate_locked, subtotal, tax_amount, total, status,
           created_at, updated_at, document_number, issued_at_utc)`,
        `'bill' || n, 's' || n, 'IDR', '1', '10', '0', '10', 'draft', ${at} + n, ${at}, 'BILL-' || n, ${at}`
      )
      await fill(
        'journal_entries (id, ts_utc, memo, ref_type, ref_id, created_at)',
        `'je' || n, ${at} + n, 'entry ' || n, 'manual', NULL, ${at}`
      )

      const lists: Array<[string, string]> = [
        ['masters:listCustomers', 'customers'],
        ['masters:listSuppliers', 'suppliers'],
        ['inventory:listItems', 'items'],
        ['sales:listInvoices', 'invoices'],
        ['purchasing:listVendorBills', 'vendorBills'],
        ['accounting:listJournalEntries', 'entries'],
      ]
      for (const [channel, key] of lists) {
        const rows = (await must(channel, {}))[key] as Array<{ id: string }>
        expect(rows, channel).toHaveLength(MANY)
        expect(new Set(rows.map((r) => r.id)).size, channel).toBe(MANY)
        // An explicit limit still slices.
        expect((await must(channel, { limit: 10 }))[key], channel).toHaveLength(10)
      }
      const customers = (await must('masters:listCustomers', {})).customers as Row[]
      expect(customers.some((c) => c.name === 'Volume Customer 1004')).toBe(true)
    })
  })

  // ── export folders ───────────────────────────────────────────────────────

  describe('export folders per company', () => {
    it('company 1 keeps exports/, the others write to exports/company-N', async () => {
      const exportsDir = join(dataDir, 'exports')

      /** An invoice and a bill of the current company, exported. */
      async function exportBoth(label: string) {
        const item = await newItem(backend, { sku: 'SKU-1', name: 'Barang' })
        const invoiceId = await newInvoice({
          customerId: await customer(`Pelanggan ${label}`),
          currencyCode: 'IDR',
          lines: [{ itemId: item, qty: '1', unitPrice: '10' }],
        })
        const billId = await newBill({
          supplierId: await supplier(`Pemasok ${label}`),
          currencyCode: 'IDR',
          lines: [{ itemId: item, qty: '1', unitCost: '10' }],
        })
        const invoice = await must('sales:generateInvoicePdf', { invoiceId })
        const bill = await must('purchasing:generateBillPdf', { billId })
        return {
          invoiceId,
          billId,
          invoice: invoice.path as string,
          bill: bill.path as string,
        }
      }

      const first = await exportBoth('Satu')
      const firstFiles = [`invoice-${first.invoiceId}.html`, `vendor-bill-${first.billId}.html`]
      expect([first.invoice, first.bill]).toEqual(firstFiles.map((f) => join(exportsDir, f)))
      await must('companies:create', { name: 'Beta', ...ID })
      await must('companies:switch', { companyId: 2 })
      expect(existsSync(join(exportsDir, 'company-2'))).toBe(false)
      const second = await exportBoth('Dua')
      const secondFiles = [`invoice-${second.invoiceId}.html`, `vendor-bill-${second.billId}.html`]
      expect([second.invoice, second.bill]).toEqual(
        secondFiles.map((f) => join(exportsDir, 'company-2', f))
      )
      expect(readdirSync(exportsDir).sort()).toEqual(['company-2', ...firstFiles].sort())
      expect(readdirSync(join(exportsDir, 'company-2')).sort()).toEqual([...secondFiles].sort())
      for (const [paths, own, other] of [
        [first, 'Satu', 'Dua'],
        [second, 'Dua', 'Satu'],
      ] as const) {
        const html = readFileSync(paths.invoice, 'utf8') + readFileSync(paths.bill, 'utf8')
        expect(html).toContain(`Pelanggan ${own}`)
        expect(html).toContain(`Pemasok ${own}`)
        expect(html).not.toContain(` ${other}`)
      }
      // Back in company 1 the folder is the old one again.
      await must('companies:switch', { companyId: 1 })
      const again = await must('sales:generateInvoicePdf', { invoiceId: first.invoiceId })
      expect(again.path).toBe(first.invoice)
    })
  })
})
