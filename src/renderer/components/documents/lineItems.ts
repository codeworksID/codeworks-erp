/**
 * Pure line-item helpers shared by every document form.
 *
 * IMMUTABILITY: every helper returns NEW arrays / objects. Never mutate a
 * `LineDraft` in place — the old sales form shared one mutable constant
 * array between forms and edits leaked into the next new document.
 * `createEmptyLine()` always builds a fresh object with a unique key.
 *
 * Money is decimal.js only. The core recomputes the totals on save; the
 * preview here follows the same steps, so both show the same amounts.
 */

import { baseCurrency } from '@renderer/state/Region'
import type { InventoryItem } from '@shared/ipc'
import { currencyDecimals } from '@shared/reference'
import Decimal from 'decimal.js'
import { type DocumentSide, standardTaxRate } from './constants'

/** One editable line in a document form. */
export interface LineDraft {
  /** Client-only React key (never sent to main). */
  key: string
  itemId: string
  description: string
  qty: string
  /** Unit price (sales) or unit cost (purchases) — canonical decimal string. */
  unitPrice: string
  /** Percent, e.g. "11". */
  taxRate: string
  /**
   * Selected tax code id (design D5). `undefined` = untouched new line (the
   * side default applies); `''` = explicit no code.
   */
  taxCodeId?: string | undefined
  /** The stored line this one continues; receipts and delivery notes point at it. */
  lineId?: string | undefined
}

/** Per-line validation errors (translated messages). */
export interface LineErrors {
  item?: string | undefined
  qty?: string | undefined
  unitPrice?: string | undefined
  taxRate?: string | undefined
}

let keySeq = 0
/** Unique client key for a new line. */
export function newLineKey(): string {
  keySeq += 1
  return `line-${Date.now().toString(36)}-${keySeq}-${Math.random().toString(36).slice(2, 7)}`
}

/** A brand-new empty line (fresh object every call). */
export function createEmptyLine(
  taxRate: string = standardTaxRate(),
  taxCodeId?: string
): LineDraft {
  return {
    key: newLineKey(),
    itemId: '',
    description: '',
    qty: '1',
    unitPrice: '',
    taxRate,
    ...(taxCodeId ? { taxCodeId } : {}),
  }
}

/** The price a picked item pre-fills: sellPrice for sales, defaultCost for purchases. */
export function defaultPriceOf(item: InventoryItem | undefined, side: DocumentSide): string {
  if (!item) return ''
  const raw = side === 'sales' ? item.sellPrice : item.defaultCost
  return normalizeDecimal(raw)
}

/** "150000.0000" → "150000"; garbage → ''. */
export function normalizeDecimal(raw: string | null | undefined): string {
  if (raw === null || raw === undefined || String(raw).trim() === '') return ''
  try {
    const d = new Decimal(String(raw).trim())
    return d.isFinite() ? d.toFixed() : ''
  } catch {
    return ''
  }
}

function dec(v: string | null | undefined): Decimal {
  if (v === null || v === undefined || v.trim() === '') return new Decimal(0)
  try {
    const d = new Decimal(v.trim())
    return d.isFinite() ? d : new Decimal(0)
  } catch {
    return new Decimal(0)
  }
}

/** Return a copy of `lines` with line `key` patched (immutable). */
export function updateLine(
  lines: readonly LineDraft[],
  key: string,
  patch: Partial<Omit<LineDraft, 'key'>>
): LineDraft[] {
  return lines.map((l) => (l.key === key ? { ...l, ...patch } : l))
}

/** Copy of `lines` without line `key`; never returns an empty list (adds a fresh line). */
export function removeLine(
  lines: readonly LineDraft[],
  key: string,
  taxRate: string = standardTaxRate()
): LineDraft[] {
  const next = lines.filter((l) => l.key !== key)
  return next.length > 0 ? next : [createEmptyLine(taxRate)]
}

/** Apply an item pick to a line: item id, description and the side's default price. */
export function applyItemToLine(
  line: LineDraft,
  item: InventoryItem | undefined,
  side: DocumentSide
): LineDraft {
  if (!item) return { ...line, itemId: '' }
  return {
    ...line,
    itemId: item.id,
    description: item.name,
    unitPrice: defaultPriceOf(item, side) || line.unitPrice,
  }
}

