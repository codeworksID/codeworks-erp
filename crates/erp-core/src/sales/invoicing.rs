//! Invoices, payments and receipts (`sales/service.ts`).

use std::collections::HashMap;

use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Transaction};
use rust_decimal::Decimal;
use serde_json::{json, Value};

use super::*;
use crate::commerce;
use crate::inventory::{self, InvError, StockMoveInput};
use crate::masters;
use crate::money;
use crate::order_progress::{self, SALES};
use crate::party_summary;
use crate::region;
use crate::stock_lots::{self, Direction, LotAllocation};
use crate::taxes;

#[derive(Clone)]
pub(crate) struct InvoiceRow {
    pub id: String,
    pub document_number: Option<String>,
    pub customer_id: String,
    pub customer_name: Option<String>,
    pub sales_order_id: Option<String>,
    pub sales_quote_id: Option<String>,
    pub delivery_order_id: Option<String>,
    pub currency_code: String,
    pub fx_rate_locked_at: Option<i64>,
    pub fx_rate_locked: String,
    pub subtotal: String,
    pub tax_amount: String,
    pub prices_include_tax: i64,
    pub total: String,
    pub status: String,
    pub issued_at_utc: Option<i64>,
    pub posted_at_utc: Option<i64>,
    pub due_at_utc: Option<i64>,
    pub voided_at_utc: Option<i64>,
    pub deleted_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

pub(crate) struct InvoiceLineRow {
    pub id: String,
    pub sales_invoice_id: String,
    pub item_id: String,
    pub qty: String,
    pub unit_price: String,
    pub line_total: String,
    pub tax_rate: String,
    pub tax_code_id: Option<String>,
    pub currency_code: String,
    pub fx_rate_locked_at: Option<i64>,
}

pub(crate) struct PaymentRow {
    pub id: String,
    pub customer_id: String,
    pub currency_code: String,
    pub amount: String,
    pub amount_base: Option<String>,
    pub applied_to_invoice_id: String,
    pub paid_at_utc: i64,
    pub method: Option<String>,
    pub reference: Option<String>,
    pub cash_account_code: Option<String>,
    pub voided_at_utc: Option<i64>,
}

#[derive(Clone)]
pub(crate) struct CreateInvoiceLineInput {
    pub item_id: String,
    pub qty: String,
    pub unit_price: String,
    pub tax_rate: Option<String>,
    pub tax_code_id: Option<String>,
}

pub(crate) struct CreateInvoiceInput {
    pub customer_id: String,
    pub currency_code: String,
    pub sales_order_id: Option<String>,
    pub sales_quote_id: Option<String>,
    pub fx_rate_locked: Option<String>,
    pub fx_rate_locked_at: Option<i64>,
    pub lines: Vec<CreateInvoiceLineInput>,
    pub issued_at_utc: Option<i64>,
    pub due_at_utc: Option<i64>,
    pub prices_include_tax: bool,
}

fn read_invoice_row_inner(row: &rusqlite::Row<'_>) -> rusqlite::Result<InvoiceRow> {
    Ok(InvoiceRow {
        id: row.get(0)?,
        document_number: row.get(1)?,
        customer_id: row.get(2)?,
        customer_name: row.get(3)?,
        sales_order_id: row.get(4)?,
        sales_quote_id: row.get(5)?,
        currency_code: row.get(6)?,
        fx_rate_locked_at: row.get(7)?,
        fx_rate_locked: row.get(8)?,
        subtotal: row.get(9)?,
        tax_amount: row.get(10)?,
        total: row.get(11)?,
        status: row.get(12)?,
        issued_at_utc: row.get(13)?,
        posted_at_utc: row.get(14)?,
        due_at_utc: row.get(15)?,
        voided_at_utc: row.get(16)?,
        deleted_at: row.get(17)?,
        created_at: row.get(18)?,
        updated_at: row.get(19)?,
        prices_include_tax: row.get(20)?,
        delivery_order_id: row.get(21)?,
    })
}

pub(crate) fn read_invoice_row(conn: &Connection, id: &str) -> SalesResult<Option<InvoiceRow>> {
    Ok(conn
        .query_row(
            &format!("SELECT {INVOICE_SELECT} FROM {INVOICE_FROM} WHERE d.id = ?"),
            params![id],
            read_invoice_row_inner,
        )
        .optional()?)
}

fn read_line_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<InvoiceLineRow> {
    Ok(InvoiceLineRow {
        id: row.get(0)?,
        sales_invoice_id: row.get(1)?,
        item_id: row.get(2)?,
        qty: row.get(3)?,
        unit_price: row.get(4)?,
        line_total: row.get(5)?,
        tax_rate: row.get(6)?,
        tax_code_id: row.get(7)?,
        currency_code: row.get(8)?,
        fx_rate_locked_at: row.get(9)?,
    })
}

fn invoice_line_shape(row: &InvoiceLineRow) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("id".to_string(), Value::String(row.id.clone()));
    map.insert(
        "salesInvoiceId".to_string(),
        Value::String(row.sales_invoice_id.clone()),
    );
    map.insert("itemId".to_string(), Value::String(row.item_id.clone()));
    map.insert("qty".to_string(), Value::String(row.qty.clone()));
    map.insert(
        "unitPrice".to_string(),
        Value::String(row.unit_price.clone()),
    );
    map.insert(
        "lineTotal".to_string(),
        Value::String(row.line_total.clone()),
    );
    map.insert("taxRate".to_string(), Value::String(row.tax_rate.clone()));
    if let Some(code_id) = &row.tax_code_id {
        map.insert("taxCodeId".to_string(), Value::String(code_id.clone()));
    }
    map.insert(
        "currencyCode".to_string(),
        Value::String(row.currency_code.clone()),
    );
    map.insert(
        "fxRateLockedAt".to_string(),
        row.fx_rate_locked_at
            .map(|n| Value::Number(n.into()))
            .unwrap_or(Value::Null),
    );
    Value::Object(map)
}

pub(crate) fn get_invoice_lines(conn: &Connection, invoice_id: &str) -> SalesResult<Value> {
    let mut statement = conn.prepare(&format!(
        "SELECT {INVOICE_LINE_COLUMNS} FROM sales_invoice_lines \
         WHERE sales_invoice_id = ? ORDER BY rowid ASC"
    ))?;
    let rows = statement
        .query_map(params![invoice_id], read_line_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Value::Array(rows.iter().map(invoice_line_shape).collect()))
}

