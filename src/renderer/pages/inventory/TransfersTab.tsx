/**
 * TransfersTab — Transfer Gudang: move stock between warehouses at average
 * cost (no journal). New transfer → draft (or "Simpan & Posting");
 * a draft can be posted from its detail dialog. Posted transfers are
 * read-only.
 */

import { DataTable } from '@renderer/components/DataTable'
import {
  DocumentLotsPanel,
  DocumentLotsSection,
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
import { DateCell, Field } from '@renderer/pages/shared/Field'
import type { InventoryItem, StockTransfer } from '@shared/ipc'
import type { RowData } from '@tanstack/react-table'
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import { ArrowRight, ArrowRightLeft, Pencil, Plus, Send, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  dec,
  inventoryErrorMessage,
  parseQtyInput,
  useWarehouseLabel,
  type WarehouseOption,
  warehouseLabel,
} from './inventoryShared'

type TransferWithLines = StockTransfer & {
  lines: Array<{ id: string; itemId: string; sku: string; name: string; uom: string; qty: string }>
}

interface DraftLine {
  key: string
  itemId: string
  qty: string
}

let lineSeq = 0
const newLine = (): DraftLine => ({ key: `l${++lineSeq}`, itemId: '', qty: '' })

export function TransfersTab({
  warehouses,
  defaultWarehouseId,
}: {
  warehouses: WarehouseOption[]
  defaultWarehouseId: string
}) {
  const t = useT()
  const warehouseLabel = useWarehouseLabel()
  const toast = useOptionalToast()?.toast
  const [list, setList] = useState<StockTransfer[]>([])
  const [loading, setLoading] = useState(true)
  const [chips, setChips] = useState<string[]>([])
  const [createOpen, setCreateOpen] = useState(false)
  const [viewId, setViewId] = useState<string | null>(null)
  const [editId, setEditId] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const res = await window.api.listStockTransfers({})
      if (res?.ok) setList(res.transfers)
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
      draft: list.filter((x) => x.status === 'draft').length,
      posted: list.filter((x) => x.status === 'posted').length,
    }),
    [list]
  )
  const filterFn = useMemo(
    () => (chips.length === 0 ? undefined : (x: StockTransfer) => chips.includes(x.status)),
    [chips]
  )

  const columns = useMemo(() => {
    const helper = legacyCreateColumnHelper<StockTransfer & RowData>()
    return [
      helper.accessor((x) => x.documentNumber ?? '', {
        id: 'number',
        header: t('inventory.trf.number'),
        meta: { label: t('inventory.trf.number') },
        cell: (info) => (
          <span className="font-mono text-xs">
            {(info.row.original as StockTransfer).documentNumber ?? '–'}
          </span>
        ),
      }),
      helper.accessor((x) => x.postedAtUtc ?? x.createdAt, {
        id: 'date',
        header: t('inventory.trf.date'),
        meta: { label: t('inventory.trf.date') },
        cell: (info) => {
          const x = info.row.original as StockTransfer
          return <DateCell value={x.postedAtUtc ?? x.createdAt} />
        },
      }),
      helper.accessor('fromWarehouseName', {
        header: t('inventory.trf.from'),
        cell: (info) => warehouseLabel(info.getValue()),
      }),
      helper.accessor('toWarehouseName', {
        header: t('inventory.trf.to'),
        cell: (info) => warehouseLabel(info.getValue()),
      }),
      helper.accessor('lineCount', {
        header: t('inventory.trf.lines'),
        size: 100,
        meta: { align: 'right' },
      }),
      helper.accessor('note', {
        header: t('inventory.trf.note'),
        cell: (info) => <span className="text-muted-foreground">{info.getValue() || '–'}</span>,
      }),
      helper.accessor('status', {
        header: t('inventory.adj.status'),
        cell: (info) => <StatusBadge status={info.getValue()} raw />,
      }),
    ]
  }, [t, warehouseLabel])

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="inventory-tab-transfers">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <FilterChips
          options={[
            { value: 'draft', label: t('status.draft'), count: counts.draft },
            { value: 'posted', label: t('status.posted'), count: counts.posted },
          ]}
          value={chips}
          onChange={setChips}
          allLabel={t('inventory.list.chipAll')}
          testId="transfer-chips"
        />
        <Button
          type="button"
          onClick={() => setCreateOpen(true)}
          disabled={warehouses.length < 2}
          data-testid="transfer-new"
        >
          <ArrowRightLeft className="h-4 w-4" aria-hidden />
          {t('inventory.trf.new')}
        </Button>
      </div>
      {warehouses.length < 2 && (
        <p
          className="rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground"
          data-testid="transfer-need-warehouse"
        >
          {t('inventory.trf.needTwoWarehouses')}
        </p>
      )}

      <div className="flex min-h-0 flex-1 flex-col">
        <DataTable<StockTransfer>
          columns={columns}
          data={list}
          loading={loading && list.length === 0}
          {...(filterFn ? { filterFn } : {})}
          onRowClick={(x) => setViewId(x.id)}
          ariaLabel={t('inventory.tab.transfers')}
          emptyState={t('inventory.trf.empty')}
          emptyDescription={t('inventory.trf.emptyBody')}
          filterPlaceholder={t('inventory.trf.search')}
        />
      </div>

      <CreateTransferDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        warehouses={warehouses}
        defaultWarehouseId={defaultWarehouseId}
        onDone={() => void refresh()}
      />
      <EditTransferDialog
        id={editId}
        onClose={() => setEditId(null)}
        warehouses={warehouses}
        defaultWarehouseId={defaultWarehouseId}
        onDone={() => void refresh()}
      />
      <TransferDetailDialog
        id={viewId}
        onClose={() => setViewId(null)}
        onChanged={() => void refresh()}
        onEdit={(id) => {
          setViewId(null)
          setEditId(id)
        }}
      />
    </div>
  )
}

