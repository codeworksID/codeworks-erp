/**
 * CreditNoteForm — Nota Kredit / Retur Penjualan (draft).
 *
 *   - From an invoice: lines come from `sales:getReturnableLines` (item,
 *     price and PPN copied; qty defaults to the still-returnable qty and
 *     may not exceed it).
 *   - Standalone: pick a customer and enter free lines (price required).
 *   - "Kembalikan ke stok" applies to every line that has an item.
 */

import {
  applyDefaultTaxCode,
  createEmptyLine,
  DocumentTotals,
  defaultTaxCodeIdForSide,
  findTaxCode,
  isBlankLine,
  type LineDraft,
  type LineErrors,
  LineItemsEditor,
  linesSignature,
  newLineKey,
  normalizeDecimal,
  PartyCombobox,
  standardTaxRate,
  useDocumentAmounts,
  useSaveShortcut,
  useTaxCodes,
  validateLines,
} from '@renderer/components/documents'
import { Button } from '@renderer/components/ui/button'
import { Card } from '@renderer/components/ui/card'
import { Combobox } from '@renderer/components/ui/combobox'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { Input } from '@renderer/components/ui/input'
import { LoadingText } from '@renderer/components/ui/skeleton'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { businessErrorMessage } from '@renderer/lib/businessErrors'
import { docNumberOf } from '@renderer/lib/documentModels'
import {
  dateInputToEpochSeconds,
  toDateInputValue,
  toDecimalSafe,
  useFormatters,
} from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { Field } from '@renderer/pages/shared/Field'
import { useUnsavedChangesGuard } from '@renderer/router'
import { baseCurrency } from '@renderer/state/Region'
import type { Customer, InventoryItem, SalesInvoice } from '@shared/ipc'
import { ArrowLeft, Loader2, Save } from 'lucide-react'
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react'

export interface CreditNoteFormProps {
  /** Preselected invoice (from the invoice detail page). */
  invoiceId?: string | undefined
  invoices: readonly SalesInvoice[]
  customers: readonly Customer[]
  items: readonly InventoryItem[]
  onCustomerCreated: (c: Customer) => void
  onItemCreated: (i: InventoryItem) => void
  onSaved: (creditNoteId: string) => void
  onCancel: () => void
}

