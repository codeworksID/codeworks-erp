/**
 * Stock lot engine: item settings (D4), lot allocation rules (D5) and
 * expiry status/date rules (D9). Shared by inventory movements and the
 * `lots:*` channels, and exported for document posting/void paths.
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import { audit } from '../audit/writer'
import { getDb } from '../db/connection'

export type TrackingMode = 'none' | 'batch' | 'serial'
export type LotDirection = 'in' | 'out'
export type LotStatus = 'expired' | 'expiring' | 'ok'

export type StockLotCode =
  | 'LOTS_NOT_TRACKED'
  | 'LOTS_NOT_ALLOWED'
  | 'LOTS_REQUIRED'
  | 'LOTS_QTY_MISMATCH'
  | 'LOTS_DUPLICATE'
  | 'SERIAL_QTY'
  | 'SERIAL_IN_STOCK'
  | 'LOT_DATE_MISMATCH'
  | 'LOT_NOT_FOUND'
  | 'LOT_INSUFFICIENT'
  | 'SERIALS_REQUIRED'
  | 'NOT_FOUND'
  | 'TRACKING_NOT_STOCK'
  | 'TRACKING_LOCKED'

/** A lot-rule refusal: exact plan code and message. */
export class StockLotError extends Error {
  constructor(
    readonly code: StockLotCode,
    message: string
  ) {
    super(message)
    this.name = 'StockLotError'
  }
}

export interface ItemSettings {
  itemId: string
  tracking: TrackingMode
  preferredSupplierId: string | null
  weightKg: string | null
}

export interface RawLot {
  lotNo: string
  qty: string
  expiryDate?: string | null | undefined
  mfgDate?: string | null | undefined
}

export interface ResolvedInboundLot {
  lotNo: string
  qty: string
  expiryDate: string | null
  mfgDate: string | null
}

export interface ResolvedOutboundLot {
  lotId: string
  lotNo: string
  qty: string
}

export interface LotAllocationSuggestion {
  lotId: string
  lotNo: string
  expiryDate: string | null
  qty: string
}

export interface LotRow {
  id: string
  itemId: string
  sku: string
  itemName: string
  lotNo: string
  expiryDate: string | null
  mfgDate: string | null
  qty: string
  status: LotStatus
}

export interface LotLevel {
  warehouseId: string
  warehouseCode: string
  warehouseName: string
  qty: string
}

export interface LotDetail extends LotRow {
  levels: LotLevel[]
}

export type TracePartyType = 'customer' | 'supplier'

export interface TraceRow {
  tsUtc: number
  refType: string | null
  refId: string | null
  documentNumber: string | null
  partyType: TracePartyType | null
  partyId: string | null
  partyName: string | null
  warehouseId: string
  warehouseCode: string
  qtyIn: string
  qtyOut: string
}

export interface LotTrace {
  lot: LotDetail
  movements: TraceRow[]
}

export interface ListLotsInput {
  itemId?: string | undefined
  warehouseId?: string | undefined
  expiringWithinDays?: number | undefined
  includeEmpty?: boolean | undefined
}

export interface SuggestLotsInput {
  itemId: string
  warehouseId: string
  qty: string
}

export interface ResolveLineLotsInput {
  itemId: string
  warehouseId: string
  qty: string
  lots?: readonly RawLot[] | null | undefined
  /** False for a tracked line that does not move stock (D1). */
  movesStock?: boolean | undefined
}

export interface ResolveLotsOptions extends ResolveLineLotsInput {
  db?: Db | undefined
}

type Db = ReturnType<typeof getDb>

interface SettingsRow {
  tracking: string
  preferred_supplier_id: string | null
  weight_kg: string | null
}

interface LockedRow {
  id: string
  sku: string
  item_type: string
  tracking: string
}

interface LotDbRow {
  id: string
  item_id: string
  sku: string
  item_name: string
  lot_no: string
  expiry_date: string | null
  mfg_date: string | null
}

function f4(value: Decimal): string {
  return value.toFixed(4)
}

function dec(raw: string): Decimal {
  return new Decimal(raw)
}

function normalizeTracking(raw: string): TrackingMode {
  return raw === 'batch' || raw === 'serial' ? raw : 'none'
}

export function todayUtc(now = Math.floor(Date.now() / 1000)): string {
  return new Date(now * 1000).toISOString().slice(0, 10)
}

