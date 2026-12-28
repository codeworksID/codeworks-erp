/**
 * Production SMTP transport (plan e-invoicing, D12).
 *
 * `smtpOptions` and `messageOptions` are pure mappings from the seam's
 * `OutgoingMail`; `createSmtpTransport` wires them to nodemailer behind
 * the same 30-second total deadline the UI promises.
 */
import nodemailer from 'nodemailer'
import type { MailTransport, OutgoingMail } from './transport'

const TIMEOUT_MS = 30_000
const TIMEOUT_MESSAGE = 'timeout: the mail server did not finish within 30 s'

export function smtpOptions(mail: OutgoingMail) {
  return {
    host: mail.host,
    port: mail.port,
    secure: mail.security === 'ssl',
    requireTLS: mail.security === 'starttls',
    ignoreTLS: mail.security === 'none',
    auth: mail.username ? { user: mail.username, pass: mail.password ?? '' } : undefined,
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS,
  }
}

export function messageOptions(mail: OutgoingMail) {
  return {
    from: mail.fromName ? { name: mail.fromName, address: mail.fromAddress } : mail.fromAddress,
    to: mail.to,
    cc: mail.cc,
    replyTo: mail.replyTo ?? undefined,
    subject: mail.subject,
    text: mail.text,
    attachments: mail.attachments.map((attachment) => ({
      filename: attachment.filename,
      content: attachment.content,
      contentType: attachment.contentType,
    })),
  }
}

export function createSmtpTransport(
  factory: typeof nodemailer.createTransport = nodemailer.createTransport
): MailTransport {
  return async (mail) => {
    const transport = factory(smtpOptions(mail))
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        transport.close()
        reject(new Error(TIMEOUT_MESSAGE))
      }, TIMEOUT_MS)
    })
    try {
      await Promise.race([transport.sendMail(messageOptions(mail)), timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
