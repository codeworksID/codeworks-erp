/** Approved claims the company still owes (admins). */
import { Button } from '@renderer/components/ui/button'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import { useBaseCurrency } from '@renderer/state/Region'
import type { ExpenseClaim } from '@shared/ipc-modules/expenses'
import { useCallback, useState } from 'react'
import { useHrData } from '../kit'
import { ClaimDialog } from './ClaimDialog'
import { ClaimsTable } from './ClaimsTable'
import { MoneyMoveDialog } from './MoneyMoveDialog'

export function ClaimsToPayTab() {
  const t = useT()
  const f = useFormatters()
  const currency = useBaseCurrency()
  const { data, error, loading, reload } = useHrData(
    useCallback(() => window.api.call('expenses:listClaims', { status: 'approved' }), [])
  )
  const [viewing, setViewing] = useState<string | null>(null)
  const [paying, setPaying] = useState<ExpenseClaim | null>(null)

  if (error) return <ErrorNotice message={error} testId="expense-pay-load-error" />
  return (
    <>
      <ClaimsTable
        claims={data?.claims ?? []}
        loading={loading}
        showEmployee
        onOpen={(claim) => setViewing(claim.id)}
        actions={(claim) => (
          <Button
            size="sm"
            onClick={() => setPaying(claim)}
            data-testid={`expense-pay-${claim.id}`}
          >
            {t('hr.expense.pay')}
          </Button>
        )}
      />
      {viewing && (
        <ClaimDialog
          claimId={viewing}
          onClose={() => setViewing(null)}
          onChanged={() => void reload()}
        />
      )}
      {paying && (
        <MoneyMoveDialog
          title={t('hr.expense.payTitle')}
          description={t('hr.expense.claimLine', {
            name: paying.employeeName,
            title: paying.title,
            amount: f.money(paying.payable, currency),
          })}
          confirmLabel={t('hr.expense.pay')}
          request={({ cashAccountCode, atUtc }) =>
            window.api.call('expenses:payClaim', {
              id: paying.id,
              cashAccountCode,
              paidAtUtc: atUtc,
            })
          }
          onClose={() => setPaying(null)}
          onDone={() => {
            setPaying(null)
            void reload()
          }}
          testId="expense-pay"
        />
      )}
    </>
  )
}
