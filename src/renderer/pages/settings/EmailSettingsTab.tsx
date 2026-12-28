/**
 * Settings › Email (administrators) — the company's own mail server. The
 * password is write-only: main keeps it sealed on this PC and only says
 * whether one is stored.
 */

import { mailRefusal } from '@renderer/components/mail/mailUi'
import { Button } from '@renderer/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@renderer/components/ui/card'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { plainError } from '@renderer/lib/plainError'
import { Field } from '@renderer/pages/shared/Field'
import { EMAIL_RE } from '@shared/einvoice'
import type { ChannelTypes } from '@shared/ipc'
import { LoaderCircle, Mail, Save, Send } from 'lucide-react'
import { type FormEvent, useCallback, useEffect, useState } from 'react'

type Security = ChannelTypes<'mail:setSettings'>['request']['security']

/** The usual port of each connection type. */
const PORTS: Readonly<Record<Security, string>> = { ssl: '465', starttls: '587', none: '25' }

interface Draft {
  enabled: boolean
  host: string
  port: string
  security: Security
  username: string
  password: string
  clearPassword: boolean
  fromAddress: string
  fromName: string
  replyTo: string
}

const EMPTY: Draft = {
  enabled: true,
  host: '',
  port: PORTS.starttls,
  security: 'starttls',
  username: '',
  password: '',
  clearPassword: false,
  fromAddress: '',
  fromName: '',
  replyTo: '',
}

const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/

type Errors = Partial<Record<'host' | 'port' | 'username' | 'fromAddress' | 'replyTo', string>>

