/**
 * NotificationsList — renders `notifications:list` groups (overdue
 * invoices, bills due soon, low stock, expired and expiring lots, overdue
 * work orders, requests waiting for approval, stale drafts, recurring
 * invoices due, backup problems) with translated titles,
 * up to five entries each and click-through to the detail page. Shared by
 * the dashboard panel and the topbar bell.
 */
import { useT } from '@renderer/i18n/LocaleProvider'
import { type BoundFormatters, useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { docRouteFor } from '@renderer/pages/reports/reportUtils'
import { type NavigateFn, type ParamlessRouteKey, useRoute } from '@renderer/router'
import type { Notification } from '@shared/ipc'
import {
  AlarmClock,
  AlertTriangle,
  CalendarCheck,
  CalendarClock,
  CalendarSync,
  CalendarX2,
  CheckCircle2,
  DatabaseBackup,
  Factory,
  FilePen,
  ListTodo,
  type LucideIcon,
  PackageMinus,
  ReceiptText,
} from 'lucide-react'

type T = (key: string, vars?: Record<string, string | number>) => string
type Entry = Notification['entries'][number]

const ICON: Record<Notification['kind'], LucideIcon> = {
  overdueInvoices: AlertTriangle,
  billsDueSoon: AlarmClock,
  lowStock: PackageMinus,
  expiredLots: CalendarX2,
  expiringLots: CalendarClock,
  workOrdersOverdue: Factory,
  crmActivities: ListTodo,
  leaveRequestsPending: CalendarCheck,
  expenseClaimsPending: ReceiptText,
  staleDrafts: FilePen,
  recurringDue: CalendarSync,
  backupFailed: DatabaseBackup,
  backupIncomplete: DatabaseBackup,
}

/** Where "Lihat semua" goes for a kind. */
const KIND_ROUTE: Partial<Record<Notification['kind'], ParamlessRouteKey>> = {
  overdueInvoices: 'sales',
  billsDueSoon: 'purchasing',
  lowStock: 'inventory',
  expiredLots: 'inventory',
  expiringLots: 'inventory',
  workOrdersOverdue: 'manufacturing',
  crmActivities: 'crm',
  leaveRequestsPending: 'leave',
  expenseClaimsPending: 'expenses',
  recurringDue: 'sales',
  backupFailed: 'backup',
  backupIncomplete: 'backup',
}

const SEVERITY_ORDER: Record<Notification['severity'], number> = {
  critical: 0,
  warning: 1,
  info: 2,
}

/** Most severe first, then by count. */
export function sortNotifications(list: readonly Notification[]): Notification[] {
  return [...list].sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || b.count - a.count
  )
}

/** Badge number for the bell: Σ counts of warning + critical groups (info excluded). */
export function attentionCount(list: readonly Notification[]): number {
  return list.filter((n) => n.severity !== 'info').reduce((a, n) => a + n.count, 0)
}

/** Translated group title ("3 faktur lewat jatuh tempo"). */
export function notificationTitle(n: Notification, t: T): string {
  return t(`notif.kind.${n.kind}`, { count: n.count })
}

/** Secondary line for one entry, per kind. */
export function entryDetail(n: Notification, e: Entry, t: T, f: BoundFormatters): string {
  const parts: string[] = []
  switch (n.kind) {
    case 'overdueInvoices':
      if (e.sublabel) parts.push(e.sublabel)
      if (e.days !== null) parts.push(t('notif.entry.overdueDays', { count: e.days }))
      break
    case 'billsDueSoon':
      if (e.sublabel) parts.push(e.sublabel)
      if (e.days !== null) {
        parts.push(
          e.days <= 0 ? t('notif.entry.dueToday') : t('notif.entry.dueInDays', { count: e.days })
        )
      }
      break
    case 'lowStock':
      if (e.sublabel) parts.push(e.sublabel)
      if (e.qty !== undefined) parts.push(t('notif.entry.stockLeft', { qty: f.qty(e.qty) }))
      break
    case 'expiredLots':
      if (e.sublabel) parts.push(e.sublabel)
      if (e.qty !== undefined) parts.push(t('notif.entry.lotQty', { qty: f.qty(e.qty) }))
      if (e.days !== null) parts.push(t('notif.entry.lotExpiredDays', { count: e.days }))
      break
    case 'expiringLots':
      if (e.sublabel) parts.push(e.sublabel)
      if (e.qty !== undefined) parts.push(t('notif.entry.lotQty', { qty: f.qty(e.qty) }))
      if (e.days !== null) {
        parts.push(
          e.days <= 0
            ? t('notif.entry.lotExpiresToday')
            : t('notif.entry.lotExpiresInDays', { count: e.days })
        )
      }
      break
    case 'workOrdersOverdue':
      if (e.sublabel) parts.push(e.sublabel)
      if (e.qty !== undefined) parts.push(t('notif.entry.workOrderQty', { qty: f.qty(e.qty) }))
      if (e.days !== null) parts.push(t('notif.entry.overdueDays', { count: e.days }))
      break
    case 'crmActivities':
      if (e.sublabel) parts.push(e.sublabel)
      if (e.dateUtc !== null) parts.push(f.dateTime(e.dateUtc))
      break
    case 'leaveRequestsPending': {
      const [from = '', to = ''] = (e.sublabel ?? '').split('..')
      parts.push(from === to ? f.date(from) : `${f.date(from)} – ${f.date(to)}`)
      break
    }
    case 'expenseClaimsPending':
      if (e.sublabel) parts.push(e.sublabel)
      break
    case 'staleDrafts':
      parts.push(t(`notif.docType.${knownDocType(e.refType)}`))
      if (e.days !== null) parts.push(t('notif.entry.draftAge', { count: e.days }))
      break
    case 'recurringDue':
      if (e.sublabel) parts.push(t('notif.entry.nextRun', { date: f.date(e.sublabel) }))
      break
    default:
      break
  }
  return parts.join(' · ')
}

