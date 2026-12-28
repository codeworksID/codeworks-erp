/**
 * Attendance (module `hr`): everyone clocks in and out here; admins also
 * correct records, import punch files, read the monthly report and link
 * user accounts to employees.
 */
import { AttendanceIcon } from '@renderer/components/icons'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { useT } from '@renderer/i18n/LocaleProvider'
import { ImportTab } from './ImportTab'
import { CONTENT, useIsAdmin } from './kit'
import { MyAttendanceTab } from './MyAttendanceTab'
import { PeopleTab } from './PeopleTab'
import { RecordsTab } from './RecordsTab'
import { ReportTab } from './ReportTab'

export function AttendancePage() {
  const t = useT()
  const isAdmin = useIsAdmin()
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-6" data-testid="attendance-page">
      <header>
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
          <AttendanceIcon className="size-6 text-primary" aria-hidden />
          {t('nav.attendance')}
        </h1>
        <p className="text-sm text-muted-foreground">
          {t(isAdmin ? 'hr.page.subtitleAdmin' : 'hr.page.subtitle')}
        </p>
      </header>
      <Tabs defaultValue="mine" className="flex min-h-0 flex-1 flex-col">
        <TabsList>
          <TabsTrigger value="mine" data-testid="hr-tab-mine">
            {t('hr.tab.mine')}
          </TabsTrigger>
          {isAdmin && (
            <>
              <TabsTrigger value="records" data-testid="hr-tab-records">
                {t('hr.tab.records')}
              </TabsTrigger>
              <TabsTrigger value="import" data-testid="hr-tab-import">
                {t('hr.tab.import')}
              </TabsTrigger>
              <TabsTrigger value="report" data-testid="hr-tab-report">
                {t('hr.tab.report')}
              </TabsTrigger>
              <TabsTrigger value="people" data-testid="hr-tab-people">
                {t('hr.tab.people')}
              </TabsTrigger>
            </>
          )}
        </TabsList>
        <TabsContent value="mine" className={CONTENT}>
          <MyAttendanceTab />
        </TabsContent>
        {isAdmin && (
          <>
            <TabsContent value="records" className={CONTENT}>
              <RecordsTab />
            </TabsContent>
            <TabsContent value="import" className={CONTENT}>
              <ImportTab />
            </TabsContent>
            <TabsContent value="report" className={CONTENT}>
              <ReportTab />
            </TabsContent>
            <TabsContent value="people" className={CONTENT}>
              <PeopleTab />
            </TabsContent>
          </>
        )}
      </Tabs>
    </div>
  )
}
