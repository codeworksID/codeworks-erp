/**
 * Report helpers shared by every report in the hub (and the dashboard):
 *
 *   - date-range ⇄ epoch-seconds conversion (inclusive, LOCAL calendar days);
 *   - comparison-period math for the P&L;
 *   - document-link routing (GL rows, notifications → detail routes);
 *   - a tiny "report document" model (`ReportDoc`) that drives BOTH the
 *     printable HTML (reports:print / reports:toPdf) and the CSV export, so
 *     on-screen, printed and exported numbers always come from one place.
 *
 * Money in the model is kept as decimal STRINGS; the HTML renders them
 * formatted ("Rp 1.500.000"), the CSV writes clearly numeric whole-rupiah
 * values ("1500000") so spreadsheets can sum them.
 */
import type { DateRange } from '@renderer/components/ui/date-range-picker'
import {
  createFormatters,
  dateInputToEpochSeconds,
  type FormatLocale,
  formatMonth,
  toDateInputValue,
  toDecimalSafe,
} from '@renderer/lib/format'
import { saveFile } from '@renderer/lib/saveFile'
import type { NavigateFn, ParamRouteKey } from '@renderer/router'
import { baseCurrency } from '@renderer/state/Region'
import { CSV_FORMULA_ESCAPE_RE } from '@shared/csvFormula'
import Papa from 'papaparse'

// ── Ranges ────────────────────────────────────────────────────────────────

/** Inclusive epoch-seconds range for the IPC layer. */
export interface EpochRange {
  from: number
  to: number
}

/**
 * Convert a picker range to epoch seconds: `from` at 00:00:00 and `to` at
 * 23:59:59 local time. Open ends fall back to 0 / `now`. A reversed range
 * is swapped so the main-side `from <= to` guard never trips.
 */
export function rangeToEpoch(range: DateRange, now: Date = new Date()): EpochRange {
  const nowSec = Math.floor(now.getTime() / 1000)
  const from = dateInputToEpochSeconds(range.from) ?? 0
  const to = dateInputToEpochSeconds(range.to, { endOfDay: true }) ?? nowSec
  return from <= to ? { from, to } : { from: to, to: from }
}

/** "YYYY-MM-DD" as-of date → end of that local day in epoch seconds. */
export function asOfToEpoch(asOf: string, now: Date = new Date()): number {
  return dateInputToEpochSeconds(asOf, { endOfDay: true }) ?? Math.floor(now.getTime() / 1000)
}

/** Today as "YYYY-MM-DD" (local). */
export function todayInput(now: Date = new Date()): string {
  return toDateInputValue(now)
}

export type CompareMode = 'none' | 'previous' | 'lastYear'

function parseYmd(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null
}

/**
 * The comparison range for a P&L:
 *   previous — the same number of days immediately before `range`;
 *   lastYear — the same calendar dates one year earlier.
 * Returns null for 'none' or an open/invalid range.
 */
export function comparisonRange(range: DateRange, mode: CompareMode): DateRange | null {
  if (mode === 'none') return null
  const from = parseYmd(range.from)
  const to = parseYmd(range.to)
  if (!from || !to || from > to) return null
  if (mode === 'lastYear') {
    return {
      from: toDateInputValue(new Date(from.getFullYear() - 1, from.getMonth(), from.getDate())),
      to: toDateInputValue(new Date(to.getFullYear() - 1, to.getMonth(), to.getDate())),
    }
  }
  const days = Math.round((to.getTime() - from.getTime()) / 86_400_000) + 1
  const prevTo = new Date(from.getFullYear(), from.getMonth(), from.getDate() - 1)
  const prevFrom = new Date(prevTo.getFullYear(), prevTo.getMonth(), prevTo.getDate() - days + 1)
  return { from: toDateInputValue(prevFrom), to: toDateInputValue(prevTo) }
}

/** "1 Okt 2026 – 31 Okt 2026" for headers / print subtitles. */
export function formatRangeLabel(range: DateRange, locale: FormatLocale): string {
  const f = createFormatters(locale)
  const a = range.from ? f.date(range.from) : '…'
  const b = range.to ? f.date(range.to) : '…'
  return `${a} – ${b}`
}

/** Human series bucket label: "12 Okt 2026", "Mg. 12 Okt 2026", "Okt 2026". */
export function bucketLabel(
  key: string,
  granularity: 'day' | 'week' | 'month',
  locale: FormatLocale,
  weekPrefix: string
): string {
  const m = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(key)
  if (!m) return key
  if (granularity === 'month' || !m[3]) return formatMonth(Number(m[1]), Number(m[2]), locale)
  const day = createFormatters(locale).date(key)
  return granularity === 'week' ? `${weekPrefix} ${day}` : day
}

