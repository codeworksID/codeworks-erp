//! Input validators shared by the IPC handlers.
//!
//! Mirrors the zod schemas of the ported channels. A rejected payload yields
//! a short `field: rule` detail; payload values are never echoed.
//!
//! Lengths count Unicode code points (zod measures code points). Integers
//! must be safe (within ±9007199254740991), like zod `.int()`.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::jsfmt::js_trim;

/// Largest integer a JavaScript number holds exactly (2^53 - 1).
pub(crate) const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

const SEQUENCE_TYPES: [&str; 17] = [
    "sales_invoice",
    "sales_order",
    "sales_quote",
    "purchase_order",
    "vendor_bill",
    "customer",
    "supplier",
    "inventory_item",
    "journal_entry",
    "sales_credit_note",
    "purchase_debit_note",
    "stock_adjustment",
    "stock_transfer",
    "delivery_order",
    "goods_receipt",
    "purchase_request",
    "work_order",
];

const RESET_POLICIES: [&str; 3] = ["never", "yearly", "monthly"];

const BUYER_ID_TYPES: [&str; 4] = ["tin", "nik", "passport", "other"];

const PPN_COLLECTOR_KINDS: [&str; 2] = ["government", "other"];

/// Number of Unicode code points, matching zod's `min` / `max` / `length`.
pub(crate) fn code_points(text: &str) -> usize {
    text.chars().count()
}

/// Read a JSON integer field: a number with no fractional part that is still
/// within the safe-integer range. Every handler reads integers through this.
pub(crate) fn json_integer(value: &Value) -> Option<i64> {
    if let Some(integer) = value.as_i64() {
        return (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER)
            .contains(&integer)
            .then_some(integer);
    }
    let float = value.as_f64()?;
    if !float.is_finite() || float.fract() != 0.0 {
        return None;
    }
    if float < -(MAX_SAFE_INTEGER as f64) || float > MAX_SAFE_INTEGER as f64 {
        return None;
    }
    Some(float as i64)
}

pub(crate) fn require_string(object: &Map<String, Value>, key: &str) -> Result<String, String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::String(text)) => Ok(text.clone()),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

pub(crate) fn require_string_len(
    object: &Map<String, Value>,
    key: &str,
    min: usize,
    max: Option<usize>,
) -> Result<(), String> {
    let text = require_string(object, key)?;
    let length = code_points(&text);
    if length < min {
        return Err(format!("{key}: too short"));
    }
    if max.is_some_and(|max| length > max) {
        return Err(format!("{key}: too long"));
    }
    Ok(())
}

/// A name people pick records by: present, and not just spaces.
pub(crate) fn require_name(object: &Map<String, Value>) -> Result<(), String> {
    require_string_len(object, "name", 1, None)?;
    not_blank(object)
}

/// `email`, when sent, is blank or passes the company profile's rule.
fn contact_email(object: &Map<String, Value>) -> Result<(), String> {
    optional_string(object, "email")?;
    match object.get("email").and_then(Value::as_str) {
        Some(raw) => {
            let email = crate::jsfmt::js_trim(raw);
            if email.is_empty() || is_valid_email(email) {
                Ok(())
            } else {
                Err("email: invalid email".to_string())
            }
        }
        None => Ok(()),
    }
}

/// `name`, when sent, must hold more than spaces.
pub(crate) fn not_blank(object: &Map<String, Value>) -> Result<(), String> {
    match object.get("name").and_then(Value::as_str) {
        Some(name) if crate::jsfmt::js_trim(name).is_empty() => {
            Err("name: must not be blank".to_string())
        }
        _ => Ok(()),
    }
}

/// Optional field: absent is fine; present must be a non-empty string.
pub(crate) fn optional_string_len(
    object: &Map<String, Value>,
    key: &str,
    min: usize,
    max: Option<usize>,
) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(Value::String(_)) => require_string_len(object, key, min, max),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

/// Optional string field with no length bound (`null` is invalid).
pub(crate) fn optional_string(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None | Some(Value::String(_)) => Ok(()),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

/// Optional, nullable string with a maximum code-point length.
pub(crate) fn optional_nullable_string_max(
    object: &Map<String, Value>,
    key: &str,
    max: usize,
) -> Result<(), String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(()),
        Some(Value::String(text)) => {
            if code_points(text) > max {
                Err(format!("{key}: too long"))
            } else {
                Ok(())
            }
        }
        Some(_) => Err(format!("{key}: not a string")),
    }
}

