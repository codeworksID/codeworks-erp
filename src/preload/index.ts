/**
 * ERP Desktop — preload script.
 *
 * Owns the only bridge between the sandboxed renderer and the main
 * process. Exposes a strongly-typed `window.api` over `contextBridge`
 * — the renderer NEVER sees `ipcRenderer` directly, can NEVER reach a
 * Node primitive, and can NEVER invoke a channel name that isn't in
 * `@shared/ipc`.
 *
 * The preload runs under `sandbox: true` (see `src/main/window.ts`).
 * Chromium's renderer sandbox forbids `require('zod')` and every other
 * Node module except `electron`. The previous architecture tried to
 * validate args here too via `validateIpcArgs`, but that pulled a
 * `require('zod')` into the bundle and crashed at boot with
 * "module not found: zod". The fix is to drop the preload-side
 * validation: `ipcMain.handle` in main ALSO runs `safeParse` on every
 * inbound payload (defense at the only boundary the renderer can
 * attack), and a renderer's `await api.foo(...)` already rejects on
 * the resulting `{ok:false,...}` envelope. The runtime validation cost
 * moves from "client-and-server double-check" to "server-side single
 * check"; the security posture is unchanged because the renderer
 * cannot bypass the server check, only the client-side sanity filter.
 */
import { contextBridge, ipcRenderer } from 'electron'
import type {
  AccountingCreateAccountRequest,
  AccountingCreateAccountResponse,
  AccountingDeactivateAccountRequest,
  AccountingDeactivateAccountResponse,
  AccountingGetAccountBalanceRequest,
  AccountingGetAccountBalanceResponse,
  AccountingGetApagingsRequest,
  AccountingGetApagingsResponse,
  AccountingGetAragingsRequest,
  AccountingGetAragingsResponse,
  AccountingGetJournalEntryRequest,
  AccountingGetJournalEntryResponse,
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
  AppHealthcheckRequest,
  AppHealthcheckResponse,
  AuditListEntitiesRequest,
  AuditListEntitiesResponse,
  AuditListRequest,
  AuditListResponse,
  AuthAutoLoginRequest,
  AuthAutoLoginResponse,
  AuthCreateInitialAdminRequest,
  AuthCreateInitialAdminResponse,
  AuthGetModeRequest,
  AuthGetModeResponse,
  AuthLockRequest,
  AuthLockResponse,
  AuthLoginRequest,
  AuthLoginResponse,
  AuthLogoutRequest,
  AuthLogoutResponse,
  AuthNeedsSetupRequest,
  AuthNeedsSetupResponse,
  AuthValidateSessionRequest,
  AuthValidateSessionResponse,
  BackupCreateNowRequest,
  BackupCreateNowResponse,
  BackupListRequest,
  BackupListResponse,
  BackupPruneRequest,
  BackupPruneResponse,
  ChannelTypes,
  FxListRatesRequest,
  FxListRatesResponse,
  FxQuoteRequest,
  FxQuoteResponse,
  FxRefreshRequest,
  FxRefreshResponse,
  FxSetRateRequest,
  FxSetRateResponse,
  ImportDeleteMappingRequest,
  ImportDeleteMappingResponse,
  ImportListMappingsRequest,
  ImportListMappingsResponse,
  ImportPickFileRequest,
  ImportPickFileResponse,
  ImportPreviewRowsRequest,
  ImportPreviewRowsResponse,
  ImportRunRequest,
  ImportRunResponse,
  ImportSaveMappingRequest,
  ImportSaveMappingResponse,
  InventoryCreateItemRequest,
  InventoryCreateItemResponse,
  InventoryGetDefaultWarehouseRequest,
  InventoryGetDefaultWarehouseResponse,
  InventoryGetStockLevelRequest,
  InventoryGetStockLevelResponse,
  InventoryIssueStockRequest,
  InventoryIssueStockResponse,
  InventoryListItemsRequest,
  InventoryListItemsResponse,
  InventoryListStockLevelsRequest,
  InventoryListStockLevelsResponse,
  InventoryListStockMovementsRequest,
  InventoryListStockMovementsResponse,
  InventoryReceiveStockRequest,
  InventoryReceiveStockResponse,
  InventorySoftDeleteItemRequest,
  InventorySoftDeleteItemResponse,
  InventoryUpdateItemRequest,
  InventoryUpdateItemResponse,
  IpcChannelName,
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
  OnboardingGetStatusRequest,
  OnboardingGetStatusResponse,
  PurchasingCreatePurchaseOrderRequest,
  PurchasingCreatePurchaseOrderResponse,
  PurchasingCreateVendorBillRequest,
  PurchasingCreateVendorBillResponse,
  PurchasingDeletePurchaseOrderRequest,
  PurchasingDeletePurchaseOrderResponse,
  PurchasingGenerateBillPdfRequest,
  PurchasingGenerateBillPdfResponse,
  PurchasingGetApagingsRequest,
  PurchasingGetApagingsResponse,
  PurchasingGetVendorBillRequest,
  PurchasingGetVendorBillResponse,
  PurchasingListPurchaseOrdersRequest,
  PurchasingListPurchaseOrdersResponse,
  PurchasingListVendorBillsRequest,
  PurchasingListVendorBillsResponse,
  PurchasingPostVendorBillRequest,
  PurchasingPostVendorBillResponse,
  PurchasingRecordPaymentMadeRequest,
  PurchasingRecordPaymentMadeResponse,
  PurchasingUpdatePurchaseOrderRequest,
  PurchasingUpdatePurchaseOrderResponse,
  PurchasingUpdatePurchaseOrderStatusRequest,
  PurchasingUpdatePurchaseOrderStatusResponse,
  PurchasingVoidVendorBillRequest,
  PurchasingVoidVendorBillResponse,
  ReportsPrintRequest,
  ReportsPrintResponse,
  ReportsToPdfRequest,
  ReportsToPdfResponse,
  RestoreLastResultRequest,
  RestoreLastResultResponse,
  RestoreListPendingRequest,
  RestoreListPendingResponse,
  RestoreRequestRequest,
  RestoreRequestResponse,
  SalesCreateInvoiceRequest,
  SalesCreateInvoiceResponse,
  SalesCreateOrderRequest,
  SalesCreateOrderResponse,
  SalesCreateQuoteRequest,
  SalesCreateQuoteResponse,
  SalesGenerateInvoicePdfRequest,
  SalesGenerateInvoicePdfResponse,
  SalesGetAragingsRequest,
  SalesGetAragingsResponse,
  SalesGetInvoiceRequest,
  SalesGetInvoiceResponse,
  SalesListInvoicesRequest,
  SalesListInvoicesResponse,
  SalesListOrdersRequest,
  SalesListOrdersResponse,
  SalesListQuotesRequest,
  SalesListQuotesResponse,
  SalesPostInvoiceRequest,
  SalesPostInvoiceResponse,
  SalesRecordPaymentRequest,
  SalesRecordPaymentResponse,
  SalesUpdateOrderStatusRequest,
  SalesUpdateOrderStatusResponse,
  SalesUpdateQuoteStatusRequest,
  SalesUpdateQuoteStatusResponse,
  SalesVoidInvoiceRequest,
  SalesVoidInvoiceResponse,
  SettingsGetRequest,
  SettingsGetResponse,
  SettingsSetRequest,
  SettingsSetResponse,
  SupportGenerateBundleRequest,
  SupportGenerateBundleResponse,
  TrashListRequest,
  TrashListResponse,
  TrashRestoreRequest,
  TrashRestoreResponse,
} from '../shared/ipc'
import type { ModuleChannelName } from '../shared/ipc-modules'
import { isModuleChannelName } from '../shared/ipc-modules/prefixes'

