/**
 * IPC channels: projects, shared by the Projects and Construction modules:
 *   `projects:`     project basics — both modules;
 *   `services:`     services extras (team, timesheets, retainer) — Projects;
 *   `construction:` construction extras (RAB, change orders, down payment) — Construction.
 * Merged into `ipcChannels` via `./index.ts`.
 */
import { z } from 'zod'
import { lotsSchema } from './stock'

const moduleError = z.object({ ok: z.literal(false), code: z.string(), message: z.string() })
const ok = <T extends z.ZodRawShape>(shape: T) =>
  z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }), moduleError])
const okEmpty = z.discriminatedUnion('ok', [z.object({ ok: z.literal(true) }), moduleError])
const decimal = z.string().regex(/^\d+(\.\d+)?$/)
const taxRateDecimal = decimal.refine((value) => Number(value) <= 100, {
  message: 'must be a percentage from 0 to 100',
})
const epoch = z.number().int().nonnegative()
const id = z.string().min(1)
const docType = z.enum(['sales_invoice', 'vendor_bill'])
const kind = z.enum(['services', 'construction'])
const billingType = z.enum(['fixed', 'time', 'retainer'])
const category = z.enum(['material', 'labour', 'subcontract', 'equipment', 'overhead'])
const taskStatus = z.enum(['todo', 'doing', 'done'])

export const projectSummarySchema = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  kind,
  customerId: z.string(),
  customerName: z.string(),
  status: z.enum(['active', 'completed', 'cancelled']),
  contractValue: z.string(),
  changeOrdersTotal: z.string(),
  contractTotal: z.string(),
  retentionPct: z.string(),
  taxRate: z.string(),
  billingType,
  retainerAmount: z.string(),
  downPaymentPct: z.string(),
  withholdingRate: z.string(),
  startDate: z.number().int().nullable(),
  endDate: z.number().int().nullable(),
  notes: z.string().nullable(),
  billedGross: z.string(),
  billedPct: z.string(),
  retentionHeld: z.string(),
  downPaymentBilled: z.string(),
  downPaymentOutstanding: z.string(),
  budgetTotal: z.string(),
  tasksDone: z.number().int(),
  tasksTotal: z.number().int(),
  revenue: z.string(),
  costs: z.string(),
  labourCost: z.string(),
  profit: z.string(),
})
export type ProjectSummaryInfo = z.infer<typeof projectSummarySchema>

export const projectDocumentSchema = z.object({
  docType,
  docId: z.string(),
  documentNumber: z.string().nullable(),
  partyName: z.string(),
  status: z.string(),
  date: z.number().int().nullable(),
  subtotal: z.string(),
  total: z.string(),
  category: category.nullable(),
  balance: z.string().nullable(),
  withheld: z.string().nullable(),
})
export type ProjectDocumentInfo = z.infer<typeof projectDocumentSchema>

export const projectBillingSchema = z.object({
  id: z.string(),
  kind: z.enum(['progress', 'retention', 'down_payment', 'time', 'retainer']),
  description: z.string(),
  gross: z.string(),
  retention: z.string(),
  dpRecovery: z.string(),
  invoiceId: z.string(),
  documentNumber: z.string().nullable(),
  invoiceStatus: z.string(),
  createdAt: z.number().int(),
})
export type ProjectBillingInfo = z.infer<typeof projectBillingSchema>

export const projectTaskSchema = z.object({
  id: z.string(),
  title: z.string(),
  dueDate: z.number().int().nullable(),
  status: taskStatus,
  isMilestone: z.boolean(),
  amount: z.string(),
  invoiceId: z.string().nullable(),
  documentNumber: z.string().nullable(),
})
export type ProjectTaskInfo = z.infer<typeof projectTaskSchema>

