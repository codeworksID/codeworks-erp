//! Request validation for the `inventory:*` channels.
//!
//! Mirrors the zod schemas in `src/shared/ipc.ts` (items + stock) and the
//! B2 block of the same file (warehouses, adjustments, transfers, stock
//! card). Invalid input answers `IPC_VALIDATION_FAILED` before any handler
//! runs; the tests compare `ok` and `code` only.

use serde_json::{Map, Value};

use crate::validate::{
    decimal_regex, is_zero_decimal, not_blank, optional_bool, optional_integer_range,
    optional_nullable_enum, optional_nullable_string_len, optional_nullable_string_max,
    optional_string, optional_string_len, require_array, require_enum, require_name,
    require_string_len,
};

const EFAKTUR_ITEM_KINDS: [&str; 2] = ["A", "B"];
const ITEM_TYPES: [&str; 2] = ["stock", "service"];
const ADJUSTMENT_KINDS: [&str; 2] = ["adjustment", "opname"];
const DOC_STATUSES: [&str; 2] = ["draft", "posted"];

fn negative(text: &str) -> bool {
    text.starts_with('-') && !is_zero_decimal(text)
}

fn check_decimal(text: &str, positive: bool) -> bool {
    if !decimal_regex().is_match(text) {
        return false;
    }
    if negative(text) {
        return false;
    }
    !(positive && is_zero_decimal(text))
}

fn optional_decimal(object: &Map<String, Value>, key: &str, positive: bool) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(Value::String(text)) if check_decimal(text, positive) => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: invalid decimal")),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn optional_nullable_decimal(
    object: &Map<String, Value>,
    key: &str,
    positive: bool,
) -> Result<(), String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(()),
        Some(Value::String(text)) if check_decimal(text, positive) => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: invalid decimal")),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn require_decimal(object: &Map<String, Value>, key: &str, positive: bool) -> Result<(), String> {
    match object.get(key) {
        None => Err(format!("{key}: required")),
        Some(Value::String(text)) if check_decimal(text, positive) => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: invalid decimal")),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn ensure_object(value: &Value) -> Result<&Map<String, Value>, String> {
    value
        .as_object()
        .ok_or_else(|| "line: not an object".to_string())
}

/// `itemId` + one decimal field, for adjustment / transfer lines.
fn line_array(
    object: &Map<String, Value>,
    key: &str,
    min: usize,
    max: usize,
    qty_key: &str,
    positive: bool,
) -> Result<(), String> {
    let lines = require_array(object, key, min, max)?;
    for line in lines {
        let line = ensure_object(line)?;
        require_string_len(line, "itemId", 1, None)?;
        require_decimal(line, qty_key, positive)?;
    }
    Ok(())
}

fn id_only(object: &Map<String, Value>) -> Result<(), String> {
    require_string_len(object, "id", 1, None)
}

fn list_docs(object: &Map<String, Value>) -> Result<(), String> {
    optional_nullable_enum(object, "status", &DOC_STATUSES)?;
    if object.get("status").is_some_and(|value| value.is_null()) {
        return Err("status: not a string".to_string());
    }
    optional_string_len(object, "warehouseId", 1, None)?;
    optional_integer_range(object, "limit", 1, 5000)?;
    optional_integer_range(object, "offset", 0, i64::MAX)?;
    Ok(())
}

fn create_item(object: &Map<String, Value>) -> Result<(), String> {
    optional_string(object, "sku")?;
    if object.get("sku").is_some_and(|value| value.is_null()) {
        return Err("sku: not a string".to_string());
    }
    require_name(object)?;
    optional_string_len(object, "uom", 1, None)?;
    optional_decimal(object, "defaultCost", false)?;
    optional_decimal(object, "sellPrice", false)?;
    optional_nullable_decimal(object, "minQty", false)?;
    optional_nullable_enum(object, "efakturOpt", &EFAKTUR_ITEM_KINDS)?;
    optional_nullable_string_max(object, "efakturCode", 6)?;
    optional_nullable_string_max(object, "efakturUnit", 10)?;
    optional_string(object, "itemType")?;
    if object.get("itemType").is_some_and(|value| value.is_null()) {
        return Err("itemType: not a string".to_string());
    }
    if let Some(Value::String(kind)) = object.get("itemType") {
        if !ITEM_TYPES.contains(&kind.as_str()) {
            return Err("itemType: unknown value".to_string());
        }
    }
    optional_nullable_string_len(object, "expenseAccountId", 1, None)?;
    optional_nullable_string_max(object, "barcode", 40)?;
    Ok(())
}

