//! `files:*` channel handlers.
//!
//! Mirrors `src/main/ipc/files-handler.ts`: the Save dialog starts in the
//! Downloads folder (or with the bare name), offers one filter named after
//! the upper-cased extension, and main writes the decoded bytes itself.

use std::fs;

use serde_json::{json, Value};

use crate::dispatch::Core;
use crate::guard;
use crate::host::FileFilter;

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
    use super::decode_base64;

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
}
