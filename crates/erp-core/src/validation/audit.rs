//! Request validation for the `audit:*` channels.

use serde_json::{Map, Value};

use crate::validate::{json_integer, optional_string, require_string_len};

/// Largest integer a JavaScript number holds exactly (2^53 - 1).
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// Optional integer field with an inclusive range (zod `.int().min/max`).
fn optional_integer_range(
    object: &Map<String, Value>,
    key: &str,
    min: i64,
    max: i64,
) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(value) => match json_integer(value) {
            Some(integer) if (min..=max).contains(&integer) => Ok(()),
            Some(_) => Err(format!("{key}: out of range")),
            None => Err(format!("{key}: not an integer")),
        },
    }
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "audit:list" => {
            require_string_len(object, "sessionToken", 1, None)?;
            optional_string(object, "entity")?;
            optional_string(object, "action")?;
            optional_string(object, "actorUsername")?;
            optional_integer_range(object, "fromUtc", 0, MAX_SAFE_INTEGER)?;
            optional_integer_range(object, "toUtc", 0, MAX_SAFE_INTEGER)?;
            optional_integer_range(object, "limit", 1, 500)?;
            optional_integer_range(object, "offset", 0, MAX_SAFE_INTEGER)
        }
        "audit:entities" => require_string_len(object, "sessionToken", 1, None),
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
    fn list_requires_a_token_and_ranged_filters() {
        let token = json!("t");
        assert!(validate("audit:list", &object(json!({ "sessionToken": token }))).is_ok());
        assert!(validate("audit:list", &object(json!({}))).is_err());
        assert!(validate("audit:list", &object(json!({ "sessionToken": "" }))).is_err());
        assert!(validate("audit:list", &object(json!({ "sessionToken": 5 }))).is_err());
        assert!(validate(
            "audit:list",
            &object(json!({ "sessionToken": token, "entity": 5 }))
        )
        .is_err());
        assert!(validate(
            "audit:list",
            &object(json!({ "sessionToken": token, "action": null }))
        )
        .is_err());
        assert!(validate(
            "audit:list",
            &object(json!({ "sessionToken": token, "fromUtc": -1 }))
        )
        .is_err());
        assert!(validate(
            "audit:list",
            &object(json!({ "sessionToken": token, "fromUtc": 1.5 }))
        )
        .is_err());
        assert!(validate(
            "audit:list",
            &object(json!({ "sessionToken": token, "limit": 0 }))
        )
        .is_err());
        assert!(validate(
            "audit:list",
            &object(json!({ "sessionToken": token, "limit": 501 }))
        )
        .is_err());
        assert!(validate(
            "audit:list",
            &object(json!({ "sessionToken": token, "offset": -1 }))
        )
        .is_err());
        assert!(validate(
            "audit:list",
            &object(json!({ "sessionToken": token, "limit": 500 }))
        )
        .is_ok());
    }

    #[test]
    fn entities_need_a_token() {
        assert!(validate("audit:entities", &object(json!({ "sessionToken": "t" }))).is_ok());
        assert!(validate("audit:entities", &object(json!({}))).is_err());
        assert!(validate("audit:entities", &object(json!({ "sessionToken": 1 }))).is_err());
    }
}
