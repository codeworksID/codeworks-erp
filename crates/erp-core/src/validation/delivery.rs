//! Request validation for the `delivery:*` channels.
//!
//! Mirrors the zod schemas in `src/shared/ipc-modules/fulfilment.ts`; only
//! accept/reject matters (dispatch reports `IPC_VALIDATION_FAILED`).

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::validate::{
    optional_integer_range, optional_nullable_string_len, optional_nullable_string_max,
    optional_string_len, require_array, require_integer_range, require_string_len,
    require_string_matches,
};

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const STATUSES: [&str; 4] = ["draft", "shipped", "invoiced", "void"];

fn qty_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[0-9]+(\.[0-9]+)?$").expect("qty regex"))
}

fn optional_enum(object: &Map<String, Value>, key: &str, values: &[&str]) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(Value::String(text)) if values.contains(&text.as_str()) => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: unknown value")),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn line(object: &Map<String, Value>) -> Result<(), String> {
    require_string_len(object, "itemId", 1, None)?;
    require_string_matches(object, "qty", qty_regex())?;
    optional_nullable_string_len(object, "orderLineId", 0, None)?;
    Ok(())
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "delivery:list" => {
            optional_enum(object, "status", &STATUSES)?;
            optional_string_len(object, "salesOrderId", 0, None)?;
            Ok(())
        }
        "delivery:get" | "delivery:delete" | "delivery:ship" | "delivery:void" => {
            require_string_len(object, "id", 1, None)
        }
        "delivery:invoice" => {
            require_string_len(object, "id", 1, None)?;
            optional_integer_range(object, "issuedAtUtc", 0, MAX_SAFE_INTEGER)
        }
        "delivery:openLines" => require_string_len(object, "salesOrderId", 1, None),
        "delivery:create" => {
            require_string_len(object, "customerId", 1, None)?;
            optional_nullable_string_len(object, "salesOrderId", 0, None)?;
            optional_nullable_string_len(object, "warehouseId", 0, None)?;
            require_integer_range(object, "issuedAtUtc", 0, MAX_SAFE_INTEGER)?;
            optional_nullable_string_max(object, "shipTo", 500)?;
            optional_nullable_string_max(object, "driver", 120)?;
            optional_nullable_string_max(object, "vehicle", 60)?;
            optional_nullable_string_max(object, "note", 500)?;
            let lines = require_array(object, "lines", 1, 500)?;
            for (index, value) in lines.iter().enumerate() {
                let value = value
                    .as_object()
                    .ok_or_else(|| format!("lines[{index}]: not an object"))?;
                line(value)?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}