pub(crate) fn require_enum(
    object: &Map<String, Value>,
    key: &str,
    values: &[&str],
) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::String(text)) if values.contains(&text.as_str()) => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: unknown value")),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

pub(crate) fn optional_nullable_enum(
    object: &Map<String, Value>,
    key: &str,
    values: &[&str],
) -> Result<(), String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(()),
        Some(Value::String(text)) if values.contains(&text.as_str()) => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: unknown value")),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

pub(crate) fn require_string_matches(
    object: &Map<String, Value>,
    key: &str,
    pattern: &Regex,
) -> Result<(), String> {
    let text = require_string(object, key)?;
    if pattern.is_match(&text) {
        Ok(())
    } else {
        Err(format!("{key}: invalid format"))
    }
}

pub(crate) fn optional_string_matches(
    object: &Map<String, Value>,
    key: &str,
    pattern: &Regex,
) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(Value::String(_)) => require_string_matches(object, key, pattern),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

pub(crate) fn require_integer_range(
    object: &Map<String, Value>,
    key: &str,
    min: i64,
    max: i64,
) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(value) => match json_integer(value) {
            Some(integer) if (min..=max).contains(&integer) => Ok(()),
            Some(_) => Err(format!("{key}: out of range")),
            None => Err(format!("{key}: not an integer")),
        },
    }
}

pub(crate) fn optional_integer_range(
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

pub(crate) fn optional_nullable_integer_range(
    object: &Map<String, Value>,
    key: &str,
    min: i64,
    max: i64,
) -> Result<(), String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(()),
        Some(value) => match json_integer(value) {
            Some(integer) if (min..=max).contains(&integer) => Ok(()),
            Some(_) => Err(format!("{key}: out of range")),
            None => Err(format!("{key}: not an integer")),
        },
    }
}

pub(crate) fn role(object: &Map<String, Value>) -> Result<(), String> {
    match object.get("role") {
        None => Err("role: required".to_string()),
        Some(Value::String(value)) if value == "admin" || value == "user" => Ok(()),
        Some(Value::String(_)) => Err("role: unknown value".to_string()),
        Some(_) => Err("role: not a string".to_string()),
    }
}

pub(crate) fn optional_role(object: &Map<String, Value>) -> Result<(), String> {
    match object.get("role") {
        None => Ok(()),
        Some(Value::String(value)) if value == "admin" || value == "user" => Ok(()),
        Some(Value::String(_)) => Err("role: unknown value".to_string()),
        Some(_) => Err("role: not a string".to_string()),
    }
}

pub(crate) fn optional_bool(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(Value::Bool(_)) => Ok(()),
        Some(_) => Err(format!("{key}: not a boolean")),
    }
}

/// Optional, nullable string with a minimum and optional maximum length.
pub(crate) fn optional_nullable_string_len(
    object: &Map<String, Value>,
    key: &str,
    min: usize,
    max: Option<usize>,
) -> Result<(), String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(()),
        Some(Value::String(_)) => require_string_len(object, key, min, max),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

pub(crate) fn require_array<'a>(
    object: &'a Map<String, Value>,
    key: &str,
    min: usize,
    max: usize,
) -> Result<&'a Vec<Value>, String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::Array(items)) => {
            if items.len() < min {
                Err(format!("{key}: too short"))
            } else if items.len() > max {
                Err(format!("{key}: too long"))
            } else {
                Ok(items)
            }
        }
        Some(_) => Err(format!("{key}: not an array")),
    }
}

pub(crate) fn decimal_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^-?[0-9]{1,15}(\.[0-9]{1,10})?$").expect("valid decimal regex")
    })
}

pub(crate) fn bank_amount_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^-?[0-9]+(\.[0-9]+)?$").expect("valid amount regex"))
}

/// True when a decimal text represents zero (`-0`, `0.000`, ...).
pub(crate) fn is_zero_decimal(text: &str) -> bool {
    text.trim_start_matches('-')
        .chars()
        .all(|character| character == '0' || character == '.')
}

