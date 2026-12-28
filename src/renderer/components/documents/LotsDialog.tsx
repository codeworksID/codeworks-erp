/**
 * LotsDialog — batch / serial entry for stock-tracking lines (D1, D3, D7).
 *
 * Three pieces share one row model (`useLotsRows`):
 *
 *   - `LotsDialog`: one line of a saved draft document. Saves the WHOLE
 *     document through `lots:setDocumentLots` (the channel replaces it, so
 *     the other lines' stored lots are read back and sent again).
 *   - `DocumentLotsButton` / `DocumentLotsPanel`: the line action the
 *     document screens render. The item's tracking comes from
 *     `lots:getItemSettings`, cached per item for the session, so an
 *     untracked line shows no button and a document with the same item on
 *     ten lines asks main once.
 *   - `LotPickerDialog`: outbound lots for a line that is not a document
 *     line (the cashier's serial pick, a project material issue). It hands
 *     the entries back to its caller instead of writing them.
 *
 * Modes:
 *   - 'in': every row is typed (lot no, qty, expiry, mfg date); a serial
 *     row is always one unit, so its qty is fixed.
 *   - 'out': rows are pre-filled from `lots:suggest` (FEFO) and each row's
 *     lot is picked from `lots:list` for the item + warehouse. Expired
 *     lots stay selectable and only carry a red warning badge (D3).
 *
 * Test ids: `lots-dialog`, `lots-rows`, `lots-row-<i>`,
 * `lots-row-lotNo-<i>`, `lots-row-qty-<i>`, `lots-row-expiry-<i>`,
 * `lots-row-mfg-<i>`, `lots-row-remove-<i>`, `lots-row-expired-<i>`,
 * `lots-add-row`, `lots-total`, `lots-error`, `lots-save`, `lots-button`,
 * `lots-panel`, `lot-picker-dialog`, `lot-picker-add`.
 */

import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { toDecimalSafe } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import type { ChannelTypes } from '@shared/ipc'
import type { ItemSettings, LotRow } from '@shared/ipc-modules/stock'
import { Boxes, Plus, Trash2 } from 'lucide-react'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

export type LotDocType = ChannelTypes<'lots:setDocumentLots'>['request']['docType']
export type LotDirection = 'in' | 'out'
export type LotTracking = 'batch' | 'serial'

/** One lot entry as the renderer keeps it: decimal strings, dates `yyyy-mm-dd`. */
export interface LotsEntry {
  lotNo: string
  qty: string
  expiryDate: string | null
  mfgDate: string | null
}

interface Row extends LotsEntry {
  key: string
}

let rowSeq = 0
function nextKey(): string {
  rowSeq += 1
  return `lot-row-${rowSeq}`
}

function emptyRow(serial: boolean): Row {
  return { key: nextKey(), lotNo: '', qty: serial ? '1' : '', expiryDate: null, mfgDate: null }
}

/**
 * A row from an existing entry. The qty is kept as given even for a serial
 * line: a stored or caller-supplied entry of 2 units must surface the
 * serial-qty error instead of being silently rewritten to 1.
 */
function toRow(entry: LotsEntry): Row {
  return {
    key: nextKey(),
    lotNo: entry.lotNo,
    qty: entry.qty,
    expiryDate: entry.expiryDate,
    mfgDate: entry.mfgDate,
  }
}

const GRID =
  'grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,1.2fr)_auto] items-center gap-2'

interface LotsRowsApi {
  rows: readonly Row[]
  lots: readonly LotRow[]
  patch: (key: string, change: Partial<Omit<Row, 'key'>>) => void
  addRow: () => void
  removeRow: (key: string) => void
  entries: LotsEntry[]
  entered: string
  target: string
  shortQty: string | null
  error: string | null
  canSubmit: boolean
  loadFailed: boolean
  serial: boolean
  direction: LotDirection
}

