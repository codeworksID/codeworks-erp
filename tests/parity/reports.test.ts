/**
 * Parity — the ledger reports (reports:profitLoss, balanceSheet, cashFlow,
 * generalLedger, agingByParty, dashboardSummary), the print channels
 * (reports:toPdf, reports:print) and the access rules of every reports:*
 * channel.
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * The document reports (sales / purchases / PPN / e-Faktur) live in
 * reports-corners.test.ts.
 *
 * Fixture: one ledger spanning 2026-03 → 2027-02 with IDR and USD lines, a
 * local Dec 31 23:30 entry (year boundary), a voided invoice, a deleted
 * entry, a cash ↔ bank transfer, two entries at the same instant and a
 * 5th-decimal amount (half-up rounding to 4 dp). Every instant is a LOCAL
 * wall-clock time (see reports-kit.ts), so the expected figures hold in
 * every zone.
 *
 * Money: every report figure is a decimal.js sum rendered with toFixed(4)
 * (ROUND_HALF_UP). Nothing in these channels sums in SQL REAL.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ADMIN_WINDOW,
  DAY,
  insertPaymentMade,
  insertPaymentReceived,
  STAFF_WINDOW,
  signInBoth,
} from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import { startWithHost } from './host-kit'
import {
  A,
  creditNote,
  customer,
  dayStart,
  guard,
  insertChart,
  insertChartAccount,
  item,
  journal,
  local,
  monthRange,
  salesInvoice,
  stockLevel,
  supplier,
  vendorBill,
  warehouse,
} from './reports-kit'

vi.mock('electron', async () => (await import('./host-kit')).hostElectronMock('reports'))

const GUEST_WINDOW = 3
const JAN = monthRange(2027, 1)
const DEC = monthRange(2026, 12)
const AS_OF = local(2027, 1, 15)

const REPORT_CHANNELS: Record<string, unknown> = {
  'reports:profitLoss': { from: 0, to: 1 },
  'reports:balanceSheet': { asOf: 0 },
  'reports:cashFlow': { from: 0, to: 1 },
  'reports:generalLedger': { accountId: 'x', from: 0, to: 1 },
  'reports:salesByCustomer': { from: 0, to: 1 },
  'reports:salesByItem': { from: 0, to: 1 },
  'reports:salesByPeriod': { from: 0, to: 1, granularity: 'day' },
  'reports:purchasesBySupplier': { from: 0, to: 1 },
  'reports:agingByParty': { kind: 'ar', asOf: 0 },
  'reports:ppnSummary': { from: 0, to: 1 },
  'reports:exportEfaktur': { from: 0, to: 1 },
  'reports:dashboardSummary': { from: 0, to: 1 },
  'reports:toPdf': { html: '<p>x</p>', filename: 'x' },
  'reports:print': { html: '<p>x</p>' },
}

const ZERO = '0.0000'

function zeroAging(asOf: number) {
  return {
    asOf,
    baseCurrency: 'IDR',
    buckets: { current: ZERO, b0_30: ZERO, b31_60: ZERO, b61_90: ZERO, b90Plus: ZERO },
    counts: { current: 0, b0_30: 0, b31_60: 0, b61_90: 0, b90Plus: 0 },
    total: ZERO,
  }
}

describe.each(BACKENDS)('reports ($name backend)', (backend) => {
  let rootId = ''
  let dataDir = ''

  beforeEach(async () => {
    dataDir = await startWithHost(backend, 'reports')
    await backend.setNow(T0)
    ;({ rootId } = await signInBoth(backend))
  })

  afterEach(async () => {
    await backend.stop()
  })

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  async function expectInvalid(channel: string, payloads: unknown[]) {
    for (const p of payloads) {
      expect(guard(await call(channel, p)), JSON.stringify(p)).toEqual({
        ok: false,
        code: 'IPC_VALIDATION_FAILED',
      })
    }
  }

  async function count(table: string): Promise<number> {
    const rows = await backend.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
    return rows[0]?.n ?? -1
  }

  /**
   * The ledger behind every test here. Balances (debit − credit, IDR):
   *   2026: capital 108M (Kas 10M, Bank 90M, Persediaan 8M); INV-0001
   *         10M + PPN 1.1M with COGS 6M (Nov 20); salary 3M from Kas
   *         (Dec 15); INV-0002 USD 100 @ 15,500.5 (Dec 31 23:30 local).
   *   2027 Jan: receipt 5M on INV-0001, INV-0003 2M + PPN (then voided),
   *         bill 2M + PPN 220k, payment 1M, capital 1M to Bank, Kas 50 from
   *         PPN Keluaran, rent 2,500,000.12345, credit note 1M + PPN, two
   *         entries at the same instant (Kas 200 then Kas 100), a deleted
   *         entry, Kas → Bank 500k.
   *   2027 Feb 1 00:00 local: Kas 1 (just outside January).
   */
  async function scenario(): Promise<void> {
    await insertChart(backend)
    await customer(backend, { id: 'c1', code: 'C-001', name: 'PT Alpha' })
    await customer(backend, { id: 'c2', code: 'C-002', name: 'CV Beta' })
    await supplier(backend, { id: 's1', code: 'S-001', name: 'PT Pemasok' })
    await salesInvoice(backend, {
      id: 'inv1',
      party: 'c1',
      number: 'INV-0001',
      status: 'posted',
      subtotal: '10000000',
      tax: '1100000',
      total: '11100000',
      createdAt: local(2026, 11, 20),
      dueAt: local(2026, 12, 20),
    })
    await salesInvoice(backend, {
      id: 'inv2',
      party: 'c2',
      number: 'INV-0002',
      status: 'posted',
      currency: 'USD',
      rate: '15500.5',
      subtotal: '100',
      tax: '0',
      total: '100',
      createdAt: local(2026, 12, 31, 23, 30),
      dueAt: local(2027, 1, 30),
    })
    await salesInvoice(backend, {
      id: 'inv3',
      party: 'c1',
      number: 'INV-0003',
      status: 'void',
      subtotal: '2000000',
      tax: '220000',
      total: '2220000',
      createdAt: local(2027, 1, 3),
      dueAt: local(2027, 2, 2),
    })
    await insertPaymentReceived(backend, {
      id: 'pr1',
      customerId: 'c1',
      invoiceId: 'inv1',
      amount: '5000000',
      paidAt: local(2027, 1, 2),
    })
    await vendorBill(backend, {
      id: 'b1',
      party: 's1',
      number: 'BILL-0001',
      status: 'posted',
      subtotal: '2000000',
      tax: '220000',
      total: '2220000',
      createdAt: local(2027, 1, 5),
      dueAt: local(2027, 2, 4),
    })
    await insertPaymentMade(backend, {
      id: 'pm1',
      supplierId: 's1',
      billId: 'b1',
      amount: '1000000',
      paidAt: local(2027, 1, 8),
    })
    await creditNote(backend, {
      id: 'cn1',
      party: 'c1',
      invoiceId: 'inv1',
      number: 'CN-0001',
      status: 'posted',
      subtotal: '1000000',
      tax: '110000',
      total: '1110000',
      createdAt: local(2027, 1, 12),
    })

    await journal(backend, {
      id: 'j-cap',
      ts: local(2026, 3, 10),
      memo: 'Setoran modal',
      lines: [
        { account: A.kas, debit: '10000000' },
        { account: A.bank, debit: '90000000' },
        { account: A.inventory, debit: '8000000' },
        { account: A.capital, credit: '108000000' },
      ],
    })
    await journal(backend, {
      id: 'j-inv1',
      ts: local(2026, 11, 20),
      refType: 'sales_invoice',
      refId: 'inv1',
      lines: [
        { account: A.ar, debit: '11100000' },
        { account: A.sales, credit: '10000000' },
        { account: A.ppnOut, credit: '1100000' },
        { account: A.cogs, debit: '6000000' },
        { account: A.inventory, credit: '6000000' },
      ],
    })
    await journal(backend, {
      id: 'j-sal',
      ts: local(2026, 12, 15),
      lines: [
        { account: A.salary, debit: '3000000' },
        { account: A.kas, credit: '3000000' },
      ],
    })
    await journal(backend, {
      id: 'j-inv2',
      ts: local(2026, 12, 31, 23, 30),
      refType: 'sales_invoice',
      refId: 'inv2',
      lines: [
        { account: A.ar, debit: '100', currency: 'USD', rate: '15500.5' },
        { account: A.sales, credit: '100', currency: 'USD', rate: '15500.5' },
      ],
    })
    await journal(backend, {
      id: 'j-pr1',
      ts: local(2027, 1, 2),
      refType: 'payment_received',
      refId: 'pr1',
      lines: [
        { account: A.kas, debit: '5000000' },
        { account: A.ar, credit: '5000000' },
      ],
    })
    await journal(backend, {
      id: 'j-inv3',
      ts: local(2027, 1, 3),
      refType: 'sales_invoice',
      refId: 'inv3',
      lines: [
        { account: A.ar, debit: '2220000' },
        { account: A.service, credit: '2000000' },
        { account: A.ppnOut, credit: '220000' },
      ],
    })
    await journal(backend, {
      id: 'j-b1',
      ts: local(2027, 1, 5),
      refType: 'vendor_bill',
      refId: 'b1',
      lines: [
        { account: A.inventory, debit: '2000000' },
        { account: A.ppnIn, debit: '220000' },
        { account: A.ap, credit: '2220000' },
      ],
    })
    await journal(backend, {
      id: 'j-cap2',
      ts: local(2027, 1, 6),
      lines: [
        { account: A.bank, debit: '1000000' },
        { account: A.capital, credit: '1000000' },
      ],
    })
    await journal(backend, {
      id: 'j-oth',
      ts: local(2027, 1, 7),
      lines: [
        { account: A.kas, debit: '50' },
        { account: A.ppnOut, credit: '50' },
      ],
    })
    await journal(backend, {
      id: 'j-pm1',
      ts: local(2027, 1, 8),
      refType: 'payment_made',
      refId: 'pm1',
      lines: [
        { account: A.ap, debit: '1000000' },
        { account: A.bank, credit: '1000000' },
      ],
    })
    await journal(backend, {
      id: 'j-inv3v',
      ts: local(2027, 1, 9),
      refType: 'sales_invoice_void',
      refId: 'inv3',
      lines: [
        { account: A.service, debit: '2000000' },
        { account: A.ppnOut, debit: '220000' },
        { account: A.ar, credit: '2220000' },
      ],
    })
    await journal(backend, {
      id: 'j-rent',
      ts: local(2027, 1, 10),
      memo: 'Sewa Januari',
      lines: [
        { account: A.rent, debit: '2500000.12345' },
        { account: A.kas, credit: '2500000.12345' },
      ],
    })
    await journal(backend, {
      id: 'j-del',
      ts: local(2027, 1, 11),
      deletedAt: T0,
      lines: [
        { account: A.kas, debit: '999' },
        { account: A.sales, credit: '999' },
      ],
    })
    await journal(backend, {
      id: 'j-cn1',
      ts: local(2027, 1, 12),
      refType: 'sales_credit_note',
      refId: 'cn1',
      lines: [
        { account: A.returns, debit: '1000000' },
        { account: A.ppnOut, debit: '110000' },
        { account: A.ar, credit: '1110000' },
      ],
    })
    // Same instant: A is inserted first but created later, so B sorts first.
    await journal(backend, {
      id: 'j-tieA',
      ts: local(2027, 1, 13),
      createdAt: local(2027, 1, 13) + 10,
      lines: [
        { account: A.kas, debit: '100' },
        { account: A.sales, credit: '100' },
      ],
    })
    await journal(backend, {
      id: 'j-tieB',
      ts: local(2027, 1, 13),
      lines: [
        { account: A.kas, debit: '200' },
        { account: A.service, credit: '200' },
      ],
    })
    await journal(backend, {
      id: 'j-xfer',
      ts: local(2027, 1, 14),
      lines: [
        { account: A.bank, debit: '500000' },
        { account: A.kas, credit: '500000' },
      ],
    })
    await journal(backend, {
      id: 'j-feb',
      ts: dayStart(2027, 2, 1),
      lines: [
        { account: A.kas, debit: '1' },
        { account: A.sales, credit: '1' },
      ],
    })
  }

  // ── reports:profitLoss ───────────────────────────────────────────────────

  describe('reports:profitLoss', () => {
    it('January with December as the comparison period (exact envelope and key order)', async () => {
      await scenario()
      const res = await call(
        'reports:profitLoss',
        { from: JAN.from, to: JAN.to, compareFrom: DEC.from, compareTo: DEC.to },
        STAFF_WINDOW
      )
      expect(res).toEqual({
        ok: true,
        report: {
          baseCurrency: 'IDR',
          from: JAN.from,
          to: JAN.to,
          compareFrom: DEC.from,
          compareTo: DEC.to,
          sections: [
            {
              key: 'revenue',
              rows: [
                {
                  accountId: A.sales,
                  code: '4100',
                  name: 'Penjualan',
                  amount: '100.0000',
                  compareAmount: '1550050.0000',
                },
                {
                  accountId: A.service,
                  code: '4150',
                  name: 'Pendapatan Jasa',
                  amount: '200.0000',
                  compareAmount: ZERO,
                },
              ],
              subtotal: '300.0000',
              compareSubtotal: '1550050.0000',
            },
            {
              key: 'salesReturns',
              rows: [
                {
                  accountId: A.returns,
                  code: '4200',
                  name: 'Retur Penjualan',
                  amount: '1000000.0000',
                  compareAmount: ZERO,
                },
              ],
              subtotal: '1000000.0000',
              compareSubtotal: ZERO,
            },
            { key: 'cogs', rows: [], subtotal: ZERO, compareSubtotal: ZERO },
            {
              key: 'expenses',
              rows: [
                {
                  accountId: A.salary,
                  code: '6100',
                  name: 'Beban Gaji',
                  amount: ZERO,
                  compareAmount: '3000000.0000',
                },
                {
                  accountId: A.rent,
                  code: '6200',
                  name: 'Beban Sewa',
                  amount: '2500000.1235',
                  compareAmount: ZERO,
                },
              ],
              subtotal: '2500000.1235',
              compareSubtotal: '3000000.0000',
            },
          ],
          totals: {
            revenue: '300.0000',
            salesReturns: '1000000.0000',
            netRevenue: '-999700.0000',
            cogs: ZERO,
            grossProfit: '-999700.0000',
            expenses: '2500000.1235',
            netProfit: '-3499700.1235',
          },
          compareTotals: {
            revenue: '1550050.0000',
            salesReturns: ZERO,
            netRevenue: '1550050.0000',
            cogs: ZERO,
            grossProfit: '1550050.0000',
            expenses: '3000000.0000',
            netProfit: '-1449950.0000',
          },
        },
      })
      expect(Object.keys(res)).toEqual(['ok', 'report'])
      const report = res.report as Envelope
      expect(Object.keys(report)).toEqual([
        'baseCurrency',
        'from',
        'to',
        'compareFrom',
        'compareTo',
        'sections',
        'totals',
        'compareTotals',
      ])
      const sections = report.sections as Array<{ rows: Envelope[] }>
      expect(Object.keys(sections[0] as object)).toEqual([
        'key',
        'rows',
        'subtotal',
        'compareSubtotal',
      ])
      expect(Object.keys(sections[0]?.rows[0] as object)).toEqual([
        'accountId',
        'code',
        'name',
        'amount',
        'compareAmount',
      ])
      expect(Object.keys(report.totals as object)).toEqual([
        'revenue',
        'salesReturns',
        'netRevenue',
        'cogs',
        'grossProfit',
        'expenses',
        'netProfit',
      ])
    })

    it('a whole year: COGS, the local Dec 31 23:30 entry, both range ends inclusive', async () => {
      await scenario()
      const year = { from: dayStart(2026, 1, 1), to: dayStart(2027, 1, 1) - 1 }
      const res = await call('reports:profitLoss', year)
      expect(res).toEqual({
        ok: true,
        report: {
          baseCurrency: 'IDR',
          from: year.from,
          to: year.to,
          compareFrom: null,
          compareTo: null,
          sections: [
            {
              key: 'revenue',
              rows: [
                {
                  accountId: A.sales,
                  code: '4100',
                  name: 'Penjualan',
                  amount: '11550050.0000',
                  compareAmount: null,
                },
              ],
              subtotal: '11550050.0000',
              compareSubtotal: null,
            },
            { key: 'salesReturns', rows: [], subtotal: ZERO, compareSubtotal: null },
            {
              key: 'cogs',
              rows: [
                {
                  accountId: A.cogs,
                  code: '5100',
                  name: 'Harga Pokok Penjualan',
                  amount: '6000000.0000',
                  compareAmount: null,
                },
              ],
              subtotal: '6000000.0000',
              compareSubtotal: null,
            },
            {
              key: 'expenses',
              rows: [
                {
                  accountId: A.salary,
                  code: '6100',
                  name: 'Beban Gaji',
                  amount: '3000000.0000',
                  compareAmount: null,
                },
              ],
              subtotal: '3000000.0000',
              compareSubtotal: null,
            },
          ],
          totals: {
            revenue: '11550050.0000',
            salesReturns: ZERO,
            netRevenue: '11550050.0000',
            cogs: '6000000.0000',
            grossProfit: '5550050.0000',
            expenses: '3000000.0000',
            netProfit: '2550050.0000',
          },
          compareTotals: null,
        },
      })
      // A range of one second on the Feb 1 00:00 entry; the next second is empty.
      const feb = dayStart(2027, 2, 1)
      const one = await call('reports:profitLoss', { from: feb, to: feb })
      expect((one.report as { totals: { revenue: string } }).totals.revenue).toBe('1.0000')
      const after = await call('reports:profitLoss', { from: feb + 1, to: feb + 1 })
      expect((after.report as { totals: { revenue: string } }).totals.revenue).toBe(ZERO)
    })

    it('an empty ledger answers every section empty and zero', async () => {
      const res = await call('reports:profitLoss', { from: 0, to: 0, compareFrom: 0, compareTo: 0 })
      const totals = {
        revenue: ZERO,
        salesReturns: ZERO,
        netRevenue: ZERO,
        cogs: ZERO,
        grossProfit: ZERO,
        expenses: ZERO,
        netProfit: ZERO,
      }
      expect(res).toEqual({
        ok: true,
        report: {
          baseCurrency: 'IDR',
          from: 0,
          to: 0,
          compareFrom: 0,
          compareTo: 0,
          sections: ['revenue', 'salesReturns', 'cogs', 'expenses'].map((key) => ({
            key,
            rows: [],
            subtotal: ZERO,
            compareSubtotal: ZERO,
          })),
          totals,
          compareTotals: totals,
        },
      })
    })

    it('a huge amount keeps every digit; an account netting to zero is left out', async () => {
      await insertChart(backend)
      await journal(backend, {
        id: 'big',
        ts: local(2027, 1, 5),
        lines: [
          { account: A.kas, debit: '999999999999999.9999' },
          { account: A.sales, credit: '999999999999999.9999' },
        ],
      })
      await journal(backend, {
        id: 'net0',
        ts: local(2027, 1, 6),
        lines: [
          { account: A.rent, debit: '10' },
          { account: A.kas, credit: '10' },
        ],
      })
      await journal(backend, {
        id: 'net0b',
        ts: local(2027, 1, 7),
        lines: [
          { account: A.kas, debit: '10' },
          { account: A.rent, credit: '10' },
        ],
      })
      const res = await call('reports:profitLoss', JAN)
      const report = res.report as { sections: Array<{ rows: unknown[] }>; totals: Envelope }
      expect(report.sections[0]?.rows).toEqual([
        {
          accountId: A.sales,
          code: '4100',
          name: 'Penjualan',
          amount: '999999999999999.9999',
          compareAmount: null,
        },
      ])
      expect(report.sections[3]?.rows).toEqual([])
      expect(report.totals.netProfit).toBe('999999999999999.9999')
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('reports:profitLoss', [
        {},
        { from: 0 },
        { to: 0 },
        { from: 2, to: 1 },
        { from: -1, to: 1 },
        { from: 0, to: 1.5 },
        { from: '0', to: 1 },
        { from: 0, to: 1, compareFrom: 0 },
        { from: 0, to: 1, compareTo: 0 },
        { from: 0, to: 1, compareFrom: -1, compareTo: 0 },
        { from: 0, to: 1, compareFrom: 0, compareTo: '1' },
        null,
      ])
    })
  })

  // ── reports:balanceSheet ─────────────────────────────────────────────────

  describe('reports:balanceSheet', () => {
    it('balances with retained and current-year earnings (local fiscal year)', async () => {
      await scenario()
      const res = await call('reports:balanceSheet', { asOf: AS_OF }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        report: {
          baseCurrency: 'IDR',
          asOf: AS_OF,
          fiscalYearStart: dayStart(2027, 1, 1),
          sections: [
            {
              key: 'assets',
              rows: [
                {
                  accountId: A.kas,
                  code: '1100',
                  name: 'Kas',
                  amount: '9000349.8766',
                  computed: null,
                },
                {
                  accountId: A.bank,
                  code: '1110',
                  name: 'Bank',
                  amount: '90500000.0000',
                  computed: null,
                },
                {
                  accountId: A.ar,
                  code: '1200',
                  name: 'Piutang Usaha',
                  amount: '6540050.0000',
                  computed: null,
                },
                {
                  accountId: A.inventory,
                  code: '1300',
                  name: 'Persediaan',
                  amount: '4000000.0000',
                  computed: null,
                },
                {
                  accountId: A.ppnIn,
                  code: '1400',
                  name: 'PPN Masukan',
                  amount: '220000.0000',
                  computed: null,
                },
              ],
              subtotal: '110260399.8766',
            },
            {
              key: 'liabilities',
              rows: [
                {
                  accountId: A.ap,
                  code: '2100',
                  name: 'Hutang Usaha',
                  amount: '1220000.0000',
                  computed: null,
                },
                {
                  accountId: A.ppnOut,
                  code: '2200',
                  name: 'PPN Keluaran',
                  amount: '990050.0000',
                  computed: null,
                },
              ],
              subtotal: '2210050.0000',
            },
            {
              key: 'equity',
              rows: [
                {
                  accountId: A.capital,
                  code: '3100',
                  name: 'Modal Disetor',
                  amount: '109000000.0000',
                  computed: null,
                },
                {
                  accountId: null,
                  code: null,
                  name: 'Laba Ditahan',
                  amount: '2550050.0000',
                  computed: 'retainedEarnings',
                },
                {
                  accountId: null,
                  code: null,
                  name: 'Laba Tahun Berjalan',
                  amount: '-3499700.1235',
                  computed: 'currentYearEarnings',
                },
              ],
              subtotal: '108050349.8766',
            },
          ],
          retainedEarnings: '2550050.0000',
          currentYearEarnings: '-3499700.1235',
          totalAssets: '110260399.8766',
          totalLiabilities: '2210050.0000',
          totalEquity: '108050349.8766',
          totalLiabilitiesAndEquity: '110260399.8766',
          difference: ZERO,
          isBalanced: true,
        },
      })
      expect(Object.keys(res.report as object)).toEqual([
        'baseCurrency',
        'asOf',
        'fiscalYearStart',
        'sections',
        'retainedEarnings',
        'currentYearEarnings',
        'totalAssets',
        'totalLiabilities',
        'totalEquity',
        'totalLiabilitiesAndEquity',
        'difference',
        'isBalanced',
      ])
    })

    it('asOf exactly Jan 1 00:00 local: the Dec 31 23:30 entry is last year (retained)', async () => {
      await scenario()
      const res = await call('reports:balanceSheet', { asOf: dayStart(2027, 1, 1) })
      const r = res.report as Envelope
      expect(r.fiscalYearStart).toBe(dayStart(2027, 1, 1))
      expect(r.retainedEarnings).toBe('2550050.0000')
      expect(r.currentYearEarnings).toBe(ZERO)
      expect(r.isBalanced).toBe(true)
      // One second earlier the same entry is current-year earnings of 2026.
      const before = await call('reports:balanceSheet', { asOf: dayStart(2027, 1, 1) - 1 })
      const b = before.report as Envelope
      expect(b.fiscalYearStart).toBe(dayStart(2026, 1, 1))
      expect(b.retainedEarnings).toBe(ZERO)
      expect(b.currentYearEarnings).toBe('2550050.0000')
    })

    it('isBalanced tolerates less than 0.01 of difference only', async () => {
      await insertChart(backend)
      await journal(backend, {
        id: 'half',
        ts: local(2027, 1, 5),
        lines: [{ account: A.kas, debit: '0.00999' }],
      })
      const res = await call('reports:balanceSheet', { asOf: AS_OF })
      expect(res.report).toMatchObject({
        totalAssets: '0.0100',
        totalLiabilitiesAndEquity: ZERO,
        difference: '0.0100',
        isBalanced: true,
      })
      await journal(backend, {
        id: 'cent',
        ts: local(2027, 1, 6),
        lines: [{ account: A.kas, debit: '0.00001' }],
      })
      expect((await call('reports:balanceSheet', { asOf: AS_OF })).report).toMatchObject({
        difference: '0.0100',
        isBalanced: false,
      })
    })

    it('an empty ledger still lists the two computed equity rows', async () => {
      const res = await call('reports:balanceSheet', { asOf: 0 })
      expect(res).toEqual({
        ok: true,
        report: {
          baseCurrency: 'IDR',
          asOf: 0,
          fiscalYearStart: dayStart(new Date(0).getFullYear(), 1, 1),
          sections: [
            { key: 'assets', rows: [], subtotal: ZERO },
            { key: 'liabilities', rows: [], subtotal: ZERO },
            {
              key: 'equity',
              rows: [
                {
                  accountId: null,
                  code: null,
                  name: 'Laba Ditahan',
                  amount: ZERO,
                  computed: 'retainedEarnings',
                },
                {
                  accountId: null,
                  code: null,
                  name: 'Laba Tahun Berjalan',
                  amount: ZERO,
                  computed: 'currentYearEarnings',
                },
              ],
              subtotal: ZERO,
            },
          ],
          retainedEarnings: ZERO,
          currentYearEarnings: ZERO,
          totalAssets: ZERO,
          totalLiabilities: ZERO,
          totalEquity: ZERO,
          totalLiabilitiesAndEquity: ZERO,
          difference: ZERO,
          isBalanced: true,
        },
      })
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('reports:balanceSheet', [
        {},
        { asOf: -1 },
        { asOf: 1.5 },
        { asOf: '1' },
        { asOf: null },
      ])
    })
  })

  // ── reports:cashFlow ─────────────────────────────────────────────────────

  describe('reports:cashFlow', () => {
    it('groups January cash movements by category and reconciles', async () => {
      await scenario()
      const res = await call('reports:cashFlow', JAN, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        report: {
          baseCurrency: 'IDR',
          from: JAN.from,
          to: JAN.to,
          openingCash: '97000000.0000',
          closingCash: '99500349.8766',
          netChange: '2500349.8766',
          categories: [
            {
              key: 'customerReceipts',
              inflow: '5000300.0000',
              outflow: ZERO,
              net: '5000300.0000',
            },
            {
              key: 'supplierPayments',
              inflow: ZERO,
              outflow: '1000000.0000',
              net: '-1000000.0000',
            },
            { key: 'expenses', inflow: ZERO, outflow: '2500000.1235', net: '-2500000.1235' },
            { key: 'capital', inflow: '1000000.0000', outflow: ZERO, net: '1000000.0000' },
            { key: 'other', inflow: '50.0000', outflow: ZERO, net: '50.0000' },
          ],
          accounts: [
            {
              accountId: A.kas,
              code: '1100',
              name: 'Kas',
              opening: '7000000.0000',
              closing: '9000349.8766',
            },
            {
              accountId: A.bank,
              code: '1110',
              name: 'Bank',
              opening: '90000000.0000',
              closing: '90500000.0000',
            },
          ],
          isReconciled: true,
        },
      })
      expect(Object.keys(res.report as object)).toEqual([
        'baseCurrency',
        'from',
        'to',
        'openingCash',
        'closingCash',
        'netChange',
        'categories',
        'accounts',
        'isReconciled',
      ])
      // Reading registers the two system cash accounts (created at the frozen clock).
      expect(
        await backend.sql('SELECT account_id, kind, created_at FROM cash_accounts ORDER BY rowid')
      ).toEqual([
        { account_id: A.kas, kind: 'cash', created_at: T0 },
        { account_id: A.bank, kind: 'bank', created_at: T0 },
      ])
    })

    it('refType decides first; voids, debit notes and AP / inventory / revenue counterparts', async () => {
      await insertChart(backend)
      const d = (n: number) => local(2027, 3, n)
      const pair = (id: string, n: number, refType: string | null, cash: string, other: string) =>
        journal(backend, {
          id,
          ts: d(n),
          refType,
          refId: refType ? `${id}-doc` : null,
          lines: cash.startsWith('-')
            ? [
                { account: A.kas, credit: cash.slice(1) },
                { account: other, debit: cash.slice(1) },
              ]
            : [
                { account: A.kas, debit: cash },
                { account: other, credit: cash },
              ],
        })
      await pair('v1', 1, 'payment_received_void', '-10', A.ar)
      await pair('v2', 2, 'sales_credit_note', '-20', A.ar)
      await pair('v3', 3, 'purchase_debit_note', '30', A.ap)
      await pair('v4', 4, 'payment_made_void', '40', A.ap)
      await pair('v5', 5, null, '50', A.ar)
      await pair('v6', 6, null, '-60', A.inventory)
      await pair('v7', 7, null, '-70', A.ppnIn)
      await pair('v8', 8, 'manual', '80', A.service)
      await pair('v9', 9, null, '-90', A.capital)
      await pair('v10', 10, null, '-100', A.ppnOut)
      // A USD cash line converts at its own rate.
      await journal(backend, {
        id: 'v11',
        ts: d(11),
        lines: [
          { account: A.bank, debit: '2.5', currency: 'USD', rate: '15000.12345' },
          { account: A.service, credit: '2.5', currency: 'USD', rate: '15000.12345' },
        ],
      })
      const range = monthRange(2027, 3)
      const res = await call('reports:cashFlow', range)
      expect((res.report as Envelope).categories).toEqual([
        { key: 'customerReceipts', inflow: '37630.3086', outflow: '30.0000', net: '37600.3086' },
        { key: 'supplierPayments', inflow: '70.0000', outflow: '130.0000', net: '-60.0000' },
        { key: 'expenses', inflow: ZERO, outflow: ZERO, net: ZERO },
        { key: 'capital', inflow: ZERO, outflow: '90.0000', net: '-90.0000' },
        { key: 'other', inflow: ZERO, outflow: '100.0000', net: '-100.0000' },
      ])
      expect(res.report).toMatchObject({
        openingCash: ZERO,
        closingCash: '37350.3086',
        netChange: '37350.3086',
        isReconciled: true,
      })
    })

    it('an inactive Kas account fails the report with ACCOUNT_INACTIVE', async () => {
      await insertChartAccount(backend, { id: 'k', code: '1100', name: 'Kas', type: 'asset' })
      await backend.exec('UPDATE chart_of_accounts SET is_active = 0 WHERE id = ?', ['k'])
      expect(await call('reports:cashFlow', JAN)).toEqual({
        ok: false,
        code: 'ACCOUNT_INACTIVE',
        message: 'account_inactive: k',
      })
      expect(await count('cash_accounts')).toBe(0)
    })

    it('on an empty database it creates Kas and Bank from the seed and answers zero', async () => {
      const res = await call('reports:cashFlow', { from: 0, to: 0 })
      const accounts = await backend.sql<{ id: string; code: string; name: string; type: string }>(
        'SELECT id, code, name, type, is_active, created_at FROM chart_of_accounts ORDER BY code'
      )
      expect(accounts).toEqual([
        {
          id: expect.stringMatching(/^[A-Za-z0-9_-]{21}$/),
          code: '1100',
          name: 'Kas',
          type: 'asset',
          is_active: 1,
          created_at: T0,
        },
        {
          id: expect.stringMatching(/^[A-Za-z0-9_-]{21}$/),
          code: '1110',
          name: 'Bank',
          type: 'asset',
          is_active: 1,
          created_at: T0,
        },
      ])
      expect(res).toEqual({
        ok: true,
        report: {
          baseCurrency: 'IDR',
          from: 0,
          to: 0,
          openingCash: ZERO,
          closingCash: ZERO,
          netChange: ZERO,
          categories: ['customerReceipts', 'supplierPayments', 'expenses', 'capital', 'other'].map(
            (key) => ({ key, inflow: ZERO, outflow: ZERO, net: ZERO })
          ),
          // TS quirk: the chart is read before Kas / Bank are created, so the
          // first report lists no cash account; the next one does.
          accounts: [],
          isReconciled: true,
        },
      })
      const again = await call('reports:cashFlow', { from: 0, to: 0 })
      expect((again.report as Envelope).accounts).toEqual([
        { accountId: accounts[0]?.id, code: '1100', name: 'Kas', opening: ZERO, closing: ZERO },
        { accountId: accounts[1]?.id, code: '1110', name: 'Bank', opening: ZERO, closing: ZERO },
      ])
      expect(await count('chart_of_accounts')).toBe(2)
      expect(await count('cash_accounts')).toBe(2)
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('reports:cashFlow', [
        {},
        { from: 1, to: 0 },
        { from: 0, to: -1 },
        { from: 0.5, to: 1 },
        { from: 0, to: '1' },
      ])
    })
  })

  // ── reports:generalLedger ────────────────────────────────────────────────

  describe('reports:generalLedger', () => {
    it('Kas in January: opening, running balance, same-instant order, totals', async () => {
      await scenario()
      const res = await call(
        'reports:generalLedger',
        { accountId: A.kas, from: JAN.from, to: JAN.to },
        STAFF_WINDOW
      )
      const row = (
        id: string,
        n: number,
        ts: number,
        memo: string,
        debit: string,
        credit: string,
        balance: string,
        link: Partial<Record<string, string | null>> = {}
      ) => ({
        journalEntryId: id,
        lineId: `${id}-${n}`,
        tsUtc: ts,
        memo,
        debit,
        credit,
        balance,
        refType: null,
        refId: null,
        linkType: null,
        linkId: null,
        documentNumber: null,
        ...link,
      })
      expect(res).toEqual({
        ok: true,
        report: {
          baseCurrency: 'IDR',
          account: { id: A.kas, code: '1100', name: 'Kas', type: 'asset' },
          normalSide: 'debit',
          from: JAN.from,
          to: JAN.to,
          openingBalance: '7000000.0000',
          totalDebit: '5000350.0000',
          totalCredit: '3000000.1235',
          closingBalance: '9000349.8766',
          rows: [
            row(
              'j-pr1',
              1,
              local(2027, 1, 2),
              'memo j-pr1',
              '5000000.0000',
              ZERO,
              '12000000.0000',
              {
                refType: 'payment_received',
                refId: 'pr1',
                linkType: 'sales_invoice',
                linkId: 'inv1',
                documentNumber: 'INV-0001',
              }
            ),
            row('j-oth', 1, local(2027, 1, 7), 'memo j-oth', '50.0000', ZERO, '12000050.0000'),
            row(
              'j-rent',
              2,
              local(2027, 1, 10),
              'Sewa Januari',
              ZERO,
              '2500000.1235',
              '9500049.8766'
            ),
            row('j-tieB', 1, local(2027, 1, 13), 'memo j-tieB', '200.0000', ZERO, '9500249.8766'),
            row('j-tieA', 1, local(2027, 1, 13), 'memo j-tieA', '100.0000', ZERO, '9500349.8766'),
            row(
              'j-xfer',
              2,
              local(2027, 1, 14),
              'memo j-xfer',
              ZERO,
              '500000.0000',
              '9000349.8766'
            ),
          ],
        },
      })
      expect(Object.keys(res.report as object)).toEqual([
        'baseCurrency',
        'account',
        'normalSide',
        'from',
        'to',
        'openingBalance',
        'totalDebit',
        'totalCredit',
        'closingBalance',
        'rows',
      ])
      expect(Object.keys((res.report as { rows: object[] }).rows[0] as object)).toEqual([
        'journalEntryId',
        'lineId',
        'tsUtc',
        'memo',
        'debit',
        'credit',
        'balance',
        'refType',
        'refId',
        'linkType',
        'linkId',
        'documentNumber',
      ])
    })

    it('AR: document links for invoices, voids, credit notes; USD at the locked rate', async () => {
      await scenario()
      const res = await call('reports:generalLedger', {
        accountId: A.ar,
        from: DEC.from,
        to: JAN.to,
      })
      const rows = (res.report as { rows: Envelope[] }).rows.map((r) => [
        r.journalEntryId,
        r.debit,
        r.credit,
        r.balance,
        r.linkType,
        r.linkId,
        r.documentNumber,
      ])
      expect(rows).toEqual([
        ['j-inv2', '1550050.0000', ZERO, '12650050.0000', 'sales_invoice', 'inv2', 'INV-0002'],
        ['j-pr1', ZERO, '5000000.0000', '7650050.0000', 'sales_invoice', 'inv1', 'INV-0001'],
        ['j-inv3', '2220000.0000', ZERO, '9870050.0000', 'sales_invoice', 'inv3', 'INV-0003'],
        ['j-inv3v', ZERO, '2220000.0000', '7650050.0000', 'sales_invoice', 'inv3', 'INV-0003'],
        ['j-cn1', ZERO, '1110000.0000', '6540050.0000', 'sales_credit_note', 'cn1', 'CN-0001'],
      ])
      expect(res.report).toMatchObject({
        openingBalance: '11100000.0000',
        totalDebit: '3770050.0000',
        totalCredit: '8330000.0000',
        closingBalance: '6540050.0000',
      })
    })

    it('a credit-normal account runs positive on the credit side; empty range', async () => {
      await scenario()
      const res = await call('reports:generalLedger', {
        accountId: A.ap,
        from: JAN.from,
        to: JAN.to,
      })
      expect(res.report).toMatchObject({
        account: { id: A.ap, code: '2100', name: 'Hutang Usaha', type: 'liability' },
        normalSide: 'credit',
        openingBalance: ZERO,
        totalDebit: '1000000.0000',
        totalCredit: '2220000.0000',
        closingBalance: '1220000.0000',
      })
      const bal = (res.report as { rows: Envelope[] }).rows.map((r) => [r.balance, r.linkType])
      expect(bal).toEqual([
        ['2220000.0000', 'vendor_bill'],
        ['1220000.0000', 'vendor_bill'],
      ])
      const empty = await call('reports:generalLedger', {
        accountId: A.capital,
        from: JAN.to,
        to: JAN.to,
      })
      expect(empty.report).toMatchObject({
        normalSide: 'credit',
        openingBalance: '109000000.0000',
        totalDebit: ZERO,
        totalCredit: ZERO,
        closingBalance: '109000000.0000',
        rows: [],
      })
    })

    it('an unknown account answers REPORTS_ACCOUNT_NOT_FOUND; malformed requests are refused', async () => {
      expect(await call('reports:generalLedger', { accountId: 'ghost', from: 0, to: 10 })).toEqual({
        ok: false,
        code: 'REPORTS_ACCOUNT_NOT_FOUND',
        message: 'account_not_found: ghost',
      })
      await expectInvalid('reports:generalLedger', [
        { from: 0, to: 1 },
        { accountId: '', from: 0, to: 1 },
        { accountId: 5, from: 0, to: 1 },
        { accountId: 'a', from: 2, to: 1 },
        { accountId: 'a', from: -1, to: 1 },
        { accountId: 'a', from: 0 },
      ])
    })
  })

  // ── reports:agingByParty ─────────────────────────────────────────────────

  describe('reports:agingByParty', () => {
    it('AR per customer, largest first, items by due date', async () => {
      await scenario()
      const res = await call('reports:agingByParty', { kind: 'ar', asOf: AS_OF }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        report: {
          kind: 'ar',
          asOf: AS_OF,
          baseCurrency: 'IDR',
          parties: [
            {
              partyId: 'c1',
              partyName: 'PT Alpha',
              buckets: {
                current: ZERO,
                b0_30: '4990000.0000',
                b31_60: ZERO,
                b61_90: ZERO,
                b90Plus: ZERO,
              },
              counts: { current: 0, b0_30: 1, b31_60: 0, b61_90: 0, b90Plus: 0 },
              total: '4990000.0000',
              items: [
                {
                  docId: 'inv1',
                  docType: 'sales_invoice',
                  documentNumber: 'INV-0001',
                  dueAtUtc: local(2026, 12, 20),
                  open: '4990000.0000',
                  bucket: 'b0_30',
                },
              ],
            },
            {
              partyId: 'c2',
              partyName: 'CV Beta',
              buckets: {
                current: '1550050.0000',
                b0_30: ZERO,
                b31_60: ZERO,
                b61_90: ZERO,
                b90Plus: ZERO,
              },
              counts: { current: 1, b0_30: 0, b31_60: 0, b61_90: 0, b90Plus: 0 },
              total: '1550050.0000',
              items: [
                {
                  docId: 'inv2',
                  docType: 'sales_invoice',
                  documentNumber: 'INV-0002',
                  dueAtUtc: local(2027, 1, 30),
                  open: '1550050.0000',
                  bucket: 'current',
                },
              ],
            },
          ],
          totals: {
            asOf: AS_OF,
            baseCurrency: 'IDR',
            buckets: {
              current: '1550050.0000',
              b0_30: '4990000.0000',
              b31_60: ZERO,
              b61_90: ZERO,
              b90Plus: ZERO,
            },
            counts: { current: 1, b0_30: 1, b31_60: 0, b61_90: 0, b90Plus: 0 },
            total: '6540050.0000',
          },
        },
      })
      const report = res.report as { parties: object[] }
      expect(Object.keys(report)).toEqual(['kind', 'asOf', 'baseCurrency', 'parties', 'totals'])
      expect(Object.keys(report.parties[0] as object)).toEqual([
        'partyId',
        'partyName',
        'buckets',
        'counts',
        'total',
        'items',
      ])
    })

    it('AP per supplier; the ledger as of a past date', async () => {
      await scenario()
      const res = await call('reports:agingByParty', { kind: 'ap', asOf: AS_OF })
      expect(res.report).toEqual({
        kind: 'ap',
        asOf: AS_OF,
        baseCurrency: 'IDR',
        parties: [
          {
            partyId: 's1',
            partyName: 'PT Pemasok',
            buckets: {
              current: '1220000.0000',
              b0_30: ZERO,
              b31_60: ZERO,
              b61_90: ZERO,
              b90Plus: ZERO,
            },
            counts: { current: 1, b0_30: 0, b31_60: 0, b61_90: 0, b90Plus: 0 },
            total: '1220000.0000',
            items: [
              {
                docId: 'b1',
                docType: 'vendor_bill',
                documentNumber: 'BILL-0001',
                dueAtUtc: local(2027, 2, 4),
                open: '1220000.0000',
                bucket: 'current',
              },
            ],
          },
        ],
        totals: {
          asOf: AS_OF,
          baseCurrency: 'IDR',
          buckets: {
            current: '1220000.0000',
            b0_30: ZERO,
            b31_60: ZERO,
            b61_90: ZERO,
            b90Plus: ZERO,
          },
          counts: { current: 1, b0_30: 0, b31_60: 0, b61_90: 0, b90Plus: 0 },
          total: '1220000.0000',
        },
      })
      // Before the payment (Jan 8) the whole bill is open.
      const early = await call('reports:agingByParty', { kind: 'ap', asOf: local(2027, 1, 7) })
      expect((early.report as { totals: { total: string } }).totals.total).toBe('2220000.0000')
      // Before any bill: nothing.
      expect(await call('reports:agingByParty', { kind: 'ap', asOf: local(2027, 1, 4) })).toEqual({
        ok: true,
        report: {
          kind: 'ap',
          asOf: local(2027, 1, 4),
          baseCurrency: 'IDR',
          parties: [],
          totals: zeroAging(local(2027, 1, 4)),
        },
      })
    })

    it('equal totals keep the open-item order (due date); several items per party', async () => {
      await insertChart(backend)
      await customer(backend, { id: 'cx', code: 'C-X', name: 'Xavier' })
      await customer(backend, { id: 'cy', code: 'C-Y', name: 'Yusuf' })
      const inv = async (id: string, party: string, due: number, amount: string) => {
        await salesInvoice(backend, {
          id,
          party,
          status: 'posted',
          subtotal: amount,
          tax: '0',
          total: amount,
          createdAt: local(2026, 9, 1),
          dueAt: due,
        })
        await journal(backend, {
          id: `j-${id}`,
          ts: local(2026, 9, 1),
          refType: 'sales_invoice',
          refId: id,
          lines: [
            { account: A.ar, debit: amount },
            { account: A.sales, credit: amount },
          ],
        })
      }
      await inv('y1', 'cy', local(2026, 12, 1), '300')
      await inv('x1', 'cx', local(2026, 12, 20), '100')
      await inv('x2', 'cx', local(2026, 10, 1), '200')
      // Never due (NULL) → not an open item.
      await inv('x3', 'cx', 0, '999')
      await backend.exec('UPDATE sales_invoices SET due_at_utc = NULL WHERE id = ?', ['x3'])
      const res = await call('reports:agingByParty', { kind: 'ar', asOf: AS_OF })
      const parties = (res.report as { parties: Envelope[] }).parties
      expect(parties.map((p) => [p.partyId, p.total])).toEqual([
        ['cx', '300.0000'],
        ['cy', '300.0000'],
      ])
      expect((parties[0] as { items: Envelope[] }).items.map((i) => [i.docId, i.bucket])).toEqual([
        ['x2', 'b90Plus'],
        ['x1', 'b0_30'],
      ])
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('reports:agingByParty', [
        {},
        { kind: 'ar' },
        { asOf: 0 },
        { kind: 'xx', asOf: 0 },
        { kind: 'ar', asOf: -1 },
        { kind: 'ar', asOf: 1.5 },
        { kind: 'AR', asOf: 0 },
      ])
    })
  })

  // ── reports:dashboardSummary ─────────────────────────────────────────────

  describe('reports:dashboardSummary', () => {
    /** Daily buckets of local month `m`, with the given non-zero figures. */
    function dailySeries(
      y: number,
      m: number,
      figures: Record<number, { revenue?: string; expenses?: string; netProfit: string }>
    ) {
      const out = []
      const last = new Date(y, m, 0).getDate()
      for (let d = 1; d <= last; d++) {
        const f = figures[d]
        out.push({
          key: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
          from: dayStart(y, m, d),
          to: dayStart(y, m, d + 1) - 1,
          revenue: f?.revenue ?? ZERO,
          expenses: f?.expenses ?? ZERO,
          netProfit: f?.netProfit ?? ZERO,
        })
      }
      return out
    }

    it('January: P&L headline, agings at the range end, cash split, stock value, daily series', async () => {
      await scenario()
      await item(backend, { id: 'i1', sku: 'SKU-1', name: 'Barang 1' })
      await item(backend, { id: 'i2', sku: 'SKU-2', name: 'Barang 2' })
      await warehouse(backend)
      await stockLevel(backend, 'i1', '10', '1500.5')
      await stockLevel(backend, 'i2', '3.333', '0.15')
      const res = await call('reports:dashboardSummary', JAN, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        summary: {
          baseCurrency: 'IDR',
          from: JAN.from,
          to: JAN.to,
          revenue: '300.0000',
          salesReturns: '1000000.0000',
          netRevenue: '-999700.0000',
          cogs: ZERO,
          grossProfit: '-999700.0000',
          operatingExpenses: '2500000.1235',
          netProfit: '-3499700.1235',
          ar: {
            asOf: JAN.to,
            baseCurrency: 'IDR',
            buckets: {
              current: ZERO,
              b0_30: '1550050.0000',
              b31_60: '4990000.0000',
              b61_90: ZERO,
              b90Plus: ZERO,
            },
            counts: { current: 0, b0_30: 1, b31_60: 1, b61_90: 0, b90Plus: 0 },
            total: '6540050.0000',
          },
          ap: {
            asOf: JAN.to,
            baseCurrency: 'IDR',
            buckets: {
              current: '1220000.0000',
              b0_30: ZERO,
              b31_60: ZERO,
              b61_90: ZERO,
              b90Plus: ZERO,
            },
            counts: { current: 1, b0_30: 0, b31_60: 0, b61_90: 0, b90Plus: 0 },
            total: '1220000.0000',
          },
          cash: { cash: '9000349.8766', bank: '90500000.0000', total: '99500349.8766' },
          inventoryValue: '15005.5000',
          granularity: 'day',
          series: dailySeries(2027, 1, {
            3: { revenue: '2000000.0000', netProfit: '2000000.0000' },
            9: { revenue: '-2000000.0000', netProfit: '-2000000.0000' },
            10: { expenses: '2500000.1235', netProfit: '-2500000.1235' },
            12: { revenue: '-1000000.0000', netProfit: '-1000000.0000' },
            13: { revenue: '300.0000', netProfit: '300.0000' },
          }),
        },
      })
      expect(Object.keys(res.summary as object)).toEqual([
        'baseCurrency',
        'from',
        'to',
        'revenue',
        'salesReturns',
        'netRevenue',
        'cogs',
        'grossProfit',
        'operatingExpenses',
        'netProfit',
        'ar',
        'ap',
        'cash',
        'inventoryValue',
        'granularity',
        'series',
      ])
      expect(Object.keys((res.summary as { series: object[] }).series[0] as object)).toEqual([
        'key',
        'from',
        'to',
        'revenue',
        'expenses',
        'netProfit',
      ])
    })

    it('a long range is monthly, a mid range weekly (Monday weeks)', async () => {
      await scenario()
      const long = await call('reports:dashboardSummary', {
        from: dayStart(2026, 10, 1),
        to: JAN.to + 15 * DAY,
      })
      const s = long.summary as { granularity: string; series: Envelope[] }
      expect(s.granularity).toBe('month')
      expect(s.series).toEqual([
        {
          key: '2026-10',
          from: dayStart(2026, 10, 1),
          to: dayStart(2026, 11, 1) - 1,
          revenue: ZERO,
          expenses: ZERO,
          netProfit: ZERO,
        },
        {
          key: '2026-11',
          from: dayStart(2026, 11, 1),
          to: dayStart(2026, 12, 1) - 1,
          revenue: '10000000.0000',
          expenses: '6000000.0000',
          netProfit: '4000000.0000',
        },
        {
          key: '2026-12',
          from: dayStart(2026, 12, 1),
          to: dayStart(2027, 1, 1) - 1,
          revenue: '1550050.0000',
          expenses: '3000000.0000',
          netProfit: '-1449950.0000',
        },
        {
          key: '2027-01',
          from: dayStart(2027, 1, 1),
          to: dayStart(2027, 2, 1) - 1,
          revenue: '-999700.0000',
          expenses: '2500000.1235',
          netProfit: '-3499700.1235',
        },
        {
          key: '2027-02',
          from: dayStart(2027, 2, 1),
          to: dayStart(2027, 3, 1) - 1,
          revenue: '1.0000',
          expenses: ZERO,
          netProfit: '1.0000',
        },
      ])
      // 2026-12-28 is a Monday: weeks start there, 2027-01-04, -11, ...
      const mid = await call('reports:dashboardSummary', {
        from: local(2026, 12, 30),
        to: local(2027, 2, 20),
      })
      const w = mid.summary as { granularity: string; series: Envelope[] }
      expect(w.granularity).toBe('week')
      expect(w.series.map((p) => [p.key, p.from, p.to, p.revenue])).toEqual([
        ['2026-12-28', dayStart(2026, 12, 28), dayStart(2027, 1, 4) - 1, '3550050.0000'],
        ['2027-01-04', dayStart(2027, 1, 4), dayStart(2027, 1, 11) - 1, '-2000000.0000'],
        ['2027-01-11', dayStart(2027, 1, 11), dayStart(2027, 1, 18) - 1, '-999700.0000'],
        ['2027-01-18', dayStart(2027, 1, 18), dayStart(2027, 1, 25) - 1, ZERO],
        ['2027-01-25', dayStart(2027, 1, 25), dayStart(2027, 2, 1) - 1, ZERO],
        ['2027-02-01', dayStart(2027, 2, 1), dayStart(2027, 2, 8) - 1, '1.0000'],
        ['2027-02-08', dayStart(2027, 2, 8), dayStart(2027, 2, 15) - 1, ZERO],
        ['2027-02-15', dayStart(2027, 2, 15), dayStart(2027, 2, 22) - 1, ZERO],
      ])
      // The first week starts before `from` (Dec 30) and is still listed whole.
      expect((w.series[0] as Envelope).from).toBeLessThan(local(2026, 12, 30))
    })

    it('answers staff with an empty ledger', async () => {
      const one = { from: dayStart(2027, 1, 15), to: dayStart(2027, 1, 16) - 1 }
      const res = await call('reports:dashboardSummary', one, STAFF_WINDOW)
      expect(res.ok).toBe(true)
      expect(res.summary).toMatchObject({
        revenue: ZERO,
        netProfit: ZERO,
        ar: zeroAging(one.to),
        ap: zeroAging(one.to),
        cash: { cash: ZERO, bank: ZERO, total: ZERO },
        inventoryValue: ZERO,
        granularity: 'day',
        series: [
          {
            key: '2027-01-15',
            from: one.from,
            to: one.to,
            revenue: ZERO,
            expenses: ZERO,
            netProfit: ZERO,
          },
        ],
      })
    })

    it('an inactive Kas account fails the summary; malformed requests are refused', async () => {
      await insertChartAccount(backend, { id: 'k', code: '1100', name: 'Kas', type: 'asset' })
      await backend.exec('UPDATE chart_of_accounts SET is_active = 0 WHERE id = ?', ['k'])
      expect(await call('reports:dashboardSummary', JAN)).toEqual({
        ok: false,
        code: 'ACCOUNT_INACTIVE',
        message: 'account_inactive: k',
      })
      await expectInvalid('reports:dashboardSummary', [
        {},
        { from: 5, to: 4 },
        { from: -5, to: 4 },
        { from: 0, to: 4.2 },
        { from: 0, to: null },
      ])
    })
  })

  // ── reports:toPdf / reports:print ────────────────────────────────────────

  describe('reports:toPdf and reports:print', () => {
    // No renderer is available headless: the offscreen document cannot be
    // created, which both channels report as reason 'error' (the message is
    // the platform's own text, so only its prefix is pinned).
    it('toPdf answers error without writing an export', async () => {
      const res = await call(
        'reports:toPdf',
        { html: '<h1>Laporan</h1>', filename: 'laba-rugi_2027.01' },
        STAFF_WINDOW
      )
      expect(res).toEqual({
        ok: false,
        reason: 'error',
        message: expect.stringMatching(/^Could not load document for printToPDF: /),
      })
      expect(Object.keys(res)).toEqual(['ok', 'reason', 'message'])
      expect(existsSync(join(dataDir, 'exports'))).toBe(false)
    })

    it('print answers error (not cancelled) for every print method', async () => {
      for (const method of [null, 'system', 'dialog']) {
        if (method) {
          await backend.exec(
            "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('print.method', ?, 0)",
            [method]
          )
        }
        const res = await call('reports:print', { html: '<p>Faktur</p>', title: 'INV/001' })
        expect(res, String(method)).toEqual({
          ok: false,
          reason: 'error',
          message: expect.any(String),
        })
      }
      expect(await call('reports:print', { html: '<p>x</p>' }, STAFF_WINDOW)).toMatchObject({
        ok: false,
        reason: 'error',
      })
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('reports:toPdf', [
        {},
        { html: '', filename: 'a' },
        { html: 'x'.repeat(2_000_001), filename: 'a' },
        { html: '<p/>', filename: '' },
        { html: '<p/>', filename: 'a'.repeat(121) },
        { html: '<p/>', filename: '../etc' },
        { html: '<p/>', filename: 'a b' },
        { html: '<p/>', filename: 'a\\b' },
        { html: '<p/>' },
        { html: 5, filename: 'a' },
      ])
      await expectInvalid('reports:print', [
        {},
        { html: '' },
        { html: 'x'.repeat(2_000_001) },
        { html: '<p/>', title: 't'.repeat(201) },
        { html: '<p/>', title: 5 },
        { html: null },
      ])
      expect(existsSync(join(dataDir, 'exports'))).toBe(false)
    })
  })

  // ── access ───────────────────────────────────────────────────────────────

  describe('access', () => {
    it('every reports channel needs a signed-in window', async () => {
      for (const [channel, payload] of Object.entries(REPORT_CHANNELS)) {
        expect(guard(await call(channel, payload, GUEST_WINDOW)), channel).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
        })
      }
      expect(await count('chart_of_accounts')).toBe(0)
      expect(await count('cash_accounts')).toBe(0)
    })

    it('no reports channel is admin-only: staff reads every report', async () => {
      await scenario()
      for (const channel of [
        'reports:profitLoss',
        'reports:cashFlow',
        'reports:salesByCustomer',
        'reports:salesByItem',
        'reports:purchasesBySupplier',
        'reports:ppnSummary',
      ]) {
        expect((await call(channel, JAN, STAFF_WINDOW)).ok, channel).toBe(true)
      }
      expect(
        (await call('reports:balanceSheet', { asOf: AS_OF }, STAFF_WINDOW)).ok,
        'balanceSheet'
      ).toBe(true)
      expect(rootId).not.toBe('')
    })
  })
})
