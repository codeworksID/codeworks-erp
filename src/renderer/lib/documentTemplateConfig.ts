/**
 * Document & Invoice Template Configuration.
 *
 * Defaults and persistence logic for customizable ERP documents (Sales
 * Invoice, Sales Quote, Sales Order, Vendor Bill, Purchase Order). The
 * schema itself lives in `@shared/documentTemplateSchema` so main's
 * settings allow-list validates the same shape.
 *
 * Persisted in the SQLite `settings` table under `doc_template_config`
 * (source of truth). `localStorage` is only a best-effort cache for a
 * zero-latency first render; every read is validated.
 */

import {
  DEFAULT_DOCUMENT_LAYOUT,
  DEFAULT_DOCUMENT_LOCALIZATION,
  DOC_HEADER_TITLE_SIDES,
  DOC_HIDEABLE_SECTIONS,
  DOC_LANGUAGES,
  DOC_LAYOUT_SECTIONS,
  DOC_MARGINS,
  DOC_ORIENTATIONS,
  DOC_PAPER_SIZES,
  DOC_PARTIES_SIDES,
  DOC_TEMPLATE_MAX_JSON_CHARS,
  DOC_TEMPLATE_SETTING_KEY,
  DOC_TOTALS_PLACEMENTS,
  type DocLayoutSectionId,
  type DocumentLanguageSetting,
  type DocumentLayoutConfig,
  type DocumentLayoutTheme,
  type DocumentLocalizationConfig,
  type InvoiceTemplateConfig,
  invoiceTemplateConfigSchema,
  isSafeHexColor,
  isSafeImageDataUrl,
} from '@shared/documentTemplateSchema'
import type { UiLocale } from '@shared/locales'

export type {
  BankPaymentConfig,
  CompanyBrandingConfig,
  DocLayoutSectionId,
  DocumentColumnsConfig,
  DocumentLabelsConfig,
  DocumentLanguageSetting,
  DocumentLayoutConfig,
  DocumentLayoutTheme,
  DocumentLocalizationConfig,
  InvoiceTemplateConfig,
  SignaturesConfig,
  StylingConfig,
  TermsAndFooterConfig,
} from '@shared/documentTemplateSchema'
export type LogoPosition = InvoiceTemplateConfig['styling']['logoPosition']
export type LogoSize = InvoiceTemplateConfig['styling']['logoSize']
export {
  DEFAULT_DOCUMENT_LAYOUT,
  DOC_HIDEABLE_SECTIONS,
  DOC_LAYOUT_SECTIONS,
  DOC_MARGINS,
  DOC_PAPER_SIZES,
} from '@shared/documentTemplateSchema'

/** Concrete language a document is printed in. */
export type DocumentLocale = UiLocale

/**
 * Effective document language: the template's own setting, or the app UI
 * language when the setting is 'app' (or missing on an old config).
 */
export function resolveDocumentLocale(
  setting: DocumentLanguageSetting | undefined,
  appLocale: DocumentLocale
): DocumentLocale {
  return setting && setting !== 'app' ? setting : appLocale
}

/** A fresh copy of the default layout (never share the arrays). */
export function defaultDocumentLayout(): DocumentLayoutConfig {
  return {
    ...DEFAULT_DOCUMENT_LAYOUT,
    sections: [...DEFAULT_DOCUMENT_LAYOUT.sections],
    hidden: [...DEFAULT_DOCUMENT_LAYOUT.hidden],
  }
}

export const THEME_PRESETS: Record<
  DocumentLayoutTheme,
  {
    label: string
    primaryColor: string
    bgAccent: string
    /** i18n key for the theme description (rendered by the designer). */
    descriptionKey: string
  }
> = {
  modern: {
    label: 'Modern Minimalist',
    primaryColor: '#0f172a', // Slate 900
    bgAccent: '#f8fafc',
    descriptionKey: 'docDesigner.theme.modern',
  },
  corporate: {
    label: 'Corporate Navy',
    primaryColor: '#1e40af', // Blue 800
    bgAccent: '#eff6ff',
    descriptionKey: 'docDesigner.theme.corporate',
  },
  emerald: {
    label: 'Emerald Professional',
    primaryColor: '#047857', // Emerald 700
    bgAccent: '#ecfdf5',
    descriptionKey: 'docDesigner.theme.emerald',
  },
  amber: {
    label: 'Warm Executive',
    primaryColor: '#b45309', // Amber 700
    bgAccent: '#fffbeb',
    descriptionKey: 'docDesigner.theme.amber',
  },
  classic: {
    label: 'Monochrome Classic',
    primaryColor: '#18181b', // Zinc 900
    bgAccent: '#f4f4f5',
    descriptionKey: 'docDesigner.theme.classic',
  },
}

