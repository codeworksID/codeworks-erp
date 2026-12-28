//! `offsite:*` channel handlers and the post-snapshot copy hook.
//!
//! Every handler answers the same envelope the TypeScript app does:
//! `{"ok":true, ...}` or `{"ok":false,"code":..,"message":..}`. The admin
//! policy lives in the gate (`channels.json`), never here.

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::OptionalExtension;
use serde_json::{json, Map, Value};

use crate::dispatch::Core;
use crate::offsite::{self, OffsiteError};
use crate::settings;
use crate::{audit, guard, restore};

use audit::Entry;

/// Settings key holding the chosen folder.
const OFFSITE_DIR_SETTING: &str = "backup.offsite.dir";

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let result = match channel {
        "offsite:getStatus" => get_status(core),
        "offsite:pickFolder" => pick_folder(core),
        "offsite:configure" => configure(core, payload, ctx_actor),
        "offsite:disable" => disable(core, ctx_actor),
        "offsite:copyNow" => copy_now(core, ctx_actor),
        "offsite:pickBackupFile" => pick_backup_file(core),
        "offsite:restoreFromFile" => restore_from_file(core, payload, ctx_actor),
        _ => return guard::internal_error("unknown offsite channel"),
    };
    envelope(result)
}

fn envelope(result: Result<Map<String, Value>, OffsiteError>) -> Value {
    match result {
        Ok(map) => {
            let mut out = Map::new();
            out.insert("ok".to_string(), Value::Bool(true));
            out.extend(map);
            Value::Object(out)
        }
        Err(error) => json!({
            "ok": false,
            "code": error.code,
            "message": error.message,
        }),
    }
}

fn failed(error: impl std::fmt::Display) -> OffsiteError {
    OffsiteError {
        code: "OFFSITE_FAILED",
        message: error.to_string(),
    }
}

fn refused(code: &'static str, message: &str) -> OffsiteError {
    OffsiteError {
        code,
        message: message.to_string(),
    }
}

fn data_dir(core: &Core) -> Option<PathBuf> {
    core.data_dir.clone()
}

/// The `backup.offsite.dir` row, `None` when absent, NULL or empty.
fn folder(core: &Core) -> Option<String> {
    core.conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?",
            [OFFSITE_DIR_SETTING],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .ok()
        .flatten()
        .flatten()
        .filter(|value| !value.is_empty())
}

fn status(core: &Core) -> Map<String, Value> {
    let folder = folder(core);
    let data = data_dir(core);
    let has_password = data
        .as_deref()
        .is_some_and(|dir| offsite::has_recovery_password(core.host.as_ref(), dir));
    let last = data
        .as_deref()
        .and_then(offsite::read_last_result)
        .unwrap_or(Value::Null);
    let copies: Vec<Value> = match &folder {
        Some(dir) => offsite::list_copies(Path::new(dir))
            .into_iter()
            .take(30)
            .map(|copy| {
                json!({
                    "name": copy.name,
                    "sizeBytes": copy.size_bytes,
                    "createdAt": copy.created_at,
                })
            })
            .collect(),
        None => Vec::new(),
    };
    let suggestions: Vec<Value> = offsite::suggested_folders()
        .into_iter()
        .map(|(provider, path)| json!({ "provider": provider, "path": path }))
        .collect();

    let mut out = Map::new();
    out.insert("folder".to_string(), json!(folder));
    out.insert("hasPassword".to_string(), Value::Bool(has_password));
    out.insert("last".to_string(), last);
    out.insert("copies".to_string(), Value::Array(copies));
    out.insert("suggestions".to_string(), Value::Array(suggestions));
    out
}

fn get_status(core: &Core) -> Result<Map<String, Value>, OffsiteError> {
    let mut out = Map::new();
    out.insert("status".to_string(), Value::Object(status(core)));
    Ok(out)
}

fn pick_folder(core: &mut Core) -> Result<Map<String, Value>, OffsiteError> {
    let path = core
        .host
        .pick_folder()
        .map(|path| path.to_string_lossy().into_owned());
    let mut out = Map::new();
    out.insert("path".to_string(), json!(path));
    Ok(out)
}