export const projectCostSchema = z.object({
  id: z.string(),
  kind: z.enum(['expense', 'material']),
  category,
  date: z.number().int(),
  description: z.string(),
  itemId: z.string().nullable(),
  itemName: z.string().nullable(),
  qty: z.string().nullable(),
  unitCost: z.string().nullable(),
  amount: z.string(),
  accountCode: z.string(),
  cashAccountCode: z.string().nullable(),
  rebillable: z.boolean(),
  invoiceId: z.string().nullable(),
  voided: z.boolean(),
})
export type ProjectCostInfo = z.infer<typeof projectCostSchema>

export const projectMemberSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.string().nullable(),
  billRate: z.string(),
  costRate: z.string(),
  isActive: z.boolean(),
  hours: z.string(),
})
export type ProjectMemberInfo = z.infer<typeof projectMemberSchema>

export const timeEntrySchema = z.object({
  id: z.string(),
  memberId: z.string(),
  memberName: z.string(),
  date: z.number().int(),
  hours: z.string(),
  description: z.string().nullable(),
  billable: z.boolean(),
  invoiceId: z.string().nullable(),
  documentNumber: z.string().nullable(),
  amount: z.string(),
})
export type TimeEntryInfo = z.infer<typeof timeEntrySchema>

export const budgetLineSchema = z.object({
  id: z.string(),
  category,
  description: z.string(),
  qty: z.string(),
  unit: z.string().nullable(),
  unitCost: z.string(),
  amount: z.string(),
})
export type BudgetLineInfo = z.infer<typeof budgetLineSchema>

export const budgetRowSchema = z.object({
  category: z.union([category, z.enum(['unassigned', 'changeOrders'])]),
  budget: z.string(),
  actual: z.string(),
  usedPct: z.string().nullable(),
})
export type BudgetRowInfo = z.infer<typeof budgetRowSchema>

export const changeOrderSchema = z.object({
  id: z.string(),
  number: z.string(),
  date: z.number().int(),
  description: z.string(),
  amount: z.string(),
  budgetAmount: z.string(),
})
export type ChangeOrderInfo = z.infer<typeof changeOrderSchema>

const projectFields = {
  name: z.string().min(1).max(160),
  contractValue: decimal,
  retentionPct: decimal.optional(),
  taxRate: taxRateDecimal.optional(),
  billingType: billingType.optional(),
  retainerAmount: decimal.optional(),
  downPaymentPct: decimal.optional(),
  withholdingRate: decimal.optional(),
  startDate: epoch.nullable().optional(),
  endDate: epoch.nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
}

const billingOut = ok({ billing: projectBillingSchema })

