/**
 * AgingTab — "Umur Piutang": five clickable bucket cards (Belum jatuh
 * tempo · 1–30 · 31–60 · 61–90 · > 90 hari) from the GL-based
 * `sales:getARAgings`, plus a per-customer breakdown of open invoices.
 * Clicking a bucket (or a customer row / cell) opens the Faktur tab
 * filtered to it.
 */
import { DataTable } from '@renderer/components/DataTable'
import { Card } from '@renderer/components/ui/card'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { MoneyCell } from '@renderer/pages/shared/Field'
import { baseCurrency } from '@renderer/state/Region'
import type { AgingByPartyReport, SalesAragings, SalesInvoice } from '@shared/ipc'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import { useMemo } from 'react'
import { AGING_BUCKETS, buildCustomerAging, type CustomerAgingRow } from './salesData'
import type { AgingBucket } from './salesIntent'

export interface AgingTabProps {
  aging: SalesAragings | null
  /**
   * GL-based per-customer report (`reports:agingByParty`, kind 'ar'); its rows
   * add up exactly to the cards. Falls back to open invoice balances when absent.
   */
  partyReport?: AgingByPartyReport | null | undefined
  invoices: readonly SalesInvoice[]
  loading?: boolean | undefined
  /** Open the invoice list filtered to a bucket and/or customer. */
  onDrill: (filter: { bucket?: AgingBucket | undefined; customerId?: string | undefined }) => void
  now?: Date | undefined
}

const TONE: Record<AgingBucket, string> = {
  current: 'border-l-emerald-500',
  b0_30: 'border-l-amber-400',
  b31_60: 'border-l-orange-500',
  b61_90: 'border-l-red-500',
  b90Plus: 'border-l-red-700',
}

type AgingRow = CustomerAgingRow & Record<string, unknown>

export function AgingTab({ aging, partyReport, invoices, loading, onDrill, now }: AgingTabProps) {
  const t = useT()
  const f = useFormatters()
  const base = aging?.baseCurrency ?? baseCurrency()
  const rows = useMemo<AgingRow[]>(
    () =>
      partyReport
        ? partyReport.parties.map((p) => ({
            customerId: p.partyId,
            customerName: p.partyName,
            buckets: p.buckets,
            total: p.total,
            count: AGING_BUCKETS.reduce((n, b) => n + (p.counts[b] ?? 0), 0),
          }))
        : (buildCustomerAging(invoices, now) as AgingRow[]),
    [partyReport, invoices, now]
  )
  const totalCount = aging ? AGING_BUCKETS.reduce((n, b) => n + (aging.counts[b] ?? 0), 0) : 0

  const columns = useMemo(() => {
    const h = legacyCreateColumnHelper<AgingRow & RowData>()
    const bucketCol = (b: AgingBucket) =>
      h.accessor((r) => Number((r as AgingRow).buckets[b]), {
        id: b,
        header: t(`sales.aging.bucketShort.${b}`),
        size: 130,
        meta: { align: 'right', numeric: true },
        cell: (i) => {
          const r = i.row.original as AgingRow
          const v = r.buckets[b]
          if (Number(v) === 0)
            return <span className="block text-right text-muted-foreground">–</span>
          return (
            <button
              type="button"
              className="block w-full text-right tabular-nums hover:underline"
              onClick={(e) => {
                e.stopPropagation()
                onDrill({ bucket: b, customerId: r.customerId })
              }}
              data-testid={`aging-cell-${r.customerId}-${b}`}
            >
              {f.money(v, base)}
            </button>
          )
        },
      })
    return [
      h.accessor('customerName', { header: t('documents.customer'), size: 200 }),
      ...AGING_BUCKETS.map(bucketCol),
      h.accessor((r) => Number((r as AgingRow).total), {
        id: 'total',
        header: t('sales.aging.total'),
        size: 140,
        meta: { align: 'right', numeric: true },
        cell: (i) => (
          <MoneyCell
            value={(i.row.original as AgingRow).total}
            currency={base}
            className="font-semibold"
          />
        ),
      }),
    ]
  }, [t, f, base, onDrill])

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4" data-testid="aging-tab">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        {AGING_BUCKETS.map((b) => (
          <button
            key={b}
            type="button"
            onClick={() => onDrill({ bucket: b })}
            className="text-left"
            data-testid={`ar-bucket-${b}`}
          >
            <Card
              className={cn(
                'flex h-full flex-col gap-1 border-l-4 p-4 transition-colors hover:bg-muted/50',
                TONE[b]
              )}
            >
              <span className="text-xs font-medium text-muted-foreground">
                {t(`sales.aging.bucket.${b}`)}
              </span>
              <span className="break-words text-lg font-semibold tabular-nums leading-tight">
                {aging ? f.money(aging.buckets[b], base) : '–'}
              </span>
              <span className="text-xs text-muted-foreground">
                {t('sales.aging.invoiceCount', { count: aging?.counts[b] ?? 0 })}
              </span>
            </Card>
          </button>
        ))}
        <Card className="flex flex-col gap-1 p-4" data-testid="ar-bucket-total">
          <span className="text-xs font-medium text-muted-foreground">
            {t('sales.aging.total')}
          </span>
          <span className="break-words text-lg font-semibold tabular-nums leading-tight">
            {aging ? f.money(aging.total, base) : '–'}
          </span>
          <span className="text-xs text-muted-foreground">
            {t('sales.aging.invoiceCount', { count: totalCount })}
          </span>
        </Card>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2">
        <h3 className="text-sm font-semibold">{t('sales.aging.byCustomer')}</h3>
        <DataTable<AgingRow>
          columns={columns}
          data={rows}
          loading={loading === true}
          ariaLabel={t('sales.aging.byCustomer')}
          emptyState={t('sales.aging.empty')}
          emptyDescription={t('sales.aging.emptyHint')}
          filterPlaceholder={t('sales.list.searchCustomer')}
          onRowClick={(r) => onDrill({ customerId: r.customerId })}
        />
      </div>
    </div>
  )
}
