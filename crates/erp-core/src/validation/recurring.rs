//! Request validation for the `recurring:*` channels.
//!
//! Mirrors the zod schemas in `src/shared/ipc.ts`; only accept/reject
//! matters (dispatch reports `IPC_VALIDATION_FAILED`).

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::validate::{
    optional_bool, optional_string_len, require_array, require_enum, require_string_len,
    require_string_matches,
};

fn decimal_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^-?[0-9]{1,15}(\.[0-9]{1,10})?$").expect("decimal regex"))
}

fn date_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$").expect("date regex"))
}

fn is_zero(text: &str) -> bool {
    text.trim_start_matches('-')
        .chars()
        .all(|character| character == '0' || character == '.')
}

fn decimal(text: &str) -> bool {
    decimal_regex().is_match(text)
}

fn non_negative(text: &str) -> bool {
    decimal(text) && (is_zero(text) || !text.starts_with('-'))
}

fn positive(text: &str) -> bool {
    non_negative(text) && !is_zero(text)
}

fn field<'a>(object: &'a Map<String, Value>, key: &str) -> Result<&'a str, String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::String(text)) => Ok(text),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn optional_date(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(()),
        Some(Value::String(_)) => require_string_matches(object, key, date_regex()),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn line(object: &Map<String, Value>) -> Result<(), String> {
    require_string_len(object, "itemId", 1, None)?;
    let qty = field(object, "qty")?;
    if !positive(qty) {
        return Err("qty: must be a finite positive decimal".to_string());
    }
    let unit_price = field(object, "unitPrice")?;
    if !non_negative(unit_price) {
        return Err("unitPrice: must not be negative".to_string());
    }
    if let Some(Value::String(tax_rate)) = object.get("taxRate") {
        if !non_negative(tax_rate) {
            return Err("taxRate: must not be negative".to_string());
        }
        if tax_rate
            .parse::<f64>() // REAL: src/shared/ipc.ts:473
            .map(|value| value > 100.0)
            != Ok(false)
        {
            return Err("taxRate: must be at most 100".to_string());
        }
    } else if object.get("taxRate").is_some() {
        return Err("taxRate: not a string".to_string());
    }
    optional_string_len(object, "taxCodeId", 1, None)
}

fn lines(object: &Map<String, Value>) -> Result<(), String> {
    let items = require_array(object, "lines", 1, 200)?;
    for (index, value) in items.iter().enumerate() {
        let value = value
            .as_object()
            .ok_or_else(|| format!("lines[{index}]: not an object"))?;
        line(value)?;
    }
    Ok(())
}

fn optional_lines(object: &Map<String, Value>) -> Result<(), String> {
    match object.get("lines") {
        None => Ok(()),
        Some(Value::Array(_)) => lines(object),
        Some(_) => Err("lines: not an array".to_string()),
    }
}

fn template(object: &Map<String, Value>, partial: bool) -> Result<(), String> {
    optional_bool(object, "pricesIncludeTax")?;
    if partial {
        optional_string_len(object, "customerId", 1, None)?;
        optional_string_len(object, "currencyCode", 1, None)?;
        optional_lines(object)?;
    } else {
        require_string_len(object, "customerId", 1, None)?;
        require_string_len(object, "currencyCode", 1, None)?;
        lines(object)?;
        require_enum(object, "interval", &["weekly", "monthly"])?;
        require_string_matches(object, "nextRunDate", date_regex())?;
        optional_bool(object, "isActive")?;
        optional_date(object, "endDate")?;
        return Ok(());
    }
    match object.get("interval") {
        None => Ok(()),
        Some(Value::String(text)) if text == "weekly" || text == "monthly" => Ok(()),
        Some(Value::String(_)) => Err("interval: unknown value".to_string()),
        Some(_) => Err("interval: not a string".to_string()),
    }?;
    match object.get("nextRunDate") {
        None => {}
        Some(Value::String(_)) => require_string_matches(object, "nextRunDate", date_regex())?,
        Some(_) => return Err("nextRunDate: not a string".to_string()),
    }
    optional_bool(object, "isActive")?;
    optional_date(object, "endDate")
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "recurring:list" => optional_string_len(object, "customerId", 1, None),
        "recurring:create" => template(object, false),
        "recurring:update" => {
            require_string_len(object, "id", 1, None)?;
            template(object, true)
        }
        "recurring:delete" => require_string_len(object, "id", 1, None),
        "recurring:runDue" => match object.get("today") {
            None => Ok(()),
            Some(Value::String(_)) => require_string_matches(object, "today", date_regex()),
            Some(_) => Err("today: not a string".to_string()),
        },
        _ => Ok(()),
    }
}
