/**
 * Parity — document attachments (attachments:*) and saving a renderer-built
 * file (files:saveAs).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port, with the
 * shell services from host-kit.ts: the Open dialog answers with a file
 * from this file's own source folder, the Save dialog with a path in its
 * own output folder, and every opened file is recorded.
 *
 * Covered:
 *   - attachments:add: the copy into <app data>/attachments/<uuid>.<ext>
 *     (bytes identical, extension lower-cased), the row, the audit row,
 *     every type (extension AND content signature), the 10 MB limit (exact
 *     boundary), cancel, a directory, an unreadable path; a refused file
 *     writes nothing and does not even create the folder;
 *   - attachments:list: per target, newest first with a rowid tie-break,
 *     visible to every signed-in user;
 *   - attachments:open: the path handed to the shell, every refusal, and
 *     that any signed-in user may open any file (no uploader check);
 *   - attachments:delete: admin or uploader only (IDOR between two staff
 *     users), row + stored file removed, audit before, refusals;
 *   - files:saveAs: dialog defaults and filter, cancel, write, overwrite,
 *     Node's lenient base64 decoding, write failure, file-name rules;
 *   - request validation and the guard (signed in; staff may use every one).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ADMIN_WINDOW, STAFF_WINDOW } from './fixtures'
import { BACKENDS, type Envelope, login, ROOT, type SeedUser, STAFF, T0 } from './harness'
import { hostCalls, setHost, startWithHost } from './host-kit'

vi.mock('electron', async () => (await import('./host-kit')).hostElectronMock('attachments'))

const LABEL = 'attachments'
const GUEST_WINDOW = 3
const KASIR_WINDOW = 4
const KASIR: SeedUser = { username: 'kasir', password: 'kasir-pass-1', role: 'user' }
const MB10 = 10 * 1024 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** Source files the Open dialog picks (shared by both backends, read-only). */
const SRC = join(tmpdir(), 'erp-parity-attachments-src')
/** Where the Save dialog points. */
const OUT = join(tmpdir(), 'erp-parity-attachments-out')

const src = (name: string) => join(SRC, name)

const PDF = Buffer.from('%PDF-1.4\n% parity\n1 0 obj << >> endobj\n%%EOF\n', 'latin1')
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('IHDR-parity'),
])
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00])
const WEBP = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x24, 0, 0, 0]),
  Buffer.from('WEBPVP8 parity'),
])
const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('zip-parity')])
const CSV = Buffer.from('kode,nama\nA1,Baut\n', 'utf8')

const FILES: Record<string, Buffer> = {
  'Faktur Maret.pdf': PDF,
  'foto.png': PNG,
  'scan.JPG': JPG,
  'foto2.jpeg': JPG,
  'gambar.webp': WEBP,
  'data.xlsx': ZIP,
  'surat.docx': ZIP,
  'daftar.csv': CSV,
  'kosong.csv': Buffer.alloc(0),
  'evil.exe': Buffer.from('MZ\x90\x00'),
  noext: PDF,
  'notes.txt': CSV,
  'fake.pdf': Buffer.from('hello world'),
  'wrong.PNG': PDF,
  'nul.csv': Buffer.from('a,b\n\x00\n'),
  'bad.webp': Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WAVE')]),
  'short.png': Buffer.from([0x89, 0x50, 0x4e]),
  'empty.pdf': Buffer.alloc(0),
  'xlsx.docx': PDF,
}

