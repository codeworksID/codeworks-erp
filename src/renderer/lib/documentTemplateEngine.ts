/**
 * Document Template Engine — Generates print-ready HTML & handles direct PDF/Print rendering.
 *
 * Supports:
 *   - Sales Invoices (Faktur Penjualan)
 *   - Sales Quotes (Surat Penawaran)
 *   - Sales Orders (Pesanan Penjualan)
 *   - Vendor Bills (Tagihan Pemasok)
 *   - Purchase Orders (Pesanan Pembelian)
 *   - Payment Receipts (Bukti Pembayaran)
 *
 * Produces self-contained, CSS Print-optimized HTML documents compliant with A4 dimensions.
 *
 * Injection hardening: every interpolated value is HTML-escaped (text and
 * attribute contexts alike); colors are accepted only as `#rrggbb` and
 * images only as base64 png/jpeg/webp data URLs, so a tampered template
 * config cannot break out of a `style`/`src` attribute or CSS rule. The
 * output is rendered in a `sandbox=""` iframe (preview) or a JS-disabled
 * offscreen window (print/PDF), so it never executes script either way.
 */

import { plainError } from '@renderer/lib/plainError'
import { baseCurrency, taxIdLabel, taxLabel } from '@renderer/state/Region'
import { isSafeHexColor, isSafeImageDataUrl } from '@shared/documentTemplateSchema'
import { LOCALE_TAGS } from '@shared/locales'
import Decimal from 'decimal.js'
import {
  DEFAULT_TEMPLATE_CONFIG,
  type DocLayoutSectionId,
  type DocumentLayoutConfig,
  type DocumentLocale,
  type InvoiceTemplateConfig,
  normalizeLayout,
  resolveDocumentLocale,
} from './documentTemplateConfig'
import { formatMoney, formatQty, formatDate as formatShortDate } from './format'
import { notifyPrintResult } from './printNotice'

export type DocumentKind =
  | 'sales_invoice'
  | 'sales_quote'
  | 'sales_order'
  | 'vendor_bill'
  | 'purchase_order'
  | 'payment_receipt'
  | 'sales_credit_note'
  | 'purchase_debit_note'

export interface DocumentParty {
  name: string
  code?: string | undefined
  address?: string | undefined
  phone?: string | undefined
  email?: string | undefined
  taxId?: string | undefined
}

export interface DocumentLineItem {
  id: string
  code?: string | undefined
  name: string
  description?: string | undefined
  qty: number | string
  unitPrice: number | string
  taxRate?: number | string | undefined
  lineTotal: number | string
}

export interface DocumentModel {
  kind: DocumentKind
  documentNumber: string
  date: string | number | Date
  dueDate?: string | number | Date | null | undefined
  referenceNumber?: string | null | undefined
  status: string
  currencyCode: string
  party: DocumentParty
  lines: DocumentLineItem[]
  subtotal: number | string
  taxAmount?: number | string | undefined
  discountAmount?: number | string | undefined
  total: number | string
  amountPaid?: number | string | undefined
  balanceDue?: number | string | undefined
  /**
   * Foreign-currency documents: the locked rate (IDR per 1 unit) and the
   * IDR equivalents main computed. Printed under the totals so the
   * customer and the tax office see the rupiah values (PPN is reported in
   * IDR). Omitted for IDR documents.
   */
  fx?:
    | {
        rate: string
        baseCurrency: string
        totalBase?: string | null | undefined
        taxAmountBase?: string | null | undefined
      }
    | undefined
  customNotes?: string | undefined
  /**
   * Printed title override (e.g. "NOTA KREDIT"); defaults to the template
   * label for `kind`. Credit / debit notes have no template label, so pass one.
   */
  title?: string | undefined
  /** Diagonal watermark text (e.g. "DRAFT" for unposted documents). */
  watermark?: string | undefined
}

/**
 * Fixed (non-configurable) captions printed on the document. Defaults are
 * Indonesian; callers pass translated strings from i18n.
 */
export interface DocumentStrings {
  paymentInfo: string
  bank: string
  accountNumber: string
  accountHolder: string
  branch: string
  terms: string
  code: string
  taxId: string
  documentDetails: string
  currency: string
  colNo: string
  colDescription: string
  colQty: string
  colUnitPrice: string
  colTax: string
  colAmount: string
  subtotal: string
  discount: string
  tax: string
  grandTotal: string
  amountPaid: string
  balanceDue: string
  exchangeRate: string
  totalInBase: string
  taxInBase: string
}

export const DEFAULT_DOCUMENT_STRINGS: DocumentStrings = {
  paymentInfo: 'Informasi Pembayaran / Rekening Bank',
  bank: 'Bank',
  accountNumber: 'No. Rekening',
  accountHolder: 'Atas Nama',
  branch: 'Cabang',
  terms: 'Syarat & Ketentuan',
  code: 'Kode',
  taxId: 'NPWP',
  documentDetails: 'Detail Dokumen',
  currency: 'Mata Uang',
  colNo: 'No',
  colDescription: 'Deskripsi Item / Layanan',
  colQty: 'Qty',
  colUnitPrice: 'Harga Satuan',
  colTax: 'Pajak',
  colAmount: 'Jumlah',
  subtotal: 'Subtotal',
  discount: 'Diskon',
  tax: 'Pajak (PPN)',
  grandTotal: 'Total Akhir',
  amountPaid: 'Sudah Dibayar',
  balanceDue: 'Sisa Tagihan',
  exchangeRate: 'Kurs',
  totalInBase: 'Total (IDR)',
  taxInBase: 'PPN (IDR)',
}

