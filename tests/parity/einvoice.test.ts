/**
 * Parity — e-invoice files (plan e-invoicing, D1-D6): seller and buyer
 * e-invoice identity, Peppol BIS Billing 3.0 / PINT / PINT SG / PINT A-NZ
 * UBL files for posted sales invoices and credit notes, the native
 * validation rules, the export to `<data>/exports/`, and a Coretax
 * e-Faktur byte-for-byte regression.
 *
 * Runs against the TypeScript backend (oracle) and the Rust port. Both
 * must write byte-identical XML; every expected file below is written out
 * in full or as exact fragments.
 *
 * Covered:
 *   - einvoice:getConfig / setConfig: defaults per region, round trip,
 *     tax-code categories, endpoint check digits, refusals, audit, admin only;
 *   - einvoice:getPartySettings / setPartySettings: defaults, round trip,
 *     refusals, audit, any signed-in user;
 *   - einvoice:validate: the rule table (D5) and its order;
 *   - einvoice:export: full BIS 3.0 invoice and credit note files, tax-
 *     inclusive lines, payable rounding, exemption reasons, unit fallback,
 *     the three PINT flavours, refusals, nothing written on failure, audit;
 *   - validation of every payload and the sign-in gate on all six channels;
 *   - reports:exportEfaktur still writes the same Coretax bytes.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ABN_BAD,
  ABN_OK,
  ADMIN_ONLY,
  AU_REGION,
  applyRegion,
  auditOf,
  BARE,
  BE_BAD,
  BE_OK,
  BIS3_ID,
  BIS3_PROFILE,
  CN1,
  CUST,
  count,
  DE_CONFIG,
  DE_PARTY,
  DE_REGION,
  DK_BAD,
  DK_OK,
  EINVOICE_CHANNELS,
  expectInvalid,
  GLN_BAD,
  GLN_OK,
  GUEST_WINDOW,
  guard,
  INV1,
  INV1_FIXTURE,
  INV2,
  ITEM_W,
  ITEM_Z,
  indent,
  insertCreditNote,
  insertCustomer,
  insertInvoice,
  insertItem,
  localNoon,
  NO_BAD,
  NO_OK,
  NZ_REGION,
  ok,
  PINT_AUNZ_ID,
  PINT_PROFILE,
  PINT_SG_ID,
  readExport,
  SE_BAD,
  SE_OK,
  SG_REGION,
  seedDeWorld,
  sgUuid,
  taxCodeId,
  xml,
} from './einvoice-kit'
import { ADMIN_WINDOW, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, T0 } from './harness'
import { startWithHost } from './host-kit'

vi.mock('electron', async () => (await import('./host-kit')).hostElectronMock('einvoice'))

const NS =
  'xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"'

const SELLER_DE = [
  '<cac:AccountingSupplierParty>',
  '  <cac:Party>',
  '    <cbc:EndpointID schemeID="9930">DE123456789</cbc:EndpointID>',
  '    <cac:PostalAddress>',
  '      <cbc:StreetName>Hauptstrasse 1</cbc:StreetName>',
  '      <cbc:CityName>Berlin</cbc:CityName>',
  '      <cbc:PostalZone>10115</cbc:PostalZone>',
  '      <cac:Country>',
  '        <cbc:IdentificationCode>DE</cbc:IdentificationCode>',
  '      </cac:Country>',
  '    </cac:PostalAddress>',
  '    <cac:PartyTaxScheme>',
  '      <cbc:CompanyID>DE123456789</cbc:CompanyID>',
  '      <cac:TaxScheme>',
  '        <cbc:ID>VAT</cbc:ID>',
  '      </cac:TaxScheme>',
  '    </cac:PartyTaxScheme>',
  '    <cac:PartyLegalEntity>',
  '      <cbc:RegistrationName>Kita GmbH</cbc:RegistrationName>',
  '      <cbc:CompanyID>HRB12345</cbc:CompanyID>',
  '    </cac:PartyLegalEntity>',
  '    <cac:Contact>',
  '      <cbc:Name>Kita GmbH</cbc:Name>',
  '      <cbc:Telephone>+49 30 1234567</cbc:Telephone>',
  '      <cbc:ElectronicMail>billing@kita.example</cbc:ElectronicMail>',
  '    </cac:Contact>',
  '  </cac:Party>',
  '</cac:AccountingSupplierParty>',
]

const BUYER_DE = [
  '<cac:AccountingCustomerParty>',
  '  <cac:Party>',
  `    <cbc:EndpointID schemeID="0088">${GLN_OK}</cbc:EndpointID>`,
  '    <cac:PostalAddress>',
  '      <cbc:StreetName>Ringstrasse 5</cbc:StreetName>',
  '      <cbc:CityName>Hamburg</cbc:CityName>',
  '      <cbc:PostalZone>20095</cbc:PostalZone>',
  '      <cac:Country>',
  '        <cbc:IdentificationCode>DE</cbc:IdentificationCode>',
  '      </cac:Country>',
  '    </cac:PostalAddress>',
  '    <cac:PartyTaxScheme>',
  '      <cbc:CompanyID>DE987654321</cbc:CompanyID>',
  '      <cac:TaxScheme>',
  '        <cbc:ID>VAT</cbc:ID>',
  '      </cac:TaxScheme>',
  '    </cac:PartyTaxScheme>',
  '    <cac:PartyLegalEntity>',
  '      <cbc:RegistrationName>Muster &amp; Co KG</cbc:RegistrationName>',
  '    </cac:PartyLegalEntity>',
  '    <cac:Contact>',
  '      <cbc:ElectronicMail>ap@muster.example</cbc:ElectronicMail>',
  '    </cac:Contact>',
  '  </cac:Party>',
  '</cac:AccountingCustomerParty>',
]

function paymentMeans(paymentId: string): string[] {
  return [
    '<cac:PaymentMeans>',
    '  <cbc:PaymentMeansCode>30</cbc:PaymentMeansCode>',
    `  <cbc:PaymentID>${paymentId}</cbc:PaymentID>`,
    '  <cac:PayeeFinancialAccount>',
    '    <cbc:ID>DE89370400440532013000</cbc:ID>',
    '    <cbc:Name>Kita GmbH</cbc:Name>',
    '    <cac:FinancialInstitutionBranch>',
    '      <cbc:ID>COBADEFFXXX</cbc:ID>',
    '    </cac:FinancialInstitutionBranch>',
    '  </cac:PayeeFinancialAccount>',
    '</cac:PaymentMeans>',
  ]
}

const TERMS_30 = ['<cac:PaymentTerms>', '  <cbc:Note>Net 30 days</cbc:Note>', '</cac:PaymentTerms>']

/** `<cac:TaxCategory>` / `<cac:ClassifiedTaxCategory>` body. */
function category(
  tag: 'TaxCategory' | 'ClassifiedTaxCategory',
  id: string,
  percent: string | null,
  scheme = 'VAT',
  reason: { code?: string; text?: string } = {}
): string[] {
  return [
    `<cac:${tag}>`,
    `  <cbc:ID>${id}</cbc:ID>`,
    ...(percent === null ? [] : [`  <cbc:Percent>${percent}</cbc:Percent>`]),
    ...(reason.code
      ? [`  <cbc:TaxExemptionReasonCode>${reason.code}</cbc:TaxExemptionReasonCode>`]
      : []),
    ...(reason.text ? [`  <cbc:TaxExemptionReason>${reason.text}</cbc:TaxExemptionReason>`] : []),
    '  <cac:TaxScheme>',
    `    <cbc:ID>${scheme}</cbc:ID>`,
    '  </cac:TaxScheme>',
    `</cac:${tag}>`,
  ]
}

function subtotal(taxable: string, tax: string, cat: string[], cur = 'EUR'): string[] {
  return [
    '<cac:TaxSubtotal>',
    `  <cbc:TaxableAmount currencyID="${cur}">${taxable}</cbc:TaxableAmount>`,
    `  <cbc:TaxAmount currencyID="${cur}">${tax}</cbc:TaxAmount>`,
    ...indent(2, cat),
    '</cac:TaxSubtotal>',
  ]
}

function monetary(
  lineExt: string,
  incl: string,
  payable: string,
  rounding: string | null = null,
  cur = 'EUR'
): string[] {
  return [
    '<cac:LegalMonetaryTotal>',
    `  <cbc:LineExtensionAmount currencyID="${cur}">${lineExt}</cbc:LineExtensionAmount>`,
    `  <cbc:TaxExclusiveAmount currencyID="${cur}">${lineExt}</cbc:TaxExclusiveAmount>`,
    `  <cbc:TaxInclusiveAmount currencyID="${cur}">${incl}</cbc:TaxInclusiveAmount>`,
    ...(rounding === null
      ? []
      : [
          `  <cbc:PayableRoundingAmount currencyID="${cur}">${rounding}</cbc:PayableRoundingAmount>`,
        ]),
    `  <cbc:PayableAmount currencyID="${cur}">${payable}</cbc:PayableAmount>`,
    '</cac:LegalMonetaryTotal>',
  ]
}

function line(f: {
  kind?: 'Invoice' | 'CreditNote'
  id: number
  unit: string
  qty: string
  net: string
  name: string
  sku: string | null
  cat: string[]
  price: string
  baseQty?: string
  cur?: string
}): string[] {
  const kind = f.kind ?? 'Invoice'
  const qtyTag = kind === 'Invoice' ? 'InvoicedQuantity' : 'CreditedQuantity'
  const cur = f.cur ?? 'EUR'
  return [
    `<cac:${kind}Line>`,
    `  <cbc:ID>${f.id}</cbc:ID>`,
    `  <cbc:${qtyTag} unitCode="${f.unit}">${f.qty}</cbc:${qtyTag}>`,
    `  <cbc:LineExtensionAmount currencyID="${cur}">${f.net}</cbc:LineExtensionAmount>`,
    '  <cac:Item>',
    `    <cbc:Name>${f.name}</cbc:Name>`,
    ...(f.sku === null
      ? []
      : [
          '    <cac:SellersItemIdentification>',
          `      <cbc:ID>${f.sku}</cbc:ID>`,
          '    </cac:SellersItemIdentification>',
        ]),
    ...indent(4, f.cat),
    '  </cac:Item>',
    '  <cac:Price>',
    `    <cbc:PriceAmount currencyID="${cur}">${f.price}</cbc:PriceAmount>`,
    ...(f.baseQty === undefined
      ? []
      : [`    <cbc:BaseQuantity unitCode="${f.unit}">${f.baseQty}</cbc:BaseQuantity>`]),
    '  </cac:Price>',
    `</cac:${kind}Line>`,
  ]
}

const S19 = (tag: 'TaxCategory' | 'ClassifiedTaxCategory') => category(tag, 'S', '19')
const S7 = (tag: 'TaxCategory' | 'ClassifiedTaxCategory') => category(tag, 'S', '7')

