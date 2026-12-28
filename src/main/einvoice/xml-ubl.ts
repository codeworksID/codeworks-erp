/**
 * UBL 2.1 writer for the e-invoice model (plan e-invoicing, D7). Two spaces
 * per level, one element per line, empty elements left out. Mirrored byte
 * for byte by `crates/erp-core/src/einvoice/ubl.rs`.
 */
import type Decimal from 'decimal.js'
import { elA, type XmlAttr } from '../reports/xml'
import { type EinvoiceModel, type LineModel, m2, type PartyModel } from './build'
import { isDanishDomestic, isGermanDomestic } from './national'

const CAC = 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2'
const CBC = 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2'

const PROFILES = {
  'peppol-bis-3': {
    customization: 'urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0',
    profile: 'urn:fdc:peppol.eu:2017:poacc:billing:01:1.0',
    scheme: 'VAT',
  },
  'pint-sg': {
    customization: 'urn:peppol:pint:billing-1@sg-1',
    profile: 'urn:peppol:bis:billing',
    scheme: 'GST',
  },
  'pint-aunz': {
    customization: 'urn:peppol:pint:billing-1@aunz-1',
    profile: 'urn:peppol:bis:billing',
    scheme: 'GST',
  },
} as const

type Lines = string[]

/** A `cbc:` element; nothing when the value is empty. */
function leaf(name: string, value: string | null, attrs: readonly XmlAttr[] = []): Lines {
  const line = elA('', `cbc:${name}`, attrs, value)
  return line === null ? [] : [line]
}

/** A `cac:` element around its children; nothing when there are none. */
function node(name: string, ...children: Lines[]): Lines {
  const inner = children.flat()
  if (inner.length === 0) return []
  return [`<cac:${name}>`, ...inner.map((line) => `  ${line}`), `</cac:${name}>`]
}

function party(wrapper: string, p: PartyModel, scheme: string): Lines {
  const address =
    p.country === null
      ? []
      : node(
          'PostalAddress',
          leaf('StreetName', p.street),
          leaf('CityName', p.city),
          leaf('PostalZone', p.postalCode),
          node('Country', leaf('IdentificationCode', p.country))
        )
  const tax =
    p.vatId === null
      ? []
      : node('PartyTaxScheme', leaf('CompanyID', p.vatId), node('TaxScheme', leaf('ID', scheme)))
  return node(
    wrapper,
    node(
      'Party',
      leaf('EndpointID', p.endpointId, [['schemeID', p.endpointScheme]]),
      address,
      tax,
      node(
        'PartyLegalEntity',
        leaf('RegistrationName', p.name),
        leaf('CompanyID', p.legalId, [['schemeID', p.legalIdScheme]])
      ),
      node(
        'Contact',
        // German rules want a contact point and phone; the company is the contact.
        leaf('Name', p.phone === '' ? null : p.name),
        leaf('Telephone', p.phone),
        leaf('ElectronicMail', p.email)
      )
    )
  )
}

/** BR-53-GST-SG: a document total in SGD, carried as a document reference. */
function sgdReference(type: string, amount: Decimal | undefined): Lines {
  if (amount === undefined) return []
  return node(
    'AdditionalDocumentReference',
    leaf('ID', 'SGD'),
    leaf('DocumentTypeCode', type),
    leaf('DocumentDescription', m2(amount))
  )
}

const EXEMPT = ['E', 'AE', 'K', 'G', 'O']

