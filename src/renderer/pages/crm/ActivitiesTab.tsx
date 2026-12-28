/** Calls, meetings and tasks: mine by default, everything for an admin. */
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@renderer/components/ui/table'
import { TableEmptyRow } from '@renderer/components/ui/table-empty-row'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import { Field } from '@renderer/pages/shared/Field'
import type { CrmActivity } from '@shared/ipc-modules/crm'
import { ListTodo, Pencil, Plus, Trash2 } from 'lucide-react'
import { useCallback, useState } from 'react'
import { ActivityDialog } from './ActivityDialog'
import { useAct, useCrmData, useViewer } from './kit'

type Open =
  | { dialog: 'edit'; activity: CrmActivity | null }
  | { dialog: 'delete'; activity: CrmActivity }
  | null

export function ActivitiesTab() {
  const t = useT()
  const f = useFormatters()
  const act = useAct()
  const { isAdmin, userId } = useViewer()
  const [scope, setScope] = useState<'mine' | 'all'>('mine')
  const [state, setState] = useState<'open' | 'done'>('open')
  const { data, error, loading, reload } = useCrmData(
    useCallback(
      () =>
        window.api.call('crm:listActivities', {
          open: state === 'open',
          ...(scope === 'mine' && userId ? { assignedUserId: userId } : {}),
        }),
      [scope, state, userId]
    )
  )
  const [open, setOpen] = useState<Open>(null)
  const close = () => setOpen(null)
  const done = () => {
    setOpen(null)
    void reload()
  }
  const now = Math.floor(Date.now() / 1000)
  const activities = data?.activities ?? []

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="crm-activities">
      <div className="flex flex-wrap items-end gap-3">
        {isAdmin && (
          <Field label={t('crm.activity.show')} className="w-44">
            {(p) => (
              <Select value={scope} onValueChange={(v) => setScope(v as typeof scope)}>
                <SelectTrigger id={p.id} data-testid="crm-activities-scope">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="mine">{t('crm.activity.mine')}</SelectItem>
                  <SelectItem value="all">{t('crm.activity.all')}</SelectItem>
                </SelectContent>
              </Select>
            )}
          </Field>
        )}
        <Field label={t('crm.field.status')} className="w-44">
          {(p) => (
            <Select value={state} onValueChange={(v) => setState(v as typeof state)}>
              <SelectTrigger id={p.id} data-testid="crm-activities-state">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="open">{t('crm.activity.open')}</SelectItem>
                <SelectItem value="done">{t('crm.activity.done')}</SelectItem>
              </SelectContent>
            </Select>
          )}
        </Field>
        <Button
          size="sm"
          className="ml-auto"
          onClick={() => setOpen({ dialog: 'edit', activity: null })}
          data-testid="crm-activities-new"
        >
          <Plus className="size-4" aria-hidden />
          {t('crm.activity.new')}
        </Button>
      </div>
      {error ? (
        <ErrorNotice message={error} testId="crm-activities-error" />
      ) : (
        <div className="min-h-0 flex-1 overflow-auto rounded-md border" aria-busy={loading}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-10">
                  <span className="sr-only">{t('crm.activity.done')}</span>
                </TableHead>
                <TableHead>{t('crm.activity.subject')}</TableHead>
                <TableHead>{t('crm.activity.related')}</TableHead>
                <TableHead>{t('crm.activity.due')}</TableHead>
                <TableHead>{t('crm.activity.assignee')}</TableHead>
                <TableHead className="w-24" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {activities.map((a) => (
                <TableRow key={a.id}>
                  <TableCell>
                    <input
                      type="checkbox"
                      className="size-4 accent-primary"
                      checked={a.doneAt !== null}
                      aria-label={t('crm.activity.markDone', { subject: a.subject })}
                      onChange={async (e) => {
                        const checked = e.target.checked
                        const res = await act(() =>
                          window.api.call('crm:completeActivity', { id: a.id, done: checked })
                        )
                        if (res) await reload()
                      }}
                      data-testid={`crm-activity-done-${a.id}`}
                    />
                  </TableCell>
                  <TableCell>
                    <span className="block font-medium">{a.subject}</span>
                    <span className="block text-xs text-muted-foreground">
                      {t(`crm.kind.${a.kind}`)}
                    </span>
                  </TableCell>
                  <TableCell>{a.relatedLabel}</TableCell>
                  <TableCell
                    className={cn(
                      'whitespace-nowrap',
                      a.doneAt === null && a.dueAtUtc < now && 'font-medium text-destructive'
                    )}
                  >
                    {f.dateTime(a.dueAtUtc)}
                  </TableCell>
                  <TableCell>{a.assignedName}</TableCell>
                  <TableCell>
                    <div className="flex justify-end gap-1">
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-8"
                        aria-label={t('common.edit')}
                        onClick={() => setOpen({ dialog: 'edit', activity: a })}
                      >
                        <Pencil className="size-4" aria-hidden />
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-8 text-destructive hover:text-destructive"
                        aria-label={t('common.delete')}
                        onClick={() => setOpen({ dialog: 'delete', activity: a })}
                      >
                        <Trash2 className="size-4" aria-hidden />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
              {data && activities.length === 0 && (
                <TableEmptyRow
                  colSpan={6}
                  icon={ListTodo}
                  title={t('crm.activity.empty')}
                  hint={t('crm.activity.emptyBody')}
                />
              )}
            </TableBody>
          </Table>
        </div>
      )}
      {open?.dialog === 'edit' && (
        <ActivityDialog activity={open.activity} onClose={close} onSaved={done} />
      )}
      {open?.dialog === 'delete' && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && close()}
          title={t('crm.activity.deleteTitle')}
          description={t('crm.activity.deleteBody', { subject: open.activity.subject })}
          variant="destructive"
          confirmLabel={t('common.delete')}
          onConfirm={async () => {
            const { id } = open.activity
            if (await act(() => window.api.call('crm:deleteActivity', { id }))) done()
          }}
          testId="crm-activity-delete"
        />
      )}
    </div>
  )
}
