/**
 * LineItemsEditor — the line grid shared by quotes, orders, invoices,
 * credit notes, POs, bills and debit notes.
 *
 *   - Controlled + IMMUTABLE: `onChange` always receives a new array of new
 *     objects (see lineItems.ts). Never keep a shared mutable line constant.
 *   - Item pick pre-fills description + the side's default price
 *     (sales → item.sellPrice, purchase → item.defaultCost).
 *   - `priceLabel` defaults to "Harga Satuan" (sales) / "Harga Beli" (purchase).
 *   - Unit price uses MoneyInput; line totals come from `useDocumentAmounts`,
 *     so they add up to the document total (pass `pricesIncludeTax`).
 *   - `showDescription` adds a free-text description under the item (quotes,
 *     orders, POs); `requireItem` is a hint for the placeholder only —
 *     validation is done by the form with `validateLines`.
 *   - `maxQtyByItem` (credit/debit notes) shows "maks. N" and is enforced by
 *     the form.
 *
 * Test ids (prefix = `testIdPrefix`): `${p}-line-item-${i}` (ItemCombobox
 * root; options `${p}-line-item-${i}-option-${itemId}`), `${p}-line-desc-${i}`,
 * `${p}-line-qty-${i}`, `${p}-line-price-${i}`, `${p}-line-tax-${i}`,
 * `${p}-line-total-${i}`, `${p}-line-remove-${i}`, `${p}-add-line`.
 */
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { MoneyInput } from '@renderer/components/ui/money-input'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import type { InventoryItem } from '@shared/ipc'
import { Plus, Trash2 } from 'lucide-react'
import { type DocumentSide, standardTaxRate } from './constants'
import { ItemCombobox } from './ItemCombobox'
import {
  applyItemToLine,
  createEmptyLine,
  type LineDraft,
  type LineErrors,
  removeLine,
  updateLine,
} from './lineItems'
import {
  defaultTaxCodeIdForSide,
  findTaxCode,
  TaxCodePicker,
  taxCodesForSide,
  useTaxCodes,
} from './TaxCodePicker'
import { useDocumentAmounts } from './useDocumentAmounts'

export interface LineItemsEditorProps {
  lines: readonly LineDraft[]
  onChange: (lines: LineDraft[]) => void
  items: readonly InventoryItem[]
  /** Called when an item was created inline (append it to your items state). */
  onItemCreated?: ((item: InventoryItem) => void) | undefined
  /** sales → sellPrice + "Harga Satuan"; purchase → defaultCost + "Harga Beli". */
  side: DocumentSide
  /** Document currency (MoneyInput adornment + totals). */
  currency: string
  /** The unit prices already contain the tax. */
  pricesIncludeTax?: boolean | undefined
  /** Override the price column header. */
  priceLabel?: string | undefined
  /** Tax rate for newly added lines (default 11). */
  defaultTaxRate?: string | undefined
  /** Free-text description under the item picker. */
  showDescription?: boolean | undefined
  /** Validation errors keyed by line key (from validateLines). */
  errors?: Readonly<Record<string, LineErrors>> | undefined
  /** Credit/debit notes: returnable qty per itemId (shows a "max" hint). */
  maxQtyByItem?: Readonly<Record<string, string>> | undefined
  /** Lock item/price/tax (e.g. lines copied from an invoice); qty stays editable. */
  lockItems?: boolean | undefined
  /** Hide "Tambah baris" (credit notes from an invoice). */
  allowAdd?: boolean | undefined
  disabled?: boolean | undefined
  testIdPrefix: string
  className?: string | undefined
}

const GRID =
  'grid grid-cols-[minmax(10rem,1fr)_5.5rem_9rem_8.5rem_4.5rem_8.5rem_2.25rem] items-start gap-2'

