//! Request validation for the `einvoice:*` channels (plan e-invoicing D3/D4/D13).
//!
//! Mirrors the zod schemas in `src/shared/ipc-modules/einvoice.ts`; only
//! accept/reject matters (dispatch reports `IPC_VALIDATION_FAILED`).

use std::collections::HashSet;
use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::einvoice::codes;
use crate::reference::find_country;
use crate::validate::{
    code_points, require_array, require_enum, require_string, require_string_len,
};

const FORMATS: [&str; 3] = ["peppol-bis-3", "pint-sg", "pint-aunz"];
const CATEGORIES: [&str; 7] = ["S", "Z", "E", "AE", "K", "G", "O"];
const EXEMPTION_CATEGORIES: [&str; 5] = ["E", "AE", "K", "G", "O"];
const DOCUMENT_TYPES: [&str; 2] = ["sales_invoice", "sales_credit_note"];

fn endpoint_id_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$").expect("valid endpoint id regex")
    })
}

fn vat_id_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$").expect("valid vat id regex")
    })
}

fn country_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[A-Z]{2}$").expect("valid country regex"))
}

fn payment_account_id_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^[A-Za-z0-9][A-Za-z0-9 ./-]{0,63}$").expect("valid payment account regex")
    })
}

fn payment_bic_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[A-Z0-9]{8}([A-Z0-9]{3})?$").expect("valid bic regex"))
}

fn check_no_control(text: &str, key: &str) -> Result<(), String> {
    if text.chars().any(char::is_control) {
        return Err(format!("{key}: contains control characters"));
    }
    Ok(())
}

/// `text(max)`: a non-empty string without control characters.
fn require_text(object: &Map<String, Value>, key: &str, max: usize) -> Result<(), String> {
    require_string_len(object, key, 1, Some(max))?;
    let text = require_string(object, key)?;
    check_no_control(&text, key)
}

fn require_nullable_text(object: &Map<String, Value>, key: &str, max: usize) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::Null) => Ok(()),
        Some(Value::String(text)) => {
            let length = code_points(text);
            if length == 0 {
                return Err(format!("{key}: too short"));
            }
            if length > max {
                return Err(format!("{key}: too long"));
            }
            check_no_control(text, key)
        }
        Some(_) => Err(format!("{key}: not a string or null")),
    }
}

fn require_nullable_matches(
    object: &Map<String, Value>,
    key: &str,
    pattern: &Regex,
) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::Null) => Ok(()),
        Some(Value::String(text)) if pattern.is_match(text) => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: invalid format")),
        Some(_) => Err(format!("{key}: not a string or null")),
    }
}

fn require_nullable_eas(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::Null) => Ok(()),
        Some(Value::String(text)) if codes::is_eas(text) => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: unknown value")),
        Some(_) => Err(format!("{key}: not a string or null")),
    }
}

fn require_nullable_icd(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::Null) => Ok(()),
        Some(Value::String(text)) if codes::is_icd(text) => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: unknown value")),
        Some(_) => Err(format!("{key}: not a string or null")),
    }
}

fn require_nullable_exemption_code(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::Null) => Ok(()),
        Some(Value::String(text)) if codes::is_vatex(text) || text == "ES33" || text == "ESN33" => {
            Ok(())
        }
        Some(Value::String(_)) => Err(format!("{key}: unknown value")),
        Some(_) => Err(format!("{key}: not a string or null")),
    }
}

fn require_nullable_country(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::Null) => Ok(()),
        Some(Value::String(text))
            if country_regex().is_match(text) && find_country(text).is_some() =>
        {
            Ok(())
        }
        Some(Value::String(_)) => Err(format!("{key}: invalid country")),
        Some(_) => Err(format!("{key}: not a string or null")),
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

fn optional_text(object: &Map<String, Value>, key: &str, max: usize) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(Value::String(_)) => require_text(object, key, max),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn same_endpoint_pair(object: &Map<String, Value>) -> Result<(), String> {
    let scheme_null = matches!(object.get("endpointScheme"), Some(Value::Null));
    let id_null = matches!(object.get("endpointId"), Some(Value::Null));
    if scheme_null != id_null {
        return Err("endpointScheme/endpointId: must be set together".to_string());
    }
    Ok(())
}

