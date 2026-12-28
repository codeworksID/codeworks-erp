/**
 * Sales, purchasing and tax (PPN) reports, computed from the documents
 * (Phase 1, B2).
 *
 * Conventions shared by every report here:
 *   - Range [from, to] is unix seconds, both ends inclusive, applied to
 *     the DOCUMENT date `COALESCE(issued_at_utc, posted_at_utc, created_at)`.
 *   - Only POSTED / PAID invoices and bills count (drafts and voids are
 *     excluded; soft-deleted rows too). Credit / debit notes count when
 *     `posted`.
 *   - Amounts are BASE currency (IDR): `toBase(amount, fx_rate_locked)`
 *     (4 dp half-up), the same conversion the GL posting uses, and DPP is
 *     derived as `totalBase − taxBase` so it ties to the revenue posted
 *     to the GL.
 *   - decimal.js throughout; outputs are 4-dp strings.
 */
import type Database from 'better-sqlite3'
import Decimal from 'decimal.js'
import { getDb } from '../db/connection'
import { toBase, toDecimal } from '../fx/rates'
import { baseCurrency } from '../region/service'
import { type Bucket, bucketKey, enumerateBuckets, type Granularity } from './buckets'

const ZERO = new Decimal(0)
const money = (d: Decimal): string => d.toFixed(4)

export const DOC_DATE_SQL = 'COALESCE(d.issued_at_utc, d.posted_at_utc, d.created_at)'

export interface DateRange {
  from: number
  to: number
}

function tableExists(db: Database.Database, table: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !==
    undefined
  )
}

interface DocRow {
  id: string
  document_number: string | null
  party_id: string
  party_code: string | null
  party_name: string | null
  party_tax_id: string | null
  /** Customers' Coretax ID type ('tin' | 'nik' | …); NULL for suppliers. */
  party_tax_id_type: string | null
  party_address: string | null
  currency_code: string
  fx_rate_locked: string
  subtotal: string
  tax_amount: string
  total: string
  doc_date: number
}

/** Base-currency amounts of one document header. */
export interface DocAmounts {
  dpp: Decimal
  tax: Decimal
  total: Decimal
}

export function docAmounts(row: {
  total: string
  tax_amount: string
  fx_rate_locked: string
}): DocAmounts {
  const total = toBase(row.total, row.fx_rate_locked)
  const tax = toBase(row.tax_amount, row.fx_rate_locked)
  return { dpp: total.minus(tax), tax, total }
}

type DocKind = 'invoice' | 'bill' | 'creditNote' | 'debitNote'

const DOC_SPECS: Record<
  DocKind,
  {
    table: string
    partyTable: string
    partyColumn: string
    statuses: string[]
    /** SQL for the party's tax-ID type (customers only). */
    taxIdTypeSql: string
  }
> = {
  invoice: {
    table: 'sales_invoices',
    partyTable: 'customers',
    partyColumn: 'customer_id',
    statuses: ['posted', 'paid'],
    taxIdTypeSql: 'p.tax_id_type',
  },
  bill: {
    table: 'vendor_bills',
    partyTable: 'suppliers',
    partyColumn: 'supplier_id',
    statuses: ['posted', 'paid'],
    taxIdTypeSql: 'NULL',
  },
  creditNote: {
    table: 'sales_credit_notes',
    partyTable: 'customers',
    partyColumn: 'customer_id',
    statuses: ['posted'],
    taxIdTypeSql: 'p.tax_id_type',
  },
  debitNote: {
    table: 'purchase_debit_notes',
    partyTable: 'suppliers',
    partyColumn: 'supplier_id',
    statuses: ['posted'],
    taxIdTypeSql: 'NULL',
  },
}

