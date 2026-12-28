//! `workOrders:*` channels: drafts, list, update, delete, explode, complete and void (D6-D11).

use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection, OptionalExtension};
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Value};

use crate::accounting::{assert_period_open, require_system_account_in_tx};
use crate::audit::{self, Entry};
use crate::commerce::{self, BaseGlLine, BaseJournalInput, GlSide};
use crate::dispatch::Core;
use crate::inventory::{self, StockMoveInput};
use crate::jsfmt;
use crate::manufacturing::boms::bom_reachable;
use crate::manufacturing::{MfgError, MAX_BOM_DEPTH};
use crate::money;
use crate::region;
use crate::sequences;
use crate::stock_lots::{self, Direction, LotAllocation, RawLot};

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

fn sub(left: Decimal, right: Decimal) -> Result<Decimal, MfgError> {
    left.checked_sub(right).ok_or_else(overflow)
}

fn opt_f4(raw: &Option<String>) -> Result<Option<String>, MfgError> {
    match raw {
        Some(value) => Ok(Some(f4(&parse(value)?))),
        None => Ok(None),
    }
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

// ── Rows ────────────────────────────────────────────────────────────────

struct LiveItem {
    id: String,
    sku: String,
    item_type: String,
}

struct ActiveBom {
    id: String,
    output_qty: Decimal,
    labour_cost: Decimal,
    overhead_cost: Decimal,
}

struct ActiveBomLine {
    item_id: String,
    qty: Decimal,
}

struct NewMaterial {
    item_id: String,
    required_qty: Decimal,
}

struct WorkOrderHeader {
    id: String,
    document_number: Option<String>,
    status: String,
    item_id: String,
    sku: String,
    item_name: String,
    uom: String,
    bom_id: Option<String>,
    warehouse_id: String,
    warehouse_code: String,
    qty: String,
    labour_cost_per_unit: String,
    overhead_cost_per_unit: String,
    issued_at_utc: i64,
    due_at_utc: Option<i64>,
    parent_work_order_id: Option<String>,
    note: Option<String>,
    produced_qty: Option<String>,
    material_cost: Option<String>,
    labour_cost: Option<String>,
    overhead_cost: Option<String>,
    scrap_cost: Option<String>,
    total_cost: Option<String>,
    unit_cost: Option<String>,
    completed_at_utc: Option<i64>,
    voided_at_utc: Option<i64>,
    created_by_user_id: Option<String>,
    created_at: i64,
    updated_at: i64,
}

struct MaterialRow {
    id: String,
    item_id: String,
    sku: String,
    item_name: String,
    uom: String,
    required_qty: String,
    consumed_qty: Option<String>,
    scrap_qty: Option<String>,
    unit_cost: Option<String>,
    consumed_cost: Option<String>,
    scrap_cost: Option<String>,
}

struct CompleteMaterialInput {
    consumed_qty: Decimal,
    scrap_qty: Decimal,
    lots: Vec<RawLot>,
}

struct CompletePlan {
    id: String,
    item_id: String,
    consumed: Decimal,
    scrap: Decimal,
    issued: Decimal,
    allocation: Option<LotAllocation>,
}

struct WorkOrderMovement {
    id: String,
    item_id: String,
    warehouse_id: String,
    qty_in: String,
    qty_out: String,
    unit_cost: String,
}

struct SummaryRow {
    id: String,
    document_number: Option<String>,
    status: String,
    item_id: String,
    sku: String,
    item_name: String,
    warehouse_id: String,
    warehouse_code: String,
    qty: String,
    produced_qty: Option<String>,
    issued_at_utc: i64,
    due_at_utc: Option<i64>,
    parent_work_order_id: Option<String>,
    completed_at_utc: Option<i64>,
}

/// Input for D6 create, exported for `production:createWorkOrders` (TODO 7).
pub(crate) struct NewWorkOrder<'a> {
    pub(crate) item_id: &'a str,
    pub(crate) warehouse_id: &'a str,
    pub(crate) qty: &'a str,
    pub(crate) issued_at_utc: i64,
    pub(crate) due_at_utc: Option<i64>,
    pub(crate) note: Option<&'a str>,
    pub(crate) parent_work_order_id: Option<&'a str>,
}

// ── Queries ─────────────────────────────────────────────────────────────

fn live_item(conn: &Connection, id: &str) -> Result<Option<LiveItem>, MfgError> {
    Ok(conn
        .query_row(
            "SELECT id, sku, item_type FROM items WHERE id = ? AND deleted_at IS NULL",
            params![id],
            |row| {
                Ok(LiveItem {
                    id: row.get(0)?,
                    sku: row.get(1)?,
                    item_type: row.get(2)?,
                })
            },
        )
        .optional()?)
}

