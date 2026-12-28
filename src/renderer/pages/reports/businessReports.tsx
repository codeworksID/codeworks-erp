/**
 * Business reports: Penjualan per Pelanggan / per Barang / per Periode and
 * Pembelian per Pemasok (reports:salesBy* / purchasesBySupplier, IDR).
 * Party and item names link to their detail pages.
 */
import { DateRangePicker } from '@renderer/components/ui/date-range-picker'
import { useT } from '@renderer/i18n/LocaleProvider'
import { toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { useRoute } from '@renderer/router'
import type {
  ItemSalesReport,
  PartyReport,
  PeriodSalesReport,
  ReportGranularity,
} from '@shared/ipc'
import { useMemo, useState } from 'react'
import type { RangeReportProps } from './financialReports'
import { FilterField, ReportFrame, SelectInput } from './ReportFrame'
import { fromReport, LinkCell, Money, ReportTable, type TableRow, useReportData } from './reportKit'
import { bucketLabel, formatRangeLabel, type ReportDoc, rangeToEpoch } from './reportUtils'

// ── Per party (customer / supplier) ─────────────────────────────────────────

function PartyReportView({
  kind,
  range,
  onRangeChange,
}: RangeReportProps & { kind: 'customer' | 'supplier' }) {
  const t = useT()
  const f = useFormatters()
  const { navigate } = useRoute()
  const epoch = rangeToEpoch(range)
  const id = kind === 'customer' ? 'sales-by-customer' : 'purchases-by-supplier'
  const { data, loading, error, reload } = useReportData<PartyReport>(
    `${kind}:${JSON.stringify(epoch)}`,
    async () =>
      fromReport(
        kind === 'customer'
          ? await window.api.reportsSalesByCustomer(epoch)
          : await window.api.reportsPurchasesBySupplier(epoch)
      )
  )

  const title = t(
    kind === 'customer'
      ? 'reportsHub.report.salesByCustomer'
      : 'reportsHub.report.purchasesBySupplier'
  )
  const columns = [
    { header: t('reportsHub.col.code'), width: 'w-24' },
    { header: t(kind === 'customer' ? 'reportsHub.col.customer' : 'reportsHub.col.supplier') },
    {
      header: t(kind === 'customer' ? 'reportsHub.col.invoices' : 'reportsHub.col.bills'),
      align: 'right' as const,
      width: 'w-20',
    },
    { header: t('reportsHub.col.dpp'), align: 'right' as const, width: 'w-36' },
    { header: t('reportsHub.col.ppn'), align: 'right' as const, width: 'w-32' },
    { header: t('reportsHub.col.total'), align: 'right' as const, width: 'w-36' },
    { header: t('reportsHub.col.returns'), align: 'right' as const, width: 'w-32' },
    { header: t('reportsHub.col.net'), align: 'right' as const, width: 'w-36' },
  ]
  const route = kind === 'customer' ? 'customerDetail' : 'supplierDetail'

  const rows: TableRow[] = data
    ? [
        ...data.rows.map((r) => ({
          key: r.partyId,
          testId: `${id}-row-${r.partyId}`,
          cells: [
            <span key="c" className="font-mono text-xs">
              {r.code}
            </span>,
            <LinkCell
              key="n"
              label={r.name}
              onOpen={() => navigate(route, { id: r.partyId })}
              testId={`${id}-open-${r.partyId}`}
            />,
            r.documentCount,
            <Money key="s" value={r.subtotal} />,
            <Money key="t" value={r.tax} />,
            <Money key="g" value={r.total} />,
            <Money key="r" value={r.returns} />,
            <Money key="n2" value={r.net} className="font-semibold" />,
          ],
        })),
        {
          key: 'total',
          kind: 'total' as const,
          cells: [
            '',
            t('reportsHub.total'),
            data.totals.documentCount,
            <Money key="s" value={data.totals.subtotal} />,
            <Money key="t" value={data.totals.tax} />,
            <Money key="g" value={data.totals.total} />,
            <Money key="r" value={data.totals.returns} />,
            <Money key="n" value={data.totals.net} />,
          ],
        },
      ]
    : []

  const doc: ReportDoc | null = data
    ? {
        title,
        subtitle: formatRangeLabel(range, f.locale),
        columns,
        rows: [
          ...data.rows.map((r) => ({
            cells: [
              r.code,
              r.name,
              r.documentCount,
              { money: r.subtotal },
              { money: r.tax },
              { money: r.total },
              { money: r.returns },
              { money: r.net },
            ],
          })),
          {
            kind: 'total' as const,
            cells: [
              '',
              t('reportsHub.total'),
              data.totals.documentCount,
              { money: data.totals.subtotal },
              { money: data.totals.tax },
              { money: data.totals.total },
              { money: data.totals.returns },
              { money: data.totals.net },
            ],
          },
        ],
      }
    : null

  return (
    <ReportFrame
      id={id}
      title={title}
      description={t(
        kind === 'customer'
          ? 'reportsHub.desc.salesByCustomer'
          : 'reportsHub.desc.purchasesBySupplier'
      )}
      doc={doc}
      loading={loading}
      error={error}
      empty={!!data && data.rows.length === 0}
      emptyText={t('reportsHub.emptyPeriod')}
      onRefresh={reload}
      filters={
        <FilterField label={t('reportsHub.filter.period')}>
          <DateRangePicker value={range} onChange={onRangeChange} testId={`${id}-range`} />
        </FilterField>
      }
    >
      {data && <ReportTable columns={columns} rows={rows} testId={`${id}-table`} />}
    </ReportFrame>
  )
}

export function SalesByCustomerView(props: RangeReportProps) {
  return <PartyReportView kind="customer" {...props} />
}

export function PurchasesBySupplierView(props: RangeReportProps) {
  return <PartyReportView kind="supplier" {...props} />
}

// ── Per item ───────────────────────────────────────────────────────────────

export function SalesByItemView({ range, onRangeChange }: RangeReportProps) {
  const t = useT()
  const f = useFormatters()
  const { navigate } = useRoute()
  const epoch = rangeToEpoch(range)
  const { data, loading, error, reload } = useReportData<ItemSalesReport>(
    JSON.stringify(epoch),
    async () => fromReport(await window.api.reportsSalesByItem(epoch))
  )
  const pct = (v: string | null) =>
    v === null ? '–' : `${f.amount(toDecimalSafe(v).toFixed(1), 1)}%`

  const columns = [
    { header: t('reportsHub.col.sku'), width: 'w-28' },
    { header: t('reportsHub.col.item') },
    { header: t('reportsHub.col.qty'), align: 'right' as const, width: 'w-24' },
    { header: t('reportsHub.col.revenue'), align: 'right' as const, width: 'w-36' },
    { header: t('reportsHub.col.cogs'), align: 'right' as const, width: 'w-36' },
    { header: t('reportsHub.col.margin'), align: 'right' as const, width: 'w-36' },
    { header: t('reportsHub.col.marginPct'), align: 'right' as const, width: 'w-24' },
  ]
  const rows: TableRow[] = data
    ? [
        ...data.rows.map((r) => ({
          key: r.itemId,
          testId: `sales-by-item-row-${r.itemId}`,
          cells: [
            <span key="s" className="font-mono text-xs">
              {r.sku}
            </span>,
            <LinkCell
              key="n"
              label={r.name}
              onOpen={() => navigate('itemDetail', { id: r.itemId })}
            />,
            f.qty(r.qty),
            <Money key="r" value={r.revenue} />,
            <Money key="c" value={r.cogs} />,
            <Money key="m" value={r.margin} className="font-semibold" />,
            pct(r.marginPct),
          ],
        })),
        {
          key: 'total',
          kind: 'total' as const,
          cells: [
            '',
            t('reportsHub.total'),
            f.qty(data.totals.qty),
            <Money key="r" value={data.totals.revenue} />,
            <Money key="c" value={data.totals.cogs} />,
            <Money key="m" value={data.totals.margin} />,
            pct(data.totals.marginPct),
          ],
        },
      ]
    : []
  const doc: ReportDoc | null = data
    ? {
        title: t('reportsHub.report.salesByItem'),
        subtitle: formatRangeLabel(range, f.locale),
        columns,
        rows: [
          ...data.rows.map((r) => ({
            cells: [
              r.sku,
              r.name,
              { qty: r.qty },
              { money: r.revenue },
              { money: r.cogs },
              { money: r.margin },
              r.marginPct === null ? '' : toDecimalSafe(r.marginPct).toFixed(1),
            ],
          })),
          {
            kind: 'total' as const,
            cells: [
              '',
              t('reportsHub.total'),
              { qty: data.totals.qty },
              { money: data.totals.revenue },
              { money: data.totals.cogs },
              { money: data.totals.margin },
              data.totals.marginPct === null ? '' : toDecimalSafe(data.totals.marginPct).toFixed(1),
            ],
          },
        ],
      }
    : null

  return (
    <ReportFrame
      id="sales-by-item"
      title={t('reportsHub.report.salesByItem')}
      description={t('reportsHub.desc.salesByItem')}
      doc={doc}
      loading={loading}
      error={error}
      empty={!!data && data.rows.length === 0}
      emptyText={t('reportsHub.emptyPeriod')}
      onRefresh={reload}
      filters={
        <FilterField label={t('reportsHub.filter.period')}>
          <DateRangePicker value={range} onChange={onRangeChange} testId="sales-by-item-range" />
        </FilterField>
      }
    >
      {data && <ReportTable columns={columns} rows={rows} testId="sales-by-item-table" />}
    </ReportFrame>
  )
}

// ── Per period ─────────────────────────────────────────────────────────────

export function SalesByPeriodView({ range, onRangeChange }: RangeReportProps) {
  const t = useT()
  const f = useFormatters()
  const [granularity, setGranularity] = useState<ReportGranularity>('month')
  const epoch = rangeToEpoch(range)
  const { data, loading, error, reload } = useReportData<PeriodSalesReport>(
    JSON.stringify([epoch, granularity]),
    async () => fromReport(await window.api.reportsSalesByPeriod({ ...epoch, granularity }))
  )
  const label = (key: string) => bucketLabel(key, granularity, f.locale, t('reportsHub.weekOf'))
  const max = useMemo(
    () =>
      (data?.rows ?? []).reduce((m, r) => {
        const v = toDecimalSafe(r.net)
        return v.gt(m) ? v : m
      }, toDecimalSafe(0)),
    [data]
  )

  const columns = [
    { header: t('reportsHub.col.period'), width: 'w-40' },
    { header: t('reportsHub.col.invoices'), align: 'right' as const, width: 'w-20' },
    { header: t('reportsHub.col.dpp'), align: 'right' as const, width: 'w-36' },
    { header: t('reportsHub.col.ppn'), align: 'right' as const, width: 'w-32' },
    { header: t('reportsHub.col.returns'), align: 'right' as const, width: 'w-32' },
    { header: t('reportsHub.col.net'), align: 'right' as const, width: 'w-36' },
    { header: '', width: 'w-1/4' },
  ]
  const totals = data
    ? data.rows.reduce(
        (acc, r) => ({
          count: acc.count + r.invoiceCount,
          subtotal: acc.subtotal.plus(toDecimalSafe(r.subtotal)),
          tax: acc.tax.plus(toDecimalSafe(r.tax)),
          returns: acc.returns.plus(toDecimalSafe(r.returns)),
          net: acc.net.plus(toDecimalSafe(r.net)),
        }),
        {
          count: 0,
          subtotal: toDecimalSafe(0),
          tax: toDecimalSafe(0),
          returns: toDecimalSafe(0),
          net: toDecimalSafe(0),
        }
      )
    : null

  const rows: TableRow[] =
    data && totals
      ? [
          ...data.rows.map((r) => {
            const net = toDecimalSafe(r.net)
            const width = max.gt(0) && net.gt(0) ? net.div(max).times(100).toNumber() : 0
            return {
              key: r.key,
              testId: `sales-by-period-row-${r.key}`,
              cells: [
                label(r.key),
                r.invoiceCount,
                <Money key="s" value={r.subtotal} />,
                <Money key="t" value={r.tax} />,
                <Money key="r" value={r.returns} />,
                <Money key="n" value={r.net} className="font-semibold" />,
                <div key="bar" className="h-2 w-full rounded-full bg-muted" aria-hidden>
                  <div className="h-2 rounded-full bg-primary" style={{ width: `${width}%` }} />
                </div>,
              ],
            }
          }),
          {
            key: 'total',
            kind: 'total' as const,
            cells: [
              t('reportsHub.total'),
              totals.count,
              <Money key="s" value={totals.subtotal.toFixed()} />,
              <Money key="t" value={totals.tax.toFixed()} />,
              <Money key="r" value={totals.returns.toFixed()} />,
              <Money key="n" value={totals.net.toFixed()} />,
              '',
            ],
          },
        ]
      : []

  const docColumns = columns.slice(0, 6)
  const doc: ReportDoc | null =
    data && totals
      ? {
          title: t('reportsHub.report.salesByPeriod'),
          subtitle: `${formatRangeLabel(range, f.locale)} · ${t(`reportsHub.granularity.${granularity}`)}`,
          columns: docColumns,
          rows: [
            ...data.rows.map((r) => ({
              cells: [
                label(r.key),
                r.invoiceCount,
                { money: r.subtotal },
                { money: r.tax },
                { money: r.returns },
                { money: r.net },
              ],
            })),
            {
              kind: 'total' as const,
              cells: [
                t('reportsHub.total'),
                totals.count,
                { money: totals.subtotal.toFixed() },
                { money: totals.tax.toFixed() },
                { money: totals.returns.toFixed() },
                { money: totals.net.toFixed() },
              ],
            },
          ],
        }
      : null

  return (
    <ReportFrame
      id="sales-by-period"
      title={t('reportsHub.report.salesByPeriod')}
      description={t('reportsHub.desc.salesByPeriod')}
      doc={doc}
      loading={loading}
      error={error}
      empty={!!data && data.rows.length === 0}
      emptyText={t('reportsHub.emptyPeriod')}
      onRefresh={reload}
      filters={
        <>
          <FilterField label={t('reportsHub.filter.period')}>
            <DateRangePicker
              value={range}
              onChange={onRangeChange}
              testId="sales-by-period-range"
            />
          </FilterField>
          <FilterField
            label={t('reportsHub.filter.granularity')}
            htmlFor="sales-by-period-granularity"
          >
            <SelectInput
              id="sales-by-period-granularity"
              value={granularity}
              onChange={(v) => setGranularity(v as ReportGranularity)}
              testId="sales-by-period-granularity"
              options={(['day', 'week', 'month'] as const).map((g) => ({
                value: g,
                label: t(`reportsHub.granularity.${g}`),
              }))}
            />
          </FilterField>
        </>
      }
    >
      {data && <ReportTable columns={columns} rows={rows} testId="sales-by-period-table" />}
    </ReportFrame>
  )
}
