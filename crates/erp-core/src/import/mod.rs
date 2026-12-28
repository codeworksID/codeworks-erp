//! `import:*` channel handlers.
//!
//! Mirrors `src/main/ipc/import-handler.ts`, `src/main/import/pipeline.ts`
//! and `src/main/import/mappings.ts`: the native picker + header read, saved
//! column mappings, the raw preview and the row-by-row pipeline with its
//! failed-rows CSV report.

mod parse;
mod rows;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use rand::rngs::OsRng;
use rand::RngCore;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};

use crate::dispatch::Core;
use crate::guard;
use crate::host::FileFilter;
use crate::inventory;
use crate::jsfmt;
use crate::masters;

use parse::Format;
use rows::Entity;

const UNKNOWN_TOKEN_MESSAGE: &str = "Unknown or expired import file; pick the file again";
const PICKED_FILE_TTL_MS: i64 = 60 * 60 * 1000;
const MAX_PICKED_FILES: usize = 50;

struct PickedFile {
    token: String,
    path: PathBuf,
    created_at: i64,
}

static PICKED_FILES: Mutex<Vec<PickedFile>> = Mutex::new(Vec::new());

fn error(code: &str, message: String) -> Value {
    json!({ "ok": false, "code": code, "message": message })
}

fn error_with_run(code: &str, message: String, run_id: &str) -> Value {
    json!({ "ok": false, "code": code, "message": message, "runId": run_id })
}

fn lock_picked() -> std::sync::MutexGuard<'static, Vec<PickedFile>> {
    PICKED_FILES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn register_picked(path: PathBuf, now: i64) -> String {
    let mut store = lock_picked();
    store.retain(|entry| now - entry.created_at <= PICKED_FILE_TTL_MS);
    while store.len() >= MAX_PICKED_FILES {
        store.remove(0);
    }
    let mut bytes = [0u8; 16];
    OsRng.fill_bytes(&mut bytes);
    let token = format!("imp_{}", hex::encode(bytes));
    store.push(PickedFile {
        token: token.clone(),
        path,
        created_at: now,
    });
    token
}

fn resolve_picked(token: &str, now: i64) -> Option<PathBuf> {
    let mut store = lock_picked();
    let position = store.iter().position(|entry| entry.token == token)?;
    if now - store[position].created_at > PICKED_FILE_TTL_MS {
        store.remove(position);
        return None;
    }
    Some(store[position].path.clone())
}

fn string_field<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload.get(key).and_then(Value::as_str)
}

