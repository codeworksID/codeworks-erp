/**
 * Electron-free IPC handlers for the B2 (Phase 1) channels: GL / sales /
 * tax reports, inventory operations, users, company profile,
 * attachments and notifications.
 *
 * Each handler takes the zod-parsed request, calls the service, and
 * returns the shared response shape from `src/shared/ipc.ts`. Service
 * errors become a stable `{ ok: false, code, message }` envelope via
 * `toB2Error`. Electron APIs (userData path, dialogs, shell) are passed
 * in through `B2Deps`, so tests drive these functions directly.
 */
import { ZodError } from 'zod'
import type {
  AttachmentsAddResponse,
  AttachmentsIdRequest,
  AttachmentsListResponse,
  AttachmentsOkResponse,
  AttachmentsTargetRequest,
  B2Error,
  CompanyGetResponse,
  CompanyUpdateResponse,
  InventoryAdjustmentResponse,
  InventoryCreateAdjustmentRequest,
  InventoryCreateTransferRequest,
  InventoryCreateWarehouseRequest,
  InventoryDeleteTransferResponse,
  InventoryGetAdjustmentResponse,
  InventoryGetStockCardRequest,
  InventoryGetStockCardResponse,
  InventoryGetTransferResponse,
  InventoryIdRequest,
  InventoryListAdjustmentsResponse,
  InventoryListDocsRequest,
  InventoryListTransfersResponse,
  InventoryListWarehousesResponse,
  InventoryTransferResponse,
  InventoryUpdateAdjustmentRequest,
  InventoryUpdateTransferRequest,
  InventoryUpdateWarehouseRequest,
  InventoryWarehouseResponse,
  NotificationsListResponse,
  ReportsAgingByPartyRequest,
  ReportsAgingByPartyResponse,
  ReportsBalanceSheetRequest,
  ReportsBalanceSheetResponse,
  ReportsCashFlowResponse,
  ReportsDashboardSummaryResponse,
  ReportsExportEfakturResponse,
  ReportsGeneralLedgerRequest,
  ReportsGeneralLedgerResponse,
  ReportsPartyResponse,
  ReportsPpnSummaryResponse,
  ReportsProfitLossRequest,
  ReportsProfitLossResponse,
  ReportsRangeRequest,
  ReportsSalesByItemResponse,
  ReportsSalesByPeriodRequest,
  ReportsSalesByPeriodResponse,
  UsersCreateRequest,
  UsersListResponse,
  UsersResetPasswordRequest,
  UsersUpdateRequest,
  UsersUserResponse,
} from '../../shared/ipc'
import { getAgingByParty } from '../accounting/aging-by-party'
import {
  getBalanceSheet,
  getCashFlow,
  getDashboardSummary,
  getGeneralLedger,
  getProfitLoss,
  ReportAccountNotFoundError,
} from '../accounting/reports'
import { AccountInactiveError, PeriodClosedError } from '../accounting/service'
import {
  type AttachmentDeps,
  AttachmentError,
  addAttachment,
  deleteAttachment,
  listAttachments,
  openAttachment,
} from '../attachments/service'
import { getCurrentActorUserId } from '../auth/actor-context'
import type { HashOptions } from '../auth/service'
import { getCompanyProfile, updateCompanyProfile } from '../company/service'
import {
  createAdjustment,
  createTransfer,
  createWarehouse,
  deleteTransfer,
  getAdjustment,
  getStockCard,
  getTransfer,
  InventoryOpError,
  listAdjustments,
  listTransfers,
  listWarehouses,
  postAdjustment,
  postTransfer,
  updateAdjustment,
  updateTransfer,
  updateWarehouse,
} from '../inventory/operations'
import { InsufficientStockError } from '../inventory/service'
import { listNotifications } from '../notifications/service'
import {
  getPpnSummary,
  getPurchasesBySupplier,
  getSalesByCustomer,
  getSalesByItem,
  getSalesByPeriod,
} from '../reports/business'
import { exportEfaktur } from '../reports/efaktur'
import { StockLotError } from '../stock/lots'
import {
  createManagedUser,
  listUsers,
  resetManagedUserPassword,
  UserManagementError,
  updateManagedUser,
} from '../users/service'

