/**
 * Zod schema for the document/invoice template configuration persisted
 * in the `settings` table under `doc_template_config`.
 *
 * Shared by:
 *   - the renderer (validates config loaded from the DB / localStorage
 *     cache and before saving), and
 *   - main's settings allow-list (rejects malformed or oversized values
 *     written through `settings:set`).
 *
 * The config is interpolated into printable HTML, so every field that
 * reaches an attribute or CSS context is constrained here:
 *   - colors must be `#rrggbb`,
 *   - images must be base64 `data:image/(png|jpeg|webp)` URLs,
 *   - enums are closed sets, free text is length-bounded.
 * The HTML generator additionally escapes all text (defense in depth).
 */
import { z } from 'zod'
import { UI_LOCALES } from './locales'

export const DOC_TEMPLATE_SETTING_KEY = 'doc_template_config'

/** Hard cap for the serialized config (JSON chars). */
export const DOC_TEMPLATE_MAX_JSON_CHARS = 1_000_000
/** Cap for a single embedded image data URL (~300KB binary ≈ 400K base64 chars + header). */
export const DOC_TEMPLATE_MAX_IMAGE_CHARS = 420_000

export const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/
export const IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/

export function isSafeHexColor(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR_RE.test(value)
}

export function isSafeImageDataUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= DOC_TEMPLATE_MAX_IMAGE_CHARS &&
    IMAGE_DATA_URL_RE.test(value)
  )
}

const text = (max: number) => z.string().max(max)
const imageDataUrl = z
  .string()
  .max(DOC_TEMPLATE_MAX_IMAGE_CHARS)
  .regex(IMAGE_DATA_URL_RE, { message: 'image must be a base64 png/jpeg/webp data URL' })
  .nullable()

export const documentLayoutThemeSchema = z.enum([
  'modern',
  'corporate',
  'emerald',
  'amber',
  'classic',
])

export const companyBrandingSchema = z.object({
  name: text(200),
  tagline: text(300),
  addressLine1: text(300),
  addressLine2: text(300),
  phone: text(200),
  email: text(200),
  website: text(300),
  taxId: text(100),
  logoUrl: imageDataUrl,
})

export const stylingSchema = z.object({
  theme: documentLayoutThemeSchema,
  primaryColor: z.string().regex(HEX_COLOR_RE, { message: 'color must be #rrggbb' }),
  fontFamily: z.enum(['sans', 'serif', 'mono']),
  logoPosition: z.enum(['left', 'center', 'right']),
  logoSize: z.enum(['sm', 'md', 'lg']),
  showBorder: z.boolean(),
})

export const documentLabelsSchema = z.object({
  salesInvoiceTitle: text(120),
  salesQuoteTitle: text(120),
  salesOrderTitle: text(120),
  vendorBillTitle: text(120),
  purchaseOrderTitle: text(120),
  paymentReceiptTitle: text(120),
  invoiceNumberLabel: text(120),
  dateLabel: text(120),
  dueDateLabel: text(120),
  poNumberLabel: text(120),
  customerLabel: text(120),
  supplierLabel: text(120),
})

export const documentColumnsSchema = z.object({
  showItemCode: z.boolean(),
  showTaxColumn: z.boolean(),
  showUnitPrice: z.boolean(),
  showQuantity: z.boolean(),
  showItemNotes: z.boolean(),
})

export const bankPaymentSchema = z.object({
  enabled: z.boolean(),
  bankName: text(200),
  accountNumber: text(100),
  accountHolder: text(200),
  branch: text(200),
  paymentInstructions: text(2000),
})

export const signaturesSchema = z.object({
  enabled: z.boolean(),
  leftTitle: text(120),
  leftSignerName: text(200),
  leftSignerRole: text(200),
  rightTitle: text(120),
  rightSignerName: text(200),
  rightSignerRole: text(200),
  stampUrl: imageDataUrl,
})

export const termsAndFooterSchema = z.object({
  termsAndConditions: text(5000),
  footerNote: text(1000),
})

/** Movable body blocks of a printed document, in their default order. */
export const DOC_LAYOUT_SECTIONS = [
  'header',
  'parties',
  'items',
  'summary',
  'signatures',
  'footer',
] as const
export type DocLayoutSectionId = (typeof DOC_LAYOUT_SECTIONS)[number]
/** Blocks that can be hidden (the items table is always printed). */
export const DOC_HIDEABLE_SECTIONS = [
  'header',
  'parties',
  'summary',
  'signatures',
  'footer',
] as const
export const DOC_PAPER_SIZES = ['A4', 'Letter', 'Legal', 'A5'] as const
export const DOC_ORIENTATIONS = ['portrait', 'landscape'] as const
export const DOC_MARGINS = ['narrow', 'normal', 'wide'] as const
export const DOC_HEADER_TITLE_SIDES = ['right', 'left'] as const
export const DOC_PARTIES_SIDES = ['left', 'right'] as const
export const DOC_TOTALS_PLACEMENTS = ['right', 'left', 'below'] as const
export const DOC_LANGUAGES = ['app', ...UI_LOCALES] as const

