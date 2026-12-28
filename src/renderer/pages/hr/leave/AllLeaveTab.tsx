/** Everyone's leave with filters; admins may also ask on someone's behalf. */
import { Button } from '@renderer/components/ui/button'
import { useT } from '@renderer/i18n/LocaleProvider'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import type { LeaveRequest, LeaveStatus } from '@shared/ipc-modules/hr'
import { Plus } from 'lucide-react'
import { useCallback, useState } from 'react'
import {
  EmployeeField,
  nowEpoch,
  StatusField,
  useClock,
  useEmployees,
  useHrData,
  YearField,
} from '../kit'
import { LeaveRequestDialog } from './LeaveRequestDialog'
import { LeaveRequestsTable } from './LeaveRequestsTable'
import { CancelLeaveDialog } from './MyLeaveTab'

const STATUSES = ['submitted', 'approved', 'rejected', 'cancelled'] as const

export function AllLeaveTab() {
  const t = useT()
  const clock = useClock()
  const employees = useEmployees()
  const [year, setYear] = useState(() => Number(clock.dateOf(nowEpoch()).slice(0, 4)))
  const [employeeId, setEmployeeId] = useState('')
  const [status, setStatus] = useState<LeaveStatus | ''>('')
  const [asking, setAsking] = useState(false)
  const [cancelling, setCancelling] = useState<LeaveRequest | null>(null)
  const { data, error, loading, reload } = useHrData(
    useCallback(
      () =>
        window.api.call('leave:listRequests', {
          year,
          ...(employeeId ? { employeeId } : {}),
          ...(status ? { status } : {}),
        }),
      [year, employeeId, status]
    )
  )
  const done = () => {
    setAsking(false)
    setCancelling(null)
    void reload()
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="leave-all">
      <div className="flex flex-wrap items-end gap-3">
        <YearField value={year} onChange={setYear} testId="leave-all-year" />
        <EmployeeField
          employees={employees}
          value={employeeId}
          onChange={setEmployeeId}
          className="w-64"
          testId="leave-all-employee"
        />
        <StatusField
          statuses={STATUSES}
          value={status}
          onChange={setStatus}
          testId="leave-all-status"
        />
        <Button
          size="sm"
          className="ml-auto"
          onClick={() => setAsking(true)}
          data-testid="leave-all-new"
        >
          <Plus className="size-4" aria-hidden />
          {t('hr.leave.new')}
        </Button>
      </div>
      {error ? (
        <ErrorNotice message={error} testId="leave-all-error" />
      ) : (
        <LeaveRequestsTable
          requests={data?.requests ?? []}
          loading={loading}
          showEmployee
          actions={(r) =>
            r.payrollRunId === null &&
            (r.status === 'submitted' || r.status === 'approved') && (
              <Button size="sm" variant="ghost" onClick={() => setCancelling(r)}>
                {t('hr.leave.cancel')}
              </Button>
            )
          }
        />
      )}
      {asking && (
        <LeaveRequestDialog employees={employees} onClose={() => setAsking(false)} onSaved={done} />
      )}
      {cancelling && (
        <CancelLeaveDialog request={cancelling} onClose={() => setCancelling(null)} onDone={done} />
      )}
    </div>
  )
}
