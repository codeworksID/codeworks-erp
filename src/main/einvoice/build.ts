/**
 * E-invoice document model (plan e-invoicing, D1, D5 and D6): loads a posted
 * sales invoice or credit note with its seller and buyer identity and works
 * out every amount, category and code the UBL file states. Mirrored by
 * `crates/erp-core/src/einvoice/build.rs`.
 */
import { createHash } from 'node:crypto'
import Decimal from 'decimal.js'
import {
  type EinvoiceFormat,
  SG_CATEGORIES,
  SG_EXEMPTION_REASON_CODE,
  SG_NO_VAT_CATEGORY,
  unitCodeFor,
} from '../../shared/einvoice'
import { computeDocumentTotals } from '../accounting/tax'
import { getCompanyProfile } from '../company/service'
import { getDb } from '../db/connection'
import { toDecimal } from '../fx/rates'
import { baseCurrency, effectiveRegion, taxRounding } from '../region/service'
import { DOC_DATE_SQL } from '../reports/business'
import { localDate } from '../reports/efaktur'
import { text } from '../reports/xml'
import { type EinvoiceConfig, EinvoiceConfigError, getConfig, getPartySettings } from './config'

export type EinvoiceDocumentType = 'sales_invoice' | 'sales_credit_note'

export interface EinvoiceRequest {
  documentType: EinvoiceDocumentType
  documentId: string
  format?: EinvoiceFormat | undefined
  buyerReference?: string | undefined
  /** Credit notes only. */
  reason?: string | undefined
}

export interface Exemption {
  code: string | null
  text: string | null
}

export interface PartyModel {
  name: string
  email: string
  phone: string
  endpointScheme: string | null
  endpointId: string | null
  vatId: string | null
  legalId: string | null
  legalIdScheme: string | null
  street: string | null
  city: string | null
  postalCode: string | null
  country: string | null
}

export interface LineModel {
  name: string
  sku: string | null
  /** The item's trimmed unit; null when the line has no item. */
  uom: string | null
  unitCode: string
  qty: string
  net: Decimal
  tax: Decimal
  rate: Decimal
  price: string
  /** Quantity the price is for (tax-inclusive documents only). */
  baseQty: string | null
  /** Internal category (S Z E AE K G O). */
  category: string
  exemption: Exemption
  /** Category code and percent the file states. */
  outCategory: string
  outPercent: string | null
}

export interface TaxGroupModel {
  category: string
  percent: string | null
  taxable: Decimal
  tax: Decimal
  /** Internal category of the group's first line. */
  internalCategory: string
  exemption: Exemption
}

export interface EinvoiceModel {
  format: EinvoiceFormat
  documentType: EinvoiceDocumentType
  documentId: string
  label: string
  uuid: string | null
  issueDate: string
  dueDate: string | null
  currency: string
  buyerReference: string | null
  /** Why a credit was given (credit notes only). */
  reason: string | null
  invoiceNumber: string | null
  seller: PartyModel
  buyer: PartyModel
  payment: Pick<EinvoiceConfig, 'paymentAccountId' | 'paymentAccountName' | 'paymentBic'>
  termsDays: number
  lines: LineModel[]
  groups: TaxGroupModel[]
  lineTotal: Decimal
  taxTotal: Decimal
  inclusiveTotal: Decimal
  rounding: Decimal
  payable: Decimal
  /** Amounts in SGD for a foreign-currency PINT SG document (BR-53-GST-SG). */
  sgd: { tax: Decimal; exclusive: Decimal; inclusive: Decimal } | null
  /** PINT SG with at least one SR or ZR line. */
  sgTrigger: boolean
  /** PINT SG seller without a GST number. */
  ngMode: boolean
  /** PINT SG needs an SGD tax total that the base currency cannot give. */
  sgdUnavailable: boolean
}

interface HeaderRow {
  id: string
  document_number: string | null
  customer_id: string
  invoice_id: string | null
  currency_code: string
  fx_rate_locked: string
  prices_include_tax: number
  total: string
  status: string
  reason: string | null
  doc_date: number
  due_at_utc: number | null
}

interface LineRow {
  item_id: string | null
  tax_code_id: string | null
  description: string
  qty: string
  unit_price: string
  tax_rate: string
  line_subtotal: string | null
  line_tax: string | null
  item_name: string | null
  sku: string | null
  uom: string | null
}

const ZERO = new Decimal(0)

export function round2(value: Decimal): Decimal {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
}

/** An amount with exactly two decimals, rounded half-up. */
export function m2(value: Decimal): string {
  return round2(value).toFixed(2)
}

/** A decimal without exponent or trailing zeros. */
export function plain(value: string): string {
  return toDecimal(value).toFixed()
}

/** The label as a file name part. */
export function safeName(label: string): string {
  return label.replace(/[^A-Za-z0-9._-]/gu, '_')
}

/** BR-108/109-GST-SG: a stable version-8 UUID for the document (D6). */
export function sgUuid(documentType: string, documentId: string): string {
  const bytes = createHash('sha256')
    .update(`codeworks-erp:${documentType}:${documentId}`, 'utf8')
    .digest()
    .subarray(0, 16)
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x80, 6)
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8)
  const hex = bytes.toString('hex')
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-')
}

