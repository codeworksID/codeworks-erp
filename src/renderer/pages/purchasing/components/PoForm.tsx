/**
 * PoForm — full-page create / edit form for a purchase order.
 *
 *   - create: blank (or prefilled from "Duplikat"); "Simpan & Baru" resets.
 *   - edit:   pass `po` + its server `lines` (draft / sent / confirmed).
 *
 * Supplier via PartyCombobox (inline create), currency defaults to the
 * supplier's currency, lines via the shared LineItemsEditor (item pick
 * fills the item's defaultCost; tax defaults to 11% PPN for IDR). Main
 * computes and stores every total.
 *
 * The "Tanggal" (document date) defaults to today and is editable on
 * drafts — back-dating it gives the PO its year-of-document numbering.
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
  type Party,
  PartyCombobox,
  toDocumentLinePayload,
  useDocumentAmounts,
  useTaxCodes,
  validateLines,
} from '@renderer/components/documents'
import { Card } from '@renderer/components/ui/card'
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
import { dateInputToEpochSeconds, toDateInputValue } from '@renderer/lib/format'
import { useFxQuote } from '@renderer/lib/fx'
import { peekNextCode } from '@renderer/lib/sequenceUtils'
import { Field } from '@renderer/pages/shared/Field'
import { useUnsavedChangesGuard } from '@renderer/router'
import { baseCurrency } from '@renderer/state/Region'
import type { DocumentLine, InventoryItem, PurchaseOrder, Supplier } from '@shared/ipc'
import { useEffect, useMemo, useState } from 'react'
import { FormShell } from './FormShell'
import {
  defaultTaxRate,
  errorText,
  purchasingErrorMessage,
  retaxLinesForCurrency,
  todayInput,
} from './purchasingUtils'

export interface PoFormInitial {
  supplierId?: string | undefined
  currencyCode?: string | undefined
  pricesIncludeTax?: boolean | undefined
  lines?: readonly LineDraft[] | undefined
}

export interface PoFormProps {
  /** Edit this PO (its lines in `lines`). Omit to create. */
  po?: PurchaseOrder | null | undefined
  lines?: readonly DocumentLine[] | undefined
  /** Prefill for a new PO (duplicate). */
  initial?: PoFormInitial | undefined
  onCancel: () => void
  onSaved: (po: PurchaseOrder, opts: { andNew: boolean }) => void
}

interface Draft {
  supplierId: string
  currencyCode: string
  /** Document date (YYYY-MM-DD in the user's local time). */
  issuedAt: string
  pricesIncludeTax: boolean
  lines: LineDraft[]
}

function freshDraft(initial?: PoFormInitial): Draft {
  const currencyCode = initial?.currencyCode ?? baseCurrency()
  const lines = initial?.lines?.length
    ? initial.lines.map((l) => ({ ...l }))
    : [createEmptyLine(defaultTaxRate(currencyCode))]
  return {
    supplierId: initial?.supplierId ?? '',
    currencyCode,
    issuedAt: todayInput(),
    pricesIncludeTax: initial?.pricesIncludeTax === true,
    lines,
  }
}

function signature(d: Draft): string {
  return JSON.stringify([
    d.supplierId,
    d.currencyCode,
    d.issuedAt,
    d.pricesIncludeTax,
    linesSignature(d.lines),
  ])
}