/** Live documents of a kind whose document date is in range (ordered by date). */
export function loadDocs(db: Database.Database, kind: DocKind, range: DateRange): DocRow[] {
  const spec = DOC_SPECS[kind]
  if (!tableExists(db, spec.table)) return []
  return db
    .prepare(
      `SELECT d.id, d.document_number, d.${spec.partyColumn} AS party_id, p.code AS party_code,
              p.name AS party_name, p.tax_id AS party_tax_id,
              ${spec.taxIdTypeSql} AS party_tax_id_type, p.address AS party_address,
              d.currency_code, d.fx_rate_locked, d.subtotal, d.tax_amount, d.total,
              ${DOC_DATE_SQL} AS doc_date
       FROM ${spec.table} d LEFT JOIN ${spec.partyTable} p ON p.id = d.${spec.partyColumn}
       WHERE d.deleted_at IS NULL
         AND d.status IN (${spec.statuses.map(() => '?').join(', ')})
         AND ${DOC_DATE_SQL} >= ? AND ${DOC_DATE_SQL} <= ?
       ORDER BY doc_date ASC, d.id ASC`
    )
    .all(...spec.statuses, range.from, range.to) as DocRow[]
}

// ── Sales / purchases by party ────────────────────────────────────────────

export interface PartySalesRow {
  partyId: string
  code: string
  name: string
  documentCount: number
  /** DPP (excl. PPN), base currency. */
  subtotal: string
  tax: string
  total: string
  /** DPP of posted credit notes (sales) / debit notes (purchases). */
  returns: string
  /** subtotal − returns. */
  net: string
}

export interface PartyReport {
  baseCurrency: string
  from: number
  to: number
  rows: PartySalesRow[]
  totals: Omit<PartySalesRow, 'partyId' | 'code' | 'name'>
}

function byParty(
  db: Database.Database,
  range: DateRange,
  docKind: 'invoice' | 'bill',
  returnKind: 'creditNote' | 'debitNote'
): PartyReport {
  interface Acc {
    code: string
    name: string
    count: number
    dpp: Decimal
    tax: Decimal
    total: Decimal
    returns: Decimal
  }
  const acc = new Map<string, Acc>()
  const get = (r: DocRow): Acc => {
    let a = acc.get(r.party_id)
    if (!a) {
      a = {
        code: r.party_code ?? '',
        name: r.party_name ?? '',
        count: 0,
        dpp: ZERO,
        tax: ZERO,
        total: ZERO,
        returns: ZERO,
      }
      acc.set(r.party_id, a)
    }
    return a
  }
  for (const r of loadDocs(db, docKind, range)) {
    const a = get(r)
    const amt = docAmounts(r)
    a.count += 1
    a.dpp = a.dpp.plus(amt.dpp)
    a.tax = a.tax.plus(amt.tax)
    a.total = a.total.plus(amt.total)
  }
  for (const r of loadDocs(db, returnKind, range)) {
    const a = get(r)
    a.returns = a.returns.plus(docAmounts(r).dpp)
  }
  const t = { count: 0, dpp: ZERO, tax: ZERO, total: ZERO, returns: ZERO }
  const rows: PartySalesRow[] = [...acc.entries()].map(([partyId, a]) => {
    t.count += a.count
    t.dpp = t.dpp.plus(a.dpp)
    t.tax = t.tax.plus(a.tax)
    t.total = t.total.plus(a.total)
    t.returns = t.returns.plus(a.returns)
    return {
      partyId,
      code: a.code,
      name: a.name,
      documentCount: a.count,
      subtotal: money(a.dpp),
      tax: money(a.tax),
      total: money(a.total),
      returns: money(a.returns),
      net: money(a.dpp.minus(a.returns)),
    }
  })
  rows.sort((x, y) => toDecimal(y.net).comparedTo(toDecimal(x.net)) || x.name.localeCompare(y.name))
  return {
    baseCurrency: baseCurrency(),
    from: range.from,
    to: range.to,
    rows,
    totals: {
      documentCount: t.count,
      subtotal: money(t.dpp),
      tax: money(t.tax),
      total: money(t.total),
      returns: money(t.returns),
      net: money(t.dpp.minus(t.returns)),
    },
  }
}

