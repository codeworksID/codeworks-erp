/**
 * e-Faktur export for DJP Coretax (`reports:exportEfaktur`): XML layout
 * and element order, TrxCode / DPP Nilai Lain arithmetic, buyer identity
 * rules, the skip / warning lists, and the master-data fields behind it.
 * Documents are created through the real sales services.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { seedChartOfAccounts } from '../src/main/accounting/service'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { updateCompanyProfile } from '../src/main/company/service'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import { createItem, ensureDefaultWarehouse, receiveStock } from '../src/main/inventory/service'
import { handleReportsExportEfaktur } from '../src/main/ipc/b2-handler'
import { handleInventoryCreateItem } from '../src/main/ipc/inventory-handler'
import { handleMastersSaveCustomer } from '../src/main/ipc/masters-handler'
import { createCustomer, updateCustomer } from '../src/main/masters/service'
import { getPpnSummary } from '../src/main/reports/business'
import { buildCoretaxXml } from '../src/main/reports/efaktur'
import { createInvoice, postInvoice } from '../src/main/sales/service'
import { isPlausibleNik, toNpwp16, unitCodeForUom } from '../src/shared/efaktur'
import { validateIpcResponse } from '../src/shared/ipc'

const DAY = 86_400
let now = 0
let range = { from: 0, to: 0 }
let tmp = ''

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
  getDb()
    .prepare(
      "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES ('fx', 'USD', 'IDR', '16000', 0, 'test')"
    )
    .run()
  ensureDefaultWarehouse()
  now = Math.floor(Date.now() / 1000)
  range = { from: now - DAY, to: now + DAY }
  tmp = mkdtempSync(join(tmpdir(), 'erp-efaktur-'))
})

afterEach(() => {
  flushSync()
  resetAuditWriterForTests()
  closeDb()
  rmSync(tmp, { recursive: true, force: true })
})

function seller(npwp = '0012345678901000', nitku = '') {
  updateCompanyProfile({
    name: 'PT Penjual',
    address: 'Jl. Gudang 1',
    phone: '',
    email: '',
    npwp,
    nitku,
    logoDataUrl: null,
  })
}

function stocked(sku: string, extra: Parameters<typeof createItem>[0] | object = {}) {
  const item = createItem({
    sku,
    name: `Barang ${sku}`,
    defaultCost: '100',
    createdByUserId: null,
    ...extra,
  })
  receiveStock({
    itemId: item.id,
    warehouseId: ensureDefaultWarehouse().id,
    qty: '1000',
    unitCost: '100',
    createdByUserId: null,
  })
  return item
}

function invoice(
  customerId: string,
  lines: Array<{ itemId: string; qty: string; unitPrice: string; taxRate: string }>,
  extra: { currencyCode?: string; fxRateLocked?: string; issuedAtUtc?: number } = {}
) {
  const inv = createInvoice({
    customerId,
    currencyCode: extra.currencyCode ?? 'IDR',
    ...(extra.fxRateLocked ? { fxRateLocked: extra.fxRateLocked } : {}),
    ...(extra.issuedAtUtc ? { issuedAtUtc: extra.issuedAtUtc } : {}),
    lines,
    createdByUserId: null,
  })
  postInvoice({ invoiceId: inv.id, postedByUserId: null })
  return inv
}

/** Text of every `<Tag>value</Tag>` / `<Tag/>` inside one TaxInvoice block. */
function fields(xml: string, ref: string): Record<string, string> {
  const block = xml.split('<TaxInvoice>').find((b) => b.includes(`<RefDesc>${ref}</RefDesc>`))
  if (!block) throw new Error(`no TaxInvoice for ${ref}`)
  const out: Record<string, string> = {}
  for (const m of block
    .split('<ListOfGoodService>')[0]
    ?.matchAll(/<(\w+)(?:\/>|>([^<]*)<\/\1>)/g) ?? []) {
    out[m[1] as string] = m[2] ?? ''
  }
  return out
}

