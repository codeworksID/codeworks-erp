//! Request validation for the `projects:*` channels.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::validate::{
    optional_bool, optional_integer_range, optional_nullable_enum, optional_nullable_integer_range,
    optional_nullable_string_max, optional_string, optional_string_len, optional_string_matches,
    require_enum, require_integer_range, require_string_len, require_string_matches,
};

const KINDS: [&str; 2] = ["services", "construction"];
const BILLING_TYPES: [&str; 3] = ["fixed", "time", "retainer"];
const STATUSES: [&str; 3] = ["active", "completed", "cancelled"];
const TASK_STATUSES: [&str; 3] = ["todo", "doing", "done"];
const CATEGORIES: [&str; 5] = ["material", "labour", "subcontract", "equipment", "overhead"];
const DOC_TYPES: [&str; 2] = ["sales_invoice", "vendor_bill"];
fn decimal_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^\d+(\.\d+)?$").expect("decimal regex"))
}

fn cash_code_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^\d{3,6}$").expect("cash code regex"))
}

fn id(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    require_string_len(object, key, 1, None)
}

fn decimal(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    require_string_matches(object, key, decimal_regex())
}

fn optional_decimal(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    optional_string_matches(object, key, decimal_regex())
}

/// `taxRateDecimal`: optional decimal percentage 0..100.
fn optional_tax_rate(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(Value::String(text)) if decimal_regex().is_match(text) => {
            let value: f64 = text.parse().map_err(|_| "invalid taxRate".to_string())?;
            if value > 100.0 {
                return Err("taxRate: must be at most 100".to_string());
            }
            Ok(())
        }
        Some(_) => Err("taxRate: invalid".to_string()),
    }
}

fn epoch(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    require_integer_range(object, key, 0, i64::MAX)
}

fn optional_enum(object: &Map<String, Value>, key: &str, values: &[&str]) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(Value::String(text)) if values.contains(&text.as_str()) => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: unknown value")),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn fields(object: &Map<String, Value>, all_optional: bool) -> Result<(), String> {
    if all_optional {
        optional_string_len(object, "name", 1, Some(160))?;
        optional_decimal(object, "contractValue")?;
    } else {
        require_string_len(object, "name", 1, Some(160))?;
        decimal(object, "contractValue")?;
    }
    optional_decimal(object, "retentionPct")?;
    optional_tax_rate(object, "taxRate")?;
    optional_enum(object, "billingType", &BILLING_TYPES)?;
    optional_decimal(object, "retainerAmount")?;
    optional_decimal(object, "downPaymentPct")?;
    optional_decimal(object, "withholdingRate")?;
    optional_nullable_integer_range(object, "startDate", 0, i64::MAX)?;
    optional_nullable_integer_range(object, "endDate", 0, i64::MAX)?;
    optional_nullable_string_max(object, "notes", 500)
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "projects:list" => optional_enum(object, "kind", &KINDS),
        "projects:get" => id(object, "id"),
        "projects:create" => {
            fields(object, false)?;
            require_enum(object, "kind", &KINDS)?;
            id(object, "customerId")
        }
        "projects:update" => {
            id(object, "id")?;
            fields(object, true)?;
            optional_enum(object, "status", &STATUSES)
        }
        "projects:linkDocument" => {
            id(object, "projectId")?;
            require_enum(object, "docType", &DOC_TYPES)?;
            id(object, "docId")?;
            optional_nullable_enum(object, "category", &CATEGORIES)
        }
        "projects:unlinkDocument" => {
            id(object, "projectId")?;
            require_enum(object, "docType", &DOC_TYPES)?;
            id(object, "docId")
        }
        "projects:billProgress" => {
            id(object, "projectId")?;
            require_string_len(object, "description", 0, Some(200))?;
            optional_decimal(object, "percent")?;
            optional_decimal(object, "amount")?;
            optional_integer_range(object, "issuedAtUtc", 0, i64::MAX)
        }
        "projects:releaseRetention" => {
            id(object, "projectId")?;
            optional_string_len(object, "description", 0, Some(200))?;
            optional_integer_range(object, "issuedAtUtc", 0, i64::MAX)
        }
        "projects:saveTask" => {
            id(object, "projectId")?;
            optional_string(object, "id")?;
            require_string_len(object, "title", 1, Some(200))?;
            optional_nullable_integer_range(object, "dueDate", 0, i64::MAX)?;
            optional_enum(object, "status", &TASK_STATUSES)?;
            optional_bool(object, "isMilestone")?;
            optional_decimal(object, "amount")
        }
        "projects:deleteTask" => {
            id(object, "projectId")?;
            id(object, "id")
        }
        "projects:billMilestone" => {
            id(object, "projectId")?;
            id(object, "taskId")?;
            optional_integer_range(object, "issuedAtUtc", 0, i64::MAX)
        }
        "projects:addExpense" => {
            id(object, "projectId")?;
            epoch(object, "date")?;
            require_string_len(object, "description", 1, Some(200))?;
            decimal(object, "amount")?;
            require_enum(object, "category", &CATEGORIES)?;
            require_string_matches(object, "cashAccountCode", cash_code_regex())?;
            optional_string_matches(object, "accountCode", cash_code_regex())?;
            optional_bool(object, "rebillable")
        }
        "projects:issueMaterial" => {
            id(object, "projectId")?;
            epoch(object, "date")?;
            id(object, "itemId")?;
            decimal(object, "qty")?;
            optional_string_len(object, "description", 0, Some(200))?;
            optional_enum(object, "category", &CATEGORIES)?;
            super::stock::optional_lots(object, "lots")
        }
        "projects:voidCost" => {
            id(object, "projectId")?;
            id(object, "id")
        }
        "projects:recordWithholding" => {
            id(object, "projectId")?;
            id(object, "invoiceId")?;
            optional_decimal(object, "amount")?;
            optional_string_len(object, "reference", 0, Some(100))?;
            optional_integer_range(object, "paidAtUtc", 0, i64::MAX)?;
            optional_string_len(object, "taxCodeId", 1, None)
        }
        _ => Ok(()),
    }
}