export interface B2Deps extends AttachmentDeps {
  /** Argon2 cost override (tests only). */
  hashOptions?: HashOptions
}

/** Map any service error to the stable B2 error envelope. */
export function toB2Error(err: unknown): B2Error {
  if (err instanceof StockLotError) return { ok: false, code: err.code, message: err.message }
  if (err instanceof InventoryOpError) return { ok: false, code: err.code, message: err.message }
  if (err instanceof InsufficientStockError) {
    return { ok: false, code: 'INVENTORY_INSUFFICIENT_STOCK', message: err.message }
  }
  if (err instanceof PeriodClosedError) {
    return { ok: false, code: 'PERIOD_CLOSED', message: err.message }
  }
  if (err instanceof AccountInactiveError) {
    return { ok: false, code: 'ACCOUNT_INACTIVE', message: err.message }
  }
  if (err instanceof UserManagementError) {
    return {
      ok: false,
      code: err.code,
      message: err.message,
      ...(err.detail !== undefined ? { detail: err.detail } : {}),
    }
  }
  if (err instanceof AttachmentError) return { ok: false, code: err.code, message: err.message }
  if (err instanceof ReportAccountNotFoundError) {
    return { ok: false, code: 'REPORTS_ACCOUNT_NOT_FOUND', message: err.message }
  }
  if (err instanceof ZodError) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    }
  }
  const message = err instanceof Error ? err.message : String(err)
  if (/item_not_found/.test(message)) return { ok: false, code: 'INVENTORY_NOT_FOUND', message }
  return { ok: false, code: 'INTERNAL_ERROR', message }
}

function attempt<T>(fn: () => T): T | B2Error {
  try {
    return fn()
  } catch (err) {
    return toB2Error(err)
  }
}

async function attemptAsync<T>(fn: () => Promise<T>): Promise<T | B2Error> {
  try {
    return await fn()
  } catch (err) {
    return toB2Error(err)
  }
}

// ── Reports ───────────────────────────────────────────────────────────────

export function handleReportsProfitLoss(r: ReportsProfitLossRequest): ReportsProfitLossResponse {
  return attempt(() => ({ ok: true as const, report: getProfitLoss(r) }))
}

export function handleReportsBalanceSheet(
  r: ReportsBalanceSheetRequest
): ReportsBalanceSheetResponse {
  return attempt(() => ({ ok: true as const, report: getBalanceSheet(r) }))
}

export function handleReportsCashFlow(r: ReportsRangeRequest): ReportsCashFlowResponse {
  return attempt(() => ({ ok: true as const, report: getCashFlow(r) }))
}

export function handleReportsGeneralLedger(
  r: ReportsGeneralLedgerRequest
): ReportsGeneralLedgerResponse {
  return attempt(() => ({ ok: true as const, report: getGeneralLedger(r) }))
}

export function handleReportsSalesByCustomer(r: ReportsRangeRequest): ReportsPartyResponse {
  return attempt(() => ({ ok: true as const, report: getSalesByCustomer(r) }))
}

export function handleReportsPurchasesBySupplier(r: ReportsRangeRequest): ReportsPartyResponse {
  return attempt(() => ({ ok: true as const, report: getPurchasesBySupplier(r) }))
}

export function handleReportsSalesByItem(r: ReportsRangeRequest): ReportsSalesByItemResponse {
  return attempt(() => ({ ok: true as const, report: getSalesByItem(r) }))
}

export function handleReportsSalesByPeriod(
  r: ReportsSalesByPeriodRequest
): ReportsSalesByPeriodResponse {
  return attempt(() => ({ ok: true as const, report: getSalesByPeriod(r) }))
}

export function handleReportsAgingByParty(
  r: ReportsAgingByPartyRequest
): ReportsAgingByPartyResponse {
  return attempt(() => ({ ok: true as const, report: getAgingByParty(r) }))
}

