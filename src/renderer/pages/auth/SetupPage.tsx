/**
 * SetupPage — what a new install opens with: language, the owner's account,
 * the business, the modules it needs.
 *
 * Shown by LoginPage while `auth:needsSetup` reports an empty users table.
 * `auth:createInitialAdmin` is refused by main once any user exists, so
 * this screen cannot add accounts later. The last two steps run signed in;
 * AuthContext remembers that they are still due, so closing the app halfway
 * brings people back to the business step.
 *
 * All copy comes from the `setup.*` and `auth.setup.error.*` i18n keys.
 */
import { useAuth } from '@renderer/auth/AuthContext'
import { Button } from '@renderer/components/ui/button'
import { Combobox } from '@renderer/components/ui/combobox'
import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useLocale, useT } from '@renderer/i18n/LocaleProvider'
import { countryTimeZone, deviceCountry, timeZoneNames } from '@renderer/lib/countryZones'
import { cn } from '@renderer/lib/utils'
import { loadRegion } from '@renderer/state/Region'
import { LOCALE_NAMES, UI_LOCALES } from '@shared/locales'
import {
  BUSINESS_TYPES,
  DISABLED_MODULES_SETTING,
  MODULE_SECTIONS,
  SELECTABLE_MODULE_IDS,
  type SelectableModuleId,
} from '@shared/modules'
import { countries, currencies, findCountry } from '@shared/reference'
import { Check, Circle, Eye, EyeOff, HardDrive } from 'lucide-react'
import { type FormEvent, type ReactNode, useEffect, useMemo, useState } from 'react'
import { AuthLayout } from './AuthLayout'
import { type BusinessDraft, InvoicePreview } from './InvoicePreview'
import { SaveRecoveryCode } from './RecoveryCode'

/** Keep in sync with MIN_PASSWORD_LENGTH in src/main/auth/service.ts. */
const MIN_PASSWORD_LENGTH = 8

/** Failure reasons with a translated message (`auth.setup.error.<reason>`). */
const KNOWN_REASONS: ReadonlySet<string> = new Set([
  'already_initialized',
  'invalid_username',
  'too_short',
  'same_as_username',
  'too_simple',
  'mismatch',
])

const STEPS = ['language', 'account', 'business', 'modules'] as const
type Step = (typeof STEPS)[number]

const COUNTRY_OPTIONS = countries().map((c) => ({
  value: c.code,
  label: `${c.code} · ${c.name}`,
}))

const CURRENCY_OPTIONS = currencies().map((c) => ({
  value: c.code,
  label: `${c.code} · ${c.name}`,
  description: c.symbol,
}))

export function SetupPage() {
  const { setupRegionPending, setupRecoveryCode, clearSetupRecoveryCode } = useAuth()
  const t = useT()
  const [started, setStarted] = useState(false)
  const [businessSaved, setBusinessSaved] = useState(false)
  const [business, setBusiness] = useState<BusinessDraft>(() => {
    const country = deviceCountry()
    return { name: '', country, currency: findCountry(country)?.currency ?? 'USD' }
  })
  // The code belongs to the account step: nothing else shows until it is saved.
  const step: Step = setupRecoveryCode
    ? 'account'
    : setupRegionPending
      ? businessSaved
        ? 'modules'
        : 'business'
      : started
        ? 'account'
        : 'language'
  const at = STEPS.indexOf(step)

  return (
    <AuthLayout
      wide={step === 'modules'}
      aside={
        <>
          <p className="settle text-balance text-2xl font-semibold leading-snug tracking-tight xl:text-3xl xl:leading-snug">
            {t('setup.aside')}
          </p>
          <div className="settle my-8 [--i:2]">
            <InvoicePreview business={business} />
          </div>
          <ol className="grid grid-cols-4 gap-3" data-testid="setup-steps">
            {STEPS.map((name, i) => (
              <li
                key={name}
                aria-current={i === at ? 'step' : undefined}
                className={cn(
                  'border-t-2 pt-2.5 text-xs leading-snug transition-colors duration-300',
                  i <= at ? 'border-white' : 'border-white/30 text-white/75',
                  i === at && 'font-semibold'
                )}
              >
                {i < at && <Check className="mr-1 inline size-3.5" aria-hidden />}
                {t(`setup.step.${name}`)}
              </li>
            ))}
          </ol>
        </>
      }
    >
      <div data-testid="setup-page">
        <p className="mb-3 text-xs font-medium text-primary" data-testid="setup-progress">
          {t('setup.progress', { current: at + 1, total: STEPS.length })}
        </p>
        {/* A new step settles in; the page around it stays. */}
        <div key={setupRecoveryCode ? 'recovery' : step} className="settle">
          {step === 'language' && <LanguageStep onContinue={() => setStarted(true)} />}
          {step === 'account' &&
            (setupRecoveryCode ? (
              <>
                <StepHeading title={t('recovery.save.title')} desc={t('recovery.save.desc')} />
                <SaveRecoveryCode
                  code={setupRecoveryCode}
                  doneLabel={t('setup.continue')}
                  onDone={clearSetupRecoveryCode}
                />
              </>
            ) : (
              <AccountStep onBack={() => setStarted(false)} />
            ))}
          {step === 'business' && (
            <BusinessStep onSaved={() => setBusinessSaved(true)} onDraft={setBusiness} />
          )}
          {step === 'modules' && <ModulesStep onBack={() => setBusinessSaved(false)} />}
        </div>
      </div>
    </AuthLayout>
  )
}

