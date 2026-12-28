/**
 * IPC channels: user ↔ employee links and the HR setting (`hr:`),
 * attendance (`attendance:`) and leave (`leave:`). Merged into
 * `ipcChannels` via `./index.ts`.
 */
import { z } from 'zod'

const moduleError = z.object({ ok: z.literal(false), code: z.string(), message: z.string() })
const ok = <T extends z.ZodRawShape>(shape: T) =>
  z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }), moduleError])
const okEmpty = z.discriminatedUnion('ok', [z.object({ ok: z.literal(true) }), moduleError])

const DECIMAL_STRING_RE = /^-?\d{1,15}(\.\d{1,10})?$/
const decimalString = (sign: 'nonNegative' | 'positive') =>
  z
    .string()
    .regex(DECIMAL_STRING_RE, { message: 'must be a finite decimal number' })
    .refine(
      (v) => {
        const zero = /^-?0+(\.0+)?$/.test(v)
        if (sign === 'positive') return !v.startsWith('-') && !zero
        return !v.startsWith('-') || zero
      },
      { message: sign === 'positive' ? 'must be greater than zero' : 'must not be negative' }
    )
const id = z.string().min(1).max(64)
const epoch = z.number().int().nonnegative()
const date = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/)
const period = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)
const optText = (max: number) => z.string().max(max).nullable().optional()

export const hrEmployeeSchema = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  position: z.string().nullable(),
})
export type HrEmployee = z.infer<typeof hrEmployeeSchema>

export const hrEmployeeLinkSchema = z.object({
  employeeId: z.string(),
  employeeCode: z.string(),
  employeeName: z.string(),
  isActive: z.boolean(),
  userId: z.string().nullable(),
  username: z.string().nullable(),
  userDisplayName: z.string().nullable(),
})
export type HrEmployeeLink = z.infer<typeof hrEmployeeLinkSchema>

const source = z.enum(['app', 'import', 'manual'])

export const attendanceRecordSchema = z.object({
  id: z.string(),
  employeeId: z.string(),
  employeeCode: z.string(),
  employeeName: z.string(),
  workDate: z.string(),
  clockInUtc: z.number(),
  clockOutUtc: z.number().nullable(),
  /** Two decimals; null without a clock-out. */
  hours: z.string().nullable(),
  source,
  note: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
})
export type AttendanceRecord = z.infer<typeof attendanceRecordSchema>

export const punchSkipSchema = z.object({
  row: z.number(),
  code: z.enum(['unknown_employee', 'invalid_row', 'manual_kept']),
  reason: z.string(),
})
export type PunchSkip = z.infer<typeof punchSkipSchema>

const importResult = {
  created: z.number(),
  updated: z.number(),
  unchanged: z.number(),
  skippedCount: z.number(),
  skipped: z.array(punchSkipSchema),
}
export type PunchImportResult = z.infer<z.ZodObject<typeof importResult>>

export const attendanceReportRowSchema = z.object({
  employeeId: z.string(),
  employeeCode: z.string(),
  employeeName: z.string(),
  daysPresent: z.number(),
  incompleteDays: z.number(),
  totalHours: z.string(),
  days: z.array(
    z.object({
      workDate: z.string(),
      clockInUtc: z.number(),
      clockOutUtc: z.number().nullable(),
      hours: z.string().nullable(),
      source,
    })
  ),
})
export type AttendanceReportRow = z.infer<typeof attendanceReportRowSchema>

const hrConfigSchema = z.object({
  /** Days of approved unpaid leave lower the next payroll run. */
  unpaidLeavePayroll: z.boolean(),
})
export type HrConfig = z.infer<typeof hrConfigSchema>

export const leaveTypeSchema = z.object({
  id: z.string(),
  /** Seeded types carry a key the screen translates; null for added ones. */
  systemKey: z.string().nullable(),
  name: z.string().nullable(),
  isPaid: z.boolean(),
  trackBalance: z.boolean(),
  /** Two decimals; null when the employee's own entitlement applies. */
  daysPerYear: z.string().nullable(),
  isActive: z.boolean(),
  sortOrder: z.number(),
})
export type LeaveType = z.infer<typeof leaveTypeSchema>

