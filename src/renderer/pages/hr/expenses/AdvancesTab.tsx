/** Cash handed to employees: issue, take back, void (admins). */
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { Input } from '@renderer/components/ui/input'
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
import { toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import { Field } from '@renderer/pages/shared/Field'
import { useBaseCurrency } from '@renderer/state/Region'
import type { EmployeeAdvance } from '@shared/ipc-modules/expenses'
import { HandCoins, Plus } from 'lucide-react'
import { useCallback, useState } from 'react'
import {
  EmployeeCell,
  EmployeeField,
  type EmployeeOption,
  HrStatusBadge,
  useAct,
  useEmployees,
  useHrData,
} from '../kit'
import { MoneyMoveDialog } from './MoneyMoveDialog'

type Open = { dialog: 'issue' } | { dialog: 'return' | 'void'; advance: EmployeeAdvance } | null

export function AdvancesTab() {
  const t = useT()
  const f = useFormatters()
  const act = useAct()
  const currency = useBaseCurrency()
  const employees = useEmployees()
  const { data, error, loading, reload } = useHrData(
    useCallback(() => window.api.call('expenses:listAdvances', {}), [])
  )
  const [open, setOpen] = useState<Open>(null)
  const close = () => setOpen(null)
  const done = () => {
    setOpen(null)
    void reload()
  }
  const advances = data?.advances ?? []
  const isUntouched = (a: EmployeeAdvance) =>
    toDecimalSafe(a.settled).isZero() && toDecimalSafe(a.returned).isZero()

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="expense-advances">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-sm text-muted-foreground">{t('hr.advance.body')}</p>
        <Button size="sm" onClick={() => setOpen({ dialog: 'issue' })} data-testid="advance-new">
          <Plus className="size-4" aria-hidden />
          {t('hr.advance.issue')}
        </Button>
      </div>
      {error ? (
        <ErrorNotice message={error} testId="advances-error" />
      ) : (
        <div className="min-h-0 flex-1 overflow-auto rounded-md border" aria-busy={loading}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('hr.field.employee')}</TableHead>
                <TableHead>{t('hr.field.date')}</TableHead>
                <TableHead>{t('hr.field.status')}</TableHead>
                <TableHead className="text-right">{t('hr.field.amount')}</TableHead>
                <TableHead className="text-right">{t('hr.advance.settled')}</TableHead>
                <TableHead className="text-right">{t('hr.advance.returned')}</TableHead>
                <TableHead className="text-right">{t('hr.advance.open')}</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {advances.map((a) => (
                <TableRow key={a.id} data-testid={`advance-${a.id}`}>
                  <TableCell>
                    <EmployeeCell name={a.employeeName} code={a.employeeCode} />
                    {a.note && (
                      <span className="block text-xs text-muted-foreground">{a.note}</span>
                    )}
                  </TableCell>
                  <TableCell className="whitespace-nowrap">{f.date(a.issuedAtUtc)}</TableCell>
                  <TableCell>
                    <HrStatusBadge status={a.status} />
                  </TableCell>
                  {[a.amount, a.settled, a.returned, a.status === 'void' ? '0' : a.open].map(
                    (amount, column) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: four fixed columns
                      <TableCell key={column} className="text-right tabular-nums">
                        {f.money(amount, currency)}
                      </TableCell>
                    )
                  )}
                  <TableCell>
                    {a.status === 'open' && (
                      <div className="flex justify-end gap-1">
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => setOpen({ dialog: 'return', advance: a })}
                          data-testid={`advance-return-${a.id}`}
                        >
                          {t('hr.advance.return')}
                        </Button>
                        {isUntouched(a) && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-destructive hover:text-destructive"
                            onClick={() => setOpen({ dialog: 'void', advance: a })}
                            data-testid={`advance-void-${a.id}`}
                          >
                            {t('hr.expense.void')}
                          </Button>
                        )}
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              ))}
              {!loading && advances.length === 0 && (
                <TableEmptyRow colSpan={8} icon={HandCoins} title={t('hr.advance.empty')} />
              )}
            </TableBody>
          </Table>
        </div>
      )}
      {open?.dialog === 'issue' && (
        <IssueDialog employees={employees} onClose={close} onDone={done} />
      )}
      {open?.dialog === 'return' && (
        <MoneyMoveDialog
          title={t('hr.advance.returnTitle')}
          description={t('hr.advance.returnBody', {
            name: open.advance.employeeName,
            open: f.money(open.advance.open, currency),
          })}
          confirmLabel={t('hr.advance.return')}
          startAmount={open.advance.open}
          request={({ cashAccountCode, atUtc, amount }) =>
            window.api.call('expenses:returnAdvance', {
              advanceId: open.advance.id,
              amount,
              cashAccountCode,
              returnedAtUtc: atUtc,
            })
          }
          onClose={close}
          onDone={done}
          testId="advance-return"
        />
      )}
      {open?.dialog === 'void' && (
        <ConfirmDialog
          open
          onOpenChange={(next) => !next && close()}
          title={t('hr.advance.voidTitle')}
          description={t('hr.advance.voidBody', {
            name: open.advance.employeeName,
            amount: f.money(open.advance.amount, currency),
          })}
          variant="destructive"
          confirmLabel={t('hr.expense.void')}
          onConfirm={async () => {
            const { id } = open.advance
            if (await act(() => window.api.call('expenses:voidAdvance', { id }))) done()
          }}
          testId="advance-void"
        />
      )}
    </div>
  )
}

function IssueDialog({
  employees,
  onClose,
  onDone,
}: {
  employees: readonly EmployeeOption[]
  onClose: () => void
  onDone: () => void
}) {
  const t = useT()
  const [employeeId, setEmployeeId] = useState('')
  const [note, setNote] = useState('')
  return (
    <MoneyMoveDialog
      title={t('hr.advance.issue')}
      description={t('hr.advance.issueBody')}
      confirmLabel={t('hr.advance.issue')}
      startAmount=""
      incomplete={employeeId === ''}
      request={({ cashAccountCode, atUtc, amount }) =>
        window.api.call('expenses:issueAdvance', {
          employeeId,
          amount,
          cashAccountCode,
          issuedAtUtc: atUtc,
          note,
        })
      }
      onClose={onClose}
      onDone={onDone}
      testId="advance-issue"
    >
      <EmployeeField
        employees={employees.filter((o) => o.isActive)}
        value={employeeId}
        onChange={setEmployeeId}
        required
        testId="advance-employee"
      />
      <Field label={t('hr.field.note')}>
        <Input value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
      </Field>
    </MoneyMoveDialog>
  )
}
