//! Request validation for the stock tracking channels:
//! `lots:*`, `landedCosts:*` and `reorder:*`.
//!
//! Mirrors the zod schemas in `src/shared/ipc-modules/stock.ts`.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::validate::{
    code_points, decimal_regex, is_zero_decimal, json_integer, optional_bool,
    optional_integer_range, optional_nullable_string_max, optional_string_len, require_array,
    require_enum, require_string_len,
};

const TRACKINGS: [&str; 3] = ["none", "batch", "serial"];
const DOC_TYPES: [&str; 8] = [
    "goods_receipt",
    "vendor_bill",
    "sales_credit_note",
    "stock_adjustment",
    "delivery_order",
    "sales_invoice",
    "purchase_debit_note",
    "stock_transfer",
];
const LANDED_COST_STATUSES: [&str; 3] = ["draft", "posted", "void"];
const LANDED_COST_METHODS: [&str; 3] = ["qty", "value", "weight"];
const LANDED_COST_TARGETS: [&str; 2] = ["goods_receipt", "vendor_bill"];

const MAX_LOTS: usize = 500;

fn date_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$").expect("valid date regex")
    })
}

fn lot_no_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[A-Za-z0-9._/-]{1,60}$").expect("valid lot regex"))
}

fn account_code_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^\d{3,6}$").expect("valid account code regex"))
}

fn check_decimal(text: &str, positive: bool) -> Result<(), &'static str> {
    if !decimal_regex().is_match(text) {
        return Err("invalid decimal");
    }
    if text.starts_with('-') && !is_zero_decimal(text) {
        return Err("must not be negative");
    }
    if positive && is_zero_decimal(text) {
        return Err("must be positive");
    }
    Ok(())
}

fn require_decimal(object: &Map<String, Value>, key: &str, positive: bool) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::String(text)) => {
            check_decimal(text, positive).map_err(|e| format!("{key}: {e}"))
        }
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn required_nullable_decimal(
    object: &Map<String, Value>,
    key: &str,
    positive: bool,
) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::Null) => Ok(()),
        Some(Value::String(text)) => {
            check_decimal(text, positive).map_err(|e| format!("{key}: {e}"))
        }
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn required_nullable_string(
    object: &Map<String, Value>,
    key: &str,
    min: usize,
) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::Null) => Ok(()),
        Some(Value::String(text)) => {
            if code_points(text) < min {
                Err(format!("{key}: too short"))
            } else {
                Ok(())
            }
        }
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn required_non_negative_int(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(value) => match json_integer(value) {
            Some(integer) if integer >= 0 => Ok(()),
            Some(_) => Err(format!("{key}: out of range")),
            None => Err(format!("{key}: not an integer")),
        },
    }
}

fn optional_nullable_date(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(()),
        Some(Value::String(text)) if date_regex().is_match(text) => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: invalid format")),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn validate_lot(value: &Value) -> Result<(), String> {
    let lot = value.as_object().ok_or("not an object")?;
    match lot.get("lotNo") {
        None => return Err("lotNo: required".to_string()),
        Some(Value::String(text)) if lot_no_regex().is_match(text) => {}
        Some(Value::String(_)) => return Err("lotNo: invalid format".to_string()),
        Some(_) => return Err("lotNo: not a string".to_string()),
    }
    require_decimal(lot, "qty", true)?;
    optional_nullable_date(lot, "expiryDate")?;
    optional_nullable_date(lot, "mfgDate")?;
    Ok(())
}

fn validate_lots_array(key: &str, items: &[Value]) -> Result<(), String> {
    if items.len() > MAX_LOTS {
        return Err(format!("{key}: too long"));
    }
    for (index, item) in items.iter().enumerate() {
        validate_lot(item).map_err(|e| format!("{key}[{index}]: {e}"))?;
    }
    Ok(())
}

/// `lots: lotsSchema.optional()` for the four extended request schemas.
pub(crate) fn optional_lots(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(Value::Array(items)) => validate_lots_array(key, items),
        Some(_) => Err(format!("{key}: not an array")),
    }
}

fn required_lots(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    let items = require_array(object, key, 0, MAX_LOTS)?;
    validate_lots_array(key, items)
}

fn optional_enum(object: &Map<String, Value>, key: &str, values: &[&str]) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(Value::String(text)) if values.contains(&text.as_str()) => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: unknown value")),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn id_only(object: &Map<String, Value>) -> Result<(), String> {
    require_string_len(object, "id", 1, None)
}

fn document_ref(object: &Map<String, Value>) -> Result<(), String> {
    require_enum(object, "docType", &DOC_TYPES)?;
    require_string_len(object, "docId", 1, None)
}

