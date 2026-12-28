/**
 * E-invoicing and email reference data and shared constants
 * (plan e-invoicing, D1, D3, D4 and D13).
 *
 * `src/shared/data/einvoice-codes.json` is the single source for the
 * Peppol EAS, units, VATEX and ICD code lists and the Singapore tax
 * categories; the Rust port embeds the same file with `include_str!`.
 */
import codesData from './data/einvoice-codes.json'
import { findCountry } from './reference'

export const EINVOICE_FORMATS = ['peppol-bis-3', 'pint-sg', 'pint-aunz'] as const
export const MAIL_DOCUMENT_TYPES = [
  'sales_invoice',
  'sales_quote',
  'sales_order',
  'sales_credit_note',
  'delivery_order',
  'customer_statement',
  'purchase_order',
  'purchase_debit_note',
] as const

export const EMAIL_RE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/

export type EinvoiceFormat = (typeof EINVOICE_FORMATS)[number]
export type MailDocumentType = (typeof MAIL_DOCUMENT_TYPES)[number]

interface EinvoiceCodesData {
  readonly eas: readonly string[]
  readonly units: Readonly<Record<string, readonly string[]>>
  readonly sgCategories: Readonly<Record<string, string>>
  readonly sgExemptionReasonCode: string
  readonly sgNoVatCategory: string
  readonly vatex: readonly string[]
  readonly icd: readonly string[]
}

const CODES: EinvoiceCodesData = codesData

export const EAS_CODES: readonly string[] = CODES.eas
export const VATEX_CODES: readonly string[] = CODES.vatex
export const ICD_CODES: readonly string[] = CODES.icd
export const SG_CATEGORIES = CODES.sgCategories
export const SG_EXEMPTION_REASON_CODE = CODES.sgExemptionReasonCode
export const SG_NO_VAT_CATEGORY = CODES.sgNoVatCategory

/** True when the code is a known ISO 3166-1 alpha-2 country. */
export function isKnownCountry(code: string): boolean {
  return findCountry(code) !== undefined
}

const UNIT_BY_KEY = new Map<string, string>()
for (const [code, keys] of Object.entries(CODES.units)) {
  for (const key of keys) UNIT_BY_KEY.set(key, code)
}

/** UN/ECE Rec 20/21 unit code for a free-text unit; unknown values fall back to C62 (one). */
export function unitCodeFor(uom: string): string {
  return UNIT_BY_KEY.get(uom.trim().toLowerCase()) ?? 'C62'
}

function allDigits(value: string): boolean {
  if (value.length === 0) return false
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 48 || code > 57) return false
  }
  return true
}

function digitAt(value: string, index: number): number {
  return value.charCodeAt(index) - 48
}

/**
 * D4 identifier check digits. The six schemes with a Peppol rule are
 * checked; any other scheme has no check and answers true.
 */
export function checkIdentifier(scheme: string, value: string): boolean {
  switch (scheme) {
    case '0088': {
      // GLN: 13 digits, data digits weighted 3,1,3,... from the right.
      if (value.length !== 13 || !allDigits(value)) return false
      let sum = 0
      for (let i = 0; i < 12; i += 1) {
        sum += digitAt(value, 11 - i) * (i % 2 === 0 ? 3 : 1)
      }
      return digitAt(value, 12) === (10 - (sum % 10)) % 10
    }
    case '0151': {
      // ABN: first digit minus 1, then weights 10..19, sum mod 89 = 0.
      if (value.length !== 11 || !allDigits(value)) return false
      const weights = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19] as const
      let sum = 0
      for (const [i, weight] of weights.entries()) {
        const digit = digitAt(value, i) - (i === 0 ? 1 : 0)
        sum += digit * weight
      }
      return sum % 89 === 0
    }
    case '0192': {
      // NO org. no.: 9 digits, weights 3,2,7,6,5,4,3,2; mod-11 check digit.
      if (value.length !== 9 || !allDigits(value)) return false
      if (Number(value) === 0) return false
      const weights = [3, 2, 7, 6, 5, 4, 3, 2] as const
      let sum = 0
      for (const [i, weight] of weights.entries()) {
        sum += digitAt(value, i) * weight
      }
      const expected = (11 - (sum % 11)) % 11
      return expected !== 10 && expected === digitAt(value, 8)
    }
    case '0184': {
      // DK CVR: format only, with or without the DK prefix.
      const digits = value.startsWith('DK') ? value.slice(2) : value
      return digits.length === 8 && allDigits(digits)
    }
    case '0208': {
      // BE enterprise no.: last two digits = 97 - (first eight mod 97).
      if (value.length !== 10 || !allDigits(value)) return false
      const firstEight = Number(value.slice(0, 8))
      const lastTwo = Number(value.slice(8))
      return lastTwo === 97 - (firstEight % 97)
    }
    case '0007': {
      // SE org. no.: Luhn over the first 9 digits, check digit is the 10th.
      if (value.length !== 10 || !allDigits(value)) return false
      let sum = 0
      for (let i = 0; i < 9; i += 1) {
        let product = digitAt(value, i) * (i % 2 === 0 ? 2 : 1)
        if (product > 9) product -= 9
        sum += product
      }
      return digitAt(value, 9) === (10 - (sum % 10)) % 10
    }
    default:
      return true
  }
}
