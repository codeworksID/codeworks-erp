//! `.erpbak` format, recovery key sealing and off-site folder files.
//!
//! The format is `"CWERPBAK" | 0x01 | u32 BE header length | header JSON |
//! AES-256-GCM ciphertext | 16-byte tag`; the header bytes are the GCM
//! additional data. The recovery key is derived with scrypt and sealed
//! through [`Host`], so the password itself is never stored.

use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64ct::{Base64, Encoding};
use chrono::{NaiveDate, TimeZone, Utc};
use rand::rngs::OsRng;
use rand::RngCore;
use regex::Regex;
use serde_json::{json, Value};
use unicode_normalization::UnicodeNormalization;

use crate::error::CoreError;
use crate::host::Host;
use crate::snapshot::{iso_millis, missing_companies, sha256_file, stamp_utc, write_durable};

const MAGIC: &[u8; 8] = b"CWERPBAK";
const VERSION: u8 = 1;
const TAG_BYTES: usize = 16;
const HEADER_LIMIT: usize = 4096;
const PREFIX_BYTES: usize = 13;
const SCRYPT_LOG_N: u8 = 15;
const SCRYPT_R: u32 = 8;
const SCRYPT_P: u32 = 1;
const MAX_SCRYPT_MEMORY: u64 = 268_435_456;

const OFFSITE_EXT: &str = ".erpbak";
const OFFSITE_KEY_FILENAME: &str = "offsite-key.bin";
const OFFSITE_LAST_FILENAME: &str = "offsite-last.json";
const OFFSITE_KEEP: usize = 14;
const MIN_PASSWORD_LENGTH: usize = 8;

/// A refused off-site operation.
#[derive(Debug, Clone)]
pub struct OffsiteError {
    pub code: &'static str,
    pub message: String,
}

impl OffsiteError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

fn not_a_backup() -> OffsiteError {
    OffsiteError::new("NOT_A_BACKUP", "Not a CodeWorks ERP backup file")
}

fn wrong_password() -> OffsiteError {
    OffsiteError::new("WRONG_PASSWORD", "Wrong password, or the file is damaged")
}

pub(crate) fn failed(error: impl std::fmt::Display) -> OffsiteError {
    OffsiteError::new("OFFSITE_FAILED", error.to_string())
}

/// The cleartext header of an `.erpbak` file.
#[derive(Debug)]
pub struct BackupHeader {
    pub created_at: String,
    pub source: String,
    pub salt: String,
    pub iv: String,
    pub n: u64,
    pub r: u64,
    pub p: u64,
    pub header_bytes: Vec<u8>,
    pub data_start: usize,
}

/// A decrypted `.erpbak` payload.
#[derive(Debug)]
pub struct Decrypted {
    pub plain: Vec<u8>,
    pub created_at: String,
}

/// One off-site copy in the destination folder.
#[derive(Debug, Clone)]
pub struct OffsiteCopy {
    pub name: String,
    pub size_bytes: u64,
    pub created_at: i64,
}

fn encode(bytes: &[u8]) -> String {
    Base64::encode_string(bytes)
}

fn decode(text: &str) -> Option<Vec<u8>> {
    Base64::decode_vec(text).ok()
}

fn derive_key_with(
    password: &str,
    salt: &[u8],
    log_n: u8,
    r: u32,
    p: u32,
) -> Result<[u8; 32], CoreError> {
    let normalized: String = password.nfc().collect();
    let params = scrypt::Params::new(log_n, r, p, 32)
        .map_err(|error| CoreError::Invalid(error.to_string()))?;
    let mut key = [0_u8; 32];
    scrypt::scrypt(normalized.as_bytes(), salt, &params, &mut key)
        .map_err(|error| CoreError::Invalid(error.to_string()))?;
    Ok(key)
}

pub fn derive_key(password: &str, salt: &[u8]) -> Result<[u8; 32], CoreError> {
    derive_key_with(password, salt, SCRYPT_LOG_N, SCRYPT_R, SCRYPT_P)
}

fn cipher(key: &[u8; 32]) -> Result<Aes256Gcm, CoreError> {
    Aes256Gcm::new_from_slice(key).map_err(|error| CoreError::Invalid(error.to_string()))
}

pub fn encrypt_backup(
    plain: &[u8],
    key: &[u8; 32],
    salt: &[u8],
    created_at: &str,
    source: &str,
) -> Result<Vec<u8>, CoreError> {
    let mut iv = [0_u8; 12];
    OsRng.fill_bytes(&mut iv);
    let header = json!({
        "kdf": {"name": "scrypt", "N": 32768_u64, "r": SCRYPT_R, "p": SCRYPT_P},
        "salt": encode(salt),
        "iv": encode(&iv),
        "createdAt": created_at,
        "source": source,
    });
    let header_bytes = serde_json::to_vec(&header)?;
    let sealed = cipher(key)?
        .encrypt(
            Nonce::from_slice(&iv),
            Payload {
                msg: plain,
                aad: &header_bytes,
            },
        )
        .map_err(|error| CoreError::Invalid(error.to_string()))?;
    let mut file = Vec::with_capacity(PREFIX_BYTES + header_bytes.len() + sealed.len());
    file.extend_from_slice(MAGIC);
    file.push(VERSION);
    file.extend_from_slice(&(header_bytes.len() as u32).to_be_bytes());
    file.extend_from_slice(&header_bytes);
    file.extend_from_slice(&sealed);
    Ok(file)
}

