//! Purchase debit notes (`purchasing:*DebitNote*`, `getReturnableLines`).
//!
//! A port of `src/main/purchasing/debit-notes.ts`: bill-based notes copy the
//! bill line cost / tax and respect the remaining returnable quantity;
//! standalone notes take free lines. Posting restocks out at the original
//! receipt cost and books Dr AP / Cr Inventory + PPN + expense / +/- COGS in
//! the same transaction as the status flip.

use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Value};

use super::{
    audit_row, core_message, dec, expense_account_for_item, guarded, insert_journal,
    is_service_item, journal_input, money_string, mul20, plus20, precheck_journal, sqlite_message,
    stock_error, sub20, to_base_text, with_prices_include_tax, GlLine, StockMoveInput,
};
use crate::accounting;
use crate::commerce::{self, GlSide};
use crate::inventory;
use crate::jsfmt;
use crate::masters;
use crate::party_summary;
use crate::region;
use crate::sequences;
use crate::stock_lots::{self, Direction};
use crate::taxes;

const SELECT: &str = "d.id, d.document_number, d.supplier_id, p.name AS supplier_name, d.bill_id, \
     b.document_number AS bill_document_number, d.currency_code, d.fx_rate_locked, d.subtotal, \
     d.tax_amount, d.total, d.total_base, d.status, d.reason, d.issued_at_utc, d.posted_at_utc, \
     d.voided_at_utc, d.deleted_at, d.created_at, d.updated_at, d.prices_include_tax";
const FROM: &str = "purchase_debit_notes d \
     LEFT JOIN suppliers p ON p.id = d.supplier_id \
     LEFT JOIN vendor_bills b ON b.id = d.bill_id";
const LINE_COLUMNS: &str = "id, debit_note_id, item_id, description, qty, unit_cost, tax_rate, \
     tax_code_id, line_subtotal, line_tax, restock";

struct NoteRow {
    id: String,
    document_number: Option<String>,
    supplier_id: String,
    supplier_name: Option<String>,
    bill_id: Option<String>,
    bill_document_number: Option<String>,
    currency_code: String,
    fx_rate_locked: String,
    subtotal: String,
    tax_amount: String,
    total: String,
    total_base: Option<String>,
    status: String,
    reason: Option<String>,
    issued_at_utc: Option<i64>,
    posted_at_utc: Option<i64>,
    voided_at_utc: Option<i64>,
    deleted_at: Option<i64>,
    created_at: i64,
    updated_at: i64,
    prices_include_tax: i64,
}

struct NoteLineRow {
    id: String,
    debit_note_id: String,
    item_id: Option<String>,
    description: String,
    qty: String,
    unit_cost: String,
    tax_rate: String,
    tax_code_id: Option<String>,
    line_subtotal: String,
    line_tax: String,
    restock: i64,
}

fn note_from_row(row: &rusqlite::Row) -> rusqlite::Result<NoteRow> {
    Ok(NoteRow {
        id: row.get(0)?,
        document_number: row.get(1)?,
        supplier_id: row.get(2)?,
        supplier_name: row.get(3)?,
        bill_id: row.get(4)?,
        bill_document_number: row.get(5)?,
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
        deleted_at: row.get(17)?,
        created_at: row.get(18)?,
        updated_at: row.get(19)?,
        prices_include_tax: row.get(20)?,
    })
}

fn line_from_row(row: &rusqlite::Row) -> rusqlite::Result<NoteLineRow> {
    Ok(NoteLineRow {
        id: row.get(0)?,
        debit_note_id: row.get(1)?,
        item_id: row.get(2)?,
        description: row.get(3)?,
        qty: row.get(4)?,
        unit_cost: row.get(5)?,
        tax_rate: row.get(6)?,
        tax_code_id: row.get(7)?,
        line_subtotal: row.get(8)?,
        line_tax: row.get(9)?,
        restock: row.get(10)?,
    })
}

fn read_row(conn: &Connection, id: &str) -> Result<Option<NoteRow>, String> {
    conn.query_row(
        &format!("SELECT {SELECT} FROM {FROM} WHERE d.id = ?"),
        params![id],
        note_from_row,
    )
    .optional()
    .map_err(|error| sqlite_message(&error))
}

fn read_lines(conn: &Connection, id: &str) -> Result<Vec<NoteLineRow>, String> {
    let mut statement = conn
        .prepare(&format!(
            "SELECT {LINE_COLUMNS} FROM purchase_debit_note_lines \
             WHERE debit_note_id = ? ORDER BY rowid ASC"
        ))
        .map_err(|error| sqlite_message(&error))?;
    let rows = statement
        .query_map(params![id], line_from_row)
        .map_err(|error| sqlite_message(&error))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|error| sqlite_message(&error))
}

