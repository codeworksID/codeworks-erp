/**
 * Trash & Recently Deleted Service
 *
 * Cross-menu aggregation of soft-deleted records:
 *   - Items / Products (`items.deleted_at`)
 *   - Customers (`customers.deleted_at`)
 *   - Suppliers (`suppliers.deleted_at`)
 *   - Purchase orders (`purchase_orders.deleted_at` — POs are soft-deleted
 *     since migration 0010; older hard-deleted POs only exist in audit)
 *   - Sales invoices (`sales_invoices.deleted_at` — draft invoices only)
 *   - Sales quotes (`sales_quotes.deleted_at` — draft or rejected only)
 *   - Sales orders (`sales_orders.deleted_at` — draft only)
 *   - Vendor bills (`vendor_bills.deleted_at` — draft bills only)
 *   - Journal entries (`journal_entries.deleted_at`)
 *
 * Only rows whose `deleted_at IS NOT NULL` are listed as restorable. Each
 * is enriched from the LATEST matching `audit_log` delete row (deleter,
 * pre-deletion snapshot) — one row per record, never one per audit row.
 * Audit-only deletions (hard-deleted rows from other entities) are shown
 * with `canRestore: false`.
 *
 * Restore clears `deleted_at` only (never forces `is_active`), is
 * rejected when a live row now owns the same code/SKU, is period-locked
 * for journal entries, and is audited with action `restore`.
 */

import type { TrashItem } from '../../shared/ipc'
import { assertPeriodOpen } from '../accounting/service'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'

interface RawDeletedRow {
  id: string
  entity: string
  code: string | null
  name: string | null
  deletedAt: number | null
  deletedBy: string | null
  beforeJson: string | null
}

/** Table-backed soft-delete sources. */
const SOURCES: ReadonlyArray<{
  entity: string
  table: string
  code: string
  name: string
  defaultName: string
}> = [
  { entity: 'item', table: 'items', code: 't.sku', name: 't.name', defaultName: 'Item' },
  {
    entity: 'customer',
    table: 'customers',
    code: 't.code',
    name: 't.name',
    defaultName: 'Pelanggan',
  },
  {
    entity: 'supplier',
    table: 'suppliers',
    code: 't.code',
    name: 't.name',
    defaultName: 'Pemasok',
  },
  {
    entity: 'purchase_order',
    table: 'purchase_orders',
    code: 'COALESCE(t.document_number, t.id)',
    name: '(SELECT s.name FROM suppliers s WHERE s.id = t.supplier_id)',
    defaultName: 'Pesanan Pembelian',
  },
  {
    entity: 'sales_invoice',
    table: 'sales_invoices',
    code: 'COALESCE(t.document_number, t.id)',
    name: '(SELECT c.name FROM customers c WHERE c.id = t.customer_id)',
    defaultName: 'Faktur Penjualan',
  },
  {
    entity: 'sales_quote',
    table: 'sales_quotes',
    code: 'COALESCE(t.document_number, t.id)',
    name: '(SELECT c.name FROM customers c WHERE c.id = t.customer_id)',
    defaultName: 'Penawaran Penjualan',
  },
  {
    entity: 'sales_order',
    table: 'sales_orders',
    code: 'COALESCE(t.document_number, t.id)',
    name: '(SELECT c.name FROM customers c WHERE c.id = t.customer_id)',
    defaultName: 'Pesanan Penjualan',
  },
  {
    entity: 'vendor_bill',
    table: 'vendor_bills',
    code: 'COALESCE(t.document_number, t.id)',
    name: '(SELECT s.name FROM suppliers s WHERE s.id = t.supplier_id)',
    defaultName: 'Tagihan Pembelian',
  },
  {
    entity: 'journal_entry',
    table: 'journal_entries',
    code: 'COALESCE(t.ref_id, t.id)',
    name: 't.memo',
    defaultName: 'Entri Jurnal',
  },
]

const RESTORABLE = new Set(SOURCES.map((s) => s.entity))

