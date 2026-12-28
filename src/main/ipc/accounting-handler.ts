/**
 * Electron-free accounting IPC handlers (plan todo 22).
 *
 * Mirrors the `sales-handler` / `purchasing-handler` pattern: each
 * handler translates a renderer `window.api` call into an
 * accounting service call and projects the result into the SHARED
 * IPC response shape declared in `src/shared/ipc.ts`. No `electron`
 * import — tests call these directly against a real `:memory:` DB.
 *
 * The keystone invariant (Σdebit === Σcredit per currency) is enforced
 * inside `postJournalEntry` (not at the handler boundary) — the handler
 * just translates the typed Error subclasses into a stable `code`
 * string the renderer can map to a red-border / alert UX.
 */
import type {
  AccountingClosePeriodRequest,
  AccountingClosePeriodResponse,
  AccountingCreateAccountRequest,
  AccountingCreateAccountResponse,
  AccountingDeactivateAccountRequest,
  AccountingDeactivateAccountResponse,
  AccountingError,
  AccountingGetAccountBalanceRequest,
  AccountingGetAccountBalanceResponse,
  AccountingGetApagingsRequest,
  AccountingGetApagingsResponse,
  AccountingGetAragingsRequest,
  AccountingGetAragingsResponse,
  AccountingGetClosedPeriodResponse,
  AccountingGetJournalEntryRequest,
  AccountingGetJournalEntryResponse,
  AccountingGetTrialBalanceRequest,
  AccountingGetTrialBalanceResponse,
  AccountingListAccountsRequest,
  AccountingListAccountsResponse,
  AccountingListJournalEntriesRequest,
  AccountingListJournalEntriesResponse,
  AccountingPostJournalEntryRequest,
  AccountingPostJournalEntryResponse,
  AccountingUpdateAccountRequest,
  AccountingUpdateAccountResponse,
  AccountingUpdateJournalEntryRequest,
  AccountingUpdateJournalEntryResponse,
} from '../../shared/ipc'
import {
  AccountCodeExistsError,
  AccountInactiveError,
  AccountNotFoundError,
  closePeriod,
  createAccount,
  deactivateAccount,
  getAccountBalance,
  getAPAgingsFromJournal,
  getARAgingsFromJournal,
  getClosedThroughDate,
  getJournalEntry,
  getTrialBalance,
  InvalidAccountTypeError,
  InvalidLineAmountError,
  isSystemRefType,
  JournalEntryImmutableError,
  LineMustBeSingleSidedError,
  listAccounts,
  listJournalEntries,
  listJournalEntriesForDocument,
  PeriodClosedError,
  type PostJournalEntryLineInput,
  postJournalEntry,
  UnbalancedJournalError,
  updateAccount,
  updateJournalEntry,
} from '../accounting/service'
import { resolveLockedRate } from '../fx/rates'
import { baseCurrency } from '../region/service'

/**
 * Map accounting-service errors into the stable `ACCOUNTING_*` code
 * enum. Unknown errors fall through to `ACCOUNTING_INVALID_INPUT` so
 * the handler always returns a typed envelope (no thrown errors).
 */
function toAccountingError(err: unknown): AccountingError | null {
  if (!(err instanceof Error)) return null
  if (err instanceof AccountCodeExistsError) {
    return { ok: false, code: 'ACCOUNTING_ACCOUNT_CODE_EXISTS', message: err.message }
  }
  if (err instanceof AccountNotFoundError) {
    return { ok: false, code: 'ACCOUNTING_ACCOUNT_NOT_FOUND', message: err.message }
  }
  if (err instanceof AccountInactiveError) {
    return { ok: false, code: 'ACCOUNTING_ACCOUNT_INACTIVE', message: err.message }
  }
  if (err instanceof UnbalancedJournalError) {
    return { ok: false, code: 'ACCOUNTING_UNBALANCED_JOURNAL', message: err.message }
  }
  if (err instanceof PeriodClosedError) {
    return { ok: false, code: 'ACCOUNTING_PERIOD_CLOSED', message: err.message }
  }
  if (err instanceof JournalEntryImmutableError) {
    return { ok: false, code: 'ACCOUNTING_ENTRY_IMMUTABLE', message: err.message }
  }
  if (err instanceof InvalidLineAmountError) {
    return { ok: false, code: 'ACCOUNTING_INVALID_INPUT', message: err.message }
  }
  if (err instanceof LineMustBeSingleSidedError) {
    return { ok: false, code: 'ACCOUNTING_LINE_MUST_BE_SINGLE_SIDED', message: err.message }
  }
  if (err instanceof InvalidAccountTypeError) {
    return { ok: false, code: 'ACCOUNTING_INVALID_ACCOUNT_TYPE', message: err.message }
  }
  return { ok: false, code: 'ACCOUNTING_INVALID_INPUT', message: err.message }
}

/**
 * Manual journal line: a foreign-currency line must carry a rate (to
 * the base currency) so balances / the trial balance can convert it —
 * an explicit `fxRateLocked` wins, else the newest fx_rates row at the
 * entry date; base-currency lines are pinned to rate 1.
 */
function manualLine(
  l: {
    accountId: string
    debit: string
    credit: string
    currencyCode: string
    fxRateLocked?: string | undefined
  },
  tsUtc: number | undefined
): PostJournalEntryLineInput {
  const rate =
    l.currencyCode === baseCurrency()
      ? '1'
      : resolveLockedRate(l.currencyCode, l.fxRateLocked ?? null, tsUtc)
  return {
    accountId: l.accountId,
    debit: l.debit,
    credit: l.credit,
    currencyCode: l.currencyCode,
    fxRateLocked: rate,
  }
}

