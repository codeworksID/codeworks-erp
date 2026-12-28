/**
 * Electron-free purchasing IPC handlers (plan todo 20).
 *
 * Mirrors the `sales-handler` pattern: each handler translates a
 * renderer `window.api` call into a purchasing service call and
 * projects the result into the SHARED IPC response shape declared in
 * `src/shared/ipc.ts`. No `electron` import — tests call these
 * directly against a real `:memory:` DB.
 *
 * Actor ids are never taken from the renderer: handlers pass `null`
 * and the service resolves `getCurrentActorUserId()`.
 */
import type {
  PurchasingCreateDebitNoteRequest,
  PurchasingCreateDebitNoteResponse,
  PurchasingCreatePurchaseOrderRequest,
  PurchasingCreatePurchaseOrderResponse,
  PurchasingCreateVendorBillRequest,
  PurchasingCreateVendorBillResponse,
  PurchasingDeletePurchaseOrderRequest,
  PurchasingDeletePurchaseOrderResponse,
  PurchasingDeleteVendorBillRequest,
  PurchasingDeleteVendorBillResponse,
  PurchasingError,
  PurchasingGenerateBillPdfRequest,
  PurchasingGenerateBillPdfResponse,
  PurchasingGetApagingsRequest,
  PurchasingGetApagingsResponse,
  PurchasingGetDebitNoteRequest,
  PurchasingGetDebitNoteResponse,
  PurchasingGetPurchaseOrderRequest,
  PurchasingGetPurchaseOrderResponse,
  PurchasingGetReturnableLinesRequest,
  PurchasingGetReturnableLinesResponse,
  PurchasingGetSupplierStatementRequest,
  PurchasingGetSupplierStatementResponse,
  PurchasingGetVendorBillRequest,
  PurchasingGetVendorBillResponse,
  PurchasingListDebitNotesRequest,
  PurchasingListDebitNotesResponse,
  PurchasingListOpenBillsRequest,
  PurchasingListOpenBillsResponse,
  PurchasingListPurchaseOrdersRequest,
  PurchasingListPurchaseOrdersResponse,
  PurchasingListVendorBillsRequest,
  PurchasingListVendorBillsResponse,
  PurchasingPostDebitNoteRequest,
  PurchasingPostDebitNoteResponse,
  PurchasingPostVendorBillRequest,
  PurchasingPostVendorBillResponse,
  PurchasingRecordPaymentMadeRequest,
  PurchasingRecordPaymentMadeResponse,
  PurchasingRecordSupplierPaymentRequest,
  PurchasingRecordSupplierPaymentResponse,
  PurchasingUpdatePurchaseOrderRequest,
  PurchasingUpdatePurchaseOrderResponse,
  PurchasingUpdatePurchaseOrderStatusRequest,
  PurchasingUpdatePurchaseOrderStatusResponse,
  PurchasingUpdateVendorBillRequest,
  PurchasingUpdateVendorBillResponse,
  PurchasingVoidDebitNoteRequest,
  PurchasingVoidDebitNoteResponse,
  PurchasingVoidPaymentMadeRequest,
  PurchasingVoidPaymentMadeResponse,
  PurchasingVoidVendorBillRequest,
  PurchasingVoidVendorBillResponse,
} from '../../shared/ipc'
import { PeriodClosedError } from '../accounting/service'
import { FxRateMissingError } from '../fx/rates'
import { InsufficientStockError } from '../inventory/service'
import {
  createDebitNote,
  getDebitNote,
  getReturnableBillLines,
  listDebitNotes,
  postDebitNote,
  voidDebitNote,
} from '../purchasing/debit-notes'
import {
  createPurchaseOrder,
  createVendorBill,
  deletePurchaseOrder,
  deleteVendorBill,
  generateBillPdf,
  getAPAgings,
  getPurchaseOrder,
  getPurchaseOrderLines,
  getVendorBill,
  getVendorBillLines,
  InvalidStatusTransitionError,
  listOpenBills,
  listPurchaseOrders,
  listVendorBills,
  OverpaymentError,
  type PurchasingListOptions,
  postVendorBill,
  recordPaymentMade,
  recordSupplierPayment,
  updatePurchaseOrder,
  updatePurchaseOrderStatus,
  updateVendorBill,
  voidPaymentMade,
  voidVendorBill,
} from '../purchasing/service'
import { getSupplierStatement } from '../purchasing/statement'
import { StockLotError } from '../stock/lots'
import { stripUndefined } from './strip-undefined'