pub(crate) fn require_non_negative_decimal(
    object: &Map<String, Value>,
    key: &str,
) -> Result<(), String> {
    let text = require_string(object, key)?;
    if !decimal_regex().is_match(&text) {
        return Err(format!("{key}: invalid decimal"));
    }
    if text.starts_with('-') && !is_zero_decimal(&text) {
        return Err(format!("{key}: must not be negative"));
    }
    Ok(())
}

pub(crate) fn require_positive_decimal(
    object: &Map<String, Value>,
    key: &str,
) -> Result<(), String> {
    let text = require_string(object, key)?;
    if !decimal_regex().is_match(&text) {
        return Err(format!("{key}: invalid decimal"));
    }
    if text.starts_with('-') || is_zero_decimal(&text) {
        return Err(format!("{key}: must be positive"));
    }
    Ok(())
}

pub(crate) fn optional_positive_decimal(
    object: &Map<String, Value>,
    key: &str,
) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(Value::String(_)) => require_positive_decimal(object, key),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

pub(crate) fn validate_journal_lines(object: &Map<String, Value>) -> Result<(), String> {
    let lines = require_array(object, "lines", 2, 500)?;
    for (index, line) in lines.iter().enumerate() {
        let line = line
            .as_object()
            .ok_or_else(|| format!("lines[{index}]: not an object"))?;
        require_string_len(line, "accountId", 1, None)?;
        require_non_negative_decimal(line, "debit")?;
        require_non_negative_decimal(line, "credit")?;
        require_string_len(line, "currencyCode", 1, None)?;
        optional_positive_decimal(line, "fxRateLocked")?;
    }
    Ok(())
}

pub(crate) fn validate_document(object: &Map<String, Value>) -> Result<(), String> {
    match object.get("document") {
        None => Ok(()),
        Some(Value::Object(document)) => {
            require_enum(document, "docType", &["sales_invoice", "vendor_bill"])?;
            require_string_len(document, "docId", 1, None)
        }
        Some(_) => Err("document: not an object".to_string()),
    }
}

pub(crate) fn validate_closed_through(object: &Map<String, Value>) -> Result<(), String> {
    match object.get("closedThroughDate") {
        None => Err("closedThroughDate: required".to_string()),
        Some(Value::Null) => Ok(()),
        Some(Value::String(text)) if date_regex().is_match(text) => Ok(()),
        Some(Value::String(_)) => Err("closedThroughDate: invalid format".to_string()),
        Some(_) => Err("closedThroughDate: not a string".to_string()),
    }
}

pub(crate) fn validate_bank_rows(object: &Map<String, Value>) -> Result<(), String> {
    let rows = require_array(object, "rows", 1, 5000)?;
    for (index, row) in rows.iter().enumerate() {
        let row = row
            .as_object()
            .ok_or_else(|| format!("rows[{index}]: not an object"))?;
        require_integer_range(row, "date", 0, MAX_SAFE_INTEGER)?;
        require_string_len(row, "description", 0, Some(300))?;
        optional_nullable_string_max(row, "reference", 120)?;
        require_string_matches(row, "amount", bank_amount_regex())?;
    }
    Ok(())
}

/// `company:update.name`: trimmed before the 200 code-point cap.
pub(crate) fn company_name(object: &Map<String, Value>) -> Result<(), String> {
    let name = require_string(object, "name")?;
    if code_points(js_trim(&name)) > 200 {
        return Err("name: too long".to_string());
    }
    Ok(())
}

/// `company:update.email`: empty as-is, or trimmed with the B4 email rule.
pub(crate) fn company_email(object: &Map<String, Value>) -> Result<(), String> {
    let raw = require_string(object, "email")?;
    if raw.is_empty() {
        return Ok(());
    }
    let trimmed = js_trim(&raw);
    if code_points(trimmed) > 200 {
        return Err("email: too long".to_string());
    }
    if is_valid_email(trimmed) {
        Ok(())
    } else {
        Err("email: invalid email".to_string())
    }
}

pub(crate) fn company_npwp(object: &Map<String, Value>) -> Result<(), String> {
    let raw = require_string(object, "npwp")?;
    if raw.is_empty() {
        return Ok(());
    }
    if code_points(&raw) > 30 {
        return Err("npwp: too long".to_string());
    }
    if !npwp_regex().is_match(&raw) {
        return Err("npwp: invalid format".to_string());
    }
    let digits = raw.chars().filter(char::is_ascii_digit).count();
    if digits == 15 || digits == 16 {
        Ok(())
    } else {
        Err("npwp: must have 15 or 16 digits".to_string())
    }
}

