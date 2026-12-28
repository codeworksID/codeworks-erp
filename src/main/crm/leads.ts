/** Leads (design D6). */
import type { CrmLead, ListLeadsRequest, SaveLeadRequest } from '@shared/ipc-modules/crm'
import { nanoid } from 'nanoid'
import { audit } from '../audit/writer'
import { getDb } from '../db/connection'
import { conflict, invalid, notFound } from './errors'
import {
  checkCustomer,
  checkUser,
  clean,
  currentViewer,
  LEAD_VISIBLE,
  nowUtc,
  patch,
  requireVisibleLead,
  viewerParams,
} from './visibility'

interface LeadRow {
  id: string
  contact_name: string
  company: string | null
  email: string | null
  phone: string | null
  source: string | null
  status: CrmLead['status']
  customer_id: string | null
  customer_name: string | null
  owner_user_id: string
  owner_name: string
  note: string | null
  open_deals: number
  created_at: number
  updated_at: number
}

const LEAD_SELECT = `SELECT l.id, l.contact_name, l.company, l.email, l.phone, l.source, l.status,
    l.customer_id, c.name AS customer_name, l.owner_user_id,
    COALESCE(u.display_name, u.username) AS owner_name, l.note,
    (SELECT COUNT(*) FROM crm_deals d
     WHERE d.lead_id = l.id AND d.status = 'open' AND d.deleted_at IS NULL) AS open_deals,
    l.created_at, l.updated_at
  FROM crm_leads l JOIN users u ON u.id = l.owner_user_id
  LEFT JOIN customers c ON c.id = l.customer_id`

function toLead(r: LeadRow): CrmLead {
  return {
    id: r.id,
    contactName: r.contact_name,
    company: r.company,
    email: r.email,
    phone: r.phone,
    source: r.source,
    status: r.status,
    customerId: r.customer_id,
    customerName: r.customer_name,
    ownerUserId: r.owner_user_id,
    ownerName: r.owner_name,
    note: r.note,
    openDeals: r.open_deals,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function readLead(id: string): CrmLead {
  const row = getDb().prepare(`${LEAD_SELECT} WHERE l.id = ?`).get(id) as LeadRow | undefined
  if (!row) throw notFound('lead', id)
  return toLead(row)
}

export function listLeads(input: ListLeadsRequest): CrmLead[] {
  const search = clean(input.search)
  const rows = getDb()
    .prepare(
      `${LEAD_SELECT} WHERE ${LEAD_VISIBLE}
         AND (@status IS NULL OR l.status = @status)
         AND (@owner IS NULL OR l.owner_user_id = @owner)
         AND (@search IS NULL OR instr(lower(l.contact_name), lower(@search)) > 0
              OR instr(lower(l.company), lower(@search)) > 0
              OR instr(lower(l.email), lower(@search)) > 0)
       ORDER BY l.created_at DESC, l.rowid DESC`
    )
    .all({
      ...viewerParams(currentViewer()),
      status: input.status ?? null,
      owner: input.ownerUserId ?? null,
      search,
    }) as LeadRow[]
  return rows.map(toLead)
}

export function saveLead(input: SaveLeadRequest): CrmLead {
  const db = getDb()
  const viewer = currentViewer()
  if (input.id !== undefined) requireVisibleLead(db, viewer, input.id)
  if (input.ownerUserId !== undefined) checkUser(db, viewer, input.ownerUserId, 'owner')
  if (input.customerId != null) checkCustomer(db, input.customerId)
  const before = input.id === undefined ? null : readLead(input.id)
  if (before?.status === 'converted' && input.status !== undefined) {
    throw conflict(`lead_converted: ${before.id}`)
  }
  const owner = input.ownerUserId ?? before?.ownerUserId ?? viewer.userId
  if (owner === null) throw invalid('owner_not_found: ')

  const now = nowUtc()
  const id = before?.id ?? nanoid()
  const cell = (given: string | null | undefined, stored: string | null | undefined) =>
    patch(given === undefined ? undefined : clean(given), stored ?? null)
  const values = {
    id,
    contactName: input.contactName.trim(),
    company: cell(input.company, before?.company),
    email: cell(input.email, before?.email),
    phone: cell(input.phone, before?.phone),
    source: cell(input.source, before?.source),
    status: input.status ?? before?.status ?? 'new',
    customerId: patch(input.customerId, before?.customerId ?? null),
    owner,
    note: cell(input.note, before?.note),
    actor: viewer.userId,
    now,
  }
  return db.transaction(() => {
    if (before === null) {
      db.prepare(
        `INSERT INTO crm_leads (id, contact_name, company, email, phone, source, status, customer_id,
           owner_user_id, note, created_by_user_id, created_at, updated_at)
         VALUES (@id, @contactName, @company, @email, @phone, @source, @status, @customerId,
           @owner, @note, @actor, @now, @now)`
      ).run(values)
    } else {
      db.prepare(
        `UPDATE crm_leads SET contact_name = @contactName, company = @company, email = @email,
           phone = @phone, source = @source, status = @status, customer_id = @customerId,
           owner_user_id = @owner, note = @note, updated_at = @now WHERE id = @id`
      ).run(values)
    }
    const after = readLead(id)
    audit({
      actorUserId: viewer.userId,
      entity: 'crm_lead',
      entityId: id,
      action: before === null ? 'create' : 'update',
      ...(before === null ? {} : { before }),
      after,
    })
    return after
  })()
}

export function deleteLead(id: string): void {
  const db = getDb()
  const viewer = currentViewer()
  requireVisibleLead(db, viewer, id)
  const before = readLead(id)
  if (before.openDeals > 0) throw conflict(`lead_has_open_deals: ${id}`)
  const now = nowUtc()
  db.transaction(() => {
    db.prepare('UPDATE crm_leads SET deleted_at = ?, updated_at = ? WHERE id = ?').run(now, now, id)
    audit({
      actorUserId: viewer.userId,
      entity: 'crm_lead',
      entityId: id,
      action: 'delete',
      before,
    })
  })()
}
