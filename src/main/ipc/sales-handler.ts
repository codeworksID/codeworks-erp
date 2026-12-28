/**
 * Electron-free sales IPC handlers (plan todo 19).
 *
 * Mirrors the `auth-handler` / `inventory-handler` / `masters-handler`
 * pattern: each handler translates a renderer `window.api` call into a
 * sales service call and projects the result into the SHARED IPC
 * response shape declared in `src/shared/ipc.ts`. No `electron` import
 * — tests call these directly against a real `:memory:` DB.
 *
 * Actor ids are never taken from the renderer: handlers pass `null`
 * and the service resolves `getCurrentActorUserId()` (set by the IPC
 * dispatcher's `runWithActor`).
 */
import type {
  SalesCreateCreditNoteRequest,
  SalesCreateCreditNoteResponse,
  SalesCreateInvoiceRequest,
  SalesCreateInvoiceResponse,
  SalesCreateOrderRequest,
  SalesCreateOrderResponse,
  SalesCreateQuoteRequest,
  SalesCreateQuoteResponse,
  SalesDeleteInvoiceRequest,
  SalesDeleteInvoiceResponse,
  SalesDeleteOrderRequest,
  SalesDeleteOrderResponse,
  SalesDeleteQuoteRequest,
  SalesDeleteQuoteResponse,
  SalesError,
  SalesGenerateInvoicePdfRequest,
  SalesGenerateInvoicePdfResponse,
  SalesGetAragingsRequest,
  SalesGetAragingsResponse,
  SalesGetCreditNoteRequest,
  SalesGetCreditNoteResponse,
  SalesGetCustomerStatementRequest,
  SalesGetCustomerStatementResponse,
  SalesGetInvoiceRequest,
  SalesGetInvoiceResponse,
  SalesGetOrderRequest,
  SalesGetOrderResponse,
  SalesGetQuoteRequest,
  SalesGetQuoteResponse,
  SalesGetReturnableLinesRequest,
  SalesGetReturnableLinesResponse,
  SalesListCreditNotesRequest,
  SalesListCreditNotesResponse,
  SalesListInvoicesRequest,
  SalesListInvoicesResponse,
  SalesListOpenInvoicesRequest,
  SalesListOpenInvoicesResponse,
  SalesListOrdersRequest,
  SalesListOrdersResponse,
  SalesListQuotesRequest,
  SalesListQuotesResponse,
  SalesPostCreditNoteRequest,
  SalesPostCreditNoteResponse,
  SalesPostInvoiceRequest,
  SalesPostInvoiceResponse,
  SalesRecordCustomerReceiptRequest,
  SalesRecordCustomerReceiptResponse,
  SalesRecordPaymentRequest,
  SalesRecordPaymentResponse,
  SalesUpdateInvoiceRequest,
  SalesUpdateInvoiceResponse,
  SalesUpdateOrderRequest,
  SalesUpdateOrderResponse,
  SalesUpdateOrderStatusRequest,
  SalesUpdateOrderStatusResponse,
  SalesUpdateQuoteRequest,
  SalesUpdateQuoteResponse,
  SalesUpdateQuoteStatusRequest,
  SalesUpdateQuoteStatusResponse,
  SalesVoidCreditNoteRequest,
  SalesVoidCreditNoteResponse,
  SalesVoidInvoiceRequest,
  SalesVoidInvoiceResponse,
  SalesVoidPaymentRequest,
  SalesVoidPaymentResponse,
} from '../../shared/ipc'
import { PeriodClosedError } from '../accounting/service'
import { FxRateMissingError } from '../fx/rates'
import { InsufficientStockError } from '../inventory/service'
import {
  createCreditNote,
  getCreditNote,
  getReturnableLines,
  listCreditNotes,
  postCreditNote,
  voidCreditNote,
} from '../sales/credit-notes'
import {
  createInvoice,
  createQuote,
  createSalesOrder,
  deleteInvoice,
  deleteQuote,
  deleteSalesOrder,
  generateInvoicePdf,
  getARAgings,
  getInvoice,
  getInvoiceLines,
  getQuote,
  getQuoteLines,
  getSalesOrder,
  getSalesOrderLines,
  InvalidStatusTransitionError,
  listInvoices,
  listOpenInvoices,
  listQuotes,
  listSalesOrders,
  OverpaymentError,
  postInvoice,
  recordCustomerReceipt,
  recordPayment,
  type SalesListOptions,
  updateInvoice,
  updateQuote,
  updateQuoteStatus,
  updateSalesOrder,
  updateSalesOrderStatus,
  voidInvoice,
  voidPayment,
} from '../sales/service'
import { getCustomerStatement } from '../sales/statement'
import { StockLotError } from '../stock/lots'
import { stripUndefined } from './strip-undefined'

