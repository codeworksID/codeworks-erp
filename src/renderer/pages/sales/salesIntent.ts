/**
 * Cross-page intents for the Sales module.
 *
 * Detail pages (another route) ask SalesPage to open on a given tab or
 * with a form ("Ubah", "Buat Faktur dari Pesanan", "Duplikat", "Buat Nota
 * Kredit") by calling `requestSalesIntent()` right before
 * `navigate('sales')`; SalesPage consumes it once on mount. Same pattern as
 * `requestSettingsTab` in lib/navigation.ts (the `sales` route takes no
 * params).
 *
 * The last active list tab is remembered too, so "Kembali" from a detail
 * page lands on the tab the user came from.
 */

export type SalesTab =
  | 'quotes'
  | 'orders'
  | 'deliveries'
  | 'invoices'
  | 'creditNotes'
  | 'recurring'
  | 'priceLists'
  | 'commission'
  | 'aging'
export type SalesDocKind = 'quote' | 'order' | 'invoice'
export type AgingBucket = 'current' | 'b0_30' | 'b31_60' | 'b61_90' | 'b90Plus'

export const SALES_TABS: readonly SalesTab[] = [
  'quotes',
  'orders',
  'deliveries',
  'invoices',
  'creditNotes',
  'recurring',
  'priceLists',
  'commission',
  'aging',
]

/** Open a quote / order / invoice form. */
export interface SalesFormRequest {
  kind: SalesDocKind
  /** Edit this draft. */
  editId?: string | undefined
  /** Prefill from an accepted quote (lines, customer, currency; links salesQuoteId). */
  fromQuoteId?: string | undefined
  /** Prefill from a confirmed order (invoice: links salesOrderId). */
  fromOrderId?: string | undefined
  /** Copy customer / currency / lines of this document (same kind). */
  duplicateId?: string | undefined
}

export interface SalesIntent {
  tab?: SalesTab | undefined
  form?: SalesFormRequest | undefined
  /** Open the credit-note form for this invoice. */
  creditNoteFromInvoiceId?: string | undefined
  /** Open an empty credit-note form. */
  newCreditNote?: boolean | undefined
  /** Open the "new recurring invoice" dialog. */
  newRecurring?: boolean | undefined
  /** Open the recurring-template dialog prefilled from this invoice. */
  recurringFromInvoiceId?: string | undefined
  /** Pre-set invoice list filters. */
  invoiceFilter?: { customerId?: string | undefined; bucket?: AgingBucket | undefined } | undefined
}

let pending: SalesIntent | null = null
let lastTab: SalesTab = 'invoices'

export function requestSalesIntent(intent: SalesIntent): void {
  pending = intent
}

/** Read and clear the pending intent. */
export function consumeSalesIntent(): SalesIntent | null {
  const i = pending
  pending = null
  return i
}

/** Read the pending intent without clearing it (safe in render / state initializers). */
export function peekSalesIntent(): SalesIntent | null {
  return pending
}

/** Drop the pending intent (call from an effect after reading it with peek). */
export function clearSalesIntent(): void {
  pending = null
}

export function rememberSalesTab(tab: SalesTab): void {
  lastTab = tab
}

export function lastSalesTab(): SalesTab {
  return lastTab
}
