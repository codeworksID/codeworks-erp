/**
 * PurchasingPage — Pembelian hub: Pesanan Pembelian · Tagihan · Nota Debit
 * (retur) · Umur Hutang.
 *
 * Lists only: a row click opens the document's DETAIL ROUTE (poDetail /
 * billDetail / debitNoteDetail). "PO Baru" / "Tagihan Baru" open the
 * full-page forms (PoForm / BillForm) in place of the list; after saving
 * the user lands on the new document's detail page.
 *
 * Every list has status chips with counts, a supplier filter, a date
 * range, search, translated statuses, formatted money/dates, a loading
 * skeleton and an empty state with a CTA. Exports use the VISIBLE rows.
 * The AP aging tab shows the 5 GL buckets (main) plus a per-supplier
 * breakdown computed from the open bills.
 */
import { DataTable } from '@renderer/components/DataTable'
import {
  type DocumentFilterState,
  DocumentFilters,
  EMPTY_DOCUMENT_FILTERS,
  matchesDocumentFilters,
  OrderProgress,
} from '@renderer/components/documents'
import { type ReportColumn, ReportToolbar } from '@renderer/components/ReportToolbar'
import { deriveDisplayStatus, StatusBadge, statusLabel } from '@renderer/components/StatusBadge'
import { Button } from '@renderer/components/ui/button'
import { Tabs, TabsBadge, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { useT } from '@renderer/i18n/LocaleProvider'
import { currencyDecimals, formatDate, toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { DateCell, MoneyCell } from '@renderer/pages/shared/Field'
import { useOptionalRoute } from '@renderer/router'
import { baseCurrency } from '@renderer/state/Region'
import type {
  DebitNote,
  PurchaseOrder,
  PurchasingApagings,
  Supplier,
  VendorBill,
} from '@shared/ipc'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import { Plus } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { BillForm, type BillFormInitial } from './components/BillForm'
import { DebitNoteDialog } from './components/DebitNoteDialog'
import { PoForm } from './components/PoForm'
import {
  AGING_BUCKETS,
  billDate,
  daysOverdue,
  debitNoteDate,
  errorText,
  isOverdueBill,
  poDate,
  type SupplierAgingRow,
  supplierAging,
} from './components/purchasingUtils'
import { type LandedCostPrefill, LandedCostsTab } from './LandedCostsTab'
import { ReceiptsTab } from './ReceiptsTab'
import { RequestsTab } from './RequestsTab'

type TabKey = 'requests' | 'pos' | 'receipts' | 'bills' | 'landed' | 'debitNotes' | 'ap'

const PO_STATUSES = ['draft', 'sent', 'confirmed', 'billed', 'cancelled'] as const
const BILL_STATUSES = ['draft', 'posted', 'partial', 'overdue', 'paid', 'void'] as const
const DN_STATUSES = ['draft', 'posted', 'void'] as const

interface PoRow extends Record<string, unknown> {
  id: string
  number: string
  date: number
  supplierId: string
  supplierName: string
  currencyCode: string
  total: string
  status: string
  progress: PurchaseOrder['progress']
}

interface BillRow extends Record<string, unknown> {
  id: string
  number: string
  date: number
  dueAt: number | null
  supplierId: string
  supplierName: string
  currencyCode: string
  total: string
  amountPaid: string
  balanceDue: string
  status: string
  /** Derived (partial / overdue / paid…) — what the badge shows. */
  displayStatus: string
  overdue: boolean
}

interface DnRow extends Record<string, unknown> {
  id: string
  number: string
  date: number
  supplierId: string
  supplierName: string
  billId: string | null
  billNumber: string
  currencyCode: string
  total: string
  status: string
}

type FormMode = { kind: 'po' } | { kind: 'bill'; initial?: BillFormInitial | undefined } | null

/** Plain numeric export value ("1500000" / "12.50") — never 4-dp raw strings. */
function exportAmount(value: string, currency: string): string {
  return toDecimalSafe(value).toFixed(currencyDecimals(currency))
}

/** Count rows per key (status chip badges). */
function countBy<R>(rows: readonly R[], pick: (r: R) => string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const r of rows) out[pick(r)] = (out[pick(r)] ?? 0) + 1
  return out
}

const TAB_KEYS: readonly TabKey[] = [
  'requests',
  'pos',
  'receipts',
  'bills',
  'landed',
  'debitNotes',
  'ap',
]

/**
 * Quick-action params (command palette): `{tab?, action?: 'new'}` select
 * the tab and open the matching new-document form on arrival. Landed-cost
 * deep links also carry `targetType` + `targetId` to open the dialog prefill.
 */
function initialFromParams(params: unknown): {
  tab: TabKey
  form: FormMode
  landedPrefill: LandedCostPrefill | null
} {
  const p = (params ?? {}) as {
    tab?: unknown
    action?: unknown
    targetType?: unknown
    targetId?: unknown
  }
  const tab = TAB_KEYS.includes(p.tab as TabKey) ? (p.tab as TabKey) : 'pos'
  const landedPrefill: LandedCostPrefill | null =
    tab === 'landed' &&
    (p.targetType === 'goods_receipt' || p.targetType === 'vendor_bill') &&
    typeof p.targetId === 'string' &&
    p.targetId.length > 0
      ? { targetType: p.targetType, targetId: p.targetId }
      : null
  if (p.action !== 'new') return { tab, form: null, landedPrefill }
  return {
    tab,
    form: tab === 'bills' ? { kind: 'bill' } : tab === 'pos' ? { kind: 'po' } : null,
    landedPrefill,
  }
}

export function PurchasingPage() {
  const route = useOptionalRoute()
  const [initial] = useState(() => initialFromParams(route?.params))
  const [form, setForm] = useState<FormMode>(initial.form)
  // Lifted so returning from a form lands on the same tab.
  const [tab, setTab] = useState<TabKey>(initial.tab)
  const [landedPrefill, setLandedPrefill] = useState<LandedCostPrefill | null>(
    initial.landedPrefill
  )

  const openLandedForReceipt = useCallback((receiptId: string) => {
    setLandedPrefill({ targetType: 'goods_receipt', targetId: receiptId })
    setTab('landed')
  }, [])

  const clearLandedPrefill = useCallback(() => setLandedPrefill(null), [])

  const openDetail = useCallback(
    (key: 'poDetail' | 'billDetail', id: string) => {
      if (route) route.navigate(key, { id })
      else setForm(null)
    },
    [route]
  )

  if (form?.kind === 'po') {
    return (
      <PoForm
        onCancel={() => setForm(null)}
        onSaved={(po, { andNew }) => {
          if (!andNew) openDetail('poDetail', po.id)
        }}
      />
    )
  }
  if (form?.kind === 'bill') {
    return (
      <BillForm
        initial={form.initial}
        onCancel={() => setForm(null)}
        onSaved={(bill, { andNew }) => {
          if (!andNew) openDetail('billDetail', bill.id)
        }}
      />
    )
  }
  return (
    <PurchasingLists
      tab={tab}
      onTabChange={setTab}
      onNewPo={() => setForm({ kind: 'po' })}
      onNewBill={() => setForm({ kind: 'bill' })}
      landedPrefill={landedPrefill}
      onLandedPrefillConsumed={clearLandedPrefill}
      onAddLandedCostForReceipt={openLandedForReceipt}
    />
  )
}

function PurchasingLists({
  tab,
  onTabChange: setTab,
  onNewPo,
  onNewBill,
  landedPrefill,
  onLandedPrefillConsumed,
  onAddLandedCostForReceipt,
}: {
  tab: TabKey
  onTabChange: (tab: TabKey) => void
  onNewPo: () => void
  onNewBill: () => void
  landedPrefill: LandedCostPrefill | null
  onLandedPrefillConsumed: () => void
  onAddLandedCostForReceipt: (receiptId: string) => void
}) {
  const t = useT()
  const f = useFormatters()
  const route = useOptionalRoute()

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [pos, setPos] = useState<PurchaseOrder[]>([])
  const [bills, setBills] = useState<VendorBill[]>([])
  const [debitNotes, setDebitNotes] = useState<DebitNote[]>([])
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [apAging, setApAging] = useState<PurchasingApagings | null>(null)
  // GL-based per-supplier aging (adds up to the cards); null ⇒ derive from bills.
  const [apParties, setApParties] = useState<SupplierAgingRow[] | null>(null)

  const [poFilters, setPoFilters] = useState<DocumentFilterState>(EMPTY_DOCUMENT_FILTERS)
  const [billFilters, setBillFilters] = useState<DocumentFilterState>(EMPTY_DOCUMENT_FILTERS)
  const [dnFilters, setDnFilters] = useState<DocumentFilterState>(EMPTY_DOCUMENT_FILTERS)
  const [visiblePos, setVisiblePos] = useState<PoRow[]>([])
  const [visibleBills, setVisibleBills] = useState<BillRow[]>([])
  const [visibleDns, setVisibleDns] = useState<DnRow[]>([])
  const [dnDialogOpen, setDnDialogOpen] = useState(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [poRes, billRes, dnRes, supRes] = await Promise.all([
        window.api.listPurchaseOrders({}),
        window.api.listVendorBills({}),
        window.api.listDebitNotes({}),
        window.api.listSuppliers({}),
      ])
      setPos(poRes.purchaseOrders)
      setBills(billRes.vendorBills)
      setDebitNotes(dnRes.debitNotes)
      setSuppliers(supRes.suppliers)
      const byParty =
        typeof window.api.reportsAgingByParty === 'function'
          ? await window.api.reportsAgingByParty({
              kind: 'ap',
              asOf: Math.floor(Date.now() / 1000),
            })
          : null
      // The report has the totals as well; working them out twice takes seconds.
      setApAging(
        byParty?.ok ? byParty.report.totals : ((await window.api.getAPAgings({}))?.aging ?? null)
      )
      if (byParty) {
        setApParties(
          byParty.ok
            ? byParty.report.parties.map((p) => ({
                supplierId: p.partyId,
                supplierName: p.partyName,
                ...p.buckets,
                total: p.total,
                billCount: p.items.length,
              }))
            : null
        )
      }
    } catch (err) {
      setError(errorText(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const supplierNameOf = useCallback(
    (id: string, joined?: string | null) =>
      joined ?? suppliers.find((s) => s.id === id)?.name ?? id,
    [suppliers]
  )

  const go = useCallback(
    (key: 'poDetail' | 'billDetail' | 'debitNoteDetail' | 'supplierDetail', id: string) =>
      route?.navigate(key, { id }),
    [route]
  )

  // ── Rows ────────────────────────────────────────────────────────────────
  const poRows = useMemo<PoRow[]>(
    () =>
      pos.map((p) => ({
        id: p.id,
        number: p.documentNumber ?? p.id,
        date: poDate(p),
        supplierId: p.supplierId,
        supplierName: supplierNameOf(p.supplierId, p.supplierName),
        currencyCode: p.currencyCode,
        total: p.total,
        status: p.status,
        progress: p.progress,
      })),
    [pos, supplierNameOf]
  )

  const billRows = useMemo<BillRow[]>(() => {
    const now = new Date()
    return bills.map((b) => ({
      id: b.id,
      number: b.documentNumber ?? b.id,
      date: billDate(b),
      dueAt: b.dueAtUtc,
      supplierId: b.supplierId,
      supplierName: supplierNameOf(b.supplierId, b.supplierName),
      currencyCode: b.currencyCode,
      total: b.total,
      amountPaid: b.amountPaid,
      balanceDue: b.balanceDue,
      status: b.status,
      displayStatus: deriveDisplayStatus({
        status: b.status,
        amountPaid: b.amountPaid,
        total: b.total,
        dueDate: b.dueAtUtc,
        now,
      }),
      overdue: isOverdueBill(b, now),
    }))
  }, [bills, supplierNameOf])

  const dnRows = useMemo<DnRow[]>(
    () =>
      debitNotes.map((d) => ({
        id: d.id,
        number: d.documentNumber ?? d.id,
        date: debitNoteDate(d),
        supplierId: d.supplierId,
        supplierName: supplierNameOf(d.supplierId, d.supplierName),
        billId: d.billId,
        billNumber: d.billDocumentNumber ?? '',
        currencyCode: d.currencyCode,
        total: d.total,
        status: d.status,
      })),
    [debitNotes, supplierNameOf]
  )

  // ── Filters ─────────────────────────────────────────────────────────────
  const poFilterFn = useCallback(
    (r: PoRow) =>
      matchesDocumentFilters(
        { displayStatus: r.status, partyId: r.supplierId, date: r.date },
        poFilters
      ),
    [poFilters]
  )
  const billFilterFn = useCallback(
    (r: BillRow) =>
      matchesDocumentFilters(
        {
          displayStatus: r.displayStatus,
          partyId: r.supplierId,
          date: r.date,
          isOverdue: r.overdue,
        },
        billFilters
      ),
    [billFilters]
  )
  const dnFilterFn = useCallback(
    (r: DnRow) =>
      matchesDocumentFilters(
        { displayStatus: r.status, partyId: r.supplierId, date: r.date },
        dnFilters
      ),
    [dnFilters]
  )

  const poCounts = useMemo(() => countBy(poRows, (r) => r.status), [poRows])
  const billCounts = useMemo(() => countBy(billRows, (r) => r.displayStatus), [billRows])
  const dnCounts = useMemo(() => countBy(dnRows, (r) => r.status), [dnRows])

  const chipOptions = (statuses: readonly string[], counts: Record<string, number>) =>
    statuses.map((s) => ({ value: s, label: statusLabel(s, t), count: counts[s] ?? 0 }))

  // ── Columns ─────────────────────────────────────────────────────────────
  const poColumns = useMemo(() => {
    const h = legacyCreateColumnHelper<PoRow & RowData>()
    return [
      h.accessor('number', {
        header: t('purchasing.col.number'),
        size: 170,
        cell: (i) => <span className="font-mono text-xs">{i.getValue()}</span>,
      }),
      h.accessor('date', {
        header: t('purchasing.col.date'),
        size: 120,
        cell: (i) => <DateCell value={i.getValue()} />,
      }),
      h.accessor('supplierName', {
        header: t('purchasing.supplier'),
        meta: { grow: 2 },
        cell: (info) => <span>{info.getValue()}</span>,
      }),
      h.accessor('total', {
        header: t('purchasing.total'),
        size: 160,
        meta: { align: 'right' },
        sortFn: (a, b) =>
          toDecimalSafe(a.original.total).comparedTo(toDecimalSafe(b.original.total)),
        cell: (i) => (
          <MoneyCell
            value={i.getValue()}
            currency={i.row.original.currencyCode}
            className="font-medium"
          />
        ),
      }),
      h.accessor('status', {
        header: t('purchasing.status'),
        size: 230,
        cell: (i) => (
          <span className="flex items-center gap-2">
            <StatusBadge status={i.getValue()} raw />
            <OrderProgress side="purchase" value={i.row.original.progress} />
          </span>
        ),
      }),
    ]
  }, [t])

  const billColumns = useMemo(() => {
    const h = legacyCreateColumnHelper<BillRow & RowData>()
    return [
      h.accessor('number', {
        header: t('purchasing.col.number'),
        size: 170,
        cell: (i) => <span className="font-mono text-xs">{i.getValue()}</span>,
      }),
      h.accessor('date', {
        header: t('purchasing.col.date'),
        size: 110,
        cell: (i) => <DateCell value={i.getValue()} />,
      }),
      h.accessor('supplierName', {
        header: t('purchasing.supplier'),
        meta: { grow: 2 },
        cell: (info) => <span>{info.getValue()}</span>,
      }),
      h.accessor('dueAt', {
        header: t('purchasing.col.dueDate'),
        size: 120,
        cell: (i) => (
          <DateCell
            value={i.getValue()}
            className={cn(i.row.original.overdue && 'font-medium text-red-600 dark:text-red-400')}
          />
        ),
      }),
      h.accessor('total', {
        header: t('purchasing.total'),
        size: 150,
        meta: { align: 'right' },
        sortFn: (a, b) =>
          toDecimalSafe(a.original.total).comparedTo(toDecimalSafe(b.original.total)),
        cell: (i) => <MoneyCell value={i.getValue()} currency={i.row.original.currencyCode} />,
      }),
      h.accessor('balanceDue', {
        header: t('purchasing.col.balance'),
        size: 150,
        meta: { align: 'right' },
        sortFn: (a, b) =>
          toDecimalSafe(a.original.balanceDue).comparedTo(toDecimalSafe(b.original.balanceDue)),
        cell: (i) => {
          const r = i.row.original
          if (r.status === 'draft' || r.status === 'void') {
            return <span className="block text-right text-muted-foreground">–</span>
          }
          return (
            <MoneyCell
              value={i.getValue()}
              currency={r.currencyCode}
              className={cn(
                'font-medium',
                toDecimalSafe(r.balanceDue).isZero() && 'text-muted-foreground'
              )}
            />
          )
        },
      }),
      h.accessor('displayStatus', {
        header: t('purchasing.status'),
        size: 150,
        cell: (i) => <StatusBadge status={i.getValue()} raw />,
      }),
    ]
  }, [t])

  const dnColumns = useMemo(() => {
    const h = legacyCreateColumnHelper<DnRow & RowData>()
    return [
      h.accessor('number', {
        header: t('purchasing.col.number'),
        size: 170,
        cell: (i) => <span className="font-mono text-xs">{i.getValue()}</span>,
      }),
      h.accessor('date', {
        header: t('purchasing.col.date'),
        size: 120,
        cell: (i) => <DateCell value={i.getValue()} />,
      }),
      h.accessor('supplierName', {
        header: t('purchasing.supplier'),
        meta: { grow: 2 },
        cell: (info) => <span>{info.getValue()}</span>,
      }),
      h.accessor('billNumber', {
        header: t('purchasing.col.bill'),
        size: 170,
        cell: (i) => <span className="font-mono text-xs">{i.getValue() || '–'}</span>,
      }),
      h.accessor('total', {
        header: t('purchasing.total'),
        size: 150,
        meta: { align: 'right' },
        cell: (i) => <MoneyCell value={i.getValue()} currency={i.row.original.currencyCode} />,
      }),
      h.accessor('status', {
        header: t('purchasing.status'),
        size: 130,
        cell: (i) => <StatusBadge status={i.getValue()} raw />,
      }),
    ]
  }, [t])

  // ── Exports (visible rows, translated statuses, clean numbers) ──────────
  const poExport = useMemo<ReportColumn<PoRow>[]>(
    () => [
      { header: t('purchasing.col.number'), accessor: (r) => r.number },
      { header: t('purchasing.col.date'), accessor: (r) => formatDate(r.date, f.locale) },
      { header: t('purchasing.supplier'), accessor: (r) => r.supplierName },
      { header: t('sales.currency'), accessor: (r) => r.currencyCode },
      { header: t('purchasing.total'), accessor: (r) => exportAmount(r.total, r.currencyCode) },
      { header: t('purchasing.status'), accessor: (r) => statusLabel(r.status, t) },
    ],
    [t, f.locale]
  )
  const billExport = useMemo<ReportColumn<BillRow>[]>(
    () => [
      { header: t('purchasing.col.number'), accessor: (r) => r.number },
      { header: t('purchasing.col.date'), accessor: (r) => formatDate(r.date, f.locale) },
      { header: t('purchasing.supplier'), accessor: (r) => r.supplierName },
      { header: t('purchasing.col.dueDate'), accessor: (r) => formatDate(r.dueAt, f.locale) },
      { header: t('sales.currency'), accessor: (r) => r.currencyCode },
      { header: t('purchasing.total'), accessor: (r) => exportAmount(r.total, r.currencyCode) },
      {
        header: t('purchasing.col.balance'),
        accessor: (r) => exportAmount(r.balanceDue, r.currencyCode),
      },
      { header: t('purchasing.status'), accessor: (r) => statusLabel(r.displayStatus, t) },
    ],
    [t, f.locale]
  )
  const dnExport = useMemo<ReportColumn<DnRow>[]>(
    () => [
      { header: t('purchasing.col.number'), accessor: (r) => r.number },
      { header: t('purchasing.col.date'), accessor: (r) => formatDate(r.date, f.locale) },
      { header: t('purchasing.supplier'), accessor: (r) => r.supplierName },
      { header: t('purchasing.col.bill'), accessor: (r) => r.billNumber },
      { header: t('sales.currency'), accessor: (r) => r.currencyCode },
      { header: t('purchasing.total'), accessor: (r) => exportAmount(r.total, r.currencyCode) },
      { header: t('purchasing.status'), accessor: (r) => statusLabel(r.status, t) },
    ],
    [t, f.locale]
  )

  const returnableBills = useMemo(
    () => bills.filter((b) => b.status === 'posted' || b.status === 'paid'),
    [bills]
  )

  const primary =
    tab === 'pos' ? (
      <Button
        type="button"
        onClick={onNewPo}
        data-testid="purchasing-new-po-button"
        className="gap-1.5"
      >
        <Plus className="h-4 w-4" />
        {t('purchasing.newPo')}
      </Button>
    ) : tab === 'bills' ? (
      <Button
        type="button"
        onClick={onNewBill}
        data-testid="purchasing-new-bill-button"
        className="gap-1.5"
      >
        <Plus className="h-4 w-4" />
        {t('purchasing.newBill')}
      </Button>
    ) : tab === 'debitNotes' ? (
      <Button
        type="button"
        onClick={() => setDnDialogOpen(true)}
        data-testid="purchasing-new-debit-note-button"
        className="gap-1.5"
      >
        <Plus className="h-4 w-4" />
        {t('purchasing.dn.new')}
      </Button>
    ) : null

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 p-6">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b pb-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t('purchasing.title')}</h1>
          <p className="text-sm text-muted-foreground">{t('purchasing.subtitle')}</p>
        </div>
        <div className="flex items-center gap-2">{primary}</div>
      </header>

      {error && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          <span>
            {t('purchasing.loadFailed')}: {error}
          </span>
          <Button type="button" variant="outline" size="sm" onClick={() => void refresh()}>
            {t('purchasing.retry')}
          </Button>
        </div>
      )}

      <Tabs
        value={tab}
        onValueChange={(v) => setTab(v as TabKey)}
        className="flex min-h-0 flex-1 flex-col"
      >
        <TabsList className="flex-wrap">
          <TabsTrigger value="requests" data-testid="purchasing-tab-requests">
            <span>{t('purchasing.tab.requests')}</span>
          </TabsTrigger>
          <TabsTrigger value="pos" data-testid="purchasing-tab-pos">
            <span>{t('purchasing.tab.pos')}</span>
            {pos.length > 0 && <TabsBadge>{pos.length}</TabsBadge>}
          </TabsTrigger>
          <TabsTrigger value="receipts" data-testid="purchasing-tab-receipts">
            <span>{t('purchasing.tab.receipts')}</span>
          </TabsTrigger>
          <TabsTrigger value="bills" data-testid="purchasing-tab-bills">
            <span>{t('purchasing.tab.bills')}</span>
            {bills.length > 0 && <TabsBadge>{bills.length}</TabsBadge>}
          </TabsTrigger>
          <TabsTrigger value="landed" data-testid="purchasing-tab-landed-costs">
            <span>{t('landed.tab')}</span>
          </TabsTrigger>
          <TabsTrigger value="debitNotes" data-testid="purchasing-tab-debit-notes">
            <span>{t('purchasing.tab.debitNotes')}</span>
            {debitNotes.length > 0 && <TabsBadge>{debitNotes.length}</TabsBadge>}
          </TabsTrigger>
          <TabsTrigger value="ap" data-testid="purchasing-tab-ap">
            <span>{t('purchasing.tab.apAging')}</span>
          </TabsTrigger>
        </TabsList>

        <TabsContent value="pos" className="flex min-h-0 flex-1 flex-col gap-3">
          <div className="flex min-h-0 flex-1 flex-col">
            <DataTable<PoRow>
              filters={
                <DocumentFilters
                  value={poFilters}
                  onChange={setPoFilters}
                  statusOptions={chipOptions(PO_STATUSES, poCounts)}
                  partyKind="supplier"
                  parties={suppliers}
                  testId="purchasing-po-filters"
                />
              }
              headerAction={
                <ReportToolbar<PoRow>
                  compact
                  tableId="purchasing-pos"
                  columns={poExport}
                  data={visiblePos}
                />
              }
              columns={poColumns}
              data={poRows}
              filterFn={poFilterFn}
              onVisibleRowsChange={setVisiblePos}
              onRowClick={(r) => go('poDetail', r.id)}
              loading={loading}
              ariaLabel={t('purchasing.tab.pos')}
              emptyState={t('purchasing.empty.pos')}
              emptyDescription={t('purchasing.empty.posDesc')}
              emptyAction={{ label: t('purchasing.newPo'), onClick: onNewPo }}
              filterPlaceholder={t('purchasing.filterPos')}
            />
          </div>
        </TabsContent>

        <TabsContent value="bills" className="flex min-h-0 flex-1 flex-col gap-3">
          <div className="flex min-h-0 flex-1 flex-col">
            <DataTable<BillRow>
              filters={
                <DocumentFilters
                  value={billFilters}
                  onChange={setBillFilters}
                  statusOptions={chipOptions(BILL_STATUSES, billCounts)}
                  partyKind="supplier"
                  parties={suppliers}
                  showOverdue
                  testId="purchasing-bill-filters"
                />
              }
              headerAction={
                <ReportToolbar<BillRow>
                  compact
                  tableId="purchasing-bills"
                  columns={billExport}
                  data={visibleBills}
                />
              }
              columns={billColumns}
              data={billRows}
              filterFn={billFilterFn}
              onVisibleRowsChange={setVisibleBills}
              onRowClick={(r) => go('billDetail', r.id)}
              loading={loading}
              ariaLabel={t('purchasing.tab.bills')}
              emptyState={t('purchasing.empty.bills')}
              emptyDescription={t('purchasing.empty.billsDesc')}
              emptyAction={{ label: t('purchasing.newBill'), onClick: onNewBill }}
              filterPlaceholder={t('purchasing.filterBills')}
            />
          </div>
        </TabsContent>

        <TabsContent value="landed" className="flex min-h-0 flex-1 flex-col">
          <LandedCostsTab prefill={landedPrefill} onPrefillConsumed={onLandedPrefillConsumed} />
        </TabsContent>

        <TabsContent value="debitNotes" className="flex min-h-0 flex-1 flex-col gap-3">
          <div className="flex min-h-0 flex-1 flex-col">
            <DataTable<DnRow>
              filters={
                <DocumentFilters
                  value={dnFilters}
                  onChange={setDnFilters}
                  statusOptions={chipOptions(DN_STATUSES, dnCounts)}
                  partyKind="supplier"
                  parties={suppliers}
                  testId="purchasing-dn-filters"
                />
              }
              headerAction={
                <ReportToolbar<DnRow>
                  compact
                  tableId="purchasing-debit-notes"
                  columns={dnExport}
                  data={visibleDns}
                />
              }
              columns={dnColumns}
              data={dnRows}
              filterFn={dnFilterFn}
              onVisibleRowsChange={setVisibleDns}
              onRowClick={(r) => go('debitNoteDetail', r.id)}
              loading={loading}
              ariaLabel={t('purchasing.tab.debitNotes')}
              emptyState={t('purchasing.empty.debitNotes')}
              emptyDescription={t('purchasing.empty.debitNotesDesc')}
              emptyAction={{ label: t('purchasing.dn.new'), onClick: () => setDnDialogOpen(true) }}
              filterPlaceholder={t('purchasing.filterDebitNotes')}
            />
          </div>
        </TabsContent>

        <TabsContent value="requests" className="flex min-h-0 flex-1 flex-col">
          <RequestsTab
            suppliers={suppliers}
            onOpenOrder={(id) => go('poDetail', id)}
            onChanged={() => void refresh()}
          />
        </TabsContent>
        <TabsContent value="receipts" className="flex min-h-0 flex-1 flex-col">
          <ReceiptsTab
            orders={pos}
            onOpenBill={(id) => go('billDetail', id)}
            onAddLandedCost={onAddLandedCostForReceipt}
            onChanged={() => void refresh()}
          />
        </TabsContent>
        <TabsContent value="ap" className="flex min-h-0 flex-1 flex-col gap-4">
          <ApAgingPanel
            aging={apAging}
            partyRows={apParties}
            bills={bills}
            loading={loading}
            onSupplier={(id) => go('supplierDetail', id)}
          />
        </TabsContent>
      </Tabs>

      <DebitNoteDialog
        open={dnDialogOpen}
        onOpenChange={setDnDialogOpen}
        selectableBills={returnableBills}
        onCreated={(dn) => {
          if (route) route.navigate('debitNoteDetail', { id: dn.id })
          else void refresh()
        }}
      />
    </div>
  )
}

// ── AP aging ───────────────────────────────────────────────────────────────

const BUCKET_LABEL: Record<(typeof AGING_BUCKETS)[number], string> = {
  current: 'aging.current',
  b0_30: 'purchasing.aging.b0_30',
  b31_60: 'purchasing.aging.b31_60',
  b61_90: 'purchasing.aging.b61_90',
  b90Plus: 'purchasing.aging.b90Plus',
}

const BUCKET_TESTID: Record<(typeof AGING_BUCKETS)[number], string> = {
  current: 'ap-bucket-current',
  b0_30: 'ap-bucket-0-30',
  b31_60: 'ap-bucket-31-60',
  b61_90: 'ap-bucket-61-90',
  b90Plus: 'ap-bucket-90-plus',
}

function ApAgingPanel({
  aging,
  partyRows,
  bills,
  loading,
  onSupplier,
}: {
  aging: PurchasingApagings | null
  partyRows?: SupplierAgingRow[] | null
  bills: readonly VendorBill[]
  loading: boolean
  onSupplier: (supplierId: string) => void
}) {
  const t = useT()
  const f = useFormatters()
  const currency = aging?.baseCurrency ?? baseCurrency()
  const rows = useMemo(() => partyRows ?? supplierAging(bills), [partyRows, bills])
  const totalCount = aging ? AGING_BUCKETS.reduce((n, b) => n + (aging.counts[b] ?? 0), 0) : 0

  const columns = useMemo(() => {
    const h = legacyCreateColumnHelper<SupplierAgingRow & RowData>()
    const money = (key: (typeof AGING_BUCKETS)[number] | 'total') =>
      h.accessor(key, {
        header: key === 'total' ? t('purchasing.aging.total') : t(BUCKET_LABEL[key]),
        size: 140,
        meta: { align: 'right' },
        sortFn: (a, b) => toDecimalSafe(a.original[key]).comparedTo(toDecimalSafe(b.original[key])),
        cell: (i) => (
          <MoneyCell
            value={i.getValue() as string}
            currency={currency}
            className={cn(
              toDecimalSafe(i.getValue() as string).isZero() && 'text-muted-foreground',
              key === 'total' && 'font-semibold'
            )}
          />
        ),
      })
    return [
      h.accessor('supplierName', {
        header: t('purchasing.supplier'),
        meta: { grow: 2 },
        cell: (info) => <span>{info.getValue()}</span>,
      }),
      ...AGING_BUCKETS.map((b) => money(b)),
      money('total'),
    ]
  }, [t, currency])

  const oldestOverdue = useMemo(() => {
    let max = 0
    for (const b of bills) if (isOverdueBill(b)) max = Math.max(max, daysOverdue(b.dueAtUtc))
    return max
  }, [bills])

  return (
    <>
      <div className="grid gap-3 sm:grid-cols-3 xl:grid-cols-6">
        {AGING_BUCKETS.map((b) => (
          <AgingCard
            key={b}
            label={t(BUCKET_LABEL[b])}
            amount={f.money(aging?.buckets[b] ?? '0', currency)}
            count={t('purchasing.aging.billCount', { count: aging?.counts[b] ?? 0 })}
            testid={BUCKET_TESTID[b]}
            tone={b === 'current' ? 'neutral' : b === 'b0_30' ? 'warning' : 'danger'}
          />
        ))}
        <AgingCard
          label={t('purchasing.aging.total')}
          amount={f.money(aging?.total ?? '0', currency)}
          count={t('purchasing.aging.billCount', { count: totalCount })}
          testid="ap-bucket-total"
          tone="primary"
        />
      </div>
      {oldestOverdue > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="ap-oldest-overdue">
          {t('purchasing.aging.oldest', { days: oldestOverdue })}
        </p>
      )}
      <div className="flex min-h-0 flex-1 flex-col gap-2">
        <h2 className="text-sm font-semibold">{t('purchasing.aging.bySupplier')}</h2>
        <DataTable<SupplierAgingRow>
          columns={columns}
          data={rows}
          onRowClick={(r) => onSupplier(r.supplierId)}
          loading={loading}
          ariaLabel={t('purchasing.aging.bySupplier')}
          emptyState={t('purchasing.aging.empty')}
          emptyDescription={t('purchasing.aging.emptyDesc')}
          filterPlaceholder={t('purchasing.aging.search')}
        />
      </div>
    </>
  )
}

function AgingCard({
  label,
  amount,
  count,
  testid,
  tone,
}: {
  label: string
  amount: string
  count: string
  testid: string
  tone: 'neutral' | 'warning' | 'danger' | 'primary'
}) {
  return (
    <div
      data-testid={testid}
      className={cn(
        'min-w-0 rounded-md border bg-card p-3',
        tone === 'warning' && 'border-amber-200 dark:border-amber-800/60',
        tone === 'danger' && 'border-red-200 dark:border-red-800/60',
        tone === 'primary' && 'border-primary/50 bg-primary/5'
      )}
    >
      <div className="truncate text-xs text-muted-foreground">{label}</div>
      <div className="truncate text-lg font-semibold tabular-nums" title={amount}>
        {amount}
      </div>
      <div className="text-xs text-muted-foreground">{count}</div>
    </div>
  )
}
