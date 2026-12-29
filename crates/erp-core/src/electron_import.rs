//! One-time move from the Electron app (0.1.0) to this one.
//!
//! The Electron app kept everything in its own folder. On the first start,
//! when this app has no database yet, that folder is COPIED here: every
//! company file, attachments, exports, backups and the saved language. The old
//! folder is never changed, so it stays as a safety copy.
//!
//! Three secrets were locked with Chromium's scheme and are locked again with
//! DPAPI, the way this app stores them: the password pepper (without it nobody
//! could sign in), the off-site backup key and the mail passwords.
//!
//! The copy is built in a staging folder and only moved into place when it is
//! complete, the database last, so an interrupted import starts over.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64ct::{Base64, Encoding};
use rusqlite::config::DbConfig;
use rusqlite::Connection;
use serde_json::Value;

use crate::error::CoreError;
use crate::pepper::{PepperSealer, PEPPER_FILE_NAME};

/// Folder of the Electron app inside `%APPDATA%`.
pub const ELECTRON_DIR_NAME: &str = "erp-desktop";

const DB_FILE: &str = "erp.db";
const STAGING_DIR: &str = "electron-import";
const OFFSITE_KEY_FILE: &str = "offsite-key.bin";
/// In the staging folder: the copy is complete, only the moving is left.
const READY_FILE: &str = "ready";
/// In the data folder: the import has been done, never do it again.
const DONE_FILE: &str = "imported-from-0.1.0";
/// Copied as they are when present.
const PLAIN_ENTRIES: [&str; 5] = [
    "attachments",
    "exports",
    "backups",
    "offsite-last.json",
    "ui-locale.json",
];

/// What the person should know after the move.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct ImportReport {
    /// Files that could not be read. They are still in the old folder.
    pub skipped: Vec<String>,
    /// A restore asked for in the old app but not done yet: it is not carried
    /// over, the backup itself is.
    pub dropped_restore: bool,
    /// The old app was closed between creating the account and the business.
    pub setup_unfinished: bool,
}

/// Whether this start has to move data first: only into a folder this app has
/// never used. When `erp.db` is merely missing, the newer books are in the
/// backups, and old ones must not take their place.
pub fn is_needed(electron_dir: &Path, data_dir: &Path) -> bool {
    !data_dir.join(DB_FILE).exists()
        && electron_dir.join(DB_FILE).is_file()
        && (is_interrupted(data_dir) || !was_used(data_dir))
}

/// The copy was complete, but not everything had been moved into place.
fn is_interrupted(data_dir: &Path) -> bool {
    data_dir.join(STAGING_DIR).join(READY_FILE).is_file()
}

/// Traces of earlier use of this app's own folder.
pub fn was_used(data_dir: &Path) -> bool {
    let has_files = |name: &str| {
        fs::read_dir(data_dir.join(name)).is_ok_and(|mut entries| entries.next().is_some())
    };
    data_dir.join(DONE_FILE).exists()
        || ["companies", "backups", "attachments"]
            .into_iter()
            .any(has_files)
        || fs::read_dir(data_dir)
            .into_iter()
            .flatten()
            .flatten()
            .any(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("erp.db.bak")
            })
}

