/**
 * EfakturExportDialog — result of `reports:exportEfaktur`: the Coretax
 * XML file(s) written, how to import them, and every invoice that was
 * left out (with the reason) or needs a second look.
 */
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useRegion } from '@renderer/state/Region'
import type { EfakturIssue } from '@shared/ipc'

export interface EfakturExportResult {
  paths: string[]
  invoiceCount: number
  skipped: EfakturIssue[]
  warnings: EfakturIssue[]
}

function IssueTable({
  issues,
  kind,
  testId,
}: {
  issues: EfakturIssue[]
  kind: 'skip' | 'warn'
  testId: string
}) {
  const t = useT()
  return (
    <div className="max-h-56 overflow-auto rounded-md border">
      <table className="w-full text-sm" data-testid={testId}>
        <thead className="sticky top-0 bg-muted text-left text-xs text-muted-foreground">
          <tr>
            <th className="px-2 py-1 font-medium">{t('reportsHub.efaktur.col.document')}</th>
            <th className="px-2 py-1 font-medium">{t('reportsHub.efaktur.col.reason')}</th>
            <th className="px-2 py-1 font-medium">{t('reportsHub.efaktur.col.detail')}</th>
          </tr>
        </thead>
        <tbody>
          {issues.map((i) => (
            <tr key={`${i.invoiceId}-${i.reason}-${i.detail ?? ''}`} className="border-t align-top">
              <td className="whitespace-nowrap px-2 py-1 font-mono text-xs">{i.documentNumber}</td>
              <td className="px-2 py-1">{t(`reportsHub.efaktur.${kind}.${i.reason}`)}</td>
              <td className="px-2 py-1 text-xs text-muted-foreground">{i.detail ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function EfakturExportDialog({
  result,
  onOpenChange,
}: {
  result: EfakturExportResult | null
  onOpenChange: (open: boolean) => void
}) {
  const t = useT()
  const { country } = useRegion()
  if (country !== 'ID') return null
  return (
    <Dialog open={result !== null} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl" data-testid="efaktur-export-dialog">
        <DialogHeader>
          <DialogTitle>{t('reportsHub.efaktur.title')}</DialogTitle>
          <DialogDescription>
            {result && result.invoiceCount > 0
              ? t('reportsHub.efaktur.summary', { count: result.invoiceCount })
              : t('reportsHub.efaktur.none')}
          </DialogDescription>
        </DialogHeader>
        {result && (
          <div className="flex flex-col gap-3 text-sm">
            {result.paths.length > 0 && (
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-muted-foreground">
                  {t('reportsHub.efaktur.files')}
                </span>
                {result.paths.map((p) => (
                  <code
                    key={p}
                    className="select-all break-all rounded bg-muted px-2 py-1 text-xs"
                    data-testid="efaktur-export-path"
                  >
                    {p}
                  </code>
                ))}
                <p className="text-xs text-muted-foreground">{t('reportsHub.efaktur.howTo')}</p>
              </div>
            )}
            {result.skipped.length > 0 && (
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-destructive">
                  {t('reportsHub.efaktur.skipped', { count: result.skipped.length })}
                </span>
                <IssueTable issues={result.skipped} kind="skip" testId="efaktur-skipped" />
              </div>
            )}
            {result.warnings.length > 0 && (
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-amber-700 dark:text-amber-400">
                  {t('reportsHub.efaktur.warnings', { count: result.warnings.length })}
                </span>
                <IssueTable issues={result.warnings} kind="warn" testId="efaktur-warnings" />
              </div>
            )}
          </div>
        )}
        <DialogFooter>
          <Button type="button" onClick={() => onOpenChange(false)}>
            {t('common.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
