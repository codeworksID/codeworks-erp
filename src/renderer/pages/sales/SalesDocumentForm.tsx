/**
 * SalesDocumentForm — full-page create / edit form for quotes, orders and
 * invoices (drafts only for edit).
 *
 *   - Real <form>: Enter submits, Ctrl+S saves, "Simpan & Baru" saves and
 *     opens a fresh form (the parent remounts it → no state leaks).
 *   - Defaults: customer's currency, document date today, due date from
 *     the customer's payment terms (re-derived until edited by hand), 11%
 *     PPN on new lines, unit price from the item's sellPrice.
 *   - Prefill: edit (draft), from quote, from order (invoice links the SO /
 *     quote), duplicate. Picking an SO on the invoice form copies its lines.
 *   - Save stays enabled; on submit invalid fields show inline errors and a
 *     summary — never a silently disabled button.
 *   - Unsaved-changes guard while dirty (router + Cancel).
 */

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
  PartyCombobox,
  standardTaxRate,
  toDocumentLinePayload,
  toInvoiceLinePayload,
  useDocumentAmounts,
  useSaveShortcut,
  useTaxCodes,
  validateLines,
} from '@renderer/components/documents'
import {
  DocumentLotsSection,
  useDefaultWarehouseId,
} from '@renderer/components/documents/LotsDialog'
import { Button } from '@renderer/components/ui/button'
import { Card } from '@renderer/components/ui/card'
import { Combobox } from '@renderer/components/ui/combobox'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { LoadingText } from '@renderer/components/ui/skeleton'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { businessErrorMessage } from '@renderer/lib/businessErrors'
import { docNumberOf } from '@renderer/lib/documentModels'
import { dateInputToEpochSeconds, toDateInputValue, useFormatters } from '@renderer/lib/format'
import { parseRate, useFxQuote } from '@renderer/lib/fx'
import { plainError } from '@renderer/lib/plainError'
import { Field } from '@renderer/pages/shared/Field'
import { useUnsavedChangesGuard } from '@renderer/router'
import { baseCurrency } from '@renderer/state/Region'
import type { Customer, InventoryItem, SalesOrder } from '@shared/ipc'
import { ArrowLeft, Loader2, Save } from 'lucide-react'
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { dueDateFromTerms, salesErrorMessage } from './salesData'
import type { SalesDocKind, SalesFormRequest } from './salesIntent'

export interface SalesFormState {
  customerId: string
  currencyCode: string
  issueDate: string
  dueDate: string
  dueTouched: boolean
  salesOrderId: string
  salesQuoteId: string
  fxRate: string
  pricesIncludeTax: boolean
  lines: LineDraft[]
}

/** A fresh, empty form state (new objects every call). */
export function emptySalesFormState(now: Date = new Date()): SalesFormState {
  const issueDate = toDateInputValue(now)
  return {
    customerId: '',
    currencyCode: baseCurrency(),
    issueDate,
    dueDate: dueDateFromTerms(issueDate, null),
    dueTouched: false,
    salesOrderId: '',
    salesQuoteId: '',
    fxRate: '',
    pricesIncludeTax: false,
    lines: [createEmptyLine(standardTaxRate())],
  }
}

function signature(s: SalesFormState): string {
  return JSON.stringify([
    s.customerId,
    s.currencyCode,
    s.issueDate,
    s.dueDate,
    s.salesOrderId,
    s.fxRate,
    s.pricesIncludeTax,
    linesSignature(s.lines),
  ])
}

export interface SalesDocumentFormProps {
  request: SalesFormRequest
  customers: readonly Customer[]
  items: readonly InventoryItem[]
  onCustomerCreated: (c: Customer) => void
  onItemCreated: (i: InventoryItem) => void
  /** Orders for the invoice "Pesanan" picker. */
  orders: readonly SalesOrder[]
  onSaved: (kind: SalesDocKind, id: string, andNew: boolean) => void
  onCancel: () => void
}

