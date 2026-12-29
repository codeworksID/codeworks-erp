/**
 * BomFormDialog — create or replace one bill of materials (D4).
 *
 * The item picker and every component line use `ItemCombobox`; quantities
 * and the two cost fields speak decimal strings. "Preview cost" runs
 * `boms:explode` for one output unit and shows the rolled-up material,
 * labour and overhead cost (an unsaved recipe has nothing to explode, so
 * the refusal is shown inline instead of as a toast). Saving shows every
 * refusal (`BOM_CYCLE`, `BOM_DUPLICATE`, …) through the shared error toast.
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
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { Field, MoneyCell, QtyCell } from '@renderer/pages/shared/Field'
import { AlertTriangle, Calculator, Plus, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  type Bom,
  type Explosion,
  manufacturingCall,
  manufacturingErrorMessage,
  positiveQty,
  useStockItems,
} from './manufacturingShared'

/** One component line as the operator types it (decimal strings). */
interface LineDraft {
  key: string
  componentItemId: string
  qty: string
  note: string
}

let lineSeq = 0
function nextKey(): string {
  lineSeq += 1
  return `bom-line-${lineSeq}`
}

export interface BomFormDialogProps {
  /** The BOM to edit; null creates a new one. */
  bomId: string | null
  onClose: () => void
  onSaved: (bom: Bom) => void
}