function StepHeading({ title, desc }: { title: string; desc: string }) {
  return (
    <header className="mb-7 flex flex-col gap-2">
      <h1 className="text-balance text-2xl font-semibold leading-tight tracking-tight">{title}</h1>
      <p className="text-pretty text-sm text-muted-foreground">{desc}</p>
    </header>
  )
}

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  )
}

function StepError({ testId, children }: { testId: string; children: ReactNode }) {
  return (
    <div
      role="alert"
      data-testid={testId}
      className="rounded-lg border border-destructive/30 bg-destructive/10 p-2.5 text-sm text-destructive"
    >
      {children}
    </div>
  )
}

// ── 1. Language ─────────────────────────────────────────────────────────────

function LanguageStep({ onContinue }: { onContinue: () => void }) {
  const t = useT()
  const { locale, setLocale } = useLocale()
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        onContinue()
      }}
    >
      <StepHeading title={t('setup.welcome.title')} desc={t('setup.welcome.desc')} />
      <fieldset className="m-0 grid grid-cols-2 gap-2 border-0 p-0" data-testid="setup-language">
        <legend className="sr-only">{t('setup.step.language')}</legend>
        {UI_LOCALES.map((code) => (
          <label
            key={code}
            lang={code}
            className={cn(
              'flex h-11 cursor-pointer items-center justify-between gap-2 rounded-lg border bg-card px-3 text-sm transition-[border-color,background-color] duration-150 has-focus-visible:ring-3 has-focus-visible:ring-primary/20',
              locale === code
                ? 'border-primary bg-accent font-medium text-accent-foreground'
                : 'hover:border-primary/35'
            )}
          >
            <input
              type="radio"
              name="setup-language"
              value={code}
              checked={locale === code}
              onChange={() => setLocale(code)}
              className="sr-only"
              data-testid={`setup-language-${code}`}
            />
            <span className="truncate">{LOCALE_NAMES[code]}</span>
            {locale === code && <Check className="size-4 shrink-0 text-primary" aria-hidden />}
          </label>
        ))}
      </fieldset>
      <Button type="submit" className="mt-7 h-10 w-full" data-testid="setup-start">
        {t('setup.continue')}
      </Button>
    </form>
  )
}

// ── 2. Account ──────────────────────────────────────────────────────────────

