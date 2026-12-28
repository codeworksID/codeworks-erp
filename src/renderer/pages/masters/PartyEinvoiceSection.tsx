/**
 * PartyEinvoiceSection — the customer's e-invoice details inside
 * PartyFormDialog. Saved on their own channel after the customer itself.
 */
import {
  EMPTY_IDENTITY,
  einvoiceRefusal,
  type IdentityDraft,
  type IdentityErrors,
  IdentityFields,
  identityDraft,
  identityErrors,
  identityPayload,
  orNull,
} from '@renderer/components/einvoice/einvoiceUi'
import { Combobox } from '@renderer/components/ui/combobox'
import { Input } from '@renderer/components/ui/input'
import { useT } from '@renderer/i18n/LocaleProvider'
import { cn } from '@renderer/lib/utils'
import { Field } from '@renderer/pages/shared/Field'
import { countries } from '@shared/reference'
import { ChevronDown } from 'lucide-react'
import { useCallback, useState } from 'react'

const COUNTRY_OPTIONS = countries().map((c) => ({ value: c.code, label: `${c.code} · ${c.name}` }))

export interface PartyEinvoiceDraft extends IdentityDraft {
  countryCode: string
  buyerReference: string
}

const EMPTY: PartyEinvoiceDraft = { ...EMPTY_IDENTITY, countryCode: '', buyerReference: '' }

/** State of the section: load on open, check before and save after the customer. */
export function usePartyEinvoice() {
  const t = useT()
  const [draft, setDraft] = useState<PartyEinvoiceDraft>(EMPTY)
  const [dirty, setDirty] = useState(false)
  const [errors, setErrors] = useState<IdentityErrors>({})

  const load = useCallback(async (customerId: string | null) => {
    setDraft(EMPTY)
    setDirty(false)
    setErrors({})
    if (!customerId) return
    try {
      const res = await window.api.call('einvoice:getPartySettings', { customerId })
      if (!res?.ok) return
      setDraft({
        ...identityDraft(res.settings),
        countryCode: res.settings.countryCode ?? '',
        buyerReference: res.settings.buyerReference ?? '',
      })
    } catch {
      // Left empty: nothing is written unless the user changes a field.
    }
  }, [])

  return {
    draft,
    errors,
    load,
    change: (patch: Partial<PartyEinvoiceDraft>) => {
      setDraft((d) => ({ ...d, ...patch }))
      setDirty(true)
    },
    validate: (): boolean => {
      const next = dirty ? identityErrors(t, draft) : {}
      setErrors(next)
      return Object.keys(next).length === 0
    },
    /** Null when saved (or unchanged), else the refusal to show. */
    save: async (customerId: string): Promise<string | null> => {
      if (!dirty) return null
      const res = await window.api.call('einvoice:setPartySettings', {
        customerId,
        ...identityPayload(draft),
        countryCode: draft.countryCode || null,
        buyerReference: orNull(draft.buyerReference),
      })
      if (!res.ok) return einvoiceRefusal(t, res)
      setDirty(false)
      return null
    },
  }
}

export function PartyEinvoiceSection({
  state: { draft, errors, change },
}: {
  state: ReturnType<typeof usePartyEinvoice>
}) {
  const t = useT()
  const [expanded, setExpanded] = useState(false)
  const open = expanded || Object.keys(errors).length > 0
  return (
    <section className="rounded-md border sm:col-span-2" data-testid="customer-einvoice">
      <button
        type="button"
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm font-medium"
        aria-expanded={open}
        onClick={() => setExpanded(!open)}
        data-testid="customer-einvoice-toggle"
      >
        <span>
          {t('einvoice.party.title')}
          <span className="block text-xs font-normal text-muted-foreground">
            {t('einvoice.party.desc')}
          </span>
        </span>
        <ChevronDown
          className={cn('h-4 w-4 shrink-0 transition-transform', open && 'rotate-180')}
          aria-hidden
        />
      </button>
      {open && (
        <div className="grid gap-3 border-t p-3 sm:grid-cols-2">
          <Field label={t('einvoice.party.country')}>
            {(p) => (
              <Combobox
                {...p}
                options={COUNTRY_OPTIONS}
                value={draft.countryCode}
                onChange={(countryCode) => change({ countryCode })}
                clearable
                testId="customer-einvoice-country"
              />
            )}
          </Field>
          <Field
            label={t('einvoice.field.buyerReference')}
            hint={t('einvoice.party.buyerReferenceHint')}
          >
            <Input
              value={draft.buyerReference}
              maxLength={200}
              onChange={(e) => change({ buyerReference: e.target.value })}
              data-testid="customer-einvoice-reference"
            />
          </Field>
          <IdentityFields
            draft={draft}
            errors={errors}
            onChange={change}
            testId="customer-einvoice"
          />
        </div>
      )}
    </section>
  )
}
