/**
 * Parity — spreadsheet import (import:*): the Open dialog and header read,
 * saved column mappings, the preview, and the import pipeline with its
 * failed-rows CSV report.
 *
 * Runs against the Rust core. The
 * Open dialog and the app data folder come from host-kit (label `import`);
 * the report lands in `<app data>/imports/<runId>-failed.csv`.
 *
 * Input files are generated per backend into a temp folder: CSV with a
 * BOM, quoted commas / quotes / newlines, blank and whitespace-only lines,
 * an extra field, an unterminated quote and formula-looking cells; XLSX
 * and real BIFF8 XLS written with SheetJS (string and number cells and a
 * blank header cell, no date cells); JSON with prototype keys.
 *
 * The parsing rules the Rust side (csv + calamine crates) must imitate are
 * spelled out by the expectations here: PapaParse strips the BOM, keeps
 * header text as written (no trimming), renames a duplicate header to
 * `<name>_1`, skips blank and whitespace-only lines, reports an extra
 * field under `__parsed_extra`; SheetJS names a blank header cell
 * `__EMPTY`, skips blank rows, keeps numbers as numbers (JS formatting when
 * stringified: 1e+21, 1500.5); every format turns blank / whitespace-only
 * strings into null and drops `__proto__` / `constructor` / `prototype`.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import * as XLSX from 'xlsx'
import { ADMIN_WINDOW, insertCustomer, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, type Envelope, rustBackend, T0 } from './harness'
import { setHost, startWithHost } from './host-kit'

const GUEST_WINDOW = 3
const TOKEN = /^imp_[0-9a-f]{32}$/
const RUN_ID = /^[A-Za-z0-9_-]{21}$/
const UNKNOWN_TOKEN = 'Unknown or expired import file; pick the file again'
const PICK_KEYS = ['ok', 'fileToken', 'fileName', 'path', 'format', 'headers']
const RUN_KEYS = [
  'ok',
  'runId',
  'rowsTotal',
  'rowsOk',
  'rowsFailed',
  'failedRows',
  'failedCsvPath',
  'dryRun',
]
const MAPPING_KEYS = [
  'id',
  'name',
  'entity',
  'fileFormat',
  'mapping',
  'createdByUserId',
  'createdAt',
]

const CHANNELS = [
  'import:pickFile',
  'import:saveMapping',
  'import:listMappings',
  'import:deleteMapping',
  'import:run',
  'import:previewRows',
] as const

const SAMPLE: Record<(typeof CHANNELS)[number], unknown> = {
  'import:pickFile': { entity: 'customer' },
  'import:saveMapping': {
    name: 'M',
    entity: 'customer',
    fileFormat: 'csv',
    mapping: { a: 'code' },
  },
  'import:listMappings': {},
  'import:deleteMapping': { id: 'x' },
  'import:run': { fileToken: 'imp_x', entity: 'customer', fileFormat: 'csv', mapping: {} },
  'import:previewRows': { fileToken: 'imp_x', entity: 'customer', fileFormat: 'csv', mapping: {} },
}

// ── fixture files ─────────────────────────────────────────────────────────

/**
 * Customers CSV: BOM, a padded header, a duplicate `code` header, quoted
 * comma / quote / newline, a blank and a whitespace-only line, a bad
 * email, formula-looking cells, an extra field, a duplicate code and,
 * last, an unterminated quote that swallows the rest of the file.
 */
const CUSTOMERS_CSV = [
  '﻿code, name ,email,phone,code',
  'C-1,"Toko, ""Maju""",a@b.co,0812,x',
  '',
  '  ,  ,,,',
  'C-2,"Baris\nDua",bad,=1+1,y',
  'C-3,+CMD,,@SUM,z,extra',
  'C-9,Sudah Ada,,-12,w',
  'C-4,=HYPERLINK("x"),c4@b.co,-1500.00,v',
  'C-1,Kembar,,,u',
  'C-5,"open,,,',
  '',
].join('\r\n')

const CUSTOMERS_MAP = { ' name ': 'name', code_1: 'note' }

/** The report row for C-5: the unterminated quote keeps the CRLF it swallowed. */
const C5_NAME = 'open,,,\r\n'

/** Items as an array of rows: a padded header and a blank header cell. */
const ITEM_ROWS: unknown[][] = [
  [' sku ', 'name', 'defaultCost', null, 'uom'],
  [101, 'Baut', 1500.5, null, null],
  [null, null, null, null, null],
  ['B-2', '  ', 0.1, 'x', 'pcs'],
  [1e21, 'Besar', 1234567.891, null, 'kg'],
  ['B-4', 'Minus', -5, null, null],
  ['B-5', 'Mur', '250', null, 'box'],
  ['101', 'Kembar', 1, null, null],
]

const SUPPLIERS_JSON = JSON.stringify([
  { code: 5, name: 'Pemasok', phone: 812345678, taxId: 123 },
  { code: 'S-2', name: '', email: 'x@y.co' },
  { code: 'S-3', name: 'Tiga', email: '   ', address: 'Jl. A' },
]).replace('{"code":5', '{"__proto__":{"x":1},"constructor":"c","code":5')

function writeXlsx(path: string, rows: unknown[][], bookType: 'xlsx' | 'biff8'): void {
  const ws = XLSX.utils.aoa_to_sheet(rows)
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, 'Data')
  writeFileSync(path, XLSX.write(wb, { type: 'buffer', bookType }))
}