fn warehouse_exists(conn: &Connection, id: &str) -> Result<bool, MfgError> {
    let row: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM warehouses WHERE id = ?",
            params![id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(row.is_some())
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

fn active_bom_lines(conn: &Connection, bom_id: &str) -> Result<Vec<ActiveBomLine>, MfgError> {
    let mut stmt = conn.prepare(
        "SELECT component_item_id, qty FROM bom_lines \
         WHERE bom_id = ? ORDER BY sort_order ASC",
    )?;
    let rows = stmt.query_map(params![bom_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut lines = Vec::new();
    for row in rows {
        let (item_id, qty) = row?;
        lines.push(ActiveBomLine {
            item_id,
            qty: parse(&qty)?,
        });
    }
    Ok(lines)
}

fn read_work_order_header(
    conn: &Connection,
    id: &str,
) -> Result<Option<WorkOrderHeader>, MfgError> {
    Ok(conn
        .query_row(
            "SELECT w.id, w.document_number, w.status, w.item_id, i.sku, i.name, i.uom, \
                    w.bom_id, w.warehouse_id, wh.code, w.qty, w.labour_cost_per_unit, \
                    w.overhead_cost_per_unit, w.issued_at_utc, w.due_at_utc, \
                    w.parent_work_order_id, w.note, w.produced_qty, w.material_cost, \
                    w.labour_cost, w.overhead_cost, w.scrap_cost, w.total_cost, w.unit_cost, \
                    w.completed_at_utc, w.voided_at_utc, w.created_by_user_id, \
                    w.created_at, w.updated_at \
             FROM work_orders w \
             JOIN items i ON i.id = w.item_id \
             JOIN warehouses wh ON wh.id = w.warehouse_id \
             WHERE w.id = ?",
            params![id],
            |row| {
                Ok(WorkOrderHeader {
                    id: row.get(0)?,
                    document_number: row.get(1)?,
                    status: row.get(2)?,
                    item_id: row.get(3)?,
                    sku: row.get(4)?,
                    item_name: row.get(5)?,
                    uom: row.get(6)?,
                    bom_id: row.get(7)?,
                    warehouse_id: row.get(8)?,
                    warehouse_code: row.get(9)?,
                    qty: row.get(10)?,
                    labour_cost_per_unit: row.get(11)?,
                    overhead_cost_per_unit: row.get(12)?,
                    issued_at_utc: row.get(13)?,
                    due_at_utc: row.get(14)?,
                    parent_work_order_id: row.get(15)?,
                    note: row.get(16)?,
                    produced_qty: row.get(17)?,
                    material_cost: row.get(18)?,
                    labour_cost: row.get(19)?,
                    overhead_cost: row.get(20)?,
                    scrap_cost: row.get(21)?,
                    total_cost: row.get(22)?,
                    unit_cost: row.get(23)?,
                    completed_at_utc: row.get(24)?,
                    voided_at_utc: row.get(25)?,
                    created_by_user_id: row.get(26)?,
                    created_at: row.get(27)?,
                    updated_at: row.get(28)?,
                })
            },
        )
        .optional()?)
}

fn read_material_rows(
    conn: &Connection,
    work_order_id: &str,
) -> Result<Vec<MaterialRow>, MfgError> {
    let mut stmt = conn.prepare(
        "SELECT m.id, m.item_id, i.sku, i.name, i.uom, m.required_qty, m.consumed_qty, \
                m.scrap_qty, m.unit_cost, m.consumed_cost, m.scrap_cost \
         FROM work_order_materials m \
         JOIN items i ON i.id = m.item_id \
         WHERE m.work_order_id = ? \
         ORDER BY m.sort_order ASC",
    )?;
    let rows = stmt.query_map(params![work_order_id], |row| {
        Ok(MaterialRow {
            id: row.get(0)?,
            item_id: row.get(1)?,
            sku: row.get(2)?,
            item_name: row.get(3)?,
            uom: row.get(4)?,
            required_qty: row.get(5)?,
            consumed_qty: row.get(6)?,
            scrap_qty: row.get(7)?,
            unit_cost: row.get(8)?,
            consumed_cost: row.get(9)?,
            scrap_cost: row.get(10)?,
        })
    })?;
    let mut materials = Vec::new();
    for row in rows {
        materials.push(row?);
    }
    Ok(materials)
}

fn read_movement_lots(
    conn: &Connection,
    work_order_id: &str,
    item_id: &str,
    inbound: bool,
) -> Result<Vec<Value>, MfgError> {
    let mut stmt = conn.prepare(
        "SELECT l.lot_no, ml.qty, sm.qty_in, sm.qty_out \
         FROM stock_movement_lots ml \
         JOIN stock_movements sm ON sm.id = ml.movement_id \
         JOIN stock_lots l ON l.id = ml.lot_id \
         WHERE sm.ref_type = 'work_order' AND sm.ref_id = ?1 AND sm.item_id = ?2 \
         ORDER BY ml.rowid ASC",
    )?;
    let rows = stmt
        .query_map(params![work_order_id, item_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut lots = Vec::new();
    for (lot_no, qty, qty_in, qty_out) in rows {
        let marker = parse(if inbound { &qty_in } else { &qty_out })?;
        if marker <= Decimal::ZERO {
            continue;
        }
        lots.push(json!({
            "lotNo": lot_no,
            "qty": f4(&parse(&qty)?),
        }));
    }
    Ok(lots)
}

fn read_child_ids(conn: &Connection, work_order_id: &str) -> Result<Vec<String>, MfgError> {
    let mut stmt = conn
        .prepare("SELECT id FROM work_orders WHERE parent_work_order_id = ? ORDER BY rowid ASC")?;
    let rows = stmt.query_map(params![work_order_id], |row| row.get::<_, String>(0))?;
    let mut ids = Vec::new();
    for row in rows {
        ids.push(row?);
    }
    Ok(ids)
}

fn shape_work_order(conn: &Connection, id: &str) -> Result<Value, MfgError> {
    let row = read_work_order_header(conn, id)?
        .ok_or_else(|| MfgError::NotFound(format!("work_order_not_found: {id}")))?;
    let mut materials = Vec::new();
    for material in read_material_rows(conn, id)? {
        let lots = read_movement_lots(conn, id, &material.item_id, false)?;
        materials.push(json!({
            "id": material.id,
            "itemId": material.item_id,
            "sku": material.sku,
            "itemName": material.item_name,
            "uom": material.uom,
            "requiredQty": f4(&parse(&material.required_qty)?),
            "consumedQty": opt_f4(&material.consumed_qty)?,
            "scrapQty": opt_f4(&material.scrap_qty)?,
            "unitCost": opt_f4(&material.unit_cost)?,
            "consumedCost": opt_f4(&material.consumed_cost)?,
            "scrapCost": opt_f4(&material.scrap_cost)?,
            "lots": lots,
        }));
    }
    let child_ids = read_child_ids(conn, id)?;
    let output_lots = read_movement_lots(conn, id, &row.item_id, true)?;
    Ok(json!({
        "id": row.id,
        "documentNumber": row.document_number.unwrap_or_default(),
        "status": row.status,
        "itemId": row.item_id,
        "sku": row.sku,
        "itemName": row.item_name,
        "uom": row.uom,
        "bomId": row.bom_id.unwrap_or_default(),
        "warehouseId": row.warehouse_id,
        "warehouseCode": row.warehouse_code,
        "qty": f4(&parse(&row.qty)?),
        "labourCostPerUnit": f4(&parse(&row.labour_cost_per_unit)?),
        "overheadCostPerUnit": f4(&parse(&row.overhead_cost_per_unit)?),
        "issuedAtUtc": row.issued_at_utc,
        "dueAtUtc": row.due_at_utc,
        "parentWorkOrderId": row.parent_work_order_id,
        "note": row.note,
        "producedQty": opt_f4(&row.produced_qty)?,
        "materialCost": opt_f4(&row.material_cost)?,
        "labourCost": opt_f4(&row.labour_cost)?,
        "overheadCost": opt_f4(&row.overhead_cost)?,
        "scrapCost": opt_f4(&row.scrap_cost)?,
        "totalCost": opt_f4(&row.total_cost)?,
        "unitCost": opt_f4(&row.unit_cost)?,
        "completedAtUtc": row.completed_at_utc,
        "voidedAtUtc": row.voided_at_utc,
        "createdByUserId": row.created_by_user_id.unwrap_or_default(),
        "createdAt": row.created_at,
        "updatedAt": row.updated_at,
        "materials": materials,
        "childIds": child_ids,
        "outputLots": output_lots,
    }))
}

fn insert_materials(
    conn: &Connection,
    work_order_id: &str,
    materials: &[NewMaterial],
) -> Result<(), MfgError> {
    let mut stmt = conn.prepare(
        "INSERT INTO work_order_materials \
         (id, work_order_id, item_id, required_qty, consumed_qty, scrap_qty, unit_cost, \
          consumed_cost, scrap_cost, sort_order) \
         VALUES (?1, ?2, ?3, ?4, NULL, NULL, NULL, NULL, NULL, ?5)",
    )?;
    for (index, material) in materials.iter().enumerate() {
        stmt.execute(params![
            nanoid::nanoid!(),
            work_order_id,
            material.item_id.as_str(),
            f4(&material.required_qty),
            index as i64
        ])?;
    }
    Ok(())
}

fn snapshot_materials(
    conn: &Connection,
    bom: &ActiveBom,
    qty: Decimal,
) -> Result<Vec<NewMaterial>, MfgError> {
    let mut materials = Vec::new();
    for line in active_bom_lines(conn, &bom.id)? {
        materials.push(NewMaterial {
            item_id: line.item_id,
            required_qty: round4(div(mul(line.qty, qty)?, bom.output_qty)?),
        });
    }
    Ok(materials)
}

// ── D6 create ───────────────────────────────────────────────────────────

fn parse_lots_field(value: Option<&Value>) -> Result<Vec<RawLot>, MfgError> {
    let holder = json!({ "lots": value });
    Ok(stock_lots::parse_inline_lots(&holder)?.unwrap_or_default())
}

fn material_tracking(conn: &Connection, item_id: &str) -> Result<String, MfgError> {
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT i.item_type, COALESCE(s.tracking, 'none') \
             FROM items i LEFT JOIN item_stock_settings s ON s.item_id = i.id \
             WHERE i.id = ?",
            params![item_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    match row {
        Some((item_type, tracking)) if item_type != "service" => Ok(tracking),
        _ => Ok("none".to_string()),
    }
}

fn read_work_order_movements(
    conn: &Connection,
    work_order_id: &str,
) -> Result<Vec<WorkOrderMovement>, MfgError> {
    let mut stmt = conn.prepare(
        "SELECT id, item_id, warehouse_id, qty_in, qty_out, unit_cost \
         FROM stock_movements WHERE ref_type = 'work_order' AND ref_id = ? \
         ORDER BY rowid ASC",
    )?;
    let rows = stmt.query_map(params![work_order_id], |row| {
        Ok(WorkOrderMovement {
            id: row.get(0)?,
            item_id: row.get(1)?,
            warehouse_id: row.get(2)?,
            qty_in: row.get(3)?,
            qty_out: row.get(4)?,
            unit_cost: row.get(5)?,
        })
    })?;
    let mut movements = Vec::new();
    for row in rows {
        movements.push(row?);
    }
    Ok(movements)
}

fn create_work_order_inner(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    input: &NewWorkOrder,
) -> Result<Value, MfgError> {
    let item = live_item(conn, input.item_id)?
        .ok_or_else(|| MfgError::NotFound(format!("item_not_found: {}", input.item_id)))?;
    if !warehouse_exists(conn, input.warehouse_id)? {
        return Err(MfgError::NotFound(format!(
            "warehouse_not_found: {}",
            input.warehouse_id
        )));
    }
    let bom = active_bom(conn, &item.id)?.ok_or_else(|| MfgError::NoActiveBom(item.sku.clone()))?;
    let qty = round4(parse(input.qty)?);
    let materials = snapshot_materials(conn, &bom, qty)?;
    let id = nanoid::nanoid!();
    let document_number = sequences::allocate(conn, input.issued_at_utc, actor, "work_order")?;
    conn.execute(
        "INSERT INTO work_orders \
         (id, document_number, status, item_id, bom_id, warehouse_id, qty, \
          labour_cost_per_unit, overhead_cost_per_unit, issued_at_utc, due_at_utc, \
          parent_work_order_id, note, produced_qty, material_cost, labour_cost, \
          overhead_cost, scrap_cost, total_cost, unit_cost, completed_at_utc, \
          voided_at_utc, created_by_user_id, created_at, updated_at) \
         VALUES (?1, ?2, 'draft', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, \
                 NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?13, ?14, ?15)",
        params![
            id.as_str(),
            document_number.as_str(),
            item.id.as_str(),
            bom.id.as_str(),
            input.warehouse_id,
            f4(&qty),
            f4(&bom.labour_cost),
            f4(&bom.overhead_cost),
            input.issued_at_utc,
            input.due_at_utc,
            input.parent_work_order_id,
            input.note,
            actor,
            now,
            now
        ],
    )?;
    insert_materials(conn, &id, &materials)?;
    let work_order = shape_work_order(conn, &id)?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor: None,
            entity: "work_order",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(work_order.clone()),
        },
    )?;
    Ok(work_order)
}

/// D6 create, exported for `production:createWorkOrders` (TODO 7).
///
/// Joins an active caller transaction, or opens its own when called alone.
pub(crate) fn create_work_order(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    input: &NewWorkOrder,
) -> Result<Value, MfgError> {
    in_transaction(conn, |tx| create_work_order_inner(tx, now, actor, input))
}

// ── Channels ────────────────────────────────────────────────────────────

fn list_work_orders(conn: &Connection, payload: &Value) -> Result<Value, MfgError> {
    let status = payload.get("status").and_then(Value::as_str);
    let item_id = payload.get("itemId").and_then(Value::as_str);
    let warehouse_id = payload.get("warehouseId").and_then(Value::as_str);
    let mut stmt = conn.prepare(
        "SELECT w.id, w.document_number, w.status, w.item_id, i.sku, i.name, \
                w.warehouse_id, wh.code, w.qty, w.produced_qty, w.issued_at_utc, \
                w.due_at_utc, w.parent_work_order_id, w.completed_at_utc \
         FROM work_orders w \
         JOIN items i ON i.id = w.item_id \
         JOIN warehouses wh ON wh.id = w.warehouse_id \
         WHERE (?1 IS NULL OR w.status = ?1) \
           AND (?2 IS NULL OR w.item_id = ?2) \
           AND (?3 IS NULL OR w.warehouse_id = ?3) \
         ORDER BY w.issued_at_utc DESC, w.rowid DESC",
    )?;
    let rows = stmt.query_map(params![status, item_id, warehouse_id], |row| {
        Ok(SummaryRow {
            id: row.get(0)?,
            document_number: row.get(1)?,
            status: row.get(2)?,
            item_id: row.get(3)?,
            sku: row.get(4)?,
            item_name: row.get(5)?,
            warehouse_id: row.get(6)?,
            warehouse_code: row.get(7)?,
            qty: row.get(8)?,
            produced_qty: row.get(9)?,
            issued_at_utc: row.get(10)?,
            due_at_utc: row.get(11)?,
            parent_work_order_id: row.get(12)?,
            completed_at_utc: row.get(13)?,
        })
    })?;
    let mut work_orders = Vec::new();
    for row in rows {
        let row = row?;
        work_orders.push(json!({
            "id": row.id,
            "documentNumber": row.document_number.unwrap_or_default(),
            "status": row.status,
            "itemId": row.item_id,
            "sku": row.sku,
            "itemName": row.item_name,
            "warehouseId": row.warehouse_id,
            "warehouseCode": row.warehouse_code,
            "qty": f4(&parse(&row.qty)?),
            "producedQty": opt_f4(&row.produced_qty)?,
            "issuedAtUtc": row.issued_at_utc,
            "dueAtUtc": row.due_at_utc,
            "parentWorkOrderId": row.parent_work_order_id,
            "completedAtUtc": row.completed_at_utc,
        }));
    }
    Ok(json!({ "ok": true, "workOrders": work_orders }))
}

fn get_work_order(conn: &Connection, payload: &Value) -> Result<Value, MfgError> {
    let id = text(payload, "id");
    let work_order = shape_work_order(conn, &id)?;
    Ok(json!({ "ok": true, "workOrder": work_order }))
}

fn create_from_payload(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, MfgError> {
    let item_id = text(payload, "itemId");
    let warehouse_id = text(payload, "warehouseId");
    let qty = text(payload, "qty");
    let issued_at_utc = payload
        .get("issuedAtUtc")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let due_at_utc = payload.get("dueAtUtc").and_then(Value::as_i64);
    let note = payload.get("note").and_then(Value::as_str);
    let input = NewWorkOrder {
        item_id: &item_id,
        warehouse_id: &warehouse_id,
        qty: &qty,
        issued_at_utc,
        due_at_utc,
        note,
        parent_work_order_id: None,
    };
    let work_order = create_work_order(conn, now, actor, &input)?;
    Ok(json!({ "ok": true, "workOrder": work_order }))
}

fn update_work_order(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, MfgError> {
    let id = text(payload, "id");
    let header = read_work_order_header(conn, &id)?
        .ok_or_else(|| MfgError::NotFound(format!("work_order_not_found: {id}")))?;
    if header.status != "draft" {
        return Err(MfgError::work_order_not_draft(id));
    }

    if let Some(warehouse_id) = payload.get("warehouseId").and_then(Value::as_str) {
        if !warehouse_exists(conn, warehouse_id)? {
            return Err(MfgError::NotFound(format!(
                "warehouse_not_found: {warehouse_id}"
            )));
        }
    }

    let mut next_materials: Option<Vec<NewMaterial>> = None;
    if let Some(lines) = payload.get("materials").and_then(Value::as_array) {
        let mut seen: HashSet<String> = HashSet::new();
        let mut list = Vec::new();
        for line in lines {
            let item_id = line
                .get("itemId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let item = live_item(conn, item_id)?
                .ok_or_else(|| MfgError::NotFound(format!("item_not_found: {item_id}")))?;
            if item.item_type == "service" {
                return Err(MfgError::BomNotStock(item.sku));
            }
            if !seen.insert(item.id.clone()) {
                return Err(MfgError::BomDuplicate(item.sku));
            }
            if item.id == header.item_id || bom_reachable(conn, &item.id, &header.item_id, None)? {
                return Err(MfgError::BomCycle(item.sku));
            }
            let required_raw = line
                .get("requiredQty")
                .and_then(Value::as_str)
                .unwrap_or("0");
            list.push(NewMaterial {
                item_id: item.id,
                required_qty: round4(parse(required_raw)?),
            });
        }
        next_materials = Some(list);
    }

    let stored_qty = parse(&header.qty)?;
    let qty_input = payload.get("qty").and_then(Value::as_str);
    let qty = match qty_input {
        Some(raw) => round4(parse(raw)?),
        None => stored_qty,
    };
    if next_materials.is_none() && qty_input.is_some() && qty != stored_qty {
        let bom = active_bom(conn, &header.item_id)?
            .ok_or_else(|| MfgError::NoActiveBom(header.sku.clone()))?;
        next_materials = Some(snapshot_materials(conn, &bom, qty)?);
    }

    let warehouse_id = payload
        .get("warehouseId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| header.warehouse_id.clone());
    let labour_cost_per_unit = match payload.get("labourCostPerUnit").and_then(Value::as_str) {
        Some(raw) => f4(&round4(parse(raw)?)),
        None => header.labour_cost_per_unit.clone(),
    };
    let overhead_cost_per_unit = match payload.get("overheadCostPerUnit").and_then(Value::as_str) {
        Some(raw) => f4(&round4(parse(raw)?)),
        None => header.overhead_cost_per_unit.clone(),
    };
    let issued_at_utc = payload
        .get("issuedAtUtc")
        .and_then(Value::as_i64)
        .unwrap_or(header.issued_at_utc);
    let due_at_utc = match payload.get("dueAtUtc") {
        None => header.due_at_utc,
        Some(Value::Null) => None,
        Some(Value::Number(value)) => value.as_i64(),
        Some(_) => header.due_at_utc,
    };
    let note = match payload.get("note") {
        None => header.note.clone(),
        Some(Value::Null) => None,
        Some(Value::String(value)) => Some(value.clone()),
        Some(_) => header.note.clone(),
    };

    let work_order = in_transaction(conn, |tx| {
        tx.execute(
            "UPDATE work_orders \
             SET qty = ?1, warehouse_id = ?2, labour_cost_per_unit = ?3, \
                 overhead_cost_per_unit = ?4, issued_at_utc = ?5, due_at_utc = ?6, \
                 note = ?7, updated_at = ?8 \
             WHERE id = ?9",
            params![
                f4(&qty),
                warehouse_id.as_str(),
                labour_cost_per_unit.as_str(),
                overhead_cost_per_unit.as_str(),
                issued_at_utc,
                due_at_utc,
                note,
                now,
                id.as_str(),
            ],
        )?;
        if let Some(materials) = next_materials.as_deref() {
            tx.execute(
                "DELETE FROM work_order_materials WHERE work_order_id = ?",
                params![id.as_str()],
            )?;
            insert_materials(tx, &id, materials)?;
        }
        let after = shape_work_order(tx, &id)?;
        audit::write(
            tx,
            now,
            actor,
            Entry {
                actor: None,
                entity: "work_order",
                entity_id: &id,
                action: "update",
                before: None,
                after: Some(after.clone()),
            },
        )?;
        Ok(after)
    })?;
    Ok(json!({ "ok": true, "workOrder": work_order }))
}

fn delete_work_order(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, MfgError> {
    let id = text(payload, "id");
    let header = read_work_order_header(conn, &id)?
        .ok_or_else(|| MfgError::NotFound(format!("work_order_not_found: {id}")))?;
    if header.status != "draft" {
        return Err(MfgError::work_order_not_draft(id));
    }
    let before = shape_work_order(conn, &id)?;
    in_transaction(conn, |tx| {
        tx.execute(
            "UPDATE work_orders SET parent_work_order_id = NULL \
             WHERE parent_work_order_id = ?",
            params![id.as_str()],
        )?;
        tx.execute(
            "DELETE FROM work_order_materials WHERE work_order_id = ?",
            params![id.as_str()],
        )?;
        tx.execute("DELETE FROM work_orders WHERE id = ?", params![id.as_str()])?;
        audit::write(
            tx,
            now,
            actor,
            Entry {
                actor: None,
                entity: "work_order",
                entity_id: &id,
                action: "delete",
                before: Some(before.clone()),
                after: None,
            },
        )?;
        Ok(())
    })?;
    Ok(json!({ "ok": true }))
}

fn stock_on_hand(
    conn: &Connection,
    item_id: &str,
    warehouse_id: &str,
) -> Result<Decimal, MfgError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT qty FROM stock_levels WHERE item_id = ?1 AND warehouse_id = ?2",
            params![item_id, warehouse_id],
            |row| row.get(0),
        )
        .optional()?;
    match raw {
        Some(value) => parse(&value),
        None => Ok(Decimal::ZERO),
    }
}

fn reserved_others(
    conn: &Connection,
    item_id: &str,
    warehouse_id: &str,
    exclude_work_order_id: &str,
) -> Result<Decimal, MfgError> {
    let mut stmt = conn.prepare(
        "SELECT m.required_qty \
         FROM work_order_materials m \
         JOIN work_orders w ON w.id = m.work_order_id \
         WHERE m.item_id = ?1 AND w.warehouse_id = ?2 AND w.status = 'draft' \
           AND w.id <> ?3",
    )?;
    let rows = stmt.query_map(
        params![item_id, warehouse_id, exclude_work_order_id],
        |row| row.get::<_, String>(0),
    )?;
    let mut total = Decimal::ZERO;
    for row in rows {
        total = add(total, parse(&row?)?)?;
    }
    Ok(total)
}

fn children_qty(
    conn: &Connection,
    work_order_id: &str,
    item_id: &str,
) -> Result<Decimal, MfgError> {
    let mut stmt = conn.prepare(
        "SELECT qty FROM work_orders \
         WHERE parent_work_order_id = ?1 AND item_id = ?2 AND status = 'draft'",
    )?;
    let rows = stmt.query_map(params![work_order_id, item_id], |row| {
        row.get::<_, String>(0)
    })?;
    let mut total = Decimal::ZERO;
    for row in rows {
        total = add(total, parse(&row?)?)?;
    }
    Ok(total)
}

fn explode_recursive(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    work_order_id: &str,
    level: i64,
    created_ids: &mut Vec<String>,
) -> Result<(), MfgError> {
    let header = read_work_order_header(conn, work_order_id)?
        .ok_or_else(|| MfgError::NotFound(format!("work_order_not_found: {work_order_id}")))?;
    for material in read_material_rows(conn, work_order_id)? {
        if active_bom(conn, &material.item_id)?.is_none() {
            continue;
        }
        let on_hand = stock_on_hand(conn, &material.item_id, &header.warehouse_id)?;
        let reserved =
            reserved_others(conn, &material.item_id, &header.warehouse_id, work_order_id)?;
        let difference = sub(on_hand, reserved)?;
        let available = if difference > Decimal::ZERO {
            difference
        } else {
            Decimal::ZERO
        };
        let children = children_qty(conn, work_order_id, &material.item_id)?;
        let required = parse(&material.required_qty)?;
        let short = sub(sub(required, available)?, children)?;
        if short <= Decimal::ZERO {
            continue;
        }
        if level + 1 > MAX_BOM_DEPTH {
            return Err(MfgError::bom_too_deep(material.sku));
        }
        let child_qty = f4(&round4(short));
        let child = create_work_order(
            conn,
            now,
            actor,
            &NewWorkOrder {
                item_id: material.item_id.as_str(),
                warehouse_id: header.warehouse_id.as_str(),
                qty: child_qty.as_str(),
                issued_at_utc: header.issued_at_utc,
                due_at_utc: header.due_at_utc,
                note: None,
                parent_work_order_id: Some(work_order_id),
            },
        )?;
        let child_id = child
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        created_ids.push(child_id.clone());
        explode_recursive(conn, now, actor, &child_id, level + 1, created_ids)?;
    }
    Ok(())
}

fn explode_work_order(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, MfgError> {
    let id = text(payload, "id");
    let header = read_work_order_header(conn, &id)?
        .ok_or_else(|| MfgError::NotFound(format!("work_order_not_found: {id}")))?;
    if header.status != "draft" {
        return Err(MfgError::work_order_not_draft(id));
    }
    let mut created_ids = Vec::new();
    in_transaction(conn, |tx| {
        explode_recursive(tx, now, actor, &id, 0, &mut created_ids)
    })?;
    let work_order = shape_work_order(conn, &id)?;
    Ok(json!({
        "ok": true,
        "workOrder": work_order,
        "createdIds": created_ids,
    }))
}

fn complete_work_order(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, MfgError> {
    let id = text(payload, "id");
    let header = read_work_order_header(conn, &id)?
        .ok_or_else(|| MfgError::NotFound(format!("work_order_not_found: {id}")))?;
    if header.status != "draft" {
        return Err(MfgError::work_order_not_draft(id));
    }
    let completed_at_utc = payload
        .get("completedAtUtc")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    assert_period_open(conn, completed_at_utc)?;
    let produced_qty = round4(parse(&text(payload, "producedQty"))?);

    let material_rows = read_material_rows(conn, &id)?;
    let known_ids: HashSet<String> = material_rows.iter().map(|row| row.id.clone()).collect();
    let mut provided: HashMap<String, CompleteMaterialInput> = HashMap::new();
    if let Some(lines) = payload.get("materials").and_then(Value::as_array) {
        for line in lines {
            let line_id = line
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if !known_ids.contains(&line_id) || provided.contains_key(&line_id) {
                return Err(MfgError::work_order_material_unknown(line_id));
            }
            let consumed_qty = round4(parse(
                line.get("consumedQty")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            )?);
            let scrap_qty = round4(parse(
                line.get("scrapQty")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            )?);
            let lots = parse_lots_field(line.get("lots"))?;
            provided.insert(
                line_id,
                CompleteMaterialInput {
                    consumed_qty,
                    scrap_qty,
                    lots,
                },
            );
        }
    }

    let mut plans = Vec::with_capacity(material_rows.len());
    for row in material_rows {
        let (consumed, scrap, lots) = match provided.remove(&row.id) {
            Some(line) => (line.consumed_qty, line.scrap_qty, line.lots),
            None => (parse(&row.required_qty)?, Decimal::ZERO, Vec::new()),
        };
        let issued = add(consumed, scrap)?;
        let mut allocation = None;
        if issued.is_zero() {
            if !lots.is_empty() {
                let tracking = material_tracking(conn, &row.item_id)?;
                if tracking == "none" {
                    return Err(stock_lots::StockLotError::LotsNotTracked(row.sku).into());
                }
                return Err(stock_lots::StockLotError::LotsQtyMismatch(row.sku).into());
            }
        } else {
            if stock_on_hand(conn, &row.item_id, &header.warehouse_id)? < issued {
                return Err(MfgError::insufficient_stock(row.sku));
            }
            allocation = stock_lots::resolve_line_lots(
                conn,
                &row.item_id,
                &header.warehouse_id,
                &f4(&issued),
                Direction::Out,
                true,
                Some(&lots),
            )?;
        }
        plans.push(CompletePlan {
            id: row.id,
            item_id: row.item_id,
            consumed,
            scrap,
            issued,
            allocation,
        });
    }

    let output_lots = parse_lots_field(payload.get("outputLots"))?;
    let output_allocation = stock_lots::resolve_line_lots(
        conn,
        &header.item_id,
        &header.warehouse_id,
        &f4(&produced_qty),
        Direction::In,
        true,
        Some(&output_lots),
    )?;

    let tx = conn.unchecked_transaction()?;
    let mut material_cost = Decimal::ZERO;
    let mut scrap_cost = Decimal::ZERO;
    for plan in plans {
        if plan.issued > Decimal::ZERO {
            let movement = inventory::issue_stock_in_tx(
                &tx,
                now,
                actor,
                &StockMoveInput {
                    item_id: plan.item_id,
                    warehouse_id: header.warehouse_id.clone(),
                    qty: f4(&plan.issued),
                    unit_cost: None,
                    ref_type: Some("work_order".to_string()),
                    ref_id: Some(id.clone()),
                    created_by_user_id: actor.map(str::to_string),
                    allow_deleted_item: false,
                    reverse_at_unit_cost: None,
                    ts_utc: Some(completed_at_utc),
                    lot_allocation: plan.allocation,
                },
            )?;
            let unit_cost = parse(&movement.unit_cost)?;
            let consumed_cost = round4(mul(plan.consumed, unit_cost)?);
            let scrap_line_cost = round4(mul(plan.scrap, unit_cost)?);
            tx.execute(
                "UPDATE work_order_materials \
                 SET consumed_qty = ?1, scrap_qty = ?2, unit_cost = ?3, \
                     consumed_cost = ?4, scrap_cost = ?5 \
                 WHERE id = ?6",
                params![
                    f4(&plan.consumed),
                    f4(&plan.scrap),
                    f4(&unit_cost),
                    f4(&consumed_cost),
                    f4(&scrap_line_cost),
                    plan.id.as_str()
                ],
            )?;
            material_cost = add(material_cost, consumed_cost)?;
            scrap_cost = add(scrap_cost, scrap_line_cost)?;
        } else {
            tx.execute(
                "UPDATE work_order_materials \
                 SET consumed_qty = '0.0000', scrap_qty = '0.0000', unit_cost = '0.0000', \
                     consumed_cost = '0.0000', scrap_cost = '0.0000' \
                 WHERE id = ?",
                params![plan.id.as_str()],
            )?;
        }
    }

    let labour_cost = round4(mul(produced_qty, parse(&header.labour_cost_per_unit)?)?);
    let overhead_cost = round4(mul(produced_qty, parse(&header.overhead_cost_per_unit)?)?);
    let total_cost = add(add(material_cost, labour_cost)?, overhead_cost)?;
    let unit_cost = round4(div(total_cost, produced_qty)?);
    let stock_value = round4(mul(produced_qty, unit_cost)?);
    let remainder = sub(total_cost, stock_value)?;
    let net_5180 = add(scrap_cost, remainder)?;

    inventory::receive_stock_in_tx(
        &tx,
        now,
        actor,
        &StockMoveInput {
            item_id: header.item_id.clone(),
            warehouse_id: header.warehouse_id.clone(),
            qty: f4(&produced_qty),
            unit_cost: Some(f4(&unit_cost)),
            ref_type: Some("work_order".to_string()),
            ref_id: Some(id.clone()),
            created_by_user_id: actor.map(str::to_string),
            allow_deleted_item: false,
            reverse_at_unit_cost: None,
            ts_utc: Some(completed_at_utc),
            lot_allocation: output_allocation,
        },
    )?;

    let credit_inventory = add(material_cost, scrap_cost)?;
    let has_journal = stock_value > Decimal::ZERO
        || !net_5180.is_zero()
        || credit_inventory > Decimal::ZERO
        || labour_cost > Decimal::ZERO
        || overhead_cost > Decimal::ZERO;
    if has_journal {
        let mut lines = Vec::new();
        let inventory_account = require_system_account_in_tx(&tx, now, "1300")?;
        if stock_value > Decimal::ZERO {
            lines.push(BaseGlLine {
                account_id: inventory_account.clone(),
                side: GlSide::Debit,
                base: stock_value,
                original: None,
            });
        }
        if !net_5180.is_zero() {
            let account_id = require_system_account_in_tx(&tx, now, "5180")?;
            lines.push(BaseGlLine {
                account_id,
                side: if net_5180 > Decimal::ZERO {
                    GlSide::Debit
                } else {
                    GlSide::Credit
                },
                base: net_5180.abs(),
                original: None,
            });
        }
        if credit_inventory > Decimal::ZERO {
            lines.push(BaseGlLine {
                account_id: inventory_account,
                side: GlSide::Credit,
                base: credit_inventory,
                original: None,
            });
        }
        if labour_cost > Decimal::ZERO {
            lines.push(BaseGlLine {
                account_id: require_system_account_in_tx(&tx, now, "5160")?,
                side: GlSide::Credit,
                base: labour_cost,
                original: None,
            });
        }
        if overhead_cost > Decimal::ZERO {
            lines.push(BaseGlLine {
                account_id: require_system_account_in_tx(&tx, now, "5170")?,
                side: GlSide::Credit,
                base: overhead_cost,
                original: None,
            });
        }
        let journal = BaseJournalInput {
            ref_type: "work_order".to_string(),
            ref_id: id.clone(),
            ts_utc: completed_at_utc,
            memo: format!(
                "Work order {}",
                header.document_number.clone().unwrap_or_default()
            ),
            posted_by: actor.map(str::to_string),
            currency_code: region::base_currency(&tx),
            fx_rate_locked: "1".to_string(),
            lines,
        };
        commerce::post_base_journal_in_tx(&tx, now, actor, &journal)?;
    }

    tx.execute(
        "UPDATE work_orders \
         SET produced_qty = ?1, material_cost = ?2, labour_cost = ?3, overhead_cost = ?4, \
             scrap_cost = ?5, total_cost = ?6, unit_cost = ?7, status = 'completed', \
             completed_at_utc = ?8, updated_at = ?9 \
         WHERE id = ?10",
        params![
            f4(&produced_qty),
            f4(&material_cost),
            f4(&labour_cost),
            f4(&overhead_cost),
            f4(&scrap_cost),
            f4(&total_cost),
            f4(&unit_cost),
            completed_at_utc,
            now,
            id.as_str()
        ],
    )?;
    let work_order = shape_work_order(&tx, &id)?;
    audit::write(
        &tx,
        now,
        actor,
        Entry {
            actor: None,
            entity: "work_order",
            entity_id: &id,
            action: "post",
            before: None,
            after: Some(work_order.clone()),
        },
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true, "workOrder": work_order }))
}

fn void_work_order(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, MfgError> {
    let id = text(payload, "id");
    let header = read_work_order_header(conn, &id)?
        .ok_or_else(|| MfgError::NotFound(format!("work_order_not_found: {id}")))?;
    if header.status != "completed" {
        return Err(MfgError::work_order_not_completed(id));
    }
    let reverse_ts = commerce::system_entry_ts_utc(conn, "work_order", &id)?
        .or(header.completed_at_utc)
        .unwrap_or(now);
    assert_period_open(conn, reverse_ts)?;
    let produced_qty = match &header.produced_qty {
        Some(raw) => parse(raw)?,
        None => Decimal::ZERO,
    };
    if stock_on_hand(conn, &header.item_id, &header.warehouse_id)? < produced_qty {
        return Err(MfgError::insufficient_stock(header.sku));
    }

    let movements = read_work_order_movements(conn, &id)?;
    let mut output_movement: Option<WorkOrderMovement> = None;
    let mut material_movements = Vec::new();
    for movement in movements {
        let is_output = output_movement.is_none()
            && movement.item_id == header.item_id
            && parse(&movement.qty_in)? > Decimal::ZERO;
        if is_output {
            output_movement = Some(movement);
        } else if parse(&movement.qty_out)? > Decimal::ZERO {
            material_movements.push(movement);
        }
    }

    let tx = conn.unchecked_transaction()?;
    if let Some(original) = output_movement {
        let reversing = inventory::issue_stock_in_tx(
            &tx,
            now,
            actor,
            &StockMoveInput {
                item_id: header.item_id.clone(),
                warehouse_id: header.warehouse_id.clone(),
                qty: f4(&produced_qty),
                unit_cost: None,
                ref_type: Some("work_order_void".to_string()),
                ref_id: Some(id.clone()),
                created_by_user_id: actor.map(str::to_string),
                allow_deleted_item: true,
                reverse_at_unit_cost: Some(original.unit_cost),
                ts_utc: Some(reverse_ts),
                lot_allocation: None,
            },
        )?;
        stock_lots::reverse_movement_lots(&tx, &original.id, &reversing.id)?;
    }
    for original in material_movements {
        let reversing = inventory::receive_stock_in_tx(
            &tx,
            now,
            actor,
            &StockMoveInput {
                item_id: original.item_id,
                warehouse_id: original.warehouse_id,
                qty: original.qty_out,
                unit_cost: Some(original.unit_cost),
                ref_type: Some("work_order_void".to_string()),
                ref_id: Some(id.clone()),
                created_by_user_id: actor.map(str::to_string),
                allow_deleted_item: true,
                reverse_at_unit_cost: None,
                ts_utc: Some(reverse_ts),
                lot_allocation: None,
            },
        )?;
        stock_lots::reverse_movement_lots(&tx, &original.id, &reversing.id)?;
    }
    commerce::reverse_system_entries_in_tx(
        &tx,
        now,
        actor,
        "work_order",
        &id,
        "work_order_void",
        "Work order void",
    )?;
    tx.execute(
        "UPDATE work_orders SET status = 'void', voided_at_utc = ?1, updated_at = ?2 \
         WHERE id = ?3",
        params![now, now, id.as_str()],
    )?;
    let work_order = shape_work_order(&tx, &id)?;
    audit::write(
        &tx,
        now,
        actor,
        Entry {
            actor: None,
            entity: "work_order",
            entity_id: &id,
            action: "void",
            before: None,
            after: Some(work_order.clone()),
        },
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true, "workOrder": work_order }))
}

pub fn handle(core: &mut Core, channel: &str, payload: &Value, actor: Option<&str>) -> Value {
    let now = core.now();
    let conn = &core.conn;
    let result = match channel {
        "workOrders:list" => list_work_orders(conn, payload),
        "workOrders:get" => get_work_order(conn, payload),
        "workOrders:create" => create_from_payload(conn, now, actor, payload),
        "workOrders:update" => update_work_order(conn, now, actor, payload),
        "workOrders:delete" => delete_work_order(conn, now, actor, payload),
        "workOrders:explode" => explode_work_order(conn, now, actor, payload),
        "workOrders:complete" => complete_work_order(conn, now, actor, payload),
        "workOrders:void" => void_work_order(conn, now, actor, payload),
        _ => {
            return json!({
                "ok": false,
                "code": "NOT_BUILT",
                "message": format!("not built yet: {channel}"),
            });
        }
    };
    match result {
        Ok(value) => value,
        Err(error) => error.envelope(),
    }
}
