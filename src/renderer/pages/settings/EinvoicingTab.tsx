/**
 * Settings › E-invoicing (administrators) — the company's e-invoice
 * identity, the default format and which e-invoice tax category each tax
 * code belongs to.
 */

import {
  EMPTY_IDENTITY,
  einvoiceRefusal,
  FormatSelect,
  type IdentityDraft,
  type IdentityErrors,
  IdentityFields,
  identityDraft,
  identityErrors,
  identityPayload,
  orNull,
} from '@renderer/components/einvoice/einvoiceUi'
import { Button } from '@renderer/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@renderer/components/ui/card'
import { Combobox } from '@renderer/components/ui/combobox'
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
import { type EinvoiceFormat, VATEX_CODES } from '@shared/einvoice'
import type { ChannelTypes } from '@shared/ipc'
import type { TaxCodeInfo } from '@shared/ipc-modules/global'
import { FileCode2, Save } from 'lucide-react'
import { type FormEvent, useEffect, useState } from 'react'

type Category = ChannelTypes<'einvoice:setConfig'>['request']['taxCategories'][number]['category']

const CATEGORIES: readonly Category[] = ['S', 'Z', 'E', 'AE', 'K', 'G', 'O']
/** Categories that state why no tax is charged. */
const WITH_REASON: readonly string[] = ['E', 'AE', 'K', 'G', 'O']
const AUTOMATIC = 'auto'

interface Mapping {
  category: Category | ''
  reasonCode: string
  reason: string
}
const NO_MAPPING: Mapping = { category: '', reasonCode: '', reason: '' }

interface Payment {
  paymentAccountId: string
  paymentAccountName: string
  paymentBic: string
}

const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9 ./-]{0,63}$/
const BIC_RE = /^[A-Z0-9]{8}([A-Z0-9]{3})?$/