pub fn read_backup_header(file: &[u8]) -> Result<BackupHeader, OffsiteError> {
    if file.len() < PREFIX_BYTES || &file[..MAGIC.len()] != MAGIC || file[MAGIC.len()] != VERSION {
        return Err(not_a_backup());
    }
    let length = u32::from_be_bytes([file[9], file[10], file[11], file[12]]) as usize;
    if length == 0 || length > HEADER_LIMIT || PREFIX_BYTES + length + TAG_BYTES > file.len() {
        return Err(not_a_backup());
    }
    let header_bytes = &file[PREFIX_BYTES..PREFIX_BYTES + length];
    let header: Value = serde_json::from_slice(header_bytes).map_err(|_| not_a_backup())?;
    let kdf = header.get("kdf");
    if kdf.and_then(|k| k.get("name")).and_then(Value::as_str) != Some("scrypt") {
        return Err(not_a_backup());
    }
    let field = |name: &str| {
        header
            .get(name)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .ok_or_else(not_a_backup)
    };
    let salt = field("salt")?;
    let iv = field("iv")?;
    let created_at = header
        .get("createdAt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let source = header
        .get("source")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let number = |name: &str| {
        kdf.and_then(|k| k.get(name))
            .and_then(Value::as_u64)
            .unwrap_or(0)
    };
    Ok(BackupHeader {
        created_at,
        source,
        salt,
        iv,
        n: number("N"),
        r: number("r"),
        p: number("p"),
        header_bytes: header_bytes.to_vec(),
        data_start: PREFIX_BYTES + length,
    })
}

fn unsupported_settings() -> OffsiteError {
    OffsiteError::new("NOT_A_BACKUP", "Unsupported backup settings")
}

pub fn decrypt_backup(file: &[u8], password: &str) -> Result<Decrypted, OffsiteError> {
    let header = read_backup_header(file)?;
    let (n, r, p) = (header.n, header.r, header.p);
    if n == 0
        || r == 0
        || p == 0
        || n > (1 << 20)
        || r > 16
        || p > 4
        || !n.is_power_of_two()
        || 128 * n * r > MAX_SCRYPT_MEMORY
    {
        return Err(unsupported_settings());
    }
    let data_end = file.len() - TAG_BYTES;
    if data_end <= header.data_start {
        return Err(OffsiteError::new("NOT_A_BACKUP", "Backup file is empty"));
    }
    let salt = decode(&header.salt).ok_or_else(wrong_password)?;
    let iv = decode(&header.iv).ok_or_else(wrong_password)?;
    if iv.len() != 12 {
        return Err(wrong_password());
    }
    let key = derive_key_with(
        password,
        &salt,
        n.trailing_zeros() as u8,
        r as u32,
        p as u32,
    )
    .map_err(|_| wrong_password())?;
    let plain = cipher(&key)
        .map_err(|_| wrong_password())?
        .decrypt(
            Nonce::from_slice(&iv),
            Payload {
                msg: &file[header.data_start..],
                aad: &header.header_bytes,
            },
        )
        .map_err(|_| wrong_password())?;
    Ok(Decrypted {
        plain,
        created_at: header.created_at,
    })
}

fn check_value(key: &[u8; 32]) -> String {
    let zeros = [0_u8; 8];
    let nonce = [0_u8; 12];
    match Aes256Gcm::new_from_slice(key).ok().and_then(|cipher| {
        cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &zeros,
                    aad: &[],
                },
            )
            .ok()
    }) {
        Some(sealed) => hex::encode(&sealed[..8]),
        None => String::new(),
    }
}

fn sealed_key_path(data_dir: &Path) -> PathBuf {
    data_dir.join(OFFSITE_KEY_FILENAME)
}

pub fn set_recovery_password(
    host: &dyn Host,
    data_dir: &Path,
    password: &str,
) -> Result<(), OffsiteError> {
    if password.chars().count() < MIN_PASSWORD_LENGTH {
        return Err(OffsiteError::new(
            "PASSWORD_TOO_SHORT",
            format!("At least {MIN_PASSWORD_LENGTH} characters"),
        ));
    }
    if !host.sealing_available() {
        return Err(OffsiteError::new(
            "KEY_UNAVAILABLE",
            "Secure storage is not available on this PC",
        ));
    }
    let mut salt = [0_u8; 16];
    OsRng.fill_bytes(&mut salt);
    let key = derive_key(password, &salt).map_err(failed)?;
    let sealed = json!({
        "salt": encode(&salt),
        "key": encode(&key),
        "check": check_value(&key),
    });
    let inner = serde_json::to_vec(&sealed).map_err(failed)?;
    let sealed_bytes = host.seal(&inner).map_err(failed)?;
    write_durable(&sealed_key_path(data_dir), &sealed_bytes).map_err(failed)
}