export function handleReportsPpnSummary(r: ReportsRangeRequest): ReportsPpnSummaryResponse {
  return attempt(() => ({ ok: true as const, report: getPpnSummary(r) }))
}

export function handleReportsExportEfaktur(
  r: ReportsRangeRequest,
  deps: Pick<B2Deps, 'userDataPath'>
): ReportsExportEfakturResponse {
  return attempt(() => exportEfaktur(r, deps.userDataPath))
}

export function handleReportsDashboardSummary(
  r: ReportsRangeRequest
): ReportsDashboardSummaryResponse {
  return attempt(() => ({ ok: true as const, summary: getDashboardSummary(r) }))
}

// ── Inventory operations ──────────────────────────────────────────────────

export function handleInventoryListWarehouses(): InventoryListWarehousesResponse {
  return { ok: true, warehouses: listWarehouses() }
}

export function handleInventoryCreateWarehouse(
  r: InventoryCreateWarehouseRequest
): InventoryWarehouseResponse {
  return attempt(() => ({ ok: true as const, warehouse: createWarehouse(r) }))
}

export function handleInventoryUpdateWarehouse(
  r: InventoryUpdateWarehouseRequest
): InventoryWarehouseResponse {
  return attempt(() => ({ ok: true as const, warehouse: updateWarehouse(r) }))
}

export function handleInventoryCreateAdjustment(
  r: InventoryCreateAdjustmentRequest
): InventoryAdjustmentResponse {
  return attempt(() => ({ ok: true as const, adjustment: createAdjustment(r) }))
}

export function handleInventoryUpdateAdjustment(
  r: InventoryUpdateAdjustmentRequest
): InventoryAdjustmentResponse {
  return attempt(() => ({ ok: true as const, adjustment: updateAdjustment(r) }))
}

export function handleInventoryPostAdjustment(r: InventoryIdRequest): InventoryAdjustmentResponse {
  return attempt(() => ({ ok: true as const, adjustment: postAdjustment(r) }))
}

export function handleInventoryListAdjustments(
  r: InventoryListDocsRequest
): InventoryListAdjustmentsResponse {
  return { ok: true, adjustments: listAdjustments(r) }
}

export function handleInventoryGetAdjustment(
  r: InventoryIdRequest
): InventoryGetAdjustmentResponse {
  return { ok: true, adjustment: getAdjustment(r.id) }
}

export function handleInventoryCreateTransfer(
  r: InventoryCreateTransferRequest
): InventoryTransferResponse {
  return attempt(() => ({ ok: true as const, transfer: createTransfer(r) }))
}

export function handleInventoryPostTransfer(r: InventoryIdRequest): InventoryTransferResponse {
  return attempt(() => ({ ok: true as const, transfer: postTransfer(r) }))
}

export function handleInventoryUpdateTransfer(
  r: InventoryUpdateTransferRequest
): InventoryTransferResponse {
  return attempt(() => {
    // Spread so optional props stay optional (the underlying service type
    // forbids `undefined` under exactOptionalPropertyTypes; we never pass it
    // because the request schema only sets keys when the user provided them).
    const input = { id: r.id } as Parameters<typeof updateTransfer>[0]
    if (r.fromWarehouseId !== undefined) input.fromWarehouseId = r.fromWarehouseId
    if (r.toWarehouseId !== undefined) input.toWarehouseId = r.toWarehouseId
    if (r.note !== undefined) input.note = r.note
    if (r.lines !== undefined) input.lines = r.lines
    return { ok: true as const, transfer: updateTransfer(input) }
  })
}

export function handleInventoryDeleteTransfer(
  r: InventoryIdRequest
): InventoryDeleteTransferResponse {
  return attempt(() => {
    deleteTransfer(r)
    return { ok: true as const }
  })
}

export function handleInventoryListTransfers(
  r: InventoryListDocsRequest
): InventoryListTransfersResponse {
  return { ok: true, transfers: listTransfers(r) }
}

