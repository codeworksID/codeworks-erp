/**
 * The language in use, for helpers called outside React (error texts,
 * account names). LocaleProvider keeps it in sync on every change; the
 * components that show the result re-render through `useT` as usual.
 */
import { localizeAccountName } from '@shared/defaultNames'
import { regionCountry } from '../state/Region'

type T = (key: string, vars?: Record<string, string | number>) => string

let active: { t: T; locale: string } | null = null

export function setActiveLanguage(t: T, locale: string): void {
  active = { t, locale }
}

export function activeT(): T | null {
  return active?.t ?? null
}

/** Seeded accounts named after an Indonesian tax, as other countries read them. */
const WORLD_NAMES: Readonly<Record<string, string>> = {
  'Prepaid PPh 23': 'Prepaid Withholding Tax',
  'PPh 21 Payable': 'Employee Income Tax Payable',
  'BPJS Payable': 'Social Security Payable',
  'Employer BPJS Expense': 'Employer Social Security Expense',
}

/** An account's name: seeded names in the user's language, own names as typed. */
export function accountName(
  code: string | null | undefined,
  name: string,
  locale: string = active?.locale ?? 'en'
): string {
  const shown = localizeAccountName(code, name, locale)
  return regionCountry() === 'ID' ? shown : (WORLD_NAMES[shown] ?? shown)
}