fn configure(
    core: &mut Core,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Result<Map<String, Value>, OffsiteError> {
    let folder = payload
        .get("folder")
        .and_then(Value::as_str)
        .ok_or_else(|| refused("OFFSITE_FAILED", "folder is required"))?
        .to_string();
    let dir = data_dir(core).ok_or_else(|| failed("data folder is not configured"))?;

    offsite::assert_writable_folder(Path::new(&folder))?;
    match payload.get("password").and_then(Value::as_str) {
        Some(password) => {
            offsite::set_recovery_password(core.host.as_ref(), &dir, password)?;
        }
        None => {
            if !offsite::has_recovery_password(core.host.as_ref(), &dir) {
                return Err(refused("NOT_CONFIGURED", "Set a recovery password first"));
            }
        }
    }
    settings::set_setting(
        &core.conn,
        core.now(),
        ctx_actor,
        OFFSITE_DIR_SETTING,
        Some(&folder),
    )
    .map_err(failed)?;

    let mut out = Map::new();
    out.insert("status".to_string(), Value::Object(status(core)));
    Ok(out)
}

fn disable(core: &mut Core, ctx_actor: Option<&str>) -> Result<Map<String, Value>, OffsiteError> {
    settings::set_setting(&core.conn, core.now(), ctx_actor, OFFSITE_DIR_SETTING, None)
        .map_err(failed)?;
    if let Some(dir) = data_dir(core) {
        offsite::clear_recovery_password(&dir);
    }
    Ok(Map::new())
}

fn copy_now(core: &mut Core, ctx_actor: Option<&str>) -> Result<Map<String, Value>, OffsiteError> {
    let folder =
        folder(core).ok_or_else(|| refused("NOT_CONFIGURED", "Choose a backup folder first"))?;
    let data = data_dir(core).ok_or_else(|| failed("backups are not configured"))?;
    let now = core.now();
    let meta = core.create_snapshot("manual").map_err(failed)?;
    let file = offsite::copy_snapshot_offsite(
        core.host.as_ref(),
        &data,
        Path::new(&folder),
        Path::new(&meta.path),
        now,
    )?;
    let file = file.to_string_lossy().into_owned();
    audit::write(
        &core.conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "backup",
            entity_id: &file,
            action: "backup",
            before: None,
            after: Some(json!({ "path": meta.path, "offsite": file })),
        },
    )
    .map_err(failed)?;

    let mut out = Map::new();
    out.insert("file".to_string(), json!(file));
    Ok(out)
}

fn pick_backup_file(core: &mut Core) -> Result<Map<String, Value>, OffsiteError> {
    let Some(path) = core.host.pick_backup_file() else {
        let mut out = Map::new();
        out.insert("name".to_string(), Value::Null);
        out.insert("createdAt".to_string(), Value::Null);
        return Ok(out);
    };
    let bytes = fs::read(&path).map_err(failed)?;
    let header = offsite::read_backup_header(&bytes)?;
    let text = path.to_string_lossy().into_owned();
    let name = text
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(text.as_str())
        .to_string();
    core.picked_backup_file = Some(path);

    let mut out = Map::new();
    out.insert("name".to_string(), json!(name));
    out.insert("createdAt".to_string(), json!(header.created_at));
    Ok(out)
}

fn restore_from_file(
    core: &mut Core,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Result<Map<String, Value>, OffsiteError> {
    let password = payload
        .get("password")
        .and_then(Value::as_str)
        .ok_or_else(|| failed("password is required"))?;
    let Some(picked) = core.picked_backup_file.clone() else {
        return Err(refused("NOT_A_BACKUP", "Choose a backup file first"));
    };
    let (_, backups_dir) = core
        .backup_dirs()
        .ok_or_else(|| failed("backups are not configured"))?;
    let name = offsite::import_backup(&picked, password, &backups_dir, core.now())?;
    restore::request_by_name(core, &name, ctx_actor).map_err(failed)?;
    core.picked_backup_file = None;
    Ok(Map::new())
}

/// Copy a fresh snapshot off-site when a folder and sealed key are set.
///
/// The manual and the nightly backup call this; the outcome is recorded in
/// `offsite-last.json` for the Backup page.
pub fn copy_after_snapshot(core: &mut Core, snapshot_zip: &Path) {
    let Some(data) = data_dir(core) else {
        return;
    };
    let Some(folder) = folder(core) else {
        return;
    };
    if !offsite::has_recovery_password(core.host.as_ref(), &data) {
        return;
    }
    let _ = offsite::copy_snapshot_offsite(
        core.host.as_ref(),
        &data,
        Path::new(&folder),
        snapshot_zip,
        core.now(),
    );
}
