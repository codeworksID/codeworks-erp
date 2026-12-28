/**
 * TDD tests for the import pipeline (plan todo 16).
 *
 * The pipeline is entity-agnostic. It accepts a Zod schema + an
 * `insertValidRow` callback so the Wave-3 CRUD modules (todos 17-21)
 * plug their own entity schema + DB insert in. This file exercises
 * the pipeline with a minimal `test_import` table to keep the surface
 * small and the assertions deterministic.
 *
 * Contract under test:
 *
 *   1. `detectFormat(filePath)` returns `'xlsx' | 'xls' | 'csv' | 'json'`
 *      based on the file extension. Unknown extensions are rejected.
 *   2. `parseFile(filePath, format)` reads an xlsx (first sheet,
 *      header-row mapping), csv (PapaParse), or json (array of objects)
 *      into `Record<string, unknown>[]`.
 *   3. `runImport({ filePath, schema, mapping, dryRun, insertValidRow,
 *      failedCsvDir })`:
 *      - Zod-validates each row (after applying the optional column-
 *        rename mapping).
 *      - Valid rows are queued; invalid rows are recorded in
 *        `failedRows` with the Zod error message.
 *      - Each valid row is inserted in its own savepoint; a row whose
 *        insert throws (duplicate code, ...) fails alone and the rest
 *        import (UAT-08).
 *      - `dryRun: true` runs the same inserts, then rolls back: it
 *        reports the same failures and leaves the DB untouched.
 *      - A csv line the parser could not read is a failed row.
 *      - When `rowsFailed > 0`, writes `userData/imports/{runId}-failed.csv`
 *        via PapaParse `unparse` with columns `row_index, reason, ...
 *        raw columns`.
 *      - Returns `{ ok: false, reason: 'transaction_failed', errors }`
 *        only for a failure outside the per-row inserts.
 *
 * All fixtures are built in-test against a temp directory; the DB is
 * an in-memory SQLite opened via `initDb(':memory:')`.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Papa from 'papaparse'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as XLSX from 'xlsx'
import { z } from 'zod'
import { closeDb, getDb, initDb } from '../src/main/db/connection'
import {
  detectFormat,
  type FailedRow,
  MAX_IMPORT_FILE_BYTES,
  MAX_IMPORT_ROWS,
  parseFile,
  readHeaders,
  runImport,
} from '../src/main/import/pipeline'

/** Minimal entity schema used by the happy-path tests. */
const testEntitySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
})
type TestEntity = z.infer<typeof testEntitySchema>

/** Build a tiny xlsx file in a temp dir with `n` rows of test data. */
function writeFixtureXlsx(filePath: string, rows: Array<Record<string, unknown>>): void {
  const sheet = XLSX.utils.json_to_sheet(rows)
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, sheet, 'Sheet1')
  writeFileSync(filePath, XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }))
}

/** Build a JSON array file. */
function writeFixtureJson(filePath: string, rows: Array<Record<string, unknown>>): void {
  writeFileSync(filePath, JSON.stringify(rows, null, 2), 'utf8')
}