export const COLOR_PALETTE = [
  '#0f172a', // Slate
  '#1e40af', // Blue
  '#0284c7', // Sky
  '#047857', // Emerald
  '#059669', // Teal
  '#7c3aed', // Violet
  '#b45309', // Amber
  '#dc2626', // Red
  '#475569', // Slate grey
  '#18181b', // Zinc
]

/**
 * Defaults carry NO business identity: the letterhead comes from the
 * company profile (`applyCompanyProfile`), and the bank block stays
 * hidden until the user enters their own account (the engine skips it
 * while `bankName` is empty).
 */
export const DEFAULT_TEMPLATE_CONFIG: InvoiceTemplateConfig = {
  version: 1,
  company: {
    name: '',
    tagline: '',
    addressLine1: '',
    addressLine2: '',
    phone: '',
    email: '',
    website: '',
    taxId: '',
    logoUrl: null,
  },
  styling: {
    theme: 'modern',
    primaryColor: '#0f172a',
    fontFamily: 'sans',
    logoPosition: 'left',
    logoSize: 'md',
    showBorder: true,
  },
  labels: {
    salesInvoiceTitle: 'FAKTUR PENJUALAN',
    salesQuoteTitle: 'SURAT PENAWARAN HARGA',
    salesOrderTitle: 'SURAT PESANAN PENJUALAN',
    vendorBillTitle: 'TAGIHAN PEMASOK',
    purchaseOrderTitle: 'SURAT PESANAN PEMBELIAN',
    paymentReceiptTitle: 'BUKTI PEMBAYARAN',
    invoiceNumberLabel: 'Nomor Dokumen',
    dateLabel: 'Tanggal Terbit',
    dueDateLabel: 'Jatuh Tempo',
    poNumberLabel: 'No. Referensi / PO',
    customerLabel: 'Tagihan Kepada',
    supplierLabel: 'Pemasok / Vendor',
  },
  columns: {
    showItemCode: true,
    showTaxColumn: true,
    showUnitPrice: true,
    showQuantity: true,
    showItemNotes: true,
  },
  payment: {
    enabled: true,
    bankName: '',
    accountNumber: '',
    accountHolder: '',
    branch: '',
    paymentInstructions:
      'Mohon cantumkan nomor faktur pada berita transfer. Bukti bayar dapat dikirim via WhatsApp/Email.',
  },
  signatures: {
    enabled: true,
    leftTitle: 'Penerima / Klien',
    leftSignerName: '(..................................)',
    leftSignerRole: 'Tanda Tangan & Cap',
    rightTitle: 'Hormat Kami,',
    rightSignerName: '(..................................)',
    rightSignerRole: '',
    stampUrl: null,
  },
  terms: {
    termsAndConditions:
      '1. Pembayaran dianggap sah apabila telah diterima di rekening atas nama perusahaan.\n2. Barang yang telah dibeli sesuai pesanan tidak dapat ditukar/dikembalikan.\n3. Keterlambatan pembayaran dapat dikenakan denda sesuai kesepakatan kontrak.',
    footerNote: 'Terima kasih atas kerja sama dan kepercayaan bisnis Anda.',
  },
  layout: defaultDocumentLayout(),
  localization: { ...DEFAULT_DOCUMENT_LOCALIZATION },
}

/**
 * English wording for the fixed default texts above. A document follows
 * the app language for any text still at its default (Indonesian OR
 * English default); text the business typed itself is printed as-is.
 */
const DEFAULT_TEXT_EN = {
  labels: {
    salesInvoiceTitle: 'SALES INVOICE',
    salesQuoteTitle: 'QUOTATION',
    salesOrderTitle: 'SALES ORDER',
    vendorBillTitle: 'VENDOR BILL',
    purchaseOrderTitle: 'PURCHASE ORDER',
    paymentReceiptTitle: 'PAYMENT RECEIPT',
    invoiceNumberLabel: 'Document No.',
    dateLabel: 'Issue Date',
    dueDateLabel: 'Due Date',
    poNumberLabel: 'Reference / PO No.',
    customerLabel: 'Bill To',
    supplierLabel: 'Supplier / Vendor',
  },
  payment: {
    paymentInstructions:
      'Please include the invoice number in the transfer reference. Proof of payment can be sent via WhatsApp or email.',
  },
  signatures: {
    leftTitle: 'Received by / Client',
    leftSignerRole: 'Signature & Stamp',
    rightTitle: 'Sincerely,',
  },
  terms: {
    termsAndConditions:
      '1. Payment is considered valid once received in the company account.\n2. Goods purchased as ordered cannot be exchanged or returned.\n3. Late payment may incur a penalty as agreed in the contract.',
    footerNote: 'Thank you for your business and your trust.',
  },
} as const