export function BomFormDialog({ bomId, onClose, onSaved }: BomFormDialogProps) {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast
  const call = manufacturingCall()
  const { items } = useStockItems()

  const [bom, setBom] = useState<Bom | null>(null)
  const [loading, setLoading] = useState(bomId !== null)
  const [itemId, setItemId] = useState('')
  const [outputQty, setOutputQty] = useState('1')
  const [labourCost, setLabourCost] = useState('0')
  const [overheadCost, setOverheadCost] = useState('0')
  const [isActive, setIsActive] = useState(true)
  const [note, setNote] = useState('')
  const [lines, setLines] = useState<LineDraft[]>([
    { key: nextKey(), componentItemId: '', qty: '1', note: '' },
  ])
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [explosion, setExplosion] = useState<Explosion | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [previewing, setPreviewing] = useState(false)
  // An answer for an older BOM must not fill a newer dialog.
  const loadSeq = useRef(0)

  useEffect(() => {
    if (!bomId || !call) {
      setLoading(false)
      return
    }
    const seq = ++loadSeq.current
    setLoading(true)
    void call('boms:get', { id: bomId })
      .then((res) => {
        if (seq !== loadSeq.current) return
        if (!res.ok) {
          setLoadError(manufacturingErrorMessage(t, res))
          return
        }
        setBom(res.bom)
        setItemId(res.bom.itemId)
        setOutputQty(res.bom.outputQty)
        setLabourCost(res.bom.labourCost)
        setOverheadCost(res.bom.overheadCost)
        setIsActive(res.bom.isActive)
        setNote(res.bom.note ?? '')
        setLines(
          res.bom.lines.map((line) => ({
            key: nextKey(),
            componentItemId: line.componentItemId,
            qty: line.qty,
            note: line.note ?? '',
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
  }, [bomId, call, t])

  const patchLine = useCallback((key: string, change: Partial<Omit<LineDraft, 'key'>>) => {
    setLines((prev) => prev.map((line) => (line.key === key ? { ...line, ...change } : line)))
  }, [])

  const addLine = useCallback(() => {
    setLines((prev) => [...prev, { key: nextKey(), componentItemId: '', qty: '1', note: '' }])
  }, [])

  const removeLine = useCallback((key: string) => {
    setLines((prev) => prev.filter((line) => line.key !== key))
  }, [])

  /** The lines worth sending: an item and a positive quantity on each. */
  const validLines = useMemo(
    () =>
      lines.flatMap((line) => {
        const qty = positiveQty(line.qty)
        if (!line.componentItemId || qty === null) return []
        return [
          {
            componentItemId: line.componentItemId,
            qty,
            note: line.note.trim() === '' ? null : line.note.trim(),
          },
        ]
      }),
    [lines]
  )

  const incomplete =
    validLines.length !== lines.length ||
    itemId === '' ||
    positiveQty(outputQty) === null ||
    labourCost.trim() === '' ||
    overheadCost.trim() === ''

  const preview = useCallback(async () => {
    if (!call || itemId === '') return
    setPreviewing(true)
    setPreviewError(null)
    setExplosion(null)
    const res = await call('boms:explode', { itemId, qty: '1' })
    setPreviewing(false)
    if (!res.ok) {
      setPreviewError(manufacturingErrorMessage(t, res))
      return
    }
    const { ok: _ok, ...rest } = res
    setExplosion(rest)
  }, [call, itemId, t])

  const save = useCallback(async () => {
    if (!call || incomplete || saving) return
    setSaving(true)
    const output = positiveQty(outputQty) ?? '1'
    const body = {
      outputQty: output,
      labourCost: labourCost.trim() === '' ? '0' : labourCost,
      overheadCost: overheadCost.trim() === '' ? '0' : overheadCost,
      isActive,
      note: note.trim() === '' ? null : note.trim(),
      lines: validLines,
    }
    const res =
      bomId === null
        ? await call('boms:create', { itemId, ...body })
        : await call('boms:update', { id: bomId, ...body })
    setSaving(false)
    if (!res.ok) {
      toast?.({
        title: t('manufacturing.boms.saveFailed'),
        description: manufacturingErrorMessage(t, res),
        variant: 'destructive',
      })
      return
    }
    toast?.({
      title: t('manufacturing.boms.saved'),
      description: res.bom.sku,
    })
    onSaved(res.bom)
  }, [
    bomId,
    call,
    incomplete,
    isActive,
    itemId,
    labourCost,
    note,
    onSaved,
    outputQty,
    overheadCost,
    saving,
    t,
    toast,
    validLines,
  ])

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-4xl" data-testid="bom-form-dialog">
        <DialogHeader>
          <DialogTitle>
            {bomId === null ? t('manufacturing.boms.new') : t('manufacturing.boms.editTitle')}
          </DialogTitle>
          <DialogDescription>
            {bomId === null
              ? t('manufacturing.boms.newBody')
              : t('manufacturing.boms.editBody', { sku: bom?.sku ?? '' })}
          </DialogDescription>
        </DialogHeader>

        {loadError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
            data-testid="bom-form-error"
          >
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{loadError}</span>
          </div>
        )}

        <div className="flex max-h-[65vh] flex-col gap-4 overflow-y-auto pr-1">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('manufacturing.boms.item')} required>
              {(props) => (
                <ItemCombobox
                  items={items}
                  value={itemId}
                  side="purchase"
                  disabled={bomId !== null}
                  testId="bom-item"
                  onChange={(value) => {
                    setItemId(value)
                    setExplosion(null)
                    setPreviewError(null)
                  }}
                  id={props.id}
                  aria-invalid={props['aria-invalid']}
                />
              )}
            </Field>
            <Field label={t('manufacturing.boms.outputQty')} required>
              <Input
                value={outputQty}
                inputMode="decimal"
                onChange={(event) => setOutputQty(event.target.value)}
                data-testid="bom-output-qty"
              />
            </Field>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <Field
              label={t('manufacturing.boms.labourCost')}
              hint={t('manufacturing.boms.perUnit')}
            >
              <MoneyInput
                value={labourCost}
                currency="base"
                onChange={setLabourCost}
                data-testid="bom-labour-cost"
              />
            </Field>
            <Field
              label={t('manufacturing.boms.overheadCost')}
              hint={t('manufacturing.boms.perUnit')}
            >
              <MoneyInput
                value={overheadCost}
                currency="base"
                onChange={setOverheadCost}
                data-testid="bom-overhead-cost"
              />
            </Field>
          </div>

          <Field label={t('manufacturing.boms.note')}>
            <Input
              value={note}
              onChange={(event) => setNote(event.target.value)}
              maxLength={500}
              data-testid="bom-note"
            />
          </Field>

          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              role="switch"
              aria-checked={isActive}
              checked={isActive}
              onChange={(event) => setIsActive(event.target.checked)}
              className="size-4 accent-primary"
              data-testid="bom-is-active"
            />
            {t('manufacturing.boms.isActive')}
          </label>

          <section className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{t('manufacturing.boms.lines')}</h3>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={addLine}
                data-testid="bom-add-line"
              >
                <Plus className="size-4" aria-hidden />
                {t('manufacturing.boms.addLine')}
              </Button>
            </div>
            <div className="rounded-md border">
              <div className="grid grid-cols-[minmax(0,2fr)_7rem_minmax(0,2fr)_2.25rem] gap-2 border-b bg-muted/40 px-3 py-2 text-xs font-medium text-muted-foreground">
                <span>{t('manufacturing.boms.colItem')}</span>
                <span className="text-right">{t('manufacturing.boms.colQty')}</span>
                <span>{t('manufacturing.boms.lineNote')}</span>
                <span className="sr-only">{t('manufacturing.boms.removeLine')}</span>
              </div>
              <div className="flex flex-col divide-y" data-testid="bom-lines">
                {lines.map((line, index) => (
                  <div
                    key={line.key}
                    className="grid grid-cols-[minmax(0,2fr)_7rem_minmax(0,2fr)_2.25rem] items-center gap-2 px-3 py-2"
                    data-testid={`bom-line-${index}`}
                  >
                    <ItemCombobox
                      items={items}
                      value={line.componentItemId}
                      side="purchase"
                      testId={`bom-line-item-${index}`}
                      aria-label={t('manufacturing.boms.colItem')}
                      onChange={(value) => patchLine(line.key, { componentItemId: value })}
                    />
                    <Input
                      value={line.qty}
                      inputMode="decimal"
                      className="text-right"
                      aria-label={t('manufacturing.boms.colQty')}
                      onChange={(event) => patchLine(line.key, { qty: event.target.value })}
                      data-testid={`bom-line-qty-${index}`}
                    />
                    <Input
                      value={line.note}
                      maxLength={200}
                      aria-label={t('manufacturing.boms.lineNote')}
                      placeholder={t('manufacturing.boms.lineNotePlaceholder')}
                      onChange={(event) => patchLine(line.key, { note: event.target.value })}
                      data-testid={`bom-line-note-${index}`}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-8 text-destructive hover:text-destructive"
                      aria-label={t('manufacturing.boms.removeLine')}
                      disabled={lines.length === 1}
                      onClick={() => removeLine(line.key)}
                      data-testid={`bom-line-remove-${index}`}
                    >
                      <Trash2 className="size-4" aria-hidden />
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          </section>

          <section className="flex flex-col gap-2 rounded-lg border bg-muted/30 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{t('manufacturing.boms.previewTitle')}</h3>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void preview()}
                disabled={itemId === '' || previewing}
                data-testid="bom-preview"
              >
                <Calculator className="size-4" aria-hidden />
                {previewing
                  ? t('manufacturing.boms.previewing')
                  : t('manufacturing.boms.previewCost')}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">{t('manufacturing.boms.previewBody')}</p>
            {previewError && (
              <p
                className="flex items-start gap-2 text-sm text-destructive"
                data-testid="bom-preview-error"
              >
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                <span className="min-w-0 break-words">{previewError}</span>
              </p>
            )}
            {explosion && (
              <div className="flex flex-col gap-2" data-testid="bom-preview-result">
                <ul className="flex flex-col gap-1">
                  {explosion.lines.map((line) => (
                    <li
                      key={`${line.level}:${line.itemId}`}
                      className="flex items-center justify-between gap-3 text-sm"
                      data-testid={`bom-preview-line-${line.sku}`}
                    >
                      <span className="min-w-0 truncate">
                        <span className="mr-1.5 text-xs text-muted-foreground">
                          {t('manufacturing.boms.level', { level: line.level })}
                        </span>
                        {line.itemName}
                        <span className="ml-1.5 font-mono text-xs text-muted-foreground">
                          {line.sku}
                        </span>
                      </span>
                      <span className="shrink-0">
                        <QtyCell value={line.qty} unit={line.uom} />
                      </span>
                    </li>
                  ))}
                </ul>
                <dl className="grid gap-1 border-t pt-2 text-sm sm:grid-cols-2">
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">
                      {t('manufacturing.boms.materialCost')}
                    </dt>
                    <dd>
                      <MoneyCell value={explosion.materialCost} />
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{t('manufacturing.boms.labourCost')}</dt>
                    <dd>
                      <MoneyCell value={explosion.labourCost} />
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">
                      {t('manufacturing.boms.overheadCost')}
                    </dt>
                    <dd>
                      <MoneyCell value={explosion.overheadCost} />
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2 font-semibold">
                    <dt>{t('manufacturing.boms.unitCost')}</dt>
                    <dd>
                      <MoneyCell value={explosion.unitCost} />
                    </dd>
                  </div>
                </dl>
                <p className="text-xs text-muted-foreground" data-testid="bom-preview-total">
                  {t('manufacturing.boms.previewTotal', {
                    qty: f.qty(explosion.qty),
                    total: f.money(explosion.totalCost),
                  })}
                </p>
              </div>
            )}
          </section>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} data-testid="bom-cancel">
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            onClick={() => void save()}
            disabled={incomplete || saving || loading}
            data-testid="bom-save"
          >
            {saving ? t('common.saving') : t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
