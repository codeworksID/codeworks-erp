//! `pricing:*` channel handlers and the cross-module `price_for`.
//!
//! Mirrors `src/main/pricing/service.ts#listPriceLists` through `#priceFor`:
//! price lists ordered by name (NOCASE), their items by item name then
//! numeric minimum quantity, replace-all prices with duplicate (item, min
//! qty) keys keeping the last value at the first key's position, and the
//! highest break a quantity reaches for `quote`.

use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use rust_decimal::prelude::ToPrimitive;
use rust_decimal::Decimal;
use serde_json::{json, Value};

use crate::audit::{self, Entry};
use crate::dispatch::Core;
use crate::error::CoreError;
use crate::guard;
use crate::jsfmt;
use crate::money;

type Failure = String;

fn sqlite_message(error: &rusqlite::Error) -> String {
    match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) => message.clone(),
        other => other.to_string(),
    }
}

fn db(error: rusqlite::Error) -> Failure {
    sqlite_message(&error)
}

/// decimal.js `new Decimal(text)`; a failure carries its exact message.
fn dec(text: &str) -> Result<Decimal, Failure> {
    jsfmt::parse_decimal(text).map_err(|_| format!("[DecimalError] Invalid argument: {text}"))
}

fn overflow() -> Failure {
    "[DecimalError] overflow".to_string()
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    match channel {
        "pricing:listLists" => list_lists(core),
        "pricing:getList" => get_list(core, payload),
        "pricing:saveList" => save_list(core, payload, ctx_actor),
        "pricing:deleteList" => delete_list(core, payload, ctx_actor),
        "pricing:setItems" => set_items(core, payload, ctx_actor),
        "pricing:assignCustomers" => assign_customers(core, payload),
        "pricing:quote" => quote(core, payload),
        _ => guard::internal_error("not wired"),
    }
}

fn text<'a>(payload: &'a Value, key: &str) -> &'a str {
    payload.get(key).and_then(Value::as_str).unwrap_or_default()
}

fn optional_text<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload.get(key).and_then(Value::as_str)
}

fn failure(message: Failure) -> Value {
    guard::internal_error(&message)
}

// ── Reads ─────────────────────────────────────────────────────────────────

fn query_lists(conn: &Connection) -> Result<Vec<Value>, Failure> {
    let mut statement = conn
        .prepare(
            "SELECT p.id, p.name, p.note, p.is_active,
               (SELECT COUNT(DISTINCT item_id) FROM price_list_items WHERE price_list_id = p.id) AS item_count,
               (SELECT COUNT(*) FROM customers WHERE price_list_id = p.id AND deleted_at IS NULL) AS customer_count
             FROM price_lists p ORDER BY p.name COLLATE NOCASE",
        )
        .map_err(db)?;
    let rows = statement
        .query_map([], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "name": row.get::<_, String>(1)?,
                "note": row.get::<_, Option<String>>(2)?,
                "isActive": row.get::<_, i64>(3)? == 1,
                "itemCount": row.get::<_, i64>(4)?,
                "customerCount": row.get::<_, i64>(5)?,
            }))
        })
        .map_err(db)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db)?;
    Ok(rows)
}

