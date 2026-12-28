/**
 * Parity kit for tax codes (taxes:*) and the tax-code wiring of documents
 * (plan global-ready, design D4 / D5).
 *
 * Helpers create tax codes through `taxes:save`, switch the company region
 * through `region:apply`, and read back the tax_codes table and the journal
 * lines of one document, so both backends are compared on the same rows.
 */
import { ADMIN_WINDOW } from './fixtures'
import type { Backend, Envelope } from './harness'

/** Key order of a tax code in every answer (design D5). */
export const TAX_CODE_KEYS = [
  'id',
  'code',
  'name',
  'rate',
  'kind',
  'isWithholding',
  'outputAccountCode',
  'inputAccountCode',
  'isActive',
]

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

export type TaxCodeInput = Omit<TaxCode, 'id'> & { id?: string }

/** A valid `taxes:save` payload (an active 10 % sales-and-purchase code). */
export function taxCodeInput(over: Partial<TaxCodeInput> = {}): TaxCodeInput {
  return {
    code: 'T10',
    name: 'Tax 10%',
    rate: '10',
    kind: 'both',
    isWithholding: false,
    outputAccountCode: '2200',
    inputAccountCode: '1400',
    isActive: true,
    ...over,
  }
}

/** Saves a tax code as the admin and returns it; throws on refusal. */
export async function saveTaxCode(
  backend: Backend,
  over: Partial<TaxCodeInput> = {},
  sender: number = ADMIN_WINDOW
): Promise<TaxCode> {
  const res = await backend.invoke('taxes:save', taxCodeInput(over), sender)
  if (res.ok !== true) throw new Error(`taxes:save failed: ${JSON.stringify(res)}`)
  return res.taxCode as TaxCode
}

/** Every tax code (inactive included), keyed by `code`. */
export async function taxCodesByCode(backend: Backend): Promise<Record<string, TaxCode>> {
  const res = await backend.invoke('taxes:list', { includeInactive: true }, ADMIN_WINDOW)
  if (res.ok !== true) throw new Error(`taxes:list failed: ${JSON.stringify(res)}`)
  const out: Record<string, TaxCode> = {}
  for (const c of res.taxCodes as TaxCode[]) out[c.code] = c
  return out
}

/** The id of the tax code `code`; throws when it does not exist. */
export async function taxCodeId(backend: Backend, code: string): Promise<string> {
  const found = (await taxCodesByCode(backend))[code]
  if (!found) throw new Error(`no tax code ${code}`)
  return found.id
}

export interface RegionInput {
  country: string
  baseCurrency: string
  timezone: string
  fiscalYearStartMonth: number
}

export const GB_REGION: RegionInput = {
  country: 'GB',
  baseCurrency: 'GBP',
  timezone: 'Europe/London',
  fiscalYearStartMonth: 4,
}

export const US_REGION: RegionInput = {
  country: 'US',
  baseCurrency: 'USD',
  timezone: 'America/New_York',
  fiscalYearStartMonth: 1,
}

/** Applies a region as the admin (`region:apply`); throws on refusal. */
export async function applyRegion(backend: Backend, region: RegionInput): Promise<Envelope> {
  const res = await backend.invoke('region:apply', region, ADMIN_WINDOW)
  if (res.ok !== true) throw new Error(`region:apply failed: ${JSON.stringify(res)}`)
  return res
}

/** Raw tax_codes rows, ordered by code. */
export async function taxCodeRows(backend: Backend) {
  return backend.sql(
    `SELECT id, code, name, rate, kind, is_withholding, output_account_code, input_account_code,
            is_active, created_at, updated_at
     FROM tax_codes ORDER BY code`
  )
}

/** Raw tax.* settings rows, ordered by key. */
export async function taxSettings(backend: Backend) {
  return backend.sql("SELECT key, value FROM settings WHERE key LIKE 'tax.%' ORDER BY key")
}

/** Journal lines of one document as [account code, debit, credit], in insertion order. */
export async function documentJournal(
  backend: Backend,
  refType: string,
  refId: string
): Promise<Array<[string, string, string]>> {
  const rows = await backend.sql<{ code: string; dr: string; cr: string }>(
    `SELECT a.code AS code, l.debit AS dr, l.credit AS cr
     FROM journal_entry_lines l
     JOIN journal_entries e ON e.id = l.journal_entry_id
     JOIN chart_of_accounts a ON a.id = l.account_id
     WHERE e.ref_type = ? AND e.ref_id = ?
     ORDER BY e.rowid, l.rowid`,
    [refType, refId]
  )
  return rows.map((r) => [r.code, r.dr, r.cr])
}

/** `keys` with `added` inserted right after `after` (answer key order of the new fields). */
export function keysWith(keys: readonly string[], after: string, added: string): string[] {
  const out: string[] = []
  for (const k of keys) {
    out.push(k)
    if (k === after) out.push(added)
  }
  return out
}

/** A copy of `obj` with `key: value` inserted right after `after`, keeping key order. */
export function insertAfter(
  obj: Record<string, unknown>,
  after: string,
  key: string,
  value: unknown
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    out[k] = v
    if (k === after) out[key] = value
  }
  return out
}
