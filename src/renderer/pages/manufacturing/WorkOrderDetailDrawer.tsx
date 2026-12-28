/**
 * WorkOrderDetailDrawer — one work order in full (D6-D11).
 *
 * Shows the item, warehouse, quantities, dates, the material requirements
 * with their consumed/scrap quantities and lots, the cost breakdown, the
 * parent and child links, and the actions the status allows:
 *   - draft     → Edit · Explode · Complete · Delete
 *   - completed → Void
 *   - void      → nothing (read-only)
 */

import * as DialogPrimitive from '@radix-ui/react-dialog'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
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
import { DateCell, MoneyCell, QtyCell } from '@renderer/pages/shared/Field'
import { AlertTriangle, Boxes, Factory, Network, Pencil, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { CompleteWorkOrderDialog } from './CompleteWorkOrderDialog'
import {
  manufacturingCall,
  manufacturingErrorMessage,
  type WorkOrder,
  WorkOrderStatusBadge,
} from './manufacturingShared'

interface DrawerState {
  loading: boolean
  error: string | null
  workOrder: WorkOrder | null
}

const EMPTY: DrawerState = { loading: false, error: null, workOrder: null }

export interface WorkOrderDetailDrawerProps {
  /** The work order to show; null keeps the drawer closed. */
  workOrderId: string | null
  onClose: () => void
  /** Opens the draft editor for `id`. */
  onEdit: (id: string) => void
  /** A successful action: its translated title and the document number. */
  onChanged: (message: string, sku?: string) => void
  /** A refused action. */
  onFailed: (res: { code?: string | undefined; message?: string | undefined }) => void
}

export function WorkOrderDetailDrawer({
  workOrderId,
  onClose,
  onEdit,
  onChanged,
  onFailed,
}: WorkOrderDetailDrawerProps) {
  const t = useT()
  const f = useFormatters()
  const call = manufacturingCall()
  const [state, setState] = useState<DrawerState>(EMPTY)
  const [completing, setCompleting] = useState(false)
  /** 'explode' | 'void' | 'delete' while its confirm dialog is open. */
  const [confirm, setConfirm] = useState<'explode' | 'void' | 'delete' | null>(null)
  const [busy, setBusy] = useState(false)
  // An answer for an older work order must not overwrite the new one.
  const loadSeq = useRef(0)

  const open = workOrderId !== null

  const load = useCallback(
    async (id: string) => {
      const seq = ++loadSeq.current
      if (!call) {
        setState({ ...EMPTY, error: t('manufacturing.workOrders.unavailable') })
        return
      }
      setState({ ...EMPTY, loading: true })
      try {
        const res = await call('workOrders:get', { id })
        if (seq !== loadSeq.current) return
        setState(
          res.ok
            ? { loading: false, error: null, workOrder: res.workOrder }
            : { ...EMPTY, error: manufacturingErrorMessage(t, res) }
        )
      } catch (err) {
        if (seq !== loadSeq.current) return
        setState({ ...EMPTY, error: plainError(err) })
      }
    },
    [call, t]
  )

  useEffect(() => {
    if (!workOrderId) {
      loadSeq.current += 1
      setState(EMPTY)
      return
    }
    void load(workOrderId)
    return () => {
      loadSeq.current += 1
    }
  }, [load, workOrderId])

  const workOrder = state.workOrder

  /** Run an action, then reload (or close, for delete). */
  const act = useCallback(
    async (
      action: 'explode' | 'void' | 'delete',
      run: () => Promise<{ ok: true } | { ok: false; code?: string; message?: string }>
    ) => {
      if (!workOrder) return
      setBusy(true)
      try {
        const res = await run()
        if (!res.ok) {
          onFailed(res)
          return
        }
        setConfirm(null)
        if (action === 'delete') {
          onChanged(t('manufacturing.workOrders.deleted'), workOrder.documentNumber)
          onClose()
          return
        }
        onChanged(
          action === 'explode'
            ? t('manufacturing.workOrders.exploded')
            : t('manufacturing.workOrders.voided'),
          workOrder.documentNumber
        )
        void load(workOrder.id)
      } finally {
        setBusy(false)
      }
    },
    [load, onChanged, onClose, onFailed, t, workOrder]
  )

  if (!open) return null

  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/30 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          className="fixed inset-y-0 right-0 z-50 flex w-full max-w-2xl flex-col border-l bg-background shadow-2xl outline-none data-[state=open]:animate-in data-[state=open]:slide-in-from-right"
          data-testid="work-order-detail-drawer"
          aria-describedby={undefined}
        >
          <div className="flex items-start justify-between gap-3 border-b px-5 py-4">
            <div className="min-w-0">
              <p className="flex items-center gap-1.5 text-xs font-medium text-primary">
                <Factory className="size-3.5" aria-hidden />
                {t('manufacturing.workOrders.title')}
              </p>
              <DialogPrimitive.Title className="mt-0.5 truncate font-mono text-lg font-semibold">
                {workOrder?.documentNumber ?? t('common.loading')}
              </DialogPrimitive.Title>
              {workOrder && (
                <p
                  className="mt-0.5 truncate text-sm text-muted-foreground"
                  data-testid="work-order-detail-item"
                >
                  {workOrder.itemName} ({workOrder.sku})
                </p>
              )}
            </div>
            <div className="flex items-center gap-2">
              {workOrder && <WorkOrderStatusBadge status={workOrder.status} />}
              <DialogPrimitive.Close
                className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label={t('common.close')}
                data-testid="work-order-detail-close"
              >
                <X className="size-5" aria-hidden />
              </DialogPrimitive.Close>
            </div>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
            {state.error && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
                data-testid="work-order-detail-error"
              >
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                {state.error}
              </div>
            )}

            {state.loading && !workOrder && (
              <div
                className="flex flex-col gap-2"
                aria-busy="true"
                data-testid="work-order-loading"
              >
                {[0, 1, 2].map((i) => (
                  <div key={i} className="h-9 skeleton rounded-md" />
                ))}
              </div>
            )}

            {workOrder && (
              <>
                <dl className="grid gap-2 sm:grid-cols-2" data-testid="work-order-detail-summary">
                  <SummaryRow label={t('manufacturing.workOrders.warehouse')}>
                    {workOrder.warehouseCode}
                  </SummaryRow>
                  <SummaryRow label={t('manufacturing.workOrders.qty')} unit={workOrder.uom}>
                    {f.qty(workOrder.qty)}
                  </SummaryRow>
                  <SummaryRow label={t('manufacturing.workOrders.producedQty')}>
                    {workOrder.producedQty === null ? '–' : f.qty(workOrder.producedQty)}
                  </SummaryRow>
                  <SummaryRow label={t('manufacturing.workOrders.issuedAt')}>
                    <DateCell value={workOrder.issuedAtUtc} />
                  </SummaryRow>
                  <SummaryRow label={t('manufacturing.workOrders.dueAt')}>
                    <DateCell value={workOrder.dueAtUtc} />
                  </SummaryRow>
                  <SummaryRow label={t('manufacturing.workOrders.completedAt')}>
                    <DateCell value={workOrder.completedAtUtc} />
                  </SummaryRow>
                </dl>

                {workOrder.note && (
                  <p
                    className="rounded-md border bg-muted/30 px-3 py-2 text-sm"
                    data-testid="work-order-note-text"
                  >
                    {workOrder.note}
                  </p>
                )}

                <Links
                  label={t('manufacturing.workOrders.parent')}
                  ids={workOrder.parentWorkOrderId === null ? [] : [workOrder.parentWorkOrderId]}
                  emptyText={t('manufacturing.workOrders.noParent')}
                  testId="work-order-parent"
                  onOpen={(id) => void load(id)}
                />
                <Links
                  label={t('manufacturing.workOrders.children')}
                  ids={workOrder.childIds}
                  emptyText={t('manufacturing.workOrders.noChildren')}
                  testId="work-order-children"
                  onOpen={(id) => void load(id)}
                />

                <section className="flex flex-col gap-2">
                  <h2 className="text-xs font-semibold text-muted-foreground">
                    {t('manufacturing.workOrders.materials')}
                  </h2>
                  {workOrder.materials.length === 0 ? (
                    <p
                      className="text-sm text-muted-foreground"
                      data-testid="work-order-no-materials"
                    >
                      {t('manufacturing.workOrders.materialsEmpty')}
                    </p>
                  ) : (
                    <Table data-testid="work-order-materials-table">
                      <TableHeader>
                        <TableRow>
                          <TableHead>{t('manufacturing.workOrders.colItem')}</TableHead>
                          <TableHead className="text-right">
                            {t('manufacturing.workOrders.requiredQty')}
                          </TableHead>
                          <TableHead className="text-right">
                            {t('manufacturing.workOrders.consumedQty')}
                          </TableHead>
                          <TableHead className="text-right">
                            {t('manufacturing.workOrders.scrapQty')}
                          </TableHead>
                          <TableHead>{t('manufacturing.workOrders.lots')}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {workOrder.materials.map((material, index) => (
                          <TableRow
                            key={material.id}
                            data-testid={`work-order-material-row-${index}`}
                          >
                            <TableCell>
                              <span className="block truncate">{material.itemName}</span>
                              <span className="block font-mono text-xs text-muted-foreground">
                                {material.sku}
                              </span>
                            </TableCell>
                            <TableCell>
                              <QtyCell value={material.requiredQty} unit={material.uom} />
                            </TableCell>
                            <TableCell>
                              <QtyCell value={material.consumedQty} />
                            </TableCell>
                            <TableCell>
                              <QtyCell value={material.scrapQty} />
                            </TableCell>
                            <TableCell>
                              {material.lots.length === 0 ? (
                                <span className="text-muted-foreground">–</span>
                              ) : (
                                <span className="flex flex-wrap gap-1">
                                  {material.lots.map((lot) => (
                                    <Badge
                                      key={lot.lotNo}
                                      variant="outline"
                                      data-testid={`work-order-material-lot-${index}-${lot.lotNo}`}
                                    >
                                      <Boxes className="size-3" aria-hidden />
                                      {lot.lotNo} · {f.qty(lot.qty)}
                                    </Badge>
                                  ))}
                                </span>
                              )}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}
                </section>

                {workOrder.outputLots.length > 0 && (
                  <section className="flex flex-col gap-2">
                    <h2 className="text-xs font-semibold text-muted-foreground">
                      {t('manufacturing.workOrders.outputLots')}
                    </h2>
                    <div className="flex flex-wrap gap-1" data-testid="work-order-output-lots">
                      {workOrder.outputLots.map((lot) => (
                        <Badge
                          key={lot.lotNo}
                          variant="outline"
                          data-testid={`work-order-output-lot-${lot.lotNo}`}
                        >
                          <Boxes className="size-3" aria-hidden />
                          {lot.lotNo} · {f.qty(lot.qty)}
                        </Badge>
                      ))}
                    </div>
                  </section>
                )}

                <section className="flex flex-col gap-2">
                  <h2 className="text-xs font-semibold text-muted-foreground">
                    {t('manufacturing.workOrders.costs')}
                  </h2>
                  <Table data-testid="work-order-costs-table">
                    <TableBody>
                      <CostRow label={t('manufacturing.workOrders.materialCost')}>
                        <MoneyCell value={workOrder.materialCost} />
                      </CostRow>
                      <CostRow label={t('manufacturing.workOrders.labourCost')}>
                        <MoneyCell value={workOrder.labourCost} />
                      </CostRow>
                      <CostRow label={t('manufacturing.workOrders.overheadCost')}>
                        <MoneyCell value={workOrder.overheadCost} />
                      </CostRow>
                      <CostRow label={t('manufacturing.workOrders.scrapCost')}>
                        <MoneyCell value={workOrder.scrapCost} />
                      </CostRow>
                      <CostRow label={t('manufacturing.workOrders.totalCost')} strong>
                        <MoneyCell value={workOrder.totalCost} />
                      </CostRow>
                      <CostRow label={t('manufacturing.workOrders.unitCost')} strong>
                        <MoneyCell value={workOrder.unitCost} />
                      </CostRow>
                    </TableBody>
                  </Table>
                </section>
              </>
            )}
          </div>

          {workOrder && (
            <div className="flex flex-wrap items-center justify-end gap-2 border-t px-5 py-3">
              {workOrder.status === 'draft' && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onEdit(workOrder.id)}
                    data-testid="work-order-edit"
                  >
                    <Pencil className="size-4" aria-hidden />
                    {t('manufacturing.workOrders.edit')}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setConfirm('explode')}
                    data-testid="work-order-explode"
                  >
                    <Network className="size-4" aria-hidden />
                    {t('manufacturing.workOrders.explode')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => setCompleting(true)}
                    data-testid="work-order-complete"
                  >
                    {t('manufacturing.workOrders.complete')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="text-destructive hover:text-destructive"
                    onClick={() => setConfirm('delete')}
                    data-testid="work-order-delete"
                  >
                    <Trash2 className="size-4" aria-hidden />
                    {t('manufacturing.workOrders.delete')}
                  </Button>
                </>
              )}
              {workOrder.status === 'completed' && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setConfirm('void')}
                  data-testid="work-order-void"
                >
                  {t('manufacturing.workOrders.void')}
                </Button>
              )}
            </div>
          )}

          {workOrder && completing && (
            <CompleteWorkOrderDialog
              workOrder={workOrder}
              onClose={() => setCompleting(false)}
              onCompleted={(completed) => {
                setCompleting(false)
                onChanged(t('manufacturing.workOrders.completed'), completed.documentNumber)
                void load(completed.id)
              }}
            />
          )}

          <ConfirmDialog
            open={confirm !== null}
            onOpenChange={(next) => !next && setConfirm(null)}
            title={t(`manufacturing.workOrders.confirm.${confirm ?? 'explode'}.title`)}
            description={t(`manufacturing.workOrders.confirm.${confirm ?? 'explode'}.body`, {
              number: workOrder?.documentNumber ?? '',
            })}
            confirmLabel={t(`manufacturing.workOrders.${confirm ?? 'explode'}`)}
            variant={confirm === 'void' || confirm === 'delete' ? 'destructive' : 'default'}
            busy={busy}
            onConfirm={async () => {
              if (!workOrder || !call || confirm === null) return
              if (confirm === 'explode') {
                await act('explode', () => call('workOrders:explode', { id: workOrder.id }))
                return
              }
              if (confirm === 'void') {
                await act('void', () => call('workOrders:void', { id: workOrder.id }))
                return
              }
              await act('delete', () => call('workOrders:delete', { id: workOrder.id }))
            }}
            testId="work-order-confirm"
          />
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

/** One label/value pair of the summary grid. */
function SummaryRow({
  label,
  unit,
  children,
}: {
  label: string
  unit?: string | undefined
  children: React.ReactNode
}) {
  return (
    <div className="flex items-baseline justify-between gap-2 border-b border-border/60 pb-1">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm font-medium tabular-nums">
        {children}
        {unit && <span className="ml-1 text-xs font-normal text-muted-foreground">{unit}</span>}
      </dd>
    </div>
  )
}

/** One row of the cost table. */
function CostRow({
  label,
  strong,
  children,
}: {
  label: string
  strong?: boolean | undefined
  children: React.ReactNode
}) {
  return (
    <TableRow>
      <TableCell className={strong ? 'font-semibold' : 'text-muted-foreground'}>{label}</TableCell>
      <TableCell className="text-right">{children}</TableCell>
    </TableRow>
  )
}

/** Parent / child work-order links: ids are opened in this same drawer. */
function Links({
  label,
  ids,
  emptyText,
  testId,
  onOpen,
}: {
  label: string
  ids: readonly string[]
  emptyText: string
  testId: string
  onOpen: (id: string) => void
}) {
  const t = useT()
  const call = manufacturingCall()
  const [labels, setLabels] = useState<Record<string, string>>({})
  // `ids` arrives as a fresh array literal per render, so the effect keys
  // off its joined form instead: one lookup pass per link set, never a loop.
  const idsKey = ids.join('|')

  useEffect(() => {
    if (!call || idsKey === '') return
    const wanted = idsKey.split('|')
    let cancelled = false
    void (async () => {
      const next: Record<string, string> = {}
      for (const id of wanted) {
        try {
          const res = await call('workOrders:get', { id })
          if (res.ok) next[id] = res.workOrder.documentNumber
        } catch {
          // An unreadable link keeps showing its id.
        }
      }
      if (!cancelled) setLabels(next)
    })()
    return () => {
      cancelled = true
    }
  }, [call, idsKey])

  return (
    <div className="flex flex-col gap-1" data-testid={testId}>
      <span className="text-xs font-semibold text-muted-foreground">{label}</span>
      {ids.length === 0 ? (
        <span className="text-sm text-muted-foreground">{emptyText}</span>
      ) : (
        <span className="flex flex-wrap gap-1">
          {ids.map((id) => (
            <Button
              key={id}
              type="button"
              variant="outline"
              size="sm"
              className="font-mono text-xs"
              onClick={() => onOpen(id)}
              data-testid={`${testId}-${id}`}
            >
              <Network className="size-3.5" aria-hidden />
              {labels[id] ?? t('common.view')}
            </Button>
          ))}
        </span>
      )}
    </div>
  )
}
