/**
 * Parity — the document reports: reports:salesByCustomer,
 * purchasesBySupplier, salesByItem, salesByPeriod, ppnSummary and the
 * e-Faktur (Coretax XML) export reports:exportEfaktur.
 *
 * Runs against the TypeScript backend (oracle) and the Rust port. Access
 * rules for every reports:* channel are in reports.test.ts.
 *
 * Fixture (`docs()`): invoices, credit notes, bills and debit notes over
 * Nov 2026 → Jan 2027 in IDR and USD, with drafts, voids and a soft-deleted
 * invoice (all excluded), a 5th-decimal tax amount (toBase rounds half-up
 * to 4 dp), a document dated by posted_at (issued_at NULL), a document at
 * local Dec 31 23:30 and a near-trillion bill. Instants are LOCAL wall-clock
 * times (reports-kit.ts) so the month / day buckets hold in every zone.
 *
 * Money: decimal.js throughout, toFixed(4) half-up; the e-Faktur amounts
 * are rounded half-up to 2 dp. Nothing here sums in SQL REAL.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ADMIN_WINDOW, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import { startWithHost } from './host-kit'
import {
  auditRows,
  creditNote,
  customer,
  dayStart,
  debitNote,
  guard,
  item,
  local,
  monthRange,
  movement,
  salesInvoice,
  supplier,
  vendorBill,
  warehouse,
} from './reports-kit'

vi.mock('electron', async () => (await import('./host-kit')).hostElectronMock('reports-corners'))

const ZERO = '0.0000'
/** Nov 1 2026 00:00 → Jan 31 2027 23:59:59, local. */
const R = { from: dayStart(2026, 11, 1), to: dayStart(2027, 2, 1) - 1 }
const NOV = monthRange(2026, 11)
const DEC = monthRange(2026, 12)
const JAN = monthRange(2027, 1)
const STAMP = T0 * 1000

