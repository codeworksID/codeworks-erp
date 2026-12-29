/**
 * AdjustmentsTab — Stok Opname & Penyesuaian.
 *
 * Flow: create a DRAFT (warehouse, kind, reason; an opname can snapshot
 * the whole warehouse) → COUNT (enter the physical qty per line, add /
 * remove items, save the draft) → REVIEW the differences (only-differences
 * toggle, value impact) → POST (stock movements + journal 1300 vs 5300).
 * Posted documents are read-only.
 */

import { DataTable } from '@renderer/components/DataTable'
import {
  DocumentLotsButton,
  useDocumentLots,
  useLotRequiredLine,
} from '@renderer/components/documents/LotsDialog'
import { StatusBadge } from '@renderer/components/StatusBadge'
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
import { FilterChips } from '@renderer/components/ui/filter-chips'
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
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import { DateCell, Field, MoneyCell } from '@renderer/pages/shared/Field'
import type { InventoryItem, StockAdjustment, StockAdjustmentLine } from '@shared/ipc'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import Decimal from 'decimal.js'
import {
  CheckCircle2,
  ClipboardCheck,
  ClipboardList,
  Plus,
  Save,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  dec,
  inventoryErrorMessage,
  parseQtyInput,
  useWarehouseLabel,
  type WarehouseOption,
  warehouseLabel,
} from './inventoryShared'

type AdjustmentWithLines = StockAdjustment & { lines: StockAdjustmentLine[] }

/** Editable line in the counting grid. */
export interface CountLine {
  /** The saved draft line's id — lots are stored against it (D7). */
  lineId: string
  itemId: string
  sku: string
  name: string
  uom: string
  systemQty: string
  counted: string
  unitCost: string
}

/** Difference + value impact of one line (counted − system). */
export function lineDiff(line: Pick<CountLine, 'systemQty' | 'counted' | 'unitCost'>): {
  diff: Decimal
  value: Decimal
  valid: boolean
} {
  const counted = parseQtyInput(line.counted)
  if (counted === null) return { diff: new Decimal(0), value: new Decimal(0), valid: false }
  const diff = new Decimal(counted).minus(dec(line.systemQty))
  return { diff, value: diff.mul(dec(line.unitCost)), valid: true }
}

function toCountLines(adj: AdjustmentWithLines): CountLine[] {
  return adj.lines.map((l) => ({
    lineId: l.id,
    itemId: l.itemId,
    sku: l.sku,
    name: l.name,
    uom: l.uom,
    systemQty: l.systemQty,
    counted: dec(l.countedQty).toFixed(),
    unitCost: l.unitCost,
  }))
}

