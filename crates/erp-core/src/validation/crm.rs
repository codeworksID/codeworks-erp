//! Request validation for `crm:*`.
//!
//! Mirrors the zod schemas in `src/shared/ipc-modules/crm.ts`.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::jsfmt::js_trim;
use crate::validate::{
    code_points, optional_bool, optional_integer_range, optional_nullable_integer_range,
    optional_nullable_string_len, optional_nullable_string_max, optional_string_len, require_array,
    require_enum, require_integer_range, require_non_negative_decimal, require_positive_decimal,
    require_string, require_string_len,
};

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const LEAD_STATUSES: [&str; 5] = ["new", "contacted", "qualified", "disqualified", "converted"];
const SETTABLE_LEAD_STATUSES: [&str; 4] = ["new", "contacted", "qualified", "disqualified"];
const DEAL_STATUSES: [&str; 3] = ["open", "won", "lost"];
const ACTIVITY_KINDS: [&str; 3] = ["call", "meeting", "task"];

type Object = Map<String, Value>;

fn email_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^[^\s@\x{feff}]+@[^\s@\x{feff}]+\.[^\s@\x{feff}]+$")
            .expect("valid email regex")
    })
}

pub(super) fn date_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$")
            .expect("valid date regex")
    })
}

pub(super) fn require_id(object: &Object, key: &str) -> Result<(), String> {
    require_string_len(object, key, 1, Some(64))
}

pub(super) fn optional_id(object: &Object, key: &str) -> Result<(), String> {
    optional_string_len(object, key, 1, Some(64))
}

pub(super) fn optional_nullable_id(object: &Object, key: &str) -> Result<(), String> {
    optional_nullable_string_len(object, key, 1, Some(64))
}

/// `z.string().trim().min(1).max(max)`: the length counts after trimming.
pub(super) fn require_trimmed(object: &Object, key: &str, max: usize) -> Result<(), String> {
    let length = code_points(js_trim(&require_string(object, key)?));
    if length == 0 {
        return Err(format!("{key}: too short"));
    }
    if length > max {
        return Err(format!("{key}: too long"));
    }
    Ok(())
}

pub(super) fn optional_enum(object: &Object, key: &str, values: &[&str]) -> Result<(), String> {
    if object.contains_key(key) {
        require_enum(object, key, values)
    } else {
        Ok(())
    }
}

fn optional_nullable_matches(object: &Object, key: &str, pattern: &Regex) -> Result<(), String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(()),
        Some(Value::String(text)) if pattern.is_match(text) => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: invalid format")),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn save_stages(object: &Object) -> Result<(), String> {
    for (index, stage) in require_array(object, "stages", 1, 20)?.iter().enumerate() {
        let stage = stage
            .as_object()
            .ok_or_else(|| format!("stages[{index}]: not an object"))?;
        optional_id(stage, "id")?;
        optional_nullable_string_max(stage, "name", 60)?;
        if !matches!(stage.get("isActive"), Some(Value::Bool(_))) {
            return Err(format!("stages[{index}].isActive: not a boolean"));
        }
    }
    Ok(())
}

fn save_lead(object: &Object) -> Result<(), String> {
    optional_id(object, "id")?;
    require_trimmed(object, "contactName", 200)?;
    optional_nullable_string_max(object, "company", 200)?;
    optional_nullable_string_max(object, "email", 200)?;
    optional_nullable_matches(object, "email", email_regex())?;
    optional_nullable_string_max(object, "phone", 50)?;
    optional_nullable_string_max(object, "source", 100)?;
    optional_enum(object, "status", &SETTABLE_LEAD_STATUSES)?;
    optional_nullable_id(object, "customerId")?;
    optional_id(object, "ownerUserId")?;
    optional_nullable_string_max(object, "note", 2000)
}

fn save_deal(object: &Object) -> Result<(), String> {
    optional_id(object, "id")?;
    require_trimmed(object, "title", 200)?;
    optional_nullable_id(object, "leadId")?;
    optional_nullable_id(object, "customerId")?;
    optional_id(object, "stageId")?;
    if object.contains_key("expectedValue") {
        require_non_negative_decimal(object, "expectedValue")?;
    }
    optional_nullable_matches(object, "expectedCloseDate", date_regex())?;
    optional_integer_range(object, "probability", 0, 100)?;
    optional_id(object, "ownerUserId")?;
    optional_nullable_string_max(object, "note", 2000)?;
    if !object.contains_key("lines") {
        return Ok(());
    }
    for (index, line) in require_array(object, "lines", 0, 100)?.iter().enumerate() {
        let line = line
            .as_object()
            .ok_or_else(|| format!("lines[{index}]: not an object"))?;
        require_id(line, "itemId")?;
        require_positive_decimal(line, "qty")?;
        require_non_negative_decimal(line, "unitPrice")?;
        if line.contains_key("taxRate") {
            require_non_negative_decimal(line, "taxRate")?;
        }
    }
    Ok(())
}

fn save_activity(object: &Object) -> Result<(), String> {
    optional_id(object, "id")?;
    require_enum(object, "kind", &ACTIVITY_KINDS)?;
    require_trimmed(object, "subject", 200)?;
    optional_nullable_string_max(object, "note", 2000)?;
    require_integer_range(object, "dueAtUtc", 0, MAX_SAFE_INTEGER)?;
    optional_nullable_integer_range(object, "remindAtUtc", 0, MAX_SAFE_INTEGER)?;
    optional_nullable_id(object, "leadId")?;
    optional_nullable_id(object, "dealId")?;
    optional_id(object, "assignedUserId")
}

pub(super) fn validate(channel: &str, object: &Object) -> Result<(), String> {
    match channel {
        "crm:listStages" => optional_bool(object, "includeInactive"),
        "crm:saveStages" => save_stages(object),
        "crm:listLeads" => {
            optional_enum(object, "status", &LEAD_STATUSES)?;
            optional_id(object, "ownerUserId")?;
            optional_string_len(object, "search", 0, Some(100))
        }
        "crm:saveLead" => save_lead(object),
        "crm:listDeals" => {
            optional_enum(object, "status", &DEAL_STATUSES)?;
            optional_id(object, "stageId")?;
            optional_id(object, "ownerUserId")?;
            optional_id(object, "leadId")
        }
        "crm:saveDeal" => save_deal(object),
        "crm:moveDeal" => {
            require_id(object, "id")?;
            require_id(object, "stageId")
        }
        "crm:winDeal" => {
            require_id(object, "id")?;
            optional_bool(object, "createQuote")
        }
        "crm:loseDeal" => {
            require_id(object, "id")?;
            require_trimmed(object, "reason", 300)
        }
        "crm:listActivities" => {
            optional_id(object, "leadId")?;
            optional_id(object, "dealId")?;
            optional_id(object, "assignedUserId")?;
            optional_bool(object, "open")
        }
        "crm:saveActivity" => save_activity(object),
        "crm:completeActivity" => {
            require_id(object, "id")?;
            match object.get("done") {
                Some(Value::Bool(_)) => Ok(()),
                _ => Err("done: not a boolean".to_string()),
            }
        }
        "crm:deleteLead" | "crm:getDeal" | "crm:deleteDeal" | "crm:deleteActivity" => {
            require_id(object, "id")
        }
        _ => Ok(()),
    }
}
