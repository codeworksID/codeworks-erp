//! `files:*` channel handlers.
//!
//! Mirrors `src/main/ipc/files-handler.ts`: the Save dialog starts in the
//! Downloads folder (or with the bare name), offers one filter named after
//! the upper-cased extension, and main writes the decoded bytes itself.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::dispatch::Core;
use crate::guard;
use crate::host::FileFilter;

/// Save a file somebody asked for. It goes to their Downloads folder, where
/// people look for it, and never replaces a file there: a second one becomes
/// "name (2).pdf". Without a usable Downloads folder it goes to `exports`.
pub(crate) fn save_export(
    downloads: Option<&Path>,
    exports: Option<&Path>,
    name: &str,
    bytes: &[u8],
) -> io::Result<PathBuf> {
    if let Some(saved) = downloads.and_then(|dir| save_beside(dir, name, bytes).ok()) {
        return Ok(saved);
    }
    let dir = exports.ok_or_else(|| io::Error::other("the data folder is not configured"))?;
    fs::create_dir_all(dir)?;
    let path = dir.join(name);
    fs::write(&path, bytes)?;
    Ok(path)
}

fn save_beside(dir: &Path, name: &str, bytes: &[u8]) -> io::Result<PathBuf> {
    let (stem, ext) = name.rsplit_once('.').unwrap_or((name, ""));
    let mut number = 1;
    loop {
        let path = dir.join(match number {
            1 => name.to_string(),
            _ if ext.is_empty() => format!("{stem} ({number})"),
            _ => format!("{stem} ({number}).{ext}"),
        });
        match fs::File::create_new(&path) {
            Ok(mut file) => {
                if let Err(error) = file.write_all(bytes) {
                    drop(file);
                    let _ = fs::remove_file(&path);
                    return Err(error);
                }
                return Ok(path);
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists && number < 1000 => {
                number += 1;
            }
            Err(error) => return Err(error),
        }
    }
}

/// Node's `Buffer.from(text, 'base64')`: accept URL-safe characters and
/// whitespace, drop anything else, and stop at the first `=`.
fn decode_base64(text: &str) -> Vec<u8> {
    let mut sextets = Vec::with_capacity(text.len());
    for byte in text.bytes() {
        match byte {
            b'=' => break,
            b'A'..=b'Z' => sextets.push(byte - b'A'),
            b'a'..=b'z' => sextets.push(byte - b'a' + 26),
            b'0'..=b'9' => sextets.push(byte - b'0' + 52),
            b'+' | b'-' => sextets.push(62),
            b'/' | b'_' => sextets.push(63),
            _ => {}
        }
    }
    let mut bytes = Vec::with_capacity(sextets.len() * 3 / 4);
    for chunk in sextets.chunks(4) {
        match chunk.len() {
            4 => {
                bytes.push((chunk[0] << 2) | (chunk[1] >> 4));
                bytes.push((chunk[1] << 4) | (chunk[2] >> 2));
                bytes.push((chunk[2] << 6) | chunk[3]);
            }
            3 => {
                bytes.push((chunk[0] << 2) | (chunk[1] >> 4));
                bytes.push((chunk[1] << 4) | (chunk[2] >> 2));
            }
            2 => bytes.push((chunk[0] << 2) | (chunk[1] >> 4)),
            _ => {}
        }
    }
    bytes
}

fn save_as(core: &mut Core, payload: &Value) -> Value {
    let (Some(file_name), Some(base64)) = (
        payload.get("fileName").and_then(Value::as_str),
        payload.get("base64").and_then(Value::as_str),
    ) else {
        return guard::internal_error("save request missing");
    };
    let ext = file_name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_string())
        .unwrap_or_default();
    let default_path = match core.host.downloads_dir() {
        Some(dir) => dir.join(file_name).to_string_lossy().into_owned(),
        None => file_name.to_string(),
    };
    let filters = [FileFilter {
        name: ext.to_uppercase(),
        extensions: vec![ext.clone()],
    }];
    let Some(path) = core.host.pick_save_path(&default_path, &filters) else {
        return json!({ "ok": true, "saved": false, "path": Value::Null });
    };
    let bytes = decode_base64(base64);
    if let Err(err) = fs::write(&path, bytes) {
        return json!({
            "ok": false,
            "code": "WRITE_FAILED",
            "message": err.to_string(),
        });
    }
    json!({
        "ok": true,
        "saved": true,
        "path": path.to_string_lossy(),
    })
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    _ctx_actor: Option<&str>,
) -> Value {
    match channel {
        "files:saveAs" => save_as(core, payload),
        _ => guard::internal_error("not wired"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_like_node_buffer() {
        assert_eq!(decode_base64("aGVsbG8="), b"hello");
        assert_eq!(decode_base64("aGVsbG8"), b"hello");
        assert_eq!(decode_base64("aGVs bG8="), b"hello");
        assert_eq!(decode_base64("aGVs\nbG8="), b"hello");
        assert_eq!(decode_base64("-_8="), vec![0xfb, 0xff]);
        assert_eq!(decode_base64(""), Vec::<u8>::new());
        assert_eq!(decode_base64("!!!!"), Vec::<u8>::new());
        assert_eq!(decode_base64("aGk=aGk="), b"hi");
    }

    #[test]
    fn a_saved_file_goes_to_downloads_and_never_replaces_one() {
        let root = std::env::temp_dir().join(format!("erp-export-{}", nanoid::nanoid!()));
        let (downloads, exports) = (root.join("Downloads"), root.join("exports"));
        fs::create_dir_all(&downloads).expect("downloads");
        let save = |bytes: &[u8]| {
            save_export(Some(&downloads), Some(&exports), "invoice-1.pdf", bytes).expect("save")
        };
        assert_eq!(save(b"one"), downloads.join("invoice-1.pdf"));
        assert_eq!(save(b"two"), downloads.join("invoice-1 (2).pdf"));
        assert_eq!(
            fs::read(downloads.join("invoice-1.pdf")).expect("first"),
            b"one"
        );
        assert!(!exports.exists());

        // The Downloads folder can be missing, for example on a lost network drive.
        fs::remove_dir_all(&downloads).expect("remove");
        assert_eq!(save(b"three"), exports.join("invoice-1.pdf"));
        assert!(save_export(None, None, "x.pdf", b"x").is_err());
        let _ = fs::remove_dir_all(&root);
    }
}
