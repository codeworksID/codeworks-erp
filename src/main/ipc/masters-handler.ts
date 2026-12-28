/**
 * Electron-free masters IPC handlers (plan todo 21).
 *
 * Mirrors the `auth-handler` / `inventory-handler`
 * pattern: the handler translates a renderer `window.api` call into a
 * masters service call and projects the result into the SHARED IPC
 * response shape declared in `src/shared/ipc.ts`. No `electron`
 * import — tests call these functions directly against a real
 * `:memory:` DB.
 *
 * Save semantics: `saveCustomer` / `saveSupplier` are upserts — the
 * presence of `id` in the request picks create (no id) vs update
 * (id present). Soft-delete stamps `deleted_at`; the default list view
 * filters tombstones out.
 *
 * `created_by_user_id` is read from the active session in a later
 * wave (todo 25 AuthContext); V1 handlers accept it as an explicit
 * payload field (defaulting to `null` for the pre-auth window).
 */
import type {
  MastersGetCustomerSummaryRequest,
  MastersGetCustomerSummaryResponse,
  MastersGetSupplierSummaryRequest,
  MastersGetSupplierSummaryResponse,
  MastersListCustomersRequest,
  MastersListCustomersResponse,
  MastersListSuppliersRequest,
  MastersListSuppliersResponse,
  MastersSaveCustomerRequest,
  MastersSaveCustomerResponse,
  MastersSaveSupplierRequest,
  MastersSaveSupplierResponse,
  MastersSoftDeleteCustomerRequest,
  MastersSoftDeleteCustomerResponse,
  MastersSoftDeleteSupplierRequest,
  MastersSoftDeleteSupplierResponse,
} from '../../shared/ipc'
import {
  createCustomer,
  createSupplier,
  listCustomers,
  listSuppliers,
  softDeleteCustomer,
  softDeleteSupplier,
  updateCustomer,
  updateSupplier,
} from '../masters/service'
import { getSupplierSummary } from '../purchasing/statement'
import { getCustomerSummary } from '../sales/statement'

/** Structured error envelope shared by the masters handlers. */
export type MastersError = {
  ok: false
  code:
    | 'MASTERS_CUSTOMER_CODE_EXISTS'
    | 'MASTERS_SUPPLIER_CODE_EXISTS'
    | 'MASTERS_DUPLICATE_TAX_ID'
    | 'MASTERS_CUSTOMER_NOT_FOUND'
    | 'MASTERS_SUPPLIER_NOT_FOUND'
    | 'MASTERS_INVALID_INPUT'
  message: string
}

export function handleMastersListCustomers(
  request: MastersListCustomersRequest
): MastersListCustomersResponse {
  const customers = listCustomers({
    ...(request.limit !== undefined ? { limit: request.limit } : {}),
    ...(request.offset !== undefined ? { offset: request.offset } : {}),
    ...(request.includeDeleted !== undefined ? { includeDeleted: request.includeDeleted } : {}),
  })
  return { ok: true, customers }
}

export function handleMastersSaveCustomer(
  request: MastersSaveCustomerRequest
): MastersSaveCustomerResponse | MastersError {
  try {
    if (request.id) {
      const updated = updateCustomer(request.id, {
        code: request.code,
        name: request.name,
        ...(request.email !== undefined ? { email: request.email } : {}),
        ...(request.phone !== undefined ? { phone: request.phone } : {}),
        ...(request.address !== undefined ? { address: request.address } : {}),
        ...(request.defaultCurrency !== undefined
          ? { defaultCurrency: request.defaultCurrency }
          : {}),
        ...(request.taxId !== undefined ? { taxId: request.taxId } : {}),
        ...(request.paymentTermsDays !== undefined
          ? { paymentTermsDays: request.paymentTermsDays }
          : {}),
        ...customerTaxFields(request),
      })
      return { ok: true, customer: updated }
    }
    const created = createCustomer({
      code: request.code,
      name: request.name,
      ...(request.email !== undefined ? { email: request.email } : {}),
      ...(request.phone !== undefined ? { phone: request.phone } : {}),
      ...(request.address !== undefined ? { address: request.address } : {}),
      ...(request.defaultCurrency !== undefined
        ? { defaultCurrency: request.defaultCurrency }
        : {}),
      ...(request.taxId !== undefined ? { taxId: request.taxId } : {}),
      ...(request.paymentTermsDays !== undefined
        ? { paymentTermsDays: request.paymentTermsDays }
        : {}),
      ...customerTaxFields(request),
      createdByUserId: null,
    })
    return { ok: true, customer: created }
  } catch (err) {
    if (err instanceof Error) {
      if (/customer_code_exists/i.test(err.message)) {
        return { ok: false, code: 'MASTERS_CUSTOMER_CODE_EXISTS', message: err.message }
      }
      if (/duplicate_tax_id/i.test(err.message)) {
        return { ok: false, code: 'MASTERS_DUPLICATE_TAX_ID', message: err.message }
      }
      if (/customer_not_found/i.test(err.message)) {
        return { ok: false, code: 'MASTERS_CUSTOMER_NOT_FOUND', message: err.message }
      }
      if (
        /invalid_(payment_terms|tax_id_type|tax_country|nitku|ppn_collector)/i.test(err.message)
      ) {
        return { ok: false, code: 'MASTERS_INVALID_INPUT', message: err.message }
      }
    }
    throw err
  }
}

