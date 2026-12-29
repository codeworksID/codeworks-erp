//! Append-only audit trail with a hash chain.
//!
//! Every row links to the previous one:
//! `row_hash = sha256(prev_hash + canonical JSON)` where the canonical
//! object carries exactly `action, actorUserId, afterJson, beforeJson,
//! entity, entityId, id, tsUtc` (in that order). `before_json` and
//! `after_json` are sanitized first: any object key whose lowercase form
//! contains a denylisted word is dropped at every depth, except boolean
//! values (a flag such as `passwordStored` cannot carry a secret).

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::error::CoreError;

/// Keys (case-insensitive substring) removed from audited payloads.
const PII_DENYLIST: [&str; 7] = [
    "password",
    "token",
    "secret",
    "key",
    "hash",
    "cookie",
    "authorization",
];

/// One audit entry. `actor` overrides the session actor when set.
pub struct Entry<'a> {
    pub actor: Option<&'a str>,
    pub entity: &'a str,
    pub entity_id: &'a str,
    pub action: &'a str,
    pub before: Option<Value>,
    pub after: Option<Value>,
}

/// Write one audit row, chaining it to the previous one.
///
/// `ctx_actor` is the user bound to the calling window (the fallback when
/// the entry has no explicit actor). The read-prev + insert pair runs in a
/// savepoint so it joins a caller's open transaction.
pub fn write(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    entry: Entry<'_>,
) -> Result<(), CoreError> {
    let actor = entry.actor.or(ctx_actor).map(str::to_string);
    let before_json = serialize_pii_safe(entry.before);
    let after_json = serialize_pii_safe(entry.after);
    let id = nanoid::nanoid!();

    conn.execute_batch("SAVEPOINT audit_write")?;
    let result = (|| -> Result<(), CoreError> {
        let prev: String = conn
            .query_row(
                "SELECT row_hash FROM audit_log ORDER BY rowid DESC LIMIT 1",
                [],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten()
            .unwrap_or_default();

        let canonical = canonical_json(&RowFields {
            action: entry.action,
            actor_user_id: actor.as_deref(),
            after_json: after_json.as_deref(),
            before_json: before_json.as_deref(),
            entity: entry.entity,
            entity_id: entry.entity_id,
            id: &id,
            ts_utc: now,
        });
        let row_hash = sha256_hex(format!("{prev}{canonical}").as_bytes());

        conn.execute(
            "INSERT INTO audit_log (id, actor_user_id, entity, entity_id, action, before_json, after_json, ts_utc, prev_hash, row_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                id,
                actor,
                entry.entity,
                entry.entity_id,
                entry.action,
                before_json,
                after_json,
                now,
                prev,
                row_hash
            ],
        )?;
        Ok(())
    })();

    match result {
        Ok(()) => {
            conn.execute_batch("RELEASE audit_write")?;
            Ok(())
        }
        Err(error) => {
            let _ = conn.execute_batch("ROLLBACK TO audit_write; RELEASE audit_write");
            Err(error)
        }
    }
}

/// The fields covered by `row_hash`, in canonical order.
struct RowFields<'a> {
    action: &'a str,
    actor_user_id: Option<&'a str>,
    after_json: Option<&'a str>,
    before_json: Option<&'a str>,
    entity: &'a str,
    entity_id: &'a str,
    id: &'a str,
    ts_utc: i64,
}

/// Compact JSON in the exact key order hashed by the chain.
fn canonical_json(row: &RowFields<'_>) -> String {
    let mut object = Map::new();
    object.insert("action".to_string(), Value::String(row.action.to_string()));
    object.insert(
        "actorUserId".to_string(),
        row.actor_user_id
            .map_or(Value::Null, |value| Value::String(value.to_string())),
    );
    object.insert(
        "afterJson".to_string(),
        row.after_json
            .map_or(Value::Null, |value| Value::String(value.to_string())),
    );
    object.insert(
        "beforeJson".to_string(),
        row.before_json
            .map_or(Value::Null, |value| Value::String(value.to_string())),
    );
    object.insert("entity".to_string(), Value::String(row.entity.to_string()));
    object.insert(
        "entityId".to_string(),
        Value::String(row.entity_id.to_string()),
    );
    object.insert("id".to_string(), Value::String(row.id.to_string()));
    object.insert("tsUtc".to_string(), Value::Number(row.ts_utc.into()));
    Value::Object(object).to_string()
}

