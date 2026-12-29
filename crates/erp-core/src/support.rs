//! `support:generateBundle` channel handler (TODO 10).
//!
//! Mirrors `src/main/support/bundle.ts` and `src/main/ipc/support-handler.ts`.
//! The bundle is ONE timestamped zip under `<dataDir>/support/`, built from:
//!
//! - `audit-log.json` — the last 100 audit rows, reduced to
//!   `{id, action, entity, tsUtc}`;
//! - `logs/main.log*` — electron-log files in slot order, redacted;
//! - `manifest.json`  — `{appVersion, os, platform, commitHash, ts, files}`.
//!
//! `erp.db` and any JWT are never included.

use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

use chrono::{Datelike, Timelike, Utc};
use fancy_regex::Regex;
use rusqlite::Connection;
use serde_json::{json, Map, Value};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use crate::dispatch::Core;
use crate::guard;

const AUDIT_ENTRY: &str = "audit-log.json";
const MANIFEST_ENTRY: &str = "manifest.json";
const SUPPORT_DIR: &str = "support";
const AUDIT_ROWS: usize = 100;

/// JavaScript `\s` as an explicit Rust character class (B8).
const WS: &str = r"[\t\n\x0B\f\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";
/// The same class's contents, for use inside an already-bracketed class.
const WI: &str =
    r"\t\n\x0B\f\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

/// `src/main/log.ts:69-128` reduced to text patterns, in `redactPiiText`
/// order, then `bundle.ts`'s profile-path pattern. `{ws}`/`{wi}` are replaced
/// with the JavaScript-`\s` classes at compile time.
const REDACTIONS: [(&str, &str); 8] = [
    // PII_ASSIGNMENT_PATTERN
    (
        r#"(?i)(^|[^A-Za-z0-9])(password|passwd|pwd|token|key|secret|authorization|cookie|session|email|phone|npwp|nik|address)=("(?:[^"\\]|\\.)*"|'[^']*'|Bearer{ws}+[^{wi}]+|[^{wi}]+)"#,
        "$1$2=***",
    ),
    // PII_JSON_PAIR_PATTERN
    (
        r#"(?i)("(?:[A-Za-z_]*(?:password|passwd|token|secret|authorization|cookie|apiKey|api_key|privateKey|licenseKey|email|phone|address|npwp|taxId|tax_id|nik))")({ws}*:{ws}*)("(?:[^"\\]|\\.)*"|[^,}{wi}]+)"#,
        r#"$1$2"***""#,
    ),
    // BEARER_PATTERN (`(?-u:\b)` is rejected by fancy-regex 0.14, so the
    // ASCII word boundary is written as the equivalent look-around).
    (
        r"(?i)(?<![A-Za-z0-9_])Bearer{ws}+[A-Za-z0-9._~+/=-]+",
        "Bearer ***",
    ),
    // JWT_PATTERN
    (
        r"(?<![A-Za-z0-9_])eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}(?![A-Za-z0-9_])",
        "***",
    ),
    // EMAIL_PATTERN
    (
        r#"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"#,
        "[email]",
    ),
    // TAX_ID_PATTERN
    (
        r"(?<![A-Za-z0-9_])[0-9]{2}\.[0-9]{3}\.[0-9]{3}\.[0-9]-[0-9]{3}\.[0-9]{3}(?:\.[0-9]{3})?(?![A-Za-z0-9_])|(?<![0-9.])[0-9]{15,16}(?![0-9.])",
        "[tax-id]",
    ),
    // PHONE_PATTERN
    (
        r#"(?<![A-Za-z0-9_+])(?:\+?62|0)8[0-9]{1,2}[{wi}-]?[0-9]{3,4}[{wi}-]?[0-9]{3,5}(?![A-Za-z0-9_])|(?<![A-Za-z0-9_+])\+[0-9]{1,3}[{wi}-]?[0-9]{2,4}[{wi}-]?[0-9]{3,4}[{wi}-]?[0-9]{3,5}(?![A-Za-z0-9_])"#,
        "[phone]",
    ),
    // bundle.ts PROFILE_PATH_PATTERN
    (
        r#"(?i)([A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/]|/home/|/Users/)[^\\/{wi}"']+"#,
        "$1***",
    ),
];

