//! `attachments:*` channel handlers.
//!
//! Mirrors `src/main/attachments/service.ts`: the picker runs here, the
//! chosen file is copied into `<data>/attachments/<uuid>.<ext>` before the
//! row is inserted (and removed again when the insert fails), listing is
//! newest first, and delete is allowed for an admin or the uploader.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use crate::audit::{self, Entry};
use crate::dispatch::Core;
use crate::expenses;
use crate::guard;
use crate::host::FileFilter;
use crate::hr;

/// Hard cap for one attachment.
const MAX_ATTACHMENT_BYTES: u64 = 10 * 1024 * 1024;

/// Bytes inspected for the content signature.
const HEAD_BYTES: usize = 16;

fn error(code: &str, message: String) -> Value {
    json!({ "ok": false, "code": code, "message": message })
}

fn mime_for(ext: &str) -> Option<&'static str> {
    match ext {
        "pdf" => Some("application/pdf"),
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "xlsx" => Some("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
        "docx" => Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
        "csv" => Some("text/csv"),
        _ => None,
    }
}

/// Content signature check for the extension (renamed files are refused).
fn matches_signature(ext: &str, head: &[u8]) -> bool {
    let starts_with = |sig: &[u8]| head.starts_with(sig);
    match ext {
        "pdf" => starts_with(b"%PDF"),
        "png" => starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        "jpg" | "jpeg" => starts_with(&[0xff, 0xd8, 0xff]),
        "webp" => starts_with(b"RIFF") && head.get(8..12) == Some(&b"WEBP"[..]),
        "xlsx" | "docx" => starts_with(&[0x50, 0x4b, 0x03, 0x04]),
        "csv" => !head.contains(&0),
        _ => false,
    }
}

fn uuid_v4() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = hex::encode(bytes);
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

struct Row {
    id: String,
    entity: String,
    entity_id: String,
    file_name: String,
    stored_name: String,
    mime: Option<String>,
    size_bytes: i64,
    created_by_user_id: Option<String>,
    created_at: i64,
}

fn to_attachment(row: &Row) -> Value {
    json!({
        "id": row.id,
        "entity": row.entity,
        "entityId": row.entity_id,
        "fileName": row.file_name,
        "mime": row.mime,
        "sizeBytes": row.size_bytes,
        "createdByUserId": row.created_by_user_id,
        "createdAt": row.created_at,
    })
}

fn read_row(core: &Core, id: &str) -> rusqlite::Result<Option<Row>> {
    core.conn
        .query_row(
            "SELECT id, entity, entity_id, file_name, stored_name, mime, size_bytes, \
             created_by_user_id, created_at FROM attachments WHERE id = ?",
            params![id],
            |row| {
                Ok(Row {
                    id: row.get(0)?,
                    entity: row.get(1)?,
                    entity_id: row.get(2)?,
                    file_name: row.get(3)?,
                    stored_name: row.get(4)?,
                    mime: row.get(5)?,
                    size_bytes: row.get(6)?,
                    created_by_user_id: row.get(7)?,
                    created_at: row.get(8)?,
                })
            },
        )
        .optional()
}

fn attachments_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("attachments")
}

fn stored_path(data_dir: &Path, stored_name: &str) -> Option<PathBuf> {
    // `^[0-9a-f-]{36}\.(pdf|png|jpg|jpeg|webp|xlsx|docx|csv)$` — a stored copy
    // never carries a separator, so it cannot escape the attachments folder.
    let (stem, ext) = stored_name.rsplit_once('.')?;
    let stem_ok = stem.len() == 36
        && stem
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-');
    let ext_ok = matches!(
        ext,
        "pdf" | "png" | "jpg" | "jpeg" | "webp" | "xlsx" | "docx" | "csv"
    );
    if !stem_ok || !ext_ok {
        return None;
    }
    Some(attachments_dir(data_dir).join(stored_name))
}

fn payload_string<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload.get(key).and_then(Value::as_str)
}

const CLAIM_ENTITY: &str = "expense_claim";

/// Receipts on an expense claim are only for those who may see the claim;
/// other documents keep their channel's own gate. Answers the claim's status.
fn claim_target(
    core: &Core,
    entity: &str,
    entity_id: &str,
    actor: Option<&str>,
) -> Result<Option<String>, Value> {
    if entity != CLAIM_ENTITY {
        return Ok(None);
    }
    match expenses::visible_claim_status(&core.conn, actor, entity_id) {
        Ok(Some(status)) => Ok(Some(status)),
        Ok(None) => Err(error(
            "ATTACHMENT_NOT_FOUND",
            format!("attachment_target_not_found: {entity_id}"),
        )),
        Err(failure) => Err(failure.envelope()),
    }
}

