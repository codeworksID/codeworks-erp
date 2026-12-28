/**
 * ManufacturingPage — the `manufacturing` route.
 *
 * Tabs:
 *   - Bills of materials   BomsTab (recipes, cost preview)
 *   - Work orders          WorkOrdersTab (draft → complete / void)
 *   - Production plan      ProductionPlanTab (make / buy, drafts the documents)
 *
 * Route params: `tab` picks the first tab, `action: 'new'` opens the form
 * dialog of the active tab (the plan tab has no form).
 */
import { ManufacturingIcon } from '@renderer/components/icons'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useRouteParams } from '@renderer/router'
import { useState } from 'react'
import { BomsTab } from './BomsTab'
import { ProductionPlanTab } from './ProductionPlanTab'
import { WorkOrdersTab } from './WorkOrdersTab'

const MANUFACTURING_TABS: readonly string[] = ['boms', 'workOrders', 'plan']

export function ManufacturingPage() {
  const t = useT()
  // Deep links: `{ tab?: 'boms' | 'workOrders' | 'plan', action?: 'new' }`.
  const params = useRouteParams('manufacturing')
  const [tab, setTab] = useState(() =>
    params.tab && MANUFACTURING_TABS.includes(params.tab) ? params.tab : 'boms'
  )
  // Consumed once so switching tabs back does not reopen the form.
  const [openNew, setOpenNew] = useState(params.action === 'new')

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-6" data-testid="manufacturing-page">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
            <ManufacturingIcon className="size-6 text-primary" aria-hidden />
            {t('nav.manufacturing')}
          </h1>
          <p className="text-sm text-muted-foreground">{t('manufacturing.page.subtitle')}</p>
        </div>
      </header>

      <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col">
        <TabsList>
          <TabsTrigger value="boms" data-testid="manufacturing-tab-boms">
            {t('manufacturing.tab.boms')}
          </TabsTrigger>
          <TabsTrigger value="workOrders" data-testid="manufacturing-tab-work-orders">
            {t('manufacturing.tab.workOrders')}
          </TabsTrigger>
          <TabsTrigger value="plan" data-testid="manufacturing-tab-plan">
            {t('manufacturing.tab.plan')}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="boms" className="flex min-h-0 flex-1 flex-col pt-3">
          <BomsTab openNewOnMount={openNew} onOpenNewConsumed={() => setOpenNew(false)} />
        </TabsContent>
        <TabsContent value="workOrders" className="flex min-h-0 flex-1 flex-col pt-3">
          <WorkOrdersTab openNewOnMount={openNew} onOpenNewConsumed={() => setOpenNew(false)} />
        </TabsContent>
        <TabsContent value="plan" className="flex min-h-0 flex-1 flex-col pt-3">
          <ProductionPlanTab />
        </TabsContent>
      </Tabs>
    </div>
  )
}