fn update_item(object: &Map<String, Value>) -> Result<(), String> {
    require_string_len(object, "id", 1, None)?;
    optional_string_len(object, "sku", 1, None)?;
    optional_string_len(object, "name", 1, None)?;
    not_blank(object)?;
    optional_string_len(object, "uom", 1, None)?;
    optional_decimal(object, "defaultCost", false)?;
    optional_decimal(object, "sellPrice", false)?;
    optional_nullable_decimal(object, "minQty", false)?;
    optional_bool(object, "isActive")?;
    optional_nullable_enum(object, "efakturOpt", &EFAKTUR_ITEM_KINDS)?;
    optional_nullable_string_max(object, "efakturCode", 6)?;
    optional_nullable_string_max(object, "efakturUnit", 10)?;
    optional_string(object, "itemType")?;
    if object.get("itemType").is_some_and(|value| value.is_null()) {
        return Err("itemType: not a string".to_string());
    }
    if let Some(Value::String(kind)) = object.get("itemType") {
        if !ITEM_TYPES.contains(&kind.as_str()) {
            return Err("itemType: unknown value".to_string());
        }
    }
    optional_nullable_string_len(object, "expenseAccountId", 1, None)?;
    optional_nullable_string_max(object, "barcode", 40)?;
    Ok(())
}

fn warehouse_create(object: &Map<String, Value>) -> Result<(), String> {
    require_string_len(object, "code", 1, Some(20))?;
    require_string_len(object, "name", 1, Some(120))?;
    optional_bool(object, "isDefault")
}

fn warehouse_update(object: &Map<String, Value>) -> Result<(), String> {
    require_string_len(object, "id", 1, None)?;
    optional_string_len(object, "code", 1, Some(20))?;
    optional_string_len(object, "name", 1, Some(120))?;
    optional_bool(object, "isDefault")
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "inventory:createItem" => create_item(object),
        "inventory:updateItem" => update_item(object),
        "inventory:softDeleteItem"
        | "inventory:getDefaultWarehouse"
        | "inventory:listWarehouses" => {
            if channel == "inventory:softDeleteItem" {
                id_only(object)
            } else {
                Ok(())
            }
        }
        "inventory:listItems" => {
            optional_integer_range(object, "limit", 0, i64::MAX)?;
            optional_integer_range(object, "offset", 0, i64::MAX)?;
            optional_bool(object, "includeDeleted")
        }
        "inventory:receiveStock" => {
            require_string_len(object, "itemId", 1, None)?;
            require_string_len(object, "warehouseId", 1, None)?;
            require_decimal(object, "qty", true)?;
            optional_decimal(object, "unitCost", false)?;
            optional_string(object, "refType")?;
            optional_string(object, "refId")?;
            super::stock::optional_lots(object, "lots")?;
            Ok(())
        }
        "inventory:issueStock" => {
            require_string_len(object, "itemId", 1, None)?;
            require_string_len(object, "warehouseId", 1, None)?;
            require_decimal(object, "qty", true)?;
            optional_string(object, "refType")?;
            optional_string(object, "refId")?;
            super::stock::optional_lots(object, "lots")?;
            Ok(())
        }
        "inventory:getStockLevel" => {
            require_string_len(object, "itemId", 1, None)?;
            require_string_len(object, "warehouseId", 1, None)
        }
        "inventory:listStockLevels" => optional_string(object, "warehouseId"),
        "inventory:listStockMovements" => {
            require_string_len(object, "itemId", 1, None)?;
            optional_integer_range(object, "limit", 1, i64::MAX)
        }
        "inventory:createWarehouse" => warehouse_create(object),
        "inventory:updateWarehouse" => warehouse_update(object),
        "inventory:createAdjustment" => {
            require_string_len(object, "warehouseId", 1, None)?;
            require_enum(object, "kind", &ADJUSTMENT_KINDS)?;
            optional_nullable_string_max(object, "reason", 500)?;
            line_array(object, "lines", 0, 5000, "countedQty", false)?;
            optional_bool(object, "wholeWarehouse")
        }
        "inventory:updateAdjustment" => {
            id_only(object)?;
            optional_nullable_string_max(object, "reason", 500)?;
            if object.get("lines").is_some() {
                line_array(object, "lines", 1, 5000, "countedQty", false)?;
            }
            Ok(())
        }
        "inventory:postAdjustment" | "inventory:getAdjustment" => id_only(object),
        "inventory:listAdjustments" => list_docs(object),
        "inventory:createTransfer" => {
            require_string_len(object, "fromWarehouseId", 1, None)?;
            require_string_len(object, "toWarehouseId", 1, None)?;
            optional_nullable_string_max(object, "note", 500)?;
            line_array(object, "lines", 1, 5000, "qty", true)
        }
        "inventory:updateTransfer" => {
            id_only(object)?;
            optional_string_len(object, "fromWarehouseId", 1, None)?;
            optional_string_len(object, "toWarehouseId", 1, None)?;
            optional_nullable_string_max(object, "note", 500)?;
            if object.get("lines").is_some() {
                line_array(object, "lines", 1, 5000, "qty", true)?;
            }
            Ok(())
        }
        "inventory:deleteTransfer" | "inventory:postTransfer" | "inventory:getTransfer" => {
            id_only(object)
        }
        "inventory:listTransfers" => list_docs(object),
        "inventory:getStockCard" => {
            require_string_len(object, "itemId", 1, None)?;
            optional_string_len(object, "warehouseId", 1, None)?;
            require_optional_epoch(object, "from")?;
            require_optional_epoch(object, "to")
        }
        _ => Ok(()),
    }
}

fn require_optional_epoch(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    optional_integer_range(object, key, 0, i64::MAX)
}
