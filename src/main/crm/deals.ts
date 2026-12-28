/** Deals (design D7) and winning one (design D8). */
import type {
  CrmDeal,
  CrmDealDetail,
  CrmDealLine,
  ListDealsRequest,
  SaveDealRequest,
} from '@shared/ipc-modules/crm'
import type Database from 'better-sqlite3'
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import { audit } from '../audit/writer'
import { getDb } from '../db/connection'
import { createCustomer } from '../masters/service'
import { baseCurrency } from '../region/service'
import { createQuote } from '../sales/service'
import { listForDeal } from './activities'
import { conflict, invalid, notFound } from './errors'
import {
  checkCustomer,
  checkSellableItem,
  checkUser,
  clean,
  currentViewer,
  DEAL_VISIBLE,
  nowUtc,
  patch,
  requireVisibleDeal,
  requireVisibleLead,
  type Viewer,
  viewerParams,
} from './visibility'

interface DealRow {
  id: string
  title: string
  lead_id: string | null
  lead_name: string | null
  customer_id: string | null
  customer_name: string | null
  stage_id: string
  stage_key: string | null
  stage_name: string | null
  status: CrmDeal['status']
  expected_value: string
  expected_close_date: string | null
  probability: number
  lost_reason: string | null
  quote_id: string | null
  quote_number: string | null
  closed_at: number | null
  owner_user_id: string
  owner_name: string
  note: string | null
  created_at: number
  updated_at: number
}

const DEAL_SELECT = `SELECT d.id, d.title, d.lead_id, l.contact_name AS lead_name, d.customer_id,
    c.name AS customer_name, d.stage_id, s.system_key AS stage_key, s.name AS stage_name, d.status,
    d.expected_value, d.expected_close_date, d.probability, d.lost_reason, d.quote_id,
    q.document_number AS quote_number, d.closed_at, d.owner_user_id,
    COALESCE(u.display_name, u.username) AS owner_name, d.note, d.created_at, d.updated_at
  FROM crm_deals d JOIN crm_stages s ON s.id = d.stage_id JOIN users u ON u.id = d.owner_user_id
  LEFT JOIN crm_leads l ON l.id = d.lead_id
  LEFT JOIN customers c ON c.id = d.customer_id
  LEFT JOIN sales_quotes q ON q.id = d.quote_id`

const dec4 = (value: Decimal.Value) =>
  new Decimal(value).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4)