export function EmailSettingsTab() {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const [draft, setDraft] = useState<Draft>(EMPTY)
  const [saved, setSaved] = useState<{ passwordStored: boolean } | null>(null)
  const [errors, setErrors] = useState<Errors>({})
  const [failure, setFailure] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [testTo, setTestTo] = useState('')
  const [test, setTest] = useState<{ ok: boolean; message: string } | null>(null)
  const [testing, setTesting] = useState(false)
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }))

  type Settings = Extract<ChannelTypes<'mail:setSettings'>['response'], { ok: true }>['settings']
  const show = useCallback((s: Settings) => {
    setDraft({
      ...EMPTY,
      enabled: s.enabled,
      host: s.host,
      port: String(s.port),
      security: s.security,
      username: s.username ?? '',
      fromAddress: s.fromAddress,
      fromName: s.fromName ?? '',
      replyTo: s.replyTo ?? '',
    })
    setSaved({ passwordStored: s.passwordStored })
  }, [])

  useEffect(() => {
    let cancelled = false
    void window.api
      .call('mail:getSettings', {})
      .then((res) => {
        if (cancelled) return
        if (!res.ok) {
          setFailure(mailRefusal(t, res))
          return
        }
        if (res.settings) show(res.settings)
        setLoaded(true)
      })
      .catch((err) => {
        if (!cancelled) setFailure(plainError(err))
      })
    return () => {
      cancelled = true
    }
  }, [t, show])

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy || !loaded) return
    const host = draft.host.trim()
    const port = Number(draft.port)
    const from = draft.fromAddress.trim()
    const replyTo = draft.replyTo.trim()
    const next: Errors = {}
    if (!HOST_RE.test(host)) next.host = t('mail.settings.hostInvalid')
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      next.port = t('mail.settings.portInvalid')
    }
    if (draft.security === 'none' && draft.username.trim()) {
      next.username = t('mail.err.MAIL_INSECURE_AUTH')
    }
    if (!EMAIL_RE.test(from)) next.fromAddress = t('mail.send.addressInvalid')
    if (replyTo && !EMAIL_RE.test(replyTo)) next.replyTo = t('mail.send.addressInvalid')
    setErrors(next)
    setFailure(null)
    if (Object.keys(next).length > 0) return
    setBusy(true)
    try {
      const res = await window.api.call('mail:setSettings', {
        enabled: draft.enabled,
        host,
        port,
        security: draft.security,
        username: draft.username.trim() || null,
        // Left out = keep the stored password; '' = remove it.
        ...(draft.password
          ? { password: draft.password }
          : draft.clearPassword
            ? { password: '' }
            : {}),
        fromAddress: from,
        fromName: draft.fromName.trim() || null,
        replyTo: replyTo || null,
      })
      if (res.ok) {
        show(res.settings)
        setTest(null)
        toast?.({ title: t('mail.settings.saved') })
      } else setFailure(mailRefusal(t, res))
    } catch (err) {
      setFailure(plainError(err))
    } finally {
      setBusy(false)
    }
  }

  const sendTest = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (testing) return
    const to = testTo.trim()
    if (!EMAIL_RE.test(to)) {
      setTest({ ok: false, message: t('mail.send.addressInvalid') })
      return
    }
    setTesting(true)
    setTest(null)
    try {
      const res = await window.api.call('mail:test', { to })
      setTest(
        res.ok
          ? { ok: true, message: t('mail.settings.testSent', { address: to }) }
          : { ok: false, message: mailRefusal(t, res) }
      )
    } catch (err) {
      setTest({ ok: false, message: plainError(err) })
    } finally {
      setTesting(false)
    }
  }

  return (
    <div className="flex flex-col gap-4" data-testid="email-settings-tab">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Mail className="size-5" aria-hidden />
            {t('mail.settings.title')}
          </CardTitle>
          <CardDescription>{t('mail.settings.desc')}</CardDescription>
        </CardHeader>
        <CardContent>
          <form className="grid gap-3 sm:grid-cols-2" noValidate onSubmit={(e) => void save(e)}>
            <label className="flex items-center gap-2 text-sm sm:col-span-2">
              <input
                type="checkbox"
                className="h-4 w-4 accent-primary"
                checked={draft.enabled}
                onChange={(e) => set({ enabled: e.target.checked })}
                data-testid="email-enabled"
              />
              {t('mail.settings.enabled')}
            </label>
            <Field label={t('mail.settings.host')} required error={errors.host}>
              <Input
                value={draft.host}
                placeholder="smtp.example.com"
                onChange={(e) => set({ host: e.target.value })}
                data-testid="email-host"
              />
            </Field>
            <div className="grid grid-cols-[1fr_6rem] gap-3">
              <Field label={t('mail.settings.security')}>
                {(p) => (
                  <Select
                    value={draft.security}
                    onValueChange={(v) => {
                      const security = v as Security
                      // Follow the usual port unless another one was typed.
                      set({
                        security,
                        ...(draft.port === PORTS[draft.security] ? { port: PORTS[security] } : {}),
                      })
                    }}
                  >
                    <SelectTrigger id={p.id} data-testid="email-security">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="starttls">STARTTLS</SelectItem>
                      <SelectItem value="ssl">SSL/TLS</SelectItem>
                      <SelectItem value="none">{t('mail.settings.securityNone')}</SelectItem>
                    </SelectContent>
                  </Select>
                )}
              </Field>
              <Field label={t('mail.settings.port')} required error={errors.port}>
                <Input
                  value={draft.port}
                  inputMode="numeric"
                  maxLength={5}
                  onChange={(e) => set({ port: e.target.value })}
                  data-testid="email-port"
                />
              </Field>
            </div>
            <Field label={t('mail.settings.username')} error={errors.username}>
              <Input
                value={draft.username}
                maxLength={254}
                autoComplete="off"
                onChange={(e) => set({ username: e.target.value })}
                data-testid="email-username"
              />
            </Field>
            <Field label={t('mail.settings.password')} hint={t('mail.settings.passwordHint')}>
              <Input
                type="password"
                value={draft.password}
                maxLength={512}
                autoComplete="new-password"
                placeholder={saved?.passwordStored ? t('mail.settings.passwordStored') : undefined}
                onChange={(e) => set({ password: e.target.value, clearPassword: false })}
                data-testid="email-password"
              />
            </Field>
            {saved?.passwordStored && (
              <label className="flex items-center gap-2 text-sm sm:col-span-2">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-primary"
                  checked={draft.clearPassword}
                  disabled={draft.password !== ''}
                  onChange={(e) => set({ clearPassword: e.target.checked })}
                  data-testid="email-clear-password"
                />
                {t('mail.settings.clearPassword')}
              </label>
            )}
            <Field label={t('mail.settings.fromAddress')} required error={errors.fromAddress}>
              <Input
                type="email"
                value={draft.fromAddress}
                maxLength={254}
                onChange={(e) => set({ fromAddress: e.target.value })}
                data-testid="email-from"
              />
            </Field>
            <Field label={t('mail.settings.fromName')}>
              <Input
                value={draft.fromName}
                maxLength={100}
                onChange={(e) => set({ fromName: e.target.value })}
              />
            </Field>
            <Field
              label={t('mail.settings.replyTo')}
              error={errors.replyTo}
              hint={t('mail.settings.replyToHint')}
            >
              <Input
                type="email"
                value={draft.replyTo}
                maxLength={254}
                onChange={(e) => set({ replyTo: e.target.value })}
              />
            </Field>
            {failure && (
              <p
                role="alert"
                className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive sm:col-span-2"
              >
                {failure}
              </p>
            )}
            <Button
              type="submit"
              className="justify-self-end sm:col-span-2"
              disabled={busy || !loaded}
              data-testid="email-save"
            >
              <Save className="h-4 w-4" aria-hidden />
              {t('common.save')}
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('mail.settings.test')}</CardTitle>
          <CardDescription>{t('mail.settings.testDesc')}</CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="flex flex-wrap items-end gap-3"
            noValidate
            onSubmit={(e) => void sendTest(e)}
          >
            <Field label={t('mail.send.to')} className="min-w-60 flex-1">
              <Input
                type="email"
                value={testTo}
                onChange={(e) => setTestTo(e.target.value)}
                data-testid="email-test-to"
              />
            </Field>
            <Button
              type="submit"
              variant="outline"
              disabled={testing || !saved}
              data-testid="email-test"
            >
              {testing ? (
                <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden />
              ) : (
                <Send className="h-4 w-4" aria-hidden />
              )}
              {t(testing ? 'mail.send.sending' : 'mail.settings.testSend')}
            </Button>
          </form>
          {test && (
            <p
              role={test.ok ? 'status' : 'alert'}
              className={`mt-3 break-words text-sm ${test.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-destructive'}`}
              data-testid="email-test-result"
            >
              {test.message}
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
