/**
 * Ringkasan Stok (inventory:listStockLevels totals — every warehouse, or
 * one) and PPN (reports:ppnSummary + reports:exportEfaktur).
 *
 * The old stock summary queried a hardcoded 'MAIN' warehouse id and showed
 * zeros; this one uses the per-item totals the backend computes.
 */

import { Button } from '@renderer/components/ui/button'
import { DateRangePicker } from '@renderer/components/ui/date-range-picker'
import { FilterChips } from '@renderer/components/ui/filter-chips'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { businessErrorMessage } from '@renderer/lib/businessErrors'
import { toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { cn } from '@renderer/lib/utils'
import { useLocalizedWarehouses } from '@renderer/pages/inventory/inventoryShared'
import { useRoute } from '@renderer/router'
import { useRegion } from '@renderer/state/Region'
import type { InventoryItemStockTotal, PpnSummaryReport, WarehouseDetail } from '@shared/ipc'
import Decimal from 'decimal.js'
import { FileOutput } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { EfakturExportDialog, type EfakturExportResult } from './EfakturExportDialog'
import type { RangeReportProps } from './financialReports'
import { FilterField, ReportFrame, SelectInput } from './ReportFrame'
import {
  fromReport,
  LinkCell,
  Money,
  ReportTable,
  StatTile,
  type TableRow,
  useReportData,
} from './reportKit'
import {
  bucketLabel,
  formatRangeLabel,
  openDocument,
  type ReportDoc,
  rangeToEpoch,
  todayInput,
} from './reportUtils'

// ── Ringkasan Stok ─────────────────────────────────────────────────────────

/** Fallback when `totals` is absent: sum level rows per item. */
export function totalsFromLevels(
  levels: readonly {
    itemId: string
    sku: string
    name: string
    uom: string
    qty: string
    stockValue: string
    minQty: string | null
  }[]
): InventoryItemStockTotal[] {
  const map = new Map<string, InventoryItemStockTotal & { _q: Decimal; _v: Decimal }>()
  for (const l of levels) {
    const cur = map.get(l.itemId) ?? {
      itemId: l.itemId,
      sku: l.sku,
      name: l.name,
      uom: l.uom,
      qty: '0',
      avgCost: '0',
      stockValue: '0',
      minQty: l.minQty,
      isLow: false,
      _q: new Decimal(0),
      _v: new Decimal(0),
    }
    cur._q = cur._q.plus(toDecimalSafe(l.qty))
    cur._v = cur._v.plus(toDecimalSafe(l.stockValue))
    map.set(l.itemId, cur)
  }
  return [...map.values()].map(({ _q, _v, ...r }) => ({
    ...r,
    qty: _q.toFixed(),
    stockValue: _v.toFixed(),
    avgCost: _q.gt(0) ? _v.div(_q).toFixed(4) : '0',
    isLow: r.minQty !== null && _q.lte(toDecimalSafe(r.minQty)),
  }))
}

export function StockSummaryView() {
  const t = useT()
  const f = useFormatters()
  const { navigate } = useRoute()
  const [rawWarehouses, setWarehouses] = useState<WarehouseDetail[]>([])
  const warehouses = useLocalizedWarehouses(rawWarehouses)
  const [warehouseId, setWarehouseId] = useState<string>('')
  const [filter, setFilter] = useState<string[]>([])

  useEffect(() => {
    let alive = true
    window.api
      .listWarehouses()
      .then((res) => {
        if (alive && res.ok) setWarehouses(res.warehouses)
      })
      .catch(() => {
        // The picker just stays at "Semua gudang".
      })
    return () => {
      alive = false
    }
  }, [])

  const { data, loading, error, reload } = useReportData<InventoryItemStockTotal[]>(
    `stock:${warehouseId}`,
    async () => {
      const res = await window.api.listStockLevels(warehouseId ? { warehouseId } : {})
      return { ok: true as const, data: res.totals ?? totalsFromLevels(res.levels) }
    }
  )

  const all = data ?? []
  const lowCount = all.filter((r) => r.isLow).length
  const emptyCount = all.filter((r) => toDecimalSafe(r.qty).lte(0)).length
  const visible = all.filter((r) =>
    filter.includes('low') ? r.isLow : filter.includes('empty') ? toDecimalSafe(r.qty).lte(0) : true
  )
  const totalValue = visible
    .reduce((a, r) => a.plus(toDecimalSafe(r.stockValue)), new Decimal(0))
    .toFixed()
  const warehouseName = warehouses.find((w) => w.id === warehouseId)?.name

  const columns = [
    { header: t('reportsHub.col.sku'), width: 'w-28' },
    { header: t('reportsHub.col.item') },
    { header: t('reportsHub.col.uom'), width: 'w-20' },
    { header: t('reportsHub.col.qty'), align: 'right' as const, width: 'w-24' },
    { header: t('reportsHub.col.avgCost'), align: 'right' as const, width: 'w-32' },
    { header: t('reportsHub.col.stockValue'), align: 'right' as const, width: 'w-36' },
    { header: t('reportsHub.col.minQty'), align: 'right' as const, width: 'w-20' },
    { header: t('reportsHub.col.stockStatus'), width: 'w-28' },
  ]
  const statusText = (r: InventoryItemStockTotal) =>
    toDecimalSafe(r.qty).lte(0)
      ? t('reportsHub.stock.out')
      : r.isLow
        ? t('reportsHub.stock.low')
        : t('reportsHub.stock.ok')

  const rows: TableRow[] = [
    ...visible.map((r) => ({
      key: r.itemId,
      testId: `stock-row-${r.itemId}`,
      cells: [
        <span key="s" className="font-mono text-xs">
          {r.sku}
        </span>,
        <LinkCell key="n" label={r.name} onOpen={() => navigate('itemDetail', { id: r.itemId })} />,
        r.uom,
        f.qty(r.qty),
        <Money key="a" value={r.avgCost} />,
        <Money key="v" value={r.stockValue} />,
        r.minQty === null ? '–' : f.qty(r.minQty),
        <span
          key="st"
          className={cn(
            'inline-flex rounded-md border px-2 py-0.5 text-xs font-semibold',
            toDecimalSafe(r.qty).lte(0)
              ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-800/60 dark:bg-red-950/40 dark:text-red-300'
              : r.isLow
                ? 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-300'
                : 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-300'
          )}
        >
          {statusText(r)}
        </span>,
      ],
    })),
    {
      key: 'total',
      kind: 'total' as const,
      cells: ['', t('reportsHub.total'), '', '', '', <Money key="v" value={totalValue} />, '', ''],
    },
  ]

  const doc: ReportDoc | null = data
    ? {
        title: t('reportsHub.report.stockSummary'),
        subtitle: `${t('reportsHub.asOfLabel', { date: f.date(todayInput()) })} · ${
          warehouseName ?? t('reportsHub.stock.allWarehouses')
        }`,
        columns,
        rows: [
          ...visible.map((r) => ({
            cells: [
              r.sku,
              r.name,
              r.uom,
              { qty: r.qty },
              { money: r.avgCost },
              { money: r.stockValue },
              r.minQty === null ? '' : { qty: r.minQty },
              statusText(r),
            ],
          })),
          {
            kind: 'total' as const,
            cells: ['', t('reportsHub.total'), '', '', '', { money: totalValue }, '', ''],
          },
        ],
      }
    : null

  return (
    <ReportFrame
      id="stock-summary"
      title={t('reportsHub.report.stockSummary')}
      description={t('reportsHub.desc.stockSummary')}
      doc={doc}
      loading={loading}
      error={error}
      empty={!!data && all.length === 0}
      emptyText={t('reportsHub.stock.noItems')}
      onRefresh={reload}
      filters={
        <>
          <FilterField label={t('reportsHub.filter.warehouse')} htmlFor="stock-warehouse">
            <SelectInput
              id="stock-warehouse"
              value={warehouseId}
              onChange={setWarehouseId}
              testId="stock-warehouse"
              options={[
                { value: '', label: t('reportsHub.stock.allWarehouses') },
                ...warehouses.map((w) => ({ value: w.id, label: `${w.code} · ${w.name}` })),
              ]}
            />
          </FilterField>
          <FilterField label={t('reportsHub.filter.show')}>
            <FilterChips
              single
              value={filter}
              onChange={setFilter}
              allLabel={t('reportsHub.stock.all')}
              testId="stock-filter"
              options={[
                { value: 'low', label: t('reportsHub.stock.low'), count: lowCount },
                { value: 'empty', label: t('reportsHub.stock.out'), count: emptyCount },
              ]}
            />
          </FilterField>
          <span className="pb-1.5 text-xs text-muted-foreground">
            {t('reportsHub.stock.snapshot', { date: f.date(todayInput()) })}
          </span>
        </>
      }
    >
      {data && (
        <div className="flex flex-col gap-3 p-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <StatTile
              label={t('reportsHub.stock.totalValue')}
              value={<Money value={totalValue} />}
              testId="stock-total-value"
            />
            <StatTile label={t('reportsHub.stock.itemCount')} value={visible.length} />
            <StatTile
              label={t('reportsHub.stock.low')}
              value={lowCount}
              tone={lowCount > 0 ? 'warning' : 'default'}
            />
          </div>
          <ReportTable columns={columns} rows={rows} testId="stock-table" />
        </div>
      )}
    </ReportFrame>
  )
}

// ── PPN ────────────────────────────────────────────────────────────────────

const PPN_LISTS = ['invoices', 'creditNotes', 'bills', 'debitNotes'] as const
type PpnList = (typeof PPN_LISTS)[number]
const PPN_DOC_TYPE: Record<PpnList, string> = {
  invoices: 'sales_invoice',
  creditNotes: 'sales_credit_note',
  bills: 'vendor_bill',
  debitNotes: 'purchase_debit_note',
}

export function PpnView({ range, onRangeChange }: RangeReportProps) {
  const t = useT()
  const f = useFormatters()
  const { country } = useRegion()
  const isId = country === 'ID'
  const { navigate } = useRoute()
  const toast = useOptionalToast()?.toast ?? null
  const [list, setList] = useState<PpnList>('invoices')
  const [exporting, setExporting] = useState(false)
  const [exportResult, setExportResult] = useState<EfakturExportResult | null>(null)
  const epoch = rangeToEpoch(range)
  const { data, loading, error, reload } = useReportData<PpnSummaryReport>(
    JSON.stringify(epoch),
    async () => fromReport(await window.api.reportsPpnSummary(epoch))
  )

  const statusLabel = (s: 'payable' | 'overpaid' | 'nil') => t(`reportsHub.ppn.status.${s}`)
  const monthLabel = (key: string) => bucketLabel(key, 'month', f.locale, '')

  const onExport = async () => {
    setExporting(true)
    try {
      const res = await window.api.exportEfaktur(epoch)
      if (res.ok) {
        setExportResult(res)
      } else {
        toast?.({
          title: t('reportsHub.ppn.exportFailed'),
          description:
            res.code === 'EFAKTUR_NO_INVOICES'
              ? t('reportsHub.ppn.noInvoices')
              : res.code === 'EFAKTUR_NO_SELLER_NPWP'
                ? t('reportsHub.ppn.noSellerNpwp')
                : businessErrorMessage(t, res),
          variant: 'destructive',
        })
      }
    } catch (err) {
      toast?.({
        title: t('reportsHub.ppn.exportFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setExporting(false)
    }
  }

  const columns = [
    { header: t('reportsHub.col.month'), width: 'w-36' },
    { header: t('reportsHub.col.ppnOut'), align: 'right' as const },
    { header: t('reportsHub.col.ppnIn'), align: 'right' as const },
    { header: t('reportsHub.col.ppnNet'), align: 'right' as const },
    { header: t('reportsHub.col.ppnStatus'), width: 'w-32' },
  ]
  const rows: TableRow[] = data
    ? [
        ...data.months.map((m) => ({
          key: m.key,
          testId: `ppn-month-${m.key}`,
          cells: [
            monthLabel(m.key),
            <Money key="o" value={m.ppnKeluaran} />,
            <Money key="i" value={m.ppnMasukan} />,
            <Money key="n" value={m.net} className="font-semibold" />,
            <PpnStatus key="s" status={m.status} label={statusLabel(m.status)} />,
          ],
        })),
        {
          key: 'total',
          kind: 'total' as const,
          cells: [
            t('reportsHub.total'),
            <Money key="o" value={data.totals.ppnKeluaran} />,
            <Money key="i" value={data.totals.ppnMasukan} />,
            <Money key="n" value={data.totals.net} />,
            <PpnStatus
              key="s"
              status={data.totals.status}
              label={statusLabel(data.totals.status)}
            />,
          ],
        },
      ]
    : []

  const docRows = data?.[list] ?? []
  const docColumns = [
    { header: t('reportsHub.col.document'), width: 'w-48' },
    { header: t('reportsHub.col.date'), width: 'w-28' },
    {
      header: t(
        list === 'invoices' || list === 'creditNotes'
          ? 'reportsHub.col.customer'
          : 'reportsHub.col.supplier'
      ),
    },
    { header: t('reportsHub.col.npwp'), width: 'w-40' },
    { header: t('reportsHub.col.dpp'), align: 'right' as const, width: 'w-36' },
    { header: t('reportsHub.col.ppn'), align: 'right' as const, width: 'w-32' },
  ]
  const docTableRows: TableRow[] = docRows.map((d) => ({
    key: d.id,
    testId: `ppn-doc-${d.id}`,
    cells: [
      <LinkCell
        key="n"
        label={d.documentNumber ?? t(`reportsHub.docType.${PPN_DOC_TYPE[list]}`)}
        onOpen={() => openDocument(navigate, PPN_DOC_TYPE[list], d.id)}
      />,
      f.date(d.dateUtc),
      d.partyName,
      d.npwp ?? <span className="text-muted-foreground">{t('reportsHub.ppn.noNpwp')}</span>,
      <Money key="dpp" value={d.dpp} />,
      <Money key="ppn" value={d.ppn} />,
    ],
  }))
  const listCounts = useMemo(
    () =>
      Object.fromEntries(PPN_LISTS.map((l) => [l, data?.[l].length ?? 0])) as Record<
        PpnList,
        number
      >,
    [data]
  )

  const doc: ReportDoc | null = data
    ? {
        title: t('reportsHub.report.ppn'),
        subtitle: formatRangeLabel(range, f.locale),
        columns,
        rows: [
          ...data.months.map((m) => ({
            cells: [
              monthLabel(m.key),
              { money: m.ppnKeluaran },
              { money: m.ppnMasukan },
              { money: m.net },
              statusLabel(m.status),
            ],
          })),
          {
            kind: 'total' as const,
            cells: [
              t('reportsHub.total'),
              { money: data.totals.ppnKeluaran },
              { money: data.totals.ppnMasukan },
              { money: data.totals.net },
              statusLabel(data.totals.status),
            ],
          },
        ],
      }
    : null

  return (
    <ReportFrame
      id="ppn"
      title={t('reportsHub.report.ppn')}
      description={t('reportsHub.desc.ppn')}
      doc={doc}
      loading={loading}
      error={error}
      onRefresh={reload}
      extraActions={
        isId ? (
          <Button
            type="button"
            size="sm"
            onClick={() => void onExport()}
            disabled={exporting || loading}
            data-testid="ppn-export-efaktur"
          >
            <FileOutput className="size-3.5" aria-hidden />
            {exporting ? t('reportsHub.ppn.exporting') : t('reportsHub.ppn.exportEfaktur')}
          </Button>
        ) : undefined
      }
      filters={
        <FilterField label={t('reportsHub.filter.period')}>
          <DateRangePicker value={range} onChange={onRangeChange} testId="ppn-range" />
        </FilterField>
      }
    >
      {data && (
        <div className="flex flex-col gap-3 p-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <StatTile
              label={t('reportsHub.col.ppnOut')}
              value={<Money value={data.totals.ppnKeluaran} />}
            />
            <StatTile
              label={t('reportsHub.col.ppnIn')}
              value={<Money value={data.totals.ppnMasukan} />}
            />
            <StatTile
              label={t('reportsHub.col.ppnNet')}
              value={<Money value={data.totals.net} />}
              hint={statusLabel(data.totals.status)}
              tone={data.totals.status === 'payable' ? 'warning' : 'default'}
              testId="ppn-tile-net"
            />
          </div>
          <ReportTable columns={columns} rows={rows} testId="ppn-months" />
          <div className="flex flex-wrap items-center gap-2 pt-2">
            <h3 className="text-sm font-semibold">{t('reportsHub.ppn.documents')}</h3>
            <FilterChips
              single
              value={[list]}
              onChange={(v) => setList((v[0] as PpnList | undefined) ?? 'invoices')}
              allLabel={null}
              testId="ppn-list"
              options={PPN_LISTS.map((l) => ({
                value: l,
                label: t(`reportsHub.ppn.list.${l}`),
                count: listCounts[l],
              }))}
            />
          </div>
          {docRows.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">
              {t('reportsHub.emptyPeriod')}
            </p>
          ) : (
            <ReportTable columns={docColumns} rows={docTableRows} testId="ppn-docs" />
          )}
        </div>
      )}
      <EfakturExportDialog
        result={exportResult}
        onOpenChange={(open) => {
          if (!open) setExportResult(null)
        }}
      />
    </ReportFrame>
  )
}

function PpnStatus({ status, label }: { status: 'payable' | 'overpaid' | 'nil'; label: string }) {
  return (
    <span
      className={cn(
        'inline-flex whitespace-nowrap rounded-md border px-2 py-0.5 text-xs font-semibold',
        status === 'payable' &&
          'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-300',
        status === 'overpaid' &&
          'border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-800/60 dark:bg-blue-950/40 dark:text-blue-300',
        status === 'nil' && 'border-border bg-muted/60 text-muted-foreground'
      )}
      data-status={status}
    >
      {label}
    </span>
  )
}
