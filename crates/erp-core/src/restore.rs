//! Restore request handling and startup restore.
//!
//! A restore is split across two app runs:
//!
//! - `restore:request` (this module's `request_by_name`) runs in the live app.
//!   It takes a snapshot of the live books, writes `restore-pending.json` with
//!   the snapshot path, the pinned digest and the requesting session user,
//!   audits the request in the live database and asks the shell to restart.
//! - `boot::prepare` runs at the NEXT start, before `Core::open`. The request
//!   is used up at once: a restore is tried one time, and its outcome is in
//!   `restore-last-result.json`. The archive is validated (digest, integrity,
//!   ERP shape, schema age), then every file of the install is swapped as one
//!   set (`swap.rs`): erp.db, the other companies and, when the backup carries
//!   it, the password secret. The old files are kept as
//!   `<file>.bak-pre-restore-<stamp>`; the newest sets stay.
//!
//! A start that finds a half-done swap puts the old files back, or finishes
//! the tidying when every new file was in place ([`recover`]).

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

use regex::Regex;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Map, Value};

use crate::audit::{self, Entry};
use crate::backup::job::{self, Purpose};
use crate::clock;
use crate::company_db::{companies_dir, company_file_name, company_ids, with_suffix};
use crate::dispatch::Core;
use crate::error::CoreError;
use crate::guard;
use crate::pepper::{self, PEPPER_FILE_NAME};
use crate::schedule::STATUS_FILENAME;
use crate::snapshot::{
    self, company_entry_name, read_migration_journal, read_sidecar, sha256_file, stamp_utc,
    write_durable, DATA_DAMAGED, SNAPSHOT_DB_ENTRY, SNAPSHOT_MANIFEST_ENTRY, SNAPSHOT_PEPPER_ENTRY,
};

mod carry;
mod swap;

use swap::{Phase, Stage, Swap};

pub(crate) use swap::STAGE_FILENAME;

/// The marker written by a restore request and consumed at the next start.
pub const RESTORE_PENDING_FILENAME: &str = "restore-pending.json";

/// Part of the name of every file set aside by a restore.
pub const RESTORE_BACKUP_SUFFIX: &str = ".bak-pre-restore";

/// The result file read by the renderer banner.
pub const RESTORE_LAST_RESULT_FILENAME: &str = "restore-last-result.json";

/// Marker telling the next boot to write the `restore_db` audit row.
pub const RESTORE_AUDIT_PENDING_FILENAME: &str = "restore-audit-pending.json";

/// The folder the archive is unzipped into (inside the data folder, so that
/// moving a file into place is a rename).
const RESTORE_EXTRACT_DIR: &str = "restore-extract";

/// How many sets of files from before a restore are kept.
const KEPT_SETS: usize = 3;

/// Tables every ERP database has; a snapshot without them is refused.
const REQUIRED_TABLES: [&str; 3] = ["__drizzle_migrations", "users", "audit_log"];

/// How a restore ended: whom to sign in as when that changed, or why not.
pub(crate) type Outcome = Result<Option<String>, String>;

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

    // The app restarts right after this: a backup under way gives way.
    if !job::stop_running(&data_dir) {
        return Err(job::RUNNING.to_string());
    }
    // The books as they are now. Damaged books cannot be copied this way and
    // may be the very reason to restore; the swap keeps those files anyway.
    let saved = core
        .begin_backup(Purpose::BeforeRestore, actor)
        .and_then(|backup| backup.run().result());
    if let Err(error) = saved {
        let reason = snapshot::reason(&error);
        if reason != DATA_DAMAGED {
            return Err(reason);
        }
    }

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
    let text =
        serde_json::to_string_pretty(&Value::Object(marker)).map_err(|error| error.to_string())?;
    write_durable(&marker_path, text.as_bytes()).map_err(|error| snapshot::io_reason(&error))?;

    let audited = audit::write(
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
    );
    if let Err(error) = audited {
        // The person is told it failed, so it must not run later.
        let _ = fs::remove_file(&marker_path);
        return Err(snapshot::reason(&error));
    }

    core.host.request_restart();
    Ok(())
}

