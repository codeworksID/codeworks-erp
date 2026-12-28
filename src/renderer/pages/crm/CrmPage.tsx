/**
 * CRM (module `crm`): the pipeline board, leads, deals, activities and,
 * for admins, the stages. Main decides which records a user sees.
 */
import { CrmIcon } from '@renderer/components/icons'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { useT } from '@renderer/i18n/LocaleProvider'
import { ErrorNotice } from '@renderer/pages/shared/ErrorNotice'
import { useCallback } from 'react'
import { ActivitiesTab } from './ActivitiesTab'
import { DealsTab } from './DealsTab'
import { useCrmData, useViewer } from './kit'
import { LeadsTab } from './LeadsTab'
import { PipelineTab } from './PipelineTab'
import { StagesTab } from './StagesTab'

const CONTENT = 'flex min-h-0 flex-1 flex-col pt-3'

export function CrmPage() {
  const t = useT()
  const { isAdmin } = useViewer()
  const { data, error, reload } = useCrmData(
    useCallback(() => window.api.call('crm:listStages', {}), [])
  )
  const stages = data?.stages ?? []

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-6" data-testid="crm-page">
      <header>
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
          <CrmIcon className="size-6 text-primary" aria-hidden />
          {t('nav.crm')}
        </h1>
        <p className="text-sm text-muted-foreground">
          {t(isAdmin ? 'crm.page.subtitleAdmin' : 'crm.page.subtitle')}
        </p>
      </header>
      {error && <ErrorNotice message={error} testId="crm-page-error" />}
      <Tabs defaultValue="pipeline" className="flex min-h-0 flex-1 flex-col">
        <TabsList>
          <TabsTrigger value="pipeline" data-testid="crm-tab-pipeline">
            {t('crm.tab.pipeline')}
          </TabsTrigger>
          <TabsTrigger value="leads" data-testid="crm-tab-leads">
            {t('crm.tab.leads')}
          </TabsTrigger>
          <TabsTrigger value="deals" data-testid="crm-tab-deals">
            {t('crm.tab.deals')}
          </TabsTrigger>
          <TabsTrigger value="activities" data-testid="crm-tab-activities">
            {t('crm.tab.activities')}
          </TabsTrigger>
          {isAdmin && (
            <TabsTrigger value="stages" data-testid="crm-tab-stages">
              {t('crm.tab.stages')}
            </TabsTrigger>
          )}
        </TabsList>
        <TabsContent value="pipeline" className={CONTENT}>
          <PipelineTab stages={stages} />
        </TabsContent>
        <TabsContent value="leads" className={CONTENT}>
          <LeadsTab stages={stages} />
        </TabsContent>
        <TabsContent value="deals" className={CONTENT}>
          <DealsTab stages={stages} />
        </TabsContent>
        <TabsContent value="activities" className={CONTENT}>
          <ActivitiesTab />
        </TabsContent>
        {isAdmin && (
          <TabsContent value="stages" className={CONTENT}>
            <StagesTab onSaved={() => void reload()} />
          </TabsContent>
        )}
      </Tabs>
    </div>
  )
}
