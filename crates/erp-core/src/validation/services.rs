//! Request validation for the `services:*` channels.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::validate::{
    optional_bool, optional_integer_range, optional_nullable_string_max, optional_string,
    require_integer_range, require_string_len, require_string_matches,
};

fn decimal_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^\d+(\.\d+)?$").expect("decimal regex"))
}

fn id(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    require_string_len(object, key, 1, None)
}

fn decimal(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    require_string_matches(object, key, decimal_regex())
}

fn epoch(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    require_integer_range(object, key, 0, i64::MAX)
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "services:get" => id(object, "projectId"),
        "services:saveMember" => {
            id(object, "projectId")?;
            optional_string(object, "id")?;
            require_string_len(object, "name", 1, Some(120))?;
            optional_nullable_string_max(object, "role", 80)?;
            decimal(object, "billRate")?;
            decimal(object, "costRate")?;
            optional_bool(object, "isActive")
        }
        "services:logTime" => {
            id(object, "projectId")?;
            id(object, "memberId")?;
            epoch(object, "date")?;
            decimal(object, "hours")?;
            optional_nullable_string_max(object, "description", 300)?;
            optional_bool(object, "billable")
        }
        "services:deleteTime" => {
            id(object, "projectId")?;
            id(object, "id")
        }
        "services:billTime" => {
            id(object, "projectId")?;
            optional_bool(object, "includeExpenses")?;
            optional_integer_range(object, "issuedAtUtc", 0, i64::MAX)
        }
        "services:billRetainer" => {
            id(object, "projectId")?;
            optional_nullable_string_max(object, "description", 200)?;
            optional_integer_range(object, "issuedAtUtc", 0, i64::MAX)
        }
        _ => Ok(()),
    }
}
