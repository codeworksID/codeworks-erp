/**
 * Generic entity-agnostic import pipeline (plan todo 16).
 *
 * Reads a tabular file (xlsx / xls / csv / json), validates each row
 * with a caller-supplied Zod schema, and writes the valid rows to the
 * database inside one `db.transaction()`, each row in its own savepoint. The pipeline itself is
 * entity-agnostic: it takes the schema + an `insertValidRow` callback
 * so each Wave-3 module (todos 17-21: customers, suppliers, items,
 * sales, purchasing) can plug in its own DB write without bloating
 * this module.
 *
 * Behavioral contract:
 *
 *   - Format detection by extension (`.xlsx` / `.xls` → SheetJS,
 *     `.csv` → PapaParse, `.json` → JSON.parse). Case-insensitive.
 *   - Per row: apply the optional `mapping` (column rename map), then
 *     `schema.safeParse(...)`. Valid → queued; invalid → recorded in
 *     `failedRows` with the Zod error message and the (post-mapping)
 *     raw row payload.
 *   - Every valid row is inserted in its own savepoint inside one
 *     `db.transaction()`. A row whose insert throws (a duplicate code,
 *     a rule the service enforces) is rolled back on its own and
 *     reported in `failedRows`; the other rows still import.
 *   - `dryRun: true` runs exactly the same inserts and then rolls the
 *     whole transaction back, so the dry run reports the same failures
 *     (duplicates included) as the real run and leaves the DB untouched.
 *   - Only an unexpected failure outside the per-row inserts returns
 *     `{ ok: false, reason: 'transaction_failed' }` (nothing imported).
 *   - A CSV line the parser could not read cleanly (e.g. an unclosed
 *     quote that swallows the next line) is reported as a failed row
 *     instead of being imported half-read.
 *   - When `rowsFailed > 0`, writes `<failedCsvDir>/{runId}-failed.csv`
 *     via PapaParse `unparse`. The CSV always carries a `row_index`
 *     column (1-based, matching xlsx/csv row semantics) and a `reason`
 *     column, followed by every column from the (post-mapping) raw
 *     row. Formula-looking cells are escaped (`src/shared/csvFormula.ts`).
 *   - Defensive parsing: 20 MB file cap, 50k row cap, SheetJS reads
 *     values only (no formulas/HTML), blank cells → `null`, and
 *     prototype-polluting keys are dropped. `readHeaders` is the cheap
 *     header-only read for the picker preview.
 *
 * The pipeline never applies Drizzle migrations. The caller is
 * responsible for any schema that the `insertValidRow` callback
 * touches — typically a domain table created in `src/main/db/schema.ts`
 * by the entity owner.
 *
 * Why `failedCsvDir` is a parameter (not a global `userData` read):
 * tests need a per-test temp directory; production code passes
 * `join(app.getPath('userData'), 'imports')`. Avoids a hard dependency
 * on `electron.app` from this module (keeps it pure-Node + vitestable).
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'

import { nanoid } from 'nanoid'
import Papa from 'papaparse'
import * as XLSX from 'xlsx'
import type { ZodTypeAny, z } from 'zod'

import { CSV_FORMULA_ESCAPE_RE } from '../../shared/csvFormula'
import { getDb } from '../db/connection'

/** Format discriminator — mirrors `detectFormat`. */
export type ImportFormat = 'xlsx' | 'xls' | 'csv' | 'json'

/** A single row that failed schema validation. */
export interface FailedRow {
  /** 1-based row index in the source file (header row excluded). */
  readonly rowIndex: number
  /** Human-readable Zod error message. */
  readonly reason: string
  /** The raw (post-mapping) row payload, so the caller can fix it. */
  readonly raw: Record<string, unknown>
}

/** Successful-import summary. */
export interface ImportSuccess {
  readonly ok: true
  readonly rowsTotal: number
  readonly rowsOk: number
  readonly rowsFailed: number
  readonly failedRows: readonly FailedRow[]
  /** Path to the failed-rows CSV; only present when rowsFailed > 0. */
  readonly failedCsvPath?: string
  readonly errors: readonly string[]
  readonly dryRun: boolean
  /** Unique id for this run (nanoid). Echoed back so callers can correlate. */
  readonly runId: string
}

/** Failure summary — currently only used for transaction rollback. */
export interface ImportFailure {
  readonly ok: false
  readonly reason: 'transaction_failed'
  readonly errors: readonly string[]
  readonly rowsTotal: number
  readonly dryRun: boolean
  readonly runId: string
}

export type ImportResult = ImportSuccess | ImportFailure

/** Optional column-rename map: `{ sourceColumn: targetKey }`. */
export type ColumnMapping = Readonly<Record<string, string>>

