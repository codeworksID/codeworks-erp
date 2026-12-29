//! Request validation for the `purchasing:*` channels.
//!
//! Mirrors the zod schemas in `src/shared/ipc.ts`; only accept/reject matters
//! (the dispatch reports `IPC_VALIDATION_FAILED` without the detail).

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::validate::{
    optional_bool, optional_integer_range, optional_string_len, require_array, require_enum,
    require_string_len,
};

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const PO_STATUSES: [&str; 5] = ["draft", "sent", "confirmed", "billed", "cancelled"];
const NOTE_STATUSES: [&str; 3] = ["draft", "posted", "void"];

fn decimal() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^-?[0-9]{1,15}(\.[0-9]{1,10})?$").expect("decimal regex"))
}

fn cash_code() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^\d{3,6}$").expect("cash code regex"))
}

fn is_zero(text: &str) -> bool {
    text.trim_start_matches('-')
        .chars()
        .all(|character| character == '0' || character == '.')
}

fn check_decimal(
    text: &str,
    positive: bool,
    max: Option<f64>, // REAL: src/shared/ipc.ts:457
) -> bool {
    if !decimal().is_match(text) {
        return false;
    }
    let negative = text.starts_with('-') && !is_zero(text);
    if negative {
        return false;
    }
    if positive && is_zero(text) {
        return false;
    }
    match max {
        Some(limit) => text
            .parse::<f64>() // REAL: src/shared/ipc.ts:473
            .map(|value| value <= limit)
            .unwrap_or(false),
        None => true,
    }
}

fn decimal_field(
    object: &Map<String, Value>,
    key: &str,
    positive: bool,
    max: Option<f64>, // REAL: src/shared/ipc.ts:457
) -> Result<(), String> {
    let text = match object.get(key) {
        None => return Err(format!("{key}: required")),
        Some(Value::String(text)) => text,
        Some(_) => return Err(format!("{key}: not a string")),
    };
    if !check_decimal(text, positive, max) {
        return Err(format!("{key}: invalid decimal"));
    }
    Ok(())
}

fn optional_decimal(
    object: &Map<String, Value>,
    key: &str,
    positive: bool,
    max: Option<f64>, // REAL: src/shared/ipc.ts:457
) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(_) => decimal_field(object, key, positive, max),
    }
}

fn optional_cash_code(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(Value::String(text)) if cash_code().is_match(text) => Ok(()),
        Some(_) => Err(format!("{key}: invalid cash account code")),
    }
}

fn validate_document_line(item: &Map<String, Value>) -> Result<(), String> {
    optional_string_len(item, "id", 1, None)?;
    match item.get("itemId") {
        None => {}
        Some(Value::String(text)) if !text.is_empty() => {}
        Some(_) => return Err("itemId: invalid".to_string()),
    }
    require_string_len(item, "description", 0, Some(500))?;
    decimal_field(item, "qty", true, None)?;
    decimal_field(item, "unitPrice", false, None)?;
    decimal_field(item, "taxRate", false, Some(100.0))?;
    optional_string_len(item, "taxCodeId", 1, None)
}

fn optional_document_lines(object: &Map<String, Value>) -> Result<(), String> {
    if !object.contains_key("lines") {
        return Ok(());
    }
    let items = require_array(object, "lines", 0, 500)?;
    for item in items {
        match item {
            Value::Object(map) => validate_document_line(map)?,
            _ => return Err("lines: not an object".to_string()),
        }
    }
    Ok(())
}

fn validate_bill_line(item: &Map<String, Value>) -> Result<(), String> {
    require_string_len(item, "itemId", 1, None)?;
    decimal_field(item, "qty", true, None)?;
    decimal_field(item, "unitCost", false, None)?;
    optional_decimal(item, "taxRate", false, Some(100.0))?;
    optional_string_len(item, "taxCodeId", 1, None)
}

fn require_bill_lines(object: &Map<String, Value>, min: usize) -> Result<(), String> {
    let items = require_array(object, "lines", min, 500)?;
    for item in items {
        match item {
            Value::Object(map) => validate_bill_line(map)?,
            _ => return Err("lines: not an object".to_string()),
        }
    }
    Ok(())
}

fn optional_status_filter(
    object: &Map<String, Value>,
    enum_values: Option<&[&str]>,
) -> Result<(), String> {
    if !object.contains_key("status") {
        return Ok(());
    }
    let items = require_array(object, "status", 0, 10)?;
    for item in items {
        let text = match item {
            Value::String(text) => text,
            _ => return Err("status: not a string".to_string()),
        };
        let length = crate::validate::code_points(text);
        if !(1..=20).contains(&length) {
            return Err("status: invalid".to_string());
        }
        if let Some(values) = enum_values {
            if !values.contains(&text.as_str()) {
                return Err("status: unknown value".to_string());
            }
        }
    }
    Ok(())
}

