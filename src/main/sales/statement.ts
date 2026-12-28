/**
 * Customer statement (kartu piutang) + customer summary.
 *
 * The statement is a chronological ledger of everything that moved the
 * customer's receivable:
 *   invoice          debit   (document date = issued_at_utc ?? posted_at_utc)
 *   invoice_void     credit  (at voided_at_utc)
 *   payment          credit  (at paid_at_utc)
 *   payment_void     debit   (at voided_at_utc)
 *   credit_note      credit  (document date = issued_at_utc ?? posted_at_utc)
 *   credit_note_void debit   (at voided_at_utc)
 * Amounts are given in the document currency and in base (IDR, the booked
 * base amount). The opening balance is everything dated before `from`;
 * rows are those within [from, to]; closing = opening + rows. The base
 * running balance is authoritative; `balance` is a running balance in the
 * row's own currency.
 */
import Decimal from 'decimal.js'
import { money } from '../accounting/tax'
import { getDb } from '../db/connection'
import { toBase, toDecimal } from '../fx/rates'
import { baseCurrency } from '../region/service'
import { getInvoice } from './service'

export type StatementRefType =
  | 'invoice'
  | 'invoice_void'
  | 'payment'
  | 'payment_void'
  | 'credit_note'
  | 'credit_note_void'

export interface StatementRow {
  date: number
  documentNumber: string | null
  refType: StatementRefType
  /** Id of the invoice / payment / credit note. */
  refId: string
  /** Free text: payment reference / credit-note reason. */
  reference: string | null
  currencyCode: string
  debit: string
  credit: string
  debitBase: string
  creditBase: string
  /** Running balance in base currency after this row. */
  balanceBase: string
  /** Running balance in `currencyCode` after this row. */
  balance: string
}

export interface CurrencyAmount {
  currencyCode: string
  amount: string
}

export interface PartyStatement {
  partyId: string
  partyCode: string
  partyName: string
  from: number | null
  to: number | null
  baseCurrency: string
  openingBalanceBase: string
  closingBalanceBase: string
  openingBalances: CurrencyAmount[]
  closingBalances: CurrencyAmount[]
  rows: StatementRow[]
}

/** One raw ledger event (sign: +1 debit / −1 credit for AR). */
export interface LedgerEvent {
  date: number
  order: number
  documentNumber: string | null
  refType: StatementRefType
  refId: string
  reference: string | null
  currencyCode: string
  amount: Decimal
  amountBase: Decimal
  sign: 1 | -1
}

/**
 * Fold ledger events into a statement. `sign` = +1 increases the balance
 * (debit for AR / credit for AP — the caller maps sides via `debitSide`).
 */
export function buildStatement(
  party: { id: string; code: string; name: string },
  events: LedgerEvent[],
  range: { from?: number | undefined; to?: number | undefined },
  debitSide: 1 | -1
): PartyStatement {
  events.sort((a, b) => a.date - b.date || a.order - b.order || a.refId.localeCompare(b.refId))
  let openBase = new Decimal(0)
  const openCur = new Map<string, Decimal>()
  const rows: StatementRow[] = []
  let runBase = new Decimal(0)
  const runCur = new Map<string, Decimal>()
  const zero = money(new Decimal(0))
  for (const e of events) {
    const deltaBase = e.amountBase.mul(e.sign)
    const delta = e.amount.mul(e.sign)
    if (range.from !== undefined && e.date < range.from) {
      openBase = openBase.plus(deltaBase)
      openCur.set(e.currencyCode, (openCur.get(e.currencyCode) ?? new Decimal(0)).plus(delta))
      continue
    }
    if (range.to !== undefined && e.date > range.to) continue
    if (rows.length === 0) {
      runBase = openBase
      for (const [k, v] of openCur) runCur.set(k, v)
    }
    runBase = runBase.plus(deltaBase)
    const cur = (runCur.get(e.currencyCode) ?? new Decimal(0)).plus(delta)
    runCur.set(e.currencyCode, cur)
    const isDebit = e.sign === debitSide
    rows.push({
      date: e.date,
      documentNumber: e.documentNumber,
      refType: e.refType,
      refId: e.refId,
      reference: e.reference,
      currencyCode: e.currencyCode,
      debit: isDebit ? money(e.amount) : zero,
      credit: isDebit ? zero : money(e.amount),
      debitBase: isDebit ? money(e.amountBase) : zero,
      creditBase: isDebit ? zero : money(e.amountBase),
      balanceBase: money(runBase),
      balance: money(cur),
    })
  }
  if (rows.length === 0) {
    runBase = openBase
    for (const [k, v] of openCur) runCur.set(k, v)
  }
  const list = (m: Map<string, Decimal>): CurrencyAmount[] =>
    [...m.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([currencyCode, v]) => ({ currencyCode, amount: money(v) }))
  return {
    partyId: party.id,
    partyCode: party.code,
    partyName: party.name,
    from: range.from ?? null,
    to: range.to ?? null,
    baseCurrency: baseCurrency(),
    openingBalanceBase: money(openBase),
    closingBalanceBase: money(runBase),
    openingBalances: list(openCur),
    closingBalances: list(runCur),
    rows,
  }
}

