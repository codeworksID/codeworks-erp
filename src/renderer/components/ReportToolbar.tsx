/**
 * ReportToolbar — inline CSV + PDF export buttons for list pages.
 *
 * Every list page that renders a DataTable also renders this toolbar.
 * Two buttons:
 *   - "Export CSV" — PapaParse `unparse` over the CURRENT visible rows
 *     (post-filter / post-search state lives in the page component,
 *     which passes the rows it fed to DataTable), then a Blob download.
 *     Pure client-side; no IPC. Formula-looking cells are escaped
 *     (see `src/shared/csvFormula.ts`).
 *   - "Export PDF" — builds a printable HTML table, posts it over IPC
 *     to `reports:toPdf`, which main renders via webContents.printToPDF
 *     with a 30s timeout. On timeout / no-printer, main writes an HTML
 *     fallback and the renderer shows a Toast with the file path so
 *     the user can open it manually.
 *
 * The component is generic over the row type. `columns` describes the
 * visible columns (header label + row accessor) — kept separate from
 * `data` so the renderer can pass its own custom cell renderers
 * without the toolbar having to know about TanStack internals.
 *
 * The toast API is optional: if no `ToastProvider` is mounted, the
 * toolbar still works (CSV downloads, PDF returns its result) — it
 * just silently skips the user-facing toast on failure. Production
 * wraps the renderer in `<ToastRoot>` so the failure path is loud.
 */

import { Button } from '@renderer/components/ui/button'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { saveFile } from '@renderer/lib/saveFile'
import { CSV_FORMULA_ESCAPE_RE } from '@shared/csvFormula'
import { PRINT_HTML_MAX_CHARS } from '@shared/printLimits'
import Papa from 'papaparse'
import { useCallback, useState } from 'react'

/**
 * Lightweight column descriptor the toolbar consumes. The host page
 * already has TanStack `LegacyColumnDef` instances — it can map them
 * to this shape via `reportColumnsFromDefs` below.
 */
export interface ReportColumn<T> {
  /** Header label rendered in the table / CSV / PDF. */
  header: string
  /**
   * Cell accessor — returns the cell value for a row. Defaults to
   * `row[accessorKey]` when the simpler shape is used.
   */
  accessor: (row: T) => string | number | null | undefined
}

export interface ReportToolbarProps<T> {
  /** Stable id for the list page (used to name the export file). */
  tableId: string
  /** Columns visible in the toolbar's output (subset / same as DataTable). */
  columns: ReportColumn<T>[]
  /**
   * CURRENT visible rows. The host page owns filter + search state and
   * passes the same array it passed to DataTable.
   */
  data: readonly T[]
  /** Optional explicit filename (defaults to `{tableId}-{yyyymmdd-hhmm}`). */
  filename?: string
  /** Optional className for the toolbar container. */
  className?: string
  /** Shorter buttons, for a list's own toolbar. */
  compact?: boolean
}

/**
 * Build a printable HTML document from the columns + rows.
 *
 * Minimal, A4-shaped styling; the user opens it in a browser or
 * (after printToPDF) prints it. No external assets, so the result
 * survives being saved as `.html` and opened offline.
 */
export function buildPrintableHtml<T>(
  title: string,
  columns: ReportColumn<T>[],
  rows: readonly T[],
  /** Translated footer line (row count + print time) and document language. */
  options: { metaLine?: string; lang?: string } = {}
): string {
  const headerCells = columns
    .map((c) => `<th style="text-align:left">${escapeHtml(c.header)}</th>`)
    .join('')
  const bodyRows = rows
    .map((row) => {
      const cells = columns
        .map((c) => {
          const v = c.accessor(row)
          const text = v === null || v === undefined ? '' : String(v)
          return `<td>${escapeHtml(text)}</td>`
        })
        .join('')
      return `<tr>${cells}</tr>`
    })
    .join('\n')
  const metaLine = options.metaLine ?? `${rows.length} · ${new Date().toISOString()}`
  return `<!DOCTYPE html>
<html lang="${escapeHtml(options.lang ?? 'id')}">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 980px; margin: 1.5rem auto; color: #111; }
  h1 { font-size: 1.25rem; margin: 0 0 .25rem; }
  .meta { color: #666; font-size: .85rem; margin-bottom: 1rem; }
  table { width: 100%; border-collapse: collapse; font-size: .9rem; }
  th, td { border: 1px solid #ccc; padding: .35rem .5rem; text-align: left; }
  th { background: #f5f5f5; }
  tr:nth-child(even) td { background: #fafafa; }
</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
<div class="meta">${escapeHtml(metaLine)}</div>
<table>
<thead><tr>${headerCells}</tr></thead>
<tbody>
${bodyRows}
</tbody>
</table>
</body>
</html>`
}