/** `reports:salesByCustomer` — posted/paid invoices less posted credit notes, per customer. */
export function getSalesByCustomer(range: DateRange): PartyReport {
  return byParty(getDb(), range, 'invoice', 'creditNote')
}

/** `reports:purchasesBySupplier` — posted/paid bills less posted debit notes, per supplier. */
export function getPurchasesBySupplier(range: DateRange): PartyReport {
  return byParty(getDb(), range, 'bill', 'debitNote')
}

// ── Sales by item ─────────────────────────────────────────────────────────

export interface ItemSalesRow {
  itemId: string
  sku: string
  name: string
  /** Net quantity (sold − returned). */
  qty: string
  /** Net revenue excl. PPN, base currency. */
  revenue: string
  /** Net COGS at the actual issue cost (stock movements). */
  cogs: string
  margin: string
  /** margin / revenue × 100, 2 dp; null when revenue is zero. */
  marginPct: string | null
}

export interface ItemSalesReport {
  baseCurrency: string
  from: number
  to: number
  rows: ItemSalesRow[]
  totals: { qty: string; revenue: string; cogs: string; margin: string; marginPct: string | null }
}

function pct(margin: Decimal, revenue: Decimal): string | null {
  return revenue.isZero() ? null : margin.div(revenue).mul(100).toFixed(2)
}

export function getSalesByItem(range: DateRange): ItemSalesReport {
  const db = getDb()
  interface Acc {
    qty: Decimal
    revenue: Decimal
    cogs: Decimal
  }
  const acc = new Map<string, Acc>()
  const get = (id: string): Acc => {
    let a = acc.get(id)
    if (!a) {
      a = { qty: ZERO, revenue: ZERO, cogs: ZERO }
      acc.set(id, a)
    }
    return a
  }
  const lineStmt = db.prepare(
    'SELECT item_id, qty, unit_price FROM sales_invoice_lines WHERE sales_invoice_id = ?'
  )
  const moveStmt = db.prepare(
    'SELECT item_id, qty_in, qty_out, unit_cost FROM stock_movements WHERE ref_type = ? AND ref_id = ?'
  )
  for (const inv of loadDocs(db, 'invoice', range)) {
    for (const l of lineStmt.all(inv.id) as Array<{
      item_id: string
      qty: string
      unit_price: string
    }>) {
      const a = get(l.item_id)
      a.qty = a.qty.plus(toDecimal(l.qty))
      a.revenue = a.revenue.plus(
        toBase(toDecimal(l.qty).mul(toDecimal(l.unit_price)), inv.fx_rate_locked)
      )
    }
    for (const m of moveStmt.all('sales_invoice', inv.id) as Array<{
      item_id: string
      qty_out: string
      unit_cost: string
    }>) {
      const a = get(m.item_id)
      a.cogs = a.cogs.plus(toDecimal(m.qty_out).mul(toDecimal(m.unit_cost)))
    }
  }
  if (tableExists(db, 'sales_credit_note_lines')) {
    const cnLineStmt = db.prepare(
      'SELECT item_id, qty, unit_price FROM sales_credit_note_lines WHERE credit_note_id = ? AND item_id IS NOT NULL'
    )
    for (const cn of loadDocs(db, 'creditNote', range)) {
      for (const l of cnLineStmt.all(cn.id) as Array<{
        item_id: string
        qty: string
        unit_price: string
      }>) {
        const a = get(l.item_id)
        a.qty = a.qty.minus(toDecimal(l.qty))
        a.revenue = a.revenue.minus(
          toBase(toDecimal(l.qty).mul(toDecimal(l.unit_price)), cn.fx_rate_locked)
        )
      }
      for (const m of moveStmt.all('sales_credit_note', cn.id) as Array<{
        item_id: string
        qty_in: string
        unit_cost: string
      }>) {
        const a = get(m.item_id)
        a.cogs = a.cogs.minus(toDecimal(m.qty_in).mul(toDecimal(m.unit_cost)))
      }
    }
  }
  const itemStmt = db.prepare('SELECT sku, name FROM items WHERE id = ?')
  const t = { qty: ZERO, revenue: ZERO, cogs: ZERO }
  const rows: ItemSalesRow[] = [...acc.entries()].map(([itemId, a]) => {
    const item = itemStmt.get(itemId) as { sku: string; name: string } | undefined
    const margin = a.revenue.minus(a.cogs)
    t.qty = t.qty.plus(a.qty)
    t.revenue = t.revenue.plus(a.revenue)
    t.cogs = t.cogs.plus(a.cogs)
    return {
      itemId,
      sku: item?.sku ?? '',
      name: item?.name ?? '',
      qty: money(a.qty),
      revenue: money(a.revenue),
      cogs: money(a.cogs),
      margin: money(margin),
      marginPct: pct(margin, a.revenue),
    }
  })
  rows.sort((x, y) => toDecimal(y.revenue).comparedTo(toDecimal(x.revenue)))
  const tm = t.revenue.minus(t.cogs)
  return {
    baseCurrency: baseCurrency(),
    from: range.from,
    to: range.to,
    rows,
    totals: {
      qty: money(t.qty),
      revenue: money(t.revenue),
      cogs: money(t.cogs),
      margin: money(tm),
      marginPct: pct(tm, t.revenue),
    },
  }
}