/// Ask for `snapshot` at a start that found no books to open. Nobody can be
/// signed in then, and there is nothing to copy first.
pub(crate) fn request_without_books(
    data_dir: &Path,
    snapshot: &snapshot::SnapshotMeta,
) -> Result<(), CoreError> {
    let marker = json!({
        "snapshotPath": snapshot.path,
        "requestedAt": clock::system_now_ms(),
        "requestedBy": Value::Null,
        "sha256": snapshot.sha256,
    });
    write_durable(
        &data_dir.join(RESTORE_PENDING_FILENAME),
        serde_json::to_string_pretty(&marker)?.as_bytes(),
    )?;
    Ok(())
}

/// Read `restore-last-result.json` as the banner envelope expects it.
pub fn read_last_result(data_dir: &Path) -> Value {
    let Some(result) = read_last_result_object(data_dir) else {
        return Value::Null;
    };
    let mut out = Map::new();
    out.insert("success".to_string(), result["success"].clone());
    for key in ["reason", "signInAs"] {
        if let Some(text) = result.get(key).and_then(Value::as_str) {
            out.insert(key.to_string(), json!(text));
        }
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

/// Tell the app how the restore ended.
fn report(data_dir: &Path, outcome: &Outcome) -> io::Result<()> {
    let mut object = Map::new();
    object.insert("success".to_string(), Value::Bool(outcome.is_ok()));
    match outcome {
        Ok(Some(username)) => object.insert("signInAs".to_string(), json!(username)),
        Ok(None) => None,
        Err(reason) => object.insert("reason".to_string(), json!(reason)),
    };
    object.insert("at".to_string(), json!(clock::system_now_ms()));
    let text = serde_json::to_vec_pretty(&Value::Object(object))?;
    swap::write(&data_dir.join(RESTORE_LAST_RESULT_FILENAME), &text)
}

fn read_only(path: &Path) -> rusqlite::Result<Connection> {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
}

/// Whether SQLite finds nothing wrong anywhere in the database.
pub(crate) fn is_sound(conn: &Connection) -> bool {
    conn.query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
        .is_ok_and(|value| value == "ok")
}

fn integrity_ok(path: &Path) -> bool {
    read_only(path).is_ok_and(|conn| is_sound(&conn))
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

/// What a valid archive brings.
struct Extracted {
    companies: Vec<i64>,
    /// Companies the backup had to leave out.
    left_out: Vec<i64>,
    has_pepper: bool,
}

fn write_entry(entry: &mut impl io::Read, dest: &Path) -> Result<(), String> {
    // A read error is a damaged archive, a write error is this PC's.
    let mut out = File::create(dest).map_err(|error| snapshot::io_reason(&error))?;
    let mut buffer = vec![0_u8; 64 * 1024];
    loop {
        let read = entry.read(&mut buffer).map_err(|_| CORRUPT)?;
        if read == 0 {
            break;
        }
        io::Write::write_all(&mut out, &buffer[..read])
            .map_err(|error| snapshot::io_reason(&error))?;
    }
    out.sync_all().map_err(|error| snapshot::io_reason(&error))
}

const CORRUPT: &str = "corrupt_snapshot";
const MISMATCH: &str = "sha256_mismatch";

/// Unzip the archive's `erp.db`, company files and password secret, and return
/// the last readable manifest, if any. Company files get a name built from
/// their id, so a zip entry can never choose where it lands.
fn extract_snapshot(snapshot: &Path, extract_dir: &Path) -> Result<Option<Value>, String> {
    if extract_dir.exists() {
        fs::remove_dir_all(extract_dir).map_err(|error| snapshot::io_reason(&error))?;
    }
    fs::create_dir_all(extract_dir).map_err(|error| snapshot::io_reason(&error))?;
    let file = File::open(snapshot).map_err(|_| CORRUPT)?;
    let mut archive = zip::ZipArchive::new(file).map_err(|_| CORRUPT)?;
    let mut has_home = false;
    let mut manifest: Option<Value> = None;

    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|_| CORRUPT)?;
        if let Some(id) = company_entry_id(entry.name()) {
            write_entry(&mut entry, &extract_dir.join(company_file_name(id)))?;
            continue;
        }
        if entry.name() == SNAPSHOT_PEPPER_ENTRY && entry.size() < 4 * 1024 {
            write_entry(&mut entry, &extract_dir.join(SNAPSHOT_PEPPER_ENTRY))?;
            continue;
        }
        let name = Path::new(entry.name())
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .to_string();
        if name == SNAPSHOT_DB_ENTRY && !has_home {
            write_entry(&mut entry, &extract_dir.join(SNAPSHOT_DB_ENTRY))?;
            has_home = true;
        } else if name == SNAPSHOT_MANIFEST_ENTRY && entry.size() < 1024 * 1024 {
            let mut bytes = Vec::new();
            io::Read::read_to_end(&mut entry, &mut bytes).map_err(|_| CORRUPT)?;
            manifest = serde_json::from_slice(&bytes).ok();
        }
    }
    if has_home {
        Ok(manifest)
    } else {
        Err(CORRUPT.to_string())
    }
}

/// The companies in a home file; none in one from before there were any.
fn companies_in(home: &Path) -> rusqlite::Result<Vec<i64>> {
    let conn = read_only(home)?;
    let has_table: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'companies'",
        [],
        |row| row.get(0),
    )?;
    if has_table == 0 {
        return Ok(Vec::new());
    }
    company_ids(&conn)
}

