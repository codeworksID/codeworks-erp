/**
 * PartyCombobox — searchable customer / supplier picker with
 * "+ Tambah baru" inline create (small dialog → `masters:saveCustomer` /
 * `masters:saveSupplier`; the code is allocated by main).
 *
 * @example
 * <Field label={t('documents.customer')} required>
 *   {(p) => (
 *     <PartyCombobox {...p} kind="customer" parties={customers} value={customerId}
 *       onChange={(id, party) => …} onCreated={(c) => setCustomers((prev) => [...prev, c])} />
 *   )}
 * </Field>
 */

import { Button } from '@renderer/components/ui/button'
import { Combobox, type ComboboxOption } from '@renderer/components/ui/combobox'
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
import { Field } from '@renderer/pages/shared/Field'
import { baseCurrency } from '@renderer/state/Region'
import type { Customer, Supplier } from '@shared/ipc'
import { type FormEvent, useMemo, useState } from 'react'
import { currencyOptions, DEFAULT_PAYMENT_TERMS_DAYS, type PartyKind } from './constants'

/** Customer and Supplier share this shape. */
export type Party = Customer | Supplier

export interface PartyComboboxProps {
  kind: PartyKind
  parties: readonly Party[]
  value: string
  onChange: (partyId: string, party: Party | null) => void
  /** Called after a successful inline create (append it to your list). */
  onCreated?: ((party: Party) => void) | undefined
  /** Show the clear (×) button — for filters. */
  clearable?: boolean | undefined
  /** Hide "+ Tambah baru" (filters). */
  allowCreate?: boolean | undefined
  placeholder?: string | undefined
  disabled?: boolean | undefined
  id?: string | undefined
  'aria-invalid'?: boolean | 'true' | 'false' | undefined
  'aria-describedby'?: string | undefined
  'aria-required'?: boolean | 'true' | 'false' | undefined
  'aria-label'?: string | undefined
  /** Combobox testId root (options: `${testId}-option-${partyId}`). */
  testId?: string | undefined
  className?: string | undefined
}

export function PartyCombobox({
  kind,
  parties,
  value,
  onChange,
  onCreated,
  clearable,
  allowCreate = true,
  placeholder,
  disabled,
  id,
  testId = `${kind}-combobox`,
  className,
  ...aria
}: PartyComboboxProps) {
  const t = useT()
  const [createOpen, setCreateOpen] = useState(false)
  const [initialName, setInitialName] = useState('')

  const options = useMemo<ComboboxOption[]>(
    () =>
      parties.map((p) => ({
        value: p.id,
        label: p.name,
        description: [p.code, p.defaultCurrency !== baseCurrency() ? p.defaultCurrency : null]
          .filter(Boolean)
          .join(' · '),
      })),
    [parties]
  )

  return (
    <>
      <Combobox
        id={id}
        className={className}
        options={options}
        value={value}
        onChange={(v) => onChange(v, parties.find((p) => p.id === v) ?? null)}
        placeholder={
          placeholder ??
          (kind === 'customer' ? t('documents.selectCustomer') : t('documents.selectSupplier'))
        }
        searchPlaceholder={
          kind === 'customer' ? t('documents.searchCustomer') : t('documents.searchSupplier')
        }
        onCreateNew={
          allowCreate
            ? (q) => {
                setInitialName(q)
                setCreateOpen(true)
              }
            : undefined
        }
        createNewLabel={t('documents.createNew')}
        clearable={clearable}
        disabled={disabled}
        testId={testId}
        {...aria}
      />
      {createOpen && (
        <QuickCreatePartyDialog
          kind={kind}
          open={createOpen}
          onOpenChange={setCreateOpen}
          initialName={initialName}
          testId={`${testId}-create-dialog`}
          onCreated={(party) => {
            onCreated?.(party)
            onChange(party.id, party)
          }}
        />
      )}
    </>
  )
}

export interface QuickCreatePartyDialogProps {
  kind: PartyKind
  open: boolean
  onOpenChange: (open: boolean) => void
  initialName?: string | undefined
  onCreated: (party: Party) => void
  testId?: string | undefined
}

/** Minimal "new customer / supplier" dialog. */
export function QuickCreatePartyDialog({
  kind,
  open,
  onOpenChange,
  initialName = '',
  onCreated,
  testId = 'quick-create-party',
}: QuickCreatePartyDialogProps) {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const [name, setName] = useState(initialName)
  const [email, setEmail] = useState('')
  const [phone, setPhone] = useState('')
  const [currency, setCurrency] = useState(baseCurrency())
  const [terms, setTerms] = useState(String(DEFAULT_PAYMENT_TERMS_DAYS))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [submitted, setSubmitted] = useState(false)

  const nameError = submitted && name.trim() === '' ? t('documents.error.nameRequired') : null
  const termsNum = Number(terms)
  const termsError =
    submitted && terms.trim() !== '' && (!Number.isInteger(termsNum) || termsNum < 0)
      ? t('documents.error.termsInvalid')
      : null

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setSubmitted(true)
    if (name.trim() === '') return
    if (terms.trim() !== '' && (!Number.isInteger(termsNum) || termsNum < 0)) return
    setBusy(true)
    setError(null)
    const payload = {
      name: name.trim(),
      defaultCurrency: currency,
      ...(email.trim() ? { email: email.trim() } : {}),
      ...(phone.trim() ? { phone: phone.trim() } : {}),
      paymentTermsDays: terms.trim() === '' ? null : termsNum,
    }
    try {
      const res =
        kind === 'customer'
          ? await window.api.saveCustomer(payload)
          : await window.api.saveSupplier(payload)
      if (!res.ok) {
        setError(plainError(res))
        return
      }
      const party = 'customer' in res ? res.customer : (res as { supplier: Supplier }).supplier
      toast?.({
        title:
          kind === 'customer'
            ? t('documents.newParty.createdCustomer', { name: party.name })
            : t('documents.newParty.createdSupplier', { name: party.name }),
      })
      onCreated(party)
      onOpenChange(false)
    } catch (err) {
      setError(plainError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="sm:max-w-md" data-testid={testId}>
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4" noValidate>
          <DialogHeader>
            <DialogTitle>
              {kind === 'customer'
                ? t('documents.newParty.customerTitle')
                : t('documents.newParty.supplierTitle')}
            </DialogTitle>
            <DialogDescription>{t('documents.newParty.description')}</DialogDescription>
          </DialogHeader>
          <Field label={t('documents.newParty.name')} required error={nameError}>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoFocus
              data-testid={`${testId}-name`}
            />
          </Field>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={t('documents.newParty.email')}>
              <Input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                data-testid={`${testId}-email`}
              />
            </Field>
            <Field label={t('documents.newParty.phone')}>
              <Input
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                data-testid={`${testId}-phone`}
              />
            </Field>
            <Field label={t('documents.newParty.currency')}>
              <Select value={currency} onValueChange={setCurrency}>
                <SelectTrigger data-testid={`${testId}-currency`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {currencyOptions().map((c) => (
                    <SelectItem key={c} value={c}>
                      {c}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field
              label={t('documents.newParty.paymentTerms')}
              error={termsError}
              hint={t('documents.newParty.paymentTermsHint')}
            >
              <Input
                inputMode="numeric"
                value={terms}
                onChange={(e) => setTerms(e.target.value)}
                data-testid={`${testId}-terms`}
              />
            </Field>
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={busy} data-testid={`${testId}-submit`}>
              {t('documents.newParty.create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