/** True when a line carries nothing worth saving. */
export function isBlankLine(l: LineDraft): boolean {
  return !l.itemId && l.description.trim() === ''
}

export interface LineAmounts {
  subtotal: string
  tax: string
  total: string
}

/** How a company rounds tax in its own currency (setting `tax.rounding`). */
export type TaxRounding = 'down' | 'half_up'

export interface AmountOptions {
  /** Document currency; decides how many decimals the tax has. */
  currency?: string | undefined
  baseCurrency?: string | undefined
  rounding?: TaxRounding | undefined
  /** The unit prices already contain the tax. */
  pricesIncludeTax?: boolean | undefined
}

export interface DocumentAmounts extends LineAmounts {
  /** Amounts of each non-blank line by its key; they add up to the totals. */
  byKey: Readonly<Record<string, LineAmounts>>
}

/** 20 significant digits half-up, like every sum and product in the core. */
const D20 = Decimal.clone({ precision: 20, rounding: Decimal.ROUND_HALF_UP })
/** The core divides with 28 digits before it rounds the product to 20. */
const D28 = Decimal.clone({ precision: 28, rounding: Decimal.ROUND_HALF_UP })

/**
 * What the core will save for these lines. Mirrors
 * `compute_document_totals_with` in `crates/erp-core/src/commerce.rs`: tax is
 * rounded once per tax code and rate, each line gets its rounded share and
 * the last line of the group takes what is left. Keep both in step.
 */
export function documentAmounts(
  lines: readonly LineDraft[],
  opts: AmountOptions = {}
): DocumentAmounts {
  const base = opts.baseCurrency ?? baseCurrency()
  const currency = opts.currency ?? base
  const inclusive = opts.pricesIncludeTax === true
  const mode =
    (opts.rounding ?? 'down') === 'down' && currency === base
      ? Decimal.ROUND_DOWN
      : Decimal.ROUND_HALF_UP
  const roundTax = (gross: Decimal, factor: Decimal) =>
    new D20(D20.mul(gross, factor)).toDecimalPlaces(currencyDecimals(currency), mode)

  const rows = lines
    .filter((l) => !isBlankLine(l))
    .map((l) => {
      const gross = D20.mul(dec(l.qty), dec(l.unitPrice))
      return { line: l, rate: dec(l.taxRate), gross, subtotal: gross, tax: new D20(0) }
    })
  const groups = new Map<string, typeof rows>()
  for (const row of rows) {
    const key = `${row.line.taxCodeId ?? ''}\u0000${row.rate.toString()}`
    groups.set(key, [...(groups.get(key) ?? []), row])
  }

  let tax = new D20(0)
  for (const group of groups.values()) {
    const rate = group[0]?.rate
    if (!rate || rate.isZero()) continue
    const factor = D28.div(rate, inclusive ? rate.plus(100) : 100)
    const groupTax = roundTax(
      group.reduce((sum, row) => D20.add(sum, row.gross), new D20(0)),
      factor
    )
    let left = groupTax
    group.forEach((row, i) => {
      row.tax = i === group.length - 1 ? left : roundTax(row.gross, factor)
      left = left.minus(row.tax)
      if (inclusive) row.subtotal = row.gross.minus(row.tax)
    })
    tax = tax.plus(groupTax)
  }

  const text = (sub: Decimal, t: Decimal): LineAmounts => ({
    subtotal: sub.toFixed(4, Decimal.ROUND_HALF_UP),
    tax: t.toFixed(4, Decimal.ROUND_HALF_UP),
    total: D20.add(sub, t).toFixed(4, Decimal.ROUND_HALF_UP),
  })
  const subtotal = rows.reduce((sum, row) => D20.add(sum, row.subtotal), new D20(0))
  return {
    ...text(subtotal, tax),
    byKey: Object.fromEntries(rows.map((row) => [row.line.key, text(row.subtotal, row.tax)])),
  }
}

/** Totals of the non-blank lines. */
export function linesTotals(lines: readonly LineDraft[], opts: AmountOptions = {}): LineAmounts {
  const { subtotal, tax, total } = documentAmounts(lines, opts)
  return { subtotal, tax, total }
}

/** Translatable messages for `validateLines`. */
export interface LineValidationMessages {
  itemRequired: string
  qtyPositive: string
  priceInvalid: string
  taxInvalid: string
}