/** Strip undefined keys from list filters (exactOptionalPropertyTypes). */
function listOptions(request: {
  limit?: number | undefined
  offset?: number | undefined
  status?: string[] | undefined
  supplierId?: string | undefined
  from?: number | undefined
  to?: number | undefined
  overdueOnly?: boolean | undefined
  search?: string | undefined
}): PurchasingListOptions {
  return stripUndefined(request)
}

function guard<T>(fn: () => T): T | PurchasingError {
  try {
    return fn()
  } catch (err) {
    const mapped = toPurchasingError(err)
    if (mapped) return mapped
    throw err
  }
}

export function toPurchasingError(err: unknown): PurchasingError | null {
  if (!(err instanceof Error)) return null
  if (err instanceof StockLotError) {
    return { ok: false, code: err.code as PurchasingError['code'], message: err.message }
  }
  if (err instanceof PeriodClosedError || /period_closed/i.test(err.message)) {
    return { ok: false, code: 'PURCHASING_PERIOD_CLOSED', message: err.message }
  }
  if (err instanceof FxRateMissingError || /fx_rate_missing/i.test(err.message)) {
    return { ok: false, code: 'PURCHASING_FX_RATE_MISSING', message: err.message }
  }
  if (/vendor_bill_has_payments/i.test(err.message)) {
    return { ok: false, code: 'PURCHASING_BILL_HAS_PAYMENTS', message: err.message }
  }
  if (/vendor_bill_has_debit_notes/i.test(err.message)) {
    return { ok: false, code: 'PURCHASING_BILL_HAS_DEBIT_NOTES', message: err.message }
  }
  if (/not_draft/i.test(err.message)) {
    return { ok: false, code: 'PURCHASING_NOT_DRAFT', message: err.message }
  }
  if (/qty_exceeds_returnable/i.test(err.message)) {
    return { ok: false, code: 'PURCHASING_RETURN_QTY_EXCEEDED', message: err.message }
  }
  if (err instanceof InsufficientStockError || /insufficient_stock/i.test(err.message)) {
    return { ok: false, code: 'PURCHASING_INSUFFICIENT_STOCK', message: err.message }
  }
  if (err instanceof OverpaymentError || /overpayment/i.test(err.message)) {
    return { ok: false, code: 'PURCHASING_OVERPAYMENT', message: err.message }
  }
  if (
    err instanceof InvalidStatusTransitionError ||
    /invalid_status_transition/i.test(err.message)
  ) {
    return { ok: false, code: 'PURCHASING_INVALID_STATUS_TRANSITION', message: err.message }
  }
  if (/cannot void a paid bill/i.test(err.message)) {
    return { ok: false, code: 'PURCHASING_BILL_VOIDED', message: err.message }
  }
  if (/vendor_bill_not_posted/i.test(err.message)) {
    return { ok: false, code: 'PURCHASING_BILL_NOT_POSTED', message: err.message }
  }
  if (/not_found|vendor_bill_has_no_lines/i.test(err.message)) {
    return { ok: false, code: 'PURCHASING_NOT_FOUND', message: err.message }
  }
  return { ok: false, code: 'PURCHASING_INVALID_INPUT', message: err.message }
}

export function handlePurchasingListPurchaseOrders(
  request: PurchasingListPurchaseOrdersRequest
): PurchasingListPurchaseOrdersResponse {
  const purchaseOrders = listPurchaseOrders(listOptions(request))
  return { ok: true, purchaseOrders }
}

