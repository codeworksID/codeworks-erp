/**
 * Tax codes and tax presets (plan global-ready, design D4 / D5).
 *
 * Tax codes live in the `tax_codes` table; the built-in presets come
 * from `src/shared/data/tax-presets.json` (shared with the Rust port).
 * The channel answers follow the shared IPC contract; refusals carry
 * `NOT_FOUND`, `DUPLICATE_TAX_CODE`, `ACCOUNT_INVALID` or
 * `TAX_CODE_INVALID` and leave nothing written (every write runs in
 * one transaction together with its audit row).
 */
import type Database from 'better-sqlite3'
import { nanoid } from 'nanoid'
import { taxPresets } from '../../shared/reference'
import { SEED_CHART_ACCOUNTS } from '../accounting/service'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'

/** The settings keys holding the default code ids (bare id strings). */
export const TAX_DEFAULT_SALES_KEY = 'tax.default_sales_code'
export const TAX_DEFAULT_PURCHASE_KEY = 'tax.default_purchase_code'

const nowUtc = (): number => Math.floor(Date.now() / 1000)

/** A tax code row in answers (design D5 key order). */
export interface TaxCode {
  id: string
  code: string
  name: string
  rate: string
  kind: 'sales' | 'purchase' | 'both'
  isWithholding: boolean
  outputAccountCode: string | null
  inputAccountCode: string | null
  isActive: boolean
}

/** A validated `taxes:save` payload (the shared schema already checked it). */
export interface TaxCodeSaveInput {
  id?: string | undefined
  code: string
  name: string
  rate: string
  kind: 'sales' | 'purchase' | 'both'
  isWithholding: boolean
  outputAccountCode: string | null
  inputAccountCode: string | null
  isActive: boolean
}

/** A `taxes:setDefaults` payload. */
export interface TaxDefaultsInput {
  salesCodeId: string | null
  purchaseCodeId: string | null
}

export interface TaxListResult {
  taxCodes: TaxCode[]
  defaults: { salesCodeId: string | null; purchaseCodeId: string | null }
}

/** Module error with a stable code; the dispatcher maps it to the envelope. */
export class TaxError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

interface TaxCodeRow {
  id: string
  code: string
  name: string
  rate: string
  kind: 'sales' | 'purchase' | 'both'
  is_withholding: number
  output_account_code: string | null
  input_account_code: string | null
  is_active: number
}

function toTaxCode(row: TaxCodeRow): TaxCode {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    rate: row.rate,
    kind: row.kind,
    isWithholding: row.is_withholding === 1,
    outputAccountCode: row.output_account_code,
    inputAccountCode: row.input_account_code,
    isActive: row.is_active === 1,
  }
}

function readTaxCodes(db: Database.Database, includeInactive: boolean): TaxCode[] {
  const rows = db
    .prepare(
      `SELECT id, code, name, rate, kind, is_withholding, output_account_code,
              input_account_code, is_active
       FROM tax_codes
       ${includeInactive ? '' : 'WHERE is_active = 1'}
       ORDER BY code`
    )
    .all() as TaxCodeRow[]
  return rows.map(toTaxCode)
}

function readSetting(db: Database.Database, key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string | null }
    | undefined
  return row?.value ?? null
}

function putSetting(db: Database.Database, key: string, value: string | null, now: number): void {
  db.prepare(
    `INSERT INTO settings (key, value, updated_at, updated_by_user_id)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at,
       updated_by_user_id = excluded.updated_by_user_id`
  ).run(key, value, now, getCurrentActorUserId())
}

function deleteSetting(db: Database.Database, key: string): void {
  db.prepare('DELETE FROM settings WHERE key = ?').run(key)
}

function listTaxCodes(db: Database.Database, includeInactive: boolean): TaxListResult {
  const salesCodeId = readSetting(db, TAX_DEFAULT_SALES_KEY)
  const purchaseCodeId = readSetting(db, TAX_DEFAULT_PURCHASE_KEY)
  return {
    taxCodes: readTaxCodes(db, includeInactive),
    defaults: { salesCodeId, purchaseCodeId },
  }
}

/** `taxes:presets`: the built-in presets, verbatim (design D4). */
export function listTaxPresets(): unknown[] {
  return taxPresets() as unknown as { country: string }[]
}

/** `taxes:list`: the codes and the default sales / purchase ids. */
export function listTaxes(includeInactive = false, db: Database.Database = getDb()): TaxListResult {
  return listTaxCodes(db, includeInactive)
}

function requireAccount(db: Database.Database, code: string | null): void {
  if (code === null) return
  // The account must exist in the chart or be a seed-chart code
  // (design D5: "neither in `accounts` nor in the seed chart").
  const inChart = db.prepare('SELECT 1 FROM chart_of_accounts WHERE code = ? LIMIT 1').get(code)
  const inSeedChart = SEED_CHART_ACCOUNTS.some((a) => a.code === code)
  if (!inChart && !inSeedChart) {
    throw new TaxError('ACCOUNT_INVALID', `Unknown account: ${code}`)
  }
}

function assertAccountsExist(
  db: Database.Database,
  output: string | null,
  input: string | null
): void {
  const seen = new Set<string>()
  for (const code of [output, input]) {
    if (code === null || seen.has(code)) continue
    seen.add(code)
    requireAccount(db, code)
  }
}

