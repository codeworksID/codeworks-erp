/** Create or edit a lead. */
import { PartyCombobox } from '@renderer/components/documents/PartyCombobox'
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
import { useT } from '@renderer/i18n/LocaleProvider'
import { Field } from '@renderer/pages/shared/Field'
import type { CrmLead } from '@shared/ipc-modules/crm'
import { type FormEvent, useState } from 'react'
import { changedOnly, LEAD_STATUSES, UserField, useAct } from './kit'
import { useCustomers } from './useCustomers'

export function LeadDialog({
  lead,
  onClose,
  onSaved,
}: {
  lead: CrmLead | null
  onClose: () => void
  onSaved: () => void
}) {
  const t = useT()
  const act = useAct()
  const { customers, addCustomer } = useCustomers()
  const [form, setForm] = useState({
    contactName: lead?.contactName ?? '',
    company: lead?.company ?? '',
    email: lead?.email ?? '',
    phone: lead?.phone ?? '',
    source: lead?.source ?? '',
    note: lead?.note ?? '',
  })
  const [status, setStatus] = useState<CrmLead['status']>(lead?.status ?? 'new')
  const [customerId, setCustomerId] = useState(lead?.customerId ?? '')
  const [ownerUserId, setOwnerUserId] = useState(lead?.ownerUserId ?? '')
  const [saving, setSaving] = useState(false)

  const text = (key: keyof typeof form, maxLength: number, type = 'text') => (
    <Input
      type={type}
      value={form[key]}
      maxLength={maxLength}
      onChange={(e) => setForm((prev) => ({ ...prev, [key]: e.target.value }))}
      data-testid={`crm-lead-${key}`}
    />
  )

  async function save(e: FormEvent) {
    e.preventDefault()
    if (saving) return
    setSaving(true)
    const guarded = changedOnly(
      {
        customerId: customerId || null,
        ...(ownerUserId ? { ownerUserId } : {}),
        ...(status === 'converted' ? {} : { status }),
      },
      lead
    )
    const res = await act(() =>
      window.api.call('crm:saveLead', {
        ...(lead ? { id: lead.id } : {}),
        ...form,
        email: form.email.trim() || null,
        ...guarded,
      })
    )
    setSaving(false)
    if (res) onSaved()
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl" data-testid="crm-lead-dialog">
        <form onSubmit={(e) => void save(e)} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{t(lead ? 'crm.lead.edit' : 'crm.lead.new')}</DialogTitle>
            <DialogDescription>{t('crm.lead.body')}</DialogDescription>
          </DialogHeader>
          <div className="grid max-h-[65vh] gap-3 overflow-y-auto pr-1 sm:grid-cols-2">
            <Field label={t('crm.lead.contactName')} required>
              {text('contactName', 200)}
            </Field>
            <Field label={t('crm.lead.company')}>{text('company', 200)}</Field>
            <Field label={t('crm.lead.email')}>{text('email', 200, 'email')}</Field>
            <Field label={t('crm.lead.phone')}>{text('phone', 50)}</Field>
            <Field label={t('crm.lead.source')} hint={t('crm.lead.sourceHint')}>
              {text('source', 100)}
            </Field>
            <Field label={t('crm.field.status')}>
              {(p) => (
                <Select
                  value={status}
                  onValueChange={(v) => setStatus(v as CrmLead['status'])}
                  disabled={lead?.status === 'converted'}
                >
                  <SelectTrigger id={p.id} data-testid="crm-lead-status">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {LEAD_STATUSES.filter((s) => s !== 'converted' || lead?.status === s).map(
                      (s) => (
                        <SelectItem key={s} value={s}>
                          {t(`crm.status.${s}`)}
                        </SelectItem>
                      )
                    )}
                  </SelectContent>
                </Select>
              )}
            </Field>
            <Field label={t('crm.field.customer')} hint={t('crm.lead.customerHint')}>
              {(p) => (
                <PartyCombobox
                  {...p}
                  kind="customer"
                  parties={customers}
                  value={customerId}
                  onChange={setCustomerId}
                  onCreated={addCustomer}
                  clearable
                  testId="crm-lead-customer"
                />
              )}
            </Field>
            <UserField
              label={t('crm.field.owner')}
              value={ownerUserId}
              current={lead ? { id: lead.ownerUserId, name: lead.ownerName } : undefined}
              onChange={setOwnerUserId}
              testId="crm-lead-owner"
            />
            <Field label={t('crm.field.note')} className="sm:col-span-2">
              {text('note', 2000)}
            </Field>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              disabled={saving || form.contactName.trim() === ''}
              data-testid="crm-lead-save"
            >
              {t(saving ? 'common.saving' : 'common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
