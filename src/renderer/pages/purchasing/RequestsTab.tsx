/**
 * Purchase requests: anyone asks for goods, an administrator
 * approves or rejects, an approved request becomes a draft PO. Requests
 * at or below the auto-approve limit are approved when submitted.
 */

import { useOptionalAuth } from '@renderer/auth/AuthContext'
import { Button } from '@renderer/components/ui/button'
import { Combobox } from '@renderer/components/ui/combobox'
import { askDelete, confirmAction } from '@renderer/components/ui/confirm-host'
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
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { StatusPill, toEpoch, useAct } from '@renderer/pages/commerce/kit'
import { Field } from '@renderer/pages/shared/Field'
import type { InventoryItem, Supplier } from '@shared/ipc'
import type { PurchaseRequestInfo } from '@shared/ipc-modules/pricing'
import { Check, FileText, Plus, Send, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'

export function RequestsTab(props: {
  suppliers: readonly Supplier[]
  onOpenOrder?: ((id: string) => void) | undefined
  onChanged?: (() => void) | undefined
}) {
  const t = useT()
  const f = useFormatters()
  const act = useAct()
  const auth = useOptionalAuth()
  const isAdmin = auth ? auth.user?.role === 'admin' : true
  const userId = auth?.user?.id ?? null
  const [rows, setRows] = useState<PurchaseRequestInfo[]>([])
  const [openId, setOpenId] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [limit, setLimit] = useState('')
  const [ordering, setOrdering] = useState<PurchaseRequestInfo | null>(null)
  const [items, setItems] = useState<InventoryItem[]>([])

  useEffect(() => {
    void window.api
      .listInventoryItems({})
      .then((r) => setItems(r.items))
      .catch(() => setItems([]))
  }, [])

  const load = useCallback(async () => {
    const [list, cfg] = await Promise.all([
      act(window.api.call('purchaseRequests:list', {})),
      act(window.api.call('purchaseRequests:getConfig', {})),
    ])
    if (list) setRows(list.requests)
    if (cfg) setLimit(cfg.autoApproveLimit ?? '')
  }, [act])
  useEffect(() => {
    void load()
  }, [load])

  const run = async (p: Promise<{ ok: true } | { ok: false; message: string }>) => {
    const ok = (await act(p)) !== null
    await load()
    props.onChanged?.()
    return ok
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="requests-tab">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <p className="max-w-2xl text-sm text-muted-foreground">{t('commerce.pr.intro')}</p>
        <div className="flex items-end gap-2">
          {isAdmin && (
            <Field label={t('commerce.pr.autoLimit')} hint={t('commerce.pr.autoLimitHint')}>
              <div className="flex gap-1">
                <MoneyInput
                  aria-label={t('commerce.pr.autoLimit')}
                  currency="base"
                  value={limit}
                  onChange={setLimit}
                  className="w-40"
                />
                <Button
                  type="button"
                  variant="outline"
                  onClick={() =>
                    void run(
                      window.api.call('purchaseRequests:setConfig', {
                        autoApproveLimit: limit === '' ? null : limit,
                      })
                    )
                  }
                >
                  {t('commerce.save')}
                </Button>
              </div>
            </Field>
          )}
          <Button type="button" onClick={() => setCreating(true)} data-testid="request-new">
            <Plus className="h-4 w-4" />
            {t('commerce.pr.new')}
          </Button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-muted/60 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2">{t('commerce.number')}</th>
              <th className="px-3 py-2">{t('commerce.date')}</th>
              <th className="px-3 py-2">{t('commerce.pr.by')}</th>
              <th className="px-3 py-2">{t('commerce.pr.neededBy')}</th>
              <th className="px-3 py-2 text-right">{t('commerce.pr.estimate')}</th>
              <th className="px-3 py-2">{t('commerce.status')}</th>
              <th className="px-3 py-2">{t('commerce.pr.po')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={7} className="px-3 py-10 text-center text-muted-foreground">
                  {t('commerce.pr.empty')}
                </td>
              </tr>
            )}
            {rows.map((r) => (
              <RequestRow
                key={r.id}
                r={r}
                isAdmin={isAdmin}
                mayChange={isAdmin || (auth === null ? true : r.requestedByUserId === userId)}
                open={openId === r.id}
                onToggle={() => setOpenId(openId === r.id ? null : r.id)}
                run={run}
                onOrder={() => setOrdering(r)}
                onOpenOrder={props.onOpenOrder}
                fmt={f}
              />
            ))}
          </tbody>
        </table>
      </div>
      {creating && (
        <CreateRequestDialog
          items={items}
          onClose={() => setCreating(false)}
          onCreated={async (id) => {
            setCreating(false)
            setOpenId(id)
            await load()
          }}
        />
      )}
      {ordering && (
        <OrderDialog
          request={ordering}
          suppliers={props.suppliers}
          onClose={() => setOrdering(null)}
          onOrdered={async (poId) => {
            setOrdering(null)
            await load()
            props.onOpenOrder?.(poId)
          }}
        />
      )}
    </div>
  )
}