/// Check `manifest.companies` against the extracted files and the archived
/// home file. Every company of the home file is either in the archive or named
/// in `manifest.missingCompanies`.
fn check_companies(
    manifest: Option<&Value>,
    home: &Path,
    extract_dir: &Path,
) -> Result<(Vec<i64>, Vec<i64>), &'static str> {
    let list = |key: &str| match manifest.and_then(|value| value.get(key)) {
        None | Some(Value::Null) => Ok(&[][..]),
        Some(Value::Array(listed)) => Ok(&listed[..]),
        Some(_) => Err(CORRUPT),
    };
    let id_of = |item: &Value| {
        item.get("id")
            .and_then(Value::as_i64)
            .filter(|id| *id > 1)
            .ok_or(CORRUPT)
    };
    let mut wanted = Vec::new();
    for item in list("companies")? {
        let id = id_of(item)?;
        let entry = item.get("entry").and_then(Value::as_str);
        let sha256 = item
            .get("sha256")
            .and_then(Value::as_str)
            .filter(|sha| sha.len() == 64 && sha.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or(CORRUPT)?;
        let file = extract_dir.join(company_file_name(id));
        if entry != Some(company_entry_name(id).as_str()) || !file.is_file() {
            return Err(CORRUPT);
        }
        wanted.push((id, file, sha256));
    }
    let left_out = list("missingCompanies")?
        .iter()
        .map(id_of)
        .collect::<Result<Vec<i64>, _>>()?;

    let mut ids: Vec<i64> = wanted.iter().map(|(id, _, _)| *id).collect();
    ids.sort_unstable();
    let mut all = ids.clone();
    all.extend(&left_out);
    all.sort_unstable();
    // Also refuses a company listed twice.
    if all != companies_in(home).map_err(|_| CORRUPT)? {
        return Err(CORRUPT);
    }
    for (_, file, sha256) in &wanted {
        if sha256_file(file).map_err(|_| CORRUPT)? != *sha256 {
            return Err(MISMATCH);
        }
        if !integrity_ok(file) {
            return Err(CORRUPT);
        }
    }
    Ok((ids, left_out))
}

/// Make the password secret of the backup ready to move in. False when the
/// backup has none (every backup made before it was included).
fn check_pepper(manifest: Option<&Value>, extract_dir: &Path) -> Result<bool, String> {
    let listed = match manifest.and_then(|value| value.get("pepper")) {
        None | Some(Value::Null) => return Ok(false),
        Some(listed) => listed,
    };
    let file = extract_dir.join(SNAPSHOT_PEPPER_ENTRY);
    let digest = sha256_file(&file).map_err(|_| CORRUPT)?;
    if listed.get("sha256").and_then(Value::as_str) != Some(digest.as_str()) {
        return Err(MISMATCH.to_string());
    }
    let text = fs::read_to_string(&file).map_err(|_| CORRUPT)?;
    let _ = fs::remove_file(&file);
    pepper::write_install_pepper(extract_dir, &text).map_err(|error| snapshot::reason(&error))?;
    Ok(true)
}

