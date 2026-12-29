//! `receipts:*` channel handlers: goods receipts (penerimaan barang).
//!
//! A port of `src/main/fulfilment/service.ts` (receipts half): create a
//! draft from an open purchase order, receive it into stock and post
//! Dr 1300 / Cr 2150, void it back out, or make its draft vendor bill.

use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row};
use rust_decimal::Decimal;
use serde_json::{json, Value};

use crate::accounting::{self, JournalInput, LedgerError, LineInput};
use crate::audit::{self, Entry};
use crate::commerce;
use crate::dispatch::Core;
use crate::error::CoreError;
use crate::guard;
use crate::inventory::{self, InvError, StockMoveInput};
use crate::jsfmt;
use crate::masters;
use crate::money;
use crate::order_progress;
use crate::purchasing::{self, sqlite_message, CreateVendorBillInput, CreateVendorBillLineInput};
use crate::sequences;
use crate::stock_lots::{self, Direction, LotAllocation};

const GR_SELECT: &str = "SELECT g.*, s.name AS supplier_name, po.document_number AS po_number, \
     w.name AS warehouse_name, b.document_number AS bill_number \
     FROM goods_receipts g \
     JOIN suppliers s ON s.id = g.supplier_id \
     LEFT JOIN purchase_orders po ON po.id = g.purchase_order_id \
     LEFT JOIN warehouses w ON w.id = g.warehouse_id \
     LEFT JOIN vendor_bills b ON b.id = g.bill_id";

// ── Errors ──────────────────────────────────────────────────────────────

enum Failure {
    Plain(String),
    Ledger(LedgerError),
    Inventory(InvError),
}

impl From<LedgerError> for Failure {
    fn from(error: LedgerError) -> Failure {
        Failure::Ledger(error)
    }
}

impl From<InvError> for Failure {
    fn from(error: InvError) -> Failure {
        Failure::Inventory(error)
    }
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
    match &error {
        Failure::Ledger(LedgerError::Inactive(_) | LedgerError::NotFound(_)) => {
            json!({ "ok": false, "code": "ACCOUNT_INVALID", "message": error_string(&error) })
        }
        Failure::Ledger(LedgerError::PeriodClosed { .. }) => {
            json!({ "ok": false, "code": "PERIOD_CLOSED", "message": error_string(&error) })
        }
        Failure::Ledger(inner) => guard::internal_error(&inner.to_string()),
        Failure::Inventory(inner) => match stock_lots::code_from_message(inner.message()) {
            Some(code) => json!({
                "ok": false,
                "code": code,
                "message": inner.message(),
            }),
            None => guard::internal_error(inner.message()),
        },
        Failure::Plain(message) => guard::internal_error(message),
    }
}

