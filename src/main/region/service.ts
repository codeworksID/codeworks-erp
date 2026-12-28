/**
 * Company region and currency catalogue (plan global-ready, design D2/D3).
 *
 * The region lives in the `company.region` setting as compact JSON with a
 * fixed key order. When the key is missing the effective region is the
 * Indonesian default with `configured: false`; the boot upgrade
 * (`ensureRegion`) writes that default for a database that already has
 * users, and `region:apply` replaces it, activates the base currency,
 * seeds the country's tax preset and renames the seeded chart.
 *
 * Money and quantity stay decimal strings; only ids are generated here.
 */
import type Database from 'better-sqlite3'
import { nanoid } from 'nanoid'
import { DEFAULT_ACCOUNT_NAMES } from '../../shared/defaultNames'
import type { TaxPreset } from '../../shared/reference'
import {
  currencies as currencyCatalogue,
  findCountry,
  findCurrency,
  presetFor,
} from '../../shared/reference'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getDb } from '../db/connection'

/** The settings key that holds the JSON region. */
export const REGION_SETTING_KEY = 'company.region'
export const TAX_ROUNDING_SETTING_KEY = 'tax.rounding'
export const TAX_DEFAULT_SALES_KEY = 'tax.default_sales_code'
export const TAX_DEFAULT_PURCHASE_KEY = 'tax.default_purchase_code'

/** Tables where any row locks the region (design D2). */
const LOCKED_TABLES = [
  'journal_entries',
  'sales_invoices',
  'vendor_bills',
  'sales_quotes',
  'sales_orders',
  'purchase_orders',
  'sales_credit_notes',
  'purchase_debit_notes',
  'payroll_runs',
] as const

export interface StoredRegion {
  country: string
  baseCurrency: string
  timezone: string
  fiscalYearStartMonth: number
}

export interface EffectiveRegion extends StoredRegion {
  configured: boolean
}

export interface RegionInfo extends EffectiveRegion {
  locked: boolean
  taxLabel: string
  taxIdLabel: string
}

export interface CurrencyListing {
  code: string
  name: string
  symbol: string
  decimalPlaces: number
  isActive: boolean
}

export type RegionErrorCode =
  | 'UNKNOWN_COUNTRY'
  | 'UNKNOWN_CURRENCY'
  | 'INVALID_TIMEZONE'
  | 'REGION_LOCKED'
  | 'BASE_CURRENCY_REQUIRED'

/** A refusal the module dispatcher maps to `{ ok: false, code, message }`. */
export class RegionError extends Error {
  constructor(
    readonly code: RegionErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'RegionError'
  }
}

/** The effective region when `company.region` is missing (design D2). */
const DEFAULT_REGION: StoredRegion = {
  country: 'ID',
  baseCurrency: 'IDR',
  timezone: 'Asia/Jakarta',
  fiscalYearStartMonth: 1,
}

/** Parsed region per open database handle; cleared whenever it is written. */
const regionCache = new WeakMap<Database.Database, StoredRegion>()

const nowUtc = (): number => Math.floor(Date.now() / 1000)

/** The stored region, or null when the key is missing / unreadable. */
function readStoredRegion(db: Database.Database): StoredRegion | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(REGION_SETTING_KEY) as
    | { value: string | null }
    | undefined
  const raw = row?.value
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<StoredRegion>
    if (
      typeof parsed.country !== 'string' ||
      typeof parsed.baseCurrency !== 'string' ||
      typeof parsed.timezone !== 'string' ||
      !Number.isInteger(parsed.fiscalYearStartMonth)
    ) {
      return null
    }
    return {
      country: parsed.country,
      baseCurrency: parsed.baseCurrency,
      timezone: parsed.timezone,
      fiscalYearStartMonth: parsed.fiscalYearStartMonth as number,
    }
  } catch {
    return null
  }
}

function serializeRegion(region: StoredRegion): string {
  // Key order is part of the stored contract (design D2).
  return JSON.stringify({
    country: region.country,
    baseCurrency: region.baseCurrency,
    timezone: region.timezone,
    fiscalYearStartMonth: region.fiscalYearStartMonth,
  })
}

/**
 * The usable region for `db`: the stored one when present, else the ID
 * default with `configured: false`. Cached per handle.
 */
export function effectiveRegion(db: Database.Database = getDb()): EffectiveRegion {
  const cached = regionCache.get(db)
  if (cached) return { ...cached, configured: true }
  const stored = readStoredRegion(db)
  if (stored) {
    regionCache.set(db, stored)
    return { ...stored, configured: true }
  }
  return { ...DEFAULT_REGION, configured: false }
}

/** The base currency the region names (IDR while unset). */
export function baseCurrency(db: Database.Database = getDb()): string {
  return effectiveRegion(db).baseCurrency
}

/** The region's IANA time zone (Asia/Jakarta while unset). */
export function regionTimezone(db: Database.Database = getDb()): string {
  return effectiveRegion(db).timezone
}