/// Copy the Electron app's data here if this app has none yet.
///
/// The main database and the password file must arrive, or nothing is moved.
/// Any other file that cannot be read is skipped and reported: one damaged
/// company or locked attachment must not keep everybody out.
pub fn import_if_needed(
    electron_dir: &Path,
    data_dir: &Path,
    sealer: &dyn PepperSealer,
) -> Result<Option<ImportReport>, CoreError> {
    if !is_needed(electron_dir, data_dir) {
        return Ok(None);
    }
    let staging = data_dir.join(STAGING_DIR);
    if is_interrupted(data_dir) {
        let report = ImportReport {
            setup_unfinished: staging.join(DB_FILE).is_file()
                && is_setup_unfinished(&staging.join(DB_FILE))?,
            ..ImportReport::default()
        };
        move_into_place(&staging, data_dir)?;
        return Ok(Some(report));
    }
    let main_db = electron_dir.join(DB_FILE);
    check_main_database(electron_dir, &main_db)?;

    remove_dir(&staging)?;
    fs::create_dir_all(&staging)?;

    let mut report = ImportReport {
        dropped_restore: electron_dir.join("restore-pending.json").exists(),
        ..ImportReport::default()
    };
    let secrets = Secrets::open(electron_dir, sealer);
    copy_pepper(electron_dir, &staging, &secrets)?;
    copy_offsite_key(electron_dir, &staging, &secrets)?;

    copy_database(&main_db, &staging.join(DB_FILE), &secrets)
        .map_err(|error| explain(&main_db, &error))?;
    report.setup_unfinished = is_setup_unfinished(&staging.join(DB_FILE))?;
    copy_companies(electron_dir, &staging, &secrets, &mut report)?;
    for name in PLAIN_ENTRIES {
        copy_entry(
            &electron_dir.join(name),
            &staging.join(name),
            &mut report.skipped,
        )?;
    }

    write_synced(&staging.join(READY_FILE), b"complete")?;
    move_into_place(&staging, data_dir)?;
    Ok(Some(report))
}

/// Move a complete copy in, the database last: its presence is what makes the
/// app open it. Runs again from where it stopped after an interruption.
fn move_into_place(staging: &Path, data_dir: &Path) -> Result<(), CoreError> {
    let mut entries: Vec<PathBuf> = fs::read_dir(staging)?
        .map(|entry| entry.map(|entry| entry.path()))
        .collect::<Result<_, _>>()?;
    entries.retain(|path| path.file_name().is_some_and(|name| name != READY_FILE));
    entries.sort_by_key(|path| path.file_name().is_some_and(|name| name == DB_FILE));
    for from in entries {
        let Some(name) = from.file_name() else {
            continue;
        };
        let to = data_dir.join(name);
        if name == DB_FILE {
            // The log of another database must not be read into this one.
            for end in ["-wal", "-shm"] {
                let stray = data_dir.join(format!("{DB_FILE}{end}"));
                if stray.exists() {
                    fs::rename(&stray, free_name(data_dir, &format!("{DB_FILE}{end}")))?;
                }
            }
        }
        // Nothing of this app's own is ever deleted here.
        if to.exists() {
            fs::rename(&to, free_name(data_dir, &name.to_string_lossy()))?;
        }
        fs::rename(&from, &to)?;
    }
    write_synced(&data_dir.join(DONE_FILE), b"0.1.0")?;
    remove_dir(staging)
}

/// `<name>.before-import`, or with a number when that is taken.
fn free_name(folder: &Path, name: &str) -> PathBuf {
    (0u32..)
        .map(|number| match number {
            0 => folder.join(format!("{name}.before-import")),
            _ => folder.join(format!("{name}.before-import-{number}")),
        })
        .find(|path| !path.exists())
        .unwrap_or_else(|| folder.join(format!("{name}.before-import")))
}

fn write_synced(path: &Path, content: &[u8]) -> Result<(), CoreError> {
    use std::io::Write;
    let mut file = fs::File::create(path)?;
    file.write_all(content)?;
    file.sync_all()?;
    Ok(())
}

/// Backups made by the old app hold mail passwords with the old lock. After a
/// restore, lock them this app's way, or clear them so the settings ask again.
pub fn repair_mail_passwords(
    electron_dir: Option<&Path>,
    data_dir: &Path,
    sealer: &dyn PepperSealer,
) -> Result<(), CoreError> {
    let secrets = electron_dir.map_or(
        Secrets {
            cipher: None,
            sealer,
        },
        |dir| Secrets::open(dir, sealer),
    );
    let mut files = vec![data_dir.join(DB_FILE)];
    files.extend(database_files(&data_dir.join("companies")));
    for file in files.iter().filter(|file| file.is_file()) {
        reseal_mail_password(&Connection::open(file)?, &secrets)?;
    }
    Ok(())
}

