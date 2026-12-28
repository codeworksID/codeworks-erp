//! Restore request handling and startup restore.
//!
//! A restore is split across two app runs, mirroring `src/main/backup/restore.ts`:
//!
//! - `restore:request` (this module's `request_by_name`) runs in the live app.
//!   It writes `restore-pending.json` with the snapshot path, the pinned digest
//!   and the requesting session user, audits the request in the live database
//!   and asks the shell to restart.
//! - `boot::prepare` runs at the NEXT start, before `Core::open`. It validates
//!   the archive (digest, integrity, ERP shape, schema age), then swaps the
//!   extracted database in with the live one kept as `erp.db.bak-pre-restore`.
//!
//! The swap is rename-only: a copy of a WAL-mode database is torn.
//!
//! Every other company of the install travels with the home file: the entries
//! listed in `manifest.companies` are checked before anything moves, and the
//! current company files are set aside, also when the snapshot holds none.

use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

use regex::Regex;
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Map, Value};

use crate::audit::{self, Entry};
use crate::clock;
use crate::company_db::{companies_dir, company_file_name, company_ids};
use crate::dispatch::Core;
use crate::guard;
use crate::snapshot::{
    company_entry_name, read_migration_journal, read_sidecar, sha256_file, SNAPSHOT_DB_ENTRY,
    SNAPSHOT_MANIFEST_ENTRY,
};

/// The marker written by a restore request and consumed at the next start.
pub const RESTORE_PENDING_FILENAME: &str = "restore-pending.json";

/// The rollback file kept next to the live database on a swap.
pub const RESTORE_BACKUP_SUFFIX: &str = ".bak-pre-restore";

/// The result file read by the renderer banner.
pub const RESTORE_LAST_RESULT_FILENAME: &str = "restore-last-result.json";

/// Marker telling the next boot to write the `restore_db` audit row.
pub const RESTORE_AUDIT_PENDING_FILENAME: &str = "restore-audit-pending.json";

/// The folder the extracted database is unzipped into (inside the data folder).
const RESTORE_EXTRACT_DIR: &str = "restore-extract";

/// SQLite companion files that travel with the main database file.
const SIDE_SUFFIXES: [&str; 2] = ["-wal", "-shm"];

/// Tables every ERP database has; a snapshot without them is refused.
const REQUIRED_TABLES: [&str; 3] = ["__drizzle_migrations", "users", "audit_log"];

fn snapshot_name_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.zip$").expect("name regex"))
}

/// Whether `name` is a bare, safe snapshot file name.
pub fn is_valid_snapshot_name(name: &str) -> bool {
    snapshot_name_regex().is_match(name) && !name.contains("..") && !name.contains(['/', '\\', ':'])
}

/// The parsed `restore-pending.json` marker.
#[derive(Debug, Clone)]
pub struct RestoreMarker {
    pub snapshot_path: String,
    pub requested_at: Value,
    pub sha256: Option<String>,
    pub requested_by: Option<String>,
}

