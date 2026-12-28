/** Expense claims; the title opens one, the employee shows only to admins. */
import { Button } from '@renderer/components/ui/button'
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
import { useBaseCurrency } from '@renderer/state/Region'
import type { ExpenseClaim } from '@shared/ipc-modules/expenses'
import { Receipt } from 'lucide-react'
import type { ReactNode } from 'react'
import { EmployeeCell, HrStatusBadge } from '../kit'

export function ClaimsTable({
  claims,
  loading,
  showEmployee = false,
  onOpen,
  actions,
}: {
  claims: readonly ExpenseClaim[]
  loading: boolean
  showEmployee?: boolean
  onOpen: (claim: ExpenseClaim) => void
  actions?: (claim: ExpenseClaim) => ReactNode
}) {
  const t = useT()
  const f = useFormatters()
  const currency = useBaseCurrency()
  const columns = 5 + (showEmployee ? 1 : 0) + (actions ? 1 : 0)
  return (
    <div className="min-h-0 flex-1 overflow-auto rounded-md border" aria-busy={loading}>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t('hr.expense.title')}</TableHead>
            {showEmployee && <TableHead>{t('hr.field.employee')}</TableHead>}
            <TableHead>{t('hr.field.date')}</TableHead>
            <TableHead>{t('hr.field.status')}</TableHead>
            <TableHead className="text-right">{t('hr.expense.sum.total')}</TableHead>
            <TableHead className="text-right">{t('hr.expense.sum.payable')}</TableHead>
            {actions && <TableHead />}
          </TableRow>
        </TableHeader>
        <TableBody>
          {claims.map((c) => (
            <TableRow key={c.id} data-testid={`expense-claim-${c.id}`}>
              <TableCell className="max-w-72">
                <Button
                  variant="link"
                  className="h-auto whitespace-normal p-0 text-left"
                  onClick={() => onOpen(c)}
                  data-testid={`expense-open-${c.id}`}
                >
                  {c.title}
                </Button>
              </TableCell>
              {showEmployee && (
                <TableCell>
                  <EmployeeCell name={c.employeeName} code={c.employeeCode} />
                </TableCell>
              )}
              <TableCell className="whitespace-nowrap">
                {f.date(c.submittedAt ?? c.createdAt)}
              </TableCell>
              <TableCell>
                <HrStatusBadge status={c.status} />
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {f.money(c.total, currency)}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {c.approvedAtUtc === null ? '' : f.money(c.payable, currency)}
              </TableCell>
              {actions && (
                <TableCell>
                  <div className="flex justify-end gap-1">{actions(c)}</div>
                </TableCell>
              )}
            </TableRow>
          ))}
          {!loading && claims.length === 0 && (
            <TableEmptyRow colSpan={columns} icon={Receipt} title={t('hr.expense.empty')} />
          )}
        </TableBody>
      </Table>
    </div>
  )
}
