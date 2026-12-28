/**
 * What the official Peppol validator asked for beyond the locked tests
 * (checked 2026-12-23): totals in SGD on a foreign-currency PINT SG invoice
 * (BR-53-GST-SG) and the national rules of the BIS 3.0 countries.
 */
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyRegion,
  CUST,
  DE_CONFIG,
  DE_PARTY,
  DE_REGION,
  ITEM_W,
  insertCreditNote,
  insertCustomer,
  insertInvoice,
  insertItem,
  localNoon,
  ok,
  SG_REGION,
  seedDeWorld,
  taxCodeId,
} from './einvoice-kit'
import { signInBoth } from './fixtures'
import { BACKENDS, T0 } from './harness'
import { startWithHost } from './host-kit'

vi.mock('electron', async () => (await import('./host-kit')).hostElectronMock('einvoice-peppol'))

interface World {
  country: string
  rate: string
  tax: string
  seller: Record<string, string | null>
  buyer: Record<string, string | null>
  badSeller: Record<string, string | null>
  badBuyer: Record<string, string | null>
  invoiceRules: string[]
  creditRules: string[]
}

const WORLDS: World[] = [
  {
    country: 'DE',
    rate: '19',
    tax: '19.00',
    seller: {},
    buyer: {},
    badSeller: { paymentAccountId: null },
    badBuyer: {},
    invoiceRules: ['DE-R-001', 'DE-R-003', 'DE-R-008'],
    creditRules: ['DE-R-001', 'DE-R-003', 'DE-R-008'],
  },
  {
    country: 'NL',
    rate: '21',
    tax: '21.00',
    seller: { vatId: 'NL123456789B01', legalId: '12345678', legalIdScheme: '0106' },
    buyer: { vatId: 'NL987654321B01', legalId: '87654321', legalIdScheme: '0106' },
    badSeller: { legalIdScheme: null, paymentAccountId: null },
    badBuyer: { legalIdScheme: '0088', legalId: '4000001123452' },
    invoiceRules: ['NL-R-002', 'NL-R-003', 'NL-R-004', 'NL-R-005', 'NL-R-007'],
    creditRules: ['NL-R-001', 'NL-R-002', 'NL-R-003', 'NL-R-004', 'NL-R-005'],
  },
  {
    country: 'IT',
    rate: '22',
    tax: '22.00',
    seller: { vatId: 'IT12345678901', legalId: null },
    buyer: { vatId: 'IT10987654321' },
    badSeller: {},
    badBuyer: {},
    invoiceRules: ['IT-R-002'],
    creditRules: ['IT-R-002'],
  },
  {
    country: 'NO',
    rate: '25',
    tax: '25.00',
    seller: { vatId: 'NO923609016MVA', legalId: '923609016', legalIdScheme: '0192' },
    buyer: { vatId: null },
    badSeller: { vatId: 'NO923609016' },
    badBuyer: {},
    invoiceRules: ['NO-R-001'],
    creditRules: ['NO-R-001'],
  },
  {
    country: 'DK',
    rate: '25',
    tax: '25.00',
    seller: { vatId: 'DK12345678', legalId: 'DK12345678', legalIdScheme: '0184' },
    buyer: { vatId: 'DK87654321', legalId: 'DK87654321', legalIdScheme: '0184' },
    badSeller: { legalId: null, legalIdScheme: null, paymentAccountId: '1234567890' },
    badBuyer: { legalIdScheme: null },
    invoiceRules: ['DK-R-002', 'DK-R-005', 'DK-R-017'],
    creditRules: ['DK-R-002', 'DK-R-017'],
  },
  {
    country: 'SE',
    rate: '25',
    tax: '25.00',
    seller: { vatId: 'SE556036079301', legalId: '5560360793', legalIdScheme: '0007' },
    buyer: { vatId: 'SE556036079301' },
    badSeller: { vatId: 'SE5560360793', legalId: '556036', legalIdScheme: null },
    badBuyer: {},
    invoiceRules: ['SE-R-001', 'SE-R-004'],
    creditRules: ['SE-R-001', 'SE-R-004'],
  },
  {
    country: 'IS',
    rate: '24',
    tax: '24.00',
    seller: { vatId: 'IS12345', legalId: '1234567890', legalIdScheme: '0196' },
    buyer: { vatId: null, legalId: '0987654321', legalIdScheme: '0196' },
    badSeller: { legalId: null, legalIdScheme: null },
    badBuyer: { legalId: null, legalIdScheme: null },
    invoiceRules: ['IS-R-002', 'IS-R-003', 'IS-R-004', 'IS-R-005'],
    creditRules: ['IS-R-002', 'IS-R-003', 'IS-R-004', 'IS-R-005'],
  },
]

