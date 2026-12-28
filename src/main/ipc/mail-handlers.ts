/**
 * Handlers for built-in email (`mail:`): settings, the test message, sending
 * documents and the send log (plan e-invoicing, D10 and D11).
 *
 * Async and self-enveloping (see offsite-handler.ts).
 */
import type { MailDocumentType } from '../../shared/einvoice'
import { EinvoiceConfigError } from '../einvoice/config'
import { listMailLog, type MailSendInput, sendDocument } from '../mail/send'
import {
  getMailSettings,
  getMailStatus,
  MailError,
  type MailSettingsInput,
  saveMailSettings,
  sendTestMail,
} from '../mail/settings'

type Envelope<T> = ({ ok: true } & T) | { ok: false; code: string; message: string }

async function run<T>(fn: () => Promise<T> | T): Promise<Envelope<T>> {
  try {
    return { ok: true, ...(await fn()) }
  } catch (err) {
    if (err instanceof MailError || err instanceof EinvoiceConfigError) {
      return { ok: false, code: err.code, message: err.message }
    }
    console.error('[mail] handler failed', err)
    return {
      ok: false,
      code: 'MAIL_FAILED',
      message: err instanceof Error ? err.message : String(err),
    }
  }
}

export const mailHandlers = {
  'mail:status': () => run(async () => getMailStatus()),
  'mail:getSettings': () => run(async () => ({ settings: getMailSettings() })),
  'mail:setSettings': (req: MailSettingsInput) =>
    run(async () => ({ settings: saveMailSettings(req) })),
  'mail:test': (req: { to: string }) =>
    run(async () => {
      await sendTestMail(req.to)
      return {}
    }),
  // A refusal with issues or a log id replaces the envelope's own `ok`.
  'mail:send': (req: MailSendInput) => run(() => sendDocument(req)),
  'mail:listLog': (req: { documentType: MailDocumentType; documentId: string }) =>
    run(() => ({ log: listMailLog(req.documentType, req.documentId) })),
} as const
