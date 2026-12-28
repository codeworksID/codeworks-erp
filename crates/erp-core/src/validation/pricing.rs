//! Request validation for the `pricing:*` channels.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::validate::{
    optional_bool, optional_string, require_array, require_string_len, require_string_matches,
};

/// `amount`: `^\d+(\.\d+)?$`.
fn amount() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^\d+(\.\d+)?$").expect("valid amount regex"))
}

fn customer_ids(object: &Map<String, Value>) -> Result<(), String> {
    let items = require_array(object, "customerIds", 0, 5000)?;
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
        "pricing:listLists" => Ok(()),
        "pricing:getList" | "pricing:deleteList" => require_string_len(object, "id", 1, None),
        "pricing:saveList" => {
            optional_string(object, "id")?;
            require_string_len(object, "name", 1, Some(80))?;
            crate::validate::optional_nullable_string_max(object, "note", 300)?;
            optional_bool(object, "isActive")
        }
        "pricing:setItems" => {
            require_string_len(object, "priceListId", 1, None)?;
            let items = require_array(object, "items", 0, 5000)?;
            for item in items {
                let Value::Object(fields) = item else {
                    return Err("items: not an object".to_string());
                };
                require_string_len(fields, "itemId", 1, None)?;
                require_string_matches(fields, "minQty", amount())?;
                require_string_matches(fields, "price", amount())?;
            }
            Ok(())
        }
        "pricing:assignCustomers" => {
            require_nullable_string(object, "priceListId")?;
            customer_ids(object)
        }
        "pricing:quote" => {
            require_nullable_string(object, "customerId")?;
            let lines = require_array(object, "lines", 0, 500)?;
            for line in lines {
                let Value::Object(fields) = line else {
                    return Err("lines: not an object".to_string());
                };
                require_string_len(fields, "itemId", 1, None)?;
                require_string_matches(fields, "qty", amount())?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn object(value: Value) -> Map<String, Value> {
        match value {
            Value::Object(map) => map,
            _ => unreachable!(),
        }
    }

    #[test]
    fn amounts_are_unsigned_decimals() {
        let ok = json!({ "priceListId": "L", "items": [{ "itemId": "A", "minQty": "1", "price": "1.5" }] });
        assert!(validate("pricing:setItems", &object(ok)).is_ok());
        for bad in ["-1", "1e3", "1.", ""] {
            let payload = json!({
                "priceListId": "L",
                "items": [{ "itemId": "A", "minQty": "1", "price": bad }],
            });
            assert!(validate("pricing:setItems", &object(payload)).is_err());
        }
    }
}
