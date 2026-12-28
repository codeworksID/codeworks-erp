/**
 * IPC channels: price lists (`pricing:`), sales commission
 * (`commission:`), budgets (`budget:`) and purchase requests
 * (`purchaseRequests:`). Merged into `ipcChannels` via `./index.ts`.
 */
import { z } from 'zod'

const moduleError = z.object({ ok: z.literal(false), code: z.string(), message: z.string() })
const ok = <T extends z.ZodRawShape>(shape: T) =>
  z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }), moduleError])
const okEmpty = z.discriminatedUnion('ok', [z.object({ ok: z.literal(true) }), moduleError])
const amount = z.string().regex(/^\d+(\.\d+)?$/)
const signed = z.string().regex(/^-?\d+(\.\d+)?$/)
const epoch = z.number().int().nonnegative()
const id = z.string().min(1)

// ── Price lists ───────────────────────────────────────────────────────────

export const priceListSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  note: z.string().nullable(),
  isActive: z.boolean(),
  itemCount: z.number(),
  customerCount: z.number(),
})
export type PriceListSummaryInfo = z.infer<typeof priceListSummarySchema>

export const priceListDetailSchema = priceListSummarySchema.extend({
  items: z.array(
    z.object({
      itemId: z.string(),
      sku: z.string(),
      name: z.string(),
      uom: z.string(),
      sellPrice: z.string(),
      minQty: z.string(),
      price: z.string(),
    })
  ),
  customers: z.array(z.object({ id: z.string(), code: z.string().nullable(), name: z.string() })),
})
export type PriceListDetailInfo = z.infer<typeof priceListDetailSchema>

// ── Commission ────────────────────────────────────────────────────────────

export const salespersonSchema = z.object({
  id: z.string(),
  name: z.string(),
  phone: z.string().nullable(),
  commissionRate: z.string(),
  isActive: z.boolean(),
  customerCount: z.number(),
  customerIds: z.array(z.string()),
})
export type SalespersonInfo = z.infer<typeof salespersonSchema>

export const commissionBasisSchema = z.enum(['posted', 'paid'])

export const commissionReportSchema = z.object({
  from: z.number(),
  to: z.number(),
  basis: commissionBasisSchema,
  rows: z.array(
    z.object({
      salespersonId: z.string(),
      name: z.string(),
      rate: z.string(),
      invoiceCount: z.number(),
      sales: z.string(),
      earned: z.string(),
      paid: z.string(),
      due: z.string(),
    })
  ),
  invoices: z.array(
    z.object({
      invoiceId: z.string(),
      documentNumber: z.string().nullable(),
      issuedAtUtc: z.number(),
      customerName: z.string(),
      status: z.string(),
      salespersonId: z.string().nullable(),
      base: z.string(),
      commission: z.string(),
    })
  ),
  payouts: z.array(
    z.object({
      id: z.string(),
      salespersonId: z.string(),
      salespersonName: z.string(),
      paidAtUtc: z.number(),
      amount: z.string(),
      cashAccountCode: z.string(),
      note: z.string().nullable(),
      voided: z.boolean(),
    })
  ),
})
export type CommissionReportInfo = z.infer<typeof commissionReportSchema>

// ── Budgets ───────────────────────────────────────────────────────────────

export const budgetSummarySchema = z.object({
  id: z.string(),
  year: z.number(),
  name: z.string(),
  income: z.string(),
  expense: z.string(),
})
export type BudgetSummaryInfo = z.infer<typeof budgetSummarySchema>

export const budgetDetailSchema = budgetSummarySchema.extend({
  accounts: z.array(
    z.object({
      accountId: z.string(),
      code: z.string(),
      name: z.string(),
      type: z.enum(['revenue', 'expense']),
      months: z.array(z.string()),
    })
  ),
})
export type BudgetDetailInfo = z.infer<typeof budgetDetailSchema>

const ytd = z.object({ budgetYtd: z.string(), actualYtd: z.string() })
export const budgetVsActualSchema = z.object({
  budgetId: z.string(),
  year: z.number(),
  month: z.number(),
  rows: z.array(
    z.object({
      accountId: z.string(),
      code: z.string(),
      name: z.string(),
      type: z.enum(['revenue', 'expense']),
      budgetMonth: z.string(),
      actualMonth: z.string(),
      budgetYtd: z.string(),
      actualYtd: z.string(),
      varianceYtd: z.string(),
      usedPct: z.string().nullable(),
    })
  ),
  totals: z.object({ income: ytd, expense: ytd, profit: ytd }),
})
export type BudgetVsActualInfo = z.infer<typeof budgetVsActualSchema>

// ── Purchase requests ─────────────────────────────────────────────────────

export const purchaseRequestStatusSchema = z.enum([
  'draft',
  'submitted',
  'approved',
  'rejected',
  'ordered',
  'cancelled',
])
export type PurchaseRequestStatusInfo = z.infer<typeof purchaseRequestStatusSchema>

