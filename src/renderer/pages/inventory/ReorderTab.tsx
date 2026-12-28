/**
 * ReorderTab — reorder rules plus the suggestions derived from them.
 *
 * Rules are one row per (item, warehouse) and are edited in a dialog
 * (`reorder:saveRule` / `reorder:deleteRule`). Suggestions come from
 * `reorder:suggestions`; the user ticks rows, adjusts the quantity and
 * picks the supplier per row, then turns them into draft purchase orders
 * (`reorder:createPurchaseOrders`, D11). A row with no supplier cannot be
 * ticked until one is chosen.
 */

import { DataTable } from '@renderer/components/DataTable'
import { Button } from '@renderer/components/ui/button'
import { Combobox } from '@renderer/components/ui/combobox'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { plainError } from '@renderer/lib/plainError'
import { Field, QtyCell } from '@renderer/pages/shared/Field'
import { useRoute } from '@renderer/router'
import type { InventoryItem, Supplier } from '@shared/ipc'
import type { ReorderRule, ReorderSuggestion } from '@shared/ipc-modules/stock'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import Decimal from 'decimal.js'
import { AlertTriangle, PackageSearch, Pencil, Plus, ShoppingCart, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  inventoryErrorMessage,
  moduleCall,
  parseQtyInput,
  type WarehouseOption,
  warehouseLabel,
} from './inventoryShared'

/** One suggestion row plus its editable checkbox / qty / supplier state. */
interface SuggestionRow extends ReorderSuggestion {
  checked: boolean
  /** Quantity the user will order ('' = the suggested one). */
  qty: string
  /** Supplier chosen for this row ('' = none yet). */
  supplierId: string
}

/** What the table renders: the row plus its derived supplier availability. */
interface SuggestionViewRow extends SuggestionRow {
  /** The chosen supplier is gone from the loaded supplier list. */
  supplierMissing: boolean
}

interface RuleDraft {
  itemId: string
  warehouseId: string
  reorderLevel: string
  reorderQty: string
}

const EMPTY_RULE: RuleDraft = { itemId: '', warehouseId: '', reorderLevel: '0', reorderQty: '1' }

export interface ReorderTabProps {
  warehouses: readonly WarehouseOption[]
  defaultWarehouseId?: string | undefined
}

