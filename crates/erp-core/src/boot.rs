//! Start-up restore and pre-migration safety copy.

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde_json::{json, Map, Value};

use crate::accounting;
use crate::audit::{self, Entry};
use crate::backup::job::clear_unfinished;
use crate::clock;
use crate::company_db;
use crate::dispatch::Core;
use crate::electron_import;
use crate::error::CoreError;
use crate::recurring;
use crate::region;
use crate::restore::{self, RESTORE_AUDIT_PENDING_FILENAME};
use crate::snapshot::{backup_before_migrations, list_snapshots, SnapshotMeta};

/// What the start-up step did.
#[derive(Debug, Default)]
pub struct BootReport {
    /// How a restore asked for earlier ended, also one that an interrupted
    /// start left half done and this one finished or undid.
    pub restore: Option<Result<(), String>>,
    /// After restoring a backup of another PC that carried no password secret:
    /// the username to sign in with, using the present password. Everybody
    /// else needs a new password from Settings > Users.
    pub sign_in_as: Option<String>,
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

/// Whether the folder shows earlier use. Without an `erp.db` in it, creating
/// an empty one would hide that the books are gone.
pub fn has_traces(data_dir: &Path) -> bool {
    electron_import::was_used(data_dir) || data_dir.join(restore::STAGE_FILENAME).exists()
}

fn has_no_books(db_path: &Path) -> bool {
    fs::metadata(db_path).map_or(true, |file| file.len() == 0)
}

/// The backups to offer, newest first, when `prepare` found that the books of
/// a used folder are gone. Empty in every other case.
pub fn rescue_backups(data_dir: &Path, db_path: &Path) -> Vec<SnapshotMeta> {
    if !has_no_books(db_path)
        || !has_traces(data_dir)
        || data_dir.join(restore::STAGE_FILENAME).exists()
    {
        return Vec::new();
    }
    list_snapshots(&data_dir.join("backups"), None)
}

/// Bring back one of [`rescue_backups`]; the next `prepare` applies it.
pub fn request_rescue(data_dir: &Path, backup: &SnapshotMeta) -> Result<(), CoreError> {
    restore::request_without_books(data_dir, backup)
}

/// Settle an interrupted restore, apply a pending one and take the safety
/// copy before migrations.
///
/// Runs before anything else reads the data folder, the password secret
/// included: a restore replaces that too. No connection may be open on
/// `db_path`, because the restore swaps the file. An error means the app must
/// not open the data now; nothing was lost.
pub fn prepare(
    data_dir: &Path,
    db_path: &Path,
    migrations_dir: &Path,
) -> Result<BootReport, CoreError> {
    let mut report = BootReport::default();

    let recovered = restore::recover(data_dir, db_path)?;
    clear_unfinished(data_dir);
    let requested = restore::run_pending(data_dir, db_path, migrations_dir)?;
    if let Some(outcome) = requested.or(recovered) {
        report.restore = Some(outcome.map(|username| report.sign_in_as = username));
    }

    if has_no_books(db_path) && has_traces(data_dir) {
        return Err(CoreError::Invalid(format!(
            "The data file erp.db is missing or empty in {0}, but this folder was used before. No new data file was made, and nothing was changed. Do not delete anything there: the \"backups\" folder and files with \"bak\" in their name can hold your data. Please contact support to bring it back.",
            data_dir.display()
        )));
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
