/** Attendance days; employee and actions show only on the admin's list. */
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
import type { AttendanceRecord } from '@shared/ipc-modules/hr'
import { CalendarDays, Pencil, Trash2 } from 'lucide-react'
import { useClock } from './kit'

export function RecordsTable({
  records,
  loading,
  admin,
}: {
  records: readonly AttendanceRecord[]
  loading: boolean
  admin?: {
    onEdit: (record: AttendanceRecord) => void
    onDelete: (record: AttendanceRecord) => void
  }
}) {
  const t = useT()
  const f = useFormatters()
  const clock = useClock()
  return (
    <div className="min-h-0 flex-1 overflow-auto rounded-md border" aria-busy={loading}>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t('hr.field.date')}</TableHead>
            {admin && <TableHead>{t('hr.field.employee')}</TableHead>}
            <TableHead>{t('hr.field.in')}</TableHead>
            <TableHead>{t('hr.field.out')}</TableHead>
            <TableHead className="text-right">{t('hr.field.hours')}</TableHead>
            <TableHead>{t('hr.field.source')}</TableHead>
            <TableHead>{t('hr.field.note')}</TableHead>
            {admin && <TableHead className="w-24" />}
          </TableRow>
        </TableHeader>
        <TableBody>
          {records.map((r) => (
            <TableRow key={r.id} data-testid={`hr-record-${r.id}`}>
              <TableCell className="whitespace-nowrap">{f.date(r.workDate)}</TableCell>
              {admin && (
                <TableCell>
                  <span className="block">{r.employeeName}</span>
                  <span className="block font-mono text-xs text-muted-foreground">
                    {r.employeeCode}
                  </span>
                </TableCell>
              )}
              <TableCell className="tabular-nums">{clock.timeOf(r.clockInUtc)}</TableCell>
              <TableCell className="whitespace-nowrap tabular-nums">
                {r.clockOutUtc === null ? (
                  <span className="text-muted-foreground">{t('hr.record.noOut')}</span>
                ) : (
                  <>
                    {clock.timeOf(r.clockOutUtc)}
                    {clock.dateOf(r.clockOutUtc) !== r.workDate && (
                      <span className="ml-1 text-xs text-muted-foreground">
                        {t('hr.record.nextDay')}
                      </span>
                    )}
                  </>
                )}
              </TableCell>
              <TableCell className="text-right tabular-nums">{r.hours}</TableCell>
              <TableCell>{t(`hr.source.${r.source}`)}</TableCell>
              <TableCell className="max-w-60 break-words">{r.note}</TableCell>
              {admin && (
                <TableCell>
                  <div className="flex justify-end gap-1">
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-8"
                      aria-label={t('common.edit')}
                      onClick={() => admin.onEdit(r)}
                      data-testid={`hr-record-edit-${r.id}`}
                    >
                      <Pencil className="size-4" aria-hidden />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-8 text-destructive hover:text-destructive"
                      aria-label={t('common.delete')}
                      onClick={() => admin.onDelete(r)}
                    >
                      <Trash2 className="size-4" aria-hidden />
                    </Button>
                  </div>
                </TableCell>
              )}
            </TableRow>
          ))}
          {!loading && records.length === 0 && (
            <TableEmptyRow
              colSpan={admin ? 8 : 6}
              icon={CalendarDays}
              title={t('hr.record.empty')}
            />
          )}
        </TableBody>
      </Table>
    </div>
  )
}
