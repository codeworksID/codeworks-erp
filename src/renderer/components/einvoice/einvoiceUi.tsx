/**
 * Pieces shared by the e-invoice screens: refusal messages, the format
 * picker, and the identifier and address fields of a seller or buyer.
 */

import { Combobox } from '@renderer/components/ui/combobox'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useT } from '@renderer/i18n/LocaleProvider'
import { plainError } from '@renderer/lib/plainError'
import { Field } from '@renderer/pages/shared/Field'
import {
  checkIdentifier,
  EAS_CODES,
  EINVOICE_FORMATS,
  type EinvoiceFormat,
  ICD_CODES,
} from '@shared/einvoice'

type T = ReturnType<typeof useT>

export const FORMAT_NAMES: Readonly<Record<EinvoiceFormat, string>> = {
  'peppol-bis-3': 'Peppol BIS Billing 3.0',
  'pint-sg': 'PINT SG (Singapore)',
  'pint-aunz': 'PINT A-NZ (Australia, New Zealand)',
}

/** Names of the schemes a company is likely to pick; the rest show their code. */
const SCHEME_NAMES: Readonly<Record<string, string>> = {
  '0002': 'FR SIREN',
  '0007': 'SE Organisationsnummer',
  '0009': 'FR SIRET',
  '0060': 'DUNS',
  '0088': 'GLN',
  '0106': 'NL KvK',
  '0151': 'AU ABN',
  '0183': 'CH UID',
  '0184': 'DK CVR',
  '0190': 'NL OIN',
  '0192': 'NO Organisasjonsnummer',
  '0195': 'SG UEN',
  '0199': 'LEI',
  '0204': 'DE Leitweg-ID',
  '0208': 'BE KBO/BCE',
  '0211': 'IT Partita IVA',
  '9910': 'HU VAT',
  '9914': 'AT VAT',
  '9920': 'ES VAT',
  '9925': 'BE VAT',
  '9926': 'BG VAT',
  '9927': 'CH VAT',
  '9928': 'CY VAT',
  '9929': 'CZ VAT',
  '9930': 'DE VAT',
  '9931': 'EE VAT',
  '9932': 'GB VAT',
  '9933': 'GR VAT',
  '9934': 'HR VAT',
  '9935': 'IE VAT',
  '9937': 'LT VAT',
  '9938': 'LU VAT',
  '9939': 'LV VAT',
  '9943': 'MT VAT',
  '9944': 'NL VAT',
  '9945': 'PL VAT',
  '9946': 'PT VAT',
  '9947': 'RO VAT',
  '9949': 'SI VAT',
  '9950': 'SK VAT',
  '9957': 'FR VAT',
}

const schemeOptions = (codes: readonly string[]) =>
  codes.map((code) => ({
    value: code,
    label: SCHEME_NAMES[code] ? `${code} · ${SCHEME_NAMES[code]}` : code,
  }))
const EAS_OPTIONS = schemeOptions(EAS_CODES)
const ICD_OPTIONS = schemeOptions(ICD_CODES)

/** Translated refusal; codes without a translation keep the engine's message. */
export function einvoiceRefusal(t: T, res: { code: string; message: string }): string {
  const key = `einvoice.err.${res.code}`
  const detail = res.message.includes(': ') ? res.message.slice(res.message.indexOf(': ') + 2) : ''
  const text = t(key, { detail })
  return text === key ? plainError(res) : text
}

