/**
 * SalesPage — Penjualan hub.
 *
 * Tabs: Penawaran · Pesanan · Faktur · Nota Kredit · Faktur Berulang ·
 * Umur Piutang. Each document list has status chips with counts, a
 * customer filter, a date range, (invoices) a "Jatuh tempo" toggle and an
 * aging-bucket filter, search, CSV/PDF export of the VISIBLE rows, a
 * loading skeleton and an empty state with a CTA. Row click opens the
 * detail ROUTE (invoiceDetail / quoteDetail / orderDetail /
 * creditNoteDetail).
 *
 * New / edit / convert / duplicate forms render full-page here
 * (SalesDocumentForm, CreditNoteForm). Detail pages request them through
 * `requestSalesIntent()` + `navigate('sales')`.
 */

import { DataTable } from '@renderer/components/DataTable'
import {
  countByStatus,
  type DocumentFilterState,
  DocumentFilters,
  EMPTY_DOCUMENT_FILTERS,
  matchesDocumentFilters,
  OrderProgress,
} from '@renderer/components/documents'
import { type ReportColumn, ReportToolbar } from '@renderer/components/ReportToolbar'
import { StatusBadge, statusLabel } from '@renderer/components/StatusBadge'
import { Button } from '@renderer/components/ui/button'
import { LoadingText } from '@renderer/components/ui/skeleton'
import { Tabs, TabsBadge, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { docNumberOf } from '@renderer/lib/documentModels'
import { currencyDecimals, toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { toIdr } from '@renderer/lib/fx'
import { plainError } from '@renderer/lib/plainError'
import { DateCell, MoneyCell } from '@renderer/pages/shared/Field'
import { type RouteKey, useOptionalRoute, useRouteParams } from '@renderer/router'
import { baseCurrency } from '@renderer/state/Region'
import type {
  AgingByPartyReport,
  CreditNote,
  SalesAragings,
  SalesInvoice,
  SalesOrder,
  SalesQuote,
} from '@shared/ipc'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import { Plus, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { AgingTab } from './AgingTab'
import { CommissionTab } from './CommissionTab'
import { CreditNoteForm } from './CreditNoteForm'
import { DeliveryTab } from './DeliveryTab'
import { PriceListsTab } from './PriceListsTab'
import { RecurringTab } from './RecurringTab'
import { SalesDocumentForm } from './SalesDocumentForm'
import {
  agingBucketOf,
  CREDIT_NOTE_STATUSES,
  INVOICE_DISPLAY_STATUSES,
  invoiceDate,
  invoiceDisplayStatus,
  isInvoiceOverdue,
  isOpenInvoice,
  ORDER_STATUSES,
  QUOTE_STATUSES,
  sortableAmount,
} from './salesData'
import {
  type AgingBucket,
  clearSalesIntent,
  lastSalesTab,
  peekSalesIntent,
  rememberSalesTab,
  SALES_TABS,
  type SalesDocKind,
  type SalesFormRequest,
  type SalesIntent,
  type SalesTab,
} from './salesIntent'
import { useSalesMasters } from './useSalesMasters'

/** One list row (quotes, orders, invoices and credit notes share the shape). */
export interface SalesListRow extends Record<string, unknown> {
  id: string
  number: string
  date: number
  customerId: string
  customerName: string
  currencyCode: string
  total: string
  /** IDR equivalent (foreign-currency invoices / credit notes). */
  totalBase: string | null
  dueAtUtc: number | null
  balance: string | null
  status: string
  displayStatus: string
  /** Orders: how far the delivery notes got. */
  progress?: SalesOrder['progress']
  isOverdue: boolean
  bucket: AgingBucket | null
  /** Credit notes: the invoice they return against. */
  invoiceNumber: string | null
}

type View =
  | { type: 'list' }
  | { type: 'form'; request: SalesFormRequest; key: number }
  | { type: 'creditNote'; invoiceId?: string | undefined; key: number }

const DETAIL_ROUTE: Record<'quotes' | 'orders' | 'invoices' | 'creditNotes', RouteKey> = {
  quotes: 'quoteDetail',
  orders: 'orderDetail',
  invoices: 'invoiceDetail',
  creditNotes: 'creditNoteDetail',
}

const KIND_TAB: Record<SalesDocKind, SalesTab> = {
  quote: 'quotes',
  order: 'orders',
  invoice: 'invoices',
}

/**
 * Route params → intent. `navigate('sales', { tab, action: 'new' })` (command
 * palette, dashboard) opens a tab and optionally its new-document form.
 */
export function intentFromRouteParams(params: {
  tab?: string | undefined
  action?: string | undefined
}): SalesIntent | null {
  const aliases: Record<string, SalesTab> = { ar: 'aging', credit: 'creditNotes' }
  const raw = params.tab ? (aliases[params.tab] ?? params.tab) : undefined
  const tab = SALES_TABS.includes(raw as SalesTab) ? (raw as SalesTab) : undefined
  if (params.action === 'new') {
    const t = tab ?? 'invoices'
    if (t === 'quotes') return { tab: t, form: { kind: 'quote' } }
    if (t === 'orders') return { tab: t, form: { kind: 'order' } }
    if (t === 'creditNotes') return { tab: t, newCreditNote: true }
    if (t === 'recurring') return { tab: t, newRecurring: true }
    return { tab: 'invoices', form: { kind: 'invoice' } }
  }
  return tab ? { tab } : null
}

function initialView(intent: SalesIntent | null): View {
  if (intent?.form) return { type: 'form', request: intent.form, key: 1 }
  if (intent?.creditNoteFromInvoiceId || intent?.newCreditNote)
    return { type: 'creditNote', invoiceId: intent.creditNoteFromInvoiceId, key: 1 }
  return { type: 'list' }
}

function initialTab(intent: SalesIntent | null): SalesTab {
  if (intent?.tab) return intent.tab
  if (intent?.form) return KIND_TAB[intent.form.kind]
  if (intent?.creditNoteFromInvoiceId) return 'creditNotes'
  if (intent?.recurringFromInvoiceId) return 'recurring'
  if (intent?.invoiceFilter) return 'invoices'
  return lastSalesTab()
}

export function SalesPage() {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast
  const route = useOptionalRoute()
  const masters = useSalesMasters()

  // Intent from a detail page (read in initializers, cleared after mount).
  const routeParams = useRouteParams('sales')
  const [intent] = useState<SalesIntent | null>(
    () => peekSalesIntent() ?? intentFromRouteParams(routeParams)
  )
  useEffect(() => clearSalesIntent(), [])

  const [tab, setTabState] = useState<SalesTab>(() => initialTab(intent))
  const [view, setView] = useState<View>(() => initialView(intent))
  const setTab = useCallback((next: SalesTab) => {
    setTabState(next)
    rememberSalesTab(next)
  }, [])

  const [quotes, setQuotes] = useState<SalesQuote[]>([])
  const [orders, setOrders] = useState<SalesOrder[]>([])
  const [invoices, setInvoices] = useState<SalesInvoice[]>([])
  const [creditNotes, setCreditNotes] = useState<CreditNote[]>([])
  const [aging, setAging] = useState<SalesAragings | null>(null)
  const [partyAging, setPartyAging] = useState<AgingByPartyReport | null>(null)
  const [loading, setLoading] = useState(true)

  const [quoteFilters, setQuoteFilters] = useState<DocumentFilterState>(EMPTY_DOCUMENT_FILTERS)
  const [orderFilters, setOrderFilters] = useState<DocumentFilterState>(EMPTY_DOCUMENT_FILTERS)
  const [invoiceFilters, setInvoiceFilters] = useState<DocumentFilterState>(() => ({
    ...EMPTY_DOCUMENT_FILTERS,
    partyId: intent?.invoiceFilter?.customerId ?? '',
  }))
  const [bucketFilter, setBucketFilter] = useState<AgingBucket | null>(
    intent?.invoiceFilter?.bucket ?? null
  )
  const [creditFilters, setCreditFilters] = useState<DocumentFilterState>(EMPTY_DOCUMENT_FILTERS)

  const [visible, setVisible] = useState<Record<string, SalesListRow[]>>({})

  const refresh = useCallback(async () => {
    try {
      const [qr, ord, inv, cn, pa] = await Promise.all([
        window.api.listQuotes({}),
        window.api.listOrders({}),
        window.api.listInvoices({}),
        window.api.listCreditNotes ? window.api.listCreditNotes({}) : Promise.resolve(null),
        window.api.reportsAgingByParty
          ? window.api
              .reportsAgingByParty({ kind: 'ar', asOf: Math.floor(Date.now() / 1000) })
              .catch(() => null)
          : Promise.resolve(null),
      ])
      // The report has the totals as well; working them out twice takes seconds.
      const ag = pa?.ok ? null : await window.api.getARAgings({})
      setQuotes(qr.quotes)
      setOrders(ord.orders)
      setInvoices(inv.invoices)
      setCreditNotes(cn?.creditNotes ?? [])
      setAging(pa?.ok ? pa.report.totals : (ag?.aging ?? null))
      setPartyAging(pa?.ok ? pa.report : null)
    } catch (err) {
      toast?.({
        title: t('sales.list.loadFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setLoading(false)
    }
  }, [t, toast])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const customerName = useCallback(
    (id: string, joined?: string | null) =>
      joined ?? masters.customers.find((c) => c.id === id)?.name ?? id,
    [masters.customers]
  )

  // ── Rows ────────────────────────────────────────────────────────────────
  const now = useMemo(() => new Date(), [])
  const quoteRows = useMemo<SalesListRow[]>(
    () =>
      quotes.map((q) => ({
        id: q.id,
        number: docNumberOf(q),
        date: q.issuedAtUtc ?? q.createdAt,
        customerId: q.customerId,
        customerName: customerName(q.customerId, q.customerName),
        currencyCode: q.currencyCode,
        total: q.total,
        totalBase: null,
        dueAtUtc: null,
        balance: null,
        status: q.status,
        displayStatus: q.status,
        isOverdue: false,
        bucket: null,
        invoiceNumber: null,
      })),
    [quotes, customerName]
  )
  const orderRows = useMemo<SalesListRow[]>(
    () =>
      orders.map((o) => ({
        id: o.id,
        number: docNumberOf(o),
        date: o.issuedAtUtc ?? o.createdAt,
        customerId: o.customerId,
        customerName: customerName(o.customerId, o.customerName),
        currencyCode: o.currencyCode,
        total: o.total,
        totalBase: null,
        dueAtUtc: null,
        balance: null,
        status: o.status,
        displayStatus: o.status,
        progress: o.progress,
        isOverdue: false,
        bucket: null,
        invoiceNumber: null,
      })),
    [orders, customerName]
  )
  // GL open-item buckets (same source as the aging cards), per invoice id.
  const glBucket = useMemo(() => {
    const m = new Map<string, AgingBucket>()
    for (const p of partyAging?.parties ?? []) for (const it of p.items) m.set(it.docId, it.bucket)
    return m
  }, [partyAging])
  const invoiceRows = useMemo<SalesListRow[]>(
    () =>
      invoices.map((i) => ({
        id: i.id,
        number: docNumberOf(i),
        date: invoiceDate(i),
        customerId: i.customerId,
        customerName: customerName(i.customerId, i.customerName),
        currencyCode: i.currencyCode,
        total: i.total,
        totalBase:
          i.currencyCode === baseCurrency()
            ? null
            : (i.totalBase ?? toIdr(i.total, i.fxRateLocked)),
        dueAtUtc: i.dueAtUtc,
        balance: i.status === 'void' || i.status === 'draft' ? null : i.balanceDue,
        status: i.status,
        displayStatus: invoiceDisplayStatus(i, now),
        isOverdue: isInvoiceOverdue(i, now),
        bucket: partyAging
          ? (glBucket.get(i.id) ?? null)
          : isOpenInvoice(i)
            ? agingBucketOf(i.dueAtUtc, now)
            : null,
        invoiceNumber: null,
      })),
    [invoices, customerName, now, partyAging, glBucket]
  )
  const creditRows = useMemo<SalesListRow[]>(
    () =>
      creditNotes.map((c) => ({
        id: c.id,
        number: docNumberOf(c),
        date: c.issuedAtUtc ?? c.createdAt,
        customerId: c.customerId,
        customerName: customerName(c.customerId, c.customerName),
        currencyCode: c.currencyCode,
        total: c.total,
        totalBase: c.currencyCode === baseCurrency() ? null : c.totalBase,
        dueAtUtc: null,
        balance: null,
        status: c.status,
        displayStatus: c.status,
        isOverdue: false,
        bucket: null,
        invoiceNumber: c.invoiceDocumentNumber,
      })),
    [creditNotes, customerName]
  )

  // ── Columns ─────────────────────────────────────────────────────────────
  const buildColumns = useCallback(
    (opts: { due?: boolean; balance?: boolean; invoiceRef?: boolean; progress?: boolean }) => {
      const h = legacyCreateColumnHelper<SalesListRow & RowData>()
      const row = (i: { row: { original: unknown } }) => i.row.original as SalesListRow
      return [
        h.accessor('number', {
          header: t('sales.list.number'),
          size: 170,
          cell: (i) => <span className="font-mono text-xs">{i.getValue() as string}</span>,
        }),
        h.accessor('date', {
          header: t('sales.list.date'),
          size: 115,
          cell: (i) => <DateCell value={i.getValue() as number} />,
        }),
        h.accessor('customerName', {
          header: t('documents.customer'),
          meta: { grow: 2 },
          cell: (info) => <span>{info.getValue()}</span>,
        }),
        ...(opts.invoiceRef
          ? [
              h.accessor('invoiceNumber', {
                header: t('sales.list.invoiceRef'),
                size: 160,
                cell: (i) => (
                  <span className="font-mono text-xs">
                    {(i.getValue() as string | null) ?? '–'}
                  </span>
                ),
              }),
            ]
          : []),
        ...(opts.due
          ? [
              h.accessor((r) => (r as SalesListRow).dueAtUtc ?? 0, {
                id: 'due',
                header: t('sales.list.due'),
                size: 130,
                cell: (i) => {
                  const r = row(i)
                  return (
                    <DateCell
                      value={r.dueAtUtc}
                      className={r.isOverdue ? 'font-medium text-destructive' : undefined}
                    />
                  )
                },
              }),
            ]
          : []),
        h.accessor(
          (r) => sortableAmount((r as SalesListRow).totalBase ?? (r as SalesListRow).total),
          {
            id: 'total',
            header: t('sales.list.total'),
            size: 150,
            meta: { align: 'right', numeric: true },
            cell: (i) => {
              const r = row(i)
              return (
                <div className="flex flex-col items-end">
                  <MoneyCell value={r.total} currency={r.currencyCode} />
                  {r.totalBase && (
                    <span className="text-[0.6875rem] tabular-nums text-muted-foreground">
                      {f.money(r.totalBase, baseCurrency())}
                    </span>
                  )}
                </div>
              )
            },
          }
        ),
        ...(opts.balance
          ? [
              h.accessor((r) => sortableAmount((r as SalesListRow).balance), {
                id: 'balance',
                header: t('sales.list.balance'),
                size: 140,
                meta: { align: 'right', numeric: true },
                cell: (i) => {
                  const r = row(i)
                  if (r.balance === null)
                    return <span className="block text-right text-muted-foreground">–</span>
                  return (
                    <MoneyCell
                      value={r.balance}
                      currency={r.currencyCode}
                      className={
                        toDecimalSafe(r.balance).gt(0) ? 'font-semibold' : 'text-muted-foreground'
                      }
                    />
                  )
                },
              }),
            ]
          : []),
        h.accessor('displayStatus', {
          header: t('sales.list.status'),
          size: opts.progress ? 250 : 170,
          cell: (i) => (
            <span className="flex items-center gap-2">
              <StatusBadge status={i.getValue() as string} raw />
              <OrderProgress side="sales" value={row(i).progress} />
            </span>
          ),
        }),
      ]
    },
    [t, f]
  )

  const quoteColumns = useMemo(() => buildColumns({}), [buildColumns])
  const orderColumns = useMemo(() => buildColumns({ progress: true }), [buildColumns])
  const invoiceColumns = useMemo(() => buildColumns({ due: true, balance: true }), [buildColumns])
  const creditColumns = useMemo(() => buildColumns({ invoiceRef: true }), [buildColumns])

  const exportColumns = useCallback(
    (opts: {
      due?: boolean
      balance?: boolean
      invoiceRef?: boolean
    }): ReportColumn<SalesListRow>[] => {
      const amount = (v: string | null, currency: string) =>
        v === null ? '' : toDecimalSafe(v).toFixed(currencyDecimals(currency))
      return [
        { header: t('sales.list.number'), accessor: (r) => r.number },
        { header: t('sales.list.date'), accessor: (r) => f.date(r.date) },
        { header: t('documents.customer'), accessor: (r) => r.customerName },
        ...(opts.invoiceRef
          ? [
              {
                header: t('sales.list.invoiceRef'),
                accessor: (r: SalesListRow) => r.invoiceNumber ?? '',
              },
            ]
          : []),
        ...(opts.due
          ? [{ header: t('sales.list.due'), accessor: (r: SalesListRow) => f.date(r.dueAtUtc) }]
          : []),
        { header: t('sales.form.currency'), accessor: (r) => r.currencyCode },
        { header: t('sales.list.total'), accessor: (r) => amount(r.total, r.currencyCode) },
        {
          header: t('sales.list.totalIdr'),
          accessor: (r) =>
            amount(
              r.totalBase ?? (r.currencyCode === baseCurrency() ? r.total : null),
              baseCurrency()
            ),
        },
        ...(opts.balance
          ? [
              {
                header: t('sales.list.balance'),
                accessor: (r: SalesListRow) => amount(r.balance, r.currencyCode),
              },
            ]
          : []),
        { header: t('sales.list.status'), accessor: (r) => statusLabel(r.displayStatus, t) },
      ]
    },
    [t, f]
  )

  // ── Navigation helpers ──────────────────────────────────────────────────
  const openDetail = useCallback(
    (listTab: keyof typeof DETAIL_ROUTE, id: string) => {
      if (!route) return
      route.navigate(DETAIL_ROUTE[listTab] as 'invoiceDetail', { id })
    },
    [route]
  )

  const openForm = useCallback((request: SalesFormRequest) => {
    setView((v) => ({ type: 'form', request, key: ('key' in v ? v.key : 0) + 1 }))
  }, [])

  const backToList = useCallback(() => {
    setView({ type: 'list' })
    void refresh()
  }, [refresh])

  const onFormSaved = useCallback(
    (kind: SalesDocKind, id: string, andNew: boolean) => {
      if (andNew) {
        void refresh()
        openForm({ kind })
        return
      }
      setTab(KIND_TAB[kind])
      if (route) {
        // This page goes away: loading its lists would only hold up the next.
        route.navigate(DETAIL_ROUTE[KIND_TAB[kind] as 'invoices'] as 'invoiceDetail', { id })
      } else {
        void refresh()
        setView({ type: 'list' })
      }
    },
    [refresh, openForm, route, setTab]
  )

  // ── Status options with counts ──────────────────────────────────────────
  const statusOptions = useCallback(
    (statuses: readonly string[], rows: SalesListRow[]) => {
      const counts = countByStatus(rows)
      return statuses.map((s) => ({ value: s, label: statusLabel(s, t), count: counts[s] ?? 0 }))
    },
    [t]
  )

  // ── Render: forms ───────────────────────────────────────────────────────
  // Forms read customer payment terms / item prices at prefill time: wait for masters.
  if (view.type !== 'list' && !masters.loaded) {
    return (
      <div className="p-6 text-sm text-muted-foreground" data-testid="sales-form-loading">
        <LoadingText />
      </div>
    )
  }
  if (view.type === 'form') {
    return (
      <SalesDocumentForm
        key={view.key}
        request={view.request}
        customers={masters.customers}
        items={masters.items}
        onCustomerCreated={masters.addCustomer}
        onItemCreated={masters.addItem}
        orders={orders}
        onSaved={onFormSaved}
        onCancel={backToList}
      />
    )
  }
  if (view.type === 'creditNote') {
    return (
      <CreditNoteForm
        key={view.key}
        invoiceId={view.invoiceId}
        invoices={invoices}
        customers={masters.customers}
        items={masters.items}
        onCustomerCreated={masters.addCustomer}
        onItemCreated={masters.addItem}
        onSaved={(id) => {
          setTab('creditNotes')
          if (route) route.navigate('creditNoteDetail', { id })
          else backToList()
        }}
        onCancel={backToList}
      />
    )
  }

  // ── Render: lists ───────────────────────────────────────────────────────
  const newButton: Record<SalesTab, { label: string; onClick: () => void } | null> = {
    quotes: { label: t('sales.action.newQuote'), onClick: () => openForm({ kind: 'quote' }) },
    orders: { label: t('sales.action.newOrder'), onClick: () => openForm({ kind: 'order' }) },
    invoices: { label: t('sales.action.newInvoice'), onClick: () => openForm({ kind: 'invoice' }) },
    creditNotes: {
      label: t('sales.action.newCreditNote'),
      onClick: () => setView({ type: 'creditNote', key: Date.now() }),
    },
    recurring: null,
    deliveries: null,
    priceLists: null,
    commission: null,
    aging: null,
  }
  const primary = newButton[tab]

  const tabCount: Partial<Record<SalesTab, number>> = {
    quotes: quotes.length,
    orders: orders.length,
    invoices: invoices.length,
    creditNotes: creditNotes.length,
  }

  const listSection = (
    key: 'quotes' | 'orders' | 'invoices' | 'creditNotes',
    rows: SalesListRow[],
    columns: ReturnType<typeof buildColumns>,
    filters: DocumentFilterState,
    setFilters: (f: DocumentFilterState) => void,
    statuses: readonly string[],
    opts: { due?: boolean; balance?: boolean; invoiceRef?: boolean },
    extraFilter?: (r: SalesListRow) => boolean
  ) => {
    const cta = newButton[key]
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        <DataTable<SalesListRow>
          filters={
            <DocumentFilters
              value={filters}
              onChange={setFilters}
              statusOptions={statusOptions(statuses, rows)}
              partyKind="customer"
              parties={masters.customers}
              showOverdue={key === 'invoices'}
              onReset={key === 'invoices' ? () => setBucketFilter(null) : undefined}
              extra={
                key === 'invoices' && bucketFilter ? (
                  <button
                    type="button"
                    onClick={() => setBucketFilter(null)}
                    className="inline-flex h-8 items-center gap-1 rounded-full border border-primary bg-primary/10 px-3 text-xs font-medium text-primary"
                    data-testid="sales-invoices-bucket-chip"
                  >
                    {t('sales.list.bucketFilter', {
                      bucket: t(`sales.aging.bucket.${bucketFilter}`),
                    })}
                    <X className="h-3 w-3" aria-label={t('sales.list.clearBucket')} />
                  </button>
                ) : undefined
              }
              testId={`sales-${key}-filters`}
            />
          }
          headerAction={
            <ReportToolbar<SalesListRow>
              compact
              tableId={`sales-${key}`}
              columns={exportColumns(opts)}
              data={visible[key] ?? rows}
            />
          }
          columns={columns}
          data={rows}
          loading={loading}
          filterFn={(r) =>
            matchesDocumentFilters(
              {
                displayStatus: r.displayStatus,
                partyId: r.customerId,
                date: r.date,
                isOverdue: r.isOverdue,
              },
              filters
            ) && (extraFilter ? extraFilter(r) : true)
          }
          onVisibleRowsChange={(v) => setVisible((prev) => ({ ...prev, [key]: v }))}
          onRowClick={(r) => openDetail(key, r.id)}
          ariaLabel={t(`sales.tab.${key}`)}
          emptyState={t(`sales.empty.${key}`)}
          emptyDescription={t(`sales.empty.${key}Hint`)}
          {...(cta
            ? {
                emptyAction: {
                  label: cta.label,
                  onClick: cta.onClick,
                  icon: <Plus className="h-4 w-4" />,
                },
              }
            : {})}
          filterPlaceholder={t('sales.list.search')}
        />
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 p-6" data-testid="sales-page">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t('sales.page.title')}</h1>
          <p className="text-sm text-muted-foreground">{t('sales.page.subtitle')}</p>
        </div>
        {primary && (
          <Button
            type="button"
            className="gap-1.5"
            onClick={primary.onClick}
            data-testid="sales-new-button"
          >
            <Plus className="h-4 w-4" />
            {primary.label}
          </Button>
        )}
      </header>

      <Tabs
        value={tab}
        onValueChange={(v) => setTab(v as SalesTab)}
        className="flex min-h-0 flex-1 flex-col"
      >
        <TabsList className="flex-wrap" data-testid="sales-tabs">
          {SALES_TABS.map((k) => {
            const count = tabCount[k]
            return (
              <TabsTrigger key={k} value={k} data-testid={`sales-tab-${k}`}>
                <span>{t(`sales.tab.${k}`)}</span>
                {count !== undefined && count > 0 && <TabsBadge>{count}</TabsBadge>}
              </TabsTrigger>
            )
          })}
        </TabsList>

        <TabsContent value="quotes" className="flex min-h-0 flex-1 flex-col">
          {listSection(
            'quotes',
            quoteRows,
            quoteColumns,
            quoteFilters,
            setQuoteFilters,
            QUOTE_STATUSES,
            {}
          )}
        </TabsContent>
        <TabsContent value="orders" className="flex min-h-0 flex-1 flex-col">
          {listSection(
            'orders',
            orderRows,
            orderColumns,
            orderFilters,
            setOrderFilters,
            ORDER_STATUSES,
            {}
          )}
        </TabsContent>
        <TabsContent value="invoices" className="flex min-h-0 flex-1 flex-col">
          {listSection(
            'invoices',
            invoiceRows,
            invoiceColumns,
            invoiceFilters,
            setInvoiceFilters,
            INVOICE_DISPLAY_STATUSES,
            { due: true, balance: true },
            bucketFilter ? (r) => r.bucket === bucketFilter : undefined
          )}
        </TabsContent>
        <TabsContent value="creditNotes" className="flex min-h-0 flex-1 flex-col">
          {listSection(
            'creditNotes',
            creditRows,
            creditColumns,
            creditFilters,
            setCreditFilters,
            CREDIT_NOTE_STATUSES,
            { invoiceRef: true }
          )}
        </TabsContent>
        <TabsContent value="recurring" className="flex min-h-0 flex-1 flex-col">
          <RecurringTab
            invoices={invoices}
            initialSourceInvoiceId={intent?.recurringFromInvoiceId}
            initialCreateOpen={intent?.newRecurring === true}
            onInvoicesCreated={() => void refresh()}
            onOpenInvoice={route ? (id) => route.navigate('invoiceDetail', { id }) : undefined}
          />
        </TabsContent>
        <TabsContent value="deliveries" className="flex min-h-0 flex-1 flex-col">
          <DeliveryTab
            customers={masters.customers}
            items={masters.items}
            orders={orders}
            onOpenInvoice={route ? (id) => route.navigate('invoiceDetail', { id }) : undefined}
            onChanged={() => void refresh()}
          />
        </TabsContent>
        <TabsContent value="priceLists" className="flex min-h-0 flex-1 flex-col">
          <PriceListsTab customers={masters.customers} items={masters.items} />
        </TabsContent>
        <TabsContent value="commission" className="flex min-h-0 flex-1 flex-col">
          <CommissionTab customers={masters.customers} />
        </TabsContent>
        <TabsContent value="aging" className="flex min-h-0 flex-1 flex-col">
          <AgingTab
            aging={aging}
            partyReport={partyAging}
            invoices={invoices}
            loading={loading}
            onDrill={({ bucket, customerId }) => {
              setBucketFilter(bucket ?? null)
              setInvoiceFilters({ ...EMPTY_DOCUMENT_FILTERS, partyId: customerId ?? '' })
              setTab('invoices')
            }}
          />
        </TabsContent>
      </Tabs>
    </div>
  )
}
