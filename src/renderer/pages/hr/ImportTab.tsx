/** Import a punch file from a fingerprint or face machine (admins). */
import { Button } from '@renderer/components/ui/button'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@renderer/components/ui/table'
import { useT } from '@renderer/i18n/LocaleProvider'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import { MAX_PUNCH_ROWS, type PunchRow, parsePunchCsv } from '@shared/attendance-csv'
import type { PunchImportResult } from '@shared/ipc-modules/hr'
import { Upload } from 'lucide-react'
import { useRef, useState } from 'react'
import { useAct } from './kit'

const PREVIEW_ROWS = 20

export function ImportTab() {
  const t = useT()
  const act = useAct()
  const fileRef = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<{ name: string; rows: PunchRow[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<PunchImportResult | null>(null)
  const [busy, setBusy] = useState(false)

  async function pick(picked: File) {
    setResult(null)
    const { rows, error: problem } = parsePunchCsv(await picked.text())
    const failure = problem ?? (rows.length === 0 ? 'empty' : null)
    setError(failure && t(`hr.import.error.${failure}`, { max: MAX_PUNCH_ROWS }))
    setFile(failure ? null : { name: picked.name, rows })
  }

  async function run() {
    if (!file) return
    setBusy(true)
    const res = await act(() => window.api.call('attendance:importPunches', { rows: file.rows }))
    setBusy(false)
    if (!res) return
    setResult(res)
    setFile(null)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto" data-testid="hr-import">
      <div className="rounded-lg border bg-card p-4 text-sm text-muted-foreground">
        <p>{t('hr.import.body')}</p>
        <pre className="mt-2 w-fit rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs text-foreground">
          {'employee_code,date,time\nEMP-001,2027-01-04,08:01\nEMP-001,2027-01-04,17:05'}
        </pre>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <input
          ref={fileRef}
          type="file"
          accept=".csv,text/csv"
          className="hidden"
          aria-label={t('hr.import.choose')}
          data-testid="hr-import-file"
          onChange={(e) => {
            const picked = e.target.files?.[0]
            e.target.value = ''
            if (picked) void pick(picked)
          }}
        />
        <Button
          variant="outline"
          onClick={() => fileRef.current?.click()}
          data-testid="hr-import-choose"
        >
          <Upload className="size-4" aria-hidden />
          {t('hr.import.choose')}
        </Button>
        {file && (
          <>
            <span className="text-sm">
              {t('hr.import.count', { file: file.name, count: file.rows.length })}
            </span>
            <Button onClick={() => void run()} disabled={busy} data-testid="hr-import-run">
              {t(busy ? 'hr.import.running' : 'common.import')}
            </Button>
          </>
        )}
      </div>
      {error && <ErrorNotice message={error} testId="hr-import-error" />}
      {file && (
        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-semibold">
            {t('hr.import.preview', { count: Math.min(PREVIEW_ROWS, file.rows.length) })}
          </h2>
          <div className="rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('hr.field.code')}</TableHead>
                  <TableHead>{t('hr.field.date')}</TableHead>
                  <TableHead>{t('hr.field.time')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {file.rows.slice(0, PREVIEW_ROWS).map((r, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: file rows have no id and never reorder.
                  <TableRow key={i}>
                    <TableCell className="font-mono text-xs">{r.employeeCode}</TableCell>
                    <TableCell className="tabular-nums">{r.date}</TableCell>
                    <TableCell className="tabular-nums">{r.time}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </section>
      )}
      {result && (
        <section
          className="flex flex-col gap-3 rounded-lg border p-4 text-sm"
          aria-live="polite"
          data-testid="hr-import-result"
        >
          <h2 className="font-semibold">{t('hr.import.done')}</h2>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-1 sm:grid-cols-4">
            {(['created', 'updated', 'unchanged', 'skippedCount'] as const).map((key) => (
              <div key={key}>
                <dt className="text-muted-foreground">{t(`hr.import.${key}`)}</dt>
                <dd className="text-lg font-semibold tabular-nums">{result[key]}</dd>
              </div>
            ))}
          </dl>
          {result.skipped.length > 0 && (
            <ul className="max-h-64 divide-y overflow-auto rounded-md border">
              {result.skipped.map((s) => (
                <li key={`${s.row}-${s.code}`} className="px-3 py-1.5">
                  {t(
                    s.code === 'invalid_row' ? `hr.skip.invalid_${s.reason}` : `hr.skip.${s.code}`,
                    { row: s.row, reason: s.reason }
                  )}
                </li>
              ))}
            </ul>
          )}
          {result.skippedCount > result.skipped.length && (
            <p className="text-muted-foreground">
              {t('hr.import.more', { count: result.skippedCount - result.skipped.length })}
            </p>
          )}
        </section>
      )}
    </div>
  )
}
