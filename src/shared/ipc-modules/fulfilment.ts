/**
 * IPC channels: surat jalan (`delivery:`) and penerimaan barang
 * (`receipts:`). Merged into `ipcChannels` via
 * `./index.ts`.
 */
import { z } from 'zod'

const moduleError = z.object({ ok: z.literal(false), code: z.string(), message: z.string() })
const ok = <T extends z.ZodRawShape>(shape: T) =>
  z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }), moduleError])
const okEmpty = z.discriminatedUnion('ok', [z.object({ ok: z.literal(true) }), moduleError])
const qty = z.string().regex(/^\d+(\.\d+)?$/)
const epoch = z.number().int().nonnegative()
const id = z.string().min(1)
const text = (max: number) => z.string().max(max).nullable().optional()

export const fulfilmentLineSchema = z.object({
  id: z.string(),
  itemId: z.string(),
  sku: z.string(),
  name: z.string(),
  uom: z.string(),
  qty: z.string(),
  unitCost: z.string(),
  orderLineId: z.string().nullable(),
})
export type FulfilmentLineInfo = z.infer<typeof fulfilmentLineSchema>

export const deliveryStatusSchema = z.enum(['draft', 'shipped', 'invoiced', 'void'])
export const receiptStatusSchema = z.enum(['draft', 'received', 'billed', 'void'])

export const deliverySchema = z.object({
  id: z.string(),
  documentNumber: z.string().nullable(),
  customerId: z.string(),
  customerName: z.string(),
  customerAddress: z.string().nullable(),
  salesOrderId: z.string().nullable(),
  salesOrderNumber: z.string().nullable(),
  warehouseId: z.string(),
  warehouseName: z.string().nullable(),
  status: deliveryStatusSchema,
  issuedAtUtc: z.number(),
  shipTo: z.string().nullable(),
  driver: z.string().nullable(),
  vehicle: z.string().nullable(),
  note: z.string().nullable(),
  invoiceId: z.string().nullable(),
  invoiceNumber: z.string().nullable(),
  totalQty: z.string(),
  lines: z.array(fulfilmentLineSchema),
})
export type DeliveryInfo = z.infer<typeof deliverySchema>

export const receiptSchema = z.object({
  id: z.string(),
  documentNumber: z.string().nullable(),
  supplierId: z.string(),
  supplierName: z.string(),
  purchaseOrderId: z.string(),
  purchaseOrderNumber: z.string().nullable(),
  warehouseId: z.string(),
  warehouseName: z.string().nullable(),
  status: receiptStatusSchema,
  issuedAtUtc: z.number(),
  supplierRef: z.string().nullable(),
  note: z.string().nullable(),
  billId: z.string().nullable(),
  billNumber: z.string().nullable(),
  totalQty: z.string(),
  value: z.string(),
  lines: z.array(fulfilmentLineSchema),
})
export type ReceiptInfo = z.infer<typeof receiptSchema>

export const openOrderLineSchema = z.object({
  orderLineId: z.string(),
  itemId: z.string(),
  sku: z.string(),
  name: z.string(),
  uom: z.string(),
  ordered: z.string(),
  done: z.string(),
  remaining: z.string(),
})
export type OpenOrderLineInfo = z.infer<typeof openOrderLineSchema>

