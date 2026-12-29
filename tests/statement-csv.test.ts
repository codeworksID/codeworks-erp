/**
 * Bank statement CSV parsing (renderer side of `bank:importStatement`).
 */
import { describe, expect, it } from 'vitest'
import {
  guessMapping,
  parseStatementCsv,
  parseStatementDate,
  toStatementRows,
} from '../src/renderer/pages/bank/statementCsv'

const midnight = (y: number, m: number, d: number) =>
  Math.floor(new Date(y, m - 1, d).getTime() / 1000)

describe('statement CSV', () => {
  it('BCA style: one amount column with CR / DB, dd/mm/yyyy', () => {
    const parsed = parseStatementCsv(
      [
        'Tanggal,Keterangan,Cabang,Jumlah',
        '01/10/2026,TRSF E-BANKING CR PT MAJU,0000,"1.500.000,00 CR"',
        '02/10/2026,BIAYA ADM,0000,"15.000,00 DB"',
        '31/02/2026,TANGGAL SALAH,0000,"1,00 CR"',
      ].join('\n')
    )
    const mapping = guessMapping(parsed.headers)
    expect(mapping).toMatchObject({
      date: 'Tanggal',
      description: 'Keterangan',
      reference: 'Cabang',
      amount: 'Jumlah',
      debit: null,
      credit: null,
    })
    const out = toStatementRows(parsed, mapping, 'id')
    expect(out.rows).toEqual([
      {
        date: midnight(2026, 10, 1),
        description: 'TRSF E-BANKING CR PT MAJU',
        reference: '0000',
        amount: '1500000',
      },
      {
        date: midnight(2026, 10, 2),
        description: 'BIAYA ADM',
        reference: '0000',
        amount: '-15000',
      },
    ])
    expect(out.errors).toEqual([{ line: 3, reason: 'date' }])
  })

  it('Mandiri style: separate debit / credit columns, ISO dates', () => {
    const parsed = parseStatementCsv(
      [
        'Posting Date,Remark,Debit,Credit',
        '2026-10-05,TRANSFER IN,,2500000.00',
        '2026-10-06,PAY SUPPLIER,750000.00,',
        '2026-10-07,EMPTY,,',
      ].join('\n')
    )
    const mapping = guessMapping(parsed.headers)
    expect(mapping).toMatchObject({ amount: null, debit: 'Debit', credit: 'Credit' })
    const out = toStatementRows(parsed, mapping, 'en')
    expect(out.rows.map((r) => [r.date, r.amount])).toEqual([
      [midnight(2026, 10, 5), '2500000'],
      [midnight(2026, 10, 6), '-750000'],
    ])
    expect(out.errors).toEqual([{ line: 3, reason: 'amount' }])
  })

  it('reads two-digit years and rejects impossible dates', () => {
    expect(parseStatementDate('05-10-26')).toBe(midnight(2026, 10, 5))
    expect(parseStatementDate('2026/13/01')).toBeNull()
    expect(parseStatementDate('garbage')).toBeNull()
  })
})
