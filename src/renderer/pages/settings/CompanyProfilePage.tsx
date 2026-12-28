/**
 * CompanyProfilePage — route `companyProfile` (admin): company name,
 * address, phone, email, NPWP and logo. Stored via company:update in the
 * `company.profile` setting; documents use it as the default letterhead.
 *
 * Validation mirrors `src/shared/companyProfile.ts` (email format, NPWP
 * with 15 or 16 digits, logo ≤ ~300 KB png/jpeg/webp — uploads are resized
 * client-side). Ctrl+S saves; leaving with unsaved changes asks first.
 */

import { Button } from '@renderer/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@renderer/components/ui/card'
import { Input } from '@renderer/components/ui/input'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { resizeImageFile } from '@renderer/lib/imageResize'
import { plainError } from '@renderer/lib/plainError'
import { Field } from '@renderer/pages/shared/Field'
import { useUnsavedChangesGuard } from '@renderer/router'
import { useRegion } from '@renderer/state/Region'
import { type CompanyProfile, companyProfileSchema } from '@shared/companyProfile'
import { Building2, ImagePlus, Save, Trash2 } from 'lucide-react'
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'

const EMPTY: CompanyProfile = {
  name: '',
  address: '',
  phone: '',
  email: '',
  npwp: '',
  nitku: '',
  logoDataUrl: null,
}

type T = (key: string, vars?: Record<string, string | number>) => string

/** Field-level validation with translated messages (pure; exported for tests). */
export function validateCompanyProfile(
  t: T,
  p: CompanyProfile,
  isId = true
): Partial<Record<'name' | 'email' | 'npwp' | 'nitku' | 'phone', string>> {
  const out: Partial<Record<'name' | 'email' | 'npwp' | 'nitku' | 'phone', string>> = {}
  if (!p.name.trim()) out.name = t('company.err.nameRequired')
  if (p.email.trim() && !companyProfileSchema.shape.email.safeParse(p.email.trim()).success) {
    out.email = t('company.err.email')
  }
  if (isId && p.npwp.trim()) {
    const digits = p.npwp.replace(/\D/g, '').length
    if (!/^[0-9.\- ]+$/.test(p.npwp) || (digits !== 15 && digits !== 16))
      out.npwp = t('company.err.npwp')
  }
  const nitku = (p.nitku ?? '').trim()
  if (isId && nitku && !/^\d{6}$/.test(nitku)) out.nitku = t('company.err.nitku')
  if (p.phone.length > 60) out.phone = t('company.err.phone')
  return out
}

function same(a: CompanyProfile, b: CompanyProfile): boolean {
  return (
    a.name === b.name &&
    a.address === b.address &&
    a.phone === b.phone &&
    a.email === b.email &&
    a.npwp === b.npwp &&
    (a.taxId ?? '') === (b.taxId ?? '') &&
    (a.nitku ?? '') === (b.nitku ?? '') &&
    (a.logoDataUrl ?? null) === (b.logoDataUrl ?? null)
  )
}

