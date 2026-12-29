//! `delivery:*` channel handlers (TODO 15).
//!
//! A port of the surat jalan half of `src/main/fulfilment/service.ts` (the
//! TypeScript is the oracle): draft delivery orders, their open order lines,
//! shipping (stock out + Dr 1310 / Cr 1300), voiding and the draft invoice.

use rusqlite::{params, Connection, OptionalExtension};
use rust_decimal::Decimal;
use serde_json::{json, Map, Value};

use crate::accounting::{self, JournalInput, LineInput};
use crate::audit::{self, Entry};
use crate::commerce;
use crate::dispatch::Core;
use crate::guard;
use crate::inventory::{self, StockMoveInput};
use crate::jsfmt;
use crate::masters;
use crate::money;
use crate::order_progress::{self, SALES};
use crate::pricing;
use crate::sales;
use crate::sequences;
use crate::stock_lots::{self, Direction, LotAllocation};

type PResult<T> = Result<T, String>;

const DO_SELECT: &str = "SELECT d.id, d.document_number, d.customer_id, c.name AS customer_name, \
     c.address AS customer_address, d.sales_order_id, so.document_number AS so_number, \
     d.warehouse_id, w.name AS warehouse_name, d.status, d.issued_at_utc, d.ship_to, d.driver, \
     d.vehicle, d.note, d.invoice_id, inv.document_number AS invoice_number \
     FROM delivery_orders d \
     JOIN customers c ON c.id = d.customer_id \
     LEFT JOIN sales_orders so ON so.id = d.sales_order_id \
     LEFT JOIN warehouses w ON w.id = d.warehouse_id \
     LEFT JOIN sales_invoices inv ON inv.id = d.invoice_id";

fn sqlite_message(error: &rusqlite::Error) -> String {
    match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) => message.clone(),
        other => other.to_string(),
    }
}

fn opt_text(payload: &Value, key: &str) -> Option<String> {
    payload.get(key).and_then(Value::as_str).map(str::to_string)
}

fn opt_int(payload: &Value, key: &str) -> Option<i64> {
    payload.get(key).and_then(Value::as_i64)
}

fn dec(text: &str) -> PResult<Decimal> {
    jsfmt::parse_decimal(text).map_err(|_| format!("[DecimalError] Invalid argument: {text}"))
}

fn plus20(left: Decimal, right: Decimal) -> Decimal {
    jsfmt::round_significant(&left.saturating_add(right), 20)
}

fn mul20(left: Decimal, right: Decimal) -> Decimal {
    jsfmt::round_significant(&left.saturating_mul(right), 20)
}

/// `toModuleError`: period closures keep their code; everything else is the
/// Rust `INTERNAL_ERROR` envelope with the exact message.
fn fail(message: String) -> Value {
    if let Some(code) = stock_lots::code_from_message(&message) {
        return json!({ "ok": false, "code": code, "message": message });
    }
    if message.to_lowercase().contains("period_closed") {
        json!({ "ok": false, "code": "PERIOD_CLOSED", "message": message })
    } else if message.to_lowercase().contains("account_inactive")
        || message.to_lowercase().contains("account_not_found")
    {
        json!({ "ok": false, "code": "ACCOUNT_INVALID", "message": message })
    } else {
        guard::internal_error(&message)
    }
}

struct DoRow {
    id: String,
    document_number: Option<String>,
    customer_id: String,
    customer_name: String,
    customer_address: Option<String>,
    sales_order_id: Option<String>,
    so_number: Option<String>,
    warehouse_id: String,
    warehouse_name: Option<String>,
    status: String,
    issued_at_utc: i64,
    ship_to: Option<String>,
    driver: Option<String>,
    vehicle: Option<String>,
    note: Option<String>,
    invoice_id: Option<String>,
    invoice_number: Option<String>,
}

fn read_do_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<DoRow> {
    Ok(DoRow {
        id: row.get(0)?,
        document_number: row.get(1)?,
        customer_id: row.get(2)?,
        customer_name: row.get(3)?,
        customer_address: row.get(4)?,
        sales_order_id: row.get(5)?,
        so_number: row.get(6)?,
        warehouse_id: row.get(7)?,
        warehouse_name: row.get(8)?,
        status: row.get(9)?,
        issued_at_utc: row.get(10)?,
        ship_to: row.get(11)?,
        driver: row.get(12)?,
        vehicle: row.get(13)?,
        note: row.get(14)?,
        invoice_id: row.get(15)?,
        invoice_number: row.get(16)?,
    })
}

