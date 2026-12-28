//! Request validation for the `trash:*` channels.

use serde_json::{Map, Value};

use crate::validate::{optional_string, require_string_len};

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "trash:list" => optional_string(object, "entity"),
        "trash:restore" => {
            require_string_len(object, "entity", 1, None)?;
            require_string_len(object, "id", 1, None)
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
    fn list_takes_an_optional_entity() {
        assert!(validate("trash:list", &object(json!({}))).is_ok());
        assert!(validate("trash:list", &object(json!({ "entity": "" }))).is_ok());
        assert!(validate("trash:list", &object(json!({ "entity": 5 }))).is_err());
        assert!(validate("trash:list", &object(json!({ "entity": null }))).is_err());
    }

    #[test]
    fn restore_needs_non_empty_entity_and_id() {
        assert!(validate(
            "trash:restore",
            &object(json!({ "entity": "item", "id": "I1" }))
        )
        .is_ok());
        assert!(validate(
            "trash:restore",
            &object(json!({ "entity": "", "id": "I1" }))
        )
        .is_err());
        assert!(validate(
            "trash:restore",
            &object(json!({ "entity": "item", "id": "" }))
        )
        .is_err());
        assert!(validate("trash:restore", &object(json!({ "entity": "item" }))).is_err());
        assert!(validate("trash:restore", &object(json!({ "id": "I1" }))).is_err());
    }
}
