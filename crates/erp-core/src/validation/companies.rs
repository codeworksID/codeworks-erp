//! Request validation for `companies:*`.
//!
//! Mirrors the zod schemas in `src/shared/ipc-modules/companies.ts`.

use serde_json::{Map, Value};

use crate::jsfmt::js_trim;
use crate::validate::{
    country_code_regex, currency_code_regex, reject_unknown_keys, require_integer_range,
    require_string, require_string_len, require_string_matches, MAX_SAFE_INTEGER,
};

type Object = Map<String, Value>;

fn require_name(object: &Object) -> Result<(), String> {
    require_string_len(object, "name", 0, Some(120))?;
    if js_trim(&require_string(object, "name")?).is_empty() {
        return Err("name: required".to_string());
    }
    Ok(())
}

pub(super) fn validate(channel: &str, object: &Object) -> Result<(), String> {
    match channel {
        "companies:list" => reject_unknown_keys(object, &[]),
        "companies:switch" => {
            reject_unknown_keys(object, &["companyId"])?;
            require_integer_range(object, "companyId", 1, MAX_SAFE_INTEGER)
        }
        "companies:create" => {
            reject_unknown_keys(
                object,
                &[
                    "name",
                    "country",
                    "baseCurrency",
                    "timezone",
                    "fiscalYearStartMonth",
                ],
            )?;
            require_name(object)?;
            require_string_matches(object, "country", country_code_regex())?;
            require_string_matches(object, "baseCurrency", currency_code_regex())?;
            require_string_len(object, "timezone", 1, Some(64))?;
            require_integer_range(object, "fiscalYearStartMonth", 1, 12)
        }
        "companies:rename" => {
            reject_unknown_keys(object, &["name"])?;
            require_name(object)
        }
        "companies:removeMember" => {
            reject_unknown_keys(object, &["userId"])?;
            require_string_len(object, "userId", 1, Some(100))
        }
        _ => Ok(()),
    }
}