struct LineRow {
    id: String,
    item_id: String,
    sku: String,
    name: String,
    uom: String,
    qty: String,
    unit_cost: String,
    order_line_id: Option<String>,
}

fn lines_of(conn: &Connection, doc_id: &str) -> PResult<Vec<LineRow>> {
    let mut statement = conn
        .prepare(
            "SELECT l.id, l.item_id, i.sku, i.name, i.uom, l.qty, l.unit_cost, \
                    l.sales_order_line_id \
             FROM delivery_order_lines l JOIN items i ON i.id = l.item_id \
             WHERE l.delivery_order_id = ? ORDER BY l.sort_order ASC",
        )
        .map_err(|error| sqlite_message(&error))?;
    let rows = statement
        .query_map(params![doc_id], |row| {
            Ok(LineRow {
                id: row.get(0)?,
                item_id: row.get(1)?,
                sku: row.get(2)?,
                name: row.get(3)?,
                uom: row.get(4)?,
                qty: row.get(5)?,
                unit_cost: row.get(6)?,
                order_line_id: row.get(7)?,
            })
        })
        .map_err(|error| sqlite_message(&error))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|error| sqlite_message(&error))
}

fn line_json(line: &LineRow) -> Value {
    json!({
        "id": line.id,
        "itemId": line.item_id,
        "sku": line.sku,
        "name": line.name,
        "uom": line.uom,
        "qty": line.qty,
        "unitCost": line.unit_cost,
        "orderLineId": line.order_line_id,
    })
}

fn to_delivery(conn: &Connection, row: &DoRow) -> PResult<Value> {
    let lines = lines_of(conn, &row.id)?;
    let mut total = Decimal::ZERO;
    for line in &lines {
        total = plus20(total, dec(&line.qty)?);
    }
    Ok(json!({
        "id": row.id,
        "documentNumber": row.document_number,
        "customerId": row.customer_id,
        "customerName": row.customer_name,
        "customerAddress": row.customer_address,
        "salesOrderId": row.sales_order_id,
        "salesOrderNumber": row.so_number,
        "warehouseId": row.warehouse_id,
        "warehouseName": row.warehouse_name,
        "status": row.status,
        "issuedAtUtc": row.issued_at_utc,
        "shipTo": row.ship_to,
        "driver": row.driver,
        "vehicle": row.vehicle,
        "note": row.note,
        "invoiceId": row.invoice_id,
        "invoiceNumber": row.invoice_number,
        "totalQty": money::money(&total),
        "lines": lines.iter().map(line_json).collect::<Vec<_>>(),
    }))
}

fn read_delivery_row(conn: &Connection, id: &str) -> PResult<Option<DoRow>> {
    conn.query_row(
        &format!("{DO_SELECT} WHERE d.id = ? AND d.deleted_at IS NULL"),
        params![id],
        read_do_row,
    )
    .optional()
    .map_err(|error| sqlite_message(&error))
}

fn require_delivery(conn: &Connection, id: &str) -> PResult<DoRow> {
    read_delivery_row(conn, id)?.ok_or_else(|| format!("delivery_order_not_found: {id}"))
}

fn get_delivery(conn: &Connection, id: &str) -> PResult<Value> {
    let row = require_delivery(conn, id)?;
    to_delivery(conn, &row)
}

fn default_warehouse(conn: &Connection, now: i64) -> PResult<String> {
    commerce::default_warehouse_id(conn, now).map_err(|error| error.to_string())
}

fn require_warehouse(conn: &Connection, now: i64, id: Option<&str>) -> PResult<String> {
    let Some(id) = id.filter(|value| !value.is_empty()) else {
        return default_warehouse(conn, now);
    };
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM warehouses WHERE id = ?",
            params![id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| sqlite_message(&error))?;
    if found.is_none() {
        return Err(format!("warehouse_not_found: {id}"));
    }
    Ok(id.to_string())
}

