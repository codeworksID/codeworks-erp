/**
 * QuoteOrderDetail — shared body of QuoteDetailPage (`quoteDetail`) and
 * OrderDetailPage (`orderDetail`).
 *
 * Quote actions: draft → Ubah · Kirim · Tolak; sent → Tolak · Terima;
 * accepted → Tolak · Buat Pesanan · Buat Faktur. Order actions: draft →
 * Batalkan · Ubah · Konfirmasi; confirmed → Batalkan · Buat Faktur. Goods
 * shipped with a delivery note are invoiced from that note instead: one click
 * makes the invoice of the oldest note without one.
 * Always: Duplikat · Cetak. Conversions open the full-page form on the
 * Sales page prefilled with this document's lines.
 */

import { DocumentPreviewModal } from '@renderer/components/document/DocumentPreviewModal'
import {
  AttachmentsPanel,
  DocumentHeaderCard,
  DocumentLinesTable,
  DocumentTotals,
  type LinkedDocumentItem,
  LinkedDocuments,
  OrderProgress,
} from '@renderer/components/documents'
import { MailLogList } from '@renderer/components/mail/MailLogList'
import { StatusBadge } from '@renderer/components/StatusBadge'
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { docNumberOf } from '@renderer/lib/documentModels'
import type { DocumentModel } from '@renderer/lib/documentTemplateEngine'
import { plainError } from '@renderer/lib/plainError'
import { StatusPill } from '@renderer/pages/commerce/kit'
import { DateCell } from '@renderer/pages/shared/Field'
import { useBreadcrumbLabel, useOptionalRoute } from '@renderer/router'
import type {
  DocumentLine,
  SalesInvoice,
  SalesOrder,
  SalesOrderStatus,
  SalesQuote,
  SalesQuoteStatus,
} from '@shared/ipc'
import type { DeliveryInfo } from '@shared/ipc-modules/fulfilment'
import {
  Check,
  Copy,
  FileText,
  Pencil,
  Printer,
  Receipt,
  Send,
  ShoppingCart,
  Trash2,
  Truck,
  XCircle,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useState } from 'react'
import { DetailShell } from './DetailShell'
import { salesErrorMessage } from './salesData'
import { requestSalesIntent } from './salesIntent'
import { quoteOrOrderToDocument } from './salesPrint'
import { useSalesMasters } from './useSalesMasters'

export interface QuoteOrderDetailProps {
  kind: 'quote' | 'order'
}

type Doc = SalesQuote | SalesOrder