/** Strip undefined keys from list filters (exactOptionalPropertyTypes). */
function listOptions(request: {
  limit?: number | undefined
  offset?: number | undefined
  status?: string[] | undefined
  customerId?: string | undefined
  from?: number | undefined
  to?: number | undefined
  overdueOnly?: boolean | undefined
  search?: string | undefined
}): SalesListOptions {
  const out: SalesListOptions = {}
  if (request.limit !== undefined) out.limit = request.limit
  if (request.offset !== undefined) out.offset = request.offset
  if (request.status !== undefined) out.status = request.status
  if (request.customerId !== undefined) out.customerId = request.customerId
  if (request.from !== undefined) out.from = request.from
  if (request.to !== undefined) out.to = request.to
  if (request.overdueOnly !== undefined) out.overdueOnly = request.overdueOnly
  if (request.search !== undefined) out.search = request.search
  return out
}

/** Run a service call, mapping known business errors to the sales envelope. */
function guard<T>(fn: () => T): T | SalesError {
  try {
    return fn()
  } catch (err) {
    const mapped = toSalesError(err)
    if (mapped) return mapped
    throw err
  }
}

export function toSalesError(err: unknown): SalesError | null {
  if (!(err instanceof Error)) return null
  if (err instanceof StockLotError) {
    return { ok: false, code: err.code as SalesError['code'], message: err.message }
  }
  if (err instanceof PeriodClosedError || /period_closed/i.test(err.message)) {
    return { ok: false, code: 'SALES_PERIOD_CLOSED', message: err.message }
  }
  if (err instanceof FxRateMissingError || /fx_rate_missing/i.test(err.message)) {
    return { ok: false, code: 'SALES_FX_RATE_MISSING', message: err.message }
  }
  if (/invoice_has_payments/i.test(err.message)) {
    return { ok: false, code: 'SALES_INVOICE_HAS_PAYMENTS', message: err.message }
  }
  if (/invoice_has_credit_notes/i.test(err.message)) {
    return { ok: false, code: 'SALES_INVOICE_HAS_CREDIT_NOTES', message: err.message }
  }
  if (/not_draft/i.test(err.message)) {
    return { ok: false, code: 'SALES_NOT_DRAFT', message: err.message }
  }
  if (/qty_exceeds_returnable/i.test(err.message)) {
    return { ok: false, code: 'SALES_RETURN_QTY_EXCEEDED', message: err.message }
  }
  if (err instanceof InsufficientStockError || /insufficient_stock/i.test(err.message)) {
    return { ok: false, code: 'SALES_INSUFFICIENT_STOCK', message: err.message }
  }
  if (err instanceof OverpaymentError || /overpayment/i.test(err.message)) {
    return { ok: false, code: 'SALES_OVERPAYMENT', message: err.message }
  }
  if (
    err instanceof InvalidStatusTransitionError ||
    /invalid_status_transition/i.test(err.message)
  ) {
    return { ok: false, code: 'SALES_INVALID_STATUS_TRANSITION', message: err.message }
  }
  if (/cannot void a paid invoice/i.test(err.message)) {
    return { ok: false, code: 'SALES_INVOICE_VOIDED', message: err.message }
  }
  if (/invoice_not_posted/i.test(err.message)) {
    return { ok: false, code: 'SALES_INVOICE_NOT_POSTED', message: err.message }
  }
  if (/invalid_tax_code/i.test(err.message)) {
    return { ok: false, code: 'SALES_INVALID_INPUT', message: err.message }
  }
  if (/not_found|invoice_has_no_lines/i.test(err.message)) {
    return { ok: false, code: 'SALES_NOT_FOUND', message: err.message }
  }
  return { ok: false, code: 'SALES_INVALID_INPUT', message: err.message }
}

export function handleSalesListQuotes(request: SalesListQuotesRequest): SalesListQuotesResponse {
  const quotes = listQuotes(listOptions(request))
  return { ok: true, quotes }
}

