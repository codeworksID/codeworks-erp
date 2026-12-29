//! `trash:*` channel handlers (`src/main/trash/service.ts`,
//! `src/main/ipc/trash-handler.ts`).
//!
//! `trash:list` aggregates soft-deleted rows from the nine table-backed
//! sources, enriched from the latest `delete` audit row, then appends
//! audit-only deletions (hard-deleted rows, `canRestore: false`). The
//! combined list is sorted stably by `deletedAt` descending.
//!
//! `trash:restore` copies the TypeScript pre-check order (live duplicate,
//! deleted party, closed period), then clears `deleted_at` in one
//! transaction and writes the `restore` audit row after it.
//!
//! Envelopes are `{ ok: false, error: <message> }` — no `code`.

use std::collections::HashSet;

use rusqlite::types::ValueRef;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};

use crate::accounting;
use crate::audit::{self, Entry};
use crate::dispatch::Core;
use crate::error::CoreError;
use crate::guard;

/// Table-backed soft-delete sources, in the TypeScript `SOURCES` order.
struct Source {
    entity: &'static str,
    table: &'static str,
    code: &'static str,
    name: &'static str,
    default_name: &'static str,
}

const SOURCES: [Source; 9] = [
    Source {
        entity: "item",
        table: "items",
        code: "t.sku",
        name: "t.name",
        default_name: "Item",
    },
    Source {
        entity: "customer",
        table: "customers",
        code: "t.code",
        name: "t.name",
        default_name: "Pelanggan",
    },
    Source {
        entity: "supplier",
        table: "suppliers",
        code: "t.code",
        name: "t.name",
        default_name: "Pemasok",
    },
    Source {
        entity: "purchase_order",
        table: "purchase_orders",
        code: "COALESCE(t.document_number, t.id)",
        name: "(SELECT s.name FROM suppliers s WHERE s.id = t.supplier_id)",
        default_name: "Pesanan Pembelian",
    },
    Source {
        entity: "sales_invoice",
        table: "sales_invoices",
        code: "COALESCE(t.document_number, t.id)",
        name: "(SELECT c.name FROM customers c WHERE c.id = t.customer_id)",
        default_name: "Faktur Penjualan",
    },
    Source {
        entity: "sales_quote",
        table: "sales_quotes",
        code: "COALESCE(t.document_number, t.id)",
        name: "(SELECT c.name FROM customers c WHERE c.id = t.customer_id)",
        default_name: "Penawaran Penjualan",
    },
    Source {
        entity: "sales_order",
        table: "sales_orders",
        code: "COALESCE(t.document_number, t.id)",
        name: "(SELECT c.name FROM customers c WHERE c.id = t.customer_id)",
        default_name: "Pesanan Penjualan",
    },
    Source {
        entity: "vendor_bill",
        table: "vendor_bills",
        code: "COALESCE(t.document_number, t.id)",
        name: "(SELECT s.name FROM suppliers s WHERE s.id = t.supplier_id)",
        default_name: "Tagihan Pembelian",
    },
    Source {
        entity: "journal_entry",
        table: "journal_entries",
        code: "COALESCE(t.ref_id, t.id)",
        name: "t.memo",
        default_name: "Entri Jurnal",
    },
];

/// One raw deleted row (`RawDeletedRow`).
struct RawDeletedRow {
    id: String,
    entity: String,
    code: Option<String>,
    name: Option<String>,
    deleted_at: Option<i64>,
    deleted_by: Option<String>,
    before_json: Option<String>,
}

/// The `db.transaction` plan of `restoreDeletedRecord`.
struct Plan {
    table: &'static str,
    unique_column: Option<&'static str>,
    has_updated_at: bool,
}

fn plan_for(entity: &str) -> Option<Plan> {
    let plan = match entity {
        "item" => Plan {
            table: "items",
            unique_column: Some("sku"),
            has_updated_at: true,
        },
        "customer" => Plan {
            table: "customers",
            unique_column: Some("code"),
            has_updated_at: true,
        },
        "supplier" => Plan {
            table: "suppliers",
            unique_column: Some("code"),
            has_updated_at: true,
        },
        "purchase_order" => Plan {
            table: "purchase_orders",
            unique_column: None,
            has_updated_at: true,
        },
        "sales_invoice" => Plan {
            table: "sales_invoices",
            unique_column: None,
            has_updated_at: true,
        },
        "sales_quote" => Plan {
            table: "sales_quotes",
            unique_column: None,
            has_updated_at: true,
        },
        "sales_order" => Plan {
            table: "sales_orders",
            unique_column: None,
            has_updated_at: true,
        },
        "vendor_bill" => Plan {
            table: "vendor_bills",
            unique_column: None,
            has_updated_at: true,
        },
        "journal_entry" => Plan {
            table: "journal_entries",
            unique_column: None,
            has_updated_at: false,
        },
        _ => return None,
    };
    Some(plan)
}