export function AdjustmentsTab({
  warehouses,
  defaultWarehouseId,
}: {
  warehouses: WarehouseOption[]
  defaultWarehouseId: string
}) {
  const t = useT()
  const warehouseLabel = useWarehouseLabel()
  const toast = useOptionalToast()?.toast
  const [list, setList] = useState<StockAdjustment[]>([])
  const [loading, setLoading] = useState(true)
  const [chips, setChips] = useState<string[]>([])
  const [createKind, setCreateKind] = useState<'opname' | 'adjustment' | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const res = await window.api.listStockAdjustments({})
      if (res?.ok) setList(res.adjustments)
    } catch (err) {
      toast?.({
        title: t('inventory.err.loadFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setLoading(false)
    }
  }, [t, toast])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const counts = useMemo(
    () => ({
      draft: list.filter((a) => a.status === 'draft').length,
      posted: list.filter((a) => a.status === 'posted').length,
    }),
    [list]
  )
  const filterFn = useMemo(
    () => (chips.length === 0 ? undefined : (a: StockAdjustment) => chips.includes(a.status)),
    [chips]
  )

  const columns = useMemo(() => {
    const helper = legacyCreateColumnHelper<StockAdjustment & RowData>()
    return [
      helper.accessor((a) => a.documentNumber ?? '', {
        id: 'number',
        header: t('inventory.adj.number'),
        meta: { label: t('inventory.adj.number') },
        cell: (info) => (
          <span className="font-mono text-xs">
            {(info.row.original as StockAdjustment).documentNumber ?? t('inventory.adj.noNumber')}
          </span>
        ),
      }),
      helper.accessor((a) => a.postedAtUtc ?? a.createdAt, {
        id: 'date',
        header: t('inventory.adj.date'),
        meta: { label: t('inventory.adj.date') },
        cell: (info) => {
          const a = info.row.original as StockAdjustment
          return <DateCell value={a.postedAtUtc ?? a.createdAt} />
        },
      }),
      helper.accessor('warehouseName', {
        header: t('inventory.warehouse'),
        cell: (info) => warehouseLabel(info.getValue()),
      }),
      helper.accessor('kind', {
        header: t('inventory.adj.kind'),
        cell: (info) =>
          info.getValue() === 'opname'
            ? t('inventory.adj.kindOpname')
            : t('inventory.adj.kindAdjustment'),
      }),
      helper.accessor('reason', {
        header: t('inventory.adj.reason'),
        cell: (info) => <span className="text-muted-foreground">{info.getValue() || '–'}</span>,
      }),
      helper.accessor('lineCount', {
        header: t('inventory.adj.lines'),
        size: 100,
        meta: { align: 'right' },
      }),
      helper.accessor((a) => Number(a.totalValueDiff), {
        id: 'value',
        header: t('inventory.adj.valueDiff'),
        meta: { align: 'right', label: t('inventory.adj.valueDiff') },
        cell: (info) => {
          const v = (info.row.original as StockAdjustment).totalValueDiff
          return (
            <MoneyCell
              value={v}
              className={cn(
                dec(v).isNegative()
                  ? 'text-red-600 dark:text-red-400'
                  : dec(v).gt(0) && 'text-emerald-700 dark:text-emerald-400'
              )}
            />
          )
        },
      }),
      helper.accessor('status', {
        header: t('inventory.adj.status'),
        cell: (info) => <StatusBadge status={info.getValue()} raw />,
      }),
    ]
  }, [t, warehouseLabel])

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="inventory-tab-adjustments">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <FilterChips
          options={[
            { value: 'draft', label: t('status.draft'), count: counts.draft },
            { value: 'posted', label: t('status.posted'), count: counts.posted },
          ]}
          value={chips}
          onChange={setChips}
          allLabel={t('inventory.list.chipAll')}
          testId="adjustment-chips"
        />
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => setCreateKind('adjustment')}
            data-testid="adjustment-new-adjustment"
          >
            <SlidersHorizontal className="h-4 w-4" aria-hidden />
            {t('inventory.adj.newAdjustment')}
          </Button>
          <Button
            type="button"
            onClick={() => setCreateKind('opname')}
            data-testid="adjustment-new-opname"
          >
            <ClipboardList className="h-4 w-4" aria-hidden />
            {t('inventory.adj.newOpname')}
          </Button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        <DataTable<StockAdjustment>
          columns={columns}
          data={list}
          loading={loading && list.length === 0}
          {...(filterFn ? { filterFn } : {})}
          onRowClick={(a) => setEditingId(a.id)}
          ariaLabel={t('inventory.tab.adjustments')}
          emptyState={t('inventory.adj.empty')}
          emptyDescription={t('inventory.adj.emptyBody')}
          emptyAction={{
            label: t('inventory.adj.newOpname'),
            onClick: () => setCreateKind('opname'),
          }}
          filterPlaceholder={t('inventory.adj.search')}
        />
      </div>

      <CreateAdjustmentDialog
        kind={createKind}
        onClose={() => setCreateKind(null)}
        warehouses={warehouses}
        defaultWarehouseId={defaultWarehouseId}
        onCreated={(id) => {
          setCreateKind(null)
          setEditingId(id)
          void refresh()
        }}
      />

      <AdjustmentEditor
        id={editingId}
        onClose={() => setEditingId(null)}
        onChanged={() => void refresh()}
      />
    </div>
  )
}

