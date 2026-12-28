/**
 * NotificationsBell — topbar bell with an attention badge and a popover
 * listing `notifications:list` groups. Loads on mount, refreshes every
 * five minutes and whenever the popover opens. Missing API (older
 * preload / isolated tests) renders a quiet bell with no badge.
 */
import { Button } from '@renderer/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { useT } from '@renderer/i18n/LocaleProvider'
import type { Notification } from '@shared/ipc'
import { Bell } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { attentionCount, NotificationsList } from './NotificationsList'

export const NOTIFICATIONS_REFRESH_MS = 5 * 60 * 1000

/** Fetch notifications; [] when the channel is unavailable or fails. */
export async function fetchNotifications(): Promise<Notification[]> {
  try {
    const api = typeof window !== 'undefined' ? window.api : undefined
    if (!api?.listNotifications) return []
    const res = await api.listNotifications({})
    return res?.ok && Array.isArray(res.notifications) ? res.notifications : []
  } catch {
    return []
  }
}

export function NotificationsBell() {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<Notification[]>([])
  const [loading, setLoading] = useState(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      setItems(await fetchNotifications())
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => void refresh(), NOTIFICATIONS_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [refresh])

  const count = attentionCount(items)
  const label = count > 0 ? t('notif.bellLabelCount', { count }) : t('notif.bellLabel')

  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        setOpen(o)
        if (o) void refresh()
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="relative size-8 rounded-md text-muted-foreground hover:text-foreground"
          aria-label={label}
          title={label}
          data-testid="notifications-bell"
        >
          <Bell className="size-4" />
          {count > 0 && (
            <span
              className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-600 px-1 text-[0.6875rem] font-bold leading-none text-white"
              data-testid="notifications-bell-badge"
            >
              {count > 99 ? '99+' : count}
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 p-0" data-testid="notifications-popover">
        <div className="border-b px-3 py-2 text-sm font-semibold">{t('notif.title')}</div>
        <div className="max-h-[60vh] overflow-y-auto p-2">
          <NotificationsList
            notifications={items}
            loading={loading}
            onNavigated={() => setOpen(false)}
            testId="bell-notifications"
          />
        </div>
      </PopoverContent>
    </Popover>
  )
}
