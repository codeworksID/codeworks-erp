/**
 * Penerimaan barang (goods receipts): receive part or all of a purchase
 * order before the supplier's bill arrives. Receiving puts the goods in
 * stock at the PO price; "Buat tagihan" then makes the bill of exactly
 * what was received.
 */

import {
  DocumentLotsButton,
  useDocumentLots,
  useLotRequiredLine,
} from '@renderer/components/documents/LotsDialog'
import { Button } from '@renderer/components/ui/button'
import { Combobox } from '@renderer/components/ui/combobox'
import { askDelete, askVoid } from '@renderer/components/ui/confirm-host'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { StatusPill, todayInput, toEpoch, useAct } from '@renderer/pages/commerce/kit'
import { useWarehouses } from '@renderer/pages/inventory/inventoryShared'
import { Field } from '@renderer/pages/shared/Field'
import type { PurchaseOrder } from '@shared/ipc'
import type { OpenOrderLineInfo, ReceiptInfo } from '@shared/ipc-modules/fulfilment'
import { FileText, PackageCheck, Plus, Trash2, Truck, Undo2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'

type Run = (p: Promise<{ ok: true } | { ok: false; message: string }>) => Promise<boolean>

export function ReceiptsTab(props: {
  orders: readonly PurchaseOrder[]
  onOpenBill?: ((id: string) => void) | undefined
  onAddLandedCost?: ((id: string) => void) | undefined
  onChanged?: (() => void) | undefined
}) {
  const t = useT()
  const f = useFormatters()
  const act = useAct()
  // Localized warehouse names ("Gudang Utama" for the main warehouse).
  const whName = new Map(useWarehouses().warehouses.map((w) => [w.id, w.name]))
  const [rows, setRows] = useState<ReceiptInfo[]>([])
  const [openId, setOpenId] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)

  const load = useCallback(async () => {
    const res = await act(window.api.call('receipts:list', {}))
    if (res) setRows(res.receipts)
  }, [act])
  useEffect(() => {
    void load()
  }, [load])

  const run: Run = async (p) => {
    const ok = (await act(p)) !== null
    await load()
    props.onChanged?.()
    return ok
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="receipts-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="max-w-2xl text-sm text-muted-foreground">{t('commerce.gr.intro')}</p>
        <Button type="button" onClick={() => setCreating(true)} data-testid="receipt-new">
          <Plus className="h-4 w-4" />
          {t('commerce.gr.new')}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-muted/60 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2">{t('commerce.number')}</th>
              <th className="px-3 py-2">{t('commerce.date')}</th>
              <th className="px-3 py-2">{t('commerce.supplier')}</th>
              <th className="px-3 py-2">{t('commerce.gr.order')}</th>
              <th className="px-3 py-2">{t('commerce.gr.supplierRef')}</th>
              <th className="px-3 py-2 text-right">{t('commerce.value')}</th>
              <th className="px-3 py-2">{t('commerce.status')}</th>
              <th className="px-3 py-2">{t('commerce.gr.bill')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={8} className="px-3 py-10 text-center text-muted-foreground">
                  {t('commerce.gr.empty')}
                </td>
              </tr>
            )}
            {rows.map((r) => (
              <ReceiptRow
                key={r.id}
                warehouseName={whName.get(r.warehouseId) ?? r.warehouseName}
                r={r}
                open={openId === r.id}
                onToggle={() => setOpenId(openId === r.id ? null : r.id)}
                run={run}
                onOpenBill={props.onOpenBill}
                onAddLandedCost={props.onAddLandedCost}
                fmt={f}
              />
            ))}
          </tbody>
        </table>
      </div>
      {creating && (
        <CreateReceiptDialog
          orders={props.orders}
          onClose={() => setCreating(false)}
          onCreated={async (id) => {
            setCreating(false)
            setOpenId(id)
            await load()
          }}
        />
      )}
    </div>
  )
}

