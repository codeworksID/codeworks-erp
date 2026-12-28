/**
 * Emailing documents and the send log (plan e-invoicing, D11). Mirrored by
 * `crates/erp-core/src/mail.rs`.
 */
import { createHash } from 'node:crypto'
import { nanoid } from 'nanoid'
import type { EinvoiceFormat, MailDocumentType } from '../../shared/einvoice'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { safeName } from '../einvoice/build'
import { EinvoiceConfigError } from '../einvoice/config'
import { type EinvoiceInvalid, prepareEinvoice } from '../einvoice/export'
import {
  MailError,
  type MailSecurity,
  type MailSettingsRow,
  readMailRow,
  unsealStoredPassword,
} from './settings'
import {
  type MailAttachment,
  type OutgoingMail,
  renderMailPdf,
  scrubMailError,
  sendOutgoingMail,
} from './transport'

export interface MailSendInput {
  documentType: MailDocumentType
  documentId: string
  to: string[]
  cc?: string[] | undefined
  subject: string
  body: string
  html: string
  attachEinvoice?: boolean | undefined
  format?: EinvoiceFormat | undefined
  buyerReference?: string | undefined
}

export interface MailLogAttachment {
  filename: string
  contentType: string
  size: number
  sha256: string
}

export interface MailLog {
  id: string
  documentType: MailDocumentType
  documentId: string
  to: string[]
  cc: string[]
  subject: string
  attachments: MailLogAttachment[]
  status: 'sent' | 'failed'
  error: string | null
  sentByUserId: string
  sentByUsername: string
  createdAt: number
}

export type MailSendResult =
  | { ok: true; log: MailLog }
  | EinvoiceInvalid
  | { ok: false; code: 'MAIL_PDF_FAILED' | 'MAIL_SEND_FAILED'; message: string; logId: string }

/** Table, label column and sendable statuses per document type (D11 step 2). */
const DOCUMENTS: Readonly<
  Record<
    MailDocumentType,
    { table: string; label?: string; sendable?: (status: string) => boolean }
  >
> = {
  sales_invoice: { table: 'sales_invoices', sendable: (s) => s === 'posted' || s === 'paid' },
  sales_quote: { table: 'sales_quotes' },
  sales_order: { table: 'sales_orders', sendable: (s) => s !== 'cancelled' },
  sales_credit_note: { table: 'sales_credit_notes', sendable: (s) => s === 'posted' },
  delivery_order: { table: 'delivery_orders', sendable: (s) => s !== 'void' },
  purchase_order: { table: 'purchase_orders', sendable: (s) => s !== 'cancelled' },
  purchase_debit_note: { table: 'purchase_debit_notes', sendable: (s) => s === 'posted' },
  customer_statement: { table: 'customers', label: 'code' },
}

/** The document's label; refuses missing, deleted and unsendable documents. */
function documentLabel(documentType: MailDocumentType, documentId: string): string {
  const { table, label = 'document_number', sendable } = DOCUMENTS[documentType]
  const row = getDb()
    .prepare(
      `SELECT ${label} AS label, ${sendable ? 'status' : "'' AS status"}
         FROM ${table} WHERE id = ? AND deleted_at IS NULL`
    )
    .get(documentId) as { label: string | null; status: string } | undefined
  if (!row) throw new MailError('NOT_FOUND', `document_not_found: ${documentId}`)
  const name = row.label ?? documentId
  if (sendable && !sendable(row.status)) {
    throw new MailError('MAIL_DOCUMENT_NOT_SENDABLE', `mail_document_not_sendable: ${name}`)
  }
  return name
}

function enabledSettings(): MailSettingsRow {
  const row = readMailRow()
  if (!row) throw new MailError('MAIL_NOT_CONFIGURED', 'mail_not_configured')
  if (row.enabled !== 1) throw new MailError('MAIL_DISABLED', 'mail_disabled')
  return row
}

interface LogRow {
  id: string
  document_type: MailDocumentType
  document_id: string
  to_addresses: string
  cc_addresses: string
  subject: string
  attachments: string
  status: 'sent' | 'failed'
  error: string | null
  sent_by_user_id: string
  username: string
  created_at: number
}

const LOG_SQL = `SELECT l.id, l.document_type, l.document_id, l.to_addresses, l.cc_addresses,
                        l.subject, l.attachments, l.status, l.error, l.sent_by_user_id,
                        u.username, l.created_at
                   FROM mail_log l JOIN users u ON u.id = l.sent_by_user_id`