fn check_main_database(electron_dir: &Path, main_db: &Path) -> Result<(), CoreError> {
    let old = electron_dir.display();
    let size = fs::metadata(main_db).map_or(0, |meta| meta.len());
    if size == 0 {
        return Err(refused(&format!(
            "the data file of the previous version is empty. Do not delete {old}; a backup in its \"backups\" folder can bring the data back. Please contact support"
        )));
    }
    let plain = is_plain_sqlite(main_db).map_err(|error| explain(main_db, &error))?;
    if electron_dir.join("db-key.bin").exists() || !plain {
        return Err(refused(&format!(
            "the data file of the previous version is encrypted or damaged, and this version cannot open it. Nothing was changed. Do not delete {old}. Please contact support"
        )));
    }
    Ok(())
}

/// A sentence that says what to do, for the errors people can meet here.
fn explain(file: &Path, error: &CoreError) -> CoreError {
    let file = file.display();
    let code = match error {
        CoreError::Io(io) => io.raw_os_error(),
        _ => None,
    };
    let text = error.to_string();
    refused(&match code {
        Some(32 | 33) => format!(
            "another program is using {file}. Close version 0.1.0 and any program using that file, then start again. Your old data is safe"
        ),
        Some(5) => format!(
            "Windows does not allow reading {file}. Sign in to Windows as the person who used version 0.1.0, or ask your administrator, then start again. Your old data is safe"
        ),
        Some(39 | 112) => "this disk is full. Make room for a copy of the old data, then start again. Your old data is safe".to_string(),
        _ if text.contains("locked") || text.contains("busy") => format!(
            "version 0.1.0 is still working on {file}. Close it, then start again. Your old data is safe"
        ),
        _ if text.contains("disk is full") => "this disk is full. Make room for a copy of the old data, then start again. Your old data is safe".to_string(),
        _ => format!(
            "the data file {file} is damaged. Nothing was changed. Do not delete the old folder; a backup in its \"backups\" folder can help. Please contact support ({text})"
        ),
    })
}

/// The account exists, but the business step never ran and nothing was entered.
fn is_setup_unfinished(db: &Path) -> Result<bool, CoreError> {
    let conn = Connection::open(db)?;
    let count = |sql: &str| -> i64 { conn.query_row(sql, [], |row| row.get(0)).unwrap_or(0) };
    Ok(count("SELECT COUNT(*) FROM users") == 1
        && count("SELECT COUNT(*) FROM settings WHERE key = 'company.profile'") == 0
        && ["customers", "suppliers", "items", "journal_entries"]
            .iter()
            .all(|table| count(&format!("SELECT COUNT(*) FROM {table}")) == 0))
}

fn database_files(folder: &Path) -> Vec<PathBuf> {
    fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "db"))
        .collect()
}

/// A company file that cannot be copied is left out, which the app shows as
/// "unavailable"; the file as it is goes next to where it would have been.
fn copy_companies(
    electron_dir: &Path,
    staging: &Path,
    secrets: &Secrets,
    report: &mut ImportReport,
) -> Result<(), CoreError> {
    let files = database_files(&electron_dir.join("companies"));
    if files.is_empty() {
        return Ok(());
    }
    let folder = staging.join("companies");
    fs::create_dir_all(&folder)?;
    for file in files {
        let Some(name) = file.file_name() else {
            continue;
        };
        let target = folder.join(name);
        let copied = is_plain_sqlite(&file).and_then(|plain| {
            if plain {
                copy_database(&file, &target, secrets)
            } else {
                Err(refused("not a database"))
            }
        });
        if let Err(error) = copied {
            if is_temporary(&error) {
                return Err(explain(&file, &error));
            }
            for leftover in ["", "-wal", "-shm", "-journal"] {
                let mut path = target.clone().into_os_string();
                path.push(leftover);
                let _ = fs::remove_file(path);
            }
            let _ = fs::copy(&file, target.with_extension("db.damaged"));
            report.skipped.push(file.display().to_string());
        }
    }
    Ok(())
}

/// Every unencrypted SQLite file starts with this text.
fn is_plain_sqlite(path: &Path) -> Result<bool, CoreError> {
    use std::io::Read;
    let mut head = [0u8; 16];
    Ok(fs::File::open(path)?.read_exact(&mut head).is_ok() && &head == b"SQLite format 3\0")
}

fn refused(message: &str) -> CoreError {
    CoreError::Invalid(format!("The earlier data could not be moved: {message}"))
}

