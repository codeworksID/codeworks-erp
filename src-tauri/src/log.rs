//! `<data>/logs/main.log`: what the app did at start-up and what failed.
//! The support bundle packs these files. One older file is kept.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const MAX_BYTES: u64 = 1024 * 1024;

static FILE: OnceLock<PathBuf> = OnceLock::new();

pub fn init(data_dir: &Path) {
    let dir = data_dir.join("logs");
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let file = dir.join("main.log");
    if fs::metadata(&file).is_ok_and(|meta| meta.len() > MAX_BYTES) {
        let _ = fs::rename(&file, dir.join("main.log.1"));
    }
    let _ = FILE.set(file);
}

pub fn path() -> Option<&'static Path> {
    FILE.get().map(PathBuf::as_path)
}

pub fn info(message: &str) {
    write("info", message);
}

pub fn error(message: &str) {
    write("error", message);
}

/// Logging never stops the app: a full disk only loses the line.
fn write(level: &str, message: &str) {
    eprintln!("[{level}] {message}");
    // Names, addresses and secrets never reach the disk.
    let Ok(message) = erp_core::support::redact_log_text(message) else {
        return;
    };
    let Some(file) = FILE.get() else {
        return;
    };
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs() as i64);
    if let Ok(mut out) = OpenOptions::new().create(true).append(true).open(file) {
        let _ = writeln!(
            out,
            "[{}] [{level}] {message}",
            erp_core::localtime::log_stamp(seconds)
        );
    }
}
