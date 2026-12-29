/**
 * DebitNoteDialog — create a debit note (retur pembelian) against a bill.
 *
 * Lines come from `purchasing:getReturnableLines` (billed − already
 * returned per item); the user enters the quantity to return per line
 * (capped at the returnable qty) and whether the goods leave stock
 * ("restock" = reverse the stock receipt). The note is created as a
 * DRAFT; posting happens on the debit-note detail page.
 */

import {
  defaultTaxCodeIdForSide,
  findTaxCode,
  TaxCodePicker,
  taxCodesForSide,
  useDocumentAmounts,
  useTaxCodes,
} from '@renderer/components/documents'
import { Button } from '@renderer/components/ui/button'
import { Combobox } from '@renderer/components/ui/combobox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { LoadingText } from '@renderer/components/ui/skeleton'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { dateInputToEpochSeconds, toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { Field } from '@renderer/pages/shared/Field'
import { baseCurrency } from '@renderer/state/Region'
import type { DebitNote, PurchasingGetReturnableLinesResponse, VendorBill } from '@shared/ipc'
import Decimal from 'decimal.js'
import { type FormEvent, useEffect, useMemo, useState } from 'react'
import { errorText, purchasingErrorMessage, todayInput } from './purchasingUtils'

type ReturnableLine = Extract<PurchasingGetReturnableLinesResponse, { ok: true }>['lines'][number]

export interface DebitNoteDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Bill to return against (pre-selected). */
  bill?: VendorBill | null | undefined
  /** Bills the user may pick from when `bill` is not given. */
  selectableBills?: readonly VendorBill[] | undefined
  onCreated: (debitNote: DebitNote) => void
}

const DECIMAL_RE = /^\d+(\.\d+)?$/

