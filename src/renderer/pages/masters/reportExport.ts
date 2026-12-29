/**
 * Small print / PDF / CSV helpers shared by the master-data and inventory
 * screens (kartu piutang / hutang, stock card).
 *
 *   - `buildReportHtml` — a self-contained, escaped A4 HTML document with a
 *     title, meta lines, one table and optional footer rows. Numbers are
 *     expected to be formatted ALREADY (the caller owns the locale).
 *   - `downloadCsv` — client-side Blob download; formula-looking cells are
 *     escaped so a spreadsheet never evaluates exported data.
 *   - `printReport` / `saveReportPdf` — thin wrappers over `reports:print`
 *     and `reports:toPdf` that return a translated error message or null.
 */
import { activeT } from '@renderer/i18n/active'
import { plainError } from '@renderer/lib/plainError'
import { notifyPrintResult } from '@renderer/lib/printNotice'
import { saveFile } from '@renderer/lib/saveFile'
import { CSV_FORMULA_ESCAPE_RE } from '@shared/csvFormula'
import { PRINT_HTML_MAX_CHARS } from '@shared/printLimits'
import Papa from 'papaparse'

export interface ReportTable {
  title: string
  /** Lines printed under the title (party, period, generated at…). */
  meta?: readonly string[]
  headers: readonly string[]
  rows: ReadonlyArray<ReadonlyArray<string>>
  /** Column indexes rendered right-aligned (money / qty). */
  numericColumns?: readonly number[]
  /** Bold rows appended after the body (opening / closing balance). */
  footerRows?: ReadonlyArray<ReadonlyArray<string>>
  /** Rows prepended to the body in bold (opening balance). */
  headRows?: ReadonlyArray<ReadonlyArray<string>>
  lang?: string
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function buildReportHtml(table: ReportTable): string {
  const numeric = new Set(table.numericColumns ?? [])
  const cell = (tag: 'td' | 'th', text: string, idx: number) =>
    `<${tag}${numeric.has(idx) ? ' class="num"' : ''}>${escapeHtml(text)}</${tag}>`
  const row = (cells: ReadonlyArray<string>, cls?: string) =>
    `<tr${cls ? ` class="${cls}"` : ''}>${cells.map((c, i) => cell('td', c, i)).join('')}</tr>`
  const head = table.headers.map((h, i) => cell('th', h, i)).join('')
  const body = [
    ...(table.headRows ?? []).map((r) => row(r, 'strong')),
    ...table.rows.map((r) => row(r)),
  ].join('\n')
  const foot = (table.footerRows ?? []).map((r) => row(r, 'strong')).join('\n')
  const meta = (table.meta ?? []).map((m) => `<div>${escapeHtml(m)}</div>`).join('')
  return `<!DOCTYPE html>
<html lang="${escapeHtml(table.lang ?? 'id')}">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(table.title)}</title>
<style>
  @page { size: A4; margin: 14mm; }
  body { font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; color: #111; font-size: 11px; }
  h1 { font-size: 16px; margin: 0 0 4px; }
  .meta { color: #555; margin-bottom: 12px; line-height: 1.5; }
  table { width: 100%; border-collapse: collapse; }
  th, td { border-bottom: 1px solid #ddd; padding: 5px 6px; text-align: left; vertical-align: top; }
  th { background: #f3f4f6; font-weight: 600; border-bottom: 1px solid #bbb; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  tr.strong td { font-weight: 700; background: #fafafa; }
</style>
</head>
<body>
<h1>${escapeHtml(table.title)}</h1>
<div class="meta">${meta}</div>
<table>
<thead><tr>${head}</tr></thead>
<tbody>
${body}
${foot}
</tbody>
</table>
</body>
</html>`
}

/** Safe basename for reports:toPdf (letters, digits, dot, dash, underscore). */
export function safeFilename(name: string): string {
  const cleaned = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return (cleaned || 'laporan').slice(0, 100)
}

/** Download rows as a UTF-8 CSV (with BOM so Excel keeps Indonesian characters). */
export function downloadCsv(
  filename: string,
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<string | number>>
): void {
  const csv = Papa.unparse(
    { fields: [...headers], data: rows.map((r) => r.map((c) => String(c))) },
    { escapeFormulae: CSV_FORMULA_ESCAPE_RE }
  )
  const blob = new Blob([`﻿${csv}`], { type: 'text/csv;charset=utf-8' })
  void saveFile(blob, `${safeFilename(filename)}.csv`)
}

/** The message for a document the print and PDF channels would refuse. */
function tooLong(html: string): string | null {
  if (html.length <= PRINT_HTML_MAX_CHARS) return null
  return activeT()?.('reports.tooLongDetail') ?? 'Too many rows'
}

/** Open the OS print dialog. Returns an error message or null (cancel = null). */
export async function printReport(html: string, title: string): Promise<string | null> {
  const refused = tooLong(html)
  if (refused) return refused
  try {
    const res = await window.api.reportsPrint({ html, title })
    notifyPrintResult(res)
    if (res.ok || res.reason === 'cancelled') return null
    return res.message ?? res.reason
  } catch (err) {
    return plainError(err)
  }
}

/** Save as PDF. Resolves to `{ path }` on success or `{ error }`. */
export async function saveReportPdf(
  html: string,
  filename: string
): Promise<{ path: string } | { error: string; fallbackPath?: string | undefined }> {
  const refused = tooLong(html)
  if (refused) return { error: refused }
  try {
    const res = await window.api.reportsToPdf({ html, filename: safeFilename(filename) })
    if (res.ok) return { path: res.path }
    return { error: res.message ?? res.reason, fallbackPath: res.fallbackPath }
  } catch (err) {
    return { error: plainError(err) }
  }
}
