/**
 * e-Faktur PPN Keluaran export for DJP Coretax — `reports:exportEfaktur`.
 *
 * Writes the Coretax bulk-import XML (Pajak Keluaran › Impor Data), the
 * only bulk channel since e-Faktur Desktop closed. Layout follows DJP's
 * Faktur Keluaran template v1.6.1 / converter v1.6:
 *
 *   <TaxInvoiceBulk> <TIN/> <ListOfTaxInvoice> <TaxInvoice>…  (one per invoice)
 *
 * Every TaxInvoice / GoodService element is always written, in DJP's
 * order, blanks as self-closing elements. Quirky names (`BuyerAdress`,
 * `STLG…`) are DJP's own spelling.
 *
 * Rules:
 *   - POSTED / PAID invoices in the date range, dated on or after
 *     2025-01-01 (Coretax periods). The XML has no faktur-number element:
 *     Coretax assigns the NSFP on upload; our document number goes to
 *     RefDesc so it can be matched back.
 *   - The seller TIN is the 16-digit NPWP the PKP logs in to Coretax
 *     with (a 15-digit one is refused: '0' + 15 is wrong for individuals).
 *   - Tax rate → TrxCode: an invoice's valued lines must share ONE rate.
 *       11 (the effective rate) ⇒ 04, DPP Nilai Lain = 11/12 × DPP;
 *       12 (luxury, full DPP)   ⇒ 01, DPP Nilai Lain = DPP;
 *     a buyer flagged as PPN collector ⇒ 02 (government) / 03 (other),
 *     keeping the rate's DPP rule. VATRate is always the statutory 12.
 *     0% invoices (exempt / not collected / non-taxable) are listed, not
 *     exported: they need facility codes the ERP does not store.
 *   - Amounts are IDR only (no currency element): foreign-currency
 *     invoices need the weekly KMK rate and are skipped.
 *   - Line math, half-up: TaxBase = round2(stored unit price × Qty), so
 *     the faktur DPP matches the invoice; Price is the unit price shown
 *     to 2 dp; OtherTaxBase from TaxBase; VAT = round2(OtherTaxBase ×
 *     12%). AMOUNT_DP is the single switch should Coretax require whole
 *     rupiah. Zero-value (free) lines carry no DPP and are left off.
 *   - Invoices that cannot form a valid faktur are SKIPPED with a reason
 *     (never guessed); the caller lists them. ≤ 1,000 fakturs per file.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Decimal from 'decimal.js'
import {
  BUYER_DOCUMENT,
  type BuyerIdType,
  digitsOnly,
  EFAKTUR_FALLBACK_UNIT,
  EFAKTUR_GENERIC_CODE,
  isPlausibleNik,
  toNpwp16,
  unitCodeForUom,
} from '../../shared/efaktur'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { getCompanyProfile } from '../company/service'
import { companyExportsDir } from '../db/company-context'
import { getDb } from '../db/connection'
import { toDecimal } from '../fx/rates'
import { effectiveRegion } from '../region/service'
import { type DateRange, DOC_DATE_SQL } from './business'
import { el, text } from './xml'

/** Decimal places of the money fields (2 = DJP template; 0 = whole rupiah). */
const AMOUNT_DP = 2
/** Statutory PPN rate written as VATRate (PMK 131/2024). */
const VAT_RATE = 12
/** Coretax covers tax periods from January 2025. */
const CORETAX_START = '2025-01-01'
/** Fakturs per XML file (DJP's per-file limit). */
const MAX_INVOICES_PER_FILE = 1000
const ZERO_TIN = '0000000000000000'
const HEAD_OFFICE = '000000'
/**
 * BuyerDocumentNumber for a TIN buyer. DJP's own sources disagree
 * (empty vs '-'); empty is what DJP's sample XML and Odoo write.
 */
const TIN_BUYER_DOCUMENT_NUMBER = ''

export type EfakturSkipReason =
  | 'before_coretax'
  | 'foreign_currency'
  | 'mixed_tax_rates'
  | 'unsupported_tax_rate'
  | 'zero_rated'
  | 'qty_precision'
  | 'no_buyer_id'
  | 'invalid_buyer_tin'
  | 'invalid_buyer_nik'
  | 'invalid_buyer_nitku'
  | 'missing_buyer_document'
  | 'missing_buyer_country'
  | 'missing_buyer_address'