export const leaveBalanceSchema = z.object({
  leaveTypeId: z.string(),
  systemKey: z.string().nullable(),
  name: z.string().nullable(),
  isPaid: z.boolean(),
  trackBalance: z.boolean(),
  /** Null for types without a balance. */
  entitled: z.string().nullable(),
  taken: z.string(),
  pending: z.string(),
  remaining: z.string().nullable(),
})
export type LeaveBalance = z.infer<typeof leaveBalanceSchema>

const leaveStatus = z.enum(['submitted', 'approved', 'rejected', 'cancelled'])
export type LeaveStatus = z.infer<typeof leaveStatus>

export const leaveRequestSchema = z.object({
  id: z.string(),
  employeeId: z.string(),
  employeeCode: z.string(),
  employeeName: z.string(),
  leaveTypeId: z.string(),
  leaveTypeKey: z.string().nullable(),
  leaveTypeName: z.string().nullable(),
  isPaid: z.boolean(),
  startDate: z.string(),
  endDate: z.string(),
  days: z.string(),
  reason: z.string().nullable(),
  status: leaveStatus,
  requestedByUserId: z.string().nullable(),
  decidedByName: z.string().nullable(),
  decidedAt: z.number().nullable(),
  decisionNote: z.string().nullable(),
  deductInPayroll: z.boolean(),
  payrollRunId: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
})
export type LeaveRequest = z.infer<typeof leaveRequestSchema>

const periodRequest = z.object({ period, employeeId: id.optional() })
const saveRequest = z.object({
  employeeId: id,
  workDate: date,
  clockInUtc: epoch,
  clockOutUtc: epoch.nullable(),
  note: optText(200),
})
const importRequest = z.object({
  rows: z
    .array(
      z.object({
        employeeCode: z.string().min(1).max(40),
        date: z.string().max(10),
        time: z.string().max(8),
      })
    )
    .min(1)
    .max(20_000),
})

const year = z.number().int().min(2000).max(2100)
const saveTypesRequest = z.object({
  types: z
    .array(
      z.object({
        id: id.optional(),
        name: optText(60),
        isPaid: z.boolean(),
        trackBalance: z.boolean(),
        daysPerYear: decimalString('nonNegative').nullable(),
        isActive: z.boolean(),
      })
    )
    .min(1)
    .max(20),
})
const balancesRequest = z.object({ employeeId: id.optional(), year })
const entitlementRequest = z.object({
  employeeId: id,
  leaveTypeId: id,
  year,
  days: decimalString('nonNegative').nullable(),
})
const listRequestsRequest = z.object({
  employeeId: id.optional(),
  status: leaveStatus.optional(),
  year: year.optional(),
})
const createRequestRequest = z.object({
  employeeId: id.optional(),
  leaveTypeId: id,
  startDate: date,
  endDate: date,
  days: decimalString('positive'),
  reason: optText(500),
})
const decideRequestRequest = z.object({
  id,
  decision: z.enum(['approve', 'reject']),
  note: optText(500),
})

export type SaveLeaveTypesRequest = z.infer<typeof saveTypesRequest>
export type LeaveBalancesRequest = z.infer<typeof balancesRequest>
export type SetEntitlementRequest = z.infer<typeof entitlementRequest>
export type ListLeaveRequestsRequest = z.infer<typeof listRequestsRequest>
export type CreateLeaveRequest = z.infer<typeof createRequestRequest>
export type DecideLeaveRequest = z.infer<typeof decideRequestRequest>
export type AttendanceSaveRequest = z.infer<typeof saveRequest>
export type ImportPunchesRequest = z.infer<typeof importRequest>