pub fn read_sealed_key(host: &dyn Host, data_dir: &Path) -> Option<([u8; 16], [u8; 32])> {
    let sealed = fs::read(sealed_key_path(data_dir)).ok()?;
    if !host.sealing_available() {
        return None;
    }
    let inner = host.unseal(&sealed).ok()?;
    let parsed: Value = serde_json::from_slice(&inner).ok()?;
    let salt = decode(parsed.get("salt")?.as_str()?)?;
    let key = decode(parsed.get("key")?.as_str()?)?;
    let check = parsed.get("check")?.as_str()?;
    if salt.len() != 16 || key.len() != 32 {
        return None;
    }
    let key: [u8; 32] = key.try_into().ok()?;
    if check != check_value(&key) {
        return None;
    }
    Some((salt.try_into().ok()?, key))
}

pub fn has_recovery_password(host: &dyn Host, data_dir: &Path) -> bool {
    read_sealed_key(host, data_dir).is_some()
}

pub fn clear_recovery_password(data_dir: &Path) {
    let _ = fs::remove_file(sealed_key_path(data_dir));
}

pub fn assert_writable_folder(dir: &Path) -> Result<(), OffsiteError> {
    fn cannot_write(dir: &Path, error: io::Error) -> OffsiteError {
        OffsiteError::new(
            "FOLDER_NOT_WRITABLE",
            format!("Cannot write to {}: {}", dir.display(), error),
        )
    }
    fs::create_dir_all(dir).map_err(|error| cannot_write(dir, error))?;
    let probe = dir.join(format!(".codeworks-write-test-{}", std::process::id()));
    fs::write(&probe, "ok").map_err(|error| cannot_write(dir, error))?;
    fs::remove_file(&probe).map_err(|error| cannot_write(dir, error))
}

fn copies_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^CodeWorks-ERP-(\d{8}-\d{6})(?:-\d+)?\.erpbak$").expect("copy name regex")
    })
}

fn stamp_millis(stamp: &str) -> Option<i64> {
    let number = |slice: &str| slice.parse::<u32>().ok();
    let year = stamp.get(0..4)?.parse::<i32>().ok()?;
    let date = NaiveDate::from_ymd_opt(year, number(stamp.get(4..6)?)?, number(stamp.get(6..8)?)?)?;
    let time = date.and_hms_opt(
        number(stamp.get(9..11)?)?,
        number(stamp.get(11..13)?)?,
        number(stamp.get(13..15)?)?,
    )?;
    Some(Utc.from_utc_datetime(&time).timestamp_millis())
}

pub fn list_copies(dir: &Path) -> Vec<OffsiteCopy> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut copies = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.is_ascii() {
            continue;
        }
        let Some(captures) = copies_regex().captures(&name) else {
            continue;
        };
        let Some(created_at) = captures.get(1).and_then(|m| stamp_millis(m.as_str())) else {
            continue;
        };
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        copies.push(OffsiteCopy {
            name,
            size_bytes: metadata.len(),
            created_at,
        });
    }
    copies.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| b.name.cmp(&a.name))
    });
    copies
}

pub fn prune_copies(dir: &Path, keep: usize) -> Vec<String> {
    let drop = list_copies(dir).into_iter().skip(keep).collect::<Vec<_>>();
    for copy in &drop {
        let _ = fs::remove_file(dir.join(&copy.name));
    }
    drop.into_iter().map(|copy| copy.name).collect()
}

