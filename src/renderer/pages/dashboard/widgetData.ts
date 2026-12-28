/**
 * Self-loading data hooks for dashboard widgets. Each widget fetches only
 * what it shows, for the dashboard period, and reloads when the user hits
 * Refresh (`refreshKey`). Failures surface as toasts (useReportData).
 */
import { deriveDisplayStatus } from '@renderer/components/StatusBadge'
import { toDecimalSafe } from '@renderer/lib/format'
import { fromReport, useReportData } from '@renderer/pages/reports/reportKit'
import type { InventoryItemStockTotal, PartyReport, SalesInvoice } from '@shared/ipc'
import Decimal from 'decimal.js'
import { toBaseAmount } from './revenueMetrics'

export interface Range {
  from: number
  to: number
}

export function usePartyStats(kind: 'customer' | 'supplier', range: Range, refreshKey: number) {
  return useReportData<PartyReport>(`${kind}:${range.from}:${range.to}:${refreshKey}`, async () =>
    fromReport(
      kind === 'customer'
        ? await window.api.reportsSalesByCustomer(range)
        : await window.api.reportsPurchasesBySupplier(range)
    )
  )
}

export const PIPELINE_KEYS = ['paid', 'partial', 'posted', 'overdue', 'draft'] as const
export type PipelineKey = (typeof PIPELINE_KEYS)[number]

export interface PipelineData {
  buckets: Record<PipelineKey, { amount: string; count: number }>
  quotes: number
  orders: number
  invoices: number
}

/** Group invoices by displayed status (posted → partial / overdue / open), base currency. */
export function buildPipeline(
  invoices: readonly Pick<
    SalesInvoice,
    'status' | 'amountPaid' | 'total' | 'dueAtUtc' | 'currencyCode' | 'fxRateLocked'
  >[],
  quotes: number,
  orders: number,
  now: Date = new Date()
): PipelineData {
  const acc: Record<PipelineKey, { amount: Decimal; count: number }> = {
    paid: { amount: new Decimal(0), count: 0 },
    partial: { amount: new Decimal(0), count: 0 },
    posted: { amount: new Decimal(0), count: 0 },
    overdue: { amount: new Decimal(0), count: 0 },
    draft: { amount: new Decimal(0), count: 0 },
  }
  let count = 0
  for (const inv of invoices) {
    if (inv.status === 'void') continue
    count += 1
    const shown = deriveDisplayStatus({
      status: inv.status,
      amountPaid: inv.amountPaid,
      total: inv.total,
      dueDate: inv.dueAtUtc,
      now,
    })
    const key = (PIPELINE_KEYS as readonly string[]).includes(shown)
      ? (shown as PipelineKey)
      : 'posted'
    acc[key].count += 1
    const base = toBaseAmount(inv)
    if (base) acc[key].amount = acc[key].amount.plus(base)
  }
  return {
    buckets: Object.fromEntries(
      PIPELINE_KEYS.map((k) => [k, { amount: acc[k].amount.toFixed(), count: acc[k].count }])
    ) as PipelineData['buckets'],
    quotes,
    orders,
    invoices: count,
  }
}

export function usePipeline(range: Range, refreshKey: number) {
  return useReportData<PipelineData>(
    `pipeline:${range.from}:${range.to}:${refreshKey}`,
    async () => {
      const [inv, quotes, orders] = await Promise.all([
        window.api.listInvoices({ from: range.from, to: range.to }),
        window.api.listQuotes({ from: range.from, to: range.to }),
        window.api.listOrders({ from: range.from, to: range.to }),
      ])
      return {
        ok: true as const,
        data: buildPipeline(inv.invoices, quotes.quotes.length, orders.orders.length),
      }
    }
  )
}

export function useInventoryTotals(refreshKey: number) {
  return useReportData<InventoryItemStockTotal[]>(`inventory:${refreshKey}`, async () => {
    const res = await window.api.listStockLevels({})
    return { ok: true as const, data: res.totals ?? [] }
  })
}

/** Σ stockValue as a decimal string. */
export function inventoryValue(rows: readonly InventoryItemStockTotal[]): string {
  return rows.reduce((a, r) => a.plus(toDecimalSafe(r.stockValue)), new Decimal(0)).toFixed()
}
