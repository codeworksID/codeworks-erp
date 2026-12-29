/**
 * Parity kit — the shell seams email goes through (plan e-invoicing, D7).
 * No network, no SMTP server, no PDF renderer: every outgoing message is
 * recorded instead of sent.
 *
 * `setHost { pdf: 'ok' | 'load' }` (existing) picks the PDF
 * answer; two new bridge ops:
 *   setMail   { error: string }  ('' = accept) — also clears the record
 *   mailCalls → { mails: RecordedMail[] }  every send_mail call since setMail
 * and the existing `setSealing { available }`.
 *
 * A mail is recorded as `OutgoingMail::record()` gives it: attachments as { filename, contentType, size, sha256 (lowercase hex) }.
 */
import { createHash } from 'node:crypto'
import { type Backend, bridgeRequest } from './harness'

export interface RecordedAttachment {
  filename: string
  contentType: string
  size: number
  sha256: string
}

export interface RecordedMail {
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
  attachments: RecordedAttachment[]
}

/** The bytes the bridge's PDF renderer answers with in mode 'ok'. */
export const FAKE_PDF = Buffer.from('%PDF-1.4 bridge', 'utf8')
const SEAL_PREFIX = Buffer.from('TESTSEAL', 'utf8')

export function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Hex of what the fake sealing stores for `plain`. */
export function sealedHex(plain: string): string {
  return Buffer.concat([SEAL_PREFIX, Buffer.from(plain, 'utf8')]).toString('hex')
}

/**
 * Install the fakes: PDF rendering works when `pdf` is true
 * (default), every send succeeds unless `error` is set, sealing is on.
 * Clears the recorded messages.
 */
export async function installMailFakes(
  _backend: Backend,
  opts: { pdf?: boolean; error?: string } = {}
): Promise<void> {
  const pdf = opts.pdf ?? true
  const error = opts.error ?? ''
  await bridgeRequest('setHost', { pdf: pdf ? 'ok' : 'load' })
  await bridgeRequest('setMail', { error })
  await bridgeRequest('setSealing', { available: true })
}

/** Turn the fake secure storage on or off (unseal fails while off). */
export async function setMailSealing(_backend: Backend, available: boolean): Promise<void> {
  await bridgeRequest('setSealing', { available })
}

/** Every message handed to the transport since the fakes were installed. */
export async function sentMails(_backend: Backend): Promise<RecordedMail[]> {
  const calls = (await bridgeRequest('mailCalls', {})) as { mails: RecordedMail[] }
  return calls.mails
}
