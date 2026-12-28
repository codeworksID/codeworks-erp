/**
 * GL financial statements: Laba Rugi (with comparison), Neraca, Arus Kas
 * and Buku Besar. All numbers come from the reports:* channels (the GL);
 * nothing is recomputed here except presentation-only differences.
 */
import { Combobox } from '@renderer/components/ui/combobox'
import { type DateRange, DateRangePicker } from '@renderer/components/ui/date-range-picker'
import { accountName } from '@renderer/i18n/active'
import { useLocale, useT } from '@renderer/i18n/LocaleProvider'
import { toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { useRoute } from '@renderer/router'
import type {
  Account,
  BalanceSheetReport,
  CashFlowReport,
  GeneralLedgerReport,
  ProfitLossReport,
} from '@shared/ipc'
import { useEffect, useMemo, useState } from 'react'
import { DateInput, FilterField, ReportFrame, SelectInput } from './ReportFrame'
import {
  fromReport,
  LinkCell,
  Money,
  ReportTable,
  type StatementLine,
  StatTile,
  statementDocRows,
  statementRows,
  useReportData,
} from './reportKit'
import {
  asOfToEpoch,
  type CompareMode,
  comparisonRange,
  docRouteFor,
  formatRangeLabel,
  minus,
  openDocument,
  percentOf,
  type ReportDoc,
  rangeToEpoch,
  sum,
} from './reportUtils'

export interface RangeReportProps {
  range: DateRange
  onRangeChange: (r: DateRange) => void
}

export interface AsOfReportProps {
  asOf: string
  onAsOfChange: (v: string) => void
}

// ── Laba Rugi ───────────────────────────────────────────────────────────────

const PL_SECTIONS = ['revenue', 'salesReturns', 'cogs', 'expenses'] as const

export function ProfitLossView({ range, onRangeChange }: RangeReportProps) {
  const t = useT()
  const { locale } = useLocale()
  const f = useFormatters()
  const [compare, setCompare] = useState<CompareMode>('previous')
  const cmp = comparisonRange(range, compare)
  const epoch = rangeToEpoch(range)
  const cmpEpoch = cmp ? rangeToEpoch(cmp) : null
  const key = JSON.stringify([epoch, cmpEpoch])
  const { data, loading, error, reload } = useReportData<ProfitLossReport>(key, async () =>
    fromReport(
      await window.api.reportsProfitLoss({
        ...epoch,
        ...(cmpEpoch ? { compareFrom: cmpEpoch.from, compareTo: cmpEpoch.to } : {}),
      })
    )
  )

  const hasCompare = !!data?.compareTotals
  const lines = useMemo<StatementLine[]>(() => {
    if (!data) return []
    const vals = (a: string, b: string | null | undefined): (string | null)[] =>
      hasCompare ? [a, b ?? '0', minus(a, b ?? '0')] : [a]
    const out: StatementLine[] = []
    const totals = data.totals
    const ct = data.compareTotals
    for (const key of PL_SECTIONS) {
      const sec = data.sections.find((s) => s.key === key)
      if (!sec) continue
      if (key === 'salesReturns' && sec.rows.length === 0) continue
      out.push({ key: `sec-${key}`, kind: 'section', label: t(`reportsHub.pl.section.${key}`) })
      for (const r of sec.rows) {
        out.push({
          key: `row-${r.accountId}`,
          label: `${r.code} · ${accountName(r.code, r.name, locale)}`,
          values: vals(r.amount, r.compareAmount),
        })
      }
      out.push({
        key: `sub-${key}`,
        kind: 'subtotal',
        label: t(`reportsHub.pl.subtotal.${key}`),
        values: vals(sec.subtotal, sec.compareSubtotal),
      })
      if (key === 'salesReturns') {
        out.push({
          key: 'netRevenue',
          kind: 'subtotal',
          label: t('reportsHub.pl.netRevenue'),
          values: vals(totals.netRevenue, ct?.netRevenue),
        })
      }
      if (key === 'cogs') {
        out.push({
          key: 'grossProfit',
          kind: 'total',
          label: t('reportsHub.pl.grossProfit'),
          values: vals(totals.grossProfit, ct?.grossProfit),
        })
      }
    }
    out.push({
      key: 'netProfit',
      kind: 'total',
      label: t('reportsHub.pl.netProfit'),
      values: vals(totals.netProfit, ct?.netProfit),
    })
    return out
  }, [data, hasCompare, t, locale])

  const columns = useMemo(
    () => [
      { header: t('reportsHub.col.account') },
      { header: t('reportsHub.col.currentPeriod'), align: 'right' as const, width: 'w-40' },
      ...(hasCompare
        ? [
            { header: t('reportsHub.col.comparePeriod'), align: 'right' as const, width: 'w-40' },
            { header: t('reportsHub.col.change'), align: 'right' as const, width: 'w-40' },
          ]
        : []),
    ],
    [hasCompare, t]
  )

  const subtitle = cmp
    ? t('reportsHub.pl.subtitleCompare', {
        period: formatRangeLabel(range, f.locale),
        compare: formatRangeLabel(cmp, f.locale),
      })
    : formatRangeLabel(range, f.locale)

  const doc: ReportDoc | null = data
    ? { title: t('reportsHub.report.profitLoss'), subtitle, columns, rows: statementDocRows(lines) }
    : null

  return (
    <ReportFrame
      id="profit-loss"
      title={t('reportsHub.report.profitLoss')}
      description={t('reportsHub.desc.profitLoss')}
      doc={doc}
      loading={loading}
      error={error}
      onRefresh={reload}
      filters={
        <>
          <FilterField label={t('reportsHub.filter.period')}>
            <DateRangePicker value={range} onChange={onRangeChange} testId="pl-range" />
          </FilterField>
          <FilterField label={t('reportsHub.filter.compare')} htmlFor="pl-compare">
            <SelectInput
              id="pl-compare"
              value={compare}
              onChange={(v) => setCompare(v as CompareMode)}
              testId="pl-compare"
              options={[
                { value: 'none', label: t('reportsHub.compare.none') },
                { value: 'previous', label: t('reportsHub.compare.previous') },
                { value: 'lastYear', label: t('reportsHub.compare.lastYear') },
              ]}
            />
          </FilterField>
        </>
      }
    >
      {data && (
        <div className="flex flex-col gap-3 p-3">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatTile
              label={t('reportsHub.pl.netRevenue')}
              value={<Money value={data.totals.netRevenue} />}
              testId="pl-tile-net-revenue"
            />
            <StatTile
              label={t('reportsHub.pl.grossProfit')}
              value={<Money value={data.totals.grossProfit} />}
              hint={t('reportsHub.marginOf', {
                pct: percentOf(data.totals.grossProfit, data.totals.netRevenue, f.locale),
              })}
              testId="pl-tile-gross-profit"
            />
            <StatTile
              label={t('reportsHub.pl.subtotal.expenses')}
              value={<Money value={data.totals.expenses} />}
            />
            <StatTile
              label={t('reportsHub.pl.netProfit')}
              value={<Money value={data.totals.netProfit} />}
              tone={data.totals.netProfit.startsWith('-') ? 'negative' : 'positive'}
              hint={t('reportsHub.marginOf', {
                pct: percentOf(data.totals.netProfit, data.totals.netRevenue, f.locale),
              })}
              testId="pl-tile-net-profit"
            />
          </div>
          <ReportTable columns={columns} rows={statementRows(lines, 'pl')} testId="pl-table" />
        </div>
      )}
    </ReportFrame>
  )
}

// ── Neraca ─────────────────────────────────────────────────────────────────

export function BalanceSheetView({ asOf, onAsOfChange }: AsOfReportProps) {
  const t = useT()
  const { locale } = useLocale()
  const f = useFormatters()
  const asOfSec = asOfToEpoch(asOf)
  const { data, loading, error, reload } = useReportData<BalanceSheetReport>(
    String(asOfSec),
    async () => fromReport(await window.api.reportsBalanceSheet({ asOf: asOfSec }))
  )

  const lines = useMemo<StatementLine[]>(() => {
    if (!data) return []
    const out: StatementLine[] = []
    for (const sec of data.sections) {
      out.push({
        key: `sec-${sec.key}`,
        kind: 'section',
        label: t(`reportsHub.bs.section.${sec.key}`),
      })
      sec.rows.forEach((r, i) => {
        out.push({
          key: `row-${sec.key}-${r.accountId ?? r.computed ?? i}`,
          label: r.computed
            ? t(`reportsHub.bs.computed.${r.computed}`)
            : r.code
              ? `${r.code} · ${accountName(r.code, r.name, locale)}`
              : r.name,
          values: [r.amount],
        })
      })
      out.push({
        key: `sub-${sec.key}`,
        kind: 'subtotal',
        label: t(`reportsHub.bs.total.${sec.key}`),
        values: [sec.subtotal],
      })
    }
    out.push({
      key: 'totalLe',
      kind: 'total',
      label: t('reportsHub.bs.totalLiabilitiesEquity'),
      values: [data.totalLiabilitiesAndEquity],
    })
    return out
  }, [data, t, locale])

  const columns = [
    { header: t('reportsHub.col.account') },
    { header: t('reportsHub.col.amount'), align: 'right' as const, width: 'w-44' },
  ]
  const balanceNote = data
    ? data.isBalanced
      ? t('reportsHub.bs.balanced')
      : t('reportsHub.bs.unbalanced', { diff: f.money(data.difference) })
    : ''
  const doc: ReportDoc | null = data
    ? {
        title: t('reportsHub.report.balanceSheet'),
        subtitle: t('reportsHub.asOfLabel', { date: f.date(asOf) }),
        columns,
        rows: statementDocRows(lines),
        notes: [balanceNote],
      }
    : null

  return (
    <ReportFrame
      id="balance-sheet"
      title={t('reportsHub.report.balanceSheet')}
      description={t('reportsHub.desc.balanceSheet')}
      doc={doc}
      loading={loading}
      error={error}
      onRefresh={reload}
      filters={
        <FilterField label={t('reportsHub.filter.asOf')} htmlFor="bs-as-of">
          <DateInput id="bs-as-of" value={asOf} onChange={onAsOfChange} testId="bs-as-of" />
        </FilterField>
      }
    >
      {data && (
        <div className="flex flex-col gap-3 p-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <StatTile
              label={t('reportsHub.bs.total.assets')}
              value={<Money value={data.totalAssets} />}
            />
            <StatTile
              label={t('reportsHub.bs.total.liabilities')}
              value={<Money value={data.totalLiabilities} />}
            />
            <StatTile
              label={t('reportsHub.bs.total.equity')}
              value={<Money value={data.totalEquity} />}
            />
          </div>
          <div
            className={
              data.isBalanced
                ? 'rounded-md border border-emerald-500/30 bg-emerald-500/5 px-3 py-2 text-sm text-emerald-700 dark:text-emerald-300'
                : 'rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-300'
            }
            data-testid="bs-balance-check"
          >
            {balanceNote}
          </div>
          <ReportTable columns={columns} rows={statementRows(lines, 'bs')} testId="bs-table" />
        </div>
      )}
    </ReportFrame>
  )
}

// ── Arus Kas ───────────────────────────────────────────────────────────────

export function CashFlowView({ range, onRangeChange }: RangeReportProps) {
  const t = useT()
  const f = useFormatters()
  const epoch = rangeToEpoch(range)
  const { data, loading, error, reload } = useReportData<CashFlowReport>(
    JSON.stringify(epoch),
    async () => fromReport(await window.api.reportsCashFlow(epoch))
  )

  const totalIn = data ? sum(data.categories.map((c) => c.inflow)) : '0'
  const totalOut = data ? sum(data.categories.map((c) => c.outflow)) : '0'

  const lines = useMemo<StatementLine[]>(() => {
    if (!data) return []
    return [
      {
        key: 'opening',
        kind: 'subtotal',
        label: t('reportsHub.cf.opening'),
        values: [null, null, data.openingCash],
      },
      { key: 'sec-activities', kind: 'section', label: t('reportsHub.cf.activities') },
      ...data.categories.map((c) => ({
        key: `cat-${c.key}`,
        label: t(`reportsHub.cf.category.${c.key}`),
        values: [c.inflow, c.outflow, c.net],
      })),
      {
        key: 'net',
        kind: 'subtotal',
        label: t('reportsHub.cf.netChange'),
        values: [totalIn, totalOut, data.netChange],
      },
      {
        key: 'closing',
        kind: 'total',
        label: t('reportsHub.cf.closing'),
        values: [null, null, data.closingCash],
      },
    ]
  }, [data, t, totalIn, totalOut])

  const columns = [
    { header: t('reportsHub.col.category') },
    { header: t('reportsHub.col.inflow'), align: 'right' as const, width: 'w-40' },
    { header: t('reportsHub.col.outflow'), align: 'right' as const, width: 'w-40' },
    { header: t('reportsHub.col.net'), align: 'right' as const, width: 'w-40' },
  ]
  const accountLines: StatementLine[] = data
    ? data.accounts.map((a) => ({
        key: `acc-${a.accountId}`,
        label: `${a.code} · ${a.name}`,
        values: [a.opening, a.closing],
      }))
    : []
  const accountColumns = [
    { header: t('reportsHub.col.cashAccount') },
    { header: t('reportsHub.col.opening'), align: 'right' as const, width: 'w-40' },
    { header: t('reportsHub.col.closing'), align: 'right' as const, width: 'w-40' },
  ]
  const reconcileNote = data
    ? data.isReconciled
      ? t('reportsHub.cf.reconciled')
      : t('reportsHub.cf.notReconciled')
    : ''

  const doc: ReportDoc | null = data
    ? {
        title: t('reportsHub.report.cashFlow'),
        subtitle: formatRangeLabel(range, f.locale),
        columns,
        rows: [
          ...statementDocRows(lines),
          { kind: 'section' as const, cells: [t('reportsHub.cf.byAccount')] },
          ...accountLines.map((l) => ({
            cells: [l.label, { money: l.values?.[0] }, '', { money: l.values?.[1] }],
          })),
        ],
        notes: [reconcileNote],
      }
    : null

  return (
    <ReportFrame
      id="cash-flow"
      title={t('reportsHub.report.cashFlow')}
      description={t('reportsHub.desc.cashFlow')}
      doc={doc}
      loading={loading}
      error={error}
      onRefresh={reload}
      filters={
        <FilterField label={t('reportsHub.filter.period')}>
          <DateRangePicker value={range} onChange={onRangeChange} testId="cf-range" />
        </FilterField>
      }
    >
      {data && (
        <div className="flex flex-col gap-3 p-3">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatTile
              label={t('reportsHub.cf.opening')}
              value={<Money value={data.openingCash} />}
            />
            <StatTile
              label={t('reportsHub.col.inflow')}
              value={<Money value={totalIn} />}
              tone="positive"
              testId="cf-tile-in"
            />
            <StatTile
              label={t('reportsHub.col.outflow')}
              value={<Money value={totalOut} />}
              tone="negative"
              testId="cf-tile-out"
            />
            <StatTile
              label={t('reportsHub.cf.closing')}
              value={<Money value={data.closingCash} />}
            />
          </div>
          <ReportTable columns={columns} rows={statementRows(lines, 'cf')} testId="cf-table" />
          <ReportTable
            columns={accountColumns}
            rows={statementRows(accountLines, 'cf-acc')}
            testId="cf-accounts"
          />
          <p className="text-xs text-muted-foreground">{reconcileNote}</p>
        </div>
      )}
    </ReportFrame>
  )
}

// ── Buku Besar ────────────────────────────────────────────────────────────

/** Document types with a translated label (reportsHub.docType.*). */
export const KNOWN_DOC_TYPES = [
  'sales_invoice',
  'vendor_bill',
  'sales_credit_note',
  'purchase_debit_note',
  'sales_order',
  'sales_quote',
  'purchase_order',
  'payment_received',
  'payment_made',
  'stock_adjustment',
  'stock_transfer',
  'manual',
] as const

export function GeneralLedgerView({ range, onRangeChange }: RangeReportProps) {
  const t = useT()
  const { locale } = useLocale()
  const f = useFormatters()
  const { navigate } = useRoute()
  const [rawAccounts, setAccounts] = useState<Account[]>([])
  const accounts = useMemo(
    () => rawAccounts.map((a) => ({ ...a, name: accountName(a.code, a.name, locale) })),
    [rawAccounts, locale]
  )
  const [accountId, setAccountId] = useState<string>('')

  useEffect(() => {
    let alive = true
    window.api
      .listAccounts({})
      .then((res) => {
        if (!alive) return
        setAccounts(res.accounts)
        // Default to Kas (1100) or the first account so the page is never blank.
        setAccountId(
          (cur) => cur || (res.accounts.find((a) => a.code === '1100') ?? res.accounts[0])?.id || ''
        )
      })
      .catch(() => {
        if (alive) setAccounts([])
      })
    return () => {
      alive = false
    }
  }, [])

  const epoch = rangeToEpoch(range)
  const { data, loading, error, reload } = useReportData<GeneralLedgerReport>(
    JSON.stringify([accountId, epoch]),
    async () => fromReport(await window.api.reportsGeneralLedger({ accountId, ...epoch })),
    accountId !== ''
  )

  const docLabel = (r: GeneralLedgerReport['rows'][number]): string => {
    if (r.documentNumber) return r.documentNumber
    const type = (r.linkType ?? r.refType ?? '').replace(/_void$/, '')
    return (KNOWN_DOC_TYPES as readonly string[]).includes(type)
      ? t(`reportsHub.docType.${type}`)
      : '–'
  }

  const columns = [
    { header: t('reportsHub.col.date'), width: 'w-28' },
    { header: t('reportsHub.col.document'), width: 'w-48' },
    { header: t('reportsHub.col.memo') },
    { header: t('reportsHub.col.debit'), align: 'right' as const, width: 'w-36' },
    { header: t('reportsHub.col.credit'), align: 'right' as const, width: 'w-36' },
    { header: t('reportsHub.col.balance'), align: 'right' as const, width: 'w-40' },
  ]

  const rows = data
    ? [
        {
          key: 'opening',
          kind: 'subtotal' as const,
          cells: [
            f.date(epoch.from),
            '',
            t('reportsHub.gl.opening'),
            '',
            '',
            <Money key="o" value={data.openingBalance} />,
          ],
        },
        ...data.rows.map((r) => ({
          key: r.lineId,
          testId: `gl-row-${r.lineId}`,
          cells: [
            f.date(r.tsUtc),
            <LinkCell
              key="d"
              label={docLabel(r)}
              onOpen={
                docRouteFor(r.linkType) && r.linkId
                  ? () => openDocument(navigate, r.linkType, r.linkId)
                  : undefined
              }
              testId={`gl-doc-${r.lineId}`}
            />,
            <span key="m" className="text-muted-foreground">
              {r.memo}
            </span>,
            toDecimalSafe(r.debit).isZero() ? '' : <Money key="dr" value={r.debit} />,
            toDecimalSafe(r.credit).isZero() ? '' : <Money key="cr" value={r.credit} />,
            <Money key="b" value={r.balance} />,
          ],
        })),
        {
          key: 'closing',
          kind: 'total' as const,
          cells: [
            f.date(epoch.to),
            '',
            t('reportsHub.gl.closing'),
            <Money key="td" value={data.totalDebit} />,
            <Money key="tc" value={data.totalCredit} />,
            <Money key="c" value={data.closingBalance} />,
          ],
        },
      ]
    : []

  const account = accounts.find((a) => a.id === accountId)
  const doc: ReportDoc | null = data
    ? {
        title: `${t('reportsHub.report.generalLedger')} · ${data.account.code} ${data.account.name}`,
        subtitle: formatRangeLabel(range, f.locale),
        columns,
        rows: [
          {
            kind: 'subtotal',
            cells: [
              f.date(epoch.from),
              '',
              t('reportsHub.gl.opening'),
              '',
              '',
              { money: data.openingBalance },
            ],
          },
          ...data.rows.map((r) => ({
            cells: [
              f.date(r.tsUtc),
              docLabel(r),
              r.memo,
              { money: r.debit },
              { money: r.credit },
              { money: r.balance },
            ],
          })),
          {
            kind: 'total' as const,
            cells: [
              f.date(epoch.to),
              '',
              t('reportsHub.gl.closing'),
              { money: data.totalDebit },
              { money: data.totalCredit },
              { money: data.closingBalance },
            ],
          },
        ],
      }
    : null

  return (
    <ReportFrame
      id="general-ledger"
      title={t('reportsHub.report.generalLedger')}
      description={t('reportsHub.desc.generalLedger')}
      doc={doc}
      loading={loading}
      error={error}
      empty={!!data && data.rows.length === 0 && toDecimalSafe(data.openingBalance).isZero()}
      emptyText={t('reportsHub.gl.empty')}
      onRefresh={reload}
      filters={
        <>
          <FilterField label={t('reportsHub.filter.account')} htmlFor="gl-account">
            <div className="w-72">
              <Combobox
                id="gl-account"
                options={accounts.map((a) => ({ value: a.id, label: `${a.code} · ${a.name}` }))}
                value={accountId}
                onChange={(v) => setAccountId(v)}
                placeholder={t('reportsHub.filter.selectAccount')}
                testId="gl-account"
              />
            </div>
          </FilterField>
          <FilterField label={t('reportsHub.filter.period')}>
            <DateRangePicker value={range} onChange={onRangeChange} testId="gl-range" />
          </FilterField>
        </>
      }
    >
      {!accountId ? (
        <div className="flex h-40 items-center justify-center text-sm text-muted-foreground">
          {t('reportsHub.filter.selectAccount')}
        </div>
      ) : (
        data && (
          <div className="flex flex-col gap-3 p-3">
            <div className="text-sm font-medium" data-testid="gl-account-label">
              {account
                ? `${account.code} · ${account.name}`
                : `${data.account.code} · ${data.account.name}`}
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                {t(`reportsHub.gl.normal.${data.normalSide}`)}
              </span>
            </div>
            <ReportTable columns={columns} rows={rows} testId="gl-table" />
          </div>
        )
      )}
    </ReportFrame>
  )
}
