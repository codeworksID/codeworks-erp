/**
 * EmailButton — opens SendEmailDialog for one document. Disabled with an
 * explanation until an administrator has set up and switched on email.
 */
import { Button } from '@renderer/components/ui/button'
import { useT } from '@renderer/i18n/LocaleProvider'
import { cn } from '@renderer/lib/utils'
import { Mail } from 'lucide-react'
import { useState } from 'react'
import { useMailReadiness } from './mailUi'
import { type MailTarget, SendEmailDialog } from './SendEmailDialog'

export function EmailButton({
  target,
  getHtml,
  disabled,
  className,
}: {
  target: MailTarget
  getHtml: () => string | Promise<string>
  disabled?: boolean | undefined
  className?: string | undefined
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const readiness = useMailReadiness()
  const hint =
    readiness === 'off' || readiness === 'unset' ? t(`mail.button.${readiness}`) : undefined
  return (
    <>
      {/* A disabled button shows no tooltip of its own. */}
      <span title={hint}>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={cn('gap-1.5', className)}
          disabled={disabled || readiness !== 'ready'}
          onClick={() => setOpen(true)}
          data-testid="email-document"
        >
          <Mail className="h-4 w-4" aria-hidden />
          {t('mail.button.label')}
          {hint && <span className="sr-only">{hint}</span>}
        </Button>
      </span>
      <SendEmailDialog {...target} open={open} onOpenChange={setOpen} getHtml={getHtml} />
    </>
  )
}