fn error_string(error: &Failure) -> String {
    match error {
        Failure::Ledger(inner) => inner.to_string(),
        Failure::Inventory(inner) => inner.message().to_string(),
        Failure::Plain(message) => message.clone(),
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

fn zero() -> Decimal {
    Decimal::ZERO
}

// ── Payload helpers ─────────────────────────────────────────────────────

fn text<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload.get(key).and_then(Value::as_str)
}

fn opt_int(payload: &Value, key: &str) -> Option<i64> {
    payload.get(key).and_then(Value::as_i64)
}

// ── Rows ────────────────────────────────────────────────────────────────

struct ReceiptRow {
    id: String,
    document_number: Option<String>,
    supplier_id: String,
    supplier_name: String,
    purchase_order_id: String,
    po_number: Option<String>,
    warehouse_id: String,
    warehouse_name: Option<String>,
    status: String,
    issued_at_utc: i64,
    supplier_ref: Option<String>,
    note: Option<String>,
    bill_id: Option<String>,
    bill_number: Option<String>,
}

fn receipt_from_row(row: &Row<'_>) -> rusqlite::Result<ReceiptRow> {
    Ok(ReceiptRow {
        id: row.get("id")?,
        document_number: row.get("document_number")?,
        supplier_id: row.get("supplier_id")?,
        supplier_name: row.get("supplier_name")?,
        purchase_order_id: row.get("purchase_order_id")?,
        po_number: row.get("po_number")?,
        warehouse_id: row.get("warehouse_id")?,
        warehouse_name: row.get("warehouse_name")?,
        status: row.get("status")?,
        issued_at_utc: row.get("issued_at_utc")?,
        supplier_ref: row.get("supplier_ref")?,
        note: row.get("note")?,
        bill_id: row.get("bill_id")?,
        bill_number: row.get("bill_number")?,
    })
}

struct ReceiptLine {
    id: String,
    item_id: String,
    sku: String,
    name: String,
    uom: String,
    qty: String,
    unit_cost: String,
    order_line_id: Option<String>,
}

fn read_lines(conn: &Connection, receipt_id: &str) -> Result<Vec<ReceiptLine>, Failure> {
    let mut statement = conn
        .prepare(
            "SELECT l.id, l.item_id, i.sku, i.name, i.uom, l.qty, l.unit_cost, \
             l.purchase_order_line_id AS order_line_id \
             FROM goods_receipt_lines l JOIN items i ON i.id = l.item_id \
             WHERE l.goods_receipt_id = ? ORDER BY l.sort_order ASC",
        )
        .map_err(sqlite)?;
    let rows = statement
        .query_map(params![receipt_id], |row| {
            Ok(ReceiptLine {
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
        .map_err(sqlite)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(sqlite)
}

fn read_receipt(conn: &Connection, id: &str, live: bool) -> Result<ReceiptRow, Failure> {
    let sql = if live {
        format!("{GR_SELECT} WHERE g.id = ? AND g.deleted_at IS NULL")
    } else {
        format!("{GR_SELECT} WHERE g.id = ?")
    };
    conn.query_row(&sql, params![id], receipt_from_row)
        .optional()
        .map_err(sqlite)?
        .ok_or_else(|| Failure::Plain(format!("goods_receipt_not_found: {id}")))
}

fn receipt_shape(conn: &Connection, row: &ReceiptRow) -> Result<Value, Failure> {
    let lines = read_lines(conn, &row.id)?;
    let mut total_qty = zero();
    let mut value = zero();
    for line in &lines {
        total_qty = add(total_qty, decimal(&line.qty)?)?;
        value = add(value, mul(decimal(&line.qty)?, decimal(&line.unit_cost)?)?)?;
    }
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
                "unitCost": line.unit_cost,
                "orderLineId": line.order_line_id,
            })
        })
        .collect::<Vec<_>>();
    Ok(json!({
        "id": row.id,
        "documentNumber": row.document_number,
        "supplierId": row.supplier_id,
        "supplierName": row.supplier_name,
        "purchaseOrderId": row.purchase_order_id,
        "purchaseOrderNumber": row.po_number,
        "warehouseId": row.warehouse_id,
        "warehouseName": row.warehouse_name,
        "status": row.status,
        "issuedAtUtc": row.issued_at_utc,
        "supplierRef": row.supplier_ref,
        "note": row.note,
        "billId": row.bill_id,
        "billNumber": row.bill_number,
        "totalQty": money::money(&total_qty),
        "value": money::money(&value),
        "lines": line_json,
    }))
}

fn get_receipt(conn: &Connection, id: &str) -> Result<Value, Failure> {
    let row = read_receipt(conn, id, true)?;
    receipt_shape(conn, &row)
}

// ── Open lines and quantity checks ──────────────────────────────────────

struct OpenLine {
    order_line_id: String,
    sku: String,
    remaining: String,
}

fn receivable_lines(conn: &Connection, purchase_order_id: &str) -> Result<Vec<Value>, Failure> {
    let mut statement = conn
        .prepare(
            "SELECT l.id, l.item_id, i.sku, i.name, i.uom, l.qty, \
             coalesce((SELECT SUM(CAST(gl.qty AS REAL)) FROM goods_receipt_lines gl \
                       JOIN goods_receipts g ON g.id = gl.goods_receipt_id \
                       WHERE gl.purchase_order_line_id = l.id AND g.deleted_at IS NULL \
                         AND g.status <> 'void'), 0) AS done \
             FROM purchase_order_lines l JOIN items i ON i.id = l.item_id \
             WHERE l.purchase_order_id = ? AND i.item_type <> 'service' \
             ORDER BY l.sort_order ASC",
        )
        .map_err(sqlite)?;
    let rows = statement
        .query_map(params![purchase_order_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, f64>(6)?, // REAL: src/main/fulfilment/service.ts:690
            ))
        })
        .map_err(sqlite)?;
    let mut out = Vec::new();
    for row in rows {
        let (order_line_id, item_id, sku, name, uom, ordered, done) = row.map_err(sqlite)?;
        let done = decimal(&jsfmt::js_number_to_string(done))?;
        let mut remaining = decimal(&ordered)?;
        remaining = remaining.checked_sub(done).ok_or_else(overflow)?;
        if remaining.is_sign_negative() {
            remaining = zero();
        }
        out.push(json!({
            "orderLineId": order_line_id,
            "itemId": item_id,
            "sku": sku,
            "name": name,
            "uom": uom,
            "ordered": ordered,
            "done": money::money(&done),
            "remaining": money::money(&remaining),
        }));
    }
    Ok(out)
}

