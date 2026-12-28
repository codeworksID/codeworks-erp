/**
 * Parity kit — the shell seams email goes through (plan e-invoicing, D7).
 * No network, no SMTP server, no PDF renderer: every outgoing message is
 * recorded instead of sent.
 *
 * TypeScript side: the module `src/main/mail/transport.ts` exports three
 * injection points, installed here:
 *   setMailTransport(fn | null)      fn(mail: OutgoingMail) => Promise<void>
 *   setMailPdfRenderer(fn | null)    fn(html: string) => Promise<Buffer>
 *   setMailSafeStorage(s | undefined) Electron-safeStorage-like sealing
 * The fake transport records the message, then throws `Error(<error>)`
 * when an error is set. The fake PDF renderer returns the bridge's bytes
 * `%PDF-1.4 bridge`. The fake sealing prefixes `TESTSEAL`, as the bridge.
 * The module is imported by a computed path so this file compiles before
 * it exists.
 *
 * Rust side: `setHost { pdf: 'ok' | 'load' }` (existing) picks the PDF
 * answer; two new bridge ops:
 *   setMail   { error: string }  ('' = accept) — also clears the record
 *   mailCalls → { mails: RecordedMail[] }  every send_mail call since setMail
 * and the existing `setSealing { available }`.
 *
 * Both sides record the same shape (`OutgoingMail::record()` in Rust):
 * attachments as { filename, contentType, size, sha256 (lowercase hex) }.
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

interface OutgoingMail extends Omit<RecordedMail, 'attachments'> {
  attachments: Array<{ filename: string; contentType: string; content: Buffer }>
}

interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(sealed: Buffer): string
}

interface MailSeams {
  setMailTransport(fn: ((mail: OutgoingMail) => Promise<void>) | null): void
  setMailPdfRenderer(fn: ((html: string) => Promise<Buffer>) | null): void
  setMailSafeStorage(s: SafeStorageLike | undefined): void
}

/** The bytes the bridge's PDF renderer answers with in mode 'ok'. */
export const FAKE_PDF = Buffer.from('%PDF-1.4 bridge', 'utf8')
const SEAL_PREFIX = Buffer.from('TESTSEAL', 'utf8')

const tsState = { mails: [] as RecordedMail[], error: '', sealing: true }

export function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Hex of what the fake sealing stores for `plain` (both backends). */
export function sealedHex(plain: string): string {
  return Buffer.concat([SEAL_PREFIX, Buffer.from(plain, 'utf8')]).toString('hex')
}

async function seams(): Promise<MailSeams> {
  const path = '../../src/main/mail/transport'
  return (await import(/* @vite-ignore */ path)) as MailSeams
}

const FAKE_SAFE_STORAGE: SafeStorageLike = {
  isEncryptionAvailable: () => tsState.sealing,
  encryptString: (plain) => Buffer.concat([SEAL_PREFIX, Buffer.from(plain, 'utf8')]),
  decryptString: (sealed) => {
    if (!tsState.sealing || !sealed.subarray(0, SEAL_PREFIX.length).equals(SEAL_PREFIX)) {
      throw new Error('not sealed by this PC')
    }
    return sealed.subarray(SEAL_PREFIX.length).toString('utf8')
  },
}

/**
 * Install the fakes for `backend`: PDF rendering works when `pdf` is true
 * (default), every send succeeds unless `error` is set, sealing is on.
 * Clears the recorded messages.
 */
export async function installMailFakes(
  backend: Backend,
  opts: { pdf?: boolean; error?: string } = {}
): Promise<void> {
  const pdf = opts.pdf ?? true
  const error = opts.error ?? ''
  if (backend.name === 'rust') {
    await bridgeRequest('setHost', { pdf: pdf ? 'ok' : 'load' })
    await bridgeRequest('setMail', { error })
    await bridgeRequest('setSealing', { available: true })
    return
  }
  tsState.mails = []
  tsState.error = error
  tsState.sealing = true
  const m = await seams()
  m.setMailSafeStorage(FAKE_SAFE_STORAGE)
  m.setMailPdfRenderer(pdf ? async () => Buffer.from(FAKE_PDF) : null)
  m.setMailTransport(async (mail) => {
    tsState.mails.push({
      host: mail.host,
      port: mail.port,
      security: mail.security,
      username: mail.username,
      password: mail.password,
      fromAddress: mail.fromAddress,
      fromName: mail.fromName,
      replyTo: mail.replyTo,
      to: [...mail.to],
      cc: [...mail.cc],
      subject: mail.subject,
      text: mail.text,
      attachments: mail.attachments.map((a) => ({
        filename: a.filename,
        contentType: a.contentType,
        size: a.content.length,
        sha256: sha256(a.content),
      })),
    })
    if (tsState.error !== '') throw new Error(tsState.error)
  })
}

/** Turn the fake secure storage on or off (unseal fails while off). */
export async function setMailSealing(backend: Backend, available: boolean): Promise<void> {
  if (backend.name === 'rust') {
    await bridgeRequest('setSealing', { available })
    return
  }
  tsState.sealing = available
}

/** Every message handed to the transport since the fakes were installed. */
export async function sentMails(backend: Backend): Promise<RecordedMail[]> {
  if (backend.name === 'rust') {
    const calls = (await bridgeRequest('mailCalls', {})) as { mails: RecordedMail[] }
    return calls.mails
  }
  return tsState.mails.map((m) => ({ ...m }))
}

/** TypeScript only: remove every fake (seams back to null). No-op for rust. */
export async function resetMailFakes(backend: Backend): Promise<void> {
  if (backend.name === 'rust') return
  tsState.mails = []
  tsState.error = ''
  tsState.sealing = true
  const m = await seams()
  m.setMailTransport(null)
  m.setMailPdfRenderer(null)
  m.setMailSafeStorage(undefined)
}
