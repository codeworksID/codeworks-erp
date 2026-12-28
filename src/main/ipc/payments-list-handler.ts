/**
 * Payment listings for the invoice / bill detail panels
 * (`sales:listInvoicePayments`, `purchasing:listBillPayments`).
 *
 * Posted documents with live payments can no longer be voided until the
 * payments are reversed, so the renderer lists each document's payments
 * (including voided ones, flagged by `voidedAtUtc`) and offers a
 * per-payment "Void payment" action. Thin read adapters over the
 * services' existing queries.
 */
import { listBillPayments } from '../purchasing/service'
import { listInvoicePayments } from '../sales/service'

export function handleSalesListInvoicePayments(input: { invoiceId: string }) {
  return { ok: true as const, payments: listInvoicePayments(input.invoiceId) }
}

export function handlePurchasingListBillPayments(input: { billId: string }) {
  return { ok: true as const, payments: listBillPayments(input.billId) }
}
