/** Small shared pieces of the attendance, leave and expense screens. */
import { useOptionalAuth } from '@renderer/auth/AuthContext'
import { Badge } from '@renderer/components/ui/badge'
import { Combobox, type ComboboxOption } from '@renderer/components/ui/combobox'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { Input } from '@renderer/components/ui/input'
import { MonthInput } from '@renderer/components/ui/month-input'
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
import {
  type ApiResult,
  useModuleAct,
  useModuleData,
  useModuleForm,
} from '@renderer/pages/shared/moduleData'
import { useRegion } from '@renderer/state/Region'
import type { EmployeeAdvance, ExpenseClaimStatus } from '@shared/ipc-modules/expenses'
import type { HrEmployee, LeaveStatus } from '@shared/ipc-modules/hr'
import { type ZonedClock, zonedClock } from '@shared/zoned-time'
import { UserX } from 'lucide-react'
import { type ReactNode, useCallback, useMemo, useState } from 'react'

export const CONTENT = 'flex min-h-0 flex-1 flex-col pt-3'

export const useAct = () => useModuleAct('hr')
export const useHrData = <R extends ApiResult>(request: () => Promise<R>) =>
  useModuleData('hr', request)
export const useHrForm = () => useModuleForm('hr')

/** Without a session (tests) the admin view. */
export function useIsAdmin(): boolean {
  const auth = useOptionalAuth()
  return auth ? auth.user?.role === 'admin' : true
}

/** Dates and times in the company's time zone, as main records them. */
export function useClock(): ZonedClock {
  const { timezone } = useRegion()
  return useMemo(() => zonedClock(timezone), [timezone])
}

export const nowEpoch = () => Math.floor(Date.now() / 1000)

/** The instant recorded for a picked day: now for today, else its noon. */
export function epochOf(clock: ZonedClock, date: string): number {
  const now = nowEpoch()
  return clock.dateOf(now) === date ? now : clock.toUtc(date, '12:00')
}

/** What the signed-in user sees of their own records, once linked. */
export function WithOwnEmployee({ children }: { children: (employee: HrEmployee) => ReactNode }) {
  const t = useT()
  const { data, error } = useHrData(useCallback(() => window.api.call('hr:me', {}), []))
  if (error) return <ErrorNotice message={error} testId="hr-me-error" />
  if (!data) return null
  if (data.employee) return children(data.employee)
  return (
    <div
      className="flex items-start gap-3 rounded-md border bg-muted/40 p-4 text-sm"
      data-testid="hr-not-linked"
    >
      <UserX className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden />
      <p>{t('hr.me.notLinked')}</p>
    </div>
  )
}

export interface EmployeeOption extends ComboboxOption {
  isActive: boolean
}

/** Every employee for the admins' pickers. */
export function useEmployees(): EmployeeOption[] {
  const { data } = useHrData(useCallback(() => window.api.call('hr:listEmployeeLinks', {}), []))
  return useMemo(
    () =>
      (data?.links ?? []).map((l) => ({
        value: l.employeeId,
        label: l.employeeName,
        description: l.employeeCode,
        isActive: l.isActive,
      })),
    [data]
  )
}

/** Employee picker; without `required` an empty value means everyone. */
export function EmployeeField({
  employees,
  value,
  onChange,
  required = false,
  disabled = false,
  className,
  testId,
}: {
  employees: readonly ComboboxOption[]
  value: string
  onChange: (employeeId: string) => void
  required?: boolean
  disabled?: boolean
  className?: string
  testId: string
}) {
  const t = useT()
  return (
    <Field label={t('hr.field.employee')} required={required} className={className}>
      {(p) => (
        <Combobox
          {...p}
          options={employees}
          value={value}
          onChange={onChange}
          {...(required ? {} : { placeholder: t('hr.record.everyone') })}
          clearable={!required}
          disabled={disabled}
          testId={testId}
        />
      )}
    </Field>
  )
}

