/** The caller of an HR channel and the employee linked to them (design D4). */
import type { HrEmployee } from '@shared/ipc-modules/hr'
import { getCurrentActor } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { HrError } from './errors'

/** Admin role, or no actor at all (boot, direct service calls). */
export function callerIsAdmin(): boolean {
  const actor = getCurrentActor()
  return actor === null || actor.role === 'admin'
}

/** The caller's linked employee, when that employee is active. */
export function myEmployee(): HrEmployee | null {
  const actor = getCurrentActor()
  if (actor === null) return null
  const row = getDb()
    .prepare(
      `SELECT e.id, e.code, e.name, e.position
       FROM hr_employee_users hu JOIN employees e ON e.id = hu.employee_id
       WHERE hu.user_id = ? AND e.is_active = 1`
    )
    .get(actor.userId) as HrEmployee | undefined
  return row ?? null
}

export function requireMyEmployee(): HrEmployee {
  const employee = myEmployee()
  if (employee === null) throw new HrError('HR_NO_EMPLOYEE_LINK', 'no_employee_link')
  return employee
}

export function requireEmployee(id: string): void {
  if (!getDb().prepare('SELECT id FROM employees WHERE id = ?').get(id)) {
    throw new HrError('HR_NOT_FOUND', `employee_not_found: ${id}`)
  }
}
