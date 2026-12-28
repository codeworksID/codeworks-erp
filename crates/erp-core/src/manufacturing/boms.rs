//! `boms:*` channels: bills of materials (D4) and the explosion (D5).

use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection, OptionalExtension};
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Value};

use crate::audit::{self, Entry};
use crate::commerce;
use crate::dispatch::Core;
use crate::jsfmt;
use crate::manufacturing::{MfgError, MAX_BOM_DEPTH};
use crate::money;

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
    money::money(value)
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

fn add(left: Decimal, right: Decimal) -> Result<Decimal, MfgError> {
    left.checked_add(right).ok_or_else(overflow)
}

// ── Rows ────────────────────────────────────────────────────────────────

struct ItemRow {
    id: String,
    sku: String,
    name: String,
    item_type: String,
}

struct BomHeaderRow {
    id: String,
    item_id: String,
    sku: String,
    item_name: String,
    uom: String,
    output_qty: String,
    labour_cost: String,
    overhead_cost: String,
    is_active: i64,
    note: Option<String>,
    created_at: i64,
    updated_at: i64,
}

struct CheckedLine {
    component_item_id: String,
    qty: Decimal,
    note: Option<String>,
}

struct ActiveBom {
    id: String,
    output_qty: Decimal,
    labour_cost: Decimal,
    overhead_cost: Decimal,
}

struct ComponentLine {
    item_id: String,
    sku: String,
    item_name: String,
    uom: String,
    qty: Decimal,
}

struct Rollup {
    lines: Vec<Value>,
    material_cost: Decimal,
    labour_cost: Decimal,
    overhead_cost: Decimal,
    total: Decimal,
}

fn live_item(conn: &Connection, id: &str) -> Result<Option<ItemRow>, MfgError> {
    Ok(conn
        .query_row(
            "SELECT id, sku, name, item_type \
             FROM items WHERE id = ? AND deleted_at IS NULL",
            params![id],
            |row| {
                Ok(ItemRow {
                    id: row.get(0)?,
                    sku: row.get(1)?,
                    name: row.get(2)?,
                    item_type: row.get(3)?,
                })
            },
        )
        .optional()?)
}

fn read_header(conn: &Connection, id: &str) -> Result<Option<BomHeaderRow>, MfgError> {
    Ok(conn
        .query_row(
            "SELECT b.id, b.item_id, i.sku, i.name, i.uom, b.output_qty, b.labour_cost, \
                    b.overhead_cost, b.is_active, b.note, b.created_at, b.updated_at \
             FROM boms b JOIN items i ON i.id = b.item_id WHERE b.id = ?",
            params![id],
            |row| {
                Ok(BomHeaderRow {
                    id: row.get(0)?,
                    item_id: row.get(1)?,
                    sku: row.get(2)?,
                    item_name: row.get(3)?,
                    uom: row.get(4)?,
                    output_qty: row.get(5)?,
                    labour_cost: row.get(6)?,
                    overhead_cost: row.get(7)?,
                    is_active: row.get(8)?,
                    note: row.get(9)?,
                    created_at: row.get(10)?,
                    updated_at: row.get(11)?,
                })
            },
        )
        .optional()?)
}

fn read_lines(conn: &Connection, bom_id: &str) -> Result<Vec<Value>, MfgError> {
    let mut stmt = conn.prepare(
        "SELECT l.id, l.component_item_id, i.sku, i.name, i.uom, l.qty, l.note, \
                EXISTS(SELECT 1 FROM boms b \
                       WHERE b.item_id = l.component_item_id AND b.is_active = 1) \
         FROM bom_lines l JOIN items i ON i.id = l.component_item_id \
         WHERE l.bom_id = ? ORDER BY l.sort_order ASC",
    )?;
    let rows = stmt.query_map(params![bom_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, String>(5)?,
            row.get::<_, Option<String>>(6)?,
            row.get::<_, i64>(7)?,
        ))
    })?;
    let mut lines = Vec::new();
    for row in rows {
        let (id, component_item_id, sku, item_name, uom, qty, note, made) = row?;
        let qty = parse(&qty)?;
        lines.push(json!({
            "id": id,
            "componentItemId": component_item_id,
            "sku": sku,
            "itemName": item_name,
            "uom": uom,
            "qty": f4(&qty),
            "note": note,
            "made": made != 0,
        }));
    }
    Ok(lines)
}

