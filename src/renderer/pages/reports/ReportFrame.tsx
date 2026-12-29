/**
 * ReportFrame — the chrome every report in the hub shares:
 *
 *   title + description · filter bar (date range / as-of / pickers) ·
 *   actions (Refresh, Print, PDF, CSV) · loading skeleton · error banner ·
 *   empty state · the report body.
 *
 * Print/PDF go through the existing `reports:print` / `reports:toPdf`
 * channels with HTML built from the report's `ReportDoc`; CSV downloads the
 * same document. Buttons are disabled until the report has data.
 */

import { Button } from '@renderer/components/ui/button'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { notifyPrintResult } from '@renderer/lib/printNotice'
import { cn } from '@renderer/lib/utils'
import { PRINT_HTML_MAX_CHARS } from '@shared/printLimits'
import { FileDown, FileSpreadsheet, Printer, RefreshCw } from 'lucide-react'
import { type ReactNode, useCallback, useState } from 'react'
import {
  buildReportCsv,
  buildReportHtml,
  downloadText,
  type ReportDoc,
  reportFilename,
} from './reportUtils'

export interface ReportFrameProps {
  /** Stable id used for test ids and the export file name. */
  id: string
  title: string
  description?: string | undefined
  filters?: ReactNode
  /** Export model; null while loading / on error disables Print/PDF/CSV. */
  doc: ReportDoc | null
  loading: boolean
  error: string | null
  /** True when the loaded report has nothing to show. */
  empty?: boolean | undefined
  emptyText?: string | undefined
  onRefresh: () => void
  /** Extra buttons placed before the export actions (e.g. e-Faktur). */
  extraActions?: ReactNode
  children?: ReactNode
}

async function companyName(): Promise<string | undefined> {
  try {
    const res = await window.api.getCompanyProfile?.()
    return res?.ok ? res.profile.name || undefined : undefined
  } catch {
    return undefined
  }
}

