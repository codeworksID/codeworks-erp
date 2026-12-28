/**
 * Shared helpers for the CRM / HR parity files (plan crm-attendance:
 * crm.test.ts, attendance.test.ts; reused by plan leave-expenses).
 *
 * The world: admin `root` (window 1, "Rina Admin"), staff `staff`
 * (window 2, "Siti Staf") and staff `kasir` (window 4, "Kiki Kasir");
 * window 3 is never signed in. Employees EMP-0001 Siti Rahma (linked to
 * staff by `linkUsers`), EMP-0002 Kiki Putra (linked to kasir), EMP-0003
 * Joko Gudang (never linked) and EMP-0009 Lama Keluar (inactive).
 * Customers PT Alfa and a soft-deleted one; items Kertas, Tinta and an
 * inactive one. Every id is fixed; nothing here reads the real clock.
 */
import { expect } from 'vitest'
import { ADMIN_WINDOW, STAFF_WINDOW, signInBoth } from './fixtures'
import { type Backend, type Envelope, login, type SeedUser, T0 } from './harness'
import { insertCustomerRow, insertItemRow } from './sales-kit'

export { ADMIN_WINDOW, STAFF_WINDOW }
export const GUEST_WINDOW = 3
export const KASIR_WINDOW = 4
export const DAY = 86_400
export const HOUR = 3_600
export const NANOID = /^[A-Za-z0-9_-]{21}$/

export const KASIR: SeedUser = { username: 'kasir', password: 'kasir-pass-1', role: 'user' }

export const EMP_A = 'emp-a'
export const EMP_B = 'emp-b'
export const EMP_C = 'emp-c'
export const EMP_OFF = 'emp-off'
export const CUST = 'cust-a'
export const CUST_GONE = 'cust-gone'
export const ITEM = 'it-a'
export const ITEM2 = 'it-b'
export const ITEM_OFF = 'it-off'

export interface Users {
  rootId: string
  staffId: string
  kasirId: string
}

/** The 26 channels of plan crm-attendance with their gate policy. */
export const CRM_HR_CHANNELS: ReadonlyArray<readonly [string, 'admin' | 'authenticated']> = [
  ['crm:listStages', 'authenticated'],
  ['crm:saveStages', 'admin'],
  ['crm:listLeads', 'authenticated'],
  ['crm:saveLead', 'authenticated'],
  ['crm:deleteLead', 'authenticated'],
  ['crm:listDeals', 'authenticated'],
  ['crm:getDeal', 'authenticated'],
  ['crm:saveDeal', 'authenticated'],
  ['crm:moveDeal', 'authenticated'],
  ['crm:winDeal', 'authenticated'],
  ['crm:loseDeal', 'authenticated'],
  ['crm:deleteDeal', 'authenticated'],
  ['crm:listActivities', 'authenticated'],
  ['crm:saveActivity', 'authenticated'],
  ['crm:completeActivity', 'authenticated'],
  ['crm:deleteActivity', 'authenticated'],
  ['hr:me', 'authenticated'],
  ['hr:listEmployeeLinks', 'admin'],
  ['hr:setEmployeeUser', 'admin'],
  ['attendance:clockIn', 'authenticated'],
  ['attendance:clockOut', 'authenticated'],
  ['attendance:list', 'authenticated'],
  ['attendance:save', 'admin'],
  ['attendance:delete', 'admin'],
  ['attendance:importPunches', 'admin'],
  ['attendance:monthlyReport', 'admin'],
]

/** An instant given as a Jakarta (UTC+7) wall-clock time, month 1-based. */
export function jakarta(year: number, month: number, day: number, hour = 12, minute = 0): number {
  return Math.floor(Date.UTC(year, month - 1, day, hour - 7, minute) / 1000)
}

/** Seeds root, staff and kasir, signs them in on windows 1, 2 and 4, sets display names. */
export async function signInAll(backend: Backend): Promise<Users> {
  const { rootId, staffId } = await signInBoth(backend)
  const kasir = await backend.seedUser(KASIR)
  await login(backend, KASIR, KASIR_WINDOW)
  await backend.exec('UPDATE users SET display_name = ? WHERE id = ?', ['Rina Admin', rootId])
  await backend.exec('UPDATE users SET display_name = ? WHERE id = ?', ['Siti Staf', staffId])
  await backend.exec('UPDATE users SET display_name = ? WHERE id = ?', ['Kiki Kasir', kasir.id])
  return { rootId, staffId, kasirId: kasir.id }
}

async function insertEmployee(
  backend: Backend,
  e: { id: string; code: string; name: string; position: string | null; active?: boolean }
): Promise<void> {
  await backend.exec(
    `INSERT INTO employees (id, code, name, ptkp_status, position, base_salary, fixed_allowance, is_active, annual_leave, created_at, updated_at)
     VALUES (?, ?, ?, 'TK/0', ?, '6300000', '0', ?, '12', ?, ?)`,
    [e.id, e.code, e.name, e.position, e.active === false ? 0 : 1, T0 - DAY, T0 - DAY]
  )
}

