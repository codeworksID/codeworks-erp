/**
 * Reference data shared by both engines (plan global-ready, design D1).
 *
 * The JSON files under `src/shared/data/` are the single source: the
 * renderer and main process import them here, and the Rust port parses
 * the same files with `include_str!` in `crates/erp-core/src/reference.rs`.
 */
import countriesData from './data/countries.json'
import currenciesData from './data/currencies.json'
import taxPresetsData from './data/tax-presets.json'

export interface Country {
  readonly code: string
  readonly name: string
  readonly currency: string
  readonly locale: string
}

export interface Currency {
  readonly code: string
  readonly name: string
  readonly symbol: string
  readonly decimals: number
}

export interface TaxPresetCode {
  readonly code: string
  readonly name: string
  readonly rate: string
  readonly kind: 'sales' | 'purchase' | 'both'
  readonly isWithholding: boolean
  readonly outputAccountCode: string | null
  readonly inputAccountCode: string | null
}

export interface TaxPreset {
  readonly country: string
  readonly name: string
  readonly taxLabel: string
  readonly taxIdLabel: string
  readonly ratesAsOf: string
  readonly rounding: 'half_up' | 'down'
  readonly defaultSales: string | null
  readonly defaultPurchase: string | null
  readonly codes: readonly TaxPresetCode[]
}

const COUNTRIES = countriesData as readonly Country[]
const CURRENCIES = currenciesData as readonly Currency[]
const TAX_PRESETS = taxPresetsData as readonly TaxPreset[]

const COUNTRY_BY_CODE = new Map(COUNTRIES.map((country) => [country.code, country]))
const CURRENCY_BY_CODE = new Map(CURRENCIES.map((currency) => [currency.code, currency]))
const PRESET_BY_COUNTRY = new Map(TAX_PRESETS.map((preset) => [preset.country, preset]))

const COUNTRIES_BY_NAME: readonly Country[] = [...COUNTRIES].sort((a, b) =>
  a.name.localeCompare(b.name, 'en')
)

/** Every ISO 3166-1 alpha-2 country, sorted by name. */
export function countries(): readonly Country[] {
  return COUNTRIES_BY_NAME
}

/** Every active ISO 4217 currency, sorted by code. */
export function currencies(): readonly Currency[] {
  return CURRENCIES
}

/** The tax presets of design D4, in preset order. */
export function taxPresets(): readonly TaxPreset[] {
  return TAX_PRESETS
}

export function findCountry(code: string): Country | undefined {
  return COUNTRY_BY_CODE.get(code)
}

export function findCurrency(code: string): Currency | undefined {
  return CURRENCY_BY_CODE.get(code)
}

/** The country's tax preset, or undefined when it has none. */
export function presetFor(country: string): TaxPreset | undefined {
  return PRESET_BY_COUNTRY.get(country)
}

/** ISO 4217 minor units; a code the catalogue does not know has two. */
export function currencyDecimals(code: string): number {
  return CURRENCY_BY_CODE.get(code)?.decimals ?? 2
}
