//! `purchasing:*` channel handlers (TODO 11).
//!
//! A port of `src/main/purchasing/{service,statement}.ts` (the TypeScript is
//! the oracle): purchase orders, vendor bills, supplier payments, debit notes
//! and the AP aging / statement reads. Every write that needs a journal posts
//! it with `accounting::insert_journal_entry_in_tx` inside the same
//! transaction as the document rows.

mod debit_notes;

use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Transaction};
use rust_decimal::Decimal;
use serde_json::{json, Map, Value};

use crate::accounting::{self, JournalInput, LedgerError, LineInput};
use crate::audit::{self, Entry};
use crate::commerce::{self, DocFilterOpts, DocListFilter, GlSide};
use crate::dispatch::Core;
use crate::error::CoreError;
use crate::guard;
use crate::inventory::{self, InvError, StockMoveInput};
use crate::jsfmt;
use crate::masters;
use crate::money;
use crate::order_progress::{self, PURCHASE};
use crate::party_summary;
use crate::region;
use crate::sequences;
use crate::stock_lots::{self, Direction, LotAllocation};
use crate::taxes;

const SECONDS_PER_DAY: i64 = 86_400;
const UNLIMITED_ROWS: i64 = -1;

const PO_SELECT: &str = "d.id, d.document_number, d.supplier_id, p.name AS supplier_name, \
     d.currency_code, d.fx_rate_locked_at, d.subtotal, d.tax_amount, d.total, d.status, \
     d.issued_at_utc, d.deleted_at, d.created_at, d.updated_at, d.prices_include_tax";
const PO_FROM: &str = "purchase_orders d LEFT JOIN suppliers p ON p.id = d.supplier_id";
const BILL_SELECT: &str = "d.id, d.document_number, d.supplier_id, p.name AS supplier_name, \
     d.purchase_order_id, d.currency_code, d.fx_rate_locked_at, d.fx_rate_locked, d.subtotal, \
     d.tax_amount, d.total, d.status, d.issued_at_utc, d.posted_at_utc, d.due_at_utc, \
     d.voided_at_utc, d.deleted_at, d.created_at, d.updated_at, d.prices_include_tax, \
     d.goods_receipt_id";
const BILL_FROM: &str = "vendor_bills d LEFT JOIN suppliers p ON p.id = d.supplier_id";
const LINE_COLUMNS: &str = "id, vendor_bill_id, item_id, qty, unit_cost, line_total, tax_rate, \
     tax_code_id, currency_code, fx_rate_locked_at";
const PAYMENT_COLUMNS: &str = "id, supplier_id, currency_code, amount, amount_base, \
     applied_to_bill_id, paid_at_utc, method, reference, cash_account_code, voided_at_utc";
const PO_LINE_COLUMNS: &str =
    "id, item_id, description, qty, unit_price, tax_rate, tax_code_id, line_total";

// ── Errors ──────────────────────────────────────────────────────────────

type PResult<T> = Result<T, String>;

pub(crate) fn sqlite_message(error: &rusqlite::Error) -> String {
    match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) => message.clone(),
        other => other.to_string(),
    }
}

fn core_message(error: &CoreError) -> String {
    match error {
        CoreError::Sqlite(inner) => sqlite_message(inner),
        other => other.to_string(),
    }
}

// ── Decimal helpers ─────────────────────────────────────────────────────

pub(crate) fn dec(text: &str) -> PResult<Decimal> {
    jsfmt::parse_decimal(text).map_err(|_| format!("[DecimalError] Invalid argument: {text}"))
}

pub(crate) fn plus20(left: Decimal, right: Decimal) -> Decimal {
    jsfmt::round_significant(&left.saturating_add(right), 20)
}

pub(crate) fn sub20(left: Decimal, right: Decimal) -> Decimal {
    jsfmt::round_significant(&left.saturating_sub(right), 20)
}

pub(crate) fn mul20(left: Decimal, right: Decimal) -> Decimal {
    jsfmt::round_significant(&left.saturating_mul(right), 20)
}

fn to_base_text(amount: &str, rate: &str) -> PResult<Decimal> {
    money::to_base(&dec(amount)?, &dec(rate)?).map_err(|error| error.to_string())
}

fn zero() -> Decimal {
    Decimal::ZERO
}

fn money_string(value: &Decimal) -> String {
    money::money(value)
}

fn max_zero(value: Decimal) -> Decimal {
    if value.is_sign_negative() {
        zero()
    } else {
        value
    }
}

fn opt_text(payload: &Value, key: &str) -> Option<String> {
    payload.get(key).and_then(Value::as_str).map(str::to_string)
}

fn text(payload: &Value, key: &str) -> String {
    opt_text(payload, key).unwrap_or_default()
}

fn opt_int(payload: &Value, key: &str) -> Option<i64> {
    payload.get(key).and_then(Value::as_i64)
}

// ── Inventory helpers ───────────────────────────────────────────────────

/// Map an inventory refusal to the exact text `map_error` classifies.
pub(crate) fn stock_error(error: inventory::InvError) -> String {
    error.message().to_string()
}

fn require_sellable_item(conn: &Connection, item_id: &str) -> PResult<()> {
    inventory::require_sellable_item(conn, item_id).map_err(stock_error)
}

pub(crate) fn is_service_item(conn: &Connection, item_id: &str) -> PResult<bool> {
    inventory::is_service_item(conn, item_id).map_err(stock_error)
}

pub(crate) fn expense_account_for_item(
    conn: &Connection,
    now: i64,
    item_id: &str,
) -> PResult<String> {
    inventory::expense_account_for_item(conn, now, item_id).map_err(stock_error)
}

// ── Rows ────────────────────────────────────────────────────────────────

pub(crate) struct PoRow {
    pub id: String,
    pub document_number: Option<String>,
    pub supplier_id: String,
    pub supplier_name: Option<String>,
    pub currency_code: String,
    pub fx_rate_locked_at: Option<i64>,
    pub subtotal: String,
    pub tax_amount: String,
    pub prices_include_tax: i64,
    pub total: String,
    pub status: String,
    pub issued_at_utc: Option<i64>,
    pub deleted_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

pub(crate) struct BillRow {
    pub id: String,
    pub document_number: Option<String>,
    pub supplier_id: String,
    pub supplier_name: Option<String>,
    pub purchase_order_id: Option<String>,
    pub goods_receipt_id: Option<String>,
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

pub(crate) struct BillLineRow {
    pub id: String,
    pub vendor_bill_id: String,
    pub item_id: String,
    pub qty: String,
    pub unit_cost: String,
    pub line_total: String,
    pub tax_rate: String,
    pub tax_code_id: Option<String>,
    pub currency_code: String,
    pub fx_rate_locked_at: Option<i64>,
}

pub(crate) struct PaymentRow {
    pub id: String,
    pub supplier_id: String,
    pub currency_code: String,
    pub amount: String,
    pub amount_base: Option<String>,
    pub applied_to_bill_id: String,
    pub paid_at_utc: i64,
    pub method: Option<String>,
    pub reference: Option<String>,
    pub cash_account_code: Option<String>,
    pub voided_at_utc: Option<i64>,
}

fn po_from_row(row: &rusqlite::Row) -> rusqlite::Result<PoRow> {
    Ok(PoRow {
        id: row.get(0)?,
        document_number: row.get(1)?,
        supplier_id: row.get(2)?,
        supplier_name: row.get(3)?,
        currency_code: row.get(4)?,
        fx_rate_locked_at: row.get(5)?,
        subtotal: row.get(6)?,
        tax_amount: row.get(7)?,
        total: row.get(8)?,
        status: row.get(9)?,
        issued_at_utc: row.get(10)?,
        deleted_at: row.get(11)?,
        created_at: row.get(12)?,
        updated_at: row.get(13)?,
        prices_include_tax: row.get(14)?,
    })
}

fn bill_from_row(row: &rusqlite::Row) -> rusqlite::Result<BillRow> {
    Ok(BillRow {
        id: row.get(0)?,
        document_number: row.get(1)?,
        supplier_id: row.get(2)?,
        supplier_name: row.get(3)?,
        purchase_order_id: row.get(4)?,
        currency_code: row.get(5)?,
        fx_rate_locked_at: row.get(6)?,
        fx_rate_locked: row.get(7)?,
        subtotal: row.get(8)?,
        tax_amount: row.get(9)?,
        total: row.get(10)?,
        status: row.get(11)?,
        issued_at_utc: row.get(12)?,
        posted_at_utc: row.get(13)?,
        due_at_utc: row.get(14)?,
        voided_at_utc: row.get(15)?,
        deleted_at: row.get(16)?,
        created_at: row.get(17)?,
        updated_at: row.get(18)?,
        prices_include_tax: row.get(19)?,
        goods_receipt_id: row.get(20)?,
    })
}

fn bill_line_from_row(row: &rusqlite::Row) -> rusqlite::Result<BillLineRow> {
    Ok(BillLineRow {
        id: row.get(0)?,
        vendor_bill_id: row.get(1)?,
        item_id: row.get(2)?,
        qty: row.get(3)?,
        unit_cost: row.get(4)?,
        line_total: row.get(5)?,
        tax_rate: row.get(6)?,
        tax_code_id: row.get(7)?,
        currency_code: row.get(8)?,
        fx_rate_locked_at: row.get(9)?,
    })
}

fn payment_from_row(row: &rusqlite::Row) -> rusqlite::Result<PaymentRow> {
    Ok(PaymentRow {
        id: row.get(0)?,
        supplier_id: row.get(1)?,
        currency_code: row.get(2)?,
        amount: row.get(3)?,
        amount_base: row.get(4)?,
        applied_to_bill_id: row.get(5)?,
        paid_at_utc: row.get(6)?,
        method: row.get(7)?,
        reference: row.get(8)?,
        cash_account_code: row.get(9)?,
        voided_at_utc: row.get(10)?,
    })
}

pub(crate) fn read_po(conn: &Connection, id: &str) -> PResult<Option<PoRow>> {
    conn.query_row(
        &format!("SELECT {PO_SELECT} FROM {PO_FROM} WHERE d.id = ?"),
        params![id],
        po_from_row,
    )
    .optional()
    .map_err(|error| sqlite_message(&error))
}

pub(crate) fn read_bill(conn: &Connection, id: &str) -> PResult<Option<BillRow>> {
    conn.query_row(
        &format!("SELECT {BILL_SELECT} FROM {BILL_FROM} WHERE d.id = ?"),
        params![id],
        bill_from_row,
    )
    .optional()
    .map_err(|error| sqlite_message(&error))
}

pub(crate) fn read_bill_lines(conn: &Connection, bill_id: &str) -> PResult<Vec<BillLineRow>> {
    let mut statement = conn
        .prepare(&format!(
            "SELECT {LINE_COLUMNS} FROM vendor_bill_lines WHERE vendor_bill_id = ? ORDER BY rowid ASC"
        ))
        .map_err(|error| sqlite_message(&error))?;
    let rows = statement
        .query_map(params![bill_id], bill_line_from_row)
        .map_err(|error| sqlite_message(&error))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|error| sqlite_message(&error))
}

fn read_payment(conn: &Connection, id: &str) -> PResult<PaymentRow> {
    conn.query_row(
        &format!("SELECT {PAYMENT_COLUMNS} FROM payments_made WHERE id = ?"),
        params![id],
        payment_from_row,
    )
    .map_err(|error| sqlite_message(&error))
}

fn po_lines(conn: &Connection, po_id: &str) -> PResult<Vec<Value>> {
    let mut statement = conn
        .prepare(&format!(
            "SELECT {PO_LINE_COLUMNS} FROM purchase_order_lines WHERE purchase_order_id = ? \
             ORDER BY sort_order ASC"
        ))
        .map_err(|error| sqlite_message(&error))?;
    let rows = statement
        .query_map(params![po_id], |row| {
            let id: String = row.get(0)?;
            let item_id: Option<String> = row.get(1)?;
            let description: String = row.get(2)?;
            let qty: String = row.get(3)?;
            let unit_price: String = row.get(4)?;
            let tax_rate: String = row.get(5)?;
            let tax_code_id: Option<String> = row.get(6)?;
            let line_total: String = row.get(7)?;
            let mut map = serde_json::Map::new();
            map.insert("id".to_string(), Value::String(id));
            map.insert(
                "itemId".to_string(),
                item_id.map(Value::String).unwrap_or(Value::Null),
            );
            map.insert("description".to_string(), Value::String(description));
            map.insert("qty".to_string(), Value::String(qty));
            map.insert("unitPrice".to_string(), Value::String(unit_price));
            map.insert("taxRate".to_string(), Value::String(tax_rate));
            if let Some(code_id) = tax_code_id {
                map.insert("taxCodeId".to_string(), Value::String(code_id));
            }
            map.insert("lineTotal".to_string(), Value::String(line_total));
            Ok(Value::Object(map))
        })
        .map_err(|error| sqlite_message(&error))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|error| sqlite_message(&error))
}

// ── Shapes ──────────────────────────────────────────────────────────────

/// Rebuild an object with one more key right after `after`.
fn with_key_after(shape: Value, after: &str, key: &str, value: Value) -> Value {
    let Value::Object(map) = shape else {
        return shape;
    };
    let mut out = serde_json::Map::new();
    for (name, existing) in map {
        let here = name == after;
        out.insert(name, existing);
        if here {
            out.insert(key.to_string(), value.clone());
        }
    }
    Value::Object(out)
}

fn with_prices_include_tax(shape: Value, flag: i64) -> Value {
    if flag != 1 {
        return shape;
    }
    with_key_after(shape, "taxAmount", "pricesIncludeTax", Value::Bool(true))
}

fn po_shape(row: &PoRow) -> Value {
    with_prices_include_tax(
        json!({
            "id": row.id,
            "documentNumber": row.document_number,
            "supplierId": row.supplier_id,
            "supplierName": row.supplier_name,
            "currencyCode": row.currency_code,
            "fxRateLockedAt": row.fx_rate_locked_at,
            "subtotal": row.subtotal,
            "taxAmount": row.tax_amount,
            "total": row.total,
            "status": row.status,
            "issuedAtUtc": row.issued_at_utc,
            "createdAt": row.created_at,
            "updatedAt": row.updated_at,
        }),
        row.prices_include_tax,
    )
}

/// `po_shape` plus `progress` while an open order is part-way through its
/// goods receipts; absent before the first receipt and once it is billed.
fn po_shape_with_progress(conn: &Connection, row: &PoRow) -> PResult<Value> {
    let shape = po_shape(row);
    if row.status != "sent" && row.status != "confirmed" {
        return Ok(shape);
    }
    let progress =
        order_progress::progress(conn, &PURCHASE, &row.id).map_err(|error| core_message(&error))?;
    Ok(match progress {
        Some(progress) => with_key_after(shape, "status", "progress", json!(progress)),
        None => shape,
    })
}

fn with_lines(shape: Value, lines: Value) -> Value {
    match shape {
        Value::Object(mut map) => {
            map.insert("lines".to_string(), lines);
            Value::Object(map)
        }
        other => other,
    }
}

fn bill_line_shape(line: &BillLineRow) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("id".to_string(), Value::String(line.id.clone()));
    map.insert(
        "vendorBillId".to_string(),
        Value::String(line.vendor_bill_id.clone()),
    );
    map.insert("itemId".to_string(), Value::String(line.item_id.clone()));
    map.insert("qty".to_string(), Value::String(line.qty.clone()));
    map.insert(
        "unitCost".to_string(),
        Value::String(line.unit_cost.clone()),
    );
    map.insert(
        "lineTotal".to_string(),
        Value::String(line.line_total.clone()),
    );
    map.insert("taxRate".to_string(), Value::String(line.tax_rate.clone()));
    if let Some(code_id) = &line.tax_code_id {
        map.insert("taxCodeId".to_string(), Value::String(code_id.clone()));
    }
    map.insert(
        "currencyCode".to_string(),
        Value::String(line.currency_code.clone()),
    );
    map.insert(
        "fxRateLockedAt".to_string(),
        line.fx_rate_locked_at
            .map(|n| Value::Number(n.into()))
            .unwrap_or(Value::Null),
    );
    Value::Object(map)
}