export function LineItemsEditor({
  lines,
  onChange,
  items,
  onItemCreated,
  side,
  currency,
  pricesIncludeTax,
  priceLabel,
  defaultTaxRate = standardTaxRate(),
  showDescription,
  errors,
  maxQtyByItem,
  lockItems,
  allowAdd = true,
  disabled,
  testIdPrefix: p,
  className,
}: LineItemsEditorProps) {
  const t = useT()
  const f = useFormatters()
  const { taxCodes, defaults } = useTaxCodes()
  const amounts = useDocumentAmounts(lines, { side, currency, pricesIncludeTax })
  const sideCodes = taxCodesForSide(taxCodes, side)
  const defaultTaxCodeId = defaultTaxCodeIdForSide(taxCodes, defaults, side)
  const priceHeader =
    priceLabel ?? (side === 'sales' ? t('documents.unitPrice') : t('documents.unitCost'))

  const patch = (key: string, change: Partial<Omit<LineDraft, 'key'>>) =>
    onChange(updateLine(lines, key, change))

  const chooseTaxCode = (line: LineDraft, codeId: string): LineDraft => {
    const code = findTaxCode(sideCodes, codeId)
    return {
      ...line,
      taxCodeId: codeId,
      ...(code ? { taxRate: code.rate } : {}),
    }
  }

  return (
    <div className={cn('flex flex-col gap-2', className)} data-testid={`${p}-lines`}>
      <div className="overflow-x-auto">
        <div className="min-w-[42rem]">
          <div className={cn(GRID, 'border-b px-1 pb-2 text-xs font-medium text-muted-foreground')}>
            <span>{t('documents.item')}</span>
            <span className="text-right">{t('documents.qty')}</span>
            <span className="text-right">{priceHeader}</span>
            <span>{t('documents.taxCode')}</span>
            <span className="text-right">{t('documents.taxRate')}</span>
            <span className="text-right">{t('documents.lineTotal')}</span>
            <span className="sr-only">{t('documents.removeLine')}</span>
          </div>
          <div className="flex flex-col divide-y divide-border/60">
            {lines.map((line, idx) => {
              const e = errors?.[line.key]
              const effectiveCodeId =
                line.taxCodeId === undefined ? defaultTaxCodeId : line.taxCodeId
              const selectedCode = findTaxCode(sideCodes, effectiveCodeId)
              const effectiveTaxRate = selectedCode?.rate ?? line.taxRate
              const maxQty = line.itemId ? maxQtyByItem?.[line.itemId] : undefined
              return (
                <div
                  key={line.key}
                  className={cn(GRID, 'px-1 py-2')}
                  data-testid={`${p}-line-${idx}`}
                >
                  <div className="flex min-w-0 flex-col gap-1">
                    {lockItems ? (
                      <div className="truncate py-2 text-sm font-medium">
                        {line.description ||
                          items.find((i) => i.id === line.itemId)?.name ||
                          line.itemId}
                      </div>
                    ) : (
                      <ItemCombobox
                        items={items}
                        value={line.itemId}
                        side={side}
                        disabled={disabled}
                        aria-invalid={e?.item ? true : undefined}
                        aria-label={`${t('documents.item')} ${idx + 1}`}
                        testId={`${p}-line-item-${idx}`}
                        onCreated={onItemCreated}
                        onChange={(_id, item) =>
                          onChange(
                            lines.map((l) =>
                              l.key === line.key ? applyItemToLine(l, item ?? undefined, side) : l
                            )
                          )
                        }
                      />
                    )}
                    {showDescription && !lockItems && (
                      <Input
                        value={line.description}
                        onChange={(ev) => patch(line.key, { description: ev.target.value })}
                        placeholder={t('documents.descriptionPlaceholder')}
                        aria-label={`${t('documents.description')} ${idx + 1}`}
                        disabled={disabled}
                        className="h-8 text-xs"
                        data-testid={`${p}-line-desc-${idx}`}
                      />
                    )}
                    {e?.item && (
                      <p role="alert" className="text-xs text-destructive">
                        {e.item}
                      </p>
                    )}
                  </div>
                  <div className="flex flex-col gap-1">
                    <Input
                      inputMode="decimal"
                      value={line.qty}
                      onChange={(ev) => patch(line.key, { qty: ev.target.value })}
                      aria-label={`${t('documents.qty')} ${idx + 1}`}
                      aria-invalid={e?.qty ? true : undefined}
                      disabled={disabled}
                      className="text-right tabular-nums"
                      data-testid={`${p}-line-qty-${idx}`}
                    />
                    {maxQty !== undefined && (
                      <span className="text-right text-[0.6875rem] text-muted-foreground">
                        {t('documents.maxQty', { qty: f.qty(maxQty) })}
                      </span>
                    )}
                    {e?.qty && (
                      <p role="alert" className="text-right text-xs text-destructive">
                        {e.qty}
                      </p>
                    )}
                  </div>
                  <div className="flex flex-col gap-1">
                    <MoneyInput
                      value={line.unitPrice}
                      currency={currency}
                      hideCurrency
                      onChange={(v) => patch(line.key, { unitPrice: v })}
                      aria-label={`${priceHeader} ${idx + 1}`}
                      aria-invalid={e?.unitPrice ? true : undefined}
                      disabled={disabled || lockItems}
                      placeholder="0"
                      data-testid={`${p}-line-price-${idx}`}
                    />
                    {e?.unitPrice && (
                      <p role="alert" className="text-right text-xs text-destructive">
                        {e.unitPrice}
                      </p>
                    )}
                  </div>
                  <div className="flex flex-col gap-1">
                    <TaxCodePicker
                      side={side}
                      value={effectiveCodeId}
                      onChange={(codeId) =>
                        onChange(
                          lines.map((l) => (l.key === line.key ? chooseTaxCode(l, codeId) : l))
                        )
                      }
                      disabled={disabled || lockItems}
                      ariaLabel={`${t('documents.taxCode')} ${idx + 1}`}
                      testId={`${p}-line-tax-code-${idx}`}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Input
                      inputMode="decimal"
                      value={effectiveTaxRate}
                      onChange={(ev) =>
                        patch(line.key, { taxRate: ev.target.value, taxCodeId: '' })
                      }
                      aria-label={`${t('documents.effectiveRate')} ${idx + 1}`}
                      aria-invalid={e?.taxRate ? true : undefined}
                      disabled={disabled || lockItems || Boolean(selectedCode)}
                      className="text-right tabular-nums"
                      data-testid={`${p}-line-tax-${idx}`}
                    />
                    {e?.taxRate && (
                      <p role="alert" className="text-right text-xs text-destructive">
                        {e.taxRate}
                      </p>
                    )}
                  </div>
                  <div
                    className="py-2 text-right text-sm font-medium tabular-nums"
                    data-testid={`${p}-line-total-${idx}`}
                  >
                    {f.money(amounts.byKey[line.key]?.total ?? '0', currency)}
                  </div>
                  <div className="flex justify-end pt-0.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 text-muted-foreground hover:text-destructive"
                      onClick={() => onChange(removeLine(lines, line.key, defaultTaxRate))}
                      disabled={disabled}
                      title={t('documents.removeLine')}
                      aria-label={`${t('documents.removeLine')} ${idx + 1}`}
                      data-testid={`${p}-line-remove-${idx}`}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </div>
      {allowAdd && (
        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="gap-1.5"
            disabled={disabled}
            onClick={() =>
              onChange([...lines, createEmptyLine(defaultTaxRate, defaultTaxCodeId || undefined)])
            }
            data-testid={`${p}-add-line`}
          >
            <Plus className="h-4 w-4" />
            {t('documents.addLine')}
          </Button>
        </div>
      )}
    </div>
  )
}
