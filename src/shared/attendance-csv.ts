/**
 * Punch file parser: `employee_code,date,time` exported by a fingerprint
 * or face machine. Values are not checked here; main skips bad rows and
 * says why.
 */
export interface PunchRow {
  employeeCode: string
  date: string
  time: string
}

export interface ParsedPunches {
  rows: PunchRow[]
  error: null | 'empty' | 'missing_columns' | 'too_many_rows'
}

export const MAX_PUNCH_ROWS = 20000

/** Cells of one line; quoted cells may hold the separator and `""`. */
function splitLine(line: string, separator: string): string[] {
  const cells: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quoted) {
      if (ch !== '"') cell += ch
      else if (line[i + 1] === '"') {
        cell += '"'
        i++
      } else quoted = false
    } else if (ch === '"' && cell.trim() === '') {
      cell = ''
      quoted = true
    } else if (ch === separator) {
      cells.push(cell.trim())
      cell = ''
    } else cell += ch
  }
  cells.push(cell.trim())
  return cells
}

export function parsePunchCsv(text: string): ParsedPunches {
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
  const [header, ...data] = lines
  if (header === undefined) return { rows: [], error: 'empty' }
  const separator = header.includes(';') && !header.includes(',') ? ';' : ','
  const names = splitLine(header, separator).map((name) => name.toLowerCase())
  const [code, date, time] = ['employee_code', 'date', 'time'].map((name) => names.indexOf(name))
  if (code === undefined || date === undefined || time === undefined) {
    return { rows: [], error: 'missing_columns' }
  }
  if (code < 0 || date < 0 || time < 0) return { rows: [], error: 'missing_columns' }
  if (data.length > MAX_PUNCH_ROWS) return { rows: [], error: 'too_many_rows' }
  return {
    rows: data.map((line) => {
      const cells = splitLine(line, separator)
      return {
        employeeCode: cells[code] ?? '',
        date: cells[date] ?? '',
        time: cells[time] ?? '',
      }
    }),
    error: null,
  }
}
