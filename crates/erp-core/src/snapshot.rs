//! Snapshot archives: naming, stamps, digests and the file helpers shared by
//! the backup, restore and off-site modules.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use chrono::{Datelike, NaiveDate, TimeZone, Timelike, Utc};
use regex::Regex;
use rusqlite::{Connection, DatabaseName, OpenFlags};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use crate::backup::job::{Stop, View};
use crate::company_db::{company_file_name, with_suffix};
use crate::error::CoreError;
use crate::jsfmt::js_trim;
use crate::restore::is_sound;

/// The name (not path) of the single database file stored inside a snapshot zip.
pub const SNAPSHOT_DB_ENTRY: &str = "erp.db";

/// The manifest entry written into every snapshot zip.
pub const SNAPSHOT_MANIFEST_ENTRY: &str = "manifest.json";

/// The secret password hashes are made with, so that people can sign in after
/// a restore on another PC. Listed with its digest as `manifest.pepper`.
pub(crate) const SNAPSHOT_PEPPER_ENTRY: &str = "auth-pepper.txt";

/// Ends the name of an archive that is still being written.
const PART_SUFFIX: &str = ".part";

/// Reason code: the live books are damaged, so a copy would be useless.
pub(crate) const DATA_DAMAGED: &str = "backup_data_damaged";

/// How far ahead of the clock a snapshot may be stamped before the stamp is
/// taken for one of a clock that was wrong.
const CLOCK_SLACK_MS: i64 = 5 * 60_000;

/// A company a snapshot had to leave out.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct MissingCompany {
    pub id: i64,
    pub name: String,
}

/// What goes into a snapshot, all as it was at one moment.
pub(crate) struct Contents {
    pub home: View,
    /// The other companies, ascending by id.
    pub companies: Vec<(MissingCompany, View)>,
    pub missing: Vec<MissingCompany>,
    pub pepper: String,
}

/// Metadata of one snapshot archive.
#[derive(Debug, Clone)]
pub struct SnapshotMeta {
    pub path: String,
    pub size_bytes: u64,
    pub sha256: String,
    pub created_at: i64,
    pub kind: &'static str,
    /// Companies it does not hold. Only known for a snapshot just made; see
    /// [`missing_companies`] for one on disk.
    pub missing: Vec<MissingCompany>,
}

impl SnapshotMeta {
    /// The parity envelope: `{ok,path,sizeBytes,sha256,createdAt,kind}`, and
    /// `missing` with company names when the snapshot is incomplete.
    pub fn to_json(&self) -> Value {
        let mut object = json!({
            "ok": true,
            "path": self.path,
            "sizeBytes": self.size_bytes,
            "sha256": self.sha256,
            "createdAt": self.created_at,
            "kind": self.kind,
        });
        if !self.missing.is_empty() {
            let names: Vec<&str> = self.missing.iter().map(|c| c.name.as_str()).collect();
            object["missing"] = json!(names);
        }
        object
    }
}

/// Write a file so that after a power cut it holds the old content or the new
/// one: to a temporary name, onto the disk, then renamed.
pub(crate) fn write_durable(path: &Path, content: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let temp = with_suffix(path, ".tmp");
    let written = File::create(&temp)
        .and_then(|mut file| {
            file.write_all(content)?;
            file.sync_all()
        })
        .and_then(|()| fs::rename(&temp, path));
    if written.is_err() {
        let _ = fs::remove_file(&temp);
        return written;
    }
    settle(path);
    Ok(())
}

/// Get a rename onto the disk. The content already is, so this is an extra.
fn settle(path: &Path) {
    #[cfg(windows)]
    let file = OpenOptions::new().write(true).open(path);
    #[cfg(not(windows))]
    let file = File::open(path.parent().unwrap_or(path));
    let _ = file.and_then(|file| file.sync_all());
}

/// A short code for the errors a person can do something about, else the text.
pub(crate) fn io_reason(error: &io::Error) -> String {
    let code = error.raw_os_error();
    let full: &[i32] = if cfg!(windows) { &[39, 112] } else { &[28] };
    if code.is_some_and(|code| full.contains(&code)) {
        "disk_full".to_string()
    } else if cfg!(windows) && matches!(code, Some(5 | 32 | 33)) {
        "file_in_use".to_string()
    } else {
        error.to_string()
    }
}