fn non_empty(text: &str) -> Option<&str> {
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

/// Read and parse `restore-pending.json`; a damaged or incomplete marker is
/// `None`.
pub fn read_marker(data_dir: &Path) -> Option<RestoreMarker> {
    let text = fs::read_to_string(data_dir.join(RESTORE_PENDING_FILENAME)).ok()?;
    let parsed: Value = serde_json::from_str(&text).ok()?;
    let object = parsed.as_object()?;
    let snapshot_path = object.get("snapshotPath")?.as_str()?;
    non_empty(snapshot_path)?;
    Some(RestoreMarker {
        snapshot_path: snapshot_path.to_string(),
        requested_at: object
            .get("requestedAt")
            .filter(|value| value.is_number())
            .cloned()
            .unwrap_or_else(|| json!(0)),
        sha256: object
            .get("sha256")
            .and_then(Value::as_str)
            .map(str::to_string),
        requested_by: object
            .get("requestedBy")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

/// Whether `snapshot_path` is a file directly inside `backups_dir`.
///
/// Never canonicalizes: a marker pointing anywhere else is ignored.
pub fn inside_backups(backups_dir: &Path, snapshot_path: &str) -> bool {
    let path = Path::new(snapshot_path);
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return false;
    }
    path.parent() == Some(backups_dir)
}

fn failure(reason: &str) -> Value {
    json!({ "ok": false, "reason": reason })
}

/// Queue a restore of the snapshot `name` for the next start.
pub fn request_by_name(core: &mut Core, name: &str, actor: Option<&str>) -> Result<(), String> {
    let Some((data_dir, backups_dir)) = core.backup_dirs() else {
        return Err("backups are not configured".to_string());
    };
    if !is_valid_snapshot_name(name) {
        return Err("invalid snapshot name".to_string());
    }
    let path = backups_dir.join(name);
    if !path.is_file() {
        return Err("snapshot not found".to_string());
    }
    let path_string = path.to_string_lossy().into_owned();

    let mut marker = Map::new();
    marker.insert("snapshotPath".to_string(), json!(path_string));
    marker.insert("requestedAt".to_string(), json!(core.now() * 1000));
    marker.insert(
        "requestedBy".to_string(),
        actor.map_or(Value::Null, |id| json!(id)),
    );
    if let Some(sha256) = read_sidecar(&path) {
        marker.insert("sha256".to_string(), json!(sha256));
    }
    let marker_path = data_dir.join(RESTORE_PENDING_FILENAME);
    if let Some(parent) = marker_path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let text =
        serde_json::to_string_pretty(&Value::Object(marker)).map_err(|error| error.to_string())?;
    fs::write(&marker_path, text).map_err(|error| error.to_string())?;

    audit::write(
        &core.conn,
        core.now(),
        actor,
        Entry {
            actor: None,
            entity: "backup",
            entity_id: &path_string,
            action: "restore_db",
            before: None,
            after: Some(json!({ "snapshotPath": path_string })),
        },
    )
    .map_err(|error| error.to_string())?;

    core.host.request_restart();
    Ok(())
}

/// Read `restore-last-result.json` as the banner envelope expects it.
pub fn read_last_result(data_dir: &Path) -> Value {
    let Some(result) = read_last_result_object(data_dir) else {
        return Value::Null;
    };
    let mut out = Map::new();
    out.insert(
        "success".to_string(),
        Value::Bool(
            result
                .get("success")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        ),
    );
    if let Some(reason) = result.get("reason").and_then(Value::as_str) {
        out.insert("reason".to_string(), json!(reason));
    }
    out.insert(
        "at".to_string(),
        result
            .get("at")
            .filter(|value| value.is_number())
            .cloned()
            .unwrap_or_else(|| json!(0)),
    );
    Value::Object(out)
}

fn read_last_result_object(data_dir: &Path) -> Option<Map<String, Value>> {
    let text = fs::read_to_string(data_dir.join(RESTORE_LAST_RESULT_FILENAME)).ok()?;
    let parsed: Value = serde_json::from_str(&text).ok()?;
    let object = parsed.as_object()?;
    object.get("success")?.as_bool()?;
    Some(object.clone())
}

fn append_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

fn backup_path(db_path: &Path) -> PathBuf {
    append_suffix(db_path, RESTORE_BACKUP_SUFFIX)
}

fn remove_file(path: &Path) {
    let _ = fs::remove_file(path);
}

fn remove_triple(path: &Path) {
    remove_file(path);
    for suffix in SIDE_SUFFIXES {
        remove_file(&append_suffix(path, suffix));
    }
}

fn move_triple(from: &Path, to: &Path) -> std::io::Result<()> {
    if from.is_file() {
        remove_file(to);
        fs::rename(from, to)?;
    }
    Ok(())
}

fn move_side_files(from: &Path, to: &Path) -> std::io::Result<()> {
    for suffix in SIDE_SUFFIXES {
        let source = append_suffix(from, suffix);
        if source.is_file() {
            let target = append_suffix(to, suffix);
            remove_file(&target);
            fs::rename(&source, &target)?;
        }
    }
    Ok(())
}

fn write_last_result(data_dir: &Path, success: bool, reason: Option<&str>) {
    let mut object = Map::new();
    object.insert("success".to_string(), Value::Bool(success));
    if let Some(reason) = reason {
        object.insert("reason".to_string(), json!(reason));
    }
    object.insert("at".to_string(), json!(clock::system_now_ms()));
    if let Ok(text) = serde_json::to_string_pretty(&Value::Object(object)) {
        let _ = fs::write(data_dir.join(RESTORE_LAST_RESULT_FILENAME), text);
    }
}

fn write_audit_marker(data_dir: &Path, marker: &RestoreMarker, archive_sha: &str) {
    let object = json!({
        "snapshotPath": marker.snapshot_path,
        "sha256": archive_sha,
        "requestedAt": marker.requested_at,
        "requestedBy": marker.requested_by,
        "restoredAt": clock::system_now_ms(),
    });
    if let Ok(text) = serde_json::to_string_pretty(&object) {
        let _ = fs::write(data_dir.join(RESTORE_AUDIT_PENDING_FILENAME), text);
    }
}

fn integrity_ok(path: &Path) -> bool {
    let Ok(conn) = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return false;
    };
    conn.query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
        .map(|value| value == "ok")
        .unwrap_or(false)
}

/// ERP-shape probe on a read-only handle: required tables plus schema age.
fn erp_shape(path: &Path, latest_migration: f64) -> Result<(), &'static str> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "corrupt_snapshot")?;
    let mut statement = conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .map_err(|_| "corrupt_snapshot")?;
    let names: Vec<String> = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|_| "corrupt_snapshot")?
        .filter_map(Result::ok)
        .collect();
    if REQUIRED_TABLES
        .iter()
        .any(|table| !names.iter().any(|name| name == table))
    {
        return Err("not_erp_snapshot");
    }
    if let Some(applied) = crate::snapshot::last_applied_migration_millis(&conn) {
        if applied > latest_migration {
            return Err("snapshot_newer_than_app");
        }
    }
    Ok(())
}