fn load_list(conn: &Connection, id: &str) -> Result<Value, Failure> {
    let summary = query_lists(conn)?
        .into_iter()
        .find(|list| list.get("id").and_then(Value::as_str) == Some(id));
    let Some(mut summary) = summary else {
        return Err(format!("price_list_not_found: {id}"));
    };
    let mut statement = conn
        .prepare(
            "SELECT l.item_id, i.sku, i.name, i.uom, i.sell_price, l.min_qty, l.price
             FROM price_list_items l JOIN items i ON i.id = l.item_id
             WHERE l.price_list_id = ?
             ORDER BY i.name COLLATE NOCASE, CAST(l.min_qty AS REAL)", // REAL: src/main/pricing/service.ts:96
        )
        .map_err(db)?;
    let items = statement
        .query_map(params![id], |row| {
            Ok(json!({
                "itemId": row.get::<_, String>(0)?,
                "sku": row.get::<_, String>(1)?,
                "name": row.get::<_, String>(2)?,
                "uom": row.get::<_, String>(3)?,
                "sellPrice": row.get::<_, String>(4)?,
                "minQty": row.get::<_, String>(5)?,
                "price": row.get::<_, String>(6)?,
            }))
        })
        .map_err(db)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db)?;
    let mut statement = conn
        .prepare(
            "SELECT id, code, name FROM customers
             WHERE price_list_id = ? AND deleted_at IS NULL ORDER BY name COLLATE NOCASE",
        )
        .map_err(db)?;
    let customers = statement
        .query_map(params![id], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "code": row.get::<_, Option<String>>(1)?,
                "name": row.get::<_, String>(2)?,
            }))
        })
        .map_err(db)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db)?;
    if let Value::Object(map) = &mut summary {
        map.insert("items".to_string(), Value::Array(items));
        map.insert("customers".to_string(), Value::Array(customers));
    }
    Ok(summary)
}

// ── Channels ──────────────────────────────────────────────────────────────

fn list_lists(core: &Core) -> Value {
    match query_lists(&core.conn) {
        Ok(lists) => json!({ "ok": true, "lists": lists }),
        Err(err) => failure(err),
    }
}

fn get_list(core: &Core, payload: &Value) -> Value {
    match load_list(&core.conn, text(payload, "id")) {
        Ok(list) => json!({ "ok": true, "list": list }),
        Err(err) => failure(err),
    }
}

fn save_list(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let now = core.now();
    let conn = &core.conn;
    let existing_id = optional_text(payload, "id");
    let name = jsfmt::js_trim(text(payload, "name")).to_string();
    if name.is_empty() {
        return failure("price_list_name_required".to_string());
    }
    let clash: Option<String> = match conn
        .query_row(
            "SELECT id FROM price_lists WHERE name = ? COLLATE NOCASE AND id <> ?",
            params![name, existing_id.unwrap_or("")],
            |row| row.get(0),
        )
        .optional()
        .map_err(db)
    {
        Ok(clash) => clash,
        Err(err) => return failure(err),
    };
    if clash.is_some() {
        return failure("price_list_name_taken".to_string());
    }
    let id = existing_id
        .map(str::to_string)
        .unwrap_or_else(|| nanoid::nanoid!());
    let update = existing_id.is_some_and(|id| !id.is_empty());
    let note = optional_text(payload, "note");
    let is_active = if payload.get("isActive").and_then(Value::as_bool) == Some(false) {
        0
    } else {
        1
    };
    let written = if update {
        conn.execute(
            "UPDATE price_lists SET name = ?, note = ?, is_active = ?, updated_at = ? WHERE id = ?",
            params![name, note, is_active, now, id],
        )
        .map(|changed| changed != 0)
        .map_err(db)
    } else {
        conn.execute(
            "INSERT INTO price_lists (id, name, note, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            params![id, name, note, is_active, now, now],
        )
        .map(|_| true)
        .map_err(db)
    };
    match written {
        Ok(true) => {}
        Ok(false) => return failure(format!("price_list_not_found: {id}")),
        Err(err) => return failure(err),
    }
    if id.is_empty() {
        return failure("entityId: too short".to_string());
    }
    if let Err(err) = audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "price_list",
            entity_id: &id,
            action: if update { "update" } else { "create" },
            before: None,
            after: Some(json!({ "name": name, "note": note })),
        },
    ) {
        return failure(err.to_string());
    }
    match query_lists(conn).map(|lists| {
        lists
            .into_iter()
            .find(|l| l.get("id").and_then(Value::as_str) == Some(id.as_str()))
    }) {
        Ok(Some(list)) => json!({ "ok": true, "list": list }),
        Ok(None) => failure(format!("price_list_not_found: {id}")),
        Err(err) => failure(err),
    }
}