export const hrChannels = {
  'hr:me': {
    channel: 'hr:me',
    description: "The caller's linked employee, if any",
    requestSchema: z.object({}),
    responseSchema: ok({ employee: hrEmployeeSchema.nullable() }),
  },
  'hr:listEmployeeLinks': {
    channel: 'hr:listEmployeeLinks',
    description: 'Employees with their user accounts',
    requestSchema: z.object({}),
    responseSchema: ok({ links: z.array(hrEmployeeLinkSchema) }),
  },
  'hr:setEmployeeUser': {
    channel: 'hr:setEmployeeUser',
    description: 'Link or unlink an employee and a user account',
    requestSchema: z.object({ employeeId: id, userId: id.nullable() }),
    responseSchema: ok({ link: hrEmployeeLinkSchema }),
  },
  'attendance:clockIn': {
    channel: 'attendance:clockIn',
    description: "Clock the caller's employee in for today",
    requestSchema: z.object({ note: optText(200) }),
    responseSchema: ok({ record: attendanceRecordSchema }),
  },
  'attendance:clockOut': {
    channel: 'attendance:clockOut',
    description: "Clock the caller's employee out for today",
    requestSchema: z.object({}),
    responseSchema: ok({ record: attendanceRecordSchema }),
  },
  'attendance:list': {
    channel: 'attendance:list',
    description: 'Attendance records of a month',
    requestSchema: periodRequest,
    responseSchema: ok({ records: z.array(attendanceRecordSchema) }),
  },
  'attendance:save': {
    channel: 'attendance:save',
    description: 'Correct or add a day for an employee',
    requestSchema: saveRequest,
    responseSchema: ok({ record: attendanceRecordSchema }),
  },
  'attendance:delete': {
    channel: 'attendance:delete',
    description: 'Remove an attendance record',
    requestSchema: z.object({ id }),
    responseSchema: okEmpty,
  },
  'attendance:importPunches': {
    channel: 'attendance:importPunches',
    description: 'Import punches from a fingerprint or face machine',
    requestSchema: importRequest,
    responseSchema: ok(importResult),
  },
  'attendance:monthlyReport': {
    channel: 'attendance:monthlyReport',
    description: 'Days and hours per employee for a month',
    requestSchema: periodRequest,
    responseSchema: ok({ period: z.string(), employees: z.array(attendanceReportRowSchema) }),
  },
  'hr:getConfig': {
    channel: 'hr:getConfig',
    description: 'HR settings',
    requestSchema: z.object({}),
    responseSchema: ok({ config: hrConfigSchema }),
  },
  'hr:setConfig': {
    channel: 'hr:setConfig',
    description: 'Change the HR settings',
    requestSchema: hrConfigSchema,
    responseSchema: ok({ config: hrConfigSchema }),
  },
  'leave:listTypes': {
    channel: 'leave:listTypes',
    description: 'Leave types in order',
    requestSchema: z.object({ includeInactive: z.boolean().optional() }),
    responseSchema: ok({ types: z.array(leaveTypeSchema) }),
  },
  'leave:saveTypes': {
    channel: 'leave:saveTypes',
    description: 'Save the whole list of leave types',
    requestSchema: saveTypesRequest,
    responseSchema: ok({ types: z.array(leaveTypeSchema) }),
  },
  'leave:getBalances': {
    channel: 'leave:getBalances',
    description: 'Leave balances of an employee for a year',
    requestSchema: balancesRequest,
    responseSchema: ok({
      employeeId: z.string(),
      year: z.number(),
      balances: z.array(leaveBalanceSchema),
    }),
  },
  'leave:setEntitlement': {
    channel: 'leave:setEntitlement',
    description: "Set or clear an employee's days for a year",
    requestSchema: entitlementRequest,
    responseSchema: ok({ balance: leaveBalanceSchema }),
  },
  'leave:listRequests': {
    channel: 'leave:listRequests',
    description: 'Leave requests, latest leave first',
    requestSchema: listRequestsRequest,
    responseSchema: ok({ requests: z.array(leaveRequestSchema) }),
  },
  'leave:createRequest': {
    channel: 'leave:createRequest',
    description: 'Ask for leave',
    requestSchema: createRequestRequest,
    responseSchema: ok({ request: leaveRequestSchema }),
  },
  'leave:cancelRequest': {
    channel: 'leave:cancelRequest',
    description: 'Cancel a leave request',
    requestSchema: z.object({ id }),
    responseSchema: ok({ request: leaveRequestSchema }),
  },
  'leave:decideRequest': {
    channel: 'leave:decideRequest',
    description: 'Approve or reject a leave request',
    requestSchema: decideRequestRequest,
    responseSchema: ok({ request: leaveRequestSchema }),
  },
} as const