describe('import pipeline (todo 16 — SheetJS + PapaParse + JSON + Zod)', () => {
  let tmpDir: string
  let importsDir: string

  beforeEach(() => {
    closeDb()
    initDb(':memory:')
    // The pipeline never applies Drizzle migrations — it only writes
    // the failed-CSV and the rows that the inject call sites choose
    // to persist. Create the temporary target table here.
    getDb().exec('CREATE TABLE test_import (id TEXT PRIMARY KEY, name TEXT NOT NULL)')

    tmpDir = mkdtempSync(join(tmpdir(), 'erp-import-test-'))
    importsDir = join(tmpDir, 'imports')
    mkdirSync(importsDir, { recursive: true })
  })

  afterEach(() => {
    closeDb()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('detectFormat', () => {
    it('returns "xlsx" for .xlsx files', () => {
      expect(detectFormat('/foo/bar.xlsx')).toBe('xlsx')
    })

    it('returns "xls" for .xls files', () => {
      expect(detectFormat('/foo/bar.xls')).toBe('xls')
    })

    it('returns "csv" for .csv files', () => {
      expect(detectFormat('/foo/bar.csv')).toBe('csv')
    })

    it('returns "json" for .json files', () => {
      expect(detectFormat('/foo/bar.json')).toBe('json')
    })

    it('matches case-insensitively (uppercase .XLSX)', () => {
      expect(detectFormat('/foo/BAR.XLSX')).toBe('xlsx')
    })

    it('throws on an unknown extension', () => {
      expect(() => detectFormat('/foo/bar.txt')).toThrow(/format/i)
    })
  })

  describe('parseFile', () => {
    it('reads xlsx first sheet, header row maps to object keys, defval fills blanks', async () => {
      const filePath = join(tmpDir, 'sample.xlsx')
      writeFixtureXlsx(filePath, [
        { id: '1', name: 'alice' },
        { id: '2', name: 'bob' },
      ])
      const rows = await parseFile(filePath, 'xlsx')
      expect(rows).toEqual([
        { id: '1', name: 'alice' },
        { id: '2', name: 'bob' },
      ])
    })

    it('reads csv with header row + skipEmptyLines greedy', async () => {
      const filePath = join(tmpDir, 'sample.csv')
      writeFileSync(filePath, 'id,name\n1,alice\n2,bob\n\n3,carol\n', 'utf8')
      const rows = await parseFile(filePath, 'csv')
      expect(rows).toEqual([
        { id: '1', name: 'alice' },
        { id: '2', name: 'bob' },
        { id: '3', name: 'carol' },
      ])
    })

    it('reads a json array of objects', async () => {
      const filePath = join(tmpDir, 'sample.json')
      writeFixtureJson(filePath, [
        { id: '1', name: 'alice' },
        { id: '2', name: 'bob' },
      ])
      const rows = await parseFile(filePath, 'json')
      expect(rows).toEqual([
        { id: '1', name: 'alice' },
        { id: '2', name: 'bob' },
      ])
    })

    it('throws when the JSON file is not an array', async () => {
      const filePath = join(tmpDir, 'broken.json')
      writeFileSync(filePath, JSON.stringify({ not: 'an array' }), 'utf8')
      await expect(parseFile(filePath, 'json')).rejects.toThrow(/array/i)
    })
  })

  describe('runImport', () => {
    /** Helper: inserts a TestEntity via the pipeline's callback. */
    const insertValidRow =
      (targetTable: 'test_import') =>
      (row: TestEntity): void => {
        getDb().prepare(`INSERT INTO ${targetTable} (id, name) VALUES (?, ?)`).run(row.id, row.name)
      }

    it('(a) xlsx happy path: 100 valid rows commits 100 rows to the DB', async () => {
      const rows = Array.from({ length: 100 }, (_, i) => ({
        id: `id-${i + 1}`,
        name: `name-${i + 1}`,
      }))
      const filePath = join(tmpDir, 'happy.xlsx')
      writeFixtureXlsx(filePath, rows)

      const result = await runImport({
        filePath,
        schema: testEntitySchema,
        insertValidRow: insertValidRow('test_import'),
        failedCsvDir: importsDir,
        dryRun: false,
      })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.rowsTotal).toBe(100)
      expect(result.rowsOk).toBe(100)
      expect(result.rowsFailed).toBe(0)
      expect(result.failedRows).toEqual([])
      expect(result.errors).toEqual([])

      const count = (
        getDb().prepare('SELECT COUNT(*) AS n FROM test_import').get() as {
          n: number
        }
      ).n
      expect(count).toBe(100)
    })

    it('(b) 1 bad row in 100: 99 ok + 1 failed + failedCsvPath written', async () => {
      const rows = Array.from({ length: 100 }, (_, i) => ({
        id: `id-${i + 1}`,
        name: i === 49 ? '' : `name-${i + 1}`,
      }))
      const filePath = join(tmpDir, 'mostly-good.xlsx')
      writeFixtureXlsx(filePath, rows)

      const result = await runImport({
        filePath,
        schema: testEntitySchema,
        insertValidRow: insertValidRow('test_import'),
        failedCsvDir: importsDir,
        dryRun: false,
      })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.rowsTotal).toBe(100)
      expect(result.rowsOk).toBe(99)
      expect(result.rowsFailed).toBe(1)
      expect(result.failedRows[0]?.rowIndex).toBe(50)
      expect(result.failedRows[0]?.reason).toMatch(/name/i)
      expect(result.failedCsvPath).toBeDefined()
      expect(existsSync(result.failedCsvPath as string)).toBe(true)

      const count = (
        getDb().prepare('SELECT COUNT(*) AS n FROM test_import').get() as {
          n: number
        }
      ).n
      expect(count).toBe(99)
    })

    it('(c) dryRun:true inserts NOTHING to the DB even when all rows are valid', async () => {
      const rows = Array.from({ length: 5 }, (_, i) => ({
        id: `id-${i + 1}`,
        name: `name-${i + 1}`,
      }))
      const filePath = join(tmpDir, 'dryrun.xlsx')
      writeFixtureXlsx(filePath, rows)

      const result = await runImport({
        filePath,
        schema: testEntitySchema,
        insertValidRow: insertValidRow('test_import'),
        failedCsvDir: importsDir,
        dryRun: true,
      })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.rowsTotal).toBe(5)
      expect(result.rowsOk).toBe(5)
      expect(result.rowsFailed).toBe(0)
      expect(result.dryRun).toBe(true)
      expect(result.failedCsvPath).toBeUndefined()

      const count = (
        getDb().prepare('SELECT COUNT(*) AS n FROM test_import').get() as {
          n: number
        }
      ).n
      expect(count).toBe(0)
    })

    it('(d) a row whose insert throws fails alone; the other rows import (UAT-08)', async () => {
      const rows = Array.from({ length: 100 }, (_, i) => ({
        id: `id-${i + 1}`,
        name: `name-${i + 1}`,
      }))
      const filePath = join(tmpDir, 'fail.xlsx')
      writeFixtureXlsx(filePath, rows)

      let inserted = 0
      const failingInsert = (row: TestEntity): void => {
        inserted += 1
        if (inserted === 50) {
          throw new Error('synthetic insert failure')
        }
        getDb().prepare('INSERT INTO test_import (id, name) VALUES (?, ?)').run(row.id, row.name)
      }

      const result = await runImport({
        filePath,
        schema: testEntitySchema,
        insertValidRow: failingInsert,
        failedCsvDir: importsDir,
        dryRun: false,
      })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.rowsTotal).toBe(100)
      expect(result.rowsOk).toBe(99)
      expect(result.rowsFailed).toBe(1)
      expect(result.failedRows[0]).toMatchObject({
        rowIndex: 50,
        reason: 'synthetic insert failure',
      })

      const count = (
        getDb().prepare('SELECT COUNT(*) AS n FROM test_import').get() as {
          n: number
        }
      ).n
      expect(count).toBe(99)
    })

    it('(d.2) the dry run reports duplicate-key rows the same way and writes nothing', async () => {
      const filePath = join(tmpDir, 'dupes.csv')
      writeFileSync(filePath, 'id,name\nA,one\nB,two\nA,again\nC,three\n', 'utf8')
      const args = {
        filePath,
        schema: testEntitySchema,
        insertValidRow: insertValidRow('test_import'),
        failedCsvDir: importsDir,
      }
      const dry = await runImport({ ...args, dryRun: true })
      expect(dry).toMatchObject({ ok: true, rowsOk: 3, rowsFailed: 1 })
      if (!dry.ok) return
      expect(dry.failedRows[0]?.rowIndex).toBe(3)
      expect(dry.failedRows[0]?.reason).toMatch(/UNIQUE/)
      const countAfterDry = (
        getDb().prepare('SELECT COUNT(*) AS n FROM test_import').get() as { n: number }
      ).n
      expect(countAfterDry).toBe(0)

      const real = await runImport({ ...args, dryRun: false })
      expect(real).toMatchObject({ ok: true, rowsOk: 3, rowsFailed: 1 })
      const ids = getDb().prepare('SELECT id FROM test_import ORDER BY id').all()
      expect(ids).toEqual([{ id: 'A' }, { id: 'B' }, { id: 'C' }])
    })

    it('(d.3) a csv line the parser cannot read is reported, not imported', async () => {
      const filePath = join(tmpDir, 'malformed.csv')
      writeFileSync(filePath, 'id,name\nA,one\nB,"two\nC,three\n', 'utf8')
      const result = await runImport({
        filePath,
        schema: testEntitySchema,
        insertValidRow: insertValidRow('test_import'),
        failedCsvDir: importsDir,
        dryRun: false,
      })
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.rowsOk).toBe(1)
      expect(result.failedRows.map((r) => r.rowIndex)).toEqual([2])
      expect(result.failedRows[0]?.reason).toMatch(/^unreadable row:/)
    })

    it('(e) failed CSV contains row_index + reason columns + raw row columns', async () => {
      const rows = Array.from({ length: 100 }, (_, i) => ({
        id: `id-${i + 1}`,
        name: i === 49 ? '' : `name-${i + 1}`,
      }))
      const filePath = join(tmpDir, 'failedcsv.xlsx')
      writeFixtureXlsx(filePath, rows)

      const result = await runImport({
        filePath,
        schema: testEntitySchema,
        insertValidRow: insertValidRow('test_import'),
        failedCsvDir: importsDir,
        dryRun: false,
      })

      expect(result.ok).toBe(true)
      if (!result.ok) return

      const csvPath = result.failedCsvPath
      expect(csvPath).toBeDefined()
      if (!csvPath) return

      const csvText = readFileSync(csvPath, 'utf8')
      const parsed = Papa.parse<Record<string, string>>(csvText, { header: true })
      const headers = parsed.meta.fields ?? []
      expect(headers).toContain('row_index')
      expect(headers).toContain('reason')
      expect(headers).toContain('id')
      expect(headers).toContain('name')
      expect(parsed.data).toHaveLength(1)
      expect(parsed.data[0]?.row_index).toBe('50')
      expect(parsed.data[0]?.id).toBe('id-50')
      expect(parsed.data[0]?.name).toBe('')
      expect(parsed.data[0]?.reason).toMatch(/name/i)
    })

    it('applies the column-rename mapping before validation', async () => {
      const filePath = join(tmpDir, 'mapping.csv')
      writeFileSync(filePath, 'identifier,full_name\nA,alice\nB,bob\n', 'utf8')

      const result = await runImport({
        filePath,
        schema: testEntitySchema,
        mapping: { identifier: 'id', full_name: 'name' },
        insertValidRow: insertValidRow('test_import'),
        failedCsvDir: importsDir,
        dryRun: false,
      })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.rowsOk).toBe(2)
      expect(result.rowsFailed).toBe(0)

      const rows = getDb().prepare('SELECT id, name FROM test_import ORDER BY id').all() as Array<{
        id: string
        name: string
      }>
      expect(rows).toEqual([
        { id: 'A', name: 'alice' },
        { id: 'B', name: 'bob' },
      ])
    })

    it('returns failedRows with raw shape intact (post-mapping raw row)', async () => {
      const filePath = join(tmpDir, 'raw-keep.csv')
      writeFileSync(filePath, 'identifier,name\n,bob\n', 'utf8') // id is empty

      const result = await runImport({
        filePath,
        schema: testEntitySchema,
        mapping: { identifier: 'id', name: 'name' },
        insertValidRow: insertValidRow('test_import'),
        failedCsvDir: importsDir,
        dryRun: false,
      })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.rowsFailed).toBe(1)
      const failedRow: FailedRow = result.failedRows[0] as FailedRow
      expect(failedRow.rowIndex).toBe(1)
      // Blank cells are normalised to null (same as xlsx `defval: null`).
      expect(failedRow.raw).toEqual({ id: null, name: 'bob' })
    })
  })

  describe('defensive parsing + export escaping (audit fixes)', () => {
    it('refuses files over the size cap before reading them', async () => {
      const filePath = join(tmpDir, 'huge.csv')
      writeFileSync(filePath, Buffer.alloc(MAX_IMPORT_FILE_BYTES + 1, 0x41))
      await expect(parseFile(filePath, 'csv')).rejects.toThrow(/too large/)
      await expect(readHeaders(filePath, 'csv')).rejects.toThrow(/too large/)
    })

    it('refuses more than MAX_IMPORT_ROWS data rows, but allows a preview slice', async () => {
      const filePath = join(tmpDir, 'many.csv')
      const lines = ['id,name']
      for (let i = 0; i <= MAX_IMPORT_ROWS; i++) lines.push(`r${i},n${i}`)
      writeFileSync(filePath, lines.join('\n'), 'utf8')
      await expect(parseFile(filePath, 'csv')).rejects.toThrow(/more than 50000 rows/)
      const preview = await parseFile(filePath, 'csv', { maxRows: 3 })
      expect(preview).toEqual([
        { id: 'r0', name: 'n0' },
        { id: 'r1', name: 'n1' },
        { id: 'r2', name: 'n2' },
      ])
    })

    it('readHeaders returns only the header row (xlsx via sheetRows, csv via preview)', async () => {
      const xlsxPath = join(tmpDir, 'h.xlsx')
      writeFixtureXlsx(xlsxPath, [
        { code: 'A', name: 'Alpha', email: null },
        { code: 'B', name: 'Beta', email: 'b@example.com' },
      ])
      expect(await readHeaders(xlsxPath, 'xlsx')).toEqual(['code', 'name', 'email'])

      const csvPath = join(tmpDir, 'h.csv')
      writeFileSync(csvPath, 'code,name\nA,Alpha\n', 'utf8')
      expect(await readHeaders(csvPath, 'csv')).toEqual(['code', 'name'])
    })

    it('xlsx formulas are read as cached values only, never as formula text', async () => {
      const filePath = join(tmpDir, 'formula.xlsx')
      const sheet = XLSX.utils.aoa_to_sheet([
        ['id', 'name'],
        ['f1', 'x'],
      ])
      sheet.B2 = { t: 's', v: 'cached', f: 'HYPERLINK("http://evil","x")' }
      const book = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(book, sheet, 'S')
      writeFileSync(filePath, XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }))
      const rows = await parseFile(filePath, 'xlsx')
      expect(rows).toEqual([{ id: 'f1', name: 'cached' }])
    })

    it('drops prototype-polluting keys from parsed rows', async () => {
      const filePath = join(tmpDir, 'proto.json')
      writeFileSync(filePath, '[{"id":"p1","name":"n","__proto__":{"polluted":true}}]', 'utf8')
      const rows = await parseFile(filePath, 'json')
      expect(rows).toEqual([{ id: 'p1', name: 'n' }])
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    })

    it('escapes formula-looking cells in the failed-rows CSV (numbers stay intact)', async () => {
      const filePath = join(tmpDir, 'inject.csv')
      writeFileSync(
        filePath,
        'id,name,note\n,=HYPERLINK("http://evil"),-1500.00\n,@SUM(A1),+62812\n',
        'utf8'
      )
      const result = await runImport({
        filePath,
        schema: testEntitySchema,
        insertValidRow: (row: TestEntity) => {
          getDb().prepare('INSERT INTO test_import (id, name) VALUES (?, ?)').run(row.id, row.name)
        },
        failedCsvDir: importsDir,
        dryRun: false,
      })
      expect(result.ok).toBe(true)
      if (!result.ok || result.failedCsvPath === undefined) throw new Error('expected failed csv')
      const csv = readFileSync(result.failedCsvPath, 'utf8')
      expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`)
      expect(csv).toContain("'@SUM(A1)")
      expect(csv).toContain(',-1500.00')
      expect(csv).toContain(',+62812')
    })
  })
})
