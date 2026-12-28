/** Which user account belongs to which employee (admins). */
import { Badge } from '@renderer/components/ui/badge'
import { Combobox } from '@renderer/components/ui/combobox'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@renderer/components/ui/table'
import { TableEmptyRow } from '@renderer/components/ui/table-empty-row'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import { userLabel, useUsers } from '@renderer/pages/shared/useUsers'
import type { HrEmployeeLink } from '@shared/ipc-modules/hr'
import { Users } from 'lucide-react'
import { useCallback, useState } from 'react'
import { useAct, useHrData } from './kit'

export function PeopleTab() {
  const t = useT()
  const act = useAct()
  const toast = useOptionalToast()?.toast
  const users = useUsers(true)
  const [saving, setSaving] = useState<string | null>(null)
  const { data, error, reload } = useHrData(
    useCallback(() => window.api.call('hr:listEmployeeLinks', {}), [])
  )
  const links = data?.links ?? []

  async function link(employeeId: string, userId: string | null) {
    setSaving(employeeId)
    const res = await act(() => window.api.call('hr:setEmployeeUser', { employeeId, userId }))
    if (res) {
      toast?.({ title: t(userId ? 'hr.people.linked' : 'hr.people.unlinked') })
      await reload()
    }
    setSaving(null)
  }

  /** Accounts nobody else is linked to, plus this employee's own. */
  const optionsFor = (row: HrEmployeeLink) => {
    const taken = new Set(links.flatMap((l) => (l.userId && l !== row ? [l.userId] : [])))
    const free = users
      .filter((u) => !taken.has(u.id) && (u.isActive || u.id === row.userId))
      .map((u) => ({ value: u.id, label: userLabel(u), description: u.username }))
    if (!row.userId || free.some((o) => o.value === row.userId)) return free
    return [{ value: row.userId, label: row.userDisplayName ?? '', description: '' }, ...free]
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="hr-people">
      <p className="max-w-2xl text-sm text-muted-foreground">{t('hr.people.body')}</p>
      {error ? (
        <ErrorNotice message={error} testId="hr-people-error" />
      ) : (
        <div className="min-h-0 flex-1 overflow-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('hr.field.code')}</TableHead>
                <TableHead>{t('hr.field.employee')}</TableHead>
                <TableHead>{t('hr.people.user')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {links.map((l) => (
                <TableRow key={l.employeeId}>
                  <TableCell className="font-mono text-xs">{l.employeeCode}</TableCell>
                  <TableCell>
                    {l.employeeName}{' '}
                    {!l.isActive && <Badge variant="outline">{t('hr.people.inactive')}</Badge>}
                  </TableCell>
                  <TableCell>
                    <Combobox
                      className="w-64"
                      options={optionsFor(l)}
                      value={l.userId}
                      onChange={(userId) => void link(l.employeeId, userId || null)}
                      placeholder={t('hr.people.none')}
                      clearable
                      disabled={saving !== null}
                      aria-label={t('hr.people.userFor', { name: l.employeeName })}
                      testId={`hr-link-${l.employeeId}`}
                    />
                  </TableCell>
                </TableRow>
              ))}
              {data && links.length === 0 && (
                <TableEmptyRow
                  colSpan={3}
                  icon={Users}
                  title={t('hr.people.empty')}
                  hint={t('hr.people.emptyBody')}
                />
              )}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  )
}
