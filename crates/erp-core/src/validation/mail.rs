//! Request validation for the `mail:*` channels (plan e-invoicing D3/D10/D11).
//!
//! Mirrors the zod schemas in `src/shared/ipc-modules/mail.ts`; only
//! accept/reject matters (dispatch reports `IPC_VALIDATION_FAILED`).

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::validate::{
    code_points, optional_bool, require_array, require_enum, require_integer_range, require_string,
    require_string_len,
};

const SECURITIES: [&str; 3] = ["ssl", "starttls", "none"];
const FORMATS: [&str; 3] = ["peppol-bis-3", "pint-sg", "pint-aunz"];
const DOCUMENT_TYPES: [&str; 8] = [
    "sales_invoice",
    "sales_quote",
    "sales_order",
    "sales_credit_note",
    "delivery_order",
    "customer_statement",
    "purchase_order",
    "purchase_debit_note",
];

fn email_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(
            r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$",
        )
        .expect("valid email regex")
    })
}

fn host_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$").expect("valid host regex")
    })
}

fn body_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^[^\x00-\x08\x0B\x0C\x0E-\x1F\x7F]*$").expect("valid body regex")
    })
}

fn check_text(text: &str, key: &str, max: usize) -> Result<(), String> {
    let length = code_points(text);
    if length == 0 {
        return Err(format!("{key}: too short"));
    }
    if length > max {
        return Err(format!("{key}: too long"));
    }
    if text.chars().any(char::is_control) {
        return Err(format!("{key}: contains control characters"));
    }
    Ok(())
}

fn require_text(object: &Map<String, Value>, key: &str, max: usize) -> Result<(), String> {
    let text = require_string(object, key)?;
    check_text(&text, key, max)
}

fn require_nullable_text(object: &Map<String, Value>, key: &str, max: usize) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::Null) => Ok(()),
        Some(Value::String(text)) => check_text(text, key, max),
        Some(_) => Err(format!("{key}: not a string or null")),
    }
}

fn optional_text(object: &Map<String, Value>, key: &str, max: usize) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(Value::String(_)) => require_text(object, key, max),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn optional_enum(object: &Map<String, Value>, key: &str, values: &[&str]) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(Value::String(text)) if values.contains(&text.as_str()) => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: unknown value")),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn require_bool(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::Bool(_)) => Ok(()),
        Some(_) => Err(format!("{key}: not a boolean")),
    }
}

fn check_email_text(text: &str, key: &str) -> Result<(), String> {
    if code_points(text) > 254 {
        return Err(format!("{key}: too long"));
    }
    if email_regex().is_match(text) {
        Ok(())
    } else {
        Err(format!("{key}: invalid format"))
    }
}

fn require_email(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    let text = require_string(object, key)?;
    check_email_text(&text, key)
}

fn require_nullable_email(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::Null) => Ok(()),
        Some(Value::String(text)) => check_email_text(text, key),
        Some(_) => Err(format!("{key}: not a string or null")),
    }
}

fn require_host(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    let text = require_string(object, key)?;
    if host_regex().is_match(&text) {
        Ok(())
    } else {
        Err(format!("{key}: invalid format"))
    }
}

fn require_body(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    let text = require_string(object, key)?;
    if code_points(&text) > 10_000 {
        return Err(format!("{key}: too long"));
    }
    if body_regex().is_match(&text) {
        Ok(())
    } else {
        Err(format!("{key}: invalid characters"))
    }
}

fn set_settings(object: &Map<String, Value>) -> Result<(), String> {
    require_bool(object, "enabled")?;
    require_host(object, "host")?;
    require_integer_range(object, "port", 1, 65535)?;
    require_enum(object, "security", &SECURITIES)?;
    require_nullable_text(object, "username", 254)?;
    if let Some(password) = object.get("password") {
        match password {
            Value::String(text) if code_points(text) <= 512 => {}
            Value::String(_) => return Err("password: too long".to_string()),
            _ => return Err("password: not a string".to_string()),
        }
    }
    require_email(object, "fromAddress")?;
    require_nullable_text(object, "fromName", 100)?;
    require_nullable_email(object, "replyTo")
}

fn send(object: &Map<String, Value>) -> Result<(), String> {
    require_enum(object, "documentType", &DOCUMENT_TYPES)?;
    require_string_len(object, "documentId", 1, Some(100))?;

    let to = require_array(object, "to", 1, 10)?;
    for (index, item) in to.iter().enumerate() {
        let Value::String(text) = item else {
            return Err(format!("to[{index}]: not a string"));
        };
        check_email_text(text, &format!("to[{index}]"))?;
    }

    let cc_count = match object.get("cc") {
        None => 0,
        Some(Value::Array(items)) => {
            if items.len() > 10 {
                return Err("cc: too long".to_string());
            }
            for (index, item) in items.iter().enumerate() {
                let Value::String(text) = item else {
                    return Err(format!("cc[{index}]: not a string"));
                };
                check_email_text(text, &format!("cc[{index}]"))?;
            }
            items.len()
        }
        Some(_) => return Err("cc: not an array".to_string()),
    };

    require_text(object, "subject", 200)?;
    require_body(object, "body")?;
    require_string_len(object, "html", 1, Some(2_000_000))?;
    optional_bool(object, "attachEinvoice")?;
    optional_enum(object, "format", &FORMATS)?;
    optional_text(object, "buyerReference", 200)?;

    if to.len() + cc_count > 10 {
        return Err("to/cc: too many recipients".to_string());
    }
    Ok(())
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "mail:status" | "mail:getSettings" => Ok(()),
        "mail:setSettings" => set_settings(object),
        "mail:test" => require_email(object, "to"),
        "mail:send" => send(object),
        "mail:listLog" => {
            require_enum(object, "documentType", &DOCUMENT_TYPES)?;
            require_string_len(object, "documentId", 1, Some(100))
        }
        _ => Ok(()),
    }
}
