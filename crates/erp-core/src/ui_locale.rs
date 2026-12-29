//! `app:setUiLocale` channel handler (TODO 10).
//!
//! Mirrors `src/main/ui-locale.ts`: the renderer mirrors its UI language into
//! `<dataDir>/ui-locale.json` so the next launch can set Chromium's `--lang`
//! before the window exists. The file is exactly `{"locale":"id"}` (or another
//! of `UI_LOCALES`) with no trailing newline. The
//! payload schema is validated in `validate.rs`; a public channel needs no
//! session.

use std::fs;

use serde_json::{json, Value};

use crate::dispatch::Core;

/// Every language the app speaks; the same list as `src/shared/locales.ts`.
pub(crate) const UI_LOCALES: [&str; 9] = ["en", "id", "es", "pt", "fr", "de", "zh", "ja", "hi"];

const FILE: &str = "ui-locale.json";

/// The language saved next to the data, if it is one the app speaks.
pub fn read(data_dir: &std::path::Path) -> Option<&'static str> {
    let text = fs::read_to_string(data_dir.join(FILE)).ok()?;
    let saved: Value = serde_json::from_str(&text).ok()?;
    let locale = saved.get("locale")?.as_str()?;
    UI_LOCALES.into_iter().find(|known| *known == locale)
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    _ctx_actor: Option<&str>,
) -> Value {
    if channel != "app:setUiLocale" {
        return crate::guard::internal_error("unknown ui locale channel");
    }
    let Some(dir) = core.data_dir.as_ref() else {
        return json!({ "ok": false });
    };
    // Validation already narrowed this to a supported locale; anything else
    // here is still refused rather than written.
    let locale = payload.get("locale").and_then(Value::as_str);
    let Some(locale) = locale.filter(|value| UI_LOCALES.contains(value)) else {
        return json!({ "ok": false });
    };
    let body = format!("{{\"locale\":\"{locale}\"}}");
    match fs::write(dir.join(FILE), body.as_bytes()) {
        Ok(()) => json!({ "ok": true }),
        Err(_) => json!({ "ok": false }),
    }
}