/** Apply the active region's tax, tax-id and base-currency captions. */
function withRegionLabels(s: DocumentStrings): DocumentStrings {
  const tax = taxLabel()
  const taxId = taxIdLabel()
  const cur = baseCurrency()
  const localizeTax = (value: string) =>
    value.includes('(') ? value.replace(/\([^)]*\)/, `(${tax})`) : tax
  return {
    ...s,
    taxId,
    tax: localizeTax(s.tax),
    totalInBase: s.totalInBase.replace(/IDR/g, cur),
    taxInBase: `${tax} (${cur})`,
  }
}

/**
 * Rate + IDR equivalents under the totals of a foreign-currency document.
 * Empty for base-currency documents or when no usable rate is present.
 */
function fxRowsHtml(doc: DocumentModel, s: DocumentStrings, locale: DocumentLocale): string {
  const fx = doc.fx
  if (!fx || doc.currencyCode === fx.baseCurrency) return ''
  let rate: Decimal
  try {
    rate = new Decimal(fx.rate)
  } catch {
    return ''
  }
  if (!rate.isFinite() || rate.lte(0)) return ''
  const totalBase = fx.totalBase ?? new Decimal(toDecimal(doc.total)).mul(rate).toString()
  const taxBase =
    fx.taxAmountBase ??
    (isPositiveAmount(doc.taxAmount)
      ? new Decimal(toDecimal(doc.taxAmount ?? 0)).mul(rate).toString()
      : null)
  const row = (label: string, value: string): string => `
          <div class="total-row" style="font-size:0.85em; color:#475569;">
            <span>${escapeHtml(label)}</span>
            <span class="num-cell">${escapeHtml(value)}</span>
          </div>`
  return `
        <div style="border-top:1px dashed #cbd5e1; margin-top:6px; padding-top:6px;">
          ${row(s.exchangeRate, `1 ${doc.currencyCode} = ${formatCurrency(rate.toString(), fx.baseCurrency, locale)}`)}
          ${taxBase !== null && isPositiveAmount(taxBase) ? row(s.taxInBase, formatCurrency(taxBase, fx.baseCurrency, locale)) : ''}
          ${row(s.totalInBase, formatCurrency(totalBase, fx.baseCurrency, locale))}
        </div>`
}