/// Unzip the archive and check everything in it.
fn extract_and_check(
    snapshot: &Path,
    extract_dir: &Path,
    migrations_dir: &Path,
) -> Result<Extracted, String> {
    let manifest = extract_snapshot(snapshot, extract_dir)?;
    let home = extract_dir.join(SNAPSHOT_DB_ENTRY);
    if let Some(expected) = manifest
        .as_ref()
        .and_then(|value| value.get("dbSha256"))
        .and_then(Value::as_str)
    {
        if sha256_file(&home).map_err(|_| CORRUPT)? != expected {
            return Err(MISMATCH.to_string());
        }
    }
    if !integrity_ok(&home) {
        return Err(CORRUPT.to_string());
    }
    erp_shape(&home, latest_migration_millis(migrations_dir))?;
    let (companies, left_out) = check_companies(manifest.as_ref(), &home, extract_dir)?;
    Ok(Extracted {
        companies,
        left_out,
        has_pepper: check_pepper(manifest.as_ref(), extract_dir)?,
    })
}

/// A company file, never one that was set aside.
fn is_company_file(name: &str) -> bool {
    name.strip_prefix("company-")
        .and_then(|rest| rest.strip_suffix(".db"))
        .is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
}

/// Fold the write-ahead log in; best effort, a log that stays moves along.
fn checkpoint(path: &Path) {
    if let Ok(conn) = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE) {
        let _ = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
    }
}

/// The company files in place now, by id.
fn live_companies(db_path: &Path) -> BTreeSet<i64> {
    fs::read_dir(companies_dir(db_path))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            is_company_file(&name)
                .then(|| {
                    name["company-".len()..name.len() - ".db".len()]
                        .parse()
                        .ok()
                })
                .flatten()
        })
        .collect()
}

/// Whether company `id` is the same company in both home files. When the live
/// one cannot tell, it is: its file must not be put away on a guess.
fn is_same_company(live_home: &Path, restored_home: &Path, id: i64) -> bool {
    let origin = |home: &Path| {
        read_only(home)
            .ok()?
            .query_row(
                "SELECT created_at, created_by_user_id FROM companies WHERE id = ?",
                [id],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?)),
            )
            .optional()
            .ok()
    };
    match origin(live_home) {
        None => true,
        Some(live) => live.is_some() && Some(live) == origin(restored_home),
    }
}

/// Every file that changes place, erp.db last.
fn plan(data_dir: &Path, db_path: &Path, extract_dir: &Path, new: &Extracted) -> Vec<Swap> {
    let relative = |path: &Path| {
        path.strip_prefix(data_dir)
            .unwrap_or(path)
            .to_string_lossy()
            .into_owned()
    };
    let swap = |live: PathBuf, extracted: Option<&str>| Swap {
        had_live: live.exists(),
        live: relative(&live),
        new: extracted.map(|name| relative(&extract_dir.join(name))),
    };

    let mut companies: BTreeMap<i64, bool> = live_companies(db_path)
        .into_iter()
        .filter(|id| {
            // The backup has no copy of this company: its file stays.
            !(new.left_out.contains(id)
                && is_same_company(db_path, &extract_dir.join(SNAPSHOT_DB_ENTRY), *id))
        })
        .map(|id| (id, false))
        .collect();
    companies.extend(new.companies.iter().map(|id| (*id, true)));

    let mut files: Vec<Swap> = companies
        .into_iter()
        .map(|(id, is_new)| {
            let name = company_file_name(id);
            swap(
                companies_dir(db_path).join(&name),
                is_new.then_some(name.as_str()),
            )
        })
        .collect();
    if new.has_pepper {
        files.push(swap(
            data_dir.join(PEPPER_FILE_NAME),
            Some(PEPPER_FILE_NAME),
        ));
    }
    files.push(swap(db_path.to_path_buf(), Some(SNAPSHOT_DB_ENTRY)));
    files
}

