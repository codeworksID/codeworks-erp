/**
 * ItemFormDialog — create / edit an inventory item: SKU (blank ⇒ next
 * number from the sequence), name, unit, default cost (HPP / harga beli),
 * selling price, the low-stock threshold (minimum qty) and the Coretax
 * e-Faktur fields (goods / services, Kode Barang/Jasa, DJP unit).
 */

import { Button } from '@renderer/components/ui/button'
import { Combobox } from '@renderer/components/ui/combobox'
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { accountName } from '@renderer/i18n/active'
import { useT } from '@renderer/i18n/LocaleProvider'
import { plainError } from '@renderer/lib/plainError'
import { peekNextCode } from '@renderer/lib/sequenceUtils'
import { Field } from '@renderer/pages/shared/Field'
import { useRegion } from '@renderer/state/Region'
import {
  EFAKTUR_CODE_RE,
  EFAKTUR_FALLBACK_UNIT,
  EFAKTUR_UNITS,
  type EfakturItemKind,
  unitCodeForUom,
} from '@shared/efaktur'
import type { Account, InventoryItem, Supplier } from '@shared/ipc'
import type { ItemSettings } from '@shared/ipc-modules/stock'
import Decimal from 'decimal.js'
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react'
import { moduleCall, parseQtyInput } from './inventoryShared'

type TrackingMode = ItemSettings['tracking']

const TRACKING_MODES: readonly TrackingMode[] = ['none', 'batch', 'serial']

interface Draft {
  sku: string
  name: string
  uom: string
  defaultCost: string
  sellPrice: string
  minQty: string
  /** Coretax fields; '' = export default (goods, 000000, unit from `uom`). */
  efakturOpt: string
  efakturCode: string
  efakturUnit: string
  /** 'stock' (tracked) or 'service' (no stock; bills post to an expense account). */
  itemType: 'stock' | 'service'
  /** Expense account for a service's purchases; '' = 5900 Beban Lain-lain. */
  expenseAccountId: string
  /** POS barcode; '' = scan the SKU. */
  barcode: string
  /** Stock tracking mode ('' until the stored settings arrive). */
  tracking: TrackingMode | ''
  /** Preferred purchase supplier; '' = none. */
  preferredSupplierId: string
  /** Weight in kg; '' = not set. */
  weightKg: string
}

const EMPTY: Draft = {
  sku: '',
  name: '',
  uom: 'pcs',
  defaultCost: '0',
  sellPrice: '0',
  minQty: '',
  efakturOpt: '',
  efakturCode: '',
  efakturUnit: '',
  itemType: 'stock',
  expenseAccountId: '',
  barcode: '',
  // Settings load from `lots:getItemSettings`; blank until it answers.
  tracking: '',
  preferredSupplierId: '',
  weightKg: '',
}

function canonical(v: string): string {
  try {
    return new Decimal(v || '0').toFixed()
  } catch {
    return v
  }
}

function draftOf(item: InventoryItem | null | undefined): Draft {
  if (!item) return { ...EMPTY }
  return {
    sku: item.sku,
    name: item.name,
    uom: item.uom,
    defaultCost: item.defaultCost,
    sellPrice: item.sellPrice ?? '0',
    minQty: item.minQty ? canonical(item.minQty) : '',
    efakturOpt: item.efakturOpt ?? '',
    efakturCode: item.efakturCode ?? '',
    efakturUnit: item.efakturUnit ?? '',
    itemType: item.itemType ?? 'stock',
    expenseAccountId: item.expenseAccountId ?? '',
    barcode: item.barcode ?? '',
    tracking: '',
    preferredSupplierId: '',
    weightKg: '',
  }
}

/** Runtime shape guard for the `lots:getItemSettings` success payload. */
function isItemSettings(v: unknown): v is ItemSettings {
  if (!v || typeof v !== 'object') return false
  const s = v as Partial<ItemSettings>
  return (
    typeof s.itemId === 'string' &&
    typeof s.tracking === 'string' &&
    (TRACKING_MODES as readonly string[]).includes(s.tracking) &&
    (s.preferredSupplierId === null || typeof s.preferredSupplierId === 'string') &&
    (s.weightKg === null || typeof s.weightKg === 'string')
  )
}

export interface ItemFormDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  item?: InventoryItem | null | undefined
  onSaved?: (item: InventoryItem) => void
  onRequestDelete?: ((item: InventoryItem) => void) | undefined
}

