/**
 * Offline e-invoice rules (plan e-invoicing, D8), run on the model in the
 * table's order. Mirrored by `crates/erp-core/src/einvoice/validate.rs`.
 */
import type { EinvoiceFormat } from '../../shared/einvoice'
import type { EinvoiceModel, LineModel, PartyModel } from './build'
import { checkNationalRules } from './national'

export interface EinvoiceIssue {
  rule: string
  severity: 'error' | 'warning'
  field: string
  message: string
}

const ALLOWED: Readonly<Record<EinvoiceFormat, readonly string[]>> = {
  'peppol-bis-3': ['S', 'Z', 'E', 'AE', 'K', 'G', 'O'],
  'pint-sg': ['S', 'Z', 'E', 'G', 'O'],
  'pint-aunz': ['S', 'Z', 'E', 'G', 'O'],
}

/** Categories whose rate must be zero, with their names in the messages. */
const ZERO_RATED: ReadonlyArray<{ code: string; name: string; reason: boolean; both: boolean }> = [
  { code: 'Z', name: 'Z (zero rated)', reason: false, both: false },
  { code: 'E', name: 'E (exempt)', reason: true, both: false },
  { code: 'AE', name: 'AE (reverse charge)', reason: true, both: true },
  { code: 'K', name: 'K (intra-community supply)', reason: true, both: true },
  { code: 'G', name: 'G (export)', reason: true, both: false },
]

const hasReason = (line: LineModel): boolean =>
  line.exemption.code !== null || line.exemption.text !== null

const lacksPrefix = (vatId: string | null): boolean => vatId !== null && !/^[A-Z]{2}/.test(vatId)

const lacksLegalId = (party: PartyModel, scheme: string): boolean =>
  party.legalId === null || party.legalIdScheme !== scheme

