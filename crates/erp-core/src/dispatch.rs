//! Channel dispatch and the public Core facade.

use std::path::PathBuf;

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use crate::backup::job::BackupJob;
use crate::company_db::{OpenCompanies, HOME_COMPANY_ID};
use crate::error::CoreError;
use crate::host::{Host, NoHost};
use crate::manifest::Scope;
use crate::session::{Bound, Sessions};
use crate::taxes;
use crate::{
    accounting, accounting_reports, assets, attachments, audit_channels, auth, backup, bank,
    budget, clock, commission, companies, company, construction, crm, db, delivery, einvoice,
    expenses, files, fx, guard, hr, import, inventory, landed_costs, leave, mail, manifest,
    manufacturing, masters, notifications, offsite_channels, onboarding, party_summary, payroll,
    pos, pricing, projects, purchase_requests, purchasing, receipts, recurring, region, reorder,
    reports, restore, sales, search, sequences, services, settings, stock_lots, support, trash,
    ui_locale, updates, users, validate,
};

/// Identity of the renderer frame that sent a request.
pub struct Sender {
    pub id: u64,
    pub trusted: bool,
    pub subframe: bool,
}

/// Argon2 cost parameters.
pub struct ArgonParams {
    pub memory_cost: u32,
    pub time_cost: u32,
    pub parallelism: u32,
}

impl Default for ArgonParams {
    fn default() -> Self {
        Self {
            memory_cost: 19456,
            time_cost: 2,
            parallelism: 1,
        }
    }
}

/// Configuration for opening a Core instance.
pub struct CoreConfig {
    pub db_path: String,
    pub migrations_dir: PathBuf,
    pub pepper: String,
    pub argon: ArgonParams,
    pub app_version: String,
    pub system_language: String,
    pub backups_dir: Option<PathBuf>,
    pub suppress_welcome: bool,
}