const DOC_TYPES = [
  'sales_quote',
  'sales_order',
  'sales_invoice',
  'sales_credit_note',
  'purchase_order',
  'vendor_bill',
  'purchase_debit_note',
  'stock_adjustment',
  'stock_transfer',
] as const

function knownDocType(refType: string): string {
  return (DOC_TYPES as readonly string[]).includes(refType) ? refType : 'other'
}

/** Open an entry: detail page when routable, else the module list. Returns true when it navigated. */
export function openEntry(navigate: NavigateFn, n: Notification, e: Entry): boolean {
  const route = docRouteFor(e.refType)
  if (route) {
    navigate(route, { id: e.id })
    return true
  }
  const fallback =
    e.refType === 'recurring_invoice'
      ? 'sales'
      : e.refType === 'stock_adjustment' ||
          e.refType === 'stock_transfer' ||
          e.refType === 'stock_lot'
        ? 'inventory'
        : KIND_ROUTE[n.kind]
  if (fallback) {
    navigate(fallback)
    return true
  }
  return false
}

export interface NotificationsListProps {
  notifications: readonly Notification[]
  loading?: boolean | undefined
  /** Called after any navigation (the bell closes its popover). */
  onNavigated?: (() => void) | undefined
  /** Entries shown per group (default 5). */
  maxEntries?: number | undefined
  testId?: string | undefined
}

export function NotificationsList({
  notifications,
  loading,
  onNavigated,
  maxEntries = 5,
  testId = 'notifications-list',
}: NotificationsListProps) {
  const t = useT()
  const f = useFormatters()
  const { navigate } = useRoute()

  if (loading && notifications.length === 0) {
    return (
      <div className="flex flex-col gap-2 p-1" data-testid={`${testId}-loading`} aria-busy="true">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-10 skeleton rounded-md" />
        ))}
      </div>
    )
  }

  if (notifications.length === 0) {
    return (
      <div
        className="flex flex-col items-center gap-1.5 py-6 text-center text-sm text-muted-foreground"
        data-testid={`${testId}-empty`}
      >
        <CheckCircle2 className="size-6 text-emerald-700 dark:text-emerald-400" aria-hidden />
        {t('notif.empty')}
      </div>
    )
  }

  return (
    <ul className="flex flex-col gap-2" data-testid={testId}>
      {sortNotifications(notifications).map((n) => {
        const Icon = ICON[n.kind]
        const more = KIND_ROUTE[n.kind]
        return (
          <li
            key={n.kind}
            className={cn(
              'rounded-md border p-2.5',
              n.severity === 'critical' &&
                'border-red-300/70 bg-red-50/60 dark:border-red-900/60 dark:bg-red-950/20',
              n.severity === 'warning' &&
                'border-amber-300/70 bg-amber-50/50 dark:border-amber-900/60 dark:bg-amber-950/20',
              n.severity === 'info' && 'bg-muted/30'
            )}
            data-testid={`notification-${n.kind}`}
            data-severity={n.severity}
          >
            <div className="flex items-start gap-2">
              <Icon
                className={cn(
                  'mt-0.5 size-4 shrink-0',
                  n.severity === 'critical'
                    ? 'text-red-600 dark:text-red-400'
                    : n.severity === 'warning'
                      ? 'text-amber-700 dark:text-amber-400'
                      : 'text-muted-foreground'
                )}
                aria-hidden
              />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                  <span className="text-sm font-semibold">{notificationTitle(n, t)}</span>
                  {n.total !== null && (
                    <span className="whitespace-nowrap text-xs font-semibold tabular-nums">
                      {f.money(n.total)}
                    </span>
                  )}
                </div>
                {n.entries.length > 0 && (
                  <ul className="mt-1 flex flex-col">
                    {n.entries.slice(0, maxEntries).map((e) => (
                      <li key={`${e.refType}-${e.id}`}>
                        <button
                          type="button"
                          onClick={() => {
                            if (openEntry(navigate, n, e)) onNavigated?.()
                          }}
                          className="flex w-full min-w-0 items-center justify-between gap-2 rounded px-1 py-1 text-left text-xs hover:bg-background/80 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          data-testid={`notification-entry-${e.id}`}
                        >
                          <span className="min-w-0">
                            <span className="block truncate font-medium text-foreground">
                              {e.label}
                            </span>
                            <span className="line-clamp-2 block text-muted-foreground">
                              {entryDetail(n, e, t, f)}
                            </span>
                          </span>
                          {e.amount !== null && (
                            <span className="shrink-0 whitespace-nowrap tabular-nums">
                              {f.money(e.amount)}
                            </span>
                          )}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {more &&
                  (n.count > Math.min(maxEntries, n.entries.length) || n.entries.length === 0) && (
                    <button
                      type="button"
                      onClick={() => {
                        navigate(more)
                        onNavigated?.()
                      }}
                      className="mt-1 text-xs font-medium text-primary hover:underline"
                      data-testid={`notification-more-${n.kind}`}
                    >
                      {t('notif.viewAll')}
                    </button>
                  )}
              </div>
            </div>
          </li>
        )
      })}
    </ul>
  )
}
