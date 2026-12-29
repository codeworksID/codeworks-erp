/**
 * The signed-in administrator's recovery code on the Users page: whether
 * there is one, and a dialog that makes a new one.
 */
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
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { SaveRecoveryCode } from '@renderer/pages/auth/RecoveryCode'
import { Field } from '@renderer/pages/shared/Field'
import { KeyRound } from 'lucide-react'
import { useEffect, useState } from 'react'

export function RecoveryCodeCard() {
  const t = useT()
  const format = useFormatters()
  /** undefined until loaded; null when there is no code. */
  const [createdAt, setCreatedAt] = useState<number | null>()
  const [open, setOpen] = useState(false)
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [code, setCode] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const res = await window.api.getRecoveryStatus({})
      if (!cancelled && res?.ok) setCreatedAt(res.createdAt)
    })().catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  const show = (next: boolean) => {
    setOpen(next)
    setPassword('')
    setError(null)
    setCode(null)
  }

  const create = async () => {
    setSaving(true)
    setError(null)
    try {
      const res = await window.api.createRecoveryCode({ password })
      if (res.ok) {
        setCode(res.code)
        setCreatedAt(res.createdAt)
      } else if (res.reason === 'throttled') {
        setError(t('auth.throttledSeconds', { seconds: res.retryAfterSeconds ?? 60 }))
      } else {
        setError(t('recovery.err.invalidPassword'))
      }
    } catch {
      setError(t('errors.plain.unexpected'))
    } finally {
      setSaving(false)
    }
  }

  if (createdAt === undefined) return null
  const action = createdAt === null ? t('recovery.card.create') : t('recovery.card.replace')

  return (
    <div
      className="flex items-start justify-between gap-4 rounded-lg border bg-card px-4 py-3"
      data-testid="recovery-card"
    >
      <div className="min-w-0 space-y-0.5">
        <p className="flex items-center gap-2 text-sm font-medium">
          <KeyRound className="h-4 w-4 text-primary" aria-hidden />
          {t('recovery.card.title')}
        </p>
        <p className="text-xs text-muted-foreground">{t('recovery.card.desc')}</p>
        <p
          className={
            createdAt === null
              ? 'text-xs font-medium text-amber-700 dark:text-amber-400'
              : 'text-xs font-medium'
          }
          data-testid="recovery-status"
        >
          {createdAt === null
            ? t('recovery.card.none')
            : t('recovery.card.created', { date: format.date(createdAt) })}
        </p>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="shrink-0"
        onClick={() => show(true)}
        data-testid="recovery-create"
      >
        {action}
      </Button>
      <Dialog open={open} onOpenChange={show}>
        <DialogContent
          className="sm:max-w-md"
          // A stray click outside must not throw away a code shown only once.
          onInteractOutside={(e) => code !== null && e.preventDefault()}
          data-testid="recovery-dialog"
        >
          <DialogHeader>
            <DialogTitle>{code === null ? action : t('recovery.save.title')}</DialogTitle>
            <DialogDescription>
              {code === null ? t('recovery.dialog.desc') : t('recovery.save.desc')}
            </DialogDescription>
          </DialogHeader>
          {code !== null ? (
            <SaveRecoveryCode
              code={code}
              doneLabel={t('common.close')}
              onDone={() => show(false)}
            />
          ) : (
            <form
              className="flex flex-col gap-3"
              onSubmit={(e) => {
                e.preventDefault()
                void create()
              }}
            >
              <Field label={t('recovery.currentPassword')} error={error}>
                <Input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="current-password"
                  maxLength={256}
                  required
                  autoFocus
                  data-testid="recovery-current-password"
                />
              </Field>
              <DialogFooter className="gap-2">
                <Button type="button" variant="outline" onClick={() => show(false)}>
                  {t('common.cancel')}
                </Button>
                <Button type="submit" loading={saving} data-testid="recovery-create-submit">
                  {action}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