pub(crate) fn company_nitku(object: &Map<String, Value>) -> Result<(), String> {
    match object.get("nitku") {
        None => Ok(()),
        Some(Value::String(text)) if text.is_empty() || nitku_regex().is_match(text) => Ok(()),
        Some(Value::String(_)) => Err("nitku: must be 6 digits".to_string()),
        Some(_) => Err("nitku: not a string".to_string()),
    }
}

/// `company:update.taxId`: optional, trimmed, at most 40 printable characters.
pub(crate) fn company_tax_id(object: &Map<String, Value>) -> Result<(), String> {
    match object.get("taxId") {
        None => Ok(()),
        Some(Value::String(text)) => {
            let trimmed = js_trim(text);
            if code_points(trimmed) > 40 {
                return Err("taxId: too long".to_string());
            }
            if trimmed.chars().any(char::is_control) {
                return Err("taxId: must be printable".to_string());
            }
            Ok(())
        }
        Some(_) => Err("taxId: not a string".to_string()),
    }
}

/// The NPWP / NITKU format rules, applied only while the country is ID
/// (`validate` keeps both plain at the IPC boundary).
pub(crate) fn company_npwp_nitku(object: &Map<String, Value>) -> Result<(), String> {
    company_npwp(object)?;
    company_nitku(object)
}

pub(crate) fn company_logo(object: &Map<String, Value>) -> Result<(), String> {
    match object.get("logoDataUrl") {
        None | Some(Value::Null) => Ok(()),
        Some(Value::String(text)) => {
            if code_points(text) > 420_000 {
                return Err("logoDataUrl: too long".to_string());
            }
            if logo_regex().is_match(text) {
                Ok(())
            } else {
                Err("logoDataUrl: must be a base64 png/jpeg/webp data URL".to_string())
            }
        }
        Some(_) => Err("logoDataUrl: not a string".to_string()),
    }
}

pub(crate) fn is_valid_email(text: &str) -> bool {
    !text.starts_with('.') && !text.contains("..") && email_regex().is_match(text)
}

pub(crate) fn email_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(
            r"^([A-Za-z0-9_'+\-.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$",
        )
        .expect("valid email regex")
    })
}

pub(crate) fn npwp_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[0-9.\- ]+$").expect("valid npwp regex"))
}

pub(crate) fn nitku_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[0-9]{6}$").expect("valid nitku regex"))
}

pub(crate) fn logo_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$")
            .expect("valid logo regex")
    })
}

pub(crate) fn currency_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[A-Za-z]{3}$").expect("valid currency regex"))
}

pub(crate) fn rate_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[0-9]{1,12}(\.[0-9]{1,10})?$").expect("valid rate regex"))
}

pub(crate) fn date_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$").expect("valid date regex"))
}

pub(crate) fn validate_save_customer(object: &Map<String, Value>) -> Result<(), String> {
    optional_string(object, "id")?;
    optional_string(object, "code")?;
    require_name(object)?;
    contact_email(object)?;
    optional_string(object, "phone")?;
    optional_string(object, "address")?;
    optional_string_len(object, "defaultCurrency", 1, None)?;
    optional_string(object, "taxId")?;
    optional_nullable_integer_range(object, "paymentTermsDays", 0, 3650)?;
    optional_nullable_enum(object, "taxIdType", &BUYER_ID_TYPES)?;
    optional_nullable_string_max(object, "taxCountry", 3)?;
    optional_nullable_string_max(object, "nitku", 30)?;
    optional_nullable_enum(object, "ppnCollector", &PPN_COLLECTOR_KINDS)
}

pub(crate) fn validate_save_supplier(object: &Map<String, Value>) -> Result<(), String> {
    optional_string(object, "id")?;
    optional_string(object, "code")?;
    require_name(object)?;
    contact_email(object)?;
    optional_string(object, "phone")?;
    optional_string(object, "address")?;
    optional_string_len(object, "defaultCurrency", 1, None)?;
    optional_string(object, "taxId")?;
    optional_nullable_integer_range(object, "paymentTermsDays", 0, 3650)
}

