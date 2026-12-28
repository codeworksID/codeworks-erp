/**
 * IPC channels: bills of materials (`boms:`), work orders (`workOrders:`)
 * and the production plan (`production:`).
 * Merged into `ipcChannels` via `./index.ts`.
 */
import { z } from 'zod'
import { lotsSchema } from './stock'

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
const epoch = z.number().int().nonnegative()
const noteSchema = z.string().max(500).nullable().optional()
const lineNoteSchema = z.string().max(200).nullable().optional()

const bomLineInputSchema = z.object({
  componentItemId: id,
  qty: positiveDecimal(),
  note: lineNoteSchema,
})
const bomLinesInputSchema = z.array(bomLineInputSchema).min(1).max(200)

const bomBodyShape = {
  outputQty: positiveDecimal(),
  labourCost: nonNegativeDecimal(),
  overheadCost: nonNegativeDecimal(),
  isActive: z.boolean().optional(),
  note: noteSchema,
  lines: bomLinesInputSchema,
}

const lotQtySchema = z.object({ lotNo: z.string(), qty: z.string() })

const bomLineSchema = z.object({
  id: z.string(),
  componentItemId: z.string(),
  sku: z.string(),
  itemName: z.string(),
  uom: z.string(),
  qty: z.string(),
  note: z.string().nullable(),
  made: z.boolean(),
})
const bomSchema = z.object({
  id: z.string(),
  itemId: z.string(),
  sku: z.string(),
  itemName: z.string(),
  uom: z.string(),
  outputQty: z.string(),
  labourCost: z.string(),
  overheadCost: z.string(),
  isActive: z.boolean(),
  note: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  lines: z.array(bomLineSchema),
})
const bomSummarySchema = z.object({
  id: z.string(),
  itemId: z.string(),
  sku: z.string(),
  itemName: z.string(),
  uom: z.string(),
  outputQty: z.string(),
  labourCost: z.string(),
  overheadCost: z.string(),
  isActive: z.boolean(),
  lineCount: z.number(),
})

const explosionLineSchema = z.object({
  level: z.number(),
  itemId: z.string(),
  sku: z.string(),
  itemName: z.string(),
  uom: z.string(),
  qty: z.string(),
  made: z.boolean(),
  onHand: z.string(),
  unitCost: z.string(),
  cost: z.string(),
})
const explosionShape = {
  itemId: z.string(),
  sku: z.string(),
  itemName: z.string(),
  qty: z.string(),
  warehouseId: z.string(),
  lines: z.array(explosionLineSchema),
  materialCost: z.string(),
  labourCost: z.string(),
  overheadCost: z.string(),
  totalCost: z.string(),
  unitCost: z.string(),
}

const materialSchema = z.object({
  id: z.string(),
  itemId: z.string(),
  sku: z.string(),
  itemName: z.string(),
  uom: z.string(),
  requiredQty: z.string(),
  consumedQty: z.string().nullable(),
  scrapQty: z.string().nullable(),
  unitCost: z.string().nullable(),
  consumedCost: z.string().nullable(),
  scrapCost: z.string().nullable(),
  lots: z.array(lotQtySchema),
})
const workOrderSchema = z.object({
  id: z.string(),
  documentNumber: z.string(),
  status: z.enum(['draft', 'completed', 'void']),
  itemId: z.string(),
  sku: z.string(),
  itemName: z.string(),
  uom: z.string(),
  bomId: z.string(),
  warehouseId: z.string(),
  warehouseCode: z.string(),
  qty: z.string(),
  labourCostPerUnit: z.string(),
  overheadCostPerUnit: z.string(),
  issuedAtUtc: z.number(),
  dueAtUtc: z.number().nullable(),
  parentWorkOrderId: z.string().nullable(),
  note: z.string().nullable(),
  producedQty: z.string().nullable(),
  materialCost: z.string().nullable(),
  labourCost: z.string().nullable(),
  overheadCost: z.string().nullable(),
  scrapCost: z.string().nullable(),
  totalCost: z.string().nullable(),
  unitCost: z.string().nullable(),
  completedAtUtc: z.number().nullable(),
  voidedAtUtc: z.number().nullable(),
  createdByUserId: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  materials: z.array(materialSchema),
  childIds: z.array(z.string()),
  outputLots: z.array(lotQtySchema),
})
const woSummarySchema = z.object({
  id: z.string(),
  documentNumber: z.string(),
  status: z.enum(['draft', 'completed', 'void']),
  itemId: z.string(),
  sku: z.string(),
  itemName: z.string(),
  warehouseId: z.string(),
  warehouseCode: z.string(),
  qty: z.string(),
  producedQty: z.string().nullable(),
  issuedAtUtc: z.number(),
  dueAtUtc: z.number().nullable(),
  parentWorkOrderId: z.string().nullable(),
  completedAtUtc: z.number().nullable(),
})

const planMakeSchema = z.object({
  itemId: z.string(),
  sku: z.string(),
  itemName: z.string(),
  uom: z.string(),
  level: z.number(),
  onHand: z.string(),
  openWorkOrders: z.string(),
  reserved: z.string(),
  salesOrderDemand: z.string(),
  dependentDemand: z.string(),
  reorderLevel: z.string().nullable(),
  reorderQty: z.string().nullable(),
  suggestedQty: z.string(),
})
const planBuySchema = z.object({
  itemId: z.string(),
  sku: z.string(),
  itemName: z.string(),
  uom: z.string(),
  onHand: z.string(),
  onOrder: z.string(),
  reserved: z.string(),
  dependentDemand: z.string(),
  suggestedQty: z.string(),
  supplierId: z.string().nullable(),
  supplierName: z.string().nullable(),
})