export function handleSalesCreateQuote(request: SalesCreateQuoteRequest): SalesCreateQuoteResponse {
  try {
    const quote = createQuote({
      customerId: request.customerId,
      currencyCode: request.currencyCode,
      ...(request.lines !== undefined ? { lines: request.lines } : {}),
      ...(request.subtotal !== undefined ? { subtotal: request.subtotal } : {}),
      ...(request.total !== undefined ? { total: request.total } : {}),
      ...(request.fxRateLockedAt !== undefined ? { fxRateLockedAt: request.fxRateLockedAt } : {}),
      ...(request.pricesIncludeTax !== undefined
        ? { pricesIncludeTax: request.pricesIncludeTax }
        : {}),
      createdByUserId: null,
    })
    return { ok: true, quote }
  } catch (err) {
    return (
      toSalesError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handleSalesUpdateQuoteStatus(
  request: SalesUpdateQuoteStatusRequest
): SalesUpdateQuoteStatusResponse {
  try {
    const quote = updateQuoteStatus(request.id, request.status)
    return { ok: true, quote }
  } catch (err) {
    return (
      toSalesError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handleSalesListOrders(request: SalesListOrdersRequest): SalesListOrdersResponse {
  const orders = listSalesOrders(listOptions(request))
  return { ok: true, orders }
}

export function handleSalesCreateOrder(request: SalesCreateOrderRequest): SalesCreateOrderResponse {
  try {
    const order = createSalesOrder({
      customerId: request.customerId,
      currencyCode: request.currencyCode,
      ...(request.lines !== undefined ? { lines: request.lines } : {}),
      ...(request.subtotal !== undefined ? { subtotal: request.subtotal } : {}),
      ...(request.total !== undefined ? { total: request.total } : {}),
      ...(request.fxRateLockedAt !== undefined ? { fxRateLockedAt: request.fxRateLockedAt } : {}),
      ...(request.pricesIncludeTax !== undefined
        ? { pricesIncludeTax: request.pricesIncludeTax }
        : {}),
      createdByUserId: null,
    })
    return { ok: true, order }
  } catch (err) {
    return (
      toSalesError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handleSalesUpdateOrderStatus(
  request: SalesUpdateOrderStatusRequest
): SalesUpdateOrderStatusResponse {
  try {
    const order = updateSalesOrderStatus(request.id, request.status)
    return { ok: true, order }
  } catch (err) {
    return (
      toSalesError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handleSalesCreateInvoice(
  request: SalesCreateInvoiceRequest
): SalesCreateInvoiceResponse {
  try {
    const invoice = createInvoice({
      customerId: request.customerId,
      currencyCode: request.currencyCode,
      ...(request.salesOrderId !== undefined ? { salesOrderId: request.salesOrderId } : {}),
      ...(request.salesQuoteId !== undefined ? { salesQuoteId: request.salesQuoteId } : {}),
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
    return { ok: true, invoice }
  } catch (err) {
    return (
      toSalesError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handleSalesListInvoices(
  request: SalesListInvoicesRequest
): SalesListInvoicesResponse {
  const invoices = listInvoices(listOptions(request))
  return { ok: true, invoices }
}

export function handleSalesGetInvoice(request: SalesGetInvoiceRequest): SalesGetInvoiceResponse {
  const invoice = getInvoice(request.id)
  if (!invoice) {
    return { ok: false, code: 'SALES_NOT_FOUND', message: `invoice_not_found: ${request.id}` }
  }
  return { ok: true, invoice, lines: getInvoiceLines(request.id) }
}

export function handleSalesPostInvoice(request: SalesPostInvoiceRequest): SalesPostInvoiceResponse {
  try {
    const invoice = postInvoice({ invoiceId: request.invoiceId, postedByUserId: null })
    return { ok: true, invoice }
  } catch (err) {
    return (
      toSalesError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handleSalesRecordPayment(
  request: SalesRecordPaymentRequest
): SalesRecordPaymentResponse {
  try {
    const payment = recordPayment({
      customerId: request.customerId,
      invoiceId: request.invoiceId,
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
    const invoice = getInvoice(request.invoiceId)
    if (!invoice) {
      return {
        ok: false,
        code: 'SALES_NOT_FOUND',
        message: `invoice_not_found: ${request.invoiceId}`,
      }
    }
    return { ok: true, payment, invoice }
  } catch (err) {
    return (
      toSalesError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handleSalesVoidInvoice(request: SalesVoidInvoiceRequest): SalesVoidInvoiceResponse {
  try {
    const invoice = voidInvoice({ invoiceId: request.invoiceId, voidedByUserId: null })
    return { ok: true, invoice }
  } catch (err) {
    return (
      toSalesError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

export function handleSalesGetARAgings(request: SalesGetAragingsRequest): SalesGetAragingsResponse {
  const aging = getARAgings({
    ...(request.asOf !== undefined ? { asOf: request.asOf } : {}),
  })
  return { ok: true, aging }
}

export function handleSalesGenerateInvoicePdf(
  request: SalesGenerateInvoicePdfRequest,
  deps: { userDataPath: string }
): SalesGenerateInvoicePdfResponse {
  return generateInvoicePdf(request.invoiceId, deps.userDataPath)
}

export function handleSalesGetQuote(request: SalesGetQuoteRequest): SalesGetQuoteResponse {
  const quote = getQuote(request.id)
  if (!quote) {
    return { ok: false, code: 'SALES_NOT_FOUND', message: `quote_not_found: ${request.id}` }
  }
  return { ok: true, quote, lines: getQuoteLines(request.id) }
}

export function handleSalesGetOrder(request: SalesGetOrderRequest): SalesGetOrderResponse {
  const order = getSalesOrder(request.id)
  if (!order) {
    return { ok: false, code: 'SALES_NOT_FOUND', message: `sales_order_not_found: ${request.id}` }
  }
  return { ok: true, order, lines: getSalesOrderLines(request.id) }
}

export function handleSalesVoidPayment(request: SalesVoidPaymentRequest): SalesVoidPaymentResponse {
  try {
    const { payment, invoice } = voidPayment({ paymentId: request.paymentId, voidedByUserId: null })
    return { ok: true, payment, invoice }
  } catch (err) {
    return (
      toSalesError(err) ??
      (() => {
        throw err
      })()
    )
  }
}

// ── Phase 1 (B1): draft editing, receipts, statements, credit notes ──────

export function handleSalesUpdateInvoice(
  request: SalesUpdateInvoiceRequest
): SalesUpdateInvoiceResponse {
  return guard(() => ({ ok: true as const, invoice: updateInvoice(stripUndefined(request)) }))
}

export function handleSalesDeleteInvoice(
  request: SalesDeleteInvoiceRequest
): SalesDeleteInvoiceResponse {
  return guard(() => {
    deleteInvoice(request.invoiceId)
    return { ok: true as const }
  })
}

export function handleSalesUpdateQuote(request: SalesUpdateQuoteRequest): SalesUpdateQuoteResponse {
  return guard(() => ({ ok: true as const, quote: updateQuote(stripUndefined(request)) }))
}

export function handleSalesUpdateOrder(request: SalesUpdateOrderRequest): SalesUpdateOrderResponse {
  return guard(() => ({ ok: true as const, order: updateSalesOrder(stripUndefined(request)) }))
}

export function handleSalesDeleteQuote(request: SalesDeleteQuoteRequest): SalesDeleteQuoteResponse {
  return guard(() => {
    deleteQuote({ id: request.id })
    return { ok: true as const }
  })
}

export function handleSalesDeleteOrder(request: SalesDeleteOrderRequest): SalesDeleteOrderResponse {
  return guard(() => {
    deleteSalesOrder({ id: request.id })
    return { ok: true as const }
  })
}

export function handleSalesRecordCustomerReceipt(
  request: SalesRecordCustomerReceiptRequest
): SalesRecordCustomerReceiptResponse {
  return guard(() => ({ ok: true as const, ...recordCustomerReceipt(stripUndefined(request)) }))
}

export function handleSalesListOpenInvoices(
  request: SalesListOpenInvoicesRequest
): SalesListOpenInvoicesResponse {
  return { ok: true, invoices: listOpenInvoices(request.customerId) }
}

export function handleSalesGetCustomerStatement(
  request: SalesGetCustomerStatementRequest
): SalesGetCustomerStatementResponse {
  return guard(() => ({ ok: true as const, statement: getCustomerStatement(request) }))
}

export function handleSalesCreateCreditNote(
  request: SalesCreateCreditNoteRequest
): SalesCreateCreditNoteResponse {
  return guard(() => ({ ok: true as const, creditNote: createCreditNote(stripUndefined(request)) }))
}

export function handleSalesPostCreditNote(
  request: SalesPostCreditNoteRequest
): SalesPostCreditNoteResponse {
  return guard(() => ({ ok: true as const, creditNote: postCreditNote(request.creditNoteId) }))
}

export function handleSalesVoidCreditNote(
  request: SalesVoidCreditNoteRequest
): SalesVoidCreditNoteResponse {
  return guard(() => ({ ok: true as const, creditNote: voidCreditNote(request.creditNoteId) }))
}

export function handleSalesListCreditNotes(
  request: SalesListCreditNotesRequest
): SalesListCreditNotesResponse {
  return { ok: true, creditNotes: listCreditNotes(request) }
}

export function handleSalesGetCreditNote(
  request: SalesGetCreditNoteRequest
): SalesGetCreditNoteResponse {
  const found = getCreditNote(request.id)
  if (!found) {
    return { ok: false, code: 'SALES_NOT_FOUND', message: `credit_note_not_found: ${request.id}` }
  }
  return { ok: true, ...found }
}

export function handleSalesGetReturnableLines(
  request: SalesGetReturnableLinesRequest
): SalesGetReturnableLinesResponse {
  return guard(() => ({ ok: true as const, lines: getReturnableLines(request.invoiceId) }))
}
