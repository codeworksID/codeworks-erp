/**
 * Retail POS (module `pos`): the till.
 *
 * Scan a barcode / SKU or type a name, build the cart, take payment
 * (cash with change, or part card / QRIS / transfer), print the receipt.
 * Every sale is a posted, paid invoice (see `src/main/pos/service.ts`).
 * A shift must be open; closing it counts the drawer.
 */

import { useOptionalAuth } from '@renderer/auth/AuthContext'
import {
  itemTracking,
  LotPickerDialog,
  type LotsEntry,
} from '@renderer/components/documents/LotsDialog'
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
import { printDocumentHtml } from '@renderer/lib/documentTemplateEngine'
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { useSalesTaxRates } from '@renderer/lib/salesTaxRates'
import { cn } from '@renderer/lib/utils'
import { Field } from '@renderer/pages/shared/Field'
import { taxLabel, useRegion } from '@renderer/state/Region'
import type { PosItemInfo, PosShiftInfo } from '@shared/ipc-modules/pos'
import type { ItemSettings } from '@shared/ipc-modules/stock'
import Decimal from 'decimal.js'
import { Boxes, Minus, Plus, Printer, ScanLine, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { receiptHtml } from './receipt'
import { ScannerStatus } from './ScannerStatus'
import { type Scanner, useScanDetector, useScanner } from './useScanner'

type TaxRate = string
type OtherMethod = 'card' | 'qris' | 'transfer'

interface CartLine {
  item: PosItemInfo
  qty: number
  price: string
  /**
   * Stock tracking (D1): undefined until the item's settings are known. A
   * serial line carries the serials the cashier picked; a batch line keeps
   * nothing because FEFO chooses its lots when the invoice posts.
   */
  tracking?: ItemSettings['tracking'] | undefined
  lots?: LotsEntry[] | undefined
}

interface DoneSale {
  documentNumber: string
  total: string
  cashPaid: string
  otherPaid: string
  otherMethod: OtherMethod | null
  change: string
  lines: CartLine[]
  taxRate: TaxRate
  at: Date
}

/** Line total and tax the way the invoice computes them (rounded per line). */
function totals(lines: CartLine[], rate: TaxRate) {
  let subtotal = new Decimal(0)
  let tax = new Decimal(0)
  for (const l of lines) {
    const amount = new Decimal(l.price || '0').mul(l.qty)
    subtotal = subtotal.plus(amount)
    tax = tax.plus(amount.mul(rate).div(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP))
  }
  return { subtotal, tax, total: subtotal.plus(tax) }
}

const findItems = (query: string) => window.api.call('pos:findItems', { query })

export function PosPage() {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast
  const auth = useOptionalAuth()
  const isAdmin = auth ? auth.user?.role === 'admin' : true
  const [shift, setShift] = useState<PosShiftInfo | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [taxRate, setTaxRate] = useState<TaxRate>('0')
  const tax = useSalesTaxRates()
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<PosItemInfo[]>([])
  const [cart, setCart] = useState<CartLine[]>([])
  const [paying, setPaying] = useState(false)
  const [done, setDone] = useState<DoneSale | null>(null)
  const [closing, setClosing] = useState(false)
  // The warehouse the till issues from; `pos:sell` resolves the same one.
  const [warehouseId, setWarehouseId] = useState('')
  // A serial item being added: its serial picker opens instead of a blind +1.
  const [serialPick, setSerialPick] = useState<{ item: PosItemInfo; qty: number } | null>(null)
  const scanRef = useRef<HTMLInputElement>(null)
  const scanner = useScanner()
  const onScanKey = useScanDetector(scanner.markScan)

  const fail = useCallback(
    (message: string) =>
      toast?.({ title: t('pos.failed'), description: message, variant: 'destructive' }),
    [t, toast]
  )

  const loadShift = useCallback(async () => {
    const res = await window.api.call('pos:currentShift', {})
    if (res.ok) setShift(res.shift)
    setLoaded(true)
  }, [])

  useEffect(() => {
    void loadShift()
    void window.api
      .getSettings({})
      .then((s) => {
        const v = s.settings.find((x) => x.key === 'pos.tax_rate')?.value
        if (v && Number(v) >= 0) setTaxRate(String(Number(v)))
      })
      .catch(() => {})
    void window.api
      .getDefaultWarehouse({})
      .then((res) => setWarehouseId(res.warehouse.id))
      .catch(() => undefined)
  }, [loadShift])

  const add = useCallback((item: PosItemInfo) => {
    setQuery('')
    setResults([])
    scanRef.current?.focus()
    // A serial item needs its serials chosen at the till; a batch item
    // takes whatever FEFO gives it when the invoice posts.
    void itemTracking(item.id).then((tracking) => {
      if (tracking === 'serial') {
        setSerialPick((prev) => ({
          item,
          qty: prev?.item.id === item.id ? prev.qty + 1 : 1,
        }))
        return
      }
      const lineTracking = tracking === 'batch' ? 'batch' : undefined
      setCart((c) => {
        const i = c.findIndex((l) => l.item.id === item.id)
        if (i < 0) return [...c, { item, qty: 1, price: item.sellPrice, tracking: lineTracking }]
        return c.map((l, j) => (j === i ? { ...l, qty: l.qty + 1, tracking: lineTracking } : l))
      })
    })
  }, [])

  /** Replace a cart line's serial pick: one serial = one unit. */
  const commitSerials = useCallback((item: PosItemInfo, lots: LotsEntry[]) => {
    setCart((c) => {
      const i = c.findIndex((l) => l.item.id === item.id)
      if (i < 0) {
        return [...c, { item, qty: lots.length, price: item.sellPrice, tracking: 'serial', lots }]
      }
      return c.map((l, j) =>
        j === i ? { ...l, qty: lots.length, tracking: 'serial' as const, lots } : l
      )
    })
    setSerialPick(null)
  }, [])

  async function search(scan: boolean) {
    const q = query.trim()
    if (!q) return
    // Selected at once, so the next scan replaces this code, found or not.
    scanRef.current?.focus()
    scanRef.current?.select()
    let res: Awaited<ReturnType<typeof findItems>>
    try {
      res = await findItems(q)
    } catch (err) {
      fail(plainError(err))
      return
    }
    if (!res.ok) {
      fail(plainError(res))
      return
    }
    // A scan (Enter) with exactly one hit goes straight into the cart.
    if (scan && res.items.length === 1 && res.items[0]) add(res.items[0])
    else setResults(res.items)
    if (res.items.length === 0) toast?.({ title: t('pos.notFound', { query: q }) })
  }

  const sum = useMemo(() => totals(cart, taxRate), [cart, taxRate])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F9' && cart.length > 0 && shift && !paying) {
        e.preventDefault()
        setPaying(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [cart.length, shift, paying])

  async function saveTaxRate(v: TaxRate) {
    setTaxRate(v)
    const res = await window.api.setSetting({ key: 'pos.tax_rate', value: v })
    if (!res.ok) fail(plainError(res))
  }

  if (!loaded) return <div className="p-6" />

  if (!shift) {
    return <OpenShift scanner={scanner} onOpened={(s) => setShift(s)} onError={fail} />
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-4" data-testid="pos-page">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t('nav.pos')}</h1>
          <p className="text-sm text-muted-foreground" data-testid="pos-shift">
            {t('pos.shiftLine', {
              number: shift.number,
              count: shift.salesCount,
              total: f.amount(shift.salesTotal),
            })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ScannerStatus scanner={scanner} onClosed={() => scanRef.current?.focus()} />
          <Select
            value={taxRate}
            onValueChange={(v) => void saveTaxRate(v as TaxRate)}
            disabled={!isAdmin}
          >
            <SelectTrigger aria-label={tax.label} className="w-40" data-testid="pos-tax">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="0">{t('pos.tax.none')}</SelectItem>
              {[...new Set([...tax.rates, ...(taxRate === '0' ? [] : [taxRate])])].map((r) => (
                <SelectItem key={r} value={r}>
                  {tax.label} {r}%
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button variant="outline" onClick={() => setClosing(true)} data-testid="pos-close-shift">
            {t('pos.closeShift')}
          </Button>
        </div>
      </header>

      <div className="grid min-h-0 flex-1 gap-4 lg:grid-cols-[1fr_420px]">
        <section className="flex min-h-0 flex-col gap-2">
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              void search(true)
            }}
          >
            <div className="relative flex-1">
              <ScanLine className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label={t('pos.scanPlaceholder')}
                ref={scanRef}
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={onScanKey}
                placeholder={t('pos.scanPlaceholder')}
                className="h-11 pl-9 text-base"
                data-testid="pos-scan"
              />
            </div>
            <Button
              type="button"
              variant="outline"
              className="h-11"
              onClick={() => void search(false)}
            >
              {t('pos.search')}
            </Button>
          </form>
          <ul
            className="min-h-0 flex-1 divide-y overflow-y-auto rounded-md border"
            data-testid="pos-results"
          >
            {results.map((it) => (
              <li key={it.id}>
                <button
                  type="button"
                  className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left hover:bg-muted/50"
                  onClick={() => add(it)}
                  data-testid={`pos-result-${it.sku}`}
                >
                  <span>
                    <span className="font-medium">{it.name}</span>
                    <span className="ml-2 font-mono text-xs text-muted-foreground">{it.sku}</span>
                  </span>
                  <span className="text-right">
                    <span className="tabular-nums">{f.amount(it.sellPrice)}</span>
                    {it.onHand !== null && (
                      <span className="block text-xs text-muted-foreground">
                        {t('pos.onHand', { qty: f.qty(it.onHand) })}
                      </span>
                    )}
                  </span>
                </button>
              </li>
            ))}
            {results.length === 0 && (
              <li className="p-4 text-sm text-muted-foreground">{t('pos.scanHint')}</li>
            )}
          </ul>
        </section>

        <section className="flex min-h-0 flex-col rounded-md border">
          <ul className="min-h-0 flex-1 divide-y overflow-y-auto" data-testid="pos-cart">
            {cart.length === 0 && (
              <li className="p-4 text-sm text-muted-foreground">{t('pos.cartEmpty')}</li>
            )}
            {cart.map((l, i) => (
              <li key={l.item.id} className="flex items-center gap-2 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{l.item.name}</div>
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    <MoneyInput
                      value={l.price}
                      currency="base"
                      hideCurrency
                      onChange={(v) =>
                        setCart((c) => c.map((x, j) => (j === i ? { ...x, price: v || '0' } : x)))
                      }
                      className="h-8 w-36"
                      aria-label={t('pos.price')}
                    />
                    {l.tracking === 'serial' && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-8 gap-1.5"
                        onClick={() => setSerialPick({ item: l.item, qty: l.qty })}
                        data-testid={`pos-serials-${l.item.sku}`}
                      >
                        <Boxes className="h-4 w-4" />
                        {t('lotsdoc.pos.serials', { count: l.lots?.length ?? 0 })}
                      </Button>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <Button
                    size="icon"
                    variant="outline"
                    className="size-8"
                    aria-label={t('pos.less')}
                    onClick={() =>
                      setCart((c) =>
                        c.flatMap((x, j) =>
                          j !== i
                            ? [x]
                            : x.qty > 1
                              ? [
                                  {
                                    ...x,
                                    qty: x.qty - 1,
                                    // A serial line's count is its picked serials.
                                    ...(x.lots ? { lots: x.lots.slice(0, x.qty - 1) } : {}),
                                  },
                                ]
                              : []
                        )
                      )
                    }
                  >
                    <Minus className="size-4" />
                  </Button>
                  <span
                    className="w-8 text-center tabular-nums"
                    data-testid={`pos-qty-${l.item.sku}`}
                  >
                    {l.qty}
                  </span>
                  <Button
                    size="icon"
                    variant="outline"
                    className="size-8"
                    aria-label={t('pos.more')}
                    onClick={() => {
                      if (l.tracking === 'serial') {
                        // Serials are picked, never typed: one more unit
                        // re-opens the picker for the whole line.
                        setSerialPick({ item: l.item, qty: l.qty + 1 })
                        return
                      }
                      setCart((c) => c.map((x, j) => (j === i ? { ...x, qty: x.qty + 1 } : x)))
                    }}
                  >
                    <Plus className="size-4" />
                  </Button>
                </div>
                <div className="w-24 text-right tabular-nums">
                  {f.amount(new Decimal(l.price || '0').mul(l.qty).toFixed(2))}
                </div>
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-8"
                  aria-label={t('pos.remove')}
                  onClick={() => setCart((c) => c.filter((_, j) => j !== i))}
                >
                  <Trash2 className="size-4" />
                </Button>
              </li>
            ))}
          </ul>
          <div className="space-y-1 border-t p-3 text-sm">
            {taxRate !== '0' && (
              <>
                <div className="flex justify-between">
                  <span>{t('pos.subtotal')}</span>
                  <span className="tabular-nums">{f.amount(sum.subtotal.toFixed(2))}</span>
                </div>
                <div className="flex justify-between">
                  <span>
                    {tax.label} {taxRate}%
                  </span>
                  <span className="tabular-nums">{f.amount(sum.tax.toFixed(2))}</span>
                </div>
              </>
            )}
            <div className="flex justify-between text-2xl font-bold">
              <span>{t('pos.total')}</span>
              <span className="tabular-nums" data-testid="pos-total">
                {f.amount(sum.total.toFixed(2))}
              </span>
            </div>
            <Button
              className="h-12 w-full text-base"
              disabled={cart.length === 0}
              onClick={() => setPaying(true)}
              data-testid="pos-pay"
            >
              {t('pos.pay')} (F9)
            </Button>
          </div>
        </section>
      </div>

      {serialPick && warehouseId && (
        <LotPickerDialog
          itemId={serialPick.item.id}
          warehouseId={warehouseId}
          qty={String(serialPick.qty)}
          tracking="serial"
          value={cart.find((l) => l.item.id === serialPick.item.id)?.lots ?? []}
          onPick={(lots) => commitSerials(serialPick.item, lots)}
          onClose={() => {
            // Cancelling a scan must not leave a serial line with no serials.
            const existing = cart.find((l) => l.item.id === serialPick.item.id)
            if (!existing?.lots || existing.lots.length === 0) {
              setCart((c) => c.filter((l) => l.item.id !== serialPick.item.id))
            }
            setSerialPick(null)
          }}
        />
      )}

      <PayDialog
        open={paying}
        total={sum.total}
        onClose={() => setPaying(false)}
        onPay={async (pay) => {
          const res = await window.api.call('pos:sell', {
            lines: cart.map((l) => ({
              itemId: l.item.id,
              qty: String(l.qty),
              unitPrice: l.price || '0',
              ...(l.lots && l.lots.length > 0
                ? {
                    lots: l.lots.map((lot) => ({
                      lotNo: lot.lotNo,
                      qty: lot.qty,
                      ...(lot.expiryDate !== null ? { expiryDate: lot.expiryDate } : {}),
                      ...(lot.mfgDate !== null ? { mfgDate: lot.mfgDate } : {}),
                    })),
                  }
                : {}),
            })),
            taxRate,
            cashTendered: pay.cashTendered,
            ...(pay.other ? { other: pay.other } : {}),
          })
          if (!res.ok) {
            fail(
              res.message.includes('insufficient_stock')
                ? t('pos.noStock')
                : res.message.includes('cash_short')
                  ? t('pos.cashShort')
                  : plainError(res)
            )
            return false
          }
          setDone({
            documentNumber: res.documentNumber ?? '',
            total: res.total,
            cashPaid: res.cashPaid,
            otherPaid: res.otherPaid,
            otherMethod: pay.other?.method ?? null,
            change: res.change,
            lines: cart,
            taxRate,
            at: new Date(),
          })
          setCart([])
          setPaying(false)
          await loadShift()
          return true
        }}
      />
      <ReceiptDialog
        sale={done}
        cashier={auth?.user?.username ?? ''}
        onClose={() => {
          setDone(null)
          scanRef.current?.focus()
        }}
      />
      <CloseShiftDialog
        open={closing}
        shift={shift}
        onClose={() => setClosing(false)}
        onClosed={() => {
          setClosing(false)
          setCart([])
          void loadShift()
        }}
        onError={fail}
      />
    </div>
  )
}

function OpenShift(props: {
  scanner: Scanner
  onOpened: (s: PosShiftInfo) => void
  onError: (m: string) => void
}) {
  const t = useT()
  const [float, setFloat] = useState('')
  return (
    <div className="flex h-full items-center justify-center p-6" data-testid="pos-open-shift">
      <div className="w-full max-w-sm space-y-4 rounded-lg border p-6">
        <div>
          <h1 className="text-xl font-bold">{t('pos.openShift')}</h1>
          <p className="text-sm text-muted-foreground">{t('pos.openShiftDesc')}</p>
        </div>
        <Field label={t('pos.float')}>
          <MoneyInput value={float} onChange={setFloat} currency="base" data-testid="pos-float" />
        </Field>
        <Button
          className="w-full"
          onClick={async () => {
            const res = await window.api.call('pos:openShift', { openingCash: float || '0' })
            if (res.ok) props.onOpened(res.shift)
            else props.onError(plainError(res))
          }}
          data-testid="pos-open"
        >
          {t('pos.openShift')}
        </Button>
        <div className="flex justify-center">
          <ScannerStatus scanner={props.scanner} />
        </div>
      </div>
    </div>
  )
}

/**
 * Round amounts a customer may hand over: the large rupiah notes, elsewhere
 * the next few of 5, 10, 20, 50, 100, 200… above the amount due.
 */
export function quickCash(due: Decimal, isId: boolean): Decimal[] {
  const above = (notes: Decimal[]) => notes.filter((n) => n.gt(due))
  if (isId) return above([20000, 50000, 100000].map((n) => new Decimal(n)))
  const start = Math.max(0, due.isZero() ? 0 : due.e)
  const notes = [start, start + 1, start + 2].flatMap((power) =>
    [1, 2, 5].map((n) => new Decimal(10).pow(power).mul(n))
  )
  return above(notes)
    .filter((n) => n.gte(5))
    .slice(0, 3)
}

function PayDialog(props: {
  open: boolean
  total: Decimal
  onClose: () => void
  onPay: (p: {
    cashTendered: string
    other: { method: OtherMethod; amount: string } | null
  }) => Promise<boolean>
}) {
  const t = useT()
  const f = useFormatters()
  const isId = useRegion().country === 'ID'
  const [method, setMethod] = useState<'cash' | OtherMethod>('cash')
  const [otherAmount, setOtherAmount] = useState('')
  const [tendered, setTendered] = useState('')
  const [busy, setBusy] = useState(false)
  const total = props.total.toDecimalPlaces(2)

  useEffect(() => {
    if (!props.open) return
    setMethod('cash')
    setOtherAmount('')
    setTendered('')
  }, [props.open])

  const other = method === 'cash' ? new Decimal(0) : new Decimal(otherAmount || total.toFixed(2))
  const cashDue = Decimal.max(total.minus(other), 0)
  const given = new Decimal(tendered || (cashDue.isZero() ? '0' : '-1'))
  const change = given.minus(cashDue)
  const ok = other.lte(total) && change.gte(0)
  const quick = [cashDue, ...quickCash(cashDue, isId)]

  return (
    <Dialog open={props.open} onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('pos.pay')}</DialogTitle>
          <DialogDescription className="text-2xl font-bold text-foreground">
            {f.amount(total.toFixed(2))}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <Field label={t('pos.method')}>
            {(p) => (
              <Select value={method} onValueChange={(v) => setMethod(v as typeof method)}>
                <SelectTrigger id={p.id} data-testid="pos-method">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="cash">{t('pos.method.cash')}</SelectItem>
                  {isId && <SelectItem value="qris">{t('pos.method.qris')}</SelectItem>}
                  <SelectItem value="card">{t('pos.method.card')}</SelectItem>
                  <SelectItem value="transfer">{t('pos.method.transfer')}</SelectItem>
                </SelectContent>
              </Select>
            )}
          </Field>
          {method !== 'cash' && (
            <Field label={t('pos.otherAmount')} hint={t('pos.otherAmountHint')}>
              <MoneyInput
                value={otherAmount}
                onChange={setOtherAmount}
                currency="base"
                placeholder={total.toFixed(0)}
                data-testid="pos-other-amount"
              />
            </Field>
          )}
          {cashDue.gt(0) && (
            <>
              <Field label={t('pos.cashTendered', { due: f.amount(cashDue.toFixed(2)) })}>
                <MoneyInput
                  value={tendered}
                  onChange={setTendered}
                  currency="base"
                  autoFocus
                  data-testid="pos-tendered"
                />
              </Field>
              <div className="flex flex-wrap gap-2">
                {quick.map((q) => (
                  <Button
                    key={q.toFixed(2)}
                    size="sm"
                    variant="outline"
                    onClick={() => setTendered(q.toFixed(2))}
                  >
                    {f.amount(q.toFixed(2))}
                  </Button>
                ))}
              </div>
            </>
          )}
          <div
            className={cn('text-lg font-semibold', change.lt(0) && 'text-muted-foreground')}
            data-testid="pos-change"
          >
            {t('pos.change')}: {change.gte(0) ? f.amount(change.toFixed(2)) : '–'}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={props.onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            disabled={!ok || busy}
            onClick={async () => {
              setBusy(true)
              await props.onPay({
                cashTendered: cashDue.gt(0) ? given.toFixed(2) : '0',
                other: method === 'cash' ? null : { method, amount: other.toFixed(2) },
              })
              setBusy(false)
            }}
            data-testid="pos-confirm"
          >
            {t('pos.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ReceiptDialog(props: { sale: DoneSale | null; cashier: string; onClose: () => void }) {
  const t = useT()
  const f = useFormatters()
  const { sale } = props

  async function print() {
    if (!sale) return
    const profile = await window.api.getCompanyProfile({}).catch(() => null)
    const p = profile && 'profile' in profile && profile.ok ? profile.profile : null
    const sum = totals(sale.lines, sale.taxRate)
    const html = receiptHtml({
      shopName: p?.name || 'CodeWorks ERP',
      shopAddress: p?.address ?? '',
      shopPhone: p?.phone ?? '',
      documentNumber: sale.documentNumber,
      dateTime: f.dateTime(sale.at),
      cashier: props.cashier,
      lines: sale.lines.map((l) => ({
        name: l.item.name,
        qty: String(l.qty),
        price: f.amount(l.price),
        total: f.amount(new Decimal(l.price || '0').mul(l.qty).toFixed(2)),
      })),
      subtotal: f.amount(sum.subtotal.toFixed(2)),
      tax: sale.taxRate === '0' ? null : f.amount(sum.tax.toFixed(2)),
      total: f.amount(sale.total),
      paidLines: [
        ...(Number(sale.otherPaid) > 0
          ? [
              {
                label: t(`pos.method.${sale.otherMethod ?? 'card'}`),
                amount: f.amount(sale.otherPaid),
              },
            ]
          : []),
        ...(Number(sale.cashPaid) > 0
          ? [
              {
                label: t('pos.method.cash'),
                amount: f.amount(new Decimal(sale.cashPaid).plus(sale.change).toFixed(2)),
              },
            ]
          : []),
      ],
      change: f.amount(sale.change),
      labels: {
        total: t('pos.total'),
        tax: `${taxLabel()} ${sale.taxRate}%`,
        subtotal: t('pos.subtotal'),
        change: t('pos.change'),
        thanks: t('pos.thanks'),
      },
    })
    await printDocumentHtml(html, sale.documentNumber)
  }

  return (
    <Dialog open={sale !== null} onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{t('pos.done')}</DialogTitle>
          <DialogDescription>{sale?.documentNumber}</DialogDescription>
        </DialogHeader>
        {sale && (
          <div className="space-y-1 text-center" data-testid="pos-done">
            <div className="text-sm text-muted-foreground">{t('pos.change')}</div>
            <div className="text-4xl font-bold tabular-nums">{f.amount(sale.change)}</div>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => void print()} data-testid="pos-print">
            <Printer className="size-4" aria-hidden />
            {t('pos.printReceipt')}
          </Button>
          <Button onClick={props.onClose} autoFocus data-testid="pos-next">
            {t('pos.nextSale')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function CloseShiftDialog(props: {
  open: boolean
  shift: PosShiftInfo
  onClose: () => void
  onClosed: () => void
  onError: (m: string) => void
}) {
  const t = useT()
  const f = useFormatters()
  const [counted, setCounted] = useState('')
  const [result, setResult] = useState<PosShiftInfo | null>(null)

  useEffect(() => {
    if (props.open) {
      setCounted('')
      setResult(null)
    }
  }, [props.open])

  return (
    <Dialog
      open={props.open}
      onOpenChange={(o) => !o && (result ? props.onClosed() : props.onClose())}
    >
      <DialogContent formKey={result?.id ?? ''} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('pos.closeShift')}</DialogTitle>
          <DialogDescription>
            {t('pos.closeDesc', {
              float: f.amount(props.shift.openingCash),
              cash: f.amount(props.shift.cashSales),
              expected: f.amount(props.shift.expectedCash),
            })}
          </DialogDescription>
        </DialogHeader>
        {result ? (
          <p className="text-sm" data-testid="pos-close-result">
            {Number(result.difference ?? '0') === 0
              ? t('pos.closeExact')
              : t(Number(result.difference) > 0 ? 'pos.closeOver' : 'pos.closeShort', {
                  amount: f.amount(String(Math.abs(Number(result.difference)))),
                })}
          </p>
        ) : (
          <Field label={t('pos.counted')}>
            <MoneyInput
              value={counted}
              onChange={setCounted}
              currency="base"
              autoFocus
              data-testid="pos-counted"
            />
          </Field>
        )}
        <DialogFooter>
          {result ? (
            <Button onClick={props.onClosed}>{t('common.close')}</Button>
          ) : (
            <>
              <Button variant="outline" onClick={props.onClose}>
                {t('common.cancel')}
              </Button>
              <Button
                disabled={counted === ''}
                onClick={async () => {
                  const res = await window.api.call('pos:closeShift', { countedCash: counted })
                  if (res.ok) setResult(res.shift)
                  else props.onError(plainError(res))
                }}
                data-testid="pos-close-confirm"
              >
                {t('pos.closeShift')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
