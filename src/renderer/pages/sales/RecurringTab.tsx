/**
 * RecurringTab — "Faktur Berulang": recurring invoice templates.
 *
 * List templates (customer, interval, next run, amount per run, status),
 * create one from an existing invoice OR from scratch, edit the schedule AND
 * lines, pause / resume, run now (makes the template due today and runs
 * `recurring:runDue`), delete. Generated invoices are DRAFTS the user
 * reviews and posts.
 */

import { DataTable } from '@renderer/components/DataTable'
import {
  applyDefaultTaxCode,
  createEmptyLine,
  currencyOptions,
  DocumentTotals,
  defaultTaxCodeIdForSide,
  findTaxCode,
  isBlankLine,
  type LineDraft,
  LineItemsEditor,
  linesFromServer,
  linesSignature,
  linesTotals,
  normalizeDecimal,
  PartyCombobox,
  standardTaxRate,
  useDocumentAmounts,
  useTaxCodes,
  useTaxRounding,
  validateLines,
} from '@renderer/components/documents'
import { Button } from '@renderer/components/ui/button'
import { Combobox } from '@renderer/components/ui/combobox'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { docNumberOf } from '@renderer/lib/documentModels'
import { toDateInputValue, useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import { DateCell, Field, MoneyCell } from '@renderer/pages/shared/Field'
import { useUnsavedChangesGuard } from '@renderer/router'
import { baseCurrency } from '@renderer/state/Region'
import type { Customer, InventoryItem, RecurringTemplate, SalesInvoice } from '@shared/ipc'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import { Pause, Pencil, Play, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react'
import { addInterval } from './salesData'
import { useSalesMasters } from './useSalesMasters'

type Interval = 'weekly' | 'monthly'

const emptyLine = (): LineDraft => createEmptyLine(standardTaxRate())

interface TemplateRow {
  id: string
  customerName: string
  interval: Interval
  nextRunDate: string
  endDate: string | null
  currencyCode: string
  total: string
  isActive: boolean
  tpl: RecurringTemplate
}

export interface RecurringTabProps {
  invoices: readonly SalesInvoice[]
  /** Open the create dialog prefilled from this invoice (intent from InvoiceDetail). */
  initialSourceInvoiceId?: string | undefined
  /** Open the empty create dialog on mount. */
  initialCreateOpen?: boolean | undefined
  /** Called after "run now" created invoices (refresh the invoice list). */
  onInvoicesCreated?: (() => void) | undefined
  onOpenInvoice?: ((id: string) => void) | undefined
}

export function RecurringTab({
  invoices,
  initialSourceInvoiceId,
  initialCreateOpen,
  onInvoicesCreated,
  onOpenInvoice,
}: RecurringTabProps) {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const masters = useSalesMasters()
  const rounding = useTaxRounding()
  const [templates, setTemplates] = useState<RecurringTemplate[]>([])
  const [loading, setLoading] = useState(true)
  const [dialog, setDialog] = useState<
    | { mode: 'create'; sourceInvoiceId?: string | undefined }
    | { mode: 'edit'; tpl: RecurringTemplate }
    | null
  >(
    initialSourceInvoiceId || initialCreateOpen
      ? { mode: 'create', sourceInvoiceId: initialSourceInvoiceId }
      : null
  )
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const res = await window.api.listRecurringInvoices({})
      setTemplates(res.templates)
    } catch (err) {
      toast?.({
        title: t('sales.recurring.loadFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setLoading(false)
    }
  }, [t, toast])

  useEffect(() => {
    void load()
  }, [load])

  const failToast = (title: string, err: unknown) =>
    toast?.({
      title,
      description:
        err && typeof err === 'object' && 'message' in err
          ? String((err as { message: unknown }).message)
          : String(err),
      variant: 'destructive',
    })

  const toggleActive = async (tpl: RecurringTemplate) => {
    setBusyId(tpl.id)
    try {
      const res = await window.api.updateRecurringInvoice({ id: tpl.id, isActive: !tpl.isActive })
      if (!res.ok) return failToast(t('sales.recurring.saveFailed'), res)
      toast?.({ title: tpl.isActive ? t('sales.recurring.paused') : t('sales.recurring.resumed') })
      await load()
    } catch (err) {
      failToast(t('sales.recurring.saveFailed'), err)
    } finally {
      setBusyId(null)
    }
  }

  const runNow = async (tpl: RecurringTemplate) => {
    setBusyId(tpl.id)
    try {
      const today = toDateInputValue(new Date())
      if (tpl.nextRunDate > today || !tpl.isActive) {
        const upd = await window.api.updateRecurringInvoice({
          id: tpl.id,
          nextRunDate: tpl.nextRunDate > today ? today : tpl.nextRunDate,
          isActive: true,
        })
        if (!upd.ok) return failToast(t('sales.recurring.runFailed'), upd)
      }
      const res = await window.api.runDueRecurringInvoices({})
      if (!res.ok) return failToast(t('sales.recurring.runFailed'), res)
      toast?.({
        title: t('sales.recurring.ran', { count: res.created.length }),
        description: t('sales.recurring.ranHint'),
      })
      await load()
      onInvoicesCreated?.()
      const first = res.created[0]
      if (first && onOpenInvoice) onOpenInvoice(first.invoiceId)
    } catch (err) {
      failToast(t('sales.recurring.runFailed'), err)
    } finally {
      setBusyId(null)
    }
  }

  const remove = async (id: string) => {
    setBusyId(id)
    try {
      const res = await window.api.deleteRecurringInvoice({ id })
      if (!res.ok) return failToast(t('sales.recurring.deleteFailed'), res)
      toast?.({ title: t('sales.recurring.deleted') })
      setDeleteId(null)
      await load()
    } catch (err) {
      failToast(t('sales.recurring.deleteFailed'), err)
    } finally {
      setBusyId(null)
    }
  }

  const rows: TemplateRow[] = useMemo(
    () =>
      templates.map((tpl) => ({
        id: tpl.id,
        customerName: tpl.customerName ?? tpl.customerId,
        interval: tpl.interval,
        nextRunDate: tpl.nextRunDate,
        endDate: tpl.endDate,
        currencyCode: tpl.currencyCode,
        total: linesTotals(linesFromServer(tpl.lines), {
          currency: tpl.currencyCode,
          rounding,
          pricesIncludeTax: tpl.pricesIncludeTax,
        }).total,
        isActive: tpl.isActive,
        tpl,
      })),
    [templates, rounding]
  )

  // Handlers are recreated every render; the columns only need to refresh with busyId / locale.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above
  const columns = useMemo(() => {
    const h = legacyCreateColumnHelper<TemplateRow & RowData>()
    return [
      h.accessor('customerName', {
        header: t('documents.customer'),
        meta: { grow: 2 },
        cell: (info) => <span>{info.getValue()}</span>,
      }),
      h.accessor('interval', {
        header: t('sales.recurring.interval'),
        size: 110,
        cell: (i) => t(`sales.recurring.every.${i.getValue() as Interval}`),
      }),
      h.accessor('nextRunDate', {
        header: t('sales.recurring.nextRun'),
        size: 130,
        cell: (i) => <DateCell value={i.getValue() as string} />,
      }),
      h.accessor('endDate', {
        header: t('sales.recurring.endDate'),
        size: 130,
        cell: (i) =>
          i.getValue() ? (
            <DateCell value={i.getValue() as string} />
          ) : (
            <span className="text-muted-foreground">{t('sales.recurring.noEnd')}</span>
          ),
      }),
      h.accessor((r) => Number(r.total), {
        id: 'total',
        header: t('sales.recurring.perRun'),
        size: 150,
        meta: { align: 'right', numeric: true },
        cell: (i) => (
          <MoneyCell
            value={(i.row.original as TemplateRow).total}
            currency={(i.row.original as TemplateRow).currencyCode}
          />
        ),
      }),
      h.accessor('isActive', {
        header: t('sales.list.status'),
        size: 100,
        cell: (i) => (
          <span
            className={cn(
              'inline-flex items-center rounded px-2 py-0.5 text-xs font-medium',
              i.getValue()
                ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'
                : 'bg-muted text-muted-foreground'
            )}
          >
            {i.getValue() ? t('sales.recurring.active') : t('sales.recurring.inactive')}
          </span>
        ),
      }),
      h.display({
        id: 'actions',
        header: '',
        size: 160,
        cell: (i) => {
          const r = i.row.original as TemplateRow
          const busy = busyId === r.id
          return (
            <div className="flex items-center justify-end gap-1">
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="h-7 w-7"
                disabled={busy}
                title={r.isActive ? t('sales.recurring.pause') : t('sales.recurring.resume')}
                aria-label={r.isActive ? t('sales.recurring.pause') : t('sales.recurring.resume')}
                onClick={() => toggleActive(r.tpl)}
                data-testid={`recurring-toggle-${r.id}`}
              >
                {r.isActive ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              </Button>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="h-7 w-7"
                disabled={busy}
                title={t('sales.recurring.runNow')}
                aria-label={t('sales.recurring.runNow')}
                onClick={() => runNow(r.tpl)}
                data-testid={`recurring-run-${r.id}`}
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </Button>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="h-7 w-7"
                disabled={busy}
                title={t('common.edit')}
                aria-label={t('common.edit')}
                onClick={() => setDialog({ mode: 'edit', tpl: r.tpl })}
                data-testid={`recurring-edit-${r.id}`}
              >
                <Pencil className="h-3.5 w-3.5" />
              </Button>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="h-7 w-7 text-muted-foreground hover:text-destructive"
                disabled={busy}
                title={t('common.delete')}
                aria-label={t('common.delete')}
                onClick={() => setDeleteId(r.id)}
                data-testid={`recurring-delete-${r.id}`}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          )
        },
      }),
    ]
  }, [t, busyId])

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="recurring-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">{t('sales.recurring.description')}</p>
        <Button
          type="button"
          className="gap-1.5"
          onClick={() => setDialog({ mode: 'create' })}
          data-testid="recurring-new"
        >
          <Plus className="h-4 w-4" />
          {t('sales.recurring.new')}
        </Button>
      </div>
      <DataTable<TemplateRow>
        columns={columns}
        data={rows}
        emptyState={t('sales.recurring.empty')}
        emptyDescription={t('sales.recurring.emptyHint')}
        onRowClick={(r) => setDialog({ mode: 'edit', tpl: r.tpl })}
        loading={loading}
      />
      {dialog && (
        <RecurringTemplateDialog
          open
          onOpenChange={(o) => !o && setDialog(null)}
          invoices={invoices}
          customers={masters.customers}
          items={masters.items}
          onCustomerCreated={(c) => masters.addCustomer(c)}
          template={dialog.mode === 'edit' ? dialog.tpl : undefined}
          sourceInvoiceId={dialog.mode === 'create' ? dialog.sourceInvoiceId : undefined}
          onSaved={() => {
            setDialog(null)
            void load()
          }}
        />
      )}
      <ConfirmDialog
        open={deleteId !== null}
        onOpenChange={(o) => !o && setDeleteId(null)}
        title={t('sales.recurring.deleteTitle')}
        description={t('sales.recurring.deleteBody')}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        variant="destructive"
        testId="recurring-delete-confirm"
        onConfirm={async () => {
          if (deleteId) await remove(deleteId)
        }}
      />
    </div>
  )
}

export interface RecurringTemplateDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  invoices: readonly SalesInvoice[]
  customers: readonly Customer[]
  items: readonly InventoryItem[]
  onCustomerCreated?: ((c: Customer) => void) | undefined
  /** Edit this template. When set, lines + customer + currency + schedule + active load from it. */
  template?: RecurringTemplate | undefined
  /** Create: preselected source invoice (copies lines/customer/currency on open). */
  sourceInvoiceId?: string | undefined
  onSaved: () => void
}

/**
 * Create / edit a recurring template.
 *
 *   - Same form for create-from-scratch and create-from-invoice and edit.
 *     An "edit" preloads every field; a create-from-invoice preloads lines,
 *     customer, currency; a plain create starts with one empty line.
 *   - Reuses the shared LineItemsEditor (side="sales"), PartyCombobox, and
 *     DocumentTotals preview.
 *   - Validation: at least one non-blank line, qty > 0 on every line, item
 *     required, customer required, next run date present, end date not
 *     before next run. Errors only show after the first submit.
 *   - Guarded by `useUnsavedChangesGuard` while dirty.
 */
export function RecurringTemplateDialog({
  open,
  onOpenChange,
  invoices,
  customers,
  items,
  onCustomerCreated,
  template,
  sourceInvoiceId,
  onSaved,
}: RecurringTemplateDialogProps) {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast
  const today = toDateInputValue(new Date())

  const [customerId, setCustomerId] = useState(template?.customerId ?? '')
  const [currencyCode, setCurrencyCode] = useState(template?.currencyCode ?? baseCurrency())
  const [lines, setLines] = useState<LineDraft[]>(() =>
    template ? linesFromServer(template.lines, items) : [emptyLine()]
  )
  const [pricesIncludeTax, setPricesIncludeTax] = useState(template?.pricesIncludeTax === true)
  const { taxCodes, defaults: taxDefaults } = useTaxCodes()
  const defaultTaxCodeId = defaultTaxCodeIdForSide(taxCodes, taxDefaults, 'sales')
  const defaultCodeRate = findTaxCode(taxCodes, defaultTaxCodeId)?.rate
  useEffect(() => {
    if (!defaultTaxCodeId) return
    setLines((prev) => {
      const next = applyDefaultTaxCode(prev, defaultTaxCodeId, defaultCodeRate)
      return next.every((l, i) => l === prev[i]) ? prev : next
    })
  }, [defaultTaxCodeId, defaultCodeRate])
  const [interval, setIntervalValue] = useState<Interval>(template?.interval ?? 'monthly')
  const [nextRunDate, setNextRunDate] = useState(
    template?.nextRunDate ?? addInterval(today, 'monthly')
  )
  const [endDate, setEndDate] = useState(template?.endDate ?? '')
  const [isActive, setIsActive] = useState<boolean>(template?.isActive ?? true)
  const [submitted, setSubmitted] = useState(false)
  const [busy, setBusy] = useState(false)

  // Prefill from source invoice (create-from-invoice path).
  useEffect(() => {
    if (!sourceInvoiceId || template) return
    let cancelled = false
    void window.api
      .getInvoice({ id: sourceInvoiceId })
      .then((res) => {
        if (cancelled || !res.ok) return
        setCustomerId(res.invoice.customerId)
        setCurrencyCode(res.invoice.currencyCode)
        setPricesIncludeTax(res.invoice.pricesIncludeTax === true)
        setLines(linesFromServer(res.lines, items))
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [sourceInvoiceId, items, template])

  const totals = useDocumentAmounts(lines, {
    side: 'sales',
    currency: currencyCode,
    pricesIncludeTax,
  })
  const lineErrors = useMemo(
    () =>
      validateLines(
        lines,
        {
          itemRequired: t('documents.error.itemRequired'),
          qtyPositive: t('documents.error.qtyPositive'),
          priceInvalid: t('documents.error.priceInvalid'),
          taxInvalid: t('documents.error.taxInvalid'),
        },
        { requireItem: true }
      ),
    [lines, t]
  )
  const hasLines = lines.some((l) => !isBlankLine(l))
  const customerError = !customerId ? t('sales.recurring.error.customer') : null
  const linesError = !hasLines ? t('sales.recurring.error.lines') : null
  const dateError = !nextRunDate ? t('sales.recurring.error.nextRun') : null
  const endError =
    endDate && nextRunDate && endDate < nextRunDate
      ? t('sales.recurring.error.endBeforeNext')
      : null
  const hasLineErrors = Object.keys(lineErrors).length > 0
  const errorCount =
    (customerError ? 1 : 0) +
    (linesError ? 1 : 0) +
    (dateError ? 1 : 0) +
    (endError ? 1 : 0) +
    (hasLineErrors ? 1 : 0)
  const show = (msg: string | null) => (submitted ? msg : null)

  const dirty = useMemo(() => {
    if (template) {
      const baselineLines = linesFromServer(template.lines, items)
      return (
        customerId !== template.customerId ||
        currencyCode !== template.currencyCode ||
        pricesIncludeTax !== (template.pricesIncludeTax === true) ||
        interval !== template.interval ||
        nextRunDate !== template.nextRunDate ||
        (endDate || null) !== template.endDate ||
        isActive !== template.isActive ||
        linesSignature(lines) !== linesSignature(baselineLines)
      )
    }
    return customerId !== '' || linesSignature(lines) !== linesSignature([emptyLine()])
  }, [
    template,
    customerId,
    currencyCode,
    pricesIncludeTax,
    interval,
    nextRunDate,
    endDate,
    isActive,
    lines,
    items,
  ])

  const guard = useUnsavedChangesGuard(dirty, t('sales.form.unsavedBody'))

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setSubmitted(true)
    if (errorCount > 0 || !hasLines) return
    const cleanedLines = lines
      .filter((l) => !isBlankLine(l) && l.itemId)
      .map((l) => ({
        itemId: l.itemId,
        qty: normalizeDecimal(l.qty) || '0',
        unitPrice: normalizeDecimal(l.unitPrice) || '0',
        taxRate: normalizeDecimal(l.taxRate) || '0',
        ...(l.taxCodeId ? { taxCodeId: l.taxCodeId } : {}),
      }))
    if (cleanedLines.length === 0) return
    setBusy(true)
    try {
      if (template) {
        const res = await window.api.updateRecurringInvoice({
          id: template.id,
          customerId,
          currencyCode,
          pricesIncludeTax,
          lines: cleanedLines,
          interval,
          nextRunDate,
          endDate: endDate || null,
          isActive,
        })
        if (!res.ok) {
          toast?.({
            title: t('sales.recurring.saveFailed'),
            description: plainError(res),
            variant: 'destructive',
          })
          return
        }
      } else {
        const res = await window.api.createRecurringInvoice({
          customerId,
          currencyCode,
          pricesIncludeTax,
          lines: cleanedLines,
          interval,
          nextRunDate,
          endDate: endDate || null,
          isActive,
        })
        if (!res.ok) {
          toast?.({
            title: t('sales.recurring.saveFailed'),
            description: plainError(res),
            variant: 'destructive',
          })
          return
        }
      }
      toast?.({ title: t('sales.recurring.saved') })
      guard.allowNextNavigation()
      onSaved()
    } catch (err) {
      toast?.({
        title: t('sales.recurring.saveFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setBusy(false)
    }
  }

  const close = () => {
    if (dirty && !busy) {
      guard.allowNextNavigation()
    }
    onOpenChange(false)
  }

  const invoiceOptions = useMemo(
    () =>
      invoices
        .filter((i) => i.status !== 'void')
        .map((i) => ({
          value: i.id,
          label: docNumberOf(i),
          description: `${i.customerName ?? ''} · ${f.money(i.total, i.currencyCode)}`,
        })),
    [invoices, f]
  )

  const title = template
    ? t('sales.recurring.editTitle')
    : sourceInvoiceId
      ? t('sales.recurring.new')
      : t('sales.recurring.new')

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && (o ? onOpenChange(true) : close())}>
      <DialogContent
        className="sm:max-w-3xl"
        data-testid="recurring-dialog"
        onInteractOutside={(e) => {
          if (busy) e.preventDefault()
        }}
      >
        <form onSubmit={(e) => void submit(e)} noValidate className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              {template
                ? (template.customerName ?? template.customerId)
                : t('sales.recurring.description')}
            </DialogDescription>
          </DialogHeader>

          {sourceInvoiceId && !template && (
            <Field
              label={t('sales.recurring.sourceInvoice')}
              hint={t('sales.recurring.createHint')}
            >
              {(p) => (
                <Combobox
                  id={p.id}
                  options={invoiceOptions}
                  value={sourceInvoiceId}
                  onChange={() => undefined}
                  disabled
                  testId="recurring-source-invoice"
                />
              )}
            </Field>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('sales.recurring.customer')} required error={show(customerError)}>
              {(p) => (
                <PartyCombobox
                  {...p}
                  kind="customer"
                  parties={customers}
                  value={customerId}
                  onChange={(id) => setCustomerId(id)}
                  onCreated={onCustomerCreated}
                  testId="recurring-customer"
                />
              )}
            </Field>
            <Field
              label={t('sales.recurring.currency')}
              required
              error={show(!currencyCode ? t('sales.recurring.error.currency') : null)}
            >
              {(p) => (
                <Select value={currencyCode} onValueChange={setCurrencyCode}>
                  <SelectTrigger id={p.id} data-testid="recurring-currency">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {currencyOptions(currencyCode).map((c) => (
                      <SelectItem key={c} value={c} data-testid={`recurring-currency-option-${c}`}>
                        {c}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
          </div>

          <Field
            label={t('sales.recurring.lines')}
            error={
              show(linesError) ??
              show(hasLineErrors ? t('sales.recurring.error.qty') : null) ??
              null
            }
          >
            <div data-testid="recurring-lines">
              <LineItemsEditor
                side="sales"
                items={items}
                lines={lines}
                onChange={setLines}
                showDescription={false}
                currency={currencyCode}
                pricesIncludeTax={pricesIncludeTax}
                errors={lineErrors}
                testIdPrefix="recurring-lines"
              />
            </div>
          </Field>

          <div className="grid gap-4 sm:grid-cols-3">
            <Field label={t('sales.recurring.interval')} required>
              {(p) => (
                <Select value={interval} onValueChange={(v) => setIntervalValue(v as Interval)}>
                  <SelectTrigger id={p.id} data-testid="recurring-interval">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="weekly" data-testid="recurring-interval-option-weekly">
                      {t('sales.recurring.every.weekly')}
                    </SelectItem>
                    <SelectItem value="monthly" data-testid="recurring-interval-option-monthly">
                      {t('sales.recurring.every.monthly')}
                    </SelectItem>
                  </SelectContent>
                </Select>
              )}
            </Field>
            <Field label={t('sales.recurring.nextRun')} required error={show(dateError)}>
              {(p) => (
                <Input
                  id={p.id}
                  type="date"
                  value={nextRunDate}
                  onChange={(e) => setNextRunDate(e.target.value)}
                  data-testid="recurring-next-run"
                />
              )}
            </Field>
            <Field label={t('sales.recurring.endDate')} error={show(endError)}>
              {(p) => (
                <Input
                  id={p.id}
                  type="date"
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  data-testid="recurring-end-date"
                />
              )}
            </Field>
          </div>

          <div className="flex items-center gap-2">
            <input
              id="recurring-active"
              type="checkbox"
              className="h-4 w-4 rounded border-input accent-primary"
              checked={isActive}
              onChange={(e) => setIsActive(e.target.checked)}
              data-testid="recurring-active"
            />
            <label htmlFor="recurring-active" className="text-sm">
              {t('sales.recurring.isActive')}
            </label>
          </div>

          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              role="switch"
              aria-checked={pricesIncludeTax}
              checked={pricesIncludeTax}
              onChange={(e) => setPricesIncludeTax(e.target.checked)}
              className="h-4 w-4 accent-primary"
              data-testid="recurring-prices-include-tax"
            />
            {t('documents.pricesIncludeTax')}
          </label>

          <DocumentTotals
            currency={currencyCode}
            subtotal={totals.subtotal}
            tax={totals.tax}
            total={totals.total}
            testId="recurring-totals"
          />

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={close}
              data-testid="recurring-cancel"
            >
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={busy} data-testid="recurring-save">
              {t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
