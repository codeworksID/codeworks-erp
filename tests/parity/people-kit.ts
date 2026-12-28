/**
 * Helpers for plan leave-expenses (leave.test.ts, expenses.test.ts), on top
 * of the shared world of `hr-kit.ts` (plan crm-attendance).
 *
 * Adds: the 25 channel names of this plan, a nothing-written snapshot over
 * this plan's tables plus journals, payroll, attachments, settings and the
 * audit log, a purchase tax code, and journal readers.
 */
import { expect } from 'vitest'
import type { Backend, Envelope } from './harness'
import { ADMIN_WINDOW, call, guard } from './hr-kit'

export const TAX = 'tax-ppn11'

/** The 25 channels of plan leave-expenses with their gate policy. */
export const LEAVE_EXPENSE_CHANNELS: ReadonlyArray<readonly [string, 'admin' | 'authenticated']> = [
  ['hr:getConfig', 'admin'],
  ['hr:setConfig', 'admin'],
  ['leave:listTypes', 'authenticated'],
  ['leave:saveTypes', 'admin'],
  ['leave:getBalances', 'authenticated'],
  ['leave:setEntitlement', 'admin'],
  ['leave:listRequests', 'authenticated'],
  ['leave:createRequest', 'authenticated'],
  ['leave:cancelRequest', 'authenticated'],
  ['leave:decideRequest', 'admin'],
  ['expenses:listCategories', 'authenticated'],
  ['expenses:saveCategory', 'admin'],
  ['expenses:listClaims', 'authenticated'],
  ['expenses:getClaim', 'authenticated'],
  ['expenses:saveClaim', 'authenticated'],
  ['expenses:deleteClaim', 'authenticated'],
  ['expenses:submitClaim', 'authenticated'],
  ['expenses:cancelClaim', 'authenticated'],
  ['expenses:decideClaim', 'admin'],
  ['expenses:payClaim', 'admin'],
  ['expenses:voidClaim', 'admin'],
  ['expenses:listAdvances', 'authenticated'],
  ['expenses:issueAdvance', 'admin'],
  ['expenses:returnAdvance', 'admin'],
  ['expenses:voidAdvance', 'admin'],
]

/** A purchase VAT code of 11 % booking input tax to 1400. */
export async function insertTaxCode(backend: Backend, at: number): Promise<void> {
  await backend.exec(
    `INSERT INTO tax_codes (id, code, name, rate, kind, is_withholding, output_account_code, input_account_code, is_active, created_at, updated_at)
     VALUES (?, 'PPN11-IN', 'PPN Masukan 11%', '11', 'purchase', 0, NULL, '1400', 1, ?, ?)`,
    [TAX, at, at]
  )
}

const STATE_TABLES = [
  'leave_types',
  'leave_entitlements',
  'leave_requests',
  'expense_categories',
  'expense_claims',
  'expense_claim_lines',
  'employee_advances',
  'employee_advance_settlements',
  'journal_entries',
  'journal_entry_lines',
  'payroll_runs',
  'payroll_lines',
  'attachments',
  'settings',
  'audit_log',
] as const

/** Every row of every table this plan's channels can write. */
export async function peopleState(backend: Backend): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {}
  for (const t of STATE_TABLES) out[t] = await backend.sql(`SELECT * FROM ${t} ORDER BY rowid`)
  return out
}

/** The call must answer exactly `expected` and write nothing. */
export async function refused(
  backend: Backend,
  channel: string,
  payload: unknown,
  expected: Envelope,
  sender: number = ADMIN_WINDOW
): Promise<void> {
  const before = await peopleState(backend)
  const res = await call(backend, channel, payload, sender)
  expect(res, channel).toEqual(expected)
  expect(await peopleState(backend)).toEqual(before)
}

/** Every payload must answer IPC_VALIDATION_FAILED and write nothing. */
export async function invalid(
  backend: Backend,
  channel: string,
  payloads: unknown[],
  sender: number = ADMIN_WINDOW
): Promise<void> {
  const before = await peopleState(backend)
  for (const p of payloads) {
    const res = await call(backend, channel, p, sender)
    expect(guard(res), `${channel} ${JSON.stringify(p).slice(0, 200)}`).toEqual({
      ok: false,
      code: 'IPC_VALIDATION_FAILED',
    })
  }
  expect(await peopleState(backend)).toEqual(before)
}

/** Net debit − credit per account code over the journals of one ref id (4 dp strings). */
export async function net(
  backend: Backend,
  refId: string,
  refTypes: string[]
): Promise<Record<string, string>> {
  const rows = await backend.sql<{ code: string; debit: string; credit: string }>(
    `SELECT a.code, l.debit, l.credit FROM journal_entry_lines l
     JOIN journal_entries e ON e.id = l.journal_entry_id
     JOIN chart_of_accounts a ON a.id = l.account_id
     WHERE e.ref_id = ? AND e.ref_type IN (${refTypes.map(() => '?').join(', ')})
       AND e.deleted_at IS NULL`,
    [refId, ...refTypes]
  )
  const sums: Record<string, number> = {}
  for (const r of rows) {
    sums[r.code] = (sums[r.code] ?? 0) + Math.round((Number(r.debit) - Number(r.credit)) * 10_000)
  }
  const out: Record<string, string> = {}
  for (const code of Object.keys(sums).sort()) out[code] = ((sums[code] ?? 0) / 10_000).toFixed(4)
  return out
}

/** [ref_type, ts_utc] of every journal entry of one ref id, in order. */
export async function entries(backend: Backend, refId: string): Promise<unknown[][]> {
  const rows = await backend.sql<{ ref_type: string; ts_utc: number }>(
    'SELECT ref_type, ts_utc FROM journal_entries WHERE ref_id = ? AND deleted_at IS NULL ORDER BY rowid',
    [refId]
  )
  return rows.map((r) => [r.ref_type, r.ts_utc])
}