/// The message of a refusal, as `err.message` prints it in TypeScript.
fn error_message(error: &CoreError) -> String {
    match error {
        CoreError::Sqlite(inner) => match inner {
            rusqlite::Error::SqliteFailure(_, Some(message)) => message.clone(),
            other => other.to_string(),
        },
        other => other.to_string(),
    }
}

fn text_of(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str)
}

/// `SELECT *` as a JSON object keyed by column name, in column order.
fn read_row(
    conn: &Connection,
    table: &str,
    id: &str,
) -> Result<Option<Map<String, Value>>, CoreError> {
    let mut statement = conn.prepare(&format!("SELECT * FROM {table} WHERE id = ?"))?;
    let columns: Vec<String> = statement
        .column_names()
        .iter()
        .map(|column| (*column).to_string())
        .collect();
    let mut rows = statement.query(params![id])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    let mut object = Map::new();
    for (index, column) in columns.iter().enumerate() {
        let value = match row.get_ref(index)? {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(integer) => Value::from(integer),
            ValueRef::Real(real) => serde_json::Number::from_f64(real)
                .map(Value::Number)
                .unwrap_or(Value::Null),
            ValueRef::Text(text) => Value::String(String::from_utf8_lossy(text).into_owned()),
            ValueRef::Blob(bytes) => Value::String(String::from_utf8_lossy(bytes).into_owned()),
        };
        object.insert(column.clone(), value);
    }
    Ok(Some(object))
}

/// `formatTrashItem`: display name / code come from the snapshot first.
fn format_item(
    row: RawDeletedRow,
    default_entity: &str,
    default_code: String,
    default_name: &str,
    can_restore: bool,
    now: i64,
) -> (i64, Value) {
    let mut parsed_details = Value::Null;
    let mut display_name = default_name.to_string();
    let mut display_code = default_code;

    if let Some(text) = row.before_json.as_deref().filter(|text| !text.is_empty()) {
        if let Ok(parsed) = serde_json::from_str::<Value>(text) {
            if let Value::Object(object) = &parsed {
                let string_at = |key: &str| {
                    object
                        .get(key)
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                        .map(str::to_string)
                };
                if let Some(name) = string_at("name") {
                    display_name = name;
                } else if let Some(memo) = string_at("memo") {
                    display_name = memo;
                }
                if let Some(code) = string_at("code") {
                    display_code = code;
                } else if let Some(sku) = string_at("sku") {
                    display_code = sku;
                } else if let Some(number) = string_at("documentNumber") {
                    display_code = number;
                }
            }
            parsed_details = parsed;
        }
    }

    let deleted_at = row.deleted_at.unwrap_or(now);
    let entity = if row.entity.is_empty() {
        default_entity.to_string()
    } else {
        row.entity
    };
    (
        deleted_at,
        json!({
            "id": row.id,
            "entity": entity,
            "code": display_code,
            "name": display_name,
            "deletedAt": deleted_at,
            "deletedBy": row.deleted_by,
            "canRestore": can_restore,
            "details": parsed_details,
        }),
    )
}