/// The attachment, unless it hangs on a claim the caller may not see.
fn visible_row(core: &Core, id: &str, actor: Option<&str>) -> Result<Row, Value> {
    let not_found = || {
        error(
            "ATTACHMENT_NOT_FOUND",
            format!("attachment_not_found: {id}"),
        )
    };
    let row = read_row(core, id)
        .map_err(|err| guard::internal_error(&err.to_string()))?
        .ok_or_else(not_found)?;
    if row.entity == CLAIM_ENTITY {
        let status = expenses::visible_claim_status(&core.conn, actor, &row.entity_id)
            .map_err(|failure| failure.envelope())?;
        status.ok_or_else(not_found)?;
    }
    Ok(row)
}

fn list(core: &Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let (Some(entity), Some(entity_id)) = (
        payload_string(payload, "entity"),
        payload_string(payload, "entityId"),
    ) else {
        return guard::internal_error("attachment target missing");
    };
    if let Err(refusal) = claim_target(core, entity, entity_id, ctx_actor) {
        return refusal;
    }
    let mut statement = match core.conn.prepare(
        "SELECT id, entity, entity_id, file_name, stored_name, mime, size_bytes, \
         created_by_user_id, created_at FROM attachments \
         WHERE entity = ? AND entity_id = ? ORDER BY created_at DESC, rowid DESC",
    ) {
        Ok(statement) => statement,
        Err(err) => return guard::internal_error(&err.to_string()),
    };
    let rows = statement.query_map(params![entity, entity_id], |row| {
        Ok(Row {
            id: row.get(0)?,
            entity: row.get(1)?,
            entity_id: row.get(2)?,
            file_name: row.get(3)?,
            stored_name: row.get(4)?,
            mime: row.get(5)?,
            size_bytes: row.get(6)?,
            created_by_user_id: row.get(7)?,
            created_at: row.get(8)?,
        })
    });
    let mut attachments = Vec::new();
    match rows {
        Ok(iter) => {
            for row in iter {
                match row {
                    Ok(row) => attachments.push(to_attachment(&row)),
                    Err(err) => return guard::internal_error(&err.to_string()),
                }
            }
        }
        Err(err) => return guard::internal_error(&err.to_string()),
    }
    json!({ "ok": true, "attachments": attachments })
}

fn add(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let (Some(entity), Some(entity_id)) = (
        payload_string(payload, "entity"),
        payload_string(payload, "entityId"),
    ) else {
        return guard::internal_error("attachment target missing");
    };
    match claim_target(core, entity, entity_id, ctx_actor) {
        Err(refusal) => return refusal,
        Ok(Some(status)) if status != "draft" && status != "submitted" => {
            match hr::is_admin(&core.conn, ctx_actor) {
                Ok(true) => {}
                Ok(false) => return error("ATTACHMENT_FORBIDDEN", "claim_locked".to_string()),
                Err(err) => return guard::internal_error(&err.to_string()),
            }
        }
        Ok(_) => {}
    }
    let Some(data_dir) = core.data_dir.clone() else {
        return guard::internal_error("the data folder is not configured");
    };

    let filters = [FileFilter {
        name: "Documents".to_string(),
        extensions: ["pdf", "png", "jpg", "jpeg", "webp", "xlsx", "docx", "csv"]
            .iter()
            .map(|ext| (*ext).to_string())
            .collect(),
    }];
    let Some(source) = core.host.pick_open_file(&filters) else {
        return error("ATTACHMENT_CANCELLED", "no file selected".to_string());
    };

    let ext = source
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    let Some(mime) = mime_for(&ext) else {
        return error(
            "ATTACHMENT_TYPE_NOT_ALLOWED",
            format!("file type not allowed: .{ext}"),
        );
    };

    let metadata = match fs::metadata(&source) {
        Ok(metadata) => metadata,
        Err(err) => return guard::internal_error(&err.to_string()),
    };
    if !metadata.is_file() {
        return error("ATTACHMENT_NOT_FOUND", "not a regular file".to_string());
    }
    if metadata.len() > MAX_ATTACHMENT_BYTES {
        return error(
            "ATTACHMENT_TOO_LARGE",
            format!("file exceeds {MAX_ATTACHMENT_BYTES} bytes"),
        );
    }

    let mut head = Vec::with_capacity(HEAD_BYTES);
    match fs::File::open(&source) {
        Ok(mut file) => {
            if let Err(err) = file.by_ref().take(HEAD_BYTES as u64).read_to_end(&mut head) {
                return guard::internal_error(&err.to_string());
            }
        }
        Err(err) => return guard::internal_error(&err.to_string()),
    }
    if !matches_signature(&ext, &head) {
        return error(
            "ATTACHMENT_TYPE_NOT_ALLOWED",
            format!("file content does not match .{ext}"),
        );
    }

    let dir = attachments_dir(&data_dir);
    if let Err(err) = fs::create_dir_all(&dir) {
        return guard::internal_error(&err.to_string());
    }
    let stored_name = format!("{}.{}", uuid_v4(), ext);
    let destination = dir.join(&stored_name);
    if let Err(err) = fs::copy(&source, &destination) {
        return guard::internal_error(&err.to_string());
    }

    let id = uuid_v4();
    let now = core.now();
    let file_name = source
        .file_name()
        .map(|name| name.to_string_lossy().chars().take(255).collect::<String>())
        .unwrap_or_default();
    let audit_file_name = source
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let size_bytes = i64::try_from(metadata.len()).unwrap_or(i64::MAX);

    let inserted = (|| -> Result<(), String> {
        let transaction = core
            .conn
            .unchecked_transaction()
            .map_err(|err| err.to_string())?;
        transaction
            .execute(
                "INSERT INTO attachments (id, entity, entity_id, file_name, stored_name, mime, \
                 size_bytes, created_by_user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    id,
                    entity,
                    entity_id,
                    file_name,
                    stored_name,
                    mime,
                    size_bytes,
                    ctx_actor,
                    now
                ],
            )
            .map_err(|err| err.to_string())?;
        audit::write(
            &transaction,
            now,
            ctx_actor,
            Entry {
                actor: None,
                entity: "attachment",
                entity_id: &id,
                action: "create",
                before: None,
                after: Some(json!({
                    "entity": entity,
                    "entityId": entity_id,
                    "fileName": audit_file_name,
                    "sizeBytes": size_bytes,
                })),
            },
        )
        .map_err(|err| err.to_string())?;
        transaction.commit().map_err(|err| err.to_string())
    })();
    if let Err(err) = inserted {
        let _ = fs::remove_file(&destination);
        return guard::internal_error(&err.to_string());
    }

    json!({
        "ok": true,
        "attachment": {
            "id": id,
            "entity": entity,
            "entityId": entity_id,
            "fileName": file_name,
            "mime": mime,
            "sizeBytes": size_bytes,
            "createdByUserId": ctx_actor,
            "createdAt": now,
        }
    })
}

