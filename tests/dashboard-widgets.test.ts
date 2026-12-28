/**
 * Dashboard helpers: layout persistence + v2 migration, pipeline
 * grouping, the recent-activity feed, money/percent formatting for charts
 * and timeframe ranges.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  compactMoney,
  formatPercent,
  noBreakMoney,
} from '../src/renderer/pages/dashboard/chartUtils'
import { buildRecentFeed } from '../src/renderer/pages/dashboard/RecentTransactions'
import { timeframeRange } from '../src/renderer/pages/dashboard/types'
import {
  DEFAULT_WIDGETS,
  loadSavedWidgets,
  normalizeWidgets,
  STORAGE_KEY,
} from '../src/renderer/pages/dashboard/widgetConfig'
import { buildPipeline } from '../src/renderer/pages/dashboard/widgetData'

describe('widget layout', () => {
  beforeEach(() => window.localStorage.clear())

  it('defaults include the notifications panel and use translated (empty) titles', () => {
    const w = loadSavedWidgets()
    expect(w).toEqual(DEFAULT_WIDGETS)
    expect(w.some((x) => x.dataSource === 'notifications')).toBe(true)
    expect(w.every((x) => x.title === '')).toBe(true)
  })

  it('migrates a v2 layout: clears legacy English titles and adds notifications', () => {
    window.localStorage.setItem(
      'erp_dashboard_widgets_v2',
      JSON.stringify([
        {
          id: 'a',
          title: 'Financial Performance & Growth Curve',
          dataSource: 'financials',
          chartType: 'area_line',
          colSpan: 8,
        },
        {
          id: 'b',
          title: 'Omzet saya',
          dataSource: 'customers',
          chartType: 'pie_donut',
          colSpan: 4,
        },
      ])
    )
    const w = loadSavedWidgets()
    expect(w.map((x) => x.id)).toEqual(['a', 'widget-notifications', 'b'])
    expect(w[0]?.title).toBe('')
    expect(w[2]?.title).toBe('Omzet saya')
    expect(window.localStorage.getItem(STORAGE_KEY)).not.toBeNull()
  })

  it('drops invalid entries and fixes unsupported chart types', () => {
    const w = normalizeWidgets([
      { id: 'x', title: '', dataSource: 'recent_activity', chartType: 'pie_donut', colSpan: 8 },
      { id: 'y', title: '', dataSource: 'nope', chartType: 'bar_chart', colSpan: 8 },
      { id: 'z', title: '', dataSource: 'inventory', chartType: 'bar_chart', colSpan: 5 },
    ])
    expect(w).toEqual([
      { id: 'x', title: '', dataSource: 'recent_activity', chartType: 'data_table', colSpan: 8 },
    ])
    expect(normalizeWidgets('garbage')).toBeNull()
  })
})

describe('buildPipeline', () => {
  it('groups by displayed status in base currency and skips voids', () => {
    const now = new Date(2026, 9, 12)
    const due = (d: number) => Math.floor(new Date(2026, 9, d).getTime() / 1000)
    const p = buildPipeline(
      [
        {
          status: 'paid',
          amountPaid: '100',
          total: '100',
          dueAtUtc: due(1),
          currencyCode: 'IDR',
          fxRateLocked: '1',
        },
        {
          status: 'posted',
          amountPaid: '40',
          total: '100',
          dueAtUtc: due(20),
          currencyCode: 'IDR',
          fxRateLocked: '1',
        },
        {
          status: 'posted',
          amountPaid: '0',
          total: '10',
          dueAtUtc: due(1),
          currencyCode: 'USD',
          fxRateLocked: '16000',
        },
        {
          status: 'posted',
          amountPaid: '0',
          total: '70',
          dueAtUtc: due(30),
          currencyCode: 'IDR',
          fxRateLocked: '1',
        },
        {
          status: 'draft',
          amountPaid: '0',
          total: '5',
          dueAtUtc: null,
          currencyCode: 'IDR',
          fxRateLocked: '1',
        },
        {
          status: 'void',
          amountPaid: '0',
          total: '999',
          dueAtUtc: null,
          currencyCode: 'IDR',
          fxRateLocked: '1',
        },
      ],
      2,
      1,
      now
    )
    expect(p.invoices).toBe(5)
    expect(p.buckets.paid).toEqual({ amount: '100', count: 1 })
    expect(p.buckets.partial).toEqual({ amount: '100', count: 1 })
    expect(p.buckets.overdue).toEqual({ amount: '160000', count: 1 })
    expect(p.buckets.posted).toEqual({ amount: '70', count: 1 })
    expect(p.buckets.draft.count).toBe(1)
    expect(p.quotes).toBe(2)
    expect(p.orders).toBe(1)
  })
})

describe('buildRecentFeed', () => {
  it('merges documents newest first with numbers and party names', () => {
    const feed = buildRecentFeed({
      invoices: [
        {
          id: 'i1',
          documentNumber: 'INV-1',
          customerName: 'A',
          customerId: 'c',
          issuedAtUtc: 200,
          postedAtUtc: 200,
          createdAt: 100,
          total: '10',
          currencyCode: 'IDR',
          status: 'posted',
          amountPaid: '0',
          dueAtUtc: 300,
        },
      ],
      bills: [],
      orders: [
        {
          id: 'o1',
          documentNumber: null,
          customerName: 'B',
          customerId: 'c',
          issuedAtUtc: null,
          createdAt: 500,
          total: '5',
          currencyCode: 'IDR',
          status: 'draft',
        },
      ],
      purchaseOrders: [],
    })
    expect(feed.map((f) => f.id)).toEqual(['o1', 'i1'])
    expect(feed[1]?.documentNumber).toBe('INV-1')
    expect(feed[1]?.date).toBe(200_000)
  })
})

describe('chart formatting', () => {
  it('compact money per locale', () => {
    expect(compactMoney('862612200', 'id')).toBe('Rp 863 jt')
    expect(compactMoney('1500000', 'id')).toBe('Rp 1,5 jt')
    expect(compactMoney('2500000000', 'en')).toBe('Rp 2.5B')
    expect(compactMoney('-1500000', 'en')).toBe('−Rp 1.5M')
    expect(compactMoney('500', 'id')).toBe('Rp 500')
  })

  it('no-break money keeps the sign with the digits', () => {
    expect(noBreakMoney('-Rp 1.000')).toBe('−Rp 1.000')
  })

  it('percent with locale decimal and sign', () => {
    expect(formatPercent(12.345, 'id')).toBe('12,3%')
    expect(formatPercent(-5, 'en')).toBe('−5.0%')
    expect(formatPercent(Number.NaN)).toBe('–')
  })

  it('timeframes are inclusive local-day ranges', () => {
    const now = new Date(2026, 9, 12, 15)
    const r = timeframeRange('7d', now)
    expect(r.from).toBe(Math.floor(new Date(2026, 9, 6).getTime() / 1000))
    expect(r.to).toBe(Math.floor(new Date(2026, 9, 12, 23, 59, 59).getTime() / 1000))
    expect(timeframeRange('thisYear', now).from).toBe(
      Math.floor(new Date(2026, 0, 1).getTime() / 1000)
    )
  })
})