const DEFAULT_TEXT_ES = {
  labels: {
    salesInvoiceTitle: 'FACTURA DE VENTA',
    salesQuoteTitle: 'COTIZACIÓN',
    salesOrderTitle: 'PEDIDO DE VENTA',
    vendorBillTitle: 'FACTURA DE PROVEEDOR',
    purchaseOrderTitle: 'ORDEN DE COMPRA',
    paymentReceiptTitle: 'RECIBO DE PAGO',
    invoiceNumberLabel: 'N.º de documento',
    dateLabel: 'Fecha de emisión',
    dueDateLabel: 'Fecha de vencimiento',
    poNumberLabel: 'N.º de referencia / OC',
    customerLabel: 'Facturar a',
    supplierLabel: 'Proveedor',
  },
  payment: {
    paymentInstructions:
      'Incluya el número de factura en la referencia de la transferencia. El comprobante de pago puede enviarse por WhatsApp o correo electrónico.',
  },
  signatures: {
    leftTitle: 'Recibido por / Cliente',
    leftSignerRole: 'Firma y sello',
    rightTitle: 'Atentamente,',
  },
  terms: {
    termsAndConditions:
      '1. El pago se considera válido una vez recibido en la cuenta de la empresa.\n2. Los bienes comprados según el pedido no se pueden cambiar ni devolver.\n3. El pago tardío puede generar una penalización según lo acordado en el contrato.',
    footerNote: 'Gracias por su preferencia y su confianza.',
  },
}

const DEFAULT_TEXT_PT = {
  labels: {
    salesInvoiceTitle: 'FATURA DE VENDA',
    salesQuoteTitle: 'ORÇAMENTO',
    salesOrderTitle: 'PEDIDO DE VENDA',
    vendorBillTitle: 'FATURA DE FORNECEDOR',
    purchaseOrderTitle: 'ORDEM DE COMPRA',
    paymentReceiptTitle: 'RECIBO DE PAGAMENTO',
    invoiceNumberLabel: 'N.º do documento',
    dateLabel: 'Data de emissão',
    dueDateLabel: 'Data de vencimento',
    poNumberLabel: 'N.º de referência / OC',
    customerLabel: 'Faturar para',
    supplierLabel: 'Fornecedor',
  },
  payment: {
    paymentInstructions:
      'Inclua o número da fatura na referência da transferência. O comprovante de pagamento pode ser enviado por WhatsApp ou e-mail.',
  },
  signatures: {
    leftTitle: 'Recebido por / Cliente',
    leftSignerRole: 'Assinatura e carimbo',
    rightTitle: 'Atenciosamente,',
  },
  terms: {
    termsAndConditions:
      '1. O pagamento é considerado válido após o recebimento na conta da empresa.\n2. Os bens comprados conforme o pedido não podem ser trocados nem devolvidos.\n3. O atraso no pagamento pode gerar multa conforme acordado no contrato.',
    footerNote: 'Obrigado pela preferência e pela confiança.',
  },
}

const DEFAULT_TEXT_FR = {
  labels: {
    salesInvoiceTitle: 'FACTURE DE VENTE',
    salesQuoteTitle: 'DEVIS',
    salesOrderTitle: 'BON DE COMMANDE CLIENT',
    vendorBillTitle: 'FACTURE FOURNISSEUR',
    purchaseOrderTitle: 'BON DE COMMANDE FOURNISSEUR',
    paymentReceiptTitle: 'REÇU DE PAIEMENT',
    invoiceNumberLabel: 'N° de document',
    dateLabel: 'Date d’émission',
    dueDateLabel: 'Date d’échéance',
    poNumberLabel: 'N° de référence / BC',
    customerLabel: 'Facturer à',
    supplierLabel: 'Fournisseur',
  },
  payment: {
    paymentInstructions:
      'Veuillez indiquer le numéro de facture dans la référence du virement. Le justificatif de paiement peut être envoyé par WhatsApp ou par e-mail.',
  },
  signatures: {
    leftTitle: 'Reçu par / Client',
    leftSignerRole: 'Signature et cachet',
    rightTitle: 'Cordialement,',
  },
  terms: {
    termsAndConditions:
      '1. Le paiement est valide une fois reçu sur le compte de l’entreprise.\n2. Les marchandises achetées conformément à la commande ne peuvent être ni échangées ni retournées.\n3. Tout retard de paiement peut entraîner une pénalité selon les termes du contrat.',
    footerNote: 'Merci pour votre confiance et votre fidélité.',
  },
}