/** Caller-supplied write hook: receive one validated row, persist it. */
export type InsertValidRow<S extends ZodTypeAny> = (row: z.infer<S>) => void

export interface RunImportArgs<S extends ZodTypeAny> {
  readonly filePath: string
  readonly schema: S
  /** Optional column rename map applied before validation. */
  readonly mapping?: ColumnMapping
  /** Valid-row write hook. NOT called when `dryRun: true`. */
  readonly insertValidRow: InsertValidRow<S>
  /** Directory for the failed-rows CSV. Created if absent. */
  readonly failedCsvDir: string
  /** When true, the DB is not touched and no CSV is written. */
  readonly dryRun: boolean
}

/**
 * Detect a file's import format by extension. Case-insensitive.
 *
 * @throws if the extension is not one of `.xlsx` / `.xls` / `.csv` / `.json`.
 */
export function detectFormat(filePath: string): ImportFormat {
  const ext = extname(filePath).toLowerCase().replace(/^\./, '')
  switch (ext) {
    case 'xlsx':
      return 'xlsx'
    case 'xls':
      return 'xls'
    case 'csv':
      return 'csv'
    case 'json':
      return 'json'
    default:
      throw new Error(
        `Unsupported import format: ${ext ? `.${ext}` : '(no extension)'}. ` +
          'Supported: .xlsx, .xls, .csv, .json.'
      )
  }
}

/** Hard cap on the size of an import file (bytes). Larger files are refused before reading. */
export const MAX_IMPORT_FILE_BYTES = 20 * 1024 * 1024

/** Hard cap on data rows per import (header excluded). */
export const MAX_IMPORT_ROWS = 50_000

/** Keys that must never be copied from untrusted row objects. */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface ParseFileOptions {
  /**
   * Read at most this many data rows (preview). Without it the whole
   * file is read and more than {@link MAX_IMPORT_ROWS} rows is an error.
   */
  readonly maxRows?: number | undefined
  /**
   * Filled with parser complaints per 0-based data row (csv only: e.g.
   * an unclosed quote). Those rows must not be imported as read.
   */
  readonly rowErrors?: Map<number, string> | undefined
}

/** Refuse oversized files up front (statSync — never reads the bytes). */
function assertFileSize(filePath: string): void {
  const { size } = statSync(filePath)
  if (size > MAX_IMPORT_FILE_BYTES) {
    throw new Error(
      `Import file is too large (${Math.ceil(size / (1024 * 1024))} MB); the limit is ${MAX_IMPORT_FILE_BYTES / (1024 * 1024)} MB.`
    )
  }
}

function tooManyRows(): Error {
  return new Error(
    `Import file has more than ${MAX_IMPORT_ROWS} rows; split it into smaller files.`
  )
}

/**
 * Copy one parsed row into a fresh plain object:
 *   - drops prototype-polluting keys (`__proto__`, `constructor`, …);
 *   - turns blank / whitespace-only strings into `null`, so an empty
 *     cell means the same thing in every format (`defval: null` for
 *     xlsx) and required-field schemas reject it.
 */
function sanitizeRow(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) continue
    out[k] = typeof v === 'string' && v.trim() === '' ? null : v
  }
  return out
}

/** SheetJS read options: values only — no formulas, HTML, styles or macros. */
function readWorkbook(buf: Buffer, sheetRows?: number): XLSX.WorkBook {
  return XLSX.read(buf, {
    type: 'buffer',
    dense: true,
    cellFormula: false,
    cellHTML: false,
    cellStyles: false,
    cellNF: false,
    bookVBA: false,
    ...(sheetRows === undefined ? {} : { sheetRows }),
  })
}

function firstSheet(book: XLSX.WorkBook, filePath: string): XLSX.WorkSheet {
  const firstSheetName = book.SheetNames[0]
  if (!firstSheetName) {
    throw new Error(`xlsx file has no sheets: ${filePath}`)
  }
  const sheet = book.Sheets[firstSheetName]
  if (!sheet) {
    throw new Error(`xlsx sheet not found: ${firstSheetName}`)
  }
  return sheet
}

/**
 * Read a file into `Record<string, unknown>[]`. Dispatches on `format`:
 *   - `xlsx` / `xls`: SheetJS `read` from buffer (dense, values only —
 *     formulas/HTML are never parsed), first sheet, header row = row 1,
 *     `defval: null` so empty cells surface as explicit `null`.
 *   - `csv`: PapaParse `parse` with `header: true, skipEmptyLines: 'greedy'`
 *     so stray blank lines don't show up as `{}` rows.
 *   - `json`: native `JSON.parse`. Must be an array of objects.
 *
 * Defensive limits: files over {@link MAX_IMPORT_FILE_BYTES} are refused
 * before reading; more than {@link MAX_IMPORT_ROWS} data rows is an
 * error (unless `maxRows` asks for a preview slice). Every row is
 * sanitized (see `sanitizeRow`).
 */