export function CompanyProfilePage() {
  const t = useT()
  const { country, taxIdLabel } = useRegion()
  const isId = country === 'ID'
  const toast = useOptionalToast()?.toast
  const [saved, setSaved] = useState<CompanyProfile>(EMPTY)
  const [draft, setDraft] = useState<CompanyProfile>(EMPTY)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const dirty = !same(saved, draft)
  const guard = useUnsavedChangesGuard(dirty, t('company.unsaved'))

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await window.api.getCompanyProfile({})
        if (!cancelled && res.ok) {
          const p = { ...EMPTY, ...res.profile }
          setSaved(p)
          setDraft(p)
        }
      } catch (err) {
        if (!cancelled) setFormError(plainError(err))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const errors = useMemo(
    () => (submitted ? validateCompanyProfile(t, draft, isId) : {}),
    [submitted, t, draft, isId]
  )
  const set = <K extends keyof CompanyProfile>(k: K, v: CompanyProfile[K]) =>
    setDraft((p) => ({ ...p, [k]: v }))

  const save = useCallback(async () => {
    setSubmitted(true)
    if (Object.keys(validateCompanyProfile(t, draft, isId)).length > 0) return
    setSaving(true)
    setFormError(null)
    try {
      const payload: CompanyProfile = {
        name: draft.name.trim(),
        address: draft.address,
        phone: draft.phone.trim(),
        email: draft.email.trim(),
        npwp: draft.npwp.trim(),
        nitku: (draft.nitku ?? '').trim(),
        ...(isId ? {} : { taxId: (draft.taxId ?? '').trim() }),
        logoDataUrl: draft.logoDataUrl ?? null,
      }
      const res = await window.api.updateCompanyProfile(payload)
      if (!res.ok) {
        setFormError(plainError(res))
        toast?.({
          title: t('company.saveFailed'),
          description: plainError(res),
          variant: 'destructive',
        })
        return
      }
      const p = { ...EMPTY, ...res.profile }
      setSaved(p)
      setDraft(p)
      setSubmitted(false)
      guard.allowNextNavigation()
      toast?.({ title: t('company.saved') })
    } catch (err) {
      const msg = plainError(err)
      setFormError(msg)
      toast?.({ title: t('company.saveFailed'), description: msg, variant: 'destructive' })
    } finally {
      setSaving(false)
    }
  }, [draft, guard, t, toast, isId])

  const onKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault()
      void save()
    }
  }

  const onPickLogo = async (file: File | undefined) => {
    if (!file) return
    const res = await resizeImageFile(file)
    if (!res.ok) {
      toast?.({
        title: t('company.logoFailed'),
        description:
          res.reason === 'unsupported_type'
            ? t('company.logoUnsupported')
            : res.reason === 'too_large'
              ? t('company.logoTooLarge')
              : t('company.logoDecodeFailed'),
        variant: 'destructive',
      })
      return
    }
    set('logoDataUrl', res.dataUrl)
  }

  return (
    <div
      className="flex h-full min-h-0 flex-col gap-4 overflow-auto p-6"
      data-testid="company-profile-page"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t('company.title')}</h1>
          <p className="text-sm text-muted-foreground">{t('company.subtitle')}</p>
        </div>
        <Button
          type="button"
          onClick={() => void save()}
          disabled={saving || loading || !dirty}
          data-testid="company-save"
        >
          <Save className="h-4 w-4" aria-hidden />
          {saving ? t('common.saving') : t('common.save')}
        </Button>
      </header>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('company.identity')}</CardTitle>
            <CardDescription>{t('company.identityDesc')}</CardDescription>
          </CardHeader>
          <CardContent>
            <form
              className="grid gap-3 sm:grid-cols-2"
              noValidate
              onKeyDown={onKeyDown}
              onSubmit={(e) => {
                e.preventDefault()
                void save()
              }}
            >
              <Field
                label={t('company.name')}
                required
                error={errors.name}
                className="sm:col-span-2"
              >
                <Input
                  value={draft.name}
                  onChange={(e) => set('name', e.target.value)}
                  maxLength={200}
                  disabled={loading}
                  data-testid="company-name"
                />
              </Field>
              <Field label={t('company.address')} className="sm:col-span-2">
                <textarea
                  value={draft.address}
                  onChange={(e) => set('address', e.target.value)}
                  rows={3}
                  maxLength={1000}
                  disabled={loading}
                  data-testid="company-address"
                  className="flex w-full rounded-md border border-input bg-card px-3 py-2 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </Field>
              <Field label={t('company.phone')} error={errors.phone}>
                <Input
                  value={draft.phone}
                  onChange={(e) => set('phone', e.target.value)}
                  maxLength={60}
                  disabled={loading}
                  data-testid="company-phone"
                />
              </Field>
              <Field label={t('company.email')} error={errors.email}>
                <Input
                  type="email"
                  value={draft.email}
                  onChange={(e) => set('email', e.target.value)}
                  maxLength={200}
                  disabled={loading}
                  data-testid="company-email"
                />
              </Field>
              {!isId && (
                <Field label={taxIdLabel}>
                  <Input
                    value={draft.taxId ?? ''}
                    onChange={(e) => set('taxId', e.target.value)}
                    maxLength={40}
                    disabled={loading}
                    data-testid="company-tax-id"
                  />
                </Field>
              )}
              {isId && (
                <>
                  <Field label={t('company.npwp')} error={errors.npwp} hint={t('company.npwpHint')}>
                    <Input
                      value={draft.npwp}
                      onChange={(e) => set('npwp', e.target.value)}
                      maxLength={30}
                      placeholder="00.000.000.0-000.000"
                      disabled={loading}
                      data-testid="company-npwp"
                    />
                  </Field>
                  <Field
                    label={t('company.nitku')}
                    error={errors.nitku}
                    hint={t('company.nitkuHint')}
                  >
                    <Input
                      value={draft.nitku ?? ''}
                      onChange={(e) => set('nitku', e.target.value)}
                      maxLength={6}
                      inputMode="numeric"
                      placeholder="000000"
                      disabled={loading}
                      data-testid="company-nitku"
                    />
                  </Field>
                </>
              )}
              {formError && (
                <div
                  role="alert"
                  className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive sm:col-span-2"
                >
                  {formError}
                </div>
              )}
              <button type="submit" hidden aria-hidden tabIndex={-1} />
            </form>
          </CardContent>
        </Card>

        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">{t('company.logo')}</CardTitle>
              <CardDescription>{t('company.logoHint')}</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <div className="flex h-28 items-center justify-center rounded-md border border-dashed bg-muted/30">
                {draft.logoDataUrl ? (
                  <img
                    src={draft.logoDataUrl}
                    alt={t('company.logo')}
                    className="max-h-24 max-w-full object-contain"
                    data-testid="company-logo-preview"
                  />
                ) : (
                  <Building2 className="h-8 w-8 text-muted-foreground" aria-hidden />
                )}
              </div>
              <input
                aria-label={t('company.logo')}
                ref={fileRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                data-testid="company-logo-input"
                onChange={(e) => {
                  void onPickLogo(e.target.files?.[0])
                  e.target.value = ''
                }}
              />
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => fileRef.current?.click()}
                  disabled={loading}
                  data-testid="company-logo-upload"
                >
                  <ImagePlus className="h-4 w-4" aria-hidden />
                  {draft.logoDataUrl ? t('company.changeLogo') : t('company.uploadLogo')}
                </Button>
                {draft.logoDataUrl && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => set('logoDataUrl', null)}
                    data-testid="company-logo-remove"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden />
                    {t('company.removeLogo')}
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>

          <Card data-testid="company-letterhead-preview">
            <CardHeader>
              <CardTitle className="text-base">{t('company.preview')}</CardTitle>
              <CardDescription>{t('company.previewHint')}</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="flex items-start gap-3 rounded-md border bg-background p-3 text-xs">
                {draft.logoDataUrl && (
                  <img src={draft.logoDataUrl} alt="" className="h-10 w-10 object-contain" />
                )}
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold">
                    {draft.name || t('company.namePlaceholder')}
                  </p>
                  {draft.address && (
                    <p className="whitespace-pre-line text-muted-foreground">{draft.address}</p>
                  )}
                  <p className="text-muted-foreground">
                    {[draft.phone, draft.email].filter(Boolean).join(' · ')}
                  </p>
                  {!isId && draft.taxId && (
                    <p className="text-muted-foreground">
                      {taxIdLabel}: {draft.taxId}
                    </p>
                  )}
                  {isId && draft.npwp && (
                    <p className="text-muted-foreground">
                      {t('company.npwpLine', { npwp: draft.npwp })}
                    </p>
                  )}
                </div>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  )
}
