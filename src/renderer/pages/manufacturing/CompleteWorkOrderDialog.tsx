/**
 * CompleteWorkOrderDialog — turn a draft into stock and a journal (D9).
 *
 * Produced quantity defaults to the order quantity; every material line
 * starts with consumed = required and scrap = 0. A lot-tracked material
 * gets a lots button (`LotPickerDialog`, outbound) and a lot-tracked
 * output item one too (inbound). A `LOTS_REQUIRED` / `SERIALS_REQUIRED`
 * refusal opens the matching picker straight away.
 */
import {
  itemTracking,
  LotPickerDialog,
  type LotPickerDialogProps,
  type LotsEntry,
  useItemTracking,
} from '@renderer/components/documents/LotsDialog'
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
import { todayInput, toEpoch } from '@renderer/pages/commerce/kit'
import { Field, MoneyCell, QtyCell } from '@renderer/pages/shared/Field'
import type { ItemSettings } from '@shared/ipc-modules/stock'
import { AlertTriangle, Boxes } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  isLotsRequiredCode,
  lotsRequiredSku,
  lotsRequiredTracking,
  manufacturingCall,
  manufacturingErrorMessage,
  nonNegativeQty,
  positiveQty,
  type WorkOrder,
  type WorkOrderMaterial,
} from './manufacturingShared'

/** One material line's completion state (decimal strings + picked lots). */
interface MaterialState {
  consumedQty: string
  scrapQty: string
  lots: LotsEntry[]
}

/** Which lot picker is open: one material line, or the output item. */
type PickerTarget = { kind: 'material'; materialId: string } | { kind: 'output' }

export interface CompleteWorkOrderDialogProps {
  workOrder: WorkOrder
  onClose: () => void
  onCompleted: (workOrder: WorkOrder) => void
}