fn bom_value(conn: &Connection, header: &BomHeaderRow) -> Result<Value, MfgError> {
    let lines = read_lines(conn, &header.id)?;
    let output_qty = parse(&header.output_qty)?;
    let labour_cost = parse(&header.labour_cost)?;
    let overhead_cost = parse(&header.overhead_cost)?;
    Ok(json!({
        "id": header.id,
        "itemId": header.item_id,
        "sku": header.sku,
        "itemName": header.item_name,
        "uom": header.uom,
        "outputQty": f4(&output_qty),
        "labourCost": f4(&labour_cost),
        "overheadCost": f4(&overhead_cost),
        "isActive": header.is_active == 1,
        "note": header.note,
        "createdAt": header.created_at,
        "updatedAt": header.updated_at,
        "lines": lines,
    }))
}

// ── Reusable walks (work orders use the cycle check, D7) ────────────────

/// True when `target_item_id` is `start_item_id` or reachable by following
/// BOM lines downward from `start_item_id` through ANY BOM (active or not).
/// `ignore_bom_item_id` drops that item's stored lines (an update replaces
/// its own lines with the request).
pub(crate) fn bom_reachable(
    conn: &Connection,
    start_item_id: &str,
    target_item_id: &str,
    ignore_bom_item_id: Option<&str>,
) -> Result<bool, MfgError> {
    if start_item_id == target_item_id {
        return Ok(true);
    }
    let mut stmt = conn.prepare(
        "SELECT b.item_id, l.component_item_id \
         FROM bom_lines l JOIN boms b ON b.id = l.bom_id \
         WHERE ?1 IS NULL OR b.item_id <> ?1",
    )?;
    let rows = stmt.query_map(params![ignore_bom_item_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut down: HashMap<String, Vec<String>> = HashMap::new();
    for row in rows {
        let (parent, component) = row?;
        down.entry(parent).or_default().push(component);
    }
    let mut visited: HashSet<String> = HashSet::new();
    visited.insert(start_item_id.to_string());
    let mut stack: Vec<String> = vec![start_item_id.to_string()];
    while let Some(current) = stack.pop() {
        if let Some(children) = down.get(&current) {
            for next in children {
                if next == target_item_id {
                    return Ok(true);
                }
                if visited.insert(next.clone()) {
                    stack.push(next.clone());
                }
            }
        }
    }
    Ok(false)
}

pub(crate) struct BomDepth {
    pub up: i64,
    pub down: i64,
}

fn walk_depth(
    id: &str,
    adj: &HashMap<String, Vec<String>>,
    memo: &mut HashMap<String, i64>,
    visiting: &mut HashSet<String>,
) -> i64 {
    if let Some(value) = memo.get(id) {
        return *value;
    }
    let Some(nexts) = adj.get(id) else {
        memo.insert(id.to_string(), 0);
        return 0;
    };
    if nexts.is_empty() {
        memo.insert(id.to_string(), 0);
        return 0;
    }
    if !visiting.insert(id.to_string()) {
        return MAX_BOM_DEPTH + 1;
    }
    let mut max = 0;
    for next in nexts {
        let value = walk_depth(next, adj, memo, visiting);
        if value > max {
            max = value;
        }
        if max >= MAX_BOM_DEPTH {
            break;
        }
    }
    visiting.remove(id);
    let result = (1 + max).min(MAX_BOM_DEPTH + 1);
    memo.insert(id.to_string(), result);
    result
}

/// Longest BOM chain below (`down`) and above (`up`) an item, counting
/// every BOM (active or not). `override_components` replaces the item's
/// stored BOM lines for the duration of this call.
pub(crate) fn bom_depth(
    conn: &Connection,
    item_id: &str,
    override_components: Option<&[String]>,
) -> Result<BomDepth, MfgError> {
    let mut stmt = conn.prepare(
        "SELECT b.item_id, l.component_item_id \
         FROM bom_lines l JOIN boms b ON b.id = l.bom_id",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut edges: Vec<(String, String)> = Vec::new();
    for row in rows {
        let (parent, component) = row?;
        if override_components.is_some() && parent == item_id {
            continue;
        }
        edges.push((parent, component));
    }
    if let Some(components) = override_components {
        for component in components {
            edges.push((item_id.to_string(), component.clone()));
        }
    }
    let mut down: HashMap<String, Vec<String>> = HashMap::new();
    let mut up: HashMap<String, Vec<String>> = HashMap::new();
    for (parent, component) in edges {
        down.entry(parent.clone())
            .or_default()
            .push(component.clone());
        up.entry(component).or_default().push(parent);
    }
    let down_chain = walk_depth(item_id, &down, &mut HashMap::new(), &mut HashSet::new());
    let up_chain = walk_depth(item_id, &up, &mut HashMap::new(), &mut HashSet::new());
    Ok(BomDepth {
        up: up_chain,
        down: down_chain,
    })
}

fn check_lines(
    conn: &Connection,
    bom_item_id: &str,
    payload: &Value,
) -> Result<Vec<CheckedLine>, MfgError> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut checked = Vec::new();
    let lines = payload
        .get("lines")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for line in lines {
        let component_id = line
            .get("componentItemId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let item = live_item(conn, component_id)?
            .ok_or_else(|| MfgError::NotFound(format!("item_not_found: {component_id}")))?;
        if item.item_type == "service" {
            return Err(MfgError::BomNotStock(item.sku));
        }
        if !seen.insert(item.id.clone()) {
            return Err(MfgError::BomDuplicate(item.sku));
        }
        if bom_reachable(conn, &item.id, bom_item_id, Some(bom_item_id))? {
            return Err(MfgError::BomCycle(item.sku));
        }
        let qty_raw = line.get("qty").and_then(Value::as_str).unwrap_or("0");
        let qty = round4(parse(qty_raw)?);
        let note = match line.get("note") {
            Some(Value::String(value)) => Some(value.clone()),
            _ => None,
        };
        checked.push(CheckedLine {
            component_item_id: item.id,
            qty,
            note,
        });
    }
    Ok(checked)
}

fn assert_depth(
    conn: &Connection,
    item_id: &str,
    sku: &str,
    lines: &[CheckedLine],
) -> Result<(), MfgError> {
    let components: Vec<String> = lines
        .iter()
        .map(|line| line.component_item_id.clone())
        .collect();
    let depth = bom_depth(conn, item_id, Some(&components))?;
    if depth.up + depth.down > MAX_BOM_DEPTH {
        return Err(MfgError::BomTooDeep(sku.to_string()));
    }
    Ok(())
}

fn insert_lines(conn: &Connection, bom_id: &str, lines: &[CheckedLine]) -> Result<(), MfgError> {
    for (index, line) in lines.iter().enumerate() {
        let qty = f4(&line.qty);
        conn.execute(
            "INSERT INTO bom_lines (id, bom_id, component_item_id, qty, note, sort_order) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                nanoid::nanoid!(),
                bom_id,
                line.component_item_id,
                qty,
                line.note,
                index as i64
            ],
        )?;
    }
    Ok(())
}

// ── Channels ────────────────────────────────────────────────────────────

fn list_boms(conn: &Connection, payload: &Value) -> Result<Value, MfgError> {
    let include_inactive = payload
        .get("includeInactive")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let item_id = payload.get("itemId").and_then(Value::as_str);
    let include_flag = if include_inactive { 1i64 } else { 0i64 };
    let mut stmt = conn.prepare(
        "SELECT b.id, b.item_id, i.sku, i.name, i.uom, b.output_qty, b.labour_cost, \
                b.overhead_cost, b.is_active, \
                (SELECT COUNT(*) FROM bom_lines l WHERE l.bom_id = b.id) \
         FROM boms b JOIN items i ON i.id = b.item_id \
         WHERE (?1 IS NULL OR b.item_id = ?1) AND (?2 = 1 OR b.is_active = 1) \
         ORDER BY i.sku ASC",
    )?;
    let rows = stmt.query_map(params![item_id, include_flag], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, String>(5)?,
            row.get::<_, String>(6)?,
            row.get::<_, String>(7)?,
            row.get::<_, i64>(8)?,
            row.get::<_, i64>(9)?,
        ))
    })?;
    let mut boms = Vec::new();
    for row in rows {
        let (
            id,
            item_id,
            sku,
            item_name,
            uom,
            output_qty,
            labour_cost,
            overhead_cost,
            is_active,
            line_count,
        ) = row?;
        let output_qty = parse(&output_qty)?;
        let labour_cost = parse(&labour_cost)?;
        let overhead_cost = parse(&overhead_cost)?;
        boms.push(json!({
            "id": id,
            "itemId": item_id,
            "sku": sku,
            "itemName": item_name,
            "uom": uom,
            "outputQty": f4(&output_qty),
            "labourCost": f4(&labour_cost),
            "overheadCost": f4(&overhead_cost),
            "isActive": is_active == 1,
            "lineCount": line_count,
        }));
    }
    Ok(json!({"ok": true, "boms": boms}))
}

