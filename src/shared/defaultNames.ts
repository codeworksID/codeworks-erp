/**
 * Names of records the app creates itself (the seeded chart of accounts
 * and the default warehouse), in both UI languages. The database keeps
 * whatever was seeded; the renderer shows a still-default name in the
 * active language, and a name the business changed exactly as typed.
 */

import accountNames from './data/default-account-names.json'

export interface BilingualName {
  readonly id: string
  readonly en: string
}

/**
 * Seeded chart of accounts by code (Indonesian = the seeded DB name).
 * The table lives in `data/default-account-names.json` so the Rust port
 * reads the same names for its region rename and `taxes:save` check.
 */
export const DEFAULT_ACCOUNT_NAMES: Readonly<Record<string, BilingualName>> = accountNames

/** The warehouse created on first boot (code MAIN). */
export const DEFAULT_WAREHOUSE_CODE = 'MAIN'
export const DEFAULT_WAREHOUSE_NAME: BilingualName = { id: 'Gudang Utama', en: 'Main Warehouse' }

function pick(names: BilingualName, name: string, locale: string): string {
  return name === names.id || name === names.en ? names[locale === 'id' ? 'id' : 'en'] : name
}

/** Account name in `locale` when it is still the seeded default for `code`. */
export function localizeAccountName(
  code: string | null | undefined,
  name: string,
  locale: string
): string {
  const names = code ? DEFAULT_ACCOUNT_NAMES[code] : undefined
  return names ? pick(names, name, locale) : name
}

/**
 * For warehouse names stored on documents (no code alongside): the
 * default warehouse's seeded name in either language → `locale`'s.
 */
export function localizeWarehouseLabel(name: string, locale: string): string {
  return pick(DEFAULT_WAREHOUSE_NAME, name, locale)
}

/** Warehouse name in `locale` when it is the untouched default warehouse. */
export function localizeWarehouseName(
  code: string | null | undefined,
  name: string,
  locale: string
): string {
  return code === DEFAULT_WAREHOUSE_CODE ? pick(DEFAULT_WAREHOUSE_NAME, name, locale) : name
}
