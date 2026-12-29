/**
 * The totals block of every document form, computed like the core will:
 * base currency, the company's tax rounding and the rate of each picked tax
 * code go into `documentAmounts`.
 */
import { baseCurrency, regionCountry, subscribeRegion } from '@renderer/state/Region'
import { useEffect, useMemo, useState } from 'react'
import type { DocumentSide } from './constants'
import {
  type DocumentAmounts,
  documentAmounts,
  type LineDraft,
  type TaxRounding,
} from './lineItems'
import { defaultTaxCodeIdForSide, findTaxCode, taxCodesForSide, useTaxCodes } from './TaxCodePicker'

let cachedRounding: TaxRounding | null = null
// Another region may round another way.
subscribeRegion(() => {
  cachedRounding = null
})

async function loadTaxRounding(): Promise<TaxRounding | null> {
  if (cachedRounding) return cachedRounding
  try {
    const res = await window.api.getSettings({})
    if (!res.ok) return null
    const stored = res.settings.find((s) => s.key === 'tax.rounding')?.value
    cachedRounding = stored === 'half_up' ? 'half_up' : 'down'
    return cachedRounding
  } catch {
    return null
  }
}

/** The company's `tax.rounding` setting; what its region seeds until it loads. */
export function useTaxRounding(): TaxRounding {
  const [rounding, setRounding] = useState<TaxRounding | null>(cachedRounding)
  useEffect(() => {
    let cancelled = false
    void loadTaxRounding().then((next) => {
      if (!cancelled && next) setRounding(next)
    })
    return () => {
      cancelled = true
    }
  }, [])
  return rounding ?? (regionCountry() === 'ID' ? 'down' : 'half_up')
}

export function useDocumentAmounts(
  lines: readonly LineDraft[],
  opts: { side: DocumentSide; currency: string; pricesIncludeTax?: boolean | undefined }
): DocumentAmounts {
  const { side, currency, pricesIncludeTax = false } = opts
  const rounding = useTaxRounding()
  const { taxCodes, defaults } = useTaxCodes()
  return useMemo(() => {
    const codes = taxCodesForSide(taxCodes, side)
    const fallback = defaultTaxCodeIdForSide(taxCodes, defaults, side)
    return documentAmounts(
      lines.map((l) => {
        const taxCodeId = l.taxCodeId ?? fallback
        return { ...l, taxCodeId, taxRate: findTaxCode(codes, taxCodeId)?.rate ?? l.taxRate }
      }),
      { currency, baseCurrency: baseCurrency(), rounding, pricesIncludeTax }
    )
  }, [lines, side, currency, pricesIncludeTax, rounding, taxCodes, defaults])
}