/**
 * Typed wrapper around `ipcRenderer.invoke`. Args pass through
 * unchanged — `ipcMain.handle` in the main process validates them
 * with the matching Zod schema (see `src/main/ipc/index.ts`) and
 * returns `{ ok: false, ... }` on any shape mismatch, which surfaces
 * to the renderer as a structured rejection.
 */
/**
 * DOM event dispatched when main rejects a call with UNAUTHENTICATED (the
 * main-side session is gone: expired, revoked, locked). AuthContext listens
 * and drops the renderer session. The DOM is shared between the isolated
 * preload world and the page, so a plain CustomEvent crosses safely and
 * carries no data.
 */
const SESSION_LOST_EVENT = 'erp:session-lost'

async function invoke(channel: string, args: unknown): Promise<unknown> {
  const res = await ipcRenderer.invoke(channel, args)
  if (
    typeof res === 'object' &&
    res !== null &&
    (res as { ok?: unknown }).ok === false &&
    (res as { code?: unknown }).code === 'UNAUTHENTICATED'
  ) {
    try {
      window.dispatchEvent(new CustomEvent(SESSION_LOST_EVENT))
    } catch {
      // No DOM (unit tests) — the caller still receives the error envelope.
    }
  }
  return res
}

/**
 * B2 helper: a typed `window.api` method for one channel, with the
 * request / response types derived from the shared registry.
 */
function b2Call<K extends IpcChannelName>(
  channel: K
): (request: ChannelTypes<K>['request']) => Promise<ChannelTypes<K>['response']> {
  return (request) => invoke(channel, request) as Promise<ChannelTypes<K>['response']>
}

/**
 * The surface exposed to the renderer. Keep this list small and
 * obvious — every method MUST have a paired entry in `ipcChannels`
 * and an `ipcMain.handle(...)` in `src/main/ipc/index.ts`.
 *
 * Method bodies are deliberately thin: invoke, return. Any
 * business logic lives in the main process. This keeps the contextBridge
 * payload tiny and prevents the renderer from accidentally adopting a
 * service-layer dependency.
 */