fn get_bom(conn: &Connection, payload: &Value) -> Result<Value, MfgError> {
    let id = text(payload, "id");
    let header = read_header(conn, &id)?
        .ok_or_else(|| MfgError::NotFound(format!("bom_not_found: {id}")))?;
    let bom = bom_value(conn, &header)?;
    Ok(json!({"ok": true, "bom": bom}))
}

fn create_bom(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, MfgError> {
    let item_id = text(payload, "itemId");
    let item = live_item(conn, &item_id)?
        .ok_or_else(|| MfgError::NotFound(format!("item_not_found: {item_id}")))?;
    if item.item_type == "service" {
        return Err(MfgError::BomNotStock(item.sku.clone()));
    }
    let existing: Option<String> = conn
        .query_row(
            "SELECT id FROM boms WHERE item_id = ?",
            params![item.id],
            |row| row.get(0),
        )
        .optional()?;
    if existing.is_some() {
        return Err(MfgError::BomExists(item.sku.clone()));
    }
    let lines = check_lines(conn, &item.id, payload)?;
    assert_depth(conn, &item.id, &item.sku, &lines)?;

    let id = nanoid::nanoid!();
    let output_qty = round4(parse(&text(payload, "outputQty"))?);
    let labour_cost = round4(parse(&text(payload, "labourCost"))?);
    let overhead_cost = round4(parse(&text(payload, "overheadCost"))?);
    let is_active = payload
        .get("isActive")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let note = match payload.get("note") {
        Some(Value::String(value)) => Some(value.clone()),
        _ => None,
    };

    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO boms (id, item_id, output_qty, labour_cost, overhead_cost, is_active, \
                           note, created_by_user_id, created_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            id,
            item.id,
            f4(&output_qty),
            f4(&labour_cost),
            f4(&overhead_cost),
            if is_active { 1i64 } else { 0i64 },
            note,
            actor,
            now,
            now
        ],
    )?;
    insert_lines(&tx, &id, &lines)?;
    let header = read_header(&tx, &id)?
        .ok_or_else(|| MfgError::Internal("bom_not_found: created bom missing".to_string()))?;
    let bom = bom_value(&tx, &header)?;
    audit::write(
        &tx,
        now,
        actor,
        Entry {
            actor: None,
            entity: "bom",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(bom.clone()),
        },
    )?;
    tx.commit()?;
    Ok(json!({"ok": true, "bom": bom}))
}