export function validateEinvoice(model: EinvoiceModel): EinvoiceIssue[] {
  const { format, seller, buyer, lines, sgTrigger, ngMode } = model
  const issues: EinvoiceIssue[] = []
  const check = (failed: boolean, rule: string, field: string, message: string): void => {
    if (failed) issues.push({ rule, severity: 'error', field, message })
  }
  const bis = format === 'peppol-bis-3'
  const aunz = format === 'pint-aunz'

  check(seller.name === '', 'BR-06', 'BT-27', 'Seller name is required.')
  check(
    seller.endpointId === null,
    'PEPPOL-EN16931-R020',
    'BT-34',
    'Seller electronic address (endpoint) is required.'
  )
  check(
    seller.vatId === null && seller.legalId === null,
    'BR-CO-26',
    'BT-31',
    'A seller VAT identifier or legal registration identifier is required.'
  )
  check(
    bis && lacksPrefix(seller.vatId),
    'BR-CO-09',
    'BT-31',
    'The seller VAT identifier must start with a two-letter country prefix.'
  )
  check(
    bis && lacksPrefix(buyer.vatId),
    'BR-CO-09',
    'BT-48',
    'The buyer VAT identifier must start with a two-letter country prefix.'
  )
  check(
    aunz && seller.country === 'AU' && lacksLegalId(seller, '0151'),
    'ALIGNED-IBR-001-AUNZ',
    'BT-30',
    'An Australian seller needs its ABN as legal registration identifier (scheme 0151).'
  )
  check(
    aunz && seller.country === 'NZ' && lacksLegalId(seller, '0088'),
    'ALIGNED-IBR-002-AUNZ',
    'BT-30',
    'A New Zealand seller needs its NZBN as legal registration identifier (scheme 0088).'
  )
  check(
    sgTrigger && (seller.street === null || seller.postalCode === null),
    'BR-106-GST-SG',
    'BT-35',
    'PINT SG needs the seller street and postal code.'
  )
  check(
    sgTrigger && seller.legalId === null,
    'BR-112-GST-SG',
    'BT-30',
    'PINT SG needs the seller legal registration identifier.'
  )
  check(
    buyer.endpointId === null,
    'PEPPOL-EN16931-R010',
    'BT-49',
    'Buyer electronic address (endpoint) is required.'
  )
  check(buyer.country === null, 'BR-11', 'BT-55', 'Buyer country code is required.')
  check(
    aunz && buyer.country === 'AU' && lacksLegalId(buyer, '0151'),
    'ALIGNED-IBR-004-AUNZ',
    'BT-47',
    'An Australian buyer needs its ABN as legal registration identifier (scheme 0151).'
  )
  check(
    aunz && buyer.country === 'NZ' && lacksLegalId(buyer, '0088'),
    'ALIGNED-IBR-005-AUNZ',
    'BT-47',
    'A New Zealand buyer needs its NZBN as legal registration identifier (scheme 0088).'
  )
  check(
    sgTrigger && (buyer.street === null || buyer.postalCode === null),
    'BR-107-GST-SG',
    'BT-50',
    'PINT SG needs the buyer street and postal code.'
  )
  check(
    ngMode && buyer.vatId !== null,
    'BR-NG-02-GST-SG',
    'BT-48',
    'A seller without a GST number must not state the buyer GST identifier.'
  )
  check(
    model.buyerReference === null,
    'PEPPOL-EN16931-R003',
    'BT-10',
    'A buyer reference is required.'
  )
  check(
    sgTrigger && model.documentType === 'sales_credit_note' && model.reason === null,
    'BR-111-GST-SG',
    'BT-22',
    'A PINT SG credit note needs the reason for the credit.'
  )
  check(lines.length === 0, 'BR-16', 'BG-25', 'The document needs at least one line.')
  check(
    lines.some((l) => l.name === ''),
    'BR-25',
    'BT-153',
    'Every line needs an item name.'
  )

  const disallowed = lines.find((l) => !ALLOWED[format].includes(l.category))
  check(
    disallowed !== undefined,
    'ERP-E11',
    'BT-118',
    `Tax category ${disallowed?.category} cannot be used in format ${format}.`
  )
  const sgCode =
    format === 'pint-sg'
      ? undefined
      : lines.find((l) => l.exemption.code === 'ES33' || l.exemption.code === 'ESN33')
  check(
    sgCode !== undefined,
    'ERP-E12',
    'BT-121',
    `Exemption reason code ${sgCode?.exemption.code} is only valid in format pint-sg.`
  )

  const standard = lines.filter((l) => l.category === 'S')
  check(
    ngMode ? lines.some((l) => l.rate.gt(0)) : standard.length > 0 && seller.vatId === null,
    'BR-S-02',
    'BT-31',
    'Lines in category S (standard rate) need the seller VAT identifier.'
  )
  check(
    standard.some((l) => l.rate.isZero()),
    'BR-S-05',
    'BT-152',
    'Lines in category S (standard rate) must have a rate above 0 %.'
  )
  for (const { code, name, reason, both } of ZERO_RATED) {
    const own = lines.filter((l) => l.category === code)
    if (own.length === 0) continue
    if (both) {
      check(
        seller.vatId === null || buyer.vatId === null,
        `BR-${code}-02`,
        'BT-31',
        `Category ${name} needs the seller and buyer VAT identifiers.`
      )
    } else {
      check(
        !ngMode && seller.vatId === null,
        `BR-${code}-02`,
        'BT-31',
        `Lines in category ${name} need the seller VAT identifier.`
      )
    }
    check(
      own.some((l) => !l.rate.isZero()),
      `BR-${code}-05`,
      'BT-152',
      `Lines in category ${name} must have a 0 % rate.`
    )
    check(
      reason && own.some((l) => !hasReason(l)),
      `BR-${code}-10`,
      'BT-121',
      `Category ${name} needs an exemption reason code or text.`
    )
  }

  const outside = format === 'pint-sg' ? [] : lines.filter((l) => l.category === 'O')
  if (outside.length > 0) {
    check(
      seller.vatId !== null || buyer.vatId !== null,
      'BR-O-02',
      'BT-31',
      'Category O (not subject to VAT) must not carry seller or buyer VAT identifiers.'
    )
    check(
      outside.some((l) => !l.rate.isZero()),
      'BR-O-05',
      'BT-152',
      'Lines in category O (not subject to VAT) must have a 0 % rate.'
    )
    check(
      outside.some((l) => !hasReason(l)),
      'BR-O-10',
      'BT-121',
      'Category O (not subject to VAT) needs an exemption reason code or text.'
    )
    check(
      outside.length < lines.length,
      'BR-O-11',
      'BT-118',
      'An invoice with category O must not contain other categories.'
    )
  }
  check(
    model.sgdUnavailable,
    'ERP-E10',
    'BT-6',
    'PINT SG needs the GST amount in SGD, but the base currency is not SGD.'
  )
  check(
    model.rounding.abs().gte(1),
    'ERP-E01',
    'BT-115',
    'The stored invoice total does not match its lines.'
  )
  checkNationalRules(model, check)

  // The unit map never answers C62 itself, so C62 on an item means "unknown".
  const unknown = new Set<string>()
  for (const line of lines) {
    if (line.uom !== null && line.unitCode === 'C62') unknown.add(line.uom)
  }
  for (const uom of unknown) {
    issues.push({
      rule: 'ERP-W01',
      severity: 'warning',
      field: 'BT-130',
      message: `Unit "${uom}" has no UN/ECE code; C62 (one) is used.`,
    })
  }
  return issues
}
