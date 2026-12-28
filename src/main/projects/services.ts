/**
 * Services projects (module `projects`): the team with bill / cost rates
 * per hour, timesheets, and invoicing by time (hours × bill rate, plus
 * re-billable expenses) or by monthly retainer. Fixed-price work bills
 * milestones / termin through the shared service.
 *
 * Time and expenses on an invoice that was later voided or deleted count
 * as unbilled again.
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import { money } from '../accounting/tax'
import { audit } from '../audit/writer'
import { getDb } from '../db/connection'
import { toDecimal } from '../fx/rates'
import {
  createProjectInvoice,
  dec,
  insertBilling,
  type ProjectBilling,
  ProjectError,
  projectItemId,
  readBilling,
  readRow,
  requireActive,
  requireKind,
} from './service'

export interface ProjectMember {
  id: string
  name: string
  role: string | null
  billRate: string
  costRate: string
  isActive: boolean
  hours: string
}

export interface TimeEntry {
  id: string
  memberId: string
  memberName: string
  date: number
  hours: string
  description: string | null
  billable: boolean
  invoiceId: string | null
  documentNumber: string | null
  /** hours × bill rate. */
  amount: string
}

const nowUtc = () => Math.floor(Date.now() / 1000)

/** Invoice still counts (not void, not deleted). */
const LIVE_INVOICE = `EXISTS (SELECT 1 FROM sales_invoices i WHERE i.id = %s.invoice_id
  AND i.deleted_at IS NULL AND i.status <> 'void')`

function servicesProject(projectId: string) {
  const project = readRow(projectId)
  requireKind(project, 'services')
  return project
}

export function listMembers(projectId: string): ProjectMember[] {
  return (
    getDb()
      .prepare(
        `SELECT m.*, COALESCE((SELECT SUM(CAST(hours AS REAL)) FROM project_time t
           WHERE t.member_id = m.id), 0) AS total_hours
         FROM project_members m WHERE m.project_id = ? ORDER BY m.is_active DESC, m.name ASC`
      )
      .all(projectId) as Array<{
      id: string
      name: string
      role: string | null
      bill_rate: string
      cost_rate: string
      is_active: number
      total_hours: number
    }>
  ).map((r) => ({
    id: r.id,
    name: r.name,
    role: r.role,
    billRate: r.bill_rate,
    costRate: r.cost_rate,
    isActive: r.is_active === 1,
    hours: new Decimal(r.total_hours).toFixed(2),
  }))
}

