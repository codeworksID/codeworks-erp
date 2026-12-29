/**
 * BillDetailPage — `billDetail` route ({ id }).
 *
 * Header card (number, status incl. partial/overdue, supplier link, bill
 * date, due date, currency + locked rate, linked PO, totals with paid /
 * returned / balance and IDR equivalents), lines, payments (void), linked
 * documents (PO, payments, debit notes), attachments. Actions:
 *   draft   Ubah · Hapus · Posting
 *   posted  Catat Pembayaran (balance, today, bank) · Retur (debit note) · Batalkan
 *   paid    Retur
 *   always  Duplikat · Cetak / PDF (drafts print with their DRAFT status)
 */
import { DocumentPreviewModal } from '@renderer/components/document/DocumentPreviewModal'
import {
  AttachmentsPanel,
  DocumentHeaderCard,
  DocumentTotals,
  type DocumentTotalsRow,
  journalLinkedItems,
  type LinkedDocumentItem,
  LinkedDocuments,
  linesFromServer,
  RecordPaymentDialog,
} from '@renderer/components/documents'
import {
  DocumentLotsPanel,
  useDefaultWarehouseId,
  useDocumentLots,
  useLotRequiredLine,
} from '@renderer/components/documents/LotsDialog'
import { StatusBadge } from '@renderer/components/StatusBadge'
import { Button } from '@renderer/components/ui/button'
import { Card } from '@renderer/components/ui/card'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { supplierParty, toDocumentLines } from '@renderer/lib/documentModels'
import type { DocumentModel } from '@renderer/lib/documentTemplateEngine'
import { toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { useBreadcrumbLabel, useOptionalRoute, useRouteParams } from '@renderer/router'
import { baseCurrency } from '@renderer/state/Region'
import type {
  DebitNote,
  InventoryItem,
  JournalEntry,
  PaymentMade,
  PurchaseOrder,
  Supplier,
  VendorBill,
  VendorBillLine,
} from '@shared/ipc'
import {
  CheckCircle2,
  Copy,
  Pencil,
  Printer,
  Trash2,
  Truck,
  Undo2,
  Wallet,
  XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { BillForm } from './components/BillForm'
import { DebitNoteDialog } from './components/DebitNoteDialog'
import { DetailFrame } from './components/DetailFrame'
import { LinesTable } from './components/LinesTable'
import {
  billDate,
  daysOverdue,
  debitNoteDate,
  errorText,
  isOverdueBill,
  purchasingErrorMessage,
} from './components/purchasingUtils'
import { LandedCostDialog } from './LandedCostsTab'

type Mode = 'view' | 'edit' | 'duplicate'
type Pending = 'post' | 'void' | 'delete' | null

export function BillDetailPage({ billId }: { billId?: string } = {}) {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast ?? null
  const route = useOptionalRoute()
  const params = useRouteParams('billDetail')
  const id = billId ?? params.id ?? ''

  const [bill, setBill] = useState<VendorBill | null>(null)
  const [lines, setLines] = useState<VendorBillLine[]>([])
  const [payments, setPayments] = useState<PaymentMade[]>([])
  const [debitNotes, setDebitNotes] = useState<DebitNote[]>([])
  const [journals, setJournals] = useState<JournalEntry[]>([])
  const [po, setPo] = useState<PurchaseOrder | null>(null)
  const [items, setItems] = useState<InventoryItem[]>([])
  const [supplier, setSupplier] = useState<Supplier | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [mode, setMode] = useState<Mode>('view')
  const [pending, setPending] = useState<Pending>(null)
  const [voidPaymentId, setVoidPaymentId] = useState<string | null>(null)
  const [payOpen, setPayOpen] = useState(false)
  const [dnOpen, setDnOpen] = useState(false)
  const [preview, setPreview] = useState<DocumentModel | null>(null)
  const [postFail, setPostFail] = useState<string | null>(null)
  const [hasReceipt, setHasReceipt] = useState<boolean | null>(null)
  const [landedOpen, setLandedOpen] = useState(false)

  const load = useCallback(async () => {
    if (!id) {
      setError(t('purchasing.detail.notFound'))
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const res = await window.api.getVendorBill({ id })
      if (!res.ok) {
        setError(purchasingErrorMessage(t, res))
        return
      }
      const b = res.vendorBill
      setBill(b)
      setLines(res.lines)
      const [payRes, dnRes, supRes, itemRes, poRes, jeRes, recRes] = await Promise.all([
        window.api.listBillPayments({ billId: b.id }),
        window.api.listDebitNotes({ billId: b.id }),
        window.api.listSuppliers({}),
        window.api.listInventoryItems({}),
        b.purchaseOrderId
          ? window.api.getPurchaseOrder({ id: b.purchaseOrderId })
          : Promise.resolve(null),
        window.api.listJournalEntries
          ? window.api
              .listJournalEntries({ document: { docType: 'vendor_bill', docId: b.id } })
              .catch(() => null)
          : Promise.resolve(null),
        b.status === 'posted' || b.status === 'paid'
          ? window.api.call('receipts:list', {}).catch(() => null)
          : Promise.resolve(null),
      ])
      setPayments(payRes.payments)
      setDebitNotes(dnRes.debitNotes)
      setSupplier(supRes.suppliers.find((s) => s.id === b.supplierId))
      setItems(itemRes.items)
      setPo(poRes?.ok ? poRes.purchaseOrder : null)
      setJournals(jeRes?.ok ? jeRes.entries : [])
      setHasReceipt(
        recRes?.ok
          ? recRes.receipts.some((receipt) => receipt.status !== 'void' && receipt.billId === b.id)
          : b.status === 'posted' || b.status === 'paid'
            ? null
            : false
      )
    } catch (err) {
      setError(errorText(err))
    } finally {
      setLoading(false)
    }
  }, [id, t])

  useEffect(() => {
    void load()
  }, [load])

  const warehouseId = useDefaultWarehouseId()
  const draftBillId = bill?.status === 'draft' ? bill.id : null
  const storedLots = useDocumentLots('vendor_bill', draftBillId)
  const lotLines = lines.map((l) => {
    const item = items.find((i) => i.id === l.itemId)
    return {
      lineId: l.id,
      itemId: l.itemId,
      label: `${item?.sku ?? ''} · ${item?.name ?? l.itemId}`,
      qty: l.qty,
    }
  })
  const lotRequired = useLotRequiredLine(lotLines, postFail)

  const number = bill?.documentNumber ?? t('purchasing.form.draftNumber')
  useBreadcrumbLabel(bill ? `${t('route.billDetail')} ${number}` : null)

  const run = async (
    action: () => Promise<{ ok: boolean; code?: string; message?: string }>,
    success: string,
    onFail?: (message: string | null) => void
  ): Promise<boolean> => {
    setBusy(true)
    try {
      const res = await action()
      if (!res.ok) {
        onFail?.(res.message ?? null)
        toast?.({
          title: t('error.generic'),
          description: purchasingErrorMessage(t, res),
          variant: 'destructive',
        })
        return false
      }
      toast?.({ title: success })
      return true
    } catch (err) {
      toast?.({ title: t('error.generic'), description: errorText(err), variant: 'destructive' })
      return false
    } finally {
      setBusy(false)
    }
  }

  const print = () => {
    if (!bill) return
    setPreview({
      kind: 'vendor_bill',
      documentNumber: number,
      date: billDate(bill),
      dueDate: bill.dueAtUtc,
      referenceNumber: po?.documentNumber ?? null,
      status: bill.status,
      currencyCode: bill.currencyCode,
      party: supplierParty(supplier, bill.supplierId),
      lines: toDocumentLines(
        lines.map((l) => ({
          id: l.id,
          itemId: l.itemId,
          qty: l.qty,
          unitPrice: l.unitCost,
          taxRate: l.taxRate,
          lineTotal: l.lineTotal,
        })),
        items
      ),
      subtotal: bill.subtotal,
      taxAmount: bill.taxAmount,
      total: bill.total,
      amountPaid: bill.amountPaid,
      balanceDue: bill.balanceDue,
      ...(bill.currencyCode !== baseCurrency()
        ? {
            fx: {
              rate: bill.fxRateLocked,
              baseCurrency: baseCurrency(),
              totalBase: bill.totalBase ?? null,
              taxAmountBase: bill.taxAmountBase ?? null,
            },
          }
        : {}),
    })
  }

  if (bill && mode === 'edit') {
    return (
      <BillForm
        bill={bill}
        lines={lines}
        onCancel={() => setMode('view')}
        onSaved={() => {
          setMode('view')
          void load()
        }}
      />
    )
  }
  if (bill && mode === 'duplicate') {
    return (
      <BillForm
        initial={{
          supplierId: bill.supplierId,
          currencyCode: bill.currencyCode,
          pricesIncludeTax: bill.pricesIncludeTax === true,
          lines: linesFromServer(lines, items),
        }}
        onCancel={() => setMode('view')}
        onSaved={(saved, { andNew }) => {
          if (andNew) return
          if (route) route.navigate('billDetail', { id: saved.id })
          else setMode('view')
        }}
      />
    )
  }

  const status = bill?.status
  const balance = toDecimalSafe(bill?.balanceDue)
  const overdue = bill ? isOverdueBill(bill) : false
  const lateDays = bill ? daysOverdue(bill.dueAtUtc) : 0

  const actions = bill && (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={print}
        className="gap-1.5"
        data-testid="purchasing-bill-pdf"
      >
        <Printer className="h-4 w-4" />
        {t('purchasing.detail.print')}
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => setMode('duplicate')}
        className="gap-1.5"
        data-testid="bill-detail-duplicate"
      >
        <Copy className="h-4 w-4" />
        {t('purchasing.detail.duplicate')}
      </Button>
      {status === 'draft' && (
        <>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => setMode('edit')}
            className="gap-1.5"
            data-testid="bill-detail-edit"
          >
            <Pencil className="h-4 w-4" />
            {t('common.edit')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => setPending('delete')}
            className="gap-1.5 text-destructive hover:text-destructive"
            data-testid="bill-detail-delete"
          >
            <Trash2 className="h-4 w-4" />
            {t('common.delete')}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy}
            onClick={() => setPending('post')}
            className="gap-1.5"
            data-testid="purchasing-bill-post"
          >
            <CheckCircle2 className="h-4 w-4" />
            {t('purchasing.post')}
          </Button>
        </>
      )}
      {(status === 'posted' || status === 'paid') && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => setDnOpen(true)}
          className="gap-1.5"
          data-testid="bill-detail-debit-note"
        >
          <Undo2 className="h-4 w-4" />
          {t('purchasing.dn.createFromBill')}
        </Button>
      )}
      {(status === 'posted' || status === 'paid') && hasReceipt === false && bill && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => {
            if (route) {
              route.navigate('purchasing', {
                tab: 'landed',
                targetType: 'vendor_bill',
                targetId: bill.id,
              })
            } else {
              setLandedOpen(true)
            }
          }}
          className="gap-1.5"
          data-testid="bill-detail-add-landed-cost"
        >
          <Truck className="h-4 w-4" />
          {t('landed.add')}
        </Button>
      )}
      {status === 'posted' && (
        <>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => setPending('void')}
            className="gap-1.5 text-destructive hover:text-destructive"
            data-testid="purchasing-bill-void"
          >
            <XCircle className="h-4 w-4" />
            {t('purchasing.void')}
          </Button>
          {balance.gt(0) && (
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => setPayOpen(true)}
              className="gap-1.5"
              data-testid="purchasing-bill-record-payment"
            >
              <Wallet className="h-4 w-4" />
              {t('purchasing.detail.payBill')}
            </Button>
          )}
        </>
      )}
    </>
  )

  const linked: LinkedDocumentItem[] = []
  if (po) {
    linked.push({
      key: `po-${po.id}`,
      kind: 'purchaseOrder',
      number: po.documentNumber ?? po.id,
      status: po.status,
      rawStatus: true,
      amount: po.total,
      currency: po.currencyCode,
      date: po.issuedAtUtc ?? po.createdAt,
      onOpen: route ? () => route.navigate('poDetail', { id: po.id }) : undefined,
    })
  }
  for (const p of payments) {
    linked.push({
      key: `pay-${p.id}`,
      kind: 'payment',
      number: p.reference || p.method || t('purchasing.detail.payment'),
      status: p.voidedAtUtc ? 'void' : 'posted',
      rawStatus: true,
      amount: p.amount,
      currency: p.currencyCode,
      date: p.paidAtUtc,
    })
  }
  for (const d of debitNotes) {
    linked.push({
      key: `dn-${d.id}`,
      kind: 'debitNote',
      number: d.documentNumber ?? t('purchasing.form.draftNumber'),
      status: d.status,
      rawStatus: true,
      amount: d.total,
      currency: d.currencyCode,
      date: debitNoteDate(d),
      onOpen: route ? () => route.navigate('debitNoteDetail', { id: d.id }) : undefined,
    })
  }
  linked.push(
    ...journalLinkedItems(
      journals,
      t,
      route ? () => route.navigate('accounting', { tab: 'journal' }) : undefined
    )
  )

  const extraRows: DocumentTotalsRow[] = bill
    ? [
        ...(toDecimalSafe(bill.amountPaid).gt(0)
          ? [
              {
                label: t('purchasing.detail.paid'),
                value: bill.amountPaid,
                negative: true,
                testId: 'bill-detail-paid',
              },
            ]
          : []),
        ...(toDecimalSafe(bill.amountDebited).gt(0)
          ? [
              {
                label: t('purchasing.detail.returned'),
                value: bill.amountDebited ?? '0',
                negative: true,
                testId: 'bill-detail-returned',
              },
            ]
          : []),
        ...(bill.status !== 'draft' && bill.status !== 'void'
          ? [
              {
                label: t('purchasing.col.balance'),
                value: bill.balanceDue,
                emphasis: true,
                testId: 'bill-detail-balance',
              },
            ]
          : []),
      ]
    : []

  return (
    <DetailFrame
      title={bill ? `${t('route.billDetail')} ${number}` : t('route.billDetail')}
      actions={actions}
      loading={loading && !bill}
      error={error}
      onRetry={() => void load()}
      testId="bill-detail"
    >
      {bill && (
        <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_20rem]">
          <div className="flex min-w-0 flex-col gap-6">
            <DocumentHeaderCard
              typeLabel={t('purchasing.bill')}
              number={number}
              status={
                <StatusBadge
                  status={bill.status}
                  amountPaid={bill.amountPaid}
                  total={bill.total}
                  dueDate={bill.dueAtUtc}
                />
              }
              party={{
                label: t('purchasing.supplier'),
                name: bill.supplierName ?? supplier?.name ?? bill.supplierId,
                sub: supplier?.code,
                onOpen: route
                  ? () => route.navigate('supplierDetail', { id: bill.supplierId })
                  : undefined,
              }}
              facts={[
                { label: t('purchasing.form.billDate'), value: f.date(billDate(bill)) || '–' },
                {
                  label: t('purchasing.col.dueDate'),
                  testId: 'bill-detail-due',
                  value: (
                    <span className={cn(overdue && 'text-red-600 dark:text-red-400')}>
                      {f.date(bill.dueAtUtc) || '–'}
                      {overdue && (
                        <span className="ml-1 text-xs">
                          ({t('purchasing.detail.daysLate', { days: lateDays })})
                        </span>
                      )}
                    </span>
                  ),
                },
                { label: t('sales.currency'), value: bill.currencyCode },
                ...(bill.currencyCode !== baseCurrency()
                  ? [
                      {
                        label: t('purchasing.detail.rate'),
                        value: f.money(bill.fxRateLocked, baseCurrency()),
                      },
                    ]
                  : []),
                ...(po
                  ? [
                      {
                        label: t('purchasing.form.linkedPo'),
                        value: route ? (
                          <button
                            type="button"
                            className="font-mono text-primary hover:underline"
                            onClick={() => route.navigate('poDetail', { id: po.id })}
                          >
                            {po.documentNumber ?? po.id}
                          </button>
                        ) : (
                          (po.documentNumber ?? po.id)
                        ),
                      },
                    ]
                  : []),
              ]}
              totals={
                <DocumentTotals
                  currency={bill.currencyCode}
                  subtotal={bill.subtotal}
                  tax={bill.taxAmount}
                  total={bill.total}
                  extraRows={extraRows}
                  fx={{
                    currency: bill.currencyCode,
                    rate: bill.fxRateLocked,
                    rateSource: 'locked',
                    amounts: [
                      {
                        label: t('purchasing.taxAmount'),
                        amount: bill.taxAmount,
                        idr: bill.taxAmountBase ?? null,
                      },
                      {
                        label: t('purchasing.total'),
                        amount: bill.total,
                        idr: bill.totalBase ?? null,
                      },
                      {
                        label: t('purchasing.col.balance'),
                        amount: bill.balanceDue,
                        idr: bill.balanceDueBase ?? null,
                      },
                    ],
                    testId: 'purchasing-bill-detail-fx',
                  }}
                  testId="bill-detail-totals"
                />
              }
              notice={
                bill.status === 'draft' ? (
                  <p className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
                    {t('purchasing.detail.billDraftNotice')}
                  </p>
                ) : undefined
              }
              testId="bill-detail-header"
            />
            <LinesTable
              currency={bill.currencyCode}
              testId="bill-detail-lines"
              rows={lines.map((l) => {
                const item = items.find((i) => i.id === l.itemId)
                return {
                  key: l.id,
                  name: item?.name ?? l.itemId,
                  sub: item?.sku,
                  qty: l.qty,
                  unit: item?.uom,
                  unitCost: l.unitCost,
                  taxRate: l.taxRate,
                  amount: l.lineTotal,
                }
              })}
            />
            {bill.status === 'draft' && (
              <DocumentLotsPanel
                docType="vendor_bill"
                docId={draftBillId}
                warehouseId={warehouseId}
                direction="in"
                lines={lotLines}
                lotsByLine={storedLots.byLine}
                onLots={() => {
                  lotRequired.handled()
                  storedLots.reload()
                }}
                autoOpenLineId={lotRequired.lineId}
                testId="bill-detail-lots"
              />
            )}
            <PaymentsCard payments={payments} busy={busy} onVoid={(pid) => setVoidPaymentId(pid)} />
          </div>
          <div className="flex flex-col gap-4">
            <LinkedDocuments items={linked} testId="bill-detail-linked" />
            <AttachmentsPanel
              entity="vendor_bill"
              entityId={bill.id}
              testId="bill-detail-attachments"
            />
          </div>
        </div>
      )}

      {bill && (
        <>
          <RecordPaymentDialog
            open={payOpen}
            onOpenChange={setPayOpen}
            side="purchase"
            documentNumber={number}
            currency={bill.currencyCode}
            balance={bill.balanceDue}
            fxRate={bill.fxRateLocked}
            testId="purchasing-bill-payment"
            onSubmit={async (v) => {
              const ok = await run(
                () =>
                  window.api.recordPaymentMade({
                    supplierId: bill.supplierId,
                    billId: bill.id,
                    amount: v.amount,
                    currencyCode: bill.currencyCode,
                    paidAtUtc: v.paidAtUtc,
                    cashAccountCode: v.cashAccountCode,
                    ...(v.method ? { method: v.method } : {}),
                    ...(v.reference ? { reference: v.reference } : {}),
                  }),
                t('purchasing.paymentRecorded')
              )
              if (ok) void load()
              return ok
            }}
          />
          <DebitNoteDialog
            open={dnOpen}
            onOpenChange={setDnOpen}
            bill={bill}
            onCreated={(dn) => {
              if (route) route.navigate('debitNoteDetail', { id: dn.id })
              else void load()
            }}
          />
        </>
      )}

      <ConfirmDialog
        open={pending === 'post'}
        onOpenChange={(o) => !o && setPending(null)}
        title={t('purchasing.post')}
        description={t('purchasing.detail.confirmPostDesc')}
        confirmLabel={t('purchasing.post')}
        cancelLabel={t('common.cancel')}
        busy={busy}
        onConfirm={async () => {
          setPending(null)
          if (!bill) return
          setPostFail(null)
          const ok = await run(
            () => window.api.postVendorBill({ billId: bill.id }),
            t('purchasing.billPosted'),
            setPostFail
          )
          if (ok) await load()
        }}
        testId="purchasing-bill-confirm-post"
      />
      <ConfirmDialog
        open={pending === 'void'}
        onOpenChange={(o) => !o && setPending(null)}
        title={t('purchasing.void')}
        description={t('purchasing.detail.confirmVoidDesc')}
        confirmLabel={t('purchasing.void')}
        cancelLabel={t('common.cancel')}
        variant="destructive"
        busy={busy}
        onConfirm={async () => {
          setPending(null)
          if (!bill) return
          const ok = await run(
            () => window.api.voidVendorBill({ billId: bill.id }),
            t('purchasing.billVoided')
          )
          if (ok) await load()
        }}
        testId="purchasing-bill-confirm-void"
      />
      <ConfirmDialog
        open={pending === 'delete'}
        onOpenChange={(o) => !o && setPending(null)}
        title={t('purchasing.detail.deleteBill')}
        description={t('purchasing.detail.confirmDeleteBill')}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        variant="destructive"
        busy={busy}
        onConfirm={async () => {
          setPending(null)
          if (!bill) return
          const ok = await run(
            () => window.api.deleteVendorBill({ billId: bill.id }),
            t('purchasing.detail.billDeleted')
          )
          if (ok) route?.navigate('purchasing')
        }}
        testId="purchasing-bill-confirm-delete"
      />
      <ConfirmDialog
        open={voidPaymentId !== null}
        onOpenChange={(o) => !o && setVoidPaymentId(null)}
        title={t('payments.void')}
        description={t('purchasing.detail.confirmVoidPayment')}
        confirmLabel={t('payments.confirmVoid')}
        cancelLabel={t('common.cancel')}
        variant="destructive"
        busy={busy}
        onConfirm={async () => {
          const pid = voidPaymentId
          setVoidPaymentId(null)
          if (!pid) return
          const ok = await run(
            () => window.api.voidPaymentMade({ paymentId: pid }),
            t('payments.voidedToast')
          )
          if (ok) await load()
        }}
        testId="purchasing-bill-confirm-void-payment"
      />
      {landedOpen && bill && (
        <LandedCostDialog
          mode="create"
          prefill={{ targetType: 'vendor_bill', targetId: bill.id }}
          onClose={() => setLandedOpen(false)}
          onChanged={() => void load()}
        />
      )}
      <DocumentPreviewModal
        open={preview !== null}
        onOpenChange={(o) => !o && setPreview(null)}
        document={preview}
      />
    </DetailFrame>
  )
}