/** Printable text, or null when nothing would be written. */
const clean = (value: string | null | undefined): string | null => text(value) || null

function loadHeader(documentType: EinvoiceDocumentType, documentId: string): HeaderRow {
  const invoice = documentType === 'sales_invoice'
  const row = getDb()
    .prepare(
      invoice
        ? `SELECT d.id, d.document_number, d.customer_id, NULL AS invoice_id, d.currency_code,
                  d.fx_rate_locked, d.prices_include_tax, d.total, d.status, NULL AS reason,
                  ${DOC_DATE_SQL} AS doc_date, d.due_at_utc
             FROM sales_invoices d WHERE d.id = ? AND d.deleted_at IS NULL`
        : `SELECT d.id, d.document_number, d.customer_id, d.invoice_id, d.currency_code,
                  d.fx_rate_locked, d.prices_include_tax, d.total, d.status, d.reason,
                  ${DOC_DATE_SQL} AS doc_date, NULL AS due_at_utc
             FROM sales_credit_notes d WHERE d.id = ? AND d.deleted_at IS NULL`
    )
    .get(documentId) as HeaderRow | undefined
  if (!row) throw new EinvoiceConfigError('NOT_FOUND', `document_not_found: ${documentId}`)
  if (row.status !== 'posted' && !(invoice && row.status === 'paid')) {
    throw new EinvoiceConfigError(
      'EINVOICE_NOT_EXPORTABLE',
      `einvoice_not_exportable: ${row.document_number ?? row.id}`
    )
  }
  return row
}

function loadLines(documentType: EinvoiceDocumentType, documentId: string): LineRow[] {
  return getDb()
    .prepare(
      documentType === 'sales_invoice'
        ? `SELECT l.item_id, l.tax_code_id, '' AS description, l.qty, l.unit_price, l.tax_rate,
                  NULL AS line_subtotal, NULL AS line_tax, i.name AS item_name, i.sku, i.uom
             FROM sales_invoice_lines l LEFT JOIN items i ON i.id = l.item_id
            WHERE l.sales_invoice_id = ? ORDER BY l.rowid`
        : `SELECT l.item_id, l.tax_code_id, l.description, l.qty, l.unit_price, l.tax_rate,
                  l.line_subtotal, l.line_tax, i.name AS item_name, i.sku, i.uom
             FROM sales_credit_note_lines l LEFT JOIN items i ON i.id = l.item_id
            WHERE l.credit_note_id = ? ORDER BY l.rowid`
    )
    .all(documentId) as LineRow[]
}

/** D1: the category code and percent a line states in the given format. */
function outputCategory(
  format: EinvoiceFormat,
  ngMode: boolean,
  category: string,
  reasonCode: string | null,
  rate: string
): { code: string; percent: string | null } {
  if (ngMode) return { code: SG_NO_VAT_CATEGORY, percent: '0' }
  if (format === 'pint-sg') {
    const code =
      category === 'E' && reasonCode === SG_EXEMPTION_REASON_CODE
        ? SG_EXEMPTION_REASON_CODE
        : (SG_CATEGORIES[category] ?? category)
    return { code, percent: plain(rate) }
  }
  return { code: category, percent: category === 'O' ? null : plain(rate) }
}

/** Net and tax per line: recomputed for invoices, stored for credit notes. */
function lineAmounts(header: HeaderRow, rows: LineRow[], documentType: EinvoiceDocumentType) {
  if (documentType === 'sales_credit_note') {
    return rows.map((row) => ({
      net: round2(toDecimal(row.line_subtotal ?? '0')),
      tax: toDecimal(row.line_tax ?? '0'),
    }))
  }
  const computed = computeDocumentTotals(
    header.currency_code,
    rows.map((row) => ({
      qty: row.qty,
      unitPrice: row.unit_price,
      taxRate: row.tax_rate,
      ...(row.tax_code_id ? { taxKey: `code:${row.tax_code_id}` } : {}),
    })),
    {
      pricesIncludeTax: header.prices_include_tax === 1,
      rounding: taxRounding(),
      baseCurrency: baseCurrency(),
    }
  )
  return computed.lines.map((line) => ({ net: round2(line.subtotal), tax: line.tax }))
}

function taxGroups(lines: LineModel[]): TaxGroupModel[] {
  const groups: TaxGroupModel[] = []
  for (const line of lines) {
    let group = groups.find((g) => g.category === line.outCategory && g.percent === line.outPercent)
    if (!group) {
      group = {
        category: line.outCategory,
        percent: line.outPercent,
        taxable: ZERO,
        tax: ZERO,
        internalCategory: line.category,
        exemption: line.exemption,
      }
      groups.push(group)
    }
    group.taxable = group.taxable.plus(line.net)
    group.tax = group.tax.plus(line.tax)
  }
  for (const group of groups) group.tax = round2(group.tax)
  return groups
}

const sum = (values: Decimal[]): Decimal => values.reduce((a, b) => a.plus(b), ZERO)