function toDeal(r: DealRow): CrmDeal {
  return {
    id: r.id,
    title: r.title,
    leadId: r.lead_id,
    leadName: r.lead_name,
    customerId: r.customer_id,
    customerName: r.customer_name,
    stageId: r.stage_id,
    stageKey: r.stage_key,
    stageName: r.stage_name,
    status: r.status,
    expectedValue: dec4(r.expected_value),
    expectedCloseDate: r.expected_close_date,
    probability: r.probability,
    lostReason: r.lost_reason,
    quoteId: r.quote_id,
    quoteNumber: r.quote_number,
    closedAt: r.closed_at,
    ownerUserId: r.owner_user_id,
    ownerName: r.owner_name,
    note: r.note,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function readDeal(db: Database.Database, id: string): CrmDeal {
  const row = db.prepare(`${DEAL_SELECT} WHERE d.id = ?`).get(id) as DealRow | undefined
  if (!row) throw notFound('deal', id)
  return toDeal(row)
}

function readLines(db: Database.Database, dealId: string): CrmDealLine[] {
  const rows = db
    .prepare(
      `SELECT dl.id, dl.item_id, i.sku, i.name AS item_name, dl.qty, dl.unit_price, dl.tax_rate
       FROM crm_deal_lines dl JOIN items i ON i.id = dl.item_id
       WHERE dl.deal_id = ? ORDER BY dl.sort_order`
    )
    .all(dealId) as Array<{
    id: string
    item_id: string
    sku: string
    item_name: string
    qty: string
    unit_price: string
    tax_rate: string
  }>
  return rows.map((r) => ({
    id: r.id,
    itemId: r.item_id,
    sku: r.sku,
    itemName: r.item_name,
    qty: dec4(r.qty),
    unitPrice: dec4(r.unit_price),
    taxRate: dec4(r.tax_rate),
    lineTotal: dec4(new Decimal(r.qty).mul(r.unit_price)),
  }))
}

function auditDeal(
  viewer: Viewer,
  action: 'create' | 'update' | 'delete',
  id: string,
  before: unknown,
  after?: unknown
): void {
  audit({
    actorUserId: viewer.userId,
    entity: 'crm_deal',
    entityId: id,
    action,
    ...(before === null ? {} : { before }),
    ...(after === undefined ? {} : { after }),
  })
}

function requireActiveStage(db: Database.Database, stageId: string): void {
  const row = db.prepare('SELECT id FROM crm_stages WHERE id = ? AND is_active = 1').get(stageId)
  if (!row) throw invalid(`stage_not_found: ${stageId}`)
}

function firstActiveStage(db: Database.Database): string {
  const row = db
    .prepare('SELECT id FROM crm_stages WHERE is_active = 1 ORDER BY sort_order, rowid LIMIT 1')
    .get() as { id: string } | undefined
  if (!row) throw invalid('stage_none_active')
  return row.id
}

export function listDeals(input: ListDealsRequest): CrmDeal[] {
  const rows = getDb()
    .prepare(
      `${DEAL_SELECT} WHERE ${DEAL_VISIBLE}
         AND (@status IS NULL OR d.status = @status)
         AND (@stage IS NULL OR d.stage_id = @stage)
         AND (@owner IS NULL OR d.owner_user_id = @owner)
         AND (@lead IS NULL OR d.lead_id = @lead)
       ORDER BY d.created_at DESC, d.rowid DESC`
    )
    .all({
      ...viewerParams(currentViewer()),
      status: input.status ?? null,
      stage: input.stageId ?? null,
      owner: input.ownerUserId ?? null,
      lead: input.leadId ?? null,
    }) as DealRow[]
  return rows.map(toDeal)
}

function detail(db: Database.Database, id: string): CrmDealDetail {
  return { ...readDeal(db, id), lines: readLines(db, id), activities: listForDeal(db, id) }
}

export function getDeal(id: string): CrmDealDetail {
  const db = getDb()
  requireVisibleDeal(db, currentViewer(), id)
  return detail(db, id)
}

export function saveDeal(input: SaveDealRequest): CrmDealDetail {
  const db = getDb()
  const viewer = currentViewer()
  if (input.id !== undefined && requireVisibleDeal(db, viewer, input.id).status !== 'open') {
    throw conflict(`deal_not_open: ${input.id}`)
  }
  if (input.ownerUserId !== undefined) checkUser(db, viewer, input.ownerUserId, 'owner')
  let convertsLead = false
  if (input.leadId != null) {
    const { status } = requireVisibleLead(db, viewer, input.leadId)
    if (status === 'disqualified') throw conflict(`lead_disqualified: ${input.leadId}`)
    convertsLead = status !== 'converted'
  }
  if (input.customerId != null) checkCustomer(db, input.customerId)
  if (input.stageId !== undefined) requireActiveStage(db, input.stageId)
  for (const line of input.lines ?? []) checkSellableItem(db, line.itemId)

  const before =
    input.id === undefined ? null : { ...readDeal(db, input.id), lines: readLines(db, input.id) }
  const owner = input.ownerUserId ?? before?.ownerUserId ?? viewer.userId
  if (owner === null) throw invalid('owner_not_found: ')
  const now = nowUtc()
  const id = before?.id ?? nanoid()
  const values = {
    id,
    title: input.title.trim(),
    leadId: patch(input.leadId, before?.leadId ?? null),
    customerId: patch(input.customerId, before?.customerId ?? null),
    stageId: input.stageId ?? before?.stageId ?? firstActiveStage(db),
    expectedValue: dec4(input.expectedValue ?? before?.expectedValue ?? '0'),
    expectedCloseDate: patch(input.expectedCloseDate, before?.expectedCloseDate ?? null),
    probability: input.probability ?? before?.probability ?? 0,
    owner,
    note: input.note === undefined ? (before?.note ?? null) : clean(input.note),
    now,
  }
  return db.transaction(() => {
    if (before === null) {
      db.prepare(
        `INSERT INTO crm_deals (id, title, lead_id, customer_id, stage_id, status, expected_value,
           expected_close_date, probability, owner_user_id, note, created_by_user_id, created_at, updated_at)
         VALUES (@id, @title, @leadId, @customerId, @stageId, 'open', @expectedValue,
           @expectedCloseDate, @probability, @owner, @note, @actor, @now, @now)`
      ).run({ ...values, actor: viewer.userId })
    } else {
      db.prepare(
        `UPDATE crm_deals SET title = @title, lead_id = @leadId, customer_id = @customerId,
           stage_id = @stageId, expected_value = @expectedValue,
           expected_close_date = @expectedCloseDate, probability = @probability,
           owner_user_id = @owner, note = @note, updated_at = @now WHERE id = @id`
      ).run(values)
    }
    if (input.lines !== undefined) {
      db.prepare('DELETE FROM crm_deal_lines WHERE deal_id = ?').run(id)
      const insert = db.prepare(
        `INSERT INTO crm_deal_lines (id, deal_id, item_id, qty, unit_price, tax_rate, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      input.lines.forEach((l, i) => {
        insert.run(
          nanoid(),
          id,
          l.itemId,
          dec4(l.qty),
          dec4(l.unitPrice),
          dec4(l.taxRate ?? '0'),
          i
        )
      })
    }
    // The deal's audit row records the automatic lead conversion.
    if (convertsLead) {
      db.prepare("UPDATE crm_leads SET status = 'converted', updated_at = ? WHERE id = ?").run(
        now,
        input.leadId
      )
    }
    const { activities, ...after } = detail(db, id)
    auditDeal(viewer, before === null ? 'create' : 'update', id, before, after)
    return { ...after, activities }
  })()
}

/** Apply one status / stage change and audit it. */
function changeDeal(
  db: Database.Database,
  viewer: Viewer,
  id: string,
  sql: string,
  params: Record<string, unknown>
): CrmDeal {
  return db.transaction(() => {
    const before = readDeal(db, id)
    db.prepare(`UPDATE crm_deals SET ${sql}, updated_at = @now WHERE id = @id`).run({
      ...params,
      now: nowUtc(),
      id,
    })
    const after = readDeal(db, id)
    auditDeal(viewer, 'update', id, before, after)
    return after
  })()
}

export function moveDeal(input: { id: string; stageId: string }): CrmDeal {
  const db = getDb()
  const viewer = currentViewer()
  const { status } = requireVisibleDeal(db, viewer, input.id)
  requireActiveStage(db, input.stageId)
  if (status === 'won') throw conflict(`deal_not_open: ${input.id}`)
  // Moving a lost deal reopens it; an open one keeps these values anyway.
  return changeDeal(
    db,
    viewer,
    input.id,
    "stage_id = @stage, status = 'open', lost_reason = NULL, closed_at = NULL",
    { stage: input.stageId }
  )
}

export function loseDeal(input: { id: string; reason: string }): CrmDeal {
  const db = getDb()
  const viewer = currentViewer()
  if (requireVisibleDeal(db, viewer, input.id).status !== 'open') {
    throw conflict(`deal_not_open: ${input.id}`)
  }
  return changeDeal(
    db,
    viewer,
    input.id,
    "status = 'lost', lost_reason = @reason, closed_at = @now",
    { reason: input.reason.trim() }
  )
}

export function deleteDeal(id: string): void {
  const db = getDb()
  const viewer = currentViewer()
  if (requireVisibleDeal(db, viewer, id).status === 'won') throw conflict(`deal_won: ${id}`)
  const now = nowUtc()
  db.transaction(() => {
    const before = { ...readDeal(db, id), lines: readLines(db, id) }
    db.prepare('UPDATE crm_deals SET deleted_at = ?, updated_at = ? WHERE id = ?').run(now, now, id)
    db.prepare('DELETE FROM crm_activities WHERE deal_id = ?').run(id)
    auditDeal(viewer, 'delete', id, before)
  })()
}

/** The customer of a won deal: the deal's, the lead's, or a new one made from the lead. */
function customerForDeal(db: Database.Database, deal: CrmDeal, actor: string | null): string {
  if (deal.customerId !== null) {
    checkCustomer(db, deal.customerId)
    return deal.customerId
  }
  if (deal.leadId === null) throw invalid(`customer_required: ${deal.id}`)
  const lead = db
    .prepare('SELECT contact_name, company, email, phone, customer_id FROM crm_leads WHERE id = ?')
    .get(deal.leadId) as {
    contact_name: string
    company: string | null
    email: string | null
    phone: string | null
    customer_id: string | null
  }
  if (lead.customer_id !== null) {
    checkCustomer(db, lead.customer_id)
    return lead.customer_id
  }
  const customer = createCustomer({
    name: lead.company ?? lead.contact_name,
    ...(lead.email === null ? {} : { email: lead.email }),
    ...(lead.phone === null ? {} : { phone: lead.phone }),
    createdByUserId: actor,
  })
  db.prepare('UPDATE crm_leads SET customer_id = ?, updated_at = ? WHERE id = ?').run(
    customer.id,
    nowUtc(),
    deal.leadId
  )
  return customer.id
}

export function winDeal(input: { id: string; createQuote?: boolean | undefined }): {
  deal: CrmDeal
  customerId: string
  quoteId: string | null
} {
  const db = getDb()
  const viewer = currentViewer()
  const withQuote = input.createQuote ?? true
  // The customer and quote services nest as savepoints, so any refusal
  // below undoes the whole conversion.
  return db.transaction(() => {
    if (requireVisibleDeal(db, viewer, input.id).status !== 'open') {
      throw conflict(`deal_not_open: ${input.id}`)
    }
    const deal = readDeal(db, input.id)
    const lines = readLines(db, input.id)
    if (withQuote) for (const line of lines) checkSellableItem(db, line.itemId)
    const customerId = customerForDeal(db, deal, viewer.userId)
    let quoteId: string | null = null
    if (withQuote) {
      quoteId = createQuote({
        customerId,
        currencyCode: baseCurrency(db),
        createdByUserId: viewer.userId,
        ...(lines.length > 0
          ? {
              lines: lines.map((l) => ({
                itemId: l.itemId,
                description: l.itemName,
                qty: l.qty,
                unitPrice: l.unitPrice,
                taxRate: l.taxRate,
              })),
            }
          : { subtotal: deal.expectedValue, total: deal.expectedValue }),
      }).id
    }
    const won = changeDeal(
      db,
      viewer,
      input.id,
      "status = 'won', customer_id = @customer, quote_id = @quote, closed_at = @now",
      { customer: customerId, quote: quoteId }
    )
    return { deal: won, customerId, quoteId }
  })()
}