/**
 * Validate lines. Blank lines are ignored. `requireItem` (invoices/bills)
 * demands an inventory item; otherwise a free-text description suffices.
 * Returns errors keyed by line key (empty object = valid).
 */
export function validateLines(
  lines: readonly LineDraft[],
  messages: LineValidationMessages,
  opts: { requireItem?: boolean } = {}
): Record<string, LineErrors> {
  const out: Record<string, LineErrors> = {}
  for (const l of lines) {
    if (isBlankLine(l)) continue
    const e: LineErrors = {}
    if (opts.requireItem && !l.itemId) e.item = messages.itemRequired
    if (!dec(l.qty).gt(0)) e.qty = messages.qtyPositive
    if (l.unitPrice.trim() !== '' && dec(l.unitPrice).isNegative())
      e.unitPrice = messages.priceInvalid
    const tr = dec(l.taxRate)
    if (tr.isNegative() || tr.gt(100)) e.taxRate = messages.taxInvalid
    if (Object.keys(e).length > 0) out[l.key] = e
  }
  return out
}

/** Server line shapes we know how to turn back into drafts. */
export interface ServerLineLike {
  id?: string | undefined
  itemId?: string | null | undefined
  description?: string | null | undefined
  qty: string
  unitPrice?: string | null | undefined
  unitCost?: string | null | undefined
  taxRate?: string | null | undefined
  taxCodeId?: string | null | undefined
}

/** Server lines → fresh drafts (new keys, new objects). Item names fill missing descriptions. */
export function linesFromServer(
  lines: readonly ServerLineLike[] | null | undefined,
  items: readonly InventoryItem[] = []
): LineDraft[] {
  return (lines ?? []).map((l) => ({
    key: newLineKey(),
    itemId: l.itemId ?? '',
    description:
      l.description?.trim() || (l.itemId ? (items.find((i) => i.id === l.itemId)?.name ?? '') : ''),
    qty: normalizeDecimal(l.qty) || '1',
    unitPrice: normalizeDecimal(l.unitPrice ?? l.unitCost ?? ''),
    taxRate: normalizeDecimal(l.taxRate ?? '') || '0',
    taxCodeId: l.taxCodeId ?? '',
    ...(l.id ? { lineId: l.id } : {}),
  }))
}

/**
 * Contract payload for quote / SO / PO lines (description required, item
 * optional). `keepIds` when saving over the document the lines came from.
 */
export function toDocumentLinePayload(
  lines: readonly LineDraft[],
  opts: { keepIds?: boolean } = {}
): Array<{
  id?: string
  itemId?: string
  description: string
  qty: string
  unitPrice: string
  taxRate: string
  taxCodeId?: string
}> {
  return lines
    .filter((l) => !isBlankLine(l))
    .map((l) => ({
      ...(opts.keepIds && l.lineId ? { id: l.lineId } : {}),
      ...(l.itemId ? { itemId: l.itemId } : {}),
      description: l.description.trim() || l.itemId,
      qty: l.qty.trim() || '0',
      unitPrice: l.unitPrice.trim() || '0',
      taxRate: l.taxRate.trim() || '0',
      ...(l.taxCodeId ? { taxCodeId: l.taxCodeId } : {}),
    }))
}

/** Contract payload for invoice / bill lines (item required, no description). */
export function toInvoiceLinePayload(lines: readonly LineDraft[]): Array<{
  itemId: string
  qty: string
  unitPrice: string
  taxRate: string
  taxCodeId?: string
}> {
  return lines
    .filter((l) => l.itemId)
    .map((l) => ({
      itemId: l.itemId,
      qty: l.qty.trim() || '0',
      unitPrice: l.unitPrice.trim() || '0',
      taxRate: l.taxRate.trim() || '0',
      ...(l.taxCodeId ? { taxCodeId: l.taxCodeId } : {}),
    }))
}

/** Stable comparison of two line lists (ignores keys) — for dirty checks. */
export function linesSignature(lines: readonly LineDraft[]): string {
  return JSON.stringify(
    lines
      .filter((l) => !isBlankLine(l))
      .map((l) => [l.itemId, l.description, l.qty, l.unitPrice, l.taxRate, l.taxCodeId ?? ''])
  )
}