fn set_document_lots(object: &Map<String, Value>) -> Result<(), String> {
    document_ref(object)?;
    let lines = require_array(object, "lines", 0, 500)?;
    for (index, line) in lines.iter().enumerate() {
        let line = line
            .as_object()
            .ok_or_else(|| format!("lines[{index}]: not an object"))?;
        require_string_len(line, "lineId", 1, None)?;
        required_lots(line, "lots")?;
    }
    Ok(())
}

fn set_item_settings(object: &Map<String, Value>) -> Result<(), String> {
    require_string_len(object, "itemId", 1, None)?;
    require_enum(object, "tracking", &TRACKINGS)?;
    required_nullable_string(object, "preferredSupplierId", 1)?;
    required_nullable_decimal(object, "weightKg", false)
}

fn list_lots(object: &Map<String, Value>) -> Result<(), String> {
    optional_string_len(object, "itemId", 1, None)?;
    optional_string_len(object, "warehouseId", 1, None)?;
    optional_integer_range(object, "expiringWithinDays", 0, 3650)?;
    optional_bool(object, "includeEmpty")
}

fn suggest(object: &Map<String, Value>) -> Result<(), String> {
    require_string_len(object, "itemId", 1, None)?;
    require_string_len(object, "warehouseId", 1, None)?;
    require_decimal(object, "qty", true)
}

fn landed_cost_charge(value: &Value) -> Result<(), String> {
    let charge = value.as_object().ok_or("not an object")?;
    let bill_line = matches!(
        charge.get("vendorBillLineId"),
        Some(Value::String(text)) if code_points(text) >= 1
    );
    if bill_line {
        return Ok(());
    }
    let description = matches!(
        charge.get("description"),
        Some(Value::String(text)) if (1..=200).contains(&code_points(text))
    );
    let amount = match charge.get("amount") {
        Some(Value::String(text)) => check_decimal(text, true).is_ok(),
        _ => false,
    };
    let account = matches!(
        charge.get("accountCode"),
        Some(Value::String(text)) if account_code_regex().is_match(text)
    );
    if description && amount && account {
        Ok(())
    } else {
        Err("invalid charge".to_string())
    }
}

fn landed_cost_input(object: &Map<String, Value>) -> Result<(), String> {
    required_non_negative_int(object, "issuedAtUtc")?;
    require_enum(object, "method", &LANDED_COST_METHODS)?;
    require_enum(object, "targetType", &LANDED_COST_TARGETS)?;
    require_string_len(object, "targetId", 1, None)?;
    let charges = require_array(object, "charges", 1, 50)?;
    for (index, charge) in charges.iter().enumerate() {
        landed_cost_charge(charge).map_err(|e| format!("charges[{index}]: {e}"))?;
    }
    optional_nullable_string_max(object, "note", 500)
}

fn save_rule(object: &Map<String, Value>) -> Result<(), String> {
    require_string_len(object, "itemId", 1, None)?;
    require_string_len(object, "warehouseId", 1, None)?;
    require_decimal(object, "reorderLevel", false)?;
    require_decimal(object, "reorderQty", true)
}

fn create_purchase_orders(object: &Map<String, Value>) -> Result<(), String> {
    let lines = require_array(object, "lines", 1, 300)?;
    for (index, line) in lines.iter().enumerate() {
        let line = line
            .as_object()
            .ok_or_else(|| format!("lines[{index}]: not an object"))?;
        require_string_len(line, "itemId", 1, None)?;
        require_string_len(line, "warehouseId", 1, None)?;
        require_decimal(line, "qty", true)?;
        require_string_len(line, "supplierId", 1, None)?;
    }
    Ok(())
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "lots:getItemSettings" => require_string_len(object, "itemId", 1, None),
        "lots:setItemSettings" => set_item_settings(object),
        "lots:list" => list_lots(object),
        "lots:get" => id_only(object),
        "lots:suggest" => suggest(object),
        "lots:trace" => require_string_len(object, "lotId", 1, None),
        "lots:setDocumentLots" => set_document_lots(object),
        "lots:forDocument" => document_ref(object),
        "landedCosts:list" => optional_enum(object, "status", &LANDED_COST_STATUSES),
        "landedCosts:get" | "landedCosts:post" | "landedCosts:void" | "landedCosts:delete" => {
            id_only(object)
        }
        "landedCosts:create" => landed_cost_input(object),
        "landedCosts:update" => {
            require_string_len(object, "id", 1, None)?;
            landed_cost_input(object)
        }
        "reorder:listRules" => {
            optional_string_len(object, "itemId", 1, None)?;
            optional_string_len(object, "warehouseId", 1, None)
        }
        "reorder:saveRule" => save_rule(object),
        "reorder:deleteRule" => {
            require_string_len(object, "itemId", 1, None)?;
            require_string_len(object, "warehouseId", 1, None)
        }
        "reorder:suggestions" => optional_string_len(object, "warehouseId", 1, None),
        "reorder:createPurchaseOrders" => create_purchase_orders(object),
        _ => Ok(()),
    }
}
