/** Claims waiting for a decision (admins). Approving posts the expense. */
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import { Field } from '@renderer/pages/shared/Field'
import { useBaseCurrency } from '@renderer/state/Region'
import type { ExpenseClaim } from '@shared/ipc-modules/expenses'
import { useCallback, useState } from 'react'
import { type Decision, DecisionDialog, epochOf, nowEpoch, useClock, useHrData } from '../kit'
import { ClaimDialog } from './ClaimDialog'
import { ClaimsTable } from './ClaimsTable'

export function ClaimApprovalsTab() {
  const t = useT()
  const { data, error, loading, reload } = useHrData(
    useCallback(() => window.api.call('expenses:listClaims', { status: 'submitted' }), [])
  )
  const [viewing, setViewing] = useState<string | null>(null)
  const [deciding, setDeciding] = useState<{ claim: ExpenseClaim; decision: Decision } | null>(null)

  if (error) return <ErrorNotice message={error} testId="expense-approvals-error" />
  return (
    <>
      <ClaimsTable
        claims={data?.claims ?? []}
        loading={loading}
        showEmployee
        onOpen={(claim) => setViewing(claim.id)}
        actions={(claim) => (
          <>
            <Button
              size="sm"
              onClick={() => setDeciding({ claim, decision: 'approve' })}
              data-testid={`expense-approve-${claim.id}`}
            >
              {t('hr.decide.approve')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setDeciding({ claim, decision: 'reject' })}
              data-testid={`expense-reject-${claim.id}`}
            >
              {t('hr.decide.reject')}
            </Button>
          </>
        )}
      />
      {viewing && (
        <ClaimDialog
          claimId={viewing}
          onClose={() => setViewing(null)}
          onChanged={() => void reload()}
        />
      )}
      {deciding && (
        <DecideClaimDialog
          {...deciding}
          onClose={() => setDeciding(null)}
          onDone={() => {
            setDeciding(null)
            void reload()
          }}
        />
      )}
    </>
  )
}

function DecideClaimDialog({
  claim,
  decision,
  onClose,
  onDone,
}: {
  claim: ExpenseClaim
  decision: Decision
  onClose: () => void
  onDone: () => void
}) {
  const t = useT()
  const f = useFormatters()
  const clock = useClock()
  const currency = useBaseCurrency()
  const [date, setDate] = useState(() => clock.dateOf(nowEpoch()))
  const isApproval = decision === 'approve'
  return (
    <DecisionDialog
      decision={decision}
      title={t(`hr.expense.${decision}Title`)}
      description={t('hr.expense.claimLine', {
        name: claim.employeeName,
        title: claim.title,
        amount: f.money(claim.total, currency),
      })}
      request={(note) =>
        window.api.call('expenses:decideClaim', {
          id: claim.id,
          decision,
          note,
          ...(isApproval ? { approvedAtUtc: epochOf(clock, date) } : {}),
        })
      }
      onClose={onClose}
      onDone={onDone}
      testId="expense-decide"
    >
      {isApproval && (
        <Field label={t('hr.expense.approvalDate')} required>
          <Input
            type="date"
            value={date}
            // Posting needs a date; keep the last one when it is cleared.
            onChange={(e) => e.target.value && setDate(e.target.value)}
            data-testid="expense-decide-date"
          />
        </Field>
      )}
    </DecisionDialog>
  )
}
