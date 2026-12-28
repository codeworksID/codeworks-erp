/**
 * CreditNoteDetailPage — route `creditNoteDetail` ({ id }).
 *
 * Header (number, status, customer, invoice link, reason, totals), lines
 * (with the "kembali ke stok" flag), linked invoice, attachments.
 * Actions: draft → Posting; posted → Batalkan (void); always Cetak.
 */

import { DocumentPreviewModal } from '@renderer/components/document/DocumentPreviewModal'
import {
  AttachmentsPanel,
  DocumentHeaderCard,
  DocumentLinesTable,
  DocumentTotals,
  type LinkedDocumentItem,
  LinkedDocuments,
} from '@renderer/components/documents'
import {
  DocumentLotsPanel,
  useDefaultWarehouseId,
  useDocumentLots,
  useLotRequiredLine,
} from '@renderer/components/documents/LotsDialog'
import { EinvoiceExportDialog } from '@renderer/components/einvoice/EinvoiceExportDialog'
import { MailLogList } from '@renderer/components/mail/MailLogList'
import { StatusBadge } from '@renderer/components/StatusBadge'
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { businessErrorMessage } from '@renderer/lib/businessErrors'
import { docNumberOf } from '@renderer/lib/documentModels'
import type { DocumentModel } from '@renderer/lib/documentTemplateEngine'
import { useFormatters } from '@renderer/lib/format'
import { plainError } from '@renderer/lib/plainError'
import { DateCell } from '@renderer/pages/shared/Field'
import { useBreadcrumbLabel, useOptionalRoute } from '@renderer/router'
import { baseCurrency } from '@renderer/state/Region'
import type { CreditNote, CreditNoteLine } from '@shared/ipc'
import { FileCode2, PackageCheck, Printer, Send, XCircle } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { DetailShell } from './DetailShell'
import { creditNoteToDocument } from './salesPrint'
import { useSalesMasters } from './useSalesMasters'

