/**
 * PartyDetail — customer / supplier detail screen (routes customerDetail /
 * supplierDetail, params `{ id }`).
 *
 *   - Header: name, code, contact line; actions Edit, and the primary
 *     "Terima Pembayaran" / "Bayar Tagihan" (multi-document allocation).
 *   - Summary cards (masters:get*Summary): outstanding, overdue, open
 *     documents, last activity.
 *   - Tabs: Dokumen (invoices / quotes / orders / credit notes — or bills /
 *     POs / debit notes — each row opens its detail route), Kartu Piutang /
 *     Hutang (statement with date range + print / PDF / CSV), Info.
 */

import { DataTable } from '@renderer/components/DataTable'
import { AttachmentsPanel } from '@renderer/components/documents'
import { StatusBadge } from '@renderer/components/StatusBadge'
import { Button } from '@renderer/components/ui/button'
import { Card, CardContent } from '@renderer/components/ui/card'
import { FilterChips } from '@renderer/components/ui/filter-chips'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import { DateCell, MoneyCell } from '@renderer/pages/shared/Field'
import { type RouteKey, useBreadcrumbLabel, useOptionalRoute } from '@renderer/router'
import { baseCurrency } from '@renderer/state/Region'
import type { PartySummary } from '@shared/ipc'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import Decimal from 'decimal.js'
import {
  AlertTriangle,
  ArrowLeft,
  Banknote,
  CalendarClock,
  FileText,
  Mail,
  MapPin,
  Pencil,
  Phone,
  Wallet,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react'
import { PartyFormDialog, taxIdLabelKey } from './PartyFormDialog'
import { PartyPaymentDialog } from './PartyPaymentDialog'
import { PartyStatementView } from './PartyStatement'
import { adapterFor, DEFAULT_PAYMENT_TERMS_DAYS, type Party, type PartyKind } from './partyConfig'

type DocKind = 'invoices' | 'quotes' | 'orders' | 'creditNotes' | 'bills' | 'pos' | 'debitNotes'

export interface PartyDocRow extends Record<string, unknown> {
  id: string
  number: string
  date: number | null
  due: number | null
  total: string
  balance: string | null
  currency: string
  status: string
  amountPaid: string | null
  route: Extract<
    RouteKey,
    | 'invoiceDetail'
    | 'quoteDetail'
    | 'orderDetail'
    | 'creditNoteDetail'
    | 'billDetail'
    | 'poDetail'
    | 'debitNoteDetail'
  >
}

/** Load one document kind for a party, normalised to table rows. */
async function loadDocs(kind: DocKind, partyId: string): Promise<PartyDocRow[]> {
  switch (kind) {
    case 'invoices': {
      const res = await window.api.listInvoices({ customerId: partyId })
      return res.ok
        ? res.invoices.map((d) => ({
            id: d.id,
            number: d.documentNumber ?? '',
            date: d.issuedAtUtc ?? d.postedAtUtc ?? d.createdAt,
            due: d.dueAtUtc,
            total: d.total,
            balance: d.status === 'posted' ? d.balanceDue : d.status === 'paid' ? '0' : null,
            currency: d.currencyCode,
            status: d.status,
            amountPaid: d.amountPaid,
            route: 'invoiceDetail' as const,
          }))
        : []
    }
    case 'quotes': {
      const res = await window.api.listQuotes({ customerId: partyId })
      return res.ok
        ? res.quotes.map((d) => ({
            id: d.id,
            number: d.documentNumber ?? '',
            date: d.issuedAtUtc ?? d.createdAt,
            due: null,
            total: d.total,
            balance: null,
            currency: d.currencyCode,
            status: d.status,
            amountPaid: null,
            route: 'quoteDetail' as const,
          }))
        : []
    }
    case 'orders': {
      const res = await window.api.listOrders({ customerId: partyId })
      return res.ok
        ? res.orders.map((d) => ({
            id: d.id,
            number: d.documentNumber ?? '',
            date: d.issuedAtUtc ?? d.createdAt,
            due: null,
            total: d.total,
            balance: null,
            currency: d.currencyCode,
            status: d.status,
            amountPaid: null,
            route: 'orderDetail' as const,
          }))
        : []
    }
    case 'creditNotes': {
      const res = await window.api.listCreditNotes({ customerId: partyId })
      return res.ok
        ? res.creditNotes.map((d) => ({
            id: d.id,
            number: d.documentNumber ?? '',
            date: d.issuedAtUtc ?? d.createdAt,
            due: null,
            total: d.total,
            balance: null,
            currency: d.currencyCode,
            status: d.status,
            amountPaid: null,
            route: 'creditNoteDetail' as const,
          }))
        : []
    }
    case 'bills': {
      const res = await window.api.listVendorBills({ supplierId: partyId })
      return res.ok
        ? res.vendorBills.map((d) => ({
            id: d.id,
            number: d.documentNumber ?? '',
            date: d.issuedAtUtc ?? d.postedAtUtc ?? d.createdAt,
            due: d.dueAtUtc,
            total: d.total,
            balance: d.status === 'posted' ? d.balanceDue : d.status === 'paid' ? '0' : null,
            currency: d.currencyCode,
            status: d.status,
            amountPaid: d.amountPaid,
            route: 'billDetail' as const,
          }))
        : []
    }
    case 'pos': {
      const res = await window.api.listPurchaseOrders({ supplierId: partyId })
      return res.ok
        ? res.purchaseOrders.map((d) => ({
            id: d.id,
            number: d.documentNumber ?? '',
            date: d.issuedAtUtc ?? d.createdAt,
            due: null,
            total: d.total,
            balance: null,
            currency: d.currencyCode,
            status: d.status,
            amountPaid: null,
            route: 'poDetail' as const,
          }))
        : []
    }
    case 'debitNotes': {
      const res = await window.api.listDebitNotes({ supplierId: partyId })
      return res.ok
        ? res.debitNotes.map((d) => ({
            id: d.id,
            number: d.documentNumber ?? '',
            date: d.issuedAtUtc ?? d.createdAt,
            due: null,
            total: d.total,
            balance: null,
            currency: d.currencyCode,
            status: d.status,
            amountPaid: null,
            route: 'debitNoteDetail' as const,
          }))
        : []
    }
  }
}

function SummaryCard({
  icon,
  label,
  value,
  tone,
  testId,
  hint,
}: {
  icon: ReactNode
  label: string
  value: ReactNode
  tone?: 'danger' | 'default'
  testId: string
  hint?: ReactNode
}) {
  return (
    <Card className="min-w-0" data-testid={testId}>
      <CardContent className="flex items-start gap-3 p-4">
        <div
          className={cn(
            'flex size-9 shrink-0 items-center justify-center rounded-md',
            tone === 'danger'
              ? 'bg-red-50 text-red-600 dark:bg-red-950/40 dark:text-red-400'
              : 'bg-primary/10 text-primary'
          )}
        >
          {icon}
        </div>
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">{label}</p>
          <p
            className={cn(
              'truncate text-lg font-semibold tabular-nums',
              tone === 'danger' && 'text-red-600 dark:text-red-400'
            )}
            data-testid={`${testId}-value`}
          >
            {value}
          </p>
          {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
        </div>
      </CardContent>
    </Card>
  )
}

function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[160px_1fr] gap-3 border-b py-2 text-sm last:border-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  )
}