/** GoodService children (in order) of one TaxInvoice block. */
function goods(xml: string, ref: string): Array<Array<[string, string]>> {
  const block = xml.split('<TaxInvoice>').find((b) => b.includes(`<RefDesc>${ref}</RefDesc>`)) ?? ''
  return block
    .split('<GoodService>')
    .slice(1)
    .map((g) =>
      [...(g.split('</GoodService>')[0] ?? '').matchAll(/<(\w+)(?:\/>|>([^<]*)<\/\1>)/g)].map(
        (m) => [m[1] as string, m[2] ?? ''] as [string, string]
      )
    )
}

describe('Coretax XML layout', () => {
  it('writes DJP root, element order, TrxCode 04 with DPP Nilai Lain 11/12 and 2-dp amounts', () => {
    seller()
    const c = createCustomer({
      code: 'C-A',
      name: 'PT Maju & Jaya',
      taxId: '02.111.222.3-444.000',
      address: 'Jl. Merdeka 1\nJakarta  Pusat',
      email: 'ap@maju.test',
      createdByUserId: null,
    })
    const x = stocked('X')
    const y = stocked('Y', { uom: 'jam', efakturOpt: 'B' })
    const inv = invoice(c.id, [
      { itemId: x.id, qty: '2', unitPrice: '1000', taxRate: '11' },
      { itemId: y.id, qty: '1', unitPrice: '99999', taxRate: '11' },
    ])
    const built = buildCoretaxXml(range)
    expect(built.invoiceCount).toBe(1)
    expect(built.lineCount).toBe(2)
    expect(built.files).toHaveLength(1)
    const xml = built.files[0] as string

    expect(xml.startsWith('<?xml version="1.0" encoding="utf-8"?>\n<TaxInvoiceBulk ')).toBe(true)
    expect(xml).toContain(
      '<TaxInvoiceBulk xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="TaxInvoice.xsd">'
    )
    expect(xml).toContain('\t<TIN>0012345678901000</TIN>')
    expect(xml.charCodeAt(0)).not.toBe(0xfeff)

    const ref = inv.documentNumber as string
    const f = fields(xml, ref)
    expect(Object.keys(f)).toEqual([
      'TaxInvoiceDate',
      'TaxInvoiceOpt',
      'TrxCode',
      'AddInfo',
      'CustomDoc',
      'CustomDocMonthYear',
      'RefDesc',
      'FacilityStamp',
      'SellerIDTKU',
      'BuyerTin',
      'BuyerDocument',
      'BuyerCountry',
      'BuyerDocumentNumber',
      'BuyerName',
      'BuyerAdress',
      'BuyerEmail',
      'BuyerIDTKU',
    ])
    expect(f).toMatchObject({
      TaxInvoiceOpt: 'Normal',
      TrxCode: '04',
      AddInfo: '',
      FacilityStamp: '',
      SellerIDTKU: '0012345678901000000000',
      BuyerTin: '0021112223444000',
      BuyerDocument: 'TIN',
      BuyerCountry: 'IDN',
      BuyerDocumentNumber: '',
      BuyerName: 'PT Maju &amp; Jaya',
      BuyerAdress: 'Jl. Merdeka 1 Jakarta Pusat',
      BuyerEmail: 'ap@maju.test',
      BuyerIDTKU: '0021112223444000000000',
    })
    expect(f.TaxInvoiceDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(xml).toContain('<AddInfo/>')

    const [g1, g2] = goods(xml, ref)
    expect(g1?.map(([k]) => k)).toEqual([
      'Opt',
      'Code',
      'Name',
      'Unit',
      'Price',
      'Qty',
      'TotalDiscount',
      'TaxBase',
      'OtherTaxBase',
      'VATRate',
      'VAT',
      'STLGRate',
      'STLG',
    ])
    expect(Object.fromEntries(g1 ?? [])).toEqual({
      Opt: 'A',
      Code: '000000',
      Name: 'Barang X',
      Unit: 'UM.0021',
      Price: '1000.00',
      Qty: '2',
      TotalDiscount: '0.00',
      TaxBase: '2000.00',
      OtherTaxBase: '1833.33',
      VATRate: '12',
      VAT: '220.00',
      STLGRate: '0',
      STLG: '0.00',
    })
    // 11/12 × 99,999 = 91,665.75; 12% of that = 10,999.89 (VAT = rate × OtherTaxBase).
    expect(Object.fromEntries(g2 ?? [])).toMatchObject({
      Opt: 'B',
      Unit: 'UM.0027',
      TaxBase: '99999.00',
      OtherTaxBase: '91665.75',
      VAT: '10999.89',
    })
  })

  it('rate 12 ⇒ TrxCode 01 at full DPP; PPN collectors ⇒ 02 / 03; branch NITKU', () => {
    seller('1091031210912281', '000001')
    const x = stocked('X', { efakturCode: '123456', efakturUnit: 'UM.0018' })
    const lux = createCustomer({
      code: 'C-L',
      name: 'Lux',
      taxId: '0021112223444000',
      address: 'Jl. A',
      createdByUserId: null,
    })
    const gov = createCustomer({
      code: 'C-G',
      name: 'Dinas',
      taxId: '00.333.444.5-666.000',
      address: 'Jl. B',
      nitku: '0003334445666000000002',
      ppnCollector: 'government',
      createdByUserId: null,
    })
    const bumn = createCustomer({
      code: 'C-B',
      name: 'BUMN',
      taxId: '0099988877766000',
      address: 'Jl. C',
      ppnCollector: 'other',
      createdByUserId: null,
    })
    const i1 = invoice(lux.id, [{ itemId: x.id, qty: '1', unitPrice: '100000', taxRate: '12' }])
    const i2 = invoice(gov.id, [{ itemId: x.id, qty: '1', unitPrice: '100000', taxRate: '11' }])
    const i3 = invoice(bumn.id, [{ itemId: x.id, qty: '1.5', unitPrice: '100000', taxRate: '11' }])
    const xml = buildCoretaxXml(range).files[0] as string

    expect(xml).toContain('<TIN>1091031210912281</TIN>')
    const f1 = fields(xml, i1.documentNumber as string)
    expect(f1).toMatchObject({ TrxCode: '01', SellerIDTKU: '1091031210912281000001' })
    expect(Object.fromEntries(goods(xml, i1.documentNumber as string)[0] ?? [])).toMatchObject({
      Code: '123456',
      Unit: 'UM.0018',
      TaxBase: '100000.00',
      OtherTaxBase: '100000.00',
      VAT: '12000.00',
    })
    expect(fields(xml, i2.documentNumber as string)).toMatchObject({
      TrxCode: '02',
      BuyerTin: '0003334445666000',
      BuyerIDTKU: '0003334445666000000002',
    })
    expect(fields(xml, i3.documentNumber as string)).toMatchObject({ TrxCode: '03' })
    expect(Object.fromEntries(goods(xml, i3.documentNumber as string)[0] ?? [])).toMatchObject({
      Qty: '1.5',
      TaxBase: '150000.00',
      OtherTaxBase: '137500.00',
      VAT: '16500.00',
    })
  })

  it('NIK buyers use National ID with 16 zeros and IDTKU 000000; passport needs a country', () => {
    seller()
    const x = stocked('X')
    const nik = createCustomer({
      code: 'C-N',
      name: 'Budi Santoso',
      taxId: '3171011508850001',
      taxIdType: 'nik',
      address: 'Jl. Melati 5',
      createdByUserId: null,
    })
    const pass = createCustomer({
      code: 'C-P',
      name: 'John Doe',
      taxId: 'A1234567',
      taxIdType: 'passport',
      taxCountry: 'sgp',
      address: 'Orchard Rd 1',
      createdByUserId: null,
    })
    const passNoCountry = createCustomer({
      code: 'C-Q',
      name: 'Jane Roe',
      taxId: 'B7654321',
      taxIdType: 'passport',
      address: 'Somewhere',
      createdByUserId: null,
    })
    const i1 = invoice(nik.id, [{ itemId: x.id, qty: '1', unitPrice: '1000', taxRate: '11' }])
    const i2 = invoice(pass.id, [{ itemId: x.id, qty: '1', unitPrice: '1000', taxRate: '11' }])
    const i3 = invoice(passNoCountry.id, [
      { itemId: x.id, qty: '1', unitPrice: '1000', taxRate: '11' },
    ])
    const built = buildCoretaxXml(range)
    const xml = built.files[0] as string
    expect(fields(xml, i1.documentNumber as string)).toMatchObject({
      BuyerTin: '0000000000000000',
      BuyerDocument: 'National ID',
      BuyerDocumentNumber: '3171011508850001',
      BuyerCountry: 'IDN',
      BuyerIDTKU: '000000',
    })
    expect(fields(xml, i2.documentNumber as string)).toMatchObject({
      BuyerDocument: 'Passport',
      BuyerDocumentNumber: 'A1234567',
      BuyerCountry: 'SGP',
      BuyerIDTKU: '000000',
    })
    expect(built.skipped).toEqual([
      expect.objectContaining({
        invoiceId: i3.id,
        documentNumber: i3.documentNumber,
        reason: 'missing_buyer_country',
      }),
    ])
  })
})

describe('Coretax skip and warning rules', () => {
  it('skips what cannot form a valid faktur and says why', () => {
    seller()
    const x = stocked('X')
    const y = stocked('Y')
    const npwp = createCustomer({
      code: 'C-1',
      name: 'PT Satu',
      taxId: '0021112223444000',
      address: 'Jl. Satu',
      createdByUserId: null,
    })
    const noId = createCustomer({
      code: 'C-2',
      name: 'Walk-in',
      address: 'Pasar',
      createdByUserId: null,
    })
    const noAddress = createCustomer({
      code: 'C-3',
      name: 'PT Tanpa Alamat',
      taxId: '0031112223444000',
      createdByUserId: null,
    })
    const badNik = createCustomer({
      code: 'C-4',
      name: 'Bad NIK',
      taxId: '0000000000000000',
      taxIdType: 'nik',
      address: 'Jl. Empat',
      createdByUserId: null,
    })
    const usd = createCustomer({
      code: 'C-5',
      name: 'Export Co',
      taxId: '0041112223444000',
      address: 'Jl. Lima',
      defaultCurrency: 'USD',
      createdByUserId: null,
    })
    const ok = invoice(npwp.id, [{ itemId: x.id, qty: '1', unitPrice: '1000', taxRate: '11' }])
    const mixed = invoice(npwp.id, [
      { itemId: x.id, qty: '1', unitPrice: '1000', taxRate: '11' },
      { itemId: y.id, qty: '1', unitPrice: '1000', taxRate: '0' },
    ])
    const odd = invoice(npwp.id, [{ itemId: x.id, qty: '1', unitPrice: '1000', taxRate: '10' }])
    const fine = invoice(npwp.id, [
      { itemId: x.id, qty: '0.125', unitPrice: '1000', taxRate: '11' },
    ])
    const walkIn = invoice(noId.id, [{ itemId: x.id, qty: '1', unitPrice: '1000', taxRate: '11' }])
    const noAddr = invoice(noAddress.id, [
      { itemId: x.id, qty: '1', unitPrice: '1000', taxRate: '11' },
    ])
    const nik = invoice(badNik.id, [{ itemId: x.id, qty: '1', unitPrice: '1000', taxRate: '11' }])
    const fx = invoice(usd.id, [{ itemId: x.id, qty: '1', unitPrice: '10', taxRate: '11' }], {
      currencyCode: 'USD',
      fxRateLocked: '16000',
    })
    const old = invoice(npwp.id, [{ itemId: x.id, qty: '1', unitPrice: '1000', taxRate: '11' }], {
      issuedAtUtc: Math.floor(Date.UTC(2024, 11, 15) / 1000),
    })

    const built = buildCoretaxXml({ from: Math.floor(Date.UTC(2024, 0, 1) / 1000), to: range.to })
    expect(built.invoiceCount).toBe(1)
    expect(built.files[0]).toContain(`<RefDesc>${ok.documentNumber}</RefDesc>`)
    const byInvoice = Object.fromEntries(built.skipped.map((s) => [s.invoiceId, s]))
    expect(byInvoice[mixed.id]).toMatchObject({ reason: 'mixed_tax_rates', detail: '11, 0' })
    expect(byInvoice[odd.id]).toMatchObject({ reason: 'unsupported_tax_rate', detail: '10' })
    expect(byInvoice[fine.id]).toMatchObject({ reason: 'qty_precision', detail: '0.125' })
    expect(byInvoice[walkIn.id]).toMatchObject({ reason: 'no_buyer_id' })
    expect(byInvoice[noAddr.id]).toMatchObject({ reason: 'missing_buyer_address' })
    expect(byInvoice[nik.id]).toMatchObject({ reason: 'invalid_buyer_nik' })
    expect(byInvoice[fx.id]).toMatchObject({ reason: 'foreign_currency', detail: 'USD' })
    expect(byInvoice[old.id]).toMatchObject({ reason: 'before_coretax', detail: '2024-12-15' })
    expect(built.skipped).toHaveLength(8)
  })

  it('warns about an unmapped unit (sent as Lainnya) and a passed upload deadline', () => {
    seller()
    const rim = stocked('R', { uom: 'rim' })
    const c = createCustomer({
      code: 'C-1',
      name: 'PT Satu',
      taxId: '0021112223444000',
      address: 'Jl. Satu',
      createdByUserId: null,
    })
    const inv = invoice(c.id, [{ itemId: rim.id, qty: '3', unitPrice: '50000', taxRate: '11' }])
    const later = buildCoretaxXml(range, { now: now + 70 * DAY })
    expect(goods(later.files[0] as string, inv.documentNumber as string)[0]).toContainEqual([
      'Unit',
      'UM.0033',
    ])
    expect(later.warnings.map((w) => w.reason).sort()).toEqual(['deadline_passed', 'unit_fallback'])
    expect(buildCoretaxXml(range, { now }).warnings.map((w) => w.reason)).toEqual(['unit_fallback'])
  })

  it('splits more than 1,000 fakturs over several files', () => {
    seller()
    const x = stocked('X')
    const c = createCustomer({
      code: 'C-1',
      name: 'PT Satu',
      taxId: '0021112223444000',
      address: 'Jl. Satu',
      createdByUserId: null,
    })
    const insertInvoice = getDb().prepare(
      `INSERT INTO sales_invoices (id, customer_id, currency_code, fx_rate_locked, subtotal, tax_amount, total, status, issued_at_utc)
       VALUES (?, ?, 'IDR', '1', '1000', '110', '1110', 'posted', ?)`
    )
    const insertLine = getDb().prepare(
      `INSERT INTO sales_invoice_lines (id, sales_invoice_id, item_id, qty, unit_price, line_total, tax_rate, currency_code)
       VALUES (?, ?, ?, '1', '1000', '1000', '11', 'IDR')`
    )
    getDb().transaction(() => {
      for (let i = 0; i < 1001; i++) {
        insertInvoice.run(`inv-${i}`, c.id, now)
        insertLine.run(`line-${i}`, `inv-${i}`, x.id)
      }
    })()
    const built = buildCoretaxXml(range)
    expect(built.invoiceCount).toBe(1001)
    expect(built.files).toHaveLength(2)
    expect(built.files[1]?.match(/<TaxInvoice>/g)).toHaveLength(1)
  })
})

describe('Coretax review fixes', () => {
  function npwpCustomer(code: string, extra: object = {}) {
    return createCustomer({
      code,
      name: `PT ${code}`,
      taxId: `00${code.replace(/\D/g, '').padStart(2, '0')}112223444000`,
      address: 'Jl. Satu',
      createdByUserId: null,
      ...extra,
    })
  }

  it('TaxBase comes from the stored 4-dp price so the DPP matches the invoice', () => {
    seller()
    const x = stocked('X')
    const c = npwpCustomer('C-01')
    const inv = invoice(c.id, [
      { itemId: x.id, qty: '1000', unitPrice: '15315.3153', taxRate: '11' },
    ])
    const g = Object.fromEntries(
      goods(buildCoretaxXml(range).files[0] as string, inv.documentNumber as string)[0] ?? []
    )
    expect(g).toMatchObject({ Price: '15315.32', Qty: '1000', TaxBase: '15315315.30' })
  })

  it('lists all-0% invoices, ignores free 0% lines, and NPWP/NIK buyers are always IDN', () => {
    seller()
    const x = stocked('X')
    const c = npwpCustomer('C-02', { taxCountry: 'SGP' })
    const zero = invoice(c.id, [{ itemId: x.id, qty: '1', unitPrice: '1000', taxRate: '0' }])
    const bonus = invoice(c.id, [
      { itemId: x.id, qty: '10', unitPrice: '50000', taxRate: '11' },
      { itemId: x.id, qty: '1', unitPrice: '0', taxRate: '0' },
    ])
    const built = buildCoretaxXml(range)
    expect(built.skipped).toEqual([
      expect.objectContaining({ invoiceId: zero.id, reason: 'zero_rated' }),
    ])
    expect(built.invoiceCount).toBe(1)
    expect(goods(built.files[0] as string, bonus.documentNumber as string)).toHaveLength(1)
    expect(fields(built.files[0] as string, bonus.documentNumber as string).BuyerCountry).toBe(
      'IDN'
    )
  })

  it('warnings land only on exported invoices; a converted 15-digit NPWP is flagged once', () => {
    seller()
    const rim = stocked('R', { uom: 'rim' })
    const legacy = createCustomer({
      code: 'C-03',
      name: 'PT Lama',
      taxId: '02.111.222.3-444.000',
      address: 'Jl. Lama',
      createdByUserId: null,
    })
    const skippedInv = invoice(legacy.id, [
      { itemId: rim.id, qty: '1', unitPrice: '1000', taxRate: '11' },
      { itemId: rim.id, qty: '0.125', unitPrice: '1000', taxRate: '11' },
    ])
    const a = invoice(legacy.id, [{ itemId: rim.id, qty: '2', unitPrice: '1000', taxRate: '11' }])
    const b = invoice(legacy.id, [{ itemId: rim.id, qty: '3', unitPrice: '1000', taxRate: '11' }])
    const built = buildCoretaxXml(range, { now })
    expect(built.skipped.map((s) => s.invoiceId)).toEqual([skippedInv.id])
    // Same-second invoices sort by id, so either exported one may carry them.
    expect(built.warnings.map((w) => w.reason)).toEqual(['unit_fallback', 'npwp_converted'])
    for (const w of built.warnings) expect([a.id, b.id]).toContain(w.invoiceId)
    expect(built.warnings[1]?.detail).toBe('PT Lama: 0021112223444000')
  })

  it('maps ISO country codes DJP lists as 2-letter; the PPN report shows NPWPs only', () => {
    expect(
      createCustomer({
        code: 'C-04',
        name: 'Myanmar Co',
        taxId: 'P-1',
        taxIdType: 'passport',
        taxCountry: 'mmr',
        createdByUserId: null,
      }).taxCountry
    ).toBe('MM')
    seller()
    const x = stocked('X')
    const nik = createCustomer({
      code: 'C-05',
      name: 'Budi',
      taxId: '3171011508850001',
      taxIdType: 'nik',
      address: 'Jl. Melati',
      createdByUserId: null,
    })
    const inv = invoice(nik.id, [{ itemId: x.id, qty: '1', unitPrice: '1000', taxRate: '11' }])
    expect(getPpnSummary(range).invoices.find((i) => i.id === inv.id)?.npwp).toBeNull()
  })
})

describe('reports:exportEfaktur', () => {
  it('writes the XML file(s) and returns paths, skipped and warnings', () => {
    seller()
    const x = stocked('X')
    const c = createCustomer({
      code: 'C-1',
      name: 'PT Satu',
      taxId: '0021112223444000',
      address: 'Jl. Satu',
      createdByUserId: null,
    })
    const walkIn = createCustomer({ code: 'C-2', name: 'Walk-in', createdByUserId: null })
    invoice(c.id, [{ itemId: x.id, qty: '1', unitPrice: '1000', taxRate: '11' }])
    invoice(walkIn.id, [{ itemId: x.id, qty: '1', unitPrice: '1000', taxRate: '11' }])
    const built = buildCoretaxXml(range)
    const res = handleReportsExportEfaktur(range, { userDataPath: tmp })
    expect(validateIpcResponse('reports:exportEfaktur', res).ok).toBe(true)
    expect(res).toMatchObject({ ok: true, invoiceCount: 1, lineCount: 1 })
    if (!res.ok) return
    expect(res.paths).toHaveLength(1)
    const path = res.paths[0] as string
    expect(path.startsWith(join(tmp, 'exports'))).toBe(true)
    expect(path.endsWith('.xml')).toBe(true)
    expect(existsSync(path)).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe(built.files[0])
    expect(res.skipped.map((s) => s.reason)).toEqual(['no_buyer_id'])
  })

  it('needs the 16-digit company NPWP; an empty period is EFAKTUR_NO_INVOICES', () => {
    expect(handleReportsExportEfaktur(range, { userDataPath: tmp })).toMatchObject({
      ok: false,
      code: 'EFAKTUR_NO_SELLER_NPWP',
    })
    // '0' + 15 digits is wrong for an individual PKP, so a 15-digit NPWP is refused.
    seller('01.234.567.8-901.000')
    expect(handleReportsExportEfaktur(range, { userDataPath: tmp })).toMatchObject({
      ok: false,
      code: 'EFAKTUR_NO_SELLER_NPWP',
    })
    seller()
    expect(handleReportsExportEfaktur(range, { userDataPath: tmp })).toMatchObject({
      ok: false,
      code: 'EFAKTUR_NO_INVOICES',
    })
  })
})

describe('e-Faktur master data', () => {
  it('validates and stores the customer buyer identity (null clears)', () => {
    const c = createCustomer({
      code: 'C-1',
      name: 'PT Satu',
      taxId: '0021112223444000',
      nitku: '0021.1122.2344.4000.000.001',
      ppnCollector: 'government',
      createdByUserId: null,
    })
    expect(c).toMatchObject({
      taxIdType: null,
      nitku: '0021112223444000000001',
      ppnCollector: 'government',
    })
    expect(updateCustomer(c.id, { nitku: null, taxCountry: 'idn' })).toMatchObject({
      nitku: null,
      taxCountry: 'IDN',
      ppnCollector: 'government',
    })
    expect(handleMastersSaveCustomer({ id: c.id, name: 'PT Satu', nitku: '123' })).toMatchObject({
      ok: false,
      code: 'MASTERS_INVALID_INPUT',
    })
    expect(
      handleMastersSaveCustomer({ id: c.id, name: 'PT Satu', taxCountry: 'INDO' })
    ).toMatchObject({ ok: false, code: 'MASTERS_INVALID_INPUT' })
  })

  it('validates the item Coretax fields', () => {
    expect(
      handleInventoryCreateItem({ name: 'Jasa', efakturOpt: 'B', efakturUnit: 'UM.0027' })
    ).toMatchObject({ ok: true, item: { efakturOpt: 'B', efakturUnit: 'UM.0027' } })
    expect(handleInventoryCreateItem({ name: 'Bad', efakturUnit: 'UM.9999' })).toMatchObject({
      ok: false,
      code: 'INVENTORY_INVALID_INPUT',
    })
    expect(handleInventoryCreateItem({ name: 'Bad', efakturCode: '12' })).toMatchObject({
      ok: false,
      code: 'INVENTORY_INVALID_INPUT',
    })
  })

  it('identity helpers', () => {
    expect(toNpwp16('01.234.567.8-901.000')).toBe('0012345678901000')
    expect(toNpwp16('1091031210912281')).toBe('1091031210912281')
    expect(toNpwp16('123')).toBeNull()
    expect(isPlausibleNik('3171011508850001')).toBe(true)
    expect(isPlausibleNik('3171015508850001')).toBe(true) // women: day + 40
    expect(isPlausibleNik('0971011508850001')).toBe(false) // province
    expect(isPlausibleNik('3171013208850001')).toBe(false) // day 32
    expect(isPlausibleNik('3171011508850000')).toBe(false) // serial
    expect(unitCodeForUom(' PCS ')).toBe('UM.0021')
    expect(unitCodeForUom('rim')).toBeNull()
  })
})
