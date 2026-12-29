/**
 * IPC channels: stock tracking (`lots:`), landed costs (`landedCosts:`)
 * and reorder rules (`reorder:`).
 * Merged into `ipcChannels` via `./index.ts`.
 */
import { z } from 'zod'

const moduleError = z.object({ ok: z.literal(false), code: z.string(), message: z.string() })
const ok = <T extends z.ZodRawShape>(shape: T) =>
  z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }), moduleError])
const okEmpty = z.discriminatedUnion('ok', [z.object({ ok: z.literal(true) }), moduleError])

const DECIMAL_STRING_RE = /^-?\d{1,15}(\.\d{1,10})?$/
const decimalString = (sign: 'any' | 'nonNegative' | 'positive') =>
  z
    .string()
    .regex(DECIMAL_STRING_RE, { message: 'must be a finite decimal number' })
    .refine(
      (v) => {
        const negative = v.startsWith('-') && !/^-0+(\.0+)?$/.test(v)
        const zero = /^-?0+(\.0+)?$/.test(v)
        if (sign === 'nonNegative') return !negative
        if (sign === 'positive') return !negative && !zero
        return true
      },
      { message: sign === 'positive' ? 'must be greater than zero' : 'must not be negative' }
    )
const positiveDecimal = () => decimalString('positive')
const nonNegativeDecimal = () => decimalString('nonNegative')
const id = z.string().min(1)
const qty = positiveDecimal()
const date = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/)
const epoch = z.number().int().nonnegative()
const docType = z.enum([
  'goods_receipt',
  'vendor_bill',
  'sales_credit_note',
  'stock_adjustment',
  'delivery_order',
  'sales_invoice',
  'purchase_debit_note',
  'stock_transfer',
])

export const lotInputSchema = z.object({
  lotNo: z.string().regex(/^[A-Za-z0-9._/-]{1,60}$/),
  qty,
  expiryDate: date.nullable().optional(),
  mfgDate: date.nullable().optional(),
})
export const lotsSchema = z.array(lotInputSchema).max(500)

export const itemSettingsSchema = z.object({
  itemId: z.string(),
  tracking: z.enum(['none', 'batch', 'serial']),
  preferredSupplierId: z.string().nullable(),
  weightKg: z.string().nullable(),
})
export type ItemSettings = z.infer<typeof itemSettingsSchema>

export const lotRowSchema = z.object({
  id: z.string(),
  itemId: z.string(),
  sku: z.string(),
  itemName: z.string(),
  lotNo: z.string(),
  expiryDate: z.string().nullable(),
  mfgDate: z.string().nullable(),
  qty: z.string(),
  status: z.enum(['expired', 'expiring', 'ok']),
})
export type LotRow = z.infer<typeof lotRowSchema>

export const lotLevelSchema = z.object({
  warehouseId: z.string(),
  warehouseCode: z.string(),
  warehouseName: z.string(),
  qty: z.string(),
})
export type LotLevel = z.infer<typeof lotLevelSchema>

export const lotDetailSchema = lotRowSchema.extend({ levels: z.array(lotLevelSchema) })
export type LotDetail = z.infer<typeof lotDetailSchema>

export const traceRowSchema = z.object({
  tsUtc: z.number(),
  refType: z.string().nullable(),
  refId: z.string().nullable(),
  documentNumber: z.string().nullable(),
  partyType: z.enum(['customer', 'supplier']).nullable(),
  partyId: z.string().nullable(),
  partyName: z.string().nullable(),
  warehouseId: z.string(),
  warehouseCode: z.string(),
  qtyIn: z.string(),
  qtyOut: z.string(),
})
export type TraceRow = z.infer<typeof traceRowSchema>

export const docLotSchema = z.object({
  lineId: z.string(),
  lotNo: z.string(),
  qty: z.string(),
  expiryDate: z.string().nullable(),
  mfgDate: z.string().nullable(),
})
export type DocLot = z.infer<typeof docLotSchema>

export const landedCostChargeSchema = z.union([
  z.object({ vendorBillLineId: id }),
  z.object({
    description: z.string().min(1).max(200),
    amount: positiveDecimal(),
    accountCode: z.string().regex(/^\d{3,6}$/),
  }),
])

