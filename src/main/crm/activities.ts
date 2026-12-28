/** Calls, meetings and tasks with a due time (design D7a). */
import type {
  CrmActivity,
  ListActivitiesRequest,
  SaveActivityRequest,
} from '@shared/ipc-modules/crm'
import type Database from 'better-sqlite3'
import { nanoid } from 'nanoid'
import { audit } from '../audit/writer'
import { getDb } from '../db/connection'
import { invalid, notFound } from './errors'
import {
  ACTIVITY_VISIBLE,
  checkUser,
  clean,
  currentViewer,
  nowUtc,
  patch,
  requireVisibleActivity,
  requireVisibleDeal,
  requireVisibleLead,
  type Viewer,
  viewerParams,
} from './visibility'

interface ActivityRow {
  id: string
  kind: CrmActivity['kind']
  subject: string
  note: string | null
  due_at_utc: number
  remind_at_utc: number | null
  lead_id: string | null
  deal_id: string | null
  related_label: string | null
  assigned_user_id: string
  assigned_name: string
  done_at: number | null
  created_at: number
  updated_at: number
}

const ACTIVITY_SELECT = `SELECT a.id, a.kind, a.subject, a.note, a.due_at_utc, a.remind_at_utc,
    a.lead_id, a.deal_id, COALESCE(l.contact_name, d.title) AS related_label, a.assigned_user_id,
    COALESCE(u.display_name, u.username) AS assigned_name, a.done_at, a.created_at, a.updated_at
  FROM crm_activities a JOIN users u ON u.id = a.assigned_user_id
  LEFT JOIN crm_leads l ON l.id = a.lead_id LEFT JOIN crm_deals d ON d.id = a.deal_id`

