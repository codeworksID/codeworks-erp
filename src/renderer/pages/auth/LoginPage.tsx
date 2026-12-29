/**
 * LoginPage — sign-in screen (Indonesian-first copy, truthful feature list).
 *
 * On mount it asks main whether first-run setup is pending
 * (`auth:needsSetup`); while no user exists it renders the SetupPage
 * (create the first administrator) instead of the login form.
 */

import { useAuth } from '@renderer/auth/AuthContext'
import { Button } from '@renderer/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@renderer/components/ui/card'
import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useRoute } from '@renderer/router'
import { BookOpen, Boxes, Database, Eye, EyeOff, Lock, User } from 'lucide-react'
import { type CSSProperties, type FormEvent, useEffect, useState } from 'react'
import { AuthLayout } from './AuthLayout'
import { ForgotPassword } from './RecoveryCode'
import { SetupPage } from './SetupPage'

/**
 * Vite dev/test build flag (the renderer tsconfig lacks `vite/client`
 * types, hence the cast). False in packaged production bundles.
 */
const IS_DEV_BUILD = (import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV === true

/** Feature highlights — only claims the product actually delivers. */
const LOGIN_FEATURES = [
  { icon: Database, key: 'local' },
  { icon: BookOpen, key: 'books' },
  { icon: Boxes, key: 'stock' },
] as const

export function LoginPage() {
  const t = useT()
  const { login } = useAuth()
  const { navigate } = useRoute()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState<'invalid_credentials' | null>(null)
  const [needsSetup, setNeedsSetup] = useState(false)
  const [forgot, setForgot] = useState(false)

  // First-run: no users yet → show the setup screen instead of the form.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await window.api.needsSetup({})
        if (!cancelled && res.ok) setNeedsSetup(res.needsSetup)
      } catch {
        // Older main / tests without the channel: stay on the login form.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])
  const [retryAfter, setRetryAfter] = useState<number | null>(null)
  const [submitting, setSubmitting] = useState(false)

  // Throttle countdown
  useEffect(() => {
    if (retryAfter === null) return
    if (retryAfter <= 0) {
      setRetryAfter(null)
      return
    }
    const timer = window.setInterval(() => {
      setRetryAfter((prev) => (prev === null || prev <= 1 ? null : prev - 1))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [retryAfter])

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting) return
    setError(null)
    setRetryAfter(null)
    setSubmitting(true)
    try {
      const result = await login(username, password)
      if (result.ok) {
        setPassword('')
        navigate('dashboard')
      } else if (result.reason === 'throttled') {
        setRetryAfter(result.retryAfterSeconds ?? 60)
      } else {
        setError('invalid_credentials')
      }
    } catch (err) {
      console.error('Login error:', err)
      setError('invalid_credentials')
    } finally {
      setSubmitting(false)
    }
  }

  const fillCredentials = (u: string, p: string) => {
    setUsername(u)
    setPassword(p)
    setError(null)
  }

  if (needsSetup) {
    return <SetupPage />
  }

  return (
    <AuthLayout
      aside={
        <>
          <h1
            className="settle text-balance text-2xl font-semibold leading-snug tracking-tight xl:text-3xl xl:leading-snug"
            style={{ '--i': 2 } as CSSProperties}
          >
            {t('login.intro')}
          </h1>
          <ul className="mt-8 divide-y divide-white/15" data-testid="login-features">
            {LOGIN_FEATURES.map(({ icon: Icon, key }, i) => (
              <li
                key={key}
                className="settle flex items-start gap-3.5 py-4"
                style={{ '--i': i + 4 } as CSSProperties}
              >
                <Icon className="mt-0.5 size-5 shrink-0 text-white/80" aria-hidden />
                <div className="text-sm">
                  <span className="block font-medium">{t(`login.feature.${key}.title`)}</span>
                  <span className="text-white/75">{t(`login.feature.${key}.body`)}</span>
                </div>
              </li>
            ))}
          </ul>
        </>
      }
    >
      {forgot ? (
        <ForgotPassword
          initialUsername={username}
          onClose={(name) => {
            setUsername(name)
            setPassword('')
            setError(null)
            setRetryAfter(null)
            setForgot(false)
          }}
        />
      ) : (
        <Card className="settle border-0 bg-transparent shadow-none" data-testid="login-page">
          <CardHeader className="gap-2 p-0 pb-7">
            <CardTitle className="text-2xl tracking-tight">{t('login.title')}</CardTitle>
            <CardDescription className="text-sm">{t('login.subtitle')}</CardDescription>
          </CardHeader>

          <CardContent className="space-y-6 p-0">
            {/* Quick-fill Demo Badges — dev builds only (seeded dev accounts). */}
            {IS_DEV_BUILD && (
              <div className="rounded-lg border border-blue-200/60 dark:border-blue-900/60 bg-blue-50/50 dark:bg-blue-950/30 p-2.5">
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-[0.6875rem] font-semibold text-primary">
                    {t('login.devAccounts')}
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => fillCredentials('admin', 'admin')}
                    className="flex items-center gap-1 rounded bg-white dark:bg-slate-900 px-2 py-1 text-[0.6875rem] font-medium text-foreground border border-border/80 hover:border-primary/50 hover:text-primary transition-colors shadow-2xs"
                  >
                    <User className="size-3 text-blue-600" />
                    <span>
                      {t('login.devAdmin')} <strong className="font-mono">admin</strong>
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => fillCredentials('user', 'user')}
                    className="flex items-center gap-1 rounded bg-white dark:bg-slate-900 px-2 py-1 text-[0.6875rem] font-medium text-foreground border border-border/80 hover:border-primary/50 hover:text-primary transition-colors shadow-2xs"
                  >
                    <User className="size-3 text-slate-500" />
                    <span>
                      {t('login.devStaff')} <strong className="font-mono">user</strong>
                    </span>
                  </button>
                </div>
              </div>
            )}

            <form onSubmit={onSubmit} className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="login-username" className="text-sm font-medium">
                  {t('auth.username')}
                </Label>
                <div className="relative flex items-center">
                  <User className="absolute left-3 size-4 text-muted-foreground pointer-events-none" />
                  <Input
                    id="login-username"
                    data-testid="login-username"
                    autoComplete="username"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder={t('login.usernamePlaceholder')}
                    className="pl-9 h-10 text-sm rounded-lg"
                    required
                  />
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="login-password" className="text-sm font-medium">
                  {t('auth.password')}
                </Label>
                <div className="relative flex items-center">
                  <Lock className="absolute left-3 size-4 text-muted-foreground pointer-events-none" />
                  <Input
                    id="login-password"
                    data-testid="login-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={t('login.passwordPlaceholder')}
                    className="pl-9 pr-10 h-10 text-sm rounded-lg"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 text-muted-foreground hover:text-foreground transition-colors"
                    tabIndex={-1}
                    aria-label={showPassword ? t('auth.hidePassword') : t('auth.showPassword')}
                  >
                    {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                  </button>
                </div>
              </div>

              {error === 'invalid_credentials' && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 p-2.5 text-xs text-destructive font-medium"
                  data-testid="login-error"
                >
                  <span>{t('auth.invalidCredentials')}</span>
                </div>
              )}

              {retryAfter !== null && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 p-2.5 text-xs text-destructive font-medium"
                  data-testid="login-throttled"
                >
                  <span>{t('auth.throttledSeconds', { seconds: retryAfter })}</span>
                </div>
              )}

              <Button
                type="submit"
                data-testid="login-submit"
                loading={submitting}
                className="mt-1 h-10 rounded-lg"
              >
                {submitting ? t('login.signingIn') : t('login.submit')}
              </Button>
            </form>

            <button
              type="button"
              onClick={() => setForgot(true)}
              className="cursor-pointer rounded-sm text-sm font-medium text-primary underline-offset-4 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="login-forgot-password"
            >
              {t('login.forgotTitle')}
            </button>
          </CardContent>
        </Card>
      )}
    </AuthLayout>
  )
}
