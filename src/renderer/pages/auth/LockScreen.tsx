/**
 * LockScreen — executive full-screen security overlay with Blue & White styling.
 */
import { useAuth } from '@renderer/auth/AuthContext'
import { Button } from '@renderer/components/ui/button'
import { Card, CardContent, CardHeader } from '@renderer/components/ui/card'
import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import { useT } from '@renderer/i18n/LocaleProvider'
import { Lock, LogOut, ShieldAlert } from 'lucide-react'
import { type FormEvent, useState } from 'react'

export function LockScreen() {
  const t = useT()
  const { user, unlock, logout } = useAuth()
  const [password, setPassword] = useState('')
  const [error, setError] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting) return
    setError(false)
    setSubmitting(true)
    try {
      const ok = await unlock(password)
      if (ok) {
        setPassword('')
      } else {
        setError(true)
      }
    } finally {
      setSubmitting(false)
    }
  }

  const displayName = user?.username ?? ''
  const initials = displayName.slice(0, 2).toUpperCase() || 'ER'

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-md p-6 antialiased"
      data-testid="lock-screen"
    >
      <Card className="w-full max-w-sm border-border/80 bg-card/95 shadow-2xl rounded-2xl overflow-hidden">
        <CardHeader className="flex flex-col items-center text-center pb-2 pt-6">
          <div className="relative mb-3 flex size-14 items-center justify-center rounded-full bg-blue-100 dark:bg-blue-950/80 text-primary border-2 border-blue-500/20 shadow-md">
            <span className="text-base font-bold">{initials}</span>
            <div className="absolute -bottom-1 -right-1 flex size-5 items-center justify-center rounded-full bg-primary text-white">
              <Lock className="size-3" />
            </div>
          </div>
          <h1
            className="text-lg font-semibold tracking-tight text-foreground"
            data-testid="lock-title"
          >
            {t('auth.lockTitle')}
          </h1>
          <p className="text-xs text-muted-foreground mt-1">
            {t('auth.lockHint', { username: displayName })}
          </p>
        </CardHeader>

        <CardContent className="p-6 pt-2">
          <form onSubmit={onSubmit} className="flex flex-col gap-3.5">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="lock-password" className="text-xs font-semibold">
                {t('auth.password')}
              </Label>
              <div className="relative flex items-center">
                <Lock className="absolute left-3 size-4 text-muted-foreground pointer-events-none" />
                <Input
                  id="lock-password"
                  data-testid="lock-password"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={t('auth.lockPlaceholder')}
                  className="pl-9 h-10 text-sm rounded-lg"
                  autoFocus
                />
              </div>
            </div>

            {error && (
              <div
                role="alert"
                className="flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-2 text-xs text-destructive font-medium"
                data-testid="lock-error"
              >
                <ShieldAlert className="size-3.5 shrink-0" />
                <span>{t('auth.invalidCredentials')}</span>
              </div>
            )}

            <div className="flex items-center gap-2 pt-1">
              <Button
                type="submit"
                data-testid="lock-unlock"
                disabled={submitting}
                className="flex-1 h-9 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-semibold"
              >
                {t('auth.unlock')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="lock-logout"
                onClick={() => void logout()}
                className="h-9 px-3 text-muted-foreground hover:text-destructive hover:border-destructive/40"
              >
                <LogOut className="size-3.5" />
                <span className="sr-only sm:not-sr-only text-xs">{t('nav.logout')}</span>
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