/// The company id of a zip entry named exactly the way snapshots name it.
fn company_entry_id(name: &str) -> Option<i64> {
    let id: i64 = name
        .strip_prefix("companies/company-")?
        .strip_suffix(".db")?
        .parse()
        .ok()?;
    (id > 1 && company_entry_name(id) == name).then_some(id)
}

/// Unzip the archive's `erp.db` and company files, and return the last
/// readable manifest, if any. Company files get a name built from their id,
/// so a zip entry can never choose where it lands.
fn extract_snapshot(snapshot: &Path, extract_dir: &Path) -> Result<Option<Value>, ()> {
    fs::create_dir_all(extract_dir).map_err(|_| ())?;
    let file = File::open(snapshot).map_err(|_| ())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|_| ())?;
    let mut extracted: Option<PathBuf> = None;
    let mut manifest: Option<Value> = None;

    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|_| ())?;
        if let Some(id) = company_entry_id(entry.name()) {
            let dest = extract_dir.join(company_file_name(id));
            remove_file(&dest);
            let mut out = File::create(&dest).map_err(|_| ())?;
            std::io::copy(&mut entry, &mut out).map_err(|_| ())?;
            continue;
        }
        let name = Path::new(entry.name())
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .to_string();
        if name == SNAPSHOT_DB_ENTRY && extracted.is_none() {
            let dest = extract_dir.join(SNAPSHOT_DB_ENTRY);
            remove_file(&dest);
            let mut bytes = Vec::new();
            entry.read_to_end(&mut bytes).map_err(|_| ())?;
            let mut out = OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .open(&dest)
                .map_err(|_| ())?;
            std::io::Write::write_all(&mut out, &bytes).map_err(|_| ())?;
            extracted = Some(dest);
        } else if name == SNAPSHOT_MANIFEST_ENTRY && entry.size() < 64 * 1024 {
            let mut bytes = Vec::new();
            entry.read_to_end(&mut bytes).map_err(|_| ())?;
            manifest = serde_json::from_slice(&bytes).ok();
        }
    }

    if extracted.is_none() {
        return Err(());
    }
    Ok(manifest)
}

