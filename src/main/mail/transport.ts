/**
 * Built-in email seams (plan e-invoicing, D12).
 *
 * The Electron shell installs the real SMTP transport, PDF renderer and
 * `safeStorage`; tests install fakes. With nothing installed a send fails
 * with `not_configured`, rendering fails, and sealing is unavailable.
 */
import type { SafeStorageLike } from '../db/connection'

export interface MailAttachment {
  filename: string
  contentType: string
  content: Buffer
}

export interface OutgoingMail {
  host: string
  port: number
  security: 'ssl' | 'starttls' | 'none'
  username: string | null
  password: string | null
  fromAddress: string
  fromName: string | null
  replyTo: string | null
  to: string[]
  cc: string[]
  subject: string
  text: string
  attachments: MailAttachment[]
}

export type MailTransport = (mail: OutgoingMail) => Promise<void>

let transport: MailTransport | null = null
let pdfRenderer: ((html: string) => Promise<Buffer>) | null = null
let safeStorage: SafeStorageLike | undefined

export function setMailTransport(fn: MailTransport | null): void {
  transport = fn
}

export function setMailPdfRenderer(fn: ((html: string) => Promise<Buffer>) | null): void {
  pdfRenderer = fn
}

export function setMailSafeStorage(s: SafeStorageLike | undefined): void {
  safeStorage = s
}

/** True when a secure-storage implementation is installed and usable. */
export function mailSealingAvailable(): boolean {
  try {
    return safeStorage?.isEncryptionAvailable() === true
  } catch {
    return false
  }
}

/** Seal with the installed secure storage; throws when unavailable. */
export function sealMailPassword(plain: string): Buffer {
  if (!safeStorage?.isEncryptionAvailable()) throw new Error('secure_storage_unavailable')
  return safeStorage.encryptString(plain)
}

/** Unseal with the installed secure storage; throws on any failure. */
export function unsealMailPassword(sealed: Buffer): string {
  if (!safeStorage?.isEncryptionAvailable()) throw new Error('secure_storage_unavailable')
  return safeStorage.decryptString(sealed)
}

/** Send one message through the installed transport (null → `not_configured`). */
export async function sendOutgoingMail(mail: OutgoingMail): Promise<void> {
  if (!transport) throw new Error('not_configured')
  await transport(mail)
}

/** Render HTML to PDF bytes (null renderer → failure). */
export async function renderMailPdf(html: string): Promise<Buffer> {
  if (!pdfRenderer) throw new Error('pdf_renderer_not_configured')
  return pdfRenderer(html)
}

/**
 * D11 scrub: replace every occurrence of the non-empty password with `***`,
 * each CR and LF with one space, and keep the first 500 Unicode scalars.
 */
export function scrubMailError(message: string, password: string | null): string {
  let text = message
  if (password) text = text.split(password).join('***')
  text = text.replace(/[\r\n]/g, ' ')
  return Array.from(text).slice(0, 500).join('')
}