fn require_stock_item(conn: &Connection, item_id: &str) -> PResult<()> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM items WHERE id = ? AND deleted_at IS NULL AND is_active = 1",
            params![item_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| sqlite_message(&error))?;
    if found.is_none() {
        return Err(format!("item_not_found: {item_id}"));
    }
    if inventory::is_service_item(conn, item_id).map_err(|error| error.message().to_string())? {
        return Err(format!("service_item_not_shippable: {item_id}"));
    }
    Ok(())
}

struct OpenLine {
    order_line_id: String,
    item_id: String,
    sku: String,
    name: String,
    uom: String,
    ordered: String,
    done: String,
    remaining: String,
}

fn deliverable_lines(conn: &Connection, sales_order_id: &str) -> PResult<Vec<OpenLine>> {
    let mut statement = conn
        .prepare(
            "SELECT l.id, l.item_id, i.sku, i.name, i.uom, l.qty, \
                coalesce((SELECT SUM(CAST(dl.qty AS REAL)) FROM delivery_order_lines dl \
                          JOIN delivery_orders d ON d.id = dl.delivery_order_id \
                          WHERE dl.sales_order_line_id = l.id AND d.deleted_at IS NULL \
                            AND d.status <> 'void'), 0) AS done \
             FROM sales_order_lines l JOIN items i ON i.id = l.item_id \
             WHERE l.sales_order_id = ? AND i.item_type <> 'service' \
             ORDER BY l.sort_order ASC",
        )
        .map_err(|error| sqlite_message(&error))?;
    let rows = statement
        .query_map(params![sales_order_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, f64>(6)?, // REAL: src/main/fulfilment/service.ts:266
            ))
        })
        .map_err(|error| sqlite_message(&error))?;
    let mut lines = Vec::new();
    for row in rows {
        let (id, item_id, sku, name, uom, ordered, done) =
            row.map_err(|error| sqlite_message(&error))?;
        let done = dec(&jsfmt::js_number_to_string(done))?;
        let remaining = {
            let value = plus20(
                dec(&ordered)?,
                -done, // decimal.js `minus`
            );
            if value.is_sign_negative() {
                Decimal::ZERO
            } else {
                value
            }
        };
        lines.push(OpenLine {
            order_line_id: id,
            item_id,
            sku,
            name,
            uom,
            ordered,
            done: money::money(&done),
            remaining: money::money(&remaining),
        });
    }
    Ok(lines)
}

fn open_line_json(line: &OpenLine) -> Value {
    json!({
        "orderLineId": line.order_line_id,
        "itemId": line.item_id,
        "sku": line.sku,
        "name": line.name,
        "uom": line.uom,
        "ordered": line.ordered,
        "done": line.done,
        "remaining": line.remaining,
    })
}

fn check_against_order(
    conn: &Connection,
    sales_order_id: Option<&str>,
    lines: &[(String, String, Option<String>)],
) -> PResult<()> {
    let Some(sales_order_id) = sales_order_id else {
        for (_, _, order_line_id) in lines {
            if order_line_id.is_some() {
                return Err("order_line_without_order".to_string());
            }
        }
        return Ok(());
    };
    let open = deliverable_lines(conn, sales_order_id)?;
    let mut asked: Vec<(String, Decimal)> = Vec::new();
    for (item_id, qty, order_line_id) in lines {
        let Some(order_line_id) = order_line_id else {
            return Err("order_line_required: every line must come from the order".to_string());
        };
        let Some(found) = open
            .iter()
            .find(|line| &line.order_line_id == order_line_id)
        else {
            return Err(format!("order_line_not_found: {order_line_id}"));
        };
        if &found.item_id != item_id {
            return Err(format!("order_line_not_found: {order_line_id}"));
        }
        let qty = dec(qty)?;
        match asked.iter_mut().find(|(id, _)| id == order_line_id) {
            Some((_, total)) => *total = plus20(*total, qty),
            None => asked.push((order_line_id.clone(), qty)),
        }
    }
    for (line_id, qty) in asked {
        let line = open
            .iter()
            .find(|line| line.order_line_id == line_id)
            .ok_or_else(|| format!("order_line_not_found: {line_id}"))?;
        if qty > dec(&line.remaining)? {
            return Err(format!(
                "qty_exceeds_order: {} {} > {}",
                line.sku,
                money::money(&qty),
                line.remaining
            ));
        }
    }
    Ok(())
}