/** Short axis label: "12/10" for days/weeks, "Okt 26" for months. */
export function bucketShortLabel(
  key: string,
  granularity: 'day' | 'week' | 'month',
  locale: FormatLocale
): string {
  const m = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(key)
  if (!m) return key
  if (granularity === 'month' || !m[3]) {
    return bucketLabel(key, 'month', locale, '').replace(/ (\d{2})(\d{2})$/, ' $2')
  }
  if (/^(ja|zh)(-|$)/i.test(locale)) return `${Number(m[2])}/${Number(m[3])}`
  return `${Number(m[3])}/${Number(m[2])}`
}

// ── Document links ──────────────────────────────────────────────────────────

/** Canonical document / entity type → detail route. */
const DOC_ROUTES: Readonly<Record<string, ParamRouteKey>> = {
  sales_invoice: 'invoiceDetail',
  vendor_bill: 'billDetail',
  sales_credit_note: 'creditNoteDetail',
  purchase_debit_note: 'debitNoteDetail',
  sales_order: 'orderDetail',
  sales_quote: 'quoteDetail',
  purchase_order: 'poDetail',
  item: 'itemDetail',
  customer: 'customerDetail',
  supplier: 'supplierDetail',
}

/** Detail route for a document type (`_void` suffix ignored), or null. */
export function docRouteFor(type: string | null | undefined): ParamRouteKey | null {
  if (!type) return null
  const base = type.endsWith('_void') ? type.slice(0, -'_void'.length) : type
  return DOC_ROUTES[base] ?? null
}

/** Navigate to a document's detail page; returns false when it has no route. */
export function openDocument(
  navigate: NavigateFn,
  type: string | null | undefined,
  id: string | null | undefined
): boolean {
  const route = docRouteFor(type)
  if (!route || !id) return false
  navigate(route, { id })
  return true
}

// ── Money helpers ─────────────────────────────────────────────────────────

/** a − b as a decimal string. */
export function minus(a: string | null | undefined, b: string | null | undefined): string {
  return toDecimalSafe(a).minus(toDecimalSafe(b)).toFixed()
}

/** Σ values as a decimal string. */
export function sum(values: readonly (string | null | undefined)[]): string {
  return values.reduce((acc, v) => acc.plus(toDecimalSafe(v)), toDecimalSafe(0)).toFixed()
}

/** Percentage a / b × 100 with one decimal ("12,5%"), or "—" when b is 0. */
export function percentOf(
  a: string | null | undefined,
  b: string | null | undefined,
  locale: FormatLocale
): string {
  const den = toDecimalSafe(b)
  if (den.isZero()) return '–'
  const pct = toDecimalSafe(a).div(den).times(100)
  return `${createFormatters(locale).amount(pct.toFixed(1), 1)}%`
}

/** Is the decimal string negative? */
export function isNegative(v: string | null | undefined): boolean {
  return toDecimalSafe(v).isNegative()
}

// ── Report document model (print + CSV) ─────────────────────────────────────

/** A cell: plain text, or money / qty / pct values formatted per target. */
export type ReportCell =
  | string
  | number
  | null
  | { money: string | null | undefined; currency?: string }
  | { qty: string | null | undefined }

export type ReportRowKind = 'section' | 'subtotal' | 'total' | 'normal'

export interface ReportRow {
  cells: ReportCell[]
  kind?: ReportRowKind | undefined
}

export interface ReportColumn {
  header: string
  align?: 'left' | 'right' | undefined
}

export interface ReportDoc {
  /** Report title ("Laba Rugi"). */
  title: string
  /** Period / as-of line ("1 Okt 2026 – 31 Okt 2026"). */
  subtitle?: string | undefined
  columns: ReportColumn[]
  rows: ReportRow[]
  /** Free-text lines under the table (notes, balance checks). */
  notes?: string[] | undefined
}

