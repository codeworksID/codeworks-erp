/**
 * PartyPaymentDialog — "Terima Pembayaran" (customer) / "Bayar Tagihan"
 * (supplier): one receipt / payment split over several open invoices or
 * bills in a single transaction.
 *
 *   - Loads the party's open documents (listOpenInvoices / listOpenBills).
 *   - "Jumlah" defaults to the total open balance and is auto-allocated
 *     oldest due date first; every row's allocation stays editable.
 *   - Date defaults to today; cash account Kas (1100) / Bank (1110).
 *   - Documents in other currencies are grouped: one currency per payment.
 *   - Submits recordCustomerReceipt / recordSupplierPayment; business errors
 *     are mapped to translated toasts.
 */

import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { MoneyInput } from '@renderer/components/ui/money-input'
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
import { dateInputToEpochSeconds, toDateInputValue, useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import { Field } from '@renderer/pages/shared/Field'
import { baseCurrency } from '@renderer/state/Region'
import Decimal from 'decimal.js'
import { ListChecks } from 'lucide-react'
import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react'
import {
  adapterFor,
  autoAllocate,
  type OpenDocument,
  type PartyKind,
  startOfTodaySeconds,
  sumDecimals,
} from './partyConfig'

export interface PartyPaymentDialogProps {
  kind: PartyKind
  partyId: string
  partyName: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Called after a successful receipt / payment. */
  onDone?: () => void
  /** "Today" for defaults (tests). */
  now?: Date
}

function dec(v: string): Decimal {
  try {
    return new Decimal(v || '0')
  } catch {
    return new Decimal(0)
  }
}

/** Epoch seconds for the chosen date: "now" when it is today, else its first moment. */
export function paymentDateToEpoch(dateInput: string, now: Date = new Date()): number | null {
  if (dateInput === toDateInputValue(now)) return Math.floor(now.getTime() / 1000)
  return dateInputToEpochSeconds(dateInput)
}

export function PartyPaymentDialog({
  kind,
  partyId,
  partyName,
  open,
  onOpenChange,
  onDone,
  now,
}: PartyPaymentDialogProps) {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast
  const adapter = adapterFor(kind)
  const isCustomer = kind === 'customer'

  const [docs, setDocs] = useState<OpenDocument[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [currency, setCurrency] = useState(baseCurrency())
  const [amount, setAmount] = useState('')
  const [alloc, setAlloc] = useState<Record<string, string>>({})
  const [date, setDate] = useState(() => toDateInputValue(now ?? new Date()))
  const [cashAccount, setCashAccount] = useState<'1100' | '1110'>('1110')
  const [reference, setReference] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  const currencies = useMemo(() => [...new Set(docs.map((d) => d.currencyCode))], [docs])
  const shown = useMemo(() => docs.filter((d) => d.currencyCode === currency), [docs, currency])
  const openTotal = useMemo(() => sumDecimals(shown.map((d) => d.balanceDue)), [shown])
  const allocatedTotal = useMemo(
    () => sumDecimals(shown.map((d) => alloc[d.id] ?? '0')),
    [shown, alloc]
  )

  const applyAuto = useCallback((value: string, list: OpenDocument[]) => {
    setAlloc(autoAllocate(list, value))
  }, [])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    setFormError(null)
    setReference('')
    setDate(toDateInputValue(now ?? new Date()))
    void adapter
      .openDocuments(partyId)
      .then((list) => {
        if (cancelled) return
        setDocs(list)
        const cur = list.some((d) => d.currencyCode === baseCurrency())
          ? baseCurrency()
          : (list[0]?.currencyCode ?? baseCurrency())
        setCurrency(cur)
        const own = list.filter((d) => d.currencyCode === cur)
        const total = sumDecimals(own.map((d) => d.balanceDue))
        setAmount(total)
        setAlloc(autoAllocate(own, total))
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(plainError(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, partyId, adapter, now])

  const onCurrencyChange = (cur: string) => {
    setCurrency(cur)
    const own = docs.filter((d) => d.currencyCode === cur)
    const total = sumDecimals(own.map((d) => d.balanceDue))
    setAmount(total)
    applyAuto(total, own)
  }

  const onAmountChange = (v: string) => {
    setAmount(v)
    applyAuto(v, shown)
  }

  const onRowChange = (id: string, v: string) => {
    const next = { ...alloc, [id]: v || '0' }
    setAlloc(next)
    setAmount(sumDecimals(shown.map((d) => next[d.id] ?? '0')))
  }

  const rowErrors = useMemo(() => {
    const out: Record<string, boolean> = {}
    for (const d of shown) {
      const a = dec(alloc[d.id] ?? '0')
      out[d.id] = a.isNegative() || a.gt(dec(d.balanceDue))
    }
    return out
  }, [shown, alloc])

  const overAmount = dec(amount).gt(dec(openTotal))
  const hasRowError = Object.values(rowErrors).some(Boolean)
  const nothingAllocated = !dec(allocatedTotal).gt(0)
  const dateEpoch = paymentDateToEpoch(date, now ?? new Date())
  const disabledReason = loading
    ? null
    : shown.length === 0
      ? isCustomer
        ? t('masters.pay.noOpenInvoices')
        : t('masters.pay.noOpenBills')
      : hasRowError
        ? t('masters.pay.rowExceeds')
        : nothingAllocated
          ? t('masters.pay.nothingAllocated')
          : dateEpoch === null
            ? t('masters.pay.dateRequired')
            : null

  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    if (disabledReason || submitting || dateEpoch === null) return
    setSubmitting(true)
    setFormError(null)
    try {
      const allocations = shown
        .map((d) => ({ id: d.id, amount: dec(alloc[d.id] ?? '0') }))
        .filter((a) => a.amount.gt(0))
      const common = {
        paidAtUtc: dateEpoch,
        cashAccountCode: cashAccount,
        method: cashAccount === '1100' ? 'cash' : 'bank_transfer',
        ...(reference.trim() ? { reference: reference.trim() } : {}),
      }
      const res = isCustomer
        ? await window.api.recordCustomerReceipt({
            customerId: partyId,
            ...common,
            allocations: allocations.map((a) => ({ invoiceId: a.id, amount: a.amount.toFixed() })),
          })
        : await window.api.recordSupplierPayment({
            supplierId: partyId,
            ...common,
            allocations: allocations.map((a) => ({ billId: a.id, amount: a.amount.toFixed() })),
          })
      if (!res.ok) {
        const msg = businessErrorMessage(t, res)
        setFormError(msg)
        toast?.({ title: t('masters.pay.failed'), description: msg, variant: 'destructive' })
        return
      }
      toast?.({
        title: isCustomer ? t('masters.pay.receiptSaved') : t('masters.pay.paymentSaved'),
        description: t('masters.pay.savedDetail', {
          amount: f.money(allocatedTotal, currency),
          count: allocations.length,
        }),
      })
      onOpenChange(false)
      onDone?.()
    } catch (err) {
      const msg = plainError(err)
      setFormError(msg)
      toast?.({ title: t('masters.pay.failed'), description: msg, variant: 'destructive' })
    } finally {
      setSubmitting(false)
    }
  }

  const today = startOfTodaySeconds(now ?? new Date())

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-3xl max-h-[90vh] overflow-y-auto"
        data-testid="party-payment-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {isCustomer ? t('masters.pay.receiveTitle') : t('masters.pay.payTitle')}
          </DialogTitle>
          <DialogDescription>
            {isCustomer
              ? t('masters.pay.receiveDesc', { name: partyName })
              : t('masters.pay.payDesc', { name: partyName })}
          </DialogDescription>
        </DialogHeader>

        <form className="flex flex-col gap-4" onSubmit={(e) => void submit(e)}>
          <div className="grid gap-3 sm:grid-cols-4">
            <Field label={t('masters.pay.date')} required>
              <Input
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                data-testid="party-payment-date"
              />
            </Field>
            <Field label={t('masters.pay.account')}>
              {(p) => (
                <Select
                  value={cashAccount}
                  onValueChange={(v) => setCashAccount(v as '1100' | '1110')}
                >
                  <SelectTrigger id={p.id} data-testid="party-payment-account">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="1110">{t('masters.pay.accountBank')}</SelectItem>
                    <SelectItem value="1100">{t('masters.pay.accountCash')}</SelectItem>
                  </SelectContent>
                </Select>
              )}
            </Field>
            <Field label={t('masters.pay.reference')} className="sm:col-span-2">
              <Input
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                placeholder={t('masters.pay.referencePlaceholder')}
                maxLength={200}
                data-testid="party-payment-reference"
              />
            </Field>
          </div>

          <div className="grid gap-3 sm:grid-cols-4 sm:items-end">
            {currencies.length > 1 && (
              <Field label={t('masters.pay.currency')}>
                {(p) => (
                  <Select value={currency} onValueChange={onCurrencyChange}>
                    <SelectTrigger id={p.id} data-testid="party-payment-currency">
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
            )}
            <Field
              label={isCustomer ? t('masters.pay.amountReceived') : t('masters.pay.amountPaid')}
              hint={t('masters.pay.openTotal', { amount: f.money(openTotal, currency) })}
              error={overAmount ? t('masters.pay.amountExceeds') : undefined}
              className="sm:col-span-2"
            >
              <MoneyInput
                value={amount}
                onChange={onAmountChange}
                currency={currency}
                data-testid="party-payment-amount"
              />
            </Field>
            <Button
              type="button"
              variant="outline"
              onClick={() => onAmountChange(openTotal)}
              data-testid="party-payment-pay-all"
            >
              <ListChecks className="h-4 w-4" aria-hidden />
              {t('masters.pay.payAll')}
            </Button>
          </div>

          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-sm" data-testid="party-payment-table">
              <thead className="bg-muted/50 text-xs text-muted-foreground">
                <tr className="border-b">
                  <th className="px-3 py-2 text-left font-medium">{t('masters.doc.number')}</th>
                  <th className="px-3 py-2 text-left font-medium">{t('masters.doc.date')}</th>
                  <th className="px-3 py-2 text-left font-medium">{t('masters.doc.dueDate')}</th>
                  <th className="px-3 py-2 text-right font-medium">{t('masters.doc.balance')}</th>
                  <th className="w-44 px-3 py-2 text-right font-medium">
                    {t('masters.pay.allocation')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr>
                    <td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">
                      <LoadingText />
                    </td>
                  </tr>
                ) : shown.length === 0 ? (
                  <tr>
                    <td
                      colSpan={5}
                      className="px-3 py-6 text-center text-muted-foreground"
                      data-testid="party-payment-empty"
                    >
                      {loadError ??
                        (isCustomer
                          ? t('masters.pay.noOpenInvoices')
                          : t('masters.pay.noOpenBills'))}
                    </td>
                  </tr>
                ) : (
                  shown.map((d) => {
                    const overdue = d.dueAtUtc !== null && d.dueAtUtc < today
                    return (
                      <tr
                        key={d.id}
                        className="border-b last:border-0"
                        data-testid={`party-payment-row-${d.id}`}
                      >
                        <td className="px-3 py-1.5 font-mono text-xs">{d.documentNumber ?? '–'}</td>
                        <td className="px-3 py-1.5 whitespace-nowrap">
                          {f.date(d.issuedAtUtc) || '–'}
                        </td>
                        <td
                          className={cn(
                            'px-3 py-1.5 whitespace-nowrap',
                            overdue && 'font-medium text-red-600 dark:text-red-400'
                          )}
                        >
                          {f.date(d.dueAtUtc) || '–'}
                        </td>
                        <td className="px-3 py-1.5 text-right tabular-nums">
                          {f.money(d.balanceDue, d.currencyCode)}
                        </td>
                        <td className="px-3 py-1">
                          <MoneyInput
                            value={alloc[d.id] ?? '0'}
                            currency={d.currencyCode}
                            hideCurrency
                            onChange={(v) => onRowChange(d.id, v)}
                            aria-label={t('masters.pay.allocationFor', {
                              number: d.documentNumber ?? '',
                            })}
                            aria-invalid={rowErrors[d.id] ? true : undefined}
                            className={cn(
                              'h-8 text-right',
                              rowErrors[d.id] && 'border-destructive'
                            )}
                            data-testid={`party-payment-alloc-${d.id}`}
                          />
                        </td>
                      </tr>
                    )
                  })
                )}
              </tbody>
              {shown.length > 0 && (
                <tfoot>
                  <tr className="border-t bg-muted/30 font-semibold">
                    <td colSpan={3} className="px-3 py-2">
                      {t('masters.pay.totalAllocated')}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {f.money(openTotal, currency)}
                    </td>
                    <td
                      className="px-3 py-2 text-right tabular-nums"
                      data-testid="party-payment-total"
                    >
                      {f.money(allocatedTotal, currency)}
                    </td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>

          {formError && (
            <div
              role="alert"
              className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              {formError}
            </div>
          )}

          <DialogFooter className="flex-wrap items-center gap-2">
            {disabledReason && (
              <p
                className="mr-auto text-xs text-muted-foreground"
                data-testid="party-payment-disabled-reason"
              >
                {disabledReason}
              </p>
            )}
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              disabled={disabledReason !== null || submitting}
              data-testid="party-payment-submit"
            >
              {submitting
                ? t('common.saving')
                : isCustomer
                  ? t('masters.pay.submitReceipt')
                  : t('masters.pay.submitPayment')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
