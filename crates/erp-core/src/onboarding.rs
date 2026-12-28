//! `onboarding:getStatus`: the dashboard "Getting started" checklist.
//!
//! Mirrors `src/main/onboarding/service.ts`. Every step is derived from real
//! data (soft-deleted rows do not count and document status is irrelevant),
//! so the checklist cannot drift from what the business has actually set up.
//! The backup step counts the snapshot archives in the configured backups
//! folder; the folder path always comes from the config, never the payload.

use std::fs;
use std::path::Path;

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::jsfmt::js_trim;
use crate::{company, guard, Core};

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    _payload: &Value,
    _ctx_actor: Option<&str>,
) -> Value {
    match channel {
        "onboarding:getStatus" => status(core),
        _ => guard::internal_error("unknown onboarding channel"),
    }
}

fn status(core: &Core) -> Value {
    match counts(core) {
        Ok((customers, suppliers, items, purchases, invoices)) => {
            let profile = company::get_profile(&core.conn);
            let company_profile = profile
                .get("name")
                .and_then(Value::as_str)
                .map(js_trim)
                .is_some_and(|name| !name.is_empty());
            json!({
                "ok": true,
                "status": {
                    "companyProfile": company_profile,
                    "customers": customers,
                    "suppliers": suppliers,
                    "items": items,
                    "purchases": purchases,
                    "invoices": invoices,
                    "backups": count_backups(core.config.backups_dir.as_deref()),
                    "suppressWelcome": core.config.suppress_welcome,
                },
            })
        }
        Err(error) => guard::internal_error(&sqlite_message(&error)),
    }
}

/// `customers, suppliers, items, purchases, invoices`: purchases add purchase
/// orders and vendor bills.
fn counts(core: &Core) -> rusqlite::Result<(i64, i64, i64, i64, i64)> {
    Ok((
        count_active(&core.conn, "customers")?,
        count_active(&core.conn, "suppliers")?,
        count_active(&core.conn, "items")?,
        count_active(&core.conn, "purchase_orders")? + count_active(&core.conn, "vendor_bills")?,
        count_active(&core.conn, "sales_invoices")?,
    ))
}

/// Live rows only: `deleted_at IS NULL`, whatever the document status.
fn count_active(conn: &Connection, table: &str) -> rusqlite::Result<i64> {
    conn.query_row(
        &format!("SELECT COUNT(*) AS n FROM {table} WHERE deleted_at IS NULL"),
        rusqlite::params![],
        |row| row.get(0),
    )
}

/// Snapshot archives in `dir`; a missing or unreadable folder counts zero.
fn count_backups(dir: Option<&Path>) -> usize {
    let Some(dir) = dir else {
        return 0;
    };
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    entries
        .filter_map(Result::ok)
        .filter(|entry| is_snapshot_name(&entry.file_name().to_string_lossy()))
        .filter(|entry| {
            fs::metadata(entry.path())
                .map(|info| info.is_file())
                .unwrap_or(false)
        })
        .count()
}

/// `erp-{yyyymmdd-hhmmss}[-manual][-N].zip`, ASCII digits only.
fn is_snapshot_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("erp-") else {
        return false;
    };
    let Some(rest) = rest.strip_suffix(".zip") else {
        return false;
    };
    let bytes = rest.as_bytes();
    if bytes.len() < 15
        || !all_digits(&bytes[0..8])
        || bytes[8] != b'-'
        || !all_digits(&bytes[9..15])
    {
        return false;
    }
    let mut tail = &rest[15..];
    if let Some(after) = tail.strip_prefix("-manual") {
        tail = after;
    }
    if tail.is_empty() {
        return true;
    }
    tail.strip_prefix('-')
        .is_some_and(|seq| all_digits(seq.as_bytes()))
}

fn all_digits(bytes: &[u8]) -> bool {
    !bytes.is_empty() && bytes.iter().all(u8::is_ascii_digit)
}

/// A rusqlite failure as the SQLite message, as the bridge reports it.
fn sqlite_message(error: &rusqlite::Error) -> String {
    match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) => message.clone(),
        other => other.to_string(),
    }
}