fn create_delivery(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let id = nanoid::nanoid!();
    let customer_id = opt_text(payload, "customerId").unwrap_or_default();
    let sales_order_id = opt_text(payload, "salesOrderId").filter(|value| !value.is_empty());
    let warehouse_id = opt_text(payload, "warehouseId");
    let issued_at =
        opt_int(payload, "issuedAtUtc").ok_or_else(|| "issuedAtUtc: required".to_string())?;
    let lines: Vec<(String, String, Option<String>)> = payload
        .get("lines")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|line| {
                    (
                        opt_text(line, "itemId").unwrap_or_default(),
                        opt_text(line, "qty").unwrap_or_default(),
                        opt_text(line, "orderLineId").filter(|value| !value.is_empty()),
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    if lines.is_empty() {
        return Err("delivery_has_no_lines".to_string());
    }

    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    masters::require_active_customer(&transaction, &customer_id)
        .map_err(|error| error.to_string())?;
    let warehouse = require_warehouse(&transaction, now, warehouse_id.as_deref())?;
    if let Some(sales_order_id) = &sales_order_id {
        let so: Option<(String, String)> = transaction
            .query_row(
                "SELECT customer_id, status FROM sales_orders WHERE id = ? AND deleted_at IS NULL",
                params![sales_order_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|error| sqlite_message(&error))?;
        let Some((so_customer, status)) = so else {
            return Err(format!("sales_order_not_found: {sales_order_id}"));
        };
        if so_customer != customer_id {
            return Err("sales_order_customer_mismatch".to_string());
        }
        if status != "confirmed" {
            return Err(format!("sales_order_not_confirmed: {status}"));
        }
    }
    check_against_order(&transaction, sales_order_id.as_deref(), &lines)?;
    let document_number = sequences::allocate(&transaction, issued_at, actor, "delivery_order")
        .map_err(|error| error.to_string())?;
    transaction
        .execute(
            "INSERT INTO delivery_orders \
             (id, document_number, customer_id, sales_order_id, warehouse_id, status, \
              issued_at_utc, ship_to, driver, vehicle, note, created_by_user_id, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                id,
                document_number,
                customer_id,
                sales_order_id,
                warehouse,
                issued_at,
                opt_text(payload, "shipTo"),
                opt_text(payload, "driver"),
                opt_text(payload, "vehicle"),
                opt_text(payload, "note"),
                actor,
                now,
                now
            ],
        )
        .map_err(|error| sqlite_message(&error))?;
    for (index, (item_id, qty, order_line_id)) in lines.iter().enumerate() {
        require_stock_item(&transaction, item_id)?;
        let qty_value = dec(qty)?;
        if qty_value <= Decimal::ZERO {
            return Err(format!("invalid_qty: {qty}"));
        }
        transaction
            .execute(
                "INSERT INTO delivery_order_lines \
                 (id, delivery_order_id, item_id, sales_order_line_id, qty, sort_order) \
                 VALUES (?, ?, ?, ?, ?, ?)",
                params![
                    nanoid::nanoid!(),
                    id,
                    item_id,
                    order_line_id,
                    money::money(&qty_value),
                    index as i64
                ],
            )
            .map_err(|error| sqlite_message(&error))?;
    }
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;

    let doc = get_delivery(conn, &id)?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "delivery_order",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(doc.clone()),
        },
    )
    .map_err(|error| error.to_string())?;
    Ok(doc)
}

fn list_deliveries(conn: &Connection, payload: &Value) -> PResult<Value> {
    let mut where_clause = vec!["d.deleted_at IS NULL".to_string()];
    let mut values: Vec<String> = Vec::new();
    if let Some(status) = opt_text(payload, "status") {
        where_clause.push("d.status = ?".to_string());
        values.push(status);
    }
    if let Some(sales_order_id) =
        opt_text(payload, "salesOrderId").filter(|value| !value.is_empty())
    {
        where_clause.push("d.sales_order_id = ?".to_string());
        values.push(sales_order_id);
    }
    let sql = format!(
        "{DO_SELECT} WHERE {} ORDER BY d.issued_at_utc DESC, d.created_at DESC",
        where_clause.join(" AND ")
    );
    let mut statement = conn.prepare(&sql).map_err(|error| sqlite_message(&error))?;
    let params: Vec<&dyn rusqlite::ToSql> =
        values.iter().map(|v| v as &dyn rusqlite::ToSql).collect();
    let rows = statement
        .query_map(params.as_slice(), read_do_row)
        .map_err(|error| sqlite_message(&error))?;
    let mut deliveries = Vec::new();
    for row in rows {
        let row = row.map_err(|error| sqlite_message(&error))?;
        deliveries.push(to_delivery(conn, &row)?);
    }
    Ok(json!({ "ok": true, "deliveries": deliveries }))
}

