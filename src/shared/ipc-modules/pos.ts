/**
 * IPC channels: Retail POS (`pos:`).
 * Merged into `ipcChannels` via `./index.ts`.
 */
import { z } from 'zod'
import { lotsSchema } from './stock'

const moduleError = z.object({ ok: z.literal(false), code: z.string(), message: z.string() })
const ok = <T extends z.ZodRawShape>(shape: T) =>
  z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }), moduleError])
const decimal = z.string().regex(/^\d+(\.\d+)?$/)
const accountCode = z.string().regex(/^\d{3,6}$/)
const taxRateDecimal = decimal.refine((value) => Number(value) <= 100, {
  message: 'must be a percentage from 0 to 100',
})

export const posShiftSchema = z.object({
  id: z.string(),
  number: z.string(),
  cashierUserId: z.string().nullable(),
  cashAccountCode: z.string(),
  openedAt: z.number().int(),
  openingCash: z.string(),
  closedAt: z.number().int().nullable(),
  expectedCash: z.string(),
  countedCash: z.string().nullable(),
  difference: z.string().nullable(),
  salesCount: z.number().int(),
  salesTotal: z.string(),
  cashSales: z.string(),
  otherSales: z.string(),
})
export type PosShiftInfo = z.infer<typeof posShiftSchema>

export const posItemSchema = z.object({
  id: z.string(),
  sku: z.string(),
  barcode: z.string().nullable(),
  name: z.string(),
  uom: z.string(),
  sellPrice: z.string(),
  itemType: z.enum(['stock', 'service']),
  onHand: z.string().nullable(),
})
export type PosItemInfo = z.infer<typeof posItemSchema>

export const posSaleSchema = z.object({
  id: z.string(),
  invoiceId: z.string(),
  documentNumber: z.string().nullable(),
  total: z.string(),
  cashPaid: z.string(),
  otherPaid: z.string(),
  otherMethod: z.string().nullable(),
  change: z.string(),
  createdAt: z.number().int(),
})

export const posDeviceSchema = z.object({
  id: z.string(),
  connection: z.enum(['usb', 'bluetooth']),
  name: z.string().nullable(),
  likelyScanner: z.boolean(),
})
export type PosDeviceInfo = z.infer<typeof posDeviceSchema>

export const posChannels = {
  'pos:scannerStatus': {
    channel: 'pos:scannerStatus',
    description: 'Keyboard-type devices plugged into this computer, to find the scanner',
    requestSchema: z.object({}),
    responseSchema: ok({ supported: z.boolean(), devices: z.array(posDeviceSchema) }),
  },
  'pos:findItems': {
    channel: 'pos:findItems',
    description: 'Find sellable items by barcode / SKU (exact) or name',
    requestSchema: z.object({
      query: z.string().max(100),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    responseSchema: ok({ items: z.array(posItemSchema) }),
  },
  'pos:currentShift': {
    channel: 'pos:currentShift',
    description: 'The open till shift, or null',
    requestSchema: z.object({}),
    responseSchema: ok({ shift: posShiftSchema.nullable() }),
  },
  'pos:listShifts': {
    channel: 'pos:listShifts',
    description: 'Recent till shifts (newest first)',
    requestSchema: z.object({ limit: z.number().int().min(1).max(500).optional() }),
    responseSchema: ok({ shifts: z.array(posShiftSchema) }),
  },
  'pos:openShift': {
    channel: 'pos:openShift',
    description: 'Open a till shift with the float in the drawer',
    requestSchema: z.object({ openingCash: decimal, cashAccountCode: accountCode.optional() }),
    responseSchema: ok({ shift: posShiftSchema }),
  },
  'pos:closeShift': {
    channel: 'pos:closeShift',
    description: 'Close the open shift with the counted cash (posts any over / short)',
    requestSchema: z.object({ countedCash: decimal, notes: z.string().max(300).optional() }),
    responseSchema: ok({ shift: posShiftSchema }),
  },
  'pos:sell': {
    channel: 'pos:sell',
    description: 'Ring up a sale: invoice, post and pay in one step',
    requestSchema: z.object({
      lines: z
        .array(
          z.object({
            itemId: z.string().min(1),
            qty: decimal,
            unitPrice: decimal,
            lots: lotsSchema.optional(),
          })
        )
        .min(1)
        .max(300),
      taxRate: taxRateDecimal,
      taxCodeId: z.string().min(1).optional(),
      customerId: z.string().min(1).optional(),
      other: z
        .object({
          method: z.enum(['card', 'qris', 'transfer']),
          amount: decimal,
          accountCode: accountCode.optional(),
        })
        .optional(),
      cashTendered: decimal,
    }),
    responseSchema: ok({
      saleId: z.string(),
      invoiceId: z.string(),
      documentNumber: z.string().nullable(),
      total: z.string(),
      cashPaid: z.string(),
      otherPaid: z.string(),
      change: z.string(),
    }),
  },
  'pos:listShiftSales': {
    channel: 'pos:listShiftSales',
    description: 'Sales rung up in a shift',
    requestSchema: z.object({ shiftId: z.string().min(1) }),
    responseSchema: ok({ sales: z.array(posSaleSchema) }),
  },
} as const