export function QuoteOrderDetail({ kind }: QuoteOrderDetailProps) {
  const t = useT()
  const toast = useOptionalToast()?.toast
  const route = useOptionalRoute()
  const id = route?.params.id ?? ''
  const masters = useSalesMasters()
  const isQuote = kind === 'quote'
  const typeLabel = isQuote ? t('route.quoteDetail') : t('route.orderDetail')
  const testId = isQuote ? 'quote-detail' : 'order-detail'

  const [doc, setDoc] = useState<Doc | null>(null)
  const [lines, setLines] = useState<DocumentLine[]>([])
  const [invoices, setInvoices] = useState<SalesInvoice[]>([])
  const [deliveries, setDeliveries] = useState<DeliveryInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [notFound, setNotFound] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<'reject' | 'cancel' | 'delete' | null>(null)
  const [preview, setPreview] = useState<DocumentModel | null>(null)

  const load = useCallback(async () => {
    if (!id) {
      setNotFound(true)
      setLoading(false)
      return
    }
    try {
      const res = isQuote
        ? await window.api.getQuote({ id })
        : await window.api.getSalesOrder({ id })
      if (!res.ok) {
        setNotFound(true)
        return
      }
      const d = 'quote' in res ? res.quote : res.order
      setDoc(d)
      setLines(res.lines)
      setNotFound(false)
      const notes = isQuote
        ? null
        : await window.api.call('delivery:list', { salesOrderId: d.id }).catch(() => null)
      setDeliveries(notes?.ok ? notes.deliveries.filter((n) => n.status !== 'void') : [])
      const inv = await window.api.listInvoices({ customerId: d.customerId }).catch(() => null)
      setInvoices(
        (inv?.invoices ?? []).filter((i) =>
          isQuote ? i.salesQuoteId === d.id : i.salesOrderId === d.id
        )
      )
    } catch (err) {
      toast?.({
        title: t('sales.detail.loadFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
      setNotFound(true)
    } finally {
      setLoading(false)
    }
  }, [id, isQuote, t, toast])

  useEffect(() => {
    void load()
  }, [load])

  const number = doc ? docNumberOf(doc) : ''
  useBreadcrumbLabel(doc ? `${typeLabel} ${number}` : null)

  const goBack = () => {
    if (!route) return
    if (route.canGoBack) route.back()
    else route.navigate('sales')
  }
  const openSalesWith = (intent: Parameters<typeof requestSalesIntent>[0]) => {
    requestSalesIntent(intent)
    route?.navigate('sales')
  }

  const transition = async (status: SalesQuoteStatus | SalesOrderStatus, successKey: string) => {
    if (!doc) return false
    setBusy(true)
    try {
      const res = isQuote
        ? await window.api.updateQuoteStatus({ id: doc.id, status: status as SalesQuoteStatus })
        : await window.api.updateOrderStatus({ id: doc.id, status: status as SalesOrderStatus })
      if (!res.ok) {
        toast?.({
          title: t('sales.detail.actionFailed'),
          description: salesErrorMessage(t, res),
          variant: 'destructive',
        })
        return false
      }
      toast?.({ title: t(successKey) })
      await load()
      return true
    } catch (err) {
      toast?.({
        title: t('sales.detail.actionFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
      return false
    } finally {
      setBusy(false)
    }
  }

  /** The invoice of a delivery note: its quantities at the prices of this order. */
  const invoiceDelivery = async (delivery: DeliveryInfo) => {
    setBusy(true)
    try {
      const res = await window.api.call('delivery:invoice', { id: delivery.id })
      if (!res.ok) {
        toast?.({
          title: t('sales.detail.actionFailed'),
          description: salesErrorMessage(t, res),
          variant: 'destructive',
        })
        return
      }
      toast?.({ title: t('sales.detail.deliveryInvoiced') })
      route?.navigate('invoiceDetail', { id: res.invoiceId })
    } catch (err) {
      toast?.({
        title: t('sales.detail.actionFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
    } finally {
      setBusy(false)
    }
  }

  const runDelete = async (): Promise<boolean> => {
    if (!doc) return false
    setBusy(true)
    try {
      const res = isQuote
        ? await window.api.deleteQuote({ id: doc.id })
        : await window.api.deleteSalesOrder({ id: doc.id })
      if (!res.ok) {
        toast?.({
          title: t('sales.detail.actionFailed'),
          description: salesErrorMessage(t, res),
          variant: 'destructive',
        })
        return false
      }
      toast?.({ title: t('sales.detail.deleted') })
      // Push the user back to the Sales list on the matching tab so they
      // do not land on a now-empty detail route.
      requestSalesIntent({ tab: isQuote ? 'quotes' : 'orders' })
      route?.navigate('sales')
      return true
    } catch (err) {
      toast?.({
        title: t('sales.detail.actionFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
      return false
    } finally {
      setBusy(false)
    }
  }

  if (!doc || loading || notFound) {
    return (
      <DetailShell
        title={typeLabel}
        loading={loading}
        notFound={!loading}
        onBack={goBack}
        testId={testId}
      />
    )
  }

  const status = doc.status
  const customer = masters.customers.find((c) => c.id === doc.customerId)
  const btn = (
    key: string,
    label: string,
    icon: ReactNode,
    onClick: () => void,
    variant: 'primary' | 'outline' | 'danger' = 'outline'
  ) => (
    <Button
      key={key}
      type="button"
      size="sm"
      variant={variant === 'primary' ? 'default' : 'outline'}
      className={
        variant === 'danger' ? 'gap-1.5 text-destructive hover:text-destructive' : 'gap-1.5'
      }
      disabled={busy}
      onClick={onClick}
      data-testid={`${testId}-${key}`}
    >
      {icon}
      {label}
    </Button>
  )

  const actions: ReactNode[] = []
  if (isQuote) {
    if (status === 'draft' || status === 'sent' || status === 'accepted')
      actions.push(
        btn(
          'reject',
          t('sales.detail.reject'),
          <XCircle className="h-4 w-4" />,
          () => setConfirm('reject'),
          'danger'
        )
      )
    if (status === 'draft')
      actions.push(
        btn('edit', t('common.edit'), <Pencil className="h-4 w-4" />, () =>
          openSalesWith({ form: { kind: 'quote', editId: doc.id } })
        )
      )
  } else {
    if (status === 'draft' || status === 'confirmed')
      actions.push(
        btn(
          'cancel',
          t('sales.detail.cancelOrder'),
          <XCircle className="h-4 w-4" />,
          () => setConfirm('cancel'),
          'danger'
        )
      )
    if (status === 'draft')
      actions.push(
        btn('edit', t('common.edit'), <Pencil className="h-4 w-4" />, () =>
          openSalesWith({ form: { kind: 'order', editId: doc.id } })
        )
      )
  }
  actions.push(
    btn('duplicate', t('sales.detail.duplicate'), <Copy className="h-4 w-4" />, () =>
      openSalesWith({ form: { kind, duplicateId: doc.id } })
    ),
    btn('print', t('sales.detail.print'), <Printer className="h-4 w-4" />, () =>
      setPreview(
        quoteOrOrderToDocument(isQuote ? 'sales_quote' : 'sales_order', doc, lines, {
          customers: masters.customers,
          items: masters.items,
          draftWatermark: t('sales.print.draftWatermark'),
        })
      )
    )
  )
  // Soft delete — only on draft rows (plus rejected quotes) since
  // accepted/sent/invoiced/cancelled carry downstream effects.
  const canDelete = isQuote ? status === 'draft' || status === 'rejected' : status === 'draft'
  if (canDelete) {
    actions.push(
      btn(
        'delete',
        t('common.delete'),
        <Trash2 className="h-4 w-4" />,
        () => setConfirm('delete'),
        'danger'
      )
    )
  }
  if (isQuote) {
    if (status === 'draft')
      actions.push(
        btn(
          'send',
          t('sales.detail.send'),
          <Send className="h-4 w-4" />,
          () => void transition('sent', 'sales.quoteSendSuccess'),
          'primary'
        )
      )
    if (status === 'sent')
      actions.push(
        btn(
          'accept',
          t('sales.detail.accept'),
          <Check className="h-4 w-4" />,
          () => void transition('accepted', 'sales.quoteAcceptSuccess'),
          'primary'
        )
      )
    if (status === 'accepted') {
      actions.push(
        btn('to-order', t('sales.detail.toOrder'), <ShoppingCart className="h-4 w-4" />, () =>
          openSalesWith({ form: { kind: 'order', fromQuoteId: doc.id } })
        ),
        btn(
          'to-invoice',
          t('sales.detail.toInvoice'),
          <Receipt className="h-4 w-4" />,
          () => openSalesWith({ form: { kind: 'invoice', fromQuoteId: doc.id } }),
          'primary'
        )
      )
    }
  } else {
    if (status === 'draft')
      actions.push(
        btn(
          'confirm',
          t('sales.detail.confirmOrder'),
          <Check className="h-4 w-4" />,
          () => void transition('confirmed', 'sales.orderConfirmSuccess'),
          'primary'
        )
      )
    // The list comes newest first; the oldest open note is invoiced first.
    const uninvoiced = deliveries.filter((d) => d.status === 'shipped').at(-1)
    const servicesLeft = 'progress' in doc && doc.progress === 'services_left'
    if (status === 'confirmed' && uninvoiced)
      actions.push(
        btn(
          'invoice-delivery',
          t('sales.detail.invoiceDelivery', { number: uninvoiced.documentNumber ?? '' }),
          <Receipt className="h-4 w-4" />,
          () => void invoiceDelivery(uninvoiced),
          'primary'
        )
      )
    else if (status === 'confirmed' && deliveries.length > 0 && !servicesLeft)
      actions.push(
        btn(
          'open-deliveries',
          t('sales.detail.openDeliveries'),
          <Truck className="h-4 w-4" />,
          () => openSalesWith({ tab: 'deliveries' }),
          'primary'
        )
      )
    else if (status === 'confirmed')
      actions.push(
        btn(
          'to-invoice',
          t('sales.detail.toInvoice'),
          <Receipt className="h-4 w-4" />,
          () => openSalesWith({ form: { kind: 'invoice', fromOrderId: doc.id } }),
          'primary'
        )
      )
  }

  const linkedDeliveries: LinkedDocumentItem[] = deliveries.map((d) => ({
    key: `do-${d.id}`,
    kind: 'order',
    kindLabel: t('accounting.ref.delivery_order'),
    number: d.documentNumber ?? '–',
    badge: <StatusPill status={d.status} />,
    date: d.issuedAtUtc,
    onOpen: () => openSalesWith({ tab: 'deliveries' }),
  }))
  const linkedInvoices: LinkedDocumentItem[] = invoices.map((i) => ({
    key: `inv-${i.id}`,
    kind: 'invoice',
    number: docNumberOf(i),
    status: i.status,
    amount: i.total,
    currency: i.currencyCode,
    date: i.issuedAtUtc ?? i.createdAt,
    onOpen: () => route?.navigate('invoiceDetail', { id: i.id }),
  }))

  const hint =
    isQuote && (status === 'draft' || status === 'sent')
      ? t('sales.detail.quoteConvertHint')
      : !isQuote && status === 'draft'
        ? t('sales.detail.orderConfirmHint')
        : null

  return (
    <>
      <DetailShell
        title={`${typeLabel} ${number}`}
        subtitle={doc.customerName ?? customer?.name}
        actions={actions}
        loading={false}
        notFound={false}
        onBack={goBack}
        testId={testId}
        side={
          <>
            <LinkedDocuments
              items={[...linkedDeliveries, ...linkedInvoices]}
              testId={`${testId}-linked`}
            />
            <MailLogList
              documentType={isQuote ? 'sales_quote' : 'sales_order'}
              documentId={doc.id}
            />
            <AttachmentsPanel
              entity={isQuote ? 'sales_quote' : 'sales_order'}
              entityId={doc.id}
              testId={`${testId}-attachments`}
            />
          </>
        }
      >
        <DocumentHeaderCard
          testId={`${testId}-header`}
          typeLabel={typeLabel}
          number={number}
          status={
            <span className="flex items-center gap-2">
              <StatusBadge status={status} raw />
              {'progress' in doc && <OrderProgress side="sales" value={doc.progress} />}
            </span>
          }
          party={{
            label: t('documents.customer'),
            name: doc.customerName ?? customer?.name ?? doc.customerId,
            sub: customer?.code,
            onOpen: route
              ? () => route.navigate('customerDetail', { id: doc.customerId })
              : undefined,
          }}
          facts={[
            {
              label: t('sales.detail.issueDate'),
              value: <DateCell value={doc.issuedAtUtc ?? doc.createdAt} />,
            },
            { label: t('sales.form.currency'), value: doc.currencyCode },
          ]}
          notice={
            hint ? (
              <p
                className="flex items-center gap-2 rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground"
                data-testid="sales-detail-hint"
              >
                <FileText className="h-3.5 w-3.5" />
                {hint}
              </p>
            ) : undefined
          }
          totals={
            <DocumentTotals
              currency={doc.currencyCode}
              subtotal={doc.subtotal}
              tax={doc.taxAmount ?? '0'}
              total={doc.total}
              testId={`${testId}-totals`}
            />
          }
        />
        <DocumentLinesTable
          side="sales"
          currency={doc.currencyCode}
          testId={`${testId}-lines`}
          lines={lines.map((l) => {
            const item = l.itemId ? masters.items.find((i) => i.id === l.itemId) : undefined
            return {
              key: l.id,
              code: item?.sku,
              name: item?.name ?? l.description,
              description: l.description,
              qty: l.qty,
              unit: item?.uom,
              unitPrice: l.unitPrice,
              taxRate: l.taxRate,
              amount: l.lineTotal,
            }
          })}
        />
      </DetailShell>
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={
          confirm === 'reject'
            ? t('sales.detail.rejectTitle')
            : confirm === 'cancel'
              ? t('sales.detail.cancelTitle')
              : t('sales.detail.deleteTitle')
        }
        description={
          confirm === 'reject'
            ? t('sales.detail.rejectBody', { number })
            : confirm === 'cancel'
              ? t('sales.detail.cancelBody', { number })
              : t('sales.detail.deleteBody', { number })
        }
        confirmLabel={
          confirm === 'reject'
            ? t('sales.detail.reject')
            : confirm === 'cancel'
              ? t('sales.detail.cancelOrder')
              : t('common.delete')
        }
        variant="destructive"
        testId={confirm === 'delete' ? `${testId}-delete-confirm` : `${testId}-confirm`}
        onConfirm={async () => {
          if (confirm === 'delete') {
            const ok = await runDelete()
            if (ok) setConfirm(null)
            return
          }
          const ok =
            confirm === 'reject'
              ? await transition('rejected', 'sales.quoteRejectSuccess')
              : await transition('cancelled', 'sales.orderCancelled')
          if (ok) setConfirm(null)
        }}
      />
      <DocumentPreviewModal
        open={preview !== null}
        onOpenChange={(o) => !o && setPreview(null)}
        document={preview}
        mailTarget={
          status === 'cancelled'
            ? undefined
            : {
                documentType: isQuote ? 'sales_quote' : 'sales_order',
                documentId: doc.id,
                defaultTo: customer?.email,
              }
        }
      />
    </>
  )
}
