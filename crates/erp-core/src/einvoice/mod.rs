//! E-invoicing (plan e-invoicing): identity, rules, UBL files and channel handlers.

pub(crate) mod build;
pub mod codes;
pub mod config;
pub(crate) mod export;
mod national;
mod ubl;
mod validate;

use serde_json::{json, Value};

use crate::dispatch::Core;

/// Channel entry point.
pub fn handle(core: &mut Core, channel: &str, payload: &Value, actor: Option<&str>) -> Value {
    let now = core.now();
    let result = match channel {
        "einvoice:getConfig" => {
            config::get_config(&core.conn).map(|config| json!({ "ok": true, "config": config }))
        }
        "einvoice:setConfig" => config::set_config(&core.conn, now, actor, payload)
            .map(|config| json!({ "ok": true, "config": config })),
        "einvoice:getPartySettings" => {
            let customer_id = payload
                .get("customerId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            config::get_party_settings(&core.conn, customer_id)
                .map(|settings| json!({ "ok": true, "settings": settings }))
        }
        "einvoice:setPartySettings" => config::set_party_settings(&core.conn, now, actor, payload)
            .map(|settings| json!({ "ok": true, "settings": settings })),
        "einvoice:validate" => export::check(&core.conn, payload),
        "einvoice:export" => export::export(core, now, actor, payload),
        _ => return crate::guard::internal_error("unknown einvoice channel"),
    };
    match result {
        Ok(value) => value,
        Err(error) => error.envelope(),
    }
}
