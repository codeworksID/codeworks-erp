/**
 * ReportsPage — the reports hub.
 *
 * Left: reports grouped by area (Keuangan · Penjualan & Pembelian ·
 * Piutang & Hutang · Persediaan · Pajak). Right: the selected report with
 * its own filters, Print / PDF / CSV actions and drill-down links.
 *
 * The period (date range) and the as-of date are shared across reports,
 * so switching from Laba Rugi to Arus Kas keeps the same month. The last
 * opened report is remembered per viewer (localStorage, best effort).
 */
import { computeDatePreset, type DateRange } from '@renderer/components/ui/date-range-picker'
import { useT } from '@renderer/i18n/LocaleProvider'
import { cn } from '@renderer/lib/utils'
import { useRouteParams } from '@renderer/router'
import {
  BarChart3,
  BookOpen,
  Boxes,
  CalendarClock,
  Landmark,
  type LucideIcon,
  Package,
  Receipt,
  Scale,
  ShoppingCart,
  TrendingUp,
  Users,
  Wallet,
} from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { AgingView } from './agingReport'
import {
  PurchasesBySupplierView,
  SalesByCustomerView,
  SalesByItemView,
  SalesByPeriodView,
} from './businessReports'
import {
  BalanceSheetView,
  CashFlowView,
  GeneralLedgerView,
  ProfitLossView,
} from './financialReports'
import { SelectInput } from './ReportFrame'
import { todayInput } from './reportUtils'
import { PpnView, StockSummaryView } from './stockPpnReports'

export const REPORT_IDS = [
  'profitLoss',
  'balanceSheet',
  'cashFlow',
  'generalLedger',
  'salesByCustomer',
  'salesByItem',
  'salesByPeriod',
  'purchasesBySupplier',
  'arAging',
  'apAging',
  'stockSummary',
  'ppn',
] as const
export type ReportId = (typeof REPORT_IDS)[number]

const GROUPS: readonly { key: string; reports: readonly ReportId[] }[] = [
  { key: 'financial', reports: ['profitLoss', 'balanceSheet', 'cashFlow', 'generalLedger'] },
  {
    key: 'trade',
    reports: ['salesByCustomer', 'salesByItem', 'salesByPeriod', 'purchasesBySupplier'],
  },
  { key: 'receivables', reports: ['arAging', 'apAging'] },
  { key: 'inventory', reports: ['stockSummary'] },
  { key: 'tax', reports: ['ppn'] },
]

const ICONS: Record<ReportId, LucideIcon> = {
  profitLoss: TrendingUp,
  balanceSheet: Scale,
  cashFlow: Wallet,
  generalLedger: BookOpen,
  salesByCustomer: Users,
  salesByItem: Package,
  salesByPeriod: BarChart3,
  purchasesBySupplier: ShoppingCart,
  arAging: CalendarClock,
  apAging: Landmark,
  stockSummary: Boxes,
  ppn: Receipt,
}

export const REPORT_STORAGE_KEY = 'erp.reports.selected'

function readSelected(): ReportId {
  try {
    const v = window.localStorage.getItem(REPORT_STORAGE_KEY)
    if (v && (REPORT_IDS as readonly string[]).includes(v)) return v as ReportId
  } catch {
    // storage unavailable — fall through
  }
  return 'profitLoss'
}

function writeSelected(id: ReportId): void {
  try {
    window.localStorage.setItem(REPORT_STORAGE_KEY, id)
  } catch {
    // best effort
  }
}

/** Route `tab` param (e.g. from the command palette) → report id, or null. */
export function reportFromTab(tab: string | undefined): ReportId | null {
  return tab && (REPORT_IDS as readonly string[]).includes(tab) ? (tab as ReportId) : null
}

export function ReportsPage({ initialReport }: { initialReport?: ReportId | undefined } = {}) {
  const t = useT()
  const { tab } = useRouteParams('reports')
  const [selected, setSelected] = useState<ReportId>(
    () => initialReport ?? reportFromTab(tab) ?? readSelected()
  )
  // Re-navigating to reports with a different tab while mounted switches report.
  useEffect(() => {
    const fromTab = reportFromTab(tab)
    if (fromTab) setSelected(fromTab)
  }, [tab])
  const [range, setRange] = useState<DateRange>(() => computeDatePreset('thisMonth'))
  const [asOf, setAsOf] = useState<string>(() => todayInput())

  const pick = (id: ReportId) => {
    setSelected(id)
    writeSelected(id)
  }

  const rangeProps = { range, onRangeChange: setRange }
  const asOfProps = { asOf, onAsOfChange: (v: string) => setAsOf(v || todayInput()) }
  const views: Record<ReportId, () => ReactNode> = {
    profitLoss: () => <ProfitLossView {...rangeProps} />,
    balanceSheet: () => <BalanceSheetView {...asOfProps} />,
    cashFlow: () => <CashFlowView {...rangeProps} />,
    generalLedger: () => <GeneralLedgerView {...rangeProps} />,
    salesByCustomer: () => <SalesByCustomerView {...rangeProps} />,
    salesByItem: () => <SalesByItemView {...rangeProps} />,
    salesByPeriod: () => <SalesByPeriodView {...rangeProps} />,
    purchasesBySupplier: () => <PurchasesBySupplierView {...rangeProps} />,
    arAging: () => <AgingView kind="ar" {...asOfProps} />,
    apAging: () => <AgingView kind="ap" {...asOfProps} />,
    stockSummary: () => <StockSummaryView />,
    ppn: () => <PpnView {...rangeProps} />,
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 p-6" data-testid="reports-page">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b pb-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight">{t('reportsHub.title')}</h1>
          <p className="text-sm text-muted-foreground">{t('reportsHub.subtitle')}</p>
        </div>
        <div className="lg:hidden">
          <SelectInput
            id="reports-picker"
            value={selected}
            onChange={(v) => pick(v as ReportId)}
            testId="reports-picker"
            options={REPORT_IDS.map((id) => ({ value: id, label: t(`reportsHub.report.${id}`) }))}
          />
        </div>
      </header>

      <div className="flex min-h-0 flex-1 gap-5">
        <nav
          className="hidden w-56 shrink-0 flex-col gap-4 overflow-y-auto lg:flex"
          aria-label={t('reportsHub.title')}
          data-testid="reports-nav"
        >
          {GROUPS.map((g) => (
            <div key={g.key} className="flex flex-col gap-0.5">
              <div className="px-2 pb-1 text-[0.6875rem] font-bold text-muted-foreground">
                {t(`reportsHub.group.${g.key}`)}
              </div>
              {g.reports.map((id) => {
                const Icon = ICONS[id]
                const active = id === selected
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => pick(id)}
                    aria-current={active ? 'page' : undefined}
                    className={cn(
                      'flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      active
                        ? 'bg-primary/10 font-semibold text-primary'
                        : 'text-foreground/80 hover:bg-muted hover:text-foreground'
                    )}
                    data-testid={`reports-nav-${id}`}
                  >
                    <Icon className="size-4 shrink-0" aria-hidden />
                    <span className="truncate">{t(`reportsHub.report.${id}`)}</span>
                  </button>
                )
              })}
            </div>
          ))}
        </nav>

        <div
          className="flex min-h-0 min-w-0 flex-1 flex-col"
          key={selected}
          data-testid="reports-view"
        >
          {views[selected]()}
        </div>
      </div>
    </div>
  )
}
