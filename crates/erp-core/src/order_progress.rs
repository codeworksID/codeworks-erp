//! How far an order got through its goods receipts or delivery notes and the
//! bills or invoices made from them. Purchase and sales orders follow the
//! same rules, so both sides share this file.
//!
//! Goods go through a receipt or delivery note (a "note" here) and count per
//! order line. A service never gets a note: it counts as billed by item, from
//! the lines of every live bill linked to the order. That way a service line
//! taken out of a draft bill is open again without any bookkeeping.

use rusqlite::{params, Connection};
use rust_decimal::Decimal;
use serde_json::Value;

use crate::error::CoreError;
use crate::jsfmt;
use crate::money;

/// The tables, columns and words of one side.
pub(crate) struct Side {
    orders: &'static str,
    order_lines: &'static str,
    order_id: &'static str,
    notes: &'static str,
    note_lines: &'static str,
    note_id: &'static str,
    note_order_line_id: &'static str,
    /// Note statuses: goods moved, and goods moved and billed.
    moved: &'static str,
    billed: &'static str,
    bills: &'static str,
    bill_lines: &'static str,
    bill_id: &'static str,
    progress: [&'static str; 3],
}

pub(crate) const PURCHASE: Side = Side {
    orders: "purchase_orders",
    order_lines: "purchase_order_lines",
    order_id: "purchase_order_id",
    notes: "goods_receipts",
    note_lines: "goods_receipt_lines",
    note_id: "goods_receipt_id",
    note_order_line_id: "purchase_order_line_id",
    moved: "received",
    billed: "billed",
    bills: "vendor_bills",
    bill_lines: "vendor_bill_lines",
    bill_id: "vendor_bill_id",
    progress: ["partly_received", "received", "partly_billed"],
};

pub(crate) const SALES: Side = Side {
    orders: "sales_orders",
    order_lines: "sales_order_lines",
    order_id: "sales_order_id",
    notes: "delivery_orders",
    note_lines: "delivery_order_lines",
    note_id: "delivery_order_id",
    note_order_line_id: "sales_order_line_id",
    moved: "shipped",
    billed: "invoiced",
    bills: "sales_invoices",
    bill_lines: "sales_invoice_lines",
    bill_id: "sales_invoice_id",
    progress: ["partly_delivered", "delivered", "partly_invoiced"],
};

/// Goods are all billed, only services of the order are not.
const SERVICES_LEFT: &str = "services_left";

type Outcome<T> = Result<T, CoreError>;

fn count(conn: &Connection, sql: &str, order_id: &str) -> Outcome<i64> {
    Ok(conn.query_row(sql, params![order_id], |row| row.get(0))?)
}

/// True once goods of the order moved through a note that still stands.
pub(crate) fn has_notes(conn: &Connection, side: &Side, order_id: &str) -> Outcome<bool> {
    let sql = format!(
        "SELECT COUNT(*) FROM {notes} WHERE {order} = ? AND deleted_at IS NULL \
         AND status IN ('{moved}','{billed}')",
        notes = side.notes,
        order = side.order_id,
        moved = side.moved,
        billed = side.billed,
    );
    Ok(count(conn, &sql, order_id)? > 0)
}

/// How many stock lines the order has, and how many of them have goods
/// moved, all goods moved, goods billed and all goods billed.
struct Goods {
    lines: i64,
    moved_any: bool,
    moved_all: bool,
    billed_any: bool,
    billed_all: bool,
}

fn goods(conn: &Connection, side: &Side, order_id: &str) -> Outcome<Goods> {
    let done = |statuses: String| {
        format!(
            "(SELECT coalesce(SUM(CAST(nl.qty AS REAL)), 0) FROM {note_lines} nl \
              JOIN {notes} n ON n.id = nl.{note_id} \
              WHERE nl.{line} = l.id AND n.deleted_at IS NULL AND n.status IN ({statuses}))",
            note_lines = side.note_lines,
            notes = side.notes,
            note_id = side.note_id,
            line = side.note_order_line_id,
        )
    };
    // Quantities have four decimals, so half of the last one is "equal".
    let sql = format!(
        "SELECT COUNT(*), coalesce(SUM(moved > 0), 0), \
                coalesce(SUM(moved > ordered - 0.00005), 0), \
                coalesce(SUM(billed > 0), 0), coalesce(SUM(billed > ordered - 0.00005), 0) \
         FROM (SELECT CAST(l.qty AS REAL) AS ordered, {moved} AS moved, {billed} AS billed \
               FROM {lines} l JOIN items i ON i.id = l.item_id \
               WHERE l.{order} = ? AND i.item_type <> 'service')",
        moved = done(format!("'{}','{}'", side.moved, side.billed)),
        billed = done(format!("'{}'", side.billed)),
        lines = side.order_lines,
        order = side.order_id,
    );
    Ok(conn.query_row(&sql, params![order_id], |row| {
        let lines: i64 = row.get(0)?;
        Ok(Goods {
            lines,
            moved_any: row.get::<_, i64>(1)? > 0,
            moved_all: row.get::<_, i64>(2)? == lines,
            billed_any: row.get::<_, i64>(3)? > 0,
            billed_all: row.get::<_, i64>(4)? == lines,
        })
    })?)
}

/// One service line of an order with the quantity no live bill has yet.
pub(crate) struct OpenService {
    pub line_id: String,
    pub item_id: String,
    pub qty: String,
    pub unit_price: String,
    pub tax_rate: String,
    pub tax_code_id: Option<String>,
}

/// The services of an order that are not billed yet, in line order.
pub(crate) fn open_services(
    conn: &Connection,
    side: &Side,
    order_id: &str,
) -> Outcome<Vec<OpenService>> {
    let mut billed: Vec<(String, Decimal)> = Vec::new();
    let mut statement = conn.prepare(&format!(
        "SELECT bl.item_id, bl.qty FROM {bill_lines} bl JOIN {bills} b ON b.id = bl.{bill_id} \
         JOIN items i ON i.id = bl.item_id \
         WHERE b.{order} = ? AND b.deleted_at IS NULL AND b.status <> 'void' \
           AND i.item_type = 'service'",
        bill_lines = side.bill_lines,
        bills = side.bills,
        bill_id = side.bill_id,
        order = side.order_id,
    ))?;
    let rows = statement.query_map(params![order_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    for row in rows {
        let (item_id, qty) = row?;
        let qty = jsfmt::parse_decimal(&qty)?;
        match billed.iter_mut().find(|(id, _)| *id == item_id) {
            Some((_, total)) => *total = total.saturating_add(qty),
            None => billed.push((item_id, qty)),
        }
    }

    let mut statement = conn.prepare(&format!(
        "SELECT l.id, l.item_id, l.qty, l.unit_price, l.tax_rate, l.tax_code_id \
         FROM {lines} l JOIN items i ON i.id = l.item_id \
         WHERE l.{order} = ? AND i.item_type = 'service' ORDER BY l.sort_order ASC",
        lines = side.order_lines,
        order = side.order_id,
    ))?;
    let lines = statement
        .query_map(params![order_id], |row| {
            Ok(OpenService {
                line_id: row.get(0)?,
                item_id: row.get(1)?,
                qty: row.get(2)?,
                unit_price: row.get(3)?,
                tax_rate: row.get(4)?,
                tax_code_id: row.get(5)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut open = Vec::new();
    for mut line in lines {
        let ordered = jsfmt::parse_decimal(&line.qty)?;
        let mut left = ordered;
        if let Some((_, pool)) = billed.iter_mut().find(|(id, _)| *id == line.item_id) {
            let taken = ordered.min(*pool);
            *pool -= taken;
            left -= taken;
        }
        if left > Decimal::ZERO {
            line.qty = money::money(&left);
            open.push(line);
        }
    }
    Ok(open)
}

/// Where an open order stands; `None` before its first note.
pub(crate) fn progress(
    conn: &Connection,
    side: &Side,
    order_id: &str,
) -> Outcome<Option<&'static str>> {
    let goods = goods(conn, side, order_id)?;
    let [part_moved, moved, part_billed] = side.progress;
    Ok(if goods.billed_any {
        if goods.billed_all && !open_services(conn, side, order_id)?.is_empty() {
            Some(SERVICES_LEFT)
        } else {
            Some(part_billed)
        }
    } else if !goods.moved_any {
        None
    } else if goods.moved_all {
        Some(moved)
    } else {
        Some(part_moved)
    })
}

/// The order's own lines cut down to what a bill without a note may still
/// carry: the open services once goods went through notes, else `None`.
pub(crate) fn open_service_lines(
    conn: &Connection,
    side: &Side,
    order_id: &str,
    lines: &[Value],
) -> Outcome<Option<Vec<Value>>> {
    if progress(conn, side, order_id)? != Some(SERVICES_LEFT) {
        return Ok(None);
    }
    let open = open_services(conn, side, order_id)?;
    Ok(Some(
        lines
            .iter()
            .filter_map(|line| {
                let id = line.get("id").and_then(Value::as_str)?;
                let service = open.iter().find(|service| service.line_id == id)?;
                let mut line = line.clone();
                line["qty"] = Value::String(service.qty.clone());
                Some(line)
            })
            .collect(),
    ))
}

/// Set the order finished or open again after one of its bills or notes
/// changed. With notes it is finished once all goods and services are billed;
/// without any, once a bill made straight from the order stands.
pub(crate) fn sync(conn: &Connection, side: &Side, order_id: &str, now: i64) -> Outcome<()> {
    let goods = goods(conn, side, order_id)?;
    let done = if has_notes(conn, side, order_id)? {
        goods.billed_all && open_services(conn, side, order_id)?.is_empty()
    } else {
        let sql = format!(
            "SELECT COUNT(*) FROM {bills} b WHERE b.{order} = ? AND b.{note_id} IS NULL \
             AND b.deleted_at IS NULL AND b.status <> 'void' \
             AND ({lines} = 0 OR EXISTS (SELECT 1 FROM {bill_lines} bl \
                  JOIN items i ON i.id = bl.item_id \
                  WHERE bl.{bill_id} = b.id AND i.item_type <> 'service'))",
            bills = side.bills,
            order = side.order_id,
            note_id = side.note_id,
            lines = goods.lines,
            bill_lines = side.bill_lines,
            bill_id = side.bill_id,
        );
        count(conn, &sql, order_id)? > 0
    };
    let (orders, billed) = (side.orders, side.billed);
    let sql = if done {
        format!(
            "UPDATE {orders} SET status = '{billed}', updated_at = ? \
             WHERE id = ? AND status IN ('sent','confirmed')"
        )
    } else {
        format!(
            "UPDATE {orders} SET status = 'confirmed', updated_at = ? \
             WHERE id = ? AND status = '{billed}'"
        )
    };
    conn.execute(&sql, params![now, order_id])?;
    Ok(())
}
