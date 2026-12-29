/**
 * WorkOrderFormDialog — create a draft work order from an item's active
 * bill of materials, or edit a draft (quantity, warehouse, dates, note,
 * per-unit labour/overhead and its material requirements).
 *
 * Every refusal (`NO_ACTIVE_BOM`, `WORK_ORDER_NOT_DRAFT`, …) goes through
 * the shared error toast with the translated message.
 */

import { ItemCombobox } from '@renderer/components/documents/ItemCombobox'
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
import { MoneyInput } from '@renderer/components/ui/money-input'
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
import { toDateInput, todayInput, toEpoch } from '@renderer/pages/commerce/kit'
import { Field } from '@renderer/pages/shared/Field'
import { AlertTriangle, Plus, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useWarehouses, type WarehouseOption, warehouseLabel } from '../inventory/inventoryShared'
import {
  manufacturingCall,
  manufacturingErrorMessage,
  positiveQty,
  useStockItems,
  type WorkOrder,
} from './manufacturingShared'

/** One material requirement as the operator types it (decimal strings). */
interface MaterialDraft {
  key: string
  itemId: string
  requiredQty: string
}

let materialSeq = 0
function nextKey(): string {
  materialSeq += 1
  return `wo-material-${materialSeq}`
}

export interface WorkOrderFormDialogProps {
  /** The draft to edit; null creates one. */
  workOrderId: string | null
  onClose: () => void
  onSaved: (workOrder: WorkOrder) => void
}

