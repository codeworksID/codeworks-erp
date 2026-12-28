/** The signed-in user's balances and requests. */
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import type { HrEmployee, LeaveBalance, LeaveRequest } from '@shared/ipc-modules/hr'
import { Plus } from 'lucide-react'
import { useCallback, useState } from 'react'
import {
  nowEpoch,
  useAct,
  useClock,
  useHrData,
  useIsAdmin,
  WithOwnEmployee,
  YearField,
} from '../kit'
import { LeaveRequestDialog } from './LeaveRequestDialog'
import { LeaveRequestsTable } from './LeaveRequestsTable'
import { leaveTypeName } from './leaveType'

export function MyLeaveTab() {
  return <WithOwnEmployee>{(employee) => <MyLeave employee={employee} />}</WithOwnEmployee>
}

function MyLeave({ employee }: { employee: HrEmployee }) {
  const t = useT()
  const clock = useClock()
  const isAdmin = useIsAdmin()
  const [year, setYear] = useState(() => Number(clock.dateOf(nowEpoch()).slice(0, 4)))
  const [asking, setAsking] = useState(false)
  const [cancelling, setCancelling] = useState<LeaveRequest | null>(null)
  // The employee is named so an admin sees their own requests here, not everyone's.
  const balances = useHrData(
    useCallback(
      () => window.api.call('leave:getBalances', { employeeId: employee.id, year }),
      [employee.id, year]
    )
  )
  const requests = useHrData(
    useCallback(
      () => window.api.call('leave:listRequests', { employeeId: employee.id, year }),
      [employee.id, year]
    )
  )
  const done = () => {
    setAsking(false)
    setCancelling(null)
    void balances.reload()
    void requests.reload()
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4" data-testid="leave-mine">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <YearField value={year} onChange={setYear} testId="leave-year" />
        <Button size="sm" onClick={() => setAsking(true)} data-testid="leave-new">
          <Plus className="size-4" aria-hidden />
          {t('hr.leave.new')}
        </Button>
      </div>
      {balances.error ? (
        <ErrorNotice message={balances.error} testId="leave-balances-error" />
      ) : (
        <Balances balances={balances.data?.balances ?? []} />
      )}
      {requests.error ? (
        <ErrorNotice message={requests.error} testId="leave-requests-error" />
      ) : (
        <LeaveRequestsTable
          requests={requests.data?.requests ?? []}
          loading={requests.loading}
          actions={(r) =>
            r.payrollRunId === null &&
            (r.status === 'submitted' || (isAdmin && r.status === 'approved')) && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setCancelling(r)}
                data-testid={`leave-cancel-${r.id}`}
              >
                {t('hr.leave.cancel')}
              </Button>
            )
          }
        />
      )}
      {asking && (
        <LeaveRequestDialog
          employeeId={employee.id}
          onClose={() => setAsking(false)}
          onSaved={done}
        />
      )}
      {cancelling && (
        <CancelLeaveDialog request={cancelling} onClose={() => setCancelling(null)} onDone={done} />
      )}
    </div>
  )
}

function Balances({ balances }: { balances: readonly LeaveBalance[] }) {
  const t = useT()
  const f = useFormatters()
  const tracked = balances.filter((b) => b.remaining !== null)
  if (tracked.length === 0) return null
  return (
    <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {tracked.map((b) => (
        <li
          key={b.leaveTypeId}
          className="rounded-lg border bg-card p-4"
          data-testid={`leave-balance-${b.leaveTypeId}`}
        >
          <p className="text-sm font-medium">
            {leaveTypeName(t, { key: b.systemKey, name: b.name })}
          </p>
          <p className="mt-1 flex items-baseline gap-1.5">
            <span className="text-2xl font-bold tabular-nums">{f.qty(b.remaining)}</span>
            <span className="text-sm text-muted-foreground">{t('hr.leave.daysLeft')}</span>
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {t('hr.leave.balanceDetail', {
              entitled: f.qty(b.entitled),
              taken: f.qty(b.taken),
              pending: f.qty(b.pending),
            })}
          </p>
        </li>
      ))}
    </ul>
  )
}

export function CancelLeaveDialog({
  request,
  onClose,
  onDone,
}: {
  request: LeaveRequest
  onClose: () => void
  onDone: () => void
}) {
  const t = useT()
  const f = useFormatters()
  const act = useAct()
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('hr.leave.cancelTitle')}
      description={t('hr.leave.requestLine', {
        name: request.employeeName,
        type: leaveTypeName(t, { key: request.leaveTypeKey, name: request.leaveTypeName }),
        from: f.date(request.startDate),
        to: f.date(request.endDate),
        days: f.qty(request.days),
      })}
      variant="destructive"
      confirmLabel={t('hr.leave.cancel')}
      cancelLabel={t('common.back')}
      onConfirm={async () => {
        if (await act(() => window.api.call('leave:cancelRequest', { id: request.id }))) onDone()
      }}
      testId="leave-cancel"
    />
  )
}
