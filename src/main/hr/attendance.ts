/** Clock in / out, corrections, punch import and the monthly report (designs D10-D12). */
import type {
  AttendanceRecord,
  AttendanceReportRow,
  AttendanceSaveRequest,
  ImportPunchesRequest,
  PunchImportResult,
  PunchSkip,
} from '@shared/ipc-modules/hr'
import type Database from 'better-sqlite3'
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import { zonedClock } from '../../shared/zoned-time'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { regionTimezone } from '../region/service'
import { callerIsAdmin, requireEmployee, requireMyEmployee } from './actor'
import { HrError } from './errors'

const DAY = 86_400
const MAX_SKIPPED_SHOWN = 200
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/

interface RecordRow {
  id: string
  employee_id: string
  code: string
  name: string
  work_date: string
  clock_in_utc: number
  clock_out_utc: number | null
  source: AttendanceRecord['source']
  note: string | null
  created_at: number
  updated_at: number
}

const RECORD_SELECT = `SELECT r.id, r.employee_id, e.code, e.name, r.work_date, r.clock_in_utc,
    r.clock_out_utc, r.source, r.note, r.created_at, r.updated_at
  FROM attendance_records r JOIN employees e ON e.id = r.employee_id`

const nowUtc = () => Math.floor(Date.now() / 1000)

function hoursOf(seconds: number): string {
  return new Decimal(seconds).div(3600).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2)
}

