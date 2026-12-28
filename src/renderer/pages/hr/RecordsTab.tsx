/** Everyone's attendance for a month, with corrections (admins). */
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import type { AttendanceRecord } from '@shared/ipc-modules/hr'
import { Plus } from 'lucide-react'
import { useCallback, useState } from 'react'
import {
  EmployeeField,
  MonthField,
  nowEpoch,
  useAct,
  useClock,
  useEmployees,
  useHrData,
} from './kit'
import { RecordDialog } from './RecordDialog'
import { RecordsTable } from './RecordsTable'

type Open =
  | { dialog: 'edit'; record: AttendanceRecord | null }
  | { dialog: 'delete'; record: AttendanceRecord }
  | null

export function RecordsTab() {
  const t = useT()
  const f = useFormatters()
  const act = useAct()
  const clock = useClock()
  const [period, setPeriod] = useState(() => clock.dateOf(nowEpoch()).slice(0, 7))
  const [employeeId, setEmployeeId] = useState('')
  const employees = useEmployees()
  const { data, error, loading, reload } = useHrData(
    useCallback(
      () => window.api.call('attendance:list', { period, ...(employeeId ? { employeeId } : {}) }),
      [period, employeeId]
    )
  )
  const [open, setOpen] = useState<Open>(null)
  const close = () => setOpen(null)
  const done = () => {
    setOpen(null)
    void reload()
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="hr-records">
      <div className="flex flex-wrap items-end gap-3">
        <MonthField value={period} onChange={setPeriod} testId="hr-records-month" />
        <EmployeeField
          employees={employees}
          value={employeeId}
          onChange={setEmployeeId}
          className="w-64"
          testId="hr-records-employee"
        />
        <Button
          size="sm"
          className="ml-auto"
          onClick={() => setOpen({ dialog: 'edit', record: null })}
          data-testid="hr-records-new"
        >
          <Plus className="size-4" aria-hidden />
          {t('hr.record.new')}
        </Button>
      </div>
      {error ? (
        <ErrorNotice message={error} testId="hr-records-error" />
      ) : (
        <RecordsTable
          records={data?.records ?? []}
          loading={loading}
          admin={{
            onEdit: (record) => setOpen({ dialog: 'edit', record }),
            onDelete: (record) => setOpen({ dialog: 'delete', record }),
          }}
        />
      )}
      {open?.dialog === 'edit' && (
        <RecordDialog record={open.record} employees={employees} onClose={close} onSaved={done} />
      )}
      {open?.dialog === 'delete' && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && close()}
          title={t('hr.record.deleteTitle')}
          description={t('hr.record.deleteBody', {
            name: open.record.employeeName,
            date: f.date(open.record.workDate),
          })}
          variant="destructive"
          confirmLabel={t('common.delete')}
          onConfirm={async () => {
            const { id } = open.record
            if (await act(() => window.api.call('attendance:delete', { id }))) done()
          }}
          testId="hr-record-delete"
        />
      )}
    </div>
  )
}
