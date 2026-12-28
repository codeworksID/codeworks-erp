/**
 * PartyListPage — the Customers / Suppliers list (one implementation, two
 * thin route wrappers).
 *
 *   - Columns: code, name, phone, email, payment terms, outstanding balance
 *     (piutang / hutang, base currency) and the overdue part.
 *   - Status chips: all / with balance / overdue (with counts); search box.
 *   - Row click opens the detail route; edit + soft-delete per row.
 *   - Export (CSV / PDF) uses the rows currently visible in the table.
 *   - Import from Excel/CSV (MappingDialog) + template download.
 *
 * Balances come from the posted (unpaid) invoices / bills, aggregated in
 * the renderer — one list call instead of one summary call per row.
 */

import { DataTable } from '@renderer/components/DataTable'
import { type ReportColumn, ReportToolbar } from '@renderer/components/ReportToolbar'
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { FilterChips } from '@renderer/components/ui/filter-chips'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { MappingDialog } from '@renderer/import/MappingDialog'
import { TemplateDownloadButton } from '@renderer/import/TemplateDownloadButton'
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import { MoneyCell } from '@renderer/pages/shared/Field'
import { useOptionalRoute, useRouteParams } from '@renderer/router'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import Decimal from 'decimal.js'
import { Pencil, Plus, Trash2, Upload, UserPlus } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PartyFormDialog } from './PartyFormDialog'
import { PartyPaymentDialog } from './PartyPaymentDialog'
import { PartyPickDialog } from './PartyPickDialog'
import {
  adapterFor,
  aggregateBalances,
  balancesFromAging,
  DEFAULT_PAYMENT_TERMS_DAYS,
  type Party,
  type PartyBalance,
  type PartyKind,
} from './partyConfig'

export interface PartyRow extends Record<string, unknown> {
  id: string
  code: string
  name: string
  email: string | null
  phone: string | null
  paymentTermsDays: number
  outstanding: string
  overdue: string
  openCount: number
}

type BalanceFilter = 'withBalance' | 'overdue'

const ZERO_BALANCE: PartyBalance = { outstanding: '0', overdue: '0', openCount: 0 }

function isPositive(v: string): boolean {
  try {
    return new Decimal(v || '0').gt(0)
  } catch {
    return false
  }
}

