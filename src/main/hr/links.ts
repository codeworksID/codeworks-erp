/** Which user account belongs to which employee (design D9). */
import type { HrEmployeeLink } from '@shared/ipc-modules/hr'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { isCompanyMember } from '../db/company-pool'
import { getDb } from '../db/connection'
import { requireEmployee } from './actor'
import { HrError } from './errors'

interface LinkRow {
  employee_id: string
  code: string
  name: string
  is_active: number
  user_id: string | null
  username: string | null
  user_display_name: string | null
}

const LINK_SELECT = `SELECT e.id AS employee_id, e.code, e.name, e.is_active, u.id AS user_id,
    u.username, COALESCE(u.display_name, u.username) AS user_display_name
  FROM employees e LEFT JOIN hr_employee_users hu ON hu.employee_id = e.id
  LEFT JOIN users u ON u.id = hu.user_id`

function toLink(r: LinkRow): HrEmployeeLink {
  return {
    employeeId: r.employee_id,
    employeeCode: r.code,
    employeeName: r.name,
    isActive: r.is_active === 1,
    userId: r.user_id,
    username: r.username,
    userDisplayName: r.user_display_name,
  }
}

export function listEmployeeLinks(): HrEmployeeLink[] {
  return (getDb().prepare(`${LINK_SELECT} ORDER BY e.code`).all() as LinkRow[]).map(toLink)
}

export function setEmployeeUser(input: {
  employeeId: string
  userId: string | null
}): HrEmployeeLink {
  const db = getDb()
  const { employeeId, userId } = input
  requireEmployee(employeeId)
  if (userId !== null) {
    const user = db.prepare('SELECT id FROM users WHERE id = ? AND deleted_at IS NULL').get(userId)
    if (!user || !isCompanyMember(userId)) {
      throw new HrError('HR_NOT_FOUND', `user_not_found: ${userId}`)
    }
    const taken = db
      .prepare('SELECT employee_id FROM hr_employee_users WHERE user_id = ? AND employee_id <> ?')
      .get(userId, employeeId)
    if (taken) throw new HrError('HR_CONFLICT', `user_already_linked: ${userId}`)
  }
  return db.transaction(() => {
    const read = () =>
      toLink(db.prepare(`${LINK_SELECT} WHERE e.id = ?`).get(employeeId) as LinkRow)
    const before = read().userId
    if (userId === null) {
      db.prepare('DELETE FROM hr_employee_users WHERE employee_id = ?').run(employeeId)
    } else if (userId !== before) {
      db.prepare(
        `INSERT INTO hr_employee_users (employee_id, user_id, created_at) VALUES (?, ?, ?)
         ON CONFLICT (employee_id) DO UPDATE SET user_id = excluded.user_id,
           created_at = excluded.created_at`
      ).run(employeeId, userId, Math.floor(Date.now() / 1000))
    }
    audit({
      actorUserId: getCurrentActorUserId(),
      entity: 'employee_user',
      entityId: employeeId,
      action: 'save',
      before: { userId: before },
      after: { userId },
    })
    return read()
  })()
}