/** HTML-entity escape for cells so the printable HTML can't be injected. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Default export filename: `{tableId}-{yyyymmdd-hhmm}`. */
export function defaultExportFilename(tableId: string, now: Date = new Date()): string {
  const pad = (n: number) => n.toString().padStart(2, '0')
  const stamp =
    `${now.getUTCFullYear()}` +
    `${pad(now.getUTCMonth() + 1)}` +
    `${pad(now.getUTCDate())}-` +
    `${pad(now.getUTCHours())}` +
    `${pad(now.getUTCMinutes())}`
  return `${tableId}-${stamp}`
}

export function ReportToolbar<T>({
  tableId,
  columns,
  data,
  filename,
  className,
  compact = false,
}: ReportToolbarProps<T>) {
  const t = useT()
  const f = useFormatters()
  const toastCtx = useOptionalToast()
  const toast = toastCtx?.toast ?? null
  const [busy, setBusy] = useState<'csv' | 'pdf' | null>(null)

  const handleCsv = useCallback(async () => {
    setBusy('csv')
    try {
      const rows = data.map((row) => {
        const out: Record<string, string> = {}
        for (const col of columns) {
          const v = col.accessor(row)
          out[col.header] = v === null || v === undefined ? '' : String(v)
        }
        return out
      })
      // escapeFormulae: cells starting with = + - @ TAB CR are prefixed
      // with ' so a spreadsheet never evaluates exported data as a formula.
      const csv = Papa.unparse(rows, { header: true, escapeFormulae: CSV_FORMULA_ESCAPE_RE })
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
      await saveFile(blob, `${filename ?? defaultExportFilename(tableId)}.csv`)
    } finally {
      setBusy(null)
    }
  }, [columns, data, filename, tableId])

  const handlePdf = useCallback(async () => {
    setBusy('pdf')
    try {
      const html = buildPrintableHtml(tableId, columns, data, {
        metaLine: t('ui.print.meta', { count: data.length, date: f.dateTime(new Date()) }),
        lang: f.locale,
      })
      if (html.length > PRINT_HTML_MAX_CHARS) {
        toast?.({
          title: t('reports.tooLongTitle'),
          description: t('reports.tooLongDetail'),
          variant: 'destructive',
        })
        return
      }
      const safeFilename = filename ?? defaultExportFilename(tableId)
      const res = await window.api.reportsToPdf({ html, filename: safeFilename })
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
  }, [columns, data, filename, tableId, t, toast, f.dateTime, f.locale])

  return (
    <div
      role="toolbar"
      aria-label={t('reports.toolbarLabel')}
      data-testid={`report-toolbar-${tableId}`}
      className={className ?? 'flex items-center gap-2'}
    >
      <Button
        type="button"
        variant="outline"
        size={compact ? 'sm' : 'default'}
        onClick={handleCsv}
        disabled={busy !== null}
        data-testid={`report-toolbar-csv-${tableId}`}
      >
        {t('common.exportAs', { format: t('common.csv') })}
      </Button>
      <Button
        type="button"
        variant="outline"
        size={compact ? 'sm' : 'default'}
        onClick={handlePdf}
        disabled={busy !== null}
        data-testid={`report-toolbar-pdf-${tableId}`}
      >
        {t('common.exportAs', { format: t('common.pdf') })}
      </Button>
    </div>
  )
}