const ANY = '__any__'

/** Status filter; an empty value means every status. */
export function StatusField<S extends string>({
  statuses,
  value,
  onChange,
  testId,
}: {
  statuses: readonly S[]
  value: S | ''
  onChange: (status: S | '') => void
  testId: string
}) {
  const t = useT()
  return (
    <Field label={t('hr.field.status')} className="w-48">
      {(p) => (
        <Select
          value={value || ANY}
          onValueChange={(v) => onChange(statuses.find((status) => status === v) ?? '')}
        >
          <SelectTrigger id={p.id} data-testid={testId}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY}>{t('hr.status.any')}</SelectItem>
            {statuses.map((status) => (
              <SelectItem key={status} value={status}>
                {t(`hr.status.${status}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </Field>
  )
}

type HrStatus = LeaveStatus | ExpenseClaimStatus | EmployeeAdvance['status']

const TONES: Record<HrStatus, 'secondary' | 'warning' | 'success' | 'info' | 'outline'> = {
  draft: 'secondary',
  submitted: 'warning',
  approved: 'success',
  rejected: 'outline',
  cancelled: 'outline',
  paid: 'success',
  void: 'outline',
  open: 'info',
  closed: 'outline',
}

export function HrStatusBadge({ status }: { status: HrStatus }) {
  const t = useT()
  return <Badge variant={TONES[status]}>{t(`hr.status.${status}`)}</Badge>
}

export function EmployeeCell({ name, code }: { name: string; code: string }) {
  return (
    <>
      <span className="block">{name}</span>
      <span className="block font-mono text-xs text-muted-foreground">{code}</span>
    </>
  )
}

export type Decision = 'approve' | 'reject'

/** Approve or reject with an optional note; a refusal shows in the dialog. */
export function DecisionDialog({
  decision,
  title,
  description,
  request,
  onClose,
  onDone,
  children,
  testId,
}: {
  decision: Decision
  title: string
  description: string
  request: (note: string) => Promise<ApiResult>
  onClose: () => void
  onDone: () => void
  children?: ReactNode
  testId: string
}) {
  const t = useT()
  const form = useHrForm()
  const [note, setNote] = useState('')
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={title}
      description={description}
      variant={decision === 'reject' ? 'destructive' : 'default'}
      confirmLabel={t(`hr.decide.${decision}`)}
      onConfirm={async () => {
        if (await form.submit(() => request(note))) onDone()
      }}
      testId={testId}
    >
      {children}
      <Field label={t('hr.field.note')}>
        <Input
          value={note}
          maxLength={500}
          onChange={(e) => setNote(e.target.value)}
          data-testid={`${testId}-note`}
        />
      </Field>
      {form.error && <ErrorNotice message={form.error} testId={`${testId}-error`} />}
    </ConfirmDialog>
  )
}

export function YearField({
  value,
  onChange,
  testId,
}: {
  value: number
  onChange: (year: number) => void
  testId: string
}) {
  const t = useT()
  const clock = useClock()
  const thisYear = Number(clock.dateOf(nowEpoch()).slice(0, 4))
  const years = Array.from({ length: 7 }, (_, i) => String(thisYear + 1 - i))
  return (
    <Field label={t('hr.field.year')} className="w-32">
      {(p) => (
        <Select value={String(value)} onValueChange={(v) => onChange(Number(v))}>
          <SelectTrigger id={p.id} data-testid={testId}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {years.map((year) => (
              <SelectItem key={year} value={year}>
                {year}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </Field>
  )
}

export function MonthField({
  value,
  onChange,
  testId,
}: {
  value: string
  onChange: (period: string) => void
  testId: string
}) {
  const t = useT()
  return (
    <Field label={t('hr.field.month')} className="min-w-44">
      <MonthInput
        value={value}
        // A cleared month has nothing to list; keep the last one.
        onValueChange={(month) => month && onChange(month)}
        data-testid={testId}
      />
    </Field>
  )
}
