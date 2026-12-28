/**
 * InvoiceDetailPage — route `invoiceDetail` ({ id }).
 *
 * Header card (number, status, customer link, dates, totals with IDR
 * equivalents), line table, payments panel, linked documents (quote,
 * order, credit notes), attachments. Actions by status:
 *   draft  → Hapus · Ubah · Duplikat · Cetak (DRAFT watermark) · Posting
 *   posted → Batalkan · Nota Kredit · Jadikan Berulang · Duplikat · Cetak · Terima Pembayaran
 *   paid   → Batalkan · Nota Kredit · Jadikan Berulang · Duplikat · Cetak
 *   void   → Duplikat · Cetak
 */

import { DocumentPreviewModal } from '@renderer/components/document/DocumentPreviewModal'
import {
  AttachmentsPanel,
  DocumentHeaderCard,
  DocumentLinesTable,
  DocumentTotals,
  journalLinkedItems,
  type LinkedDocumentItem,
  LinkedDocuments,
  RecordPaymentDialog,
  type RecordPaymentValues,
} from '@renderer/components/documents'
import {
  DocumentLotsPanel,
  useDefaultWarehouseId,
  useDocumentLots,
  useLotRequiredLine,
} from '@renderer/components/documents/LotsDialog'
import { EinvoiceExportDialog } from '@renderer/components/einvoice/EinvoiceExportDialog'
import { MailLogList } from '@renderer/components/mail/MailLogList'
import { PaymentsPanel } from '@renderer/components/payments/PaymentsPanel'
import { StatusBadge } from '@renderer/components/StatusBadge'
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { businessErrorMessage } from '@renderer/lib/businessErrors'
import { docNumberOf } from '@renderer/lib/documentModels'
import type { DocumentModel } from '@renderer/lib/documentTemplateEngine'
import { toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { DateCell } from '@renderer/pages/shared/Field'
import { useBreadcrumbLabel, useOptionalRoute } from '@renderer/router'
import { baseCurrency } from '@renderer/state/Region'
import type {
  CreditNote,
  JournalEntry,
  PaymentReceived,
  SalesInvoice,
  SalesInvoiceLine,
  SalesOrder,
  SalesQuote,
} from '@shared/ipc'
import {
  Copy,
  CreditCard,
  FileCode2,
  Pencil,
  Printer,
  Repeat,
  Send,
  Trash2,
  Undo2,
  XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { DetailShell } from './DetailShell'
import { invoiceDisplayStatus } from './salesData'
import { requestSalesIntent } from './salesIntent'
import { invoiceToDocument } from './salesPrint'
import { useSalesMasters } from './useSalesMasters'

type Confirm = 'post' | 'void' | 'delete' | null

export function InvoiceDetailPage() {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast
  const route = useOptionalRoute()
  const id = route?.params.id ?? ''
  const masters = useSalesMasters()

  const [invoice, setInvoice] = useState<SalesInvoice | null>(null)
  const [lines, setLines] = useState<SalesInvoiceLine[]>([])
  const [payments, setPayments] = useState<PaymentReceived[]>([])
  const [creditNotes, setCreditNotes] = useState<CreditNote[]>([])
  const [journals, setJournals] = useState<JournalEntry[]>([])
  const [order, setOrder] = useState<SalesOrder | null>(null)
  const [quote, setQuote] = useState<SalesQuote | null>(null)
  const [loading, setLoading] = useState(true)
  const [notFound, setNotFound] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<Confirm>(null)
  const [payOpen, setPayOpen] = useState(false)
  const [einvoiceOpen, setEinvoiceOpen] = useState(false)
  const [preview, setPreview] = useState<DocumentModel | null>(null)
  const [postFail, setPostFail] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!id) {
      setNotFound(true)
      setLoading(false)
      return
    }
    try {
      const res = await window.api.getInvoice({ id })
      if (!res.ok) {
        setNotFound(true)
        return
      }
      setInvoice(res.invoice)
      setLines(res.lines)
      setNotFound(false)
      const [pay, cn, so, sq, je] = await Promise.all([
        window.api.listInvoicePayments
          ? window.api.listInvoicePayments({ invoiceId: id }).catch(() => null)
          : null,
        window.api.listCreditNotes
          ? window.api.listCreditNotes({ invoiceId: id }).catch(() => null)
          : null,
        res.invoice.salesOrderId && window.api.getSalesOrder
          ? window.api.getSalesOrder({ id: res.invoice.salesOrderId }).catch(() => null)
          : null,
        res.invoice.salesQuoteId && window.api.getQuote
          ? window.api.getQuote({ id: res.invoice.salesQuoteId }).catch(() => null)
          : null,
        window.api.listJournalEntries
          ? window.api
              .listJournalEntries({ document: { docType: 'sales_invoice', docId: id } })
              .catch(() => null)
          : null,
      ])
      setPayments(pay?.ok ? pay.payments : [])
      setCreditNotes(cn?.creditNotes ?? [])
      setOrder(so?.ok ? so.order : null)
      setQuote(sq?.ok ? sq.quote : null)
      setJournals(je?.ok ? je.entries : [])
    } catch (err) {
      toast?.({
        title: t('sales.invoiceLoadFailed'),
        description: plainError(err),
        variant: 'destructive',
      })
      setNotFound(true)
    } finally {
      setLoading(false)
    }
  }, [id, t, toast])

  useEffect(() => {
    void load()
  }, [load])

  const warehouseId = useDefaultWarehouseId()
  const draftInvoiceId = invoice?.status === 'draft' ? invoice.id : null
  const storedLots = useDocumentLots('sales_invoice', draftInvoiceId)
  const lotLines = lines.map((l) => {
    const item = masters.items.find((i) => i.id === l.itemId)
    return {
      lineId: l.id,
      itemId: l.itemId,
      label: `${item?.sku ?? ''} · ${item?.name ?? l.itemId}`,
      qty: l.qty,
    }
  })
  const lotRequired = useLotRequiredLine(lotLines, postFail)

  const number = invoice ? docNumberOf(invoice) : ''
  useBreadcrumbLabel(invoice ? `${t('route.invoiceDetail')} ${number}` : null)

  const goBack = () => {
    if (!route) return
    if (route.canGoBack) route.back()
    else route.navigate('sales')
  }
  const openSalesWith = (intent: Parameters<typeof requestSalesIntent>[0]) => {
    requestSalesIntent(intent)
    route?.navigate('sales')
  }

  const fail = (title: string, res: { code?: string; message?: string } | unknown) => {
    const r = res as { code?: string; message?: string }
    toast?.({
      title,
      description:
        res instanceof Error
          ? plainError(res)
          : businessErrorMessage(t, { code: r?.code, message: r?.message }),
      variant: 'destructive',
    })
  }

  const runAction = async (
    action: () => Promise<{ ok: boolean; code?: string; message?: string }>,
    successTitle: string,
    after?: () => void,
    onFail?: (message: string | null) => void
  ): Promise<boolean> => {
    setBusy(true)
    try {
      const res = await action()
      if (!res.ok) {
        onFail?.(res.message ?? null)
        fail(t('sales.detail.actionFailed'), res)
        return false
      }
      toast?.({ title: successTitle })
      if (after) after()
      else await load()
      return true
    } catch (err) {
      fail(t('sales.detail.actionFailed'), err)
      return false
    } finally {
      setBusy(false)
    }
  }

  const recordPayment = async (v: RecordPaymentValues) => {
    if (!invoice) return false
    return runAction(
      () =>
        window.api.recordPayment({
          customerId: invoice.customerId,
          invoiceId: invoice.id,
          amount: v.amount,
          currencyCode: invoice.currencyCode,
          paidAtUtc: v.paidAtUtc,
          cashAccountCode: v.cashAccountCode,
          ...(v.method ? { method: v.method } : {}),
          ...(v.reference ? { reference: v.reference } : {}),
        }),
      t('sales.paymentRecorded')
    )
  }

  const voidPayment = async (paymentId: string) => {
    await runAction(() => window.api.voidPayment({ paymentId }), t('payments.voidedToast'))
  }

  const print = () => {
    if (!invoice) return
    setPreview(
      invoiceToDocument(invoice, lines, {
        customers: masters.customers,
        items: masters.items,
        draftWatermark: t('sales.print.draftWatermark'),
        orderNumber: order ? docNumberOf(order) : null,
      })
    )
  }

  if (!invoice || loading || notFound) {
    return (
      <DetailShell
        title={t('route.invoiceDetail')}
        loading={loading}
        notFound={!loading}
        onBack={goBack}
        testId="invoice-detail"
      />
    )
  }

  const status = invoice.status
  const display = invoiceDisplayStatus(invoice)
  const balance = invoice.balanceDue
  const isPosted = status === 'posted' || status === 'paid'
  const hasBalance = toDecimalSafe(balance).gt(0)
  const hasPayments = toDecimalSafe(invoice.amountPaid ?? 0).gt(0)
  const customer = masters.customers.find((c) => c.id === invoice.customerId)
  const foreign = invoice.currencyCode !== baseCurrency()

  const actions = (
    <>
      {status === 'draft' && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="gap-1.5 text-destructive hover:text-destructive"
          disabled={busy}
          onClick={() => setConfirm('delete')}
          data-testid="invoice-detail-delete"
        >
          <Trash2 className="h-4 w-4" />
          {t('common.delete')}
        </Button>
      )}
      {(status === 'posted' || status === 'paid') && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="gap-1.5 text-destructive hover:text-destructive"
          disabled={busy || hasPayments}
          title={hasPayments ? t('sales.detail.voidBlockedPayments') : undefined}
          onClick={() => setConfirm('void')}
          data-testid="invoice-detail-void"
        >
          <XCircle className="h-4 w-4" />
          {t('sales.detail.void')}
        </Button>
      )}
      {(status === 'posted' || status === 'paid') && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="gap-1.5"
          disabled={busy}
          onClick={() => openSalesWith({ creditNoteFromInvoiceId: invoice.id })}
          data-testid="invoice-detail-credit-note"
        >
          <Undo2 className="h-4 w-4" />
          {t('sales.detail.createCreditNote')}
        </Button>
      )}
      {status !== 'void' && status !== 'draft' && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="gap-1.5"
          disabled={busy}
          onClick={() => openSalesWith({ tab: 'recurring', recurringFromInvoiceId: invoice.id })}
          data-testid="invoice-detail-recurring"
        >
          <Repeat className="h-4 w-4" />
          {t('sales.detail.makeRecurring')}
        </Button>
      )}
      {status === 'draft' && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="gap-1.5"
          disabled={busy}
          onClick={() => openSalesWith({ form: { kind: 'invoice', editId: invoice.id } })}
          data-testid="invoice-detail-edit"
        >
          <Pencil className="h-4 w-4" />
          {t('common.edit')}
        </Button>
      )}
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="gap-1.5"
        disabled={busy}
        onClick={() => openSalesWith({ form: { kind: 'invoice', duplicateId: invoice.id } })}
        data-testid="invoice-detail-duplicate"
      >
        <Copy className="h-4 w-4" />
        {t('sales.detail.duplicate')}
      </Button>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="gap-1.5"
        onClick={print}
        data-testid="invoice-detail-print"
      >
        <Printer className="h-4 w-4" />
        {t('sales.detail.print')}
      </Button>
      {isPosted && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="gap-1.5"
          onClick={() => setEinvoiceOpen(true)}
          data-testid="invoice-detail-einvoice"
        >
          <FileCode2 className="h-4 w-4" />
          {t('einvoice.button')}
        </Button>
      )}
      {status === 'draft' && (
        <Button
          type="button"
          size="sm"
          className="gap-1.5"
          disabled={busy}
          onClick={() => setConfirm('post')}
          data-testid="invoice-detail-post"
        >
          <Send className="h-4 w-4" />
          {t('sales.detail.post')}
        </Button>
      )}
      {status === 'posted' && hasBalance && (
        <Button
          type="button"
          size="sm"
          className="gap-1.5"
          disabled={busy}
          onClick={() => setPayOpen(true)}
          data-testid="invoice-detail-record-payment"
        >
          <CreditCard className="h-4 w-4" />
          {t('sales.detail.receivePayment')}
        </Button>
      )}
    </>
  )

  const linked: LinkedDocumentItem[] = [
    ...(quote
      ? [
          {
            key: `quote-${quote.id}`,
            kind: 'quote' as const,
            number: docNumberOf(quote),
            status: quote.status,
            rawStatus: true,
            amount: quote.total,
            currency: quote.currencyCode,
            onOpen: () => route?.navigate('quoteDetail', { id: quote.id }),
          },
        ]
      : []),
    ...(order
      ? [
          {
            key: `order-${order.id}`,
            kind: 'order' as const,
            number: docNumberOf(order),
            status: order.status,
            rawStatus: true,
            amount: order.total,
            currency: order.currencyCode,
            onOpen: () => route?.navigate('orderDetail', { id: order.id }),
          },
        ]
      : []),
    ...creditNotes.map((c) => ({
      key: `cn-${c.id}`,
      kind: 'creditNote' as const,
      number: docNumberOf(c),
      status: c.status,
      rawStatus: true,
      amount: c.total,
      currency: c.currencyCode,
      date: c.issuedAtUtc,
      onOpen: () => route?.navigate('creditNoteDetail', { id: c.id }),
    })),
    ...journalLinkedItems(journals, t, () => route?.navigate('accounting', { tab: 'journal' })),
  ]

  const credited = invoice.amountCredited && toDecimalSafe(invoice.amountCredited).gt(0)

  return (
    <>
      <DetailShell
        title={`${t('route.invoiceDetail')} ${number}`}
        subtitle={invoice.customerName ?? customer?.name}
        actions={actions}
        loading={false}
        notFound={false}
        onBack={goBack}
        testId="invoice-detail"
        side={
          <>
            <PaymentsPanel
              payments={payments}
              onVoid={voidPayment}
              busy={busy}
              showEmpty={status !== 'draft'}
              readOnly={status === 'void'}
              testIdPrefix="invoice-detail"
            />
            <LinkedDocuments items={linked} testId="invoice-detail-linked" />
            <MailLogList documentType="sales_invoice" documentId={invoice.id} />
            <AttachmentsPanel
              entity="sales_invoice"
              entityId={invoice.id}
              testId="invoice-detail-attachments"
            />
          </>
        }
      >
        <DocumentHeaderCard
          testId="invoice-detail-header"
          typeLabel={t('route.invoiceDetail')}
          number={number}
          status={<StatusBadge status={display} raw />}
          party={{
            label: t('documents.customer'),
            name: invoice.customerName ?? customer?.name ?? invoice.customerId,
            sub: customer ? [customer.code, customer.taxId].filter(Boolean).join(' · ') : null,
            onOpen: route
              ? () => route.navigate('customerDetail', { id: invoice.customerId })
              : undefined,
          }}
          facts={[
            {
              label: t('sales.detail.issueDate'),
              value: (
                <DateCell value={invoice.issuedAtUtc ?? invoice.postedAtUtc ?? invoice.createdAt} />
              ),
            },
            {
              label: t('sales.detail.dueDate'),
              value: (
                <DateCell
                  value={invoice.dueAtUtc}
                  className={display === 'overdue' ? 'text-destructive' : undefined}
                />
              ),
              testId: 'invoice-detail-due',
            },
            { label: t('sales.form.currency'), value: invoice.currencyCode },
            ...(foreign
              ? [
                  {
                    label: t('sales.detail.rate'),
                    value: `1 ${invoice.currencyCode} = ${f.money(invoice.fxRateLocked, baseCurrency())}`,
                  },
                ]
              : []),
            ...(order ? [{ label: t('sales.detail.orderRef'), value: docNumberOf(order) }] : []),
          ]}
          notice={
            status === 'draft' ? (
              <p className="rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
                {t('sales.detail.draftNotice')}
              </p>
            ) : undefined
          }
          totals={
            <DocumentTotals
              currency={invoice.currencyCode}
              subtotal={invoice.subtotal}
              tax={invoice.taxAmount}
              total={invoice.total}
              testId="invoice-detail-totals"
              extraRows={
                status === 'draft'
                  ? []
                  : [
                      { label: t('sales.detail.paid'), value: invoice.amountPaid, negative: true },
                      ...(credited
                        ? [
                            {
                              label: t('sales.detail.credited'),
                              value: invoice.amountCredited,
                              negative: true,
                            },
                          ]
                        : []),
                      {
                        label: t('sales.detail.balance'),
                        value: balance,
                        emphasis: true,
                        testId: 'invoice-detail-balance',
                      },
                    ]
              }
              fx={
                foreign
                  ? {
                      currency: invoice.currencyCode,
                      rate: invoice.fxRateLocked,
                      rateSource: 'locked',
                      amounts: [
                        {
                          label: t('documents.tax'),
                          amount: invoice.taxAmount,
                          idr: invoice.taxAmountBase ?? null,
                        },
                        {
                          label: t('documents.total'),
                          amount: invoice.total,
                          idr: invoice.totalBase ?? null,
                        },
                        {
                          label: t('sales.detail.balance'),
                          amount: balance,
                          idr: invoice.balanceDueBase ?? null,
                        },
                      ],
                      testId: 'invoice-detail-fx',
                    }
                  : undefined
              }
            />
          }
        />
        <DocumentLinesTable
          side="sales"
          currency={invoice.currencyCode}
          testId="invoice-detail-lines"
          lines={lines.map((l) => {
            const item = masters.items.find((i) => i.id === l.itemId)
            return {
              key: l.id,
              code: item?.sku,
              name: item?.name ?? l.itemId,
              qty: l.qty,
              unit: item?.uom,
              unitPrice: l.unitPrice,
              taxRate: l.taxRate,
              amount: l.lineTotal,
            }
          })}
        />
        {invoice.status === 'draft' && (
          <DocumentLotsPanel
            docType="sales_invoice"
            docId={draftInvoiceId}
            warehouseId={warehouseId}
            direction="out"
            lines={lotLines}
            lotsByLine={storedLots.byLine}
            onLots={() => {
              lotRequired.handled()
              storedLots.reload()
            }}
            autoOpenLineId={lotRequired.lineId}
            testId="invoice-detail-lots"
          />
        )}
      </DetailShell>

      <EinvoiceExportDialog
        open={einvoiceOpen}
        onOpenChange={setEinvoiceOpen}
        documentType="sales_invoice"
        documentId={invoice.id}
        documentNumber={number}
      />
      <RecordPaymentDialog
        open={payOpen}
        onOpenChange={setPayOpen}
        side="sales"
        documentNumber={number}
        currency={invoice.currencyCode}
        balance={balance}
        fxRate={invoice.fxRateLocked}
        onSubmit={recordPayment}
        testId="invoice-payment"
      />
      <ConfirmDialog
        open={confirm === 'post'}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={t('sales.detail.postTitle')}
        description={t('sales.detail.postBody', {
          number,
          total: f.money(invoice.total, invoice.currencyCode),
        })}
        confirmLabel={t('sales.detail.post')}
        testId="invoice-post-confirm"
        onConfirm={async () => {
          setPostFail(null)
          const ok = await runAction(
            () => window.api.postInvoice({ invoiceId: invoice.id }),
            t('sales.posted'),
            undefined,
            setPostFail
          )
          if (ok) setConfirm(null)
        }}
      />
      <ConfirmDialog
        open={confirm === 'void'}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={t('sales.detail.voidTitle')}
        description={t('sales.detail.voidBody', { number })}
        confirmLabel={t('sales.detail.void')}
        variant="destructive"
        testId="invoice-void-confirm"
        onConfirm={async () => {
          const ok = await runAction(
            () => window.api.voidInvoice({ invoiceId: invoice.id }),
            t('sales.voided')
          )
          if (ok) setConfirm(null)
        }}
      />
      <ConfirmDialog
        open={confirm === 'delete'}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={t('sales.detail.deleteTitle')}
        description={t('sales.detail.deleteBody', { number })}
        confirmLabel={t('common.delete')}
        variant="destructive"
        testId="invoice-delete-confirm"
        onConfirm={async () => {
          const ok = await runAction(
            () => window.api.deleteInvoice({ invoiceId: invoice.id }),
            t('sales.detail.deleted'),
            () => route?.navigate('sales')
          )
          if (ok) setConfirm(null)
        }}
      />
      <DocumentPreviewModal
        open={preview !== null}
        onOpenChange={(o) => !o && setPreview(null)}
        document={preview}
        mailTarget={
          isPosted
            ? {
                documentType: 'sales_invoice',
                documentId: invoice.id,
                defaultTo: customer?.email,
                canAttachEinvoice: true,
              }
            : undefined
        }
      />
    </>
  )
}
