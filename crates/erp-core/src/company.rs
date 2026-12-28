//! `company:*` channels: the single company profile stored as a setting.
//!
//! Mirrors `src/main/company/service.ts`. The profile lives in the
//! `company.profile` settings row as compact JSON with a fixed key order, so
//! a read re-validates it with the same rules `company:update` enforces and
//! falls back to the empty profile whenever the stored text is damaged.

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Map, Value};

use crate::company_db::{self, HOME_COMPANY_ID};
use crate::error::CoreError;
use crate::jsfmt::js_trim;
use crate::{guard, region, settings, validate, Core};

/// The settings row holding the company profile.
const PROFILE_KEY: &str = "company.profile";

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    match channel {
        "company:get" => json!({ "ok": true, "profile": get_profile(core.connection()) }),
        "company:update" => update(core, payload, ctx_actor),
        _ => guard::internal_error("unknown company channel"),
    }
}

/// The stored profile, cleaned and re-validated; any failure is the empty one.
pub(crate) fn get_profile(conn: &Connection) -> Value {
    let stored: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?",
            [PROFILE_KEY],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .ok()
        .flatten()
        .flatten();

    let country = region::effective(conn).country;
    stored
        .as_deref()
        .and_then(|raw| parse_profile(raw, &country))
        .unwrap_or_else(|| empty_profile(&country))
}

/// The profile object with every key set to its empty value. Indonesia has
/// no `taxId` key; anywhere else it follows `email` (design D6).
fn empty_profile(country: &str) -> Value {
    let mut fields = Map::new();
    fields.insert("name".to_string(), json!(""));
    fields.insert("address".to_string(), json!(""));
    fields.insert("phone".to_string(), json!(""));
    fields.insert("email".to_string(), json!(""));
    if country != "ID" {
        fields.insert("taxId".to_string(), json!(""));
    }
    fields.insert("npwp".to_string(), json!(""));
    fields.insert("nitku".to_string(), json!(""));
    fields.insert("logoDataUrl".to_string(), Value::Null);
    Value::Object(fields)
}

/// JSON text -> the cleaned profile, or `None` when any rule fails.
fn parse_profile(raw: &str, country: &str) -> Option<Value> {
    let parsed: Value = serde_json::from_str(raw).ok()?;
    validate::validate("company:update", &parsed).ok()?;
    if country == "ID" {
        indonesian_rules(&parsed).ok()?;
    }
    profile_from(&parsed, country).ok()
}

/// The ID-only NPWP / NITKU format rules (`validate` keeps both plain).
fn indonesian_rules(payload: &Value) -> Result<(), String> {
    match payload.as_object() {
        Some(object) => validate::company_npwp_nitku(object),
        None => Err("payload: not an object".to_string()),
    }
}

/// The cleaned profile: trimmed `name`/`email`, defaults for omitted optionals.
/// Outside Indonesia `taxId` is stored (after `email`) and NPWP / NITKU are
/// dropped; Indonesia keeps NPWP / NITKU and has no `taxId` key (design D6).
fn profile_from(payload: &Value, country: &str) -> Result<Value, CoreError> {
    if !payload.is_object() {
        return Err(CoreError::Invalid("company profile: not an object".into()));
    }
    let raw_email = field_str(payload, "email");
    let email = if raw_email.is_empty() {
        ""
    } else {
        js_trim(raw_email)
    };
    let logo = match payload.get("logoDataUrl") {
        Some(Value::String(text)) => Value::String(text.clone()),
        _ => Value::Null,
    };

    let indonesia = country == "ID";
    let mut fields = Map::new();
    fields.insert(
        "name".to_string(),
        json!(js_trim(field_str(payload, "name"))),
    );
    fields.insert("address".to_string(), json!(field_str(payload, "address")));
    fields.insert("phone".to_string(), json!(field_str(payload, "phone")));
    fields.insert("email".to_string(), json!(email));
    if !indonesia {
        fields.insert(
            "taxId".to_string(),
            json!(js_trim(field_str(payload, "taxId"))),
        );
    }
    fields.insert("npwp".to_string(), json!(field_str(payload, "npwp")));
    fields.insert("nitku".to_string(), json!(field_str(payload, "nitku")));
    fields.insert("logoDataUrl".to_string(), logo);
    Ok(Value::Object(fields))
}

fn update(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let country = region::effective(core.connection()).country;
    if country == "ID" {
        if let Err(detail) = indonesian_rules(payload) {
            return guard::validation_failed("company:update", &detail);
        }
    }
    let profile = match profile_from(payload, &country) {
        Ok(profile) => profile,
        Err(error) => return guard::internal_error(&core_message(&error)),
    };
    let mut profile = profile;
    if country != "ID" {
        // A company outside Indonesia keeps neither NPWP nor NITKU (design D6).
        if let Value::Object(fields) = &mut profile {
            fields.insert("npwp".to_string(), json!(""));
            fields.insert("nitku".to_string(), json!(""));
        }
    }
    let serialized = match serde_json::to_string(&profile) {
        Ok(text) => text,
        Err(error) => return guard::internal_error(&core_message(&CoreError::Json(error))),
    };

    let now = core.now();
    let conn = core.connection();
    let written = (|| -> Result<(), CoreError> {
        let transaction = conn.unchecked_transaction()?;
        settings::set_setting(&transaction, now, ctx_actor, PROFILE_KEY, Some(&serialized))?;
        if core.active_company == HOME_COMPANY_ID {
            company_db::name_unnamed_home_company(&transaction, field_str(&profile, "name"))?;
        }
        transaction.commit()?;
        Ok(())
    })();

    match written {
        Ok(()) => json!({ "ok": true, "profile": profile }),
        Err(error) => guard::internal_error(&core_message(&error)),
    }
}

fn field_str<'a>(payload: &'a Value, key: &str) -> &'a str {
    payload.get(key).and_then(Value::as_str).unwrap_or_default()
}

/// A rusqlite failure as the SQLite message, as the bridge reports it.
fn sqlite_message(error: &rusqlite::Error) -> String {
    match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) => message.clone(),
        other => other.to_string(),
    }
}

/// A core error as the message a rejected promise would carry.
fn core_message(error: &CoreError) -> String {
    match error {
        CoreError::Sqlite(inner) => sqlite_message(inner),
        other => other.to_string(),
    }
}
