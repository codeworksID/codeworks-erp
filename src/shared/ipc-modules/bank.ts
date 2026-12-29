/**
 * IPC channels: cash & bank accounts (`cashAccounts:`) and bank
 * reconciliation (`bank:`).
 * Merged into `ipcChannels` by `src/shared/ipc.ts`.
 */
import { z } from 'zod'

const moduleError = z.object({
  ok: z.literal(false),
  code: z.string(),
  message: z.string(),
})

const decimal = z.string().regex(/^-?\d+(\.\d+)?$/)
const epoch = z.number().int().nonnegative()

export const cashAccountSchema = z.object({
  accountId: z.string(),
  code: z.string(),
  name: z.string(),
  kind: z.enum(['cash', 'bank']),
  bankName: z.string().nullable(),
  accountNumber: z.string().nullable(),
  isActive: z.boolean(),
  balance: z.string(),
})
export type CashAccountInfo = z.infer<typeof cashAccountSchema>

export const statementLineSchema = z.object({
  id: z.string(),
  accountId: z.string(),
  txDate: z.number().int(),
  description: z.string(),
  reference: z.string().nullable(),
  amount: z.string(),
  journalLineId: z.string().nullable(),
  matchedMemo: z.string().nullable(),
  matchedDate: z.number().int().nullable(),
})
export type StatementLineInfo = z.infer<typeof statementLineSchema>

export const bookLineSchema = z.object({
  journalLineId: z.string(),
  journalEntryId: z.string(),
  tsUtc: z.number().int(),
  memo: z.string(),
  refType: z.string().nullable(),
  refId: z.string().nullable(),
  amount: z.string(),
  statementLineId: z.string().nullable(),
})
export type BookLineInfo = z.infer<typeof bookLineSchema>

export const reconciliationSummarySchema = z.object({
  accountId: z.string(),
  asOf: z.number().int(),
  bookBalance: z.string(),
  unmatchedBook: z.object({ count: z.number().int(), total: z.string() }),
  unmatchedStatement: z.object({ count: z.number().int(), total: z.string() }),
  expectedStatementBalance: z.string(),
})
export type ReconciliationSummaryInfo = z.infer<typeof reconciliationSummarySchema>

const ok = <T extends z.ZodRawShape>(shape: T) =>
  z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }), moduleError])
const okEmpty = z.discriminatedUnion('ok', [z.object({ ok: z.literal(true) }), moduleError])
const range = { accountId: z.string().min(1), from: epoch.optional(), to: epoch.optional() }

export const bankChannels = {
  'cashAccounts:list': {
    channel: 'cashAccounts:list',
    description: 'List cash / bank accounts with their ledger balance as of today',
    requestSchema: z.object({ includeInactive: z.boolean().optional() }),
    responseSchema: ok({ asOf: epoch, accounts: z.array(cashAccountSchema) }),
  },
  'cashAccounts:create': {
    channel: 'cashAccounts:create',
    description: 'Add a cash or bank account (creates its 11xx ledger account)',
    requestSchema: z.object({
      name: z.string().min(1).max(120),
      kind: z.enum(['cash', 'bank']),
      bankName: z.string().max(120).nullable().optional(),
      accountNumber: z.string().max(60).nullable().optional(),
    }),
    responseSchema: ok({ account: cashAccountSchema }),
  },
  'cashAccounts:update': {
    channel: 'cashAccounts:update',
    description: 'Rename, edit bank details or (de)activate a cash / bank account',
    requestSchema: z.object({
      accountId: z.string().min(1),
      name: z.string().min(1).max(120).optional(),
      bankName: z.string().max(120).nullable().optional(),
      accountNumber: z.string().max(60).nullable().optional(),
      isActive: z.boolean().optional(),
    }),
    responseSchema: ok({ account: cashAccountSchema }),
  },
  'bank:importStatement': {
    channel: 'bank:importStatement',
    description: 'Import bank statement rows for one cash / bank account (duplicates skipped)',
    requestSchema: z.object({
      accountId: z.string().min(1),
      rows: z
        .array(
          z.object({
            date: epoch,
            description: z.string().max(300),
            reference: z.string().max(120).nullable().optional(),
            amount: decimal,
          })
        )
        .min(1)
        .max(5000),
    }),
    responseSchema: ok({
      importId: z.string(),
      imported: z.number().int(),
      duplicates: z.number().int(),
    }),
  },
  'bank:listStatement': {
    channel: 'bank:listStatement',
    description: 'Statement rows of an account (with what each is matched to)',
    requestSchema: z.object(range),
    responseSchema: ok({ lines: z.array(statementLineSchema) }),
  },
  'bank:listBookLines': {
    channel: 'bank:listBookLines',
    description: 'Ledger lines of a cash account to reconcile (voids left out)',
    requestSchema: z.object(range),
    responseSchema: ok({ lines: z.array(bookLineSchema) }),
  },
  'bank:autoMatch': {
    channel: 'bank:autoMatch',
    description: 'Match statement rows to ledger lines by amount and nearby date',
    requestSchema: z.object({ accountId: z.string().min(1) }),
    responseSchema: ok({ matched: z.number().int() }),
  },
  'bank:match': {
    channel: 'bank:match',
    description: 'Match one statement row to one ledger line (same amount)',
    requestSchema: z.object({
      statementLineId: z.string().min(1),
      journalLineId: z.string().min(1),
    }),
    responseSchema: okEmpty,
  },
  'bank:unmatch': {
    channel: 'bank:unmatch',
    description: 'Undo a statement match',
    requestSchema: z.object({ statementLineId: z.string().min(1) }),
    responseSchema: okEmpty,
  },
  'bank:recordFromStatement': {
    channel: 'bank:recordFromStatement',
    description: 'Book an unmatched statement row (fee, interest) against an account and match it',
    requestSchema: z.object({
      statementLineId: z.string().min(1),
      counterAccountId: z.string().min(1),
      memo: z.string().max(300).optional(),
    }),
    responseSchema: ok({ journalEntryId: z.string() }),
  },
  'bank:deleteStatementLine': {
    channel: 'bank:deleteStatementLine',
    description: 'Delete an unmatched statement row',
    requestSchema: z.object({ statementLineId: z.string().min(1) }),
    responseSchema: okEmpty,
  },
  'bank:summary': {
    channel: 'bank:summary',
    description: 'Reconciliation position of an account as of a date',
    requestSchema: z.object({ accountId: z.string().min(1), asOf: epoch }),
    responseSchema: ok({ summary: reconciliationSummarySchema }),
  },
} as const
