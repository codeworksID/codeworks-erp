//! Request validation for the `files:*` channels.

use serde_json::{Map, Value};

use crate::validate::{code_points, require_string};

/// Extensions the app produces (`SAVE_FILE_NAME_RE`).
const SAVE_FILE_EXTENSIONS: [&str; 5] = ["xlsx", "csv", "pdf", "txt", "json"];

/// Largest accepted base64 string (~20 MB of bytes).
const MAX_BASE64_CHARS: usize = 28_000_000;

/// `^[\w .()-]{1,120}\.(xlsx|csv|pdf|txt|json)$`, with `\w` as ASCII.
fn is_save_file_name(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    let stem_len = code_points(stem);
    if !(1..=120).contains(&stem_len) || !SAVE_FILE_EXTENSIONS.contains(&ext) {
        return false;
    }
    stem.bytes().all(|b| {
        b.is_ascii_alphanumeric()
            || b == b'_'
            || b == b' '
            || b == b'.'
            || b == b'('
            || b == b')'
            || b == b'-'
    })
}

pub(crate) fn validate(_channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    let file_name = require_string(object, "fileName")?;
    if !is_save_file_name(&file_name) {
        return Err("fileName: invalid".to_string());
    }
    let base64 = require_string(object, "base64")?;
    if code_points(&base64) > MAX_BASE64_CHARS {
        return Err("base64: too long".to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_the_produced_file_names() {
        assert!(is_save_file_name("a.csv"));
        assert!(is_save_file_name("a_b-c (d).json"));
        assert!(is_save_file_name("Neraca 2026.v2.xlsx"));
        assert!(is_save_file_name(&format!("{}.csv", "a".repeat(120))));
    }

    #[test]
    fn refuses_paths_and_unknown_extensions() {
        for name in [
            "a.exe",
            "a",
            ".csv",
            "a.CSV",
            "a.csv ",
            "../a.csv",
            "dir/a.csv",
            "dir\\a.csv",
            "a:b.csv",
            "é.csv",
        ] {
            assert!(!is_save_file_name(name), "{name}");
        }
        assert!(!is_save_file_name(&format!("{}.csv", "a".repeat(121))));
    }
}