function shiftDate(date: string, days: number): string {
  const ms = Date.parse(`${date}T00:00:00.000Z`)
  return new Date(ms + days * 86_400_000).toISOString().slice(0, 10)
}

export function lotStatus(
  expiryDate: string | null,
  now = Math.floor(Date.now() / 1000)
): LotStatus {
  if (expiryDate === null) return 'ok'
  const today = todayUtc(now)
  if (expiryDate < today) return 'expired'
  if (expiryDate <= shiftDate(today, 30)) return 'expiring'
  return 'ok'
}

function readItemTracking(db: Db, itemId: string): LockedRow | undefined {
  return db
    .prepare(
      `SELECT i.id, i.sku, i.item_type, COALESCE(s.tracking, 'none') AS tracking
       FROM items i LEFT JOIN item_stock_settings s ON s.item_id = i.id
       WHERE i.id = ? AND i.deleted_at IS NULL`
    )
    .get(itemId) as LockedRow | undefined
}

function normalizeWeight(raw: string | null): string | null {
  return raw === null ? null : f4(dec(raw))
}

function readSettingsRow(db: Db, itemId: string): SettingsRow | undefined {
  return db
    .prepare(
      'SELECT tracking, preferred_supplier_id, weight_kg FROM item_stock_settings WHERE item_id = ?'
    )
    .get(itemId) as SettingsRow | undefined
}

function settingsShape(itemId: string, row: SettingsRow | undefined): ItemSettings {
  return {
    itemId,
    tracking: normalizeTracking(row?.tracking ?? 'none'),
    preferredSupplierId: row?.preferred_supplier_id ?? null,
    weightKg: normalizeWeight(row?.weight_kg ?? null),
  }
}

/** D4: settings for a live item; defaults to untracked with nulls. */
export function getItemSettings(itemId: string, db: Db = getDb()): ItemSettings {
  const item = readItemTracking(db, itemId)
  if (!item) throw new StockLotError('NOT_FOUND', `item_not_found: ${itemId}`)
  return settingsShape(itemId, readSettingsRow(db, itemId))
}