export function saveMember(input: {
  projectId: string
  id?: string | undefined
  name: string
  role?: string | null | undefined
  billRate: string
  costRate: string
  isActive?: boolean | undefined
}): ProjectMember {
  servicesProject(input.projectId)
  const name = input.name.trim()
  if (!name) throw new ProjectError('PROJECT_INVALID_INPUT', 'name_required')
  const bill = money(dec(input.billRate, 'bill_rate'))
  const cost = money(dec(input.costRate, 'cost_rate'))
  const db = getDb()
  let id = input.id
  if (id) {
    const res = db
      .prepare(
        `UPDATE project_members SET name = ?, role = ?, bill_rate = ?, cost_rate = ?, is_active = ?
         WHERE id = ? AND project_id = ?`
      )
      .run(
        name,
        input.role?.trim() || null,
        bill,
        cost,
        input.isActive === false ? 0 : 1,
        id,
        input.projectId
      )
    if (res.changes === 0) throw new ProjectError('PROJECT_NOT_FOUND', `member_not_found: ${id}`)
  } else {
    id = nanoid()
    db.prepare(
      `INSERT INTO project_members (id, project_id, name, role, bill_rate, cost_rate, is_active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
    ).run(id, input.projectId, name, input.role?.trim() || null, bill, cost, nowUtc())
  }
  return listMembers(input.projectId).find((m) => m.id === id) as ProjectMember
}

export function listTime(projectId: string): TimeEntry[] {
  return (
    getDb()
      .prepare(
        `SELECT t.*, m.name AS member_name, m.bill_rate,
                CASE WHEN ${LIVE_INVOICE.replace('%s', 't')} THEN t.invoice_id END AS live_invoice,
                i.document_number
         FROM project_time t JOIN project_members m ON m.id = t.member_id
         LEFT JOIN sales_invoices i ON i.id = t.invoice_id
         WHERE t.project_id = ? ORDER BY t.date DESC, t.rowid DESC`
      )
      .all(projectId) as Array<{
      id: string
      member_id: string
      member_name: string
      bill_rate: string
      date: number
      hours: string
      description: string | null
      billable: number
      live_invoice: string | null
      document_number: string | null
    }>
  ).map((r) => ({
    id: r.id,
    memberId: r.member_id,
    memberName: r.member_name,
    date: r.date,
    hours: r.hours,
    description: r.description,
    billable: r.billable === 1,
    invoiceId: r.live_invoice,
    documentNumber: r.live_invoice ? r.document_number : null,
    amount: money(toDecimal(r.hours).mul(toDecimal(r.bill_rate))),
  }))
}

export function logTime(input: {
  projectId: string
  memberId: string
  date: number
  hours: string
  description?: string | null | undefined
  billable?: boolean | undefined
}): TimeEntry {
  const project = servicesProject(input.projectId)
  requireActive(project)
  const hours = dec(input.hours, 'hours', { allowZero: false, max: 24 })
  const member = getDb()
    .prepare('SELECT is_active FROM project_members WHERE id = ? AND project_id = ?')
    .get(input.memberId, input.projectId) as { is_active: number } | undefined
  if (!member) throw new ProjectError('PROJECT_NOT_FOUND', `member_not_found: ${input.memberId}`)
  if (member.is_active !== 1) throw new ProjectError('PROJECT_CONFLICT', 'member_inactive')
  const id = nanoid()
  getDb()
    .prepare(
      `INSERT INTO project_time (id, project_id, member_id, date, hours, description, billable, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.projectId,
      input.memberId,
      input.date,
      hours.toFixed(2),
      input.description?.trim() || null,
      input.billable === false ? 0 : 1,
      nowUtc()
    )
  return listTime(input.projectId).find((t) => t.id === id) as TimeEntry
}

export function deleteTime(input: { projectId: string; id: string }): void {
  servicesProject(input.projectId)
  const row = getDb()
    .prepare(
      `SELECT CASE WHEN ${LIVE_INVOICE.replace('%s', 't')} THEN 1 ELSE 0 END AS billed
       FROM project_time t WHERE t.id = ? AND t.project_id = ?`
    )
    .get(input.id, input.projectId) as { billed: number } | undefined
  if (!row) throw new ProjectError('PROJECT_NOT_FOUND', `time_not_found: ${input.id}`)
  if (row.billed === 1) throw new ProjectError('PROJECT_CONFLICT', 'time_already_billed')
  getDb().prepare('DELETE FROM project_time WHERE id = ?').run(input.id)
}

/** Unbilled billable hours and re-billable expenses, ready to invoice. */
export function unbilled(projectId: string): {
  hours: string
  timeAmount: string
  expenses: string
  total: string
} {
  const db = getDb()
  const time = db
    .prepare(
      `SELECT t.hours, m.bill_rate FROM project_time t JOIN project_members m ON m.id = t.member_id
       WHERE t.project_id = ? AND t.billable = 1 AND NOT ${LIVE_INVOICE.replace('%s', 't')}`
    )
    .all(projectId) as Array<{ hours: string; bill_rate: string }>
  let hours = new Decimal(0)
  let amount = new Decimal(0)
  for (const r of time) {
    hours = hours.plus(toDecimal(r.hours))
    amount = amount.plus(toDecimal(r.hours).mul(toDecimal(r.bill_rate)))
  }
  const exp = db
    .prepare(
      `SELECT amount FROM project_costs c WHERE c.project_id = ? AND c.rebillable = 1
         AND c.voided_at IS NULL AND NOT ${LIVE_INVOICE.replace('%s', 'c')}`
    )
    .all(projectId) as Array<{ amount: string }>
  const expenses = exp.reduce((s, r) => s.plus(toDecimal(r.amount)), new Decimal(0))
  return {
    hours: hours.toFixed(2),
    timeAmount: money(amount),
    expenses: money(expenses),
    total: money(amount.plus(expenses)),
  }
}

/**
 * Invoice unbilled billable hours (one line per person: hours × bill
 * rate) and, optionally, the re-billable expenses. A DRAFT invoice.
 */
export function billTime(input: {
  projectId: string
  includeExpenses?: boolean | undefined
  issuedAtUtc?: number | undefined
}): ProjectBilling {
  const project = servicesProject(input.projectId)
  requireActive(project)
  const db = getDb()
  const time = db
    .prepare(
      `SELECT t.id, t.member_id, t.hours, m.name, m.bill_rate FROM project_time t
       JOIN project_members m ON m.id = t.member_id
       WHERE t.project_id = ? AND t.billable = 1 AND NOT ${LIVE_INVOICE.replace('%s', 't')}`
    )
    .all(project.id) as Array<{
    id: string
    member_id: string
    hours: string
    name: string
    bill_rate: string
  }>
  const byMember = new Map<string, { hours: Decimal; rate: Decimal; ids: string[] }>()
  for (const r of time) {
    const m = byMember.get(r.member_id) ?? {
      hours: new Decimal(0),
      rate: toDecimal(r.bill_rate),
      ids: [],
    }
    m.hours = m.hours.plus(toDecimal(r.hours))
    m.ids.push(r.id)
    byMember.set(r.member_id, m)
  }
  const expenses = input.includeExpenses
    ? (db
        .prepare(
          `SELECT id, amount FROM project_costs c WHERE c.project_id = ? AND c.rebillable = 1
             AND c.voided_at IS NULL AND NOT ${LIVE_INVOICE.replace('%s', 'c')}`
        )
        .all(project.id) as Array<{ id: string; amount: string }>)
    : []
  const lines: Array<{ itemId: string; qty: string; unitPrice: string }> = []
  let total = new Decimal(0)
  const hourItem = projectItemId('PROJ-JASA', 'Jasa profesional', 'jam')
  for (const m of byMember.values()) {
    if (m.rate.lte(0)) continue
    lines.push({ itemId: hourItem, qty: m.hours.toFixed(2), unitPrice: money(m.rate) })
    total = total.plus(m.hours.mul(m.rate))
  }
  if (expenses.length > 0) {
    const reimb = projectItemId('PROJ-REIMB', 'Penggantian biaya', 'paket')
    for (const e of expenses) {
      lines.push({ itemId: reimb, qty: '1', unitPrice: e.amount })
      total = total.plus(toDecimal(e.amount))
    }
  }
  if (lines.length === 0) throw new ProjectError('PROJECT_CONFLICT', 'nothing_to_bill')
  let id = ''
  db.transaction(() => {
    const invoiceId = createProjectInvoice(project, lines, input.issuedAtUtc)
    const setTime = db.prepare('UPDATE project_time SET invoice_id = ? WHERE id = ?')
    for (const m of byMember.values()) {
      if (m.rate.lte(0)) continue
      for (const tid of m.ids) setTime.run(invoiceId, tid)
    }
    const setCost = db.prepare('UPDATE project_costs SET invoice_id = ? WHERE id = ?')
    for (const e of expenses) setCost.run(invoiceId, e.id)
    id = insertBilling({
      projectId: project.id,
      kind: 'time',
      description: 'Jasa per jam',
      gross: total,
      invoiceId,
    })
  })()
  return readBilling(project.id, id)
}

/** Invoice one month of a retainer (DRAFT). */
export function billRetainer(input: {
  projectId: string
  description?: string | undefined
  issuedAtUtc?: number | undefined
}): ProjectBilling {
  const project = servicesProject(input.projectId)
  requireActive(project)
  const amount = toDecimal(project.retainer_amount)
  if (amount.lte(0)) throw new ProjectError('PROJECT_INVALID_INPUT', 'retainer_amount_is_zero')
  let id = ''
  getDb().transaction(() => {
    const invoiceId = createProjectInvoice(
      project,
      [
        {
          itemId: projectItemId('PROJ-RETAINER', 'Retainer bulanan', 'bulan'),
          qty: '1',
          unitPrice: money(amount),
        },
      ],
      input.issuedAtUtc
    )
    id = insertBilling({
      projectId: project.id,
      kind: 'retainer',
      description: input.description?.trim() || 'Retainer',
      gross: amount,
      invoiceId,
    })
  })()
  audit({ entity: 'project', entityId: project.id, action: 'update', after: { retainer: id } })
  return readBilling(project.id, id)
}