fn open(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let Some(id) = payload_string(payload, "id") else {
        return guard::internal_error("attachment id missing");
    };
    let row = match visible_row(core, id, ctx_actor) {
        Ok(row) => row,
        Err(refusal) => return refusal,
    };
    let Some(data_dir) = core.data_dir.clone() else {
        return guard::internal_error("the data folder is not configured");
    };
    let Some(full) = stored_path(&data_dir, &row.stored_name) else {
        return error("ATTACHMENT_FORBIDDEN", "invalid stored name".to_string());
    };
    if !full.exists() {
        return error("ATTACHMENT_NOT_FOUND", "stored file missing".to_string());
    }
    let message = core.host.open_path(&full);
    if message.is_empty() {
        json!({ "ok": true })
    } else {
        error("ATTACHMENT_OPEN_FAILED", message)
    }
}

fn delete(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let Some(id) = payload_string(payload, "id") else {
        return guard::internal_error("attachment id missing");
    };
    let row = match visible_row(core, id, ctx_actor) {
        Ok(row) => row,
        Err(refusal) => return refusal,
    };
    let Some(data_dir) = core.data_dir.clone() else {
        return guard::internal_error("the data folder is not configured");
    };
    let role = match ctx_actor {
        Some(actor) => core
            .conn
            .query_row(
                "SELECT role FROM users WHERE id = ?",
                params![actor],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .unwrap_or(None),
        None => None,
    };
    let is_admin = role.as_deref() == Some("admin");
    let is_uploader = ctx_actor.is_some() && row.created_by_user_id.as_deref() == ctx_actor;
    if !is_admin && !is_uploader {
        return error(
            "ATTACHMENT_FORBIDDEN",
            "only an admin or the uploader may delete".to_string(),
        );
    }
    let Some(full) = stored_path(&data_dir, &row.stored_name) else {
        return error("ATTACHMENT_FORBIDDEN", "invalid stored name".to_string());
    };

    let now = core.now();
    let deleted = (|| -> Result<(), String> {
        let transaction = core
            .conn
            .unchecked_transaction()
            .map_err(|err| err.to_string())?;
        transaction
            .execute("DELETE FROM attachments WHERE id = ?", params![id])
            .map_err(|err| err.to_string())?;
        audit::write(
            &transaction,
            now,
            ctx_actor,
            Entry {
                actor: None,
                entity: "attachment",
                entity_id: &row.id,
                action: "delete",
                before: Some(to_attachment(&row)),
                after: None,
            },
        )
        .map_err(|err| err.to_string())?;
        transaction.commit().map_err(|err| err.to_string())
    })();
    if let Err(err) = deleted {
        return guard::internal_error(&err.to_string());
    }
    let _ = fs::remove_file(&full);
    json!({ "ok": true })
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    match channel {
        "attachments:add" => add(core, payload, ctx_actor),
        "attachments:list" => list(core, payload, ctx_actor),
        "attachments:open" => open(core, payload, ctx_actor),
        "attachments:delete" => delete(core, payload, ctx_actor),
        _ => guard::internal_error("not wired"),
    }
}