/** The company's tax rounding (down while the region is unset or ID). */
export function taxRounding(db: Database.Database = getDb()): 'down' | 'half_up' {
  const stored = db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .get(TAX_ROUNDING_SETTING_KEY) as { value: string | null } | undefined
  return stored?.value === 'half_up' ? 'half_up' : 'down'
}

/** `region:get`'s answer: the region, its lock state and its tax labels. */
export function regionInfo(db: Database.Database = getDb()): RegionInfo {
  const region = effectiveRegion(db)
  const preset = presetFor(region.country)
  return {
    country: region.country,
    baseCurrency: region.baseCurrency,
    timezone: region.timezone,
    fiscalYearStartMonth: region.fiscalYearStartMonth,
    configured: region.configured,
    locked: isRegionLocked(db),
    taxLabel: preset?.taxLabel ?? 'Tax',
    taxIdLabel: preset?.taxIdLabel ?? 'Tax ID',
  }
}

function isRegionLocked(db: Database.Database): boolean {
  for (const table of LOCKED_TABLES) {
    const row = db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()
    if (row !== undefined) return true
  }
  return false
}

/** True when Node accepts `timezone` as an IANA zone name. */
function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone })
    return true
  } catch {
    return false
  }
}

function putSetting(
  db: Database.Database,
  key: string,
  value: string | null,
  now: number,
  actor: string | null
): void {
  db.prepare(
    `INSERT INTO settings (key, value, updated_at, updated_by_user_id)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at,
       updated_by_user_id = excluded.updated_by_user_id`
  ).run(key, value, now, actor)
}

function deleteSetting(db: Database.Database, key: string): void {
  db.prepare('DELETE FROM settings WHERE key = ?').run(key)
}

/**
 * Replace `tax_codes` with the preset's codes (preset order) and point
 * `tax.default_sales_code` / `tax.default_purchase_code` at their ids.
 * A country without a preset gets no codes, no defaults and half-up.
 */
