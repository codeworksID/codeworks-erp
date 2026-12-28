/**
 * Server sales documents → template-engine `DocumentModel` (print / PDF).
 * Everything printed comes from main: documentNumber, lines, totals,
 * amountPaid, balanceDue, locked FX. Drafts get a "DRAFT" watermark.
 */
import {
  balanceDueOf,
  customerParty,
  docNumberOf,
  type ServerDocLine,
  toDocumentLines,
} from '@renderer/lib/documentModels'
import type { DocumentModel } from '@renderer/lib/documentTemplateEngine'
import { baseCurrency } from '@renderer/state/Region'
import type {
  CreditNote,
  CreditNoteLine,
  Customer,
  InventoryItem,
  SalesInvoice,
  SalesOrder,
  SalesQuote,
} from '@shared/ipc'

export interface PrintContext {
  customers: readonly Customer[]
  items: readonly InventoryItem[]
  /** Translated "DRAFT" watermark text. */
  draftWatermark: string
}

function watermark(status: string, ctx: PrintContext): { watermark?: string } {
  return status === 'draft' ? { watermark: ctx.draftWatermark } : {}
}

export function invoiceToDocument(
  invoice: SalesInvoice,
  lines: readonly ServerDocLine[],
  ctx: PrintContext & { orderNumber?: string | null | undefined }
): DocumentModel {
  const cust = ctx.customers.find((c) => c.id === invoice.customerId)
  return {
    kind: 'sales_invoice',
    documentNumber: docNumberOf(invoice),
    date: invoice.issuedAtUtc ?? invoice.postedAtUtc ?? invoice.createdAt,
    dueDate: invoice.dueAtUtc,
    referenceNumber: ctx.orderNumber ?? null,
    status: invoice.status,
    currencyCode: invoice.currencyCode,
    party: customerParty(cust, invoice.customerName ?? invoice.customerId),
    lines: toDocumentLines(lines, ctx.items),
    subtotal: invoice.subtotal,
    taxAmount: invoice.taxAmount,
    total: invoice.total,
    amountPaid: invoice.amountPaid ?? '0',
    balanceDue: balanceDueOf(invoice),
    ...(invoice.currencyCode !== baseCurrency()
      ? {
          fx: {
            rate: invoice.fxRateLocked,
            baseCurrency: baseCurrency(),
            totalBase: invoice.totalBase ?? null,
            taxAmountBase: invoice.taxAmountBase ?? null,
          },
        }
      : {}),
    ...watermark(invoice.status, ctx),
  }
}

export function quoteOrOrderToDocument(
  kind: 'sales_quote' | 'sales_order',
  doc: SalesQuote | SalesOrder,
  lines: readonly ServerDocLine[],
  ctx: PrintContext
): DocumentModel {
  const cust = ctx.customers.find((c) => c.id === doc.customerId)
  return {
    kind,
    documentNumber: docNumberOf(doc),
    date: doc.issuedAtUtc ?? doc.createdAt,
    status: doc.status,
    currencyCode: doc.currencyCode,
    party: customerParty(cust, doc.customerName ?? doc.customerId),
    lines: toDocumentLines(lines, ctx.items),
    subtotal: doc.subtotal,
    taxAmount: doc.taxAmount ?? '0',
    total: doc.total,
    ...watermark(doc.status, ctx),
  }
}

export function creditNoteToDocument(
  note: CreditNote,
  lines: readonly CreditNoteLine[],
  ctx: PrintContext & { title: string }
): DocumentModel {
  const cust = ctx.customers.find((c) => c.id === note.customerId)
  return {
    kind: 'sales_credit_note',
    title: ctx.title,
    documentNumber: docNumberOf(note),
    date: note.issuedAtUtc ?? note.createdAt,
    referenceNumber: note.invoiceDocumentNumber,
    status: note.status,
    currencyCode: note.currencyCode,
    party: customerParty(cust, note.customerName ?? note.customerId),
    lines: toDocumentLines(
      lines.map((l) => ({
        id: l.id,
        itemId: l.itemId,
        description: l.description,
        qty: l.qty,
        unitPrice: l.unitPrice,
        taxRate: l.taxRate,
        lineTotal: l.lineSubtotal,
      })),
      ctx.items
    ),
    subtotal: note.subtotal,
    taxAmount: note.taxAmount,
    total: note.total,
    ...(note.reason ? { customNotes: note.reason } : {}),
    ...watermark(note.status, ctx),
  }
}
