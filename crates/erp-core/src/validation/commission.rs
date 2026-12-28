//! Request validation for the `commission:*` channels.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::validate::{
    optional_bool, optional_nullable_string_max, optional_string, require_enum,
    require_integer_range, require_string_len, require_string_matches,
};

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// `amount`: `^\d+(\.\d+)?$`.
fn amount() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^\d+(\.\d+)?$").expect("valid amount regex"))
}

/// `cashAccountCode`: `^\d{3,6}$`.
fn cash_code() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^\d{3,6}$").expect("valid cash code regex"))
}

fn customer_ids(object: &Map<String, Value>) -> Result<(), String> {
    let items = crate::validate::require_array(object, "customerIds", 0, 5000)?;
    for item in items {
        match item {
            Value::String(text) if !text.is_empty() => {}
            Value::String(_) => return Err("customerIds: too short".to_string()),
            _ => return Err("customerIds: not a string".to_string()),
        }
    }
    Ok(())
}

/// A required key that may be `null` but not absent (`z.string().nullable()`).
fn require_nullable_string(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::Null) | Some(Value::String(_)) => Ok(()),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "commission:listSalespeople" => Ok(()),
        "commission:saveSalesperson" => {
            optional_string(object, "id")?;
            require_string_len(object, "name", 1, Some(80))?;
            optional_nullable_string_max(object, "phone", 40)?;
            require_string_matches(object, "commissionRate", amount())?;
            optional_bool(object, "isActive")
        }
        "commission:assignCustomers" => {
            require_nullable_string(object, "salespersonId")?;
            customer_ids(object)
        }
        "commission:setInvoiceSalesperson" => {
            require_string_len(object, "invoiceId", 1, None)?;
            require_nullable_string(object, "salespersonId")
        }
        "commission:report" => {
            require_integer_range(object, "from", 0, MAX_SAFE_INTEGER)?;
            require_integer_range(object, "to", 0, MAX_SAFE_INTEGER)?;
            require_enum(object, "basis", &["posted", "paid"])
        }
        "commission:pay" => {
            require_string_len(object, "salespersonId", 1, None)?;
            require_string_matches(object, "amount", amount())?;
            require_integer_range(object, "paidAtUtc", 0, MAX_SAFE_INTEGER)?;
            require_string_matches(object, "cashAccountCode", cash_code())?;
            optional_nullable_string_max(object, "note", 200)
        }
        "commission:voidPayout" => require_string_len(object, "id", 1, None),
        _ => Ok(()),
    }
}
