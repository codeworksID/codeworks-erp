/**
 * Document Numbering & Sequence helpers (renderer side).
 *
 * Main is the source of truth for document numbers: it allocates codes
 * inside the create transaction (`src/main/sequences/*`) and exposes
 * `sequences:list|update|peek`. The renderer only:
 *   - previews patterns with the shared formatter (`@shared/sequenceFormat`),
 *   - shows a non-consuming `peekSequence` suggestion in "new" dialogs,
 *   - edits pattern / next number / reset policy in Settings (admin).
 *
 * No counters are kept in localStorage any more — concurrent windows or a
 * cleared cache used to hand out duplicate numbers.
 */
import {
  DEFAULT_RESET_POLICY,
  DEFAULT_SEQUENCE_PATTERNS,
  formatDocumentCode,
  hasCounterToken,
  SEQUENCE_TYPES,
  type SequenceResetPolicy,
  type SequenceType,
  validateSequencePattern,
} from '@shared/sequenceFormat'

export type { SequenceResetPolicy, SequenceType }
export {
  DEFAULT_RESET_POLICY,
  DEFAULT_SEQUENCE_PATTERNS,
  formatDocumentCode,
  hasCounterToken,
  SEQUENCE_TYPES,
  validateSequencePattern,
}
/** Back-compat alias for older imports. */
export type DocumentType = SequenceType

export type SequenceCategory = 'sales' | 'purchasing' | 'masters' | 'accounting'

/** Display metadata per sequence type (labels are i18n keys). */
export const SEQUENCE_META: Record<
  SequenceType,
  { category: SequenceCategory; labelKey: string; descriptionKey: string }
> = {
  sales_invoice: {
    category: 'sales',
    labelKey: 'sequence.sales_invoice.label',
    descriptionKey: 'sequence.sales_invoice.desc',
  },
  sales_order: {
    category: 'sales',
    labelKey: 'sequence.sales_order.label',
    descriptionKey: 'sequence.sales_order.desc',
  },
  sales_quote: {
    category: 'sales',
    labelKey: 'sequence.sales_quote.label',
    descriptionKey: 'sequence.sales_quote.desc',
  },
  purchase_order: {
    category: 'purchasing',
    labelKey: 'sequence.purchase_order.label',
    descriptionKey: 'sequence.purchase_order.desc',
  },
  vendor_bill: {
    category: 'purchasing',
    labelKey: 'sequence.vendor_bill.label',
    descriptionKey: 'sequence.vendor_bill.desc',
  },
  customer: {
    category: 'masters',
    labelKey: 'sequence.customer.label',
    descriptionKey: 'sequence.customer.desc',
  },
  supplier: {
    category: 'masters',
    labelKey: 'sequence.supplier.label',
    descriptionKey: 'sequence.supplier.desc',
  },
  inventory_item: {
    category: 'masters',
    labelKey: 'sequence.inventory_item.label',
    descriptionKey: 'sequence.inventory_item.desc',
  },
  journal_entry: {
    category: 'accounting',
    labelKey: 'sequence.journal_entry.label',
    descriptionKey: 'sequence.journal_entry.desc',
  },
  sales_credit_note: {
    category: 'sales',
    labelKey: 'sequence.sales_credit_note.label',
    descriptionKey: 'sequence.sales_credit_note.desc',
  },
  purchase_debit_note: {
    category: 'purchasing',
    labelKey: 'sequence.purchase_debit_note.label',
    descriptionKey: 'sequence.purchase_debit_note.desc',
  },
  stock_adjustment: {
    category: 'masters',
    labelKey: 'sequence.stock_adjustment.label',
    descriptionKey: 'sequence.stock_adjustment.desc',
  },
  stock_transfer: {
    category: 'masters',
    labelKey: 'sequence.stock_transfer.label',
    descriptionKey: 'sequence.stock_transfer.desc',
  },
  delivery_order: {
    category: 'sales',
    labelKey: 'sequence.delivery_order.label',
    descriptionKey: 'sequence.delivery_order.desc',
  },
  goods_receipt: {
    category: 'purchasing',
    labelKey: 'sequence.goods_receipt.label',
    descriptionKey: 'sequence.goods_receipt.desc',
  },
  purchase_request: {
    category: 'purchasing',
    labelKey: 'sequence.purchase_request.label',
    descriptionKey: 'sequence.purchase_request.desc',
  },
  work_order: {
    category: 'masters',
    labelKey: 'sequence.work_order.label',
    descriptionKey: 'sequence.work_order.desc',
  },
}

export const RESET_POLICIES: readonly SequenceResetPolicy[] = ['never', 'yearly', 'monthly']

/** Quick variable chips for the pattern editor (labels are i18n keys). */
export const AVAILABLE_VARIABLES: ReadonlyArray<{ tag: string; labelKey: string }> = [
  { tag: '[0-999]', labelKey: 'sequence.var.counter3' },
  { tag: '[0-9999]', labelKey: 'sequence.var.counter4' },
  { tag: '[YYYY]', labelKey: 'sequence.var.yyyy' },
  { tag: '[YY]', labelKey: 'sequence.var.yy' },
  { tag: '[MM]', labelKey: 'sequence.var.mm' },
  { tag: '[DD]', labelKey: 'sequence.var.dd' },
]

/**
 * Ask main for the code the next create of `type` would receive, without
 * consuming it. Returns null when unavailable (older main, error) — the
 * caller then simply submits an empty code and main allocates.
 */
export async function peekNextCode(type: SequenceType): Promise<string | null> {
  try {
    if (typeof window === 'undefined' || !window.api?.peekSequence) return null
    const res = await window.api.peekSequence({ type })
    return res.ok ? res.code : null
  } catch {
    return null
  }
}
