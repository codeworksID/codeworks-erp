/** Leave requests; the employee shows only on the admins' lists. */
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@renderer/components/ui/table'
import { TableEmptyRow } from '@renderer/components/ui/table-empty-row'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import type { LeaveRequest } from '@shared/ipc-modules/hr'
import { CalendarDays } from 'lucide-react'
import type { ReactNode } from 'react'
import { EmployeeCell, HrStatusBadge } from '../kit'
import { leaveTypeName } from './leaveType'

export function LeaveRequestsTable({
  requests,
  loading,
  showEmployee = false,
  actions,
}: {
  requests: readonly LeaveRequest[]
  loading: boolean
  showEmployee?: boolean
  actions: (request: LeaveRequest) => ReactNode
}) {
  const t = useT()
  const f = useFormatters()
  return (
    <div className="min-h-0 flex-1 overflow-auto rounded-md border" aria-busy={loading}>
      <Table>
        <TableHeader>
          <TableRow>
            {showEmployee && <TableHead>{t('hr.field.employee')}</TableHead>}
            <TableHead>{t('hr.field.leaveType')}</TableHead>
            <TableHead>{t('hr.field.dates')}</TableHead>
            <TableHead className="text-right">{t('hr.field.days')}</TableHead>
            <TableHead>{t('hr.field.status')}</TableHead>
            <TableHead>{t('hr.field.reason')}</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {requests.map((r) => (
            <TableRow key={r.id} data-testid={`leave-request-${r.id}`}>
              {showEmployee && (
                <TableCell>
                  <EmployeeCell name={r.employeeName} code={r.employeeCode} />
                </TableCell>
              )}
              <TableCell>
                {leaveTypeName(t, { key: r.leaveTypeKey, name: r.leaveTypeName })}
              </TableCell>
              <TableCell className="whitespace-nowrap">
                {f.date(r.startDate)}
                {r.endDate !== r.startDate && ` – ${f.date(r.endDate)}`}
              </TableCell>
              <TableCell className="text-right tabular-nums">{f.qty(r.days)}</TableCell>
              <TableCell>
                <HrStatusBadge status={r.status} />
                {r.status === 'approved' && r.deductInPayroll && (
                  <span className="mt-1 block text-xs text-muted-foreground">
                    {t(r.payrollRunId ? 'hr.leave.deducted' : 'hr.leave.toDeduct')}
                  </span>
                )}
              </TableCell>
              <TableCell className="max-w-72 break-words">
                {r.reason}
                {r.decisionNote && (
                  <span className="block text-xs text-muted-foreground">
                    {t('hr.decide.noteBy', { name: r.decidedByName ?? '', note: r.decisionNote })}
                  </span>
                )}
              </TableCell>
              <TableCell>
                <div className="flex justify-end gap-1">{actions(r)}</div>
              </TableCell>
            </TableRow>
          ))}
          {!loading && requests.length === 0 && (
            <TableEmptyRow
              colSpan={showEmployee ? 7 : 6}
              icon={CalendarDays}
              title={t('hr.leave.empty')}
            />
          )}
        </TableBody>
      </Table>
    </div>
  )
}
