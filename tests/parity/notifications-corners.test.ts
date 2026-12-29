/**
 * Parity — corner cases for notifications:list.
 *
 * Runs against the Rust core.
 *
 * Covered: receivable/payable account fallback by name (LIKE patterns,
 * TEXT code order, inactive accounts, no account), journal filtering
 * (future entries, ts == now, unknown ref types, voids, unlinked or
 * missing documents, mapped ids that are not mapped rows), document
 * filters and 4-dp display of tiny balances, empty fx rate, 20-significant-
 * digit sums, tie ordering with localeCompare and stable top-5, the payable
 * mapping and the 7-day window edges, low stock beyond 10 items with
 * BINARY sku order and unrounded comparison, stale drafts at the cutoff,
 * across tables and beyond 10, recurring invoices compared as strings
 * with JavaScript date roll-over, the local-date boundary and beyond 10,
 * and decimal parse failures.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DAY,
  insertAccount,
  insertBill,
  insertCreditNote,
  insertCustomer,
  insertDebitNote,
  insertInvoice,
  insertItem,
  insertJournal,
  insertPaymentMade,
  insertPaymentReceived,
  insertRecurring,
  insertSalesOrder,
  insertStockLevel,
  insertSupplier,
  insertWarehouse,
  invokeOutcome,
  STAFF_WINDOW,
  signInBoth,
} from './fixtures'
import { BACKENDS, type Backend, login, STAFF, T0 } from './harness'

interface Entry {
  id: string
  label: string
  sublabel: string | null
  amount: string | null
  dateUtc: number | null
  days: number | null
  qty?: string
}
interface Notification {
  kind: string
  count: number
  total: string | null
  entries: Entry[]
}

function localMidnight(date: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  return Math.floor(new Date(y, m - 1, d).getTime() / 1000)
}

async function list(backend: Backend): Promise<Record<string, Notification>> {
  const res = await backend.invoke('notifications:list', {}, STAFF_WINDOW)
  expect(res.ok, JSON.stringify(res)).toBe(true)
  return Object.fromEntries((res.notifications as Notification[]).map((n) => [n.kind, n]))
}

async function invoiceOn(
  backend: Backend,
  id: string,
  accountId: string,
  amount: string,
  dueAt: number | null,
  extra: Partial<Parameters<typeof insertInvoice>[1]> = {}
) {
  await insertInvoice(backend, {
    id,
    customerId: 'c1',
    number: `INV-${id}`,
    total: amount,
    status: 'posted',
    postedAt: T0 - 20 * DAY,
    dueAt,
    createdAt: T0 - 20 * DAY,
    ...extra,
  })
  await insertJournal(backend, {
    id: `j-${id}`,
    ts: T0 - 20 * DAY,
    refType: 'sales_invoice',
    refId: id,
    lines: [{ id: `l-${id}`, accountId, debit: amount }],
  })
}

describe.each(BACKENDS)('notifications corners ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    await signInBoth(backend)
    await insertCustomer(backend, { id: 'c1', code: 'C1', name: 'Alpha', at: T0 - 99 * DAY })
    await insertCustomer(backend, { id: 'c2', code: 'C2', name: 'Beta', at: T0 - 99 * DAY })
    await insertSupplier(backend, { id: 's1', code: 'S1', name: 'Gamma', at: T0 - 99 * DAY })
  })

  afterEach(async () => {
    await backend.stop()
  })

  describe('receivable and payable accounts', () => {
    it('falls back by name, ordering codes as text', async () => {
      await insertAccount(backend, {
        id: 'acc-x',
        code: '1300',
        name: 'Piutang Karyawan',
        type: 'asset',
      })
      await insertAccount(backend, {
        id: 'acc-y',
        code: '1050',
        name: 'Solar Prepaid',
        type: 'asset',
      })
      await insertAccount(backend, {
        id: 'acc-z',
        code: '999',
        name: 'Accounts Receivable',
        type: 'asset',
      })
      await invoiceOn(backend, 'i1', 'acc-y', '100', T0 - DAY)
      await invoiceOn(backend, 'i2', 'acc-x', '200', T0 - DAY)
      await invoiceOn(backend, 'i3', 'acc-z', '300', T0 - DAY)
      const n = await list(backend)
      expect(n.overdueInvoices).toMatchObject({ count: 1, total: '100.0000' })
      expect(n.overdueInvoices?.entries.map((e) => e.id)).toEqual(['i1'])
    })

    it("needs a space after 'ar', ignores is_active for the code match, and omits the kind with no account", async () => {
      await insertAccount(backend, { id: 'a1', code: '1100', name: 'Akun AR', type: 'asset' })
      await insertAccount(backend, { id: 'a2', code: '1110', name: 'AR Dagang', type: 'asset' })
      await invoiceOn(backend, 'i1', 'a1', '100', T0 - DAY)
      await invoiceOn(backend, 'i2', 'a2', '200', T0 - DAY)
      expect((await list(backend)).overdueInvoices).toMatchObject({ count: 1, total: '200.0000' })

      await insertAccount(backend, { id: 'old', code: '1200', name: 'Old AR', type: 'asset' })
      await backend.exec("UPDATE chart_of_accounts SET is_active = 0 WHERE id = 'old'")
      await invoiceOn(backend, 'i3', 'old', '300', T0 - DAY)
      expect((await list(backend)).overdueInvoices).toMatchObject({ count: 1, total: '300.0000' })

      await insertAccount(backend, {
        id: 'ap2',
        code: '2200',
        name: 'Hutang Pajak',
        type: 'liability',
      })
      await insertAccount(backend, {
        id: 'ap1',
        code: '2050',
        name: 'Accounts Payable',
        type: 'liability',
      })
      for (const [id, acc, amount] of [
        ['b1', 'ap2', '10'],
        ['b2', 'ap1', '20'],
      ] as const) {
        await insertBill(backend, {
          id,
          supplierId: 's1',
          number: `BILL-${id}`,
          total: amount,
          status: 'posted',
          postedAt: T0 - 5 * DAY,
          dueAt: T0 + DAY,
          createdAt: T0 - 5 * DAY,
        })
        await insertJournal(backend, {
          id: `j-${id}`,
          ts: T0 - 5 * DAY,
          refType: 'vendor_bill',
          refId: id,
          lines: [{ id: `l-${id}`, accountId: acc, credit: amount }],
        })
      }
      expect((await list(backend)).billsDueSoon).toMatchObject({ count: 1, total: '20.0000' })
    })

    it('omits overdue invoices entirely when no receivable account exists', async () => {
      await insertAccount(backend, { id: 'kas', code: '1000', name: 'Kas', type: 'asset' })
      await insertAccount(backend, { id: 'ap', code: '2100', name: 'Hutang', type: 'liability' })
      await invoiceOn(backend, 'i1', 'kas', '100', T0 - DAY)
      await insertBill(backend, {
        id: 'b1',
        supplierId: 's1',
        number: 'BILL-b1',
        total: '50',
        status: 'posted',
        postedAt: T0 - 5 * DAY,
        dueAt: T0 + DAY,
        createdAt: T0 - 5 * DAY,
      })
      await insertJournal(backend, {
        id: 'j-b1',
        ts: T0 - 5 * DAY,
        refType: 'vendor_bill',
        refId: 'b1',
        lines: [{ id: 'l-b1', accountId: 'ap', credit: '50' }],
      })
      const n = await list(backend)
      expect(Object.keys(n)).toEqual(['billsDueSoon'])
      expect(n.billsDueSoon?.entries).toEqual([
        {
          id: 'b1',
          refType: 'vendor_bill',
          label: 'BILL-b1',
          sublabel: 'Gamma',
          amount: '50.0000',
          dateUtc: T0 + DAY,
          days: 1,
        },
      ])
    })
  })

  describe('journal and document filters', () => {
    beforeEach(async () => {
      await insertAccount(backend, { id: 'ar', code: '1200', name: 'Piutang', type: 'asset' })
      await insertAccount(backend, { id: 'ap', code: '2100', name: 'Hutang', type: 'liability' })
    })

    it('counts only listed ref types up to now, applying voids and mapped rows', async () => {
      for (const [id, amount] of [
        ['i1', '1000'],
        ['i3', '300'],
        ['i4', '250'],
      ] as const) {
        await invoiceOn(backend, id, 'ar', amount, T0 - 10 * DAY)
      }
      await insertPaymentReceived(backend, {
        id: 'pf',
        customerId: 'c1',
        invoiceId: 'i1',
        amount: '1000',
        paidAt: T0,
      })
      await insertJournal(backend, {
        id: 'j-future',
        ts: T0 + DAY,
        refType: 'payment_received',
        refId: 'pf',
        lines: [{ id: 'l-f', accountId: 'ar', credit: '1000' }],
      })
      await insertJournal(backend, {
        id: 'j-manual',
        ts: T0 - DAY,
        refType: 'manual',
        refId: 'i1',
        lines: [{ id: 'l-m', accountId: 'ar', credit: '400' }],
      })
      await insertPaymentReceived(backend, {
        id: 'p2',
        customerId: 'c1',
        invoiceId: 'i1',
        amount: '100',
        paidAt: T0,
      })
      await insertJournal(backend, {
        id: 'j-p2',
        ts: T0,
        refType: 'payment_received',
        refId: 'p2',
        lines: [{ id: 'l-p2', accountId: 'ar', credit: '100' }],
      })
      await invoiceOn(backend, 'i2', 'ar', '500', T0 - 10 * DAY)
      await insertJournal(backend, {
        id: 'j-i2v',
        ts: T0 - DAY,
        refType: 'sales_invoice_void',
        refId: 'i2',
        lines: [{ id: 'l-i2v', accountId: 'ar', credit: '500' }],
      })
      await insertPaymentReceived(backend, {
        id: 'p3',
        customerId: 'c1',
        invoiceId: 'i3',
        amount: '300',
        paidAt: T0 - 5 * DAY,
      })
      await insertJournal(backend, {
        id: 'j-p3',
        ts: T0 - 5 * DAY,
        refType: 'payment_received',
        refId: 'p3',
        lines: [{ id: 'l-p3', accountId: 'ar', credit: '300' }],
      })
      await insertJournal(backend, {
        id: 'j-p3v',
        ts: T0 - 4 * DAY,
        refType: 'payment_received_void',
        refId: 'p3',
        lines: [{ id: 'l-p3v', accountId: 'ar', debit: '300' }],
      })
      await insertCreditNote(backend, {
        id: 'cn4',
        customerId: 'c1',
        invoiceId: 'i4',
        number: 'CN4',
        total: '250',
        status: 'posted',
        postedAt: T0 - 5 * DAY,
        createdAt: T0 - 5 * DAY,
      })
      await insertJournal(backend, {
        id: 'j-cn4',
        ts: T0 - 5 * DAY,
        refType: 'sales_credit_note',
        refId: 'cn4',
        lines: [{ id: 'l-cn4', accountId: 'ar', credit: '250' }],
      })
      await insertJournal(backend, {
        id: 'j-cn4v',
        ts: T0 - 4 * DAY,
        refType: 'sales_credit_note_void',
        refId: 'cn4',
        lines: [{ id: 'l-cn4v', accountId: 'ar', debit: '50' }],
      })
      await insertCreditNote(backend, {
        id: 'cn0',
        customerId: 'c1',
        invoiceId: null,
        number: 'CN0',
        total: '777',
        status: 'posted',
        postedAt: T0 - 5 * DAY,
        createdAt: T0 - 5 * DAY,
      })
      await insertJournal(backend, {
        id: 'j-cn0',
        ts: T0 - 5 * DAY,
        refType: 'sales_credit_note',
        refId: 'cn0',
        lines: [{ id: 'l-cn0', accountId: 'ar', debit: '777' }],
      })
      await insertJournal(backend, {
        id: 'j-bad',
        ts: T0 - DAY,
        refType: 'payment_received',
        refId: 'i1',
        lines: [{ id: 'l-bad', accountId: 'ar', credit: '50' }],
      })
      await insertJournal(backend, {
        id: 'j-ghost',
        ts: T0 - DAY,
        refType: 'sales_invoice',
        refId: 'ghost',
        lines: [{ id: 'l-ghost', accountId: 'ar', debit: '999' }],
      })
      const n = await list(backend)
      expect(n.overdueInvoices).toMatchObject({ count: 3, total: '1250.0000' })
      expect(n.overdueInvoices?.entries.map((e) => [e.id, e.amount, e.days])).toEqual([
        ['i1', '900.0000', 10],
        ['i3', '300.0000', 10],
        ['i4', '50.0000', 10],
      ])
    })

    it('filters by due date and open balance only, showing tiny balances and empty rates', async () => {
      await invoiceOn(backend, 'nodue', 'ar', '100', null)
      await invoiceOn(backend, 'del', 'ar', '10', T0 - 2 * DAY, {
        deletedAt: T0 - DAY,
        status: 'void',
      })
      await invoiceOn(backend, 'dueNow', 'ar', '20', T0)
      await invoiceOn(backend, 'due1d', 'ar', '30', T0 - DAY, { number: null })
      await invoiceOn(backend, 'paid', 'ar', '40', T0 - 2 * DAY)
      await insertPaymentReceived(backend, {
        id: 'pp',
        customerId: 'c1',
        invoiceId: 'paid',
        amount: '40',
        paidAt: T0 - DAY,
      })
      await insertJournal(backend, {
        id: 'j-pp',
        ts: T0 - DAY,
        refType: 'payment_received',
        refId: 'pp',
        lines: [{ id: 'l-pp', accountId: 'ar', credit: '40' }],
      })
      await invoiceOn(backend, 'over', 'ar', '40', T0 - 2 * DAY)
      await insertPaymentReceived(backend, {
        id: 'po',
        customerId: 'c1',
        invoiceId: 'over',
        amount: '41',
        paidAt: T0 - DAY,
      })
      await insertJournal(backend, {
        id: 'j-po',
        ts: T0 - DAY,
        refType: 'payment_received',
        refId: 'po',
        lines: [{ id: 'l-po', accountId: 'ar', credit: '41' }],
      })
      await invoiceOn(backend, 'tiny', 'ar', '0.00004', T0 - 2 * DAY)
      await invoiceOn(backend, 'half', 'ar', '0.00005', T0 - 2 * DAY)
      await insertInvoice(backend, {
        id: 'fx0',
        customerId: 'c1',
        number: 'INV-fx0',
        total: '7',
        currency: 'USD',
        status: 'posted',
        postedAt: T0 - 20 * DAY,
        dueAt: T0 - 3 * DAY,
        createdAt: T0 - 20 * DAY,
      })
      await insertJournal(backend, {
        id: 'j-fx0',
        ts: T0 - 20 * DAY,
        refType: 'sales_invoice',
        refId: 'fx0',
        lines: [{ id: 'l-fx0', accountId: 'ar', debit: '7', currency: 'USD', rate: '' }],
      })
      const n = await list(backend)
      expect(n.overdueInvoices).toMatchObject({ count: 5, total: '47.0001' })
      expect(
        n.overdueInvoices?.entries.map((e) => [e.id, e.label, e.amount, e.dateUtc, e.days])
      ).toEqual([
        ['due1d', 'due1d', '30.0000', T0 - DAY, 1],
        ['del', 'INV-del', '10.0000', T0 - 2 * DAY, 2],
        ['fx0', 'INV-fx0', '7.0000', T0 - 3 * DAY, 3],
        ['half', 'INV-half', '0.0001', T0 - 2 * DAY, 2],
        ['tiny', 'INV-tiny', '0.0000', T0 - 2 * DAY, 2],
      ])
    })

    it('adds with 20 significant digits', async () => {
      await invoiceOn(backend, 'big', 'ar', '12345678901234567.89012', T0 - DAY)
      await insertInvoice(backend, {
        id: 'bigfx',
        customerId: 'c1',
        number: 'INV-bigfx',
        total: '1',
        currency: 'USD',
        status: 'posted',
        postedAt: T0 - 20 * DAY,
        dueAt: T0 - DAY,
        createdAt: T0 - 20 * DAY,
      })
      await insertJournal(backend, {
        id: 'j-bigfx',
        ts: T0 - 20 * DAY,
        refType: 'sales_invoice',
        refId: 'bigfx',
        lines: [
          {
            id: 'l-bigfx',
            accountId: 'ar',
            debit: '12345678901234567.89',
            currency: 'USD',
            rate: '1.25',
          },
        ],
      })
      const n = await list(backend)
      expect(n.overdueInvoices).toMatchObject({ count: 2, total: '27777777527777777.7530' })
      expect(n.overdueInvoices?.entries.map((e) => [e.id, e.amount])).toEqual([
        ['bigfx', '15432098626543209.8630'],
        ['big', '12345678901234567.8900'],
      ])
    })

    it('breaks ties by due date then localeCompare, keeping the top 5 stable', async () => {
      for (const id of ['b1', 'B2', 'a3', '_x', '-y', '9z', 'A1']) {
        await invoiceOn(backend, id, 'ar', '100', T0 - 5 * DAY, { number: null })
      }
      await invoiceOn(backend, 'zz-early', 'ar', '100', T0 - 9 * DAY, { number: null })
      const n = await list(backend)
      expect(n.overdueInvoices).toMatchObject({ count: 8, total: '800.0000' })
      expect(n.overdueInvoices?.entries.map((e) => e.id)).toEqual([
        'zz-early',
        '_x',
        '-y',
        '9z',
        'A1',
      ])
    })

    it('applies payable mapping and the inclusive 7-day window', async () => {
      const bill = async (id: string, amount: string, dueAt: number) => {
        await insertBill(backend, {
          id,
          supplierId: 's1',
          number: id,
          total: amount,
          status: 'posted',
          postedAt: T0 - 20 * DAY,
          dueAt,
          createdAt: T0 - 20 * DAY,
        })
        await insertJournal(backend, {
          id: `j-${id}`,
          ts: T0 - 20 * DAY,
          refType: 'vendor_bill',
          refId: id,
          lines: [{ id: `l-${id}`, accountId: 'ap', credit: amount }],
        })
      }
      await bill('b7', '100', T0 + 7 * DAY)
      await bill('b7x', '100', T0 + 8 * DAY)
      await bill('bpay', '500', T0 + 2 * DAY)
      await insertPaymentMade(backend, {
        id: 'pm',
        supplierId: 's1',
        billId: 'bpay',
        amount: '200',
        paidAt: T0 - DAY,
      })
      await insertJournal(backend, {
        id: 'j-pm',
        ts: T0 - DAY,
        refType: 'payment_made',
        refId: 'pm',
        lines: [{ id: 'l-pm', accountId: 'ap', debit: '200' }],
      })
      await bill('bdn', '400', T0 + 3 * DAY)
      await insertDebitNote(backend, {
        id: 'dn',
        supplierId: 's1',
        billId: 'bdn',
        number: 'DN',
        total: '400',
        status: 'posted',
        postedAt: T0 - DAY,
        createdAt: T0 - DAY,
      })
      await insertJournal(backend, {
        id: 'j-dn',
        ts: T0 - DAY,
        refType: 'purchase_debit_note',
        refId: 'dn',
        lines: [{ id: 'l-dn', accountId: 'ap', debit: '400' }],
      })
      await bill('bdnv', '80', T0 + DAY + 3600)
      await insertDebitNote(backend, {
        id: 'dnv',
        supplierId: 's1',
        billId: 'bdnv',
        number: 'DNV',
        total: '80',
        status: 'posted',
        postedAt: T0 - DAY,
        createdAt: T0 - DAY,
      })
      await insertJournal(backend, {
        id: 'j-dnv',
        ts: T0 - DAY,
        refType: 'purchase_debit_note',
        refId: 'dnv',
        lines: [{ id: 'l-dnv', accountId: 'ap', debit: '80' }],
      })
      await insertJournal(backend, {
        id: 'j-dnvv',
        ts: T0 - DAY,
        refType: 'purchase_debit_note_void',
        refId: 'dnv',
        lines: [{ id: 'l-dnvv', accountId: 'ap', credit: '30' }],
      })
      await bill('bpv', '60', T0 + 5 * DAY)
      await insertPaymentMade(backend, {
        id: 'pv',
        supplierId: 's1',
        billId: 'bpv',
        amount: '60',
        paidAt: T0 - DAY,
      })
      await insertJournal(backend, {
        id: 'j-pv',
        ts: T0 - DAY,
        refType: 'payment_made',
        refId: 'pv',
        lines: [{ id: 'l-pv', accountId: 'ap', debit: '60' }],
      })
      await insertJournal(backend, {
        id: 'j-pvv',
        ts: T0 - DAY,
        refType: 'payment_made_void',
        refId: 'pv',
        lines: [{ id: 'l-pvv', accountId: 'ap', credit: '60' }],
      })
      await bill('bv', '70', T0 + 2 * DAY)
      await insertJournal(backend, {
        id: 'j-bvv',
        ts: T0 - DAY,
        refType: 'vendor_bill_void',
        refId: 'bv',
        lines: [{ id: 'l-bvv', accountId: 'ap', debit: '70' }],
      })
      const n = await list(backend)
      expect(n.billsDueSoon).toMatchObject({ count: 4, total: '490.0000' })
      expect(n.billsDueSoon?.entries.map((e) => [e.id, e.amount, e.dateUtc, e.days])).toEqual([
        ['bpay', '300.0000', T0 + 2 * DAY, 2],
        ['b7', '100.0000', T0 + 7 * DAY, 7],
        ['bpv', '60.0000', T0 + 5 * DAY, 5],
        ['bdnv', '30.0000', T0 + DAY + 3600, 1],
      ])
    })
  })

  describe('low stock', () => {
    it('lists the first 10 by byte-order sku and compares before rounding', async () => {
      await insertWarehouse(backend, 'w1')
      await insertWarehouse(backend, 'w2')
      const skus = [
        'a-01',
        'B-02',
        'C-03',
        'd-04',
        'E-05',
        'F-06',
        'g-07',
        'H-08',
        'I-09',
        'J-10',
        'K-11',
      ]
      for (const [i, sku] of skus.entries()) {
        await insertItem(backend, { id: `k${i}`, sku, name: `Item ${sku}`, minQty: '1', at: T0 })
      }
      await insertItem(backend, { id: 'keq', sku: 'M-EQ', name: 'Eq', minQty: '5.00', at: T0 })
      await insertStockLevel(backend, 'keq', 'w1', '5')
      await insertItem(backend, { id: 'kneg', sku: 'N-NEG', name: 'Neg', minQty: '0', at: T0 })
      await insertStockLevel(backend, 'kneg', 'w1', '-0.00001')
      await insertItem(backend, {
        id: 'kdel',
        sku: 'A-DEL',
        name: 'Deleted',
        minQty: '100',
        at: T0,
      })
      await insertStockLevel(backend, 'kdel', 'w1', '1')
      await backend.exec("UPDATE items SET deleted_at = 1 WHERE id = 'kdel'")
      const n = await list(backend)
      expect(n.lowStock?.count).toBe(13)
      expect(n.lowStock?.entries.map((e) => [e.id, e.qty])).toEqual([
        ['k1', '0.0000'],
        ['k2', '0.0000'],
        ['k4', '0.0000'],
        ['k5', '0.0000'],
        ['k7', '0.0000'],
        ['k8', '0.0000'],
        ['k9', '0.0000'],
        ['k10', '0.0000'],
        ['keq', '5.0000'],
        ['kneg', '-0.0000'],
      ])
    })

    it('sums warehouses and rounds only for display', async () => {
      await insertWarehouse(backend, 'w1')
      await insertWarehouse(backend, 'w2')
      await insertItem(backend, { id: 'kq', sku: 'Q-RND', name: 'Rnd', minQty: '2', at: T0 })
      await insertStockLevel(backend, 'kq', 'w1', '1.23456')
      await insertStockLevel(backend, 'kq', 'w2', '0.00005')
      await insertItem(backend, { id: 'kh', sku: 'Q-HALF', name: 'Half', minQty: '1', at: T0 })
      await insertStockLevel(backend, 'kh', 'w1', '0.99995')
      const n = await list(backend)
      expect(n.lowStock?.entries.map((e) => [e.id, e.qty])).toEqual([
        ['kh', '1.0000'],
        ['kq', '1.2346'],
      ])
    })
  })

  describe('stale drafts', () => {
    it('uses a strict cutoff, keeps table order on ties, and handles tables without deleted_at', async () => {
      await insertWarehouse(backend, 'w1')
      await insertSalesOrder(backend, {
        id: 'so-edge',
        customerId: 'c1',
        number: 'SO-E',
        status: 'draft',
        createdAt: T0 - 7 * DAY,
      })
      await insertSalesOrder(backend, {
        id: 'so-1s',
        customerId: 'c1',
        number: 'SO-1S',
        status: 'draft',
        createdAt: T0 - 7 * DAY - 1,
      })
      await insertSalesOrder(backend, {
        id: 'so-del',
        customerId: 'c1',
        number: 'SO-D',
        status: 'draft',
        createdAt: T0 - 30 * DAY,
      })
      await backend.exec("UPDATE sales_orders SET deleted_at = 1 WHERE id = 'so-del'")
      const old = T0 - 10 * DAY
      await backend.exec(
        "INSERT INTO sales_quotes (id, customer_id, currency_code, status, created_at, updated_at, document_number) VALUES ('q1', 'c1', 'IDR', 'draft', ?, ?, 'Q-1')",
        [old, old]
      )
      await insertSalesOrder(backend, {
        id: 'so-x',
        customerId: 'c1',
        number: 'SO-X',
        status: 'draft',
        createdAt: old,
      })
      await insertInvoice(backend, {
        id: 'inv-x',
        customerId: 'c1',
        number: null,
        total: '1',
        status: 'draft',
        createdAt: old,
      })
      await backend.exec(
        "INSERT INTO stock_adjustments (id, document_number, warehouse_id, status, created_at, updated_at) VALUES ('adj1', NULL, 'w1', 'draft', ?, ?)",
        [old, old]
      )
      const n = await list(backend)
      expect(n.staleDrafts?.count).toBe(5)
      expect(n.staleDrafts?.entries.map((e) => [e.id, e.label, e.dateUtc, e.days])).toEqual([
        ['q1', 'Q-1', old, 10],
        ['so-x', 'SO-X', old, 10],
        ['inv-x', 'inv-x', old, 10],
        ['adj1', 'adj1', old, 10],
        ['so-1s', 'SO-1S', T0 - 7 * DAY - 1, 7],
      ])
    })

    it('shows the 10 oldest of more than 10', async () => {
      for (let i = 0; i < 12; i++) {
        const id = `so${String(i).padStart(2, '0')}`
        await insertSalesOrder(backend, {
          id,
          customerId: 'c1',
          number: id,
          status: 'draft',
          createdAt: T0 - 7 * DAY - (i + 1) * DAY,
        })
      }
      const n = await list(backend)
      expect(n.staleDrafts?.count).toBe(12)
      expect(n.staleDrafts?.entries.map((e) => [e.id, e.days])).toEqual([
        ['so11', 19],
        ['so10', 18],
        ['so09', 17],
        ['so08', 16],
        ['so07', 15],
        ['so06', 14],
        ['so05', 13],
        ['so04', 12],
        ['so03', 11],
        ['so02', 10],
      ])
    })
  })

  describe('recurring invoices due', () => {
    it('compares dates as text, rolls invalid dates over like JavaScript, and keeps deleted customers', async () => {
      await insertRecurring(backend, {
        id: 'r-today',
        customerId: 'c1',
        nextRunDate: '2027-01-15',
        at: T0,
      })
      await insertRecurring(backend, {
        id: 'r-tomorrow',
        customerId: 'c1',
        nextRunDate: '2027-01-16',
        at: T0,
      })
      await insertRecurring(backend, {
        id: 'r-endeq',
        customerId: 'c2',
        nextRunDate: '2027-01-14',
        endDate: '2027-01-14',
        at: T0,
      })
      await insertRecurring(backend, {
        id: 'r-roll',
        customerId: 'c2',
        nextRunDate: '2026-02-30',
        at: T0,
      })
      await insertRecurring(backend, {
        id: 'r-zero',
        customerId: 'c2',
        nextRunDate: '2027-01-00',
        at: T0,
      })
      await insertRecurring(backend, {
        id: 'r-short',
        customerId: 'c1',
        nextRunDate: '2027-01',
        at: T0,
      })
      await insertRecurring(backend, {
        id: 'r-loose',
        customerId: 'c1',
        nextRunDate: '2027-1-5',
        at: T0,
      })
      await insertRecurring(backend, {
        id: 'r-slash',
        customerId: 'c1',
        nextRunDate: '2027/01/05',
        at: T0,
      })
      await backend.exec("UPDATE customers SET deleted_at = 1 WHERE id = 'c2'")
      const n = await list(backend)
      expect(n.recurringDue?.count).toBe(5)
      expect(n.recurringDue?.entries.map((e) => [e.id, e.label, e.sublabel, e.dateUtc])).toEqual([
        ['r-roll', 'Beta', '2026-02-30', localMidnight('2026-03-02')],
        ['r-short', 'Alpha', '2027-01', localMidnight('2027-01-01')],
        ['r-zero', 'Beta', '2027-01-00', localMidnight('2026-12-31')],
        ['r-endeq', 'Beta', '2027-01-14', localMidnight('2027-01-14')],
        ['r-today', 'Alpha', '2027-01-15', localMidnight('2027-01-15')],
      ])
    })

    it('switches at local midnight and shows the first 10 of more than 10', async () => {
      await insertRecurring(backend, {
        id: 'r',
        customerId: 'c1',
        nextRunDate: '2027-01-16',
        at: T0,
      })
      await backend.setNow(localMidnight('2027-01-16') - 1)
      // Local midnight can be more than a session (12 hours) after T0.
      await login(backend, STAFF, STAFF_WINDOW)
      expect((await list(backend)).recurringDue).toBeUndefined()
      await backend.setNow(localMidnight('2027-01-16'))
      expect((await list(backend)).recurringDue?.entries.map((e) => e.dateUtc)).toEqual([
        localMidnight('2027-01-16'),
      ])
      await backend.exec('DELETE FROM recurring_invoices')
      for (let d = 1; d <= 12; d++) {
        await insertRecurring(backend, {
          id: `r${String(d).padStart(2, '0')}`,
          customerId: 'c1',
          nextRunDate: `2027-01-${String(d).padStart(2, '0')}`,
          at: T0,
        })
      }
      const n = await list(backend)
      expect(n.recurringDue?.count).toBe(12)
      expect(n.recurringDue?.entries.map((e) => e.id)).toEqual([
        'r01',
        'r02',
        'r03',
        'r04',
        'r05',
        'r06',
        'r07',
        'r08',
        'r09',
        'r10',
      ])
    })
  })

  describe('failures', () => {
    it('fails with the decimal error on unreadable numbers anywhere it reads them', async () => {
      await insertAccount(backend, { id: 'ar', code: '1200', name: 'Piutang', type: 'asset' })
      await insertInvoice(backend, {
        id: 'i1',
        customerId: 'c1',
        number: 'I1',
        total: '1',
        currency: 'USD',
        status: 'posted',
        postedAt: T0 - 5 * DAY,
        dueAt: T0 - DAY,
        createdAt: T0 - 5 * DAY,
      })
      await insertJournal(backend, {
        id: 'j1',
        ts: T0 - 5 * DAY,
        refType: 'sales_invoice',
        refId: 'i1',
        lines: [{ id: 'l1', accountId: 'ar', debit: '1', currency: 'USD', rate: 'abc' }],
      })
      expect(await invokeOutcome(backend, 'notifications:list', {}, STAFF_WINDOW)).toEqual({
        kind: 'failure',
        message: '[DecimalError] Invalid argument: abc',
      })
      await backend.exec("UPDATE journal_entry_lines SET fx_rate_locked = '15000'")
      await insertWarehouse(backend, 'w1')
      await insertItem(backend, { id: 'svc', sku: 'SVC', name: 'Svc', itemType: 'service', at: T0 })
      await backend.exec(
        "INSERT INTO stock_levels (item_id, warehouse_id, qty, avg_cost) VALUES ('svc', 'w1', '1', '')"
      )
      expect(await invokeOutcome(backend, 'notifications:list', {}, STAFF_WINDOW)).toEqual({
        kind: 'failure',
        message: '[DecimalError] Invalid argument: ',
      })
    })

    it('rejects a request that is not an object and ignores extra keys', async () => {
      for (const payload of [null, []]) {
        expect(
          await backend.invoke('notifications:list', payload, STAFF_WINDOW),
          JSON.stringify(payload)
        ).toMatchObject({
          code: 'IPC_VALIDATION_FAILED',
        })
      }
      expect((await backend.invoke('notifications:list', { x: 1 }, STAFF_WINDOW)).ok).toBe(true)
    })
  })
})