fn set_items(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let now = core.now();
    let price_list_id = text(payload, "priceListId").to_string();
    if let Err(err) = load_list(&core.conn, &price_list_id) {
        return failure(err);
    }
    let items = payload
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut order: Vec<String> = Vec::new();
    let mut rows: HashMap<String, (String, Decimal, Decimal)> = HashMap::new();
    for item in &items {
        let raw_min = item
            .get("minQty")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let raw_price = item
            .get("price")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let item_id = item
            .get("itemId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let min_qty = match dec(if raw_min.is_empty() { "1" } else { raw_min }) {
            Ok(value) => value,
            Err(err) => return failure(err),
        };
        if min_qty <= Decimal::ZERO {
            return failure(format!("invalid_min_qty: {raw_min}"));
        }
        let price = match dec(raw_price) {
            Ok(value) => value,
            Err(err) => return failure(err),
        };
        if price < Decimal::ZERO {
            return failure(format!("invalid_price: {raw_price}"));
        }
        let key = format!("{}|{}", item_id, jsfmt::decimal_to_string(&min_qty));
        if !rows.contains_key(&key) {
            order.push(key.clone());
        }
        rows.insert(key, (item_id.to_string(), min_qty, price));
    }
    let transaction = match core.conn.unchecked_transaction() {
        Ok(transaction) => transaction,
        Err(err) => return failure(sqlite_message(&err)),
    };
    if let Err(err) = transaction.execute(
        "DELETE FROM price_list_items WHERE price_list_id = ?",
        params![price_list_id],
    ) {
        return failure(sqlite_message(&err));
    }
    for key in &order {
        let (item_id, min_qty, price) = &rows[key];
        let exists: Option<i64> = match transaction
            .query_row(
                "SELECT 1 FROM items WHERE id = ? AND deleted_at IS NULL",
                params![item_id],
                |row| row.get(0),
            )
            .optional()
        {
            Ok(exists) => exists,
            Err(err) => return failure(sqlite_message(&err)),
        };
        if exists.is_none() {
            return failure(format!("item_not_found: {item_id}"));
        }
        if let Err(err) = transaction.execute(
            "INSERT INTO price_list_items (id, price_list_id, item_id, min_qty, price) VALUES (?, ?, ?, ?, ?)",
            params![
                nanoid::nanoid!(),
                price_list_id,
                item_id,
                jsfmt::decimal_to_string(min_qty),
                money::money(price)
            ],
        ) {
            return failure(sqlite_message(&err));
        }
    }
    if let Err(err) = transaction.execute(
        "UPDATE price_lists SET updated_at = ? WHERE id = ?",
        params![now, price_list_id],
    ) {
        return failure(sqlite_message(&err));
    }
    if let Err(err) = transaction.commit() {
        return failure(sqlite_message(&err));
    }
    if let Err(err) = audit::write(
        &core.conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "price_list",
            entity_id: &price_list_id,
            action: "update",
            before: None,
            after: Some(json!({ "items": order.len() })),
        },
    ) {
        return failure(err.to_string());
    }
    match load_list(&core.conn, &price_list_id) {
        Ok(list) => json!({ "ok": true, "list": list }),
        Err(err) => failure(err),
    }
}

fn delete_list(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let now = core.now();
    let id = text(payload, "id").to_string();
    if let Err(err) = load_list(&core.conn, &id) {
        return failure(err);
    }
    let transaction = match core.conn.unchecked_transaction() {
        Ok(transaction) => transaction,
        Err(err) => return failure(sqlite_message(&err)),
    };
    let result = (|| -> Result<(), Failure> {
        transaction
            .execute(
                "UPDATE customers SET price_list_id = NULL WHERE price_list_id = ?",
                params![id],
            )
            .map_err(db)?;
        transaction
            .execute(
                "DELETE FROM price_list_items WHERE price_list_id = ?",
                params![id],
            )
            .map_err(db)?;
        transaction
            .execute("DELETE FROM price_lists WHERE id = ?", params![id])
            .map_err(db)?;
        transaction.commit().map_err(db)
    })();
    if let Err(err) = result {
        return failure(err);
    }
    if let Err(err) = audit::write(
        &core.conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "price_list",
            entity_id: &id,
            action: "delete",
            before: None,
            after: None,
        },
    ) {
        return failure(err.to_string());
    }
    json!({ "ok": true })
}

