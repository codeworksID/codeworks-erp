/** Days and hours per employee for a month (admins). */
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
import { downloadCsv } from '@renderer/pages/masters/reportExport'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import { ChevronDown, ChevronRight, Download, Users } from 'lucide-react'
import { Fragment, useCallback, useState } from 'react'
import { MonthField, nowEpoch, useClock, useHrData } from './kit'

export function ReportTab() {
  const t = useT()
  const f = useFormatters()
  const clock = useClock()
  const [period, setPeriod] = useState(() => clock.dateOf(nowEpoch()).slice(0, 7))
  const [expanded, setExpanded] = useState<string | null>(null)
  const { data, error, loading } = useHrData(
    useCallback(() => window.api.call('attendance:monthlyReport', { period }), [period])
  )
  const employees = data?.employees ?? []

  const exportCsv = () =>
    downloadCsv(
      `${t('hr.tab.report')} ${period}`,
      [
        t('hr.field.code'),
        t('hr.field.employee'),
        t('hr.report.daysPresent'),
        t('hr.report.incomplete'),
        t('hr.report.totalHours'),
      ],
      employees.map((e) => [
        e.employeeCode,
        e.employeeName,
        e.daysPresent,
        e.incompleteDays,
        e.totalHours,
      ])
    )

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="hr-report">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <MonthField value={period} onChange={setPeriod} testId="hr-report-month" />
        <Button
          variant="outline"
          size="sm"
          disabled={employees.length === 0}
          onClick={exportCsv}
          data-testid="hr-report-csv"
        >
          <Download className="size-4" aria-hidden />
          {t('common.csv')}
        </Button>
      </div>
      {error ? (
        <ErrorNotice message={error} testId="hr-report-error" />
      ) : (
        <div className="min-h-0 flex-1 overflow-auto rounded-md border" aria-busy={loading}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('hr.field.employee')}</TableHead>
                <TableHead className="text-right">{t('hr.report.daysPresent')}</TableHead>
                <TableHead className="text-right">{t('hr.report.incomplete')}</TableHead>
                <TableHead className="text-right">{t('hr.report.totalHours')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {employees.map((e) => {
                const isOpen = expanded === e.employeeId
                const Chevron = isOpen ? ChevronDown : ChevronRight
                return (
                  <Fragment key={e.employeeId}>
                    <TableRow>
                      <TableCell>
                        <button
                          type="button"
                          className="flex items-center gap-2 text-left disabled:cursor-default"
                          aria-expanded={isOpen}
                          disabled={e.days.length === 0}
                          onClick={() => setExpanded(isOpen ? null : e.employeeId)}
                          data-testid={`hr-report-row-${e.employeeId}`}
                        >
                          <Chevron
                            className={e.days.length === 0 ? 'size-4 opacity-0' : 'size-4'}
                            aria-hidden
                          />
                          <span>
                            <span className="block">{e.employeeName}</span>
                            <span className="block font-mono text-xs text-muted-foreground">
                              {e.employeeCode}
                            </span>
                          </span>
                        </button>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{e.daysPresent}</TableCell>
                      <TableCell className="text-right tabular-nums">{e.incompleteDays}</TableCell>
                      <TableCell className="text-right font-medium tabular-nums">
                        {e.totalHours}
                      </TableCell>
                    </TableRow>
                    {isOpen && (
                      <TableRow>
                        <TableCell colSpan={4} className="bg-muted/30 pl-10">
                          <ul className="flex flex-col gap-1 text-sm">
                            {e.days.map((d) => (
                              <li key={d.workDate} className="flex flex-wrap gap-x-4 tabular-nums">
                                <span className="w-28">{f.date(d.workDate)}</span>
                                <span className="w-44">
                                  {clock.timeOf(d.clockInUtc)} -{' '}
                                  {d.clockOutUtc === null
                                    ? t('hr.record.noOut')
                                    : clock.timeOf(d.clockOutUtc)}
                                </span>
                                <span className="w-16 text-right">{d.hours}</span>
                                <span className="text-muted-foreground">
                                  {t(`hr.source.${d.source}`)}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </TableCell>
                      </TableRow>
                    )}
                  </Fragment>
                )
              })}
              {data && employees.length === 0 && (
                <TableEmptyRow
                  colSpan={4}
                  icon={Users}
                  title={t('hr.people.empty')}
                  hint={t('hr.people.emptyBody')}
                />
              )}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  )
}
