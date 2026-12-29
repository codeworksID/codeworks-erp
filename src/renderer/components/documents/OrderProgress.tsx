/**
 * OrderProgress — "partly received", "delivered", "partly billed" … next to
 * the status of an open order; nothing before its first goods receipt or
 * delivery note.
 */
import { useT } from '@renderer/i18n/LocaleProvider'
import type { PurchaseOrder, SalesOrder } from '@shared/ipc'

export function OrderProgress(
  props:
    | { side: 'purchase'; value: PurchaseOrder['progress'] }
    | { side: 'sales'; value: SalesOrder['progress'] }
) {
  const t = useT()
  if (!props.value) return null
  const module = props.side === 'purchase' ? 'purchasing' : 'sales'
  return (
    <span className="whitespace-nowrap text-xs text-muted-foreground" data-testid="order-progress">
      {t(`${module}.progress.${props.value}`)}
    </span>
  )
}
