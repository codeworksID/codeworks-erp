/**
 * Landed costs (D10): draft previews by qty/value/weight, posting into
 * inventory average cost and the GL, and the exact void reversal.
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import {
  AccountInactiveError,
  AccountNotFoundError,
  assertPeriodOpen,
  requireSystemAccount,
  reverseSystemEntries,
  SYSTEM_ACCOUNT_CODES,
  systemEntryTsUtc,
} from '../accounting/service'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { toBase, toDecimal } from '../fx/rates'
import { baseCurrency } from '../region/service'
import { postBaseJournal } from '../sales/gl'

type Db = ReturnType<typeof getDb>

export type LandedCostMethod = 'qty' | 'value' | 'weight'
export type LandedCostTargetType = 'goods_receipt' | 'vendor_bill'
export type LandedCostStatus = 'draft' | 'posted' | 'void'

export type LandedCostChargeInput =
  | { vendorBillLineId: string }
  | { description: string; amount: string; accountCode: string }

export interface LandedCostInput {
  issuedAtUtc: number
  method: LandedCostMethod
  targetType: LandedCostTargetType
  targetId: string
  charges: LandedCostChargeInput[]
  note?: string | null | undefined
}

export interface LandedCostUpdateInput extends LandedCostInput {
  id: string
}

export interface LandedCostCharge {
  id: string
  vendorBillLineId: string | null
  description: string
  amount: string
  accountCode: string
}

export interface LandedCostLine {
  id: string
  itemId: string
  sku: string
  itemName: string
  warehouseId: string
  qty: string
  lineValue: string
  weight: string
  allocated: string
  capitalized: string | null
  expensed: string | null
  avgBefore: string | null
  avgAfter: string | null
}

export interface LandedCost {
  id: string
  status: LandedCostStatus
  issuedAtUtc: number
  method: LandedCostMethod
  targetType: LandedCostTargetType
  targetId: string
  targetNumber: string | null
  total: string
  note: string | null
  postedAtUtc: number | null
  voidedAtUtc: number | null
  createdByUserId: string | null
  createdAt: number
  updatedAt: number
  charges: LandedCostCharge[]
  lines: LandedCostLine[]
}

class LandedCostError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'LandedCostError'
  }
}

interface HeaderRow {
  id: string
  status: LandedCostStatus
  issued_at_utc: number
  method: LandedCostMethod
  target_type: LandedCostTargetType
  target_id: string
  total: string
  note: string | null
  posted_at_utc: number | null
  voided_at_utc: number | null
  created_by_user_id: string | null
  created_at: number
  updated_at: number
}

interface ChargeRow {
  id: string
  vendor_bill_line_id: string | null
  description: string
  amount: string
  account_code: string
}

interface LineRow {
  id: string
  item_id: string
  sku: string
  item_name: string
  warehouse_id: string
  qty: string
  line_value: string
  weight: string
  allocated: string
  capitalized: string | null
  expensed: string | null
  avg_before: string | null
  avg_after: string | null
  movement_count_at_post: number | null
  sort_order: number
}

interface ResolvedTargetLine {
  sourceLineId: string
  itemId: string
  sku: string
  itemName: string
  warehouseId: string
  qty: string
  unitCost: string
  lineValue: string
  weight: string
}

interface ResolvedTarget {
  targetNumber: string | null
  lines: ResolvedTargetLine[]
}

interface ResolvedCharge {
  vendorBillLineId: string | null
  description: string
  amount: string
  accountCode: string
}

interface ResolvedLine extends ResolvedTargetLine {
  id: string
  allocated: string
}

function nowUtc(): number {
  return Math.floor(Date.now() / 1000)
}

function f4(value: Decimal): string {
  return value.toFixed(4)
}

function round4(value: Decimal): Decimal {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
}

function dec(raw: string): Decimal {
  return toDecimal(raw)
}

function docNumber(value: string | null): string {
  return value === null ? 'null' : value
}

function notFoundLanding(message: string): never {
  throw new LandedCostError('NOT_FOUND', message)
}

function isDraftStatus(status: string): boolean {
  return status === 'draft'
}

function targetLine(
  sourceLineId: string,
  itemId: string,
  sku: string,
  itemName: string,
  warehouseId: string,
  qtyRaw: string,
  unitCostRaw: string,
  weightKgRaw: string | null
): ResolvedTargetLine {
  const qtyDec = dec(qtyRaw)
  const unitCostDec = dec(unitCostRaw)
  const weightKgDec = dec(weightKgRaw ?? '0')
  return {
    sourceLineId,
    itemId,
    sku,
    itemName,
    warehouseId,
    qty: f4(qtyDec),
    unitCost: f4(unitCostDec),
    lineValue: f4(qtyDec.mul(unitCostDec)),
    weight: f4(qtyDec.mul(weightKgDec)),
  }
}

function resolveTarget(db: Db, targetType: LandedCostTargetType, targetId: string): ResolvedTarget {
  if (targetType === 'goods_receipt') {
    const receipt = db
      .prepare(
        'SELECT id, document_number, status, warehouse_id FROM goods_receipts WHERE id = ? AND deleted_at IS NULL'
      )
      .get(targetId) as
      | { id: string; document_number: string | null; status: string; warehouse_id: string }
      | undefined
    if (!receipt) notFoundLanding(`goods_receipt_not_found: ${targetId}`)
    if (receipt.status !== 'received' && receipt.status !== 'billed') {
      throw new LandedCostError(
        'LANDED_COST_TARGET_NOT_RECEIVED',
        `landed_cost_target_not_received: ${docNumber(receipt.document_number)}`
      )
    }
    const rows = db
      .prepare(
        `SELECT l.id, l.item_id, l.qty, l.unit_cost, i.sku, i.name AS item_name,
                s.weight_kg AS weight_kg
         FROM goods_receipt_lines l
         JOIN items i ON i.id = l.item_id
         LEFT JOIN item_stock_settings s ON s.item_id = i.id
         WHERE l.goods_receipt_id = ?
         ORDER BY l.sort_order ASC, l.rowid ASC`
      )
      .all(targetId) as Array<{
      id: string
      item_id: string
      qty: string
      unit_cost: string
      sku: string
      item_name: string
      weight_kg: string | null
    }>
    return {
      targetNumber: receipt.document_number,
      lines: rows.map((r) =>
        targetLine(
          r.id,
          r.item_id,
          r.sku,
          r.item_name,
          receipt.warehouse_id,
          r.qty,
          r.unit_cost,
          r.weight_kg
        )
      ),
    }
  }

  const bill = db
    .prepare(
      'SELECT id, document_number, status, goods_receipt_id FROM vendor_bills WHERE id = ? AND deleted_at IS NULL'
    )
    .get(targetId) as
    | {
        id: string
        document_number: string | null
        status: string
        goods_receipt_id: string | null
      }
    | undefined
  if (!bill) notFoundLanding(`vendor_bill_not_found: ${targetId}`)
  const rows = db
    .prepare(
      `SELECT l.id, l.item_id, l.qty, i.sku, i.name AS item_name, i.item_type,
              s.weight_kg AS weight_kg
       FROM vendor_bill_lines l
       JOIN items i ON i.id = l.item_id
       LEFT JOIN item_stock_settings s ON s.item_id = i.id
       WHERE l.vendor_bill_id = ?
       ORDER BY l.rowid ASC`
    )
    .all(targetId) as Array<{
    id: string
    item_id: string
    qty: string
    sku: string
    item_name: string
    item_type: string
    weight_kg: string | null
  }>
  const stockRows = rows.filter((r) => r.item_type !== 'service')
  if (
    (bill.status !== 'posted' && bill.status !== 'paid') ||
    bill.goods_receipt_id !== null ||
    stockRows.length === 0
  ) {
    throw new LandedCostError(
      'LANDED_COST_TARGET_NOT_RECEIVED',
      `landed_cost_target_not_received: ${docNumber(bill.document_number)}`
    )
  }
  const movements = db
    .prepare(
      `SELECT item_id, warehouse_id, unit_cost
       FROM stock_movements
       WHERE ref_type = 'vendor_bill' AND ref_id = ?
       ORDER BY rowid ASC`
    )
    .all(targetId) as Array<{ item_id: string; warehouse_id: string; unit_cost: string }>
  const usedByItem = new Map<string, number>()
  return {
    targetNumber: bill.document_number,
    lines: stockRows.map((r) => {
      const idx = usedByItem.get(r.item_id) ?? 0
      const movement = movements.filter((m) => m.item_id === r.item_id)[idx]
      usedByItem.set(r.item_id, idx + 1)
      if (!movement) {
        throw new LandedCostError(
          'LANDED_COST_TARGET_NOT_RECEIVED',
          `landed_cost_target_not_received: ${docNumber(bill.document_number)}`
        )
      }
      return targetLine(
        r.id,
        r.item_id,
        r.sku,
        r.item_name,
        movement.warehouse_id,
        r.qty,
        movement.unit_cost,
        r.weight_kg
      )
    }),
  }
}

function validateManualAccount(db: Db, accountCode: string): void {
  const row = db
    .prepare('SELECT id, is_active FROM chart_of_accounts WHERE code = ?')
    .get(accountCode) as { id: string; is_active: number } | undefined
  if (!row) throw new AccountNotFoundError(accountCode)
  if (row.is_active !== 1) throw new AccountInactiveError(row.id)
}

function resolveCharges(
  db: Db,
  charges: readonly LandedCostChargeInput[],
  excludeLandedCostId: string | null
): ResolvedCharge[] {
  const out: ResolvedCharge[] = []
  for (const charge of charges) {
    if ('vendorBillLineId' in charge) {
      const lineId = charge.vendorBillLineId
      const row = db
        .prepare(
          `SELECT l.id, l.line_total,
                  b.id AS bill_id, b.document_number AS bill_number, b.status AS bill_status,
                  b.fx_rate_locked,
                  i.sku, i.name AS item_name, i.item_type,
                  c.code AS expense_code
           FROM vendor_bill_lines l
           JOIN vendor_bills b ON b.id = l.vendor_bill_id
           JOIN items i ON i.id = l.item_id
           LEFT JOIN chart_of_accounts c ON c.id = i.expense_account_id
           WHERE l.id = ?`
        )
        .get(lineId) as
        | {
            id: string
            line_total: string
            bill_id: string
            bill_number: string | null
            bill_status: string
            fx_rate_locked: string
            sku: string
            item_name: string
            item_type: string
            expense_code: string | null
          }
        | undefined
      if (!row) notFoundLanding(`bill_line_not_found: ${lineId}`)
      if (row.bill_status !== 'posted' && row.bill_status !== 'paid') {
        throw new LandedCostError(
          'LANDED_COST_BILL_NOT_POSTED',
          `landed_cost_bill_not_posted: ${docNumber(row.bill_number)}`
        )
      }
      if (row.item_type !== 'service') {
        throw new LandedCostError('LANDED_COST_NOT_SERVICE', `landed_cost_not_service: ${row.sku}`)
      }
      const used =
        excludeLandedCostId === null
          ? db
              .prepare(
                `SELECT 1 FROM landed_cost_charges cc
                 JOIN landed_costs h ON h.id = cc.landed_cost_id
                 WHERE cc.vendor_bill_line_id = ? AND h.status != 'void'
                 LIMIT 1`
              )
              .get(lineId)
          : db
              .prepare(
                `SELECT 1 FROM landed_cost_charges cc
                 JOIN landed_costs h ON h.id = cc.landed_cost_id
                 WHERE cc.vendor_bill_line_id = ? AND h.status != 'void' AND h.id != ?
                 LIMIT 1`
              )
              .get(lineId, excludeLandedCostId)
      if (used) {
        throw new LandedCostError('LANDED_COST_CHARGE_USED', `landed_cost_charge_used: ${lineId}`)
      }
      const amount = f4(toBase(row.line_total, row.fx_rate_locked))
      out.push({
        vendorBillLineId: lineId,
        description: row.item_name,
        amount,
        accountCode: row.expense_code ?? '5900',
      })
    } else {
      validateManualAccount(db, charge.accountCode)
      out.push({
        vendorBillLineId: null,
        description: charge.description,
        amount: f4(dec(charge.amount)),
        accountCode: charge.accountCode,
      })
    }
  }
  return out
}

function allocate(
  lines: Array<{ qty: string; lineValue: string; weight: string }>,
  method: LandedCostMethod,
  total: Decimal
): string[] {
  const bases = lines.map((line) =>
    dec(method === 'qty' ? line.qty : method === 'value' ? line.lineValue : line.weight)
  )
  const totalBasis = bases.reduce((sum, basis) => sum.plus(basis), new Decimal(0))
  if (totalBasis.isZero()) {
    throw new LandedCostError('LANDED_COST_NO_BASIS', `landed_cost_no_basis: ${method}`)
  }
  const allocated: string[] = []
  let allocatedSum = new Decimal(0)
  for (let i = 0; i < lines.length; i += 1) {
    if (i === lines.length - 1) {
      const last = total.minus(allocatedSum)
      allocated.push(f4(last))
    } else {
      const share = round4(total.mul(bases[i] as Decimal).div(totalBasis))
      const shareText = f4(share)
      allocated.push(shareText)
      allocatedSum = allocatedSum.plus(shareText)
    }
  }
  return allocated
}

function resolvedLinesForWrite(
  targetLines: ResolvedTargetLine[],
  allocated: string[]
): ResolvedLine[] {
  return targetLines.map((line, i) => ({
    ...line,
    id: nanoid(),
    allocated: allocated[i] as string,
  }))
}

function readHeader(db: Db, id: string): HeaderRow | undefined {
  return db.prepare('SELECT * FROM landed_costs WHERE id = ?').get(id) as HeaderRow | undefined
}

function readCharges(db: Db, id: string): ChargeRow[] {
  return db
    .prepare(
      `SELECT id, vendor_bill_line_id, description, amount, account_code
       FROM landed_cost_charges
       WHERE landed_cost_id = ?
       ORDER BY sort_order ASC, rowid ASC`
    )
    .all(id) as ChargeRow[]
}

function readLines(db: Db, id: string): LineRow[] {
  return db
    .prepare(
      `SELECT l.id, l.item_id, i.sku, i.name AS item_name, l.warehouse_id,
              l.qty, l.line_value, l.weight, l.allocated, l.capitalized, l.expensed,
              l.avg_before, l.avg_after, l.movement_count_at_post, l.sort_order
       FROM landed_cost_lines l
       JOIN items i ON i.id = l.item_id
       WHERE l.landed_cost_id = ?
       ORDER BY l.sort_order ASC, l.rowid ASC`
    )
    .all(id) as LineRow[]
}

function shapeLandedCost(
  db: Db,
  header: HeaderRow,
  targetNumber: string | null | undefined,
  charges: ChargeRow[],
  lines: LineRow[]
): LandedCost {
  const resolvedTargetNumber =
    targetNumber !== undefined
      ? targetNumber
      : header.target_type === 'goods_receipt'
        ? ((
            db
              .prepare('SELECT document_number FROM goods_receipts WHERE id = ?')
              .get(header.target_id) as { document_number: string | null } | undefined
          )?.document_number ?? null)
        : ((
            db
              .prepare('SELECT document_number FROM vendor_bills WHERE id = ?')
              .get(header.target_id) as { document_number: string | null } | undefined
          )?.document_number ?? null)
  return {
    id: header.id,
    status: header.status,
    issuedAtUtc: header.issued_at_utc,
    method: header.method,
    targetType: header.target_type,
    targetId: header.target_id,
    targetNumber: resolvedTargetNumber,
    total: header.total,
    note: header.note,
    postedAtUtc: header.posted_at_utc,
    voidedAtUtc: header.voided_at_utc,
    createdByUserId: header.created_by_user_id,
    createdAt: header.created_at,
    updatedAt: header.updated_at,
    charges: charges.map((c) => ({
      id: c.id,
      vendorBillLineId: c.vendor_bill_line_id,
      description: c.description,
      amount: c.amount,
      accountCode: c.account_code,
    })),
    lines: lines.map((l) => ({
      id: l.id,
      itemId: l.item_id,
      sku: l.sku,
      itemName: l.item_name,
      warehouseId: l.warehouse_id,
      qty: l.qty,
      lineValue: l.line_value,
      weight: l.weight,
      allocated: l.allocated,
      capitalized: l.capitalized,
      expensed: l.expensed,
      avgBefore: l.avg_before,
      avgAfter: l.avg_after,
    })),
  }
}

function getLandedCostWith(db: Db, id: string): LandedCost {
  const header = readHeader(db, id)
  if (!header) notFoundLanding(`landed_cost_not_found: ${id}`)
  return shapeLandedCost(db, header, undefined, readCharges(db, id), readLines(db, id))
}

export function listLandedCosts(status?: LandedCostStatus): LandedCost[] {
  const db = getDb()
  const rows = (
    status === undefined
      ? db.prepare('SELECT * FROM landed_costs ORDER BY issued_at_utc DESC, rowid DESC').all()
      : db
          .prepare(
            'SELECT * FROM landed_costs WHERE status = ? ORDER BY issued_at_utc DESC, rowid DESC'
          )
          .all(status)
  ) as HeaderRow[]
  return rows.map((header) =>
    shapeLandedCost(db, header, undefined, readCharges(db, header.id), readLines(db, header.id))
  )
}

export function getLandedCost(id: string): LandedCost {
  return getLandedCostWith(getDb(), id)
}

function writeCharges(db: Db, id: string, charges: ResolvedCharge[]): void {
  const stmt = db.prepare(
    `INSERT INTO landed_cost_charges
     (id, landed_cost_id, vendor_bill_line_id, description, amount, account_code, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
  charges.forEach((charge, index) => {
    stmt.run(
      nanoid(),
      id,
      charge.vendorBillLineId,
      charge.description,
      charge.amount,
      charge.accountCode,
      index
    )
  })
}

function writeLines(
  db: Db,
  id: string,
  lines: Array<
    ResolvedLine & {
      capitalized?: string | null
      expensed?: string | null
      avgBefore?: string | null
      avgAfter?: string | null
      movementCountAtPost?: number | null
    }
  >
): void {
  const stmt = db.prepare(
    `INSERT INTO landed_cost_lines
     (id, landed_cost_id, item_id, warehouse_id, source_line_id, qty, line_value, weight,
      allocated, capitalized, expensed, avg_before, avg_after, movement_count_at_post, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  lines.forEach((line, index) => {
    stmt.run(
      line.id,
      id,
      line.itemId,
      line.warehouseId,
      line.sourceLineId,
      line.qty,
      line.lineValue,
      line.weight,
      line.allocated,
      line.capitalized ?? null,
      line.expensed ?? null,
      line.avgBefore ?? null,
      line.avgAfter ?? null,
      line.movementCountAtPost ?? null,
      index
    )
  })
}

function computeTotal(charges: ResolvedCharge[]): string {
  return f4(charges.reduce((sum, charge) => sum.plus(dec(charge.amount)), new Decimal(0)))
}

export function createLandedCost(input: LandedCostInput): LandedCost {
  const db = getDb()
  const actor = getCurrentActorUserId()
  const now = nowUtc()
  const target = resolveTarget(db, input.targetType, input.targetId)
  const charges = resolveCharges(db, input.charges, null)
  const total = computeTotal(charges)
  const allocated = allocate(target.lines, input.method, dec(total))
  const lines = resolvedLinesForWrite(target.lines, allocated)
  const id = nanoid()

  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO landed_costs
       (id, status, issued_at_utc, method, target_type, target_id, total, note,
        posted_at_utc, voided_at_utc, created_by_user_id, created_at, updated_at)
       VALUES (?, 'draft', ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`
    ).run(
      id,
      input.issuedAtUtc,
      input.method,
      input.targetType,
      input.targetId,
      total,
      input.note ?? null,
      actor,
      now,
      now
    )
    writeCharges(db, id, charges)
    writeLines(db, id, lines)
    const header = readHeader(db, id) as HeaderRow
    const shape = shapeLandedCost(
      db,
      header,
      target.targetNumber,
      readCharges(db, id),
      readLines(db, id)
    )
    audit({
      actorUserId: actor,
      entity: 'landed_cost',
      entityId: id,
      action: 'create',
      after: shape,
    })
  })
  tx()
  return getLandedCostWith(db, id)
}

export function updateLandedCost(input: LandedCostUpdateInput): LandedCost {
  const db = getDb()
  const actor = getCurrentActorUserId()
  const now = nowUtc()
  const before = readHeader(db, input.id)
  if (!before) notFoundLanding(`landed_cost_not_found: ${input.id}`)
  if (!isDraftStatus(before.status)) {
    throw new LandedCostError('NOT_DRAFT', `landed_cost_not_draft: ${input.id}`)
  }
  const target = resolveTarget(db, input.targetType, input.targetId)
  const charges = resolveCharges(db, input.charges, input.id)
  const total = computeTotal(charges)
  const allocated = allocate(target.lines, input.method, dec(total))
  const lines = resolvedLinesForWrite(target.lines, allocated)

  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE landed_costs
       SET issued_at_utc = ?, method = ?, target_type = ?, target_id = ?, total = ?, note = ?,
           updated_at = ?
       WHERE id = ? AND status = 'draft'`
    ).run(
      input.issuedAtUtc,
      input.method,
      input.targetType,
      input.targetId,
      total,
      input.note ?? null,
      now,
      input.id
    )
    db.prepare('DELETE FROM landed_cost_charges WHERE landed_cost_id = ?').run(input.id)
    db.prepare('DELETE FROM landed_cost_lines WHERE landed_cost_id = ?').run(input.id)
    writeCharges(db, input.id, charges)
    writeLines(db, input.id, lines)
    const header = readHeader(db, input.id) as HeaderRow
    const shape = shapeLandedCost(
      db,
      header,
      target.targetNumber,
      readCharges(db, input.id),
      readLines(db, input.id)
    )
    audit({
      actorUserId: actor,
      entity: 'landed_cost',
      entityId: input.id,
      action: 'update',
      after: shape,
    })
  })
  tx()
  return getLandedCostWith(db, input.id)
}

export function deleteLandedCost(id: string): void {
  const db = getDb()
  const actor = getCurrentActorUserId()
  const before = readHeader(db, id)
  if (!before) notFoundLanding(`landed_cost_not_found: ${id}`)
  if (!isDraftStatus(before.status)) {
    throw new LandedCostError('NOT_DRAFT', `landed_cost_not_draft: ${id}`)
  }
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM landed_cost_lines WHERE landed_cost_id = ?').run(id)
    db.prepare('DELETE FROM landed_cost_charges WHERE landed_cost_id = ?').run(id)
    db.prepare('DELETE FROM landed_costs WHERE id = ?').run(id)
    audit({
      actorUserId: actor,
      entity: 'landed_cost',
      entityId: id,
      action: 'delete',
    })
  })
  tx()
}

function accountIdForCode(db: Db, code: string): string {
  const row = db.prepare('SELECT id, is_active FROM chart_of_accounts WHERE code = ?').get(code) as
    | { id: string; is_active: number }
    | undefined
  if (!row) throw new AccountNotFoundError(code)
  if (row.is_active !== 1) throw new AccountInactiveError(row.id)
  return row.id
}

function creditAccounts(charges: ResolvedCharge[]): Array<{ code: string; amount: Decimal }> {
  const totals = new Map<string, Decimal>()
  for (const charge of charges) {
    const current = totals.get(charge.accountCode) ?? new Decimal(0)
    totals.set(charge.accountCode, current.plus(dec(charge.amount)))
  }
  return Array.from(totals.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([code, amount]) => ({ code, amount }))
}

export function postLandedCost(id: string): LandedCost {
  const db = getDb()
  const actor = getCurrentActorUserId()
  const now = nowUtc()
  const header = readHeader(db, id)
  if (!header) notFoundLanding(`landed_cost_not_found: ${id}`)
  if (!isDraftStatus(header.status)) {
    throw new LandedCostError('NOT_DRAFT', `landed_cost_not_draft: ${id}`)
  }
  assertPeriodOpen(header.issued_at_utc)

  const tx = db.transaction(() => {
    const charges = readCharges(db, id)
    const lineRows = readLines(db, id)
    const total = dec(header.total)
    const allocated = allocate(
      lineRows.map((line) => ({
        qty: line.qty,
        lineValue: line.line_value,
        weight: line.weight,
      })),
      header.method,
      total
    )
    const creditAccountsOut = creditAccounts(
      charges.map((c) => ({
        vendorBillLineId: c.vendor_bill_line_id,
        description: c.description,
        amount: c.amount,
        accountCode: c.account_code,
      }))
    )
    let totalCapitalized = new Decimal(0)
    let totalExpensed = new Decimal(0)
    const updates = db.prepare(
      `UPDATE landed_cost_lines
       SET allocated = ?, capitalized = ?, expensed = ?, avg_before = ?, avg_after = ?,
           movement_count_at_post = ?
       WHERE id = ?`
    )
    const readLevel = db.prepare(
      'SELECT qty, avg_cost FROM stock_levels WHERE item_id = ? AND warehouse_id = ?'
    )
    const writeAvg = db.prepare(
      'UPDATE stock_levels SET avg_cost = ? WHERE item_id = ? AND warehouse_id = ?'
    )
    const countMovements = db.prepare(
      'SELECT COUNT(*) AS count FROM stock_movements WHERE item_id = ? AND warehouse_id = ?'
    )
    lineRows.forEach((line, index) => {
      const allocatedValue = dec(allocated[index] as string)
      const level = readLevel.get(line.item_id, line.warehouse_id) as
        | { qty: string; avg_cost: string }
        | undefined
      const onHand = level ? dec(level.qty) : new Decimal(0)
      const avgBefore = level ? f4(dec(level.avg_cost)) : '0.0000'
      const qty = dec(line.qty)
      const capitalized = onHand.gte(qty)
        ? allocatedValue
        : round4(allocatedValue.mul(onHand).div(qty))
      const expensed = allocatedValue.minus(capitalized)
      let avgAfter = avgBefore
      if (onHand.gt(0)) {
        const newAvg = onHand.mul(dec(avgBefore)).plus(capitalized).div(onHand)
        avgAfter = f4(newAvg)
        writeAvg.run(avgAfter, line.item_id, line.warehouse_id)
      }
      const movementCount = (
        countMovements.get(line.item_id, line.warehouse_id) as { count: number }
      ).count
      updates.run(
        f4(allocatedValue),
        f4(capitalized),
        f4(expensed),
        avgBefore,
        avgAfter,
        movementCount,
        line.id
      )
      totalCapitalized = totalCapitalized.plus(capitalized)
      totalExpensed = totalExpensed.plus(expensed)
    })

    const lines: Parameters<typeof postBaseJournal>[0]['lines'] = []
    if (totalCapitalized.gt(0)) {
      lines.push({
        accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.inventory),
        side: 'debit',
        base: totalCapitalized,
        original: null,
      })
    }
    if (totalExpensed.gt(0)) {
      lines.push({
        accountId: requireSystemAccount(SYSTEM_ACCOUNT_CODES.cogs),
        side: 'debit',
        base: totalExpensed,
        original: null,
      })
    }
    for (const credit of creditAccountsOut) {
      lines.push({
        accountId: accountIdForCode(db, credit.code),
        side: 'credit',
        base: credit.amount,
        original: null,
      })
    }
    postBaseJournal({
      refType: 'landed_cost',
      refId: id,
      tsUtc: header.issued_at_utc,
      memo: 'Landed cost',
      postedByUserId: actor,
      currencyCode: baseCurrency(),
      fxRateLocked: '1',
      lines,
    })
    db.prepare(
      `UPDATE landed_costs
       SET status = 'posted', posted_at_utc = ?, updated_at = ?
       WHERE id = ? AND status = 'draft'`
    ).run(now, now, id)
    const updated = readHeader(db, id) as HeaderRow
    const shape = shapeLandedCost(db, updated, undefined, readCharges(db, id), readLines(db, id))
    audit({
      actorUserId: actor,
      entity: 'landed_cost',
      entityId: id,
      action: 'post',
      after: shape,
    })
  })
  tx()
  return getLandedCostWith(db, id)
}

export function voidLandedCost(id: string): LandedCost {
  const db = getDb()
  const actor = getCurrentActorUserId()
  const now = nowUtc()
  const header = readHeader(db, id)
  if (!header) notFoundLanding(`landed_cost_not_found: ${id}`)
  if (header.status !== 'posted') {
    throw new LandedCostError('LANDED_COST_NOT_POSTED', `landed_cost_not_posted: ${id}`)
  }
  const reverseTs = systemEntryTsUtc('landed_cost', id) ?? header.issued_at_utc
  assertPeriodOpen(reverseTs)

  const tx = db.transaction(() => {
    const lineRows = readLines(db, id)
    const countMovements = db.prepare(
      'SELECT COUNT(*) AS count FROM stock_movements WHERE item_id = ? AND warehouse_id = ?'
    )
    for (const line of lineRows) {
      const count = (countMovements.get(line.item_id, line.warehouse_id) as { count: number }).count
      if (count !== line.movement_count_at_post) {
        throw new LandedCostError('LANDED_COST_STOCK_MOVED', `landed_cost_stock_moved: ${line.sku}`)
      }
    }
    const readLevel = db.prepare(
      'SELECT qty FROM stock_levels WHERE item_id = ? AND warehouse_id = ?'
    )
    const writeAvg = db.prepare(
      'UPDATE stock_levels SET avg_cost = ? WHERE item_id = ? AND warehouse_id = ?'
    )
    for (let i = lineRows.length - 1; i >= 0; i -= 1) {
      const line = lineRows[i] as LineRow
      if (!readLevel.get(line.item_id, line.warehouse_id)) continue
      writeAvg.run(line.avg_before ?? '0.0000', line.item_id, line.warehouse_id)
    }
    reverseSystemEntries({
      refType: 'landed_cost',
      refId: id,
      tsUtc: reverseTs,
      memo: 'Landed cost void',
      postedByUserId: actor,
    })
    db.prepare(
      `UPDATE landed_costs
       SET status = 'void', voided_at_utc = ?, updated_at = ?
       WHERE id = ? AND status = 'posted'`
    ).run(now, now, id)
    const updated = readHeader(db, id) as HeaderRow
    const shape = shapeLandedCost(db, updated, undefined, readCharges(db, id), readLines(db, id))
    audit({
      actorUserId: actor,
      entity: 'landed_cost',
      entityId: id,
      action: 'void',
      after: shape,
    })
  })
  tx()
  return getLandedCostWith(db, id)
}