export function ReorderTab({ warehouses, defaultWarehouseId }: ReorderTabProps) {
  const t = useT()
  const { navigate } = useRoute()
  const toast = useOptionalToast()?.toast
  const [rules, setRules] = useState<ReorderRule[]>([])
  const [rulesError, setRulesError] = useState<string | null>(null)
  const [rows, setRows] = useState<SuggestionRow[]>([])
  const [suggestionsError, setSuggestionsError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [warehouseId, setWarehouseId] = useState('')
  const [items, setItems] = useState<InventoryItem[]>([])
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  /** False until `masters:listSuppliers` answered: a suggested supplier is
   *  only judged "gone" against a list that really arrived, so rows keep the
   *  supplier the backend suggested until then. */
  const [suppliersReady, setSuppliersReady] = useState(false)
  const [ruleOpen, setRuleOpen] = useState(false)
  const [ruleDraft, setRuleDraft] = useState<RuleDraft>({ ...EMPTY_RULE })
  /** The rule being edited (null = adding a new one). */
  const [editing, setEditing] = useState<ReorderRule | null>(null)
  const [ruleErrors, setRuleErrors] = useState<{ itemId?: string; reorderQty?: string }>({})
  const [ruleSaving, setRuleSaving] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState<ReorderRule | null>(null)
  const [creating, setCreating] = useState(false)

  // Option lists of the rule dialog and the per-row supplier pickers. The
  // calls run in one guarded async block: a bridge without them (older
  // preload, isolated component test) just leaves both lists empty.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const [itemRes, supplierRes] = await Promise.all([
          window.api.listInventoryItems({}),
          window.api.listSuppliers({}),
        ])
        if (cancelled) return
        if (itemRes.ok) setItems(itemRes.items.filter((it) => it.itemType !== 'service'))
        if (supplierRes.ok) setSuppliers(supplierRes.suppliers)
      } catch {
        // No option lists: the rules dialog and pickers stay empty.
      } finally {
        if (!cancelled) setSuppliersReady(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const call = moduleCall()
  // Responses from an older filter are ignored once a newer request starts.
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    setRulesError(null)
    setSuggestionsError(null)
    const filter = warehouseId ? { warehouseId } : {}
    if (!call) {
      setRules([])
      setRows([])
      if (seq === loadSeq.current) setLoading(false)
      return
    }
    try {
      const [rulesRes, sugRes] = await Promise.all([
        call('reorder:listRules', filter),
        call('reorder:suggestions', filter),
      ])
      if (seq !== loadSeq.current) return
      if (rulesRes.ok) setRules(rulesRes.rules)
      else {
        setRules([])
        setRulesError(inventoryErrorMessage(t, rulesRes))
      }
      if (sugRes.ok) {
        setRows(
          sugRes.suggestions.map((s) => ({
            ...s,
            checked: false,
            qty: s.suggestedQty,
            supplierId: s.supplierId ?? '',
          }))
        )
      } else {
        setRows([])
        setSuggestionsError(inventoryErrorMessage(t, sugRes))
      }
    } catch (err) {
      if (seq !== loadSeq.current) return
      setRules([])
      setRows([])
      setSuggestionsError(plainError(err))
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [call, t, warehouseId])

  useEffect(() => {
    void load()
    return () => {
      loadSeq.current += 1
    }
  }, [load])

  // A supplier the backend suggested may have been soft-deleted since. This
  // is derived, never stored: it only turns true once the list really
  // arrived, and it follows the row's own supplier pick immediately.
  const supplierIds = useMemo(() => new Set(suppliers.map((s) => s.id)), [suppliers])
  const viewRows = useMemo<SuggestionViewRow[]>(
    () =>
      rows.map((r) => ({
        ...r,
        supplierMissing: suppliersReady && r.supplierId !== '' && !supplierIds.has(r.supplierId),
      })),
    [rows, supplierIds, suppliersReady]
  )

  const supplierOptions = useMemo(
    () => suppliers.map((s) => ({ value: s.id, label: s.name, description: s.code })),
    [suppliers]
  )

  const patchRow = useCallback((key: string, patch: Partial<SuggestionRow>) => {
    setRows((prev) => prev.map((r) => (rowKey(r) === key ? { ...r, ...patch } : r)))
  }, [])

  const checkedCount = viewRows.filter((r) => r.checked && canPick(r)).length
  const pickable = viewRows.filter(canPick)
  const allPicked = pickable.length > 0 && pickable.every((r) => r.checked)

  const toggleAll = useCallback(() => {
    const keys = new Set(pickable.map(rowKey))
    setRows((prev) => prev.map((r) => (keys.has(rowKey(r)) ? { ...r, checked: !allPicked } : r)))
  }, [allPicked, pickable])

  const createPurchaseOrders = useCallback(async () => {
    if (creating || !call) return
    const picked = viewRows.filter((r) => r.checked && canPick(r))
    if (picked.length === 0) {
      toast?.({ title: t('stock.reorder.nothingSelected'), variant: 'destructive' })
      return
    }
    const invalid = picked.find((r) => parseQtyInput(r.qty) === null)
    if (invalid) {
      toast?.({
        title: t('stock.reorder.invalidQty'),
        description: `${invalid.sku} · ${invalid.itemName}`,
        variant: 'destructive',
      })
      return
    }
    setCreating(true)
    try {
      const res = await call('reorder:createPurchaseOrders', {
        lines: picked.map((r) => ({
          itemId: r.itemId,
          warehouseId: r.warehouseId,
          qty: parseQtyInput(r.qty) ?? r.qty,
          supplierId: r.supplierId,
        })),
      })
      if (!res.ok) {
        toast?.({
          title: t('stock.reorder.createFailed'),
          description: inventoryErrorMessage(t, res),
          variant: 'destructive',
        })
        return
      }
      // One toast per new draft PO so each links to its own detail page.
      for (const id of res.purchaseOrderIds) {
        toast?.({
          title: t('stock.reorder.draftCreated'),
          description: (
            <button
              type="button"
              className="text-left font-medium text-primary underline underline-offset-4"
              onClick={() => navigate('poDetail', { id })}
              data-testid={`reorder-po-link-${id}`}
            >
              {t('stock.reorder.openDraft')}
            </button>
          ),
        })
      }
      await load()
    } catch (err) {
      toast?.({
        title: t('stock.reorder.createFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setCreating(false)
    }
  }, [call, creating, load, navigate, t, toast, viewRows])

  const openAddRule = useCallback(() => {
    setEditing(null)
    setRuleDraft({
      ...EMPTY_RULE,
      warehouseId: warehouseId || defaultWarehouseId || (warehouses[0]?.id ?? ''),
    })
    setRuleErrors({})
    setRuleOpen(true)
  }, [defaultWarehouseId, warehouseId, warehouses])

  const openEditRule = useCallback((rule: ReorderRule) => {
    setEditing(rule)
    setRuleDraft({
      itemId: rule.itemId,
      warehouseId: rule.warehouseId,
      reorderLevel: rule.reorderLevel,
      reorderQty: rule.reorderQty,
    })
    setRuleErrors({})
    setRuleOpen(true)
  }, [])

  const saveRule = useCallback(async () => {
    if (ruleSaving || !call) return
    const next: { itemId?: string; reorderQty?: string } = {}
    if (!ruleDraft.itemId) next.itemId = t('stock.reorder.ruleItemRequired')
    const qty = parseQtyInput(ruleDraft.reorderQty)
    if (qty === null || new Decimal(qty).lte(0)) {
      next.reorderQty = t('stock.reorder.ruleQtyInvalid')
    }
    setRuleErrors(next)
    if (Object.keys(next).length > 0) return
    const level = parseQtyInput(ruleDraft.reorderLevel) ?? '0'
    setRuleSaving(true)
    try {
      const res = await call('reorder:saveRule', {
        itemId: ruleDraft.itemId,
        warehouseId: ruleDraft.warehouseId,
        reorderLevel: level,
        reorderQty: qty ?? ruleDraft.reorderQty,
      })
      if (!res.ok) {
        toast?.({
          title: t('stock.reorder.ruleSaveFailed'),
          description: inventoryErrorMessage(t, res),
          variant: 'destructive',
        })
        return
      }
      setRuleOpen(false)
      toast?.({ title: t('stock.reorder.ruleSaved') })
      await load()
    } catch (err) {
      toast?.({
        title: t('stock.reorder.ruleSaveFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setRuleSaving(false)
    }
  }, [call, load, ruleDraft, ruleSaving, t, toast])

  const deleteRule = useCallback(
    async (rule: ReorderRule) => {
      if (!call) return
      try {
        const res = await call('reorder:deleteRule', {
          itemId: rule.itemId,
          warehouseId: rule.warehouseId,
        })
        if (!res.ok) {
          toast?.({
            title: t('stock.reorder.ruleDeleteFailed'),
            description: inventoryErrorMessage(t, res),
            variant: 'destructive',
          })
          return
        }
        setConfirmDelete(null)
        toast?.({ title: t('stock.reorder.ruleDeleted') })
        await load()
      } catch (err) {
        toast?.({
          title: t('stock.reorder.ruleDeleteFailed'),
          description: plainError(err),
          variant: 'destructive',
        })
      }
    },
    [call, load, t, toast]
  )

  const ruleColumns = useMemo(() => {
    const helper = legacyCreateColumnHelper<ReorderRule & RowData>()
    return [
      helper.accessor('sku', {
        header: t('inventory.sku'),
        cell: (info) => (
          <span
            className="font-mono text-xs font-medium"
            data-testid={`rule-sku-${info.row.index}`}
          >
            {info.getValue()}
          </span>
        ),
      }),
      helper.accessor('itemName', { header: t('inventory.name'), meta: { grow: 2 } }),
      helper.accessor('warehouseCode', { header: t('inventory.warehouse') }),
      helper.accessor('reorderLevel', {
        header: t('stock.reorder.level'),
        size: 140,
        meta: { align: 'right' },
        cell: (info) => <QtyCell value={info.getValue()} />,
      }),
      helper.accessor('reorderQty', {
        header: t('stock.reorder.orderQty'),
        size: 140,
        meta: { align: 'right' },
        cell: (info) => <QtyCell value={info.getValue()} />,
      }),
      helper.display({
        id: 'actions',
        header: '',
        size: 84,
        meta: { align: 'right' },
        cell: (info) => {
          const rule = info.row.original
          return (
            <div className="flex justify-end gap-1">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7"
                aria-label={t('common.edit')}
                onClick={() => openEditRule(rule)}
                data-testid={`rule-edit-${rule.itemId}`}
              >
                <Pencil className="size-3.5" aria-hidden />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7 text-destructive"
                aria-label={t('common.delete')}
                onClick={() => setConfirmDelete(rule)}
                data-testid={`rule-delete-${rule.itemId}`}
              >
                <Trash2 className="size-3.5" aria-hidden />
              </Button>
            </div>
          )
        },
      }),
    ]
  }, [openEditRule, t])

  const suggestionColumns = useMemo(() => {
    const helper = legacyCreateColumnHelper<SuggestionViewRow & RowData>()
    return [
      helper.display({
        id: 'pick',
        // The select-all control lives in the toolbar: a checkbox inside the
        // table header's sort button would nest interactive elements.
        header: () => <span className="sr-only">{t('stock.reorder.pick')}</span>,
        size: 44,
        cell: (info) => {
          const row = info.row.original
          const pickable = canPick(row)
          return (
            <input
              type="checkbox"
              className="size-4 accent-primary disabled:cursor-not-allowed"
              // A row that lost its supplier shows unchecked while its stored
              // choice stays, so re-picking a supplier restores it.
              checked={pickable && row.checked}
              disabled={!pickable}
              onChange={(e) => patchRow(rowKey(row), { checked: e.target.checked })}
              aria-label={`${row.sku} ${row.itemName}`}
              data-testid={`reorder-pick-${row.itemId}-${row.warehouseId}`}
            />
          )
        },
      }),
      helper.accessor('sku', {
        header: t('inventory.sku'),
        meta: { grow: 2 },
        cell: (info) => (
          <span className="min-w-0">
            <span className="block truncate">{info.row.original.itemName}</span>
            <span className="block font-mono text-xs text-muted-foreground">{info.getValue()}</span>
          </span>
        ),
      }),
      helper.accessor('warehouseCode', { header: t('inventory.warehouse'), size: 140 }),
      helper.accessor('onHand', {
        header: t('stock.reorder.onHand'),
        size: 130,
        meta: { align: 'right' },
        cell: (info) => <QtyCell value={info.getValue()} />,
      }),
      helper.accessor('onOrder', {
        header: t('stock.reorder.onOrder'),
        size: 130,
        meta: { align: 'right' },
        cell: (info) => <QtyCell value={info.getValue()} />,
      }),
      helper.accessor('reorderLevel', {
        header: t('stock.reorder.level'),
        size: 130,
        meta: { align: 'right' },
        cell: (info) => <QtyCell value={info.getValue()} />,
      }),
      helper.accessor('qty', {
        header: t('stock.reorder.orderQty'),
        size: 140,
        meta: { align: 'right' },
        cell: (info) => {
          const row = info.row.original
          const parsedQty = parseQtyInput(row.qty)
          const invalid = parsedQty === null || new Decimal(parsedQty).lte(0)
          return (
            <div className="flex flex-col gap-1">
              <Input
                value={row.qty}
                onChange={(e) => patchRow(rowKey(row), { qty: e.target.value })}
                inputMode="decimal"
                className="h-8 text-right tabular-nums"
                aria-label={t('stock.reorder.orderQty')}
                aria-invalid={invalid || undefined}
                data-testid={`reorder-qty-${row.itemId}-${row.warehouseId}`}
              />
              {invalid && (
                <span className="text-xs text-destructive" data-testid="reorder-qty-invalid">
                  {t('stock.reorder.qtyInvalid')}
                </span>
              )}
            </div>
          )
        },
      }),
      helper.accessor('supplierId', {
        header: t('stock.reorder.supplier'),
        cell: (info) => {
          const row = info.row.original
          const value = row.supplierMissing ? '' : row.supplierId
          return (
            <div className="flex min-w-[10rem] flex-col gap-1">
              <Combobox
                options={supplierOptions}
                value={value || null}
                onChange={(v) => patchRow(rowKey(row), { supplierId: v })}
                placeholder={t('stock.reorder.supplierNone')}
                clearable
                className="h-8"
                aria-label={`${t('stock.reorder.supplier')} ${row.sku}`}
                testId={`reorder-supplier-${row.itemId}-${row.warehouseId}`}
              />
              {row.supplierMissing && (
                <span className="flex items-center gap-1 text-xs text-destructive">
                  <AlertTriangle className="size-3 shrink-0" aria-hidden />
                  {t('stock.reorder.supplierGone')}
                </span>
              )}
            </div>
          )
        },
      }),
    ]
  }, [patchRow, supplierOptions, t])

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4" data-testid="inventory-tab-reorder">
      <section className="flex min-h-0 flex-col gap-2" data-testid="reorder-rules">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-1.5 text-sm font-semibold">
            <PackageSearch className="size-4 text-muted-foreground" aria-hidden />
            {t('stock.reorder.rulesTitle')}
          </h2>
          <div className="flex items-center gap-2">
            <Select
              value={warehouseId || 'all'}
              onValueChange={(v) => setWarehouseId(v === 'all' ? '' : v)}
            >
              <SelectTrigger
                className="h-8 w-52"
                aria-label={t('inventory.warehouse')}
                data-testid="reorder-warehouse"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('stock.reorder.allWarehouses')}</SelectItem>
                {warehouses.map((w) => (
                  <SelectItem key={w.id} value={w.id}>
                    {warehouseLabel(w)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button type="button" size="sm" onClick={openAddRule} data-testid="reorder-rule-new">
              <Plus className="size-4" aria-hidden />
              {t('stock.reorder.newRule')}
            </Button>
          </div>
        </div>
        {rulesError && (
          <div
            role="alert"
            className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
            data-testid="reorder-rules-error"
          >
            {rulesError}
          </div>
        )}
        <DataTable<ReorderRule>
          columns={ruleColumns}
          data={rules}
          loading={loading && rules.length === 0}
          showFilter={false}
          showFooter={false}
          minHeight={120}
          maxHeight="22rem"
          ariaLabel={t('stock.reorder.rulesTitle')}
          emptyState={t('stock.reorder.rulesEmpty')}
          emptyDescription={t('stock.reorder.rulesEmptyBody')}
        />
      </section>

      <section className="flex min-h-0 flex-1 flex-col gap-2" data-testid="reorder-suggestions">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">
            {t('stock.reorder.suggestionsTitle')}
            <span className="ml-2 text-xs font-normal text-muted-foreground">
              {t('stock.reorder.selectedCount', { count: checkedCount })}
            </span>
          </h2>
          <div className="flex items-center gap-2">
            <label className="flex h-8 items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                className="size-4 accent-primary"
                checked={allPicked}
                disabled={pickable.length === 0}
                onChange={toggleAll}
                aria-label={t('stock.reorder.selectAll')}
                data-testid="reorder-select-all"
              />
              {t('stock.reorder.selectAll')}
            </label>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void load()}
              disabled={loading}
              data-testid="reorder-reload"
            >
              {t('stock.reorder.reload')}
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => void createPurchaseOrders()}
              disabled={creating || checkedCount === 0}
              data-testid="reorder-create-po"
            >
              <ShoppingCart className="size-4" aria-hidden />
              {creating ? t('common.saving') : t('stock.reorder.createDrafts')}
            </Button>
          </div>
        </div>
        {suggestionsError && (
          <div
            role="alert"
            className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
            data-testid="reorder-suggestions-error"
          >
            {suggestionsError}
          </div>
        )}
        <DataTable<SuggestionViewRow>
          columns={suggestionColumns}
          data={viewRows}
          loading={loading && rows.length === 0}
          showFilter={false}
          showFooter={false}
          minHeight={160}
          maxHeight="none"
          ariaLabel={t('stock.reorder.suggestionsTitle')}
          emptyState={t('stock.reorder.suggestionsEmpty')}
          emptyDescription={t('stock.reorder.suggestionsEmptyBody')}
        />
      </section>

      <Dialog open={ruleOpen} onOpenChange={setRuleOpen}>
        <DialogContent className="sm:max-w-lg" data-testid="reorder-rule-dialog">
          <DialogHeader>
            <DialogTitle>
              {editing ? t('stock.reorder.editRule') : t('stock.reorder.newRule')}
            </DialogTitle>
            <DialogDescription>{t('stock.reorder.ruleDesc')}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field
              label={t('inventory.item')}
              required
              error={ruleErrors.itemId}
              className="sm:col-span-2"
            >
              <Combobox
                options={items
                  .filter((it) => editing === null || it.id === editing.itemId)
                  .map((it) => ({ value: it.id, label: it.name, description: it.sku }))}
                value={ruleDraft.itemId || null}
                onChange={(v) => setRuleDraft((p) => ({ ...p, itemId: v }))}
                placeholder={t('stock.reorder.pickItem')}
                disabled={editing !== null}
                testId="reorder-rule-item"
              />
            </Field>
            <Field label={t('inventory.warehouse')} required className="sm:col-span-2">
              {(p) => (
                <Select
                  value={ruleDraft.warehouseId}
                  onValueChange={(v) => setRuleDraft((pp) => ({ ...pp, warehouseId: v }))}
                  disabled={editing !== null}
                >
                  <SelectTrigger id={p.id} data-testid="reorder-rule-warehouse">
                    <SelectValue placeholder={t('stock.reorder.pickWarehouse')} />
                  </SelectTrigger>
                  <SelectContent>
                    {warehouses.map((w) => (
                      <SelectItem key={w.id} value={w.id}>
                        {warehouseLabel(w)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
            <Field label={t('stock.reorder.level')} hint={t('stock.reorder.levelHint')}>
              <Input
                value={ruleDraft.reorderLevel}
                onChange={(e) => setRuleDraft((p) => ({ ...p, reorderLevel: e.target.value }))}
                inputMode="decimal"
                className="text-right tabular-nums"
                data-testid="reorder-rule-level"
              />
            </Field>
            <Field
              label={t('stock.reorder.orderQty')}
              hint={t('stock.reorder.orderQtyHint')}
              error={ruleErrors.reorderQty}
            >
              <Input
                value={ruleDraft.reorderQty}
                onChange={(e) => setRuleDraft((p) => ({ ...p, reorderQty: e.target.value }))}
                inputMode="decimal"
                className="text-right tabular-nums"
                data-testid="reorder-rule-qty"
              />
            </Field>
          </div>
          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" onClick={() => setRuleOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              onClick={() => void saveRule()}
              disabled={ruleSaving}
              data-testid="reorder-rule-save"
            >
              {ruleSaving ? t('common.saving') : t('common.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmDelete !== null}
        onOpenChange={(open) => !open && setConfirmDelete(null)}
        title={t('stock.reorder.deleteRuleTitle')}
        description={
          confirmDelete
            ? t('stock.reorder.deleteRuleBody', {
                sku: confirmDelete.sku,
                warehouse: confirmDelete.warehouseCode,
              })
            : ''
        }
        confirmLabel={t('common.delete')}
        variant="destructive"
        onConfirm={() => {
          if (confirmDelete) void deleteRule(confirmDelete)
        }}
        testId="reorder-rule-confirm-delete"
      />
    </div>
  )
}

/** Stable key of a suggestion row: one per (item, warehouse). */
export function rowKey(row: Pick<ReorderSuggestion, 'itemId' | 'warehouseId'>): string {
  return `${row.itemId}\u0000${row.warehouseId}`
}

/** A row can be ticked only with a supplier that still exists (D11). */
export function canPick(row: Pick<SuggestionViewRow, 'supplierId' | 'supplierMissing'>): boolean {
  return row.supplierId !== '' && !row.supplierMissing
}