export const fulfilmentChannels = {
  'delivery:list': {
    channel: 'delivery:list',
    description: 'Surat jalan, newest first',
    requestSchema: z.object({
      status: deliveryStatusSchema.optional(),
      salesOrderId: z.string().optional(),
    }),
    responseSchema: ok({ deliveries: z.array(deliverySchema) }),
  },
  'delivery:get': {
    channel: 'delivery:get',
    description: 'One surat jalan with its lines',
    requestSchema: z.object({ id }),
    responseSchema: ok({ delivery: deliverySchema }),
  },
  'delivery:openLines': {
    channel: 'delivery:openLines',
    description: 'What is left to ship on a confirmed sales order',
    requestSchema: z.object({ salesOrderId: id }),
    responseSchema: ok({ lines: z.array(openOrderLineSchema) }),
  },
  'delivery:create': {
    channel: 'delivery:create',
    description: 'Create a draft surat jalan (from an order or for a customer)',
    requestSchema: z.object({
      customerId: id,
      salesOrderId: z.string().nullable().optional(),
      warehouseId: z.string().nullable().optional(),
      issuedAtUtc: epoch,
      shipTo: text(500),
      driver: text(120),
      vehicle: text(60),
      note: text(500),
      lines: z
        .array(z.object({ itemId: id, qty, orderLineId: z.string().nullable().optional() }))
        .min(1)
        .max(500),
    }),
    responseSchema: ok({ delivery: deliverySchema }),
  },
  'delivery:delete': {
    channel: 'delivery:delete',
    description: 'Delete a draft surat jalan',
    requestSchema: z.object({ id }),
    responseSchema: okEmpty,
  },
  'delivery:ship': {
    channel: 'delivery:ship',
    description: 'Ship: the goods leave stock',
    requestSchema: z.object({ id }),
    responseSchema: ok({ delivery: deliverySchema }),
  },
  'delivery:void': {
    channel: 'delivery:void',
    description: 'Cancel a shipped surat jalan: the goods go back into stock',
    requestSchema: z.object({ id }),
    responseSchema: ok({ delivery: deliverySchema }),
  },
  'delivery:invoice': {
    channel: 'delivery:invoice',
    description: 'Make a draft invoice of a shipped surat jalan',
    requestSchema: z.object({ id, issuedAtUtc: epoch.optional() }),
    responseSchema: ok({ invoiceId: z.string() }),
  },
  'receipts:list': {
    channel: 'receipts:list',
    description: 'Goods receipts, newest first',
    requestSchema: z.object({
      status: receiptStatusSchema.optional(),
      purchaseOrderId: z.string().optional(),
    }),
    responseSchema: ok({ receipts: z.array(receiptSchema) }),
  },
  'receipts:get': {
    channel: 'receipts:get',
    description: 'One goods receipt with its lines',
    requestSchema: z.object({ id }),
    responseSchema: ok({ receipt: receiptSchema }),
  },
  'receipts:openLines': {
    channel: 'receipts:openLines',
    description: 'What is left to receive on a purchase order',
    requestSchema: z.object({ purchaseOrderId: id }),
    responseSchema: ok({ lines: z.array(openOrderLineSchema) }),
  },
  'receipts:create': {
    channel: 'receipts:create',
    description: 'Create a draft goods receipt for a purchase order',
    requestSchema: z.object({
      purchaseOrderId: id,
      warehouseId: z.string().nullable().optional(),
      issuedAtUtc: epoch,
      supplierRef: text(80),
      note: text(500),
      lines: z
        .array(z.object({ orderLineId: id, qty }))
        .min(1)
        .max(500),
    }),
    responseSchema: ok({ receipt: receiptSchema }),
  },
  'receipts:delete': {
    channel: 'receipts:delete',
    description: 'Delete a draft goods receipt',
    requestSchema: z.object({ id }),
    responseSchema: okEmpty,
  },
  'receipts:receive': {
    channel: 'receipts:receive',
    description: 'Receive: the goods go into stock',
    requestSchema: z.object({ id }),
    responseSchema: ok({ receipt: receiptSchema }),
  },
  'receipts:void': {
    channel: 'receipts:void',
    description: 'Cancel a received goods receipt: the goods leave stock',
    requestSchema: z.object({ id }),
    responseSchema: ok({ receipt: receiptSchema }),
  },
  'receipts:bill': {
    channel: 'receipts:bill',
    description: 'Make a draft bill of a received goods receipt',
    requestSchema: z.object({ id, issuedAtUtc: epoch.optional() }),
    responseSchema: ok({ billId: z.string() }),
  },
} as const