/// Channels that have a Rust dispatch arm, in `channels.json` order.
const PORTED: [&str; 418] = [
    "accounting:closePeriod",
    "accounting:createAccount",
    "accounting:deactivateAccount",
    "accounting:getAPAgings",
    "accounting:getARAgings",
    "accounting:getAccountBalance",
    "accounting:getClosedPeriod",
    "accounting:getJournalEntry",
    "accounting:getTrialBalance",
    "accounting:listAccounts",
    "accounting:listJournalEntries",
    "accounting:postJournalEntry",
    "accounting:updateAccount",
    "accounting:updateJournalEntry",
    "app:healthcheck",
    "app:setUiLocale",
    "assets:create",
    "assets:dispose",
    "assets:get",
    "assets:list",
    "assets:runDepreciation",
    "assets:update",
    "attachments:add",
    "attachments:delete",
    "attachments:list",
    "attachments:open",
    "attendance:clockIn",
    "attendance:clockOut",
    "attendance:delete",
    "attendance:importPunches",
    "attendance:list",
    "attendance:monthlyReport",
    "attendance:save",
    "audit:entities",
    "audit:list",
    "auth:autoLogin",
    "auth:createInitialAdmin",
    "auth:createRecoveryCode",
    "auth:getMode",
    "auth:getRecoveryStatus",
    "auth:lock",
    "auth:login",
    "auth:logout",
    "auth:needsSetup",
    "auth:resetWithRecoveryCode",
    "auth:validateSession",
    "backup:createNow",
    "backup:list",
    "backup:prune",
    "bank:autoMatch",
    "bank:deleteStatementLine",
    "bank:importStatement",
    "bank:listBookLines",
    "bank:listStatement",
    "bank:match",
    "bank:recordFromStatement",
    "bank:summary",
    "bank:unmatch",
    "boms:create",
    "boms:delete",
    "boms:explode",
    "boms:get",
    "boms:list",
    "boms:update",
    "budget:create",
    "budget:delete",
    "budget:get",
    "budget:list",
    "budget:saveLines",
    "budget:vsActual",
    "cashAccounts:create",
    "cashAccounts:list",
    "cashAccounts:update",
    "commission:assignCustomers",
    "commission:listSalespeople",
    "commission:pay",
    "commission:report",
    "commission:saveSalesperson",
    "commission:setInvoiceSalesperson",
    "commission:voidPayout",
    "companies:create",
    "companies:list",
    "companies:removeMember",
    "companies:rename",
    "companies:switch",
    "company:get",
    "company:update",
    "construction:addChangeOrder",
    "construction:billDownPayment",
    "construction:deleteBudgetLine",
    "construction:deleteChangeOrder",
    "construction:get",
    "construction:saveBudgetLine",
    "crm:completeActivity",
    "crm:deleteActivity",
    "crm:deleteDeal",
    "crm:deleteLead",
    "crm:getDeal",
    "crm:listActivities",
    "crm:listDeals",
    "crm:listLeads",
    "crm:listStages",
    "crm:loseDeal",
    "crm:moveDeal",
    "crm:saveActivity",
    "crm:saveDeal",
    "crm:saveLead",
    "crm:saveStages",
    "crm:winDeal",
    "currencies:list",
    "currencies:setActive",
    "delivery:create",
    "delivery:delete",
    "delivery:get",
    "delivery:invoice",
    "delivery:list",
    "delivery:openLines",
    "delivery:ship",
    "delivery:void",
    "einvoice:export",
    "einvoice:getConfig",
    "einvoice:getPartySettings",
    "einvoice:setConfig",
    "einvoice:setPartySettings",
    "einvoice:validate",
    "expenses:cancelClaim",
    "expenses:decideClaim",
    "expenses:deleteClaim",
    "expenses:getClaim",
    "expenses:issueAdvance",
    "expenses:listAdvances",
    "expenses:listCategories",
    "expenses:listClaims",
    "expenses:payClaim",
    "expenses:returnAdvance",
    "expenses:saveCategory",
    "expenses:saveClaim",
    "expenses:submitClaim",
    "expenses:voidAdvance",
    "expenses:voidClaim",
    "files:saveAs",
    "fx:listRates",
    "fx:quote",
    "fx:refresh",
    "fx:setRate",
    "hr:getConfig",
    "hr:listEmployeeLinks",
    "hr:me",
    "hr:setConfig",
    "hr:setEmployeeUser",
    "import:deleteMapping",
    "import:listMappings",
    "import:pickFile",
    "import:previewRows",
    "import:run",
    "import:saveMapping",
    "inventory:createAdjustment",
    "inventory:createItem",
    "inventory:createTransfer",
    "inventory:createWarehouse",
    "inventory:deleteTransfer",
    "inventory:getAdjustment",
    "inventory:getDefaultWarehouse",
    "inventory:getStockCard",
    "inventory:getStockLevel",
    "inventory:getTransfer",
    "inventory:issueStock",
    "inventory:listAdjustments",
    "inventory:listItems",
    "inventory:listStockLevels",
    "inventory:listStockMovements",
    "inventory:listTransfers",
    "inventory:listWarehouses",
    "inventory:postAdjustment",
    "inventory:postTransfer",
    "inventory:receiveStock",
    "inventory:softDeleteItem",
    "inventory:updateAdjustment",
    "inventory:updateItem",
    "inventory:updateTransfer",
    "inventory:updateWarehouse",
    "landedCosts:create",
    "landedCosts:delete",
    "landedCosts:get",
    "landedCosts:list",
    "landedCosts:post",
    "landedCosts:update",
    "landedCosts:void",
    "leave:cancelRequest",
    "leave:createRequest",
    "leave:decideRequest",
    "leave:getBalances",
    "leave:listRequests",
    "leave:listTypes",
    "leave:saveTypes",
    "leave:setEntitlement",
    "lots:forDocument",
    "lots:get",
    "lots:getItemSettings",
    "lots:list",
    "lots:setDocumentLots",
    "lots:setItemSettings",
    "lots:suggest",
    "lots:trace",
    "mail:getSettings",
    "mail:listLog",
    "mail:send",
    "mail:setSettings",
    "mail:status",
    "mail:test",
    "masters:getCustomerSummary",
    "masters:getSupplierSummary",
    "masters:listCustomers",
    "masters:listSuppliers",
    "masters:saveCustomer",
    "masters:saveSupplier",
    "masters:softDeleteCustomer",
    "masters:softDeleteSupplier",
    "notifications:list",
    "offsite:configure",
    "offsite:copyNow",
    "offsite:disable",
    "offsite:getStatus",
    "offsite:pickBackupFile",
    "offsite:pickFolder",
    "offsite:restoreFromFile",
    "onboarding:getStatus",
    "payroll:calculateThr",
    "payroll:createEmployee",
    "payroll:createLoan",
    "payroll:createRun",
    "payroll:deleteRun",
    "payroll:getConfig",
    "payroll:getRun",
    "payroll:getScheme",
    "payroll:listEmployees",
    "payroll:listLoans",
    "payroll:listRuns",
    "payroll:postRun",
    "payroll:setConfig",
    "payroll:setScheme",
    "payroll:updateEmployee",
    "payroll:updateLine",
    "payroll:voidLoan",
    "payroll:voidRun",
    "pos:closeShift",
    "pos:currentShift",
    "pos:findItems",
    "pos:listShiftSales",
    "pos:listShifts",
    "pos:openShift",
    "pos:scannerStatus",
    "pos:sell",
    "pricing:assignCustomers",
    "pricing:deleteList",
    "pricing:getList",
    "pricing:listLists",
    "pricing:quote",
    "pricing:saveList",
    "pricing:setItems",
    "production:createWorkOrders",
    "production:plan",
    "projects:addExpense",
    "projects:billMilestone",
    "projects:billProgress",
    "projects:create",
    "projects:deleteTask",
    "projects:get",
    "projects:issueMaterial",
    "projects:linkDocument",
    "projects:list",
    "projects:recordWithholding",
    "projects:releaseRetention",
    "projects:saveTask",
    "projects:unlinkDocument",
    "projects:update",
    "projects:voidCost",
    "purchaseRequests:approve",
    "purchaseRequests:cancel",
    "purchaseRequests:create",
    "purchaseRequests:delete",
    "purchaseRequests:getConfig",
    "purchaseRequests:list",
    "purchaseRequests:order",
    "purchaseRequests:reject",
    "purchaseRequests:setConfig",
    "purchaseRequests:submit",
    "purchaseRequests:update",
    "purchasing:createDebitNote",
    "purchasing:createPurchaseOrder",
    "purchasing:createVendorBill",
    "purchasing:deletePurchaseOrder",
    "purchasing:deleteVendorBill",
    "purchasing:generateBillPdf",
    "purchasing:getAPAgings",
    "purchasing:getDebitNote",
    "purchasing:getPurchaseOrder",
    "purchasing:getReturnableLines",
    "purchasing:getSupplierStatement",
    "purchasing:getVendorBill",
    "purchasing:listBillPayments",
    "purchasing:listDebitNotes",
    "purchasing:listOpenBills",
    "purchasing:listPurchaseOrders",
    "purchasing:listVendorBills",
    "purchasing:postDebitNote",
    "purchasing:postVendorBill",
    "purchasing:recordPaymentMade",
    "purchasing:recordSupplierPayment",
    "purchasing:updatePurchaseOrder",
    "purchasing:updatePurchaseOrderStatus",
    "purchasing:updateVendorBill",
    "purchasing:voidDebitNote",
    "purchasing:voidPaymentMade",
    "purchasing:voidVendorBill",
    "receipts:bill",
    "receipts:create",
    "receipts:delete",
    "receipts:get",
    "receipts:list",
    "receipts:openLines",
    "receipts:receive",
    "receipts:void",
    "recurring:create",
    "recurring:delete",
    "recurring:list",
    "recurring:runDue",
    "recurring:update",
    "region:apply",
    "region:get",
    "reorder:createPurchaseOrders",
    "reorder:deleteRule",
    "reorder:listRules",
    "reorder:saveRule",
    "reorder:suggestions",
    "reports:agingByParty",
    "reports:balanceSheet",
    "reports:cashFlow",
    "reports:dashboardSummary",
    "reports:exportEfaktur",
    "reports:generalLedger",
    "reports:ppnSummary",
    "reports:print",
    "reports:profitLoss",
    "reports:purchasesBySupplier",
    "reports:salesByCustomer",
    "reports:salesByItem",
    "reports:salesByPeriod",
    "reports:toPdf",
    "restore:lastResult",
    "restore:listPending",
    "restore:request",
    "sales:createCreditNote",
    "sales:createInvoice",
    "sales:createOrder",
    "sales:createQuote",
    "sales:deleteInvoice",
    "sales:deleteOrder",
    "sales:deleteQuote",
    "sales:generateInvoicePdf",
    "sales:getARAgings",
    "sales:getCreditNote",
    "sales:getCustomerStatement",
    "sales:getInvoice",
    "sales:getOrder",
    "sales:getQuote",
    "sales:getReturnableLines",
    "sales:listCreditNotes",
    "sales:listInvoicePayments",
    "sales:listInvoices",
    "sales:listOpenInvoices",
    "sales:listOrders",
    "sales:listQuotes",
    "sales:postCreditNote",
    "sales:postInvoice",
    "sales:recordCustomerReceipt",
    "sales:recordPayment",
    "sales:updateInvoice",
    "sales:updateOrder",
    "sales:updateOrderStatus",
    "sales:updateQuote",
    "sales:updateQuoteStatus",
    "sales:voidCreditNote",
    "sales:voidInvoice",
    "sales:voidPayment",
    "search:global",
    "sequences:list",
    "sequences:peek",
    "sequences:update",
    "services:billRetainer",
    "services:billTime",
    "services:deleteTime",
    "services:get",
    "services:logTime",
    "services:saveMember",
    "settings:get",
    "settings:set",
    "support:generateBundle",
    "taxes:list",
    "taxes:presets",
    "taxes:save",
    "taxes:setDefaults",
    "trash:list",
    "trash:restore",
    "updates:getStatus",
    "updates:install",
    "users:create",
    "users:list",
    "users:resetPassword",
    "users:update",
    "workOrders:complete",
    "workOrders:create",
    "workOrders:delete",
    "workOrders:explode",
    "workOrders:get",
    "workOrders:list",
    "workOrders:update",
    "workOrders:void",
];

