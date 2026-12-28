/**
 * Recent activity: the latest invoices, bills, sales orders and purchase
 * orders, newest first — document number (never an internal id), party,
 * translated status badge, amount; every row opens its detail page.
 */
import { StatusBadge } from '@renderer/components/StatusBadge'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { useReportData } from '@renderer/pages/reports/reportKit'
import { useRoute } from '@renderer/router'
import { FileText, ShoppingBag, ShoppingCart, Truck } from 'lucide-react'
import { useMemo, useState } from 'react'
import { noBreakMoney } from './chartUtils'
import type { RecentTransactionItem } from './types'

const PER_TYPE = 8

/** Merge the four document lists into one newest-first feed. */
export function buildRecentFeed(input: {
  invoices: readonly {
    id: string
    documentNumber: string | null
    customerName?: string | null | undefined
    customerId: string
    issuedAtUtc?: number | null | undefined
    postedAtUtc: number | null
    createdAt: number
    total: string
    currencyCode: string
    status: string
    amountPaid: string
    dueAtUtc: number | null
  }[]
  bills: readonly {
    id: string
    documentNumber: string | null
    supplierName?: string | null | undefined
    supplierId: string
    issuedAtUtc?: number | null | undefined
    postedAtUtc: number | null
    createdAt: number
    total: string
    currencyCode: string
    status: string
    amountPaid: string
    dueAtUtc: number | null
  }[]
  orders: readonly {
    id: string
    documentNumber: string | null
    customerName?: string | null | undefined
    customerId: string
    issuedAtUtc: number | null
    createdAt: number
    total: string
    currencyCode: string
    status: string
  }[]
  purchaseOrders: readonly {
    id: string
    documentNumber: string | null
    supplierName?: string | null | undefined
    supplierId: string
    issuedAtUtc: number | null
    createdAt: number
    total: string
    currencyCode: string
    status: string
  }[]
}): RecentTransactionItem[] {
  // createdAt is epoch ms in the DB; document dates are epoch seconds.
  const ms = (sec: number | null | undefined, createdAt: number) =>
    sec ? sec * 1000 : createdAt < 1e12 ? createdAt * 1000 : createdAt
  const list: RecentTransactionItem[] = [
    ...input.invoices.map((i) => ({
      id: i.id,
      type: 'sale_invoice' as const,
      documentNumber: i.documentNumber,
      partnerName: i.customerName ?? '',
      date: ms(i.issuedAtUtc ?? i.postedAtUtc, i.createdAt),
      total: i.total,
      currencyCode: i.currencyCode,
      status: i.status,
      amountPaid: i.amountPaid,
      dueAtUtc: i.dueAtUtc,
    })),
    ...input.bills.map((b) => ({
      id: b.id,
      type: 'vendor_bill' as const,
      documentNumber: b.documentNumber,
      partnerName: b.supplierName ?? '',
      date: ms(b.issuedAtUtc ?? b.postedAtUtc, b.createdAt),
      total: b.total,
      currencyCode: b.currencyCode,
      status: b.status,
      amountPaid: b.amountPaid,
      dueAtUtc: b.dueAtUtc,
    })),
    ...input.orders.map((o) => ({
      id: o.id,
      type: 'sales_order' as const,
      documentNumber: o.documentNumber,
      partnerName: o.customerName ?? '',
      date: ms(o.issuedAtUtc, o.createdAt),
      total: o.total,
      currencyCode: o.currencyCode,
      status: o.status,
    })),
    ...input.purchaseOrders.map((p) => ({
      id: p.id,
      type: 'purchase_order' as const,
      documentNumber: p.documentNumber,
      partnerName: p.supplierName ?? '',
      date: ms(p.issuedAtUtc, p.createdAt),
      total: p.total,
      currencyCode: p.currencyCode,
      status: p.status,
    })),
  ]
  return list.sort((a, b) => b.date - a.date)
}

const ROUTE = {
  sale_invoice: 'invoiceDetail',
  vendor_bill: 'billDetail',
  sales_order: 'orderDetail',
  purchase_order: 'poDetail',
} as const

const ICON = {
  sale_invoice: FileText,
  sales_order: ShoppingCart,
  vendor_bill: ShoppingBag,
  purchase_order: Truck,
} as const

type Filter = 'all' | 'sales' | 'purchasing'

