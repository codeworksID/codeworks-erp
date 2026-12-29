//! `search:global`: the command-palette / header search box.
//!
//! Mirrors `src/main/search/service.ts`. One escaped contains-match
//! (`LIKE '%q%' ESCAPE '\'`) runs per entity and the hits come back grouped
//! by entity, `limit` per group (default 5, max 25). Soft-deleted rows are
//! excluded. The SQL statements and their order are copied verbatim from the
//! ported TypeScript service; only the SQL decides the order inside a group.

use rusqlite::types::Value as SqlValue;
use rusqlite::{params_from_iter, Connection};
use serde_json::{json, Value};

use crate::jsfmt::js_trim;
use crate::{guard, validate, Core};

/// One searchable entity: its group name, renderer route, SQL and the number
/// of times the pattern is bound.
struct Source {
    entity: &'static str,
    route: &'static str,
    sql: &'static str,
    binds: usize,
}

/// Every entity, in the fixed order the groups are returned.
const SOURCES: [Source; 10] = [
    Source {
        entity: "customer",
        route: "customerDetail",
        sql: "SELECT id, name AS title, code AS a, coalesce(phone, email) AS b, NULL AS s FROM customers
          WHERE deleted_at IS NULL AND (code LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\'
            OR phone LIKE ? ESCAPE '\\' OR tax_id LIKE ? ESCAPE '\\')
          ORDER BY name ASC LIMIT ?",
        binds: 5,
    },
    Source {
        entity: "supplier",
        route: "supplierDetail",
        sql: "SELECT id, name AS title, code AS a, coalesce(phone, email) AS b, NULL AS s FROM suppliers
          WHERE deleted_at IS NULL AND (code LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\'
            OR phone LIKE ? ESCAPE '\\' OR tax_id LIKE ? ESCAPE '\\')
          ORDER BY name ASC LIMIT ?",
        binds: 5,
    },
    Source {
        entity: "item",
        route: "itemDetail",
        sql: "SELECT id, name AS title, sku AS a, uom AS b, NULL AS s FROM items
          WHERE deleted_at IS NULL AND (sku LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\')
          ORDER BY name ASC LIMIT ?",
        binds: 2,
    },
    Source {
        entity: "invoice",
        route: "invoiceDetail",
        sql: "SELECT d.id, coalesce(d.document_number, d.id) AS title, p.name AS a, NULL AS b, d.status AS s
          FROM sales_invoices d LEFT JOIN customers p ON p.id = d.customer_id
          WHERE d.deleted_at IS NULL AND (d.document_number LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\' OR p.code LIKE ? ESCAPE '\\')
          ORDER BY d.created_at DESC, d.rowid ASC LIMIT ?",
        binds: 3,
    },
    Source {
        entity: "bill",
        route: "billDetail",
        sql: "SELECT d.id, coalesce(d.document_number, d.id) AS title, p.name AS a, NULL AS b, d.status AS s
          FROM vendor_bills d LEFT JOIN suppliers p ON p.id = d.supplier_id
          WHERE d.deleted_at IS NULL AND (d.document_number LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\' OR p.code LIKE ? ESCAPE '\\')
          ORDER BY d.created_at DESC LIMIT ?",
        binds: 3,
    },
    Source {
        entity: "quote",
        route: "quoteDetail",
        sql: "SELECT d.id, coalesce(d.document_number, d.id) AS title, p.name AS a, NULL AS b, d.status AS s
          FROM sales_quotes d LEFT JOIN customers p ON p.id = d.customer_id
          WHERE d.deleted_at IS NULL AND (d.document_number LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\' OR p.code LIKE ? ESCAPE '\\')
          ORDER BY d.created_at DESC LIMIT ?",
        binds: 3,
    },
    Source {
        entity: "order",
        route: "orderDetail",
        sql: "SELECT d.id, coalesce(d.document_number, d.id) AS title, p.name AS a, NULL AS b, d.status AS s
          FROM sales_orders d LEFT JOIN customers p ON p.id = d.customer_id
          WHERE d.deleted_at IS NULL AND (d.document_number LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\' OR p.code LIKE ? ESCAPE '\\')
          ORDER BY d.created_at DESC LIMIT ?",
        binds: 3,
    },
    Source {
        entity: "purchase_order",
        route: "poDetail",
        sql: "SELECT d.id, coalesce(d.document_number, d.id) AS title, p.name AS a, NULL AS b, d.status AS s
          FROM purchase_orders d LEFT JOIN suppliers p ON p.id = d.supplier_id
          WHERE d.deleted_at IS NULL AND (d.document_number LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\' OR p.code LIKE ? ESCAPE '\\')
          ORDER BY d.created_at DESC LIMIT ?",
        binds: 3,
    },
    Source {
        entity: "credit_note",
        route: "creditNoteDetail",
        sql: "SELECT d.id, coalesce(d.document_number, d.id) AS title, p.name AS a, NULL AS b, d.status AS s
          FROM sales_credit_notes d LEFT JOIN customers p ON p.id = d.customer_id
          WHERE d.deleted_at IS NULL AND (d.document_number LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\' OR p.code LIKE ? ESCAPE '\\')
          ORDER BY d.created_at DESC LIMIT ?",
        binds: 3,
    },
    Source {
        entity: "debit_note",
        route: "debitNoteDetail",
        sql: "SELECT d.id, coalesce(d.document_number, d.id) AS title, p.name AS a, NULL AS b, d.status AS s
          FROM purchase_debit_notes d LEFT JOIN suppliers p ON p.id = d.supplier_id
          WHERE d.deleted_at IS NULL AND (d.document_number LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\' OR p.code LIKE ? ESCAPE '\\')
          ORDER BY d.created_at DESC LIMIT ?",
        binds: 3,
    },
];

/// One raw SQL row: the title falls back to the id, `a` / `b` become the
/// subtitle and `s` is the document status.
struct RawHit {
    id: String,
    title: Option<String>,
    a: Option<String>,
    b: Option<String>,
    s: Option<String>,
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    _ctx_actor: Option<&str>,
) -> Value {
    match channel {
        "search:global" => search(core, payload),
        _ => guard::internal_error("unknown search channel"),
    }
}

fn search(core: &mut Core, payload: &Value) -> Value {
    match run(&core.conn, payload) {
        Ok(value) => value,
        Err(_) => guard::internal_error("internal error"),
    }
}

/// Escape the LIKE wildcards so `%`, `_` and `\` match literally.
pub(crate) fn escape_like(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        if matches!(character, '\\' | '%' | '_') {
            escaped.push('\\');
        }
        escaped.push(character);
    }
    escaped
}

/// Join the subtitle parts, dropping missing and empty ones.
fn join(a: Option<&str>, b: Option<&str>) -> Option<String> {
    let parts: Vec<&str> = [a, b]
        .into_iter()
        .flatten()
        .filter(|part| !part.is_empty())
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" · "))
    }
}

/// Search every entity; only non-empty groups come back, in `SOURCES` order.
fn run(conn: &Connection, payload: &Value) -> rusqlite::Result<Value> {
    let trimmed = js_trim(payload.get("query").and_then(Value::as_str).unwrap_or(""));
    if trimmed.is_empty() {
        return Ok(json!({ "ok": true, "groups": [] }));
    }
    // The ported service cuts the term to 100 UTF-16 units before escaping.
    let cut: Vec<u16> = trimmed.encode_utf16().take(100).collect();
    let pattern = format!("%{}%", escape_like(&String::from_utf16_lossy(&cut)));
    let limit = payload
        .get("limit")
        .and_then(validate::json_integer)
        .unwrap_or(5)
        .clamp(1, 25);

    let mut groups: Vec<Value> = Vec::new();
    for source in &SOURCES {
        let mut binds: Vec<SqlValue> = Vec::with_capacity(source.binds + 1);
        for _ in 0..source.binds {
            binds.push(SqlValue::Text(pattern.clone()));
        }
        binds.push(SqlValue::Integer(limit));

        let mut statement = conn.prepare(source.sql)?;
        let rows = statement
            .query_map(params_from_iter(binds), |row| {
                Ok(RawHit {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    a: row.get(2)?,
                    b: row.get(3)?,
                    s: row.get(4)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if rows.is_empty() {
            continue;
        }
        let hits: Vec<Value> = rows
            .iter()
            .map(|row| {
                json!({
                    "entity": source.entity,
                    "id": row.id,
                    "title": row.title.clone().unwrap_or_else(|| row.id.clone()),
                    "subtitle": join(row.a.as_deref(), row.b.as_deref()),
                    "status": row.s.clone(),
                    "route": source.route,
                })
            })
            .collect();
        groups.push(json!({ "entity": source.entity, "hits": hits }));
    }
    Ok(json!({ "ok": true, "groups": groups }))
}