function toActivity(r: ActivityRow): CrmActivity {
  return {
    id: r.id,
    kind: r.kind,
    subject: r.subject,
    note: r.note,
    dueAtUtc: r.due_at_utc,
    remindAtUtc: r.remind_at_utc,
    leadId: r.lead_id,
    dealId: r.deal_id,
    relatedLabel: r.related_label,
    assignedUserId: r.assigned_user_id,
    assignedName: r.assigned_name,
    doneAt: r.done_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function readActivity(db: Database.Database, id: string): CrmActivity {
  const row = db.prepare(`${ACTIVITY_SELECT} WHERE a.id = ?`).get(id) as ActivityRow | undefined
  if (!row) throw notFound('activity', id)
  return toActivity(row)
}

/** Every activity of a deal the caller was already allowed to read. */
export function listForDeal(db: Database.Database, dealId: string): CrmActivity[] {
  const rows = db
    .prepare(`${ACTIVITY_SELECT} WHERE a.deal_id = ? ORDER BY a.due_at_utc, a.rowid`)
    .all(dealId) as ActivityRow[]
  return rows.map(toActivity)
}

export function listActivities(input: ListActivitiesRequest): CrmActivity[] {
  const db = getDb()
  const viewer = currentViewer()
  if (input.leadId !== undefined) requireVisibleLead(db, viewer, input.leadId)
  if (input.dealId !== undefined) requireVisibleDeal(db, viewer, input.dealId)
  // Naming somebody else shows a staff user nothing, not even shared rows.
  if (!viewer.admin && input.assignedUserId !== undefined && input.assignedUserId !== viewer.userId)
    return []
  const rows = db
    .prepare(
      `${ACTIVITY_SELECT} WHERE ${ACTIVITY_VISIBLE}
         AND (@lead IS NULL OR a.lead_id = @lead)
         AND (@deal IS NULL OR a.deal_id = @deal)
         AND (@assignee IS NULL OR a.assigned_user_id = @assignee)
         AND (@open IS NULL OR (a.done_at IS NULL) = @open)
       ORDER BY a.due_at_utc, a.rowid`
    )
    .all({
      ...viewerParams(viewer),
      lead: input.leadId ?? null,
      deal: input.dealId ?? null,
      assignee: input.assignedUserId ?? null,
      open: input.open === undefined ? null : input.open ? 1 : 0,
    }) as ActivityRow[]
  return rows.map(toActivity)
}

function auditActivity(
  viewer: Viewer,
  action: 'create' | 'update' | 'delete',
  id: string,
  before: CrmActivity | null,
  after?: CrmActivity
): void {
  audit({
    actorUserId: viewer.userId,
    entity: 'crm_activity',
    entityId: id,
    action,
    ...(before === null ? {} : { before }),
    ...(after === undefined ? {} : { after }),
  })
}

export function saveActivity(input: SaveActivityRequest): CrmActivity {
  const db = getDb()
  const viewer = currentViewer()
  if (input.id !== undefined) requireVisibleActivity(db, viewer, input.id)
  if (input.assignedUserId !== undefined) checkUser(db, viewer, input.assignedUserId, 'assignee')
  const before = input.id === undefined ? null : readActivity(db, input.id)
  const leadId = patch(input.leadId, before?.leadId ?? null)
  const dealId = patch(input.dealId, before?.dealId ?? null)
  if (leadId !== null && dealId !== null) throw invalid('activity_one_target')
  if (input.leadId != null) requireVisibleLead(db, viewer, input.leadId)
  if (input.dealId != null) requireVisibleDeal(db, viewer, input.dealId)
  const remindAtUtc = patch(input.remindAtUtc, before?.remindAtUtc ?? null)
  if (remindAtUtc !== null && remindAtUtc > input.dueAtUtc) throw invalid('remind_after_due')
  const assignee = input.assignedUserId ?? before?.assignedUserId ?? viewer.userId
  if (assignee === null) throw invalid('assignee_not_found: ')

  const id = before?.id ?? nanoid()
  const values = {
    id,
    kind: input.kind,
    subject: input.subject.trim(),
    note: input.note === undefined ? (before?.note ?? null) : clean(input.note),
    dueAtUtc: input.dueAtUtc,
    remindAtUtc,
    leadId,
    dealId,
    assignee,
    now: nowUtc(),
  }
  return db.transaction(() => {
    if (before === null) {
      db.prepare(
        `INSERT INTO crm_activities (id, kind, subject, note, due_at_utc, remind_at_utc, lead_id,
           deal_id, assigned_user_id, created_by_user_id, created_at, updated_at)
         VALUES (@id, @kind, @subject, @note, @dueAtUtc, @remindAtUtc, @leadId,
           @dealId, @assignee, @actor, @now, @now)`
      ).run({ ...values, actor: viewer.userId })
    } else {
      db.prepare(
        `UPDATE crm_activities SET kind = @kind, subject = @subject, note = @note,
           due_at_utc = @dueAtUtc, remind_at_utc = @remindAtUtc, lead_id = @leadId,
           deal_id = @dealId, assigned_user_id = @assignee, updated_at = @now WHERE id = @id`
      ).run(values)
    }
    const after = readActivity(db, id)
    auditActivity(viewer, before === null ? 'create' : 'update', id, before, after)
    return after
  })()
}

export function completeActivity(input: { id: string; done: boolean }): CrmActivity {
  const db = getDb()
  const viewer = currentViewer()
  requireVisibleActivity(db, viewer, input.id)
  const now = nowUtc()
  return db.transaction(() => {
    const before = readActivity(db, input.id)
    db.prepare('UPDATE crm_activities SET done_at = ?, updated_at = ? WHERE id = ?').run(
      input.done ? now : null,
      now,
      input.id
    )
    const after = readActivity(db, input.id)
    auditActivity(viewer, 'update', input.id, before, after)
    return after
  })()
}

export function deleteActivity(id: string): void {
  const db = getDb()
  const viewer = currentViewer()
  requireVisibleActivity(db, viewer, id)
  db.transaction(() => {
    const before = readActivity(db, id)
    db.prepare('DELETE FROM crm_activities WHERE id = ?').run(id)
    auditActivity(viewer, 'delete', id, before)
  })()
}
