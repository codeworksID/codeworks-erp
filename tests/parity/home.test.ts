/**
 * Parity — the home-screen helpers: notifications:list, search:global and
 * onboarding:getStatus.
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Notifications read the general ledger (AR 1200 / AP 2100), stock levels,
 * draft documents and recurring invoices; the fixtures insert those rows
 * with SQL.
 *
 * Covered:
 *   - notifications: overdue invoices (open balance from journal lines incl.
 *     payments and credit notes, foreign currency), bills due within 7
 *     days, low stock, stale drafts, recurring invoices due; ordering,
 *     top-5 / first-10 cuts, totals; empty database;
 *   - search: every entity, LIKE wildcards escaped, case-insensitive,
 *     deleted rows hidden, per-entity limit, subtitle joining;
 *   - onboarding: counts of live records, company profile flag, no backups.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ADMIN_WINDOW,
  DAY,
  insertAccount,
  insertBill,
  insertCreditNote,
  insertCustomer,
  insertInvoice,
  insertItem,
  insertJournal,
  insertPaymentReceived,
  insertPurchaseOrder,
  insertRecurring,
  insertSalesOrder,
  insertStockLevel,
  insertSupplier,
  insertWarehouse,
  STAFF_WINDOW,
  signInBoth,
} from './fixtures'
import { BACKENDS, type Backend, T0 } from './harness'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

function localMidnight(date: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  return Math.floor(new Date(y, m - 1, d).getTime() / 1000)
}

async function seedLedger(backend: Backend): Promise<void> {
  await insertAccount(backend, { id: 'acc-ar', code: '1200', name: 'Piutang Usaha', type: 'asset' })
  await insertAccount(backend, {
    id: 'acc-ap',
    code: '2100',
    name: 'Hutang Usaha',
    type: 'liability',
  })
  await insertAccount(backend, { id: 'acc-rev', code: '4000', name: 'Penjualan', type: 'revenue' })
  await insertCustomer(backend, { id: 'c1', code: 'C1', name: 'Alpha', at: T0 - 99 * DAY })
  await insertCustomer(backend, { id: 'c2', code: 'C2', name: 'Beta', at: T0 - 99 * DAY })
  await insertSupplier(backend, { id: 's1', code: 'S1', name: 'Gamma', at: T0 - 99 * DAY })

  // Six overdue invoices so the top-5 cut matters; one partly paid, one in USD with a credit note.
  const overdue: Array<[string, string, string, number]> = [
    ['i1', 'c1', '1000', 10],
    ['i2', 'c2', '200', 3],
    ['i3', 'c1', '900', 40],
    ['i4', 'c2', '50', 1],
    ['i5', 'c1', '700', 15],
    ['i6', 'c2', '300', 2],
  ]
  for (const [id, cust, amount, daysLate] of overdue) {
    await insertInvoice(backend, {
      id,
      customerId: cust,
      number: `INV-${id}`,
      total: amount,
      status: 'posted',
      postedAt: T0 - 60 * DAY,
      dueAt: T0 - daysLate * DAY,
      createdAt: T0 - 60 * DAY,
    })
    await insertJournal(backend, {
      id: `j-${id}`,
      ts: T0 - 60 * DAY,
      refType: 'sales_invoice',
      refId: id,
      lines: [
        { id: `l-${id}-ar`, accountId: 'acc-ar', debit: amount },
        { id: `l-${id}-rev`, accountId: 'acc-rev', credit: amount },
      ],
    })
  }
  // i1 half paid -> 500 open; a deleted journal entry is ignored.
  await insertPaymentReceived(backend, {
    id: 'p1',
    customerId: 'c1',
    invoiceId: 'i1',
    amount: '500',
    paidAt: T0 - 5 * DAY,
  })
  await insertJournal(backend, {
    id: 'j-p1',
    ts: T0 - 5 * DAY,
    refType: 'payment_received',
    refId: 'p1',
    lines: [{ id: 'l-p1', accountId: 'acc-ar', credit: '500' }],
  })
  await insertJournal(backend, {
    id: 'j-gone',
    ts: T0 - 5 * DAY,
    refType: 'payment_received',
    refId: 'p1',
    deletedAt: T0 - 4 * DAY,
    lines: [{ id: 'l-gone', accountId: 'acc-ar', credit: '500' }],
  })
  // A USD invoice, overdue by 4 days, 2 USD at 15000 = 30000, with a 0.5 USD credit note.
  await insertInvoice(backend, {
    id: 'i7',
    customerId: 'c1',
    number: 'INV-i7',
    total: '2',
    currency: 'USD',
    rate: '15000',
    status: 'posted',
    postedAt: T0 - 30 * DAY,
    dueAt: T0 - 4 * DAY,
    createdAt: T0 - 30 * DAY,
  })
  await insertJournal(backend, {
    id: 'j-i7',
    ts: T0 - 30 * DAY,
    refType: 'sales_invoice',
    refId: 'i7',
    lines: [{ id: 'l-i7', accountId: 'acc-ar', debit: '2', currency: 'USD', rate: '15000' }],
  })
  await insertCreditNote(backend, {
    id: 'cn7',
    customerId: 'c1',
    invoiceId: 'i7',
    number: 'CN-7',
    total: '0.5',
    status: 'posted',
    postedAt: T0 - 20 * DAY,
    createdAt: T0 - 20 * DAY,
  })
  await insertJournal(backend, {
    id: 'j-cn7',
    ts: T0 - 20 * DAY,
    refType: 'sales_credit_note',
    refId: 'cn7',
    lines: [{ id: 'l-cn7', accountId: 'acc-ar', credit: '0.5', currency: 'USD', rate: '15000' }],
  })
  // Not yet due: not overdue.
  await insertInvoice(backend, {
    id: 'i8',
    customerId: 'c2',
    number: 'INV-i8',
    total: '999',
    status: 'posted',
    postedAt: T0 - DAY,
    dueAt: T0 + 20 * DAY,
    createdAt: T0 - DAY,
  })
  await insertJournal(backend, {
    id: 'j-i8',
    ts: T0 - DAY,
    refType: 'sales_invoice',
    refId: 'i8',
    lines: [{ id: 'l-i8', accountId: 'acc-ar', debit: '999' }],
  })

  // Bills: due in 3 days (soon), due in 9 days (not soon), already overdue (not "due soon").
  const bills: Array<[string, string, number]> = [
    ['b1', '400', 3],
    ['b2', '120', 9],
    ['b3', '80', -2],
    ['b4', '60', 0],
  ]
  for (const [id, amount, inDays] of bills) {
    await insertBill(backend, {
      id,
      supplierId: 's1',
      number: `BILL-${id}`,
      total: amount,
      status: 'posted',
      postedAt: T0 - 10 * DAY,
      dueAt: T0 + inDays * DAY,
      createdAt: T0 - 10 * DAY,
    })
    await insertJournal(backend, {
      id: `j-${id}`,
      ts: T0 - 10 * DAY,
      refType: 'vendor_bill',
      refId: id,
      lines: [{ id: `l-${id}`, accountId: 'acc-ap', credit: amount }],
    })
  }
}

async function seedOperations(backend: Backend): Promise<void> {
  await insertWarehouse(backend, 'w1')
  await insertWarehouse(backend, 'w2')
  await insertItem(backend, { id: 'k1', sku: 'B-LOW', name: 'Low widget', minQty: '5', at: T0 })
  await insertItem(backend, { id: 'k2', sku: 'A-OK', name: 'Fine widget', minQty: '10', at: T0 })
  await insertItem(backend, { id: 'k3', sku: 'C-NONE', name: 'Never stocked', minQty: '1', at: T0 })
  await insertItem(backend, {
    id: 'k4',
    sku: 'D-SVC',
    name: 'Service',
    minQty: '1',
    itemType: 'service',
    at: T0,
  })
  await insertItem(backend, { id: 'k5', sku: 'E-NOMIN', name: 'No minimum', at: T0 })
  await insertStockLevel(backend, 'k1', 'w1', '2.5')
  await insertStockLevel(backend, 'k1', 'w2', '2.5')
  await insertStockLevel(backend, 'k2', 'w1', '20')

  await insertSalesOrder(backend, {
    id: 'so-old',
    customerId: 'c1',
    number: 'SO-OLD',
    status: 'draft',
    createdAt: T0 - 20 * DAY,
  })
  await insertSalesOrder(backend, {
    id: 'so-new',
    customerId: 'c1',
    number: 'SO-NEW',
    status: 'draft',
    createdAt: T0 - 2 * DAY,
  })
  await insertPurchaseOrder(backend, {
    id: 'po-old',
    supplierId: 's1',
    number: null,
    status: 'draft',
    createdAt: T0 - 9 * DAY,
  })
  await insertPurchaseOrder(backend, {
    id: 'po-sent',
    supplierId: 's1',
    number: 'PO-SENT',
    status: 'sent',
    createdAt: T0 - 30 * DAY,
  })

  await insertRecurring(backend, { id: 'r1', customerId: 'c2', nextRunDate: '2027-01-10', at: T0 })
  await insertRecurring(backend, { id: 'r2', customerId: 'c1', nextRunDate: '2027-02-01', at: T0 })
  await insertRecurring(backend, {
    id: 'r3',
    customerId: 'c1',
    nextRunDate: '2027-01-01',
    isActive: false,
    at: T0,
  })
  await insertRecurring(backend, {
    id: 'r4',
    customerId: 'c1',
    nextRunDate: '2027-01-05',
    endDate: '2027-01-04',
    at: T0,
  })
}

describe.each(BACKENDS)('home helpers ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    await signInBoth(backend)
  })

  afterEach(async () => {
    await backend.stop()
  })

  describe('notifications:list', () => {
    it('is empty on a clean database', async () => {
      expect(await backend.invoke('notifications:list', {}, STAFF_WINDOW)).toEqual({
        ok: true,
        generatedAt: T0,
        notifications: [],
      })
    })

    it('derives every kind from ledger, stock, drafts and recurring rows', async () => {
      await seedLedger(backend)
      await seedOperations(backend)
      const res = await backend.invoke('notifications:list', {}, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        generatedAt: T0,
        notifications: [
          {
            kind: 'overdueInvoices',
            severity: 'critical',
            count: 7,
            total: '25150.0000',
            entries: [
              {
                id: 'i7',
                refType: 'sales_invoice',
                label: 'INV-i7',
                sublabel: 'Alpha',
                amount: '22500.0000',
                dateUtc: T0 - 4 * DAY,
                days: 4,
              },
              {
                id: 'i3',
                refType: 'sales_invoice',
                label: 'INV-i3',
                sublabel: 'Alpha',
                amount: '900.0000',
                dateUtc: T0 - 40 * DAY,
                days: 40,
              },
              {
                id: 'i5',
                refType: 'sales_invoice',
                label: 'INV-i5',
                sublabel: 'Alpha',
                amount: '700.0000',
                dateUtc: T0 - 15 * DAY,
                days: 15,
              },
              {
                id: 'i1',
                refType: 'sales_invoice',
                label: 'INV-i1',
                sublabel: 'Alpha',
                amount: '500.0000',
                dateUtc: T0 - 10 * DAY,
                days: 10,
              },
              {
                id: 'i6',
                refType: 'sales_invoice',
                label: 'INV-i6',
                sublabel: 'Beta',
                amount: '300.0000',
                dateUtc: T0 - 2 * DAY,
                days: 2,
              },
            ],
          },
          {
            kind: 'billsDueSoon',
            severity: 'warning',
            count: 2,
            total: '460.0000',
            entries: [
              {
                id: 'b1',
                refType: 'vendor_bill',
                label: 'BILL-b1',
                sublabel: 'Gamma',
                amount: '400.0000',
                dateUtc: T0 + 3 * DAY,
                days: 3,
              },
              {
                id: 'b4',
                refType: 'vendor_bill',
                label: 'BILL-b4',
                sublabel: 'Gamma',
                amount: '60.0000',
                dateUtc: T0,
                days: 0,
              },
            ],
          },
          {
            kind: 'lowStock',
            severity: 'warning',
            count: 2,
            total: null,
            entries: [
              {
                id: 'k1',
                refType: 'item',
                label: 'Low widget',
                sublabel: 'B-LOW',
                amount: null,
                dateUtc: null,
                days: null,
                qty: '5.0000',
              },
              {
                id: 'k3',
                refType: 'item',
                label: 'Never stocked',
                sublabel: 'C-NONE',
                amount: null,
                dateUtc: null,
                days: null,
                qty: '0.0000',
              },
            ],
          },
          {
            kind: 'staleDrafts',
            severity: 'info',
            count: 2,
            total: null,
            entries: [
              {
                id: 'so-old',
                refType: 'sales_order',
                label: 'SO-OLD',
                sublabel: null,
                amount: null,
                dateUtc: T0 - 20 * DAY,
                days: 20,
              },
              {
                id: 'po-old',
                refType: 'purchase_order',
                label: 'po-old',
                sublabel: null,
                amount: null,
                dateUtc: T0 - 9 * DAY,
                days: 9,
              },
            ],
          },
          {
            kind: 'recurringDue',
            severity: 'warning',
            count: 1,
            total: null,
            entries: [
              {
                id: 'r1',
                refType: 'recurring_invoice',
                label: 'Beta',
                sublabel: '2027-01-10',
                amount: null,
                dateUtc: localMidnight('2027-01-10'),
                days: null,
              },
            ],
          },
        ],
      })
    })

    it('rounds partial days up for overdue items and down for bills due soon', async () => {
      await seedLedger(backend)
      await backend.setNow(T0 + 3600)
      const res = await backend.invoke('notifications:list', {}, STAFF_WINDOW)
      const byKind = Object.fromEntries(
        (
          res.notifications as Array<{ kind: string; entries: Array<{ id: string; days: number }> }>
        ).map((n) => [n.kind, n.entries])
      )
      expect(byKind.overdueInvoices?.find((e) => e.id === 'i1')?.days).toBe(11)
      expect(byKind.billsDueSoon?.map((e) => [e.id, e.days])).toEqual([['b1', 2]])
    })
  })

  describe('search:global', () => {
    beforeEach(async () => {
      await insertCustomer(backend, {
        id: 'c1',
        code: 'CUST-001',
        name: 'Toko 100% Jaya',
        at: T0,
        phone: '0812',
        email: 'jaya@x.co',
      })
      await insertCustomer(backend, {
        id: 'c2',
        code: 'CUST_002',
        name: 'Bumi Raya',
        at: T0,
        email: 'raya@x.co',
      })
      await insertCustomer(backend, { id: 'c3', code: 'CUST-003', name: 'Jaya Gone', at: T0 })
      await backend.exec('UPDATE customers SET deleted_at = 1 WHERE id = ?', ['c3'])
      await insertSupplier(backend, { id: 's1', code: 'SUP-1', name: 'Jaya Supplies', at: T0 })
      await insertItem(backend, { id: 'k1', sku: 'JY-1', name: 'Kopi', at: T0 })
      await insertInvoice(backend, {
        id: 'i1',
        customerId: 'c1',
        number: 'INV/2027/0001',
        total: '1',
        status: 'posted',
        postedAt: T0,
        createdAt: T0 - 5,
      })
      await insertInvoice(backend, {
        id: 'i2',
        customerId: 'c1',
        number: null,
        total: '1',
        status: 'draft',
        createdAt: T0,
      })
    })

    it('finds customers, suppliers, items and documents, grouped in a fixed order', async () => {
      const res = await backend.invoke('search:global', { query: '  jaya ' }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        groups: [
          {
            entity: 'customer',
            hits: [
              {
                entity: 'customer',
                id: 'c1',
                title: 'Toko 100% Jaya',
                subtitle: 'CUST-001 · 0812',
                status: null,
                route: 'customerDetail',
              },
            ],
          },
          {
            entity: 'supplier',
            hits: [
              {
                entity: 'supplier',
                id: 's1',
                title: 'Jaya Supplies',
                subtitle: 'SUP-1',
                status: null,
                route: 'supplierDetail',
              },
            ],
          },
          {
            entity: 'invoice',
            hits: [
              {
                entity: 'invoice',
                id: 'i2',
                title: 'i2',
                subtitle: 'Toko 100% Jaya',
                status: 'draft',
                route: 'invoiceDetail',
              },
              {
                entity: 'invoice',
                id: 'i1',
                title: 'INV/2027/0001',
                subtitle: 'Toko 100% Jaya',
                status: 'posted',
                route: 'invoiceDetail',
              },
            ],
          },
        ],
      })
    })

    it('treats % and _ literally and honours the limit', async () => {
      // Unescaped, '0%J' would match "Toko 100% Jaya" (LIKE %0%J%).
      expect(await backend.invoke('search:global', { query: '0%J' }, STAFF_WINDOW)).toEqual({
        ok: true,
        groups: [],
      })
      const pct = await backend.invoke('search:global', { query: '100%' }, STAFF_WINDOW)
      expect((pct.groups as Array<{ entity: string }>).map((g) => g.entity)).toEqual([
        'customer',
        'invoice',
      ])
      const underscore = await backend.invoke('search:global', { query: 'CUST_' }, STAFF_WINDOW)
      expect(underscore.groups).toEqual([
        {
          entity: 'customer',
          hits: [
            {
              entity: 'customer',
              id: 'c2',
              title: 'Bumi Raya',
              subtitle: 'CUST_002 · raya@x.co',
              status: null,
              route: 'customerDetail',
            },
          ],
        },
      ])
      const limited = await backend.invoke(
        'search:global',
        { query: 'jaya', limit: 1 },
        STAFF_WINDOW
      )
      const inv = (limited.groups as Array<{ entity: string; hits: unknown[] }>).find(
        (g) => g.entity === 'invoice'
      )
      expect(inv?.hits.length).toBe(1)
      expect(await backend.invoke('search:global', { query: 'kopi' }, STAFF_WINDOW)).toEqual({
        ok: true,
        groups: [
          {
            entity: 'item',
            hits: [
              {
                entity: 'item',
                id: 'k1',
                title: 'Kopi',
                subtitle: 'JY-1 · pcs',
                status: null,
                route: 'itemDetail',
              },
            ],
          },
        ],
      })
    })

    it('returns nothing for blank input and validates the request', async () => {
      expect(await backend.invoke('search:global', { query: '   ' }, STAFF_WINDOW)).toEqual({
        ok: true,
        groups: [],
      })
      for (const payload of [
        { query: 'x'.repeat(101) },
        { query: 'a', limit: 0 },
        { query: 'a', limit: 26 },
        {},
      ]) {
        expect(
          await backend.invoke('search:global', payload, STAFF_WINDOW),
          JSON.stringify(payload).slice(0, 30)
        ).toMatchObject({
          code: 'IPC_VALIDATION_FAILED',
        })
      }
    })
  })

  describe('onboarding:getStatus', () => {
    it('counts live records and reports the company profile', async () => {
      expect(await backend.invoke('onboarding:getStatus', {}, STAFF_WINDOW)).toEqual({
        ok: true,
        status: {
          companyProfile: false,
          customers: 0,
          suppliers: 0,
          items: 0,
          purchases: 0,
          invoices: 0,
          backups: 0,
          suppressWelcome: false,
        },
      })
      await backend.invoke(
        'company:update',
        { name: '  ', address: '', phone: '', email: '', npwp: '' },
        ADMIN_WINDOW
      )
      await insertCustomer(backend, { id: 'c1', code: 'C1', name: 'A', at: T0 })
      await insertCustomer(backend, { id: 'c2', code: 'C2', name: 'B', at: T0 })
      await backend.exec('UPDATE customers SET deleted_at = 1 WHERE id = ?', ['c2'])
      await insertSupplier(backend, { id: 's1', code: 'S1', name: 'S', at: T0 })
      await insertItem(backend, { id: 'k1', sku: 'K1', name: 'K', itemType: 'service', at: T0 })
      await insertPurchaseOrder(backend, {
        id: 'po1',
        supplierId: 's1',
        number: null,
        status: 'draft',
        createdAt: T0,
      })
      await insertBill(backend, {
        id: 'b1',
        supplierId: 's1',
        number: null,
        total: '1',
        status: 'draft',
        createdAt: T0,
      })
      await insertInvoice(backend, {
        id: 'i1',
        customerId: 'c1',
        number: null,
        total: '1',
        status: 'draft',
        createdAt: T0,
      })
      expect((await backend.invoke('onboarding:getStatus', {}, STAFF_WINDOW)).status).toEqual({
        companyProfile: false,
        customers: 1,
        suppliers: 1,
        items: 1,
        purchases: 2,
        invoices: 1,
        backups: 0,
        suppressWelcome: false,
      })
      await backend.invoke(
        'company:update',
        { name: 'PT', address: '', phone: '', email: '', npwp: '' },
        ADMIN_WINDOW
      )
      expect(
        (
          (await backend.invoke('onboarding:getStatus', {}, STAFF_WINDOW)).status as {
            companyProfile: boolean
          }
        ).companyProfile
      ).toBe(true)
    })
  })
})
