/**
 * Company profile contract (settings key `company.profile`), shared by
 * main (validation on `company:update`) and the IPC schema registry.
 */
import { z } from 'zod'
import { DOC_TEMPLATE_MAX_IMAGE_CHARS, IMAGE_DATA_URL_RE } from './documentTemplateSchema'

/**
 * Indonesian NPWP: digits with the usual `.` / `-` separators (15 or 16
 * digits). Enforced only while the effective country is ID.
 */
const npwpSchema = z.union([
  z.literal(''),
  z
    .string()
    .max(30)
    .regex(/^[0-9.\- ]+$/, { message: 'npwp may contain digits, dots and dashes only' })
    .refine((v) => [15, 16].includes(v.replace(/\D/g, '').length), {
      message: 'npwp must have 15 or 16 digits',
    }),
])

/**
 * NITKU branch suffix for e-Faktur (the 6 digits after the NPWP):
 * '000000' = head office. Blank / omitted ⇒ head office. Enforced only while
 * the effective country is ID.
 */
const nitkuSchema = z
  .union([z.literal(''), z.string().regex(/^\d{6}$/, { message: 'nitku must be 6 digits' })])
  .optional()

export const companyProfileSchema = z.object({
  name: z.string().trim().max(200),
  address: z.string().max(1000),
  phone: z.string().max(60),
  email: z.union([z.literal(''), z.string().trim().email().max(200)]),
  /**
   * Generic tax ID for a company outside Indonesia: any printable text, at
   * most 40 characters after trimming. Ignored and not stored while the
   * effective country is ID, where NPWP / NITKU apply.
   */
  taxId: z
    .string()
    .trim()
    .max(40)
    .refine((v) => !/\p{Cc}/u.test(v), {
      message: 'taxId must contain printable characters only',
    })
    .optional(),
  /**
   * At the IPC boundary NPWP / NITKU are plain strings; the company service
   * enforces the Indonesian format only while the country is ID (design D6).
   */
  npwp: z.string().max(30),
  nitku: z.string().max(30).optional(),
  logoDataUrl: z
    .string()
    .max(DOC_TEMPLATE_MAX_IMAGE_CHARS, { message: 'logo must be at most ~300 KB' })
    .regex(IMAGE_DATA_URL_RE, { message: 'logo must be a base64 png/jpeg/webp data URL' })
    .nullable()
    .optional(),
})
export type CompanyProfile = z.infer<typeof companyProfileSchema>

/**
 * `companyProfileSchema` plus the NPWP / NITKU format rules that apply only
 * while the effective country is ID (design D6).
 */
export const companyProfileIdSchema = companyProfileSchema.extend({
  npwp: npwpSchema,
  nitku: nitkuSchema,
})
