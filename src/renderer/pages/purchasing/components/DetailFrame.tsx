/**
 * DetailFrame — page frame shared by the purchasing detail pages: Back
 * (history, falling back to the Pembelian list), title, the action bar
 * (primary action last = top-right) and the loading / error / not-found
 * states.
 */
import { Button } from '@renderer/components/ui/button'
import { DetailSkeleton } from '@renderer/components/ui/skeleton'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useOptionalRoute } from '@renderer/router'
import { ArrowLeft } from 'lucide-react'
import type { ReactNode } from 'react'

export interface DetailFrameProps {
  title: string
  subtitle?: ReactNode
  actions?: ReactNode
  loading: boolean
  error: string | null
  onRetry?: (() => void) | undefined
  testId: string
  children?: ReactNode
}

export function DetailFrame({
  title,
  subtitle,
  actions,
  loading,
  error,
  onRetry,
  testId,
  children,
}: DetailFrameProps) {
  const t = useT()
  const route = useOptionalRoute()
  const goBack = () => {
    if (!route) return
    if (route.canGoBack) route.back()
    else route.navigate('purchasing')
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid={testId}>
      <header className="flex flex-wrap items-center justify-between gap-3 border-b px-6 py-4">
        <div className="flex min-w-0 items-center gap-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={goBack}
            className="gap-1.5"
            data-testid={`${testId}-back`}
          >
            <ArrowLeft className="h-4 w-4" />
            {t('common.back')}
          </Button>
          <div className="min-w-0">
            <h1 className="truncate text-xl font-semibold tracking-tight">{title}</h1>
            {subtitle && <div className="text-sm text-muted-foreground">{subtitle}</div>}
          </div>
        </div>
        {!loading && !error && actions && (
          <div className="flex flex-wrap items-center justify-end gap-2">{actions}</div>
        )}
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        {loading ? (
          <DetailSkeleton data-testid={`${testId}-loading`} />
        ) : error ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive bg-destructive/10 px-4 py-3 text-sm text-destructive"
            data-testid={`${testId}-error`}
          >
            <span>{error}</span>
            <div className="flex gap-2">
              {onRetry && (
                <Button type="button" variant="outline" size="sm" onClick={onRetry}>
                  {t('purchasing.retry')}
                </Button>
              )}
              <Button type="button" variant="outline" size="sm" onClick={goBack}>
                {t('common.back')}
              </Button>
            </div>
          </div>
        ) : (
          <div className="settle">{children}</div>
        )}
      </div>
    </div>
  )
}