export function listDeletedRecords(filter?: { entity?: string | undefined }): TrashItem[] {
  const db = getDb()
  const results: TrashItem[] = []
  const seen = new Set<string>()

  for (const src of SOURCES) {
    if (filter?.entity && filter.entity !== src.entity) continue
    try {
      // Latest delete audit row per record (correlated subquery → no
      // duplicates when a record was deleted, restored and deleted again).
      const rows = db
        .prepare(
          `SELECT t.id AS id, '${src.entity}' AS entity, ${src.code} AS code, ${src.name} AS name,
                  t.deleted_at AS deletedAt, u.username AS deletedBy, a.before_json AS beforeJson
             FROM ${src.table} t
             LEFT JOIN audit_log a ON a.id = (
               SELECT a2.id FROM audit_log a2
                WHERE a2.entity = '${src.entity}' AND a2.entity_id = t.id AND a2.action = 'delete'
                ORDER BY a2.ts_utc DESC, a2.rowid DESC LIMIT 1)
             LEFT JOIN users u ON u.id = a.actor_user_id
            WHERE t.deleted_at IS NOT NULL`
        )
        .all() as RawDeletedRow[]
      for (const row of rows) {
        const key = `${src.entity}:${row.id}`
        if (seen.has(key)) continue
        seen.add(key)
        results.push(
          formatTrashItem(row, src.entity, row.code ?? row.id, row.name ?? src.defaultName, true)
        )
      }
    } catch (err) {
      console.error(`[trash] Failed to query deleted ${src.entity}`, err)
    }
  }

  // Audit-only deletions for entities without a soft-delete table
  // (informational, cannot be restored). Table-backed entities are
  // excluded: a restored row must not reappear from its old audit row.
  try {
    const auditRows = db
      .prepare(
        `SELECT a.entity_id AS id, a.entity AS entity, a.entity_id AS code,
                NULL AS name, a.ts_utc AS deletedAt,
                u.username AS deletedBy, a.before_json AS beforeJson
           FROM audit_log a
           LEFT JOIN users u ON u.id = a.actor_user_id
          WHERE a.action = 'delete'
          ORDER BY a.ts_utc DESC
          LIMIT 500`
      )
      .all() as RawDeletedRow[]
    for (const row of auditRows) {
      if (RESTORABLE.has(row.entity)) {
        // Pre-0010 hard-deleted POs: the row is gone, show as history only.
        if (row.entity !== 'purchase_order') continue
        const exists = db.prepare('SELECT 1 FROM purchase_orders WHERE id = ?').get(row.id)
        if (exists) continue
      }
      if (filter?.entity && filter.entity !== row.entity) continue
      const key = `${row.entity}:${row.id}`
      if (seen.has(key)) continue
      seen.add(key)
      results.push(
        formatTrashItem(row, row.entity, row.code ?? row.id, row.name ?? row.entity, false)
      )
    }
  } catch (err) {
    console.error('[trash] Failed to query audit_log for deleted records', err)
  }

  results.sort((a, b) => b.deletedAt - a.deletedAt)
  return results
}

function formatTrashItem(
  row: RawDeletedRow,
  defaultEntity: string,
  defaultCode: string,
  defaultName: string,
  canRestore: boolean
): TrashItem {
  let parsedDetails: Record<string, unknown> | null = null
  let displayName = defaultName
  let displayCode = defaultCode

  if (row.beforeJson) {
    try {
      parsedDetails = JSON.parse(row.beforeJson) as Record<string, unknown>
      if (parsedDetails.name && typeof parsedDetails.name === 'string') {
        displayName = parsedDetails.name
      } else if (parsedDetails.memo && typeof parsedDetails.memo === 'string') {
        displayName = parsedDetails.memo
      }
      if (parsedDetails.code && typeof parsedDetails.code === 'string') {
        displayCode = parsedDetails.code
      } else if (parsedDetails.sku && typeof parsedDetails.sku === 'string') {
        displayCode = parsedDetails.sku
      } else if (parsedDetails.documentNumber && typeof parsedDetails.documentNumber === 'string') {
        displayCode = parsedDetails.documentNumber
      }
    } catch {
      // Ignored — a malformed snapshot just falls back to the row values.
    }
  }

  return {
    id: row.id,
    entity: row.entity || defaultEntity,
    code: displayCode,
    name: displayName,
    deletedAt: row.deletedAt ?? Math.floor(Date.now() / 1000),
    deletedBy: row.deletedBy ?? null,
    canRestore,
    details: parsedDetails,
  }
}

