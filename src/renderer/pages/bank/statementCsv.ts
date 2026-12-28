/**
 * Bank statement CSV → statement rows for `bank:importStatement`.
 *
 * Indonesian internet-banking exports differ per bank, so the user maps
 * columns (guessed from the headers): a date, a description, an optional
 * reference, and either one signed amount column or separate debit
 * (money out) and credit (money in) columns. Handles `dd/mm/yyyy`,
 * `dd-mm-yyyy`, `dd/mm/yy` and `yyyy-mm-dd` dates, `1.234.567,89` /
 * `1,234,567.89` amounts and a trailing `CR` (in) / `DB` (out) marker.
 */
import { type FormatLocale, parseMoneyInput } from '@renderer/lib/format'
import Papa from 'papaparse'

export interface StatementMapping {
  date: string
  description: string
  reference: string | null
  /** One signed amount column, or null when debit / credit are used. */
  amount: string | null
  debit: string | null
  credit: string | null
}

export interface ParsedStatement {
  headers: string[]
  records: Array<Record<string, string>>
}

export interface StatementRow {
  date: number
  description: string
  reference: string | null
  amount: string
}

export function parseStatementCsv(text: string): ParsedStatement {
  const parsed = Papa.parse<Record<string, string>>(text.replace(/^﻿/, ''), {
    header: true,
    skipEmptyLines: 'greedy',
    transformHeader: (h) => h.trim(),
  })
  return {
    headers: (parsed.meta.fields ?? []).filter((h) => h !== ''),
    records: parsed.data,
  }
}

const find = (headers: string[], patterns: RegExp[]): string | null =>
  headers.find((h) => patterns.some((p) => p.test(h))) ?? null

/** Best guess of the column mapping from typical header names (ID / EN). */
export function guessMapping(headers: string[]): StatementMapping {
  const debit = find(headers, [/^(debit|debet|db|mutasi debet|withdrawal|keluar)/i])
  const credit = find(headers, [/^(credit|kredit|cr|mutasi kredit|deposit|masuk)/i])
  const amount = debit && credit ? null : find(headers, [/^(amount|jumlah|nominal|mutasi|nilai)/i])
  return {
    date:
      find(headers, [/^(date|tanggal|tgl|tanggal transaksi|posting date)/i]) ?? headers[0] ?? '',
    description:
      find(headers, [/^(description|keterangan|uraian|remark|deskripsi)/i]) ?? headers[1] ?? '',
    reference: find(headers, [/^(reference|ref|referensi|no\.? ?ref|cabang)/i]),
    amount,
    debit: amount ? null : debit,
    credit: amount ? null : credit,
  }
}

/** A statement date at 12:00 Jakarta time, as unix seconds; null if unreadable. */
export function parseStatementDate(raw: string | undefined): number | null {
  const s = (raw ?? '').trim()
  let y: number
  let m: number
  let d: number
  let match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s)
  if (match) {
    y = Number(match[1])
    m = Number(match[2])
    d = Number(match[3])
  } else {
    match = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})\b/.exec(s)
    if (!match) return null
    d = Number(match[1])
    m = Number(match[2])
    y = Number(match[3])
    if (y < 100) y += 2000
  }
  const date = new Date(Date.UTC(y, m - 1, d, 5))
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    return null
  }
  return Math.floor(date.getTime() / 1000)
}

/** Signed amount from one cell (`CR` = in, `DB` = out); null if unreadable / empty. */
function cellAmount(raw: string | undefined, locale: FormatLocale): string | null {
  let s = (raw ?? '').trim()
  if (s === '') return null
  let sign = 1
  const marker = /\s*(CR|DB|D|K)$/i.exec(s)
  if (marker) {
    const tag = marker[1]?.toUpperCase()
    sign = tag === 'DB' || tag === 'D' ? -1 : 1
    s = s.slice(0, marker.index)
  }
  const v = parseMoneyInput(s, locale)
  if (v === null) return null
  return sign < 0 && !v.startsWith('-') ? `-${v}` : v
}

/** Records → statement rows; unreadable lines come back in `errors` (1-based). */
export function toStatementRows(
  parsed: ParsedStatement,
  mapping: StatementMapping,
  locale: FormatLocale = 'id'
): { rows: StatementRow[]; errors: Array<{ line: number; reason: 'date' | 'amount' }> } {
  const rows: StatementRow[] = []
  const errors: Array<{ line: number; reason: 'date' | 'amount' }> = []
  parsed.records.forEach((r, i) => {
    const line = i + 1
    const date = parseStatementDate(r[mapping.date])
    if (date === null) {
      errors.push({ line, reason: 'date' })
      return
    }
    let amount: string | null
    if (mapping.amount) {
      amount = cellAmount(r[mapping.amount], locale)
    } else {
      const out = mapping.debit ? cellAmount(r[mapping.debit], locale) : null
      const into = mapping.credit ? cellAmount(r[mapping.credit], locale) : null
      const outAbs = out ? out.replace(/^-/, '') : null
      const inAbs = into ? into.replace(/^-/, '') : null
      amount =
        inAbs && Number(inAbs) !== 0 ? inAbs : outAbs && Number(outAbs) !== 0 ? `-${outAbs}` : null
    }
    if (amount === null || Number(amount) === 0) {
      errors.push({ line, reason: 'amount' })
      return
    }
    rows.push({
      date,
      description: (r[mapping.description] ?? '').trim().slice(0, 300),
      reference: mapping.reference
        ? (r[mapping.reference] ?? '').trim().slice(0, 120) || null
        : null,
      amount,
    })
  })
  return { rows, errors }
}