fn ship_delivery(conn: &Connection, now: i64, actor: Option<&str>, id: &str) -> PResult<Value> {
    let before = require_delivery(conn, id)?;
    if before.status != "draft" {
        return Err(format!("not_draft: surat jalan is {}", before.status));
    }
    let ts = before.issued_at_utc;
    let lines = lines_of(conn, id)?;
    let lot_allocations = lines
        .iter()
        .map(|line| {
            let raw = stock_lots::document_lots_for_line(conn, "delivery_order", id, &line.id)
                .map_err(|error| error.message())?;
            stock_lots::resolve_line_lots(
                conn,
                &line.item_id,
                &before.warehouse_id,
                &line.qty,
                Direction::Out,
                true,
                Some(&raw),
            )
            .map_err(|error| error.message())
        })
        .collect::<PResult<Vec<Option<LotAllocation>>>>()?;
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    accounting::assert_period_open(&transaction, ts).map_err(|error| error.to_string())?;
    if let Some(sales_order_id) = &before.sales_order_id {
        let asked: Vec<(String, String, Option<String>)> = lines
            .iter()
            .map(|line| {
                (
                    line.item_id.clone(),
                    line.qty.clone(),
                    line.order_line_id.clone(),
                )
            })
            .collect();
        transaction
            .execute(
                "UPDATE delivery_orders SET status = 'void' WHERE id = ?",
                params![id],
            )
            .map_err(|error| sqlite_message(&error))?;
        let checked = check_against_order(&transaction, Some(sales_order_id), &asked);
        transaction
            .execute(
                "UPDATE delivery_orders SET status = 'draft' WHERE id = ?",
                params![id],
            )
            .map_err(|error| sqlite_message(&error))?;
        checked?;
    }
    let mut cost = Decimal::ZERO;
    for (index, line) in lines.iter().enumerate() {
        let lot_allocation = lot_allocations.get(index).cloned().flatten();
        let movement = inventory::issue_stock_in_tx(
            &transaction,
            now,
            actor,
            &StockMoveInput {
                item_id: line.item_id.clone(),
                warehouse_id: before.warehouse_id.clone(),
                qty: line.qty.clone(),
                unit_cost: None,
                ref_type: Some("delivery_order".to_string()),
                ref_id: Some(id.to_string()),
                created_by_user_id: actor.map(str::to_string),
                allow_deleted_item: false,
                reverse_at_unit_cost: None,
                ts_utc: Some(ts),
                lot_allocation,
            },
        )
        .map_err(|error| error.message().to_string())?;
        transaction
            .execute(
                "UPDATE delivery_order_lines SET unit_cost = ? WHERE id = ?",
                params![movement.unit_cost, line.id],
            )
            .map_err(|error| sqlite_message(&error))?;
        cost = plus20(
            cost,
            mul20(dec(&movement.qty_out)?, dec(&movement.unit_cost)?),
        );
    }
    let delivered_account = accounting::require_system_account(&transaction, now, "1310")
        .map_err(|error| error.to_string())?;
    let inventory_account = accounting::require_system_account(&transaction, now, "1300")
        .map_err(|error| error.to_string())?;
    let amount = money::money(&cost);
    accounting::insert_journal_entry_in_tx(
        &transaction,
        now,
        actor,
        &JournalInput {
            ts_utc: ts,
            memo: format!(
                "{} {}",
                accounting::memo_text(&transaction, "Surat jalan", "Delivery note"),
                before
                    .document_number
                    .clone()
                    .unwrap_or_else(|| id.to_string())
            ),
            ref_type: Some("delivery_order".to_string()),
            ref_id: Some(id.to_string()),
            posted_by: actor.map(str::to_string),
            lines: vec![
                LineInput {
                    account_id: delivered_account,
                    debit: amount.clone(),
                    credit: "0".to_string(),
                    currency_code: crate::region::base_currency(conn),
                    fx_rate_locked: "1".to_string(),
                    original_currency_code: None,
                    original_amount: None,
                },
                LineInput {
                    account_id: inventory_account,
                    debit: "0".to_string(),
                    credit: amount,
                    currency_code: crate::region::base_currency(conn),
                    fx_rate_locked: "1".to_string(),
                    original_currency_code: None,
                    original_amount: None,
                },
            ],
        },
    )
    .map_err(|error| error.to_string())?;
    transaction
        .execute(
            "UPDATE delivery_orders SET status = 'shipped', shipped_at_utc = ?, updated_at = ? \
             WHERE id = ? AND status = 'draft'",
            params![now, now, id],
        )
        .map_err(|error| sqlite_message(&error))?;
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;

    let before_shape = to_delivery(conn, &before)?;
    let after = get_delivery(conn, id)?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "delivery_order",
            entity_id: id,
            action: "update",
            before: Some(before_shape),
            after: Some(after.clone()),
        },
    )
    .map_err(|error| error.to_string())?;
    Ok(after)
}

