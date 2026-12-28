/**
 * Customer / supplier adapters so the list, detail, statement and payment
 * screens are written once. Each adapter maps the generic party operations
 * onto the real `window.api` channels.
 */

import { baseCurrency } from '@renderer/state/Region'
import type {
  Customer,
  MastersSaveCustomerRequest,
  PartyStatement,
  PartySummary,
  Supplier,
} from '@shared/ipc'
import Decimal from 'decimal.js'

export type PartyKind = 'customer' | 'supplier'

/** Customers and suppliers share the same shape. */
export type Party = Customer | Supplier

/** Default payment terms when a party has none (null ⇒ 30 days, mirrors main). */
export const DEFAULT_PAYMENT_TERMS_DAYS = 30

/** An open (posted, unpaid) document — invoice or bill — normalised. */
export interface OpenDocument {
  id: string
  documentNumber: string | null
  currencyCode: string
  total: string
  balanceDue: string
  balanceDueBase: string
  issuedAtUtc: number | null
  dueAtUtc: number | null
}

/** Per-party balance aggregated from posted documents (base currency). */
export interface PartyBalance {
  outstanding: string
  overdue: string
  openCount: number
}

type SaveResult = { ok: true; party: Party } | { ok: false; code: string; message: string }

export interface PartyAdapter {
  kind: PartyKind
  /** Route keys. */
  listRoute: 'customers' | 'suppliers'
  detailRoute: 'customerDetail' | 'supplierDetail'
  /** Sequence type used for the code suggestion. */
  sequence: 'customer' | 'supplier'
  list(includeDeleted: boolean): Promise<Party[]>
  save(payload: MastersSaveCustomerRequest): Promise<SaveResult>
  softDelete(id: string): Promise<{ ok: true } | { ok: false; message: string }>
  summary(id: string): Promise<PartySummary | null>
  /** Posted documents with a balance (all parties) — for the list balance column. */
  openDocumentsAll(): Promise<Array<OpenDocument & { partyId: string }>>
  openDocuments(partyId: string): Promise<OpenDocument[]>
  statement(
    partyId: string,
    from?: number,
    to?: number
  ): Promise<{ ok: true; statement: PartyStatement } | { ok: false; code: string; message: string }>
}

function baseOf(doc: {
  balanceDue: string
  balanceDueBase?: string | undefined
  currencyCode: string
  fxRateLocked?: string
}): string {
  if (doc.balanceDueBase !== undefined) return doc.balanceDueBase
  if (doc.currencyCode.toUpperCase() === baseCurrency()) return doc.balanceDue
  try {
    return new Decimal(doc.balanceDue).mul(new Decimal(doc.fxRateLocked ?? '1')).toFixed(4)
  } catch {
    return doc.balanceDue
  }
}

export const customerAdapter: PartyAdapter = {
  kind: 'customer',
  listRoute: 'customers',
  detailRoute: 'customerDetail',
  sequence: 'customer',
  async list(includeDeleted) {
    const res = await window.api.listCustomers({ includeDeleted })
    return res.ok ? res.customers : []
  },
  async save(payload) {
    const res = await window.api.saveCustomer(payload)
    return res.ok ? { ok: true, party: res.customer } : res
  },
  async softDelete(id) {
    const res = await window.api.softDeleteCustomer({ id })
    return res.ok ? { ok: true } : { ok: false, message: res.message }
  },
  async summary(id) {
    const res = await window.api.getCustomerSummary({ customerId: id })
    return res.ok ? res.summary : null
  },
  async openDocumentsAll() {
    const res = await window.api.listInvoices({ status: ['posted'] })
    if (!res.ok) return []
    return res.invoices.map((inv) => ({
      partyId: inv.customerId,
      id: inv.id,
      documentNumber: inv.documentNumber,
      currencyCode: inv.currencyCode,
      total: inv.total,
      balanceDue: inv.balanceDue,
      balanceDueBase: baseOf(inv),
      issuedAtUtc: inv.issuedAtUtc ?? inv.postedAtUtc ?? inv.createdAt,
      dueAtUtc: inv.dueAtUtc,
    }))
  },
  async openDocuments(partyId) {
    const res = await window.api.listOpenInvoices({ customerId: partyId })
    if (!res.ok) return []
    return res.invoices.map((inv) => ({
      id: inv.id,
      documentNumber: inv.documentNumber,
      currencyCode: inv.currencyCode,
      total: inv.total,
      balanceDue: inv.balanceDue,
      balanceDueBase: baseOf(inv),
      issuedAtUtc: inv.issuedAtUtc ?? inv.postedAtUtc ?? inv.createdAt,
      dueAtUtc: inv.dueAtUtc,
    }))
  },
  async statement(partyId, from, to) {
    const res = await window.api.getCustomerStatement({
      customerId: partyId,
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
    })
    return res
  },
}