/// Redact one log file's text: secrets, personal data, profile paths.
pub fn redact_log_text(text: &str) -> Result<String, String> {
    let mut out = text.to_string();
    for (pattern, replacement) in REDACTIONS {
        let expanded = pattern.replace("{ws}", WS).replace("{wi}", WI);
        let regex = Regex::new(&expanded).map_err(|error| format!("log redaction: {error}"))?;
        out = regex.replace_all(&out, replacement).into_owned();
    }
    Ok(out)
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    _payload: &Value,
    _ctx_actor: Option<&str>,
) -> Value {
    if channel != "support:generateBundle" {
        return guard::internal_error("unknown support channel");
    }
    match generate(core) {
        Ok((path, size_bytes)) => json!({
            "ok": true,
            "path": path,
            "sizeBytes": size_bytes,
        }),
        Err(reason) => json!({ "ok": false, "reason": reason }),
    }
}

fn generate(core: &mut Core) -> Result<(String, u64), String> {
    let Some(data_dir) = core.data_dir.clone() else {
        return Err("no app data folder configured".to_string());
    };
    let now = core.now();
    let now_ms = core.now_ms();
    let audit_rows = read_audit_rows(core.connection());
    let audit_json = pretty(&Value::Array(audit_rows))?;

    let log_files = list_log_files(&data_dir);
    let mut logs: Vec<(String, String)> = Vec::new();
    for (name, path) in &log_files {
        if let Ok(bytes) = fs::read(path) {
            let text = String::from_utf8_lossy(&bytes);
            let redacted = redact_log_text(&text)?;
            logs.push((format!("logs/{name}"), redacted));
        }
    }

    let mut files: Vec<String> = vec![AUDIT_ENTRY.to_string(), MANIFEST_ENTRY.to_string()];
    files.extend(logs.iter().map(|(name, _)| name.clone()));

    let mut manifest = Map::new();
    manifest.insert(
        "appVersion".to_string(),
        Value::from(core.app_version().to_string()),
    );
    manifest.insert(
        "os".to_string(),
        Value::from(format!("{} {}", node_platform(), node_arch())),
    );
    manifest.insert("platform".to_string(), Value::from(node_platform()));
    manifest.insert(
        "commitHash".to_string(),
        Value::from(option_env!("MAIN_VITE_COMMIT_HASH").unwrap_or("unknown")),
    );
    manifest.insert("ts".to_string(), Value::from(iso_ms(now_ms)));
    manifest.insert("files".to_string(), json!(files));
    let manifest_json = pretty(&Value::Object(manifest))?;

    // To be sent to someone, so it belongs where people find it.
    let support_dir = core
        .host
        .downloads_dir()
        .filter(|dir| dir.is_dir())
        .unwrap_or_else(|| data_dir.join(SUPPORT_DIR));
    fs::create_dir_all(&support_dir).map_err(|error| error.to_string())?;
    let zip_name = format!("support-{}.zip", local_stamp(now));
    let final_path = support_dir.join(&zip_name);
    let tmp_path = support_dir.join(format!("{zip_name}.tmp"));

    let written = write_zip(
        &tmp_path,
        &[(AUDIT_ENTRY, audit_json.as_bytes())],
        &logs,
        MANIFEST_ENTRY,
        manifest_json.as_bytes(),
    );
    if let Err(error) = written {
        // A half-written `.tmp` never becomes the final file.
        let _ = fs::remove_file(&tmp_path);
        return Err(error);
    }
    if let Err(error) = fs::rename(&tmp_path, &final_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(error.to_string());
    }

    let size_bytes = fs::metadata(&final_path)
        .map_err(|error| error.to_string())?
        .len();
    Ok((final_path.to_string_lossy().into_owned(), size_bytes))
}

fn pretty(value: &Value) -> Result<String, String> {
    serde_json::to_string_pretty(value).map_err(|error| error.to_string())
}