export function handleAccountingListAccounts(
  request: AccountingListAccountsRequest
): AccountingListAccountsResponse {
  const accounts = listAccounts({
    ...(request.includeInactive !== undefined ? { includeInactive: request.includeInactive } : {}),
    ...(request.limit !== undefined ? { limit: request.limit } : {}),
    ...(request.offset !== undefined ? { offset: request.offset } : {}),
  })
  return { ok: true, accounts }
}

export function handleAccountingCreateAccount(
  request: AccountingCreateAccountRequest
): AccountingCreateAccountResponse {
  try {
    const account = createAccount({
      code: request.code,
      name: request.name,
      type: request.type,
      ...(request.parentId !== undefined ? { parentId: request.parentId } : {}),
      createdByUserId: null,
    })
    return { ok: true, account }
  } catch (err) {
    return (
      toAccountingError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handleAccountingUpdateAccount(
  request: AccountingUpdateAccountRequest
): AccountingUpdateAccountResponse {
  try {
    const account = updateAccount(request.id, {
      ...(request.name !== undefined ? { name: request.name } : {}),
      ...(request.type !== undefined ? { type: request.type } : {}),
      ...(request.parentId !== undefined ? { parentId: request.parentId } : {}),
    })
    return { ok: true, account }
  } catch (err) {
    return (
      toAccountingError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handleAccountingDeactivateAccount(
  request: AccountingDeactivateAccountRequest
): AccountingDeactivateAccountResponse {
  try {
    deactivateAccount(request.id)
    return { ok: true }
  } catch (err) {
    return (
      toAccountingError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handleAccountingPostJournalEntry(
  request: AccountingPostJournalEntryRequest
): AccountingPostJournalEntryResponse {
  if (isSystemRefType(request.refType)) {
    return {
      ok: false,
      code: 'ACCOUNTING_SYSTEM_REF_TYPE',
      message: `system_ref_type: '${request.refType}' entries are generated by documents and cannot be posted manually`,
    }
  }
  try {
    const entry = postJournalEntry({
      tsUtc: request.tsUtc,
      memo: request.memo,
      ...(request.refType !== undefined ? { refType: request.refType } : {}),
      ...(request.refId !== undefined ? { refId: request.refId } : {}),
      lines: request.lines.map((l) => manualLine(l, request.tsUtc)),
      postedByUserId: null,
    })
    return { ok: true, entry }
  } catch (err) {
    return (
      toAccountingError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handleAccountingUpdateJournalEntry(
  request: AccountingUpdateJournalEntryRequest
): AccountingUpdateJournalEntryResponse {
  try {
    const entry = updateJournalEntry({
      id: request.id,
      memo: request.memo,
      ...(request.tsUtc !== undefined ? { tsUtc: request.tsUtc } : {}),
      lines: request.lines.map((l) => manualLine(l, request.tsUtc)),
      actorUserId: null,
    })
    return { ok: true, entry }
  } catch (err) {
    return (
      toAccountingError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handleAccountingListJournalEntries(
  request: AccountingListJournalEntriesRequest
): AccountingListJournalEntriesResponse {
  if (request.document) {
    return { ok: true, entries: listJournalEntriesForDocument(request.document) }
  }
  const entries = listJournalEntries({
    ...(request.limit !== undefined ? { limit: request.limit } : {}),
    ...(request.offset !== undefined ? { offset: request.offset } : {}),
    ...(request.accountId !== undefined ? { accountId: request.accountId } : {}),
  })
  return { ok: true, entries }
}

export function handleAccountingGetJournalEntry(
  request: AccountingGetJournalEntryRequest
): AccountingGetJournalEntryResponse {
  const entry = getJournalEntry(request.id)
  return { ok: true, entry }
}

export function handleAccountingGetAccountBalance(
  request: AccountingGetAccountBalanceRequest
): AccountingGetAccountBalanceResponse {
  const balance = getAccountBalance(request.accountId, { asOf: request.asOf })
  return { ok: true, balance }
}

export function handleAccountingGetAragings(
  request: AccountingGetAragingsRequest
): AccountingGetAragingsResponse {
  const aging = getARAgingsFromJournal({ asOf: request.asOf })
  return { ok: true, aging }
}

export function handleAccountingGetApagings(
  request: AccountingGetApagingsRequest
): AccountingGetApagingsResponse {
  const aging = getAPAgingsFromJournal({ asOf: request.asOf })
  return { ok: true, aging }
}

export function handleAccountingGetTrialBalance(
  request: AccountingGetTrialBalanceRequest
): AccountingGetTrialBalanceResponse {
  const tb = getTrialBalance({ ...(request.asOf !== undefined ? { asOf: request.asOf } : {}) })
  return { ok: true, ...tb }
}

export function handleAccountingClosePeriod(
  request: AccountingClosePeriodRequest
): AccountingClosePeriodResponse {
  try {
    const closedThroughDate = closePeriod({ throughDate: request.closedThroughDate })
    return { ok: true, closedThroughDate }
  } catch (err) {
    return (
      toAccountingError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handleAccountingGetClosedPeriod(): AccountingGetClosedPeriodResponse {
  return { ok: true, closedThroughDate: getClosedThroughDate() }
}
