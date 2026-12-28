/** Everyone's claims with filters; posted ones can be voided (admins). */
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { useT } from '@renderer/i18n/LocaleProvider'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import type { ExpenseClaim, ExpenseClaimStatus } from '@shared/ipc-modules/expenses'
import { Plus } from 'lucide-react'
import { useCallback, useState } from 'react'
import { EmployeeField, StatusField, useAct, useEmployees, useHrData } from '../kit'
import { ClaimDialog } from './ClaimDialog'
import { ClaimsTable } from './ClaimsTable'

const STATUSES = [
  'draft',
  'submitted',
  'approved',
  'paid',
  'rejected',
  'cancelled',
  'void',
] as const

export function AllClaimsTab() {
  const t = useT()
  const act = useAct()
  const employees = useEmployees()
  const [employeeId, setEmployeeId] = useState('')
  const [status, setStatus] = useState<ExpenseClaimStatus | ''>('')
  const [open, setOpen] = useState<{ claimId: string | null } | null>(null)
  const [voiding, setVoiding] = useState<ExpenseClaim | null>(null)
  const { data, error, loading, reload } = useHrData(
    useCallback(
      () =>
        window.api.call('expenses:listClaims', {
          ...(employeeId ? { employeeId } : {}),
          ...(status ? { status } : {}),
        }),
      [employeeId, status]
    )
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="expenses-all">
      <div className="flex flex-wrap items-end gap-3">
        <EmployeeField
          employees={employees}
          value={employeeId}
          onChange={setEmployeeId}
          className="w-64"
          testId="expenses-all-employee"
        />
        <StatusField
          statuses={STATUSES}
          value={status}
          onChange={setStatus}
          testId="expenses-all-status"
        />
        <Button
          size="sm"
          className="ml-auto"
          onClick={() => setOpen({ claimId: null })}
          data-testid="expenses-all-new"
        >
          <Plus className="size-4" aria-hidden />
          {t('hr.expense.new')}
        </Button>
      </div>
      {error ? (
        <ErrorNotice message={error} testId="expenses-all-error" />
      ) : (
        <ClaimsTable
          claims={data?.claims ?? []}
          loading={loading}
          showEmployee
          onOpen={(claim) => setOpen({ claimId: claim.id })}
          actions={(claim) =>
            (claim.status === 'approved' || claim.status === 'paid') && (
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive hover:text-destructive"
                onClick={() => setVoiding(claim)}
                data-testid={`expense-void-${claim.id}`}
              >
                {t('hr.expense.void')}
              </Button>
            )
          }
        />
      )}
      {open && (
        <ClaimDialog
          claimId={open.claimId}
          employees={employees}
          onClose={() => setOpen(null)}
          onChanged={() => void reload()}
        />
      )}
      {voiding && (
        <ConfirmDialog
          open
          onOpenChange={(next) => !next && setVoiding(null)}
          title={t('hr.expense.voidTitle')}
          description={t('hr.expense.voidBody', { title: voiding.title })}
          variant="destructive"
          confirmLabel={t('hr.expense.void')}
          onConfirm={async () => {
            const { id } = voiding
            if (!(await act(() => window.api.call('expenses:voidClaim', { id })))) return
            setVoiding(null)
            await reload()
          }}
          testId="expense-void"
        />
      )}
    </div>
  )
}