export async function parseFile(
  filePath: string,
  format: ImportFormat,
  options: ParseFileOptions = {}
): Promise<Array<Record<string, unknown>>> {
  assertFileSize(filePath)
  const preview = options.maxRows
  // Read one row past the cap so an over-limit file is detected.
  const limit = preview ?? MAX_IMPORT_ROWS + 1
  let rows: unknown[]
  switch (format) {
    case 'xlsx':
    case 'xls': {
      // `sheetRows` counts the header row too.
      const sheet = firstSheet(readWorkbook(readFileSync(filePath), limit + 1), filePath)
      rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: null })
      break
    }
    case 'csv': {
      const text = readFileSync(filePath, 'utf8')
      // Step mode: each callback is one data row with ITS OWN errors
      // (the batch `errors[].row` numbering is not reliable once empty
      // lines are skipped). A broken quote or extra columns means the
      // row was not read as written, so it is flagged, not imported.
      const parsedRows: Array<Record<string, unknown>> = []
      Papa.parse<Record<string, unknown>>(text, {
        header: true,
        skipEmptyLines: 'greedy',
        preview: limit,
        step: (step) => {
          const problems = step.errors.filter(
            (e) => e.type === 'Quotes' || e.code === 'TooManyFields'
          )
          if (problems.length > 0) {
            options.rowErrors?.set(parsedRows.length, problems.map((e) => e.message).join('; '))
          }
          parsedRows.push(step.data)
        },
      })
      rows = parsedRows
      break
    }
    case 'json': {
      const text = readFileSync(filePath, 'utf8')
      const data: unknown = JSON.parse(text)
      if (!Array.isArray(data)) {
        throw new Error(`json import must be an array of objects: ${filePath}`)
      }
      if (data.some((r) => r === null || typeof r !== 'object' || Array.isArray(r))) {
        throw new Error(`json import must be an array of objects: ${filePath}`)
      }
      rows = data.slice(0, limit)
      break
    }
  }
  if (preview === undefined && rows.length > MAX_IMPORT_ROWS) {
    throw tooManyRows()
  }
  return rows.map(sanitizeRow)
}

/**
 * Header-only read for the file picker: returns the column names
 * without materialising the data rows (xlsx uses `sheetRows: 1`, csv
 * `preview: 1`). Subject to the same size cap as `parseFile`.
 */
export async function readHeaders(filePath: string, format: ImportFormat): Promise<string[]> {
  assertFileSize(filePath)
  const keep = (names: unknown[]): string[] =>
    names
      .filter((n) => n !== null && n !== undefined && String(n).trim() !== '')
      .map(String)
      .filter((n) => !FORBIDDEN_KEYS.has(n))
  switch (format) {
    case 'xlsx':
    case 'xls': {
      const sheet = firstSheet(readWorkbook(readFileSync(filePath), 1), filePath)
      const [header] = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: null })
      return keep(header ?? [])
    }
    case 'csv': {
      const parsed = Papa.parse<unknown[]>(readFileSync(filePath, 'utf8'), {
        header: false,
        preview: 1,
      })
      return keep(parsed.data[0] ?? [])
    }
    case 'json': {
      const [first] = await parseFile(filePath, format, { maxRows: 1 })
      return keep(Object.keys(first ?? {}))
    }
  }
}

/**
 * Run the full import pipeline:
 *
 *   1. Detect format from the file extension.
 *   2. Parse every row.
 *   3. Apply the optional `mapping` (column rename).
 *   4. `schema.safeParse` each row. Valid → queued; invalid (or a csv
 *      line the parser could not read) → `failedRows`.
 *   5. Insert the valid rows, each in a savepoint inside one
 *      transaction; a row that throws joins `failedRows`. `dryRun`
 *      rolls the transaction back at the end.
 *   6. If `rowsFailed > 0`, write `<failedCsvDir>/{runId}-failed.csv`.
 */