describe.each(BACKENDS)('attachments and files ($name backend)', (backend) => {
  let dir = ''
  let rootId = ''
  let staffId = ''
  let kasirId = ''

  beforeAll(() => {
    rmSync(SRC, { recursive: true, force: true })
    mkdirSync(join(SRC, 'folder.pdf'), { recursive: true })
    for (const [name, bytes] of Object.entries(FILES)) writeFileSync(src(name), bytes)
    // Exactly at the limit (allowed) and one byte over (refused before the
    // content check, so its content does not matter).
    writeFileSync(src('big.pdf'), Buffer.concat([PDF, Buffer.alloc(MB10 - PDF.length, 0x20)]))
    writeFileSync(src('huge.pdf'), Buffer.alloc(MB10 + 1, 0x41))
    rmSync(OUT, { recursive: true, force: true })
    mkdirSync(OUT, { recursive: true })
  })

  async function boot(): Promise<void> {
    dir = await startWithHost(backend, LABEL)
    await backend.setNow(T0)
    rootId = (await backend.seedUser(ROOT)).id
    staffId = (await backend.seedUser(STAFF)).id
    kasirId = (await backend.seedUser(KASIR)).id
    await login(backend, ROOT, ADMIN_WINDOW)
    await login(backend, STAFF, STAFF_WINDOW)
    await login(backend, KASIR, KASIR_WINDOW)
  }

  afterEach(async () => {
    await backend.stop()
  })

  // ── helpers ──────────────────────────────────────────────────────────────

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  const attDir = () => join(dir, 'attachments')

  async function add(
    file: string,
    target = { entity: 'sales_invoice', entityId: 'INV-1' },
    sender = STAFF_WINDOW
  ): Promise<Envelope> {
    await setHost(backend, { openFile: src(file) })
    return call('attachments:add', target, sender)
  }

  async function addOk(
    file: string,
    target?: { entity: string; entityId: string },
    sender?: number
  ) {
    const res = await add(file, target, sender)
    if (res.ok !== true) throw new Error(`add ${file} failed: ${JSON.stringify(res)}`)
    return res.attachment as { id: string; fileName: string; createdByUserId: string | null }
  }

  async function storedName(id: string): Promise<string> {
    const rows = await backend.sql<{ s: string }>(
      'SELECT stored_name AS s FROM attachments WHERE id = ?',
      [id]
    )
    return rows[0]?.s ?? ''
  }

  async function count(table: string): Promise<number> {
    const rows = await backend.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
    return rows[0]?.n ?? -1
  }

  async function state() {
    return {
      rows: await count('attachments'),
      audit: await count('audit_log'),
      files: existsSync(attDir()) ? readdirSync(attDir()).sort() : null,
    }
  }

  async function auditRows() {
    const rows = await backend.sql<{
      actor_user_id: string | null
      entity_id: string
      action: string
      before_json: string | null
      after_json: string | null
      ts_utc: number
    }>(
      "SELECT actor_user_id, entity_id, action, before_json, after_json, ts_utc FROM audit_log WHERE entity = 'attachment' ORDER BY rowid"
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

  async function expectInvalid(channel: string, payloads: unknown[], sender = ADMIN_WINDOW) {
    const before = await state()
    for (const p of payloads) {
      const res = await call(channel, p, sender)
      expect({ ok: res.ok, code: res.code }, JSON.stringify(p)?.slice(0, 200)).toEqual({
        ok: false,
        code: 'IPC_VALIDATION_FAILED',
      })
    }
    expect(await state()).toEqual(before)
  }

  function attachment(over: Record<string, unknown>) {
    return {
      id: expect.stringMatching(UUID),
      entity: 'sales_invoice',
      entityId: 'INV-1',
      fileName: 'Faktur Maret.pdf',
      mime: 'application/pdf',
      sizeBytes: PDF.length,
      createdByUserId: staffId,
      createdAt: T0,
      ...over,
    }
  }

  // ── attachments:add ──────────────────────────────────────────────────────

  describe('attachments:add', () => {
    it('copies the picked file under a random name, stores the row and audits it', async () => {
      await boot()
      const res = await add('Faktur Maret.pdf')
      expect(res).toEqual({ ok: true, attachment: attachment({}) })
      expect(Object.keys(res)).toEqual(['ok', 'attachment'])
      const att = res.attachment as { id: string }
      expect(Object.keys(att)).toEqual([
        'id',
        'entity',
        'entityId',
        'fileName',
        'mime',
        'sizeBytes',
        'createdByUserId',
        'createdAt',
      ])
      const stored = await storedName(att.id)
      expect(stored).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.pdf$/
      )
      expect(stored.slice(0, 36)).not.toBe(att.id)
      expect(
        await backend.sql(
          'SELECT id, entity, entity_id, file_name, mime, size_bytes, created_by_user_id, created_at FROM attachments'
        )
      ).toEqual([
        {
          id: att.id,
          entity: 'sales_invoice',
          entity_id: 'INV-1',
          file_name: 'Faktur Maret.pdf',
          mime: 'application/pdf',
          size_bytes: PDF.length,
          created_by_user_id: staffId,
          created_at: T0,
        },
      ])
      expect(readdirSync(attDir())).toEqual([stored])
      expect(readFileSync(join(attDir(), stored)).equals(PDF)).toBe(true)
      // The source is left in place.
      expect(readFileSync(src('Faktur Maret.pdf')).equals(PDF)).toBe(true)
      expect(await auditRows()).toEqual([
        {
          actor: staffId,
          entityId: att.id,
          action: 'create',
          before: null,
          after: {
            entity: 'sales_invoice',
            entityId: 'INV-1',
            fileName: 'Faktur Maret.pdf',
            sizeBytes: PDF.length,
          },
          ts: T0,
        },
      ])
      expect(await hostCalls(backend)).toEqual({
        openedPaths: [],
        saveDialogs: [],
        ...(backend.name === 'rust' ? { httpGets: [] } : {}),
      })
    })

    it('accepts every allowed type, keyed by the lower-cased extension', async () => {
      await boot()
      const cases: Array<[string, string, string, number]> = [
        ['foto.png', 'image/png', 'png', PNG.length],
        ['scan.JPG', 'image/jpeg', 'jpg', JPG.length],
        ['foto2.jpeg', 'image/jpeg', 'jpeg', JPG.length],
        ['gambar.webp', 'image/webp', 'webp', WEBP.length],
        [
          'data.xlsx',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'xlsx',
          ZIP.length,
        ],
        [
          'surat.docx',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'docx',
          ZIP.length,
        ],
        ['daftar.csv', 'text/csv', 'csv', CSV.length],
        ['kosong.csv', 'text/csv', 'csv', 0],
        ['big.pdf', 'application/pdf', 'pdf', MB10],
      ]
      for (const [file, mime, ext, size] of cases) {
        const res = await add(file, { entity: 'item', entityId: file }, ADMIN_WINDOW)
        expect(res, file).toEqual({
          ok: true,
          attachment: attachment({
            entity: 'item',
            entityId: file,
            fileName: file,
            mime,
            sizeBytes: size,
            createdByUserId: rootId,
          }),
        })
        const stored = await storedName((res.attachment as { id: string }).id)
        expect(stored.endsWith(`.${ext}`), file).toBe(true)
        expect(readFileSync(join(attDir(), stored)).length).toBe(size)
      }
    })

    it('refuses a cancelled pick, a bad type or content, and an oversized file; writes nothing', async () => {
      await boot()
      const cases: Array<[string | null, string, string]> = [
        [null, 'ATTACHMENT_CANCELLED', 'no file selected'],
        ['evil.exe', 'ATTACHMENT_TYPE_NOT_ALLOWED', 'file type not allowed: .exe'],
        ['noext', 'ATTACHMENT_TYPE_NOT_ALLOWED', 'file type not allowed: .'],
        ['notes.txt', 'ATTACHMENT_TYPE_NOT_ALLOWED', 'file type not allowed: .txt'],
        ['fake.pdf', 'ATTACHMENT_TYPE_NOT_ALLOWED', 'file content does not match .pdf'],
        ['wrong.PNG', 'ATTACHMENT_TYPE_NOT_ALLOWED', 'file content does not match .png'],
        ['nul.csv', 'ATTACHMENT_TYPE_NOT_ALLOWED', 'file content does not match .csv'],
        ['bad.webp', 'ATTACHMENT_TYPE_NOT_ALLOWED', 'file content does not match .webp'],
        ['short.png', 'ATTACHMENT_TYPE_NOT_ALLOWED', 'file content does not match .png'],
        ['empty.pdf', 'ATTACHMENT_TYPE_NOT_ALLOWED', 'file content does not match .pdf'],
        ['xlsx.docx', 'ATTACHMENT_TYPE_NOT_ALLOWED', 'file content does not match .docx'],
        ['huge.pdf', 'ATTACHMENT_TOO_LARGE', `file exceeds ${MB10} bytes`],
        ['folder.pdf', 'ATTACHMENT_NOT_FOUND', 'not a regular file'],
      ]
      for (const [file, code, message] of cases) {
        await setHost(backend, { openFile: file === null ? null : src(file) })
        expect(
          await call('attachments:add', { entity: 'customer', entityId: 'C1' }, STAFF_WINDOW),
          String(file)
        ).toEqual({ ok: false, code, message })
      }
      expect(await state()).toEqual({ rows: 0, audit: 3, files: null })
    })

    it('a picked path that does not exist fails with INTERNAL_ERROR', async () => {
      await boot()
      await setHost(backend, { openFile: src('gone.pdf') })
      const res = await call('attachments:add', { entity: 'customer', entityId: 'C1' })
      // The message is the OS error text (Node: "ENOENT: ... stat '<path>'").
      expect({ ok: res.ok, code: res.code, message: typeof res.message }).toEqual({
        ok: false,
        code: 'INTERNAL_ERROR',
        message: 'string',
      })
      expect(await state()).toEqual({ rows: 0, audit: 3, files: null })
    })

    it('rejects malformed requests', async () => {
      await boot()
      await setHost(backend, { openFile: src('foto.png') })
      await expectInvalid('attachments:add', [
        null,
        {},
        { entity: 'sales_invoice' },
        { entityId: 'x' },
        { entity: 'warehouse', entityId: 'x' },
        { entity: 'SALES_INVOICE', entityId: 'x' },
        { entity: 'sales_invoice', entityId: '' },
        { entity: 'sales_invoice', entityId: 'x'.repeat(65) },
        { entity: 'sales_invoice', entityId: 5 },
      ])
      expect((await call('attachments:add', { entity: 'item', entityId: 'x'.repeat(64) })).ok).toBe(
        true
      )
    })
  })

  // ── attachments:list ─────────────────────────────────────────────────────

  describe('attachments:list', () => {
    it('lists one target newest first (rowid breaks ties), for any signed-in user', async () => {
      await boot()
      const target = { entity: 'vendor_bill', entityId: 'B-1' }
      expect(await call('attachments:list', target, KASIR_WINDOW)).toEqual({
        ok: true,
        attachments: [],
      })
      const a = await addOk('Faktur Maret.pdf', target, ADMIN_WINDOW)
      await backend.setNow(T0 + 60)
      const b = await addOk('foto.png', target, STAFF_WINDOW)
      const c = await addOk('daftar.csv', target, STAFF_WINDOW)
      await backend.setNow(T0 - 60)
      const d = await addOk('data.xlsx', target, ADMIN_WINDOW)
      await addOk('foto.png', { entity: 'vendor_bill', entityId: 'B-2' })
      await addOk('foto.png', { entity: 'purchase_order', entityId: 'B-1' })
      const res = await call('attachments:list', target, KASIR_WINDOW)
      expect(res).toEqual({
        ok: true,
        attachments: [
          attachment({
            ...target,
            id: c.id,
            fileName: 'daftar.csv',
            mime: 'text/csv',
            sizeBytes: CSV.length,
            createdAt: T0 + 60,
          }),
          attachment({
            ...target,
            id: b.id,
            fileName: 'foto.png',
            mime: 'image/png',
            sizeBytes: PNG.length,
            createdAt: T0 + 60,
          }),
          attachment({ ...target, id: a.id, createdByUserId: rootId }),
          attachment({
            ...target,
            id: d.id,
            fileName: 'data.xlsx',
            mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            sizeBytes: ZIP.length,
            createdByUserId: rootId,
            createdAt: T0 - 60,
          }),
        ],
      })
      expect(Object.keys(res)).toEqual(['ok', 'attachments'])
    })

    it('rejects malformed requests', async () => {
      await boot()
      await expectInvalid('attachments:list', [
        null,
        {},
        { entity: 'nope', entityId: 'x' },
        { entity: 'item', entityId: '' },
        { entity: 'item', entityId: 'x'.repeat(65) },
      ])
    })
  })

  // ── attachments:open ─────────────────────────────────────────────────────

  describe('attachments:open', () => {
    it('hands the stored copy to the shell; any signed-in user may open any file', async () => {
      await boot()
      const a = await addOk('Faktur Maret.pdf', undefined, ADMIN_WINDOW)
      const full = join(attDir(), await storedName(a.id))
      await setHost(backend, {})
      const res = await call('attachments:open', { id: a.id }, KASIR_WINDOW)
      expect(res).toEqual({ ok: true })
      expect(await hostCalls(backend)).toEqual({
        openedPaths: [full],
        saveDialogs: [],
        ...(backend.name === 'rust' ? { httpGets: [] } : {}),
      })
      expect(await count('audit_log')).toBe(4)
    })

    it('reports the shell error, a missing row, a missing copy and a bad stored name', async () => {
      await boot()
      const a = await addOk('foto.png')
      const full = join(attDir(), await storedName(a.id))
      await setHost(backend, { openPathError: 'No application is associated' })
      expect(await call('attachments:open', { id: a.id }, STAFF_WINDOW)).toEqual({
        ok: false,
        code: 'ATTACHMENT_OPEN_FAILED',
        message: 'No application is associated',
      })
      expect((await hostCalls(backend)).openedPaths).toEqual([full])

      await setHost(backend, {})
      expect(await call('attachments:open', { id: 'nope' })).toEqual({
        ok: false,
        code: 'ATTACHMENT_NOT_FOUND',
        message: 'attachment_not_found: nope',
      })
      rmSync(full)
      expect(await call('attachments:open', { id: a.id })).toEqual({
        ok: false,
        code: 'ATTACHMENT_NOT_FOUND',
        message: 'stored file missing',
      })
      for (const [id, stored] of [
        ['evil-1', '../erp.db'],
        ['evil-2', '0123456789abcdef0123456789abcdef0123.exe'],
        ['evil-3', '0123456789ABCDEF0123456789ABCDEF0123.pdf'],
      ]) {
        await backend.exec(
          `INSERT INTO attachments (id, entity, entity_id, file_name, stored_name, mime, size_bytes, created_by_user_id, created_at)
           VALUES (?, 'item', 'x', 'x.pdf', ?, 'application/pdf', 1, ?, ?)`,
          [id, stored, rootId, T0]
        )
        expect(await call('attachments:open', { id })).toEqual({
          ok: false,
          code: 'ATTACHMENT_FORBIDDEN',
          message: 'invalid stored name',
        })
      }
      expect((await hostCalls(backend)).openedPaths).toEqual([])
    })

    it('rejects malformed requests', async () => {
      await boot()
      await expectInvalid('attachments:open', [
        null,
        {},
        { id: '' },
        { id: 'x'.repeat(65) },
        { id: 1 },
      ])
      expect((await hostCalls(backend)).openedPaths).toEqual([])
    })
  })

  // ── attachments:delete ───────────────────────────────────────────────────

  describe('attachments:delete', () => {
    it('the uploader deletes: row and copy removed, audited with the old row', async () => {
      await boot()
      const a = await addOk('foto.png', { entity: 'customer', entityId: 'C1' }, STAFF_WINDOW)
      const stored = await storedName(a.id)
      await backend.setNow(T0 + 30)
      const res = await call('attachments:delete', { id: a.id }, STAFF_WINDOW)
      expect(res).toEqual({ ok: true })
      expect(Object.keys(res)).toEqual(['ok'])
      expect(await count('attachments')).toBe(0)
      expect(existsSync(join(attDir(), stored))).toBe(false)
      expect((await auditRows())[1]).toEqual({
        actor: staffId,
        entityId: a.id,
        action: 'delete',
        before: attachment({
          id: a.id,
          entity: 'customer',
          entityId: 'C1',
          fileName: 'foto.png',
          mime: 'image/png',
          sizeBytes: PNG.length,
        }),
        after: null,
        ts: T0 + 30,
      })
      expect(await call('attachments:delete', { id: a.id }, STAFF_WINDOW)).toEqual({
        ok: false,
        code: 'ATTACHMENT_NOT_FOUND',
        message: `attachment_not_found: ${a.id}`,
      })
    })

    it('another staff user may not delete it (IDOR); an admin may', async () => {
      await boot()
      const mine = await addOk('foto.png', undefined, STAFF_WINDOW)
      const admins = await addOk('Faktur Maret.pdf', undefined, ADMIN_WINDOW)
      await backend.exec(
        `INSERT INTO attachments (id, entity, entity_id, file_name, stored_name, mime, size_bytes, created_by_user_id, created_at)
         VALUES ('orphan', 'item', 'x', 'x.pdf', '00000000-0000-4000-8000-000000000000.pdf', 'application/pdf', 1, NULL, ?)`,
        [T0]
      )
      const before = await state()
      const forbidden = {
        ok: false,
        code: 'ATTACHMENT_FORBIDDEN',
        message: 'only an admin or the uploader may delete',
      }
      expect(await call('attachments:delete', { id: mine.id }, KASIR_WINDOW)).toEqual(forbidden)
      expect(await call('attachments:delete', { id: admins.id }, STAFF_WINDOW)).toEqual(forbidden)
      expect(await call('attachments:delete', { id: 'orphan' }, STAFF_WINDOW)).toEqual(forbidden)
      expect(await state()).toEqual(before)
      expect(kasirId).not.toBe(staffId)

      expect(await call('attachments:delete', { id: mine.id }, ADMIN_WINDOW)).toEqual({ ok: true })
      // A row whose stored copy is already gone still deletes.
      expect(await call('attachments:delete', { id: 'orphan' }, ADMIN_WINDOW)).toEqual({ ok: true })
      expect(await backend.sql('SELECT id FROM attachments')).toEqual([{ id: admins.id }])
      expect((await auditRows()).slice(2).map((r) => [r.actor, r.entityId, r.action])).toEqual([
        [rootId, mine.id, 'delete'],
        [rootId, 'orphan', 'delete'],
      ])
    })

    it('a bad stored name is refused before anything is deleted', async () => {
      await boot()
      await backend.exec(
        `INSERT INTO attachments (id, entity, entity_id, file_name, stored_name, mime, size_bytes, created_by_user_id, created_at)
         VALUES ('evil', 'item', 'x', 'x.pdf', '../../erp.db', 'application/pdf', 1, ?, ?)`,
        [rootId, T0]
      )
      const before = await state()
      expect(await call('attachments:delete', { id: 'evil' })).toEqual({
        ok: false,
        code: 'ATTACHMENT_FORBIDDEN',
        message: 'invalid stored name',
      })
      expect(await state()).toEqual(before)
    })

    it('rejects malformed requests', async () => {
      await boot()
      await addOk('foto.png')
      await expectInvalid('attachments:delete', [
        null,
        {},
        { id: '' },
        { id: 'x'.repeat(65) },
        { id: [] },
      ])
    })
  })

  // ── files:saveAs ─────────────────────────────────────────────────────────

  describe('files:saveAs', () => {
    const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64')

    it('asks with the bare file name and an extension filter; cancel writes nothing', async () => {
      await boot()
      const res = await call(
        'files:saveAs',
        { fileName: 'laporan (1).csv', base64: b64('a,b') },
        STAFF_WINDOW
      )
      expect(res).toEqual({ ok: true, saved: false, path: null })
      expect(Object.keys(res)).toEqual(['ok', 'saved', 'path'])
      await call('files:saveAs', { fileName: 'Neraca 2026.v2.xlsx', base64: '' })
      expect(await hostCalls(backend)).toEqual({
        openedPaths: [],
        saveDialogs: [
          { defaultPath: 'laporan (1).csv', filters: [{ name: 'CSV', extensions: ['csv'] }] },
          { defaultPath: 'Neraca 2026.v2.xlsx', filters: [{ name: 'XLSX', extensions: ['xlsx'] }] },
        ],
        ...(backend.name === 'rust' ? { httpGets: [] } : {}),
      })
    })

    it('writes the decoded bytes to the chosen path, overwriting', async () => {
      await boot()
      const target = join(OUT, `${backend.name}-saved.pdf`)
      writeFileSync(target, 'old contents that are longer')
      await setHost(backend, { savePath: target })
      const res = await call('files:saveAs', {
        fileName: 'faktur.pdf',
        base64: PDF.toString('base64'),
      })
      expect(res).toEqual({ ok: true, saved: true, path: target })
      expect(readFileSync(target).equals(PDF)).toBe(true)
      expect(await count('audit_log')).toBe(3)
    })

    it("decodes base64 leniently, as Node's Buffer does (TS quirk)", async () => {
      await boot()
      const target = join(OUT, `${backend.name}-lenient.txt`)
      await setHost(backend, { savePath: target })
      const cases: Array<[string, string]> = [
        ['aGVsbG8=', 'hello'],
        ['aGVsbG8', 'hello'],
        ['aGVs bG8=', 'hello'],
        ['aGVs\nbG8=', 'hello'],
        ['-_8=', Buffer.from([0xfb, 0xff]).toString('latin1')],
        ['', ''],
        ['!!!!', ''],
        ['aGk=aGk=', 'hi'],
      ]
      for (const [base64, text] of cases) {
        expect(await call('files:saveAs', { fileName: 'x.txt', base64 }), base64).toEqual({
          ok: true,
          saved: true,
          path: target,
        })
        expect(readFileSync(target).toString('latin1'), base64).toBe(text)
      }
    })

    it('reports WRITE_FAILED when the file cannot be written', async () => {
      await boot()
      const target = join(OUT, 'missing-folder', `${backend.name}.csv`)
      await setHost(backend, { savePath: target })
      const res = await call('files:saveAs', { fileName: 'x.csv', base64: b64('a') })
      // The message is the OS error text.
      expect({ ok: res.ok, code: res.code, message: typeof res.message }).toEqual({
        ok: false,
        code: 'WRITE_FAILED',
        message: 'string',
      })
      expect(existsSync(target)).toBe(false)
    })

    it('rejects malformed requests', async () => {
      await boot()
      const ok = { fileName: 'a.csv', base64: '' }
      await expectInvalid('files:saveAs', [
        null,
        {},
        { fileName: 'a.csv' },
        { base64: '' },
        { ...ok, fileName: 'a.exe' },
        { ...ok, fileName: 'a' },
        { ...ok, fileName: '.csv' },
        { ...ok, fileName: 'a.CSV' },
        { ...ok, fileName: 'a.csv ' },
        { ...ok, fileName: '../a.csv' },
        { ...ok, fileName: 'dir/a.csv' },
        { ...ok, fileName: 'dir\\a.csv' },
        { ...ok, fileName: 'a:b.csv' },
        { ...ok, fileName: 'é.csv' },
        { ...ok, fileName: `${'a'.repeat(121)}.csv` },
        { ...ok, fileName: 5 },
        { ...ok, base64: 5 },
        { ...ok, base64: 'A'.repeat(28_000_001) },
      ])
      expect((await hostCalls(backend)).saveDialogs).toEqual([])
      for (const fileName of [`${'a'.repeat(120)}.csv`, 'a_b-c (d).json', 'x.txt', 'x.pdf']) {
        expect(await call('files:saveAs', { fileName, base64: '' }), fileName).toEqual({
          ok: true,
          saved: false,
          path: null,
        })
      }
    })
  })

  // ── access ───────────────────────────────────────────────────────────────

  describe('access', () => {
    const payloads: Record<string, unknown> = {
      'attachments:add': { entity: 'item', entityId: 'x' },
      'attachments:list': { entity: 'item', entityId: 'x' },
      'attachments:open': { id: 'x' },
      'attachments:delete': { id: 'x' },
      'files:saveAs': { fileName: 'a.csv', base64: '' },
    }

    it('every channel needs a signed-in window', async () => {
      await boot()
      await setHost(backend, { openFile: src('foto.png'), savePath: join(OUT, 'guest.csv') })
      for (const [channel, payload] of Object.entries(payloads)) {
        expect(await call(channel, payload, GUEST_WINDOW)).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
          reason: 'UNAUTHENTICATED',
          message: `Sign in required for "${channel}"`,
        })
      }
      expect(await state()).toEqual({ rows: 0, audit: 3, files: null })
      expect(await hostCalls(backend)).toEqual({
        openedPaths: [],
        saveDialogs: [],
        ...(backend.name === 'rust' ? { httpGets: [] } : {}),
      })
    })

    it('a staff user may use every channel', async () => {
      await boot()
      const a = await addOk('foto.png')
      expect(
        (await call('attachments:list', { entity: 'sales_invoice', entityId: 'INV-1' })).ok
      ).toBe(true)
      expect(await call('attachments:open', { id: a.id }, STAFF_WINDOW)).toEqual({ ok: true })
      expect(await call('files:saveAs', payloads['files:saveAs'], STAFF_WINDOW)).toEqual({
        ok: true,
        saved: false,
        path: null,
      })
      expect(await call('attachments:delete', { id: a.id }, STAFF_WINDOW)).toEqual({ ok: true })
    })
  })
})
