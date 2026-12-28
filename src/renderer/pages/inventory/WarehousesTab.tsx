/**
 * WarehousesTab — list / create / edit warehouses. The built-in MAIN
 * warehouse keeps its code (documents post there); one warehouse is the
 * default for new stock movements.
 */

import { Button } from '@renderer/components/ui/button'
import { Card, CardContent } from '@renderer/components/ui/card'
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
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { Field } from '@renderer/pages/shared/Field'
import { Pencil, Plus, Star, Warehouse } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { dec, inventoryErrorMessage, type WarehouseOption } from './inventoryShared'

const CODE_RE = /^[A-Za-z0-9._-]{1,20}$/

export function WarehousesTab({
  warehouses,
  onChanged,
}: {
  warehouses: WarehouseOption[]
  onChanged: () => Promise<void> | void
}) {
  const t = useT()
  const f = useFormatters()
  const [editing, setEditing] = useState<WarehouseOption | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [values, setValues] = useState<Record<string, { value: string; items: number }>>({})

  // biome-ignore lint/correctness/useExhaustiveDependencies: refetch values whenever the warehouse list changes
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await window.api.listStockLevels({})
        if (cancelled || !res?.ok) return
        const acc: Record<string, { value: ReturnType<typeof dec>; items: number }> = {}
        for (const l of res.levels) {
          const cur = acc[l.warehouseId] ?? { value: dec('0'), items: 0 }
          cur.value = cur.value.plus(dec(l.stockValue))
          if (dec(l.qty).gt(0)) cur.items += 1
          acc[l.warehouseId] = cur
        }
        const out: Record<string, { value: string; items: number }> = {}
        for (const [id, v] of Object.entries(acc))
          out[id] = { value: v.value.toFixed(4), items: v.items }
        setValues(out)
      } catch {
        setValues({})
      }
    })()
    return () => {
      cancelled = true
    }
  }, [warehouses])

  const sorted = useMemo(
    () =>
      [...warehouses].sort(
        (a, b) => Number(b.isDefault) - Number(a.isDefault) || a.code.localeCompare(b.code)
      ),
    [warehouses]
  )

  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto"
      data-testid="inventory-tab-warehouses"
    >
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">{t('inventory.wh.desc')}</p>
        <Button type="button" onClick={() => setCreateOpen(true)} data-testid="warehouse-new">
          <Plus className="h-4 w-4" aria-hidden />
          {t('inventory.wh.new')}
        </Button>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {sorted.map((w) => (
          <Card key={w.id} data-testid={`warehouse-card-${w.id}`}>
            <CardContent className="flex items-start gap-3 p-4">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                <Warehouse className="h-4 w-4" aria-hidden />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate font-semibold">{w.name}</span>
                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.6875rem] text-muted-foreground">
                    {w.code}
                  </span>
                  {w.isDefault && (
                    <span className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[0.6875rem] font-medium text-blue-700 dark:border-blue-800/60 dark:bg-blue-950/40 dark:text-blue-300">
                      <Star className="h-3 w-3" aria-hidden />
                      {t('inventory.wh.default')}
                    </span>
                  )}
                  {w.isSystem && (
                    <span className="text-[0.6875rem] text-muted-foreground">
                      {t('inventory.wh.system')}
                    </span>
                  )}
                </div>
                <p className="mt-1 text-sm text-muted-foreground">
                  {t('inventory.wh.stats', {
                    value: f.money(values[w.id]?.value ?? '0'),
                    count: values[w.id]?.items ?? 0,
                  })}
                </p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-8 w-8 text-muted-foreground hover:text-primary"
                aria-label={t('common.edit')}
                title={t('common.edit')}
                onClick={() => setEditing(w)}
                data-testid={`warehouse-edit-${w.id}`}
              >
                <Pencil className="h-3.5 w-3.5" />
              </Button>
            </CardContent>
          </Card>
        ))}
      </div>
      <WarehouseDialog
        open={createOpen || editing !== null}
        warehouse={editing}
        onOpenChange={(o) => {
          if (!o) {
            setCreateOpen(false)
            setEditing(null)
          }
        }}
        onSaved={() => void onChanged()}
      />
    </div>
  )
}

function WarehouseDialog({
  open,
  warehouse,
  onOpenChange,
  onSaved,
}: {
  open: boolean
  warehouse: WarehouseOption | null
  onOpenChange: (open: boolean) => void
  onSaved: () => void
}) {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const [isDefault, setIsDefault] = useState(false)
  const [errors, setErrors] = useState<{ code?: string; name?: string }>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    setCode(warehouse?.code ?? '')
    setName(warehouse?.name ?? '')
    setIsDefault(warehouse?.isDefault ?? false)
    setErrors({})
    setFormError(null)
  }, [open, warehouse])

  const submit = async () => {
    const next: typeof errors = {}
    if (!CODE_RE.test(code.trim())) next.code = t('inventory.err.invalidWarehouseCode')
    if (!name.trim()) next.name = t('inventory.wh.nameRequired')
    setErrors(next)
    if (Object.keys(next).length > 0) return
    setSaving(true)
    setFormError(null)
    try {
      const res = warehouse
        ? await window.api.updateWarehouse({
            id: warehouse.id,
            ...(warehouse.isSystem ? {} : { code: code.trim() }),
            name: name.trim(),
            isDefault,
          })
        : await window.api.createWarehouse({ code: code.trim(), name: name.trim(), isDefault })
      if (!res.ok) {
        const msg = inventoryErrorMessage(t, res)
        if (
          res.message.startsWith('warehouse_code_exists') ||
          res.message.startsWith('invalid_warehouse_code')
        ) {
          setErrors({ code: msg })
        } else setFormError(msg)
        return
      }
      toast?.({ title: t('inventory.wh.saved', { name: res.warehouse.name }) })
      onSaved()
      onOpenChange(false)
    } catch (err) {
      setFormError(plainError(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-testid="warehouse-dialog">
        <DialogHeader>
          <DialogTitle>{warehouse ? t('inventory.wh.edit') : t('inventory.wh.new')}</DialogTitle>
          <DialogDescription>{t('inventory.wh.formDesc')}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <Field
            label={t('inventory.wh.code')}
            required
            error={errors.code}
            hint={
              warehouse?.isSystem ? t('inventory.err.mainCodeFixed') : t('inventory.wh.codeHint')
            }
          >
            <Input
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              disabled={warehouse?.isSystem}
              maxLength={20}
              className="font-mono"
              data-testid="warehouse-code"
            />
          </Field>
          <Field label={t('inventory.wh.name')} required error={errors.name}>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={120}
              data-testid="warehouse-name"
            />
          </Field>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={isDefault}
              onChange={(e) => setIsDefault(e.target.checked)}
              // The current default can only lose the flag by another
              // warehouse taking it (main refuses to leave none).
              disabled={warehouse?.isDefault === true}
              data-testid="warehouse-default"
            />
            {t('inventory.wh.makeDefault')}
          </label>
          {warehouse?.isDefault && (
            <p className="-mt-1 text-xs text-muted-foreground">
              {t('inventory.wh.defaultLockedHint')}
            </p>
          )}
          {formError && (
            <div
              role="alert"
              className="rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              {formError}
            </div>
          )}
          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={saving} data-testid="warehouse-save">
              {saving ? t('common.saving') : t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