export function EinvoicingTab() {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const [identity, setIdentity] = useState<IdentityDraft>(EMPTY_IDENTITY)
  const [payment, setPayment] = useState<Payment>({
    paymentAccountId: '',
    paymentAccountName: '',
    paymentBic: '',
  })
  const [format, setFormat] = useState<EinvoiceFormat>('peppol-bis-3')
  const [taxCodes, setTaxCodes] = useState<TaxCodeInfo[]>([])
  const [mappings, setMappings] = useState<Record<string, Mapping>>({})
  const [errors, setErrors] = useState<IdentityErrors & { account?: string; bic?: string }>({})
  const [failure, setFailure] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const [config, taxes] = await Promise.all([
        window.api.call('einvoice:getConfig', {}),
        window.api.call('taxes:list', {}),
      ])
      if (cancelled) return
      if (!config.ok) {
        setFailure(einvoiceRefusal(t, config))
        return
      }
      const c = config.config
      setIdentity(identityDraft(c))
      setPayment({
        paymentAccountId: c.paymentAccountId ?? '',
        paymentAccountName: c.paymentAccountName ?? '',
        paymentBic: c.paymentBic ?? '',
      })
      setFormat(c.defaultFormat)
      setMappings(
        Object.fromEntries(
          c.taxCategories.map((row) => [
            row.taxCodeId,
            {
              category: row.category,
              reasonCode: row.exemptionReasonCode ?? '',
              reason: row.exemptionReason ?? '',
            },
          ])
        )
      )
      if (taxes.ok) setTaxCodes(taxes.taxCodes.filter((code) => code.isActive))
      setLoaded(true)
    })().catch((err) => {
      if (!cancelled) setFailure(plainError(err))
    })
    return () => {
      cancelled = true
    }
  }, [t])

  const setMapping = (id: string, patch: Partial<Mapping>) =>
    setMappings((all) => ({ ...all, [id]: { ...NO_MAPPING, ...all[id], ...patch } }))

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy || !loaded) return
    const next: typeof errors = identityErrors(t, identity)
    const bic = payment.paymentBic.trim().toUpperCase()
    if (payment.paymentAccountId.trim() && !ACCOUNT_RE.test(payment.paymentAccountId.trim())) {
      next.account = t('einvoice.field.invalidId')
    }
    if (bic && !BIC_RE.test(bic)) next.bic = t('einvoice.settings.bicInvalid')
    setErrors(next)
    setFailure(null)
    if (Object.keys(next).length > 0) return
    setBusy(true)
    try {
      const res = await window.api.call('einvoice:setConfig', {
        ...identityPayload(identity),
        paymentAccountId: orNull(payment.paymentAccountId),
        paymentAccountName: orNull(payment.paymentAccountName),
        paymentBic: bic || null,
        defaultFormat: format,
        // Mappings of inactive codes are kept: old invoices still use them.
        taxCategories: Object.entries(mappings).flatMap(([taxCodeId, m]) =>
          m.category === ''
            ? []
            : [
                {
                  taxCodeId,
                  category: m.category,
                  exemptionReasonCode: WITH_REASON.includes(m.category)
                    ? orNull(m.reasonCode)
                    : null,
                  exemptionReason: WITH_REASON.includes(m.category) ? orNull(m.reason) : null,
                },
              ]
        ),
      })
      if (res.ok) toast?.({ title: t('einvoice.settings.saved') })
      else setFailure(einvoiceRefusal(t, res))
    } catch (err) {
      setFailure(plainError(err))
    } finally {
      setBusy(false)
    }
  }

  const reasonOptions = [
    ...VATEX_CODES.map((code) => ({ value: code, label: code })),
    ...['ES33', 'ESN33'].map((code) => ({
      value: code,
      label: code,
      description: t('einvoice.settings.singaporeOnly'),
    })),
  ]

  return (
    <form
      className="flex flex-col gap-4"
      noValidate
      onSubmit={(e) => void save(e)}
      data-testid="einvoicing-tab"
    >
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FileCode2 className="size-5" aria-hidden />
            {t('einvoice.settings.title')}
          </CardTitle>
          <CardDescription>{t('einvoice.settings.desc')}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-2">
          <Field label={t('einvoice.settings.defaultFormat')} className="sm:col-span-2">
            {(p) => (
              <FormatSelect
                id={p.id}
                value={format}
                onChange={setFormat}
                testId="einvoicing-format"
              />
            )}
          </Field>
          <IdentityFields
            draft={identity}
            errors={errors}
            onChange={(patch) => setIdentity((d) => ({ ...d, ...patch }))}
            testId="einvoicing"
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('einvoice.settings.payment')}</CardTitle>
          <CardDescription>{t('einvoice.settings.paymentDesc')}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-3">
          <Field label={t('einvoice.settings.account')} error={errors.account}>
            <Input
              value={payment.paymentAccountId}
              maxLength={64}
              onChange={(e) => setPayment((p) => ({ ...p, paymentAccountId: e.target.value }))}
              data-testid="einvoicing-account"
            />
          </Field>
          <Field label={t('einvoice.settings.accountName')}>
            <Input
              value={payment.paymentAccountName}
              maxLength={140}
              onChange={(e) => setPayment((p) => ({ ...p, paymentAccountName: e.target.value }))}
            />
          </Field>
          <Field label={t('einvoice.settings.bic')} error={errors.bic}>
            <Input
              value={payment.paymentBic}
              maxLength={11}
              onChange={(e) => setPayment((p) => ({ ...p, paymentBic: e.target.value }))}
            />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('einvoice.settings.taxes')}</CardTitle>
          <CardDescription>{t('einvoice.settings.taxesDesc')}</CardDescription>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <table className="w-full min-w-[40rem] text-sm">
            <thead className="text-left text-xs text-muted-foreground">
              <tr className="border-b">
                <th className="py-2 pr-3 font-medium">{t('einvoice.settings.taxCode')}</th>
                <th className="py-2 pr-3 font-medium">{t('einvoice.settings.category')}</th>
                <th className="py-2 pr-3 font-medium">{t('einvoice.settings.reasonCode')}</th>
                <th className="py-2 font-medium">{t('einvoice.settings.reasonText')}</th>
              </tr>
            </thead>
            <tbody>
              {taxCodes.map((code) => {
                const m = mappings[code.id] ?? NO_MAPPING
                const reasons = WITH_REASON.includes(m.category)
                return (
                  <tr key={code.id} className="border-b last:border-0">
                    <td className="py-2 pr-3">
                      <span className="font-mono text-xs">{code.code}</span>
                      <span className="block text-xs text-muted-foreground">{code.name}</span>
                    </td>
                    <td className="py-2 pr-3">
                      <Select
                        value={m.category || AUTOMATIC}
                        onValueChange={(v) =>
                          setMapping(code.id, {
                            category: v === AUTOMATIC ? '' : (v as Category),
                          })
                        }
                      >
                        <SelectTrigger
                          className="w-52"
                          aria-label={`${code.code} ${t('einvoice.settings.category')}`}
                          data-testid={`einvoicing-category-${code.code}`}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={AUTOMATIC}>
                            {t('einvoice.category.automatic')}
                          </SelectItem>
                          {CATEGORIES.map((c) => (
                            <SelectItem key={c} value={c}>
                              {t(`einvoice.category.${c}`)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </td>
                    <td className="py-2 pr-3">
                      <Combobox
                        options={reasonOptions}
                        value={reasons ? m.reasonCode : ''}
                        onChange={(reasonCode) => setMapping(code.id, { reasonCode })}
                        disabled={!reasons}
                        clearable
                        aria-label={`${code.code} ${t('einvoice.settings.reasonCode')}`}
                        testId={`einvoicing-reason-code-${code.code}`}
                      />
                    </td>
                    <td className="py-2">
                      <Input
                        value={reasons ? m.reason : ''}
                        maxLength={300}
                        disabled={!reasons}
                        onChange={(e) => setMapping(code.id, { reason: e.target.value })}
                        aria-label={`${code.code} ${t('einvoice.settings.reasonText')}`}
                      />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </CardContent>
      </Card>

      {failure && (
        <p
          role="alert"
          className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {failure}
        </p>
      )}
      <Button
        type="submit"
        className="self-end"
        disabled={busy || !loaded}
        data-testid="einvoicing-save"
      >
        <Save className="h-4 w-4" aria-hidden />
        {t('common.save')}
      </Button>
    </form>
  )
}
