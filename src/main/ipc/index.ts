/**
 * ERP Desktop — main-process IPC registration.
 *
 * Every channel declared in `@shared/ipc` must have a matching
 * `ipcMain.handle(...)` here. Handlers are placeholders for Wave 1 —
 * they validate the inbound payload with the matching Zod schema and
 * return a typed `{ ok: true }` envelope so the renderer can exercise
 * the full IPC + preload + contextBridge contract end-to-end.
 *
 * DB-touching handlers (auth/inventory CRUD) land in
 * later waves. This file is intentionally thin so the surface area
 * for a placeholder is tiny and easy to grep.
 *
 * The renderer NEVER imports `better-sqlite3` — that dependency is
 * main-only. The only path the renderer has into this module is via
 * `window.api` → `ipcRenderer.invoke(...)` → these handlers.
 */

import { join } from 'node:path'
import { app, dialog, ipcMain } from 'electron'
import { version as appVersion } from '../../../package.json'
import {
  type InventoryCreateItemRequest,
  type InventoryUpdateItemRequest,
  type IpcChannelDescriptor,
  type IpcValidationErr,
  type IpcValidationOk,
  ipcChannels,
  type TrashListRequest,
  type TrashRestoreRequest,
} from '../../shared/ipc'
import { createSenderUrlValidator, type GuardEvent, guardIpcHandler } from '../auth/ipc-policy'
import { sessionActor } from '../auth/service'
import { bindSession, clearSession, clearSessionsForToken } from '../auth/session-registry'
import { getDb } from '../db/connection'
import { handleFxListRates, handleFxQuote, handleFxRefresh, handleFxSetRate } from '../fx/handler'
import { getOnboardingStatus } from '../onboarding/service'
import {
  handleSequencesList,
  handleSequencesPeek,
  handleSequencesUpdate,
} from '../sequences/handler'
import { type UiLocale, writeUiLocale } from '../ui-locale'
import {
  handleAccountingClosePeriod,
  handleAccountingCreateAccount,
  handleAccountingDeactivateAccount,
  handleAccountingGetAccountBalance,
  handleAccountingGetApagings,
  handleAccountingGetAragings,
  handleAccountingGetClosedPeriod,
  handleAccountingGetJournalEntry,
  handleAccountingGetTrialBalance,
  handleAccountingListAccounts,
  handleAccountingListJournalEntries,
  handleAccountingPostJournalEntry,
  handleAccountingUpdateAccount,
  handleAccountingUpdateJournalEntry,
} from './accounting-handler'
import { handleAuditList, handleAuditListEntities } from './audit-handler'
import {
  handleAuthAutoLogin,
  handleAuthCreateInitialAdmin,
  handleAuthGetMode,
  handleAuthLock,
  handleAuthLogin,
  handleAuthLogout,
  handleAuthNeedsSetup,
  handleAuthValidateSession,
} from './auth-handler'
import { dispatchB2, NOT_B2_CHANNEL } from './b2-dispatch'
import { handleBackupCreateNow, handleBackupList, handleBackupPrune } from './backup-handler'
import {
  handleImportDeleteMapping,
  handleImportListMappings,
  handleImportPickFile,
  handleImportPreviewRowsByToken,
  handleImportRunByToken,
  handleImportSaveMapping,
} from './import-handler'
import {
  handleInventoryCreateItem,
  handleInventoryGetDefaultWarehouse,
  handleInventoryGetStockLevel,
  handleInventoryIssueStock,
  handleInventoryListItems,
  handleInventoryListStockLevels,
  handleInventoryListStockMovements,
  handleInventoryReceiveStock,
  handleInventorySoftDeleteItem,
  handleInventoryUpdateItem,
} from './inventory-handler'
import {
  handleMastersGetCustomerSummary,
  handleMastersGetSupplierSummary,
  handleMastersListCustomers,
  handleMastersListSuppliers,
  handleMastersSaveCustomer,
  handleMastersSaveSupplier,
  handleMastersSoftDeleteCustomer,
  handleMastersSoftDeleteSupplier,
} from './masters-handler'
import { NOT_MODULE_CHANNEL, routeModuleChannel } from './modules-dispatch'
import { copyAfterSnapshot, setOffsiteDeps } from './offsite-handler'
import {
  handlePurchasingListBillPayments,
  handleSalesListInvoicePayments,
} from './payments-list-handler'
import {
  handlePurchasingCreateDebitNote,
  handlePurchasingCreatePurchaseOrder,
  handlePurchasingCreateVendorBill,
  handlePurchasingDeletePurchaseOrder,
  handlePurchasingDeleteVendorBill,
  handlePurchasingGenerateBillPdf,
  handlePurchasingGetAPAgings,
  handlePurchasingGetDebitNote,
  handlePurchasingGetPurchaseOrder,
  handlePurchasingGetReturnableLines,
  handlePurchasingGetSupplierStatement,
  handlePurchasingGetVendorBill,
  handlePurchasingListDebitNotes,
  handlePurchasingListOpenBills,
  handlePurchasingListPurchaseOrders,
  handlePurchasingListVendorBills,
  handlePurchasingPostDebitNote,
  handlePurchasingPostVendorBill,
  handlePurchasingRecordPaymentMade,
  handlePurchasingRecordSupplierPayment,
  handlePurchasingUpdatePurchaseOrder,
  handlePurchasingUpdatePurchaseOrderStatus,
  handlePurchasingUpdateVendorBill,
  handlePurchasingVoidDebitNote,
  handlePurchasingVoidPaymentMade,
  handlePurchasingVoidVendorBill,
} from './purchasing-handler'
import {
  handleRecurringCreate,
  handleRecurringDelete,
  handleRecurringList,
  handleRecurringRunDue,
  handleRecurringUpdate,
  handleSearchGlobal,
} from './recurring-handler'
import {
  defaultOpenDocument,
  defaultPrintHtml,
  defaultUserDataPath,
  handleReportsPrint,
  handleReportsToPdf,
  resolvePrintMethod,
} from './reports-handler'
import {
  handleRestoreLastResult,
  handleRestoreListPending,
  handleRestoreRequest,
} from './restore-handler'
import {
  handleSalesCreateCreditNote,
  handleSalesCreateInvoice,
  handleSalesCreateOrder,
  handleSalesCreateQuote,
  handleSalesDeleteInvoice,
  handleSalesDeleteOrder,
  handleSalesDeleteQuote,
  handleSalesGenerateInvoicePdf,
  handleSalesGetARAgings,
  handleSalesGetCreditNote,
  handleSalesGetCustomerStatement,
  handleSalesGetInvoice,
  handleSalesGetOrder,
  handleSalesGetQuote,
  handleSalesGetReturnableLines,
  handleSalesListCreditNotes,
  handleSalesListInvoices,
  handleSalesListOpenInvoices,
  handleSalesListOrders,
  handleSalesListQuotes,
  handleSalesPostCreditNote,
  handleSalesPostInvoice,
  handleSalesRecordCustomerReceipt,
  handleSalesRecordPayment,
  handleSalesUpdateInvoice,
  handleSalesUpdateOrder,
  handleSalesUpdateOrderStatus,
  handleSalesUpdateQuote,
  handleSalesUpdateQuoteStatus,
  handleSalesVoidCreditNote,
  handleSalesVoidInvoice,
  handleSalesVoidPayment,
} from './sales-handler'
import { handleSettingsGet, handleSettingsSet } from './settings-handler'
import { handleSupportGenerateBundle } from './support-handler'
import { handleTrashList, handleTrashRestore } from './trash-handler'

