/**
 * LinesTable — read-only line table for the purchasing detail pages
 * (formatted qty / money; optional extra column, e.g. "Kembali ke stok").
 */
import { Card } from '@renderer/components/ui/card'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import type { ReactNode } from 'react'

export interface LinesTableRow {
  key: string
  name: string
  sub?: string | null | undefined
  qty: string
  unit?: string | null | undefined
  unitCost: string
  taxRate: string
  /** Line amount (main-computed when available). */
  amount: string
  extra?: ReactNode
}

export function LinesTable({
  rows,
  currency,
  extraHeader,
  testId,
}: {
  rows: readonly LinesTableRow[]
  currency: string
  extraHeader?: string | undefined
  testId: string
}) {
  const t = useT()
  const f = useFormatters()
  return (
    <Card className="flex flex-col gap-3 p-5" data-testid={testId}>
      <h2 className="text-base font-semibold">
        {t('purchasing.lines')}{' '}
        <span className="text-sm font-normal text-muted-foreground">({rows.length})</span>
      </h2>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[36rem] text-sm">
          <thead>
            <tr className="border-b text-xs text-muted-foreground">
              <th className="py-2 pr-2 text-left font-medium">{t('sales.item')}</th>
              <th className="px-2 py-2 text-right font-medium">{t('sales.qty')}</th>
              <th className="px-2 py-2 text-right font-medium">{t('purchasing.unitCost')}</th>
              <th className="px-2 py-2 text-right font-medium">{t('purchasing.taxPct')}</th>
              <th className="py-2 pl-2 text-right font-medium">{t('purchasing.amount')}</th>
              {extraHeader && <th className="py-2 pl-2 text-center font-medium">{extraHeader}</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-border/60">
            {rows.map((r, idx) => (
              <tr key={r.key} data-testid={`${testId}-row-${idx}`}>
                <td className="py-2 pr-2">
                  <div className="font-medium">{r.name}</div>
                  {r.sub && <div className="text-xs text-muted-foreground">{r.sub}</div>}
                </td>
                <td className="px-2 py-2 text-right tabular-nums">
                  {f.qty(r.qty)}
                  {r.unit ? <span className="text-muted-foreground"> {r.unit}</span> : null}
                </td>
                <td className="px-2 py-2 text-right tabular-nums">
                  {f.money(r.unitCost, currency)}
                </td>
                <td className="px-2 py-2 text-right tabular-nums">{f.qty(r.taxRate)}%</td>
                <td className="py-2 pl-2 text-right font-medium tabular-nums">
                  {f.money(r.amount, currency)}
                </td>
                {extraHeader && <td className="py-2 pl-2 text-center">{r.extra}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  )
}