export function ReportFrame({
  id,
  title,
  description,
  filters,
  doc,
  loading,
  error,
  empty,
  emptyText,
  onRefresh,
  extraActions,
  children,
}: ReportFrameProps) {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast ?? null
  const [busy, setBusy] = useState<'print' | 'pdf' | null>(null)

  const html = useCallback(
    async (d: ReportDoc) =>
      buildReportHtml(d, {
        locale: f.locale,
        companyName: await companyName(),
        printedLabel: t('reportsHub.printedAt', { date: f.dateTime(new Date()) }),
      }),
    [f, t]
  )

  const tooLong = useCallback(
    () =>
      toast?.({
        title: t('reports.tooLongTitle'),
        description: t('reports.tooLongDetail'),
        variant: 'destructive',
      }),
    [t, toast]
  )

  const onPrint = useCallback(async () => {
    if (!doc) return
    setBusy('print')
    try {
      const content = await html(doc)
      if (content.length > PRINT_HTML_MAX_CHARS) {
        tooLong()
        return
      }
      const res = await window.api.reportsPrint({ html: content, title: doc.title })
      notifyPrintResult(res)
      if (!res.ok && res.reason !== 'cancelled') {
        toast?.({
          title: t('reportsHub.printFailed'),
          description: plainError(res),
          variant: 'destructive',
        })
      }
    } catch (err) {
      toast?.({
        title: t('reportsHub.printFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setBusy(null)
    }
  }, [doc, html, t, toast, tooLong])

  const onPdf = useCallback(async () => {
    if (!doc) return
    setBusy('pdf')
    try {
      const content = await html(doc)
      if (content.length > PRINT_HTML_MAX_CHARS) {
        tooLong()
        return
      }
      const res = await window.api.reportsToPdf({
        html: content,
        filename: reportFilename(id),
      })
      if (res.ok) {
        toast?.({ title: t('reports.pdfSaved'), description: res.path })
        return
      }
      const detail =
        res.reason === 'pdf_timeout'
          ? t('reports.pdfTimeoutDetail')
          : res.reason === 'no_printers'
            ? t('reports.pdfNoPrintersDetail')
            : t('reports.pdfErrorDetail')
      const fallback = res.fallbackPath
        ? t('reports.pdfHtmlSavedAt', { path: res.fallbackPath })
        : null
      toast?.({
        title: t('reports.pdfUnavailable'),
        description: fallback ? `${detail} ${fallback}` : detail,
        variant: 'destructive',
      })
    } catch (err) {
      toast?.({
        title: t('reports.pdfUnavailable'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setBusy(null)
    }
  }, [doc, html, id, t, toast, tooLong])

  const onCsv = useCallback(() => {
    if (!doc) return
    downloadText(buildReportCsv(doc, f.locale), `${reportFilename(id)}.csv`)
  }, [doc, f.locale, id])

  const exportDisabled = !doc || loading || busy !== null

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-3" data-testid={`report-${id}`}>
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
          {description && <p className="text-sm text-muted-foreground">{description}</p>}
        </div>
        <div
          className="flex flex-wrap items-center gap-2"
          role="toolbar"
          aria-label={title}
          data-testid="report-actions"
        >
          {extraActions}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onRefresh}
            disabled={loading}
            data-testid={`report-${id}-refresh`}
          >
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} aria-hidden />
            {t('reportsHub.refresh')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void onPrint()}
            disabled={exportDisabled}
            data-testid={`report-${id}-print`}
          >
            <Printer className="size-3.5" aria-hidden />
            {t('reportsHub.print')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void onPdf()}
            disabled={exportDisabled}
            data-testid={`report-${id}-pdf`}
          >
            <FileDown className="size-3.5" aria-hidden />
            {t('common.pdf')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onCsv}
            disabled={exportDisabled}
            data-testid={`report-${id}-csv`}
          >
            <FileSpreadsheet className="size-3.5" aria-hidden />
            {t('common.csv')}
          </Button>
        </div>
      </header>

      {filters && (
        <div
          className="flex flex-wrap items-end gap-3 rounded-md border bg-card px-3 py-2"
          data-testid={`report-${id}-filters`}
        >
          {filters}
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          data-testid={`report-${id}-error`}
        >
          {error}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto rounded-md border bg-card">
        {loading && !doc ? (
          <ReportSkeleton />
        ) : empty ? (
          <div
            className="flex h-40 items-center justify-center px-4 text-center text-sm text-muted-foreground"
            data-testid={`report-${id}-empty`}
          >
            {emptyText ?? t('reportsHub.empty')}
          </div>
        ) : (
          children
        )}
      </div>
    </section>
  )
}

function ReportSkeleton() {
  return (
    <div className="flex flex-col gap-2 p-4" data-testid="report-skeleton" aria-busy="true">
      {Array.from({ length: 6 }, (_, i) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder rows
          key={i}
          className="h-5 skeleton rounded"
          style={{ width: `${90 - i * 8}%` }}
        />
      ))}
    </div>
  )
}

/** Labelled filter control wrapper used inside `filters`. */
export function FilterField({
  label,
  htmlFor,
  children,
}: {
  label: string
  htmlFor?: string | undefined
  children: ReactNode
}) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={htmlFor} className="text-xs font-medium text-muted-foreground">
        {label}
      </label>
      {children}
    </div>
  )
}

/** Native date input styled like the DateRangePicker inputs. */
export function DateInput({
  id,
  value,
  onChange,
  testId,
}: {
  id: string
  value: string
  onChange: (v: string) => void
  testId?: string | undefined
}) {
  return (
    <input
      id={id}
      type="date"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="h-8 rounded-md border border-input bg-card px-2 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid={testId}
    />
  )
}

/** Native select styled to match (keeps tests simple and keyboard friendly). */
export function SelectInput({
  id,
  value,
  onChange,
  options,
  testId,
}: {
  id: string
  value: string
  onChange: (v: string) => void
  options: readonly { value: string; label: string }[]
  testId?: string | undefined
}) {
  return (
    <select
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="h-8 rounded-md border border-input bg-card px-2 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid={testId}
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  )
}
