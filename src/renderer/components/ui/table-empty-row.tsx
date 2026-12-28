/**
 * TableEmptyRow — the empty state for a hand-built <table>: an icon, a
 * title, one line on what the list holds, and the action that fills it.
 * DataTable has its own empty state; this is for the simple tables
 * (projects, fixed assets, payroll runs).
 */
import { Button } from '@renderer/components/ui/button'
import type { LucideIcon } from 'lucide-react'
import { Plus } from 'lucide-react'
import type { ReactNode } from 'react'

export function TableEmptyRow({
  colSpan,
  icon: Icon,
  title,
  hint,
  actionLabel,
  onAction,
  testId,
}: {
  colSpan: number
  icon: LucideIcon
  title: ReactNode
  hint?: ReactNode
  actionLabel?: ReactNode
  onAction?: () => void
  testId?: string
}) {
  return (
    <tr>
      <td colSpan={colSpan} className="px-3 py-14" data-testid={testId}>
        <div className="mx-auto flex max-w-sm flex-col items-center gap-2 text-center">
          <span className="mb-1 flex size-11 items-center justify-center rounded-xl border bg-card text-primary shadow-xs">
            <Icon className="size-5" aria-hidden />
          </span>
          <p className="text-sm font-medium text-foreground">{title}</p>
          {hint && <p className="text-sm text-muted-foreground">{hint}</p>}
          {actionLabel && onAction && (
            <Button size="sm" className="mt-1" onClick={onAction}>
              <Plus className="size-4" aria-hidden />
              {actionLabel}
            </Button>
          )}
        </div>
      </td>
    </tr>
  )
}
