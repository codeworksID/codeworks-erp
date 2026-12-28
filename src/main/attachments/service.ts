/**
 * Document attachments (Phase 1, B2).
 *
 * The renderer NEVER supplies a file path: `addAttachment` opens the
 * native file dialog in main, validates the picked file (≤ 10 MB; type
 * pdf / png / jpg / webp / xlsx / docx / csv checked by extension AND
 * content signature) and copies it into `<userData>/attachments/` under
 * a fresh random name `<uuid>.<ext>` (the extension is kept so the OS
 * can open it). The original file name is stored for display only.
 *
 * `openAttachment` resolves the stored name inside the attachments
 * directory (refusing anything that escapes it) and hands it to
 * `shell.openPath`. `deleteAttachment` is allowed for admins and for the
 * user who added the file; it removes the row and the stored copy.
 *
 * Electron-free: the dialog / openPath functions are injected so tests
 * can drive the service directly.
 */
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { basename, extname, join, relative, resolve, sep } from 'node:path'
import { audit } from '../audit/writer'
import { getCurrentActor } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { callerIsAdmin } from '../hr/actor'
import { visibleClaimStatus } from '../hr/expenses'

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024

/** Entities a file may be attached to. */
export const ATTACHMENT_ENTITIES = [
  'sales_quote',
  'sales_order',
  'sales_invoice',
  'sales_credit_note',
  'payment_received',
  'purchase_order',
  'vendor_bill',
  'purchase_debit_note',
  'payment_made',
  'journal_entry',
  'stock_adjustment',
  'stock_transfer',
  'customer',
  'supplier',
  'item',
  'expense_claim',
] as const
export type AttachmentEntity = (typeof ATTACHMENT_ENTITIES)[number]

const TYPES: Readonly<Record<string, string>> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  csv: 'text/csv',
}

const STORED_NAME_RE = /^[0-9a-f-]{36}\.(pdf|png|jpg|jpeg|webp|xlsx|docx|csv)$/

export interface Attachment {
  id: string
  entity: string
  entityId: string
  fileName: string
  mime: string | null
  sizeBytes: number
  createdByUserId: string | null
  createdAt: number
}

export type AttachmentErrorCode =
  | 'ATTACHMENT_CANCELLED'
  | 'ATTACHMENT_TOO_LARGE'
  | 'ATTACHMENT_TYPE_NOT_ALLOWED'
  | 'ATTACHMENT_NOT_FOUND'
  | 'ATTACHMENT_FORBIDDEN'
  | 'ATTACHMENT_OPEN_FAILED'

export class AttachmentError extends Error {
  constructor(
    readonly code: AttachmentErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'AttachmentError'
  }
}

export interface AttachmentDeps {
  userDataPath: string
  showOpenDialog: (options: {
    title?: string
    properties: Array<'openFile'>
    filters: Array<{ name: string; extensions: string[] }>
  }) => Promise<{ canceled: boolean; filePaths: string[] }>
  openPath: (path: string) => Promise<string>
}

interface AttachmentRow {
  id: string
  entity: string
  entity_id: string
  file_name: string
  stored_name: string
  mime: string | null
  size_bytes: number
  created_by_user_id: string | null
  created_at: number
}

function toAttachment(r: AttachmentRow): Attachment {
  return {
    id: r.id,
    entity: r.entity,
    entityId: r.entity_id,
    fileName: r.file_name,
    mime: r.mime,
    sizeBytes: r.size_bytes,
    createdByUserId: r.created_by_user_id,
    createdAt: r.created_at,
  }
}

export function attachmentsDir(userDataPath: string): string {
  return join(userDataPath, 'attachments')
}