fn assign_customers(core: &mut Core, payload: &Value) -> Value {
    let now = core.now();
    let price_list_id = optional_text(payload, "priceListId");
    if let Some(id) = price_list_id.filter(|id| !id.is_empty()) {
        if let Err(err) = load_list(&core.conn, id) {
            return failure(err);
        }
    }
    let customers: Vec<String> = payload
        .get("customerIds")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let transaction = match core.conn.unchecked_transaction() {
        Ok(transaction) => transaction,
        Err(err) => return failure(sqlite_message(&err)),
    };
    for customer in &customers {
        if let Err(err) = transaction.execute(
            "UPDATE customers SET price_list_id = ?, updated_at = ? WHERE id = ?",
            params![price_list_id, now, customer],
        ) {
            return failure(sqlite_message(&err));
        }
    }
    if let Err(err) = transaction.commit() {
        return failure(sqlite_message(&err));
    }
    json!({ "ok": true })
}

fn quote(core: &Core, payload: &Value) -> Value {
    let customer_id = optional_text(payload, "customerId");
    let lines: Vec<(String, String)> = payload
        .get("lines")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|line| {
                    (
                        line.get("itemId")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string(),
                        line.get("qty")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string(),
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    let mut prices = Vec::with_capacity(lines.len());
    for (item_id, qty) in lines {
        match price_for(&core.conn, customer_id, &item_id, &qty) {
            Ok(price) => {
                let source = price
                    .get("source")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let value = price
                    .get("price")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                prices.push(json!({ "itemId": item_id, "price": value, "source": source }));
            }
            Err(err) => return failure(err.to_string()),
        }
    }
    json!({ "ok": true, "prices": prices })
}

/// `pricing/service.ts#priceFor`: the customer's (active) list price at the
/// highest break the quantity reaches, else the item's selling price.
pub(crate) fn price_for(
    conn: &Connection,
    customer_id: Option<&str>,
    item_id: &str,
    qty: &str,
) -> Result<Value, CoreError> {
    if let Some(customer_id) = customer_id {
        let qty = jsfmt::parse_decimal(if qty.is_empty() { "1" } else { qty })
            .map_err(|_| CoreError::Invalid(format!("[DecimalError] Invalid argument: {qty}")))?;
        let number = qty.to_f64().ok_or_else(|| CoreError::Invalid(overflow()))?; // REAL: src/main/pricing/service.ts:257
                                                                                  // REAL: src/main/pricing/service.ts:254-255 (CAST(l.min_qty AS REAL))
        let row: Option<Option<String>> = conn
            .query_row(
                "SELECT l.price FROM price_list_items l
                 JOIN customers c ON c.price_list_id = l.price_list_id
                 JOIN price_lists p ON p.id = l.price_list_id AND p.is_active = 1
                 WHERE c.id = ? AND l.item_id = ? AND CAST(l.min_qty AS REAL) <= ?
                 ORDER BY CAST(l.min_qty AS REAL) DESC LIMIT 1",
                params![customer_id, item_id, number],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(Some(price)) = row {
            return Ok(json!({ "price": price, "source": "priceList" }));
        }
    }
    let sell: Option<Option<String>> = conn
        .query_row(
            "SELECT sell_price FROM items WHERE id = ?",
            params![item_id],
            |row| row.get(0),
        )
        .optional()?;
    let price = sell.flatten().unwrap_or_else(|| "0".to_string());
    Ok(json!({ "price": price, "source": "item" }))
}