/** `taxes:save`: create or update a tax code (admin). */
export function saveTaxCode(input: TaxCodeSaveInput, db: Database.Database = getDb()): TaxCode {
  const now = nowUtc()
  const dbHandle = db

  return dbHandle.transaction(() => {
    const existing = input.id
      ? (dbHandle.prepare('SELECT * FROM tax_codes WHERE id = ?').get(input.id) as
          | TaxCodeRow
          | undefined)
      : undefined
    if (input.id !== undefined && existing === undefined) {
      throw new TaxError('NOT_FOUND', 'Tax code not found')
    }

    const clash = dbHandle
      .prepare('SELECT id FROM tax_codes WHERE code = ? AND id IS NOT ?')
      .get(input.code, existing?.id ?? '') as { id: string } | undefined
    if (clash !== undefined) {
      throw new TaxError('DUPLICATE_TAX_CODE', `Tax code already exists: ${input.code}`)
    }

    assertAccountsExist(dbHandle, input.outputAccountCode, input.inputAccountCode)

    const before = existing === undefined ? null : toTaxCode(existing)
    let id: string
    if (existing === undefined) {
      id = nanoid()
      dbHandle
        .prepare(
          `INSERT INTO tax_codes
             (id, code, name, rate, kind, is_withholding, output_account_code,
              input_account_code, is_active, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.code,
          input.name,
          input.rate,
          input.kind,
          input.isWithholding ? 1 : 0,
          input.outputAccountCode,
          input.inputAccountCode,
          input.isActive ? 1 : 0,
          now,
          now
        )
    } else {
      id = existing.id
      dbHandle
        .prepare(
          `UPDATE tax_codes
           SET code = ?, name = ?, rate = ?, kind = ?, is_withholding = ?,
               output_account_code = ?, input_account_code = ?, is_active = ?,
               updated_at = ?
           WHERE id = ?`
        )
        .run(
          input.code,
          input.name,
          input.rate,
          input.kind,
          input.isWithholding ? 1 : 0,
          input.outputAccountCode,
          input.inputAccountCode,
          input.isActive ? 1 : 0,
          now,
          id
        )
    }

    const after = toTaxCode(
      dbHandle.prepare('SELECT * FROM tax_codes WHERE id = ?').get(id) as TaxCodeRow
    )
    audit({
      entity: 'tax_codes',
      entityId: id,
      action: existing === undefined ? 'create' : 'update',
      before,
      after,
      tsUtc: now,
    })
    return after
  })()
}

function requireDefaultCode(
  db: Database.Database,
  id: string | null,
  side: 'sales' | 'purchase'
): void {
  if (id === null) return
  const row = db.prepare('SELECT * FROM tax_codes WHERE id = ?').get(id) as TaxCodeRow | undefined
  if (
    row === undefined ||
    row.is_active !== 1 ||
    row.is_withholding === 1 ||
    (side === 'sales' && row.kind === 'purchase') ||
    (side === 'purchase' && row.kind === 'sales')
  ) {
    throw new TaxError('TAX_CODE_INVALID', `Invalid tax code: ${id}`)
  }
}

/** `taxes:setDefaults`: set or clear the default codes (admin). */
export function setTaxDefaults(
  input: TaxDefaultsInput,
  db: Database.Database = getDb()
): TaxListResult {
  const now = nowUtc()
  const dbHandle = db

  return dbHandle.transaction(() => {
    // Both codes are validated before anything is written.
    requireDefaultCode(dbHandle, input.salesCodeId, 'sales')
    requireDefaultCode(dbHandle, input.purchaseCodeId, 'purchase')

    for (const [key, value] of [
      [TAX_DEFAULT_SALES_KEY, input.salesCodeId],
      [TAX_DEFAULT_PURCHASE_KEY, input.purchaseCodeId],
    ] as const) {
      const before = readSetting(dbHandle, key)
      if (before === value) continue
      if (value === null) deleteSetting(dbHandle, key)
      else putSetting(dbHandle, key, value, now)
      audit({
        entity: 'settings',
        entityId: key,
        action: 'update',
        before: { value: before },
        after: { value },
        tsUtc: now,
      })
    }
    return listTaxCodes(dbHandle, false)
  })()
}

/** A tax code usable by a document (sales / purchase side), for posting. */
export interface UsableTaxCode extends TaxCode {}

/**
 * Resolve a line's `taxCodeId` for a document: the code must exist, be
 * active, not be a withholding code and match the document's side
 * (sales documents take `sales|both`, purchase documents `purchase|both`).
 *
 * Throws a plain `Error` with `invalid_tax_code: <id>` — each module's
 * dispatcher maps it onto its own error envelope, exactly like
 * `invalid_tax_rate`. `withholding` (true) only accepts active
 * withholding codes (projects' `recordWithholding`).
 */
export function requireDocumentTaxCode(
  db: Database.Database,
  id: string,
  side: 'sales' | 'purchase',
  options: { withholding?: boolean } = {}
): UsableTaxCode {
  const row = db.prepare('SELECT * FROM tax_codes WHERE id = ?').get(id) as TaxCodeRow | undefined
  if (
    row === undefined ||
    row.is_active !== 1 ||
    (options.withholding === true ? row.is_withholding !== 1 : row.is_withholding === 1) ||
    (options.withholding !== true &&
      ((side === 'sales' && row.kind === 'purchase') ||
        (side === 'purchase' && row.kind === 'sales')))
  ) {
    throw new Error(`invalid_tax_code: ${id}`)
  }
  return toTaxCode(row)
}

/** The default code id for a side (null when unset). */
export function defaultTaxCodeId(db: Database.Database, side: 'sales' | 'purchase'): string | null {
  return readSetting(db, side === 'sales' ? TAX_DEFAULT_SALES_KEY : TAX_DEFAULT_PURCHASE_KEY)
}
