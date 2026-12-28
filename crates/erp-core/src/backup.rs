//! `backup:*` channel handlers: snapshot, list and prune.

use std::path::Path;

use serde_json::{json, Value};

use crate::audit::{self, Entry};
use crate::dispatch::Core;
use crate::guard;
use crate::offsite_channels;
use crate::snapshot;
use crate::validate;

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    match channel {
        "backup:createNow" => create_now(core, ctx_actor),
        "backup:list" => list(core),
        "backup:prune" => prune(core, payload, ctx_actor),
        _ => guard::internal_error("unknown backup channel"),
    }
}

fn failure(err: &crate::error::CoreError) -> Value {
    json!({ "ok": false, "reason": err.to_string() })
}

fn create_now(core: &mut Core, ctx_actor: Option<&str>) -> Value {
    let now = core.now();
    let meta = match core.create_snapshot("manual") {
        Ok(meta) => meta,
        Err(err) => return failure(&err),
    };
    if let Err(err) = audit::write(
        &core.conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "backup",
            entity_id: &meta.path,
            action: "backup",
            before: None,
            after: Some(json!({
                "path": meta.path,
                "sizeBytes": meta.size_bytes,
                "sha256": meta.sha256,
            })),
        },
    ) {
        return failure(&err);
    }
    offsite_channels::copy_after_snapshot(core, Path::new(&meta.path));
    json!({ "ok": true, "meta": meta.to_json() })
}

fn list(core: &Core) -> Value {
    let Some((_, backups_dir)) = core.backup_dirs() else {
        return json!({ "ok": true, "snapshots": [] });
    };
    let snapshots: Vec<Value> = snapshot::list_snapshots(&backups_dir, None)
        .iter()
        .map(snapshot::SnapshotMeta::to_json)
        .collect();
    json!({ "ok": true, "snapshots": snapshots })
}

fn prune(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let Some((_, backups_dir)) = core.backup_dirs() else {
        return json!({ "ok": false, "reason": "backups are not configured" });
    };
    let keep = payload
        .get("keep")
        .and_then(validate::json_integer)
        .unwrap_or(7) as usize;
    let deleted = snapshot::prune_snapshots(&backups_dir, keep, None);
    if !deleted.is_empty() {
        let written = audit::write(
            &core.conn,
            core.now(),
            ctx_actor,
            Entry {
                actor: None,
                entity: "backup",
                entity_id: &deleted.len().to_string(),
                action: "backup",
                before: None,
                after: Some(json!({ "deleted": &deleted, "keep": keep })),
            },
        );
        if let Err(err) = written {
            return failure(&err);
        }
    }
    json!({ "ok": true, "deleted": deleted })
}