/** Unique-code collision check before restoring a master row. */
function assertNoLiveDuplicate(table: string, column: string, id: string): void {
  const db = getDb()
  const row = db.prepare(`SELECT ${column} AS v FROM ${table} WHERE id = ?`).get(id) as
    | { v: string }
    | undefined
  if (!row) return
  const clash = db
    .prepare(`SELECT id FROM ${table} WHERE ${column} = ? AND deleted_at IS NULL AND id <> ?`)
    .get(row.v, id)
  if (clash)
    throw new Error(`restore_conflict: another active record already uses ${column} "${row.v}"`)
}

/** Reject restoring a document whose customer/supplier is itself deleted. */
function assertPartyLive(table: 'customers' | 'suppliers', partyId: unknown): void {
  if (typeof partyId !== 'string') return
  const row = getDb().prepare(`SELECT deleted_at AS d FROM ${table} WHERE id = ?`).get(partyId) as
    | { d: number | null }
    | undefined
  if (!row || row.d !== null) {
    throw new Error(`restore_party_deleted: restore the ${table.slice(0, -1)} first`)
  }
}

export function restoreDeletedRecord(input: { entity: string; id: string }): boolean {
  const db = getDb()
  const now = Math.floor(Date.now() / 1000)
  const { entity, id } = input

  const plan: Record<string, { table: string; uniqueColumn?: string; hasUpdatedAt: boolean }> = {
    item: { table: 'items', uniqueColumn: 'sku', hasUpdatedAt: true },
    customer: { table: 'customers', uniqueColumn: 'code', hasUpdatedAt: true },
    supplier: { table: 'suppliers', uniqueColumn: 'code', hasUpdatedAt: true },
    purchase_order: { table: 'purchase_orders', hasUpdatedAt: true },
    sales_invoice: { table: 'sales_invoices', hasUpdatedAt: true },
    sales_quote: { table: 'sales_quotes', hasUpdatedAt: true },
    sales_order: { table: 'sales_orders', hasUpdatedAt: true },
    vendor_bill: { table: 'vendor_bills', hasUpdatedAt: true },
    journal_entry: { table: 'journal_entries', hasUpdatedAt: false },
  }
  const p = plan[entity]
  if (!p) throw new Error(`Unsupported entity for restoration: ${entity}`)

  const before = db.prepare(`SELECT * FROM ${p.table} WHERE id = ?`).get(id) as
    | Record<string, unknown>
    | undefined
  if (!before || before.deleted_at === null || before.deleted_at === undefined) return false

  if (p.uniqueColumn) assertNoLiveDuplicate(p.table, p.uniqueColumn, id)
  // A restored draft document must point at a live party.
  if (entity === 'sales_invoice') assertPartyLive('customers', before.customer_id)
  if (entity === 'sales_quote') assertPartyLive('customers', before.customer_id)
  if (entity === 'sales_order') assertPartyLive('customers', before.customer_id)
  if (entity === 'vendor_bill') assertPartyLive('suppliers', before.supplier_id)
  if (entity === 'journal_entry') assertPeriodOpen(before.ts_utc as number)

  const res = db.transaction(() =>
    db
      .prepare(
        p.hasUpdatedAt
          ? `UPDATE ${p.table} SET deleted_at = NULL, updated_at = ? WHERE id = ? AND deleted_at IS NOT NULL`
          : `UPDATE ${p.table} SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL`
      )
      .run(...(p.hasUpdatedAt ? [now, id] : [id]))
  )()
  const restored = res.changes > 0

  if (restored) {
    const after = db.prepare(`SELECT * FROM ${p.table} WHERE id = ?`).get(id)
    audit({
      actorUserId: getCurrentActorUserId(),
      entity,
      entityId: id,
      action: 'restore',
      before,
      after,
    })
  }

  return restored
}
