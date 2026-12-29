/**
 * LinkedDocuments — the "Dokumen Terkait" panel: quote ↔ order ↔ invoice ↔
 * payments ↔ credit notes ↔ journal. Each entry is clickable when it has
 * `onOpen`.
 *
 * @example
 * <LinkedDocuments items={[
 *   { key: 'so', kind: 'order', number: so.documentNumber, status: so.status, onOpen: () => navigate('orderDetail', { id: so.id }) },
 * ]} />
 */
import { StatusBadge } from '@renderer/components/StatusBadge'
import { Card } from '@renderer/components/ui/card'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { baseCurrency } from '@renderer/state/Region'
import { ChevronRight, Link2 } from 'lucide-react'
import type { ReactNode } from 'react'

export type LinkedDocumentKind =
  | 'quote'
  | 'order'
  | 'invoice'
  | 'payment'
  | 'creditNote'
  | 'journal'
  | 'purchaseOrder'
  | 'bill'
  | 'debitNote'
  | 'recurring'

export interface LinkedDocumentItem {
  key: string
  kind: LinkedDocumentKind
  /** Label for a document that has no kind of its own. */
  kindLabel?: string | undefined
  number: string
  status?: string | null | undefined
  /** Raw status: skip partial/overdue derivation. */
  rawStatus?: boolean | undefined
  /** Shown instead of the status badge, for a document with its own statuses. */
  badge?: ReactNode | undefined
  amount?: string | null | undefined
  currency?: string | undefined
  date?: number | null | undefined
  onOpen?: (() => void) | undefined
}

export interface LinkedDocumentsProps {
  items: readonly LinkedDocumentItem[]
  title?: string | undefined
  className?: string | undefined
  testId?: string | undefined
}

export function LinkedDocuments({
  items,
  title,
  className,
  testId = 'linked-documents',
}: LinkedDocumentsProps) {
  const t = useT()
  const f = useFormatters()
  return (
    <Card className={cn('flex flex-col gap-3 p-4', className)} data-testid={testId}>
      <h3 className="flex items-center gap-2 text-sm font-semibold">
        <Link2 className="h-4 w-4 text-muted-foreground" />
        {title ?? t('documents.linked.title')}
      </h3>
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('documents.linked.empty')}</p>
      ) : (
        <ul className="flex flex-col divide-y">
          {items.map((it) => {
            const body = (
              <>
                <div className="flex min-w-0 flex-col">
                  <span className="text-[0.6875rem] text-muted-foreground">
                    {it.kindLabel ?? t(`documents.linked.kind.${it.kind}`)}
                  </span>
                  <span className="truncate font-mono text-sm">{it.number}</span>
                  {(it.date || it.amount) && (
                    <span className="text-xs text-muted-foreground">
                      {it.date ? f.date(it.date) : ''}
                      {it.date && it.amount ? ' · ' : ''}
                      {it.amount ? f.money(it.amount, it.currency ?? baseCurrency()) : ''}
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {it.badge}
                  {it.status && <StatusBadge status={it.status} raw={it.rawStatus} />}
                  {it.onOpen && <ChevronRight className="h-4 w-4 text-muted-foreground" />}
                </div>
              </>
            )
            return (
              <li key={it.key}>
                {it.onOpen ? (
                  <button
                    type="button"
                    onClick={it.onOpen}
                    className="flex w-full items-center justify-between gap-2 rounded-sm px-1 py-2 text-left hover:bg-muted/60"
                    data-testid={`${testId}-${it.key}`}
                  >
                    {body}
                  </button>
                ) : (
                  <div
                    className="flex items-center justify-between gap-2 px-1 py-2"
                    data-testid={`${testId}-${it.key}`}
                  >
                    {body}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </Card>
  )
}
