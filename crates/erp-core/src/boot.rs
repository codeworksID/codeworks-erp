//! Start-up restore and pre-migration safety copy.

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde_json::{json, Map, Value};

use crate::accounting;
use crate::audit::{self, Entry};
use crate::clock;
use crate::company_db;
use crate::dispatch::Core;
use crate::error::CoreError;
use crate::recurring;
use crate::region;
use crate::restore::{self, RESTORE_AUDIT_PENDING_FILENAME};
use crate::snapshot::backup_before_migrations;

/// What the start-up step did.
#[derive(Debug, Default)]
pub struct BootReport {
    pub restore: Option<Result<(), String>>,
    pub pre_migrate_copy: Option<PathBuf>,
}

/// What every start does once the database is open and migrated, for every
/// company: the starter chart of accounts, the region of an existing install,
/// and a draft invoice for each recurring template that fell due
/// (`src/main/index.ts`).
///
/// A company that cannot be opened, or whose recurring invoices fail, never
/// stops the start; it comes back as a message.
pub fn finish(core: &mut Core) -> Result<Vec<String>, CoreError> {
    let now = core.now();
    accounting::seed_chart_of_accounts(core.connection(), now)?;
    region::ensure(core.connection(), now)?;
    company_db::ensure_home_company(core.connection(), now)?;

    let mut problems = Vec::new();
    let mut companies = vec![company_db::HOME_COMPANY_ID];
    companies.extend(company_db::company_ids(core.connection())?);
    for id in companies {
        let ran = core.with_company(id, |core| -> Result<Option<String>, CoreError> {
            accounting::seed_chart_of_accounts(core.connection(), now)?;
            Ok(recurring::run_due(core.connection(), now, None, &json!({})).err())
        });
        match ran {
            Ok(outcome) => {
                if let Some(message) = outcome? {
                    problems.push(format!(
                        "company {id}: recurring invoices failed: {message}"
                    ));
                }
            }
            Err(_) => problems.push(format!("company {id}: file unavailable")),
        }
    }
    Ok(problems)
}

/// Apply a pending restore and take the safety copy before migrations.
///
/// Runs with NO connection open on `db_path`: the restore swaps the database
/// file, so holding a handle here would corrupt it.
pub fn prepare(
    data_dir: &Path,
    db_path: &Path,
    migrations_dir: &Path,
) -> Result<BootReport, CoreError> {
    let mut report = BootReport::default();

    if let Some(marker) = restore::read_marker(data_dir) {
        let backups_dir = data_dir.join("backups");
        if restore::inside_backups(&backups_dir, &marker.snapshot_path) {
            report.restore = Some(restore::perform_restore(
                data_dir,
                db_path,
                migrations_dir,
                &marker,
            ));
        }
    }

    if db_path.is_file() {
        let conn = Connection::open(db_path)?;
        let copy = backup_before_migrations(
            &conn,
            data_dir,
            migrations_dir,
            clock::system_now_ms(),
            None,
        );
        // Close before returning, whatever the copy outcome.
        drop(conn);
        report.pre_migrate_copy = copy?;
    }

    Ok(report)
}

fn marker_object(marker_dir: &Path) -> Option<Map<String, Value>> {
    let text = fs::read_to_string(marker_dir.join(RESTORE_AUDIT_PENDING_FILENAME)).ok()?;
    let parsed: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({}));
    parsed.as_object().cloned()
}

fn user_exists(conn: &Connection, id: &str) -> bool {
    conn.query_row("SELECT id FROM users WHERE id = ?", [id], |_| Ok(()))
        .is_ok()
}

fn json_or_null(object: &Map<String, Value>, key: &str) -> Value {
    object.get(key).cloned().unwrap_or(Value::Null)
}

impl Core {
    /// Remember the app data folder and audit a restore that swapped the
    /// database at this start.
    pub fn attach_data_dir(&mut self, data_dir: PathBuf) -> Result<bool, CoreError> {
        self.data_dir = Some(data_dir.clone());
        let Some(marker) = marker_object(&data_dir) else {
            return Ok(false);
        };

        let requested_by = marker.get("requestedBy").and_then(Value::as_str);
        let actor = match requested_by {
            Some(id) if user_exists(&self.conn, id) => Some(id),
            _ => None,
        };
        let entity_id = marker
            .get("snapshotPath")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let after = json!({
            "snapshotPath": json_or_null(&marker, "snapshotPath"),
            "sha256": json_or_null(&marker, "sha256"),
            "requestedAt": json_or_null(&marker, "requestedAt"),
            "restoredAt": json_or_null(&marker, "restoredAt"),
            "requestedBy": requested_by.map_or(Value::Null, |id| json!(id)),
        });
        let now = self.now();
        audit::write(
            &self.conn,
            now,
            None,
            Entry {
                actor,
                entity: "backup",
                entity_id,
                action: "restore_db",
                before: None,
                after: Some(after),
            },
        )?;
        fs::remove_file(data_dir.join(RESTORE_AUDIT_PENDING_FILENAME))?;
        Ok(true)
    }
}
