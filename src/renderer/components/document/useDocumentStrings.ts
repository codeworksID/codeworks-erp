/**
 * Translated fixed captions for generated documents (see
 * `DocumentStrings` in the template engine).
 *
 * A document can be printed in a different language than the app UI
 * (template setting `localization.language`), so the captions resolve
 * from the catalog of an explicit locale rather than the UI `t`.
 */
import { MESSAGES } from '@renderer/i18n/catalog'
import { DEFAULT_LOCALE, translate, useOptionalLocale } from '@renderer/i18n/LocaleProvider'
import type { DocumentLocale } from '@renderer/lib/documentTemplateConfig'
import type { DocumentStrings } from '@renderer/lib/documentTemplateEngine'
import {
  baseCurrency,
  type RegionSnapshot,
  taxIdLabel,
  taxLabel,
  useRegion,
} from '@renderer/state/Region'
import { LOCALE_TAGS } from '@shared/locales'
import { useMemo } from 'react'

const INTL_TAG: Readonly<Record<DocumentLocale, string>> = LOCALE_TAGS

const KEYS: Record<keyof DocumentStrings, string> = {
  paymentInfo: 'doc.paymentInfo',
  bank: 'doc.bank',
  accountNumber: 'doc.accountNumber',
  accountHolder: 'doc.accountHolder',
  branch: 'doc.branch',
  terms: 'doc.terms',
  code: 'doc.code',
  taxId: 'doc.taxId',
  documentDetails: 'doc.documentDetails',
  currency: 'doc.currency',
  colNo: 'doc.colNo',
  colDescription: 'doc.colDescription',
  colQty: 'doc.colQty',
  colUnitPrice: 'doc.colUnitPrice',
  colTax: 'doc.colTax',
  colAmount: 'doc.colAmount',
  subtotal: 'doc.subtotal',
  discount: 'doc.discount',
  tax: 'doc.tax',
  grandTotal: 'doc.grandTotal',
  amountPaid: 'doc.amountPaid',
  balanceDue: 'doc.balanceDue',
  exchangeRate: 'doc.exchangeRate',
  totalInBase: 'doc.totalInBase',
  taxInBase: 'doc.taxInBase',
}

const cache = new Map<string, DocumentStrings>()

/** Document captions in `locale` (pure; safe outside React). */
export function documentStringsFor(
  locale: DocumentLocale,
  region?: RegionSnapshot
): DocumentStrings {
  const cur = region?.baseCurrency ?? baseCurrency()
  const tax = region?.taxLabel ?? taxLabel()
  const taxId = region?.taxIdLabel ?? taxIdLabel()
  const key = `${locale}|${cur}|${tax}|${taxId}`
  const hit = cache.get(key)
  if (hit) return hit
  const catalog = MESSAGES[locale]
  const out = {} as DocumentStrings
  for (const [field, k] of Object.entries(KEYS) as [keyof DocumentStrings, string][]) {
    out[field] = translate(catalog, INTL_TAG[locale], k)
  }
  out.taxId = taxId
  out.tax = out.tax.includes('(') ? out.tax.replace(/\([^)]*\)/, `(${tax})`) : tax
  out.totalInBase = out.totalInBase.replace(/IDR/g, cur)
  out.taxInBase = `${tax} (${cur})`
  cache.set(key, out)
  return out
}

/**
 * Captions in `locale`, or in the app UI language when omitted (falls
 * back to the default locale outside a LocaleProvider).
 */
export function useDocumentStrings(locale?: DocumentLocale): DocumentStrings {
  const ui = useOptionalLocale()?.locale ?? DEFAULT_LOCALE
  const effective = locale ?? ui
  const region = useRegion()
  return useMemo(() => documentStringsFor(effective, region), [effective, region])
}