/** Load, check the status and build the model of one document. */
export function buildEinvoiceModel(request: EinvoiceRequest): EinvoiceModel {
  const { documentType, documentId } = request
  const header = loadHeader(documentType, documentId)
  const rows = loadLines(documentType, documentId)
  const config = getConfig()
  const format = request.format ?? config.defaultFormat
  const ngMode = format === 'pint-sg' && config.vatId === null
  const label = header.document_number ?? header.id
  const db = getDb()

  const customer = db
    .prepare('SELECT name, email, payment_terms_days FROM customers WHERE id = ?')
    .get(header.customer_id) as
    | { name: string | null; email: string | null; payment_terms_days: number | null }
    | undefined
  const party = getPartySettings(header.customer_id, db, { includeDeleted: true })
  const company = getCompanyProfile()
  const mapping = new Map(config.taxCategories.map((c) => [c.taxCodeId, c]))

  const inclusive = header.prices_include_tax === 1
  const amounts = lineAmounts(header, rows, documentType)
  const lines = rows.map((row, i): LineModel => {
    const { net, tax } = amounts[i] as { net: Decimal; tax: Decimal }
    const rate = toDecimal(row.tax_rate)
    const mapped = row.tax_code_id ? mapping.get(row.tax_code_id) : undefined
    const category = mapped?.category ?? (rate.gt(0) ? 'S' : 'Z')
    const exemption = {
      code: mapped?.exemptionReasonCode ?? null,
      text: clean(mapped?.exemptionReason),
    }
    const out = outputCategory(format, ngMode, category, exemption.code, row.tax_rate)
    const uom = row.item_id === null ? null : (row.uom ?? '').trim()
    return {
      name: text(row.item_id === null ? row.description : row.item_name),
      sku: row.sku,
      uom,
      unitCode: uom === null ? 'C62' : unitCodeFor(uom),
      qty: plain(row.qty),
      net,
      tax,
      rate,
      price: inclusive ? m2(net) : plain(row.unit_price),
      baseQty: inclusive ? plain(row.qty) : null,
      category,
      exemption,
      outCategory: out.code,
      outPercent: out.percent,
    }
  })

  const groups = taxGroups(lines)
  const lineTotal = sum(lines.map((l) => l.net))
  const taxTotal = sum(groups.map((g) => g.tax))
  const inclusiveTotal = lineTotal.plus(taxTotal)
  const payable = round2(toDecimal(header.total))

  const sgTrigger =
    format === 'pint-sg' && lines.some((l) => l.outCategory === 'SR' || l.outCategory === 'ZR')
  const needsSgd = sgTrigger && header.currency_code !== 'SGD'
  const sgdBase = baseCurrency() === 'SGD'
  const inSgd = (value: Decimal) => round2(value.mul(toDecimal(header.fx_rate_locked)))
  const sgdAmounts = () => {
    const [exclusive, tax] = [inSgd(lineTotal), inSgd(taxTotal)]
    return { exclusive, tax, inclusive: exclusive.plus(tax) }
  }

  const invoiceNumber =
    header.invoice_id === null
      ? undefined
      : (
          db
            .prepare('SELECT document_number FROM sales_invoices WHERE id = ?')
            .get(header.invoice_id) as { document_number: string | null } | undefined
        )?.document_number

  return {
    format,
    documentType,
    documentId,
    label,
    uuid: format === 'pint-sg' ? sgUuid(documentType, documentId) : null,
    issueDate: localDate(header.doc_date),
    dueDate: header.due_at_utc === null ? null : localDate(header.due_at_utc),
    currency: header.currency_code,
    buyerReference: clean(request.buyerReference) ?? clean(party.buyerReference),
    reason:
      documentType === 'sales_credit_note' ? (clean(request.reason) ?? clean(header.reason)) : null,
    invoiceNumber: invoiceNumber ?? null,
    seller: {
      name: text(company.name),
      email: text(company.email),
      phone: text(company.phone),
      endpointScheme: config.endpointScheme,
      endpointId: config.endpointId,
      vatId: config.vatId,
      legalId: config.legalId,
      legalIdScheme: config.legalIdScheme,
      street: clean(config.street),
      city: clean(config.city),
      postalCode: clean(config.postalCode),
      country: effectiveRegion().country,
    },
    buyer: {
      name: text(customer?.name),
      email: text(customer?.email),
      phone: '',
      endpointScheme: party.endpointScheme,
      endpointId: party.endpointId,
      vatId: party.vatId,
      legalId: party.legalId,
      legalIdScheme: party.legalIdScheme,
      street: clean(party.street),
      city: clean(party.city),
      postalCode: clean(party.postalCode),
      country: party.countryCode,
    },
    payment: config,
    termsDays: customer?.payment_terms_days ?? 30,
    lines,
    groups,
    lineTotal,
    taxTotal,
    inclusiveTotal,
    rounding: payable.minus(inclusiveTotal),
    payable,
    sgd: needsSgd && sgdBase ? sgdAmounts() : null,
    sgTrigger,
    ngMode,
    sgdUnavailable: needsSgd && !sgdBase,
  }
}
