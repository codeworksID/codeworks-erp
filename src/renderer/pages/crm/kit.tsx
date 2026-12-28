/** Small shared pieces of the CRM screens. */
import { useOptionalAuth } from '@renderer/auth/AuthContext'
import { Badge } from '@renderer/components/ui/badge'
import { Combobox } from '@renderer/components/ui/combobox'
import { useT } from '@renderer/i18n/LocaleProvider'
import { Field } from '@renderer/pages/shared/Field'
import { type ApiResult, useModuleAct, useModuleData } from '@renderer/pages/shared/moduleData'
import { userLabel, useUsers } from '@renderer/pages/shared/useUsers'
import type { CrmDeal, CrmLead } from '@shared/ipc-modules/crm'
import { useMemo } from 'react'

export const LEAD_STATUSES = [
  'new',
  'contacted',
  'qualified',
  'disqualified',
  'converted',
] as const satisfies readonly CrmLead['status'][]
export const DEAL_STATUSES = ['open', 'won', 'lost'] as const satisfies readonly CrmDeal['status'][]
export const ACTIVITY_KINDS = ['call', 'meeting', 'task'] as const

export const useAct = () => useModuleAct('crm')
export const useCrmData = <R extends ApiResult>(request: () => Promise<R>) =>
  useModuleData('crm', request)

/** The signed-in user; without a session (tests) the admin view. */
export function useViewer(): { isAdmin: boolean; userId: string | null } {
  const auth = useOptionalAuth()
  return {
    isAdmin: auth ? auth.user?.role === 'admin' : true,
    userId: auth?.user?.id ?? null,
  }
}

/** A stage's own name, or the translated name of a built-in one. */
export function stageLabel(
  t: (key: string) => string,
  stage: { key: string | null; name: string | null }
): string {
  return stage.name ?? (stage.key ? t(`crm.stage.${stage.key}`) : '')
}

const TONES = {
  new: 'secondary',
  contacted: 'secondary',
  qualified: 'warning',
  disqualified: 'outline',
  converted: 'success',
  open: 'secondary',
  won: 'success',
  lost: 'outline',
} as const

export function CrmStatusBadge({ status }: { status: CrmLead['status'] | CrmDeal['status'] }) {
  const t = useT()
  return <Badge variant={TONES[status]}>{t(`crm.status.${status}`)}</Badge>
}

/**
 * The fields of an edit that may be refused although the user did not
 * touch them (a lead that now belongs to a colleague, an item switched
 * off): sent only when they changed.
 */
export function changedOnly<T extends object>(
  next: T,
  stored: { [K in keyof T]?: unknown } | null
) {
  if (stored === null) return next
  return Object.fromEntries(
    Object.entries(next).filter(
      ([key, value]) => JSON.stringify(value) !== JSON.stringify(stored[key as keyof T])
    )
  ) as Partial<T>
}

/** Owner / assignee picker, shown to admins only. */
export function UserField({
  label,
  value,
  current,
  onChange,
  testId,
}: {
  label: string
  value: string
  /** The stored user, listed even when no longer active. */
  current?: { id: string; name: string } | undefined
  onChange: (userId: string) => void
  testId: string
}) {
  const { isAdmin } = useViewer()
  const users = useUsers(isAdmin)
  const options = useMemo(() => {
    const active = users
      .filter((u) => u.isActive)
      .map((u) => ({ value: u.id, label: userLabel(u), description: u.username }))
    if (!current || active.some((o) => o.value === current.id)) return active
    return [{ value: current.id, label: current.name }, ...active]
  }, [users, current])
  if (!isAdmin) return null
  return (
    <Field label={label}>
      {(p) => (
        <Combobox {...p} options={options} value={value} onChange={onChange} testId={testId} />
      )}
    </Field>
  )
}

const pad = (n: number) => String(n).padStart(2, '0')

/** Epoch seconds → the value of a `datetime-local` input. */
export function toDateTimeInput(epoch: number | null): string {
  if (epoch === null) return ''
  const d = new Date(epoch * 1000)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** The value of a `datetime-local` input → epoch seconds, null when empty. */
export function fromDateTimeInput(value: string): number | null {
  const ms = new Date(value).getTime()
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null
}
