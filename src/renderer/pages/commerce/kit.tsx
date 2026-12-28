/**
 * Small shared pieces of the delivery / receiving, price list, commission,
 * budget and purchase request screens: running an action with a readable
 * error toast, status pills and date helpers.
 */

import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import { useCallback } from 'react'

export { todayInput, toEpoch } from '@renderer/pages/projects/parts'

/** Epoch seconds → `yyyy-mm-dd` (local). */
export function toDateInput(epoch: number): string {
  const d = new Date(epoch * 1000)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** Error codes the services raise, shown in plain words. */
const KNOWN_ERRORS = [
  'qty_exceeds_order',
  'sales_order_has_deliveries',
  'purchase_order_has_receipts',
  'invoice_lines_differ_from_delivery',
  'bill_lines_differ_from_receipt',
  'delivery_invoiced',
  'receipt_billed',
  'insufficient_stock',
  'period_closed',
  'price_list_name_taken',
  'budget_name_taken',
  'service_item_not_shippable',
  'purchase_order_not_open',
  'sales_order_not_confirmed',
] as const

export type ApiResult = { ok: true } | { ok: false; code?: string; message: string }

/**
 * Run an IPC call: on failure show a toast in plain words and return
 * null; on success return the result.
 */
export function useAct() {
  const t = useT()
  const toast = useOptionalToast()?.toast
  return useCallback(
    async <R extends ApiResult>(promise: Promise<R>): Promise<Extract<R, { ok: true }> | null> => {
      try {
        const res = await promise
        if (res.ok) return res as Extract<R, { ok: true }>
        const known = KNOWN_ERRORS.find((k) => res.message.includes(k))
        toast?.({
          title: t('commerce.failed'),
          description: known ? t(`commerce.err.${known}`) : plainError(res),
          variant: 'destructive',
        })
      } catch (err) {
        toast?.({
          title: t('commerce.failed'),
          description: plainError(err),
          variant: 'destructive',
        })
      }
      return null
    },
    [t, toast]
  )
}

const TONES: Record<string, string> = {
  draft: 'bg-muted text-muted-foreground',
  shipped: 'bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200',
  received: 'bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200',
  submitted: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200',
  approved: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200',
  invoiced: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200',
  billed: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200',
  ordered: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200',
  rejected: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200',
  void: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200',
  cancelled: 'bg-muted text-muted-foreground line-through',
}

export function StatusPill({ status }: { status: string }) {
  const t = useT()
  return (
    <span
      className={cn(
        'inline-flex rounded-full px-2 py-0.5 text-xs font-medium',
        TONES[status] ?? 'bg-muted'
      )}
    >
      {t(`commerce.status.${status}`)}
    </span>
  )
}

/** Escape text for the printable HTML documents. */
export function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
