//! Request validation for `hr:*`, `attendance:*` and `leave:*`.
//!
//! Mirrors the zod schemas in `src/shared/ipc-modules/hr.ts`.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use super::crm::{date_regex, optional_enum, optional_id, require_id};
use crate::validate::{
    optional_bool, optional_integer_range, optional_nullable_integer_range,
    optional_nullable_string_len, optional_nullable_string_max, require_array, require_enum,
    require_integer_range, require_non_negative_decimal, require_positive_decimal,
    require_string_len, require_string_matches,
};

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const MAX_PUNCH_ROWS: usize = 20_000;
const LEAVE_STATUSES: [&str; 4] = ["submitted", "approved", "rejected", "cancelled"];
const DECISIONS: [&str; 2] = ["approve", "reject"];

fn period_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[0-9]{4}-(0[1-9]|1[0-2])$").expect("valid period regex"))
}

/// `.nullable()` without `.optional()`: the key must be there.
fn require_key(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    if object.contains_key(key) {
        Ok(())
    } else {
        Err(format!("{key}: required"))
    }
}

fn require_bool(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    require_key(object, key).and_then(|()| optional_bool(object, key))
}

/// Days that must be given but may be null.
fn require_nullable_days(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        Some(Value::Null) => Ok(()),
        _ => require_non_negative_decimal(object, key),
    }
}

fn save_types(object: &Map<String, Value>) -> Result<(), String> {
    for (index, item) in require_array(object, "types", 1, 20)?.iter().enumerate() {
        let item = item
            .as_object()
            .ok_or_else(|| format!("types[{index}]: not an object"))?;
        optional_id(item, "id")
            .and_then(|()| optional_nullable_string_max(item, "name", 60))
            .and_then(|()| require_bool(item, "isPaid"))
            .and_then(|()| require_bool(item, "trackBalance"))
            .and_then(|()| require_nullable_days(item, "daysPerYear"))
            .and_then(|()| require_bool(item, "isActive"))
            .map_err(|error| format!("types[{index}].{error}"))?;
    }
    Ok(())
}

pub(super) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "hr:setEmployeeUser" => {
            require_id(object, "employeeId")?;
            require_key(object, "userId")?;
            optional_nullable_string_len(object, "userId", 1, Some(64))
        }
        "attendance:clockIn" => optional_nullable_string_max(object, "note", 200),
        "attendance:list" | "attendance:monthlyReport" => {
            require_string_matches(object, "period", period_regex())?;
            optional_id(object, "employeeId")
        }
        "attendance:save" => {
            require_id(object, "employeeId")?;
            require_string_matches(object, "workDate", date_regex())?;
            require_integer_range(object, "clockInUtc", 0, MAX_SAFE_INTEGER)?;
            require_key(object, "clockOutUtc")?;
            optional_nullable_integer_range(object, "clockOutUtc", 0, MAX_SAFE_INTEGER)?;
            optional_nullable_string_max(object, "note", 200)
        }
        "attendance:delete" => require_id(object, "id"),
        "attendance:importPunches" => {
            let rows = require_array(object, "rows", 1, MAX_PUNCH_ROWS)?;
            for (index, row) in rows.iter().enumerate() {
                let row = row
                    .as_object()
                    .ok_or_else(|| format!("rows[{index}]: not an object"))?;
                require_string_len(row, "employeeCode", 1, Some(40))
                    .and_then(|()| require_string_len(row, "date", 0, Some(10)))
                    .and_then(|()| require_string_len(row, "time", 0, Some(8)))
                    .map_err(|error| format!("rows[{index}].{error}"))?;
            }
            Ok(())
        }
        "hr:setConfig" => require_bool(object, "unpaidLeavePayroll"),
        "leave:listTypes" => optional_bool(object, "includeInactive"),
        "leave:saveTypes" => save_types(object),
        "leave:getBalances" => {
            optional_id(object, "employeeId")?;
            require_integer_range(object, "year", 2000, 2100)
        }
        "leave:setEntitlement" => {
            require_id(object, "employeeId")?;
            require_id(object, "leaveTypeId")?;
            require_integer_range(object, "year", 2000, 2100)?;
            require_nullable_days(object, "days")
        }
        "leave:listRequests" => {
            optional_id(object, "employeeId")?;
            optional_enum(object, "status", &LEAVE_STATUSES)?;
            optional_integer_range(object, "year", 2000, 2100)
        }
        "leave:createRequest" => {
            optional_id(object, "employeeId")?;
            require_id(object, "leaveTypeId")?;
            require_string_matches(object, "startDate", date_regex())?;
            require_string_matches(object, "endDate", date_regex())?;
            require_positive_decimal(object, "days")?;
            optional_nullable_string_max(object, "reason", 500)
        }
        "leave:cancelRequest" => require_id(object, "id"),
        "leave:decideRequest" => {
            require_id(object, "id")?;
            require_enum(object, "decision", &DECISIONS)?;
            optional_nullable_string_max(object, "note", 500)
        }
        _ => Ok(()),
    }
}
