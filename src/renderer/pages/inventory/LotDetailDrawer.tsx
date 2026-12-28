/**
 * LotDetailDrawer — one lot's per-warehouse levels plus its movement
 * trace (`lots:trace`, D8), with a Customers / Suppliers / All toggle on
 * the trace and document numbers that link to their detail page where a
 * route exists.
 */

import * as DialogPrimitive from '@radix-ui/react-dialog'
import { Badge } from '@renderer/components/ui/badge'
import { FilterChips } from '@renderer/components/ui/filter-chips'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@renderer/components/ui/table'
import { useT } from '@renderer/i18n/LocaleProvider'
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { docRouteFor, openDocument } from '@renderer/pages/reports/reportUtils'
import { DateCell, QtyCell } from '@renderer/pages/shared/Field'
import { useOptionalRoute } from '@renderer/router'
import type { LotDetail, TraceRow } from '@shared/ipc-modules/stock'
import { AlertTriangle, Boxes, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  inventoryErrorMessage,
  moduleCall,
  movementTypeLabel,
  useWarehouseLabel,
} from './inventoryShared'
import { LotStatusBadge } from './LotsTab'

interface TraceState {
  loading: boolean
  error: string | null
  lot: LotDetail | null
  movements: TraceRow[]
}

/** Party filter of the trace toggle ('all' = no filter). */
type PartyFilter = 'customer' | 'supplier' | 'all'

const EMPTY: TraceState = { loading: false, error: null, lot: null, movements: [] }

export interface LotDetailDrawerProps {
  /** Lot to show; null keeps the drawer closed. */
  lotId: string | null
  onClose: () => void
}

