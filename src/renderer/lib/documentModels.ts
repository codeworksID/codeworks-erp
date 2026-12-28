/**
 * Helpers that turn server-side sales / purchasing rows into the
 * template engine's `DocumentModel`, plus decimal-safe draft previews.
 *
 * Rules (audit fixes):
 *   - The printed number is the server-allocated `documentNumber`,
 *     falling back to the row id only for legacy rows without one.
 *   - Lines, subtotal, tax, total, amountPaid and balanceDue come from
 *     main (decimal.js); the renderer never invents a line or recomputes
 *     totals with JS floats. Draft-form previews use decimal.js too and
 *     are display-only — main recomputes on create.
 */
import type { Customer, InventoryItem, Supplier } from '@shared/ipc'
import Decimal from 'decimal.js'
import type { DocumentLineItem, DocumentParty } from './documentTemplateEngine'

/** Line shape persisted by main for quotes / SOs / POs (and invoices / bills). */
export interface ServerDocLine {
  id?: string
  itemId?: string | null
  description?: string | null
  qty: string
  unitPrice: string
  taxRate?: string | null
  lineTotal?: string | null
}

/** Optional fields the server adds to document rows (see shared contract). */
export interface ServerDocExtras {
  documentNumber?: string | null | undefined
  lines?: ServerDocLine[] | undefined
  taxAmount?: string | undefined
  amountPaid?: string | undefined
  balanceDue?: string | undefined
}

/** The number to show / print: server-allocated `documentNumber`, else the id. */
export function docNumberOf(row: {
  id: string
  documentNumber?: string | null | undefined
}): string {
  return row.documentNumber?.trim() ? row.documentNumber : row.id
}

export function dec(value: string | number | null | undefined): Decimal {
  if (value === null || value === undefined || value === '') return new Decimal(0)
  try {
    const d = new Decimal(typeof value === 'number' ? value : value.trim())
    return d.isFinite() ? d : new Decimal(0)
  } catch {
    return new Decimal(0)
  }
}

/** Remaining balance: server `balanceDue`, else total − amountPaid (never < 0). */
export function balanceDueOf(row: {
  total: string
  amountPaid?: string | undefined
  balanceDue?: string | undefined
}): string {
  if (row.balanceDue !== undefined) return dec(row.balanceDue).toFixed(4)
  return Decimal.max(0, dec(row.total).minus(dec(row.amountPaid))).toFixed(4)
}

export function customerParty(cust: Customer | undefined, fallbackId: string): DocumentParty {
  if (!cust) return { name: fallbackId }
  return {
    name: cust.name,
    code: cust.code,
    address: cust.address ?? '',
    phone: cust.phone ?? '',
    email: cust.email ?? '',
    // Printed under the NPWP label: a NIK / passport / other ID is not an NPWP.
    taxId: !cust.taxIdType || cust.taxIdType === 'tin' ? (cust.taxId ?? undefined) : undefined,
  }
}

export function supplierParty(sup: Supplier | undefined, fallbackId: string): DocumentParty {
  if (!sup) return { name: fallbackId }
  return {
    name: sup.name,
    code: sup.code,
    address: sup.address ?? '',
    phone: sup.phone ?? '',
    email: sup.email ?? '',
    taxId: sup.taxId ?? undefined,
  }
}

/** Map server lines to printable rows, resolving item code / name. */
export function toDocumentLines(
  lines: readonly ServerDocLine[] | undefined,
  items: readonly InventoryItem[]
): DocumentLineItem[] {
  if (!lines) return []
  return lines.map((l, idx) => {
    const it = l.itemId ? items.find((i) => i.id === l.itemId) : undefined
    const name = it?.name ?? l.description ?? l.itemId ?? ''
    const lineTotal = l.lineTotal ?? dec(l.qty).times(dec(l.unitPrice)).toFixed(4)
    return {
      id: l.id ?? String(idx + 1),
      code: it?.sku,
      name,
      description: it && l.description && l.description !== it.name ? l.description : undefined,
      qty: l.qty,
      unitPrice: l.unitPrice,
      taxRate: l.taxRate ?? '0',
      lineTotal,
    }
  })
}

/** Display-only totals for a draft form (decimal.js, 4dp strings). */
export function previewTotals(
  lines: ReadonlyArray<{ qty: string; unitPrice: string; taxRate?: string }>
): { subtotal: string; tax: string; total: string } {
  let subtotal = new Decimal(0)
  let tax = new Decimal(0)
  for (const l of lines) {
    const lineSub = dec(l.qty).times(dec(l.unitPrice))
    subtotal = subtotal.plus(lineSub)
    tax = tax.plus(lineSub.times(dec(l.taxRate)).dividedBy(100))
  }
  return {
    subtotal: subtotal.toFixed(2),
    tax: tax.toFixed(2),
    total: subtotal.plus(tax).toFixed(2),
  }
}

/** Display-only line total (qty × price) for a draft row. */
export function previewLineTotal(qty: string, unitPrice: string, taxRate?: string): string {
  const sub = dec(qty).times(dec(unitPrice))
  return sub.plus(sub.times(dec(taxRate)).dividedBy(100)).toFixed(2)
}