fn open_lines(conn: &Connection, purchase_order_id: &str) -> Result<Vec<OpenLine>, Failure> {
    let mut statement = conn
        .prepare(
            "SELECT l.id, i.sku, l.qty, \
             coalesce((SELECT SUM(CAST(gl.qty AS REAL)) FROM goods_receipt_lines gl \
                       JOIN goods_receipts g ON g.id = gl.goods_receipt_id \
                       WHERE gl.purchase_order_line_id = l.id AND g.deleted_at IS NULL \
                         AND g.status <> 'void'), 0) AS done \
             FROM purchase_order_lines l JOIN items i ON i.id = l.item_id \
             WHERE l.purchase_order_id = ? AND i.item_type <> 'service' \
             ORDER BY l.sort_order ASC",
        )
        .map_err(sqlite)?;
    let rows = statement
        .query_map(params![purchase_order_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, f64>(3)?, // REAL: src/main/fulfilment/service.ts:690
            ))
        })
        .map_err(sqlite)?;
    let mut out = Vec::new();
    for row in rows {
        let (order_line_id, sku, ordered, done) = row.map_err(sqlite)?;
        let done = decimal(&jsfmt::js_number_to_string(done))?;
        let mut remaining = decimal(&ordered)?;
        remaining = remaining.checked_sub(done).ok_or_else(overflow)?;
        if remaining.is_sign_negative() {
            remaining = zero();
        }
        out.push(OpenLine {
            order_line_id,
            sku,
            remaining: money::money(&remaining),
        });
    }
    Ok(out)
}

fn positive_qty(raw: &str) -> Result<Decimal, Failure> {
    let qty = decimal(raw)?;
    if qty <= zero() {
        return Err(Failure::Plain(format!("invalid_qty: {raw}")));
    }
    Ok(qty)
}

struct AskedLine {
    order_line_id: String,
    qty: String,
}

fn check_receipt_qty(
    conn: &Connection,
    purchase_order_id: &str,
    lines: &[AskedLine],
) -> Result<(), Failure> {
    let open = open_lines(conn, purchase_order_id)?;
    let mut asked: Vec<(String, Decimal)> = Vec::new();
    for line in lines {
        if open.iter().all(|o| o.order_line_id != line.order_line_id) {
            return Err(Failure::Plain(format!(
                "order_line_not_found: {}",
                line.order_line_id
            )));
        }
        let qty = positive_qty(&line.qty)?;
        match asked.iter_mut().find(|(id, _)| id == &line.order_line_id) {
            Some((_, total)) => *total = add(*total, qty)?,
            None => asked.push((line.order_line_id.clone(), qty)),
        }
    }
    for (order_line_id, qty) in asked {
        let Some(line) = open.iter().find(|o| o.order_line_id == order_line_id) else {
            return Err(Failure::Plain(format!(
                "order_line_not_found: {order_line_id}"
            )));
        };
        if qty > decimal(&line.remaining)? {
            return Err(Failure::Plain(format!(
                "qty_exceeds_order: {} {} > {}",
                line.sku,
                money::money(&qty),
                line.remaining
            )));
        }
    }
    Ok(())
}

// ── Order prices ────────────────────────────────────────────────────────

/// Currency of a receipt's order and whether its prices include tax.
fn order_terms(conn: &Connection, purchase_order_id: &str) -> Result<(String, bool), Failure> {
    conn.query_row(
        "SELECT currency_code, prices_include_tax FROM purchase_orders WHERE id = ?",
        params![purchase_order_id],
        |row| Ok((row.get(0)?, row.get::<_, i64>(1)? == 1)),
    )
    .optional()
    .map_err(sqlite)?
    .ok_or_else(|| Failure::Plain(format!("purchase_order_not_found: {purchase_order_id}")))
}