export function CreditNoteDetailPage() {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast
  const route = useOptionalRoute()
  const id = route?.params.id ?? ''
  const masters = useSalesMasters()

  const [note, setNote] = useState<CreditNote | null>(null)
  const [lines, setLines] = useState<CreditNoteLine[]>([])
  const [loading, setLoading] = useState(true)
  const [notFound, setNotFound] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<'post' | 'void' | null>(null)
  const [preview, setPreview] = useState<DocumentModel | null>(null)
  const [einvoiceOpen, setEinvoiceOpen] = useState(false)
  const [postFail, setPostFail] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!id) {
      setNotFound(true)
      setLoading(false)
      return
    }
    try {
      const res = await window.api.getCreditNote({ id })
      if (!res.ok) {
        setNotFound(true)
        return
      }
      setNote(res.creditNote)
      setLines(res.lines)
      setNotFound(false)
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
  }, [id, t, toast])

  useEffect(() => {
    void load()
  }, [load])

  const warehouseId = useDefaultWarehouseId()
  const draftNoteId = note?.status === 'draft' ? note.id : null
  const storedLots = useDocumentLots('sales_credit_note', draftNoteId)
  const lotLines = lines
    .filter((l) => l.itemId !== null && l.restock)
    .map((l) => {
      const item = l.itemId ? masters.items.find((i) => i.id === l.itemId) : undefined
      return {
        lineId: l.id,
        itemId: l.itemId ?? '',
        label: `${item?.sku ?? ''} · ${item?.name ?? l.description}`,
        qty: l.qty,
      }
    })
  const lotRequired = useLotRequiredLine(lotLines, postFail)

  const number = note ? docNumberOf(note) : ''
  useBreadcrumbLabel(note ? `${t('route.creditNoteDetail')} ${number}` : null)

  const goBack = () => {
    if (!route) return
    if (route.canGoBack) route.back()
    else route.navigate('sales')
  }

  const act = async (kind: 'post' | 'void', onFail?: (message: string | null) => void) => {
    if (!note) return false
    setBusy(true)
    try {
      const res =
        kind === 'post'
          ? await window.api.postCreditNote({ creditNoteId: note.id })
          : await window.api.voidCreditNote({ creditNoteId: note.id })
      if (!res.ok) {
        if (kind === 'post') onFail?.(res.message ?? null)
        toast?.({
          title: t('sales.detail.actionFailed'),
          description: businessErrorMessage(t, res),
          variant: 'destructive',
        })
        return false
      }
      toast?.({
        title: kind === 'post' ? t('sales.creditNote.posted') : t('sales.creditNote.voided'),
      })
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

  if (!note || loading || notFound) {
    return (
      <DetailShell
        title={t('route.creditNoteDetail')}
        loading={loading}
        notFound={!loading}
        onBack={goBack}
        testId="credit-note-detail"
      />
    )
  }

  const customer = masters.customers.find((c) => c.id === note.customerId)
  const actions = (
    <>
      {note.status === 'posted' && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="gap-1.5 text-destructive hover:text-destructive"
          disabled={busy}
          onClick={() => setConfirm('void')}
          data-testid="credit-note-detail-void"
        >
          <XCircle className="h-4 w-4" />
          {t('sales.detail.void')}
        </Button>
      )}
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="gap-1.5"
        onClick={() =>
          setPreview(
            creditNoteToDocument(note, lines, {
              customers: masters.customers,
              items: masters.items,
              draftWatermark: t('sales.print.draftWatermark'),
              title: t('sales.print.creditNoteTitle'),
            })
          )
        }
        data-testid="credit-note-detail-print"
      >
        <Printer className="h-4 w-4" />
        {t('sales.detail.print')}
      </Button>
      {note.status === 'posted' && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="gap-1.5"
          onClick={() => setEinvoiceOpen(true)}
          data-testid="credit-note-detail-einvoice"
        >
          <FileCode2 className="h-4 w-4" />
          {t('einvoice.button')}
        </Button>
      )}
      {note.status === 'draft' && (
        <Button
          type="button"
          size="sm"
          className="gap-1.5"
          disabled={busy}
          onClick={() => setConfirm('post')}
          data-testid="credit-note-detail-post"
        >
          <Send className="h-4 w-4" />
          {t('sales.detail.post')}
        </Button>
      )}
    </>
  )

  const linked: LinkedDocumentItem[] = note.invoiceId
    ? [
        {
          key: `inv-${note.invoiceId}`,
          kind: 'invoice',
          number: note.invoiceDocumentNumber ?? note.invoiceId,
          onOpen: () => route?.navigate('invoiceDetail', { id: note.invoiceId as string }),
        },
      ]
    : []

  return (
    <>
      <DetailShell
        title={`${t('route.creditNoteDetail')} ${number}`}
        subtitle={note.customerName ?? customer?.name}
        actions={actions}
        loading={false}
        notFound={false}
        onBack={goBack}
        testId="credit-note-detail"
        side={
          <>
            <LinkedDocuments items={linked} testId="credit-note-detail-linked" />
            <MailLogList documentType="sales_credit_note" documentId={note.id} />
            <AttachmentsPanel
              entity="sales_credit_note"
              entityId={note.id}
              testId="credit-note-detail-attachments"
            />
          </>
        }
      >
        <DocumentHeaderCard
          testId="credit-note-detail-header"
          typeLabel={t('route.creditNoteDetail')}
          number={number}
          status={<StatusBadge status={note.status} raw />}
          party={{
            label: t('documents.customer'),
            name: note.customerName ?? customer?.name ?? note.customerId,
            sub: customer?.code,
            onOpen: route
              ? () => route.navigate('customerDetail', { id: note.customerId })
              : undefined,
          }}
          facts={[
            {
              label: t('sales.detail.issueDate'),
              value: <DateCell value={note.issuedAtUtc ?? note.createdAt} />,
            },
            { label: t('sales.creditNote.invoice'), value: note.invoiceDocumentNumber ?? '–' },
            { label: t('sales.form.currency'), value: note.currencyCode },
            ...(note.reason ? [{ label: t('sales.creditNote.reason'), value: note.reason }] : []),
          ]}
          notice={
            note.status === 'draft' ? (
              <p className="rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
                {t('sales.creditNote.draftNotice')}
              </p>
            ) : undefined
          }
          totals={
            <DocumentTotals
              currency={note.currencyCode}
              subtotal={note.subtotal}
              tax={note.taxAmount}
              total={note.total}
              testId="credit-note-detail-totals"
              fx={
                note.currencyCode !== baseCurrency()
                  ? {
                      currency: note.currencyCode,
                      rate: note.fxRateLocked,
                      rateSource: 'locked',
                      amounts: [
                        { label: t('documents.total'), amount: note.total, idr: note.totalBase },
                      ],
                    }
                  : undefined
              }
            />
          }
        />
        <DocumentLinesTable
          side="sales"
          currency={note.currencyCode}
          testId="credit-note-detail-lines"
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
              amount: l.lineSubtotal,
              note:
                l.itemId && l.restock ? (
                  <span className="mt-0.5 inline-flex items-center gap-1 text-[0.6875rem] text-emerald-700 dark:text-emerald-400">
                    <PackageCheck className="h-3 w-3" />
                    {t('sales.creditNote.restocked')}
                  </span>
                ) : undefined,
            }
          })}
        />
        {note.status === 'draft' && (
          <DocumentLotsPanel
            docType="sales_credit_note"
            docId={draftNoteId}
            warehouseId={warehouseId}
            direction="in"
            lines={lotLines}
            lotsByLine={storedLots.byLine}
            onLots={() => {
              lotRequired.handled()
              storedLots.reload()
            }}
            autoOpenLineId={lotRequired.lineId}
            testId="credit-note-detail-lots"
          />
        )}
      </DetailShell>
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={
          confirm === 'post' ? t('sales.creditNote.postTitle') : t('sales.creditNote.voidTitle')
        }
        description={
          confirm === 'post'
            ? t('sales.creditNote.postBody', {
                number,
                total: f.money(note.total, note.currencyCode),
              })
            : t('sales.creditNote.voidBody', { number })
        }
        confirmLabel={confirm === 'post' ? t('sales.detail.post') : t('sales.detail.void')}
        variant={confirm === 'void' ? 'destructive' : 'default'}
        testId="credit-note-confirm"
        onConfirm={async () => {
          setPostFail(null)
          if (confirm && (await act(confirm, setPostFail))) setConfirm(null)
        }}
      />
      <DocumentPreviewModal
        open={preview !== null}
        onOpenChange={(o) => !o && setPreview(null)}
        document={preview}
        mailTarget={
          note.status === 'posted'
            ? {
                documentType: 'sales_credit_note',
                documentId: note.id,
                defaultTo: customer?.email,
                canAttachEinvoice: true,
              }
            : undefined
        }
      />
      <EinvoiceExportDialog
        open={einvoiceOpen}
        onOpenChange={setEinvoiceOpen}
        documentType="sales_credit_note"
        documentId={note.id}
        documentNumber={number}
        creditReason={note.reason}
      />
    </>
  )
}