/** Read the first bytes of a file. */
function head(path: string, n: number): Buffer {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(n)
    const read = readSync(fd, buf, 0, n, 0)
    return buf.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

/** Content signature check for the extension (defence against renamed files). */
export function matchesSignature(ext: string, bytes: Buffer): boolean {
  const startsWith = (sig: number[]) => sig.every((b, i) => bytes[i] === b)
  switch (ext) {
    case 'pdf':
      return startsWith([0x25, 0x50, 0x44, 0x46]) // %PDF
    case 'png':
      return startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    case 'jpg':
    case 'jpeg':
      return startsWith([0xff, 0xd8, 0xff])
    case 'webp':
      return (
        startsWith([0x52, 0x49, 0x46, 0x46]) && bytes.subarray(8, 12).toString('ascii') === 'WEBP'
      )
    case 'xlsx':
    case 'docx':
      return startsWith([0x50, 0x4b, 0x03, 0x04]) // zip container
    case 'csv':
      return !bytes.includes(0) // plain text: no NUL bytes
    default:
      return false
  }
}

/**
 * Validate a picked file and copy it into the attachments directory.
 * Exported for tests; production goes through `addAttachment`.
 */
export function storeAttachmentFile(
  sourcePath: string,
  target: { entity: AttachmentEntity; entityId: string },
  userDataPath: string
): Attachment {
  const ext = extname(sourcePath).slice(1).toLowerCase()
  const mime = TYPES[ext]
  if (!mime) {
    throw new AttachmentError('ATTACHMENT_TYPE_NOT_ALLOWED', `file type not allowed: .${ext}`)
  }
  const st = statSync(sourcePath)
  if (!st.isFile()) throw new AttachmentError('ATTACHMENT_NOT_FOUND', 'not a regular file')
  if (st.size > MAX_ATTACHMENT_BYTES) {
    throw new AttachmentError('ATTACHMENT_TOO_LARGE', `file exceeds ${MAX_ATTACHMENT_BYTES} bytes`)
  }
  if (!matchesSignature(ext, head(sourcePath, 16))) {
    throw new AttachmentError('ATTACHMENT_TYPE_NOT_ALLOWED', `file content does not match .${ext}`)
  }
  const dir = attachmentsDir(userDataPath)
  mkdirSync(dir, { recursive: true })
  const storedName = `${randomUUID()}.${ext}`
  const dest = join(dir, storedName)
  copyFileSync(sourcePath, dest)

  const db = getDb()
  const id = randomUUID()
  const actor = getCurrentActor()?.userId ?? null
  const now = Math.floor(Date.now() / 1000)
  try {
    db.transaction(() => {
      db.prepare(
        `INSERT INTO attachments (id, entity, entity_id, file_name, stored_name, mime, size_bytes, created_by_user_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        target.entity,
        target.entityId,
        basename(sourcePath).slice(0, 255),
        storedName,
        mime,
        st.size,
        actor,
        now
      )
      audit({
        actorUserId: actor,
        entity: 'attachment',
        entityId: id,
        action: 'create',
        after: {
          entity: target.entity,
          entityId: target.entityId,
          fileName: basename(sourcePath),
          sizeBytes: st.size,
        },
      })
    })()
  } catch (err) {
    try {
      unlinkSync(dest)
    } catch {
      // best effort
    }
    throw err
  }
  return toAttachment(readRow(id) as AttachmentRow)
}

function readRow(id: string): AttachmentRow | undefined {
  return getDb()
    .prepare(
      'SELECT id, entity, entity_id, file_name, stored_name, mime, size_bytes, created_by_user_id, created_at FROM attachments WHERE id = ?'
    )
    .get(id) as AttachmentRow | undefined
}

/**
 * Receipts on an expense claim are only for those who may see the claim;
 * other documents keep their channel's own gate. Returns the claim's status.
 */
function requireClaimTarget(target: { entity: string; entityId: string }): string | null {
  if (target.entity !== 'expense_claim') return null
  const status = visibleClaimStatus(target.entityId)
  if (status === null) {
    throw new AttachmentError(
      'ATTACHMENT_NOT_FOUND',
      `attachment_target_not_found: ${target.entityId}`
    )
  }
  return status
}

/** The attachment, unless it hangs on a claim the caller may not see. */
function readVisibleRow(id: string): AttachmentRow {
  const row = readRow(id)
  if (!row || (row.entity === 'expense_claim' && visibleClaimStatus(row.entity_id) === null)) {
    throw new AttachmentError('ATTACHMENT_NOT_FOUND', `attachment_not_found: ${id}`)
  }
  return row
}

/** Open the native picker and attach the chosen file. */
export async function addAttachment(
  target: { entity: AttachmentEntity; entityId: string },
  deps: AttachmentDeps
): Promise<Attachment> {
  const claimStatus = requireClaimTarget(target)
  if (claimStatus && !callerIsAdmin() && !['draft', 'submitted'].includes(claimStatus)) {
    throw new AttachmentError('ATTACHMENT_FORBIDDEN', 'claim_locked')
  }
  const picked = await deps.showOpenDialog({
    properties: ['openFile'],
    filters: [
      {
        name: 'Documents',
        extensions: ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'xlsx', 'docx', 'csv'],
      },
    ],
  })
  const path = picked.filePaths[0]
  if (picked.canceled || !path) {
    throw new AttachmentError('ATTACHMENT_CANCELLED', 'no file selected')
  }
  return storeAttachmentFile(path, target, deps.userDataPath)
}

export function listAttachments(target: { entity: string; entityId: string }): Attachment[] {
  requireClaimTarget(target)
  return (
    getDb()
      .prepare(
        `SELECT id, entity, entity_id, file_name, stored_name, mime, size_bytes, created_by_user_id, created_at
         FROM attachments WHERE entity = ? AND entity_id = ? ORDER BY created_at DESC, rowid DESC`
      )
      .all(target.entity, target.entityId) as AttachmentRow[]
  ).map(toAttachment)
}

/** Absolute path of a stored file, guaranteed to sit inside the attachments dir. */
function storedPath(row: AttachmentRow, userDataPath: string): string {
  if (!STORED_NAME_RE.test(row.stored_name)) {
    throw new AttachmentError('ATTACHMENT_FORBIDDEN', 'invalid stored name')
  }
  const dir = resolve(attachmentsDir(userDataPath))
  const full = resolve(dir, row.stored_name)
  const rel = relative(dir, full)
  if (rel.startsWith('..') || rel.includes(sep) || resolve(dir, rel) !== full) {
    throw new AttachmentError('ATTACHMENT_FORBIDDEN', 'path escapes attachments directory')
  }
  return full
}

export async function openAttachment(id: string, deps: AttachmentDeps): Promise<void> {
  const row = readVisibleRow(id)
  const full = storedPath(row, deps.userDataPath)
  if (!existsSync(full)) throw new AttachmentError('ATTACHMENT_NOT_FOUND', 'stored file missing')
  const err = await deps.openPath(full)
  if (err) throw new AttachmentError('ATTACHMENT_OPEN_FAILED', err)
}

/** Delete (admin or the uploader): row + stored copy. */
export function deleteAttachment(id: string, userDataPath: string): void {
  const row = readVisibleRow(id)
  const actor = getCurrentActor()
  if (!actor || (actor.role !== 'admin' && actor.userId !== row.created_by_user_id)) {
    throw new AttachmentError('ATTACHMENT_FORBIDDEN', 'only an admin or the uploader may delete')
  }
  const full = storedPath(row, userDataPath)
  const db = getDb()
  db.transaction(() => {
    db.prepare('DELETE FROM attachments WHERE id = ?').run(id)
    audit({
      actorUserId: actor.userId,
      entity: 'attachment',
      entityId: id,
      action: 'delete',
      before: toAttachment(row),
    })
  })()
  try {
    unlinkSync(full)
  } catch {
    // The row is gone; a missing file is not an error.
  }
}