function buildFixtures(dir: string): void {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'customers.csv'), CUSTOMERS_CSV, 'utf8')
  writeFileSync(join(dir, 'UPPER.CSV'), 'code,name\nU-1,Upper\n', 'utf8')
  writeFileSync(join(dir, 'empty.csv'), '', 'utf8')
  writeFileSync(join(dir, 'header-only.csv'), 'code,name\r\n', 'utf8')
  writeFileSync(
    join(dir, 'seven.csv'),
    ['code,name,email', ...Array.from({ length: 7 }, (_, i) => `P-${i + 1},Nama ${i + 1},`)].join(
      '\n'
    ),
    'utf8'
  )
  writeFileSync(
    join(dir, 'many.csv'),
    `code,name\n${Array.from({ length: 50_001 }, (_, i) => `M${i},N`).join('\n')}\n`,
    'utf8'
  )
  writeFileSync(join(dir, 'big.csv'), Buffer.alloc(20 * 1024 * 1024 + 1, 0x61))
  writeFileSync(join(dir, 'notes.txt'), 'code\n1\n', 'utf8')
  writeFileSync(join(dir, 'noext'), 'code\n1\n', 'utf8')
  writeFileSync(join(dir, 'suppliers.json'), SUPPLIERS_JSON, 'utf8')
  writeFileSync(join(dir, 'object.json'), '{"code":"A"}', 'utf8')
  writeFileSync(join(dir, 'mixed.json'), '[{"code":"A"},5]', 'utf8')
  writeFileSync(join(dir, 'empty.json'), '[]', 'utf8')
  writeFileSync(join(dir, 'broken.json'), '{oops', 'utf8')
  writeXlsx(join(dir, 'items.xlsx'), ITEM_ROWS, 'xlsx')
  writeXlsx(
    join(dir, 'legacy.xls'),
    [
      ['sku', 'name', 'defaultCost'],
      ['L-1', 'Lama', 42],
    ],
    'biff8'
  )
  // A formula whose cached result is text, next to plain text and a number.
  const ws = XLSX.utils.aoa_to_sheet([
    ['code', 'name', 'phone'],
    ['00123', '007', 123],
  ])
  ws.A2 = { t: 's', v: '00123', f: 'TEXT(C2,"00000")' }
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, 'Data')
  writeFileSync(join(dir, 'formula.xlsx'), XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }))
  // As Excel's plain "CSV" and "Unicode text" write it.
  const text = 'code,name\r\n01,Café “x”\r\n'
  writeFileSync(
    join(dir, 'ansi.csv'),
    Buffer.from(text.replace('“', '\x93').replace('”', '\x94'), 'latin1')
  )
  writeFileSync(join(dir, 'utf16le.csv'), Buffer.from(`\ufeff${text}`, 'utf16le'))
  writeFileSync(join(dir, 'utf16be.csv'), Buffer.from(`\ufeff${text}`, 'utf16le').swap16())
}