export function RecentTransactions({ refreshKey }: { refreshKey: number }) {
  const t = useT()
  const f = useFormatters()
  const { navigate } = useRoute()
  const [filter, setFilter] = useState<Filter>('all')

  const { data, loading } = useReportData<RecentTransactionItem[]>(
    `recent:${refreshKey}`,
    async () => {
      const [inv, bills, orders, pos] = await Promise.all([
        window.api.listInvoices({ limit: PER_TYPE }),
        window.api.listVendorBills({ limit: PER_TYPE }),
        window.api.listOrders({ limit: PER_TYPE }),
        window.api.listPurchaseOrders({ limit: PER_TYPE }),
      ])
      return {
        ok: true as const,
        data: buildRecentFeed({
          invoices: inv.invoices,
          bills: bills.vendorBills,
          orders: orders.orders,
          purchaseOrders: pos.purchaseOrders,
        }),
      }
    }
  )

  const rows = useMemo(() => {
    const all = data ?? []
    const filtered =
      filter === 'sales'
        ? all.filter((r) => r.type === 'sale_invoice' || r.type === 'sales_order')
        : filter === 'purchasing'
          ? all.filter((r) => r.type === 'vendor_bill' || r.type === 'purchase_order')
          : all
    return filtered.slice(0, PER_TYPE)
  }, [data, filter])

  return (
    <div className="flex flex-col gap-3" data-testid="recent-transactions">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2">
        <fieldset className="m-0 flex min-w-0 items-center gap-1 rounded-lg border bg-muted/30 p-0.5 text-xs">
          {(['all', 'sales', 'purchasing'] as const).map((k) => (
            <button
              key={k}
              type="button"
              aria-pressed={filter === k}
              onClick={() => setFilter(k)}
              className={cn(
                'rounded-md px-2.5 py-1 font-medium transition-colors',
                filter === k
                  ? 'bg-background text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              )}
              data-testid={`recent-filter-${k}`}
            >
              {t(`dash.recent.filter.${k}`)}
            </button>
          ))}
        </fieldset>
        <div className="flex items-center gap-3 text-xs">
          <button
            type="button"
            onClick={() => navigate('sales')}
            className="font-medium text-primary hover:underline"
          >
            {t('dash.recent.toSales')}
          </button>
          <button
            type="button"
            onClick={() => navigate('purchasing')}
            className="font-medium text-primary hover:underline"
          >
            {t('dash.recent.toPurchasing')}
          </button>
        </div>
      </div>

      {loading && !data ? (
        <div className="flex flex-col gap-2" aria-busy="true">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="h-10 skeleton rounded-md" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <div className="py-8 text-center text-xs text-muted-foreground" data-testid="recent-empty">
          {t('dash.recent.empty')}
        </div>
      ) : (
        <ul className="divide-y divide-border/50">
          {rows.map((r) => {
            const Icon = ICON[r.type]
            return (
              <li key={`${r.type}-${r.id}`}>
                <button
                  type="button"
                  onClick={() => navigate(ROUTE[r.type], { id: r.id })}
                  className="flex w-full min-w-0 items-center justify-between gap-3 rounded-md px-1 py-2 text-left text-xs hover:bg-muted/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid={`recent-row-${r.id}`}
                >
                  <span className="flex min-w-0 items-center gap-3">
                    <span className="shrink-0 rounded-md bg-muted/70 p-1.5">
                      <Icon className="size-3.5 text-muted-foreground" aria-hidden />
                    </span>
                    <span className="min-w-0">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-semibold">
                          {r.documentNumber ?? t('dash.recent.noNumber')}
                        </span>
                        <span className="shrink-0 text-[0.6875rem] text-muted-foreground">
                          {t(`dash.recent.type.${r.type}`)}
                        </span>
                      </span>
                      <span className="block truncate text-[0.6875rem] text-muted-foreground">
                        {[r.partnerName, f.date(r.date)].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-3">
                    <StatusBadge
                      status={r.status}
                      amountPaid={r.amountPaid}
                      total={r.total}
                      dueDate={r.dueAtUtc}
                      className="text-[0.6875rem]"
                    />
                    <span className="w-28 whitespace-nowrap text-right font-semibold tabular-nums">
                      {noBreakMoney(f.money(r.total, r.currencyCode))}
                    </span>
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