const docSectionIdSchema = z.enum(DOC_LAYOUT_SECTIONS)

export const documentLayoutSchema = z.object({
  /** Every block exactly once, in print order. */
  sections: z
    .array(docSectionIdSchema)
    .length(DOC_LAYOUT_SECTIONS.length)
    .refine((list) => new Set(list).size === list.length, {
      message: 'sections must list every block exactly once',
    }),
  /** Hidden blocks (never `items`). */
  hidden: z
    .array(z.enum(DOC_HIDEABLE_SECTIONS))
    .max(DOC_HIDEABLE_SECTIONS.length)
    .refine((list) => new Set(list).size === list.length, {
      message: 'hidden must not repeat a block',
    }),
  /** Header: title/number/status block on the right (default) or left. */
  headerTitleSide: z.enum(DOC_HEADER_TITLE_SIDES),
  /** Parties grid: customer/supplier box on the left (default) or right. */
  partiesSide: z.enum(DOC_PARTIES_SIDES),
  /** Summary: totals card right (default), left, or full width below payment/terms. */
  totalsPlacement: z.enum(DOC_TOTALS_PLACEMENTS),
  paperSize: z.enum(DOC_PAPER_SIZES),
  orientation: z.enum(DOC_ORIENTATIONS),
  margins: z.enum(DOC_MARGINS),
})

export const documentLocalizationSchema = z.object({
  /** Document language: follow the app UI ('app') or a fixed language. */
  language: z.enum(DOC_LANGUAGES),
})

export type DocumentLayoutConfig = z.infer<typeof documentLayoutSchema>
export type DocumentLocalizationConfig = z.infer<typeof documentLocalizationSchema>
export type DocumentLanguageSetting = DocumentLocalizationConfig['language']

/** Defaults reproduce the original fixed layout (A4 portrait, normal margins). */
export const DEFAULT_DOCUMENT_LAYOUT: DocumentLayoutConfig = {
  sections: [...DOC_LAYOUT_SECTIONS],
  hidden: [],
  headerTitleSide: 'right',
  partiesSide: 'left',
  totalsPlacement: 'right',
  paperSize: 'A4',
  orientation: 'portrait',
  margins: 'normal',
}

export const DEFAULT_DOCUMENT_LOCALIZATION: DocumentLocalizationConfig = { language: 'app' }

export const invoiceTemplateConfigSchema = z.object({
  version: z.number().int().nonnegative(),
  company: companyBrandingSchema,
  styling: stylingSchema,
  labels: documentLabelsSchema,
  columns: documentColumnsSchema,
  payment: bankPaymentSchema,
  signatures: signaturesSchema,
  terms: termsAndFooterSchema,
  // Added later: configs saved before these sections existed still load.
  layout: documentLayoutSchema.default(() => ({
    ...DEFAULT_DOCUMENT_LAYOUT,
    sections: [...DEFAULT_DOCUMENT_LAYOUT.sections],
    hidden: [],
  })),
  localization: documentLocalizationSchema.default(() => ({ ...DEFAULT_DOCUMENT_LOCALIZATION })),
})

export type DocumentLayoutTheme = z.infer<typeof documentLayoutThemeSchema>
export type CompanyBrandingConfig = z.infer<typeof companyBrandingSchema>
export type StylingConfig = z.infer<typeof stylingSchema>
export type DocumentLabelsConfig = z.infer<typeof documentLabelsSchema>
export type DocumentColumnsConfig = z.infer<typeof documentColumnsSchema>
export type BankPaymentConfig = z.infer<typeof bankPaymentSchema>
export type SignaturesConfig = z.infer<typeof signaturesSchema>
export type TermsAndFooterConfig = z.infer<typeof termsAndFooterSchema>
export type InvoiceTemplateConfig = z.infer<typeof invoiceTemplateConfigSchema>

/**
 * Validator for the settings allow-list: returns an error message or
 * null when `value` is an acceptable serialized config.
 */
export function validateDocTemplateConfigJson(value: string): string | null {
  if (typeof value !== 'string') return 'value must be a string'
  if (value.length > DOC_TEMPLATE_MAX_JSON_CHARS) {
    return `doc_template_config exceeds ${DOC_TEMPLATE_MAX_JSON_CHARS} characters`
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return 'doc_template_config is not valid JSON'
  }
  const result = invoiceTemplateConfigSchema.safeParse(parsed)
  if (!result.success) {
    const first = result.error.issues[0]
    return `doc_template_config invalid at ${first?.path.join('.') || '(root)'}: ${first?.message ?? 'invalid'}`
  }
  return null
}
