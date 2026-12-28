/**
 * Handlers for expense categories, claims and cash advances (`expenses:`).
 * Admin-only channels are refused by the gate; the others limit staff to
 * their own employee in the service.
 */
import {
  cancelExpenseClaim,
  decideExpenseClaim,
  deleteExpenseClaim,
  getExpenseClaim,
  issueEmployeeAdvance,
  listEmployeeAdvances,
  listExpenseCategories,
  listExpenseClaims,
  payExpenseClaim,
  returnEmployeeAdvance,
  saveExpenseCategory,
  saveExpenseClaim,
  submitExpenseClaim,
  voidEmployeeAdvance,
  voidExpenseClaim,
} from '../hr/expenses'

// biome-ignore lint/suspicious/noExplicitAny: each request was zod-validated against its channel.
type Req = any
type Wrap = (fn: (d: Req) => unknown) => unknown

export function expensesHandlers(wrap: Wrap): Record<string, unknown> {
  return {
    'expenses:listCategories': wrap((d: Req) => ({
      ok: true,
      categories: listExpenseCategories(d),
    })),
    'expenses:saveCategory': wrap((d: Req) => ({ ok: true, category: saveExpenseCategory(d) })),
    'expenses:listClaims': wrap((d: Req) => ({ ok: true, claims: listExpenseClaims(d) })),
    'expenses:getClaim': wrap((d: Req) => ({ ok: true, claim: getExpenseClaim(d.id) })),
    'expenses:saveClaim': wrap((d: Req) => ({ ok: true, claim: saveExpenseClaim(d) })),
    'expenses:deleteClaim': wrap((d: Req) => {
      deleteExpenseClaim(d.id)
      return { ok: true }
    }),
    'expenses:submitClaim': wrap((d: Req) => ({ ok: true, claim: submitExpenseClaim(d.id) })),
    'expenses:cancelClaim': wrap((d: Req) => ({ ok: true, claim: cancelExpenseClaim(d.id) })),
    'expenses:decideClaim': wrap((d: Req) => ({ ok: true, claim: decideExpenseClaim(d) })),
    'expenses:payClaim': wrap((d: Req) => ({ ok: true, claim: payExpenseClaim(d) })),
    'expenses:voidClaim': wrap((d: Req) => ({ ok: true, claim: voidExpenseClaim(d.id) })),
    'expenses:listAdvances': wrap((d: Req) => ({ ok: true, advances: listEmployeeAdvances(d) })),
    'expenses:issueAdvance': wrap((d: Req) => ({ ok: true, advance: issueEmployeeAdvance(d) })),
    'expenses:returnAdvance': wrap((d: Req) => ({ ok: true, advance: returnEmployeeAdvance(d) })),
    'expenses:voidAdvance': wrap((d: Req) => ({ ok: true, advance: voidEmployeeAdvance(d.id) })),
  }
}
