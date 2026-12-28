/**
 * Resolve a journal / stock-movement `ref_type` + `ref_id` pair into a
 * renderer link: the canonical document type (the `_void` suffix is
 * stripped, payments resolve to the document they settle) and the
 * human document number when one exists.
 *
 * Used by the general ledger report and the stock card so every row can
 * carry `{ refType, refId, documentNumber }` and the renderer can open
 * the source document.
 */
import type Database from 'better-sqlite3'

export interface DocumentLink {
  /** Raw ref_type as stored (e.g. 'sales_invoice_void'). */
  refType: string | null
  refId: string | null
  /** Canonical document type to open (e.g. 'sales_invoice'); null when unknown. */
  linkType: string | null
  /** Document id to open (a payment links to its invoice / bill). */
  linkId: string | null
  documentNumber: string | null
}

/** ref_type (without `_void`) → table holding `document_number`. */
const DOC_TABLES: Readonly<Record<string, string>> = {
  sales_invoice: 'sales_invoices',
  vendor_bill: 'vendor_bills',
  sales_credit_note: 'sales_credit_notes',
  purchase_debit_note: 'purchase_debit_notes',
  stock_adjustment: 'stock_adjustments',
  stock_transfer: 'stock_transfers',
  delivery_order: 'delivery_orders',
  goods_receipt: 'goods_receipts',
  sales_order: 'sales_orders',
  sales_quote: 'sales_quotes',
  purchase_order: 'purchase_orders',
  work_order: 'work_orders',
}

/** Payments: ref_type → (table, column naming the settled document, its type). */
const PAYMENT_TABLES: Readonly<Record<string, { table: string; column: string; doc: string }>> = {
  payment_received: {
    table: 'payments_received',
    column: 'applied_to_invoice_id',
    doc: 'sales_invoice',
  },
  payment_made: { table: 'payments_made', column: 'applied_to_bill_id', doc: 'vendor_bill' },
}

/**
 * Build a resolver bound to one DB handle with a small per-call cache
 * (a report touching the same document many times hits SQLite once).
 */
export function createDocumentResolver(
  db: Database.Database
): (refType: string | null, refId: string | null) => DocumentLink {
  const cache = new Map<string, DocumentLink>()
  const existing = new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((r) => r.name)
  )
  return (refType, refId) => {
    if (!refType || !refId) {
      return { refType, refId, linkType: null, linkId: null, documentNumber: null }
    }
    const key = `${refType}:${refId}`
    const hit = cache.get(key)
    if (hit) return hit
    const base = refType.endsWith('_void') ? refType.slice(0, -'_void'.length) : refType
    let link: DocumentLink = { refType, refId, linkType: null, linkId: null, documentNumber: null }
    const docTable = DOC_TABLES[base]
    const pay = PAYMENT_TABLES[base]
    if (docTable && existing.has(docTable)) {
      const row = db.prepare(`SELECT document_number FROM ${docTable} WHERE id = ?`).get(refId) as
        | { document_number: string | null }
        | undefined
      link = {
        refType,
        refId,
        linkType: base,
        linkId: refId,
        documentNumber: row?.document_number ?? null,
      }
    } else if (pay && existing.has(pay.table)) {
      const docTableForPay = DOC_TABLES[pay.doc] as string
      const row = db
        .prepare(
          `SELECT p.${pay.column} AS doc_id, d.document_number
           FROM ${pay.table} p LEFT JOIN ${docTableForPay} d ON d.id = p.${pay.column}
           WHERE p.id = ?`
        )
        .get(refId) as { doc_id: string | null; document_number: string | null } | undefined
      link = {
        refType,
        refId,
        linkType: row?.doc_id ? pay.doc : null,
        linkId: row?.doc_id ?? null,
        documentNumber: row?.document_number ?? null,
      }
    }
    cache.set(key, link)
    return link
  }
}