export const supplierAdapter: PartyAdapter = {
  kind: 'supplier',
  listRoute: 'suppliers',
  detailRoute: 'supplierDetail',
  sequence: 'supplier',
  async list(includeDeleted) {
    const res = await window.api.listSuppliers({ includeDeleted })
    return res.ok ? res.suppliers : []
  },
  async save(payload) {
    const res = await window.api.saveSupplier(payload)
    return res.ok ? { ok: true, party: res.supplier } : res
  },
  async softDelete(id) {
    const res = await window.api.softDeleteSupplier({ id })
    return res.ok ? { ok: true } : { ok: false, message: res.message }
  },
  async summary(id) {
    const res = await window.api.getSupplierSummary({ supplierId: id })
    return res.ok ? res.summary : null
  },
  async openDocumentsAll() {
    const res = await window.api.listVendorBills({ status: ['posted'] })
    if (!res.ok) return []
    return res.vendorBills.map((b) => ({
      partyId: b.supplierId,
      id: b.id,
      documentNumber: b.documentNumber,
      currencyCode: b.currencyCode,
      total: b.total,
      balanceDue: b.balanceDue,
      balanceDueBase: baseOf(b),
      issuedAtUtc: b.issuedAtUtc ?? b.postedAtUtc ?? b.createdAt,
      dueAtUtc: b.dueAtUtc,
    }))
  },
  async openDocuments(partyId) {
    const res = await window.api.listOpenBills({ supplierId: partyId })
    if (!res.ok) return []
    return res.vendorBills.map((b) => ({
      id: b.id,
      documentNumber: b.documentNumber,
      currencyCode: b.currencyCode,
      total: b.total,
      balanceDue: b.balanceDue,
      balanceDueBase: baseOf(b),
      issuedAtUtc: b.issuedAtUtc ?? b.postedAtUtc ?? b.createdAt,
      dueAtUtc: b.dueAtUtc,
    }))
  },
  async statement(partyId, from, to) {
    const res = await window.api.getSupplierStatement({
      supplierId: partyId,
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
    })
    return res
  },
}

export function adapterFor(kind: PartyKind): PartyAdapter {
  return kind === 'customer' ? customerAdapter : supplierAdapter
}

/** Start of the local calendar day for `now`, in epoch seconds. */
export function startOfTodaySeconds(now: Date = new Date()): number {
  return Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000)
}

/**
 * Per-party balances from `reports:agingByParty` (GL open items — the same
 * numbers as the aging reports, no document cap). Overdue = everything not
 * in the "current" (not yet due) bucket.
 */
export function balancesFromAging(
  parties: ReadonlyArray<{
    partyId: string
    total: string
    buckets: { current: string }
    items: readonly unknown[]
  }>
): Map<string, PartyBalance> {
  const out = new Map<string, PartyBalance>()
  for (const p of parties) {
    const total = new Decimal(p.total || '0')
    if (total.lte(0)) continue
    out.set(p.partyId, {
      outstanding: total.toFixed(4),
      overdue: total.minus(p.buckets.current || '0').toFixed(4),
      openCount: p.items.length,
    })
  }
  return out
}

/**
 * Aggregate posted documents into per-party balances (base currency).
 * A document is overdue when its due date is before today (local).
 */
export function aggregateBalances(
  docs: ReadonlyArray<OpenDocument & { partyId: string }>,
  now: Date = new Date()
): Map<string, PartyBalance> {
  const today = startOfTodaySeconds(now)
  const acc = new Map<string, { outstanding: Decimal; overdue: Decimal; openCount: number }>()
  for (const d of docs) {
    let bal: Decimal
    try {
      bal = new Decimal(d.balanceDueBase || '0')
    } catch {
      bal = new Decimal(0)
    }
    if (bal.lte(0)) continue
    const cur = acc.get(d.partyId) ?? {
      outstanding: new Decimal(0),
      overdue: new Decimal(0),
      openCount: 0,
    }
    cur.outstanding = cur.outstanding.plus(bal)
    if (d.dueAtUtc !== null && d.dueAtUtc < today) cur.overdue = cur.overdue.plus(bal)
    cur.openCount += 1
    acc.set(d.partyId, cur)
  }
  const out = new Map<string, PartyBalance>()
  for (const [id, v] of acc) {
    out.set(id, {
      outstanding: v.outstanding.toFixed(4),
      overdue: v.overdue.toFixed(4),
      openCount: v.openCount,
    })
  }
  return out
}

/**
 * Allocate `amount` over open documents, oldest due date first (then
 * oldest document date). Never allocates more than a document's balance.
 * Returns id → canonical decimal string ('0' for untouched documents).
 */
export function autoAllocate(
  docs: ReadonlyArray<Pick<OpenDocument, 'id' | 'balanceDue' | 'dueAtUtc' | 'issuedAtUtc'>>,
  amount: string
): Record<string, string> {
  let remaining: Decimal
  try {
    remaining = new Decimal(amount || '0')
  } catch {
    remaining = new Decimal(0)
  }
  if (remaining.isNegative()) remaining = new Decimal(0)
  const ordered = [...docs].sort(
    (a, b) =>
      (a.dueAtUtc ?? Number.MAX_SAFE_INTEGER) - (b.dueAtUtc ?? Number.MAX_SAFE_INTEGER) ||
      (a.issuedAtUtc ?? 0) - (b.issuedAtUtc ?? 0)
  )
  const out: Record<string, string> = {}
  for (const d of ordered) {
    let bal: Decimal
    try {
      bal = new Decimal(d.balanceDue || '0')
    } catch {
      bal = new Decimal(0)
    }
    const take = Decimal.min(bal, remaining)
    out[d.id] = take.gt(0) ? take.toFixed() : '0'
    remaining = remaining.minus(take.gt(0) ? take : 0)
  }
  return out
}

/** Σ of decimal strings (garbage counts as 0). */
export function sumDecimals(values: Iterable<string>): string {
  let total = new Decimal(0)
  for (const v of values) {
    try {
      total = total.plus(new Decimal(v || '0'))
    } catch {
      // ignore unparsable input
    }
  }
  return total.toFixed()
}
