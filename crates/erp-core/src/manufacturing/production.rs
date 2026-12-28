//! `production:*` channels: production plan and work order creation (D12).

use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Value};

use crate::commerce;
use crate::dispatch::Core;
use crate::jsfmt;
use crate::manufacturing::work_orders::{create_work_order, NewWorkOrder};
use crate::manufacturing::MfgError;
use crate::money;
use crate::reorder::{on_order, resolve_supplier};

// ── Helpers ─────────────────────────────────────────────────────────────

fn text(payload: &Value, key: &str) -> String {
    payload
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn parse(raw: &str) -> Result<Decimal, MfgError> {
    jsfmt::parse_decimal(raw).map_err(MfgError::from)
}

fn round4(value: Decimal) -> Decimal {
    value.round_dp_with_strategy(4, RoundingStrategy::MidpointAwayFromZero)
}

fn f4(value: &Decimal) -> String {
    money::money(&round4(*value))
}

fn overflow() -> MfgError {
    MfgError::Internal("[DecimalError] overflow".to_string())
}

fn mul(left: Decimal, right: Decimal) -> Result<Decimal, MfgError> {
    left.checked_mul(right).ok_or_else(overflow)
}

fn div(left: Decimal, right: Decimal) -> Result<Decimal, MfgError> {
    if right.is_zero() {
        return Err(MfgError::Internal("division by zero".to_string()));
    }
    left.checked_div(right).ok_or_else(overflow)
}

fn in_transaction<T>(
    conn: &Connection,
    f: impl FnOnce(&Connection) -> Result<T, MfgError>,
) -> Result<T, MfgError> {
    if conn.is_autocommit() {
        let tx = conn.unchecked_transaction()?;
        let value = f(&tx)?;
        tx.commit()?;
        Ok(value)
    } else {
        f(conn)
    }
}

fn warehouse_exists(conn: &Connection, id: &str) -> Result<bool, MfgError> {
    let row: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM warehouses WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(row.is_some())
}

fn stock_on_hand(
    conn: &Connection,
    item_id: &str,
    warehouse_id: &str,
) -> Result<Decimal, MfgError> {
    let row: Option<String> = conn
        .query_row(
            "SELECT qty FROM stock_levels WHERE item_id = ?1 AND warehouse_id = ?2",
            params![item_id, warehouse_id],
            |row| row.get(0),
        )
        .optional()?;
    match row {
        Some(qty) => parse(&qty),
        None => Ok(Decimal::ZERO),
    }
}

fn open_work_orders(
    conn: &Connection,
    item_id: &str,
    warehouse_id: &str,
) -> Result<Decimal, MfgError> {
    let mut stmt = conn.prepare(
        "SELECT qty FROM work_orders \
         WHERE item_id = ?1 AND warehouse_id = ?2 AND status = 'draft'",
    )?;
    let rows = stmt.query_map(params![item_id, warehouse_id], |row| {
        row.get::<_, String>(0)
    })?;
    let mut total = Decimal::ZERO;
    for row in rows {
        total += parse(&row?)?;
    }
    Ok(total)
}

fn reserved_qty(conn: &Connection, item_id: &str, warehouse_id: &str) -> Result<Decimal, MfgError> {
    let mut stmt = conn.prepare(
        "SELECT m.required_qty \
         FROM work_order_materials m \
         JOIN work_orders w ON w.id = m.work_order_id \
         WHERE m.item_id = ?1 AND w.warehouse_id = ?2 AND w.status = 'draft'",
    )?;
    let rows = stmt.query_map(params![item_id, warehouse_id], |row| {
        row.get::<_, String>(0)
    })?;
    let mut total = Decimal::ZERO;
    for row in rows {
        total += parse(&row?)?;
    }
    Ok(total)
}

fn sales_order_demand(conn: &Connection, item_id: &str) -> Result<Decimal, MfgError> {
    let lines: Vec<(String, String)> = {
        let mut stmt = conn.prepare(
            "SELECT l.id, l.qty \
             FROM sales_order_lines l \
             JOIN sales_orders o ON o.id = l.sales_order_id \
             WHERE l.item_id = ?1 \
               AND o.status = 'confirmed' \
               AND o.deleted_at IS NULL",
        )?;
        let rows = stmt.query_map(params![item_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    let mut delivered_stmt = conn.prepare(
        "SELECT dl.qty \
         FROM delivery_order_lines dl \
         JOIN delivery_orders d ON d.id = dl.delivery_order_id \
         WHERE dl.sales_order_line_id = ?1 \
           AND d.status <> 'void' \
           AND d.deleted_at IS NULL",
    )?;
    let mut demand = Decimal::ZERO;
    for (line_id, qty) in lines {
        let mut delivered = Decimal::ZERO;
        let receipts = delivered_stmt.query_map(params![line_id], |row| row.get::<_, String>(0))?;
        for receipt in receipts {
            delivered += parse(&receipt?)?;
        }
        let remaining = parse(&qty)? - delivered;
        if remaining > Decimal::ZERO {
            demand += remaining;
        }
    }
    Ok(demand)
}

fn rule_for(
    conn: &Connection,
    item_id: &str,
    warehouse_id: &str,
) -> Result<Option<(Decimal, Decimal)>, MfgError> {
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT reorder_level, reorder_qty FROM reorder_rules \
             WHERE item_id = ?1 AND warehouse_id = ?2",
            params![item_id, warehouse_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    match row {
        Some((level, qty)) => Ok(Some((parse(&level)?, parse(&qty)?))),
        None => Ok(None),
    }
}

struct GraphBom {
    output_qty: Decimal,
    lines: Vec<(String, Decimal)>,
}

struct Candidate {
    id: String,
    sku: String,
    name: String,
    uom: String,
    item_type: String,
    level: i64,
}

// ── Plan ────────────────────────────────────────────────────────────────

fn plan_production(conn: &Connection, now: i64, payload: &Value) -> Result<Value, MfgError> {
    let include_sales_orders = payload
        .get("includeSalesOrders")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let include_reorder = payload
        .get("includeReorder")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let warehouse_id = match payload.get("warehouseId").and_then(Value::as_str) {
        Some(id) => {
            if !warehouse_exists(conn, id)? {
                return Err(MfgError::NotFound(format!("warehouse_not_found: {id}")));
            }
            id.to_string()
        }
        None => commerce::default_warehouse_id(conn, now)?,
    };
    let default_flag: Option<i64> = conn
        .query_row(
            "SELECT is_default FROM warehouses WHERE id = ?1",
            params![warehouse_id],
            |row| row.get(0),
        )
        .optional()?;
    let is_default = default_flag.unwrap_or(0) != 0;

    let headers: Vec<(String, String, String)> = {
        let mut stmt = conn.prepare(
            "SELECT b.id, b.item_id, b.output_qty \
             FROM boms b \
             JOIN items i ON i.id = b.item_id AND i.deleted_at IS NULL \
             WHERE b.is_active = 1 \
             ORDER BY b.item_id ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    let mut boms: HashMap<String, GraphBom> = HashMap::new();
    let mut item_by_bom_id: HashMap<String, String> = HashMap::new();
    for (bom_id, item_id, output_qty) in headers {
        item_by_bom_id.insert(bom_id, item_id.clone());
        boms.insert(
            item_id,
            GraphBom {
                output_qty: parse(&output_qty)?,
                lines: Vec::new(),
            },
        );
    }
    let bom_lines: Vec<(String, String, String)> = {
        let mut stmt = conn.prepare(
            "SELECT bl.bom_id, bl.component_item_id, bl.qty \
             FROM bom_lines bl \
             JOIN boms b ON b.id = bl.bom_id \
             JOIN items i ON i.id = b.item_id AND i.deleted_at IS NULL \
             WHERE b.is_active = 1 \
             ORDER BY bl.bom_id ASC, bl.sort_order ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    for (bom_id, component_item_id, qty) in bom_lines {
        let Some(item_id) = item_by_bom_id.get(&bom_id) else {
            continue;
        };
        let Some(bom) = boms.get_mut(item_id) else {
            continue;
        };
        bom.lines.push((component_item_id, parse(&qty)?));
    }

    let candidates: Vec<Candidate> = {
        let mut stmt = conn.prepare(
            "SELECT i.id, i.sku, i.name, i.uom, i.item_type \
             FROM items i \
             WHERE i.id IN ( \
               SELECT b.item_id \
               FROM boms b \
               JOIN items bi ON bi.id = b.item_id AND bi.deleted_at IS NULL \
               WHERE b.is_active = 1 \
               UNION \
               SELECT bl.component_item_id \
               FROM bom_lines bl \
               JOIN boms b ON b.id = bl.bom_id \
               JOIN items bi ON bi.id = b.item_id AND bi.deleted_at IS NULL \
               WHERE b.is_active = 1 \
             )",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(Candidate {
                id: row.get(0)?,
                sku: row.get(1)?,
                name: row.get(2)?,
                uom: row.get(3)?,
                item_type: row.get(4)?,
                level: 0,
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    let mut levels: HashMap<String, i64> = HashMap::new();
    for candidate in &candidates {
        levels.insert(candidate.id.clone(), 0);
    }
    for _ in 0..21 {
        let mut changed = false;
        for (parent_id, bom) in &boms {
            let parent_level = *levels.get(parent_id).unwrap_or(&0);
            for (component_item_id, _) in &bom.lines {
                let next = parent_level + 1;
                let entry = levels.entry(component_item_id.clone()).or_insert(0);
                if next > *entry {
                    *entry = next;
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    let mut candidates = candidates;
    for candidate in &mut candidates {
        candidate.level = *levels.get(&candidate.id).unwrap_or(&0);
    }
    candidates.sort_by(|a, b| {
        a.level
            .cmp(&b.level)
            .then_with(|| a.sku.as_str().cmp(b.sku.as_str()))
    });

    let mut dependents: HashMap<String, Decimal> = HashMap::new();
    for candidate in &candidates {
        dependents.insert(candidate.id.clone(), Decimal::ZERO);
    }

    let mut work_orders: Vec<Value> = Vec::new();
    let mut purchases: Vec<(String, Value)> = Vec::new();
    for candidate in &candidates {
        let on_hand = stock_on_hand(conn, &candidate.id, &warehouse_id)?;
        let dependent = *dependents.get(&candidate.id).unwrap_or(&Decimal::ZERO);
        if let Some(bom) = boms.get(&candidate.id) {
            let open_wo = open_work_orders(conn, &candidate.id, &warehouse_id)?;
            let reserved = reserved_qty(conn, &candidate.id, &warehouse_id)?;
            let so_demand = if include_sales_orders && is_default {
                sales_order_demand(conn, &candidate.id)?
            } else {
                Decimal::ZERO
            };
            let rule = if include_reorder {
                rule_for(conn, &candidate.id, &warehouse_id)?
            } else {
                None
            };
            if !(so_demand > Decimal::ZERO || rule.is_some() || dependent > Decimal::ZERO) {
                continue;
            }
            let projected = on_hand + open_wo - reserved - so_demand - dependent;
            let mut suggested = Decimal::ZERO;
            if let Some((reorder_level, reorder_qty)) = rule {
                if projected <= reorder_level {
                    let deficit = reorder_level - projected;
                    suggested = if reorder_qty >= deficit {
                        reorder_qty
                    } else {
                        deficit
                    };
                } else if projected < Decimal::ZERO {
                    suggested = -projected;
                }
            } else if projected < Decimal::ZERO {
                suggested = -projected;
            }
            let suggested = round4(suggested);
            if suggested <= Decimal::ZERO {
                continue;
            }
            work_orders.push(json!({
                "itemId": candidate.id,
                "sku": candidate.sku,
                "itemName": candidate.name,
                "uom": candidate.uom,
                "level": candidate.level,
                "onHand": f4(&on_hand),
                "openWorkOrders": f4(&open_wo),
                "reserved": f4(&reserved),
                "salesOrderDemand": f4(&so_demand),
                "dependentDemand": f4(&dependent),
                "reorderLevel": rule.map(|(level, _)| f4(&level)),
                "reorderQty": rule.map(|(_, qty)| f4(&qty)),
                "suggestedQty": f4(&suggested),
            }));
            for (component_item_id, qty) in &bom.lines {
                let add = round4(div(mul(*qty, suggested)?, bom.output_qty)?);
                let entry = dependents
                    .entry(component_item_id.clone())
                    .or_insert(Decimal::ZERO);
                *entry += add;
            }
        } else {
            if candidate.item_type == "service" {
                continue;
            }
            if dependent <= Decimal::ZERO {
                continue;
            }
            let on_order = on_order(conn, &candidate.id, &warehouse_id, is_default)?;
            let reserved = reserved_qty(conn, &candidate.id, &warehouse_id)?;
            let projected = on_hand + on_order - reserved - dependent;
            if projected >= Decimal::ZERO {
                continue;
            }
            let supplier = resolve_supplier(conn, &candidate.id)?;
            let (supplier_id, supplier_name) = match supplier {
                Some((id, name)) => (Some(id), Some(name)),
                None => (None, None),
            };
            purchases.push((
                candidate.sku.clone(),
                json!({
                    "itemId": candidate.id,
                    "sku": candidate.sku,
                    "itemName": candidate.name,
                    "uom": candidate.uom,
                    "onHand": f4(&on_hand),
                    "onOrder": f4(&on_order),
                    "reserved": f4(&reserved),
                    "dependentDemand": f4(&dependent),
                    "suggestedQty": f4(&(-projected)),
                    "supplierId": supplier_id,
                    "supplierName": supplier_name,
                }),
            ));
        }
    }
    purchases.sort_by(|a, b| a.0.cmp(&b.0));
    let purchases: Vec<Value> = purchases.into_iter().map(|(_, value)| value).collect();
    Ok(json!({
        "ok": true,
        "warehouseId": warehouse_id,
        "workOrders": work_orders,
        "purchases": purchases,
    }))
}

// ── Create work orders ──────────────────────────────────────────────────

fn create_production_work_orders(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, MfgError> {
    let warehouse_id = text(payload, "warehouseId");
    if !warehouse_exists(conn, &warehouse_id)? {
        return Err(MfgError::NotFound(format!(
            "warehouse_not_found: {warehouse_id}"
        )));
    }
    let issued_at_utc = payload
        .get("issuedAtUtc")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let raw_lines = payload
        .get("lines")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    struct Line {
        item_id: String,
        qty: String,
        due_at_utc: Option<i64>,
    }
    let mut lines: Vec<Line> = Vec::new();
    for raw in &raw_lines {
        let item_id = raw
            .get("itemId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let sku: Option<String> = conn
            .query_row(
                "SELECT sku FROM items WHERE id = ?1 AND deleted_at IS NULL",
                params![item_id],
                |row| row.get(0),
            )
            .optional()?;
        let sku = sku.ok_or_else(|| MfgError::NotFound(format!("item_not_found: {item_id}")))?;
        let bom: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM boms WHERE item_id = ?1 AND is_active = 1",
                params![item_id],
                |row| row.get(0),
            )
            .optional()?;
        if bom.is_none() {
            return Err(MfgError::NoActiveBom(sku));
        }
        lines.push(Line {
            item_id,
            qty: raw
                .get("qty")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            due_at_utc: raw.get("dueAtUtc").and_then(Value::as_i64),
        });
    }
    let mut ids: Vec<String> = Vec::new();
    in_transaction(conn, |tx| {
        for line in &lines {
            let input = NewWorkOrder {
                item_id: &line.item_id,
                warehouse_id: &warehouse_id,
                qty: &line.qty,
                issued_at_utc,
                due_at_utc: line.due_at_utc,
                note: None,
                parent_work_order_id: None,
            };
            let work_order = create_work_order(tx, now, actor, &input)?;
            let id = work_order
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            ids.push(id);
        }
        Ok(())
    })?;
    Ok(json!({ "ok": true, "workOrderIds": ids }))
}

pub fn handle(core: &mut Core, channel: &str, payload: &Value, actor: Option<&str>) -> Value {
    let now = core.now();
    let conn = &core.conn;
    let result = match channel {
        "production:plan" => plan_production(conn, now, payload),
        "production:createWorkOrders" => create_production_work_orders(conn, now, actor, payload),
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
