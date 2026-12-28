/**
 * CSV / spreadsheet formula-injection guard (shared by main + renderer).
 *
 * A cell whose text starts with `=`, `+`, `-`, `@`, TAB or CR is
 * evaluated as a formula by Excel / LibreOffice / Sheets when the CSV is
 * opened (`=HYPERLINK(...)`, `=cmd|' /C calc'!A0`, …). Every CSV we
 * export runs its string cells through this guard, which prefixes such
 * cells with a single quote so they are shown as text.
 *
 * Plain numeric strings (`-1500.00`, `+62`) are exempt: they cannot
 * carry a formula, and escaping them would corrupt negative decimal-string
 * money amounts in reports.
 *
 * Use with PapaParse: `Papa.unparse(rows, { escapeFormulae: CSV_FORMULA_ESCAPE_RE })`
 * (Papa prefixes matching string cells with `'`), or call
 * `escapeCsvFormula` directly.
 */
export const CSV_FORMULA_ESCAPE_RE = /^(?![+-]?\d+(?:[.,]\d+)*$)[=+\-@\t\r]/

/** Prefix a formula-looking string with `'`; other values pass through. */
export function escapeCsvFormula<T>(value: T): T | string {
  return typeof value === 'string' && CSV_FORMULA_ESCAPE_RE.test(value) ? `'${value}` : value
}
