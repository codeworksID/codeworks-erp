/**
 * StockDialog — quick stock-in / stock-out for one item in one warehouse,
 * plus the latest movements. For counted corrections use Stok Opname; for
 * moves between warehouses use Transfer Gudang.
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
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { Field } from '@renderer/pages/shared/Field'
import { ArrowDownToLine, ArrowUpFromLine } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import {
  movementTypeLabel,
  parseQtyInput,
  type WarehouseOption,
  warehouseLabel,
} from './inventoryShared'

export interface StockDialogItem {
  id: string
  sku: string
  name: string
  uom: string
  defaultCost: string
}

interface MovementView {
  id: string
  tsUtc: number
  qtyIn: string
  qtyOut: string
  unitCost: string
  refType: string | null
}

export interface StockDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  item: StockDialogItem | null
  warehouses: WarehouseOption[]
  defaultWarehouseId: string
  /** Called after a successful receive / issue. */
  onChanged?: () => void
  /** Optional "open stock card" action. */
  onOpenCard?: ((itemId: string) => void) | undefined
}

export function StockDialog({
  open,
  onOpenChange,
  item,
  warehouses,
  defaultWarehouseId,
  onChanged,
  onOpenCard,
}: StockDialogProps) {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast
  const [warehouseId, setWarehouseId] = useState(defaultWarehouseId)
  const [level, setLevel] = useState<{ qty: string; avgCost: string } | null>(null)
  const [movements, setMovements] = useState<MovementView[]>([])
  const [error, setError] = useState<string | null>(null)
  const [receiveQty, setReceiveQty] = useState('')
  const [receiveCost, setReceiveCost] = useState('0')
  const [issueQty, setIssueQty] = useState('')
  const [busy, setBusy] = useState<'receive' | 'issue' | null>(null)

  useEffect(() => {
    if (open) setWarehouseId((cur) => cur || defaultWarehouseId)
  }, [open, defaultWarehouseId])

  const loadLevel = useCallback(async () => {
    if (!item || !warehouseId) return
    try {
      const res = await window.api.getStockLevel({ itemId: item.id, warehouseId })
      setLevel(res?.ok && res.level ? { qty: res.level.qty, avgCost: res.level.avgCost } : null)
    } catch {
      setLevel(null)
    }
  }, [item, warehouseId])

  const loadMovements = useCallback(async () => {
    if (!item) return
    try {
      const res = await window.api.listStockMovements({ itemId: item.id, limit: 15 })
      if (res?.ok) {
        setMovements(
          res.movements.map((m) => ({
            id: m.id,
            tsUtc: m.tsUtc,
            qtyIn: m.qtyIn,
            qtyOut: m.qtyOut,
            unitCost: m.unitCost,
            refType: m.refType,
          }))
        )
      }
    } catch {
      setMovements([])
    }
  }, [item])

  useEffect(() => {
    if (!open || !item) return
    setError(null)
    setReceiveQty('')
    setIssueQty('')
    setReceiveCost(item.defaultCost || '0')
    void loadMovements()
  }, [open, item, loadMovements])

  useEffect(() => {
    if (open) void loadLevel()
  }, [open, loadLevel])

  const [saves, setSaves] = useState(0)
  const afterChange = async () => {
    setSaves((n) => n + 1)
    await Promise.all([loadLevel(), loadMovements()])
    onChanged?.()
  }

  const handleReceive = async () => {
    if (!item || !warehouseId) return
    const qty = parseQtyInput(receiveQty)
    if (!qty || qty === '0') {
      setError(t('inventory.stock.qtyInvalid'))
      return
    }
    setBusy('receive')
    setError(null)
    try {
      const payload: { itemId: string; warehouseId: string; qty: string; unitCost?: string } = {
        itemId: item.id,
        warehouseId,
        qty,
      }
      if (receiveCost.trim()) payload.unitCost = receiveCost.trim()
      const res = await window.api.receiveStock(payload)
      if (!res.ok) {
        setError(plainError(res))
        return
      }
      setLevel({ qty: res.level.qty, avgCost: res.level.avgCost })
      toast?.({ title: t('inventory.receiveSuccess', { qty: f.qty(qty), name: item.name }) })
      setReceiveQty('')
      await afterChange()
    } catch (err) {
      setError(plainError(err))
    } finally {
      setBusy(null)
    }
  }

  const handleIssue = async () => {
    if (!item || !warehouseId) return
    const qty = parseQtyInput(issueQty)
    if (!qty || qty === '0') {
      setError(t('inventory.stock.qtyInvalid'))
      return
    }
    setBusy('issue')
    setError(null)
    try {
      const res = await window.api.issueStock({ itemId: item.id, warehouseId, qty })
      if (!res.ok) {
        setError(
          res.code === 'INVENTORY_INSUFFICIENT_STOCK'
            ? t('inventory.insufficientStock', { qty: f.qty(qty) })
            : plainError(res)
        )
        return
      }
      setLevel({ qty: res.level.qty, avgCost: res.level.avgCost })
      toast?.({ title: t('inventory.issueSuccess', { qty: f.qty(qty), name: item.name }) })
      setIssueQty('')
      await afterChange()
    } catch (err) {
      setError(plainError(err))
    } finally {
      setBusy(null)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        formKey={saves}
        className="sm:max-w-2xl max-h-[90vh] overflow-y-auto"
        data-testid="inventory-stock-dialog"
      >
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle className="text-xl">
              {t('inventory.stock.title', { name: item?.name ?? '' })}
            </DialogTitle>
            {item?.sku && (
              <Badge variant="outline" className="font-mono text-xs">
                {item.sku}
              </Badge>
            )}
          </div>
          <DialogDescription>{t('inventory.stock.desc')}</DialogDescription>
        </DialogHeader>

        <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
          <Field label={t('inventory.warehouse')}>
            {(p) => (
              <Select value={warehouseId} onValueChange={setWarehouseId}>
                <SelectTrigger id={p.id} data-testid="inventory-stock-warehouse">
                  <SelectValue />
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
          {onOpenCard && item && (
            <Button type="button" variant="outline" onClick={() => onOpenCard(item.id)}>
              {t('inventory.stock.openCard')}
            </Button>
          )}
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            {error}
          </div>
        )}

        <div className="grid grid-cols-2 gap-3 rounded-lg border bg-muted/20 p-3">
          <div>
            <p className="text-xs text-muted-foreground">{t('inventory.currentLevel')}</p>
            <p
              className="text-xl font-bold tabular-nums text-primary"
              data-testid="inventory-stock-level"
            >
              {f.qty(level?.qty ?? '0')}{' '}
              <span className="text-xs font-normal text-muted-foreground">{item?.uom}</span>
            </p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('inventory.avgCost')}</p>
            <p className="text-xl font-bold tabular-nums">
              {f.money(level?.avgCost ?? item?.defaultCost ?? '0')}
            </p>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <form
            className="flex flex-col gap-2 rounded-md border bg-card p-3"
            onSubmit={(e) => {
              e.preventDefault()
              void handleReceive()
            }}
          >
            <div className="flex items-center gap-1.5 text-sm font-semibold">
              <ArrowDownToLine
                className="h-4 w-4 text-emerald-700 dark:text-emerald-400"
                aria-hidden
              />
              {t('inventory.receiveStock')}
            </div>
            <Field label={t('inventory.qty')}>
              <Input
                value={receiveQty}
                onChange={(e) => setReceiveQty(e.target.value)}
                inputMode="decimal"
                data-testid="inventory-receive-qty"
                placeholder="0"
              />
            </Field>
            <Field label={t('inventory.unitCost')}>
              <MoneyInput
                value={receiveCost}
                onChange={setReceiveCost}
                currency="base"
                data-testid="inventory-receive-unitcost"
              />
            </Field>
            <Button
              type="submit"
              disabled={busy !== null || !item}
              data-testid="inventory-receive-submit"
            >
              <ArrowDownToLine className="h-4 w-4" aria-hidden />
              {t('inventory.receive')}
            </Button>
          </form>

          <form
            className="flex flex-col gap-2 rounded-md border bg-card p-3"
            onSubmit={(e) => {
              e.preventDefault()
              void handleIssue()
            }}
          >
            <div className="flex items-center gap-1.5 text-sm font-semibold">
              <ArrowUpFromLine className="h-4 w-4 text-rose-500" aria-hidden />
              {t('inventory.issueStock')}
            </div>
            <Field
              label={t('inventory.qty')}
              hint={t('inventory.stock.available', {
                qty: f.qty(level?.qty ?? '0'),
                uom: item?.uom ?? '',
              })}
            >
              <Input
                value={issueQty}
                onChange={(e) => setIssueQty(e.target.value)}
                inputMode="decimal"
                data-testid="inventory-issue-qty"
                placeholder="0"
              />
            </Field>
            <Button
              type="submit"
              variant="destructive"
              className="mt-auto"
              disabled={busy !== null || !item}
              data-testid="inventory-issue-submit"
            >
              <ArrowUpFromLine className="h-4 w-4" aria-hidden />
              {t('inventory.issue')}
            </Button>
          </form>
        </div>

        <div className="flex flex-col gap-2 border-t pt-2">
          <h4 className="text-xs font-semibold text-muted-foreground">
            {t('inventory.movementHistory')}
          </h4>
          <div className="max-h-48 overflow-y-auto rounded-md border text-sm">
            <table className="w-full" data-testid="inventory-movements-table">
              <thead className="sticky top-0 bg-muted/60 text-xs text-muted-foreground">
                <tr className="border-b">
                  <th className="px-3 py-1.5 text-left font-medium">{t('inventory.card.date')}</th>
                  <th className="px-3 py-1.5 text-left font-medium">{t('inventory.card.type')}</th>
                  <th className="px-3 py-1.5 text-right font-medium">{t('inventory.card.in')}</th>
                  <th className="px-3 py-1.5 text-right font-medium">{t('inventory.card.out')}</th>
                  <th className="px-3 py-1.5 text-right font-medium">{t('inventory.unitCost')}</th>
                </tr>
              </thead>
              <tbody>
                {movements.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-3 py-3 text-center text-xs text-muted-foreground">
                      {t('inventory.stock.noMovements')}
                    </td>
                  </tr>
                ) : (
                  movements.map((m) => (
                    <tr key={m.id} className="border-b last:border-0">
                      <td className="px-3 py-1.5 text-xs whitespace-nowrap text-muted-foreground">
                        {f.date(m.tsUtc)}
                      </td>
                      <td className="px-3 py-1.5 text-xs">{movementTypeLabel(t, m.refType)}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums text-emerald-700 dark:text-emerald-400">
                        {Number(m.qtyIn) > 0 ? `+${f.qty(m.qtyIn)}` : '–'}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums text-rose-600 dark:text-rose-400">
                        {Number(m.qtyOut) > 0 ? `−${f.qty(m.qtyOut)}` : '–'}
                      </td>
                      <td className="px-3 py-1.5 text-right text-xs tabular-nums text-muted-foreground">
                        {f.money(m.unitCost)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t('common.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
