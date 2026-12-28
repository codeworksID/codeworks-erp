/**
 * Parity kit for the region model (region.test.ts): the regions the
 * scenarios apply, readers for the rows `region:apply` writes, the tax
 * codes each preset seeds, and the currency catalogue.
 *
 * Expected tax codes are written out by hand from the design (D4), not
 * read from `tax-presets.json`, so the test pins the contract. The
 * currency catalogue (D1) has ~180 entries the design does not list; it
 * is read from `src/shared/data/currencies.json` at call time, so a
 * missing file fails only the tests that need it.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DEFAULT_ACCOUNT_NAMES } from '../../src/shared/defaultNames'
import { ADMIN_WINDOW } from './fixtures'
import type { Backend, Envelope } from './harness'

export interface Region {
  country: string
  baseCurrency: string
  timezone: string
  fiscalYearStartMonth: number
}

/** United Kingdom: VAT preset, half-up rounding, April fiscal year. */
export const GB: Region = {
  country: 'GB',
  baseCurrency: 'GBP',
  timezone: 'Europe/London',
  fiscalYearStartMonth: 4,
}
/** United States: one NOTAX code, no default codes. */
export const US: Region = {
  country: 'US',
  baseCurrency: 'USD',
  timezone: 'America/New_York',
  fiscalYearStartMonth: 1,
}
/** Indonesia, as an explicit choice (configured: true). */
export const ID: Region = {
  country: 'ID',
  baseCurrency: 'IDR',
  timezone: 'Asia/Jakarta',
  fiscalYearStartMonth: 1,
}
/** Japan has no preset: "Generic" (no codes, Tax / Tax ID, half_up). */
export const JP: Region = {
  country: 'JP',
  baseCurrency: 'JPY',
  timezone: 'Asia/Singapore',
  fiscalYearStartMonth: 4,
}

/** What `region:get` answers with no `company.region` setting. */
export const UNSET_ANSWER = {
  ok: true,
  country: 'ID',
  baseCurrency: 'IDR',
  timezone: 'Asia/Jakarta',
  fiscalYearStartMonth: 1,
  configured: false,
  locked: false,
  taxLabel: 'PPN',
  taxIdLabel: 'NPWP',
}

/** Tax / tax-ID labels by preset country (D4); others are Generic. */
const LABELS: Record<string, [string, string]> = {
  ID: ['PPN', 'NPWP'],
  GB: ['VAT', 'VAT No.'],
  US: ['Sales tax', 'EIN'],
}

/** The `region:get` answer for an applied region. */
export function regionAnswer(r: Region, locked = false): Envelope {
  const [taxLabel, taxIdLabel] = LABELS[r.country] ?? ['Tax', 'Tax ID']
  return {
    ok: true,
    country: r.country,
    baseCurrency: r.baseCurrency,
    timezone: r.timezone,
    fiscalYearStartMonth: r.fiscalYearStartMonth,
    configured: true,
    locked,
    taxLabel,
    taxIdLabel,
  }
}

/** `region:apply` as the admin; throws unless it succeeds. */
export async function applyRegion(backend: Backend, region: Region): Promise<Envelope> {
  const res = await backend.invoke('region:apply', region, ADMIN_WINDOW)
  if (res.ok !== true) throw new Error(`region:apply failed: ${JSON.stringify(res)}`)
  return res
}

/** `region:get` as the admin. */
export function regionOf(backend: Backend): Promise<Envelope> {
  return backend.invoke('region:get', {}, ADMIN_WINDOW)
}

/** The stored `company.region` value (raw text) or null. */
export async function storedRegion(backend: Backend): Promise<string | null> {
  const rows = await backend.sql<{ value: string }>(
    "SELECT value FROM settings WHERE key = 'company.region'"
  )
  return rows[0]?.value ?? null
}

/** The `tax.*` settings a region writes, key → raw value. */
export async function taxSettings(backend: Backend): Promise<Record<string, string | null>> {
  const rows = await backend.sql<{ key: string; value: string | null }>(
    "SELECT key, value FROM settings WHERE key LIKE 'tax.%' ORDER BY key"
  )
  return Object.fromEntries(rows.map((r) => [r.key, r.value]))
}

export interface TaxCodeRow {
  id: string
  code: string
  name: string
  rate: string
  kind: string
  is_withholding: number
  output_account_code: string | null
  input_account_code: string | null
  is_active: number
  created_at: number
  updated_at: number
}

