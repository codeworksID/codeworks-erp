/**
 * Inventory health: total stock value, low / out-of-stock counts (the
 * item's own minimum from the master — not a hardcoded threshold) and the
 * highest-value items; rows open the item detail page.
 */
import { useT } from '@renderer/i18n/LocaleProvider'
import { toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { useRoute } from '@renderer/router'
import type { InventoryItemStockTotal } from '@shared/ipc'
import { AlertTriangle, CheckCircle2, Package, XCircle } from 'lucide-react'
import { noBreakMoney, toChartNumber } from './chartUtils'
import { inventoryValue } from './widgetData'

export function InventoryWidget({ rows }: { rows: readonly InventoryItemStockTotal[] }) {
  const t = useT()
  const f = useFormatters()
  const { navigate } = useRoute()
  const out = rows.filter((r) => toDecimalSafe(r.qty).lte(0))
  const low = rows.filter((r) => r.isLow && toDecimalSafe(r.qty).gt(0))
  const healthy = rows.length - out.length - low.length
  const top = [...rows]
    .sort((a, b) => toDecimalSafe(b.stockValue).comparedTo(toDecimalSafe(a.stockValue)))
    .slice(0, 5)
  const max = Math.max(1, toChartNumber(top[0]?.stockValue ?? '0'))
  const attention = [...out, ...low].slice(0, 5)

  return (
    <div className="flex flex-col gap-4" data-testid="inventory-widget">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b pb-3">
        <div className="min-w-0">
          <div className="text-[0.6875rem] font-medium text-muted-foreground">
            {t('dash.inventory.totalValue')}
          </div>
          <div
            className="truncate text-xl font-bold tabular-nums"
            data-testid="inventory-total-value"
          >
            {noBreakMoney(f.money(inventoryValue(rows)))}
          </div>
          <div className="text-[0.6875rem] text-muted-foreground">
            {t('dash.inventory.itemCount', { count: rows.length })}
          </div>
        </div>
        <button
          type="button"
          onClick={() => navigate('inventory')}
          className="flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium hover:bg-muted"
        >
          <Package className="size-3.5 text-muted-foreground" aria-hidden />
          {t('dash.inventory.manage')}
        </button>
      </div>

      <div className="grid grid-cols-3 gap-2 text-xs">
        <HealthTile
          icon={<CheckCircle2 className="size-3.5" />}
          tone="text-emerald-700 dark:text-emerald-400"
          label={t('dash.inventory.healthy')}
          value={healthy}
        />
        <HealthTile
          icon={<AlertTriangle className="size-3.5" />}
          tone="text-amber-700 dark:text-amber-400"
          label={t('dash.inventory.low')}
          value={low.length}
        />
        <HealthTile
          icon={<XCircle className="size-3.5" />}
          tone="text-red-600 dark:text-red-400"
          label={t('dash.inventory.out')}
          value={out.length}
        />
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <div className="flex flex-col gap-2">
          <div className="text-xs font-semibold">{t('dash.inventory.topValue')}</div>
          {top.length === 0 ? (
            <div className="py-4 text-center text-xs text-muted-foreground">
              {t('dash.inventory.noItems')}
            </div>
          ) : (
            top.map((r) => (
              <button
                key={r.itemId}
                type="button"
                onClick={() => navigate('itemDetail', { id: r.itemId })}
                className="flex flex-col gap-1 rounded-md p-1 text-left hover:bg-muted/40"
                data-testid={`inventory-top-${r.itemId}`}
              >
                <span className="flex items-center justify-between gap-2 text-xs">
                  <span className="min-w-0 truncate">
                    <span className="mr-1.5 rounded-sm bg-muted px-1.5 py-0.5 font-mono text-[0.6875rem] font-semibold">
                      {r.sku}
                    </span>
                    {r.name}
                  </span>
                  <span className="shrink-0 whitespace-nowrap tabular-nums">
                    {noBreakMoney(f.money(r.stockValue))}
                  </span>
                </span>
                <span className="h-1.5 rounded-full bg-muted">
                  <span
                    className="block h-1.5 rounded-full bg-primary"
                    style={{ width: `${Math.max(3, (toChartNumber(r.stockValue) / max) * 100)}%` }}
                  />
                </span>
              </button>
            ))
          )}
        </div>
        <div className="flex flex-col gap-2">
          <div className="text-xs font-semibold">{t('dash.inventory.needsAttention')}</div>
          {attention.length === 0 ? (
            <div className="py-4 text-center text-xs text-muted-foreground">
              {t('dash.inventory.allGood')}
            </div>
          ) : (
            attention.map((r) => (
              <button
                key={r.itemId}
                type="button"
                onClick={() => navigate('itemDetail', { id: r.itemId })}
                className="flex items-center justify-between gap-2 rounded-md p-1 text-left text-xs hover:bg-muted/40"
                data-testid={`inventory-attention-${r.itemId}`}
              >
                <span className="min-w-0 truncate">{r.name}</span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {t('dash.inventory.qtyOfMin', {
                    qty: f.qty(r.qty),
                    uom: r.uom,
                    min: r.minQty === null ? '–' : f.qty(r.minQty),
                  })}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  )
}

function HealthTile({
  icon,
  tone,
  label,
  value,
}: {
  icon: React.ReactNode
  tone: string
  label: string
  value: number
}) {
  return (
    <div className="flex flex-col gap-1 rounded-md border bg-muted/30 p-2">
      <div className={`flex items-center gap-1 text-[0.6875rem] font-medium ${tone}`}>
        {icon}
        <span className="truncate">{label}</span>
      </div>
      <div className="text-base font-bold tabular-nums">{value}</div>
    </div>
  )
}