const DEFAULT_TEXT_ZH = {
  labels: {
    salesInvoiceTitle: '销售发票',
    salesQuoteTitle: '报价单',
    salesOrderTitle: '销售订单',
    vendorBillTitle: '供应商账单',
    purchaseOrderTitle: '采购订单',
    paymentReceiptTitle: '付款收据',
    invoiceNumberLabel: '单据编号',
    dateLabel: '开票日期',
    dueDateLabel: '到期日',
    poNumberLabel: '参考号 / 采购单号',
    customerLabel: '客户',
    supplierLabel: '供应商',
  },
  payment: {
    paymentInstructions: '请在转账附言中注明发票号码。付款凭证可通过 WhatsApp 或电子邮件发送。',
  },
  signatures: {
    leftTitle: '客户签收',
    leftSignerRole: '签名及盖章',
    rightTitle: '此致敬礼',
  },
  terms: {
    termsAndConditions:
      '1. 款项到达公司账户后即视为付款完成。\n2. 按订单购买的商品不得更换或退货。\n3. 逾期付款可能按合同约定收取违约金。',
    footerNote: '感谢您的信任与合作。',
  },
}

const DEFAULT_TEXT_DE = {
  labels: {
    salesInvoiceTitle: 'RECHNUNG',
    salesQuoteTitle: 'ANGEBOT',
    salesOrderTitle: 'AUFTRAG',
    vendorBillTitle: 'EINGANGSRECHNUNG',
    purchaseOrderTitle: 'BESTELLUNG',
    paymentReceiptTitle: 'ZAHLUNGSBELEG',
    invoiceNumberLabel: 'Belegnr.',
    dateLabel: 'Ausstellungsdatum',
    dueDateLabel: 'Fällig am',
    poNumberLabel: 'Referenz / Bestellnr.',
    customerLabel: 'Rechnung an',
    supplierLabel: 'Lieferant',
  },
  payment: {
    paymentInstructions:
      'Bitte geben Sie die Rechnungsnummer im Verwendungszweck an. Den Zahlungsnachweis können Sie per WhatsApp oder E-Mail senden.',
  },
  signatures: {
    leftTitle: 'Erhalten von / Kunde',
    leftSignerRole: 'Unterschrift und Stempel',
    rightTitle: 'Mit freundlichen Grüßen',
  },
  terms: {
    termsAndConditions:
      '1. Die Zahlung gilt mit Eingang auf dem Firmenkonto als erfolgt.\n2. Bestellungsgemäß gelieferte Ware ist von Umtausch und Rückgabe ausgeschlossen.\n3. Bei Zahlungsverzug kann die vertraglich vereinbarte Vertragsstrafe anfallen.',
    footerNote: 'Vielen Dank für Ihren Auftrag und Ihr Vertrauen.',
  },
}

const DEFAULT_TEXT_JA = {
  labels: {
    salesInvoiceTitle: '請求書',
    salesQuoteTitle: '見積書',
    salesOrderTitle: '注文請書',
    vendorBillTitle: '仕入請求書',
    purchaseOrderTitle: '発注書',
    paymentReceiptTitle: '領収書',
    invoiceNumberLabel: '書類番号',
    dateLabel: '発行日',
    dueDateLabel: '支払期日',
    poNumberLabel: '参照番号 / 発注番号',
    customerLabel: '請求先',
    supplierLabel: '仕入先',
  },
  payment: {
    paymentInstructions:
      'お振込の際は、請求書番号をご記入ください。振込の控えは WhatsApp またはメールでお送りいただけます。',
  },
  signatures: {
    leftTitle: '受領者 / お客様',
    leftSignerRole: '署名・捺印',
    rightTitle: '敬具',
  },
  terms: {
    termsAndConditions:
      '1. 当社口座への入金をもって、お支払い完了といたします。\n2. ご注文どおりにお届けした商品の交換・返品はお受けできません。\n3. お支払いが遅れた場合、契約に基づき遅延損害金を請求することがあります。',
    footerNote: 'お取引いただき、誠にありがとうございます。',
  },
}

