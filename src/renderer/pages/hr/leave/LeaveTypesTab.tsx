/** Rename, reorder, add or switch off leave types (admins). */
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import type { LeaveType } from '@shared/ipc-modules/hr'
import { ArrowDown, ArrowUp, Plus } from 'lucide-react'
import { useCallback, useState } from 'react'
import { useHrData, useHrForm } from '../kit'
import { leaveTypeName } from './leaveType'

interface TypeDraft {
  key: string
  id: string | null
  systemKey: string | null
  name: string
  isPaid: boolean
  trackBalance: boolean
  daysPerYear: string
  isActive: boolean
}

const draftOf = (type: LeaveType): TypeDraft => ({
  key: type.id,
  id: type.id,
  systemKey: type.systemKey,
  name: type.name ?? '',
  isPaid: type.isPaid,
  trackBalance: type.trackBalance,
  daysPerYear: type.daysPerYear === null ? '' : String(Number(type.daysPerYear)),
  isActive: type.isActive,
})

export function LeaveTypesTab() {
  const { data, error } = useHrData(
    useCallback(() => window.api.call('leave:listTypes', { includeInactive: true }), [])
  )
  if (error) return <ErrorNotice message={error} testId="leave-types-load-error" />
  return data ? <TypesForm types={data.types} /> : null
}

function TypesForm({ types }: { types: LeaveType[] }) {
  const t = useT()
  const form = useHrForm()
  const toast = useOptionalToast()?.toast
  const [rows, setRows] = useState(() => types.map(draftOf))

  const change = (key: string, next: Partial<TypeDraft>) =>
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...next } : r)))
  const swap = (from: number, to: number) =>
    setRows((prev) => {
      const next = [...prev]
      const [a, b] = [next[from], next[to]]
      if (a && b) {
        next[from] = b
        next[to] = a
      }
      return next
    })

  async function save() {
    const res = await form.submit(() =>
      window.api.call('leave:saveTypes', {
        types: rows.map((r) => ({
          ...(r.id === null ? {} : { id: r.id }),
          name: r.name.trim() || null,
          isPaid: r.isPaid,
          trackBalance: r.trackBalance,
          daysPerYear: r.daysPerYear.trim() || null,
          isActive: r.isActive,
        })),
      })
    )
    if (!res) return
    setRows(res.types.map(draftOf))
    toast?.({ title: t('hr.leaveTypes.saved') })
  }

  return (
    <div className="flex flex-col gap-3 overflow-y-auto" data-testid="leave-types">
      <p className="text-sm text-muted-foreground">{t('hr.leaveTypes.body')}</p>
      <ol className="divide-y rounded-md border">
        {rows.map((row, index) => (
          <li key={row.key} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2">
            <Input
              value={row.name}
              maxLength={60}
              placeholder={
                leaveTypeName(t, { key: row.systemKey, name: null }) || t('hr.leaveTypes.name')
              }
              aria-label={t('hr.leaveTypes.name')}
              className="min-w-40 flex-1"
              onChange={(e) => change(row.key, { name: e.target.value })}
              data-testid={`leave-type-name-${index}`}
            />
            <Check
              label={t('hr.leaveTypes.paid')}
              checked={row.isPaid}
              onChange={(isPaid) => change(row.key, { isPaid })}
            />
            <Check
              label={t('hr.leaveTypes.track')}
              checked={row.trackBalance}
              onChange={(trackBalance) => change(row.key, { trackBalance })}
            />
            <Input
              type="number"
              min="0"
              step="0.5"
              value={row.daysPerYear}
              disabled={!row.trackBalance}
              placeholder={t(
                row.systemKey === 'annual' ? 'hr.leaveTypes.perEmployee' : 'hr.leaveTypes.days'
              )}
              aria-label={t('hr.leaveTypes.days')}
              className="w-36"
              onChange={(e) => change(row.key, { daysPerYear: e.target.value })}
              data-testid={`leave-type-days-${index}`}
            />
            <Check
              label={t('hr.leaveTypes.active')}
              checked={row.isActive}
              onChange={(isActive) => change(row.key, { isActive })}
            />
            <div className="flex">
              <Button
                size="icon"
                variant="ghost"
                className="size-8"
                disabled={index === 0}
                aria-label={t('hr.leaveTypes.up')}
                onClick={() => swap(index, index - 1)}
              >
                <ArrowUp className="size-4" aria-hidden />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                className="size-8"
                disabled={index === rows.length - 1}
                aria-label={t('hr.leaveTypes.down')}
                onClick={() => swap(index, index + 1)}
              >
                <ArrowDown className="size-4" aria-hidden />
              </Button>
            </div>
          </li>
        ))}
      </ol>
      {form.error && <ErrorNotice message={form.error} testId="leave-types-error" />}
      <div className="flex justify-between gap-2">
        <Button
          variant="outline"
          disabled={rows.length >= 20}
          onClick={() =>
            setRows((prev) => [
              ...prev,
              {
                key: crypto.randomUUID(),
                id: null,
                systemKey: null,
                name: '',
                isPaid: true,
                trackBalance: false,
                daysPerYear: '',
                isActive: true,
              },
            ])
          }
          data-testid="leave-types-add"
        >
          <Plus className="size-4" aria-hidden />
          {t('hr.leaveTypes.add')}
        </Button>
        <Button onClick={() => void save()} disabled={form.saving} data-testid="leave-types-save">
          {t(form.saving ? 'common.saving' : 'common.save')}
        </Button>
      </div>
    </div>
  )
}

function Check({
  label,
  checked,
  onChange,
}: {
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <label className="flex items-center gap-2 text-sm">
      <input
        type="checkbox"
        className="size-4 accent-primary"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      {label}
    </label>
  )
}
