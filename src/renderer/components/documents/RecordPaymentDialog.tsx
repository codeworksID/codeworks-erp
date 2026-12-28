/**
 * RecordPaymentDialog — record one payment against ONE invoice / bill.
 *
 * Defaults: amount = the full outstanding balance, date = today, account =
 * Bank (1110). Enter submits; amount must be > 0 and ≤ balance. For
 * foreign-currency documents the IDR value at the locked rate is previewed.
 *
 * `onSubmit` receives canonical values and returns true (or nothing) on
 * success — the dialog then closes — or false to stay open (the caller
 * shows its own error toast).
 *
 * @example
 * <RecordPaymentDialog open={open} onOpenChange={setOpen} side="sales"
 *   documentNumber={inv.documentNumber} currency={inv.currencyCode}
 *   balance={inv.balanceDue} fxRate={inv.fxRateLocked}
 *   onSubmit={async (v) => { const r = await window.api.recordPayment({ … }); return r.ok }} />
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
import { useT } from '@renderer/i18n/LocaleProvider'
import {
  dateInputToEpochSeconds,
  toDateInputValue,
  toDecimalSafe,
  useFormatters,
} from '@renderer/lib/format'
import { toIdr } from '@renderer/lib/fx'
import { Field } from '@renderer/pages/shared/Field'
import { baseCurrency } from '@renderer/state/Region'
import type { CashAccountCode } from '@shared/ipc'
import { type FormEvent, useEffect, useState } from 'react'
import { CASH_ACCOUNT_OPTIONS, DEFAULT_CASH_ACCOUNT, type DocumentSide } from './constants'

export interface RecordPaymentValues {
  /** Canonical decimal string in the document currency. */
  amount: string
  /** Payment date, epoch seconds (local midnight of the picked day). */
  paidAtUtc: number
  cashAccountCode: CashAccountCode
  method?: string | undefined
  reference?: string | undefined
}

export interface RecordPaymentDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** sales → "Terima Pembayaran"; purchase → "Bayar Tagihan". */
  side: DocumentSide
  documentNumber: string
  currency: string
  /** Outstanding balance (document currency) — the default amount and the max. */
  balance: string
  /** Locked rate for the IDR preview (foreign currency only). */
  fxRate?: string | null | undefined
  onSubmit: (values: RecordPaymentValues) => Promise<boolean | undefined> | boolean | undefined
  /** "Today" (tests). */
  now?: Date | undefined
  testId?: string | undefined
}

export function RecordPaymentDialog({
  open,
  onOpenChange,
  side,
  documentNumber,
  currency,
  balance,
  fxRate,
  onSubmit,
  now,
  testId = 'record-payment',
}: RecordPaymentDialogProps) {
  const t = useT()
  const f = useFormatters()
  const [amount, setAmount] = useState('')
  const [date, setDate] = useState('')
  const [account, setAccount] = useState<CashAccountCode>(DEFAULT_CASH_ACCOUNT)
  // Every active cash / bank account; Kas / Bank until the list loads.
  const [accounts, setAccounts] = useState<ReadonlyArray<{ code: string; name: string | null }>>(
    CASH_ACCOUNT_OPTIONS.map((code) => ({ code, name: null }))
  )
  const [method, setMethod] = useState('')
  const [reference, setReference] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const [busy, setBusy] = useState(false)

  // Reset to the defaults every time the dialog opens.
  useEffect(() => {
    if (!open) return
    setAmount(toDecimalSafe(balance).toFixed())
    setDate(toDateInputValue(now ?? new Date()))
    setAccount(DEFAULT_CASH_ACCOUNT)
    setMethod('')
    setReference('')
    setSubmitted(false)
  }, [open, balance, now])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    void Promise.resolve()
      .then(() => window.api.call('cashAccounts:list', {}))
      .then((res) => {
        if (cancelled || !res.ok || res.accounts.length === 0) return
        setAccounts(res.accounts.map((a) => ({ code: a.code, name: a.name })))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [open])

  const amt = toDecimalSafe(amount)
  const max = toDecimalSafe(balance)
  const amountError = !submitted
    ? null
    : amount === '' || amt.lte(0)
      ? t('documents.payment.amountRequired')
      : amt.gt(max)
        ? t('documents.payment.amountExceeds', { max: f.money(balance, currency) })
        : null
  const dateError =
    submitted && dateInputToEpochSeconds(date) === null ? t('documents.payment.dateRequired') : null
  const idr = currency !== baseCurrency() && amount ? toIdr(amount, fxRate) : null

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setSubmitted(true)
    const paidAtUtc = dateInputToEpochSeconds(date)
    if (amount === '' || amt.lte(0) || amt.gt(max) || paidAtUtc === null) return
    setBusy(true)
    try {
      const ok = await onSubmit({
        amount: amt.toFixed(),
        paidAtUtc,
        cashAccountCode: account,
        ...(method.trim() ? { method: method.trim() } : {}),
        ...(reference.trim() ? { reference: reference.trim() } : {}),
      })
      if (ok !== false) onOpenChange(false)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="sm:max-w-md" data-testid={testId}>
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4" noValidate>
          <DialogHeader>
            <DialogTitle>
              {side === 'sales'
                ? t('documents.payment.titleReceive')
                : t('documents.payment.titlePay')}
            </DialogTitle>
            <DialogDescription>
              {t('documents.payment.description', {
                number: documentNumber,
                balance: f.money(balance, currency),
              })}
            </DialogDescription>
          </DialogHeader>
          <Field
            label={t('documents.payment.amount')}
            required
            error={amountError}
            hint={
              idr
                ? t('documents.payment.idrPreview', { amount: f.money(idr, baseCurrency()) })
                : undefined
            }
          >
            <MoneyInput
              value={amount}
              onChange={setAmount}
              currency={currency}
              autoFocus
              data-testid={`${testId}-amount`}
            />
          </Field>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={t('documents.payment.date')} required error={dateError}>
              <Input
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                data-testid={`${testId}-date`}
              />
            </Field>
            <Field label={t('documents.payment.account')}>
              <Select value={account} onValueChange={(v) => setAccount(v as CashAccountCode)}>
                <SelectTrigger data-testid={`${testId}-account`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {accounts.map(({ code, name }) => (
                    <SelectItem key={code} value={code} data-testid={`${testId}-account-${code}`}>
                      {(CASH_ACCOUNT_OPTIONS as readonly string[]).includes(code)
                        ? t(`documents.payment.accountName.${code}`)
                        : `${code} · ${name ?? ''}`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label={t('documents.payment.method')}>
              <Input
                value={method}
                onChange={(e) => setMethod(e.target.value)}
                placeholder={t('documents.payment.methodPlaceholder')}
                data-testid={`${testId}-method`}
              />
            </Field>
            <Field label={t('documents.payment.reference')}>
              <Input
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                data-testid={`${testId}-reference`}
              />
            </Field>
          </div>
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={busy} data-testid={`${testId}-submit`}>
              {side === 'sales'
                ? t('documents.payment.submitReceive')
                : t('documents.payment.submit')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
