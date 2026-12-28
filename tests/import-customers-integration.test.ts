/**
 * TDD integration test — import a customer xlsx through the pipeline
 * + entity-specific insert and assert rows land in the customers
 * table (plan todo 17).
 *
 * This is the end-to-end wire-up: the renderer-facing handler in
 * `src/main/ipc/import-handler.ts` calls the entity-agnostic pipeline
 * (`src/main/import/pipeline.ts`) with the customer's Zod schema and
 * an `insertValidRow` callback that delegates to `createCustomer`.
 *
 * Why we test the handler (not the renderer dialog): the dialog is
 * pure UI; the actual import persistence happens in the handler. The
 * dialog test (`tests/mapping-dialog.test.tsx`) covers the UI slice;
 * this file covers the data slice.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as XLSX from 'xlsx'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import { handleImportRun } from '../src/main/ipc/import-handler'
import { listCustomers } from '../src/main/masters/service'

/** Build a customer xlsx in tmpDir with the given rows. */
function writeFixtureXlsx(filePath: string, rows: Array<Record<string, unknown>>): void {
  const sheet = XLSX.utils.json_to_sheet(rows)
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, sheet, 'Customers')
  writeFileSync(filePath, XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }))
}

describe('customer xlsx import — integration (todo 17)', () => {
  let tmpDir: string
  let userDataPath: string

  beforeEach(() => {
    closeDb()
    initDb(':memory:')
    applyMigrations(getDb(), resolve('./drizzle'))
    seedCurrencies(getDb())
    tmpDir = mkdtempSync(join(tmpdir(), 'erp-import-cust-'))
    userDataPath = tmpDir
    mkdirSync(join(userDataPath, 'imports'), { recursive: true })
  })

  afterEach(() => {
    flushSync()
    resetAuditWriterForTests()
    closeDb()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('(a) imports a clean customers xlsx: 5 rows land in the customers table', async () => {
    const filePath = join(tmpDir, 'customers-clean.xlsx')
    writeFixtureXlsx(filePath, [
      { code: 'C-001', name: 'Acme Corp', email: 'billing@acme.com' },
      { code: 'C-002', name: 'Beta LLC', email: 'ap@beta.com' },
      { code: 'C-003', name: 'Gamma Inc' },
      { code: 'C-004', name: 'Delta Co' },
      { code: 'C-005', name: 'Epsilon GmbH', taxId: 'TAX-5' },
    ])

    const result = await handleImportRun(
      {
        path: filePath,
        entity: 'customer',
        fileFormat: 'xlsx',
        mapping: {},
      },
      { userDataPath }
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.rowsTotal).toBe(5)
    expect(result.rowsOk).toBe(5)
    expect(result.rowsFailed).toBe(0)
    expect(result.failedRows).toEqual([])

    const stored = listCustomers({})
    expect(stored).toHaveLength(5)
    expect(stored.map((c) => c.code).sort()).toEqual(['C-001', 'C-002', 'C-003', 'C-004', 'C-005'])
  })

  it('(b) applies a column rename mapping (CustomerID → code, FullName → name)', async () => {
    const filePath = join(tmpDir, 'customers-renamed.xlsx')
    writeFixtureXlsx(filePath, [
      { CustomerID: 'X-001', FullName: 'Alice', Email: 'alice@example.com' },
      { CustomerID: 'X-002', FullName: 'Bob' },
    ])

    const result = await handleImportRun(
      {
        path: filePath,
        entity: 'customer',
        fileFormat: 'xlsx',
        mapping: { CustomerID: 'code', FullName: 'name', Email: 'email' },
      },
      { userDataPath }
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.rowsOk).toBe(2)
    expect(result.rowsFailed).toBe(0)

    const stored = listCustomers({})
    expect(stored).toHaveLength(2)
    expect(stored.find((c) => c.code === 'X-001')?.email).toBe('alice@example.com')
  })

  it('(c) reports failed rows when the mapping leaves required fields empty', async () => {
    const filePath = join(tmpDir, 'customers-mixed.xlsx')
    writeFixtureXlsx(filePath, [
      { code: 'OK-1', name: 'Good One' },
      { code: '', name: 'Bad — missing code' },
      { code: 'OK-2', name: 'Another Good One' },
      { code: 'BAD', name: '' },
    ])

    const result = await handleImportRun(
      {
        path: filePath,
        entity: 'customer',
        fileFormat: 'xlsx',
        mapping: {},
      },
      { userDataPath }
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.rowsTotal).toBe(4)
    expect(result.rowsOk).toBe(2)
    expect(result.rowsFailed).toBe(2)
    expect(result.failedRows.map((r) => r.rowIndex).sort()).toEqual([2, 4])
    expect(result.failedCsvPath).toBeDefined()

    const stored = listCustomers({})
    expect(stored.map((c) => c.code).sort()).toEqual(['OK-1', 'OK-2'])
  })

  it('(d) dryRun:true returns the validation result without inserting any rows', async () => {
    const filePath = join(tmpDir, 'customers-dryrun.xlsx')
    writeFixtureXlsx(filePath, [
      { code: 'D-1', name: 'Dry One' },
      { code: 'D-2', name: 'Dry Two' },
    ])

    const result = await handleImportRun(
      {
        path: filePath,
        entity: 'customer',
        fileFormat: 'xlsx',
        mapping: {},
        dryRun: true,
      },
      { userDataPath }
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.dryRun).toBe(true)
    expect(result.rowsOk).toBe(2)
    expect(listCustomers({})).toEqual([])
  })
})