export function SalesDocumentForm({
  request,
  customers,
  items,
  onCustomerCreated,
  onItemCreated,
  orders,
  onSaved,
  onCancel,
}: SalesDocumentFormProps) {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast
  const kind = request.kind
  const isInvoice = kind === 'invoice'
  const isEdit = Boolean(request.editId)

  const [state, setState] = useState<SalesFormState>(() => emptySalesFormState())
  const [baseline, setBaseline] = useState<string>(() => signature(emptySalesFormState()))
  const [loading, setLoading] = useState<boolean>(
    Boolean(request.editId || request.fromQuoteId || request.fromOrderId || request.duplicateId)
  )
  // The invoice of a delivery note stays with the note's order.
  const [fromDelivery, setFromDelivery] = useState(false)
  const [editNumber, setEditNumber] = useState<string>('')
  const [submitted, setSubmitted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [savedTotals, setSavedTotals] = useState<{
    subtotal: string
    tax: string | undefined
    total: string
  } | null>(null)
  const warehouseId = useDefaultWarehouseId()
  const loadInvoiceLotLines = useCallback(
    async (docId: string) => {
      const res = await window.api.getInvoice({ id: docId })
      if (!res.ok) return []
      return res.lines.map((l) => {
        const item = items.find((i) => i.id === l.itemId)
        return {
          lineId: l.id,
          itemId: l.itemId,
          label: `${item?.sku ?? ''} · ${item?.name ?? l.itemId}`,
          qty: l.qty,
        }
      })
    },
    [items]
  )
  const { taxCodes, defaults: taxDefaults } = useTaxCodes()
  const defaultSalesTaxCodeId = defaultTaxCodeIdForSide(taxCodes, taxDefaults, 'sales')
  const defaultSalesTaxRate = findTaxCode(taxCodes, defaultSalesTaxCodeId)?.rate
  useEffect(() => {
    if (!defaultSalesTaxCodeId) return
    setState((prev) => {
      const nextLines = applyDefaultTaxCode(prev.lines, defaultSalesTaxCodeId, defaultSalesTaxRate)
      if (nextLines.every((l, i) => l === prev.lines[i])) return prev
      return { ...prev, lines: nextLines }
    })
  }, [defaultSalesTaxCodeId, defaultSalesTaxRate])
  usePriceListPrices(state.customerId, state.currencyCode, state.lines, items, (key, price) =>
    setState((prev) => ({
      ...prev,
      lines: prev.lines.map((l) => (l.key === key ? { ...l, unitPrice: price } : l)),
    }))
  )
  const [confirmCancel, setConfirmCancel] = useState(false)
  const formRef = useRef<HTMLFormElement>(null)
  const andNewRef = useRef(false)
  const fx = useFxQuote(isInvoice ? state.currencyCode : state.currencyCode)

  const dirty = !loading && signature(state) !== baseline
  const guard = useUnsavedChangesGuard(dirty, t('sales.form.unsavedBody'))

  const customerById = useCallback((id: string) => customers.find((c) => c.id === id), [customers])

  // ── Prefill (edit / from quote / from order / duplicate) ────────────────
  // Prefill once per request (the parent remounts the form for a new one).
  // biome-ignore lint/correctness/useExhaustiveDependencies: run once per mount
  useEffect(() => {
    let cancelled = false
    const done = (next: SalesFormState, number = '') => {
      if (cancelled) return
      setState(next)
      setBaseline(isEdit ? signature(next) : signature(emptySalesFormState()))
      setEditNumber(number)
      setLoading(false)
    }
    const fail = (message: string) => {
      if (cancelled) return
      toast?.({ title: t('sales.form.loadFailed'), description: message, variant: 'destructive' })
      setLoading(false)
    }
    const base = emptySalesFormState()
    const run = async () => {
      try {
        const sourceId = request.editId ?? request.duplicateId
        if (sourceId) {
          if (kind === 'quote' || kind === 'order') {
            const res =
              kind === 'quote'
                ? await window.api.getQuote({ id: sourceId })
                : await window.api.getSalesOrder({ id: sourceId })
            if (!res.ok) return fail(businessErrorMessage(t, res))
            const doc = 'quote' in res ? res.quote : res.order
            return done(
              {
                ...base,
                customerId: doc.customerId,
                currencyCode: doc.currencyCode,
                pricesIncludeTax: doc.pricesIncludeTax === true,
                lines: withFallbackLine(linesFromServer(res.lines, items)),
              },
              docNumberOf(doc)
            )
          }
          const res = await window.api.getInvoice({ id: sourceId })
          if (!res.ok) return fail(businessErrorMessage(t, res))
          const inv = res.invoice
          const keepDates = Boolean(request.editId)
          if (!cancelled) setFromDelivery(keepDates && Boolean(inv.deliveryOrderId))
          const issueDate = keepDates
            ? toDateInputValue(inv.issuedAtUtc ?? inv.createdAt)
            : base.issueDate
          return done(
            {
              ...base,
              customerId: inv.customerId,
              currencyCode: inv.currencyCode,
              issueDate,
              dueDate: keepDates
                ? toDateInputValue(inv.dueAtUtc) ||
                  dueDateFromTerms(issueDate, customerById(inv.customerId)?.paymentTermsDays)
                : dueDateFromTerms(issueDate, customerById(inv.customerId)?.paymentTermsDays),
              dueTouched: keepDates,
              salesOrderId: keepDates ? (inv.salesOrderId ?? '') : '',
              salesQuoteId: keepDates ? (inv.salesQuoteId ?? '') : '',
              fxRate: keepDates && inv.currencyCode !== baseCurrency() ? inv.fxRateLocked : '',
              pricesIncludeTax: inv.pricesIncludeTax === true,
              lines: withFallbackLine(linesFromServer(res.lines, items)),
            },
            docNumberOf(inv)
          )
        }
        if (request.fromQuoteId) {
          const res = await window.api.getQuote({ id: request.fromQuoteId })
          if (!res.ok) return fail(businessErrorMessage(t, res))
          const terms = customerById(res.quote.customerId)?.paymentTermsDays
          return done({
            ...base,
            customerId: res.quote.customerId,
            currencyCode: res.quote.currencyCode,
            dueDate: dueDateFromTerms(base.issueDate, terms),
            salesQuoteId: isInvoice ? res.quote.id : '',
            pricesIncludeTax: res.quote.pricesIncludeTax === true,
            lines: withFallbackLine(linesFromServer(res.lines, items)),
          })
        }
        if (request.fromOrderId) {
          const res = await window.api.getSalesOrder({ id: request.fromOrderId })
          if (!res.ok) return fail(businessErrorMessage(t, res))
          const terms = customerById(res.order.customerId)?.paymentTermsDays
          return done({
            ...base,
            customerId: res.order.customerId,
            currencyCode: res.order.currencyCode,
            dueDate: dueDateFromTerms(base.issueDate, terms),
            salesOrderId: isInvoice ? res.order.id : '',
            pricesIncludeTax: res.order.pricesIncludeTax === true,
            lines: withFallbackLine(linesFromServer(res.openServiceLines ?? res.lines, items)),
          })
        }
        setLoading(false)
      } catch (err) {
        fail(plainError(err))
      }
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [])

  // ── Field updates (always immutable) ────────────────────────────────────
  const setField = <K extends keyof SalesFormState>(key: K, value: SalesFormState[K]) =>
    setState((prev) => ({ ...prev, [key]: value }))

  const onCustomerChange = (id: string, party: Customer | null) => {
    setState((prev) => {
      const next: SalesFormState = { ...prev, customerId: id }
      if (party) next.currencyCode = party.defaultCurrency || prev.currencyCode
      if (!prev.dueTouched) next.dueDate = dueDateFromTerms(prev.issueDate, party?.paymentTermsDays)
      const so = orders.find((o) => o.id === prev.salesOrderId)
      if (so && so.customerId !== id) next.salesOrderId = ''
      return next
    })
  }

  const onIssueDateChange = (value: string) => {
    setState((prev) => ({
      ...prev,
      issueDate: value,
      dueDate: prev.dueTouched
        ? prev.dueDate
        : dueDateFromTerms(value, customerById(prev.customerId)?.paymentTermsDays),
    }))
  }

  const onOrderPick = async (orderId: string) => {
    if (!orderId) {
      setField('salesOrderId', '')
      return
    }
    try {
      const res = await window.api.getSalesOrder({ id: orderId })
      if (!res.ok) {
        toast?.({
          title: t('error.generic'),
          description: businessErrorMessage(t, res),
          variant: 'destructive',
        })
        return
      }
      const terms = customerById(res.order.customerId)?.paymentTermsDays
      setState((prev) => ({
        ...prev,
        salesOrderId: orderId,
        customerId: res.order.customerId,
        currencyCode: res.order.currencyCode,
        pricesIncludeTax: res.order.pricesIncludeTax === true,
        dueDate: prev.dueTouched ? prev.dueDate : dueDateFromTerms(prev.issueDate, terms),
        lines: withFallbackLine(linesFromServer(res.openServiceLines ?? res.lines, items)),
      }))
      toast?.({ title: t('sales.form.linesFromOrder', { number: docNumberOf(res.order) }) })
    } catch (err) {
      toast?.({
        title: t('error.generic'),
        description: plainError(err),
        variant: 'destructive',
      })
    }
  }

  // ── Validation ──────────────────────────────────────────────────────────
  const lineErrors = useMemo(
    () =>
      validateLines(
        state.lines,
        {
          itemRequired: t('documents.error.itemRequired'),
          qtyPositive: t('documents.error.qtyPositive'),
          priceInvalid: t('documents.error.priceInvalid'),
          taxInvalid: t('documents.error.taxInvalid'),
        },
        { requireItem: isInvoice }
      ),
    [state.lines, isInvoice, t]
  )
  const hasLines = state.lines.some((l) => !isBlankLine(l))
  const customerError = !state.customerId ? t('sales.form.error.customer') : null
  const linesError = !hasLines ? t('sales.form.error.lines') : null
  const dueError =
    isInvoice && state.dueDate && state.issueDate && state.dueDate < state.issueDate
      ? t('sales.form.error.dueBeforeIssue')
      : isInvoice && !state.issueDate
        ? t('sales.form.error.issueDate')
        : null
  const fxError =
    isInvoice &&
    state.currencyCode !== baseCurrency() &&
    state.fxRate.trim() &&
    !parseRate(state.fxRate)
      ? t('sales.form.error.fxRate')
      : null
  const errorCount =
    (customerError ? 1 : 0) +
    (linesError ? 1 : 0) +
    (dueError ? 1 : 0) +
    (fxError ? 1 : 0) +
    Object.keys(lineErrors).length
  const show = (msg: string | null) => (submitted ? msg : null)

  // ── Save ────────────────────────────────────────────────────────────────
  const save = async (andNew: boolean) => {
    setSubmitted(true)
    if (errorCount > 0) return
    setBusy(true)
    try {
      let savedId: string | null = null
      let savedDocTotals: { subtotal: string; tax: string | undefined; total: string } | null = null
      let fail: { code?: string; message?: string } | null = null
      if (kind === 'quote' || kind === 'order') {
        const lines = toDocumentLinePayload(state.lines)
        if (request.editId) {
          const req = {
            id: request.editId,
            customerId: state.customerId,
            currencyCode: state.currencyCode,
            pricesIncludeTax: state.pricesIncludeTax,
            lines,
          }
          if (kind === 'quote') {
            const res = await window.api.updateQuote(req)
            if (res.ok) {
              savedId = request.editId
              savedDocTotals = {
                subtotal: res.quote.subtotal,
                tax: res.quote.taxAmount,
                total: res.quote.total,
              }
            } else fail = res
          } else {
            const res = await window.api.updateSalesOrder(req)
            if (res.ok) {
              savedId = request.editId
              savedDocTotals = {
                subtotal: res.order.subtotal,
                tax: res.order.taxAmount,
                total: res.order.total,
              }
            } else fail = res
          }
        } else {
          const req = {
            customerId: state.customerId,
            currencyCode: state.currencyCode,
            pricesIncludeTax: state.pricesIncludeTax,
            lines,
          }
          if (kind === 'quote') {
            const res = await window.api.createQuote(req)
            if (res.ok) {
              savedId = res.quote.id
              savedDocTotals = {
                subtotal: res.quote.subtotal,
                tax: res.quote.taxAmount,
                total: res.quote.total,
              }
            } else fail = res
          } else {
            const res = await window.api.createOrder(req)
            if (res.ok) {
              savedId = res.order.id
              savedDocTotals = {
                subtotal: res.order.subtotal,
                tax: res.order.taxAmount,
                total: res.order.total,
              }
              // Converting an accepted quote into an order closes the quote.
              if (request.fromQuoteId) {
                await window.api
                  .updateQuoteStatus({ id: request.fromQuoteId, status: 'invoiced' })
                  .catch(() => undefined)
              }
            } else fail = res
          }
        }
      } else {
        const issuedAtUtc = dateInputToEpochSeconds(state.issueDate) ?? undefined
        const dueAtUtc = dateInputToEpochSeconds(state.dueDate) ?? undefined
        const rate = state.currencyCode !== baseCurrency() ? parseRate(state.fxRate) : null
        const lines = toInvoiceLinePayload(state.lines)
        if (request.editId) {
          const res = await window.api.updateInvoice({
            invoiceId: request.editId,
            customerId: state.customerId,
            currencyCode: state.currencyCode,
            salesOrderId: state.salesOrderId || null,
            pricesIncludeTax: state.pricesIncludeTax,
            lines,
            ...(issuedAtUtc !== undefined ? { issuedAtUtc } : {}),
            ...(dueAtUtc !== undefined ? { dueAtUtc } : {}),
            ...(rate ? { fxRateLocked: rate } : {}),
          })
          if (res.ok) {
            savedId = request.editId
            savedDocTotals = {
              subtotal: res.invoice.subtotal,
              tax: res.invoice.taxAmount,
              total: res.invoice.total,
            }
          } else fail = res
        } else {
          const res = await window.api.createInvoice({
            customerId: state.customerId,
            currencyCode: state.currencyCode,
            pricesIncludeTax: state.pricesIncludeTax,
            lines,
            ...(state.salesOrderId ? { salesOrderId: state.salesOrderId } : {}),
            ...(state.salesQuoteId ? { salesQuoteId: state.salesQuoteId } : {}),
            ...(issuedAtUtc !== undefined ? { issuedAtUtc } : {}),
            ...(dueAtUtc !== undefined ? { dueAtUtc } : {}),
            ...(rate ? { fxRateLocked: rate } : {}),
          })
          if (res.ok) {
            savedId = res.invoice.id
            savedDocTotals = {
              subtotal: res.invoice.subtotal,
              tax: res.invoice.taxAmount,
              total: res.invoice.total,
            }
          } else fail = res
        }
      }
      if (!savedId) {
        toast?.({
          title: t('sales.form.saveFailed'),
          description: salesErrorMessage(t, fail ?? {}),
          variant: 'destructive',
        })
        return
      }
      if (savedDocTotals) setSavedTotals(savedDocTotals)
      toast?.({ title: t(`sales.form.saved.${kind}`) })
      guard.allowNextNavigation()
      setBaseline(signature(state))
      onSaved(kind, savedId, andNew)
    } catch (err) {
      toast?.({
        title: t('sales.form.saveFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setBusy(false)
    }
  }

  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    const andNew = andNewRef.current
    andNewRef.current = false
    if (!busy) void save(andNew)
  }

  const requestSubmit = (andNew: boolean) => {
    andNewRef.current = andNew
    const form = formRef.current
    if (!form) return
    if (typeof form.requestSubmit === 'function') form.requestSubmit()
    else form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }))
  }

  useSaveShortcut(() => requestSubmit(false), !busy && !loading)

  const cancel = () => {
    if (dirty) setConfirmCancel(true)
    else onCancel()
  }

  // ── Derived view data ───────────────────────────────────────────────────
  const amounts = useDocumentAmounts(state.lines, {
    side: 'sales',
    currency: state.currencyCode,
    pricesIncludeTax: state.pricesIncludeTax,
  })
  const totals = savedTotals ?? amounts
  const currencies = useMemo(() => currencyOptions(state.currencyCode), [state.currencyCode])
  const orderOptions = useMemo(
    () =>
      orders
        .filter(
          (o) =>
            o.id === state.salesOrderId ||
            // An order with delivery notes is invoiced from those, but for its services.
            (o.status === 'confirmed' &&
              (!o.progress || o.progress === 'services_left') &&
              (!state.customerId || o.customerId === state.customerId))
        )
        .map((o) => ({
          value: o.id,
          label: docNumberOf(o),
          description: `${o.customerName ?? ''} · ${f.money(o.total, o.currencyCode)}`,
        })),
    [orders, state.salesOrderId, state.customerId, f]
  )
  const enteredRate = parseRate(state.fxRate)
  const title = isEdit
    ? t(`sales.form.edit.${kind}`, { number: editNumber })
    : t(`sales.form.new.${kind}`)

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-testid="sales-form">
      <form
        ref={formRef}
        onSubmit={onSubmit}
        noValidate
        className="flex w-full flex-col gap-5 p-6"
        aria-busy={busy || loading}
      >
        <header className="flex flex-wrap items-center justify-between gap-3 border-b pb-4">
          <div className="flex min-w-0 items-center gap-3">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={cancel}
              aria-label={t('common.back')}
              data-testid="sales-form-back"
            >
              <ArrowLeft className="h-4 w-4" />
            </Button>
            <div className="min-w-0">
              <h1
                className="truncate text-xl font-semibold tracking-tight"
                data-testid="sales-form-title"
              >
                {title}
              </h1>
              <p className="text-xs text-muted-foreground">{t('sales.form.shortcutHint')}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={cancel}
              disabled={busy}
              data-testid="sales-form-cancel"
            >
              {t('common.cancel')}
            </Button>
            {!isEdit && (
              <Button
                type="button"
                variant="outline"
                onClick={() => requestSubmit(true)}
                disabled={busy || loading}
                data-testid="sales-form-save-new"
              >
                {t('sales.form.saveAndNew')}
              </Button>
            )}
            <Button
              type="submit"
              disabled={busy || loading}
              className="gap-1.5"
              data-testid="sales-form-save"
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              {t('common.save')}
            </Button>
          </div>
        </header>

        {submitted && errorCount > 0 && (
          <div
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-2 text-sm text-destructive"
            data-testid="sales-form-errors"
          >
            {t('sales.form.fixErrors', { count: errorCount })}
          </div>
        )}

        {loading ? (
          <Card
            className="p-8 text-center text-sm text-muted-foreground"
            data-testid="sales-form-loading"
          >
            <LoadingText />
          </Card>
        ) : (
          <>
            <Card className="grid grid-cols-1 gap-4 p-5 sm:grid-cols-2 lg:grid-cols-4">
              <Field
                label={t('documents.customer')}
                required
                error={show(customerError)}
                className="sm:col-span-2"
              >
                {(p) => (
                  <PartyCombobox
                    {...p}
                    kind="customer"
                    parties={customers}
                    value={state.customerId}
                    onChange={(id, party) =>
                      onCustomerChange(id, (party as Customer | null) ?? null)
                    }
                    onCreated={(c) => onCustomerCreated(c as Customer)}
                    testId="sales-form-customer"
                  />
                )}
              </Field>
              <Field label={t('sales.form.currency')}>
                {(p) => (
                  <Select
                    value={state.currencyCode}
                    onValueChange={(v) => setField('currencyCode', v)}
                  >
                    <SelectTrigger id={p.id} data-testid="sales-form-currency">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {currencies.map((c) => (
                        <SelectItem
                          key={c}
                          value={c}
                          data-testid={`sales-form-currency-option-${c}`}
                        >
                          {c}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>
              <Field label={t('documents.pricesIncludeTax')}>
                <label className="flex h-9 items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    role="switch"
                    aria-checked={state.pricesIncludeTax}
                    checked={state.pricesIncludeTax}
                    onChange={(e) => setField('pricesIncludeTax', e.target.checked)}
                    aria-label={t('documents.pricesIncludeTax')}
                    data-testid="sales-form-prices-include-tax"
                  />
                </label>
              </Field>
              {isInvoice && (
                <Field label={t('sales.form.order')} hint={t('sales.form.orderHint')}>
                  {(p) => (
                    <Combobox
                      id={p.id}
                      options={orderOptions}
                      value={state.salesOrderId}
                      onChange={(v) => void onOrderPick(v)}
                      placeholder={t('sales.form.orderPlaceholder')}
                      emptyText={t('sales.form.noOrders')}
                      clearable={!fromDelivery}
                      disabled={fromDelivery}
                      testId="sales-form-order"
                    />
                  )}
                </Field>
              )}
              {isInvoice && (
                <Field label={t('sales.form.issueDate')} required>
                  <Input
                    type="date"
                    value={state.issueDate}
                    onChange={(e) => onIssueDateChange(e.target.value)}
                    data-testid="sales-form-issue-date"
                  />
                </Field>
              )}
              {isInvoice && (
                <Field
                  label={t('sales.form.dueDate')}
                  error={show(dueError)}
                  hint={t('sales.form.dueHint', {
                    days: customerById(state.customerId)?.paymentTermsDays ?? 30,
                  })}
                >
                  <Input
                    type="date"
                    value={state.dueDate}
                    onChange={(e) =>
                      setState((prev) => ({ ...prev, dueDate: e.target.value, dueTouched: true }))
                    }
                    data-testid="sales-form-due-date"
                  />
                </Field>
              )}
              {isInvoice && state.currencyCode !== baseCurrency() && (
                <Field
                  label={t('fx.rateField', { currency: state.currencyCode })}
                  error={show(fxError)}
                  hint={
                    fx.rate
                      ? t('fx.currentRateHint', { rate: f.money(fx.rate, baseCurrency()) })
                      : t('fx.rateFieldHint')
                  }
                >
                  <Input
                    inputMode="decimal"
                    value={state.fxRate}
                    onChange={(e) => setField('fxRate', e.target.value)}
                    placeholder={fx.rate ? f.money(fx.rate, baseCurrency()) : ''}
                    data-testid="sales-form-fx-rate"
                  />
                </Field>
              )}
            </Card>

            <Card className="flex flex-col gap-3 p-5">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold">{t('sales.form.lines')}</h2>
                {show(linesError) && (
                  <p role="alert" className="text-xs text-destructive">
                    {linesError}
                  </p>
                )}
              </div>
              <LineItemsEditor
                lines={state.lines}
                onChange={(lines) => setState((prev) => ({ ...prev, lines }))}
                items={items}
                onItemCreated={onItemCreated}
                side="sales"
                currency={state.currencyCode}
                pricesIncludeTax={state.pricesIncludeTax}
                showDescription={!isInvoice}
                errors={submitted ? lineErrors : undefined}
                testIdPrefix="sales-form"
              />
              {isInvoice && request.editId && (
                <DocumentLotsSection
                  docType="sales_invoice"
                  docId={request.editId ?? null}
                  warehouseId={warehouseId}
                  direction="out"
                  loadLines={loadInvoiceLotLines}
                  testId="invoice-form-lots"
                />
              )}
              <div className="flex justify-end border-t pt-4">
                <DocumentTotals
                  className="w-full sm:w-96"
                  currency={state.currencyCode}
                  subtotal={totals.subtotal}
                  tax={totals.tax}
                  total={totals.total}
                  testId="sales-form-totals"
                  fx={
                    state.currencyCode !== baseCurrency()
                      ? {
                          currency: state.currencyCode,
                          rate: isInvoice && enteredRate ? enteredRate : fx.rate,
                          rateSource: isInvoice && enteredRate ? 'entered' : 'current',
                          rateAsOfUtc: fx.asOfUtc,
                          amounts: [
                            { label: t('documents.tax'), amount: totals.tax },
                            { label: t('documents.total'), amount: totals.total },
                          ],
                          testId: 'sales-form-fx-summary',
                        }
                      : undefined
                  }
                />
              </div>
              {!isInvoice && state.currencyCode !== baseCurrency() && (
                <p className="text-right text-[0.6875rem] text-muted-foreground">
                  {t('fx.indicative')}
                </p>
              )}
            </Card>
          </>
        )}
      </form>
      <ConfirmDialog
        open={confirmCancel}
        onOpenChange={setConfirmCancel}
        title={t('ui.unsaved.title')}
        description={t('sales.form.unsavedBody')}
        confirmLabel={t('ui.unsaved.discard')}
        cancelLabel={t('ui.unsaved.stay')}
        variant="destructive"
        testId="sales-form-discard"
        onConfirm={() => {
          setConfirmCancel(false)
          onCancel()
        }}
      />
    </div>
  )
}

function withFallbackLine(lines: LineDraft[]): LineDraft[] {
  return lines.length > 0 ? lines : [createEmptyLine(standardTaxRate())]
}

/**
 * A customer on a price list gets the list price (by quantity) when
 * an item is picked or its quantity changes — unless the price on the line
 * was typed by hand (it no longer matches the normal or last list price).
 */
function usePriceListPrices(
  customerId: string,
  currencyCode: string,
  lines: readonly { key: string; itemId: string; qty: string; unitPrice: string }[],
  items: readonly InventoryItem[],
  setPrice: (key: string, price: string) => void
): void {
  const quoted = useRef(new Map<string, { sig: string; price: string }>())
  const setPriceRef = useRef(setPrice)
  setPriceRef.current = setPrice
  useEffect(() => {
    if (!customerId || currencyCode !== baseCurrency()) return
    if (typeof window.api?.call !== 'function') return
    const sellPrice = new Map(items.map((i) => [i.id, i.sellPrice]))
    for (const l of lines) {
      if (!l.itemId) continue
      const sig = `${customerId}|${l.itemId}|${l.qty}`
      const last = quoted.current.get(l.key)
      if (last?.sig === sig) continue
      const untouched =
        l.unitPrice === '' ||
        Number(l.unitPrice) === Number(sellPrice.get(l.itemId) ?? Number.NaN) ||
        (last !== undefined && Number(l.unitPrice) === Number(last.price))
      quoted.current.set(l.key, { sig, price: last?.price ?? l.unitPrice })
      if (!untouched || !(Number(l.qty) > 0)) continue
      void window.api
        .call('pricing:quote', { customerId, lines: [{ itemId: l.itemId, qty: l.qty }] })
        .then((res) => {
          const q = res.ok ? res.prices[0] : undefined
          if (q?.source !== 'priceList') return
          quoted.current.set(l.key, { sig, price: q.price })
          setPriceRef.current(l.key, String(Number(q.price)))
        })
        .catch(() => undefined)
    }
  }, [customerId, currencyCode, lines, items])
}
