//! Request validation for the `import:*` channels.
//!
//! Mirrors the Zod request schemas in `src/shared/ipc.ts`: entity and format
//! enums, token/name/dry-run bounds, and the column-mapping record shape.

use serde_json::{Map, Value};

use crate::validate::{code_points, optional_bool, require_enum, require_string_len};

const ENTITIES: [&str; 3] = ["customer", "supplier", "item"];
const FORMATS: [&str; 4] = ["xlsx", "xls", "csv", "json"];

fn mapping(object: &Map<String, Value>, require_entry: bool) -> Result<(), String> {
    match object.get("mapping") {
        Some(Value::Object(mapping)) => {
            if require_entry && mapping.is_empty() {
                return Err("mapping: must contain at least one pair".to_string());
            }
            for (key, value) in mapping {
                if !value.is_string() {
                    return Err(format!("mapping.{key}: not a string"));
                }
            }
            Ok(())
        }
        Some(_) => Err("mapping: not an object".to_string()),
        None => Err("mapping: required".to_string()),
    }
}

fn token(object: &Map<String, Value>) -> Result<(), String> {
    require_string_len(object, "fileToken", 1, Some(128))
}

fn limit(object: &Map<String, Value>) -> Result<(), String> {
    match object.get("limit") {
        None => Ok(()),
        Some(value) => match crate::validate::json_integer(value) {
            Some(integer) if (1..=20).contains(&integer) => Ok(()),
            _ => Err("limit: invalid".to_string()),
        },
    }
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "import:pickFile" => require_enum(object, "entity", &ENTITIES),
        "import:saveMapping" => {
            let name = crate::validate::require_string(object, "name")?;
            if !(1..=120).contains(&code_points(&name)) {
                return Err("name: invalid length".to_string());
            }
            require_enum(object, "entity", &ENTITIES)?;
            require_enum(object, "fileFormat", &FORMATS)?;
            mapping(object, true)
        }
        "import:listMappings" => match object.get("entity") {
            None => Ok(()),
            Some(value) => {
                let entity = value
                    .as_str()
                    .ok_or_else(|| "entity: not a string".to_string())?;
                if ENTITIES.contains(&entity) {
                    Ok(())
                } else {
                    Err("entity: unknown value".to_string())
                }
            }
        },
        "import:deleteMapping" => {
            let id = crate::validate::require_string(object, "id")?;
            if id.is_empty() {
                return Err("id: too short".to_string());
            }
            Ok(())
        }
        "import:previewRows" => {
            token(object)?;
            require_enum(object, "entity", &ENTITIES)?;
            require_enum(object, "fileFormat", &FORMATS)?;
            mapping(object, false)?;
            limit(object)
        }
        "import:run" => {
            token(object)?;
            require_enum(object, "entity", &ENTITIES)?;
            require_enum(object, "fileFormat", &FORMATS)?;
            mapping(object, false)?;
            optional_bool(object, "dryRun")
        }
        _ => Ok(()),
    }
}
