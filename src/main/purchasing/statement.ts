/**
 * Supplier statement (kartu hutang) + supplier summary — mirror of
 * `sales/statement.ts`. For AP a CREDIT increases the balance:
 *   bill (credit) / bill_void (debit) / payment (debit) / payment_void
 *   (credit) / debit_note (debit) / debit_note_void (credit).
 * The `refType` values reuse the sales names: 'invoice' = vendor bill,
 * 'credit_note' = debit note (retur pembelian).
 */
import Decimal from 'decimal.js'
import { money } from '../accounting/tax'
import { getDb } from '../db/connection'
import { toBase, toDecimal } from '../fx/rates'
import { baseCurrency } from '../region/service'
import {
  buildStatement,
  type LedgerEvent,
  type PartyStatement,
  type PartySummary,
} from '../sales/statement'
import { billApBase, getVendorBill, readBillRow, type VendorBillRow } from './service'

function supplierEvents(supplierId: string): LedgerEvent[] {
  const db = getDb()
  const events: LedgerEvent[] = []
  const bills = db
    .prepare(
      `SELECT id FROM vendor_bills
       WHERE supplier_id = ? AND deleted_at IS NULL AND posted_at_utc IS NOT NULL
         AND status IN ('posted', 'paid', 'void')`
    )
    .all(supplierId) as Array<{ id: string }>
  for (const { id } of bills) {
    const b = readBillRow(id) as VendorBillRow
    const base = {
      documentNumber: b.document_number,
      refId: b.id,
      reference: null,
      currencyCode: b.currency_code,
      amount: toDecimal(b.total),
      amountBase: billApBase(b),
    }
    events.push({
      ...base,
      date: b.issued_at_utc ?? (b.posted_at_utc as number),
      order: 0,
      refType: 'invoice',
      sign: 1,
    })
    if (b.status === 'void' && b.voided_at_utc !== null) {
      events.push({ ...base, date: b.voided_at_utc, order: 3, refType: 'invoice_void', sign: -1 })
    }
  }
  const payments = db
    .prepare(
      `SELECT p.id, p.currency_code, p.amount, p.amount_base, p.paid_at_utc, p.reference, p.voided_at_utc,
              b.fx_rate_locked, b.document_number
       FROM payments_made p JOIN vendor_bills b ON b.id = p.applied_to_bill_id
       WHERE p.supplier_id = ?`
    )
    .all(supplierId) as Array<{
    id: string
    currency_code: string
    amount: string
    amount_base: string | null
    paid_at_utc: number
    reference: string | null
    voided_at_utc: number | null
    fx_rate_locked: string
    document_number: string | null
  }>
  for (const p of payments) {
    const base = {
      documentNumber: p.document_number,
      refId: p.id,
      reference: p.reference,
      currencyCode: p.currency_code,
      amount: toDecimal(p.amount),
      amountBase:
        p.amount_base !== null ? toDecimal(p.amount_base) : toBase(p.amount, p.fx_rate_locked),
    }
    events.push({ ...base, date: p.paid_at_utc, order: 1, refType: 'payment', sign: -1 })
    if (p.voided_at_utc !== null) {
      events.push({ ...base, date: p.voided_at_utc, order: 4, refType: 'payment_void', sign: 1 })
    }
  }
  const notes = db
    .prepare(
      `SELECT id, document_number, currency_code, fx_rate_locked, total, total_base, status, reason,
              issued_at_utc, posted_at_utc, voided_at_utc
       FROM purchase_debit_notes
       WHERE supplier_id = ? AND deleted_at IS NULL AND posted_at_utc IS NOT NULL
         AND status IN ('posted', 'void')`
    )
    .all(supplierId) as Array<{
    id: string
    document_number: string | null
    currency_code: string
    fx_rate_locked: string
    total: string
    total_base: string | null
    status: string
    reason: string | null
    issued_at_utc: number | null
    posted_at_utc: number
    voided_at_utc: number | null
  }>
  for (const n of notes) {
    const base = {
      documentNumber: n.document_number,
      refId: n.id,
      reference: n.reason,
      currencyCode: n.currency_code,
      amount: toDecimal(n.total),
      amountBase:
        n.total_base !== null ? toDecimal(n.total_base) : toBase(n.total, n.fx_rate_locked),
    }
    events.push({
      ...base,
      date: n.issued_at_utc ?? n.posted_at_utc,
      order: 2,
      refType: 'credit_note',
      sign: -1,
    })
    if (n.status === 'void' && n.voided_at_utc !== null) {
      events.push({
        ...base,
        date: n.voided_at_utc,
        order: 5,
        refType: 'credit_note_void',
        sign: 1,
      })
    }
  }
  return events
}

/** Supplier statement (kartu hutang). Throws `supplier_not_found`. */
export function getSupplierStatement(input: {
  supplierId: string
  from?: number | undefined
  to?: number | undefined
}): PartyStatement {
  const s = getDb()
    .prepare('SELECT id, code, name FROM suppliers WHERE id = ?')
    .get(input.supplierId) as { id: string; code: string; name: string } | undefined
  if (!s) throw new Error(`supplier_not_found: ${input.supplierId}`)
  // AP: balance-increasing events are credits → debitSide = -1.
  return buildStatement(s, supplierEvents(s.id), { from: input.from, to: input.to }, -1)
}

export function getSupplierSummary(
  supplierId: string,
  now = Math.floor(Date.now() / 1000)
): PartySummary {
  const db = getDb()
  if (!db.prepare('SELECT id FROM suppliers WHERE id = ?').get(supplierId)) {
    throw new Error(`supplier_not_found: ${supplierId}`)
  }
  const statement = getSupplierStatement({ supplierId })
  const posted = db
    .prepare(
      "SELECT id FROM vendor_bills WHERE supplier_id = ? AND deleted_at IS NULL AND status = 'posted'"
    )
    .all(supplierId) as Array<{ id: string }>
  let overdue = new Decimal(0)
  let open = 0
  for (const { id } of posted) {
    const bill = getVendorBill(id)
    if (!bill || toDecimal(bill.balanceDue).lte(0)) continue
    open += 1
    if (bill.dueAtUtc !== null && bill.dueAtUtc < now) {
      overdue = overdue.plus(toDecimal(bill.balanceDueBase))
    }
  }
  const last = db
    .prepare(
      `SELECT MAX(ts) AS ts FROM (
         SELECT MAX(updated_at) AS ts FROM vendor_bills WHERE supplier_id = ? AND deleted_at IS NULL
         UNION ALL SELECT MAX(paid_at_utc) FROM payments_made WHERE supplier_id = ?
         UNION ALL SELECT MAX(updated_at) FROM purchase_debit_notes WHERE supplier_id = ? AND deleted_at IS NULL
         UNION ALL SELECT MAX(updated_at) FROM purchase_orders WHERE supplier_id = ? AND deleted_at IS NULL)`
    )
    .get(supplierId, supplierId, supplierId, supplierId) as { ts: number | null }
  return {
    partyId: supplierId,
    baseCurrency: baseCurrency(db),
    outstandingBase: statement.closingBalanceBase,
    overdueBase: money(overdue),
    openDocumentCount: open,
    lastActivityAt: last.ts ?? null,
  }
}
