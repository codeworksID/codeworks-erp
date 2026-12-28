/**
 * Peppol BIS 3.0 national rules (PEPPOL-EN16931-UBL, "country specific"):
 * the fatal ones a file of this app can break. Mirrored by
 * `crates/erp-core/src/einvoice/national.rs`.
 *
 * Address rules come as groups: the first missing part names the rule.
 */
import { checkIdentifier } from '../../shared/einvoice'
import type { EinvoiceModel, PartyModel } from './build'

type Check = (failed: boolean, rule: string, field: string, message: string) => void

/** `[value, rule, field]` in the rule book's order. */
type Part = readonly [value: string | null, rule: string, field: string]

const SELLER_ADDRESS = 'Sellers in this country must state their street, city and postal code.'
const BUYER_ADDRESS = 'The buyer street, city and postal code are required.'
const PAYMENT = 'A bank account for the payment is required.'

const digits = (value: string, length: number): boolean =>
  value.length === length && /^[0-9]+$/.test(value)

/** An IBAN by shape; the account field allows spaces. */
export const isIban = (account: string | null): boolean =>
  account !== null && /^[A-Z]{2}[0-9]{2}[A-Za-z0-9]{11,30}$/.test(account.replaceAll(' ', ''))

/** Germany to Germany: rules DE-R-* apply, and credit notes repeat the account. */
export const isGermanDomestic = (model: Pick<EinvoiceModel, 'format' | 'seller' | 'buyer'>) =>
  model.format === 'peppol-bis-3' && model.seller.country === 'DE' && model.buyer.country === 'DE'

/** Denmark to Denmark: a plain credit transfer (30) is not allowed. */
export const isDanishDomestic = (model: Pick<EinvoiceModel, 'format' | 'seller' | 'buyer'>) =>
  model.format === 'peppol-bis-3' && model.seller.country === 'DK' && model.buyer.country === 'DK'

