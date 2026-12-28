/**
 * SendEmailDialog — email a document as PDF, optionally with its e-invoice
 * file. Sending can take up to 30 seconds; every attempt that reached the
 * PDF or the mail server is in the document's email history.
 */

import { einvoiceRefusal, FormatSelect } from '@renderer/components/einvoice/einvoiceUi'
import { type EinvoiceIssue, IssueList } from '@renderer/components/einvoice/IssueList'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { plainError } from '@renderer/lib/plainError'
import { Field } from '@renderer/pages/shared/Field'
import { type EinvoiceFormat, EMAIL_RE, type MailDocumentType } from '@shared/einvoice'
import { LoaderCircle, Mail, X } from 'lucide-react'
import { type FormEvent, useEffect, useState } from 'react'
import { MAIL_LOGGED_EVENT, mailRefusal } from './mailUi'

export interface MailTarget {
  documentType: MailDocumentType
  documentId: string
  documentNumber: string
  defaultTo: string | null | undefined
  /** Posted invoices and credit notes can carry their e-invoice file. */
  canAttachEinvoice?: boolean | undefined
}

export interface SendEmailDialogProps extends MailTarget {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The printable document. */
  getHtml: () => string | Promise<string>
}

const MAX_RECIPIENTS = 10

/** Split typed text into addresses. */
export const splitAddresses = (text: string): string[] => text.split(/[\s,;]+/).filter(Boolean)

const isAddress = (value: string) => value.length <= 254 && EMAIL_RE.test(value)

function AddressField({
  label,
  required,
  addresses,
  text,
  error,
  onChange,
  testId,
}: {
  label: string
  required?: boolean
  addresses: string[]
  text: string
  error: string | undefined
  onChange: (addresses: string[], text: string) => void
  testId: string
}) {
  const t = useT()
  // Not on blur: the new chip can move the form under the pointer, and the click
  // that left the field would miss its button. Sending includes typed text anyway.
  const commit = () => {
    const typed = splitAddresses(text)
    const good = typed.filter(isAddress)
    onChange([...new Set([...addresses, ...good])], typed.filter((a) => !isAddress(a)).join(', '))
  }
  return (
    <Field label={label} required={required} error={error}>
      {(p) => (
        <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-input px-2 py-1.5 focus-within:ring-2 focus-within:ring-ring">
          {addresses.map((address) => (
            <span
              key={address}
              className="inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 text-sm"
              data-testid={`${testId}-chip`}
            >
              {address}
              <button
                type="button"
                className="text-muted-foreground hover:text-foreground"
                aria-label={t('mail.send.removeAddress', { address })}
                onClick={() =>
                  onChange(
                    addresses.filter((a) => a !== address),
                    text
                  )
                }
              >
                <X className="h-3 w-3" aria-hidden />
              </button>
            </span>
          ))}
          <input
            {...p}
            type="text"
            inputMode="email"
            className="min-w-40 flex-1 bg-transparent text-sm outline-none"
            value={text}
            onChange={(e) => onChange(addresses, e.target.value)}
            onKeyDown={(e) => {
              if ((e.key === 'Enter' || e.key === ',' || e.key === ';') && text.trim()) {
                e.preventDefault()
                commit()
              }
            }}
            data-testid={testId}
          />
        </div>
      )}
    </Field>
  )
}

interface Draft {
  to: string[]
  toText: string
  cc: string[]
  ccText: string
  subject: string
  body: string
  attach: boolean
  format: EinvoiceFormat
}

