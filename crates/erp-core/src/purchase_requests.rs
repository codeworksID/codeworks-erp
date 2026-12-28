//! `purchaseRequests:*` channel handlers.
//!
//! A port of `src/main/purchasing/requests.ts`: staff ask for goods, an
//! administrator approves or rejects, and an approved request becomes a
//! draft purchase order. Auto-approval uses the `purchaseRequests.autoApproveLimit`
//! setting.

use rusqlite::types::Value as SqlValue;
use rusqlite::{params, Connection, OptionalExtension, Row};
use rust_decimal::Decimal;
use serde_json::{json, Value};

use crate::audit::{self, Entry};
use crate::dispatch::Core;
use crate::error::CoreError;
use crate::guard;
use crate::jsfmt;
use crate::masters;
use crate::money;
use crate::purchasing::{self, sqlite_message, CreatePurchaseOrderInput, PurchaseOrderLineInput};
use crate::region;
use crate::sequences;
use crate::settings;
use crate::taxes;

const AUTO_APPROVE_KEY: &str = "purchaseRequests.autoApproveLimit";
const FORBIDDEN_MESSAGE: &str =
    "only the requester or an administrator may change this purchase request";

const PR_SELECT: &str = "SELECT r.*, coalesce(u.display_name, u.username) AS requested_by_name, \
     coalesce(d.display_name, d.username) AS decided_by_name, po.document_number AS po_number \
     FROM purchase_requests r \
     LEFT JOIN users u ON u.id = r.requested_by_user_id \
     LEFT JOIN users d ON d.id = r.decided_by_user_id \
     LEFT JOIN purchase_orders po ON po.id = r.purchase_order_id";

// ── Errors ──────────────────────────────────────────────────────────────

enum Failure {
    Plain(String),
    Forbidden,
}

fn sqlite(error: rusqlite::Error) -> Failure {
    Failure::Plain(sqlite_message(&error))
}

fn core_failure(error: CoreError) -> Failure {
    match error {
        CoreError::Sqlite(inner) => Failure::Plain(sqlite_message(&inner)),
        other => Failure::Plain(other.to_string()),
    }
}

fn envelope(error: Failure) -> Value {
    match error {
        Failure::Plain(message) => guard::internal_error(&message),
        Failure::Forbidden => json!({
            "ok": false,
            "code": "FORBIDDEN",
            "message": FORBIDDEN_MESSAGE,
        }),
    }
}

fn overflow() -> Failure {
    Failure::Plain("[DecimalError] overflow".to_string())
}

