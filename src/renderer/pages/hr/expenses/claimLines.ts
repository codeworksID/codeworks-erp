/** The editable lines of a claim and what is sent for them. */
import { toDecimalSafe } from '@renderer/lib/format'
import type { ExpenseClaimLine, SaveClaimRequest } from '@shared/ipc-modules/expenses'
import Decimal from 'decimal.js'

export interface ClaimLineDraft {
  key: string
  expenseDate: string
  categoryId: string
  description: string
  amount: string
  taxCodeId: string
}

export const emptyLine = (expenseDate: string): ClaimLineDraft => ({
  key: crypto.randomUUID(),
  expenseDate,
  categoryId: '',
  description: '',
  amount: '',
  taxCodeId: '',
})

export const draftOf = (line: ExpenseClaimLine): ClaimLineDraft => ({
  key: line.id,
  expenseDate: line.expenseDate,
  categoryId: line.categoryId,
  description: line.description ?? '',
  amount: line.amount,
  taxCodeId: line.taxCodeId ?? '',
})

const isBlank = (line: ClaimLineDraft) =>
  line.categoryId === '' && line.amount === '' && line.description.trim() === ''

/** The filled lines, or null while one is incomplete or none is filled. */
export function linesToSend(lines: readonly ClaimLineDraft[]): SaveClaimRequest['lines'] | null {
  const filled = lines.filter((line) => !isBlank(line))
  const complete = filled.every(
    (line) => line.expenseDate !== '' && line.categoryId !== '' && toDecimalSafe(line.amount).gt(0)
  )
  if (!complete || filled.length === 0) return null
  return filled.map((line) => ({
    expenseDate: line.expenseDate,
    categoryId: line.categoryId,
    description: line.description.trim(),
    amount: line.amount,
    taxCodeId: line.taxCodeId || null,
  }))
}

export const sumOf = (amounts: readonly string[]): string =>
  amounts.reduce((sum, amount) => sum.plus(toDecimalSafe(amount)), new Decimal(0)).toFixed(4)