export const projectsChannels = {
  // ── Basics (either module) ────────────────────────────────────────────
  'projects:list': {
    channel: 'projects:list',
    description: 'Projects of one kind with billing progress and profit',
    requestSchema: z.object({ kind: kind.optional() }),
    responseSchema: ok({ projects: z.array(projectSummarySchema) }),
  },
  'projects:get': {
    channel: 'projects:get',
    description: 'One project with documents, billings, tasks and costs',
    requestSchema: z.object({ id }),
    responseSchema: ok({
      project: projectSummarySchema.extend({
        documents: z.array(projectDocumentSchema),
        billings: z.array(projectBillingSchema),
        tasks: z.array(projectTaskSchema),
        costEntries: z.array(projectCostSchema),
      }),
    }),
  },
  'projects:create': {
    channel: 'projects:create',
    description: 'Create a project for a customer',
    requestSchema: z.object({ ...projectFields, kind, customerId: id }),
    responseSchema: ok({ project: projectSummarySchema }),
  },
  'projects:update': {
    channel: 'projects:update',
    description: 'Edit a project or change its status',
    requestSchema: z.object({
      id,
      ...Object.fromEntries(Object.entries(projectFields).map(([k, v]) => [k, v.optional()])),
      status: z.enum(['active', 'completed', 'cancelled']).optional(),
    }),
    responseSchema: ok({ project: projectSummarySchema }),
  },
  'projects:linkDocument': {
    channel: 'projects:linkDocument',
    description: 'Link an invoice or bill to a project (bills: a budget category)',
    requestSchema: z.object({
      projectId: id,
      docType,
      docId: id,
      category: category.nullable().optional(),
    }),
    responseSchema: okEmpty,
  },
  'projects:unlinkDocument': {
    channel: 'projects:unlinkDocument',
    description: 'Unlink an invoice or bill from a project',
    requestSchema: z.object({ projectId: id, docType, docId: id }),
    responseSchema: okEmpty,
  },
  'projects:billProgress': {
    channel: 'projects:billProgress',
    description: 'Progress billing (termin): a draft invoice less retention and down payment',
    requestSchema: z.object({
      projectId: id,
      description: z.string().max(200),
      percent: decimal.optional(),
      amount: decimal.optional(),
      issuedAtUtc: epoch.optional(),
    }),
    responseSchema: billingOut,
  },
  'projects:releaseRetention': {
    channel: 'projects:releaseRetention',
    description: 'Invoice the retention held so far (draft)',
    requestSchema: z.object({
      projectId: id,
      description: z.string().max(200).optional(),
      issuedAtUtc: epoch.optional(),
    }),
    responseSchema: billingOut,
  },
  'projects:saveTask': {
    channel: 'projects:saveTask',
    description: 'Add or edit a task / milestone',
    requestSchema: z.object({
      projectId: id,
      id: z.string().optional(),
      title: z.string().min(1).max(200),
      dueDate: epoch.nullable().optional(),
      status: taskStatus.optional(),
      isMilestone: z.boolean().optional(),
      amount: decimal.optional(),
    }),
    responseSchema: ok({ task: projectTaskSchema }),
  },
  'projects:deleteTask': {
    channel: 'projects:deleteTask',
    description: 'Delete a task (not a billed milestone)',
    requestSchema: z.object({ projectId: id, id }),
    responseSchema: okEmpty,
  },
  'projects:billMilestone': {
    channel: 'projects:billMilestone',
    description: "Invoice a milestone's amount (draft)",
    requestSchema: z.object({ projectId: id, taskId: id, issuedAtUtc: epoch.optional() }),
    responseSchema: billingOut,
  },
  'projects:addExpense': {
    channel: 'projects:addExpense',
    description: 'Book an expense paid for the job from a cash / bank account',
    requestSchema: z.object({
      projectId: id,
      date: epoch,
      description: z.string().min(1).max(200),
      amount: decimal,
      category,
      cashAccountCode: z.string().regex(/^\d{3,6}$/),
      accountCode: z
        .string()
        .regex(/^\d{3,6}$/)
        .optional(),
      rebillable: z.boolean().optional(),
    }),
    responseSchema: ok({ cost: projectCostSchema }),
  },
  'projects:issueMaterial': {
    channel: 'projects:issueMaterial',
    description: 'Issue stock to the job at average cost',
    requestSchema: z.object({
      projectId: id,
      date: epoch,
      itemId: id,
      qty: decimal,
      description: z.string().max(200).optional(),
      category: category.optional(),
      lots: lotsSchema.optional(),
    }),
    responseSchema: ok({ cost: projectCostSchema }),
  },
  'projects:voidCost': {
    channel: 'projects:voidCost',
    description: 'Void a job cost (returns issued stock)',
    requestSchema: z.object({ projectId: id, id }),
    responseSchema: okEmpty,
  },
  'projects:recordWithholding': {
    channel: 'projects:recordWithholding',
    description: 'Record PPh 23 / PPh 4(2) the customer withheld from a project invoice',
    requestSchema: z.object({
      projectId: id,
      invoiceId: id,
      amount: decimal.optional(),
      reference: z.string().max(100).optional(),
      paidAtUtc: epoch.optional(),
      taxCodeId: z.string().min(1).optional(),
    }),
    responseSchema: okEmpty,
  },

  // ── Services (Projects module) ────────────────────────────────────────
  'services:get': {
    channel: 'services:get',
    description: 'Team, timesheets and what is unbilled for a services project',
    requestSchema: z.object({ projectId: id }),
    responseSchema: ok({
      members: z.array(projectMemberSchema),
      time: z.array(timeEntrySchema),
      unbilled: z.object({
        hours: z.string(),
        timeAmount: z.string(),
        expenses: z.string(),
        total: z.string(),
      }),
    }),
  },
  'services:saveMember': {
    channel: 'services:saveMember',
    description: 'Add or edit a team member and their rates',
    requestSchema: z.object({
      projectId: id,
      id: z.string().optional(),
      name: z.string().min(1).max(120),
      role: z.string().max(80).nullable().optional(),
      billRate: decimal,
      costRate: decimal,
      isActive: z.boolean().optional(),
    }),
    responseSchema: ok({ member: projectMemberSchema }),
  },
  'services:logTime': {
    channel: 'services:logTime',
    description: 'Log hours on a project',
    requestSchema: z.object({
      projectId: id,
      memberId: id,
      date: epoch,
      hours: decimal,
      description: z.string().max(300).nullable().optional(),
      billable: z.boolean().optional(),
    }),
    responseSchema: ok({ entry: timeEntrySchema }),
  },
  'services:deleteTime': {
    channel: 'services:deleteTime',
    description: 'Delete unbilled hours',
    requestSchema: z.object({ projectId: id, id }),
    responseSchema: okEmpty,
  },
  'services:billTime': {
    channel: 'services:billTime',
    description: 'Invoice unbilled hours (and re-billable expenses) as a draft',
    requestSchema: z.object({
      projectId: id,
      includeExpenses: z.boolean().optional(),
      issuedAtUtc: epoch.optional(),
    }),
    responseSchema: billingOut,
  },
  'services:billRetainer': {
    channel: 'services:billRetainer',
    description: 'Invoice one month of the retainer (draft)',
    requestSchema: z.object({
      projectId: id,
      description: z.string().max(200).optional(),
      issuedAtUtc: epoch.optional(),
    }),
    responseSchema: billingOut,
  },

  // ── Construction (Construction module) ────────────────────────────────
  'construction:get': {
    channel: 'construction:get',
    description: 'RAB, budget vs actual and change orders of a construction project',
    requestSchema: z.object({ projectId: id }),
    responseSchema: ok({
      budgetLines: z.array(budgetLineSchema),
      budget: z.array(budgetRowSchema),
      changeOrders: z.array(changeOrderSchema),
    }),
  },
  'construction:saveBudgetLine': {
    channel: 'construction:saveBudgetLine',
    description: 'Add or edit a RAB line',
    requestSchema: z.object({
      projectId: id,
      id: z.string().optional(),
      category,
      description: z.string().min(1).max(200),
      qty: decimal,
      unit: z.string().max(20).nullable().optional(),
      unitCost: decimal,
    }),
    responseSchema: ok({ line: budgetLineSchema }),
  },
  'construction:deleteBudgetLine': {
    channel: 'construction:deleteBudgetLine',
    description: 'Delete a RAB line',
    requestSchema: z.object({ projectId: id, id }),
    responseSchema: okEmpty,
  },
  'construction:addChangeOrder': {
    channel: 'construction:addChangeOrder',
    description: 'Add a change order (addendum) to the contract and budget',
    requestSchema: z.object({
      projectId: id,
      date: epoch,
      description: z.string().min(1).max(300),
      amount: decimal,
      budgetAmount: decimal.optional(),
      deduct: z.boolean().optional(),
    }),
    responseSchema: ok({ changeOrder: changeOrderSchema }),
  },
  'construction:deleteChangeOrder': {
    channel: 'construction:deleteChangeOrder',
    description: 'Delete a change order',
    requestSchema: z.object({ projectId: id, id }),
    responseSchema: okEmpty,
  },
  'construction:billDownPayment': {
    channel: 'construction:billDownPayment',
    description: 'Invoice the down payment (draft, once)',
    requestSchema: z.object({ projectId: id, issuedAtUtc: epoch.optional() }),
    responseSchema: billingOut,
  },
} as const