/** The Coretax buyer fields present on a save request (null clears). */
function customerTaxFields(request: MastersSaveCustomerRequest) {
  return {
    ...(request.taxIdType !== undefined ? { taxIdType: request.taxIdType } : {}),
    ...(request.taxCountry !== undefined ? { taxCountry: request.taxCountry } : {}),
    ...(request.nitku !== undefined ? { nitku: request.nitku } : {}),
    ...(request.ppnCollector !== undefined ? { ppnCollector: request.ppnCollector } : {}),
  }
}

export function handleMastersSoftDeleteCustomer(
  request: MastersSoftDeleteCustomerRequest
): MastersSoftDeleteCustomerResponse | MastersError {
  try {
    softDeleteCustomer(request.id)
    return { ok: true }
  } catch (err) {
    if (err instanceof Error && /customer_not_found/i.test(err.message)) {
      return { ok: false, code: 'MASTERS_CUSTOMER_NOT_FOUND', message: err.message }
    }
    throw err
  }
}

export function handleMastersListSuppliers(
  request: MastersListSuppliersRequest
): MastersListSuppliersResponse {
  const suppliers = listSuppliers({
    ...(request.limit !== undefined ? { limit: request.limit } : {}),
    ...(request.offset !== undefined ? { offset: request.offset } : {}),
    ...(request.includeDeleted !== undefined ? { includeDeleted: request.includeDeleted } : {}),
  })
  return { ok: true, suppliers }
}

export function handleMastersSaveSupplier(
  request: MastersSaveSupplierRequest
): MastersSaveSupplierResponse | MastersError {
  try {
    if (request.id) {
      const updated = updateSupplier(request.id, {
        code: request.code,
        name: request.name,
        ...(request.email !== undefined ? { email: request.email } : {}),
        ...(request.phone !== undefined ? { phone: request.phone } : {}),
        ...(request.address !== undefined ? { address: request.address } : {}),
        ...(request.defaultCurrency !== undefined
          ? { defaultCurrency: request.defaultCurrency }
          : {}),
        ...(request.taxId !== undefined ? { taxId: request.taxId } : {}),
        ...(request.paymentTermsDays !== undefined
          ? { paymentTermsDays: request.paymentTermsDays }
          : {}),
      })
      return { ok: true, supplier: updated }
    }
    const created = createSupplier({
      code: request.code,
      name: request.name,
      ...(request.email !== undefined ? { email: request.email } : {}),
      ...(request.phone !== undefined ? { phone: request.phone } : {}),
      ...(request.address !== undefined ? { address: request.address } : {}),
      ...(request.defaultCurrency !== undefined
        ? { defaultCurrency: request.defaultCurrency }
        : {}),
      ...(request.taxId !== undefined ? { taxId: request.taxId } : {}),
      ...(request.paymentTermsDays !== undefined
        ? { paymentTermsDays: request.paymentTermsDays }
        : {}),
      createdByUserId: null,
    })
    return { ok: true, supplier: created }
  } catch (err) {
    if (err instanceof Error) {
      if (/supplier_code_exists/i.test(err.message)) {
        return { ok: false, code: 'MASTERS_SUPPLIER_CODE_EXISTS', message: err.message }
      }
      if (/duplicate_tax_id/i.test(err.message)) {
        return { ok: false, code: 'MASTERS_DUPLICATE_TAX_ID', message: err.message }
      }
      if (/supplier_not_found/i.test(err.message)) {
        return { ok: false, code: 'MASTERS_SUPPLIER_NOT_FOUND', message: err.message }
      }
      if (/invalid_payment_terms/i.test(err.message)) {
        return { ok: false, code: 'MASTERS_INVALID_INPUT', message: err.message }
      }
    }
    throw err
  }
}

export function handleMastersSoftDeleteSupplier(
  request: MastersSoftDeleteSupplierRequest
): MastersSoftDeleteSupplierResponse | MastersError {
  try {
    softDeleteSupplier(request.id)
    return { ok: true }
  } catch (err) {
    if (err instanceof Error && /supplier_not_found/i.test(err.message)) {
      return { ok: false, code: 'MASTERS_SUPPLIER_NOT_FOUND', message: err.message }
    }
    throw err
  }
}

/** masters:getCustomerSummary — outstanding / overdue / open docs / last activity (base). */
export function handleMastersGetCustomerSummary(
  request: MastersGetCustomerSummaryRequest
): MastersGetCustomerSummaryResponse {
  try {
    return { ok: true, summary: getCustomerSummary(request.customerId) }
  } catch (err) {
    if (err instanceof Error && /customer_not_found/i.test(err.message)) {
      return { ok: false, code: 'MASTERS_CUSTOMER_NOT_FOUND', message: err.message }
    }
    throw err
  }
}

/** masters:getSupplierSummary — supplier mirror of getCustomerSummary. */
export function handleMastersGetSupplierSummary(
  request: MastersGetSupplierSummaryRequest
): MastersGetSupplierSummaryResponse {
  try {
    return { ok: true, summary: getSupplierSummary(request.supplierId) }
  } catch (err) {
    if (err instanceof Error && /supplier_not_found/i.test(err.message)) {
      return { ok: false, code: 'MASTERS_SUPPLIER_NOT_FOUND', message: err.message }
    }
    throw err
  }
}
