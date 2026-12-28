/**
 * MailLogList — "Email history" of one document: when, to whom, by whom and
 * whether it was sent. Hidden until there is something to show.
 */
import { Badge } from '@renderer/components/ui/badge'
import { Card } from '@renderer/components/ui/card'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import type { MailDocumentType } from '@shared/einvoice'
import type { ChannelTypes } from '@shared/ipc'
import { Mail } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { MAIL_LOGGED_EVENT, mailRefusal } from './mailUi'

type MailLog = Extract<ChannelTypes<'mail:listLog'>['response'], { ok: true }>['log'][number]

/** `mail_send_failed: …` as stored in the log → the refusal it came from. */
function failureText(t: ReturnType<typeof useT>, error: string): string {
  const code = error === 'mail_pdf_failed' ? 'MAIL_PDF_FAILED' : 'MAIL_SEND_FAILED'
  return mailRefusal(t, { code, message: error })
}

export function MailLogList({
  documentType,
  documentId,
}: {
  documentType: MailDocumentType
  documentId: string
}) {
  const t = useT()
  const f = useFormatters()
  const [log, setLog] = useState<MailLog[]>([])

  const load = useCallback(async () => {
    try {
      const res = await window.api.call('mail:listLog', { documentType, documentId })
      if (res?.ok) setLog(res.log)
    } catch {
      // The history is extra information; the document itself still works.
    }
  }, [documentType, documentId])

  useEffect(() => {
    void load()
    const reload = () => void load()
    window.addEventListener(MAIL_LOGGED_EVENT, reload)
    return () => window.removeEventListener(MAIL_LOGGED_EVENT, reload)
  }, [load])

  if (!Array.isArray(log) || log.length === 0) return null
  return (
    <Card className="p-4" data-testid="mail-log">
      <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold">
        <Mail className="h-4 w-4 text-muted-foreground" aria-hidden />
        {t('mail.log.title')}
      </h3>
      <ul className="divide-y text-sm">
        {log.map((row) => (
          <li key={row.id} className="py-2 first:pt-0 last:pb-0" data-testid="mail-log-row">
            <div className="flex items-start justify-between gap-2">
              <span className="min-w-0 break-words font-medium">{row.subject}</span>
              <Badge variant={row.status === 'sent' ? 'success' : 'destructive'}>
                {t(`mail.log.${row.status}`)}
              </Badge>
            </div>
            <p className="break-words text-xs text-muted-foreground">
              {[...row.to, ...row.cc].join(', ')}
            </p>
            <p className="text-xs text-muted-foreground">
              {f.dateTime(row.createdAt)} · {row.sentByUsername}
            </p>
            {row.error && (
              <p className="mt-1 break-words text-xs text-destructive">
                {failureText(t, row.error)}
              </p>
            )}
          </li>
        ))}
      </ul>
    </Card>
  )
}