function ReceiptRow(props: {
  warehouseName: string | null
  r: ReceiptInfo
  open: boolean
  onToggle: () => void
  run: Run
  onOpenBill?: ((id: string) => void) | undefined
  onAddLandedCost?: ((id: string) => void) | undefined
  fmt: ReturnType<typeof useFormatters>
}) {
  const t = useT()
  const { r, run, fmt } = props
  // A draft's lines can carry lots (D7); a received one is fixed.
  const storedLots = useDocumentLots(
    'goods_receipt',
    props.open && r.status === 'draft' ? r.id : null
  )
  const [postFail, setPostFail] = useState<string | null>(null)
  const lotRequired = useLotRequiredLine(
    r.lines.map((l) => ({
      lineId: l.id,
      itemId: l.itemId,
      label: `${l.sku} · ${l.name}`,
      qty: l.qty,
    })),
    postFail
  )
  return (
    <>
      <tr
        className="cursor-pointer border-t hover:bg-muted/40"
        onClick={props.onToggle}
        data-testid={`receipt-row-${r.documentNumber}`}
      >
        <td className="px-3 py-2 font-mono text-xs">{r.documentNumber}</td>
        <td className="px-3 py-2">{fmt.date(r.issuedAtUtc)}</td>
        <td className="px-3 py-2">{r.supplierName}</td>
        <td className="px-3 py-2 font-mono text-xs">{r.purchaseOrderNumber ?? '–'}</td>
        <td className="px-3 py-2">{r.supplierRef ?? '–'}</td>
        <td className="px-3 py-2 text-right tabular-nums">
          {r.status === 'draft' ? '–' : fmt.money(r.value)}
        </td>
        <td className="px-3 py-2">
          <StatusPill status={r.status} />
        </td>
        <td className="px-3 py-2 font-mono text-xs">{r.billNumber ?? '–'}</td>
      </tr>
      {props.open && (
        <tr className="border-t bg-muted/20">
          <td colSpan={8} className="space-y-3 px-4 py-3">
            <p className="text-xs text-muted-foreground">
              {t('commerce.warehouse')}: {props.warehouseName ?? '–'}
              {r.note ? ` · ${r.note}` : ''}
            </p>
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr>
                  <th className="py-1">{t('commerce.item')}</th>
                  <th className="py-1 text-right">{t('commerce.qty')}</th>
                  <th className="py-1 text-right">{t('commerce.gr.cost')}</th>
                  {r.status === 'draft' && <th className="py-1" />}
                </tr>
              </thead>
              <tbody>
                {r.lines.map((l) => (
                  <tr key={l.id} className="border-t">
                    <td className="py-1">
                      <span className="font-mono text-xs text-muted-foreground">{l.sku}</span>{' '}
                      {l.name}
                    </td>
                    <td className="py-1 text-right tabular-nums">
                      {fmt.qty(l.qty)} {l.uom}
                    </td>
                    <td className="py-1 text-right tabular-nums">
                      {r.status === 'draft' ? '–' : fmt.money(l.unitCost)}
                    </td>
                    {r.status === 'draft' && (
                      <td className="py-1 text-right">
                        <DocumentLotsButton
                          docType="goods_receipt"
                          docId={r.id}
                          lineId={l.id}
                          itemId={l.itemId}
                          warehouseId={r.warehouseId}
                          qty={l.qty}
                          direction="in"
                          lots={storedLots.byLine[l.id] ?? []}
                          autoOpen={lotRequired.lineId === l.id}
                          onLots={() => {
                            lotRequired.handled()
                            storedLots.reload()
                          }}
                        />
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="flex flex-wrap gap-2">
              {r.status === 'draft' && (
                <Button
                  type="button"
                  size="sm"
                  onClick={async () => {
                    const res = await window.api.call('receipts:receive', { id: r.id })
                    setPostFail(res.ok ? null : (res.message ?? null))
                    void props.run(Promise.resolve(res))
                  }}
                  data-testid="receipt-receive"
                >
                  <PackageCheck className="h-4 w-4" />
                  {t('commerce.gr.receive')}
                </Button>
              )}
              {r.status === 'received' && (
                <Button
                  type="button"
                  size="sm"
                  data-testid="receipt-bill"
                  onClick={async () => {
                    const res = await window.api.call('receipts:bill', { id: r.id })
                    if ((await run(Promise.resolve(res))) && res.ok) props.onOpenBill?.(res.billId)
                  }}
                >
                  <FileText className="h-4 w-4" />
                  {t('commerce.gr.makeBill')}
                </Button>
              )}
              {r.status === 'received' && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => props.onAddLandedCost?.(r.id)}
                  data-testid="receipt-add-landed-cost"
                >
                  <Truck className="h-4 w-4" />
                  {t('landed.add')}
                </Button>
              )}
              {r.status === 'billed' && r.billId && props.onOpenBill && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => props.onOpenBill?.(r.billId as string)}
                >
                  <FileText className="h-4 w-4" />
                  {t('commerce.gr.openBill')}
                </Button>
              )}
              {r.status === 'received' && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={async () => {
                    if (await askVoid(r.documentNumber ?? '', t('commerce.gr.voidConfirm'))) {
                      void run(window.api.call('receipts:void', { id: r.id }))
                    }
                  }}
                >
                  <Undo2 className="h-4 w-4" />
                  {t('commerce.gr.void')}
                </Button>
              )}
              {r.status === 'draft' && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={async () => {
                    if (!(await askDelete(r.documentNumber ?? ''))) return
                    await run(window.api.call('receipts:delete', { id: r.id }))
                  }}
                >
                  <Trash2 className="h-4 w-4" />
                  {t('commerce.delete')}
                </Button>
              )}
            </div>
          </td>
        </tr>
      )}
    </>
  )
}

