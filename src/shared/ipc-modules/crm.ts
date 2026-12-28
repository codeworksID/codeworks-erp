/**
 * IPC channels: CRM (`crm:`) — pipeline stages, leads, deals and
 * activities. Merged into `ipcChannels` via `./index.ts`.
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
const id = z.string().min(1).max(64)
const epoch = z.number().int().nonnegative()
const date = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/)
const text = (max: number) => z.string().max(max)
const optText = (max: number) => z.string().max(max).nullable().optional()
const trimmed = (max: number) => z.string().trim().min(1).max(max)
const email = z
  .string()
  .max(200)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)
  .nullable()
  .optional()
const leadStatus = z.enum(['new', 'contacted', 'qualified', 'disqualified', 'converted'])
const settableLeadStatus = z.enum(['new', 'contacted', 'qualified', 'disqualified'])
const dealStatus = z.enum(['open', 'won', 'lost'])
const activityKind = z.enum(['call', 'meeting', 'task'])
const dealLine = z.object({
  itemId: id,
  qty: positiveDecimal(),
  unitPrice: nonNegativeDecimal(),
  taxRate: nonNegativeDecimal().optional(),
})

export const crmStageSchema = z.object({
  id: z.string(),
  /** Seeded stages carry a key the screen translates; null for added ones. */
  systemKey: z.string().nullable(),
  name: z.string().nullable(),
  sortOrder: z.number(),
  isActive: z.boolean(),
  openDeals: z.number(),
})
export type CrmStage = z.infer<typeof crmStageSchema>

export const crmLeadSchema = z.object({
  id: z.string(),
  contactName: z.string(),
  company: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  source: z.string().nullable(),
  status: leadStatus,
  customerId: z.string().nullable(),
  customerName: z.string().nullable(),
  ownerUserId: z.string(),
  ownerName: z.string(),
  note: z.string().nullable(),
  openDeals: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
})
export type CrmLead = z.infer<typeof crmLeadSchema>
export type CrmLeadStatus = CrmLead['status']

export const crmDealSchema = z.object({
  id: z.string(),
  title: z.string(),
  leadId: z.string().nullable(),
  leadName: z.string().nullable(),
  customerId: z.string().nullable(),
  customerName: z.string().nullable(),
  stageId: z.string(),
  stageKey: z.string().nullable(),
  stageName: z.string().nullable(),
  status: dealStatus,
  expectedValue: z.string(),
  expectedCloseDate: z.string().nullable(),
  probability: z.number(),
  lostReason: z.string().nullable(),
  quoteId: z.string().nullable(),
  quoteNumber: z.string().nullable(),
  closedAt: z.number().nullable(),
  ownerUserId: z.string(),
  ownerName: z.string(),
  note: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
})
export type CrmDeal = z.infer<typeof crmDealSchema>

export const crmDealLineSchema = z.object({
  id: z.string(),
  itemId: z.string(),
  sku: z.string(),
  itemName: z.string(),
  qty: z.string(),
  unitPrice: z.string(),
  taxRate: z.string(),
  /** qty × unit price, tax excluded. */
  lineTotal: z.string(),
})
export type CrmDealLine = z.infer<typeof crmDealLineSchema>

export const crmActivitySchema = z.object({
  id: z.string(),
  kind: activityKind,
  subject: z.string(),
  note: z.string().nullable(),
  dueAtUtc: z.number(),
  remindAtUtc: z.number().nullable(),
  leadId: z.string().nullable(),
  dealId: z.string().nullable(),
  relatedLabel: z.string().nullable(),
  assignedUserId: z.string(),
  assignedName: z.string(),
  doneAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
})
export type CrmActivity = z.infer<typeof crmActivitySchema>

export const crmDealDetailSchema = crmDealSchema.extend({
  lines: z.array(crmDealLineSchema),
  activities: z.array(crmActivitySchema),
})
export type CrmDealDetail = z.infer<typeof crmDealDetailSchema>

const idOnly = z.object({ id })

const saveStagesRequest = z.object({
  stages: z
    .array(
      z.object({
        id: id.optional(),
        name: text(60).nullable().optional(),
        isActive: z.boolean(),
      })
    )
    .min(1)
    .max(20),
})
const listLeadsRequest = z.object({
  status: leadStatus.optional(),
  ownerUserId: id.optional(),
  search: text(100).optional(),
})
const saveLeadRequest = z.object({
  id: id.optional(),
  contactName: trimmed(200),
  company: optText(200),
  email,
  phone: optText(50),
  source: optText(100),
  status: settableLeadStatus.optional(),
  customerId: id.nullable().optional(),
  ownerUserId: id.optional(),
  note: optText(2000),
})
const listDealsRequest = z.object({
  status: dealStatus.optional(),
  stageId: id.optional(),
  ownerUserId: id.optional(),
  leadId: id.optional(),
})
const saveDealRequest = z.object({
  id: id.optional(),
  title: trimmed(200),
  leadId: id.nullable().optional(),
  customerId: id.nullable().optional(),
  stageId: id.optional(),
  expectedValue: nonNegativeDecimal().optional(),
  expectedCloseDate: date.nullable().optional(),
  probability: z.number().int().min(0).max(100).optional(),
  ownerUserId: id.optional(),
  note: optText(2000),
  lines: z.array(dealLine).max(100).optional(),
})
const listActivitiesRequest = z.object({
  leadId: id.optional(),
  dealId: id.optional(),
  assignedUserId: id.optional(),
  open: z.boolean().optional(),
})
const saveActivityRequest = z.object({
  id: id.optional(),
  kind: activityKind,
  subject: trimmed(200),
  note: optText(2000),
  dueAtUtc: epoch,
  remindAtUtc: epoch.nullable().optional(),
  leadId: id.nullable().optional(),
  dealId: id.nullable().optional(),
  assignedUserId: id.optional(),
})

