//! Request validation for the `budget:*` channels.
//!
//! Mirrors `src/shared/ipc-modules/pricing.ts`: a year is 2000–2100, a
//! budget name is 1–80 code points, monthly amounts are signed decimal
//! strings and `saveLines` carries at most 1000 accounts of twelve months.

use serde_json::{Map, Value};

use crate::validate::{require_integer_range, require_string_len};

fn signed_amount(value: &Value) -> bool {
    let Some(text) = value.as_str() else {
        return false;
    };
    let digits = text.strip_prefix('-').unwrap_or(text);
    let mut parts = digits.split('.');
    let whole = parts.next().unwrap_or_default();
    let fraction = parts.next();
    if parts.next().is_some() {
        return false;
    }
    if whole.is_empty() || !whole.chars().all(|ch| ch.is_ascii_digit()) {
        return false;
    }
    match fraction {
        None => true,
        Some(fraction) => !fraction.is_empty() && fraction.chars().all(|ch| ch.is_ascii_digit()),
    }
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "budget:list" => Ok(()),
        "budget:get" | "budget:delete" => require_string_len(object, "id", 1, None),
        "budget:create" => {
            require_integer_range(object, "year", 2000, 2100)?;
            require_string_len(object, "name", 1, Some(80))?;
            if let Some(value) = object.get("fromActualYear") {
                if !value.is_null() {
                    require_integer_range(object, "fromActualYear", 2000, 2100)?;
                }
            }
            if let Some(value) = object.get("growthPct") {
                if !signed_amount(value) {
                    return Err("growthPct: invalid decimal string".to_string());
                }
            }
            Ok(())
        }
        "budget:saveLines" => {
            require_string_len(object, "budgetId", 1, None)?;
            let Some(accounts) = object.get("accounts").and_then(Value::as_array) else {
                return Err("accounts: required".to_string());
            };
            if accounts.len() > 1000 {
                return Err("accounts: too many".to_string());
            }
            for account in accounts {
                let Some(account) = account.as_object() else {
                    return Err("accounts: not an object".to_string());
                };
                require_string_len(account, "accountId", 1, None)?;
                let Some(months) = account.get("months").and_then(Value::as_array) else {
                    return Err("months: required".to_string());
                };
                if months.len() != 12 {
                    return Err("months: must have 12 amounts".to_string());
                }
                if !months.iter().all(signed_amount) {
                    return Err("months: invalid decimal string".to_string());
                }
            }
            Ok(())
        }
        "budget:vsActual" => {
            require_string_len(object, "budgetId", 1, None)?;
            require_integer_range(object, "month", 1, 12)?;
            Ok(())
        }
        _ => Ok(()),
    }
}