/// A file set aside by a restore: its live name, the stamp of its set (empty
/// for the single set of earlier versions).
fn kept_files(data_dir: &Path, db_path: &Path) -> Vec<(PathBuf, PathBuf, String)> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let name = RE.get_or_init(|| {
        Regex::new(r"^(.+)\.bak-pre-restore(?:-(\d{8}-\d{6}(?:-\d+)?))?(?:-wal|-shm|-journal)?$")
            .expect("kept file regex")
    });
    [data_dir.to_path_buf(), companies_dir(db_path)]
        .iter()
        .filter_map(|dir| fs::read_dir(dir).ok())
        .flat_map(|entries| entries.flatten())
        .filter_map(|entry| {
            let file_name = entry.file_name();
            let found = name.captures(file_name.to_str()?)?;
            let path = entry.path();
            let live = path.with_file_name(&found[1]);
            let set = found.get(2).map_or("", |set| set.as_str()).to_string();
            Some((path, live, set))
        })
        .collect()
}

/// A stamp no earlier set uses.
fn new_set_id(data_dir: &Path, db_path: &Path) -> String {
    let used: BTreeSet<String> = kept_files(data_dir, db_path)
        .into_iter()
        .map(|(_, _, set)| set)
        .collect();
    let stamp = stamp_utc(clock::system_now());
    let mut id = stamp.clone();
    let mut next = 1;
    while used.contains(&id) {
        id = format!("{stamp}-{next}");
        next += 1;
    }
    id
}

/// Delete all but the newest sets. A kept file whose live file is gone may be
/// the only copy of that company, so it always stays.
fn prune_kept(data_dir: &Path, db_path: &Path, current: &str) {
    let files = kept_files(data_dir, db_path);
    let mut sets: Vec<&str> = files.iter().map(|(_, _, set)| set.as_str()).collect();
    sets.sort_unstable_by(|a, b| (*b == current, *b).cmp(&(*a == current, *a)));
    sets.dedup();
    sets.truncate(KEPT_SETS);
    for (path, live, set) in &files {
        if !sets.contains(&set.as_str()) && live.exists() {
            let _ = swap::remove(path);
        }
    }
}

/// Undoing did not work: the start must stop, with every old file on disk.
fn blocked(data_dir: &Path, error: &io::Error) -> CoreError {
    CoreError::Invalid(format!(
        "A restore was interrupted and cannot be undone yet, because a file in {} is in use or cannot be written. Close other programs that may use that folder (backup, sync or antivirus programs), then start CodeWorks ERP again. Your data is still there: do not delete anything in that folder. ({error})",
        data_dir.display()
    ))
}

/// Put the old files back, whatever has moved, and say why.
fn cancel(data_dir: &Path, stage: &Stage, reason: String) -> Result<Outcome, CoreError> {
    stage
        .roll_back(data_dir)
        .and_then(|()| Stage::clear(data_dir))
        .map_err(|error| blocked(data_dir, &error))?;
    let _ = fs::remove_dir_all(data_dir.join(RESTORE_EXTRACT_DIR));
    let outcome = Err(reason);
    // Losing this message loses no data.
    let _ = report(data_dir, &outcome);
    Ok(outcome)
}

/// Every new file is in place: tidy up. Runs again at the next start when it
/// is cut off or cannot leave its message.
fn finish(data_dir: &Path, db_path: &Path, stage: Stage) -> Outcome {
    let audited = serde_json::to_vec_pretty(&stage.audit)
        .map_err(io::Error::from)
        .and_then(|text| swap::write(&data_dir.join(RESTORE_AUDIT_PENDING_FILENAME), &text));
    let outcome = Ok(stage.sign_in_as);
    let told = audited.and_then(|()| report(data_dir, &outcome));
    // Problems of earlier backups were about the data that is gone now.
    let _ = swap::remove(&data_dir.join(STATUS_FILENAME));
    let _ = fs::remove_dir_all(data_dir.join(RESTORE_EXTRACT_DIR));
    prune_kept(data_dir, db_path, &stage.id);
    if told.is_ok() {
        let _ = Stage::clear(data_dir);
    }
    outcome
}

