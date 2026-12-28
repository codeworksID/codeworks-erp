/**
 * Parity kit for the project modules (plan tauri-port-remaining, wave 5):
 * `projects:`, `construction:` and `pos:`.
 *
 * Shared by tests/parity/projects.test.ts, construction.test.ts and
 * pos.test.ts:
 *   - the guard envelope (UNAUTHENTICATED) and module error envelopes;
 *   - SQL fixtures for items, stock and the MAIN warehouse (inventory is
 *     not ported yet), and readers for journals, audit rows and row counts.
 *
 * Every helper takes explicit ids; nothing here reads the real clock.
 */
import { type Backend, type Envelope, T0 } from './harness'

export const NANOID = /^[A-Za-z0-9_-]{21}$/
export const GUEST_WINDOW = 3

export function unauthenticated(channel: string): Envelope {
  return {
    ok: false,
    code: 'UNAUTHENTICATED',
    reason: 'UNAUTHENTICATED',
    message: `Sign in required for "${channel}"`,
  }
}

/** A module error envelope. */
export function moduleError(code: string, message: string): Envelope {
  return { ok: false, code, message }
}

// ── Inventory fixtures (SQL) ───────────────────────────────────────────────

export const MAIN_WH = 'wh-main'

/** The default warehouse the services look up by code 'MAIN'. */
export async function insertMainWarehouse(backend: Backend): Promise<void> {
  await backend.exec(
    "INSERT INTO warehouses (id, code, name, is_default) VALUES (?, 'MAIN', 'Main Warehouse', 1)",
    [MAIN_WH]
  )
}

export interface ItemFixture {
  id: string
  sku: string
  name: string
  sellPrice?: string
  barcode?: string | null
  itemType?: 'stock' | 'service'
  defaultCost?: string
  uom?: string
  isActive?: boolean
  deletedAt?: number | null
}

export async function insertSellItem(backend: Backend, i: ItemFixture): Promise<void> {
  await backend.exec(
    `INSERT INTO items (id, sku, name, uom, default_cost, is_active, created_at, updated_at, deleted_at,
       sell_price, item_type, barcode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      i.id,
      i.sku,
      i.name,
      i.uom ?? 'pcs',
      i.defaultCost ?? '0',
      i.isActive === false ? 0 : 1,
      T0 - 86_400,
      T0 - 86_400,
      i.deletedAt ?? null,
      i.sellPrice ?? '0',
      i.itemType ?? 'stock',
      i.barcode ?? null,
    ]
  )
}

/** On-hand stock in a warehouse at an average cost. */
export async function insertStock(
  backend: Backend,
  itemId: string,
  qty: string,
  avgCost: string,
  warehouseId = MAIN_WH
): Promise<void> {
  await backend.exec(
    'INSERT INTO stock_levels (item_id, warehouse_id, qty, avg_cost) VALUES (?, ?, ?, ?)',
    [itemId, warehouseId, qty, avgCost]
  )
}

export async function stockOf(
  backend: Backend,
  itemId: string,
  warehouseId = MAIN_WH
): Promise<{ qty: string; avgCost: string } | null> {
  const rows = await backend.sql<{ qty: string; avgCost: string }>(
    'SELECT qty, avg_cost AS avgCost FROM stock_levels WHERE item_id = ? AND warehouse_id = ?',
    [itemId, warehouseId]
  )
  return rows[0] ?? null
}

// ── Ledger, audit, counts ──────────────────────────────────────────────────

export interface JournalLine {
  code: string
  debit: string
  credit: string
}

export interface Journal {
  refType: string
  ts: number
  memo: string
  lines: JournalLine[]
}

/** Journal entries for one ref (and its `_void` reversals), oldest first, lines by account code. */
export async function journalsFor(backend: Backend, refId: string): Promise<Journal[]> {
  const entries = await backend.sql<{ id: string; refType: string; ts: number; memo: string }>(
    `SELECT id, ref_type AS refType, ts_utc AS ts, memo FROM journal_entries
      WHERE ref_id = ? AND deleted_at IS NULL ORDER BY rowid`,
    [refId]
  )
  const out: Journal[] = []
  for (const e of entries) {
    const lines = await backend.sql<JournalLine>(
      `SELECT a.code, l.debit, l.credit FROM journal_entry_lines l
         JOIN chart_of_accounts a ON a.id = l.account_id
        WHERE l.journal_entry_id = ? ORDER BY a.code, l.rowid`,
      [e.id]
    )
    out.push({ refType: e.refType, ts: e.ts, memo: e.memo, lines })
  }
  return out
}

export interface AuditRow {
  actor: string | null
  entity: string
  entityId: string
  action: string
  before: unknown
  after: unknown
}

/** Audit rows for the given entities, oldest first, JSON parsed. */
export async function auditFor(backend: Backend, entities: string[]): Promise<AuditRow[]> {
  const rows = await backend.sql<{
    actor: string | null
    entity: string
    entityId: string
    action: string
    before: string | null
    after: string | null
  }>(
    `SELECT actor_user_id AS actor, entity, entity_id AS entityId, action,
            before_json AS before, after_json AS after
       FROM audit_log WHERE entity IN (${entities.map(() => '?').join(', ')}) ORDER BY rowid`,
    entities
  )
  return rows.map((r) => ({
    ...r,
    before: r.before === null ? null : JSON.parse(r.before),
    after: r.after === null ? null : JSON.parse(r.after),
  }))
}

/** Row counts of `tables`, to prove a refused call wrote nothing. */
export async function counts(backend: Backend, tables: string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  for (const t of tables) {
    const rows = await backend.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`)
    out[t] = rows[0]?.n ?? 0
  }
  return out
}
