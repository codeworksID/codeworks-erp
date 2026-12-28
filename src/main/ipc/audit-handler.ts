/**
 * Audit log IPC handlers (plan todo 30).
 *
 * Admin-only, read-only surface over the `audit_log` table:
 *   - `audit:list`      paginated, filterable query joined to users.username
 *   - `audit:entities`  distinct entity values (drives the filter dropdown)
 *
 * Both handlers validate the inbound `sessionToken` via the auth service
 * and refuse every non-admin call with `{ ok: false, reason: 'forbidden' }`.
 * That gate lives BEFORE the SQL handler runs — the renderer cannot
 * reach the DB through this surface without an admin session, even
 * with a hand-crafted IPC payload.
 *
 * No DELETE / UPDATE path exists for audit rows by design (plan
 * invariant: tamper-evident history). The writer side stays with
 * `src/main/audit/writer.ts`; this module is read-only.
 */
import { validateSession } from '../auth/service'
import { getDb } from '../db/connection'

export interface AuditListPayload {
  sessionToken: string
  entity?: string | undefined
  action?: string | undefined
  actorUsername?: string | undefined
  fromUtc?: number | undefined
  toUtc?: number | undefined
  limit?: number | undefined
  offset?: number | undefined
}

export type AuditListFailureReason = 'forbidden' | 'invalid_session' | 'error'

interface AuditRowRaw {
  id: string
  actorUserId: string | null
  actorUsername: string | null
  entity: string
  entityId: string
  action: string
  beforeJson: string | null
  afterJson: string | null
  tsUtc: number
}

/** Build the WHERE-clause fragment + bound params from a filter payload. */
function buildWhere(payload: AuditListPayload): {
  clause: string
  params: ReadonlyArray<string | number>
} {
  const clauses: string[] = []
  const params: Array<string | number> = []
  const entity = payload.entity?.trim()
  const action = payload.action?.trim()
  const actorUsername = payload.actorUsername?.trim()

  if (entity && entity.length > 0) {
    clauses.push('a.entity = ?')
    params.push(entity)
  }
  if (action && action.length > 0) {
    clauses.push('a.action = ?')
    params.push(action)
  }
  if (actorUsername && actorUsername.length > 0) {
    // Partial, case-insensitive username match — the renderer-side
    // search box is a free-text filter, not an exact-pick dropdown.
    clauses.push('LOWER(u.username) LIKE ?')
    params.push(`%${actorUsername.toLowerCase()}%`)
  }
  if (payload.fromUtc !== undefined && payload.fromUtc > 0) {
    clauses.push('a.ts_utc >= ?')
    params.push(payload.fromUtc)
  }
  if (payload.toUtc !== undefined && payload.toUtc > 0) {
    clauses.push('a.ts_utc <= ?')
    params.push(payload.toUtc)
  }

  return {
    clause: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  }
}

export type AuditListResponse =
  | { ok: true; rows: AuditRowRaw[]; total: number }
  | { ok: false; reason: AuditListFailureReason }

/**
 * Handler for `audit:list`. Validates the session, requires admin,
 * applies the filters, paginates, and returns the rows + total count.
 */
export async function handleAuditList(payload: AuditListPayload): Promise<AuditListResponse> {
  try {
    const session = await validateSession(payload.sessionToken)
    if (!session.ok) return { ok: false, reason: 'invalid_session' }
    if (session.user.role !== 'admin') return { ok: false, reason: 'forbidden' }

    const limit = payload.limit ?? 100
    const offset = payload.offset ?? 0
    const { clause: whereClause, params } = buildWhere(payload)

    const db = getDb()

    const totalRow = db
      .prepare(
        `SELECT COUNT(*) AS n FROM audit_log a LEFT JOIN users u ON u.id = a.actor_user_id ${whereClause}`
      )
      .get(...params) as { n: number }

    const rows = db
      .prepare(
        `SELECT a.id,
                a.actor_user_id AS actorUserId,
                u.username      AS actorUsername,
                a.entity        AS entity,
                a.entity_id     AS entityId,
                a.action        AS action,
                a.before_json   AS beforeJson,
                a.after_json    AS afterJson,
                a.ts_utc        AS tsUtc
           FROM audit_log a
           LEFT JOIN users u ON u.id = a.actor_user_id
           ${whereClause}
          ORDER BY a.ts_utc DESC, a.id DESC
          LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as AuditRowRaw[]

    return { ok: true, rows, total: totalRow.n }
  } catch (err) {
    console.error('[audit:list] handler failed', err)
    return { ok: false, reason: 'error' }
  }
}

export interface AuditListEntitiesPayload {
  sessionToken: string
}

export type AuditListEntitiesResponse =
  | { ok: true; entities: string[] }
  | { ok: false; reason: AuditListFailureReason }

/**
 * Handler for `audit:entities`. Returns the distinct entity values
 * currently present in audit_log, sorted ascending. Admin-only.
 */
export async function handleAuditListEntities(
  payload: AuditListEntitiesPayload
): Promise<AuditListEntitiesResponse> {
  try {
    const session = await validateSession(payload.sessionToken)
    if (!session.ok) return { ok: false, reason: 'invalid_session' }
    if (session.user.role !== 'admin') return { ok: false, reason: 'forbidden' }

    const rows = getDb()
      .prepare('SELECT DISTINCT entity FROM audit_log ORDER BY entity ASC')
      .all() as Array<{ entity: string }>

    return { ok: true, entities: rows.map((r) => r.entity) }
  } catch (err) {
    console.error('[audit:entities] handler failed', err)
    return { ok: false, reason: 'error' }
  }
}
