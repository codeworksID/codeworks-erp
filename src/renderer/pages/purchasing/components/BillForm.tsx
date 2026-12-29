/**
 * BillForm — full-page create / edit (draft) form for a vendor bill.
 *
 *   - Supplier (inline create) → currency + payment terms default from it.
 *   - Tanggal tagihan defaults to today; Jatuh tempo = tanggal + supplier
 *     terms (30 days when unset) and follows the bill date / supplier until
 *     the user edits it.
 *   - Optional link to a CONFIRMED PO of the supplier: picking one loads
 *     the PO lines FROM THE SERVER (`purchasing:getPurchaseOrder`), cost =
 *     the PO cost or the item's defaultCost when the PO line has none.
 *   - Lines via LineItemsEditor (item required, 11% PPN default for IDR).
 *   - Foreign currency: optional manual rate + IDR preview (FxSummary).
 */

import {
  applyDefaultTaxCode,
  createEmptyLine,
  currencyOptions,
  DEFAULT_PAYMENT_TERMS_DAYS,
  DocumentTotals,
  defaultTaxCodeIdForSide,
  findTaxCode,
  type LineDraft,
  LineItemsEditor,
  linesFromServer,
  linesSignature,
  newLineKey,
  normalizeDecimal,
  type Party,
  PartyCombobox,
  toInvoiceLinePayload,
  useDocumentAmounts,
  useTaxCodes,
  validateLines,
} from '@renderer/components/documents'
import {
  DocumentLotsSection,
  useDefaultWarehouseId,
} from '@renderer/components/documents/LotsDialog'
import { Card } from '@renderer/components/ui/card'
import { Combobox } from '@renderer/components/ui/combobox'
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
import {
  dateInputToEpochSeconds,
  toDateInputValue,
  toDecimalSafe,
  useFormatters,
} from '@renderer/lib/format'
import { parseRate, useFxQuote } from '@renderer/lib/fx'
import { peekNextCode } from '@renderer/lib/sequenceUtils'
import { Field } from '@renderer/pages/shared/Field'
import { useUnsavedChangesGuard } from '@renderer/router'
import { baseCurrency } from '@renderer/state/Region'
import type {
  DocumentLine,
  InventoryItem,
  PurchaseOrder,
  Supplier,
  VendorBill,
  VendorBillLine,
} from '@shared/ipc'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FormShell } from './FormShell'
import {
  addDaysInput,
  defaultTaxRate,
  errorText,
  purchasingErrorMessage,
  retaxLinesForCurrency,
  todayInput,
} from './purchasingUtils'

export interface BillFormInitial {
  supplierId?: string | undefined
  currencyCode?: string | undefined
  /** Link to this PO; when `lines` is omitted its lines are loaded from the server. */
  purchaseOrderId?: string | undefined
  pricesIncludeTax?: boolean | undefined
  lines?: readonly LineDraft[] | undefined
}

export interface BillFormProps {
  /** Edit this DRAFT bill (with its server lines). Omit to create. */
  bill?: VendorBill | null | undefined
  lines?: readonly VendorBillLine[] | undefined
  /** Prefill for a new bill (from a PO / duplicate). */
  initial?: BillFormInitial | undefined
  onCancel: () => void
  onSaved: (bill: VendorBill, opts: { andNew: boolean }) => void
}

interface Draft {
  supplierId: string
  currencyCode: string
  purchaseOrderId: string
  fxRate: string
  issuedAt: string
  dueAt: string
  pricesIncludeTax: boolean
  lines: LineDraft[]
}

function signature(d: Draft): string {
  return JSON.stringify([
    d.supplierId,
    d.currencyCode,
    d.purchaseOrderId,
    d.fxRate,
    d.issuedAt,
    d.dueAt,
    d.pricesIncludeTax,
    linesSignature(d.lines),
  ])
}