fn is_ported(channel: &str) -> bool {
    PORTED.contains(&channel)
}

/// Public facade over the database, sessions and dispatch table.
pub struct Core {
    /// The database of the company the running call works in; the home file
    /// between calls (see `company_db.rs`).
    pub(crate) conn: Connection,
    pub(crate) companies: OpenCompanies,
    pub(crate) active_company: i64,
    /// The session of the running call, `None` between calls.
    pub(crate) caller: Option<Bound>,
    pub(crate) config: CoreConfig,
    pub(crate) now_override: Option<i64>,
    pub(crate) sessions: Sessions,
    pub(crate) data_dir: Option<PathBuf>,
    pub(crate) host: Box<dyn Host>,
    pub(crate) picked_backup_file: Option<PathBuf>,
    /// Set by a handler whose answer needs a long backup first.
    handed_over: Option<Box<BackupJob>>,
}

/// What a call came to.
pub enum Reply {
    Now(Value),
    /// The answer takes a backup: let go of the core, [`BackupJob::run`] it,
    /// then ask [`Core::finish_backup`].
    AfterBackup(Box<BackupJob>),
}

impl Core {
    /// Open the database, apply pragmas, run pending migrations and seed.
    pub fn open(config: CoreConfig) -> Result<Core, CoreError> {
        let mut conn = db::open(&config.db_path)?;
        db::apply_pragmas(&conn)?;
        db::migrate(&mut conn, &config.migrations_dir)?;
        db::seed_currencies(&conn)?;
        Ok(Core {
            conn,
            companies: OpenCompanies::new(),
            active_company: HOME_COMPANY_ID,
            caller: None,
            config,
            now_override: None,
            sessions: Sessions::new(),
            data_dir: None,
            host: Box::new(NoHost),
            picked_backup_file: None,
            handed_over: None,
        })
    }