fn mapping_from_payload(payload: &Value) -> Map<String, Value> {
    payload
        .get("mapping")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

fn entity_from_payload(payload: &Value) -> Option<Entity> {
    Entity::from_str(string_field(payload, "entity")?)
}

fn format_from_payload(payload: &Value) -> Option<Format> {
    match string_field(payload, "fileFormat")? {
        "xlsx" => Some(Format::Xlsx),
        "xls" => Some(Format::Xls),
        "csv" => Some(Format::Csv),
        "json" => Some(Format::Json),
        _ => None,
    }
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    match channel {
        "import:pickFile" => pick_file(core, payload),
        "import:saveMapping" => save_mapping(core, payload, ctx_actor),
        "import:listMappings" => list_mappings(core, payload),
        "import:deleteMapping" => delete_mapping(core, payload),
        "import:previewRows" => preview_rows(core, payload),
        "import:run" => run(core, payload, ctx_actor),
        _ => guard::internal_error("not wired"),
    }
}

fn pick_file(core: &mut Core, payload: &Value) -> Value {
    let Some(entity) = entity_from_payload(payload) else {
        return guard::internal_error("invalid import entity");
    };
    let _ = entity;
    let filters = [
        FileFilter {
            name: "Spreadsheet".to_string(),
            extensions: vec!["xlsx".to_string(), "xls".to_string()],
        },
        FileFilter {
            name: "CSV".to_string(),
            extensions: vec!["csv".to_string()],
        },
        FileFilter {
            name: "JSON".to_string(),
            extensions: vec!["json".to_string()],
        },
    ];
    let Some(path) = core.host.pick_open_file(&filters) else {
        return error(
            "IMPORT_PICKER_CANCELLED",
            "File picker cancelled".to_string(),
        );
    };
    let format = match parse::detect_format(&path) {
        Ok(format) => format,
        Err(message) => return error("IMPORT_UNSUPPORTED_FORMAT", message),
    };
    if let Err(message) = parse::assert_file_size(&path) {
        return error("IMPORT_FILE_READ_ERROR", message);
    }
    let headers = match parse::read_headers(&path, format) {
        Ok(headers) => headers,
        Err(message) => return error("IMPORT_FILE_READ_ERROR", message),
    };
    let token = register_picked(path.clone(), core.now_ms());
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
        .to_string();
    json!({
        "ok": true,
        "fileToken": token,
        "fileName": file_name,
        "path": token,
        "format": format.as_str(),
        "headers": headers,
    })
}

fn mapping_json(value: &str) -> Value {
    match serde_json::from_str::<Value>(value) {
        Ok(Value::Object(object)) => Value::Object(object),
        _ => Value::Object(Map::new()),
    }
}

fn mapping_shape(row: &MappingRow) -> Value {
    json!({
        "id": row.id,
        "name": row.name,
        "entity": row.entity,
        "fileFormat": row.file_format,
        "mapping": mapping_json(&row.mapping_json),
        "createdByUserId": row.created_by_user_id,
        "createdAt": row.created_at,
    })
}

struct MappingRow {
    id: String,
    name: String,
    entity: String,
    file_format: String,
    mapping_json: String,
    created_by_user_id: Option<String>,
    created_at: i64,
}

fn read_mapping(conn: &rusqlite::Connection, id: &str) -> rusqlite::Result<MappingRow> {
    conn.query_row(
        "SELECT id, name, entity, file_format, mapping_json, created_by_user_id, created_at \
         FROM import_mappings WHERE id = ?",
        params![id],
        |row| {
            Ok(MappingRow {
                id: row.get(0)?,
                name: row.get(1)?,
                entity: row.get(2)?,
                file_format: row.get(3)?,
                mapping_json: row.get(4)?,
                created_by_user_id: row.get(5)?,
                created_at: row.get(6)?,
            })
        },
    )
}

fn save_mapping(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let name = string_field(payload, "name").unwrap_or_default();
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return error(
            "IMPORT_INVALID_INPUT",
            "import_mapping_invalid_name: name must be non-empty".to_string(),
        );
    }
    let entity = string_field(payload, "entity").unwrap_or_default();
    let file_format = string_field(payload, "fileFormat").unwrap_or_default();
    let mapping = Value::Object(mapping_from_payload(payload));
    let mapping_json = serde_json::to_string(&mapping).unwrap_or_else(|_| "{}".to_string());
    let existing: Option<String> = core
        .conn
        .query_row(
            "SELECT id FROM import_mappings WHERE name = ?",
            params![trimmed],
            |row| row.get(0),
        )
        .optional()
        .unwrap_or(None);
    let id = if let Some(id) = existing {
        if let Err(message) = core.conn.execute(
            "UPDATE import_mappings SET entity = ?, file_format = ?, mapping_json = ?, \
             created_by_user_id = ? WHERE id = ?",
            params![entity, file_format, mapping_json, ctx_actor, id],
        ) {
            return guard::internal_error(&message.to_string());
        }
        id
    } else {
        let id = nanoid::nanoid!();
        if let Err(message) = core.conn.execute(
            "INSERT INTO import_mappings (id, name, entity, file_format, mapping_json, \
             created_by_user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![
                id,
                trimmed,
                entity,
                file_format,
                mapping_json,
                ctx_actor,
                core.now()
            ],
        ) {
            return guard::internal_error(&message.to_string());
        }
        id
    };
    match read_mapping(&core.conn, &id) {
        Ok(row) => json!({ "ok": true, "mapping": mapping_shape(&row) }),
        Err(message) => guard::internal_error(&message.to_string()),
    }
}