fn update_bom(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, MfgError> {
    let id = text(payload, "id");
    let header = read_header(conn, &id)?
        .ok_or_else(|| MfgError::NotFound(format!("bom_not_found: {id}")))?;
    let lines = check_lines(conn, &header.item_id, payload)?;
    assert_depth(conn, &header.item_id, &header.sku, &lines)?;
    let before = bom_value(conn, &header)?;

    let output_qty = round4(parse(&text(payload, "outputQty"))?);
    let labour_cost = round4(parse(&text(payload, "labourCost"))?);
    let overhead_cost = round4(parse(&text(payload, "overheadCost"))?);
    let is_active = match payload.get("isActive").and_then(Value::as_bool) {
        Some(value) => value,
        None => header.is_active == 1,
    };
    let note = match payload.get("note") {
        None => header.note.clone(),
        Some(Value::Null) => None,
        Some(Value::String(value)) => Some(value.clone()),
        Some(_) => header.note.clone(),
    };

    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "UPDATE boms SET output_qty = ?1, labour_cost = ?2, overhead_cost = ?3, \
                is_active = ?4, note = ?5, updated_at = ?6 WHERE id = ?7",
        params![
            f4(&output_qty),
            f4(&labour_cost),
            f4(&overhead_cost),
            if is_active { 1i64 } else { 0i64 },
            note,
            now,
            id
        ],
    )?;
    tx.execute("DELETE FROM bom_lines WHERE bom_id = ?", params![id])?;
    insert_lines(&tx, &id, &lines)?;
    let header_after = read_header(&tx, &id)?
        .ok_or_else(|| MfgError::Internal("bom_not_found: updated bom missing".to_string()))?;
    let after = bom_value(&tx, &header_after)?;
    audit::write(
        &tx,
        now,
        actor,
        Entry {
            actor: None,
            entity: "bom",
            entity_id: &id,
            action: "update",
            before: Some(before),
            after: Some(after.clone()),
        },
    )?;
    tx.commit()?;
    Ok(json!({"ok": true, "bom": after}))
}