export const landedCostInputSchema = z.object({
  issuedAtUtc: epoch,
  method: z.enum(['qty', 'value', 'weight']),
  targetType: z.enum(['goods_receipt', 'vendor_bill']),
  targetId: id,
  charges: z.array(landedCostChargeSchema).min(1).max(50),
  note: z.string().max(500).nullable().optional(),
})
export type LandedCostInput = z.infer<typeof landedCostInputSchema>

export const landedCostChargeRowSchema = z.object({
  id: z.string(),
  vendorBillLineId: z.string().nullable(),
  description: z.string(),
  amount: z.string(),
  accountCode: z.string(),
})

export const landedCostLineSchema = z.object({
  id: z.string(),
  itemId: z.string(),
  sku: z.string(),
  itemName: z.string(),
  warehouseId: z.string(),
  qty: z.string(),
  lineValue: z.string(),
  weight: z.string(),
  allocated: z.string(),
  capitalized: z.string().nullable(),
  expensed: z.string().nullable(),
  avgBefore: z.string().nullable(),
  avgAfter: z.string().nullable(),
})

export const landedCostSchema = z.object({
  id: z.string(),
  status: z.enum(['draft', 'posted', 'void']),
  issuedAtUtc: z.number(),
  method: z.enum(['qty', 'value', 'weight']),
  targetType: z.enum(['goods_receipt', 'vendor_bill']),
  targetId: z.string(),
  targetNumber: z.string().nullable(),
  total: z.string(),
  note: z.string().nullable(),
  postedAtUtc: z.number().nullable(),
  voidedAtUtc: z.number().nullable(),
  createdByUserId: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  charges: z.array(landedCostChargeRowSchema),
  lines: z.array(landedCostLineSchema),
})
export type LandedCost = z.infer<typeof landedCostSchema>

export const reorderRuleSchema = z.object({
  itemId: z.string(),
  sku: z.string(),
  itemName: z.string(),
  warehouseId: z.string(),
  warehouseCode: z.string(),
  warehouseName: z.string(),
  reorderLevel: z.string(),
  reorderQty: z.string(),
})
export type ReorderRule = z.infer<typeof reorderRuleSchema>

export const reorderSuggestionSchema = z.object({
  itemId: z.string(),
  sku: z.string(),
  itemName: z.string(),
  uom: z.string(),
  warehouseId: z.string(),
  warehouseCode: z.string(),
  warehouseName: z.string(),
  onHand: z.string(),
  onOrder: z.string(),
  reorderLevel: z.string(),
  reorderQty: z.string(),
  suggestedQty: z.string(),
  supplierId: z.string().nullable(),
  supplierName: z.string().nullable(),
})
export type ReorderSuggestion = z.infer<typeof reorderSuggestionSchema>

