/**
 * IPC channels: e-invoicing (`einvoice:`), plan e-invoicing D3/D4.
 * Merged into `ipcChannels` via `./index.ts`.
 */
import { z } from 'zod'
import { EAS_CODES, EINVOICE_FORMATS, ICD_CODES, isKnownCountry, VATEX_CODES } from '../einvoice'

const moduleError = z.object({ ok: z.literal(false), code: z.string(), message: z.string() })
const ok = <T extends z.ZodRawShape>(shape: T) =>
  z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }), moduleError])

const noCc = /^[^\p{Cc}]*$/u
const text = (max: number) => z.string().min(1).max(max).regex(noCc)
const id = z.string().min(1).max(100)
const format = z.enum(EINVOICE_FORMATS)
const eas = z.string().refine((v) => EAS_CODES.includes(v))
const endpointId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/)
const vatId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/)
const country = z
  .string()
  .regex(/^[A-Z]{2}$/)
  .refine((v) => isKnownCountry(v))
const category = z.enum(['S', 'Z', 'E', 'AE', 'K', 'G', 'O'])
const exemptionCode = z
  .string()
  .refine((v) => VATEX_CODES.includes(v) || v === 'ES33' || v === 'ESN33')
const icd = z.string().refine((v) => ICD_CODES.includes(v))
const paymentAccountId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ./-]{0,63}$/)
const paymentBic = z.string().regex(/^[A-Z0-9]{8}([A-Z0-9]{3})?$/)

const EXEMPTION_CATEGORIES = ['E', 'AE', 'K', 'G', 'O'] as const
const samePair = (scheme: string | null, value: string | null) =>
  (scheme === null) === (value === null)

const configTaxCategory = z.object({
  taxCodeId: id,
  category,
  exemptionReasonCode: exemptionCode.nullable(),
  exemptionReason: text(300).nullable(),
})

const configInput = z
  .object({
    endpointScheme: eas.nullable(),
    endpointId: endpointId.nullable(),
    vatId: vatId.nullable(),
    legalId: endpointId.nullable(),
    legalIdScheme: icd.nullable(),
    street: text(200).nullable(),
    city: text(100).nullable(),
    postalCode: text(20).nullable(),
    paymentAccountId: paymentAccountId.nullable(),
    paymentAccountName: text(140).nullable(),
    paymentBic: paymentBic.nullable(),
    defaultFormat: format,
    taxCategories: z.array(configTaxCategory).max(100),
  })
  .refine((v) => samePair(v.endpointScheme, v.endpointId), {
    message: 'endpoint_scheme_and_endpoint_id_must_be_set_together',
  })
  .refine(
    (v) =>
      v.taxCategories.every(
        (c) =>
          (c.exemptionReasonCode === null && c.exemptionReason === null) ||
          (EXEMPTION_CATEGORIES as readonly string[]).includes(c.category)
      ),
    { message: 'exemption_reason_not_allowed_for_category' }
  )
  .refine((v) => new Set(v.taxCategories.map((c) => c.taxCodeId)).size === v.taxCategories.length, {
    message: 'duplicate_tax_code_id',
  })

const partyInput = z
  .object({
    customerId: id,
    endpointScheme: eas.nullable(),
    endpointId: endpointId.nullable(),
    vatId: vatId.nullable(),
    legalId: endpointId.nullable(),
    legalIdScheme: icd.nullable(),
    countryCode: country.nullable(),
    street: text(200).nullable(),
    city: text(100).nullable(),
    postalCode: text(20).nullable(),
    buyerReference: text(200).nullable(),
  })
  .refine((v) => samePair(v.endpointScheme, v.endpointId), {
    message: 'endpoint_scheme_and_endpoint_id_must_be_set_together',
  })

const documentRequest = z.object({
  documentType: z.enum(['sales_invoice', 'sales_credit_note']),
  documentId: id,
  format: format.optional(),
  buyerReference: text(200).optional(),
  reason: text(500).optional(),
})

const taxCategorySchema = z.object({
  taxCodeId: z.string(),
  taxCode: z.string(),
  category,
  exemptionReasonCode: z.string().nullable(),
  exemptionReason: z.string().nullable(),
})

const einvoiceConfigSchema = z.object({
  endpointScheme: z.string().nullable(),
  endpointId: z.string().nullable(),
  vatId: z.string().nullable(),
  legalId: z.string().nullable(),
  legalIdScheme: z.string().nullable(),
  street: z.string().nullable(),
  city: z.string().nullable(),
  postalCode: z.string().nullable(),
  paymentAccountId: z.string().nullable(),
  paymentAccountName: z.string().nullable(),
  paymentBic: z.string().nullable(),
  defaultFormat: format,
  taxCategories: z.array(taxCategorySchema),
  updatedAt: z.number().nullable(),
})

const partySettingsSchema = z.object({
  customerId: z.string(),
  endpointScheme: z.string().nullable(),
  endpointId: z.string().nullable(),
  vatId: z.string().nullable(),
  legalId: z.string().nullable(),
  legalIdScheme: z.string().nullable(),
  countryCode: z.string().nullable(),
  street: z.string().nullable(),
  city: z.string().nullable(),
  postalCode: z.string().nullable(),
  buyerReference: z.string().nullable(),
  updatedAt: z.number().nullable(),
})

export const issueSchema = z.object({
  rule: z.string(),
  severity: z.enum(['error', 'warning']),
  field: z.string(),
  message: z.string(),
})

export const einvoiceChannels = {
  'einvoice:getConfig': {
    channel: 'einvoice:getConfig',
    description: 'Seller e-invoice identity, default format and tax-code categories',
    requestSchema: z.object({}),
    responseSchema: ok({ config: einvoiceConfigSchema }),
  },
  'einvoice:setConfig': {
    channel: 'einvoice:setConfig',
    description: 'Save the seller e-invoice identity, default format and tax-code categories',
    requestSchema: configInput,
    responseSchema: ok({ config: einvoiceConfigSchema }),
  },
  'einvoice:getPartySettings': {
    channel: 'einvoice:getPartySettings',
    description: 'Buyer e-invoice identity for a customer',
    requestSchema: z.object({ customerId: id }),
    responseSchema: ok({ settings: partySettingsSchema }),
  },
  'einvoice:setPartySettings': {
    channel: 'einvoice:setPartySettings',
    description: 'Save the buyer e-invoice identity for a customer',
    requestSchema: partyInput,
    responseSchema: ok({ settings: partySettingsSchema }),
  },
  'einvoice:validate': {
    channel: 'einvoice:validate',
    description: 'Check a sales invoice or credit note against the e-invoice rules',
    requestSchema: documentRequest,
    responseSchema: ok({
      format,
      valid: z.boolean(),
      issues: z.array(issueSchema),
    }),
  },
  'einvoice:export': {
    channel: 'einvoice:export',
    description: 'Write the e-invoice file of a sales invoice or credit note to the exports folder',
    requestSchema: documentRequest,
    responseSchema: z.discriminatedUnion('ok', [
      z.object({
        ok: z.literal(true),
        format,
        path: z.string(),
        warnings: z.array(issueSchema),
      }),
      moduleError.extend({ issues: z.array(issueSchema).optional() }),
    ]),
  },
} as const