export type SaveStagesRequest = z.infer<typeof saveStagesRequest>
export type ListLeadsRequest = z.infer<typeof listLeadsRequest>
export type SaveLeadRequest = z.infer<typeof saveLeadRequest>
export type ListDealsRequest = z.infer<typeof listDealsRequest>
export type SaveDealRequest = z.infer<typeof saveDealRequest>
export type ListActivitiesRequest = z.infer<typeof listActivitiesRequest>
export type SaveActivityRequest = z.infer<typeof saveActivityRequest>

export const crmChannels = {
  'crm:listStages': {
    channel: 'crm:listStages',
    description: 'Pipeline stages with open deal counts',
    requestSchema: z.object({ includeInactive: z.boolean().optional() }),
    responseSchema: ok({ stages: z.array(crmStageSchema) }),
  },
  'crm:saveStages': {
    channel: 'crm:saveStages',
    description: 'Rename, reorder, add or switch off pipeline stages',
    requestSchema: saveStagesRequest,
    responseSchema: ok({ stages: z.array(crmStageSchema) }),
  },
  'crm:listLeads': {
    channel: 'crm:listLeads',
    description: 'Leads the caller may see, with filters',
    requestSchema: listLeadsRequest,
    responseSchema: ok({ leads: z.array(crmLeadSchema) }),
  },
  'crm:saveLead': {
    channel: 'crm:saveLead',
    description: 'Create or edit a lead',
    requestSchema: saveLeadRequest,
    responseSchema: ok({ lead: crmLeadSchema }),
  },
  'crm:deleteLead': {
    channel: 'crm:deleteLead',
    description: 'Remove a lead without open deals',
    requestSchema: idOnly,
    responseSchema: okEmpty,
  },
  'crm:listDeals': {
    channel: 'crm:listDeals',
    description: 'Deals the caller may see, with filters',
    requestSchema: listDealsRequest,
    responseSchema: ok({ deals: z.array(crmDealSchema) }),
  },
  'crm:getDeal': {
    channel: 'crm:getDeal',
    description: 'One deal with its lines and activities',
    requestSchema: idOnly,
    responseSchema: ok({ deal: crmDealDetailSchema }),
  },
  'crm:saveDeal': {
    channel: 'crm:saveDeal',
    description: 'Create or edit an open deal',
    requestSchema: saveDealRequest,
    responseSchema: ok({ deal: crmDealDetailSchema }),
  },
  'crm:moveDeal': {
    channel: 'crm:moveDeal',
    description: 'Move a deal to a stage; a lost deal reopens',
    requestSchema: z.object({ id, stageId: id }),
    responseSchema: ok({ deal: crmDealSchema }),
  },
  'crm:winDeal': {
    channel: 'crm:winDeal',
    description: 'Win a deal: customer from the lead and a draft quote',
    requestSchema: z.object({ id, createQuote: z.boolean().optional() }),
    responseSchema: ok({
      deal: crmDealSchema,
      customerId: z.string(),
      quoteId: z.string().nullable(),
    }),
  },
  'crm:loseDeal': {
    channel: 'crm:loseDeal',
    description: 'Mark a deal lost with a reason',
    requestSchema: z.object({ id, reason: trimmed(300) }),
    responseSchema: ok({ deal: crmDealSchema }),
  },
  'crm:deleteDeal': {
    channel: 'crm:deleteDeal',
    description: 'Remove a deal that was not won',
    requestSchema: idOnly,
    responseSchema: okEmpty,
  },
  'crm:listActivities': {
    channel: 'crm:listActivities',
    description: 'Activities the caller may see, with filters',
    requestSchema: listActivitiesRequest,
    responseSchema: ok({ activities: z.array(crmActivitySchema) }),
  },
  'crm:saveActivity': {
    channel: 'crm:saveActivity',
    description: 'Create or edit a call, meeting or task',
    requestSchema: saveActivityRequest,
    responseSchema: ok({ activity: crmActivitySchema }),
  },
  'crm:completeActivity': {
    channel: 'crm:completeActivity',
    description: 'Mark an activity done or open again',
    requestSchema: z.object({ id, done: z.boolean() }),
    responseSchema: ok({ activity: crmActivitySchema }),
  },
  'crm:deleteActivity': {
    channel: 'crm:deleteActivity',
    description: 'Remove an activity',
    requestSchema: idOnly,
    responseSchema: okEmpty,
  },
} as const
