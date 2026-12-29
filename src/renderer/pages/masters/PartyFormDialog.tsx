/**
 * PartyFormDialog — create / edit a customer or supplier.
 *
 * Fields: code (blank ⇒ main allocates from the sequence; a non-consuming
 * suggestion is shown as placeholder), name, email, phone, address,
 * default currency, NPWP, payment terms (days; blank ⇒ 30). Customers
 * also carry their Coretax e-Faktur identity: ID type (NPWP / NIK /
 * passport / other), country, branch NITKU and PPN-collector status.
 *
 * A real <form>: Enter submits, Ctrl+S saves, "Simpan & Baru" keeps the
 * dialog open with a fresh draft. Duplicate code / NPWP errors from main
 * land on the offending field.
 */

import { currencyOptions } from '@renderer/components/documents/constants'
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
import { peekNextCode } from '@renderer/lib/sequenceUtils'
import { cn } from '@renderer/lib/utils'
import { Field } from '@renderer/pages/shared/Field'
import { baseCurrency, useRegion } from '@renderer/state/Region'
import { type BuyerIdType, NITKU_RE, type PpnCollectorKind } from '@shared/efaktur'
import { isEmailOrBlank, type MastersSaveCustomerRequest } from '@shared/ipc'
import { RefreshCw } from 'lucide-react'
import { type KeyboardEvent, useCallback, useEffect, useState } from 'react'
import { PartyEinvoiceSection, usePartyEinvoice } from './PartyEinvoiceSection'
import { adapterFor, DEFAULT_PAYMENT_TERMS_DAYS, type Party, type PartyKind } from './partyConfig'

/** Currencies a party can default to (IDR base + the seeded foreign one). */

interface Draft {
  id?: string | undefined
  code: string
  name: string
  email: string
  phone: string
  address: string
  defaultCurrency: string
  taxId: string
  paymentTermsDays: string
  /** Coretax buyer identity (customers only); '' = default / none. */
  taxIdType?: string
  taxCountry?: string
  nitku?: string
  ppnCollector?: string
}

/** A function: the company's currency is known only after sign-in. */
const emptyDraft = (): Draft => ({
  code: '',
  name: '',
  email: '',
  phone: '',
  address: '',
  defaultCurrency: baseCurrency(),
  taxId: '',
  paymentTermsDays: '',
})

function draftFrom(p: Party | null | undefined): Draft {
  if (!p) return { ...emptyDraft() }
  return {
    id: p.id,
    code: p.code,
    name: p.name,
    email: p.email ?? '',
    phone: p.phone ?? '',
    address: p.address ?? '',
    defaultCurrency: p.defaultCurrency,
    taxId: p.taxId ?? '',
    paymentTermsDays:
      p.paymentTermsDays === null || p.paymentTermsDays === undefined
        ? ''
        : String(p.paymentTermsDays),
    ...('taxIdType' in p
      ? {
          taxIdType: p.taxIdType ?? '',
          taxCountry: p.taxCountry ?? '',
          nitku: p.nitku ?? '',
          ppnCollector: p.ppnCollector ?? '',
        }
      : {}),
  }
}

/**
 * i18n key labelling a customer's `taxId` by its ID type (null / 'tin' ⇒
 * NPWP). Shared with the party detail page.
 */
export function taxIdLabelKey(type: string | null | undefined): string {
  if (type === 'nik') return 'masters.form.taxIdNumber.nik'
  if (type === 'passport') return 'masters.form.taxIdNumber.passport'
  if (type === 'other') return 'masters.form.taxIdNumber.other'
  return 'masters.form.npwp'
}

/** Build the save payload from a draft (pure; exported for tests). */
export function buildPartyPayload(
  draft: Draft,
  kind: PartyKind = 'customer'
): MastersSaveCustomerRequest {
  const payload: MastersSaveCustomerRequest = {
    code: draft.code.trim(),
    name: draft.name.trim(),
  }
  if (draft.id) payload.id = draft.id
  // On an edit an emptied field is sent too, or the old value would stay.
  if (draft.id || draft.taxId.trim()) payload.taxId = draft.taxId.trim()
  if (draft.id || draft.email.trim()) payload.email = draft.email.trim()
  if (draft.id || draft.phone.trim()) payload.phone = draft.phone.trim()
  if (draft.id || draft.address.trim()) payload.address = draft.address.trim()
  if (draft.defaultCurrency) payload.defaultCurrency = draft.defaultCurrency
  const terms = draft.paymentTermsDays.trim()
  if (terms !== '') payload.paymentTermsDays = Number.parseInt(terms, 10)
  else if (draft.id) payload.paymentTermsDays = null
  if (kind === 'customer') {
    // Coretax buyer identity: sent when set; a blank field clears on edit.
    // Country only applies to passport / other IDs and the branch NITKU
    // only to NPWP buyers, so a value left over from another type clears.
    const idType = draft.taxIdType ?? ''
    if (idType) payload.taxIdType = idType as BuyerIdType
    else if (draft.id) payload.taxIdType = null
    const effective = idType || 'tin'
    const country =
      effective === 'passport' || effective === 'other'
        ? (draft.taxCountry ?? '').trim().toUpperCase()
        : ''
    if (country) payload.taxCountry = country
    else if (draft.id) payload.taxCountry = null
    const nitku = effective === 'tin' ? (draft.nitku ?? '').replace(/\D/g, '') : ''
    if (nitku) payload.nitku = nitku
    else if (draft.id) payload.nitku = null
    const collector = draft.ppnCollector ?? ''
    if (collector) payload.ppnCollector = collector as PpnCollectorKind
    else if (draft.id) payload.ppnCollector = null
  }
  return payload
}