export function SendEmailDialog({
  open,
  onOpenChange,
  documentType,
  documentId,
  documentNumber,
  defaultTo,
  canAttachEinvoice = false,
  getHtml,
}: SendEmailDialogProps) {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const [draft, setDraft] = useState<Draft | null>(null)
  const [errors, setErrors] = useState<{ to?: string; cc?: string; subject?: string }>({})
  const [failure, setFailure] = useState<string | null>(null)
  const [issues, setIssues] = useState<EinvoiceIssue[]>([])
  const [sending, setSending] = useState(false)
  const set = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d))

  // Seeded once per opening: the recipient and texts stay as typed after that.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reseeding while open would lose the draft
  useEffect(() => {
    if (!open) return
    let cancelled = false
    setDraft(null)
    setErrors({})
    setFailure(null)
    setIssues([])
    void (async () => {
      const [company, config] = await Promise.all([
        window.api.getCompanyProfile({}).then(
          (res) => res.profile.name,
          () => ''
        ),
        canAttachEinvoice
          ? window.api.call('einvoice:getConfig', {}).then(
              (res) => (res.ok ? res.config.defaultFormat : null),
              () => null
            )
          : null,
      ])
      if (cancelled) return
      const typed = splitAddresses(defaultTo ?? '')
      setDraft({
        to: typed.filter(isAddress),
        toText: typed.filter((a) => !isAddress(a)).join(', '),
        cc: [],
        ccText: '',
        subject: t(`mail.compose.subject.${documentType}`, { number: documentNumber, company })
          .trim()
          .slice(0, 200),
        body: t('mail.compose.body', { number: documentNumber, company }).trim(),
        attach: false,
        format: config ?? 'peppol-bis-3',
      })
    })()
    return () => {
      cancelled = true
    }
  }, [open])

  const send = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    event.stopPropagation()
    if (!draft || sending) return
    const to = [...new Set([...draft.to, ...splitAddresses(draft.toText)])]
    const cc = [...new Set([...draft.cc, ...splitAddresses(draft.ccText)])]
    const next: typeof errors = {}
    if (to.length === 0) next.to = t('mail.send.toRequired')
    else if (!to.every(isAddress)) next.to = t('mail.send.addressInvalid')
    else if (to.length + cc.length > MAX_RECIPIENTS) next.to = t('mail.send.tooMany')
    if (!cc.every(isAddress)) next.cc = t('mail.send.addressInvalid')
    if (!draft.subject.trim()) next.subject = t('mail.send.subjectRequired')
    setErrors(next)
    setFailure(null)
    setIssues([])
    if (Object.keys(next).length > 0) return

    setSending(true)
    try {
      const res = await window.api.call('mail:send', {
        documentType,
        documentId,
        to,
        cc,
        subject: draft.subject.trim(),
        body: draft.body,
        html: await getHtml(),
        ...(canAttachEinvoice && draft.attach
          ? { attachEinvoice: true, format: draft.format }
          : {}),
      })
      if (res.ok || ('logId' in res && res.logId))
        window.dispatchEvent(new Event(MAIL_LOGGED_EVENT))
      if (res.ok) {
        toast?.({ title: t('mail.send.sent'), description: to.join(', ') })
        onOpenChange(false)
        return
      }
      if ('issues' in res && res.issues) setIssues(res.issues)
      setFailure(res.code.startsWith('EINVOICE_') ? einvoiceRefusal(t, res) : mailRefusal(t, res))
    } catch (err) {
      setFailure(plainError(err))
    } finally {
      setSending(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !sending && onOpenChange(next)}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-xl"
        data-testid="send-email-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('mail.send.title', { number: documentNumber })}</DialogTitle>
          <DialogDescription>{t('mail.send.desc')}</DialogDescription>
        </DialogHeader>
        {draft && (
          <form className="flex flex-col gap-3" noValidate onSubmit={(e) => void send(e)}>
            <AddressField
              label={t('mail.send.to')}
              required
              addresses={draft.to}
              text={draft.toText}
              error={errors.to}
              onChange={(to, toText) => set({ to, toText })}
              testId="send-email-to"
            />
            <AddressField
              label={t('mail.send.cc')}
              addresses={draft.cc}
              text={draft.ccText}
              error={errors.cc}
              onChange={(cc, ccText) => set({ cc, ccText })}
              testId="send-email-cc"
            />
            <Field label={t('mail.send.subject')} required error={errors.subject}>
              <Input
                value={draft.subject}
                maxLength={200}
                onChange={(e) => set({ subject: e.target.value })}
                data-testid="send-email-subject"
              />
            </Field>
            <Field label={t('mail.send.body')}>
              <textarea
                value={draft.body}
                maxLength={10_000}
                rows={7}
                onChange={(e) => set({ body: e.target.value })}
                className="w-full rounded-md border border-input bg-card px-3 py-2 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="send-email-body"
              />
            </Field>
            {canAttachEinvoice && (
              <div className="flex flex-col gap-2">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="h-4 w-4 accent-primary"
                    checked={draft.attach}
                    onChange={(e) => set({ attach: e.target.checked })}
                    data-testid="send-email-attach"
                  />
                  {t('mail.send.attachEinvoice')}
                </label>
                {draft.attach && (
                  <Field label={t('einvoice.field.format')}>
                    {(p) => (
                      <FormatSelect
                        id={p.id}
                        value={draft.format}
                        onChange={(format) => set({ format })}
                        testId="send-email-format"
                      />
                    )}
                  </Field>
                )}
              </div>
            )}
            {failure && (
              <p
                role="alert"
                className="break-words rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
                data-testid="send-email-error"
              >
                {failure}
              </p>
            )}
            <IssueList issues={issues} />
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={sending}
                onClick={() => onOpenChange(false)}
              >
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={sending} data-testid="send-email-submit">
                {sending ? (
                  <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden />
                ) : (
                  <Mail className="h-4 w-4" aria-hidden />
                )}
                {t(sending ? 'mail.send.sending' : 'mail.send.submit')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
