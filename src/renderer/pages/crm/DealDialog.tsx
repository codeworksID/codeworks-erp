/**
 * Create, edit or view a deal: its details, item lines and activities.
 * A won or lost deal is shown read-only.
 */
import { PartyCombobox } from '@renderer/components/documents/PartyCombobox'
import { Button } from '@renderer/components/ui/button'
import { Combobox } from '@renderer/components/ui/combobox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { MoneyInput } from '@renderer/components/ui/money-input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import { Field } from '@renderer/pages/shared/Field'
import { useBaseCurrency } from '@renderer/state/Region'
import type { CrmDealDetail, CrmLead, CrmStage } from '@shared/ipc-modules/crm'
import { type FormEvent, useCallback, useMemo, useState } from 'react'
import { DealLinesEditor, draftOf, type LineDraft, linesToSend } from './DealLinesEditor'
import { CrmStatusBadge, changedOnly, stageLabel, UserField, useAct, useCrmData } from './kit'
import { useCustomers } from './useCustomers'

export interface DealDialogProps {
  /** The deal to open; null creates one. */
  dealId: string | null
  /** Prefill for "New deal" on a lead. */
  lead?: CrmLead | undefined
  stages: readonly CrmStage[]
  onClose: () => void
  onSaved: () => void
}

export function DealDialog(props: DealDialogProps) {
  return props.dealId === null ? (
    <DealForm {...props} deal={null} />
  ) : (
    <ExistingDeal {...props} dealId={props.dealId} />
  )
}

function ExistingDeal(props: DealDialogProps & { dealId: string }) {
  const t = useT()
  const { dealId } = props
  const { data, error } = useCrmData(
    useCallback(() => window.api.call('crm:getDeal', { id: dealId }), [dealId])
  )
  if (data) return <DealForm {...props} deal={data.deal} />
  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('crm.deal.edit')}</DialogTitle>
          <DialogDescription>{t('common.loading')}</DialogDescription>
        </DialogHeader>
        {error && <ErrorNotice message={error} />}
      </DialogContent>
    </Dialog>
  )
}

