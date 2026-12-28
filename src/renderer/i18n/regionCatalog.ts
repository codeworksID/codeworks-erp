/**
 * Messages for a company outside Indonesia (or with another base currency).
 *
 * The catalogs name Indonesian taxes and the rupiah. For other companies a
 * `<key>@world` message replaces its base message, and the names that are
 * left (PPN, NPWP, IDR) become the company's own.
 */
const WORLD = '@world'

export interface CatalogRegion {
  country: string
  baseCurrency: string
  taxLabel: string
  taxIdLabel: string
}

export function catalogForRegion(
  catalog: Readonly<Record<string, string>>,
  region: CatalogRegion
): Readonly<Record<string, string>> {
  const abroad = region.country !== 'ID'
  if (!abroad && region.baseCurrency === 'IDR') return catalog
  const localize = (message: string): string => {
    let out = message.replace(/\bIDR\b/g, region.baseCurrency)
    if (abroad) {
      out = out
        .replace(/^[^()（）]*[（(]NPWP[)）]$/, region.taxIdLabel)
        .replace(/^[^()（）]*[（(]PPN[)）]$/, region.taxLabel)
        .replace(/\bNPWP\b/g, region.taxIdLabel)
        .replace(/\bPPN\b/g, region.taxLabel)
    }
    return out
  }
  const out: Record<string, string> = {}
  for (const [key, message] of Object.entries(catalog)) {
    out[key] = localize((abroad && catalog[key + WORLD]) || message)
  }
  return out
}
