/**
 * IPC channels: fixed assets (`assets:`).
 * Merged into `ipcChannels` via `./index.ts`.
 */
import { z } from 'zod'

const moduleError = z.object({ ok: z.literal(false), code: z.string(), message: z.string() })
const ok = <T extends z.ZodRawShape>(shape: T) =>
  z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }), moduleError])
const decimal = z.string().regex(/^\d+(\.\d+)?$/)
const epoch = z.number().int().nonnegative()

export const fixedAssetSchema = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  category: z.string().nullable(),
  acquiredAt: z.number().int(),
  cost: z.string(),
  salvageValue: z.string(),
  usefulLifeMonths: z.number().int(),
  status: z.enum(['active', 'disposed']),
  disposedAt: z.number().int().nullable(),
  disposalProceeds: z.string().nullable(),
  notes: z.string().nullable(),
  accumulated: z.string(),
  bookValue: z.string(),
  depreciatedThrough: z.string().nullable(),
  monthlyAmount: z.string(),
})
export type FixedAssetInfo = z.infer<typeof fixedAssetSchema>

export const depreciationRowSchema = z.object({
  period: z.string(),
  amount: z.string(),
  journalEntryId: z.string(),
})
export type DepreciationRowInfo = z.infer<typeof depreciationRowSchema>

export const assetsChannels = {
  'assets:list': {
    channel: 'assets:list',
    description: 'Fixed asset register with accumulated depreciation and book value',
    requestSchema: z.object({}),
    responseSchema: ok({ assets: z.array(fixedAssetSchema) }),
  },
  'assets:get': {
    channel: 'assets:get',
    description: 'One fixed asset with its posted depreciation schedule',
    requestSchema: z.object({ id: z.string().min(1) }),
    responseSchema: ok({
      asset: fixedAssetSchema.extend({ schedule: z.array(depreciationRowSchema) }),
    }),
  },
  'assets:create': {
    channel: 'assets:create',
    description: 'Register a fixed asset (optionally booking the purchase)',
    requestSchema: z.object({
      name: z.string().min(1).max(160),
      category: z.string().max(80).nullable().optional(),
      acquiredAt: epoch,
      cost: decimal,
      salvageValue: decimal.optional(),
      usefulLifeMonths: z.number().int().min(1).max(600),
      fundingAccountCode: z
        .string()
        .regex(/^\d{3,6}$/)
        .nullable()
        .optional(),
      notes: z.string().max(500).nullable().optional(),
    }),
    responseSchema: ok({ asset: fixedAssetSchema }),
  },
  'assets:update': {
    channel: 'assets:update',
    description: 'Rename / recategorise / annotate a fixed asset',
    requestSchema: z.object({
      id: z.string().min(1),
      name: z.string().min(1).max(160).optional(),
      category: z.string().max(80).nullable().optional(),
      notes: z.string().max(500).nullable().optional(),
    }),
    responseSchema: ok({ asset: fixedAssetSchema }),
  },
  'assets:runDepreciation': {
    channel: 'assets:runDepreciation',
    description: 'Post missing monthly depreciation for every active asset up to a month',
    requestSchema: z.object({ through: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }),
    responseSchema: ok({ posted: z.number().int(), assets: z.number().int() }),
  },
  'assets:dispose': {
    channel: 'assets:dispose',
    description: 'Sell or scrap a fixed asset (posts the gain or loss)',
    requestSchema: z.object({
      id: z.string().min(1),
      disposedAt: epoch,
      proceeds: decimal,
      cashAccountCode: z
        .string()
        .regex(/^\d{3,6}$/)
        .nullable()
        .optional(),
    }),
    responseSchema: ok({ asset: fixedAssetSchema }),
  },
} as const