/// Write the archive: JSON entries, then the logs, then the manifest.
fn write_zip(
    path: &Path,
    json_entries: &[(&str, &[u8])],
    logs: &[(String, String)],
    manifest_entry: &str,
    manifest: &[u8],
) -> Result<(), String> {
    let file = File::create(path).map_err(|error| error.to_string())?;
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let mut writer = ZipWriter::new(file);
    for (name, data) in json_entries {
        writer
            .start_file(*name, options)
            .map_err(|error| error.to_string())?;
        writer.write_all(data).map_err(|error| error.to_string())?;
    }
    for (name, text) in logs {
        writer
            .start_file(name.as_str(), options)
            .map_err(|error| error.to_string())?;
        writer
            .write_all(text.as_bytes())
            .map_err(|error| error.to_string())?;
    }
    writer
        .start_file(manifest_entry, options)
        .map_err(|error| error.to_string())?;
    writer
        .write_all(manifest)
        .map_err(|error| error.to_string())?;
    writer.finish().map_err(|error| error.to_string())?;
    Ok(())
}

/// `SELECT id, action, entity, ts_utc` — newest first, ties by id.
fn read_audit_rows(conn: &Connection) -> Vec<Value> {
    let mut rows = Vec::new();
    let Ok(mut statement) = conn.prepare(
        "SELECT id, action, entity, ts_utc FROM audit_log ORDER BY ts_utc DESC, id DESC LIMIT ?1",
    ) else {
        return rows;
    };
    let Ok(mapped) = statement.query_map([AUDIT_ROWS as i64], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, i64>(3)?,
        ))
    }) else {
        return rows;
    };
    for row in mapped.flatten() {
        rows.push(json!({
            "id": row.0,
            "action": row.1,
            "entity": row.2,
            "tsUtc": row.3,
        }));
    }
    rows
}

/// `main.log` then `main.log.N` in numeric slot order; other files are skipped.
fn list_log_files(dir: &Path) -> Vec<(String, PathBuf)> {
    let Ok(entries) = fs::read_dir(dir.join("logs")) else {
        return Vec::new();
    };
    let mut files: Vec<(u64, String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(slot) = log_slot(&name) else {
            continue;
        };
        files.push((slot, name, entry.path()));
    }
    files.sort_by_key(|(slot, _, _)| *slot);
    files
        .into_iter()
        .filter_map(|(_, name, path)| {
            fs::metadata(&path)
                .ok()
                .filter(std::fs::Metadata::is_file)
                .map(|_| (name, path))
        })
        .collect()
}

fn log_slot(name: &str) -> Option<u64> {
    if name == "main.log" {
        return Some(0);
    }
    let rest = name.strip_prefix("main.log.")?;
    if rest.is_empty() || !rest.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    rest.parse().ok()
}

/// `yyyymmdd-hhmmss` in local time.
fn local_stamp(seconds: i64) -> String {
    use chrono::{Local, TimeZone};
    match Local.timestamp_opt(seconds, 0).single() {
        Some(instant) => format!(
            "{:04}{:02}{:02}-{:02}{:02}{:02}",
            instant.year(),
            instant.month(),
            instant.day(),
            instant.hour(),
            instant.minute(),
            instant.second()
        ),
        None => String::from("19700101-000000"),
    }
}

/// `new Date(ms).toISOString()` — UTC with milliseconds.
fn iso_ms(milliseconds: i64) -> String {
    use chrono::{SecondsFormat, TimeZone};
    match Utc.timestamp_millis_opt(milliseconds).single() {
        Some(instant) => instant.to_rfc3339_opts(SecondsFormat::Millis, true),
        None => String::from("1970-01-01T00:00:00.000Z"),
    }
}