    /// Freeze the clock at `now` unix seconds, or restore the system clock.
    pub fn set_now(&mut self, now: Option<i64>) {
        self.now_override = now;
    }

    /// Drop every window-to-session binding, as a renderer reload does.
    pub fn reset_sessions(&mut self) {
        self.sessions.reset();
    }

    /// Run one channel call behind the gate and wait for whatever it takes.
    /// Always returns an envelope and never panics.
    pub fn invoke(&mut self, sender: &Sender, channel: &str, payload: Value) -> Value {
        match self.start(sender, channel, payload) {
            Reply::Now(answer) => answer,
            Reply::AfterBackup(backup) => {
                let done = backup.run();
                self.finish_backup(done)
            }
        }
    }

    /// Run one channel call behind the gate, except for the long part of a
    /// backup, which the caller does without holding the core.
    pub fn start(&mut self, sender: &Sender, channel: &str, payload: Value) -> Reply {
        self.handed_over = None;
        let answer = self.answer(sender, channel, payload);
        match self.handed_over.take() {
            Some(backup) => Reply::AfterBackup(backup),
            None => Reply::Now(answer),
        }
    }

    /// For a handler: the answer follows once `backup` has run.
    pub(crate) fn hand_over(&mut self, backup: BackupJob) -> Value {
        self.handed_over = Some(Box::new(backup));
        Value::Null
    }