fn add(left: Decimal, right: Decimal) -> Result<Decimal, Failure> {
    left.checked_add(right)
        .map(|value| jsfmt::round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn mul(left: Decimal, right: Decimal) -> Result<Decimal, Failure> {
    left.checked_mul(right)
        .map(|value| jsfmt::round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn decimal(text: &str) -> Result<Decimal, Failure> {
    jsfmt::parse_decimal(text)
        .map_err(|_| Failure::Plain(format!("[DecimalError] Invalid argument: {text}")))
}

// ── Payload helpers ─────────────────────────────────────────────────────

fn text<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload.get(key).and_then(Value::as_str)
}

fn opt_int(payload: &Value, key: &str) -> Option<i64> {
    payload.get(key).and_then(Value::as_i64)
}

fn nullable_text(payload: &Value, key: &str) -> Option<String> {
    payload.get(key).and_then(|value| match value {
        Value::Null => None,
        Value::String(text) => Some(text.clone()),
        _ => None,
    })
}

// ── Rows ────────────────────────────────────────────────────────────────

struct RequestRow {
    id: String,
    document_number: Option<String>,
    status: String,
    requested_by_user_id: Option<String>,
    requested_by_name: Option<String>,
    created_at: i64,
    needed_by_utc: Option<i64>,
    note: Option<String>,
    estimated_total: String,
    decided_by_name: Option<String>,
    decided_at_utc: Option<i64>,
    decision_note: Option<String>,
    purchase_order_id: Option<String>,
    po_number: Option<String>,
}

fn request_from_row(row: &Row<'_>) -> rusqlite::Result<RequestRow> {
    Ok(RequestRow {
        id: row.get("id")?,
        document_number: row.get("document_number")?,
        status: row.get("status")?,
        requested_by_user_id: row.get("requested_by_user_id")?,
        requested_by_name: row.get("requested_by_name")?,
        created_at: row.get("created_at")?,
        needed_by_utc: row.get("needed_by_utc")?,
        note: row.get("note")?,
        estimated_total: row.get("estimated_total")?,
        decided_by_name: row.get("decided_by_name")?,
        decided_at_utc: row.get("decided_at_utc")?,
        decision_note: row.get("decision_note")?,
        purchase_order_id: row.get("purchase_order_id")?,
        po_number: row.get("po_number")?,
    })
}

struct RequestLine {
    id: String,
    item_id: String,
    sku: String,
    name: String,
    uom: String,
    qty: String,
    est_unit_cost: String,
    note: Option<String>,
}

fn read_lines(conn: &Connection, request_id: &str) -> Result<Vec<RequestLine>, Failure> {
    let mut statement = conn
        .prepare(
            "SELECT l.id, l.item_id, i.sku, i.name, i.uom, l.qty, l.est_unit_cost, l.note \
             FROM purchase_request_lines l JOIN items i ON i.id = l.item_id \
             WHERE l.purchase_request_id = ? ORDER BY l.sort_order ASC",
        )
        .map_err(sqlite)?;
    let rows = statement
        .query_map(params![request_id], |row| {
            Ok(RequestLine {
                id: row.get(0)?,
                item_id: row.get(1)?,
                sku: row.get(2)?,
                name: row.get(3)?,
                uom: row.get(4)?,
                qty: row.get(5)?,
                est_unit_cost: row.get(6)?,
                note: row.get(7)?,
            })
        })
        .map_err(sqlite)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(sqlite)
}

fn read_request(conn: &Connection, id: &str) -> Result<RequestRow, Failure> {
    conn.query_row(
        &format!("{PR_SELECT} WHERE r.id = ? AND r.deleted_at IS NULL"),
        params![id],
        request_from_row,
    )
    .optional()
    .map_err(sqlite)?
    .ok_or_else(|| Failure::Plain(format!("purchase_request_not_found: {id}")))
}

fn request_shape(conn: &Connection, row: &RequestRow) -> Result<Value, Failure> {
    let lines = read_lines(conn, &row.id)?;
    let line_json = lines
        .iter()
        .map(|line| {
            json!({
                "id": line.id,
                "itemId": line.item_id,
                "sku": line.sku,
                "name": line.name,
                "uom": line.uom,
                "qty": line.qty,
                "estUnitCost": line.est_unit_cost,
                "note": line.note,
            })
        })
        .collect::<Vec<_>>();
    Ok(json!({
        "id": row.id,
        "documentNumber": row.document_number,
        "status": row.status,
        "requestedByUserId": row.requested_by_user_id,
        "requestedByName": row.requested_by_name,
        "createdAtUtc": row.created_at,
        "neededByUtc": row.needed_by_utc,
        "note": row.note,
        "estimatedTotal": row.estimated_total,
        "decidedByName": row.decided_by_name,
        "decidedAtUtc": row.decided_at_utc,
        "decisionNote": row.decision_note,
        "purchaseOrderId": row.purchase_order_id,
        "purchaseOrderNumber": row.po_number,
        "lines": line_json,
    }))
}

fn get_request(conn: &Connection, id: &str) -> Result<Value, Failure> {
    let row = read_request(conn, id)?;
    request_shape(conn, &row)
}

// ── Ownership ───────────────────────────────────────────────────────────

fn is_admin(conn: &Connection, actor: &str) -> Result<bool, Failure> {
    let role: Option<String> = conn
        .query_row(
            "SELECT role FROM users WHERE id = ?",
            params![actor],
            |row| row.get(0),
        )
        .optional()
        .map_err(sqlite)?;
    Ok(role.as_deref() == Some("admin"))
}

fn assert_may_change(
    conn: &Connection,
    ctx_actor: Option<&str>,
    requested_by_user_id: Option<&str>,
) -> Result<(), Failure> {
    let Some(actor) = ctx_actor else {
        return Ok(());
    };
    if is_admin(conn, actor)? {
        return Ok(());
    }
    if requested_by_user_id == Some(actor) {
        return Ok(());
    }
    Err(Failure::Forbidden)
}

// ── Lines ───────────────────────────────────────────────────────────────

fn js_value_string(value: SqlValue) -> String {
    match value {
        SqlValue::Null => "0".to_string(),
        SqlValue::Integer(integer) => integer.to_string(),
        SqlValue::Real(real) => jsfmt::js_number_to_string(real),
        SqlValue::Text(text) => {
            if text.is_empty() {
                "0".to_string()
            } else {
                text
            }
        }
        SqlValue::Blob(_) => "0".to_string(),
    }
}

struct LineInput {
    item_id: String,
    qty: String,
    est_unit_cost: Option<String>,
    note: Option<String>,
}

fn payload_lines(payload: &Value) -> Vec<LineInput> {
    payload
        .get("lines")
        .and_then(Value::as_array)
        .map(|lines| {
            lines
                .iter()
                .map(|line| LineInput {
                    item_id: line
                        .get("itemId")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    qty: line
                        .get("qty")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    est_unit_cost: line
                        .get("estUnitCost")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    note: line.get("note").and_then(Value::as_str).map(str::to_string),
                })
                .collect()
        })
        .unwrap_or_default()
}

fn write_lines(
    conn: &Connection,
    request_id: &str,
    lines: &[LineInput],
) -> Result<Decimal, Failure> {
    if lines.is_empty() {
        return Err(Failure::Plain("purchase_request_has_no_lines".to_string()));
    }
    conn.execute(
        "DELETE FROM purchase_request_lines WHERE purchase_request_id = ?",
        params![request_id],
    )
    .map_err(sqlite)?;
    let mut total = Decimal::ZERO;
    for (index, line) in lines.iter().enumerate() {
        let default_cost: Option<SqlValue> = conn
            .query_row(
                "SELECT CASE WHEN CAST(i.default_cost AS REAL) > 0 THEN i.default_cost \
                 ELSE coalesce((SELECT MAX(CAST(avg_cost AS REAL)) FROM stock_levels \
                                WHERE item_id = i.id), 0) END AS default_cost \
                 FROM items i WHERE i.id = ? AND i.deleted_at IS NULL AND i.is_active = 1",
                params![line.item_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(sqlite)?;
        let Some(default_cost) = default_cost else {
            return Err(Failure::Plain(format!("item_not_found: {}", line.item_id)));
        };
        let qty = decimal(&line.qty)?;
        if qty <= Decimal::ZERO {
            return Err(Failure::Plain(format!("invalid_qty: {}", line.qty)));
        }
        let typed_cost = line
            .est_unit_cost
            .as_deref()
            .filter(|raw| raw.parse::<f64>().map(|value| value > 0.0).unwrap_or(false)); // REAL: src/main/purchasing/requests.ts:214
        let cost_text = match typed_cost {
            Some(raw) => raw.to_string(),
            None => js_value_string(default_cost),
        };
        let cost = match decimal(&cost_text) {
            Ok(cost) if !cost.is_sign_negative() => cost,
            _ => {
                return Err(Failure::Plain(format!(
                    "invalid_cost: {}",
                    line.est_unit_cost.as_deref().unwrap_or("undefined")
                )));
            }
        };
        total = add(total, mul(qty, cost)?)?;
        conn.execute(
            "INSERT INTO purchase_request_lines
             (id, purchase_request_id, item_id, qty, est_unit_cost, note, sort_order) \
             VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![
                nanoid::nanoid!(),
                request_id,
                line.item_id,
                money::money(&qty),
                money::money(&cost),
                line.note,
                index as i64
            ],
        )
        .map_err(sqlite)?;
    }
    Ok(total)
}

// ── Settings ────────────────────────────────────────────────────────────

fn auto_approve_limit(conn: &Connection) -> Result<Option<String>, Failure> {
    let value: Option<Option<String>> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?",
            params![AUTO_APPROVE_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(sqlite)?;
    let value = value
        .flatten()
        .map(|text| jsfmt::js_trim(&text).to_string())
        .filter(|text| !text.is_empty());
    Ok(value)
}

// ── Channels ────────────────────────────────────────────────────────────

fn list_requests(conn: &Connection, payload: &Value) -> Result<Vec<Value>, Failure> {
    let mut sql = format!("{PR_SELECT} WHERE r.deleted_at IS NULL");
    let mut values: Vec<SqlValue> = Vec::new();
    if let Some(status) = text(payload, "status").filter(|value| !value.is_empty()) {
        sql.push_str(" AND r.status = ?");
        values.push(SqlValue::Text(status.to_string()));
    }
    sql.push_str(" ORDER BY r.created_at DESC");
    let mut statement = conn.prepare(&sql).map_err(sqlite)?;
    let rows = statement
        .query_map(rusqlite::params_from_iter(values), request_from_row)
        .map_err(sqlite)?;
    let mut out = Vec::new();
    for row in rows {
        let row = row.map_err(sqlite)?;
        out.push(request_shape(conn, &row)?);
    }
    Ok(out)
}

fn create_request(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let id = nanoid::nanoid!();
    let lines = payload_lines(payload);
    let transaction = conn.unchecked_transaction().map_err(sqlite)?;
    let document_number = sequences::allocate(&transaction, now, ctx_actor, "purchase_request")
        .map_err(core_failure)?;
    transaction
        .execute(
            "INSERT INTO purchase_requests
             (id, document_number, status, requested_by_user_id, needed_by_utc, note, \
              created_at, updated_at) \
             VALUES (?, ?, 'draft', ?, ?, ?, ?, ?)",
            params![
                id,
                document_number,
                ctx_actor,
                opt_int(payload, "neededByUtc"),
                nullable_text(payload, "note"),
                now,
                now
            ],
        )
        .map_err(sqlite)?;
    let total = write_lines(&transaction, &id, &lines)?;
    transaction
        .execute(
            "UPDATE purchase_requests SET estimated_total = ? WHERE id = ?",
            params![money::money(&total), id],
        )
        .map_err(sqlite)?;
    transaction.commit().map_err(sqlite)?;

    let after = get_request(conn, &id)?;
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "purchase_request",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(after.clone()),
        },
    )
    .map_err(core_failure)?;
    Ok(after)
}

fn update_request(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let id = text(payload, "id").unwrap_or_default().to_string();
    let before = read_request(conn, &id)?;
    assert_may_change(conn, ctx_actor, before.requested_by_user_id.as_deref())?;
    if before.status != "draft" {
        return Err(Failure::Plain(format!(
            "not_draft: request is {}",
            before.status
        )));
    }
    let lines = payload_lines(payload);
    let transaction = conn.unchecked_transaction().map_err(sqlite)?;
    let total = write_lines(&transaction, &id, &lines)?;
    transaction
        .execute(
            "UPDATE purchase_requests SET needed_by_utc = ?, note = ?, estimated_total = ?, \
             updated_at = ? WHERE id = ?",
            params![
                opt_int(payload, "neededByUtc"),
                nullable_text(payload, "note"),
                money::money(&total),
                now,
                id
            ],
        )
        .map_err(sqlite)?;
    transaction.commit().map_err(sqlite)?;

    let after = get_request(conn, &id)?;
    let before_shape = request_shape(conn, &before)?;
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "purchase_request",
            entity_id: &id,
            action: "update",
            before: Some(before_shape),
            after: Some(after.clone()),
        },
    )
    .map_err(core_failure)?;
    Ok(after)
}

fn delete_request(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    id: &str,
) -> Result<(), Failure> {
    let before = read_request(conn, id)?;
    assert_may_change(conn, ctx_actor, before.requested_by_user_id.as_deref())?;
    if before.status != "draft" {
        return Err(Failure::Plain(format!(
            "not_draft: request is {}",
            before.status
        )));
    }
    conn.execute(
        "UPDATE purchase_requests SET deleted_at = ?, updated_at = ? WHERE id = ?",
        params![now, now, id],
    )
    .map_err(sqlite)?;
    let before_shape = request_shape(conn, &before)?;
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "purchase_request",
            entity_id: id,
            action: "delete",
            before: Some(before_shape),
            after: None,
        },
    )
    .map_err(core_failure)?;
    Ok(())
}

