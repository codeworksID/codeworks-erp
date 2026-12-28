/**
 * Shared constants for document screens (sales + purchasing).
 *
 * `standardTaxRate()` is the rate new lines start with. Indonesia's standard
 * PPN is 11%; change it here (one place) when the rate changes. Elsewhere a
 * line starts untaxed and takes the company's default tax code, if it has one.
 */
import { baseCurrency, regionCountry } from '@renderer/state/Region'
import type { CashAccountCode } from '@shared/ipc'

/** Default tax percentage for new document lines. */
export function standardTaxRate(): string {
  return regionCountry() === 'ID' ? '11' : '0'
}

const COMMON_CURRENCIES = ['IDR', 'USD', 'SGD', 'EUR'] as const

/** Currencies offered on documents and contacts, the company's own first. */
export function currencyOptions(...also: string[]): string[] {
  return [...new Set([baseCurrency(), ...COMMON_CURRENCIES, ...also])]
}

/** Payment terms used when a party has none (days). */
export const DEFAULT_PAYMENT_TERMS_DAYS = 30

/** The two built-in cash / bank accounts (more come from `cashAccounts:list`). */
export const CASH_ACCOUNT_OPTIONS: readonly CashAccountCode[] = ['1110', '1100']

/** Default account for a new payment: Bank. */
export const DEFAULT_CASH_ACCOUNT: CashAccountCode = '1110'

/** Which side of the business a document belongs to. */
export type DocumentSide = 'sales' | 'purchase'

/** Party kind for PartyCombobox. */
export type PartyKind = 'customer' | 'supplier'

export const SECONDS_PER_DAY = 86_400
