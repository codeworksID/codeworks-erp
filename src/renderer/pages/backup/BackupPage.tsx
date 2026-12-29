/**
 * BackupPage — the `/backup` route (plan todos 27 + 28).
 *
 *   - "Cadangkan Sekarang" → backup:createNow (hot-safe snapshot) + toast.
 *   - "Hapus Cadangan Lama" → backup:prune (keeps the newest 7).
 *   - ONE table of snapshots (newest first): local date/time, size, and per
 *     row a "Detail" toggle (file name, SHA-256, full path — technical, so
 *     hidden by default) and "Pulihkan" (restore, with confirmation).
 *   - Banner with the result of the last restore, and one that stays while
 *     the latest backup failed or lacks a company.
 *
 * The nightly backup runs in the core (crates/erp-core/src/schedule.rs).
 */

import { BackupIcon } from '@renderer/components/icons'
import { Button } from '@renderer/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@renderer/components/ui/card'
import { LoadingText } from '@renderer/components/ui/skeleton'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { type FormatLocale, formatAmount, useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import type { BackupProblem, SnapshotMeta } from '@shared/ipc'
import {
  ChevronDown,
  ChevronRight,
  Download,
  FileUp,
  RotateCcw,
  Trash2,
  TriangleAlert,
} from 'lucide-react'
import { Fragment, useCallback, useEffect, useState } from 'react'
import { OffsiteCard, RestoreFromFileDialog } from './OffsitePanel'
import { backupReason, RestoreBanner, RestoreConfirmDialog, snapshotFileName } from './RestorePanel'

/** Human-readable size with locale decimals ("41,0 KB" in id, "41.0 KB" in en). */
export function formatBytes(bytes: number, locale: FormatLocale = 'id'): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB'] as const
  let value = bytes
  let unit = 'B'
  for (const next of units) {
    if (value < 1024) break
    value /= 1024
    unit = next
  }
  return `${formatAmount(value.toFixed(1), locale, 1)} ${unit}`
}

/** Stays until a complete backup is made. */
function BackupProblemBanner({ problem }: { problem: BackupProblem }) {
  const t = useT()
  const f = useFormatters()
  const ts = f.dateTime(problem.at)
  return (
    <div
      className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm"
      data-testid="backup-problem"
      role="alert"
    >
      <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
      <div>
        <p className="font-medium">
          {problem.reason
            ? t('backup.problem.failedTitle', { ts })
            : t('backup.problem.missingTitle', { names: (problem.missing ?? []).join(', ') })}
        </p>
        <p className="mt-1 text-muted-foreground">
          {problem.reason
            ? `${backupReason(t, problem.reason)} ${t('backup.problem.failedBody')}`
            : t('backup.problem.missingBody', { ts })}
        </p>
      </div>
    </div>
  )
}