export async function runImport<S extends ZodTypeAny>(
  args: RunImportArgs<S>
): Promise<ImportResult> {
  const { filePath, schema, mapping, insertValidRow, failedCsvDir, dryRun } = args
  const format = detectFormat(filePath)
  const rowErrors = new Map<number, string>()
  const rows = await parseFile(filePath, format, { rowErrors })
  const runId = nanoid()

  // Phase 1: validate every row. This runs even on dryRun — the caller
  // still wants the failed-rows summary.
  const failedRows: FailedRow[] = []
  const validRows: Array<{ rowIndex: number; row: z.infer<S>; raw: Record<string, unknown> }> = []
  rows.forEach((rawRow, idx) => {
    const rowIndex = idx + 1
    const mapped = applyMapping(rawRow, mapping)
    const parseError = rowErrors.get(idx)
    if (parseError !== undefined) {
      failedRows.push({ rowIndex, reason: `unreadable row: ${parseError}`, raw: mapped })
      return
    }
    const result = schema.safeParse(mapped)
    if (result.success) {
      validRows.push({ rowIndex, row: result.data, raw: mapped })
    } else {
      const reason = result.error.issues
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ')
      failedRows.push({ rowIndex, reason, raw: mapped })
    }
  })

  // Phase 2: insert every valid row in its own savepoint, so one bad row
  // (a duplicate code, ...) fails alone. A dry run does the same and then
  // rolls everything back, so it reports exactly what the real run would.
  let transactionFailure: string | undefined
  let rowsOk = 0
  if (validRows.length > 0) {
    const db = getDb()
    const dryRunRollback = new Error('import dry run: roll back')
    try {
      db.transaction(() => {
        for (const { rowIndex, row, raw } of validRows) {
          try {
            db.transaction(() => insertValidRow(row))()
            rowsOk += 1
          } catch (err) {
            failedRows.push({ rowIndex, reason: insertFailureReason(err), raw })
          }
        }
        if (dryRun) throw dryRunRollback
      })()
    } catch (err) {
      if (err !== dryRunRollback) {
        transactionFailure = err instanceof Error ? err.message : String(err)
      }
    }
    failedRows.sort((a, b) => a.rowIndex - b.rowIndex)
  }

  // Phase 3: write failed-rows CSV when applicable.
  let failedCsvPath: string | undefined
  if (failedRows.length > 0) {
    mkdirSync(failedCsvDir, { recursive: true })
    failedCsvPath = joinFailedCsvPath(failedCsvDir, runId)
    writeFailedCsv(failedCsvPath, failedRows)
  }

  if (transactionFailure !== undefined) {
    return {
      ok: false,
      reason: 'transaction_failed',
      errors: [transactionFailure],
      rowsTotal: rows.length,
      dryRun,
      runId,
    }
  }

  return {
    ok: true,
    rowsTotal: rows.length,
    rowsOk,
    rowsFailed: failedRows.length,
    failedRows,
    ...(failedCsvPath === undefined ? {} : { failedCsvPath }),
    errors: failedRows.map((r) => `row ${r.rowIndex}: ${r.reason}`),
    dryRun,
    runId,
  }
}

// ── helpers ──────────────────────────────────────────────────────────

/** Readable reason for a row the service refused (e.g. a duplicate code). */
function insertFailureReason(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  const duplicate = /^(customer|supplier)_code_exists: (.*)$/.exec(message)
  if (duplicate) return `code: "${duplicate[2]}" already exists`
  if (/UNIQUE constraint failed: items\.sku/i.test(message)) return 'sku: already exists'
  return message
}

export function applyMapping(
  raw: Record<string, unknown>,
  mapping: ColumnMapping | undefined
): Record<string, unknown> {
  if (!mapping) return raw
  const out: Record<string, unknown> = {}
  for (const [srcKey, value] of Object.entries(raw)) {
    const targetKey = mapping[srcKey] ?? srcKey
    out[targetKey] = value
  }
  return out
}

function joinFailedCsvPath(dir: string, runId: string): string {
  return join(dir, `${runId}-failed.csv`)
}

function writeFailedCsv(filePath: string, failedRows: readonly FailedRow[]): void {
  const seen = new Set<string>()
  const rawKeys: string[] = []
  for (const row of failedRows) {
    for (const k of Object.keys(row.raw)) {
      if (!seen.has(k)) {
        seen.add(k)
        rawKeys.push(k)
      }
    }
  }
  const fields = ['row_index', 'reason', ...rawKeys]
  const records = failedRows.map((r) => ({
    row_index: r.rowIndex,
    reason: r.reason,
    ...stringifyRaw(r.raw),
  }))
  // The failed-rows CSV echoes user-supplied cells back: escape anything
  // a spreadsheet would evaluate as a formula.
  const csv = Papa.unparse(records, { columns: fields, escapeFormulae: CSV_FORMULA_ESCAPE_RE })
  writeFileSync(filePath, csv, 'utf8')
}

function stringifyRaw(raw: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    out[k] = v === null || v === undefined ? '' : String(v)
  }
  return out
}