pub(crate) fn reason(error: &CoreError) -> String {
    use rusqlite::ErrorCode;
    match error {
        CoreError::Io(error) => io_reason(error),
        CoreError::Sqlite(rusqlite::Error::SqliteFailure(failure, _)) => match failure.code {
            ErrorCode::DiskFull => "disk_full".to_string(),
            ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked => "file_in_use".to_string(),
            ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase => DATA_DAMAGED.to_string(),
            _ => error.to_string(),
        },
        _ => error.to_string(),
    }
}

fn snapshot_name_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^erp-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(-manual)?(?:-(\d+))?\.zip$")
            .expect("snapshot name regex")
    })
}

fn sidecar_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[0-9a-f]{64}$").expect("sidecar regex"))
}

fn pad(value: u32) -> String {
    format!("{value:02}")
}

/// `yyyymmdd-hhmmss` in UTC — the documented filename convention.
pub fn stamp_utc(secs: i64) -> String {
    match Utc.timestamp_opt(secs, 0).single() {
        Some(now) => format!(
            "{:04}{}{}-{}{}{}",
            now.year(),
            pad(now.month()),
            pad(now.day()),
            pad(now.hour()),
            pad(now.minute()),
            pad(now.second()),
        ),
        None => "19700101-000000".to_string(),
    }
}

/// `2027-01-15T08:00:00.000Z` — the manifest timestamp.
pub fn iso_millis(ms: i64) -> String {
    match Utc.timestamp_millis_opt(ms).single() {
        Some(now) => format!(
            "{:04}-{}-{}T{}:{}:{:02}.{:03}Z",
            now.year(),
            pad(now.month()),
            pad(now.day()),
            pad(now.hour()),
            pad(now.minute()),
            now.second(),
            now.timestamp_subsec_millis(),
        ),
        None => "1970-01-01T00:00:00.000Z".to_string(),
    }
}

/// Parse an `erp-{yyyymmdd-hhmmss}[-manual][-N].zip` name (UTC stamp).
///
/// Returns `(createdAt ms, kind, seq)`. Only ASCII names are considered,
/// like the JavaScript `\d`-only regex.
pub fn parse_snapshot_name(name: &str) -> Option<(i64, &'static str, u32)> {
    if !name.is_ascii() {
        return None;
    }
    let captures = snapshot_name_regex().captures(name)?;
    let field = |index: usize| captures.get(index)?.as_str().parse::<u32>().ok();
    let year = field(1)? as i32;
    let month = field(2)?;
    let day = field(3)?;
    let hour = field(4)?;
    let minute = field(5)?;
    let second = field(6)?;
    let date = NaiveDate::from_ymd_opt(year, month, day)?;
    let time = date.and_hms_opt(hour, minute, second)?;
    let created_at = time.and_utc().timestamp_millis();
    let kind = if captures.get(7).is_some() {
        "manual"
    } else {
        "auto"
    };
    let seq = match captures.get(8) {
        Some(group) => group.as_str().parse::<u32>().ok()?,
        None => 0,
    };
    Some((created_at, kind, seq))
}

/// Stream `path` through SHA-256 and return lowercase hex.
pub fn sha256_file(path: &Path) -> Result<String, CoreError> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn sidecar_path(zip: &Path) -> PathBuf {
    with_suffix(zip, ".sha256")
}

/// Read `<zip>.sha256`; only a trimmed lowercase 64-hex string counts.
pub fn read_sidecar(zip: &Path) -> Option<String> {
    let text = fs::read_to_string(sidecar_path(zip)).ok()?;
    let digest = js_trim(&text);
    if sidecar_regex().is_match(digest) {
        Some(digest.to_string())
    } else {
        None
    }
}

/// Copy the live database into `dest` with SQLite's online backup API.
pub fn copy_live_db(conn: &Connection, dest: &Path) -> Result<(), CoreError> {
    conn.backup(DatabaseName::Main, dest, None)?;
    Ok(())
}

fn zip_error(err: zip::result::ZipError) -> CoreError {
    CoreError::Invalid(err.to_string())
}

/// The first free archive name for `stem`.
///
/// The second snapshot in the same second becomes `-1`, then `-2`, ... (up to
/// 999).
fn free_zip_path(dir: &Path, stem: &str) -> Result<PathBuf, CoreError> {
    (0..1000)
        .map(|n| match n {
            0 => dir.join(format!("{stem}.zip")),
            _ => dir.join(format!("{stem}-{n}.zip")),
        })
        .find(|path| !path.exists())
        .ok_or_else(|| {
            CoreError::Invalid(format!(
                "could not reserve a unique snapshot name for {stem}"
            ))
        })
}