const DEFAULT_TEXT_HI = {
  labels: {
    salesInvoiceTitle: 'सेल्स इनवॉइस',
    salesQuoteTitle: 'कोटेशन',
    salesOrderTitle: 'सेल्स ऑर्डर',
    vendorBillTitle: 'सप्लायर बिल',
    purchaseOrderTitle: 'परचेज़ ऑर्डर',
    paymentReceiptTitle: 'भुगतान रसीद',
    invoiceNumberLabel: 'दस्तावेज़ नं.',
    dateLabel: 'जारी करने की तिथि',
    dueDateLabel: 'देय तिथि',
    poNumberLabel: 'संदर्भ / PO नं.',
    customerLabel: 'बिल प्राप्तकर्ता',
    supplierLabel: 'सप्लायर',
  },
  payment: {
    paymentInstructions:
      'कृपया ट्रांसफ़र के संदर्भ में इनवॉइस नंबर लिखें। भुगतान का प्रमाण WhatsApp या ईमेल से भेजा जा सकता है।',
  },
  signatures: {
    leftTitle: 'प्राप्तकर्ता / ग्राहक',
    leftSignerRole: 'हस्ताक्षर और मुहर',
    rightTitle: 'भवदीय,',
  },
  terms: {
    termsAndConditions:
      '1. कंपनी के खाते में राशि मिलने पर ही भुगतान मान्य होगा।\n2. ऑर्डर के अनुसार खरीदा गया माल बदला या वापस नहीं किया जाएगा।\n3. देर से भुगतान पर अनुबंध के अनुसार जुर्माना लग सकता है।',
    footerNote: 'आपके सहयोग और विश्वास के लिए धन्यवाद।',
  },
}

type LocalizedSection = keyof typeof DEFAULT_TEXT_EN

const DEFAULT_TEXT_BY_LOCALE: Record<DocumentLocale, Record<string, unknown>> = {
  id: DEFAULT_TEMPLATE_CONFIG as unknown as Record<string, unknown>,
  en: DEFAULT_TEXT_EN,
  es: DEFAULT_TEXT_ES,
  pt: DEFAULT_TEXT_PT,
  fr: DEFAULT_TEXT_FR,
  de: DEFAULT_TEXT_DE,
  zh: DEFAULT_TEXT_ZH,
  ja: DEFAULT_TEXT_JA,
  hi: DEFAULT_TEXT_HI,
}

/**
 * Return `config` with every still-default text in `locale`'s wording.
 * Customised text is untouched, so a business that typed its own title
 * keeps it in every language.
 */
export function localizeTemplateConfig(
  config: InvoiceTemplateConfig,
  locale: DocumentLocale
): InvoiceTemplateConfig {
  const out: Record<string, unknown> = { ...config }
  const defaults = Object.values(DEFAULT_TEXT_BY_LOCALE).map(
    (text) => text as Record<string, Record<string, unknown>>
  )
  const target = DEFAULT_TEXT_BY_LOCALE[locale] as Record<string, Record<string, unknown>>
  for (const sec of Object.keys(DEFAULT_TEXT_EN) as LocalizedSection[]) {
    const current = config[sec] as unknown as Record<string, unknown>
    const next: Record<string, unknown> = { ...current }
    for (const key of Object.keys(DEFAULT_TEXT_EN[sec])) {
      const v = current[key]
      if (defaults.some((text) => text[sec]?.[key] === v)) next[key] = target[sec]?.[key]
    }
    out[sec] = next
  }
  return out as unknown as InvoiceTemplateConfig
}

const LOCAL_STORAGE_KEY = 'erp_doc_template_config_v1'

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function section<K extends keyof InvoiceTemplateConfig>(
  raw: Record<string, unknown>,
  key: K
): InvoiceTemplateConfig[K] {
  const base = DEFAULT_TEMPLATE_CONFIG[key]
  const value = raw[key]
  if (!isRecord(base) || !isRecord(value)) return base
  // Only keep keys that exist in the default and share its primitive type
  // (plus nullable image fields), so stray / mistyped keys never reach HTML.
  const merged: Record<string, unknown> = { ...base }
  for (const [k, def] of Object.entries(base)) {
    const v = value[k]
    if (v === undefined) continue
    if (def === null || typeof def === typeof v || v === null) merged[k] = v
  }
  return merged as InvoiceTemplateConfig[K]
}

function pick<T extends string>(allowed: readonly T[], value: unknown, fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback
}

/**
 * Repair a raw layout: unknown / duplicate block ids are dropped and
 * missing ones appended in default order (so every block appears exactly
 * once); `items` can never be hidden; unknown enum values fall back to the
 * defaults (which reproduce the original fixed layout).
 */