const INV1_XML = xml([
  '<?xml version="1.0" encoding="UTF-8"?>',
  `<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" ${NS}>`,
  `  <cbc:CustomizationID>${BIS3_ID}</cbc:CustomizationID>`,
  `  <cbc:ProfileID>${BIS3_PROFILE}</cbc:ProfileID>`,
  '  <cbc:ID>INV/2027/001</cbc:ID>',
  '  <cbc:IssueDate>2027-01-10</cbc:IssueDate>',
  '  <cbc:DueDate>2027-02-09</cbc:DueDate>',
  '  <cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>',
  '  <cbc:DocumentCurrencyCode>EUR</cbc:DocumentCurrencyCode>',
  '  <cbc:BuyerReference>PO-4711</cbc:BuyerReference>',
  ...indent(2, SELLER_DE),
  ...indent(2, BUYER_DE),
  ...indent(2, paymentMeans('INV/2027/001')),
  ...indent(2, TERMS_30),
  '  <cac:TaxTotal>',
  '    <cbc:TaxAmount currencyID="EUR">29.65</cbc:TaxAmount>',
  ...indent(4, subtotal('145.00', '27.55', S19('TaxCategory'))),
  ...indent(4, subtotal('29.97', '2.10', S7('TaxCategory'))),
  '  </cac:TaxTotal>',
  ...indent(2, monetary('174.97', '204.62', '204.62')),
  ...indent(
    2,
    line({
      id: 1,
      unit: 'H87',
      qty: '2',
      net: '25.00',
      name: 'Widget',
      sku: 'W-1',
      cat: S19('ClassifiedTaxCategory'),
      price: '12.5',
    })
  ),
  ...indent(
    2,
    line({
      id: 2,
      unit: 'HUR',
      qty: '1.5',
      net: '120.00',
      name: 'Service hour',
      sku: 'S-1',
      cat: S19('ClassifiedTaxCategory'),
      price: '80',
    })
  ),
  ...indent(
    2,
    line({
      id: 3,
      unit: 'EA',
      qty: '3',
      net: '29.97',
      name: 'Book',
      sku: 'B-1',
      cat: S7('ClassifiedTaxCategory'),
      price: '9.99',
    })
  ),
  '</Invoice>',
])

const CN1_XML = xml([
  '<?xml version="1.0" encoding="UTF-8"?>',
  `<CreditNote xmlns="urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2" ${NS}>`,
  `  <cbc:CustomizationID>${BIS3_ID}</cbc:CustomizationID>`,
  `  <cbc:ProfileID>${BIS3_PROFILE}</cbc:ProfileID>`,
  '  <cbc:ID>CN/2027/001</cbc:ID>',
  '  <cbc:IssueDate>2027-01-12</cbc:IssueDate>',
  '  <cbc:CreditNoteTypeCode>381</cbc:CreditNoteTypeCode>',
  '  <cbc:DocumentCurrencyCode>EUR</cbc:DocumentCurrencyCode>',
  '  <cbc:BuyerReference>PO-4711</cbc:BuyerReference>',
  '  <cac:BillingReference>',
  '    <cac:InvoiceDocumentReference>',
  '      <cbc:ID>INV/2027/001</cbc:ID>',
  '    </cac:InvoiceDocumentReference>',
  '  </cac:BillingReference>',
  ...indent(2, SELLER_DE),
  ...indent(2, BUYER_DE),
  // DE-R-001: a German credit note repeats the bank account.
  ...indent(2, paymentMeans('CN/2027/001')),
  ...indent(2, TERMS_30),
  '  <cac:TaxTotal>',
  '    <cbc:TaxAmount currencyID="EUR">2.38</cbc:TaxAmount>',
  ...indent(4, subtotal('12.50', '2.38', S19('TaxCategory'))),
  '  </cac:TaxTotal>',
  ...indent(2, monetary('12.50', '14.88', '14.88')),
  ...indent(
    2,
    line({
      kind: 'CreditNote',
      id: 1,
      unit: 'H87',
      qty: '1',
      net: '12.50',
      name: 'Widget',
      sku: 'W-1',
      cat: S19('ClassifiedTaxCategory'),
      price: '12.5',
    })
  ),
  '</CreditNote>',
])

const EMPTY_CONFIG_DE = {
  endpointScheme: null,
  endpointId: null,
  vatId: null,
  legalId: null,
  legalIdScheme: null,
  street: null,
  city: null,
  postalCode: null,
  paymentAccountId: null,
  paymentAccountName: null,
  paymentBic: null,
  defaultFormat: 'peppol-bis-3',
  taxCategories: [],
  updatedAt: null,
}

const CONFIG_KEYS = [
  'endpointScheme',
  'endpointId',
  'vatId',
  'legalId',
  'legalIdScheme',
  'street',
  'city',
  'postalCode',
  'paymentAccountId',
  'paymentAccountName',
  'paymentBic',
  'defaultFormat',
  'taxCategories',
  'updatedAt',
]

const PARTY_KEYS = [
  'customerId',
  'endpointScheme',
  'endpointId',
  'vatId',
  'legalId',
  'legalIdScheme',
  'countryCode',
  'street',
  'city',
  'postalCode',
  'buyerReference',
  'updatedAt',
]

function issue(rule: string, field: string, message: string, severity = 'error') {
  return { rule, severity, field, message }
}

const R010 = issue(
  'PEPPOL-EN16931-R010',
  'BT-49',
  'Buyer electronic address (endpoint) is required.'
)
const BR11 = issue('BR-11', 'BT-55', 'Buyer country code is required.')
const R003 = issue('PEPPOL-EN16931-R003', 'BT-10', 'A buyer reference is required.')
const R020 = issue(
  'PEPPOL-EN16931-R020',
  'BT-34',
  'Seller electronic address (endpoint) is required.'
)
const BRCO26 = issue(
  'BR-CO-26',
  'BT-31',
  'A seller VAT identifier or legal registration identifier is required.'
)
const BRS02 = issue(
  'BR-S-02',
  'BT-31',
  'Lines in category S (standard rate) need the seller VAT identifier.'
)

/** reports:exportEfaktur output on main before this plan (captured 2026-12-19, both backends). */
const CORETAX_GOLDEN = xml([
  '<?xml version="1.0" encoding="utf-8"?>',
  '<TaxInvoiceBulk xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="TaxInvoice.xsd">',
  '\t<TIN>0123456789012345</TIN>',
  '\t<ListOfTaxInvoice>',
  '\t\t<TaxInvoice>',
  '\t\t\t<TaxInvoiceDate>2027-01-10</TaxInvoiceDate>',
  '\t\t\t<TaxInvoiceOpt>Normal</TaxInvoiceOpt>',
  '\t\t\t<TrxCode>04</TrxCode>',
  '\t\t\t<AddInfo/>',
  '\t\t\t<CustomDoc/>',
  '\t\t\t<CustomDocMonthYear/>',
  '\t\t\t<RefDesc>INV/2027/001</RefDesc>',
  '\t\t\t<FacilityStamp/>',
  '\t\t\t<SellerIDTKU>0123456789012345000000</SellerIDTKU>',
  '\t\t\t<BuyerTin>0012345678901000</BuyerTin>',
  '\t\t\t<BuyerDocument>TIN</BuyerDocument>',
  '\t\t\t<BuyerCountry>IDN</BuyerCountry>',
  '\t\t\t<BuyerDocumentNumber/>',
  '\t\t\t<BuyerName>PT Pembeli &amp; Co</BuyerName>',
  '\t\t\t<BuyerAdress>Jl. Beli 2</BuyerAdress>',
  '\t\t\t<BuyerEmail>ap@pembeli.co.id</BuyerEmail>',
  '\t\t\t<BuyerIDTKU>0012345678901000000000</BuyerIDTKU>',
  '\t\t\t<ListOfGoodService>',
  '\t\t\t\t<GoodService>',
  '\t\t\t\t\t<Opt>A</Opt>',
  '\t\t\t\t\t<Code>000000</Code>',
  '\t\t\t\t\t<Name>Kopi &lt;Arabika&gt;</Name>',
  '\t\t\t\t\t<Unit>UM.0003</Unit>',
  '\t\t\t\t\t<Price>15000.00</Price>',
  '\t\t\t\t\t<Qty>2</Qty>',
  '\t\t\t\t\t<TotalDiscount>0.00</TotalDiscount>',
  '\t\t\t\t\t<TaxBase>30000.00</TaxBase>',
  '\t\t\t\t\t<OtherTaxBase>27500.00</OtherTaxBase>',
  '\t\t\t\t\t<VATRate>12</VATRate>',
  '\t\t\t\t\t<VAT>3300.00</VAT>',
  '\t\t\t\t\t<STLGRate>0</STLGRate>',
  '\t\t\t\t\t<STLG>0.00</STLG>',
  '\t\t\t\t</GoodService>',
  '\t\t\t</ListOfGoodService>',
  '\t\t</TaxInvoice>',
  '\t</ListOfTaxInvoice>',
  '</TaxInvoiceBulk>',
])

