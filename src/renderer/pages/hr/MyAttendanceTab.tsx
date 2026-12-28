/** The signed-in user's own clock and month. */
import { Button } from '@renderer/components/ui/button'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import type { HrEmployee } from '@shared/ipc-modules/hr'
import { LogIn, LogOut } from 'lucide-react'
import { useCallback, useState } from 'react'
import { MonthField, nowEpoch, useAct, useClock, useHrData, WithOwnEmployee } from './kit'
import { RecordsTable } from './RecordsTable'

export function MyAttendanceTab() {
  return <WithOwnEmployee>{(employee) => <MyMonth employee={employee} />}</WithOwnEmployee>
}

/** The employee is named so an admin sees their own days here, not everyone's. */
const useOwnMonth = (employeeId: string, period: string) =>
  useCallback(
    () => window.api.call('attendance:list', { period, employeeId }),
    [period, employeeId]
  )

function MyMonth({ employee }: { employee: HrEmployee }) {
  const t = useT()
  const act = useAct()
  const clock = useClock()
  const toast = useOptionalToast()?.toast
  const today = clock.dateOf(nowEpoch())
  const thisMonth = today.slice(0, 7)
  const [period, setPeriod] = useState(thisMonth)
  const [busy, setBusy] = useState(false)
  // Today's state stays right while another month is on screen.
  const current = useHrData(useOwnMonth(employee.id, thisMonth))
  const month = useHrData(useOwnMonth(employee.id, period))
  const record = current.data?.records.find((r) => r.workDate === today)

  async function punch(channel: 'attendance:clockIn' | 'attendance:clockOut') {
    setBusy(true)
    const res = await act(() => window.api.call(channel, {}))
    if (res) {
      toast?.({
        title: t(channel === 'attendance:clockIn' ? 'hr.me.clockedIn' : 'hr.me.clockedOut'),
      })
    }
    await Promise.all([current.reload(), month.reload()])
    setBusy(false)
  }

  const state = !record
    ? t('hr.me.notYet')
    : record.clockOutUtc === null
      ? t('hr.me.inSince', { time: clock.timeOf(record.clockInUtc) })
      : t('hr.me.finished', {
          from: clock.timeOf(record.clockInUtc),
          to: clock.timeOf(record.clockOutUtc),
          hours: record.hours ?? '',
        })

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4" data-testid="hr-my-attendance">
      <section className="flex flex-col gap-3 rounded-lg border bg-card p-4">
        <div>
          <h2 className="font-semibold">{employee.name}</h2>
          <p className="text-sm text-muted-foreground">
            {[employee.code, employee.position].filter(Boolean).join(' · ')}
          </p>
        </div>
        {current.error ? (
          <ErrorNotice message={current.error} />
        ) : (
          <p className="text-sm" aria-live="polite" data-testid="hr-today">
            {current.data ? state : t('common.loading')}
          </p>
        )}
        {current.data && !record && (
          <Button
            className="w-fit"
            disabled={busy}
            onClick={() => void punch('attendance:clockIn')}
            data-testid="hr-clock-in"
          >
            <LogIn className="size-4" aria-hidden />
            {t('hr.me.clockIn')}
          </Button>
        )}
        {record && record.clockOutUtc === null && (
          <Button
            className="w-fit"
            disabled={busy}
            onClick={() => void punch('attendance:clockOut')}
            data-testid="hr-clock-out"
          >
            <LogOut className="size-4" aria-hidden />
            {t('hr.me.clockOut')}
          </Button>
        )}
      </section>
      <MonthField value={period} onChange={setPeriod} testId="hr-my-month" />
      {month.error ? (
        <ErrorNotice message={month.error} />
      ) : (
        <RecordsTable records={month.data?.records ?? []} loading={month.loading} />
      )}
    </div>
  )
}
