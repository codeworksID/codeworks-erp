//! Request validation for `expenses:*`.
//!
//! Mirrors the zod schemas in `src/shared/ipc-modules/expenses.ts`.

use serde_json::{Map, Value};

use super::assets::account_code_regex;
use super::crm::{
    date_regex, optional_enum, optional_id, optional_nullable_id, require_id, require_trimmed,
};
use crate::validate::{
    optional_bool, optional_integer_range, optional_nullable_string_max, optional_string_len,
    require_array, require_enum, require_integer_range, require_positive_decimal,
    require_string_matches,
};

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const CLAIM_STATUSES: [&str; 7] = [
    "draft",
    "submitted",
    "approved",
    "rejected",
    "paid",
    "cancelled",
    "void",
];
const ADVANCE_STATUSES: [&str; 3] = ["open", "closed", "void"];
const DECISIONS: [&str; 2] = ["approve", "reject"];

type Object = Map<String, Value>;

fn require_epoch(object: &Object, key: &str) -> Result<(), String> {
    require_integer_range(object, key, 0, MAX_SAFE_INTEGER)
}

fn save_claim(object: &Object) -> Result<(), String> {
    optional_id(object, "id")?;
    optional_id(object, "employeeId")?;
    require_trimmed(object, "title", 200)?;
    optional_nullable_string_max(object, "note", 1000)?;
    optional_nullable_id(object, "advanceId")?;
    for (index, line) in require_array(object, "lines", 1, 50)?.iter().enumerate() {
        let line = line
            .as_object()
            .ok_or_else(|| format!("lines[{index}]: not an object"))?;
        require_string_matches(line, "expenseDate", date_regex())
            .and_then(|()| require_id(line, "categoryId"))
            .and_then(|()| optional_string_len(line, "description", 0, Some(200)))
            .and_then(|()| require_positive_decimal(line, "amount"))
            .and_then(|()| optional_nullable_id(line, "taxCodeId"))
            .map_err(|error| format!("lines[{index}].{error}"))?;
    }
    Ok(())
}

pub(super) fn validate(channel: &str, object: &Object) -> Result<(), String> {
    match channel {
        "expenses:listCategories" => optional_bool(object, "includeInactive"),
        "expenses:saveCategory" => {
            optional_id(object, "id")?;
            require_trimmed(object, "name", 80)?;
            require_string_matches(object, "accountCode", account_code_regex())?;
            optional_bool(object, "isActive")
        }
        "expenses:listClaims" => {
            optional_id(object, "employeeId")?;
            optional_enum(object, "status", &CLAIM_STATUSES)
        }
        "expenses:saveClaim" => save_claim(object),
        "expenses:decideClaim" => {
            require_id(object, "id")?;
            require_enum(object, "decision", &DECISIONS)?;
            optional_nullable_string_max(object, "note", 500)?;
            optional_integer_range(object, "approvedAtUtc", 0, MAX_SAFE_INTEGER)
        }
        "expenses:payClaim" => {
            require_id(object, "id")?;
            require_string_matches(object, "cashAccountCode", account_code_regex())?;
            require_epoch(object, "paidAtUtc")
        }
        "expenses:listAdvances" => {
            optional_id(object, "employeeId")?;
            optional_enum(object, "status", &ADVANCE_STATUSES)
        }
        "expenses:issueAdvance" => {
            require_id(object, "employeeId")?;
            require_positive_decimal(object, "amount")?;
            require_string_matches(object, "cashAccountCode", account_code_regex())?;
            require_epoch(object, "issuedAtUtc")?;
            optional_nullable_string_max(object, "note", 200)
        }
        "expenses:returnAdvance" => {
            require_id(object, "advanceId")?;
            require_positive_decimal(object, "amount")?;
            require_string_matches(object, "cashAccountCode", account_code_regex())?;
            require_epoch(object, "returnedAtUtc")
        }
        _ => require_id(object, "id"),
    }
}