function toRecord(r: RecordRow): AttendanceRecord {
  return {
    id: r.id,
    employeeId: r.employee_id,
    employeeCode: r.code,
    employeeName: r.name,
    workDate: r.work_date,
    clockInUtc: r.clock_in_utc,
    clockOutUtc: r.clock_out_utc,
    hours: r.clock_out_utc === null ? null : hoursOf(r.clock_out_utc - r.clock_in_utc),
    source: r.source,
    note: r.note,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function recordFor(
  db: Database.Database,
  employeeId: string,
  workDate: string
): AttendanceRecord | null {
  const row = db
    .prepare(`${RECORD_SELECT} WHERE r.employee_id = ? AND r.work_date = ?`)
    .get(employeeId, workDate) as RecordRow | undefined
  return row ? toRecord(row) : null
}

function trimmedNote(note: string | null | undefined): string | null {
  const text = note?.trim() ?? ''
  return text === '' ? null : text
}

/** Insert or replace the times of one employee's day, then audit it. */
function writeDay(
  db: Database.Database,
  before: AttendanceRecord | null,
  day: {
    employeeId: string
    workDate: string
    clockInUtc: number
    clockOutUtc: number | null
    source: AttendanceRecord['source']
    note: string | null
  }
): AttendanceRecord {
  const now = nowUtc()
  const actor = getCurrentActorUserId()
  return db.transaction(() => {
    if (before === null) {
      db.prepare(
        `INSERT INTO attendance_records (id, employee_id, work_date, clock_in_utc, clock_out_utc,
           source, note, created_by_user_id, created_at, updated_at)
         VALUES (@id, @employeeId, @workDate, @clockInUtc, @clockOutUtc, @source, @note, @actor, @now, @now)`
      ).run({ ...day, id: nanoid(), actor, now })
    } else {
      db.prepare(
        `UPDATE attendance_records SET clock_in_utc = @clockInUtc, clock_out_utc = @clockOutUtc,
           source = @source, note = @note, updated_at = @now WHERE id = @id`
      ).run({ ...day, id: before.id, now })
    }
    const after = recordFor(db, day.employeeId, day.workDate) as AttendanceRecord
    audit({
      actorUserId: actor,
      entity: 'attendance',
      entityId: after.id,
      action: before === null ? 'create' : 'update',
      ...(before === null ? {} : { before }),
      after,
    })
    return after
  })()
}

export function clockIn(input: { note?: string | null | undefined }): AttendanceRecord {
  const db = getDb()
  const employee = requireMyEmployee()
  const now = nowUtc()
  const workDate = zonedClock(regionTimezone()).dateOf(now)
  if (recordFor(db, employee.id, workDate)) {
    throw new HrError('ATTENDANCE_ALREADY_CLOCKED_IN', `already_clocked_in: ${workDate}`)
  }
  return writeDay(db, null, {
    employeeId: employee.id,
    workDate,
    clockInUtc: now,
    clockOutUtc: null,
    source: 'app',
    note: trimmedNote(input.note),
  })
}

export function clockOut(): AttendanceRecord {
  const db = getDb()
  const employee = requireMyEmployee()
  const now = nowUtc()
  const workDate = zonedClock(regionTimezone()).dateOf(now)
  const today = recordFor(db, employee.id, workDate)
  if (today === null) {
    throw new HrError('ATTENDANCE_NOT_CLOCKED_IN', `not_clocked_in: ${workDate}`)
  }
  if (today.clockOutUtc !== null) {
    throw new HrError('ATTENDANCE_ALREADY_CLOCKED_OUT', `already_clocked_out: ${workDate}`)
  }
  return writeDay(db, today, {
    employeeId: employee.id,
    workDate,
    clockInUtc: today.clockInUtc,
    clockOutUtc: now,
    source: today.source,
    note: today.note,
  })
}

function recordsIn(period: string, employeeId: string | null): AttendanceRecord[] {
  const rows = getDb()
    .prepare(
      `${RECORD_SELECT} WHERE substr(r.work_date, 1, 7) = @period
         AND (@employee IS NULL OR r.employee_id = @employee)
       ORDER BY r.work_date, e.code`
    )
    .all({ period, employee: employeeId }) as RecordRow[]
  return rows.map(toRecord)
}

export function listAttendance(input: {
  period: string
  employeeId?: string | undefined
}): AttendanceRecord[] {
  if (callerIsAdmin()) {
    if (input.employeeId !== undefined) requireEmployee(input.employeeId)
    return recordsIn(input.period, input.employeeId ?? null)
  }
  const mine = requireMyEmployee()
  if (input.employeeId !== undefined && input.employeeId !== mine.id) {
    throw new HrError('FORBIDDEN', 'hr_employee_forbidden')
  }
  return recordsIn(input.period, mine.id)
}

export function saveAttendance(input: AttendanceSaveRequest): AttendanceRecord {
  requireEmployee(input.employeeId)
  if (zonedClock(regionTimezone()).dateOf(input.clockInUtc) !== input.workDate) {
    throw new HrError('ATTENDANCE_INVALID_INPUT', 'clock_in_date_mismatch')
  }
  if (
    input.clockOutUtc !== null &&
    (input.clockOutUtc <= input.clockInUtc || input.clockOutUtc > input.clockInUtc + DAY)
  ) {
    throw new HrError('ATTENDANCE_INVALID_INPUT', 'invalid_clock_out')
  }
  const db = getDb()
  return writeDay(db, recordFor(db, input.employeeId, input.workDate), {
    employeeId: input.employeeId,
    workDate: input.workDate,
    clockInUtc: input.clockInUtc,
    clockOutUtc: input.clockOutUtc,
    source: 'manual',
    note: trimmedNote(input.note),
  })
}

export function deleteAttendance(id: string): void {
  const db = getDb()
  const row = db.prepare(`${RECORD_SELECT} WHERE r.id = ?`).get(id) as RecordRow | undefined
  if (!row) throw new HrError('ATTENDANCE_NOT_FOUND', `attendance_not_found: ${id}`)
  db.transaction(() => {
    db.prepare('DELETE FROM attendance_records WHERE id = ?').run(id)
    audit({
      actorUserId: getCurrentActorUserId(),
      entity: 'attendance',
      entityId: id,
      action: 'delete',
      before: toRecord(row),
    })
  })()
}

function isCalendarDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false
  const ms = Date.parse(`${text}T00:00:00.000Z`)
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === text
}

interface PunchDay {
  row: number
  employeeId: string
  date: string
  punches: number[]
}

export function importPunches(input: ImportPunchesRequest): PunchImportResult {
  const db = getDb()
  const clock = zonedClock(regionTimezone())
  const actor = getCurrentActorUserId()
  const now = nowUtc()

  return db.transaction(() => {
    const byCode = new Map<string, string>()
    const employees = db
      .prepare('SELECT id, code FROM employees WHERE is_active = 1 ORDER BY code')
      .all() as Array<{ id: string; code: string }>
    for (const e of employees) {
      const key = e.code.trim().toLowerCase()
      if (!byCode.has(key)) byCode.set(key, e.id)
    }

    const skipped: PunchSkip[] = []
    const days = new Map<string, PunchDay>()
    input.rows.forEach((r, i) => {
      const row = i + 1
      const code = r.employeeCode.trim()
      const employeeId = byCode.get(code.toLowerCase())
      if (employeeId === undefined) {
        skipped.push({ row, code: 'unknown_employee', reason: code })
      } else if (!isCalendarDate(r.date)) {
        skipped.push({ row, code: 'invalid_row', reason: 'date' })
      } else if (!TIME_RE.test(r.time)) {
        skipped.push({ row, code: 'invalid_row', reason: 'time' })
      } else {
        const key = `${employeeId}\n${r.date}`
        const day = days.get(key) ?? { row, employeeId, date: r.date, punches: [] }
        day.punches.push(clock.toUtc(r.date, r.time))
        days.set(key, day)
      }
    })

    const find = db.prepare(
      `SELECT id, clock_in_utc, clock_out_utc, source FROM attendance_records
       WHERE employee_id = ? AND work_date = ?`
    )
    const insert = db.prepare(
      `INSERT INTO attendance_records (id, employee_id, work_date, clock_in_utc, clock_out_utc,
         source, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'import', ?, ?, ?)`
    )
    const update = db.prepare(
      'UPDATE attendance_records SET clock_in_utc = ?, clock_out_utc = ?, updated_at = ? WHERE id = ?'
    )
    const totals = { created: 0, updated: 0, unchanged: 0 }
    for (const day of days.values()) {
      const stored = find.get(day.employeeId, day.date) as
        | { id: string; clock_in_utc: number; clock_out_utc: number | null; source: string }
        | undefined
      if (stored?.source === 'manual') {
        skipped.push({ row: day.row, code: 'manual_kept', reason: day.date })
        continue
      }
      const times = [...day.punches]
      if (stored) {
        times.push(stored.clock_in_utc)
        if (stored.clock_out_utc !== null) times.push(stored.clock_out_utc)
      }
      times.sort((a, b) => a - b)
      const first = times[0] as number
      const last = times[times.length - 1] as number
      const out = last > first ? last : null
      if (!stored) {
        insert.run(nanoid(), day.employeeId, day.date, first, out, actor, now, now)
        totals.created++
      } else if (stored.clock_in_utc === first && stored.clock_out_utc === out) {
        totals.unchanged++
      } else {
        update.run(first, out, now, stored.id)
        totals.updated++
      }
    }

    const summary = { ...totals, skippedCount: skipped.length }
    if (totals.created + totals.updated > 0) {
      audit({
        actorUserId: actor,
        entity: 'attendance_import',
        entityId: 'punches',
        action: 'create',
        after: summary,
      })
    }
    return { ...summary, skipped: skipped.slice(0, MAX_SKIPPED_SHOWN) }
  })()
}

export function monthlyReport(input: { period: string; employeeId?: string | undefined }): {
  period: string
  employees: AttendanceReportRow[]
} {
  if (input.employeeId !== undefined) requireEmployee(input.employeeId)
  const byEmployee = new Map<string, AttendanceRecord[]>()
  for (const r of recordsIn(input.period, input.employeeId ?? null)) {
    const days = byEmployee.get(r.employeeId)
    if (days) days.push(r)
    else byEmployee.set(r.employeeId, [r])
  }
  const employees = getDb()
    .prepare('SELECT id, code, name, is_active FROM employees ORDER BY code')
    .all() as Array<{ id: string; code: string; name: string; is_active: number }>
  return {
    period: input.period,
    employees: employees
      .filter((e) =>
        input.employeeId === undefined
          ? e.is_active === 1 || byEmployee.has(e.id)
          : e.id === input.employeeId
      )
      .map((e) => {
        const days = byEmployee.get(e.id) ?? []
        let seconds = 0
        for (const d of days) if (d.clockOutUtc !== null) seconds += d.clockOutUtc - d.clockInUtc
        return {
          employeeId: e.id,
          employeeCode: e.code,
          employeeName: e.name,
          daysPresent: days.length,
          incompleteDays: days.filter((d) => d.clockOutUtc === null).length,
          totalHours: hoursOf(seconds),
          days: days.map(({ workDate, clockInUtc, clockOutUtc, hours, source }) => ({
            workDate,
            clockInUtc,
            clockOutUtc,
            hours,
            source,
          })),
        }
      }),
  }
}