/// Finish or undo what an earlier start left half done. Runs before anything
/// else touches the data folder.
pub(crate) fn recover(data_dir: &Path, db_path: &Path) -> Result<Option<Outcome>, CoreError> {
    let Some(stage) = Stage::load(data_dir).map_err(|error| blocked(data_dir, &error))? else {
        return recover_unstaged(data_dir, db_path);
    };
    match stage.phase {
        Phase::Checking => {
            // It had its one try.
            swap::remove(&data_dir.join(RESTORE_PENDING_FILENAME))
                .map_err(|error| blocked(data_dir, &error))?;
            cancel(data_dir, &stage, "interrupted".to_string()).map(Some)
        }
        Phase::Swapping => cancel(data_dir, &stage, "interrupted".to_string()).map(Some),
        Phase::Committed => Ok(Some(finish(data_dir, db_path, stage))),
    }
}

/// Earlier builds kept no stage and one copy, `erp.db.bak-pre-restore`. Cut
/// off at the wrong moment they left only that copy; it holds the live books
/// when the request is still there or when no backup is newer.
fn recover_unstaged(data_dir: &Path, db_path: &Path) -> Result<Option<Outcome>, CoreError> {
    let kept = with_suffix(db_path, RESTORE_BACKUP_SUFFIX);
    if db_path.exists() || !kept.is_file() {
        return Ok(None);
    }
    let request = data_dir.join(RESTORE_PENDING_FILENAME);
    let was_interrupted = request.exists();
    if !was_interrupted {
        let kept_at = fs::metadata(&kept)?
            .modified()?
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |time| time.as_millis() as i64);
        let newest = snapshot::newest_snapshot_ms(&data_dir.join("backups"), i64::MAX);
        if newest.is_some_and(|newest| newest > kept_at) {
            return Ok(None);
        }
    }
    let moved = (|| {
        // The log first: once erp.db is back, nothing looks here again.
        let (kept_log, log) = (with_suffix(&kept, "-wal"), with_suffix(db_path, "-wal"));
        if kept_log.exists() {
            if log.exists() {
                swap::rename(&log, &with_suffix(&log, ".stray"))?;
            }
            swap::rename(&kept_log, &log)?;
        }
        swap::remove(&request)?;
        swap::rename(&kept, db_path)
    })();
    moved.map_err(|error| blocked(data_dir, &error))?;
    let reason = if was_interrupted {
        "interrupted"
    } else {
        "recovered_copy"
    };
    let outcome = Err(reason.to_string());
    let _ = report(data_dir, &outcome);
    Ok(Some(outcome))
}

fn latest_migration_millis(migrations_dir: &Path) -> f64 {
    read_migration_journal(migrations_dir)
        .iter()
        .map(|entry| entry.when)
        .fold(0.0_f64, f64::max)
}

/// Try the requested restore, if there is one. The request is used up first.
pub(crate) fn run_pending(
    data_dir: &Path,
    db_path: &Path,
    migrations_dir: &Path,
) -> Result<Option<Outcome>, CoreError> {
    let request = data_dir.join(RESTORE_PENDING_FILENAME);
    if !request.exists() {
        return Ok(None);
    }
    let marker = read_marker(data_dir)
        .filter(|marker| inside_backups(&data_dir.join("backups"), &marker.snapshot_path));
    let stage = Stage {
        format: 1,
        id: new_set_id(data_dir, db_path),
        phase: Phase::Checking,
        audit: Value::Null,
        sign_in_as: None,
        files: Vec::new(),
    };
    if let Err(error) = stage.save(data_dir).and_then(|()| swap::remove(&request)) {
        let _ = fs::remove_file(&request);
        return cancel(data_dir, &stage, snapshot::io_reason(&error)).map(Some);
    }
    match marker {
        Some(marker) => perform_restore(data_dir, db_path, migrations_dir, &marker, stage),
        None => cancel(data_dir, &stage, "invalid_request".to_string()),
    }
    .map(Some)
}