/// The received quantities at the order's prices: the lines of the bill.
/// Receiving values the goods from the same lines, so stock, 2150 and the
/// bill cannot drift apart.
fn priced_lines(
    conn: &Connection,
    lines: &[ReceiptLine],
) -> Result<Vec<CreateVendorBillLineInput>, Failure> {
    lines
        .iter()
        .map(|line| {
            let order_line_id = line.order_line_id.clone().unwrap_or_default();
            let price: Option<(String, String, Option<String>)> = conn
                .query_row(
                    "SELECT unit_price, tax_rate, tax_code_id FROM purchase_order_lines WHERE id = ?",
                    params![order_line_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()
                .map_err(sqlite)?;
            let Some((unit_price, tax_rate, tax_code_id)) = price else {
                return Err(Failure::Plain(format!(
                    "order_line_not_found: {order_line_id}"
                )));
            };
            Ok(CreateVendorBillLineInput {
                item_id: line.item_id.clone(),
                qty: line.qty.clone(),
                unit_cost: unit_price,
                tax_code_id: commerce::carried_tax_code(
                    conn,
                    tax_code_id.as_deref(),
                    &tax_rate,
                    "purchase",
                ),
                tax_rate: Some(tax_rate),
            })
        })
        .collect()
}

// ── Warehouse resolution ────────────────────────────────────────────────

fn default_warehouse(conn: &Connection, now: i64) -> Result<String, Failure> {
    let row: Option<String> = conn
        .query_row(
            "SELECT id FROM warehouses WHERE is_default = 1 ORDER BY code ASC LIMIT 1",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(sqlite)?;
    if let Some(id) = row {
        return Ok(id);
    }
    let created = inventory::ensure_default_warehouse(conn, now)?;
    Ok(created
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string())
}

fn require_warehouse(conn: &Connection, now: i64, id: Option<&str>) -> Result<String, Failure> {
    match id {
        None | Some("") => default_warehouse(conn, now),
        Some(id) => {
            let found: Option<String> = conn
                .query_row(
                    "SELECT id FROM warehouses WHERE id = ?",
                    params![id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(sqlite)?;
            found.ok_or_else(|| Failure::Plain(format!("warehouse_not_found: {id}")))
        }
    }
}

// ── Channels ────────────────────────────────────────────────────────────

fn list_receipts(conn: &Connection, payload: &Value) -> Result<Vec<Value>, Failure> {
    let mut sql = format!("{GR_SELECT} WHERE g.deleted_at IS NULL");
    let mut values: Vec<SqlValue> = Vec::new();
    if let Some(status) = text(payload, "status").filter(|value| !value.is_empty()) {
        sql.push_str(" AND g.status = ?");
        values.push(SqlValue::Text(status.to_string()));
    }
    if let Some(po) = text(payload, "purchaseOrderId").filter(|value| !value.is_empty()) {
        sql.push_str(" AND g.purchase_order_id = ?");
        values.push(SqlValue::Text(po.to_string()));
    }
    sql.push_str(" ORDER BY g.issued_at_utc DESC, g.created_at DESC");
    let mut statement = conn.prepare(&sql).map_err(sqlite)?;
    let rows = statement
        .query_map(params_from_iter(values), receipt_from_row)
        .map_err(sqlite)?;
    let mut out = Vec::new();
    for row in rows {
        let row = row.map_err(sqlite)?;
        out.push(receipt_shape(conn, &row)?);
    }
    Ok(out)
}

fn create_receipt(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let purchase_order_id = text(payload, "purchaseOrderId")
        .unwrap_or_default()
        .to_string();
    let issued_at = opt_int(payload, "issuedAtUtc").unwrap_or(now);
    let mut lines = Vec::new();
    for raw in payload
        .get("lines")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
    {
        let qty = raw
            .get("qty")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .unwrap_or("0")
            .to_string();
        if decimal(&qty)? > zero() {
            lines.push(AskedLine {
                order_line_id: raw
                    .get("orderLineId")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                qty,
            });
        }
    }
    if lines.is_empty() {
        return Err(Failure::Plain("receipt_has_no_lines".to_string()));
    }

    let transaction = conn.unchecked_transaction().map_err(sqlite)?;
    let po: Option<(String, String)> = transaction
        .query_row(
            "SELECT supplier_id, status FROM purchase_orders WHERE id = ? AND deleted_at IS NULL",
            params![purchase_order_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(sqlite)?;
    let Some((supplier_id, status)) = po else {
        return Err(Failure::Plain(format!(
            "purchase_order_not_found: {purchase_order_id}"
        )));
    };
    if status != "sent" && status != "confirmed" {
        return Err(Failure::Plain(format!("purchase_order_not_open: {status}")));
    }
    masters::require_active_supplier(&transaction, &supplier_id).map_err(core_failure)?;
    let warehouse_id = require_warehouse(&transaction, now, text(payload, "warehouseId"))?;
    check_receipt_qty(&transaction, &purchase_order_id, &lines)?;

    let document_number = sequences::allocate(&transaction, issued_at, ctx_actor, "goods_receipt")
        .map_err(core_failure)?;
    let id = nanoid::nanoid!();
    transaction
        .execute(
            "INSERT INTO goods_receipts
             (id, document_number, supplier_id, purchase_order_id, warehouse_id, status, \
              issued_at_utc, supplier_ref, note, created_by_user_id, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)",
            params![
                id,
                document_number,
                supplier_id,
                purchase_order_id,
                warehouse_id,
                issued_at,
                text(payload, "supplierRef"),
                text(payload, "note"),
                ctx_actor,
                now,
                now
            ],
        )
        .map_err(sqlite)?;
    for (index, line) in lines.iter().enumerate() {
        let item_id: Option<String> = transaction
            .query_row(
                "SELECT item_id FROM purchase_order_lines WHERE id = ?",
                params![line.order_line_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(sqlite)?;
        let item_id = item_id.ok_or_else(|| {
            Failure::Plain(format!("order_line_not_found: {}", line.order_line_id))
        })?;
        transaction
            .execute(
                "INSERT INTO goods_receipt_lines
                 (id, goods_receipt_id, item_id, purchase_order_line_id, qty, sort_order) \
                 VALUES (?, ?, ?, ?, ?, ?)",
                params![
                    nanoid::nanoid!(),
                    id,
                    item_id,
                    line.order_line_id,
                    money::money(&positive_qty(&line.qty)?),
                    index as i64
                ],
            )
            .map_err(sqlite)?;
    }
    transaction.commit().map_err(sqlite)?;

    let after = get_receipt(conn, &id)?;
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "goods_receipt",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(after.clone()),
        },
    )
    .map_err(core_failure)?;
    Ok(after)
}

fn delete_receipt(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    id: &str,
) -> Result<(), Failure> {
    let before = read_receipt(conn, id, true)?;
    if before.status != "draft" {
        return Err(Failure::Plain(format!(
            "not_draft: receipt is {}",
            before.status
        )));
    }
    stock_lots::clear_document_lots(conn, "goods_receipt", id)
        .map_err(|error| Failure::Inventory(InvError::from_stock_lot(error)))?;
    conn.execute(
        "UPDATE goods_receipts SET deleted_at = ?, updated_at = ? WHERE id = ?",
        params![now, now, id],
    )
    .map_err(sqlite)?;
    let before_shape = receipt_shape(conn, &before)?;
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "goods_receipt",
            entity_id: id,
            action: "delete",
            before: Some(before_shape),
            after: None,
        },
    )
    .map_err(core_failure)?;
    Ok(())
}

fn receive_receipt(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    id: &str,
) -> Result<Value, Failure> {
    let before = read_receipt(conn, id, true)?;
    if before.status != "draft" {
        return Err(Failure::Plain(format!(
            "not_draft: receipt is {}",
            before.status
        )));
    }
    let ts = before.issued_at_utc;
    let lines = read_lines(conn, id)?;
    let (currency, prices_include_tax) = order_terms(conn, &before.purchase_order_id)?;
    let rate = accounting::locked_rate(conn, &currency, None, ts)?;
    let rate = decimal(&rate)?;
    let mut lot_allocations: Vec<Option<LotAllocation>> = Vec::with_capacity(lines.len());
    for line in &lines {
        let raw = stock_lots::document_lots_for_line(conn, "goods_receipt", id, &line.id)
            .map_err(|error| Failure::Inventory(InvError::from_stock_lot(error)))?;
        let allocation = stock_lots::resolve_line_lots(
            conn,
            &line.item_id,
            &before.warehouse_id,
            &line.qty,
            Direction::In,
            true,
            Some(&raw),
        )
        .map_err(|error| Failure::Inventory(InvError::from_stock_lot(error)))?;
        lot_allocations.push(allocation);
    }

    let transaction = conn.unchecked_transaction().map_err(sqlite)?;
    accounting::assert_period_open(&transaction, ts)?;
    let others = lines
        .iter()
        .map(|line| AskedLine {
            order_line_id: line.order_line_id.clone().unwrap_or_default(),
            qty: line.qty.clone(),
        })
        .collect::<Vec<_>>();
    transaction
        .execute(
            "UPDATE goods_receipts SET status = 'void' WHERE id = ?",
            params![id],
        )
        .map_err(sqlite)?;
    let checked = check_receipt_qty(&transaction, &before.purchase_order_id, &others);
    transaction
        .execute(
            "UPDATE goods_receipts SET status = 'draft' WHERE id = ?",
            params![id],
        )
        .map_err(sqlite)?;
    checked?;

    let priced = priced_lines(&transaction, &lines)?;
    let totals = purchasing::bill_totals(&transaction, &currency, &priced, prices_include_tax)
        .map_err(Failure::Plain)?;
    let mut value = zero();
    for (index, (line, computed)) in lines.iter().zip(&totals.lines).enumerate() {
        let unit_price = commerce::net_unit_price(computed, prices_include_tax);
        let unit_cost = jsfmt::to_fixed(
            &money::to_base(&unit_price, &rate).map_err(core_failure)?,
            4,
        );
        let movement = inventory::receive_stock_in_tx(
            &transaction,
            now,
            ctx_actor,
            &StockMoveInput {
                item_id: line.item_id.clone(),
                warehouse_id: before.warehouse_id.clone(),
                qty: line.qty.clone(),
                unit_cost: Some(unit_cost.clone()),
                ref_type: Some("goods_receipt".to_string()),
                ref_id: Some(id.to_string()),
                created_by_user_id: ctx_actor.map(str::to_string),
                allow_deleted_item: false,
                reverse_at_unit_cost: None,
                ts_utc: Some(ts),
                lot_allocation: lot_allocations[index].clone(),
            },
        )?;
        transaction
            .execute(
                "UPDATE goods_receipt_lines SET unit_cost = ? WHERE id = ?",
                params![unit_cost, line.id],
            )
            .map_err(sqlite)?;
        value = add(
            value,
            mul(decimal(&movement.qty_in)?, decimal(&movement.unit_cost)?)?,
        )?;
    }

    let inventory_account = accounting::require_system_account(&transaction, now, "1300")?;
    let received_not_billed = accounting::require_system_account(&transaction, now, "2150")?;
    let amount = money::money(&value);
    let zero_text = money::money(&zero());
    let memo = format!(
        "{} {}",
        accounting::memo_text(&transaction, "Penerimaan barang", "Goods receipt"),
        before.document_number.as_deref().unwrap_or(id)
    );
    accounting::insert_journal_entry_in_tx(
        &transaction,
        now,
        ctx_actor,
        &JournalInput {
            ts_utc: ts,
            memo,
            ref_type: Some("goods_receipt".to_string()),
            ref_id: Some(id.to_string()),
            posted_by: ctx_actor.map(str::to_string),
            lines: vec![
                LineInput {
                    account_id: inventory_account,
                    debit: amount.clone(),
                    credit: zero_text.clone(),
                    currency_code: crate::region::base_currency(conn),
                    fx_rate_locked: "1".to_string(),
                    original_currency_code: None,
                    original_amount: None,
                },
                LineInput {
                    account_id: received_not_billed,
                    debit: zero_text,
                    credit: amount,
                    currency_code: crate::region::base_currency(conn),
                    fx_rate_locked: "1".to_string(),
                    original_currency_code: None,
                    original_amount: None,
                },
            ],
        },
    )?;
    transaction
        .execute(
            "UPDATE goods_receipts SET status = 'received', received_at_utc = ?, updated_at = ? \
             WHERE id = ? AND status = 'draft'",
            params![now, now, id],
        )
        .map_err(sqlite)?;
    transaction.commit().map_err(sqlite)?;

    let after = get_receipt(conn, id)?;
    let before_shape = receipt_shape(conn, &before)?;
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "goods_receipt",
            entity_id: id,
            action: "update",
            before: Some(before_shape),
            after: Some(after.clone()),
        },
    )
    .map_err(core_failure)?;
    Ok(after)
}

fn void_receipt(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    id: &str,
) -> Result<Value, Failure> {
    let before = read_receipt(conn, id, true)?;
    if before.status == "billed" {
        return Err(Failure::Plain(
            "receipt_billed: void or delete its bill first".to_string(),
        ));
    }
    if before.status != "received" {
        return Err(Failure::Plain(format!(
            "not_received: receipt is {}",
            before.status
        )));
    }
    let ts = before.issued_at_utc;
    let movements = {
        let mut statement = conn
            .prepare(
                "SELECT id, item_id, warehouse_id, qty_in, unit_cost FROM stock_movements \
                 WHERE ref_type = 'goods_receipt' AND ref_id = ? ORDER BY rowid ASC",
            )
            .map_err(sqlite)?;
        let rows = statement
            .query_map(params![id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                ))
            })
            .map_err(sqlite)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(sqlite)?
    };

    let transaction = conn.unchecked_transaction().map_err(sqlite)?;
    accounting::assert_period_open(&transaction, ts)?;
    for (original_id, item_id, warehouse_id, qty_in, unit_cost) in &movements {
        let reversing = inventory::issue_stock_in_tx(
            &transaction,
            now,
            ctx_actor,
            &StockMoveInput {
                item_id: item_id.clone(),
                warehouse_id: warehouse_id.clone(),
                qty: qty_in.clone(),
                unit_cost: None,
                ref_type: Some("goods_receipt_void".to_string()),
                ref_id: Some(id.to_string()),
                created_by_user_id: ctx_actor.map(str::to_string),
                allow_deleted_item: true,
                reverse_at_unit_cost: Some(unit_cost.clone()),
                ts_utc: Some(ts),
                lot_allocation: None,
            },
        )?;
        stock_lots::reverse_movement_lots(&transaction, original_id, &reversing.id)
            .map_err(|error| Failure::Inventory(InvError::from_stock_lot(error)))?;
    }
    let memo = format!(
        "{} {}",
        accounting::memo_text(
            &transaction,
            "Batal penerimaan barang",
            "Void goods receipt"
        ),
        before.document_number.as_deref().unwrap_or(id)
    );
    commerce::reverse_system_entries_in_tx(
        &transaction,
        now,
        ctx_actor,
        "goods_receipt",
        id,
        "goods_receipt_void",
        &memo,
    )?;
    transaction
        .execute(
            "UPDATE goods_receipts SET status = 'void', voided_at_utc = ?, updated_at = ? \
             WHERE id = ? AND status = 'received'",
            params![now, now, id],
        )
        .map_err(sqlite)?;
    transaction.commit().map_err(sqlite)?;

    let after = get_receipt(conn, id)?;
    let before_shape = receipt_shape(conn, &before)?;
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "goods_receipt",
            entity_id: id,
            action: "update",
            before: Some(before_shape),
            after: Some(after.clone()),
        },
    )
    .map_err(core_failure)?;
    Ok(after)
}