function DealForm({
  deal,
  lead,
  stages,
  onClose,
  onSaved,
}: DealDialogProps & { deal: CrmDealDetail | null }) {
  const t = useT()
  const f = useFormatters()
  const act = useAct()
  const currency = useBaseCurrency()
  const { customers, addCustomer } = useCustomers()
  const { data: leadData } = useCrmData(useCallback(() => window.api.call('crm:listLeads', {}), []))
  const [title, setTitle] = useState(deal?.title ?? lead?.company ?? lead?.contactName ?? '')
  const [leadId, setLeadId] = useState(deal?.leadId ?? lead?.id ?? '')
  const [customerId, setCustomerId] = useState(deal?.customerId ?? lead?.customerId ?? '')
  const [stageId, setStageId] = useState(deal?.stageId ?? stages[0]?.id ?? '')
  const [expectedValue, setExpectedValue] = useState(deal?.expectedValue ?? '')
  const [closeDate, setCloseDate] = useState(deal?.expectedCloseDate ?? '')
  const [probability, setProbability] = useState(String(deal?.probability ?? 0))
  const [ownerUserId, setOwnerUserId] = useState(deal?.ownerUserId ?? '')
  const [note, setNote] = useState(deal?.note ?? '')
  const [stored] = useState<LineDraft[]>(() => (deal?.lines ?? []).map(draftOf))
  const [lines, setLines] = useState<LineDraft[]>(stored)
  const [saving, setSaving] = useState(false)

  const readOnly = deal !== null && deal.status !== 'open'
  const leadOptions = useMemo(() => {
    const options = (leadData?.leads ?? [])
      .filter((l) => l.status !== 'disqualified' || l.id === deal?.leadId)
      .map((l) => ({
        value: l.id,
        label: l.contactName,
        ...(l.company ? { description: l.company } : {}),
      }))
    // The deal's own lead may belong to somebody else and miss from the list.
    if (deal?.leadId && !options.some((o) => o.value === deal.leadId)) {
      options.unshift({ value: deal.leadId, label: deal.leadName ?? '' })
    }
    return options
  }, [leadData, deal])

  const sendLines = linesToSend(lines)
  const chance = Number(probability)
  const chanceValid = /^\d{1,3}$/.test(probability) && chance <= 100

  async function save(e: FormEvent) {
    e.preventDefault()
    if (saving || !sendLines) return
    setSaving(true)
    const guarded = changedOnly(
      {
        leadId: leadId || null,
        customerId: customerId || null,
        ...(stageId ? { stageId } : {}),
        ...(ownerUserId ? { ownerUserId } : {}),
        lines: sendLines,
      },
      deal && { ...deal, lines: linesToSend(stored) }
    )
    const res = await act(() =>
      window.api.call('crm:saveDeal', {
        ...(deal ? { id: deal.id } : {}),
        title,
        expectedValue: expectedValue || '0',
        expectedCloseDate: closeDate || null,
        probability: chance,
        note,
        ...guarded,
      })
    )
    setSaving(false)
    if (res) onSaved()
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl" data-testid="crm-deal-dialog">
        <form onSubmit={(e) => void save(e)} className="flex min-w-0 flex-col gap-4">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {t(deal ? 'crm.deal.edit' : 'crm.deal.new')}
              {deal && <CrmStatusBadge status={deal.status} />}
            </DialogTitle>
            <DialogDescription>
              {deal?.lostReason
                ? t('crm.deal.lostBecause', { reason: deal.lostReason })
                : t(readOnly ? 'crm.deal.closedBody' : 'crm.deal.body')}
            </DialogDescription>
          </DialogHeader>
          <fieldset
            disabled={readOnly}
            className="flex max-h-[65vh] min-w-0 flex-col gap-4 overflow-y-auto pr-1"
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('crm.deal.title')} required className="sm:col-span-2">
                <Input
                  value={title}
                  maxLength={200}
                  onChange={(e) => setTitle(e.target.value)}
                  data-testid="crm-deal-title"
                />
              </Field>
              <Field label={t('crm.field.lead')}>
                {(p) => (
                  <Combobox
                    {...p}
                    options={leadOptions}
                    value={leadId}
                    onChange={setLeadId}
                    clearable
                    disabled={readOnly}
                    testId="crm-deal-lead"
                  />
                )}
              </Field>
              <Field label={t('crm.field.customer')} hint={t('crm.deal.customerHint')}>
                {(p) => (
                  <PartyCombobox
                    {...p}
                    kind="customer"
                    parties={customers}
                    value={customerId}
                    onChange={setCustomerId}
                    onCreated={addCustomer}
                    clearable
                    disabled={readOnly}
                    testId="crm-deal-customer"
                  />
                )}
              </Field>
              <Field label={t('crm.field.stage')}>
                {(p) => (
                  <Select value={stageId} onValueChange={setStageId} disabled={readOnly}>
                    <SelectTrigger id={p.id} data-testid="crm-deal-stage">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {stages.map((s) => (
                        <SelectItem key={s.id} value={s.id}>
                          {stageLabel(t, { key: s.systemKey, name: s.name })}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>
              <Field label={t('crm.field.expectedValue')}>
                <MoneyInput
                  value={expectedValue}
                  currency={currency}
                  onChange={setExpectedValue}
                  data-testid="crm-deal-value"
                />
              </Field>
              <Field label={t('crm.deal.closeDate')}>
                <Input
                  type="date"
                  value={closeDate}
                  onChange={(e) => setCloseDate(e.target.value)}
                />
              </Field>
              <Field
                label={t('crm.deal.probability')}
                error={chanceValid ? null : t('crm.deal.probabilityError')}
              >
                <Input
                  value={probability}
                  inputMode="numeric"
                  onChange={(e) => setProbability(e.target.value.trim())}
                />
              </Field>
              <UserField
                label={t('crm.field.owner')}
                value={ownerUserId}
                current={deal ? { id: deal.ownerUserId, name: deal.ownerName } : undefined}
                onChange={setOwnerUserId}
                testId="crm-deal-owner"
              />
              <Field label={t('crm.field.note')} className="sm:col-span-2">
                <Input value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} />
              </Field>
            </div>
            {readOnly ? (
              <ul className="divide-y rounded-md border text-sm">
                {deal.lines.map((l) => (
                  <li key={l.id} className="flex justify-between gap-3 px-3 py-2">
                    <span className="min-w-0 truncate">
                      {f.qty(l.qty)} × {l.itemName}
                    </span>
                    <span className="tabular-nums">{f.money(l.lineTotal, currency)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <DealLinesEditor lines={lines} onChange={setLines} />
            )}
            {deal && deal.activities.length > 0 && (
              <section className="flex flex-col gap-2">
                <h3 className="text-sm font-semibold">{t('crm.tab.activities')}</h3>
                <ul className="divide-y rounded-md border text-sm">
                  {deal.activities.map((a) => (
                    <li key={a.id} className="flex justify-between gap-3 px-3 py-2">
                      <span className="min-w-0 truncate">
                        {t(`crm.kind.${a.kind}`)}: {a.subject}
                      </span>
                      <span className="shrink-0 text-muted-foreground">
                        {a.doneAt ? t('crm.activity.done') : f.dateTime(a.dueAtUtc)}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </fieldset>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t(readOnly ? 'common.close' : 'common.cancel')}
            </Button>
            {!readOnly && (
              <Button
                type="submit"
                disabled={saving || title.trim() === '' || !sendLines || !chanceValid}
                data-testid="crm-deal-save"
              >
                {t(saving ? 'common.saving' : 'common.save')}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