function cellText(cell: ReportCell, locale: FormatLocale, target: 'html' | 'csv'): string {
  if (cell === null || cell === undefined) return ''
  if (typeof cell === 'string') return cell
  if (typeof cell === 'number') return String(cell)
  if ('money' in cell) {
    if (cell.money === null || cell.money === undefined || cell.money === '') return ''
    const currency = cell.currency ?? baseCurrency()
    if (target === 'csv') {
      const dp = currency.toUpperCase() === 'IDR' ? 0 : 2
      const fixed = toDecimalSafe(cell.money).toDecimalPlaces(dp).toFixed(dp)
      return fixed === '-0' ? '0' : fixed
    }
    return createFormatters(locale).money(cell.money, currency)
  }
  if (cell.qty === null || cell.qty === undefined || cell.qty === '') return ''
  return target === 'csv'
    ? toDecimalSafe(cell.qty).toFixed()
    : createFormatters(locale).qty(cell.qty)
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export interface PrintOptions {
  locale: FormatLocale
  /** Company name printed above the title (from company:get). */
  companyName?: string | undefined
  /** "Dicetak 12 Okt 2026 14:05" label (already translated). */
  printedLabel?: string | undefined
}

/** Self-contained A4 printable HTML for reports:print / reports:toPdf (no scripts, no assets). */
export function buildReportHtml(doc: ReportDoc, opts: PrintOptions): string {
  const head = doc.columns
    .map((c) => `<th class="${c.align === 'right' ? 'r' : ''}">${escapeHtml(c.header)}</th>`)
    .join('')
  const body = doc.rows
    .map((row) => {
      const cls = row.kind && row.kind !== 'normal' ? ` class="${row.kind}"` : ''
      if (row.kind === 'section') {
        return `<tr${cls}><td colspan="${doc.columns.length}">${escapeHtml(
          cellText(row.cells[0] ?? '', opts.locale, 'html')
        )}</td></tr>`
      }
      const tds = doc.columns
        .map((c, i) => {
          const text = cellText(row.cells[i] ?? '', opts.locale, 'html')
          return `<td class="${c.align === 'right' ? 'r' : ''}">${escapeHtml(text)}</td>`
        })
        .join('')
      return `<tr${cls}>${tds}</tr>`
    })
    .join('\n')
  const notes = (doc.notes ?? []).map((n) => `<p class="note">${escapeHtml(n)}</p>`).join('')
  return `<!DOCTYPE html>
<html lang="${opts.locale}">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(doc.title)}</title>
<style>
  @page { size: A4; margin: 14mm; }
  body { font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; color: #111; font-size: 11px; }
  .company { font-size: 13px; font-weight: 700; margin: 0; }
  h1 { font-size: 16px; margin: 2px 0 0; }
  .sub { color: #555; margin: 2px 0 10px; }
  table { width: 100%; border-collapse: collapse; }
  th, td { border-bottom: 1px solid #ddd; padding: 4px 6px; text-align: left; vertical-align: top; }
  th { background: #f3f4f6; font-weight: 600; border-bottom: 1px solid #bbb; }
  .r { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  tr.section td { background: #f9fafb; font-weight: 700; padding-top: 8px; }
  tr.subtotal td { font-weight: 600; border-top: 1px solid #bbb; }
  tr.total td { font-weight: 700; border-top: 2px solid #111; border-bottom: 2px solid #111; }
  .note { color: #555; margin: 8px 0 0; }
  .printed { color: #888; font-size: 9px; margin-top: 14px; }
</style>
</head>
<body>
${opts.companyName ? `<p class="company">${escapeHtml(opts.companyName)}</p>` : ''}
<h1>${escapeHtml(doc.title)}</h1>
${doc.subtitle ? `<p class="sub">${escapeHtml(doc.subtitle)}</p>` : ''}
<table>
<thead><tr>${head}</tr></thead>
<tbody>
${body}
</tbody>
</table>
${notes}
${opts.printedLabel ? `<p class="printed">${escapeHtml(opts.printedLabel)}</p>` : ''}
</body>
</html>`
}

/** CSV text for a report: header row + one row per report row (section rows keep their label). */
export function buildReportCsv(doc: ReportDoc, locale: FormatLocale): string {
  const rows = doc.rows.map((row) =>
    doc.columns.map((_, i) => cellText(row.cells[i] ?? '', locale, 'csv'))
  )
  return Papa.unparse(
    { fields: doc.columns.map((c) => c.header), data: rows },
    { escapeFormulae: CSV_FORMULA_ESCAPE_RE }
  )
}

/** Safe export basename: "laba-rugi-20261012". */
export function reportFilename(slug: string, now: Date = new Date()): string {
  const stamp = toDateInputValue(now).replace(/-/g, '')
  const clean = slug.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'report'
  return `${clean}-${stamp}`
}

/** Trigger a browser download of `text` (UTF-8 BOM so Excel reads "Rp"/accents right). */
export function downloadText(
  text: string,
  filename: string,
  mime = 'text/csv;charset=utf-8'
): void {
  void saveFile(new Blob([`﻿${text}`], { type: mime }), filename)
}
