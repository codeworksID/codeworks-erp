/** The item lines of a deal; they become the lines of its quotation. */
import { ItemCombobox } from '@renderer/components/documents/ItemCombobox'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { MoneyInput } from '@renderer/components/ui/money-input'
import { useT } from '@renderer/i18n/LocaleProvider'
import { parseQtyInput } from '@renderer/pages/inventory/inventoryShared'
import type { InventoryItem } from '@shared/ipc'
import type { CrmDealLine } from '@shared/ipc-modules/crm'
import { Plus, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'

export interface LineDraft {
  key: string
  itemId: string
  qty: string
  unitPrice: string
  taxRate: string
}

/** "2.0000" → "2", so a stored line reads like a typed one. */
const plain = (value: string) => parseQtyInput(value) ?? value

export const draftOf = (line: CrmDealLine): LineDraft => ({
  key: line.id,
  itemId: line.itemId,
  qty: plain(line.qty),
  unitPrice: plain(line.unitPrice),
  taxRate: plain(line.taxRate),
})

/** The lines as the channel wants them; null while one is incomplete. */
export function linesToSend(drafts: readonly LineDraft[]) {
  const lines = drafts.flatMap((d) => {
    const qty = parseQtyInput(d.qty)
    const taxRate = parseQtyInput(d.taxRate || '0')
    if (!d.itemId || qty === null || /^[0.]+$/.test(qty) || taxRate === null) return []
    return [{ itemId: d.itemId, qty, unitPrice: d.unitPrice || '0', taxRate }]
  })
  return lines.length === drafts.length ? lines : null
}

const GRID = 'grid grid-cols-[minmax(0,2fr)_6rem_9rem_5rem_2.25rem] items-center gap-2'

export function DealLinesEditor({
  lines,
  onChange,
}: {
  lines: LineDraft[]
  onChange: (lines: LineDraft[]) => void
}) {
  const t = useT()
  const [items, setItems] = useState<InventoryItem[]>([])
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await window.api.listInventoryItems({})
        if (!cancelled) setItems(res.items)
      } catch {
        // The item picker stays empty; the rest of the deal can be saved.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])
  const change = (key: string, next: Partial<LineDraft>) =>
    onChange(lines.map((l) => (l.key === key ? { ...l, ...next } : l)))

  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{t('crm.deal.lines')}</h3>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() =>
            onChange([
              ...lines,
              { key: crypto.randomUUID(), itemId: '', qty: '1', unitPrice: '', taxRate: '0' },
            ])
          }
          data-testid="crm-deal-add-line"
        >
          <Plus className="size-4" aria-hidden />
          {t('crm.deal.addLine')}
        </Button>
      </div>
      {lines.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('crm.deal.linesEmpty')}</p>
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <div className="min-w-[36rem]">
            <div
              className={`${GRID} border-b bg-muted/40 px-3 py-2 text-xs font-medium text-muted-foreground`}
            >
              <span>{t('crm.deal.item')}</span>
              <span className="text-right">{t('crm.deal.qty')}</span>
              <span className="text-right">{t('crm.deal.unitPrice')}</span>
              <span className="text-right">{t('crm.deal.taxRate')}</span>
              <span className="sr-only">{t('crm.deal.removeLine')}</span>
            </div>
            <div className="flex flex-col divide-y">
              {lines.map((line, index) => (
                <div key={line.key} className={`${GRID} px-3 py-2`}>
                  <ItemCombobox
                    items={items}
                    value={line.itemId}
                    side="sales"
                    onCreated={(item) => setItems((prev) => [...prev, item])}
                    onChange={(itemId, item) =>
                      change(line.key, {
                        itemId,
                        ...(item && !line.unitPrice ? { unitPrice: plain(item.sellPrice) } : {}),
                      })
                    }
                    aria-label={t('crm.deal.item')}
                    testId={`crm-deal-line-item-${index}`}
                  />
                  <Input
                    value={line.qty}
                    inputMode="decimal"
                    className="text-right"
                    aria-label={t('crm.deal.qty')}
                    onChange={(e) => change(line.key, { qty: e.target.value })}
                    data-testid={`crm-deal-line-qty-${index}`}
                  />
                  <MoneyInput
                    value={line.unitPrice}
                    currency="base"
                    hideCurrency
                    aria-label={t('crm.deal.unitPrice')}
                    onChange={(unitPrice) => change(line.key, { unitPrice })}
                    data-testid={`crm-deal-line-price-${index}`}
                  />
                  <Input
                    value={line.taxRate}
                    inputMode="decimal"
                    className="text-right"
                    aria-label={t('crm.deal.taxRate')}
                    onChange={(e) => change(line.key, { taxRate: e.target.value })}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-8 text-destructive hover:text-destructive"
                    aria-label={t('crm.deal.removeLine')}
                    onClick={() => onChange(lines.filter((l) => l.key !== line.key))}
                  >
                    <Trash2 className="size-4" aria-hidden />
                  </Button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