fn read_invoice_lines(conn: &Connection, invoice_id: &str) -> SalesResult<Vec<InvoiceLineRow>> {
    let mut statement = conn.prepare(&format!(
        "SELECT {INVOICE_LINE_COLUMNS} FROM sales_invoice_lines WHERE sales_invoice_id = ?"
    ))?;
    let rows = statement
        .query_map(params![invoice_id], read_line_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn payment_shape(row: &PaymentRow) -> Value {
    json!({
        "id": row.id,
        "customerId": row.customer_id,
        "currencyCode": row.currency_code,
        "amount": row.amount,
        "amountBase": row.amount_base,
        "appliedToInvoiceId": row.applied_to_invoice_id,
        "paidAtUtc": row.paid_at_utc,
        "method": row.method,
        "reference": row.reference,
        "cashAccountCode": row.cash_account_code,
        "voidedAtUtc": row.voided_at_utc,
    })
}

fn read_payment_row_inner(row: &rusqlite::Row<'_>) -> rusqlite::Result<PaymentRow> {
    Ok(PaymentRow {
        id: row.get(0)?,
        customer_id: row.get(1)?,
        currency_code: row.get(2)?,
        amount: row.get(3)?,
        amount_base: row.get(4)?,
        applied_to_invoice_id: row.get(5)?,
        paid_at_utc: row.get(6)?,
        method: row.get(7)?,
        reference: row.get(8)?,
        cash_account_code: row.get(9)?,
        voided_at_utc: row.get(10)?,
    })
}

pub(super) fn read_payment_shape(conn: &Connection, id: &str) -> SalesResult<Value> {
    let row = conn.query_row(
        &format!("SELECT {PAYMENT_COLUMNS} FROM payments_received WHERE id = ?"),
        params![id],
        read_payment_row_inner,
    )?;
    Ok(payment_shape(&row))
}

/// `toInvoiceShape` — settlement-derived paid / credited / balances.
pub(crate) fn invoice_shape(conn: &Connection, row: &InvoiceRow) -> SalesResult<Value> {
    let rate = parse_decimal(&row.fx_rate_locked)?;
    let settlement = party_summary::invoice_settlement(conn, &row.id, &row.fx_rate_locked, None)
        .map_err(Failure::from)?;
    let due = d_sub(
        d_sub(parse_decimal(&row.total)?, settlement.paid)?,
        settlement.credited,
    )?;
    let total_base = money::to_base(&parse_decimal(&row.total)?, &rate)?;
    let open_base = d_sub(
        d_sub(total_base, settlement.paid_base)?,
        settlement.credited_base,
    )?;
    let zero = money_str(&Decimal::ZERO);
    let is_void = row.status == "void";
    let mut shape = with_prices_include_tax(
        json!({
            "id": row.id,
            "documentNumber": row.document_number,
            "customerId": row.customer_id,
            "customerName": row.customer_name,
            "salesOrderId": row.sales_order_id,
            "salesQuoteId": row.sales_quote_id,
            "currencyCode": row.currency_code,
            "fxRateLockedAt": row.fx_rate_locked_at,
            "fxRateLocked": row.fx_rate_locked,
            "subtotal": row.subtotal,
            "taxAmount": row.tax_amount,
            "total": row.total,
            "amountPaid": money_str(&settlement.paid),
            "amountCredited": money_str(&settlement.credited),
            "balanceDue": if is_void || is_negative_text(&due.to_string()) { zero.clone() } else { money_str(&due) },
            "totalBase": money_str(&total_base),
            "taxAmountBase": money_str(&money::to_base(&parse_decimal(&row.tax_amount)?, &rate)?),
            "balanceDueBase": if is_void || is_negative_text(&open_base.to_string()) { zero } else { money_str(&open_base) },
            "status": row.status,
            "issuedAtUtc": row.issued_at_utc,
            "postedAtUtc": row.posted_at_utc,
            "dueAtUtc": row.due_at_utc,
            "voidedAtUtc": row.voided_at_utc,
            "createdAt": row.created_at,
            "updatedAt": row.updated_at,
        }),
        row.prices_include_tax,
    );
    if let Some(delivery_order_id) = &row.delivery_order_id {
        shape["deliveryOrderId"] = json!(delivery_order_id);
    }
    Ok(shape)
}

pub(crate) fn get_invoice(conn: &Connection, id: &str) -> SalesResult<Option<Value>> {
    let Some(row) = read_invoice_row(conn, id)? else {
        return Ok(None);
    };
    if row.deleted_at.is_some() {
        return Ok(None);
    }
    Ok(Some(invoice_shape(conn, &row)?))
}

fn insert_invoice_lines(
    conn: &Connection,
    invoice_id: &str,
    currency_code: &str,
    fx_rate_locked_at: Option<i64>,
    doc_lines: &[DocLineInput],
    totals: &commerce::DocumentTotals,
) -> SalesResult<()> {
    let mut statement = conn.prepare(
        "INSERT INTO sales_invoice_lines (id, sales_invoice_id, item_id, qty, unit_price, \
         line_total, tax_rate, tax_code_id, currency_code, fx_rate_locked_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )?;
    for (index, line) in doc_lines.iter().enumerate() {
        let computed = &totals.lines[index];
        statement.execute(params![
            nanoid::nanoid!(),
            invoice_id,
            line.item_id.clone().unwrap_or_default(),
            money_str(&computed.qty),
            money_str(&computed.unit_price),
            money_str(&computed.total),
            jsfmt::decimal_to_string(&computed.tax_rate),
            line.tax_code_id,
            currency_code,
            fx_rate_locked_at
        ])?;
    }
    Ok(())
}

fn parse_invoice_lines(payload: &Value) -> Vec<CreateInvoiceLineInput> {
    payload
        .get("lines")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|item| CreateInvoiceLineInput {
                    item_id: item
                        .get("itemId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    qty: item
                        .get("qty")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    unit_price: item
                        .get("unitPrice")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    tax_rate: item
                        .get("taxRate")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    tax_code_id: item
                        .get("taxCodeId")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                })
                .collect()
        })
        .unwrap_or_default()
}

fn to_doc_lines(lines: &[CreateInvoiceLineInput]) -> Vec<DocLineInput> {
    lines
        .iter()
        .map(|line| DocLineInput {
            item_id: Some(line.item_id.clone()),
            description: String::new(),
            qty: line.qty.clone(),
            unit_price: line.unit_price.clone(),
            tax_rate: line.tax_rate.clone().unwrap_or_else(|| "0".to_string()),
            tax_code_id: line.tax_code_id.clone(),
            tax_key: None,
        })
        .collect()
}

fn parse_create_input(payload: &Value) -> SalesResult<CreateInvoiceInput> {
    Ok(CreateInvoiceInput {
        customer_id: req_str(payload, "customerId")?.to_string(),
        currency_code: req_str(payload, "currencyCode")?.to_string(),
        sales_order_id: opt_str(payload, "salesOrderId").map(str::to_string),
        sales_quote_id: opt_str(payload, "salesQuoteId").map(str::to_string),
        fx_rate_locked: opt_str(payload, "fxRateLocked").map(str::to_string),
        fx_rate_locked_at: opt_i64(payload, "fxRateLockedAt"),
        lines: parse_invoice_lines(payload),
        issued_at_utc: opt_i64(payload, "issuedAtUtc"),
        due_at_utc: opt_i64(payload, "dueAtUtc"),
        prices_include_tax: payload
            .get("pricesIncludeTax")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

/// Goods of an order that has delivery notes are invoiced from those notes; an
/// invoice made straight from such an order may only carry services.
fn assert_deliveries_allow(
    conn: &Connection,
    sales_order_id: &str,
    lines: &[CreateInvoiceLineInput],
) -> SalesResult<()> {
    if !order_progress::has_notes(conn, &SALES, sales_order_id)? {
        return Ok(());
    }
    for line in lines {
        if !is_service_item(conn, &line.item_id)? {
            return Err(Failure::plain(
                "sales_order_has_deliveries: invoice the order through its surat jalan",
            ));
        }
    }
    Ok(())
}

fn consume_sales_order(
    conn: &Connection,
    so_id: &str,
    customer_id: &str,
    currency_code: &str,
    now: i64,
) -> SalesResult<()> {
    let so = {
        let mut statement = conn
            .prepare("SELECT customer_id, currency_code, status FROM sales_orders WHERE id = ?")?;
        statement
            .query_row(params![so_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .optional()?
    };
    let Some((so_customer, so_currency, so_status)) = so else {
        return Err(Failure::plain(format!("sales_order_not_found: {so_id}")));
    };
    if so_customer != customer_id {
        return Err(Failure::plain(
            "sales_order_customer_mismatch: invoice customer differs from the order",
        ));
    }
    if so_currency != currency_code {
        return Err(Failure::plain(
            "sales_order_currency_mismatch: invoice currency differs from the order",
        ));
    }
    if so_status == "confirmed" && order_progress::has_notes(conn, &SALES, so_id)? {
        // Only its services are left for this invoice; `sync` decides.
        return Ok(());
    }
    if so_status != "confirmed" {
        return Err(denied_transition(&so_status, "invoiced"));
    }
    guarded_update(
        conn,
        "UPDATE sales_orders SET status = 'invoiced', updated_at = ? WHERE id = ? AND status = 'confirmed'",
        &[
            SqlValue::Integer(now),
            SqlValue::Text(so_id.to_string()),
        ],
        "sales_order",
        so_id,
    )
}

fn release_quote(
    conn: &Connection,
    quote_id: &str,
    except_invoice: &str,
    now: i64,
) -> SalesResult<()> {
    let other: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sales_invoices WHERE sales_quote_id = ? AND id <> ? AND deleted_at IS NULL \
             AND status <> 'void' LIMIT 1",
            params![quote_id, except_invoice],
            |row| row.get(0),
        )
        .optional()?;
    if other.is_some() {
        return Ok(());
    }
    conn.execute(
        "UPDATE sales_quotes SET status = 'accepted', updated_at = ? WHERE id = ? AND status = 'invoiced'",
        params![now, quote_id],
    )?;
    Ok(())
}

fn delivered_cost(
    conn: &Connection,
    delivery_order_id: &str,
    lines: &[InvoiceLineRow],
) -> SalesResult<Decimal> {
    let mut statement = conn.prepare(
        "SELECT item_id, qty, unit_cost FROM delivery_order_lines WHERE delivery_order_id = ?",
    )?;
    let shipped = statement
        .query_map(params![delivery_order_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut want: Vec<(String, Decimal)> = Vec::new();
    let mut cost = Decimal::ZERO;
    for (item_id, qty, unit_cost) in shipped {
        let qty = parse_decimal(&qty)?;
        let unit_cost = parse_decimal(&unit_cost)?;
        match want.iter_mut().find(|(existing, _)| *existing == item_id) {
            Some((_, total)) => *total = d_add(*total, qty)?,
            None => want.push((item_id, qty)),
        }
        cost = d_add(cost, d_mul(qty, unit_cost)?)?;
    }
    let mut got: Vec<(String, Decimal)> = Vec::new();
    for line in lines {
        if is_service_item(conn, &line.item_id)? {
            continue;
        }
        let qty = parse_decimal(&line.qty)?;
        match got
            .iter_mut()
            .find(|(existing, _)| *existing == line.item_id)
        {
            Some((_, total)) => *total = d_add(*total, qty)?,
            None => got.push((line.item_id.clone(), qty)),
        }
    }
    let same = want.len() == got.len()
        && want.iter().all(|(item, qty)| {
            got.iter()
                .find(|(existing, _)| existing == item)
                .is_some_and(|(_, got_qty)| got_qty == qty)
        });
    if !same {
        return Err(Failure::plain(
            "invoice_lines_differ_from_delivery: items and quantities must match the surat jalan",
        ));
    }
    Ok(cost)
}

fn release_delivery(conn: &Connection, invoice_id: &str, now: i64) -> SalesResult<()> {
    conn.execute(
        "UPDATE delivery_orders SET status = 'shipped', invoice_id = NULL, updated_at = ? \
         WHERE invoice_id = ? AND status = 'invoiced'",
        params![now, invoice_id],
    )?;
    Ok(())
}

pub(crate) fn create_invoice(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> SalesResult<Value> {
    let transaction = conn.unchecked_transaction()?;
    let shape = create_invoice_in_tx(&transaction, now, actor, payload)?;
    transaction.commit()?;
    Ok(shape)
}

pub(crate) fn create_invoice_in_tx(
    transaction: &Transaction<'_>,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> SalesResult<Value> {
    insert_invoice(transaction, now, actor, payload, None)
}

/// Create the draft invoice of a delivery note, linked to the note and to its
/// order. The note flips itself to `invoiced` in the same transaction and then
/// calls `order_progress::sync`.
pub(crate) fn create_delivery_invoice_in_tx(
    transaction: &Transaction<'_>,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
    delivery_order_id: &str,
) -> SalesResult<Value> {
    insert_invoice(transaction, now, actor, payload, Some(delivery_order_id))
}

fn insert_invoice(
    transaction: &Transaction<'_>,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
    delivery_order_id: Option<&str>,
) -> SalesResult<Value> {
    let input = parse_create_input(payload)?;
    let id = nanoid::nanoid!();
    let issued_at = input.issued_at_utc.unwrap_or(now);
    if input.lines.is_empty() {
        return Err(Failure::plain("invoice_has_no_lines"));
    }
    masters::require_active_customer(transaction, &input.customer_id)?;
    for line in &input.lines {
        require_sellable_item(transaction, &line.item_id)?;
    }
    let due_at_utc = match input.due_at_utc {
        Some(due) => due,
        None => default_due_at(transaction, &input.customer_id, issued_at)?,
    };
    let direct_order = input
        .sales_order_id
        .as_ref()
        .filter(|_| delivery_order_id.is_none());
    if let Some(sales_order_id) = direct_order {
        assert_deliveries_allow(transaction, sales_order_id, &input.lines)?;
        consume_sales_order(
            transaction,
            sales_order_id,
            &input.customer_id,
            &input.currency_code,
            now,
        )?;
    }
    if let Some(sales_quote_id) = &input.sales_quote_id {
        let quote: Option<(String, String)> = transaction
            .query_row(
                "SELECT customer_id, status FROM sales_quotes WHERE id = ?",
                params![sales_quote_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some((quote_customer, quote_status)) = quote else {
            return Err(Failure::plain(format!("quote_not_found: {sales_quote_id}")));
        };
        if quote_customer != input.customer_id {
            return Err(Failure::plain(
                "quote_customer_mismatch: invoice customer differs from the quote",
            ));
        }
        if quote_status != "accepted" {
            return Err(denied_transition(&quote_status, "invoiced"));
        }
        guarded_update(
            transaction,
            "UPDATE sales_quotes SET status = 'invoiced', updated_at = ? WHERE id = ? AND status = 'accepted'",
            &[
                SqlValue::Integer(now),
                SqlValue::Text(sales_quote_id.clone()),
            ],
            "sales_quote",
            sales_quote_id,
        )?;
    }
    let fx_rate_locked = resolve_locked_rate(
        transaction,
        &input.currency_code,
        input.fx_rate_locked.as_deref(),
        now,
    )?;
    let fx_rate_locked_at = input
        .fx_rate_locked_at
        .or_else(|| (input.currency_code != region::base_currency(transaction)).then_some(now));
    let raw_doc_lines = to_doc_lines(&input.lines);
    let doc_lines = resolve_doc_tax_lines(transaction, raw_doc_lines, "sales")?;
    let mut options = commerce::tax_options(
        &region::base_currency(transaction),
        region::tax_rounding(transaction),
    );
    options.prices_include_tax = input.prices_include_tax;
    let totals = commerce::compute_document_totals_with(
        &input.currency_code,
        &taxable_lines(&doc_lines),
        &options,
    )?;
    let document_number = sequences::allocate(transaction, now, actor, "sales_invoice")?;
    transaction.execute(
        "INSERT INTO sales_invoices (id, document_number, customer_id, sales_order_id, \
         sales_quote_id, delivery_order_id, currency_code, fx_rate_locked_at, fx_rate_locked, \
         subtotal, tax_amount, prices_include_tax, total, status, issued_at_utc, posted_at_utc, \
         due_at_utc, deleted_at, created_by_user_id, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, NULL, ?, NULL, ?, ?, ?)",
        params![
            id,
            document_number,
            input.customer_id,
            input.sales_order_id,
            input.sales_quote_id,
            delivery_order_id,
            input.currency_code,
            fx_rate_locked_at,
            fx_rate_locked,
            money_str(&totals.subtotal),
            money_str(&totals.tax_amount),
            if input.prices_include_tax { 1 } else { 0 },
            money_str(&totals.total),
            issued_at,
            due_at_utc,
            actor,
            now,
            now
        ],
    )?;
    insert_invoice_lines(
        transaction,
        &id,
        &input.currency_code,
        fx_rate_locked_at,
        &doc_lines,
        &totals,
    )?;
    if let Some(sales_order_id) = direct_order {
        if order_progress::has_notes(transaction, &SALES, sales_order_id)? {
            order_progress::sync(transaction, &SALES, sales_order_id, now)?;
        }
    }
    transaction.execute(
        "UPDATE sales_invoices SET salesperson_id = (SELECT salesperson_id FROM customers WHERE id = ?) \
         WHERE id = ?",
        params![input.customer_id, id],
    )?;

    let row = read_invoice_row(transaction, &id)?
        .ok_or_else(|| Failure::plain(format!("invoice_not_found: {id}")))?;
    let shape = invoice_shape(transaction, &row)?;
    let lines = get_invoice_lines(transaction, &id)?;
    let mut after = shape.clone();
    after["lines"] = lines;
    audit::write(
        transaction,
        now,
        actor,
        Entry {
            actor,
            entity: "sales_invoice",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(after),
        },
    )?;
    Ok(shape)
}

pub(crate) fn update_invoice(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> SalesResult<Value> {
    let invoice_id = req_str(payload, "invoiceId")?.to_string();
    let Some(before) = read_invoice_row(conn, &invoice_id)? else {
        return Err(Failure::plain(format!("invoice_not_found: {invoice_id}")));
    };
    if before.deleted_at.is_some() {
        return Err(Failure::plain(format!("invoice_not_found: {invoice_id}")));
    }
    if before.status != "draft" {
        return Err(Failure::plain(format!(
            "not_draft: invoice is {}",
            before.status
        )));
    }
    let new_lines = payload.get("lines").map(|_| parse_invoice_lines(payload));
    if new_lines.as_ref().is_some_and(Vec::is_empty) {
        return Err(Failure::plain("invoice_has_no_lines"));
    }
    let before_lines = read_invoice_lines(conn, &invoice_id)?;
    let customer_id = opt_str(payload, "customerId")
        .unwrap_or(&before.customer_id)
        .to_string();
    let currency_code = opt_str(payload, "currencyCode")
        .unwrap_or(&before.currency_code)
        .to_string();
    let sales_order_id = match payload.get("salesOrderId") {
        // The invoice of a delivery note belongs to the note's order.
        _ if before.delivery_order_id.is_some() => before.sales_order_id.clone(),
        Some(Value::Null) => None,
        Some(Value::String(value)) => Some(value.clone()),
        _ => before.sales_order_id.clone(),
    };
    let issued_at = opt_i64(payload, "issuedAtUtc")
        .or(before.issued_at_utc)
        .unwrap_or(before.created_at);

    let transaction = conn.unchecked_transaction()?;
    if customer_id != before.customer_id {
        masters::require_active_customer(&transaction, &customer_id)?;
    }
    if before.sales_quote_id.is_some() && customer_id != before.customer_id {
        return Err(Failure::plain(
            "quote_customer_mismatch: invoice customer differs from the quote",
        ));
    }
    if sales_order_id != before.sales_order_id {
        if let Some(new_order) = &sales_order_id {
            consume_sales_order(&transaction, new_order, &customer_id, &currency_code, now)?;
        }
    } else if let Some(order_id) = &sales_order_id {
        if customer_id != before.customer_id || currency_code != before.currency_code {
            let order: Option<(String, String)> = transaction
                .query_row(
                    "SELECT customer_id, currency_code FROM sales_orders WHERE id = ?",
                    params![order_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            if let Some((order_customer, order_currency)) = order {
                if order_customer != customer_id {
                    return Err(Failure::plain(
                        "sales_order_customer_mismatch: invoice customer differs from the order",
                    ));
                }
                if order_currency != currency_code {
                    return Err(Failure::plain(
                        "sales_order_currency_mismatch: invoice currency differs from the order",
                    ));
                }
            }
        }
    }
    let relock = currency_code != before.currency_code || payload.get("fxRateLocked").is_some();
    let fx_rate_locked = if relock {
        resolve_locked_rate(
            &transaction,
            &currency_code,
            opt_str(payload, "fxRateLocked"),
            now,
        )?
    } else {
        before.fx_rate_locked.clone()
    };
    let fx_rate_locked_at = if relock {
        (currency_code != region::base_currency(&transaction)).then_some(now)
    } else {
        before.fx_rate_locked_at
    };
    let lines: Vec<CreateInvoiceLineInput> = match new_lines {
        Some(lines) => lines,
        None => before_lines
            .iter()
            .map(|line| CreateInvoiceLineInput {
                item_id: line.item_id.clone(),
                qty: line.qty.clone(),
                unit_price: line.unit_price.clone(),
                tax_rate: Some(line.tax_rate.clone()),
                tax_code_id: line.tax_code_id.clone(),
            })
            .collect(),
    };
    let has_new_lines = payload.get("lines").is_some();
    if has_new_lines {
        for line in &lines {
            require_sellable_item(&transaction, &line.item_id)?;
        }
    }
    if let Some(order_id) = sales_order_id
        .as_ref()
        .filter(|_| before.delivery_order_id.is_none())
    {
        assert_deliveries_allow(&transaction, order_id, &lines)?;
    }
    let prices_include_tax = payload
        .get("pricesIncludeTax")
        .and_then(Value::as_bool)
        .unwrap_or(before.prices_include_tax == 1);
    let raw_doc_lines = to_doc_lines(&lines);
    let doc_lines = resolve_doc_tax_lines(&transaction, raw_doc_lines, "sales")?;
    let mut options = commerce::tax_options(
        &region::base_currency(&transaction),
        region::tax_rounding(&transaction),
    );
    options.prices_include_tax = prices_include_tax;
    let totals = commerce::compute_document_totals_with(
        &currency_code,
        &taxable_lines(&doc_lines),
        &options,
    )?;
    let due_at = match opt_i64(payload, "dueAtUtc") {
        Some(due) => Some(due),
        None => {
            if opt_i64(payload, "issuedAtUtc").is_some() || customer_id != before.customer_id {
                Some(default_due_at(&transaction, &customer_id, issued_at)?)
            } else {
                before.due_at_utc
            }
        }
    };
    guarded_update(
        &transaction,
        "UPDATE sales_invoices SET customer_id = ?, currency_code = ?, sales_order_id = ?, \
         fx_rate_locked = ?, fx_rate_locked_at = ?, subtotal = ?, tax_amount = ?, \
         prices_include_tax = ?, total = ?, issued_at_utc = ?, due_at_utc = ?, updated_at = ? \
         WHERE id = ? AND status = 'draft' AND deleted_at IS NULL",
        &[
            SqlValue::Text(customer_id),
            SqlValue::Text(currency_code.clone()),
            sales_order_id
                .clone()
                .map_or(SqlValue::Null, SqlValue::Text),
            SqlValue::Text(fx_rate_locked),
            fx_rate_locked_at.map_or(SqlValue::Null, SqlValue::Integer),
            SqlValue::Text(money_str(&totals.subtotal)),
            SqlValue::Text(money_str(&totals.tax_amount)),
            SqlValue::Integer(if prices_include_tax { 1 } else { 0 }),
            SqlValue::Text(money_str(&totals.total)),
            SqlValue::Integer(issued_at),
            due_at.map_or(SqlValue::Null, SqlValue::Integer),
            SqlValue::Integer(now),
            SqlValue::Text(invoice_id.clone()),
        ],
        "sales_invoice",
        &invoice_id,
    )?;
    transaction.execute(
        "DELETE FROM sales_invoice_lines WHERE sales_invoice_id = ?",
        params![invoice_id],
    )?;
    stock_lots::clear_document_lots(&transaction, "sales_invoice", &invoice_id)
        .map_err(|error| stock_error(InvError::from_stock_lot(error)))?;
    insert_invoice_lines(
        &transaction,
        &invoice_id,
        &currency_code,
        fx_rate_locked_at,
        &doc_lines,
        &totals,
    )?;
    if sales_order_id != before.sales_order_id {
        if let Some(old_order) = &before.sales_order_id {
            order_progress::sync(&transaction, &SALES, old_order, now)?;
        }
    }
    if let Some(order_id) = &sales_order_id {
        if order_progress::has_notes(&transaction, &SALES, order_id)? {
            order_progress::sync(&transaction, &SALES, order_id, now)?;
        }
    }
    transaction.commit()?;

    let after_row = read_invoice_row(conn, &invoice_id)?
        .ok_or_else(|| Failure::plain(format!("invoice_not_found: {invoice_id}")))?;
    let after_shape = invoice_shape(conn, &after_row)?;
    let before_shape = invoice_shape(conn, &before)?;
    let mut before_audit = before_shape;
    before_audit["lines"] = Value::Array(before_lines.iter().map(invoice_line_shape).collect());
    let mut after_audit = after_shape.clone();
    after_audit["lines"] = get_invoice_lines(conn, &invoice_id)?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "sales_invoice",
            entity_id: &invoice_id,
            action: "update",
            before: Some(before_audit),
            after: Some(after_audit),
        },
    )?;
    Ok(after_shape)
}

pub(crate) fn delete_invoice(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> SalesResult<()> {
    let invoice_id = req_str(payload, "invoiceId")?;
    let Some(before) = read_invoice_row(conn, invoice_id)? else {
        return Err(Failure::plain(format!("invoice_not_found: {invoice_id}")));
    };
    if before.deleted_at.is_some() {
        return Err(Failure::plain(format!("invoice_not_found: {invoice_id}")));
    }
    if before.status != "draft" {
        return Err(Failure::plain(format!(
            "not_draft: invoice is {}",
            before.status
        )));
    }
    let lines = get_invoice_lines(conn, invoice_id)?;
    let transaction = conn.unchecked_transaction()?;
    guarded_update(
        &transaction,
        "UPDATE sales_invoices SET deleted_at = ?, sales_order_id = NULL, sales_quote_id = NULL, \
         updated_at = ? WHERE id = ? AND status = 'draft' AND deleted_at IS NULL",
        &[
            SqlValue::Integer(now),
            SqlValue::Integer(now),
            SqlValue::Text(invoice_id.to_string()),
        ],
        "sales_invoice",
        invoice_id,
    )?;
    stock_lots::clear_document_lots(&transaction, "sales_invoice", invoice_id)
        .map_err(|error| stock_error(InvError::from_stock_lot(error)))?;
    release_delivery(&transaction, invoice_id, now)?;
    if let Some(order_id) = &before.sales_order_id {
        order_progress::sync(&transaction, &SALES, order_id, now)?;
    }
    if let Some(quote_id) = &before.sales_quote_id {
        release_quote(&transaction, quote_id, invoice_id, now)?;
    }
    transaction.execute(
        "UPDATE sales_invoices SET delivery_order_id = NULL WHERE id = ?",
        params![invoice_id],
    )?;
    transaction.commit()?;
    let shape = invoice_shape(conn, &before)?;
    let mut before_audit = shape;
    before_audit["lines"] = lines;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "sales_invoice",
            entity_id: invoice_id,
            action: "delete",
            before: Some(before_audit),
            after: None,
        },
    )?;
    Ok(())
}

pub(super) fn issued_cost_by_item(
    conn: &Connection,
    invoice_id: &str,
) -> SalesResult<Vec<(String, Decimal, Decimal, String)>> {
    let delivery = read_invoice_row(conn, invoice_id)?.and_then(|row| row.delivery_order_id);
    let mut refs = vec![("sales_invoice", invoice_id)];
    if let Some(delivery_order_id) = delivery.as_deref() {
        refs.push(("delivery_order", delivery_order_id));
    }
    let rows = inventory::movements_for_refs(conn, &refs).map_err(stock_error)?;
    let mut per_item: Vec<(String, Decimal, Decimal, String)> = Vec::new();
    for row in rows {
        let item_id = row.item_id;
        let warehouse_id = row.warehouse_id;
        let qty = parse_decimal(&row.qty_out)?;
        let value = d_mul(qty, parse_decimal(&row.unit_cost)?)?;
        match per_item
            .iter_mut()
            .find(|(existing, ..)| *existing == item_id)
        {
            Some((_, total_qty, total_value, _)) => {
                *total_qty = d_add(*total_qty, qty)?;
                *total_value = d_add(*total_value, value)?;
            }
            None => per_item.push((item_id, qty, value, warehouse_id)),
        }
    }
    Ok(per_item)
}

pub(crate) fn post_invoice(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> SalesResult<Value> {
    let transaction = conn.unchecked_transaction()?;
    let shape = post_invoice_in_tx(&transaction, now, actor, payload)?;
    transaction.commit()?;
    Ok(shape)
}

pub(crate) fn post_invoice_in_tx(
    transaction: &Transaction<'_>,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> SalesResult<Value> {
    let invoice_id = req_str(payload, "invoiceId")?;
    let Some(before) = read_invoice_row(transaction, invoice_id)? else {
        return Err(Failure::plain(format!("invoice_not_found: {invoice_id}")));
    };
    if before.deleted_at.is_some() {
        return Err(Failure::plain(format!("invoice_not_found: {invoice_id}")));
    }
    if before.status != "draft" {
        return Err(denied_transition(&before.status, "posted"));
    }
    let lines = read_invoice_lines(transaction, invoice_id)?;
    if lines.is_empty() {
        return Err(Failure::plain("invoice_has_no_lines"));
    }
    let warehouse = default_warehouse(transaction, now)?;
    let doc_ts = before.issued_at_utc.unwrap_or(now);
    let delivery = before.delivery_order_id.clone();
    accounting::assert_period_open(transaction, doc_ts)?;
    let mut cogs = Decimal::ZERO;
    if let Some(delivery_order_id) = &delivery {
        cogs = delivered_cost(transaction, delivery_order_id, &lines)?;
    } else {
        let mut lot_allocations: HashMap<String, Option<LotAllocation>> = HashMap::new();
        for line in &lines {
            let raw = stock_lots::document_lots_for_line(
                transaction,
                "sales_invoice",
                invoice_id,
                &line.id,
            )
            .map_err(|error| stock_error(InvError::from_stock_lot(error)))?;
            let allocation = stock_lots::resolve_line_lots(
                transaction,
                &line.item_id,
                &warehouse,
                &line.qty,
                Direction::Out,
                true,
                Some(&raw),
            )
            .map_err(|error| stock_error(InvError::from_stock_lot(error)))?;
            lot_allocations.insert(line.id.clone(), allocation);
        }
        for line in &lines {
            if is_service_item(transaction, &line.item_id)? {
                continue;
            }
            let lot_allocation = lot_allocations.get(&line.id).cloned().flatten();
            let moved = inventory::issue_stock_in_tx(
                transaction,
                now,
                actor,
                &StockMoveInput {
                    item_id: line.item_id.clone(),
                    warehouse_id: warehouse.clone(),
                    qty: line.qty.clone(),
                    unit_cost: None,
                    ref_type: Some("sales_invoice".to_string()),
                    ref_id: Some(invoice_id.to_string()),
                    created_by_user_id: actor.map(str::to_string),
                    allow_deleted_item: false,
                    reverse_at_unit_cost: None,
                    ts_utc: Some(doc_ts),
                    lot_allocation,
                },
            )
            .map_err(stock_error)?;
            let (qty_out, unit_cost) = (moved.qty_out, moved.unit_cost);
            cogs = d_add(
                cogs,
                d_mul(parse_decimal(&qty_out)?, parse_decimal(&unit_cost)?)?,
            )?;
        }
    }
    guarded_update(
        transaction,
        "UPDATE sales_invoices SET status = 'posted', posted_at_utc = ?, updated_at = ? \
         WHERE id = ? AND status = 'draft'",
        &[
            SqlValue::Integer(now),
            SqlValue::Integer(now),
            SqlValue::Text(invoice_id.to_string()),
        ],
        "sales_invoice",
        invoice_id,
    )?;
    let rate = parse_decimal(&before.fx_rate_locked)?;
    let ar_base = money::to_base(&parse_decimal(&before.total)?, &rate)?;
    let tax_base = money::to_base(&parse_decimal(&before.tax_amount)?, &rate)?;
    let revenue_base = d_sub(ar_base, tax_base)?;
    // Design D5: with tax codes, the tax credit splits per output account
    // (code → its account, others → 2200), one line per distinct account
    // ordered by account code. No codes → today's single 2200 credit.
    let tax_splits: Option<Vec<(String, Decimal)>> =
        if lines.iter().any(|l| l.tax_code_id.is_some()) {
            let taxable: Vec<commerce::TaxableLine> = lines
                .iter()
                .map(|l| commerce::TaxableLine {
                    qty: l.qty.clone(),
                    unit_price: l.unit_price.clone(),
                    tax_rate: Some(l.tax_rate.clone()),
                    tax_key: l.tax_code_id.as_ref().map(|id| format!("code:{id}")),
                })
                .collect();
            let mut options = commerce::tax_options(
                &region::base_currency(transaction),
                region::tax_rounding(transaction),
            );
            options.prices_include_tax = before.prices_include_tax != 0;
            let computed =
                commerce::compute_document_totals_with(&before.currency_code, &taxable, &options)?;
            let mut groups: Vec<(String, Vec<usize>)> = Vec::new();
            for (index, line) in lines.iter().enumerate() {
                let key = match &line.tax_code_id {
                    Some(id) => format!("code:{id}\u{0000}{}", line.tax_rate),
                    None => line.tax_rate.clone(),
                };
                match groups.iter_mut().find(|(existing, _)| *existing == key) {
                    Some((_, indexes)) => indexes.push(index),
                    None => groups.push((key, vec![index])),
                }
            }
            let mut per_account: Vec<(String, Decimal)> = Vec::new();
            for (key, indexes) in groups {
                let mut tax = Decimal::ZERO;
                for index in indexes {
                    tax = d_add(tax, computed.lines[index].tax)?;
                }
                let account = if let Some(rest) = key.strip_prefix("code:") {
                    let code_id = rest.split('\u{0000}').next().unwrap_or(rest);
                    taxes::output_account_code(transaction, code_id)
                        .map_err(Failure::from)?
                        .unwrap_or_else(|| PPN_KELUARAN.to_string())
                } else {
                    PPN_KELUARAN.to_string()
                };
                match per_account.iter_mut().find(|(a, _)| *a == account) {
                    Some((_, amount)) => *amount = d_add(*amount, tax)?,
                    None => per_account.push((account, tax)),
                }
            }
            per_account.sort_by(|a, b| a.0.cmp(&b.0));
            Some(per_account)
        } else {
            None
        };
    let tax_lines: Vec<GlLine> = match &tax_splits {
        Some(splits) => {
            let mut out = Vec::new();
            for (account, amount) in splits {
                if amount.is_zero() {
                    continue;
                }
                out.push(GlLine {
                    account_id: system_account(transaction, now, account)?,
                    debit: false,
                    base: money::to_base(amount, &rate)?,
                    original: Some(*amount),
                });
            }
            out
        }
        None => vec![GlLine {
            account_id: system_account(transaction, now, PPN_KELUARAN)?,
            debit: false,
            base: tax_base,
            original: Some(parse_decimal(&before.tax_amount)?),
        }],
    };
    let mut gl = vec![
        GlLine {
            account_id: system_account(transaction, now, AR)?,
            debit: true,
            base: ar_base,
            original: Some(parse_decimal(&before.total)?),
        },
        GlLine {
            account_id: system_account(transaction, now, REVENUE)?,
            debit: false,
            base: revenue_base,
            original: Some(parse_decimal(&before.subtotal)?),
        },
    ];
    gl.extend(tax_lines);
    if cogs > Decimal::ZERO {
        let credit_code = if delivery.is_some() {
            DELIVERED_NOT_INVOICED
        } else {
            INVENTORY
        };
        gl.push(GlLine {
            account_id: system_account(transaction, now, COGS)?,
            debit: true,
            base: cogs,
            original: None,
        });
        gl.push(GlLine {
            account_id: system_account(transaction, now, credit_code)?,
            debit: false,
            base: cogs,
            original: None,
        });
    }
    post_document_journal(
        transaction,
        now,
        actor,
        "sales_invoice",
        invoice_id,
        doc_ts,
        &format!(
            "Sales invoice {}",
            before
                .document_number
                .clone()
                .unwrap_or_else(|| invoice_id.to_string())
        ),
        &before.currency_code,
        &before.fx_rate_locked,
        &gl,
    )?;

    let after_row = read_invoice_row(transaction, invoice_id)?
        .ok_or_else(|| Failure::plain(format!("invoice_not_found: {invoice_id}")))?;
    let after_shape = invoice_shape(transaction, &after_row)?;
    let before_shape = invoice_shape(transaction, &before)?;
    audit::write(
        transaction,
        now,
        actor,
        Entry {
            actor,
            entity: "sales_invoice",
            entity_id: invoice_id,
            action: "update",
            before: Some(before_shape),
            after: Some(after_shape.clone()),
        },
    )?;
    Ok(after_shape)
}

pub(crate) fn void_invoice(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> SalesResult<Value> {
    let invoice_id = req_str(payload, "invoiceId")?;
    let Some(before) = read_invoice_row(conn, invoice_id)? else {
        return Err(Failure::plain(format!("invoice_not_found: {invoice_id}")));
    };
    if before.deleted_at.is_some() {
        return Err(Failure::plain(format!("invoice_not_found: {invoice_id}")));
    }
    if before.status == "paid" {
        return Err(Failure::plain("cannot void a paid invoice"));
    }
    if before.status == "void" {
        return invoice_shape(conn, &before);
    }
    if before.status != "posted" {
        return Err(denied_transition(&before.status, "void"));
    }
    let settlement =
        party_summary::invoice_settlement(conn, invoice_id, &before.fx_rate_locked, None)
            .map_err(Failure::from)?;
    if settlement.paid > Decimal::ZERO {
        return Err(Failure::plain(
            "invoice_has_payments: void the payments before voiding the invoice",
        ));
    }
    if settlement.credited > Decimal::ZERO {
        return Err(Failure::plain(
            "invoice_has_credit_notes: void the credit notes before voiding the invoice",
        ));
    }
    let reverse_ts = system_entry_ts(conn, "sales_invoice", invoice_id)?
        .or(before.issued_at_utc)
        .unwrap_or(now);
    let from_delivery = before.delivery_order_id.is_some();
    let original_movements: Vec<(String, String, String, String, String)> = if from_delivery {
        Vec::new()
    } else {
        let mut statement = conn
            .prepare(
                "SELECT id, item_id, warehouse_id, qty_out, unit_cost FROM stock_movements \
                 WHERE ref_type = 'sales_invoice' AND ref_id = ? ORDER BY rowid ASC",
            )
            .map_err(|error| Failure::plain(super::sqlite_message(&error)))?;
        let rows = statement
            .query_map(params![invoice_id], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            })
            .map_err(|error| Failure::plain(super::sqlite_message(&error)))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| Failure::plain(super::sqlite_message(&error)))?
    };
    let transaction = conn.unchecked_transaction()?;
    accounting::assert_period_open(&transaction, reverse_ts)?;
    if from_delivery {
        release_delivery(&transaction, invoice_id, now)?;
    } else {
        for (original_id, item_id, warehouse_id, qty_out, unit_cost) in &original_movements {
            let reversing = inventory::receive_stock_in_tx(
                &transaction,
                now,
                actor,
                &StockMoveInput {
                    item_id: item_id.clone(),
                    warehouse_id: warehouse_id.clone(),
                    qty: qty_out.clone(),
                    unit_cost: Some(unit_cost.clone()),
                    ref_type: Some("sales_invoice_void".to_string()),
                    ref_id: Some(invoice_id.to_string()),
                    created_by_user_id: actor.map(str::to_string),
                    allow_deleted_item: true,
                    reverse_at_unit_cost: None,
                    ts_utc: Some(reverse_ts),
                    lot_allocation: None,
                },
            )
            .map_err(stock_error)?;
            stock_lots::reverse_movement_lots(&transaction, original_id, &reversing.id)
                .map_err(|error| stock_error(InvError::from_stock_lot(error)))?;
        }
    }
    commerce::reverse_system_entries_in_tx(
        &transaction,
        now,
        actor,
        "sales_invoice",
        invoice_id,
        "sales_invoice_void",
        &format!(
            "Void sales invoice {}",
            before
                .document_number
                .clone()
                .unwrap_or_else(|| invoice_id.to_string())
        ),
    )?;
    guarded_update(
        &transaction,
        "UPDATE sales_invoices SET status = 'void', voided_at_utc = ?, updated_at = ? \
         WHERE id = ? AND status = 'posted'",
        &[
            SqlValue::Integer(now),
            SqlValue::Integer(now),
            SqlValue::Text(invoice_id.to_string()),
        ],
        "sales_invoice",
        invoice_id,
    )?;
    if let Some(order_id) = &before.sales_order_id {
        if order_progress::has_notes(&transaction, &SALES, order_id)? {
            order_progress::sync(&transaction, &SALES, order_id, now)?;
        }
    }
    transaction.commit()?;

    let after_row = read_invoice_row(conn, invoice_id)?
        .ok_or_else(|| Failure::plain(format!("invoice_not_found: {invoice_id}")))?;
    let after_shape = invoice_shape(conn, &after_row)?;
    let before_shape = invoice_shape(conn, &before)?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "sales_invoice",
            entity_id: invoice_id,
            action: "update",
            before: Some(before_shape),
            after: Some(after_shape.clone()),
        },
    )?;
    Ok(after_shape)
}

pub(super) struct PaymentOptions<'a> {
    pub amount: Decimal,
    pub paid_at: i64,
    pub method: Option<&'a str>,
    pub reference: Option<&'a str>,
    pub cash_account_code: Option<&'a str>,
    pub actor: Option<&'a str>,
    pub debit_account_id: Option<String>,
}

pub(super) fn apply_payment_in_tx(
    conn: &rusqlite::Transaction<'_>,
    invoice: &InvoiceRow,
    now: i64,
    options: &PaymentOptions<'_>,
) -> SalesResult<String> {
    accounting::assert_period_open(conn, options.paid_at)?;
    let cash_account_id = match &options.debit_account_id {
        Some(id) => id.clone(),
        None => resolve_cash_account(conn, now, options.cash_account_code, options.method)?,
    };
    let settlement =
        party_summary::invoice_settlement(conn, &invoice.id, &invoice.fx_rate_locked, None)
            .map_err(Failure::from)?;
    let total = parse_decimal(&invoice.total)?;
    let open_balance = d_sub(d_sub(total, settlement.paid)?, settlement.credited)?;
    if options.amount > open_balance {
        let open = if open_balance > Decimal::ZERO {
            open_balance
        } else {
            Decimal::ZERO
        };
        return Err(Failure::plain(format!(
            "overpayment: requested {} > open_balance {}",
            money_str(&options.amount),
            money_str(&open)
        )));
    }
    let is_final = options.amount == open_balance;
    let mut amount_base = if is_final {
        d_sub(
            d_sub(
                money::to_base(&total, &parse_decimal(&invoice.fx_rate_locked)?)?,
                settlement.paid_base,
            )?,
            settlement.credited_base,
        )?
    } else {
        money::to_base(&options.amount, &parse_decimal(&invoice.fx_rate_locked)?)?
    };
    if amount_base <= Decimal::ZERO {
        amount_base = money::to_base(&options.amount, &parse_decimal(&invoice.fx_rate_locked)?)?;
    }
    let id = nanoid::nanoid!();
    conn.execute(
        "INSERT INTO payments_received (id, customer_id, currency_code, amount, amount_base, \
         applied_to_invoice_id, paid_at_utc, method, reference, cash_account_code, \
         created_by_user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            id,
            invoice.customer_id,
            invoice.currency_code,
            money_str(&options.amount),
            money_str(&amount_base),
            invoice.id,
            options.paid_at,
            options.method,
            options.reference,
            options.cash_account_code,
            options.actor,
            now
        ],
    )?;
    let ar_account = system_account(conn, now, AR)?;
    post_document_journal(
        conn,
        now,
        options.actor,
        "payment_received",
        &id,
        options.paid_at,
        &format!(
            "Payment for invoice {}",
            invoice
                .document_number
                .clone()
                .unwrap_or_else(|| invoice.id.clone())
        ),
        &invoice.currency_code,
        &invoice.fx_rate_locked,
        &[
            GlLine {
                account_id: cash_account_id,
                debit: true,
                base: amount_base,
                original: Some(options.amount),
            },
            GlLine {
                account_id: ar_account,
                debit: false,
                base: amount_base,
                original: Some(options.amount),
            },
        ],
    )?;
    if is_final && invoice.status == "posted" {
        guarded_update(
            conn,
            "UPDATE sales_invoices SET status = 'paid', updated_at = ? WHERE id = ? AND status = 'posted'",
            &[
                SqlValue::Integer(now),
                SqlValue::Text(invoice.id.clone()),
            ],
            "sales_invoice",
            &invoice.id,
        )?;
    }
    Ok(id)
}

pub(super) fn require_payable_invoice(
    conn: &Connection,
    invoice_id: &str,
    customer_id: &str,
) -> SalesResult<InvoiceRow> {
    let Some(invoice) = read_invoice_row(conn, invoice_id)? else {
        return Err(Failure::plain(format!("invoice_not_found: {invoice_id}")));
    };
    if invoice.deleted_at.is_some() {
        return Err(Failure::plain(format!("invoice_not_found: {invoice_id}")));
    }
    if invoice.status != "posted" && invoice.status != "paid" {
        return Err(Failure::plain(format!(
            "invoice_not_posted: cannot pay a {} invoice",
            invoice.status
        )));
    }
    if customer_id != invoice.customer_id {
        return Err(Failure::plain(
            "payment_customer_mismatch: payment customer differs from the invoice customer",
        ));
    }
    Ok(invoice)
}

fn parse_positive_amount(value: &str) -> SalesResult<Decimal> {
    let amount =
        parse_decimal(value).map_err(|_| Failure::plain(format!("invalid_amount: {value}")))?;
    if is_negative_text(value) || amount.is_zero() {
        return Err(Failure::plain(format!("invalid_amount: {value}")));
    }
    Ok(amount)
}

pub(crate) fn record_payment(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> SalesResult<Value> {
    let transaction = conn.unchecked_transaction()?;
    let shape = record_payment_in_tx(&transaction, now, actor, payload)?;
    transaction.commit()?;
    Ok(shape)
}

pub(crate) fn record_payment_in_tx(
    transaction: &Transaction<'_>,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> SalesResult<Value> {
    let customer_id = req_str(payload, "customerId")?;
    let invoice_id = req_str(payload, "invoiceId")?;
    let invoice = require_payable_invoice(transaction, invoice_id, customer_id)?;
    let currency_code = req_str(payload, "currencyCode")?;
    if currency_code != invoice.currency_code {
        return Err(Failure::plain(format!(
            "payment_currency_mismatch: payment {currency_code} differs from invoice {}",
            invoice.currency_code
        )));
    }
    let amount = parse_positive_amount(req_str(payload, "amount")?)?;
    let fresh = read_invoice_row(transaction, invoice_id)?
        .ok_or_else(|| Failure::plain(format!("invoice_not_found: {invoice_id}")))?;
    let payment_id = apply_payment_in_tx(
        transaction,
        &fresh,
        now,
        &PaymentOptions {
            amount,
            paid_at: opt_i64(payload, "paidAtUtc").unwrap_or(now),
            method: opt_str(payload, "method"),
            reference: opt_str(payload, "reference"),
            cash_account_code: opt_str(payload, "cashAccountCode"),
            actor,
            debit_account_id: None,
        },
    )?;
    let shape = read_payment_shape(transaction, &payment_id)?;
    audit::write(
        transaction,
        now,
        actor,
        Entry {
            actor,
            entity: "payment_received",
            entity_id: &payment_id,
            action: "create",
            before: None,
            after: Some(shape.clone()),
        },
    )?;
    Ok(shape)
}

pub(crate) fn record_withholding(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> SalesResult<Value> {
    let invoice_id = req_str(payload, "invoiceId")?;
    let Some(invoice) = read_invoice_row(conn, invoice_id)? else {
        return Err(Failure::plain(format!("invoice_not_found: {invoice_id}")));
    };
    if invoice.deleted_at.is_some() {
        return Err(Failure::plain(format!("invoice_not_found: {invoice_id}")));
    }
    if invoice.status != "posted" && invoice.status != "paid" {
        return Err(Failure::plain(format!(
            "invoice_not_posted: cannot settle a {} invoice",
            invoice.status
        )));
    }
    let kind = req_str(payload, "kind")?;
    let (method, account_code) = match kind {
        "pph23" => ("withholding_pph23", WITHHOLDING_PPH23_ACCOUNT),
        "pph42" => ("withholding_pph42", WITHHOLDING_PPH42_ACCOUNT),
        other => return Err(Failure::plain(format!("invalid_kind: {other}"))),
    };
    // Design D5: an optional active withholding tax code overrides the
    // debit account (its input account when set).
    let account_code = match opt_str(payload, "taxCodeId") {
        Some(tax_code_id) => {
            let code = taxes::require_document_tax_code(conn, tax_code_id, "sales", true)
                .map_err(Failure::from)?;
            code.input_account_code
                .unwrap_or_else(|| account_code.to_string())
        }
        None => account_code.to_string(),
    };
    let amount = parse_positive_amount(req_str(payload, "amount")?)?;
    let transaction = conn.unchecked_transaction()?;
    let fresh = read_invoice_row(&transaction, invoice_id)?
        .ok_or_else(|| Failure::plain(format!("invoice_not_found: {invoice_id}")))?;
    let debit_account_id = system_account(&transaction, now, &account_code)?;
    let payment_id = apply_payment_in_tx(
        &transaction,
        &fresh,
        now,
        &PaymentOptions {
            amount,
            paid_at: opt_i64(payload, "paidAtUtc").unwrap_or(now),
            method: Some(method),
            reference: opt_str(payload, "reference"),
            cash_account_code: None,
            actor,
            debit_account_id: Some(debit_account_id),
        },
    )?;
    transaction.commit()?;
    let shape = read_payment_shape(conn, &payment_id)?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "payment_received",
            entity_id: &payment_id,
            action: "create",
            before: None,
            after: Some(shape.clone()),
        },
    )?;
    Ok(shape)
}

pub(crate) fn void_payment(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> SalesResult<Value> {
    let payment_id = req_str(payload, "paymentId")?;
    let before = conn
        .query_row(
            &format!("SELECT {PAYMENT_COLUMNS} FROM payments_received WHERE id = ?"),
            params![payment_id],
            read_payment_row_inner,
        )
        .optional()?;
    let Some(before) = before else {
        return Err(Failure::plain(format!("payment_not_found: {payment_id}")));
    };
    if before.voided_at_utc.is_some() {
        return Err(Failure::plain("payment_already_voided"));
    }
    let Some(invoice) = read_invoice_row(conn, &before.applied_to_invoice_id)? else {
        return Err(Failure::plain(format!(
            "invoice_not_found: {}",
            before.applied_to_invoice_id
        )));
    };
    if invoice.status != "posted" && invoice.status != "paid" {
        return Err(denied_transition(&invoice.status, "posted"));
    }
    let reverse_ts =
        system_entry_ts(conn, "payment_received", payment_id)?.unwrap_or(before.paid_at_utc);
    let transaction = conn.unchecked_transaction()?;
    accounting::assert_period_open(&transaction, reverse_ts)?;
    commerce::reverse_system_entries_in_tx(
        &transaction,
        now,
        actor,
        "payment_received",
        payment_id,
        "payment_received_void",
        &format!("Void payment {payment_id}"),
    )?;
    guarded_update(
        &transaction,
        "UPDATE payments_received SET voided_at_utc = ? WHERE id = ? AND voided_at_utc IS NULL",
        &[
            SqlValue::Integer(now),
            SqlValue::Text(payment_id.to_string()),
        ],
        "payment_received",
        payment_id,
    )?;
    sync_invoice_paid_status(&transaction, &invoice.id, now)?;
    transaction.commit()?;

    let payment = read_payment_shape(conn, payment_id)?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "payment_received",
            entity_id: payment_id,
            action: "update",
            before: Some(payment_shape(&before)),
            after: Some(payment.clone()),
        },
    )?;
    let invoice_row = read_invoice_row(conn, &invoice.id)?
        .ok_or_else(|| Failure::plain(format!("invoice_not_found: {}", invoice.id)))?;
    Ok(json!({
        "payment": payment,
        "invoice": invoice_shape(conn, &invoice_row)?,
    }))
}

pub(crate) fn sync_invoice_paid_status(
    conn: &Connection,
    invoice_id: &str,
    now: i64,
) -> SalesResult<()> {
    let Some(row) = read_invoice_row(conn, invoice_id)? else {
        return Ok(());
    };
    if row.status != "posted" && row.status != "paid" {
        return Ok(());
    }
    let settlement = party_summary::invoice_settlement(conn, invoice_id, &row.fx_rate_locked, None)
        .map_err(Failure::from)?;
    let total = parse_decimal(&row.total)?;
    let settled = d_add(settlement.paid, settlement.credited)? >= total;
    if settled && row.status == "posted" {
        guarded_update(
            conn,
            "UPDATE sales_invoices SET status = 'paid', updated_at = ? WHERE id = ? AND status = 'posted'",
            &[
                SqlValue::Integer(now),
                SqlValue::Text(invoice_id.to_string()),
            ],
            "sales_invoice",
            invoice_id,
        )?;
    } else if !settled && row.status == "paid" {
        guarded_update(
            conn,
            "UPDATE sales_invoices SET status = 'posted', updated_at = ? WHERE id = ? AND status = 'paid'",
            &[
                SqlValue::Integer(now),
                SqlValue::Text(invoice_id.to_string()),
            ],
            "sales_invoice",
            invoice_id,
        )?;
    }
    Ok(())
}

pub(crate) fn list_invoices(
    conn: &Connection,
    now: i64,
    payload: &Value,
) -> SalesResult<Vec<Value>> {
    let options = list_options(payload);
    let (filters, mut params) = commerce::build_doc_filter(
        &doc_filter(&options),
        &commerce::DocFilterOpts {
            party_column: "customer_id",
            has_due: true,
            now,
        },
    );
    let mut where_parts = vec!["d.deleted_at IS NULL".to_string()];
    where_parts.extend(filters);
    let where_clause = where_parts.join(" AND ");
    let (limit, offset) = page_params(&options);
    params.push(SqlValue::Integer(limit));
    params.push(SqlValue::Integer(offset));
    let mut statement = conn.prepare(&format!(
        "SELECT {INVOICE_SELECT} FROM {INVOICE_FROM} WHERE {where_clause} \
         ORDER BY d.created_at DESC, d.rowid ASC LIMIT ? OFFSET ?"
    ))?;
    let rows = statement
        .query_map(params_from_iter(params.iter()), read_invoice_row_inner)?
        .collect::<Result<Vec<_>, _>>()?;
    rows.iter().map(|row| invoice_shape(conn, row)).collect()
}

pub(crate) fn list_open_invoices(conn: &Connection, payload: &Value) -> SalesResult<Vec<Value>> {
    let customer_id = req_str(payload, "customerId")?;
    let mut statement = conn.prepare(&format!(
        "SELECT {INVOICE_SELECT} FROM {INVOICE_FROM} \
         WHERE d.customer_id = ? AND d.deleted_at IS NULL AND d.status = 'posted' \
         ORDER BY coalesce(d.due_at_utc, d.created_at) ASC, d.created_at ASC"
    ))?;
    let rows = statement
        .query_map(params![customer_id], read_invoice_row_inner)?
        .collect::<Result<Vec<_>, _>>()?;
    let mut out = Vec::new();
    for row in &rows {
        let shape = invoice_shape(conn, row)?;
        let balance = shape["balanceDue"].as_str().unwrap_or("0");
        if !is_negative_text(balance) && balance != "0.0000" {
            out.push(shape);
        }
    }
    Ok(out)
}

pub(crate) fn list_invoice_payments(conn: &Connection, payload: &Value) -> SalesResult<Vec<Value>> {
    let invoice_id = req_str(payload, "invoiceId")?;
    let mut statement = conn.prepare(&format!(
        "SELECT {PAYMENT_COLUMNS} FROM payments_received \
         WHERE applied_to_invoice_id = ? ORDER BY paid_at_utc ASC, rowid ASC"
    ))?;
    let rows = statement
        .query_map(params![invoice_id], read_payment_row_inner)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows.iter().map(payment_shape).collect())
}
