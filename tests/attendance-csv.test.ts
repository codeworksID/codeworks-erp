/**
 * Punch CSV parser (plan crm-attendance, design D15): the renderer reads a
 * fingerprint / face machine export and sends rows to
 * `attendance:importPunches`. Pure function, no validation of values.
 */
import { describe, expect, it } from 'vitest'
import { MAX_PUNCH_ROWS, parsePunchCsv } from '../src/shared/attendance-csv'

describe('parsePunchCsv', () => {
  it('parses a comma file with the three columns in any order and extra columns', () => {
    const text =
      'Time,Device,Employee_Code,DATE\n08:01,FP-1,EMP-0001,2027-01-10\n17:30,FP-1,EMP-0001,2027-01-10\n'
    expect(parsePunchCsv(text)).toEqual({
      rows: [
        { employeeCode: 'EMP-0001', date: '2027-01-10', time: '08:01' },
        { employeeCode: 'EMP-0001', date: '2027-01-10', time: '17:30' },
      ],
      error: null,
    })
  })

  it('parses semicolon files with a BOM, CRLF line ends and quoted fields', () => {
    const text =
      '\uFEFFemployee_code;date;time\r\n"EMP-0002";"2027-01-11";"08:00:30"\r\n  EMP-0003 ; 2027-01-11 ;16:45 \r\n'
    expect(parsePunchCsv(text)).toEqual({
      rows: [
        { employeeCode: 'EMP-0002', date: '2027-01-11', time: '08:00:30' },
        { employeeCode: 'EMP-0003', date: '2027-01-11', time: '16:45' },
      ],
      error: null,
    })
  })

  it('keeps commas inside quoted semicolon fields and unescapes doubled quotes', () => {
    const text =
      'employee_code;date;time;note\nEMP-0001;2027-01-10;08:00;"late, ""traffic"""\n"EMP,7";2027-01-10;09:00;x\n'
    expect(parsePunchCsv(text).rows).toEqual([
      { employeeCode: 'EMP-0001', date: '2027-01-10', time: '08:00' },
      { employeeCode: 'EMP,7', date: '2027-01-10', time: '09:00' },
    ])
  })

  it('skips blank lines and fills missing cells with empty strings', () => {
    const text = 'employee_code,date,time\n\n   \nEMP-0001,2027-01-10\n,2027-01-10,08:00\n'
    expect(parsePunchCsv(text)).toEqual({
      rows: [
        { employeeCode: 'EMP-0001', date: '2027-01-10', time: '' },
        { employeeCode: '', date: '2027-01-10', time: '08:00' },
      ],
      error: null,
    })
  })

  it('does not validate values (main does)', () => {
    expect(parsePunchCsv('employee_code,date,time\nx,2027-02-30,24:00\n').rows).toEqual([
      { employeeCode: 'x', date: '2027-02-30', time: '24:00' },
    ])
  })

  it('reports an empty file and a header without data', () => {
    expect(parsePunchCsv('')).toEqual({ rows: [], error: 'empty' })
    expect(parsePunchCsv('\uFEFF\n  \n')).toEqual({ rows: [], error: 'empty' })
    expect(parsePunchCsv('employee_code,date,time\n')).toEqual({ rows: [], error: null })
  })

  it('reports missing columns', () => {
    expect(parsePunchCsv('code,date,time\nEMP-0001,2027-01-10,08:00\n')).toEqual({
      rows: [],
      error: 'missing_columns',
    })
    expect(parsePunchCsv('employee_code;datetime\nEMP-0001;2027-01-10 08:00\n')).toEqual({
      rows: [],
      error: 'missing_columns',
    })
  })

  it('refuses more than MAX_PUNCH_ROWS data rows', () => {
    expect(MAX_PUNCH_ROWS).toBe(20000)
    const line = 'EMP-0001,2027-01-10,08:00'
    const ok = [
      'employee_code,date,time',
      ...Array.from({ length: MAX_PUNCH_ROWS }, () => line),
    ].join('\n')
    expect(parsePunchCsv(ok).rows).toHaveLength(MAX_PUNCH_ROWS)
    expect(parsePunchCsv(`${ok}\n${line}`)).toEqual({ rows: [], error: 'too_many_rows' })
  })
})