export const manufacturingChannels = {
  'boms:list': {
    channel: 'boms:list',
    description: 'Bills of materials, optionally filtered by item or activity',
    requestSchema: z.object({
      itemId: id.optional(),
      includeInactive: z.boolean().optional(),
    }),
    responseSchema: ok({ boms: z.array(bomSummarySchema) }),
  },
  'boms:get': {
    channel: 'boms:get',
    description: 'One bill of materials with its lines',
    requestSchema: z.object({ id }),
    responseSchema: ok({ bom: bomSchema }),
  },
  'boms:create': {
    channel: 'boms:create',
    description: 'Create a bill of materials for a stock item',
    requestSchema: z.object({ itemId: id, ...bomBodyShape }),
    responseSchema: ok({ bom: bomSchema }),
  },
  'boms:update': {
    channel: 'boms:update',
    description: 'Replace a bill of materials and all its lines',
    requestSchema: z.object({ id, ...bomBodyShape }),
    responseSchema: ok({ bom: bomSchema }),
  },
  'boms:delete': {
    channel: 'boms:delete',
    description: 'Delete a bill of materials',
    requestSchema: z.object({ id }),
    responseSchema: okEmpty,
  },
  'boms:explode': {
    channel: 'boms:explode',
    description: 'Multi-level requirement and cost explosion for a quantity',
    requestSchema: z.object({
      itemId: id,
      qty: positiveDecimal(),
      warehouseId: id.optional(),
    }),
    responseSchema: ok(explosionShape),
  },
  'workOrders:list': {
    channel: 'workOrders:list',
    description: 'Work orders, optionally filtered by status, item or warehouse',
    requestSchema: z.object({
      status: z.enum(['draft', 'completed', 'void']).optional(),
      itemId: id.optional(),
      warehouseId: id.optional(),
    }),
    responseSchema: ok({ workOrders: z.array(woSummarySchema) }),
  },
  'workOrders:get': {
    channel: 'workOrders:get',
    description: 'One work order with its materials, child work orders and lots',
    requestSchema: z.object({ id }),
    responseSchema: ok({ workOrder: workOrderSchema }),
  },
  'workOrders:create': {
    channel: 'workOrders:create',
    description: 'Create a draft work order from the item active bill of materials',
    requestSchema: z.object({
      itemId: id,
      warehouseId: id,
      qty: positiveDecimal(),
      issuedAtUtc: epoch,
      dueAtUtc: epoch.nullable().optional(),
      note: noteSchema,
    }),
    responseSchema: ok({ workOrder: workOrderSchema }),
  },
  'workOrders:update': {
    channel: 'workOrders:update',
    description: 'Update a draft work order and optionally replace its materials',
    requestSchema: z.object({
      id,
      qty: positiveDecimal().optional(),
      warehouseId: id.optional(),
      issuedAtUtc: epoch.optional(),
      dueAtUtc: epoch.nullable().optional(),
      note: noteSchema,
      labourCostPerUnit: nonNegativeDecimal().optional(),
      overheadCostPerUnit: nonNegativeDecimal().optional(),
      materials: z
        .array(
          z.object({
            itemId: id,
            requiredQty: positiveDecimal(),
          })
        )
        .min(1)
        .max(200)
        .optional(),
    }),
    responseSchema: ok({ workOrder: workOrderSchema }),
  },
  'workOrders:delete': {
    channel: 'workOrders:delete',
    description: 'Delete a draft work order',
    requestSchema: z.object({ id }),
    responseSchema: okEmpty,
  },
  'workOrders:explode': {
    channel: 'workOrders:explode',
    description: 'Create child work orders for short sub-assembly requirements',
    requestSchema: z.object({ id }),
    responseSchema: ok({ workOrder: workOrderSchema, createdIds: z.array(z.string()) }),
  },
  'workOrders:complete': {
    channel: 'workOrders:complete',
    description: 'Complete a work order: backflush materials, receive output and post the journal',
    requestSchema: z.object({
      id,
      completedAtUtc: epoch,
      producedQty: positiveDecimal(),
      materials: z
        .array(
          z.object({
            id,
            consumedQty: nonNegativeDecimal(),
            scrapQty: nonNegativeDecimal(),
            lots: lotsSchema.optional(),
          })
        )
        .max(200)
        .optional(),
      outputLots: lotsSchema.optional(),
    }),
    responseSchema: ok({ workOrder: workOrderSchema }),
  },
  'workOrders:void': {
    channel: 'workOrders:void',
    description: 'Void a completed work order, reversing stock and the journal',
    requestSchema: z.object({ id }),
    responseSchema: ok({ workOrder: workOrderSchema }),
  },
  'production:plan': {
    channel: 'production:plan',
    description: 'What to make and what to buy for the selected warehouse',
    requestSchema: z.object({
      warehouseId: id.optional(),
      includeSalesOrders: z.boolean().optional(),
      includeReorder: z.boolean().optional(),
    }),
    responseSchema: ok({
      warehouseId: z.string(),
      workOrders: z.array(planMakeSchema),
      purchases: z.array(planBuySchema),
    }),
  },
  'production:createWorkOrders': {
    channel: 'production:createWorkOrders',
    description: 'Create draft work orders from production plan lines',
    requestSchema: z.object({
      warehouseId: id,
      issuedAtUtc: epoch,
      lines: z
        .array(
          z.object({
            itemId: id,
            qty: positiveDecimal(),
            dueAtUtc: epoch.nullable().optional(),
          })
        )
        .min(1)
        .max(200),
    }),
    responseSchema: ok({ workOrderIds: z.array(z.string()) }),
  },
} as const