export type EfakturWarningKind = 'deadline_passed' | 'unit_fallback' | 'npwp_converted'

export interface EfakturIssue<K extends string> {
  invoiceId: string
  documentNumber: string
  reason: K
  /** Extra context: the offending value, rate or date. */
  detail?: string | undefined
}

interface InvoiceRow {
  id: string
  customer_id: string
  document_number: string | null
  currency_code: string
  doc_date: number
  party_name: string | null
  party_address: string | null
  party_email: string | null
  tax_id: string | null
  tax_id_type: string | null
  tax_country: string | null
  nitku: string | null
  ppn_collector: string | null
}

interface LineRow {
  qty: string
  unit_price: string
  tax_rate: string
  item_id: string
  name: string | null
  uom: string | null
  efaktur_opt: string | null
  efaktur_code: string | null
  efaktur_unit: string | null
  item_type: string | null
}

const round = (d: Decimal) => d.toDecimalPlaces(AMOUNT_DP, Decimal.ROUND_HALF_UP)
const money = (d: Decimal) => round(d).toFixed(2)
const pad = (n: number) => (n < 10 ? `0${n}` : String(n))

/** Local calendar date 'YYYY-MM-DD' of a unix-seconds timestamp. */
export function localDate(ts: number): string {
  const d = new Date(ts * 1000)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** The upload/approval deadline: the 20th of the month after the faktur date. */
function uploadDeadline(fakturDate: string): string {
  const [y, m] = fakturDate.split('-').map(Number) as [number, number]
  return m === 12 ? `${y + 1}-01-20` : `${y}-${pad(m + 1)}-20`
}

/** e-Faktur indentation: one tab per nesting level. */
const tab = (level: number) => '\t'.repeat(level)

interface Buyer {
  tin: string
  document: string
  country: string
  documentNumber: string
  idtku: string
  /** A legacy 15-digit NPWP was turned into '0' + 15 (right for entities only). */
  converted: boolean
}

/** Coretax buyer identity, or the reason the customer cannot be a faktur buyer. */
function resolveBuyer(
  inv: InvoiceRow
): { ok: true; buyer: Buyer } | { ok: false; reason: EfakturSkipReason; detail?: string } {
  const raw = (inv.tax_id ?? '').trim()
  const type = (inv.tax_id_type as BuyerIdType | null) ?? (raw ? 'tin' : null)
  if (type === null) return { ok: false, reason: 'no_buyer_id' }
  // An NPWP / NIK holder is Indonesian; the country only applies to
  // passport / other IDs.
  const country = type === 'tin' || type === 'nik' ? 'IDN' : (inv.tax_country ?? 'IDN')
  if (type === 'tin') {
    const tin = toNpwp16(raw)
    if (!tin) return { ok: false, reason: 'invalid_buyer_tin', detail: raw }
    const idtku = inv.nitku ?? `${tin}${HEAD_OFFICE}`
    if (!idtku.startsWith(tin) || idtku.length !== 22) {
      return { ok: false, reason: 'invalid_buyer_nitku', detail: idtku }
    }
    return {
      ok: true,
      buyer: {
        tin,
        document: BUYER_DOCUMENT.tin,
        country,
        documentNumber: TIN_BUYER_DOCUMENT_NUMBER,
        idtku,
        converted: digitsOnly(raw).length === 15,
      },
    }
  }
  if (type === 'nik') {
    if (!isPlausibleNik(raw)) return { ok: false, reason: 'invalid_buyer_nik', detail: raw }
    return {
      ok: true,
      buyer: {
        tin: ZERO_TIN,
        document: BUYER_DOCUMENT.nik,
        country,
        documentNumber: digitsOnly(raw),
        idtku: HEAD_OFFICE,
        converted: false,
      },
    }
  }
  if (!raw) return { ok: false, reason: 'missing_buyer_document' }
  if (type === 'passport' && !inv.tax_country) return { ok: false, reason: 'missing_buyer_country' }
  return {
    ok: true,
    buyer: {
      tin: ZERO_TIN,
      document: BUYER_DOCUMENT[type],
      country,
      documentNumber: text(raw),
      idtku: HEAD_OFFICE,
      converted: false,
    },
  }
}

/** Qty as the shortest plain decimal, or null when it needs > 2 decimals. */
function coretaxQty(qty: Decimal): string | null {
  return qty.decimalPlaces() > 2 ? null : qty.toFixed()
}

export interface CoretaxBuildResult {
  sellerTin: string
  /** XML documents, ≤ MAX_INVOICES_PER_FILE fakturs each. */
  files: string[]
  invoiceCount: number
  lineCount: number
  skipped: EfakturIssue<EfakturSkipReason>[]
  warnings: EfakturIssue<EfakturWarningKind>[]
}

export class EfakturSellerError extends Error {
  readonly code = 'EFAKTUR_NO_SELLER_NPWP'
}

/** Build the Coretax XML (pure apart from DB reads; no file IO). */
export function buildCoretaxXml(
  range: DateRange,
  options: { now?: number | undefined } = {}
): CoretaxBuildResult {
  const profile = getCompanyProfile()
  const sellerTin = digitsOnly(profile.npwp)
  if (sellerTin.length !== 16) {
    throw new EfakturSellerError('company profile needs the 16-digit NPWP used for Coretax')
  }
  const sellerIdtku = `${sellerTin}${profile.nitku || HEAD_OFFICE}`
  const today = localDate(options.now ?? Math.floor(Date.now() / 1000))

  const db = getDb()
  const invoices = db
    .prepare(
      `SELECT d.id, d.customer_id, d.document_number, d.currency_code, ${DOC_DATE_SQL} AS doc_date,
              c.name AS party_name, c.address AS party_address, c.email AS party_email,
              c.tax_id, c.tax_id_type, c.tax_country, c.nitku, c.ppn_collector
       FROM sales_invoices d LEFT JOIN customers c ON c.id = d.customer_id
       WHERE d.deleted_at IS NULL AND d.status IN ('posted', 'paid')
         AND ${DOC_DATE_SQL} >= ? AND ${DOC_DATE_SQL} <= ?
       ORDER BY doc_date ASC, d.id ASC`
    )
    .all(range.from, range.to) as InvoiceRow[]
  const lineStmt = db.prepare(
    `SELECT l.qty, l.unit_price, l.tax_rate, l.item_id, i.name, i.uom,
            i.efaktur_opt, i.efaktur_code, i.efaktur_unit, i.item_type
     FROM sales_invoice_lines l LEFT JOIN items i ON i.id = l.item_id
     WHERE l.sales_invoice_id = ? ORDER BY l.rowid ASC`
  )

  const skipped: CoretaxBuildResult['skipped'] = []
  const warnings: CoretaxBuildResult['warnings'] = []
  const fallbackWarned = new Set<string>()
  const convertedWarned = new Set<string>()
  const blocks: string[] = []
  let lineCount = 0

  for (const inv of invoices) {
    const documentNumber = inv.document_number ?? inv.id
    const skip = (reason: EfakturSkipReason, detail?: string) =>
      skipped.push({ invoiceId: inv.id, documentNumber, reason, detail })
    const fakturDate = localDate(inv.doc_date)
    if (fakturDate < CORETAX_START) {
      skip('before_coretax', fakturDate)
      continue
    }
    if (inv.currency_code !== 'IDR') {
      skip('foreign_currency', inv.currency_code)
      continue
    }
    // Valued lines first: Qty must fit 2 decimals; a free line carries no
    // DPP (Coretax rejects zero DPP) and does not count towards the rate.
    const valued: Array<{
      l: LineRow
      qty: string
      price: Decimal
      taxBase: Decimal
      rate: string
    }> = []
    let badQty: string | null = null
    for (const l of lineStmt.all(inv.id) as LineRow[]) {
      const qtyDec = toDecimal(l.qty)
      const qty = coretaxQty(qtyDec)
      if (qty === null) {
        badQty = qtyDec.toFixed()
        break
      }
      const unitPrice = toDecimal(l.unit_price)
      // From the stored (up to 4-dp) price, so the DPP matches the invoice.
      const taxBase = round(unitPrice.mul(qtyDec))
      if (taxBase.lte(0)) continue
      const rate = toDecimal(l.tax_rate).toString()
      valued.push({ l, qty, price: round(unitPrice), taxBase, rate })
    }
    if (badQty !== null) {
      skip('qty_precision', badQty)
      continue
    }
    if (valued.length === 0) continue
    const rates = [...new Set(valued.map((v) => v.rate))]
    if (rates.length !== 1) {
      skip('mixed_tax_rates', rates.join(', '))
      continue
    }
    const rate = rates[0] as string
    if (rate === '0') {
      skip('zero_rated')
      continue
    }
    if (rate !== '11' && rate !== '12') {
      skip('unsupported_tax_rate', rate)
      continue
    }
    const buyerRes = resolveBuyer(inv)
    if (!buyerRes.ok) {
      skip(buyerRes.reason, buyerRes.detail)
      continue
    }
    const buyerAddress = text(inv.party_address)
    if (!buyerAddress) {
      skip('missing_buyer_address')
      continue
    }

    // Warnings are attached only once the invoice is actually exported.
    const invoiceWarnings: CoretaxBuildResult['warnings'] = []
    const goods: string[] = []
    for (const { l, qty, price, taxBase } of valued) {
      const otherTaxBase = rate === '11' ? round(taxBase.mul(11).div(12)) : taxBase
      const vat = round(otherTaxBase.mul(VAT_RATE).div(100))
      let unit = l.efaktur_unit ?? unitCodeForUom(l.uom ?? '')
      if (!unit) {
        unit = EFAKTUR_FALLBACK_UNIT
        if (!fallbackWarned.has(l.item_id)) {
          fallbackWarned.add(l.item_id)
          invoiceWarnings.push({
            invoiceId: inv.id,
            documentNumber,
            reason: 'unit_fallback',
            detail: `${text(l.name)} (${l.uom ?? ''})`,
          })
        }
      }
      goods.push(
        [
          '\t\t\t\t<GoodService>',
          // Unset: a service item is 'B' (jasa), anything else 'A' (barang).
          el(tab(5), 'Opt', l.efaktur_opt ?? (l.item_type === 'service' ? 'B' : 'A')),
          el(tab(5), 'Code', l.efaktur_code ?? EFAKTUR_GENERIC_CODE),
          el(tab(5), 'Name', text(l.name)),
          el(tab(5), 'Unit', unit),
          el(tab(5), 'Price', money(price)),
          el(tab(5), 'Qty', qty),
          el(tab(5), 'TotalDiscount', money(new Decimal(0))),
          el(tab(5), 'TaxBase', money(taxBase)),
          el(tab(5), 'OtherTaxBase', money(otherTaxBase)),
          el(tab(5), 'VATRate', String(VAT_RATE)),
          el(tab(5), 'VAT', money(vat)),
          el(tab(5), 'STLGRate', '0'),
          el(tab(5), 'STLG', money(new Decimal(0))),
          '\t\t\t\t</GoodService>',
        ].join('\n')
      )
    }

    const trxCode =
      inv.ppn_collector === 'government'
        ? '02'
        : inv.ppn_collector === 'other'
          ? '03'
          : rate === '11'
            ? '04'
            : '01'
    const { buyer } = buyerRes
    blocks.push(
      [
        '\t\t<TaxInvoice>',
        el(tab(3), 'TaxInvoiceDate', fakturDate),
        el(tab(3), 'TaxInvoiceOpt', 'Normal'),
        el(tab(3), 'TrxCode', trxCode),
        el(tab(3), 'AddInfo', ''),
        el(tab(3), 'CustomDoc', ''),
        el(tab(3), 'CustomDocMonthYear', ''),
        el(tab(3), 'RefDesc', text(documentNumber)),
        el(tab(3), 'FacilityStamp', ''),
        el(tab(3), 'SellerIDTKU', sellerIdtku),
        el(tab(3), 'BuyerTin', buyer.tin),
        el(tab(3), 'BuyerDocument', buyer.document),
        el(tab(3), 'BuyerCountry', buyer.country),
        el(tab(3), 'BuyerDocumentNumber', buyer.documentNumber),
        el(tab(3), 'BuyerName', text(inv.party_name)),
        el(tab(3), 'BuyerAdress', buyerAddress),
        el(tab(3), 'BuyerEmail', text(inv.party_email)),
        el(tab(3), 'BuyerIDTKU', buyer.idtku),
        '\t\t\t<ListOfGoodService>',
        ...goods,
        '\t\t\t</ListOfGoodService>',
        '\t\t</TaxInvoice>',
      ].join('\n')
    )
    lineCount += goods.length
    warnings.push(...invoiceWarnings)
    if (buyer.converted && !convertedWarned.has(inv.customer_id)) {
      convertedWarned.add(inv.customer_id)
      warnings.push({
        invoiceId: inv.id,
        documentNumber,
        reason: 'npwp_converted',
        detail: `${text(inv.party_name)}: ${buyer.tin}`,
      })
    }
    const deadline = uploadDeadline(fakturDate)
    if (today > deadline) {
      warnings.push({
        invoiceId: inv.id,
        documentNumber,
        reason: 'deadline_passed',
        detail: deadline,
      })
    }
  }

  const files: string[] = []
  for (let i = 0; i < blocks.length; i += MAX_INVOICES_PER_FILE) {
    files.push(
      [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<TaxInvoiceBulk xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="TaxInvoice.xsd">',
        el(tab(1), 'TIN', sellerTin),
        '\t<ListOfTaxInvoice>',
        ...blocks.slice(i, i + MAX_INVOICES_PER_FILE),
        '\t</ListOfTaxInvoice>',
        '</TaxInvoiceBulk>',
        '',
      ].join('\n')
    )
  }
  return { sellerTin, files, invoiceCount: blocks.length, lineCount, skipped, warnings }
}

export type ExportEfakturResult =
  | {
      ok: true
      /** Written XML files (empty when every invoice was skipped). */
      paths: string[]
      invoiceCount: number
      lineCount: number
      skipped: EfakturIssue<EfakturSkipReason>[]
      warnings: EfakturIssue<EfakturWarningKind>[]
    }
  | {
      ok: false
      code: 'EFAKTUR_NO_INVOICES' | 'EFAKTUR_NO_SELLER_NPWP' | 'EFAKTUR_NOT_AVAILABLE'
      message: string
    }

function ymd(ts: number): string {
  return localDate(ts).replace(/-/g, '')
}

/** Build and write `<userData>/exports/efaktur-coretax-<from>-<to>-<stamp>[-n].xml`. */
export function exportEfaktur(range: DateRange, userDataPath: string): ExportEfakturResult {
  // e-Faktur is an Indonesian tax channel: outside ID nothing is built,
  // read or written (design D6).
  if (effectiveRegion().country !== 'ID') {
    return {
      ok: false,
      code: 'EFAKTUR_NOT_AVAILABLE',
      message: 'e-Faktur export is only available for companies in Indonesia',
    }
  }
  let built: CoretaxBuildResult
  try {
    built = buildCoretaxXml(range)
  } catch (err) {
    if (err instanceof EfakturSellerError) {
      return { ok: false, code: err.code, message: err.message }
    }
    throw err
  }
  if (built.invoiceCount === 0 && built.skipped.length === 0) {
    return {
      ok: false,
      code: 'EFAKTUR_NO_INVOICES',
      message: 'no posted invoices in the selected period',
    }
  }
  const paths: string[] = []
  if (built.files.length > 0) {
    const dir = companyExportsDir(userDataPath)
    mkdirSync(dir, { recursive: true })
    const stem = `efaktur-coretax-${ymd(range.from)}-${ymd(range.to)}-${Date.now()}`
    built.files.forEach((xml, i) => {
      const path = join(dir, built.files.length > 1 ? `${stem}-${i + 1}.xml` : `${stem}.xml`)
      writeFileSync(path, xml, 'utf8')
      paths.push(path)
    })
    audit({
      actorUserId: getCurrentActorUserId(),
      entity: 'efaktur_export',
      entityId: paths[0] as string,
      action: 'create',
      after: {
        from: range.from,
        to: range.to,
        format: 'coretax-xml',
        invoiceCount: built.invoiceCount,
        skippedCount: built.skipped.length,
        files: paths.length,
      },
    })
  }
  return {
    ok: true,
    paths,
    invoiceCount: built.invoiceCount,
    lineCount: built.lineCount,
    skipped: built.skipped,
    warnings: built.warnings,
  }
}
