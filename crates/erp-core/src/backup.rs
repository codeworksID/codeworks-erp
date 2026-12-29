//! `backup:*` channel handlers: snapshot, list and prune.

use std::path::Path;

use serde_json::{json, Value};

use crate::audit::{self, Entry};
use crate::dispatch::Core;
use crate::guard;
use crate::schedule;
use crate::snapshot;
use crate::validate;

pub mod job;

use job::Purpose;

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
    json!({ "ok": false, "reason": snapshot::reason(err) })
}

/// Only takes hold of the books: the dispatcher hands the rest of the work to
/// its caller, and the answer comes from `Core::finish_backup`.
fn create_now(core: &mut Core, ctx_actor: Option<&str>) -> Value {
    match core.begin_backup(Purpose::Manual, ctx_actor) {
        Ok(backup) => core.hand_over(backup),
        Err(error) => failure(&error),
    }
}

fn list(core: &Core) -> Value {
    let Some((data_dir, backups_dir)) = core.backup_dirs() else {
        return json!({ "ok": true, "snapshots": [] });
    };
    let snapshots: Vec<Value> = snapshot::list_snapshots(&backups_dir, None)
        .into_iter()
        .map(|mut meta| {
            meta.missing = snapshot::missing_companies(Path::new(&meta.path));
            meta.to_json()
        })
        .collect();
    let mut answer = json!({ "ok": true, "snapshots": snapshots });
    if let Some(problem) = schedule::problem(&data_dir) {
        answer["problem"] = problem.to_json();
    }
    answer
}

fn prune(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let Some((_, backups_dir)) = core.backup_dirs() else {
        return json!({ "ok": false, "reason": "backups are not configured" });
    };
    let keep = payload
        .get("keep")
        .and_then(validate::json_integer)
        .unwrap_or(7) as usize;
    let deleted = snapshot::prune_snapshots(&backups_dir, keep, None, core.now_ms());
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
