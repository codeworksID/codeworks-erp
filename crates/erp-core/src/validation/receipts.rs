//! Request validation for the `receipts:*` channels.
//!
//! Mirrors `src/shared/ipc-modules/fulfilment.ts`; only accept/reject
//! matters (the dispatch reports `IPC_VALIDATION_FAILED` without detail).

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::validate::{
    optional_integer_range, optional_nullable_string_len, optional_nullable_string_max,
    optional_string, require_array, require_integer_range, require_string_len,
};

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const STATUSES: [&str; 4] = ["draft", "received", "billed", "void"];

fn optional_enum(object: &Map<String, Value>, key: &str, values: &[&str]) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(Value::String(text)) if values.contains(&text.as_str()) => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: unknown value")),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn amount() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[0-9]+(\.[0-9]+)?$").expect("amount regex"))
}

fn id(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    require_string_len(object, key, 1, None)
}

fn quantity(value: &Value) -> Result<(), String> {
    let Some(text) = value.as_str() else {
        return Err("qty: not a string".to_string());
    };
    if amount().is_match(text) {
        Ok(())
    } else {
        Err("qty: invalid format".to_string())
    }
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "receipts:list" => {
            optional_enum(object, "status", &STATUSES)?;
            optional_string(object, "purchaseOrderId")
        }
        "receipts:get" | "receipts:delete" | "receipts:receive" | "receipts:void" => {
            id(object, "id")
        }
        "receipts:openLines" => id(object, "purchaseOrderId"),
        "receipts:create" => {
            id(object, "purchaseOrderId")?;
            optional_nullable_string_len(object, "warehouseId", 0, None)?;
            require_integer_range(object, "issuedAtUtc", 0, MAX_SAFE_INTEGER)?;
            optional_nullable_string_max(object, "supplierRef", 80)?;
            optional_nullable_string_max(object, "note", 500)?;
            let lines = require_array(object, "lines", 1, 500)?;
            for line in lines {
                let line = line
                    .as_object()
                    .ok_or_else(|| "lines: not an object".to_string())?;
                id(line, "orderLineId")?;
                let qty = line.get("qty").ok_or_else(|| "qty: required".to_string())?;
                quantity(qty)?;
            }
            Ok(())
        }
        "receipts:bill" => {
            id(object, "id")?;
            optional_integer_range(object, "issuedAtUtc", 0, MAX_SAFE_INTEGER)
        }
        _ => Ok(()),
    }
}