/** Employees, customers and items of the shared world (no links). */
export async function seedHr(backend: Backend): Promise<void> {
  await insertEmployee(backend, {
    id: EMP_A,
    code: 'EMP-0001',
    name: 'Siti Rahma',
    position: 'Sales',
  })
  await insertEmployee(backend, {
    id: EMP_B,
    code: 'EMP-0002',
    name: 'Kiki Putra',
    position: 'Kasir',
  })
  await insertEmployee(backend, {
    id: EMP_C,
    code: 'EMP-0003',
    name: 'Joko Gudang',
    position: null,
  })
  await insertEmployee(backend, {
    id: EMP_OFF,
    code: 'EMP-0009',
    name: 'Lama Keluar',
    position: null,
    active: false,
  })
  await insertCustomerRow(backend, { id: CUST, code: 'C-001', name: 'PT Alfa' })
  await insertCustomerRow(backend, {
    id: CUST_GONE,
    code: 'C-009',
    name: 'PT Hilang',
    deletedAt: T0 - DAY,
  })
  await insertItemRow(backend, { id: ITEM, sku: 'SKU-A', name: 'Kertas', cost: '9000' })
  await insertItemRow(backend, { id: ITEM2, sku: 'SKU-B', name: 'Tinta', cost: '500' })
  await insertItemRow(backend, { id: ITEM_OFF, sku: 'SKU-OFF', name: 'Lama', active: false })
}

/** Links staff → EMP-0001 and kasir → EMP-0002 straight in the table. */
export async function linkUsers(backend: Backend, users: Users): Promise<void> {
  await backend.exec(
    'INSERT INTO hr_employee_users (employee_id, user_id, created_at) VALUES (?, ?, ?)',
    [EMP_A, users.staffId, T0 - DAY]
  )
  await backend.exec(
    'INSERT INTO hr_employee_users (employee_id, user_id, created_at) VALUES (?, ?, ?)',
    [EMP_B, users.kasirId, T0 - DAY]
  )
}

export function call(
  backend: Backend,
  channel: string,
  payload: unknown,
  sender: number = ADMIN_WINDOW
): Promise<Envelope> {
  return backend.invoke(channel, payload, sender)
}

export async function ok(
  backend: Backend,
  channel: string,
  payload: unknown,
  sender: number = ADMIN_WINDOW
): Promise<Envelope> {
  const res = await call(backend, channel, payload, sender)
  if (res.ok !== true) throw new Error(`${channel} failed: ${JSON.stringify(res)}`)
  return res
}

export function err(code: string, message: string): Envelope {
  return { ok: false, code, message }
}

export function guard(res: Envelope): { ok: unknown; code: unknown } {
  return { ok: res.ok, code: res.code }
}

export function unauthenticated(channel: string): Envelope {
  return {
    ok: false,
    code: 'UNAUTHENTICATED',
    reason: 'UNAUTHENTICATED',
    message: `Sign in required for "${channel}"`,
  }
}

export function adminRequired(channel: string): Envelope {
  return {
    ok: false,
    code: 'FORBIDDEN',
    reason: 'FORBIDDEN',
    message: `Administrator role required for "${channel}"`,
  }
}

const STATE_TABLES = [
  'crm_stages',
  'crm_leads',
  'crm_deals',
  'crm_deal_lines',
  'crm_activities',
  'hr_employee_users',
  'attendance_records',
  'customers',
  'sales_quotes',
  'sales_quote_lines',
  'audit_log',
] as const

/** Every row of every table the plan's channels can write. */
export async function state(backend: Backend): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {}
  for (const t of STATE_TABLES) out[t] = await backend.sql(`SELECT * FROM ${t} ORDER BY rowid`)
  return out
}

/** Every payload must answer IPC_VALIDATION_FAILED and write nothing. */
export async function expectInvalid(
  backend: Backend,
  channel: string,
  payloads: unknown[],
  sender: number = ADMIN_WINDOW
): Promise<void> {
  const before = await state(backend)
  for (const p of payloads) {
    const res = await call(backend, channel, p, sender)
    expect(guard(res), `${channel} ${JSON.stringify(p).slice(0, 200)}`).toEqual({
      ok: false,
      code: 'IPC_VALIDATION_FAILED',
    })
  }
  expect(await state(backend)).toEqual(before)
}

/** The call must answer exactly `expected` and write nothing. */
export async function expectRefused(
  backend: Backend,
  channel: string,
  payload: unknown,
  expected: Envelope,
  sender: number = ADMIN_WINDOW
): Promise<void> {
  const before = await state(backend)
  const res = await call(backend, channel, payload, sender)
  expect(res, channel).toEqual(expected)
  expect(await state(backend)).toEqual(before)
}

/** [entity, action] of every audit row for the given entities, in order. */
export async function auditActions(backend: Backend, entities: string[]): Promise<string[][]> {
  const rows = await backend.sql<{ entity: string; action: string }>(
    `SELECT entity, action FROM audit_log WHERE entity IN (${entities.map(() => '?').join(', ')})
     ORDER BY rowid`,
    entities
  )
  return rows.map((r) => [r.entity, r.action])
}

/** Number of rows in a table. */
export async function count(backend: Backend, table: string): Promise<number> {
  const rows = await backend.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
  return Number(rows[0]?.n ?? 0)
}