export function BackupPage() {
  const t = useT()
  const f = useFormatters()
  const { toast } = useOptionalToast() ?? {}
  const [snapshots, setSnapshots] = useState<readonly SnapshotMeta[]>([])
  const [problem, setProblem] = useState<BackupProblem | null>(null)
  const [loading, setLoading] = useState(true)
  const [backingUp, setBackingUp] = useState(false)
  const [pruning, setPruning] = useState(false)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [restoring, setRestoring] = useState<SnapshotMeta | null>(null)
  const [restoreFile, setRestoreFile] = useState(false)

  const refreshList = useCallback(async () => {
    setLoading(true)
    try {
      const res = await window.api.listBackups({})
      if (res.ok) {
        setSnapshots(res.snapshots)
        setProblem(res.problem ?? null)
      }
    } catch {
      // Keep the previous list; the empty state covers the first call.
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refreshList()
  }, [refreshList])

  const handleBackupNow = useCallback(async () => {
    setBackingUp(true)
    try {
      const res = await window.api.createBackupNow({})
      if (res.ok) {
        const missing = res.meta.missing ?? []
        toast?.(
          missing.length > 0
            ? {
                title: t('backup.savedWithout', { names: missing.join(', ') }),
                variant: 'destructive',
              }
            : { title: t('backup.success'), description: res.meta.path }
        )
      } else {
        toast?.({
          title: t('backup.failed', { reason: backupReason(t, res.reason) }),
          variant: 'destructive',
        })
      }
      await refreshList()
    } catch (err) {
      const reason = plainError(err)
      toast?.({ title: t('backup.failed', { reason }), variant: 'destructive' })
    } finally {
      setBackingUp(false)
    }
  }, [toast, t, refreshList])

  const handlePrune = useCallback(async () => {
    setPruning(true)
    try {
      const res = await window.api.pruneBackups({})
      if (res.ok) {
        toast?.({ title: t('backup.pruned', { count: res.deleted.length }) })
        await refreshList()
      }
    } catch (err) {
      toast?.({
        title: t('backup.page.pruneFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setPruning(false)
    }
  }, [toast, t, refreshList])

  const latest = snapshots[0]

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 overflow-auto p-6" data-testid="backup-page">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
            <BackupIcon className="size-6 text-primary" aria-hidden />
            {t('backup.page.title')}
          </h1>
          <p className="max-w-2xl text-sm text-muted-foreground">{t('backup.page.subtitle')}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => setRestoreFile(true)}
            data-testid="restore-file-button"
          >
            <FileUp className="size-4" aria-hidden />
            {t('offsite.restore.button')}
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => void handlePrune()}
            disabled={pruning || snapshots.length === 0}
            data-testid="backup-prune-button"
          >
            <Trash2 className="size-4" aria-hidden />
            {t('backup.page.prune')}
          </Button>
          <Button
            type="button"
            onClick={() => void handleBackupNow()}
            disabled={backingUp}
            data-testid="backup-now-button"
          >
            <Download className={cn('size-4', backingUp && 'animate-pulse')} aria-hidden />
            {backingUp ? t('backup.page.backingUp') : t('backup.now')}
          </Button>
        </div>
      </header>

      <RestoreBanner />
      {problem && <BackupProblemBanner problem={problem} />}

      <div className="grid gap-3 sm:grid-cols-3">
        <Card>
          <CardContent className="p-4">
            <p className="text-xs text-muted-foreground">{t('backup.page.lastBackup')}</p>
            <p className="text-lg font-semibold" data-testid="backup-last">
              {latest ? f.dateTime(latest.createdAt) : t('backup.page.never')}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <p className="text-xs text-muted-foreground">{t('backup.page.count')}</p>
            <p className="text-lg font-semibold tabular-nums">{snapshots.length}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <p className="text-xs text-muted-foreground">{t('backup.page.schedule')}</p>
            <p className="text-sm">{t('backup.page.scheduleValue')}</p>
          </CardContent>
        </Card>
      </div>

      <OffsiteCard onCopied={() => void refreshList()} />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('backup.page.listTitle')}</CardTitle>
          <CardDescription>{t('backup.page.listDesc')}</CardDescription>
        </CardHeader>
        <CardContent>
          {loading ? (
            <p
              className="rounded-md border border-dashed px-4 py-6 text-center text-sm text-muted-foreground"
              data-testid="backup-loading"
            >
              <LoadingText />
            </p>
          ) : snapshots.length === 0 ? (
            <p
              className="rounded-md border border-dashed px-4 py-6 text-center text-sm text-muted-foreground"
              data-testid="backup-empty"
            >
              {t('backup.empty')}
            </p>
          ) : (
            <div className="overflow-x-auto rounded-md border" data-testid="backup-table-wrapper">
              <table className="w-full text-sm" data-testid="backup-table">
                <thead>
                  <tr className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
                    <th className="h-9 px-3 font-medium">{t('backup.column.createdAt')}</th>
                    <th className="h-9 px-3 text-right font-medium">{t('backup.column.size')}</th>
                    <th className="h-9 px-3 font-medium">
                      <span className="sr-only">{t('purchasing.actions')}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {snapshots.map((s, idx) => {
                    const open = expanded === s.path
                    return (
                      <Fragment key={s.path}>
                        <tr
                          data-testid={`backup-row-${idx + 1}`}
                          className={cn('border-b', open && 'bg-muted/20')}
                        >
                          <td className="px-3 py-2">
                            <span className="font-medium">{f.dateTime(s.createdAt)}</span>
                            {idx === 0 && (
                              <span className="ml-2 rounded bg-primary/10 px-1.5 py-0.5 text-[0.6875rem] font-medium text-primary">
                                {t('backup.page.newest')}
                              </span>
                            )}
                            {s.missing && s.missing.length > 0 && (
                              <span
                                className="ml-2 rounded bg-destructive/10 px-1.5 py-0.5 text-[0.6875rem] font-medium text-destructive"
                                data-testid={`backup-missing-${idx + 1}`}
                              >
                                {t('backup.page.without', { names: s.missing.join(', ') })}
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums">
                            {formatBytes(s.sizeBytes, f.locale)}
                          </td>
                          <td className="px-3 py-2">
                            <div className="flex items-center justify-end gap-1">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                aria-expanded={open}
                                onClick={() => setExpanded(open ? null : s.path)}
                                data-testid={`backup-detail-${idx + 1}`}
                              >
                                {open ? (
                                  <ChevronDown className="size-4" aria-hidden />
                                ) : (
                                  <ChevronRight className="size-4" aria-hidden />
                                )}
                                {t('backup.page.detail')}
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() => setRestoring(s)}
                                data-testid={`restore-button-${idx + 1}`}
                              >
                                <RotateCcw className="size-4" aria-hidden />
                                {t('backup.restore.action')}
                              </Button>
                            </div>
                          </td>
                        </tr>
                        {open && (
                          <tr
                            className="border-b bg-muted/20"
                            data-testid={`backup-detail-row-${idx + 1}`}
                          >
                            <td colSpan={3} className="px-3 pb-3 pt-1">
                              <dl className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[120px_1fr]">
                                <dt className="text-muted-foreground">
                                  {t('backup.page.fileName')}
                                </dt>
                                <dd className="break-all font-mono">{snapshotFileName(s.path)}</dd>
                                <dt className="text-muted-foreground">
                                  {t('backup.column.sha256')}
                                </dt>
                                <dd className="break-all font-mono">{s.sha256}</dd>
                                <dt className="text-muted-foreground">{t('backup.column.path')}</dt>
                                <dd className="break-all font-mono">{s.path}</dd>
                              </dl>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
          <p className="mt-3 text-xs text-muted-foreground">{t('backup.restore.hint')}</p>
        </CardContent>
      </Card>

      <RestoreConfirmDialog snapshot={restoring} onClose={() => setRestoring(null)} />
      <RestoreFromFileDialog open={restoreFile} onClose={() => setRestoreFile(false)} />
    </div>
  )
}
