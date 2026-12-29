//! Landed costs (D10): draft previews by qty/value/weight, posting into
//! inventory average cost and the GL, and the exact void reversal.

use std::collections::BTreeMap;

use rusqlite::{params, Connection, OptionalExtension};
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Value};

use crate::accounting::{self, LedgerError};
use crate::audit::{self, Entry};
use crate::commerce::{self, BaseGlLine, BaseJournalInput, GlSide};
use crate::dispatch::Core;
use crate::error::CoreError;
use crate::region;
use crate::{guard, jsfmt};

// ── Errors ──────────────────────────────────────────────────────────────

enum LcError {
    Code(&'static str, String),
    Ledger(LedgerError),
    Core(String),
}

impl LcError {
    fn code(code: &'static str, message: impl Into<String>) -> Self {
        LcError::Code(code, message.into())
    }

    fn message(&self) -> String {
        match self {
            LcError::Code(_, message) => message.clone(),
            LcError::Ledger(error) => error.to_string(),
            LcError::Core(message) => message.clone(),
        }
    }

    fn envelope(&self) -> Value {
        match self {
            LcError::Code(code, message) => {
                json!({ "ok": false, "code": code, "message": message })
            }
            LcError::Ledger(LedgerError::PeriodClosed { .. }) => json!({
                "ok": false,
                "code": "PERIOD_CLOSED",
                "message": self.message(),
            }),
            LcError::Ledger(LedgerError::NotFound(_) | LedgerError::Inactive(_)) => json!({
                "ok": false,
                "code": "ACCOUNT_INVALID",
                "message": self.message(),
            }),
            LcError::Ledger(other) => guard::internal_error(&other.to_string()),
            LcError::Core(message) => guard::internal_error(message),
        }
    }
}

impl From<rusqlite::Error> for LcError {
    fn from(error: rusqlite::Error) -> Self {
        LcError::Core(error.to_string())
    }
}

impl From<LedgerError> for LcError {
    fn from(error: LedgerError) -> Self {
        LcError::Ledger(error)
    }
}

impl From<CoreError> for LcError {
    fn from(error: CoreError) -> Self {
        LcError::Core(error.to_string())
    }
}

fn dec(raw: &str) -> Result<Decimal, LcError> {
    jsfmt::parse_decimal(raw).map_err(|error| LcError::Core(error.to_string()))
}

fn f4(value: &Decimal) -> String {
    jsfmt::to_fixed(value, 4)
}

fn rs20(value: Decimal) -> Decimal {
    jsfmt::round_significant(&value, 20)
}

fn round4(value: Decimal) -> Decimal {
    value.round_dp_with_strategy(4, RoundingStrategy::MidpointAwayFromZero)
}

fn doc_number(value: &Option<String>) -> String {
    value.as_deref().unwrap_or("null").to_string()
}

// ── Row types ───────────────────────────────────────────────────────────

#[derive(Clone)]
struct ChargeRow {
    id: String,
    vendor_bill_line_id: Option<String>,
    description: String,
    amount: String,
    account_code: String,
}

struct LineRow {
    id: String,
    item_id: String,
    sku: String,
    item_name: String,
    warehouse_id: String,
    qty: String,
    line_value: String,
    weight: String,
    allocated: String,
    capitalized: Option<String>,
    expensed: Option<String>,
    avg_before: Option<String>,
    avg_after: Option<String>,
    movement_count_at_post: Option<i64>,
}

struct TargetLine {
    source_line_id: String,
    item_id: String,
    warehouse_id: String,
    qty: String,
    line_value: String,
    weight: String,
}

struct ResolvedCharge {
    vendor_bill_line_id: Option<String>,
    description: String,
    amount: String,
    account_code: String,
}

struct ResolvedLine {
    id: String,
    source_line_id: String,
    item_id: String,
    warehouse_id: String,
    qty: String,
    line_value: String,
    weight: String,
    allocated: String,
}

// ── Target resolution ───────────────────────────────────────────────────

fn target_line(
    source_line_id: &str,
    item_id: &str,
    warehouse_id: &str,
    qty_raw: &str,
    unit_cost_raw: &str,
    weight_raw: Option<&str>,
) -> Result<TargetLine, LcError> {
    let qty = dec(qty_raw)?;
    let unit_cost = dec(unit_cost_raw)?;
    let weight_kg = match weight_raw {
        Some(value) if !value.is_empty() => dec(value)?,
        _ => Decimal::ZERO,
    };
    Ok(TargetLine {
        source_line_id: source_line_id.to_string(),
        item_id: item_id.to_string(),
        warehouse_id: warehouse_id.to_string(),
        qty: f4(&qty),
        line_value: f4(&rs20(qty * unit_cost)),
        weight: f4(&rs20(qty * weight_kg)),
    })
}

fn target_refusal(document_number: &Option<String>) -> LcError {
    LcError::code(
        "LANDED_COST_TARGET_NOT_RECEIVED",
        format!(
            "landed_cost_target_not_received: {}",
            doc_number(document_number)
        ),
    )
}

fn resolve_target(
    conn: &Connection,
    target_type: &str,
    target_id: &str,
) -> Result<Vec<TargetLine>, LcError> {
    if target_type == "goods_receipt" {
        let receipt = conn
            .query_row(
                "SELECT id, document_number, status, warehouse_id FROM goods_receipts \
                 WHERE id = ? AND deleted_at IS NULL",
                params![target_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                    ))
                },
            )
            .optional()?;
        let Some((_id, document_number, status, warehouse_id)) = receipt else {
            return Err(LcError::code(
                "NOT_FOUND",
                format!("goods_receipt_not_found: {target_id}"),
            ));
        };
        if status != "received" && status != "billed" {
            return Err(target_refusal(&document_number));
        }
        let mut statement = conn.prepare(
            "SELECT l.id, l.item_id, l.qty, l.unit_cost, i.sku, i.name, s.weight_kg \
             FROM goods_receipt_lines l \
             JOIN items i ON i.id = l.item_id \
             LEFT JOIN item_stock_settings s ON s.item_id = i.id \
             WHERE l.goods_receipt_id = ? \
             ORDER BY l.sort_order ASC, l.rowid ASC",
        )?;
        let rows = statement
            .query_map(params![target_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, Option<String>>(6)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let mut lines = Vec::with_capacity(rows.len());
        for (line_id, item_id, qty, unit_cost, _sku, _item_name, weight) in rows {
            lines.push(target_line(
                &line_id,
                &item_id,
                &warehouse_id,
                &qty,
                &unit_cost,
                weight.as_deref(),
            )?);
        }
        return Ok(lines);
    }

    let bill = conn
        .query_row(
            "SELECT id, document_number, status, goods_receipt_id FROM vendor_bills \
             WHERE id = ? AND deleted_at IS NULL",
            params![target_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((_id, document_number, status, goods_receipt_id)) = bill else {
        return Err(LcError::code(
            "NOT_FOUND",
            format!("vendor_bill_not_found: {target_id}"),
        ));
    };
    let mut statement = conn.prepare(
        "SELECT l.id, l.item_id, l.qty, i.sku, i.name, i.item_type, s.weight_kg \
         FROM vendor_bill_lines l \
         JOIN items i ON i.id = l.item_id \
         LEFT JOIN item_stock_settings s ON s.item_id = i.id \
         WHERE l.vendor_bill_id = ? \
         ORDER BY l.rowid ASC",
    )?;
    let all_rows = statement
        .query_map(params![target_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, Option<String>>(6)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let stock_rows: Vec<_> = all_rows
        .into_iter()
        .filter(|row| row.5 != "service")
        .collect();
    if (status != "posted" && status != "paid")
        || goods_receipt_id.is_some()
        || stock_rows.is_empty()
    {
        return Err(target_refusal(&document_number));
    }
    let mut movement_statement = conn.prepare(
        "SELECT item_id, warehouse_id, unit_cost FROM stock_movements \
         WHERE ref_type = 'vendor_bill' AND ref_id = ? \
         ORDER BY rowid ASC",
    )?;
    let movements = movement_statement
        .query_map(params![target_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut used_by_item: BTreeMap<String, usize> = BTreeMap::new();
    let mut lines = Vec::with_capacity(stock_rows.len());
    for (line_id, item_id, qty, _sku, _item_name, _item_type, weight) in stock_rows {
        let index = *used_by_item.get(&item_id).unwrap_or(&0);
        used_by_item.insert(item_id.clone(), index + 1);
        let matching: Vec<_> = movements
            .iter()
            .filter(|movement| movement.0 == item_id)
            .collect();
        let Some(movement) = matching.get(index) else {
            return Err(target_refusal(&document_number));
        };
        lines.push(target_line(
            &line_id,
            &item_id,
            &movement.1,
            &qty,
            &movement.2,
            weight.as_deref(),
        )?);
    }
    Ok(lines)
}

// ── Charges and allocation ──────────────────────────────────────────────

fn account_id_by_code(conn: &Connection, code: &str) -> Result<String, LcError> {
    let row: Option<(String, i64)> = conn
        .query_row(
            "SELECT id, is_active FROM chart_of_accounts WHERE code = ?",
            params![code],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    match row {
        None => Err(LcError::Ledger(LedgerError::NotFound(code.to_string()))),
        Some((id, active)) if active != 1 => Err(LcError::Ledger(LedgerError::Inactive(id))),
        Some((id, _)) => Ok(id),
    }
}

struct BillLineRow {
    line_total: String,
    document_number: Option<String>,
    status: String,
    fx_rate_locked: String,
    currency_code: String,
    sku: String,
    item_name: String,
    item_type: String,
    expense_code: Option<String>,
}

fn resolve_charges(
    conn: &Connection,
    charges: &[Value],
    exclude_landed_cost_id: Option<&str>,
) -> Result<Vec<ResolvedCharge>, LcError> {
    let mut out = Vec::with_capacity(charges.len());
    for charge in charges {
        if let Some(line_id) = charge.get("vendorBillLineId").and_then(Value::as_str) {
            let row = conn
                .query_row(
                    "SELECT l.line_total, b.document_number, b.status, b.fx_rate_locked, \
                     b.currency_code, i.sku, i.name, i.item_type, c.code \
                     FROM vendor_bill_lines l \
                     JOIN vendor_bills b ON b.id = l.vendor_bill_id \
                     JOIN items i ON i.id = l.item_id \
                     LEFT JOIN chart_of_accounts c ON c.id = i.expense_account_id \
                     WHERE l.id = ?",
                    params![line_id],
                    |row| {
                        Ok(BillLineRow {
                            line_total: row.get(0)?,
                            document_number: row.get(1)?,
                            status: row.get(2)?,
                            fx_rate_locked: row.get(3)?,
                            currency_code: row.get(4)?,
                            sku: row.get(5)?,
                            item_name: row.get(6)?,
                            item_type: row.get(7)?,
                            expense_code: row.get(8)?,
                        })
                    },
                )
                .optional()?;
            let Some(row) = row else {
                return Err(LcError::code(
                    "NOT_FOUND",
                    format!("bill_line_not_found: {line_id}"),
                ));
            };
            if row.status != "posted" && row.status != "paid" {
                return Err(LcError::code(
                    "LANDED_COST_BILL_NOT_POSTED",
                    format!(
                        "landed_cost_bill_not_posted: {}",
                        doc_number(&row.document_number)
                    ),
                ));
            }
            if row.item_type != "service" {
                return Err(LcError::code(
                    "LANDED_COST_NOT_SERVICE",
                    format!("landed_cost_not_service: {}", row.sku),
                ));
            }
            let used: Option<()> = if let Some(exclude) = exclude_landed_cost_id {
                conn.query_row(
                    "SELECT 1 FROM landed_cost_charges cc \
                     JOIN landed_costs h ON h.id = cc.landed_cost_id \
                     WHERE cc.vendor_bill_line_id = ? AND h.status != 'void' AND h.id != ? \
                     LIMIT 1",
                    params![line_id, exclude],
                    |_| Ok(()),
                )
                .optional()?
            } else {
                conn.query_row(
                    "SELECT 1 FROM landed_cost_charges cc \
                     JOIN landed_costs h ON h.id = cc.landed_cost_id \
                     WHERE cc.vendor_bill_line_id = ? AND h.status != 'void' \
                     LIMIT 1",
                    params![line_id],
                    |_| Ok(()),
                )
                .optional()?
            };
            if used.is_some() {
                return Err(LcError::code(
                    "LANDED_COST_CHARGE_USED",
                    format!("landed_cost_charge_used: {line_id}"),
                ));
            }
            let line_total = dec(&row.line_total)?;
            let base = accounting::line_to_base(
                &crate::region::base_currency(conn),
                &line_total,
                &row.currency_code,
                &row.fx_rate_locked,
            )?;
            out.push(ResolvedCharge {
                vendor_bill_line_id: Some(line_id.to_string()),
                description: row.item_name,
                amount: f4(&round4(rs20(base))),
                account_code: row.expense_code.unwrap_or_else(|| "5900".to_string()),
            });
        } else {
            let description = charge
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let amount_raw = charge.get("amount").and_then(Value::as_str).unwrap_or("0");
            let account_code = charge
                .get("accountCode")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            account_id_by_code(conn, &account_code)?;
            out.push(ResolvedCharge {
                vendor_bill_line_id: None,
                description,
                amount: f4(&dec(amount_raw)?),
                account_code,
            });
        }
    }
    Ok(out)
}

fn compute_total(charges: &[ResolvedCharge]) -> Result<(String, Decimal), LcError> {
    let mut total = Decimal::ZERO;
    for charge in charges {
        total = rs20(total + dec(&charge.amount)?);
    }
    Ok((f4(&total), total))
}

fn allocate_bases(
    bases: &[Decimal],
    method: &str,
    total: &Decimal,
) -> Result<Vec<String>, LcError> {
    let mut total_basis = Decimal::ZERO;
    for basis in bases {
        total_basis = rs20(total_basis + *basis);
    }
    if total_basis.is_zero() {
        return Err(LcError::code(
            "LANDED_COST_NO_BASIS",
            format!("landed_cost_no_basis: {method}"),
        ));
    }
    let mut allocated = Vec::with_capacity(bases.len());
    let mut allocated_sum = Decimal::ZERO;
    for (index, basis) in bases.iter().enumerate() {
        if index + 1 == bases.len() {
            let last = rs20(*total - allocated_sum);
            allocated.push(f4(&last));
        } else {
            let product = rs20(*total * *basis);
            let share = rs20(product / total_basis);
            let text = f4(&share);
            allocated_sum = rs20(allocated_sum + dec(&text)?);
            allocated.push(text);
        }
    }
    Ok(allocated)
}

fn target_bases(lines: &[TargetLine], method: &str) -> Result<Vec<Decimal>, LcError> {
    let mut bases = Vec::with_capacity(lines.len());
    for line in lines {
        let raw = match method {
            "qty" => &line.qty,
            "value" => &line.line_value,
            _ => &line.weight,
        };
        bases.push(dec(raw)?);
    }
    Ok(bases)
}

fn line_row_bases(lines: &[LineRow], method: &str) -> Result<Vec<Decimal>, LcError> {
    let mut bases = Vec::with_capacity(lines.len());
    for line in lines {
        let raw = match method {
            "qty" => &line.qty,
            "value" => &line.line_value,
            _ => &line.weight,
        };
        bases.push(dec(raw)?);
    }
    Ok(bases)
}

// ── Read and write helpers ──────────────────────────────────────────────

struct HeaderRow {
    id: String,
    status: String,
    issued_at_utc: i64,
    method: String,
    target_type: String,
    target_id: String,
    total: String,
    note: Option<String>,
    posted_at_utc: Option<i64>,
    voided_at_utc: Option<i64>,
    created_by_user_id: Option<String>,
    created_at: i64,
    updated_at: i64,
}

fn read_header(conn: &Connection, id: &str) -> Result<Option<HeaderRow>, LcError> {
    let row = conn
        .query_row(
            "SELECT id, status, issued_at_utc, method, target_type, target_id, total, note, \
             posted_at_utc, voided_at_utc, created_by_user_id, created_at, updated_at \
             FROM landed_costs WHERE id = ?",
            params![id],
            |row| {
                Ok(HeaderRow {
                    id: row.get(0)?,
                    status: row.get(1)?,
                    issued_at_utc: row.get(2)?,
                    method: row.get(3)?,
                    target_type: row.get(4)?,
                    target_id: row.get(5)?,
                    total: row.get(6)?,
                    note: row.get(7)?,
                    posted_at_utc: row.get(8)?,
                    voided_at_utc: row.get(9)?,
                    created_by_user_id: row.get(10)?,
                    created_at: row.get(11)?,
                    updated_at: row.get(12)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

fn read_charges(conn: &Connection, id: &str) -> Result<Vec<ChargeRow>, LcError> {
    let mut statement = conn.prepare(
        "SELECT id, vendor_bill_line_id, description, amount, account_code \
         FROM landed_cost_charges WHERE landed_cost_id = ? \
         ORDER BY sort_order ASC, rowid ASC",
    )?;
    let rows = statement
        .query_map(params![id], |row| {
            Ok(ChargeRow {
                id: row.get(0)?,
                vendor_bill_line_id: row.get(1)?,
                description: row.get(2)?,
                amount: row.get(3)?,
                account_code: row.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn read_lines(conn: &Connection, id: &str) -> Result<Vec<LineRow>, LcError> {
    let mut statement = conn.prepare(
        "SELECT l.id, l.item_id, i.sku, i.name, l.warehouse_id, l.qty, l.line_value, \
         l.weight, l.allocated, l.capitalized, l.expensed, l.avg_before, l.avg_after, \
         l.movement_count_at_post \
         FROM landed_cost_lines l JOIN items i ON i.id = l.item_id \
         WHERE l.landed_cost_id = ? \
         ORDER BY l.sort_order ASC, l.rowid ASC",
    )?;
    let rows = statement
        .query_map(params![id], |row| {
            Ok(LineRow {
                id: row.get(0)?,
                item_id: row.get(1)?,
                sku: row.get(2)?,
                item_name: row.get(3)?,
                warehouse_id: row.get(4)?,
                qty: row.get(5)?,
                line_value: row.get(6)?,
                weight: row.get(7)?,
                allocated: row.get(8)?,
                capitalized: row.get(9)?,
                expensed: row.get(10)?,
                avg_before: row.get(11)?,
                avg_after: row.get(12)?,
                movement_count_at_post: row.get(13)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn target_number(
    conn: &Connection,
    target_type: &str,
    target_id: &str,
) -> Result<Option<String>, LcError> {
    let sql = if target_type == "goods_receipt" {
        "SELECT document_number FROM goods_receipts WHERE id = ?"
    } else {
        "SELECT document_number FROM vendor_bills WHERE id = ?"
    };
    let value: Option<Option<String>> = conn
        .query_row(sql, params![target_id], |row| row.get(0))
        .optional()?;
    Ok(value.flatten())
}

fn shape_landed_cost(conn: &Connection, header: &HeaderRow) -> Result<Value, LcError> {
    let charges = read_charges(conn, &header.id)?;
    let lines = read_lines(conn, &header.id)?;
    let number = target_number(conn, &header.target_type, &header.target_id)?;
    let charges_json: Vec<Value> = charges
        .iter()
        .map(|charge| {
            json!({
                "id": charge.id,
                "vendorBillLineId": charge.vendor_bill_line_id,
                "description": charge.description,
                "amount": charge.amount,
                "accountCode": charge.account_code,
            })
        })
        .collect();
    let lines_json: Vec<Value> = lines
        .iter()
        .map(|line| {
            json!({
                "id": line.id,
                "itemId": line.item_id,
                "sku": line.sku,
                "itemName": line.item_name,
                "warehouseId": line.warehouse_id,
                "qty": line.qty,
                "lineValue": line.line_value,
                "weight": line.weight,
                "allocated": line.allocated,
                "capitalized": line.capitalized,
                "expensed": line.expensed,
                "avgBefore": line.avg_before,
                "avgAfter": line.avg_after,
            })
        })
        .collect();
    Ok(json!({
        "id": header.id,
        "status": header.status,
        "issuedAtUtc": header.issued_at_utc,
        "method": header.method,
        "targetType": header.target_type,
        "targetId": header.target_id,
        "targetNumber": number,
        "total": header.total,
        "note": header.note,
        "postedAtUtc": header.posted_at_utc,
        "voidedAtUtc": header.voided_at_utc,
        "createdByUserId": header.created_by_user_id,
        "createdAt": header.created_at,
        "updatedAt": header.updated_at,
        "charges": charges_json,
        "lines": lines_json,
    }))
}

fn shape_for_id(conn: &Connection, id: &str) -> Result<Value, LcError> {
    let header = read_header(conn, id)?
        .ok_or_else(|| LcError::code("NOT_FOUND", format!("landed_cost_not_found: {id}")))?;
    shape_landed_cost(conn, &header)
}

fn get_landed_cost(conn: &Connection, id: &str) -> Result<Value, LcError> {
    let shape = shape_for_id(conn, id)?;
    Ok(json!({ "ok": true, "landedCost": shape }))
}

fn list_landed_costs(conn: &Connection, status: Option<&str>) -> Result<Value, LcError> {
    let headers: Vec<HeaderRow> = if let Some(status) = status {
        let mut statement = conn.prepare(
            "SELECT id, status, issued_at_utc, method, target_type, target_id, total, note, \
             posted_at_utc, voided_at_utc, created_by_user_id, created_at, updated_at \
             FROM landed_costs WHERE status = ? \
             ORDER BY issued_at_utc DESC, rowid DESC",
        )?;
        let rows = statement
            .query_map(params![status], |row| {
                Ok(HeaderRow {
                    id: row.get(0)?,
                    status: row.get(1)?,
                    issued_at_utc: row.get(2)?,
                    method: row.get(3)?,
                    target_type: row.get(4)?,
                    target_id: row.get(5)?,
                    total: row.get(6)?,
                    note: row.get(7)?,
                    posted_at_utc: row.get(8)?,
                    voided_at_utc: row.get(9)?,
                    created_by_user_id: row.get(10)?,
                    created_at: row.get(11)?,
                    updated_at: row.get(12)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    } else {
        let mut statement = conn.prepare(
            "SELECT id, status, issued_at_utc, method, target_type, target_id, total, note, \
             posted_at_utc, voided_at_utc, created_by_user_id, created_at, updated_at \
             FROM landed_costs ORDER BY issued_at_utc DESC, rowid DESC",
        )?;
        let rows = statement
            .query_map([], |row| {
                Ok(HeaderRow {
                    id: row.get(0)?,
                    status: row.get(1)?,
                    issued_at_utc: row.get(2)?,
                    method: row.get(3)?,
                    target_type: row.get(4)?,
                    target_id: row.get(5)?,
                    total: row.get(6)?,
                    note: row.get(7)?,
                    posted_at_utc: row.get(8)?,
                    voided_at_utc: row.get(9)?,
                    created_by_user_id: row.get(10)?,
                    created_at: row.get(11)?,
                    updated_at: row.get(12)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    let mut costs = Vec::with_capacity(headers.len());
    for header in &headers {
        costs.push(shape_landed_cost(conn, header)?);
    }
    Ok(json!({ "ok": true, "landedCosts": costs }))
}

fn write_charges(conn: &Connection, id: &str, charges: &[ResolvedCharge]) -> Result<(), LcError> {
    for (index, charge) in charges.iter().enumerate() {
        conn.execute(
            "INSERT INTO landed_cost_charges \
             (id, landed_cost_id, vendor_bill_line_id, description, amount, account_code, sort_order) \
             VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![
                nanoid::nanoid!(),
                id,
                charge.vendor_bill_line_id.as_deref(),
                charge.description.as_str(),
                charge.amount.as_str(),
                charge.account_code.as_str(),
                index as i64,
            ],
        )?;
    }
    Ok(())
}

fn make_lines(target_lines: &[TargetLine], allocated: &[String]) -> Vec<ResolvedLine> {
    target_lines
        .iter()
        .zip(allocated.iter())
        .map(|(line, share)| ResolvedLine {
            id: nanoid::nanoid!(),
            source_line_id: line.source_line_id.clone(),
            item_id: line.item_id.clone(),
            warehouse_id: line.warehouse_id.clone(),
            qty: line.qty.clone(),
            line_value: line.line_value.clone(),
            weight: line.weight.clone(),
            allocated: share.clone(),
        })
        .collect()
}

fn write_lines(conn: &Connection, id: &str, lines: &[ResolvedLine]) -> Result<(), LcError> {
    for (index, line) in lines.iter().enumerate() {
        conn.execute(
            "INSERT INTO landed_cost_lines \
             (id, landed_cost_id, item_id, warehouse_id, source_line_id, qty, line_value, \
              weight, allocated, capitalized, expensed, avg_before, avg_after, \
              movement_count_at_post, sort_order) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?)",
            params![
                line.id.as_str(),
                id,
                line.item_id.as_str(),
                line.warehouse_id.as_str(),
                line.source_line_id.as_str(),
                line.qty.as_str(),
                line.line_value.as_str(),
                line.weight.as_str(),
                line.allocated.as_str(),
                index as i64,
            ],
        )?;
    }
    Ok(())
}

// ── Create, update, delete ──────────────────────────────────────────────

fn payload_text(payload: &Value, key: &str) -> String {
    payload
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn payload_note(payload: &Value) -> Option<String> {
    payload
        .get("note")
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn payload_charges(payload: &Value) -> Vec<Value> {
    payload
        .get("charges")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn create_landed_cost(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, LcError> {
    let issued_at_utc = payload
        .get("issuedAtUtc")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let method = payload_text(payload, "method");
    let target_type = payload_text(payload, "targetType");
    let target_id = payload_text(payload, "targetId");
    let note = payload_note(payload);
    let charge_input = payload_charges(payload);

    let target_lines = resolve_target(conn, &target_type, &target_id)?;
    let charges = resolve_charges(conn, &charge_input, None)?;
    let (total_text, total_dec) = compute_total(&charges)?;
    let bases = target_bases(&target_lines, &method)?;
    let allocated = allocate_bases(&bases, &method, &total_dec)?;
    let lines = make_lines(&target_lines, &allocated);
    let id = nanoid::nanoid!();

    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO landed_costs \
         (id, status, issued_at_utc, method, target_type, target_id, total, note, \
          posted_at_utc, voided_at_utc, created_by_user_id, created_at, updated_at) \
         VALUES (?, 'draft', ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)",
        params![
            id.as_str(),
            issued_at_utc,
            method.as_str(),
            target_type.as_str(),
            target_id.as_str(),
            total_text.as_str(),
            note.as_deref(),
            actor,
            now,
            now,
        ],
    )?;
    write_charges(&tx, &id, &charges)?;
    write_lines(&tx, &id, &lines)?;
    let header = read_header(&tx, &id)?
        .ok_or_else(|| LcError::code("NOT_FOUND", format!("landed_cost_not_found: {id}")))?;
    let after = shape_landed_cost(&tx, &header)?;
    audit::write(
        &tx,
        now,
        actor,
        Entry {
            actor: None,
            entity: "landed_cost",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(after),
        },
    )?;
    tx.commit()?;
    let shape = shape_for_id(conn, &id)?;
    Ok(json!({ "ok": true, "landedCost": shape }))
}

fn update_landed_cost(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, LcError> {
    let id = payload_text(payload, "id");
    let existing = read_header(conn, &id)?
        .ok_or_else(|| LcError::code("NOT_FOUND", format!("landed_cost_not_found: {id}")))?;
    if existing.status != "draft" {
        return Err(LcError::code(
            "NOT_DRAFT",
            format!("landed_cost_not_draft: {id}"),
        ));
    }
    let issued_at_utc = payload
        .get("issuedAtUtc")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let method = payload_text(payload, "method");
    let target_type = payload_text(payload, "targetType");
    let target_id = payload_text(payload, "targetId");
    let note = payload_note(payload);
    let charge_input = payload_charges(payload);

    let target_lines = resolve_target(conn, &target_type, &target_id)?;
    let charges = resolve_charges(conn, &charge_input, Some(&id))?;
    let (total_text, total_dec) = compute_total(&charges)?;
    let bases = target_bases(&target_lines, &method)?;
    let allocated = allocate_bases(&bases, &method, &total_dec)?;
    let lines = make_lines(&target_lines, &allocated);

    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "UPDATE landed_costs SET issued_at_utc = ?, method = ?, target_type = ?, \
         target_id = ?, total = ?, note = ?, updated_at = ? WHERE id = ? AND status = 'draft'",
        params![
            issued_at_utc,
            method.as_str(),
            target_type.as_str(),
            target_id.as_str(),
            total_text.as_str(),
            note.as_deref(),
            now,
            id.as_str(),
        ],
    )?;
    tx.execute(
        "DELETE FROM landed_cost_charges WHERE landed_cost_id = ?",
        params![id.as_str()],
    )?;
    tx.execute(
        "DELETE FROM landed_cost_lines WHERE landed_cost_id = ?",
        params![id.as_str()],
    )?;
    write_charges(&tx, &id, &charges)?;
    write_lines(&tx, &id, &lines)?;
    let header = read_header(&tx, &id)?
        .ok_or_else(|| LcError::code("NOT_FOUND", format!("landed_cost_not_found: {id}")))?;
    let after = shape_landed_cost(&tx, &header)?;
    audit::write(
        &tx,
        now,
        actor,
        Entry {
            actor: None,
            entity: "landed_cost",
            entity_id: &id,
            action: "update",
            before: None,
            after: Some(after),
        },
    )?;
    tx.commit()?;
    let shape = shape_for_id(conn, &id)?;
    Ok(json!({ "ok": true, "landedCost": shape }))
}

fn delete_landed_cost(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, LcError> {
    let id = payload_text(payload, "id");
    let existing = read_header(conn, &id)?
        .ok_or_else(|| LcError::code("NOT_FOUND", format!("landed_cost_not_found: {id}")))?;
    if existing.status != "draft" {
        return Err(LcError::code(
            "NOT_DRAFT",
            format!("landed_cost_not_draft: {id}"),
        ));
    }
    let tx = conn.unchecked_transaction()?;
    let before = shape_landed_cost(&tx, &existing)?;
    tx.execute(
        "DELETE FROM landed_cost_lines WHERE landed_cost_id = ?",
        params![id.as_str()],
    )?;
    tx.execute(
        "DELETE FROM landed_cost_charges WHERE landed_cost_id = ?",
        params![id.as_str()],
    )?;
    tx.execute(
        "DELETE FROM landed_costs WHERE id = ?",
        params![id.as_str()],
    )?;
    audit::write(
        &tx,
        now,
        actor,
        Entry {
            actor: None,
            entity: "landed_cost",
            entity_id: &id,
            action: "delete",
            before: Some(before),
            after: None,
        },
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true }))
}

// ── Post and void ───────────────────────────────────────────────────────

fn post_landed_cost(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, LcError> {
    let id = payload_text(payload, "id");
    let header = read_header(conn, &id)?
        .ok_or_else(|| LcError::code("NOT_FOUND", format!("landed_cost_not_found: {id}")))?;
    if header.status != "draft" {
        return Err(LcError::code(
            "NOT_DRAFT",
            format!("landed_cost_not_draft: {id}"),
        ));
    }
    accounting::assert_period_open(conn, header.issued_at_utc)?;

    let tx = conn.unchecked_transaction()?;
    let charges = read_charges(&tx, &id)?;
    let lines = read_lines(&tx, &id)?;
    let total = dec(&header.total)?;
    let bases = line_row_bases(&lines, &header.method)?;
    let allocated = allocate_bases(&bases, &header.method, &total)?;
    let mut credits: BTreeMap<String, Decimal> = BTreeMap::new();
    for charge in &charges {
        let amount = dec(&charge.amount)?;
        let entry = credits
            .entry(charge.account_code.clone())
            .or_insert(Decimal::ZERO);
        *entry = rs20(*entry + amount);
    }

    let mut total_capitalized = Decimal::ZERO;
    let mut total_expensed = Decimal::ZERO;
    for (index, line) in lines.iter().enumerate() {
        let allocated_value = dec(&allocated[index])?;
        let level: Option<(String, String)> = tx
            .query_row(
                "SELECT qty, avg_cost FROM stock_levels WHERE item_id = ? AND warehouse_id = ?",
                params![line.item_id.as_str(), line.warehouse_id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let (on_hand, avg_before_dec, avg_before) = match level {
            Some((qty, avg_cost)) => {
                let qty_dec = dec(&qty)?;
                let avg_dec = dec(&avg_cost)?;
                (qty_dec, avg_dec, f4(&avg_dec))
            }
            None => (Decimal::ZERO, Decimal::ZERO, "0.0000".to_string()),
        };
        let qty = dec(&line.qty)?;
        let capitalized = if on_hand >= qty {
            allocated_value
        } else {
            round4(rs20(rs20(allocated_value * on_hand) / qty))
        };
        let expensed = rs20(allocated_value - capitalized);
        let avg_after = if on_hand > Decimal::ZERO {
            let weighted = rs20(rs20(rs20(on_hand * avg_before_dec) + capitalized));
            let new_avg = rs20(weighted / on_hand);
            let text = f4(&new_avg);
            tx.execute(
                "UPDATE stock_levels SET avg_cost = ? WHERE item_id = ? AND warehouse_id = ?",
                params![
                    text.as_str(),
                    line.item_id.as_str(),
                    line.warehouse_id.as_str()
                ],
            )?;
            text
        } else {
            avg_before.clone()
        };
        let movement_count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM stock_movements WHERE item_id = ? AND warehouse_id = ?",
            params![line.item_id.as_str(), line.warehouse_id.as_str()],
            |row| row.get(0),
        )?;
        let cap_text = f4(&capitalized);
        let exp_text = f4(&expensed);
        tx.execute(
            "UPDATE landed_cost_lines SET allocated = ?, capitalized = ?, expensed = ?, \
             avg_before = ?, avg_after = ?, movement_count_at_post = ? WHERE id = ?",
            params![
                allocated[index].as_str(),
                cap_text.as_str(),
                exp_text.as_str(),
                avg_before.as_str(),
                avg_after.as_str(),
                movement_count,
                line.id.as_str(),
            ],
        )?;
        total_capitalized = rs20(total_capitalized + capitalized);
        total_expensed = rs20(total_expensed + expensed);
    }

    let mut gl_lines: Vec<BaseGlLine> = Vec::new();
    if total_capitalized > Decimal::ZERO {
        let account = accounting::require_system_account_in_tx(&tx, now, "1300")?;
        gl_lines.push(BaseGlLine {
            account_id: account,
            side: GlSide::Debit,
            base: total_capitalized,
            original: None,
        });
    }
    if total_expensed > Decimal::ZERO {
        let account = accounting::require_system_account_in_tx(&tx, now, "5100")?;
        gl_lines.push(BaseGlLine {
            account_id: account,
            side: GlSide::Debit,
            base: total_expensed,
            original: None,
        });
    }
    for (code, amount) in &credits {
        let account = account_id_by_code(&tx, code)?;
        gl_lines.push(BaseGlLine {
            account_id: account,
            side: GlSide::Credit,
            base: *amount,
            original: None,
        });
    }
    let journal = BaseJournalInput {
        ref_type: "landed_cost".to_string(),
        ref_id: id.clone(),
        ts_utc: header.issued_at_utc,
        memo: "Landed cost".to_string(),
        posted_by: actor.map(str::to_string),
        currency_code: region::base_currency(&tx),
        fx_rate_locked: "1".to_string(),
        lines: gl_lines,
    };
    let _journal = commerce::post_base_journal_in_tx(&tx, now, actor, &journal)?;
    tx.execute(
        "UPDATE landed_costs SET status = 'posted', posted_at_utc = ?, updated_at = ? \
         WHERE id = ? AND status = 'draft'",
        params![now, now, id.as_str()],
    )?;
    let updated = read_header(&tx, &id)?
        .ok_or_else(|| LcError::code("NOT_FOUND", format!("landed_cost_not_found: {id}")))?;
    let after = shape_landed_cost(&tx, &updated)?;
    audit::write(
        &tx,
        now,
        actor,
        Entry {
            actor: None,
            entity: "landed_cost",
            entity_id: &id,
            action: "post",
            before: None,
            after: Some(after),
        },
    )?;
    tx.commit()?;
    let shape = shape_for_id(conn, &id)?;
    Ok(json!({ "ok": true, "landedCost": shape }))
}

fn void_landed_cost(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, LcError> {
    let id = payload_text(payload, "id");
    let header = read_header(conn, &id)?
        .ok_or_else(|| LcError::code("NOT_FOUND", format!("landed_cost_not_found: {id}")))?;
    if header.status != "posted" {
        return Err(LcError::code(
            "LANDED_COST_NOT_POSTED",
            format!("landed_cost_not_posted: {id}"),
        ));
    }
    let reverse_ts =
        commerce::system_entry_ts_utc(conn, "landed_cost", &id)?.unwrap_or(header.issued_at_utc);
    accounting::assert_period_open(conn, reverse_ts)?;

    let tx = conn.unchecked_transaction()?;
    let lines = read_lines(&tx, &id)?;
    for line in &lines {
        let count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM stock_movements WHERE item_id = ? AND warehouse_id = ?",
            params![line.item_id.as_str(), line.warehouse_id.as_str()],
            |row| row.get(0),
        )?;
        if line.movement_count_at_post != Some(count) {
            return Err(LcError::code(
                "LANDED_COST_STOCK_MOVED",
                format!("landed_cost_stock_moved: {}", line.sku),
            ));
        }
    }
    for line in lines.iter().rev() {
        let exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM stock_levels WHERE item_id = ? AND warehouse_id = ?",
                params![line.item_id.as_str(), line.warehouse_id.as_str()],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_some() {
            let avg_before = line.avg_before.as_deref().unwrap_or("0.0000");
            tx.execute(
                "UPDATE stock_levels SET avg_cost = ? WHERE item_id = ? AND warehouse_id = ?",
                params![
                    avg_before,
                    line.item_id.as_str(),
                    line.warehouse_id.as_str()
                ],
            )?;
        }
    }
    let _reversal = commerce::reverse_system_entries_in_tx(
        &tx,
        now,
        actor,
        "landed_cost",
        &id,
        "landed_cost_void",
        "Landed cost void",
    )?;
    tx.execute(
        "UPDATE landed_costs SET status = 'void', voided_at_utc = ?, updated_at = ? \
         WHERE id = ? AND status = 'posted'",
        params![now, now, id.as_str()],
    )?;
    let updated = read_header(&tx, &id)?
        .ok_or_else(|| LcError::code("NOT_FOUND", format!("landed_cost_not_found: {id}")))?;
    let after = shape_landed_cost(&tx, &updated)?;
    audit::write(
        &tx,
        now,
        actor,
        Entry {
            actor: None,
            entity: "landed_cost",
            entity_id: &id,
            action: "void",
            before: None,
            after: Some(after),
        },
    )?;
    tx.commit()?;
    let shape = shape_for_id(conn, &id)?;
    Ok(json!({ "ok": true, "landedCost": shape }))
}

// ── Dispatch ────────────────────────────────────────────────────────────

pub fn handle(core: &mut Core, channel: &str, payload: &Value, actor: Option<&str>) -> Value {
    let now = core.now();
    let result = match channel {
        "landedCosts:list" => {
            list_landed_costs(&core.conn, payload.get("status").and_then(Value::as_str))
        }
        "landedCosts:get" => get_landed_cost(
            &core.conn,
            payload
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        ),
        "landedCosts:create" => create_landed_cost(&core.conn, now, actor, payload),
        "landedCosts:update" => update_landed_cost(&core.conn, now, actor, payload),
        "landedCosts:delete" => delete_landed_cost(&core.conn, now, actor, payload),
        "landedCosts:post" => post_landed_cost(&core.conn, now, actor, payload),
        "landedCosts:void" => void_landed_cost(&core.conn, now, actor, payload),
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
