//! Channel policy guards.
//!
//! Every envelope is built here so `Core::invoke` only has to decide which
//! check failed. Messages contain the channel name and nothing from the
//! payload.

use serde_json::{json, Value};

use crate::manifest::Policy;
use crate::session::Bound;

/// `{ ok:false, code, reason, message }` in that key order.
fn auth_error(code: &str, message: String) -> Value {
    json!({
        "ok": false,
        "code": code,
        "reason": code,
        "message": message,
    })
}

/// Sender frame is not the app's own top-level page.
pub fn untrusted_sender(channel: &str) -> Value {
    auth_error(
        "FORBIDDEN",
        format!("Untrusted IPC sender for \"{channel}\""),
    )
}

/// Sender is an iframe inside the app page.
pub fn subframe_sender(channel: &str) -> Value {
    auth_error(
        "FORBIDDEN",
        format!("IPC from a sub-frame is not allowed for \"{channel}\""),
    )
}

/// Channel name outside the generated manifest.
pub fn unknown_channel(channel: &str) -> Value {
    json!({
        "ok": false,
        "code": "IPC_UNKNOWN_CHANNEL",
        "message": format!("Unknown IPC channel \"{channel}\""),
    })
}

/// No live session bound to the calling window.
pub fn unauthenticated(channel: &str) -> Value {
    auth_error(
        "UNAUTHENTICATED",
        format!("Sign in required for \"{channel}\""),
    )
}

/// Signed in, but the channel requires an administrator.
pub fn admin_required(channel: &str) -> Value {
    auth_error(
        "FORBIDDEN",
        format!("Administrator role required for \"{channel}\""),
    )
}

/// Actions on the whole install (every company's backups, updates, new
/// companies): only an administrator of company 1 may run them.
pub const INSTALL_ADMIN_CHANNELS: [&str; 16] = [
    "backup:createNow",
    "backup:list",
    "backup:prune",
    "restore:lastResult",
    "restore:listPending",
    "restore:request",
    "offsite:configure",
    "offsite:copyNow",
    "offsite:disable",
    "offsite:getStatus",
    "offsite:pickBackupFile",
    "offsite:pickFolder",
    "offsite:restoreFromFile",
    "support:generateBundle",
    "updates:install",
    "companies:create",
];

/// An administrator, but not of the main company.
pub fn home_admin_required(channel: &str) -> Value {
    auth_error(
        "FORBIDDEN",
        format!("Administrator of the main company required for \"{channel}\""),
    )
}

/// The one answer for "no such company", "not a member" and "file missing".
pub fn company_not_found(company_id: i64) -> Value {
    json!({
        "ok": false,
        "code": "COMPANY_NOT_FOUND",
        "message": format!("company_not_found: {company_id}"),
    })
}

/// A channel that exists in the manifest but has no Rust handler yet.
pub fn handler_not_implemented(channel: &str) -> Value {
    json!({
        "ok": false,
        "code": "IPC_HANDLER_NOT_IMPLEMENTED",
        "message": format!("Channel \"{channel}\" is not ported to the Rust backend yet"),
    })
}

/// A handler failed internally.
pub fn internal_error(message: &str) -> Value {
    json!({
        "ok": false,
        "code": "INTERNAL_ERROR",
        "message": message,
    })
}

/// Validation rejection; `detail` names the field and the rule, never a value.
pub fn validation_failed(channel: &str, detail: &str) -> Value {
    json!({
        "ok": false,
        "code": "IPC_VALIDATION_FAILED",
        "message": format!(
            "IPC payload failed schema validation for channel \"{channel}\" ({detail})"
        ),
    })
}

/// The access checks after the channel is known: authentication, then role.
/// Public channels have already skipped this.
pub fn authorize(channel: &str, policy: Policy, actor: Option<&Bound>) -> Result<(), Value> {
    if policy == Policy::Public {
        return Ok(());
    }
    let Some(actor) = actor else {
        return Err(unauthenticated(channel));
    };
    if policy == Policy::Admin && actor.role != "admin" {
        return Err(admin_required(channel));
    }
    if INSTALL_ADMIN_CHANNELS.contains(&channel) && !actor.home_admin {
        return Err(home_admin_required(channel));
    }
    Ok(())
}