/// Check `manifest.companies` against the extracted files and the archived
/// home file. Returns the ids to install, or why the snapshot is refused.
fn check_companies(
    manifest: Option<&Value>,
    home: &Path,
    extract_dir: &Path,
) -> Result<Vec<i64>, &'static str> {
    const CORRUPT: &str = "corrupt_snapshot";
    let listed = match manifest.and_then(|value| value.get("companies")) {
        None | Some(Value::Null) => &[][..],
        Some(Value::Array(listed)) => listed,
        Some(_) => return Err(CORRUPT),
    };
    let mut wanted = Vec::new();
    for item in listed {
        let id = item.get("id").and_then(Value::as_i64).ok_or(CORRUPT)?;
        let entry = item.get("entry").and_then(Value::as_str);
        let sha256 = item
            .get("sha256")
            .and_then(Value::as_str)
            .filter(|sha| sha.len() == 64 && sha.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or(CORRUPT)?;
        let file = extract_dir.join(company_file_name(id));
        if id < 2 || entry != Some(company_entry_name(id).as_str()) || !file.is_file() {
            return Err(CORRUPT);
        }
        wanted.push((id, file, sha256));
    }
    let known = Connection::open_with_flags(home, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .and_then(|conn| {
            let has_table: i64 = conn.query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'companies'",
                [],
                |row| row.get(0),
            )?;
            if has_table == 0 {
                Ok(Vec::new())
            } else {
                company_ids(&conn)
            }
        })
        .map_err(|_| CORRUPT)?;
    let mut ids: Vec<i64> = wanted.iter().map(|(id, _, _)| *id).collect();
    ids.sort_unstable();
    // Also refuses a company listed twice.
    if ids != known {
        return Err(CORRUPT);
    }
    for (_, file, sha256) in &wanted {
        if sha256_file(file).map_err(|_| CORRUPT)? != *sha256 {
            return Err("sha256_mismatch");
        }
        if !integrity_ok(file) {
            return Err(CORRUPT);
        }
    }
    Ok(ids)
}

/// Remove what `extract_snapshot` left behind.
fn drop_extracted(extract_dir: &Path) {
    let Ok(entries) = fs::read_dir(extract_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name == SNAPSHOT_DB_ENTRY || is_company_file(&name) {
            remove_file(&entry.path());
        }
    }
}

/// A company file, never one that was set aside.
fn is_company_file(name: &str) -> bool {
    name.strip_prefix("company-")
        .and_then(|rest| rest.strip_suffix(".db"))
        .is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
}

fn checkpoint(path: &Path) {
    if let Ok(conn) = Connection::open(path) {
        let _ = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
    }
}

/// Set every current company file aside and install the archived ones; on
/// failure everything is put back.
fn swap_companies(db_path: &Path, ids: &[i64], extract_dir: &Path) -> std::io::Result<()> {
    let dir = companies_dir(db_path);
    let current: Vec<PathBuf> = fs::read_dir(&dir)
        .map(|entries| {
            entries
                .flatten()
                .filter(|entry| is_company_file(&entry.file_name().to_string_lossy()))
                .map(|entry| entry.path())
                .collect()
        })
        .unwrap_or_default();
    let mut set_aside: Vec<PathBuf> = Vec::new();
    let mut installed: Vec<PathBuf> = Vec::new();
    let swapped = (|| -> std::io::Result<()> {
        for path in current {
            checkpoint(&path);
            let bak = backup_path(&path);
            remove_triple(&bak);
            move_triple(&path, &bak)?;
            set_aside.push(path.clone());
            move_side_files(&path, &bak)?;
        }
        if !ids.is_empty() {
            fs::create_dir_all(&dir)?;
        }
        for id in ids {
            let path = dir.join(company_file_name(*id));
            remove_triple(&path);
            fs::rename(extract_dir.join(company_file_name(*id)), &path)?;
            installed.push(path);
        }
        Ok(())
    })();
    if swapped.is_err() {
        for path in &installed {
            remove_triple(path);
        }
        for path in &set_aside {
            let bak = backup_path(path);
            let _ = move_triple(&bak, path);
            let _ = move_side_files(&bak, path);
        }
    }
    swapped
}

fn latest_migration_millis(migrations_dir: &Path) -> f64 {
    read_migration_journal(migrations_dir)
        .iter()
        .map(|entry| entry.when)
        .fold(0.0_f64, f64::max)
}