fn payment_shape(row: &PaymentRow) -> Value {
    json!({
        "id": row.id,
        "supplierId": row.supplier_id,
        "currencyCode": row.currency_code,
        "amount": row.amount,
        "amountBase": row.amount_base,
        "appliedToBillId": row.applied_to_bill_id,
        "paidAtUtc": row.paid_at_utc,
        "method": row.method,
        "reference": row.reference,
        "cashAccountCode": row.cash_account_code,
        "voidedAtUtc": row.voided_at_utc,
    })
}

pub(crate) fn bill_shape(conn: &Connection, row: &BillRow) -> PResult<Value> {
    let settlement = party_summary::bill_settlement(conn, &row.id, &row.fx_rate_locked, None)
        .map_err(|error| error.to_string())?;
    let due = sub20(sub20(dec(&row.total)?, settlement.paid), settlement.debited);
    let ap_base = if row.status == "draft" {
        to_base_text(&row.total, &row.fx_rate_locked)?
    } else {
        party_summary::bill_ap_base(
            conn,
            &row.id,
            &row.total,
            &row.tax_amount,
            &row.fx_rate_locked,
        )
        .map_err(|error| error.to_string())?
    };
    let open_base = sub20(
        sub20(ap_base, settlement.paid_base),
        settlement.debited_base,
    );
    let zero_text = money_string(&zero());
    let balance_due = if row.status == "void" || due.is_sign_negative() {
        zero_text.clone()
    } else {
        money_string(&due)
    };
    let balance_due_base = if row.status == "void" || open_base.is_sign_negative() {
        zero_text
    } else {
        money_string(&open_base)
    };
    let shape = with_prices_include_tax(
        json!({
            "id": row.id,
            "documentNumber": row.document_number,
            "supplierId": row.supplier_id,
            "supplierName": row.supplier_name,
            "purchaseOrderId": row.purchase_order_id,
            "currencyCode": row.currency_code,
            "fxRateLockedAt": row.fx_rate_locked_at,
            "fxRateLocked": row.fx_rate_locked,
            "subtotal": row.subtotal,
            "taxAmount": row.tax_amount,
            "total": row.total,
            "amountPaid": money_string(&settlement.paid),
            "amountDebited": money_string(&settlement.debited),
            "balanceDue": balance_due,
            "totalBase": money_string(&to_base_text(&row.total, &row.fx_rate_locked)?),
            "taxAmountBase": money_string(&to_base_text(&row.tax_amount, &row.fx_rate_locked)?),
            "balanceDueBase": balance_due_base,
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
    Ok(match &row.goods_receipt_id {
        Some(receipt_id) => with_key_after(
            shape,
            "purchaseOrderId",
            "goodsReceiptId",
            json!(receipt_id),
        ),
        None => shape,
    })
}

// ── Guarded updates / audit ─────────────────────────────────────────────

pub(crate) fn guarded(
    conn: &Connection,
    sql: &str,
    values: Vec<SqlValue>,
    entity: &str,
    id: &str,
) -> PResult<()> {
    let changes = conn
        .execute(sql, params_from_iter(values))
        .map_err(|error| sqlite_message(&error))?;
    if changes != 1 {
        return Err(format!(
            "concurrent_modification: {entity} {id} changed while being updated"
        ));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn audit_row(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    entity: &str,
    entity_id: &str,
    action: &str,
    before: Option<Value>,
    after: Option<Value>,
) -> PResult<()> {
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity,
            entity_id,
            action,
            before,
            after,
        },
    )
    .map_err(|error| core_message(&error))
}

// ── Journals in the caller's transaction ───────────────────────────────

pub(crate) struct GlLine {
    pub account_id: String,
    pub side: GlSide,
    pub base: Decimal,
    pub original: Option<Decimal>,
}

fn journal_lines(
    conn: &Connection,
    currency: &str,
    rate: &str,
    lines: Vec<GlLine>,
) -> Vec<LineInput> {
    let base = crate::region::base_currency(conn);
    let foreign = currency != base;
    lines
        .into_iter()
        .filter(|line| line.base > zero())
        .map(|line| LineInput {
            account_id: line.account_id,
            debit: if line.side == GlSide::Debit {
                money_string(&line.base)
            } else {
                "0".to_string()
            },
            credit: if line.side == GlSide::Credit {
                money_string(&line.base)
            } else {
                "0".to_string()
            },
            currency_code: base.clone(),
            fx_rate_locked: if foreign {
                rate.to_string()
            } else {
                "1".to_string()
            },
            original_currency_code: if foreign {
                Some(currency.to_string())
            } else {
                None
            },
            original_amount: if foreign {
                line.original.map(|value| money_string(&value))
            } else {
                None
            },
        })
        .collect()
}

/// Validate a journal exactly like `validate_journal_lines` before any stock
/// moves so a refused post leaves no movements behind.
pub(crate) fn precheck_journal(conn: &Connection, lines: &[LineInput]) -> PResult<()> {
    if lines.len() < 2 {
        return Err(LedgerError::SingleSided(0).to_string());
    }
    for (index, line) in lines.iter().enumerate() {
        let debit = dec(&line.debit)?;
        let credit = dec(&line.credit)?;
        if (debit > zero()) == (credit > zero()) {
            return Err(LedgerError::SingleSided(index).to_string());
        }
    }
    let mut debit = zero();
    let mut credit = zero();
    for line in lines {
        debit = plus20(debit, dec(&line.debit)?);
        credit = plus20(credit, dec(&line.credit)?);
    }
    if debit != credit {
        return Err(LedgerError::Unbalanced {
            currency: crate::region::base_currency(conn),
            debit: money_string(&debit),
            credit: money_string(&credit),
        }
        .to_string());
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn journal_input(
    conn: &Connection,
    ts_utc: i64,
    memo: String,
    ref_type: &str,
    ref_id: &str,
    posted_by: Option<String>,
    currency: &str,
    rate: &str,
    lines: Vec<GlLine>,
) -> JournalInput {
    JournalInput {
        ts_utc,
        memo,
        ref_type: Some(ref_type.to_string()),
        ref_id: Some(ref_id.to_string()),
        posted_by,
        lines: journal_lines(conn, currency, rate, lines),
    }
}

pub(crate) fn insert_journal(
    tx: &Transaction,
    now: i64,
    actor: Option<&str>,
    input: &JournalInput,
) -> PResult<()> {
    accounting::insert_journal_entry_in_tx(tx, now, actor, input)
        .map(|_| ())
        .map_err(|error| error.to_string())
}

// ── Purchase orders ─────────────────────────────────────────────────────

#[derive(Clone)]
pub(crate) struct PurchaseOrderLineInput {
    pub item_id: Option<String>,
    pub description: String,
    pub qty: String,
    pub unit_price: String,
    pub tax_rate: String,
    pub tax_code_id: Option<String>,
}

pub(crate) struct CreatePurchaseOrderInput {
    pub supplier_id: String,
    pub currency_code: String,
    pub issued_at_utc: Option<i64>,
    pub lines: Option<Vec<PurchaseOrderLineInput>>,
    pub subtotal: Option<String>,
    pub total: Option<String>,
    pub fx_rate_locked_at: Option<i64>,
    pub created_by_user_id: Option<String>,
    pub prices_include_tax: bool,
}

struct PoTotals {
    subtotal: String,
    tax_amount: String,
    total: String,
    lines: Option<Vec<(PurchaseOrderLineInput, String)>>,
}

fn assert_non_negative_decimal(value: &str, field: &str) -> PResult<String> {
    let parsed = dec(value).map_err(|_| format!("invalid_{field}: {value}"))?;
    if parsed.is_sign_negative() && !parsed.is_zero() {
        return Err(format!("invalid_{field}: {value}"));
    }
    Ok(money_string(&parsed))
}

fn resolve_po_totals(
    conn: &Connection,
    currency: &str,
    lines: Option<&[PurchaseOrderLineInput]>,
    legacy_subtotal: Option<&str>,
    legacy_total: Option<&str>,
    clear_with_empty: bool,
    prices_include_tax: bool,
) -> PResult<PoTotals> {
    if let Some(lines) = lines {
        if !lines.is_empty() || clear_with_empty {
            for line in lines {
                if let Some(item_id) = line.item_id.as_deref() {
                    require_sellable_item(conn, item_id)?;
                }
            }
            let taxable: Vec<commerce::TaxableLine> = lines
                .iter()
                .map(|line| commerce::TaxableLine {
                    qty: line.qty.clone(),
                    unit_price: line.unit_price.clone(),
                    tax_rate: Some(line.tax_rate.clone()),
                    tax_key: line.tax_code_id.as_deref().map(|id| format!("code:{id}")),
                })
                .collect();
            let mut options =
                commerce::tax_options(&region::base_currency(conn), region::tax_rounding(conn));
            options.prices_include_tax = prices_include_tax;
            let computed = commerce::compute_document_totals_with(currency, &taxable, &options)
                .map_err(|error| core_message(&error))?;
            let resolved = lines
                .iter()
                .enumerate()
                .map(|(index, line)| {
                    let total = computed
                        .lines
                        .get(index)
                        .map(|line| money_string(&line.total))
                        .unwrap_or_else(|| "0.0000".to_string());
                    (
                        PurchaseOrderLineInput {
                            item_id: line.item_id.clone(),
                            description: line.description.clone(),
                            qty: line.qty.clone(),
                            unit_price: line.unit_price.clone(),
                            tax_rate: line.tax_rate.clone(),
                            tax_code_id: line.tax_code_id.clone(),
                        },
                        total,
                    )
                })
                .collect();
            return Ok(PoTotals {
                subtotal: money_string(&computed.subtotal),
                tax_amount: money_string(&computed.tax_amount),
                total: money_string(&computed.total),
                lines: Some(resolved),
            });
        }
    }
    let subtotal = assert_non_negative_decimal(legacy_subtotal.unwrap_or("0"), "subtotal")?;
    let total_source = legacy_total.or(legacy_subtotal).unwrap_or("0");
    let total = assert_non_negative_decimal(total_source, "total")?;
    let tax = sub20(dec(&total)?, dec(&subtotal)?).abs();
    Ok(PoTotals {
        subtotal,
        tax_amount: money_string(&tax),
        total,
        lines: None,
    })
}

/// A stored order line and what its goods receipts (drafts too) took of it.
struct StoredPoLine {
    id: String,
    item_id: Option<String>,
    sku: String,
    received: Decimal,
}

fn stored_po_lines(conn: &Connection, po_id: &str) -> PResult<Vec<StoredPoLine>> {
    let mut statement = conn
        .prepare(
            "SELECT l.id, l.item_id, coalesce(i.sku, ''), \
                    (SELECT group_concat(gl.qty, ' ') FROM goods_receipt_lines gl \
                     JOIN goods_receipts g ON g.id = gl.goods_receipt_id \
                     WHERE gl.purchase_order_line_id = l.id AND g.deleted_at IS NULL \
                       AND g.status <> 'void') \
             FROM purchase_order_lines l LEFT JOIN items i ON i.id = l.item_id \
             WHERE l.purchase_order_id = ? ORDER BY l.sort_order ASC",
        )
        .map_err(|error| sqlite_message(&error))?;
    let rows = statement
        .query_map(params![po_id], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        })
        .map_err(|error| sqlite_message(&error))?;
    let mut out = Vec::new();
    for row in rows {
        let (id, item_id, sku, taken) = row.map_err(|error| sqlite_message(&error))?;
        let mut received = zero();
        for qty in taken.unwrap_or_default().split_whitespace() {
            received = plus20(received, dec(qty)?);
        }
        out.push(StoredPoLine {
            id,
            item_id,
            sku,
            received,
        });
    }
    Ok(out)
}

/// The stored line each new line continues, so receipts keep pointing at it:
/// the one it names, else the next free one with the same item.
fn match_po_lines(
    stored: &[StoredPoLine],
    ids: &[Option<String>],
    lines: &[(PurchaseOrderLineInput, String)],
) -> Vec<Option<usize>> {
    let mut used = vec![false; stored.len()];
    let mut matched: Vec<Option<usize>> = vec![None; lines.len()];
    for (index, id) in ids.iter().enumerate().take(lines.len()) {
        let found = id
            .as_ref()
            .and_then(|id| stored.iter().position(|line| line.id == *id));
        if let Some(at) = found.filter(|at| !used[*at]) {
            used[at] = true;
            matched[index] = Some(at);
        }
    }
    for (index, (line, _)) in lines.iter().enumerate() {
        if matched[index].is_some() || line.item_id.is_none() {
            continue;
        }
        let found = (0..stored.len()).find(|at| !used[*at] && stored[*at].item_id == line.item_id);
        if let Some(at) = found {
            used[at] = true;
            matched[index] = Some(at);
        }
    }
    matched
}

/// Write the lines of an order. `ids` names the stored line each one
/// continues, where the caller knows it. A line with received goods keeps its
/// item and at least the received quantity.
fn save_po_lines(
    conn: &Connection,
    po_id: &str,
    ids: &[Option<String>],
    lines: &[(PurchaseOrderLineInput, String)],
) -> PResult<()> {
    let stored = stored_po_lines(conn, po_id)?;
    let matched = match_po_lines(&stored, ids, lines);
    for (at, old) in stored.iter().enumerate() {
        let new = matched
            .iter()
            .position(|found| *found == Some(at))
            .map(|index| &lines[index].0);
        if old.received > zero() {
            let Some(new) = new.filter(|new| new.item_id == old.item_id) else {
                return Err(format!("order_line_received: {}", old.sku));
            };
            if dec(&new.qty)? < old.received {
                return Err(format!(
                    "order_qty_below_received: {} {} < {}",
                    old.sku,
                    money_string(&dec(&new.qty)?),
                    money_string(&old.received)
                ));
            }
        }
        conn.execute(
            "DELETE FROM purchase_order_lines WHERE id = ?",
            params![old.id],
        )
        .map_err(|error| sqlite_message(&error))?;
    }
    for (index, (line, line_total)) in lines.iter().enumerate() {
        conn.execute(
            "INSERT INTO purchase_order_lines
             (id, purchase_order_id, item_id, description, qty, unit_price, tax_rate, tax_code_id, line_total, sort_order)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                matched[index].map_or_else(|| nanoid::nanoid!(), |at| stored[at].id.clone()),
                po_id,
                line.item_id,
                line.description,
                money_string(&dec(&line.qty)?),
                money_string(&dec(&line.unit_price)?),
                jsfmt::decimal_to_string(&dec(&line.tax_rate)?),
                line.tax_code_id,
                line_total,
                index as i64
            ],
        )
        .map_err(|error| sqlite_message(&error))?;
    }
    Ok(())
}

pub(crate) fn create_purchase_order(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    input: &CreatePurchaseOrderInput,
) -> PResult<Value> {
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    let shape = create_purchase_order_in_tx(&transaction, now, ctx_actor, input)?;
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;
    Ok(shape)
}

/// Create a draft purchase order in the caller's transaction, so the caller
/// can flip the purchase request that ordered it as one atomic write.
pub(crate) fn create_purchase_order_in_tx(
    tx: &Transaction,
    now: i64,
    ctx_actor: Option<&str>,
    input: &CreatePurchaseOrderInput,
) -> PResult<Value> {
    let id = nanoid::nanoid!();
    let actor = input
        .created_by_user_id
        .clone()
        .or_else(|| ctx_actor.map(str::to_string));
    let issued_at = input.issued_at_utc.unwrap_or(now);

    masters::require_active_supplier(tx, &input.supplier_id)
        .map_err(|error| core_message(&error))?;
    let lines = input
        .lines
        .clone()
        .map(|lines| {
            lines
                .into_iter()
                .map(|line| {
                    let resolved = taxes::resolve_line_tax_code(
                        tx,
                        line.tax_code_id.as_deref(),
                        Some(line.tax_rate.as_str()),
                        "purchase",
                    )
                    .map_err(|error| error.to_string())?;
                    Ok(PurchaseOrderLineInput {
                        tax_code_id: resolved.tax_code_id,
                        tax_rate: resolved.tax_rate,
                        ..line
                    })
                })
                .collect::<Result<Vec<_>, String>>()
        })
        .transpose()?;
    let totals = resolve_po_totals(
        tx,
        &input.currency_code,
        lines.as_deref(),
        input.subtotal.as_deref(),
        input.total.as_deref(),
        false,
        input.prices_include_tax,
    )?;
    let document_number = sequences::allocate(tx, issued_at, actor.as_deref(), "purchase_order")
        .map_err(|error| core_message(&error))?;
    tx.execute(
            "INSERT INTO purchase_orders
             (id, document_number, supplier_id, currency_code, fx_rate_locked_at, subtotal, tax_amount, prices_include_tax, total, status, issued_at_utc, created_by_user_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)",
            params![
                id,
                document_number,
                input.supplier_id,
                input.currency_code,
                input.fx_rate_locked_at,
                totals.subtotal,
                totals.tax_amount,
                if input.prices_include_tax { 1 } else { 0 },
                totals.total,
                issued_at,
                actor,
                now,
                now
            ],
        )
        .map_err(|error| sqlite_message(&error))?;
    if let Some(lines) = &totals.lines {
        save_po_lines(tx, &id, &[], lines)?;
    }

    let row = read_po(tx, &id)?.ok_or_else(|| format!("purchase_order_not_found: {id}"))?;
    let shape = po_shape(&row);
    let mut after = shape.clone();
    if let Value::Object(map) = &mut after {
        map.insert("lines".to_string(), Value::Array(po_lines(tx, &id)?));
    }
    audit_row(
        tx,
        now,
        actor.as_deref(),
        "purchase_order",
        &id,
        "create",
        None,
        Some(after),
    )?;
    Ok(shape)
}

const PO_TRANSITIONS: [(&str, &[&str]); 5] = [
    ("draft", &["sent", "cancelled"]),
    ("sent", &["confirmed", "cancelled"]),
    ("confirmed", &["billed", "cancelled"]),
    ("billed", &[]),
    ("cancelled", &[]),
];

fn assert_po_transition(current: &str, next: &str) -> PResult<()> {
    let allowed = PO_TRANSITIONS
        .iter()
        .find(|(status, _)| *status == current)
        .map(|(_, allowed)| *allowed)
        .unwrap_or(&[]);
    if !allowed.contains(&next) {
        return Err(format!("invalid_status_transition: {current} → {next}"));
    }
    Ok(())
}

fn update_purchase_order_status(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    id: &str,
    status: &str,
) -> PResult<Value> {
    let before = read_po(conn, id)?
        .filter(|row| row.deleted_at.is_none())
        .ok_or_else(|| format!("purchase_order_not_found: {id}"))?;
    assert_po_transition(&before.status, status)?;
    let issued_at = if status == "sent" {
        Some(now)
    } else {
        before.issued_at_utc
    };
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    guarded(
        &transaction,
        "UPDATE purchase_orders SET status = ?, issued_at_utc = ?, updated_at = ? \
         WHERE id = ? AND status = ? AND deleted_at IS NULL",
        vec![
            SqlValue::Text(status.to_string()),
            issued_at.map_or(SqlValue::Null, SqlValue::Integer),
            SqlValue::Integer(now),
            SqlValue::Text(id.to_string()),
            SqlValue::Text(before.status.clone()),
        ],
        "purchase_order",
        id,
    )?;
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;

    let after_row = read_po(conn, id)?.ok_or_else(|| format!("purchase_order_not_found: {id}"))?;
    let after = po_shape(&after_row);
    audit_row(
        conn,
        now,
        ctx_actor,
        "purchase_order",
        id,
        "update",
        Some(po_shape(&before)),
        Some(after.clone()),
    )?;
    Ok(after)
}

fn update_purchase_order(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let id = text(payload, "id");
    let before = read_po(conn, &id)?
        .filter(|row| row.deleted_at.is_none())
        .ok_or_else(|| format!("purchase_order_not_found: {id}"))?;
    if before.status == "billed" || before.status == "cancelled" {
        return Err(format!("cannot_edit_{}_po", before.status));
    }
    if payload.get("issuedAtUtc").is_some() && before.status != "draft" {
        return Err(format!("cannot_change_date_on_{}_po", before.status));
    }
    let supplier_id = opt_text(payload, "supplierId").unwrap_or_else(|| before.supplier_id.clone());
    let currency_code =
        opt_text(payload, "currencyCode").unwrap_or_else(|| before.currency_code.clone());
    let issued_at = opt_int(payload, "issuedAtUtc").or(before.issued_at_utc);
    let before_lines = po_lines(conn, &id)?;
    let prices_include_tax = payload
        .get("pricesIncludeTax")
        .and_then(Value::as_bool)
        .unwrap_or(before.prices_include_tax == 1);
    let raw_lines = payload.get("lines").and_then(Value::as_array).or_else(|| {
        // The flag alone changes what the stored lines add up to.
        let flipped = prices_include_tax != (before.prices_include_tax == 1);
        Some(&before_lines).filter(|lines| flipped && !lines.is_empty())
    });
    let lines: Option<Vec<PurchaseOrderLineInput>> =
        raw_lines.map(|items| items.iter().map(po_line_input).collect());
    let line_ids: Vec<Option<String>> = raw_lines
        .map(|items| items.iter().map(|line| opt_text(line, "id")).collect())
        .unwrap_or_default();
    let has_receipts = order_has_receipts(conn, &id)?;
    if has_receipts && (supplier_id != before.supplier_id || currency_code != before.currency_code)
    {
        return Err(
            "order_party_received: supplier and currency are fixed once goods were received"
                .to_string(),
        );
    }
    let legacy_subtotal = opt_text(payload, "subtotal");
    let legacy_total = opt_text(payload, "total");

    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    if supplier_id != before.supplier_id {
        masters::require_active_supplier(&transaction, &supplier_id)
            .map_err(|error| core_message(&error))?;
    }
    let lines = lines
        .map(|lines| {
            lines
                .into_iter()
                .map(|line| {
                    let resolved = taxes::resolve_line_tax_code(
                        &transaction,
                        line.tax_code_id.as_deref(),
                        Some(line.tax_rate.as_str()),
                        "purchase",
                    )
                    .map_err(|error| error.to_string())?;
                    Ok(PurchaseOrderLineInput {
                        tax_code_id: resolved.tax_code_id,
                        tax_rate: resolved.tax_rate,
                        ..line
                    })
                })
                .collect::<Result<Vec<_>, String>>()
        })
        .transpose()?;
    let has_legacy = legacy_subtotal.is_some() || legacy_total.is_some();
    let totals = if lines.is_some() || has_legacy {
        resolve_po_totals(
            &transaction,
            &currency_code,
            lines.as_deref(),
            legacy_subtotal
                .as_deref()
                .or(Some(before.subtotal.as_str())),
            legacy_total.as_deref().or(Some(before.total.as_str())),
            true,
            prices_include_tax,
        )?
    } else {
        PoTotals {
            subtotal: before.subtotal.clone(),
            tax_amount: before.tax_amount.clone(),
            total: before.total.clone(),
            lines: None,
        }
    };
    guarded(
        &transaction,
        "UPDATE purchase_orders SET supplier_id = ?, currency_code = ?, subtotal = ?, \
         tax_amount = ?, prices_include_tax = ?, total = ?, issued_at_utc = ?, updated_at = ? \
         WHERE id = ? AND status = ? AND deleted_at IS NULL",
        vec![
            SqlValue::Text(supplier_id.clone()),
            SqlValue::Text(currency_code.clone()),
            SqlValue::Text(totals.subtotal.clone()),
            SqlValue::Text(totals.tax_amount.clone()),
            SqlValue::Integer(if prices_include_tax { 1 } else { 0 }),
            SqlValue::Text(totals.total.clone()),
            issued_at.map_or(SqlValue::Null, SqlValue::Integer),
            SqlValue::Integer(now),
            SqlValue::Text(id.clone()),
            SqlValue::Text(before.status.clone()),
        ],
        "purchase_order",
        &id,
    )?;
    if let Some(lines) = &totals.lines {
        save_po_lines(&transaction, &id, &line_ids, lines)?;
    }
    if has_receipts {
        sync_order(&transaction, &id, now)?;
    }
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;

    let after_row = read_po(conn, &id)?.ok_or_else(|| format!("purchase_order_not_found: {id}"))?;
    let after = po_shape(&after_row);
    let before_shape = with_lines(po_shape(&before), Value::Array(before_lines));
    let after_shape = with_lines(after.clone(), Value::Array(po_lines(conn, &id)?));
    audit_row(
        conn,
        now,
        ctx_actor,
        "purchase_order",
        &id,
        "update",
        Some(before_shape),
        Some(after_shape),
    )?;
    Ok(after)
}

fn po_line_input(value: &Value) -> PurchaseOrderLineInput {
    PurchaseOrderLineInput {
        item_id: opt_text(value, "itemId"),
        description: text(value, "description"),
        qty: text(value, "qty"),
        unit_price: text(value, "unitPrice"),
        tax_rate: text(value, "taxRate"),
        tax_code_id: opt_text(value, "taxCodeId"),
    }
}

fn delete_purchase_order(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    id: &str,
) -> PResult<()> {
    let before = read_po(conn, id)?
        .filter(|row| row.deleted_at.is_none())
        .ok_or_else(|| format!("purchase_order_not_found: {id}"))?;
    let bill: Option<String> = conn
        .query_row(
            "SELECT id FROM vendor_bills WHERE purchase_order_id = ? LIMIT 1",
            params![id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| sqlite_message(&error))?;
    if bill.is_some() {
        return Err("cannot_delete_po_with_bills".to_string());
    }
    let before_shape = with_lines(po_shape(&before), Value::Array(po_lines(conn, id)?));
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    guarded(
        &transaction,
        "UPDATE purchase_orders SET deleted_at = ?, updated_at = ? \
         WHERE id = ? AND deleted_at IS NULL",
        vec![
            SqlValue::Integer(now),
            SqlValue::Integer(now),
            SqlValue::Text(id.to_string()),
        ],
        "purchase_order",
        id,
    )?;
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;
    audit_row(
        conn,
        now,
        ctx_actor,
        "purchase_order",
        id,
        "delete",
        Some(before_shape),
        None,
    )
}

fn get_purchase_order(conn: &Connection, id: &str) -> PResult<Option<Value>> {
    read_po(conn, id)?
        .filter(|row| row.deleted_at.is_none())
        .map(|row| po_shape_with_progress(conn, &row))
        .transpose()
}

fn list_purchase_orders(conn: &Connection, now: i64, payload: &Value) -> PResult<Value> {
    let filter = doc_filter(payload);
    let (where_clauses, parameters) = commerce::build_doc_filter(
        &filter,
        &DocFilterOpts {
            party_column: "supplier_id",
            has_due: false,
            now,
        },
    );
    let where_sql = std::iter::once("d.deleted_at IS NULL".to_string())
        .chain(where_clauses)
        .collect::<Vec<_>>()
        .join(" AND ");
    let mut values = parameters;
    values.push(SqlValue::Integer(
        opt_int(payload, "limit").unwrap_or(UNLIMITED_ROWS),
    ));
    values.push(SqlValue::Integer(opt_int(payload, "offset").unwrap_or(0)));
    let mut statement = conn
        .prepare(&format!(
            "SELECT {PO_SELECT} FROM {PO_FROM} WHERE {where_sql} \
             ORDER BY d.created_at DESC LIMIT ? OFFSET ?"
        ))
        .map_err(|error| sqlite_message(&error))?;
    let rows = statement
        .query_map(params_from_iter(values), po_from_row)
        .map_err(|error| sqlite_message(&error))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| sqlite_message(&error))?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(with_lines(
            po_shape_with_progress(conn, &row)?,
            Value::Array(po_lines(conn, &row.id)?),
        ));
    }
    Ok(Value::Array(out))
}

fn doc_filter(payload: &Value) -> DocListFilter {
    let status = payload
        .get("status")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    DocListFilter {
        status,
        party_id: opt_text(payload, "supplierId"),
        from: opt_int(payload, "from"),
        to: opt_int(payload, "to"),
        overdue_only: payload
            .get("overdueOnly")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        search: opt_text(payload, "search"),
    }
}

// ── Vendor bills ────────────────────────────────────────────────────────

#[derive(Clone)]
pub(crate) struct CreateVendorBillLineInput {
    pub item_id: String,
    pub qty: String,
    pub unit_cost: String,
    pub tax_rate: Option<String>,
    pub tax_code_id: Option<String>,
}

pub(crate) struct CreateVendorBillInput {
    pub supplier_id: String,
    pub currency_code: String,
    pub purchase_order_id: Option<String>,
    pub fx_rate_locked: Option<String>,
    pub fx_rate_locked_at: Option<i64>,
    pub lines: Vec<CreateVendorBillLineInput>,
    pub issued_at_utc: Option<i64>,
    pub due_at_utc: Option<i64>,
    pub created_by_user_id: Option<String>,
    pub prices_include_tax: bool,
}

fn resolve_locked_rate(
    conn: &Connection,
    currency: &str,
    provided: Option<&str>,
    at: i64,
) -> PResult<String> {
    let base = crate::region::base_currency(conn);
    if currency == base {
        if let Some(rate) = provided {
            if dec(rate)? != Decimal::ONE {
                return Err("invalid_fx_rate: base-currency documents must use rate 1".to_string());
            }
        }
        return Ok("1".to_string());
    }
    if let Some(rate) = provided {
        let parsed = dec(rate)?;
        if parsed.is_sign_negative() || parsed.is_zero() {
            return Err(format!("invalid_fx_rate: {rate}"));
        }
        return Ok(jsfmt::decimal_to_string(&parsed));
    }
    match commerce::find_rate_to_base(conn, currency, at).map_err(|error| core_message(&error))? {
        Some(rate) => Ok(jsfmt::decimal_to_string(&rate)),
        None => Err(format!(
            "fx_rate_missing: no {currency}->{base} rate; pass fxRateLocked"
        )),
    }
}

fn default_due_at(conn: &Connection, supplier_id: &str, issued_at: i64) -> PResult<i64> {
    let days = masters::payment_terms_days_for(conn, "supplier", supplier_id)
        .map_err(|error| core_message(&error))?;
    Ok(issued_at + days * SECONDS_PER_DAY)
}

pub(crate) fn bill_totals(
    conn: &Connection,
    currency: &str,
    lines: &[CreateVendorBillLineInput],
    prices_include_tax: bool,
) -> PResult<commerce::DocumentTotals> {
    let taxable: Vec<commerce::TaxableLine> = lines
        .iter()
        .map(|line| commerce::TaxableLine {
            qty: line.qty.clone(),
            unit_price: line.unit_cost.clone(),
            tax_rate: line.tax_rate.clone(),
            tax_key: line.tax_code_id.as_deref().map(|id| format!("code:{id}")),
        })
        .collect();
    let mut options =
        commerce::tax_options(&region::base_currency(conn), region::tax_rounding(conn));
    options.prices_include_tax = prices_include_tax;
    commerce::compute_document_totals_with(currency, &taxable, &options)
        .map_err(|error| core_message(&error))
}

fn insert_bill_lines(
    conn: &Connection,
    bill_id: &str,
    currency: &str,
    rate_at: Option<i64>,
    lines: &[CreateVendorBillLineInput],
    totals: &commerce::DocumentTotals,
) -> PResult<()> {
    for (index, line) in lines.iter().enumerate() {
        let computed = totals.lines.get(index);
        let qty = computed.map(|line| line.qty).unwrap_or_default();
        let unit_cost = computed.map(|line| line.unit_price).unwrap_or_default();
        let line_total = computed.map(|line| line.total).unwrap_or_default();
        let tax_rate = computed.map(|line| line.tax_rate).unwrap_or_default();
        conn.execute(
            "INSERT INTO vendor_bill_lines
             (id, vendor_bill_id, item_id, qty, unit_cost, line_total, tax_rate, tax_code_id, currency_code, fx_rate_locked_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                nanoid::nanoid!(),
                bill_id,
                line.item_id,
                money_string(&qty),
                money_string(&unit_cost),
                money_string(&line_total),
                jsfmt::decimal_to_string(&tax_rate),
                line.tax_code_id,
                currency,
                rate_at
            ],
        )
        .map_err(|error| sqlite_message(&error))?;
    }
    Ok(())
}

fn consume_purchase_order(
    conn: &Connection,
    po_id: &str,
    supplier_id: &str,
    currency: &str,
    now: i64,
) -> PResult<()> {
    let po = read_po(conn, po_id)?
        .filter(|row| row.deleted_at.is_none())
        .ok_or_else(|| format!("purchase_order_not_found: {po_id}"))?;
    if po.supplier_id != supplier_id {
        return Err(
            "purchase_order_supplier_mismatch: bill supplier differs from the PO".to_string(),
        );
    }
    if po.currency_code != currency {
        return Err(
            "purchase_order_currency_mismatch: bill currency differs from the PO".to_string(),
        );
    }
    let open = ["sent", "confirmed"].contains(&po.status.as_str());
    if open && order_has_receipts(conn, po_id)? {
        // Only its services are left for this bill; `sync_order` decides.
        return Ok(());
    }
    if po.status != "confirmed" {
        return Err(format!("invalid_status_transition: {} → billed", po.status));
    }
    guarded(
        conn,
        "UPDATE purchase_orders SET status = 'billed', updated_at = ? \
         WHERE id = ? AND status = 'confirmed'",
        vec![SqlValue::Integer(now), SqlValue::Text(po_id.to_string())],
        "purchase_order",
        po_id,
    )
}

/// Goods of an order that has receipts are billed from those receipts; a bill
/// made straight from such an order may only carry services.
fn assert_receipts_allow(
    conn: &Connection,
    po_id: &str,
    lines: &[CreateVendorBillLineInput],
) -> PResult<()> {
    if !order_has_receipts(conn, po_id)? {
        return Ok(());
    }
    for line in lines {
        if !is_service_item(conn, &line.item_id)? {
            return Err(
                "purchase_order_has_receipts: bill the order through its goods receipts"
                    .to_string(),
            );
        }
    }
    Ok(())
}

fn order_has_receipts(conn: &Connection, po_id: &str) -> PResult<bool> {
    order_progress::has_notes(conn, &PURCHASE, po_id).map_err(|error| core_message(&error))
}

/// Recompute whether an order counts as billed.
pub(crate) fn sync_order(conn: &Connection, po_id: &str, now: i64) -> PResult<()> {
    order_progress::sync(conn, &PURCHASE, po_id, now).map_err(|error| core_message(&error))
}

pub(crate) fn create_vendor_bill(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    input: &CreateVendorBillInput,
) -> PResult<Value> {
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    let shape = create_vendor_bill_in_tx(&transaction, now, ctx_actor, input)?;
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;
    Ok(shape)
}

/// Create a draft vendor bill in the caller's transaction.
pub(crate) fn create_vendor_bill_in_tx(
    tx: &Transaction,
    now: i64,
    ctx_actor: Option<&str>,
    input: &CreateVendorBillInput,
) -> PResult<Value> {
    insert_vendor_bill(tx, now, ctx_actor, input, None)
}

/// Create the draft bill of a goods receipt, linked to the receipt and to its
/// order. The receipt flips itself to `billed` in the same transaction and
/// then calls [`sync_order`].
pub(crate) fn create_receipt_bill_in_tx(
    tx: &Transaction,
    now: i64,
    ctx_actor: Option<&str>,
    input: &CreateVendorBillInput,
    receipt_id: &str,
) -> PResult<Value> {
    insert_vendor_bill(tx, now, ctx_actor, input, Some(receipt_id))
}

fn insert_vendor_bill(
    tx: &Transaction,
    now: i64,
    ctx_actor: Option<&str>,
    input: &CreateVendorBillInput,
    receipt_id: Option<&str>,
) -> PResult<Value> {
    if input.lines.is_empty() {
        return Err("vendor_bill_has_no_lines".to_string());
    }
    let id = nanoid::nanoid!();
    let actor = input
        .created_by_user_id
        .clone()
        .or_else(|| ctx_actor.map(str::to_string));
    let issued_at = input.issued_at_utc.unwrap_or(now);

    masters::require_active_supplier(tx, &input.supplier_id)
        .map_err(|error| core_message(&error))?;
    for line in &input.lines {
        require_sellable_item(tx, &line.item_id)?;
    }
    let lines: Vec<CreateVendorBillLineInput> = input
        .lines
        .iter()
        .cloned()
        .map(|line| {
            let resolved = taxes::resolve_line_tax_code(
                tx,
                line.tax_code_id.as_deref(),
                line.tax_rate.as_deref(),
                "purchase",
            )
            .map_err(|error| error.to_string())?;
            Ok(CreateVendorBillLineInput {
                tax_code_id: resolved.tax_code_id,
                tax_rate: Some(resolved.tax_rate),
                ..line
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    let due_at = match input.due_at_utc {
        Some(due) => due,
        None => default_due_at(tx, &input.supplier_id, issued_at)?,
    };
    if let Some(po_id) = input
        .purchase_order_id
        .as_ref()
        .filter(|_| receipt_id.is_none())
    {
        assert_receipts_allow(tx, po_id, &lines)?;
        consume_purchase_order(tx, po_id, &input.supplier_id, &input.currency_code, now)?;
    }
    let fx_rate_locked = resolve_locked_rate(
        tx,
        &input.currency_code,
        input.fx_rate_locked.as_deref(),
        now,
    )?;
    let fx_rate_locked_at = input.fx_rate_locked_at.or_else(|| {
        if input.currency_code == crate::region::base_currency(tx) {
            None
        } else {
            Some(now)
        }
    });
    let totals = bill_totals(tx, &input.currency_code, &lines, input.prices_include_tax)?;
    let document_number = sequences::allocate(tx, now, actor.as_deref(), "vendor_bill")
        .map_err(|error| core_message(&error))?;
    tx.execute(
            "INSERT INTO vendor_bills
             (id, document_number, supplier_id, purchase_order_id, goods_receipt_id, currency_code, fx_rate_locked_at, fx_rate_locked, subtotal, tax_amount, prices_include_tax, total, status, issued_at_utc, posted_at_utc, due_at_utc, deleted_at, created_by_user_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, NULL, ?, NULL, ?, ?, ?)",
            params![
                id,
                document_number,
                input.supplier_id,
                input.purchase_order_id,
                receipt_id,
                input.currency_code,
                fx_rate_locked_at,
                fx_rate_locked,
                money_string(&totals.subtotal),
                money_string(&totals.tax_amount),
                if input.prices_include_tax { 1 } else { 0 },
                money_string(&totals.total),
                issued_at,
                due_at,
                actor,
                now,
                now
            ],
        )
        .map_err(|error| sqlite_message(&error))?;
    insert_bill_lines(
        tx,
        &id,
        &input.currency_code,
        fx_rate_locked_at,
        &lines,
        &totals,
    )?;
    if let Some(po_id) = input
        .purchase_order_id
        .as_ref()
        .filter(|_| receipt_id.is_none())
    {
        if order_has_receipts(tx, po_id)? {
            sync_order(tx, po_id, now)?;
        }
    }

    let row = read_bill(tx, &id)?.ok_or_else(|| format!("vendor_bill_not_found: {id}"))?;
    let shape = bill_shape(tx, &row)?;
    let after = with_lines(shape.clone(), Value::Array(bill_lines_json(tx, &id)?));
    audit_row(
        tx,
        now,
        actor.as_deref(),
        "vendor_bill",
        &id,
        "create",
        None,
        Some(after),
    )?;
    Ok(shape)
}

fn bill_lines_json(conn: &Connection, bill_id: &str) -> PResult<Vec<Value>> {
    Ok(read_bill_lines(conn, bill_id)?
        .iter()
        .map(bill_line_shape)
        .collect())
}

fn update_vendor_bill(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let bill_id = text(payload, "billId");
    let before = read_bill(conn, &bill_id)?
        .filter(|row| row.deleted_at.is_none())
        .ok_or_else(|| format!("vendor_bill_not_found: {bill_id}"))?;
    if before.status != "draft" {
        return Err(format!("not_draft: vendor bill is {}", before.status));
    }
    if let Some(lines) = payload.get("lines").and_then(Value::as_array) {
        if lines.is_empty() {
            return Err("vendor_bill_has_no_lines".to_string());
        }
    }
    let before_lines = bill_lines_json(conn, &bill_id)?;
    let supplier_id = opt_text(payload, "supplierId").unwrap_or_else(|| before.supplier_id.clone());
    let currency_code =
        opt_text(payload, "currencyCode").unwrap_or_else(|| before.currency_code.clone());
    let po_id = match payload.get("purchaseOrderId") {
        // The bill of a goods receipt belongs to the receipt's order.
        _ if before.goods_receipt_id.is_some() => before.purchase_order_id.clone(),
        None => before.purchase_order_id.clone(),
        Some(Value::Null) => None,
        Some(Value::String(value)) => Some(value.clone()),
        Some(_) => before.purchase_order_id.clone(),
    };
    let issued_at = opt_int(payload, "issuedAtUtc")
        .or(before.issued_at_utc)
        .unwrap_or(before.created_at);
    let explicit_fx = opt_text(payload, "fxRateLocked");
    let prices_include_tax = payload
        .get("pricesIncludeTax")
        .and_then(Value::as_bool)
        .unwrap_or(before.prices_include_tax == 1);
    let lines: Vec<CreateVendorBillLineInput> = match payload.get("lines").and_then(Value::as_array)
    {
        Some(items) => items
            .iter()
            .map(|item| CreateVendorBillLineInput {
                item_id: text(item, "itemId"),
                qty: text(item, "qty"),
                unit_cost: text(item, "unitCost"),
                tax_rate: opt_text(item, "taxRate"),
                tax_code_id: opt_text(item, "taxCodeId"),
            })
            .collect(),
        None => read_bill_lines(conn, &bill_id)?
            .iter()
            .map(|line| CreateVendorBillLineInput {
                item_id: line.item_id.clone(),
                qty: line.qty.clone(),
                unit_cost: line.unit_cost.clone(),
                tax_rate: Some(line.tax_rate.clone()),
                tax_code_id: line.tax_code_id.clone(),
            })
            .collect(),
    };

    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    if supplier_id != before.supplier_id {
        masters::require_active_supplier(&transaction, &supplier_id)
            .map_err(|error| core_message(&error))?;
    }
    if po_id != before.purchase_order_id {
        if let Some(new_po) = &po_id {
            consume_purchase_order(&transaction, new_po, &supplier_id, &currency_code, now)?;
        }
    } else if let Some(same_po) = &po_id {
        if supplier_id != before.supplier_id || currency_code != before.currency_code {
            if let Some(po) = read_po(&transaction, same_po)? {
                if po.supplier_id != supplier_id {
                    return Err(
                        "purchase_order_supplier_mismatch: bill supplier differs from the PO"
                            .to_string(),
                    );
                }
                if po.currency_code != currency_code {
                    return Err(
                        "purchase_order_currency_mismatch: bill currency differs from the PO"
                            .to_string(),
                    );
                }
            }
        }
    }
    if let Some(po_id) = po_id.as_ref().filter(|_| before.goods_receipt_id.is_none()) {
        assert_receipts_allow(&transaction, po_id, &lines)?;
    }
    let relock = currency_code != before.currency_code || explicit_fx.is_some();
    let fx_rate_locked = if relock {
        resolve_locked_rate(&transaction, &currency_code, explicit_fx.as_deref(), now)?
    } else {
        before.fx_rate_locked.clone()
    };
    let fx_rate_locked_at = if relock {
        if currency_code == crate::region::base_currency(&transaction) {
            None
        } else {
            Some(now)
        }
    } else {
        before.fx_rate_locked_at
    };
    if let Some(items) = payload.get("lines").and_then(Value::as_array) {
        for item in items {
            require_sellable_item(&transaction, &text(item, "itemId"))?;
        }
    }
    let lines: Vec<CreateVendorBillLineInput> = lines
        .into_iter()
        .map(|line| {
            let resolved = taxes::resolve_line_tax_code(
                &transaction,
                line.tax_code_id.as_deref(),
                line.tax_rate.as_deref(),
                "purchase",
            )
            .map_err(|error| error.to_string())?;
            Ok(CreateVendorBillLineInput {
                tax_code_id: resolved.tax_code_id,
                tax_rate: Some(resolved.tax_rate),
                ..line
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    let totals = bill_totals(conn, &currency_code, &lines, prices_include_tax)?;
    let due_at = match opt_int(payload, "dueAtUtc") {
        Some(due) => Some(due),
        None => {
            if payload.get("issuedAtUtc").is_some() || supplier_id != before.supplier_id {
                Some(default_due_at(&transaction, &supplier_id, issued_at)?)
            } else {
                before.due_at_utc
            }
        }
    };
    guarded(
        &transaction,
        "UPDATE vendor_bills SET supplier_id = ?, currency_code = ?, purchase_order_id = ?, \
         fx_rate_locked = ?, fx_rate_locked_at = ?, subtotal = ?, tax_amount = ?, prices_include_tax = ?, total = ?, \
         issued_at_utc = ?, due_at_utc = ?, updated_at = ? \
         WHERE id = ? AND status = 'draft' AND deleted_at IS NULL",
        vec![
            SqlValue::Text(supplier_id.clone()),
            SqlValue::Text(currency_code.clone()),
            po_id.clone().map_or(SqlValue::Null, SqlValue::Text),
            SqlValue::Text(fx_rate_locked.clone()),
            fx_rate_locked_at.map_or(SqlValue::Null, SqlValue::Integer),
            SqlValue::Text(money_string(&totals.subtotal)),
            SqlValue::Text(money_string(&totals.tax_amount)),
            SqlValue::Integer(if prices_include_tax { 1 } else { 0 }),
            SqlValue::Text(money_string(&totals.total)),
            SqlValue::Integer(issued_at),
            due_at.map_or(SqlValue::Null, SqlValue::Integer),
            SqlValue::Integer(now),
            SqlValue::Text(bill_id.clone()),
        ],
        "vendor_bill",
        &bill_id,
    )?;
    transaction
        .execute(
            "DELETE FROM vendor_bill_lines WHERE vendor_bill_id = ?",
            params![bill_id],
        )
        .map_err(|error| sqlite_message(&error))?;
    stock_lots::clear_document_lots(&transaction, "vendor_bill", &bill_id)
        .map_err(|error| stock_error(InvError::from_stock_lot(error)))?;
    insert_bill_lines(
        &transaction,
        &bill_id,
        &currency_code,
        fx_rate_locked_at,
        &lines,
        &totals,
    )?;
    if po_id != before.purchase_order_id {
        if let Some(old) = &before.purchase_order_id {
            sync_order(&transaction, old, now)?;
        }
    }
    if let Some(po_id) = &po_id {
        if order_has_receipts(&transaction, po_id)? {
            sync_order(&transaction, po_id, now)?;
        }
    }
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;

    let after_row =
        read_bill(conn, &bill_id)?.ok_or_else(|| format!("vendor_bill_not_found: {bill_id}"))?;
    let after = bill_shape(conn, &after_row)?;
    let before_shape = with_lines(bill_shape(conn, &before)?, Value::Array(before_lines));
    let after_shape = with_lines(
        after.clone(),
        Value::Array(bill_lines_json(conn, &bill_id)?),
    );
    audit_row(
        conn,
        now,
        ctx_actor,
        "vendor_bill",
        &bill_id,
        "update",
        Some(before_shape),
        Some(after_shape),
    )?;
    Ok(after)
}

fn release_receipt(conn: &Connection, bill_id: &str, now: i64) -> PResult<()> {
    conn.execute(
        "UPDATE goods_receipts SET status = 'received', bill_id = NULL, updated_at = ? \
         WHERE bill_id = ? AND status = 'billed'",
        params![now, bill_id],
    )
    .map_err(|error| sqlite_message(&error))?;
    Ok(())
}

fn delete_vendor_bill(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    bill_id: &str,
) -> PResult<()> {
    let before = read_bill(conn, bill_id)?
        .filter(|row| row.deleted_at.is_none())
        .ok_or_else(|| format!("vendor_bill_not_found: {bill_id}"))?;
    if before.status != "draft" {
        return Err(format!("not_draft: vendor bill is {}", before.status));
    }
    let lines = bill_lines_json(conn, bill_id)?;
    let before_shape = with_lines(bill_shape(conn, &before)?, Value::Array(lines));
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    guarded(
        &transaction,
        "UPDATE vendor_bills SET deleted_at = ?, purchase_order_id = NULL, updated_at = ? \
         WHERE id = ? AND status = 'draft' AND deleted_at IS NULL",
        vec![
            SqlValue::Integer(now),
            SqlValue::Integer(now),
            SqlValue::Text(bill_id.to_string()),
        ],
        "vendor_bill",
        bill_id,
    )?;
    release_receipt(&transaction, bill_id, now)?;
    if let Some(po_id) = &before.purchase_order_id {
        sync_order(&transaction, po_id, now)?;
    }
    stock_lots::clear_document_lots(&transaction, "vendor_bill", bill_id)
        .map_err(|error| stock_error(InvError::from_stock_lot(error)))?;
    transaction
        .execute(
            "UPDATE vendor_bills SET goods_receipt_id = NULL WHERE id = ?",
            params![bill_id],
        )
        .map_err(|error| sqlite_message(&error))?;
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;
    audit_row(
        conn,
        now,
        ctx_actor,
        "vendor_bill",
        bill_id,
        "delete",
        Some(before_shape),
        None,
    )
}

fn received_value(conn: &Connection, receipt_id: &str, lines: &[BillLineRow]) -> PResult<Decimal> {
    let mut statement = conn
        .prepare(
            "SELECT item_id, qty, unit_cost FROM goods_receipt_lines WHERE goods_receipt_id = ?",
        )
        .map_err(|error| sqlite_message(&error))?;
    let received = statement
        .query_map(params![receipt_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|error| sqlite_message(&error))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| sqlite_message(&error))?;
    let mut want: Vec<(String, Decimal)> = Vec::new();
    let mut value = zero();
    for (item_id, qty, unit_cost) in received {
        let quantity = dec(&qty)?;
        match want.iter_mut().find(|(id, _)| *id == item_id) {
            Some((_, total)) => *total = plus20(*total, quantity),
            None => want.push((item_id, quantity)),
        }
        value = plus20(value, mul20(quantity, dec(&unit_cost)?));
    }
    let mut got: Vec<(String, Decimal)> = Vec::new();
    for line in lines {
        if is_service_item(conn, &line.item_id)? {
            continue;
        }
        let quantity = dec(&line.qty)?;
        match got.iter_mut().find(|(id, _)| *id == line.item_id) {
            Some((_, total)) => *total = plus20(*total, quantity),
            None => got.push((line.item_id.clone(), quantity)),
        }
    }
    let same = want.len() == got.len()
        && want.iter().all(|(item_id, qty)| {
            got.iter()
                .find(|(id, _)| id == item_id)
                .is_some_and(|(_, got_qty)| got_qty == qty)
        });
    if !same {
        return Err(
            "bill_lines_differ_from_receipt: items and quantities must match the goods receipt"
                .to_string(),
        );
    }
    Ok(value)
}

struct ExpenseLine {
    account_id: String,
    base: Decimal,
    original: Decimal,
}

fn post_vendor_bill(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    bill_id: &str,
) -> PResult<Value> {
    let before = read_bill(conn, bill_id)?
        .filter(|row| row.deleted_at.is_none())
        .ok_or_else(|| format!("vendor_bill_not_found: {bill_id}"))?;
    if before.status != "draft" {
        return Err(format!(
            "invalid_status_transition: {} → posted",
            before.status
        ));
    }
    let lines = read_bill_lines(conn, bill_id)?;
    if lines.is_empty() {
        return Err("vendor_bill_has_no_lines".to_string());
    }
    let doc_ts = before.issued_at_utc.unwrap_or(now);
    accounting::assert_period_open(conn, doc_ts).map_err(|error| error.to_string())?;
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    let warehouse =
        commerce::default_warehouse_id(&transaction, now).map_err(|error| core_message(&error))?;
    let receipt = before.goods_receipt_id.clone();

    let taxable: Vec<commerce::TaxableLine> = lines
        .iter()
        .map(|line| commerce::TaxableLine {
            qty: line.qty.clone(),
            unit_price: line.unit_cost.clone(),
            tax_rate: Some(line.tax_rate.clone()),
            tax_key: line.tax_code_id.as_deref().map(|id| format!("code:{id}")),
        })
        .collect();
    let mut options = commerce::tax_options(
        &region::base_currency(&transaction),
        region::tax_rounding(&transaction),
    );
    let inclusive = before.prices_include_tax == 1;
    options.prices_include_tax = inclusive;
    let computed =
        commerce::compute_document_totals_with(&before.currency_code, &taxable, &options)
            .map_err(|error| core_message(&error))?;
    // What each line costs without its tax: stock, expenses and 2150 are
    // booked at this; the tax goes to its own account.
    let net_amount = |index: usize, line: &BillLineRow| -> PResult<Decimal> {
        match computed.lines.get(index).filter(|_| inclusive) {
            Some(computed_line) => Ok(computed_line.subtotal),
            None => Ok(mul20(dec(&line.qty)?, dec(&line.unit_cost)?)),
        }
    };
    let net_unit_cost_base = |index: usize, line: &BillLineRow| -> PResult<String> {
        let unit_cost = match computed.lines.get(index) {
            Some(computed_line) => commerce::net_unit_price(computed_line, inclusive),
            None => dec(&line.unit_cost)?,
        };
        money::to_base(&unit_cost, &dec(&before.fx_rate_locked)?)
            .map(|value| money_string(&value))
            .map_err(|error| error.to_string())
    };

    let mut inventory_base = zero();
    let mut price_variance = zero();
    if let Some(receipt_id) = &receipt {
        inventory_base = received_value(&transaction, receipt_id, &lines)?;
        let mut billed = zero();
        for (index, line) in lines.iter().enumerate() {
            if is_service_item(&transaction, &line.item_id)? {
                continue;
            }
            let amount = money_string(&net_amount(index, line)?);
            billed = plus20(billed, to_base_text(&amount, &before.fx_rate_locked)?);
        }
        price_variance = sub20(billed, inventory_base);
        price_variance = dec(&money_string(&price_variance))?;
    }

    let mut expenses: Vec<ExpenseLine> = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        if is_service_item(&transaction, &line.item_id)? {
            let account_id = expense_account_for_item(&transaction, now, &line.item_id)?;
            let amount = net_amount(index, line)?;
            let base = to_base_text(&money_string(&amount), &before.fx_rate_locked)?;
            match expenses
                .iter_mut()
                .find(|item| item.account_id == account_id)
            {
                Some(existing) => {
                    existing.base = plus20(existing.base, base);
                    existing.original = plus20(existing.original, amount);
                }
                None => expenses.push(ExpenseLine {
                    account_id,
                    base,
                    original: amount,
                }),
            }
            continue;
        }
        if receipt.is_some() {
            continue;
        }
        let unit_cost_base = net_unit_cost_base(index, line)?;
        inventory_base = plus20(
            inventory_base,
            mul20(dec(&line.qty)?, dec(&unit_cost_base)?),
        );
    }

    let inventory_account = accounting::require_system_account_in_tx(
        &transaction,
        now,
        if receipt.is_some() { "2150" } else { "1300" },
    )
    .map_err(|error| error.to_string())?;
    let variance_account = if price_variance.is_zero() {
        None
    } else {
        Some(
            accounting::require_system_account_in_tx(&transaction, now, "5300")
                .map_err(|e| e.to_string())?,
        )
    };
    let ap_account = accounting::require_system_account_in_tx(&transaction, now, "2100")
        .map_err(|e| e.to_string())?;
    // Design D5: split the tax debit per input account when any line used
    // a code; otherwise one debit on the default 1400 exactly like before.
    let tax_splits: Option<Vec<(String, Decimal)>> =
        if lines.iter().any(|line| line.tax_code_id.is_some()) {
            let mut groups: Vec<(String, Vec<usize>)> = Vec::new();
            for (index, line) in lines.iter().enumerate() {
                let key = match &line.tax_code_id {
                    Some(code_id) => format!("code:{code_id}\u{0}{}", line.tax_rate),
                    None => line.tax_rate.clone(),
                };
                match groups.iter_mut().find(|(k, _)| *k == key) {
                    Some((_, idxs)) => idxs.push(index),
                    None => groups.push((key, vec![index])),
                }
            }
            let mut per_account: Vec<(String, Decimal)> = Vec::new();
            for (key, idxs) in &groups {
                let mut tax = zero();
                for index in idxs {
                    if let Some(computed_line) = computed.lines.get(*index) {
                        tax = plus20(tax, computed_line.tax);
                    }
                }
                let code_id = key
                    .strip_prefix("code:")
                    .and_then(|rest| rest.split('\u{0}').next());
                let account_code = match code_id {
                    Some(code_id) => taxes::input_account_code(&transaction, code_id)
                        .map_err(|error| error.to_string())?
                        .unwrap_or_else(|| "1400".to_string()),
                    None => "1400".to_string(),
                };
                match per_account
                    .iter_mut()
                    .find(|(code, _)| *code == account_code)
                {
                    Some((_, amount)) => *amount = plus20(*amount, tax),
                    None => per_account.push((account_code, tax)),
                }
            }
            per_account.sort_by(|a, b| a.0.cmp(&b.0));
            Some(per_account)
        } else {
            None
        };
    let tax_account = if tax_splits.is_some() {
        None
    } else {
        Some(
            accounting::require_system_account_in_tx(&transaction, now, "1400")
                .map_err(|e| e.to_string())?,
        )
    };

    let inventory_rounded = dec(&money_string(&inventory_base))?;
    let expense_original: Decimal = expenses
        .iter()
        .fold(zero(), |sum, item| plus20(sum, item.original));
    let expense_base: Decimal = expenses
        .iter()
        .fold(zero(), |sum, item| plus20(sum, item.base));
    let tax_base = to_base_text(&before.tax_amount, &before.fx_rate_locked)?;
    let ap_base = plus20(
        plus20(inventory_rounded, expense_base),
        plus20(tax_base, price_variance),
    );

    let mut gl = vec![GlLine {
        account_id: inventory_account,
        side: GlSide::Debit,
        base: inventory_rounded,
        original: Some(sub20(dec(&before.subtotal)?, expense_original)),
    }];
    if let Some(account_id) = variance_account {
        gl.push(GlLine {
            account_id,
            side: if price_variance.is_sign_negative() {
                GlSide::Credit
            } else {
                GlSide::Debit
            },
            base: price_variance.abs(),
            original: None,
        });
    }
    for expense in &expenses {
        gl.push(GlLine {
            account_id: expense.account_id.clone(),
            side: GlSide::Debit,
            base: expense.base,
            original: Some(expense.original),
        });
    }
    if let Some(splits) = &tax_splits {
        for (account_code, amount) in splits {
            if amount.is_zero() {
                continue;
            }
            let account_id =
                accounting::require_system_account_in_tx(&transaction, now, account_code)
                    .map_err(|e| e.to_string())?;
            gl.push(GlLine {
                account_id,
                side: GlSide::Debit,
                base: to_base_text(&money_string(amount), &before.fx_rate_locked)?,
                original: Some(*amount),
            });
        }
    } else if let Some(account_id) = tax_account {
        gl.push(GlLine {
            account_id,
            side: GlSide::Debit,
            base: tax_base,
            original: Some(dec(&before.tax_amount)?),
        });
    }
    gl.push(GlLine {
        account_id: ap_account,
        side: GlSide::Credit,
        base: ap_base,
        original: Some(dec(&before.total)?),
    });

    let journal = journal_input(
        conn,
        doc_ts,
        format!(
            "Vendor bill {}",
            before
                .document_number
                .clone()
                .unwrap_or_else(|| bill_id.to_string())
        ),
        "vendor_bill",
        bill_id,
        ctx_actor.map(str::to_string),
        &before.currency_code,
        &before.fx_rate_locked,
        gl,
    );
    precheck_journal(conn, &journal.lines)?;

    let mut bill_lot_allocations: std::collections::HashMap<String, Option<LotAllocation>> =
        std::collections::HashMap::new();
    if receipt.is_none() {
        for line in &lines {
            if is_service_item(&transaction, &line.item_id)? {
                continue;
            }
            let raw =
                stock_lots::document_lots_for_line(&transaction, "vendor_bill", bill_id, &line.id)
                    .map_err(|error| stock_error(InvError::from_stock_lot(error)))?;
            let allocation = stock_lots::resolve_line_lots(
                &transaction,
                &line.item_id,
                &warehouse,
                &line.qty,
                Direction::In,
                true,
                Some(&raw),
            )
            .map_err(|error| stock_error(InvError::from_stock_lot(error)))?;
            bill_lot_allocations.insert(line.id.clone(), allocation);
        }
    }
    if receipt.is_none() {
        for (index, line) in lines.iter().enumerate() {
            if is_service_item(&transaction, &line.item_id)? {
                continue;
            }
            let unit_cost_base = net_unit_cost_base(index, line)?;
            let allocation = bill_lot_allocations.get(&line.id).cloned().flatten();
            inventory::receive_stock_in_tx(
                &transaction,
                now,
                ctx_actor,
                &StockMoveInput {
                    item_id: line.item_id.clone(),
                    warehouse_id: warehouse.clone(),
                    qty: line.qty.clone(),
                    unit_cost: Some(unit_cost_base),
                    ref_type: Some("vendor_bill".to_string()),
                    ref_id: Some(bill_id.to_string()),
                    created_by_user_id: ctx_actor.map(str::to_string),
                    allow_deleted_item: false,
                    reverse_at_unit_cost: None,
                    ts_utc: Some(doc_ts),
                    lot_allocation: allocation,
                },
            )
            .map_err(stock_error)?;
        }
    }

    guarded(
        &transaction,
        "UPDATE vendor_bills SET status = 'posted', posted_at_utc = ?, updated_at = ? \
         WHERE id = ? AND status = 'draft'",
        vec![
            SqlValue::Integer(now),
            SqlValue::Integer(now),
            SqlValue::Text(bill_id.to_string()),
        ],
        "vendor_bill",
        bill_id,
    )?;
    insert_journal(&transaction, now, ctx_actor, &journal)?;
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;

    let after_row =
        read_bill(conn, bill_id)?.ok_or_else(|| format!("vendor_bill_not_found: {bill_id}"))?;
    let after = bill_shape(conn, &after_row)?;
    audit_row(
        conn,
        now,
        ctx_actor,
        "vendor_bill",
        bill_id,
        "update",
        Some(bill_shape(conn, &before)?),
        Some(after.clone()),
    )?;
    Ok(after)
}

fn void_vendor_bill(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    bill_id: &str,
) -> PResult<Value> {
    let before = read_bill(conn, bill_id)?
        .filter(|row| row.deleted_at.is_none())
        .ok_or_else(|| format!("vendor_bill_not_found: {bill_id}"))?;
    if before.status == "paid" {
        return Err("cannot void a paid bill".to_string());
    }
    if before.status == "void" {
        return bill_shape(conn, &before);
    }
    if before.status != "posted" {
        return Err(format!(
            "invalid_status_transition: {} → void",
            before.status
        ));
    }
    let settlement = party_summary::bill_settlement(conn, bill_id, &before.fx_rate_locked, None)
        .map_err(|error| error.to_string())?;
    if settlement.paid > zero() {
        return Err(
            "vendor_bill_has_payments: void the payments before voiding the bill".to_string(),
        );
    }
    if settlement.debited > zero() {
        return Err(
            "vendor_bill_has_debit_notes: void the debit notes before voiding the bill".to_string(),
        );
    }
    let reverse_ts = commerce::system_entry_ts_utc(conn, "vendor_bill", bill_id)
        .map_err(|error| core_message(&error))?
        .or(before.issued_at_utc)
        .unwrap_or(now);
    accounting::assert_period_open(conn, reverse_ts).map_err(|error| error.to_string())?;

    let mut statement = conn
        .prepare(
            "SELECT id, item_id, warehouse_id, qty_in, unit_cost FROM stock_movements \
             WHERE ref_type = 'vendor_bill' AND ref_id = ? ORDER BY rowid ASC",
        )
        .map_err(|error| sqlite_message(&error))?;
    let movements = statement
        .query_map(params![bill_id], |row| {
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
    release_receipt(&transaction, bill_id, now)?;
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
                ref_type: Some("vendor_bill_void".to_string()),
                ref_id: Some(bill_id.to_string()),
                created_by_user_id: ctx_actor.map(str::to_string),
                allow_deleted_item: true,
                reverse_at_unit_cost: Some(unit_cost.clone()),
                ts_utc: Some(reverse_ts),
                lot_allocation: None,
            },
        )
        .map_err(stock_error)?;
        stock_lots::reverse_movement_lots(&transaction, original_id, &reversing.id)
            .map_err(|error| stock_error(InvError::from_stock_lot(error)))?;
    }
    commerce::reverse_system_entries_in_tx(
        &transaction,
        now,
        ctx_actor,
        "vendor_bill",
        bill_id,
        "vendor_bill_void",
        &format!(
            "Void vendor bill {}",
            before
                .document_number
                .clone()
                .unwrap_or_else(|| bill_id.to_string())
        ),
    )
    .map_err(|error| error.to_string())?;
    guarded(
        &transaction,
        "UPDATE vendor_bills SET status = 'void', voided_at_utc = ?, updated_at = ? \
         WHERE id = ? AND status = 'posted'",
        vec![
            SqlValue::Integer(now),
            SqlValue::Integer(now),
            SqlValue::Text(bill_id.to_string()),
        ],
        "vendor_bill",
        bill_id,
    )?;
    if let Some(po_id) = &before.purchase_order_id {
        if order_has_receipts(&transaction, po_id)? {
            sync_order(&transaction, po_id, now)?;
        }
    }
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;

    let after_row =
        read_bill(conn, bill_id)?.ok_or_else(|| format!("vendor_bill_not_found: {bill_id}"))?;
    let after = bill_shape(conn, &after_row)?;
    audit_row(
        conn,
        now,
        ctx_actor,
        "vendor_bill",
        bill_id,
        "update",
        Some(bill_shape(conn, &before)?),
        Some(after.clone()),
    )?;
    Ok(after)
}

fn list_vendor_bills(conn: &Connection, now: i64, payload: &Value) -> PResult<Value> {
    let filter = doc_filter(payload);
    let (where_clauses, parameters) = commerce::build_doc_filter(
        &filter,
        &DocFilterOpts {
            party_column: "supplier_id",
            has_due: true,
            now,
        },
    );
    let where_sql = std::iter::once("d.deleted_at IS NULL".to_string())
        .chain(where_clauses)
        .collect::<Vec<_>>()
        .join(" AND ");
    let mut values = parameters;
    values.push(SqlValue::Integer(
        opt_int(payload, "limit").unwrap_or(UNLIMITED_ROWS),
    ));
    values.push(SqlValue::Integer(opt_int(payload, "offset").unwrap_or(0)));
    let mut statement = conn
        .prepare(&format!(
            "SELECT {BILL_SELECT} FROM {BILL_FROM} WHERE {where_sql} \
             ORDER BY d.created_at DESC LIMIT ? OFFSET ?"
        ))
        .map_err(|error| sqlite_message(&error))?;
    let rows = statement
        .query_map(params_from_iter(values), bill_from_row)
        .map_err(|error| sqlite_message(&error))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| sqlite_message(&error))?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(bill_shape(conn, &row)?);
    }
    Ok(Value::Array(out))
}

fn list_open_bills(conn: &Connection, supplier_id: &str) -> PResult<Value> {
    let mut statement = conn
        .prepare(&format!(
            "SELECT {BILL_SELECT} FROM {BILL_FROM} WHERE d.supplier_id = ? \
             AND d.deleted_at IS NULL AND d.status = 'posted' \
             ORDER BY coalesce(d.due_at_utc, d.created_at) ASC, d.created_at ASC"
        ))
        .map_err(|error| sqlite_message(&error))?;
    let rows = statement
        .query_map(params![supplier_id], bill_from_row)
        .map_err(|error| sqlite_message(&error))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| sqlite_message(&error))?;
    let mut out = Vec::new();
    for row in rows {
        let shape = bill_shape(conn, &row)?;
        let balance = shape
            .get("balanceDue")
            .and_then(Value::as_str)
            .map(dec)
            .transpose()?
            .unwrap_or_else(zero);
        if balance > zero() {
            out.push(shape);
        }
    }
    Ok(Value::Array(out))
}

fn get_vendor_bill(conn: &Connection, bill_id: &str) -> PResult<Option<Value>> {
    read_bill(conn, bill_id)?
        .filter(|row| row.deleted_at.is_none())
        .map(|row| bill_shape(conn, &row))
        .transpose()
}

// ── Payments ────────────────────────────────────────────────────────────

fn parse_positive_amount(value: &str) -> PResult<Decimal> {
    let amount = dec(value).map_err(|_| format!("invalid_amount: {value}"))?;
    if amount.is_sign_negative() || amount.is_zero() {
        return Err(format!("invalid_amount: {value}"));
    }
    Ok(amount)
}

fn require_payable_bill(conn: &Connection, bill_id: &str, supplier_id: &str) -> PResult<BillRow> {
    let bill = read_bill(conn, bill_id)?
        .filter(|row| row.deleted_at.is_none())
        .ok_or_else(|| format!("vendor_bill_not_found: {bill_id}"))?;
    if bill.status != "posted" && bill.status != "paid" {
        return Err(format!(
            "vendor_bill_not_posted: cannot pay a {} bill",
            bill.status
        ));
    }
    if supplier_id != bill.supplier_id {
        return Err(
            "payment_supplier_mismatch: payment supplier differs from the bill supplier"
                .to_string(),
        );
    }
    Ok(bill)
}

struct PaymentOptions {
    amount: Decimal,
    paid_at: i64,
    method: Option<String>,
    reference: Option<String>,
    cash_account_code: Option<String>,
    actor: Option<String>,
}

fn sync_bill_paid_status(conn: &Connection, bill_id: &str, now: i64) -> PResult<()> {
    let row = match read_bill(conn, bill_id)? {
        Some(row) => row,
        None => return Ok(()),
    };
    if row.status != "posted" && row.status != "paid" {
        return Ok(());
    }
    let settlement = party_summary::bill_settlement(conn, bill_id, &row.fx_rate_locked, None)
        .map_err(|error| error.to_string())?;
    let settled = plus20(settlement.paid, settlement.debited) >= dec(&row.total)?;
    if settled && row.status == "posted" {
        guarded(
            conn,
            "UPDATE vendor_bills SET status = 'paid', updated_at = ? \
             WHERE id = ? AND status = 'posted'",
            vec![SqlValue::Integer(now), SqlValue::Text(bill_id.to_string())],
            "vendor_bill",
            bill_id,
        )?;
    } else if !settled && row.status == "paid" {
        guarded(
            conn,
            "UPDATE vendor_bills SET status = 'posted', updated_at = ? \
             WHERE id = ? AND status = 'paid'",
            vec![SqlValue::Integer(now), SqlValue::Text(bill_id.to_string())],
            "vendor_bill",
            bill_id,
        )?;
    }
    Ok(())
}

/// Apply one payment to a bill INSIDE the caller's transaction.
fn apply_payment_in_tx(
    tx: &Transaction,
    now: i64,
    bill: &BillRow,
    options: &PaymentOptions,
) -> PResult<String> {
    accounting::assert_period_open(tx, options.paid_at).map_err(|error| error.to_string())?;
    let cash_account_id = commerce::resolve_cash_account_id(
        tx,
        now,
        options.cash_account_code.as_deref(),
        options.method.as_deref(),
    )
    .map_err(|error| core_message(&error))?;
    let settlement = party_summary::bill_settlement(tx, &bill.id, &bill.fx_rate_locked, None)
        .map_err(|error| error.to_string())?;
    let open_balance = sub20(
        sub20(dec(&bill.total)?, settlement.paid),
        settlement.debited,
    );
    if options.amount > open_balance {
        return Err(format!(
            "overpayment: requested {} > open_balance {}",
            money_string(&options.amount),
            money_string(&max_zero(open_balance))
        ));
    }
    let is_final = options.amount == open_balance;
    let mut amount_base = if is_final {
        sub20(
            sub20(
                party_summary::bill_ap_base(
                    tx,
                    &bill.id,
                    &bill.total,
                    &bill.tax_amount,
                    &bill.fx_rate_locked,
                )
                .map_err(|error| error.to_string())?,
                settlement.paid_base,
            ),
            settlement.debited_base,
        )
    } else {
        money::to_base(&options.amount, &dec(&bill.fx_rate_locked)?)
            .map_err(|error| error.to_string())?
    };
    if amount_base <= zero() {
        amount_base = money::to_base(&options.amount, &dec(&bill.fx_rate_locked)?)
            .map_err(|error| error.to_string())?;
    }
    let id = nanoid::nanoid!();
    tx.execute(
        "INSERT INTO payments_made
         (id, supplier_id, currency_code, amount, amount_base, applied_to_bill_id, paid_at_utc, method, reference, cash_account_code, created_by_user_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            id,
            bill.supplier_id,
            bill.currency_code,
            money_string(&options.amount),
            money_string(&amount_base),
            bill.id,
            options.paid_at,
            options.method,
            options.reference,
            options.cash_account_code,
            options.actor,
            now
        ],
    )
    .map_err(|error| sqlite_message(&error))?;
    let ap_account =
        accounting::require_system_account(tx, now, "2100").map_err(|e| e.to_string())?;
    let gl = vec![
        GlLine {
            account_id: ap_account,
            side: GlSide::Debit,
            base: amount_base,
            original: Some(options.amount),
        },
        GlLine {
            account_id: cash_account_id,
            side: GlSide::Credit,
            base: amount_base,
            original: Some(options.amount),
        },
    ];
    let journal = journal_input(
        tx,
        options.paid_at,
        format!(
            "Payment for bill {}",
            bill.document_number
                .clone()
                .unwrap_or_else(|| bill.id.clone())
        ),
        "payment_made",
        &id,
        options.actor.clone(),
        &bill.currency_code,
        &bill.fx_rate_locked,
        gl,
    );
    insert_journal(tx, now, options.actor.as_deref(), &journal)?;
    if is_final && bill.status == "posted" {
        guarded(
            tx,
            "UPDATE vendor_bills SET status = 'paid', updated_at = ? \
             WHERE id = ? AND status = 'posted'",
            vec![SqlValue::Integer(now), SqlValue::Text(bill.id.clone())],
            "vendor_bill",
            &bill.id,
        )?;
    }
    Ok(id)
}

fn record_payment_made(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    payload: &Value,
) -> PResult<(Value, Value)> {
    let supplier_id = text(payload, "supplierId");
    let bill_id = text(payload, "billId");
    let bill = require_payable_bill(conn, &bill_id, &supplier_id)?;
    let currency = text(payload, "currencyCode");
    if currency != bill.currency_code {
        return Err(format!(
            "payment_currency_mismatch: payment {currency} differs from bill {}",
            bill.currency_code
        ));
    }
    let amount = parse_positive_amount(&text(payload, "amount"))?;
    let actor = ctx_actor.map(str::to_string);
    let options = PaymentOptions {
        amount,
        paid_at: opt_int(payload, "paidAtUtc").unwrap_or(now),
        method: opt_text(payload, "method"),
        reference: opt_text(payload, "reference"),
        cash_account_code: opt_text(payload, "cashAccountCode"),
        actor: actor.clone(),
    };
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    let bill_now = read_bill(&transaction, &bill_id)?
        .ok_or_else(|| format!("vendor_bill_not_found: {bill_id}"))?;
    let id = apply_payment_in_tx(&transaction, now, &bill_now, &options)?;
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;
    let payment = read_payment(conn, &id)?;
    let payment_value = payment_shape(&payment);
    audit_row(
        conn,
        now,
        actor.as_deref(),
        "payment_made",
        &id,
        "create",
        None,
        Some(payment_value.clone()),
    )?;
    let bill_row =
        read_bill(conn, &bill_id)?.ok_or_else(|| format!("vendor_bill_not_found: {bill_id}"))?;
    Ok((payment_value, bill_shape(conn, &bill_row)?))
}

fn record_supplier_payment(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let allocations: Vec<(String, String)> = payload
        .get("allocations")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|item| (text(item, "billId"), text(item, "amount")))
                .collect()
        })
        .unwrap_or_default();
    if allocations.is_empty() {
        return Err("payment_has_no_allocations".to_string());
    }
    let mut seen: Vec<&str> = Vec::new();
    for (bill_id, _) in &allocations {
        if seen.contains(&bill_id.as_str()) {
            return Err(format!("duplicate_allocation: {bill_id}"));
        }
        seen.push(bill_id);
    }
    let supplier_id = text(payload, "supplierId");
    let actor = ctx_actor.map(str::to_string);
    let paid_at = opt_int(payload, "paidAtUtc").unwrap_or(now);
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    masters::require_active_supplier(&transaction, &supplier_id)
        .map_err(|error| core_message(&error))?;
    let mut ids: Vec<String> = Vec::new();
    for (bill_id, amount) in &allocations {
        let bill = require_payable_bill(&transaction, bill_id, &supplier_id)?;
        let options = PaymentOptions {
            amount: parse_positive_amount(amount)?,
            paid_at,
            method: opt_text(payload, "method"),
            reference: opt_text(payload, "reference"),
            cash_account_code: opt_text(payload, "cashAccountCode"),
            actor: actor.clone(),
        };
        ids.push(apply_payment_in_tx(&transaction, now, &bill, &options)?);
    }
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;
    let mut payments = Vec::new();
    for id in &ids {
        let payment = payment_shape(&read_payment(conn, id)?);
        audit_row(
            conn,
            now,
            actor.as_deref(),
            "payment_made",
            id,
            "create",
            None,
            Some(payment.clone()),
        )?;
        payments.push(payment);
    }
    let mut bills = Vec::new();
    for (bill_id, _) in &allocations {
        let row =
            read_bill(conn, bill_id)?.ok_or_else(|| format!("vendor_bill_not_found: {bill_id}"))?;
        bills.push(bill_shape(conn, &row)?);
    }
    let mut out = Map::new();
    out.insert("ok".to_string(), Value::Bool(true));
    out.insert("payments".to_string(), Value::Array(payments));
    out.insert("vendorBills".to_string(), Value::Array(bills));
    Ok(Value::Object(out))
}

fn void_payment_made(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    payment_id: &str,
) -> PResult<(Value, Value)> {
    let before: Option<PaymentRow> = conn
        .query_row(
            &format!("SELECT {PAYMENT_COLUMNS} FROM payments_made WHERE id = ?"),
            params![payment_id],
            payment_from_row,
        )
        .optional()
        .map_err(|error| sqlite_message(&error))?;
    let before = before.ok_or_else(|| format!("payment_not_found: {payment_id}"))?;
    if before.voided_at_utc.is_some() {
        return Err("payment_already_voided".to_string());
    }
    let bill = read_bill(conn, &before.applied_to_bill_id)?
        .ok_or_else(|| format!("vendor_bill_not_found: {}", before.applied_to_bill_id))?;
    if bill.status != "posted" && bill.status != "paid" {
        return Err(format!(
            "invalid_status_transition: {} → posted",
            bill.status
        ));
    }
    let actor = ctx_actor.map(str::to_string);
    let reverse_ts = commerce::system_entry_ts_utc(conn, "payment_made", payment_id)
        .map_err(|error| core_message(&error))?
        .unwrap_or(before.paid_at_utc);
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    accounting::assert_period_open(&transaction, reverse_ts).map_err(|error| error.to_string())?;
    commerce::reverse_system_entries_in_tx(
        &transaction,
        now,
        ctx_actor,
        "payment_made",
        payment_id,
        "payment_made_void",
        &format!("Void payment {payment_id}"),
    )
    .map_err(|error| error.to_string())?;
    guarded(
        &transaction,
        "UPDATE payments_made SET voided_at_utc = ? WHERE id = ? AND voided_at_utc IS NULL",
        vec![
            SqlValue::Integer(now),
            SqlValue::Text(payment_id.to_string()),
        ],
        "payment_made",
        payment_id,
    )?;
    sync_bill_paid_status(&transaction, &bill.id, now)?;
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;
    let payment = payment_shape(&read_payment(conn, payment_id)?);
    audit_row(
        conn,
        now,
        actor.as_deref(),
        "payment_made",
        payment_id,
        "update",
        Some(payment_shape(&before)),
        Some(payment.clone()),
    )?;
    let bill_row =
        read_bill(conn, &bill.id)?.ok_or_else(|| format!("vendor_bill_not_found: {}", bill.id))?;
    Ok((payment, bill_shape(conn, &bill_row)?))
}

fn list_bill_payments(conn: &Connection, bill_id: &str) -> PResult<Value> {
    let mut statement = conn
        .prepare(&format!(
            "SELECT {PAYMENT_COLUMNS} FROM payments_made WHERE applied_to_bill_id = ? \
             ORDER BY paid_at_utc ASC, rowid ASC"
        ))
        .map_err(|error| sqlite_message(&error))?;
    let rows = statement
        .query_map(params![bill_id], payment_from_row)
        .map_err(|error| sqlite_message(&error))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| sqlite_message(&error))?;
    Ok(Value::Array(rows.iter().map(payment_shape).collect()))
}

// ── Statement / aging / PDF ────────────────────────────────────────────

fn supplier_statement(conn: &Connection, payload: &Value) -> PResult<Value> {
    commerce::build_statement(
        conn,
        "supplier",
        &text(payload, "supplierId"),
        opt_int(payload, "from"),
        opt_int(payload, "to"),
    )
    .map_err(|error| core_message(&error))
}

fn ap_agings(conn: &Connection, payload: &Value, now: i64) -> PResult<Value> {
    let as_of = opt_int(payload, "asOf").unwrap_or(now);
    commerce::ap_agings(conn, as_of).map_err(|error| core_message(&error))
}

fn esc(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn value_text(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

fn generate_bill_pdf(
    conn: &Connection,
    exports_dir: Option<std::path::PathBuf>,
    bill_id: &str,
) -> PResult<Value> {
    let bill = match get_vendor_bill(conn, bill_id)? {
        Some(bill) => bill,
        None => {
            return Ok(json!({
                "ok": false,
                "reason": format!("vendor_bill_not_found: {bill_id}"),
            }))
        }
    };
    let lines = bill_lines_json(conn, bill_id)?;
    let supplier: Option<(String, String)> = conn
        .query_row(
            "SELECT code, name FROM suppliers WHERE id = ?",
            params![text(&bill, "supplierId")],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|error| sqlite_message(&error))?;
    let rows = lines
        .iter()
        .map(|line| {
            format!(
                "<tr>\n        <td>{}</td>\n        <td>{}</td>\n        <td>{}</td>\n        <td>{}</td>\n        <td style=\"text-align:right\">{}</td>\n      </tr>",
                esc(&value_text(line.get("itemId").unwrap_or(&Value::Null))),
                esc(&value_text(line.get("qty").unwrap_or(&Value::Null))),
                esc(&value_text(line.get("unitCost").unwrap_or(&Value::Null))),
                esc(&value_text(line.get("taxRate").unwrap_or(&Value::Null))),
                esc(&value_text(line.get("lineTotal").unwrap_or(&Value::Null)))
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    let title = bill
        .get("documentNumber")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| bill_id.to_string());
    let supplier_name = supplier
        .as_ref()
        .map(|(_, name)| name.clone())
        .unwrap_or_else(|| text(&bill, "supplierId"));
    let supplier_code = supplier.map(|(code, _)| code).unwrap_or_default();
    let fx_at = bill
        .get("fxRateLockedAt")
        .map(value_text)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "-".to_string());
    let due = bill
        .get("dueAtUtc")
        .map(value_text)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "-".to_string());
    let html = format!(
        "<!DOCTYPE html>
<html lang=\"en\">
<head>
<meta charset=\"utf-8\" />
<title>Vendor Bill {title_esc}</title>
<style>
  body {{ font-family: system-ui, sans-serif; max-width: 720px; margin: 2rem auto; color: #111; }}
  h1 {{ font-size: 1.4rem; margin-bottom: 0.25rem; }}
  .muted {{ color: #666; }}
  table {{ width: 100%; border-collapse: collapse; margin-top: 1rem; }}
  th, td {{ border: 1px solid #ccc; padding: 0.4rem 0.6rem; text-align: left; }}
  th {{ background: #f5f5f5; }}
  .totals {{ margin-top: 1rem; text-align: right; }}
  .totals div {{ padding: 0.15rem 0; }}
</style>
</head>
<body>
<h1>Vendor Bill</h1>
<div class=\"muted\">{title_esc}</div>
<div>Supplier: {supplier_name} ({supplier_code})</div>
<div>Currency: {currency} · FX locked: {fx_rate} @ {fx_at}</div>
<div>Status: {status} · Due: {due}</div>
<table>
<thead><tr><th>Item</th><th>Qty</th><th>Unit</th><th>Tax %</th><th style=\"text-align:right\">Total</th></tr></thead>
<tbody>
{rows}
</tbody>
</table>
<div class=\"totals\">
  <div>Subtotal: {subtotal}</div>
  <div>Tax: {tax}</div>
  <div><strong>Total: {total}</strong></div>
</div>
</body>
</html>",
        title_esc = esc(&title),
        supplier_name = esc(&supplier_name),
        supplier_code = esc(&supplier_code),
        currency = esc(&value_text(bill.get("currencyCode").unwrap_or(&Value::Null))),
        fx_rate = esc(&value_text(bill.get("fxRateLocked").unwrap_or(&Value::Null))),
        fx_at = esc(&fx_at),
        status = esc(&value_text(bill.get("status").unwrap_or(&Value::Null))),
        due = esc(&due),
        rows = rows,
        subtotal = esc(&value_text(bill.get("subtotal").unwrap_or(&Value::Null))),
        tax = esc(&value_text(bill.get("taxAmount").unwrap_or(&Value::Null))),
        total = esc(&value_text(bill.get("total").unwrap_or(&Value::Null))),
    );
    let Some(dir) = exports_dir else {
        return Ok(json!({ "ok": false, "reason": "data_dir_missing" }));
    };
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let path = dir.join(format!("vendor-bill-{bill_id}.html"));
    std::fs::write(&path, html).map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true, "path": path.to_string_lossy() }))
}

// ── Error mapping ───────────────────────────────────────────────────────

fn map_error(message: String) -> Value {
    if let Some(code) = crate::stock_lots::code_from_message(&message) {
        return json!({ "ok": false, "code": code, "message": message });
    }
    let lowered = message.to_lowercase();
    let code = if lowered.contains("period_closed") {
        "PURCHASING_PERIOD_CLOSED"
    } else if lowered.contains("fx_rate_missing") {
        "PURCHASING_FX_RATE_MISSING"
    } else if lowered.contains("vendor_bill_has_payments") {
        "PURCHASING_BILL_HAS_PAYMENTS"
    } else if lowered.contains("vendor_bill_has_debit_notes") {
        "PURCHASING_BILL_HAS_DEBIT_NOTES"
    } else if lowered.contains("not_draft") {
        "PURCHASING_NOT_DRAFT"
    } else if lowered.contains("qty_exceeds_returnable") {
        "PURCHASING_RETURN_QTY_EXCEEDED"
    } else if lowered.contains("insufficient_stock") {
        "PURCHASING_INSUFFICIENT_STOCK"
    } else if lowered.contains("overpayment") {
        "PURCHASING_OVERPAYMENT"
    } else if lowered.contains("invalid_status_transition") {
        "PURCHASING_INVALID_STATUS_TRANSITION"
    } else if lowered.contains("cannot void a paid bill") {
        "PURCHASING_BILL_VOIDED"
    } else if lowered.contains("vendor_bill_not_posted") {
        "PURCHASING_BILL_NOT_POSTED"
    } else if lowered.contains("not_found") || lowered.contains("vendor_bill_has_no_lines") {
        "PURCHASING_NOT_FOUND"
    } else {
        "PURCHASING_INVALID_INPUT"
    };
    json!({ "ok": false, "code": code, "message": message })
}

fn ok_with(key: &str, value: Value) -> Value {
    let mut map = Map::new();
    map.insert("ok".to_string(), Value::Bool(true));
    map.insert(key.to_string(), value);
    Value::Object(map)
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
    let result = match channel {
        "purchasing:createPurchaseOrder" => create_purchase_order(
            conn,
            now,
            ctx_actor,
            &CreatePurchaseOrderInput {
                supplier_id: text(payload, "supplierId"),
                currency_code: text(payload, "currencyCode"),
                issued_at_utc: opt_int(payload, "issuedAtUtc"),
                lines: payload
                    .get("lines")
                    .and_then(Value::as_array)
                    .map(|items| items.iter().map(po_line_input).collect()),
                subtotal: opt_text(payload, "subtotal"),
                total: opt_text(payload, "total"),
                fx_rate_locked_at: opt_int(payload, "fxRateLockedAt"),
                created_by_user_id: None,
                prices_include_tax: payload
                    .get("pricesIncludeTax")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            },
        )
        .map(|purchase_order| ok_with("purchaseOrder", purchase_order)),
        "purchasing:updatePurchaseOrderStatus" => update_purchase_order_status(
            conn,
            now,
            ctx_actor,
            &text(payload, "id"),
            &text(payload, "status"),
        )
        .map(|purchase_order| ok_with("purchaseOrder", purchase_order)),
        "purchasing:updatePurchaseOrder" => update_purchase_order(conn, now, ctx_actor, payload)
            .map(|purchase_order| ok_with("purchaseOrder", purchase_order)),
        "purchasing:deletePurchaseOrder" => {
            delete_purchase_order(conn, now, ctx_actor, &text(payload, "id"))
                .map(|_| json!({ "ok": true }))
        }
        "purchasing:getPurchaseOrder" => {
            let id = text(payload, "id");
            get_purchase_order(conn, &id).and_then(|found| match found {
                Some(purchase_order) => {
                    let lines = po_lines(conn, &id)?;
                    let open = order_progress::open_service_lines(conn, &PURCHASE, &id, &lines)
                        .map_err(|error| core_message(&error))?;
                    let mut out = json!({
                        "ok": true,
                        "purchaseOrder": purchase_order,
                        "lines": lines,
                    });
                    if let Some(open) = open {
                        out["openServiceLines"] = Value::Array(open);
                    }
                    Ok(out)
                }
                None => Err(format!("purchase_order_not_found: {id}")),
            })
        }
        "purchasing:listPurchaseOrders" => list_purchase_orders(conn, now, payload)
            .map(|purchase_orders| ok_with("purchaseOrders", purchase_orders)),
        "purchasing:createVendorBill" => create_vendor_bill(
            conn,
            now,
            ctx_actor,
            &CreateVendorBillInput {
                supplier_id: text(payload, "supplierId"),
                currency_code: text(payload, "currencyCode"),
                purchase_order_id: opt_text(payload, "purchaseOrderId"),
                fx_rate_locked: opt_text(payload, "fxRateLocked"),
                fx_rate_locked_at: opt_int(payload, "fxRateLockedAt"),
                lines: payload
                    .get("lines")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .map(|line| CreateVendorBillLineInput {
                                item_id: text(line, "itemId"),
                                qty: text(line, "qty"),
                                unit_cost: text(line, "unitCost"),
                                tax_rate: opt_text(line, "taxRate"),
                                tax_code_id: opt_text(line, "taxCodeId"),
                            })
                            .collect()
                    })
                    .unwrap_or_default(),
                issued_at_utc: opt_int(payload, "issuedAtUtc"),
                due_at_utc: opt_int(payload, "dueAtUtc"),
                created_by_user_id: None,
                prices_include_tax: payload
                    .get("pricesIncludeTax")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            },
        )
        .map(|vendor_bill| ok_with("vendorBill", vendor_bill)),
        "purchasing:updateVendorBill" => update_vendor_bill(conn, now, ctx_actor, payload)
            .map(|vendor_bill| ok_with("vendorBill", vendor_bill)),
        "purchasing:deleteVendorBill" => {
            delete_vendor_bill(conn, now, ctx_actor, &text(payload, "billId"))
                .map(|_| json!({ "ok": true }))
        }
        "purchasing:getVendorBill" => {
            let id = text(payload, "id");
            get_vendor_bill(conn, &id).and_then(|found| match found {
                Some(vendor_bill) => Ok(json!({
                    "ok": true,
                    "vendorBill": vendor_bill,
                    "lines": bill_lines_json(conn, &id)?,
                })),
                None => Err(format!("vendor_bill_not_found: {id}")),
            })
        }
        "purchasing:listVendorBills" => list_vendor_bills(conn, now, payload)
            .map(|vendor_bills| ok_with("vendorBills", vendor_bills)),
        "purchasing:postVendorBill" => {
            post_vendor_bill(conn, now, ctx_actor, &text(payload, "billId"))
                .map(|vendor_bill| ok_with("vendorBill", vendor_bill))
        }
        "purchasing:voidVendorBill" => {
            void_vendor_bill(conn, now, ctx_actor, &text(payload, "billId"))
                .map(|vendor_bill| ok_with("vendorBill", vendor_bill))
        }
        "purchasing:recordPaymentMade" => {
            record_payment_made(conn, now, ctx_actor, payload).map(|(payment, vendor_bill)| {
                let mut map = Map::new();
                map.insert("ok".to_string(), Value::Bool(true));
                map.insert("payment".to_string(), payment);
                map.insert("vendorBill".to_string(), vendor_bill);
                Value::Object(map)
            })
        }
        "purchasing:voidPaymentMade" => {
            void_payment_made(conn, now, ctx_actor, &text(payload, "paymentId")).map(
                |(payment, vendor_bill)| {
                    let mut map = Map::new();
                    map.insert("ok".to_string(), Value::Bool(true));
                    map.insert("payment".to_string(), payment);
                    map.insert("vendorBill".to_string(), vendor_bill);
                    Value::Object(map)
                },
            )
        }
        "purchasing:recordSupplierPayment" => {
            record_supplier_payment(conn, now, ctx_actor, payload).map(|value| match value {
                Value::Object(mut map) => {
                    map.insert("ok".to_string(), Value::Bool(true));
                    Value::Object(map)
                }
                other => other,
            })
        }
        "purchasing:listOpenBills" => list_open_bills(conn, &text(payload, "supplierId"))
            .map(|vendor_bills| ok_with("vendorBills", vendor_bills)),
        "purchasing:listBillPayments" => list_bill_payments(conn, &text(payload, "billId"))
            .map(|payments| ok_with("payments", payments)),
        "purchasing:getSupplierStatement" => {
            supplier_statement(conn, payload).map(|statement| ok_with("statement", statement))
        }
        "purchasing:getAPAgings" => {
            ap_agings(conn, payload, now).map(|aging| ok_with("aging", aging))
        }
        "purchasing:generateBillPdf" => {
            generate_bill_pdf(conn, core.exports_dir(), &text(payload, "billId"))
        }
        other if other.starts_with("purchasing:") => {
            debit_notes::handle(conn, now, ctx_actor, other, payload)
        }
        _ => return guard::internal_error("not wired"),
    };
    match result {
        Ok(value) => value,
        Err(message) => map_error(message),
    }
}

#[cfg(test)]
mod document_post_rollback {
    use super::*;
    use crate::sales::post_invoice;

    const ITEM: &str = "item-rollback";
    const ITEM_PO: &str = "item-purchase-rollback";
    const INVOICE: &str = "invoice-rollback";
    const BILL: &str = "bill-rollback";
    const SUPPLIER: &str = "supplier-rollback";
    const WAREHOUSE: &str = "wh-main";
    const NOW: i64 = 1_700_000_000;

    fn conn() -> Connection {
        let conn = Connection::open_in_memory().expect("open memory db");
        conn.execute_batch(
            "CREATE TABLE customers (id TEXT PRIMARY KEY, name TEXT);
            CREATE TABLE sales_invoices (
                id TEXT PRIMARY KEY,
                document_number TEXT,
                customer_id TEXT NOT NULL,
                sales_order_id TEXT,
                sales_quote_id TEXT,
                delivery_order_id TEXT,
                currency_code TEXT NOT NULL,
                fx_rate_locked_at INTEGER,
                fx_rate_locked TEXT NOT NULL,
                subtotal TEXT NOT NULL,
                tax_amount TEXT NOT NULL,
                total TEXT NOT NULL,
                status TEXT NOT NULL,
                issued_at_utc INTEGER,
                posted_at_utc INTEGER,
                due_at_utc INTEGER,
                voided_at_utc INTEGER,
                deleted_at INTEGER,
                prices_include_tax INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE sales_invoice_lines (
                id TEXT PRIMARY KEY,
                sales_invoice_id TEXT NOT NULL,
                item_id TEXT NOT NULL,
                qty TEXT NOT NULL,
                unit_price TEXT NOT NULL,
                line_total TEXT NOT NULL,
                tax_rate TEXT NOT NULL,
                tax_code_id TEXT,
                currency_code TEXT NOT NULL,
                fx_rate_locked_at INTEGER
            );
            CREATE TABLE items (
                id TEXT PRIMARY KEY,
                sku TEXT,
                name TEXT,
                uom TEXT,
                default_cost TEXT NOT NULL,
                sell_price TEXT NOT NULL,
                min_qty TEXT NOT NULL,
                is_active INTEGER NOT NULL,
                efaktur_opt TEXT,
                efaktur_code TEXT,
                efaktur_unit TEXT,
                item_type TEXT NOT NULL,
                expense_account_id TEXT,
                barcode TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                deleted_at INTEGER
            );
            CREATE TABLE stock_levels (
                item_id TEXT NOT NULL,
                warehouse_id TEXT NOT NULL,
                qty TEXT NOT NULL,
                avg_cost TEXT NOT NULL,
                PRIMARY KEY (item_id, warehouse_id)
            );
            CREATE TABLE stock_movements (
                id TEXT PRIMARY KEY,
                ts_utc INTEGER NOT NULL,
                item_id TEXT NOT NULL,
                warehouse_id TEXT NOT NULL,
                qty_in TEXT NOT NULL,
                qty_out TEXT NOT NULL,
                unit_cost TEXT NOT NULL,
                ref_type TEXT,
                ref_id TEXT,
                created_by_user_id TEXT
            );
            CREATE TABLE warehouses (id TEXT PRIMARY KEY, code TEXT, name TEXT, is_default INTEGER);
            CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
            CREATE TABLE chart_of_accounts (
                id TEXT PRIMARY KEY,
                code TEXT NOT NULL UNIQUE,
                name TEXT NOT NULL,
                type TEXT NOT NULL,
                parent_id TEXT,
                is_active INTEGER NOT NULL DEFAULT 1,
                created_by_user_id TEXT,
                created_at INTEGER,
                updated_at INTEGER
            );
            CREATE TABLE audit_log (
                id TEXT PRIMARY KEY,
                actor_user_id TEXT,
                entity TEXT,
                entity_id TEXT,
                action TEXT,
                before_json TEXT,
                after_json TEXT,
                ts_utc INTEGER,
                prev_hash TEXT,
                row_hash TEXT
            );
            CREATE TABLE suppliers (id TEXT PRIMARY KEY, name TEXT);
            CREATE TABLE vendor_bills (
                id TEXT PRIMARY KEY,
                document_number TEXT,
                supplier_id TEXT NOT NULL,
                purchase_order_id TEXT,
                goods_receipt_id TEXT,
                currency_code TEXT NOT NULL,
                fx_rate_locked_at INTEGER,
                fx_rate_locked TEXT NOT NULL,
                subtotal TEXT NOT NULL,
                tax_amount TEXT NOT NULL,
                total TEXT NOT NULL,
                status TEXT NOT NULL,
                issued_at_utc INTEGER,
                posted_at_utc INTEGER,
                due_at_utc INTEGER,
                voided_at_utc INTEGER,
                deleted_at INTEGER,
                prices_include_tax INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE vendor_bill_lines (
                id TEXT PRIMARY KEY,
                vendor_bill_id TEXT NOT NULL,
                item_id TEXT NOT NULL,
                qty TEXT NOT NULL,
                unit_cost TEXT NOT NULL,
                line_total TEXT NOT NULL,
                tax_rate TEXT NOT NULL,
                tax_code_id TEXT,
                currency_code TEXT NOT NULL,
                fx_rate_locked_at INTEGER
            );
            CREATE TABLE currencies (code TEXT PRIMARY KEY);
            CREATE TABLE journal_entries (
                id TEXT PRIMARY KEY,
                ts_utc INTEGER NOT NULL,
                memo TEXT NOT NULL,
                ref_type TEXT,
                ref_id TEXT,
                posted_by_user_id TEXT,
                deleted_at INTEGER,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE journal_entry_lines (
                id TEXT PRIMARY KEY,
                journal_entry_id TEXT NOT NULL,
                account_id TEXT NOT NULL,
                debit TEXT NOT NULL,
                credit TEXT NOT NULL,
                currency_code TEXT NOT NULL,
                fx_rate_locked TEXT NOT NULL,
                original_currency_code TEXT,
                original_amount TEXT,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE item_stock_settings (
                item_id TEXT PRIMARY KEY,
                tracking TEXT NOT NULL DEFAULT 'none',
                preferred_supplier_id TEXT,
                weight_kg TEXT,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE stock_lots (
                id TEXT PRIMARY KEY,
                item_id TEXT NOT NULL,
                lot_no TEXT NOT NULL,
                expiry_date TEXT,
                mfg_date TEXT,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE stock_lot_levels (
                lot_id TEXT NOT NULL,
                warehouse_id TEXT NOT NULL,
                qty TEXT NOT NULL,
                PRIMARY KEY (lot_id, warehouse_id)
            );
            CREATE TABLE stock_movement_lots (
                movement_id TEXT NOT NULL,
                lot_id TEXT NOT NULL,
                qty TEXT NOT NULL,
                PRIMARY KEY (movement_id, lot_id)
            );
            CREATE TABLE document_line_lots (
                id TEXT PRIMARY KEY,
                doc_type TEXT NOT NULL,
                doc_id TEXT NOT NULL,
                line_id TEXT NOT NULL,
                lot_no TEXT NOT NULL,
                qty TEXT NOT NULL,
                expiry_date TEXT,
                mfg_date TEXT,
                sort_order INTEGER NOT NULL
            );",
        )
        .expect("schema");

        conn.execute(
            "INSERT INTO customers (id, name) VALUES ('cust-1', 'Customer')",
            [],
        )
        .expect("customer");
        conn.execute(
            "INSERT INTO chart_of_accounts (id, code, name, type, is_active)
             VALUES ('acct-ar', '1200', 'AR', 'asset', 1),
                    ('acct-inventory', '1300', 'Inventory', 'asset', 1),
                    ('acct-tax', '1400', 'Tax', 'asset', 1),
                    ('acct-ap', '2100', 'AP', 'liability', 1),
                    ('acct-revenue', '4100', 'Revenue', 'revenue', 0)",
            [],
        )
        .expect("accounts");
        conn.execute("INSERT INTO currencies (code) VALUES ('IDR')", [])
            .expect("currency");
        conn.execute(
            "INSERT INTO warehouses (id, code, name, is_default)
             VALUES (?1, 'MAIN', 'Main Warehouse', 1)",
            params![WAREHOUSE],
        )
        .expect("warehouse");
        conn.execute(
            "INSERT INTO items (id, sku, name, uom, default_cost, sell_price, min_qty,
                is_active, item_type, created_at, updated_at)
             VALUES (?1, 'SKU-1', 'Item', 'pcs', '5.0000', '10.0000', '0.0000',
                1, 'stock', ?2, ?2)",
            params![ITEM, NOW],
        )
        .expect("item");
        conn.execute(
            "INSERT INTO stock_levels (item_id, warehouse_id, qty, avg_cost)
             VALUES (?1, ?2, '10.0000', '5.0000')",
            params![ITEM, WAREHOUSE],
        )
        .expect("stock level");
        conn.execute(
            "INSERT INTO sales_invoices (id, document_number, customer_id, currency_code,
                fx_rate_locked, subtotal, tax_amount, total, status, issued_at_utc,
                created_at, updated_at)
             VALUES (?1, 'INV-1', 'cust-1', 'IDR', '1', '200.0000', '0.0000', '200.0000',
                'draft', ?2, ?2, ?2)",
            params![INVOICE, NOW],
        )
        .expect("invoice");
        conn.execute(
            "INSERT INTO sales_invoice_lines (id, sales_invoice_id, item_id, qty, unit_price,
                line_total, tax_rate, currency_code)
             VALUES ('line-1', ?1, ?2, '2.0000', '100.0000', '200.0000', '0', 'IDR')",
            params![INVOICE, ITEM],
        )
        .expect("invoice line");
        conn
    }

    #[test]
    fn a_journal_refusal_rolls_back_the_stock_move() {
        let conn = conn();
        let error = post_invoice(&conn, NOW, None, &json!({ "invoiceId": INVOICE }))
            .expect_err("an inactive revenue account must refuse the post");
        assert!(
            error.to_string().contains("account_inactive: acct-revenue"),
            "unexpected error: {error}"
        );

        let movements = inventory::stock_movement_count(&conn)
            .map_err(|error| error.message().to_string())
            .expect("movement count");
        assert_eq!(movements, 0, "the issue must roll back with the journal");

        let (qty, avg_cost): (String, String) = conn
            .query_row(
                "SELECT qty, avg_cost FROM stock_levels WHERE item_id = ?1",
                params![ITEM],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("stock level");
        assert_eq!((qty.as_str(), avg_cost.as_str()), ("10.0000", "5.0000"));

        let status: String = conn
            .query_row(
                "SELECT status FROM sales_invoices WHERE id = ?1",
                params![INVOICE],
                |row| row.get(0),
            )
            .expect("invoice status");
        assert_eq!(status, "draft");
    }

    #[test]
    fn a_vendor_bill_journal_failure_rolls_back_the_stock_receipt() {
        let conn = conn();
        conn.execute(
            "INSERT INTO suppliers (id, name) VALUES (?1, 'Supplier')",
            params![SUPPLIER],
        )
        .expect("supplier");
        conn.execute(
            "INSERT INTO items (id, sku, name, uom, default_cost, sell_price, min_qty,
                is_active, item_type, created_at, updated_at)
             VALUES (?1, 'SKU-PO', 'Purchase item', 'pcs', '100.0000', '0.0000', '0.0000',
                1, 'stock', ?2, ?2)",
            params![ITEM_PO, NOW],
        )
        .expect("purchase item");
        conn.execute(
            "INSERT INTO vendor_bills (id, document_number, supplier_id, currency_code,
                fx_rate_locked, subtotal, tax_amount, total, status, issued_at_utc,
                created_at, updated_at)
             VALUES (?1, 'BILL-1', ?2, 'IDR', '1', '200.0000', '0.0000', '200.0000',
                'draft', ?3, ?3, ?3)",
            params![BILL, SUPPLIER, NOW],
        )
        .expect("vendor bill");
        conn.execute(
            "INSERT INTO vendor_bill_lines (id, vendor_bill_id, item_id, qty, unit_cost,
                line_total, tax_rate, currency_code)
             VALUES ('bill-line-1', ?1, ?2, '2.0000', '100.0000', '200.0000', '0', 'IDR')",
            params![BILL, ITEM_PO],
        )
        .expect("vendor bill line");
        conn.execute_batch(
            "CREATE TRIGGER row21_fail_journal BEFORE INSERT ON journal_entries
             BEGIN SELECT RAISE(ABORT, 'row21 boom'); END;",
        )
        .expect("trigger");

        // The post opens its one document transaction, receives the stock,
        // flips the bill and only then inserts the journal. The trigger aborts
        // that insert, so the whole transaction (stock included) must roll back.
        let error = post_vendor_bill(&conn, NOW, None, BILL)
            .expect_err("the journal trigger must refuse the vendor bill post");
        assert!(error.contains("row21 boom"), "unexpected error: {error}");

        let movements = inventory::stock_movement_count(&conn)
            .map_err(|error| error.message().to_string())
            .expect("movement count");
        assert_eq!(movements, 0, "the receipt must roll back with the journal");

        let levels: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM stock_levels WHERE item_id = ?1",
                params![ITEM_PO],
                |row| row.get(0),
            )
            .expect("stock level count");
        assert_eq!(levels, 0, "the stock level must roll back too");

        let status: String = conn
            .query_row(
                "SELECT status FROM vendor_bills WHERE id = ?1",
                params![BILL],
                |row| row.get(0),
            )
            .expect("bill status");
        assert_eq!(status, "draft");
    }

    #[test]
    fn a_fresh_chart_seed_rolls_back_with_the_vendor_bill() {
        let conn = conn();
        conn.execute("DELETE FROM chart_of_accounts", [])
            .expect("clear chart");
        conn.execute("DELETE FROM warehouses", [])
            .expect("clear warehouses");
        conn.execute(
            "INSERT INTO suppliers (id, name) VALUES (?1, 'Supplier')",
            params![SUPPLIER],
        )
        .expect("supplier");
        conn.execute(
            "INSERT INTO items (id, sku, name, uom, default_cost, sell_price, min_qty,
                is_active, item_type, created_at, updated_at)
             VALUES (?1, 'SKU-FRESH', 'Fresh chart item', 'pcs', '100.0000', '0.0000', '0.0000',
                1, 'stock', ?2, ?2)",
            params![ITEM_PO, NOW],
        )
        .expect("purchase item");
        conn.execute(
            "INSERT INTO vendor_bills (id, document_number, supplier_id, currency_code,
                fx_rate_locked, subtotal, tax_amount, total, status, issued_at_utc,
                created_at, updated_at)
             VALUES (?1, 'BILL-1', ?2, 'IDR', '1', '200.0000', '0.0000', '200.0000',
                'draft', ?3, ?3, ?3)",
            params![BILL, SUPPLIER, NOW],
        )
        .expect("vendor bill");
        conn.execute(
            "INSERT INTO vendor_bill_lines (id, vendor_bill_id, item_id, qty, unit_cost,
                line_total, tax_rate, currency_code)
             VALUES ('bill-line-1', ?1, ?2, '2.0000', '100.0000', '200.0000', '0', 'IDR')",
            params![BILL, ITEM_PO],
        )
        .expect("vendor bill line");
        conn.execute_batch(
            "CREATE TRIGGER row23_fail_journal BEFORE INSERT ON journal_entries
             BEGIN SELECT RAISE(ABORT, 'row23 boom'); END;",
        )
        .expect("trigger");

        let error = post_vendor_bill(&conn, NOW, None, BILL)
            .expect_err("the journal trigger must refuse the vendor bill post");
        assert!(error.contains("row23 boom"), "unexpected error: {error}");

        let accounts: i64 = conn
            .query_row("SELECT COUNT(*) FROM chart_of_accounts", [], |row| {
                row.get(0)
            })
            .expect("account count");
        assert_eq!(
            accounts, 0,
            "the lazily seeded chart accounts must roll back"
        );

        let warehouses: i64 = conn
            .query_row("SELECT COUNT(*) FROM warehouses", [], |row| row.get(0))
            .expect("warehouse count");
        assert_eq!(warehouses, 0, "the default warehouse seed must roll back");

        let status: String = conn
            .query_row(
                "SELECT status FROM vendor_bills WHERE id = ?1",
                params![BILL],
                |row| row.get(0),
            )
            .expect("bill status");
        assert_eq!(status, "draft", "the bill must stay a draft");
    }
}
