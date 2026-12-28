/**
 * DetailShell — page frame shared by the sales detail pages: back button,
 * title, action buttons (primary right-most), loading / not-found states,
 * and a two-column body (main + side panels) that collapses on narrow
 * windows.
 */
import { Button } from '@renderer/components/ui/button'
import { Card } from '@renderer/components/ui/card'
import { DetailSkeleton } from '@renderer/components/ui/skeleton'
import { useT } from '@renderer/i18n/LocaleProvider'
import { ArrowLeft } from 'lucide-react'
import type { ReactNode } from 'react'

export interface DetailShellProps {
  title: string
  subtitle?: ReactNode
  actions?: ReactNode
  loading: boolean
  notFound: boolean
  onBack: () => void
  /** Main column (header card, lines). */
  children?: ReactNode
  /** Side column (payments, linked documents, attachments). */
  side?: ReactNode
  testId: string
}

export function DetailShell({
  title,
  subtitle,
  actions,
  loading,
  notFound,
  onBack,
  children,
  side,
  testId,
}: DetailShellProps) {
  const t = useT()
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 p-6" data-testid={testId}>
      <header
        className="flex flex-wrap items-center justify-between gap-3"
        data-testid="sales-detail-titlebar"
      >
        <div className="flex min-w-0 items-center gap-3">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onBack}
            aria-label={t('common.back')}
            data-testid={`${testId}-back`}
          >
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div className="min-w-0">
            <h1 className="truncate text-xl font-semibold tracking-tight">{title}</h1>
            {subtitle && <div className="text-xs text-muted-foreground">{subtitle}</div>}
          </div>
        </div>
        {!loading && !notFound && actions && (
          <div
            className="flex flex-wrap items-center justify-end gap-2"
            data-testid={`${testId}-actions`}
          >
            {actions}
          </div>
        )}
      </header>
      {loading ? (
        <DetailSkeleton data-testid={`${testId}-loading`} />
      ) : notFound ? (
        <Card
          className="flex flex-col items-center gap-3 p-8 text-center"
          data-testid={`${testId}-not-found`}
        >
          <p className="text-sm text-muted-foreground">{t('sales.detail.notFound')}</p>
          <Button type="button" variant="outline" onClick={onBack}>
            {t('sales.detail.backToList')}
          </Button>
        </Card>
      ) : (
        <div className="settle grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_20rem]">
          <div className="flex min-w-0 flex-col gap-4" data-testid="sales-detail-main">
            {children}
          </div>
          {side && (
            <div className="flex min-w-0 flex-col gap-4" data-testid="sales-detail-side">
              {side}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