/**
 * The row model of both dialogs: seeding (stored value, else FEFO for an
 * outbound line), the lot list for the out-mode pickers, and the same
 * structural checks the main side applies (`SERIAL_QTY`, duplicate lot
 * numbers, sum equals the line qty).
 */
function useLotsRows(props: {
  itemId: string
  warehouseId: string
  qty: string
  direction: LotDirection
  tracking: LotTracking
  value: readonly LotsEntry[]
}): LotsRowsApi {
  const t = useT()
  const { itemId, warehouseId, qty, direction, tracking, value } = props
  const serial = tracking === 'serial'
  const target = toDecimalSafe(qty)
  const [rows, setRows] = useState<Row[]>(() =>
    value.length > 0
      ? value.map((entry) => toRow(entry))
      : direction === 'in'
        ? [emptyRow(serial)]
        : []
  )
  const [lots, setLots] = useState<readonly LotRow[]>([])
  const [shortQty, setShortQty] = useState<string | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  // Fetched once per open: clearing every row must not refill them.
  const didSuggest = useRef(rows.length > 0)

  useEffect(() => {
    if (direction !== 'out' || didSuggest.current) return
    didSuggest.current = true
    let cancelled = false
    void window.api
      .call('lots:suggest', { itemId, warehouseId, qty })
      .then((res) => {
        if (cancelled) return
        if (!res.ok) {
          setLoadFailed(true)
          return
        }
        setShortQty(toDecimalSafe(res.shortQty).isZero() ? null : res.shortQty)
        setRows(
          res.allocations.map((a) => ({
            key: nextKey(),
            lotNo: a.lotNo,
            qty: serial ? '1' : a.qty,
            expiryDate: a.expiryDate,
            mfgDate: null,
          }))
        )
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [direction, itemId, warehouseId, qty, serial])

  useEffect(() => {
    if (direction !== 'out') return
    let cancelled = false
    void window.api
      .call('lots:list', { itemId, warehouseId })
      .then((res) => {
        if (!cancelled && res.ok) setLots(res.lots)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [direction, itemId, warehouseId])

  const patch = useCallback((key: string, change: Partial<Omit<Row, 'key'>>) => {
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...change } : r)))
  }, [])
  const addRow = useCallback(() => {
    setRows((prev) => [...prev, emptyRow(serial)])
  }, [serial])
  const removeRow = useCallback((key: string) => {
    setRows((prev) => prev.filter((r) => r.key !== key))
  }, [])

  const entered = useMemo(
    () => rows.reduce((sum, r) => sum.add(toDecimalSafe(r.qty)), toDecimalSafe('0')),
    [rows]
  )
  const duplicates = useMemo(() => {
    const seen = new Set<string>()
    const dupes = new Set<string>()
    for (const row of rows) {
      const lotNo = row.lotNo.trim()
      if (!lotNo) continue
      if (seen.has(lotNo)) dupes.add(lotNo)
      seen.add(lotNo)
    }
    return dupes
  }, [rows])

  const serialQtyInvalid =
    serial && (rows.some((r) => !toDecimalSafe(r.qty).equals(1)) || !target.isInteger())
  const error = serialQtyInvalid
    ? t('lotsdoc.error.serialQty')
    : duplicates.size > 0
      ? t('lotsdoc.error.duplicate', { lotNo: [...duplicates][0] ?? '' })
      : rows.some((r) => r.lotNo.trim() === '')
        ? t('lotsdoc.error.lotNoRequired')
        : rows.some((r) => toDecimalSafe(r.qty).lte(0))
          ? t('lotsdoc.error.qtyPositive')
          : !entered.equals(target)
            ? t('lotsdoc.error.totalMismatch', {
                entered: entered.toString(),
                qty: target.toString(),
              })
            : null

  const entries: LotsEntry[] = rows.map((r) => ({
    lotNo: r.lotNo.trim(),
    qty: r.qty,
    expiryDate: r.expiryDate,
    mfgDate: r.mfgDate,
  }))

  return {
    rows,
    lots,
    patch,
    addRow,
    removeRow,
    entries,
    entered: entered.toString(),
    target: target.toString(),
    shortQty,
    error,
    canSubmit: error === null && rows.length > 0,
    loadFailed,
    serial,
    direction,
  }
}

function LotsRowsGrid({ api, testId = 'lots' }: { api: LotsRowsApi; testId?: string }) {
  const t = useT()
  const lotByNo = useMemo(() => new Map(api.lots.map((l) => [l.lotNo, l])), [api.lots])
  return (
    <>
      <div
        className="flex max-h-[55vh] flex-col gap-2 overflow-y-auto"
        data-testid={`${testId}-rows`}
      >
        <div className={cn(GRID, 'text-xs font-medium text-muted-foreground')}>
          <span>{t('lotsdoc.lotNo')}</span>
          <span className="text-right">{t('lotsdoc.qty')}</span>
          <span>{t('lotsdoc.expiry')}</span>
          <span>{t('lotsdoc.mfg')}</span>
          <span className="sr-only">{t('lotsdoc.removeRow')}</span>
        </div>
        {api.rows.length === 0 && (
          <p
            className="py-6 text-center text-sm text-muted-foreground"
            data-testid={`${testId}-empty`}
          >
            {api.loadFailed ? t('lotsdoc.suggestFailed') : t('lotsdoc.empty')}
          </p>
        )}
        {api.rows.map((row, i) => {
          const known = lotByNo.get(row.lotNo)
          const status = known?.status ?? 'ok'
          return (
            <div key={row.key} className={GRID} data-testid={`${testId}-row-${i}`}>
              {api.direction === 'out' ? (
                <div className="flex min-w-0 items-center gap-1.5">
                  <select
                    className="h-9 w-full min-w-0 rounded-md border border-input bg-card px-2 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
                    value={row.lotNo}
                    onChange={(e) => {
                      const picked = lotByNo.get(e.target.value)
                      api.patch(row.key, {
                        lotNo: e.target.value,
                        expiryDate: picked ? picked.expiryDate : row.expiryDate,
                        mfgDate: picked ? picked.mfgDate : row.mfgDate,
                      })
                    }}
                    aria-label={t('lotsdoc.pickLot')}
                    data-testid={`${testId}-row-lotNo-${i}`}
                  >
                    <option value="">{t('lotsdoc.pickLot')}</option>
                    {api.lots.map((l) => (
                      <option key={l.id} value={l.lotNo}>
                        {l.lotNo} · {l.qty}
                        {l.expiryDate ? ` · ${l.expiryDate}` : ''}
                      </option>
                    ))}
                    {row.lotNo && !lotByNo.has(row.lotNo) && (
                      <option value={row.lotNo}>{row.lotNo}</option>
                    )}
                  </select>
                  {status === 'expired' && (
                    <Badge variant="destructive" data-testid={`${testId}-row-expired-${i}`}>
                      {t('lotsdoc.badge.expired')}
                    </Badge>
                  )}
                  {status === 'expiring' && (
                    <Badge variant="warning" data-testid={`${testId}-row-expiring-${i}`}>
                      {t('lotsdoc.badge.expiring')}
                    </Badge>
                  )}
                </div>
              ) : (
                <Input
                  value={row.lotNo}
                  onChange={(e) => api.patch(row.key, { lotNo: e.target.value })}
                  placeholder={
                    api.serial ? t('lotsdoc.serialPlaceholder') : t('lotsdoc.lotPlaceholder')
                  }
                  className="font-mono text-xs"
                  aria-label={t('lotsdoc.lotNo')}
                  data-testid={`${testId}-row-lotNo-${i}`}
                />
              )}
              <Input
                value={row.qty}
                onChange={(e) => api.patch(row.key, { qty: e.target.value })}
                disabled={api.serial}
                inputMode="decimal"
                className="text-right tabular-nums"
                aria-label={t('lotsdoc.qty')}
                data-testid={`${testId}-row-qty-${i}`}
              />
              <Input
                type="date"
                value={row.expiryDate ?? ''}
                onChange={(e) => api.patch(row.key, { expiryDate: e.target.value || null })}
                disabled={api.direction === 'out'}
                aria-label={t('lotsdoc.expiry')}
                data-testid={`${testId}-row-expiry-${i}`}
              />
              <Input
                type="date"
                value={row.mfgDate ?? ''}
                onChange={(e) => api.patch(row.key, { mfgDate: e.target.value || null })}
                disabled={api.direction === 'out'}
                aria-label={t('lotsdoc.mfg')}
                data-testid={`${testId}-row-mfg-${i}`}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={() => api.removeRow(row.key)}
                aria-label={t('lotsdoc.removeRow')}
                data-testid={`${testId}-row-remove-${i}`}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          )
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={api.addRow}
          data-testid={`${testId}-add-row`}
        >
          <Plus className="h-4 w-4" />
          {t('lotsdoc.addRow')}
        </Button>
        <p className="text-sm tabular-nums text-muted-foreground" data-testid={`${testId}-total`}>
          {t('lotsdoc.total', { entered: api.entered, qty: api.target })}
          {api.shortQty !== null && ` · ${t('lotsdoc.short', { qty: api.shortQty })}`}
        </p>
      </div>

      {api.error && (
        <p className="text-sm text-destructive" role="alert" data-testid={`${testId}-error`}>
          {api.error}
        </p>
      )}
    </>
  )
}

function LotsDescription({
  direction,
  tracking,
  target,
}: {
  direction: LotDirection
  tracking: LotTracking
  target: string
}) {
  const t = useT()
  return (
    <DialogDescription>
      {tracking === 'serial' ? t('lotsdoc.description.serial') : t('lotsdoc.description.batch')}{' '}
      {direction === 'out' ? t('lotsdoc.description.out') : t('lotsdoc.description.in')}{' '}
      {t('lotsdoc.description.qty', { qty: target })}
    </DialogDescription>
  )
}

export interface LotsDialogProps {
  docType: LotDocType
  docId: string
  lineId: string
  itemId: string
  warehouseId: string
  /** Line quantity the lots must add up to. */
  qty: string
  direction: LotDirection
  tracking: LotTracking
  value: readonly LotsEntry[]
  onChange: (lots: LotsEntry[]) => void
  onClose: () => void
}

/** Batch / serial entry for one line of a saved draft document. */
export function LotsDialog({
  docType,
  docId,
  lineId,
  itemId,
  warehouseId,
  qty,
  direction,
  tracking,
  value,
  onChange,
  onClose,
}: LotsDialogProps) {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const api = useLotsRows({ itemId, warehouseId, qty, direction, tracking, value })
  const [busy, setBusy] = useState(false)

  const save = async () => {
    if (!api.canSubmit || busy) return
    setBusy(true)
    try {
      // `lots:setDocumentLots` replaces the document, so every other line's
      // stored lots travel along unchanged.
      const stored = await window.api.call('lots:forDocument', { docType, docId })
      if (!stored.ok) {
        toast?.({
          title: t('lotsdoc.saveFailed'),
          description: stored.message,
          variant: 'destructive',
        })
        return
      }
      const byLine = new Map<string, LotsEntry[]>()
      for (const lot of stored.lots) {
        if (lot.lineId === lineId) continue
        const list = byLine.get(lot.lineId) ?? []
        list.push({
          lotNo: lot.lotNo,
          qty: lot.qty,
          expiryDate: lot.expiryDate,
          mfgDate: lot.mfgDate,
        })
        byLine.set(lot.lineId, list)
      }
      const lines = [...byLine.entries()].map(([otherLineId, otherLots]) => ({
        lineId: otherLineId,
        lots: otherLots,
      }))
      lines.push({ lineId, lots: api.entries })
      const res = await window.api.call('lots:setDocumentLots', { docType, docId, lines })
      if (!res.ok) {
        toast?.({
          title: t('lotsdoc.saveFailed'),
          description: plainError(res),
          variant: 'destructive',
        })
        return
      }
      onChange(api.entries)
      toast?.({
        title: t('lotsdoc.saved'),
        description: t('lotsdoc.savedBody', { count: api.entries.length }),
      })
      onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl" data-testid="lots-dialog">
        <DialogHeader>
          <DialogTitle>
            {direction === 'in' ? t('lotsdoc.title.in') : t('lotsdoc.title.out')}
          </DialogTitle>
          <LotsDescription direction={direction} tracking={tracking} target={api.target} />
        </DialogHeader>

        <LotsRowsGrid api={api} />

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} data-testid="lots-cancel">
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            onClick={() => void save()}
            disabled={!api.canSubmit || busy}
            data-testid="lots-save"
          >
            {t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export interface LotPickerDialogProps {
  itemId: string
  warehouseId: string
  qty: string
  tracking: LotTracking
  /** 'out' takes lots from stock (default); 'in' receives new lots into it. */
  direction?: LotDirection | undefined
  /** Already chosen entries, so re-opening keeps the pick. */
  value?: readonly LotsEntry[] | undefined
  onPick: (lots: LotsEntry[]) => void
  onClose: () => void
}

/**
 * Lots for something that is not a document line: the cashier's serial pick
 * and a project material issue go out of stock; a completed work order
 * receives its output lots (`direction="in"`). The entries go back to the
 * caller, which sends them inline (`pos:sell`, `projects:issueMaterial`,
 * `workOrders:complete`).
 */
export function LotPickerDialog({
  itemId,
  warehouseId,
  qty,
  tracking,
  direction = 'out',
  value = [],
  onPick,
  onClose,
}: LotPickerDialogProps) {
  const t = useT()
  const api = useLotsRows({
    itemId,
    warehouseId,
    qty,
    direction,
    tracking,
    value,
  })
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl" data-testid="lot-picker-dialog">
        <DialogHeader>
          <DialogTitle>
            {tracking === 'serial'
              ? t('lotsdoc.picker.serialTitle')
              : direction === 'in'
                ? t('lotsdoc.title.in')
                : t('lotsdoc.picker.title')}
          </DialogTitle>
          <LotsDescription direction={direction} tracking={tracking} target={api.target} />
        </DialogHeader>

        <LotsRowsGrid api={api} testId="lot-picker" />

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} data-testid="lot-picker-cancel">
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            onClick={() => {
              onPick(api.entries)
              onClose()
            }}
            disabled={!api.canSubmit}
            data-testid="lot-picker-add"
          >
            {t('lotsdoc.picker.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ── Per-line wiring ────────────────────────────────────────────────────────

const trackingCache = new Map<string, ItemSettings['tracking'] | null>()
const inflight = new Map<string, Promise<ItemSettings['tracking'] | null>>()

/** Drop cached item tracking (after `lots:setItemSettings` changed it). */
export function clearItemTrackingCache(itemId?: string): void {
  if (itemId === undefined) trackingCache.clear()
  else trackingCache.delete(itemId)
}

/** The item's tracking, cached per item id: the settings lookup D1 asks for. */
export async function itemTracking(itemId: string): Promise<ItemSettings['tracking'] | null> {
  const cached = trackingCache.get(itemId)
  if (cached !== undefined) return cached
  let pending = inflight.get(itemId)
  if (!pending) {
    pending = Promise.resolve()
      .then(() => window.api.call('lots:getItemSettings', { itemId }))
      .then((res) => {
        const tracking = res.ok ? res.settings.tracking : null
        trackingCache.set(itemId, tracking)
        return tracking
      })
      .catch(() => {
        trackingCache.set(itemId, null)
        return null
      })
      .finally(() => inflight.delete(itemId))
    inflight.set(itemId, pending)
  }
  return pending
}

/** Reactive variant of `itemTracking` for components. */
export function useItemTracking(itemId: string): ItemSettings['tracking'] | null | undefined {
  const [tracking, setTracking] = useState<ItemSettings['tracking'] | null | undefined>(() =>
    trackingCache.get(itemId)
  )
  useEffect(() => {
    if (!itemId) {
      setTracking(null)
      return
    }
    setTracking(trackingCache.get(itemId))
    let cancelled = false
    void itemTracking(itemId).then((next) => {
      if (!cancelled) setTracking(next)
    })
    return () => {
      cancelled = true
    }
  }, [itemId])
  return tracking
}

/** The default warehouse id, or '' when the bridge (or a test double) has no such lookup. */
export function useDefaultWarehouseId(): string {
  const [id, setId] = useState('')
  useEffect(() => {
    const lookup = (
      window.api as unknown as {
        getDefaultWarehouse?: (request: Record<string, never>) => Promise<{
          ok?: boolean
          warehouse?: { id?: string }
        }>
      }
    ).getDefaultWarehouse
    if (typeof lookup !== 'function') return
    let cancelled = false
    void Promise.resolve(lookup({}))
      .then((res) => {
        if (!cancelled && res?.warehouse?.id) setId(res.warehouse.id)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])
  return id
}

/** The sku of a `lots_required:` / `serials_required:` post failure, else null. */
export function lotRequiredSku(message: string | undefined | null): string | null {
  if (!message) return null
  const m = /(?:lots|serials)_required:\s*(\S+)/.exec(message)
  return m ? (m[1] ?? null) : null
}

export interface DocumentLotsButtonProps {
  docType: LotDocType
  docId: string
  lineId: string
  itemId: string
  warehouseId: string
  qty: string
  direction: LotDirection
  lots: readonly LotsEntry[]
  onLots: (lots: LotsEntry[]) => void
  className?: string | undefined
  size?: 'sm' | 'default' | 'lg' | 'icon' | undefined
  testId?: string | undefined
  /** Open straight away: a post that answered `LOTS_REQUIRED` / `SERIALS_REQUIRED`. */
  autoOpen?: boolean | undefined
}

/**
 * The 'Lots' action of one draft line: nothing at all for an untracked
 * item, a service, or a zero quantity; otherwise a button that opens
 * `LotsDialog` (keyed by open-count so every open starts from the stored
 * value, never from what the operator half-typed last time).
 */
export function DocumentLotsButton({
  docType,
  docId,
  lineId,
  itemId,
  warehouseId,
  qty,
  direction,
  lots,
  onLots,
  className,
  size = 'sm',
  testId = 'lots-button',
  autoOpen,
}: DocumentLotsButtonProps) {
  const t = useT()
  const tracking = useItemTracking(itemId)
  const [revision, setRevision] = useState(0)
  const [open, setOpen] = useState(false)
  const autoOpened = useRef(false)

  useEffect(() => {
    if (!autoOpen) autoOpened.current = false
  }, [autoOpen])

  useEffect(() => {
    if (!autoOpen || autoOpened.current) return
    if (tracking !== 'batch' && tracking !== 'serial') return
    autoOpened.current = true
    setRevision((r) => r + 1)
    setOpen(true)
  }, [autoOpen, tracking])

  if (!itemId || !lineId || !warehouseId) return null
  if (tracking !== 'batch' && tracking !== 'serial') return null
  if (toDecimalSafe(qty).lte(0)) return null

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size={size}
        className={cn('gap-1.5', className)}
        onClick={() => {
          setRevision((r) => r + 1)
          setOpen(true)
        }}
        data-testid={`${testId}-${lineId}`}
      >
        <Boxes className="h-4 w-4" />
        {t('lotsdoc.button')}
        {lots.length > 0 && (
          <span
            className="tabular-nums text-muted-foreground"
            data-testid={`${testId}-count-${lineId}`}
          >
            {lots.length}
          </span>
        )}
      </Button>
      {open && (
        <LotsDialog
          key={`${lineId}-${revision}`}
          docType={docType}
          docId={docId}
          lineId={lineId}
          itemId={itemId}
          warehouseId={warehouseId}
          qty={qty}
          direction={direction}
          tracking={tracking === 'serial' ? 'serial' : 'batch'}
          value={lots}
          onChange={onLots}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

export interface DocumentLotsLine {
  lineId: string
  itemId: string
  /** What the operator reads next to the button (sku + name). */
  label: string
  qty: string
}

/**
 * The stored lots of a saved draft document (D7), plus the setter the
 * screens pass to `DocumentLotsButton`. Loading is skipped for a null id
 * (a form whose document is not saved yet) so the panel stays quiet.
 */
export function useDocumentLots(
  docType: LotDocType,
  docId: string | null
): {
  byLine: Readonly<Record<string, readonly LotsEntry[]>>
  reload: () => void
} {
  const [byLine, setByLine] = useState<Readonly<Record<string, readonly LotsEntry[]>>>({})
  const [nonce, setNonce] = useState(0)

  // biome-ignore lint/correctness/useExhaustiveDependencies: `nonce` is the reload trigger
  useEffect(() => {
    if (!docId) {
      setByLine({})
      return
    }
    let cancelled = false
    void Promise.resolve()
      .then(() => window.api.call('lots:forDocument', { docType, docId }))
      .then((res) => {
        if (cancelled || !res.ok) return
        const next: Record<string, LotsEntry[]> = {}
        for (const lot of res.lots) {
          const list = next[lot.lineId] ?? []
          list.push({
            lotNo: lot.lotNo,
            qty: lot.qty,
            expiryDate: lot.expiryDate,
            mfgDate: lot.mfgDate,
          })
          next[lot.lineId] = list
        }
        setByLine(next)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [docType, docId, nonce])

  const reload = useCallback(() => setNonce((n) => n + 1), [])
  return { byLine, reload }
}

/**
 * The line id whose post failed with `LOTS_REQUIRED` / `SERIALS_REQUIRED`,
 * so the screen can open its dialog straight away.
 */
export function useLotRequiredLine(
  lines: readonly { lineId: string; itemId: string; label: string; qty: string }[],
  failedMessage: string | null
): { lineId: string | null; handled: () => void } {
  const sku = lotRequiredSku(failedMessage)
  const [done, setDone] = useState(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `failedMessage` re-opens the dialog on every failed post
  useEffect(() => {
    setDone(false)
  }, [failedMessage])
  if (!sku || done) return { lineId: null, handled: () => setDone(true) }
  const match = lines.find((l) => l.label.includes(sku))
  return { lineId: match?.lineId ?? null, handled: () => setDone(true) }
}

/**
 * A document's lot actions as one block: it loads the saved draft's lines
 * (the forms only learn their line ids after saving) and their stored
 * lots, then renders one row per tracked line. Used by the forms whose
 * line editor has no room for a per-line action.
 */
export function DocumentLotsSection(props: {
  docType: LotDocType
  /** Null until the draft is saved: nothing to attach lots to.
   */
  docId: string | null
  warehouseId: string
  direction: LotDirection
  /** Read the saved document's lines (id, item, qty, label). */
  loadLines: (docId: string) => Promise<readonly DocumentLotsLine[]>
  /** The line whose post failed with `LOTS_REQUIRED` / `SERIALS_REQUIRED`. */
  autoOpenLineId?: string | null | undefined
  testId?: string | undefined
}): ReactNode {
  const { docType, docId, warehouseId, direction, loadLines, testId = 'lots-panel' } = props
  const [lines, setLines] = useState<readonly DocumentLotsLine[]>([])
  const storedLots = useDocumentLots(docType, docId)

  // The document id is the only thing that changes the line set.
  // biome-ignore lint/correctness/useExhaustiveDependencies: loadLines is stable per screen
  useEffect(() => {
    if (!docId) {
      setLines([])
      return
    }
    let cancelled = false
    void Promise.resolve()
      .then(() => loadLines(docId))
      .then((next) => {
        if (!cancelled) setLines(next)
      })
      .catch(() => {
        if (!cancelled) setLines([])
      })
    return () => {
      cancelled = true
    }
  }, [docId])

  return (
    <DocumentLotsPanel
      docType={docType}
      docId={docId}
      warehouseId={warehouseId}
      direction={direction}
      lines={lines}
      lotsByLine={storedLots.byLine}
      onLots={() => storedLots.reload()}
      autoOpenLineId={props.autoOpenLineId}
      testId={testId}
      onSaved={storedLots.reload}
    />
  )
}

/**
 * Lots actions for a form whose lines already have ids but no per-line
 * action slot of their own (bills, invoices, credit and debit notes): one
 * compact row per tracked line under the line editor. Renders nothing when
 * no line is tracked, so untracked documents keep their old layout.
 */
export function DocumentLotsPanel(props: {
  docType: LotDocType
  docId: string | null
  warehouseId: string
  direction: LotDirection
  lines: readonly DocumentLotsLine[]
  lotsByLine: Readonly<Record<string, readonly LotsEntry[]>>
  onLots: (lineId: string, lots: LotsEntry[]) => void
  /** The line whose post failed with `LOTS_REQUIRED` / `SERIALS_REQUIRED`. */
  autoOpenLineId?: string | null | undefined
  testId?: string | undefined
  /** Called after the stored lots were re-read from main. */
  onSaved?: (() => void) | undefined
}) {
  const t = useT()
  const { docId, warehouseId, direction, lines, lotsByLine, onLots, testId = 'lots-panel' } = props
  const [tracked, setTracked] = useState<readonly DocumentLotsLine[]>([])
  const signature = lines.map((l) => `${l.lineId}:${l.qty}`).join('|')

  // `signature` is the stable identity of the line set; the array itself is rebuilt on every render.
  // biome-ignore lint/correctness/useExhaustiveDependencies: signature covers lines
  useEffect(() => {
    if (!docId) {
      setTracked([])
      return
    }
    let cancelled = false
    void Promise.all(
      lines.map((l) => itemTracking(l.itemId).then((tracking) => ({ l, tracking })))
    ).then((resolved) => {
      if (cancelled) return
      setTracked(
        resolved
          .filter((r) => r.tracking === 'batch' || r.tracking === 'serial')
          .filter((r) => toDecimalSafe(r.l.qty).gt(0))
          .map((r) => r.l)
      )
    })
    return () => {
      cancelled = true
    }
  }, [docId, signature])

  if (!docId || tracked.length === 0) return null
  return (
    <div className="flex flex-col gap-1.5" data-testid={testId}>
      <p className="text-xs font-medium text-muted-foreground">{t('lotsdoc.panelTitle')}</p>
      {tracked.map((line) => (
        <div
          key={line.lineId}
          className="flex items-center justify-between gap-2"
          data-testid={`${testId}-row-${line.lineId}`}
        >
          <span className="min-w-0 truncate text-sm" data-testid={`${testId}-label-${line.lineId}`}>
            {line.label}
          </span>
          <DocumentLotsButton
            docType={props.docType}
            docId={docId}
            lineId={line.lineId}
            itemId={line.itemId}
            warehouseId={warehouseId}
            qty={line.qty}
            direction={direction}
            lots={lotsByLine[line.lineId] ?? []}
            onLots={(lots) => onLots(line.lineId, lots)}
            autoOpen={props.autoOpenLineId === line.lineId}
          />
        </div>
      ))}
    </div>
  )
}

/** The lot-count badge the document screens show next to a tracked line. */
export function LotsCountBadge({ count }: { count: number }): ReactNode {
  const t = useT()
  if (count <= 0) return null
  return (
    <Badge variant="info" data-testid="lots-count-badge">
      {t('lotsdoc.countBadge', { count })}
    </Badge>
  )
}