export function handleInventoryGetTransfer(r: InventoryIdRequest): InventoryGetTransferResponse {
  return { ok: true, transfer: getTransfer(r.id) }
}

export function handleInventoryGetStockCard(
  r: InventoryGetStockCardRequest
): InventoryGetStockCardResponse {
  return attempt(() => ({ ok: true as const, card: getStockCard(r) }))
}

// ── Users (admin) ─────────────────────────────────────────────────────────

export function handleUsersList(): UsersListResponse {
  return { ok: true, users: listUsers() }
}

export function handleUsersCreate(
  r: UsersCreateRequest,
  deps: Pick<B2Deps, 'hashOptions'> = {}
): Promise<UsersUserResponse> {
  return attemptAsync(async () => ({
    ok: true as const,
    user: await createManagedUser(
      {
        username: r.username,
        displayName: r.displayName ?? null,
        password: r.password,
        role: r.role,
      },
      ...(deps.hashOptions ? [deps.hashOptions] : [])
    ),
  }))
}

export function handleUsersUpdate(r: UsersUpdateRequest): UsersUserResponse {
  return attempt(() => ({ ok: true as const, user: updateManagedUser(r) }))
}

export function handleUsersResetPassword(
  r: UsersResetPasswordRequest,
  deps: Pick<B2Deps, 'hashOptions'> = {}
): Promise<UsersUserResponse> {
  return attemptAsync(async () => ({
    ok: true as const,
    user: await resetManagedUserPassword(r, ...(deps.hashOptions ? [deps.hashOptions] : [])),
  }))
}

// ── Company profile ───────────────────────────────────────────────────────

export function handleCompanyGet(): CompanyGetResponse {
  return { ok: true, profile: getCompanyProfile() }
}

/**
 * True when a profile ZodError came from the ID-only NPWP / NITKU rules,
 * which the company service runs only while the country is ID (design D6).
 * Every other issue keeps the generic `INVALID_INPUT` envelope.
 */
function isIndonesiaIdentifierIssue(err: ZodError): boolean {
  const field = err.issues[0]?.path[0]
  return field === 'npwp' || field === 'nitku'
}

export function handleCompanyUpdate(r: unknown): CompanyUpdateResponse {
  try {
    return { ok: true as const, profile: updateCompanyProfile(r) }
  } catch (err) {
    // A malformed NPWP / NITKU under ID answers the same envelope the IPC
    // gate gives it; every other validation failure falls through to the
    // previous INVALID_INPUT mapping (design D6).
    if (err instanceof ZodError && isIndonesiaIdentifierIssue(err)) {
      return {
        ok: false,
        code: 'IPC_VALIDATION_FAILED',
        message: `IPC payload failed schema validation for channel "company:update" (${
          err.issues[0]?.message ?? 'no detail'
        })`,
      }
    }
    return toB2Error(err)
  }
}

// ── Attachments ───────────────────────────────────────────────────────────

export function handleAttachmentsAdd(
  r: AttachmentsTargetRequest,
  deps: AttachmentDeps
): Promise<AttachmentsAddResponse> {
  return attemptAsync(async () => ({ ok: true as const, attachment: await addAttachment(r, deps) }))
}

export function handleAttachmentsList(r: AttachmentsTargetRequest): AttachmentsListResponse {
  return attempt(() => ({ ok: true as const, attachments: listAttachments(r) }))
}

export function handleAttachmentsOpen(
  r: AttachmentsIdRequest,
  deps: AttachmentDeps
): Promise<AttachmentsOkResponse> {
  return attemptAsync(async () => {
    await openAttachment(r.id, deps)
    return { ok: true as const }
  })
}

export function handleAttachmentsDelete(
  r: AttachmentsIdRequest,
  deps: Pick<AttachmentDeps, 'userDataPath'>
): AttachmentsOkResponse {
  return attempt(() => {
    deleteAttachment(r.id, deps.userDataPath)
    return { ok: true as const }
  })
}

// ── Notifications ─────────────────────────────────────────────────────────

