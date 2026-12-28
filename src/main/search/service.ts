/**
 * Global search (command palette / header search box).
 *
 * `globalSearch({ query, limit })` runs one parameterized, escaped
 * contains-match (`LIKE '%q%' ESCAPE '\'`) per entity and returns the hits
 * grouped by entity, `limit` per group (default 5, max 25). Soft-deleted
 * rows are excluded. Matching:
 *   customers / suppliers  code, name, email, phone, tax id (NPWP)
 *   items                  SKU, name
 *   documents              document number, party name / code
 *
 * Each hit carries `route` — the phase-2 renderer route key — and `id`
 * (the route parameter). Credit / debit notes use 'creditNoteDetail' /
 * 'debitNoteDetail'.
 *
 * Speed: SMB-sized tables; each query is LIMITed and the document
 * queries hit the party via its primary key. A leading-wildcard LIKE
 * cannot use a b-tree index, so no extra index helps here.
 */
import { getDb } from '../db/connection'
import { containsPattern } from '../sales/gl'

export type SearchEntity =
  | 'customer'
  | 'supplier'
  | 'item'
  | 'invoice'
  | 'bill'
  | 'quote'
  | 'order'
  | 'purchase_order'
  | 'credit_note'
  | 'debit_note'

export type SearchRoute =
  | 'customerDetail'
  | 'supplierDetail'
  | 'itemDetail'
  | 'invoiceDetail'
  | 'billDetail'
  | 'quoteDetail'
  | 'orderDetail'
  | 'poDetail'
  | 'creditNoteDetail'
  | 'debitNoteDetail'

export interface SearchHit {
  entity: SearchEntity
  id: string
  title: string
  subtitle: string | null
  /** Document status code (documents only; translate in the renderer). */
  status: string | null
  route: SearchRoute
}

export interface SearchGroup {
  entity: SearchEntity
  hits: SearchHit[]
}

interface RawHit {
  id: string
  title: string | null
  a: string | null
  b: string | null
  s: string | null
}

const E = "ESCAPE '\\'"

function join(...parts: Array<string | null | undefined>): string | null {
  const s = parts.filter((p) => p !== null && p !== undefined && p !== '').join(' · ')
  return s === '' ? null : s
}

interface Source {
  entity: SearchEntity
  route: SearchRoute
  sql: string
  /** How many times the pattern is bound. */
  binds: number
}

