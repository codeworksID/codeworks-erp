/**
 * StatusBadge — one coloured, translated pill for every document status
 * (quotes, orders, invoices, bills, POs, credit/debit notes, stock
 * adjustments and transfers).
 *
 * Base statuses: draft · sent · accepted · rejected · invoiced · confirmed ·
 * cancelled · billed · posted · paid · void.
 *
 * Derived display statuses (only from `posted`):
 *   - "partial"  (Sebagian Dibayar) — amountPaid > 0 and below total
 *     (amountPaid ≥ total shows "paid");
 *   - "overdue"  (Jatuh Tempo)      — nothing paid and dueDate is before today.
 *
 * Use `statusLabel(status, t)` for CSV exports / search text so the
 * exported word matches the badge, and `deriveDisplayStatus()` when you
 * need the derived status for filtering.
 *
 * @example
 * <StatusBadge status={inv.status} amountPaid={inv.amountPaid} total={inv.total} dueDate={inv.dueDate} />
 */
import { useOptionalT } from '@renderer/i18n/LocaleProvider'
import { type DateLike, toDate, toDecimalSafe } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'

/** Every persisted document status. */
export const DOCUMENT_STATUSES = [
  'draft',
  'sent',
  'accepted',
  'rejected',
  'invoiced',
  'confirmed',
  'cancelled',
  'billed',
  'posted',
  'paid',
  'void',
] as const
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number]

/** Persisted statuses plus the two derived ones. */
export type DisplayStatus = DocumentStatus | 'partial' | 'overdue'

type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger' | 'violet' | 'muted'

const TONE: Record<DisplayStatus, Tone> = {
  draft: 'neutral',
  sent: 'info',
  accepted: 'success',
  rejected: 'danger',
  invoiced: 'violet',
  confirmed: 'info',
  cancelled: 'muted',
  billed: 'violet',
  posted: 'info',
  paid: 'success',
  void: 'muted',
  partial: 'warning',
  overdue: 'danger',
}

const TONE_CLASS: Record<Tone, string> = {
  neutral:
    'border-slate-200 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-200',
  info: 'border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-800/60 dark:bg-blue-950/40 dark:text-blue-300',
  success:
    'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-300',
  warning:
    'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-300',
  danger:
    'border-red-200 bg-red-50 text-red-700 dark:border-red-800/60 dark:bg-red-950/40 dark:text-red-300',
  violet:
    'border-violet-200 bg-violet-50 text-violet-700 dark:border-violet-800/60 dark:bg-violet-950/40 dark:text-violet-300',
  muted:
    'border-border bg-muted/60 text-muted-foreground line-through decoration-muted-foreground/50',
}

const DOT_CLASS: Record<Tone, string> = {
  neutral: 'bg-slate-400',
  info: 'bg-blue-500',
  success: 'bg-emerald-500',
  warning: 'bg-amber-500',
  danger: 'bg-red-500',
  violet: 'bg-violet-500',
  muted: 'bg-muted-foreground/60',
}

function isKnown(status: string): status is DisplayStatus {
  return Object.hasOwn(TONE, status)
}

/** Translated label for a (display) status; unknown statuses echo back verbatim. */
export function statusLabel(status: string, t: (key: string) => string): string {
  if (!isKnown(status)) return status
  return t(`status.${status}`)
}

export interface DeriveStatusInput {
  status: string
  /** Decimal string; > 0 on a posted doc ⇒ partial (or paid when ≥ total). */
  amountPaid?: string | number | null | undefined
  /** Decimal string; enables the "paid in full" check. */
  total?: string | number | null | undefined
  /** Due date (epoch seconds, Date or "YYYY-MM-DD"). */
  dueDate?: DateLike
  /** "Today" for the overdue check (defaults to now). */
  now?: Date | undefined
}

/** Compute the status the badge shows (adds partial / overdue / paid for posted docs). */
export function deriveDisplayStatus({
  status,
  amountPaid,
  total,
  dueDate,
  now,
}: DeriveStatusInput): DisplayStatus | string {
  if (status !== 'posted') return status
  const paid = toDecimalSafe(amountPaid)
  if (paid.gt(0)) {
    if (total !== undefined && total !== null && total !== '' && paid.gte(toDecimalSafe(total))) {
      return 'paid'
    }
    return 'partial'
  }
  const due = toDate(dueDate)
  if (due) {
    const today = now ?? new Date()
    const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate())
    const dueDay = new Date(due.getFullYear(), due.getMonth(), due.getDate())
    if (dueDay < startOfToday) return 'overdue'
  }
  return 'posted'
}

export interface StatusBadgeProps extends DeriveStatusInput {
  className?: string | undefined
  /** Skip partial/overdue derivation and show `status` as-is. */
  raw?: boolean | undefined
}

export function StatusBadge({ className, raw, ...input }: StatusBadgeProps) {
  const t = useOptionalT()
  const shown = raw ? input.status : deriveDisplayStatus(input)
  const tone: Tone = isKnown(shown) ? TONE[shown] : 'neutral'
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border px-2 py-0.5 text-xs font-semibold tracking-tight',
        TONE_CLASS[tone],
        className
      )}
      data-testid="status-badge"
      data-status={shown}
    >
      <span className={cn('size-1.5 shrink-0 rounded-full', DOT_CLASS[tone])} aria-hidden />
      {statusLabel(shown, t)}
    </span>
  )
}