export function PoForm({ po, lines: serverLines, initial, onCancel, onSaved }: PoFormProps) {
  const t = useT()
  const toast = useOptionalToast()?.toast ?? null
  const editing = Boolean(po)

  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [items, setItems] = useState<InventoryItem[]>([])
  const [draft, setDraft] = useState<Draft>(() =>
    po
      ? {
          supplierId: po.supplierId,
          currencyCode: po.currencyCode,
          issuedAt: toDateInputValue(po.issuedAtUtc ?? po.createdAt),
          pricesIncludeTax: po.pricesIncludeTax === true,
          lines: serverLines?.length
            ? linesFromServer(serverLines)
            : [createEmptyLine(defaultTaxRate(po.currencyCode))],
        }
      : freshDraft(initial)
  )
  const [baseline, setBaseline] = useState(() => signature(draft))
  const [busy, setBusy] = useState(false)
  const [nextNumber, setNextNumber] = useState<string | null>(null)
  const [savedTotals, setSavedTotals] = useState<{
    subtotal: string
    tax: string | undefined
    total: string
  } | null>(null)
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
  const fx = useFxQuote(draft.currencyCode)

  useEffect(() => {
    let cancelled = false
    Promise.all([window.api.listSuppliers({}), window.api.listInventoryItems({})])
      .then(([s, i]) => {
        if (cancelled) return
        setSuppliers(s.suppliers)
        setItems(i.items)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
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
  }, [t, toast])

  useEffect(() => {
    if (!editing) void peekNextCode('purchase_order').then(setNextNumber)
  }, [editing])

  const dirty = signature(draft) !== baseline
  const guard = useUnsavedChangesGuard(dirty && !busy, t('purchasing.form.discardDesc'))

  const lineErrors = useMemo(
    () =>
      validateLines(draft.lines, {
        itemRequired: t('purchasing.err.itemRequired'),
        qtyPositive: t('purchasing.err.qtyPositive'),
        priceInvalid: t('purchasing.err.costInvalid'),
        taxInvalid: t('purchasing.err.taxInvalid'),
      }),
    [draft.lines, t]
  )
  const hasLines = draft.lines.some((l) => !isBlankLine(l))
  const issuedTs = dateInputToEpochSeconds(draft.issuedAt)
  const blockReason = !draft.supplierId
    ? t('purchasing.err.supplierRequired')
    : issuedTs === null
      ? t('purchasing.err.dateRequired')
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
  const currencies = useMemo(() => currencyOptions(draft.currencyCode), [draft.currencyCode])

  const setCurrency = (currencyCode: string) =>
    setDraft((d) => ({
      ...d,
      currencyCode,
      lines: retaxLinesForCurrency(d.lines, d.currencyCode, currencyCode),
    }))

  const onSupplier = (supplierId: string, party: Party | null) =>
    setDraft((d) => {
      const currencyCode = party?.defaultCurrency ?? d.currencyCode
      return {
        ...d,
        supplierId,
        currencyCode,
        lines: retaxLinesForCurrency(d.lines, d.currencyCode, currencyCode),
      }
    })

  const submit = async (andNew: boolean) => {
    if (blockReason || busy || issuedTs === null) return
    setBusy(true)
    try {
      const lines = toDocumentLinePayload(draft.lines, { keepIds: editing })
      const res = po
        ? await window.api.updatePurchaseOrder({
            id: po.id,
            supplierId: draft.supplierId,
            currencyCode: draft.currencyCode,
            // Only a draft may still change its date.
            ...(po.status === 'draft' ? { issuedAtUtc: issuedTs } : {}),
            pricesIncludeTax: draft.pricesIncludeTax,
            lines,
          })
        : await window.api.createPurchaseOrder({
            supplierId: draft.supplierId,
            currencyCode: draft.currencyCode,
            issuedAtUtc: issuedTs,
            pricesIncludeTax: draft.pricesIncludeTax,
            lines,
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
        subtotal: res.purchaseOrder.subtotal,
        tax: res.purchaseOrder.taxAmount,
        total: res.purchaseOrder.total,
      })
      toast?.({
        title: po
          ? t('purchasing.poUpdated')
          : t('purchasing.form.poCreated', { number: res.purchaseOrder.documentNumber ?? '' }),
      })
      if (andNew && !po) {
        const next = freshDraft()
        setDraft(next)
        setSavedTotals(null)
        setBaseline(signature(next))
        void peekNextCode('purchase_order').then(setNextNumber)
      } else {
        guard.allowNextNavigation()
      }
      onSaved(res.purchaseOrder, { andNew: andNew && !po })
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
      title={editing ? t('purchasing.editPo') : t('purchasing.newPo')}
      description={editing ? t('purchasing.editPoDesc') : t('purchasing.newPoDesc')}
      numberBadge={po ? (po.documentNumber ?? po.id) : nextNumber}
      dirty={dirty}
      busy={busy}
      blockReason={blockReason}
      onSubmit={(andNew) => void submit(andNew)}
      onCancel={onCancel}
      allowSaveAndNew={!editing}
      testIdPrefix="purchasing-po"
      saveTestId={editing ? 'purchasing-po-edit-save' : 'purchasing-po-create'}
    >
      <div className="grid gap-6 2xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="flex min-w-0 flex-col gap-6">
          <Card className="grid gap-4 p-5 sm:grid-cols-2">
            <Field
              label={t('purchasing.supplier')}
              required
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
                  testId="purchasing-po-supplier-select"
                />
              )}
            </Field>
            <Field label={t('sales.currency')}>
              {(p) => (
                <Select value={draft.currencyCode} onValueChange={setCurrency}>
                  <SelectTrigger id={p.id} data-testid="purchasing-po-currency-select">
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
            <Field label={t('purchasing.form.poDate')} required>
              <Input
                type="date"
                value={draft.issuedAt}
                disabled={po ? po.status !== 'draft' : false}
                onChange={(e) => setDraft((d) => ({ ...d, issuedAt: e.target.value }))}
                data-testid="purchasing-po-date"
              />
            </Field>
            <Field label={t('documents.pricesIncludeTax')}>
              <label className="flex h-9 items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  role="switch"
                  aria-checked={draft.pricesIncludeTax}
                  checked={draft.pricesIncludeTax}
                  onChange={(e) => setDraft((d) => ({ ...d, pricesIncludeTax: e.target.checked }))}
                  aria-label={t('documents.pricesIncludeTax')}
                  data-testid="purchasing-po-prices-include-tax"
                />
              </label>
            </Field>
          </Card>
          <Card className="flex flex-col gap-3 p-5">
            <h2 className="text-base font-semibold">{t('purchasing.lines')}</h2>
            <LineItemsEditor
              lines={draft.lines}
              onChange={(lines) => setDraft((d) => ({ ...d, lines }))}
              items={items}
              onItemCreated={(it) => setItems((prev) => [...prev, it])}
              side="purchase"
              currency={draft.currencyCode}
              pricesIncludeTax={draft.pricesIncludeTax}
              defaultTaxRate={defaultTaxRate(draft.currencyCode)}
              showDescription
              errors={lineErrors}
              testIdPrefix="purchasing-po"
            />
          </Card>
        </div>
        <Card className="flex h-fit w-full flex-col gap-3 p-5 lg:ml-auto lg:max-w-md 2xl:sticky 2xl:top-0 2xl:max-w-none">
          <h2 className="border-b pb-2 text-base font-semibold">{t('common.summary')}</h2>
          <DocumentTotals
            currency={draft.currencyCode}
            subtotal={totals.subtotal}
            tax={totals.tax}
            total={totals.total}
            fx={{
              currency: draft.currencyCode,
              rate: fx.rate,
              rateSource: 'current',
              rateAsOfUtc: fx.asOfUtc,
              amounts: [{ label: t('purchasing.total'), amount: totals.total }],
              testId: 'purchasing-po-fx-summary',
            }}
            testId="purchasing-po-totals"
          />
          <p className="text-xs text-muted-foreground">{t('purchasing.form.totalsNote')}</p>
        </Card>
      </div>
    </FormShell>
  )
}
