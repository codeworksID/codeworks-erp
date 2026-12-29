/**
 * PoDetailPage — `poDetail` route ({ id }).
 *
 * Header card (number, status, supplier link, date, currency, totals),
 * server lines, linked bills, attachments and the status actions:
 *   draft      Ubah · Hapus · Batalkan PO · Kirim
 *   sent       Ubah · Batalkan PO · Konfirmasi
 *   confirmed  Ubah · Batalkan PO · Buat Tagihan (prefilled from the PO's server lines)
 *   received goods are billed from their receipt instead: one click makes the
 *   bill of the oldest receipt without one
 *   always     Duplikat · Cetak / PDF
 * Edit / duplicate / create-bill render the full-page forms in place; after
 * saving the user lands on the saved document.
 */
import { DocumentPreviewModal } from '@renderer/components/document/DocumentPreviewModal'
import {
  AttachmentsPanel,
  DocumentHeaderCard,
  DocumentTotals,
  type LinkedDocumentItem,
  LinkedDocuments,
  linesFromServer,
  OrderProgress,
} from '@renderer/components/documents'
import { MailLogList } from '@renderer/components/mail/MailLogList'
import { StatusBadge } from '@renderer/components/StatusBadge'
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { supplierParty, toDocumentLines } from '@renderer/lib/documentModels'
import type { DocumentModel } from '@renderer/lib/documentTemplateEngine'
import { useFormatters } from '@renderer/lib/format'
import { StatusPill } from '@renderer/pages/commerce/kit'
import { useBreadcrumbLabel, useOptionalRoute, useRouteParams } from '@renderer/router'
import type {
  DocumentLine,
  InventoryItem,
  PurchaseOrder,
  PurchaseOrderStatus,
  Supplier,
  VendorBill,
} from '@shared/ipc'
import type { ReceiptInfo } from '@shared/ipc-modules/fulfilment'
import {
  CheckCircle2,
  Copy,
  PackageCheck,
  Pencil,
  Printer,
  Receipt,
  Send,
  Trash2,
  XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { BillForm } from './components/BillForm'
import { DetailFrame } from './components/DetailFrame'
import { LinesTable } from './components/LinesTable'
import { PoForm } from './components/PoForm'
import { billDate, errorText, poDate, purchasingErrorMessage } from './components/purchasingUtils'

type Mode = 'view' | 'edit' | 'duplicate' | 'bill'
type Pending = 'cancel' | 'delete' | null

export function PoDetailPage({ poId }: { poId?: string } = {}) {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast ?? null
  const route = useOptionalRoute()
  const params = useRouteParams('poDetail')
  const id = poId ?? params.id ?? ''

  const [po, setPo] = useState<PurchaseOrder | null>(null)
  const [lines, setLines] = useState<DocumentLine[]>([])
  const [bills, setBills] = useState<VendorBill[]>([])
  const [receipts, setReceipts] = useState<ReceiptInfo[]>([])
  const [items, setItems] = useState<InventoryItem[]>([])
  const [supplier, setSupplier] = useState<Supplier | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [mode, setMode] = useState<Mode>('view')
  const [pending, setPending] = useState<Pending>(null)
  const [preview, setPreview] = useState<DocumentModel | null>(null)

  const load = useCallback(async () => {
    if (!id) {
      setError(t('purchasing.detail.notFound'))
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const res = await window.api.getPurchaseOrder({ id })
      if (!res.ok) {
        setError(purchasingErrorMessage(t, res))
        return
      }
      setPo(res.purchaseOrder)
      setLines(res.lines)
      const [billRes, supRes, itemRes, receiptRes] = await Promise.all([
        window.api.listVendorBills({ supplierId: res.purchaseOrder.supplierId }),
        window.api.listSuppliers({}),
        window.api.listInventoryItems({}),
        window.api.call('receipts:list', { purchaseOrderId: id }),
      ])
      setBills(billRes.vendorBills.filter((b) => b.purchaseOrderId === id))
      setSupplier(supRes.suppliers.find((s) => s.id === res.purchaseOrder.supplierId))
      setItems(itemRes.items)
      setReceipts(receiptRes.ok ? receiptRes.receipts.filter((r) => r.status !== 'void') : [])
    } catch (err) {
      setError(errorText(err))
    } finally {
      setLoading(false)
    }
  }, [id, t])

  useEffect(() => {
    void load()
  }, [load])

  const number = po?.documentNumber ?? po?.id ?? ''
  useBreadcrumbLabel(po ? `${t('route.poDetail')} ${number}` : null)

  const run = async (
    action: () => Promise<{ ok: boolean; code?: string; message?: string }>,
    success: string
  ) => {
    setBusy(true)
    try {
      const res = await action()
      if (!res.ok) {
        toast?.({
          title: t('purchasing.actionFailed'),
          description: purchasingErrorMessage(t, res),
          variant: 'destructive',
        })
        return false
      }
      toast?.({ title: success })
      return true
    } catch (err) {
      toast?.({
        title: t('purchasing.actionFailed'),
        description: errorText(err),
        variant: 'destructive',
      })
      return false
    } finally {
      setBusy(false)
    }
  }

  const setStatus = async (status: PurchaseOrderStatus, success: string) => {
    if (!po) return
    const ok = await run(() => window.api.updatePurchaseOrderStatus({ id: po.id, status }), success)
    if (ok) await load()
  }

  const remove = async () => {
    if (!po) return
    const ok = await run(
      () => window.api.deletePurchaseOrder({ id: po.id }),
      t('purchasing.poDeleted')
    )
    if (ok) route?.navigate('purchasing')
  }

  /** The bill of a goods receipt: its quantities at the prices of this PO. */
  const billReceipt = async (receipt: ReceiptInfo) => {
    let billId: string | null = null
    const ok = await run(async () => {
      const res = await window.api.call('receipts:bill', { id: receipt.id })
      if (res.ok) billId = res.billId
      return res
    }, t('purchasing.detail.receiptBilled'))
    if (!ok) return
    if (route && billId) route.navigate('billDetail', { id: billId })
    else await load()
  }

  const print = () => {
    if (!po) return
    setPreview({
      kind: 'purchase_order',
      documentNumber: number,
      date: poDate(po),
      status: po.status,
      currencyCode: po.currencyCode,
      party: supplierParty(supplier, po.supplierId),
      lines: toDocumentLines(lines, items),
      subtotal: po.subtotal,
      taxAmount: po.taxAmount ?? '0',
      total: po.total,
    })
  }

  if (po && mode === 'edit') {
    return (
      <PoForm
        po={po}
        lines={lines}
        onCancel={() => setMode('view')}
        onSaved={() => {
          setMode('view')
          void load()
        }}
      />
    )
  }
  if (po && mode === 'duplicate') {
    return (
      <PoForm
        initial={{
          supplierId: po.supplierId,
          currencyCode: po.currencyCode,
          pricesIncludeTax: po.pricesIncludeTax === true,
          lines: linesFromServer(lines, items),
        }}
        onCancel={() => setMode('view')}
        onSaved={(saved, { andNew }) => {
          if (andNew) return
          if (route) route.navigate('poDetail', { id: saved.id })
          else setMode('view')
        }}
      />
    )
  }
  if (po && mode === 'bill') {
    return (
      <BillForm
        initial={{
          supplierId: po.supplierId,
          currencyCode: po.currencyCode,
          pricesIncludeTax: po.pricesIncludeTax === true,
          purchaseOrderId: po.id,
        }}
        onCancel={() => setMode('view')}
        onSaved={(bill, { andNew }) => {
          if (andNew) return
          if (route) route.navigate('billDetail', { id: bill.id })
          else setMode('view')
        }}
      />
    )
  }

  const status = po?.status
  const canEdit = status === 'draft' || status === 'sent' || status === 'confirmed'
  const canCancel = canEdit
  // The list comes newest first; the oldest open receipt is billed first.
  const unbilled = receipts.filter((r) => r.status === 'received').at(-1)
  // Goods are all billed; the bill form then offers the services that are not.
  const servicesLeft = po?.progress === 'services_left'
  const canDelete = (status === 'draft' || status === 'cancelled') && bills.length === 0

  const actions = po && (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={print}
        className="gap-1.5"
        data-testid="po-detail-print"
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
        data-testid="po-detail-duplicate"
      >
        <Copy className="h-4 w-4" />
        {t('purchasing.detail.duplicate')}
      </Button>
      {canEdit && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => setMode('edit')}
          className="gap-1.5"
          data-testid="purchasing-po-details-edit"
        >
          <Pencil className="h-4 w-4" />
          {t('common.edit')}
        </Button>
      )}
      {canDelete && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => setPending('delete')}
          className="gap-1.5 text-destructive hover:text-destructive"
          data-testid="purchasing-po-details-delete"
        >
          <Trash2 className="h-4 w-4" />
          {t('common.delete')}
        </Button>
      )}
      {canCancel && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => setPending('cancel')}
          className="gap-1.5 text-destructive hover:text-destructive"
          data-testid="purchasing-po-cancel"
        >
          <XCircle className="h-4 w-4" />
          {t('purchasing.detail.cancelPo')}
        </Button>
      )}
      {status === 'draft' && (
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={() => void setStatus('sent', t('purchasing.poSent'))}
          className="gap-1.5"
          data-testid="purchasing-po-send"
        >
          <Send className="h-4 w-4" />
          {t('purchasing.send')}
        </Button>
      )}
      {status === 'sent' && (
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={() => void setStatus('confirmed', t('purchasing.poConfirmed'))}
          className="gap-1.5"
          data-testid="purchasing-po-confirm"
        >
          <CheckCircle2 className="h-4 w-4" />
          {t('purchasing.confirm')}
        </Button>
      )}
      {(status === 'sent' || status === 'confirmed') && unbilled && (
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={() => void billReceipt(unbilled)}
          className="gap-1.5"
          data-testid="purchasing-po-bill-receipt"
        >
          <Receipt className="h-4 w-4" />
          {t('purchasing.detail.billReceipt', { number: unbilled.documentNumber ?? '' })}
        </Button>
      )}
      {status === 'confirmed' && !unbilled && !servicesLeft && receipts.length > 0 && route && (
        <Button
          type="button"
          size="sm"
          onClick={() => route.navigate('purchasing', { tab: 'receipts' })}
          className="gap-1.5"
          data-testid="purchasing-po-open-receipts"
        >
          <PackageCheck className="h-4 w-4" />
          {t('purchasing.detail.openReceipts')}
        </Button>
      )}
      {((status === 'confirmed' && receipts.length === 0) || servicesLeft) && (
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={() => setMode('bill')}
          className="gap-1.5"
          data-testid="purchasing-po-create-bill"
        >
          <Receipt className="h-4 w-4" />
          {t('purchasing.createBill')}
        </Button>
      )}
    </>
  )

  const linkedReceipts: LinkedDocumentItem[] = receipts.map((r) => ({
    key: r.id,
    kind: 'purchaseOrder',
    kindLabel: t('accounting.ref.goods_receipt'),
    number: r.documentNumber ?? t('purchasing.form.draftNumber'),
    badge: <StatusPill status={r.status} />,
    date: r.issuedAtUtc,
    onOpen: route ? () => route.navigate('purchasing', { tab: 'receipts' }) : undefined,
  }))
  const linkedBills: LinkedDocumentItem[] = bills.map((b) => ({
    key: b.id,
    kind: 'bill',
    number: b.documentNumber ?? t('purchasing.form.draftNumber'),
    status: b.status,
    amount: b.total,
    currency: b.currencyCode,
    date: billDate(b),
    onOpen: route ? () => route.navigate('billDetail', { id: b.id }) : undefined,
  }))

  return (
    <DetailFrame
      title={po ? `${t('route.poDetail')} ${number}` : t('route.poDetail')}
      actions={actions}
      loading={loading && !po}
      error={error}
      onRetry={() => void load()}
      testId="po-detail"
    >
      {po && (
        <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_20rem]">
          <div className="flex min-w-0 flex-col gap-6">
            <DocumentHeaderCard
              typeLabel={t('route.poDetail')}
              number={number}
              status={
                <span className="flex items-center gap-2">
                  <StatusBadge status={po.status} raw />
                  <OrderProgress side="purchase" value={po.progress} />
                </span>
              }
              party={{
                label: t('purchasing.supplier'),
                name: po.supplierName ?? supplier?.name ?? po.supplierId,
                sub: supplier?.code,
                onOpen: route
                  ? () => route.navigate('supplierDetail', { id: po.supplierId })
                  : undefined,
              }}
              facts={[
                { label: t('purchasing.col.date'), value: f.date(poDate(po)) || '–' },
                { label: t('sales.currency'), value: po.currencyCode },
                { label: t('purchasing.detail.lineCount'), value: String(lines.length) },
                { label: t('purchasing.detail.receiptCount'), value: String(receipts.length) },
                {
                  label: t('purchasing.detail.billCount'),
                  value: String(bills.length),
                },
              ]}
              totals={
                <DocumentTotals
                  currency={po.currencyCode}
                  subtotal={po.subtotal}
                  tax={po.taxAmount ?? '0'}
                  total={po.total}
                  testId="po-detail-totals"
                />
              }
              notice={
                po.status === 'draft' ? (
                  <p className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
                    {t('purchasing.detail.poDraftNotice')}
                  </p>
                ) : undefined
              }
              testId="po-detail-header"
            />
            <LinesTable
              currency={po.currencyCode}
              testId="po-detail-lines"
              rows={lines.map((l) => {
                const item = l.itemId ? items.find((i) => i.id === l.itemId) : undefined
                return {
                  key: l.id,
                  name: item?.name ?? l.description,
                  sub: item
                    ? [item.sku, l.description !== item.name ? l.description : null]
                        .filter(Boolean)
                        .join(' · ')
                    : null,
                  qty: l.qty,
                  unit: item?.uom,
                  unitCost: l.unitPrice,
                  taxRate: l.taxRate,
                  amount: l.lineTotal,
                }
              })}
            />
          </div>
          <div className="flex flex-col gap-4">
            <LinkedDocuments
              items={[...linkedReceipts, ...linkedBills]}
              testId="po-detail-linked"
            />
            <MailLogList documentType="purchase_order" documentId={po.id} />
            <AttachmentsPanel
              entity="purchase_order"
              entityId={po.id}
              testId="po-detail-attachments"
            />
          </div>
        </div>
      )}

      <ConfirmDialog
        open={pending === 'cancel'}
        onOpenChange={(o) => !o && setPending(null)}
        title={t('purchasing.detail.cancelPo')}
        description={t('purchasing.confirmCancel')}
        confirmLabel={t('purchasing.detail.cancelPo')}
        cancelLabel={t('purchasing.form.keepEditing')}
        variant="destructive"
        busy={busy}
        onConfirm={async () => {
          setPending(null)
          await setStatus('cancelled', t('purchasing.poCancelled'))
        }}
        testId="purchasing-po-confirm-cancel"
      />
      <ConfirmDialog
        open={pending === 'delete'}
        onOpenChange={(o) => !o && setPending(null)}
        title={t('purchasing.deletePo')}
        description={t('purchasing.confirmDeletePo')}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        variant="destructive"
        busy={busy}
        onConfirm={async () => {
          setPending(null)
          await remove()
        }}
        testId="purchasing-po-confirm-delete"
      />
      <DocumentPreviewModal
        open={preview !== null}
        onOpenChange={(o) => !o && setPreview(null)}
        document={preview}
        mailTarget={
          po && po.status !== 'cancelled'
            ? {
                documentType: 'purchase_order',
                documentId: po.id,
                defaultTo: supplier?.email,
              }
            : undefined
        }
      />
    </DetailFrame>
  )
}