fn is_pii_key(key: &str) -> bool {
    let lower = key.to_lowercase();
    PII_DENYLIST.iter().any(|needle| lower.contains(needle))
}

fn strip_pii(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut out = Map::new();
            for (key, item) in map {
                if is_pii_key(&key) && !matches!(item, Value::Bool(_)) {
                    continue;
                }
                out.insert(key, strip_pii(item));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.into_iter().map(strip_pii).collect()),
        other => other,
    }
}

fn serialize_pii_safe(value: Option<Value>) -> Option<String> {
    match value {
        None | Some(Value::Null) => None,
        Some(value) => Some(strip_pii(value).to_string()),
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Ported from `tests/audit-writer.test.ts`.
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn conn() -> Connection {
        let conn = Connection::open_in_memory().expect("open memory db");
        conn.execute_batch(
            "CREATE TABLE audit_log (
                id TEXT PRIMARY KEY, actor_user_id TEXT, entity TEXT, entity_id TEXT, action TEXT,
                before_json TEXT, after_json TEXT, ts_utc INTEGER, prev_hash TEXT, row_hash TEXT
            );",
        )
        .expect("schema");
        conn
    }

    fn write_state(conn: &Connection, before: Option<Value>, after: Option<Value>) {
        write(
            conn,
            1,
            Some("session-user"),
            Entry {
                actor: None,
                entity: "users",
                entity_id: "u1",
                action: "update",
                before,
                after,
            },
        )
        .expect("audit row");
    }

    /// The stored `(before_json, after_json)` of one written entry.
    fn stored(before: Option<Value>, after: Option<Value>) -> (Option<String>, Option<String>) {
        let conn = conn();
        write_state(&conn, before, after);
        conn.query_row("SELECT before_json, after_json FROM audit_log", [], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .expect("row")
    }

    #[test]
    fn drops_secret_keys_from_the_top_level() {
        let (_, after) = stored(
            None,
            Some(json!({
                "username": "alice",
                "password": "super-secret",
                "token": "tok-123",
                "secret": "shh",
            })),
        );
        assert_eq!(after.as_deref(), Some(r#"{"username":"alice"}"#));
    }

    #[test]
    fn matches_keys_in_any_case_and_inside_longer_names() {
        let (_, after) = stored(
            None,
            Some(json!({
                "Cookie": "kept?",
                "AUTHORIZATION": "Bearer x",
                "Hash": "h",
                "refreshToken": "r",
                "newPassword": "n",
                "clientSecret": "c",
            })),
        );
        assert_eq!(after.as_deref(), Some("{}"));
    }

    #[test]
    fn drops_secret_keys_from_nested_objects_and_arrays() {
        let (before, _) = stored(
            Some(json!({
                "profile": { "name": "alice", "apiKey": "AKIA..." },
                "history": [{ "token": "t1" }],
            })),
            None,
        );
        assert_eq!(
            before.as_deref(),
            Some(r#"{"profile":{"name":"alice"},"history":[{}]}"#)
        );
    }

    #[test]
    fn cleans_before_and_after_and_keeps_boolean_flags() {
        let (before, after) = stored(
            Some(json!({ "password": "old" })),
            Some(json!({ "password": "new", "passwordStored": true })),
        );
        assert_eq!(before.as_deref(), Some("{}"));
        assert_eq!(after.as_deref(), Some(r#"{"passwordStored":true}"#));
    }

    #[test]
    fn a_missing_state_is_stored_as_null() {
        assert_eq!(stored(None, None), (None, None));
        assert_eq!(stored(Some(Value::Null), Some(Value::Null)), (None, None));
    }

    #[test]
    fn rolls_back_with_the_caller_and_defaults_to_the_session_actor() {
        let mut conn = conn();
        let tx = conn.transaction().expect("begin");
        write_state(&tx, None, None);
        tx.rollback().expect("rollback");
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM audit_log", [], |row| row.get(0))
            .expect("count");
        assert_eq!(count, 0);

        write_state(&conn, None, None);
        let actor: String = conn
            .query_row("SELECT actor_user_id FROM audit_log", [], |row| row.get(0))
            .expect("actor");
        assert_eq!(actor, "session-user");
    }
}