fn delete_bom(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, MfgError> {
    let id = text(payload, "id");
    let header = read_header(conn, &id)?
        .ok_or_else(|| MfgError::NotFound(format!("bom_not_found: {id}")))?;
    let used: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM work_orders WHERE bom_id = ? LIMIT 1",
            params![id],
            |row| row.get(0),
        )
        .optional()?;
    if used.is_some() {
        return Err(MfgError::BomInUse(id));
    }
    let before = bom_value(conn, &header)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM bom_lines WHERE bom_id = ?", params![id])?;
    tx.execute("DELETE FROM boms WHERE id = ?", params![id])?;
    audit::write(
        &tx,
        now,
        actor,
        Entry {
            actor: None,
            entity: "bom",
            entity_id: &id,
            action: "delete",
            before: Some(before),
            after: None,
        },
    )?;
    tx.commit()?;
    Ok(json!({"ok": true}))
}

fn active_bom(conn: &Connection, item_id: &str) -> Result<Option<ActiveBom>, MfgError> {
    let row = conn
        .query_row(
            "SELECT id, output_qty, labour_cost, overhead_cost \
             FROM boms WHERE item_id = ? AND is_active = 1",
            params![item_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            },
        )
        .optional()?;
    match row {
        Some((id, output_qty, labour_cost, overhead_cost)) => Ok(Some(ActiveBom {
            id,
            output_qty: parse(&output_qty)?,
            labour_cost: parse(&labour_cost)?,
            overhead_cost: parse(&overhead_cost)?,
        })),
        None => Ok(None),
    }
}