fn void_delivery(conn: &Connection, now: i64, actor: Option<&str>, id: &str) -> PResult<Value> {
    let before = require_delivery(conn, id)?;
    if before.status == "invoiced" {
        return Err("delivery_invoiced: void or delete its invoice first".to_string());
    }
    if before.status != "shipped" {
        return Err(format!("not_shipped: surat jalan is {}", before.status));
    }
    let ts = before.issued_at_utc;
    let movements: Vec<(String, String, String, String, String)> = {
        let mut statement = conn
            .prepare(
                "SELECT id, item_id, warehouse_id, qty_out, unit_cost FROM stock_movements \
                 WHERE ref_type = 'delivery_order' AND ref_id = ? ORDER BY rowid ASC",
            )
            .map_err(|error| sqlite_message(&error))?;
        let rows = statement
            .query_map(params![id], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            })
            .map_err(|error| sqlite_message(&error))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| sqlite_message(&error))?
    };
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    accounting::assert_period_open(&transaction, ts).map_err(|error| error.to_string())?;
    for (original_id, item_id, warehouse_id, qty, unit_cost) in movements {
        let reversing = inventory::receive_stock_in_tx(
            &transaction,
            now,
            actor,
            &StockMoveInput {
                item_id,
                warehouse_id,
                qty,
                unit_cost: Some(unit_cost),
                ref_type: Some("delivery_order_void".to_string()),
                ref_id: Some(id.to_string()),
                created_by_user_id: actor.map(str::to_string),
                allow_deleted_item: true,
                reverse_at_unit_cost: None,
                ts_utc: Some(ts),
                lot_allocation: None,
            },
        )
        .map_err(|error| error.message().to_string())?;
        stock_lots::reverse_movement_lots(&transaction, &original_id, &reversing.id)
            .map_err(|error| error.message())?;
    }
    commerce::reverse_system_entries_in_tx(
        &transaction,
        now,
        actor,
        "delivery_order",
        id,
        "delivery_order_void",
        &format!(
            "{} {}",
            accounting::memo_text(&transaction, "Batal surat jalan", "Void delivery note"),
            before
                .document_number
                .clone()
                .unwrap_or_else(|| id.to_string())
        ),
    )
    .map_err(|error| error.to_string())?;
    transaction
        .execute(
            "UPDATE delivery_orders SET status = 'void', voided_at_utc = ?, updated_at = ? \
             WHERE id = ? AND status = 'shipped'",
            params![now, now, id],
        )
        .map_err(|error| sqlite_message(&error))?;
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;

    let before_shape = to_delivery(conn, &before)?;
    let after = get_delivery(conn, id)?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "delivery_order",
            entity_id: id,
            action: "update",
            before: Some(before_shape),
            after: Some(after.clone()),
        },
    )
    .map_err(|error| error.to_string())?;
    Ok(after)
}

fn delete_delivery(conn: &Connection, now: i64, actor: Option<&str>, id: &str) -> PResult<Value> {
    let before = require_delivery(conn, id)?;
    if before.status != "draft" {
        return Err(format!("not_draft: surat jalan is {}", before.status));
    }
    conn.execute(
        "UPDATE delivery_orders SET deleted_at = ?, updated_at = ? WHERE id = ?",
        params![now, now, id],
    )
    .map_err(|error| sqlite_message(&error))?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "delivery_order",
            entity_id: id,
            action: "delete",
            before: Some(to_delivery(conn, &before)?),
            after: None,
        },
    )
    .map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true }))
}