pub(crate) fn country_code_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[A-Z]{2}$").expect("valid country regex"))
}

pub(crate) fn currency_code_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[A-Z]{3}$").expect("valid currency code regex"))
}

fn account_code_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^\d{3,6}$").expect("valid account code regex"))
}

fn tax_code_text_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[A-Z0-9_.-]{1,20}$").expect("valid tax code regex"))
}

fn scheme_item_code_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[A-Z0-9_]{1,20}$").expect("valid scheme code regex"))
}

/// The strict objects of the global-ready plan reject any unknown key.
pub(crate) fn reject_unknown_keys(
    object: &Map<String, Value>,
    allowed: &[&str],
) -> Result<(), String> {
    for key in object.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("{key}: unknown key"));
        }
    }
    Ok(())
}

fn require_bool(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::Bool(_)) => Ok(()),
        Some(_) => Err(format!("{key}: not a boolean")),
    }
}

fn require_nullable_id(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::Null) => Ok(()),
        Some(Value::String(text)) if !text.is_empty() => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: too short")),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

/// Length after JavaScript-style trimming (zod `.trim().min().max()`).
fn require_trimmed_string_len(
    object: &Map<String, Value>,
    key: &str,
    min: usize,
    max: Option<usize>,
) -> Result<(), String> {
    let text = require_string(object, key)?;
    let length = code_points(js_trim(&text));
    if length < min {
        return Err(format!("{key}: too short"));
    }
    if max.is_some_and(|max| length > max) {
        return Err(format!("{key}: too long"));
    }
    Ok(())
}

fn require_nullable_account_code(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::Null) => Ok(()),
        Some(Value::String(text)) if account_code_regex().is_match(text) => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: invalid format")),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

/// A non-negative decimal no greater than `max` (a tax rate is 0-100).
fn require_decimal_at_most(object: &Map<String, Value>, key: &str, max: u64) -> Result<(), String> {
    let text = require_string(object, key)?;
    if !decimal_regex().is_match(&text) {
        return Err(format!("{key}: invalid decimal"));
    }
    if text.starts_with('-') {
        return Err(format!("{key}: must not be negative"));
    }
    let (integer, fraction) = text.split_once('.').unwrap_or((text.as_str(), ""));
    let value: u64 = integer
        .parse()
        .map_err(|_| format!("{key}: invalid decimal"))?;
    if value > max || (value == max && fraction.bytes().any(|byte| byte != b'0')) {
        return Err(format!("{key}: must be at most {max}"));
    }
    Ok(())
}

fn require_nullable_decimal_at_most(
    object: &Map<String, Value>,
    key: &str,
    max: u64,
) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::Null) => Ok(()),
        Some(Value::String(_)) => require_decimal_at_most(object, key, max),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn require_nullable_non_negative_decimal(
    object: &Map<String, Value>,
    key: &str,
) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::Null) => Ok(()),
        Some(Value::String(_)) => require_non_negative_decimal(object, key),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

/// `payroll:setScheme` (design D7). Unknown keys inside the scheme are dropped
/// by the zod schema, so only the keys that are present are checked.
fn validate_payroll_scheme(object: &Map<String, Value>) -> Result<(), String> {
    reject_unknown_keys(object, &["scheme"])?;
    let scheme = match object.get("scheme") {
        None => return Err("scheme: required".to_string()),
        Some(Value::Object(scheme)) => scheme,
        Some(_) => return Err("scheme: not an object".to_string()),
    };
    for (index, item) in require_array(scheme, "items", 0, 30)?.iter().enumerate() {
        let Value::Object(item) = item else {
            return Err(format!("items.{index}: not an object"));
        };
        require_string_matches(item, "code", scheme_item_code_regex())?;
        require_string_len(item, "name", 1, Some(80))?;
        require_enum(item, "kind", &["earning", "deduction", "employer"])?;
        require_enum(item, "calc", &["percent", "fixed"])?;
        require_nullable_decimal_at_most(item, "rate", 100)?;
        require_nullable_non_negative_decimal(item, "amount")?;
        require_enum(item, "base", &["wage", "gross"])?;
        require_nullable_non_negative_decimal(item, "cap")?;
        require_bool(item, "preTax")?;
    }
    let income_tax = match scheme.get("incomeTax") {
        None => return Err("incomeTax: required".to_string()),
        Some(Value::Object(income_tax)) => income_tax,
        Some(_) => return Err("incomeTax: not an object".to_string()),
    };
    require_bool(income_tax, "annualize")?;
    for (index, bracket) in require_array(income_tax, "brackets", 0, 20)?
        .iter()
        .enumerate()
    {
        let Value::Object(bracket) = bracket else {
            return Err(format!("incomeTax.brackets.{index}: not an object"));
        };
        require_nullable_non_negative_decimal(bracket, "upTo")?;
        require_decimal_at_most(bracket, "rate", 100)?;
    }
    require_positive_decimal(scheme, "workDaysPerMonth")?;
    require_positive_decimal(scheme, "overtimeDivisor")?;
    require_non_negative_decimal(scheme, "overtimeMultiplier")?;
    require_non_negative_decimal(scheme, "restdayMultiplier")
}