function RequestRow(props: {
  r: PurchaseRequestInfo
  isAdmin: boolean
  /** Requester or administrator: may submit, delete or cancel. */
  mayChange: boolean
  open: boolean
  onToggle: () => void
  run: (p: Promise<{ ok: true } | { ok: false; message: string }>) => Promise<boolean>
  onOrder: () => void
  onOpenOrder?: ((id: string) => void) | undefined
  fmt: ReturnType<typeof useFormatters>
}) {
  const t = useT()
  const { r, run, fmt } = props
  const [decision, setDecision] = useState('')
  return (
    <>
      <tr
        className="cursor-pointer border-t hover:bg-muted/40"
        onClick={props.onToggle}
        data-testid={`request-row-${r.documentNumber}`}
      >
        <td className="px-3 py-2 font-mono text-xs">{r.documentNumber}</td>
        <td className="px-3 py-2">{fmt.date(r.createdAtUtc)}</td>
        <td className="px-3 py-2">{r.requestedByName ?? '–'}</td>
        <td className="px-3 py-2">{r.neededByUtc ? fmt.date(r.neededByUtc) : '–'}</td>
        <td className="px-3 py-2 text-right tabular-nums">{fmt.money(r.estimatedTotal)}</td>
        <td className="px-3 py-2">
          <StatusPill status={r.status} />
        </td>
        <td className="px-3 py-2 font-mono text-xs">{r.purchaseOrderNumber ?? '–'}</td>
      </tr>
      {props.open && (
        <tr className="border-t bg-muted/20">
          <td colSpan={7} className="space-y-3 px-4 py-3">
            {r.note && <p className="text-sm">{r.note}</p>}
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr>
                  <th className="py-1">{t('commerce.item')}</th>
                  <th className="py-1 text-right">{t('commerce.qty')}</th>
                  <th className="py-1 text-right">{t('commerce.pr.estCost')}</th>
                </tr>
              </thead>
              <tbody>
                {r.lines.map((l) => (
                  <tr key={l.id} className="border-t">
                    <td className="py-1">
                      <span className="font-mono text-xs text-muted-foreground">{l.sku}</span>{' '}
                      {l.name}
                      {l.note ? <span className="text-muted-foreground"> · {l.note}</span> : null}
                    </td>
                    <td className="py-1 text-right tabular-nums">
                      {fmt.qty(l.qty)} {l.uom}
                    </td>
                    <td className="py-1 text-right tabular-nums">{fmt.money(l.estUnitCost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {(r.decidedAtUtc || r.decisionNote) && (
              <p className="text-xs text-muted-foreground">
                {r.decisionNote === 'auto'
                  ? t('commerce.pr.autoApproved')
                  : t('commerce.pr.decided', {
                      by: r.decidedByName ?? '–',
                      date: r.decidedAtUtc ? fmt.date(r.decidedAtUtc) : '–',
                    })}
                {r.decisionNote && r.decisionNote !== 'auto' ? ` · ${r.decisionNote}` : ''}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              {r.status === 'draft' && props.mayChange && (
                <>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() =>
                      void run(window.api.call('purchaseRequests:submit', { id: r.id }))
                    }
                    data-testid="request-submit"
                  >
                    <Send className="h-4 w-4" />
                    {t('commerce.pr.submit')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={async () => {
                      if (!(await askDelete(r.documentNumber ?? ''))) return
                      await run(window.api.call('purchaseRequests:delete', { id: r.id }))
                    }}
                  >
                    <Trash2 className="h-4 w-4" />
                    {t('commerce.delete')}
                  </Button>
                </>
              )}
              {r.status === 'submitted' && props.isAdmin && (
                <>
                  <Input
                    aria-label={t('commerce.pr.decisionNote')}
                    className="h-8 w-64"
                    placeholder={t('commerce.pr.decisionNote')}
                    value={decision}
                    onChange={(e) => setDecision(e.target.value)}
                  />
                  <Button
                    type="button"
                    size="sm"
                    onClick={() =>
                      void run(
                        window.api.call('purchaseRequests:approve', {
                          id: r.id,
                          note: decision || null,
                        })
                      )
                    }
                    data-testid="request-approve"
                  >
                    <Check className="h-4 w-4" />
                    {t('commerce.pr.approve')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void run(
                        window.api.call('purchaseRequests:reject', {
                          id: r.id,
                          note: decision || null,
                        })
                      )
                    }
                  >
                    <X className="h-4 w-4" />
                    {t('commerce.pr.reject')}
                  </Button>
                </>
              )}
              {r.status === 'submitted' && !props.isAdmin && (
                <span className="text-xs text-muted-foreground">{t('commerce.pr.waiting')}</span>
              )}
              {r.status === 'approved' && (
                <Button type="button" size="sm" onClick={props.onOrder} data-testid="request-order">
                  <FileText className="h-4 w-4" />
                  {t('commerce.pr.makePo')}
                </Button>
              )}
              {r.status === 'ordered' && r.purchaseOrderId && props.onOpenOrder && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => props.onOpenOrder?.(r.purchaseOrderId as string)}
                >
                  <FileText className="h-4 w-4" />
                  {t('commerce.pr.openPo')}
                </Button>
              )}
              {['submitted', 'approved'].includes(r.status) && props.mayChange && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={async () => {
                    const yes = await confirmAction({
                      title: t('confirm.cancelRequestTitle', { name: r.documentNumber ?? '' }),
                      body: t('confirm.cancelRequestBody'),
                      confirm: t('commerce.pr.cancel'),
                      cancel: t('confirm.goBack'),
                    })
                    if (yes) await run(window.api.call('purchaseRequests:cancel', { id: r.id }))
                  }}
                >
                  {t('commerce.pr.cancel')}
                </Button>
              )}
            </div>
          </td>
        </tr>
      )}
    </>
  )
}

function CreateRequestDialog(props: {
  items: readonly InventoryItem[]
  onClose: () => void
  onCreated: (id: string) => Promise<void>
}) {
  const t = useT()
  const act = useAct()
  const [neededBy, setNeededBy] = useState('')
  const [note, setNote] = useState('')
  const [lines, setLines] = useState<
    Array<{ key: string; itemId: string; qty: string; cost: string; note: string }>
  >([{ key: 'n0', itemId: '', qty: '1', cost: '', note: '' }])
  const itemById = new Map(props.items.map((i) => [i.id, i]))
  const valid = lines.filter((l) => l.itemId && Number(l.qty) > 0)

  return (
    <Dialog open onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="max-w-3xl" data-testid="request-dialog">
        <DialogHeader>
          <DialogTitle>{t('commerce.pr.new')}</DialogTitle>
          <DialogDescription>{t('commerce.pr.newDesc')}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('commerce.pr.neededBy')}>
            <Input type="date" value={neededBy} onChange={(e) => setNeededBy(e.target.value)} />
          </Field>
          <Field label={t('commerce.pr.reason')}>
            <Input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              data-testid="request-note"
            />
          </Field>
        </div>
        <div className="max-h-72 overflow-auto rounded-md border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-2 py-1.5">{t('commerce.item')}</th>
                <th className="w-24 px-2 py-1.5 text-right">{t('commerce.qty')}</th>
                <th className="w-40 px-2 py-1.5 text-right">{t('commerce.pr.estCost')}</th>
                <th className="px-2 py-1.5">{t('commerce.note')}</th>
                <th className="w-10" />
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={l.key} className="border-t">
                  <td className="px-2 py-1">
                    <Combobox
                      aria-label={`${t('commerce.item')} ${i + 1}`}
                      options={props.items
                        .filter((it) => it.isActive)
                        .map((it) => ({ value: it.id, label: it.name, description: it.sku }))}
                      value={l.itemId}
                      onChange={(v) =>
                        setLines((ls) =>
                          ls.map((x, j) =>
                            j === i
                              ? {
                                  ...x,
                                  itemId: v,
                                  // Empty (not "0") lets main fall back to the stock cost.
                                  cost:
                                    x.cost ||
                                    (Number(itemById.get(v)?.defaultCost) > 0
                                      ? (itemById.get(v)?.defaultCost ?? '')
                                      : ''),
                                }
                              : x
                          )
                        )
                      }
                    />
                  </td>
                  <td className="px-2 py-1">
                    <Input
                      aria-label={`${t('commerce.qty')} ${i + 1}`}
                      className="text-right"
                      inputMode="decimal"
                      value={l.qty}
                      onChange={(e) =>
                        setLines((ls) =>
                          ls.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x))
                        )
                      }
                      data-testid={`request-qty-${i}`}
                    />
                  </td>
                  <td className="px-2 py-1">
                    <MoneyInput
                      aria-label={`${t('commerce.pr.estCost')} ${i + 1}`}
                      currency="base"
                      value={l.cost}
                      onChange={(v) =>
                        setLines((ls) => ls.map((x, j) => (j === i ? { ...x, cost: v } : x)))
                      }
                    />
                  </td>
                  <td className="px-2 py-1">
                    <Input
                      aria-label={`${t('commerce.note')} ${i + 1}`}
                      value={l.note}
                      onChange={(e) =>
                        setLines((ls) =>
                          ls.map((x, j) => (j === i ? { ...x, note: e.target.value } : x))
                        )
                      }
                    />
                  </td>
                  <td className="px-1">
                    <Button
                      aria-label={`${t('commerce.delete')} ${i + 1}`}
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="m-1"
            onClick={() =>
              setLines((ls) => [
                ...ls,
                { key: `n${Date.now()}`, itemId: '', qty: '1', cost: '', note: '' },
              ])
            }
          >
            <Plus className="h-4 w-4" />
            {t('commerce.addLine')}
          </Button>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={props.onClose}>
            {t('commerce.cancel')}
          </Button>
          <Button
            type="button"
            disabled={valid.length === 0}
            data-testid="request-save"
            onClick={async () => {
              const res = await act(
                window.api.call('purchaseRequests:create', {
                  neededByUtc: neededBy ? toEpoch(neededBy) : null,
                  note: note || null,
                  lines: valid.map((l) => ({
                    itemId: l.itemId,
                    qty: l.qty,
                    ...(l.cost ? { estUnitCost: l.cost } : {}),
                    note: l.note || null,
                  })),
                })
              )
              if (res) await props.onCreated(res.request.id)
            }}
          >
            {t('commerce.saveDraft')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function OrderDialog(props: {
  request: PurchaseRequestInfo
  suppliers: readonly Supplier[]
  onClose: () => void
  onOrdered: (poId: string) => Promise<void>
}) {
  const t = useT()
  const act = useAct()
  const [supplierId, setSupplierId] = useState('')
  return (
    <Dialog open onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="max-w-md" data-testid="request-order-dialog">
        <DialogHeader>
          <DialogTitle>{t('commerce.pr.makePo')}</DialogTitle>
          <DialogDescription>{t('commerce.pr.makePoDesc')}</DialogDescription>
        </DialogHeader>
        <Field label={t('commerce.supplier')} required>
          <Combobox
            options={props.suppliers.map((s) => ({
              value: s.id,
              label: s.name,
              description: s.code ?? undefined,
            }))}
            value={supplierId}
            onChange={setSupplierId}
          />
        </Field>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={props.onClose}>
            {t('commerce.cancel')}
          </Button>
          <Button
            type="button"
            disabled={!supplierId}
            data-testid="request-order-save"
            onClick={async () => {
              const res = await act(
                window.api.call('purchaseRequests:order', { id: props.request.id, supplierId })
              )
              if (res) await props.onOrdered(res.purchaseOrderId)
            }}
          >
            {t('commerce.pr.makePo')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
