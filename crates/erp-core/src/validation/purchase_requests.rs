//! Request validation for the `purchaseRequests:*` channels.
//!
//! Mirrors `src/shared/ipc-modules/pricing.ts`; only accept/reject matters
//! (the dispatch reports `IPC_VALIDATION_FAILED` without detail).

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::validate::{
    optional_nullable_integer_range, optional_nullable_string_max, require_array,
    require_string_len,
};

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const STATUSES: [&str; 6] = [
    "draft",
    "submitted",
    "approved",
    "rejected",
    "ordered",
    "cancelled",
];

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

fn request_lines(object: &Map<String, Value>) -> Result<(), String> {
    let lines = require_array(object, "lines", 1, 200)?;
    for line in lines {
        let line = line
            .as_object()
            .ok_or_else(|| "lines: not an object".to_string())?;
        id(line, "itemId")?;
        match line.get("qty") {
            Some(Value::String(text)) if amount().is_match(text) => {}
            Some(Value::String(_)) => return Err("qty: invalid format".to_string()),
            Some(_) => return Err("qty: not a string".to_string()),
            None => return Err("qty: required".to_string()),
        }
        match line.get("estUnitCost") {
            None => {}
            Some(Value::String(text)) if amount().is_match(text) => {}
            Some(Value::String(_)) => return Err("estUnitCost: invalid format".to_string()),
            Some(_) => return Err("estUnitCost: not a string".to_string()),
        }
        optional_nullable_string_max(line, "note", 200)?;
    }
    Ok(())
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "purchaseRequests:list" => optional_enum(object, "status", &STATUSES),
        "purchaseRequests:create" => {
            optional_nullable_integer_range(object, "neededByUtc", 0, MAX_SAFE_INTEGER)?;
            optional_nullable_string_max(object, "note", 500)?;
            request_lines(object)
        }
        "purchaseRequests:update" => {
            id(object, "id")?;
            optional_nullable_integer_range(object, "neededByUtc", 0, MAX_SAFE_INTEGER)?;
            optional_nullable_string_max(object, "note", 500)?;
            request_lines(object)
        }
        "purchaseRequests:delete" | "purchaseRequests:submit" | "purchaseRequests:cancel" => {
            id(object, "id")
        }
        "purchaseRequests:approve" | "purchaseRequests:reject" => {
            id(object, "id")?;
            optional_nullable_string_max(object, "note", 300)
        }
        "purchaseRequests:order" => {
            id(object, "id")?;
            id(object, "supplierId")
        }
        "purchaseRequests:getConfig" => Ok(()),
        "purchaseRequests:setConfig" => match object.get("autoApproveLimit") {
            None => Err("autoApproveLimit: required".to_string()),
            Some(Value::Null) => Ok(()),
            Some(Value::String(text)) if amount().is_match(text) => Ok(()),
            Some(Value::String(_)) => Err("autoApproveLimit: invalid format".to_string()),
            Some(_) => Err("autoApproveLimit: not a string".to_string()),
        },
        _ => Ok(()),
    }
}
