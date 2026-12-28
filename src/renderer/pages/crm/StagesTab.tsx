/** Rename, reorder, add or switch off pipeline stages (admins). */
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import type { CrmStage } from '@shared/ipc-modules/crm'
import { ArrowDown, ArrowUp, Plus } from 'lucide-react'
import { useCallback, useState } from 'react'
import { stageLabel, useAct, useCrmData } from './kit'

interface StageDraft {
  key: string
  id: string | null
  systemKey: string | null
  name: string
  isActive: boolean
  openDeals: number
}

const draftOf = (s: CrmStage): StageDraft => ({
  key: s.id,
  id: s.id,
  systemKey: s.systemKey,
  name: s.name ?? '',
  isActive: s.isActive,
  openDeals: s.openDeals,
})

export function StagesTab({ onSaved }: { onSaved: () => void }) {
  const { data, error } = useCrmData(
    useCallback(() => window.api.call('crm:listStages', { includeInactive: true }), [])
  )
  if (error) return <ErrorNotice message={error} />
  return data ? <StagesForm stages={data.stages} onSaved={onSaved} /> : null
}

function StagesForm({ stages, onSaved }: { stages: CrmStage[]; onSaved: () => void }) {
  const t = useT()
  const act = useAct()
  const toast = useOptionalToast()?.toast
  const [rows, setRows] = useState(() => stages.map(draftOf))
  const [saving, setSaving] = useState(false)

  const change = (key: string, next: Partial<StageDraft>) =>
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
    setSaving(true)
    const res = await act(() =>
      window.api.call('crm:saveStages', {
        stages: rows.map((r) => ({
          ...(r.id === null ? {} : { id: r.id }),
          name: r.name.trim() || null,
          isActive: r.isActive,
        })),
      })
    )
    setSaving(false)
    if (!res) return
    setRows(res.stages.map(draftOf))
    toast?.({ title: t('crm.stages.saved') })
    onSaved()
  }

  return (
    <div className="flex min-h-0 flex-col gap-3 overflow-y-auto" data-testid="crm-stages">
      <p className="text-sm text-muted-foreground">{t('crm.stages.body')}</p>
      <ol className="divide-y rounded-md border">
        {rows.map((row, index) => {
          const builtIn = stageLabel(t, { key: row.systemKey, name: null })
          return (
            <li key={row.key} className="flex flex-wrap items-center gap-2 px-3 py-2">
              <Input
                value={row.name}
                maxLength={60}
                placeholder={builtIn || t('crm.stages.name')}
                aria-label={t('crm.stages.name')}
                className="min-w-40 flex-1"
                onChange={(e) => change(row.key, { name: e.target.value })}
                data-testid={`crm-stage-name-${index}`}
              />
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  className="size-4 accent-primary"
                  checked={row.isActive}
                  onChange={(e) => change(row.key, { isActive: e.target.checked })}
                  data-testid={`crm-stage-active-${index}`}
                />
                {t('crm.stages.active')}
              </label>
              <span className="w-28 text-xs text-muted-foreground">
                {t('crm.stages.openDeals', { count: row.openDeals })}
              </span>
              <Button
                size="icon"
                variant="ghost"
                className="size-8"
                disabled={index === 0}
                aria-label={t('crm.stages.up')}
                onClick={() => swap(index, index - 1)}
                data-testid={`crm-stage-up-${index}`}
              >
                <ArrowUp className="size-4" aria-hidden />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                className="size-8"
                disabled={index === rows.length - 1}
                aria-label={t('crm.stages.down')}
                onClick={() => swap(index, index + 1)}
              >
                <ArrowDown className="size-4" aria-hidden />
              </Button>
            </li>
          )
        })}
      </ol>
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
                isActive: true,
                openDeals: 0,
              },
            ])
          }
          data-testid="crm-stages-add"
        >
          <Plus className="size-4" aria-hidden />
          {t('crm.stages.add')}
        </Button>
        <Button onClick={() => void save()} disabled={saving} data-testid="crm-stages-save">
          {t(saving ? 'common.saving' : 'common.save')}
        </Button>
      </div>
    </div>
  )
}