export function WorkOrderFormDialog({ workOrderId, onClose, onSaved }: WorkOrderFormDialogProps) {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const call = manufacturingCall()
  const { warehouses, defaultId } = useWarehouses()
  const { items } = useStockItems()

  const [workOrder, setWorkOrder] = useState<WorkOrder | null>(null)
  const [loading, setLoading] = useState(workOrderId !== null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [itemId, setItemId] = useState('')
  const [warehouseId, setWarehouseId] = useState('')
  const [qty, setQty] = useState('1')
  const [issuedAt, setIssuedAt] = useState(todayInput())
  const [dueAt, setDueAt] = useState('')
  const [note, setNote] = useState('')
  const [labourCostPerUnit, setLabourCostPerUnit] = useState('0')
  const [overheadCostPerUnit, setOverheadCostPerUnit] = useState('0')
  const [materials, setMaterials] = useState<MaterialDraft[]>([])
  const [saving, setSaving] = useState(false)
  // An answer for an older work order must not fill a newer dialog.
  const loadSeq = useRef(0)

  useEffect(() => {
    if (!workOrderId || !call) {
      setLoading(false)
      return
    }
    const seq = ++loadSeq.current
    setLoading(true)
    void call('workOrders:get', { id: workOrderId })
      .then((res) => {
        if (seq !== loadSeq.current) return
        if (!res.ok) {
          setLoadError(manufacturingErrorMessage(t, res))
          return
        }
        const wo = res.workOrder
        setWorkOrder(wo)
        setItemId(wo.itemId)
        setWarehouseId(wo.warehouseId)
        setQty(wo.qty)
        setIssuedAt(toDateInput(wo.issuedAtUtc))
        setDueAt(wo.dueAtUtc === null ? '' : toDateInput(wo.dueAtUtc))
        setNote(wo.note ?? '')
        setLabourCostPerUnit(wo.labourCostPerUnit)
        setOverheadCostPerUnit(wo.overheadCostPerUnit)
        setMaterials(
          wo.materials.map((material) => ({
            key: nextKey(),
            itemId: material.itemId,
            requiredQty: material.requiredQty,
          }))
        )
      })
      .catch((err: unknown) => {
        if (seq !== loadSeq.current) return
        setLoadError(plainError(err))
      })
      .finally(() => {
        if (seq === loadSeq.current) setLoading(false)
      })
  }, [call, t, workOrderId])

  // A create dialog picks the default warehouse once it is known.
  useEffect(() => {
    if (workOrderId !== null || warehouseId !== '' || defaultId === '') return
    setWarehouseId(defaultId)
  }, [defaultId, warehouseId, workOrderId])

  const addMaterial = useCallback(() => {
    setMaterials((prev) => [...prev, { key: nextKey(), itemId: '', requiredQty: '1' }])
  }, [])

  const removeMaterial = useCallback((key: string) => {
    setMaterials((prev) => prev.filter((material) => material.key !== key))
  }, [])

  const patchMaterial = useCallback((key: string, change: Partial<Omit<MaterialDraft, 'key'>>) => {
    setMaterials((prev) =>
      prev.map((material) => (material.key === key ? { ...material, ...change } : material))
    )
  }, [])

  /** The material lines worth sending: an item and a positive quantity. */
  const validMaterials = useMemo(
    () =>
      materials.flatMap((material) => {
        const required = positiveQty(material.requiredQty)
        if (!material.itemId || required === null) return []
        return [{ itemId: material.itemId, requiredQty: required }]
      }),
    [materials]
  )

  const incomplete =
    loading ||
    positiveQty(qty) === null ||
    warehouseId === '' ||
    issuedAt === '' ||
    (dueAt !== '' && dueAt < issuedAt) ||
    (workOrderId === null
      ? itemId === ''
      : materials.length > 0 && validMaterials.length !== materials.length)

  const save = useCallback(async () => {
    if (!call || incomplete || saving) return
    setSaving(true)
    const issuedAtUtc = toEpoch(issuedAt)
    const dueAtUtc = dueAt === '' ? null : toEpoch(dueAt)
    const noteValue = note.trim() === '' ? null : note.trim()
    const qtyValue = positiveQty(qty) ?? '1'
    const res =
      workOrderId === null
        ? await call('workOrders:create', {
            itemId,
            warehouseId,
            qty: qtyValue,
            issuedAtUtc,
            dueAtUtc,
            note: noteValue,
          })
        : await call('workOrders:update', {
            id: workOrderId,
            qty: qtyValue,
            warehouseId,
            issuedAtUtc,
            dueAtUtc,
            note: noteValue,
            labourCostPerUnit: labourCostPerUnit.trim() === '' ? '0' : labourCostPerUnit,
            overheadCostPerUnit: overheadCostPerUnit.trim() === '' ? '0' : overheadCostPerUnit,
            ...(validMaterials.length > 0 ? { materials: validMaterials } : {}),
          })
    setSaving(false)
    if (!res.ok) {
      toast?.({
        title: t('manufacturing.workOrders.saveFailed'),
        description: manufacturingErrorMessage(t, res),
        variant: 'destructive',
      })
      return
    }
    onSaved(res.workOrder)
  }, [
    call,
    dueAt,
    incomplete,
    issuedAt,
    itemId,
    labourCostPerUnit,
    note,
    onSaved,
    overheadCostPerUnit,
    qty,
    saving,
    t,
    toast,
    validMaterials,
    warehouseId,
    workOrderId,
  ])

  const editing = workOrderId !== null

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl" data-testid="work-order-form-dialog">
        <DialogHeader>
          <DialogTitle>
            {editing
              ? t('manufacturing.workOrders.editTitle')
              : t('manufacturing.workOrders.newTitle')}
          </DialogTitle>
          <DialogDescription>
            {editing
              ? t('manufacturing.workOrders.editBody', {
                  number: workOrder?.documentNumber ?? '',
                })
              : t('manufacturing.workOrders.newBody')}
          </DialogDescription>
        </DialogHeader>

        {loadError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
            data-testid="work-order-form-error"
          >
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{loadError}</span>
          </div>
        )}

        <div className="flex max-h-[65vh] flex-col gap-4 overflow-y-auto pr-1">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('manufacturing.workOrders.item')} required>
              {(props) => (
                <ItemCombobox
                  items={items}
                  value={itemId}
                  side="purchase"
                  disabled={editing}
                  testId="work-order-item"
                  onChange={(value) => setItemId(value)}
                  id={props.id}
                />
              )}
            </Field>
            <Field label={t('manufacturing.workOrders.warehouse')} required>
              {(props) => (
                <Select value={warehouseId} onValueChange={setWarehouseId}>
                  <SelectTrigger id={props.id} data-testid="work-order-warehouse">
                    <SelectValue placeholder={t('manufacturing.workOrders.pickWarehouse')} />
                  </SelectTrigger>
                  <SelectContent>
                    {warehouses.map((w: WarehouseOption) => (
                      <SelectItem key={w.id} value={w.id}>
                        {warehouseLabel(w)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <Field label={t('manufacturing.workOrders.qty')} required>
              <Input
                value={qty}
                inputMode="decimal"
                onChange={(event) => setQty(event.target.value)}
                data-testid="work-order-qty"
              />
            </Field>
            <Field label={t('manufacturing.workOrders.issuedAt')} required>
              <Input
                type="date"
                value={issuedAt}
                onChange={(event) => setIssuedAt(event.target.value)}
                data-testid="work-order-issued"
              />
            </Field>
            <Field label={t('manufacturing.workOrders.dueAt')}>
              <Input
                type="date"
                value={dueAt}
                min={issuedAt}
                onChange={(event) => setDueAt(event.target.value)}
                data-testid="work-order-due"
              />
            </Field>
          </div>

          {editing && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field
                label={t('manufacturing.workOrders.labourCostPerUnit')}
                hint={t('manufacturing.boms.perUnit')}
              >
                <MoneyInput
                  value={labourCostPerUnit}
                  currency="base"
                  onChange={setLabourCostPerUnit}
                  data-testid="work-order-labour"
                />
              </Field>
              <Field
                label={t('manufacturing.workOrders.overheadCostPerUnit')}
                hint={t('manufacturing.boms.perUnit')}
              >
                <MoneyInput
                  value={overheadCostPerUnit}
                  currency="base"
                  onChange={setOverheadCostPerUnit}
                  data-testid="work-order-overhead"
                />
              </Field>
            </div>
          )}

          <Field label={t('manufacturing.workOrders.note')}>
            <Input
              value={note}
              maxLength={500}
              onChange={(event) => setNote(event.target.value)}
              data-testid="work-order-note"
            />
          </Field>

          {editing && (
            <section className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">{t('manufacturing.workOrders.materials')}</h3>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={addMaterial}
                  data-testid="work-order-add-material"
                >
                  <Plus className="size-4" aria-hidden />
                  {t('manufacturing.workOrders.addMaterial')}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                {t('manufacturing.workOrders.materialsHint')}
              </p>
              {materials.length === 0 ? (
                <p
                  className="text-sm text-muted-foreground"
                  data-testid="work-order-materials-empty"
                >
                  {t('manufacturing.workOrders.materialsEmpty')}
                </p>
              ) : (
                <div className="rounded-md border">
                  <div className="grid grid-cols-[minmax(0,2fr)_8rem_2.25rem] gap-2 border-b bg-muted/40 px-3 py-2 text-xs font-medium text-muted-foreground">
                    <span>{t('manufacturing.workOrders.colItem')}</span>
                    <span className="text-right">{t('manufacturing.workOrders.requiredQty')}</span>
                    <span className="sr-only">{t('manufacturing.workOrders.removeMaterial')}</span>
                  </div>
                  <div className="flex flex-col divide-y" data-testid="work-order-materials">
                    {materials.map((material, index) => (
                      <div
                        key={material.key}
                        className="grid grid-cols-[minmax(0,2fr)_8rem_2.25rem] items-center gap-2 px-3 py-2"
                        data-testid={`work-order-material-${index}`}
                      >
                        <ItemCombobox
                          items={items}
                          value={material.itemId}
                          side="purchase"
                          testId={`work-order-material-item-${index}`}
                          onChange={(value) => patchMaterial(material.key, { itemId: value })}
                          aria-label={t('manufacturing.workOrders.colItem')}
                        />
                        <Input
                          value={material.requiredQty}
                          inputMode="decimal"
                          className="text-right"
                          aria-label={t('manufacturing.workOrders.requiredQty')}
                          onChange={(event) =>
                            patchMaterial(material.key, { requiredQty: event.target.value })
                          }
                          data-testid={`work-order-material-qty-${index}`}
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-8 text-destructive hover:text-destructive"
                          aria-label={t('manufacturing.workOrders.removeMaterial')}
                          onClick={() => removeMaterial(material.key)}
                          data-testid={`work-order-material-remove-${index}`}
                        >
                          <Trash2 className="size-4" aria-hidden />
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </section>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} data-testid="work-order-cancel">
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            onClick={() => void save()}
            disabled={incomplete || saving}
            data-testid="work-order-save"
          >
            {saving ? t('common.saving') : t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