function CreateReceiptDialog(props: {
  orders: readonly PurchaseOrder[]
  onClose: () => void
  onCreated: (id: string) => void | Promise<void>
}) {
  const t = useT()
  const f = useFormatters()
  const act = useAct()
  const { warehouses, defaultId } = useWarehouses()
  const [orders, setOrders] = useState<readonly PurchaseOrder[]>(props.orders)
  useEffect(() => {
    void window.api
      .listPurchaseOrders({})
      .then((r) => setOrders(r.purchaseOrders))
      .catch(() => undefined)
  }, [])
  const open = orders.filter((o) => o.status === 'sent' || o.status === 'confirmed')
  const [orderId, setOrderId] = useState('')
  const [date, setDate] = useState(todayInput())
  const [warehouseId, setWarehouseId] = useState('')
  const [supplierRef, setSupplierRef] = useState('')
  const [note, setNote] = useState('')
  const [lines, setLines] = useState<Array<{ info: OpenOrderLineInfo; qty: string }>>([])
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!orderId) {
      setLines([])
      return
    }
    void (async () => {
      const res = await act(window.api.call('receipts:openLines', { purchaseOrderId: orderId }))
      if (res) {
        setLines(
          res.lines.map((l) => ({
            info: l,
            qty: Number(l.remaining) > 0 ? String(Number(l.remaining)) : '0',
          }))
        )
      }
    })()
  }, [orderId, act])

  const save = async () => {
    setBusy(true)
    const res = await act(
      window.api.call('receipts:create', {
        purchaseOrderId: orderId,
        warehouseId: warehouseId || defaultId || null,
        issuedAtUtc: toEpoch(date),
        supplierRef: supplierRef || null,
        note: note || null,
        lines: lines
          .filter((l) => Number(l.qty) > 0)
          .map((l) => ({ orderLineId: l.info.orderLineId, qty: l.qty })),
      })
    )
    setBusy(false)
    if (res) await props.onCreated(res.receipt.id)
  }

  return (
    <Dialog open onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="max-w-3xl" data-testid="receipt-dialog">
        <DialogHeader>
          <DialogTitle>{t('commerce.gr.new')}</DialogTitle>
          <DialogDescription>{t('commerce.gr.newDesc')}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('commerce.gr.order')} required>
            <Combobox
              options={open.map((o) => ({
                value: o.id,
                label: o.documentNumber ?? o.id,
                description: o.supplierName ?? undefined,
              }))}
              value={orderId}
              onChange={setOrderId}
            />
          </Field>
          <Field label={t('commerce.gr.supplierRef')} hint={t('commerce.gr.supplierRefHint')}>
            <Input value={supplierRef} onChange={(e) => setSupplierRef(e.target.value)} />
          </Field>
          <Field label={t('commerce.date')}>
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label={t('commerce.warehouse')}>
            <Select value={warehouseId || defaultId} onValueChange={setWarehouseId}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {warehouses.map((w) => (
                  <SelectItem key={w.id} value={w.id}>
                    {w.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </div>
        {lines.length > 0 && (
          <div className="max-h-64 overflow-auto rounded-md border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
                <tr>
                  <th className="px-2 py-1.5">{t('commerce.item')}</th>
                  <th className="px-2 py-1.5 text-right">{t('commerce.do.ordered')}</th>
                  <th className="px-2 py-1.5 text-right">{t('commerce.gr.received')}</th>
                  <th className="w-32 px-2 py-1.5 text-right">{t('commerce.gr.receiveNow')}</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((l, i) => (
                  <tr key={l.info.orderLineId} className="border-t">
                    <td className="px-2 py-1">
                      <span className="font-mono text-xs text-muted-foreground">{l.info.sku}</span>{' '}
                      {l.info.name}
                    </td>
                    <td className="px-2 py-1 text-right tabular-nums">{f.qty(l.info.ordered)}</td>
                    <td className="px-2 py-1 text-right tabular-nums">{f.qty(l.info.done)}</td>
                    <td className="px-2 py-1">
                      <Input
                        aria-label={`${t('commerce.gr.receiveNow')}: ${l.info.name}`}
                        className="text-right"
                        inputMode="decimal"
                        value={l.qty}
                        onChange={(e) =>
                          setLines((ls) =>
                            ls.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x))
                          )
                        }
                        data-testid={`receipt-qty-${i}`}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <Field label={t('commerce.note')}>
          <Input value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={props.onClose}>
            {t('commerce.cancel')}
          </Button>
          <Button
            type="button"
            disabled={!orderId || !lines.some((l) => Number(l.qty) > 0) || busy}
            onClick={() => void save()}
            data-testid="receipt-save"
          >
            {t('commerce.saveDraft')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
