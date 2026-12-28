/**
 * Leave types, yearly balances and requests (design D6, D7), and the
 * unpaid days a payroll run picks up (design D8).
 */
import type {
  CreateLeaveRequest,
  DecideLeaveRequest,
  LeaveBalance,
  LeaveBalancesRequest,
  LeaveRequest,
  LeaveStatus,
  LeaveType,
  ListLeaveRequestsRequest,
  SaveLeaveTypesRequest,
  SetEntitlementRequest,
} from '@shared/ipc-modules/hr'
import type Database from 'better-sqlite3'
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { clean, nowUtc } from '../crm/visibility'
import { getDb } from '../db/connection'
import { callerIsAdmin, requireEmployee } from './actor'
import { getHrConfig } from './config'
import { LeaveError, type LeaveErrorCode } from './errors'
import { listScope, mayAccessEmployee, resolveTargetEmployee } from './target'

const MAX_YEAR_DAYS = 366
/** A payroll line holds at most a month of unpaid days. */
const MAX_LINE_DAYS = 31

const refuse = (code: LeaveErrorCode, message: string) => new LeaveError(code, message)
const invalid = (message: string) => refuse('LEAVE_INVALID_INPUT', message)
const typeNotFound = (id: string) => refuse('LEAVE_NOT_FOUND', `type_not_found: ${id}`)
const days2 = (d: Decimal.Value) => new Decimal(d).toFixed(2)
const isHalfDays = (d: Decimal) => d.mul(2).isInteger()

function yearDays(value: string): string {
  const d = new Decimal(value)
  if (!isHalfDays(d) || d.gt(MAX_YEAR_DAYS)) throw invalid('invalid_days')
  return days2(d)
}

// ── Types ────────────────────────────────────────────────────────────────

interface TypeRow {
  id: string
  system_key: string | null
  name: string | null
  is_paid: number
  track_balance: number
  days_per_year: string | null
  is_active: number
  sort_order: number
}

function toType(r: TypeRow): LeaveType {
  return {
    id: r.id,
    systemKey: r.system_key,
    name: r.name,
    isPaid: r.is_paid === 1,
    trackBalance: r.track_balance === 1,
    daysPerYear: r.days_per_year,
    isActive: r.is_active === 1,
    sortOrder: r.sort_order,
  }
}

export function listLeaveTypes(input: { includeInactive?: boolean | undefined } = {}): LeaveType[] {
  const rows = getDb()
    .prepare('SELECT * FROM leave_types WHERE ? = 1 OR is_active = 1 ORDER BY sort_order, rowid')
    .all(input.includeInactive ? 1 : 0) as TypeRow[]
  return rows.map(toType)
}

function readType(id: string): LeaveType {
  const row = getDb().prepare('SELECT * FROM leave_types WHERE id = ?').get(id) as
    | TypeRow
    | undefined
  if (!row) throw typeNotFound(id)
  return toType(row)
}