fn list_mappings(core: &Core, payload: &Value) -> Value {
    let entity = string_field(payload, "entity");
    let sql = if entity.is_some() {
        "SELECT id, name, entity, file_format, mapping_json, created_by_user_id, created_at \
         FROM import_mappings WHERE entity = ? ORDER BY name ASC"
    } else {
        "SELECT id, name, entity, file_format, mapping_json, created_by_user_id, created_at \
         FROM import_mappings ORDER BY name ASC"
    };
    let collect = |row: &rusqlite::Row<'_>| -> rusqlite::Result<MappingRow> {
        Ok(MappingRow {
            id: row.get(0)?,
            name: row.get(1)?,
            entity: row.get(2)?,
            file_format: row.get(3)?,
            mapping_json: row.get(4)?,
            created_by_user_id: row.get(5)?,
            created_at: row.get(6)?,
        })
    };
    let result = (|| -> rusqlite::Result<Vec<MappingRow>> {
        let mut statement = core.conn.prepare(sql)?;
        let rows = match entity {
            Some(entity) => statement
                .query_map(params![entity], collect)?
                .collect::<rusqlite::Result<Vec<_>>>()?,
            None => statement
                .query_map([], collect)?
                .collect::<rusqlite::Result<Vec<_>>>()?,
        };
        Ok(rows)
    })();
    match result {
        Ok(rows) => {
            let mappings: Vec<Value> = rows.iter().map(mapping_shape).collect();
            json!({ "ok": true, "mappings": mappings })
        }
        Err(message) => guard::internal_error(&message.to_string()),
    }
}

fn delete_mapping(core: &Core, payload: &Value) -> Value {
    let id = string_field(payload, "id").unwrap_or_default();
    if let Err(message) = core
        .conn
        .execute("DELETE FROM import_mappings WHERE id = ?", params![id])
    {
        return guard::internal_error(&message.to_string());
    }
    json!({ "ok": true })
}

fn preview_rows(core: &mut Core, payload: &Value) -> Value {
    let Some(token) = string_field(payload, "fileToken") else {
        return error("IMPORT_FILE_READ_ERROR", UNKNOWN_TOKEN_MESSAGE.to_string());
    };
    let Some(path) = resolve_picked(token, core.now_ms()) else {
        return error("IMPORT_FILE_READ_ERROR", UNKNOWN_TOKEN_MESSAGE.to_string());
    };
    let Some(format) = format_from_payload(payload) else {
        return error("IMPORT_FILE_READ_ERROR", UNKNOWN_TOKEN_MESSAGE.to_string());
    };
    let limit = payload
        .get("limit")
        .and_then(Value::as_i64)
        .unwrap_or(5)
        .max(0) as usize;
    let rows = match parse::parse_file(&path, format, Some(limit)) {
        Ok((rows, _errors)) => rows,
        Err(message) => return error("IMPORT_FILE_READ_ERROR", message),
    };
    let headers: Vec<String> = rows
        .first()
        .map(|row| row.keys().cloned().collect())
        .unwrap_or_default();
    let mapping = mapping_from_payload(payload);
    let mapped: Vec<Value> = rows
        .iter()
        .map(|row| Value::Object(parse::apply_mapping(row, &mapping)))
        .collect();
    let headers = parse::mapped_headers(&headers, &mapping);
    json!({ "ok": true, "headers": headers, "rows": mapped })
}

struct FailedRow {
    row_index: usize,
    reason: String,
    raw: Map<String, Value>,
}

struct ValidRow {
    row_index: usize,
    parsed: Map<String, Value>,
    raw: Map<String, Value>,
}

fn row_text<'a>(row: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    row.get(key).and_then(Value::as_str)
}

