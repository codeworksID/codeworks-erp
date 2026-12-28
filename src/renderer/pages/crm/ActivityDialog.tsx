/** Create or edit a call, meeting or task. */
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useT } from '@renderer/i18n/LocaleProvider'
import { Field } from '@renderer/pages/shared/Field'
import type { CrmActivity } from '@shared/ipc-modules/crm'
import { type FormEvent, useCallback, useMemo, useState } from 'react'
import {
  ACTIVITY_KINDS,
  changedOnly,
  fromDateTimeInput,
  toDateTimeInput,
  UserField,
  useAct,
  useCrmData,
} from './kit'

/** One picker holds both kinds of record: `lead:<id>` or `deal:<id>`. */
const refOf = (a: CrmActivity | null) =>
  a?.leadId ? `lead:${a.leadId}` : a?.dealId ? `deal:${a.dealId}` : ''

export function ActivityDialog({
  activity,
  onClose,
  onSaved,
}: {
  activity: CrmActivity | null
  onClose: () => void
  onSaved: () => void
}) {
  const t = useT()
  const act = useAct()
  const { data: leads } = useCrmData(useCallback(() => window.api.call('crm:listLeads', {}), []))
  const { data: deals } = useCrmData(useCallback(() => window.api.call('crm:listDeals', {}), []))
  const [kind, setKind] = useState<CrmActivity['kind']>(activity?.kind ?? 'call')
  const [subject, setSubject] = useState(activity?.subject ?? '')
  const [due, setDue] = useState(toDateTimeInput(activity?.dueAtUtc ?? null))
  const [remind, setRemind] = useState(toDateTimeInput(activity?.remindAtUtc ?? null))
  const [related, setRelated] = useState(refOf(activity))
  const [assignedUserId, setAssignedUserId] = useState(activity?.assignedUserId ?? '')
  const [note, setNote] = useState(activity?.note ?? '')
  const [saving, setSaving] = useState(false)

  const options = useMemo(() => {
    const list = [
      ...(leads?.leads ?? []).map((l) => ({
        value: `lead:${l.id}`,
        label: l.contactName,
        description: t('crm.field.lead'),
      })),
      ...(deals?.deals ?? []).map((d) => ({
        value: `deal:${d.id}`,
        label: d.title,
        description: t('crm.field.deal'),
      })),
    ]
    const current = refOf(activity)
    if (current && !list.some((o) => o.value === current)) {
      list.unshift({ value: current, label: activity?.relatedLabel ?? '', description: '' })
    }
    return list
  }, [leads, deals, activity, t])

  const dueAtUtc = fromDateTimeInput(due)
  const remindAtUtc = fromDateTimeInput(remind)
  const remindLate = dueAtUtc !== null && remindAtUtc !== null && remindAtUtc > dueAtUtc

  async function save(e: FormEvent) {
    e.preventDefault()
    if (saving || dueAtUtc === null) return
    setSaving(true)
    const [type, refId] = related.split(':')
    const guarded = changedOnly(
      {
        leadId: type === 'lead' && refId ? refId : null,
        dealId: type === 'deal' && refId ? refId : null,
        ...(assignedUserId ? { assignedUserId } : {}),
      },
      activity
    )
    const res = await act(() =>
      window.api.call('crm:saveActivity', {
        ...(activity ? { id: activity.id } : {}),
        kind,
        subject,
        note,
        dueAtUtc,
        remindAtUtc,
        ...guarded,
      })
    )
    setSaving(false)
    if (res) onSaved()
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl" data-testid="crm-activity-dialog">
        <form onSubmit={(e) => void save(e)} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{t(activity ? 'crm.activity.edit' : 'crm.activity.new')}</DialogTitle>
            <DialogDescription>{t('crm.activity.body')}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('crm.activity.kind')}>
              {(p) => (
                <Select value={kind} onValueChange={(v) => setKind(v as typeof kind)}>
                  <SelectTrigger id={p.id} data-testid="crm-activity-kind">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {ACTIVITY_KINDS.map((k) => (
                      <SelectItem key={k} value={k}>
                        {t(`crm.kind.${k}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
            <Field label={t('crm.activity.subject')} required>
              <Input
                value={subject}
                maxLength={200}
                onChange={(e) => setSubject(e.target.value)}
                data-testid="crm-activity-subject"
              />
            </Field>
            <Field label={t('crm.activity.due')} required>
              <Input
                type="datetime-local"
                value={due}
                onChange={(e) => setDue(e.target.value)}
                data-testid="crm-activity-due"
              />
            </Field>
            <Field
              label={t('crm.activity.remind')}
              hint={t('crm.activity.remindHint')}
              error={remindLate ? t('crm.err.remind_after_due') : null}
            >
              <Input
                type="datetime-local"
                value={remind}
                onChange={(e) => setRemind(e.target.value)}
              />
            </Field>
            <Field label={t('crm.activity.related')}>
              {(p) => (
                <Combobox
                  {...p}
                  options={options}
                  value={related}
                  onChange={setRelated}
                  clearable
                  testId="crm-activity-related"
                />
              )}
            </Field>
            <UserField
              label={t('crm.activity.assignee')}
              value={assignedUserId}
              current={
                activity ? { id: activity.assignedUserId, name: activity.assignedName } : undefined
              }
              onChange={setAssignedUserId}
              testId="crm-activity-assignee"
            />
            <Field label={t('crm.field.note')} className="sm:col-span-2">
              <Input value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} />
            </Field>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              disabled={saving || subject.trim() === '' || dueAtUtc === null || remindLate}
              data-testid="crm-activity-save"
            >
              {t(saving ? 'common.saving' : 'common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