export function normalizeLayout(raw: unknown): DocumentLayoutConfig {
  const def = DEFAULT_DOCUMENT_LAYOUT
  if (!isRecord(raw)) return defaultDocumentLayout()
  const known = DOC_LAYOUT_SECTIONS as readonly string[]
  const sections: DocLayoutSectionId[] = []
  if (Array.isArray(raw.sections)) {
    for (const id of raw.sections) {
      if (
        typeof id === 'string' &&
        known.includes(id) &&
        !sections.includes(id as DocLayoutSectionId)
      ) {
        sections.push(id as DocLayoutSectionId)
      }
    }
  }
  for (const id of DOC_LAYOUT_SECTIONS) if (!sections.includes(id)) sections.push(id)
  const hideable = DOC_HIDEABLE_SECTIONS as readonly string[]
  const hidden: DocumentLayoutConfig['hidden'] = []
  if (Array.isArray(raw.hidden)) {
    for (const id of raw.hidden) {
      if (typeof id === 'string' && hideable.includes(id) && !(hidden as string[]).includes(id)) {
        hidden.push(id as DocumentLayoutConfig['hidden'][number])
      }
    }
  }
  return {
    sections,
    hidden,
    headerTitleSide: pick(DOC_HEADER_TITLE_SIDES, raw.headerTitleSide, def.headerTitleSide),
    partiesSide: pick(DOC_PARTIES_SIDES, raw.partiesSide, def.partiesSide),
    totalsPlacement: pick(DOC_TOTALS_PLACEMENTS, raw.totalsPlacement, def.totalsPlacement),
    paperSize: pick(DOC_PAPER_SIZES, raw.paperSize, def.paperSize),
    orientation: pick(DOC_ORIENTATIONS, raw.orientation, def.orientation),
    margins: pick(DOC_MARGINS, raw.margins, def.margins),
  }
}

/** Repair a raw localization section (unknown language → follow the app). */
export function normalizeLocalization(raw: unknown): DocumentLocalizationConfig {
  return {
    language: pick(
      DOC_LANGUAGES,
      isRecord(raw) ? raw.language : undefined,
      DEFAULT_DOCUMENT_LOCALIZATION.language
    ),
  }
}

/**
 * Demo letterhead / bank / signer values that earlier builds shipped as
 * the defaults. A design saved back then may still carry some of them
 * (often with only the name or account edited), and printing them would
 * send a customer's buyers to the vendor's bank account.
 */
const LEGACY_DEMO = {
  company: {
    name: 'PT CODEWORKS TEKNOLOGI INDONESIA',
    tagline: 'Enterprise Solutions & Industrial Hardware',
    addressLine1: 'Jl. Jenderal Sudirman Kav. 52-53, SCBD',
    addressLine2: 'Jakarta Selatan, DKI Jakarta 12190',
    phone: '+62 (21) 555-0199 / WhatsApp: 0812-3456-7890',
    email: 'billing@codeworks.co.id',
    website: 'https://codeworks.co.id',
    taxId: '01.234.567.8-012.000 (NPWP)',
  },
  payment: {
    bankName: 'BCA (Bank Central Asia)',
    accountNumber: '883-092-1188',
    accountHolder: 'PT CODEWORKS TEKNOLOGI ID',
    branch: 'KCP Sudirman Jakarta',
  },
  signatures: {
    rightSignerName: 'Finance Department',
    rightSignerRole: 'PT CODEWORKS TEKNOLOGI ID',
  },
} as const

/** Reset every field still equal to its legacy demo value to the default. */
function scrubSection<T extends Record<string, unknown>>(
  value: T,
  demo: Readonly<Record<string, string>>,
  defaults: T
): T {
  const out: Record<string, unknown> = { ...value }
  for (const [k, v] of Object.entries(demo)) if (out[k] === v) out[k] = defaults[k]
  return out as T
}

/**
 * A design counts as carrying the demo only when it still holds a value
 * no real business could have (the fake 555 phone, the fake NPWP, the
 * demo address or bank account); then each remaining demo field is
 * reset on its own. A real company that happens to share the demo name
 * (e.g. the vendor's own install) keeps its letterhead.
 */
