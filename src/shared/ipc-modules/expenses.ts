/**
 * IPC channels: expense categories, employee claims and cash advances
 * (`expenses:`). Merged into `ipcChannels` via `./index.ts`.
 */
import { z } from 'zod'

const moduleError = z.object({ ok: z.literal(false), code: z.string(), message: z.string() })
const ok = <T extends z.ZodRawShape>(shape: T) =>
  z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }), moduleError])
const okEmpty = z.discriminatedUnion('ok', [z.object({ ok: z.literal(true) }), moduleError])

const DECIMAL_STRING_RE = /^-?\d{1,15}(\.\d{1,10})?$/
const positiveDecimal = () =>
  z
    .string()
    .regex(DECIMAL_STRING_RE, { message: 'must be a finite decimal number' })
    .refine((v) => !v.startsWith('-') && !/^0+(\.0+)?$/.test(v), {
      message: 'must be greater than zero',
    })
const id = z.string().min(1).max(64)
const epoch = z.number().int().nonnegative()
const date = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/)
const optText = (max: number) => z.string().max(max).nullable().optional()
const trimmed = (max: number) => z.string().trim().min(1).max(max)
const accountCode = z.string().regex(/^\d{3,6}$/)

const claimStatus = z.enum([
  'draft',
  'submitted',
  'approved',
  'rejected',
  'paid',
  'cancelled',
  'void',
])
export type ExpenseClaimStatus = z.infer<typeof claimStatus>
const advanceStatus = z.enum(['open', 'closed', 'void'])

export const expenseCategorySchema = z.object({
  id: z.string(),
  name: z.string(),
  accountCode: z.string(),
  accountName: z.string(),
  isActive: z.boolean(),
})
export type ExpenseCategory = z.infer<typeof expenseCategorySchema>

export const expenseClaimSchema = z.object({
  id: z.string(),
  employeeId: z.string(),
  employeeCode: z.string(),
  employeeName: z.string(),
  status: claimStatus,
  title: z.string(),
  note: z.string().nullable(),
  /** Everything claimed, tax included (4 decimals). */
  total: z.string(),
  taxTotal: z.string(),
  advanceId: z.string().nullable(),
  /** The part an advance already paid, set at approval. */
  settledFromAdvance: z.string(),
  /** What the company still owes the employee, set at approval. */
  payable: z.string(),
  submittedAt: z.number().nullable(),
  decidedByName: z.string().nullable(),
  decidedAt: z.number().nullable(),
  decisionNote: z.string().nullable(),
  approvedAtUtc: z.number().nullable(),
  paidAtUtc: z.number().nullable(),
  paidCashAccountCode: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
})
export type ExpenseClaim = z.infer<typeof expenseClaimSchema>

export const expenseClaimLineSchema = z.object({
  id: z.string(),
  expenseDate: z.string(),
  categoryId: z.string(),
  categoryName: z.string(),
  accountCode: z.string(),
  description: z.string().nullable(),
  amount: z.string(),
  taxCodeId: z.string().nullable(),
  taxRate: z.string(),
  /** Tax contained in `amount`. */
  taxAmount: z.string(),
})
export type ExpenseClaimLine = z.infer<typeof expenseClaimLineSchema>

export const expenseClaimDetailSchema = expenseClaimSchema.extend({
  lines: z.array(expenseClaimLineSchema),
})
export type ExpenseClaimDetail = z.infer<typeof expenseClaimDetailSchema>

export const employeeAdvanceSchema = z.object({
  id: z.string(),
  employeeId: z.string(),
  employeeCode: z.string(),
  employeeName: z.string(),
  issuedAtUtc: z.number(),
  amount: z.string(),
  settled: z.string(),
  returned: z.string(),
  /** Amount minus what claims and returns already used. */
  open: z.string(),
  cashAccountCode: z.string(),
  note: z.string().nullable(),
  status: advanceStatus,
  createdAt: z.number(),
})
export type EmployeeAdvance = z.infer<typeof employeeAdvanceSchema>

const saveCategoryRequest = z.object({
  id: id.optional(),
  name: trimmed(80),
  accountCode,
  isActive: z.boolean().optional(),
})
const listClaimsRequest = z.object({ employeeId: id.optional(), status: claimStatus.optional() })
const saveClaimRequest = z.object({
  id: id.optional(),
  employeeId: id.optional(),
  title: trimmed(200),
  note: optText(1000),
  advanceId: id.nullable().optional(),
  lines: z
    .array(
      z.object({
        expenseDate: date,
        categoryId: id,
        description: z.string().max(200).optional(),
        /** What the receipt says, tax included. */
        amount: positiveDecimal(),
        taxCodeId: id.nullable().optional(),
      })
    )
    .min(1)
    .max(50),
})
const decideClaimRequest = z.object({
  id,
  decision: z.enum(['approve', 'reject']),
  note: optText(500),
  approvedAtUtc: epoch.optional(),
})
const payClaimRequest = z.object({ id, cashAccountCode: accountCode, paidAtUtc: epoch })
const listAdvancesRequest = z.object({
  employeeId: id.optional(),
  status: advanceStatus.optional(),
})
const issueAdvanceRequest = z.object({
  employeeId: id,
  amount: positiveDecimal(),
  cashAccountCode: accountCode,
  issuedAtUtc: epoch,
  note: optText(200),
})
const returnAdvanceRequest = z.object({
  advanceId: id,
  amount: positiveDecimal(),
  cashAccountCode: accountCode,
  returnedAtUtc: epoch,
})

