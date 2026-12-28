/**
 * Who may see a CRM record (design D4). Staff see only what they own or
 * are assigned; admins see everything. A record the caller may not see is
 * reported exactly like a missing one, so nobody can probe for ids.
 */
import type Database from 'better-sqlite3'
import { getCurrentActor } from '../auth/actor-context'
import { isCompanyMember } from '../db/company-pool'
import { CrmError, invalid, notFound } from './errors'

export interface Viewer {
  userId: string | null
  admin: boolean
}

/** Outside an IPC call there is no actor and nobody to restrict. */
export function currentViewer(): Viewer {
  const actor = getCurrentActor()
  return { userId: actor?.userId ?? null, admin: actor === null || actor.role === 'admin' }
}

export const nowUtc = () => Math.floor(Date.now() / 1000)

/** Trimmed text; empty becomes null. */
export function clean(value: string | null | undefined): string | null {
  const text = value?.trim() ?? ''
  return text === '' ? null : text
}

/** The stored value when the field was omitted, the new one otherwise. */
export function patch<T>(given: T | undefined, stored: T): T {
  return given === undefined ? stored : given
}

/** Binds `me` and `admin` for the visibility conditions below. */
export const viewerParams = (v: Viewer) => ({ me: v.userId, admin: v.admin ? 1 : 0 })

export const LEAD_VISIBLE = '(l.deleted_at IS NULL AND (@admin = 1 OR l.owner_user_id = @me))'
export const DEAL_VISIBLE = '(d.deleted_at IS NULL AND (@admin = 1 OR d.owner_user_id = @me))'
/** `a` joined with its lead `l` and deal `d`. */
export const ACTIVITY_VISIBLE = `((a.lead_id IS NULL OR l.deleted_at IS NULL)
  AND (a.deal_id IS NULL OR d.deleted_at IS NULL)
  AND (@admin = 1 OR a.assigned_user_id = @me OR l.owner_user_id = @me OR d.owner_user_id = @me))`

export function requireVisibleLead(
  db: Database.Database,
  v: Viewer,
  id: string
): { status: string; customer_id: string | null } {
  const row = db
    .prepare(`SELECT l.status, l.customer_id FROM crm_leads l WHERE l.id = @id AND ${LEAD_VISIBLE}`)
    .get({ id, ...viewerParams(v) }) as { status: string; customer_id: string | null } | undefined
  if (!row) throw notFound('lead', id)
  return row
}

export function requireVisibleDeal(
  db: Database.Database,
  v: Viewer,
  id: string
): { status: string } {
  const row = db
    .prepare(`SELECT d.status FROM crm_deals d WHERE d.id = @id AND ${DEAL_VISIBLE}`)
    .get({ id, ...viewerParams(v) }) as { status: string } | undefined
  if (!row) throw notFound('deal', id)
  return row
}

export function requireVisibleActivity(db: Database.Database, v: Viewer, id: string): void {
  const row = db
    .prepare(
      `SELECT a.id FROM crm_activities a
       LEFT JOIN crm_leads l ON l.id = a.lead_id LEFT JOIN crm_deals d ON d.id = a.deal_id
       WHERE a.id = @id AND ${ACTIVITY_VISIBLE}`
    )
    .get({ id, ...viewerParams(v) })
  if (!row) throw notFound('activity', id)
}

/** Only an admin may name somebody else; the user must exist and be active. */
export function checkUser(
  db: Database.Database,
  v: Viewer,
  userId: string,
  as: 'owner' | 'assignee'
): void {
  if (!v.admin && userId !== v.userId) {
    throw new CrmError('FORBIDDEN', `crm_${as}_forbidden`)
  }
  const row = db
    .prepare('SELECT id FROM users WHERE id = ? AND is_active = 1 AND deleted_at IS NULL')
    .get(userId)
  if (!row || !isCompanyMember(userId)) throw invalid(`${as}_not_found: ${userId}`)
}

export function checkCustomer(db: Database.Database, customerId: string): void {
  const row = db
    .prepare('SELECT id FROM customers WHERE id = ? AND deleted_at IS NULL')
    .get(customerId)
  if (!row) throw invalid(`customer_not_found: ${customerId}`)
}

export function checkSellableItem(db: Database.Database, itemId: string): void {
  const row = db
    .prepare('SELECT id FROM items WHERE id = ? AND deleted_at IS NULL AND is_active = 1')
    .get(itemId)
  if (!row) throw invalid(`item_not_found: ${itemId}`)
}