// ── Sales by period ───────────────────────────────────────────────────────

export interface PeriodSalesRow {
  key: string
  from: number
  to: number
  invoiceCount: number
  subtotal: string
  tax: string
  total: string
  returns: string
  net: string
}

export interface PeriodSalesReport {
  baseCurrency: string
  from: number
  to: number
  granularity: Granularity
  rows: PeriodSalesRow[]
}

export function getSalesByPeriod(
  input: DateRange & { granularity: Granularity }
): PeriodSalesReport {
  const db = getDb()
  const buckets: Bucket[] = enumerateBuckets(input.from, input.to, input.granularity)
  const acc = new Map<
    string,
    { count: number; dpp: Decimal; tax: Decimal; total: Decimal; ret: Decimal }
  >()
  for (const b of buckets)
    acc.set(b.key, { count: 0, dpp: ZERO, tax: ZERO, total: ZERO, ret: ZERO })
  for (const inv of loadDocs(db, 'invoice', input)) {
    const a = acc.get(bucketKey(inv.doc_date, input.granularity))
    if (!a) continue
    const amt = docAmounts(inv)
    a.count += 1
    a.dpp = a.dpp.plus(amt.dpp)
    a.tax = a.tax.plus(amt.tax)
    a.total = a.total.plus(amt.total)
  }
  for (const cn of loadDocs(db, 'creditNote', input)) {
    const a = acc.get(bucketKey(cn.doc_date, input.granularity))
    if (a) a.ret = a.ret.plus(docAmounts(cn).dpp)
  }
  return {
    baseCurrency: baseCurrency(db),
    from: input.from,
    to: input.to,
    granularity: input.granularity,
    rows: buckets.map((b) => {
      const a = acc.get(b.key) as {
        count: number
        dpp: Decimal
        tax: Decimal
        total: Decimal
        ret: Decimal
      }
      return {
        key: b.key,
        from: b.from,
        to: b.to,
        invoiceCount: a.count,
        subtotal: money(a.dpp),
        tax: money(a.tax),
        total: money(a.total),
        returns: money(a.ret),
        net: money(a.dpp.minus(a.ret)),
      }
    }),
  }
}

// ── PPN summary ───────────────────────────────────────────────────────────