const api = {
  async login(request: AuthLoginRequest): Promise<AuthLoginResponse> {
    return invoke('auth:login', request) as Promise<AuthLoginResponse>
  },

  async validateSession(request: AuthValidateSessionRequest): Promise<AuthValidateSessionResponse> {
    return invoke('auth:validateSession', request) as Promise<AuthValidateSessionResponse>
  },

  async logout(request: AuthLogoutRequest): Promise<AuthLogoutResponse> {
    return invoke('auth:logout', request) as Promise<AuthLogoutResponse>
  },

  async lock(request: AuthLockRequest): Promise<AuthLockResponse> {
    return invoke('auth:lock', request) as Promise<AuthLockResponse>
  },

  async needsSetup(request: AuthNeedsSetupRequest = {}): Promise<AuthNeedsSetupResponse> {
    return invoke('auth:needsSetup', request) as Promise<AuthNeedsSetupResponse>
  },

  async createInitialAdmin(
    request: AuthCreateInitialAdminRequest
  ): Promise<AuthCreateInitialAdminResponse> {
    return invoke('auth:createInitialAdmin', request) as Promise<AuthCreateInitialAdminResponse>
  },

  async getAuthMode(request: AuthGetModeRequest = {}): Promise<AuthGetModeResponse> {
    return invoke('auth:getMode', request) as Promise<AuthGetModeResponse>
  },

  async autoLogin(request: AuthAutoLoginRequest = {}): Promise<AuthAutoLoginResponse> {
    return invoke('auth:autoLogin', request) as Promise<AuthAutoLoginResponse>
  },

  async getOnboardingStatus(
    request: OnboardingGetStatusRequest = {}
  ): Promise<OnboardingGetStatusResponse> {
    return invoke('onboarding:getStatus', request) as Promise<OnboardingGetStatusResponse>
  },

  async listInventoryItems(
    request: InventoryListItemsRequest
  ): Promise<InventoryListItemsResponse> {
    return invoke('inventory:listItems', request) as Promise<InventoryListItemsResponse>
  },

  async createInventoryItem(
    request: InventoryCreateItemRequest
  ): Promise<InventoryCreateItemResponse> {
    return invoke('inventory:createItem', request) as Promise<InventoryCreateItemResponse>
  },

  async updateInventoryItem(
    request: InventoryUpdateItemRequest
  ): Promise<InventoryUpdateItemResponse> {
    return invoke('inventory:updateItem', request) as Promise<InventoryUpdateItemResponse>
  },

  async softDeleteInventoryItem(
    request: InventorySoftDeleteItemRequest
  ): Promise<InventorySoftDeleteItemResponse> {
    return invoke('inventory:softDeleteItem', request) as Promise<InventorySoftDeleteItemResponse>
  },

  async receiveStock(
    request: InventoryReceiveStockRequest
  ): Promise<InventoryReceiveStockResponse> {
    return invoke('inventory:receiveStock', request) as Promise<InventoryReceiveStockResponse>
  },

  async issueStock(request: InventoryIssueStockRequest): Promise<InventoryIssueStockResponse> {
    return invoke('inventory:issueStock', request) as Promise<InventoryIssueStockResponse>
  },

  async getStockLevel(
    request: InventoryGetStockLevelRequest
  ): Promise<InventoryGetStockLevelResponse> {
    return invoke('inventory:getStockLevel', request) as Promise<InventoryGetStockLevelResponse>
  },

  async listStockLevels(
    request: InventoryListStockLevelsRequest = {}
  ): Promise<InventoryListStockLevelsResponse> {
    return invoke('inventory:listStockLevels', request) as Promise<InventoryListStockLevelsResponse>
  },

  async listStockMovements(
    request: InventoryListStockMovementsRequest
  ): Promise<InventoryListStockMovementsResponse> {
    return invoke(
      'inventory:listStockMovements',
      request
    ) as Promise<InventoryListStockMovementsResponse>
  },

  async getDefaultWarehouse(
    request: InventoryGetDefaultWarehouseRequest
  ): Promise<InventoryGetDefaultWarehouseResponse> {
    return invoke(
      'inventory:getDefaultWarehouse',
      request
    ) as Promise<InventoryGetDefaultWarehouseResponse>
  },

  async listCustomers(request: MastersListCustomersRequest): Promise<MastersListCustomersResponse> {
    return invoke('masters:listCustomers', request) as Promise<MastersListCustomersResponse>
  },

  async saveCustomer(request: MastersSaveCustomerRequest): Promise<MastersSaveCustomerResponse> {
    return invoke('masters:saveCustomer', request) as Promise<MastersSaveCustomerResponse>
  },

  async softDeleteCustomer(
    request: MastersSoftDeleteCustomerRequest
  ): Promise<MastersSoftDeleteCustomerResponse> {
    return invoke(
      'masters:softDeleteCustomer',
      request
    ) as Promise<MastersSoftDeleteCustomerResponse>
  },

  async listSuppliers(request: MastersListSuppliersRequest): Promise<MastersListSuppliersResponse> {
    return invoke('masters:listSuppliers', request) as Promise<MastersListSuppliersResponse>
  },

  async saveSupplier(request: MastersSaveSupplierRequest): Promise<MastersSaveSupplierResponse> {
    return invoke('masters:saveSupplier', request) as Promise<MastersSaveSupplierResponse>
  },

  async softDeleteSupplier(
    request: MastersSoftDeleteSupplierRequest
  ): Promise<MastersSoftDeleteSupplierResponse> {
    return invoke(
      'masters:softDeleteSupplier',
      request
    ) as Promise<MastersSoftDeleteSupplierResponse>
  },

  async importPickFile(request: ImportPickFileRequest): Promise<ImportPickFileResponse> {
    return invoke('import:pickFile', request) as Promise<ImportPickFileResponse>
  },

  async importSaveMapping(request: ImportSaveMappingRequest): Promise<ImportSaveMappingResponse> {
    return invoke('import:saveMapping', request) as Promise<ImportSaveMappingResponse>
  },

  async importListMappings(
    request: ImportListMappingsRequest
  ): Promise<ImportListMappingsResponse> {
    return invoke('import:listMappings', request) as Promise<ImportListMappingsResponse>
  },

  async importDeleteMapping(
    request: ImportDeleteMappingRequest
  ): Promise<ImportDeleteMappingResponse> {
    return invoke('import:deleteMapping', request) as Promise<ImportDeleteMappingResponse>
  },

  async importRun(request: ImportRunRequest): Promise<ImportRunResponse> {
    return invoke('import:run', request) as Promise<ImportRunResponse>
  },

  async importPreviewRows(request: ImportPreviewRowsRequest): Promise<ImportPreviewRowsResponse> {
    return invoke('import:previewRows', request) as Promise<ImportPreviewRowsResponse>
  },

  async listQuotes(request: SalesListQuotesRequest): Promise<SalesListQuotesResponse> {
    return invoke('sales:listQuotes', request) as Promise<SalesListQuotesResponse>
  },

  async createQuote(request: SalesCreateQuoteRequest): Promise<SalesCreateQuoteResponse> {
    return invoke('sales:createQuote', request) as Promise<SalesCreateQuoteResponse>
  },

  async updateQuoteStatus(
    request: SalesUpdateQuoteStatusRequest
  ): Promise<SalesUpdateQuoteStatusResponse> {
    return invoke('sales:updateQuoteStatus', request) as Promise<SalesUpdateQuoteStatusResponse>
  },

  async listOrders(request: SalesListOrdersRequest): Promise<SalesListOrdersResponse> {
    return invoke('sales:listOrders', request) as Promise<SalesListOrdersResponse>
  },

  async createOrder(request: SalesCreateOrderRequest): Promise<SalesCreateOrderResponse> {
    return invoke('sales:createOrder', request) as Promise<SalesCreateOrderResponse>
  },

  async updateOrderStatus(
    request: SalesUpdateOrderStatusRequest
  ): Promise<SalesUpdateOrderStatusResponse> {
    return invoke('sales:updateOrderStatus', request) as Promise<SalesUpdateOrderStatusResponse>
  },

  async createInvoice(request: SalesCreateInvoiceRequest): Promise<SalesCreateInvoiceResponse> {
    return invoke('sales:createInvoice', request) as Promise<SalesCreateInvoiceResponse>
  },

  async listInvoices(request: SalesListInvoicesRequest): Promise<SalesListInvoicesResponse> {
    return invoke('sales:listInvoices', request) as Promise<SalesListInvoicesResponse>
  },

  async getInvoice(request: SalesGetInvoiceRequest): Promise<SalesGetInvoiceResponse> {
    return invoke('sales:getInvoice', request) as Promise<SalesGetInvoiceResponse>
  },

  async postInvoice(request: SalesPostInvoiceRequest): Promise<SalesPostInvoiceResponse> {
    return invoke('sales:postInvoice', request) as Promise<SalesPostInvoiceResponse>
  },

  async recordPayment(request: SalesRecordPaymentRequest): Promise<SalesRecordPaymentResponse> {
    return invoke('sales:recordPayment', request) as Promise<SalesRecordPaymentResponse>
  },

  async voidInvoice(request: SalesVoidInvoiceRequest): Promise<SalesVoidInvoiceResponse> {
    return invoke('sales:voidInvoice', request) as Promise<SalesVoidInvoiceResponse>
  },

  async getARAgings(request: SalesGetAragingsRequest): Promise<SalesGetAragingsResponse> {
    return invoke('sales:getARAgings', request) as Promise<SalesGetAragingsResponse>
  },

  async generateInvoicePdf(
    request: SalesGenerateInvoicePdfRequest
  ): Promise<SalesGenerateInvoicePdfResponse> {
    return invoke('sales:generateInvoicePdf', request) as Promise<SalesGenerateInvoicePdfResponse>
  },

  async listPurchaseOrders(
    request: PurchasingListPurchaseOrdersRequest
  ): Promise<PurchasingListPurchaseOrdersResponse> {
    return invoke(
      'purchasing:listPurchaseOrders',
      request
    ) as Promise<PurchasingListPurchaseOrdersResponse>
  },

  async createPurchaseOrder(
    request: PurchasingCreatePurchaseOrderRequest
  ): Promise<PurchasingCreatePurchaseOrderResponse> {
    return invoke(
      'purchasing:createPurchaseOrder',
      request
    ) as Promise<PurchasingCreatePurchaseOrderResponse>
  },

  async updatePurchaseOrderStatus(
    request: PurchasingUpdatePurchaseOrderStatusRequest
  ): Promise<PurchasingUpdatePurchaseOrderStatusResponse> {
    return invoke(
      'purchasing:updatePurchaseOrderStatus',
      request
    ) as Promise<PurchasingUpdatePurchaseOrderStatusResponse>
  },

  async updatePurchaseOrder(
    request: PurchasingUpdatePurchaseOrderRequest
  ): Promise<PurchasingUpdatePurchaseOrderResponse> {
    return invoke(
      'purchasing:updatePurchaseOrder',
      request
    ) as Promise<PurchasingUpdatePurchaseOrderResponse>
  },

  async deletePurchaseOrder(
    request: PurchasingDeletePurchaseOrderRequest
  ): Promise<PurchasingDeletePurchaseOrderResponse> {
    return invoke(
      'purchasing:deletePurchaseOrder',
      request
    ) as Promise<PurchasingDeletePurchaseOrderResponse>
  },

  async createVendorBill(
    request: PurchasingCreateVendorBillRequest
  ): Promise<PurchasingCreateVendorBillResponse> {
    return invoke(
      'purchasing:createVendorBill',
      request
    ) as Promise<PurchasingCreateVendorBillResponse>
  },

  async listVendorBills(
    request: PurchasingListVendorBillsRequest
  ): Promise<PurchasingListVendorBillsResponse> {
    return invoke(
      'purchasing:listVendorBills',
      request
    ) as Promise<PurchasingListVendorBillsResponse>
  },

  async getVendorBill(
    request: PurchasingGetVendorBillRequest
  ): Promise<PurchasingGetVendorBillResponse> {
    return invoke('purchasing:getVendorBill', request) as Promise<PurchasingGetVendorBillResponse>
  },

  async postVendorBill(
    request: PurchasingPostVendorBillRequest
  ): Promise<PurchasingPostVendorBillResponse> {
    return invoke('purchasing:postVendorBill', request) as Promise<PurchasingPostVendorBillResponse>
  },

  async recordPaymentMade(
    request: PurchasingRecordPaymentMadeRequest
  ): Promise<PurchasingRecordPaymentMadeResponse> {
    return invoke(
      'purchasing:recordPaymentMade',
      request
    ) as Promise<PurchasingRecordPaymentMadeResponse>
  },

  async voidVendorBill(
    request: PurchasingVoidVendorBillRequest
  ): Promise<PurchasingVoidVendorBillResponse> {
    return invoke('purchasing:voidVendorBill', request) as Promise<PurchasingVoidVendorBillResponse>
  },

  async getAPAgings(request: PurchasingGetApagingsRequest): Promise<PurchasingGetApagingsResponse> {
    return invoke('purchasing:getAPAgings', request) as Promise<PurchasingGetApagingsResponse>
  },

  async generateBillPdf(
    request: PurchasingGenerateBillPdfRequest
  ): Promise<PurchasingGenerateBillPdfResponse> {
    return invoke(
      'purchasing:generateBillPdf',
      request
    ) as Promise<PurchasingGenerateBillPdfResponse>
  },

  async listAccounts(
    request: AccountingListAccountsRequest
  ): Promise<AccountingListAccountsResponse> {
    return invoke('accounting:listAccounts', request) as Promise<AccountingListAccountsResponse>
  },

  async createAccount(
    request: AccountingCreateAccountRequest
  ): Promise<AccountingCreateAccountResponse> {
    return invoke('accounting:createAccount', request) as Promise<AccountingCreateAccountResponse>
  },

  async updateAccount(
    request: AccountingUpdateAccountRequest
  ): Promise<AccountingUpdateAccountResponse> {
    return invoke('accounting:updateAccount', request) as Promise<AccountingUpdateAccountResponse>
  },

  async deactivateAccount(
    request: AccountingDeactivateAccountRequest
  ): Promise<AccountingDeactivateAccountResponse> {
    return invoke(
      'accounting:deactivateAccount',
      request
    ) as Promise<AccountingDeactivateAccountResponse>
  },

  async postJournalEntry(
    request: AccountingPostJournalEntryRequest
  ): Promise<AccountingPostJournalEntryResponse> {
    return invoke(
      'accounting:postJournalEntry',
      request
    ) as Promise<AccountingPostJournalEntryResponse>
  },

  async updateJournalEntry(
    request: AccountingUpdateJournalEntryRequest
  ): Promise<AccountingUpdateJournalEntryResponse> {
    return invoke(
      'accounting:updateJournalEntry',
      request
    ) as Promise<AccountingUpdateJournalEntryResponse>
  },

  async listJournalEntries(
    request: AccountingListJournalEntriesRequest
  ): Promise<AccountingListJournalEntriesResponse> {
    return invoke(
      'accounting:listJournalEntries',
      request
    ) as Promise<AccountingListJournalEntriesResponse>
  },

  async getJournalEntry(
    request: AccountingGetJournalEntryRequest
  ): Promise<AccountingGetJournalEntryResponse> {
    return invoke(
      'accounting:getJournalEntry',
      request
    ) as Promise<AccountingGetJournalEntryResponse>
  },

  async getAccountBalance(
    request: AccountingGetAccountBalanceRequest
  ): Promise<AccountingGetAccountBalanceResponse> {
    return invoke(
      'accounting:getAccountBalance',
      request
    ) as Promise<AccountingGetAccountBalanceResponse>
  },

  async getAccountingARAgings(
    request: AccountingGetAragingsRequest
  ): Promise<AccountingGetAragingsResponse> {
    return invoke('accounting:getARAgings', request) as Promise<AccountingGetAragingsResponse>
  },

  async getAccountingAPAgings(
    request: AccountingGetApagingsRequest
  ): Promise<AccountingGetApagingsResponse> {
    return invoke('accounting:getAPAgings', request) as Promise<AccountingGetApagingsResponse>
  },

  // ── Business additions (agent C): lines, payment voids, ledger, sequences ──

  async getQuote(
    request: import('../shared/ipc').SalesGetQuoteRequest
  ): Promise<import('../shared/ipc').SalesGetQuoteResponse> {
    return invoke('sales:getQuote', request) as Promise<
      import('../shared/ipc').SalesGetQuoteResponse
    >
  },

  async getSalesOrder(
    request: import('../shared/ipc').SalesGetOrderRequest
  ): Promise<import('../shared/ipc').SalesGetOrderResponse> {
    return invoke('sales:getOrder', request) as Promise<
      import('../shared/ipc').SalesGetOrderResponse
    >
  },

  async voidPayment(
    request: import('../shared/ipc').SalesVoidPaymentRequest
  ): Promise<import('../shared/ipc').SalesVoidPaymentResponse> {
    return invoke('sales:voidPayment', request) as Promise<
      import('../shared/ipc').SalesVoidPaymentResponse
    >
  },

  async listInvoicePayments(
    request: import('../shared/ipc').SalesListInvoicePaymentsRequest
  ): Promise<import('../shared/ipc').SalesListInvoicePaymentsResponse> {
    return invoke('sales:listInvoicePayments', request) as Promise<
      import('../shared/ipc').SalesListInvoicePaymentsResponse
    >
  },

  async getPurchaseOrder(
    request: import('../shared/ipc').PurchasingGetPurchaseOrderRequest
  ): Promise<import('../shared/ipc').PurchasingGetPurchaseOrderResponse> {
    return invoke('purchasing:getPurchaseOrder', request) as Promise<
      import('../shared/ipc').PurchasingGetPurchaseOrderResponse
    >
  },

  async voidPaymentMade(
    request: import('../shared/ipc').PurchasingVoidPaymentMadeRequest
  ): Promise<import('../shared/ipc').PurchasingVoidPaymentMadeResponse> {
    return invoke('purchasing:voidPaymentMade', request) as Promise<
      import('../shared/ipc').PurchasingVoidPaymentMadeResponse
    >
  },

  async listBillPayments(
    request: import('../shared/ipc').PurchasingListBillPaymentsRequest
  ): Promise<import('../shared/ipc').PurchasingListBillPaymentsResponse> {
    return invoke('purchasing:listBillPayments', request) as Promise<
      import('../shared/ipc').PurchasingListBillPaymentsResponse
    >
  },

  async getTrialBalance(
    request: import('../shared/ipc').AccountingGetTrialBalanceRequest = {}
  ): Promise<import('../shared/ipc').AccountingGetTrialBalanceResponse> {
    return invoke('accounting:getTrialBalance', request) as Promise<
      import('../shared/ipc').AccountingGetTrialBalanceResponse
    >
  },

  async closePeriod(
    request: import('../shared/ipc').AccountingClosePeriodRequest
  ): Promise<import('../shared/ipc').AccountingClosePeriodResponse> {
    return invoke('accounting:closePeriod', request) as Promise<
      import('../shared/ipc').AccountingClosePeriodResponse
    >
  },

  async getClosedPeriod(): Promise<import('../shared/ipc').AccountingGetClosedPeriodResponse> {
    return invoke('accounting:getClosedPeriod', {}) as Promise<
      import('../shared/ipc').AccountingGetClosedPeriodResponse
    >
  },

  async listSequences(): Promise<import('../shared/ipc').SequencesListResponse> {
    return invoke('sequences:list', {}) as Promise<import('../shared/ipc').SequencesListResponse>
  },

  async updateSequence(
    request: import('../shared/ipc').SequencesUpdateRequest
  ): Promise<import('../shared/ipc').SequencesUpdateResponse> {
    return invoke('sequences:update', request) as Promise<
      import('../shared/ipc').SequencesUpdateResponse
    >
  },

  async peekSequence(
    request: import('../shared/ipc').SequencesPeekRequest
  ): Promise<import('../shared/ipc').SequencesPeekResponse> {
    return invoke('sequences:peek', request) as Promise<
      import('../shared/ipc').SequencesPeekResponse
    >
  },

  // ── Phase 1 (B1): documents, returns, statements, recurring, search ──

  async updateInvoice(
    request: import('../shared/ipc').SalesUpdateInvoiceRequest
  ): Promise<import('../shared/ipc').SalesUpdateInvoiceResponse> {
    return invoke('sales:updateInvoice', request) as Promise<
      import('../shared/ipc').SalesUpdateInvoiceResponse
    >
  },

  async deleteInvoice(
    request: import('../shared/ipc').SalesDeleteInvoiceRequest
  ): Promise<import('../shared/ipc').SalesDeleteInvoiceResponse> {
    return invoke('sales:deleteInvoice', request) as Promise<
      import('../shared/ipc').SalesDeleteInvoiceResponse
    >
  },

  async updateQuote(
    request: import('../shared/ipc').SalesUpdateQuoteRequest
  ): Promise<import('../shared/ipc').SalesUpdateQuoteResponse> {
    return invoke('sales:updateQuote', request) as Promise<
      import('../shared/ipc').SalesUpdateQuoteResponse
    >
  },

  async updateSalesOrder(
    request: import('../shared/ipc').SalesUpdateOrderRequest
  ): Promise<import('../shared/ipc').SalesUpdateOrderResponse> {
    return invoke('sales:updateOrder', request) as Promise<
      import('../shared/ipc').SalesUpdateOrderResponse
    >
  },

  async deleteQuote(
    request: import('../shared/ipc').SalesDeleteQuoteRequest
  ): Promise<import('../shared/ipc').SalesDeleteQuoteResponse> {
    return invoke('sales:deleteQuote', request) as Promise<
      import('../shared/ipc').SalesDeleteQuoteResponse
    >
  },

  async deleteSalesOrder(
    request: import('../shared/ipc').SalesDeleteOrderRequest
  ): Promise<import('../shared/ipc').SalesDeleteOrderResponse> {
    return invoke('sales:deleteOrder', request) as Promise<
      import('../shared/ipc').SalesDeleteOrderResponse
    >
  },

  async recordCustomerReceipt(
    request: import('../shared/ipc').SalesRecordCustomerReceiptRequest
  ): Promise<import('../shared/ipc').SalesRecordCustomerReceiptResponse> {
    return invoke('sales:recordCustomerReceipt', request) as Promise<
      import('../shared/ipc').SalesRecordCustomerReceiptResponse
    >
  },

  async listOpenInvoices(
    request: import('../shared/ipc').SalesListOpenInvoicesRequest
  ): Promise<import('../shared/ipc').SalesListOpenInvoicesResponse> {
    return invoke('sales:listOpenInvoices', request) as Promise<
      import('../shared/ipc').SalesListOpenInvoicesResponse
    >
  },

  async getCustomerStatement(
    request: import('../shared/ipc').SalesGetCustomerStatementRequest
  ): Promise<import('../shared/ipc').SalesGetCustomerStatementResponse> {
    return invoke('sales:getCustomerStatement', request) as Promise<
      import('../shared/ipc').SalesGetCustomerStatementResponse
    >
  },

  async createCreditNote(
    request: import('../shared/ipc').SalesCreateCreditNoteRequest
  ): Promise<import('../shared/ipc').SalesCreateCreditNoteResponse> {
    return invoke('sales:createCreditNote', request) as Promise<
      import('../shared/ipc').SalesCreateCreditNoteResponse
    >
  },

  async postCreditNote(
    request: import('../shared/ipc').SalesPostCreditNoteRequest
  ): Promise<import('../shared/ipc').SalesPostCreditNoteResponse> {
    return invoke('sales:postCreditNote', request) as Promise<
      import('../shared/ipc').SalesPostCreditNoteResponse
    >
  },

  async voidCreditNote(
    request: import('../shared/ipc').SalesVoidCreditNoteRequest
  ): Promise<import('../shared/ipc').SalesVoidCreditNoteResponse> {
    return invoke('sales:voidCreditNote', request) as Promise<
      import('../shared/ipc').SalesVoidCreditNoteResponse
    >
  },

  async listCreditNotes(
    request: import('../shared/ipc').SalesListCreditNotesRequest
  ): Promise<import('../shared/ipc').SalesListCreditNotesResponse> {
    return invoke('sales:listCreditNotes', request) as Promise<
      import('../shared/ipc').SalesListCreditNotesResponse
    >
  },

  async getCreditNote(
    request: import('../shared/ipc').SalesGetCreditNoteRequest
  ): Promise<import('../shared/ipc').SalesGetCreditNoteResponse> {
    return invoke('sales:getCreditNote', request) as Promise<
      import('../shared/ipc').SalesGetCreditNoteResponse
    >
  },

  async getInvoiceReturnableLines(
    request: import('../shared/ipc').SalesGetReturnableLinesRequest
  ): Promise<import('../shared/ipc').SalesGetReturnableLinesResponse> {
    return invoke('sales:getReturnableLines', request) as Promise<
      import('../shared/ipc').SalesGetReturnableLinesResponse
    >
  },

  async updateVendorBill(
    request: import('../shared/ipc').PurchasingUpdateVendorBillRequest
  ): Promise<import('../shared/ipc').PurchasingUpdateVendorBillResponse> {
    return invoke('purchasing:updateVendorBill', request) as Promise<
      import('../shared/ipc').PurchasingUpdateVendorBillResponse
    >
  },

  async deleteVendorBill(
    request: import('../shared/ipc').PurchasingDeleteVendorBillRequest
  ): Promise<import('../shared/ipc').PurchasingDeleteVendorBillResponse> {
    return invoke('purchasing:deleteVendorBill', request) as Promise<
      import('../shared/ipc').PurchasingDeleteVendorBillResponse
    >
  },

  async recordSupplierPayment(
    request: import('../shared/ipc').PurchasingRecordSupplierPaymentRequest
  ): Promise<import('../shared/ipc').PurchasingRecordSupplierPaymentResponse> {
    return invoke('purchasing:recordSupplierPayment', request) as Promise<
      import('../shared/ipc').PurchasingRecordSupplierPaymentResponse
    >
  },

  async listOpenBills(
    request: import('../shared/ipc').PurchasingListOpenBillsRequest
  ): Promise<import('../shared/ipc').PurchasingListOpenBillsResponse> {
    return invoke('purchasing:listOpenBills', request) as Promise<
      import('../shared/ipc').PurchasingListOpenBillsResponse
    >
  },

  async getSupplierStatement(
    request: import('../shared/ipc').PurchasingGetSupplierStatementRequest
  ): Promise<import('../shared/ipc').PurchasingGetSupplierStatementResponse> {
    return invoke('purchasing:getSupplierStatement', request) as Promise<
      import('../shared/ipc').PurchasingGetSupplierStatementResponse
    >
  },

  async createDebitNote(
    request: import('../shared/ipc').PurchasingCreateDebitNoteRequest
  ): Promise<import('../shared/ipc').PurchasingCreateDebitNoteResponse> {
    return invoke('purchasing:createDebitNote', request) as Promise<
      import('../shared/ipc').PurchasingCreateDebitNoteResponse
    >
  },

  async postDebitNote(
    request: import('../shared/ipc').PurchasingPostDebitNoteRequest
  ): Promise<import('../shared/ipc').PurchasingPostDebitNoteResponse> {
    return invoke('purchasing:postDebitNote', request) as Promise<
      import('../shared/ipc').PurchasingPostDebitNoteResponse
    >
  },

  async voidDebitNote(
    request: import('../shared/ipc').PurchasingVoidDebitNoteRequest
  ): Promise<import('../shared/ipc').PurchasingVoidDebitNoteResponse> {
    return invoke('purchasing:voidDebitNote', request) as Promise<
      import('../shared/ipc').PurchasingVoidDebitNoteResponse
    >
  },

  async listDebitNotes(
    request: import('../shared/ipc').PurchasingListDebitNotesRequest
  ): Promise<import('../shared/ipc').PurchasingListDebitNotesResponse> {
    return invoke('purchasing:listDebitNotes', request) as Promise<
      import('../shared/ipc').PurchasingListDebitNotesResponse
    >
  },

  async getDebitNote(
    request: import('../shared/ipc').PurchasingGetDebitNoteRequest
  ): Promise<import('../shared/ipc').PurchasingGetDebitNoteResponse> {
    return invoke('purchasing:getDebitNote', request) as Promise<
      import('../shared/ipc').PurchasingGetDebitNoteResponse
    >
  },

  async getBillReturnableLines(
    request: import('../shared/ipc').PurchasingGetReturnableLinesRequest
  ): Promise<import('../shared/ipc').PurchasingGetReturnableLinesResponse> {
    return invoke('purchasing:getReturnableLines', request) as Promise<
      import('../shared/ipc').PurchasingGetReturnableLinesResponse
    >
  },

  async getCustomerSummary(
    request: import('../shared/ipc').MastersGetCustomerSummaryRequest
  ): Promise<import('../shared/ipc').MastersGetCustomerSummaryResponse> {
    return invoke('masters:getCustomerSummary', request) as Promise<
      import('../shared/ipc').MastersGetCustomerSummaryResponse
    >
  },

  async getSupplierSummary(
    request: import('../shared/ipc').MastersGetSupplierSummaryRequest
  ): Promise<import('../shared/ipc').MastersGetSupplierSummaryResponse> {
    return invoke('masters:getSupplierSummary', request) as Promise<
      import('../shared/ipc').MastersGetSupplierSummaryResponse
    >
  },

  async listRecurringInvoices(
    request: import('../shared/ipc').RecurringListRequest = {}
  ): Promise<import('../shared/ipc').RecurringListResponse> {
    return invoke('recurring:list', request) as Promise<
      import('../shared/ipc').RecurringListResponse
    >
  },

  async createRecurringInvoice(
    request: import('../shared/ipc').RecurringCreateRequest
  ): Promise<import('../shared/ipc').RecurringCreateResponse> {
    return invoke('recurring:create', request) as Promise<
      import('../shared/ipc').RecurringCreateResponse
    >
  },

  async updateRecurringInvoice(
    request: import('../shared/ipc').RecurringUpdateRequest
  ): Promise<import('../shared/ipc').RecurringUpdateResponse> {
    return invoke('recurring:update', request) as Promise<
      import('../shared/ipc').RecurringUpdateResponse
    >
  },

  async deleteRecurringInvoice(
    request: import('../shared/ipc').RecurringDeleteRequest
  ): Promise<import('../shared/ipc').RecurringDeleteResponse> {
    return invoke('recurring:delete', request) as Promise<
      import('../shared/ipc').RecurringDeleteResponse
    >
  },

  async runDueRecurringInvoices(
    request: import('../shared/ipc').RecurringRunDueRequest = {}
  ): Promise<import('../shared/ipc').RecurringRunDueResponse> {
    return invoke('recurring:runDue', request) as Promise<
      import('../shared/ipc').RecurringRunDueResponse
    >
  },

  async globalSearch(
    request: import('../shared/ipc').SearchGlobalRequest
  ): Promise<import('../shared/ipc').SearchGlobalResponse> {
    return invoke('search:global', request) as Promise<import('../shared/ipc').SearchGlobalResponse>
  },

  async healthcheck(request: AppHealthcheckRequest): Promise<AppHealthcheckResponse> {
    return invoke('app:healthcheck', request) as Promise<AppHealthcheckResponse>
  },

  async setUiLocale(
    request: import('../shared/ipc').AppSetUiLocaleRequest
  ): Promise<import('../shared/ipc').AppSetUiLocaleResponse> {
    return invoke('app:setUiLocale', request) as Promise<
      import('../shared/ipc').AppSetUiLocaleResponse
    >
  },

  async reportsToPdf(request: ReportsToPdfRequest): Promise<ReportsToPdfResponse> {
    return invoke('reports:toPdf', request) as Promise<ReportsToPdfResponse>
  },

  async reportsPrint(request: ReportsPrintRequest): Promise<ReportsPrintResponse> {
    return invoke('reports:print', request) as Promise<ReportsPrintResponse>
  },

  async getSettings(request: SettingsGetRequest): Promise<SettingsGetResponse> {
    return invoke('settings:get', request) as Promise<SettingsGetResponse>
  },

  async setSetting(request: SettingsSetRequest): Promise<SettingsSetResponse> {
    return invoke('settings:set', request) as Promise<SettingsSetResponse>
  },

  async listFxRates(request: FxListRatesRequest): Promise<FxListRatesResponse> {
    return invoke('fx:listRates', request) as Promise<FxListRatesResponse>
  },

  async refreshFxRates(request: FxRefreshRequest): Promise<FxRefreshResponse> {
    return invoke('fx:refresh', request) as Promise<FxRefreshResponse>
  },

  async getFxQuote(request: FxQuoteRequest): Promise<FxQuoteResponse> {
    return invoke('fx:quote', request) as Promise<FxQuoteResponse>
  },

  async setFxRate(request: FxSetRateRequest): Promise<FxSetRateResponse> {
    return invoke('fx:setRate', request) as Promise<FxSetRateResponse>
  },

  async auditList(request: AuditListRequest): Promise<AuditListResponse> {
    return invoke('audit:list', request) as Promise<AuditListResponse>
  },

  async auditListEntities(request: AuditListEntitiesRequest): Promise<AuditListEntitiesResponse> {
    return invoke('audit:entities', request) as Promise<AuditListEntitiesResponse>
  },

  async createBackupNow(request: BackupCreateNowRequest): Promise<BackupCreateNowResponse> {
    return invoke('backup:createNow', request) as Promise<BackupCreateNowResponse>
  },

  async listBackups(request: BackupListRequest): Promise<BackupListResponse> {
    return invoke('backup:list', request) as Promise<BackupListResponse>
  },

  async pruneBackups(request: BackupPruneRequest): Promise<BackupPruneResponse> {
    return invoke('backup:prune', request) as Promise<BackupPruneResponse>
  },

  async listRestorePending(
    request: RestoreListPendingRequest
  ): Promise<RestoreListPendingResponse> {
    return invoke('restore:listPending', request) as Promise<RestoreListPendingResponse>
  },

  async requestRestore(request: RestoreRequestRequest): Promise<RestoreRequestResponse> {
    return invoke('restore:request', request) as Promise<RestoreRequestResponse>
  },

  async getRestoreLastResult(
    request: RestoreLastResultRequest
  ): Promise<RestoreLastResultResponse> {
    return invoke('restore:lastResult', request) as Promise<RestoreLastResultResponse>
  },

  async generateSupportBundle(
    request: SupportGenerateBundleRequest
  ): Promise<SupportGenerateBundleResponse> {
    return invoke('support:generateBundle', request) as Promise<SupportGenerateBundleResponse>
  },

  async listTrash(request: TrashListRequest = {}): Promise<TrashListResponse> {
    return invoke('trash:list', request) as Promise<TrashListResponse>
  },

  async restoreTrash(request: TrashRestoreRequest): Promise<TrashRestoreResponse> {
    return invoke('trash:restore', request) as Promise<TrashRestoreResponse>
  },
  // ── B2: reports, inventory operations, users, company, attachments,
  // notifications (contracts documented in src/shared/ipc.ts) ──
  reportsProfitLoss: b2Call('reports:profitLoss'),
  reportsBalanceSheet: b2Call('reports:balanceSheet'),
  reportsCashFlow: b2Call('reports:cashFlow'),
  reportsGeneralLedger: b2Call('reports:generalLedger'),
  reportsSalesByCustomer: b2Call('reports:salesByCustomer'),
  reportsSalesByItem: b2Call('reports:salesByItem'),
  reportsSalesByPeriod: b2Call('reports:salesByPeriod'),
  reportsPurchasesBySupplier: b2Call('reports:purchasesBySupplier'),
  reportsAgingByParty: b2Call('reports:agingByParty'),
  reportsPpnSummary: b2Call('reports:ppnSummary'),
  exportEfaktur: b2Call('reports:exportEfaktur'),
  getDashboardSummary: b2Call('reports:dashboardSummary'),
  listWarehouses: (request: ChannelTypes<'inventory:listWarehouses'>['request'] = {}) =>
    b2Call('inventory:listWarehouses')(request),
  createWarehouse: b2Call('inventory:createWarehouse'),
  updateWarehouse: b2Call('inventory:updateWarehouse'),
  createStockAdjustment: b2Call('inventory:createAdjustment'),
  updateStockAdjustment: b2Call('inventory:updateAdjustment'),
  postStockAdjustment: b2Call('inventory:postAdjustment'),
  listStockAdjustments: (request: ChannelTypes<'inventory:listAdjustments'>['request'] = {}) =>
    b2Call('inventory:listAdjustments')(request),
  getStockAdjustment: b2Call('inventory:getAdjustment'),
  createStockTransfer: b2Call('inventory:createTransfer'),
  updateStockTransfer: b2Call('inventory:updateTransfer'),
  deleteStockTransfer: b2Call('inventory:deleteTransfer'),
  postStockTransfer: b2Call('inventory:postTransfer'),
  listStockTransfers: (request: ChannelTypes<'inventory:listTransfers'>['request'] = {}) =>
    b2Call('inventory:listTransfers')(request),
  getStockTransfer: b2Call('inventory:getTransfer'),
  getStockCard: b2Call('inventory:getStockCard'),
  listUsers: (request: ChannelTypes<'users:list'>['request'] = {}) => b2Call('users:list')(request),
  createUser: b2Call('users:create'),
  updateUser: b2Call('users:update'),
  resetUserPassword: b2Call('users:resetPassword'),
  getCompanyProfile: (request: ChannelTypes<'company:get'>['request'] = {}) =>
    b2Call('company:get')(request),
  updateCompanyProfile: b2Call('company:update'),
  addAttachment: b2Call('attachments:add'),
  listAttachments: b2Call('attachments:list'),
  openAttachment: b2Call('attachments:open'),
  deleteAttachment: b2Call('attachments:delete'),
  listNotifications: (request: ChannelTypes<'notifications:list'>['request'] = {}) =>
    b2Call('notifications:list')(request),
  /**
   * Optional-module channels (bank, assets, POS, projects, payroll —
   * `src/shared/ipc-modules`): `window.api.call('bank:autoMatch', {...})`.
   * Restricted to module channels; main validates them.
   */
  call: <K extends ModuleChannelName>(channel: K, request: ChannelTypes<K>['request']) => {
    if (!isModuleChannelName(channel)) {
      return Promise.reject(new Error(`Not a module channel: ${String(channel)}`))
    }
    return invoke(channel, request) as Promise<ChannelTypes<K>['response']>
  },
  // ── end B2 ──
} as const

contextBridge.exposeInMainWorld('api', api)

export type ErpApi = typeof api
