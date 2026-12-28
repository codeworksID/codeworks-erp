/** Ask for days off; admins may ask for any employee. */
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useT } from '@renderer/i18n/LocaleProvider'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import { Field } from '@renderer/pages/shared/Field'
import { type FormEvent, useCallback, useState } from 'react'
import {
  EmployeeField,
  type EmployeeOption,
  nowEpoch,
  useClock,
  useHrData,
  useHrForm,
} from '../kit'
import { calendarSpan, isLeaveDays, leaveTypeName } from './leaveType'

export function LeaveRequestDialog({
  employeeId: ownId = '',
  employees,
  onClose,
  onSaved,
}: {
  /** Whose leave it is; leave out and pass `employees` to pick one. */
  employeeId?: string
  employees?: readonly EmployeeOption[]
  onClose: () => void
  onSaved: () => void
}) {
  const t = useT()
  const form = useHrForm()
  const clock = useClock()
  const { data, error } = useHrData(useCallback(() => window.api.call('leave:listTypes', {}), []))
  const types = data?.types ?? []
  const [employeeId, setEmployeeId] = useState(ownId)
  const [pickedType, setPickedType] = useState('')
  const [startDate, setStartDate] = useState(() => clock.dateOf(nowEpoch()))
  const [endDate, setEndDate] = useState(startDate)
  /** Null until edited: then the calendar span no longer replaces it. */
  const [typedDays, setTypedDays] = useState<string | null>(null)
  const [reason, setReason] = useState('')

  const leaveTypeId = pickedType || (types[0]?.id ?? '')
  const span = calendarSpan(startDate, endDate)
  const sameYear = startDate.slice(0, 4) === endDate.slice(0, 4)
  const days = typedDays ?? (span === null ? '' : String(span))
  const daysValid = isLeaveDays(days) && (span === null || Number(days) <= span)
  const ready = employeeId !== '' && leaveTypeId !== '' && span !== null && sameYear && daysValid

  async function save(e: FormEvent) {
    e.preventDefault()
    if (form.saving || !ready) return
    const res = await form.submit(() =>
      window.api.call('leave:createRequest', {
        employeeId,
        leaveTypeId,
        startDate,
        endDate,
        days,
        reason,
      })
    )
    if (res) onSaved()
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg" data-testid="leave-dialog">
        <form onSubmit={(e) => void save(e)} noValidate className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{t('hr.leave.new')}</DialogTitle>
            <DialogDescription>{t('hr.leave.newBody')}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-2">
            {employees && (
              <EmployeeField
                employees={employees.filter((o) => o.isActive)}
                value={employeeId}
                onChange={setEmployeeId}
                required
                className="sm:col-span-2"
                testId="leave-employee"
              />
            )}
            <Field label={t('hr.field.leaveType')} required className="sm:col-span-2">
              {(p) => (
                <Select value={leaveTypeId} onValueChange={setPickedType}>
                  <SelectTrigger id={p.id} data-testid="leave-type">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {types.map((type) => (
                      <SelectItem key={type.id} value={type.id}>
                        {leaveTypeName(t, { key: type.systemKey, name: type.name })}
                        {!type.isPaid && ` (${t('hr.leave.unpaid')})`}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
            <Field label={t('hr.field.from')} required>
              <Input
                type="date"
                value={startDate}
                onChange={(e) => {
                  const next = e.target.value
                  setStartDate(next)
                  // Keep a valid range when the start moves past the end.
                  if (next > endDate) setEndDate(next)
                }}
                data-testid="leave-start"
              />
            </Field>
            <Field
              label={t('hr.field.to')}
              required
              error={
                startDate && endDate && (span === null || !sameYear)
                  ? t('hr.err.invalid_dates')
                  : null
              }
            >
              <Input
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                data-testid="leave-end"
              />
            </Field>
            <Field
              label={t('hr.field.days')}
              required
              hint={t('hr.leave.daysHint')}
              error={days !== '' && !daysValid ? t('hr.err.invalid_days') : null}
            >
              <Input
                type="number"
                min="0.5"
                step="0.5"
                value={days}
                onChange={(e) => setTypedDays(e.target.value)}
                data-testid="leave-days"
              />
            </Field>
            <Field label={t('hr.field.reason')} className="sm:col-span-2">
              <Input
                value={reason}
                maxLength={500}
                onChange={(e) => setReason(e.target.value)}
                data-testid="leave-reason"
              />
            </Field>
          </div>
          {(form.error ?? error) && (
            <ErrorNotice message={form.error ?? error ?? ''} testId="leave-dialog-error" />
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={form.saving || !ready} data-testid="leave-save">
              {t(form.saving ? 'common.saving' : 'hr.leave.send')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