export function ItemFormDialog({
  open,
  onOpenChange,
  item,
  onSaved,
  onRequestDelete,
}: ItemFormDialogProps) {
  const t = useT()
  const { country } = useRegion()
  const isId = country === 'ID'
  const toast = useOptionalToast()?.toast
  const [draft, setDraft] = useState<Draft>(() => draftOf(item))
  const [suggestedSku, setSuggestedSku] = useState<string | null>(null)
  const [errors, setErrors] = useState<{
    name?: string
    minQty?: string
    efakturCode?: string
    tracking?: string
    weightKg?: string
  }>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [formKey, setFormKey] = useState(0)
  const [expenseAccounts, setExpenseAccounts] = useState<Account[]>([])
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  // True until `lots:getItemSettings` answered for the current item; save is
  // blocked so a stale blank draft never overwrites stored settings.
  const [settingsLoading, setSettingsLoading] = useState(false)
  // The settings could not be loaded: block save instead of writing defaults.
  const [settingsFailed, setSettingsFailed] = useState(false)
  const isEdit = Boolean(item)
  const isService = draft.itemType === 'service'

  // Expense accounts a service's purchases can post to.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    void Promise.resolve()
      .then(() => window.api.listAccounts({}))
      .then((res) => {
        if (!cancelled) setExpenseAccounts(res.accounts.filter((a) => a.type === 'expense'))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [open])

  // Preferred-supplier options. Deferred one microtask like the accounts
  // effect above, so a bridge without the method rejects instead of throwing
  // inside the effect.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    void Promise.resolve()
      .then(() => window.api.listSuppliers({}))
      .then((res) => {
        if (!cancelled && res.ok) setSuppliers(res.suppliers)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [open])

  // Stock tracking settings of the item being edited ('' + 'none' on create).
  const itemId = item?.id
  useEffect(() => {
    if (!open) return
    if (!itemId) {
      setSettingsFailed(false)
      setSettingsLoading(false)
      setDraft((p) => (p.tracking === '' ? { ...p, tracking: 'none' } : p))
      return
    }
    let cancelled = false
    setSettingsFailed(false)
    setSettingsLoading(true)
    const call = moduleCall()
    if (!call) {
      // No module bridge (older preload): there is nothing to write to, so
      // the untracked default is safe and save stays available.
      setSettingsLoading(false)
      setDraft((p) => (p.tracking === '' ? { ...p, tracking: 'none' } : p))
      return
    }
    void Promise.resolve()
      .then(() => call('lots:getItemSettings', { itemId }))
      .then((res) => {
        if (cancelled) return
        if (!res.ok || !('settings' in res) || !isItemSettings(res.settings)) {
          // Never fall back to none/null/null: saving that would overwrite
          // the stored tracking settings on the server.
          setSettingsFailed(true)
          return
        }
        const settings = res.settings
        setDraft((p) => ({
          ...p,
          tracking: settings.tracking,
          preferredSupplierId: settings.preferredSupplierId ?? '',
          weightKg: settings.weightKg ? canonical(settings.weightKg) : '',
        }))
      })
      .catch(() => {
        if (!cancelled) setSettingsFailed(true)
      })
      .finally(() => {
        if (!cancelled) setSettingsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [itemId, open])

  const resetNew = useCallback(() => {
    setFormKey((n) => n + 1)
    setDraft({ ...EMPTY, tracking: 'none' })
    setErrors({})
    setFormError(null)
    setSettingsLoading(false)
    setSuggestedSku(null)
    void peekNextCode('inventory_item').then((code) => setSuggestedSku(code))
  }, [])

  // Latest item prop, read by the reset effect below. Keying that reset on
  // open/itemId rather than item identity keeps the draft, field errors and
  // form error intact when a settings refusal refreshes the parent's item.
  const latestItem = useRef(item)
  latestItem.current = item

  useEffect(() => {
    if (!open) return
    const current = latestItem.current
    if (current && current.id === itemId) {
      setDraft(draftOf(current))
      setErrors({})
      setFormError(null)
    } else {
      resetNew()
    }
  }, [open, itemId, resetNew])

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((p) => ({ ...p, [k]: v }))

  const save = async (andNew: boolean) => {
    if (saving) return
    if (settingsFailed) {
      setFormError(t('stock.form.settingsLoadFailed'))
      return
    }
    const next: typeof errors = {}
    if (!draft.name.trim()) next.name = t('inventory.form.nameRequired')
    const minQty = draft.minQty.trim() === '' ? null : parseQtyInput(draft.minQty)
    if (draft.minQty.trim() !== '' && minQty === null)
      next.minQty = t('inventory.form.minQtyInvalid')
    const code = draft.efakturCode.trim()
    if (code && !EFAKTUR_CODE_RE.test(code))
      next.efakturCode = t('inventory.form.efakturCodeInvalid')
    const weightKg = draft.weightKg.trim() === '' ? null : parseQtyInput(draft.weightKg)
    if (draft.weightKg.trim() !== '' && weightKg === null)
      next.weightKg = t('stock.form.weightInvalid')
    // Saving while the stored settings are still unknown would blank them.
    if (settingsLoading) next.tracking = t('stock.form.settingsLoading')
    setErrors(next)
    if (Object.keys(next).length > 0) return
    setSaving(true)
    setFormError(null)
    try {
      const payload: {
        sku: string
        name: string
        uom?: string
        defaultCost?: string
        sellPrice?: string
        minQty?: string | null
        efakturOpt?: EfakturItemKind | null
        efakturCode?: string | null
        efakturUnit?: string | null
        itemType?: 'stock' | 'service'
        expenseAccountId?: string | null
        barcode?: string | null
      } = {
        sku: draft.sku.trim(),
        name: draft.name.trim(),
      }
      // Type: on create only when not the default; on edit when changed.
      if (draft.itemType !== (isEdit ? (item?.itemType ?? 'stock') : 'stock')) {
        payload.itemType = draft.itemType
      }
      const barcode = draft.barcode.trim()
      if (isEdit ? barcode !== (item?.barcode ?? '') : barcode !== '') {
        payload.barcode = barcode || null
      }
      const expense = isService ? draft.expenseAccountId : ''
      if (isEdit ? expense !== (item?.expenseAccountId ?? '') : expense !== '') {
        payload.expenseAccountId = expense || null
      }
      if (draft.uom.trim()) payload.uom = draft.uom.trim()
      if (draft.defaultCost.trim()) payload.defaultCost = draft.defaultCost.trim()
      payload.sellPrice = draft.sellPrice.trim() || '0'
      if (minQty !== null) payload.minQty = minQty
      else if (isEdit && item?.minQty) payload.minQty = null
      // Coretax fields: on create when set; on edit only when changed
      // (a field emptied back to its default is sent as null).
      const changed = (next: string, stored: string | null | undefined) =>
        isEdit ? next !== (stored ?? '') : next !== ''
      if (changed(draft.efakturOpt, item?.efakturOpt)) {
        payload.efakturOpt = (draft.efakturOpt || null) as EfakturItemKind | null
      }
      if (changed(code, item?.efakturCode)) payload.efakturCode = code || null
      if (changed(draft.efakturUnit, item?.efakturUnit)) {
        payload.efakturUnit = draft.efakturUnit || null
      }
      const res = item
        ? await window.api.updateInventoryItem({ id: item.id, ...payload })
        : await window.api.createInventoryItem(payload)
      if (!res.ok) {
        setFormError(plainError(res))
        return
      }
      // Stock tracking settings live in their own table and only exist once
      // the item does, so they are written after the item itself saved.
      // No module bridge (older preload) means there is nothing to write to.
      const call = moduleCall()
      const settings = call
        ? await call('lots:setItemSettings', {
            itemId: res.item.id,
            // A service is never tracked and never carries weight.
            tracking: isService ? 'none' : ((draft.tracking || 'none') as TrackingMode),
            preferredSupplierId: draft.preferredSupplierId || null,
            weightKg: isService ? null : weightKg,
          })
        : null
      if (settings && !settings.ok) {
        // The item is saved; only the tracking part failed, so report it as a
        // field error and keep the dialog open.
        setErrors(
          settings.code === 'TRACKING_LOCKED'
            ? { ...next, tracking: t('stock.form.trackingLocked') }
            : next
        )
        setFormError(
          settings.code === 'TRACKING_LOCKED' ? t('stock.form.trackingLocked') : settings.message
        )
        onSaved?.(res.item)
        return
      }
      toast?.({
        title: t('inventory.itemSaved'),
        description: `${res.item.sku} · ${res.item.name}`,
      })
      onSaved?.(res.item)
      if (andNew) resetNew()
      else onOpenChange(false)
    } catch (err) {
      setFormError(plainError(err))
    } finally {
      setSaving(false)
    }
  }

  // What "automatic" resolves to for the current free-text unit.
  const autoUnitCode = unitCodeForUom(draft.uom) ?? EFAKTUR_FALLBACK_UNIT
  const autoUnitLabel = `${EFAKTUR_UNITS.find((u) => u.code === autoUnitCode)?.label ?? ''} (${autoUnitCode})`

  const onKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault()
      void save(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent formKey={formKey} className="sm:max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{isEdit ? t('inventory.editItem') : t('inventory.newItem')}</DialogTitle>
          <DialogDescription>
            {isEdit ? t('inventory.form.editDesc') : t('inventory.form.newDesc')}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3 py-1 sm:grid-cols-2"
          noValidate
          onKeyDown={onKeyDown}
          onSubmit={(e) => {
            e.preventDefault()
            void save(false)
          }}
        >
          <Field label={t('inventory.sku')} hint={isEdit ? undefined : t('inventory.skuAuto')}>
            <Input
              value={draft.sku}
              onChange={(e) => set('sku', e.target.value)}
              data-testid="inventory-sku-input"
              className="font-mono"
              placeholder={isEdit ? undefined : (suggestedSku ?? '')}
            />
          </Field>
          <Field label={t('inventory.name')} required error={errors.name}>
            <Input
              value={draft.name}
              onChange={(e) => set('name', e.target.value)}
              data-testid="inventory-name-input"
              placeholder={t('inventory.form.namePlaceholder')}
              autoFocus
            />
          </Field>
          <Field
            label={t('inventory.form.itemType')}
            hint={t(`inventory.form.itemTypeHint.${draft.itemType}`)}
          >
            {(p) => (
              <Select
                value={draft.itemType}
                onValueChange={(v) => set('itemType', v === 'service' ? 'service' : 'stock')}
              >
                <SelectTrigger id={p.id} data-testid="inventory-item-type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="stock">{t('inventory.form.itemType.stock')}</SelectItem>
                  <SelectItem value="service">{t('inventory.form.itemType.service')}</SelectItem>
                </SelectContent>
              </Select>
            )}
          </Field>
          {isService ? (
            <Field
              label={t('inventory.form.expenseAccount')}
              hint={t('inventory.form.expenseAccountHint')}
            >
              {(p) => (
                <Select
                  value={draft.expenseAccountId || 'default'}
                  onValueChange={(v) => set('expenseAccountId', v === 'default' ? '' : v)}
                >
                  <SelectTrigger id={p.id} data-testid="inventory-expense-account">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="default">
                      {t('inventory.form.expenseAccountDefault')}
                    </SelectItem>
                    {expenseAccounts
                      .filter((a) => a.isActive)
                      .map((a) => (
                        <SelectItem key={a.id} value={a.id}>
                          {a.code} · {accountName(a.code, a.name)}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
          ) : (
            <span className="hidden sm:block" aria-hidden />
          )}
          <Field label={t('inventory.form.barcode')} hint={t('inventory.form.barcodeHint')}>
            <Input
              value={draft.barcode}
              onChange={(e) => set('barcode', e.target.value)}
              className="font-mono"
              data-testid="inventory-barcode-input"
            />
          </Field>
          <Field label={t('inventory.uom')}>
            <Input
              value={draft.uom}
              onChange={(e) => set('uom', e.target.value)}
              data-testid="inventory-uom-input"
              placeholder={t('inventory.form.uomPlaceholder')}
            />
          </Field>
          {isService ? (
            <span className="hidden sm:block" aria-hidden />
          ) : (
            <Field
              label={t('inventory.form.minQty')}
              error={errors.minQty}
              hint={t('inventory.form.minQtyHint')}
            >
              <Input
                value={draft.minQty}
                onChange={(e) => set('minQty', e.target.value)}
                inputMode="decimal"
                data-testid="inventory-minqty-input"
                placeholder="0"
              />
            </Field>
          )}
          <Field label={t('inventory.form.defaultCost')} hint={t('inventory.form.defaultCostHint')}>
            <MoneyInput
              value={draft.defaultCost}
              onChange={(v) => set('defaultCost', v)}
              currency="base"
              data-testid="inventory-defaultcost-input"
            />
          </Field>
          <Field label={t('inventory.form.sellPrice')} hint={t('inventory.form.sellPriceHint')}>
            <MoneyInput
              value={draft.sellPrice}
              onChange={(v) => set('sellPrice', v)}
              currency="base"
              data-testid="inventory-sellprice-input"
            />
          </Field>

          {isId && (
            <>
              <p className="pt-1 text-xs font-medium text-muted-foreground sm:col-span-2">
                {t('inventory.form.efakturSection')}
              </p>
              <Field label={t('inventory.form.efakturOpt')}>
                {(p) => (
                  <Select
                    value={draft.efakturOpt || 'A'}
                    onValueChange={(v) => set('efakturOpt', v)}
                  >
                    <SelectTrigger id={p.id} data-testid="inventory-efaktur-opt">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="A">{t('inventory.form.efakturOpt.A')}</SelectItem>
                      <SelectItem value="B">{t('inventory.form.efakturOpt.B')}</SelectItem>
                    </SelectContent>
                  </Select>
                )}
              </Field>
              <Field
                label={t('inventory.form.efakturCode')}
                error={errors.efakturCode}
                hint={t('inventory.form.efakturCodeHint')}
              >
                <Input
                  value={draft.efakturCode}
                  onChange={(e) => set('efakturCode', e.target.value.replace(/\D/g, ''))}
                  inputMode="numeric"
                  maxLength={6}
                  placeholder="000000"
                  className="font-mono"
                  data-testid="inventory-efaktur-code"
                />
              </Field>
              <Field
                label={t('inventory.form.efakturUnit')}
                hint={t('inventory.form.efakturUnitHint')}
                className="sm:col-span-2"
              >
                {(p) => (
                  <Select
                    value={draft.efakturUnit || 'auto'}
                    onValueChange={(v) => set('efakturUnit', v === 'auto' ? '' : v)}
                  >
                    <SelectTrigger id={p.id} data-testid="inventory-efaktur-unit">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">
                        {t('inventory.form.efakturUnitAuto', { unit: autoUnitLabel })}
                      </SelectItem>
                      {EFAKTUR_UNITS.map((u) => (
                        <SelectItem key={u.code} value={u.code}>
                          {u.label} ({u.code})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>
            </>
          )}

          <p className="pt-1 text-xs font-medium text-muted-foreground sm:col-span-2">
            {t('stock.form.section')}
          </p>
          <Field
            label={t('stock.form.tracking')}
            hint={t(`stock.form.trackingHint.${draft.tracking || 'none'}`)}
            error={errors.tracking}
          >
            {(p) => (
              <Select
                value={draft.tracking || 'none'}
                onValueChange={(v) =>
                  set(
                    'tracking',
                    (TRACKING_MODES as readonly string[]).includes(v) ? (v as TrackingMode) : 'none'
                  )
                }
                disabled={settingsLoading || isService}
              >
                <SelectTrigger id={p.id} data-testid="stock-tracking-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TRACKING_MODES.map((mode) => (
                    <SelectItem key={mode} value={mode}>
                      {t(`stock.form.tracking.${mode}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>
          <Field
            label={t('stock.form.weight')}
            hint={t('stock.form.weightHint')}
            error={errors.weightKg}
          >
            <Input
              value={draft.weightKg}
              onChange={(e) => set('weightKg', e.target.value)}
              inputMode="decimal"
              placeholder="0"
              disabled={isService}
              className="text-right tabular-nums"
              data-testid="stock-weight-input"
            />
          </Field>
          <Field
            label={t('stock.form.supplier')}
            hint={t('stock.form.supplierHint')}
            className="sm:col-span-2"
          >
            <Combobox
              options={suppliers.map((s) => ({ value: s.id, label: s.name, description: s.code }))}
              value={draft.preferredSupplierId || null}
              onChange={(v) => set('preferredSupplierId', v)}
              placeholder={t('stock.form.supplierNone')}
              clearable
              disabled={settingsLoading}
              testId="stock-preferred-supplier"
            />
          </Field>

          {(formError || settingsFailed) && (
            <div
              role="alert"
              className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive sm:col-span-2"
              data-testid="stock-form-error"
            >
              {formError ?? t('stock.form.settingsLoadFailed')}
            </div>
          )}

          <DialogFooter className="flex flex-wrap gap-2 pt-3 sm:col-span-2">
            {isEdit && item && onRequestDelete && (
              <Button
                type="button"
                variant="destructive"
                className="sm:mr-auto"
                onClick={() => onRequestDelete(item)}
                disabled={saving}
                data-testid="inventory-soft-delete"
              >
                {t('inventory.softDelete')}
              </Button>
            )}
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            {!isEdit && (
              <Button
                type="button"
                variant="outline"
                disabled={saving || settingsFailed}
                onClick={() => void save(true)}
                data-testid="inventory-save-new"
              >
                {t('inventory.form.saveAndNew')}
              </Button>
            )}
            <Button
              type="submit"
              disabled={saving || settingsFailed}
              data-testid="inventory-create"
            >
              {saving ? t('common.saving') : t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