/// Insert one validated row through the caller's transaction. The master
/// services open their own transaction, which SQLite refuses while an outer
/// one is open, so the import calls their in-transaction bodies instead; this
/// keeps the whole run in one transaction for crash safety and dry-run
/// rollback.
fn insert_row(
    conn: &Connection,
    entity: Entity,
    parsed: &Map<String, Value>,
    ctx_actor: Option<&str>,
    now: i64,
) -> Result<(), String> {
    let outcome: Result<(), String> = match entity {
        Entity::Customer => masters::create_customer_in_tx(
            conn,
            now,
            ctx_actor,
            ctx_actor,
            &Value::Object(parsed.clone()),
        )
        .map(|_| ()),
        Entity::Supplier => masters::create_supplier_in_tx(
            conn,
            now,
            ctx_actor,
            ctx_actor,
            &Value::Object(parsed.clone()),
        )
        .map(|_| ()),
        Entity::Item => {
            let input = item_input(parsed, ctx_actor);
            inventory::create_item_in_tx(conn, now, ctx_actor, &input)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
    };
    outcome.map_err(|message| insert_failure_reason(&message))
}

fn item_input(row: &Map<String, Value>, ctx_actor: Option<&str>) -> inventory::CreateItemInput {
    inventory::CreateItemInput {
        sku: Some(row_text(row, "sku").unwrap_or_default().to_string()),
        name: row_text(row, "name").unwrap_or_default().to_string(),
        uom: Some(row_text(row, "uom").unwrap_or("pcs").to_string()),
        default_cost: Some(row_text(row, "defaultCost").unwrap_or("0").to_string()),
        sell_price: None,
        min_qty: None,
        efaktur_opt: None,
        efaktur_code: None,
        efaktur_unit: None,
        item_type: None,
        expense_account_id: None,
        barcode: None,
        created_by_user_id: ctx_actor.map(str::to_string),
    }
}

fn insert_failure_reason(message: &str) -> String {
    if let Some(rest) = message
        .strip_prefix("customer_code_exists: ")
        .or_else(|| message.strip_prefix("supplier_code_exists: "))
    {
        return format!("code: \"{rest}\" already exists");
    }
    if message
        .to_ascii_lowercase()
        .contains("unique constraint failed: items.sku")
    {
        return "sku: already exists".to_string();
    }
    message.to_string()
}

fn formula_escape_regex() -> &'static fancy_regex::Regex {
    static FORMULA: OnceLock<fancy_regex::Regex> = OnceLock::new();
    FORMULA.get_or_init(|| {
        fancy_regex::Regex::new(r"^(?![+-]?\d+(?:[.,]\d+)*$)[=+\-@\t\r]").expect("formula regex")
    })
}