export function PartyListPage({ kind }: { kind: PartyKind }) {
  const t = useT()
  const f = useFormatters()
  const route = useOptionalRoute()
  const toast = useOptionalToast()?.toast
  const adapter = adapterFor(kind)
  const isCustomer = kind === 'customer'

  const [parties, setParties] = useState<Party[]>([])
  const [balances, setBalances] = useState<Map<string, PartyBalance>>(new Map())
  const [includeDeleted, setIncludeDeleted] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [chips, setChips] = useState<string[]>([])
  const [visibleRows, setVisibleRows] = useState<PartyRow[]>([])
  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<Party | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<Party | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [importDialogOpen, setImportDialogOpen] = useState(false)
  const [importFile, setImportFile] = useState<{
    path: string
    fileToken?: string
    fileName?: string
    format: 'xlsx' | 'xls' | 'csv' | 'json'
    headers: string[]
  } | null>(null)

  // Command-palette deep links: `{ action: 'new' | 'receivePayment' | 'payBills' }`.
  const routeParams = useRouteParams(adapter.listRoute)
  const [pickOpen, setPickOpen] = useState(false)
  const [payParty, setPayParty] = useState<Party | null>(null)
  const actionHandled = useRef(false)
  useEffect(() => {
    if (actionHandled.current) return
    const action = routeParams.action
    if (!action) return
    actionHandled.current = true
    if (action === 'new') {
      setEditing(null)
      setFormOpen(true)
    } else if (action === 'receivePayment' || action === 'payBills') {
      setPickOpen(true)
    }
  }, [routeParams.action])

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const list = await adapter.list(includeDeleted)
      setParties(list)
      // Prefer the GL-based per-party aging (exact, uncapped); fall back to
      // summing the posted documents when the channel isn't available.
      const aging =
        typeof window.api.reportsAgingByParty === 'function'
          ? await window.api
              .reportsAgingByParty({
                kind: kind === 'customer' ? 'ar' : 'ap',
                asOf: Math.floor(Date.now() / 1000),
              })
              .catch(() => null)
          : null
      if (aging?.ok) setBalances(balancesFromAging(aging.report.parties))
      else setBalances(aggregateBalances(await adapter.openDocumentsAll().catch(() => [])))
    } catch (err) {
      setError(plainError(err))
    } finally {
      setLoading(false)
    }
  }, [adapter, includeDeleted, kind])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const rows = useMemo<PartyRow[]>(
    () =>
      parties.map((p) => {
        const bal = balances.get(p.id) ?? ZERO_BALANCE
        return {
          id: p.id,
          code: p.code,
          name: p.name,
          email: p.email,
          phone: p.phone,
          paymentTermsDays: p.paymentTermsDays ?? DEFAULT_PAYMENT_TERMS_DAYS,
          outstanding: bal.outstanding,
          overdue: bal.overdue,
          openCount: bal.openCount,
        }
      }),
    [parties, balances]
  )

  const counts = useMemo(
    () => ({
      withBalance: rows.filter((r) => isPositive(r.outstanding)).length,
      overdue: rows.filter((r) => isPositive(r.overdue)).length,
    }),
    [rows]
  )

  const filterFn = useMemo(() => {
    const active = chips as BalanceFilter[]
    if (active.length === 0) return undefined
    return (r: PartyRow) =>
      active.some((c) => (c === 'overdue' ? isPositive(r.overdue) : isPositive(r.outstanding)))
  }, [chips])

  const openDetail = useCallback(
    (row: PartyRow) => {
      route?.navigate(adapter.detailRoute, { id: row.id })
    },
    [route, adapter.detailRoute]
  )

  const handleNew = useCallback(() => {
    setEditing(null)
    setFormOpen(true)
  }, [])

  const handleEdit = useCallback(
    (id: string) => {
      const full = parties.find((p) => p.id === id) ?? null
      setEditing(full)
      setFormOpen(true)
    },
    [parties]
  )

  const handleDelete = useCallback(async () => {
    if (!confirmDelete) return
    setDeleting(true)
    try {
      const res = await adapter.softDelete(confirmDelete.id)
      if (!res.ok) {
        toast?.({
          title: t('masters.list.deleteFailed'),
          description: plainError(res),
          variant: 'destructive',
        })
        return
      }
      toast?.({ title: t('masters.list.deleted', { name: confirmDelete.name }) })
      setConfirmDelete(null)
      setFormOpen(false)
      await refresh()
    } catch (err) {
      toast?.({
        title: t('masters.list.deleteFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setDeleting(false)
    }
  }, [adapter, confirmDelete, refresh, t, toast])

  const balanceHeader = isCustomer ? t('masters.list.receivable') : t('masters.list.payable')

  const columns = useMemo(() => {
    const helper = legacyCreateColumnHelper<PartyRow & RowData>()
    return [
      helper.accessor('code', {
        header: t('masters.code'),
        size: 110,
        cell: (info) => <span className="font-mono text-xs">{info.getValue()}</span>,
      }),
      helper.accessor('name', {
        header: t('masters.name'),
        meta: { grow: 2 },
        cell: (info) => <span className="font-medium">{info.getValue()}</span>,
      }),
      helper.accessor('phone', {
        header: t('masters.phone'),
        cell: (info) => info.getValue() ?? '–',
      }),
      helper.accessor('email', {
        header: t('masters.email'),
        meta: { grow: 1.6 },
        cell: (info) => <span className="text-muted-foreground">{info.getValue() ?? '–'}</span>,
      }),
      helper.accessor('paymentTermsDays', {
        header: t('masters.list.terms'),
        size: 90,
        meta: { align: 'right' },
        cell: (info) => t('masters.list.termsDays', { days: info.getValue() }),
      }),
      helper.accessor((r) => Number(r.outstanding), {
        id: 'outstanding',
        header: balanceHeader,
        meta: { align: 'right', label: balanceHeader },
        cell: (info) => {
          const r = info.row.original as PartyRow
          return isPositive(r.outstanding) ? (
            <MoneyCell value={r.outstanding} className="font-medium" />
          ) : (
            <span className="block text-right text-muted-foreground">–</span>
          )
        },
      }),
      helper.accessor((r) => Number(r.overdue), {
        id: 'overdue',
        header: t('masters.list.overdue'),
        meta: { align: 'right', label: t('masters.list.overdue') },
        cell: (info) => {
          const r = info.row.original as PartyRow
          return isPositive(r.overdue) ? (
            <MoneyCell value={r.overdue} className="font-medium text-red-600 dark:text-red-400" />
          ) : (
            <span className="block text-right text-muted-foreground">–</span>
          )
        },
      }),
      helper.display({
        id: 'actions',
        header: () => <span className="sr-only">{t('purchasing.actions')}</span>,
        size: 80,
        cell: (info) => {
          const row = info.row.original as PartyRow
          return (
            <div
              role="toolbar"
              className="flex items-center justify-end gap-1"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 text-muted-foreground hover:bg-primary/10 hover:text-primary"
                title={t('common.edit')}
                aria-label={t('common.edit')}
                data-testid={`${kind}-edit-${row.id}`}
                onClick={() => handleEdit(row.id)}
              >
                <Pencil className="h-3.5 w-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                title={t('common.delete')}
                aria-label={t('common.delete')}
                data-testid={`${kind}-delete-${row.id}`}
                onClick={() => {
                  const full = parties.find((p) => p.id === row.id)
                  if (full) setConfirmDelete(full)
                }}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          )
        },
      }),
    ]
  }, [balanceHeader, handleEdit, kind, parties, t])

  const reportColumns = useMemo<ReportColumn<PartyRow>[]>(
    () => [
      { header: t('masters.code'), accessor: (r) => r.code },
      { header: t('masters.name'), accessor: (r) => r.name },
      { header: t('masters.phone'), accessor: (r) => r.phone ?? '' },
      { header: t('masters.email'), accessor: (r) => r.email ?? '' },
      { header: t('masters.list.terms'), accessor: (r) => r.paymentTermsDays },
      { header: balanceHeader, accessor: (r) => f.money(r.outstanding) },
      { header: t('masters.list.overdue'), accessor: (r) => f.money(r.overdue) },
    ],
    [balanceHeader, f, t]
  )

  const handleOpenImport = useCallback(async () => {
    setError(null)
    try {
      const res = await window.api.importPickFile({ entity: kind })
      if (!res.ok) {
        if (res.code === 'IMPORT_PICKER_CANCELLED') return
        setError(plainError(res))
        return
      }
      setImportFile({
        path: res.fileToken,
        fileToken: res.fileToken,
        fileName: res.fileName,
        format: res.format,
        headers: res.headers,
      })
      setImportDialogOpen(true)
    } catch (err) {
      setError(plainError(err))
    }
  }, [kind])

  const title = isCustomer ? t('masters.customers') : t('masters.suppliers')
  const newLabel = isCustomer ? t('masters.newCustomer') : t('masters.newSupplier')

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 p-6" data-testid={`${kind}-list-page`}>
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          <p className="text-sm text-muted-foreground">
            {isCustomer
              ? t('masters.list.customerSubtitle', { count: rows.length })
              : t('masters.list.supplierSubtitle', { count: rows.length })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ReportToolbar<PartyRow>
            tableId={kind === 'customer' ? 'customers' : 'suppliers'}
            columns={reportColumns}
            data={visibleRows}
          />
          <TemplateDownloadButton entity={kind} />
          <Button
            type="button"
            onClick={() => void handleOpenImport()}
            variant="outline"
            data-testid={`${kind}-import-button`}
          >
            <Upload className="h-4 w-4" aria-hidden />
            {t('common.import')}
          </Button>
          <Button type="button" onClick={handleNew} data-testid={`${kind}-new-button`}>
            <Plus className="h-4 w-4" aria-hidden />
            {newLabel}
          </Button>
        </div>
      </header>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <FilterChips
          options={[
            {
              value: 'withBalance',
              label: isCustomer ? t('masters.list.chipReceivable') : t('masters.list.chipPayable'),
              count: counts.withBalance,
            },
            { value: 'overdue', label: t('masters.list.chipOverdue'), count: counts.overdue },
          ]}
          value={chips}
          onChange={setChips}
          allLabel={t('masters.list.chipAll')}
          testId={`${kind}-chips`}
        />
        <label className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground">
          <input
            type="checkbox"
            checked={includeDeleted}
            onChange={(e) => setIncludeDeleted(e.target.checked)}
          />
          {t('masters.includeDeleted')}
        </label>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {error}
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col">
        <DataTable<PartyRow>
          columns={columns}
          data={rows}
          loading={loading && rows.length === 0}
          onRowClick={openDetail}
          {...(filterFn ? { filterFn } : {})}
          onVisibleRowsChange={setVisibleRows}
          ariaLabel={title}
          emptyState={
            isCustomer ? t('masters.list.emptyCustomers') : t('masters.list.emptySuppliers')
          }
          emptyDescription={
            isCustomer ? t('masters.list.emptyCustomersBody') : t('masters.list.emptySuppliersBody')
          }
          emptyAction={{
            label: newLabel,
            onClick: handleNew,
            icon: <UserPlus className="h-4 w-4" />,
          }}
          filterPlaceholder={
            isCustomer ? t('masters.filterCustomers') : t('masters.filterSuppliers')
          }
        />
      </div>

      <PartyFormDialog
        kind={kind}
        open={formOpen}
        onOpenChange={setFormOpen}
        party={editing}
        onSaved={() => void refresh()}
        onRequestDelete={(p) => setConfirmDelete(p)}
      />

      <PartyPickDialog
        kind={kind}
        open={pickOpen}
        onOpenChange={setPickOpen}
        parties={parties}
        balances={balances}
        onPick={(p) => {
          setPickOpen(false)
          setPayParty(p)
        }}
      />
      {payParty && (
        <PartyPaymentDialog
          kind={kind}
          partyId={payParty.id}
          partyName={payParty.name}
          open={payParty !== null}
          onOpenChange={(o) => !o && setPayParty(null)}
          onDone={() => void refresh()}
        />
      )}

      <ConfirmDialog
        open={confirmDelete !== null}
        onOpenChange={(open) => !open && setConfirmDelete(null)}
        title={t('masters.softDelete')}
        description={t('masters.list.confirmDelete', { name: confirmDelete?.name ?? '' })}
        confirmLabel={t('masters.softDelete')}
        cancelLabel={t('common.cancel')}
        variant="destructive"
        busy={deleting}
        onConfirm={handleDelete}
        testId={`${kind}-soft-delete-dialog`}
      />

      <MappingDialog
        open={importDialogOpen}
        onOpenChange={(open) => {
          setImportDialogOpen(open)
          if (!open) setImportFile(null)
        }}
        entity={kind}
        file={importFile}
        // The dialog closes itself when every row imported and stays open
        // to list the failed rows otherwise; here only refresh the list.
        onImportComplete={() => void refresh()}
      />
      <span className={cn('hidden')} data-testid={`${kind}-row-count`}>
        {rows.length}
      </span>
    </div>
  )
}
