/** Requests waiting for a decision (admins). */
import { Button } from '@renderer/components/ui/button'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import type { LeaveRequest } from '@shared/ipc-modules/hr'
import { useCallback, useState } from 'react'
import { type Decision, DecisionDialog, useHrData } from '../kit'
import { LeaveRequestsTable } from './LeaveRequestsTable'
import { leaveTypeName } from './leaveType'

export function LeaveApprovalsTab() {
  const t = useT()
  const f = useFormatters()
  const { data, error, loading, reload } = useHrData(
    useCallback(() => window.api.call('leave:listRequests', { status: 'submitted' }), [])
  )
  const [open, setOpen] = useState<{ request: LeaveRequest; decision: Decision } | null>(null)

  if (error) return <ErrorNotice message={error} testId="leave-approvals-error" />
  return (
    <>
      <LeaveRequestsTable
        requests={data?.requests ?? []}
        loading={loading}
        showEmployee
        actions={(request) => (
          <>
            <Button
              size="sm"
              onClick={() => setOpen({ request, decision: 'approve' })}
              data-testid={`leave-approve-${request.id}`}
            >
              {t('hr.decide.approve')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setOpen({ request, decision: 'reject' })}
              data-testid={`leave-reject-${request.id}`}
            >
              {t('hr.decide.reject')}
            </Button>
          </>
        )}
      />
      {open && (
        <DecisionDialog
          decision={open.decision}
          title={t(`hr.leave.${open.decision}Title`)}
          description={t('hr.leave.requestLine', {
            name: open.request.employeeName,
            type: leaveTypeName(t, {
              key: open.request.leaveTypeKey,
              name: open.request.leaveTypeName,
            }),
            from: f.date(open.request.startDate),
            to: f.date(open.request.endDate),
            days: f.qty(open.request.days),
          })}
          request={(note) =>
            window.api.call('leave:decideRequest', {
              id: open.request.id,
              decision: open.decision,
              note,
            })
          }
          onClose={() => setOpen(null)}
          onDone={() => {
            setOpen(null)
            void reload()
          }}
          testId="leave-decide"
        />
      )}
    </>
  )
}