/** PO server lines → bill drafts; item-less lines are skipped (bills need an item). */
export function poLinesToBillDrafts(
  lines: readonly DocumentLine[],
  items: readonly InventoryItem[]
): { lines: LineDraft[]; skipped: number } {
  const withItem = lines.filter((l) => l.itemId)
  const drafts = linesFromServer(withItem, items).map((l) => {
    const cost = toDecimalSafe(l.unitPrice)
    if (cost.gt(0)) return l
    const item = items.find((i) => i.id === l.itemId)
    return {
      ...l,
      key: newLineKey(),
      unitPrice: normalizeDecimal(item?.defaultCost) || l.unitPrice,
    }
  })
  return { lines: drafts, skipped: lines.length - withItem.length }
}

function termsOf(s: Supplier | undefined): number {
  return s?.paymentTermsDays ?? DEFAULT_PAYMENT_TERMS_DAYS
}

export function BillForm({ bill, lines: serverLines, initial, onCancel, onSaved }: BillFormProps) {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast ?? null
  const editing = Boolean(bill)

  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [items, setItems] = useState<InventoryItem[]>([])
  const [pos, setPos] = useState<PurchaseOrder[]>([])
  const [draft, setDraft] = useState<Draft>(() => {
    if (bill) {
      return {
        supplierId: bill.supplierId,
        currencyCode: bill.currencyCode,
        purchaseOrderId: bill.purchaseOrderId ?? '',
        fxRate: bill.currencyCode !== baseCurrency() ? normalizeDecimal(bill.fxRateLocked) : '',
        issuedAt: toDateInputValue(bill.issuedAtUtc ?? bill.createdAt),
        dueAt: toDateInputValue(bill.dueAtUtc),
        pricesIncludeTax: bill.pricesIncludeTax === true,
        lines: serverLines?.length
          ? linesFromServer(serverLines)
          : [createEmptyLine(defaultTaxRate(bill.currencyCode))],
      }
    }
    const currencyCode = initial?.currencyCode ?? baseCurrency()
    const issuedAt = todayInput()
    return {
      supplierId: initial?.supplierId ?? '',
      currencyCode,
      purchaseOrderId: initial?.purchaseOrderId ?? '',
      fxRate: '',
      issuedAt,
      dueAt: addDaysInput(issuedAt, DEFAULT_PAYMENT_TERMS_DAYS),
      pricesIncludeTax: initial?.pricesIncludeTax === true,
      lines: initial?.lines?.length
        ? initial.lines.map((l) => ({ ...l }))
        : [createEmptyLine(defaultTaxRate(currencyCode))],
    }
  })
  const [baseline, setBaseline] = useState(() => (bill ? signature(draft) : ''))
  const [savedTotals, setSavedTotals] = useState<{
    subtotal: string
    tax: string | undefined
    total: string
  } | null>(null)
  const warehouseId = useDefaultWarehouseId()
  const { taxCodes, defaults: taxDefaults } = useTaxCodes()
  const defaultPurchaseTaxCodeId = defaultTaxCodeIdForSide(taxCodes, taxDefaults, 'purchase')
  const defaultPurchaseTaxRate = findTaxCode(taxCodes, defaultPurchaseTaxCodeId)?.rate
  useEffect(() => {
    if (!defaultPurchaseTaxCodeId) return
    setDraft((prev) => {
      const nextLines = applyDefaultTaxCode(
        prev.lines,
        defaultPurchaseTaxCodeId,
        defaultPurchaseTaxRate
      )
      if (nextLines.every((l, i) => l === prev.lines[i])) return prev
      return { ...prev, lines: nextLines }
    })
  }, [defaultPurchaseTaxCodeId, defaultPurchaseTaxRate])
  // Due date follows bill date / supplier terms until edited by hand.
  const dueTouched = useRef(editing)
  const [busy, setBusy] = useState(false)
  const [loadingPo, setLoadingPo] = useState(false)
  const [skippedLines, setSkippedLines] = useState(0)
  const [nextNumber, setNextNumber] = useState<string | null>(null)
  const [needsBaseline, setNeedsBaseline] = useState(false)
  const fx = useFxQuote(draft.currencyCode)

  useEffect(() => {
    if (!needsBaseline) return
    setBaseline(signature(draft))
    setNeedsBaseline(false)
  }, [needsBaseline, draft])

  const loadPoLines = useCallback(
    async (poId: string, itemList: readonly InventoryItem[]) => {
      setLoadingPo(true)
      try {
        const res = await window.api.getPurchaseOrder({ id: poId })
        if (!res.ok) {
          toast?.({
            title: t('error.generic'),
            description: purchasingErrorMessage(t, res),
            variant: 'destructive',
          })
          return
        }
        const { lines, skipped } = poLinesToBillDrafts(res.openServiceLines ?? res.lines, itemList)
        setSkippedLines(skipped)
        setDraft((d) => ({
          ...d,
          purchaseOrderId: poId,
          supplierId: res.purchaseOrder.supplierId,
          currencyCode: res.purchaseOrder.currencyCode,
          pricesIncludeTax: res.purchaseOrder.pricesIncludeTax === true,
          lines:
            lines.length > 0
              ? lines
              : [createEmptyLine(defaultTaxRate(res.purchaseOrder.currencyCode))],
        }))
      } catch (err) {
        toast?.({ title: t('error.generic'), description: errorText(err), variant: 'destructive' })
      } finally {
        setLoadingPo(false)
      }
    },
    [t, toast]
  )

  // Masters + POs; a PO handed in via `initial` is expanded from the server once items are known.
  // biome-ignore lint/correctness/useExhaustiveDependencies: load once on mount.
  useEffect(() => {
    let cancelled = false
    Promise.all([
      window.api.listSuppliers({}),
      window.api.listInventoryItems({}),
      window.api.listPurchaseOrders({}),
    ])
      .then(async ([s, i, p]) => {
        if (cancelled) return
        setSuppliers(s.suppliers)
        setItems(i.items)
        setPos(p.purchaseOrders)
        if (!bill && initial?.purchaseOrderId && !initial.lines?.length) {
          await loadPoLines(initial.purchaseOrderId, i.items)
        }
        if (!bill && !cancelled) {
          const sup = s.suppliers.find((x) => x.id === initial?.supplierId)
          if (sup && !dueTouched.current) {
            setDraft((d) => ({ ...d, dueAt: addDaysInput(d.issuedAt, termsOf(sup)) }))
          }
          // Baseline = the prefilled form, so an untouched prefill is not "dirty".
          setNeedsBaseline(true)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setNeedsBaseline(true)
          toast?.({
            title: t('purchasing.loadFailed'),
            description: errorText(err),
            variant: 'destructive',
          })
        }
      })
    return () => {
      cancelled = true
    }
  }, [])

  const loadBillLotLines = useCallback(
    async (docId: string) => {
      const res = await window.api.getVendorBill({ id: docId })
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

  useEffect(() => {
    if (!editing) void peekNextCode('vendor_bill').then(setNextNumber)
  }, [editing])

  const dirty = baseline !== '' && signature(draft) !== baseline
  const guard = useUnsavedChangesGuard(dirty && !busy, t('purchasing.form.discardDesc'))

  const supplier = suppliers.find((s) => s.id === draft.supplierId)
  const poOptions = useMemo(
    () =>
      pos
        .filter(
          (p) =>
            // An order with goods receipts is billed from those, but for its services.
            ((p.status === 'confirmed' && !p.progress) ||
              p.progress === 'services_left' ||
              p.id === draft.purchaseOrderId) &&
            (!draft.supplierId || p.supplierId === draft.supplierId)
        )
        .map((p) => ({
          value: p.id,
          label: p.documentNumber ?? p.id,
          description: `${p.supplierName ?? ''} · ${f.money(p.total, p.currencyCode)}`,
        })),
    [pos, draft.purchaseOrderId, draft.supplierId, f]
  )

  const lineErrors = useMemo(
    () =>
      validateLines(
        draft.lines,
        {
          itemRequired: t('purchasing.err.itemRequired'),
          qtyPositive: t('purchasing.err.qtyPositive'),
          priceInvalid: t('purchasing.err.costInvalid'),
          taxInvalid: t('purchasing.err.taxInvalid'),
        },
        { requireItem: true }
      ),
    [draft.lines, t]
  )
  const hasLines = draft.lines.some((l) => l.itemId)
  const issuedTs = dateInputToEpochSeconds(draft.issuedAt)
  const dueTs = dateInputToEpochSeconds(draft.dueAt)
  const dueError =
    dueTs !== null && issuedTs !== null && dueTs < issuedTs
      ? t('purchasing.err.dueBeforeDate')
      : null
  const fxError =
    draft.currencyCode !== baseCurrency() &&
    draft.fxRate.trim() !== '' &&
    parseRate(draft.fxRate) === null
      ? t('purchasing.err.rateInvalid')
      : null
  const blockReason = !draft.supplierId
    ? t('purchasing.err.supplierRequired')
    : issuedTs === null
      ? t('purchasing.err.dateRequired')
      : dueError
        ? dueError
        : fxError
          ? fxError
          : !hasLines
            ? t('purchasing.err.linesRequired')
            : Object.keys(lineErrors).length > 0
              ? t('purchasing.err.fixFields')
              : null

  const amounts = useDocumentAmounts(draft.lines, {
    side: 'purchase',
    currency: draft.currencyCode,
    pricesIncludeTax: draft.pricesIncludeTax,
  })
  const totals = savedTotals ?? amounts
  const enteredRate = parseRate(draft.fxRate)
  const currencies = useMemo(() => currencyOptions(draft.currencyCode), [draft.currencyCode])

  const onSupplier = (supplierId: string, party: Party | null) => {
    const sup = party as Supplier | null
    setDraft((d) => {
      const currencyCode = sup?.defaultCurrency ?? d.currencyCode
      const keepPo = pos.find((p) => p.id === d.purchaseOrderId)?.supplierId === supplierId
      return {
        ...d,
        supplierId,
        currencyCode,
        purchaseOrderId: keepPo ? d.purchaseOrderId : '',
        dueAt: dueTouched.current ? d.dueAt : addDaysInput(d.issuedAt, termsOf(sup ?? undefined)),
        lines: retaxLinesForCurrency(d.lines, d.currencyCode, currencyCode),
      }
    })
  }

  const onIssuedAt = (issuedAt: string) =>
    setDraft((d) => ({
      ...d,
      issuedAt,
      dueAt: dueTouched.current ? d.dueAt : addDaysInput(issuedAt, termsOf(supplier)),
    }))

  const submit = async (andNew: boolean) => {
    if (blockReason || busy || issuedTs === null) return
    setBusy(true)
    try {
      const lines = toInvoiceLinePayload(draft.lines).map((l) => ({
        itemId: l.itemId,
        qty: l.qty,
        unitCost: l.unitPrice,
        taxRate: l.taxRate,
        ...(l.taxCodeId ? { taxCodeId: l.taxCodeId } : {}),
      }))
      const rate = draft.currencyCode !== baseCurrency() ? enteredRate : null
      const res = bill
        ? await window.api.updateVendorBill({
            billId: bill.id,
            supplierId: draft.supplierId,
            currencyCode: draft.currencyCode,
            purchaseOrderId: draft.purchaseOrderId || null,
            pricesIncludeTax: draft.pricesIncludeTax,
            ...(rate ? { fxRateLocked: rate } : {}),
            lines,
            issuedAtUtc: issuedTs,
            ...(dueTs !== null ? { dueAtUtc: dueTs } : {}),
          })
        : await window.api.createVendorBill({
            supplierId: draft.supplierId,
            currencyCode: draft.currencyCode,
            ...(draft.purchaseOrderId ? { purchaseOrderId: draft.purchaseOrderId } : {}),
            pricesIncludeTax: draft.pricesIncludeTax,
            ...(rate ? { fxRateLocked: rate } : {}),
            lines,
            issuedAtUtc: issuedTs,
            ...(dueTs !== null ? { dueAtUtc: dueTs } : {}),
          })
      if (!res.ok) {
        toast?.({
          title: t('purchasing.form.saveFailed'),
          description: purchasingErrorMessage(t, res),
          variant: 'destructive',
        })
        return
      }
      setSavedTotals({
        subtotal: res.vendorBill.subtotal,
        tax: res.vendorBill.taxAmount,
        total: res.vendorBill.total,
      })
      toast?.({
        title: bill
          ? t('purchasing.form.billUpdated')
          : t('purchasing.form.billCreated', { number: res.vendorBill.documentNumber ?? '' }),
      })
      if (andNew && !bill) {
        const issuedAt = todayInput()
        const next: Draft = {
          supplierId: '',
          currencyCode: baseCurrency(),
          purchaseOrderId: '',
          fxRate: '',
          issuedAt,
          dueAt: addDaysInput(issuedAt, DEFAULT_PAYMENT_TERMS_DAYS),
          pricesIncludeTax: false,
          lines: [createEmptyLine(defaultTaxRate(baseCurrency()))],
        }
        setSavedTotals(null)
        dueTouched.current = false
        setSkippedLines(0)
        setDraft(next)
        setBaseline(signature(next))
        void peekNextCode('vendor_bill').then(setNextNumber)
        // The linked PO is now billed — refresh the PO choices.
        void window.api
          .listPurchaseOrders({})
          .then((p) => setPos(p.purchaseOrders))
          .catch(() => undefined)
      } else {
        guard.allowNextNavigation()
      }
      onSaved(res.vendorBill, { andNew: andNew && !bill })
    } catch (err) {
      toast?.({
        title: t('purchasing.form.saveFailed'),
        description: errorText(err),
        variant: 'destructive',
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <FormShell
      title={editing ? t('purchasing.editBill') : t('purchasing.newBill')}
      description={editing ? t('purchasing.form.editBillDesc') : t('purchasing.newBillDesc')}
      numberBadge={bill ? (bill.documentNumber ?? t('purchasing.form.draftNumber')) : nextNumber}
      dirty={dirty}
      busy={busy || loadingPo}
      blockReason={blockReason}
      onSubmit={(andNew) => void submit(andNew)}
      onCancel={onCancel}
      allowSaveAndNew={!editing}
      testIdPrefix="purchasing-bill"
      saveTestId={editing ? 'purchasing-bill-edit-save' : 'purchasing-bill-create'}
    >
      <div className="grid gap-6 2xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="flex min-w-0 flex-col gap-6">
          <Card className="grid gap-4 p-5 sm:grid-cols-2 lg:grid-cols-3">
            <Field
              label={t('purchasing.supplier')}
              required
              className="sm:col-span-2 lg:col-span-1"
              error={!draft.supplierId && dirty ? t('purchasing.err.supplierRequired') : undefined}
            >
              {(p) => (
                <PartyCombobox
                  {...p}
                  kind="supplier"
                  parties={suppliers}
                  value={draft.supplierId}
                  onChange={onSupplier}
                  onCreated={(s) => setSuppliers((prev) => [...prev, s as Supplier])}
                  testId="purchasing-bill-supplier-select"
                />
              )}
            </Field>
            <Field label={t('sales.currency')}>
              {(p) => (
                <Select
                  value={draft.currencyCode}
                  onValueChange={(currencyCode) =>
                    setDraft((d) => ({
                      ...d,
                      currencyCode,
                      lines: retaxLinesForCurrency(d.lines, d.currencyCode, currencyCode),
                    }))
                  }
                >
                  <SelectTrigger id={p.id} data-testid="purchasing-bill-currency-select">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {currencies.map((c) => (
                      <SelectItem key={c} value={c}>
                        {c}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
            <Field label={t('purchasing.form.linkedPo')} hint={t('purchasing.form.linkedPoHint')}>
              {(p) => (
                <Combobox
                  {...p}
                  options={poOptions}
                  value={draft.purchaseOrderId}
                  onChange={(poId) => {
                    if (!poId) {
                      setDraft((d) => ({ ...d, purchaseOrderId: '' }))
                      setSkippedLines(0)
                      return
                    }
                    void loadPoLines(poId, items)
                  }}
                  placeholder={t('purchasing.form.noPo')}
                  emptyText={t('purchasing.form.noConfirmedPo')}
                  clearable={!bill?.goodsReceiptId}
                  disabled={loadingPo || Boolean(bill?.goodsReceiptId)}
                  testId="purchasing-bill-po-select"
                />
              )}
            </Field>
            <Field label={t('purchasing.form.billDate')} required>
              <Input
                type="date"
                value={draft.issuedAt}
                onChange={(e) => onIssuedAt(e.target.value)}
                data-testid="purchasing-bill-date"
              />
            </Field>
            <Field
              label={t('purchasing.col.dueDate')}
              error={dueError}
              hint={t('purchasing.form.termsHint', { days: termsOf(supplier) })}
            >
              <Input
                type="date"
                value={draft.dueAt}
                min={draft.issuedAt || undefined}
                onChange={(e) => {
                  dueTouched.current = true
                  setDraft((d) => ({ ...d, dueAt: e.target.value }))
                }}
                data-testid="purchasing-bill-due-date"
              />
            </Field>
            {draft.currencyCode !== baseCurrency() && (
              <Field
                label={t('fx.rateField', { currency: draft.currencyCode })}
                error={fxError}
                hint={
                  fx.rate
                    ? t('fx.currentRateHint', { rate: f.money(fx.rate, baseCurrency()) })
                    : t('fx.rateFieldHint')
                }
              >
                <Input
                  inputMode="decimal"
                  value={draft.fxRate}
                  onChange={(e) => setDraft((d) => ({ ...d, fxRate: e.target.value }))}
                  className="tabular-nums"
                  data-testid="purchasing-bill-fx-rate"
                />
              </Field>
            )}
          </Card>
          <Card className="flex flex-col gap-3 p-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-base font-semibold">{t('purchasing.lines')}</h2>
              {loadingPo && (
                <span className="text-xs text-muted-foreground">
                  <LoadingText />
                </span>
              )}
            </div>
            {skippedLines > 0 && (
              <p
                className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-300"
                data-testid="purchasing-bill-skipped-lines"
              >
                {t('purchasing.form.skippedPoLines', { count: skippedLines })}
              </p>
            )}
            <LineItemsEditor
              lines={draft.lines}
              onChange={(lines) => setDraft((d) => ({ ...d, lines }))}
              items={items}
              onItemCreated={(it) => setItems((prev) => [...prev, it])}
              side="purchase"
              currency={draft.currencyCode}
              pricesIncludeTax={draft.pricesIncludeTax}
              defaultTaxRate={defaultTaxRate(draft.currencyCode)}
              errors={lineErrors}
              disabled={loadingPo}
              testIdPrefix="purchasing-bill"
            />
            {bill?.status === 'draft' && (
              <DocumentLotsSection
                docType="vendor_bill"
                docId={bill.id}
                warehouseId={warehouseId}
                direction="in"
                loadLines={loadBillLotLines}
                testId="bill-form-lots"
              />
            )}
          </Card>
        </div>
        <Card className="flex h-fit w-full flex-col gap-3 p-5 lg:ml-auto lg:max-w-md 2xl:sticky 2xl:top-0 2xl:max-w-none">
          <h2 className="border-b pb-2 text-base font-semibold">{t('common.summary')}</h2>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              role="switch"
              aria-checked={draft.pricesIncludeTax}
              checked={draft.pricesIncludeTax}
              onChange={(e) => setDraft((d) => ({ ...d, pricesIncludeTax: e.target.checked }))}
              data-testid="purchasing-bill-prices-include-tax"
            />
            {t('documents.pricesIncludeTax')}
          </label>
          <DocumentTotals
            currency={draft.currencyCode}
            subtotal={totals.subtotal}
            tax={totals.tax}
            total={totals.total}
            fx={{
              currency: draft.currencyCode,
              rate: enteredRate ?? fx.rate,
              rateSource: enteredRate ? 'entered' : 'current',
              rateAsOfUtc: fx.asOfUtc,
              amounts: [
                { label: t('purchasing.subtotal'), amount: totals.subtotal },
                { label: t('purchasing.taxAmount'), amount: totals.tax },
                { label: t('purchasing.total'), amount: totals.total },
              ],
              testId: 'purchasing-bill-fx-summary',
            }}
            testId="purchasing-bill-totals"
          />
          <p className="text-xs text-muted-foreground">{t('purchasing.form.billDraftNote')}</p>
        </Card>
      </div>
    </FormShell>
  )
}