function scrubLegacyDemoValues(config: InvoiceTemplateConfig): InvoiceTemplateConfig {
  const { company, payment, signatures } = config
  const hasDemoMarker =
    company.phone === LEGACY_DEMO.company.phone ||
    company.taxId === LEGACY_DEMO.company.taxId ||
    company.addressLine1 === LEGACY_DEMO.company.addressLine1 ||
    company.tagline === LEGACY_DEMO.company.tagline ||
    payment.accountNumber === LEGACY_DEMO.payment.accountNumber
  if (!hasDemoMarker) return config
  const demoBank = payment.accountNumber === LEGACY_DEMO.payment.accountNumber
  return {
    ...config,
    company: scrubSection(company, LEGACY_DEMO.company, DEFAULT_TEMPLATE_CONFIG.company),
    // The bank name alone is common (BCA); it goes only with the demo account.
    payment: demoBank
      ? scrubSection(payment, LEGACY_DEMO.payment, DEFAULT_TEMPLATE_CONFIG.payment)
      : scrubSection(
          payment,
          { accountHolder: LEGACY_DEMO.payment.accountHolder, branch: LEGACY_DEMO.payment.branch },
          DEFAULT_TEMPLATE_CONFIG.payment
        ),
    signatures: scrubSection(
      signatures,
      LEGACY_DEMO.signatures,
      DEFAULT_TEMPLATE_CONFIG.signatures
    ),
  }
}

/** True when the letterhead's text fields are all empty (logo aside). */
function isBlankLetterhead(company: InvoiceTemplateConfig['company']): boolean {
  return [
    company.name,
    company.tagline,
    company.addressLine1,
    company.addressLine2,
    company.phone,
    company.email,
    company.website,
    company.taxId,
  ].every((v) => !v.trim())
}

/**
 * Merge a raw (possibly legacy / partial / tampered) config over the
 * defaults, drop unsafe image and color values and legacy demo data, and
 * validate the result with the shared zod schema. Falls back to the
 * defaults when the value cannot be made valid.
 */
export function normalizeTemplateConfig(raw: unknown): InvoiceTemplateConfig {
  if (!isRecord(raw)) return DEFAULT_TEMPLATE_CONFIG
  const candidate: InvoiceTemplateConfig = scrubLegacyDemoValues({
    version: typeof raw.version === 'number' ? raw.version : DEFAULT_TEMPLATE_CONFIG.version,
    company: section(raw, 'company'),
    styling: section(raw, 'styling'),
    labels: section(raw, 'labels'),
    columns: section(raw, 'columns'),
    payment: section(raw, 'payment'),
    signatures: section(raw, 'signatures'),
    terms: section(raw, 'terms'),
    layout: normalizeLayout(raw.layout),
    localization: normalizeLocalization(raw.localization),
  })
  if (!isSafeImageDataUrl(candidate.company.logoUrl)) {
    candidate.company = { ...candidate.company, logoUrl: null }
  }
  if (!isSafeImageDataUrl(candidate.signatures.stampUrl)) {
    candidate.signatures = { ...candidate.signatures, stampUrl: null }
  }
  if (!isSafeHexColor(candidate.styling.primaryColor)) {
    candidate.styling = {
      ...candidate.styling,
      primaryColor: DEFAULT_TEMPLATE_CONFIG.styling.primaryColor,
    }
  }
  const parsed = invoiceTemplateConfigSchema.safeParse(candidate)
  if (!parsed.success) {
    console.warn('doc template config failed validation; using defaults', parsed.error.issues[0])
    return DEFAULT_TEMPLATE_CONFIG
  }
  return parsed.data
}

/** Parse a serialized config; null when the JSON itself is unreadable. */
export function parseTemplateConfigJson(raw: string): InvoiceTemplateConfig | null {
  try {
    return normalizeTemplateConfig(JSON.parse(raw))
  } catch {
    return null
  }
}

function readCache(): string | null {
  try {
    return window.localStorage.getItem(LOCAL_STORAGE_KEY)
  } catch {
    return null
  }
}

function writeCache(raw: string): void {
  try {
    window.localStorage.setItem(LOCAL_STORAGE_KEY, raw)
  } catch {
    // Best-effort cache only (quota / private mode) — the DB is the source of truth.
  }
}

/** Forget the cached design: it belongs to the company that was open. */
export function clearTemplateConfigCache(): void {
  try {
    window.localStorage.removeItem(LOCAL_STORAGE_KEY)
  } catch {
    // Storage disabled: there is no cache to forget.
  }
}

/**
 * Synchronous best-effort read of the last-known config from the
 * localStorage cache (for a zero-latency first render). Callers should
 * follow up with `fetchRemoteTemplateConfig()` — the DB is the source of
 * truth.
 */
