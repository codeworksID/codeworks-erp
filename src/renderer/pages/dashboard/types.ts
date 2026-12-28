/** Dashboard period presets (the KPI row, chart and widgets all use one range). */
export type Timeframe = '7d' | '30d' | '90d' | 'thisMonth' | 'thisYear' | '12m'

export const TIMEFRAMES: readonly Timeframe[] = ['7d', '30d', '90d', 'thisMonth', 'thisYear', '12m']

/** Inclusive epoch-seconds range for a timeframe, relative to `now` (local days). */
export function timeframeRange(
  tf: Timeframe,
  now: Date = new Date()
): { from: number; to: number } {
  const y = now.getFullYear()
  const m = now.getMonth()
  const d = now.getDate()
  const end = Math.floor(new Date(y, m, d, 23, 59, 59).getTime() / 1000)
  const start = (date: Date) => Math.floor(date.getTime() / 1000)
  switch (tf) {
    case '7d':
      return { from: start(new Date(y, m, d - 6)), to: end }
    case '30d':
      return { from: start(new Date(y, m, d - 29)), to: end }
    case '90d':
      return { from: start(new Date(y, m, d - 89)), to: end }
    case 'thisMonth':
      return { from: start(new Date(y, m, 1)), to: end }
    case 'thisYear':
      return { from: start(new Date(y, 0, 1)), to: end }
    case '12m':
      return { from: start(new Date(y, m - 11, 1)), to: end }
  }
}

/** One row of the recent-activity feed (a real document, linkable). */
export interface RecentTransactionItem {
  id: string
  type: 'sale_invoice' | 'vendor_bill' | 'sales_order' | 'purchase_order'
  documentNumber: string | null
  partnerName: string
  /** Epoch seconds (or ms — format.toDate accepts both). */
  date: number
  total: string
  currencyCode: string
  status: string
  amountPaid?: string | undefined
  dueAtUtc?: number | null | undefined
}
