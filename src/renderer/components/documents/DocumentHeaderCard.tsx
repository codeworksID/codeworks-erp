/**
 * DocumentHeaderCard — top card of every document detail page: type label,
 * number, status badge, party (clickable → party detail), key dates /
 * facts, and the totals column (with IDR equivalents for foreign
 * currency). Actions go in the page header, not here.
 *
 * @example
 * <DocumentHeaderCard
 *   typeLabel={t('route.invoiceDetail')} number={inv.documentNumber}
 *   status={<StatusBadge status={inv.status} … />}
 *   party={{ label: t('documents.customer'), name: inv.customerName, onOpen: () => navigate('customerDetail', { id }) }}
 *   facts={[{ label: t('documents.date'), value: <DateCell value={inv.issuedAtUtc} /> }]}
 *   totals={<DocumentTotals … />}
 * />
 */
import { Card } from '@renderer/components/ui/card'
import { cn } from '@renderer/lib/utils'
import type { ReactNode } from 'react'

export interface DocumentHeaderFact {
  label: string
  value: ReactNode
  testId?: string | undefined
}

export interface DocumentHeaderCardProps {
  /** "Faktur", "Penawaran"… */
  typeLabel: string
  /** Document number (or a draft placeholder). */
  number: string
  /** Usually a <StatusBadge />. */
  status?: ReactNode
  party?:
    | {
        label: string
        name: string
        /** Makes the name a link (e.g. navigate to customerDetail). */
        onOpen?: (() => void) | undefined
        /** Secondary line (code, NPWP…). */
        sub?: string | null | undefined
      }
    | undefined
  facts?: readonly DocumentHeaderFact[] | undefined
  /** Right column (usually <DocumentTotals />). */
  totals?: ReactNode
  /** Banner under the header (e.g. "Draf — belum diposting"). */
  notice?: ReactNode
  className?: string | undefined
  testId?: string | undefined
}

export function DocumentHeaderCard({
  typeLabel,
  number,
  status,
  party,
  facts,
  totals,
  notice,
  className,
  testId = 'document-header',
}: DocumentHeaderCardProps) {
  return (
    <Card className={cn('flex flex-col gap-4 p-5', className)} data-testid={testId}>
      <div className="flex flex-wrap items-start justify-between gap-6">
        <div className="flex min-w-0 flex-1 flex-col gap-4">
          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">{typeLabel}</span>
            <div className="flex flex-wrap items-center gap-3">
              <h2
                className="break-all font-mono text-xl font-semibold"
                data-testid={`${testId}-number`}
              >
                {number}
              </h2>
              {status}
            </div>
          </div>
          {party && (
            <div className="flex flex-col gap-0.5">
              <span className="text-xs text-muted-foreground">{party.label}</span>
              {party.onOpen ? (
                <button
                  type="button"
                  onClick={party.onOpen}
                  className="w-fit text-left text-base font-medium text-primary hover:underline"
                  data-testid={`${testId}-party`}
                >
                  {party.name}
                </button>
              ) : (
                <span className="text-base font-medium" data-testid={`${testId}-party`}>
                  {party.name}
                </span>
              )}
              {party.sub && <span className="text-xs text-muted-foreground">{party.sub}</span>}
            </div>
          )}
          {facts && facts.length > 0 && (
            <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3 xl:grid-cols-4">
              {facts.map((f) => (
                <div key={f.label} className="flex min-w-0 flex-col gap-0.5" data-testid={f.testId}>
                  <dt className="text-xs text-muted-foreground">{f.label}</dt>
                  <dd className="truncate text-sm font-medium">{f.value}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
        {totals && <div className="w-full sm:w-80">{totals}</div>}
      </div>
      {notice}
    </Card>
  )
}
