/** Winning a deal (customer and draft quotation) and losing one (reason). */
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { Input } from '@renderer/components/ui/input'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { Field } from '@renderer/pages/shared/Field'
import { useOptionalRoute } from '@renderer/router'
import type { CrmDeal } from '@shared/ipc-modules/crm'
import { useState } from 'react'
import { useAct } from './kit'

interface CloseDealProps {
  deal: CrmDeal
  onClose: () => void
  onDone: () => void
}

export function WinDealDialog({ deal, onClose, onDone }: CloseDealProps) {
  const t = useT()
  const act = useAct()
  const toast = useOptionalToast()?.toast
  const navigate = useOptionalRoute()?.navigate
  const [createQuote, setCreateQuote] = useState(true)

  async function win() {
    const res = await act(() => window.api.call('crm:winDeal', { id: deal.id, createQuote }))
    if (!res) return
    const { quoteId } = res
    toast?.({
      title: t('crm.win.done', { title: deal.title }),
      ...(quoteId && navigate
        ? {
            description: (
              <Button
                type="button"
                variant="link"
                size="sm"
                className="h-auto p-0"
                onClick={() => navigate('quoteDetail', { id: quoteId })}
                data-testid="crm-win-open-quote"
              >
                {t('crm.win.openQuote', { number: res.deal.quoteNumber ?? '' })}
              </Button>
            ),
          }
        : {}),
    })
    onDone()
  }

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('crm.win.title')}
      description={t(deal.customerId ? 'crm.win.body' : 'crm.win.bodyNewCustomer', {
        title: deal.title,
      })}
      confirmLabel={t('crm.action.win')}
      onConfirm={win}
      testId="crm-win"
    >
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="size-4 accent-primary"
          checked={createQuote}
          onChange={(e) => setCreateQuote(e.target.checked)}
          data-testid="crm-win-quote"
        />
        {t('crm.win.createQuote')}
      </label>
    </ConfirmDialog>
  )
}

export function LoseDealDialog({ deal, onClose, onDone }: CloseDealProps) {
  const t = useT()
  const act = useAct()
  const [reason, setReason] = useState('')

  async function lose() {
    const res = await act(() => window.api.call('crm:loseDeal', { id: deal.id, reason }))
    if (res) onDone()
  }

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('crm.lose.title')}
      description={t('crm.lose.body', { title: deal.title })}
      confirmLabel={t('crm.action.lose')}
      confirmDisabled={reason.trim() === ''}
      onConfirm={lose}
      testId="crm-lose"
    >
      <Field label={t('crm.lose.reason')} required>
        <Input
          value={reason}
          maxLength={300}
          onChange={(e) => setReason(e.target.value)}
          data-testid="crm-lose-reason"
        />
      </Field>
    </ConfirmDialog>
  )
}