function CreateTransferDialog({
  open,
  onOpenChange,
  warehouses,
  defaultWarehouseId,
  onDone,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  warehouses: WarehouseOption[]
  defaultWarehouseId: string
  onDone: () => void
}) {
  return (
    <TransferDialog
      open={open}
      onOpenChange={onOpenChange}
      warehouses={warehouses}
      defaultWarehouseId={defaultWarehouseId}
      editingId={null}
      onDone={onDone}
    />
  )
}

/** Edit-mode wrapper: opens TransferDialog prefilled from getStockTransfer. */
function EditTransferDialog({
  id,
  onClose,
  warehouses,
  defaultWarehouseId,
  onDone,
}: {
  id: string | null
  onClose: () => void
  warehouses: WarehouseOption[]
  defaultWarehouseId: string
  onDone: () => void
}) {
  return (
    <TransferDialog
      open={id !== null}
      onOpenChange={(o) => !o && onClose()}
      warehouses={warehouses}
      defaultWarehouseId={defaultWarehouseId}
      editingId={id}
      onDone={onDone}
    />
  )
}

function TransferDialog({
  open,
  onOpenChange,
  warehouses,
  defaultWarehouseId,
  editingId,
  onDone,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  warehouses: WarehouseOption[]
  defaultWarehouseId: string
  editingId: string | null
  onDone: () => void
}) {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast
  const isEdit = editingId !== null
  const [fromId, setFromId] = useState(defaultWarehouseId)
  const [toId, setToId] = useState('')
  const [note, setNote] = useState('')
  const [lines, setLines] = useState<DraftLine[]>(() => [newLine()])
  const [items, setItems] = useState<InventoryItem[]>([])
  const [levels, setLevels] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const loadTransferLotLines = useCallback(async (docId: string) => {
    const res = await window.api.getStockTransfer({ id: docId })
    if (!res.ok) return []
    return (res.transfer?.lines ?? []).map((l) => ({
      lineId: l.id,
      itemId: l.itemId,
      label: `${l.sku} · ${l.name}`,
      qty: l.qty,
    }))
  }, [])

  useEffect(() => {
    if (!open) return
    setError(null)
    setSaving(false)
    if (!isEdit) {
      setFromId(defaultWarehouseId)
      setToId(warehouses.find((w) => w.id !== defaultWarehouseId)?.id ?? '')
      setNote('')
      setLines([newLine()])
    }
    void (async () => {
      try {
        const res = await window.api.listInventoryItems({})
        // Services hold no stock, so there is nothing to transfer.
        if (res.ok) setItems(res.items.filter((i) => i.isActive && i.itemType !== 'service'))
      } catch {
        setItems([])
      }
    })()
  }, [open, isEdit, defaultWarehouseId, warehouses])

  // Edit mode: fetch the draft and seed the form.
  useEffect(() => {
    if (!open || !isEdit || !editingId) return
    let cancelled = false
    setLoading(true)
    setError(null)
    void (async () => {
      try {
        const res = await window.api.getStockTransfer({ id: editingId })
        if (cancelled) return
        if (!res?.ok || !res.transfer) {
          setError(t('inventory.err.notFound'))
          return
        }
        const x = res.transfer
        if (x.status !== 'draft') {
          setError(t('inventory.err.notDraft'))
          return
        }
        setFromId(x.fromWarehouseId)
        setToId(x.toWarehouseId)
        setNote(x.note ?? '')
        if (x.lines.length > 0) {
          setLines(
            x.lines.map((l) => ({
              key: `l${++lineSeq}`,
              itemId: l.itemId,
              qty: l.qty,
            }))
          )
        } else {
          setLines([newLine()])
        }
      } catch (err) {
        if (!cancelled) setError(plainError(err))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [open, isEdit, editingId, t])

  useEffect(() => {
    if (!open || !fromId) return
    let cancelled = false
    void (async () => {
      try {
        const res = await window.api.listStockLevels({ warehouseId: fromId })
        if (cancelled || !res?.ok) return
        const map: Record<string, string> = {}
        for (const l of res.levels) if (l.warehouseId === fromId) map[l.itemId] = l.qty
        setLevels(map)
      } catch {
        setLevels({})
      }
    })()
    return () => {
      cancelled = true
    }
  }, [open, fromId])

  const setLine = (key: string, patch: Partial<DraftLine>) =>
    setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)))

  const filled = lines.filter((l) => l.itemId)
  const lineError = (l: DraftLine): string | null => {
    if (!l.itemId) return null
    const qty = parseQtyInput(l.qty)
    if (!qty || dec(qty).lte(0)) return t('inventory.trf.qtyRequired')
    if (dec(qty).gt(dec(levels[l.itemId] ?? '0'))) return t('inventory.trf.qtyExceeds')
    return null
  }
  const anyLineError = filled.some((l) => lineError(l) !== null)
  const duplicate = new Set(filled.map((l) => l.itemId)).size !== filled.length
  const disabledReason =
    !fromId || !toId
      ? t('inventory.trf.pickWarehouses')
      : fromId === toId
        ? t('inventory.err.sameWarehouse')
        : filled.length === 0
          ? t('inventory.trf.addLines')
          : duplicate
            ? t('inventory.err.duplicateItem')
            : anyLineError
              ? t('inventory.trf.fixLines')
              : null

  const submit = async (andPost: boolean) => {
    if (disabledReason || saving) return
    setSaving(true)
    setError(null)
    try {
      if (isEdit && editingId) {
        const res = await window.api.updateStockTransfer({
          id: editingId,
          fromWarehouseId: fromId,
          toWarehouseId: toId,
          note: note.trim() || null,
          lines: filled.map((l) => ({ itemId: l.itemId, qty: parseQtyInput(l.qty) ?? '0' })),
        })
        if (!res.ok) {
          setError(inventoryErrorMessage(t, res))
          return
        }
        toast?.({ title: t('inventory.trf.updated') })
        onDone()
        onOpenChange(false)
        return
      }
      const res = await window.api.createStockTransfer({
        fromWarehouseId: fromId,
        toWarehouseId: toId,
        note: note.trim() || null,
        lines: filled.map((l) => ({ itemId: l.itemId, qty: parseQtyInput(l.qty) ?? '0' })),
      })
      if (!res.ok) {
        setError(inventoryErrorMessage(t, res))
        return
      }
      if (andPost) {
        const posted = await window.api.postStockTransfer({ id: res.transfer.id })
        if (!posted.ok) {
          setError(inventoryErrorMessage(t, posted))
          onDone()
          return
        }
        toast?.({
          title: t('inventory.trf.posted', { number: posted.transfer.documentNumber ?? '' }),
        })
      } else {
        toast?.({ title: t('inventory.trf.draftSaved') })
      }
      onDone()
      onOpenChange(false)
    } catch (err) {
      setError(plainError(err))
    } finally {
      setSaving(false)
    }
  }

  const whSelect = (value: string, onChange: (v: string) => void, testId: string, id: string) => (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger id={id} data-testid={testId}>
        <SelectValue placeholder={t('inventory.trf.pickWarehouses')} />
      </SelectTrigger>
      <SelectContent>
        {warehouses.map((w) => (
          <SelectItem key={w.id} value={w.id}>
            {warehouseLabel(w)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[92vh] flex-col sm:max-w-3xl"
        data-testid={isEdit ? 'transfer-edit-dialog' : 'transfer-create-dialog'}
      >
        <DialogHeader>
          <DialogTitle>
            {isEdit ? t('inventory.trf.editTitle') : t('inventory.trf.new')}
          </DialogTitle>
          <DialogDescription>
            {isEdit ? t('inventory.trf.editDesc') : t('inventory.trf.newDesc')}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-1 flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            void submit(false)
          }}
        >
          <div className="grid gap-3 sm:grid-cols-[1fr_auto_1fr] sm:items-end">
            <Field label={t('inventory.trf.from')} required>
              {(p) => whSelect(fromId, setFromId, 'transfer-from', p.id)}
            </Field>
            <ArrowRight
              className="mb-2.5 hidden h-4 w-4 text-muted-foreground sm:block"
              aria-hidden
            />
            <Field label={t('inventory.trf.to')} required>
              {(p) => whSelect(toId, setToId, 'transfer-to', p.id)}
            </Field>
          </div>
          <Field label={t('inventory.trf.note')}>
            <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
          </Field>

          <div className="min-h-0 flex-1 overflow-auto rounded-md border">
            <table className="w-full text-sm">
              <thead className="sticky top-0 z-10 bg-muted/80 text-xs text-muted-foreground backdrop-blur">
                <tr className="border-b">
                  <th className="px-3 py-2 text-left font-medium">{t('inventory.trf.item')}</th>
                  <th className="px-3 py-2 text-right font-medium">
                    {t('inventory.trf.available')}
                  </th>
                  <th className="w-36 px-3 py-2 text-right font-medium">{t('inventory.qty')}</th>
                  <th className="w-10" />
                </tr>
              </thead>
              <tbody>
                {lines.map((l, idx) => {
                  const err = lineError(l)
                  const it = items.find((i) => i.id === l.itemId)
                  return (
                    <tr key={l.key} className="border-b last:border-0 align-top">
                      <td className="px-3 py-1.5">
                        <Combobox
                          aria-label={`${t('inventory.trf.item')} ${idx + 1}`}
                          options={items.map((i) => ({
                            value: i.id,
                            label: i.name,
                            description: i.sku,
                          }))}
                          value={l.itemId}
                          onChange={(v) => setLine(l.key, { itemId: v })}
                          placeholder={t('inventory.adj.pickItem')}
                          testId={`transfer-line-item-${idx}`}
                        />
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums text-muted-foreground">
                        {l.itemId ? `${f.qty(levels[l.itemId] ?? '0')} ${it?.uom ?? ''}` : '–'}
                      </td>
                      <td className="px-3 py-1.5">
                        <Input
                          aria-label={`${t('inventory.qty')} ${idx + 1}`}
                          value={l.qty}
                          onChange={(e) => setLine(l.key, { qty: e.target.value })}
                          inputMode="decimal"
                          aria-invalid={err ? true : undefined}
                          className={cn('h-9 text-right tabular-nums', err && 'border-destructive')}
                          data-testid={`transfer-line-qty-${idx}`}
                        />
                        {err && <p className="mt-0.5 text-right text-xs text-destructive">{err}</p>}
                      </td>
                      <td className="px-1 py-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-muted-foreground hover:text-destructive"
                          aria-label={t('inventory.adj.removeLine')}
                          disabled={lines.length === 1}
                          onClick={() => setLines((prev) => prev.filter((x) => x.key !== l.key))}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setLines((p) => [...p, newLine()])}
              data-testid="transfer-add-line"
            >
              <Plus className="h-4 w-4" aria-hidden />
              {t('inventory.trf.addLine')}
            </Button>
          </div>
          {isEdit && (
            <DocumentLotsSection
              docType="stock_transfer"
              docId={editingId}
              warehouseId={fromId}
              direction="out"
              loadLines={loadTransferLotLines}
              testId="transfer-form-lots"
            />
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
              <p
                className="mr-auto text-xs text-muted-foreground"
                data-testid="transfer-disabled-reason"
              >
                {disabledReason}
              </p>
            )}
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            {isEdit ? (
              <Button
                type="submit"
                disabled={disabledReason !== null || saving || loading}
                data-testid="transfer-update"
              >
                {t('inventory.trf.update')}
              </Button>
            ) : (
              <>
                <Button
                  type="submit"
                  variant="outline"
                  disabled={disabledReason !== null || saving}
                  data-testid="transfer-save-draft"
                >
                  {t('inventory.trf.saveDraft')}
                </Button>
                <Button
                  type="button"
                  disabled={disabledReason !== null || saving}
                  onClick={() => void submit(true)}
                  data-testid="transfer-save-post"
                >
                  <Send className="h-4 w-4" aria-hidden />
                  {t('inventory.trf.saveAndPost')}
                </Button>
              </>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function TransferDetailDialog({
  id,
  onClose,
  onChanged,
  onEdit,
}: {
  id: string | null
  onClose: () => void
  onChanged: () => void
  onEdit: (id: string) => void
}) {
  const t = useT()
  const warehouseLabel = useWarehouseLabel()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast
  const [trf, setTrf] = useState<TransferWithLines | null>(null)
  const [confirm, setConfirm] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [postFail, setPostFail] = useState<string | null>(null)
  const draftId = trf?.status === 'draft' ? trf.id : null
  const storedLots = useDocumentLots('stock_transfer', draftId)
  const lotLines = (trf?.lines ?? []).map((l) => ({
    lineId: l.id,
    itemId: l.itemId,
    label: `${l.sku} · ${l.name}`,
    qty: l.qty,
  }))
  const lotRequired = useLotRequiredLine(lotLines, postFail)

  useEffect(() => {
    if (!id) {
      setTrf(null)
      return
    }
    let cancelled = false
    setError(null)
    void (async () => {
      try {
        const res = await window.api.getStockTransfer({ id })
        if (!cancelled) {
          if (res?.ok && res.transfer) setTrf(res.transfer)
          else setError(t('inventory.err.notFound'))
        }
      } catch (err) {
        if (!cancelled) setError(plainError(err))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [id, t])

  const post = async () => {
    if (!trf) return
    setBusy(true)
    try {
      const res = await window.api.postStockTransfer({ id: trf.id })
      if (!res.ok) {
        setPostFail(res.message ?? null)
        setError(inventoryErrorMessage(t, res))
        return
      }
      setPostFail(null)
      setTrf(res.transfer)
      toast?.({ title: t('inventory.trf.posted', { number: res.transfer.documentNumber ?? '' }) })
      onChanged()
    } catch (err) {
      setError(plainError(err))
    } finally {
      setBusy(false)
      setConfirm(false)
    }
  }

  const discard = async () => {
    if (!trf) return
    setBusy(true)
    try {
      const res = await window.api.deleteStockTransfer({ id: trf.id })
      if (!res.ok) {
        setError(inventoryErrorMessage(t, res))
        return
      }
      toast?.({ title: t('inventory.trf.discarded') })
      onChanged()
      onClose()
    } catch (err) {
      setError(plainError(err))
    } finally {
      setBusy(false)
      setConfirmDelete(false)
    }
  }

  return (
    <Dialog open={id !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        className="sm:max-w-2xl max-h-[90vh] overflow-y-auto"
        data-testid="transfer-detail"
      >
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>
              {t('inventory.trf.title')}{' '}
              <span className="font-mono text-base text-muted-foreground">
                {trf?.documentNumber ?? ''}
              </span>
            </DialogTitle>
            {trf && <StatusBadge status={trf.status} raw />}
          </div>
          <DialogDescription>
            {trf ? (
              <span className="inline-flex flex-wrap items-center gap-1.5">
                {warehouseLabel(trf.fromWarehouseName)}
                <ArrowRight className="h-3.5 w-3.5" aria-hidden />
                {warehouseLabel(trf.toWarehouseName)} · {f.date(trf.postedAtUtc ?? trf.createdAt)}
              </span>
            ) : (
              t('common.loading')
            )}
          </DialogDescription>
        </DialogHeader>
        {trf?.note && <p className="text-sm text-muted-foreground">{trf.note}</p>}
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-sm">
            <thead className="bg-muted/60 text-xs text-muted-foreground">
              <tr className="border-b">
                <th className="px-3 py-2 text-left font-medium">{t('inventory.sku')}</th>
                <th className="px-3 py-2 text-left font-medium">{t('inventory.name')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('inventory.qty')}</th>
              </tr>
            </thead>
            <tbody>
              {(trf?.lines ?? []).map((l) => (
                <tr key={l.id} className="border-b last:border-0">
                  <td className="px-3 py-1.5 font-mono text-xs">{l.sku}</td>
                  <td className="px-3 py-1.5">{l.name}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">
                    {f.qty(l.qty)} <span className="text-xs text-muted-foreground">{l.uom}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {trf?.status === 'draft' && (
          <DocumentLotsPanel
            docType="stock_transfer"
            docId={draftId}
            warehouseId={trf.fromWarehouseId}
            direction="out"
            lines={lotLines}
            lotsByLine={storedLots.byLine}
            onLots={() => {
              lotRequired.handled()
              storedLots.reload()
            }}
            autoOpenLineId={lotRequired.lineId}
            testId="transfer-detail-lots"
          />
        )}
        {error && (
          <div
            role="alert"
            className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            {error}
          </div>
        )}
        <DialogFooter className="gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            {t('common.close')}
          </Button>
          {trf?.status === 'draft' && (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={() => setConfirmDelete(true)}
                disabled={busy}
                data-testid="transfer-delete"
              >
                <Trash2 className="h-4 w-4" aria-hidden />
                {t('inventory.trf.delete')}
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => onEdit(trf.id)}
                disabled={busy}
                data-testid="transfer-edit"
              >
                <Pencil className="h-4 w-4" aria-hidden />
                {t('inventory.trf.edit')}
              </Button>
              <Button
                type="button"
                onClick={() => setConfirm(true)}
                disabled={busy}
                data-testid="transfer-post"
              >
                <Send className="h-4 w-4" aria-hidden />
                {t('inventory.trf.post')}
              </Button>
            </>
          )}
        </DialogFooter>
        <ConfirmDialog
          open={confirm}
          onOpenChange={setConfirm}
          title={t('inventory.trf.confirmPostTitle')}
          description={t('inventory.trf.confirmPostBody')}
          confirmLabel={t('inventory.trf.post')}
          busy={busy}
          onConfirm={post}
          testId="transfer-post-confirm"
        />
        <ConfirmDialog
          open={confirmDelete}
          onOpenChange={setConfirmDelete}
          title={t('inventory.trf.confirmDeleteTitle')}
          description={t('inventory.trf.confirmDeleteBody')}
          confirmLabel={t('inventory.trf.delete')}
          variant="destructive"
          busy={busy}
          onConfirm={discard}
          testId="transfer-delete-confirm"
        />
      </DialogContent>
    </Dialog>
  )
}
