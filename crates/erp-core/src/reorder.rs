//! `reorder:*` channels: reorder rules, suggestions and draft purchase orders (D11).

use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use rust_decimal::Decimal;
use serde_json::{json, Value};

use crate::audit::{self, Entry};
use crate::dispatch::Core;
use crate::error::CoreError;
use crate::guard;
use crate::jsfmt;
use crate::money;
use crate::purchasing::{self, CreatePurchaseOrderInput, PurchaseOrderLineInput};
use crate::region;
use crate::taxes;

pub(crate) enum ReorderError {
    NotFound(String),
    NotStock(String),
    Purchasing(String),
    Core(CoreError),
    Sqlite(rusqlite::Error),
}

impl ReorderError {
    fn envelope(&self) -> Value {
        match self {
            ReorderError::NotFound(message) => json!({
                "ok": false,
                "code": "NOT_FOUND",
                "message": message,
            }),
            ReorderError::NotStock(sku) => json!({
                "ok": false,
                "code": "REORDER_NOT_STOCK",
                "message": format!("reorder_not_stock: {sku}"),
            }),
            ReorderError::Purchasing(message) => guard::internal_error(message),
            ReorderError::Core(error) => guard::internal_error(&error.to_string()),
            ReorderError::Sqlite(error) => guard::internal_error(&error.to_string()),
        }
    }
}

impl From<rusqlite::Error> for ReorderError {
    fn from(error: rusqlite::Error) -> ReorderError {
        ReorderError::Sqlite(error)
    }
}

impl From<CoreError> for ReorderError {
    fn from(error: CoreError) -> ReorderError {
        ReorderError::Core(error)
    }
}

fn parse_dec(text: &str) -> Result<Decimal, ReorderError> {
    jsfmt::parse_decimal(text).map_err(ReorderError::Core)
}

fn text(payload: &Value, key: &str) -> String {
    payload
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn optional_text(payload: &Value, key: &str) -> Option<String> {
    payload.get(key).and_then(Value::as_str).map(str::to_string)
}

fn money_text(value: &Decimal) -> String {
    money::money(value)
}

fn list_rules(conn: &Connection, payload: &Value) -> Result<Value, ReorderError> {
    let item_id = optional_text(payload, "itemId");
    let warehouse_id = optional_text(payload, "warehouseId");
    let mut stmt = conn.prepare(
        "SELECT r.item_id, i.sku, i.name, r.warehouse_id, w.code, w.name, \
         r.reorder_level, r.reorder_qty \
         FROM reorder_rules r \
         JOIN items i ON i.id = r.item_id \
         JOIN warehouses w ON w.id = r.warehouse_id \
         WHERE (?1 IS NULL OR r.item_id = ?1) \
           AND (?2 IS NULL OR r.warehouse_id = ?2) \
         ORDER BY i.sku ASC, w.code ASC",
    )?;
    let rows = stmt.query_map(params![item_id, warehouse_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, String>(5)?,
            row.get::<_, String>(6)?,
            row.get::<_, String>(7)?,
        ))
    })?;
    let mut rules = Vec::new();
    for row in rows {
        let (item_id, sku, item_name, warehouse_id, warehouse_code, warehouse_name, level, qty) =
            row?;
        rules.push(json!({
            "itemId": item_id,
            "sku": sku,
            "itemName": item_name,
            "warehouseId": warehouse_id,
            "warehouseCode": warehouse_code,
            "warehouseName": warehouse_name,
            "reorderLevel": money_text(&parse_dec(&level)?),
            "reorderQty": money_text(&parse_dec(&qty)?),
        }));
    }
    Ok(json!({ "ok": true, "rules": rules }))
}

