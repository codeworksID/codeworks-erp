/**
 * DebitNoteDetailPage — `debitNoteDetail` route ({ id }): a purchase return
 * (retur pembelian / nota debit).
 *
 * Header (number, status, supplier link, date, source bill link, reason,
 * totals + IDR equivalent), lines with the "kembali ke stok" flag, linked
 * bill, attachments. Actions: draft → Posting · Batalkan; posted → Batalkan.
 * Posting reduces the bill's balance (and stock for restocked lines).
 */

import { DocumentPreviewModal } from '@renderer/components/document/DocumentPreviewModal'
import {
  AttachmentsPanel,
  DocumentHeaderCard,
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
import { MailLogList } from '@renderer/components/mail/MailLogList'
import { StatusBadge } from '@renderer/components/StatusBadge'
import { Button } from '@renderer/components/ui/button'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { supplierParty, toDocumentLines } from '@renderer/lib/documentModels'
import type { DocumentModel } from '@renderer/lib/documentTemplateEngine'
import { toDecimalSafe, useFormatters } from '@renderer/lib/format'
import { useBreadcrumbLabel, useOptionalRoute, useRouteParams } from '@renderer/router'
import type { DebitNote, DebitNoteLine, InventoryItem, Supplier } from '@shared/ipc'
import { CheckCircle2, Printer, XCircle } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { DetailFrame } from './components/DetailFrame'
import { LinesTable } from './components/LinesTable'
import { debitNoteDate, errorText, purchasingErrorMessage } from './components/purchasingUtils'

type Pending = 'post' | 'void' | null

export function DebitNoteDetailPage({ debitNoteId }: { debitNoteId?: string } = {}) {
  const t = useT()
  const f = useFormatters()
  const toast = useOptionalToast()?.toast ?? null
  const route = useOptionalRoute()
  const params = useRouteParams('debitNoteDetail')
  const id = debitNoteId ?? params.id ?? ''

  const [note, setNote] = useState<DebitNote | null>(null)
  const [lines, setLines] = useState<DebitNoteLine[]>([])
  const [items, setItems] = useState<InventoryItem[]>([])
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [preview, setPreview] = useState<DocumentModel | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState<Pending>(null)
  const [postFail, setPostFail] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!id) {
      setError(t('purchasing.detail.notFound'))
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const [res, itemRes, supRes] = await Promise.all([
        window.api.getDebitNote({ id }),
        window.api.listInventoryItems({}),
        window.api.listSuppliers({}).catch(() => null),
      ])
      if (!res.ok) {
        setError(purchasingErrorMessage(t, res))
        return
      }
      setNote(res.debitNote)
      setLines(res.lines)
      setItems(itemRes.items)
      setSuppliers(supRes?.suppliers ?? [])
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
  const draftNoteId = note?.status === 'draft' ? note.id : null
  const storedLots = useDocumentLots('purchase_debit_note', draftNoteId)
  const lotLines = lines
    .filter((l) => l.itemId !== null && l.restock)
    .map((l) => {
      const item = l.itemId ? items.find((i) => i.id === l.itemId) : undefined
      return {
        lineId: l.id,
        itemId: l.itemId ?? '',
        label: `${item?.sku ?? ''} · ${item?.name ?? l.description}`,
        qty: l.qty,
      }
    })
  const lotRequired = useLotRequiredLine(lotLines, postFail)

  const number = note?.documentNumber ?? t('purchasing.form.draftNumber')
  useBreadcrumbLabel(note ? `${t('route.debitNoteDetail')} ${number}` : null)

  const act = async (kind: 'post' | 'void', onFail?: (message: string | null) => void) => {
    if (!note) return
    setBusy(true)
    try {
      const res =
        kind === 'post'
          ? await window.api.postDebitNote({ debitNoteId: note.id })
          : await window.api.voidDebitNote({ debitNoteId: note.id })
      if (!res.ok) {
        if (kind === 'post') onFail?.(res.message ?? null)
        toast?.({
          title: t('error.generic'),
          description: purchasingErrorMessage(t, res),
          variant: 'destructive',
        })
        return
      }
      toast?.({ title: kind === 'post' ? t('purchasing.dn.posted') : t('purchasing.dn.voided') })
      await load()
    } catch (err) {
      toast?.({ title: t('error.generic'), description: errorText(err), variant: 'destructive' })
    } finally {
      setBusy(false)
    }
  }

  const printModel = (n: DebitNote): DocumentModel => ({
    kind: 'purchase_debit_note',
    title: t('purchasing.dn.printTitle'),
    documentNumber: n.documentNumber ?? n.id,
    date: n.issuedAtUtc ?? n.createdAt,
    referenceNumber: n.billDocumentNumber ?? null,
    status: n.status,
    currencyCode: n.currencyCode,
    party: supplierParty(
      suppliers.find((sup) => sup.id === n.supplierId),
      n.supplierName ?? n.supplierId
    ),
    lines: toDocumentLines(
      lines.map((l) => ({
        id: l.id,
        itemId: l.itemId,
        description: l.description,
        qty: l.qty,
        unitPrice: l.unitCost,
        taxRate: l.taxRate,
        lineTotal: l.lineSubtotal,
      })),
      items
    ),
    subtotal: n.subtotal,
    taxAmount: n.taxAmount,
    total: n.total,
    ...(n.reason ? { customNotes: n.reason } : {}),
    ...(n.status === 'draft' ? { watermark: t('purchasing.dn.draftWatermark') } : {}),
  })

  const actions = note && (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => setPreview(printModel(note))}
        className="gap-1.5"
        data-testid="debit-note-print"
      >
        <Printer className="h-4 w-4" />
        {t('purchasing.detail.print')}
      </Button>
      {note.status !== 'void' && (
        <>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => setPending('void')}
            className="gap-1.5 text-destructive hover:text-destructive"
            data-testid="debit-note-void"
          >
            <XCircle className="h-4 w-4" />
            {t('purchasing.void')}
          </Button>
          {note.status === 'draft' && (
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => setPending('post')}
              className="gap-1.5"
              data-testid="debit-note-post"
            >
              <CheckCircle2 className="h-4 w-4" />
              {t('purchasing.post')}
            </Button>
          )}
        </>
      )}
    </>
  )

  const linked: LinkedDocumentItem[] = note?.billId
    ? [
        {
          key: `bill-${note.billId}`,
          kind: 'bill',
          number: note.billDocumentNumber ?? note.billId,
          onOpen: route
            ? () => route.navigate('billDetail', { id: note.billId as string })
            : undefined,
        },
      ]
    : []

  return (
    <DetailFrame
      title={note ? `${t('route.debitNoteDetail')} ${number}` : t('route.debitNoteDetail')}
      actions={actions}
      loading={loading && !note}
      error={error}
      onRetry={() => void load()}
      testId="debit-note-detail"
    >
      {note && (
        <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_20rem]">
          <div className="flex min-w-0 flex-col gap-6">
            <DocumentHeaderCard
              typeLabel={t('purchasing.dn.typeLabel')}
              number={number}
              status={<StatusBadge status={note.status} raw />}
              party={{
                label: t('purchasing.supplier'),
                name: note.supplierName ?? note.supplierId,
                onOpen: route
                  ? () => route.navigate('supplierDetail', { id: note.supplierId })
                  : undefined,
              }}
              facts={[
                { label: t('purchasing.dn.date'), value: f.date(debitNoteDate(note)) || '–' },
                {
                  label: t('purchasing.bill'),
                  value:
                    note.billId && route ? (
                      <button
                        type="button"
                        className="font-mono text-primary hover:underline"
                        onClick={() => route.navigate('billDetail', { id: note.billId as string })}
                        data-testid="debit-note-bill-link"
                      >
                        {note.billDocumentNumber ?? note.billId}
                      </button>
                    ) : (
                      (note.billDocumentNumber ?? '–')
                    ),
                },
                { label: t('sales.currency'), value: note.currencyCode },
                { label: t('purchasing.dn.reason'), value: note.reason || '–' },
              ]}
              totals={
                <DocumentTotals
                  currency={note.currencyCode}
                  subtotal={note.subtotal}
                  tax={note.taxAmount}
                  total={note.total}
                  fx={{
                    currency: note.currencyCode,
                    rate: note.fxRateLocked,
                    rateSource: 'locked',
                    amounts: [
                      { label: t('purchasing.total'), amount: note.total, idr: note.totalBase },
                    ],
                  }}
                  testId="debit-note-totals"
                />
              }
              notice={
                note.status === 'draft' ? (
                  <p className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
                    {t('purchasing.dn.draftNotice')}
                  </p>
                ) : undefined
              }
              testId="debit-note-header"
            />
            <LinesTable
              currency={note.currencyCode}
              testId="debit-note-lines"
              extraHeader={t('purchasing.dn.restock')}
              rows={lines.map((l) => {
                const item = l.itemId ? items.find((i) => i.id === l.itemId) : undefined
                return {
                  key: l.id,
                  name: item?.name ?? l.description,
                  sub: item?.sku,
                  qty: l.qty,
                  unit: item?.uom,
                  unitCost: l.unitCost,
                  taxRate: l.taxRate,
                  amount: lineTotal(l),
                  extra: l.restock ? t('purchasing.dn.yes') : t('purchasing.dn.no'),
                }
              })}
            />
            {note.status === 'draft' && (
              <DocumentLotsPanel
                docType="purchase_debit_note"
                docId={draftNoteId}
                warehouseId={warehouseId}
                direction="out"
                lines={lotLines}
                lotsByLine={storedLots.byLine}
                onLots={() => {
                  lotRequired.handled()
                  storedLots.reload()
                }}
                autoOpenLineId={lotRequired.lineId}
                testId="debit-note-detail-lots"
              />
            )}
          </div>
          <div className="flex flex-col gap-4">
            <LinkedDocuments items={linked} testId="debit-note-linked" />
            <MailLogList documentType="purchase_debit_note" documentId={note.id} />
            <AttachmentsPanel
              entity="purchase_debit_note"
              entityId={note.id}
              testId="debit-note-attachments"
            />
          </div>
        </div>
      )}

      <ConfirmDialog
        open={pending === 'post'}
        onOpenChange={(o) => !o && setPending(null)}
        title={t('purchasing.post')}
        description={t('purchasing.dn.confirmPost')}
        confirmLabel={t('purchasing.post')}
        cancelLabel={t('common.cancel')}
        busy={busy}
        onConfirm={async () => {
          setPending(null)
          setPostFail(null)
          await act('post', setPostFail)
        }}
        testId="debit-note-confirm-post"
      />
      <ConfirmDialog
        open={pending === 'void'}
        onOpenChange={(o) => !o && setPending(null)}
        title={t('purchasing.void')}
        description={t('purchasing.dn.confirmVoid')}
        confirmLabel={t('purchasing.void')}
        cancelLabel={t('common.cancel')}
        variant="destructive"
        busy={busy}
        onConfirm={async () => {
          setPending(null)
          await act('void')
        }}
        testId="debit-note-confirm-void"
      />
      <DocumentPreviewModal
        open={preview !== null}
        onOpenChange={(o) => !o && setPreview(null)}
        document={preview}
        mailTarget={
          note?.status === 'posted'
            ? {
                documentType: 'purchase_debit_note',
                documentId: note.id,
                defaultTo: suppliers.find((s) => s.id === note.supplierId)?.email,
              }
            : undefined
        }
      />
    </DetailFrame>
  )
}

/** Line amount incl. tax (main stores subtotal + tax separately). */
function lineTotal(l: DebitNoteLine): string {
  return toDecimalSafe(l.lineSubtotal).plus(toDecimalSafe(l.lineTax)).toFixed(4)
}
