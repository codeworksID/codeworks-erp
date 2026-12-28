/** Pipeline stages (design D5). Stages are switched off, never deleted. */
import type { CrmStage, SaveStagesRequest } from '@shared/ipc-modules/crm'
import { nanoid } from 'nanoid'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'
import { conflict, invalid } from './errors'
import { clean, nowUtc } from './visibility'

interface StageRow {
  id: string
  system_key: string | null
  name: string | null
  sort_order: number
  is_active: number
  open_deals: number
}

export function listStages(input: { includeInactive?: boolean | undefined } = {}): CrmStage[] {
  const rows = getDb()
    .prepare(
      `SELECT s.id, s.system_key, s.name, s.sort_order, s.is_active,
              (SELECT COUNT(*) FROM crm_deals d
               WHERE d.stage_id = s.id AND d.status = 'open' AND d.deleted_at IS NULL) AS open_deals
       FROM crm_stages s WHERE ? = 1 OR s.is_active = 1 ORDER BY s.sort_order, s.rowid`
    )
    .all(input.includeInactive ? 1 : 0) as StageRow[]
  return rows.map((r) => ({
    id: r.id,
    systemKey: r.system_key,
    name: r.name,
    sortOrder: r.sort_order,
    isActive: r.is_active === 1,
    openDeals: r.open_deals,
  }))
}

export function saveStages(input: SaveStagesRequest): CrmStage[] {
  const db = getDb()
  const before = listStages({ includeInactive: true })
  const stored = new Map(before.map((s) => [s.id, s]))

  for (const s of input.stages) {
    if (s.id !== undefined && !stored.has(s.id)) throw invalid(`stage_not_found: ${s.id}`)
  }
  const given = new Set<string>()
  for (const s of input.stages) {
    if (s.id === undefined) continue
    if (given.has(s.id)) throw invalid(`stage_duplicate: ${s.id}`)
    given.add(s.id)
  }
  const missing = before.find((s) => !given.has(s.id))
  if (missing) throw invalid(`stage_missing: ${missing.id}`)
  if (input.stages.some((s) => s.id === undefined && clean(s.name) === null)) {
    throw invalid('stage_name_required')
  }
  if (!input.stages.some((s) => s.isActive)) throw invalid('stage_none_active')
  for (const s of input.stages) {
    const old = s.id === undefined ? undefined : stored.get(s.id)
    if (old?.isActive && !s.isActive && old.openDeals > 0) {
      throw conflict(`stage_in_use: ${old.id}`)
    }
  }

  const now = nowUtc()
  return db.transaction(() => {
    const update = db.prepare(
      'UPDATE crm_stages SET name = ?, sort_order = ?, is_active = ?, updated_at = ? WHERE id = ?'
    )
    const insert = db.prepare(
      `INSERT INTO crm_stages (id, system_key, name, sort_order, is_active, created_at, updated_at)
       VALUES (?, NULL, ?, ?, ?, ?, ?)`
    )
    input.stages.forEach((s, i) => {
      const active = s.isActive ? 1 : 0
      if (s.id === undefined) insert.run(nanoid(), clean(s.name), i, active, now, now)
      else update.run(clean(s.name), i, active, now, s.id)
    })
    const after = listStages({ includeInactive: true })
    audit({
      actorUserId: getCurrentActorUserId(),
      entity: 'crm_stages',
      entityId: 'crm_stages',
      action: 'save',
      before,
      after,
    })
    return after
  })()
}