function seedTaxPreset(
  db: Database.Database,
  preset: TaxPreset | undefined,
  now: number,
  actor: string | null
): void {
  db.prepare('DELETE FROM tax_codes').run()
  if (!preset) {
    deleteSetting(db, TAX_DEFAULT_SALES_KEY)
    deleteSetting(db, TAX_DEFAULT_PURCHASE_KEY)
    putSetting(db, TAX_ROUNDING_SETTING_KEY, 'half_up', now, actor)
    return
  }

  const ids = new Map<string, string>()
  const insert = db.prepare(
    `INSERT INTO tax_codes
       (id, code, name, rate, kind, is_withholding, output_account_code, input_account_code,
        is_active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
  )
  for (const code of preset.codes) {
    const id = nanoid()
    ids.set(code.code, id)
    insert.run(
      id,
      code.code,
      code.name,
      code.rate,
      code.kind,
      code.isWithholding ? 1 : 0,
      code.outputAccountCode,
      code.inputAccountCode,
      now,
      now
    )
  }

  const sales = preset.defaultSales === null ? undefined : ids.get(preset.defaultSales)
  if (sales) putSetting(db, TAX_DEFAULT_SALES_KEY, sales, now, actor)
  else deleteSetting(db, TAX_DEFAULT_SALES_KEY)
  const purchase = preset.defaultPurchase === null ? undefined : ids.get(preset.defaultPurchase)
  if (purchase) putSetting(db, TAX_DEFAULT_PURCHASE_KEY, purchase, now, actor)
  else deleteSetting(db, TAX_DEFAULT_PURCHASE_KEY)
  putSetting(db, TAX_ROUNDING_SETTING_KEY, preset.rounding, now, actor)
}

/** Rename seeded accounts into the region's language, both ways (D2). */
function renameSeededAccounts(db: Database.Database, country: string, now: number): void {
  const target: 'id' | 'en' = country === 'ID' ? 'id' : 'en'
  const source: 'id' | 'en' = target === 'id' ? 'en' : 'id'
  const rename = db.prepare(
    'UPDATE chart_of_accounts SET name = ?, updated_at = ? WHERE code = ? AND name = ?'
  )
  for (const [code, names] of Object.entries(DEFAULT_ACCOUNT_NAMES)) {
    rename.run(names[target], now, code, names[source])
  }
}

/** Insert the base currency row when missing and switch it on. */
function activateBaseCurrency(db: Database.Database, code: string): void {
  const currency = findCurrency(code)
  if (!currency) return
  db.prepare(
    `INSERT OR IGNORE INTO currencies (code, name, symbol, decimal_places, is_active)
     VALUES (?, ?, ?, ?, 1)`
  ).run(currency.code, currency.name, currency.symbol, currency.decimals)
  db.prepare('UPDATE currencies SET is_active = 1 WHERE code = ?').run(code)
}

export interface RegionInput {
  country: string
  baseCurrency: string
  timezone: string
  fiscalYearStartMonth: number
}

/** Refuse a region the catalogue does not know. Reads and writes nothing. */
export function validateRegion(input: RegionInput): void {
  if (!findCountry(input.country)) {
    throw new RegionError('UNKNOWN_COUNTRY', `Unknown country: ${input.country}`)
  }
  if (!findCurrency(input.baseCurrency)) {
    throw new RegionError('UNKNOWN_CURRENCY', `Unknown currency: ${input.baseCurrency}`)
  }
  if (!isValidTimezone(input.timezone)) {
    throw new RegionError('INVALID_TIMEZONE', `Unknown time zone: ${input.timezone}`)
  }
}

/**
 * `region:apply` (admin): validate against the catalogue, then write the
 * region, the currency, the preset and the chart rename in one transaction
 * with one audit row.
 */
export function applyRegion(input: RegionInput): RegionInfo {
  validateRegion(input)
  const db = getDb()
  if (isRegionLocked(db)) {
    throw new RegionError(
      'REGION_LOCKED',
      'The region cannot change once documents or journal entries exist'
    )
  }

  const previous = readStoredRegion(db)
  const region: StoredRegion = {
    country: input.country,
    baseCurrency: input.baseCurrency,
    timezone: input.timezone,
    fiscalYearStartMonth: input.fiscalYearStartMonth,
  }
  const now = nowUtc()
  const actor = getCurrentActorUserId()

  db.transaction(() => {
    putSetting(db, REGION_SETTING_KEY, serializeRegion(region), now, actor)
    activateBaseCurrency(db, region.baseCurrency)
    seedTaxPreset(db, presetFor(region.country), now, actor)
    renameSeededAccounts(db, region.country, now)
    audit({
      entity: 'company',
      entityId: 'region',
      action: 'update',
      before: previous,
      after: { ...region },
      tsUtc: now,
    })
  })()

  regionCache.delete(db)
  return regionInfo(db)
}

/**
 * Boot upgrade (design D2): give an existing database the ID region and,
 * when it has no tax codes yet, the ID preset and its defaults. A fresh
 * install (no users) stays unconfigured; an existing region is never
 * overwritten and no audit row is written.
 */
export function ensureRegion(db: Database.Database, now: number): void {
  const exists = db.prepare('SELECT 1 FROM settings WHERE key = ?').get(REGION_SETTING_KEY)
  if (exists !== undefined) return
  const users = db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }
  if (users.n === 0) return

  const idRegion = { ...DEFAULT_REGION }
  db.transaction(() => {
    putSetting(db, REGION_SETTING_KEY, serializeRegion(idRegion), now, null)
    const codes = db.prepare('SELECT COUNT(*) AS n FROM tax_codes').get() as { n: number }
    if (codes.n === 0) seedTaxPreset(db, presetFor(idRegion.country), now, null)
  })()
  regionCache.delete(db)
}

/** `currencies:list`: the catalogue, active ones by default (design D3). */
export function listCurrencies(
  includeInactive = false,
  db: Database.Database = getDb()
): CurrencyListing[] {
  const rows = db.prepare('SELECT code FROM currencies WHERE is_active = 1').all() as Array<{
    code: string
  }>
  const active = new Set(rows.map((row) => row.code))
  return currencyCatalogue()
    .filter((currency) => includeInactive || active.has(currency.code))
    .map((currency) =>
      currencyListing(currency.code, currency.name, currency.symbol, currency.decimals, active)
    )
}

function currencyListing(
  code: string,
  name: string,
  symbol: string,
  decimalPlaces: number,
  active: ReadonlySet<string>
): CurrencyListing {
  return { code, name, symbol, decimalPlaces, isActive: active.has(code) }
}

/** `currencies:setActive` (admin): turn a catalogue currency on or off. */
export function setCurrencyActive(input: { code: string; isActive: boolean }): CurrencyListing {
  const currency = findCurrency(input.code)
  if (!currency) {
    throw new RegionError('UNKNOWN_CURRENCY', `Unknown currency: ${input.code}`)
  }
  const db = getDb()
  if (!input.isActive && input.code === baseCurrency(db)) {
    throw new RegionError('BASE_CURRENCY_REQUIRED', 'The base currency must stay active')
  }
  const existing = db.prepare('SELECT is_active FROM currencies WHERE code = ?').get(input.code) as
    | { is_active: number }
    | undefined
  const before = existing ? existing.is_active === 1 : false
  const now = nowUtc()

  db.transaction(() => {
    if (existing) {
      db.prepare('UPDATE currencies SET is_active = ? WHERE code = ?').run(
        input.isActive ? 1 : 0,
        input.code
      )
    } else {
      db.prepare(
        `INSERT INTO currencies (code, name, symbol, decimal_places, is_active)
         VALUES (?, ?, ?, ?, ?)`
      ).run(
        currency.code,
        currency.name,
        currency.symbol,
        currency.decimals,
        input.isActive ? 1 : 0
      )
    }
    audit({
      entity: 'currencies',
      entityId: input.code,
      action: 'update',
      before: { isActive: before },
      after: { isActive: input.isActive },
      tsUtc: now,
    })
  })()

  return {
    code: currency.code,
    name: currency.name,
    symbol: currency.symbol,
    decimalPlaces: currency.decimals,
    isActive: input.isActive,
  }
}
