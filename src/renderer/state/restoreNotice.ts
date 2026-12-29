/**
 * After a restore the app reopens by itself. Tell the administrator once, on
 * the first screen after signing in, whether it worked; the Backup page keeps
 * showing the same result.
 */
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { useEffect, useRef } from 'react'

const SEEN_KEY = 'erp.restore.seen'
/** An older result is history: a first start on this version stays quiet. */
const RECENT_MS = 24 * 60 * 60 * 1000

/** True the first time a recent restore result is met on this computer. */
function isNews(at: number): boolean {
  if (Date.now() - at > RECENT_MS) return false
  try {
    if (window.localStorage.getItem(SEEN_KEY) === String(at)) return false
    window.localStorage.setItem(SEEN_KEY, String(at))
    return true
  } catch {
    // Without storage it would come back on every reload.
    return false
  }
}

export function useRestoreNotice(isAdmin: boolean): void {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast
  const latest = useRef({ t, f, toast })
  latest.current = { t, f, toast }

  useEffect(() => {
    if (!isAdmin) return
    void (async () => {
      try {
        const last = (await window.api.getRestoreLastResult({}))?.lastRestore
        if (!last || !isNews(last.at)) return
        const now = latest.current
        now.toast?.({
          title: last.success
            ? now.t('backup.restored.title')
            : now.t('backup.restored.failedTitle'),
          description: last.success
            ? now.t('backup.restored.body', { ts: now.f.dateTime(last.at) })
            : now.t('backup.restored.failedBody'),
          variant: last.success ? 'default' : 'destructive',
          duration: 20_000,
        })
      } catch {
        // The Backup page shows the result as well.
      }
    })()
  }, [isAdmin])
}