fn active_bom_lines(conn: &Connection, bom_id: &str) -> Result<Vec<ComponentLine>, MfgError> {
    let mut stmt = conn.prepare(
        "SELECT l.component_item_id, i.sku, i.name, i.uom, l.qty \
         FROM bom_lines l JOIN items i ON i.id = l.component_item_id \
         WHERE l.bom_id = ? ORDER BY l.sort_order ASC",
    )?;
    let rows = stmt.query_map(params![bom_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
        ))
    })?;
    let mut lines = Vec::new();
    for row in rows {
        let (item_id, sku, item_name, uom, qty) = row?;
        lines.push(ComponentLine {
            item_id,
            sku,
            item_name,
            uom,
            qty: parse(&qty)?,
        });
    }
    Ok(lines)
}

fn stock_state(
    conn: &Connection,
    item_id: &str,
    warehouse_id: &str,
) -> Result<(Decimal, Decimal), MfgError> {
    let row = conn
        .query_row(
            "SELECT qty, avg_cost FROM stock_levels WHERE item_id = ? AND warehouse_id = ?",
            params![item_id, warehouse_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    match row {
        Some((qty, avg)) => Ok((parse(&qty)?, parse(&avg)?)),
        None => Ok((Decimal::ZERO, Decimal::ZERO)),
    }
}

fn rollup_with_bom(
    conn: &Connection,
    item_id: &str,
    bom: &ActiveBom,
    qty: Decimal,
    level: i64,
    warehouse_id: &str,
) -> Result<Rollup, MfgError> {
    if level >= MAX_BOM_DEPTH {
        return Err(MfgError::BomTooDeep(item_id.to_string()));
    }
    let mut lines: Vec<Value> = Vec::new();
    let mut material_cost = Decimal::ZERO;
    for line in active_bom_lines(conn, &bom.id)? {
        let req = round4(div(mul(line.qty, qty)?, bom.output_qty)?);
        let (on_hand, avg) = stock_state(conn, &line.item_id, warehouse_id)?;
        if let Some(child_bom) = active_bom(conn, &line.item_id)? {
            let child = rollup_with_bom(
                conn,
                &line.item_id,
                &child_bom,
                req,
                level + 1,
                warehouse_id,
            )?;
            let unit_cost = if req.is_zero() {
                Decimal::ZERO
            } else {
                round4(div(child.total, req)?)
            };
            lines.push(json!({
                "level": level + 1,
                "itemId": line.item_id,
                "sku": line.sku,
                "itemName": line.item_name,
                "uom": line.uom,
                "qty": f4(&req),
                "made": true,
                "onHand": f4(&on_hand),
                "unitCost": f4(&unit_cost),
                "cost": f4(&child.total),
            }));
            lines.extend(child.lines);
            material_cost = add(material_cost, child.total)?;
        } else {
            let cost = round4(mul(req, avg)?);
            lines.push(json!({
                "level": level + 1,
                "itemId": line.item_id,
                "sku": line.sku,
                "itemName": line.item_name,
                "uom": line.uom,
                "qty": f4(&req),
                "made": false,
                "onHand": f4(&on_hand),
                "unitCost": f4(&avg),
                "cost": f4(&cost),
            }));
            material_cost = add(material_cost, cost)?;
        }
    }
    let labour_cost = round4(mul(qty, bom.labour_cost)?);
    let overhead_cost = round4(mul(qty, bom.overhead_cost)?);
    let total = add(add(material_cost, labour_cost)?, overhead_cost)?;
    Ok(Rollup {
        lines,
        material_cost,
        labour_cost,
        overhead_cost,
        total,
    })
}

fn rollup(
    conn: &Connection,
    item_id: &str,
    qty: Decimal,
    level: i64,
    warehouse_id: &str,
) -> Result<Rollup, MfgError> {
    let bom =
        active_bom(conn, item_id)?.ok_or_else(|| MfgError::NoActiveBom(item_id.to_string()))?;
    rollup_with_bom(conn, item_id, &bom, qty, level, warehouse_id)
}

fn explode(conn: &Connection, now: i64, payload: &Value) -> Result<Value, MfgError> {
    let item_id = text(payload, "itemId");
    let item = live_item(conn, &item_id)?
        .ok_or_else(|| MfgError::NotFound(format!("item_not_found: {item_id}")))?;
    let warehouse_id = match payload.get("warehouseId").and_then(Value::as_str) {
        Some(id) => {
            let exists: Option<String> = conn
                .query_row(
                    "SELECT id FROM warehouses WHERE id = ?",
                    params![id],
                    |row| row.get(0),
                )
                .optional()?;
            if exists.is_none() {
                return Err(MfgError::NotFound(format!("warehouse_not_found: {id}")));
            }
            id.to_string()
        }
        None => commerce::default_warehouse_id(conn, now)?,
    };
    if active_bom(conn, &item.id)?.is_none() {
        return Err(MfgError::NoActiveBom(item.sku.clone()));
    }
    let qty = parse(&text(payload, "qty"))?;
    let rolled = rollup(conn, &item.id, qty, 0, &warehouse_id)?;
    let unit_cost = if qty.is_zero() {
        Decimal::ZERO
    } else {
        round4(div(rolled.total, qty)?)
    };
    Ok(json!({
        "ok": true,
        "itemId": item.id,
        "sku": item.sku,
        "itemName": item.name,
        "qty": f4(&qty),
        "warehouseId": warehouse_id,
        "lines": rolled.lines,
        "materialCost": f4(&rolled.material_cost),
        "labourCost": f4(&rolled.labour_cost),
        "overheadCost": f4(&rolled.overhead_cost),
        "totalCost": f4(&rolled.total),
        "unitCost": f4(&unit_cost),
    }))
}

pub fn handle(core: &mut Core, channel: &str, payload: &Value, actor: Option<&str>) -> Value {
    let now = core.now();
    let conn = &core.conn;
    let result = match channel {
        "boms:list" => list_boms(conn, payload),
        "boms:get" => get_bom(conn, payload),
        "boms:create" => create_bom(conn, now, actor, payload),
        "boms:update" => update_bom(conn, now, actor, payload),
        "boms:delete" => delete_bom(conn, now, actor, payload),
        "boms:explode" => explode(conn, now, payload),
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn test_conn() -> Connection {
        let conn = Connection::open_in_memory().expect("open memory db");
        conn.execute_batch(
            "CREATE TABLE boms (
               id TEXT PRIMARY KEY NOT NULL,
               item_id TEXT NOT NULL,
               output_qty TEXT NOT NULL DEFAULT '1.0000',
               labour_cost TEXT NOT NULL DEFAULT '0.0000',
               overhead_cost TEXT NOT NULL DEFAULT '0.0000',
               is_active INTEGER NOT NULL DEFAULT 1,
               note TEXT,
               created_by_user_id TEXT,
               created_at INTEGER NOT NULL DEFAULT 0,
               updated_at INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE bom_lines (
               id TEXT PRIMARY KEY NOT NULL,
               bom_id TEXT NOT NULL,
               component_item_id TEXT NOT NULL,
               qty TEXT NOT NULL DEFAULT '1.0000',
               note TEXT,
               sort_order INTEGER NOT NULL DEFAULT 0
             );",
        )
        .expect("schema");
        conn
    }

    fn insert_bom(conn: &Connection, item_id: &str, components: &[&str], active: bool) {
        let bom_id = format!("bom-{item_id}");
        conn.execute(
            "INSERT INTO boms (id, item_id, is_active) VALUES (?1, ?2, ?3)",
            params![bom_id, item_id, if active { 1i64 } else { 0i64 }],
        )
        .expect("insert bom");
        for (index, component) in components.iter().enumerate() {
            conn.execute(
                "INSERT INTO bom_lines (id, bom_id, component_item_id, sort_order) \
                 VALUES (?1, ?2, ?3, ?4)",
                params![
                    format!("line-{item_id}-{index}"),
                    bom_id,
                    component,
                    index as i64
                ],
            )
            .expect("insert line");
        }
    }

    #[test]
    fn cycle_check_walks_inactive_boms() {
        let conn = test_conn();
        insert_bom(&conn, "it-sub", &["it-plain"], true);
        // The FG BOM is inactive, but its lines still count for the walk.
        insert_bom(&conn, "it-fg", &["it-sub"], false);
        insert_bom(&conn, "it-x", &["it-fg"], true);

        assert!(
            bom_reachable(&conn, "it-x", "it-sub", Some("it-sub")).expect("reachable"),
            "inactive FG BOM must still close the cycle through it"
        );
        assert!(
            !bom_reachable(&conn, "it-x", "it-other", Some("it-sub")).expect("not reachable"),
            "unrelated items stay unreachable"
        );
        assert!(bom_reachable(&conn, "it-sub", "it-sub", None).expect("self"));
    }

    #[test]
    fn depth_counts_down_and_up_against_the_cap() {
        let conn = test_conn();
        // 20 levels below: d1 -> d2 -> ... -> d21.
        for i in 1..=20 {
            let parent = format!("it-d{i}");
            let child = format!("it-d{}", i + 1);
            insert_bom(&conn, &parent, &[child.as_str()], true);
        }
        let allowed = bom_depth(&conn, "it-d1", None).expect("depth");
        assert_eq!((allowed.up, allowed.down), (0, 20));
        assert_eq!(allowed.up + allowed.down, MAX_BOM_DEPTH);

        let d0_components = vec!["it-d1".to_string()];
        let too_deep = bom_depth(&conn, "it-d0", Some(&d0_components)).expect("depth");
        assert_eq!((too_deep.up, too_deep.down), (0, 21));
        assert!(too_deep.up + too_deep.down > MAX_BOM_DEPTH);

        // A chain above counts too: d0 -> ... -> d20 (20 BOMs) plus d20 -> d21.
        let conn2 = test_conn();
        for i in 0..20 {
            let parent = format!("it-u{i}");
            let child = format!("it-u{}", i + 1);
            insert_bom(&conn2, &parent, &[child.as_str()], true);
        }
        let top = bom_depth(&conn2, "it-u0", None).expect("depth");
        assert_eq!((top.up, top.down), (0, 20));
        let leaf = bom_depth(&conn2, "it-u20", None).expect("depth");
        assert_eq!((leaf.up, leaf.down), (20, 0));
        let above = vec!["it-u21".to_string()];
        let refused = bom_depth(&conn2, "it-u20", Some(&above)).expect("depth");
        assert_eq!((refused.up, refused.down), (20, 1));
        assert!(refused.up + refused.down > MAX_BOM_DEPTH);
    }

    #[test]
    fn diamond_graph_walks_are_memoized_and_fast() {
        let conn = test_conn();
        // 20 levels x 2 items; each item points to both items of the next level.
        for level in 0..20 {
            let a = format!("it-a{level}");
            let b = format!("it-b{level}");
            let next_a = format!("it-a{}", level + 1);
            let next_b = format!("it-b{}", level + 1);
            let children = [next_a.as_str(), next_b.as_str()];
            insert_bom(&conn, &a, &children, true);
            insert_bom(&conn, &b, &children, true);
        }
        let started = Instant::now();
        assert!(bom_reachable(&conn, "it-a0", "it-b20", None).expect("reachable"));
        assert!(!bom_reachable(&conn, "it-b20", "it-a0", None).expect("not reachable"));
        let top = bom_depth(&conn, "it-a0", None).expect("depth");
        let bottom = bom_depth(&conn, "it-b20", None).expect("depth");
        let elapsed = started.elapsed();

        assert_eq!((top.up, top.down), (0, 20));
        assert_eq!((bottom.up, bottom.down), (20, 0));
        assert!(
            elapsed < Duration::from_secs(1),
            "diamond walk took {elapsed:?}"
        );
    }
}
