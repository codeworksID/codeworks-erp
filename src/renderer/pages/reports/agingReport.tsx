/**
 * Umur Piutang / Umur Hutang — five buckets (Belum jatuh tempo, 1–30,
 * 31–60, 61–90, > 90 hari overdue), the same buckets and the same GL
 * open-item totals as the Sales / Purchasing aging tabs
 * (sales:getARAgings / purchasing:getAPAgings with `asOf`).
 *
 * The per-party breakdown comes from `reports:agingByParty` — the same GL
 * open items grouped per customer / supplier — so it always adds up to the
 * cards, also for a past as-of date. (Older preloads without that channel
 * fall back to grouping the open posted documents client-side.)
 */
import { useT } from '@renderer/i18n/LocaleProvider'
import { compareDays, toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { useRoute } from '@renderer/router'
import type { AgingReport } from '@shared/ipc'
import Decimal from 'decimal.js'
import { useMemo } from 'react'
import type { AsOfReportProps } from './financialReports'
import { DateInput, FilterField, ReportFrame } from './ReportFrame'
import { LinkCell, Money, ReportTable, type TableRow, useReportData } from './reportKit'
import { asOfToEpoch, type ReportDoc } from './reportUtils'

export const AGING_BUCKETS = ['current', 'b0_30', 'b31_60', 'b61_90', 'b90Plus'] as const
export type AgingBucket = (typeof AGING_BUCKETS)[number]

/**
 * Bucket for an open item — mirrors main's `agingBucketFor`: due on the
 * day of asOf or later is `current`, then 1–30 / 31–60 / 61–90 / 90+
 * calendar days overdue.
 */
export function agingBucketFor(asOf: number, dueAtUtc: number): AgingBucket {
  const daysOverdue = Math.round(compareDays(asOf, dueAtUtc) / 86_400_000)
  if (daysOverdue <= 0) return 'current'
  if (daysOverdue <= 30) return 'b0_30'
  if (daysOverdue <= 60) return 'b31_60'
  if (daysOverdue <= 90) return 'b61_90'
  return 'b90Plus'
}

export interface OpenDoc {
  partyId: string
  partyName: string
  /** Base-currency (IDR) open balance. */
  open: string
  dueAtUtc: number | null
  /** Document date; documents dated after asOf are ignored. */
  dateUtc: number | null
}

export interface PartyAgingRow {
  partyId: string
  partyName: string
  count: number
  buckets: Record<AgingBucket, string>
  total: string
}

/** Group open documents by party into the five buckets (decimal-exact). */
export function groupAgingByParty(docs: readonly OpenDoc[], asOf: number): PartyAgingRow[] {
  const map = new Map<string, { name: string; count: number; b: Record<AgingBucket, Decimal> }>()
  for (const d of docs) {
    const open = toDecimalSafe(d.open)
    if (open.lte(0)) continue
    if (d.dateUtc !== null && d.dateUtc > asOf) continue
    const bucket = agingBucketFor(asOf, d.dueAtUtc ?? d.dateUtc ?? asOf)
    let entry = map.get(d.partyId)
    if (!entry) {
      entry = {
        name: d.partyName,
        count: 0,
        b: {
          current: new Decimal(0),
          b0_30: new Decimal(0),
          b31_60: new Decimal(0),
          b61_90: new Decimal(0),
          b90Plus: new Decimal(0),
        },
      }
      map.set(d.partyId, entry)
    }
    entry.count += 1
    entry.b[bucket] = entry.b[bucket].plus(open)
  }
  return [...map.entries()]
    .map(([partyId, e]) => {
      const total = AGING_BUCKETS.reduce((acc, k) => acc.plus(e.b[k]), new Decimal(0))
      return {
        partyId,
        partyName: e.name,
        count: e.count,
        buckets: Object.fromEntries(AGING_BUCKETS.map((k) => [k, e.b[k].toFixed()])) as Record<
          AgingBucket,
          string
        >,
        total: total.toFixed(),
      }
    })
    .sort((a, b) => toDecimalSafe(b.total).comparedTo(toDecimalSafe(a.total)))
}

interface AgingData {
  aging: AgingReport
  parties: PartyAgingRow[]
}

export function AgingView({ kind, asOf, onAsOfChange }: AsOfReportProps & { kind: 'ar' | 'ap' }) {
  const t = useT()
  const f = useFormatters()
  const { navigate } = useRoute()
  const asOfSec = asOfToEpoch(asOf)
  const id = kind === 'ar' ? 'ar-aging' : 'ap-aging'

  const { data, loading, error, reload } = useReportData<AgingData>(
    `${kind}:${asOfSec}`,
    async () => {
      if (typeof window.api.reportsAgingByParty === 'function') {
        const res = await window.api.reportsAgingByParty({ kind, asOf: asOfSec })
        if (!res.ok) return res
        const parties: PartyAgingRow[] = res.report.parties.map((p) => ({
          partyId: p.partyId,
          partyName: p.partyName,
          count: p.items.length,
          buckets: p.buckets,
          total: p.total,
        }))
        return { ok: true as const, data: { aging: res.report.totals, parties } }
      }
      if (kind === 'ar') {
        const [agingRes, docsRes] = await Promise.all([
          window.api.getARAgings({ asOf: asOfSec }),
          window.api.listInvoices({ status: ['posted'] }),
        ])
        const docs: OpenDoc[] = docsRes.invoices.map((i) => ({
          partyId: i.customerId,
          partyName: i.customerName ?? i.customerId,
          open: i.balanceDueBase ?? i.balanceDue,
          dueAtUtc: i.dueAtUtc,
          dateUtc: i.issuedAtUtc ?? i.postedAtUtc,
        }))
        return {
          ok: true as const,
          data: { aging: agingRes.aging as AgingReport, parties: groupAgingByParty(docs, asOfSec) },
        }
      }
      const [agingRes, docsRes] = await Promise.all([
        window.api.getAPAgings({ asOf: asOfSec }),
        window.api.listVendorBills({ status: ['posted'] }),
      ])
      const docs: OpenDoc[] = docsRes.vendorBills.map((b) => ({
        partyId: b.supplierId,
        partyName: b.supplierName ?? b.supplierId,
        open: b.balanceDueBase ?? b.balanceDue,
        dueAtUtc: b.dueAtUtc,
        dateUtc: b.issuedAtUtc ?? b.postedAtUtc,
      }))
      return {
        ok: true as const,
        data: { aging: agingRes.aging as AgingReport, parties: groupAgingByParty(docs, asOfSec) },
      }
    }
  )

  const title = t(kind === 'ar' ? 'reportsHub.report.arAging' : 'reportsHub.report.apAging')
  const partyHeader = t(kind === 'ar' ? 'reportsHub.col.customer' : 'reportsHub.col.supplier')
  const docUnit = kind === 'ar' ? 'reportsHub.aging.invoices' : 'reportsHub.aging.bills'
  const bucketLabel = (b: AgingBucket) => t(`reportsHub.aging.bucket.${b}`)

  const partyTotals = useMemo(() => {
    const rows = data?.parties ?? []
    return Object.fromEntries(
      AGING_BUCKETS.map((k) => [
        k,
        rows.reduce((acc, r) => acc.plus(toDecimalSafe(r.buckets[k])), new Decimal(0)).toFixed(),
      ])
    ) as Record<AgingBucket, string>
  }, [data])
  const partyGrand = useMemo(
    () =>
      (data?.parties ?? [])
        .reduce((acc, r) => acc.plus(toDecimalSafe(r.total)), new Decimal(0))
        .toFixed(),
    [data]
  )
  const differs =
    !!data && !toDecimalSafe(partyGrand).minus(toDecimalSafe(data.aging.total)).abs().lt(1)

  const columns = [
    { header: partyHeader },
    { header: t('reportsHub.col.docs'), align: 'right' as const, width: 'w-16' },
    ...AGING_BUCKETS.map((b) => ({
      header: bucketLabel(b),
      align: 'right' as const,
      width: 'w-32',
    })),
    { header: t('reportsHub.col.total'), align: 'right' as const, width: 'w-36' },
  ]
  const route = kind === 'ar' ? 'customerDetail' : 'supplierDetail'
  const rows: TableRow[] = data
    ? [
        ...data.parties.map((p) => ({
          key: p.partyId,
          testId: `${id}-party-${p.partyId}`,
          cells: [
            <LinkCell
              key="n"
              label={p.partyName}
              onOpen={() => navigate(route, { id: p.partyId })}
              testId={`${id}-open-${p.partyId}`}
            />,
            p.count,
            ...AGING_BUCKETS.map((b) =>
              toDecimalSafe(p.buckets[b]).isZero() ? (
                <span key={b} className="text-muted-foreground/60">
                  –
                </span>
              ) : (
                <Money
                  key={b}
                  value={p.buckets[b]}
                  className={b === 'b90Plus' ? 'text-red-600 dark:text-red-400' : undefined}
                />
              )
            ),
            <Money key="t" value={p.total} className="font-semibold" />,
          ],
        })),
        {
          key: 'total',
          kind: 'total' as const,
          cells: [
            t('reportsHub.total'),
            data.parties.reduce((a, p) => a + p.count, 0),
            ...AGING_BUCKETS.map((b) => <Money key={b} value={partyTotals[b]} />),
            <Money key="t" value={partyGrand} />,
          ],
        },
      ]
    : []

  const doc: ReportDoc | null = data
    ? {
        title,
        subtitle: t('reportsHub.asOfLabel', { date: f.date(asOf) }),
        columns,
        rows: [
          { kind: 'section', cells: [t('reportsHub.aging.summary')] },
          ...AGING_BUCKETS.map((b) => ({
            cells: [
              bucketLabel(b),
              data.aging.counts[b],
              '',
              '',
              '',
              '',
              '',
              { money: data.aging.buckets[b] },
            ],
          })),
          {
            kind: 'subtotal' as const,
            cells: [t('reportsHub.total'), '', '', '', '', '', '', { money: data.aging.total }],
          },
          { kind: 'section', cells: [t('reportsHub.aging.byParty')] },
          ...data.parties.map((p) => ({
            cells: [
              p.partyName,
              p.count,
              ...AGING_BUCKETS.map((b) => ({ money: p.buckets[b] })),
              { money: p.total },
            ],
          })),
          {
            kind: 'total' as const,
            cells: [
              t('reportsHub.total'),
              data.parties.reduce((a, p) => a + p.count, 0),
              ...AGING_BUCKETS.map((b) => ({ money: partyTotals[b] })),
              { money: partyGrand },
            ],
          },
        ],
        notes: differs ? [t('reportsHub.aging.partyNote')] : undefined,
      }
    : null

  const total = data ? toDecimalSafe(data.aging.total) : new Decimal(0)

  return (
    <ReportFrame
      id={id}
      title={title}
      description={t(kind === 'ar' ? 'reportsHub.desc.arAging' : 'reportsHub.desc.apAging')}
      doc={doc}
      loading={loading}
      error={error}
      onRefresh={reload}
      filters={
        <FilterField label={t('reportsHub.filter.asOf')} htmlFor={`${id}-as-of`}>
          <DateInput
            id={`${id}-as-of`}
            value={asOf}
            onChange={onAsOfChange}
            testId={`${id}-as-of`}
          />
        </FilterField>
      }
    >
      {data && (
        <div className="flex flex-col gap-3 p-3">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            {AGING_BUCKETS.map((b) => {
              const amt = toDecimalSafe(data.aging.buckets[b])
              const pct = total.gt(0) ? amt.div(total).times(100).toNumber() : 0
              return (
                <div
                  key={b}
                  className={cn(
                    'min-w-0 rounded-md border bg-card p-3',
                    b === 'b90Plus' && amt.gt(0) && 'border-red-500/40 bg-red-500/5'
                  )}
                  data-testid={`${id}-bucket-${b}`}
                >
                  <div className="truncate text-xs text-muted-foreground">{bucketLabel(b)}</div>
                  <div className="mt-0.5 break-words text-base font-semibold tabular-nums">
                    {f.money(data.aging.buckets[b])}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {t(docUnit, { count: data.aging.counts[b] })}
                  </div>
                  <div className="mt-2 h-1.5 rounded-full bg-muted" aria-hidden>
                    <div
                      className={cn(
                        'h-1.5 rounded-full',
                        b === 'b90Plus' ? 'bg-red-500' : 'bg-primary'
                      )}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              )
            })}
            <div
              className="min-w-0 rounded-md border border-primary/40 bg-primary/5 p-3"
              data-testid={`${id}-bucket-total`}
            >
              <div className="truncate text-xs text-muted-foreground">{t('reportsHub.total')}</div>
              <div className="mt-0.5 break-words text-base font-bold tabular-nums">
                {f.money(data.aging.total)}
              </div>
              <div className="text-xs text-muted-foreground">
                {t(docUnit, {
                  count: AGING_BUCKETS.reduce((a, b) => a + (data.aging.counts[b] ?? 0), 0),
                })}
              </div>
            </div>
          </div>
          <h3 className="pt-1 text-sm font-semibold">{t('reportsHub.aging.byParty')}</h3>
          {data.parties.length === 0 ? (
            <p
              className="py-6 text-center text-sm text-muted-foreground"
              data-testid={`${id}-no-open`}
            >
              {t(kind === 'ar' ? 'reportsHub.aging.noOpenAr' : 'reportsHub.aging.noOpenAp')}
            </p>
          ) : (
            <ReportTable columns={columns} rows={rows} testId={`${id}-parties`} />
          )}
          {differs && (
            <p className="text-xs text-muted-foreground" data-testid={`${id}-party-note`}>
              {t('reportsHub.aging.partyNote')}
            </p>
          )}
        </div>
      )}
    </ReportFrame>
  )
}
