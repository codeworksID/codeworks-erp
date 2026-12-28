/**
 * Services project tabs (Projects module): team & rates, timesheets, and
 * billing by time / retainer / milestones.
 */

import { Button } from '@renderer/components/ui/button'
import { askDelete } from '@renderer/components/ui/confirm-host'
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
import { cn } from '@renderer/lib/utils'
import { Field } from '@renderer/pages/shared/Field'
import type { ProjectMemberInfo, TimeEntryInfo } from '@shared/ipc-modules/projects'
import { Pencil, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { type Act, BillingList, type Detail, TerminForm, todayInput, toEpoch } from './parts'

export interface ServicesData {
  members: ProjectMemberInfo[]
  time: TimeEntryInfo[]
  unbilled: { hours: string; timeAmount: string; expenses: string; total: string }
}

export function TeamTab({ p, s, act }: { p: Detail; s: ServicesData; act: Act }) {
  const t = useT()
  const f = useFormatters()
  const [edit, setEdit] = useState<{
    id?: string
    name: string
    role: string
    billRate: string
    costRate: string
    isActive: boolean
  } | null>(null)

  return (
    <div className="space-y-3" data-testid="project-team">
      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2">{t('projects.team.name')}</th>
              <th className="px-3 py-2">{t('projects.team.role')}</th>
              <th className="px-3 py-2 text-right">{t('projects.team.billRate')}</th>
              <th className="px-3 py-2 text-right">{t('projects.team.costRate')}</th>
              <th className="px-3 py-2 text-right">{t('projects.team.hours')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {s.members.length === 0 && (
              <tr>
                <td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">
                  {t('projects.team.empty')}
                </td>
              </tr>
            )}
            {s.members.map((m) => (
              <tr key={m.id} className={cn('border-t', !m.isActive && 'text-muted-foreground')}>
                <td className="px-3 py-1.5">{m.name}</td>
                <td className="px-3 py-1.5">{m.role ?? '–'}</td>
                <td className="px-3 py-1.5 text-right tabular-nums">{f.amount(m.billRate)}</td>
                <td className="px-3 py-1.5 text-right tabular-nums">{f.amount(m.costRate)}</td>
                <td className="px-3 py-1.5 text-right tabular-nums">{f.qty(m.hours)}</td>
                <td className="px-3 py-1.5 text-right">
                  <Button
                    aria-label={`${t('common.edit')} ${m.name}`}
                    size="icon"
                    variant="ghost"
                    className="size-8"
                    onClick={() =>
                      setEdit({
                        id: m.id,
                        name: m.name,
                        role: m.role ?? '',
                        billRate: m.billRate,
                        costRate: m.costRate,
                        isActive: m.isActive,
                      })
                    }
                  >
                    <Pencil className="size-4" aria-hidden />
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {edit ? (
        <div className="flex flex-wrap items-end gap-2 rounded-lg border p-3">
          <Field label={t('projects.team.name')}>
            <Input
              value={edit.name}
              onChange={(e) => setEdit({ ...edit, name: e.target.value })}
              data-testid="member-name"
            />
          </Field>
          <Field label={t('projects.team.role')}>
            <Input value={edit.role} onChange={(e) => setEdit({ ...edit, role: e.target.value })} />
          </Field>
          <Field label={t('projects.team.billRate')} hint={t('projects.team.perHour')}>
            <MoneyInput
              value={edit.billRate}
              onChange={(v) => setEdit({ ...edit, billRate: v })}
              currency="base"
              className="w-36"
              data-testid="member-bill"
            />
          </Field>
          <Field label={t('projects.team.costRate')} hint={t('projects.team.costHint')}>
            <MoneyInput
              value={edit.costRate}
              onChange={(v) => setEdit({ ...edit, costRate: v })}
              currency="base"
              className="w-36"
            />
          </Field>
          {edit.id && (
            <label className="flex h-9 items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={edit.isActive}
                onChange={(e) => setEdit({ ...edit, isActive: e.target.checked })}
              />
              {t('projects.team.active')}
            </label>
          )}
          <Button
            disabled={!edit.name.trim()}
            onClick={async () => {
              if (
                await act(
                  window.api.call('services:saveMember', {
                    projectId: p.id,
                    ...(edit.id ? { id: edit.id } : {}),
                    name: edit.name.trim(),
                    role: edit.role.trim() || null,
                    billRate: edit.billRate || '0',
                    costRate: edit.costRate || '0',
                    isActive: edit.isActive,
                  })
                )
              )
                setEdit(null)
            }}
            data-testid="member-save"
          >
            {t('common.save')}
          </Button>
          <Button variant="outline" onClick={() => setEdit(null)}>
            {t('common.cancel')}
          </Button>
        </div>
      ) : (
        <Button
          variant="outline"
          onClick={() =>
            setEdit({ name: '', role: '', billRate: '', costRate: '', isActive: true })
          }
          data-testid="member-add"
        >
          {t('projects.team.add')}
        </Button>
      )}
    </div>
  )
}

export function TimesheetTab({ p, s, act }: { p: Detail; s: ServicesData; act: Act }) {
  const t = useT()
  const f = useFormatters()
  const active = s.members.filter((m) => m.isActive)
  const [memberId, setMemberId] = useState('')
  const [date, setDate] = useState(todayInput())
  const [hours, setHours] = useState('')
  const [desc, setDesc] = useState('')
  const [billable, setBillable] = useState(true)
  const who = memberId || active[0]?.id || ''

  return (
    <div className="space-y-3" data-testid="project-time">
      {p.status === 'active' && active.length > 0 && (
        <div className="flex flex-wrap items-end gap-2 rounded-lg border p-3">
          <Field label={t('projects.time.who')}>
            {(fp) => (
              <Select value={who} onValueChange={setMemberId}>
                <SelectTrigger id={fp.id} className="w-44">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {active.map((m) => (
                    <SelectItem key={m.id} value={m.id}>
                      {m.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>
          <Field label={t('projects.time.date')}>
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label={t('projects.time.hours')}>
            <Input
              value={hours}
              onChange={(e) => setHours(e.target.value.replace(/[^\d.]/g, ''))}
              inputMode="decimal"
              className="w-20"
              data-testid="time-hours"
            />
          </Field>
          <Field label={t('projects.time.what')} className="min-w-48 flex-1">
            <Input value={desc} onChange={(e) => setDesc(e.target.value)} />
          </Field>
          <label className="flex h-9 items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={billable}
              onChange={(e) => setBillable(e.target.checked)}
            />
            {t('projects.time.billable')}
          </label>
          <Button
            disabled={!who || !hours}
            onClick={async () => {
              if (
                await act(
                  window.api.call('services:logTime', {
                    projectId: p.id,
                    memberId: who,
                    date: toEpoch(date),
                    hours,
                    description: desc.trim() || null,
                    billable,
                  })
                )
              ) {
                setHours('')
                setDesc('')
              }
            }}
            data-testid="time-add"
          >
            {t('projects.time.add')}
          </Button>
        </div>
      )}
      {active.length === 0 && (
        <p className="text-sm text-muted-foreground">{t('projects.time.needTeam')}</p>
      )}
      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2">{t('projects.time.date')}</th>
              <th className="px-3 py-2">{t('projects.time.who')}</th>
              <th className="px-3 py-2">{t('projects.time.what')}</th>
              <th className="px-3 py-2 text-right">{t('projects.time.hours')}</th>
              <th className="px-3 py-2 text-right">{t('projects.cost.amount')}</th>
              <th className="px-3 py-2">{t('projects.bill.invoice')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {s.time.length === 0 && (
              <tr>
                <td colSpan={7} className="px-3 py-6 text-center text-muted-foreground">
                  {t('projects.time.empty')}
                </td>
              </tr>
            )}
            {s.time.map((e) => (
              <tr key={e.id} className="border-t">
                <td className="px-3 py-1.5">{f.date(e.date * 1000)}</td>
                <td className="px-3 py-1.5">{e.memberName}</td>
                <td className="px-3 py-1.5">{e.description ?? '–'}</td>
                <td className="px-3 py-1.5 text-right tabular-nums">{f.qty(e.hours)}</td>
                <td className="px-3 py-1.5 text-right tabular-nums">
                  {e.billable ? f.amount(e.amount) : t('projects.time.nonBillable')}
                </td>
                <td className="px-3 py-1.5 text-xs text-muted-foreground">
                  {e.invoiceId
                    ? (e.documentNumber ?? t('projects.draft'))
                    : e.billable
                      ? t('projects.time.unbilled')
                      : ''}
                </td>
                <td className="px-3 py-1.5 text-right">
                  {!e.invoiceId && (
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-8"
                      aria-label={t('common.delete')}
                      onClick={async () => {
                        if (!(await askDelete(e.description || e.memberName))) return
                        await act(
                          window.api.call('services:deleteTime', { projectId: p.id, id: e.id })
                        )
                      }}
                    >
                      <Trash2 className="size-4" aria-hidden />
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

export function ServicesBillingTab({ p, s, act }: { p: Detail; s: ServicesData; act: Act }) {
  const t = useT()
  const f = useFormatters()
  const [withExpenses, setWithExpenses] = useState(true)
  const [label, setLabel] = useState('')
  const active = p.status === 'active'
  return (
    <div className="space-y-4" data-testid="project-billing">
      {active && (
        <div className="grid gap-3 md:grid-cols-2">
          <div className="space-y-2 rounded-lg border p-4">
            <p className="font-medium">{t('projects.svc.timeTitle')}</p>
            <p className="text-sm text-muted-foreground">
              {t('projects.svc.unbilled', {
                hours: f.qty(s.unbilled.hours),
                amount: f.amount(s.unbilled.timeAmount),
                expenses: f.amount(s.unbilled.expenses),
              })}
            </p>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={withExpenses}
                onChange={(e) => setWithExpenses(e.target.checked)}
              />
              {t('projects.svc.withExpenses')}
            </label>
            <Button
              disabled={Number(s.unbilled.total) <= 0}
              onClick={() =>
                void act(
                  window.api.call('services:billTime', {
                    projectId: p.id,
                    includeExpenses: withExpenses,
                  })
                )
              }
              data-testid="bill-time"
            >
              {t('projects.svc.billTime')}
            </Button>
          </div>
          {p.billingType === 'retainer' ? (
            <div className="space-y-2 rounded-lg border p-4">
              <p className="font-medium">{t('projects.svc.retainerTitle')}</p>
              <p className="text-sm text-muted-foreground">
                {t('projects.svc.retainerBody', { amount: f.amount(p.retainerAmount) })}
              </p>
              <Input
                aria-label={t('projects.svc.retainerTitle')}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder={t('projects.svc.retainerPlaceholder')}
              />
              <Button
                disabled={Number(p.retainerAmount) <= 0}
                onClick={async () => {
                  if (
                    await act(
                      window.api.call('services:billRetainer', {
                        projectId: p.id,
                        ...(label.trim() ? { description: label.trim() } : {}),
                      })
                    )
                  )
                    setLabel('')
                }}
                data-testid="bill-retainer"
              >
                {t('projects.svc.billRetainer')}
              </Button>
            </div>
          ) : (
            <div className="space-y-2 rounded-lg border p-4">
              <p className="font-medium">{t('projects.svc.fixedTitle')}</p>
              <p className="text-sm text-muted-foreground">{t('projects.svc.fixedBody')}</p>
              <TerminForm p={p} act={act} />
            </div>
          )}
        </div>
      )}
      <BillingList p={p} />
      <p className="text-xs text-muted-foreground">{t('projects.bill.hint')}</p>
    </div>
  )
}