/// Validate `payload` for `channel`. `Err` carries only `field: rule` text.
pub fn validate(channel: &str, payload: &Value) -> Result<(), String> {
    let Value::Object(object) = payload else {
        return Err("payload: not an object".to_string());
    };

    match channel {
        "app:healthcheck" => require_string_len(object, "requestId", 1, None),
        "auth:login" => {
            require_string_len(object, "username", 1, None)?;
            require_string_len(object, "password", 1, None)
        }
        "auth:validateSession" | "auth:logout" => require_string_len(object, "token", 1, None),
        "auth:lock" => optional_string_len(object, "token", 1, None),
        "auth:needsSetup"
        | "auth:getMode"
        | "auth:autoLogin"
        | "auth:getRecoveryStatus"
        | "users:list" => Ok(()),
        "auth:createRecoveryCode" => require_string_len(object, "password", 1, Some(256)),
        "auth:resetWithRecoveryCode" => {
            require_string_len(object, "username", 1, Some(64))?;
            require_string_len(object, "code", 1, Some(64))?;
            require_string_len(object, "newPassword", 1, Some(256))
        }
        "auth:createInitialAdmin" => {
            require_string_len(object, "username", 3, Some(64))?;
            require_string_len(object, "password", 8, Some(256))
        }
        "users:create" => {
            require_string_len(object, "username", 3, Some(64))?;
            optional_nullable_string_max(object, "displayName", 120)?;
            require_string_len(object, "password", 1, Some(256))?;
            role(object)
        }
        "users:update" => {
            require_string_len(object, "id", 1, None)?;
            optional_nullable_string_max(object, "displayName", 120)?;
            optional_role(object)?;
            optional_bool(object, "isActive")
        }
        "users:resetPassword" => {
            require_string_len(object, "id", 1, None)?;
            require_string_len(object, "newPassword", 1, Some(256))
        }
        "settings:get"
        | "company:get"
        | "sequences:list"
        | "fx:refresh"
        | "onboarding:getStatus"
        | "notifications:list" => Ok(()),
        "settings:set" => {
            require_string_len(object, "key", 1, Some(120))?;
            match object.get("value") {
                None => Err("value: required".to_string()),
                Some(Value::String(_) | Value::Null) => Ok(()),
                Some(_) => Err("value: not a string".to_string()),
            }
        }
        "company:update" => {
            company_name(object)?;
            require_string_len(object, "address", 0, Some(1000))?;
            require_string_len(object, "phone", 0, Some(60))?;
            company_email(object)?;
            // NPWP / NITKU are plain strings at the gate; their Indonesian
            // format rules run in the company handler while the country is ID.
            require_string_len(object, "npwp", 0, Some(30))?;
            optional_string_len(object, "nitku", 0, Some(30))?;
            company_tax_id(object)?;
            company_logo(object)
        }
        "sequences:peek" => require_enum(object, "type", &SEQUENCE_TYPES),
        "sequences:update" => {
            require_enum(object, "type", &SEQUENCE_TYPES)?;
            require_string_len(object, "pattern", 1, Some(60))?;
            require_integer_range(object, "nextNumber", 1, 1_000_000_000)?;
            require_enum(object, "resetPolicy", &RESET_POLICIES)
        }
        "fx:listRates" => optional_integer_range(object, "limit", 0, 500),
        "fx:quote" => require_string_matches(object, "currency", currency_regex()),
        "fx:setRate" => {
            require_string_matches(object, "base", currency_regex())?;
            require_string_matches(object, "quote", currency_regex())?;
            require_string_matches(object, "rate", rate_regex())?;
            optional_string_matches(object, "date", date_regex())
        }
        "region:get" | "taxes:presets" | "updates:getStatus" | "updates:install"
        | "payroll:getScheme" => reject_unknown_keys(object, &[]),
        "region:apply" => {
            reject_unknown_keys(
                object,
                &[
                    "country",
                    "baseCurrency",
                    "timezone",
                    "fiscalYearStartMonth",
                ],
            )?;
            require_string_matches(object, "country", country_code_regex())?;
            require_string_matches(object, "baseCurrency", currency_code_regex())?;
            require_string_len(object, "timezone", 1, Some(64))?;
            require_integer_range(object, "fiscalYearStartMonth", 1, 12)
        }
        "currencies:list" | "taxes:list" => {
            reject_unknown_keys(object, &["includeInactive"])?;
            optional_bool(object, "includeInactive")
        }
        "currencies:setActive" => {
            reject_unknown_keys(object, &["code", "isActive"])?;
            require_string_matches(object, "code", currency_code_regex())?;
            require_bool(object, "isActive")
        }
        "taxes:save" => {
            reject_unknown_keys(
                object,
                &[
                    "id",
                    "code",
                    "name",
                    "rate",
                    "kind",
                    "isWithholding",
                    "outputAccountCode",
                    "inputAccountCode",
                    "isActive",
                ],
            )?;
            optional_string_len(object, "id", 1, None)?;
            require_string_matches(object, "code", tax_code_text_regex())?;
            require_trimmed_string_len(object, "name", 1, Some(80))?;
            require_decimal_at_most(object, "rate", 100)?;
            require_enum(object, "kind", &["sales", "purchase", "both"])?;
            require_bool(object, "isWithholding")?;
            require_nullable_account_code(object, "outputAccountCode")?;
            require_nullable_account_code(object, "inputAccountCode")?;
            require_bool(object, "isActive")
        }
        "taxes:setDefaults" => {
            reject_unknown_keys(object, &["salesCodeId", "purchaseCodeId"])?;
            require_nullable_id(object, "salesCodeId")?;
            require_nullable_id(object, "purchaseCodeId")
        }
        "payroll:setScheme" => validate_payroll_scheme(object),
        "masters:listCustomers" | "masters:listSuppliers" => {
            optional_integer_range(object, "limit", 0, MAX_SAFE_INTEGER)?;
            optional_integer_range(object, "offset", 0, MAX_SAFE_INTEGER)?;
            optional_bool(object, "includeDeleted")
        }
        "masters:saveCustomer" => validate_save_customer(object),
        "masters:saveSupplier" => validate_save_supplier(object),
        "masters:softDeleteCustomer" | "masters:softDeleteSupplier" => {
            require_string_len(object, "id", 1, None)
        }
        "masters:getCustomerSummary" => require_string_len(object, "customerId", 1, None),
        "masters:getSupplierSummary" => require_string_len(object, "supplierId", 1, None),
        "search:global" => {
            require_string_len(object, "query", 0, Some(100))?;
            optional_integer_range(object, "limit", 1, 25)
        }
        "backup:createNow"
        | "backup:list"
        | "restore:listPending"
        | "restore:lastResult"
        | "offsite:getStatus"
        | "offsite:pickFolder"
        | "offsite:disable"
        | "offsite:copyNow"
        | "offsite:pickBackupFile" => Ok(()),
        "backup:prune" => optional_integer_range(object, "keep", 0, MAX_SAFE_INTEGER),
        "restore:request" => require_string_len(object, "snapshotName", 1, Some(160)),
        "offsite:configure" => {
            require_string_len(object, "folder", 1, Some(1024))?;
            optional_string_len(object, "password", 8, Some(200))
        }
        "offsite:restoreFromFile" => require_string_len(object, "password", 1, Some(200)),
        "accounting:listAccounts" => {
            optional_bool(object, "includeInactive")?;
            optional_integer_range(object, "limit", 0, MAX_SAFE_INTEGER)?;
            optional_integer_range(object, "offset", 0, MAX_SAFE_INTEGER)
        }
        "accounting:createAccount" => {
            require_string_len(object, "code", 1, None)?;
            require_string_len(object, "name", 1, None)?;
            require_string_len(object, "type", 1, None)?;
            optional_string_len(object, "parentId", 1, None)
        }
        "accounting:updateAccount" => {
            require_string_len(object, "id", 1, None)?;
            optional_string_len(object, "name", 1, None)?;
            optional_string_len(object, "type", 1, None)?;
            optional_nullable_string_len(object, "parentId", 1, None)
        }
        "accounting:deactivateAccount" | "accounting:getJournalEntry" => {
            require_string_len(object, "id", 1, None)
        }
        "accounting:postJournalEntry" => {
            require_integer_range(object, "tsUtc", 0, MAX_SAFE_INTEGER)?;
            require_string_len(object, "memo", 1, None)?;
            optional_string_len(object, "refType", 1, None)?;
            optional_string_len(object, "refId", 1, None)?;
            validate_journal_lines(object)
        }
        "accounting:updateJournalEntry" => {
            require_string_len(object, "id", 1, None)?;
            require_string_len(object, "memo", 1, None)?;
            optional_integer_range(object, "tsUtc", 0, MAX_SAFE_INTEGER)?;
            validate_journal_lines(object)
        }
        "accounting:listJournalEntries" => {
            optional_integer_range(object, "limit", 0, MAX_SAFE_INTEGER)?;
            optional_integer_range(object, "offset", 0, MAX_SAFE_INTEGER)?;
            optional_string_len(object, "accountId", 1, None)?;
            validate_document(object)
        }
        "accounting:getAccountBalance" => {
            require_string_len(object, "accountId", 1, None)?;
            require_integer_range(object, "asOf", 0, MAX_SAFE_INTEGER)
        }
        "accounting:getARAgings" | "accounting:getAPAgings" => {
            require_integer_range(object, "asOf", 0, MAX_SAFE_INTEGER)
        }
        "accounting:getTrialBalance" => optional_integer_range(object, "asOf", 0, MAX_SAFE_INTEGER),
        "accounting:closePeriod" => validate_closed_through(object),
        "accounting:getClosedPeriod" => Ok(()),
        "cashAccounts:list" => optional_bool(object, "includeInactive"),
        "cashAccounts:create" => {
            require_string_len(object, "name", 1, Some(120))?;
            require_enum(object, "kind", &["cash", "bank"])?;
            optional_nullable_string_max(object, "bankName", 120)?;
            optional_nullable_string_max(object, "accountNumber", 60)
        }
        "cashAccounts:update" => {
            require_string_len(object, "accountId", 1, None)?;
            optional_string_len(object, "name", 1, Some(120))?;
            optional_nullable_string_max(object, "bankName", 120)?;
            optional_nullable_string_max(object, "accountNumber", 60)?;
            optional_bool(object, "isActive")
        }
        "bank:importStatement" => {
            require_string_len(object, "accountId", 1, None)?;
            validate_bank_rows(object)
        }
        "bank:listStatement" | "bank:listBookLines" => {
            require_string_len(object, "accountId", 1, None)?;
            optional_integer_range(object, "from", 0, MAX_SAFE_INTEGER)?;
            optional_integer_range(object, "to", 0, MAX_SAFE_INTEGER)
        }
        "bank:autoMatch" => require_string_len(object, "accountId", 1, None),
        "bank:match" => {
            require_string_len(object, "statementLineId", 1, None)?;
            require_string_len(object, "journalLineId", 1, None)
        }
        "bank:unmatch" | "bank:deleteStatementLine" => {
            require_string_len(object, "statementLineId", 1, None)
        }
        "bank:recordFromStatement" => {
            require_string_len(object, "statementLineId", 1, None)?;
            require_string_len(object, "counterAccountId", 1, None)?;
            optional_string_len(object, "memo", 0, Some(300))
        }
        "bank:summary" => {
            require_string_len(object, "accountId", 1, None)?;
            require_integer_range(object, "asOf", 0, MAX_SAFE_INTEGER)
        }
        "support:generateBundle" => Ok(()),
        "app:setUiLocale" => require_enum(object, "locale", &crate::ui_locale::UI_LOCALES),
        // The remaining channels are validated by the module that owns them.
        _ => crate::validation::validate(channel, object),
    }
}
