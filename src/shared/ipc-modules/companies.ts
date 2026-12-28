/**
 * IPC channels: the companies of this install (plan multi-company, D8).
 * Merged into `ipcChannels` via `./index.ts`; the renderer calls them
 * through the typed `window.api.call(channel, request)`.
 *
 * Refusals: `COMPANY_NOT_FOUND` (not a member, no such company, or its
 * file is missing: one answer, so ids cannot be probed), the region codes
 * of `region:apply` for `companies:create`, and `USERS_NOT_FOUND`,
 * `USERS_LAST_ADMIN`, `USERS_LAST_COMPANY` for `companies:removeMember`.
 */
import { z } from 'zod'

const moduleError = z.object({ ok: z.literal(false), code: z.string(), message: z.string() })
const ok = <T extends z.ZodRawShape>(shape: T) =>
  z.discriminatedUnion('ok', [z.strictObject({ ok: z.literal(true), ...shape }), moduleError])

const companyName = z
  .string()
  .max(120)
  .refine((s) => s.trim().length > 0, { message: 'required' })

export const companyItemSchema = z.strictObject({
  id: z.number().int(),
  name: z.string(),
  /** The caller's role in this company. */
  role: z.enum(['admin', 'user']),
  isCurrent: z.boolean(),
  /** Empty while the company's file is unavailable. */
  country: z.string(),
  baseCurrency: z.string(),
  available: z.boolean(),
})
export type CompanyItem = z.infer<typeof companyItemSchema>

export const companiesChannels = {
  'companies:list': {
    channel: 'companies:list',
    description: 'Companies the signed-in user belongs to, with their role in each',
    requestSchema: z.strictObject({}),
    responseSchema: ok({ companies: z.array(companyItemSchema) }),
  },
  'companies:switch': {
    channel: 'companies:switch',
    description: "Move this window's session to another company the user belongs to",
    requestSchema: z.strictObject({ companyId: z.number().int().min(1) }),
    responseSchema: ok({ company: companyItemSchema }),
  },
  'companies:create': {
    channel: 'companies:create',
    description:
      'Create a company with its own file, region and starter accounts (admin of company 1)',
    requestSchema: z.strictObject({
      name: companyName,
      country: z.string().regex(/^[A-Z]{2}$/),
      baseCurrency: z.string().regex(/^[A-Z]{3}$/),
      timezone: z.string().min(1).max(64),
      fiscalYearStartMonth: z.number().int().min(1).max(12),
    }),
    responseSchema: ok({ company: companyItemSchema }),
  },
  'companies:rename': {
    channel: 'companies:rename',
    description: 'Rename the current company (admin)',
    requestSchema: z.strictObject({ name: companyName }),
    responseSchema: ok({ company: companyItemSchema }),
  },
  'companies:removeMember': {
    channel: 'companies:removeMember',
    description: 'Take a user out of the current company (admin)',
    requestSchema: z.strictObject({ userId: z.string().min(1).max(100) }),
    responseSchema: ok({}),
  },
} as const
