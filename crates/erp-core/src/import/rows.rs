//! Entity-specific row validation, mirroring the Zod schemas and issue
//! messages of `src/main/ipc/import-handler.ts`.

use std::sync::OnceLock;

use fancy_regex::Regex;
use serde_json::{Map, Number, Value};

use crate::jsfmt;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Entity {
    Customer,
    Supplier,
    Item,
}

impl Entity {
    pub(super) fn from_str(value: &str) -> Option<Entity> {
        match value {
            "customer" => Some(Entity::Customer),
            "supplier" => Some(Entity::Supplier),
            "item" => Some(Entity::Item),
            _ => None,
        }
    }
}

fn email_regex() -> &'static Regex {
    static EMAIL: OnceLock<Regex> = OnceLock::new();
    EMAIL.get_or_init(|| {
        Regex::new(
            r"^(?!\.)(?!.*\.\.)([A-Za-z0-9_'+\-\.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$",
        )
        .expect("email regex")
    })
}

fn type_name(value: Option<&Value>) -> &'static str {
    match value {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::String(_)) => "string",
        Some(Value::Number(_)) => "number",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}

fn expected_string(value: Option<&Value>) -> String {
    format!(
        "Invalid input: expected string, received {}",
        type_name(value)
    )
}

fn number_to_js(number: &Number) -> String {
    if let Some(integer) = number.as_i64() {
        return integer.to_string();
    }
    jsfmt::js_number_to_string(number.as_f64().unwrap_or(0.0)) // REAL: src/main/ipc/import-handler.ts:450
}

fn string_or_number(value: Option<&Value>) -> Result<Value, String> {
    match value {
        Some(Value::String(text)) => Ok(Value::String(text.clone())),
        Some(Value::Number(number)) => Ok(Value::String(number_to_js(number))),
        _ => Err("Invalid input".to_string()),
    }
}

fn optional_string_or_number(value: Option<&Value>) -> Result<Value, String> {
    match value {
        None | Some(Value::Null) => Ok(Value::Null),
        Some(Value::String(text)) => Ok(Value::String(text.clone())),
        Some(Value::Number(number)) => Ok(Value::String(number_to_js(number))),
        _ => Err("Invalid input".to_string()),
    }
}

fn required_string(value: Option<&Value>, min_one: bool) -> Result<Value, String> {
    match value {
        Some(Value::String(text)) => {
            if min_one && text.is_empty() {
                Err("Too small: expected string to have >=1 characters".to_string())
            } else {
                Ok(Value::String(text.clone()))
            }
        }
        other => Err(expected_string(other)),
    }
}

fn optional_string(value: Option<&Value>, min_one: bool) -> Result<Value, String> {
    match value {
        None | Some(Value::Null) => Ok(Value::Null),
        Some(Value::String(text)) => {
            if min_one && text.is_empty() {
                Err("Too small: expected string to have >=1 characters".to_string())
            } else {
                Ok(Value::String(text.clone()))
            }
        }
        other => Err(expected_string(other)),
    }
}

fn optional_email(value: Option<&Value>) -> Result<Value, String> {
    match value {
        None | Some(Value::Null) => Ok(Value::Null),
        Some(Value::String(text)) => {
            if email_regex().is_match(text).unwrap_or(false) {
                Ok(Value::String(text.clone()))
            } else {
                Err("Invalid email address".to_string())
            }
        }
        other => Err(expected_string(other)),
    }
}

fn field<'a>(row: &'a Map<String, Value>, key: &str) -> Option<&'a Value> {
    row.get(key)
}

/// Validate one mapped row. Returns the parsed row (unknown keys stripped,
/// unions transformed to strings) or the zod issue text joined with `; `.
pub(super) fn validate_row(
    entity: Entity,
    row: &Map<String, Value>,
) -> Result<Map<String, Value>, String> {
    let spec: &[(&str, FieldKind)] = match entity {
        Entity::Customer | Entity::Supplier => &[
            ("code", FieldKind::Code),
            ("name", FieldKind::Name),
            ("email", FieldKind::Email),
            ("phone", FieldKind::OptionalUnion),
            ("address", FieldKind::OptionalText),
            ("defaultCurrency", FieldKind::OptionalMinOne),
            ("taxId", FieldKind::OptionalUnion),
        ],
        Entity::Item => &[
            ("sku", FieldKind::Code),
            ("name", FieldKind::Name),
            ("uom", FieldKind::OptionalText),
            ("defaultCost", FieldKind::OptionalUnion),
        ],
    };
    let mut parsed = Map::new();
    let mut issues = Vec::new();
    for (key, kind) in spec {
        let value = field(row, key);
        let result = match kind {
            FieldKind::Code => string_or_number(value),
            FieldKind::Name => required_string(value, true),
            FieldKind::Email => optional_email(value),
            FieldKind::OptionalUnion => optional_string_or_number(value),
            FieldKind::OptionalText => optional_string(value, false),
            FieldKind::OptionalMinOne => optional_string(value, true),
        };
        match result {
            Ok(value) => {
                parsed.insert((*key).to_string(), value);
            }
            Err(message) => issues.push(format!("{key}: {message}")),
        }
    }
    if issues.is_empty() {
        Ok(parsed)
    } else {
        Err(issues.join("; "))
    }
}

enum FieldKind {
    Code,
    Name,
    Email,
    OptionalUnion,
    OptionalText,
    OptionalMinOne,
}
