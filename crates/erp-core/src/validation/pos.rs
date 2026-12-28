//! Request validation for the `pos:*` channels.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::validate::{
    optional_integer_range, optional_string_len, optional_string_matches, require_array,
    require_enum, require_string_len, require_string_matches,
};

const MAX_LINES: usize = 300;

/// `^\d+(\.\d+)?$` for money and quantity strings.
fn decimal_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^\d+(\.\d+)?$").expect("valid decimal regex"))
}

/// `^\d{3,6}$` for a cash account code.
fn account_code_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^\d{3,6}$").expect("valid account code regex"))
}

fn required_decimal(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    require_string_matches(object, key, decimal_regex())
}

/// `taxRateDecimal`: any decimal percentage 0..100.
fn required_tax_rate(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    require_string_matches(object, key, decimal_regex())?;
    let value: f64 = object
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .parse()
        .map_err(|_| format!("{key}: invalid"))?;
    if value > 100.0 {
        return Err(format!("{key}: must be at most 100"));
    }
    Ok(())
}

fn sale_lines(object: &Map<String, Value>) -> Result<(), String> {
    let items = require_array(object, "lines", 1, MAX_LINES)?;
    for (index, item) in items.iter().enumerate() {
        let line = item
            .as_object()
            .ok_or_else(|| format!("lines[{index}]: not an object"))?;
        require_string_len(line, "itemId", 1, None)?;
        required_decimal(line, "qty")?;
        required_decimal(line, "unitPrice")?;
        super::stock::optional_lots(line, "lots")?;
    }
    Ok(())
}

fn sale_other(object: &Map<String, Value>) -> Result<(), String> {
    match object.get("other") {
        None => Ok(()),
        Some(Value::Object(other)) => {
            require_enum(other, "method", &["card", "qris", "transfer"])?;
            required_decimal(other, "amount")?;
            optional_string_matches(other, "accountCode", account_code_regex())
        }
        Some(_) => Err("other: not an object".to_string()),
    }
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "pos:findItems" => {
            require_string_len(object, "query", 0, Some(100))?;
            optional_integer_range(object, "limit", 1, 50)
        }
        "pos:currentShift" | "pos:scannerStatus" => Ok(()),
        "pos:listShifts" => optional_integer_range(object, "limit", 1, 500),
        "pos:openShift" => {
            required_decimal(object, "openingCash")?;
            optional_string_matches(object, "cashAccountCode", account_code_regex())
        }
        "pos:closeShift" => {
            required_decimal(object, "countedCash")?;
            optional_string_len(object, "notes", 0, Some(300))
        }
        "pos:sell" => {
            sale_lines(object)?;
            required_tax_rate(object, "taxRate")?;
            optional_string_len(object, "taxCodeId", 1, None)?;
            optional_string_len(object, "customerId", 1, None)?;
            sale_other(object)?;
            required_decimal(object, "cashTendered")
        }
        "pos:listShiftSales" => require_string_len(object, "shiftId", 1, None),
        _ => Ok(()),
    }
}
