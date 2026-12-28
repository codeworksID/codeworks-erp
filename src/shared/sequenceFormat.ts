/**
 * Pure document-number formatting shared by main (the allocator, which is the
 * source of truth) and the renderer (pattern previews in Settings).
 *
 * Supported pattern placeholders:
 *   - `[0-999]`, `[0-9999]`, `[0001]`, `[SEQ]`: sequential counter, zero-padded
 *     to the token width (the number grows past the width rather than wrapping).
 *   - `[YYYY]`, `[YY]`, `[MM]`, `[DD]`: taken from the document date.
 */

export type SequenceType =
  | 'sales_invoice'
  | 'sales_order'
  | 'sales_quote'
  | 'purchase_order'
  | 'vendor_bill'
  | 'customer'
  | 'supplier'
  | 'inventory_item'
  | 'journal_entry'
  | 'sales_credit_note'
  | 'purchase_debit_note'
  | 'stock_adjustment'
  | 'stock_transfer'
  | 'delivery_order'
  | 'goods_receipt'
  | 'purchase_request'
  | 'work_order'

export type SequenceResetPolicy = 'never' | 'yearly' | 'monthly'

/** Persisted in the `settings` table under `sequenceSettingsKey(type)` as JSON. */
export interface SequenceSettings {
  pattern: string
  nextNumber: number
  resetPolicy: SequenceResetPolicy
  /** Period key (`YYYY` or `YYYY-MM`) the counter was last reset for. */
  lastResetKey?: string
}

export const SEQUENCE_TYPES: readonly SequenceType[] = [
  'sales_invoice',
  'sales_order',
  'sales_quote',
  'purchase_order',
  'vendor_bill',
  'customer',
  'supplier',
  'inventory_item',
  'journal_entry',
  'sales_credit_note',
  'purchase_debit_note',
  'stock_adjustment',
  'stock_transfer',
  'delivery_order',
  'goods_receipt',
  'purchase_request',
  'work_order',
]

export const DEFAULT_SEQUENCE_PATTERNS: Record<SequenceType, string> = {
  sales_invoice: 'INV-[0-999]/[YYYY]',
  sales_order: 'SO-[0-999]/[YYYY]',
  sales_quote: 'SQ-[0-999]/[YYYY]',
  purchase_order: 'PO-[0-999]/[YYYY]',
  vendor_bill: 'BILL-[0-999]/[YYYY]',
  customer: 'CUST-[0-999]',
  supplier: 'SUP-[0-999]',
  inventory_item: 'ITEM-[0-999]',
  journal_entry: 'JV-[0-999]/[YYYY]',
  sales_credit_note: 'CN-[0-999]/[YYYY]',
  purchase_debit_note: 'DN-[0-999]/[YYYY]',
  stock_adjustment: 'ADJ-[0-999]/[YYYY]',
  stock_transfer: 'TRF-[0-999]/[YYYY]',
  delivery_order: 'SJ-[0-999]/[YYYY]',
  goods_receipt: 'PB-[0-999]/[YYYY]',
  purchase_request: 'PR-[0-999]/[YYYY]',
  work_order: 'WO-[0-999]/[YYYY]',
}

/** Document types whose code follows the Indonesian name at home (SJ, PB). */
const FOREIGN_SEQUENCE_PATTERNS: Partial<Record<SequenceType, string>> = {
  delivery_order: 'DO-[0-999]/[YYYY]',
  goods_receipt: 'GRN-[0-999]/[YYYY]',
}

/**
 * The default pattern for `type` in `country`: `DEFAULT_SEQUENCE_PATTERNS`,
 * except that delivery orders and goods receipts use DO- / GRN- outside
 * Indonesia. A saved
 * `sequence.config.<type>` always wins over this default.
 */
export function defaultSequencePattern(type: SequenceType, country: string): string {
  const pattern = DEFAULT_SEQUENCE_PATTERNS[type]
  if (country === 'ID') return pattern
  return FOREIGN_SEQUENCE_PATTERNS[type] ?? pattern
}

export const DEFAULT_RESET_POLICY: Record<SequenceType, SequenceResetPolicy> = {
  sales_invoice: 'yearly',
  sales_order: 'yearly',
  sales_quote: 'yearly',
  purchase_order: 'yearly',
  vendor_bill: 'yearly',
  customer: 'never',
  supplier: 'never',
  inventory_item: 'never',
  journal_entry: 'yearly',
  sales_credit_note: 'yearly',
  purchase_debit_note: 'yearly',
  stock_adjustment: 'yearly',
  stock_transfer: 'yearly',
  delivery_order: 'yearly',
  goods_receipt: 'yearly',
  purchase_request: 'yearly',
  work_order: 'yearly',
}

export function sequenceSettingsKey(type: SequenceType): string {
  return `sequence.config.${type}`
}

const COUNTER_TOKEN = /\[(0-9+|0+1?|seq)\]/gi
const MAX_PATTERN_LENGTH = 60

/** True when the pattern contains exactly one counter token. */
export function hasCounterToken(pattern: string): boolean {
  return (pattern.match(COUNTER_TOKEN) ?? []).length === 1
}

/** Returns an error message, or null when the pattern is usable. */
export function validateSequencePattern(pattern: string): string | null {
  if (typeof pattern !== 'string' || pattern.trim().length === 0) return 'Pattern is empty'
  if (pattern.length > MAX_PATTERN_LENGTH) return `Pattern exceeds ${MAX_PATTERN_LENGTH} characters`
  if (!hasCounterToken(pattern))
    return 'Pattern must contain exactly one counter token, e.g. [0-999]'
  return null
}

/** Period key used to decide whether a yearly/monthly counter must reset. */
export function resetPeriodKey(policy: SequenceResetPolicy, date: Date): string | undefined {
  const yyyy = String(date.getFullYear())
  if (policy === 'yearly') return yyyy
  if (policy === 'monthly') return `${yyyy}-${String(date.getMonth() + 1).padStart(2, '0')}`
  return undefined
}

export function formatDocumentCode(
  pattern: string,
  nextNumber: number,
  date: Date = new Date()
): string {
  if (!pattern || typeof pattern !== 'string') return String(nextNumber)

  const yyyy = String(date.getFullYear())
  const yy = yyyy.slice(-2)
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')

  return pattern
    .replace(/\[YYYY\]/gi, yyyy)
    .replace(/\[YY\]/gi, yy)
    .replace(/\[MM\]/gi, mm)
    .replace(/\[DD\]/gi, dd)
    .replace(COUNTER_TOKEN, (_match, token: string) => {
      const raw = token.toLowerCase()
      let padLength = 3
      if (raw.startsWith('0-')) padLength = Math.max(1, raw.length - 2)
      else if (raw !== 'seq') padLength = Math.max(1, raw.length)
      return String(nextNumber).padStart(padLength, '0')
    })
}