export function handlePurchasingCreatePurchaseOrder(
  request: PurchasingCreatePurchaseOrderRequest
): PurchasingCreatePurchaseOrderResponse {
  try {
    const purchaseOrder = createPurchaseOrder({
      supplierId: request.supplierId,
      currencyCode: request.currencyCode,
      ...(request.issuedAtUtc !== undefined ? { issuedAtUtc: request.issuedAtUtc } : {}),
      ...(request.lines !== undefined ? { lines: request.lines } : {}),
      ...(request.subtotal !== undefined ? { subtotal: request.subtotal } : {}),
      ...(request.total !== undefined ? { total: request.total } : {}),
      ...(request.fxRateLockedAt !== undefined ? { fxRateLockedAt: request.fxRateLockedAt } : {}),
      ...(request.pricesIncludeTax !== undefined
        ? { pricesIncludeTax: request.pricesIncludeTax }
        : {}),
      createdByUserId: null,
    })
    return { ok: true, purchaseOrder }
  } catch (err) {
    return (
      toPurchasingError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handlePurchasingUpdatePurchaseOrderStatus(
  request: PurchasingUpdatePurchaseOrderStatusRequest
): PurchasingUpdatePurchaseOrderStatusResponse {
  try {
    const purchaseOrder = updatePurchaseOrderStatus(request.id, request.status)
    return { ok: true, purchaseOrder }
  } catch (err) {
    return (
      toPurchasingError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handlePurchasingUpdatePurchaseOrder(
  request: PurchasingUpdatePurchaseOrderRequest
): PurchasingUpdatePurchaseOrderResponse {
  try {
    const purchaseOrder = updatePurchaseOrder({
      id: request.id,
      ...(request.supplierId ? { supplierId: request.supplierId } : {}),
      ...(request.currencyCode ? { currencyCode: request.currencyCode } : {}),
      ...(request.issuedAtUtc !== undefined ? { issuedAtUtc: request.issuedAtUtc } : {}),
      ...(request.lines !== undefined ? { lines: request.lines } : {}),
      ...(request.subtotal !== undefined ? { subtotal: request.subtotal } : {}),
      ...(request.total !== undefined ? { total: request.total } : {}),
      ...(request.pricesIncludeTax !== undefined
        ? { pricesIncludeTax: request.pricesIncludeTax }
        : {}),
    })
    return { ok: true, purchaseOrder }
  } catch (err) {
    return (
      toPurchasingError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handlePurchasingDeletePurchaseOrder(
  request: PurchasingDeletePurchaseOrderRequest
): PurchasingDeletePurchaseOrderResponse {
  try {
    deletePurchaseOrder(request.id)
    return { ok: true }
  } catch (err) {
    return (
      toPurchasingError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handlePurchasingCreateVendorBill(
  request: PurchasingCreateVendorBillRequest
): PurchasingCreateVendorBillResponse {
  try {
    const vendorBill = createVendorBill({
      supplierId: request.supplierId,
      currencyCode: request.currencyCode,
      ...(request.purchaseOrderId !== undefined
        ? { purchaseOrderId: request.purchaseOrderId }
        : {}),
      ...(request.fxRateLocked !== undefined ? { fxRateLocked: request.fxRateLocked } : {}),
      ...(request.fxRateLockedAt !== undefined ? { fxRateLockedAt: request.fxRateLockedAt } : {}),
      ...(request.issuedAtUtc !== undefined ? { issuedAtUtc: request.issuedAtUtc } : {}),
      ...(request.dueAtUtc !== undefined ? { dueAtUtc: request.dueAtUtc } : {}),
      ...(request.pricesIncludeTax !== undefined
        ? { pricesIncludeTax: request.pricesIncludeTax }
        : {}),
      lines: request.lines,
      createdByUserId: null,
    })
    return { ok: true, vendorBill }
  } catch (err) {
    return (
      toPurchasingError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handlePurchasingListVendorBills(
  request: PurchasingListVendorBillsRequest
): PurchasingListVendorBillsResponse {
  const vendorBills = listVendorBills(listOptions(request))
  return { ok: true, vendorBills }
}

export function handlePurchasingGetVendorBill(
  request: PurchasingGetVendorBillRequest
): PurchasingGetVendorBillResponse {
  const vendorBill = getVendorBill(request.id)
  if (!vendorBill) {
    return {
      ok: false,
      code: 'PURCHASING_NOT_FOUND',
      message: `vendor_bill_not_found: ${request.id}`,
    }
  }
  return { ok: true, vendorBill, lines: getVendorBillLines(request.id) }
}

export function handlePurchasingPostVendorBill(
  request: PurchasingPostVendorBillRequest
): PurchasingPostVendorBillResponse {
  try {
    const vendorBill = postVendorBill({ billId: request.billId, postedByUserId: null })
    return { ok: true, vendorBill }
  } catch (err) {
    return (
      toPurchasingError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handlePurchasingRecordPaymentMade(
  request: PurchasingRecordPaymentMadeRequest
): PurchasingRecordPaymentMadeResponse {
  try {
    const payment = recordPaymentMade({
      supplierId: request.supplierId,
      billId: request.billId,
      amount: request.amount,
      currencyCode: request.currencyCode,
      ...(request.method !== undefined ? { method: request.method } : {}),
      ...(request.reference !== undefined ? { reference: request.reference } : {}),
      ...(request.paidAtUtc !== undefined ? { paidAtUtc: request.paidAtUtc } : {}),
      ...(request.cashAccountCode !== undefined
        ? { cashAccountCode: request.cashAccountCode }
        : {}),
      paidByUserId: null,
    })
    const vendorBill = getVendorBill(request.billId)
    if (!vendorBill) {
      return {
        ok: false,
        code: 'PURCHASING_NOT_FOUND',
        message: `vendor_bill_not_found: ${request.billId}`,
      }
    }
    return { ok: true, payment, vendorBill }
  } catch (err) {
    return (
      toPurchasingError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handlePurchasingVoidVendorBill(
  request: PurchasingVoidVendorBillRequest
): PurchasingVoidVendorBillResponse {
  try {
    const vendorBill = voidVendorBill({ billId: request.billId, voidedByUserId: null })
    return { ok: true, vendorBill }
  } catch (err) {
    return (
      toPurchasingError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handlePurchasingGetAPAgings(
  request: PurchasingGetApagingsRequest
): PurchasingGetApagingsResponse {
  const aging = getAPAgings({
    ...(request.asOf !== undefined ? { asOf: request.asOf } : {}),
  })
  return { ok: true, aging }
}

export function handlePurchasingGenerateBillPdf(
  request: PurchasingGenerateBillPdfRequest,
  deps: { userDataPath: string }
): PurchasingGenerateBillPdfResponse {
  return generateBillPdf(request.billId, deps.userDataPath)
}

export function handlePurchasingGetPurchaseOrder(
  request: PurchasingGetPurchaseOrderRequest
): PurchasingGetPurchaseOrderResponse {
  const purchaseOrder = getPurchaseOrder(request.id)
  if (!purchaseOrder) {
    return {
      ok: false,
      code: 'PURCHASING_NOT_FOUND',
      message: `purchase_order_not_found: ${request.id}`,
    }
  }
  return { ok: true, purchaseOrder, lines: getPurchaseOrderLines(request.id) }
}

export function handlePurchasingVoidPaymentMade(
  request: PurchasingVoidPaymentMadeRequest
): PurchasingVoidPaymentMadeResponse {
  try {
    const { payment, vendorBill } = voidPaymentMade({
      paymentId: request.paymentId,
      voidedByUserId: null,
    })
    return { ok: true, payment, vendorBill }
  } catch (err) {
    return (
      toPurchasingError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

// ── Phase 1 (B1): draft editing, payments, statements, debit notes ───────

export function handlePurchasingUpdateVendorBill(
  request: PurchasingUpdateVendorBillRequest
): PurchasingUpdateVendorBillResponse {
  return guard(() => ({ ok: true as const, vendorBill: updateVendorBill(stripUndefined(request)) }))
}

export function handlePurchasingDeleteVendorBill(
  request: PurchasingDeleteVendorBillRequest
): PurchasingDeleteVendorBillResponse {
  return guard(() => {
    deleteVendorBill(request.billId)
    return { ok: true as const }
  })
}

export function handlePurchasingRecordSupplierPayment(
  request: PurchasingRecordSupplierPaymentRequest
): PurchasingRecordSupplierPaymentResponse {
  return guard(() => ({ ok: true as const, ...recordSupplierPayment(stripUndefined(request)) }))
}

export function handlePurchasingListOpenBills(
  request: PurchasingListOpenBillsRequest
): PurchasingListOpenBillsResponse {
  return { ok: true, vendorBills: listOpenBills(request.supplierId) }
}

export function handlePurchasingGetSupplierStatement(
  request: PurchasingGetSupplierStatementRequest
): PurchasingGetSupplierStatementResponse {
  return guard(() => ({ ok: true as const, statement: getSupplierStatement(request) }))
}

export function handlePurchasingCreateDebitNote(
  request: PurchasingCreateDebitNoteRequest
): PurchasingCreateDebitNoteResponse {
  return guard(() => ({ ok: true as const, debitNote: createDebitNote(stripUndefined(request)) }))
}

export function handlePurchasingPostDebitNote(
  request: PurchasingPostDebitNoteRequest
): PurchasingPostDebitNoteResponse {
  return guard(() => ({ ok: true as const, debitNote: postDebitNote(request.debitNoteId) }))
}

export function handlePurchasingVoidDebitNote(
  request: PurchasingVoidDebitNoteRequest
): PurchasingVoidDebitNoteResponse {
  return guard(() => ({ ok: true as const, debitNote: voidDebitNote(request.debitNoteId) }))
}

export function handlePurchasingListDebitNotes(
  request: PurchasingListDebitNotesRequest
): PurchasingListDebitNotesResponse {
  return { ok: true, debitNotes: listDebitNotes(request) }
}

export function handlePurchasingGetDebitNote(
  request: PurchasingGetDebitNoteRequest
): PurchasingGetDebitNoteResponse {
  const found = getDebitNote(request.id)
  if (!found) {
    return {
      ok: false,
      code: 'PURCHASING_NOT_FOUND',
      message: `debit_note_not_found: ${request.id}`,
    }
  }
  return { ok: true, ...found }
}

export function handlePurchasingGetReturnableLines(
  request: PurchasingGetReturnableLinesRequest
): PurchasingGetReturnableLinesResponse {
  return guard(() => ({ ok: true as const, lines: getReturnableBillLines(request.billId) }))
}