fn move_status(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    id: &str,
    transition: &Transition<'_>,
) -> Result<Value, Failure> {
    let before = read_request(conn, id)?;
    let to = transition.to;
    if !transition.from.contains(&before.status.as_str()) {
        return Err(Failure::Plain(format!(
            "invalid_status_transition: {} → {to}",
            before.status
        )));
    }
    match transition.decision {
        Some(note) => {
            conn.execute(
                "UPDATE purchase_requests SET status = ?, decided_by_user_id = ?, decided_at_utc = ?, \
                 decision_note = ?, updated_at = ? WHERE id = ? AND status = ?",
                params![to, ctx_actor, now, note, now, id, before.status],
            )
            .map_err(sqlite)?;
        }
        None => {
            conn.execute(
                "UPDATE purchase_requests SET status = ?, updated_at = ? WHERE id = ? AND status = ?",
                params![to, now, id, before.status],
            )
            .map_err(sqlite)?;
        }
    }
    let after = get_request(conn, id)?;
    let before_shape = request_shape(conn, &before)?;
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "purchase_request",
            entity_id: id,
            action: "update",
            before: Some(before_shape),
            after: Some(after.clone()),
        },
    )
    .map_err(core_failure)?;
    Ok(after)
}

struct Transition<'a> {
    from: &'a [&'a str],
    to: &'a str,
    /// `Some(note)` records the decision; `None` leaves the decision fields alone.
    decision: Option<Option<&'a str>>,
}