/** Serialise the model; the caller has already checked the rules. */
export function einvoiceXml(model: EinvoiceModel): string {
  const { customization, profile, scheme } = PROFILES[model.format]
  const credit = model.documentType === 'sales_credit_note'
  const root = credit ? 'CreditNote' : 'Invoice'
  const cur: XmlAttr[] = [['currencyID', model.currency]]

  const invoiceLine = (line: LineModel, index: number): Lines => {
    const unit: XmlAttr[] = [['unitCode', line.unitCode]]
    return node(
      `${root}Line`,
      leaf('ID', String(index + 1)),
      leaf(credit ? 'CreditedQuantity' : 'InvoicedQuantity', line.qty, unit),
      leaf('LineExtensionAmount', m2(line.net), cur),
      node(
        'Item',
        leaf('Name', line.name),
        node('SellersItemIdentification', leaf('ID', line.sku)),
        node(
          'ClassifiedTaxCategory',
          leaf('ID', line.outCategory),
          leaf('Percent', line.outPercent),
          node('TaxScheme', leaf('ID', scheme))
        )
      ),
      node('Price', leaf('PriceAmount', line.price, cur), leaf('BaseQuantity', line.baseQty, unit))
    )
  }

  const payment =
    (credit && !isGermanDomestic(model)) || model.payment.paymentAccountId === null
      ? []
      : node(
          'PaymentMeans',
          // 58 is a transfer to an IBAN; Danish rules do not allow the general 30.
          leaf('PaymentMeansCode', isDanishDomestic(model) ? '58' : '30'),
          leaf('PaymentID', model.label),
          node(
            'PayeeFinancialAccount',
            leaf('ID', model.payment.paymentAccountId),
            leaf('Name', model.payment.paymentAccountName),
            node('FinancialInstitutionBranch', leaf('ID', model.payment.paymentBic))
          )
        )
  const delivery = model.lines.some((l) => l.category === 'K')
    ? node(
        'Delivery',
        leaf('ActualDeliveryDate', model.issueDate),
        node(
          'DeliveryLocation',
          node(
            'Address',
            leaf('CityName', model.buyer.city),
            leaf('PostalZone', model.buyer.postalCode),
            node('Country', leaf('IdentificationCode', model.buyer.country))
          )
        )
      )
    : []
  const subtotals = model.groups.flatMap((g) => {
    const exempt = EXEMPT.includes(g.internalCategory)
    const sgCode = g.exemption.code === 'ES33' || g.exemption.code === 'ESN33'
    return node(
      'TaxSubtotal',
      leaf('TaxableAmount', m2(g.taxable), cur),
      leaf('TaxAmount', m2(g.tax), cur),
      node(
        'TaxCategory',
        leaf('ID', g.category),
        // DE-R-014 wants a rate in the summary even where no VAT applies.
        leaf('Percent', g.percent ?? (isGermanDomestic(model) ? '0' : null)),
        leaf('TaxExemptionReasonCode', exempt && !sgCode ? g.exemption.code : null),
        leaf('TaxExemptionReason', exempt ? g.exemption.text : null),
        node('TaxScheme', leaf('ID', scheme))
      )
    )
  })

  const body = [
    leaf('CustomizationID', customization),
    leaf('ProfileID', profile),
    leaf('ID', model.label),
    leaf('UUID', model.uuid),
    leaf('IssueDate', model.issueDate),
    leaf('DueDate', model.dueDate),
    credit ? leaf('CreditNoteTypeCode', '381') : leaf('InvoiceTypeCode', '380'),
    leaf('Note', model.reason),
    leaf('DocumentCurrencyCode', model.currency),
    leaf('TaxCurrencyCode', model.sgd === null ? null : 'SGD'),
    leaf('BuyerReference', model.buyerReference),
    node('BillingReference', node('InvoiceDocumentReference', leaf('ID', model.invoiceNumber))),
    sgdReference('sgdtotal-excl-gst', model.sgd?.exclusive),
    sgdReference('sgdtotal-incl-gst', model.sgd?.inclusive),
    party('AccountingSupplierParty', model.seller, scheme),
    party('AccountingCustomerParty', model.buyer, scheme),
    delivery,
    payment,
    node('PaymentTerms', leaf('Note', `Net ${model.termsDays} days`)),
    node('TaxTotal', leaf('TaxAmount', m2(model.taxTotal), cur), subtotals),
    model.sgd === null
      ? []
      : node('TaxTotal', leaf('TaxAmount', m2(model.sgd.tax), [['currencyID', 'SGD']])),
    node(
      'LegalMonetaryTotal',
      leaf('LineExtensionAmount', m2(model.lineTotal), cur),
      leaf('TaxExclusiveAmount', m2(model.lineTotal), cur),
      leaf('TaxInclusiveAmount', m2(model.inclusiveTotal), cur),
      leaf('PayableRoundingAmount', model.rounding.isZero() ? null : m2(model.rounding), cur),
      leaf('PayableAmount', m2(model.payable), cur)
    ),
    ...model.lines.map(invoiceLine),
  ].flat()

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<${root} xmlns="urn:oasis:names:specification:ubl:schema:xsd:${root}-2" xmlns:cac="${CAC}" xmlns:cbc="${CBC}">`,
    ...body.map((line) => `  ${line}`),
    `</${root}>`,
    '',
  ].join('\n')
}
