//! `reports:*` channel handlers (TODO 8).
//!
//! Mirrors `src/main/accounting/reports.ts`, `src/main/reports/business.ts`,
//! `src/main/accounting/aging-by-party.ts`, `src/main/reports/buckets.ts` and
//! `src/main/reports/efaktur.ts`. The handler keeps the TypeScript check order
//! and the `b2-handler.ts` error mapping: an unknown ledger account answers
//! `REPORTS_ACCOUNT_NOT_FOUND`, an inactive cash account `ACCOUNT_INACTIVE`,
//! and everything else `INTERNAL_ERROR`.

mod buckets;
mod documents;
pub(crate) use documents::DOC_DATE_SQL;
mod efaktur;
mod ledger;
pub mod xml;

use serde_json::{json, Value};

use crate::dispatch::Core;
use crate::guard;

/// A report failure mapped the way `toB2Error` maps it.
pub(crate) enum ReportError {
    AccountNotFound(String),
    AccountInactive(String),
    Internal(String),
}

impl From<rusqlite::Error> for ReportError {
    fn from(error: rusqlite::Error) -> Self {
        ReportError::Internal(sqlite_message(&error))
    }
}

impl From<crate::error::CoreError> for ReportError {
    fn from(error: crate::error::CoreError) -> Self {
        ReportError::Internal(error.to_string())
    }
}

pub(crate) fn sqlite_message(error: &rusqlite::Error) -> String {
    match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) => message.clone(),
        other => other.to_string(),
    }
}

fn error_envelope(error: ReportError) -> Value {
    match error {
        ReportError::AccountNotFound(account_id) => json!({
            "ok": false,
            "code": "REPORTS_ACCOUNT_NOT_FOUND",
            "message": format!("account_not_found: {account_id}"),
        }),
        ReportError::AccountInactive(account_id) => json!({
            "ok": false,
            "code": "ACCOUNT_INACTIVE",
            "message": format!("account_inactive: {account_id}"),
        }),
        ReportError::Internal(message) => guard::internal_error(&message),
    }
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    match channel {
        // TODO 5 renders these; the print methods never touch the database.
        "reports:toPdf" => return crate::reports_print::to_pdf(core, payload),
        "reports:print" => return crate::reports_print::print(core, payload),
        _ => {}
    }

    let now = core.now();
    let result = match channel {
        "reports:profitLoss" => ledger::profit_loss(&core.conn, payload),
        "reports:balanceSheet" => ledger::balance_sheet(&core.conn, payload),
        "reports:cashFlow" => ledger::cash_flow(&core.conn, now, payload),
        "reports:generalLedger" => ledger::general_ledger(&core.conn, payload),
        "reports:agingByParty" => ledger::aging_by_party(&core.conn, now, payload),
        "reports:dashboardSummary" => {
            return match ledger::dashboard_summary(&core.conn, now, payload) {
                Ok(summary) => json!({ "ok": true, "summary": summary }),
                Err(error) => error_envelope(error),
            };
        }
        "reports:salesByCustomer" => documents::sales_by_customer(&core.conn, payload),
        "reports:purchasesBySupplier" => documents::purchases_by_supplier(&core.conn, payload),
        "reports:salesByItem" => documents::sales_by_item(&core.conn, payload),
        "reports:salesByPeriod" => documents::sales_by_period(&core.conn, payload),
        "reports:ppnSummary" => documents::ppn_summary(&core.conn, payload),
        "reports:exportEfaktur" => return efaktur::export(core, payload, ctx_actor),
        _ => return guard::internal_error("not wired"),
    };
    match result {
        Ok(report) => json!({ "ok": true, "report": report }),
        Err(error) => error_envelope(error),
    }
}
