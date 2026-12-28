/**
 * Handlers for employee links and the HR setting (`hr:`), attendance
 * (`attendance:`) and leave (`leave:`).
 * Admin-only channels are refused by the gate; the self-service ones
 * resolve the caller's own employee in the service.
 */
import { myEmployee } from '../hr/actor'
import {
  clockIn,
  clockOut,
  deleteAttendance,
  importPunches,
  listAttendance,
  monthlyReport,
  saveAttendance,
} from '../hr/attendance'
import { getHrConfig, setHrConfig } from '../hr/config'
import {
  cancelLeaveRequest,
  createLeaveRequest,
  decideLeaveRequest,
  getLeaveBalances,
  listLeaveRequests,
  listLeaveTypes,
  saveLeaveTypes,
  setLeaveEntitlement,
} from '../hr/leave'
import { listEmployeeLinks, setEmployeeUser } from '../hr/links'

// biome-ignore lint/suspicious/noExplicitAny: each request was zod-validated against its channel.
type Req = any
type Wrap = (fn: (d: Req) => unknown) => unknown

export function hrHandlers(wrap: Wrap): Record<string, unknown> {
  return {
    'hr:me': wrap(() => ({ ok: true, employee: myEmployee() })),
    'hr:listEmployeeLinks': wrap(() => ({ ok: true, links: listEmployeeLinks() })),
    'hr:setEmployeeUser': wrap((d: Req) => ({ ok: true, link: setEmployeeUser(d) })),
    'attendance:clockIn': wrap((d: Req) => ({ ok: true, record: clockIn(d) })),
    'attendance:clockOut': wrap(() => ({ ok: true, record: clockOut() })),
    'attendance:list': wrap((d: Req) => ({ ok: true, records: listAttendance(d) })),
    'attendance:save': wrap((d: Req) => ({ ok: true, record: saveAttendance(d) })),
    'attendance:delete': wrap((d: Req) => {
      deleteAttendance(d.id)
      return { ok: true }
    }),
    'attendance:importPunches': wrap((d: Req) => ({ ok: true, ...importPunches(d) })),
    'attendance:monthlyReport': wrap((d: Req) => ({ ok: true, ...monthlyReport(d) })),
    'hr:getConfig': wrap(() => ({ ok: true, config: getHrConfig() })),
    'hr:setConfig': wrap((d: Req) => ({ ok: true, config: setHrConfig(d) })),
    'leave:listTypes': wrap((d: Req) => ({ ok: true, types: listLeaveTypes(d) })),
    'leave:saveTypes': wrap((d: Req) => ({ ok: true, types: saveLeaveTypes(d) })),
    'leave:getBalances': wrap((d: Req) => ({ ok: true, ...getLeaveBalances(d) })),
    'leave:setEntitlement': wrap((d: Req) => ({ ok: true, balance: setLeaveEntitlement(d) })),
    'leave:listRequests': wrap((d: Req) => ({ ok: true, requests: listLeaveRequests(d) })),
    'leave:createRequest': wrap((d: Req) => ({ ok: true, request: createLeaveRequest(d) })),
    'leave:cancelRequest': wrap((d: Req) => ({ ok: true, request: cancelLeaveRequest(d.id) })),
    'leave:decideRequest': wrap((d: Req) => ({ ok: true, request: decideLeaveRequest(d) })),
  }
}
