/**
 * journalRefs — turn a journal entry's `refType` / `refId` / memo into
 * something a bookkeeper can read and click:
 *
 *   - `refKind(refType)` → canonical source kind ('sales_invoice', 'payment_received', …),
 *     with the `_void` suffix and legacy aliases ('invoice', 'payment') folded.
 *   - `refRoute(kind)` → the detail route that opens the source document
 *     (null for kinds without a detail page, e.g. stock adjustments).
 *   - `parseMemoDocNumber(memo)` → the document number embedded in the
 *     system memo ("Sales invoice INV-001/2026" → "INV-001/2026").
 *
 * Payments carry the PAYMENT id as `refId`; main pre-resolves every entry
 * to `linkType` / `linkId` / `documentNumber` (src/main/accounting/doc-ref.ts),
 * so links never need a search. `parseMemoDocNumber` is only a display
 * fallback for entries whose source document no longer exists.
 */
import type { ParamRouteKey } from '@renderer/router'

export type RefKind =
  | 'sales_invoice'
  | 'vendor_bill'
  | 'sales_credit_note'
  | 'purchase_debit_note'
  | 'payment_received'
  | 'payment_made'
  | 'stock_adjustment'
  | 'stock_transfer'
  | 'sales_order'
  | 'sales_quote'
  | 'purchase_order'
  | 'manual'
  | 'other'

const ALIASES: Readonly<Record<string, RefKind>> = {
  sales_invoice: 'sales_invoice',
  invoice: 'sales_invoice',
  vendor_bill: 'vendor_bill',
  bill: 'vendor_bill',
  sales_credit_note: 'sales_credit_note',
  credit_note: 'sales_credit_note',
  purchase_debit_note: 'purchase_debit_note',
  debit_note: 'purchase_debit_note',
  payment_received: 'payment_received',
  payment: 'payment_received',
  payment_made: 'payment_made',
  stock_adjustment: 'stock_adjustment',
  stock_transfer: 'stock_transfer',
  sales_order: 'sales_order',
  sales_quote: 'sales_quote',
  purchase_order: 'purchase_order',
}

/** True when the refType is a reversal ("…_void"). */
export function isVoidRef(refType: string | null | undefined): boolean {
  return typeof refType === 'string' && refType.endsWith('_void')
}

/** Canonical kind for a refType (null/empty → 'manual'). */
export function refKind(refType: string | null | undefined): RefKind {
  if (!refType) return 'manual'
  const base = isVoidRef(refType) ? refType.slice(0, -'_void'.length) : refType
  return ALIASES[base] ?? 'other'
}

const ROUTES: Partial<Record<RefKind, ParamRouteKey>> = {
  sales_invoice: 'invoiceDetail',
  vendor_bill: 'billDetail',
  sales_credit_note: 'creditNoteDetail',
  purchase_debit_note: 'debitNoteDetail',
  sales_order: 'orderDetail',
  sales_quote: 'quoteDetail',
  purchase_order: 'poDetail',
}

/** Detail route that opens the source document with `{ id: refId }`. */
export function refRoute(kind: RefKind): ParamRouteKey | null {
  return ROUTES[kind] ?? null
}

/** Payments link to the invoice / bill they settle (resolved by document number). */
export function paymentTarget(kind: RefKind): { route: ParamRouteKey; entity: string } | null {
  if (kind === 'payment_received') return { route: 'invoiceDetail', entity: 'invoice' }
  if (kind === 'payment_made') return { route: 'billDetail', entity: 'bill' }
  return null
}

const MEMO_PATTERNS: readonly RegExp[] = [
  /^(?:void )?sales invoice (.+)$/i,
  /^(?:void )?vendor bill (.+)$/i,
  /^(?:void )?credit note (.+)$/i,
  /^(?:void )?debit note (.+)$/i,
  /^payment for (?:invoice|bill) (.+)$/i,
  /^stock (?:adjustment|opname) (.+)$/i,
  /^(?:penyesuaian stok|stok opname) (.+)$/i,
]

/** Document number embedded in a system memo, or null for free-text memos. */
export function parseMemoDocNumber(memo: string | null | undefined): string | null {
  if (!memo) return null
  const text = memo.trim()
  for (const re of MEMO_PATTERNS) {
    const m = re.exec(text)
    if (m?.[1]) return m[1].trim()
  }
  return null
}

/** i18n key for a kind's label ("Faktur Penjualan", "Penerimaan Pembayaran", …). */
export function refKindLabelKey(kind: RefKind): string {
  return `accounting.ref.${kind}`
}