export function CompleteWorkOrderDialog({
  workOrder,
  onClose,
  onCompleted,
}: CompleteWorkOrderDialogProps) {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const call = manufacturingCall()

  const [producedQty, setProducedQty] = useState(workOrder.qty)
  const [completedAt, setCompletedAt] = useState(todayInput())
  const [states, setStates] = useState<Record<string, MaterialState>>(() =>
    Object.fromEntries(
      workOrder.materials.map((material) => [
        material.id,
        { consumedQty: material.requiredQty, scrapQty: '0', lots: [] },
      ])
    )
  )
  const [outputLots, setOutputLots] = useState<LotsEntry[]>([])
  const [picker, setPicker] = useState<PickerTarget | null>(null)
  /** The refusal that opened the picker: its sku names the line. */
  const [refusal, setRefusal] = useState<{ code: string; message: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const outputTracking = useItemTracking(workOrder.itemId)
  const materialTracking = useMaterialTracking(workOrder.materials)

  const patch = useCallback((materialId: string, change: Partial<MaterialState>) => {
    setStates((prev) => {
      const current = prev[materialId]
      if (!current) return prev
      return { ...prev, [materialId]: { ...current, ...change } }
    })
  }, [])

  /** The lots of one material: consumed plus scrap leave the warehouse. */
  const materialQty = useCallback((state: MaterialState) => {
    const consumed = nonNegativeQty(state.consumedQty) ?? '0'
    const scrap = nonNegativeQty(state.scrapQty) ?? '0'
    return sumQty(consumed, scrap)
  }, [])

  const totals = useMemo(() => {
    let materialCost = toDecimalSafe('0')
    for (const material of workOrder.materials) {
      const state = states[material.id]
      if (!state || material.unitCost === null) continue
      const consumed = nonNegativeQty(state.consumedQty) ?? '0'
      materialCost = materialCost.plus(
        toDecimalSafe(consumed).times(toDecimalSafe(material.unitCost))
      )
    }
    return materialCost.toFixed(4)
  }, [states, workOrder.materials])

  const incomplete =
    positiveQty(producedQty) === null ||
    completedAt === '' ||
    workOrder.materials.some((material) => {
      const state = states[material.id]
      return (
        !state ||
        nonNegativeQty(state.consumedQty) === null ||
        nonNegativeQty(state.scrapQty) === null
      )
    })

  /** Open the picker for the line whose lot refusal names its sku. */
  const openForRefusal = useCallback(
    (code: string, message: string) => {
      setRefusal({ code, message })
      const sku = lotsRequiredSku(message)
      const material = workOrder.materials.find((m) => m.sku === sku)
      if (material) {
        setPicker({ kind: 'material', materialId: material.id })
        return
      }
      if (workOrder.sku === sku || sku === '') {
        setPicker({ kind: 'output' })
        return
      }
      // The refusal names a line we cannot match: show its mapped copy
      // instead of guessing which picker belongs to it.
      setPicker(null)
      setError(manufacturingErrorMessage(t, { code, message }))
    },
    [t, workOrder.materials, workOrder.sku]
  )

  /**
   * The tracking the picker needs: the item setting, except when main just
   * refused THIS line for missing lots — then its code says batch or serial
   * (the setting read may be stale or unavailable).
   */
  const trackingFor = useCallback(
    (
      itemId: string,
      settings: ItemSettings['tracking'] | null | undefined
    ): 'batch' | 'serial' | null => {
      const matched =
        refusal !== null &&
        lotsRequiredSku(refusal.message) ===
          (itemId === workOrder.itemId
            ? workOrder.sku
            : (workOrder.materials.find((m) => m.itemId === itemId)?.sku ?? ''))
      const tracking = matched ? lotsRequiredTracking(refusal?.code) : settings
      return tracking === 'batch' || tracking === 'serial' ? tracking : null
    },
    [refusal, workOrder.itemId, workOrder.materials, workOrder.sku]
  )

  const submit = useCallback(async () => {
    if (!call || incomplete || saving) return
    setSaving(true)
    setError(null)
    const materials = workOrder.materials.flatMap((material) => {
      const state = states[material.id]
      if (!state) return []
      const consumed = nonNegativeQty(state.consumedQty) ?? '0'
      const scrap = nonNegativeQty(state.scrapQty) ?? '0'
      const tracked = trackingFor(material.itemId, materialTracking.get(material.itemId)) !== null
      return [
        {
          id: material.id,
          consumedQty: consumed,
          scrapQty: scrap,
          ...(tracked && state.lots.length > 0 ? { lots: state.lots } : {}),
        },
      ]
    })
    const outputTracked = trackingFor(workOrder.itemId, outputTracking) !== null
    // A fresh attempt replaces whatever the previous one said.
    setRefusal(null)
    const res = await call('workOrders:complete', {
      id: workOrder.id,
      completedAtUtc: toEpoch(completedAt),
      producedQty: positiveQty(producedQty) ?? workOrder.qty,
      materials,
      ...(outputTracked && outputLots.length > 0 ? { outputLots } : {}),
    })
    setSaving(false)
    if (!res.ok) {
      if (isLotsRequiredCode(res.code)) {
        openForRefusal(res.code, res.message)
        return
      }
      const message = manufacturingErrorMessage(t, res)
      setError(message)
      toast?.({
        title: t('manufacturing.workOrders.completeFailed'),
        description: message,
        variant: 'destructive',
      })
      return
    }
    onCompleted(res.workOrder)
  }, [
    call,
    completedAt,
    incomplete,
    materialTracking,
    onCompleted,
    openForRefusal,
    outputLots,
    outputTracking,
    producedQty,
    saving,
    states,
    t,
    toast,
    trackingFor,
    workOrder.id,
    workOrder.itemId,
    workOrder.materials,
    workOrder.qty,
  ])

  const pickerProps: LotPickerDialogProps | null = useMemo(() => {
    if (picker === null) return null
    // Cancelling keeps the refusal hint: the user still owes lots, and the
    // hint is the only thing telling them so. Picking a lot clears it.
    const close = () => setPicker(null)
    if (picker.kind === 'output') {
      const tracking = trackingFor(workOrder.itemId, outputTracking)
      const qty = positiveQty(producedQty)
      if (tracking === null || qty === null) return null
      return {
        itemId: workOrder.itemId,
        warehouseId: workOrder.warehouseId,
        qty,
        tracking,
        direction: 'in',
        value: outputLots,
        onPick: (lots) => {
          setOutputLots(lots)
          setRefusal(null)
        },
        onClose: close,
      }
    }
    const material = workOrder.materials.find((m) => m.id === picker.materialId)
    const state = material ? states[material.id] : undefined
    if (!material || !state) return null
    const tracking = trackingFor(material.itemId, materialTracking.get(material.itemId))
    if (tracking === null) return null
    return {
      itemId: material.itemId,
      warehouseId: workOrder.warehouseId,
      qty: materialQty(state),
      tracking,
      direction: 'out',
      value: state.lots,
      onPick: (lots) => {
        patch(material.id, { lots })
        setRefusal(null)
      },
      onClose: close,
    }
  }, [
    materialQty,
    materialTracking,
    outputLots,
    outputTracking,
    patch,
    picker,
    producedQty,
    states,
    trackingFor,
    workOrder.itemId,
    workOrder.materials,
    workOrder.warehouseId,
  ])

  const outputTracked = trackingFor(workOrder.itemId, outputTracking) !== null

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl" data-testid="complete-work-order-dialog">
        <DialogHeader>
          <DialogTitle>{t('manufacturing.workOrders.completeTitle')}</DialogTitle>
          <DialogDescription>
            {t('manufacturing.workOrders.completeBody', {
              number: workOrder.documentNumber,
            })}
          </DialogDescription>
        </DialogHeader>

        <div className="flex max-h-[65vh] flex-col gap-4 overflow-y-auto pr-1">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('manufacturing.workOrders.producedQty')} required>
              <Input
                value={producedQty}
                inputMode="decimal"
                onChange={(event) => setProducedQty(event.target.value)}
                data-testid="complete-produced-qty"
              />
            </Field>
            <Field label={t('manufacturing.workOrders.completedAt')} required>
              <Input
                type="date"
                value={completedAt}
                onChange={(event) => setCompletedAt(event.target.value)}
                data-testid="complete-date"
              />
            </Field>
          </div>

          {outputTracked && (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2"
              data-testid="complete-output-lots"
            >
              <div className="min-w-0">
                <p className="text-sm font-medium">{t('manufacturing.workOrders.outputLots')}</p>
                <p className="text-xs text-muted-foreground">
                  {t('manufacturing.workOrders.outputLotsBody', { sku: workOrder.sku })}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Badge variant="outline" data-testid="complete-output-lots-count">
                  {t('lotsdoc.countBadge', { count: outputLots.length })}
                </Badge>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setPicker({ kind: 'output' })}
                  data-testid="complete-output-lots-button"
                >
                  <Boxes className="size-4" aria-hidden />
                  {t('manufacturing.workOrders.pickOutputLots')}
                </Button>
              </div>
            </div>
          )}

          <section className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold">{t('manufacturing.workOrders.materials')}</h3>
            {workOrder.materials.length === 0 ? (
              <p className="text-sm text-muted-foreground" data-testid="complete-materials-empty">
                {t('manufacturing.workOrders.materialsEmpty')}
              </p>
            ) : (
              <div className="rounded-md border">
                <div className="grid grid-cols-[minmax(0,2fr)_5rem_6rem_6rem_6rem] gap-2 border-b bg-muted/40 px-3 py-2 text-xs font-medium text-muted-foreground">
                  <span>{t('manufacturing.workOrders.colItem')}</span>
                  <span className="text-right">{t('manufacturing.workOrders.requiredQty')}</span>
                  <span className="text-right">{t('manufacturing.workOrders.consumedQty')}</span>
                  <span className="text-right">{t('manufacturing.workOrders.scrapQty')}</span>
                  <span className="sr-only">{t('manufacturing.workOrders.lots')}</span>
                </div>
                <div className="flex flex-col divide-y" data-testid="complete-materials">
                  {workOrder.materials.map((material, index) => {
                    const state = states[material.id]
                    const tracked =
                      trackingFor(material.itemId, materialTracking.get(material.itemId)) !== null
                    return (
                      <div
                        key={material.id}
                        className="grid grid-cols-[minmax(0,2fr)_5rem_6rem_6rem_6rem] items-center gap-2 px-3 py-2"
                        data-testid={`complete-material-${index}`}
                      >
                        <span className="min-w-0">
                          <span className="block truncate text-sm">{material.itemName}</span>
                          <span className="block font-mono text-xs text-muted-foreground">
                            {material.sku}
                          </span>
                        </span>
                        <QtyCell value={material.requiredQty} unit={material.uom} />
                        <Input
                          value={state?.consumedQty ?? '0'}
                          inputMode="decimal"
                          aria-label={t('manufacturing.workOrders.consumedQty')}
                          onChange={(event) =>
                            patch(material.id, { consumedQty: event.target.value })
                          }
                          data-testid={`complete-consumed-${index}`}
                        />
                        <Input
                          value={state?.scrapQty ?? '0'}
                          inputMode="decimal"
                          aria-label={t('manufacturing.workOrders.scrapQty')}
                          onChange={(event) => patch(material.id, { scrapQty: event.target.value })}
                          data-testid={`complete-scrap-${index}`}
                        />
                        {tracked ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => setPicker({ kind: 'material', materialId: material.id })}
                            data-testid={`complete-lots-${index}`}
                          >
                            <Boxes className="size-4" aria-hidden />
                            {state?.lots.length ?? 0}
                          </Button>
                        ) : (
                          <span />
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
          </section>

          <dl className="grid gap-1 rounded-lg border bg-muted/30 p-3 text-sm">
            <div className="flex items-center justify-between gap-2">
              <dt className="text-muted-foreground">
                {t('manufacturing.workOrders.materialCost')}
              </dt>
              <dd>
                <MoneyCell value={totals} />
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-muted-foreground">
                {t('manufacturing.workOrders.labourCostPerUnit')}
              </dt>
              <dd>
                <MoneyCell value={workOrder.labourCostPerUnit} />
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-muted-foreground">
                {t('manufacturing.workOrders.overheadCostPerUnit')}
              </dt>
              <dd>
                <MoneyCell value={workOrder.overheadCostPerUnit} />
              </dd>
            </div>
          </dl>

          {refusal && (
            <p className="text-xs text-muted-foreground" data-testid="complete-refusal">
              {t('manufacturing.workOrders.lotsNeeded', { code: refusal.code })}
            </p>
          )}

          {error && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
              data-testid="complete-error"
            >
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
              <span className="min-w-0 break-words">{error}</span>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} data-testid="complete-cancel">
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            onClick={() => void submit()}
            disabled={incomplete || saving}
            data-testid="complete-submit"
          >
            {saving ? t('common.saving') : t('manufacturing.workOrders.complete')}
          </Button>
        </DialogFooter>

        {pickerProps && <LotPickerDialog {...pickerProps} />}
      </DialogContent>
    </Dialog>
  )
}

/** Consumed + scrap as one decimal string (never a JS float). */
function sumQty(consumed: string, scrap: string): string {
  return toDecimalSafe(consumed).plus(toDecimalSafe(scrap)).toFixed()
}

/**
 * The lot tracking of every material item, fetched through the shared
 * per-item cache (`itemTracking`): a line only shows its lots button once
 * it is known to be batch- or serial-tracked.
 */
function useMaterialTracking(
  materials: readonly WorkOrderMaterial[]
): ReadonlyMap<string, ItemSettings['tracking'] | null> {
  // Memoised so the effect only re-runs when the material set changes.
  const ids = useMemo(() => [...new Set(materials.map((m) => m.itemId))], [materials])
  const [tracking, setTracking] = useState<ReadonlyMap<string, ItemSettings['tracking'] | null>>(
    () => new Map()
  )

  useEffect(() => {
    if (ids.length === 0) return
    let cancelled = false
    void (async () => {
      const next = new Map<string, ItemSettings['tracking'] | null>()
      for (const id of ids) next.set(id, await itemTracking(id))
      if (!cancelled) setTracking(next)
    })()
    return () => {
      cancelled = true
    }
  }, [ids])

  return tracking
}