describe.each(BACKENDS)('import ($name backend)', (backend) => {
  const FX = join(tmpdir(), `erp-parity-import-fixtures-${backend.name}`)
  const fx = (name: string) => join(FX, name)
  let dataDir = ''
  let rootId = ''
  let staffId = ''

  beforeAll(() => {
    buildFixtures(FX)
  })

  beforeEach(async () => {
    dataDir = await startWithHost(backend, 'import')
    await backend.setNow(T0)
    ;({ rootId, staffId } = await signInBoth(backend))
  })

  afterEach(async () => {
    await backend.stop()
  })

  // ── helpers ──────────────────────────────────────────────────────────────

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  function guard(res: Envelope): { ok: unknown; code: unknown } {
    return { ok: res.ok, code: res.code }
  }

  /** Answer the next Open dialog with `path` and pick it; returns the token. */
  async function pick(path: string, entity = 'customer'): Promise<string> {
    await setHost(backend, { openFile: path })
    const res = await call('import:pickFile', { entity })
    if (res.ok !== true) throw new Error(`pick failed: ${JSON.stringify(res)}`)
    return res.fileToken as string
  }

  function reportPath(runId: string): string {
    return join(dataDir, 'imports', `${runId}-failed.csv`)
  }

  function reportFiles(): string[] {
    const dir = join(dataDir, 'imports')
    return existsSync(dir) ? readdirSync(dir).sort() : []
  }

  async function state(): Promise<Record<string, unknown[]>> {
    const out: Record<string, unknown[]> = {}
    for (const t of [
      'customers',
      'suppliers',
      'items',
      'import_mappings',
      'audit_log',
      'settings',
    ]) {
      out[t] = await backend.sql(`SELECT * FROM ${t} ORDER BY rowid`)
    }
    return out
  }

  async function expectInvalid(channel: string, payloads: unknown[]): Promise<void> {
    const before = await state()
    for (const p of payloads) {
      const res = await call(channel, p)
      expect(guard(res), JSON.stringify(p)?.slice(0, 200)).toEqual({
        ok: false,
        code: 'IPC_VALIDATION_FAILED',
      })
    }
    expect(await state()).toEqual(before)
    expect(reportFiles()).toEqual([])
  }

  async function auditRows(entity: string) {
    const rows = await backend.sql<{
      actor_user_id: string | null
      entity_id: string
      action: string
      before_json: string | null
      after_json: string | null
      ts_utc: number
    }>(
      'SELECT actor_user_id, entity_id, action, before_json, after_json, ts_utc FROM audit_log WHERE entity = ? ORDER BY rowid',
      [entity]
    )
    return rows.map((r) => ({
      actor: r.actor_user_id,
      entityId: r.entity_id,
      action: r.action,
      before: r.before_json === null ? null : JSON.parse(r.before_json),
      after: r.after_json === null ? null : JSON.parse(r.after_json),
      ts: r.ts_utc,
    }))
  }

  // ── import:pickFile ──────────────────────────────────────────────────────

  describe('import:pickFile', () => {
    it('answers a token, the file name, the format and the raw header row (CSV)', async () => {
      await setHost(backend, { openFile: fx('customers.csv') })
      const res = await call('import:pickFile', { entity: 'customer' }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        fileToken: expect.stringMatching(TOKEN),
        fileName: 'customers.csv',
        path: res.fileToken,
        format: 'csv',
        // BOM stripped; header text kept as written; the duplicate is not renamed here.
        headers: ['code', ' name ', 'email', 'phone', 'code'],
      })
      expect(Object.keys(res)).toEqual(PICK_KEYS)
      // The picker neither copies the file nor writes anything.
      expect(existsSync(join(dataDir, 'customers.csv'))).toBe(false)
      expect(reportFiles()).toEqual([])
    })

    it('reads headers from xlsx (blank header cell dropped), real xls, json and an upper-case extension', async () => {
      const cases: Array<[string, string, string, string[]]> = [
        ['items.xlsx', 'item', 'xlsx', [' sku ', 'name', 'defaultCost', 'uom']],
        ['legacy.xls', 'item', 'xls', ['sku', 'name', 'defaultCost']],
        ['suppliers.json', 'supplier', 'json', ['code', 'name', 'phone', 'taxId']],
        ['UPPER.CSV', 'customer', 'csv', ['code', 'name']],
        ['empty.csv', 'customer', 'csv', []],
        ['empty.json', 'customer', 'json', []],
        ['header-only.csv', 'customer', 'csv', ['code', 'name']],
      ]
      for (const [file, entity, format, headers] of cases) {
        await setHost(backend, { openFile: fx(file) })
        const res = await call('import:pickFile', { entity })
        expect(res, file).toEqual({
          ok: true,
          fileToken: expect.stringMatching(TOKEN),
          fileName: file,
          path: res.fileToken,
          format,
          headers,
        })
      }
    })

    it('gives a fresh token per pick', async () => {
      const a = await pick(fx('customers.csv'))
      const b = await pick(fx('customers.csv'))
      expect(a).not.toBe(b)
    })

    it('answers each failure with its code and message', async () => {
      const cases: Array<[string | null, Envelope]> = [
        [null, { ok: false, code: 'IMPORT_PICKER_CANCELLED', message: 'File picker cancelled' }],
        [
          fx('notes.txt'),
          {
            ok: false,
            code: 'IMPORT_UNSUPPORTED_FORMAT',
            message: 'Unsupported import format: .txt. Supported: .xlsx, .xls, .csv, .json.',
          },
        ],
        [
          fx('noext'),
          {
            ok: false,
            code: 'IMPORT_UNSUPPORTED_FORMAT',
            message:
              'Unsupported import format: (no extension). Supported: .xlsx, .xls, .csv, .json.',
          },
        ],
        [
          fx('missing.csv'),
          {
            ok: false,
            code: 'IMPORT_FILE_READ_ERROR',
            message: `ENOENT: no such file or directory, stat '${fx('missing.csv')}'`,
          },
        ],
        [
          fx('big.csv'),
          {
            ok: false,
            code: 'IMPORT_FILE_READ_ERROR',
            message: 'Import file is too large (21 MB); the limit is 20 MB.',
          },
        ],
        [
          fx('object.json'),
          {
            ok: false,
            code: 'IMPORT_FILE_READ_ERROR',
            message: `json import must be an array of objects: ${fx('object.json')}`,
          },
        ],
        [
          fx('mixed.json'),
          {
            ok: false,
            code: 'IMPORT_FILE_READ_ERROR',
            message: `json import must be an array of objects: ${fx('mixed.json')}`,
          },
        ],
      ]
      const before = await state()
      for (const [file, expected] of cases) {
        await setHost(backend, { openFile: file })
        expect(await call('import:pickFile', { entity: 'item' }), String(file)).toEqual(expected)
      }
      expect(await state()).toEqual(before)
    })

    it('answers IMPORT_FILE_READ_ERROR for malformed JSON (parser text not locked)', async () => {
      await setHost(backend, { openFile: fx('broken.json') })
      const res = await call('import:pickFile', { entity: 'item' })
      expect(guard(res)).toEqual({ ok: false, code: 'IMPORT_FILE_READ_ERROR' })
      expect(typeof res.message).toBe('string')
      expect(Object.keys(res)).toEqual(['ok', 'code', 'message'])
    })

    it('rejects a malformed request', async () => {
      await setHost(backend, { openFile: fx('customers.csv') })
      await expectInvalid('import:pickFile', [{}, { entity: 'invoice' }, { entity: 1 }, null])
    })
  })

  // ── mappings ─────────────────────────────────────────────────────────────

  describe('import:saveMapping / listMappings / deleteMapping', () => {
    function save(
      name: string,
      entity: string,
      mapping: Record<string, string>,
      sender = ADMIN_WINDOW,
      fileFormat = 'csv'
    ) {
      return call('import:saveMapping', { name, entity, fileFormat, mapping }, sender)
    }

    it('saves a mapping: trimmed name, actor, created_at, key order kept, no audit', async () => {
      const res = await save('  Pelanggan CSV  ', 'customer', {
        Kode: 'code',
        Nama: 'name',
        A: 'email',
      })
      const id = (res.mapping as { id: string }).id
      expect(res).toEqual({
        ok: true,
        mapping: {
          id: expect.stringMatching(RUN_ID),
          name: 'Pelanggan CSV',
          entity: 'customer',
          fileFormat: 'csv',
          mapping: { Kode: 'code', Nama: 'name', A: 'email' },
          createdByUserId: rootId,
          createdAt: T0,
        },
      })
      expect(Object.keys(res)).toEqual(['ok', 'mapping'])
      expect(Object.keys(res.mapping as object)).toEqual(MAPPING_KEYS)
      expect(Object.keys((res.mapping as { mapping: object }).mapping)).toEqual([
        'Kode',
        'Nama',
        'A',
      ])
      expect(await backend.sql('SELECT * FROM import_mappings')).toEqual([
        {
          id,
          name: 'Pelanggan CSV',
          entity: 'customer',
          file_format: 'csv',
          mapping_json: '{"Kode":"code","Nama":"name","A":"email"}',
          created_by_user_id: rootId,
          created_at: T0,
        },
      ])
      expect(
        await backend.sql("SELECT COUNT(*) AS n FROM audit_log WHERE entity <> 'auth'")
      ).toEqual([{ n: 0 }])
    })

    it('upserts by trimmed name: keeps id and created_at, replaces the rest and the author', async () => {
      const first = await save('Barang', 'item', { a: 'sku' })
      const id = (first.mapping as { id: string }).id
      await backend.setNow(T0 + 100)
      const second = await save(
        ' Barang ',
        'supplier',
        { b: 'code', c: 'name' },
        STAFF_WINDOW,
        'xlsx'
      )
      expect(second).toEqual({
        ok: true,
        mapping: {
          id,
          name: 'Barang',
          entity: 'supplier',
          fileFormat: 'xlsx',
          mapping: { b: 'code', c: 'name' },
          createdByUserId: staffId,
          createdAt: T0,
        },
      })
      // Names are case-sensitive: a different case is a new mapping.
      const third = await save('barang', 'item', { a: 'sku' })
      expect((third.mapping as { id: string }).id).not.toBe(id)
      expect(
        await backend.sql('SELECT name, created_at FROM import_mappings ORDER BY rowid')
      ).toEqual([
        { name: 'Barang', created_at: T0 },
        { name: 'barang', created_at: T0 + 100 },
      ])
    })

    it('refuses a whitespace-only name with IMPORT_INVALID_INPUT, writing nothing', async () => {
      const before = await state()
      expect(await save('   ', 'customer', { a: 'code' })).toEqual({
        ok: false,
        code: 'IMPORT_INVALID_INPUT',
        message: 'import_mapping_invalid_name: name must be non-empty',
      })
      expect(await state()).toEqual(before)
    })

    it('lists by name (binary order), filters by entity, reads corrupt JSON as an empty mapping', async () => {
      const b = (await save('beta', 'item', { x: 'sku' })).mapping as { id: string }
      const a = (await save('Alpha', 'customer', { y: 'code' })).mapping as { id: string }
      const z = (await save('Zeta', 'customer', { z: 'name' }, STAFF_WINDOW)).mapping as {
        id: string
      }
      await backend.exec(
        `INSERT INTO import_mappings (id, name, entity, file_format, mapping_json, created_by_user_id, created_at)
         VALUES ('bad-1', 'Corrupt', 'customer', 'json', '{not json', NULL, 5),
                ('bad-2', 'Listy', 'item', 'csv', '["a"]', NULL, 6)`
      )
      const all = await call('import:listMappings', {}, STAFF_WINDOW)
      expect(all).toEqual({
        ok: true,
        mappings: [
          {
            id: a.id,
            name: 'Alpha',
            entity: 'customer',
            fileFormat: 'csv',
            mapping: { y: 'code' },
            createdByUserId: rootId,
            createdAt: T0,
          },
          {
            id: 'bad-1',
            name: 'Corrupt',
            entity: 'customer',
            fileFormat: 'json',
            mapping: {},
            createdByUserId: null,
            createdAt: 5,
          },
          {
            id: 'bad-2',
            name: 'Listy',
            entity: 'item',
            fileFormat: 'csv',
            mapping: {},
            createdByUserId: null,
            createdAt: 6,
          },
          {
            id: z.id,
            name: 'Zeta',
            entity: 'customer',
            fileFormat: 'csv',
            mapping: { z: 'name' },
            createdByUserId: staffId,
            createdAt: T0,
          },
          {
            id: b.id,
            name: 'beta',
            entity: 'item',
            fileFormat: 'csv',
            mapping: { x: 'sku' },
            createdByUserId: rootId,
            createdAt: T0,
          },
        ],
      })
      expect(Object.keys(all)).toEqual(['ok', 'mappings'])
      const items = await call('import:listMappings', { entity: 'item' })
      expect((items.mappings as Array<{ id: string }>).map((m) => m.id)).toEqual(['bad-2', b.id])
      expect(await call('import:listMappings', { entity: 'supplier' })).toEqual({
        ok: true,
        mappings: [],
      })
    })

    it('deletes by id; an unknown id is a silent success', async () => {
      const a = (await save('A', 'customer', { y: 'code' })).mapping as { id: string }
      const b = (await save('B', 'customer', { y: 'code' })).mapping as { id: string }
      const res = await call('import:deleteMapping', { id: a.id }, STAFF_WINDOW)
      expect(res).toEqual({ ok: true })
      expect(Object.keys(res)).toEqual(['ok'])
      expect(await backend.sql('SELECT id FROM import_mappings')).toEqual([{ id: b.id }])
      const before = await state()
      expect(await call('import:deleteMapping', { id: 'ghost' })).toEqual({ ok: true })
      expect(await call('import:deleteMapping', { id: a.id })).toEqual({ ok: true })
      expect(await state()).toEqual(before)
    })

    it('rejects malformed requests', async () => {
      const ok = { name: 'M', entity: 'customer', fileFormat: 'csv', mapping: { a: 'code' } }
      await expectInvalid('import:saveMapping', [
        {},
        { ...ok, name: '' },
        { ...ok, name: 'n'.repeat(121) },
        { ...ok, name: 5 },
        { ...ok, name: undefined },
        { ...ok, entity: 'invoice' },
        { ...ok, entity: undefined },
        { ...ok, fileFormat: 'tsv' },
        { ...ok, fileFormat: undefined },
        { ...ok, mapping: {} },
        { ...ok, mapping: { a: 1 } },
        { ...ok, mapping: ['code'] },
        { ...ok, mapping: undefined },
        null,
      ])
      await expectInvalid('import:listMappings', [{ entity: 'invoice' }, { entity: 1 }, null])
      await expectInvalid('import:deleteMapping', [{}, { id: '' }, { id: 1 }, null])
    })

    it('accepts a 120-character name', async () => {
      const res = await save('n'.repeat(120), 'item', { a: 'sku' })
      expect((res.mapping as { name: string }).name).toBe('n'.repeat(120))
    })
  })

  // ── import:previewRows ───────────────────────────────────────────────────

  describe('import:previewRows', () => {
    function preview(
      fileToken: string,
      fileFormat: string,
      mapping: Record<string, string>,
      limit?: number
    ) {
      return call('import:previewRows', {
        fileToken,
        entity: 'customer',
        fileFormat,
        mapping,
        ...(limit !== undefined ? { limit } : {}),
      })
    }

    it('previews CSV rows raw: duplicate header renamed, blank lines skipped, extras kept', async () => {
      const token = await pick(fx('customers.csv'))
      const res = await preview(token, 'csv', {}, 20)
      expect(res).toEqual({
        ok: true,
        headers: ['code', ' name ', 'email', 'phone', 'code_1'],
        rows: [
          { code: 'C-1', ' name ': 'Toko, "Maju"', email: 'a@b.co', phone: '0812', code_1: 'x' },
          { code: 'C-2', ' name ': 'Baris\nDua', email: 'bad', phone: '=1+1', code_1: 'y' },
          {
            code: 'C-3',
            ' name ': '+CMD',
            email: null,
            phone: '@SUM',
            code_1: 'z',
            __parsed_extra: ['extra'],
          },
          { code: 'C-9', ' name ': 'Sudah Ada', email: null, phone: '-12', code_1: 'w' },
          {
            code: 'C-4',
            ' name ': '=HYPERLINK("x")',
            email: 'c4@b.co',
            phone: '-1500.00',
            code_1: 'v',
          },
          { code: 'C-1', ' name ': 'Kembar', email: null, phone: null, code_1: 'u' },
          { code: 'C-5', ' name ': C5_NAME },
        ],
      })
      expect(Object.keys(res)).toEqual(['ok', 'headers', 'rows'])
      expect(Object.keys((res.rows as object[])[0] as object)).toEqual([
        'code',
        ' name ',
        'email',
        'phone',
        'code_1',
      ])
    })

    it('applies the mapping to rows and headers, and limits to 5 rows by default', async () => {
      const token = await pick(fx('customers.csv'))
      const res = await preview(token, 'csv', CUSTOMERS_MAP)
      expect(res.headers).toEqual(['code', 'name', 'email', 'phone', 'note'])
      expect((res.rows as unknown[]).length).toBe(5)
      expect((res.rows as unknown[])[0]).toEqual({
        code: 'C-1',
        name: 'Toko, "Maju"',
        email: 'a@b.co',
        phone: '0812',
        note: 'x',
      })
      // Two columns mapped onto one field: one header, the later column wins.
      const merged = await preview(token, 'csv', { email: 'code', phone: 'code' }, 1)
      expect(merged).toEqual({
        ok: true,
        headers: ['code', ' name ', 'code_1'],
        rows: [{ code: '0812', ' name ': 'Toko, "Maju"', code_1: 'x' }],
      })
      const seven = await pick(fx('seven.csv'))
      const two = await preview(seven, 'csv', {}, 2)
      expect(two).toEqual({
        ok: true,
        headers: ['code', 'name', 'email'],
        rows: [
          { code: 'P-1', name: 'Nama 1', email: null },
          { code: 'P-2', name: 'Nama 2', email: null },
        ],
      })
    })

    it('previews xlsx (numbers stay numbers, __EMPTY column, blank row skipped) and real xls', async () => {
      const token = await pick(fx('items.xlsx'), 'item')
      expect(await preview(token, 'xlsx', { ' sku ': 'sku' }, 3)).toEqual({
        ok: true,
        headers: ['sku', 'name', 'defaultCost', '__EMPTY', 'uom'],
        // TS quirk: SheetJS `sheetRows` counts the blank sheet row, so a
        // limit of 3 shows only 2 data rows here.
        rows: [
          { sku: 101, name: 'Baut', defaultCost: 1500.5, __EMPTY: null, uom: null },
          { sku: 'B-2', name: null, defaultCost: 0.1, __EMPTY: 'x', uom: 'pcs' },
        ],
      })
      expect((await preview(token, 'xlsx', {}, 4)).rows).toEqual([
        { ' sku ': 101, name: 'Baut', defaultCost: 1500.5, __EMPTY: null, uom: null },
        { ' sku ': 'B-2', name: null, defaultCost: 0.1, __EMPTY: 'x', uom: 'pcs' },
        { ' sku ': 1e21, name: 'Besar', defaultCost: 1234567.891, __EMPTY: null, uom: 'kg' },
      ])
      const xls = await pick(fx('legacy.xls'), 'item')
      expect(await preview(xls, 'xls', {})).toEqual({
        ok: true,
        headers: ['sku', 'name', 'defaultCost'],
        rows: [{ sku: 'L-1', name: 'Lama', defaultCost: 42 }],
      })
    })

    it('keeps the leading zeros of a formula whose result is text (xlsx)', async () => {
      const token = await pick(fx('formula.xlsx'))
      expect((await preview(token, 'xlsx', {})).rows).toEqual([
        { code: '00123', name: '007', phone: 123 },
      ])
    })

    // Rust only: TypeScript reads every CSV as UTF-8, so other encodings
    // come out garbled there.
    it.runIf(backend === rustBackend)('reads Windows-1252 and UTF-16 CSV files', async () => {
      for (const file of ['ansi.csv', 'utf16le.csv', 'utf16be.csv']) {
        const res = await preview(await pick(fx(file)), 'csv', {})
        expect(res, file).toEqual({
          ok: true,
          headers: ['code', 'name'],
          rows: [{ code: '01', name: 'Café “x”' }],
        })
      }
    })

    it('previews JSON without prototype keys; empty files give no headers', async () => {
      const token = await pick(fx('suppliers.json'), 'supplier')
      expect(await preview(token, 'json', {})).toEqual({
        ok: true,
        headers: ['code', 'name', 'phone', 'taxId'],
        rows: [
          { code: 5, name: 'Pemasok', phone: 812345678, taxId: 123 },
          { code: 'S-2', name: null, email: 'x@y.co' },
          { code: 'S-3', name: 'Tiga', email: null, address: 'Jl. A' },
        ],
      })
      for (const file of ['empty.csv', 'header-only.csv', 'empty.json']) {
        const t = await pick(fx(file))
        expect(await preview(t, file.endsWith('json') ? 'json' : 'csv', { a: 'b' }), file).toEqual({
          ok: true,
          headers: [],
          rows: [],
        })
      }
    })

    it('parses with the REQUESTED format, not the file extension', async () => {
      // TS quirk: preview trusts `fileFormat`; a JSON file read as CSV is one
      // header line and no rows, a CSV file read as JSON is a parse error.
      const json = await pick(fx('suppliers.json'), 'supplier')
      expect(await preview(json, 'csv', {})).toEqual({ ok: true, headers: [], rows: [] })
      const csv = await pick(fx('customers.csv'))
      const res = await preview(csv, 'json', {})
      expect(guard(res)).toEqual({ ok: false, code: 'IMPORT_FILE_READ_ERROR' })
      expect(Object.keys(res)).toEqual(['ok', 'code', 'message'])
    })

    it('answers IMPORT_FILE_READ_ERROR for an unknown token, a vanished file and an oversized file', async () => {
      expect(await preview('imp_unknown', 'csv', {})).toEqual({
        ok: false,
        code: 'IMPORT_FILE_READ_ERROR',
        message: UNKNOWN_TOKEN,
      })
      const gone = join(FX, 'gone.csv')
      writeFileSync(gone, 'code,name\nG,Gone\n')
      const token = await pick(gone)
      rmSync(gone)
      expect(await preview(token, 'csv', {})).toEqual({
        ok: false,
        code: 'IMPORT_FILE_READ_ERROR',
        message: `ENOENT: no such file or directory, stat '${gone}'`,
      })
    })

    it('rejects a malformed request', async () => {
      const ok = { fileToken: 'imp_x', entity: 'customer', fileFormat: 'csv', mapping: {} }
      await expectInvalid('import:previewRows', [
        {},
        { ...ok, fileToken: '' },
        { ...ok, fileToken: 't'.repeat(129) },
        { ...ok, fileToken: undefined },
        { ...ok, entity: 'order' },
        { ...ok, fileFormat: 'txt' },
        { ...ok, mapping: undefined },
        { ...ok, mapping: { a: 2 } },
        { ...ok, limit: 0 },
        { ...ok, limit: 21 },
        { ...ok, limit: 1.5 },
        { ...ok, limit: '5' },
        null,
      ])
    })
  })

  // ── picked-file tokens ───────────────────────────────────────────────────

  describe('picked-file tokens', () => {
    it('expire one hour after the pick', async () => {
      const token = await pick(fx('seven.csv'))
      const payload = {
        fileToken: token,
        entity: 'customer',
        fileFormat: 'csv',
        mapping: {},
        limit: 1,
      }
      await backend.setNow(T0 + 3600)
      expect((await call('import:previewRows', payload)).ok).toBe(true)
      await backend.setNow(T0 + 3601)
      expect(await call('import:previewRows', payload)).toEqual({
        ok: false,
        code: 'IMPORT_FILE_READ_ERROR',
        message: UNKNOWN_TOKEN,
      })
      // An expired token is forgotten for good.
      await backend.setNow(T0)
      expect((await call('import:previewRows', payload)).ok).toBe(false)
    })

    it('keep only the 50 newest picks', async () => {
      const tokens: string[] = []
      for (let i = 0; i < 51; i++) tokens.push(await pick(fx('seven.csv')))
      const previewOf = (fileToken: string) =>
        call('import:previewRows', {
          fileToken,
          entity: 'customer',
          fileFormat: 'csv',
          mapping: {},
          limit: 1,
        })
      expect(await previewOf(tokens[0] as string)).toEqual({
        ok: false,
        code: 'IMPORT_FILE_READ_ERROR',
        message: UNKNOWN_TOKEN,
      })
      expect((await previewOf(tokens[1] as string)).ok).toBe(true)
      expect((await previewOf(tokens[50] as string)).ok).toBe(true)
    })
  })

  // ── import:run ───────────────────────────────────────────────────────────

  describe('import:run', () => {
    function run(
      fileToken: string,
      entity: string,
      mapping: Record<string, string>,
      extra: { fileFormat?: string; dryRun?: boolean } = {}
    ) {
      return call('import:run', {
        fileToken,
        entity,
        fileFormat: extra.fileFormat ?? 'csv',
        mapping,
        ...(extra.dryRun !== undefined ? { dryRun: extra.dryRun } : {}),
      })
    }

    const CUSTOMER_FAILURES = [
      {
        rowIndex: 2,
        reason: 'email: Invalid email address',
        raw: { code: 'C-2', name: 'Baris\nDua', email: 'bad', phone: '=1+1', note: 'y' },
      },
      {
        rowIndex: 3,
        reason: 'unreadable row: Too many fields: expected 5 fields but parsed 6',
        raw: {
          code: 'C-3',
          name: '+CMD',
          email: null,
          phone: '@SUM',
          note: 'z',
          __parsed_extra: ['extra'],
        },
      },
      {
        rowIndex: 4,
        reason: 'code: "C-9" already exists',
        raw: { code: 'C-9', name: 'Sudah Ada', email: null, phone: '-12', note: 'w' },
      },
      {
        rowIndex: 6,
        reason: 'code: "C-1" already exists',
        raw: { code: 'C-1', name: 'Kembar', email: null, phone: null, note: 'u' },
      },
      {
        rowIndex: 7,
        reason: 'unreadable row: Quoted field unterminated',
        raw: { code: 'C-5', name: C5_NAME },
      },
    ]

    /** The failed-rows report: Papa.unparse, CRLF, formula cells escaped with a quote. */
    const CUSTOMER_REPORT = [
      'row_index,reason,code,name,email,phone,note,__parsed_extra',
      '2,email: Invalid email address,C-2,"Baris\nDua",bad,"\'=1+1",y,',
      '3,unreadable row: Too many fields: expected 5 fields but parsed 6,C-3,"\'+CMD",,"\'@SUM",z,extra',
      '4,"code: ""C-9"" already exists",C-9,Sudah Ada,,-12,w,',
      '6,"code: ""C-1"" already exists",C-1,Kembar,,,u,',
      '7,unreadable row: Quoted field unterminated,C-5,"open,,,\r\n",,,,',
    ].join('\r\n')

    it('imports customers row by row and writes the failed-rows report', async () => {
      await insertCustomer(backend, { id: 'c9', code: 'C-9', name: 'Lama', at: T0 - 100 })
      const token = await pick(fx('customers.csv'))
      await backend.setNow(T0 + 7)
      const res = await run(token, 'customer', CUSTOMERS_MAP)
      const runId = res.runId as string
      expect(runId).toMatch(RUN_ID)
      expect(res).toEqual({
        ok: true,
        runId,
        rowsTotal: 7,
        rowsOk: 2,
        rowsFailed: 5,
        failedRows: CUSTOMER_FAILURES,
        failedCsvPath: reportPath(runId),
        dryRun: false,
      })
      expect(Object.keys(res)).toEqual(RUN_KEYS)
      expect(Object.keys((res.failedRows as object[])[0] as object)).toEqual([
        'rowIndex',
        'reason',
        'raw',
      ])
      expect(readFileSync(reportPath(runId), 'utf8')).toBe(CUSTOMER_REPORT)
      expect(reportFiles()).toEqual([`${runId}-failed.csv`])
      expect(
        await backend.sql(
          `SELECT code, name, email, phone, address, default_currency, tax_id, created_by_user_id,
                  created_at, updated_at, deleted_at
             FROM customers ORDER BY rowid`
        )
      ).toEqual([
        {
          code: 'C-9',
          name: 'Lama',
          email: null,
          phone: null,
          address: null,
          default_currency: 'IDR',
          tax_id: null,
          created_by_user_id: null,
          created_at: T0 - 100,
          updated_at: T0 - 100,
          deleted_at: null,
        },
        {
          code: 'C-1',
          name: 'Toko, "Maju"',
          email: 'a@b.co',
          phone: '0812',
          address: null,
          default_currency: 'IDR',
          tax_id: null,
          created_by_user_id: rootId,
          created_at: T0 + 7,
          updated_at: T0 + 7,
          deleted_at: null,
        },
        {
          code: 'C-4',
          name: '=HYPERLINK("x")',
          email: 'c4@b.co',
          phone: '-1500.00',
          address: null,
          default_currency: 'IDR',
          tax_id: null,
          created_by_user_id: rootId,
          created_at: T0 + 7,
          updated_at: T0 + 7,
          deleted_at: null,
        },
      ])
      const ids = await backend.sql<{ id: string }>(
        "SELECT id FROM customers WHERE code IN ('C-1', 'C-4') ORDER BY rowid"
      )
      expect(await auditRows('customer')).toEqual([
        {
          actor: rootId,
          entityId: ids[0]?.id,
          action: 'create',
          before: null,
          after: {
            id: ids[0]?.id,
            code: 'C-1',
            name: 'Toko, "Maju"',
            email: 'a@b.co',
            phone: '0812',
            address: null,
            defaultCurrency: 'IDR',
            taxId: null,
            paymentTermsDays: null,
            taxIdType: null,
            taxCountry: null,
            nitku: null,
            ppnCollector: null,
            createdAt: T0 + 7,
            updatedAt: T0 + 7,
          },
          ts: T0 + 7,
        },
        expect.objectContaining({ actor: rootId, entityId: ids[1]?.id, action: 'create' }),
      ])
    })

    it('dry run: the same report, nothing imported, yet the report file IS written', async () => {
      await insertCustomer(backend, { id: 'c9', code: 'C-9', name: 'Lama', at: T0 - 100 })
      const token = await pick(fx('customers.csv'))
      const before = await state()
      const res = await run(token, 'customer', CUSTOMERS_MAP, { dryRun: true })
      const runId = res.runId as string
      expect(res).toEqual({
        ok: true,
        runId: expect.stringMatching(RUN_ID),
        rowsTotal: 7,
        rowsOk: 2,
        rowsFailed: 5,
        failedRows: CUSTOMER_FAILURES,
        failedCsvPath: reportPath(runId),
        dryRun: true,
      })
      expect(await state()).toEqual(before)
      // TS quirk: the pipeline docs say a dry run writes no CSV, but it does.
      expect(readFileSync(reportPath(runId), 'utf8')).toBe(CUSTOMER_REPORT)
      // A real run afterwards gets a new run id and imports the two rows.
      const real = await run(token, 'customer', CUSTOMERS_MAP, { dryRun: false })
      expect(real.runId).not.toBe(runId)
      expect([real.rowsOk, real.rowsFailed, real.dryRun]).toEqual([2, 5, false])
      expect(reportFiles()).toEqual([`${runId}-failed.csv`, `${real.runId}-failed.csv`].sort())
    })

    it('imports items from xlsx: numbers become JS-formatted strings, service errors fail their row', async () => {
      const token = await pick(fx('items.xlsx'), 'item')
      const res = await run(token, 'item', { ' sku ': 'sku' }, { fileFormat: 'xlsx' })
      const runId = res.runId as string
      expect(res).toEqual({
        ok: true,
        runId,
        rowsTotal: 6,
        rowsOk: 3,
        rowsFailed: 3,
        failedRows: [
          {
            rowIndex: 2,
            reason: 'name: Invalid input: expected string, received null',
            raw: { sku: 'B-2', name: null, defaultCost: 0.1, __EMPTY: 'x', uom: 'pcs' },
          },
          {
            rowIndex: 4,
            reason: 'invalid_default_cost: -5',
            raw: { sku: 'B-4', name: 'Minus', defaultCost: -5, __EMPTY: null, uom: null },
          },
          {
            rowIndex: 6,
            // TS quirk: createItem rewrites the UNIQUE error, so the pipeline's
            // "sku: already exists" wording never applies.
            reason: 'SKU already exists: 101',
            raw: { sku: '101', name: 'Kembar', defaultCost: 1, __EMPTY: null, uom: null },
          },
        ],
        failedCsvPath: reportPath(runId),
        dryRun: false,
      })
      expect(readFileSync(reportPath(runId), 'utf8')).toBe(
        [
          'row_index,reason,sku,name,defaultCost,__EMPTY,uom',
          '2,"name: Invalid input: expected string, received null",B-2,,0.1,x,pcs',
          '4,invalid_default_cost: -5,B-4,Minus,-5,,',
          '6,SKU already exists: 101,101,Kembar,1,,',
        ].join('\r\n')
      )
      expect(
        await backend.sql(
          'SELECT sku, name, uom, default_cost, sell_price, item_type, is_active, created_by_user_id, created_at FROM items ORDER BY rowid'
        )
      ).toEqual(
        [
          ['101', 'Baut', 'pcs', '1500.5'],
          ['1e+21', 'Besar', 'kg', '1234567.891'],
          ['B-5', 'Mur', 'box', '250'],
        ].map(([sku, name, uom, cost]) => ({
          sku,
          name,
          uom,
          default_cost: cost,
          sell_price: '0',
          item_type: 'stock',
          is_active: 1,
          created_by_user_id: rootId,
          created_at: T0,
        }))
      )
      expect((await auditRows('item')).map((a) => [a.actor, a.action, a.after.sku])).toEqual([
        [rootId, 'create', '101'],
        [rootId, 'create', '1e+21'],
        [rootId, 'create', 'B-5'],
      ])
    })

    it('imports a real xls file', async () => {
      const token = await pick(fx('legacy.xls'), 'item')
      const res = await run(token, 'item', {}, { fileFormat: 'xls' })
      expect(res).toEqual({
        ok: true,
        runId: expect.stringMatching(RUN_ID),
        rowsTotal: 1,
        rowsOk: 1,
        rowsFailed: 0,
        failedRows: [],
        dryRun: false,
      })
      expect(Object.keys(res)).toEqual(RUN_KEYS.filter((k) => k !== 'failedCsvPath'))
      expect(await backend.sql('SELECT sku, name, default_cost FROM items')).toEqual([
        { sku: 'L-1', name: 'Lama', default_cost: '42' },
      ])
      expect(reportFiles()).toEqual([])
    })

    it('imports suppliers from JSON, ignoring the requested format and prototype keys', async () => {
      const token = await pick(fx('suppliers.json'), 'supplier')
      // TS quirk: run detects the format from the file name; `fileFormat` is ignored.
      const res = await run(token, 'supplier', {}, { fileFormat: 'csv' })
      const runId = res.runId as string
      expect(res).toEqual({
        ok: true,
        runId,
        rowsTotal: 3,
        rowsOk: 2,
        rowsFailed: 1,
        failedRows: [
          {
            rowIndex: 2,
            reason: 'name: Invalid input: expected string, received null',
            raw: { code: 'S-2', name: null, email: 'x@y.co' },
          },
        ],
        failedCsvPath: reportPath(runId),
        dryRun: false,
      })
      expect(
        await backend.sql(
          'SELECT code, name, email, phone, address, tax_id, created_by_user_id FROM suppliers ORDER BY rowid'
        )
      ).toEqual([
        {
          code: '5',
          name: 'Pemasok',
          email: null,
          phone: '812345678',
          address: null,
          tax_id: '123',
          created_by_user_id: rootId,
        },
        {
          code: 'S-3',
          name: 'Tiga',
          email: null,
          phone: null,
          address: 'Jl. A',
          tax_id: null,
          created_by_user_id: rootId,
        },
      ])
      expect((await auditRows('supplier')).map((a) => [a.actor, a.action, a.after.code])).toEqual([
        [rootId, 'create', '5'],
        [rootId, 'create', 'S-3'],
      ])
    })

    it('reports an empty file as zero rows with no report', async () => {
      for (const file of ['empty.csv', 'header-only.csv', 'empty.json']) {
        const token = await pick(fx(file))
        expect(await run(token, 'customer', {}), file).toEqual({
          ok: true,
          runId: expect.stringMatching(RUN_ID),
          rowsTotal: 0,
          rowsOk: 0,
          rowsFailed: 0,
          failedRows: [],
          dryRun: false,
        })
      }
      expect(reportFiles()).toEqual([])
    })

    it('answers IMPORT_FILE_READ_ERROR for an unknown token, a vanished file and too many rows', async () => {
      const before = await state()
      expect(await run('imp_unknown', 'customer', {})).toEqual({
        ok: false,
        code: 'IMPORT_FILE_READ_ERROR',
        message: UNKNOWN_TOKEN,
        runId: 'none',
      })
      const many = await pick(fx('many.csv'))
      expect(await run(many, 'customer', {})).toEqual({
        ok: false,
        code: 'IMPORT_FILE_READ_ERROR',
        message: 'Import file has more than 50000 rows; split it into smaller files.',
        runId: 'unknown',
      })
      const gone = join(FX, 'gone-run.csv')
      writeFileSync(gone, 'code,name\nG,Gone\n')
      const token = await pick(gone)
      rmSync(gone)
      expect(await run(token, 'customer', {})).toEqual({
        ok: false,
        code: 'IMPORT_FILE_READ_ERROR',
        message: `ENOENT: no such file or directory, stat '${gone}'`,
        runId: 'unknown',
      })
      expect(await state()).toEqual(before)
      expect(reportFiles()).toEqual([])
    })

    it('rejects a malformed request', async () => {
      const ok = { fileToken: 'imp_x', entity: 'customer', fileFormat: 'csv', mapping: {} }
      await expectInvalid('import:run', [
        {},
        { ...ok, fileToken: '' },
        { ...ok, fileToken: 't'.repeat(129) },
        { ...ok, entity: 'invoice' },
        { ...ok, entity: undefined },
        { ...ok, fileFormat: 'ods' },
        { ...ok, mapping: undefined },
        { ...ok, mapping: { a: null } },
        { ...ok, dryRun: 'yes' },
        null,
      ])
    })
  })

  // ── access ───────────────────────────────────────────────────────────────

  describe('access', () => {
    it('every channel needs a signed-in window', async () => {
      await setHost(backend, { openFile: fx('customers.csv') })
      const before = await state()
      for (const channel of CHANNELS) {
        expect(guard(await call(channel, SAMPLE[channel], GUEST_WINDOW)), channel).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
        })
      }
      expect(await state()).toEqual(before)
    })

    it('import:run is admin only; staff may use the other channels', async () => {
      const token = await pick(fx('seven.csv'))
      const before = await state()
      expect(
        await call(
          'import:run',
          { fileToken: token, entity: 'customer', fileFormat: 'csv', mapping: {} },
          STAFF_WINDOW
        )
      ).toEqual({
        ok: false,
        code: 'FORBIDDEN',
        reason: 'FORBIDDEN',
        message: 'Administrator role required for "import:run"',
      })
      expect(await state()).toEqual(before)
      expect(reportFiles()).toEqual([])
      await setHost(backend, { openFile: fx('seven.csv') })
      for (const channel of CHANNELS.filter((c) => c !== 'import:run')) {
        const payload =
          channel === 'import:previewRows'
            ? { fileToken: token, entity: 'customer', fileFormat: 'csv', mapping: {} }
            : SAMPLE[channel]
        expect((await call(channel, payload, STAFF_WINDOW)).ok, channel).toBe(true)
      }
    })
  })
})
