/**
 * Leave (module `hr`): everyone sees their balances and asks for days off;
 * admins also decide requests and keep the types, entitlements and the
 * payroll setting.
 */
import { LeaveIcon } from '@renderer/components/icons'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { useT } from '@renderer/i18n/LocaleProvider'
import { CONTENT, useIsAdmin } from './kit'
import { AllLeaveTab } from './leave/AllLeaveTab'
import { EntitlementsTab } from './leave/EntitlementsTab'
import { LeaveApprovalsTab } from './leave/LeaveApprovalsTab'
import { LeaveSettingsTab } from './leave/LeaveSettingsTab'
import { LeaveTypesTab } from './leave/LeaveTypesTab'
import { MyLeaveTab } from './leave/MyLeaveTab'

export function LeavePage() {
  const t = useT()
  const isAdmin = useIsAdmin()
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-6" data-testid="leave-page">
      <header>
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
          <LeaveIcon className="size-6 text-primary" aria-hidden />
          {t('nav.leave')}
        </h1>
        <p className="text-sm text-muted-foreground">
          {t(isAdmin ? 'hr.leave.subtitleAdmin' : 'hr.leave.subtitle')}
        </p>
      </header>
      <Tabs defaultValue="mine" className="flex min-h-0 flex-1 flex-col">
        <TabsList>
          <TabsTrigger value="mine" data-testid="leave-tab-mine">
            {t('hr.leave.tab.mine')}
          </TabsTrigger>
          {isAdmin && (
            <>
              <TabsTrigger value="approvals" data-testid="leave-tab-approvals">
                {t('hr.tab.approvals')}
              </TabsTrigger>
              <TabsTrigger value="all" data-testid="leave-tab-all">
                {t('hr.leave.tab.all')}
              </TabsTrigger>
              <TabsTrigger value="types" data-testid="leave-tab-types">
                {t('hr.leave.tab.types')}
              </TabsTrigger>
              <TabsTrigger value="entitlements" data-testid="leave-tab-entitlements">
                {t('hr.leave.tab.entitlements')}
              </TabsTrigger>
              <TabsTrigger value="settings" data-testid="leave-tab-settings">
                {t('hr.leave.tab.settings')}
              </TabsTrigger>
            </>
          )}
        </TabsList>
        <TabsContent value="mine" className={CONTENT}>
          <MyLeaveTab />
        </TabsContent>
        {isAdmin && (
          <>
            <TabsContent value="approvals" className={CONTENT}>
              <LeaveApprovalsTab />
            </TabsContent>
            <TabsContent value="all" className={CONTENT}>
              <AllLeaveTab />
            </TabsContent>
            <TabsContent value="types" className={CONTENT}>
              <LeaveTypesTab />
            </TabsContent>
            <TabsContent value="entitlements" className={CONTENT}>
              <EntitlementsTab />
            </TabsContent>
            <TabsContent value="settings" className={CONTENT}>
              <LeaveSettingsTab />
            </TabsContent>
          </>
        )}
      </Tabs>
    </div>
  )
}