/** Escape for both text and (double- or single-quoted) attribute contexts. */
export function escapeHtml(str: unknown): string {
  if (str === null || str === undefined) return ''
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Document date with the long month ("16 Agustus 2026", "16. August 2026");
 * English documents use the short form ("16 Aug 2026").
 */
function formatDate(
  val: string | number | Date | null | undefined,
  locale: DocumentLocale = 'id'
): string {
  if (!val) return '–'
  try {
    const d = typeof val === 'number' && val < 10000000000 ? new Date(val * 1000) : new Date(val)
    if (Number.isNaN(d.getTime())) return String(val)
    if (locale === 'en') return formatShortDate(d, 'en')
    return d.toLocaleDateString(LOCALE_TAGS[locale], {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    })
  } catch {
    return String(val)
  }
}

/** Parse a money value (decimal string or number) without float drift; invalid → 0. */
export function toDecimal(val: number | string | null | undefined): Decimal {
  if (val === null || val === undefined || val === '') return new Decimal(0)
  try {
    const d = new Decimal(typeof val === 'number' ? val : String(val).trim())
    return d.isFinite() ? d : new Decimal(0)
  } catch {
    return new Decimal(0)
  }
}

/** True when the value is a positive amount ("0.0000", "-0", "" → false). */
export function isPositiveAmount(val: number | string | null | undefined): boolean {
  return toDecimal(val).gt(0)
}

/**
 * Format money in the document language's number style: id → `Rp 1.234.567`
 * / `USD 1.234,56`, en → `Rp 1,234,567` / `USD 1,234.56`. IDR is always
 * rounded to whole rupiah; never prints "-0". Delegates to the shared
 * `formatMoney` so screens and documents never disagree.
 */
export function formatCurrency(
  val: number | string,
  currency = baseCurrency(),
  locale: DocumentLocale = 'id'
): string {
  return formatMoney(val, currency, locale)
}

/** Format a quantity / rate decimal string ("2.0000" → "2", "1.5000" → "1,5" id / "1.5" en). */
function formatNumber(
  val: number | string | null | undefined,
  locale: DocumentLocale = 'id'
): string {
  return formatQty(toDecimal(val).toFixed(), locale)
}

/** CSS `@page size` keyword per paper (fixed whitelist — never raw config). */
const PAPER_CSS: Record<DocumentLayoutConfig['paperSize'], string> = {
  A4: 'A4',
  Letter: 'letter',
  Legal: 'legal',
  A5: 'A5',
}

/** Portrait sheet size in CSS px for the on-screen preview (A4 = 820×1160). */
const PAPER_PX: Record<DocumentLayoutConfig['paperSize'], readonly [number, number]> = {
  A4: [820, 1160],
  Letter: [843, 1091],
  Legal: [843, 1389],
  A5: [578, 820],
}

/** `@page` margins (top right bottom left); `normal` is the original layout. */
const MARGIN_CSS: Record<DocumentLayoutConfig['margins'], string> = {
  narrow: '8mm 8mm 10mm 8mm',
  normal: '12mm 15mm 15mm 15mm',
  wide: '20mm 25mm 22mm 25mm',
}

/**
 * On-screen preview sheet size (CSS px) for a layout's paper and
 * orientation — the preview iframe uses it so the sheet matches the print.
 */
export function documentSheetSize(layout: Partial<DocumentLayoutConfig> | null | undefined): {
  width: number
  height: number
} {
  const l = normalizeLayout(layout)
  const [w, h] = PAPER_PX[l.paperSize] ?? PAPER_PX.A4
  return l.orientation === 'landscape' ? { width: h, height: w } : { width: w, height: h }
}

/** The `@page` rule body for a layout (built only from the whitelists above). */
export function pageCss(layout: Partial<DocumentLayoutConfig> | null | undefined): string {
  const l = normalizeLayout(layout)
  const size = PAPER_CSS[l.paperSize] ?? 'A4'
  const orientation = l.orientation === 'landscape' ? 'landscape' : 'portrait'
  const margin = MARGIN_CSS[l.margins] ?? MARGIN_CSS.normal
  return `size: ${size} ${orientation};
      margin: ${margin};`
}

/**
 * Return default sample data for live previewing in the designer.
 */
export function getSampleDocument(kind: DocumentKind = 'sales_invoice'): DocumentModel {
  switch (kind) {
    case 'sales_quote':
      return {
        kind: 'sales_quote',
        documentNumber: 'SQ-0042/2026',
        date: new Date(),
        dueDate: new Date(Date.now() + 14 * 86400000),
        referenceNumber: 'RFQ-NUSANTARA-089',
        status: 'accepted',
        currencyCode: baseCurrency(),
        party: {
          name: 'PT Nusantara Jaya Makmur',
          code: 'CUST-0021',
          address: 'Kawasan Industri MM2100 Blok C-4, Cikarang Barat, Bekasi',
          phone: '+62 21 8990-1234',
          email: 'purchasing@nusantarajaya.co.id',
          taxId: '02.456.789.1-413.000',
        },
        lines: [
          {
            id: '1',
            code: 'SRV-ENT-01',
            name: 'Server Rackmount 2U High-Performance',
            description: 'Dual Intel Xeon Gold 6430, 128GB DDR5 ECC, 4x 1.92TB NVMe Enterprise',
            qty: 2,
            unitPrice: 48500000,
            taxRate: 11,
            lineTotal: 97000000,
          },
          {
            id: '2',
            code: 'SW-CORE-24',
            name: 'Managed L3 Switch 24-Port 10GbE SFP+',
            description: 'Redundant Power Supply, Rackmount kit included',
            qty: 1,
            unitPrice: 18750000,
            taxRate: 11,
            lineTotal: 18750000,
          },
        ],
        subtotal: 115750000,
        taxAmount: 12732500,
        total: 128482500,
        balanceDue: 128482500,
      }

    case 'purchase_order':
      return {
        kind: 'purchase_order',
        documentNumber: 'PO-0188/2026',
        date: new Date(),
        dueDate: new Date(Date.now() + 30 * 86400000),
        referenceNumber: 'PR-INV-9921',
        status: 'confirmed',
        currencyCode: baseCurrency(),
        party: {
          name: 'PT Global Komponen Utama',
          code: 'SUP-0015',
          address: 'Jl. Rawa Gelam V No. 12, Kawasan Industri Pulogadung, Jakarta Timur',
          phone: '+62 21 460-5544',
          email: 'sales@globalkomponen.com',
          taxId: '01.998.877.6-005.000',
        },
        lines: [
          {
            id: '1',
            code: 'RAM-DDR5-32',
            name: 'RAM Server DDR5 32GB 4800MHz ECC Reg',
            description: 'Part Number: M321R4GA0BB0-CQK',
            qty: 16,
            unitPrice: 2450000,
            taxRate: 11,
            lineTotal: 39200000,
          },
          {
            id: '2',
            code: 'SSD-NVME-2TB',
            name: 'Enterprise SSD 1.92TB NVMe Gen4',
            description: 'Read Intensive, 1 DWPD, 2.5-inch U.2',
            qty: 8,
            unitPrice: 4200000,
            taxRate: 11,
            lineTotal: 33600000,
          },
        ],
        subtotal: 72800000,
        taxAmount: 8008000,
        total: 80808000,
        balanceDue: 80808000,
      }

    case 'vendor_bill':
      return {
        kind: 'vendor_bill',
        documentNumber: 'BILL-0312/2026',
        date: new Date(),
        dueDate: new Date(Date.now() + 15 * 86400000),
        referenceNumber: 'INV-SUP-98211',
        status: 'posted',
        currencyCode: baseCurrency(),
        party: {
          name: 'PT Mitra Sukses Distribusi',
          code: 'SUP-0008',
          address: 'Komplek Duta Merlin Blok B-18, Jakarta Pusat',
          phone: '+62 21 638-9000',
          email: 'ar@mitrasukses.co.id',
          taxId: '01.332.114.5-071.000',
        },
        lines: [
          {
            id: '1',
            code: 'CAB-CAT6-305',
            name: 'UTP Cable Cat6 305 Meter Pure Copper',
            description: 'Fluke Pass certified 1000ft roll',
            qty: 10,
            unitPrice: 1850000,
            taxRate: 11,
            lineTotal: 18500000,
          },
        ],
        subtotal: 18500000,
        taxAmount: 2035000,
        total: 20535000,
        balanceDue: 20535000,
      }

    default:
      return {
        kind: 'sales_invoice',
        documentNumber: 'INV-0105/2026',
        date: new Date(),
        dueDate: new Date(Date.now() + 30 * 86400000),
        referenceNumber: 'PO-CLIENT-4421',
        status: 'posted',
        currencyCode: baseCurrency(),
        party: {
          name: 'PT Mandiri Cahaya Logistik',
          code: 'CUST-0004',
          address: 'Gedung Menara Palma Lantai 15, Jl. H.R. Rasuna Said, Jakarta Selatan',
          phone: '+62 21 522-8899',
          email: 'finance@mandiricahaya.co.id',
          taxId: '01.884.221.3-014.000',
        },
        lines: [
          {
            id: '1',
            code: 'ERP-MOD-FIN',
            name: 'Implementasi Modul Akuntansi & Perpajakan ERP',
            description: 'Setup Chart of Accounts, General Ledger, dan Laporan Keuangan Otomatis',
            qty: 1,
            unitPrice: 35000000,
            taxRate: 11,
            lineTotal: 35000000,
          },
          {
            id: '2',
            code: 'ERP-MOD-INV',
            name: 'Lisensi Modul Inventory & Purchasing Multi-Warehouse',
            description: 'Termasuk setup barcode tracking dan integrasi vendor bill',
            qty: 1,
            unitPrice: 22500000,
            taxRate: 11,
            lineTotal: 22500000,
          },
          {
            id: '3',
            code: 'SRV-TRN-03',
            name: 'Training & Onboarding Operasional 3 Hari',
            description: 'Pelatihan langsung staf operasional gudang dan kasir',
            qty: 3,
            unitPrice: 2500000,
            taxRate: 11,
            lineTotal: 7500000,
          },
        ],
        subtotal: 65000000,
        taxAmount: 7150000,
        total: 72150000,
        amountPaid: 0,
        balanceDue: 72150000,
      }
  }
}

/**
 * Generate a complete, self-contained printable HTML document string.
 */
export function generateDocumentHtml(
  doc: DocumentModel,
  config: InvoiceTemplateConfig,
  strings: DocumentStrings = DEFAULT_DOCUMENT_STRINGS,
  /** Document language; defaults to the template's own setting (else Indonesian). */
  locale?: DocumentLocale
): string {
  const { company, styling, labels, columns, payment, signatures, terms } = config
  const s = withRegionLabels(strings)
  const docLocale: DocumentLocale =
    locale ?? resolveDocumentLocale(config.localization?.language, 'id')
  // Repaired + whitelisted: only known ids / enum values drive the markup and CSS.
  const layout = normalizeLayout(config.layout)
  const sheet = documentSheetSize(layout)
  const hidden = new Set<string>(layout.hidden)

  // Determine document title
  let docTitle = labels.salesInvoiceTitle
  if (doc.kind === 'sales_quote') docTitle = labels.salesQuoteTitle
  else if (doc.kind === 'sales_order') docTitle = labels.salesOrderTitle
  else if (doc.kind === 'vendor_bill') docTitle = labels.vendorBillTitle
  else if (doc.kind === 'purchase_order') docTitle = labels.purchaseOrderTitle
  else if (doc.kind === 'payment_receipt') docTitle = labels.paymentReceiptTitle
  if (doc.title?.trim()) docTitle = doc.title.trim()

  // Only a strict #rrggbb value may reach the CSS block.
  const primaryColor = isSafeHexColor(styling.primaryColor)
    ? styling.primaryColor
    : DEFAULT_TEMPLATE_CONFIG.styling.primaryColor
  const isVendorDoc =
    doc.kind === 'vendor_bill' ||
    doc.kind === 'purchase_order' ||
    doc.kind === 'purchase_debit_note'
  const partyLabel = isVendorDoc ? labels.supplierLabel : labels.customerLabel

  // Logo size mapping
  const logoHeightMap: Record<string, string> = { sm: '42px', md: '56px', lg: '74px' }
  const logoHeight = logoHeightMap[styling.logoSize] ?? '56px'

  // Font family css
  const fontFamilyCss =
    styling.fontFamily === 'serif'
      ? '"Merriweather", "Georgia", serif'
      : styling.fontFamily === 'mono'
        ? '"Courier New", monospace'
        : 'system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif'

  // Build rows HTML
  const rowsHtml = doc.lines
    .map((line, idx) => {
      const itemCodeHtml =
        columns.showItemCode && line.code
          ? `<span class="item-code">${escapeHtml(line.code)}</span>`
          : ''
      const itemDescHtml =
        columns.showItemNotes && line.description
          ? `<div class="item-desc">${escapeHtml(line.description)}</div>`
          : ''
      const unitPriceHtml = columns.showUnitPrice
        ? `<td class="text-right num-cell">${escapeHtml(formatCurrency(line.unitPrice, doc.currencyCode, docLocale))}</td>`
        : ''
      const qtyHtml = columns.showQuantity
        ? `<td class="text-center num-cell">${escapeHtml(formatNumber(line.qty, docLocale))}</td>`
        : ''
      const taxHtml = columns.showTaxColumn
        ? `<td class="text-center num-cell">${escapeHtml(formatNumber(line.taxRate, docLocale))}%</td>`
        : ''

      return `<tr>
        <td class="text-center text-muted" style="width:36px;">${idx + 1}</td>
        <td>
          <div class="item-title">${itemCodeHtml}${escapeHtml(line.name)}</div>
          ${itemDescHtml}
        </td>
        ${qtyHtml}
        ${unitPriceHtml}
        ${taxHtml}
        <td class="text-right num-cell font-semibold">${escapeHtml(formatCurrency(line.lineTotal, doc.currencyCode, docLocale))}</td>
      </tr>`
    })
    .join('')

  // Logo HTML
  let logoHtml = ''
  if (isSafeImageDataUrl(company.logoUrl)) {
    logoHtml = `<img src="${escapeHtml(company.logoUrl)}" alt="Logo" class="company-logo" style="max-height: ${logoHeight};" />`
  }

  // Header layout based on logo position
  const logoPos = styling.logoPosition || 'left'

  // Payment box HTML
  let paymentBoxHtml = ''
  // Without an account number there is nothing to pay into: leave the box off.
  if (payment.enabled && payment.bankName && payment.accountNumber) {
    paymentBoxHtml = `
      <div class="info-card payment-card">
        <div class="card-heading">${escapeHtml(s.paymentInfo)}</div>
        <div class="payment-grid">
          <div><span class="muted-label">${escapeHtml(s.bank)}:</span> <strong>${escapeHtml(payment.bankName)}</strong></div>
          <div><span class="muted-label">${escapeHtml(s.accountNumber)}:</span> <strong class="num-cell highlight-account">${escapeHtml(payment.accountNumber)}</strong></div>
          <div><span class="muted-label">${escapeHtml(s.accountHolder)}:</span> <strong>${escapeHtml(payment.accountHolder)}</strong></div>
          ${payment.branch ? `<div><span class="muted-label">${escapeHtml(s.branch)}:</span> ${escapeHtml(payment.branch)}</div>` : ''}
        </div>
        ${payment.paymentInstructions ? `<div class="payment-note">${escapeHtml(payment.paymentInstructions)}</div>` : ''}
      </div>
    `
  }

  // Terms & Conditions HTML
  let termsHtml = ''
  if (terms.termsAndConditions) {
    termsHtml = `
      <div class="terms-card">
        <div class="card-heading">${escapeHtml(s.terms)}</div>
        <div class="terms-content">${escapeHtml(terms.termsAndConditions).replace(/\n/g, '<br/>')}</div>
      </div>
    `
  }

  // Signatures HTML
  let signaturesHtml = ''
  if (signatures.enabled) {
    const stampHtml = isSafeImageDataUrl(signatures.stampUrl)
      ? `<div class="stamp-container"><img src="${escapeHtml(signatures.stampUrl)}" alt="Stamp" class="stamp-img" /></div>`
      : '<div class="stamp-placeholder"></div>'

    signaturesHtml = `
      <div class="signatures-section" data-doc-block="signatures">
        <div class="sig-box">
          <div class="sig-title">${escapeHtml(signatures.leftTitle)}</div>
          <div class="sig-space"></div>
          <div class="sig-name">${escapeHtml(signatures.leftSignerName)}</div>
          <div class="sig-role">${escapeHtml(signatures.leftSignerRole)}</div>
        </div>

        <div class="sig-box">
          <div class="sig-title">${escapeHtml(signatures.rightTitle)}</div>
          <div class="sig-space">${stampHtml}</div>
          <div class="sig-name">${escapeHtml(signatures.rightSignerName)}</div>
          <div class="sig-role">${escapeHtml(signatures.rightSignerRole || company.name)}</div>
        </div>
      </div>
    `
  }

  // Status badge styling
  const statusUpper = (doc.status || 'DRAFT').toUpperCase()
  let statusBadgeClass = 'badge-secondary'
  if (statusUpper === 'PAID' || statusUpper === 'CONFIRMED' || statusUpper === 'ACCEPTED') {
    statusBadgeClass = 'badge-success'
  } else if (statusUpper === 'POSTED') {
    statusBadgeClass = 'badge-primary'
  } else if (statusUpper === 'CANCELLED' || statusUpper === 'VOID') {
    statusBadgeClass = 'badge-danger'
  }

  // ── Movable blocks (see `layout.sections`) ───────────────────────────
  const titleLeft = layout.headerTitleSide === 'left'
  // Only the parts the business filled in; no stray separator when blank.
  const companyContact = [company.phone, company.email].filter((v) => v.trim() !== '')
  const companyInner = `
        <div class="company-name">${escapeHtml(company.name)}</div>
        ${company.tagline ? `<div class="company-tagline">${escapeHtml(company.tagline)}</div>` : ''}
        <div class="company-meta">
          ${company.addressLine1 ? `<div>${escapeHtml(company.addressLine1)}</div>` : ''}
          ${company.addressLine2 ? `<div>${escapeHtml(company.addressLine2)}</div>` : ''}
          ${companyContact.length > 0 ? `<div>${companyContact.map(escapeHtml).join(' · ')}</div>` : ''}
          ${company.website ? `<div>${escapeHtml(company.website)}</div>` : ''}
          ${company.taxId ? `<div><strong>${escapeHtml(s.taxId)}:</strong> ${escapeHtml(company.taxId)}</div>` : ''}
        </div>
`
  const titleInner = `
        <div class="doc-title-main">${escapeHtml(docTitle)}</div>
        <div class="doc-number">${escapeHtml(doc.documentNumber)}</div>
        <span class="badge ${statusBadgeClass}">${escapeHtml(doc.status)}</span>
`
  const leftLogo = logoPos === 'left' ? logoHtml : ''
  const rightLogo = logoPos === 'right' ? logoHtml : ''
  const headerBlock = `${logoPos === 'center' && logoHtml ? `<div class="logo-center">${logoHtml}</div>` : ''}
    <!-- Header -->
    ${
      titleLeft
        ? `<div class="header-container header-mirrored" data-doc-block="header">
      <div class="header-right header-title-start">
        ${leftLogo}${titleInner}
      </div>

      <div class="header-left header-company-end">
        ${rightLogo}${companyInner}
      </div>
    </div>`
        : `<div class="header-container" data-doc-block="header">
      <div class="header-left">
        ${leftLogo}${companyInner}
      </div>

      <div class="header-right">
        ${rightLogo}${titleInner}
      </div>
    </div>`
    }`

  const partyBoxHtml = `
      <div>
        <div class="meta-box-title">${escapeHtml(partyLabel)}</div>
        <div class="party-name">${escapeHtml(doc.party.name)}</div>
        <div class="party-details">
          ${doc.party.code ? `<div><strong>${escapeHtml(s.code)}:</strong> ${escapeHtml(doc.party.code)}</div>` : ''}
          ${doc.party.address ? `<div>${escapeHtml(doc.party.address)}</div>` : ''}
          ${doc.party.phone || doc.party.email ? `<div>${escapeHtml(doc.party.phone || '')} ${doc.party.email ? `· ${escapeHtml(doc.party.email)}` : ''}</div>` : ''}
          ${doc.party.taxId ? `<div><strong>${escapeHtml(s.taxId)}:</strong> ${escapeHtml(doc.party.taxId)}</div>` : ''}
        </div>
      </div>
`
  const detailsBoxHtml = `
      <div>
        <div class="meta-box-title">${escapeHtml(s.documentDetails)}</div>
        <div class="info-list">
          <div class="info-list-label">${escapeHtml(labels.dateLabel)}:</div>
          <div class="info-list-value">${escapeHtml(formatDate(doc.date, docLocale))}</div>

          ${
            doc.dueDate
              ? `
            <div class="info-list-label">${escapeHtml(labels.dueDateLabel)}:</div>
            <div class="info-list-value font-semibold">${escapeHtml(formatDate(doc.dueDate, docLocale))}</div>
          `
              : ''
          }

          ${
            doc.referenceNumber
              ? `
            <div class="info-list-label">${escapeHtml(labels.poNumberLabel)}:</div>
            <div class="info-list-value num-cell">${escapeHtml(doc.referenceNumber)}</div>
          `
              : ''
          }

          <div class="info-list-label">${escapeHtml(s.currency)}:</div>
          <div class="info-list-value">${escapeHtml(doc.currencyCode)}</div>
        </div>
      </div>
`
  const partiesBlock =
    layout.partiesSide === 'right'
      ? `<!-- Metadata Grid -->
    <div class="meta-grid meta-grid-reversed" data-doc-block="parties">
${detailsBoxHtml}
${partyBoxHtml}
    </div>`
      : `<!-- Metadata Grid -->
    <div class="meta-grid" data-doc-block="parties">
${partyBoxHtml}
${detailsBoxHtml}
    </div>`

  const itemsBlock = `<!-- Items Table -->
    <table class="items-table" data-doc-block="items">
      <thead>
        <tr>
          <th style="width:36px;" class="text-center">${escapeHtml(s.colNo)}</th>
          <th>${escapeHtml(s.colDescription)}</th>
          ${columns.showQuantity ? `<th class="text-center" style="width:70px;">${escapeHtml(s.colQty)}</th>` : ''}
          ${columns.showUnitPrice ? `<th class="text-right" style="width:130px;">${escapeHtml(s.colUnitPrice)}</th>` : ''}
          ${columns.showTaxColumn ? `<th class="text-center" style="width:70px;">${escapeHtml(s.colTax)}</th>` : ''}
          <th class="text-right" style="width:140px;">${escapeHtml(s.colAmount)}</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml}
      </tbody>
    </table>
`

  const paymentColHtml = `
      <div>
        ${paymentBoxHtml}
        ${termsHtml}
      </div>
`
  const totalsHtml = `
      <div class="totals-card">
        <div class="total-row">
          <span>${escapeHtml(s.subtotal)}</span>
          <span class="num-cell">${escapeHtml(formatCurrency(doc.subtotal, doc.currencyCode, docLocale))}</span>
        </div>

        ${
          isPositiveAmount(doc.discountAmount)
            ? `
          <div class="total-row">
            <span>${escapeHtml(s.discount)}</span>
            <span class="num-cell">- ${escapeHtml(formatCurrency(doc.discountAmount ?? 0, doc.currencyCode, docLocale))}</span>
          </div>
        `
            : ''
        }

        ${
          isPositiveAmount(doc.taxAmount)
            ? `
          <div class="total-row">
            <span>${escapeHtml(s.tax)}</span>
            <span class="num-cell">${escapeHtml(formatCurrency(doc.taxAmount ?? 0, doc.currencyCode, docLocale))}</span>
          </div>
        `
            : ''
        }

        <div class="total-row grand-total">
          <span>${escapeHtml(s.grandTotal)}</span>
          <span class="num-cell">${escapeHtml(formatCurrency(doc.total, doc.currencyCode, docLocale))}</span>
        </div>

        ${
          isPositiveAmount(doc.amountPaid)
            ? `
          <div class="total-row" style="color:#166534; font-weight:600;">
            <span>${escapeHtml(s.amountPaid)}</span>
            <span class="num-cell">${escapeHtml(formatCurrency(doc.amountPaid ?? 0, doc.currencyCode, docLocale))}</span>
          </div>
        `
            : ''
        }

        ${
          isPositiveAmount(doc.balanceDue) && doc.status !== 'paid'
            ? `
          <div class="total-row balance-due">
            <span>${escapeHtml(s.balanceDue)}</span>
            <span class="num-cell">${escapeHtml(formatCurrency(doc.balanceDue ?? 0, doc.currencyCode, docLocale))}</span>
          </div>
        `
            : ''
        }

        ${fxRowsHtml(doc, s, docLocale)}
      </div>
`
  let summaryBlock: string
  if (layout.totalsPlacement === 'left') {
    summaryBlock = `<!-- Bottom Layout (Totals + Payment) -->
    <div class="bottom-layout bottom-layout-reversed" data-doc-block="summary">${totalsHtml}${paymentColHtml}    </div>`
  } else if (layout.totalsPlacement === 'below') {
    const hasPaymentCol = Boolean(paymentBoxHtml || termsHtml)
    summaryBlock = `<!-- Bottom Layout (Payment, then Totals) -->
    <div class="bottom-layout bottom-layout-stacked" data-doc-block="summary">${hasPaymentCol ? paymentColHtml : ''}${totalsHtml}    </div>`
  } else {
    summaryBlock = `<!-- Bottom Layout (Payment + Totals) -->
    <div class="bottom-layout" data-doc-block="summary">${paymentColHtml}${totalsHtml}    </div>`
  }

  const signaturesBlock = signaturesHtml
    ? `<!-- Signatures -->
    ${signaturesHtml}`
    : ''
  const footerBlock = terms.footerNote
    ? `<!-- Footer Note -->
    <div class="doc-footer" data-doc-block="footer">${escapeHtml(terms.footerNote)}</div>`
    : ''

  const blockHtml: Record<DocLayoutSectionId, string> = {
    header: headerBlock,
    parties: partiesBlock,
    items: itemsBlock,
    summary: summaryBlock,
    signatures: signaturesBlock,
    footer: footerBlock,
  }
  const bodyHtml = layout.sections
    .filter((id) => id === 'items' || !hidden.has(id))
    .map((id) => blockHtml[id])
    .filter(Boolean)
    .join('\n\n    ')

  return `<!DOCTYPE html>
<html lang="${docLocale}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(docTitle)} - ${escapeHtml(doc.documentNumber)}</title>
  <style>
    @page {
      ${pageCss(layout)}
    }

    * {
      box-sizing: border-box;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }

    body {
      font-family: ${fontFamilyCss};
      color: #1e293b;
      background-color: #ffffff;
      margin: 0;
      padding: 0;
      font-size: 12px;
      line-height: 1.45;
    }

    .doc-sheet {
      width: 100%;
      max-width: ${sheet.width}px;
      margin: 0 auto;
      background: #ffffff;
      padding: 24px 32px;
    }

    /* Header section */
    .header-container {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      padding-bottom: 18px;
      border-bottom: 2px solid ${primaryColor};
      margin-bottom: 20px;
      gap: 20px;
    }

    .header-left {
      flex: 1;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .header-right {
      text-align: right;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 4px;
    }

    .company-logo {
      object-fit: contain;
      margin-bottom: 8px;
      display: block;
    }

    .company-name {
      font-size: 16px;
      font-weight: 800;
      color: ${primaryColor};
      letter-spacing: -0.01em;
      text-transform: uppercase;
      line-height: 1.2;
    }

    .company-tagline {
      font-size: 11px;
      font-weight: 600;
      color: #64748b;
      margin-bottom: 4px;
    }

    .company-meta {
      font-size: 10.5px;
      color: #475569;
      line-height: 1.35;
    }

    .doc-title-main {
      font-size: 22px;
      font-weight: 900;
      color: ${primaryColor};
      text-transform: uppercase;
      letter-spacing: 0.05em;
      line-height: 1.1;
    }

    .doc-number {
      font-family: monospace;
      font-size: 13px;
      font-weight: 700;
      color: #334155;
      margin-top: 2px;
    }

    .badge {
      display: inline-block;
      padding: 3px 8px;
      border-radius: 4px;
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      margin-top: 4px;
    }

    .badge-primary { background: #e0e7ff; color: #3730a3; border: 1px solid #c7d2fe; }
    .badge-success { background: #dcfce7; color: #166534; border: 1px solid #bbf7d0; }
    .badge-secondary { background: #f1f5f9; color: #475569; border: 1px solid #cbd5e1; }
    .badge-danger { background: #fee2e2; color: #991b1b; border: 1px solid #fecaca; }

    /* Metadata Bar */
    .meta-grid {
      display: grid;
      grid-template-columns: 1.2fr 1fr;
      gap: 20px;
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      padding: 14px 18px;
      margin-bottom: 22px;
    }

    .meta-box-title {
      font-size: 10px;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: #64748b;
      margin-bottom: 4px;
      border-bottom: 1px dashed #cbd5e1;
      padding-bottom: 3px;
    }

    .party-name {
      font-size: 13.5px;
      font-weight: 700;
      color: #0f172a;
    }

    .party-details {
      font-size: 11px;
      color: #475569;
      margin-top: 2px;
      line-height: 1.4;
    }

    .info-list {
      display: grid;
      grid-template-columns: auto 1fr;
      gap: 4px 12px;
      font-size: 11px;
    }

    .info-list-label {
      color: #64748b;
      font-weight: 600;
    }

    .info-list-value {
      color: #0f172a;
      font-weight: 600;
      font-family: inherit;
    }

    /* Table styling */
    table.items-table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 20px;
    }

    table.items-table th {
      background: ${primaryColor};
      color: #ffffff;
      font-size: 10.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      padding: 9px 10px;
      border: none;
    }

    table.items-table th:first-child {
      border-top-left-radius: 5px;
    }

    table.items-table th:last-child {
      border-top-right-radius: 5px;
    }

    table.items-table td {
      padding: 9px 10px;
      border-bottom: 1px solid #e2e8f0;
      font-size: 11.5px;
      vertical-align: top;
    }

    table.items-table tr:nth-child(even) td {
      background-color: #f8fafc;
    }

    .item-title {
      font-weight: 600;
      color: #0f172a;
    }

    .item-code {
      display: inline-block;
      font-family: monospace;
      font-size: 9.5px;
      font-weight: 700;
      background: #e2e8f0;
      color: #334155;
      padding: 1px 5px;
      border-radius: 3px;
      margin-right: 6px;
    }

    .item-desc {
      font-size: 10.5px;
      color: #64748b;
      margin-top: 2px;
    }

    .num-cell {
      font-family: monospace;
      letter-spacing: -0.02em;
    }

    .text-center { text-align: center; }
    .text-right { text-align: right; }
    .text-muted { color: #94a3b8; }
    .font-semibold { font-weight: 600; }

    /* Summary & Totals Box */
    .bottom-layout {
      display: grid;
      grid-template-columns: 1.2fr 1fr;
      gap: 20px;
      margin-bottom: 24px;
      align-items: start;
    }

    .totals-card {
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      padding: 14px 16px;
    }

    .total-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 5px 0;
      font-size: 11.5px;
      color: #475569;
    }

    .total-row.grand-total {
      border-top: 2px solid ${primaryColor};
      margin-top: 6px;
      padding-top: 10px;
      font-size: 15px;
      font-weight: 800;
      color: ${primaryColor};
    }

    .total-row.balance-due {
      background: #fef2f2;
      border: 1px solid #fecaca;
      border-radius: 4px;
      padding: 6px 10px;
      margin-top: 8px;
      font-weight: 700;
      color: #991b1b;
    }

    /* Cards */
    .info-card, .terms-card {
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      padding: 10px 14px;
      margin-bottom: 12px;
    }

    .card-heading {
      font-size: 10px;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: #475569;
      margin-bottom: 6px;
      border-bottom: 1px solid #f1f5f9;
      padding-bottom: 4px;
    }

    .payment-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 4px 12px;
      font-size: 11px;
    }

    .highlight-account {
      color: ${primaryColor};
      font-size: 12px;
    }

    .payment-note {
      font-size: 10px;
      color: #64748b;
      margin-top: 6px;
      font-style: italic;
    }

    .terms-content {
      font-size: 10px;
      color: #475569;
      line-height: 1.45;
    }

    .muted-label {
      color: #64748b;
      font-size: 10px;
    }

    /* Signatures */
    .signatures-section {
      display: flex;
      justify-content: space-between;
      gap: 30px;
      margin-top: 24px;
      padding-top: 10px;
    }

    .sig-box {
      width: 220px;
      text-align: center;
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      padding: 12px 14px;
      background: #fafafa;
    }

    .sig-title {
      font-size: 10.5px;
      font-weight: 700;
      color: #475569;
      margin-bottom: 8px;
    }

    .sig-space {
      height: 64px;
      display: flex;
      align-items: center;
      justify-content: center;
      position: relative;
    }

    .stamp-container {
      position: absolute;
      opacity: 0.85;
      pointer-events: none;
    }

    .stamp-img {
      max-height: 60px;
      max-width: 140px;
      object-fit: contain;
    }

    .sig-name {
      font-size: 11px;
      font-weight: 700;
      color: #0f172a;
      border-top: 1px dashed #94a3b8;
      padding-top: 5px;
    }

    .sig-role {
      font-size: 9.5px;
      color: #64748b;
    }

    /* Footer */
    .doc-footer {
      margin-top: 24px;
      padding-top: 12px;
      border-top: 1px solid #e2e8f0;
      text-align: center;
      font-size: 10.5px;
      color: #64748b;
    }

    /* Pagination: keep rows / blocks whole and repeat the table header. */
    thead { display: table-header-group; }
    tr, .totals-card, .signatures-section, .bottom-layout { break-inside: avoid; page-break-inside: avoid; }
    .logo-center { text-align: center; margin-bottom: 8px; }
    .logo-center .company-logo { margin: 0 auto 8px auto; }

    /* Layout variants (Document Design → Layout) */
    .header-title-start { text-align: left; align-items: flex-start; }
    .header-company-end { text-align: right; align-items: flex-end; }
    .meta-grid-reversed { grid-template-columns: 1fr 1.2fr; }
    .bottom-layout-reversed { grid-template-columns: 1fr 1.2fr; }
    .bottom-layout-stacked { grid-template-columns: 1fr; }

    @media print {
      body {
        background: transparent !important;
        padding: 0 !important;
      }
      .doc-sheet {
        padding: 0 !important;
        max-width: 100% !important;
      }
      .no-print {
        display: none !important;
      }
    }

    .doc-watermark {
      position: fixed;
      top: 40%;
      left: 0;
      right: 0;
      text-align: center;
      font-size: 120px;
      font-weight: 800;
      letter-spacing: 12px;
      color: rgba(220, 38, 38, 0.12);
      transform: rotate(-30deg);
      pointer-events: none;
      z-index: 0;
    }
  </style>
</head>
<body>
  ${doc.watermark?.trim() ? `<div class="doc-watermark" data-watermark="true">${escapeHtml(doc.watermark.trim())}</div>` : ''}
  <div class="doc-sheet">
    ${bodyHtml}
  </div>
</body>
</html>`
}

export type PrintDocumentResult =
  | { ok: true; openedExternally?: boolean | undefined }
  | { ok: false; reason: 'cancelled' | 'error'; message?: string | undefined }

/**
 * Print a generated document through main's `reports:print` channel,
 * which renders the HTML in a hidden, sandboxed, JS-disabled window and
 * opens the OS print dialog (which also offers "Save as PDF"). Replaces
 * the old `window.open` popup (popups are denied app-wide) and its fixed
 * 450ms timer — main prints after `did-finish-load`.
 */
export async function printDocumentHtml(
  html: string,
  documentTitle?: string
): Promise<PrintDocumentResult> {
  if (typeof window === 'undefined' || !window.api?.reportsPrint) {
    return { ok: false, reason: 'error', message: 'print API unavailable' }
  }
  try {
    const res = await window.api.reportsPrint({
      html,
      ...(documentTitle ? { title: documentTitle.slice(0, 200) } : {}),
    })
    notifyPrintResult(res)
    return res
  } catch (err) {
    return { ok: false, reason: 'error', message: plainError(err) }
  }
}