export interface PartyFormDialogProps {
  kind: PartyKind
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Party to edit; null/undefined = create. */
  party?: Party | null | undefined
  /** Called after every successful save. */
  onSaved?: (party: Party) => void
  /** Called when the user asks to soft-delete (edit mode only). */
  onRequestDelete?: ((party: Party) => void) | undefined
}

export function PartyFormDialog({
  kind,
  open,
  onOpenChange,
  party,
  onSaved,
  onRequestDelete,
}: PartyFormDialogProps) {
  const t = useT()
  const region = useRegion()
  const isId = region.country === 'ID'
  const toast = useOptionalToast()?.toast
  const adapter = adapterFor(kind)
  const [draft, setDraft] = useState<Draft>(() => draftFrom(party))
  const [suggestedCode, setSuggestedCode] = useState<string | null>(null)
  const [errors, setErrors] = useState<{
    code?: string
    name?: string
    email?: string
    taxId?: string
    terms?: string
    taxCountry?: string
    nitku?: string
  }>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [formKey, setFormKey] = useState(0)
  const isEdit = Boolean(draft.id)
  const einvoice = usePartyEinvoice()
  const loadEinvoice = einvoice.load

  const resetForNew = useCallback(() => {
    setFormKey((n) => n + 1)
    setDraft({ ...emptyDraft() })
    setErrors({})
    setFormError(null)
    setSuggestedCode(null)
    void loadEinvoice(null)
    void peekNextCode(adapter.sequence).then((code) => setSuggestedCode(code))
  }, [adapter.sequence, loadEinvoice])

  // Re-seed whenever the dialog opens.
  useEffect(() => {
    if (!open) return
    if (party) {
      setDraft(draftFrom(party))
      setErrors({})
      setFormError(null)
      void loadEinvoice(kind === 'customer' ? party.id : null)
    } else {
      resetForNew()
    }
  }, [open, party, resetForNew, kind, loadEinvoice])

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((prev) => ({ ...prev, [key]: value }))
  const taxIdType = kind === 'customer' ? draft.taxIdType || 'tin' : 'tin'

  const validate = (): boolean => {
    const next: typeof errors = {}
    if (!draft.name.trim()) next.name = t('masters.form.nameRequired')
    if (isEdit && !draft.code.trim()) next.code = t('masters.form.codeRequired')
    if (!isEmailOrBlank(draft.email)) next.email = t('company.err.email')
    const terms = draft.paymentTermsDays.trim()
    if (terms !== '' && (!/^\d{1,4}$/.test(terms) || Number(terms) > 3650)) {
      next.terms = t('masters.form.termsInvalid')
    }
    // Only the fields the chosen ID type shows (hidden ones are not sent).
    const country = (draft.taxCountry ?? '').trim()
    if (
      (taxIdType === 'passport' || taxIdType === 'other') &&
      country &&
      !/^[A-Za-z]{2,3}$/.test(country)
    ) {
      next.taxCountry = t('masters.form.countryInvalid')
    }
    const nitku = (draft.nitku ?? '').trim()
    if (taxIdType === 'tin' && nitku && !NITKU_RE.test(nitku.replace(/\D/g, ''))) {
      next.nitku = t('masters.form.nitkuInvalid')
    }
    setErrors(next)
    return Object.keys(next).length === 0
  }

  const save = async (andNew: boolean) => {
    if (saving) return
    const valid = validate()
    if (!einvoice.validate() || !valid) return
    setSaving(true)
    setFormError(null)
    try {
      const res = await adapter.save(buildPartyPayload(draft, kind))
      if (!res.ok) {
        if (
          res.code === 'MASTERS_CUSTOMER_CODE_EXISTS' ||
          res.code === 'MASTERS_SUPPLIER_CODE_EXISTS'
        ) {
          setErrors((e) => ({ ...e, code: t('masters.codeDuplicate') }))
        } else if (res.code === 'MASTERS_DUPLICATE_TAX_ID') {
          setErrors((e) => ({
            ...e,
            taxId:
              taxIdType === 'tin' ? t('masters.taxIdDuplicate') : t('masters.form.idDuplicate'),
          }))
        } else {
          setFormError(plainError(res))
        }
        return
      }
      toast?.({ title: t('masters.form.saved', { name: res.party.name }) })
      onSaved?.(res.party)
      const refused = await einvoice.save(res.party.id)
      if (refused) {
        // The customer itself is saved: a retry must update it, not add another.
        setDraft(draftFrom(res.party))
        setFormError(t('einvoice.party.saveFailed', { detail: refused }))
        return
      }
      if (andNew) resetForNew()
      else onOpenChange(false)
    } catch (err) {
      setFormError(plainError(err))
    } finally {
      setSaving(false)
    }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault()
      void save(false)
    }
  }

  // Customers pick an ID type; the number field is labelled to match.
  const taxIdLabel = isId && taxIdType !== 'tin' ? t(taxIdLabelKey(taxIdType)) : region.taxIdLabel

  // A nudge, not a refusal: the number may be typed as it was handed over.
  const taxIdDigits = draft.taxId.replace(/\D/g, '').length
  const oddNpwp =
    isId && taxIdType === 'tin' && draft.taxId.trim() !== '' && ![15, 16].includes(taxIdDigits)

  const title =
    kind === 'customer'
      ? isEdit
        ? t('masters.editCustomer')
        : t('masters.newCustomer')
      : isEdit
        ? t('masters.editSupplier')
        : t('masters.newSupplier')
  const description =
    kind === 'customer'
      ? isEdit
        ? t('masters.form.editCustomerDesc')
        : t('masters.newCustomerDesc')
      : isEdit
        ? t('masters.form.editSupplierDesc')
        : t('masters.newSupplierDesc')

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-xl max-h-[90vh] overflow-y-auto"
        formKey={formKey}
        data-testid={`${kind}-form-dialog`}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3 py-1 sm:grid-cols-2"
          noValidate
          onKeyDown={onKeyDown}
          onSubmit={(e) => {
            e.preventDefault()
            void save(false)
          }}
        >
          <Field
            label={
              <span className="inline-flex items-center gap-2">
                {t('masters.code')}
                {!isEdit && (
                  <span className="inline-flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-[0.6875rem] font-medium text-primary">
                    {t('masters.autoCode')}
                  </span>
                )}
              </span>
            }
            error={errors.code}
            hint={isEdit ? undefined : t('masters.form.codeHint')}
          >
            {(p) => (
              <div className="relative flex items-center">
                <Input
                  {...p}
                  value={draft.code}
                  onChange={(e) => set('code', e.target.value)}
                  className={cn('font-mono', !isEdit && 'pr-9')}
                  placeholder={isEdit ? undefined : (suggestedCode ?? '')}
                  data-testid={`${kind}-code-input`}
                />
                {!isEdit && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="absolute right-1 h-7 w-7 text-muted-foreground hover:bg-transparent hover:text-primary"
                    title={t('masters.regenerateCode')}
                    aria-label={t('masters.regenerateCode')}
                    data-testid={`${kind}-code-suggest`}
                    onClick={() => {
                      void peekNextCode(adapter.sequence).then((code) => {
                        setSuggestedCode(code)
                        set('code', '')
                      })
                    }}
                  >
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden />
                  </Button>
                )}
              </div>
            )}
          </Field>
          <Field label={t('masters.name')} required error={errors.name}>
            <Input
              value={draft.name}
              onChange={(e) => set('name', e.target.value)}
              data-testid={`${kind}-name-input`}
              autoFocus
            />
          </Field>
          <Field label={t('masters.email')} error={errors.email}>
            <Input
              type="email"
              value={draft.email}
              onChange={(e) => set('email', e.target.value)}
            />
          </Field>
          <Field label={t('masters.phone')}>
            <Input value={draft.phone} onChange={(e) => set('phone', e.target.value)} />
          </Field>
          <Field label={t('masters.address')} className="sm:col-span-2">
            <textarea
              value={draft.address}
              onChange={(e) => set('address', e.target.value)}
              rows={2}
              className="flex w-full rounded-md border border-input bg-card px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </Field>
          {isId && kind === 'customer' && (
            <Field label={t('masters.form.taxIdType')}>
              {(p) => (
                <Select value={draft.taxIdType || 'tin'} onValueChange={(v) => set('taxIdType', v)}>
                  <SelectTrigger id={p.id} data-testid="customer-taxidtype-select">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="tin">{t('masters.form.taxIdType.tin')}</SelectItem>
                    <SelectItem value="nik">{t('masters.form.taxIdType.nik')}</SelectItem>
                    <SelectItem value="passport">{t('masters.form.taxIdType.passport')}</SelectItem>
                    <SelectItem value="other">{t('masters.form.taxIdType.other')}</SelectItem>
                  </SelectContent>
                </Select>
              )}
            </Field>
          )}
          <Field
            label={taxIdLabel}
            error={errors.taxId}
            hint={
              oddNpwp && (
                <span className="text-amber-700 dark:text-amber-400" data-testid="npwp-warning">
                  {t('company.err.npwp')}
                </span>
              )
            }
          >
            <Input
              value={draft.taxId}
              onChange={(e) => set('taxId', e.target.value)}
              data-testid={`${kind}-taxid-input`}
              placeholder={isId && taxIdType === 'tin' ? '00.000.000.0-000.000' : undefined}
            />
          </Field>
          {isId && kind === 'customer' && (taxIdType === 'passport' || taxIdType === 'other') && (
            <Field
              label={t('masters.form.taxCountry')}
              error={errors.taxCountry}
              hint={t('masters.form.taxCountryHint')}
            >
              <Input
                value={draft.taxCountry ?? ''}
                onChange={(e) => set('taxCountry', e.target.value.toUpperCase())}
                maxLength={3}
                placeholder="SGP"
                data-testid="customer-taxcountry-input"
              />
            </Field>
          )}
          {isId && kind === 'customer' && taxIdType === 'tin' && (
            <Field
              label={t('masters.form.nitku')}
              error={errors.nitku}
              hint={t('masters.form.nitkuHint')}
            >
              <Input
                value={draft.nitku ?? ''}
                onChange={(e) => set('nitku', e.target.value)}
                inputMode="numeric"
                maxLength={30}
                data-testid="customer-nitku-input"
              />
            </Field>
          )}
          {isId && kind === 'customer' && (
            <Field label={t('masters.form.ppnCollector')}>
              {(p) => (
                <Select
                  value={draft.ppnCollector || 'none'}
                  onValueChange={(v) => set('ppnCollector', v === 'none' ? '' : v)}
                >
                  <SelectTrigger id={p.id} data-testid="customer-ppncollector-select">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">{t('masters.form.ppnCollector.none')}</SelectItem>
                    <SelectItem value="government">
                      {t('masters.form.ppnCollector.government')}
                    </SelectItem>
                    <SelectItem value="other">{t('masters.form.ppnCollector.other')}</SelectItem>
                  </SelectContent>
                </Select>
              )}
            </Field>
          )}
          <Field
            label={t('masters.form.paymentTerms')}
            error={errors.terms}
            hint={t('masters.form.paymentTermsHint', { days: DEFAULT_PAYMENT_TERMS_DAYS })}
          >
            <Input
              type="number"
              min={0}
              max={3650}
              inputMode="numeric"
              value={draft.paymentTermsDays}
              onChange={(e) => set('paymentTermsDays', e.target.value)}
              placeholder={String(DEFAULT_PAYMENT_TERMS_DAYS)}
              data-testid={`${kind}-terms-input`}
            />
          </Field>
          <Field label={t('masters.defaultCurrency')}>
            {(p) => (
              <Select
                value={draft.defaultCurrency}
                onValueChange={(v) => set('defaultCurrency', v)}
              >
                <SelectTrigger id={p.id}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {currencyOptions(draft.defaultCurrency).map((c) => (
                    <SelectItem key={c} value={c}>
                      {c}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>

          {kind === 'customer' && <PartyEinvoiceSection state={einvoice} />}

          {formError && (
            <div
              role="alert"
              className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive sm:col-span-2"
            >
              {formError}
            </div>
          )}

          <DialogFooter className="flex flex-wrap gap-2 pt-3 sm:col-span-2">
            {isEdit && party && onRequestDelete && (
              <Button
                type="button"
                variant="destructive"
                className="sm:mr-auto"
                onClick={() => onRequestDelete(party)}
                disabled={saving}
                data-testid={`${kind}-soft-delete`}
              >
                {t('masters.softDelete')}
              </Button>
            )}
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            {!isEdit && (
              <Button
                type="button"
                variant="outline"
                disabled={saving}
                onClick={() => void save(true)}
                data-testid={`${kind}-save-new`}
              >
                {t('masters.form.saveAndNew')}
              </Button>
            )}
            <Button type="submit" disabled={saving} data-testid={`${kind}-save`}>
              {saving ? t('common.saving') : t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