function customerEvents(customerId: string): LedgerEvent[] {
  const db = getDb()
  const events: LedgerEvent[] = []
  const invoices = db
    .prepare(
      `SELECT id, document_number, currency_code, fx_rate_locked, total, status, issued_at_utc, posted_at_utc, voided_at_utc
       FROM sales_invoices
       WHERE customer_id = ? AND deleted_at IS NULL AND posted_at_utc IS NOT NULL
         AND status IN ('posted', 'paid', 'void')`
    )
    .all(customerId) as Array<{
    id: string
    document_number: string | null
    currency_code: string
    fx_rate_locked: string
    total: string
    status: string
    issued_at_utc: number | null
    posted_at_utc: number
    voided_at_utc: number | null
  }>
  const invNumber = new Map<string, string | null>()
  for (const inv of invoices) {
    invNumber.set(inv.id, inv.document_number)
    const amount = toDecimal(inv.total)
    const amountBase = toBase(inv.total, inv.fx_rate_locked)
    const base = {
      documentNumber: inv.document_number,
      refId: inv.id,
      reference: null,
      currencyCode: inv.currency_code,
      amount,
      amountBase,
    }
    events.push({
      ...base,
      date: inv.issued_at_utc ?? inv.posted_at_utc,
      order: 0,
      refType: 'invoice',
      sign: 1,
    })
    if (inv.status === 'void' && inv.voided_at_utc !== null) {
      events.push({ ...base, date: inv.voided_at_utc, order: 3, refType: 'invoice_void', sign: -1 })
    }
  }
  const payments = db
    .prepare(
      `SELECT p.id, p.applied_to_invoice_id, p.currency_code, p.amount, p.amount_base, p.paid_at_utc,
              p.reference, p.voided_at_utc, i.fx_rate_locked, i.document_number
       FROM payments_received p JOIN sales_invoices i ON i.id = p.applied_to_invoice_id
       WHERE p.customer_id = ?`
    )
    .all(customerId) as Array<{
    id: string
    applied_to_invoice_id: string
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
    const amount = toDecimal(p.amount)
    const amountBase =
      p.amount_base !== null ? toDecimal(p.amount_base) : toBase(p.amount, p.fx_rate_locked)
    const base = {
      documentNumber: p.document_number,
      refId: p.id,
      reference: p.reference,
      currencyCode: p.currency_code,
      amount,
      amountBase,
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
       FROM sales_credit_notes
       WHERE customer_id = ? AND deleted_at IS NULL AND posted_at_utc IS NOT NULL
         AND status IN ('posted', 'void')`
    )
    .all(customerId) as Array<{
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
    const amount = toDecimal(n.total)
    const amountBase =
      n.total_base !== null ? toDecimal(n.total_base) : toBase(n.total, n.fx_rate_locked)
    const base = {
      documentNumber: n.document_number,
      refId: n.id,
      reference: n.reason,
      currencyCode: n.currency_code,
      amount,
      amountBase,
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

/** Customer statement (kartu piutang). Throws `customer_not_found`. */
export function getCustomerStatement(input: {
  customerId: string
  from?: number | undefined
  to?: number | undefined
}): PartyStatement {
  const c = getDb()
    .prepare('SELECT id, code, name FROM customers WHERE id = ?')
    .get(input.customerId) as { id: string; code: string; name: string } | undefined
  if (!c) throw new Error(`customer_not_found: ${input.customerId}`)
  return buildStatement(c, customerEvents(c.id), { from: input.from, to: input.to }, 1)
}

/** Header numbers for a customer detail page. Amounts in base (IDR). */
export interface PartySummary {
  partyId: string
  baseCurrency: string
  /** Net receivable/payable (statement closing balance, base). */
  outstandingBase: string
  /** Open balance of posted documents past their due date (base). */
  overdueBase: string
  /** Posted documents with a balance due > 0. */
  openDocumentCount: number
  /** Most recent document / payment / note timestamp, or null. */
  lastActivityAt: number | null
}

export function getCustomerSummary(
  customerId: string,
  now = Math.floor(Date.now() / 1000)
): PartySummary {
  const db = getDb()
  const c = db.prepare('SELECT id FROM customers WHERE id = ?').get(customerId)
  if (!c) throw new Error(`customer_not_found: ${customerId}`)
  const statement = getCustomerStatement({ customerId })
  const posted = db
    .prepare(
      "SELECT id FROM sales_invoices WHERE customer_id = ? AND deleted_at IS NULL AND status = 'posted'"
    )
    .all(customerId) as Array<{ id: string }>
  let overdue = new Decimal(0)
  let open = 0
  for (const { id } of posted) {
    const inv = getInvoice(id)
    if (!inv || toDecimal(inv.balanceDue).lte(0)) continue
    open += 1
    if (inv.dueAtUtc !== null && inv.dueAtUtc < now)
      overdue = overdue.plus(toDecimal(inv.balanceDueBase))
  }
  const last = db
    .prepare(
      `SELECT MAX(ts) AS ts FROM (
         SELECT MAX(coalesce(updated_at, created_at)) AS ts FROM sales_invoices WHERE customer_id = ? AND deleted_at IS NULL
         UNION ALL SELECT MAX(paid_at_utc) FROM payments_received WHERE customer_id = ?
         UNION ALL SELECT MAX(updated_at) FROM sales_credit_notes WHERE customer_id = ? AND deleted_at IS NULL
         UNION ALL SELECT MAX(updated_at) FROM sales_orders WHERE customer_id = ? AND deleted_at IS NULL
         UNION ALL SELECT MAX(updated_at) FROM sales_quotes WHERE customer_id = ? AND deleted_at IS NULL)`
    )
    .get(customerId, customerId, customerId, customerId, customerId) as { ts: number | null }
  return {
    partyId: customerId,
    baseCurrency: baseCurrency(db),
    outstandingBase: statement.closingBalanceBase,
    overdueBase: money(overdue),
    openDocumentCount: open,
    lastActivityAt: last.ts ?? null,
  }
}