export interface PpnDocRow {
  id: string
  documentNumber: string | null
  dateUtc: number
  partyId: string
  partyName: string
  /** Party NPWP (customers/suppliers `tax_id`), as stored. */
  npwp: string | null
  currencyCode: string
  fxRateLocked: string
  /** DPP, base currency. */
  dpp: string
  /** PPN, base currency. */
  ppn: string
}

export interface PpnMonthRow {
  /** 'YYYY-MM'. */
  key: string
  from: number
  to: number
  /** Output VAT: invoices − credit notes. */
  ppnKeluaran: string
  /** Input VAT: bills − debit notes. */
  ppnMasukan: string
  /** keluaran − masukan (positive = payable). */
  net: string
  status: 'payable' | 'overpaid' | 'nil'
}

export interface PpnSummaryReport {
  baseCurrency: string
  from: number
  to: number
  months: PpnMonthRow[]
  totals: {
    ppnKeluaran: string
    ppnMasukan: string
    net: string
    status: 'payable' | 'overpaid' | 'nil'
  }
  invoices: PpnDocRow[]
  creditNotes: PpnDocRow[]
  bills: PpnDocRow[]
  debitNotes: PpnDocRow[]
}

function toPpnRow(r: DocRow): PpnDocRow {
  const amt = docAmounts(r)
  return {
    id: r.id,
    documentNumber: r.document_number,
    dateUtc: r.doc_date,
    partyId: r.party_id,
    partyName: r.party_name ?? '',
    // A NIK / passport / other ID is not an NPWP.
    npwp: r.party_tax_id_type === null || r.party_tax_id_type === 'tin' ? r.party_tax_id : null,
    currencyCode: r.currency_code,
    fxRateLocked: r.fx_rate_locked,
    dpp: money(amt.dpp),
    ppn: money(amt.tax),
  }
}

function vatStatus(net: Decimal): 'payable' | 'overpaid' | 'nil' {
  return net.gt(0) ? 'payable' : net.lt(0) ? 'overpaid' : 'nil'
}

export function getPpnSummary(range: DateRange): PpnSummaryReport {
  const db = getDb()
  const buckets = enumerateBuckets(range.from, range.to, 'month')
  const k = new Map<string, Decimal>()
  const m = new Map<string, Decimal>()
  const add = (map: Map<string, Decimal>, ts: number, v: Decimal) => {
    const key = bucketKey(ts, 'month')
    map.set(key, (map.get(key) ?? ZERO).plus(v))
  }
  const invoices = loadDocs(db, 'invoice', range)
  const creditNotes = loadDocs(db, 'creditNote', range)
  const bills = loadDocs(db, 'bill', range)
  const debitNotes = loadDocs(db, 'debitNote', range)
  for (const r of invoices) add(k, r.doc_date, docAmounts(r).tax)
  for (const r of creditNotes) add(k, r.doc_date, docAmounts(r).tax.neg())
  for (const r of bills) add(m, r.doc_date, docAmounts(r).tax)
  for (const r of debitNotes) add(m, r.doc_date, docAmounts(r).tax.neg())
  let tk = ZERO
  let tm = ZERO
  const months = buckets.map((b) => {
    const ok = k.get(b.key) ?? ZERO
    const om = m.get(b.key) ?? ZERO
    tk = tk.plus(ok)
    tm = tm.plus(om)
    const net = ok.minus(om)
    return {
      key: b.key,
      from: b.from,
      to: b.to,
      ppnKeluaran: money(ok),
      ppnMasukan: money(om),
      net: money(net),
      status: vatStatus(net),
    }
  })
  return {
    baseCurrency: baseCurrency(),
    from: range.from,
    to: range.to,
    months,
    totals: {
      ppnKeluaran: money(tk),
      ppnMasukan: money(tm),
      net: money(tk.minus(tm)),
      status: vatStatus(tk.minus(tm)),
    },
    invoices: invoices.map(toPpnRow),
    creditNotes: creditNotes.map(toPpnRow),
    bills: bills.map(toPpnRow),
    debitNotes: debitNotes.map(toPpnRow),
  }
}
