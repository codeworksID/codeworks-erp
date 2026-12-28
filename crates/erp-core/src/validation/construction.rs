//! Request validation for the `construction:*` channels.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::validate::{
    optional_bool, optional_integer_range, optional_nullable_string_max, optional_string,
    optional_string_matches, require_enum, require_integer_range, require_string_len,
    require_string_matches,
};

const CATEGORIES: [&str; 5] = ["material", "labour", "subcontract", "equipment", "overhead"];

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

fn optional_decimal(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    optional_string_matches(object, key, decimal_regex())
}

fn epoch(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    require_integer_range(object, key, 0, i64::MAX)
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "construction:get" => id(object, "projectId"),
        "construction:saveBudgetLine" => {
            id(object, "projectId")?;
            optional_string(object, "id")?;
            require_enum(object, "category", &CATEGORIES)?;
            require_string_len(object, "description", 1, Some(200))?;
            decimal(object, "qty")?;
            optional_nullable_string_max(object, "unit", 20)?;
            decimal(object, "unitCost")
        }
        "construction:deleteBudgetLine" => {
            id(object, "projectId")?;
            id(object, "id")
        }
        "construction:addChangeOrder" => {
            id(object, "projectId")?;
            epoch(object, "date")?;
            require_string_len(object, "description", 1, Some(300))?;
            decimal(object, "amount")?;
            optional_decimal(object, "budgetAmount")?;
            optional_bool(object, "deduct")
        }
        "construction:deleteChangeOrder" => {
            id(object, "projectId")?;
            id(object, "id")
        }
        "construction:billDownPayment" => {
            id(object, "projectId")?;
            optional_integer_range(object, "issuedAtUtc", 0, i64::MAX)
        }
        _ => Ok(()),
    }
}