fn query_source(conn: &Connection, source: &Source) -> Result<Vec<RawDeletedRow>, CoreError> {
    let sql = format!(
        "SELECT t.id AS id, '{entity}' AS entity, {code} AS code, {name} AS name,
                t.deleted_at AS deletedAt, u.username AS deletedBy, a.before_json AS beforeJson
           FROM {table} t
           LEFT JOIN audit_log a ON a.id = (
             SELECT a2.id FROM audit_log a2
              WHERE a2.entity = '{entity}' AND a2.entity_id = t.id AND a2.action = 'delete'
              ORDER BY a2.ts_utc DESC, a2.rowid DESC LIMIT 1)
           LEFT JOIN users u ON u.id = a.actor_user_id
          WHERE t.deleted_at IS NOT NULL",
        entity = source.entity,
        code = source.code,
        name = source.name,
        table = source.table,
    );
    let mut statement = conn.prepare(&sql)?;
    let rows = statement.query_map([], |row| {
        Ok(RawDeletedRow {
            id: row.get(0)?,
            entity: row.get(1)?,
            code: row.get(2)?,
            name: row.get(3)?,
            deleted_at: row.get(4)?,
            deleted_by: row.get(5)?,
            before_json: row.get(6)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// How many history-only deletions the page gets, newest first.
const HISTORY_LIMIT: usize = 500;

/// Deletions that only the audit log remembers, and whether older ones were
/// left out. Restorable kinds are listed from their own table instead, except
/// purchase orders whose row is gone (hard-deleted before 0010).
fn query_audit_only(
    conn: &Connection,
    filter: Option<&str>,
) -> Result<(Vec<RawDeletedRow>, bool), CoreError> {
    let restorable = SOURCES
        .iter()
        .map(|source| format!("'{}'", source.entity))
        .collect::<Vec<_>>()
        .join(", ");
    let mut statement = conn.prepare(&format!(
        "SELECT a.entity_id AS id, a.entity AS entity, a.entity_id AS code,
                NULL AS name, a.ts_utc AS deletedAt,
                u.username AS deletedBy, a.before_json AS beforeJson
           FROM audit_log a
           LEFT JOIN users u ON u.id = a.actor_user_id
          WHERE a.action = 'delete'
            AND (a.entity NOT IN ({restorable})
                 OR (a.entity = 'purchase_order'
                     AND NOT EXISTS (SELECT 1 FROM purchase_orders p WHERE p.id = a.entity_id)))
            AND (?1 = '' OR a.entity = ?1)
          ORDER BY a.ts_utc DESC
          LIMIT {}",
        HISTORY_LIMIT + 1
    ))?;
    let rows = statement.query_map([filter.unwrap_or_default()], |row| {
        Ok(RawDeletedRow {
            id: row.get(0)?,
            entity: row.get(1)?,
            code: row.get(2)?,
            name: row.get(3)?,
            deleted_at: row.get(4)?,
            deleted_by: row.get(5)?,
            before_json: row.get(6)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    let older_left_out = out.len() > HISTORY_LIMIT;
    out.truncate(HISTORY_LIMIT);
    Ok((out, older_left_out))
}

fn list_deleted(
    conn: &Connection,
    now: i64,
    filter: Option<&str>,
) -> Result<(Vec<Value>, bool), CoreError> {
    let mut results: Vec<(i64, Value)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for source in &SOURCES {
        if let Some(entity) = filter {
            if !entity.is_empty() && entity != source.entity {
                continue;
            }
        }
        // TypeScript logs and keeps going when one source fails.
        let Ok(rows) = query_source(conn, source) else {
            continue;
        };
        for row in rows {
            let key = format!("{}:{}", source.entity, row.id);
            if !seen.insert(key) {
                continue;
            }
            let default_code = row.code.clone().unwrap_or_else(|| row.id.clone());
            let default_name = row
                .name
                .clone()
                .unwrap_or_else(|| source.default_name.to_string());
            results.push(format_item(
                row,
                source.entity,
                default_code,
                &default_name,
                true,
                now,
            ));
        }
    }

    // Audit-only deletions for entities without a soft-delete table. A
    // restored row must not reappear from its old audit row.
    let mut older_left_out = false;
    if let Ok((rows, more)) = query_audit_only(conn, filter) {
        older_left_out = more;
        for row in rows {
            let key = format!("{}:{}", row.entity, row.id);
            if !seen.insert(key) {
                continue;
            }
            let default_code = row.code.clone().unwrap_or_else(|| row.id.clone());
            let default_name = row.name.clone().unwrap_or_else(|| row.entity.clone());
            results.push(format_item(
                row,
                "",
                default_code,
                &default_name,
                false,
                now,
            ));
        }
    }

    results.sort_by(|left, right| right.0.cmp(&left.0));
    Ok((
        results.into_iter().map(|(_, item)| item).collect(),
        older_left_out,
    ))
}

fn assert_no_live_duplicate(
    conn: &Connection,
    table: &str,
    column: &str,
    id: &str,
    before: &Map<String, Value>,
) -> Result<(), String> {
    let Some(value) = before.get(column).and_then(Value::as_str) else {
        return Ok(());
    };
    let clash: Option<String> = conn
        .query_row(
            &format!(
                "SELECT id FROM {table} WHERE {column} = ? AND deleted_at IS NULL AND id <> ?"
            ),
            params![value, id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error_message(&CoreError::from(error)))?;
    if clash.is_some() {
        return Err(format!(
            "restore_conflict: another active record already uses {column} \"{value}\""
        ));
    }
    Ok(())
}

fn assert_party_live(
    conn: &Connection,
    table: &'static str,
    party: Option<&Value>,
) -> Result<(), String> {
    let Some(party_id) = text_of(party) else {
        return Ok(());
    };
    let deleted_at: Option<Option<i64>> = conn
        .query_row(
            &format!("SELECT deleted_at FROM {table} WHERE id = ?"),
            params![party_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error_message(&CoreError::from(error)))?;
    match deleted_at {
        Some(None) => Ok(()),
        _ => Err(format!(
            "restore_party_deleted: restore the {} first",
            &table[..table.len() - 1]
        )),
    }
}

fn restore(
    core: &mut Core,
    entity: &str,
    id: &str,
    ctx_actor: Option<&str>,
) -> Result<bool, String> {
    let Some(plan) = plan_for(entity) else {
        return Err(format!("Unsupported entity for restoration: {entity}"));
    };
    let Some(before) =
        read_row(&core.conn, plan.table, id).map_err(|error| error_message(&error))?
    else {
        return Ok(false);
    };
    let deleted_at = before.get("deleted_at").cloned().unwrap_or(Value::Null);
    if deleted_at.is_null() {
        return Ok(false);
    }

    if let Some(column) = plan.unique_column {
        assert_no_live_duplicate(&core.conn, plan.table, column, id, &before)?;
    }
    if entity == "item" {
        assert_no_live_duplicate(&core.conn, "items", "barcode", id, &before)?;
    }
    match entity {
        "sales_invoice" | "sales_quote" | "sales_order" => {
            assert_party_live(&core.conn, "customers", before.get("customer_id"))?
        }
        "vendor_bill" => assert_party_live(&core.conn, "suppliers", before.get("supplier_id"))?,
        _ => {}
    }
    if entity == "journal_entry" {
        let ts = before.get("ts_utc").and_then(Value::as_i64).unwrap_or(0);
        accounting::assert_period_open(&core.conn, ts).map_err(|error| error.to_string())?;
    }

    let now = core.now();
    let transaction = core
        .conn
        .unchecked_transaction()
        .map_err(|error| error_message(&CoreError::from(error)))?;
    let changed = if plan.has_updated_at {
        transaction.execute(
            &format!(
                "UPDATE {} SET deleted_at = NULL, updated_at = ? WHERE id = ? AND deleted_at IS NOT NULL",
                plan.table
            ),
            params![now, id],
        )
    } else {
        transaction.execute(
            &format!(
                "UPDATE {} SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL",
                plan.table
            ),
            params![id],
        )
    }
    .map_err(|error| error_message(&CoreError::from(error)))?;
    transaction
        .commit()
        .map_err(|error| error_message(&CoreError::from(error)))?;

    if changed == 0 {
        return Ok(false);
    }

    let after = read_row(&core.conn, plan.table, id)
        .map_err(|error| error_message(&error))?
        .ok_or_else(|| format!("trash: {entity} row unreadable after restore"))?;
    audit::write(
        &core.conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity,
            entity_id: id,
            action: "restore",
            before: Some(Value::Object(before)),
            after: Some(Value::Object(after)),
        },
    )
    .map_err(|error| error_message(&error))?;
    Ok(true)
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    match channel {
        "trash:list" => {
            let filter = payload.get("entity").and_then(Value::as_str);
            match list_deleted(&core.conn, core.now(), filter) {
                Ok((items, false)) => json!({ "ok": true, "items": items }),
                Ok((items, true)) => json!({ "ok": true, "items": items, "olderLeftOut": true }),
                Err(error) => json!({ "ok": false, "error": error_message(&error) }),
            }
        }
        "trash:restore" => {
            let entity = payload
                .get("entity")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let id = payload
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default();
            match restore(core, entity, id, ctx_actor) {
                Ok(restored) => json!({ "ok": true, "restored": restored }),
                Err(error) => json!({ "ok": false, "error": error }),
            }
        }
        _ => guard::handler_not_implemented(channel),
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;
    use crate::db;

    fn delete_row(conn: &Connection, entity: &str, n: i64) {
        conn.execute(
            "INSERT INTO audit_log (id, entity, entity_id, action, ts_utc) VALUES (?1, ?2, ?1, 'delete', ?3)",
            params![format!("{entity}-{n}"), entity, n],
        )
        .expect("audit row");
    }

    #[test]
    fn history_stops_at_the_limit_and_says_so() {
        let mut conn = db::open(":memory:").expect("open");
        let migrations = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../drizzle");
        db::migrate(&mut conn, &migrations).expect("migrate");
        for n in 0..HISTORY_LIMIT as i64 {
            delete_row(&conn, "warehouse", n);
        }
        // Restorable kinds come from their own table and use up no room here.
        for n in 1000..1600 {
            delete_row(&conn, "customer", n);
        }
        let (items, older_left_out) = list_deleted(&conn, 5000, None).expect("list");
        assert_eq!((items.len(), older_left_out), (HISTORY_LIMIT, false));

        delete_row(&conn, "warehouse", 2000);
        let (items, older_left_out) = list_deleted(&conn, 5000, None).expect("list");
        assert_eq!((items.len(), older_left_out), (HISTORY_LIMIT, true));
        assert_eq!(items[0]["id"], "warehouse-2000");
    }
}
