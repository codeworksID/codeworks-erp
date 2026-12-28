/**
 * Price lists: named lists such as Grosir or Reseller with a price
 * per item from a minimum quantity, and the customers on each list. A
 * sales document for those customers takes the list price.
 */

import { Button } from '@renderer/components/ui/button'
import { Combobox } from '@renderer/components/ui/combobox'
import { askDelete } from '@renderer/components/ui/confirm-host'
import { Input } from '@renderer/components/ui/input'
import { MoneyInput } from '@renderer/components/ui/money-input'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { useAct } from '@renderer/pages/commerce/kit'
import { Field } from '@renderer/pages/shared/Field'
import type { Customer, InventoryItem } from '@shared/ipc'
import type { PriceListDetailInfo, PriceListSummaryInfo } from '@shared/ipc-modules/pricing'
import { Plus, Save, Tags, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'

interface PriceRow {
  key: string
  itemId: string
  minQty: string
  price: string
}

export function PriceListsTab(props: {
  customers: readonly Customer[]
  items: readonly InventoryItem[]
}) {
  const t = useT()
  const act = useAct()
  const [lists, setLists] = useState<PriceListSummaryInfo[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [newName, setNewName] = useState('')

  const load = useCallback(async () => {
    const res = await act(window.api.call('pricing:listLists', {}))
    if (res) {
      setLists(res.lists)
      setSelected((s) => s ?? res.lists[0]?.id ?? null)
    }
  }, [act])
  useEffect(() => {
    void load()
  }, [load])

  const create = async () => {
    const res = await act(window.api.call('pricing:saveList', { name: newName.trim() }))
    if (res) {
      setNewName('')
      setSelected(res.list.id)
      await load()
    }
  }

  return (
    <div className="flex min-h-0 flex-1 gap-4" data-testid="pricelists-tab">
      <aside className="flex w-64 shrink-0 flex-col gap-2">
        <p className="text-sm text-muted-foreground">{t('commerce.pl.intro')}</p>
        <div className="flex gap-1">
          <Input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder={t('commerce.pl.newPlaceholder')}
            aria-label={t('commerce.pl.newPlaceholder')}
            data-testid="pricelist-new-name"
          />
          <Button
            type="button"
            size="sm"
            disabled={!newName.trim()}
            onClick={() => void create()}
            aria-label={t('commerce.pl.newPlaceholder')}
            data-testid="pricelist-create"
          >
            <Plus className="h-4 w-4" />
          </Button>
        </div>
        <div className="flex flex-col gap-1">
          {lists.map((l) => (
            <button
              key={l.id}
              type="button"
              onClick={() => setSelected(l.id)}
              className={cn(
                'rounded-md border px-3 py-2 text-left text-sm hover:bg-muted/50',
                selected === l.id && 'border-primary bg-primary/5'
              )}
            >
              <div className="flex items-center gap-1.5 font-medium">
                <Tags className="h-3.5 w-3.5" />
                {l.name}
                {!l.isActive && (
                  <span className="text-xs text-muted-foreground">({t('commerce.inactive')})</span>
                )}
              </div>
              <div className="text-xs text-muted-foreground">
                {t('commerce.pl.counts', { items: l.itemCount, customers: l.customerCount })}
              </div>
            </button>
          ))}
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col overflow-auto">
        {lists.length === 0 && (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-lg border p-6 text-center">
            <span className="flex size-11 items-center justify-center rounded-xl border bg-card text-primary shadow-xs">
              <Tags className="size-5" aria-hidden />
            </span>
            <p className="text-sm text-muted-foreground">{t('commerce.pl.empty')}</p>
          </div>
        )}
        {selected && (
          <PriceListEditor
            key={selected}
            id={selected}
            customers={props.customers}
            items={props.items}
            onChanged={load}
            onDeleted={async () => {
              setSelected(null)
              await load()
            }}
          />
        )}
      </div>
    </div>
  )
}

function PriceListEditor(props: {
  id: string
  customers: readonly Customer[]
  items: readonly InventoryItem[]
  onChanged: () => Promise<void>
  onDeleted: () => Promise<void>
}) {
  const t = useT()
  const f = useFormatters()
  const act = useAct()
  const toast = useOptionalToast()?.toast
  const [list, setList] = useState<PriceListDetailInfo | null>(null)
  const [name, setName] = useState('')
  const [rows, setRows] = useState<PriceRow[]>([])
  const [addCustomer, setAddCustomer] = useState('')

  const load = useCallback(async () => {
    const res = await act(window.api.call('pricing:getList', { id: props.id }))
    if (!res) return
    setList(res.list)
    setName(res.list.name)
    setRows(
      res.list.items.map((i, n) => ({
        key: `${n}`,
        itemId: i.itemId,
        minQty: String(Number(i.minQty)),
        price: String(Number(i.price)),
      }))
    )
  }, [act, props.id])
  useEffect(() => {
    void load()
  }, [load])

  if (!list) return null
  const itemById = new Map(props.items.map((i) => [i.id, i]))
  const onList = new Set(list.customers.map((c) => c.id))

  const save = async () => {
    const renamed =
      name.trim() !== list.name
        ? await act(
            window.api.call('pricing:saveList', {
              id: list.id,
              name: name.trim(),
              isActive: list.isActive,
            })
          )
        : true
    if (!renamed) return
    const res = await act(
      window.api.call('pricing:setItems', {
        priceListId: list.id,
        items: rows
          .filter((r) => r.itemId && r.price !== '')
          .map((r) => ({ itemId: r.itemId, minQty: r.minQty || '1', price: r.price })),
      })
    )
    if (res) {
      toast?.({ title: t('commerce.saved') })
      await load()
      await props.onChanged()
    }
  }

  const assign = async (priceListId: string | null, customerId: string) => {
    if (
      await act(
        window.api.call('pricing:assignCustomers', { priceListId, customerIds: [customerId] })
      )
    ) {
      await load()
      await props.onChanged()
    }
  }

  return (
    <div className="space-y-5" data-testid="pricelist-editor">
      <div className="flex flex-wrap items-end gap-2">
        <Field label={t('commerce.pl.name')} className="w-72">
          <Input value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <label className="flex items-center gap-2 pb-2 text-sm">
          <input
            type="checkbox"
            checked={list.isActive}
            onChange={async (e) => {
              if (
                await act(
                  window.api.call('pricing:saveList', {
                    id: list.id,
                    name: list.name,
                    isActive: e.target.checked,
                  })
                )
              ) {
                await load()
                await props.onChanged()
              }
            }}
          />
          {t('commerce.active')}
        </label>
        <div className="ml-auto flex gap-2 pb-0.5">
          <Button type="button" onClick={() => void save()} data-testid="pricelist-save">
            <Save className="h-4 w-4" />
            {t('commerce.save')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={async () => {
              if (
                !(await askDelete(list.name, t('commerce.pl.deleteConfirm', { name: list.name })))
              )
                return
              if (await act(window.api.call('pricing:deleteList', { id: list.id }))) {
                await props.onDeleted()
              }
            }}
          >
            <Trash2 className="h-4 w-4" />
            {t('commerce.delete')}
          </Button>
        </div>
      </div>

      <section className="space-y-2">
        <h3 className="text-sm font-semibold">{t('commerce.pl.prices')}</h3>
        <p className="text-xs text-muted-foreground">{t('commerce.pl.pricesHint')}</p>
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2">{t('commerce.item')}</th>
                <th className="w-28 px-3 py-2 text-right">{t('commerce.pl.minQty')}</th>
                <th className="w-40 px-3 py-2 text-right">{t('commerce.pl.price')}</th>
                <th className="w-36 px-3 py-2 text-right">{t('commerce.pl.normal')}</th>
                <th className="w-10" />
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const item = itemById.get(r.itemId)
                return (
                  <tr key={r.key} className="border-t">
                    <td className="px-2 py-1">
                      <Combobox
                        aria-label={`${t('commerce.item')} ${i + 1}`}
                        options={props.items.map((it) => ({
                          value: it.id,
                          label: it.name,
                          description: it.sku,
                        }))}
                        value={r.itemId}
                        onChange={(v) =>
                          setRows((rs) => rs.map((x, j) => (j === i ? { ...x, itemId: v } : x)))
                        }
                      />
                    </td>
                    <td className="px-2 py-1">
                      <Input
                        aria-label={`${t('commerce.pl.minQty')} ${i + 1}`}
                        className="text-right"
                        inputMode="decimal"
                        value={r.minQty}
                        onChange={(e) =>
                          setRows((rs) =>
                            rs.map((x, j) => (j === i ? { ...x, minQty: e.target.value } : x))
                          )
                        }
                      />
                    </td>
                    <td className="px-2 py-1">
                      <MoneyInput
                        aria-label={`${t('commerce.pl.price')} ${i + 1}`}
                        currency="base"
                        value={r.price}
                        onChange={(v) =>
                          setRows((rs) => rs.map((x, j) => (j === i ? { ...x, price: v } : x)))
                        }
                        data-testid={`pricelist-price-${i}`}
                      />
                    </td>
                    <td className="px-3 py-1 text-right text-muted-foreground tabular-nums">
                      {item ? f.money(item.sellPrice) : '–'}
                    </td>
                    <td className="px-1">
                      <Button
                        aria-label={`${t('commerce.delete')} ${i + 1}`}
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="m-1"
            onClick={() =>
              setRows((rs) => [
                ...rs,
                { key: `n${Date.now()}`, itemId: '', minQty: '1', price: '' },
              ])
            }
            data-testid="pricelist-add-line"
          >
            <Plus className="h-4 w-4" />
            {t('commerce.addLine')}
          </Button>
        </div>
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-semibold">{t('commerce.pl.customers')}</h3>
        <div className="flex max-w-xl gap-2">
          <Combobox
            aria-label={t('commerce.pl.addCustomer')}
            options={props.customers
              .filter((c) => !onList.has(c.id))
              .map((c) => ({ value: c.id, label: c.name, description: c.code ?? undefined }))}
            value={addCustomer}
            onChange={async (v) => {
              setAddCustomer('')
              if (v) await assign(list.id, v)
            }}
            placeholder={t('commerce.pl.addCustomer')}
          />
        </div>
        <div className="flex flex-wrap gap-2">
          {list.customers.map((c) => (
            <span
              key={c.id}
              className="inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-sm"
            >
              {c.name}
              <button
                type="button"
                aria-label={t('commerce.remove')}
                onClick={() => void assign(null, c.id)}
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </span>
          ))}
          {list.customers.length === 0 && (
            <p className="text-sm text-muted-foreground">{t('commerce.pl.noCustomers')}</p>
          )}
        </div>
      </section>
    </div>
  )
}