/** D4: upsert settings with the ordered checks and an audit before/after. */
export function setItemSettings(
  input: {
    itemId: string
    tracking: TrackingMode
    preferredSupplierId: string | null
    weightKg: string | null
  },
  db: Db = getDb()
): ItemSettings {
  const item = readItemTracking(db, input.itemId)
  if (!item) throw new StockLotError('NOT_FOUND', `item_not_found: ${input.itemId}`)
  if (item.item_type === 'service' && input.tracking !== 'none') {
    throw new StockLotError('TRACKING_NOT_STOCK', `tracking_not_stock: ${item.sku}`)
  }
  if (input.preferredSupplierId !== null) {
    const supplier = db
      .prepare('SELECT id FROM suppliers WHERE id = ? AND deleted_at IS NULL')
      .get(input.preferredSupplierId)
    if (!supplier) {
      throw new StockLotError('NOT_FOUND', `supplier_not_found: ${input.preferredSupplierId}`)
    }
  }
  const before = settingsShape(input.itemId, readSettingsRow(db, input.itemId))
  if (input.tracking !== before.tracking) {
    const levels = db
      .prepare('SELECT qty FROM stock_levels WHERE item_id = ?')
      .all(input.itemId) as Array<{ qty: string }>
    const total = levels.reduce((sum, row) => sum.add(dec(row.qty)), new Decimal(0))
    if (total.gt(0)) {
      throw new StockLotError('TRACKING_LOCKED', `tracking_locked: ${item.sku}`)
    }
  }
  const after: ItemSettings = {
    itemId: input.itemId,
    tracking: input.tracking,
    preferredSupplierId: input.preferredSupplierId,
    weightKg: normalizeWeight(input.weightKg),
  }
  const now = Math.floor(Date.now() / 1000)
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO item_stock_settings (item_id, tracking, preferred_supplier_id, weight_kg, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(item_id) DO UPDATE SET
         tracking = excluded.tracking,
         preferred_supplier_id = excluded.preferred_supplier_id,
         weight_kg = excluded.weight_kg,
         updated_at = excluded.updated_at`
    ).run(input.itemId, input.tracking, input.preferredSupplierId, after.weightKg, now)
    audit({
      entity: 'item_stock_settings',
      entityId: input.itemId,
      action: 'update',
      before,
      after,
    })
  })
  tx()
  return after
}

function hasLots(lots: readonly RawLot[] | null | undefined): lots is readonly RawLot[] {
  return lots !== undefined && lots !== null && lots.length > 0
}

function lotTotalQty(db: Db, lotId: string): Decimal {
  const rows = db.prepare('SELECT qty FROM stock_lot_levels WHERE lot_id = ?').all(lotId) as Array<{
    qty: string
  }>
  return rows.reduce((sum, row) => sum.add(dec(row.qty)), new Decimal(0))
}

function structuralChecks(
  raw: readonly RawLot[],
  tracking: TrackingMode,
  sku: string,
  qty: Decimal
): void {
  const seen = new Set<string>()
  for (const entry of raw) {
    if (seen.has(entry.lotNo)) {
      throw new StockLotError('LOTS_DUPLICATE', `lots_duplicate: ${entry.lotNo}`)
    }
    seen.add(entry.lotNo)
  }
  if (tracking === 'serial') {
    for (const entry of raw) {
      if (!dec(entry.qty).eq(1)) {
        throw new StockLotError('SERIAL_QTY', `serial_qty: ${sku}`)
      }
    }
  }
  const sum = raw.reduce((acc, entry) => acc.add(dec(entry.qty)), new Decimal(0))
  if (!sum.eq(qty)) {
    throw new StockLotError('LOTS_QTY_MISMATCH', `lots_qty_mismatch: ${sku}`)
  }
}

interface ResolvedLineContext {
  db: Db
  itemId: string
  tracking: TrackingMode
  sku: string
  qty: Decimal
  raw: readonly RawLot[]
}

function lineContext(input: ResolveLotsOptions): ResolvedLineContext | null {
  const db = input.db ?? getDb()
  const item = readItemTracking(db, input.itemId)
  if (!item) return null
  const tracking = normalizeTracking(item.tracking)
  const raw = input.lots ?? []
  if (item.item_type === 'service' || tracking === 'none') {
    if (hasLots(raw)) {
      throw new StockLotError('LOTS_NOT_TRACKED', `lots_not_tracked: ${item.sku}`)
    }
    return null
  }
  if (input.movesStock === false) {
    if (hasLots(raw)) {
      throw new StockLotError('LOTS_NOT_ALLOWED', `lots_not_allowed: ${item.sku}`)
    }
    return { db, itemId: input.itemId, tracking, sku: item.sku, qty: new Decimal(0), raw: [] }
  }
  return { db, itemId: input.itemId, tracking, sku: item.sku, qty: dec(input.qty), raw }
}

/**
 * D5 inbound resolution: structural checks, then date and serial-in-stock
 * checks per entry in input order. Returns null when the item is untracked
 * (or missing, so the movement writer raises its usual item error).
 */
export function resolveInboundLots(input: ResolveLotsOptions): ResolvedInboundLot[] | null {
  const ctx = lineContext(input)
  if (!ctx) return null
  if (input.movesStock === false) return []
  if (ctx.raw.length === 0) {
    throw new StockLotError('LOTS_REQUIRED', `lots_required: ${ctx.sku}`)
  }
  structuralChecks(ctx.raw, ctx.tracking, ctx.sku, ctx.qty)
  const entries: ResolvedInboundLot[] = []
  for (const entry of ctx.raw) {
    const existing = ctx.db
      .prepare('SELECT id, expiry_date, mfg_date FROM stock_lots WHERE item_id = ? AND lot_no = ?')
      .get(ctx.itemId, entry.lotNo) as
      | { id: string; expiry_date: string | null; mfg_date: string | null }
      | undefined
    if (existing) {
      const expiry = entry.expiryDate ?? null
      const mfg = entry.mfgDate ?? null
      if (expiry !== null && existing.expiry_date !== null && expiry !== existing.expiry_date) {
        throw new StockLotError('LOT_DATE_MISMATCH', `lot_date_mismatch: ${entry.lotNo}`)
      }
      if (mfg !== null && existing.mfg_date !== null && mfg !== existing.mfg_date) {
        throw new StockLotError('LOT_DATE_MISMATCH', `lot_date_mismatch: ${entry.lotNo}`)
      }
      if (ctx.tracking === 'serial' && lotTotalQty(ctx.db, existing.id).gt(0)) {
        throw new StockLotError('SERIAL_IN_STOCK', `serial_in_stock: ${entry.lotNo}`)
      }
    }
    entries.push({
      lotNo: entry.lotNo,
      qty: f4(dec(entry.qty)),
      expiryDate: entry.expiryDate ?? null,
      mfgDate: entry.mfgDate ?? null,
    })
  }
  return entries
}

/**
 * D5 outbound resolution: explicit entries validate existence then
 * availability (both in input order); a batch line without entries uses
 * FEFO. Returns null when the item is untracked (or missing).
 */
export function resolveOutboundLots(input: ResolveLotsOptions): ResolvedOutboundLot[] | null {
  const ctx = lineContext(input)
  if (!ctx) return null
  if (input.movesStock === false) return []
  if (ctx.raw.length === 0) {
    if (ctx.tracking === 'serial') {
      throw new StockLotError('SERIALS_REQUIRED', `serials_required: ${ctx.sku}`)
    }
    const fefo = fefoAllocations(ctx.db, ctx.itemId, input.warehouseId, ctx.qty)
    return fefo.allocations.map((row) => ({
      lotId: row.lotId,
      lotNo: row.lotNo,
      qty: row.qty,
    }))
  }
  structuralChecks(ctx.raw, ctx.tracking, ctx.sku, ctx.qty)
  const pass1: Array<{ lotId: string; lotNo: string; qty: Decimal }> = []
  for (const entry of ctx.raw) {
    const lot = ctx.db
      .prepare('SELECT id FROM stock_lots WHERE item_id = ? AND lot_no = ?')
      .get(ctx.itemId, entry.lotNo) as { id: string } | undefined
    if (!lot) throw new StockLotError('LOT_NOT_FOUND', `lot_not_found: ${entry.lotNo}`)
    pass1.push({ lotId: lot.id, lotNo: entry.lotNo, qty: dec(entry.qty) })
  }
  for (const entry of pass1) {
    const level = ctx.db
      .prepare('SELECT qty FROM stock_lot_levels WHERE lot_id = ? AND warehouse_id = ?')
      .get(entry.lotId, input.warehouseId) as { qty: string } | undefined
    const available = level ? dec(level.qty) : new Decimal(0)
    if (entry.qty.gt(available)) {
      throw new StockLotError('LOT_INSUFFICIENT', `lot_insufficient: ${entry.lotNo}`)
    }
  }
  return pass1.map((entry) => ({
    lotId: entry.lotId,
    lotNo: entry.lotNo,
    qty: f4(entry.qty),
  }))
}

/** D5 FEFO query (read-only): expiry ascending, NULL last, then lot_no. */
export function fefoAllocations(
  db: Db,
  itemId: string,
  warehouseId: string,
  qty: Decimal
): { allocations: LotAllocationSuggestion[]; shortQty: string } {
  const rows = db
    .prepare(
      `SELECT l.id, l.lot_no, l.expiry_date, v.qty
       FROM stock_lots l JOIN stock_lot_levels v ON v.lot_id = l.id
       WHERE l.item_id = ? AND v.warehouse_id = ?
       ORDER BY (l.expiry_date IS NULL), l.expiry_date ASC, l.lot_no ASC, l.created_at ASC, l.id ASC`
    )
    .all(itemId, warehouseId) as Array<{
    id: string
    lot_no: string
    expiry_date: string | null
    qty: string
  }>
  let remaining = qty
  const allocations: LotAllocationSuggestion[] = []
  for (const row of rows) {
    if (remaining.lte(0)) break
    const levelQty = dec(row.qty)
    if (levelQty.lte(0)) continue
    const take = levelQty.lt(remaining) ? levelQty : remaining
    allocations.push({
      lotId: row.id,
      lotNo: row.lot_no,
      expiryDate: row.expiry_date ?? null,
      qty: f4(take),
    })
    remaining = remaining.minus(take)
  }
  const short = remaining.isNegative() ? new Decimal(0) : remaining
  return { allocations, shortQty: f4(short) }
}

/** D5 inbound apply: runs inside the movement writer's transaction. */
export function applyInboundLots(
  db: Db,
  input: {
    movementId: string
    itemId: string
    warehouseId: string
    entries: readonly ResolvedInboundLot[]
    now?: number | undefined
  }
): void {
  const now = input.now ?? Math.floor(Date.now() / 1000)
  for (const entry of input.entries) {
    const existing = db
      .prepare('SELECT id, expiry_date, mfg_date FROM stock_lots WHERE item_id = ? AND lot_no = ?')
      .get(input.itemId, entry.lotNo) as
      | { id: string; expiry_date: string | null; mfg_date: string | null }
      | undefined
    let lotId: string
    if (!existing) {
      lotId = nanoid()
      db.prepare(
        'INSERT INTO stock_lots (id, item_id, lot_no, expiry_date, mfg_date, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(lotId, input.itemId, entry.lotNo, entry.expiryDate, entry.mfgDate, now)
    } else {
      lotId = existing.id
      if (
        (existing.expiry_date === null && entry.expiryDate !== null) ||
        (existing.mfg_date === null && entry.mfgDate !== null)
      ) {
        db.prepare(
          'UPDATE stock_lots SET expiry_date = COALESCE(expiry_date, ?), mfg_date = COALESCE(mfg_date, ?) WHERE id = ?'
        ).run(entry.expiryDate, entry.mfgDate, lotId)
      }
    }
    const level = db
      .prepare('SELECT qty FROM stock_lot_levels WHERE lot_id = ? AND warehouse_id = ?')
      .get(lotId, input.warehouseId) as { qty: string } | undefined
    const current = level ? dec(level.qty) : new Decimal(0)
    const entryQty = dec(entry.qty)
    db.prepare(
      `INSERT INTO stock_lot_levels (lot_id, warehouse_id, qty) VALUES (?, ?, ?)
       ON CONFLICT(lot_id, warehouse_id) DO UPDATE SET qty = excluded.qty`
    ).run(lotId, input.warehouseId, f4(current.add(entryQty)))
    db.prepare('INSERT INTO stock_movement_lots (movement_id, lot_id, qty) VALUES (?, ?, ?)').run(
      input.movementId,
      lotId,
      f4(entryQty)
    )
  }
}

/** D5 outbound apply: subtracts levels (rows stay at 0) and records movement lots. */
export function applyOutboundLots(
  db: Db,
  input: {
    movementId: string
    warehouseId: string
    entries: readonly ResolvedOutboundLot[]
  }
): void {
  for (const entry of input.entries) {
    const level = db
      .prepare('SELECT qty FROM stock_lot_levels WHERE lot_id = ? AND warehouse_id = ?')
      .get(entry.lotId, input.warehouseId) as { qty: string } | undefined
    const current = level ? dec(level.qty) : new Decimal(0)
    const qty = dec(entry.qty)
    if (qty.gt(current)) {
      throw new StockLotError('LOT_INSUFFICIENT', `lot_insufficient: ${entry.lotNo}`)
    }
    db.prepare('UPDATE stock_lot_levels SET qty = ? WHERE lot_id = ? AND warehouse_id = ?').run(
      f4(current.minus(qty)),
      entry.lotId,
      input.warehouseId
    )
    db.prepare('INSERT INTO stock_movement_lots (movement_id, lot_id, qty) VALUES (?, ?, ?)').run(
      input.movementId,
      entry.lotId,
      f4(qty)
    )
  }
}

/**
 * D5 reversal helper: copies the original movement's lot rows onto the
 * reversing movement (whose direction/warehouse come from its own
 * stock_movements row) and adjusts lot levels in that direction. Taking
 * stock out validates availability first.
 */
export function reverseMovementLots(
  db: Db,
  originalMovementId: string,
  reversingMovementId: string
): void {
  const reversing = db
    .prepare('SELECT warehouse_id, qty_in, qty_out FROM stock_movements WHERE id = ?')
    .get(reversingMovementId) as
    | { warehouse_id: string; qty_in: string; qty_out: string }
    | undefined
  if (!reversing) {
    throw new StockLotError('NOT_FOUND', `movement_not_found: ${reversingMovementId}`)
  }
  const rows = db
    .prepare(
      `SELECT ml.lot_id, l.lot_no, ml.qty
       FROM stock_movement_lots ml JOIN stock_lots l ON l.id = ml.lot_id
       WHERE ml.movement_id = ? ORDER BY ml.rowid ASC`
    )
    .all(originalMovementId) as Array<{ lot_id: string; lot_no: string; qty: string }>
  if (rows.length === 0) return
  const inbound = dec(reversing.qty_in).gt(0)
  if (inbound) {
    for (const row of rows) {
      const level = db
        .prepare('SELECT qty FROM stock_lot_levels WHERE lot_id = ? AND warehouse_id = ?')
        .get(row.lot_id, reversing.warehouse_id) as { qty: string } | undefined
      const qty = (level ? dec(level.qty) : new Decimal(0)).add(dec(row.qty))
      db.prepare(
        `INSERT INTO stock_lot_levels (lot_id, warehouse_id, qty) VALUES (?, ?, ?)
         ON CONFLICT(lot_id, warehouse_id) DO UPDATE SET qty = excluded.qty`
      ).run(row.lot_id, reversing.warehouse_id, f4(qty))
      db.prepare('INSERT INTO stock_movement_lots (movement_id, lot_id, qty) VALUES (?, ?, ?)').run(
        reversingMovementId,
        row.lot_id,
        f4(dec(row.qty))
      )
    }
    return
  }
  for (const row of rows) {
    const level = db
      .prepare('SELECT qty FROM stock_lot_levels WHERE lot_id = ? AND warehouse_id = ?')
      .get(row.lot_id, reversing.warehouse_id) as { qty: string } | undefined
    const available = level ? dec(level.qty) : new Decimal(0)
    if (dec(row.qty).gt(available)) {
      throw new StockLotError('LOT_INSUFFICIENT', `lot_insufficient: ${row.lot_no}`)
    }
  }
  for (const row of rows) {
    const level = db
      .prepare('SELECT qty FROM stock_lot_levels WHERE lot_id = ? AND warehouse_id = ?')
      .get(row.lot_id, reversing.warehouse_id) as { qty: string } | undefined
    const available = level ? dec(level.qty) : new Decimal(0)
    db.prepare('UPDATE stock_lot_levels SET qty = ? WHERE lot_id = ? AND warehouse_id = ?').run(
      f4(available.minus(dec(row.qty))),
      row.lot_id,
      reversing.warehouse_id
    )
    db.prepare('INSERT INTO stock_movement_lots (movement_id, lot_id, qty) VALUES (?, ?, ?)').run(
      reversingMovementId,
      row.lot_id,
      f4(dec(row.qty))
    )
  }
}

function lotRowFromDb(row: LotDbRow, now: number, qty: string): LotRow {
  return {
    id: row.id,
    itemId: row.item_id,
    sku: row.sku,
    itemName: row.item_name,
    lotNo: row.lot_no,
    expiryDate: row.expiry_date,
    mfgDate: row.mfg_date,
    qty,
    status: lotStatus(row.expiry_date, now),
  }
}

/** `lots:list` (D2/D9): expiry ascending with NULL last, then sku, then lotNo. */
export function listLots(
  input: ListLotsInput,
  db: Db = getDb(),
  now = Math.floor(Date.now() / 1000)
): LotRow[] {
  const where: string[] = []
  const params: unknown[] = []
  if (input.itemId !== undefined) {
    where.push('l.item_id = ?')
    params.push(input.itemId)
  }
  const sql = `SELECT l.id, l.item_id, i.sku, i.name AS item_name, l.lot_no, l.expiry_date, l.mfg_date
    FROM stock_lots l JOIN items i ON i.id = l.item_id
    ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY (l.expiry_date IS NULL), l.expiry_date ASC, i.sku ASC, l.lot_no ASC`
  const rows = db.prepare(sql).all(...params) as LotDbRow[]
  const today = todayUtc(now)
  const cutoff =
    input.expiringWithinDays !== undefined ? shiftDate(today, input.expiringWithinDays) : null
  const out: LotRow[] = []
  for (const row of rows) {
    let qty: Decimal
    if (input.warehouseId !== undefined) {
      const level = db
        .prepare('SELECT qty FROM stock_lot_levels WHERE lot_id = ? AND warehouse_id = ?')
        .get(row.id, input.warehouseId) as { qty: string } | undefined
      if (!level) continue
      qty = dec(level.qty)
    } else {
      const levels = db
        .prepare('SELECT qty FROM stock_lot_levels WHERE lot_id = ?')
        .all(row.id) as Array<{ qty: string }>
      qty = levels.reduce((sum, level) => sum.add(dec(level.qty)), new Decimal(0))
    }
    if (input.includeEmpty !== true && qty.lte(0)) continue
    if (cutoff !== null) {
      if (row.expiry_date === null || row.expiry_date > cutoff) continue
    }
    out.push(lotRowFromDb(row, now, f4(qty)))
  }
  return out
}

/** `lots:get`: one lot with every per-warehouse level ordered by warehouse code. */
export function getLot(
  id: string,
  db: Db = getDb(),
  now = Math.floor(Date.now() / 1000)
): LotDetail {
  const row = db
    .prepare(
      `SELECT l.id, l.item_id, i.sku, i.name AS item_name, l.lot_no, l.expiry_date, l.mfg_date
       FROM stock_lots l JOIN items i ON i.id = l.item_id WHERE l.id = ?`
    )
    .get(id) as LotDbRow | undefined
  if (!row) throw new StockLotError('NOT_FOUND', `lot_not_found: ${id}`)
  const levelRows = db
    .prepare(
      `SELECT v.warehouse_id, w.code, w.name, v.qty
       FROM stock_lot_levels v JOIN warehouses w ON w.id = v.warehouse_id
       WHERE v.lot_id = ? ORDER BY w.code ASC`
    )
    .all(id) as Array<{
    warehouse_id: string
    code: string
    name: string
    qty: string
  }>
  const total = levelRows.reduce((sum, level) => sum.add(dec(level.qty)), new Decimal(0))
  return {
    ...lotRowFromDb(row, now, f4(total)),
    levels: levelRows.map((level) => ({
      warehouseId: level.warehouse_id,
      warehouseCode: level.code,
      warehouseName: level.name,
      qty: f4(dec(level.qty)),
    })),
  }
}

/** `lots:suggest` (D5/D9): read-only FEFO allocation for an outbound qty. */
export function suggestLots(
  input: SuggestLotsInput,
  db: Db = getDb()
): { allocations: LotAllocationSuggestion[]; shortQty: string } {
  const item = readItemTracking(db, input.itemId)
  if (!item) throw new StockLotError('NOT_FOUND', `item_not_found: ${input.itemId}`)
  const tracking = normalizeTracking(item.tracking)
  if (item.item_type === 'service' || tracking === 'none') {
    throw new StockLotError('LOTS_NOT_TRACKED', `lots_not_tracked: ${item.sku}`)
  }
  const requested = dec(input.qty)
  if (tracking === 'serial' && !requested.isInteger()) {
    throw new StockLotError('SERIAL_QTY', `serial_qty: ${item.sku}`)
  }
  return fefoAllocations(db, input.itemId, input.warehouseId, requested)
}

interface TraceDocument {
  documentNumber: string | null
  partyType: TracePartyType | null
  partyId: string | null
  partyName: string | null
}

const NO_TRACE_DOCUMENT: TraceDocument = {
  documentNumber: null,
  partyType: null,
  partyId: null,
  partyName: null,
}

interface TracePartyDbRow {
  doc: string | null
  party_id: string | null
  party_name: string | null
}

function tracePartyRef(
  db: Db,
  sql: string,
  refId: string,
  partyType: TracePartyType
): TraceDocument {
  const row = db.prepare(sql).get(refId) as TracePartyDbRow | undefined
  if (!row) return { ...NO_TRACE_DOCUMENT }
  if (row.party_id === null) {
    return {
      documentNumber: row.doc,
      partyType: null,
      partyId: null,
      partyName: null,
    }
  }
  return {
    documentNumber: row.doc,
    partyType,
    partyId: row.party_id,
    partyName: row.party_name,
  }
}

function traceDocRef(db: Db, sql: string, refId: string): TraceDocument {
  const row = db.prepare(sql).get(refId) as { doc: string | null } | undefined
  return {
    documentNumber: row ? row.doc : null,
    partyType: null,
    partyId: null,
    partyName: null,
  }
}

function resolveTraceRef(db: Db, refType: string | null, refId: string | null): TraceDocument {
  if (refType === null || refId === null) return { ...NO_TRACE_DOCUMENT }
  const base = refType.endsWith('_void') ? refType.slice(0, -5) : refType
  switch (base) {
    case 'sales_invoice':
      return tracePartyRef(
        db,
        `SELECT si.document_number AS doc, si.customer_id AS party_id, c.name AS party_name
         FROM sales_invoices si LEFT JOIN customers c ON c.id = si.customer_id
         WHERE si.id = ?`,
        refId,
        'customer'
      )
    case 'delivery_order':
      return tracePartyRef(
        db,
        `SELECT d.document_number AS doc, d.customer_id AS party_id, c.name AS party_name
         FROM delivery_orders d LEFT JOIN customers c ON c.id = d.customer_id
         WHERE d.id = ?`,
        refId,
        'customer'
      )
    case 'sales_credit_note':
      return tracePartyRef(
        db,
        `SELECT n.document_number AS doc, n.customer_id AS party_id, c.name AS party_name
         FROM sales_credit_notes n LEFT JOIN customers c ON c.id = n.customer_id
         WHERE n.id = ?`,
        refId,
        'customer'
      )
    case 'vendor_bill':
      return tracePartyRef(
        db,
        `SELECT b.document_number AS doc, b.supplier_id AS party_id, s.name AS party_name
         FROM vendor_bills b LEFT JOIN suppliers s ON s.id = b.supplier_id
         WHERE b.id = ?`,
        refId,
        'supplier'
      )
    case 'goods_receipt':
      return tracePartyRef(
        db,
        `SELECT gr.document_number AS doc, po.supplier_id AS party_id, s.name AS party_name
         FROM goods_receipts gr LEFT JOIN purchase_orders po ON po.id = gr.purchase_order_id
         LEFT JOIN suppliers s ON s.id = po.supplier_id
         WHERE gr.id = ?`,
        refId,
        'supplier'
      )
    case 'purchase_debit_note':
      return tracePartyRef(
        db,
        `SELECT n.document_number AS doc, n.supplier_id AS party_id, s.name AS party_name
         FROM purchase_debit_notes n LEFT JOIN suppliers s ON s.id = n.supplier_id
         WHERE n.id = ?`,
        refId,
        'supplier'
      )
    case 'stock_adjustment':
      return traceDocRef(
        db,
        'SELECT document_number AS doc FROM stock_adjustments WHERE id = ?',
        refId
      )
    case 'stock_transfer':
      return traceDocRef(
        db,
        'SELECT document_number AS doc FROM stock_transfers WHERE id = ?',
        refId
      )
    case 'project_cost':
      return tracePartyRef(
        db,
        `SELECT p.code AS doc, p.customer_id AS party_id, c.name AS party_name
         FROM project_costs pc JOIN projects p ON p.id = pc.project_id
         LEFT JOIN customers c ON c.id = p.customer_id
         WHERE pc.id = ?`,
        refId,
        'customer'
      )
    case 'work_order':
      return traceDocRef(db, 'SELECT document_number AS doc FROM work_orders WHERE id = ?', refId)
    default:
      return { ...NO_TRACE_DOCUMENT }
  }
}

interface TraceMovementDbRow {
  ts_utc: number
  ref_type: string | null
  ref_id: string | null
  warehouse_id: string
  warehouse_code: string
  qty_in: string
  lot_qty: string
}

/** `lots:trace` (D8): the lot plus one row per movement lot, enforced order. */
export function traceLot(
  lotId: string,
  db: Db = getDb(),
  now = Math.floor(Date.now() / 1000)
): LotTrace {
  const lot = getLot(lotId, db, now)
  const rows = db
    .prepare(
      `SELECT m.ts_utc, m.ref_type, m.ref_id, m.warehouse_id, w.code AS warehouse_code,
              m.qty_in, ml.qty AS lot_qty
       FROM stock_movement_lots ml
       JOIN stock_movements m ON m.id = ml.movement_id
       JOIN warehouses w ON w.id = m.warehouse_id
       WHERE ml.lot_id = ?
       ORDER BY m.ts_utc ASC, m.rowid ASC`
    )
    .all(lotId) as TraceMovementDbRow[]
  const movements = rows.map((row): TraceRow => {
    const doc = resolveTraceRef(db, row.ref_type, row.ref_id)
    const inbound = dec(row.qty_in).gt(0)
    return {
      tsUtc: row.ts_utc,
      refType: row.ref_type,
      refId: row.ref_id,
      documentNumber: doc.documentNumber,
      partyType: doc.partyType,
      partyId: doc.partyId,
      partyName: doc.partyName,
      warehouseId: row.warehouse_id,
      warehouseCode: row.warehouse_code,
      qtyIn: inbound ? row.lot_qty : '0.0000',
      qtyOut: inbound ? '0.0000' : row.lot_qty,
    }
  })
  return { lot, movements }
}