describe.each(BACKENDS)('reports corners ($name backend)', (backend) => {
  let rootId = ''
  let dataDir = ''

  beforeEach(async () => {
    dataDir = await startWithHost(backend, 'reports-corners')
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

  /** Every range channel shares one schema: the same malformed table. */
  const BAD_RANGES = [
    {},
    { from: 0 },
    { to: 0 },
    { from: 2, to: 1 },
    { from: -1, to: 0 },
    { from: 0, to: 1.5 },
    { from: '0', to: 1 },
    { from: 0, to: null },
    null,
    [],
  ]

  async function parties(): Promise<void> {
    await customer(backend, {
      id: 'c1',
      code: 'C-001',
      name: 'PT Alpha',
      email: 'ap@alpha.co.id',
      taxId: '01.234.567.8-901.000',
      taxIdType: 'tin',
    })
    await customer(backend, {
      id: 'c2',
      code: 'C-002',
      name: 'CV Beta',
      taxId: '3171014501900001',
      taxIdType: 'nik',
    })
    await customer(backend, { id: 'c3', code: 'C-003', name: 'Toko Gamma' })
    await customer(backend, {
      id: 'c4',
      code: 'C-004',
      name: 'Dinas Delta',
      taxId: '0012345678901234',
      taxIdType: 'tin',
      nitku: '0012345678901234000001',
      ppnCollector: 'government',
    })
    await supplier(backend, {
      id: 's1',
      code: 'S-001',
      name: 'PT Pemasok',
      taxId: '0098765432109876',
    })
    await supplier(backend, { id: 's2', code: 'S-002', name: 'UD Kecil' })
    await item(backend, { id: 'i1', sku: 'SKU-A', name: 'Barang A' })
    await item(backend, {
      id: 'i2',
      sku: 'SKU-B',
      name: 'Jasa Pasang',
      uom: 'jam',
      itemType: 'service',
    })
    await item(backend, { id: 'i3', sku: 'SKU-C', name: 'Semen', uom: 'zak' })
    await item(backend, {
      id: 'i4',
      sku: 'SKU-D',
      name: 'Kabel',
      uom: 'meter',
      efakturOpt: 'A',
      efakturCode: '123456',
      efakturUnit: 'UM.0039',
    })
    await item(backend, { id: 'i5', sku: 'SKU-E', name: 'Bonus' })
    await warehouse(backend)
  }

  async function docs(): Promise<void> {
    await parties()
    await salesInvoice(backend, {
      id: 'inv1',
      party: 'c1',
      number: 'INV/2026/001',
      status: 'posted',
      subtotal: '10000000',
      tax: '1100000',
      total: '11100000',
      createdAt: local(2026, 11, 20),
      lines: [{ item: 'i1', qty: '10', price: '1000000', taxRate: '11' }],
    })
    await movement(backend, {
      id: 'm1',
      item: 'i1',
      qtyOut: '10',
      unitCost: '600000',
      refType: 'sales_invoice',
      refId: 'inv1',
      at: local(2026, 11, 20),
    })
    await salesInvoice(backend, {
      id: 'inv2',
      party: 'c2',
      number: 'INV/2026/002',
      status: 'paid',
      currency: 'USD',
      rate: '15500.5',
      subtotal: '100',
      tax: '0',
      total: '100',
      createdAt: local(2026, 12, 31, 23, 30),
      lines: [{ item: 'i1', qty: '1', price: '100', taxRate: '0' }],
    })
    await movement(backend, {
      id: 'm2',
      item: 'i1',
      qtyOut: '1',
      unitCost: '600000',
      refType: 'sales_invoice',
      refId: 'inv2',
      at: local(2026, 12, 31, 23, 30),
    })
    await salesInvoice(backend, {
      id: 'inv3',
      party: 'c2',
      number: 'INV/2027/003',
      status: 'posted',
      subtotal: '500000',
      tax: '60000.00005',
      total: '560000.00005',
      createdAt: local(2027, 1, 3),
      lines: [
        { item: 'i2', qty: '1.5', price: '333333.3333', taxRate: '12' },
        { item: 'i3', qty: '2', price: '0', taxRate: '12' },
        { item: 'i5', qty: '1', price: '0', taxRate: '12' },
      ],
    })
    // Excluded: void, draft, soft-deleted.
    await salesInvoice(backend, {
      id: 'inv4',
      party: 'c3',
      status: 'void',
      subtotal: '7',
      tax: '0',
      total: '7',
      createdAt: local(2027, 1, 4),
      lines: [{ item: 'i1', qty: '7', price: '1', taxRate: '11' }],
    })
    await salesInvoice(backend, {
      id: 'inv5',
      party: 'c1',
      number: null,
      status: 'draft',
      subtotal: '8',
      tax: '0',
      total: '8',
      createdAt: local(2027, 1, 6),
      lines: [{ item: 'i1', qty: '8', price: '1', taxRate: '11' }],
    })
    await salesInvoice(backend, {
      id: 'inv6',
      party: 'c1',
      status: 'posted',
      subtotal: '9',
      tax: '0',
      total: '9',
      createdAt: local(2027, 1, 7),
      deletedAt: T0,
      lines: [{ item: 'i1', qty: '9', price: '1', taxRate: '11' }],
    })
    await salesInvoice(backend, {
      id: 'inv7',
      party: 'c4',
      number: 'INV/2027/007',
      status: 'posted',
      subtotal: '125000.0125',
      tax: '13750',
      total: '138750.0125',
      createdAt: local(2027, 1, 8),
      lines: [
        { item: 'i3', qty: '4', price: '25000', taxRate: '11' },
        { item: 'i4', qty: '2.5', price: '10000.005', taxRate: '11' },
      ],
    })
    await movement(backend, {
      id: 'm7a',
      item: 'i3',
      qtyOut: '4',
      unitCost: '20000',
      refType: 'sales_invoice',
      refId: 'inv7',
      at: local(2027, 1, 8),
    })
    await movement(backend, {
      id: 'm7b',
      item: 'i4',
      qtyOut: '2.5',
      unitCost: '8000',
      refType: 'sales_invoice',
      refId: 'inv7',
      at: local(2027, 1, 8),
    })
    // Dated by posted_at: issued_at is NULL and created_at is in November.
    await salesInvoice(backend, {
      id: 'inv8',
      party: 'c3',
      number: 'INV/2027/008',
      status: 'posted',
      subtotal: '100000',
      tax: '11000',
      total: '111000',
      createdAt: local(2026, 11, 2),
      issuedAt: null,
      postedAt: local(2027, 1, 9),
      lines: [{ item: 'i1', qty: '2', price: '50000', taxRate: '11' }],
    })
    await movement(backend, {
      id: 'm8',
      item: 'i1',
      qtyOut: '2',
      unitCost: '610000',
      refType: 'sales_invoice',
      refId: 'inv8',
      at: local(2027, 1, 9),
    })
    await creditNote(backend, {
      id: 'cn1',
      party: 'c1',
      invoiceId: 'inv1',
      number: 'CN/2027/001',
      status: 'posted',
      subtotal: '1000000',
      tax: '110000',
      total: '1110000',
      createdAt: local(2027, 1, 12),
      lines: [{ item: 'i1', qty: '1', price: '1000000', taxRate: '11' }],
    })
    await movement(backend, {
      id: 'mc1',
      item: 'i1',
      qtyIn: '1',
      unitCost: '600000',
      refType: 'sales_credit_note',
      refId: 'cn1',
      at: local(2027, 1, 12),
    })
    await creditNote(backend, {
      id: 'cn2',
      party: 'c2',
      status: 'draft',
      subtotal: '5',
      tax: '0',
      total: '5',
      createdAt: local(2027, 1, 13),
      lines: [{ item: 'i1', qty: '5', price: '1' }],
    })
    await creditNote(backend, {
      id: 'cn3',
      party: 'c3',
      number: 'CN/2027/003',
      status: 'posted',
      subtotal: '50000',
      tax: '5500',
      total: '55500',
      createdAt: local(2027, 1, 14),
    })
    await vendorBill(backend, {
      id: 'b1',
      party: 's1',
      number: 'BILL/2027/001',
      status: 'posted',
      subtotal: '2000000',
      tax: '220000',
      total: '2220000',
      createdAt: local(2027, 1, 5),
    })
    await vendorBill(backend, {
      id: 'b2',
      party: 's2',
      number: 'BILL/2026/002',
      status: 'paid',
      subtotal: '999999999999.9999',
      tax: '0',
      total: '999999999999.9999',
      createdAt: local(2026, 12, 10),
    })
    await vendorBill(backend, {
      id: 'b3',
      party: 's1',
      status: 'void',
      subtotal: '3',
      tax: '0',
      total: '3',
      createdAt: local(2027, 1, 20),
    })
    await debitNote(backend, {
      id: 'dn1',
      party: 's1',
      billId: 'b1',
      number: 'DN/2027/001',
      status: 'posted',
      subtotal: '500000',
      tax: '55000',
      total: '555000',
      createdAt: local(2027, 1, 10),
    })
    await debitNote(backend, {
      id: 'dn2',
      party: 's2',
      status: 'draft',
      subtotal: '4',
      tax: '0',
      total: '4',
      createdAt: local(2027, 1, 11),
    })
  }

  // ── reports:salesByCustomer ──────────────────────────────────────────────

  describe('reports:salesByCustomer', () => {
    it('posted / paid invoices less posted credit notes, by net then name', async () => {
      await docs()
      const res = await call('reports:salesByCustomer', R, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        report: {
          baseCurrency: 'IDR',
          from: R.from,
          to: R.to,
          rows: [
            {
              partyId: 'c1',
              code: 'C-001',
              name: 'PT Alpha',
              documentCount: 1,
              subtotal: '10000000.0000',
              tax: '1100000.0000',
              total: '11100000.0000',
              returns: '1000000.0000',
              net: '9000000.0000',
            },
            {
              partyId: 'c2',
              code: 'C-002',
              name: 'CV Beta',
              documentCount: 2,
              subtotal: '2050050.0000',
              tax: '60000.0001',
              total: '2110050.0001',
              returns: ZERO,
              net: '2050050.0000',
            },
            {
              partyId: 'c4',
              code: 'C-004',
              name: 'Dinas Delta',
              documentCount: 1,
              subtotal: '125000.0125',
              tax: '13750.0000',
              total: '138750.0125',
              returns: ZERO,
              net: '125000.0125',
            },
            {
              partyId: 'c3',
              code: 'C-003',
              name: 'Toko Gamma',
              documentCount: 1,
              subtotal: '100000.0000',
              tax: '11000.0000',
              total: '111000.0000',
              returns: '50000.0000',
              net: '50000.0000',
            },
          ],
          totals: {
            documentCount: 5,
            subtotal: '12275050.0125',
            tax: '1184750.0001',
            total: '13459800.0126',
            returns: '1050000.0000',
            net: '11225050.0125',
          },
        },
      })
      const report = res.report as { rows: object[]; totals: object }
      expect(Object.keys(res)).toEqual(['ok', 'report'])
      expect(Object.keys(report)).toEqual(['baseCurrency', 'from', 'to', 'rows', 'totals'])
      expect(Object.keys(report.rows[0] as object)).toEqual([
        'partyId',
        'code',
        'name',
        'documentCount',
        'subtotal',
        'tax',
        'total',
        'returns',
        'net',
      ])
      expect(Object.keys(report.totals)).toEqual([
        'documentCount',
        'subtotal',
        'tax',
        'total',
        'returns',
        'net',
      ])
    })

    it('a party with only a return, equal nets by locale name order, empty range', async () => {
      await parties()
      await customer(backend, { id: 'cb', code: 'C-B', name: 'bravo' })
      await customer(backend, { id: 'cc', code: 'C-C', name: 'Charlie' })
      for (const [id, party] of [
        ['x1', 'cc'],
        ['x2', 'cb'],
      ] as const) {
        await salesInvoice(backend, {
          id,
          party,
          status: 'posted',
          subtotal: '10',
          tax: '0',
          total: '10',
          createdAt: local(2027, 1, 2),
        })
      }
      await creditNote(backend, {
        id: 'r1',
        party: 'c2',
        status: 'posted',
        subtotal: '4',
        tax: '0.4',
        total: '4.4',
        createdAt: local(2027, 1, 3),
      })
      const res = await call('reports:salesByCustomer', JAN)
      // TS quirk: ties sort by String#localeCompare (ICU), so 'bravo' comes
      // before 'Charlie' although 'C' < 'b' in code points.
      expect((res.report as { rows: Envelope[] }).rows).toEqual([
        {
          partyId: 'cb',
          code: 'C-B',
          name: 'bravo',
          documentCount: 1,
          subtotal: '10.0000',
          tax: ZERO,
          total: '10.0000',
          returns: ZERO,
          net: '10.0000',
        },
        {
          partyId: 'cc',
          code: 'C-C',
          name: 'Charlie',
          documentCount: 1,
          subtotal: '10.0000',
          tax: ZERO,
          total: '10.0000',
          returns: ZERO,
          net: '10.0000',
        },
        {
          partyId: 'c2',
          code: 'C-002',
          name: 'CV Beta',
          documentCount: 0,
          subtotal: ZERO,
          tax: ZERO,
          total: ZERO,
          returns: '4.0000',
          net: '-4.0000',
        },
      ])
      expect(await call('reports:salesByCustomer', { from: 0, to: 0 })).toEqual({
        ok: true,
        report: {
          baseCurrency: 'IDR',
          from: 0,
          to: 0,
          rows: [],
          totals: {
            documentCount: 0,
            subtotal: ZERO,
            tax: ZERO,
            total: ZERO,
            returns: ZERO,
            net: ZERO,
          },
        },
      })
    })

    it('a document whose customer row is gone keeps its id with blank code and name', async () => {
      await parties()
      await backend.exec('PRAGMA foreign_keys = OFF')
      await salesInvoice(backend, {
        id: 'orphan',
        party: 'ghost',
        status: 'posted',
        subtotal: '1',
        tax: '0',
        total: '1',
        createdAt: local(2027, 1, 2),
      })
      await backend.exec('PRAGMA foreign_keys = ON')
      const res = await call('reports:salesByCustomer', JAN)
      expect((res.report as { rows: Envelope[] }).rows).toEqual([
        {
          partyId: 'ghost',
          code: '',
          name: '',
          documentCount: 1,
          subtotal: '1.0000',
          tax: ZERO,
          total: '1.0000',
          returns: ZERO,
          net: '1.0000',
        },
      ])
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('reports:salesByCustomer', BAD_RANGES)
    })
  })

  // ── reports:purchasesBySupplier ──────────────────────────────────────────

  describe('reports:purchasesBySupplier', () => {
    it('posted / paid bills less posted debit notes; a near-trillion bill keeps every digit', async () => {
      await docs()
      const res = await call('reports:purchasesBySupplier', R, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        report: {
          baseCurrency: 'IDR',
          from: R.from,
          to: R.to,
          rows: [
            {
              partyId: 's2',
              code: 'S-002',
              name: 'UD Kecil',
              documentCount: 1,
              subtotal: '999999999999.9999',
              tax: ZERO,
              total: '999999999999.9999',
              returns: ZERO,
              net: '999999999999.9999',
            },
            {
              partyId: 's1',
              code: 'S-001',
              name: 'PT Pemasok',
              documentCount: 1,
              subtotal: '2000000.0000',
              tax: '220000.0000',
              total: '2220000.0000',
              returns: '500000.0000',
              net: '1500000.0000',
            },
          ],
          totals: {
            documentCount: 2,
            subtotal: '1000001999999.9999',
            tax: '220000.0000',
            total: '1000002219999.9999',
            returns: '500000.0000',
            net: '1000001499999.9999',
          },
        },
      })
      // January only: the December bill drops out.
      const jan = await call('reports:purchasesBySupplier', JAN)
      expect((jan.report as { rows: Envelope[] }).rows.map((r) => r.partyId)).toEqual(['s1'])
    })

    it('a foreign-currency bill converts at its locked rate, half-up to 4 dp', async () => {
      await parties()
      await vendorBill(backend, {
        id: 'usd',
        party: 's1',
        status: 'posted',
        currency: 'USD',
        rate: '15000.33333',
        subtotal: '10.5',
        tax: '1.15',
        total: '11.65',
        createdAt: local(2027, 1, 2),
      })
      const res = await call('reports:purchasesBySupplier', JAN)
      // total 11.65 × 15000.33333 = 174753.8832945 → 174753.8833;
      // tax 1.15 × 15000.33333 = 17250.3833295 → 17250.3833.
      expect((res.report as { rows: Envelope[] }).rows).toEqual([
        {
          partyId: 's1',
          code: 'S-001',
          name: 'PT Pemasok',
          documentCount: 1,
          subtotal: '157503.5000',
          tax: '17250.3833',
          total: '174753.8833',
          returns: ZERO,
          net: '157503.5000',
        },
      ])
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('reports:purchasesBySupplier', BAD_RANGES)
    })
  })

  // ── reports:salesByItem ──────────────────────────────────────────────────

  describe('reports:salesByItem', () => {
    it('net quantity, revenue at the document rate, COGS from stock movements, margin', async () => {
      await docs()
      const res = await call('reports:salesByItem', R, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        report: {
          baseCurrency: 'IDR',
          from: R.from,
          to: R.to,
          rows: [
            {
              itemId: 'i1',
              sku: 'SKU-A',
              name: 'Barang A',
              qty: '12.0000',
              revenue: '10650050.0000',
              cogs: '7220000.0000',
              margin: '3430050.0000',
              marginPct: '32.21',
            },
            {
              itemId: 'i2',
              sku: 'SKU-B',
              name: 'Jasa Pasang',
              qty: '1.5000',
              revenue: '500000.0000',
              cogs: ZERO,
              margin: '500000.0000',
              marginPct: '100.00',
            },
            {
              itemId: 'i3',
              sku: 'SKU-C',
              name: 'Semen',
              qty: '6.0000',
              revenue: '100000.0000',
              cogs: '80000.0000',
              margin: '20000.0000',
              marginPct: '20.00',
            },
            {
              itemId: 'i4',
              sku: 'SKU-D',
              name: 'Kabel',
              qty: '2.5000',
              revenue: '25000.0125',
              cogs: '20000.0000',
              margin: '5000.0125',
              marginPct: '20.00',
            },
            {
              itemId: 'i5',
              sku: 'SKU-E',
              name: 'Bonus',
              qty: '1.0000',
              revenue: ZERO,
              cogs: ZERO,
              margin: ZERO,
              marginPct: null,
            },
          ],
          totals: {
            qty: '23.0000',
            revenue: '11275050.0125',
            cogs: '7320000.0000',
            margin: '3955050.0125',
            marginPct: '35.08',
          },
        },
      })
      const report = res.report as { rows: object[]; totals: object }
      expect(Object.keys(report)).toEqual(['baseCurrency', 'from', 'to', 'rows', 'totals'])
      expect(Object.keys(report.rows[0] as object)).toEqual([
        'itemId',
        'sku',
        'name',
        'qty',
        'revenue',
        'cogs',
        'margin',
        'marginPct',
      ])
      expect(Object.keys(report.totals)).toEqual(['qty', 'revenue', 'cogs', 'margin', 'marginPct'])
    })

    it('a credit-note-only item goes negative; empty range has null margin', async () => {
      await parties()
      await creditNote(backend, {
        id: 'r1',
        party: 'c1',
        status: 'posted',
        subtotal: '30',
        tax: '0',
        total: '30',
        createdAt: local(2027, 1, 3),
        lines: [{ item: 'i3', qty: '3', price: '10' }],
      })
      await movement(backend, {
        id: 'mr1',
        item: 'i3',
        qtyIn: '3',
        unitCost: '4',
        refType: 'sales_credit_note',
        refId: 'r1',
        at: local(2027, 1, 3),
      })
      expect((await call('reports:salesByItem', JAN)).report).toEqual({
        baseCurrency: 'IDR',
        from: JAN.from,
        to: JAN.to,
        rows: [
          {
            itemId: 'i3',
            sku: 'SKU-C',
            name: 'Semen',
            qty: '-3.0000',
            revenue: '-30.0000',
            cogs: '-12.0000',
            margin: '-18.0000',
            marginPct: '60.00',
          },
        ],
        totals: {
          qty: '-3.0000',
          revenue: '-30.0000',
          cogs: '-12.0000',
          margin: '-18.0000',
          marginPct: '60.00',
        },
      })
      expect((await call('reports:salesByItem', { from: 0, to: 0 })).report).toEqual({
        baseCurrency: 'IDR',
        from: 0,
        to: 0,
        rows: [],
        totals: { qty: ZERO, revenue: ZERO, cogs: ZERO, margin: ZERO, marginPct: null },
      })
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('reports:salesByItem', BAD_RANGES)
    })
  })

  // ── reports:salesByPeriod ────────────────────────────────────────────────

  describe('reports:salesByPeriod', () => {
    it('monthly buckets in local time, returns in the month of the credit note', async () => {
      await docs()
      const res = await call('reports:salesByPeriod', { ...R, granularity: 'month' }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        report: {
          baseCurrency: 'IDR',
          from: R.from,
          to: R.to,
          granularity: 'month',
          rows: [
            {
              key: '2026-11',
              from: NOV.from,
              to: NOV.to,
              invoiceCount: 1,
              subtotal: '10000000.0000',
              tax: '1100000.0000',
              total: '11100000.0000',
              returns: ZERO,
              net: '10000000.0000',
            },
            {
              key: '2026-12',
              from: DEC.from,
              to: DEC.to,
              invoiceCount: 1,
              subtotal: '1550050.0000',
              tax: ZERO,
              total: '1550050.0000',
              returns: ZERO,
              net: '1550050.0000',
            },
            {
              key: '2027-01',
              from: JAN.from,
              to: JAN.to,
              invoiceCount: 3,
              subtotal: '725000.0125',
              tax: '84750.0001',
              total: '809750.0126',
              returns: '1050000.0000',
              net: '-324999.9875',
            },
          ],
        },
      })
      const report = res.report as { rows: object[] }
      expect(Object.keys(report)).toEqual(['baseCurrency', 'from', 'to', 'granularity', 'rows'])
      expect(Object.keys(report.rows[0] as object)).toEqual([
        'key',
        'from',
        'to',
        'invoiceCount',
        'subtotal',
        'tax',
        'total',
        'returns',
        'net',
      ])
    })

    it('day and week buckets across the year end; an empty range lists zero buckets', async () => {
      await docs()
      const day = await call('reports:salesByPeriod', {
        from: dayStart(2026, 12, 31),
        to: dayStart(2027, 1, 2) - 1,
        granularity: 'day',
      })
      expect((day.report as { rows: Envelope[] }).rows).toEqual([
        {
          key: '2026-12-31',
          from: dayStart(2026, 12, 31),
          to: dayStart(2027, 1, 1) - 1,
          invoiceCount: 1,
          subtotal: '1550050.0000',
          tax: ZERO,
          total: '1550050.0000',
          returns: ZERO,
          net: '1550050.0000',
        },
        {
          key: '2027-01-01',
          from: dayStart(2027, 1, 1),
          to: dayStart(2027, 1, 2) - 1,
          invoiceCount: 0,
          subtotal: ZERO,
          tax: ZERO,
          total: ZERO,
          returns: ZERO,
          net: ZERO,
        },
      ])
      // Weeks start on Monday: Dec 28 2026 and Jan 4 2027.
      const week = await call('reports:salesByPeriod', {
        from: local(2026, 12, 31),
        to: local(2027, 1, 5),
        granularity: 'week',
      })
      expect(
        (week.report as { rows: Envelope[] }).rows.map((r) => [
          r.key,
          r.from,
          r.to,
          r.invoiceCount,
          r.subtotal,
        ])
      ).toEqual([
        ['2026-12-28', dayStart(2026, 12, 28), dayStart(2027, 1, 4) - 1, 2, '2050050.0000'],
        ['2027-01-04', dayStart(2027, 1, 4), dayStart(2027, 1, 11) - 1, 0, ZERO],
      ])
      // One second: the bucket is the whole local day.
      const one = await call('reports:salesByPeriod', {
        from: local(2027, 3, 3),
        to: local(2027, 3, 3),
        granularity: 'day',
      })
      expect(one).toEqual({
        ok: true,
        report: {
          baseCurrency: 'IDR',
          from: local(2027, 3, 3),
          to: local(2027, 3, 3),
          granularity: 'day',
          rows: [
            {
              key: '2027-03-03',
              from: dayStart(2027, 3, 3),
              to: dayStart(2027, 3, 4) - 1,
              invoiceCount: 0,
              subtotal: ZERO,
              tax: ZERO,
              total: ZERO,
              returns: ZERO,
              net: ZERO,
            },
          ],
        },
      })
    })

    it('caps the series at 1000 buckets', async () => {
      const res = await call('reports:salesByPeriod', {
        from: dayStart(2020, 1, 1),
        to: dayStart(2026, 1, 1),
        granularity: 'day',
      })
      const rows = (res.report as { rows: Envelope[] }).rows
      expect(rows.length).toBe(1000)
      expect(rows[999]?.key).toBe('2022-09-26')
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('reports:salesByPeriod', [
        ...BAD_RANGES.map((r) => (r && !Array.isArray(r) ? { ...r, granularity: 'day' } : r)),
        { from: 0, to: 1 },
        { from: 0, to: 1, granularity: 'year' },
        { from: 0, to: 1, granularity: 'Day' },
        { from: 0, to: 1, granularity: null },
      ])
    })
  })

  // ── reports:ppnSummary ───────────────────────────────────────────────────

  describe('reports:ppnSummary', () => {
    it('Keluaran vs Masukan per local month with the document lists', async () => {
      await docs()
      const res = await call('reports:ppnSummary', R, STAFF_WINDOW)
      const doc = (
        id: string,
        documentNumber: string,
        dateUtc: number,
        partyId: string,
        partyName: string,
        npwp: string | null,
        dpp: string,
        ppn: string,
        currencyCode = 'IDR',
        fxRateLocked = '1'
      ) => ({
        id,
        documentNumber,
        dateUtc,
        partyId,
        partyName,
        npwp,
        currencyCode,
        fxRateLocked,
        dpp,
        ppn,
      })
      expect(res).toEqual({
        ok: true,
        report: {
          baseCurrency: 'IDR',
          from: R.from,
          to: R.to,
          months: [
            {
              key: '2026-11',
              from: NOV.from,
              to: NOV.to,
              ppnKeluaran: '1100000.0000',
              ppnMasukan: ZERO,
              net: '1100000.0000',
              status: 'payable',
            },
            {
              key: '2026-12',
              from: DEC.from,
              to: DEC.to,
              ppnKeluaran: ZERO,
              ppnMasukan: ZERO,
              net: ZERO,
              status: 'nil',
            },
            {
              key: '2027-01',
              from: JAN.from,
              to: JAN.to,
              ppnKeluaran: '-30749.9999',
              ppnMasukan: '165000.0000',
              net: '-195749.9999',
              status: 'overpaid',
            },
          ],
          totals: {
            ppnKeluaran: '1069250.0001',
            ppnMasukan: '165000.0000',
            net: '904250.0001',
            status: 'payable',
          },
          invoices: [
            doc(
              'inv1',
              'INV/2026/001',
              local(2026, 11, 20),
              'c1',
              'PT Alpha',
              '01.234.567.8-901.000',
              '10000000.0000',
              '1100000.0000'
            ),
            doc(
              'inv2',
              'INV/2026/002',
              local(2026, 12, 31, 23, 30),
              'c2',
              'CV Beta',
              null,
              '1550050.0000',
              ZERO,
              'USD',
              '15500.5'
            ),
            doc(
              'inv3',
              'INV/2027/003',
              local(2027, 1, 3),
              'c2',
              'CV Beta',
              null,
              '500000.0000',
              '60000.0001'
            ),
            doc(
              'inv7',
              'INV/2027/007',
              local(2027, 1, 8),
              'c4',
              'Dinas Delta',
              '0012345678901234',
              '125000.0125',
              '13750.0000'
            ),
            doc(
              'inv8',
              'INV/2027/008',
              local(2027, 1, 9),
              'c3',
              'Toko Gamma',
              null,
              '100000.0000',
              '11000.0000'
            ),
          ],
          creditNotes: [
            doc(
              'cn1',
              'CN/2027/001',
              local(2027, 1, 12),
              'c1',
              'PT Alpha',
              '01.234.567.8-901.000',
              '1000000.0000',
              '110000.0000'
            ),
            doc(
              'cn3',
              'CN/2027/003',
              local(2027, 1, 14),
              'c3',
              'Toko Gamma',
              null,
              '50000.0000',
              '5500.0000'
            ),
          ],
          bills: [
            doc(
              'b2',
              'BILL/2026/002',
              local(2026, 12, 10),
              's2',
              'UD Kecil',
              null,
              '999999999999.9999',
              ZERO
            ),
            doc(
              'b1',
              'BILL/2027/001',
              local(2027, 1, 5),
              's1',
              'PT Pemasok',
              '0098765432109876',
              '2000000.0000',
              '220000.0000'
            ),
          ],
          debitNotes: [
            doc(
              'dn1',
              'DN/2027/001',
              local(2027, 1, 10),
              's1',
              'PT Pemasok',
              '0098765432109876',
              '500000.0000',
              '55000.0000'
            ),
          ],
        },
      })
      const report = res.report as { invoices: object[]; months: object[] }
      expect(Object.keys(report)).toEqual([
        'baseCurrency',
        'from',
        'to',
        'months',
        'totals',
        'invoices',
        'creditNotes',
        'bills',
        'debitNotes',
      ])
      expect(Object.keys(report.months[0] as object)).toEqual([
        'key',
        'from',
        'to',
        'ppnKeluaran',
        'ppnMasukan',
        'net',
        'status',
      ])
      expect(Object.keys(report.invoices[0] as object)).toEqual([
        'id',
        'documentNumber',
        'dateUtc',
        'partyId',
        'partyName',
        'npwp',
        'currencyCode',
        'fxRateLocked',
        'dpp',
        'ppn',
      ])
    })

    it('an empty range lists one nil month and no documents', async () => {
      const one = monthRange(2027, 2)
      expect(await call('reports:ppnSummary', one)).toEqual({
        ok: true,
        report: {
          baseCurrency: 'IDR',
          from: one.from,
          to: one.to,
          months: [
            {
              key: '2027-02',
              from: one.from,
              to: one.to,
              ppnKeluaran: ZERO,
              ppnMasukan: ZERO,
              net: ZERO,
              status: 'nil',
            },
          ],
          totals: { ppnKeluaran: ZERO, ppnMasukan: ZERO, net: ZERO, status: 'nil' },
          invoices: [],
          creditNotes: [],
          bills: [],
          debitNotes: [],
        },
      })
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('reports:ppnSummary', BAD_RANGES)
    })
  })

  // ── reports:exportEfaktur ────────────────────────────────────────────────

  describe('reports:exportEfaktur', () => {
    async function setNpwp(npwp: string, nitku = ''): Promise<void> {
      const res = await call('company:update', {
        name: 'PT Kita Sendiri',
        address: 'Jl. Kita 1',
        phone: '',
        email: '',
        npwp,
        nitku,
      })
      expect(res.ok).toBe(true)
    }

    function exportsDir(): string {
      return join(dataDir, 'exports')
    }

    const GOODS_END = ['\t\t\t\t</GoodService>']

    function good(f: {
      opt: string
      code: string
      name: string
      unit: string
      price: string
      qty: string
      taxBase: string
      otherTaxBase: string
      vat: string
    }): string[] {
      return [
        '\t\t\t\t<GoodService>',
        `\t\t\t\t\t<Opt>${f.opt}</Opt>`,
        `\t\t\t\t\t<Code>${f.code}</Code>`,
        `\t\t\t\t\t<Name>${f.name}</Name>`,
        `\t\t\t\t\t<Unit>${f.unit}</Unit>`,
        `\t\t\t\t\t<Price>${f.price}</Price>`,
        `\t\t\t\t\t<Qty>${f.qty}</Qty>`,
        '\t\t\t\t\t<TotalDiscount>0.00</TotalDiscount>',
        `\t\t\t\t\t<TaxBase>${f.taxBase}</TaxBase>`,
        `\t\t\t\t\t<OtherTaxBase>${f.otherTaxBase}</OtherTaxBase>`,
        '\t\t\t\t\t<VATRate>12</VATRate>',
        `\t\t\t\t\t<VAT>${f.vat}</VAT>`,
        '\t\t\t\t\t<STLGRate>0</STLGRate>',
        '\t\t\t\t\t<STLG>0.00</STLG>',
        ...GOODS_END,
      ]
    }

    /** One <TaxInvoice>; '' values are written self-closing. */
    function taxInvoice(f: {
      date: string
      trx: string
      ref: string
      seller: string
      buyerTin: string
      buyerDocument: string
      buyerCountry: string
      buyerDocumentNumber: string
      buyerName: string
      buyerAddress: string
      buyerEmail: string
      buyerIdtku: string
      goods: string[][]
    }): string[] {
      const el = (name: string, v: string) =>
        v === '' ? `\t\t\t<${name}/>` : `\t\t\t<${name}>${v}</${name}>`
      return [
        '\t\t<TaxInvoice>',
        el('TaxInvoiceDate', f.date),
        el('TaxInvoiceOpt', 'Normal'),
        el('TrxCode', f.trx),
        el('AddInfo', ''),
        el('CustomDoc', ''),
        el('CustomDocMonthYear', ''),
        el('RefDesc', f.ref),
        el('FacilityStamp', ''),
        el('SellerIDTKU', f.seller),
        el('BuyerTin', f.buyerTin),
        el('BuyerDocument', f.buyerDocument),
        el('BuyerCountry', f.buyerCountry),
        el('BuyerDocumentNumber', f.buyerDocumentNumber),
        el('BuyerName', f.buyerName),
        el('BuyerAdress', f.buyerAddress),
        el('BuyerEmail', f.buyerEmail),
        el('BuyerIDTKU', f.buyerIdtku),
        '\t\t\t<ListOfGoodService>',
        ...f.goods.flat(),
        '\t\t\t</ListOfGoodService>',
        '\t\t</TaxInvoice>',
      ]
    }

    function xmlFile(sellerTin: string, invoices: string[][]): string {
      return [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<TaxInvoiceBulk xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="TaxInvoice.xsd">',
        `\t<TIN>${sellerTin}</TIN>`,
        '\t<ListOfTaxInvoice>',
        ...invoices.flat(),
        '\t</ListOfTaxInvoice>',
        '</TaxInvoiceBulk>',
        '',
      ].join('\n')
    }

    it('writes the Coretax XML, lists skips and warnings, and audits the export', async () => {
      await docs()
      await setNpwp('01.234.567.8-901.2345', '000002')
      const res = await call('reports:exportEfaktur', R)
      const path = join(exportsDir(), `efaktur-coretax-20261101-20270131-${STAMP}.xml`)
      expect(res).toEqual({
        ok: true,
        paths: [path],
        invoiceCount: 3,
        lineCount: 4,
        skipped: [
          {
            invoiceId: 'inv2',
            documentNumber: 'INV/2026/002',
            reason: 'foreign_currency',
            detail: 'USD',
          },
          { invoiceId: 'inv8', documentNumber: 'INV/2027/008', reason: 'no_buyer_id' },
        ],
        warnings: [
          {
            invoiceId: 'inv1',
            documentNumber: 'INV/2026/001',
            reason: 'npwp_converted',
            detail: 'PT Alpha: 0012345678901000',
          },
          {
            invoiceId: 'inv1',
            documentNumber: 'INV/2026/001',
            reason: 'deadline_passed',
            detail: '2026-12-20',
          },
          {
            invoiceId: 'inv7',
            documentNumber: 'INV/2027/007',
            reason: 'unit_fallback',
            detail: 'Semen (zak)',
          },
        ],
      })
      expect(Object.keys(res)).toEqual([
        'ok',
        'paths',
        'invoiceCount',
        'lineCount',
        'skipped',
        'warnings',
      ])
      expect(readdirSync(exportsDir())).toEqual([`efaktur-coretax-20261101-20270131-${STAMP}.xml`])
      const seller = '0123456789012345000002'
      expect(readFileSync(path, 'utf8')).toBe(
        xmlFile('0123456789012345', [
          taxInvoice({
            date: '2026-11-20',
            trx: '04',
            ref: 'INV/2026/001',
            seller,
            buyerTin: '0012345678901000',
            buyerDocument: 'TIN',
            buyerCountry: 'IDN',
            buyerDocumentNumber: '',
            buyerName: 'PT Alpha',
            buyerAddress: 'Jl. Merdeka 1, Jakarta',
            buyerEmail: 'ap@alpha.co.id',
            buyerIdtku: '0012345678901000000000',
            goods: [
              good({
                opt: 'A',
                code: '000000',
                name: 'Barang A',
                unit: 'UM.0021',
                price: '1000000.00',
                qty: '10',
                taxBase: '10000000.00',
                otherTaxBase: '9166666.67',
                vat: '1100000.00',
              }),
            ],
          }),
          taxInvoice({
            date: '2027-01-03',
            trx: '01',
            ref: 'INV/2027/003',
            seller,
            buyerTin: '0000000000000000',
            buyerDocument: 'National ID',
            buyerCountry: 'IDN',
            buyerDocumentNumber: '3171014501900001',
            buyerName: 'CV Beta',
            buyerAddress: 'Jl. Merdeka 1, Jakarta',
            buyerEmail: '',
            buyerIdtku: '000000',
            goods: [
              good({
                opt: 'B',
                code: '000000',
                name: 'Jasa Pasang',
                unit: 'UM.0027',
                price: '333333.33',
                qty: '1.5',
                taxBase: '500000.00',
                otherTaxBase: '500000.00',
                vat: '60000.00',
              }),
            ],
          }),
          taxInvoice({
            date: '2027-01-08',
            trx: '02',
            ref: 'INV/2027/007',
            seller,
            buyerTin: '0012345678901234',
            buyerDocument: 'TIN',
            buyerCountry: 'IDN',
            buyerDocumentNumber: '',
            buyerName: 'Dinas Delta',
            buyerAddress: 'Jl. Merdeka 1, Jakarta',
            buyerEmail: '',
            buyerIdtku: '0012345678901234000001',
            goods: [
              good({
                opt: 'A',
                code: '000000',
                name: 'Semen',
                unit: 'UM.0033',
                price: '25000.00',
                qty: '4',
                taxBase: '100000.00',
                otherTaxBase: '91666.67',
                vat: '11000.00',
              }),
              good({
                opt: 'A',
                code: '123456',
                name: 'Kabel',
                unit: 'UM.0039',
                price: '10000.01',
                qty: '2.5',
                taxBase: '25000.01',
                otherTaxBase: '22916.68',
                vat: '2750.00',
              }),
            ],
          }),
        ])
      )
      expect(await auditRows(backend, 'efaktur_export')).toEqual([
        {
          entity: 'efaktur_export',
          entity_id: path,
          action: 'create',
          actor_user_id: rootId,
          before_json: null,
          after_json: JSON.stringify({
            from: R.from,
            to: R.to,
            format: 'coretax-xml',
            invoiceCount: 3,
            skippedCount: 2,
            files: 1,
          }),
          ts_utc: T0,
        },
      ])
    })

    it('the audit actor is the signed-in user who exported', async () => {
      await docs()
      await setNpwp('0123456789012345')
      const staff = await backend.sql<{ id: string }>(
        "SELECT id FROM users WHERE username = 'staff'"
      )
      await call('reports:exportEfaktur', JAN, STAFF_WINDOW)
      await call('reports:exportEfaktur', JAN, ADMIN_WINDOW)
      expect(
        (await auditRows(backend, 'efaktur_export')).map((r) => [r.actor_user_id, r.entity_id])
      ).toEqual([
        [staff[0]?.id, join(exportsDir(), `efaktur-coretax-20270101-20270131-${STAMP}.xml`)],
        [rootId, join(exportsDir(), `efaktur-coretax-20270101-20270131-${STAMP}.xml`)],
      ])
      // TS quirk: the same range at the same millisecond overwrites the file.
      expect(readdirSync(exportsDir())).toEqual([`efaktur-coretax-20270101-20270131-${STAMP}.xml`])
    })

    it('every skip reason, the checks order, and buyer identities other than NPWP / NIK', async () => {
      await parties()
      await setNpwp('0123456789012345')
      const c = (id: string, f: Partial<Parameters<typeof customer>[1]>) =>
        customer(backend, { id, code: id.toUpperCase(), name: `Pembeli ${id}`, ...f })
      const tin16 = '0011111111111111'
      await c('kb', { taxId: tin16, taxIdType: 'tin' })
      await c('kt', { taxId: '12345', taxIdType: 'tin' })
      await c('kn', { taxId: '1234', taxIdType: 'nik' })
      await c('kd', { taxId: '0022222222222222', taxIdType: 'tin', nitku: '999' })
      await c('kp', { taxIdType: 'passport', taxCountry: 'SGP' })
      await c('kq', { taxId: 'A1234567', taxIdType: 'passport' })
      // A blank address: a space, a zero-width space, a tab, a space.
      await c('ka', { taxId: '0033333333333333', address: String.fromCodePoint(32, 0x200b, 9, 32) })
      await c('ks', {
        name: 'Tan & <Sons>\u0007  "Ltd"',
        address: 'Orchard\nRoad  9',
        taxId: ' E 765 432 ',
        taxIdType: 'passport',
        taxCountry: 'SGP',
        email: "o'brien@tan.sg",
      })
      await c('ko', { taxId: 'KITAS-77', taxIdType: 'other', ppnCollector: 'other' })
      const at = local(2027, 2, 3)
      let n = 0
      const inv = async (
        party: string,
        lines: Array<[string, string, string, string?]>,
        extra = {}
      ) => {
        n += 1
        await salesInvoice(backend, {
          id: `k${String(n).padStart(2, '0')}`,
          party,
          number: `K-${n}`,
          status: 'posted',
          subtotal: '1',
          tax: '0',
          total: '1',
          createdAt: at + n,
          lines: lines.map(([item, qty, price, taxRate]) => ({
            item,
            qty,
            price,
            taxRate: taxRate ?? '11',
          })),
          ...extra,
        })
      }
      await inv('kb', [['i1', '1', '10']], { createdAt: local(2024, 12, 31, 23, 59) }) // k01
      await inv('kb', [
        ['i1', '1', '10', '11'],
        ['i1', '1', '10', '12'],
      ]) // k02 mixed
      await inv('kb', [['i1', '1', '10', '10']]) // k03 unsupported
      await inv('kb', [['i1', '1', '10', '0']]) // k04 zero rated
      await inv('kb', [['i1', '1.005', '0']]) // k05 qty precision (even on a free line)
      await inv('kt', [['i1', '1', '10']]) // k06 bad tin
      await inv('kn', [['i1', '1', '10']]) // k07 bad nik
      await inv('kd', [['i1', '1', '10']]) // k08 bad nitku
      await inv('kp', [['i1', '1', '10']]) // k09 missing document
      await inv('kq', [['i1', '1', '10']]) // k10 missing country
      await inv('ka', [['i1', '1', '10']]) // k11 missing address
      await inv('kb', [['i1', '1', '0']]) // k12 only free lines: neither exported nor skipped
      await inv('ks', [['i1', '3', '0.005', '11.00']]) // k13 exported (rate '11.00' == 11)
      await inv('ko', [['i2', '1', '100', '12']]) // k14 exported, other ID, collector 'other'
      await inv('kb', [['i1', '1', '10']], { currency: 'USD', rate: '17000' }) // k15 foreign
      const range = { from: local(2024, 12, 1), to: local(2027, 2, 28) }
      const res = await call('reports:exportEfaktur', range)
      const path = join(exportsDir(), `efaktur-coretax-20241201-20270228-${STAMP}.xml`)
      expect(res).toEqual({
        ok: true,
        paths: [path],
        invoiceCount: 2,
        lineCount: 2,
        skipped: [
          {
            invoiceId: 'k01',
            documentNumber: 'K-1',
            reason: 'before_coretax',
            detail: '2024-12-31',
          },
          { invoiceId: 'k02', documentNumber: 'K-2', reason: 'mixed_tax_rates', detail: '11, 12' },
          { invoiceId: 'k03', documentNumber: 'K-3', reason: 'unsupported_tax_rate', detail: '10' },
          { invoiceId: 'k04', documentNumber: 'K-4', reason: 'zero_rated' },
          { invoiceId: 'k05', documentNumber: 'K-5', reason: 'qty_precision', detail: '1.005' },
          { invoiceId: 'k06', documentNumber: 'K-6', reason: 'invalid_buyer_tin', detail: '12345' },
          { invoiceId: 'k07', documentNumber: 'K-7', reason: 'invalid_buyer_nik', detail: '1234' },
          { invoiceId: 'k08', documentNumber: 'K-8', reason: 'invalid_buyer_nitku', detail: '999' },
          { invoiceId: 'k09', documentNumber: 'K-9', reason: 'missing_buyer_document' },
          { invoiceId: 'k10', documentNumber: 'K-10', reason: 'missing_buyer_country' },
          { invoiceId: 'k11', documentNumber: 'K-11', reason: 'missing_buyer_address' },
          { invoiceId: 'k15', documentNumber: 'K-15', reason: 'foreign_currency', detail: 'USD' },
        ],
        warnings: [],
      })
      expect(readFileSync(path, 'utf8')).toBe(
        xmlFile('0123456789012345', [
          taxInvoice({
            date: '2027-02-03',
            trx: '04',
            ref: 'K-13',
            seller: '0123456789012345000000',
            buyerTin: '0000000000000000',
            buyerDocument: 'Passport',
            buyerCountry: 'SGP',
            buyerDocumentNumber: 'E 765 432',
            buyerName: 'Tan &amp; &lt;Sons&gt; &quot;Ltd&quot;',
            buyerAddress: 'Orchard Road 9',
            buyerEmail: 'o&apos;brien@tan.sg',
            buyerIdtku: '000000',
            goods: [
              good({
                opt: 'A',
                code: '000000',
                name: 'Barang A',
                unit: 'UM.0021',
                price: '0.01',
                qty: '3',
                taxBase: '0.02',
                otherTaxBase: '0.02',
                vat: '0.00',
              }),
            ],
          }),
          taxInvoice({
            date: '2027-02-03',
            trx: '03',
            ref: 'K-14',
            seller: '0123456789012345000000',
            buyerTin: '0000000000000000',
            buyerDocument: 'Other ID',
            buyerCountry: 'IDN',
            buyerDocumentNumber: 'KITAS-77',
            buyerName: 'Pembeli ko',
            buyerAddress: 'Jl. Merdeka 1, Jakarta',
            buyerEmail: '',
            buyerIdtku: '000000',
            goods: [
              good({
                opt: 'B',
                code: '000000',
                name: 'Jasa Pasang',
                unit: 'UM.0027',
                price: '100.00',
                qty: '1',
                taxBase: '100.00',
                otherTaxBase: '100.00',
                vat: '12.00',
              }),
            ],
          }),
        ])
      )
    })

    it('more than 1000 fakturs are split into numbered files', async () => {
      await parties()
      await setNpwp('0123456789012345')
      const at = local(2027, 1, 20)
      await backend.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1001)
         INSERT INTO sales_invoices (id, customer_id, currency_code, fx_rate_locked, subtotal, tax_amount, total,
           status, created_at, updated_at, document_number, issued_at_utc)
         SELECT printf('bulk%04d', i), 'c4', 'IDR', '1', '100', '11', '111', 'posted', ?, ?, printf('B-%04d', i), ?
         FROM n`,
        [at, at, at]
      )
      await backend.exec(
        `INSERT INTO sales_invoice_lines (id, sales_invoice_id, item_id, qty, unit_price, line_total, tax_rate, currency_code)
         SELECT id || '-l1', id, 'i1', '1', '100', '100', '11', 'IDR' FROM sales_invoices`
      )
      const res = await call('reports:exportEfaktur', JAN)
      const stem = join(exportsDir(), `efaktur-coretax-20270101-20270131-${STAMP}`)
      expect(res).toMatchObject({
        ok: true,
        paths: [`${stem}-1.xml`, `${stem}-2.xml`],
        invoiceCount: 1001,
        lineCount: 1001,
        skipped: [],
        warnings: [],
      })
      const second = readFileSync(`${stem}-2.xml`, 'utf8')
      expect(second.match(/<TaxInvoice>/g)?.length).toBe(1)
      expect(second).toContain('<RefDesc>B-1001</RefDesc>')
      expect(readFileSync(`${stem}-1.xml`, 'utf8').match(/<TaxInvoice>/g)?.length).toBe(1000)
      expect(
        (await auditRows(backend, 'efaktur_export')).map((r) => [r.entity_id, r.after_json])
      ).toEqual([
        [
          `${stem}-1.xml`,
          JSON.stringify({
            from: JAN.from,
            to: JAN.to,
            format: 'coretax-xml',
            invoiceCount: 1001,
            skippedCount: 0,
            files: 2,
          }),
        ],
      ])
    })

    it('every invoice skipped: ok with no file and no audit row', async () => {
      await docs()
      await setNpwp('0123456789012345')
      const res = await call('reports:exportEfaktur', DEC)
      expect(res).toEqual({
        ok: true,
        paths: [],
        invoiceCount: 0,
        lineCount: 0,
        skipped: [
          {
            invoiceId: 'inv2',
            documentNumber: 'INV/2026/002',
            reason: 'foreign_currency',
            detail: 'USD',
          },
        ],
        warnings: [],
      })
      expect(existsSync(exportsDir())).toBe(false)
      expect(await auditRows(backend, 'efaktur_export')).toEqual([])
    })

    it('EFAKTUR_NO_SELLER_NPWP without a 16-digit company NPWP; EFAKTUR_NO_INVOICES on an empty period', async () => {
      await docs()
      const noSeller = {
        ok: false,
        code: 'EFAKTUR_NO_SELLER_NPWP',
        message: 'company profile needs the 16-digit NPWP used for Coretax',
      }
      expect(await call('reports:exportEfaktur', R)).toEqual(noSeller)
      // A legacy 15-digit NPWP is refused too.
      await setNpwp('01.234.567.8-901.000')
      expect(await call('reports:exportEfaktur', R)).toEqual(noSeller)
      // The seller check comes first, even for an empty period.
      expect(await call('reports:exportEfaktur', { from: 0, to: 0 })).toEqual(noSeller)
      await setNpwp('0123456789012345')
      // Only drafts, voids and deleted invoices in the period.
      const empty = { from: dayStart(2027, 1, 4), to: dayStart(2027, 1, 8) - 1 }
      expect(await call('reports:exportEfaktur', empty)).toEqual({
        ok: false,
        code: 'EFAKTUR_NO_INVOICES',
        message: 'no posted invoices in the selected period',
      })
      expect(existsSync(exportsDir())).toBe(false)
      expect(await auditRows(backend, 'efaktur_export')).toEqual([])
    })

    it('rejects malformed requests without writing', async () => {
      await setNpwp('0123456789012345')
      await expectInvalid('reports:exportEfaktur', BAD_RANGES)
      expect(existsSync(exportsDir())).toBe(false)
    })
  })
})