export function CreditNoteForm({
  invoiceId: initialInvoiceId,
  invoices,
  customers,
  items,
  onCustomerCreated,
  onItemCreated,
  onSaved,
  onCancel,
}: CreditNoteFormProps) {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast
  const [invoiceId, setInvoiceId] = useState(initialInvoiceId ?? '')
  const [customerId, setCustomerId] = useState('')
  const [currencyCode, setCurrencyCode] = useState(baseCurrency())
  const [issueDate, setIssueDate] = useState(() => toDateInputValue(new Date()))
  const [reason, setReason] = useState('')
  const [restock, setRestock] = useState(true)
  const [lines, setLines] = useState<LineDraft[]>(() => [createEmptyLine(standardTaxRate())])
  const [pricesIncludeTax, setPricesIncludeTax] = useState(false)
  const [savedTotals, setSavedTotals] = useState<{
    subtotal: string
    tax: string | undefined
    total: string
  } | null>(null)
  const [maxQty, setMaxQty] = useState<Record<string, string>>({})
  const [loadingLines, setLoadingLines] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirmCancel, setConfirmCancel] = useState(false)
  const formRef = useRef<HTMLFormElement>(null)
  const { taxCodes, defaults: taxDefaults } = useTaxCodes()
  const defaultSalesTaxCodeId = defaultTaxCodeIdForSide(taxCodes, taxDefaults, 'sales')
  const defaultSalesTaxRate = findTaxCode(taxCodes, defaultSalesTaxCodeId)?.rate

  useEffect(() => {
    if (!defaultSalesTaxCodeId) return
    setLines((prev) => {
      const next = applyDefaultTaxCode(prev, defaultSalesTaxCodeId, defaultSalesTaxRate)
      return next.every((l, i) => l === prev[i]) ? prev : next
    })
  }, [defaultSalesTaxCodeId, defaultSalesTaxRate])

  const sig = JSON.stringify([
    invoiceId,
    invoiceId ? '' : customerId,
    reason,
    invoiceId ? '' : pricesIncludeTax,
    linesSignature(lines),
  ])
  const [baseline, setBaseline] = useState(sig)
  const dirty = sig !== baseline && !loadingLines
  const guard = useUnsavedChangesGuard(dirty, t('sales.form.unsavedBody'))

  // Latest values for the loader without re-running it (a list refresh must
  // never reset lines the user already edited).
  const ctx = useRef({ items, t, toast })
  ctx.current = { items, t, toast }

  // Customer + currency follow the chosen invoice (also once the list arrives).
  const selectedInvoice = invoices.find((i) => i.id === invoiceId)
  useEffect(() => {
    if (!selectedInvoice) return
    setCustomerId(selectedInvoice.customerId)
    setCurrencyCode(selectedInvoice.currencyCode)
    setPricesIncludeTax(selectedInvoice.pricesIncludeTax === true)
  }, [selectedInvoice])

  // Load returnable lines whenever the invoice changes.
  useEffect(() => {
    if (!invoiceId) {
      setMaxQty({})
      return
    }
    let cancelled = false
    const { items, t, toast } = ctx.current
    setLoadingLines(true)
    window.api
      .getInvoiceReturnableLines({ invoiceId })
      .then((res) => {
        if (cancelled) return
        if (!res.ok) {
          toast?.({
            title: t('error.generic'),
            description: businessErrorMessage(t, res),
            variant: 'destructive',
          })
          return
        }
        const returnable = res.lines.filter((l) => toDecimalSafe(l.returnableQty).gt(0))
        const next = returnable.map<LineDraft>((l) => ({
          key: newLineKey(),
          itemId: l.itemId,
          description: l.itemName ?? items.find((i) => i.id === l.itemId)?.name ?? l.itemId,
          qty: normalizeDecimal(l.returnableQty),
          unitPrice: normalizeDecimal(l.unitPrice),
          taxRate: normalizeDecimal(l.taxRate) || '0',
          taxCodeId: 'taxCodeId' in l && typeof l.taxCodeId === 'string' ? l.taxCodeId : '',
        }))
        setMaxQty(Object.fromEntries(returnable.map((l) => [l.itemId, l.returnableQty])))
        setLines(next)
        setBaseline(JSON.stringify([invoiceId, '', '', '', linesSignature(next)]))
        if (next.length === 0) {
          toast?.({ title: t('sales.creditNote.nothingReturnable'), variant: 'destructive' })
        }
      })
      .catch((err: unknown) => {
        if (!cancelled)
          toast?.({
            title: t('error.generic'),
            description: plainError(err),
            variant: 'destructive',
          })
      })
      .finally(() => {
        if (!cancelled) setLoadingLines(false)
      })
    return () => {
      cancelled = true
    }
  }, [invoiceId])

  const fromInvoice = Boolean(invoiceId)

  const lineErrors = useMemo(() => {
    const base = validateLines(lines, {
      itemRequired: t('documents.error.itemRequired'),
      qtyPositive: t('documents.error.qtyPositive'),
      priceInvalid: t('documents.error.priceInvalid'),
      taxInvalid: t('documents.error.taxInvalid'),
    })
    const out: Record<string, LineErrors> = { ...base }
    for (const l of lines) {
      if (isBlankLine(l)) continue
      const max = l.itemId ? maxQty[l.itemId] : undefined
      if (fromInvoice && max !== undefined && toDecimalSafe(l.qty).gt(toDecimalSafe(max))) {
        out[l.key] = { ...out[l.key], qty: t('sales.creditNote.qtyExceeds', { qty: f.qty(max) }) }
      }
      if (!fromInvoice && l.unitPrice.trim() === '') {
        out[l.key] = { ...out[l.key], unitPrice: t('sales.creditNote.priceRequired') }
      }
    }
    return out
  }, [lines, maxQty, fromInvoice, t, f])

  const hasLines = lines.some((l) => !isBlankLine(l))
  const customerError = !fromInvoice && !customerId ? t('sales.form.error.customer') : null
  const linesError = !hasLines ? t('sales.form.error.lines') : null
  const errorCount = (customerError ? 1 : 0) + (linesError ? 1 : 0) + Object.keys(lineErrors).length

  const save = async () => {
    setSubmitted(true)
    if (errorCount > 0) return
    setBusy(true)
    try {
      const issuedAtUtc = dateInputToEpochSeconds(issueDate) ?? undefined
      const payloadLines = lines
        .filter((l) => !isBlankLine(l))
        .map((l) => ({
          ...(l.itemId ? { itemId: l.itemId, restock } : {}),
          ...(l.description.trim() ? { description: l.description.trim() } : {}),
          qty: l.qty.trim(),
          ...(fromInvoice ? {} : { unitPrice: l.unitPrice.trim() || '0' }),
          taxRate: l.taxRate.trim() || '0',
          ...(l.taxCodeId ? { taxCodeId: l.taxCodeId } : {}),
        }))
      const res = await window.api.createCreditNote({
        ...(fromInvoice ? { invoiceId } : { customerId, currencyCode }),
        ...(issuedAtUtc !== undefined ? { issuedAtUtc } : {}),
        ...(reason.trim() ? { reason: reason.trim() } : {}),
        pricesIncludeTax,
        lines: payloadLines,
      })
      if (!res.ok) {
        toast?.({
          title: t('sales.form.saveFailed'),
          description:
            res.code === 'SALES_RETURN_QTY_EXCEEDED'
              ? t('sales.creditNote.returnExceeded')
              : businessErrorMessage(t, res),
          variant: 'destructive',
        })
        return
      }
      setSavedTotals({
        subtotal: res.creditNote.subtotal,
        tax: res.creditNote.taxAmount,
        total: res.creditNote.total,
      })
      toast?.({ title: t('sales.creditNote.saved') })
      guard.allowNextNavigation()
      setBaseline(sig)
      onSaved(res.creditNote.id)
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
    if (!busy) void save()
  }

  useSaveShortcut(() => formRef.current?.requestSubmit?.(), !busy)

  const invoiceOptions = useMemo(
    () =>
      invoices
        .filter((i) => i.status === 'posted' || i.status === 'paid')
        .map((i) => ({
          value: i.id,
          label: docNumberOf(i),
          description: `${i.customerName ?? ''} · ${f.money(i.total, i.currencyCode)}`,
        })),
    [invoices, f]
  )
  const amounts = useDocumentAmounts(lines, {
    side: 'sales',
    currency: currencyCode,
    pricesIncludeTax,
  })
  const totals = savedTotals ?? amounts
  const cancel = () => (dirty ? setConfirmCancel(true) : onCancel())

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-testid="credit-note-form">
      <form ref={formRef} onSubmit={onSubmit} noValidate className="flex w-full flex-col gap-5 p-6">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b pb-4">
          <div className="flex items-center gap-3">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={cancel}
              aria-label={t('common.back')}
            >
              <ArrowLeft className="h-4 w-4" />
            </Button>
            <div>
              <h1 className="text-xl font-semibold tracking-tight">{t('sales.creditNote.new')}</h1>
              <p className="text-xs text-muted-foreground">{t('sales.creditNote.newHint')}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" onClick={cancel} disabled={busy}>
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              disabled={busy || loadingLines}
              className="gap-1.5"
              data-testid="credit-note-save"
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
            data-testid="credit-note-errors"
          >
            {t('sales.form.fixErrors', { count: errorCount })}
          </div>
        )}

        <Card className="grid grid-cols-1 gap-4 p-5 sm:grid-cols-2 lg:grid-cols-4">
          <Field label={t('sales.creditNote.invoice')} hint={t('sales.creditNote.invoiceHint')}>
            {(p) => (
              <Combobox
                id={p.id}
                options={invoiceOptions}
                value={invoiceId}
                onChange={(v) => {
                  setInvoiceId(v)
                  if (!v) {
                    setLines([createEmptyLine(standardTaxRate())])
                    setPricesIncludeTax(false)
                  }
                }}
                placeholder={t('sales.creditNote.noInvoice')}
                clearable
                testId="credit-note-invoice"
              />
            )}
          </Field>
          <Field label={t('documents.customer')} required error={submitted ? customerError : null}>
            {(p) => (
              <PartyCombobox
                {...p}
                kind="customer"
                parties={customers}
                value={customerId}
                disabled={fromInvoice}
                onChange={(id, party) => {
                  setCustomerId(id)
                  if (party) setCurrencyCode(party.defaultCurrency || baseCurrency())
                }}
                onCreated={(c) => onCustomerCreated(c as Customer)}
                testId="credit-note-customer"
              />
            )}
          </Field>
          <Field label={t('sales.form.issueDate')}>
            <Input
              type="date"
              value={issueDate}
              onChange={(e) => setIssueDate(e.target.value)}
              data-testid="credit-note-date"
            />
          </Field>
          <Field label={t('sales.form.currency')}>
            <Input
              value={currencyCode}
              readOnly
              className="bg-muted/40"
              data-testid="credit-note-currency"
            />
          </Field>
          <Field label={t('sales.creditNote.reason')} className="sm:col-span-2 lg:col-span-3">
            <Input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={t('sales.creditNote.reasonPlaceholder')}
              maxLength={500}
              data-testid="credit-note-reason"
            />
          </Field>
          <label className="flex items-center gap-2 self-end pb-2 text-sm">
            <input
              type="checkbox"
              checked={restock}
              onChange={(e) => setRestock(e.target.checked)}
              className="h-4 w-4 accent-primary"
              data-testid="credit-note-restock"
            />
            {t('sales.creditNote.restock')}
          </label>
          <label className="flex items-center gap-2 self-end pb-2 text-sm">
            <input
              type="checkbox"
              role="switch"
              aria-checked={pricesIncludeTax}
              checked={pricesIncludeTax}
              disabled={fromInvoice}
              onChange={(e) => setPricesIncludeTax(e.target.checked)}
              className="h-4 w-4 accent-primary"
              data-testid="credit-note-prices-include-tax"
            />
            {t('documents.pricesIncludeTax')}
            {fromInvoice && (
              <span className="text-xs text-muted-foreground">
                {t('sales.creditNote.taxFromInvoice')}
              </span>
            )}
          </label>
        </Card>

        <Card className="flex flex-col gap-3 p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold">{t('sales.form.lines')}</h2>
            {submitted && linesError && (
              <p role="alert" className="text-xs text-destructive">
                {linesError}
              </p>
            )}
          </div>
          {loadingLines ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              <LoadingText />
            </p>
          ) : (
            <LineItemsEditor
              lines={lines}
              onChange={setLines}
              items={items}
              onItemCreated={onItemCreated}
              side="sales"
              currency={currencyCode}
              pricesIncludeTax={pricesIncludeTax}
              showDescription={!fromInvoice}
              lockItems={fromInvoice}
              allowAdd={!fromInvoice}
              maxQtyByItem={fromInvoice ? maxQty : undefined}
              errors={submitted ? lineErrors : undefined}
              testIdPrefix="credit-note"
            />
          )}
          <div className="flex justify-end border-t pt-4">
            <DocumentTotals
              className="w-full sm:w-96"
              currency={currencyCode}
              subtotal={totals.subtotal}
              tax={totals.tax}
              total={totals.total}
              testId="credit-note-totals"
            />
          </div>
        </Card>
      </form>
      <ConfirmDialog
        open={confirmCancel}
        onOpenChange={setConfirmCancel}
        title={t('ui.unsaved.title')}
        description={t('sales.form.unsavedBody')}
        confirmLabel={t('ui.unsaved.discard')}
        cancelLabel={t('ui.unsaved.stay')}
        variant="destructive"
        onConfirm={() => {
          setConfirmCancel(false)
          onCancel()
        }}
      />
    </div>
  )
}