export function checkNationalRules(model: EinvoiceModel, check: Check): void {
  if (model.format !== 'peppol-bis-3') return
  const { seller, buyer, lines } = model
  const credit = model.documentType === 'sales_credit_note'
  const account = model.payment.paymentAccountId
  const vat = seller.vatId?.replaceAll(' ', '') ?? null
  const vatCountry = vat === null ? seller.country : vat.slice(0, 2)

  const complete = (parts: readonly Part[], message: string): void => {
    const missing = parts.find(([value]) => value === null || value === '')
    if (missing) check(true, missing[1], missing[2], message)
  }
  const scheme = (
    party: PartyModel,
    allowed: readonly string[],
    rule: string,
    field: string,
    required: boolean,
    message: string
  ): void =>
    check(
      party.legalId === null ? required : !allowed.includes(party.legalIdScheme ?? ''),
      rule,
      field,
      message
    )

  if (isGermanDomestic(model)) {
    check(account === null, 'DE-R-001', 'BG-16', PAYMENT)
    complete(
      [
        [seller.city, 'DE-R-003', 'BT-37'],
        [seller.postalCode, 'DE-R-004', 'BT-38'],
      ],
      SELLER_ADDRESS
    )
    check(seller.phone === '', 'DE-R-006', 'BT-42', 'The seller telephone number is required.')
    check(seller.email === '', 'DE-R-007', 'BT-43', 'The seller email address is required.')
    complete(
      [
        [buyer.city, 'DE-R-008', 'BT-52'],
        [buyer.postalCode, 'DE-R-009', 'BT-53'],
      ],
      BUYER_ADDRESS
    )
  }

  if (seller.country === 'NL') {
    const kvk = 'Dutch companies are identified by their KvK (0106) or OIN (0190) number.'
    check(
      credit && model.invoiceNumber === null,
      'NL-R-001',
      'BT-25',
      'A Dutch credit note must name the invoice it corrects.'
    )
    complete(
      [
        [seller.street, 'NL-R-002', 'BT-35'],
        [seller.city, 'NL-R-002', 'BT-37'],
        [seller.postalCode, 'NL-R-002', 'BT-38'],
      ],
      SELLER_ADDRESS
    )
    scheme(seller, ['0106', '0190'], 'NL-R-003', 'BT-30', false, kvk)
    if (buyer.country === 'NL') {
      complete(
        [
          [buyer.street, 'NL-R-004', 'BT-50'],
          [buyer.city, 'NL-R-004', 'BT-52'],
          [buyer.postalCode, 'NL-R-004', 'BT-53'],
        ],
        BUYER_ADDRESS
      )
      scheme(buyer, ['0106', '0190'], 'NL-R-005', 'BT-47', false, kvk)
    }
    check(!credit && model.payable.gt(0) && account === null, 'NL-R-007', 'BG-16', PAYMENT)
  }

  if (vatCountry === 'IT') {
    complete(
      [
        [seller.street, 'IT-R-002', 'BT-35'],
        [seller.city, 'IT-R-003', 'BT-37'],
        [seller.postalCode, 'IT-R-004', 'BT-38'],
      ],
      SELLER_ADDRESS
    )
  }

  if (vatCountry === 'NO' && vat !== null) {
    const number = vat.slice(2, -3)
    check(
      !(vat.endsWith('MVA') && checkIdentifier('0192', number)),
      'NO-R-001',
      'BT-31',
      'A Norwegian VAT number is NO, the nine-digit organisation number and MVA.'
    )
  }

  if (seller.country === 'DK') {
    const cvr = 'Danish companies are identified by their CVR number (scheme 0184).'
    scheme(seller, ['0184'], seller.legalId === null ? 'DK-R-002' : 'DK-R-014', 'BT-30', true, cvr)
    if (buyer.country === 'DK') {
      check(
        !credit && account !== null && !isIban(account),
        'DK-R-005',
        'BT-84',
        'Between Danish companies the bank account must be an IBAN.'
      )
      scheme(buyer, ['0184'], 'DK-R-017', 'BT-47', false, cvr)
    }
  }

  if (seller.country === 'SE') {
    check(
      vat?.startsWith('SE') === true && !digits(vat.slice(2), 12),
      'SE-R-001',
      'BT-31',
      'A Swedish VAT number is SE and twelve digits.'
    )
    check(
      seller.legalId !== null && !checkIdentifier('0007', seller.legalId),
      'SE-R-004',
      'BT-30',
      'A Swedish organisation number has ten digits and a check digit.'
    )
    check(
      vat?.startsWith('SE') === true &&
        buyer.country === 'SE' &&
        lines.some((l) => l.outCategory === 'S' && ![6, 12, 25].some((rate) => l.rate.eq(rate))),
      'SE-R-006',
      'BT-152',
      'Between Swedish companies the standard VAT rate is 6, 12 or 25 %.'
    )
  }

  if (seller.country === 'IS') {
    const kennitala = 'Icelandic companies are identified by their kennitala (scheme 0196).'
    scheme(seller, ['0196'], 'IS-R-002', 'BT-30', true, kennitala)
    complete(
      [
        [seller.street, 'IS-R-003', 'BT-35'],
        [seller.postalCode, 'IS-R-003', 'BT-38'],
      ],
      SELLER_ADDRESS
    )
    if (buyer.country === 'IS') {
      scheme(buyer, ['0196'], 'IS-R-004', 'BT-47', true, kennitala)
      complete(
        [
          [buyer.street, 'IS-R-005', 'BT-50'],
          [buyer.postalCode, 'IS-R-005', 'BT-53'],
        ],
        BUYER_ADDRESS
      )
    }
  }

  check(
    seller.country === 'GR' || vatCountry === 'GR' || vatCountry === 'EL',
    'GR-R-004-1',
    'BT-122',
    'Greek sellers need a MARK number from the tax authority, which this app cannot add.'
  )
}