/** The OS's preferred UI language (first-launch language pick); '' when unknown. */
function osLanguage(): string {
  try {
    const preferred =
      typeof app.getPreferredSystemLanguages === 'function' ? app.getPreferredSystemLanguages() : []
    return preferred[0] ?? (typeof app.getSystemLocale === 'function' ? app.getSystemLocale() : '')
  } catch {
    return ''
  }
}

/**
 * Resolve the snapshot destination dir. Production uses
 * `userData/backups`; `createSnapshot` creates it if missing.
 */
function backupDestDir(): string {
  return join(app.getPath('userData'), 'backups')
}

/**
 * Default sender check: only the app's own top-level page may call main —
 * the built renderer under `dist/renderer` (file://), or the dev-server
 * origin in unpackaged builds.
 */
function defaultSenderUrlValidator(): (url: string) => boolean {
  const devUrl = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined
  return createSenderUrlValidator({
    devOrigin: devUrl,
    rendererDir: join(__dirname, '../renderer'),
  })
}

export interface RegisterIpcOptions {
  /** Override the sender-frame URL check (tests). */
  readonly isTrustedSenderUrl?: (url: string) => boolean
}

/**
 * Convert a Zod-validation failure into a stable error envelope the
 * renderer can surface. We keep the shape narrow (code + message +
 * correlationId) so it survives structured-clone into the sandbox.
 */
function toValidationError(
  _channel: string,
  validation: IpcValidationErr
): { ok: false; code: string; message: string } {
  return {
    ok: false,
    code: 'IPC_VALIDATION_FAILED',
    message: `${validation.error}${validation.issues.length > 0 ? ` (${validation.issues[0]?.message ?? 'no detail'})` : ''}`,
  }
}

/**
 * Register every channel in `ipcChannels` with `ipcMain.handle`. Each
 * handler validates the inbound payload (defense-in-depth alongside
 * the preload's safeParse) and returns a typed placeholder response.
 *
 * Returns the list of channel names that were registered so tests
 * can assert the wiring without poking at electron internals.
 *
 * Idempotent: re-calling this in the same process is a no-op for any
 * channel already registered (electron logs a warning otherwise).
 */