export function loadTemplateConfig(): InvoiceTemplateConfig {
  if (typeof window === 'undefined') return DEFAULT_TEMPLATE_CONFIG
  const cached = readCache()
  if (!cached) return DEFAULT_TEMPLATE_CONFIG
  return parseTemplateConfigJson(cached) ?? DEFAULT_TEMPLATE_CONFIG
}

export type SaveTemplateResult = { ok: true } | { ok: false; reason: string }

/**
 * Validate and persist the template configuration to SQLite via
 * `settings:set`; the localStorage cache is refreshed only after the DB
 * write succeeded.
 */
export async function saveTemplateConfig(
  config: InvoiceTemplateConfig
): Promise<SaveTemplateResult> {
  const parsed = invoiceTemplateConfigSchema.safeParse(config)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return { ok: false, reason: `${issue?.path.join('.') ?? ''}: ${issue?.message ?? 'invalid'}` }
  }
  const raw = JSON.stringify(parsed.data)
  if (raw.length > DOC_TEMPLATE_MAX_JSON_CHARS) {
    return { ok: false, reason: 'config too large' }
  }
  if (typeof window === 'undefined' || !window.api?.setSetting) {
    return { ok: false, reason: 'settings API unavailable' }
  }
  try {
    const res = (await window.api.setSetting({ key: DOC_TEMPLATE_SETTING_KEY, value: raw })) as {
      ok: boolean
      reason?: string
      message?: string
    }
    if (!res?.ok) {
      return { ok: false, reason: res?.message ?? res?.reason ?? 'save rejected' }
    }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  }
  writeCache(raw)
  return { ok: true }
}

/**
 * Fetch the template config from the database settings table (source of
 * truth). Falls back to the cache / defaults when the DB has no value or
 * the call fails.
 */
export async function fetchRemoteTemplateConfig(): Promise<InvoiceTemplateConfig> {
  try {
    if (typeof window !== 'undefined' && window.api?.getSettings) {
      const res = await window.api.getSettings({})
      const found = res.settings.find((s) => s.key === DOC_TEMPLATE_SETTING_KEY)
      if (found?.value) {
        const parsed = parseTemplateConfigJson(found.value)
        if (parsed) {
          writeCache(JSON.stringify(parsed))
          if (!isBlankLetterhead(parsed.company)) return parsed
          // A design whose letterhead is entirely empty (never filled in,
          // or a scrubbed legacy demo one) prints the company profile; a
          // logo uploaded in the designer is kept.
          const profile = await fetchCompanyProfile()
          if (!profile) return parsed
          const merged = applyCompanyProfile(parsed, profile)
          return parsed.company.logoUrl
            ? { ...merged, company: { ...merged.company, logoUrl: parsed.company.logoUrl } }
            : merged
        }
      }
      // No saved design yet: default letterhead = the company profile.
      const profile = await fetchCompanyProfile()
      if (profile) return applyCompanyProfile(DEFAULT_TEMPLATE_CONFIG, profile)
    }
  } catch (err) {
    console.warn('Could not fetch remote template settings:', err)
  }
  return loadTemplateConfig()
}

/** Company profile fields the letterhead uses (subset of `company:get`). */
export interface CompanyProfileLike {
  name: string
  address: string
  phone: string
  email: string
  npwp: string
  logoDataUrl?: string | null | undefined
}

/** `company:get` → profile, or null when unavailable / empty / failing. */
export async function fetchCompanyProfile(): Promise<CompanyProfileLike | null> {
  try {
    if (typeof window === 'undefined' || !window.api?.getCompanyProfile) return null
    const res = await window.api.getCompanyProfile({})
    if (!res?.ok || !res.profile?.name?.trim()) return null
    return res.profile
  } catch {
    return null
  }
}

/**
 * Overlay the company profile onto a template's letterhead (new object).
 * The address splits on its first line break into the two address lines;
 * NPWP becomes the tax id; the logo is used only when it is a safe data URL.
 */
export function applyCompanyProfile(
  config: InvoiceTemplateConfig,
  profile: CompanyProfileLike
): InvoiceTemplateConfig {
  const [line1 = '', ...rest] = profile.address
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  return {
    ...config,
    company: {
      ...config.company,
      name: profile.name.trim(),
      tagline: '',
      addressLine1: line1,
      addressLine2: rest.join(', '),
      phone: profile.phone,
      email: profile.email,
      website: '',
      taxId: profile.npwp ? `${profile.npwp} (NPWP)` : '',
      logoUrl: isSafeImageDataUrl(profile.logoDataUrl) ? (profile.logoDataUrl ?? null) : null,
    },
  }
}