/// Check the archive, then swap every file. A failure puts everything back;
/// an error means that did not work and the app must not open the data.
fn perform_restore(
    data_dir: &Path,
    db_path: &Path,
    migrations_dir: &Path,
    marker: &RestoreMarker,
    mut stage: Stage,
) -> Result<Outcome, CoreError> {
    let extract_dir = data_dir.join(RESTORE_EXTRACT_DIR);
    let ready = (|| -> Result<Vec<Swap>, String> {
        // The digest is pinned at request time, else by the creation sidecar.
        let snapshot = Path::new(&marker.snapshot_path);
        let archive_sha = sha256_file(snapshot).map_err(|_| CORRUPT)?;
        let expected = marker
            .sha256
            .clone()
            .filter(|sha| !sha.is_empty())
            .or_else(|| read_sidecar(snapshot));
        if expected.is_some_and(|sha| sha != archive_sha) {
            return Err(MISMATCH.to_string());
        }
        let extracted = extract_and_check(snapshot, &extract_dir, migrations_dir)?;

        for id in live_companies(db_path) {
            checkpoint(&companies_dir(db_path).join(company_file_name(id)));
        }
        checkpoint(db_path);

        if let Some(id) = marker
            .requested_by
            .as_deref()
            .filter(|_| !extracted.has_pepper)
        {
            let restored = extract_dir.join(SNAPSHOT_DB_ENTRY);
            if let Some(person) = carry::requester(db_path, &restored, id)? {
                let username = person
                    .carry_into(
                        &restored,
                        migrations_dir,
                        clock::system_now(),
                        &marker.snapshot_path,
                    )
                    .map_err(|error| snapshot::reason(&error))?;
                stage.sign_in_as = Some(username);
            }
        }
        stage.audit = json!({
            "snapshotPath": marker.snapshot_path,
            "sha256": archive_sha,
            "requestedAt": marker.requested_at,
            "requestedBy": marker.requested_by,
            "restoredAt": clock::system_now_ms(),
        });
        if !extracted.companies.is_empty() {
            fs::create_dir_all(companies_dir(db_path))
                .map_err(|error| snapshot::io_reason(&error))?;
        }
        Ok(plan(data_dir, db_path, &extract_dir, &extracted))
    })();
    stage.files = match ready {
        Ok(files) => files,
        Err(reason) => return cancel(data_dir, &stage, reason),
    };

    stage.phase = Phase::Swapping;
    let swapped = stage
        .save(data_dir)
        .and_then(|()| stage.swap(data_dir))
        .map_err(|error| snapshot::io_reason(&error))
        .and_then(|()| {
            if integrity_ok(db_path) {
                Ok(())
            } else {
                Err("post_swap_integrity_failed".to_string())
            }
        })
        .and_then(|()| {
            stage.phase = Phase::Committed;
            stage
                .save(data_dir)
                .map_err(|error| snapshot::io_reason(&error))
        });
    match swapped {
        Ok(()) => Ok(finish(data_dir, db_path, stage)),
        Err(reason) => cancel(data_dir, &stage, reason),
    }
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

/// Lets tests stop or fail the start before any step that changes a file.
#[cfg(test)]
mod fault {
    use std::cell::Cell;
    use std::io;

    #[derive(Clone, Copy, PartialEq)]
    pub enum Fault {
        /// The process is gone: no clean-up code runs.
        PowerLoss,
        /// This one step fails.
        Once,
        /// This step and every later one fail.
        FromHere,
    }

    pub struct PowerLost;

    thread_local! {
        static PLAN: Cell<Option<(u32, Fault)>> = const { Cell::new(None) };
        static STEPS: Cell<u32> = const { Cell::new(0) };
    }

    pub fn arm(plan: Option<(u32, Fault)>) {
        PLAN.set(plan);
        STEPS.set(0);
    }

    pub fn steps() -> u32 {
        STEPS.get()
    }

    pub fn before_step() -> io::Result<()> {
        let step = STEPS.get();
        STEPS.set(step + 1);
        let refused = || Err(io::Error::other("injected"));
        match PLAN.get() {
            Some((at, Fault::PowerLoss)) if at == step => {
                std::panic::resume_unwind(Box::new(PowerLost))
            }
            Some((at, Fault::Once)) if at == step => refused(),
            Some((at, Fault::FromHere)) if at <= step => refused(),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_other_pc;
