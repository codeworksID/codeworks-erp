/**
 * B2 — attachments (main-side dialog, size / type validation, copy into
 * userData/attachments, open within the dir only, delete by admin or
 * uploader) and derived notifications.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { seedChartOfAccounts } from '../src/main/accounting/service'
import {
  type AttachmentDeps,
  MAX_ATTACHMENT_BYTES,
  matchesSignature,
} from '../src/main/attachments/service'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { runWithActor } from '../src/main/auth/actor-context'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import { createItem, ensureDefaultWarehouse, receiveStock } from '../src/main/inventory/service'
import {
  handleAttachmentsAdd,
  handleAttachmentsDelete,
  handleAttachmentsList,
  handleAttachmentsOpen,
  handleNotificationsList,
} from '../src/main/ipc/b2-handler'
import { createCustomer, createSupplier } from '../src/main/masters/service'
import { createVendorBill, postVendorBill } from '../src/main/purchasing/service'
import { createInvoice, postInvoice } from '../src/main/sales/service'
import { validateIpcResponse } from '../src/shared/ipc'

const DAY = 86_400
let tmp = ''
let src = ''

function insertUser(id: string, role: 'admin' | 'user') {
  getDb()
    .prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)")
    .run(id, id, role)
}

const ADMIN = { userId: 'u-admin', username: 'u-admin', role: 'admin' as const }
const ALICE = { userId: 'u-alice', username: 'u-alice', role: 'user' as const }
const BOB = { userId: 'u-bob', username: 'u-bob', role: 'user' as const }

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
  ensureDefaultWarehouse()
  insertUser('u-admin', 'admin')
  insertUser('u-alice', 'user')
  insertUser('u-bob', 'user')
  tmp = mkdtempSync(join(tmpdir(), 'erp-b2-att-'))
  src = mkdtempSync(join(tmpdir(), 'erp-b2-src-'))
})

afterEach(() => {
  flushSync()
  resetAuditWriterForTests()
  closeDb()
  rmSync(tmp, { recursive: true, force: true })
  rmSync(src, { recursive: true, force: true })
})

function depsPicking(path: string | null): AttachmentDeps & { openPath: ReturnType<typeof vi.fn> } {
  return {
    userDataPath: tmp,
    showOpenDialog: vi.fn(async () => ({ canceled: path === null, filePaths: path ? [path] : [] })),
    openPath: vi.fn(async () => ''),
  }
}

describe('attachments', () => {
  it('adds a picked PDF, lists, opens inside the attachments dir, deletes (owner)', async () => {
    const pdf = join(src, 'faktur pajak.pdf')
    writeFileSync(pdf, '%PDF-1.7 test')
    const deps = depsPicking(pdf)
    const target = { entity: 'sales_invoice' as const, entityId: 'inv-1' }
    const listed = () => {
      const r = handleAttachmentsList(target)
      if (!r.ok) throw new Error(r.message)
      return r.attachments
    }
    const res = await runWithActor(ALICE, () => handleAttachmentsAdd(target, deps))
    expect(res).toMatchObject({
      ok: true,
      attachment: { fileName: 'faktur pajak.pdf', mime: 'application/pdf' },
    })
    expect(validateIpcResponse('attachments:add', res).ok).toBe(true)
    if (!res.ok) return
    const stored = readdirSync(join(tmp, 'attachments'))
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatch(/^[0-9a-f-]{36}\.pdf$/)

    expect(listed().map((a) => a.id)).toEqual([res.attachment.id])

    expect(await handleAttachmentsOpen({ id: res.attachment.id }, deps)).toEqual({ ok: true })
    const opened = deps.openPath.mock.calls[0]?.[0] as string
    expect(opened.startsWith(join(tmp, 'attachments'))).toBe(true)

    // Bob (not owner, not admin) cannot delete; Alice can.
    expect(
      runWithActor(BOB, () => handleAttachmentsDelete({ id: res.attachment.id }, deps))
    ).toMatchObject({
      ok: false,
      code: 'ATTACHMENT_FORBIDDEN',
    })
    expect(
      runWithActor(ALICE, () => handleAttachmentsDelete({ id: res.attachment.id }, deps))
    ).toEqual({
      ok: true,
    })
    expect(readdirSync(join(tmp, 'attachments'))).toHaveLength(0)
    expect(listed()).toEqual([])
  })

  it('admin may delete anyone’s attachment', async () => {
    const png = join(src, 'bukti.png')
    writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]))
    const deps = depsPicking(png)
    const res = await runWithActor(ALICE, () =>
      handleAttachmentsAdd({ entity: 'vendor_bill', entityId: 'b-1' }, deps)
    )
    if (!res.ok) throw new Error('add failed')
    expect(
      runWithActor(ADMIN, () => handleAttachmentsDelete({ id: res.attachment.id }, deps)).ok
    ).toBe(true)
  })

  it('rejects cancel, disallowed types, spoofed content and oversized files', async () => {
    const target = { entity: 'sales_invoice' as const, entityId: 'inv-1' }
    expect(await handleAttachmentsAdd(target, depsPicking(null))).toMatchObject({
      ok: false,
      code: 'ATTACHMENT_CANCELLED',
    })
    const exe = join(src, 'evil.exe')
    writeFileSync(exe, 'MZ')
    expect(await handleAttachmentsAdd(target, depsPicking(exe))).toMatchObject({
      ok: false,
      code: 'ATTACHMENT_TYPE_NOT_ALLOWED',
    })
    const fake = join(src, 'fake.pdf')
    writeFileSync(fake, 'MZ not a pdf')
    expect(await handleAttachmentsAdd(target, depsPicking(fake))).toMatchObject({
      ok: false,
      code: 'ATTACHMENT_TYPE_NOT_ALLOWED',
    })
    const big = join(src, 'big.csv')
    writeFileSync(big, Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x41))
    expect(await handleAttachmentsAdd(target, depsPicking(big))).toMatchObject({
      ok: false,
      code: 'ATTACHMENT_TOO_LARGE',
    })
    expect(
      existsSync(join(tmp, 'attachments')) ? readdirSync(join(tmp, 'attachments')) : []
    ).toEqual([])
    expect(matchesSignature('csv', Buffer.from('a,b\n1,2'))).toBe(true)
    expect(matchesSignature('xlsx', Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true)
  })

  it('open refuses a tampered stored name that escapes the directory', async () => {
    getDb()
      .prepare(
        "INSERT INTO attachments (id, entity, entity_id, file_name, stored_name, mime, size_bytes, created_by_user_id, created_at) VALUES ('a-x', 'item', 'i', 'x.pdf', '../../evil.pdf', 'application/pdf', 1, NULL, 0)"
      )
      .run()
    const deps = depsPicking(null)
    expect(await handleAttachmentsOpen({ id: 'a-x' }, deps)).toMatchObject({
      ok: false,
      code: 'ATTACHMENT_FORBIDDEN',
    })
    expect(deps.openPath).not.toHaveBeenCalled()
  })
})

describe('notifications:list', () => {
  it('derives overdue invoices, bills due soon, low stock, stale drafts and recurring due', async () => {
    const now = Math.floor(Date.now() / 1000)
    const c = createCustomer({ code: 'C-1', name: 'Toko Lama', createdByUserId: null })
    const s = createSupplier({ code: 'S-1', name: 'CV Pemasok', createdByUserId: null })
    const item = createItem({
      sku: 'A',
      name: 'Barang A',
      defaultCost: '100',
      minQty: '50',
      createdByUserId: null,
    })
    receiveStock({
      itemId: item.id,
      warehouseId: ensureDefaultWarehouse().id,
      qty: '20',
      unitCost: '100',
      createdByUserId: null,
    })
    const inv = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      dueAtUtc: now - 10 * DAY,
      lines: [{ itemId: item.id, qty: '1', unitPrice: '1000' }],
      createdByUserId: null,
    })
    postInvoice({ invoiceId: inv.id, postedByUserId: null })
    const bill = createVendorBill({
      supplierId: s.id,
      currencyCode: 'IDR',
      dueAtUtc: now + 3 * DAY,
      lines: [{ itemId: item.id, qty: '1', unitCost: '400' }],
      createdByUserId: null,
    })
    postVendorBill({ billId: bill.id, postedByUserId: null })
    // A draft invoice created 10 days ago.
    const draft = createInvoice({
      customerId: c.id,
      currencyCode: 'IDR',
      lines: [{ itemId: item.id, qty: '1', unitPrice: '1' }],
      createdByUserId: null,
    })
    getDb()
      .prepare('UPDATE sales_invoices SET created_at = ? WHERE id = ?')
      .run(now - 10 * DAY, draft.id)
    getDb()
      .prepare(
        "INSERT INTO recurring_invoices (id, customer_id, currency_code, lines_json, interval, next_run_date, is_active) VALUES ('r-1', ?, 'IDR', '[]', 'monthly', '2000-01-01', 1)"
      )
      .run(c.id)

    const res = await handleNotificationsList()
    expect(validateIpcResponse('notifications:list', res).ok).toBe(true)
    const by = Object.fromEntries(res.notifications.map((n) => [n.kind, n]))
    expect(by.overdueInvoices).toMatchObject({ count: 1, total: '1000.0000', severity: 'critical' })
    expect(by.overdueInvoices?.entries[0]).toMatchObject({
      id: inv.id,
      sublabel: 'Toko Lama',
      days: 10,
    })
    expect(by.billsDueSoon).toMatchObject({ count: 1, total: '400.0000' })
    expect(by.lowStock?.entries[0]).toMatchObject({ id: item.id, qty: '20.0000' })
    expect(by.staleDrafts?.entries.map((e) => e.id)).toContain(draft.id)
    expect(by.recurringDue?.count).toBe(1)
    expect(Object.keys(by).sort()).toEqual([
      'billsDueSoon',
      'lowStock',
      'overdueInvoices',
      'recurringDue',
      'staleDrafts',
    ])
  })

  it('returns an empty list on a clean database', async () => {
    const res = await handleNotificationsList()
    expect(res).toMatchObject({ ok: true, notifications: [] })
  })
})