export type SaveCategoryRequest = z.infer<typeof saveCategoryRequest>
export type ListClaimsRequest = z.infer<typeof listClaimsRequest>
export type SaveClaimRequest = z.infer<typeof saveClaimRequest>
export type DecideClaimRequest = z.infer<typeof decideClaimRequest>
export type PayClaimRequest = z.infer<typeof payClaimRequest>
export type ListAdvancesRequest = z.infer<typeof listAdvancesRequest>
export type IssueAdvanceRequest = z.infer<typeof issueAdvanceRequest>
export type ReturnAdvanceRequest = z.infer<typeof returnAdvanceRequest>

const claimAnswer = ok({ claim: expenseClaimDetailSchema })
const advanceAnswer = ok({ advance: employeeAdvanceSchema })

export const expensesChannels = {
  'expenses:listCategories': {
    channel: 'expenses:listCategories',
    description: 'Expense categories by name',
    requestSchema: z.object({ includeInactive: z.boolean().optional() }),
    responseSchema: ok({ categories: z.array(expenseCategorySchema) }),
  },
  'expenses:saveCategory': {
    channel: 'expenses:saveCategory',
    description: 'Add or change an expense category',
    requestSchema: saveCategoryRequest,
    responseSchema: ok({ category: expenseCategorySchema }),
  },
  'expenses:listClaims': {
    channel: 'expenses:listClaims',
    description: 'Expense claims, newest first',
    requestSchema: listClaimsRequest,
    responseSchema: ok({ claims: z.array(expenseClaimSchema) }),
  },
  'expenses:getClaim': {
    channel: 'expenses:getClaim',
    description: 'One expense claim with its lines',
    requestSchema: z.object({ id }),
    responseSchema: claimAnswer,
  },
  'expenses:saveClaim': {
    channel: 'expenses:saveClaim',
    description: 'Add or change a draft claim',
    requestSchema: saveClaimRequest,
    responseSchema: claimAnswer,
  },
  'expenses:deleteClaim': {
    channel: 'expenses:deleteClaim',
    description: 'Delete a draft claim',
    requestSchema: z.object({ id }),
    responseSchema: okEmpty,
  },
  'expenses:submitClaim': {
    channel: 'expenses:submitClaim',
    description: 'Send a draft claim for approval',
    requestSchema: z.object({ id }),
    responseSchema: claimAnswer,
  },
  'expenses:cancelClaim': {
    channel: 'expenses:cancelClaim',
    description: 'Withdraw a claim before it is decided',
    requestSchema: z.object({ id }),
    responseSchema: claimAnswer,
  },
  'expenses:decideClaim': {
    channel: 'expenses:decideClaim',
    description: 'Approve and post, or reject, a claim',
    requestSchema: decideClaimRequest,
    responseSchema: claimAnswer,
  },
  'expenses:payClaim': {
    channel: 'expenses:payClaim',
    description: 'Pay an approved claim',
    requestSchema: payClaimRequest,
    responseSchema: claimAnswer,
  },
  'expenses:voidClaim': {
    channel: 'expenses:voidClaim',
    description: 'Reverse a posted claim',
    requestSchema: z.object({ id }),
    responseSchema: claimAnswer,
  },
  'expenses:listAdvances': {
    channel: 'expenses:listAdvances',
    description: 'Cash advances, newest first',
    requestSchema: listAdvancesRequest,
    responseSchema: ok({ advances: z.array(employeeAdvanceSchema) }),
  },
  'expenses:issueAdvance': {
    channel: 'expenses:issueAdvance',
    description: 'Hand a cash advance to an employee',
    requestSchema: issueAdvanceRequest,
    responseSchema: advanceAnswer,
  },
  'expenses:returnAdvance': {
    channel: 'expenses:returnAdvance',
    description: 'Take back unused advance money',
    requestSchema: returnAdvanceRequest,
    responseSchema: advanceAnswer,
  },
  'expenses:voidAdvance': {
    channel: 'expenses:voidAdvance',
    description: 'Reverse an untouched advance',
    requestSchema: z.object({ id }),
    responseSchema: advanceAnswer,
  },
} as const