fn remove_dir(path: &Path) -> Result<(), CoreError> {
    if path.exists() {
        fs::remove_dir_all(path)?;
    }
    Ok(())
}

/// Errors that pass: a full disk or a file in use. The person can do something
/// about them, so the move stops and is tried again at the next start instead
/// of leaving the file behind for good.
fn is_temporary(error: &CoreError) -> bool {
    match error {
        CoreError::Io(io) => matches!(io.raw_os_error(), Some(32 | 33 | 39 | 112)),
        CoreError::Sqlite(rusqlite::Error::SqliteFailure(code, _)) => matches!(
            code.code,
            rusqlite::ErrorCode::DatabaseBusy
                | rusqlite::ErrorCode::DatabaseLocked
                | rusqlite::ErrorCode::DiskFull
        ),
        _ => false,
    }
}

/// Copy a file or a whole folder; what cannot be read is listed in `skipped`.
fn copy_entry(from: &Path, to: &Path, skipped: &mut Vec<String>) -> Result<(), CoreError> {
    let done = if from.is_file() {
        copy_file(from, to)
    } else if from.is_dir() {
        match fs::create_dir_all(to).and_then(|()| fs::read_dir(from)) {
            Ok(entries) => {
                for entry in entries.flatten() {
                    copy_entry(&entry.path(), &to.join(entry.file_name()), skipped)?;
                }
                Ok(())
            }
            Err(error) => Err(error),
        }
    } else {
        Ok(())
    };
    if let Err(error) = done {
        let error = CoreError::from(error);
        if is_temporary(&error) {
            return Err(explain(from, &error));
        }
        let _ = fs::remove_file(to);
        skipped.push(from.display().to_string());
    }
    Ok(())
}

/// Virus scanners and viewers hold files for a moment: try again before
/// giving up.
fn copy_file(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut tries = 0;
    loop {
        match fs::copy(from, to) {
            Ok(_) => return Ok(()),
            Err(error) if matches!(error.raw_os_error(), Some(32 | 33)) && tries < 10 => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(300));
            }
            Err(error) => return Err(error),
        }
    }
}

/// A consistent copy, including what is still in the write-ahead log.
fn copy_database(from: &Path, to: &Path, secrets: &Secrets) -> Result<(), CoreError> {
    let source = Connection::open(from)?;
    // Closing must not fold the write-ahead log in: the old file stays as is.
    source.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
    source.busy_timeout(Duration::from_secs(10))?;
    source.execute("VACUUM INTO ?", [to.to_string_lossy()])?;
    drop(source);

    let copy = Connection::open(to)?;
    let check: String = copy.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    if check != "ok" {
        return Err(refused("the copy is damaged"));
    }
    reseal_mail_password(&copy, secrets)
}

/// A mail password that cannot be read is cleared: the settings page then asks
/// for it again, which is better than failing on every send.
fn reseal_mail_password(conn: &Connection, secrets: &Secrets) -> Result<(), CoreError> {
    let has_table = conn
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mail_settings'")?
        .exists([])?;
    if !has_table {
        return Ok(());
    }
    let rows: Vec<(i64, String)> = conn
        .prepare("SELECT id, password_sealed FROM mail_settings WHERE password_sealed IS NOT NULL")?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;
    for (id, sealed) in rows {
        let resealed = hex::decode(sealed)
            .ok()
            .and_then(|bytes| secrets.to_own_lock(&bytes))
            .map(hex::encode);
        conn.execute(
            "UPDATE mail_settings SET password_sealed = ? WHERE id = ?",
            rusqlite::params![resealed, id],
        )?;
    }
    Ok(())
}