fn note_shape(row: &NoteRow) -> Value {
    with_prices_include_tax(
        json!({
            "id": row.id,
            "documentNumber": row.document_number,
            "supplierId": row.supplier_id,
            "supplierName": row.supplier_name,
            "billId": row.bill_id,
            "billDocumentNumber": row.bill_document_number,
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

fn line_shape(row: &NoteLineRow) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("id".to_string(), Value::String(row.id.clone()));
    map.insert(
        "debitNoteId".to_string(),
        Value::String(row.debit_note_id.clone()),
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
    map.insert("unitCost".to_string(), Value::String(row.unit_cost.clone()));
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

fn lines_json(conn: &Connection, id: &str) -> Result<Value, String> {
    Ok(Value::Array(
        read_lines(conn, id)?.iter().map(line_shape).collect(),
    ))
}

fn returned_qty_by_item(
    conn: &Connection,
    bill_id: &str,
    exclude: Option<&str>,
) -> Result<Vec<(String, Decimal)>, String> {
    let mut statement = conn
        .prepare(
            "SELECT l.item_id, l.qty FROM purchase_debit_note_lines l \
             JOIN purchase_debit_notes n ON n.id = l.debit_note_id \
             WHERE n.bill_id = ? AND n.deleted_at IS NULL AND n.status IN ('draft', 'posted') \
             AND n.id <> ? AND l.item_id IS NOT NULL",
        )
        .map_err(|error| sqlite_message(&error))?;
    let rows = statement
        .query_map(params![bill_id, exclude.unwrap_or("")], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|error| sqlite_message(&error))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| sqlite_message(&error))?;
    let mut out: Vec<(String, Decimal)> = Vec::new();
    for (item_id, qty) in rows {
        let quantity = dec(&qty)?;
        match out.iter_mut().find(|(id, _)| *id == item_id) {
            Some((_, total)) => *total = plus20(*total, quantity),
            None => out.push((item_id, quantity)),
        }
    }
    Ok(out)
}

pub(super) struct ReturnableLine {
    item_id: String,
    item_name: Option<String>,
    unit_cost: String,
    tax_rate: String,
    tax_code_id: Option<String>,
    billed_qty: Decimal,
    returned_qty: Decimal,
    returnable_qty: Decimal,
}

struct ReturnableGroup {
    item_id: String,
    item_name: Option<String>,
    unit_cost: String,
    tax_rate: String,
    tax_code_id: Option<String>,
    billed_qty: Decimal,
}

fn returnable_lines(
    conn: &Connection,
    bill_id: &str,
    exclude: Option<&str>,
) -> Result<Vec<ReturnableLine>, String> {
    super::read_bill(conn, bill_id)?
        .filter(|row| row.deleted_at.is_none())
        .ok_or_else(|| format!("vendor_bill_not_found: {bill_id}"))?;
    let mut statement = conn
        .prepare(
            "SELECT l.item_id, it.name AS item_name, l.qty, l.unit_cost, l.tax_rate, l.tax_code_id \
             FROM vendor_bill_lines l LEFT JOIN items it ON it.id = l.item_id \
             WHERE l.vendor_bill_id = ? ORDER BY l.rowid ASC",
        )
        .map_err(|error| sqlite_message(&error))?;
    let rows = statement
        .query_map(params![bill_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
            ))
        })
        .map_err(|error| sqlite_message(&error))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| sqlite_message(&error))?;
    let returned = returned_qty_by_item(conn, bill_id, exclude)?;
    let mut groups: Vec<ReturnableGroup> = Vec::new();
    for (item_id, item_name, qty, unit_cost, tax_rate, tax_code_id) in rows {
        let quantity = dec(&qty)?;
        match groups.iter_mut().find(|group| group.item_id == item_id) {
            Some(group) => group.billed_qty = plus20(group.billed_qty, quantity),
            None => groups.push(ReturnableGroup {
                item_id,
                item_name,
                unit_cost,
                tax_rate,
                tax_code_id,
                billed_qty: quantity,
            }),
        }
    }
    Ok(groups
        .into_iter()
        .map(|group| {
            let returned_qty = returned
                .iter()
                .find(|(id, _)| *id == group.item_id)
                .map(|(_, qty)| *qty)
                .unwrap_or_else(|| Decimal::ZERO);
            let remaining = sub20(group.billed_qty, returned_qty);
            let returnable_qty = if remaining.is_sign_negative() {
                Decimal::ZERO
            } else {
                remaining
            };
            ReturnableLine {
                item_id: group.item_id,
                item_name: group.item_name,
                unit_cost: group.unit_cost,
                tax_rate: group.tax_rate,
                tax_code_id: group.tax_code_id,
                billed_qty: group.billed_qty,
                returned_qty,
                returnable_qty,
            }
        })
        .collect())
}

fn returnable_json(conn: &Connection, bill_id: &str) -> Result<Value, String> {
    let lines = returnable_lines(conn, bill_id, None)?;
    Ok(Value::Array(
        lines
            .iter()
            .map(|line| {
                let mut map = serde_json::Map::new();
                map.insert("itemId".to_string(), Value::String(line.item_id.clone()));
                map.insert(
                    "itemName".to_string(),
                    line.item_name
                        .clone()
                        .map(Value::String)
                        .unwrap_or(Value::Null),
                );
                map.insert(
                    "unitCost".to_string(),
                    Value::String(line.unit_cost.clone()),
                );
                map.insert("taxRate".to_string(), Value::String(line.tax_rate.clone()));
                if let Some(code_id) = &line.tax_code_id {
                    map.insert("taxCodeId".to_string(), Value::String(code_id.clone()));
                }
                map.insert(
                    "billedQty".to_string(),
                    Value::String(money_string(&line.billed_qty)),
                );
                map.insert(
                    "returnedQty".to_string(),
                    Value::String(money_string(&line.returned_qty)),
                );
                map.insert(
                    "returnableQty".to_string(),
                    Value::String(money_string(&line.returnable_qty)),
                );
                Value::Object(map)
            })
            .collect(),
    ))
}

struct InputLine {
    item_id: Option<String>,
    description: Option<String>,
    qty: String,
    unit_cost: Option<String>,
    tax_rate: Option<String>,
    tax_code_id: Option<String>,
    restock: Option<bool>,
}

struct ResolvedLine {
    item_id: Option<String>,
    description: String,
    qty: String,
    unit_cost: String,
    tax_rate: String,
    tax_code_id: Option<String>,
    tax_key: Option<String>,
    restock: bool,
}

fn resolve_bill_lines(
    conn: &Connection,
    bill_id: &str,
    lines: &[InputLine],
    exclude: Option<&str>,
) -> Result<Vec<ResolvedLine>, String> {
    let returnable = returnable_lines(conn, bill_id, exclude)?;
    let mut requested: Vec<(String, Decimal)> = Vec::new();
    let mut out = Vec::new();
    for line in lines {
        let Some(item_id) = line.item_id.clone() else {
            return Err("debit_note_line_item_required: bill-based lines need itemId".to_string());
        };
        let source = returnable
            .iter()
            .find(|candidate| candidate.item_id == item_id)
            .ok_or_else(|| format!("debit_note_item_not_on_bill: {item_id}"))?;
        let qty = dec(&line.qty)?;
        if qty <= Decimal::ZERO {
            return Err(format!("invalid_qty: {}", line.qty));
        }
        let total = match requested.iter_mut().find(|(id, _)| *id == item_id) {
            Some((_, total)) => {
                *total = plus20(*total, qty);
                *total
            }
            None => {
                requested.push((item_id.clone(), qty));
                qty
            }
        };
        if total > source.returnable_qty {
            return Err(format!(
                "debit_note_qty_exceeds_returnable: item {item_id} requested {} > returnable {}",
                money_string(&total),
                money_string(&source.returnable_qty)
            ));
        }
        out.push(ResolvedLine {
            item_id: Some(item_id),
            description: line
                .description
                .clone()
                .or_else(|| source.item_name.clone())
                .unwrap_or_default(),
            qty: money_string(&qty),
            unit_cost: source.unit_cost.clone(),
            tax_rate: source.tax_rate.clone(),
            tax_code_id: line
                .tax_code_id
                .clone()
                .or_else(|| source.tax_code_id.clone()),
            tax_key: None,
            restock: line.restock.unwrap_or(true),
        });
    }
    Ok(out)
}

fn resolve_standalone_lines(
    conn: &Connection,
    lines: &[InputLine],
) -> Result<Vec<ResolvedLine>, String> {
    let mut out = Vec::new();
    for line in lines {
        let Some(unit_cost) = line.unit_cost.clone() else {
            return Err("debit_note_unit_cost_required".to_string());
        };
        if let Some(item_id) = line.item_id.as_deref() {
            super::require_sellable_item(conn, item_id)?;
        }
        let restock = line.restock.unwrap_or(line.item_id.is_some());
        if restock && line.item_id.is_none() {
            return Err("debit_note_restock_needs_item".to_string());
        }
        out.push(ResolvedLine {
            item_id: line.item_id.clone(),
            description: line.description.clone().unwrap_or_default(),
            qty: line.qty.clone(),
            unit_cost,
            tax_rate: line.tax_rate.clone().unwrap_or_else(|| "0".to_string()),
            tax_code_id: line.tax_code_id.clone(),
            tax_key: None,
            restock,
        });
    }
    Ok(out)
}

fn input_line(value: &Value) -> InputLine {
    InputLine {
        item_id: value
            .get("itemId")
            .and_then(Value::as_str)
            .map(str::to_string),
        description: value
            .get("description")
            .and_then(Value::as_str)
            .map(str::to_string),
        qty: value
            .get("qty")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        unit_cost: value
            .get("unitCost")
            .and_then(Value::as_str)
            .map(str::to_string),
        tax_rate: value
            .get("taxRate")
            .and_then(Value::as_str)
            .map(str::to_string),
        tax_code_id: value
            .get("taxCodeId")
            .and_then(Value::as_str)
            .map(str::to_string),
        restock: value.get("restock").and_then(Value::as_bool),
    }
}

fn resolve_doc_tax_codes(conn: &Connection, lines: &mut [ResolvedLine]) -> Result<(), String> {
    for line in lines.iter_mut() {
        let resolved = taxes::resolve_line_tax_code(
            conn,
            line.tax_code_id.as_deref(),
            Some(line.tax_rate.as_str()),
            "purchase",
        )
        .map_err(|error| core_message(&error))?;
        line.tax_code_id = resolved.tax_code_id;
        line.tax_key = resolved.tax_key;
        line.tax_rate = resolved.tax_rate;
    }
    Ok(())
}

fn doc_totals(
    conn: &Connection,
    currency: &str,
    lines: &[ResolvedLine],
    prices_include_tax: bool,
) -> Result<commerce::DocumentTotals, String> {
    let taxable: Vec<commerce::TaxableLine> = lines
        .iter()
        .map(|line| commerce::TaxableLine {
            qty: line.qty.clone(),
            unit_price: line.unit_cost.clone(),
            tax_rate: Some(line.tax_rate.clone()),
            tax_key: line.tax_key.clone(),
        })
        .collect();
    let base_currency = region::base_currency(conn);
    let mut options = commerce::tax_options(&base_currency, region::tax_rounding(conn));
    options.prices_include_tax = prices_include_tax;
    commerce::compute_document_totals_with(currency, &taxable, &options)
        .map_err(|error| core_message(&error))
}

pub(super) fn create(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, String> {
    let input_lines: Vec<InputLine> = payload
        .get("lines")
        .and_then(Value::as_array)
        .map(|items| items.iter().map(input_line).collect())
        .unwrap_or_default();
    if input_lines.is_empty() {
        return Err("debit_note_has_no_lines".to_string());
    }
    let id = nanoid::nanoid!();
    let bill_id = payload
        .get("billId")
        .and_then(Value::as_str)
        .map(str::to_string);

    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    let (supplier_id, currency_code, rate, mut resolved, bill_flag): (
        String,
        String,
        String,
        Vec<ResolvedLine>,
        Option<bool>,
    ) = if let Some(bill_id) = &bill_id {
        let bill = super::read_bill(&transaction, bill_id)?
            .filter(|row| row.deleted_at.is_none())
            .ok_or_else(|| format!("vendor_bill_not_found: {bill_id}"))?;
        if bill.status != "posted" && bill.status != "paid" {
            return Err(format!(
                "vendor_bill_not_posted: cannot return against a {} bill",
                bill.status
            ));
        }
        if let Some(input_supplier) = payload.get("supplierId").and_then(Value::as_str) {
            if input_supplier != bill.supplier_id {
                return Err(
                    "debit_note_supplier_mismatch: supplier differs from the bill".to_string(),
                );
            }
        }
        let resolved = resolve_bill_lines(&transaction, bill_id, &input_lines, None)?;
        (
            bill.supplier_id.clone(),
            bill.currency_code.clone(),
            bill.fx_rate_locked.clone(),
            resolved,
            Some(bill.prices_include_tax == 1),
        )
    } else {
        let Some(supplier_id) = payload
            .get("supplierId")
            .and_then(Value::as_str)
            .map(str::to_string)
        else {
            return Err("debit_note_supplier_required".to_string());
        };
        let (_, default_currency) = masters::require_active_supplier(&transaction, &supplier_id)
            .map_err(|error| core_message(&error))?;
        let currency_code = payload
            .get("currencyCode")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or(default_currency);
        let provided = payload.get("fxRateLocked").and_then(Value::as_str);
        let rate = super::resolve_locked_rate(&transaction, &currency_code, provided, now)?;
        let resolved = resolve_standalone_lines(&transaction, &input_lines)?;
        (supplier_id, currency_code, rate, resolved, None)
    };
    resolve_doc_tax_codes(&transaction, &mut resolved)?;
    // A return takes its prices from the bill, so it reads them the same way.
    let prices_include_tax = bill_flag.unwrap_or_else(|| {
        payload
            .get("pricesIncludeTax")
            .and_then(Value::as_bool)
            .unwrap_or(false)
    });
    let totals = doc_totals(&transaction, &currency_code, &resolved, prices_include_tax)?;
    let document_number = sequences::allocate(&transaction, now, actor, "purchase_debit_note")
        .map_err(|error| core_message(&error))?;
    let issued_at = payload
        .get("issuedAtUtc")
        .and_then(Value::as_i64)
        .unwrap_or(now);
    transaction
        .execute(
            "INSERT INTO purchase_debit_notes
             (id, document_number, supplier_id, bill_id, currency_code, fx_rate_locked, subtotal, tax_amount, prices_include_tax, total, status, reason, issued_at_utc, created_by_user_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)",
            params![
                id,
                document_number,
                supplier_id,
                bill_id,
                currency_code,
                if currency_code == crate::region::base_currency(&transaction) {
                    "1".to_string()
                } else {
                    rate.clone()
                },
                money_string(&totals.subtotal),
                money_string(&totals.tax_amount),
                if prices_include_tax { 1 } else { 0 },
                money_string(&totals.total),
                payload.get("reason").and_then(Value::as_str),
                issued_at,
                actor,
                now,
                now
            ],
        )
        .map_err(|error| sqlite_message(&error))?;
    for (index, line) in resolved.iter().enumerate() {
        let computed = totals.lines.get(index);
        transaction
            .execute(
                "INSERT INTO purchase_debit_note_lines
                 (id, debit_note_id, item_id, description, qty, unit_cost, tax_rate, tax_code_id, line_subtotal, line_tax, restock)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    nanoid::nanoid!(),
                    id,
                    line.item_id,
                    line.description,
                    computed.map(|line| money_string(&line.qty)).unwrap_or_default(),
                    computed
                        .map(|line| money_string(&line.unit_price))
                        .unwrap_or_default(),
                    computed
                        .map(|line| jsfmt::decimal_to_string(&line.tax_rate))
                        .unwrap_or_default(),
                    line.tax_code_id,
                    computed
                        .map(|line| money_string(&line.subtotal))
                        .unwrap_or_default(),
                    computed.map(|line| money_string(&line.tax)).unwrap_or_default(),
                    if line.restock { 1 } else { 0 }
                ],
            )
            .map_err(|error| sqlite_message(&error))?;
    }
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;

    let row = read_row(conn, &id)?.ok_or_else(|| format!("debit_note_not_found: {id}"))?;
    let shape = note_shape(&row);
    let after = match shape.clone() {
        Value::Object(mut map) => {
            map.insert("lines".to_string(), lines_json(conn, &id)?);
            Value::Object(map)
        }
        other => other,
    };
    audit_row(
        conn,
        now,
        actor,
        "purchase_debit_note",
        &id,
        "create",
        None,
        Some(after),
    )?;
    Ok(shape)
}

fn bill_receipt(
    conn: &Connection,
    bill_id: &str,
    item_id: &str,
) -> Result<Option<(String, String)>, String> {
    let mut statement = conn
        .prepare(
            "SELECT warehouse_id, qty_in, unit_cost FROM stock_movements \
             WHERE item_id = ? \
               AND ((ref_type = 'vendor_bill' AND ref_id = ?) \
                 OR (ref_type = 'goods_receipt' \
                     AND ref_id = (SELECT goods_receipt_id FROM vendor_bills WHERE id = ?))) \
             ORDER BY rowid ASC",
        )
        .map_err(|error| sqlite_message(&error))?;
    let rows = statement
        .query_map(params![item_id, bill_id, bill_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|error| sqlite_message(&error))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| sqlite_message(&error))?;
    let mut qty = Decimal::ZERO;
    let mut value = Decimal::ZERO;
    for (_, qty_in, unit_cost) in &rows {
        let quantity = dec(qty_in)?;
        qty = plus20(qty, quantity);
        value = plus20(value, mul20(quantity, dec(unit_cost)?));
    }
    if qty > Decimal::ZERO {
        if let Some((warehouse, _, _)) = rows.first() {
            let cost = value
                .checked_div(qty)
                .ok_or_else(|| "[DecimalError] overflow".to_string())?;
            return Ok(Some((
                money_string(
                    &cost.round_dp_with_strategy(4, RoundingStrategy::MidpointAwayFromZero),
                ),
                warehouse.clone(),
            )));
        }
    }
    Ok(None)
}

fn current_avg_cost(
    conn: &Connection,
    item_id: &str,
    warehouse_id: &str,
) -> Result<Decimal, String> {
    let avg: Option<String> = conn
        .query_row(
            "SELECT avg_cost FROM stock_levels WHERE item_id = ? AND warehouse_id = ?",
            params![item_id, warehouse_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| sqlite_message(&error))?;
    match avg {
        Some(text) => dec(&text),
        None => Ok(Decimal::ZERO),
    }
}

pub(super) fn post(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    debit_note_id: &str,
) -> Result<Value, String> {
    let before = read_row(conn, debit_note_id)?
        .filter(|row| row.deleted_at.is_none())
        .ok_or_else(|| format!("debit_note_not_found: {debit_note_id}"))?;
    if before.status != "draft" {
        return Err(format!(
            "invalid_status_transition: {} → posted",
            before.status
        ));
    }
    let lines = read_lines(conn, debit_note_id)?;
    let doc_ts = before.issued_at_utc.unwrap_or(now);
    accounting::assert_period_open(conn, doc_ts).map_err(|error| error.to_string())?;
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    let rate = before.fx_rate_locked.clone();
    let tax_base = to_base_text(&before.tax_amount, &rate)?;
    let mut subtotal_base = to_base_text(&before.subtotal, &rate)?;
    if let Some(bill_id) = &before.bill_id {
        let bill = super::read_bill(&transaction, bill_id)?
            .filter(|row| row.deleted_at.is_none())
            .ok_or_else(|| format!("vendor_bill_not_found: {bill_id}"))?;
        if bill.status != "posted" && bill.status != "paid" {
            return Err("vendor_bill_not_posted: debit note source bill is not open".to_string());
        }
        let check_lines: Vec<InputLine> = lines
            .iter()
            .map(|line| InputLine {
                item_id: line.item_id.clone(),
                description: None,
                qty: line.qty.clone(),
                unit_cost: None,
                tax_rate: None,
                tax_code_id: None,
                restock: None,
            })
            .collect();
        resolve_bill_lines(&transaction, bill_id, &check_lines, Some(debit_note_id))?;
        let settlement =
            party_summary::bill_settlement(&transaction, bill_id, &bill.fx_rate_locked, None)
                .map_err(|error| error.to_string())?;
        let doc_open = sub20(
            sub20(dec(&bill.total)?, settlement.paid),
            settlement.debited,
        );
        if dec(&before.total)? == doc_open {
            let base_open = sub20(
                sub20(
                    party_summary::bill_ap_base(
                        &transaction,
                        bill_id,
                        &bill.total,
                        &bill.tax_amount,
                        &bill.fx_rate_locked,
                    )
                    .map_err(|error| error.to_string())?,
                    settlement.paid_base,
                ),
                settlement.debited_base,
            );
            if base_open - tax_base > Decimal::ZERO {
                subtotal_base = base_open - tax_base;
            }
        }
    }

    let mut inventory_base = Decimal::ZERO;
    let mut expense_credits: Vec<(String, Decimal)> = Vec::new();
    for line in &lines {
        if let Some(item_id) = line.item_id.as_deref() {
            if is_service_item(&transaction, item_id)? {
                let account_id = expense_account_for_item(&transaction, now, item_id)?;
                let base = to_base_text(&line.line_subtotal, &rate)?;
                match expense_credits
                    .iter_mut()
                    .find(|(account, _)| *account == account_id)
                {
                    Some((_, total)) => *total = plus20(*total, base),
                    None => expense_credits.push((account_id, base)),
                }
            }
        }
    }
    let warehouse =
        commerce::default_warehouse_id(&transaction, now).map_err(|error| core_message(&error))?;
    let mut stock_plan: Vec<StockMoveInput> = Vec::new();
    for line in &lines {
        if line.restock != 1 {
            continue;
        }
        let Some(item_id) = line.item_id.clone() else {
            continue;
        };
        if is_service_item(&transaction, &item_id)? {
            continue;
        }
        let receipt = match &before.bill_id {
            Some(bill_id) => bill_receipt(&transaction, bill_id, &item_id)?,
            None => None,
        };
        let cost = receipt.as_ref().map(|(cost, _)| cost.clone());
        let warehouse_id = receipt
            .as_ref()
            .map(|(_, warehouse)| warehouse.clone())
            .unwrap_or_else(|| warehouse.clone());
        let unit_cost = match &cost {
            Some(cost) => dec(cost)?,
            None => current_avg_cost(&transaction, &item_id, &warehouse_id)?,
        };
        let raw = stock_lots::document_lots_for_line(
            &transaction,
            "purchase_debit_note",
            debit_note_id,
            &line.id,
        )
        .map_err(|error| error.message())?;
        let allocation = stock_lots::resolve_line_lots(
            &transaction,
            &item_id,
            &warehouse_id,
            &line.qty,
            Direction::Out,
            true,
            Some(&raw),
        )
        .map_err(|error| error.message())?;
        inventory_base = plus20(inventory_base, mul20(dec(&line.qty)?, unit_cost));
        stock_plan.push(StockMoveInput {
            item_id,
            warehouse_id,
            qty: line.qty.clone(),
            unit_cost: None,
            ref_type: Some("purchase_debit_note".to_string()),
            ref_id: Some(debit_note_id.to_string()),
            created_by_user_id: actor.map(str::to_string),
            allow_deleted_item: true,
            reverse_at_unit_cost: cost,
            ts_utc: Some(doc_ts),
            lot_allocation: allocation,
        });
    }
    let inventory_base =
        inventory_base.round_dp_with_strategy(4, RoundingStrategy::MidpointAwayFromZero);
    let ap_base = plus20(subtotal_base, tax_base);
    let expense_base = expense_credits
        .iter()
        .fold(Decimal::ZERO, |sum, (_, base)| plus20(sum, *base));
    let cogs_adj = sub20(sub20(subtotal_base, inventory_base), expense_base);

    let ap_account = accounting::require_system_account_in_tx(&transaction, now, "2100")
        .map_err(|e| e.to_string())?;
    let inventory_account = accounting::require_system_account_in_tx(&transaction, now, "1300")
        .map_err(|e| e.to_string())?;
    let cogs_account = if cogs_adj.is_zero() {
        None
    } else {
        Some(
            accounting::require_system_account_in_tx(&transaction, now, "5100")
                .map_err(|e| e.to_string())?,
        )
    };
    let tax_credit_lines: Vec<GlLine> = if lines.iter().any(|line| line.tax_code_id.is_some()) {
        let mut per_account: Vec<(String, Decimal)> = Vec::new();
        for line in &lines {
            let account = match &line.tax_code_id {
                Some(code_id) => taxes::input_account_code(&transaction, code_id)
                    .map_err(|error| core_message(&error))?
                    .unwrap_or_else(|| "1400".to_string()),
                None => "1400".to_string(),
            };
            let amount = dec(&line.line_tax)?;
            match per_account.iter_mut().find(|(code, _)| *code == account) {
                Some((_, total)) => *total = plus20(*total, amount),
                None => per_account.push((account, amount)),
            }
        }
        per_account.sort_by(|a, b| a.0.cmp(&b.0));
        let mut out = Vec::new();
        for (account, amount) in per_account {
            let base = to_base_text(&money_string(&amount), &rate)?;
            out.push(GlLine {
                account_id: accounting::require_system_account_in_tx(&transaction, now, &account)
                    .map_err(|e| e.to_string())?,
                side: GlSide::Credit,
                base,
                original: Some(amount),
            });
        }
        out
    } else {
        vec![GlLine {
            account_id: accounting::require_system_account_in_tx(&transaction, now, "1400")
                .map_err(|e| e.to_string())?,
            side: GlSide::Credit,
            base: tax_base,
            original: Some(dec(&before.tax_amount)?),
        }]
    };
    let mut gl = vec![
        GlLine {
            account_id: ap_account,
            side: GlSide::Debit,
            base: ap_base,
            original: Some(dec(&before.total)?),
        },
        GlLine {
            account_id: inventory_account,
            side: GlSide::Credit,
            base: inventory_base,
            original: None,
        },
    ];
    gl.extend(tax_credit_lines);
    for (account_id, base) in &expense_credits {
        gl.push(GlLine {
            account_id: account_id.clone(),
            side: GlSide::Credit,
            base: *base,
            original: None,
        });
    }
    if let Some(account_id) = cogs_account {
        gl.push(GlLine {
            account_id,
            side: if cogs_adj > Decimal::ZERO {
                GlSide::Credit
            } else {
                GlSide::Debit
            },
            base: cogs_adj.abs(),
            original: None,
        });
    }
    let should_post = ap_base > Decimal::ZERO || inventory_base > Decimal::ZERO;
    let journal = journal_input(
        &transaction,
        doc_ts,
        format!(
            "Debit note {}",
            before
                .document_number
                .clone()
                .unwrap_or_else(|| debit_note_id.to_string())
        ),
        "purchase_debit_note",
        debit_note_id,
        actor.map(str::to_string),
        &before.currency_code,
        &rate,
        gl,
    );
    if should_post {
        precheck_journal(&transaction, &journal.lines)?;
    }

    for input in &stock_plan {
        inventory::issue_stock_in_tx(&transaction, now, actor, input).map_err(stock_error)?;
    }
    if should_post {
        insert_journal(&transaction, now, actor, &journal)?;
    }
    guarded(
        &transaction,
        "UPDATE purchase_debit_notes SET status = 'posted', posted_at_utc = ?, total_base = ?, \
         updated_at = ? WHERE id = ? AND status = 'draft'",
        vec![
            SqlValue::Integer(now),
            SqlValue::Text(money_string(&ap_base)),
            SqlValue::Integer(now),
            SqlValue::Text(debit_note_id.to_string()),
        ],
        "purchase_debit_note",
        debit_note_id,
    )?;
    if let Some(bill_id) = &before.bill_id {
        super::sync_bill_paid_status(&transaction, bill_id, now)?;
    }
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;

    let after = read_row(conn, debit_note_id)?
        .ok_or_else(|| format!("debit_note_not_found: {debit_note_id}"))?;
    let after_shape = note_shape(&after);
    audit_row(
        conn,
        now,
        actor,
        "purchase_debit_note",
        debit_note_id,
        "update",
        Some(note_shape(&before)),
        Some(after_shape.clone()),
    )?;
    Ok(after_shape)
}

pub(super) fn void(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    debit_note_id: &str,
) -> Result<Value, String> {
    let before = read_row(conn, debit_note_id)?
        .filter(|row| row.deleted_at.is_none())
        .ok_or_else(|| format!("debit_note_not_found: {debit_note_id}"))?;
    if before.status == "void" {
        return Ok(note_shape(&before));
    }
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    if before.status == "draft" {
        guarded(
            &transaction,
            "UPDATE purchase_debit_notes SET status = 'void', voided_at_utc = ?, updated_at = ? \
             WHERE id = ? AND status = 'draft'",
            vec![
                SqlValue::Integer(now),
                SqlValue::Integer(now),
                SqlValue::Text(debit_note_id.to_string()),
            ],
            "purchase_debit_note",
            debit_note_id,
        )?;
        transaction
            .commit()
            .map_err(|error| sqlite_message(&error))?;
        let after = read_row(conn, debit_note_id)?
            .ok_or_else(|| format!("debit_note_not_found: {debit_note_id}"))?;
        let after_shape = note_shape(&after);
        audit_row(
            conn,
            now,
            actor,
            "purchase_debit_note",
            debit_note_id,
            "update",
            Some(note_shape(&before)),
            Some(after_shape.clone()),
        )?;
        return Ok(after_shape);
    }
    drop(transaction);
    let reverse_ts = commerce::system_entry_ts_utc(conn, "purchase_debit_note", debit_note_id)
        .map_err(|error| core_message(&error))?
        .or(before.issued_at_utc)
        .unwrap_or(now);
    accounting::assert_period_open(conn, reverse_ts).map_err(|error| error.to_string())?;
    let mut statement = conn
        .prepare(
            "SELECT id, item_id, warehouse_id, qty_out, unit_cost FROM stock_movements \
             WHERE ref_type = 'purchase_debit_note' AND ref_id = ? ORDER BY rowid ASC",
        )
        .map_err(|error| sqlite_message(&error))?;
    let movements = statement
        .query_map(params![debit_note_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        })
        .map_err(|error| sqlite_message(&error))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| sqlite_message(&error))?;
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    for (original_id, item_id, warehouse_id, qty_out, unit_cost) in &movements {
        let reversing = inventory::receive_stock_in_tx(
            &transaction,
            now,
            actor,
            &StockMoveInput {
                item_id: item_id.clone(),
                warehouse_id: warehouse_id.clone(),
                qty: qty_out.clone(),
                unit_cost: Some(unit_cost.clone()),
                ref_type: Some("purchase_debit_note_void".to_string()),
                ref_id: Some(debit_note_id.to_string()),
                created_by_user_id: actor.map(str::to_string),
                allow_deleted_item: true,
                reverse_at_unit_cost: None,
                ts_utc: Some(reverse_ts),
                lot_allocation: None,
            },
        )
        .map_err(stock_error)?;
        stock_lots::reverse_movement_lots(&transaction, original_id, &reversing.id)
            .map_err(|error| error.message())?;
    }
    commerce::reverse_system_entries_in_tx(
        &transaction,
        now,
        actor,
        "purchase_debit_note",
        debit_note_id,
        "purchase_debit_note_void",
        &format!(
            "Void debit note {}",
            before
                .document_number
                .clone()
                .unwrap_or_else(|| debit_note_id.to_string())
        ),
    )
    .map_err(|error| error.to_string())?;
    guarded(
        &transaction,
        "UPDATE purchase_debit_notes SET status = 'void', voided_at_utc = ?, updated_at = ? \
         WHERE id = ? AND status = 'posted'",
        vec![
            SqlValue::Integer(now),
            SqlValue::Integer(now),
            SqlValue::Text(debit_note_id.to_string()),
        ],
        "purchase_debit_note",
        debit_note_id,
    )?;
    if let Some(bill_id) = &before.bill_id {
        super::sync_bill_paid_status(&transaction, bill_id, now)?;
    }
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;
    let after = read_row(conn, debit_note_id)?
        .ok_or_else(|| format!("debit_note_not_found: {debit_note_id}"))?;
    let after_shape = note_shape(&after);
    audit_row(
        conn,
        now,
        actor,
        "purchase_debit_note",
        debit_note_id,
        "update",
        Some(note_shape(&before)),
        Some(after_shape.clone()),
    )?;
    Ok(after_shape)
}

fn list(conn: &Connection, payload: &Value) -> Result<Value, String> {
    let mut where_clauses = vec!["d.deleted_at IS NULL".to_string()];
    let mut values: Vec<SqlValue> = Vec::new();
    if let Some(supplier) = payload.get("supplierId").and_then(Value::as_str) {
        where_clauses.push("d.supplier_id = ?".to_string());
        values.push(SqlValue::Text(supplier.to_string()));
    }
    if let Some(bill) = payload.get("billId").and_then(Value::as_str) {
        where_clauses.push("d.bill_id = ?".to_string());
        values.push(SqlValue::Text(bill.to_string()));
    }
    if let Some(status) = payload.get("status").and_then(Value::as_array) {
        if !status.is_empty() {
            let placeholders = vec!["?"; status.len()].join(", ");
            where_clauses.push(format!("d.status IN ({placeholders})"));
            for item in status {
                if let Some(text) = item.as_str() {
                    values.push(SqlValue::Text(text.to_string()));
                }
            }
        }
    }
    values.push(SqlValue::Integer(
        payload.get("limit").and_then(Value::as_i64).unwrap_or(-1),
    ));
    values.push(SqlValue::Integer(
        payload.get("offset").and_then(Value::as_i64).unwrap_or(0),
    ));
    let mut statement = conn
        .prepare(&format!(
            "SELECT {SELECT} FROM {FROM} WHERE {} ORDER BY d.created_at DESC LIMIT ? OFFSET ?",
            where_clauses.join(" AND ")
        ))
        .map_err(|error| sqlite_message(&error))?;
    let rows = statement
        .query_map(params_from_iter(values), note_from_row)
        .map_err(|error| sqlite_message(&error))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| sqlite_message(&error))?;
    Ok(Value::Array(rows.iter().map(note_shape).collect()))
}