fn bill_receipt(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    payload: &Value,
) -> Result<String, Failure> {
    let id = text(payload, "id").unwrap_or_default().to_string();
    let before = read_receipt(conn, &id, true)?;
    if before.status != "received" {
        return Err(Failure::Plain(format!(
            "not_received: receipt is {}",
            before.status
        )));
    }
    let lines = read_lines(conn, &id)?;
    let (currency, prices_include_tax) = order_terms(conn, &before.purchase_order_id)?;
    let mut bill_lines = priced_lines(conn, &lines)?;
    // Services never get a receipt: the first bill of the order takes them.
    // They come last and can be taken out of the draft for a later bill.
    let services =
        order_progress::open_services(conn, &order_progress::PURCHASE, &before.purchase_order_id)
            .map_err(core_failure)?;
    for service in services {
        bill_lines.push(CreateVendorBillLineInput {
            item_id: service.item_id,
            qty: service.qty,
            unit_cost: service.unit_price,
            tax_code_id: commerce::carried_tax_code(
                conn,
                service.tax_code_id.as_deref(),
                &service.tax_rate,
                "purchase",
            ),
            tax_rate: Some(service.tax_rate),
        });
    }
    let transaction = conn.unchecked_transaction().map_err(sqlite)?;
    let created = purchasing::create_receipt_bill_in_tx(
        &transaction,
        now,
        ctx_actor,
        &CreateVendorBillInput {
            supplier_id: before.supplier_id.clone(),
            currency_code: currency,
            purchase_order_id: Some(before.purchase_order_id.clone()),
            fx_rate_locked: None,
            fx_rate_locked_at: None,
            lines: bill_lines,
            issued_at_utc: opt_int(payload, "issuedAtUtc"),
            due_at_utc: None,
            created_by_user_id: ctx_actor.map(str::to_string),
            prices_include_tax,
        },
        &id,
    )
    .map_err(Failure::Plain)?;
    let bill_id = created
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    transaction
        .execute(
            "UPDATE goods_receipts SET status = 'billed', bill_id = ?, updated_at = ? \
             WHERE id = ? AND status = 'received'",
            params![bill_id, now, id],
        )
        .map_err(sqlite)?;
    purchasing::sync_order(&transaction, &before.purchase_order_id, now).map_err(Failure::Plain)?;
    transaction.commit().map_err(sqlite)?;
    Ok(bill_id)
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
            "receipts:list" => Ok(json!({
                "ok": true,
                "receipts": list_receipts(conn, payload)?,
            })),
            "receipts:get" => {
                let id = text(payload, "id").unwrap_or_default();
                Ok(json!({ "ok": true, "receipt": get_receipt(conn, id)? }))
            }
            "receipts:openLines" => {
                let id = text(payload, "purchaseOrderId").unwrap_or_default();
                Ok(json!({ "ok": true, "lines": receivable_lines(conn, id)? }))
            }
            "receipts:create" => Ok(json!({
                "ok": true,
                "receipt": create_receipt(conn, now, ctx_actor, payload)?,
            })),
            "receipts:delete" => {
                let id = text(payload, "id").unwrap_or_default();
                delete_receipt(conn, now, ctx_actor, id)?;
                Ok(json!({ "ok": true }))
            }
            "receipts:receive" => {
                let id = text(payload, "id").unwrap_or_default();
                Ok(json!({
                    "ok": true,
                    "receipt": receive_receipt(conn, now, ctx_actor, id)?,
                }))
            }
            "receipts:void" => {
                let id = text(payload, "id").unwrap_or_default();
                Ok(json!({
                    "ok": true,
                    "receipt": void_receipt(conn, now, ctx_actor, id)?,
                }))
            }
            "receipts:bill" => Ok(json!({
                "ok": true,
                "billId": bill_receipt(conn, now, ctx_actor, payload)?,
            })),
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
            "INSERT INTO warehouses (id, code, name, is_default)
             VALUES ('wh-1', 'MAIN', 'Main', 1)",
            [],
        )
        .expect("warehouse");
        conn.execute(
            "INSERT INTO purchase_orders (id, supplier_id, currency_code, subtotal, tax_amount,
                total, status, issued_at_utc, created_at, updated_at)
             VALUES ('po-1', 'sup-1', 'IDR', '200', '0', '200', 'confirmed', ?1, ?1, ?1)",
            params![NOW],
        )
        .expect("purchase order");
        conn.execute(
            "INSERT INTO purchase_order_lines (id, purchase_order_id, item_id, description,
                qty, unit_price, tax_rate, line_total)
             VALUES ('pol-1', 'po-1', 'item-1', 'Item', '2.0000', '100.0000', '0', '200.0000')",
            [],
        )
        .expect("purchase order line");
        conn.execute(
            "INSERT INTO goods_receipts (id, supplier_id, purchase_order_id, warehouse_id, status,
                issued_at_utc, created_at, updated_at)
             VALUES ('gr-1', 'sup-1', 'po-1', 'wh-1', 'received', ?1, ?1, ?1)",
            params![NOW],
        )
        .expect("goods receipt");
        conn.execute(
            "INSERT INTO goods_receipt_lines (id, goods_receipt_id, item_id, purchase_order_line_id,
                qty, unit_cost)
             VALUES ('grl-1', 'gr-1', 'item-1', 'pol-1', '2.0000', '100.0000')",
            [],
        )
        .expect("goods receipt line");
        conn
    }

    #[test]
    fn a_receipt_update_failure_rolls_back_the_vendor_bill() {
        let conn = conn();
        conn.execute_batch(
            "CREATE TRIGGER fail_receipt_update BEFORE UPDATE ON goods_receipts
             BEGIN SELECT RAISE(ABORT, 'receipt update boom'); END;",
        )
        .expect("trigger");

        let error = bill_receipt(&conn, NOW, None, &json!({ "id": "gr-1" }))
            .expect_err("the trigger must refuse the receipt update");
        assert!(
            error_string(&error).contains("receipt update boom"),
            "unexpected error: {}",
            error_string(&error)
        );

        let bills: i64 = conn
            .query_row("SELECT COUNT(*) FROM vendor_bills", [], |row| row.get(0))
            .expect("vendor bill count");
        assert_eq!(
            bills, 0,
            "the vendor bill must roll back with the receipt update"
        );

        let (status, bill_id): (String, Option<String>) = conn
            .query_row(
                "SELECT status, bill_id FROM goods_receipts WHERE id = 'gr-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("goods receipt");
        assert_eq!((status.as_str(), bill_id.as_deref()), ("received", None));
    }
}