// ── Create dialog ─────────────────────────────────────────────────────────

function useItemsAndLevels(warehouseId: string, enabled: boolean) {
  const [items, setItems] = useState<InventoryItem[]>([])
  const [levels, setLevels] = useState<Record<string, string>>({})
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    void (async () => {
      try {
        const res = await window.api.listInventoryItems({})
        // Services hold no stock, so they never appear on a stock count.
        if (!cancelled && res.ok) {
          setItems(res.items.filter((i) => i.isActive && i.itemType !== 'service'))
        }
      } catch {
        // leave empty
      }
    })()
    return () => {
      cancelled = true
    }
  }, [enabled])
  useEffect(() => {
    if (!enabled || !warehouseId) return
    let cancelled = false
    void (async () => {
      try {
        const res = await window.api.listStockLevels({ warehouseId })
        if (cancelled || !res?.ok) return
        const map: Record<string, string> = {}
        for (const l of res.levels) if (l.warehouseId === warehouseId) map[l.itemId] = l.qty
        setLevels(map)
      } catch {
        setLevels({})
      }
    })()
    return () => {
      cancelled = true
    }
  }, [enabled, warehouseId])
  return { items, levels }
}

function CreateAdjustmentDialog({
  kind,
  onClose,
  warehouses,
  defaultWarehouseId,
  onCreated,
}: {
  kind: 'opname' | 'adjustment' | null
  onClose: () => void
  warehouses: WarehouseOption[]
  defaultWarehouseId: string
  onCreated: (id: string) => void
}) {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast
  const open = kind !== null
  const [warehouseId, setWarehouseId] = useState(defaultWarehouseId)
  const [reason, setReason] = useState('')
  const [whole, setWhole] = useState(true)
  const [itemId, setItemId] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { items, levels } = useItemsAndLevels(warehouseId, open)

  useEffect(() => {
    if (!open) return
    setWarehouseId((w) => w || defaultWarehouseId)
    setReason('')
    setWhole(kind === 'opname')
    setItemId('')
    setError(null)
  }, [open, kind, defaultWarehouseId])

  const needsItem = kind === 'adjustment' || !whole
  const disabledReason = !warehouseId
    ? t('inventory.adj.pickWarehouse')
    : needsItem && !itemId
      ? t('inventory.adj.pickItem')
      : null

  const submit = async () => {
    if (!kind || disabledReason) return
    setSaving(true)
    setError(null)
    try {
      const res = await window.api.createStockAdjustment({
        warehouseId,
        kind,
        reason: reason.trim() || null,
        lines: needsItem ? [{ itemId, countedQty: dec(levels[itemId] ?? '0').toFixed() }] : [],
        ...(kind === 'opname' && whole ? { wholeWarehouse: true } : {}),
      })
      if (!res.ok) {
        setError(inventoryErrorMessage(t, res))
        return
      }
      toast?.({ title: t('inventory.adj.draftCreated') })
      onCreated(res.adjustment.id)
    } catch (err) {
      setError(plainError(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg" data-testid="adjustment-create-dialog">
        <DialogHeader>
          <DialogTitle>
            {kind === 'opname' ? t('inventory.adj.newOpname') : t('inventory.adj.newAdjustment')}
          </DialogTitle>
          <DialogDescription>
            {kind === 'opname'
              ? t('inventory.adj.newOpnameDesc')
              : t('inventory.adj.newAdjustmentDesc')}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <Field label={t('inventory.warehouse')} required>
            {(p) => (
              <Select value={warehouseId} onValueChange={setWarehouseId}>
                <SelectTrigger id={p.id} data-testid="adjustment-create-warehouse">
                  <SelectValue placeholder={t('inventory.adj.pickWarehouse')} />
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
          <Field label={t('inventory.adj.reason')}>
            <Input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={500}
              placeholder={
                kind === 'opname'
                  ? t('inventory.adj.reasonOpnamePlaceholder')
                  : t('inventory.adj.reasonPlaceholder')
              }
              data-testid="adjustment-create-reason"
            />
          </Field>
          {kind === 'opname' && (
            <label className="flex cursor-pointer items-start gap-2 rounded-md border p-3 text-sm">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={whole}
                onChange={(e) => setWhole(e.target.checked)}
                data-testid="adjustment-create-whole"
              />
              <span>
                <span className="font-medium">{t('inventory.adj.wholeWarehouse')}</span>
                <span className="block text-xs text-muted-foreground">
                  {t('inventory.adj.wholeWarehouseHint')}
                </span>
              </span>
            </label>
          )}
          {needsItem && (
            <Field
              label={t('inventory.adj.firstItem')}
              required
              hint={t('inventory.adj.firstItemHint')}
            >
              {(p) => (
                <Combobox
                  id={p.id}
                  options={items.map((i) => ({
                    value: i.id,
                    label: i.name,
                    description: `${i.sku} · ${t('inventory.adj.onHand', { qty: f.qty(levels[i.id] ?? '0'), uom: i.uom })}`,
                  }))}
                  value={itemId}
                  onChange={(v) => setItemId(v)}
                  placeholder={t('inventory.adj.pickItem')}
                  testId="adjustment-create-item"
                />
              )}
            </Field>
          )}
          {error && (
            <div
              role="alert"
              className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              {error}
            </div>
          )}
          <DialogFooter className="flex-wrap items-center gap-2">
            {disabledReason && (
              <p className="mr-auto text-xs text-muted-foreground">{disabledReason}</p>
            )}
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              disabled={saving || disabledReason !== null}
              data-testid="adjustment-create-submit"
            >
              {saving ? t('common.saving') : t('inventory.adj.createDraft')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

// ── Editor (count → review → post) ────────────────────────────────────────

const STEPS = ['draft', 'count', 'review', 'post'] as const

function AdjustmentEditor({
  id,
  onClose,
  onChanged,
}: {
  id: string | null
  onClose: () => void
  onChanged: () => void
}) {
  const t = useT()
  const warehouseLabel = useWarehouseLabel()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast
  const open = id !== null
  const [adj, setAdj] = useState<AdjustmentWithLines | null>(null)
  const [lines, setLines] = useState<CountLine[]>([])
  const [reason, setReason] = useState('')
  const [dirty, setDirty] = useState(false)
  const [saves, setSaves] = useState(0)
  const [onlyDiff, setOnlyDiff] = useState(false)
  const [saving, setSaving] = useState(false)
  const [confirmPost, setConfirmPost] = useState(false)
  const [addItemId, setAddItemId] = useState('')
  const [error, setError] = useState<string | null>(null)
  const { items, levels } = useItemsAndLevels(
    adj?.warehouseId ?? '',
    open && adj?.status === 'draft'
  )

  const apply = useCallback((a: AdjustmentWithLines) => {
    setAdj(a)
    setLines(toCountLines(a))
    setReason(a.reason ?? '')
    setDirty(false)
    setSaves((n) => n + 1)
  }, [])

  useEffect(() => {
    if (!id) {
      setAdj(null)
      setLines([])
      return
    }
    let cancelled = false
    setError(null)
    setOnlyDiff(false)
    void (async () => {
      try {
        const res = await window.api.getStockAdjustment({ id })
        if (cancelled) return
        if (res?.ok && res.adjustment) apply(res.adjustment)
        else setError(t('inventory.err.notFound'))
      } catch (err) {
        if (!cancelled) setError(plainError(err))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [id, apply, t])

  const isDraft = adj?.status === 'draft'
  const computed = useMemo(() => lines.map((l) => ({ line: l, ...lineDiff(l) })), [lines])
  /** Stored lots (D7) of the saved draft; a null id skips the load. */
  const storedLots = useDocumentLots('stock_adjustment', isDraft && adj ? adj.id : null)
  const [postFail, setPostFail] = useState<string | null>(null)
  const lotLines = useMemo(
    () =>
      computed
        .filter((c) => c.valid && !c.diff.isZero())
        .map((c) => ({
          lineId: c.line.lineId,
          itemId: c.line.itemId,
          label: `${c.line.sku} · ${c.line.name}`,
          qty: c.diff.abs().toFixed(),
        })),
    [computed]
  )
  const lotRequired = useLotRequiredLine(lotLines, postFail)
  const invalidCount = computed.filter((c) => !c.valid).length
  const diffCount = computed.filter((c) => c.valid && !c.diff.isZero()).length
  const totalValue = computed.reduce((acc, c) => acc.plus(c.value), new Decimal(0))
  const shown = onlyDiff ? computed.filter((c) => !c.valid || !c.diff.isZero()) : computed
  const step = !adj ? 0 : adj.status === 'posted' ? 3 : dirty ? 1 : onlyDiff ? 2 : 1

  const setCounted = (itemId: string, counted: string) => {
    setLines((prev) => prev.map((l) => (l.itemId === itemId ? { ...l, counted } : l)))
    setDirty(true)
  }
  const removeLine = (itemId: string) => {
    setLines((prev) => prev.filter((l) => l.itemId !== itemId))
    setDirty(true)
  }
  const addLine = (itemId: string) => {
    const it = items.find((i) => i.id === itemId)
    if (!it || lines.some((l) => l.itemId === itemId)) return
    const sys = levels[itemId] ?? '0'
    setLines((prev) => [
      ...prev,
      {
        lineId: '',
        itemId,
        sku: it.sku,
        name: it.name,
        uom: it.uom,
        systemQty: sys,
        counted: dec(sys).toFixed(),
        unitCost: it.defaultCost,
      },
    ])
    setAddItemId('')
    setDirty(true)
  }

  /** Persist the draft; returns false on failure. */
  const saveDraft = async (): Promise<boolean> => {
    if (!adj) return false
    if (invalidCount > 0) {
      setError(t('inventory.adj.invalidCounts', { count: invalidCount }))
      return false
    }
    if (lines.length === 0) {
      setError(t('inventory.err.noLines'))
      return false
    }
    setSaving(true)
    setError(null)
    try {
      const res = await window.api.updateStockAdjustment({
        id: adj.id,
        reason: reason.trim() || null,
        lines: lines.map((l) => ({
          itemId: l.itemId,
          countedQty: parseQtyInput(l.counted) ?? '0',
        })),
      })
      if (!res.ok) {
        setError(inventoryErrorMessage(t, res))
        return false
      }
      apply(res.adjustment)
      onChanged()
      return true
    } catch (err) {
      setError(plainError(err))
      return false
    } finally {
      setSaving(false)
    }
  }

  const post = async () => {
    if (!adj) return
    if (dirty && !(await saveDraft())) {
      setConfirmPost(false)
      return
    }
    setSaving(true)
    try {
      const res = await window.api.postStockAdjustment({ id: adj.id })
      if (!res.ok) {
        setPostFail(res.message)
        setError(inventoryErrorMessage(t, res))
        toast?.({
          title: t('inventory.adj.postFailed'),
          description: inventoryErrorMessage(t, res),
          variant: 'destructive',
        })
        return
      }
      setPostFail(null)
      apply(res.adjustment)
      toast?.({ title: t('inventory.adj.posted', { number: res.adjustment.documentNumber ?? '' }) })
      onChanged()
    } catch (err) {
      setError(plainError(err))
    } finally {
      setSaving(false)
      setConfirmPost(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        formKey={saves}
        className="flex max-h-[92vh] flex-col sm:max-w-5xl"
        data-testid="adjustment-editor"
      >
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>
              {adj?.kind === 'opname'
                ? t('inventory.adj.kindOpname')
                : t('inventory.adj.kindAdjustment')}{' '}
              <span className="font-mono text-base text-muted-foreground">
                {adj?.documentNumber ?? ''}
              </span>
            </DialogTitle>
            {adj && <StatusBadge status={adj.status} raw />}
          </div>
          <DialogDescription>
            {adj
              ? `${warehouseLabel(adj.warehouseName)} · ${f.date(adj.postedAtUtc ?? adj.createdAt)}`
              : t('common.loading')}
          </DialogDescription>
        </DialogHeader>

        <ol
          className="flex flex-wrap items-center gap-2 text-xs"
          aria-label={t('inventory.adj.steps')}
        >
          {STEPS.map((s, i) => (
            <li
              key={s}
              className={cn(
                'flex items-center gap-1.5 rounded-full border px-2.5 py-1',
                i < step &&
                  'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-300',
                i === step && 'border-primary bg-primary/10 font-semibold text-primary',
                i > step && 'text-muted-foreground'
              )}
            >
              {i < step ? (
                <CheckCircle2 className="h-3.5 w-3.5" aria-hidden />
              ) : (
                <span className="tabular-nums">{i + 1}</span>
              )}
              {s === 'draft'
                ? t('inventory.adj.step.draft')
                : s === 'count'
                  ? t('inventory.adj.step.count')
                  : s === 'review'
                    ? t('inventory.adj.step.review')
                    : t('inventory.adj.step.post')}
            </li>
          ))}
        </ol>

        <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
          <Field label={t('inventory.adj.reason')}>
            <Input
              value={reason}
              onChange={(e) => {
                setReason(e.target.value)
                setDirty(true)
              }}
              disabled={!isDraft}
              maxLength={500}
            />
          </Field>
          <label className="flex cursor-pointer items-center gap-2 pb-2 text-sm">
            <input
              type="checkbox"
              checked={onlyDiff}
              onChange={(e) => setOnlyDiff(e.target.checked)}
              data-testid="adjustment-only-diff"
            />
            {t('inventory.adj.onlyDiff')}
          </label>
        </div>

        <div className="min-h-0 flex-1 overflow-auto rounded-md border">
          <table className="w-full text-sm" data-testid="adjustment-lines">
            <thead className="sticky top-0 z-10 bg-muted/80 text-xs text-muted-foreground backdrop-blur">
              <tr className="border-b">
                <th className="px-3 py-2 text-left font-medium">{t('inventory.sku')}</th>
                <th className="px-3 py-2 text-left font-medium">{t('inventory.name')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('inventory.adj.systemQty')}</th>
                <th className="w-36 px-3 py-2 text-right font-medium">
                  {t('inventory.adj.countedQty')}
                </th>
                <th className="px-3 py-2 text-right font-medium">{t('inventory.adj.diff')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('inventory.adj.valueDiff')}</th>
                {isDraft && <th className="w-20 px-2 py-2" />}
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-3 py-6 text-center text-muted-foreground">
                    {onlyDiff ? t('inventory.adj.noDifferences') : t('inventory.adj.noLines')}
                  </td>
                </tr>
              ) : (
                shown.map(({ line, diff, value, valid }) => (
                  <tr
                    key={line.itemId}
                    className="border-b last:border-0"
                    data-testid={`adjustment-line-${line.itemId}`}
                  >
                    <td className="px-3 py-1.5 font-mono text-xs">{line.sku}</td>
                    <td className="px-3 py-1.5">{line.name}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums text-muted-foreground">
                      {f.qty(line.systemQty)} <span className="text-xs">{line.uom}</span>
                    </td>
                    <td className="px-3 py-1">
                      {isDraft ? (
                        <Input
                          value={line.counted}
                          onChange={(e) => setCounted(line.itemId, e.target.value)}
                          inputMode="decimal"
                          aria-label={t('inventory.adj.countedFor', { name: line.name })}
                          aria-invalid={valid ? undefined : true}
                          className={cn(
                            'h-8 text-right tabular-nums',
                            !valid && 'border-destructive'
                          )}
                          data-testid={`adjustment-count-${line.itemId}`}
                        />
                      ) : (
                        <span className="block text-right tabular-nums">{f.qty(line.counted)}</span>
                      )}
                    </td>
                    <td
                      className={cn(
                        'px-3 py-1.5 text-right font-medium tabular-nums',
                        diff.isNegative() && 'text-red-600 dark:text-red-400',
                        diff.gt(0) && 'text-emerald-700 dark:text-emerald-400'
                      )}
                      data-testid={`adjustment-diff-${line.itemId}`}
                    >
                      {valid ? `${diff.gt(0) ? '+' : ''}${f.qty(diff.toFixed())}` : '–'}
                    </td>
                    <td className="px-3 py-1.5 text-right tabular-nums">
                      {valid ? f.money(value.toFixed(4)) : '–'}
                    </td>
                    {isDraft && (
                      <td className="px-2 py-1">
                        <div className="flex items-center justify-end gap-1">
                          {adj && (
                            <DocumentLotsButton
                              docType="stock_adjustment"
                              docId={adj.id}
                              lineId={line.lineId}
                              itemId={line.itemId}
                              warehouseId={adj.warehouseId}
                              qty={valid ? diff.abs().toFixed() : '0'}
                              direction={diff.gt(0) ? 'in' : 'out'}
                              lots={storedLots.byLine[line.lineId] ?? []}
                              onLots={() => {
                                storedLots.reload()
                                if (lotRequired.lineId === line.lineId) lotRequired.handled()
                              }}
                              autoOpen={lotRequired.lineId === line.lineId}
                              testId={`adjustment-lots-${line.sku}`}
                            />
                          )}
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7 text-muted-foreground hover:text-destructive"
                            aria-label={t('inventory.adj.removeLine')}
                            onClick={() => removeLine(line.itemId)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </td>
                    )}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {isDraft && (
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-full max-w-sm">
              <Combobox
                aria-label={t('inventory.adj.addItem')}
                options={items
                  .filter((i) => !lines.some((l) => l.itemId === i.id))
                  .map((i) => ({ value: i.id, label: i.name, description: i.sku }))}
                value={addItemId}
                onChange={(v) => addLine(v)}
                placeholder={t('inventory.adj.addItem')}
                testId="adjustment-add-item"
              />
            </div>
            <Plus className="h-4 w-4 text-muted-foreground" aria-hidden />
          </div>
        )}

        <div
          className="flex flex-wrap items-center gap-x-6 gap-y-1 rounded-md border bg-muted/20 px-4 py-2 text-sm"
          data-testid="adjustment-summary"
        >
          <span>{t('inventory.adj.summaryLines', { count: lines.length })}</span>
          <span>{t('inventory.adj.summaryDiff', { count: diffCount })}</span>
          <span>
            {t('inventory.adj.valueDiff')}:{' '}
            <span
              className={cn(
                'font-semibold tabular-nums',
                totalValue.isNegative() && 'text-red-600 dark:text-red-400',
                totalValue.gt(0) && 'text-emerald-700 dark:text-emerald-400'
              )}
            >
              {f.money(totalValue.toFixed(4))}
            </span>
          </span>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            {error}
          </div>
        )}

        <DialogFooter className="flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            {t('common.close')}
          </Button>
          {isDraft && (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={saving || !dirty}
                onClick={() => void saveDraft()}
                data-testid="adjustment-save"
              >
                <Save className="h-4 w-4" aria-hidden />
                {t('inventory.adj.saveDraft')}
              </Button>
              <Button
                type="button"
                disabled={saving || invalidCount > 0 || lines.length === 0}
                onClick={() => {
                  setOnlyDiff(true)
                  setConfirmPost(true)
                }}
                data-testid="adjustment-post"
              >
                <ClipboardCheck className="h-4 w-4" aria-hidden />
                {t('inventory.adj.post')}
              </Button>
            </>
          )}
        </DialogFooter>

        <ConfirmDialog
          open={confirmPost}
          onOpenChange={setConfirmPost}
          title={t('inventory.adj.confirmPostTitle')}
          description={t('inventory.adj.confirmPostBody', {
            count: diffCount,
            value: f.money(totalValue.toFixed(4)),
          })}
          confirmLabel={t('inventory.adj.post')}
          busy={saving}
          onConfirm={post}
          testId="adjustment-post-confirm"
        />
      </DialogContent>
    </Dialog>
  )
}