describe.each(BACKENDS)('e-invoicing ($name backend)', (backend) => {
  let dataDir = ''

  beforeEach(async () => {
    dataDir = await startWithHost(backend, 'einvoice')
    await backend.setNow(T0)
    await signInBoth(backend)
  })

  afterEach(async () => {
    await backend.stop()
  })

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  function exportsDir(): string {
    return join(dataDir, 'exports')
  }

  async function exportFile(
    documentType: string,
    documentId: string,
    format?: string,
    extra: Record<string, unknown> = {}
  ): Promise<string> {
    const res = await ok(backend, 'einvoice:export', {
      documentType,
      documentId,
      ...(format === undefined ? {} : { format }),
      ...extra,
    })
    return readFileSync(res.path as string, 'utf8')
  }

  // ── seller identity ────────────────────────────────────────────────────

  describe('einvoice:getConfig and einvoice:setConfig', () => {
    it('answers empty fields and the region default format before anything is saved', async () => {
      const res = await call('einvoice:getConfig', {}, STAFF_WINDOW)
      expect(res).toEqual({ ok: true, config: EMPTY_CONFIG_DE })
      expect(Object.keys(res.config as object)).toEqual(CONFIG_KEYS)
      await applyRegion(backend, SG_REGION)
      expect(
        ((await call('einvoice:getConfig', {})).config as { defaultFormat: string }).defaultFormat
      ).toBe('pint-sg')
    })

    it('defaults to PINT A-NZ in Australia', async () => {
      await applyRegion(backend, AU_REGION)
      expect(
        ((await call('einvoice:getConfig', {})).config as { defaultFormat: string }).defaultFormat
      ).toBe('pint-aunz')
    })

    it('saves the identity and tax-code categories, returns them, and audits a save', async () => {
      await applyRegion(backend, DE_REGION)
      const ust0 = await taxCodeId(backend, 'UST0')
      const ust7 = await taxCodeId(backend, 'UST7')
      const payload = {
        ...DE_CONFIG,
        taxCategories: [
          {
            taxCodeId: ust7,
            category: 'S',
            exemptionReasonCode: null,
            exemptionReason: null,
          },
          {
            taxCodeId: ust0,
            category: 'E',
            exemptionReasonCode: 'VATEX-EU-132',
            exemptionReason: 'Exempt medical care',
          },
        ],
      }
      const res = await call('einvoice:setConfig', payload)
      const expected = {
        ...DE_CONFIG,
        taxCategories: [
          {
            taxCodeId: ust0,
            taxCode: 'UST0',
            category: 'E',
            exemptionReasonCode: 'VATEX-EU-132',
            exemptionReason: 'Exempt medical care',
          },
          {
            taxCodeId: ust7,
            taxCode: 'UST7',
            category: 'S',
            exemptionReasonCode: null,
            exemptionReason: null,
          },
        ],
        updatedAt: T0,
      }
      expect(res).toEqual({ ok: true, config: expected })
      expect(await call('einvoice:getConfig', {}, STAFF_WINDOW)).toEqual({
        ok: true,
        config: expected,
      })
      const audit = await auditOf(backend, 'einvoice_config')
      expect(audit).toEqual([{ entityId: '1', action: 'save', before: null, after: expected }])

      // A second save replaces every category row and keeps one config row.
      await ok(backend, 'einvoice:setConfig', {
        ...DE_CONFIG,
        vatId: null,
        defaultFormat: 'pint-aunz',
      })
      const again = (await call('einvoice:getConfig', {})).config as Record<string, unknown>
      expect(again.vatId).toBeNull()
      expect(again.defaultFormat).toBe('pint-aunz')
      expect(again.taxCategories).toEqual([])
      expect(await count(backend, 'einvoice_config')).toBe(1)
      expect(await count(backend, 'einvoice_tax_categories')).toBe(0)
      expect((await auditOf(backend, 'einvoice_config')).length).toBe(2)
    })

    it('checks the check digits of endpoint and legal identifiers', async () => {
      const cases: Array<[string, string, string]> = [
        ['0192', NO_OK, NO_BAD],
        ['0208', BE_OK, BE_BAD],
        ['0007', SE_OK, SE_BAD],
        ['0184', DK_OK, DK_BAD],
      ]
      for (const [scheme, , bad] of cases) {
        expect(
          await call('einvoice:setConfig', {
            ...DE_CONFIG,
            endpointScheme: scheme,
            endpointId: bad,
          }),
          scheme
        ).toEqual({
          ok: false,
          code: 'EINVOICE_ENDPOINT_INVALID',
          message: `einvoice_endpoint_invalid: ${scheme}:${bad}`,
        })
        expect(
          await call('einvoice:setConfig', { ...DE_CONFIG, legalIdScheme: scheme, legalId: bad }),
          scheme
        ).toEqual({
          ok: false,
          code: 'EINVOICE_ENDPOINT_INVALID',
          message: `einvoice_endpoint_invalid: ${scheme}:${bad}`,
        })
      }
      expect(await count(backend, 'einvoice_config')).toBe(0)
      for (const [scheme, good] of cases) {
        await ok(backend, 'einvoice:setConfig', {
          ...DE_CONFIG,
          endpointScheme: scheme,
          endpointId: good,
        })
        await ok(backend, 'einvoice:setConfig', {
          ...DE_CONFIG,
          legalIdScheme: scheme,
          legalId: good,
        })
      }
      // A DK number may also be written without the prefix.
      await ok(backend, 'einvoice:setConfig', {
        ...DE_CONFIG,
        endpointScheme: '0184',
        endpointId: '12345678',
      })
    })

    it('checks GLN and ABN endpoint check digits', async () => {
      const bad = await call('einvoice:setConfig', {
        ...DE_CONFIG,
        endpointScheme: '0088',
        endpointId: GLN_BAD,
      })
      expect(bad).toEqual({
        ok: false,
        code: 'EINVOICE_ENDPOINT_INVALID',
        message: `einvoice_endpoint_invalid: 0088:${GLN_BAD}`,
      })
      const badAbn = await call('einvoice:setConfig', {
        ...DE_CONFIG,
        endpointScheme: '0151',
        endpointId: ABN_BAD,
      })
      expect(badAbn).toEqual({
        ok: false,
        code: 'EINVOICE_ENDPOINT_INVALID',
        message: `einvoice_endpoint_invalid: 0151:${ABN_BAD}`,
      })
      expect(await count(backend, 'einvoice_config')).toBe(0)
      expect((await auditOf(backend, 'einvoice_config')).length).toBe(0)
      await ok(backend, 'einvoice:setConfig', {
        ...DE_CONFIG,
        endpointScheme: '0151',
        endpointId: ABN_OK,
      })
      await ok(backend, 'einvoice:setConfig', {
        ...DE_CONFIG,
        endpointScheme: '0088',
        endpointId: GLN_OK,
      })
    })

    it('refuses an unknown tax code and writes nothing', async () => {
      const res = await call('einvoice:setConfig', {
        ...DE_CONFIG,
        taxCategories: [
          { taxCodeId: 'nope', category: 'Z', exemptionReasonCode: null, exemptionReason: null },
        ],
      })
      expect(res).toEqual({ ok: false, code: 'NOT_FOUND', message: 'tax_code_not_found: nope' })
      expect(await count(backend, 'einvoice_config')).toBe(0)
      expect(await count(backend, 'einvoice_tax_categories')).toBe(0)
    })

    it('is admin-only for writes', async () => {
      expect(guard(await call('einvoice:setConfig', DE_CONFIG, STAFF_WINDOW))).toEqual({
        ok: false,
        code: 'FORBIDDEN',
      })
      expect(await count(backend, 'einvoice_config')).toBe(0)
    })

    it('validates the payload and writes nothing', async () => {
      const row = {
        taxCodeId: 'x',
        category: 'E',
        exemptionReasonCode: null,
        exemptionReason: null,
      }
      await expectInvalid(backend, 'einvoice:setConfig', [
        {},
        { ...DE_CONFIG, defaultFormat: 'pint-my' },
        { ...DE_CONFIG, defaultFormat: 'pint' },
        { ...DE_CONFIG, legalIdScheme: '0001' },
        { ...DE_CONFIG, endpointScheme: '1234' },
        { ...DE_CONFIG, endpointScheme: null },
        { ...DE_CONFIG, endpointId: null },
        { ...DE_CONFIG, endpointId: '' },
        { ...DE_CONFIG, endpointId: 'x'.repeat(101) },
        { ...DE_CONFIG, endpointId: 'DE 123' },
        { ...DE_CONFIG, vatId: 'x'.repeat(41) },
        { ...DE_CONFIG, vatId: 'DE\n1' },
        { ...DE_CONFIG, legalIdScheme: '88' },
        { ...DE_CONFIG, street: 'x'.repeat(201) },
        { ...DE_CONFIG, city: 'x'.repeat(101) },
        { ...DE_CONFIG, postalCode: 'x'.repeat(21) },
        { ...DE_CONFIG, paymentAccountId: 'x'.repeat(65) },
        { ...DE_CONFIG, paymentAccountName: 'x'.repeat(141) },
        { ...DE_CONFIG, paymentBic: 'cobadeff' },
        { ...DE_CONFIG, taxCategories: [{ ...row, category: 'X' }] },
        { ...DE_CONFIG, taxCategories: [{ ...row, category: 'S', exemptionReason: 'no' }] },
        { ...DE_CONFIG, taxCategories: [{ ...row, exemptionReasonCode: 'EU-132' }] },
        { ...DE_CONFIG, taxCategories: [{ ...row, exemptionReasonCode: 'VATEX-EU-999' }] },
        { ...DE_CONFIG, taxCategories: [{ ...row, exemptionReason: 'x'.repeat(301) }] },
        { ...DE_CONFIG, taxCategories: [row, row] },
        {
          ...DE_CONFIG,
          taxCategories: Array.from({ length: 101 }, (_, i) => ({ ...row, taxCodeId: `t${i}` })),
        },
      ])
      expect(await count(backend, 'einvoice_config')).toBe(0)
    })
  })

  // ── buyer identity ─────────────────────────────────────────────────────

  describe('einvoice:getPartySettings and einvoice:setPartySettings', () => {
    beforeEach(async () => {
      await applyRegion(backend, DE_REGION)
      await insertCustomer(backend, { id: CUST, code: 'C-100', name: 'Muster & Co KG' })
    })

    it('answers empty fields for a customer without settings', async () => {
      const res = await call('einvoice:getPartySettings', { customerId: CUST }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        settings: {
          customerId: CUST,
          endpointScheme: null,
          endpointId: null,
          vatId: null,
          legalId: null,
          legalIdScheme: null,
          countryCode: null,
          street: null,
          city: null,
          postalCode: null,
          buyerReference: null,
          updatedAt: null,
        },
      })
      expect(Object.keys(res.settings as object)).toEqual(PARTY_KEYS)
    })

    it('saves for any signed-in user, returns the row and audits a save', async () => {
      const res = await call('einvoice:setPartySettings', DE_PARTY, STAFF_WINDOW)
      const expected = { ...DE_PARTY, updatedAt: T0 }
      expect(res).toEqual({ ok: true, settings: expected })
      expect(await call('einvoice:getPartySettings', { customerId: CUST })).toEqual({
        ok: true,
        settings: expected,
      })
      await ok(backend, 'einvoice:setPartySettings', { ...DE_PARTY, buyerReference: null })
      expect(await count(backend, 'customer_einvoice')).toBe(1)
      const audit = await auditOf(backend, 'customer_einvoice')
      expect(audit.map((a) => [a.entityId, a.action])).toEqual([
        [CUST, 'save'],
        [CUST, 'save'],
      ])
      expect(audit[0]?.before).toBeNull()
      expect(audit[0]?.after).toEqual(expected)
      expect(audit[1]?.before).toEqual(expected)
    })

    it('refuses an unknown or deleted customer and a bad GLN', async () => {
      expect(await call('einvoice:getPartySettings', { customerId: 'nope' })).toEqual({
        ok: false,
        code: 'NOT_FOUND',
        message: 'customer_not_found: nope',
      })
      await backend.exec('UPDATE customers SET deleted_at = 5 WHERE id = ?', [CUST])
      expect(await call('einvoice:setPartySettings', DE_PARTY)).toEqual({
        ok: false,
        code: 'NOT_FOUND',
        message: `customer_not_found: ${CUST}`,
      })
      await backend.exec('UPDATE customers SET deleted_at = NULL WHERE id = ?', [CUST])
      expect(await call('einvoice:setPartySettings', { ...DE_PARTY, endpointId: GLN_BAD })).toEqual(
        {
          ok: false,
          code: 'EINVOICE_ENDPOINT_INVALID',
          message: `einvoice_endpoint_invalid: 0088:${GLN_BAD}`,
        }
      )
      expect(
        await call('einvoice:setPartySettings', {
          ...DE_PARTY,
          legalId: ABN_BAD,
          legalIdScheme: '0151',
        })
      ).toEqual({
        ok: false,
        code: 'EINVOICE_ENDPOINT_INVALID',
        message: `einvoice_endpoint_invalid: 0151:${ABN_BAD}`,
      })
      expect(await count(backend, 'customer_einvoice')).toBe(0)
    })

    it('validates the payload and writes nothing', async () => {
      await expectInvalid(backend, 'einvoice:getPartySettings', [
        {},
        { customerId: '' },
        { customerId: 1 },
      ])
      await expectInvalid(backend, 'einvoice:setPartySettings', [
        {},
        { ...DE_PARTY, customerId: '' },
        { ...DE_PARTY, endpointScheme: null },
        { ...DE_PARTY, endpointScheme: '0000' },
        { ...DE_PARTY, countryCode: 'de' },
        { ...DE_PARTY, countryCode: 'DEU' },
        { ...DE_PARTY, vatId: '' },
        { ...DE_PARTY, buyerReference: 'x'.repeat(201) },
        { ...DE_PARTY, buyerReference: 'PO\r1' },
        { ...DE_PARTY, street: 'x'.repeat(201) },
        { ...DE_PARTY, legalIdScheme: '12' },
        { ...DE_PARTY, legalIdScheme: '0092' },
        { ...DE_PARTY, legalId: 'a b' },
      ])
      expect(await count(backend, 'customer_einvoice')).toBe(0)
    })
  })

  // ── export: BIS 3.0 ────────────────────────────────────────────────────

  describe('einvoice:export (Peppol BIS Billing 3.0)', () => {
    beforeEach(async () => {
      await seedDeWorld(backend)
    })

    it('writes the invoice file, answers path and warnings, and audits the export', async () => {
      const res = await call('einvoice:export', { documentType: 'sales_invoice', documentId: INV1 })
      const file = 'einvoice-peppol-bis-3-INV_2027_001.xml'
      expect(res).toEqual({
        ok: true,
        format: 'peppol-bis-3',
        path: join(exportsDir(), file),
        warnings: [],
      })
      expect(Object.keys(res)).toEqual(['ok', 'format', 'path', 'warnings'])
      expect(readdirSync(exportsDir())).toEqual([file])
      expect(readExport(dataDir, file)).toBe(INV1_XML)
      expect(await auditOf(backend, 'einvoice_export')).toEqual([
        {
          entityId: INV1,
          action: 'create',
          before: null,
          after: {
            documentType: 'sales_invoice',
            documentNumber: 'INV/2027/001',
            format: 'peppol-bis-3',
            file,
          },
        },
      ])
    })

    it('writes the credit note file with its invoice reference', async () => {
      const res = await ok(backend, 'einvoice:export', {
        documentType: 'sales_credit_note',
        documentId: CN1,
      })
      expect(res.path).toBe(join(exportsDir(), 'einvoice-peppol-bis-3-CN_2027_001.xml'))
      expect(readFileSync(res.path as string, 'utf8')).toBe(CN1_XML)
    })

    it('states tax-inclusive lines as the net price for the whole quantity', async () => {
      const text = await exportFile('sales_invoice', INV2)
      expect(text).toContain(
        indent(
          2,
          line({
            id: 1,
            unit: 'H87',
            qty: '3',
            net: '25.18',
            name: 'Widget',
            sku: 'W-1',
            cat: S19('ClassifiedTaxCategory'),
            price: '25.18',
            baseQty: '3',
          })
        ).join('\n')
      )
      expect(text).toContain(indent(2, monetary('25.18', '29.97', '29.97')).join('\n'))
      expect(text).toContain(indent(2, paymentMeans('INV/2027/002')).join('\n'))
    })

    it('puts a stored total that differs by less than 1 into PayableRoundingAmount', async () => {
      await backend.exec("UPDATE sales_invoices SET total = '204.63' WHERE id = ?", [INV1])
      const text = await exportFile('sales_invoice', INV1)
      expect(text).toContain(indent(2, monetary('174.97', '204.62', '204.63', '0.01')).join('\n'))
    })

    it('refuses a stored total that differs by 1 or more (ERP-E01) and writes nothing', async () => {
      await backend.exec("UPDATE sales_invoices SET total = '205.62' WHERE id = ?", [INV1])
      const issues = [
        issue('ERP-E01', 'BT-115', 'The stored invoice total does not match its lines.'),
      ]
      expect(
        await call('einvoice:validate', { documentType: 'sales_invoice', documentId: INV1 })
      ).toEqual({
        ok: true,
        format: 'peppol-bis-3',
        valid: false,
        issues,
      })
      expect(
        await call('einvoice:export', { documentType: 'sales_invoice', documentId: INV1 })
      ).toEqual({
        ok: false,
        code: 'EINVOICE_INVALID',
        message: 'einvoice_invalid: 1',
        issues,
      })
      expect(existsSync(exportsDir())).toBe(false)
      expect(await auditOf(backend, 'einvoice_export')).toEqual([])
    })

    it('maps a tax code to E with its exemption reason, and requires the reason (BR-E-10)', async () => {
      const ust0 = await taxCodeId(backend, 'UST0')
      await insertInvoice(backend, {
        id: 'inv-e',
        number: 'INV/2027/003',
        customer: CUST,
        status: 'posted',
        subtotal: '50.00',
        tax: '0.00',
        total: '50.00',
        issuedAt: localNoon(2027, 1, 13),
        lines: [{ item: ITEM_W, qty: '4', price: '12.50', rate: '0', taxCode: ust0 }],
      })
      const req = { documentType: 'sales_invoice', documentId: 'inv-e' }
      await ok(backend, 'einvoice:setConfig', {
        ...DE_CONFIG,
        taxCategories: [
          { taxCodeId: ust0, category: 'E', exemptionReasonCode: null, exemptionReason: null },
        ],
      })
      expect(await call('einvoice:validate', req)).toEqual({
        ok: true,
        format: 'peppol-bis-3',
        valid: false,
        issues: [
          issue('BR-E-10', 'BT-121', 'Category E (exempt) needs an exemption reason code or text.'),
        ],
      })
      await ok(backend, 'einvoice:setConfig', {
        ...DE_CONFIG,
        taxCategories: [
          {
            taxCodeId: ust0,
            category: 'E',
            exemptionReasonCode: 'VATEX-EU-132',
            exemptionReason: 'Exempt',
          },
        ],
      })
      expect(await call('einvoice:validate', req)).toEqual({
        ok: true,
        format: 'peppol-bis-3',
        valid: true,
        issues: [],
      })
      const text = await exportFile('sales_invoice', 'inv-e')
      expect(text).toContain(
        indent(
          4,
          subtotal(
            '50.00',
            '0.00',
            category('TaxCategory', 'E', '0', 'VAT', { code: 'VATEX-EU-132', text: 'Exempt' })
          )
        ).join('\n')
      )
      // The line category carries no exemption reason.
      expect(text).toContain(indent(6, category('ClassifiedTaxCategory', 'E', '0')).join('\n'))
      // No payment due: the no-due-date invoice still has payment terms.
      expect(text).not.toContain('<cbc:DueDate>')
      expect(text).toContain(indent(2, TERMS_30).join('\n'))
    })

    it('reports the VAT-category rules in table order', async () => {
      const ust0 = await taxCodeId(backend, 'UST0')
      const ust19 = await taxCodeId(backend, 'UST19')
      await insertInvoice(backend, {
        id: 'inv-mix',
        number: 'INV/2027/004',
        customer: CUST,
        status: 'posted',
        subtotal: '25.00',
        tax: '2.38',
        total: '27.38',
        issuedAt: localNoon(2027, 1, 13),
        lines: [
          { item: ITEM_W, qty: '1', price: '12.50', rate: '19', taxCode: ust19 },
          { item: ITEM_W, qty: '1', price: '12.50', rate: '0', taxCode: ust0 },
        ],
      })
      await ok(backend, 'einvoice:setConfig', {
        ...DE_CONFIG,
        taxCategories: [
          { taxCodeId: ust19, category: 'Z', exemptionReasonCode: null, exemptionReason: null },
          { taxCodeId: ust0, category: 'O', exemptionReasonCode: null, exemptionReason: null },
        ],
      })
      const res = await call('einvoice:validate', {
        documentType: 'sales_invoice',
        documentId: 'inv-mix',
      })
      expect(res).toEqual({
        ok: true,
        format: 'peppol-bis-3',
        valid: false,
        issues: [
          issue('BR-Z-05', 'BT-152', 'Lines in category Z (zero rated) must have a 0 % rate.'),
          issue(
            'BR-O-02',
            'BT-31',
            'Category O (not subject to VAT) must not carry seller or buyer VAT identifiers.'
          ),
          issue(
            'BR-O-10',
            'BT-121',
            'Category O (not subject to VAT) needs an exemption reason code or text.'
          ),
          issue(
            'BR-O-11',
            'BT-118',
            'An invoice with category O must not contain other categories.'
          ),
        ],
      })
    })

    it('lists missing buyer data (R010, BR-11, R003)', async () => {
      await insertInvoice(backend, {
        ...INV1_FIXTURE,
        id: 'inv-bare',
        number: 'INV/2027/005',
        customer: BARE,
      })
      expect(
        await call('einvoice:validate', { documentType: 'sales_invoice', documentId: 'inv-bare' })
      ).toEqual({ ok: true, format: 'peppol-bis-3', valid: false, issues: [R010, BR11, R003] })
      // A buyer reference in the request satisfies R003.
      expect(
        (
          await call('einvoice:validate', {
            documentType: 'sales_invoice',
            documentId: 'inv-bare',
            buyerReference: 'ORDER-9',
          })
        ).issues
      ).toEqual([R010, BR11])
    })

    it('uses the request buyer reference before the customer default', async () => {
      const text = await exportFile('sales_invoice', INV1, undefined, { buyerReference: 'ORDER-9' })
      expect(text).toContain('  <cbc:BuyerReference>ORDER-9</cbc:BuyerReference>\n')
      expect(text).not.toContain('PO-4711')
    })

    it('lists missing seller data (R020, BR-CO-26, BR-S-02) and the VAT prefix rule (BR-CO-09)', async () => {
      await backend.exec('DELETE FROM einvoice_config')
      expect(
        await call('einvoice:validate', { documentType: 'sales_invoice', documentId: INV1 })
      ).toEqual({
        ok: true,
        format: 'peppol-bis-3',
        valid: false,
        // A German seller also states its bank account and address to a German buyer.
        issues: [
          R020,
          BRCO26,
          BRS02,
          issue('DE-R-001', 'BG-16', 'A bank account for the payment is required.'),
          issue(
            'DE-R-003',
            'BT-37',
            'Sellers in this country must state their street, city and postal code.'
          ),
        ],
      })
      await ok(backend, 'einvoice:setConfig', { ...DE_CONFIG, vatId: '123456789' })
      const prefix = issue(
        'BR-CO-09',
        'BT-31',
        'The seller VAT identifier must start with a two-letter country prefix.'
      )
      expect(
        (await call('einvoice:validate', { documentType: 'sales_invoice', documentId: INV1 }))
          .issues
      ).toEqual([prefix])
      // PINT A-NZ has no prefix rule.
      expect(
        await call('einvoice:validate', {
          documentType: 'sales_invoice',
          documentId: INV1,
          format: 'pint-aunz',
        })
      ).toEqual({ ok: true, format: 'pint-aunz', valid: true, issues: [] })
    })

    it('falls back to unit C62 with a warning (ERP-W01) that does not block the export', async () => {
      await insertInvoice(backend, {
        id: 'inv-zak',
        number: 'INV/2027/006',
        customer: CUST,
        status: 'posted',
        subtotal: '10.00',
        tax: '1.90',
        total: '11.90',
        issuedAt: localNoon(2027, 1, 13),
        lines: [{ item: ITEM_Z, qty: '2', price: '5', rate: '19' }],
      })
      const warning = issue(
        'ERP-W01',
        'BT-130',
        'Unit "zak" has no UN/ECE code; C62 (one) is used.',
        'warning'
      )
      expect(
        await call('einvoice:validate', { documentType: 'sales_invoice', documentId: 'inv-zak' })
      ).toEqual({ ok: true, format: 'peppol-bis-3', valid: true, issues: [warning] })
      const res = await ok(backend, 'einvoice:export', {
        documentType: 'sales_invoice',
        documentId: 'inv-zak',
      })
      expect(res.warnings).toEqual([warning])
      expect(readFileSync(res.path as string, 'utf8')).toContain(
        '    <cbc:InvoicedQuantity unitCode="C62">2</cbc:InvoicedQuantity>\n'
      )
    })

    it('writes a credit-note line without an item from its description, unit C62', async () => {
      await insertCreditNote(backend, {
        id: 'cn-free',
        number: 'CN/2027/002',
        customer: CUST,
        invoiceId: null,
        status: 'posted',
        subtotal: '10.00',
        tax: '1.90',
        total: '11.90',
        issuedAt: localNoon(2027, 1, 14),
        lines: [
          {
            item: null,
            description: 'Goodwill <discount>',
            qty: '1',
            price: '10.00',
            rate: '19',
            subtotal: '10.00',
            tax: '1.90',
          },
        ],
      })
      const res = await ok(backend, 'einvoice:validate', {
        documentType: 'sales_credit_note',
        documentId: 'cn-free',
      })
      expect(res.issues).toEqual([])
      const text = await exportFile('sales_credit_note', 'cn-free')
      expect(text).not.toContain('<cac:BillingReference>')
      expect(text).toContain(
        indent(
          2,
          line({
            kind: 'CreditNote',
            id: 1,
            unit: 'C62',
            qty: '1',
            net: '10.00',
            name: 'Goodwill &lt;discount&gt;',
            sku: null,
            cat: S19('ClassifiedTaxCategory'),
            price: '10',
          })
        ).join('\n')
      )
    })

    it('refuses missing, deleted, draft and void documents', async () => {
      await insertInvoice(backend, {
        ...INV1_FIXTURE,
        id: 'inv-draft',
        number: null,
        status: 'draft',
      })
      await insertInvoice(backend, {
        ...INV1_FIXTURE,
        id: 'inv-void',
        number: 'INV/2027/007',
        status: 'void',
      })
      await insertInvoice(backend, {
        ...INV1_FIXTURE,
        id: 'inv-del',
        number: 'INV/2027/008',
        deletedAt: T0,
      })
      await insertCreditNote(backend, {
        id: 'cn-draft',
        number: null,
        customer: CUST,
        invoiceId: null,
        status: 'draft',
        subtotal: '0',
        tax: '0',
        total: '0',
        issuedAt: T0,
        lines: [],
      })
      for (const channel of ['einvoice:validate', 'einvoice:export']) {
        expect(await call(channel, { documentType: 'sales_invoice', documentId: 'nope' })).toEqual({
          ok: false,
          code: 'NOT_FOUND',
          message: 'document_not_found: nope',
        })
        expect(
          await call(channel, { documentType: 'sales_invoice', documentId: 'inv-del' })
        ).toEqual({
          ok: false,
          code: 'NOT_FOUND',
          message: 'document_not_found: inv-del',
        })
        // A credit-note id is not an invoice.
        expect(await call(channel, { documentType: 'sales_invoice', documentId: CN1 })).toEqual({
          ok: false,
          code: 'NOT_FOUND',
          message: `document_not_found: ${CN1}`,
        })
        expect(
          await call(channel, { documentType: 'sales_invoice', documentId: 'inv-draft' })
        ).toEqual({
          ok: false,
          code: 'EINVOICE_NOT_EXPORTABLE',
          message: 'einvoice_not_exportable: inv-draft',
        })
        expect(
          await call(channel, { documentType: 'sales_invoice', documentId: 'inv-void' })
        ).toEqual({
          ok: false,
          code: 'EINVOICE_NOT_EXPORTABLE',
          message: 'einvoice_not_exportable: INV/2027/007',
        })
        expect(
          await call(channel, { documentType: 'sales_credit_note', documentId: 'cn-draft' })
        ).toEqual({
          ok: false,
          code: 'EINVOICE_NOT_EXPORTABLE',
          message: 'einvoice_not_exportable: cn-draft',
        })
      }
      expect(existsSync(exportsDir())).toBe(false)
    })

    it('writes the delivery country and date for category K (BR-IC-11/12)', async () => {
      const ust0 = await taxCodeId(backend, 'UST0')
      await insertInvoice(backend, {
        id: 'inv-k',
        number: 'INV/2027/010',
        customer: CUST,
        status: 'posted',
        subtotal: '12.50',
        tax: '0.00',
        total: '12.50',
        issuedAt: localNoon(2027, 1, 13),
        lines: [{ item: ITEM_W, qty: '1', price: '12.50', rate: '0', taxCode: ust0 }],
      })
      await ok(backend, 'einvoice:setConfig', {
        ...DE_CONFIG,
        taxCategories: [
          {
            taxCodeId: ust0,
            category: 'K',
            exemptionReasonCode: 'VATEX-EU-IC',
            exemptionReason: 'Intra-community supply',
          },
        ],
      })
      const text = await exportFile('sales_invoice', 'inv-k')
      expect(text).toContain(
        [
          '  </cac:AccountingCustomerParty>',
          '  <cac:Delivery>',
          '    <cbc:ActualDeliveryDate>2027-01-13</cbc:ActualDeliveryDate>',
          '    <cac:DeliveryLocation>',
          '      <cac:Address>',
          '        <cbc:CityName>Hamburg</cbc:CityName>',
          '        <cbc:PostalZone>20095</cbc:PostalZone>',
          '        <cac:Country>',
          '          <cbc:IdentificationCode>DE</cbc:IdentificationCode>',
          '        </cac:Country>',
          '      </cac:Address>',
          '    </cac:DeliveryLocation>',
          '  </cac:Delivery>',
          '  <cac:PaymentMeans>',
        ].join('\n')
      )
      expect(text).toContain(
        indent(
          4,
          subtotal(
            '12.50',
            '0.00',
            category('TaxCategory', 'K', '0', 'VAT', {
              code: 'VATEX-EU-IC',
              text: 'Intra-community supply',
            })
          )
        ).join('\n')
      )
      // Without category K there is no Delivery element.
      expect(await exportFile('sales_invoice', INV1)).not.toContain('<cac:Delivery>')
    })

    it('warns once per unknown unit (ERP-W01), in line order', async () => {
      await insertItem(backend, { id: 'it-bag', sku: 'BAG-1', name: 'Bag', uom: ' bag ' })
      await insertInvoice(backend, {
        id: 'inv-units',
        number: 'INV/2027/011',
        customer: CUST,
        status: 'posted',
        subtotal: '30.00',
        tax: '5.70',
        total: '35.70',
        issuedAt: localNoon(2027, 1, 13),
        lines: [
          { item: ITEM_Z, qty: '2', price: '5', rate: '19' },
          { item: ITEM_Z, qty: '2', price: '5', rate: '19' },
          { item: 'it-bag', qty: '2', price: '5', rate: '19' },
        ],
      })
      expect(
        await call('einvoice:validate', { documentType: 'sales_invoice', documentId: 'inv-units' })
      ).toEqual({
        ok: true,
        format: 'peppol-bis-3',
        valid: true,
        issues: [
          issue(
            'ERP-W01',
            'BT-130',
            'Unit "zak" has no UN/ECE code; C62 (one) is used.',
            'warning'
          ),
          issue(
            'ERP-W01',
            'BT-130',
            'Unit "bag" has no UN/ECE code; C62 (one) is used.',
            'warning'
          ),
        ],
      })
    })

    it('needs an item name on every line (BR-25)', async () => {
      await insertCreditNote(backend, {
        id: 'cn-noname',
        number: 'CN/2027/003',
        customer: CUST,
        invoiceId: null,
        status: 'posted',
        subtotal: '10.00',
        tax: '1.90',
        total: '11.90',
        issuedAt: localNoon(2027, 1, 14),
        lines: [
          {
            item: null,
            description: '  ',
            qty: '1',
            price: '10',
            rate: '19',
            subtotal: '10.00',
            tax: '1.90',
          },
        ],
      })
      expect(
        await call('einvoice:validate', {
          documentType: 'sales_credit_note',
          documentId: 'cn-noname',
        })
      ).toEqual({
        ok: true,
        format: 'peppol-bis-3',
        valid: false,
        issues: [issue('BR-25', 'BT-153', 'Every line needs an item name.')],
      })
    })

    it('lets a regular user validate and export', async () => {
      expect(
        (
          await call(
            'einvoice:validate',
            { documentType: 'sales_invoice', documentId: INV1 },
            STAFF_WINDOW
          )
        ).ok
      ).toBe(true)
      expect(
        (
          await call(
            'einvoice:export',
            { documentType: 'sales_invoice', documentId: INV1 },
            STAFF_WINDOW
          )
        ).ok
      ).toBe(true)
    })

    it('validates the payloads', async () => {
      const base = { documentType: 'sales_invoice', documentId: INV1 }
      for (const channel of ['einvoice:validate', 'einvoice:export']) {
        await expectInvalid(backend, channel, [
          {},
          { ...base, documentType: 'sales_quote' },
          { ...base, documentId: '' },
          { ...base, format: 'ubl' },
          { ...base, buyerReference: '' },
          { ...base, buyerReference: 'x'.repeat(201) },
          { ...base, buyerReference: 'a\nb' },
          { ...base, reason: '' },
          { ...base, reason: 'x'.repeat(501) },
        ])
      }
      expect(existsSync(exportsDir())).toBe(false)
    })
  })

  // ── export: PINT ───────────────────────────────────────────────────────

  describe('einvoice:export (PINT)', () => {
    beforeEach(async () => {
      await seedDeWorld(backend)
    })

    it('writes PINT A-NZ with the GST scheme and refuses AE (ERP-E11)', async () => {
      const text = await exportFile('sales_invoice', INV1, 'pint-aunz')
      expect(text).toBe(
        INV1_XML.replace(BIS3_ID, PINT_AUNZ_ID)
          .replace(BIS3_PROFILE, PINT_PROFILE)
          .replaceAll('<cbc:ID>VAT</cbc:ID>', '<cbc:ID>GST</cbc:ID>')
      )
      const ust0 = await taxCodeId(backend, 'UST0')
      await insertInvoice(backend, {
        id: 'inv-ae',
        number: 'INV/2027/009',
        customer: CUST,
        status: 'posted',
        subtotal: '12.50',
        tax: '0.00',
        total: '12.50',
        issuedAt: localNoon(2027, 1, 13),
        lines: [{ item: ITEM_W, qty: '1', price: '12.50', rate: '0', taxCode: ust0 }],
      })
      await ok(backend, 'einvoice:setConfig', {
        ...DE_CONFIG,
        taxCategories: [
          {
            taxCodeId: ust0,
            category: 'AE',
            exemptionReasonCode: 'VATEX-EU-AE',
            exemptionReason: 'Reverse charge',
          },
        ],
      })
      const req = { documentType: 'sales_invoice', documentId: 'inv-ae' }
      expect(await call('einvoice:validate', req)).toEqual({
        ok: true,
        format: 'peppol-bis-3',
        valid: true,
        issues: [],
      })
      expect(await call('einvoice:validate', { ...req, format: 'pint-aunz' })).toEqual({
        ok: true,
        format: 'pint-aunz',
        valid: false,
        issues: [issue('ERP-E11', 'BT-118', 'Tax category AE cannot be used in format pint-aunz.')],
      })
    })

    it('refuses PINT SG for a foreign-currency invoice when the base currency is not SGD (ERP-E10)', async () => {
      expect(
        await call('einvoice:validate', {
          documentType: 'sales_invoice',
          documentId: INV1,
          format: 'pint-sg',
        })
      ).toEqual({
        ok: true,
        format: 'pint-sg',
        valid: false,
        issues: [
          issue(
            'ERP-E10',
            'BT-6',
            'PINT SG needs the GST amount in SGD, but the base currency is not SGD.'
          ),
        ],
      })
    })
  })

  describe('einvoice:export (PINT SG in a Singapore company)', () => {
    const SG_CONFIG = {
      ...DE_CONFIG,
      endpointScheme: '0195',
      endpointId: 'T08GB0001A',
      vatId: 'M90312345A',
      legalId: 'T08GB0001A',
      street: '1 Raffles Place',
      city: 'Singapore',
      postalCode: '048616',
      paymentAccountId: null,
      paymentAccountName: null,
      paymentBic: null,
      defaultFormat: 'pint-sg',
    }

    let gst0 = ''

    beforeEach(async () => {
      await applyRegion(backend, SG_REGION)
      gst0 = await taxCodeId(backend, 'GST0')
      await ok(backend, 'company:update', {
        name: 'Lion Pte Ltd',
        address: '1 Raffles Place',
        phone: '',
        email: '',
        npwp: '',
      })
      await insertCustomer(backend, {
        id: CUST,
        code: 'C-100',
        name: 'Buyer Pte Ltd',
        currency: 'SGD',
      })
      await insertItem(backend, { id: ITEM_W, sku: 'W-1', name: 'Widget', uom: 'pcs' })
      await ok(backend, 'einvoice:setConfig', SG_CONFIG)
      await ok(backend, 'einvoice:setPartySettings', {
        customerId: CUST,
        endpointScheme: '0195',
        endpointId: 'S99SS0001A',
        vatId: null,
        legalId: null,
        legalIdScheme: null,
        countryCode: 'SG',
        street: '2 Orchard Road',
        city: 'Singapore',
        postalCode: '238801',
        buyerReference: 'PO-1',
      })
      // USD 100.00 at 9 % (tax 9.00), locked at 1.35 SGD per USD: GST in SGD 12.15.
      await insertInvoice(backend, {
        id: 'inv-sg',
        number: 'SG-001',
        customer: CUST,
        status: 'posted',
        currency: 'USD',
        rate: '1.35',
        subtotal: '100.00',
        tax: '9.00',
        total: '109.00',
        issuedAt: localNoon(2027, 1, 10),
        lines: [{ item: ITEM_W, qty: '1', price: '100', rate: '9' }],
      })
      await insertInvoice(backend, {
        id: 'inv-sg0',
        number: 'SG-002',
        customer: CUST,
        status: 'posted',
        currency: 'SGD',
        subtotal: '100.00',
        tax: '0.00',
        total: '100.00',
        issuedAt: localNoon(2027, 1, 10),
        lines: [{ item: ITEM_W, qty: '1', price: '100', rate: '0', taxCode: gst0 }],
      })
    })

    it('uses the region default format, SR/GST categories and a second tax total in SGD', async () => {
      const res = await ok(backend, 'einvoice:export', {
        documentType: 'sales_invoice',
        documentId: 'inv-sg',
      })
      expect(res.format).toBe('pint-sg')
      const text = readFileSync(res.path as string, 'utf8')
      expect(text).toContain(`  <cbc:CustomizationID>${PINT_SG_ID}</cbc:CustomizationID>\n`)
      expect(text).toContain(`  <cbc:ProfileID>${PINT_PROFILE}</cbc:ProfileID>\n`)
      // The document UUID follows the number (BR-108/109-GST-SG).
      expect(text).toContain(
        [
          '  <cbc:ID>SG-001</cbc:ID>',
          `  <cbc:UUID>${sgUuid('sales_invoice', 'inv-sg')}</cbc:UUID>`,
          '  <cbc:IssueDate>2027-01-10</cbc:IssueDate>',
        ].join('\n')
      )
      expect(text).toContain(
        [
          '  <cbc:DocumentCurrencyCode>USD</cbc:DocumentCurrencyCode>',
          '  <cbc:TaxCurrencyCode>SGD</cbc:TaxCurrencyCode>',
          '  <cbc:BuyerReference>PO-1</cbc:BuyerReference>',
        ].join('\n')
      )
      expect(text).toContain(
        [
          '  <cac:TaxTotal>',
          '    <cbc:TaxAmount currencyID="USD">9.00</cbc:TaxAmount>',
          ...indent(
            4,
            subtotal('100.00', '9.00', category('TaxCategory', 'SR', '9', 'GST'), 'USD')
          ),
          '  </cac:TaxTotal>',
          '  <cac:TaxTotal>',
          '    <cbc:TaxAmount currencyID="SGD">12.15</cbc:TaxAmount>',
          '  </cac:TaxTotal>',
        ].join('\n')
      )
      expect(text).toContain(
        indent(6, category('ClassifiedTaxCategory', 'SR', '9', 'GST')).join('\n')
      )
      // No payment account configured: no PaymentMeans.
      expect(text).not.toContain('<cac:PaymentMeans>')
      // An SGD invoice states no tax currency; 0 % maps to ZR.
      const zr = await exportFile('sales_invoice', 'inv-sg0')
      expect(zr).not.toContain('TaxCurrencyCode')
      expect(zr).toContain(
        indent(6, category('ClassifiedTaxCategory', 'ZR', '0', 'GST')).join('\n')
      )
    })

    it('writes NG for a seller without a GST number, and refuses GST-charging lines then', async () => {
      await ok(backend, 'einvoice:setConfig', { ...SG_CONFIG, vatId: null })
      const text = await exportFile('sales_invoice', 'inv-sg0')
      expect(text).toContain(
        indent(6, category('ClassifiedTaxCategory', 'NG', '0', 'GST')).join('\n')
      )
      expect(text).not.toContain('M90312345A')
      expect(
        await call('einvoice:validate', { documentType: 'sales_invoice', documentId: 'inv-sg' })
      ).toEqual({ ok: true, format: 'pint-sg', valid: false, issues: [BRS02] })
      // NG: no buyer GST identifier either (BR-NG-02-GST-SG).
      await ok(backend, 'einvoice:setPartySettings', {
        customerId: CUST,
        endpointScheme: '0195',
        endpointId: 'S99SS0001A',
        vatId: 'M12345678X',
        legalId: null,
        legalIdScheme: null,
        countryCode: 'SG',
        street: '2 Orchard Road',
        city: 'Singapore',
        postalCode: '238801',
        buyerReference: 'PO-1',
      })
      expect(
        (await call('einvoice:validate', { documentType: 'sales_invoice', documentId: 'inv-sg0' }))
          .issues
      ).toEqual([
        issue(
          'BR-NG-02-GST-SG',
          'BT-48',
          'A seller without a GST number must not state the buyer GST identifier.'
        ),
      ])
    })

    it('needs seller and buyer street and postal code and the seller legal id (BR-106/107/112-GST-SG)', async () => {
      await ok(backend, 'einvoice:setConfig', { ...SG_CONFIG, street: null, legalId: null })
      await ok(backend, 'einvoice:setPartySettings', {
        customerId: CUST,
        endpointScheme: '0195',
        endpointId: 'S99SS0001A',
        vatId: null,
        legalId: null,
        legalIdScheme: null,
        countryCode: 'SG',
        street: '2 Orchard Road',
        city: 'Singapore',
        postalCode: null,
        buyerReference: 'PO-1',
      })
      expect(
        await call('einvoice:validate', { documentType: 'sales_invoice', documentId: 'inv-sg' })
      ).toEqual({
        ok: true,
        format: 'pint-sg',
        valid: false,
        issues: [
          issue('BR-106-GST-SG', 'BT-35', 'PINT SG needs the seller street and postal code.'),
          issue(
            'BR-112-GST-SG',
            'BT-30',
            'PINT SG needs the seller legal registration identifier.'
          ),
          issue('BR-107-GST-SG', 'BT-50', 'PINT SG needs the buyer street and postal code.'),
        ],
      })
    })

    it('needs a reason on a credit note (BR-111-GST-SG): from the request, else the stored one', async () => {
      await insertCreditNote(backend, {
        id: 'cn-sg',
        number: 'SG-CN-1',
        customer: CUST,
        invoiceId: null,
        status: 'posted',
        currency: 'SGD',
        subtotal: '100.00',
        tax: '9.00',
        total: '109.00',
        issuedAt: localNoon(2027, 1, 12),
        lines: [
          {
            item: ITEM_W,
            description: 'Widget',
            qty: '1',
            price: '100',
            rate: '9',
            subtotal: '100.00',
            tax: '9.00',
          },
        ],
      })
      const req = { documentType: 'sales_credit_note', documentId: 'cn-sg' }
      expect(await call('einvoice:validate', req)).toEqual({
        ok: true,
        format: 'pint-sg',
        valid: false,
        issues: [
          issue('BR-111-GST-SG', 'BT-22', 'A PINT SG credit note needs the reason for the credit.'),
        ],
      })
      const res = await ok(backend, 'einvoice:export', { ...req, reason: 'Damaged goods' })
      const text = readFileSync(res.path as string, 'utf8')
      expect(text).toContain(
        [
          '  <cbc:ID>SG-CN-1</cbc:ID>',
          `  <cbc:UUID>${sgUuid('sales_credit_note', 'cn-sg')}</cbc:UUID>`,
          '  <cbc:IssueDate>2027-01-12</cbc:IssueDate>',
          '  <cbc:CreditNoteTypeCode>381</cbc:CreditNoteTypeCode>',
          '  <cbc:Note>Damaged goods</cbc:Note>',
          '  <cbc:DocumentCurrencyCode>SGD</cbc:DocumentCurrencyCode>',
        ].join('\n')
      )
      await backend.exec("UPDATE sales_credit_notes SET reason = 'Returned' WHERE id = 'cn-sg'")
      const stored = await call('einvoice:validate', req)
      expect(stored.issues).toEqual([])
      const again = readFileSync((await ok(backend, 'einvoice:export', req)).path as string, 'utf8')
      expect(again).toContain('  <cbc:Note>Returned</cbc:Note>\n')
    })

    it('maps E to ES33 (or ESN33 by its reason code), G to ZR and O to OS', async () => {
      const cases: Array<[string, string | null, string]> = [
        ['E', null, 'ES33'],
        ['E', 'ESN33', 'ESN33'],
        ['G', null, 'ZR'],
        ['O', null, 'OS'],
      ]
      for (const [cat, code, out] of cases) {
        await ok(backend, 'einvoice:setConfig', {
          ...SG_CONFIG,
          taxCategories: [
            {
              taxCodeId: gst0,
              category: cat,
              exemptionReasonCode: code,
              exemptionReason: 'Reason',
            },
          ],
        })
        const text = await exportFile('sales_invoice', 'inv-sg0')
        expect(text, `${cat} ${code}`).toContain(
          indent(6, category('ClassifiedTaxCategory', out, '0', 'GST')).join('\n')
        )
        // ES33 / ESN33 choose the code; they are never written as an exemption reason code.
        expect(text, `${cat} ${code}`).not.toContain('<cbc:TaxExemptionReasonCode>')
      }
    })
  })

  // ── one document per rule ──────────────────────────────────────────────

  describe('einvoice:validate (one document per rule)', () => {
    beforeEach(async () => {
      await seedDeWorld(backend)
    })

    type Mapping = [string, string, string | null, string | null]
    interface RuleCase {
      name: string
      lines: Array<{ rate: '0' | '19'; code?: string }>
      map?: Mapping[]
      config?: Record<string, unknown>
      party?: Record<string, unknown>
      companyName?: string
      format?: string
      expected: Array<ReturnType<typeof issue>>
    }

    const REASON: [string, string] = ['VATEX-EU-79-C', 'Reason']
    const CASES: RuleCase[] = [
      {
        name: 'BR-06 seller name',
        lines: [{ rate: '19' }],
        companyName: '',
        expected: [issue('BR-06', 'BT-27', 'Seller name is required.')],
      },
      {
        name: 'BR-16 at least one line',
        lines: [],
        expected: [issue('BR-16', 'BG-25', 'The document needs at least one line.')],
      },
      {
        name: 'BR-S-05 standard rate above 0',
        lines: [{ rate: '0', code: 'UST0' }],
        map: [['UST0', 'S', null, null]],
        expected: [
          issue(
            'BR-S-05',
            'BT-152',
            'Lines in category S (standard rate) must have a rate above 0 %.'
          ),
        ],
      },
      {
        name: 'BR-Z-02 seller VAT for Z',
        lines: [{ rate: '0' }],
        config: { vatId: null },
        expected: [
          issue(
            'BR-Z-02',
            'BT-31',
            'Lines in category Z (zero rated) need the seller VAT identifier.'
          ),
        ],
      },
      {
        name: 'BR-E-02 seller VAT for E',
        lines: [{ rate: '0', code: 'UST0' }],
        map: [['UST0', 'E', ...REASON]],
        config: { vatId: null },
        expected: [
          issue('BR-E-02', 'BT-31', 'Lines in category E (exempt) need the seller VAT identifier.'),
        ],
      },
      {
        name: 'BR-E-05 exempt rate 0',
        lines: [{ rate: '19', code: 'UST19' }],
        map: [['UST19', 'E', ...REASON]],
        expected: [
          issue('BR-E-05', 'BT-152', 'Lines in category E (exempt) must have a 0 % rate.'),
        ],
      },
      {
        name: 'BR-AE-02 both VAT identifiers',
        lines: [{ rate: '0', code: 'UST0' }],
        map: [['UST0', 'AE', ...REASON]],
        party: { vatId: null },
        expected: [
          issue(
            'BR-AE-02',
            'BT-31',
            'Category AE (reverse charge) needs the seller and buyer VAT identifiers.'
          ),
        ],
      },
      {
        name: 'BR-AE-05 reverse charge rate 0',
        lines: [{ rate: '19', code: 'UST19' }],
        map: [['UST19', 'AE', ...REASON]],
        expected: [
          issue(
            'BR-AE-05',
            'BT-152',
            'Lines in category AE (reverse charge) must have a 0 % rate.'
          ),
        ],
      },
      {
        name: 'BR-AE-10 reverse charge reason',
        lines: [{ rate: '0', code: 'UST0' }],
        map: [['UST0', 'AE', null, null]],
        expected: [
          issue(
            'BR-AE-10',
            'BT-121',
            'Category AE (reverse charge) needs an exemption reason code or text.'
          ),
        ],
      },
      {
        name: 'BR-K-02 both VAT identifiers',
        lines: [{ rate: '0', code: 'UST0' }],
        map: [['UST0', 'K', ...REASON]],
        party: { vatId: null },
        expected: [
          issue(
            'BR-K-02',
            'BT-31',
            'Category K (intra-community supply) needs the seller and buyer VAT identifiers.'
          ),
        ],
      },
      {
        name: 'BR-K-05 intra-community rate 0',
        lines: [{ rate: '19', code: 'UST19' }],
        map: [['UST19', 'K', ...REASON]],
        expected: [
          issue(
            'BR-K-05',
            'BT-152',
            'Lines in category K (intra-community supply) must have a 0 % rate.'
          ),
        ],
      },
      {
        name: 'BR-K-10 intra-community reason',
        lines: [{ rate: '0', code: 'UST0' }],
        map: [['UST0', 'K', null, null]],
        expected: [
          issue(
            'BR-K-10',
            'BT-121',
            'Category K (intra-community supply) needs an exemption reason code or text.'
          ),
        ],
      },
      {
        name: 'BR-G-02 seller VAT for G',
        lines: [{ rate: '0', code: 'UST0' }],
        map: [['UST0', 'G', ...REASON]],
        config: { vatId: null },
        expected: [
          issue('BR-G-02', 'BT-31', 'Lines in category G (export) need the seller VAT identifier.'),
        ],
      },
      {
        name: 'BR-G-05 export rate 0',
        lines: [{ rate: '19', code: 'UST19' }],
        map: [['UST19', 'G', ...REASON]],
        expected: [
          issue('BR-G-05', 'BT-152', 'Lines in category G (export) must have a 0 % rate.'),
        ],
      },
      {
        name: 'BR-G-10 export reason',
        lines: [{ rate: '0', code: 'UST0' }],
        map: [['UST0', 'G', null, null]],
        expected: [
          issue('BR-G-10', 'BT-121', 'Category G (export) needs an exemption reason code or text.'),
        ],
      },
      {
        name: 'BR-O-05 not subject to VAT rate 0',
        lines: [{ rate: '19', code: 'UST19' }],
        map: [['UST19', 'O', ...REASON]],
        config: { vatId: null },
        party: { vatId: null },
        expected: [
          issue(
            'BR-O-05',
            'BT-152',
            'Lines in category O (not subject to VAT) must have a 0 % rate.'
          ),
        ],
      },
      {
        name: 'ERP-E11 category K in PINT A-NZ',
        lines: [{ rate: '0', code: 'UST0' }],
        map: [['UST0', 'K', ...REASON]],
        format: 'pint-aunz',
        expected: [
          issue('ERP-E11', 'BT-118', 'Tax category K cannot be used in format pint-aunz.'),
        ],
      },
      {
        name: 'BR-CO-09 buyer VAT prefix',
        lines: [{ rate: '19' }],
        party: { vatId: '987654321' },
        expected: [
          issue(
            'BR-CO-09',
            'BT-48',
            'The buyer VAT identifier must start with a two-letter country prefix.'
          ),
        ],
      },
      {
        name: 'ERP-E12 Singapore exemption code outside PINT SG',
        lines: [{ rate: '0', code: 'UST0' }],
        map: [['UST0', 'E', 'ES33', null]],
        expected: [
          issue('ERP-E12', 'BT-121', 'Exemption reason code ES33 is only valid in format pint-sg.'),
        ],
      },
    ]

    it.each(CASES)('$name', async (c) => {
      const taxCategories = []
      for (const [code, category, reasonCode, reasonText] of c.map ?? []) {
        taxCategories.push({
          taxCodeId: await taxCodeId(backend, code),
          category,
          exemptionReasonCode: reasonCode,
          exemptionReason: reasonText,
        })
      }
      await ok(backend, 'einvoice:setConfig', { ...DE_CONFIG, ...c.config, taxCategories })
      if (c.party) await ok(backend, 'einvoice:setPartySettings', { ...DE_PARTY, ...c.party })
      if (c.companyName !== undefined) {
        await ok(backend, 'company:update', {
          name: c.companyName,
          address: 'Hauptstrasse 1',
          phone: '+49 30 1234567',
          email: 'billing@kita.example',
          npwp: '',
        })
      }
      // Every line is 1 × 12.50; a 19 % line adds 2.38 (at most one per case).
      const n19 = c.lines.filter((l) => l.rate === '19').length
      const lines = []
      for (const l of c.lines) {
        lines.push({
          item: ITEM_W,
          qty: '1',
          price: '12.50',
          rate: l.rate,
          taxCode: l.code === undefined ? null : await taxCodeId(backend, l.code),
        })
      }
      const subtotal = (12.5 * c.lines.length).toFixed(2)
      const tax = (2.38 * n19).toFixed(2)
      await insertInvoice(backend, {
        id: 'inv-rule',
        number: 'INV/2027/100',
        customer: CUST,
        status: 'posted',
        subtotal,
        tax,
        total: (Number(subtotal) + Number(tax)).toFixed(2),
        issuedAt: localNoon(2027, 1, 13),
        lines,
      })
      const res = await call('einvoice:validate', {
        documentType: 'sales_invoice',
        documentId: 'inv-rule',
        ...(c.format === undefined ? {} : { format: c.format }),
      })
      expect(res).toEqual({
        ok: true,
        format: c.format ?? 'peppol-bis-3',
        valid: false,
        issues: c.expected,
      })
    })
  })

  // ── PINT A-NZ in Australia and New Zealand ─────────────────────────────

  describe('einvoice:export (PINT A-NZ in an Australian company)', () => {
    const AU_CONFIG = {
      ...DE_CONFIG,
      endpointScheme: '0151',
      endpointId: ABN_OK,
      vatId: ABN_OK,
      legalId: ABN_OK,
      legalIdScheme: '0151',
      street: '1 George Street',
      city: 'Sydney',
      postalCode: '2000',
      paymentAccountId: null,
      paymentAccountName: null,
      paymentBic: null,
      defaultFormat: 'pint-aunz',
    }
    const AU_PARTY = {
      customerId: CUST,
      endpointScheme: '0151',
      endpointId: ABN_OK,
      vatId: null,
      legalId: ABN_OK,
      legalIdScheme: '0151',
      countryCode: 'AU',
      street: null,
      city: null,
      postalCode: null,
      buyerReference: 'PO-9',
    }

    beforeEach(async () => {
      await applyRegion(backend, AU_REGION)
      await ok(backend, 'company:update', {
        name: 'Roo Pty Ltd',
        address: '1 George Street',
        phone: '',
        email: '',
        npwp: '',
      })
      await insertCustomer(backend, {
        id: CUST,
        code: 'C-100',
        name: 'Buyer Pty Ltd',
        currency: 'AUD',
      })
      await insertItem(backend, { id: ITEM_W, sku: 'W-1', name: 'Widget', uom: 'pcs' })
      await ok(backend, 'einvoice:setConfig', AU_CONFIG)
      await ok(backend, 'einvoice:setPartySettings', AU_PARTY)
      await insertInvoice(backend, {
        id: 'inv-au',
        number: 'AU-001',
        customer: CUST,
        status: 'posted',
        currency: 'AUD',
        subtotal: '100.00',
        tax: '10.00',
        total: '110.00',
        issuedAt: localNoon(2027, 1, 10),
        lines: [{ item: ITEM_W, qty: '1', price: '100', rate: '10' }],
      })
    })

    it('writes the ABN as the legal id of seller and buyer', async () => {
      const res = await ok(backend, 'einvoice:export', {
        documentType: 'sales_invoice',
        documentId: 'inv-au',
      })
      expect(res.format).toBe('pint-aunz')
      const text = readFileSync(res.path as string, 'utf8')
      expect(text).toContain(`  <cbc:CustomizationID>${PINT_AUNZ_ID}</cbc:CustomizationID>\n`)
      for (const name of ['Roo Pty Ltd', 'Buyer Pty Ltd']) {
        expect(text).toContain(
          [
            '      <cac:PartyLegalEntity>',
            `        <cbc:RegistrationName>${name}</cbc:RegistrationName>`,
            `        <cbc:CompanyID schemeID="0151">${ABN_OK}</cbc:CompanyID>`,
            '      </cac:PartyLegalEntity>',
          ].join('\n')
        )
      }
      expect(text).toContain(
        indent(6, category('ClassifiedTaxCategory', 'S', '10', 'GST')).join('\n')
      )
    })

    it('needs ABN / NZBN legal ids (ALIGNED-IBR-001/004/005-AUNZ)', async () => {
      const req = { documentType: 'sales_invoice', documentId: 'inv-au' }
      await ok(backend, 'einvoice:setConfig', { ...AU_CONFIG, legalIdScheme: null })
      expect((await call('einvoice:validate', req)).issues).toEqual([
        issue(
          'ALIGNED-IBR-001-AUNZ',
          'BT-30',
          'An Australian seller needs its ABN as legal registration identifier (scheme 0151).'
        ),
      ])
      await ok(backend, 'einvoice:setConfig', AU_CONFIG)
      await ok(backend, 'einvoice:setPartySettings', {
        ...AU_PARTY,
        legalId: null,
        legalIdScheme: null,
      })
      expect((await call('einvoice:validate', req)).issues).toEqual([
        issue(
          'ALIGNED-IBR-004-AUNZ',
          'BT-47',
          'An Australian buyer needs its ABN as legal registration identifier (scheme 0151).'
        ),
      ])
      await ok(backend, 'einvoice:setPartySettings', { ...AU_PARTY, countryCode: 'NZ' })
      expect((await call('einvoice:validate', req)).issues).toEqual([
        issue(
          'ALIGNED-IBR-005-AUNZ',
          'BT-47',
          'A New Zealand buyer needs its NZBN as legal registration identifier (scheme 0088).'
        ),
      ])
    })
  })

  describe('einvoice:validate (PINT A-NZ in a New Zealand company)', () => {
    it('needs the seller NZBN (ALIGNED-IBR-002-AUNZ)', async () => {
      await applyRegion(backend, NZ_REGION)
      await ok(backend, 'company:update', {
        name: 'Kiwi Ltd',
        address: '1 Queen Street',
        phone: '',
        email: '',
        npwp: '',
      })
      await insertCustomer(backend, {
        id: CUST,
        code: 'C-100',
        name: 'Buyer Pty Ltd',
        currency: 'NZD',
      })
      await insertItem(backend, { id: ITEM_W, sku: 'W-1', name: 'Widget', uom: 'pcs' })
      await ok(backend, 'einvoice:setConfig', {
        ...DE_CONFIG,
        endpointScheme: '0088',
        endpointId: GLN_OK,
        vatId: '123-456-789',
        legalId: ABN_OK,
        legalIdScheme: '0151',
        defaultFormat: 'pint-aunz',
      })
      await ok(backend, 'einvoice:setPartySettings', {
        customerId: CUST,
        endpointScheme: '0151',
        endpointId: ABN_OK,
        vatId: null,
        legalId: ABN_OK,
        legalIdScheme: '0151',
        countryCode: 'AU',
        street: null,
        city: null,
        postalCode: null,
        buyerReference: 'PO-9',
      })
      await insertInvoice(backend, {
        id: 'inv-nz',
        number: 'NZ-001',
        customer: CUST,
        status: 'posted',
        currency: 'NZD',
        subtotal: '100.00',
        tax: '15.00',
        total: '115.00',
        issuedAt: localNoon(2027, 1, 10),
        lines: [{ item: ITEM_W, qty: '1', price: '100', rate: '15' }],
      })
      expect(
        await call('einvoice:validate', { documentType: 'sales_invoice', documentId: 'inv-nz' })
      ).toEqual({
        ok: true,
        format: 'pint-aunz',
        valid: false,
        issues: [
          issue(
            'ALIGNED-IBR-002-AUNZ',
            'BT-30',
            'A New Zealand seller needs its NZBN as legal registration identifier (scheme 0088).'
          ),
        ],
      })
    })
  })

  // ── access ─────────────────────────────────────────────────────────────

  describe('access', () => {
    it('answers UNAUTHENTICATED on every e-invoice channel when signed out', async () => {
      for (const channel of EINVOICE_CHANNELS) {
        expect(guard(await call(channel, {}, GUEST_WINDOW)), channel).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
        })
      }
    })

    it('answers FORBIDDEN to a regular user on the admin-only channels', async () => {
      for (const channel of ADMIN_ONLY) {
        expect(guard(await call(channel, {}, STAFF_WINDOW)), channel).toEqual({
          ok: false,
          code: 'FORBIDDEN',
        })
      }
    })
  })

  // ── Coretax regression ─────────────────────────────────────────────────

  describe('reports:exportEfaktur (unchanged)', () => {
    it('writes the same Coretax bytes as before this plan', async () => {
      await ok(backend, 'company:update', {
        name: 'PT Kita',
        address: 'Jl. Kita 1',
        phone: '',
        email: '',
        npwp: '0123456789012345',
        nitku: '',
      })
      await backend.exec(
        `INSERT INTO customers (id, code, name, email, address, tax_id, default_currency, created_at, updated_at)
         VALUES ('c1', 'C-1', 'PT Pembeli & Co', 'ap@pembeli.co.id', 'Jl. Beli 2', '0012345678901000', 'IDR', 1, 1)`
      )
      await backend.exec(
        `INSERT INTO items (id, sku, name, uom, default_cost, is_active, item_type, created_at, updated_at)
         VALUES ('i1', 'SKU-1', 'Kopi <Arabika>', 'kg', '0', 1, 'stock', 1, 1)`
      )
      const at = localNoon(2027, 1, 10)
      await backend.exec(
        `INSERT INTO sales_invoices (id, customer_id, currency_code, fx_rate_locked, subtotal, tax_amount, total,
           status, posted_at_utc, issued_at_utc, document_number, created_at, updated_at)
         VALUES ('inv1', 'c1', 'IDR', '1', '30000', '3300', '33300', 'posted', ?, ?, 'INV/2027/001', ?, ?)`,
        [at, at, at, at]
      )
      await backend.exec(
        `INSERT INTO sales_invoice_lines (id, sales_invoice_id, item_id, qty, unit_price, line_total, tax_rate,
           currency_code)
         VALUES ('l1', 'inv1', 'i1', '2', '15000', '30000', '11', 'IDR')`
      )
      const from = Math.floor(new Date(2027, 0, 1).getTime() / 1000)
      const to = Math.floor(new Date(2027, 0, 31, 23, 59, 59).getTime() / 1000)
      const res = await ok(backend, 'reports:exportEfaktur', { from, to })
      const path = join(exportsDir(), 'efaktur-coretax-20270101-20270131-1800000000000.xml')
      expect(res.paths).toEqual([path])
      expect(readFileSync(path, 'utf8')).toBe(CORETAX_GOLDEN)
    })
  })
})