/// Node's `process.platform` names.
fn node_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// Node's `process.arch` names.
fn node_arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::redact_log_text;

    #[test]
    fn redacts_secrets_and_personal_data() {
        let line = "login ok user=budi password=hunter2 email budi@example.com phone 081234567890 path C:\\Users\\budi\\AppData\\x\n";
        assert_eq!(
            redact_log_text(line).expect("redacts"),
            "login ok user=budi password=*** email [email] phone [phone] path C:\\Users\\***\\AppData\\x\n"
        );
    }

    #[test]
    fn redacts_bearer_and_jwt() {
        let line = "Authorization: Bearer abc.def-123 jwt eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl\n";
        assert_eq!(
            redact_log_text(line).expect("redacts"),
            "Authorization: Bearer *** jwt ***\n"
        );
    }

    #[test]
    fn redacts_tax_id_and_home_path() {
        let line = "npwp 12.345.678.9-012.345 home /home/alice/x\n";
        assert_eq!(
            redact_log_text(line).expect("redacts"),
            "npwp [tax-id] home /home/***/x\n"
        );
    }

    fn redact(line: &str) -> String {
        redact_log_text(line).expect("redacts")
    }

    // Below: ported from tests/log-pii.test.ts and tests/support-bundle.test.ts.

    #[test]
    fn redacts_secret_assignments() {
        for (line, want) in [
            ("login password=secret123 ok", "login password=*** ok"),
            ("token=abc123", "token=***"),
            ("key=xyz", "key=***"),
            ("secret=hunter2", "secret=***"),
            (
                "authorization=Bearer eyJhbGciOiJIUzI1NiJ9",
                "authorization=***",
            ),
            ("cookie=sid123 session=s-9", "cookie=*** session=***"),
            // Any case, snake_case names, and values with = and & inside.
            ("Password=S3cret", "Password=***"),
            ("api_key=abc", "api_key=***"),
            ("access_token=xyz", "access_token=***"),
            ("password=secret123&token=abc", "password=***"),
            (
                "raw secret=hunter2 password=p@ss token=tok-1 api_key=k9",
                "raw secret=*** password=*** token=*** api_key=***",
            ),
        ] {
            assert_eq!(redact(line), want);
        }
    }

    #[test]
    fn redacts_json_pairs_bearer_tokens_and_jwts() {
        assert_eq!(
            redact(r#"{"password":"hunter2","user":"a"}"#),
            r#"{"password":"***","user":"a"}"#
        );
        assert_eq!(
            redact("sent Bearer abc.def-123 upstream"),
            "sent Bearer *** upstream"
        );
        assert_eq!(
            redact("jwt eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl end"),
            "jwt *** end"
        );
    }

    #[test]
    fn redacts_emails_phones_npwp_and_nik() {
        assert_eq!(
            redact("customer budi@example.co.id created"),
            "customer [email] created"
        );
        assert_eq!(
            redact("call +62 812-3456-7890 or 081234567890"),
            "call [phone] or [phone]"
        );
        assert_eq!(redact("npwp 01.234.567.8-901.000 ok"), "npwp [tax-id] ok");
        assert_eq!(redact("nik 3171234567890001"), "nik [tax-id]");
    }

    #[test]
    fn leaves_ordinary_text_alone() {
        for line in [
            "monkey=banana keyboard=usb",
            "invoice INV-2026-0001 total=1500000.00 at 2026-10-12T03:00:00Z ts=1789000000000",
        ] {
            assert_eq!(redact(line), line);
        }
    }

    #[test]
    fn masks_profile_paths_on_every_system() {
        assert_eq!(
            redact("C:\\Users\\alice\\x /home/bob/y /Users/carol/z"),
            "C:\\Users\\***\\x /home/***/y /Users/***/z"
        );
    }

    #[test]
    fn a_whole_log_leaks_nothing() {
        let log = redact(
            "info: customer budi@example.co.id phone 081234567890\n\
             info: npwp 01.234.567.8-901.000 token=abc123\n\
             info: opened C:\\Users\\budi\\AppData\\Roaming\\erp\\erp.db\n\
             info: boot ok",
        );
        for leaked in [
            "budi@example.co.id",
            "081234567890",
            "01.234.567.8-901.000",
            "abc123",
            "\\budi\\",
        ] {
            assert!(!log.contains(leaked), "{leaked} in {log}");
        }
        assert!(log.contains("boot ok") && log.contains("[email]"), "{log}");
    }
}