pub fn read_last_result(data_dir: &Path) -> Option<Value> {
    let text = fs::read_to_string(data_dir.join(OFFSITE_LAST_FILENAME)).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_last_result(data_dir: &Path, result: &Value) {
    if let Ok(text) = serde_json::to_string(result) {
        let _ = fs::write(data_dir.join(OFFSITE_LAST_FILENAME), text);
    }
}

fn with_part(path: &Path) -> PathBuf {
    let mut name = OsString::from(path.as_os_str());
    name.push(".part");
    PathBuf::from(name)
}

fn snapshot_file_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Write `part`, get it onto the disk, then give it its name.
fn write_synced(part: &Path, file: &Path, content: &[u8]) -> Result<(), OffsiteError> {
    let written = fs::File::create(part)
        .and_then(|mut out| {
            io::Write::write_all(&mut out, content)?;
            out.sync_all()
        })
        .and_then(|()| fs::rename(part, file));
    written.map_err(|error| {
        let _ = fs::remove_file(part);
        failed(error)
    })
}

/// Where off-site copies go and how they are locked. Holds everything the
/// copying needs, so that it does not need the core.
pub struct Target {
    data_dir: PathBuf,
    folder: PathBuf,
    /// Salt and key; `None` until a recovery password is set on this PC.
    key: Option<([u8; 16], [u8; 32])>,
}

impl Target {
    pub fn new(host: &dyn Host, data_dir: &Path, folder: &Path) -> Self {
        Self {
            data_dir: data_dir.to_path_buf(),
            folder: folder.to_path_buf(),
            key: read_sealed_key(host, data_dir),
        }
    }

    pub fn has_password(&self) -> bool {
        self.key.is_some()
    }
}

pub fn copy_snapshot_offsite(
    target: &Target,
    snapshot_zip: &Path,
    now_secs: i64,
) -> Result<PathBuf, OffsiteError> {
    let at = now_secs * 1000;
    let result = copy_snapshot_inner(target, snapshot_zip, at);
    let record = match &result {
        Ok(file) => json!({
            "at": at,
            "ok": true,
            "file": file.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default(),
        }),
        Err(error) => json!({"at": at, "ok": false, "error": error.message}),
    };
    write_last_result(&target.data_dir, &record);
    result
}

fn copy_snapshot_inner(
    target: &Target,
    snapshot_zip: &Path,
    at: i64,
) -> Result<PathBuf, OffsiteError> {
    let folder = target.folder.as_path();
    let (salt, key) = target
        .key
        .ok_or_else(|| OffsiteError::new("NOT_CONFIGURED", "Set a recovery password first"))?;
    assert_writable_folder(folder)?;
    let stem = format!("CodeWorks-ERP-{}", stamp_utc(at / 1000));
    let mut file = folder.join(format!("{stem}{OFFSITE_EXT}"));
    let mut next = 1;
    while file.exists() {
        file = folder.join(format!("{stem}-{next}{OFFSITE_EXT}"));
        next += 1;
    }
    let plain = fs::read(snapshot_zip).map_err(failed)?;
    let encrypted = encrypt_backup(
        &plain,
        &key,
        &salt,
        &iso_millis(at),
        &snapshot_file_name(snapshot_zip),
    )
    .map_err(failed)?;
    let part = with_part(&file);
    write_synced(&part, &file, &encrypted)?;
    // An older copy may be the last one that holds a company this one lacks.
    if missing_companies(snapshot_zip).is_empty() {
        prune_copies(folder, OFFSITE_KEEP);
    }
    Ok(file)
}

fn sidecar_path(zip: &Path) -> PathBuf {
    let mut name = OsString::from(zip.as_os_str());
    name.push(".sha256");
    PathBuf::from(name)
}

pub fn import_backup(
    file: &Path,
    password: &str,
    backups_dir: &Path,
    now_secs: i64,
) -> Result<String, OffsiteError> {
    fs::create_dir_all(backups_dir).map_err(failed)?;
    let bytes = fs::read(file).map_err(failed)?;
    let header = read_backup_header(&bytes)?;
    let stamp = chrono::DateTime::parse_from_rfc3339(&header.created_at)
        .map(|when| when.timestamp())
        .unwrap_or(now_secs);
    let stem = format!("erp-{}-manual", stamp_utc(stamp));
    let mut name = format!("{stem}.zip");
    let mut next = 1;
    while backups_dir.join(&name).exists() {
        name = format!("{stem}-{next}.zip");
        next += 1;
    }
    let dest = backups_dir.join(&name);
    let decrypted = decrypt_backup(&bytes, password)?;
    let part = with_part(&dest);
    write_synced(&part, &dest, &decrypted.plain)?;
    let digest = match sha256_file(&dest) {
        Ok(digest) => digest,
        Err(error) => {
            let _ = fs::remove_file(&dest);
            return Err(failed(error));
        }
    };
    let sidecar = sidecar_path(&dest);
    if let Err(error) = fs::write(&sidecar, format!("{digest}\n")) {
        let _ = fs::remove_file(&sidecar);
        let _ = fs::remove_file(&dest);
        return Err(failed(error));
    }
    Ok(name)
}

fn home_dir() -> Option<PathBuf> {
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(key)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// The folders in `dir`, by name.
fn cloud_drives(dir: &Path) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    found.sort();
    found
}

pub fn suggested_folders() -> Vec<(&'static str, String)> {
    let home = home_dir();
    let mut out = Vec::new();
    let mut google = Vec::new();
    for letter in 'G'..='Z' {
        for sub in ["My Drive", "Drive Saya"] {
            google.push(format!("{letter}:\\{sub}"));
        }
    }
    if let Some(home) = &home {
        google.push(home.join("Google Drive").to_string_lossy().into_owned());
        google.push(home.join("My Drive").to_string_lossy().into_owned());
    }
    // macOS keeps every cloud drive here, as "GoogleDrive-<account>" and so on.
    let mac_drives = home
        .as_ref()
        .filter(|_| cfg!(target_os = "macos"))
        .map(|home| cloud_drives(&home.join("Library/CloudStorage")))
        .unwrap_or_default();
    let mac_drive = |prefix: &str| {
        let is_it = |path: &&PathBuf| {
            path.file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with(prefix))
        };
        mac_drives.iter().find(is_it).cloned()
    };
    if let Some(drive) = mac_drive("GoogleDrive") {
        // The drive itself is read-only; files go in "My Drive".
        for sub in ["My Drive", "Drive Saya"] {
            google.push(drive.join(sub).to_string_lossy().into_owned());
        }
    }
    if let Some(found) = google.into_iter().find(|path| Path::new(path).exists()) {
        out.push(("google", found));
    }
    let onedrive = std::env::var_os("OneDrive")
        .or_else(|| std::env::var_os("OneDriveConsumer"))
        .or_else(|| std::env::var_os("OneDriveCommercial"))
        .or_else(|| mac_drive("OneDrive").map(PathBuf::into_os_string));
    if let Some(path) = onedrive {
        let path = path.to_string_lossy().into_owned();
        if !path.is_empty() && Path::new(&path).exists() {
            out.push(("onedrive", path));
        }
    }
    if let Some(home) = &home {
        let dropbox = mac_drive("Dropbox").unwrap_or_else(|| home.join("Dropbox"));
        if dropbox.exists() {
            out.push(("dropbox", dropbox.to_string_lossy().into_owned()));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    use crate::host::{FileFilter, PdfFailure, PrintMethod, PrintOutcome};

    struct TestHost {
        available: bool,
    }

    impl TestHost {
        fn available() -> Self {
            Self { available: true }
        }
    }

    impl Host for TestHost {
        fn pick_folder(&mut self) -> Option<PathBuf> {
            None
        }

        fn pick_backup_file(&mut self) -> Option<PathBuf> {
            None
        }

        fn request_restart(&mut self) {}

        fn sealing_available(&self) -> bool {
            self.available
        }

        fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, CoreError> {
            if !self.available {
                return Err(CoreError::Invalid(
                    "Secure storage is not available on this PC".to_string(),
                ));
            }
            let mut sealed = b"TESTSEAL".to_vec();
            sealed.extend_from_slice(plain);
            Ok(sealed)
        }

        fn unseal(&self, sealed: &[u8]) -> Result<Vec<u8>, CoreError> {
            if !self.available {
                return Err(CoreError::Invalid(
                    "Secure storage is not available on this PC".to_string(),
                ));
            }
            sealed
                .strip_prefix(b"TESTSEAL")
                .map(<[u8]>::to_vec)
                .ok_or_else(|| CoreError::Invalid("bad sealed key".to_string()))
        }

        fn pick_open_file(&mut self, _filters: &[FileFilter]) -> Option<PathBuf> {
            None
        }

        fn pick_save_path(
            &mut self,
            _default_path: &str,
            _filters: &[FileFilter],
        ) -> Option<PathBuf> {
            None
        }

        fn open_path(&mut self, _path: &Path) -> String {
            "Opening files is not available".to_string()
        }

        fn render_pdf(&mut self, _html: &str) -> Result<Vec<u8>, PdfFailure> {
            Err(PdfFailure::Load("No PDF renderer is available".to_string()))
        }

        fn print_html(
            &mut self,
            _html: &str,
            _title: Option<&str>,
            _method: PrintMethod,
        ) -> PrintOutcome {
            PrintOutcome {
                success: false,
                failure_reason: "Printing is not available".to_string(),
                external: false,
            }
        }

        fn downloads_dir(&self) -> Option<PathBuf> {
            None
        }
    }

    fn unique_dir(tag: &str) -> PathBuf {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "erp-offsite-{}-{}-{}",
            std::process::id(),
            crate::clock::system_now_ms(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("temp dir");
        let _ = tag;
        dir
    }

    fn craft(header: &str) -> Vec<u8> {
        let mut file = MAGIC.to_vec();
        file.push(VERSION);
        file.extend_from_slice(&(header.len() as u32).to_be_bytes());
        file.extend_from_slice(header.as_bytes());
        file.extend_from_slice(&[0_u8; TAG_BYTES]);
        file
    }

    fn header_json(n: &str, r: &str, p: &str) -> String {
        format!(
            "{{\"kdf\":{{\"name\":\"scrypt\",\"N\":{n},\"r\":{r},\"p\":{p}}},\"salt\":\"AAECAwQFBgcICQoLDA0ODw==\",\"iv\":\"AAAAAAAAAAAAAAAA\",\"createdAt\":\"2027-01-15T08:00:00.000Z\",\"source\":\"erp-20270115-080000-manual.zip\"}}"
        )
    }

    #[test]
    fn set_recovery_password_seals_the_key_and_clear_removes_it() {
        let dir = unique_dir("seal");
        let host = TestHost::available();
        assert!(!has_recovery_password(&host, &dir));

        set_recovery_password(&host, &dir, "correct-horse").expect("set");
        assert!(has_recovery_password(&host, &dir));
        let (salt, key) = read_sealed_key(&host, &dir).expect("sealed key");
        assert_eq!(salt.len(), 16);
        assert_eq!(key.len(), 32);

        let sealed = fs::read(dir.join(OFFSITE_KEY_FILENAME)).expect("file");
        assert!(sealed.starts_with(b"TESTSEAL"));
        assert!(!sealed
            .windows("correct-horse".len())
            .any(|window| window == b"correct-horse"));
        let inner = std::str::from_utf8(&sealed[8..]).expect("inner json");
        assert!(inner.contains("\"check\":\""));
        assert_eq!(inner.matches("\"check\":\"").count(), 1);

        clear_recovery_password(&dir);
        assert!(!has_recovery_password(&host, &dir));
        assert!(!dir.join(OFFSITE_KEY_FILENAME).exists());
        fs::remove_dir_all(&dir).expect("cleanup");
    }

    #[test]
    fn reconfiguring_replaces_the_sealed_key_instead_of_reusing_it() {
        let dir = unique_dir("stale");
        let host = TestHost::available();
        set_recovery_password(&host, &dir, "first-password").expect("first");
        let first_bytes = fs::read(dir.join(OFFSITE_KEY_FILENAME)).expect("first file");
        let (first_salt, first_key) = read_sealed_key(&host, &dir).expect("first key");

        set_recovery_password(&host, &dir, "second-password").expect("second");
        let second_bytes = fs::read(dir.join(OFFSITE_KEY_FILENAME)).expect("second file");
        let (second_salt, second_key) = read_sealed_key(&host, &dir).expect("second key");

        assert_ne!(first_salt, second_salt);
        assert_ne!(first_key, second_key);
        assert_ne!(first_bytes, second_bytes);
        fs::remove_dir_all(&dir).expect("cleanup");
    }

    #[test]
    fn a_tampered_or_unavailable_sealed_key_reads_as_none() {
        let dir = unique_dir("tamper");
        let host = TestHost::available();
        set_recovery_password(&host, &dir, "correct-horse").expect("set");
        let path = dir.join(OFFSITE_KEY_FILENAME);
        let sealed = fs::read(&path).expect("file");
        let mut inner: Value = serde_json::from_slice(&sealed[8..]).expect("json");
        inner["check"] = Value::String("0000000000000000".to_string());
        let mut tampered = b"TESTSEAL".to_vec();
        tampered.extend_from_slice(serde_json::to_vec(&inner).expect("json").as_slice());
        fs::write(&path, tampered).expect("write");

        assert!(read_sealed_key(&host, &dir).is_none());
        assert!(read_sealed_key(&TestHost { available: false }, &dir).is_none());
        fs::remove_dir_all(&dir).expect("cleanup");
    }

    #[test]
    fn set_recovery_password_refuses_short_passwords_and_missing_sealing() {
        let dir = unique_dir("short");
        let host = TestHost::available();
        let error = set_recovery_password(&host, &dir, "short").expect_err("short");
        assert_eq!(error.code, "PASSWORD_TOO_SHORT");
        assert_eq!(error.message, "At least 8 characters");

        let error = set_recovery_password(&TestHost { available: false }, &dir, "long-enough")
            .expect_err("no secure storage");
        assert_eq!(error.code, "KEY_UNAVAILABLE");
        assert_eq!(error.message, "Secure storage is not available on this PC");
        assert!(!dir.join(OFFSITE_KEY_FILENAME).exists());
        fs::remove_dir_all(&dir).expect("cleanup");
    }

    #[test]
    fn damaged_and_malformed_files_are_refused_with_stable_codes() {
        let salt = [0_u8; 16];
        let key = derive_key("recovery-pass-123", &salt).expect("key");
        let file = encrypt_backup(
            b"zip bytes",
            &key,
            &salt,
            "2027-01-15T08:00:00.000Z",
            "a.zip",
        )
        .expect("encrypt");
        let length = u32::from_be_bytes([file[9], file[10], file[11], file[12]]) as usize;

        let mut cases: Vec<(&str, Vec<u8>)> = vec![
            ("empty", Vec::new()),
            ("twelve bytes", b"CWERPBAK\x01\x00".to_vec()),
            ("bad magic", {
                let mut bytes = file.clone();
                bytes[0] = b'X';
                bytes
            }),
            ("bad version", {
                let mut bytes = file.clone();
                bytes[8] = 2;
                bytes
            }),
            ("zero header length", {
                let mut bytes = file.clone();
                bytes[9..13].copy_from_slice(&0_u32.to_be_bytes());
                bytes
            }),
            ("huge header length", {
                let mut bytes = file.clone();
                bytes[9..13].copy_from_slice(&4097_u32.to_be_bytes());
                bytes
            }),
            ("not json", {
                let header = "{not json";
                let mut bytes = MAGIC.to_vec();
                bytes.push(VERSION);
                bytes.extend_from_slice(&(header.len() as u32).to_be_bytes());
                bytes.extend_from_slice(header.as_bytes());
                bytes.extend_from_slice(&[0_u8; TAG_BYTES]);
                bytes
            }),
            (
                "non-scrypt kdf",
                craft(
                    "{\"kdf\":{\"name\":\"argon2\",\"N\":32768,\"r\":8,\"p\":1},\"salt\":\"AAECAwQFBgcICQoLDA0ODw==\",\"iv\":\"AAAAAAAAAAAAAAAA\"}",
                ),
            ),
            (
                "missing salt",
                craft("{\"kdf\":{\"name\":\"scrypt\",\"N\":32768,\"r\":8,\"p\":1},\"iv\":\"AAAAAAAAAAAAAAAA\"}"),
            ),
        ];

        for (name, bytes) in &mut cases {
            let error = read_backup_header(bytes).expect_err(name);
            assert_eq!(error.code, "NOT_A_BACKUP", "{name}");
            assert_eq!(error.message, "Not a CodeWorks ERP backup file", "{name}");
            eprintln!("{name}: {} {}", error.code, error.message);
        }

        let truncated = file[..PREFIX_BYTES + length + TAG_BYTES - 1].to_vec();
        let error = read_backup_header(&truncated).expect_err("truncated");
        assert_eq!(error.code, "NOT_A_BACKUP");
        eprintln!("truncated header+tag: {} {}", error.code, error.message);

        let mut flipped = file.clone();
        let index = flipped.len() - 20;
        flipped[index] ^= 0x01;
        let error = decrypt_backup(&flipped, "recovery-pass-123").expect_err("flipped");
        assert_eq!(error.code, "WRONG_PASSWORD");
        eprintln!("flipped body byte: {} {}", error.code, error.message);

        let mut short_payload = file[..file.len() - 1].to_vec();
        short_payload.truncate(file.len() - 1);
        let error = decrypt_backup(&short_payload, "recovery-pass-123").expect_err("short");
        assert_eq!(error.code, "WRONG_PASSWORD");
        eprintln!("short payload: {} {}", error.code, error.message);

        let empty = {
            let mut bytes = file[..PREFIX_BYTES + length].to_vec();
            bytes.extend_from_slice(&[0_u8; TAG_BYTES]);
            bytes
        };
        let error = decrypt_backup(&empty, "recovery-pass-123").expect_err("empty payload");
        assert_eq!(error.code, "NOT_A_BACKUP");
        assert_eq!(error.message, "Backup file is empty");
        eprintln!("empty payload: {} {}", error.code, error.message);

        for (n, r, p) in [
            ("2097152", "8", "1"),
            ("32768", "17", "1"),
            ("32768", "8", "5"),
            ("30000", "8", "1"),
            ("0", "8", "1"),
        ] {
            let bytes = craft(&header_json(n, r, p));
            let error = decrypt_backup(&bytes, "recovery-pass-123").expect_err(n);
            assert_eq!(error.code, "NOT_A_BACKUP", "N={n} r={r} p={p}");
            assert_eq!(error.message, "Unsupported backup settings");
            eprintln!(
                "unsupported N={n} r={r} p={p}: {} {}",
                error.code, error.message
            );
        }
    }

    #[test]
    fn copy_snapshot_offsite_writes_an_encrypted_copy_and_records_it() {
        let root = unique_dir("copy");
        let data = root.join("data");
        let folder = root.join("drive");
        fs::create_dir_all(&data).expect("data dir");
        let zip = root.join("erp-20270115-080000-manual.zip");
        fs::write(&zip, b"zip bytes").expect("zip");
        let host = TestHost::available();
        let password = "recovery-pass-123";
        set_recovery_password(&host, &data, password).expect("password");

        let first = copy_snapshot_offsite(&Target::new(&host, &data, &folder), &zip, 1_800_000_000)
            .expect("first copy");
        assert_eq!(
            first.file_name().expect("name").to_string_lossy(),
            "CodeWorks-ERP-20270115-080000.erpbak"
        );
        let bytes = fs::read(&first).expect("copy");
        let header = read_backup_header(&bytes).expect("header");
        assert_eq!(header.created_at, "2027-01-15T08:00:00.000Z");
        assert_eq!(header.source, "erp-20270115-080000-manual.zip");
        assert_eq!((header.n, header.r, header.p), (32768, 8, 1));
        let opened = decrypt_backup(&bytes, password).expect("decrypt");
        assert_eq!(opened.plain, b"zip bytes");
        assert_eq!(
            read_last_result(&data).expect("last"),
            json!({"at": 1_800_000_000_000_i64, "ok": true, "file": "CodeWorks-ERP-20270115-080000.erpbak"})
        );

        let second =
            copy_snapshot_offsite(&Target::new(&host, &data, &folder), &zip, 1_800_000_000)
                .expect("second copy");
        assert_eq!(
            second.file_name().expect("name").to_string_lossy(),
            "CodeWorks-ERP-20270115-080000-1.erpbak"
        );
        assert_eq!(list_copies(&folder).len(), 2);

        let sealed = fs::read(data.join(OFFSITE_KEY_FILENAME)).expect("sealed");
        for file in [&bytes, &sealed] {
            assert!(!file
                .windows(password.len())
                .any(|window| window == password.as_bytes()));
        }

        if let Ok(out) = std::env::var("ERP_OFFSITE_QA_OUT") {
            let out = PathBuf::from(out);
            if let Some(parent) = out.parent() {
                fs::create_dir_all(parent).expect("qa dir");
            }
            fs::copy(&first, &out).expect("qa sample");
            fs::write(out.with_file_name("offsite-key.bin"), &sealed).expect("qa key");
            println!("SAMPLE_FILE={}", out.display());
            println!(
                "SAMPLE_MAGIC={:?}",
                std::str::from_utf8(&bytes[..9]).expect("magic")
            );
            println!(
                "SAMPLE_HEADER={}",
                std::str::from_utf8(&bytes[PREFIX_BYTES..header.data_start]).expect("header")
            );
            println!(
                "SAMPLE_FIELDS=n={} r={} p={} createdAt={} source={}",
                header.n, header.r, header.p, header.created_at, header.source
            );
        }
        fs::remove_dir_all(&root).expect("cleanup");
    }

    #[test]
    fn copy_without_a_sealed_key_records_a_failure_and_writes_nothing() {
        let root = unique_dir("copy-fail");
        let data = root.join("data");
        let folder = root.join("drive");
        fs::create_dir_all(&data).expect("data dir");
        let zip = root.join("erp-20270115-080000-manual.zip");
        fs::write(&zip, b"zip bytes").expect("zip");
        let host = TestHost::available();

        let error = copy_snapshot_offsite(&Target::new(&host, &data, &folder), &zip, 1_800_000_000)
            .expect_err("no key");
        assert_eq!(error.code, "NOT_CONFIGURED");
        assert_eq!(error.message, "Set a recovery password first");
        assert!(!folder.exists());
        assert_eq!(
            read_last_result(&data).expect("last"),
            json!({"at": 1_800_000_000_000_i64, "ok": false, "error": "Set a recovery password first"})
        );
        fs::remove_dir_all(&root).expect("cleanup");
    }

    #[test]
    fn import_backup_refuses_a_wrong_password_and_leaves_nothing_behind() {
        let root = unique_dir("import-fail");
        let salt = [1_u8; 16];
        let key = derive_key("right-password", &salt).expect("key");
        let file = encrypt_backup(
            b"zip bytes",
            &key,
            &salt,
            "2027-01-15T08:00:00.000Z",
            "a.zip",
        )
        .expect("encrypt");
        let source = root.join("copy.erpbak");
        fs::write(&source, file).expect("write");
        let backups = root.join("backups");

        let error = import_backup(&source, "wrong-password", &backups, 1_800_000_000)
            .expect_err("wrong password");
        assert_eq!(error.code, "WRONG_PASSWORD");
        assert_eq!(error.message, "Wrong password, or the file is damaged");
        assert!(backups.exists());
        assert_eq!(fs::read_dir(&backups).expect("read").count(), 0);

        let error = import_backup(&source, "still-wrong", &backups, 1_800_000_000)
            .expect_err("wrong password again");
        assert_eq!(error.code, "WRONG_PASSWORD");
        assert_eq!(fs::read_dir(&backups).expect("read").count(), 0);
        fs::remove_dir_all(&root).expect("cleanup");
    }

    #[test]
    fn import_backup_writes_a_manual_snapshot_and_sidecar() {
        let root = unique_dir("import");
        let salt = [2_u8; 16];
        let key = derive_key("right-password", &salt).expect("key");
        let file = encrypt_backup(
            b"zip bytes",
            &key,
            &salt,
            "2027-01-15T08:00:00.000Z",
            "a.zip",
        )
        .expect("encrypt");
        let source = root.join("copy.erpbak");
        fs::write(&source, file).expect("write");
        let backups = root.join("backups");

        let name =
            import_backup(&source, "right-password", &backups, 1_900_000_000).expect("import");
        assert_eq!(name, "erp-20270115-080000-manual.zip");
        let dest = backups.join(&name);
        assert_eq!(fs::read(&dest).expect("zip"), b"zip bytes");
        let digest = fs::read_to_string(backups.join(format!("{name}.sha256"))).expect("sidecar");
        assert!(digest.ends_with('\n'));
        assert_eq!(digest.trim(), sha256_file(&dest).expect("sha"));

        let again = import_backup(&source, "right-password", &backups, 1_900_000_000)
            .expect("second import");
        assert_eq!(again, "erp-20270115-080000-manual-1.zip");
        fs::remove_dir_all(&root).expect("cleanup");
    }

    #[test]
    fn prune_copies_keeps_the_newest_and_assert_writable_is_clean() {
        let root = unique_dir("prune");
        let folder = root.join("drive");
        assert_writable_folder(&folder).expect("writable");
        for stamp in [
            "20270115-080000",
            "20270116-080000",
            "20270117-080000",
            "20270118-080000",
        ] {
            fs::write(folder.join(format!("CodeWorks-ERP-{stamp}.erpbak")), b"x").expect("copy");
        }
        fs::write(folder.join("keep-me.txt"), b"x").expect("other");
        let removed = prune_copies(&folder, 2);
        assert_eq!(
            removed,
            vec![
                "CodeWorks-ERP-20270116-080000.erpbak".to_string(),
                "CodeWorks-ERP-20270115-080000.erpbak".to_string(),
            ]
        );
        let copies = list_copies(&folder);
        assert_eq!(
            copies.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(),
            vec![
                "CodeWorks-ERP-20270118-080000.erpbak",
                "CodeWorks-ERP-20270117-080000.erpbak",
            ]
        );
        assert_eq!(copies[0].created_at, 1_800_000_000_000 + 3 * 86_400_000);
        assert!(!folder.join(".codeworks-write-test").exists());
        fs::remove_dir_all(&root).expect("cleanup");
    }
}