fn save_rule(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, ReorderError> {
    let item_id = text(payload, "itemId");
    let warehouse_id = text(payload, "warehouseId");
    let item: Option<(String, String, String)> = conn
        .query_row(
            "SELECT sku, name, item_type FROM items WHERE id = ?1 AND deleted_at IS NULL",
            params![item_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((sku, item_name, item_type)) = item else {
        return Err(ReorderError::NotFound(format!("item_not_found: {item_id}")));
    };
    if item_type == "service" {
        return Err(ReorderError::NotStock(sku));
    }
    let warehouse: Option<(String, String)> = conn
        .query_row(
            "SELECT code, name FROM warehouses WHERE id = ?1",
            params![warehouse_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((warehouse_code, warehouse_name)) = warehouse else {
        return Err(ReorderError::NotFound(format!(
            "warehouse_not_found: {warehouse_id}"
        )));
    };
    let level_text = text(payload, "reorderLevel");
    let qty_text = text(payload, "reorderQty");
    let level = money_text(&parse_dec(&level_text)?);
    let qty = money_text(&parse_dec(&qty_text)?);
    let after = json!({
        "itemId": item_id,
        "sku": sku,
        "itemName": item_name,
        "warehouseId": warehouse_id,
        "warehouseCode": warehouse_code,
        "warehouseName": warehouse_name,
        "reorderLevel": level,
        "reorderQty": qty,
    });
    let tx = conn.unchecked_transaction()?;
    let existing: Option<(String, String)> = tx
        .query_row(
            "SELECT reorder_level, reorder_qty FROM reorder_rules \
             WHERE item_id = ?1 AND warehouse_id = ?2",
            params![item_id, warehouse_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let before = match existing {
        Some((old_level, old_qty)) => Some(json!({
            "itemId": item_id,
            "sku": sku,
            "itemName": item_name,
            "warehouseId": warehouse_id,
            "warehouseCode": warehouse_code,
            "warehouseName": warehouse_name,
            "reorderLevel": money_text(&parse_dec(&old_level)?),
            "reorderQty": money_text(&parse_dec(&old_qty)?),
        })),
        None => None,
    };
    tx.execute(
        "INSERT INTO reorder_rules (item_id, warehouse_id, reorder_level, reorder_qty, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5) \
         ON CONFLICT(item_id, warehouse_id) DO UPDATE SET \
           reorder_level = excluded.reorder_level, \
           reorder_qty = excluded.reorder_qty, \
           updated_at = excluded.updated_at",
        params![item_id, warehouse_id, level, qty, now],
    )?;
    audit::write(
        &tx,
        now,
        actor,
        Entry {
            actor: None,
            entity: "reorder_rule",
            entity_id: &item_id,
            action: "save",
            before,
            after: Some(after.clone()),
        },
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true, "rule": after }))
}

fn delete_rule(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, ReorderError> {
    let item_id = text(payload, "itemId");
    let warehouse_id = text(payload, "warehouseId");
    let row: Option<(String, String, String, String, String, String)> = conn
        .query_row(
            "SELECT i.sku, i.name, w.code, w.name, r.reorder_level, r.reorder_qty \
             FROM reorder_rules r \
             JOIN items i ON i.id = r.item_id \
             JOIN warehouses w ON w.id = r.warehouse_id \
             WHERE r.item_id = ?1 AND r.warehouse_id = ?2",
            params![item_id, warehouse_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            },
        )
        .optional()?;
    let Some((sku, item_name, warehouse_code, warehouse_name, level, qty)) = row else {
        return Err(ReorderError::NotFound(format!(
            "reorder_rule_not_found: {item_id}"
        )));
    };
    let before = json!({
        "itemId": item_id,
        "sku": sku,
        "itemName": item_name,
        "warehouseId": warehouse_id,
        "warehouseCode": warehouse_code,
        "warehouseName": warehouse_name,
        "reorderLevel": money_text(&parse_dec(&level)?),
        "reorderQty": money_text(&parse_dec(&qty)?),
    });
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "DELETE FROM reorder_rules WHERE item_id = ?1 AND warehouse_id = ?2",
        params![item_id, warehouse_id],
    )?;
    audit::write(
        &tx,
        now,
        actor,
        Entry {
            actor: None,
            entity: "reorder_rule",
            entity_id: &item_id,
            action: "delete",
            before: Some(before),
            after: None,
        },
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true }))
}

fn on_hand(conn: &Connection, item_id: &str, warehouse_id: &str) -> Result<Decimal, ReorderError> {
    let row: Option<String> = conn
        .query_row(
            "SELECT qty FROM stock_levels WHERE item_id = ?1 AND warehouse_id = ?2",
            params![item_id, warehouse_id],
            |row| row.get(0),
        )
        .optional()?;
    match row {
        Some(qty) => parse_dec(&qty),
        None => Ok(Decimal::ZERO),
    }
}

pub(crate) fn on_order(
    conn: &Connection,
    item_id: &str,
    warehouse_id: &str,
    is_default: bool,
) -> Result<Decimal, ReorderError> {
    let lines: Vec<(String, String)> = {
        let mut stmt = conn.prepare(
            "SELECT pol.id, pol.qty \
             FROM purchase_order_lines pol \
             JOIN purchase_orders po ON po.id = pol.purchase_order_id \
             LEFT JOIN reorder_po_links link ON link.purchase_order_id = po.id \
             WHERE pol.item_id = ?1 \
               AND po.deleted_at IS NULL \
               AND po.status IN ('draft', 'sent', 'confirmed') \
               AND (link.warehouse_id = ?2 \
                    OR (link.purchase_order_id IS NULL AND ?3 = 1))",
        )?;
        let default_flag = if is_default { 1 } else { 0 };
        let rows = stmt.query_map(params![item_id, warehouse_id, default_flag], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    let mut stmt = conn.prepare(
        "SELECT grl.qty \
         FROM goods_receipt_lines grl \
         JOIN goods_receipts gr ON gr.id = grl.goods_receipt_id \
         WHERE grl.purchase_order_line_id = ?1 \
           AND gr.status IN ('received', 'billed')",
    )?;
    let mut total = Decimal::ZERO;
    for (line_id, qty) in lines {
        let receipts = stmt.query_map(params![line_id], |row| row.get::<_, String>(0))?;
        let mut received = Decimal::ZERO;
        for receipt in receipts {
            received += parse_dec(&receipt?)?;
        }
        let remaining = parse_dec(&qty)? - received;
        if remaining > Decimal::ZERO {
            total += remaining;
        }
    }
    Ok(total)
}

pub(crate) fn resolve_supplier(
    conn: &Connection,
    item_id: &str,
) -> Result<Option<(String, String)>, ReorderError> {
    let preferred: Option<Option<String>> = conn
        .query_row(
            "SELECT preferred_supplier_id FROM item_stock_settings WHERE item_id = ?1",
            params![item_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(Some(supplier_id)) = preferred {
        let active: Option<(String, String)> = conn
            .query_row(
                "SELECT id, name FROM suppliers WHERE id = ?1 AND deleted_at IS NULL",
                params![supplier_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if active.is_some() {
            return Ok(active);
        }
    }
    let latest: Option<(String, String, Option<i64>)> = conn
        .query_row(
            "SELECT po.supplier_id, coalesce(s.name, ''), s.deleted_at \
             FROM purchase_order_lines pol \
             JOIN purchase_orders po ON po.id = pol.purchase_order_id \
             LEFT JOIN suppliers s ON s.id = po.supplier_id \
             WHERE pol.item_id = ?1 \
               AND po.deleted_at IS NULL \
               AND po.status != 'cancelled' \
             ORDER BY po.issued_at_utc DESC, po.rowid DESC \
             LIMIT 1",
            params![item_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    match latest {
        Some((id, name, None)) => Ok(Some((id, name))),
        _ => Ok(None),
    }
}

struct SuggestionRow {
    item_id: String,
    warehouse_id: String,
    level: String,
    qty: String,
    sku: String,
    item_name: String,
    uom: String,
    warehouse_code: String,
    warehouse_name: String,
    is_default: i64,
}

fn suggestions(conn: &Connection, payload: &Value) -> Result<Value, ReorderError> {
    let warehouse_id = optional_text(payload, "warehouseId");
    let raw: Vec<SuggestionRow> = {
        let mut stmt = conn.prepare(
            "SELECT r.item_id, r.warehouse_id, r.reorder_level, r.reorder_qty, \
             i.sku, i.name, i.uom, w.code, w.name, w.is_default \
             FROM reorder_rules r \
             JOIN items i ON i.id = r.item_id \
             JOIN warehouses w ON w.id = r.warehouse_id \
             WHERE i.is_active = 1 AND i.deleted_at IS NULL \
               AND NOT EXISTS (SELECT 1 FROM boms b WHERE b.item_id = r.item_id AND b.is_active = 1) \
               AND (?1 IS NULL OR r.warehouse_id = ?1) \
             ORDER BY i.sku ASC, w.code ASC",
        )?;
        let rows = stmt.query_map(params![warehouse_id], |row| {
            Ok(SuggestionRow {
                item_id: row.get(0)?,
                warehouse_id: row.get(1)?,
                level: row.get(2)?,
                qty: row.get(3)?,
                sku: row.get(4)?,
                item_name: row.get(5)?,
                uom: row.get(6)?,
                warehouse_code: row.get(7)?,
                warehouse_name: row.get(8)?,
                is_default: row.get(9)?,
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    let mut suggestions = Vec::new();
    for row in raw {
        let SuggestionRow {
            item_id,
            warehouse_id,
            level,
            qty,
            sku,
            item_name,
            uom,
            warehouse_code,
            warehouse_name,
            is_default,
        } = row;
        let on_hand = on_hand(conn, &item_id, &warehouse_id)?;
        let on_order = on_order(conn, &item_id, &warehouse_id, is_default != 0)?;
        let level = parse_dec(&level)?;
        let total = on_hand + on_order;
        if total > level {
            continue;
        }
        let reorder_qty = parse_dec(&qty)?;
        let deficit = level - total;
        let suggested = if reorder_qty >= deficit {
            reorder_qty
        } else {
            deficit
        };
        let supplier = resolve_supplier(conn, &item_id)?;
        let (supplier_id, supplier_name) = match supplier {
            Some((id, name)) => (Value::String(id), Value::String(name)),
            None => (Value::Null, Value::Null),
        };
        suggestions.push(json!({
            "itemId": item_id,
            "sku": sku,
            "itemName": item_name,
            "uom": uom,
            "warehouseId": warehouse_id,
            "warehouseCode": warehouse_code,
            "warehouseName": warehouse_name,
            "onHand": money_text(&on_hand),
            "onOrder": money_text(&on_order),
            "reorderLevel": money_text(&level),
            "reorderQty": money_text(&reorder_qty),
            "suggestedQty": money_text(&suggested),
            "supplierId": supplier_id,
            "supplierName": supplier_name,
        }));
    }
    Ok(json!({ "ok": true, "suggestions": suggestions }))
}

fn latest_unit_price(
    conn: &Connection,
    item_id: &str,
    supplier_id: &str,
    currency: &str,
) -> Result<Option<String>, ReorderError> {
    let price: Option<String> = conn
        .query_row(
            "SELECT pol.unit_price \
             FROM purchase_order_lines pol \
             JOIN purchase_orders po ON po.id = pol.purchase_order_id \
             WHERE pol.item_id = ?1 \
               AND po.supplier_id = ?2 \
               AND po.currency_code = ?3 \
               AND po.deleted_at IS NULL \
               AND po.status != 'cancelled' \
             ORDER BY po.issued_at_utc DESC, po.rowid DESC, pol.sort_order DESC \
             LIMIT 1",
            params![item_id, supplier_id, currency],
            |row| row.get(0),
        )
        .optional()?;
    Ok(price)
}

fn create_purchase_orders(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, ReorderError> {
    struct ValidLine {
        supplier_id: String,
        warehouse_id: String,
        item_id: String,
        item_name: String,
        default_cost: String,
        default_currency: String,
        qty: String,
    }
    let raw_lines = payload
        .get("lines")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut validated: Vec<ValidLine> = Vec::new();
    for line in &raw_lines {
        let supplier_id = text(line, "supplierId");
        let item_id = text(line, "itemId");
        let warehouse_id = text(line, "warehouseId");
        let qty = text(line, "qty");
        let supplier: Option<String> = conn
            .query_row(
                "SELECT default_currency FROM suppliers WHERE id = ?1 AND deleted_at IS NULL",
                params![supplier_id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(default_currency) = supplier else {
            return Err(ReorderError::NotFound(format!(
                "supplier_not_found: {supplier_id}"
            )));
        };
        let item: Option<(String, String)> = conn
            .query_row(
                "SELECT name, default_cost FROM items WHERE id = ?1 AND is_active = 1 AND deleted_at IS NULL",
                params![item_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some((item_name, default_cost)) = item else {
            return Err(ReorderError::NotFound(format!("item_not_found: {item_id}")));
        };
        let warehouse: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM warehouses WHERE id = ?1",
                params![warehouse_id],
                |row| row.get(0),
            )
            .optional()?;
        if warehouse.is_none() {
            return Err(ReorderError::NotFound(format!(
                "warehouse_not_found: {warehouse_id}"
            )));
        }
        validated.push(ValidLine {
            supplier_id,
            warehouse_id,
            item_id,
            item_name,
            default_cost,
            default_currency,
            qty,
        });
    }
    struct Group {
        supplier_id: String,
        warehouse_id: String,
        default_currency: String,
        lines: Vec<ValidLine>,
    }
    let mut groups: Vec<Group> = Vec::new();
    let mut group_index: HashMap<(String, String), usize> = HashMap::new();
    for line in validated {
        let key = (line.supplier_id.clone(), line.warehouse_id.clone());
        if let Some(&idx) = group_index.get(&key) {
            groups[idx].lines.push(line);
        } else {
            let idx = groups.len();
            group_index.insert(key, idx);
            let supplier_id = line.supplier_id.clone();
            let warehouse_id = line.warehouse_id.clone();
            let default_currency = line.default_currency.clone();
            groups.push(Group {
                supplier_id,
                warehouse_id,
                default_currency,
                lines: vec![line],
            });
        }
    }
    let tx = conn.unchecked_transaction()?;
    let default_code_id = taxes::default_tax_code_id(&tx, "purchase");
    let country = region::effective(&tx).country;
    let indonesian = country == "ID";
    let base = region::base_currency(&tx);
    let mut ids: Vec<String> = Vec::new();
    for group in &groups {
        let currency = if group.default_currency.is_empty() {
            base.clone()
        } else {
            group.default_currency.clone()
        };
        let is_base = currency == base;
        let tax_rate = if default_code_id.is_some() {
            "0"
        } else if indonesian && is_base {
            "11"
        } else {
            "0"
        };
        let mut po_lines: Vec<PurchaseOrderLineInput> = Vec::new();
        for line in &group.lines {
            let last_price = latest_unit_price(&tx, &line.item_id, &group.supplier_id, &currency)?;
            let unit_price = match last_price {
                Some(price) => price,
                None => {
                    if is_base {
                        line.default_cost.clone()
                    } else {
                        "0".to_string()
                    }
                }
            };
            po_lines.push(PurchaseOrderLineInput {
                item_id: Some(line.item_id.clone()),
                description: line.item_name.clone(),
                qty: line.qty.clone(),
                unit_price,
                tax_rate: tax_rate.to_string(),
                tax_code_id: default_code_id.clone(),
            });
        }
        let created = purchasing::create_purchase_order_in_tx(
            &tx,
            now,
            actor,
            &CreatePurchaseOrderInput {
                supplier_id: group.supplier_id.clone(),
                currency_code: currency,
                issued_at_utc: Some(now),
                lines: Some(po_lines),
                subtotal: None,
                total: None,
                fx_rate_locked_at: None,
                created_by_user_id: actor.map(str::to_string),
                prices_include_tax: false,
            },
        )
        .map_err(ReorderError::Purchasing)?;
        let po_id = created
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        tx.execute(
            "INSERT INTO reorder_po_links (purchase_order_id, warehouse_id) VALUES (?1, ?2)",
            params![po_id, group.warehouse_id],
        )?;
        ids.push(po_id);
    }
    tx.commit()?;
    Ok(json!({ "ok": true, "purchaseOrderIds": ids }))
}

pub fn handle(core: &mut Core, channel: &str, payload: &Value, actor: Option<&str>) -> Value {
    let now = core.now();
    let conn = &core.conn;
    let result = match channel {
        "reorder:listRules" => list_rules(conn, payload),
        "reorder:saveRule" => save_rule(conn, now, actor, payload),
        "reorder:deleteRule" => delete_rule(conn, now, actor, payload),
        "reorder:suggestions" => suggestions(conn, payload),
        "reorder:createPurchaseOrders" => create_purchase_orders(conn, now, actor, payload),
        _ => {
            return json!({
                "ok": false,
                "code": "NOT_BUILT",
                "message": format!("not built yet: {channel}"),
            })
        }
    };
    match result {
        Ok(value) => value,
        Err(error) => error.envelope(),
    }
}