fn list_filters(object: &Map<String, Value>) -> Result<(), String> {
    optional_integer_range(object, "limit", 0, MAX_SAFE_INTEGER)?;
    optional_integer_range(object, "offset", 0, MAX_SAFE_INTEGER)?;
    optional_string_len(object, "supplierId", 1, None)?;
    optional_integer_range(object, "from", 0, MAX_SAFE_INTEGER)?;
    optional_integer_range(object, "to", 0, MAX_SAFE_INTEGER)?;
    optional_bool(object, "overdueOnly")?;
    match object.get("search") {
        None => Ok(()),
        Some(Value::String(text)) if crate::validate::code_points(text) <= 100 => Ok(()),
        Some(_) => Err("search: invalid".to_string()),
    }
}

fn note_line(item: &Map<String, Value>) -> Result<(), String> {
    match item.get("itemId") {
        None => Ok(()),
        Some(Value::String(text)) if !text.is_empty() => Ok(()),
        Some(_) => Err("itemId: invalid".to_string()),
    }?;
    match item.get("description") {
        None => Ok(()),
        Some(Value::String(text)) if crate::validate::code_points(text) <= 500 => Ok(()),
        Some(_) => Err("description: invalid".to_string()),
    }?;
    decimal_field(item, "qty", true, None)?;
    optional_decimal(item, "unitCost", false, None)?;
    optional_decimal(item, "taxRate", false, Some(100.0))?;
    optional_string_len(item, "taxCodeId", 1, None)?;
    optional_bool(item, "restock")
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "purchasing:listPurchaseOrders" | "purchasing:listVendorBills" => {
            list_filters(object)?;
            optional_status_filter(object, None)
        }
        "purchasing:createPurchaseOrder" => {
            require_string_len(object, "supplierId", 1, None)?;
            require_string_len(object, "currencyCode", 1, None)?;
            optional_integer_range(object, "issuedAtUtc", 0, MAX_SAFE_INTEGER)?;
            optional_document_lines(object)?;
            optional_decimal(object, "subtotal", false, None)?;
            optional_decimal(object, "total", false, None)?;
            optional_bool(object, "pricesIncludeTax")?;
            optional_integer_range(object, "fxRateLockedAt", 0, MAX_SAFE_INTEGER)
        }
        "purchasing:updatePurchaseOrderStatus" => {
            require_string_len(object, "id", 1, None)?;
            require_enum(object, "status", &PO_STATUSES)
        }
        "purchasing:updatePurchaseOrder" => {
            require_string_len(object, "id", 1, None)?;
            optional_string_len(object, "supplierId", 1, None)?;
            optional_string_len(object, "currencyCode", 1, None)?;
            optional_integer_range(object, "issuedAtUtc", 0, MAX_SAFE_INTEGER)?;
            optional_document_lines(object)?;
            optional_decimal(object, "subtotal", false, None)?;
            optional_decimal(object, "total", false, None)?;
            optional_bool(object, "pricesIncludeTax")
        }
        "purchasing:deletePurchaseOrder" => require_string_len(object, "id", 1, None),
        "purchasing:createVendorBill" => {
            require_string_len(object, "supplierId", 1, None)?;
            require_string_len(object, "currencyCode", 1, None)?;
            optional_string_len(object, "purchaseOrderId", 1, None)?;
            optional_decimal(object, "fxRateLocked", true, None)?;
            optional_integer_range(object, "fxRateLockedAt", 0, MAX_SAFE_INTEGER)?;
            require_bill_lines(object, 1)?;
            optional_integer_range(object, "issuedAtUtc", 0, MAX_SAFE_INTEGER)?;
            optional_integer_range(object, "dueAtUtc", 0, MAX_SAFE_INTEGER)?;
            optional_bool(object, "pricesIncludeTax")
        }
        "purchasing:updateVendorBill" => {
            require_string_len(object, "billId", 1, None)?;
            optional_string_len(object, "supplierId", 1, None)?;
            optional_string_len(object, "currencyCode", 1, None)?;
            match object.get("purchaseOrderId") {
                None | Some(Value::Null) => {}
                Some(Value::String(text)) if !text.is_empty() => {}
                Some(_) => return Err("purchaseOrderId: invalid".to_string()),
            }
            optional_decimal(object, "fxRateLocked", true, None)?;
            if object.contains_key("lines") {
                require_bill_lines(object, 1)?;
            }
            optional_integer_range(object, "issuedAtUtc", 0, MAX_SAFE_INTEGER)?;
            optional_integer_range(object, "dueAtUtc", 0, MAX_SAFE_INTEGER)?;
            optional_bool(object, "pricesIncludeTax")
        }
        "purchasing:deleteVendorBill"
        | "purchasing:postVendorBill"
        | "purchasing:voidVendorBill" => require_string_len(object, "billId", 1, None),
        "purchasing:getVendorBill" | "purchasing:getPurchaseOrder" => {
            require_string_len(object, "id", 1, None)
        }
        "purchasing:recordPaymentMade" => {
            require_string_len(object, "supplierId", 1, None)?;
            require_string_len(object, "billId", 1, None)?;
            decimal_field(object, "amount", true, None)?;
            require_string_len(object, "currencyCode", 1, None)?;
            optional_string_len(object, "method", 0, None)?;
            optional_string_len(object, "reference", 0, None)?;
            optional_integer_range(object, "paidAtUtc", 0, MAX_SAFE_INTEGER)?;
            optional_cash_code(object, "cashAccountCode")
        }
        "purchasing:voidPaymentMade" => require_string_len(object, "paymentId", 1, None),
        "purchasing:listBillPayments" => require_string_len(object, "billId", 1, None),
        "purchasing:recordSupplierPayment" => {
            require_string_len(object, "supplierId", 1, None)?;
            optional_integer_range(object, "paidAtUtc", 0, MAX_SAFE_INTEGER)?;
            if !object.contains_key("paidAtUtc") {
                return Err("paidAtUtc: required".to_string());
            }
            match object.get("cashAccountCode") {
                Some(Value::String(text)) if cash_code().is_match(text) => {}
                _ => return Err("cashAccountCode: invalid".to_string()),
            }
            optional_string_len(object, "method", 0, Some(50))?;
            optional_string_len(object, "reference", 0, Some(200))?;
            let allocations = require_array(object, "allocations", 1, 200)?;
            for item in allocations {
                match item {
                    Value::Object(map) => {
                        require_string_len(map, "billId", 1, None)?;
                        decimal_field(map, "amount", true, None)?;
                    }
                    _ => return Err("allocations: not an object".to_string()),
                }
            }
            Ok(())
        }
        "purchasing:listOpenBills" => require_string_len(object, "supplierId", 1, None),
        "purchasing:getSupplierStatement" => {
            require_string_len(object, "supplierId", 1, None)?;
            optional_integer_range(object, "from", 0, MAX_SAFE_INTEGER)?;
            optional_integer_range(object, "to", 0, MAX_SAFE_INTEGER)
        }
        "purchasing:getAPAgings" => optional_integer_range(object, "asOf", 0, MAX_SAFE_INTEGER),
        "purchasing:generateBillPdf" => require_string_len(object, "billId", 1, None),
        "purchasing:createDebitNote" => {
            optional_string_len(object, "billId", 1, None)?;
            optional_string_len(object, "supplierId", 1, None)?;
            optional_string_len(object, "currencyCode", 1, None)?;
            optional_decimal(object, "fxRateLocked", true, None)?;
            optional_integer_range(object, "issuedAtUtc", 0, MAX_SAFE_INTEGER)?;
            match object.get("reason") {
                None => {}
                Some(Value::String(text)) if crate::validate::code_points(text) <= 500 => {}
                Some(_) => return Err("reason: invalid".to_string()),
            }
            let lines = require_array(object, "lines", 1, 500)?;
            for item in lines {
                match item {
                    Value::Object(map) => note_line(map)?,
                    _ => return Err("lines: not an object".to_string()),
                }
            }
            optional_bool(object, "pricesIncludeTax")
        }
        "purchasing:postDebitNote" | "purchasing:voidDebitNote" => {
            require_string_len(object, "debitNoteId", 1, None)
        }
        "purchasing:getDebitNote" => require_string_len(object, "id", 1, None),
        "purchasing:getReturnableLines" => require_string_len(object, "billId", 1, None),
        "purchasing:listDebitNotes" => {
            optional_string_len(object, "supplierId", 1, None)?;
            optional_string_len(object, "billId", 1, None)?;
            if object.contains_key("status") {
                let items = require_array(object, "status", 0, 3)?;
                for item in items {
                    match item {
                        Value::String(text) if NOTE_STATUSES.contains(&text.as_str()) => {}
                        _ => return Err("status: invalid".to_string()),
                    }
                }
            }
            optional_integer_range(object, "limit", 0, MAX_SAFE_INTEGER)?;
            optional_integer_range(object, "offset", 0, MAX_SAFE_INTEGER)
        }
        _ => Ok(()),
    }
}