function positive(v: string | null | undefined): boolean {
  try {
    return new Decimal(v || '0').gt(0)
  } catch {
    return false
  }
}

export function PartyDetail({ kind }: { kind: PartyKind }) {
  const t = useT()
  const f = useFormatters()
  const route = useOptionalRoute()
  const toast = useOptionalToast()?.toast
  const adapter = adapterFor(kind)
  const isCustomer = kind === 'customer'
  const id = route?.params.id ?? ''

  const [party, setParty] = useState<Party | null>(null)
  const [notFound, setNotFound] = useState(false)
  const [summary, setSummary] = useState<PartySummary | null>(null)
  const [tab, setTab] = useState('documents')
  const docKinds: DocKind[] = isCustomer
    ? ['invoices', 'quotes', 'orders', 'creditNotes']
    : ['bills', 'pos', 'debitNotes']
  const [docKind, setDocKind] = useState<DocKind>(docKinds[0] ?? 'invoices')
  const [docs, setDocs] = useState<PartyDocRow[]>([])
  const [docsLoading, setDocsLoading] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [payOpen, setPayOpen] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  useBreadcrumbLabel(party?.name ?? null)

  const loadParty = useCallback(async () => {
    if (!id) return
    try {
      const list = await adapter.list(true)
      const found = list.find((p) => p.id === id) ?? null
      setParty(found)
      setNotFound(found === null)
    } catch (err) {
      toast?.({
        title: t('masters.detail.loadFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    }
  }, [adapter, id, t, toast])

  const loadSummary = useCallback(async () => {
    if (!id) return
    try {
      setSummary(await adapter.summary(id))
    } catch {
      setSummary(null)
    }
  }, [adapter, id])

  useEffect(() => {
    void loadParty()
    void loadSummary()
  }, [loadParty, loadSummary])

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey refreshes after a payment
  useEffect(() => {
    if (!id) return
    let cancelled = false
    setDocsLoading(true)
    loadDocs(docKind, id)
      .then((rows) => {
        if (!cancelled) setDocs(rows)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setDocs([])
          toast?.({
            title: t('masters.detail.loadFailed'),
            description: plainError(err),
            variant: 'destructive',
          })
        }
      })
      .finally(() => {
        if (!cancelled) setDocsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [docKind, id, reloadKey])

  const docLabel = (k: DocKind): string => {
    switch (k) {
      case 'invoices':
        return t('masters.doc.kind.invoices')
      case 'quotes':
        return t('masters.doc.kind.quotes')
      case 'orders':
        return t('masters.doc.kind.orders')
      case 'creditNotes':
        return t('masters.doc.kind.creditNotes')
      case 'bills':
        return t('masters.doc.kind.bills')
      case 'pos':
        return t('masters.doc.kind.pos')
      case 'debitNotes':
        return t('masters.doc.kind.debitNotes')
    }
  }

  const hasBalance = docKind === 'invoices' || docKind === 'bills'

  const columns = useMemo(() => {
    const helper = legacyCreateColumnHelper<PartyDocRow & RowData>()
    const cols = [
      helper.accessor('number', {
        header: t('masters.doc.number'),
        cell: (info) => <span className="font-mono text-xs">{info.getValue() || '–'}</span>,
      }),
      helper.accessor((r) => r.date ?? 0, {
        id: 'date',
        header: t('masters.doc.date'),
        meta: { label: t('masters.doc.date') },
        cell: (info) => <DateCell value={(info.row.original as PartyDocRow).date} />,
      }),
    ]
    const dueCol = helper.accessor((r) => r.due ?? 0, {
      id: 'due',
      header: t('masters.doc.dueDate'),
      meta: { label: t('masters.doc.dueDate') },
      cell: (info) => <DateCell value={(info.row.original as PartyDocRow).due} />,
    })
    const totalCol = helper.accessor((r) => Number(r.total), {
      id: 'total',
      header: t('masters.doc.total'),
      meta: { align: 'right', label: t('masters.doc.total') },
      cell: (info) => {
        const r = info.row.original as PartyDocRow
        return <MoneyCell value={r.total} currency={r.currency} />
      },
    })
    const balanceCol = helper.accessor((r) => Number(r.balance ?? 0), {
      id: 'balance',
      header: t('masters.doc.balance'),
      meta: { align: 'right', label: t('masters.doc.balance') },
      cell: (info) => {
        const r = info.row.original as PartyDocRow
        return r.balance === null ? (
          <span className="block text-right text-muted-foreground">–</span>
        ) : (
          <MoneyCell value={r.balance} currency={r.currency} />
        )
      },
    })
    const statusCol = helper.accessor('status', {
      header: t('masters.doc.status'),
      cell: (info) => {
        const r = info.row.original as PartyDocRow
        return (
          <StatusBadge
            status={r.status}
            amountPaid={r.amountPaid}
            total={r.total}
            dueDate={r.due}
          />
        )
      },
    })
    return [
      ...cols,
      ...(hasBalance ? [dueCol] : []),
      totalCol,
      ...(hasBalance ? [balanceCol] : []),
      statusCol,
    ]
  }, [hasBalance, t])

  if (!id || notFound) {
    return (
      <div className="p-6">
        <Card className="mx-auto max-w-xl" data-testid="party-not-found">
          <CardContent className="flex flex-col items-start gap-3 p-6">
            <p className="font-medium">
              {isCustomer
                ? t('masters.detail.customerNotFound')
                : t('masters.detail.supplierNotFound')}
            </p>
            <Button
              type="button"
              variant="outline"
              onClick={() => route?.navigate(adapter.listRoute)}
            >
              <ArrowLeft className="h-4 w-4" aria-hidden />
              {isCustomer
                ? t('masters.detail.backToCustomers')
                : t('masters.detail.backToSuppliers')}
            </Button>
          </CardContent>
        </Card>
      </div>
    )
  }

  const displayCurrency = summary?.baseCurrency ?? baseCurrency()
  const overdue = summary?.overdueBase ?? '0'

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 p-6" data-testid={`${kind}-detail-page`}>
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="truncate text-2xl font-semibold tracking-tight" data-testid="party-name">
              {party?.name ?? '…'}
            </h1>
            {party && (
              <span className="rounded bg-muted px-2 py-0.5 font-mono text-xs text-muted-foreground">
                {party.code}
              </span>
            )}
          </div>
          {party && (
            <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
              {party.phone && (
                <span className="inline-flex items-center gap-1">
                  <Phone className="h-3.5 w-3.5" aria-hidden />
                  {party.phone}
                </span>
              )}
              {party.email && (
                <span className="inline-flex items-center gap-1">
                  <Mail className="h-3.5 w-3.5" aria-hidden />
                  {party.email}
                </span>
              )}
              <span className="inline-flex items-center gap-1">
                <CalendarClock className="h-3.5 w-3.5" aria-hidden />
                {t('masters.list.termsDays', {
                  days: party.paymentTermsDays ?? DEFAULT_PAYMENT_TERMS_DAYS,
                })}
              </span>
            </div>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => setEditOpen(true)}
            disabled={!party}
            data-testid="party-edit-button"
          >
            <Pencil className="h-4 w-4" aria-hidden />
            {t('common.edit')}
          </Button>
          <Button
            type="button"
            onClick={() => setPayOpen(true)}
            disabled={!party}
            data-testid="party-pay-button"
          >
            <Banknote className="h-4 w-4" aria-hidden />
            {isCustomer ? t('masters.pay.receiveTitle') : t('masters.pay.payTitle')}
          </Button>
        </div>
      </header>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <SummaryCard
          testId="summary-outstanding"
          icon={<Wallet className="h-4 w-4" />}
          label={isCustomer ? t('masters.detail.receivable') : t('masters.detail.payable')}
          value={f.money(summary?.outstandingBase ?? '0', displayCurrency)}
        />
        <SummaryCard
          testId="summary-overdue"
          icon={<AlertTriangle className="h-4 w-4" />}
          label={t('masters.detail.overdue')}
          value={f.money(overdue, displayCurrency)}
          tone={positive(overdue) ? 'danger' : 'default'}
        />
        <SummaryCard
          testId="summary-open"
          icon={<FileText className="h-4 w-4" />}
          label={t('masters.detail.openDocuments')}
          value={String(summary?.openDocumentCount ?? 0)}
        />
        <SummaryCard
          testId="summary-activity"
          icon={<CalendarClock className="h-4 w-4" />}
          label={t('masters.detail.lastActivity')}
          value={
            summary?.lastActivityAt
              ? f.date(summary.lastActivityAt)
              : t('masters.detail.noActivity')
          }
        />
      </div>

      <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col">
        <TabsList>
          <TabsTrigger value="documents" data-testid="party-tab-documents">
            {t('masters.detail.tabDocuments')}
          </TabsTrigger>
          <TabsTrigger value="statement" data-testid="party-tab-statement">
            {isCustomer
              ? t('masters.detail.tabReceivableCard')
              : t('masters.detail.tabPayableCard')}
          </TabsTrigger>
          <TabsTrigger value="info" data-testid="party-tab-info">
            {t('masters.detail.tabInfo')}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="documents" className="flex min-h-0 flex-1 flex-col gap-3 pt-3">
          <FilterChips
            single
            allLabel={null}
            options={docKinds.map((k) => ({ value: k, label: docLabel(k) }))}
            value={[docKind]}
            onChange={(v) => {
              const next = v[0] as DocKind | undefined
              if (next) setDocKind(next)
            }}
            testId="party-doc-kind"
          />
          <div className="flex min-h-0 flex-1 flex-col">
            <DataTable<PartyDocRow>
              columns={columns}
              data={docs}
              loading={docsLoading}
              minHeight={200}
              onRowClick={(r) => route?.navigate(r.route, { id: r.id })}
              ariaLabel={docLabel(docKind)}
              emptyState={t('masters.detail.noDocuments')}
              filterPlaceholder={t('masters.detail.searchDocuments')}
            />
          </div>
        </TabsContent>

        <TabsContent value="statement" className="flex min-h-0 flex-1 flex-col pt-3">
          {party && (
            <PartyStatementView
              kind={kind}
              partyId={party.id}
              partyName={party.name}
              partyCode={party.code}
              partyEmail={party.email}
              reloadKey={reloadKey}
            />
          )}
        </TabsContent>

        <TabsContent value="info" className="pt-3">
          {party && (
            <Card>
              <CardContent className="p-4">
                <dl data-testid="party-info">
                  <InfoRow label={t('masters.code')}>
                    <span className="font-mono">{party.code}</span>
                  </InfoRow>
                  <InfoRow label={t('masters.name')}>{party.name}</InfoRow>
                  <InfoRow label={t('masters.email')}>{party.email ?? '–'}</InfoRow>
                  <InfoRow label={t('masters.phone')}>{party.phone ?? '–'}</InfoRow>
                  <InfoRow label={t('masters.address')}>
                    {party.address ? (
                      <span className="inline-flex items-start gap-1 whitespace-pre-line">
                        <MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                        {party.address}
                      </span>
                    ) : (
                      '–'
                    )}
                  </InfoRow>
                  <InfoRow label={t(taxIdLabelKey('taxIdType' in party ? party.taxIdType : null))}>
                    {party.taxId ?? '–'}
                  </InfoRow>
                  <InfoRow label={t('masters.defaultCurrency')}>{party.defaultCurrency}</InfoRow>
                  <InfoRow label={t('masters.form.paymentTerms')}>
                    {t('masters.list.termsDays', {
                      days: party.paymentTermsDays ?? DEFAULT_PAYMENT_TERMS_DAYS,
                    })}
                  </InfoRow>
                  <InfoRow label={t('masters.detail.createdAt')}>{f.date(party.createdAt)}</InfoRow>
                </dl>
              </CardContent>
            </Card>
          )}
          {party && (
            <AttachmentsPanel
              className="mt-3"
              entity={kind}
              entityId={party.id}
              testId="party-attachments"
            />
          )}
        </TabsContent>
      </Tabs>

      <PartyFormDialog
        kind={kind}
        open={editOpen}
        onOpenChange={setEditOpen}
        party={party}
        onSaved={(p) => setParty(p)}
      />
      {party && (
        <PartyPaymentDialog
          kind={kind}
          partyId={party.id}
          partyName={party.name}
          open={payOpen}
          onOpenChange={setPayOpen}
          onDone={() => {
            void loadSummary()
            setReloadKey((k) => k + 1)
          }}
        />
      )}
    </div>
  )
}