function AccountStep({ onBack }: { onBack: () => void }) {
  const { createInitialAdmin } = useAuth()
  const t = useT()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [visible, setVisible] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const name = username.trim()
  const rules = [
    {
      key: 'length',
      text: t('setup.rule.length', { min: MIN_PASSWORD_LENGTH }),
      met: password.length >= MIN_PASSWORD_LENGTH,
    },
    {
      key: 'notUsername',
      text: t('setup.rule.notUsername'),
      met: password !== '' && password.toLowerCase() !== name.toLowerCase(),
    },
    {
      key: 'match',
      text: t('setup.rule.match'),
      met: password !== '' && password === confirm,
    },
  ]

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting) return
    setError(null)
    if (password.length < MIN_PASSWORD_LENGTH) {
      setError('too_short')
      return
    }
    if (password !== confirm) {
      setError('mismatch')
      return
    }
    setSubmitting(true)
    try {
      const res = await createInitialAdmin(name, password)
      if (!res.ok) {
        setError(res.reason === 'weak_password' ? (res.detail ?? 'too_short') : res.reason)
      }
    } catch {
      setError(t('setup.failed'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <form onSubmit={onSubmit}>
      <StepHeading title={t('setup.account.title')} desc={t('setup.account.desc')} />
      <div className="flex flex-col gap-4">
        <Field id="setup-username" label={t('auth.username')}>
          <Input
            id="setup-username"
            data-testid="setup-username"
            autoComplete="username"
            autoFocus
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            className="h-10"
            required
          />
        </Field>
        <Field id="setup-password" label={t('auth.password')}>
          <div className="relative">
            <Input
              id="setup-password"
              data-testid="setup-password"
              type={visible ? 'text' : 'password'}
              autoComplete="new-password"
              aria-describedby="setup-rules"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="h-10 pr-10"
              required
            />
            <button
              type="button"
              onClick={() => setVisible((v) => !v)}
              className="absolute right-1 top-1 flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={visible ? t('auth.hidePassword') : t('auth.showPassword')}
            >
              {visible ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
            </button>
          </div>
        </Field>
        <Field id="setup-confirm" label={t('auth.setup.confirmPassword')}>
          <Input
            id="setup-confirm"
            data-testid="setup-confirm"
            type={visible ? 'text' : 'password'}
            autoComplete="new-password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            className="h-10"
            required
          />
        </Field>
        <ul id="setup-rules" className="flex flex-col gap-1.5 text-sm" data-testid="setup-rules">
          {rules.map((rule) => (
            <li
              key={rule.key}
              data-met={rule.met}
              className={cn(
                'flex items-center gap-2 transition-colors',
                rule.met ? 'text-foreground' : 'text-muted-foreground'
              )}
            >
              {rule.met ? (
                <Check className="size-4 text-emerald-700 dark:text-emerald-400" aria-hidden />
              ) : (
                <Circle className="size-4 scale-50" aria-hidden />
              )}
              {rule.text}
            </li>
          ))}
        </ul>
        {error !== null && (
          <StepError testId="setup-error">
            {KNOWN_REASONS.has(error)
              ? t(`auth.setup.error.${error}`, { min: MIN_PASSWORD_LENGTH })
              : error}
          </StepError>
        )}
      </div>
      <div className="mt-7 flex gap-2">
        <Button type="button" variant="outline" className="h-10" onClick={onBack}>
          {t('common.back')}
        </Button>
        <Button
          type="submit"
          className="h-10 flex-1"
          loading={submitting}
          data-testid="setup-submit"
        >
          {t('setup.account.submit')}
        </Button>
      </div>
      <p className="mt-6 flex gap-2.5 text-sm text-muted-foreground">
        <HardDrive className="mt-0.5 size-4 shrink-0" aria-hidden />
        {t('setup.account.local')}
      </p>
    </form>
  )
}

// ── 3. Business ─────────────────────────────────────────────────────────────

function BusinessStep({
  onSaved,
  onDraft,
}: {
  onSaved: () => void
  /** What is typed so far, for the sample invoice next to the form. */
  onDraft: (draft: BusinessDraft) => void
}) {
  const t = useT()
  const { intlTag } = useLocale()
  const [name, setName] = useState('')
  const [country, setCountry] = useState(deviceCountry)
  const [baseCurrency, setBaseCurrency] = useState(() => findCountry(country)?.currency ?? 'USD')
  const [timezone, setTimezone] = useState(() => countryTimeZone(country))
  const [fiscalMonth, setFiscalMonth] = useState('1')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    onDraft({ name, country, currency: baseCurrency })
  }, [onDraft, name, country, baseCurrency])

  // Coming back to this step shows what was saved.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const [profile, region] = await Promise.all([
        window.api.getCompanyProfile({}),
        window.api.call('region:get', {}),
      ])
      if (cancelled) return
      if (profile.ok && profile.profile.name) setName((typed) => typed || profile.profile.name)
      if (region.ok && region.configured) {
        setCountry(region.country)
        setBaseCurrency(region.baseCurrency)
        setTimezone(region.timezone)
        setFiscalMonth(String(region.fiscalYearStartMonth))
      }
    })().catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  const monthOptions = useMemo(
    () =>
      Array.from({ length: 12 }, (_, i) => ({
        value: String(i + 1),
        label: new Intl.DateTimeFormat(intlTag, { month: 'long', timeZone: 'UTC' }).format(
          new Date(Date.UTC(2020, i, 1))
        ),
      })),
    [intlTag]
  )
  const zoneOptions = useMemo(
    () =>
      timeZoneNames(timezone).map((zone) => ({ value: zone, label: zone.replaceAll('_', ' ') })),
    [timezone]
  )

  function onCountryChange(next: string) {
    setCountry(next)
    const c = findCountry(next)
    if (c) setBaseCurrency(c.currency)
    setTimezone(countryTimeZone(next))
    setError(null)
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting) return
    setError(null)
    setSubmitting(true)
    try {
      const region = await window.api.call('region:apply', {
        country,
        baseCurrency,
        timezone,
        fiscalYearStartMonth: Number(fiscalMonth),
      })
      if (!region.ok) {
        setError(region.message)
        return
      }
      const current = await window.api.getCompanyProfile({})
      const saved = current.ok
        ? await window.api.updateCompanyProfile({ ...current.profile, name: name.trim() })
        : current
      if (!saved.ok) {
        setError(t('setup.failed'))
        return
      }
      // The next step names modules by the taxes of this country.
      await loadRegion()
      onSaved()
    } catch {
      setError(t('setup.failed'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <form onSubmit={onSubmit} data-testid="setup-region-step">
      <StepHeading title={t('setup.business.title')} desc={t('setup.business.desc')} />
      <div className="flex flex-col gap-4">
        <Field id="setup-company" label={t('setup.business.name')}>
          <Input
            id="setup-company"
            data-testid="setup-company"
            autoComplete="organization"
            autoFocus
            maxLength={200}
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="h-10"
            required
          />
        </Field>
        <Field id="setup-country" label={t('setup.region.country')}>
          <Combobox
            id="setup-country"
            testId="setup-country"
            options={COUNTRY_OPTIONS}
            value={country}
            onChange={onCountryChange}
            disabled={submitting}
          />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field id="setup-currency" label={t('setup.region.currency')}>
            <Combobox
              id="setup-currency"
              testId="setup-currency"
              options={CURRENCY_OPTIONS}
              value={baseCurrency}
              onChange={setBaseCurrency}
              disabled={submitting}
            />
          </Field>
          <Field id="setup-fiscal-month" label={t('setup.region.fiscalYearStartMonth')}>
            <Select value={fiscalMonth} onValueChange={setFiscalMonth}>
              <SelectTrigger id="setup-fiscal-month" data-testid="setup-fiscal-month">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {monthOptions.map((m) => (
                  <SelectItem key={m.value} value={m.value}>
                    {m.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </div>
        <Field id="setup-timezone" label={t('setup.region.timezone')}>
          <Combobox
            id="setup-timezone"
            testId="setup-timezone"
            options={zoneOptions}
            value={timezone}
            onChange={setTimezone}
            disabled={submitting}
          />
        </Field>
        {error !== null && <StepError testId="setup-region-error">{error}</StepError>}
      </div>
      <Button
        type="submit"
        className="mt-7 h-10 w-full"
        loading={submitting}
        data-testid="setup-region-submit"
      >
        {t('setup.continue')}
      </Button>
    </form>
  )
}

// ── 4. Modules ──────────────────────────────────────────────────────────────

function ModulesStep({ onBack }: { onBack: () => void }) {
  const { finishRegionSetup } = useAuth()
  const t = useT()
  const [chosen, setChosen] = useState<ReadonlySet<SelectableModuleId>>(new Set())
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const isType = (ids: readonly SelectableModuleId[]) =>
    ids.length === chosen.size && ids.every((id) => chosen.has(id))

  function toggle(id: SelectableModuleId) {
    setChosen((current) => {
      const next = new Set(current)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting || chosen.size === 0) return
    setError(null)
    setSubmitting(true)
    try {
      const res = await window.api.setSetting({
        key: DISABLED_MODULES_SETTING,
        value: JSON.stringify(SELECTABLE_MODULE_IDS.filter((id) => !chosen.has(id))),
      })
      if (!res.ok) {
        setError(t('setup.failed'))
        return
      }
      finishRegionSetup()
    } catch {
      setError(t('setup.failed'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <form onSubmit={onSubmit} data-testid="setup-modules-step">
      <StepHeading title={t('setup.modules.title')} desc={t('setup.modules.desc')} />
      <fieldset className="m-0 border-0 p-0">
        <legend className="mb-2 p-0 text-sm font-medium">{t('setup.modules.type')}</legend>
        <div className="flex flex-wrap gap-2">
          {BUSINESS_TYPES.map((type) => {
            const on = isType(type.ids)
            return (
              <button
                key={type.key}
                type="button"
                aria-pressed={on}
                onClick={() => setChosen(new Set(type.ids))}
                data-testid={`setup-type-${type.key}`}
                className={cn(
                  'inline-flex h-9 items-center gap-1.5 rounded-full border px-3.5 text-sm transition-[border-color,background-color] duration-150 focus:outline-none focus-visible:ring-3 focus-visible:ring-primary/20',
                  on
                    ? 'border-primary bg-accent font-medium text-accent-foreground'
                    : 'bg-card hover:border-primary/35'
                )}
              >
                {on && <Check className="size-3.5 text-primary" aria-hidden />}
                {t(`setup.type.${type.key}`)}
              </button>
            )
          })}
        </div>
      </fieldset>
      <div className="mt-6 flex flex-col gap-5">
        {MODULE_SECTIONS.map((section) => (
          <fieldset key={section.key} className="m-0 border-0 p-0">
            <legend className="mb-2 p-0 text-sm font-medium">
              {t(`modules.section.${section.key}`)}
            </legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {section.ids.map((id) => {
                const on = chosen.has(id)
                return (
                  <label
                    key={id}
                    className={cn(
                      'flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 transition-[border-color,background-color] duration-150 has-focus-visible:ring-3 has-focus-visible:ring-primary/20',
                      on ? 'border-primary bg-accent' : 'bg-card hover:border-primary/35'
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={() => toggle(id)}
                      className="mt-0.5 size-4 shrink-0 accent-primary focus:outline-none"
                      aria-describedby={`setup-module-${id}-desc`}
                      data-testid={`setup-module-${id}`}
                    />
                    <span className="min-w-0">
                      <span className="block text-sm font-medium leading-tight">
                        {t(`modules.name.${id}`)}
                      </span>
                      <span
                        id={`setup-module-${id}-desc`}
                        className="mt-1 block text-xs text-muted-foreground"
                      >
                        {t(`modules.desc.${id}`)}
                      </span>
                    </span>
                  </label>
                )
              })}
            </div>
          </fieldset>
        ))}
      </div>
      {error !== null && (
        <div className="mt-4">
          <StepError testId="setup-modules-error">{error}</StepError>
        </div>
      )}
      {/* The way forward stays in view under a long list. */}
      <div className="sticky bottom-0 mt-6 border-t bg-card py-4">
        {chosen.size === 0 && (
          <p className="mb-3 text-sm text-muted-foreground">{t('setup.modules.pickOne')}</p>
        )}
        <div className="flex gap-2">
          <Button type="button" variant="outline" className="h-10" onClick={onBack}>
            {t('common.back')}
          </Button>
          <Button
            type="submit"
            className="h-10 flex-1"
            loading={submitting}
            disabled={chosen.size === 0}
            data-testid="setup-modules-submit"
          >
            {t('setup.business.submit')}
          </Button>
        </div>
      </div>
    </form>
  )
}
