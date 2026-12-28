/**
 * Money leaves or enters a cash or bank account: paying a claim, handing
 * out an advance or taking one back. A refusal shows in the dialog.
 */
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { Input } from '@renderer/components/ui/input'
import { MoneyInput } from '@renderer/components/ui/money-input'
import { useT } from '@renderer/i18n/LocaleProvider'
import { toDecimalSafe } from '@renderer/lib/format'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import { Field } from '@renderer/pages/shared/Field'
import type { ApiResult } from '@renderer/pages/shared/moduleData'
import { useBaseCurrency } from '@renderer/state/Region'
import { type ReactNode, useState } from 'react'
import { epochOf, nowEpoch, useClock, useHrForm } from '../kit'
import { CashAccountField, useCashAccount } from './CashAccountField'

export function MoneyMoveDialog({
  title,
  description,
  confirmLabel,
  startAmount,
  incomplete = false,
  request,
  onClose,
  onDone,
  children,
  testId,
}: {
  title: string
  description: string
  confirmLabel: string
  /** Ask for the amount, starting from this one; leave out when it is fixed. */
  startAmount?: string
  /** Something in `children` still has to be filled in. */
  incomplete?: boolean
  request: (move: { cashAccountCode: string; atUtc: number; amount: string }) => Promise<ApiResult>
  onClose: () => void
  onDone: () => void
  children?: ReactNode
  testId: string
}) {
  const t = useT()
  const form = useHrForm()
  const clock = useClock()
  const cash = useCashAccount()
  const currency = useBaseCurrency()
  const [date, setDate] = useState(() => clock.dateOf(nowEpoch()))
  const [amount, setAmount] = useState(startAmount ?? '')
  const asksAmount = startAmount !== undefined
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={title}
      description={description}
      confirmLabel={confirmLabel}
      confirmDisabled={
        incomplete ||
        cash.code === '' ||
        date === '' ||
        (asksAmount && !toDecimalSafe(amount).gt(0))
      }
      onConfirm={async () => {
        const done = await form.submit(() =>
          request({ cashAccountCode: cash.code, atUtc: epochOf(clock, date), amount })
        )
        if (done) onDone()
      }}
      testId={testId}
    >
      {children}
      {asksAmount && (
        <Field label={t('hr.field.amount')} required>
          <MoneyInput
            value={amount}
            currency={currency}
            onChange={setAmount}
            data-testid={`${testId}-amount`}
          />
        </Field>
      )}
      <CashAccountField cash={cash} />
      <Field label={t('hr.field.date')} required>
        <Input
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          data-testid={`${testId}-date`}
        />
      </Field>
      {form.error && <ErrorNotice message={form.error} testId={`${testId}-error`} />}
    </ConfirmDialog>
  )
}
