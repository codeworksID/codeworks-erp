/**
 * IPC channels: region, currencies, tax codes and updates (design D0,
 * D2-D5 and D11 of plan global-ready). Merged into `ipcChannels` via
 * `./index.ts`; the renderer calls them through the typed
 * `window.api.call(channel, request)` (no named preload methods).
 *
 * Every request schema is strict: an unknown key is a validation error,
 * not a silently dropped field.
 */
import { z } from 'zod'

const moduleError = z.object({ ok: z.literal(false), code: z.string(), message: z.string() })
const ok = <T extends z.ZodRawShape>(shape: T) =>
  z.discriminatedUnion('ok', [z.strictObject({ ok: z.literal(true), ...shape }), moduleError])
const okEmpty = z.discriminatedUnion('ok', [z.strictObject({ ok: z.literal(true) }), moduleError])

const emptyRequest = z.strictObject({})
const countryCode = z.string().regex(/^[A-Z]{2}$/)
const currencyCode = z.string().regex(/^[A-Z]{3}$/)
const accountCode = z.string().regex(/^\d{3,6}$/)
const taxCodeText = z.string().regex(/^[A-Z0-9_.-]{1,20}$/)
const nonNegativeDecimal = z.string().regex(/^\d{1,15}(\.\d{1,10})?$/)
const taxRate = nonNegativeDecimal.refine((value) => Number(value) <= 100, {
  message: 'must be at most 100',
})

/** The effective region and the labels its country preset gives. */
export const regionSchema = z.strictObject({
  country: z.string(),
  baseCurrency: z.string(),
  timezone: z.string(),
  fiscalYearStartMonth: z.number().int(),
  configured: z.boolean(),
  locked: z.boolean(),
  taxLabel: z.string(),
  taxIdLabel: z.string(),
})
export type RegionInfo = z.infer<typeof regionSchema>

export const currencySchema = z.strictObject({
  code: z.string(),
  name: z.string(),
  symbol: z.string(),
  decimalPlaces: z.number().int(),
  isActive: z.boolean(),
})
export type CurrencyInfo = z.infer<typeof currencySchema>

export const taxCodeSchema = z.strictObject({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  rate: z.string(),
  kind: z.enum(['sales', 'purchase', 'both']),
  isWithholding: z.boolean(),
  outputAccountCode: z.string().nullable(),
  inputAccountCode: z.string().nullable(),
  isActive: z.boolean(),
})
export type TaxCodeInfo = z.infer<typeof taxCodeSchema>

export const taxDefaultsSchema = z.strictObject({
  salesCodeId: z.string().nullable(),
  purchaseCodeId: z.string().nullable(),
})
export type TaxDefaultsInfo = z.infer<typeof taxDefaultsSchema>

export const taxPresetCodeSchema = z.strictObject({
  code: z.string(),
  name: z.string(),
  rate: z.string(),
  kind: z.enum(['sales', 'purchase', 'both']),
  isWithholding: z.boolean(),
  outputAccountCode: z.string().nullable(),
  inputAccountCode: z.string().nullable(),
})
export type TaxPresetCodeInfo = z.infer<typeof taxPresetCodeSchema>

export const taxPresetSchema = z.strictObject({
  country: z.string(),
  name: z.string(),
  taxLabel: z.string(),
  taxIdLabel: z.string(),
  ratesAsOf: z.string(),
  rounding: z.enum(['half_up', 'down']),
  defaultSales: z.string().nullable(),
  defaultPurchase: z.string().nullable(),
  codes: z.array(taxPresetCodeSchema),
})
export type TaxPresetInfo = z.infer<typeof taxPresetSchema>

export const updateStateSchema = z.enum([
  'disabled',
  'idle',
  'checking',
  'downloading',
  'ready',
  'error',
])
export type UpdateState = z.infer<typeof updateStateSchema>

export const updateStatusSchema = z.strictObject({
  state: updateStateSchema,
  version: z.string().nullable(),
})
export type UpdateStatusInfo = z.infer<typeof updateStatusSchema>

export const globalChannels = {
  'region:get': {
    channel: 'region:get',
    description: 'The effective region: country, base currency, time zone and fiscal year',
    requestSchema: emptyRequest,
    responseSchema: ok({ ...regionSchema.shape }),
  },
  'region:apply': {
    channel: 'region:apply',
    description: 'Apply the region, activate its base currency and seed its tax preset',
    requestSchema: z.strictObject({
      country: countryCode,
      baseCurrency: currencyCode,
      timezone: z.string().min(1).max(64),
      fiscalYearStartMonth: z.number().int().min(1).max(12),
    }),
    responseSchema: ok({ ...regionSchema.shape }),
  },
  'currencies:list': {
    channel: 'currencies:list',
    description: 'The currency catalogue, with the ones this company has active',
    requestSchema: z.strictObject({ includeInactive: z.boolean().optional() }),
    responseSchema: ok({ currencies: z.array(currencySchema) }),
  },
  'currencies:setActive': {
    channel: 'currencies:setActive',
    description: 'Turn a currency on or off (the base currency must stay on)',
    requestSchema: z.strictObject({ code: currencyCode, isActive: z.boolean() }),
    responseSchema: ok({ currency: currencySchema }),
  },
  'taxes:presets': {
    channel: 'taxes:presets',
    description: 'The built-in tax presets, one per supported country',
    requestSchema: emptyRequest,
    responseSchema: ok({ presets: z.array(taxPresetSchema) }),
  },
  'taxes:list': {
    channel: 'taxes:list',
    description: 'Tax codes with the default sales and purchase codes',
    requestSchema: z.strictObject({ includeInactive: z.boolean().optional() }),
    responseSchema: ok({
      taxCodes: z.array(taxCodeSchema),
      defaults: taxDefaultsSchema,
    }),
  },
  'taxes:save': {
    channel: 'taxes:save',
    description: 'Create or update a tax code',
    requestSchema: z.strictObject({
      id: z.string().min(1).optional(),
      code: taxCodeText,
      name: z.string().trim().min(1).max(80),
      rate: taxRate,
      kind: z.enum(['sales', 'purchase', 'both']),
      isWithholding: z.boolean(),
      outputAccountCode: accountCode.nullable(),
      inputAccountCode: accountCode.nullable(),
      isActive: z.boolean(),
    }),
    responseSchema: ok({ taxCode: taxCodeSchema }),
  },
  'taxes:setDefaults': {
    channel: 'taxes:setDefaults',
    description: 'Choose the default sales and purchase tax codes, or clear them',
    requestSchema: z.strictObject({
      salesCodeId: z.string().min(1).nullable(),
      purchaseCodeId: z.string().min(1).nullable(),
    }),
    responseSchema: ok({
      taxCodes: z.array(taxCodeSchema),
      defaults: taxDefaultsSchema,
    }),
  },
  'updates:getStatus': {
    channel: 'updates:getStatus',
    description: 'The updater state and the version it has downloaded',
    requestSchema: emptyRequest,
    responseSchema: ok({ ...updateStatusSchema.shape }),
  },
  'updates:install': {
    channel: 'updates:install',
    description: 'Install the downloaded update and restart',
    requestSchema: emptyRequest,
    responseSchema: okEmpty,
  },
} as const
