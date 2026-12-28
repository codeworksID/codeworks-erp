/**
 * IPC channels: built-in email (`mail:`), plan e-invoicing D3/D10/D11.
 * Merged into `ipcChannels` via `./index.ts`.
 */
import { z } from 'zod'
import { EINVOICE_FORMATS, EMAIL_RE, MAIL_DOCUMENT_TYPES } from '../einvoice'
import { issueSchema } from './einvoice'

const moduleError = z.object({ ok: z.literal(false), code: z.string(), message: z.string() })
const ok = <T extends z.ZodRawShape>(shape: T) =>
  z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }), moduleError])
const okEmpty = z.discriminatedUnion('ok', [z.object({ ok: z.literal(true) }), moduleError])

const noCc = /^[^\p{Cc}]*$/u
const text = (max: number) => z.string().min(1).max(max).regex(noCc)
const id = z.string().min(1).max(100)
const format = z.enum(EINVOICE_FORMATS)
const email = z.string().max(254).regex(EMAIL_RE)
const host = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/)
const body = z
  .string()
  .max(10_000)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: D3 forbids C0 controls except tab, LF and CR in mail bodies.
  .regex(/^[^\x00-\x08\x0B\x0C\x0E-\x1F\x7F]*$/)

const mailSettingsInput = z.object({
  enabled: z.boolean(),
  host,
  port: z.number().int().min(1).max(65535),
  security: z.enum(['ssl', 'starttls', 'none']),
  username: text(254).nullable(),
  password: z.string().max(512).optional(),
  fromAddress: email,
  fromName: text(100).nullable(),
  replyTo: email.nullable(),
})

const sendInput = z
  .object({
    documentType: z.enum(MAIL_DOCUMENT_TYPES),
    documentId: id,
    to: z.array(email).min(1).max(10),
    cc: z.array(email).max(10).optional(),
    subject: text(200),
    body,
    html: z.string().min(1).max(2_000_000),
    attachEinvoice: z.boolean().optional(),
    format: format.optional(),
    buyerReference: text(200).optional(),
  })
  .refine((v) => v.to.length + (v.cc?.length ?? 0) <= 10, { message: 'too_many_recipients' })

const mailSettingsSchema = z.object({
  enabled: z.boolean(),
  host: z.string(),
  port: z.number().int(),
  security: z.enum(['ssl', 'starttls', 'none']),
  username: z.string().nullable(),
  passwordStored: z.boolean(),
  fromAddress: z.string(),
  fromName: z.string().nullable(),
  replyTo: z.string().nullable(),
  updatedAt: z.number(),
})

const attachmentSchema = z.object({
  filename: z.string(),
  contentType: z.string(),
  size: z.number(),
  sha256: z.string(),
})

const mailLogSchema = z.object({
  id: z.string(),
  documentType: z.enum(MAIL_DOCUMENT_TYPES),
  documentId: z.string(),
  to: z.array(z.string()),
  cc: z.array(z.string()),
  subject: z.string(),
  attachments: z.array(attachmentSchema),
  status: z.enum(['sent', 'failed']),
  error: z.string().nullable(),
  sentByUserId: z.string(),
  sentByUsername: z.string(),
  createdAt: z.number(),
})

export const mailChannels = {
  'mail:status': {
    channel: 'mail:status',
    description: 'Whether email sending is configured and enabled, and the sender address',
    requestSchema: z.object({}),
    responseSchema: ok({
      configured: z.boolean(),
      enabled: z.boolean(),
      fromAddress: z.string().nullable(),
    }),
  },
  'mail:getSettings': {
    channel: 'mail:getSettings',
    description: 'Saved SMTP settings (the password is never returned)',
    requestSchema: z.object({}),
    responseSchema: ok({ settings: mailSettingsSchema.nullable() }),
  },
  'mail:setSettings': {
    channel: 'mail:setSettings',
    description: 'Save the SMTP server settings and seal a new password on this PC',
    requestSchema: mailSettingsInput,
    responseSchema: ok({ settings: mailSettingsSchema }),
  },
  'mail:test': {
    channel: 'mail:test',
    description: 'Send a test message with the saved SMTP settings',
    requestSchema: z.object({ to: email }),
    responseSchema: okEmpty,
  },
  'mail:send': {
    channel: 'mail:send',
    description: 'Email a document PDF, optionally with its e-invoice file attached',
    requestSchema: sendInput,
    responseSchema: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), log: mailLogSchema }),
      moduleError.extend({
        issues: z.array(issueSchema).optional(),
        logId: z.string().optional(),
      }),
    ]),
  },
  'mail:listLog': {
    channel: 'mail:listLog',
    description: 'Email send log for one document, newest first',
    requestSchema: z.object({ documentType: z.enum(MAIL_DOCUMENT_TYPES), documentId: id }),
    responseSchema: ok({ log: z.array(mailLogSchema) }),
  },
} as const