/// Archives that were still being written when the app ended.
pub(crate) fn remove_unfinished(dir: &Path) {
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name
            .strip_suffix(PART_SUFFIX)
            .is_some_and(|name| parse_snapshot_name(name).is_some())
        {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Copy one database and make sure a restore would accept the copy.
fn copy_checked(view: &View, dest: &Path, stop: &Stop) -> Result<(), CoreError> {
    view.copy_to(dest, stop)?;
    let copy = Connection::open_with_flags(dest, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let sound = stop.during(&copy, || is_sound(&copy));
    // Interrupted looks like damaged.
    stop.check()?;
    if sound {
        Ok(())
    } else {
        Err(CoreError::Invalid(DATA_DAMAGED.to_string()))
    }
}

/// Zip entry of a company file, built from the integer id only.
pub(crate) fn company_entry_name(id: i64) -> String {
    format!("companies/{}", company_file_name(id))
}

/// Create one snapshot zip: a copy of every database, the password secret and
/// a manifest. Each other company becomes `companies/company-<N>.db`, listed in
/// `manifest.companies`; one that cannot be copied is named in
/// `manifest.missingCompanies` instead. The copies are made in `work`.
pub(crate) fn create_snapshot(
    contents: &Contents,
    dir: &Path,
    now_secs: i64,
    kind: &'static str,
    work: &Path,
    stop: &Stop,
) -> Result<SnapshotMeta, CoreError> {
    fs::create_dir_all(dir)?;
    // Hot-safe, transaction-correct copies; never a plain file copy of a live DB.
    let home = work.join(SNAPSHOT_DB_ENTRY);
    copy_checked(&contents.home, &home, stop)?;
    let mut missing = contents.missing.clone();
    let mut listed = Vec::new();
    let mut files = vec![(SNAPSHOT_DB_ENTRY.to_string(), home.clone())];
    for (company, view) in &contents.companies {
        let copy = work.join(company_file_name(company.id));
        match copy_checked(view, &copy, stop) {
            Ok(()) => {}
            Err(error) if stop.check().is_err() => return Err(error),
            // This PC's problem, not the company's.
            Err(error) if reason(&error) == "disk_full" => return Err(error),
            Err(error) => {
                eprintln!("company {} is not in the backup: {error}", company.id);
                missing.push(company.clone());
                continue;
            }
        }
        let entry = company_entry_name(company.id);
        listed.push(json!({
            "id": company.id,
            "entry": entry,
            "sha256": sha256_file(&copy)?,
            "sizeBytes": fs::metadata(&copy)?.len(),
        }));
        files.push((entry, copy));
    }
    missing.sort_by_key(|company| company.id);

    let mut manifest = json!({
        "format": 1,
        "kind": kind,
        "createdAt": iso_millis(now_secs * 1000),
        "dbEntry": SNAPSHOT_DB_ENTRY,
        "dbSha256": sha256_file(&home)?,
        "dbSizeBytes": fs::metadata(&home)?.len(),
        "encrypted": false,
    });
    if !contents.pepper.is_empty() {
        let secret = work.join(SNAPSHOT_PEPPER_ENTRY);
        fs::write(&secret, &contents.pepper)?;
        manifest["pepper"] = json!({
            "entry": SNAPSHOT_PEPPER_ENTRY,
            "sha256": sha256_file(&secret)?,
        });
        files.push((SNAPSHOT_PEPPER_ENTRY.to_string(), secret));
    }
    if !listed.is_empty() {
        manifest["companies"] = Value::Array(listed);
    }
    if !missing.is_empty() {
        manifest["missingCompanies"] = serde_json::to_value(&missing)?;
    }
    let manifest = serde_json::to_string_pretty(&manifest)?;

    let stem = format!(
        "erp-{}{}",
        stamp_utc(now_secs),
        if kind == "manual" { "-manual" } else { "" }
    );
    let zip_path = free_zip_path(dir, &stem)?;
    // Complete and on the disk before it gets a name the app trusts.
    let part = with_suffix(&zip_path, PART_SUFFIX);
    let written = write_archive(&part, &manifest, &files, stop).and_then(|()| {
        let sha = sha256_file(&part)?;
        let size = fs::metadata(&part)?.len();
        fs::rename(&part, &zip_path)?;
        settle(&zip_path);
        write_durable(&sidecar_path(&zip_path), format!("{sha}\n").as_bytes())?;
        Ok(SnapshotMeta {
            path: zip_path.to_string_lossy().into_owned(),
            size_bytes: size,
            sha256: sha,
            created_at: now_secs * 1000,
            kind,
            missing,
        })
    });
    if written.is_err() {
        let _ = fs::remove_file(&part);
    }
    written
}

/// The first file, then the manifest, then the others.
fn write_archive(
    path: &Path,
    manifest: &str,
    files: &[(String, PathBuf)],
    stop: &Stop,
) -> Result<(), CoreError> {
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let mut writer = ZipWriter::new(File::create(path)?);
    for (index, (entry, source)) in files.iter().enumerate() {
        let source = File::open(source)?;
        // From 4 GB on, an entry needs the larger zip format.
        let large = source.metadata()?.len() >= u64::from(u32::MAX);
        writer
            .start_file(entry.as_str(), options.large_file(large))
            .map_err(zip_error)?;
        let copied = io::copy(&mut stop.reading(source), &mut writer);
        stop.check()?;
        copied?;
        if index == 0 {
            writer
                .start_file(SNAPSHOT_MANIFEST_ENTRY, options)
                .map_err(zip_error)?;
            writer.write_all(manifest.as_bytes())?;
        }
    }
    writer.finish().map_err(zip_error)?.sync_all()?;
    Ok(())
}

/// The manifest of a snapshot on disk.
fn read_manifest(zip: &Path) -> Option<Value> {
    let mut archive = zip::ZipArchive::new(File::open(zip).ok()?).ok()?;
    let entry = archive.by_name(SNAPSHOT_MANIFEST_ENTRY).ok()?;
    serde_json::from_reader(entry).ok()
}

/// The companies a snapshot on disk had to leave out.
pub(crate) fn missing_companies(zip: &Path) -> Vec<MissingCompany> {
    read_manifest(zip)
        .and_then(|manifest| serde_json::from_value(manifest.get("missingCompanies")?.clone()).ok())
        .unwrap_or_default()
}

/// When the newest snapshot was made. One stamped after `now_ms` was made
/// while the clock was wrong and says nothing.
pub(crate) fn newest_snapshot_ms(dir: &Path, now_ms: i64) -> Option<i64> {
    fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter(|entry| entry.metadata().is_ok_and(|info| info.is_file()))
        .filter_map(|entry| parse_snapshot_name(entry.file_name().to_str()?))
        .map(|(created_at, _, _)| created_at)
        .filter(|created_at| *created_at <= now_ms.saturating_add(CLOCK_SLACK_MS))
        .max()
}

/// List snapshots in `dir`, newest first; `None` lists every kind.
pub fn list_snapshots(dir: &Path, kind: Option<&str>) -> Vec<SnapshotMeta> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };

    let mut metas: Vec<(SnapshotMeta, u32)> = Vec::new();
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        let Some((created_at, entry_kind, seq)) = parse_snapshot_name(name) else {
            continue;
        };
        if let Some(wanted) = kind {
            if entry_kind != wanted {
                continue;
            }
        }
        let path = entry.path();
        let Ok(info) = fs::metadata(&path) else {
            continue;
        };
        if !info.is_file() {
            continue;
        }
        let sha256 = match read_sidecar(&path) {
            Some(sha) => sha,
            None => match sha256_file(&path) {
                Ok(sha) => sha,
                Err(_) => continue,
            },
        };
        metas.push((
            SnapshotMeta {
                path: path.to_string_lossy().into_owned(),
                size_bytes: info.len(),
                sha256,
                created_at,
                kind: entry_kind,
                missing: Vec::new(),
            },
            seq,
        ));
    }

    metas.sort_by(|a, b| b.0.created_at.cmp(&a.0.created_at).then(b.1.cmp(&a.1)));
    metas.into_iter().map(|(meta, _seq)| meta).collect()
}

