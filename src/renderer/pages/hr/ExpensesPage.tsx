/**
 * Expenses (module `hr`): everyone claims back what they paid for the
 * company; admins also approve and pay claims, hand out cash advances and
 * keep the categories.
 */
import { ExpensesIcon } from '@renderer/components/icons'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { useT } from '@renderer/i18n/LocaleProvider'
import { AdvancesTab } from './expenses/AdvancesTab'
import { AllClaimsTab } from './expenses/AllClaimsTab'
import { CategoriesTab } from './expenses/CategoriesTab'
import { ClaimApprovalsTab } from './expenses/ClaimApprovalsTab'
import { ClaimsToPayTab } from './expenses/ClaimsToPayTab'
import { MyClaimsTab } from './expenses/MyClaimsTab'
import { CONTENT, useIsAdmin } from './kit'

export function ExpensesPage() {
  const t = useT()
  const isAdmin = useIsAdmin()
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-6" data-testid="expenses-page">
      <header>
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
          <ExpensesIcon className="size-6 text-primary" aria-hidden />
          {t('nav.expenses')}
        </h1>
        <p className="text-sm text-muted-foreground">
          {t(isAdmin ? 'hr.expense.subtitleAdmin' : 'hr.expense.subtitle')}
        </p>
      </header>
      <Tabs defaultValue="mine" className="flex min-h-0 flex-1 flex-col">
        <TabsList>
          <TabsTrigger value="mine" data-testid="expenses-tab-mine">
            {t('hr.expense.tab.mine')}
          </TabsTrigger>
          {isAdmin && (
            <>
              <TabsTrigger value="approvals" data-testid="expenses-tab-approvals">
                {t('hr.tab.approvals')}
              </TabsTrigger>
              <TabsTrigger value="pay" data-testid="expenses-tab-pay">
                {t('hr.expense.tab.pay')}
              </TabsTrigger>
              <TabsTrigger value="all" data-testid="expenses-tab-all">
                {t('hr.expense.tab.all')}
              </TabsTrigger>
              <TabsTrigger value="advances" data-testid="expenses-tab-advances">
                {t('hr.expense.tab.advances')}
              </TabsTrigger>
              <TabsTrigger value="categories" data-testid="expenses-tab-categories">
                {t('hr.expense.tab.categories')}
              </TabsTrigger>
            </>
          )}
        </TabsList>
        <TabsContent value="mine" className={CONTENT}>
          <MyClaimsTab />
        </TabsContent>
        {isAdmin && (
          <>
            <TabsContent value="approvals" className={CONTENT}>
              <ClaimApprovalsTab />
            </TabsContent>
            <TabsContent value="pay" className={CONTENT}>
              <ClaimsToPayTab />
            </TabsContent>
            <TabsContent value="all" className={CONTENT}>
              <AllClaimsTab />
            </TabsContent>
            <TabsContent value="advances" className={CONTENT}>
              <AdvancesTab />
            </TabsContent>
            <TabsContent value="categories" className={CONTENT}>
              <CategoriesTab />
            </TabsContent>
          </>
        )}
      </Tabs>
    </div>
  )
}
