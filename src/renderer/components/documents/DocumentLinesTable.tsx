/**
 * DocumentLinesTable — read-only line table for detail pages (formatted
 * qty / price / PPN / amount). `priceLabel` defaults by `side`.
 *
 * @example
 * <DocumentLinesTable side="sales" currency="IDR" lines={rows} />
 */
import { Card } from '@renderer/components/ui/card'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import type { ReactNode } from 'react'
import type { DocumentSide } from './constants'

export interface DocumentLinesTableRow {
  key: string
  /** SKU / item code. */
  code?: string | null | undefined
  name: string
  description?: string | null | undefined
  qty: string
  unit?: string | null | undefined
  unitPrice: string
  taxRate: string
  /** Line amount before tax (qty × price). */
  amount: string
  /** Extra badge / note under the name (e.g. "Kembali ke stok"). */
  note?: ReactNode
}

export interface DocumentLinesTableProps {
  lines: readonly DocumentLinesTableRow[]
  currency: string
  side: DocumentSide
  priceLabel?: string | undefined
  title?: string | undefined
  className?: string | undefined
  testId?: string | undefined
}

export function DocumentLinesTable({
  lines,
  currency,
  side,
  priceLabel,
  title,
  className,
  testId = 'document-lines',
}: DocumentLinesTableProps) {
  const t = useT()
  const f = useFormatters()
  return (
    <Card className={cn('flex flex-col gap-2 p-4', className)} data-testid={testId}>
      <h3 className="text-sm font-semibold">{title ?? t('documents.linesTitle')}</h3>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[36rem] text-sm">
          <thead>
            <tr className="border-b text-xs text-muted-foreground">
              <th className="w-8 py-2 text-left font-medium">#</th>
              <th className="py-2 text-left font-medium">{t('documents.item')}</th>
              <th className="py-2 text-right font-medium">{t('documents.qty')}</th>
              <th className="py-2 text-right font-medium">
                {priceLabel ??
                  (side === 'sales' ? t('documents.unitPrice') : t('documents.unitCost'))}
              </th>
              <th className="py-2 text-right font-medium">{t('documents.taxRate')}</th>
              <th className="py-2 text-right font-medium">{t('documents.lineTotal')}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {lines.length === 0 ? (
              <tr>
                <td colSpan={6} className="py-6 text-center text-muted-foreground">
                  {t('documents.noLines')}
                </td>
              </tr>
            ) : (
              lines.map((l, idx) => (
                <tr key={l.key} data-testid={`${testId}-row-${idx}`}>
                  <td className="py-2 align-top text-muted-foreground">{idx + 1}</td>
                  <td className="py-2 align-top">
                    <div className="font-medium">{l.name}</div>
                    {(l.code || (l.description && l.description !== l.name)) && (
                      <div className="text-xs text-muted-foreground">
                        {[l.code, l.description && l.description !== l.name ? l.description : null]
                          .filter(Boolean)
                          .join(' · ')}
                      </div>
                    )}
                    {l.note}
                  </td>
                  <td className="py-2 text-right align-top tabular-nums">
                    {f.qty(l.qty)}
                    {l.unit ? <span className="text-muted-foreground"> {l.unit}</span> : null}
                  </td>
                  <td className="py-2 text-right align-top tabular-nums">
                    {f.money(l.unitPrice, currency)}
                  </td>
                  <td className="py-2 text-right align-top tabular-nums">{f.qty(l.taxRate)}%</td>
                  <td className="py-2 text-right align-top font-medium tabular-nums">
                    {f.money(l.amount, currency)}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </Card>
  )
}
