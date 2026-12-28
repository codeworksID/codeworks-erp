/** The signed-in user's claims and what they still hold of cash advances. */
import { Button } from '@renderer/components/ui/button'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import { useBaseCurrency } from '@renderer/state/Region'
import type { HrEmployee } from '@shared/ipc-modules/hr'
import { Plus } from 'lucide-react'
import { useCallback, useState } from 'react'
import { useHrData, WithOwnEmployee } from '../kit'
import { ClaimDialog } from './ClaimDialog'
import { ClaimsTable } from './ClaimsTable'
import { sumOf } from './claimLines'

export function MyClaimsTab() {
  return <WithOwnEmployee>{(employee) => <MyClaims employee={employee} />}</WithOwnEmployee>
}

function MyClaims({ employee }: { employee: HrEmployee }) {
  const t = useT()
  const f = useFormatters()
  const currency = useBaseCurrency()
  // The employee is named so an admin sees their own claims here, not everyone's.
  const { data, error, loading, reload } = useHrData(
    useCallback(
      () => window.api.call('expenses:listClaims', { employeeId: employee.id }),
      [employee.id]
    )
  )
  const { data: advanceData } = useHrData(
    useCallback(
      () => window.api.call('expenses:listAdvances', { employeeId: employee.id, status: 'open' }),
      [employee.id]
    )
  )
  const [open, setOpen] = useState<{ claimId: string | null } | null>(null)
  const advances = advanceData?.advances ?? []

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="expenses-mine">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          {advances.length > 0 &&
            t('hr.expense.advanceHeld', {
              amount: f.money(sumOf(advances.map((a) => a.open)), currency),
            })}
        </p>
        <Button size="sm" onClick={() => setOpen({ claimId: null })} data-testid="expense-new">
          <Plus className="size-4" aria-hidden />
          {t('hr.expense.new')}
        </Button>
      </div>
      {error ? (
        <ErrorNotice message={error} testId="expenses-mine-error" />
      ) : (
        <ClaimsTable
          claims={data?.claims ?? []}
          loading={loading}
          onOpen={(claim) => setOpen({ claimId: claim.id })}
        />
      )}
      {open && (
        <ClaimDialog
          claimId={open.claimId}
          employeeId={employee.id}
          onClose={() => setOpen(null)}
          onChanged={() => void reload()}
        />
      )}
    </div>
  )
}