export function registerIpcHandlers(options: RegisterIpcOptions = {}): readonly string[] {
  const registered: string[] = []
  // Every handler runs behind the auth guard: sender-frame check, the
  // public | authenticated | admin channel policy (unlisted ⇒
  // authenticated), and `runWithActor` (see src/main/auth/ipc-policy.ts).
  const guardOptions = {
    isTrustedSenderUrl: options.isTrustedSenderUrl ?? defaultSenderUrlValidator(),
  }

  setOffsiteDeps({
    userDataDir: app.getPath('userData'),
    backupsDir: backupDestDir(),
    getDb,
    pickFolder: async () => {
      const r = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
      return r.canceled ? null : (r.filePaths[0] ?? null)
    },
    pickFile: async () => {
      const r = await dialog.showOpenDialog({
        properties: ['openFile'],
        filters: [{ name: 'CodeWorks ERP backup', extensions: ['erpbak'] }],
      })
      return r.canceled ? null : (r.filePaths[0] ?? null)
    },
    requestRestore: (snapshotName) =>
      handleRestoreRequest(
        {
          userDataPath: app.getPath('userData'),
          dbPath: join(app.getPath('userData'), 'erp.db'),
          backupsDir: backupDestDir(),
          onRequested: () => {
            setTimeout(() => app.quit(), 250)
          },
        },
        snapshotName
      ),
  })

  for (const name of Object.keys(ipcChannels) as Array<keyof typeof ipcChannels>) {
    const descriptor = ipcChannels[name] as IpcChannelDescriptor

    // Skip if already registered (test harness / hot reload guard).
    if (ipcMain.listeners(descriptor.channel).length > 0) {
      continue
    }

    const dispatch = async (event: GuardEvent, payload: unknown) => {
      const result = descriptor.requestSchema.safeParse(payload)
      if (!result.success) {
        const err = toValidationError(descriptor.channel, {
          ok: false,
          error: `IPC payload failed schema validation for channel "${descriptor.channel}"`,
          issues: result.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        })
        return err
      }

      // B2 channels (reports, inventory operations, users, company,
      // attachments, notifications) are routed in ./b2-dispatch.ts.
      const b2 = dispatchB2(descriptor.channel, result.data)
      if (b2 !== NOT_B2_CHANNEL) return b2

      // Optional modules (bank, assets, POS, projects, payroll).
      const mod = routeModuleChannel(descriptor.channel, result.data)
      if (mod !== NOT_MODULE_CHANNEL) return mod

      // Dispatch to the per-channel handler.
      switch (descriptor.channel) {
        case 'auth:login': {
          const { username, password } = result.data as { username: string; password: string }
          const res = await handleAuthLogin({ username, password })
          // Bind the session to THIS webContents; every later call is
          // authorized from this main-side binding, never from the payload.
          if (res.ok) {
            bindToWindow(event.sender.id, res.token, res.expiresAt)
          }
          return res
        }
        case 'auth:validateSession': {
          const { token } = result.data as { token: string }
          const res = await handleAuthValidateSession({ token })
          // Re-bind after a renderer reload — only for a valid, unexpired token.
          if (res.ok) {
            bindToWindow(event.sender.id, token, res.expiresAt)
          } else {
            clearSession(event.sender.id)
          }
          return res
        }
        case 'auth:logout': {
          const { token } = result.data as { token: string }
          // Unbind only the windows that hold THIS token. Unlocking after
          // the idle lock signs in again and then revokes the pre-lock
          // token; clearing the sender's binding unconditionally would
          // drop the fresh session too and sign the user out.
          clearSessionsForToken(token)
          return handleAuthLogout({ token })
        }
        case 'auth:lock': {
          const { token } = result.data as { token?: string }
          clearSession(event.sender.id)
          if (token) clearSessionsForToken(token)
          return handleAuthLock({ token })
        }
        case 'auth:needsSetup': {
          return handleAuthNeedsSetup()
        }
        case 'auth:getMode': {
          return handleAuthGetMode()
        }
        case 'onboarding:getStatus': {
          // E2E launches set ERP_DEV_NO_ONBOARDING=1 so the welcome dialog
          // never covers the screens under test (ignored when packaged).
          const suppressWelcome = !app.isPackaged && process.env.ERP_DEV_NO_ONBOARDING === '1'
          return {
            ok: true as const,
            status: await getOnboardingStatus(backupDestDir(), { suppressWelcome }),
          }
        }
        case 'auth:autoLogin': {
          const res = await handleAuthAutoLogin()
          if (res.ok) {
            bindToWindow(event.sender.id, res.token, res.expiresAt)
          }
          return res
        }
        case 'auth:createInitialAdmin': {
          const { username, password } = result.data as { username: string; password: string }
          const res = await handleAuthCreateInitialAdmin({ username, password })
          if (res.ok) {
            bindToWindow(event.sender.id, res.token, res.expiresAt)
          }
          return res
        }
        case 'inventory:listItems': {
          const { limit, offset, includeDeleted } = result.data as {
            limit?: number
            offset?: number
            includeDeleted?: boolean
          }
          return handleInventoryListItems({
            ...(limit !== undefined ? { limit } : {}),
            ...(offset !== undefined ? { offset } : {}),
            ...(includeDeleted !== undefined ? { includeDeleted } : {}),
          })
        }
        case 'inventory:createItem': {
          return handleInventoryCreateItem(result.data as InventoryCreateItemRequest)
        }
        case 'inventory:updateItem': {
          return handleInventoryUpdateItem(result.data as InventoryUpdateItemRequest)
        }
        case 'inventory:receiveStock': {
          const { itemId, warehouseId, qty, unitCost, refType, refId, lots } = result.data as {
            itemId: string
            warehouseId: string
            qty: string
            unitCost?: string
            refType?: string
            refId?: string
            lots?: Array<{
              lotNo: string
              qty: string
              expiryDate?: string | null
              mfgDate?: string | null
            }>
          }
          return handleInventoryReceiveStock({
            itemId,
            warehouseId,
            qty,
            ...(unitCost !== undefined ? { unitCost } : {}),
            ...(refType !== undefined ? { refType } : {}),
            ...(refId !== undefined ? { refId } : {}),
            ...(lots !== undefined ? { lots } : {}),
          })
        }
        case 'inventory:issueStock': {
          const { itemId, warehouseId, qty, refType, refId, lots } = result.data as {
            itemId: string
            warehouseId: string
            qty: string
            refType?: string
            refId?: string
            lots?: Array<{
              lotNo: string
              qty: string
              expiryDate?: string | null
              mfgDate?: string | null
            }>
          }
          return handleInventoryIssueStock({
            itemId,
            warehouseId,
            qty,
            ...(refType !== undefined ? { refType } : {}),
            ...(refId !== undefined ? { refId } : {}),
            ...(lots !== undefined ? { lots } : {}),
          })
        }
        case 'inventory:getStockLevel': {
          const { itemId, warehouseId } = result.data as { itemId: string; warehouseId: string }
          return handleInventoryGetStockLevel({ itemId, warehouseId })
        }
        case 'inventory:listStockLevels': {
          const { warehouseId } = result.data as { warehouseId?: string }
          return handleInventoryListStockLevels({
            ...(warehouseId !== undefined ? { warehouseId } : {}),
          })
        }
        case 'inventory:listStockMovements': {
          const { itemId, limit } = result.data as { itemId: string; limit?: number }
          return handleInventoryListStockMovements({
            itemId,
            ...(limit !== undefined ? { limit } : {}),
          })
        }
        case 'inventory:getDefaultWarehouse': {
          return handleInventoryGetDefaultWarehouse({})
        }
        case 'inventory:softDeleteItem': {
          const { id } = result.data as { id: string }
          return handleInventorySoftDeleteItem({ id })
        }
        case 'masters:listCustomers': {
          const { limit, offset, includeDeleted } = result.data as {
            limit?: number
            offset?: number
            includeDeleted?: boolean
          }
          return handleMastersListCustomers({
            ...(limit !== undefined ? { limit } : {}),
            ...(offset !== undefined ? { offset } : {}),
            ...(includeDeleted !== undefined ? { includeDeleted } : {}),
          })
        }
        case 'masters:saveCustomer': {
          // Schema-validated payload passed through whole (filters / new fields).
          return handleMastersSaveCustomer(
            result.data as Parameters<typeof handleMastersSaveCustomer>[0]
          )
        }
        case 'masters:softDeleteCustomer': {
          const { id } = result.data as { id: string }
          return handleMastersSoftDeleteCustomer({ id })
        }
        case 'masters:listSuppliers': {
          const { limit, offset, includeDeleted } = result.data as {
            limit?: number
            offset?: number
            includeDeleted?: boolean
          }
          return handleMastersListSuppliers({
            ...(limit !== undefined ? { limit } : {}),
            ...(offset !== undefined ? { offset } : {}),
            ...(includeDeleted !== undefined ? { includeDeleted } : {}),
          })
        }
        case 'masters:saveSupplier': {
          // Schema-validated payload passed through whole (filters / new fields).
          return handleMastersSaveSupplier(
            result.data as Parameters<typeof handleMastersSaveSupplier>[0]
          )
        }
        case 'masters:softDeleteSupplier': {
          const { id } = result.data as { id: string }
          return handleMastersSoftDeleteSupplier({ id })
        }
        case 'import:pickFile': {
          const { entity } = result.data as { entity: 'customer' | 'supplier' | 'item' }
          return handleImportPickFile(
            { entity },
            {
              showOpenDialog: dialog.showOpenDialog,
              userDataPath: app.getPath('userData'),
            }
          )
        }
        case 'import:saveMapping': {
          const { name, entity, fileFormat, mapping } = result.data as {
            name: string
            entity: 'customer' | 'supplier' | 'item'
            fileFormat: 'xlsx' | 'xls' | 'csv' | 'json'
            mapping: Record<string, string>
          }
          return handleImportSaveMapping({ name, entity, fileFormat, mapping })
        }
        case 'import:listMappings': {
          const { entity } = result.data as {
            entity?: 'customer' | 'supplier' | 'item'
          }
          return handleImportListMappings(entity !== undefined ? { entity } : {})
        }
        case 'import:deleteMapping': {
          const { id } = result.data as { id: string }
          return handleImportDeleteMapping({ id })
        }
        case 'import:run': {
          // `fileToken` (from import:pickFile) is resolved main-side to the
          // dialog-approved path; raw renderer paths are never accepted.
          const { fileToken, entity, fileFormat, mapping, dryRun } = result.data as {
            fileToken: string
            entity: 'customer' | 'supplier' | 'item'
            fileFormat: 'xlsx' | 'xls' | 'csv' | 'json'
            mapping: Record<string, string>
            dryRun?: boolean
          }
          return handleImportRunByToken(
            {
              fileToken,
              entity,
              fileFormat,
              mapping,
              ...(dryRun !== undefined ? { dryRun } : {}),
            },
            { userDataPath: app.getPath('userData') }
          )
        }
        case 'import:previewRows': {
          const { fileToken, entity, fileFormat, mapping, limit } = result.data as {
            fileToken: string
            entity: 'customer' | 'supplier' | 'item'
            fileFormat: 'xlsx' | 'xls' | 'csv' | 'json'
            mapping: Record<string, string>
            limit?: number
          }
          return handleImportPreviewRowsByToken({
            fileToken,
            entity,
            fileFormat,
            mapping,
            ...(limit !== undefined ? { limit } : {}),
          })
        }
        case 'sales:listQuotes': {
          // Schema-validated payload passed through whole (filters / new fields).
          return handleSalesListQuotes(result.data as Parameters<typeof handleSalesListQuotes>[0])
        }
        case 'sales:createQuote': {
          // Schema-validated payload passed through whole (lines etc.).
          return handleSalesCreateQuote(result.data as Parameters<typeof handleSalesCreateQuote>[0])
        }
        case 'sales:updateQuoteStatus': {
          const { id, status } = result.data as {
            id: string
            status: 'draft' | 'sent' | 'accepted' | 'rejected' | 'invoiced'
          }
          return handleSalesUpdateQuoteStatus({ id, status })
        }
        case 'sales:listOrders': {
          // Schema-validated payload passed through whole (filters / new fields).
          return handleSalesListOrders(result.data as Parameters<typeof handleSalesListOrders>[0])
        }
        case 'sales:createOrder': {
          // Schema-validated payload passed through whole (lines etc.).
          return handleSalesCreateOrder(result.data as Parameters<typeof handleSalesCreateOrder>[0])
        }
        case 'sales:updateOrderStatus': {
          const { id, status } = result.data as {
            id: string
            status: 'draft' | 'confirmed' | 'invoiced' | 'cancelled'
          }
          return handleSalesUpdateOrderStatus({ id, status })
        }
        case 'sales:createInvoice': {
          // Schema-validated payload passed through whole (lines etc.).
          return handleSalesCreateInvoice(
            result.data as Parameters<typeof handleSalesCreateInvoice>[0]
          )
        }
        case 'sales:listInvoices': {
          // Schema-validated payload passed through whole (filters / new fields).
          return handleSalesListInvoices(
            result.data as Parameters<typeof handleSalesListInvoices>[0]
          )
        }
        case 'sales:getInvoice': {
          const { id } = result.data as { id: string }
          return handleSalesGetInvoice({ id })
        }
        case 'sales:postInvoice': {
          const { invoiceId } = result.data as { invoiceId: string }
          return handleSalesPostInvoice({ invoiceId })
        }
        case 'sales:recordPayment': {
          // Schema-validated payload passed through whole (filters / new fields).
          return handleSalesRecordPayment(
            result.data as Parameters<typeof handleSalesRecordPayment>[0]
          )
        }
        case 'sales:voidInvoice': {
          const { invoiceId } = result.data as { invoiceId: string }
          return handleSalesVoidInvoice({ invoiceId })
        }
        case 'sales:getARAgings': {
          const { asOf } = result.data as { asOf?: number }
          return handleSalesGetARAgings({
            ...(asOf !== undefined ? { asOf } : {}),
          })
        }
        case 'sales:generateInvoicePdf': {
          const { invoiceId } = result.data as { invoiceId: string }
          return handleSalesGenerateInvoicePdf(
            { invoiceId },
            { userDataPath: app.getPath('userData') }
          )
        }
        case 'purchasing:listPurchaseOrders': {
          // Schema-validated payload passed through whole (filters / new fields).
          return handlePurchasingListPurchaseOrders(
            result.data as Parameters<typeof handlePurchasingListPurchaseOrders>[0]
          )
        }
        case 'purchasing:createPurchaseOrder': {
          // Schema-validated payload passed through whole (lines etc.).
          return handlePurchasingCreatePurchaseOrder(
            result.data as Parameters<typeof handlePurchasingCreatePurchaseOrder>[0]
          )
        }
        case 'purchasing:updatePurchaseOrderStatus': {
          const { id, status } = result.data as {
            id: string
            status: 'draft' | 'sent' | 'confirmed' | 'billed' | 'cancelled'
          }
          return handlePurchasingUpdatePurchaseOrderStatus({ id, status })
        }
        case 'purchasing:updatePurchaseOrder': {
          // Schema-validated payload passed through whole (lines etc.).
          return handlePurchasingUpdatePurchaseOrder(
            result.data as Parameters<typeof handlePurchasingUpdatePurchaseOrder>[0]
          )
        }
        case 'purchasing:deletePurchaseOrder': {
          const { id } = result.data as { id: string }
          return handlePurchasingDeletePurchaseOrder({ id })
        }
        case 'purchasing:createVendorBill': {
          // Schema-validated payload passed through whole (filters / new fields).
          return handlePurchasingCreateVendorBill(
            result.data as Parameters<typeof handlePurchasingCreateVendorBill>[0]
          )
        }
        case 'purchasing:listVendorBills': {
          // Schema-validated payload passed through whole (filters / new fields).
          return handlePurchasingListVendorBills(
            result.data as Parameters<typeof handlePurchasingListVendorBills>[0]
          )
        }
        case 'purchasing:getVendorBill': {
          const { id } = result.data as { id: string }
          return handlePurchasingGetVendorBill({ id })
        }
        case 'purchasing:postVendorBill': {
          const { billId } = result.data as { billId: string }
          return handlePurchasingPostVendorBill({ billId })
        }
        case 'purchasing:recordPaymentMade': {
          // Schema-validated payload passed through whole (filters / new fields).
          return handlePurchasingRecordPaymentMade(
            result.data as Parameters<typeof handlePurchasingRecordPaymentMade>[0]
          )
        }
        case 'purchasing:voidVendorBill': {
          const { billId } = result.data as { billId: string }
          return handlePurchasingVoidVendorBill({ billId })
        }
        case 'purchasing:getAPAgings': {
          const { asOf } = result.data as { asOf?: number }
          return handlePurchasingGetAPAgings({
            ...(asOf !== undefined ? { asOf } : {}),
          })
        }
        case 'purchasing:generateBillPdf': {
          const { billId } = result.data as { billId: string }
          return handlePurchasingGenerateBillPdf(
            { billId },
            { userDataPath: app.getPath('userData') }
          )
        }
        case 'accounting:listAccounts': {
          const { includeInactive, limit, offset } = result.data as {
            includeInactive?: boolean
            limit?: number
            offset?: number
          }
          return handleAccountingListAccounts({
            ...(includeInactive !== undefined ? { includeInactive } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(offset !== undefined ? { offset } : {}),
          })
        }
        case 'accounting:createAccount': {
          const { code, name, type, parentId } = result.data as {
            code: string
            name: string
            type: string
            parentId?: string
          }
          return handleAccountingCreateAccount({
            code,
            name,
            type,
            ...(parentId !== undefined ? { parentId } : {}),
          })
        }
        case 'accounting:updateAccount': {
          const { id, name, type, parentId } = result.data as {
            id: string
            name?: string
            type?: string
            parentId?: string | null
          }
          return handleAccountingUpdateAccount({
            id,
            ...(name !== undefined ? { name } : {}),
            ...(type !== undefined ? { type } : {}),
            ...(parentId !== undefined ? { parentId } : {}),
          })
        }
        case 'accounting:deactivateAccount': {
          const { id } = result.data as { id: string }
          return handleAccountingDeactivateAccount({ id })
        }
        case 'accounting:postJournalEntry': {
          const { tsUtc, memo, refType, refId, lines } = result.data as {
            tsUtc: number
            memo: string
            refType?: string
            refId?: string
            lines: Array<{
              accountId: string
              debit: string
              credit: string
              currencyCode: string
              fxRateLocked?: string
            }>
          }
          return handleAccountingPostJournalEntry({
            tsUtc,
            memo,
            ...(refType !== undefined ? { refType } : {}),
            ...(refId !== undefined ? { refId } : {}),
            lines,
          })
        }
        case 'accounting:updateJournalEntry': {
          const { id, memo, tsUtc, lines } = result.data as {
            id: string
            memo: string
            tsUtc?: number
            lines: Array<{
              accountId: string
              debit: string
              credit: string
              currencyCode: string
              fxRateLocked?: string
            }>
          }
          return handleAccountingUpdateJournalEntry({
            id,
            memo,
            ...(tsUtc !== undefined ? { tsUtc } : {}),
            lines,
          })
        }
        case 'accounting:listJournalEntries': {
          const { limit, offset, accountId, document } = result.data as {
            limit?: number
            offset?: number
            accountId?: string
            document?: { docType: 'sales_invoice' | 'vendor_bill'; docId: string }
          }
          return handleAccountingListJournalEntries({
            ...(document !== undefined ? { document } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(offset !== undefined ? { offset } : {}),
            ...(accountId !== undefined ? { accountId } : {}),
          })
        }
        case 'accounting:getJournalEntry': {
          const { id } = result.data as { id: string }
          return handleAccountingGetJournalEntry({ id })
        }
        case 'accounting:getAccountBalance': {
          const { accountId, asOf } = result.data as { accountId: string; asOf: number }
          return handleAccountingGetAccountBalance({ accountId, asOf })
        }
        case 'accounting:getARAgings': {
          const { asOf } = result.data as { asOf: number }
          return handleAccountingGetAragings({ asOf })
        }
        case 'accounting:getAPAgings': {
          const { asOf } = result.data as { asOf: number }
          return handleAccountingGetApagings({ asOf })
        }
        case 'sales:getQuote': {
          return handleSalesGetQuote(result.data as { id: string })
        }
        case 'sales:getOrder': {
          return handleSalesGetOrder(result.data as { id: string })
        }
        case 'sales:voidPayment': {
          return handleSalesVoidPayment(result.data as { paymentId: string })
        }
        case 'sales:listInvoicePayments': {
          return handleSalesListInvoicePayments(result.data as { invoiceId: string })
        }
        case 'purchasing:getPurchaseOrder': {
          return handlePurchasingGetPurchaseOrder(result.data as { id: string })
        }
        case 'purchasing:voidPaymentMade': {
          return handlePurchasingVoidPaymentMade(result.data as { paymentId: string })
        }
        case 'purchasing:listBillPayments': {
          return handlePurchasingListBillPayments(result.data as { billId: string })
        }
        case 'accounting:getTrialBalance': {
          return handleAccountingGetTrialBalance(
            result.data as Parameters<typeof handleAccountingGetTrialBalance>[0]
          )
        }
        case 'accounting:closePeriod': {
          return handleAccountingClosePeriod(
            result.data as Parameters<typeof handleAccountingClosePeriod>[0]
          )
        }
        case 'accounting:getClosedPeriod': {
          return handleAccountingGetClosedPeriod()
        }
        case 'sequences:list': {
          return handleSequencesList()
        }
        case 'sequences:update': {
          return handleSequencesUpdate(result.data as Parameters<typeof handleSequencesUpdate>[0])
        }
        // ── Phase 1 (B1): documents, returns, statements, recurring, search ──
        case 'sales:updateInvoice': {
          return handleSalesUpdateInvoice(
            result.data as Parameters<typeof handleSalesUpdateInvoice>[0]
          )
        }
        case 'sales:deleteInvoice': {
          return handleSalesDeleteInvoice(
            result.data as Parameters<typeof handleSalesDeleteInvoice>[0]
          )
        }
        case 'sales:updateQuote': {
          return handleSalesUpdateQuote(result.data as Parameters<typeof handleSalesUpdateQuote>[0])
        }
        case 'sales:updateOrder': {
          return handleSalesUpdateOrder(result.data as Parameters<typeof handleSalesUpdateOrder>[0])
        }
        case 'sales:deleteQuote': {
          return handleSalesDeleteQuote(result.data as Parameters<typeof handleSalesDeleteQuote>[0])
        }
        case 'sales:deleteOrder': {
          return handleSalesDeleteOrder(result.data as Parameters<typeof handleSalesDeleteOrder>[0])
        }
        case 'sales:recordCustomerReceipt': {
          return handleSalesRecordCustomerReceipt(
            result.data as Parameters<typeof handleSalesRecordCustomerReceipt>[0]
          )
        }
        case 'sales:listOpenInvoices': {
          return handleSalesListOpenInvoices(
            result.data as Parameters<typeof handleSalesListOpenInvoices>[0]
          )
        }
        case 'sales:getCustomerStatement': {
          return handleSalesGetCustomerStatement(
            result.data as Parameters<typeof handleSalesGetCustomerStatement>[0]
          )
        }
        case 'sales:createCreditNote': {
          return handleSalesCreateCreditNote(
            result.data as Parameters<typeof handleSalesCreateCreditNote>[0]
          )
        }
        case 'sales:postCreditNote': {
          return handleSalesPostCreditNote(
            result.data as Parameters<typeof handleSalesPostCreditNote>[0]
          )
        }
        case 'sales:voidCreditNote': {
          return handleSalesVoidCreditNote(
            result.data as Parameters<typeof handleSalesVoidCreditNote>[0]
          )
        }
        case 'sales:listCreditNotes': {
          return handleSalesListCreditNotes(
            result.data as Parameters<typeof handleSalesListCreditNotes>[0]
          )
        }
        case 'sales:getCreditNote': {
          return handleSalesGetCreditNote(
            result.data as Parameters<typeof handleSalesGetCreditNote>[0]
          )
        }
        case 'sales:getReturnableLines': {
          return handleSalesGetReturnableLines(
            result.data as Parameters<typeof handleSalesGetReturnableLines>[0]
          )
        }
        case 'purchasing:updateVendorBill': {
          return handlePurchasingUpdateVendorBill(
            result.data as Parameters<typeof handlePurchasingUpdateVendorBill>[0]
          )
        }
        case 'purchasing:deleteVendorBill': {
          return handlePurchasingDeleteVendorBill(
            result.data as Parameters<typeof handlePurchasingDeleteVendorBill>[0]
          )
        }
        case 'purchasing:recordSupplierPayment': {
          return handlePurchasingRecordSupplierPayment(
            result.data as Parameters<typeof handlePurchasingRecordSupplierPayment>[0]
          )
        }
        case 'purchasing:listOpenBills': {
          return handlePurchasingListOpenBills(
            result.data as Parameters<typeof handlePurchasingListOpenBills>[0]
          )
        }
        case 'purchasing:getSupplierStatement': {
          return handlePurchasingGetSupplierStatement(
            result.data as Parameters<typeof handlePurchasingGetSupplierStatement>[0]
          )
        }
        case 'purchasing:createDebitNote': {
          return handlePurchasingCreateDebitNote(
            result.data as Parameters<typeof handlePurchasingCreateDebitNote>[0]
          )
        }
        case 'purchasing:postDebitNote': {
          return handlePurchasingPostDebitNote(
            result.data as Parameters<typeof handlePurchasingPostDebitNote>[0]
          )
        }
        case 'purchasing:voidDebitNote': {
          return handlePurchasingVoidDebitNote(
            result.data as Parameters<typeof handlePurchasingVoidDebitNote>[0]
          )
        }
        case 'purchasing:listDebitNotes': {
          return handlePurchasingListDebitNotes(
            result.data as Parameters<typeof handlePurchasingListDebitNotes>[0]
          )
        }
        case 'purchasing:getDebitNote': {
          return handlePurchasingGetDebitNote(
            result.data as Parameters<typeof handlePurchasingGetDebitNote>[0]
          )
        }
        case 'purchasing:getReturnableLines': {
          return handlePurchasingGetReturnableLines(
            result.data as Parameters<typeof handlePurchasingGetReturnableLines>[0]
          )
        }
        case 'masters:getCustomerSummary': {
          return handleMastersGetCustomerSummary(
            result.data as Parameters<typeof handleMastersGetCustomerSummary>[0]
          )
        }
        case 'masters:getSupplierSummary': {
          return handleMastersGetSupplierSummary(
            result.data as Parameters<typeof handleMastersGetSupplierSummary>[0]
          )
        }
        case 'recurring:list': {
          return handleRecurringList(result.data as Parameters<typeof handleRecurringList>[0])
        }
        case 'recurring:create': {
          return handleRecurringCreate(result.data as Parameters<typeof handleRecurringCreate>[0])
        }
        case 'recurring:update': {
          return handleRecurringUpdate(result.data as Parameters<typeof handleRecurringUpdate>[0])
        }
        case 'recurring:delete': {
          return handleRecurringDelete(result.data as Parameters<typeof handleRecurringDelete>[0])
        }
        case 'recurring:runDue': {
          return handleRecurringRunDue(result.data as Parameters<typeof handleRecurringRunDue>[0])
        }
        case 'search:global': {
          return handleSearchGlobal(result.data as Parameters<typeof handleSearchGlobal>[0])
        }
        case 'sequences:peek': {
          return handleSequencesPeek(result.data as Parameters<typeof handleSequencesPeek>[0])
        }
        case 'app:healthcheck': {
          return {
            ok: true as const,
            appVersion,
            runtime: 'main' as const,
            systemLanguage: osLanguage(),
          }
        }
        case 'app:setUiLocale': {
          const { locale } = result.data as { locale: UiLocale }
          try {
            writeUiLocale(app.getPath('userData'), locale)
            return { ok: true }
          } catch {
            // Unwritable userData: pickers keep the previous language.
            return { ok: false }
          }
        }
        case 'reports:toPdf': {
          const { html, filename } = result.data as { html: string; filename: string }
          return handleReportsToPdf(
            { html, filename },
            {
              userDataPath: defaultUserDataPath(),
              openDocument: defaultOpenDocument,
            }
          )
        }
        case 'reports:print': {
          const { html, title } = result.data as { html: string; title?: string }
          return handleReportsPrint(
            { html, ...(title !== undefined ? { title } : {}) },
            {
              print: (h, t) => {
                const row = getDb()
                  .prepare("SELECT value FROM settings WHERE key = 'print.method'")
                  .get() as { value: string | null } | undefined
                return defaultPrintHtml(h, t, resolvePrintMethod(row?.value))
              },
            }
          )
        }
        case 'settings:get': {
          return handleSettingsGet()
        }
        case 'settings:set': {
          // Actor comes from the session context (runWithActor), never the payload.
          const { key, value } = result.data as { key: string; value: string | null }
          return handleSettingsSet({ key, value })
        }
        case 'fx:listRates': {
          const { limit } = result.data as { limit?: number }
          const rates = handleFxListRates({
            ...(limit !== undefined ? { limit } : {}),
          })
          return { ok: true, rates }
        }
        case 'fx:refresh': {
          return handleFxRefresh({})
        }
        case 'fx:quote': {
          const { currency } = result.data as { currency: string }
          return handleFxQuote({ currency })
        }
        case 'fx:setRate': {
          const { base, quote, rate, date } = result.data as {
            base: string
            quote: string
            rate: string
            date?: string
          }
          return handleFxSetRate({ base, quote, rate, ...(date !== undefined ? { date } : {}) })
        }
        case 'audit:list': {
          const data = result.data as {
            sessionToken: string
            entity?: string
            action?: string
            actorUsername?: string
            fromUtc?: number
            toUtc?: number
            limit?: number
            offset?: number
          }
          return handleAuditList({
            sessionToken: data.sessionToken,
            ...(data.entity !== undefined ? { entity: data.entity } : {}),
            ...(data.action !== undefined ? { action: data.action } : {}),
            ...(data.actorUsername !== undefined ? { actorUsername: data.actorUsername } : {}),
            ...(data.fromUtc !== undefined ? { fromUtc: data.fromUtc } : {}),
            ...(data.toUtc !== undefined ? { toUtc: data.toUtc } : {}),
            ...(data.limit !== undefined ? { limit: data.limit } : {}),
            ...(data.offset !== undefined ? { offset: data.offset } : {}),
          })
        }
        case 'audit:entities': {
          const { sessionToken } = result.data as { sessionToken: string }
          return handleAuditListEntities({ sessionToken })
        }
        case 'backup:createNow': {
          return handleBackupCreateNow({
            getDb,
            destDir: backupDestDir(),
            afterSnapshot: async (zip) => {
              await copyAfterSnapshot(zip)
            },
          })
        }
        case 'backup:list': {
          return handleBackupList({
            getDb,
            destDir: backupDestDir(),
          })
        }
        case 'backup:prune': {
          const { keep } = result.data as { keep?: number }
          return handleBackupPrune(
            {
              getDb,
              destDir: backupDestDir(),
            },
            keep
          )
        }
        case 'restore:listPending': {
          return handleRestoreListPending({
            userDataPath: app.getPath('userData'),
            dbPath: join(app.getPath('userData'), 'erp.db'),
            onRequested: () => {},
          })
        }
        case 'restore:request': {
          // A snapshot NAME from backup:list, resolved inside userData/backups.
          const { snapshotName } = result.data as { snapshotName: string }
          return handleRestoreRequest(
            {
              userDataPath: app.getPath('userData'),
              dbPath: join(app.getPath('userData'), 'erp.db'),
              backupsDir: backupDestDir(),
              // Quit AFTER the IPC response flushes (250ms) so the renderer
              // can confirm the marker was written before the process exits.
              onRequested: () => {
                setTimeout(() => app.quit(), 250)
              },
            },
            snapshotName
          )
        }
        case 'restore:lastResult': {
          return handleRestoreLastResult({
            userDataPath: app.getPath('userData'),
            dbPath: join(app.getPath('userData'), 'erp.db'),
            onRequested: () => {},
          })
        }
        case 'support:generateBundle': {
          return handleSupportGenerateBundle({
            userDataPath: app.getPath('userData'),
            getDb,
            appVersion,
          })
        }
        case 'trash:list': {
          return handleTrashList((result.data ?? {}) as TrashListRequest)
        }
        case 'trash:restore': {
          return handleTrashRestore(result.data as TrashRestoreRequest)
        }
        default: {
          return {
            ok: false as const,
            code: 'IPC_HANDLER_NOT_IMPLEMENTED',
            message: `Skeleton handler not implemented for channel "${descriptor.channel}"`,
          }
        }
      }
    }
    ipcMain.handle(descriptor.channel, guardIpcHandler(descriptor.channel, dispatch, guardOptions))

    registered.push(descriptor.channel)
  }

  return registered
}

/** Bind a signed-in session, with its company and role there, to a window. */
function bindToWindow(senderId: number, token: string, expiresAt: number): void {
  const actor = sessionActor(token)
  if (actor) bindSession(senderId, actor, token, expiresAt)
}

/**
 * Validate an inbound payload against a channel's request schema.
 * Exported for direct use by service handlers that wrap this
 * registration pattern (e.g. tests). Returns a discriminated union.
 */
export function validateMainSide<K extends keyof typeof ipcChannels>(
  channel: K,
  payload: unknown
): IpcValidationOk<unknown> | IpcValidationErr {
  const descriptor = ipcChannels[channel] as IpcChannelDescriptor
  if (!descriptor) {
    return { ok: false, error: `Unknown IPC channel: ${String(channel)}`, issues: [] }
  }

  const result = descriptor.requestSchema.safeParse(payload)
  if (!result.success) {
    return {
      ok: false,
      error: `IPC payload failed schema validation for channel "${descriptor.channel}"`,
      issues: result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    }
  }

  return { ok: true, data: result.data }
}