export async function handleNotificationsList(): Promise<NotificationsListResponse> {
  const now = Math.floor(Date.now() / 1000)
  const userId = getCurrentActorUserId()
  return { ok: true, generatedAt: now, notifications: listNotifications({ now, userId }) }
}

// ── Router ────────────────────────────────────────────────────────────────

/** Returned by `routeB2Channel` when the channel is not a B2 channel. */
export const NOT_B2_CHANNEL: unique symbol = Symbol('NOT_B2_CHANNEL')

/**
 * Route one already-validated request. Returns `NOT_B2_CHANNEL` for any
 * other channel so the main dispatcher falls through to its own switch.
 */
export function routeB2Channel(
  channel: string,
  data: unknown,
  deps: () => B2Deps
): unknown | typeof NOT_B2_CHANNEL {
  // biome-ignore lint/suspicious/noExplicitAny: data was zod-validated against this channel's schema.
  const d = data as any
  switch (channel) {
    case 'reports:profitLoss':
      return handleReportsProfitLoss(d)
    case 'reports:balanceSheet':
      return handleReportsBalanceSheet(d)
    case 'reports:cashFlow':
      return handleReportsCashFlow(d)
    case 'reports:generalLedger':
      return handleReportsGeneralLedger(d)
    case 'reports:salesByCustomer':
      return handleReportsSalesByCustomer(d)
    case 'reports:salesByItem':
      return handleReportsSalesByItem(d)
    case 'reports:salesByPeriod':
      return handleReportsSalesByPeriod(d)
    case 'reports:purchasesBySupplier':
      return handleReportsPurchasesBySupplier(d)
    case 'reports:agingByParty':
      return handleReportsAgingByParty(d)
    case 'reports:ppnSummary':
      return handleReportsPpnSummary(d)
    case 'reports:exportEfaktur':
      return handleReportsExportEfaktur(d, deps())
    case 'reports:dashboardSummary':
      return handleReportsDashboardSummary(d)
    case 'inventory:listWarehouses':
      return handleInventoryListWarehouses()
    case 'inventory:createWarehouse':
      return handleInventoryCreateWarehouse(d)
    case 'inventory:updateWarehouse':
      return handleInventoryUpdateWarehouse(d)
    case 'inventory:createAdjustment':
      return handleInventoryCreateAdjustment(d)
    case 'inventory:updateAdjustment':
      return handleInventoryUpdateAdjustment(d)
    case 'inventory:postAdjustment':
      return handleInventoryPostAdjustment(d)
    case 'inventory:listAdjustments':
      return handleInventoryListAdjustments(d)
    case 'inventory:getAdjustment':
      return handleInventoryGetAdjustment(d)
    case 'inventory:createTransfer':
      return handleInventoryCreateTransfer(d)
    case 'inventory:updateTransfer':
      return handleInventoryUpdateTransfer(d)
    case 'inventory:deleteTransfer':
      return handleInventoryDeleteTransfer(d)
    case 'inventory:postTransfer':
      return handleInventoryPostTransfer(d)
    case 'inventory:listTransfers':
      return handleInventoryListTransfers(d)
    case 'inventory:getTransfer':
      return handleInventoryGetTransfer(d)
    case 'inventory:getStockCard':
      return handleInventoryGetStockCard(d)
    case 'users:list':
      return handleUsersList()
    case 'users:create':
      return handleUsersCreate(d, deps())
    case 'users:update':
      return handleUsersUpdate(d)
    case 'users:resetPassword':
      return handleUsersResetPassword(d, deps())
    case 'company:get':
      return handleCompanyGet()
    case 'company:update':
      return handleCompanyUpdate(d)
    case 'attachments:add':
      return handleAttachmentsAdd(d, deps())
    case 'attachments:list':
      return handleAttachmentsList(d)
    case 'attachments:open':
      return handleAttachmentsOpen(d, deps())
    case 'attachments:delete':
      return handleAttachmentsDelete(d, deps())
    case 'notifications:list':
      return handleNotificationsList()
    default:
      return NOT_B2_CHANNEL
  }
}
