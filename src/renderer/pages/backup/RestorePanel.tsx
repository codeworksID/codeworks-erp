/**
 * Restore building blocks for the `/backup` page (plan todo 28):
 *
 *   - `RestoreBanner` — reads `restore:lastResult` on mount and tells the
 *     user how the last restore went (success / failure with reason).
 *   - `RestoreConfirmDialog` — confirms a restore; on confirm it calls
 *     `restore:request` with the snapshot NAME (never a path). Main writes
 *     the pending marker and quits; the NEXT boot performs the atomic swap
 *     before the database opens.
 *
 * The snapshot list itself lives in BackupPage (one table for backup and
 * restore).
 */

import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import type { RestoreLastResult, SnapshotMeta } from '@shared/ipc'
import { CheckCircle2, TriangleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'

/** Base name of a snapshot path (renderer has no `node:path`). */
export function snapshotFileName(path: string): string {
  const parts = path.split(/[\\/]/)
  return parts[parts.length - 1] ?? path
}

type T = (key: string, vars?: Record<string, string | number>) => string

const REASONS = [
  'backup_cancelled',
  'backup_data_damaged',
  'backup_running',
  'corrupt_snapshot',
  'disk_full',
  'file_in_use',
  'interrupted',
  'invalid_request',
  'no_account_to_carry',
  'not_erp_snapshot',
  'recovered_copy',
  'sha256_mismatch',
  'snapshot_newer_than_app',
] as const

export function isBackupReason(reason: string | undefined): boolean {
  return (REASONS as readonly string[]).includes(reason ?? '')
}

/** A sentence for why a backup or restore did not work. */
export function backupReason(t: T, reason: string | undefined): string {
  return isBackupReason(reason)
    ? t(`backup.reason.${reason}`)
    : t('backup.reason.other', { detail: reason ?? '?' })
}

export function RestoreBanner() {
  const t = useT()
  const f = useFormatters()
  const [lastRestore, setLastRestore] = useState<RestoreLastResult | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await window.api.getRestoreLastResult({})
        if (!cancelled) setLastRestore(res.lastRestore)
      } catch {
        // No banner on read failure.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  if (!lastRestore) return null
  return (
    <div
      className={cn(
        'flex items-start gap-2 rounded-md border px-4 py-3 text-sm',
        lastRestore.success
          ? 'border-emerald-300/60 bg-emerald-50 text-emerald-900 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-200'
          : 'border-destructive/40 bg-destructive/5'
      )}
      data-testid="restore-banner"
      data-success={lastRestore.success ? 'true' : 'false'}
      role="status"
    >
      {lastRestore.success ? (
        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      ) : (
        <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
      )}
      <div>
        {lastRestore.success
          ? t('backup.restore.banner.success', { ts: f.dateTime(lastRestore.at) })
          : t('backup.restore.banner.failed', {
              reason: backupReason(t, lastRestore.reason),
            })}
        {!lastRestore.success && lastRestore.reason !== 'recovered_copy' && (
          <span className="mt-1 block text-xs text-muted-foreground">
            {t('backup.restore.unchanged')}
          </span>
        )}
        {lastRestore.signInAs && (
          <span className="mt-1 block" data-testid="restore-sign-in-as">
            {t('backup.restore.signInAs', { username: lastRestore.signInAs })}
          </span>
        )}
      </div>
    </div>
  )
}

export function RestoreConfirmDialog({
  snapshot,
  onClose,
}: {
  snapshot: SnapshotMeta | null
  onClose: () => void
}) {
  const t = useT()
  const f = useFormatters()
  const { toast } = useOptionalToast() ?? {}
  const [requesting, setRequesting] = useState(false)

  const handleConfirm = async () => {
    if (!snapshot) return
    setRequesting(true)
    try {
      // Main only accepts a snapshot NAME from backup:list (resolved inside
      // userData/backups), never a path.
      const res = await window.api.requestRestore({ snapshotName: snapshotFileName(snapshot.path) })
      if (res.ok) {
        toast?.({ title: t('backup.restore.requested') })
      } else {
        toast?.({
          title: t('backup.restore.failed', { reason: backupReason(t, res.reason) }),
          variant: 'destructive',
        })
      }
    } catch (err) {
      const reason = plainError(err)
      toast?.({ title: t('backup.restore.failed', { reason }), variant: 'destructive' })
    } finally {
      setRequesting(false)
      onClose()
    }
  }

  return (
    <Dialog open={snapshot !== null} onOpenChange={(open) => !open && !requesting && onClose()}>
      <DialogContent data-testid="restore-confirm-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <TriangleAlert className="size-5 text-destructive" aria-hidden />
            {t('backup.restore.confirmTitle')}
          </DialogTitle>
          <DialogDescription>{t('backup.restore.confirmBody')}</DialogDescription>
        </DialogHeader>
        {snapshot && (
          <p className="rounded-md border bg-muted/40 px-3 py-2 text-sm">
            {t('backup.page.restoreFrom', { date: f.dateTime(snapshot.createdAt) })}
          </p>
        )}
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={onClose}
            disabled={requesting}
            data-testid="restore-confirm-cancel"
          >
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            onClick={() => void handleConfirm()}
            disabled={requesting}
            data-testid="restore-confirm-submit"
          >
            {requesting ? t('backup.restore.requested') : t('backup.restore.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