fn config_tax_category(item: &Value, index: usize) -> Result<(String, String, bool), String> {
    let Value::Object(object) = item else {
        return Err(format!("taxCategories[{index}]: not an object"));
    };
    require_string_len(object, "taxCodeId", 1, Some(100))?;
    let tax_code_id = require_string(object, "taxCodeId")?;
    require_enum(object, "category", &CATEGORIES)?;
    let category = require_string(object, "category")?;
    require_nullable_exemption_code(object, "exemptionReasonCode")?;
    require_nullable_text(object, "exemptionReason", 300)?;
    let has_reason = !matches!(object.get("exemptionReasonCode"), Some(Value::Null))
        || !matches!(object.get("exemptionReason"), Some(Value::Null));
    Ok((tax_code_id, category, has_reason))
}

fn config(object: &Map<String, Value>) -> Result<(), String> {
    require_nullable_eas(object, "endpointScheme")?;
    require_nullable_matches(object, "endpointId", endpoint_id_regex())?;
    require_nullable_matches(object, "vatId", vat_id_regex())?;
    require_nullable_matches(object, "legalId", endpoint_id_regex())?;
    require_nullable_icd(object, "legalIdScheme")?;
    require_nullable_text(object, "street", 200)?;
    require_nullable_text(object, "city", 100)?;
    require_nullable_text(object, "postalCode", 20)?;
    require_nullable_matches(object, "paymentAccountId", payment_account_id_regex())?;
    require_nullable_text(object, "paymentAccountName", 140)?;
    require_nullable_matches(object, "paymentBic", payment_bic_regex())?;
    require_enum(object, "defaultFormat", &FORMATS)?;

    let items = require_array(object, "taxCategories", 0, 100)?;
    let mut seen = HashSet::new();
    for (index, item) in items.iter().enumerate() {
        let (tax_code_id, category, has_reason) = config_tax_category(item, index)?;
        if has_reason && !EXEMPTION_CATEGORIES.contains(&category.as_str()) {
            return Err(format!(
                "taxCategories[{index}]: exemption reason not allowed"
            ));
        }
        if !seen.insert(tax_code_id) {
            return Err(format!("taxCategories[{index}]: duplicate taxCodeId"));
        }
    }

    same_endpoint_pair(object)
}

fn party(object: &Map<String, Value>) -> Result<(), String> {
    require_string_len(object, "customerId", 1, Some(100))?;
    require_nullable_eas(object, "endpointScheme")?;
    require_nullable_matches(object, "endpointId", endpoint_id_regex())?;
    require_nullable_matches(object, "vatId", vat_id_regex())?;
    require_nullable_matches(object, "legalId", endpoint_id_regex())?;
    require_nullable_icd(object, "legalIdScheme")?;
    require_nullable_country(object, "countryCode")?;
    require_nullable_text(object, "street", 200)?;
    require_nullable_text(object, "city", 100)?;
    require_nullable_text(object, "postalCode", 20)?;
    require_nullable_text(object, "buyerReference", 200)?;
    same_endpoint_pair(object)
}

fn document(object: &Map<String, Value>) -> Result<(), String> {
    require_enum(object, "documentType", &DOCUMENT_TYPES)?;
    require_string_len(object, "documentId", 1, Some(100))?;
    optional_enum(object, "format", &FORMATS)?;
    optional_text(object, "buyerReference", 200)?;
    optional_text(object, "reason", 500)
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "einvoice:getConfig" => Ok(()),
        "einvoice:setConfig" => config(object),
        "einvoice:getPartySettings" => require_string_len(object, "customerId", 1, Some(100)),
        "einvoice:setPartySettings" => party(object),
        "einvoice:validate" | "einvoice:export" => document(object),
        _ => Ok(()),
    }
}