describe.each(BACKENDS)('e-invoicing, Peppol validator findings ($name backend)', (backend) => {
  beforeEach(async () => {
    await startWithHost(backend, 'einvoice-peppol')
    await backend.setNow(T0)
    await signInBoth(backend)
  })
  afterEach(async () => {
    await backend.stop()
  })

  async function exported(documentId: string): Promise<string> {
    const res = await ok(backend, 'einvoice:export', { documentType: 'sales_invoice', documentId })
    return readFileSync(res.path as string, 'utf8')
  }

  /** A seller and buyer in `country`, and one posted invoice and credit note. */
  async function world(w: World): Promise<void> {
    await applyRegion(backend, { ...DE_REGION, country: w.country })
    await ok(backend, 'company:update', {
      name: 'Seller',
      address: 'Street 1',
      phone: '+45 12 34 56 78',
      email: 'billing@kita.example',
      npwp: '',
    })
    await insertCustomer(backend, { id: CUST, code: 'C-1', name: 'Buyer' })
    await insertItem(backend, { id: ITEM_W, sku: 'W-1', name: 'Widget', uom: 'pcs' })
    await ok(backend, 'einvoice:setConfig', { ...DE_CONFIG, ...w.seller })
    await ok(backend, 'einvoice:setPartySettings', {
      ...DE_PARTY,
      countryCode: w.country,
      ...w.buyer,
    })
    const document = {
      customer: CUST,
      status: 'posted' as const,
      subtotal: '100.00',
      tax: w.tax,
      total: (100 + Number(w.tax)).toFixed(2),
      issuedAt: localNoon(2027, 1, 10),
    }
    const line = { item: ITEM_W, qty: '1', price: '100', rate: w.rate }
    await insertInvoice(backend, { ...document, id: 'inv', number: 'INV-1', lines: [line] })
    await insertCreditNote(backend, {
      ...document,
      id: 'cn',
      number: 'CN-1',
      invoiceId: 'inv',
      lines: [{ ...line, description: 'Widget', subtotal: '100.00', tax: w.tax }],
    })
  }

  async function rules(documentType: string, documentId: string): Promise<string[]> {
    const res = await ok(backend, 'einvoice:validate', { documentType, documentId })
    return (res.issues as Array<{ rule: string }>).map((issue) => issue.rule)
  }

  it.each(WORLDS)('$country: accepts complete details and names what is missing', async (w) => {
    await world(w)
    expect(await rules('sales_invoice', 'inv')).toEqual([])
    expect(await rules('sales_credit_note', 'cn')).toEqual([])
    expect(await exported('inv')).toContain(
      `<cbc:PaymentMeansCode>${w.country === 'DK' ? '58' : '30'}</cbc:PaymentMeansCode>`
    )
    const blank = { street: null, city: null, postalCode: null }
    await ok(backend, 'einvoice:setConfig', { ...DE_CONFIG, ...w.seller, ...blank, ...w.badSeller })
    await ok(backend, 'einvoice:setPartySettings', {
      ...DE_PARTY,
      countryCode: w.country,
      ...w.buyer,
      ...blank,
      ...w.badBuyer,
    })
    await backend.exec("UPDATE sales_credit_notes SET invoice_id = NULL WHERE id = 'cn'")
    expect(await rules('sales_invoice', 'inv')).toEqual(w.invoiceRules)
    expect(await rules('sales_credit_note', 'cn')).toEqual(w.creditRules)
  })

  it('refuses a Greek seller, whose files need a number from the tax authority', async () => {
    await applyRegion(backend, { ...DE_REGION, country: 'GR' })
    await insertCustomer(backend, { id: CUST, code: 'C-1', name: 'Buyer' })
    await insertItem(backend, { id: ITEM_W, sku: 'W-1', name: 'Widget', uom: 'pcs' })
    await insertInvoice(backend, {
      id: 'inv',
      number: 'INV-1',
      customer: CUST,
      status: 'posted',
      subtotal: '100.00',
      tax: '24.00',
      total: '124.00',
      issuedAt: localNoon(2027, 1, 10),
      lines: [{ item: ITEM_W, qty: '1', price: '100', rate: '24' }],
    })
    await ok(backend, 'einvoice:setConfig', { ...DE_CONFIG, vatId: 'EL123456789' })
    expect(await rules('sales_invoice', 'inv')).toContain('GR-R-004-1')
  })

  it('states a rate in the summary of a German invoice without VAT (DE-R-014)', async () => {
    await seedDeWorld(backend)
    const ust0 = await taxCodeId(backend, 'UST0')
    await insertInvoice(backend, {
      id: 'inv-o',
      number: 'INV-O',
      customer: CUST,
      status: 'posted',
      subtotal: '100.00',
      tax: '0.00',
      total: '100.00',
      issuedAt: localNoon(2027, 1, 10),
      lines: [{ item: ITEM_W, qty: '1', price: '100', rate: '0', taxCode: ust0 }],
    })
    await ok(backend, 'einvoice:setConfig', {
      ...DE_CONFIG,
      vatId: null,
      taxCategories: [
        {
          taxCodeId: ust0,
          category: 'O',
          exemptionReasonCode: 'VATEX-EU-O',
          exemptionReason: 'Not subject to VAT',
        },
      ],
    })
    await ok(backend, 'einvoice:setPartySettings', { ...DE_PARTY, vatId: null })
    const xml = await exported('inv-o')
    expect(xml.match(/<cbc:Percent>0<\/cbc:Percent>/g)).toHaveLength(1)
    // Outside Germany the summary states no rate.
    await ok(backend, 'einvoice:setPartySettings', { ...DE_PARTY, vatId: null, countryCode: 'FR' })
    expect(await exported('inv-o')).not.toContain('<cbc:Percent>')
  })

  it('states the totals in SGD on a foreign-currency PINT SG invoice', async () => {
    await applyRegion(backend, SG_REGION)
    await ok(backend, 'company:update', {
      name: 'Lion Pte Ltd',
      address: '1 Raffles Place',
      phone: '',
      email: '',
      npwp: '',
    })
    await insertCustomer(backend, { id: CUST, code: 'C-1', name: 'Buyer', currency: 'SGD' })
    await insertItem(backend, { id: ITEM_W, sku: 'W-1', name: 'Widget', uom: 'pcs' })
    await ok(backend, 'einvoice:setConfig', {
      ...DE_CONFIG,
      endpointScheme: '0195',
      endpointId: 'T08GB0001A',
      vatId: 'M90312345A',
      legalId: 'T08GB0001A',
      defaultFormat: 'pint-sg',
    })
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
    // USD 100.00 + 9.00 at 1.3355: 133.55 and 12.0195, rounded one by one.
    const base = {
      customer: CUST,
      status: 'posted' as const,
      subtotal: '100.00',
      tax: '9.00',
      total: '109.00',
      issuedAt: localNoon(2027, 1, 10),
      lines: [{ item: ITEM_W, qty: '1', price: '100', rate: '9' }],
    }
    await insertInvoice(backend, {
      ...base,
      id: 'usd',
      number: 'SG-1',
      currency: 'USD',
      rate: '1.3355',
    })
    await insertInvoice(backend, { ...base, id: 'sgd', number: 'SG-2', currency: 'SGD' })
    expect(await exported('usd')).toContain(
      [
        '  <cac:AdditionalDocumentReference>',
        '    <cbc:ID>SGD</cbc:ID>',
        '    <cbc:DocumentTypeCode>sgdtotal-excl-gst</cbc:DocumentTypeCode>',
        '    <cbc:DocumentDescription>133.55</cbc:DocumentDescription>',
        '  </cac:AdditionalDocumentReference>',
        '  <cac:AdditionalDocumentReference>',
        '    <cbc:ID>SGD</cbc:ID>',
        '    <cbc:DocumentTypeCode>sgdtotal-incl-gst</cbc:DocumentTypeCode>',
        '    <cbc:DocumentDescription>145.57</cbc:DocumentDescription>',
        '  </cac:AdditionalDocumentReference>',
        '  <cac:AccountingSupplierParty>',
      ].join('\n')
    )
    expect(await exported('sgd')).not.toContain('<cac:AdditionalDocumentReference>')
  })
})
