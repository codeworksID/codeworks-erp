//! Request validation for the `reports:*` channels.
//!
//! Mirrors `src/shared/ipc.ts`: an epoch is a non-negative safe integer, a
//! range requires `from <= to`, and the PDF filename is a safe basename
//! (letters, digits, dot, dash, underscore).

use serde_json::{Map, Value};

use crate::validate::{json_integer, require_integer_range, require_string_len};

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const MAX_HTML: usize = 2_000_000;

fn epoch(object: &Map<String, Value>, key: &str) -> Result<i64, String> {
    require_integer_range(object, key, 0, MAX_SAFE_INTEGER)?;
    object
        .get(key)
        .and_then(json_integer)
        .ok_or_else(|| format!("{key}: not an integer"))
}

fn optional_epoch(object: &Map<String, Value>, key: &str) -> Result<Option<i64>, String> {
    match object.get(key) {
        None => Ok(None),
        Some(Value::Number(_)) => epoch(object, key).map(Some),
        Some(_) => Err(format!("{key}: not an integer")),
    }
}

fn range(object: &Map<String, Value>) -> Result<(), String> {
    let from = epoch(object, "from")?;
    let to = epoch(object, "to")?;
    if from > to {
        return Err("to: from must be on or before to".to_string());
    }
    Ok(())
}

fn granularity(object: &Map<String, Value>) -> Result<(), String> {
    match object.get("granularity").and_then(Value::as_str) {
        Some("day") | Some("week") | Some("month") => Ok(()),
        _ => Err("granularity: not a valid option".to_string()),
    }
}

fn safe_filename(name: &str) -> bool {
    !name.is_empty()
        && name
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "reports:profitLoss" => {
            range(object)?;
            let compare_from = optional_epoch(object, "compareFrom")?;
            let compare_to = optional_epoch(object, "compareTo")?;
            if compare_from.is_some() != compare_to.is_some() {
                return Err("compareTo: compareFrom and compareTo go together".to_string());
            }
            Ok(())
        }
        "reports:balanceSheet" | "reports:agingByParty" => {
            epoch(object, "asOf")?;
            if channel == "reports:agingByParty" {
                match object.get("kind").and_then(Value::as_str) {
                    Some("ar") | Some("ap") => {}
                    _ => return Err("kind: not a valid option".to_string()),
                }
            }
            Ok(())
        }
        "reports:cashFlow"
        | "reports:dashboardSummary"
        | "reports:salesByCustomer"
        | "reports:purchasesBySupplier"
        | "reports:salesByItem"
        | "reports:ppnSummary"
        | "reports:exportEfaktur" => range(object),
        "reports:generalLedger" => {
            require_string_len(object, "accountId", 1, None)?;
            range(object)
        }
        "reports:salesByPeriod" => {
            range(object)?;
            granularity(object)
        }
        "reports:toPdf" => {
            require_string_len(object, "html", 1, Some(MAX_HTML))?;
            require_string_len(object, "filename", 1, Some(120))?;
            let filename = object
                .get("filename")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if !safe_filename(filename) {
                return Err(
                    "filename: filename must be a safe basename (letters, digits, dot, dash, underscore)"
                        .to_string(),
                );
            }
            Ok(())
        }
        "reports:print" => {
            require_string_len(object, "html", 1, Some(MAX_HTML))?;
            crate::validate::optional_string_len(object, "title", 0, Some(200))
        }
        _ => Ok(()),
    }
}
