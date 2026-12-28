/**
 * ItemCombobox — searchable inventory item picker with "+ Tambah baru"
 * inline create (small dialog → `inventory:createItem`).
 *
 * `side` decides which price the option hint shows and which price field
 * the quick-create dialog asks for first: sales → sellPrice, purchase →
 * defaultCost (both are sent when filled).
 *
 * @example
 * <ItemCombobox items={items} value={line.itemId} side="sales"
 *   onChange={(id, item) => …} onCreated={(item) => setItems((p) => [...p, item])} />
 */

import { Button } from '@renderer/components/ui/button'
import { Combobox, type ComboboxOption } from '@renderer/components/ui/combobox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { MoneyInput } from '@renderer/components/ui/money-input'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { Field } from '@renderer/pages/shared/Field'
import type { InventoryItem } from '@shared/ipc'
import { type FormEvent, useMemo, useState } from 'react'
import type { DocumentSide } from './constants'

export interface ItemComboboxProps {
  items: readonly InventoryItem[]
  value: string
  onChange: (itemId: string, item: InventoryItem | null) => void
  /** Called after a successful inline create (append it to your items list). */
  onCreated?: ((item: InventoryItem) => void) | undefined
  side: DocumentSide
  disabled?: boolean | undefined
  id?: string | undefined
  'aria-invalid'?: boolean | 'true' | 'false' | undefined
  'aria-label'?: string | undefined
  /** Combobox testId root (options: `${testId}-option-${itemId}`). */
  testId?: string | undefined
  /** Hide inactive items from the list (default true; the selected one always shows). */
  activeOnly?: boolean | undefined
}

export function ItemCombobox({
  items,
  value,
  onChange,
  onCreated,
  side,
  disabled,
  id,
  testId = 'item-combobox',
  activeOnly = true,
  ...aria
}: ItemComboboxProps) {
  const t = useT()
  const f = useFormatters()
  const [createOpen, setCreateOpen] = useState(false)
  const [initialName, setInitialName] = useState('')

  const options = useMemo<ComboboxOption[]>(
    () =>
      items
        .filter((it) => !activeOnly || it.isActive || it.id === value)
        .map((it) => {
          const price = side === 'sales' ? it.sellPrice : it.defaultCost
          return {
            value: it.id,
            label: it.name,
            description: `${it.sku} · ${f.money(price)} / ${it.uom}`,
          }
        }),
    [items, activeOnly, value, side, f]
  )

  return (
    <>
      <Combobox
        id={id}
        options={options}
        value={value}
        onChange={(v) => onChange(v, items.find((it) => it.id === v) ?? null)}
        placeholder={t('documents.selectItem')}
        searchPlaceholder={t('documents.searchItem')}
        onCreateNew={(q) => {
          setInitialName(q)
          setCreateOpen(true)
        }}
        createNewLabel={t('documents.createNew')}
        disabled={disabled}
        testId={testId}
        aria-invalid={aria['aria-invalid']}
        aria-label={aria['aria-label'] ?? t('documents.item')}
      />
      {createOpen && (
        <QuickCreateItemDialog
          open={createOpen}
          onOpenChange={setCreateOpen}
          initialName={initialName}
          side={side}
          testId={`${testId}-create-dialog`}
          onCreated={(item) => {
            onCreated?.(item)
            onChange(item.id, item)
          }}
        />
      )}
    </>
  )
}

export interface QuickCreateItemDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialName?: string | undefined
  side: DocumentSide
  onCreated: (item: InventoryItem) => void
  testId?: string | undefined
}

/** Minimal "new item" dialog (name, unit, sell price, cost). SKU is allocated by main. */
export function QuickCreateItemDialog({
  open,
  onOpenChange,
  initialName = '',
  side,
  onCreated,
  testId = 'quick-create-item',
}: QuickCreateItemDialogProps) {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const [name, setName] = useState(initialName)
  const [uom, setUom] = useState('pcs')
  const [sellPrice, setSellPrice] = useState('')
  const [defaultCost, setDefaultCost] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [submitted, setSubmitted] = useState(false)

  const nameError = submitted && name.trim() === '' ? t('documents.error.nameRequired') : null

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setSubmitted(true)
    if (name.trim() === '') return
    setBusy(true)
    setError(null)
    try {
      const res = await window.api.createInventoryItem({
        name: name.trim(),
        uom: uom.trim() || 'pcs',
        ...(sellPrice ? { sellPrice } : {}),
        ...(defaultCost ? { defaultCost } : {}),
      })
      if (!res.ok) {
        setError(plainError(res))
        return
      }
      toast?.({ title: t('documents.newItem.created', { name: res.item.name }) })
      onCreated(res.item)
      onOpenChange(false)
    } catch (err) {
      setError(plainError(err))
    } finally {
      setBusy(false)
    }
  }

  const priceFields = [
    <Field key="sell" label={t('documents.newItem.sellPrice')}>
      <MoneyInput
        value={sellPrice}
        onChange={setSellPrice}
        currency="base"
        data-testid={`${testId}-sell-price`}
      />
    </Field>,
    <Field key="cost" label={t('documents.newItem.defaultCost')}>
      <MoneyInput
        value={defaultCost}
        onChange={setDefaultCost}
        currency="base"
        data-testid={`${testId}-cost`}
      />
    </Field>,
  ]

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="sm:max-w-md" data-testid={testId}>
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4" noValidate>
          <DialogHeader>
            <DialogTitle>{t('documents.newItem.title')}</DialogTitle>
            <DialogDescription>{t('documents.newItem.description')}</DialogDescription>
          </DialogHeader>
          <Field label={t('documents.newItem.name')} required error={nameError}>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoFocus
              data-testid={`${testId}-name`}
            />
          </Field>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label={t('documents.newItem.uom')}>
              <Input
                value={uom}
                onChange={(e) => setUom(e.target.value)}
                data-testid={`${testId}-uom`}
              />
            </Field>
            {side === 'sales' ? priceFields : [priceFields[1], priceFields[0]]}
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={busy} data-testid={`${testId}-submit`}>
              {t('documents.newItem.create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
