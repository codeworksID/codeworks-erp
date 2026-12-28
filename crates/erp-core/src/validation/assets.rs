//! Request validation for the `assets:*` channels.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::validate::{
    optional_nullable_string_max, optional_string_len, require_integer_range, require_string_len,
};

/// `^[0-9]{3,6}$` for a funding / cash account code.
pub(super) fn account_code_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[0-9]{3,6}$").expect("valid account code regex"))
}

/// `^\d{4}-(0[1-9]|1[0-2])$`.
fn period_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^\d{4}-(0[1-9]|1[0-2])$").expect("valid period regex"))
}

/// `^\d+(\.\d+)?$` (the assets decimal zod schema).
fn decimal_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^\d+(\.\d+)?$").expect("valid decimal regex"))
}

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// Required decimal text (`/^\d+(\.\d+)?$/`).
fn require_decimal(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::String(text)) if decimal_regex().is_match(text) => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: invalid decimal")),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

/// Optional decimal text (absent is fine; `null` is not).
fn optional_decimal(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(Value::String(_)) => require_decimal(object, key),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

/// Optional, nullable account-code text.
fn optional_nullable_account_code(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(()),
        Some(Value::String(text)) if account_code_regex().is_match(text) => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: invalid format")),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "assets:list" => Ok(()),
        "assets:get" => require_string_len(object, "id", 1, None),
        "assets:create" => {
            require_string_len(object, "name", 1, Some(160))?;
            optional_nullable_string_max(object, "category", 80)?;
            require_integer_range(object, "acquiredAt", 0, MAX_SAFE_INTEGER)?;
            require_decimal(object, "cost")?;
            optional_decimal(object, "salvageValue")?;
            require_integer_range(object, "usefulLifeMonths", 1, 600)?;
            optional_nullable_account_code(object, "fundingAccountCode")?;
            optional_nullable_string_max(object, "notes", 500)
        }
        "assets:update" => {
            require_string_len(object, "id", 1, None)?;
            optional_string_len(object, "name", 1, Some(160))?;
            optional_nullable_string_max(object, "category", 80)?;
            optional_nullable_string_max(object, "notes", 500)
        }
        "assets:runDepreciation" => match object.get("through") {
            None => Err("through: required".to_string()),
            Some(Value::String(text)) if period_regex().is_match(text) => Ok(()),
            Some(Value::String(_)) => Err("through: invalid format".to_string()),
            Some(_) => Err("through: not a string".to_string()),
        },
        "assets:dispose" => {
            require_string_len(object, "id", 1, None)?;
            require_integer_range(object, "disposedAt", 0, MAX_SAFE_INTEGER)?;
            require_decimal(object, "proceeds")?;
            optional_nullable_account_code(object, "cashAccountCode")
        }
        _ => Ok(()),
    }
}