/// Delete all but the newest `keep` snapshots, sidecar included.
///
/// When a kept snapshot had to leave a company out, the newest snapshot that
/// still holds that company stays as well: it may be the last copy. Snapshots
/// stamped in the future count as the oldest, or correcting a wrong clock
/// would make every new snapshot the first to go.
///
/// Errors removing a file are ignored, as the archive is already unusable to
/// the app; the returned paths are the ones the prune was responsible for.
pub(crate) fn prune_snapshots(
    dir: &Path,
    keep: usize,
    kind: Option<&str>,
    now_ms: i64,
) -> Vec<String> {
    let mut kept = list_snapshots(dir, kind);
    kept.sort_by_key(|meta| meta.created_at > now_ms.saturating_add(CLOCK_SLACK_MS));
    let mut old = kept.split_off(keep.min(kept.len()));
    if !old.is_empty() {
        for id in companies_only_in_older(&kept) {
            if let Some(last) = old
                .iter()
                .position(|meta| holds_company(Path::new(&meta.path), id))
            {
                old.remove(last);
            }
        }
    }
    let mut deleted = Vec::new();
    for meta in old {
        let path = PathBuf::from(&meta.path);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(sidecar_path(&path));
        deleted.push(meta.path);
    }
    deleted
}

/// Companies left out of some of these snapshots and held by none of them.
fn companies_only_in_older(snapshots: &[SnapshotMeta]) -> Vec<i64> {
    let mut ids: Vec<i64> = snapshots
        .iter()
        .flat_map(|meta| missing_companies(Path::new(&meta.path)))
        .map(|company| company.id)
        .collect();
    ids.sort_unstable();
    ids.dedup();
    ids.retain(|id| {
        !snapshots
            .iter()
            .any(|meta| holds_company(Path::new(&meta.path), *id))
    });
    ids
}