fn submit_request(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    id: &str,
) -> Result<Value, Failure> {
    let before = read_request(conn, id)?;
    assert_may_change(conn, ctx_actor, before.requested_by_user_id.as_deref())?;
    let submitted = move_status(
        conn,
        now,
        ctx_actor,
        id,
        &Transition {
            from: &["draft"],
            to: "submitted",
            decision: None,
        },
    )?;
    let limit = auto_approve_limit(conn)?;
    if let Some(limit) = limit {
        let total = submitted
            .get("estimatedTotal")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if decimal(total)? <= decimal(&limit)? {
            conn.execute(
                "UPDATE purchase_requests SET status = 'approved', decided_at_utc = ?, \
                 decision_note = ? WHERE id = ? AND status = 'submitted'",
                params![now, "auto", id],
            )
            .map_err(sqlite)?;
            return get_request(conn, id);
        }
    }
    Ok(submitted)
}

fn order_request(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    payload: &Value,
) -> Result<String, Failure> {
    let id = text(payload, "id").unwrap_or_default().to_string();
    let supplier_id = text(payload, "supplierId").unwrap_or_default().to_string();
    let before = get_request(conn, &id)?;
    if before.get("status").and_then(Value::as_str) != Some("approved") {
        let status = before
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default();
        return Err(Failure::Plain(format!(
            "invalid_status_transition: {status} → ordered"
        )));
    }
    let (_supplier_id, default_currency) =
        masters::require_active_supplier(conn, &supplier_id).map_err(core_failure)?;
    let currency = if default_currency.is_empty() {
        crate::region::base_currency(conn)
    } else {
        default_currency
    };
    let lines = read_lines(conn, &id)?;
    // Design D5 defaults: the default purchase code when set; otherwise
    // 11 % only when the company is in Indonesia and the order is in the
    // base currency; else 0 %.
    let default_code_id = taxes::default_tax_code_id(conn, "purchase");
    let country = region::effective(conn).country;
    let indonesian = country == "ID";
    let base = region::base_currency(conn);
    let is_base = currency == base;
    let tax_rate = if default_code_id.is_some() {
        "0"
    } else if indonesian && is_base {
        "11"
    } else {
        "0"
    };
    let po_lines = lines
        .iter()
        .map(|line| {
            let description = match line.note.as_deref().filter(|note| !note.is_empty()) {
                Some(note) => format!("{}: {}", line.name, note),
                None => line.name.clone(),
            };
            PurchaseOrderLineInput {
                item_id: Some(line.item_id.clone()),
                description,
                qty: line.qty.clone(),
                unit_price: line.est_unit_cost.clone(),
                tax_rate: tax_rate.to_string(),
                tax_code_id: default_code_id.clone(),
            }
        })
        .collect();
    let transaction = conn.unchecked_transaction().map_err(sqlite)?;
    let created = purchasing::create_purchase_order_in_tx(
        &transaction,
        now,
        ctx_actor,
        &CreatePurchaseOrderInput {
            supplier_id: supplier_id.clone(),
            currency_code: currency,
            issued_at_utc: None,
            lines: Some(po_lines),
            subtotal: None,
            total: None,
            fx_rate_locked_at: None,
            created_by_user_id: ctx_actor.map(str::to_string),
            prices_include_tax: false,
        },
    )
    .map_err(Failure::Plain)?;
    let purchase_order_id = created
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    transaction
        .execute(
            "UPDATE purchase_requests SET status = 'ordered', purchase_order_id = ?, updated_at = ? \
             WHERE id = ? AND status = 'approved'",
            params![purchase_order_id, now, id],
        )
        .map_err(sqlite)?;
    audit::write(
        &transaction,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "purchase_request",
            entity_id: &id,
            action: "update",
            before: None,
            after: Some(json!({
                "status": "ordered",
                "purchaseOrderId": purchase_order_id,
            })),
        },
    )
    .map_err(core_failure)?;
    transaction.commit().map_err(sqlite)?;
    Ok(purchase_order_id)
}

