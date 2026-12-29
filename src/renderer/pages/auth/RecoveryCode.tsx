/**
 * The recovery code on screen: `SaveRecoveryCode` shows a new one, exactly
 * once, and `ForgotPassword` uses one from the sign-in page.
 */
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { useT } from '@renderer/i18n/LocaleProvider'
import { Field } from '@renderer/pages/shared/Field'
import { Check, Copy } from 'lucide-react'
import { type FormEvent, useRef, useState } from 'react'

const WEAK_PASSWORD_KEYS: Record<string, string> = {
  too_short: 'users.err.passwordTooShort',
  same_as_username: 'users.err.passwordSameAsUsername',
  too_simple: 'users.err.passwordTooSimple',
}

/** The code itself, a copy button, and a tick before moving on. */
export function SaveRecoveryCode({
  code,
  doneLabel,
  onDone,
}: {
  code: string
  doneLabel: string
  onDone: () => void
}) {
  const t = useT()
  const field = useRef<HTMLInputElement>(null)
  const [saved, setSaved] = useState(false)
  const [copied, setCopied] = useState(false)

  const copy = () => {
    // The app refuses the browser clipboard API to every page; copying a
    // selection on a click needs no permission.
    field.current?.select()
    setCopied(document.execCommand('copy'))
  }

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault()
        if (saved) onDone()
      }}
      data-testid="recovery-save"
    >
      <Field label={t('recovery.code')} hint={t('recovery.save.once')}>
        {(p) => (
          <div className="flex gap-2">
            <Input
              {...p}
              ref={field}
              readOnly
              value={code}
              onFocus={(e) => e.target.select()}
              className="h-11 px-2 text-center font-mono text-sm font-semibold"
              data-testid="recovery-code"
            />
            <Button
              type="button"
              variant="outline"
              className="h-11 shrink-0"
              onClick={copy}
              data-testid="recovery-copy"
            >
              {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
              <span aria-live="polite">{copied ? t('recovery.copied') : t('recovery.copy')}</span>
            </Button>
          </div>
        )}
      </Field>
      <label className="flex cursor-pointer items-center gap-2.5 text-sm">
        <input
          type="checkbox"
          className="size-4 accent-primary"
          checked={saved}
          onChange={(e) => setSaved(e.target.checked)}
          data-testid="recovery-saved"
        />
        {t('recovery.save.confirm')}
      </label>
      <Button type="submit" className="h-10" disabled={!saved} data-testid="recovery-done">
        {doneLabel}
      </Button>
    </form>
  )
}

/** Set a new password with the code, then show the code for next time. */
export function ForgotPassword({
  initialUsername,
  onClose,
}: {
  initialUsername: string
  /** Back to the sign-in form, with the username to fill in. */
  onClose: (username: string) => void
}) {
  const t = useT()
  const [username, setUsername] = useState(initialUsername)
  const [code, setCode] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [errors, setErrors] = useState<{ password?: string; confirm?: string; form?: string }>({})
  const [submitting, setSubmitting] = useState(false)
  const [nextCode, setNextCode] = useState<string | null>(null)

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting) return
    if (password !== confirm) {
      setErrors({ confirm: t('users.err.passwordMismatch') })
      return
    }
    setErrors({})
    setSubmitting(true)
    try {
      const res = await window.api.resetWithRecoveryCode({
        username: username.trim(),
        code,
        newPassword: password,
      })
      if (res.ok) {
        setNextCode(res.code)
      } else if (res.reason === 'weak_password') {
        setErrors({
          password: t(WEAK_PASSWORD_KEYS[res.detail ?? ''] ?? 'users.err.passwordTooShort'),
        })
      } else if (res.reason === 'throttled') {
        setErrors({ form: t('auth.throttledSeconds', { seconds: res.retryAfterSeconds ?? 60 }) })
      } else {
        setErrors({ form: t('recovery.err.invalidCode') })
      }
    } catch {
      setErrors({ form: t('errors.plain.unexpected') })
    } finally {
      setSubmitting(false)
    }
  }

  if (nextCode !== null) {
    return (
      <div className="settle" data-testid="recovery-changed">
        <Heading title={t('recovery.changed.title')} desc={t('recovery.changed.desc')} />
        <SaveRecoveryCode
          code={nextCode}
          doneLabel={t('recovery.toLogin')}
          onDone={() => onClose(username.trim())}
        />
      </div>
    )
  }

  return (
    <div className="settle" data-testid="forgot-password">
      <Heading title={t('recovery.title')} desc={t('recovery.desc')} />
      <form onSubmit={onSubmit} className="flex flex-col gap-4">
        <Field label={t('auth.username')}>
          <Input
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            maxLength={64}
            className="h-10"
            autoFocus={initialUsername === ''}
            required
            data-testid="recovery-username"
          />
        </Field>
        <Field label={t('recovery.code')}>
          <Input
            value={code}
            onChange={(e) => setCode(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            maxLength={64}
            placeholder="XXXX-XXXX-XXXX-XXXX-XXXX"
            className="h-10 font-mono"
            autoFocus={initialUsername !== ''}
            required
            data-testid="recovery-code-input"
          />
        </Field>
        <Field
          label={t('users.newPassword')}
          hint={t('users.passwordHint')}
          error={errors.password}
        >
          <Input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password"
            maxLength={256}
            className="h-10"
            required
            data-testid="recovery-password"
          />
        </Field>
        <Field label={t('users.passwordConfirm')} error={errors.confirm}>
          <Input
            type="password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            autoComplete="new-password"
            maxLength={256}
            className="h-10"
            required
            data-testid="recovery-confirm"
          />
        </Field>
        {errors.form && (
          <div
            role="alert"
            className="rounded-lg border border-destructive/30 bg-destructive/10 p-2.5 text-sm text-destructive"
            data-testid="recovery-error"
          >
            {errors.form}
          </div>
        )}
        <div className="mt-1 flex gap-2">
          <Button
            type="button"
            variant="outline"
            className="h-10"
            onClick={() => onClose(username.trim())}
          >
            {t('common.back')}
          </Button>
          <Button
            type="submit"
            className="h-10 flex-1"
            loading={submitting}
            data-testid="recovery-submit"
          >
            {t('recovery.submit')}
          </Button>
        </div>
      </form>
      <p className="mt-6 text-sm text-muted-foreground">{t('recovery.noCode')}</p>
    </div>
  )
}

function Heading({ title, desc }: { title: string; desc: string }) {
  return (
    <header className="mb-7 flex flex-col gap-2">
      <h1 className="text-balance text-2xl font-semibold leading-tight tracking-tight">{title}</h1>
      <p className="text-pretty text-sm text-muted-foreground">{desc}</p>
    </header>
  )
}
