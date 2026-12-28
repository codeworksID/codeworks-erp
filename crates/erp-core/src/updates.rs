//! `updates:*` channels: the shell updater's state and restart-to-install.
//!
//! Mirrors `src/main/updater.ts` (design D11). The host owns the updater
//! (Electron's electron-updater, Tauri's tauri-plugin-updater); the core only
//! reads its state and asks it to install. A host without an updater answers
//! `("disabled", None)` and rejects install, which is what the bridge and the
//! headless host do.

use serde_json::{json, Value};

use crate::dispatch::Core;
use crate::guard;

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    _payload: &Value,
    _ctx_actor: Option<&str>,
) -> Value {
    match channel {
        "updates:getStatus" => status(core),
        "updates:install" => install(core),
        _ => guard::internal_error("unknown updates channel"),
    }
}

/// `{ ok:true, state, version }` straight from the host.
fn status(core: &mut Core) -> Value {
    let (state, version) = core.host.update_status();
    json!({ "ok": true, "state": state, "version": version })
}

/// Only a downloaded (ready) update can be installed; anything else is
/// `UPDATE_NOT_READY` and changes nothing.
fn install(core: &mut Core) -> Value {
    let (state, _version) = core.host.update_status();
    if state != "ready" {
        return json!({
            "ok": false,
            "code": "UPDATE_NOT_READY",
            "message": "No update is ready to install",
        });
    }
    match core.host.install_update() {
        Ok(()) => json!({ "ok": true }),
        Err(message) => json!({
            "ok": false,
            "code": "UPDATE_INSTALL_FAILED",
            "message": message,
        }),
    }
}
