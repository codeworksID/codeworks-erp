//! `audit:*` channel handlers (`src/main/ipc/audit-handler.ts`).
//!
//! Both handlers validate the `sessionToken` carried in the payload (not the
//! window binding), require `admin`, and answer failures with
//! `{ ok: false, reason: 'invalid_session' | 'forbidden' | 'error' }`.
//!
//! `audit:list` applies the TypeScript filters verbatim (trimmed strings,
//! `LOWER(u.username) LIKE` with unescaped wildcards, bounds ignored at 0),
//! orders `ts_utc DESC, id DESC` and pages with `LIMIT / OFFSET`.
//! `audit:entities` lists the distinct entities in binary order.
//!
//! The writer side stays in `crate::audit`.

use rusqlite::{params_from_iter, types::Value as SqlValue, Connection};
use serde_json::{json, Value};

use crate::auth;
use crate::dispatch::Core;
use crate::error::CoreError;
use crate::guard;
use crate::jsfmt::js_trim;
use crate::validate::json_integer;

fn integer_field(payload: &Value, key: &str) -> Option<i64> {
    payload.get(key).and_then(json_integer)
}

/// `buildWhere`: the WHERE fragment plus its bound parameters.
fn build_where(payload: &Value) -> (String, Vec<SqlValue>) {
    let mut clauses: Vec<&str> = Vec::new();
    let mut params: Vec<SqlValue> = Vec::new();

    if let Some(entity) = payload.get("entity").and_then(Value::as_str) {
        let entity = js_trim(entity);
        if !entity.is_empty() {
            clauses.push("a.entity = ?");
            params.push(entity.to_string().into());
        }
    }
    if let Some(action) = payload.get("action").and_then(Value::as_str) {
        let action = js_trim(action);
        if !action.is_empty() {
            clauses.push("a.action = ?");
            params.push(action.to_string().into());
        }
    }
    if let Some(actor) = payload.get("actorUsername").and_then(Value::as_str) {
        let actor = js_trim(actor);
        if !actor.is_empty() {
            // Partial, case-insensitive match; wildcards are not escaped.
            clauses.push("LOWER(u.username) LIKE ?");
            params.push(format!("%{}%", actor.to_lowercase()).into());
        }
    }
    if let Some(from) = integer_field(payload, "fromUtc") {
        if from > 0 {
            clauses.push("a.ts_utc >= ?");
            params.push(from.into());
        }
    }
    if let Some(to) = integer_field(payload, "toUtc") {
        if to > 0 {
            clauses.push("a.ts_utc <= ?");
            params.push(to.into());
        }
    }

    let clause = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    (clause, params)
}

fn query_list(core: &Core, payload: &Value) -> Result<Value, CoreError> {
    let (where_clause, params) = build_where(payload);
    let limit = integer_field(payload, "limit").unwrap_or(100);
    let offset = integer_field(payload, "offset").unwrap_or(0);

    let total: i64 = core.conn.query_row(
        &format!(
            "SELECT COUNT(*) AS n FROM audit_log a LEFT JOIN users u ON u.id = a.actor_user_id {where_clause}"
        ),
        params_from_iter(params.iter()),
        |row| row.get(0),
    )?;

    let mut statement = core.conn.prepare(&format!(
        "SELECT a.id,
                a.actor_user_id AS actorUserId,
                u.username      AS actorUsername,
                a.entity        AS entity,
                a.entity_id     AS entityId,
                a.action        AS action,
                a.before_json   AS beforeJson,
                a.after_json    AS afterJson,
                a.ts_utc        AS tsUtc
           FROM audit_log a
           LEFT JOIN users u ON u.id = a.actor_user_id
           {where_clause}
          ORDER BY a.ts_utc DESC, a.id DESC
          LIMIT ? OFFSET ?"
    ))?;

    let mut bound = params;
    bound.push(limit.into());
    bound.push(offset.into());
    let rows = statement.query_map(params_from_iter(bound.iter()), |row| {
        Ok(json!({
            "id": row.get::<_, String>(0)?,
            "actorUserId": row.get::<_, Option<String>>(1)?,
            "actorUsername": row.get::<_, Option<String>>(2)?,
            "entity": row.get::<_, String>(3)?,
            "entityId": row.get::<_, String>(4)?,
            "action": row.get::<_, String>(5)?,
            "beforeJson": row.get::<_, Option<String>>(6)?,
            "afterJson": row.get::<_, Option<String>>(7)?,
            "tsUtc": row.get::<_, i64>(8)?,
        }))
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(json!({ "ok": true, "rows": out, "total": total }))
}

fn list_entities(conn: &Connection) -> Result<Vec<String>, CoreError> {
    let mut statement =
        conn.prepare("SELECT DISTINCT entity FROM audit_log ORDER BY entity ASC")?;
    let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// The in-payload session check both handlers run before the query.
fn gate(core: &Core, payload: &Value) -> Result<(), Value> {
    let token = payload
        .get("sessionToken")
        .and_then(Value::as_str)
        .unwrap_or_default();
    match auth::live_session(core.home_conn(), core.now(), token) {
        Ok(Some(session)) if session.role == "admin" => Ok(()),
        Ok(Some(_)) => Err(json!({ "ok": false, "reason": "forbidden" })),
        Ok(None) => Err(json!({ "ok": false, "reason": "invalid_session" })),
        Err(_) => Err(json!({ "ok": false, "reason": "error" })),
    }
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    _ctx_actor: Option<&str>,
) -> Value {
    match channel {
        "audit:list" => {
            if let Err(refusal) = gate(core, payload) {
                return refusal;
            }
            match query_list(core, payload) {
                Ok(value) => value,
                Err(_) => json!({ "ok": false, "reason": "error" }),
            }
        }
        "audit:entities" => {
            if let Err(refusal) = gate(core, payload) {
                return refusal;
            }
            match list_entities(&core.conn) {
                Ok(entities) => json!({ "ok": true, "entities": entities }),
                Err(_) => json!({ "ok": false, "reason": "error" }),
            }
        }
        _ => guard::handler_not_implemented(channel),
    }
}
