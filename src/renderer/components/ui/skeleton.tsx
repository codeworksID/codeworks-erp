/**
 * Loading placeholders. They keep the shape of what is coming, so nothing
 * jumps when the data arrives, and wait a moment before showing, so a quick
 * load does not flash (see `.skeleton` in index.css).
 */
import { useOptionalT } from '@renderer/i18n/LocaleProvider'
import { cn } from '@renderer/lib/utils'
import { LoaderCircle } from 'lucide-react'
import type { HTMLAttributes } from 'react'

export function Skeleton({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div aria-hidden className={cn('skeleton rounded-md', className)} {...props} />
}

/** Lines of text of uneven length. */
export function SkeletonLines({
  rows = 4,
  className,
  lineClassName = 'h-8',
}: {
  rows?: number
  className?: string
  lineClassName?: string
}) {
  return (
    <div className={cn('flex flex-col gap-2', className)}>
      {Array.from({ length: rows }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder rows
        <Skeleton key={i} className={lineClassName} style={{ width: `${100 - (i % 4) * 7}%` }} />
      ))}
    </div>
  )
}

/** A document page that is loading: a summary card, its lines, a side card. */
export function DetailSkeleton({ 'data-testid': testId }: { 'data-testid'?: string }) {
  const t = useOptionalT()
  return (
    <div
      role="status"
      aria-busy="true"
      className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_20rem]"
      data-testid={testId}
    >
      <span className="sr-only">{t('common.loading')}</span>
      <div className="flex min-w-0 flex-col gap-4">
        <div className="grid grid-cols-2 gap-6 rounded-xl border bg-card p-6 md:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="flex flex-col gap-2">
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-5 w-28" />
            </div>
          ))}
        </div>
        <div className="rounded-xl border bg-card p-6">
          <SkeletonLines rows={5} lineClassName="h-6" className="gap-4" />
        </div>
      </div>
      <div className="hidden rounded-xl border bg-card p-6 xl:block">
        <SkeletonLines rows={4} lineClassName="h-4" className="gap-4" />
      </div>
    </div>
  )
}

export function Spinner({ className }: { className?: string }) {
  return <LoaderCircle aria-hidden className={cn('size-4 shrink-0 animate-spin', className)} />
}

/** "Loading…" with a spinner, for small places where a shape says little. */
export function LoadingText() {
  const t = useOptionalT()
  return (
    <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
      <Spinner />
      {t('common.loading')}
    </span>
  )
}