function toLog(row: LogRow): MailLog {
  return {
    id: row.id,
    documentType: row.document_type,
    documentId: row.document_id,
    to: JSON.parse(row.to_addresses),
    cc: JSON.parse(row.cc_addresses),
    subject: row.subject,
    attachments: JSON.parse(row.attachments),
    status: row.status,
    error: row.error,
    sentByUserId: row.sent_by_user_id,
    sentByUsername: row.username,
    createdAt: row.created_at,
  }
}

/** Record one attempt; only names, sizes and hashes of the files are kept. */
function writeLog(
  input: MailSendInput,
  actor: string | null,
  attachments: MailAttachment[],
  error: string | null
): string {
  const id = nanoid()
  const files: MailLogAttachment[] = attachments.map((a) => ({
    filename: a.filename,
    contentType: a.contentType,
    size: a.content.length,
    sha256: createHash('sha256').update(a.content).digest('hex'),
  }))
  getDb()
    .prepare(
      `INSERT INTO mail_log
         (id, document_type, document_id, to_addresses, cc_addresses, subject, attachments,
          status, error, sent_by_user_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.documentType,
      input.documentId,
      JSON.stringify(input.to),
      JSON.stringify(input.cc ?? []),
      input.subject,
      JSON.stringify(files),
      error === null ? 'sent' : 'failed',
      error,
      actor,
      Math.floor(Date.now() / 1000)
    )
  return id
}

export async function sendDocument(input: MailSendInput): Promise<MailSendResult> {
  const actor = getCurrentActorUserId()
  // D11 steps 1-5 refuse without writing anything.
  const settings = enabledSettings()
  const label = documentLabel(input.documentType, input.documentId)
  let ubl: MailAttachment | null = null
  if (input.attachEinvoice) {
    const { documentType, documentId, format, buyerReference } = input
    if (documentType !== 'sales_invoice' && documentType !== 'sales_credit_note') {
      throw new EinvoiceConfigError('EINVOICE_NOT_EXPORTABLE', `einvoice_not_exportable: ${label}`)
    }
    const prepared = prepareEinvoice({ documentType, documentId, format, buyerReference })
    if (!prepared.ok) return prepared
    ubl = {
      filename: `${safeName(label)}.xml`,
      contentType: 'application/xml',
      content: Buffer.from(prepared.xml, 'utf8'),
    }
  }
  const password = unsealStoredPassword(settings.password_sealed)

  let pdf: Buffer
  try {
    pdf = await renderMailPdf(input.html)
  } catch {
    const message = 'mail_pdf_failed'
    const logId = writeLog(input, actor, [], message)
    return { ok: false, code: 'MAIL_PDF_FAILED', message, logId }
  }
  const attachments: MailAttachment[] = [
    {
      filename: `${input.documentType}-${safeName(label)}.pdf`,
      contentType: 'application/pdf',
      content: pdf,
    },
    ...(ubl ? [ubl] : []),
  ]
  const mail: OutgoingMail = {
    host: settings.host,
    port: settings.port,
    security: settings.security as MailSecurity,
    username: settings.username,
    password,
    fromAddress: settings.from_address,
    fromName: settings.from_name,
    replyTo: settings.reply_to,
    to: input.to,
    cc: input.cc ?? [],
    subject: input.subject,
    text: input.body,
    attachments,
  }
  try {
    await sendOutgoingMail(mail)
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err)
    const message = `mail_send_failed: ${scrubMailError(raw, password)}`
    const logId = writeLog(input, actor, attachments, message)
    return { ok: false, code: 'MAIL_SEND_FAILED', message, logId }
  }
  const id = writeLog(input, actor, attachments, null)
  const row = getDb().prepare(`${LOG_SQL} WHERE l.id = ?`).get(id) as LogRow
  return { ok: true, log: toLog(row) }
}

/** The latest 100 attempts for one document, newest first. */
export function listMailLog(documentType: MailDocumentType, documentId: string): MailLog[] {
  const rows = getDb()
    .prepare(
      `${LOG_SQL} WHERE l.document_type = ? AND l.document_id = ?
        ORDER BY l.created_at DESC, l.rowid DESC LIMIT 100`
    )
    .all(documentType, documentId) as LogRow[]
  return rows.map(toLog)
}
