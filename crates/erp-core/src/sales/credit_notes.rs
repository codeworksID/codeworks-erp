//! Credit notes (`sales/credit-notes.ts`).

use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use rust_decimal::Decimal;
use serde_json::{json, Value};

use super::*;
use crate::commerce;
use crate::inventory::{self, InvError, StockMoveInput};
use crate::masters;
use crate::money;
use crate::region;
use crate::stock_lots::{self, Direction, LotAllocation};
use crate::taxes;

#[derive(Clone)]
pub(crate) struct CreditNoteRow {
    pub id: String,
    pub document_number: Option<String>,
    pub customer_id: String,
    pub customer_name: Option<String>,
    pub invoice_id: Option<String>,
    pub invoice_document_number: Option<String>,
    pub currency_code: String,
    pub fx_rate_locked: String,
    pub subtotal: String,
    pub tax_amount: String,
    pub prices_include_tax: i64,
    pub total: String,
    pub total_base: Option<String>,
    pub status: String,
    pub reason: Option<String>,
    pub issued_at_utc: Option<i64>,
    pub posted_at_utc: Option<i64>,
    pub voided_at_utc: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

struct CreditNoteLineRow {
    id: String,
    credit_note_id: String,
    item_id: Option<String>,
    description: String,
    qty: String,
    unit_price: String,
    tax_rate: String,
    tax_code_id: Option<String>,
    line_subtotal: String,
    line_tax: String,
    restock: i64,
}

#[derive(Clone)]
struct CreditLineInput {
    item_id: Option<String>,
    description: Option<String>,
    qty: String,
    unit_price: Option<String>,
    tax_rate: Option<String>,
    tax_code_id: Option<String>,
    restock: Option<bool>,
}

#[derive(Clone)]
pub(crate) struct ResolvedLine {
    item_id: Option<String>,
    description: String,
    qty: String,
    unit_price: String,
    tax_rate: String,
    tax_code_id: Option<String>,
    restock: bool,
}

const SELECT: &str =
    "d.id, d.document_number, d.customer_id, p.name AS customer_name, d.invoice_id, \
     i.document_number AS invoice_document_number, d.currency_code, d.fx_rate_locked, d.subtotal, \
     d.tax_amount, d.total, d.total_base, d.status, d.reason, d.issued_at_utc, d.posted_at_utc, \
     d.voided_at_utc, d.deleted_at, d.created_at, d.updated_at, d.prices_include_tax";
const FROM: &str = "sales_credit_notes d \
     LEFT JOIN customers p ON p.id = d.customer_id \
     LEFT JOIN sales_invoices i ON i.id = d.invoice_id";
const LINE_COLUMNS: &str = "id, credit_note_id, item_id, description, qty, unit_price, tax_rate, \
     tax_code_id, line_subtotal, line_tax, restock";

fn read_row_inner(row: &rusqlite::Row<'_>) -> rusqlite::Result<CreditNoteRow> {
    Ok(CreditNoteRow {
        id: row.get(0)?,
        document_number: row.get(1)?,
        customer_id: row.get(2)?,
        customer_name: row.get(3)?,
        invoice_id: row.get(4)?,
        invoice_document_number: row.get(5)?,
        currency_code: row.get(6)?,
        fx_rate_locked: row.get(7)?,
        subtotal: row.get(8)?,
        tax_amount: row.get(9)?,
        total: row.get(10)?,
        total_base: row.get(11)?,
        status: row.get(12)?,
        reason: row.get(13)?,
        issued_at_utc: row.get(14)?,
        posted_at_utc: row.get(15)?,
        voided_at_utc: row.get(16)?,
        created_at: row.get(18)?,
        updated_at: row.get(19)?,
        prices_include_tax: row.get(20)?,
    })
}

fn query_row(conn: &Connection, id: &str) -> SalesResult<Option<(Option<i64>, CreditNoteRow)>> {
    Ok(conn
        .query_row(
            &format!("SELECT {SELECT}, d.deleted_at FROM {FROM} WHERE d.id = ?"),
            params![id],
            |row| {
                let deleted: Option<i64> = row.get(21)?;
                Ok((deleted, read_row_inner(row)?))
            },
        )
        .optional()?)
}

fn read_row(conn: &Connection, id: &str) -> SalesResult<Option<CreditNoteRow>> {
    Ok(query_row(conn, id)?.and_then(|(deleted, row)| deleted.is_none().then_some(row)))
}

fn read_lines(conn: &Connection, id: &str) -> SalesResult<Vec<CreditNoteLineRow>> {
    let mut statement = conn.prepare(&format!(
        "SELECT {LINE_COLUMNS} FROM sales_credit_note_lines WHERE credit_note_id = ? ORDER BY rowid ASC"
    ))?;
    let rows = statement
        .query_map(params![id], |row| {
            Ok(CreditNoteLineRow {
                id: row.get(0)?,
                credit_note_id: row.get(1)?,
                item_id: row.get(2)?,
                description: row.get(3)?,
                qty: row.get(4)?,
                unit_price: row.get(5)?,
                tax_rate: row.get(6)?,
                tax_code_id: row.get(7)?,
                line_subtotal: row.get(8)?,
                line_tax: row.get(9)?,
                restock: row.get(10)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn line_shape(row: &CreditNoteLineRow) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("id".to_string(), Value::String(row.id.clone()));
    map.insert(
        "creditNoteId".to_string(),
        Value::String(row.credit_note_id.clone()),
    );
    map.insert(
        "itemId".to_string(),
        row.item_id
            .clone()
            .map(Value::String)
            .unwrap_or(Value::Null),
    );
    map.insert(
        "description".to_string(),
        Value::String(row.description.clone()),
    );
    map.insert("qty".to_string(), Value::String(row.qty.clone()));
    map.insert(
        "unitPrice".to_string(),
        Value::String(row.unit_price.clone()),
    );
    map.insert("taxRate".to_string(), Value::String(row.tax_rate.clone()));
    if let Some(code_id) = &row.tax_code_id {
        map.insert("taxCodeId".to_string(), Value::String(code_id.clone()));
    }
    map.insert(
        "lineSubtotal".to_string(),
        Value::String(row.line_subtotal.clone()),
    );
    map.insert("lineTax".to_string(), Value::String(row.line_tax.clone()));
    map.insert("restock".to_string(), Value::Bool(row.restock == 1));
    Value::Object(map)
}

fn note_shape(row: &CreditNoteRow) -> Value {
    super::with_prices_include_tax(
        json!({
            "id": row.id,
            "documentNumber": row.document_number,
            "customerId": row.customer_id,
            "customerName": row.customer_name,
            "invoiceId": row.invoice_id,
            "invoiceDocumentNumber": row.invoice_document_number,
            "currencyCode": row.currency_code,
            "fxRateLocked": row.fx_rate_locked,
            "subtotal": row.subtotal,
            "taxAmount": row.tax_amount,
            "total": row.total,
            "totalBase": row.total_base,
            "status": row.status,
            "reason": row.reason,
            "issuedAtUtc": row.issued_at_utc,
            "postedAtUtc": row.posted_at_utc,
            "voidedAtUtc": row.voided_at_utc,
            "createdAt": row.created_at,
            "updatedAt": row.updated_at,
        }),
        row.prices_include_tax,
    )
}

fn returned_qty_by_item(
    conn: &Connection,
    invoice_id: &str,
    exclude_note_id: Option<&str>,
) -> SalesResult<Vec<(String, Decimal)>> {
    let mut statement = conn.prepare(
        "SELECT l.item_id, l.qty FROM sales_credit_note_lines l \
         JOIN sales_credit_notes n ON n.id = l.credit_note_id \
         WHERE n.invoice_id = ? AND n.deleted_at IS NULL AND n.status IN ('draft', 'posted') \
           AND n.id <> ? AND l.item_id IS NOT NULL",
    )?;
    let rows = statement
        .query_map(params![invoice_id, exclude_note_id.unwrap_or("")], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut out: Vec<(String, Decimal)> = Vec::new();
    for (item_id, qty) in rows {
        let qty = parse_decimal(&qty)?;
        match out.iter_mut().find(|(existing, _)| *existing == item_id) {
            Some((_, total)) => *total = d_add(*total, qty)?,
            None => out.push((item_id, qty)),
        }
    }
    Ok(out)
}

fn returnable_rows(conn: &Connection, invoice_id: &str) -> SalesResult<Vec<Value>> {
    let Some(invoice) = super::invoicing::read_invoice_row(conn, invoice_id)? else {
        return Err(Failure::plain(format!("invoice_not_found: {invoice_id}")));
    };
    if invoice.deleted_at.is_some() {
        return Err(Failure::plain(format!("invoice_not_found: {invoice_id}")));
    }
    let mut statement = conn.prepare(
        "SELECT l.item_id, it.name AS item_name, l.qty, l.unit_price, l.tax_rate, l.tax_code_id \
         FROM sales_invoice_lines l LEFT JOIN items it ON it.id = l.item_id \
         WHERE l.sales_invoice_id = ? ORDER BY l.rowid ASC",
    )?;
    let lines = statement
        .query_map(params![invoice_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let returned = returned_qty_by_item(conn, invoice_id, None)?;
    struct Group {
        item_id: String,
        item_name: Option<String>,
        unit_price: String,
        tax_rate: String,
        tax_code_id: Option<String>,
        invoiced: Decimal,
    }
    let mut groups: Vec<Group> = Vec::new();
    for (item_id, item_name, qty, unit_price, tax_rate, tax_code_id) in lines {
        let qty = parse_decimal(&qty)?;
        match groups.iter_mut().find(|group| group.item_id == item_id) {
            Some(group) => group.invoiced = d_add(group.invoiced, qty)?,
            None => groups.push(Group {
                item_id,
                item_name,
                unit_price,
                tax_rate,
                tax_code_id,
                invoiced: qty,
            }),
        }
    }
    let mut out = Vec::with_capacity(groups.len());
    for group in groups {
        let returned_qty = returned
            .iter()
            .find(|(item, _)| *item == group.item_id)
            .map(|(_, qty)| *qty)
            .unwrap_or(Decimal::ZERO);
        let left = d_sub(group.invoiced, returned_qty)?;
        let left = if left < Decimal::ZERO {
            Decimal::ZERO
        } else {
            left
        };
        let mut map = serde_json::Map::new();
        map.insert("itemId".to_string(), Value::String(group.item_id));
        map.insert(
            "itemName".to_string(),
            group.item_name.map(Value::String).unwrap_or(Value::Null),
        );
        map.insert("unitPrice".to_string(), Value::String(group.unit_price));
        map.insert("taxRate".to_string(), Value::String(group.tax_rate));
        if let Some(code_id) = group.tax_code_id {
            map.insert("taxCodeId".to_string(), Value::String(code_id));
        }
        map.insert(
            "invoicedQty".to_string(),
            Value::String(money_str(&group.invoiced)),
        );
        map.insert(
            "returnedQty".to_string(),
            Value::String(money_str(&returned_qty)),
        );
        map.insert("returnableQty".to_string(), Value::String(money_str(&left)));
        out.push(Value::Object(map));
    }
    Ok(out)
}

fn resolve_invoice_lines(
    conn: &Connection,
    invoice_id: &str,
    lines: &[CreditLineInput],
    exclude_note_id: Option<&str>,
) -> SalesResult<Vec<ResolvedLine>> {
    let mut returnable = returnable_rows(conn, invoice_id)?;
    if let Some(exclude) = exclude_note_id {
        let returned = returned_qty_by_item(conn, invoice_id, Some(exclude))?;
        for row in &mut returnable {
            let item_id = row["itemId"].as_str().unwrap_or("").to_string();
            let invoiced = parse_decimal(row["invoicedQty"].as_str().unwrap_or("0"))?;
            let already = returned
                .iter()
                .find(|(item, _)| *item == item_id)
                .map(|(_, qty)| *qty)
                .unwrap_or(Decimal::ZERO);
            let left = d_sub(invoiced, already)?;
            let left = if left < Decimal::ZERO {
                Decimal::ZERO
            } else {
                left
            };
            row["returnableQty"] = Value::String(money_str(&left));
        }
    }
    let mut requested: Vec<(String, Decimal)> = Vec::new();
    let mut out = Vec::with_capacity(lines.len());
    for line in lines {
        let Some(item_id) = line.item_id.as_deref() else {
            return Err(Failure::plain(
                "credit_note_line_item_required: invoice-based lines need itemId",
            ));
        };
        let Some(source) = returnable
            .iter()
            .find(|row| row["itemId"].as_str() == Some(item_id))
        else {
            return Err(Failure::plain(format!(
                "credit_note_item_not_on_invoice: {item_id}"
            )));
        };
        let qty = parse_decimal(&line.qty)?;
        if is_negative_text(&line.qty) || qty.is_zero() {
            return Err(Failure::plain(format!("invalid_qty: {}", line.qty)));
        }
        let total = match requested.iter_mut().find(|(item, _)| item == item_id) {
            Some((_, total)) => {
                *total = d_add(*total, qty)?;
                *total
            }
            None => {
                requested.push((item_id.to_string(), qty));
                qty
            }
        };
        let returnable_qty = parse_decimal(source["returnableQty"].as_str().unwrap_or("0"))?;
        if total > returnable_qty {
            return Err(Failure::plain(format!(
                "credit_note_qty_exceeds_returnable: item {item_id} requested {} > returnable {}",
                money_str(&total),
                source["returnableQty"].as_str().unwrap_or("0")
            )));
        }
        out.push(ResolvedLine {
            item_id: Some(item_id.to_string()),
            description: line
                .description
                .clone()
                .or_else(|| source["itemName"].as_str().map(str::to_string))
                .unwrap_or_default(),
            qty: money_str(&qty),
            unit_price: source["unitPrice"].as_str().unwrap_or("0").to_string(),
            tax_rate: source["taxRate"].as_str().unwrap_or("0").to_string(),
            tax_code_id: source["taxCodeId"].as_str().map(str::to_string),
            restock: line.restock.unwrap_or(true),
        });
    }
    Ok(out)
}

fn resolve_standalone_lines(
    conn: &Connection,
    lines: &[CreditLineInput],
) -> SalesResult<Vec<ResolvedLine>> {
    let mut out = Vec::with_capacity(lines.len());
    for line in lines {
        let Some(unit_price) = line.unit_price.clone() else {
            return Err(Failure::plain("credit_note_unit_price_required"));
        };
        if let Some(item_id) = &line.item_id {
            require_sellable_item(conn, item_id)?;
        }
        let restock = line.restock.unwrap_or(line.item_id.is_some());
        if restock && line.item_id.is_none() {
            return Err(Failure::plain("credit_note_restock_needs_item"));
        }
        out.push(ResolvedLine {
            item_id: line.item_id.clone(),
            description: line.description.clone().unwrap_or_default(),
            qty: line.qty.clone(),
            unit_price,
            tax_rate: line.tax_rate.clone().unwrap_or_else(|| "0".to_string()),
            tax_code_id: line.tax_code_id.clone(),
            restock,
        });
    }
    Ok(out)
}

fn credit_line_inputs(payload: &Value) -> Vec<CreditLineInput> {
    payload
        .get("lines")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|item| CreditLineInput {
                    item_id: item
                        .get("itemId")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    description: item
                        .get("description")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    qty: item
                        .get("qty")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    unit_price: item
                        .get("unitPrice")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    tax_rate: item
                        .get("taxRate")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    tax_code_id: item
                        .get("taxCodeId")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    restock: item.get("restock").and_then(Value::as_bool),
                })
                .collect()
        })
        .unwrap_or_default()
}

fn as_doc_lines(lines: &[ResolvedLine]) -> Vec<DocLineInput> {
    lines
        .iter()
        .map(|line| DocLineInput {
            item_id: line.item_id.clone(),
            description: line.description.clone(),
            qty: line.qty.clone(),
            unit_price: line.unit_price.clone(),
            tax_rate: line.tax_rate.clone(),
            tax_code_id: line.tax_code_id.clone(),
            tax_key: None,
        })
        .collect()
}

pub(crate) fn create_credit_note(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> SalesResult<Value> {
    let inputs = credit_line_inputs(payload);
    if inputs.is_empty() {
        return Err(Failure::plain("credit_note_has_no_lines"));
    }
    let id = nanoid::nanoid!();
    let invoice_id = opt_str(payload, "invoiceId").map(str::to_string);
    let transaction = conn.unchecked_transaction()?;
    let (customer_id, currency_code, rate, mut lines, invoice_flag) = match &invoice_id {
        Some(invoice_id) => {
            let Some(invoice) = super::invoicing::read_invoice_row(&transaction, invoice_id)?
            else {
                return Err(Failure::plain(format!("invoice_not_found: {invoice_id}")));
            };
            if invoice.deleted_at.is_some() {
                return Err(Failure::plain(format!("invoice_not_found: {invoice_id}")));
            }
            if invoice.status != "posted" && invoice.status != "paid" {
                return Err(Failure::plain(format!(
                    "invoice_not_posted: cannot return against a {} invoice",
                    invoice.status
                )));
            }
            if let Some(customer_id) = opt_str(payload, "customerId") {
                if customer_id != invoice.customer_id {
                    return Err(Failure::plain(
                        "credit_note_customer_mismatch: customer differs from the invoice",
                    ));
                }
            }
            let lines = resolve_invoice_lines(&transaction, invoice_id, &inputs, None)?;
            (
                invoice.customer_id.clone(),
                invoice.currency_code.clone(),
                invoice.fx_rate_locked.clone(),
                lines,
                Some(invoice.prices_include_tax == 1),
            )
        }
        None => {
            let Some(customer_id) = opt_str(payload, "customerId") else {
                return Err(Failure::plain("credit_note_customer_required"));
            };
            let default_currency = masters::require_active_customer(&transaction, customer_id)?.1;
            let currency_code = opt_str(payload, "currencyCode")
                .map(str::to_string)
                .unwrap_or(default_currency);
            let rate = resolve_locked_rate(
                &transaction,
                &currency_code,
                opt_str(payload, "fxRateLocked"),
                now,
            )?;
            let lines = resolve_standalone_lines(&transaction, &inputs)?;
            (customer_id.to_string(), currency_code, rate, lines, None)
        }
    };
    let resolved_doc = super::resolve_doc_tax_lines(&transaction, as_doc_lines(&lines), "sales")?;
    for (index, line) in lines.iter_mut().enumerate() {
        line.tax_rate = resolved_doc[index].tax_rate.clone();
        line.tax_code_id = resolved_doc[index].tax_code_id.clone();
    }
    // A return takes its prices from the invoice, so it reads them the same way.
    let prices_include_tax = invoice_flag.unwrap_or_else(|| {
        payload
            .get("pricesIncludeTax")
            .and_then(Value::as_bool)
            .unwrap_or(false)
    });
    let mut options = commerce::tax_options(
        &region::base_currency(&transaction),
        region::tax_rounding(&transaction),
    );
    options.prices_include_tax = prices_include_tax;
    let totals = commerce::compute_document_totals_with(
        &currency_code,
        &taxable_lines(&as_doc_lines(&lines)),
        &options,
    )?;
    let document_number = sequences::allocate(&transaction, now, actor, "sales_credit_note")?;
    transaction.execute(
        "INSERT INTO sales_credit_notes (id, document_number, customer_id, invoice_id, \
         currency_code, fx_rate_locked, subtotal, tax_amount, prices_include_tax, total, status, \
         reason, issued_at_utc, created_by_user_id, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)",
        params![
            id,
            document_number,
            customer_id,
            invoice_id,
            currency_code,
            if currency_code == region::base_currency(&transaction) {
                "1".to_string()
            } else {
                rate.clone()
            },
            money_str(&totals.subtotal),
            money_str(&totals.tax_amount),
            if prices_include_tax { 1 } else { 0 },
            money_str(&totals.total),
            opt_str(payload, "reason"),
            opt_i64(payload, "issuedAtUtc").unwrap_or(now),
            actor,
            now,
            now
        ],
    )?;
    let mut statement = transaction.prepare(
        "INSERT INTO sales_credit_note_lines (id, credit_note_id, item_id, description, qty, \
         unit_price, tax_rate, tax_code_id, line_subtotal, line_tax, restock) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )?;
    for (index, line) in lines.iter().enumerate() {
        let computed = &totals.lines[index];
        statement.execute(params![
            nanoid::nanoid!(),
            id,
            line.item_id,
            line.description,
            money_str(&computed.qty),
            money_str(&computed.unit_price),
            jsfmt::decimal_to_string(&computed.tax_rate),
            line.tax_code_id,
            money_str(&computed.subtotal),
            money_str(&computed.tax),
            i64::from(line.restock)
        ])?;
    }
    drop(statement);
    transaction.commit()?;

    let row = read_row(conn, &id)?
        .ok_or_else(|| Failure::plain(format!("credit_note_not_found: {id}")))?;
    let shape = note_shape(&row);
    let lines_json = Value::Array(read_lines(conn, &id)?.iter().map(line_shape).collect());
    let mut after = shape.clone();
    after["lines"] = lines_json;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "sales_credit_note",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(after),
        },
    )?;
    Ok(shape)
}

fn restock_unit_cost(
    conn: &Connection,
    invoice_id: Option<&str>,
    item_id: &str,
    warehouse_id: &str,
) -> SalesResult<String> {
    if let Some(invoice_id) = invoice_id {
        if let Some((_, qty, value, _)) = super::invoicing::issued_cost_by_item(conn, invoice_id)?
            .into_iter()
            .find(|(item, ..)| item == item_id)
        {
            if qty > Decimal::ZERO {
                return Ok(to_fixed(&d_div(value, qty)?, 4));
            }
        }
    }
    if let Some(value) = inventory::avg_cost(conn, item_id, warehouse_id)? {
        if value > Decimal::ZERO {
            return Ok(to_fixed(&value, 4));
        }
    }
    let item: Option<String> = conn
        .query_row(
            "SELECT default_cost FROM items WHERE id = ?",
            params![item_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(to_fixed(&parse_decimal(item.as_deref().unwrap_or("0"))?, 4))
}

fn credit_line_inputs_from_rows(lines: &[CreditNoteLineRow]) -> Vec<CreditLineInput> {
    lines
        .iter()
        .map(|line| CreditLineInput {
            item_id: line.item_id.clone(),
            description: Some(line.description.clone()),
            qty: line.qty.clone(),
            unit_price: Some(line.unit_price.clone()),
            tax_rate: Some(line.tax_rate.clone()),
            tax_code_id: line.tax_code_id.clone(),
            restock: Some(line.restock == 1),
        })
        .collect()
}

pub(crate) fn post_credit_note(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> SalesResult<Value> {
    let credit_note_id = req_str(payload, "creditNoteId")?;
    let Some(before) = read_row(conn, credit_note_id)? else {
        return Err(Failure::plain(format!(
            "credit_note_not_found: {credit_note_id}"
        )));
    };
    if before.status != "draft" {
        return Err(denied_transition(&before.status, "posted"));
    }
    let lines = read_lines(conn, credit_note_id)?;
    let doc_ts = before.issued_at_utc.unwrap_or(now);
    let transaction = conn.unchecked_transaction()?;
    accounting::assert_period_open(&transaction, doc_ts)?;
    let rate = parse_decimal(&before.fx_rate_locked)?;
    let total = parse_decimal(&before.total)?;
    let mut cr_base = money::to_base(&total, &rate)?;
    if let Some(invoice_id) = &before.invoice_id {
        let invoice = super::invoicing::read_invoice_row(&transaction, invoice_id)?;
        let Some(invoice) = invoice.filter(|invoice| {
            invoice.deleted_at.is_none() && (invoice.status == "posted" || invoice.status == "paid")
        }) else {
            return Err(Failure::plain(
                "invoice_not_posted: credit note source invoice is not open",
            ));
        };
        let inputs = credit_line_inputs_from_rows(&lines);
        resolve_invoice_lines(&transaction, invoice_id, &inputs, Some(credit_note_id))?;
        let settlement = crate::party_summary::invoice_settlement(
            &transaction,
            invoice_id,
            &invoice.fx_rate_locked,
            None,
        )
        .map_err(Failure::from)?;
        let doc_open = d_sub(
            d_sub(parse_decimal(&invoice.total)?, settlement.paid)?,
            settlement.credited,
        )?;
        if total == doc_open {
            let base_open = d_sub(
                d_sub(
                    money::to_base(
                        &parse_decimal(&invoice.total)?,
                        &parse_decimal(&invoice.fx_rate_locked)?,
                    )?,
                    settlement.paid_base,
                )?,
                settlement.credited_base,
            )?;
            if base_open > Decimal::ZERO {
                cr_base = base_open;
            }
        }
    }
    let tax_base = {
        let computed = money::to_base(&parse_decimal(&before.tax_amount)?, &rate)?;
        if computed < cr_base {
            computed
        } else {
            cr_base
        }
    };
    let returns_base = d_sub(cr_base, tax_base)?;
    // Design D5: with tax codes the tax debit splits per output account
    // (`outputAccountCode ?? '2200'`), ordered by account code. No codes →
    // today's single 2200 debit.
    let tax_debit_lines: Vec<GlLine> = if lines.iter().any(|l| l.tax_code_id.is_some()) {
        let mut per_account: Vec<(String, Decimal)> = Vec::new();
        for line in &lines {
            let account = match &line.tax_code_id {
                Some(code_id) => taxes::output_account_code(&transaction, code_id)
                    .map_err(Failure::from)?
                    .unwrap_or_else(|| PPN_KELUARAN.to_string()),
                None => PPN_KELUARAN.to_string(),
            };
            let amount = parse_decimal(&line.line_tax)?;
            match per_account.iter_mut().find(|(a, _)| *a == account) {
                Some((_, total)) => *total = d_add(*total, amount)?,
                None => per_account.push((account, amount)),
            }
        }
        per_account.sort_by(|a, b| a.0.cmp(&b.0));
        let mut out = Vec::new();
        for (account, amount) in per_account {
            let computed = money::to_base(&amount, &rate)?;
            let base = if computed < cr_base {
                computed
            } else {
                cr_base
            };
            out.push(GlLine {
                account_id: system_account(&transaction, now, &account)?,
                debit: true,
                base,
                original: Some(amount),
            });
        }
        out
    } else {
        vec![GlLine {
            account_id: system_account(&transaction, now, PPN_KELUARAN)?,
            debit: true,
            base: tax_base,
            original: Some(parse_decimal(&before.tax_amount)?),
        }]
    };
    let mut restock_lots: HashMap<String, Option<LotAllocation>> = HashMap::new();
    for line in &lines {
        if line.restock != 1 {
            continue;
        }
        let Some(item_id) = line.item_id.as_deref() else {
            continue;
        };
        if is_service_item(&transaction, item_id)? {
            continue;
        }
        let raw = stock_lots::document_lots_for_line(
            &transaction,
            "sales_credit_note",
            credit_note_id,
            &line.id,
        )
        .map_err(|error| stock_error(InvError::from_stock_lot(error)))?;
        let allocation = stock_lots::resolve_line_lots(
            &transaction,
            item_id,
            "",
            &line.qty,
            Direction::In,
            true,
            Some(&raw),
        )
        .map_err(|error| stock_error(InvError::from_stock_lot(error)))?;
        restock_lots.insert(line.id.clone(), allocation);
    }
    let mut inventory_base = Decimal::ZERO;
    let mut default_warehouse_id: Option<String> = None;
    for line in &lines {
        if line.restock != 1 {
            continue;
        }
        let Some(item_id) = line.item_id.as_deref() else {
            continue;
        };
        if is_service_item(&transaction, item_id)? {
            continue;
        }
        let issued = match &before.invoice_id {
            Some(invoice_id) => super::invoicing::issued_cost_by_item(&transaction, invoice_id)?
                .into_iter()
                .find(|(item, ..)| item == item_id),
            None => None,
        };
        let warehouse_id = match issued {
            Some((_, _, _, warehouse_id)) => warehouse_id,
            None => match &default_warehouse_id {
                Some(id) => id.clone(),
                None => {
                    let id = default_warehouse(&transaction, now)?;
                    default_warehouse_id = Some(id.clone());
                    id
                }
            },
        };
        let unit_cost = restock_unit_cost(
            &transaction,
            before.invoice_id.as_deref(),
            item_id,
            &warehouse_id,
        )?;
        let allocation = restock_lots.get(&line.id).cloned().flatten();
        let moved = inventory::receive_stock_in_tx(
            &transaction,
            now,
            actor,
            &StockMoveInput {
                item_id: item_id.to_string(),
                warehouse_id: warehouse_id.clone(),
                qty: line.qty.clone(),
                unit_cost: Some(unit_cost.clone()),
                ref_type: Some("sales_credit_note".to_string()),
                ref_id: Some(credit_note_id.to_string()),
                created_by_user_id: actor.map(str::to_string),
                allow_deleted_item: true,
                reverse_at_unit_cost: None,
                ts_utc: Some(doc_ts),
                lot_allocation: allocation,
            },
        )
        .map_err(stock_error)?;
        let (qty_in, unit_cost) = (moved.qty_in, moved.unit_cost);
        inventory_base = d_add(
            inventory_base,
            d_mul(parse_decimal(&qty_in)?, parse_decimal(&unit_cost)?)?,
        )?;
    }
    inventory_base = parse_decimal(&to_fixed(&inventory_base, 4))?;
    let mut gl = vec![GlLine {
        account_id: system_account(&transaction, now, SALES_RETURNS)?,
        debit: true,
        base: returns_base,
        original: Some(parse_decimal(&before.subtotal)?),
    }];
    gl.extend(tax_debit_lines);
    gl.push(GlLine {
        account_id: system_account(&transaction, now, AR)?,
        debit: false,
        base: cr_base,
        original: Some(total),
    });
    if inventory_base > Decimal::ZERO {
        gl.push(GlLine {
            account_id: system_account(&transaction, now, INVENTORY)?,
            debit: true,
            base: inventory_base,
            original: None,
        });
        gl.push(GlLine {
            account_id: system_account(&transaction, now, COGS)?,
            debit: false,
            base: inventory_base,
            original: None,
        });
    }
    if cr_base > Decimal::ZERO || inventory_base > Decimal::ZERO {
        post_document_journal(
            &transaction,
            now,
            actor,
            "sales_credit_note",
            credit_note_id,
            doc_ts,
            &format!(
                "Credit note {}",
                before
                    .document_number
                    .clone()
                    .unwrap_or_else(|| credit_note_id.to_string())
            ),
            &before.currency_code,
            &before.fx_rate_locked,
            &gl,
        )?;
    }
    guarded_update(
        &transaction,
        "UPDATE sales_credit_notes SET status = 'posted', posted_at_utc = ?, total_base = ?, \
         updated_at = ? WHERE id = ? AND status = 'draft'",
        &[
            rusqlite::types::Value::Integer(now),
            rusqlite::types::Value::Text(money_str(&cr_base)),
            rusqlite::types::Value::Integer(now),
            rusqlite::types::Value::Text(credit_note_id.to_string()),
        ],
        "sales_credit_note",
        credit_note_id,
    )?;
    if let Some(invoice_id) = &before.invoice_id {
        super::invoicing::sync_invoice_paid_status(&transaction, invoice_id, now)?;
    }
    transaction.commit()?;

    let after = read_row(conn, credit_note_id)?
        .ok_or_else(|| Failure::plain(format!("credit_note_not_found: {credit_note_id}")))?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "sales_credit_note",
            entity_id: credit_note_id,
            action: "update",
            before: Some(note_shape(&before)),
            after: Some(note_shape(&after)),
        },
    )?;
    Ok(note_shape(&after))
}

pub(crate) fn void_credit_note(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> SalesResult<Value> {
    let credit_note_id = req_str(payload, "creditNoteId")?;
    let Some(before) = read_row(conn, credit_note_id)? else {
        return Err(Failure::plain(format!(
            "credit_note_not_found: {credit_note_id}"
        )));
    };
    if before.status == "void" {
        return Ok(note_shape(&before));
    }
    let transaction = conn.unchecked_transaction()?;
    if before.status == "draft" {
        guarded_update(
            &transaction,
            "UPDATE sales_credit_notes SET status = 'void', voided_at_utc = ?, updated_at = ? \
             WHERE id = ? AND status = 'draft'",
            &[
                rusqlite::types::Value::Integer(now),
                rusqlite::types::Value::Integer(now),
                rusqlite::types::Value::Text(credit_note_id.to_string()),
            ],
            "sales_credit_note",
            credit_note_id,
        )?;
    } else {
        let reverse_ts = system_entry_ts(&transaction, "sales_credit_note", credit_note_id)?
            .or(before.issued_at_utc)
            .unwrap_or(now);
        accounting::assert_period_open(&transaction, reverse_ts)?;
        let movements =
            inventory::movements_for_refs(&transaction, &[("sales_credit_note", credit_note_id)])
                .map_err(stock_error)?;
        for row in movements {
            let (original_id, item_id, warehouse_id, qty_in, unit_cost) = (
                row.id,
                row.item_id,
                row.warehouse_id,
                row.qty_in,
                row.unit_cost,
            );
            let reversing = inventory::issue_stock_in_tx(
                &transaction,
                now,
                actor,
                &StockMoveInput {
                    item_id: item_id.clone(),
                    warehouse_id: warehouse_id.clone(),
                    qty: qty_in.clone(),
                    unit_cost: None,
                    ref_type: Some("sales_credit_note_void".to_string()),
                    ref_id: Some(credit_note_id.to_string()),
                    created_by_user_id: actor.map(str::to_string),
                    allow_deleted_item: true,
                    reverse_at_unit_cost: Some(unit_cost.clone()),
                    ts_utc: Some(reverse_ts),
                    lot_allocation: None,
                },
            )
            .map_err(stock_error)?;
            stock_lots::reverse_movement_lots(&transaction, &original_id, &reversing.id)
                .map_err(|error| stock_error(InvError::from_stock_lot(error)))?;
        }
        commerce::reverse_system_entries_in_tx(
            &transaction,
            now,
            actor,
            "sales_credit_note",
            credit_note_id,
            "sales_credit_note_void",
            &format!(
                "Void credit note {}",
                before
                    .document_number
                    .clone()
                    .unwrap_or_else(|| credit_note_id.to_string())
            ),
        )?;
        guarded_update(
            &transaction,
            "UPDATE sales_credit_notes SET status = 'void', voided_at_utc = ?, updated_at = ? \
             WHERE id = ? AND status = 'posted'",
            &[
                rusqlite::types::Value::Integer(now),
                rusqlite::types::Value::Integer(now),
                rusqlite::types::Value::Text(credit_note_id.to_string()),
            ],
            "sales_credit_note",
            credit_note_id,
        )?;
        if let Some(invoice_id) = &before.invoice_id {
            super::invoicing::sync_invoice_paid_status(&transaction, invoice_id, now)?;
        }
    }
    transaction.commit()?;

    let after = read_row(conn, credit_note_id)?
        .ok_or_else(|| Failure::plain(format!("credit_note_not_found: {credit_note_id}")))?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "sales_credit_note",
            entity_id: credit_note_id,
            action: "update",
            before: Some(note_shape(&before)),
            after: Some(note_shape(&after)),
        },
    )?;
    Ok(note_shape(&after))
}

pub(crate) fn list_credit_notes(conn: &Connection, payload: &Value) -> SalesResult<Vec<Value>> {
    let mut where_parts = vec!["d.deleted_at IS NULL".to_string()];
    let mut params: Vec<rusqlite::types::Value> = Vec::new();
    if let Some(customer_id) = opt_str(payload, "customerId") {
        where_parts.push("d.customer_id = ?".to_string());
        params.push(rusqlite::types::Value::Text(customer_id.to_string()));
    }
    if let Some(invoice_id) = opt_str(payload, "invoiceId") {
        where_parts.push("d.invoice_id = ?".to_string());
        params.push(rusqlite::types::Value::Text(invoice_id.to_string()));
    }
    if let Some(status) = payload.get("status").and_then(Value::as_array) {
        if !status.is_empty() {
            let placeholders = vec!["?"; status.len()].join(", ");
            where_parts.push(format!("d.status IN ({placeholders})"));
            for item in status {
                if let Some(text) = item.as_str() {
                    params.push(rusqlite::types::Value::Text(text.to_string()));
                }
            }
        }
    }
    params.push(rusqlite::types::Value::Integer(
        opt_i64(payload, "limit").unwrap_or(UNLIMITED_ROWS),
    ));
    params.push(rusqlite::types::Value::Integer(
        opt_i64(payload, "offset").unwrap_or(0),
    ));
    let mut statement = conn.prepare(&format!(
        "SELECT {SELECT} FROM {FROM} WHERE {} ORDER BY d.created_at DESC LIMIT ? OFFSET ?",
        where_parts.join(" AND ")
    ))?;
    let rows = statement
        .query_map(rusqlite::params_from_iter(params.iter()), read_row_inner)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows.iter().map(note_shape).collect())
}

pub(crate) fn get_credit_note_response(conn: &Connection, payload: &Value) -> SalesResult<Value> {
    let id = req_str(payload, "id")?;
    match read_row(conn, id)? {
        None => Ok(json!({
            "ok": false,
            "code": "SALES_NOT_FOUND",
            "message": format!("credit_note_not_found: {id}"),
        })),
        Some(row) => Ok(json!({
            "ok": true,
            "creditNote": note_shape(&row),
            "lines": Value::Array(read_lines(conn, id)?.iter().map(line_shape).collect()),
        })),
    }
}

pub(crate) fn get_returnable_lines(conn: &Connection, payload: &Value) -> SalesResult<Value> {
    let invoice_id = req_str(payload, "invoiceId")?;
    let rows = returnable_rows(conn, invoice_id)?;
    Ok(json!({ "ok": true, "lines": rows }))
}
