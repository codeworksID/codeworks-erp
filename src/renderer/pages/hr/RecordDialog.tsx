/** Add or correct one employee's day (admins). */
import { Button } from '@renderer/components/ui/button'
import { Combobox, type ComboboxOption } from '@renderer/components/ui/combobox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { useT } from '@renderer/i18n/LocaleProvider'
import { Field } from '@renderer/pages/shared/Field'
import type { AttendanceRecord } from '@shared/ipc-modules/hr'
import type { ZonedClock } from '@shared/zoned-time'
import { type FormEvent, useState } from 'react'
import { nowEpoch, useAct, useClock } from './kit'

function nextDate(date: string): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

/**
 * The typed times as instants. A time the user left alone keeps its stored
 * instant (the form shows no seconds), and a clock-out at or before the
 * clock-in belongs to the next day.
 */
export function timesOf(
  clock: ZonedClock,
  record: AttendanceRecord | null,
  workDate: string,
  timeIn: string,
  timeOut: string
): { clockInUtc: number; clockOutUtc: number | null } {
  const clockInUtc =
    record && clock.timeOf(record.clockInUtc) === timeIn
      ? record.clockInUtc
      : clock.toUtc(workDate, timeIn)
  if (timeOut === '') return { clockInUtc, clockOutUtc: null }
  if (record?.clockOutUtc != null && clock.timeOf(record.clockOutUtc) === timeOut) {
    if (record.clockOutUtc > clockInUtc) return { clockInUtc, clockOutUtc: record.clockOutUtc }
  }
  const sameDay = clock.toUtc(workDate, timeOut)
  return {
    clockInUtc,
    clockOutUtc: sameDay > clockInUtc ? sameDay : clock.toUtc(nextDate(workDate), timeOut),
  }
}

export function RecordDialog({
  record,
  employees,
  onClose,
  onSaved,
}: {
  record: AttendanceRecord | null
  employees: readonly ComboboxOption[]
  onClose: () => void
  onSaved: () => void
}) {
  const t = useT()
  const act = useAct()
  const clock = useClock()
  const [employeeId, setEmployeeId] = useState(record?.employeeId ?? '')
  const [workDate, setWorkDate] = useState(record?.workDate ?? clock.dateOf(nowEpoch()))
  const [timeIn, setTimeIn] = useState(record ? clock.timeOf(record.clockInUtc) : '')
  const [timeOut, setTimeOut] = useState(
    record?.clockOutUtc != null ? clock.timeOf(record.clockOutUtc) : ''
  )
  const [note, setNote] = useState(record?.note ?? '')
  const [saving, setSaving] = useState(false)
  const ready = employeeId !== '' && workDate !== '' && timeIn !== ''

  async function save(e: FormEvent) {
    e.preventDefault()
    if (saving || !ready) return
    setSaving(true)
    const res = await act(() =>
      window.api.call('attendance:save', {
        employeeId,
        workDate,
        ...timesOf(clock, record, workDate, timeIn, timeOut),
        note,
      })
    )
    setSaving(false)
    if (res) onSaved()
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg" data-testid="hr-record-dialog">
        <form onSubmit={(e) => void save(e)} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{t(record ? 'hr.record.edit' : 'hr.record.new')}</DialogTitle>
            <DialogDescription>{t('hr.record.body')}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('hr.field.employee')} required>
              {(p) => (
                <Combobox
                  {...p}
                  options={employees}
                  value={employeeId}
                  onChange={setEmployeeId}
                  disabled={record !== null}
                  testId="hr-record-employee"
                />
              )}
            </Field>
            <Field label={t('hr.field.date')} required>
              <Input
                type="date"
                value={workDate}
                disabled={record !== null}
                onChange={(e) => setWorkDate(e.target.value)}
                data-testid="hr-record-date"
              />
            </Field>
            <Field label={t('hr.field.in')} required>
              <Input
                type="time"
                value={timeIn}
                onChange={(e) => setTimeIn(e.target.value)}
                data-testid="hr-record-in"
              />
            </Field>
            <Field label={t('hr.field.out')} hint={t('hr.record.outHint')}>
              <Input
                type="time"
                value={timeOut}
                onChange={(e) => setTimeOut(e.target.value)}
                data-testid="hr-record-out"
              />
            </Field>
            <Field label={t('hr.field.note')} className="sm:col-span-2">
              <Input value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
            </Field>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={saving || !ready} data-testid="hr-record-save">
              {t(saving ? 'common.saving' : 'common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