export function LotDetailDrawer({ lotId, onClose }: LotDetailDrawerProps) {
  const t = useT()
  const f = useFormatters()
  const route = useOptionalRoute()
  const warehouseLabel = useWarehouseLabel()
  const [state, setState] = useState<TraceState>(EMPTY)
  const [party, setParty] = useState<PartyFilter>('all')
  // A trace that answers for an older lotId must not overwrite the new lot.
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    if (!lotId) {
      setState(EMPTY)
      return
    }
    setState({ ...EMPTY, loading: true })
    setParty('all')
    const call = moduleCall()
    if (!call) {
      setState({ ...EMPTY, error: t('stock.lot.traceUnavailable') })
      return
    }
    let next: TraceState | null = null
    try {
      const res = await call('lots:trace', { lotId })
      if (seq === loadSeq.current) {
        next = res.ok
          ? { loading: false, error: null, lot: res.lot, movements: res.movements }
          : { ...EMPTY, error: inventoryErrorMessage(t, res) }
      }
    } catch (err) {
      if (seq === loadSeq.current) {
        next = { ...EMPTY, error: plainError(err) }
      }
    } finally {
      // Settle the loading flag for the latest request only.
      if (seq === loadSeq.current) {
        setState(next ?? ((prev) => ({ ...prev, loading: false })))
      }
    }
  }, [lotId, t])

  useEffect(() => {
    void load()
    return () => {
      loadSeq.current += 1
    }
  }, [load])

  const movements = useMemo(() => {
    const kept = state.movements.filter((m) => party === 'all' || m.partyType === party)
    // Trace rows carry no id, so the key is their content; a suffix keeps
    // two otherwise identical movements distinct.
    const seen = new Map<string, number>()
    return kept.map((row) => {
      const base = `${row.tsUtc}|${row.refType}|${row.refId}|${row.warehouseCode}|${row.qtyIn}|${row.qtyOut}`
      const n = (seen.get(base) ?? 0) + 1
      seen.set(base, n)
      return { row, key: n === 1 ? base : `${base}|${n}` }
    })
  }, [party, state.movements])
  const lot = state.lot
  const open = lotId !== null

  /** Document number cell: a link when the ref type has a detail route. */
  const docCell = (row: TraceRow) => {
    if (!row.documentNumber) return <span className="text-muted-foreground">–</span>
    if (!route || !row.refId || !docRouteFor(row.refType)) return row.documentNumber
    const refType = row.refType
    const refId = row.refId
    return (
      <button
        type="button"
        className="font-mono text-xs text-primary underline-offset-4 hover:underline"
        onClick={() => {
          openDocument(route.navigate, refType, refId)
          onClose()
        }}
        data-testid={`lot-trace-doc-${row.documentNumber}`}
      >
        {row.documentNumber}
      </button>
    )
  }

  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/30 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          className="fixed inset-y-0 right-0 z-50 flex w-full max-w-xl flex-col border-l bg-background shadow-2xl outline-none data-[state=open]:animate-in data-[state=open]:slide-in-from-right"
          data-testid="lot-detail-drawer"
          aria-describedby={undefined}
        >
          <div className="flex items-start justify-between gap-3 border-b px-5 py-4">
            <div className="min-w-0">
              <p className="flex items-center gap-1.5 text-xs font-medium text-primary">
                <Boxes className="size-3.5" aria-hidden />
                {t('stock.lot.title')}
              </p>
              <DialogPrimitive.Title className="mt-0.5 truncate font-mono text-lg font-semibold">
                {lot?.lotNo ?? t('stock.lot.loading')}
              </DialogPrimitive.Title>
              {lot && (
                <p
                  className="mt-0.5 truncate text-sm text-muted-foreground"
                  data-testid="lot-detail-item"
                >
                  {lot.itemName} ({lot.sku})
                </p>
              )}
            </div>
            <DialogPrimitive.Close
              className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={t('common.close')}
              data-testid="lot-detail-close"
            >
              <X className="size-4" />
            </DialogPrimitive.Close>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
            {state.error && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
                data-testid="lot-detail-error"
              >
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                {state.error}
              </div>
            )}

            {state.loading && !lot && (
              <div
                className="flex flex-col gap-2"
                aria-busy="true"
                data-testid="lot-detail-loading"
              >
                {[0, 1, 2].map((i) => (
                  <div key={i} className="h-9 skeleton rounded-md" />
                ))}
              </div>
            )}

            {lot && (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <LotStatusBadge status={lot.status} />
                  <Badge variant="outline" data-testid="lot-detail-qty">
                    {t('stock.lot.totalQty')}: {f.qty(lot.qty)}
                  </Badge>
                  <Badge variant="outline" data-testid="lot-detail-expiry">
                    {t('stock.lots.colExpiry')}: <DateCell value={lot.expiryDate} />
                  </Badge>
                  <Badge variant="outline" data-testid="lot-detail-mfg">
                    {t('stock.lots.colMfg')}: <DateCell value={lot.mfgDate} />
                  </Badge>
                </div>

                <section className="flex flex-col gap-2">
                  <h2 className="text-xs font-semibold text-muted-foreground">
                    {t('stock.lot.levels')}
                  </h2>
                  <Table data-testid="lot-levels-table">
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('inventory.warehouse')}</TableHead>
                        <TableHead className="text-right">{t('stock.lots.colQty')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {lot.levels.map((level) => (
                        <TableRow
                          key={level.warehouseId}
                          data-testid={`lot-level-${level.warehouseCode}`}
                        >
                          <TableCell>
                            {warehouseLabel(level.warehouseName) || level.warehouseCode}
                          </TableCell>
                          <TableCell>
                            <QtyCell value={level.qty} />
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </section>

                <section className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-xs font-semibold text-muted-foreground">
                      {t('stock.lot.trace')}
                    </h2>
                    <FilterChips
                      options={[
                        { value: 'customer', label: t('stock.lot.partyCustomers') },
                        { value: 'supplier', label: t('stock.lot.partySuppliers') },
                      ]}
                      value={party === 'all' ? [] : [party]}
                      onChange={(next) => setParty((next[0] as PartyFilter | undefined) ?? 'all')}
                      allLabel={t('stock.lot.partyAll')}
                      single
                      testId="lot-trace-party"
                      ariaLabel={t('stock.lot.trace')}
                    />
                  </div>
                  <Table data-testid="lot-trace-table">
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('stock.lot.traceDate')}</TableHead>
                        <TableHead>{t('stock.lot.traceMovement')}</TableHead>
                        <TableHead>{t('stock.lot.traceDocument')}</TableHead>
                        <TableHead>{t('stock.lot.traceParty')}</TableHead>
                        <TableHead className="text-right">{t('stock.lot.traceIn')}</TableHead>
                        <TableHead className="text-right">{t('stock.lot.traceOut')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {movements.map(({ row, key }, i) => (
                        <TableRow key={key} data-testid={`lot-trace-row-${i}`}>
                          <TableCell>
                            <DateCell value={row.tsUtc} withTime />
                          </TableCell>
                          <TableCell className="whitespace-nowrap">
                            {movementTypeLabel(t, row.refType)}
                            <span className="block font-mono text-xs text-muted-foreground">
                              {row.warehouseCode}
                            </span>
                          </TableCell>
                          <TableCell>{docCell(row)}</TableCell>
                          <TableCell className="max-w-[9rem] truncate">
                            {row.partyName ?? <span className="text-muted-foreground">–</span>}
                          </TableCell>
                          <TableCell>
                            <QtyCell value={row.qtyIn} />
                          </TableCell>
                          <TableCell>
                            <QtyCell value={row.qtyOut} />
                          </TableCell>
                        </TableRow>
                      ))}
                      {movements.length === 0 && (
                        <TableRow>
                          <TableCell
                            colSpan={6}
                            className="py-6 text-center text-sm text-muted-foreground"
                            data-testid="lot-trace-empty"
                          >
                            {t('stock.lot.traceEmpty')}
                          </TableCell>
                        </TableRow>
                      )}
                    </TableBody>
                  </Table>
                </section>
              </>
            )}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