export const purchaseRequestSchema = z.object({
  id: z.string(),
  documentNumber: z.string().nullable(),
  status: purchaseRequestStatusSchema,
  requestedByUserId: z.string().nullable(),
  requestedByName: z.string().nullable(),
  createdAtUtc: z.number(),
  neededByUtc: z.number().nullable(),
  note: z.string().nullable(),
  estimatedTotal: z.string(),
  decidedByName: z.string().nullable(),
  decidedAtUtc: z.number().nullable(),
  decisionNote: z.string().nullable(),
  purchaseOrderId: z.string().nullable(),
  purchaseOrderNumber: z.string().nullable(),
  lines: z.array(
    z.object({
      id: z.string(),
      itemId: z.string(),
      sku: z.string(),
      name: z.string(),
      uom: z.string(),
      qty: z.string(),
      estUnitCost: z.string(),
      note: z.string().nullable(),
    })
  ),
})
export type PurchaseRequestInfo = z.infer<typeof purchaseRequestSchema>

const requestLines = z
  .array(
    z.object({
      itemId: id,
      qty: amount,
      estUnitCost: amount.optional(),
      note: z.string().max(200).nullable().optional(),
    })
  )
  .min(1)
  .max(200)

export const pricingChannels = {
  'pricing:listLists': {
    channel: 'pricing:listLists',
    description: 'Price lists',
    requestSchema: z.object({}),
    responseSchema: ok({ lists: z.array(priceListSummarySchema) }),
  },
  'pricing:getList': {
    channel: 'pricing:getList',
    description: 'A price list with its prices and customers',
    requestSchema: z.object({ id }),
    responseSchema: ok({ list: priceListDetailSchema }),
  },
  'pricing:saveList': {
    channel: 'pricing:saveList',
    description: 'Create or rename a price list',
    requestSchema: z.object({
      id: z.string().optional(),
      name: z.string().min(1).max(80),
      note: z.string().max(300).nullable().optional(),
      isActive: z.boolean().optional(),
    }),
    responseSchema: ok({ list: priceListSummarySchema }),
  },
  'pricing:deleteList': {
    channel: 'pricing:deleteList',
    description: 'Delete a price list (its customers go back to normal prices)',
    requestSchema: z.object({ id }),
    responseSchema: okEmpty,
  },
  'pricing:setItems': {
    channel: 'pricing:setItems',
    description: 'Replace the prices of a list',
    requestSchema: z.object({
      priceListId: id,
      items: z.array(z.object({ itemId: id, minQty: amount, price: amount })).max(5000),
    }),
    responseSchema: ok({ list: priceListDetailSchema }),
  },
  'pricing:assignCustomers': {
    channel: 'pricing:assignCustomers',
    description: 'Put customers on a price list (null = normal prices)',
    requestSchema: z.object({
      priceListId: z.string().nullable(),
      customerIds: z.array(id).max(5000),
    }),
    responseSchema: okEmpty,
  },
  'pricing:quote': {
    channel: 'pricing:quote',
    description: "A customer's price for items and quantities",
    requestSchema: z.object({
      customerId: z.string().nullable(),
      lines: z.array(z.object({ itemId: id, qty: amount })).max(500),
    }),
    responseSchema: ok({
      prices: z.array(
        z.object({ itemId: z.string(), price: z.string(), source: z.enum(['priceList', 'item']) })
      ),
    }),
  },
  'commission:listSalespeople': {
    channel: 'commission:listSalespeople',
    description: 'Salespeople and their commission rate',
    requestSchema: z.object({}),
    responseSchema: ok({ salespeople: z.array(salespersonSchema) }),
  },
  'commission:saveSalesperson': {
    channel: 'commission:saveSalesperson',
    description: 'Add or change a salesperson',
    requestSchema: z.object({
      id: z.string().optional(),
      name: z.string().min(1).max(80),
      phone: z.string().max(40).nullable().optional(),
      commissionRate: amount,
      isActive: z.boolean().optional(),
    }),
    responseSchema: ok({ salesperson: salespersonSchema }),
  },
  'commission:assignCustomers': {
    channel: 'commission:assignCustomers',
    description: "Set customers' salesperson (copied onto new invoices)",
    requestSchema: z.object({
      salespersonId: z.string().nullable(),
      customerIds: z.array(id).max(5000),
    }),
    responseSchema: okEmpty,
  },
  'commission:setInvoiceSalesperson': {
    channel: 'commission:setInvoiceSalesperson',
    description: 'Who earns the commission on one invoice',
    requestSchema: z.object({ invoiceId: id, salespersonId: z.string().nullable() }),
    responseSchema: okEmpty,
  },
  'commission:report': {
    channel: 'commission:report',
    description: 'Commission per salesperson for a period',
    requestSchema: z.object({ from: epoch, to: epoch, basis: commissionBasisSchema }),
    responseSchema: ok({ report: commissionReportSchema }),
  },
  'commission:pay': {
    channel: 'commission:pay',
    description: 'Pay commission out of a cash / bank account',
    requestSchema: z.object({
      salespersonId: id,
      amount,
      paidAtUtc: epoch,
      cashAccountCode: z.string().regex(/^\d{3,6}$/),
      note: z.string().max(200).nullable().optional(),
    }),
    responseSchema: okEmpty,
  },
  'commission:voidPayout': {
    channel: 'commission:voidPayout',
    description: 'Cancel a commission payout',
    requestSchema: z.object({ id }),
    responseSchema: okEmpty,
  },
  'budget:list': {
    channel: 'budget:list',
    description: 'Budgets by year',
    requestSchema: z.object({}),
    responseSchema: ok({ budgets: z.array(budgetSummarySchema) }),
  },
  'budget:get': {
    channel: 'budget:get',
    description: 'A budget with its monthly amounts per account',
    requestSchema: z.object({ id }),
    responseSchema: ok({ budget: budgetDetailSchema }),
  },
  'budget:create': {
    channel: 'budget:create',
    description: "Create a budget, optionally from a year's actual figures",
    requestSchema: z.object({
      year: z.number().int().min(2000).max(2100),
      name: z.string().min(1).max(80),
      fromActualYear: z.number().int().min(2000).max(2100).nullable().optional(),
      growthPct: signed.optional(),
    }),
    responseSchema: ok({ budget: budgetDetailSchema }),
  },
  'budget:saveLines': {
    channel: 'budget:saveLines',
    description: 'Replace the monthly amounts of accounts',
    requestSchema: z.object({
      budgetId: id,
      accounts: z.array(z.object({ accountId: id, months: z.array(signed).length(12) })).max(1000),
    }),
    responseSchema: ok({ budget: budgetDetailSchema }),
  },
  'budget:delete': {
    channel: 'budget:delete',
    description: 'Delete a budget',
    requestSchema: z.object({ id }),
    responseSchema: okEmpty,
  },
  'budget:vsActual': {
    channel: 'budget:vsActual',
    description: 'Budget vs actual for a month and the year to date',
    requestSchema: z.object({ budgetId: id, month: z.number().int().min(1).max(12) }),
    responseSchema: ok({ report: budgetVsActualSchema }),
  },
  'purchaseRequests:list': {
    channel: 'purchaseRequests:list',
    description: 'Purchase requests, newest first',
    requestSchema: z.object({ status: purchaseRequestStatusSchema.optional() }),
    responseSchema: ok({ requests: z.array(purchaseRequestSchema) }),
  },
  'purchaseRequests:create': {
    channel: 'purchaseRequests:create',
    description: 'Create a draft purchase request',
    requestSchema: z.object({
      neededByUtc: epoch.nullable().optional(),
      note: z.string().max(500).nullable().optional(),
      lines: requestLines,
    }),
    responseSchema: ok({ request: purchaseRequestSchema }),
  },
  'purchaseRequests:update': {
    channel: 'purchaseRequests:update',
    description: 'Change a draft purchase request',
    requestSchema: z.object({
      id,
      neededByUtc: epoch.nullable().optional(),
      note: z.string().max(500).nullable().optional(),
      lines: requestLines,
    }),
    responseSchema: ok({ request: purchaseRequestSchema }),
  },
  'purchaseRequests:delete': {
    channel: 'purchaseRequests:delete',
    description: 'Delete a draft purchase request',
    requestSchema: z.object({ id }),
    responseSchema: okEmpty,
  },
  'purchaseRequests:submit': {
    channel: 'purchaseRequests:submit',
    description: 'Send a request for approval',
    requestSchema: z.object({ id }),
    responseSchema: ok({ request: purchaseRequestSchema }),
  },
  'purchaseRequests:approve': {
    channel: 'purchaseRequests:approve',
    description: 'Approve a request (administrators)',
    requestSchema: z.object({ id, note: z.string().max(300).nullable().optional() }),
    responseSchema: ok({ request: purchaseRequestSchema }),
  },
  'purchaseRequests:reject': {
    channel: 'purchaseRequests:reject',
    description: 'Reject a request (administrators)',
    requestSchema: z.object({ id, note: z.string().max(300).nullable().optional() }),
    responseSchema: ok({ request: purchaseRequestSchema }),
  },
  'purchaseRequests:cancel': {
    channel: 'purchaseRequests:cancel',
    description: 'Cancel a request',
    requestSchema: z.object({ id }),
    responseSchema: ok({ request: purchaseRequestSchema }),
  },
  'purchaseRequests:order': {
    channel: 'purchaseRequests:order',
    description: 'Turn an approved request into a draft purchase order',
    requestSchema: z.object({ id, supplierId: id }),
    responseSchema: ok({ purchaseOrderId: z.string() }),
  },
  'purchaseRequests:getConfig': {
    channel: 'purchaseRequests:getConfig',
    description: 'Auto-approve limit',
    requestSchema: z.object({}),
    responseSchema: ok({ autoApproveLimit: z.string().nullable() }),
  },
  'purchaseRequests:setConfig': {
    channel: 'purchaseRequests:setConfig',
    description: 'Set the auto-approve limit (administrators)',
    requestSchema: z.object({ autoApproveLimit: amount.nullable() }),
    responseSchema: okEmpty,
  },
} as const
