/**
 * PeriodLockControl — admin-only "Tutup buku s.d." control.
 *
 * Shows the current state ("Buku ditutup s.d. 31 Mar 2026" / "Semua
 * periode terbuka"), a date picker, and confirm dialogs before closing or
 * reopening (both change what every user may post). Main rejects any
 * posting / voiding dated on or before the closed-through date with
 * `*_PERIOD_CLOSED`. Reads `accounting:getClosedPeriod`, writes
 * `accounting:closePeriod` (admin channel; null clears the lock).
 */

import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { businessErrorMessage } from '@renderer/lib/businessErrors'
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { Lock, LockOpen } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'

export function PeriodLockControl() {
  const t = useT()
  const f = useFormatters()
  const { toast } = useOptionalToast() ?? {}
  const [current, setCurrent] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [confirm, setConfirm] = useState<'close' | 'reopen' | null>(null)

  const load = useCallback(async () => {
    if (!window.api.getClosedPeriod) return
    try {
      const res = await window.api.getClosedPeriod()
      setCurrent(res.closedThroughDate)
      setDraft(res.closedThroughDate ?? '')
    } catch {
      // Leave the control empty; saving will surface any error.
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const save = async (value: string | null) => {
    setSaving(true)
    try {
      const res = await window.api.closePeriod({ closedThroughDate: value })
      if (!res.ok) {
        toast?.({
          title: t('accounting.periodLock.failed'),
          description: businessErrorMessage(t, res),
          variant: 'destructive',
        })
        return
      }
      setCurrent(res.closedThroughDate)
      setDraft(res.closedThroughDate ?? '')
      toast?.({
        title: res.closedThroughDate
          ? t('accounting.periodLock.saved', { date: f.date(res.closedThroughDate) })
          : t('accounting.periodLock.cleared'),
      })
    } catch (err) {
      toast?.({
        title: t('accounting.periodLock.failed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className="flex flex-wrap items-end gap-2 rounded-lg border bg-card px-3 py-2"
      data-testid="period-lock-control"
    >
      <div className="flex flex-col gap-1">
        <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          {current ? (
            <Lock className="size-3.5 text-amber-700 dark:text-amber-400" aria-hidden />
          ) : (
            <LockOpen className="size-3.5 text-emerald-700 dark:text-emerald-400" aria-hidden />
          )}
          {t('accounting.periodLock.title')}
        </span>
        <Badge
          variant={current ? 'warning' : 'success'}
          className="w-fit"
          data-testid="period-lock-status"
        >
          {current
            ? t('accounting.periodLock.closedThrough', { date: f.date(current) })
            : t('accounting.periodLock.allOpen')}
        </Badge>
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="period-lock-date" className="text-xs">
          {t('accounting.periodLock.label')}
        </Label>
        <Input
          id="period-lock-date"
          type="date"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          className="h-8 w-40"
          data-testid="period-lock-date"
        />
      </div>
      <Button
        type="button"
        size="sm"
        disabled={saving || !draft || draft === current}
        onClick={() => setConfirm('close')}
        data-testid="period-lock-save"
      >
        {t('accounting.periodLock.save')}
      </Button>
      {current && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={saving}
          onClick={() => setConfirm('reopen')}
          data-testid="period-lock-clear"
        >
          {t('accounting.periodLock.clear')}
        </Button>
      )}
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => !open && setConfirm(null)}
        title={
          confirm === 'reopen'
            ? t('accounting.periodLock.reopenTitle')
            : t('accounting.periodLock.closeTitle')
        }
        description={
          confirm === 'reopen'
            ? t('accounting.periodLock.reopenBody')
            : t('accounting.periodLock.closeBody', { date: draft ? f.date(draft) : '' })
        }
        confirmLabel={
          confirm === 'reopen' ? t('accounting.periodLock.clear') : t('accounting.periodLock.save')
        }
        variant={confirm === 'reopen' ? 'destructive' : 'default'}
        busy={saving}
        onConfirm={async () => {
          const value = confirm === 'reopen' ? null : draft
          setConfirm(null)
          await save(value)
        }}
        testId="period-lock-confirm"
      />
    </div>
  )
}