fn copy_pepper(from: &Path, to: &Path, secrets: &Secrets) -> Result<(), CoreError> {
    let file = from.join(PEPPER_FILE_NAME);
    let raw = match fs::read(&file) {
        Ok(raw) => raw,
        // No pepper: the app never got as far as creating an account.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(explain(&file, &error.into())),
    };
    let content = match raw.split_first() {
        // Plain text: the pepper module seals it on the next step.
        Some((b'P', _)) => raw,
        Some((b'E', body)) => {
            let sealed = secrets.reseal(body).ok_or_else(|| {
                refused("Windows could not unlock its passwords. Sign in to Windows as the person who used it")
            })?;
            let mut content = vec![b'D'];
            content.extend_from_slice(&sealed);
            content
        }
        _ => {
            return Err(refused(
                "its password file is damaged. Nothing was changed. Please contact support",
            ))
        }
    };
    fs::write(to.join(PEPPER_FILE_NAME), content)?;
    Ok(())
}

/// Without a readable key off-site copies pause and the app asks for the
/// recovery password again.
fn copy_offsite_key(from: &Path, to: &Path, secrets: &Secrets) -> Result<(), CoreError> {
    if let Ok(raw) = fs::read(from.join(OFFSITE_KEY_FILE)) {
        if let Some(sealed) = secrets.reseal(&raw) {
            fs::write(to.join(OFFSITE_KEY_FILE), sealed)?;
        }
    }
    Ok(())
}

/// Chromium's `os_crypt` on Windows: an AES-256-GCM key, itself locked with
/// DPAPI, in `Local State`. Values are `v10` + 12-byte nonce + ciphertext.
struct Secrets<'a> {
    cipher: Option<Aes256Gcm>,
    sealer: &'a dyn PepperSealer,
}

impl<'a> Secrets<'a> {
    fn open(electron_dir: &Path, sealer: &'a dyn PepperSealer) -> Self {
        let cipher = Self::master_key(electron_dir, sealer)
            .and_then(|key| Aes256Gcm::new_from_slice(&key).ok());
        Secrets { cipher, sealer }
    }

    fn master_key(electron_dir: &Path, sealer: &dyn PepperSealer) -> Option<Vec<u8>> {
        let text = fs::read_to_string(electron_dir.join("Local State")).ok()?;
        let state: Value = serde_json::from_str(&text).ok()?;
        let encoded = state.get("os_crypt")?.get("encrypted_key")?.as_str()?;
        let wrapped = Base64::decode_vec(encoded).ok()?;
        sealer.unseal(wrapped.strip_prefix(b"DPAPI")?).ok()
    }

    /// `value` locked this app's way: as it is when it already is.
    fn to_own_lock(&self, value: &[u8]) -> Option<Vec<u8>> {
        if self.sealer.unseal(value).is_ok() {
            return Some(value.to_vec());
        }
        self.reseal(value)
    }

    /// Unlock a Chromium value and lock it the way this app does.
    fn reseal(&self, value: &[u8]) -> Option<Vec<u8>> {
        let body = value.strip_prefix(b"v10")?;
        if body.len() < 12 {
            return None;
        }
        let (nonce, ciphertext) = body.split_at(12);
        let plain = self
            .cipher
            .as_ref()?
            .decrypt(Nonce::from_slice(nonce), ciphertext)
            .ok()?;
        self.sealer.seal(&plain).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pepper::load_or_create_install_pepper_sealed;

    /// Stands in for DPAPI: reversible, and refuses what it did not make.
    struct Xor;
    impl PepperSealer for Xor {
        fn available(&self) -> bool {
            true
        }
        fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
            Ok([b"X".to_vec(), plain.iter().map(|b| b ^ 0x5a).collect()].concat())
        }
        fn unseal(&self, sealed: &[u8]) -> Result<Vec<u8>, String> {
            let body = sealed.strip_prefix(b"X").ok_or("not sealed here")?;
            Ok(body.iter().map(|b| b ^ 0x5a).collect())
        }
    }

    const KEY: [u8; 32] = [7; 32];
    const PEPPER: &str = "0123456789abcdef";

