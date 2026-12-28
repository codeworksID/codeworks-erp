/**
 * ItemDetailPage — route `itemDetail` (params `{ id }`).
 *
 *   - Header: name, SKU, unit, status; actions Edit + Kelola Stok.
 *   - Summary cards: total on hand, stock value, average cost, selling
 *     price, minimum qty (low-stock warning).
 *   - Stock per warehouse.
 *   - Kartu stok (inventory:getStockCard): date range + warehouse filter,
 *     opening / closing rows, running qty + value + average cost, links to
 *     the source documents; print, PDF and CSV.
 */

import { AttachmentsPanel } from '@renderer/components/documents'
import { Button } from '@renderer/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@renderer/components/ui/card'
import { type DateRange, DateRangePicker } from '@renderer/components/ui/date-range-picker'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { LoadingText } from '@renderer/components/ui/skeleton'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useLocale, useT } from '@renderer/i18n/LocaleProvider'
import { dateInputToEpochSeconds, toDateInputValue, useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import {
  buildReportHtml,
  downloadCsv,
  printReport,
  saveReportPdf,
} from '@renderer/pages/masters/reportExport'
import { useBreadcrumbLabel, useOptionalRoute } from '@renderer/router'
import type { InventoryItem, StockCard } from '@shared/ipc'
import Decimal from 'decimal.js'
import {
  AlertTriangle,
  ArrowLeft,
  Boxes,
  Coins,
  FileDown,
  Package,
  Pencil,
  Printer,
  Sheet,
  Tag,
  TrendingDown,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react'
import { ItemFormDialog } from './ItemFormDialog'
import {
  dec,
  docRouteFor,
  movementTypeLabel,
  useWarehouses,
  warehouseLabel,
} from './inventoryShared'
import { StockDialog } from './StockDialog'

const ALL = '__all__'

interface WarehouseLevel {
  warehouseId: string
  qty: string
  avgCost: string
  stockValue: string
}

function Stat({
  icon,
  label,
  value,
  hint,
  tone,
  testId,
}: {
  icon: ReactNode
  label: string
  value: ReactNode
  hint?: ReactNode
  tone?: 'warning' | undefined
  testId: string
}) {
  return (
    <Card className="min-w-0" data-testid={testId}>
      <CardContent className="flex items-start gap-3 p-4">
        <div
          className={cn(
            'flex size-9 shrink-0 items-center justify-center rounded-md',
            tone === 'warning'
              ? 'bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300'
              : 'bg-primary/10 text-primary'
          )}
        >
          {icon}
        </div>
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">{label}</p>
          <p
            className="truncate text-lg font-semibold tabular-nums"
            data-testid={`${testId}-value`}
          >
            {value}
          </p>
          {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
        </div>
      </CardContent>
    </Card>
  )
}

function csvNumber(v: string): string {
  return dec(v).toDecimalPlaces(4).toFixed()
}

export function ItemDetailPage() {
  const t = useT()
  const f = useFormatters()
  const { locale } = useLocale()
  const route = useOptionalRoute()
  const toast = useOptionalToast()?.toast
  const id = route?.params.id ?? ''
  const { warehouses, defaultId } = useWarehouses()

  const [item, setItem] = useState<InventoryItem | null>(null)
  const [notFound, setNotFound] = useState(false)
  const [levels, setLevels] = useState<WarehouseLevel[]>([])
  const [range, setRange] = useState<DateRange>(() => {
    const now = new Date()
    return { from: toDateInputValue(new Date(now.getFullYear(), 0, 1)), to: toDateInputValue(now) }
  })
  const [warehouseFilter, setWarehouseFilter] = useState(ALL)
  const [card, setCard] = useState<StockCard | null>(null)
  const [cardLoading, setCardLoading] = useState(false)
  const [cardError, setCardError] = useState<string | null>(null)
  const [editOpen, setEditOpen] = useState(false)
  const [stockOpen, setStockOpen] = useState(false)
  const [busy, setBusy] = useState<'print' | 'pdf' | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  useBreadcrumbLabel(item?.name ?? null)

  const loadItem = useCallback(async () => {
    if (!id) return
    try {
      const res = await window.api.listInventoryItems({ includeDeleted: true })
      const found = res.ok ? (res.items.find((i) => i.id === id) ?? null) : null
      setItem(found)
      setNotFound(found === null)
    } catch (err) {
      toast?.({
        title: t('inventory.err.loadFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    }
  }, [id, t, toast])

  const loadLevels = useCallback(async () => {
    if (!id) return
    try {
      const res = await window.api.listStockLevels({})
      if (res?.ok) {
        setLevels(
          res.levels
            .filter((l) => l.itemId === id)
            .map((l) => ({
              warehouseId: l.warehouseId,
              qty: l.qty,
              avgCost: l.avgCost,
              stockValue: l.stockValue ?? dec(l.qty).mul(dec(l.avgCost)).toFixed(4),
            }))
        )
      }
    } catch {
      setLevels([])
    }
  }, [id])

  useEffect(() => {
    void loadItem()
    void loadLevels()
  }, [loadItem, loadLevels])

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey refreshes after a stock change
  useEffect(() => {
    if (!id) return
    let cancelled = false
    setCardLoading(true)
    setCardError(null)
    const from = dateInputToEpochSeconds(range.from)
    const to = dateInputToEpochSeconds(range.to, { endOfDay: true })
    void (async () => {
      try {
        const res = await window.api.getStockCard({
          itemId: id,
          ...(warehouseFilter !== ALL ? { warehouseId: warehouseFilter } : {}),
          ...(from !== null ? { from } : {}),
          ...(to !== null ? { to } : {}),
        })
        if (cancelled) return
        if (res.ok) setCard(res.card)
        else setCardError(plainError(res))
      } catch (err) {
        if (!cancelled) setCardError(plainError(err))
      } finally {
        if (!cancelled) setCardLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [id, range.from, range.to, warehouseFilter, reloadKey])

  const whName = useCallback(
    (wid: string) => {
      const w = warehouses.find((x) => x.id === wid)
      return w ? warehouseLabel(w) : wid
    },
    [warehouses]
  )

  const totals = useMemo(() => {
    const qty = levels.reduce((a, l) => a.plus(dec(l.qty)), new Decimal(0))
    const value = levels.reduce((a, l) => a.plus(dec(l.stockValue)), new Decimal(0))
    const avg = qty.gt(0) ? value.div(qty) : new Decimal(0)
    return { qty: qty.toFixed(), value: value.toFixed(4), avg: avg.toFixed(4) }
  }, [levels])
  const isLow =
    item?.minQty !== null && item?.minQty !== undefined && dec(totals.qty).lte(dec(item.minQty))

  const headers = useMemo(
    () => [
      t('inventory.card.date'),
      t('inventory.card.document'),
      t('inventory.card.type'),
      t('inventory.warehouse'),
      t('inventory.card.in'),
      t('inventory.card.out'),
      t('inventory.unitCost'),
      t('inventory.card.balanceQty'),
      t('inventory.card.balanceValue'),
    ],
    [t]
  )
  const rows = card?.rows ?? []
  const title = t('inventory.card.title')
  const fileBase = `kartu-stok-${item?.sku ?? id}-${range.from}-${range.to}`

  const buildHtml = () =>
    buildReportHtml({
      title,
      lang: locale,
      meta: [
        `${item?.name ?? ''} (${item?.sku ?? ''})`,
        t('inventory.card.periodLine', { from: f.date(range.from), to: f.date(range.to) }),
        warehouseFilter === ALL ? t('inventory.list.allWarehouses') : whName(warehouseFilter),
      ],
      headers,
      numericColumns: [4, 5, 6, 7, 8],
      headRows: [
        [
          '',
          '',
          t('inventory.card.opening'),
          '',
          '',
          '',
          '',
          f.qty(card?.openingQty ?? '0'),
          f.money(card?.openingValue ?? '0'),
        ],
      ],
      rows: rows.map((r) => [
        f.dateTime(r.tsUtc),
        r.documentNumber ?? '',
        movementTypeLabel(t, r.refType),
        whName(r.warehouseId),
        dec(r.qtyIn).gt(0) ? f.qty(r.qtyIn) : '',
        dec(r.qtyOut).gt(0) ? f.qty(r.qtyOut) : '',
        f.money(r.unitCost),
        f.qty(r.runningQty),
        f.money(r.runningValue),
      ]),
      footerRows: [
        [
          '',
          '',
          t('inventory.card.closing'),
          '',
          '',
          '',
          '',
          f.qty(card?.closingQty ?? '0'),
          f.money(card?.closingValue ?? '0'),
        ],
      ],
    })

  const onPrint = async () => {
    setBusy('print')
    const err = await printReport(buildHtml(), title)
    setBusy(null)
    if (err)
      toast?.({ title: t('masters.stmt.printFailed'), description: err, variant: 'destructive' })
  }
  const onPdf = async () => {
    setBusy('pdf')
    const res = await saveReportPdf(buildHtml(), fileBase)
    setBusy(null)
    if ('path' in res) toast?.({ title: t('reports.pdfSaved'), description: res.path })
    else
      toast?.({
        title: t('reports.pdfUnavailable'),
        description: res.fallbackPath
          ? t('reports.pdfHtmlSavedAt', { path: res.fallbackPath })
          : res.error,
        variant: 'destructive',
      })
  }
  const onCsv = () => {
    downloadCsv(fileBase, headers, [
      [
        '',
        '',
        t('inventory.card.opening'),
        '',
        '',
        '',
        '',
        csvNumber(card?.openingQty ?? '0'),
        csvNumber(card?.openingValue ?? '0'),
      ],
      ...rows.map((r) => [
        toDateInputValue(r.tsUtc),
        r.documentNumber ?? '',
        movementTypeLabel(t, r.refType),
        whName(r.warehouseId),
        csvNumber(r.qtyIn),
        csvNumber(r.qtyOut),
        csvNumber(r.unitCost),
        csvNumber(r.runningQty),
        csvNumber(r.runningValue),
      ]),
      [
        '',
        '',
        t('inventory.card.closing'),
        '',
        '',
        '',
        '',
        csvNumber(card?.closingQty ?? '0'),
        csvNumber(card?.closingValue ?? '0'),
      ],
    ])
  }

  if (!id || notFound) {
    return (
      <div className="p-6">
        <Card className="mx-auto max-w-xl" data-testid="item-not-found">
          <CardContent className="flex flex-col items-start gap-3 p-6">
            <p className="font-medium">{t('inventory.detail.notFound')}</p>
            <Button type="button" variant="outline" onClick={() => route?.navigate('inventory')}>
              <ArrowLeft className="h-4 w-4" aria-hidden />
              {t('inventory.detail.back')}
            </Button>
          </CardContent>
        </Card>
      </div>
    )
  }

  return (
    <div
      className="flex h-full min-h-0 flex-col gap-4 overflow-auto p-6"
      data-testid="item-detail-page"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="truncate text-2xl font-semibold tracking-tight" data-testid="item-name">
              {item?.name ?? '…'}
            </h1>
            {item && (
              <span className="rounded bg-muted px-2 py-0.5 font-mono text-xs text-muted-foreground">
                {item.sku}
              </span>
            )}
            {item && !item.isActive && (
              <span className="text-xs font-medium text-destructive">{t('inventory.deleted')}</span>
            )}
            {isLow && (
              <span className="inline-flex items-center gap-1 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-xs font-medium text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-300">
                <AlertTriangle className="h-3 w-3" aria-hidden />
                {t('inventory.list.lowBadge')}
              </span>
            )}
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('inventory.detail.unitLine', { uom: item?.uom ?? '' })}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => setEditOpen(true)}
            disabled={!item}
            data-testid="item-edit-button"
          >
            <Pencil className="h-4 w-4" aria-hidden />
            {t('common.edit')}
          </Button>
          <Button
            type="button"
            onClick={() => setStockOpen(true)}
            disabled={!item?.isActive}
            data-testid="item-stock-button"
          >
            <Boxes className="h-4 w-4" aria-hidden />
            {t('inventory.detail.manageStock')}
          </Button>
        </div>
      </header>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        <Stat
          testId="item-stat-qty"
          icon={<Package className="h-4 w-4" />}
          label={t('inventory.detail.onHand')}
          value={`${f.qty(totals.qty)} ${item?.uom ?? ''}`}
          tone={isLow ? 'warning' : undefined}
        />
        <Stat
          testId="item-stat-value"
          icon={<Coins className="h-4 w-4" />}
          label={t('inventory.list.stockValue')}
          value={f.money(totals.value)}
        />
        <Stat
          testId="item-stat-avg"
          icon={<TrendingDown className="h-4 w-4" />}
          label={t('inventory.avgCost')}
          value={f.money(totals.avg)}
          hint={t('inventory.detail.defaultCost', { cost: f.money(item?.defaultCost ?? '0') })}
        />
        <Stat
          testId="item-stat-price"
          icon={<Tag className="h-4 w-4" />}
          label={t('inventory.list.sellPrice')}
          value={f.money(item?.sellPrice ?? '0')}
        />
        <Stat
          testId="item-stat-min"
          icon={<AlertTriangle className="h-4 w-4" />}
          label={t('inventory.form.minQty')}
          value={item?.minQty ? `${f.qty(item.minQty)} ${item.uom}` : '–'}
          tone={isLow ? 'warning' : undefined}
          hint={isLow ? t('inventory.detail.belowMin') : undefined}
        />
      </div>

      <Card data-testid="item-warehouse-card">
        <CardHeader className="pb-2">
          <CardTitle className="text-base">{t('inventory.detail.perWarehouse')}</CardTitle>
        </CardHeader>
        <CardContent>
          {levels.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('inventory.noLevel')}</p>
          ) : (
            <table className="w-full text-sm" data-testid="item-warehouse-levels">
              <thead className="text-xs text-muted-foreground">
                <tr className="border-b">
                  <th className="py-1.5 text-left font-medium">{t('inventory.warehouse')}</th>
                  <th className="py-1.5 text-right font-medium">{t('inventory.list.stock')}</th>
                  <th className="py-1.5 text-right font-medium">{t('inventory.avgCost')}</th>
                  <th className="py-1.5 text-right font-medium">
                    {t('inventory.list.stockValue')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {levels.map((l) => (
                  <tr key={l.warehouseId} className="border-b last:border-0">
                    <td className="py-1.5">{whName(l.warehouseId)}</td>
                    <td className="py-1.5 text-right tabular-nums">{f.qty(l.qty)}</td>
                    <td className="py-1.5 text-right tabular-nums">{f.money(l.avgCost)}</td>
                    <td className="py-1.5 text-right tabular-nums">{f.money(l.stockValue)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>

      <Card className="flex min-h-[22.5rem] flex-col" data-testid="stock-card-panel">
        <CardHeader className="flex flex-row flex-wrap items-end justify-between gap-3 pb-3">
          <CardTitle className="text-base">{title}</CardTitle>
          <div className="flex flex-wrap items-end gap-2">
            <Select value={warehouseFilter} onValueChange={setWarehouseFilter}>
              <SelectTrigger
                className="h-9 w-52"
                aria-label={t('inventory.warehouse')}
                data-testid="stock-card-warehouse"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>{t('inventory.list.allWarehouses')}</SelectItem>
                {warehouses.map((w) => (
                  <SelectItem key={w.id} value={w.id}>
                    {warehouseLabel(w)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <DateRangePicker value={range} onChange={setRange} testId="stock-card-range" />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void onPrint()}
              disabled={busy !== null || !card}
              data-testid="stock-card-print"
            >
              <Printer className="h-4 w-4" aria-hidden />
              {t('masters.stmt.print')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void onPdf()}
              disabled={busy !== null || !card}
              data-testid="stock-card-pdf"
            >
              <FileDown className="h-4 w-4" aria-hidden />
              {t('common.pdf')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onCsv}
              disabled={!card}
              data-testid="stock-card-csv"
            >
              <Sheet className="h-4 w-4" aria-hidden />
              {t('common.csv')}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="flex min-h-0 flex-1 flex-col">
          {cardError && (
            <div
              role="alert"
              className="mb-2 rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              {cardError}
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-auto rounded-md border">
            <table className="w-full text-sm" data-testid="stock-card-table">
              <thead className="sticky top-0 z-10 bg-muted/80 text-xs text-muted-foreground backdrop-blur">
                <tr className="border-b">
                  {headers.map((h, i) => (
                    <th
                      key={h}
                      className={cn(
                        'whitespace-nowrap px-3 py-2 font-medium',
                        i >= 4 ? 'text-right' : 'text-left'
                      )}
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr className="border-b bg-muted/30 font-medium" data-testid="stock-card-opening">
                  <td className="px-3 py-2" colSpan={7}>
                    {t('inventory.card.opening')}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {f.qty(card?.openingQty ?? '0')}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {f.money(card?.openingValue ?? '0')}
                  </td>
                </tr>
                {cardLoading && rows.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="px-3 py-6 text-center text-muted-foreground">
                      <LoadingText />
                    </td>
                  </tr>
                ) : rows.length === 0 ? (
                  <tr>
                    <td
                      colSpan={9}
                      className="px-3 py-6 text-center text-muted-foreground"
                      data-testid="stock-card-empty"
                    >
                      {t('inventory.card.empty')}
                    </td>
                  </tr>
                ) : (
                  rows.map((r) => {
                    const target = docRouteFor(r.linkType)
                    return (
                      <tr
                        key={r.movementId}
                        className="border-b last:border-0 hover:bg-muted/30"
                        data-testid={`stock-card-row-${r.movementId}`}
                      >
                        <td className="whitespace-nowrap px-3 py-1.5">{f.dateTime(r.tsUtc)}</td>
                        <td className="px-3 py-1.5 font-mono text-xs">
                          {target && r.linkId && route ? (
                            <button
                              type="button"
                              className="text-primary hover:underline"
                              onClick={() => route.navigate(target, { id: r.linkId ?? '' })}
                            >
                              {r.documentNumber ?? t('inventory.card.openDocument')}
                            </button>
                          ) : (
                            (r.documentNumber ?? '–')
                          )}
                        </td>
                        <td className="px-3 py-1.5">{movementTypeLabel(t, r.refType)}</td>
                        <td className="px-3 py-1.5 text-muted-foreground">
                          {whName(r.warehouseId)}
                        </td>
                        <td className="px-3 py-1.5 text-right tabular-nums text-emerald-700 dark:text-emerald-400">
                          {dec(r.qtyIn).gt(0) ? f.qty(r.qtyIn) : ''}
                        </td>
                        <td className="px-3 py-1.5 text-right tabular-nums text-rose-700 dark:text-rose-400">
                          {dec(r.qtyOut).gt(0) ? f.qty(r.qtyOut) : ''}
                        </td>
                        <td className="px-3 py-1.5 text-right tabular-nums">
                          {f.money(r.unitCost)}
                        </td>
                        <td className="px-3 py-1.5 text-right font-medium tabular-nums">
                          {f.qty(r.runningQty)}
                        </td>
                        <td className="px-3 py-1.5 text-right tabular-nums">
                          {f.money(r.runningValue)}
                        </td>
                      </tr>
                    )
                  })
                )}
              </tbody>
              <tfoot>
                <tr className="border-t bg-muted/40 font-semibold" data-testid="stock-card-closing">
                  <td className="px-3 py-2" colSpan={7}>
                    {t('inventory.card.closing')}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {f.qty(card?.closingQty ?? '0')}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {f.money(card?.closingValue ?? '0')}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </CardContent>
      </Card>

      {item && <AttachmentsPanel entity="item" entityId={item.id} testId="item-attachments" />}

      <ItemFormDialog
        open={editOpen}
        onOpenChange={setEditOpen}
        item={item}
        onSaved={(it) => setItem(it)}
      />
      {item && (
        <StockDialog
          open={stockOpen}
          onOpenChange={setStockOpen}
          item={item}
          warehouses={warehouses}
          defaultWarehouseId={defaultId}
          onChanged={() => {
            void loadLevels()
            setReloadKey((k) => k + 1)
          }}
        />
      )}
    </div>
  )
}