const SOURCES: Source[] = [
  {
    entity: 'customer',
    route: 'customerDetail',
    sql: `SELECT id, name AS title, code AS a, coalesce(phone, email) AS b, NULL AS s FROM customers
          WHERE deleted_at IS NULL AND (code LIKE ? ${E} OR name LIKE ? ${E} OR email LIKE ? ${E}
            OR phone LIKE ? ${E} OR tax_id LIKE ? ${E})
          ORDER BY name ASC LIMIT ?`,
    binds: 5,
  },
  {
    entity: 'supplier',
    route: 'supplierDetail',
    sql: `SELECT id, name AS title, code AS a, coalesce(phone, email) AS b, NULL AS s FROM suppliers
          WHERE deleted_at IS NULL AND (code LIKE ? ${E} OR name LIKE ? ${E} OR email LIKE ? ${E}
            OR phone LIKE ? ${E} OR tax_id LIKE ? ${E})
          ORDER BY name ASC LIMIT ?`,
    binds: 5,
  },
  {
    entity: 'item',
    route: 'itemDetail',
    sql: `SELECT id, name AS title, sku AS a, uom AS b, NULL AS s FROM items
          WHERE deleted_at IS NULL AND (sku LIKE ? ${E} OR name LIKE ? ${E})
          ORDER BY name ASC LIMIT ?`,
    binds: 2,
  },
  {
    entity: 'invoice',
    route: 'invoiceDetail',
    sql: `SELECT d.id, coalesce(d.document_number, d.id) AS title, p.name AS a, NULL AS b, d.status AS s
          FROM sales_invoices d LEFT JOIN customers p ON p.id = d.customer_id
          WHERE d.deleted_at IS NULL AND (d.document_number LIKE ? ${E} OR p.name LIKE ? ${E} OR p.code LIKE ? ${E})
          ORDER BY d.created_at DESC LIMIT ?`,
    binds: 3,
  },
  {
    entity: 'bill',
    route: 'billDetail',
    sql: `SELECT d.id, coalesce(d.document_number, d.id) AS title, p.name AS a, NULL AS b, d.status AS s
          FROM vendor_bills d LEFT JOIN suppliers p ON p.id = d.supplier_id
          WHERE d.deleted_at IS NULL AND (d.document_number LIKE ? ${E} OR p.name LIKE ? ${E} OR p.code LIKE ? ${E})
          ORDER BY d.created_at DESC LIMIT ?`,
    binds: 3,
  },
  {
    entity: 'quote',
    route: 'quoteDetail',
    sql: `SELECT d.id, coalesce(d.document_number, d.id) AS title, p.name AS a, NULL AS b, d.status AS s
          FROM sales_quotes d LEFT JOIN customers p ON p.id = d.customer_id
          WHERE d.deleted_at IS NULL AND (d.document_number LIKE ? ${E} OR p.name LIKE ? ${E} OR p.code LIKE ? ${E})
          ORDER BY d.created_at DESC LIMIT ?`,
    binds: 3,
  },
  {
    entity: 'order',
    route: 'orderDetail',
    sql: `SELECT d.id, coalesce(d.document_number, d.id) AS title, p.name AS a, NULL AS b, d.status AS s
          FROM sales_orders d LEFT JOIN customers p ON p.id = d.customer_id
          WHERE d.deleted_at IS NULL AND (d.document_number LIKE ? ${E} OR p.name LIKE ? ${E} OR p.code LIKE ? ${E})
          ORDER BY d.created_at DESC LIMIT ?`,
    binds: 3,
  },
  {
    entity: 'purchase_order',
    route: 'poDetail',
    sql: `SELECT d.id, coalesce(d.document_number, d.id) AS title, p.name AS a, NULL AS b, d.status AS s
          FROM purchase_orders d LEFT JOIN suppliers p ON p.id = d.supplier_id
          WHERE d.deleted_at IS NULL AND (d.document_number LIKE ? ${E} OR p.name LIKE ? ${E} OR p.code LIKE ? ${E})
          ORDER BY d.created_at DESC LIMIT ?`,
    binds: 3,
  },
  {
    entity: 'credit_note',
    route: 'creditNoteDetail',
    sql: `SELECT d.id, coalesce(d.document_number, d.id) AS title, p.name AS a, NULL AS b, d.status AS s
          FROM sales_credit_notes d LEFT JOIN customers p ON p.id = d.customer_id
          WHERE d.deleted_at IS NULL AND (d.document_number LIKE ? ${E} OR p.name LIKE ? ${E} OR p.code LIKE ? ${E})
          ORDER BY d.created_at DESC LIMIT ?`,
    binds: 3,
  },
  {
    entity: 'debit_note',
    route: 'debitNoteDetail',
    sql: `SELECT d.id, coalesce(d.document_number, d.id) AS title, p.name AS a, NULL AS b, d.status AS s
          FROM purchase_debit_notes d LEFT JOIN suppliers p ON p.id = d.supplier_id
          WHERE d.deleted_at IS NULL AND (d.document_number LIKE ? ${E} OR p.name LIKE ? ${E} OR p.code LIKE ? ${E})
          ORDER BY d.created_at DESC LIMIT ?`,
    binds: 3,
  },
]

/** Search every entity; returns only non-empty groups, in a fixed order. */
export function globalSearch(input: { query: string; limit?: number | undefined }): SearchGroup[] {
  const q = input.query.trim()
  if (q.length === 0) return []
  const limit = Math.min(Math.max(input.limit ?? 5, 1), 25)
  const pattern = containsPattern(q.slice(0, 100))
  const db = getDb()
  const groups: SearchGroup[] = []
  for (const src of SOURCES) {
    const rows = db
      .prepare(src.sql)
      .all(...Array.from({ length: src.binds }, () => pattern), limit) as RawHit[]
    if (rows.length === 0) continue
    groups.push({
      entity: src.entity,
      hits: rows.map((r) => ({
        entity: src.entity,
        id: r.id,
        title: r.title ?? r.id,
        subtitle: join(r.a, r.b),
        status: r.s,
        route: src.route,
      })),
    })
  }
  return groups
}