/** Replace the whole list. Types are switched off, never deleted. */
export function saveLeaveTypes(input: SaveLeaveTypesRequest): LeaveType[] {
  const db = getDb()
  const before = listLeaveTypes({ includeInactive: true })
  const stored = new Map(before.map((t) => [t.id, t]))

  for (const t of input.types) {
    if (t.id !== undefined && !stored.has(t.id)) throw typeNotFound(t.id)
  }
  const given = new Set<string>()
  for (const t of input.types) {
    if (t.id === undefined) continue
    if (given.has(t.id)) throw invalid(`type_duplicate: ${t.id}`)
    given.add(t.id)
  }
  const missing = before.find((t) => !given.has(t.id))
  if (missing) throw invalid(`type_missing: ${missing.id}`)
  if (input.types.some((t) => t.id === undefined && clean(t.name) === null)) {
    throw invalid('type_name_required')
  }
  for (const t of input.types) {
    const isAnnual = t.id !== undefined && stored.get(t.id)?.systemKey === 'annual'
    if (t.trackBalance && t.daysPerYear === null && !isAnnual) {
      throw invalid('days_per_year_required')
    }
  }
  const rows = input.types.map((t) => ({
    ...t,
    name: clean(t.name),
    daysPerYear: t.daysPerYear === null ? null : yearDays(t.daysPerYear),
  }))

  const now = nowUtc()
  return db.transaction(() => {
    const update = db.prepare(
      `UPDATE leave_types SET name = ?, is_paid = ?, track_balance = ?, days_per_year = ?,
         is_active = ?, sort_order = ?, updated_at = ? WHERE id = ?`
    )
    const insert = db.prepare(
      `INSERT INTO leave_types (id, system_key, name, is_paid, track_balance, days_per_year,
         is_active, sort_order, created_at, updated_at) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    rows.forEach((t, i) => {
      const values = [
        t.name,
        t.isPaid ? 1 : 0,
        t.trackBalance ? 1 : 0,
        t.daysPerYear,
        t.isActive ? 1 : 0,
        i,
      ]
      if (t.id === undefined) insert.run(nanoid(), ...values, now, now)
      else update.run(...values, now, t.id)
    })
    const after = listLeaveTypes({ includeInactive: true })
    audit({
      actorUserId: getCurrentActorUserId(),
      entity: 'leave_types',
      entityId: 'leave_types',
      action: 'save',
      before,
      after,
    })
    return after
  })()
}

// ── Balances ─────────────────────────────────────────────────────────────

function entitledDays(
  db: Database.Database,
  employeeId: string,
  type: LeaveType,
  year: number
): Decimal {
  const own = db
    .prepare(
      `SELECT days FROM leave_entitlements WHERE employee_id = ? AND leave_type_id = ? AND year = ?`
    )
    .get(employeeId, type.id, year) as { days: string } | undefined
  if (own) return new Decimal(own.days)
  if (type.daysPerYear !== null) return new Decimal(type.daysPerYear)
  if (type.systemKey !== 'annual') return new Decimal(0)
  const row = db.prepare('SELECT annual_leave FROM employees WHERE id = ?').get(employeeId) as {
    annual_leave: string
  }
  return new Decimal(row.annual_leave)
}

function balanceOf(employeeId: string, type: LeaveType, year: number): LeaveBalance {
  const db = getDb()
  const used = (status: LeaveStatus) =>
    (
      db
        .prepare(
          `SELECT days FROM leave_requests WHERE employee_id = ? AND leave_type_id = ?
             AND status = ? AND substr(start_date, 1, 4) = ?`
        )
        .all(employeeId, type.id, status, String(year)) as Array<{ days: string }>
    ).reduce((sum, r) => sum.plus(r.days), new Decimal(0))
  const taken = used('approved')
  const pending = used('submitted')
  const entitled = type.trackBalance ? entitledDays(db, employeeId, type, year) : null
  return {
    leaveTypeId: type.id,
    systemKey: type.systemKey,
    name: type.name,
    isPaid: type.isPaid,
    trackBalance: type.trackBalance,
    entitled: entitled && days2(entitled),
    taken: days2(taken),
    pending: days2(pending),
    remaining: entitled && days2(entitled.minus(taken).minus(pending)),
  }
}

export function getLeaveBalances(input: LeaveBalancesRequest): {
  employeeId: string
  year: number
  balances: LeaveBalance[]
} {
  const { id } = resolveTargetEmployee(input.employeeId, { requireActive: false })
  return {
    employeeId: id,
    year: input.year,
    balances: listLeaveTypes().map((t) => balanceOf(id, t, input.year)),
  }
}

/** Override an employee's days for one year; null goes back to the default. */
export function setLeaveEntitlement(input: SetEntitlementRequest): LeaveBalance {
  const db = getDb()
  const { employeeId, leaveTypeId, year } = input
  requireEmployee(employeeId)
  const type = readType(leaveTypeId)
  if (!type.trackBalance) throw invalid(`type_not_tracked: ${leaveTypeId}`)
  const days = input.days === null ? null : yearDays(input.days)
  return db.transaction(() => {
    const key = [employeeId, leaveTypeId, year] as const
    const stored = db
      .prepare(
        `SELECT days FROM leave_entitlements WHERE employee_id = ? AND leave_type_id = ? AND year = ?`
      )
      .get(...key) as { days: string } | undefined
    if (days === null) {
      db.prepare(
        'DELETE FROM leave_entitlements WHERE employee_id = ? AND leave_type_id = ? AND year = ?'
      ).run(...key)
    } else {
      db.prepare(
        `INSERT INTO leave_entitlements (employee_id, leave_type_id, year, days, updated_at)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT (employee_id, leave_type_id, year)
         DO UPDATE SET days = excluded.days, updated_at = excluded.updated_at`
      ).run(...key, days, nowUtc())
    }
    audit({
      actorUserId: getCurrentActorUserId(),
      entity: 'leave_entitlement',
      entityId: key.join(':'),
      action: 'save',
      before: { days: stored?.days ?? null },
      after: { days },
    })
    return balanceOf(employeeId, type, year)
  })()
}

// ── Requests ─────────────────────────────────────────────────────────────

interface RequestRow {
  id: string
  employee_id: string
  employee_code: string
  employee_name: string
  leave_type_id: string
  leave_type_key: string | null
  leave_type_name: string | null
  is_paid: number
  start_date: string
  end_date: string
  days: string
  reason: string | null
  status: LeaveStatus
  requested_by_user_id: string | null
  decided_by_name: string | null
  decided_at: number | null
  decision_note: string | null
  deduct_in_payroll: number
  payroll_run_id: string | null
  created_at: number
  updated_at: number
}

const REQUEST_SELECT = `SELECT r.*, e.code AS employee_code, e.name AS employee_name,
    t.system_key AS leave_type_key, t.name AS leave_type_name, t.is_paid,
    COALESCE(u.display_name, u.username) AS decided_by_name
  FROM leave_requests r JOIN employees e ON e.id = r.employee_id
  JOIN leave_types t ON t.id = r.leave_type_id
  LEFT JOIN users u ON u.id = r.decided_by_user_id`

function toRequest(r: RequestRow): LeaveRequest {
  return {
    id: r.id,
    employeeId: r.employee_id,
    employeeCode: r.employee_code,
    employeeName: r.employee_name,
    leaveTypeId: r.leave_type_id,
    leaveTypeKey: r.leave_type_key,
    leaveTypeName: r.leave_type_name,
    isPaid: r.is_paid === 1,
    startDate: r.start_date,
    endDate: r.end_date,
    days: r.days,
    reason: r.reason,
    status: r.status,
    requestedByUserId: r.requested_by_user_id,
    decidedByName: r.decided_by_name,
    decidedAt: r.decided_at,
    decisionNote: r.decision_note,
    deductInPayroll: r.deduct_in_payroll === 1,
    payrollRunId: r.payroll_run_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

/** The request, when the caller may see it; otherwise as if it did not exist. */
function readRequest(id: string): LeaveRequest {
  const row = getDb().prepare(`${REQUEST_SELECT} WHERE r.id = ?`).get(id) as RequestRow | undefined
  if (!row || !mayAccessEmployee(row.employee_id)) {
    throw refuse('LEAVE_NOT_FOUND', `leave_request_not_found: ${id}`)
  }
  return toRequest(row)
}

export function listLeaveRequests(input: ListLeaveRequestsRequest): LeaveRequest[] {
  const rows = getDb()
    .prepare(
      `${REQUEST_SELECT}
       WHERE (@employee IS NULL OR r.employee_id = @employee)
         AND (@status IS NULL OR r.status = @status)
         AND (@year IS NULL OR substr(r.start_date, 1, 4) = @year)
       ORDER BY r.start_date DESC, r.rowid DESC`
    )
    .all({
      employee: listScope(input.employeeId),
      status: input.status ?? null,
      year: input.year === undefined ? null : String(input.year),
    }) as RequestRow[]
  return rows.map(toRequest)
}

/** Days since 1970, or null when the calendar has no such date. */
function dayNumber(date: string): number | null {
  const ms = Date.parse(`${date}T00:00:00Z`)
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== date) return null
  return ms / 86_400_000
}

function auditRequest(action: 'create' | 'update', after: LeaveRequest, before?: LeaveRequest) {
  audit({
    actorUserId: getCurrentActorUserId(),
    entity: 'leave_request',
    entityId: after.id,
    action,
    before,
    after,
  })
}

export function createLeaveRequest(input: CreateLeaveRequest): LeaveRequest {
  const db = getDb()
  const employee = resolveTargetEmployee(input.employeeId, { requireActive: true })
  const type = readType(input.leaveTypeId)
  if (!type.isActive) throw typeNotFound(type.id)
  const { startDate, endDate } = input
  const first = dayNumber(startDate)
  const last = dayNumber(endDate)
  if (first === null || last === null || last < first) throw invalid('invalid_dates')
  if (startDate.slice(0, 4) !== endDate.slice(0, 4)) throw invalid('invalid_dates')
  const days = new Decimal(input.days)
  if (!isHalfDays(days) || days.gt(last - first + 1)) throw invalid('invalid_days')
  const other = db
    .prepare(
      `SELECT id FROM leave_requests WHERE employee_id = ? AND status IN ('submitted','approved')
         AND start_date <= ? AND end_date >= ? ORDER BY start_date, rowid LIMIT 1`
    )
    .get(employee.id, endDate, startDate) as { id: string } | undefined
  if (other) throw refuse('LEAVE_OVERLAP', `leave_overlap: ${other.id}`)
  const { remaining } = balanceOf(employee.id, type, Number.parseInt(startDate, 10))
  if (remaining !== null && days.gt(remaining)) {
    throw refuse('LEAVE_BALANCE_EXCEEDED', `leave_balance_exceeded: ${remaining}`)
  }
  const id = nanoid()
  const now = nowUtc()
  return db.transaction(() => {
    db.prepare(
      `INSERT INTO leave_requests (id, employee_id, leave_type_id, start_date, end_date, days,
         reason, status, requested_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'submitted', ?, ?, ?)`
    ).run(
      id,
      employee.id,
      type.id,
      startDate,
      endDate,
      days2(days),
      clean(input.reason),
      getCurrentActorUserId(),
      now,
      now
    )
    const request = readRequest(id)
    auditRequest('create', request)
    return request
  })()
}

export function cancelLeaveRequest(id: string): LeaveRequest {
  const db = getDb()
  const before = readRequest(id)
  if (before.payrollRunId !== null) throw refuse('LEAVE_CONFLICT', `leave_in_payroll: ${id}`)
  const cancellable =
    before.status === 'submitted' || (before.status === 'approved' && callerIsAdmin())
  if (!cancellable) throw refuse('LEAVE_CONFLICT', `leave_not_cancellable: ${id}`)
  return db.transaction(() => {
    db.prepare("UPDATE leave_requests SET status = 'cancelled', updated_at = ? WHERE id = ?").run(
      nowUtc(),
      id
    )
    const after = readRequest(id)
    auditRequest('update', after, before)
    return after
  })()
}

interface LeavePart {
  start: string
  end: string
  days: Decimal
}

const isoDate = (day: number) => new Date(day * 86_400_000).toISOString().slice(0, 10)

/**
 * A long unpaid leave as one part per calendar month, so that each payroll
 * run deducts its own share (a line holds at most a month). The days follow
 * the calendar in half-day steps; a month whose share is zero joins the next.
 */
function monthlyParts(start: string, end: string, days: Decimal): LeavePart[] {
  const first = dayNumber(start) as number
  const last = dayNumber(end) as number
  const span = last - first + 1
  const parts: LeavePart[] = []
  let from = first
  let given = new Decimal(0)
  for (let day = first; day <= last; day += 1) {
    if (day !== last && isoDate(day + 1).slice(8) !== '01') continue
    const due =
      day === last
        ? days
        : days
            .mul(day - first + 1)
            .div(span)
            .mul(2)
            .floor()
            .div(2)
    if (due.eq(given)) continue
    parts.push({ start: isoDate(from), end: isoDate(day), days: due.minus(given) })
    given = due
    from = day + 1
  }
  return parts
}

/** Shorten the approved request to its first part and add the others. */
function splitByMonth(before: LeaveRequest): void {
  const db = getDb()
  const [head, ...rest] = monthlyParts(before.startDate, before.endDate, new Decimal(before.days))
  if (!head) return
  db.prepare('UPDATE leave_requests SET end_date = ?, days = ? WHERE id = ?').run(
    head.end,
    days2(head.days),
    before.id
  )
  const copy = db.prepare(
    `INSERT INTO leave_requests (id, employee_id, leave_type_id, start_date, end_date, days, reason,
       status, requested_by_user_id, decided_by_user_id, decided_at, decision_note,
       deduct_in_payroll, created_at, updated_at)
     SELECT ?, employee_id, leave_type_id, ?, ?, ?, reason, status, requested_by_user_id,
       decided_by_user_id, decided_at, decision_note, deduct_in_payroll, created_at, updated_at
       FROM leave_requests WHERE id = ?`
  )
  for (const part of rest) {
    const id = nanoid()
    copy.run(id, part.start, part.end, days2(part.days), before.id)
    auditRequest('create', readRequest(id))
  }
}

export function decideLeaveRequest(input: DecideLeaveRequest): LeaveRequest {
  const db = getDb()
  const { id } = input
  const before = readRequest(id)
  if (before.status !== 'submitted') throw refuse('LEAVE_CONFLICT', `leave_not_submitted: ${id}`)
  const approve = input.decision === 'approve'
  const deduct = approve && !before.isPaid && getHrConfig().unpaidLeavePayroll
  const now = nowUtc()
  return db.transaction(() => {
    db.prepare(
      `UPDATE leave_requests SET status = ?, deduct_in_payroll = ?, decided_by_user_id = ?,
         decided_at = ?, decision_note = ?, updated_at = ? WHERE id = ?`
    ).run(
      approve ? 'approved' : 'rejected',
      deduct ? 1 : 0,
      getCurrentActorUserId(),
      now,
      clean(input.note),
      now,
      id
    )
    if (deduct && new Decimal(before.days).gt(MAX_LINE_DAYS)) splitByMonth(before)
    const after = readRequest(id)
    auditRequest('update', after, before)
    return after
  })()
}

// ── Payroll ──────────────────────────────────────────────────────────────

/**
 * Approved unpaid leave a run for `period` deducts: everything that began by
 * the end of the month and no run has taken yet, oldest first. What does not
 * fit in one line waits for a later run.
 */
export function unpaidLeaveDue(
  employeeId: string,
  period: string
): { days: string; requestIds: string[] } {
  const rows = getDb()
    .prepare(
      `SELECT id, days FROM leave_requests WHERE employee_id = ? AND status = 'approved'
         AND deduct_in_payroll = 1 AND payroll_run_id IS NULL AND start_date <= ?
       ORDER BY start_date, rowid`
    )
    .all(employeeId, `${period}-31`) as Array<{ id: string; days: string }>
  let total = new Decimal(0)
  const requestIds: string[] = []
  for (const r of rows) {
    const next = total.plus(r.days)
    if (next.gt(MAX_LINE_DAYS)) break
    total = next
    requestIds.push(r.id)
  }
  return { days: total.toDecimalPlaces(2).toString(), requestIds }
}