    fn answer(&mut self, sender: &Sender, channel: &str, payload: Value) -> Value {
        // 1-2. Caller identity is checked before the channel name.
        if !sender.trusted {
            return guard::untrusted_sender(channel);
        }
        if sender.subframe {
            return guard::subframe_sender(channel);
        }

        // 3. Unknown names never reach policy or validation.
        let Some(entry) = manifest::lookup(channel) else {
            return guard::unknown_channel(channel);
        };

        // 4. Resolve the window's live session (expired bindings are dropped).
        let now = self.now();
        let actor = self.sessions.actor(sender.id, now);
        let caller = actor.cloned();

        // 5-6. Access: authentication, then role.
        if let Err(envelope) = guard::authorize(channel, entry.policy, actor) {
            return envelope;
        }

        // 7. The company comes from the session, never from the payload.
        let company_id = match (&caller, entry.scope) {
            (Some(caller), Scope::Company) => caller.company_id,
            _ => HOME_COMPANY_ID,
        };
        if !self.company_available(company_id) {
            return guard::company_not_found(company_id);
        }

        // 8. Only ported channels have a handler.
        if !is_ported(channel) {
            return guard::handler_not_implemented(channel);
        }

        // 9. The gate runs before validation; nothing is written before this.
        if let Err(detail) = validate::validate(channel, &payload) {
            return guard::validation_failed(channel, &detail);
        }

        // 10. Handlers, on the database of that company.
        self.caller = caller;
        let answer = self
            .with_company(company_id, |core| core.route(sender, channel, payload))
            .unwrap_or_else(|_| guard::company_not_found(company_id));
        self.caller = None;
        answer
    }

