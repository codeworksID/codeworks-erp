/**
 * Electron-free IPC handlers for recurring invoices (`recurring:*`) and
 * global search (`search:global`).
 */
import type {
  RecurringCreateRequest,
  RecurringCreateResponse,
  RecurringDeleteRequest,
  RecurringDeleteResponse,
  RecurringListRequest,
  RecurringListResponse,
  RecurringRunDueRequest,
  RecurringRunDueResponse,
  RecurringUpdateRequest,
  RecurringUpdateResponse,
  SearchGlobalRequest,
  SearchGlobalResponse,
} from '../../shared/ipc'
import {
  createRecurring,
  deleteRecurring,
  listRecurring,
  runDueRecurringInvoices,
  updateRecurring,
} from '../recurring/service'
import { globalSearch } from '../search/service'
import { stripUndefined } from './strip-undefined'

type RecurringError = {
  ok: false
  code: 'RECURRING_NOT_FOUND' | 'RECURRING_INVALID_INPUT'
  message: string
}

function guard<T>(fn: () => T): T | RecurringError {
  try {
    return fn()
  } catch (err) {
    if (!(err instanceof Error)) throw err
    if (/recurring_not_found/i.test(err.message)) {
      return { ok: false, code: 'RECURRING_NOT_FOUND', message: err.message }
    }
    return { ok: false, code: 'RECURRING_INVALID_INPUT', message: err.message }
  }
}

export function handleRecurringList(request: RecurringListRequest): RecurringListResponse {
  return { ok: true, templates: listRecurring(request) }
}

export function handleRecurringCreate(request: RecurringCreateRequest): RecurringCreateResponse {
  return guard(() => ({ ok: true as const, template: createRecurring(stripUndefined(request)) }))
}

export function handleRecurringUpdate(request: RecurringUpdateRequest): RecurringUpdateResponse {
  return guard(() => ({ ok: true as const, template: updateRecurring(stripUndefined(request)) }))
}

export function handleRecurringDelete(request: RecurringDeleteRequest): RecurringDeleteResponse {
  return guard(() => {
    deleteRecurring(request.id)
    return { ok: true as const }
  })
}

export function handleRecurringRunDue(request: RecurringRunDueRequest): RecurringRunDueResponse {
  return { ok: true, ...runDueRecurringInvoices(request) }
}

export function handleSearchGlobal(request: SearchGlobalRequest): SearchGlobalResponse {
  return { ok: true, groups: globalSearch(request) }
}