fn set_limit(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    payload: &Value,
) -> Result<(), Failure> {
    let limit = nullable_text(payload, "autoApproveLimit");
    if let Some(limit) = &limit {
        match decimal(limit) {
            Ok(value) if !value.is_sign_negative() => {}
            _ => return Err(Failure::Plain(format!("invalid_limit: {limit}"))),
        }
    }
    settings::set_setting(conn, now, ctx_actor, AUTO_APPROVE_KEY, limit.as_deref())
        .map_err(core_failure)?;
    Ok(())
}

// ── Dispatch ────────────────────────────────────────────────────────────

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let now = core.now();
    let conn = &core.conn;
    let result = (|| -> Result<Value, Failure> {
        match channel {
            "purchaseRequests:list" => Ok(json!({
                "ok": true,
                "requests": list_requests(conn, payload)?,
            })),
            "purchaseRequests:create" => Ok(json!({
                "ok": true,
                "request": create_request(conn, now, ctx_actor, payload)?,
            })),
            "purchaseRequests:update" => Ok(json!({
                "ok": true,
                "request": update_request(conn, now, ctx_actor, payload)?,
            })),
            "purchaseRequests:delete" => {
                let id = text(payload, "id").unwrap_or_default();
                delete_request(conn, now, ctx_actor, id)?;
                Ok(json!({ "ok": true }))
            }
            "purchaseRequests:submit" => {
                let id = text(payload, "id").unwrap_or_default();
                Ok(json!({
                    "ok": true,
                    "request": submit_request(conn, now, ctx_actor, id)?,
                }))
            }
            "purchaseRequests:approve" => {
                let id = text(payload, "id").unwrap_or_default();
                Ok(json!({
                    "ok": true,
                    "request": move_status(
                        conn,
                        now,
                        ctx_actor,
                        id,
                        &Transition {
                            from: &["submitted"],
                            to: "approved",
                            decision: Some(text(payload, "note")),
                        },
                    )?,
                }))
            }
            "purchaseRequests:reject" => {
                let id = text(payload, "id").unwrap_or_default();
                Ok(json!({
                    "ok": true,
                    "request": move_status(
                        conn,
                        now,
                        ctx_actor,
                        id,
                        &Transition {
                            from: &["submitted"],
                            to: "rejected",
                            decision: Some(text(payload, "note")),
                        },
                    )?,
                }))
            }
            "purchaseRequests:cancel" => {
                let id = text(payload, "id").unwrap_or_default();
                let before = read_request(conn, id)?;
                assert_may_change(conn, ctx_actor, before.requested_by_user_id.as_deref())?;
                Ok(json!({
                    "ok": true,
                    "request": move_status(
                        conn,
                        now,
                        ctx_actor,
                        id,
                        &Transition {
                            from: &["draft", "submitted", "approved"],
                            to: "cancelled",
                            decision: None,
                        },
                    )?,
                }))
            }
            "purchaseRequests:order" => Ok(json!({
                "ok": true,
                "purchaseOrderId": order_request(conn, now, ctx_actor, payload)?,
            })),
            "purchaseRequests:getConfig" => Ok(json!({
                "ok": true,
                "autoApproveLimit": auto_approve_limit(conn)?,
            })),
            "purchaseRequests:setConfig" => {
                set_limit(conn, now, ctx_actor, payload)?;
                Ok(json!({ "ok": true }))
            }
            _ => Ok(guard::internal_error("not wired")),
        }
    })();
    match result {
        Ok(value) => value,
        Err(error) => envelope(error),
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    const NOW: i64 = 1_700_000_000;

    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().expect("open memory db");
        let migrations = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle");
        crate::db::migrate(&mut conn, &migrations).expect("apply migrations");
        conn.execute(
            "INSERT INTO currencies (code, name, symbol) VALUES ('IDR', 'Rupiah', 'Rp')",
            [],
        )
        .expect("currency");
        conn.execute(
            "INSERT INTO suppliers (id, code, name, default_currency)
             VALUES ('sup-1', 'SUP-1', 'Supplier', 'IDR')",
            [],
        )
        .expect("supplier");
        conn.execute(
            "INSERT INTO items (id, sku, name, uom, default_cost, sell_price, min_qty,
                is_active, item_type, created_at, updated_at)
             VALUES ('item-1', 'SKU-1', 'Item', 'pcs', '0', '0', '0', 1, 'stock', ?1, ?1)",
            params![NOW],
        )
        .expect("item");
        conn.execute(
            "INSERT INTO purchase_requests (id, status, estimated_total, created_at, updated_at)
             VALUES ('pr-1', 'approved', '200', ?1, ?1)",
            params![NOW],
        )
        .expect("purchase request");
        conn.execute(
            "INSERT INTO purchase_request_lines (id, purchase_request_id, item_id, qty,
                est_unit_cost)
             VALUES ('prl-1', 'pr-1', 'item-1', '2.0000', '100.0000')",
            [],
        )
        .expect("purchase request line");
        conn
    }

    #[test]
    fn a_request_update_failure_rolls_back_the_purchase_order() {
        let conn = conn();
        conn.execute_batch(
            "CREATE TRIGGER fail_request_update BEFORE UPDATE ON purchase_requests
             BEGIN SELECT RAISE(ABORT, 'request update boom'); END;",
        )
        .expect("trigger");

        let error = order_request(
            &conn,
            NOW,
            None,
            &json!({ "id": "pr-1", "supplierId": "sup-1" }),
        )
        .expect_err("the trigger must refuse the purchase request update");
        let message = match &error {
            Failure::Plain(message) => message.clone(),
            Failure::Forbidden => String::new(),
        };
        assert!(
            message.contains("request update boom"),
            "unexpected error: {message}"
        );

        let orders: i64 = conn
            .query_row("SELECT COUNT(*) FROM purchase_orders", [], |row| row.get(0))
            .expect("purchase order count");
        assert_eq!(
            orders, 0,
            "the purchase order must roll back with the request update"
        );

        let (status, purchase_order_id): (String, Option<String>) = conn
            .query_row(
                "SELECT status, purchase_order_id FROM purchase_requests WHERE id = 'pr-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("purchase request");
        assert_eq!(
            (status.as_str(), purchase_order_id.as_deref()),
            ("approved", None)
        );
    }
}
