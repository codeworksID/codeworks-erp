//! Snapshot archives: naming, stamps, digests and the file helpers shared by
//! the backup, restore and off-site modules.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use chrono::{Datelike, NaiveDate, TimeZone, Timelike, Utc};
use regex::Regex;
use rusqlite::{Connection, DatabaseName};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use crate::company_db::company_file_name;
use crate::error::CoreError;
use crate::jsfmt::js_trim;

/// The name (not path) of the single database file stored inside a snapshot zip.
pub const SNAPSHOT_DB_ENTRY: &str = "erp.db";

/// The manifest entry written into every snapshot zip.
pub const SNAPSHOT_MANIFEST_ENTRY: &str = "manifest.json";

/// Metadata of one snapshot archive.
#[derive(Debug, Clone)]
pub struct SnapshotMeta {
    pub path: String,
    pub size_bytes: u64,
    pub sha256: String,
    pub created_at: i64,
    pub kind: &'static str,
}

impl SnapshotMeta {
    /// The parity envelope: `{ok,path,sizeBytes,sha256,createdAt,kind}`.
    pub fn to_json(&self) -> Value {
        json!({
            "ok": true,
            "path": self.path,
            "sizeBytes": self.size_bytes,
            "sha256": self.sha256,
            "createdAt": self.created_at,
            "kind": self.kind,
        })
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
    let mut name = zip.as_os_str().to_os_string();
    name.push(".sha256");
    PathBuf::from(name)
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

/// Reserve the first free archive name for `stem` with an exclusive create.
///
/// The second snapshot in the same second becomes `-1`, then `-2`, ... (up to
/// 999); any error other than an existing file is returned.
fn reserve_zip_path(dir: &Path, stem: &str) -> Result<(PathBuf, File), CoreError> {
    for n in 0..1000 {
        let name = if n == 0 {
            format!("{stem}.zip")
        } else {
            format!("{stem}-{n}.zip")
        };
        let path = dir.join(name);
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((path, file)),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err.into()),
        }
    }
    Err(CoreError::Invalid(format!(
        "could not reserve a unique snapshot name for {stem}"
    )))
}

/// Create one snapshot zip: a hot-safe copy of `conn` plus a manifest.
///
/// `companies` are the open databases of the other companies, ascending by
/// id; each one becomes `companies/company-<N>.db`, listed in the manifest.
pub fn create_snapshot(
    conn: &Connection,
    companies: &[(i64, &Connection)],
    dir: &Path,
    now_secs: i64,
    kind: &'static str,
) -> Result<SnapshotMeta, CoreError> {
    fs::create_dir_all(dir)?;

    let work = std::env::temp_dir().join(format!("erp-snapshot-{}", nanoid::nanoid!()));
    fs::create_dir_all(&work)?;
    let result = write_snapshot(conn, companies, dir, now_secs, kind, &work);
    let _ = fs::remove_dir_all(&work);
    result
}

/// Zip entry of a company file, built from the integer id only.
pub(crate) fn company_entry_name(id: i64) -> String {
    format!("companies/{}", company_file_name(id))
}

fn write_snapshot(
    conn: &Connection,
    companies: &[(i64, &Connection)],
    dir: &Path,
    now_secs: i64,
    kind: &'static str,
    work: &Path,
) -> Result<SnapshotMeta, CoreError> {
    // Hot-safe, transaction-correct copies; never a plain file copy of a live DB.
    let temp = work.join(SNAPSHOT_DB_ENTRY);
    copy_live_db(conn, &temp)?;
    let mut listed = Vec::new();
    let mut company_files = Vec::new();
    for (id, company) in companies {
        let copy = work.join(company_file_name(*id));
        copy_live_db(company, &copy)?;
        listed.push(json!({
            "id": id,
            "entry": company_entry_name(*id),
            "sha256": sha256_file(&copy)?,
            "sizeBytes": fs::metadata(&copy)?.len(),
        }));
        company_files.push((company_entry_name(*id), copy));
    }

    let db_sha = sha256_file(&temp)?;
    let db_size = fs::metadata(&temp)?.len();
    let mut manifest = json!({
        "format": 1,
        "kind": kind,
        "createdAt": iso_millis(now_secs * 1000),
        "dbEntry": SNAPSHOT_DB_ENTRY,
        "dbSha256": db_sha,
        "dbSizeBytes": db_size,
        "encrypted": false,
    });
    if !listed.is_empty() {
        manifest["companies"] = Value::Array(listed);
    }
    let manifest = serde_json::to_string_pretty(&manifest)?;

    let stem = format!(
        "erp-{}{}",
        stamp_utc(now_secs),
        if kind == "manual" { "-manual" } else { "" }
    );
    let (zip_path, file) = reserve_zip_path(dir, &stem)?;

    let written = write_archive(file, &temp, &manifest, &company_files).and_then(|()| {
        let sha = sha256_file(&zip_path)?;
        let size = fs::metadata(&zip_path)?.len();
        fs::write(sidecar_path(&zip_path), format!("{sha}\n"))?;
        Ok(SnapshotMeta {
            path: zip_path.to_string_lossy().into_owned(),
            size_bytes: size,
            sha256: sha,
            created_at: now_secs * 1000,
            kind,
        })
    });

    if written.is_err() {
        // Never leave a half-written archive under a real snapshot name.
        let _ = fs::remove_file(&zip_path);
    }
    written
}

fn write_archive(
    file: File,
    temp: &Path,
    manifest: &str,
    companies: &[(String, PathBuf)],
) -> Result<(), CoreError> {
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let mut writer = ZipWriter::new(file);
    writer
        .start_file(SNAPSHOT_DB_ENTRY, options)
        .map_err(zip_error)?;
    let mut source = File::open(temp)?;
    std::io::copy(&mut source, &mut writer)?;
    writer
        .start_file(SNAPSHOT_MANIFEST_ENTRY, options)
        .map_err(zip_error)?;
    writer.write_all(manifest.as_bytes())?;
    for (entry, copy) in companies {
        writer
            .start_file(entry.as_str(), options)
            .map_err(zip_error)?;
        std::io::copy(&mut File::open(copy)?, &mut writer)?;
    }
    writer.finish().map_err(zip_error)?;
    Ok(())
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
            },
            seq,
        ));
    }

    metas.sort_by(|a, b| b.0.created_at.cmp(&a.0.created_at).then(b.1.cmp(&a.1)));
    metas.into_iter().map(|(meta, _seq)| meta).collect()
}

/// Delete all but the newest `keep` snapshots, sidecar included.
///
/// Errors removing a file are ignored, as the archive is already unusable to
/// the app; the returned paths are the ones the prune was responsible for.
pub fn prune_snapshots(dir: &Path, keep: usize, kind: Option<&str>) -> Vec<String> {
    let metas = list_snapshots(dir, kind);
    let mut deleted = Vec::new();
    for meta in metas.into_iter().skip(keep) {
        let path = PathBuf::from(&meta.path);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(sidecar_path(&path));
        deleted.push(meta.path);
    }
    deleted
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
