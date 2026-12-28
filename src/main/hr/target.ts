/**
 * Whose leave or expenses a call is about (design D4). Staff act for their
 * own linked employee only; admins may name anybody.
 */
import { getDb } from '../db/connection'
import { callerIsAdmin, myEmployee, requireMyEmployee } from './actor'
import { HrError } from './errors'

export interface EmployeeRef {
  id: string
  code: string
  name: string
}

/** The named employee, or the caller's own when none is named. */
export function resolveTargetEmployee(
  employeeId: string | undefined,
  opts: { requireActive: boolean }
): EmployeeRef {
  if (employeeId === undefined) {
    const { id, code, name } = requireMyEmployee()
    return { id, code, name }
  }
  if (!callerIsAdmin() && requireMyEmployee().id !== employeeId) {
    throw new HrError('FORBIDDEN', 'hr_employee_forbidden')
  }
  const row = getDb()
    .prepare('SELECT id, code, name, is_active FROM employees WHERE id = ?')
    .get(employeeId) as (EmployeeRef & { is_active: number }) | undefined
  if (!row || (opts.requireActive && row.is_active !== 1)) {
    throw new HrError('HR_NOT_FOUND', `employee_not_found: ${employeeId}`)
  }
  return { id: row.id, code: row.code, name: row.name }
}

/** The employee a list is limited to; null means all of them (admins). */
export function listScope(employeeId: string | undefined): string | null {
  if (employeeId === undefined && callerIsAdmin()) return null
  return resolveTargetEmployee(employeeId, { requireActive: false }).id
}

/** Admins may see everybody's records, staff those of their own employee. */
export function mayAccessEmployee(employeeId: string): boolean {
  return callerIsAdmin() || myEmployee()?.id === employeeId
}