function PaymentsCard({
  payments,
  busy,
  onVoid,
}: {
  payments: readonly PaymentMade[]
  busy: boolean
  onVoid: (paymentId: string) => void
}) {
  const t = useT()
  const f = useFormatters()
  return (
    <Card className="flex flex-col gap-3 p-5" data-testid="purchasing-bill-payments">
      <h2 className="text-base font-semibold">{t('payments.title')}</h2>
      {payments.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('purchasing.detail.noPayments')}</p>
      ) : (
        <ul className="flex flex-col divide-y text-sm">
          {payments.map((p) => {
            const voided = p.voidedAtUtc !== null && p.voidedAtUtc !== undefined
            const account =
              p.cashAccountCode === '1100'
                ? t('purchasing.detail.accountCash')
                : p.cashAccountCode === '1110'
                  ? t('purchasing.detail.accountBank')
                  : null
            return (
              <li
                key={p.id}
                className="flex items-center justify-between gap-3 py-2"
                data-testid={`purchasing-bill-payment-${p.id}`}
              >
                <div
                  className={cn(
                    'flex min-w-0 flex-col',
                    voided && 'text-muted-foreground line-through'
                  )}
                >
                  <span className="font-medium tabular-nums">
                    {f.money(p.amount, p.currencyCode)}
                  </span>
                  <span className="truncate text-xs text-muted-foreground">
                    {[f.date(p.paidAtUtc), account, p.method, p.reference]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </div>
                {voided ? (
                  <StatusBadge status="void" raw />
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="text-destructive hover:text-destructive"
                    disabled={busy}
                    onClick={() => onVoid(p.id)}
                    data-testid={`purchasing-bill-payment-void-${p.id}`}
                  >
                    {t('payments.void')}
                  </Button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </Card>
  )
}
