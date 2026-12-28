/**
 * Pure helpers behind the reports hub: ranges, comparison periods, doc
 * routing, print/CSV document model, aging buckets, stock totals.
 */
import { describe, expect, it } from 'vitest'
import {
  AGING_BUCKETS,
  agingBucketFor,
  groupAgingByParty,
} from '../src/renderer/pages/reports/agingReport'
import {
  asOfToEpoch,
  bucketLabel,
  bucketShortLabel,
  buildReportCsv,
  buildReportHtml,
  comparisonRange,
  docRouteFor,
  percentOf,
  type ReportDoc,
  rangeToEpoch,
  reportFilename,
} from '../src/renderer/pages/reports/reportUtils'
import { totalsFromLevels } from '../src/renderer/pages/reports/stockPpnReports'

describe('ranges', () => {
  it('converts a picker range to inclusive local epoch seconds', () => {
    const r = rangeToEpoch({ from: '2026-10-01', to: '2026-10-31' })
    expect(r.from).toBe(Math.floor(new Date(2026, 9, 1).getTime() / 1000))
    expect(r.to).toBe(Math.floor(new Date(2026, 9, 31, 23, 59, 59, 999).getTime() / 1000))
  })

  it('open ends fall back to 0 / now and reversed ranges are swapped', () => {
    const now = new Date(2026, 9, 12, 10)
    expect(rangeToEpoch({ from: '', to: '' }, now)).toEqual({
      from: 0,
      to: Math.floor(now.getTime() / 1000),
    })
    const r = rangeToEpoch({ from: '2026-10-31', to: '2026-10-01' })
    expect(r.from).toBeLessThan(r.to)
  })

  it('as-of is the end of that day', () => {
    expect(asOfToEpoch('2026-12-31')).toBe(
      Math.floor(new Date(2026, 11, 31, 23, 59, 59, 999).getTime() / 1000)
    )
  })

  it('previous period has the same length, right before', () => {
    expect(comparisonRange({ from: '2026-10-01', to: '2026-10-31' }, 'previous')).toEqual({
      from: '2026-08-31',
      to: '2026-09-30',
    })
    expect(comparisonRange({ from: '2026-10-01', to: '2026-10-31' }, 'lastYear')).toEqual({
      from: '2025-10-01',
      to: '2025-10-31',
    })
    expect(comparisonRange({ from: '2026-10-01', to: '2026-10-31' }, 'none')).toBeNull()
    expect(comparisonRange({ from: '', to: '2026-10-31' }, 'previous')).toBeNull()
  })
})

describe('document routing', () => {
  it('maps document types (and voids) to detail routes', () => {
    expect(docRouteFor('sales_invoice')).toBe('invoiceDetail')
    expect(docRouteFor('sales_invoice_void')).toBe('invoiceDetail')
    expect(docRouteFor('vendor_bill')).toBe('billDetail')
    expect(docRouteFor('purchase_debit_note')).toBe('debitNoteDetail')
    expect(docRouteFor('item')).toBe('itemDetail')
    expect(docRouteFor('stock_adjustment')).toBeNull()
    expect(docRouteFor(null)).toBeNull()
  })
})

describe('labels', () => {
  it('bucket labels per granularity and locale', () => {
    expect(bucketLabel('2026-10', 'month', 'id', '')).toBe('Okt 2026')
    expect(bucketLabel('2026-10-05', 'day', 'en', '')).toBe('5 Oct 2026')
    expect(bucketLabel('2026-10-05', 'week', 'id', 'Mg.')).toBe('Mg. 5 Okt 2026')
    expect(bucketShortLabel('2026-10', 'month', 'id')).toBe('Okt 26')
    expect(bucketShortLabel('2026-10-05', 'day', 'id')).toBe('5/10')
  })

  it('percentages are locale formatted and safe on zero', () => {
    expect(percentOf('25', '200', 'id')).toBe('12,5%')
    expect(percentOf('1', '0', 'en')).toBe('–')
  })

  it('export filenames are safe basenames', () => {
    expect(reportFilename('laba rugi/2026', new Date(2026, 9, 12))).toBe('laba-rugi-2026-20261012')
  })
})