fn stringify_value(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        Value::Bool(boolean) => boolean.to_string(),
        Value::Number(number) => {
            if let Some(integer) = number.as_i64() {
                integer.to_string()
            } else {
                jsfmt::js_number_to_string(number.as_f64().unwrap_or(0.0)) // REAL: src/main/import/pipeline.ts:479
            }
        }
        Value::Array(items) => items
            .iter()
            .map(stringify_value)
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

fn escape_formula(value: &str) -> (String, bool) {
    let has_leading_character = value.starts_with(['=', '+', '-', '@', '\t', '\r']);
    if has_leading_character && formula_escape_regex().is_match(value).unwrap_or(false) {
        (format!("'{value}"), true)
    } else {
        (value.to_string(), false)
    }
}

fn csv_field(value: &str, force_quote: bool) -> String {
    let needs_quotes = force_quote
        || value.contains([',', '"', '\r', '\n'])
        || value.starts_with(' ')
        || value.ends_with(' ');
    if needs_quotes {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value.to_string()
    }
}

fn write_failed_csv(
    data_dir: &Path,
    run_id: &str,
    failed: &[FailedRow],
) -> Result<PathBuf, String> {
    let mut raw_keys: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for row in failed {
        for key in row.raw.keys() {
            if seen.insert(key.clone()) {
                raw_keys.push(key.clone());
            }
        }
    }
    let mut fields = vec!["row_index".to_string(), "reason".to_string()];
    fields.extend(raw_keys.iter().cloned());
    let mut lines = Vec::with_capacity(failed.len() + 1);
    lines.push(
        fields
            .iter()
            .map(|field| csv_field(field, false))
            .collect::<Vec<_>>()
            .join(","),
    );
    for row in failed {
        let (row_index, row_index_quoted) = escape_formula(&row.row_index.to_string());
        let (reason, reason_quoted) = escape_formula(&row.reason);
        let mut record = vec![
            csv_field(&row_index, row_index_quoted),
            csv_field(&reason, reason_quoted),
        ];
        for key in &raw_keys {
            let value = row.raw.get(key).map(stringify_value).unwrap_or_default();
            let (value, quoted) = escape_formula(&value);
            record.push(csv_field(&value, quoted));
        }
        lines.push(record.join(","));
    }
    let directory = data_dir.join("imports");
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    let path = directory.join(format!("{run_id}-failed.csv"));
    fs::write(&path, lines.join("\r\n")).map_err(|error| error.to_string())?;
    Ok(path)
}

fn run(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let Some(token) = string_field(payload, "fileToken") else {
        return error_with_run(
            "IMPORT_FILE_READ_ERROR",
            UNKNOWN_TOKEN_MESSAGE.to_string(),
            "none",
        );
    };
    let Some(path) = resolve_picked(token, core.now_ms()) else {
        return error_with_run(
            "IMPORT_FILE_READ_ERROR",
            UNKNOWN_TOKEN_MESSAGE.to_string(),
            "none",
        );
    };
    let Some(entity) = entity_from_payload(payload) else {
        return error_with_run(
            "IMPORT_FILE_READ_ERROR",
            UNKNOWN_TOKEN_MESSAGE.to_string(),
            "none",
        );
    };
    let format = match parse::detect_format(&path) {
        Ok(format) => format,
        Err(message) => {
            return error_with_run("IMPORT_FILE_READ_ERROR", message, "unknown");
        }
    };
    let (rows, row_errors) = match parse::parse_file(&path, format, None) {
        Ok(parsed) => parsed,
        Err(message) => {
            return error_with_run("IMPORT_FILE_READ_ERROR", message, "unknown");
        }
    };
    let run_id = nanoid::nanoid!();
    let mapping = mapping_from_payload(payload);
    let dry_run = payload
        .get("dryRun")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut failed: Vec<FailedRow> = Vec::new();
    let mut valid: Vec<ValidRow> = Vec::new();
    for (index, raw_row) in rows.iter().enumerate() {
        let row_index = index + 1;
        let mapped = parse::apply_mapping(raw_row, &mapping);
        if let Some(Some(parse_error)) = row_errors.get(index) {
            failed.push(FailedRow {
                row_index,
                reason: format!("unreadable row: {parse_error}"),
                raw: mapped,
            });
            continue;
        }
        match rows::validate_row(entity, &mapped) {
            Ok(parsed) => valid.push(ValidRow {
                row_index,
                parsed,
                raw: mapped,
            }),
            Err(reason) => failed.push(FailedRow {
                row_index,
                reason,
                raw: mapped,
            }),
        }
    }
    let mut rows_ok = 0usize;
    let mut transaction_failure: Option<String> = None;
    if !valid.is_empty() {
        let mut transaction = match core.conn.unchecked_transaction() {
            Ok(transaction) => transaction,
            Err(error) => {
                return error_with_run("IMPORT_TRANSACTION_FAILED", error.to_string(), &run_id)
            }
        };
        for row in &valid {
            let outcome = (|| -> Result<(), String> {
                let savepoint = transaction.savepoint().map_err(|error| error.to_string())?;
                insert_row(&savepoint, entity, &row.parsed, ctx_actor, core.now())?;
                savepoint.commit().map_err(|error| error.to_string())
            })();
            match outcome {
                Ok(()) => rows_ok += 1,
                Err(reason) => failed.push(FailedRow {
                    row_index: row.row_index,
                    reason,
                    raw: row.raw.clone(),
                }),
            }
        }
        let finished = if dry_run {
            transaction.rollback()
        } else {
            transaction.commit()
        };
        if let Err(error) = finished {
            transaction_failure = Some(error.to_string());
        }
    }
    if let Some(message) = transaction_failure {
        return error_with_run("IMPORT_TRANSACTION_FAILED", message, &run_id);
    }
    failed.sort_by_key(|row| row.row_index);
    let failed_csv = if failed.is_empty() {
        None
    } else {
        let Some(data_dir) = core.data_dir.clone() else {
            return error_with_run(
                "IMPORT_FILE_READ_ERROR",
                "the data folder is not configured".to_string(),
                "unknown",
            );
        };
        match write_failed_csv(&data_dir, &run_id, &failed) {
            Ok(path) => Some(path.display().to_string()),
            Err(message) => {
                return error_with_run("IMPORT_TRANSACTION_FAILED", message, &run_id);
            }
        }
    };
    let failed_rows: Vec<Value> = failed
        .iter()
        .map(|row| {
            json!({
                "rowIndex": row.row_index,
                "reason": row.reason,
                "raw": Value::Object(row.raw.clone()),
            })
        })
        .collect();
    let mut response = Map::new();
    response.insert("ok".to_string(), Value::Bool(true));
    response.insert("runId".to_string(), Value::String(run_id));
    response.insert("rowsTotal".to_string(), json!(rows.len()));
    response.insert("rowsOk".to_string(), json!(rows_ok));
    response.insert("rowsFailed".to_string(), json!(failed.len()));
    response.insert("failedRows".to_string(), Value::Array(failed_rows));
    if let Some(path) = failed_csv {
        response.insert("failedCsvPath".to_string(), Value::String(path));
    }
    response.insert("dryRun".to_string(), Value::Bool(dry_run));
    Value::Object(response)
}
