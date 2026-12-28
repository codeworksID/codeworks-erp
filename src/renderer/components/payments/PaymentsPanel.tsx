/**
 * PaymentsPanel — payments applied to an invoice / bill, with a two-step
 * "Batalkan pembayaran" (void) action per live payment.
 *
 * Posted documents that carry live payments cannot be voided until those
 * payments are reversed; this panel is where the operator does that.
 * Amounts / dates use the locale formatters; the cash/bank account is
 * shown when known.
 */
import { Button } from '@renderer/components/ui/button'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { Wallet } from 'lucide-react'
import { type ReactNode, useState } from 'react'

export interface PaymentListItem {
  id: string
  amount: string
  currencyCode: string
  paidAtUtc: number
  method: string | null
  reference: string | null
  voidedAtUtc?: number | null | undefined
  /** '1100' Kas / '1110' Bank (null on legacy rows). */
  cashAccountCode?: string | null | undefined
}

export interface PaymentsPanelProps {
  payments: readonly PaymentListItem[]
  onVoid: (paymentId: string) => void | Promise<void>
  busy?: boolean | undefined
  testIdPrefix: string
  /** Render the panel (with an empty message) even when there are no payments. */
  showEmpty?: boolean | undefined
  /** Header action (e.g. "Terima pembayaran" button). */
  action?: ReactNode
  /** Hide the void buttons (read-only users / void documents). */
  readOnly?: boolean | undefined
  className?: string | undefined
}

export function PaymentsPanel({
  payments,
  onVoid,
  busy,
  testIdPrefix,
  showEmpty,
  action,
  readOnly,
  className,
}: PaymentsPanelProps) {
  const t = useT()
  const f = useFormatters()
  const [confirmId, setConfirmId] = useState<string | null>(null)

  if (payments.length === 0 && !showEmpty) return null

  return (
    <div
      className={cn('flex flex-col gap-2 rounded-lg border bg-card p-4', className)}
      data-testid={`${testIdPrefix}-payments`}
    >
      <div className="flex items-center justify-between gap-2">
        <h4 className="flex items-center gap-2 text-sm font-semibold">
          <Wallet className="h-4 w-4 text-muted-foreground" />
          {t('payments.title')}
        </h4>
        {action}
      </div>
      {payments.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid={`${testIdPrefix}-payments-empty`}>
          {t('payments.empty')}
        </p>
      ) : (
        <ul className="flex flex-col divide-y text-sm">
          {payments.map((p) => {
            const voided = p.voidedAtUtc !== null && p.voidedAtUtc !== undefined
            const account =
              p.cashAccountCode === '1100' || p.cashAccountCode === '1110'
                ? t(`documents.payment.accountName.${p.cashAccountCode}`)
                : null
            const meta = [f.date(p.paidAtUtc), account, p.method, p.reference]
              .filter(Boolean)
              .join(' · ')
            return (
              <li
                key={p.id}
                className="flex items-center justify-between gap-2 py-2"
                data-testid={`${testIdPrefix}-payment-${p.id}`}
              >
                <div
                  className={cn('flex flex-col', voided && 'text-muted-foreground line-through')}
                >
                  <span className="font-medium tabular-nums">
                    {f.money(p.amount, p.currencyCode)}
                  </span>
                  <span className="text-xs text-muted-foreground">{meta}</span>
                </div>
                {voided ? (
                  <span className="text-xs font-medium text-muted-foreground">
                    {t('payments.voided')}
                  </span>
                ) : readOnly ? null : confirmId === p.id ? (
                  <div className="flex gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => setConfirmId(null)}
                    >
                      {t('common.cancel')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      disabled={busy}
                      data-testid={`${testIdPrefix}-payment-void-confirm-${p.id}`}
                      onClick={() => {
                        setConfirmId(null)
                        void onVoid(p.id)
                      }}
                    >
                      {t('payments.confirmVoid')}
                    </Button>
                  </div>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="text-destructive"
                    disabled={busy}
                    data-testid={`${testIdPrefix}-payment-void-${p.id}`}
                    onClick={() => setConfirmId(p.id)}
                  >
                    {t('payments.void')}
                  </Button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
