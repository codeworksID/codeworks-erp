/**
 * InventoryPage — the `inventory` route.
 *
 * Tabs:
 *   - Barang                       ItemsTab (catalogue, stock, value, low-stock)
 *   - Lot / Batch                  LotsTab (expiry, levels per warehouse, trace)
 *   - Pemesanan Ulang              ReorderTab (rules + draft purchase orders)
 *   - Stok Opname & Penyesuaian    AdjustmentsTab (draft → count → review → post)
 *   - Transfer Gudang              TransfersTab
 *   - Gudang                       WarehousesTab
 *
 * Route params: `tab` picks the first tab, `action: 'new'` opens the new-item form.
 * Warehouses are loaded once here and shared by every tab.
 */
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useRouteParams } from '@renderer/router'
import { useState } from 'react'
import { AdjustmentsTab } from './AdjustmentsTab'
import { ItemsTab } from './ItemsTab'
import { useWarehouses } from './inventoryShared'
import { LotsTab } from './LotsTab'
import { ReorderTab } from './ReorderTab'
import { TransfersTab } from './TransfersTab'
import { WarehousesTab } from './WarehousesTab'

const INVENTORY_TABS: readonly string[] = [
  'items',
  'lots',
  'reorder',
  'adjustments',
  'transfers',
  'warehouses',
]

export function InventoryPage() {
  const t = useT()
  // Deep links: `{ tab?: 'items' | 'lots' | 'reorder' | 'adjustments' | 'transfers' | 'warehouses', action?: 'new' }`.
  const params = useRouteParams('inventory')
  const [tab, setTab] = useState(() =>
    params.tab && INVENTORY_TABS.includes(params.tab) ? params.tab : 'items'
  )
  // Consumed once so switching tabs back to Barang doesn't reopen the form.
  const [openNew, setOpenNew] = useState(params.action === 'new')
  const { warehouses, defaultId, reload } = useWarehouses()

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-6" data-testid="inventory-page">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">{t('inventory.title')}</h1>
        <p className="text-sm text-muted-foreground">{t('inventory.page.subtitle')}</p>
      </header>
      <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col">
        <TabsList>
          <TabsTrigger value="items" data-testid="inventory-tabtrigger-items">
            {t('inventory.tab.items')}
          </TabsTrigger>
          <TabsTrigger value="lots" data-testid="inventory-tabtrigger-lots">
            {t('stock.tab.lots')}
          </TabsTrigger>
          <TabsTrigger value="reorder" data-testid="inventory-tabtrigger-reorder">
            {t('stock.tab.reorder')}
          </TabsTrigger>
          <TabsTrigger value="adjustments" data-testid="inventory-tabtrigger-adjustments">
            {t('inventory.tab.adjustments')}
          </TabsTrigger>
          <TabsTrigger value="transfers" data-testid="inventory-tabtrigger-transfers">
            {t('inventory.tab.transfers')}
          </TabsTrigger>
          <TabsTrigger value="warehouses" data-testid="inventory-tabtrigger-warehouses">
            {t('inventory.tab.warehouses')}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="items" className="flex min-h-0 flex-1 flex-col pt-3">
          <ItemsTab
            warehouses={warehouses}
            defaultWarehouseId={defaultId}
            openNewOnMount={openNew}
            onNewConsumed={() => setOpenNew(false)}
          />
        </TabsContent>
        <TabsContent value="lots" className="flex min-h-0 flex-1 flex-col pt-3">
          <LotsTab warehouses={warehouses} />
        </TabsContent>
        <TabsContent value="reorder" className="flex min-h-0 flex-1 flex-col pt-3">
          <ReorderTab warehouses={warehouses} defaultWarehouseId={defaultId} />
        </TabsContent>
        <TabsContent value="adjustments" className="flex min-h-0 flex-1 flex-col pt-3">
          <AdjustmentsTab warehouses={warehouses} defaultWarehouseId={defaultId} />
        </TabsContent>
        <TabsContent value="transfers" className="flex min-h-0 flex-1 flex-col pt-3">
          <TransfersTab warehouses={warehouses} defaultWarehouseId={defaultId} />
        </TabsContent>
        <TabsContent value="warehouses" className="flex min-h-0 flex-1 flex-col pt-3">
          <WarehousesTab warehouses={warehouses} onChanged={reload} />
        </TabsContent>
      </Tabs>
    </div>
  )
}