/// Apply the pending restore to `db_path`; every failure is recorded in
/// `restore-last-result.json` and leaves the live database untouched.
pub fn perform_restore(
    data_dir: &Path,
    db_path: &Path,
    migrations_dir: &Path,
    marker: &RestoreMarker,
) -> Result<(), String> {
    let snapshot = Path::new(&marker.snapshot_path);
    let extract_dir = data_dir.join(RESTORE_EXTRACT_DIR);
    let extracted = extract_dir.join(SNAPSHOT_DB_ENTRY);
    let audit_marker = data_dir.join(RESTORE_AUDIT_PENDING_FILENAME);

    let fail = |reason: &str| -> Result<(), String> {
        write_last_result(data_dir, false, Some(reason));
        Err(reason.to_string())
    };

    // 1. Archive digest: pinned at request time, else the creation sidecar.
    let Ok(archive_sha) = sha256_file(snapshot) else {
        return fail("corrupt_snapshot");
    };
    let expected = match marker.sha256.as_deref().filter(|sha| !sha.is_empty()) {
        Some(sha) => Some(sha.to_string()),
        None => read_sidecar(snapshot),
    };
    if expected.as_deref().is_some_and(|sha| sha != archive_sha) {
        return fail("sha256_mismatch");
    }

    // 2. Extract `erp.db` (and the last small manifest) without trusting names.
    let manifest = match extract_snapshot(snapshot, &extract_dir) {
        Ok(manifest) => manifest,
        Err(()) => return fail("corrupt_snapshot"),
    };

    // 3. The in-zip manifest pins the extracted database digest.
    if let Some(expected_db) = manifest
        .as_ref()
        .and_then(|value| value.get("dbSha256"))
        .and_then(Value::as_str)
    {
        match sha256_file(&extracted) {
            Ok(digest) if digest == expected_db => {}
            Ok(_) => {
                drop_extracted(&extract_dir);
                return fail("sha256_mismatch");
            }
            Err(_) => {
                drop_extracted(&extract_dir);
                return fail("corrupt_snapshot");
            }
        }
    }

    // 4. Integrity of the extracted database.
    if !integrity_ok(&extracted) {
        drop_extracted(&extract_dir);
        return fail("corrupt_snapshot");
    }

    // 5. ERP shape and schema age.
    if let Err(reason) = erp_shape(&extracted, latest_migration_millis(migrations_dir)) {
        drop_extracted(&extract_dir);
        return fail(reason);
    }

    let companies = match check_companies(manifest.as_ref(), &extracted, &extract_dir) {
        Ok(ids) => ids,
        Err(reason) => {
            drop_extracted(&extract_dir);
            return fail(reason);
        }
    };

    // 6. Pending-audit marker, consumed after boot by `attach_data_dir`.
    write_audit_marker(data_dir, marker, &archive_sha);

    // 7. Fold the live WAL in; best effort only.
    if db_path.is_file() {
        checkpoint(db_path);
    }

    // 8. Rename-only swap with rollback.
    let bak = backup_path(db_path);
    let had_original = db_path.is_file();
    let rollback = || {
        remove_triple(db_path);
        if had_original && bak.is_file() {
            let _ = move_triple(&bak, db_path);
            let _ = move_side_files(&bak, db_path);
        }
    };

    let swapped = (|| -> std::io::Result<()> {
        if had_original {
            remove_triple(&bak);
            move_triple(db_path, &bak)?;
            move_side_files(db_path, &bak)?;
        }
        for suffix in SIDE_SUFFIXES {
            remove_file(&append_suffix(db_path, suffix));
            remove_file(&append_suffix(&extracted, suffix));
        }
        fs::rename(&extracted, db_path)
    })();

    if let Err(error) = swapped {
        rollback();
        remove_file(&audit_marker);
        return fail(&error.to_string());
    }

    // 9. Verify what was swapped in.
    if !integrity_ok(db_path) {
        rollback();
        remove_file(&audit_marker);
        return fail("post_swap_integrity_failed");
    }

    // 10. The other companies, all or nothing together with the home file.
    if let Err(error) = swap_companies(db_path, &companies, &extract_dir) {
        rollback();
        remove_file(&audit_marker);
        return fail(&error.to_string());
    }
    drop_extracted(&extract_dir);

    // 11. Done: the marker must go so the next start does not retry.
    remove_file(&data_dir.join(RESTORE_PENDING_FILENAME));
    write_last_result(data_dir, true, None);
    Ok(())
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let Some((data_dir, _backups_dir)) = core.backup_dirs() else {
        return guard::internal_error("backups are not configured");
    };
    match channel {
        "restore:listPending" => json!({
            "ok": true,
            "pending": read_marker(&data_dir).is_some(),
        }),
        "restore:request" => {
            let Some(name) = payload.get("snapshotName").and_then(Value::as_str) else {
                return guard::validation_failed(channel, "snapshotName: not a string");
            };
            match request_by_name(core, name, ctx_actor) {
                Ok(()) => json!({ "ok": true }),
                Err(reason) => failure(&reason),
            }
        }
        "restore:lastResult" => json!({
            "ok": true,
            "lastRestore": read_last_result(&data_dir),
        }),
        _ => guard::internal_error("unknown restore channel"),
    }
}
