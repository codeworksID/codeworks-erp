/** One employee's days per leave type and year (admins). */
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@renderer/components/ui/table'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import type { LeaveBalance } from '@shared/ipc-modules/hr'
import { Users } from 'lucide-react'
import { useCallback, useState } from 'react'
import {
  EmployeeField,
  nowEpoch,
  useAct,
  useClock,
  useEmployees,
  useHrData,
  YearField,
} from '../kit'
import { leaveTypeName } from './leaveType'

export function EntitlementsTab() {
  const t = useT()
  const clock = useClock()
  const employees = useEmployees()
  const [employeeId, setEmployeeId] = useState('')
  const [year, setYear] = useState(() => Number(clock.dateOf(nowEpoch()).slice(0, 4)))
  const selected = employeeId || (employees[0]?.value ?? '')
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="leave-entitlements">
      <p className="max-w-2xl text-sm text-muted-foreground">{t('hr.entitlement.body')}</p>
      <div className="flex flex-wrap items-end gap-3">
        <EmployeeField
          employees={employees}
          value={selected}
          onChange={setEmployeeId}
          required
          className="w-64"
          testId="leave-entitlement-employee"
        />
        <YearField value={year} onChange={setYear} testId="leave-entitlement-year" />
      </div>
      {selected ? (
        <Entitlements employeeId={selected} year={year} />
      ) : (
        <div className="flex min-h-48 flex-1 flex-col items-center justify-center gap-2 rounded-md border p-6 text-center">
          <span className="flex size-11 items-center justify-center rounded-xl border bg-card text-primary shadow-xs">
            <Users className="size-5" aria-hidden />
          </span>
          <p className="text-sm font-medium">{t('hr.people.empty')}</p>
          <p className="text-sm text-muted-foreground">{t('hr.people.emptyBody')}</p>
        </div>
      )}
    </div>
  )
}

function Entitlements({ employeeId, year }: { employeeId: string; year: number }) {
  const t = useT()
  const act = useAct()
  const toast = useOptionalToast()?.toast
  const { data, error, reload } = useHrData(
    useCallback(
      () => window.api.call('leave:getBalances', { employeeId, year }),
      [employeeId, year]
    )
  )
  if (error) return <ErrorNotice message={error} testId="leave-entitlements-error" />

  async function save(leaveTypeId: string, days: string | null) {
    const res = await act(() =>
      window.api.call('leave:setEntitlement', { employeeId, leaveTypeId, year, days })
    )
    if (!res) return
    toast?.({ title: t('hr.entitlement.saved') })
    await reload()
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto rounded-md border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t('hr.field.leaveType')}</TableHead>
            <TableHead>{t('hr.entitlement.days')}</TableHead>
            <TableHead className="text-right">{t('hr.entitlement.taken')}</TableHead>
            <TableHead className="text-right">{t('hr.entitlement.pending')}</TableHead>
            <TableHead className="text-right">{t('hr.entitlement.remaining')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {(data?.balances ?? [])
            .filter((b) => b.trackBalance)
            .map((b) => (
              <EntitlementRow
                // A new answer starts the input over from the stored days.
                key={`${employeeId}:${year}:${b.leaveTypeId}:${b.entitled}`}
                balance={b}
                onSave={(days) => save(b.leaveTypeId, days)}
              />
            ))}
        </TableBody>
      </Table>
    </div>
  )
}

function EntitlementRow({
  balance: b,
  onSave,
}: {
  balance: LeaveBalance
  onSave: (days: string | null) => Promise<void>
}) {
  const t = useT()
  const f = useFormatters()
  const stored = String(Number(b.entitled))
  const [days, setDays] = useState(stored)
  const [saving, setSaving] = useState(false)
  const name = leaveTypeName(t, { key: b.systemKey, name: b.name })

  async function run(next: string | null) {
    setSaving(true)
    await onSave(next)
    setSaving(false)
  }

  return (
    <TableRow>
      <TableCell>{name}</TableCell>
      <TableCell>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="number"
            min="0"
            step="0.5"
            value={days}
            className="w-24"
            aria-label={t('hr.entitlement.daysFor', { type: name })}
            onChange={(e) => setDays(e.target.value)}
            data-testid={`leave-entitled-${b.leaveTypeId}`}
          />
          <Button
            size="sm"
            disabled={saving || days === '' || days === stored}
            onClick={() => void run(days)}
            data-testid={`leave-entitled-save-${b.leaveTypeId}`}
          >
            {t('common.save')}
          </Button>
          <Button size="sm" variant="ghost" disabled={saving} onClick={() => void run(null)}>
            {t('hr.entitlement.reset')}
          </Button>
        </div>
      </TableCell>
      <TableCell className="text-right tabular-nums">{f.qty(b.taken)}</TableCell>
      <TableCell className="text-right tabular-nums">{f.qty(b.pending)}</TableCell>
      <TableCell className="text-right tabular-nums">{f.qty(b.remaining)}</TableCell>
    </TableRow>
  )
}