pub(super) fn handle(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    channel: &str,
    payload: &Value,
) -> Result<Value, String> {
    match channel {
        "purchasing:createDebitNote" => create(conn, now, actor, payload)
            .map(|debit_note| json!({ "ok": true, "debitNote": debit_note })),
        "purchasing:postDebitNote" => post(
            conn,
            now,
            actor,
            payload
                .get("debitNoteId")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )
        .map(|debit_note| json!({ "ok": true, "debitNote": debit_note })),
        "purchasing:voidDebitNote" => void(
            conn,
            now,
            actor,
            payload
                .get("debitNoteId")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )
        .map(|debit_note| json!({ "ok": true, "debitNote": debit_note })),
        "purchasing:getDebitNote" => {
            let id = payload
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default();
            match read_row(conn, id)? {
                Some(row) if row.deleted_at.is_none() => Ok(json!({
                    "ok": true,
                    "debitNote": note_shape(&row),
                    "lines": lines_json(conn, id)?,
                })),
                _ => Err(format!("debit_note_not_found: {id}")),
            }
        }
        "purchasing:listDebitNotes" => {
            list(conn, payload).map(|debit_notes| json!({ "ok": true, "debitNotes": debit_notes }))
        }
        "purchasing:getReturnableLines" => returnable_json(
            conn,
            payload
                .get("billId")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )
        .map(|lines| json!({ "ok": true, "lines": lines })),
        _ => Err("unknown purchasing channel".to_string()),
    }
}