fn invoice_delivery(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let id = opt_text(payload, "id").unwrap_or_default();
    let doc = require_delivery(conn, &id)?;
    if doc.status != "shipped" {
        return Err(format!("not_shipped: surat jalan is {}", doc.status));
    }
    let lines = lines_of(conn, &id)?;
    let order: Option<(String, i64)> = conn
        .query_row(
            "SELECT currency_code, prices_include_tax FROM sales_orders WHERE id = ?",
            params![doc.sales_order_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|error| sqlite_message(&error))?;
    let (currency, prices_include_tax) = match order {
        Some((currency, flag)) => (currency, flag == 1),
        None => (crate::region::base_currency(conn), false),
    };
    let mut invoice_lines = Vec::new();
    for line in &lines {
        if let Some(order_line_id) = &line.order_line_id {
            let price: Option<(String, String, Option<String>)> = conn
                .query_row(
                    "SELECT unit_price, tax_rate, tax_code_id FROM sales_order_lines WHERE id = ?",
                    params![order_line_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()
                .map_err(|error| sqlite_message(&error))?;
            if let Some((unit_price, tax_rate, tax_code_id)) = price {
                let tax_code_id =
                    commerce::carried_tax_code(conn, tax_code_id.as_deref(), &tax_rate, "sales");
                invoice_lines.push(json!({
                    "itemId": line.item_id,
                    "qty": line.qty,
                    "unitPrice": unit_price,
                    "taxRate": tax_rate,
                    "taxCodeId": tax_code_id,
                }));
                continue;
            }
        }
        let priced = pricing::price_for(conn, Some(&doc.customer_id), &line.item_id, &line.qty)
            .map_err(|error| error.to_string())?;
        invoice_lines.push(json!({
            "itemId": line.item_id,
            "qty": line.qty,
            "unitPrice": priced.get("price").cloned().unwrap_or(Value::Null),
        }));
    }
    if let Some(sales_order_id) = &doc.sales_order_id {
        // Services never get a delivery note: the first invoice of the order
        // takes them. They come last and can be taken out of the draft.
        let services = order_progress::open_services(conn, &SALES, sales_order_id)
            .map_err(|error| error.to_string())?;
        for service in services {
            let code = service.tax_code_id.as_deref();
            invoice_lines.push(json!({
                "itemId": service.item_id,
                "qty": service.qty,
                "unitPrice": service.unit_price,
                "taxRate": service.tax_rate,
                "taxCodeId": commerce::carried_tax_code(conn, code, &service.tax_rate, "sales"),
            }));
        }
    }
    let mut invoice_payload = Map::new();
    invoice_payload.insert("salesOrderId".to_string(), json!(doc.sales_order_id));
    invoice_payload.insert("customerId".to_string(), json!(doc.customer_id));
    invoice_payload.insert("currencyCode".to_string(), json!(currency));
    invoice_payload.insert("pricesIncludeTax".to_string(), json!(prices_include_tax));
    invoice_payload.insert("lines".to_string(), Value::Array(invoice_lines));
    if let Some(issued_at) = opt_int(payload, "issuedAtUtc") {
        invoice_payload.insert("issuedAtUtc".to_string(), json!(issued_at));
    }
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    let invoice = sales::create_delivery_invoice_in_tx(
        &transaction,
        now,
        actor,
        &Value::Object(invoice_payload),
        &id,
    )
    .map_err(|error| error.to_string())?;
    let invoice_id = invoice
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "invoice_id_missing".to_string())?
        .to_string();
    transaction
        .execute(
            "UPDATE delivery_orders SET status = 'invoiced', invoice_id = ?, updated_at = ? \
             WHERE id = ? AND status = 'shipped'",
            params![invoice_id, now, id],
        )
        .map_err(|error| sqlite_message(&error))?;
    if let Some(sales_order_id) = &doc.sales_order_id {
        order_progress::sync(&transaction, &SALES, sales_order_id, now)
            .map_err(|error| error.to_string())?;
    }
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;
    Ok(json!({ "ok": true, "invoiceId": invoice_id }))
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let now = core.now();
    let conn = &core.conn;
    let result: PResult<Value> = match channel {
        "delivery:list" => list_deliveries(conn, payload),
        "delivery:get" => {
            let id = opt_text(payload, "id").unwrap_or_default();
            get_delivery(conn, &id).map(|delivery| json!({ "ok": true, "delivery": delivery }))
        }
        "delivery:openLines" => {
            let sales_order_id = opt_text(payload, "salesOrderId").unwrap_or_default();
            deliverable_lines(conn, &sales_order_id).map(|lines| {
                json!({
                    "ok": true,
                    "lines": lines.iter().map(open_line_json).collect::<Vec<_>>(),
                })
            })
        }
        "delivery:create" => create_delivery(conn, now, ctx_actor, payload)
            .map(|delivery| json!({ "ok": true, "delivery": delivery })),
        "delivery:delete" => {
            let id = opt_text(payload, "id").unwrap_or_default();
            delete_delivery(conn, now, ctx_actor, &id)
        }
        "delivery:ship" => {
            let id = opt_text(payload, "id").unwrap_or_default();
            ship_delivery(conn, now, ctx_actor, &id)
                .map(|delivery| json!({ "ok": true, "delivery": delivery }))
        }
        "delivery:void" => {
            let id = opt_text(payload, "id").unwrap_or_default();
            void_delivery(conn, now, ctx_actor, &id)
                .map(|delivery| json!({ "ok": true, "delivery": delivery }))
        }
        "delivery:invoice" => invoice_delivery(conn, now, ctx_actor, payload),
        _ => return guard::handler_not_implemented(channel),
    };
    result.unwrap_or_else(fail)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    const NOW: i64 = 1_800_000_000;

    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().expect("open memory db");
        let migrations = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle");
        crate::db::migrate(&mut conn, &migrations).expect("migrate");
        conn.execute(
            "INSERT INTO currencies (code, name, symbol, decimal_places, is_active) \
             VALUES ('IDR', 'Rupiah', 'Rp', 2, 1)",
            [],
        )
        .expect("currency");
        conn.execute(
            "INSERT INTO customers (id, code, name, default_currency, created_at, updated_at) \
             VALUES ('cust-1', 'C1', 'Customer', 'IDR', ?1, ?1)",
            params![NOW],
        )
        .expect("customer");
        conn.execute(
            "INSERT INTO items (id, sku, name, sell_price, is_active, created_at, updated_at) \
             VALUES ('item-1', 'SKU1', 'Item', '100', 1, ?1, ?1)",
            params![NOW],
        )
        .expect("item");
        conn.execute(
            "INSERT INTO warehouses (id, code, name, is_default) \
             VALUES ('wh-1', 'MAIN', 'Main', 1)",
            [],
        )
        .expect("warehouse");
        conn.execute(
            "INSERT INTO delivery_orders (id, customer_id, warehouse_id, status, issued_at_utc, \
             created_at, updated_at) VALUES ('do-1', 'cust-1', 'wh-1', 'shipped', ?1, ?1, ?1)",
            params![NOW],
        )
        .expect("delivery");
        conn.execute(
            "INSERT INTO delivery_order_lines (id, delivery_order_id, item_id, qty, sort_order) \
             VALUES ('dol-1', 'do-1', 'item-1', '2', 0)",
            [],
        )
        .expect("delivery line");
        conn
    }

    fn count(conn: &Connection, table: &str) -> i64 {
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .expect("count")
    }

    #[test]
    fn a_delivery_update_failure_rolls_back_the_invoice() {
        let conn = conn();
        conn.execute_batch(
            "CREATE TRIGGER fail_delivery_invoice BEFORE UPDATE ON delivery_orders
             BEGIN SELECT RAISE(ABORT, 'delivery boom'); END;",
        )
        .expect("trigger");
        let error = invoice_delivery(&conn, NOW, None, &json!({ "id": "do-1" }))
            .expect_err("the delivery update must fail");
        assert!(error.contains("delivery boom"), "unexpected error: {error}");
        assert_eq!(count(&conn, "sales_invoices"), 0);
        assert_eq!(count(&conn, "sales_invoice_lines"), 0);
        assert_eq!(count(&conn, "audit_log"), 0);
        let (status, invoice_id): (String, Option<String>) = conn
            .query_row(
                "SELECT status, invoice_id FROM delivery_orders WHERE id = 'do-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("delivery");
        assert_eq!(status, "shipped");
        assert_eq!(invoice_id, None);
    }
}