    fn route(&mut self, sender: &Sender, channel: &str, payload: Value) -> Value {
        let ctx_actor = self.caller.as_ref().map(|caller| caller.user_id.clone());
        match channel {
            "app:healthcheck" => json!({
                "ok": true,
                "appVersion": self.config.app_version,
                "runtime": "main",
                "systemLanguage": self.config.system_language,
            }),
            "auth:login"
            | "auth:validateSession"
            | "auth:logout"
            | "auth:lock"
            | "auth:needsSetup"
            | "auth:createInitialAdmin"
            | "auth:getMode"
            | "auth:getRecoveryStatus"
            | "auth:createRecoveryCode"
            | "auth:resetWithRecoveryCode"
            | "auth:autoLogin" => {
                auth::handle(self, sender, channel, &payload, ctx_actor.as_deref())
            }
            "users:list" | "users:create" | "users:update" | "users:resetPassword" => {
                users::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            "settings:get" | "settings:set" => {
                settings::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("companies:") => {
                companies::handle(self, sender, channel, &payload)
            }
            "company:get" | "company:update" => {
                company::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            "sequences:list" | "sequences:peek" | "sequences:update" => {
                sequences::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            "fx:listRates" | "fx:quote" | "fx:refresh" | "fx:setRate" => {
                fx::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            "updates:getStatus" | "updates:install" => {
                updates::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            // Region and currencies (plan global-ready, TODO 4).
            "region:get" | "region:apply" | "currencies:list" | "currencies:setActive" => {
                region::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            // Tax codes and presets (plan global-ready, TODO 6).
            "taxes:presets" | "taxes:list" | "taxes:save" | "taxes:setDefaults" => {
                taxes::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            "payroll:getScheme" | "payroll:setScheme" => {
                payroll::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            "masters:getCustomerSummary" | "masters:getSupplierSummary" => {
                party_summary::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("masters:") => {
                masters::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            "notifications:list" => {
                notifications::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            "search:global" => search::handle(self, channel, &payload, ctx_actor.as_deref()),
            "onboarding:getStatus" => {
                onboarding::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            "backup:createNow" | "backup:list" | "backup:prune" => {
                backup::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            "restore:listPending" | "restore:request" | "restore:lastResult" => {
                restore::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("offsite:") => {
                offsite_channels::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            "accounting:getAccountBalance"
            | "accounting:getTrialBalance"
            | "accounting:getARAgings"
            | "accounting:getAPAgings" => {
                accounting_reports::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("accounting:") => {
                accounting::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("bank:") || other.starts_with("cashAccounts:") => {
                bank::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            "support:generateBundle" => {
                support::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            "app:setUiLocale" => ui_locale::handle(self, channel, &payload, ctx_actor.as_deref()),
            other if other.starts_with("assets:") => {
                assets::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("attachments:") => {
                attachments::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("audit:") => {
                audit_channels::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("budget:") => {
                budget::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("commission:") => {
                commission::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("construction:") => {
                construction::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("delivery:") => {
                delivery::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("einvoice:") => {
                einvoice::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("files:") => {
                files::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("import:") => {
                import::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("inventory:") => {
                inventory::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("payroll:") => {
                payroll::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("pos:") => {
                pos::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("pricing:") => {
                pricing::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("projects:") => {
                projects::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("purchaseRequests:") => {
                purchase_requests::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("purchasing:") => {
                purchasing::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("receipts:") => {
                receipts::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("recurring:") => {
                recurring::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("reports:") => {
                reports::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("sales:") => {
                sales::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("services:") => {
                services::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("trash:") => {
                trash::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("lots:") => {
                stock_lots::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("mail:") => {
                mail::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("landedCosts:") => {
                landed_costs::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("reorder:") => {
                reorder::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("boms:") => {
                manufacturing::boms::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("production:") => {
                manufacturing::production::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("workOrders:") => {
                manufacturing::work_orders::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("crm:") => {
                crm::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("hr:") || other.starts_with("attendance:") => {
                hr::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("leave:") => {
                leave::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            other if other.starts_with("expenses:") => {
                expenses::handle(self, channel, &payload, ctx_actor.as_deref())
            }
            _ => guard::internal_error("not wired"),
        }
    }

    /// Insert a user with the configured argon2 parameters and pepper.
    pub fn seed_user(
        &mut self,
        username: &str,
        password: &str,
        role: &str,
    ) -> Result<String, CoreError> {
        let id = nanoid::nanoid!();
        let password_hash = auth::hash_password(&self.config.pepper, &self.config.argon, password)?;
        self.conn.execute(
            "INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)",
            params![id, username, password_hash, role],
        )?;
        Ok(id)
    }

    /// Frozen timestamp if set, otherwise the system clock.
    pub fn now(&self) -> i64 {
        self.now_override.unwrap_or_else(clock::system_now)
    }

    /// Frozen milliseconds if set, otherwise the system clock.
    pub fn now_ms(&self) -> i64 {
        match self.now_override {
            Some(seconds) => seconds.saturating_mul(1000),
            None => clock::system_now_ms(),
        }
    }

    /// Database handle shared with the bridge data operations.
    pub fn connection(&self) -> &Connection {
        &self.conn
    }

    /// Application version reported by the host.
    pub fn app_version(&self) -> &str {
        &self.config.app_version
    }

    /// System language reported by the host.
    pub fn system_language(&self) -> &str {
        &self.config.system_language
    }

    /// The data folder and its `backups` folder, when both are configured.
    pub fn backup_dirs(&self) -> Option<(PathBuf, PathBuf)> {
        match (&self.data_dir, &self.config.backups_dir) {
            (Some(data_dir), Some(backups_dir)) => Some((data_dir.clone(), backups_dir.clone())),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: i64 = 1_800_000_000;
    const WINDOW: u64 = 7;

    fn open_core() -> Core {
        let migrations = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle");
        Core::open(CoreConfig {
            db_path: ":memory:".to_string(),
            migrations_dir: migrations,
            pepper: "test-pepper".to_string(),
            argon: ArgonParams {
                memory_cost: 1024,
                time_cost: 2,
                parallelism: 1,
            },
            app_version: "0.1.0".to_string(),
            system_language: "en-US".to_string(),
            backups_dir: None,
            suppress_welcome: false,
        })
        .expect("open core")
    }

    fn bind(core: &mut Core, role: &str) {
        core.sessions.bind(
            WINDOW,
            format!("user-{role}"),
            role.to_string(),
            role.to_string(),
            "token",
            T0 + 43_200,
        );
    }

    fn sender(id: u64, trusted: bool, subframe: bool) -> Sender {
        Sender {
            id,
            trusted,
            subframe,
        }
    }

    fn invoke(core: &mut Core, channel: &str, payload: Value) -> Value {
        core.invoke(&sender(WINDOW, true, false), channel, payload)
    }

    fn code(value: &Value) -> &str {
        value.get("code").and_then(Value::as_str).unwrap_or("")
    }

    #[test]
    fn no_session_on_a_non_public_channel_is_unauthenticated() {
        let mut core = open_core();
        let res = invoke(&mut core, "sales:listInvoices", json!({}));
        assert_eq!(code(&res), "UNAUTHENTICATED");
        assert_eq!(res["reason"], "UNAUTHENTICATED");
        assert_eq!(
            res["message"],
            "Sign in required for \"sales:listInvoices\""
        );
    }

    #[test]
    fn a_regular_user_is_forbidden_on_an_admin_channel() {
        let mut core = open_core();
        bind(&mut core, "user");
        let res = invoke(&mut core, "users:list", json!({}));
        assert_eq!(code(&res), "FORBIDDEN");
        assert_eq!(
            res["message"],
            "Administrator role required for \"users:list\""
        );
    }

    #[test]
    fn a_regular_user_is_forbidden_on_an_admin_write() {
        let mut core = open_core();
        bind(&mut core, "user");
        let res = invoke(&mut core, "users:create", json!({}));
        assert_eq!(code(&res), "FORBIDDEN");
    }

    #[test]
    fn a_regular_user_reaches_every_former_paid_channel() {
        let mut core = open_core();
        bind(&mut core, "user");
        for channel in ["accounting:getTrialBalance", "budget:list", "assets:list"] {
            let res = invoke(&mut core, channel, json!({}));
            assert_eq!(res["ok"], true, "{channel}: {res}");
        }
    }

    #[test]
    fn a_foreign_or_subframe_sender_is_refused_before_the_channel_name() {
        let mut core = open_core();
        let foreign = core.invoke(&sender(9, false, false), "nope:nothing", json!({}));
        assert_eq!(code(&foreign), "FORBIDDEN");
        assert_eq!(
            foreign["message"],
            "Untrusted IPC sender for \"nope:nothing\""
        );

        let subframe = core.invoke(&sender(9, true, true), "nope:nothing", json!({}));
        assert_eq!(code(&subframe), "FORBIDDEN");
        assert_eq!(
            subframe["message"],
            "IPC from a sub-frame is not allowed for \"nope:nothing\""
        );
    }

    #[test]
    fn an_unknown_channel_is_reported_before_authentication() {
        let mut core = open_core();
        let res = invoke(&mut core, "nope:nothing", json!({}));
        assert_eq!(code(&res), "IPC_UNKNOWN_CHANNEL");
        assert_eq!(res["message"], "Unknown IPC channel \"nope:nothing\"");
    }

    #[test]
    fn validation_rejects_bad_payloads_without_leaking_values() {
        let mut core = open_core();
        let sentinel = "SENTINEL-value-9f3";
        let cases = [
            json!({ "username": sentinel, "password": 42 }),
            json!({ "username": "ab", "password": sentinel.repeat(40) }),
            json!({ "username": sentinel }),
            json!(null),
            json!("payload-is-a-string"),
        ];
        for payload in cases {
            let res = invoke(&mut core, "auth:createInitialAdmin", payload);
            assert_eq!(code(&res), "IPC_VALIDATION_FAILED");
            let message = res["message"].as_str().unwrap();
            assert!(message.starts_with(
                "IPC payload failed schema validation for channel \"auth:createInitialAdmin\""
            ));
            assert!(!message.contains(sentinel));
        }
    }

    #[test]
    fn validation_applies_to_a_public_ported_channel() {
        let mut core = open_core();
        let res = invoke(&mut core, "app:healthcheck", json!({ "requestId": "" }));
        assert_eq!(code(&res), "IPC_VALIDATION_FAILED");
        let health = invoke(&mut core, "app:healthcheck", json!({ "requestId": "r1" }));
        assert_eq!(health["ok"], true);
        assert_eq!(health["runtime"], "main");
        assert_eq!(health["appVersion"], "0.1.0");
        assert_eq!(health["systemLanguage"], "en-US");
    }

    #[test]
    fn expired_bindings_are_dropped_and_reset_clears_sessions() {
        let mut core = open_core();
        core.set_now(Some(T0));
        bind(&mut core, "admin");
        assert_eq!(invoke(&mut core, "users:list", json!({}))["ok"], true);
        core.set_now(Some(T0 + 43_200));
        assert_eq!(
            code(&invoke(&mut core, "users:list", json!({}))),
            "UNAUTHENTICATED"
        );

        core.set_now(Some(T0));
        bind(&mut core, "admin");
        core.reset_sessions();
        assert_eq!(
            code(&invoke(&mut core, "users:list", json!({}))),
            "UNAUTHENTICATED"
        );
    }

    #[test]
    fn every_registry_channel_is_ported() {
        let manifest = manifest::manifest();
        assert_eq!(PORTED.len(), manifest.len());
        for channel in PORTED {
            assert!(
                manifest.contains_key(channel),
                "{channel} must be in the channel manifest"
            );
        }
        for channel in manifest.keys() {
            assert!(
                PORTED.contains(&channel.as_str()),
                "{channel} must be in PORTED"
            );
        }
        let mut core = open_core();
        bind(&mut core, "admin");
        for channel in PORTED {
            let res = invoke(&mut core, channel, json!({}));
            assert_ne!(
                code(&res),
                "IPC_HANDLER_NOT_IMPLEMENTED",
                "{channel} must be wired"
            );
        }
    }
}
