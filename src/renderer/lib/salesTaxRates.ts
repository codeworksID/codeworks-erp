/**
 * The tax percentages offered where a screen takes one rate for the whole
 * sale (the cashier, project billing). Indonesia keeps its PPN rates;
 * elsewhere they come from the company's own sales tax codes.
 */
import {
  findTaxCode,
  taxCodesForSide,
  useTaxCodes,
} from '@renderer/components/documents/TaxCodePicker'
import { useRegion } from '@renderer/state/Region'
import { useMemo } from 'react'

const PPN_RATES: readonly string[] = ['11', '12']

export interface SalesTaxRates {
  /** Rates above zero, lowest first. */
  rates: readonly string[]
  /** The rate a new record starts with. */
  defaultRate: string
  /** What the tax is called here ("PPN", "VAT", "GST"). */
  label: string
}

export function useSalesTaxRates(): SalesTaxRates {
  const { country, taxLabel } = useRegion()
  const { taxCodes, defaults } = useTaxCodes()
  return useMemo(() => {
    if (country === 'ID') return { rates: PPN_RATES, defaultRate: '11', label: taxLabel }
    const values = taxCodesForSide(taxCodes, 'sales')
      .map((c) => Number(c.rate))
      .filter((r) => r > 0)
    const rates = [...new Set(values)].sort((a, b) => a - b).map(String)
    const standard = findTaxCode(taxCodes, defaults.salesCodeId ?? undefined)
    return { rates, defaultRate: standard ? String(Number(standard.rate)) : '0', label: taxLabel }
  }, [country, taxLabel, taxCodes, defaults])
}