/** Every tax_codes row in insertion order. */
export function taxCodeRows(backend: Backend): Promise<TaxCodeRow[]> {
  return backend.sql<TaxCodeRow>(
    `SELECT id, code, name, rate, kind, is_withholding, output_account_code, input_account_code,
            is_active, created_at, updated_at
     FROM tax_codes ORDER BY rowid`
  )
}

export type CodeSpec = Omit<TaxCodeRow, 'id' | 'created_at' | 'updated_at'>

/** A non-withholding preset code: kind both, 2200 / 1400, active. */
function vat(code: string, name: string, rate: string): CodeSpec {
  return {
    code,
    name,
    rate,
    kind: 'both',
    is_withholding: 0,
    output_account_code: '2200',
    input_account_code: '1400',
    is_active: 1,
  }
}

/** D4 row 10, in preset order. */
export const GB_CODES: CodeSpec[] = [
  vat('VAT20', 'VAT 20%', '20'),
  vat('VAT5', 'VAT 5%', '5'),
  vat('VAT0', 'VAT 0%', '0'),
]
/** D4 row 15. */
export const US_CODES: CodeSpec[] = [vat('NOTAX', 'No tax', '0')]
/** D4 row 1 with the two withholding codes. */
export const ID_CODES: CodeSpec[] = [
  vat('PPN11', 'PPN 11%', '11'),
  vat('PPN12', 'PPN 12%', '12'),
  vat('PPN0', 'PPN 0%', '0'),
  {
    code: 'PPH23',
    name: 'PPh 23 2%',
    rate: '2',
    kind: 'sales',
    is_withholding: 1,
    output_account_code: null,
    input_account_code: '1420',
    is_active: 1,
  },
  {
    code: 'PPH42',
    name: 'PPh 4(2)',
    rate: '0',
    kind: 'sales',
    is_withholding: 1,
    output_account_code: null,
    input_account_code: '5810',
    is_active: 1,
  },
]

/** Rows as `taxCodeRows` reads them, with the id dropped. */
export function withoutIds(rows: TaxCodeRow[]): Array<Omit<TaxCodeRow, 'id'>> {
  return rows.map(({ id: _id, ...rest }) => rest)
}

/** Expected rows (minus id) for a preset written at `at`. */
export function presetRows(codes: CodeSpec[], at: number): Array<Omit<TaxCodeRow, 'id'>> {
  return codes.map((c) => ({ ...c, created_at: at, updated_at: at }))
}

/** Seeded account names by code: `seedName('1100', 'en')` → 'Cash'. */
export function seedName(code: string, lang: 'id' | 'en'): string {
  const names = DEFAULT_ACCOUNT_NAMES[code]
  if (names === undefined) throw new Error(`not a seeded account: ${code}`)
  return names[lang]
}

export interface CatalogueEntry {
  code: string
  name: string
  symbol: string
  decimals: number
}

/** `src/shared/data/currencies.json`, read now (D1). */
export function currencyCatalogue(): CatalogueEntry[] {
  const path = resolve('./src/shared/data/currencies.json')
  return JSON.parse(readFileSync(path, 'utf8')) as CatalogueEntry[]
}

/** One `currencies:list` entry for `code`, from the catalogue. */
export function currencyAnswer(code: string, isActive: boolean) {
  const c = currencyCatalogue().find((x) => x.code === code)
  if (c === undefined) throw new Error(`not in currencies.json: ${code}`)
  return { code: c.code, name: c.name, symbol: c.symbol, decimalPlaces: c.decimals, isActive }
}

/** Every table and setting a refused `region:apply` must leave alone. */
export async function regionFootprint(backend: Backend): Promise<unknown> {
  return {
    settings: await backend.sql('SELECT key, value FROM settings ORDER BY key'),
    currencies: await backend.sql('SELECT * FROM currencies ORDER BY code'),
    taxCodes: await backend.sql('SELECT * FROM tax_codes ORDER BY rowid'),
    accounts: await backend.sql('SELECT code, name FROM chart_of_accounts ORDER BY code'),
    audit: await backend.sql(
      "SELECT entity, entity_id, action FROM audit_log WHERE action != 'login' ORDER BY rowid"
    ),
  }
}
