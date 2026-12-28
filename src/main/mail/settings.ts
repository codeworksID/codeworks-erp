/**
 * Built-in email settings (plan e-invoicing, D10).
 *
 * One `mail_settings` row (id = 1). The SMTP password is sealed with the
 * shell's secure storage; only its hex (or NULL) is stored, and it never
 * appears in a response, audit row or log line.
 */

import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'
import {
  mailSealingAvailable,
  type OutgoingMail,
  scrubMailError,
  sealMailPassword,
  sendOutgoingMail,
  unsealMailPassword,
} from './transport'

export type MailSecurity = 'ssl' | 'starttls' | 'none'

export interface MailSettings {
  enabled: boolean
  host: string
  port: number
  security: MailSecurity
  username: string | null
  passwordStored: boolean
  fromAddress: string
  fromName: string | null
  replyTo: string | null
  updatedAt: number
}

export interface MailSettingsInput {
  enabled: boolean
  host: string
  port: number
  security: MailSecurity
  username: string | null
  password?: string
  fromAddress: string
  fromName: string | null
  replyTo: string | null
}

export interface MailStatus {
  configured: boolean
  enabled: boolean
  fromAddress: string | null
}

export type MailErrorCode =
  | 'NOT_FOUND'
  | 'MAIL_NOT_CONFIGURED'
  | 'MAIL_DISABLED'
  | 'MAIL_DOCUMENT_NOT_SENDABLE'
  | 'MAIL_INSECURE_AUTH'
  | 'MAIL_SECURE_STORAGE_UNAVAILABLE'
  | 'MAIL_PASSWORD_UNREADABLE'
  | 'MAIL_SEND_FAILED'

export class MailError extends Error {
  constructor(
    readonly code: MailErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'MailError'
  }
}

export interface MailSettingsRow {
  enabled: number
  host: string
  port: number
  security: string
  username: string | null
  password_sealed: string | null
  from_address: string
  from_name: string | null
  reply_to: string | null
  updated_at: number
}

export function readMailRow(): MailSettingsRow | undefined {
  const db = getDb()
  return db
    .prepare(
      `SELECT enabled, host, port, security, username, password_sealed,
              from_address, from_name, reply_to, updated_at
         FROM mail_settings
        WHERE id = 1`
    )
    .get() as MailSettingsRow | undefined
}

function toSettings(row: MailSettingsRow): MailSettings {
  return {
    enabled: row.enabled === 1,
    host: row.host,
    port: row.port,
    security: row.security as MailSecurity,
    username: row.username,
    passwordStored: row.password_sealed !== null,
    fromAddress: row.from_address,
    fromName: row.from_name,
    replyTo: row.reply_to,
    updatedAt: row.updated_at,
  }
}

export function getMailStatus(): MailStatus {
  const row = readMailRow()
  if (!row) return { configured: false, enabled: false, fromAddress: null }
  return {
    configured: true,
    enabled: row.enabled === 1,
    fromAddress: row.from_address,
  }
}

export function getMailSettings(): MailSettings | null {
  const row = readMailRow()
  return row ? toSettings(row) : null
}

function unreadablePassword(): MailError {
  return new MailError('MAIL_PASSWORD_UNREADABLE', 'mail_password_unreadable')
}

export function unsealStoredPassword(sealedHex: string | null): string | null {
  if (sealedHex === null) return null
  if (!mailSealingAvailable()) throw unreadablePassword()
  try {
    if (sealedHex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(sealedHex)) {
      throw new Error('invalid sealed value')
    }
    return unsealMailPassword(Buffer.from(sealedHex, 'hex'))
  } catch {
    throw unreadablePassword()
  }
}

export function saveMailSettings(input: MailSettingsInput): MailSettings {
  // D10 checks, in order.
  if (input.security === 'none' && input.username !== null) {
    throw new MailError('MAIL_INSECURE_AUTH', 'mail_insecure_auth')
  }
  const password = input.password
  if (password !== undefined && password.length > 0 && !mailSealingAvailable()) {
    throw new MailError('MAIL_SECURE_STORAGE_UNAVAILABLE', 'mail_secure_storage_unavailable')
  }

  const db = getDb()
  const previousRow = readMailRow()
  const previous = previousRow ? toSettings(previousRow) : null

  let newSealed: string | null
  let passwordChanged: boolean
  if (password !== undefined) {
    if (password === '') {
      newSealed = null
    } else {
      try {
        newSealed = sealMailPassword(password).toString('hex')
      } catch {
        throw new MailError('MAIL_SECURE_STORAGE_UNAVAILABLE', 'mail_secure_storage_unavailable')
      }
    }
    passwordChanged = true
  } else if (
    previousRow &&
    previousRow.password_sealed !== null &&
    (input.host !== previousRow.host || input.username !== previousRow.username)
  ) {
    // A saved password never follows the account to another server or login.
    newSealed = null
    passwordChanged = true
  } else {
    newSealed = previousRow?.password_sealed ?? null
    passwordChanged = false
  }

  const now = Math.floor(Date.now() / 1000)
  const actor = getCurrentActorUserId()
  const next: MailSettings = {
    enabled: input.enabled,
    host: input.host,
    port: input.port,
    security: input.security,
    username: input.username,
    passwordStored: newSealed !== null,
    fromAddress: input.fromAddress,
    fromName: input.fromName,
    replyTo: input.replyTo,
    updatedAt: now,
  }

  db.transaction(() => {
    db.prepare(
      `INSERT INTO mail_settings
         (id, enabled, host, port, security, username, password_sealed,
          from_address, from_name, reply_to, updated_at, updated_by_user_id)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         enabled = excluded.enabled,
         host = excluded.host,
         port = excluded.port,
         security = excluded.security,
         username = excluded.username,
         password_sealed = excluded.password_sealed,
         from_address = excluded.from_address,
         from_name = excluded.from_name,
         reply_to = excluded.reply_to,
         updated_at = excluded.updated_at,
         updated_by_user_id = excluded.updated_by_user_id`
    ).run(
      input.enabled ? 1 : 0,
      input.host,
      input.port,
      input.security,
      input.username,
      newSealed,
      input.fromAddress,
      input.fromName,
      input.replyTo,
      now,
      actor
    )
    audit({
      actorUserId: actor,
      entity: 'mail_settings',
      entityId: '1',
      action: 'save',
      before: previous,
      after: { ...next, passwordChanged },
    })
  })()

  return next
}

export async function sendTestMail(to: string): Promise<void> {
  const row = readMailRow()
  if (!row) throw new MailError('MAIL_NOT_CONFIGURED', 'mail_not_configured')
  const password = unsealStoredPassword(row.password_sealed)
  const mail: OutgoingMail = {
    host: row.host,
    port: row.port,
    security: row.security as MailSecurity,
    username: row.username,
    password,
    fromAddress: row.from_address,
    fromName: row.from_name,
    replyTo: row.reply_to,
    to: [to],
    cc: [],
    subject: 'ERP test message',
    text: 'Email sending is set up correctly.',
    attachments: [],
  }
  try {
    await sendOutgoingMail(mail)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new MailError(
      'MAIL_SEND_FAILED',
      `mail_send_failed: ${scrubMailError(message, password)}`
    )
  }
}
