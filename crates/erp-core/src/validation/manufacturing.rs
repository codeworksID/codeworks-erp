//! Request validation for the manufacturing channels: `boms:*`,
//! `workOrders:*` and `production:*`.
//!
//! Mirrors the zod schemas in `src/shared/ipc-modules/manufacturing.ts`.

use serde_json::{Map, Value};

use crate::validate::{
    optional_bool, optional_integer_range, optional_nullable_integer_range,
    optional_nullable_string_max, optional_positive_decimal, optional_string_len, require_array,
    require_integer_range, require_non_negative_decimal, require_positive_decimal,
    require_string_len,
};

use super::stock::optional_lots;

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const WO_STATUSES: [&str; 3] = ["draft", "completed", "void"];

fn optional_enum(object: &Map<String, Value>, key: &str, values: &[&str]) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(Value::String(text)) if values.contains(&text.as_str()) => Ok(()),
        Some(Value::String(_)) => Err(format!("{key}: unknown value")),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn optional_non_negative_decimal(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(_) => require_non_negative_decimal(object, key),
    }
}

fn require_id(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    require_string_len(object, key, 1, None)
}

fn require_object<'a>(value: &'a Value, what: &str) -> Result<&'a Map<String, Value>, String> {
    value
        .as_object()
        .ok_or_else(|| format!("{what}: not an object"))
}

fn bom_lines(object: &Map<String, Value>) -> Result<(), String> {
    let lines = require_array(object, "lines", 1, 200)?;
    for (index, line) in lines.iter().enumerate() {
        let line = require_object(line, &format!("lines[{index}]"))?;
        require_id(line, "componentItemId")?;
        require_positive_decimal(line, "qty")?;
        optional_nullable_string_max(line, "note", 200)?;
    }
    Ok(())
}

fn bom_body(object: &Map<String, Value>) -> Result<(), String> {
    require_positive_decimal(object, "outputQty")?;
    require_non_negative_decimal(object, "labourCost")?;
    require_non_negative_decimal(object, "overheadCost")?;
    optional_bool(object, "isActive")?;
    optional_nullable_string_max(object, "note", 500)?;
    bom_lines(object)
}

fn update_materials(object: &Map<String, Value>) -> Result<(), String> {
    match object.get("materials") {
        None => Ok(()),
        Some(Value::Array(items)) => {
            if items.is_empty() {
                return Err("materials: too short".to_string());
            }
            if items.len() > 200 {
                return Err("materials: too long".to_string());
            }
            for (index, item) in items.iter().enumerate() {
                let item = require_object(item, &format!("materials[{index}]"))?;
                require_id(item, "itemId")?;
                require_positive_decimal(item, "requiredQty")?;
            }
            Ok(())
        }
        Some(_) => Err("materials: not an array".to_string()),
    }
}

fn complete_materials(object: &Map<String, Value>) -> Result<(), String> {
    match object.get("materials") {
        None => Ok(()),
        Some(Value::Array(items)) => {
            if items.len() > 200 {
                return Err("materials: too long".to_string());
            }
            for (index, item) in items.iter().enumerate() {
                let item = require_object(item, &format!("materials[{index}]"))?;
                require_id(item, "id")?;
                require_non_negative_decimal(item, "consumedQty")?;
                require_non_negative_decimal(item, "scrapQty")?;
                optional_lots(item, "lots")?;
            }
            Ok(())
        }
        Some(_) => Err("materials: not an array".to_string()),
    }
}

fn production_lines(object: &Map<String, Value>) -> Result<(), String> {
    let lines = require_array(object, "lines", 1, 200)?;
    for (index, line) in lines.iter().enumerate() {
        let line = require_object(line, &format!("lines[{index}]"))?;
        require_id(line, "itemId")?;
        require_positive_decimal(line, "qty")?;
        optional_nullable_integer_range(line, "dueAtUtc", 0, MAX_SAFE_INTEGER)?;
    }
    Ok(())
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "boms:list" => {
            optional_string_len(object, "itemId", 1, None)?;
            optional_bool(object, "includeInactive")
        }
        "boms:get" | "boms:delete" => require_id(object, "id"),
        "boms:create" => {
            require_id(object, "itemId")?;
            bom_body(object)
        }
        "boms:update" => {
            require_id(object, "id")?;
            bom_body(object)
        }
        "boms:explode" => {
            require_id(object, "itemId")?;
            require_positive_decimal(object, "qty")?;
            optional_string_len(object, "warehouseId", 1, None)
        }
        "workOrders:list" => {
            optional_enum(object, "status", &WO_STATUSES)?;
            optional_string_len(object, "itemId", 1, None)?;
            optional_string_len(object, "warehouseId", 1, None)
        }
        "workOrders:get" | "workOrders:delete" | "workOrders:explode" | "workOrders:void" => {
            require_id(object, "id")
        }
        "workOrders:create" => {
            require_id(object, "itemId")?;
            require_id(object, "warehouseId")?;
            require_positive_decimal(object, "qty")?;
            require_integer_range(object, "issuedAtUtc", 0, MAX_SAFE_INTEGER)?;
            optional_nullable_integer_range(object, "dueAtUtc", 0, MAX_SAFE_INTEGER)?;
            optional_nullable_string_max(object, "note", 500)
        }
        "workOrders:update" => {
            require_id(object, "id")?;
            optional_positive_decimal(object, "qty")?;
            optional_string_len(object, "warehouseId", 1, None)?;
            optional_integer_range(object, "issuedAtUtc", 0, MAX_SAFE_INTEGER)?;
            optional_nullable_integer_range(object, "dueAtUtc", 0, MAX_SAFE_INTEGER)?;
            optional_nullable_string_max(object, "note", 500)?;
            optional_non_negative_decimal(object, "labourCostPerUnit")?;
            optional_non_negative_decimal(object, "overheadCostPerUnit")?;
            update_materials(object)
        }
        "workOrders:complete" => {
            require_id(object, "id")?;
            require_integer_range(object, "completedAtUtc", 0, MAX_SAFE_INTEGER)?;
            require_positive_decimal(object, "producedQty")?;
            complete_materials(object)?;
            optional_lots(object, "outputLots")
        }
        "production:plan" => {
            optional_string_len(object, "warehouseId", 1, None)?;
            optional_bool(object, "includeSalesOrders")?;
            optional_bool(object, "includeReorder")
        }
        "production:createWorkOrders" => {
            require_id(object, "warehouseId")?;
            require_integer_range(object, "issuedAtUtc", 0, MAX_SAFE_INTEGER)?;
            production_lines(object)
        }
        _ => Ok(()),
    }
}