export function DebitNoteDialog({
  open,
  onOpenChange,
  bill,
  selectableBills,
  onCreated,
}: DebitNoteDialogProps) {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast ?? null

  const [billId, setBillId] = useState<string>(bill?.id ?? '')
  const [lines, setLines] = useState<ReturnableLine[]>([])
  const [qty, setQty] = useState<Record<string, string>>({})
  const [restock, setRestock] = useState<Record<string, boolean>>({})
  const [taxCodeByItem, setTaxCodeByItem] = useState<Record<string, string>>({})
  const [reason, setReason] = useState('')
  const [date, setDate] = useState(todayInput())
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  // Reset every time the dialog opens.
  useEffect(() => {
    if (!open) return
    setBillId(bill?.id ?? '')
    setQty({})
    setRestock({})
    setTaxCodeByItem({})
    setReason('')
    setDate(todayInput())
  }, [open, bill?.id])

  useEffect(() => {
    if (!open || !billId) {
      setLines([])
      return
    }
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    window.api
      .getBillReturnableLines({ billId })
      .then((res) => {
        if (cancelled) return
        if (!res.ok) {
          setLines([])
          setLoadError(purchasingErrorMessage(t, res))
          return
        }
        setLines(res.lines)
        setRestock(Object.fromEntries(res.lines.map((l) => [l.itemId, true])))
        const serverCodes: Record<string, string> = {}
        for (const l of res.lines) {
          const maybe = l as { taxCodeId?: unknown }
          // A bill line without a code stays without one: no default here.
          serverCodes[l.itemId] = typeof maybe.taxCodeId === 'string' ? maybe.taxCodeId : ''
        }
        setTaxCodeByItem(serverCodes)
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(errorText(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, billId, t])

  const selectedBill = useMemo(
    () => bill ?? selectableBills?.find((b) => b.id === billId) ?? null,
    [bill, selectableBills, billId]
  )
  const currency = selectedBill?.currencyCode ?? baseCurrency()
  // The return uses the bill's own prices, so it reads them like the bill.
  const pricesIncludeTax = selectedBill?.pricesIncludeTax === true
  const { taxCodes, defaults: taxDefaults } = useTaxCodes()
  const sideCodes = taxCodesForSide(taxCodes, 'purchase')
  const defaultPurchaseTaxCodeId = defaultTaxCodeIdForSide(taxCodes, taxDefaults, 'purchase')
  const effectiveCode = (itemId: string, fallbackRate: string) => {
    const id = itemId in taxCodeByItem ? taxCodeByItem[itemId] : defaultPurchaseTaxCodeId
    const code = findTaxCode(sideCodes, id ?? '')
    return { id: id ?? '', rate: code?.rate ?? fallbackRate }
  }

  const errors = useMemo(() => {
    const out: Record<string, string> = {}
    for (const l of lines) {
      const raw = (qty[l.itemId] ?? '').trim()
      if (raw === '' || raw === '0') continue
      if (!DECIMAL_RE.test(raw)) out[l.itemId] = t('purchasing.err.qtyPositive')
      else if (new Decimal(raw).gt(toDecimalSafe(l.returnableQty))) {
        out[l.itemId] = t('purchasing.dn.qtyTooHigh', { max: f.qty(l.returnableQty) })
      }
    }
    return out
  }, [lines, qty, t, f])

  const chosen = lines.filter((l) => {
    const raw = (qty[l.itemId] ?? '').trim()
    return DECIMAL_RE.test(raw) && new Decimal(raw).gt(0)
  })

  const { total } = useDocumentAmounts(
    chosen.map((l) => {
      const code = effectiveCode(l.itemId, l.taxRate)
      return {
        key: l.itemId,
        itemId: l.itemId,
        description: '',
        qty: qty[l.itemId] ?? '',
        unitPrice: l.unitCost,
        taxRate: code.rate,
        taxCodeId: code.id,
      }
    }),
    { side: 'purchase', currency, pricesIncludeTax }
  )

  const blockReason = !billId
    ? t('purchasing.dn.pickBill')
    : Object.keys(errors).length > 0
      ? t('purchasing.err.fixFields')
      : chosen.length === 0
        ? t('purchasing.dn.noQty')
        : null

  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    if (blockReason || busy) return
    setBusy(true)
    try {
      const issuedAtUtc = dateInputToEpochSeconds(date)
      const res = await window.api.createDebitNote({
        billId,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
        ...(issuedAtUtc !== null ? { issuedAtUtc } : {}),
        pricesIncludeTax,
        lines: chosen.map((l) => {
          const code = effectiveCode(l.itemId, l.taxRate)
          return {
            itemId: l.itemId,
            qty: (qty[l.itemId] ?? '').trim(),
            unitCost: l.unitCost,
            taxRate: code.rate,
            ...(code.id ? { taxCodeId: code.id } : {}),
            restock: restock[l.itemId] ?? true,
          }
        }),
      })
      if (!res.ok) {
        toast?.({
          title: t('error.generic'),
          description: purchasingErrorMessage(t, res),
          variant: 'destructive',
        })
        return
      }
      toast?.({ title: t('purchasing.dn.created') })
      onOpenChange(false)
      onCreated(res.debitNote)
    } catch (err) {
      toast?.({ title: t('error.generic'), description: errorText(err), variant: 'destructive' })
    } finally {
      setBusy(false)
    }
  }

  const billOptions = (selectableBills ?? []).map((b) => ({
    value: b.id,
    label: b.documentNumber ?? b.id,
    description: `${b.supplierName ?? ''} · ${f.money(b.total, b.currencyCode)}`,
  }))

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl" data-testid="purchasing-dn-dialog">
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{t('purchasing.dn.newTitle')}</DialogTitle>
            <DialogDescription>
              {selectedBill
                ? t('purchasing.dn.forBill', {
                    number: selectedBill.documentNumber ?? selectedBill.id,
                    supplier: selectedBill.supplierName ?? '',
                  })
                : t('purchasing.dn.newDesc')}
            </DialogDescription>
          </DialogHeader>

          {!bill && (
            <Field label={t('purchasing.bill')} required>
              {(p) => (
                <Combobox
                  {...p}
                  options={billOptions}
                  value={billId}
                  onChange={(v) => {
                    setBillId(v)
                    setQty({})
                  }}
                  placeholder={t('purchasing.dn.pickBill')}
                  testId="purchasing-dn-bill"
                />
              )}
            </Field>
          )}

          {loadError && (
            <p role="alert" className="text-sm text-destructive">
              {loadError}
            </p>
          )}

          {billId && (
            <div className="rounded-md border">
              <div className="grid grid-cols-[minmax(0,1fr)_150px_90px_90px_110px_70px] gap-2 border-b bg-muted/40 px-3 py-2 text-xs font-medium text-muted-foreground">
                <span>{t('sales.item')}</span>
                <span>{t('documents.taxCode')}</span>
                <span className="text-right">{t('purchasing.dn.billed')}</span>
                <span className="text-right">{t('purchasing.dn.returnable')}</span>
                <span className="text-right">{t('purchasing.dn.returnQty')}</span>
                <span className="text-center">{t('purchasing.dn.restock')}</span>
              </div>
              {loading ? (
                <p className="px-3 py-4 text-sm text-muted-foreground">
                  <LoadingText />
                </p>
              ) : lines.length === 0 ? (
                <p className="px-3 py-4 text-sm text-muted-foreground">
                  {t('purchasing.dn.nothingReturnable')}
                </p>
              ) : (
                <div className="max-h-72 divide-y overflow-y-auto">
                  {lines.map((l) => {
                    const none = toDecimalSafe(l.returnableQty).lte(0)
                    return (
                      <div
                        key={l.itemId}
                        className="grid grid-cols-[minmax(0,1fr)_150px_90px_90px_110px_70px] items-start gap-2 px-3 py-2 text-sm"
                      >
                        <div className="min-w-0">
                          <div className="truncate font-medium">{l.itemName ?? l.itemId}</div>
                          <div className="text-xs text-muted-foreground">
                            {f.money(l.unitCost, currency)} · {t('purchasing.taxPct')}{' '}
                            {f.qty(effectiveCode(l.itemId, l.taxRate).rate)}%
                          </div>
                        </div>
                        <TaxCodePicker
                          side="purchase"
                          value={
                            l.itemId in taxCodeByItem
                              ? taxCodeByItem[l.itemId]
                              : defaultPurchaseTaxCodeId
                          }
                          onChange={(codeId) =>
                            setTaxCodeByItem((prev) => ({ ...prev, [l.itemId]: codeId }))
                          }
                          disabled={none}
                          ariaLabel={`${t('documents.taxCode')} ${l.itemName ?? l.itemId}`}
                          testId={`purchasing-dn-line-tax-code-${l.itemId}`}
                        />
                        <span className="pt-1.5 text-right tabular-nums">{f.qty(l.billedQty)}</span>
                        <span className="pt-1.5 text-right tabular-nums">
                          {f.qty(l.returnableQty)}
                        </span>
                        <div>
                          <Input
                            inputMode="decimal"
                            value={qty[l.itemId] ?? ''}
                            placeholder="0"
                            disabled={none}
                            aria-label={t('purchasing.dn.returnQtyFor', {
                              item: l.itemName ?? l.itemId,
                            })}
                            aria-invalid={errors[l.itemId] ? true : undefined}
                            onChange={(e) =>
                              setQty((prev) => ({ ...prev, [l.itemId]: e.target.value }))
                            }
                            className="h-8 text-right tabular-nums"
                            data-testid={`purchasing-dn-qty-${l.itemId}`}
                          />
                          {errors[l.itemId] && (
                            <p role="alert" className="mt-0.5 text-xs text-destructive">
                              {errors[l.itemId]}
                            </p>
                          )}
                        </div>
                        <div className="flex justify-center pt-2">
                          <input
                            type="checkbox"
                            checked={restock[l.itemId] ?? true}
                            onChange={(e) =>
                              setRestock((prev) => ({ ...prev, [l.itemId]: e.target.checked }))
                            }
                            aria-label={t('purchasing.dn.restock')}
                            className="h-4 w-4"
                            data-testid={`purchasing-dn-restock-${l.itemId}`}
                          />
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {lines.length > 0 && (
            <div className="flex justify-between gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  setQty(
                    Object.fromEntries(
                      lines.map((l) => [l.itemId, toDecimalSafe(l.returnableQty).toFixed()])
                    )
                  )
                }
                data-testid="purchasing-dn-return-all"
              >
                {t('purchasing.dn.returnAll')}
              </Button>
              <div className="text-sm">
                <span className="text-muted-foreground">{t('purchasing.dn.totalReturn')}: </span>
                <span className="font-semibold tabular-nums" data-testid="purchasing-dn-total">
                  {f.money(total, currency)}
                </span>
              </div>
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-[160px_minmax(0,1fr)]">
            <Field label={t('purchasing.dn.date')}>
              <Input
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                data-testid="purchasing-dn-date"
              />
            </Field>
            <Field label={t('purchasing.dn.reason')}>
              <Input
                value={reason}
                maxLength={500}
                onChange={(e) => setReason(e.target.value)}
                placeholder={t('purchasing.dn.reasonPlaceholder')}
                data-testid="purchasing-dn-reason"
              />
            </Field>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              role="switch"
              aria-checked={pricesIncludeTax}
              checked={pricesIncludeTax}
              readOnly
              disabled
              data-testid="purchasing-dn-prices-include-tax"
            />
            {t('documents.pricesIncludeTax')}
            <span className="text-xs text-muted-foreground">{t('purchasing.dn.taxFromBill')}</span>
          </label>

          <DialogFooter className="items-center gap-2">
            {blockReason && billId && !loading && lines.length > 0 && (
              <span
                className="mr-auto text-xs text-muted-foreground"
                data-testid="purchasing-dn-why"
              >
                {blockReason}
              </span>
            )}
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              disabled={busy || blockReason !== null}
              title={blockReason ?? undefined}
              data-testid="purchasing-dn-submit"
            >
              {t('purchasing.dn.createDraft')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