export function FormatSelect({
  id,
  value,
  onChange,
  testId,
}: {
  id?: string | undefined
  value: EinvoiceFormat
  onChange: (format: EinvoiceFormat) => void
  testId: string
}) {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as EinvoiceFormat)}>
      <SelectTrigger id={id} data-testid={testId}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {EINVOICE_FORMATS.map((format) => (
          <SelectItem key={format} value={format}>
            {FORMAT_NAMES[format]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/** The identifier and address fields a seller and a buyer have in common. */
export interface IdentityDraft {
  endpointScheme: string
  endpointId: string
  vatId: string
  legalId: string
  legalIdScheme: string
  street: string
  city: string
  postalCode: string
}

export const EMPTY_IDENTITY: IdentityDraft = {
  endpointScheme: '',
  endpointId: '',
  vatId: '',
  legalId: '',
  legalIdScheme: '',
  street: '',
  city: '',
  postalCode: '',
}

export const IDENTITY_KEYS = Object.keys(EMPTY_IDENTITY) as Array<keyof IdentityDraft>

/** Blank input is stored as null. */
export const orNull = (value: string): string | null => value.trim() || null

/** Blank fields as '' for the inputs. */
export function identityDraft(
  source: Readonly<Record<keyof IdentityDraft, string | null>>
): IdentityDraft {
  return Object.fromEntries(
    IDENTITY_KEYS.map((k) => [k, source[k] ?? ''])
  ) as unknown as IdentityDraft
}

export function identityPayload(draft: IdentityDraft): Record<keyof IdentityDraft, string | null> {
  return Object.fromEntries(IDENTITY_KEYS.map((k) => [k, orNull(draft[k])])) as Record<
    keyof IdentityDraft,
    string | null
  >
}

export type IdentityErrors = Partial<Record<'endpointId' | 'vatId' | 'legalId', string>>

const ENDPOINT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/
const VAT_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/

/** The checks main repeats, so a typo shows up on its own field. */
export function identityErrors(t: T, draft: IdentityDraft): IdentityErrors {
  const errors: IdentityErrors = {}
  const endpoint = draft.endpointId.trim()
  if ((draft.endpointScheme === '') !== (endpoint === '')) {
    errors.endpointId = t('einvoice.field.endpointPair')
  } else if (endpoint && !ENDPOINT_RE.test(endpoint)) {
    errors.endpointId = t('einvoice.field.invalidId')
  } else if (endpoint && !checkIdentifier(draft.endpointScheme, endpoint)) {
    errors.endpointId = t('einvoice.field.checkDigit')
  }
  const legal = draft.legalId.trim()
  if (legal && !ENDPOINT_RE.test(legal)) errors.legalId = t('einvoice.field.invalidId')
  else if (legal && !checkIdentifier(draft.legalIdScheme, legal)) {
    errors.legalId = t('einvoice.field.checkDigit')
  }
  if (draft.vatId.trim() && !VAT_RE.test(draft.vatId.trim())) {
    errors.vatId = t('einvoice.field.invalidId')
  }
  return errors
}

/** Grid children: endpoint, VAT id, legal id and address inputs. */
export function IdentityFields({
  draft,
  errors,
  onChange,
  testId,
}: {
  draft: IdentityDraft
  errors: IdentityErrors
  onChange: (patch: Partial<IdentityDraft>) => void
  testId: string
}) {
  const t = useT()
  const input = (key: keyof IdentityDraft, maxLength: number) => (
    <Input
      value={draft[key]}
      maxLength={maxLength}
      onChange={(e) => onChange({ [key]: e.target.value })}
      data-testid={`${testId}-${key}`}
    />
  )
  const scheme = (key: 'endpointScheme' | 'legalIdScheme', options: typeof EAS_OPTIONS) => (
    <Field label={t(`einvoice.field.${key}`)}>
      {(p) => (
        <Combobox
          {...p}
          options={options}
          value={draft[key]}
          onChange={(value) => onChange({ [key]: value })}
          placeholder={t('einvoice.field.scheme')}
          clearable
          testId={`${testId}-${key}`}
        />
      )}
    </Field>
  )
  return (
    <>
      {scheme('endpointScheme', EAS_OPTIONS)}
      <Field
        label={t('einvoice.field.endpointId')}
        error={errors.endpointId}
        hint={t('einvoice.field.endpointHint')}
      >
        {input('endpointId', 100)}
      </Field>
      {scheme('legalIdScheme', ICD_OPTIONS)}
      <Field label={t('einvoice.field.legalId')} error={errors.legalId}>
        {input('legalId', 100)}
      </Field>
      <Field label={t('einvoice.field.vatId')} error={errors.vatId}>
        {input('vatId', 40)}
      </Field>
      <Field label={t('einvoice.field.street')}>{input('street', 200)}</Field>
      <Field label={t('einvoice.field.city')}>{input('city', 100)}</Field>
      <Field label={t('einvoice.field.postalCode')}>{input('postalCode', 20)}</Field>
    </>
  )
}
