/**
 * Surat jalan (delivery notes): ship part or all of a confirmed sales
 * order, or goods for a customer without an order. Shipping takes the
 * goods out of stock; "Buat faktur" then makes the invoice of exactly
 * what was shipped.
 */

import {
  DocumentLotsButton,
  useDocumentLots,
  useLotRequiredLine,
} from '@renderer/components/documents/LotsDialog'
import { EmailButton } from '@renderer/components/mail/EmailButton'
import { MailLogList } from '@renderer/components/mail/MailLogList'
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
import { esc, StatusPill, todayInput, toEpoch, useAct } from '@renderer/pages/commerce/kit'
import { useWarehouses } from '@renderer/pages/inventory/inventoryShared'
import { printReport } from '@renderer/pages/masters/reportExport'
import { Field } from '@renderer/pages/shared/Field'
import type { Customer, InventoryItem, SalesOrder } from '@shared/ipc'
import type { DeliveryInfo, OpenOrderLineInfo } from '@shared/ipc-modules/fulfilment'
import { FileText, Plus, Printer, Trash2, Truck, Undo2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'

export function DeliveryTab(props: {
  customers: readonly Customer[]
  items: readonly InventoryItem[]
  orders: readonly SalesOrder[]
  /** Opens a new surat jalan for this order when set. */
  initialOrderId?: string | undefined
  onOpenInvoice?: ((id: string) => void) | undefined
  onChanged?: (() => void) | undefined
}) {
  const t = useT()
  const f = useFormatters()
  const act = useAct()
  // Localized warehouse names ("Gudang Utama" for the main warehouse).
  const whName = new Map(useWarehouses().warehouses.map((w) => [w.id, w.name]))
  const [rows, setRows] = useState<DeliveryInfo[]>([])
  const [status, setStatus] = useState<string>('all')
  const [openId, setOpenId] = useState<string | null>(null)
  const [creating, setCreating] = useState(props.initialOrderId !== undefined)

  const load = useCallback(async () => {
    const res = await act(window.api.call('delivery:list', {}))
    if (res) setRows(res.deliveries)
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

  const shown = rows.filter((r) => status === 'all' || r.status === status)

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="delivery-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="max-w-2xl text-sm text-muted-foreground">{t('commerce.do.intro')}</p>
        <div className="flex items-center gap-2">
          <Select value={status} onValueChange={setStatus}>
            <SelectTrigger aria-label={t('commerce.status')} className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('commerce.allStatuses')}</SelectItem>
              {(['draft', 'shipped', 'invoiced', 'void'] as const).map((s) => (
                <SelectItem key={s} value={s}>
                  {t(`commerce.status.${s}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button type="button" onClick={() => setCreating(true)} data-testid="delivery-new">
            <Plus className="h-4 w-4" />
            {t('commerce.do.new')}
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-muted/60 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2">{t('commerce.number')}</th>
              <th className="px-3 py-2">{t('commerce.date')}</th>
              <th className="px-3 py-2">{t('commerce.customer')}</th>
              <th className="px-3 py-2">{t('commerce.do.order')}</th>
              <th className="px-3 py-2 text-right">{t('commerce.qty')}</th>
              <th className="px-3 py-2">{t('commerce.status')}</th>
              <th className="px-3 py-2">{t('commerce.do.invoice')}</th>
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 && (
              <tr>
                <td colSpan={7} className="px-3 py-10 text-center text-muted-foreground">
                  {t('commerce.do.empty')}
                </td>
              </tr>
            )}
            {shown.map((d) => (
              <DeliveryRow
                key={d.id}
                warehouseName={whName.get(d.warehouseId) ?? d.warehouseName}
                d={d}
                open={openId === d.id}
                onToggle={() => setOpenId(openId === d.id ? null : d.id)}
                run={run}
                onOpenInvoice={props.onOpenInvoice}
                customerEmail={props.customers.find((c) => c.id === d.customerId)?.email}
                fmtDate={f.date}
                fmtQty={f.qty}
              />
            ))}
          </tbody>
        </table>
      </div>

      {creating && (
        <CreateDeliveryDialog
          customers={props.customers}
          items={props.items}
          orders={props.orders}
          initialOrderId={props.initialOrderId}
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

function DeliveryRow(props: {
  warehouseName: string | null
  d: DeliveryInfo
  open: boolean
  onToggle: () => void
  run: (p: Promise<{ ok: true } | { ok: false; message: string }>) => Promise<boolean>
  onOpenInvoice?: ((id: string) => void) | undefined
  customerEmail: string | null | undefined
  fmtDate: (v: number) => string
  fmtQty: (v: string) => string
}) {
  const t = useT()
  const { d, run } = props
  // A draft's lines can carry lots (D7); a shipped one is fixed.
  const storedLots = useDocumentLots(
    'delivery_order',
    props.open && d.status === 'draft' ? d.id : null
  )
  const [postFail, setPostFail] = useState<string | null>(null)
  const lotRequired = useLotRequiredLine(
    d.lines.map((l) => ({
      lineId: l.id,
      itemId: l.itemId,
      label: `${l.sku} · ${l.name}`,
      qty: l.qty,
    })),
    postFail
  )
  const getHtml = () => deliveryHtml(d, t, props.fmtDate, props.fmtQty)
  const print = async () =>
    printReport(await getHtml(), `${t('commerce.do.printTitle')} ${d.documentNumber ?? ''}`)
  return (
    <>
      <tr
        className="cursor-pointer border-t hover:bg-muted/40"
        onClick={props.onToggle}
        data-testid={`delivery-row-${d.documentNumber}`}
      >
        <td className="px-3 py-2 font-mono text-xs">{d.documentNumber}</td>
        <td className="px-3 py-2">{props.fmtDate(d.issuedAtUtc)}</td>
        <td className="px-3 py-2">{d.customerName}</td>
        <td className="px-3 py-2 font-mono text-xs">{d.salesOrderNumber ?? '–'}</td>
        <td className="px-3 py-2 text-right tabular-nums">{props.fmtQty(d.totalQty)}</td>
        <td className="px-3 py-2">
          <StatusPill status={d.status} />
        </td>
        <td className="px-3 py-2 font-mono text-xs">{d.invoiceNumber ?? '–'}</td>
      </tr>
      {props.open && (
        <tr className="border-t bg-muted/20">
          <td colSpan={7} className="space-y-3 px-4 py-3">
            <div className="grid gap-x-6 gap-y-1 text-xs text-muted-foreground sm:grid-cols-3">
              <span>
                {t('commerce.warehouse')}: {props.warehouseName ?? '–'}
              </span>
              <span>
                {t('commerce.do.driver')}: {d.driver ?? '–'} · {d.vehicle ?? '–'}
              </span>
              <span>
                {t('commerce.do.shipTo')}: {d.shipTo ?? d.customerAddress ?? '–'}
              </span>
            </div>
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr>
                  <th className="py-1 pr-3">{t('commerce.item')}</th>
                  <th className="px-3 py-1 text-right">{t('commerce.qty')}</th>
                  <th className="px-3 py-1">{t('commerce.uom')}</th>
                  {d.status === 'draft' && <th className="py-1" />}
                </tr>
              </thead>
              <tbody>
                {d.lines.map((l) => (
                  <tr key={l.id} className="border-t">
                    <td className="py-1">
                      <span className="font-mono text-xs text-muted-foreground">{l.sku}</span>{' '}
                      {l.name}
                    </td>
                    <td className="px-3 py-1 text-right tabular-nums">{props.fmtQty(l.qty)}</td>
                    <td className="px-3 py-1">{l.uom}</td>
                    {d.status === 'draft' && (
                      <td className="py-1 text-right">
                        <DocumentLotsButton
                          docType="delivery_order"
                          docId={d.id}
                          lineId={l.id}
                          itemId={l.itemId}
                          warehouseId={d.warehouseId}
                          qty={l.qty}
                          direction="out"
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
              {d.status === 'draft' && (
                <Button
                  type="button"
                  size="sm"
                  onClick={async () => {
                    const res = await window.api.call('delivery:ship', { id: d.id })
                    setPostFail(res.ok ? null : (res.message ?? null))
                    void props.run(Promise.resolve(res))
                  }}
                  data-testid="delivery-ship"
                >
                  <Truck className="h-4 w-4" />
                  {t('commerce.do.ship')}
                </Button>
              )}
              {d.status === 'shipped' && (
                <Button
                  type="button"
                  size="sm"
                  data-testid="delivery-invoice"
                  onClick={async () => {
                    const res = await window.api.call('delivery:invoice', { id: d.id })
                    if (await run(Promise.resolve(res))) {
                      if (res.ok) props.onOpenInvoice?.(res.invoiceId)
                    }
                  }}
                >
                  <FileText className="h-4 w-4" />
                  {t('commerce.do.makeInvoice')}
                </Button>
              )}
              {d.status === 'invoiced' && d.invoiceId && props.onOpenInvoice && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => props.onOpenInvoice?.(d.invoiceId as string)}
                >
                  <FileText className="h-4 w-4" />
                  {t('commerce.do.openInvoice')}
                </Button>
              )}
              {d.status !== 'void' && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void print()}
                  data-testid="delivery-print"
                >
                  <Printer className="h-4 w-4" />
                  {t('commerce.print')}
                </Button>
              )}
              {d.status !== 'void' && (
                <EmailButton
                  target={{
                    documentType: 'delivery_order',
                    documentId: d.id,
                    documentNumber: d.documentNumber ?? d.id,
                    defaultTo: props.customerEmail,
                  }}
                  getHtml={getHtml}
                />
              )}
              {d.status === 'shipped' && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={async () => {
                    if (await askVoid(d.documentNumber ?? '', t('commerce.do.voidConfirm'))) {
                      void run(window.api.call('delivery:void', { id: d.id }))
                    }
                  }}
                >
                  <Undo2 className="h-4 w-4" />
                  {t('commerce.do.void')}
                </Button>
              )}
              {d.status === 'draft' && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={async () => {
                    if (!(await askDelete(d.documentNumber ?? ''))) return
                    await run(window.api.call('delivery:delete', { id: d.id }))
                  }}
                >
                  <Trash2 className="h-4 w-4" />
                  {t('commerce.delete')}
                </Button>
              )}
            </div>
            <div>
              <MailLogList documentType="delivery_order" documentId={d.id} />
            </div>
          </td>
        </tr>
      )}
    </>
  )
}

/** The printable delivery note (printed and emailed). */
async function deliveryHtml(
  d: DeliveryInfo,
  t: (k: string, v?: Record<string, string | number>) => string,
  fmtDate: (v: number) => string,
  fmtQty: (v: string) => string
): Promise<string> {
  let company = { name: '', address: '', phone: '' }
  try {
    const res = await window.api.getCompanyProfile({})
    company = res.profile
  } catch {
    // Print without the letterhead.
  }
  const lines = d.lines
    .map(
      (l, i) =>
        `<tr><td>${i + 1}</td><td>${esc(l.sku)}</td><td>${esc(l.name)}</td><td class="num">${esc(fmtQty(l.qty))}</td><td>${esc(l.uom)}</td></tr>`
    )
    .join('')
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    body{font-family:Arial,sans-serif;font-size:12px;color:#111;margin:24px}
    h1{font-size:20px;letter-spacing:2px;margin:0}
    .head{display:flex;justify-content:space-between;border-bottom:2px solid #111;padding-bottom:8px;margin-bottom:12px}
    .meta{display:grid;grid-template-columns:1fr 1fr;gap:4px 24px;margin-bottom:12px}
    table{width:100%;border-collapse:collapse}th,td{border:1px solid #999;padding:5px 6px;text-align:left}
    th{background:#eee}.num{text-align:right}
    .sign{display:grid;grid-template-columns:repeat(3,1fr);gap:24px;margin-top:48px;text-align:center}
    .sign div{padding-top:56px;border-bottom:1px solid #111}
  </style></head><body>
  <div class="head"><div><strong>${esc(company.name)}</strong><br>${esc(company.address)}<br>${esc(company.phone)}</div>
  <div style="text-align:right"><h1>${esc(t('commerce.do.printTitle'))}</h1>${esc(d.documentNumber)}<br>${esc(fmtDate(d.issuedAtUtc))}</div></div>
  <div class="meta">
    <div><strong>${esc(t('commerce.do.to'))}</strong><br>${esc(d.customerName)}<br>${esc(d.shipTo ?? d.customerAddress ?? '')}</div>
    <div>${esc(t('commerce.do.order'))}: ${esc(d.salesOrderNumber ?? '–')}<br>${esc(t('commerce.do.driver'))}: ${esc(d.driver ?? '')}<br>${esc(t('commerce.do.vehicle'))}: ${esc(d.vehicle ?? '')}</div>
  </div>
  <table><thead><tr><th>No</th><th>${esc(t('commerce.sku'))}</th><th>${esc(t('commerce.item'))}</th><th class="num">${esc(t('commerce.qty'))}</th><th>${esc(t('commerce.uom'))}</th></tr></thead>
  <tbody>${lines}</tbody></table>
  ${d.note ? `<p>${esc(t('commerce.note'))}: ${esc(d.note)}</p>` : ''}
  <div class="sign"><div>${esc(t('commerce.do.signSender'))}</div><div>${esc(t('commerce.do.signDriver'))}</div><div>${esc(t('commerce.do.signReceiver'))}</div></div>
  </body></html>`
}

interface DraftLine {
  key: string
  itemId: string
  qty: string
  orderLineId: string | null
  info?: OpenOrderLineInfo
}

function CreateDeliveryDialog(props: {
  customers: readonly Customer[]
  items: readonly InventoryItem[]
  orders: readonly SalesOrder[]
  initialOrderId?: string | undefined
  onClose: () => void
  onCreated: (id: string) => void | Promise<void>
}) {
  const t = useT()
  const f = useFormatters()
  const act = useAct()
  const { warehouses, defaultId } = useWarehouses()
  // Fresh orders: one confirmed a moment ago must be pickable.
  const [orders, setOrders] = useState<readonly SalesOrder[]>(props.orders)
  useEffect(() => {
    void window.api
      .listOrders({})
      .then((r) => setOrders(r.orders))
      .catch(() => undefined)
  }, [])
  const confirmed = orders.filter((o) => o.status === 'confirmed')
  const [orderId, setOrderId] = useState(props.initialOrderId ?? '')
  const [customerId, setCustomerId] = useState('')
  const [date, setDate] = useState(todayInput())
  const [warehouseId, setWarehouseId] = useState('')
  const [shipTo, setShipTo] = useState('')
  const [driver, setDriver] = useState('')
  const [vehicle, setVehicle] = useState('')
  const [note, setNote] = useState('')
  const [lines, setLines] = useState<DraftLine[]>([])
  const [busy, setBusy] = useState(false)
  const stockItems = props.items.filter((i) => i.itemType !== 'service' && i.isActive)

  useEffect(() => {
    if (!orderId) return
    const order = orders.find((o) => o.id === orderId)
    if (order) setCustomerId(order.customerId)
    void (async () => {
      const res = await act(window.api.call('delivery:openLines', { salesOrderId: orderId }))
      if (!res) return
      setLines(
        res.lines.map((l) => ({
          key: l.orderLineId,
          itemId: l.itemId,
          qty: Number(l.remaining) > 0 ? String(Number(l.remaining)) : '0',
          orderLineId: l.orderLineId,
          info: l,
        }))
      )
    })()
  }, [orderId, orders, act])

  useEffect(() => {
    const c = props.customers.find((x) => x.id === customerId)
    if (c?.address) setShipTo((prev) => prev || (c.address ?? ''))
  }, [customerId, props.customers])

  const save = async () => {
    const send = lines.filter((l) => l.itemId && Number(l.qty) > 0)
    setBusy(true)
    const res = await act(
      window.api.call('delivery:create', {
        customerId,
        salesOrderId: orderId || null,
        warehouseId: warehouseId || defaultId || null,
        issuedAtUtc: toEpoch(date),
        shipTo: shipTo || null,
        driver: driver || null,
        vehicle: vehicle || null,
        note: note || null,
        lines: send.map((l) => ({ itemId: l.itemId, qty: l.qty, orderLineId: l.orderLineId })),
      })
    )
    setBusy(false)
    if (res) await props.onCreated(res.delivery.id)
  }

  const canSave = customerId !== '' && lines.some((l) => l.itemId && Number(l.qty) > 0) && !busy

  return (
    <Dialog open onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="max-w-3xl" data-testid="delivery-dialog">
        <DialogHeader>
          <DialogTitle>{t('commerce.do.new')}</DialogTitle>
          <DialogDescription>{t('commerce.do.newDesc')}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('commerce.do.fromOrder')}>
            <Combobox
              options={confirmed.map((o) => ({
                value: o.id,
                label: o.documentNumber ?? o.id,
                description: o.customerName ?? undefined,
              }))}
              value={orderId}
              onChange={(v) => {
                setOrderId(v)
                setLines([])
                if (!v) setCustomerId('')
              }}
              placeholder={t('commerce.do.noOrder')}
              clearable
            />
          </Field>
          <Field label={t('commerce.customer')} required>
            <Combobox
              options={props.customers.map((c) => ({
                value: c.id,
                label: c.name,
                description: c.code ?? undefined,
              }))}
              value={customerId}
              onChange={setCustomerId}
              disabled={orderId !== ''}
            />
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
          <Field label={t('commerce.do.shipTo')} className="sm:col-span-2">
            <Input value={shipTo} onChange={(e) => setShipTo(e.target.value)} />
          </Field>
          <Field label={t('commerce.do.driver')}>
            <Input value={driver} onChange={(e) => setDriver(e.target.value)} />
          </Field>
          <Field label={t('commerce.do.vehicle')}>
            <Input
              value={vehicle}
              onChange={(e) => setVehicle(e.target.value)}
              placeholder="B 1234 XYZ"
            />
          </Field>
        </div>

        <div className="max-h-64 overflow-auto rounded-md border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-2 py-1.5">{t('commerce.item')}</th>
                {orderId && <th className="px-2 py-1.5 text-right">{t('commerce.do.ordered')}</th>}
                {orderId && <th className="px-2 py-1.5 text-right">{t('commerce.do.shipped')}</th>}
                <th className="w-32 px-2 py-1.5 text-right">{t('commerce.do.shipNow')}</th>
                {!orderId && <th className="w-10" />}
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={l.key} className="border-t">
                  <td className="px-2 py-1">
                    {l.info ? (
                      <span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {l.info.sku}
                        </span>{' '}
                        {l.info.name}
                      </span>
                    ) : (
                      <Combobox
                        aria-label={`${t('commerce.item')} ${i + 1}`}
                        options={stockItems.map((it) => ({
                          value: it.id,
                          label: it.name,
                          description: it.sku,
                        }))}
                        value={l.itemId}
                        onChange={(v) =>
                          setLines((ls) => ls.map((x, j) => (j === i ? { ...x, itemId: v } : x)))
                        }
                      />
                    )}
                  </td>
                  {l.info && (
                    <td className="px-2 py-1 text-right tabular-nums">{f.qty(l.info.ordered)}</td>
                  )}
                  {l.info && (
                    <td className="px-2 py-1 text-right tabular-nums">{f.qty(l.info.done)}</td>
                  )}
                  <td className="px-2 py-1">
                    <Input
                      aria-label={`${t('commerce.do.shipNow')} ${i + 1}`}
                      className="text-right"
                      inputMode="decimal"
                      value={l.qty}
                      onChange={(e) =>
                        setLines((ls) =>
                          ls.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x))
                        )
                      }
                      data-testid={`delivery-qty-${i}`}
                    />
                  </td>
                  {!orderId && (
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
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          {!orderId && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="m-1"
              onClick={() =>
                setLines((ls) => [
                  ...ls,
                  { key: `n${Date.now()}`, itemId: '', qty: '1', orderLineId: null },
                ])
              }
            >
              <Plus className="h-4 w-4" />
              {t('commerce.addLine')}
            </Button>
          )}
        </div>
        <Field label={t('commerce.note')}>
          <Input value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={props.onClose}>
            {t('commerce.cancel')}
          </Button>
          <Button
            type="button"
            disabled={!canSave}
            onClick={() => void save()}
            data-testid="delivery-save"
          >
            {t('commerce.saveDraft')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