export const stockChannels = {
  'lots:getItemSettings': {
    channel: 'lots:getItemSettings',
    description: 'Stock tracking settings for an item (defaults to untracked)',
    requestSchema: z.object({ itemId: id }),
    responseSchema: ok({ settings: itemSettingsSchema }),
  },
  'lots:setItemSettings': {
    channel: 'lots:setItemSettings',
    description: 'Set an item tracking mode, preferred supplier and weight',
    requestSchema: z.object({
      itemId: id,
      tracking: z.enum(['none', 'batch', 'serial']),
      preferredSupplierId: id.nullable(),
      weightKg: nonNegativeDecimal().nullable(),
    }),
    responseSchema: ok({ settings: itemSettingsSchema }),
  },
  'lots:list': {
    channel: 'lots:list',
    description: 'Lots with quantity, status and optional filters',
    requestSchema: z.object({
      itemId: id.optional(),
      warehouseId: id.optional(),
      expiringWithinDays: z.number().int().min(0).max(3650).optional(),
      includeEmpty: z.boolean().optional(),
    }),
    responseSchema: ok({ lots: z.array(lotRowSchema) }),
  },
  'lots:get': {
    channel: 'lots:get',
    description: 'One lot with its per-warehouse levels',
    requestSchema: z.object({ id }),
    responseSchema: ok({ lot: lotDetailSchema }),
  },
  'lots:suggest': {
    channel: 'lots:suggest',
    description: 'FEFO lot allocation suggestion for an outbound quantity',
    requestSchema: z.object({ itemId: id, warehouseId: id, qty }),
    responseSchema: ok({
      allocations: z.array(
        z.object({
          lotId: z.string(),
          lotNo: z.string(),
          expiryDate: z.string().nullable(),
          qty: z.string(),
        })
      ),
      shortQty: z.string(),
    }),
  },
  'lots:trace': {
    channel: 'lots:trace',
    description: 'One lot with its stock movement trace',
    requestSchema: z.object({ lotId: id }),
    responseSchema: ok({
      lot: lotDetailSchema,
      movements: z.array(traceRowSchema),
    }),
  },
  'lots:setDocumentLots': {
    channel: 'lots:setDocumentLots',
    description: 'Replace the stored lot allocations of a draft document',
    requestSchema: z.object({
      docType,
      docId: id,
      lines: z.array(z.object({ lineId: id, lots: lotsSchema })).max(500),
    }),
    responseSchema: ok({ lots: z.array(docLotSchema) }),
  },
  'lots:forDocument': {
    channel: 'lots:forDocument',
    description: 'Stored lot allocations of a document',
    requestSchema: z.object({ docType, docId: id }),
    responseSchema: ok({ lots: z.array(docLotSchema) }),
  },
  'landedCosts:list': {
    channel: 'landedCosts:list',
    description: 'Landed costs, newest first, optionally by status',
    requestSchema: z.object({ status: z.enum(['draft', 'posted', 'void']).optional() }),
    responseSchema: ok({ landedCosts: z.array(landedCostSchema) }),
  },
  'landedCosts:get': {
    channel: 'landedCosts:get',
    description: 'One landed cost with its charges and lines',
    requestSchema: z.object({ id }),
    responseSchema: ok({ landedCost: landedCostSchema }),
  },
  'landedCosts:create': {
    channel: 'landedCosts:create',
    description: 'Create a draft landed cost for a goods receipt or vendor bill',
    requestSchema: landedCostInputSchema,
    responseSchema: ok({ landedCost: landedCostSchema }),
  },
  'landedCosts:update': {
    channel: 'landedCosts:update',
    description: 'Update a draft landed cost',
    requestSchema: landedCostInputSchema.extend({ id }),
    responseSchema: ok({ landedCost: landedCostSchema }),
  },
  'landedCosts:delete': {
    channel: 'landedCosts:delete',
    description: 'Delete a draft landed cost',
    requestSchema: z.object({ id }),
    responseSchema: okEmpty,
  },
  'landedCosts:post': {
    channel: 'landedCosts:post',
    description: 'Post a draft landed cost into average costs and the ledger',
    requestSchema: z.object({ id }),
    responseSchema: ok({ landedCost: landedCostSchema }),
  },
  'landedCosts:void': {
    channel: 'landedCosts:void',
    description: 'Void a posted landed cost and reverse its journal',
    requestSchema: z.object({ id }),
    responseSchema: ok({ landedCost: landedCostSchema }),
  },
  'reorder:listRules': {
    channel: 'reorder:listRules',
    description: 'Reorder rules, optionally filtered by item or warehouse',
    requestSchema: z.object({ itemId: id.optional(), warehouseId: id.optional() }),
    responseSchema: ok({ rules: z.array(reorderRuleSchema) }),
  },
  'reorder:saveRule': {
    channel: 'reorder:saveRule',
    description: 'Upsert a reorder rule for an item in a warehouse',
    requestSchema: z.object({
      itemId: id,
      warehouseId: id,
      reorderLevel: nonNegativeDecimal(),
      reorderQty: positiveDecimal(),
    }),
    responseSchema: ok({ rule: reorderRuleSchema }),
  },
  'reorder:deleteRule': {
    channel: 'reorder:deleteRule',
    description: 'Delete a reorder rule',
    requestSchema: z.object({ itemId: id, warehouseId: id }),
    responseSchema: okEmpty,
  },
  'reorder:suggestions': {
    channel: 'reorder:suggestions',
    description: 'Items at or below their reorder level with suggested quantities',
    requestSchema: z.object({ warehouseId: id.optional() }),
    responseSchema: ok({ suggestions: z.array(reorderSuggestionSchema) }),
  },
  'reorder:createPurchaseOrders': {
    channel: 'reorder:createPurchaseOrders',
    description: 'Create draft purchase orders from reorder suggestion lines',
    requestSchema: z.object({
      lines: z
        .array(
          z.object({
            itemId: id,
            warehouseId: id,
            qty,
            supplierId: id,
          })
        )
        .min(1)
        .max(300),
    }),
    responseSchema: ok({ purchaseOrderIds: z.array(z.string()) }),
  },
} as const