fn holds_company(zip: &Path, id: i64) -> bool {
    read_manifest(zip).is_some_and(|manifest| {
        manifest["companies"]
            .as_array()
            .is_some_and(|listed| listed.iter().any(|company| company["id"] == json!(id)))
    })
}

/// One entry of `<migrations>/meta/_journal.json`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MigrationEntry {
    pub when: f64,
}

/// Read the drizzle journal; a missing or malformed file is no entries.
pub fn read_migration_journal(migrations_dir: &Path) -> Vec<MigrationEntry> {
    let Ok(text) = fs::read_to_string(migrations_dir.join("meta").join("_journal.json")) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
        return Vec::new();
    };
    let Some(entries) = parsed.get("entries").and_then(Value::as_array) else {
        return Vec::new();
    };
    entries
        .iter()
        .filter(|entry| entry.get("tag").is_some_and(Value::is_string))
        .filter_map(|entry| entry.get("when").and_then(Value::as_f64))
        .map(|when| MigrationEntry { when })
        .collect()
}

/// The newest `created_at` applied to `__drizzle_migrations`, as a number.
///
/// Integer, real and numeric-text values count; any error or NULL is `None`.
pub fn last_applied_migration_millis(conn: &Connection) -> Option<f64> {
    use rusqlite::types::Value as SqlValue;

    let value: SqlValue = conn
        .query_row(
            "SELECT MAX(created_at) FROM __drizzle_migrations",
            [],
            |row| row.get(0),
        )
        .ok()?;
    let number = match value {
        SqlValue::Integer(integer) => integer as f64,
        SqlValue::Real(real) => real,
        SqlValue::Text(text) => text.trim().parse::<f64>().ok()?,
        _ => return None,
    };
    if number.is_finite() {
        Some(number)
    } else {
        None
    }
}

/// Copy the live database into `data_dir/backups/pre-migrate-<stamp>.db`
/// (`pre-migrate-company-<N>-<stamp>.db` for a company file) when the journal has migrations newer than the newest applied one.
///
/// A brand-new (empty) database or an up-to-date one is a no-op. Any error
/// means start-up must stop rather than migrate without a safety copy.
pub fn backup_before_migrations(
    conn: &Connection,
    data_dir: &Path,
    migrations_dir: &Path,
    now_ms: i64,
    company_id: Option<i64>,
) -> Result<Option<PathBuf>, CoreError> {
    let entries = read_migration_journal(migrations_dir);
    let last = last_applied_migration_millis(conn);
    let pending = entries
        .iter()
        .filter(|entry| last.is_none_or(|applied| entry.when > applied))
        .count();
    if pending == 0 {
        return Ok(None);
    }
    let tables: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        [],
        |row| row.get(0),
    )?;
    if tables == 0 {
        return Ok(None);
    }
    let dir = data_dir.join("backups");
    fs::create_dir_all(&dir)?;
    let dest = dir.join(format!(
        "pre-migrate-{}{}-{:03}.db",
        company_id.map_or_else(String::new, |id| format!("company-{id}-")),
        stamp_utc(now_ms.div_euclid(1000)),
        now_ms.rem_euclid(1000)
    ));
    copy_live_db(conn, &dest)?;
    Ok(Some(dest))
}