describe('report document model', () => {
  const doc: ReportDoc = {
    title: 'Laba <Rugi>',
    subtitle: '1 Okt 2026 – 31 Okt 2026',
    columns: [{ header: 'Akun' }, { header: 'Jumlah', align: 'right' }],
    rows: [
      { kind: 'section', cells: ['Pendapatan'] },
      { cells: ['=4100 Penjualan', { money: '34458840.0000' }] },
      { kind: 'total', cells: ['Laba', { money: '-1500.5000' }] },
    ],
    notes: ['Seimbang'],
  }

  it('HTML is formatted, escaped and self-contained', () => {
    const html = buildReportHtml(doc, { locale: 'id', companyName: 'PT A & B' })
    expect(html).toContain('Rp 34.458.840')
    expect(html).toContain('-Rp 1.501')
    expect(html).toContain('Laba &lt;Rugi&gt;')
    expect(html).toContain('PT A &amp; B')
    expect(html).not.toContain('<script')
    expect(html).toContain('class="total"')
  })

  it('CSV holds clearly numeric whole-rupiah values and escapes formulas', () => {
    const csv = buildReportCsv(doc, 'id')
    const lines = csv.split(/\r?\n/)
    expect(lines[0]).toBe('Akun,Jumlah')
    expect(csv).toContain('34458840')
    expect(csv).not.toContain('34458840.0000')
    expect(csv).toContain('-1501')
    expect(csv).toContain("'=4100 Penjualan")
  })
})

describe('aging', () => {
  const asOf = 1_000_000_000
  const day = 86_400

  it('buckets mirror main: not due, then 1–30 / 31–60 / 61–90 / 90+', () => {
    expect(agingBucketFor(asOf, asOf + day)).toBe('current')
    expect(agingBucketFor(asOf, asOf)).toBe('current')
    expect(agingBucketFor(asOf, asOf - day)).toBe('b0_30')
    expect(agingBucketFor(asOf, asOf - 30 * day)).toBe('b0_30')
    expect(agingBucketFor(asOf, asOf - 31 * day)).toBe('b31_60')
    expect(agingBucketFor(asOf, asOf - 75 * day)).toBe('b61_90')
    expect(agingBucketFor(asOf, asOf - 91 * day)).toBe('b90Plus')
    expect(AGING_BUCKETS).toHaveLength(5)
  })

  it('groups by party, skips settled and future-dated documents, sorts by total', () => {
    const rows = groupAgingByParty(
      [
        { partyId: 'a', partyName: 'A', open: '100', dueAtUtc: asOf + day, dateUtc: asOf - day },
        {
          partyId: 'a',
          partyName: 'A',
          open: '50',
          dueAtUtc: asOf - 40 * day,
          dateUtc: asOf - 70 * day,
        },
        {
          partyId: 'b',
          partyName: 'B',
          open: '500',
          dueAtUtc: asOf - 100 * day,
          dateUtc: asOf - 130 * day,
        },
        { partyId: 'b', partyName: 'B', open: '0', dueAtUtc: asOf, dateUtc: asOf },
        { partyId: 'c', partyName: 'C', open: '10', dueAtUtc: asOf, dateUtc: asOf + day },
      ],
      asOf
    )
    expect(rows.map((r) => r.partyId)).toEqual(['b', 'a'])
    expect(rows[1]?.buckets.current).toBe('100')
    expect(rows[1]?.buckets.b31_60).toBe('50')
    expect(rows[1]?.total).toBe('150')
    expect(rows[1]?.count).toBe(2)
    expect(rows[0]?.buckets.b90Plus).toBe('500')
  })
})

describe('stock totals fallback', () => {
  it('sums level rows per item and flags low stock', () => {
    const totals = totalsFromLevels([
      { itemId: 'i', sku: 'S', name: 'N', uom: 'pcs', qty: '3', stockValue: '30', minQty: '5' },
      { itemId: 'i', sku: 'S', name: 'N', uom: 'pcs', qty: '1', stockValue: '10', minQty: '5' },
    ])
    expect(totals).toHaveLength(1)
    expect(totals[0]?.qty).toBe('4')
    expect(totals[0]?.stockValue).toBe('40')
    expect(totals[0]?.avgCost).toBe('10.0000')
    expect(totals[0]?.isLow).toBe(true)
  })
})