    fn chromium(plain: &[u8]) -> Vec<u8> {
        let nonce = [9u8; 12];
        let body = Aes256Gcm::new_from_slice(&KEY)
            .expect("key")
            .encrypt(Nonce::from_slice(&nonce), plain)
            .expect("encrypt");
        [b"v10".to_vec(), nonce.to_vec(), body].concat()
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("erp-import-{name}-{}", nanoid::nanoid!()));
        fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn electron_folder() -> PathBuf {
        let dir = temp("old");
        let wrapped = [b"DPAPI".to_vec(), Xor.seal(&KEY).expect("seal")].concat();
        let state = serde_json::json!({
            "os_crypt": { "encrypted_key": Base64::encode_string(&wrapped) }
        });
        fs::write(dir.join("Local State"), state.to_string()).expect("state");
        fs::write(
            dir.join(PEPPER_FILE_NAME),
            [b"E".to_vec(), chromium(PEPPER.as_bytes())].concat(),
        )
        .expect("pepper");
        fs::write(dir.join(OFFSITE_KEY_FILE), chromium(b"{\"k\":1}")).expect("offsite");
        fs::write(dir.join("ui-locale.json"), "{\"locale\":\"id\"}").expect("locale");
        fs::create_dir_all(dir.join("companies")).expect("companies");
        fs::create_dir_all(dir.join("attachments/a")).expect("attachments");
        fs::write(dir.join("attachments/a/x.pdf"), "pdf").expect("attachment");
        for file in ["erp.db", "companies/company-2.db"] {
            let conn = Connection::open(dir.join(file)).expect("db");
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE mail_settings (id INTEGER PRIMARY KEY, password_sealed TEXT);
                 CREATE TABLE t (v TEXT);",
            )
            .expect("schema");
            conn.execute("INSERT INTO t VALUES (?)", [file])
                .expect("row");
            conn.execute(
                "INSERT INTO mail_settings VALUES (1, ?), (2, 'broken')",
                [hex::encode(chromium(b"smtp-pass"))],
            )
            .expect("mail");
        }
        dir
    }

    #[test]
    fn moves_everything_and_leaves_the_old_folder_alone() {
        let (old, new) = (electron_folder(), temp("new"));
        // A half-finished earlier try must not matter.
        fs::create_dir_all(new.join(STAGING_DIR).join("junk")).expect("junk");
        let before = fs::read(old.join("companies/company-2.db")).expect("before");
        let report = import_if_needed(&old, &new, &Xor).expect("import");
        assert_eq!(report, Some(ImportReport::default()));
        assert_eq!(
            fs::read(old.join("companies/company-2.db")).expect("after"),
            before
        );

        assert_eq!(
            load_or_create_install_pepper_sealed(&new, &Xor).expect("pepper"),
            PEPPER
        );
        assert_eq!(
            Xor.unseal(&fs::read(new.join(OFFSITE_KEY_FILE)).expect("key"))
                .expect("unseal"),
            b"{\"k\":1}"
        );
        for file in ["erp.db", "companies/company-2.db"] {
            let conn = Connection::open(new.join(file)).expect("db");
            let value: String = conn
                .query_row("SELECT v FROM t", [], |row| row.get(0))
                .expect("row");
            assert_eq!(value, file);
            let (good, broken): (String, Option<String>) = conn
                .query_row(
                    "SELECT (SELECT password_sealed FROM mail_settings WHERE id = 1),
                            (SELECT password_sealed FROM mail_settings WHERE id = 2)",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .expect("mail");
            let sealed = hex::decode(good).expect("hex");
            assert_eq!(Xor.unseal(&sealed).expect("unseal"), b"smtp-pass");
            assert_eq!(broken, None);
        }
        assert!(new.join("attachments/a/x.pdf").is_file());
        assert!(new.join("ui-locale.json").is_file());
        assert!(!new.join(STAGING_DIR).exists());
        assert_eq!(
            fs::read(old.join(PEPPER_FILE_NAME)).expect("old pepper")[..4],
            *b"Ev10"
        );

        // Later starts keep this app's own data.
        assert_eq!(import_if_needed(&old, &new, &Xor).expect("second"), None);
        let _ = fs::remove_dir_all(old);
        let _ = fs::remove_dir_all(new);
    }

    #[test]
    fn a_new_pc_imports_nothing() {
        let (old, new) = (temp("none"), temp("new"));
        assert_eq!(import_if_needed(&old, &new, &Xor).expect("import"), None);
        assert_eq!(fs::read_dir(&new).expect("dir").count(), 0);
        let _ = fs::remove_dir_all(old);
        let _ = fs::remove_dir_all(new);
    }

    #[test]
    fn stops_before_writing_a_database_nobody_could_sign_in_to() {
        for damage in ["Local State", "encrypted", "passphrase"] {
            let (old, new) = (electron_folder(), temp("new"));
            if damage == "encrypted" {
                fs::write(old.join("db-key.bin"), "x").expect("key");
            } else if damage == "passphrase" {
                fs::write(old.join(DB_FILE), [0xa5u8; 4096]).expect("scramble");
            } else {
                fs::remove_file(old.join(damage)).expect("remove");
            }
            assert!(import_if_needed(&old, &new, &Xor).is_err(), "{damage}");
            assert!(!new.join(DB_FILE).exists(), "{damage}");
            let _ = fs::remove_dir_all(old);
            let _ = fs::remove_dir_all(new);
        }
    }

    #[test]
    fn a_damaged_company_or_a_locked_file_does_not_stop_the_move() {
        for damage in ["scrambled", "empty"] {
            let (old, new) = (electron_folder(), temp("new"));
            let company = old.join("companies").join("company-2.db");
            let content = if damage == "empty" {
                Vec::new()
            } else {
                vec![0xa5u8; 4096]
            };
            fs::write(&company, &content).expect("damage");
            fs::write(old.join("restore-pending.json"), "{}").expect("restore");

            let report = import_if_needed(&old, &new, &Xor)
                .expect("import")
                .expect("report");
            assert_eq!(report.skipped, [company.display().to_string()]);
            assert!(report.dropped_restore);
            assert!(new.join(DB_FILE).is_file());
            assert!(!new.join("companies/company-2.db").exists());
            assert_eq!(
                fs::read(new.join("companies/company-2.db.damaged")).expect("kept"),
                content
            );
            let _ = fs::remove_dir_all(old);
            let _ = fs::remove_dir_all(new);
        }
    }

    /// Skipping a file that is only in use would lose it for good.
    #[cfg(windows)]
    #[test]
    fn a_file_in_use_stops_the_move_and_the_next_start_finishes_it() {
        use std::os::windows::fs::OpenOptionsExt;
        for held in [
            "attachments/a/x.pdf",
            "companies/company-2.db",
            DB_FILE,
            PEPPER_FILE_NAME,
        ] {
            let (old, new) = (electron_folder(), temp("new"));
            let lock = fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(old.join(held))
                .expect("lock");
            let error = import_if_needed(&old, &new, &Xor)
                .expect_err("refused")
                .to_string();
            assert!(error.contains("start again"), "{held}: {error}");
            assert!(!new.join(DB_FILE).exists());
            drop(lock);
            let report = import_if_needed(&old, &new, &Xor).expect("import");
            assert_eq!(report, Some(ImportReport::default()), "{held}");
            let _ = fs::remove_dir_all(old);
            let _ = fs::remove_dir_all(new);
        }
    }

    #[test]
    fn a_missing_database_never_brings_the_old_books_back() {
        let (old, new) = (electron_folder(), temp("new"));
        import_if_needed(&old, &new, &Xor).expect("import");
        fs::create_dir_all(new.join("backups")).expect("backups");
        fs::write(new.join("backups/newer.zip"), "newer").expect("backup");
        fs::remove_file(new.join(DB_FILE)).expect("lost");
        assert_eq!(import_if_needed(&old, &new, &Xor).expect("again"), None);
        assert!(!new.join(DB_FILE).exists());
        assert!(new.join("backups/newer.zip").is_file());
        assert!(new.join("companies/company-2.db").is_file());

        // The same for a folder this app used without ever importing.
        let used = temp("used");
        fs::create_dir_all(used.join("backups")).expect("backups");
        fs::write(used.join("backups/a.zip"), "a").expect("backup");
        assert!(!is_needed(&old, &used));
    }

    #[test]
    fn an_interrupted_move_goes_on_and_deletes_nothing() {
        let (old, new) = (electron_folder(), temp("new"));
        import_if_needed(&old, &new, &Xor).expect("import");
        // As if the power had failed with only some of it in place.
        let staging = new.join(STAGING_DIR);
        fs::create_dir_all(&staging).expect("staging");
        fs::rename(new.join(DB_FILE), staging.join(DB_FILE)).expect("db");
        fs::rename(new.join("attachments"), staging.join("attachments")).expect("files");
        fs::write(staging.join(READY_FILE), "complete").expect("ready");
        fs::remove_file(new.join(DONE_FILE)).expect("marker");
        fs::create_dir_all(new.join("attachments")).expect("in the way");
        fs::write(new.join("attachments/own.txt"), "own").expect("own");
        fs::write(new.join("erp.db-wal"), "stray").expect("stray");

        import_if_needed(&old, &new, &Xor)
            .expect("go on")
            .expect("report");
        assert!(new.join(DB_FILE).is_file());
        assert!(new.join("attachments/a/x.pdf").is_file());
        assert!(new.join("attachments.before-import/own.txt").is_file());
        assert!(new.join("companies/company-2.db").is_file());
        assert!(!new.join("erp.db-wal").exists());
        assert!(!staging.exists());
    }

    #[test]
    fn a_log_left_by_a_crash_is_copied_and_the_old_file_keeps_it() {
        let (old, new) = (electron_folder(), temp("new"));
        let db = old.join(DB_FILE);
        // What a crash leaves: rows only in the write-ahead log.
        let crashed = temp("crashed");
        {
            let conn = Connection::open(&db).expect("open");
            conn.execute("INSERT INTO t VALUES ('late')", [])
                .expect("row");
            for end in ["", "-wal"] {
                let name = format!("{DB_FILE}{end}");
                fs::copy(old.join(&name), crashed.join(&name)).expect("copy");
            }
        }
        for end in ["", "-wal"] {
            let name = format!("{DB_FILE}{end}");
            fs::copy(crashed.join(&name), old.join(&name)).expect("put back");
        }
        let before = fs::read(&db).expect("before");
        import_if_needed(&old, &new, &Xor).expect("import");
        assert_eq!(fs::read(&db).expect("after"), before);
        assert!(old.join("erp.db-wal").exists());
        let rows: i64 = Connection::open(new.join(DB_FILE))
            .expect("new")
            .query_row("SELECT COUNT(*) FROM t WHERE v = 'late'", [], |row| {
                row.get(0)
            })
            .expect("count");
        assert_eq!(rows, 1);
    }

    #[test]
    fn an_account_without_a_business_goes_back_to_the_setup() {
        for (profile, expected) in [(false, true), (true, false)] {
            let (old, new) = (electron_folder(), temp("new"));
            let conn = Connection::open(old.join(DB_FILE)).expect("open");
            conn.execute_batch(
                "CREATE TABLE users (id TEXT); INSERT INTO users VALUES ('u1');
                 CREATE TABLE settings (key TEXT);",
            )
            .expect("schema");
            if profile {
                conn.execute("INSERT INTO settings VALUES ('company.profile')", [])
                    .expect("profile");
            }
            drop(conn);
            let report = import_if_needed(&old, &new, &Xor)
                .expect("import")
                .expect("report");
            assert_eq!(report.setup_unfinished, expected);
        }
    }

    #[test]
    fn mail_passwords_from_an_old_backup_are_locked_again_or_cleared() {
        let old = electron_folder();
        let restored = electron_folder();
        let own = hex::encode(Xor.seal(b"new-pass").expect("seal"));
        let read = |id: i64| -> Option<String> {
            Connection::open(restored.join(DB_FILE))
                .expect("open")
                .query_row(
                    "SELECT password_sealed FROM mail_settings WHERE id = ?",
                    [id],
                    |row| row.get(0),
                )
                .expect("row")
        };
        Connection::open(restored.join(DB_FILE))
            .expect("open")
            .execute("INSERT INTO mail_settings VALUES (3, ?)", [&own])
            .expect("own");
        repair_mail_passwords(Some(&old), &restored, &Xor).expect("repair");
        let converted = hex::decode(read(1).expect("kept")).expect("hex");
        assert_eq!(Xor.unseal(&converted).expect("unseal"), b"smtp-pass");
        assert_eq!(read(2), None);
        assert_eq!(read(3), Some(own));
    }
}
