//! `sales:*` channel handlers (TODO 12).
//!
//! Mirrors `src/main/sales/{service,credit-notes,statement,gl}.ts` and
//! `src/main/ipc/sales-handler.ts`: quotes, orders, invoices, payments,
//! receipts, credit notes, AR agings and customer statements. Every write
//! runs in one transaction (sequence allocation included) and books its
//! journal through [`accounting::insert_journal_entry_in_tx`].
//!
//! Stock movements join the document transaction through the inventory
//! in-transaction helpers, so the invoice or credit note, its journal, its
//! status flip and the stock movement commit or roll back together.

mod credit_notes;
mod invoicing;
mod payments;
mod pdf;

use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use rust_decimal::Decimal;
use serde_json::{json, Value};

use crate::accounting::{self, LedgerError};
use crate::audit::{self, Entry};
use crate::commerce;
use crate::dispatch::Core;
use crate::error::CoreError;
use crate::inventory;
use crate::jsfmt;
use crate::masters;
use crate::money;
use crate::order_progress::{self, SALES};
use crate::region;
use crate::sequences;
use crate::taxes;

#[allow(unused_imports)]
pub(crate) use invoicing::{
    create_delivery_invoice_in_tx, create_invoice, create_invoice_in_tx, get_invoice, post_invoice,
    post_invoice_in_tx, read_invoice_row, record_payment, record_payment_in_tx, record_withholding,
    InvoiceRow,
};
#[allow(unused_imports)]
pub(crate) use invoicing::{
    delete_invoice, get_invoice_lines, list_invoice_payments, list_invoices, list_open_invoices,
    update_invoice, void_invoice, void_payment,
};
pub(crate) use pdf::generate_invoice_pdf;

pub(crate) const UNLIMITED_ROWS: i64 = -1;
const SECONDS_PER_DAY: i64 = 86_400;

/// System account codes (`accounting/service.ts#SYSTEM_ACCOUNT_CODES`).
pub(crate) const AR: &str = "1200";
pub(crate) const INVENTORY: &str = "1300";
pub(crate) const PPN_KELUARAN: &str = "2200";
pub(crate) const REVENUE: &str = "4100";
pub(crate) const SALES_RETURNS: &str = "4200";
pub(crate) const COGS: &str = "5100";
pub(crate) const DELIVERED_NOT_INVOICED: &str = "1310";
pub(crate) const WITHHOLDING_PPH23_ACCOUNT: &str = "1420";
pub(crate) const WITHHOLDING_PPH42_ACCOUNT: &str = "5810";

const QUOTE_SELECT: &str = "d.id, d.document_number, d.customer_id, p.name AS customer_name, \
     d.currency_code, d.fx_rate_locked_at, d.subtotal, d.tax_amount, d.total, d.status, \
     d.issued_at_utc, d.created_at, d.updated_at, d.deleted_at, d.prices_include_tax";
const ORDER_SELECT: &str = QUOTE_SELECT;
const QUOTE_FROM: &str = "sales_quotes d LEFT JOIN customers p ON p.id = d.customer_id";
const ORDER_FROM: &str = "sales_orders d LEFT JOIN customers p ON p.id = d.customer_id";
const DOC_LINE_COLUMNS: &str =
    "id, item_id, description, qty, unit_price, tax_rate, tax_code_id, line_total";

pub(crate) const INVOICE_SELECT: &str = "d.id, d.document_number, d.customer_id, \
     p.name AS customer_name, d.sales_order_id, d.sales_quote_id, d.currency_code, \
     d.fx_rate_locked_at, d.fx_rate_locked, d.subtotal, d.tax_amount, d.total, d.status, \
     d.issued_at_utc, d.posted_at_utc, d.due_at_utc, d.voided_at_utc, d.deleted_at, \
     d.created_at, d.updated_at, d.prices_include_tax, d.delivery_order_id";
pub(crate) const INVOICE_FROM: &str =
    "sales_invoices d LEFT JOIN customers p ON p.id = d.customer_id";
pub(crate) const INVOICE_LINE_COLUMNS: &str = "id, sales_invoice_id, item_id, qty, unit_price, \
     line_total, tax_rate, tax_code_id, currency_code, fx_rate_locked_at";
pub(crate) const PAYMENT_COLUMNS: &str = "id, customer_id, currency_code, amount, amount_base, \
     applied_to_invoice_id, paid_at_utc, method, reference, cash_account_code, voided_at_utc";

// ── Errors ──────────────────────────────────────────────────────────────

/// Anything a sales handler can refuse with. `Display` is the TypeScript
/// error message; `sales_error` then maps it to the envelope code.
pub(crate) enum Failure {
    Plain(String),
    Ledger(LedgerError),
}

impl Failure {
    pub(crate) fn plain(message: impl Into<String>) -> Failure {
        Failure::Plain(message.into())
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Failure::Plain(message) => f.write_str(message),
            Failure::Ledger(error) => error.fmt(f),
        }
    }
}

impl From<LedgerError> for Failure {
    fn from(error: LedgerError) -> Failure {
        Failure::Ledger(error)
    }
}

impl From<CoreError> for Failure {
    fn from(error: CoreError) -> Failure {
        match error {
            CoreError::Sqlite(inner) => Failure::Plain(sqlite_message(&inner)),
            other => Failure::Plain(other.to_string()),
        }
    }
}

pub(crate) fn sqlite_message(error: &rusqlite::Error) -> String {
    match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) => message.clone(),
        other => other.to_string(),
    }
}

impl From<rusqlite::Error> for Failure {
    fn from(error: rusqlite::Error) -> Failure {
        Failure::Plain(sqlite_message(&error))
    }
}

/// An inventory refusal keeps its exact message; `sales_error` classifies it.
pub(crate) fn stock_error(error: inventory::InvError) -> Failure {
    Failure::Plain(error.message().to_string())
}

pub(crate) type SalesResult<T> = Result<T, Failure>;

/// `sales-handler.ts#toSalesError`: fixed order, case-insensitive.
pub(crate) fn sales_error(message: &str) -> Value {
    let lower = message.to_lowercase();
    let code = if lower.contains("period_closed") {
        "SALES_PERIOD_CLOSED"
    } else if lower.contains("fx_rate_missing") {
        "SALES_FX_RATE_MISSING"
    } else if lower.contains("invoice_has_payments") {
        "SALES_INVOICE_HAS_PAYMENTS"
    } else if lower.contains("invoice_has_credit_notes") {
        "SALES_INVOICE_HAS_CREDIT_NOTES"
    } else if lower.contains("not_draft") {
        "SALES_NOT_DRAFT"
    } else if lower.contains("qty_exceeds_returnable") {
        "SALES_RETURN_QTY_EXCEEDED"
    } else if lower.contains("insufficient_stock") {
        "SALES_INSUFFICIENT_STOCK"
    } else if lower.contains("overpayment") {
        "SALES_OVERPAYMENT"
    } else if lower.contains("invalid_status_transition") {
        "SALES_INVALID_STATUS_TRANSITION"
    } else if lower.contains("cannot void a paid invoice") {
        "SALES_INVOICE_VOIDED"
    } else if lower.contains("invoice_not_posted") {
        "SALES_INVOICE_NOT_POSTED"
    } else if lower.contains("not_found") || lower.contains("invoice_has_no_lines") {
        "SALES_NOT_FOUND"
    } else {
        "SALES_INVALID_INPUT"
    };
    json!({ "ok": false, "code": code, "message": message })
}

pub(crate) fn failure_envelope(error: Failure) -> Value {
    let message = error.to_string();
    if let Some(code) = crate::stock_lots::code_from_message(&message) {
        return json!({ "ok": false, "code": code, "message": message });
    }
    sales_error(&message)
}

/// Run a fallible handler body, mapping refusals like the TypeScript guard.
fn guarded(result: SalesResult<Value>) -> Value {
    match result {
        Ok(value) => value,
        Err(error) => failure_envelope(error),
    }
}

fn internal(error: Failure) -> Value {
    crate::guard::internal_error(&error.to_string())
}

// ── Decimal helpers ─────────────────────────────────────────────────────

pub(crate) fn rs20(value: Decimal) -> Decimal {
    jsfmt::round_significant(&value, 20)
}

pub(crate) fn d_add(left: Decimal, right: Decimal) -> SalesResult<Decimal> {
    left.checked_add(right)
        .map(rs20)
        .ok_or_else(|| Failure::plain("[DecimalError] overflow"))
}

pub(crate) fn d_sub(left: Decimal, right: Decimal) -> SalesResult<Decimal> {
    left.checked_sub(right)
        .map(rs20)
        .ok_or_else(|| Failure::plain("[DecimalError] overflow"))
}

pub(crate) fn d_mul(left: Decimal, right: Decimal) -> SalesResult<Decimal> {
    left.checked_mul(right)
        .map(rs20)
        .ok_or_else(|| Failure::plain("[DecimalError] overflow"))
}

pub(crate) fn d_div(left: Decimal, right: Decimal) -> SalesResult<Decimal> {
    left.checked_div(right)
        .map(rs20)
        .ok_or_else(|| Failure::plain("[DecimalError] overflow"))
}

pub(crate) fn parse_decimal(raw: &str) -> SalesResult<Decimal> {
    jsfmt::parse_decimal(raw)
        .map_err(|_| Failure::plain(format!("[DecimalError] Invalid argument: {raw}")))
}

/// decimal.js `isNegative()`: a leading minus counts, `-0` included.
pub(crate) fn is_negative_text(raw: &str) -> bool {
    raw.trim_start().starts_with('-')
}

pub(crate) fn money_str(value: &Decimal) -> String {
    money::money(value)
}

pub(crate) fn to_fixed(value: &Decimal, dp: u32) -> String {
    jsfmt::to_fixed(value, dp)
}

// ── Payload helpers ─────────────────────────────────────────────────────

pub(crate) fn opt_str<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload.get(key).and_then(Value::as_str)
}

pub(crate) fn req_str<'a>(payload: &'a Value, key: &str) -> SalesResult<&'a str> {
    opt_str(payload, key).ok_or_else(|| Failure::plain(format!("{key}: required")))
}

pub(crate) fn opt_i64(payload: &Value, key: &str) -> Option<i64> {
    payload.get(key).and_then(Value::as_i64)
}

pub(crate) fn req_i64(payload: &Value, key: &str) -> SalesResult<i64> {
    opt_i64(payload, key).ok_or_else(|| Failure::plain(format!("{key}: required")))
}

pub(crate) fn opt_bool(payload: &Value, key: &str) -> bool {
    payload.get(key).and_then(Value::as_bool).unwrap_or(false)
}

// ── List filters (`sales/gl.ts#buildDocFilter`) ─────────────────────────

#[derive(Default)]
pub(crate) struct ListOptions {
    pub limit: Option<i64>,
    pub offset: Option<i64>,
    pub status: Option<Vec<String>>,
    pub customer_id: Option<String>,
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub overdue_only: bool,
    pub search: Option<String>,
}

pub(crate) fn list_options(payload: &Value) -> ListOptions {
    let status = payload
        .get("status")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect::<Vec<_>>()
        });
    ListOptions {
        limit: opt_i64(payload, "limit"),
        offset: opt_i64(payload, "offset"),
        status,
        customer_id: opt_str(payload, "customerId").map(str::to_string),
        from: opt_i64(payload, "from"),
        to: opt_i64(payload, "to"),
        overdue_only: opt_bool(payload, "overdueOnly"),
        search: opt_str(payload, "search").map(str::to_string),
    }
}

/// Map the sales list payload onto the shared `commerce::DocListFilter`.
fn doc_filter(options: &ListOptions) -> commerce::DocListFilter {
    commerce::DocListFilter {
        status: options.status.clone().unwrap_or_default(),
        party_id: options.customer_id.clone(),
        from: options.from,
        to: options.to,
        overdue_only: options.overdue_only,
        search: options.search.clone(),
    }
}

fn page_params(options: &ListOptions) -> (i64, i64) {
    (
        options.limit.unwrap_or(UNLIMITED_ROWS),
        options.offset.unwrap_or(0),
    )
}

// ── Quotes and orders ───────────────────────────────────────────────────

struct QuoteRow {
    id: String,
    document_number: Option<String>,
    customer_id: String,
    customer_name: Option<String>,
    currency_code: String,
    fx_rate_locked_at: Option<i64>,
    subtotal: String,
    tax_amount: String,
    total: String,
    status: String,
    issued_at_utc: Option<i64>,
    created_at: i64,
    updated_at: i64,
    deleted_at: Option<i64>,
    prices_include_tax: i64,
}

fn read_quote_row(conn: &Connection, id: &str) -> SalesResult<Option<QuoteRow>> {
    Ok(conn
        .query_row(
            &format!("SELECT {QUOTE_SELECT} FROM {QUOTE_FROM} WHERE d.id = ?"),
            params![id],
            read_quote_row_inner,
        )
        .optional()?)
}

fn read_order_row(conn: &Connection, id: &str) -> SalesResult<Option<QuoteRow>> {
    Ok(conn
        .query_row(
            &format!("SELECT {ORDER_SELECT} FROM {ORDER_FROM} WHERE d.id = ?"),
            params![id],
            read_quote_row_inner,
        )
        .optional()?)
}

fn read_quote_row_inner(row: &rusqlite::Row<'_>) -> rusqlite::Result<QuoteRow> {
    Ok(QuoteRow {
        id: row.get(0)?,
        document_number: row.get(1)?,
        customer_id: row.get(2)?,
        customer_name: row.get(3)?,
        currency_code: row.get(4)?,
        fx_rate_locked_at: row.get(5)?,
        subtotal: row.get(6)?,
        tax_amount: row.get(7)?,
        total: row.get(8)?,
        status: row.get(9)?,
        issued_at_utc: row.get(10)?,
        created_at: row.get(11)?,
        updated_at: row.get(12)?,
        deleted_at: row.get(13)?,
        prices_include_tax: row.get(14)?,
    })
}

/// Rebuild an object with `pricesIncludeTax: true` right after `taxAmount`.
fn with_prices_include_tax(shape: Value, flag: i64) -> Value {
    if flag != 1 {
        return shape;
    }
    let Value::Object(map) = shape else {
        return shape;
    };
    let mut out = serde_json::Map::new();
    for (key, value) in map {
        let after = key == "taxAmount";
        out.insert(key, value);
        if after {
            out.insert("pricesIncludeTax".to_string(), Value::Bool(true));
        }
    }
    Value::Object(out)
}

fn quote_shape(row: &QuoteRow) -> Value {
    with_prices_include_tax(
        json!({
            "id": row.id,
            "documentNumber": row.document_number,
            "customerId": row.customer_id,
            "customerName": row.customer_name,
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

fn order_shape(row: &QuoteRow) -> Value {
    quote_shape(row)
}

/// `order_shape` plus `progress` while a confirmed order is part-way through
/// its delivery notes; absent before the first and once it is invoiced.
fn order_shape_with_progress(conn: &Connection, row: &QuoteRow) -> SalesResult<Value> {
    let mut shape = order_shape(row);
    if row.status == "confirmed" {
        if let Some(progress) = order_progress::progress(conn, &SALES, &row.id)? {
            shape["progress"] = json!(progress);
        }
    }
    Ok(shape)
}

#[derive(Clone)]
pub(crate) struct DocLineInput {
    pub item_id: Option<String>,
    pub description: String,
    pub qty: String,
    pub unit_price: String,
    pub tax_rate: String,
    pub tax_code_id: Option<String>,
    pub tax_key: Option<String>,
}

fn doc_line_inputs(payload: &Value) -> Option<Vec<DocLineInput>> {
    payload.get("lines").and_then(Value::as_array).map(|items| {
        items
            .iter()
            .map(|item| DocLineInput {
                item_id: item
                    .get("itemId")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                description: item
                    .get("description")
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
                    .unwrap_or("0")
                    .to_string(),
                tax_code_id: item
                    .get("taxCodeId")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                tax_key: None,
            })
            .collect()
    })
}

/// Resolve every line's `taxCodeId` (design D5): a code wins over the
/// payload rate; unknown / inactive / withholding / wrong kind →
/// `invalid_tax_code: <id>` before anything is written.
pub(crate) fn resolve_doc_tax_lines(
    conn: &Connection,
    lines: Vec<DocLineInput>,
    side: &str,
) -> SalesResult<Vec<DocLineInput>> {
    lines
        .into_iter()
        .map(|mut line| -> SalesResult<DocLineInput> {
            let rate = line.tax_rate.clone();
            let resolved = taxes::resolve_line_tax_code(
                conn,
                line.tax_code_id.as_deref(),
                if rate.is_empty() {
                    None
                } else {
                    Some(rate.as_str())
                },
                side,
            )
            .map_err(Failure::from)?;
            line.tax_code_id = resolved.tax_code_id;
            line.tax_key = resolved.tax_key;
            line.tax_rate = resolved.tax_rate;
            Ok(line)
        })
        .collect()
}

fn doc_lines_json(
    conn: &Connection,
    table: &str,
    parent_column: &str,
    id: &str,
) -> SalesResult<Value> {
    let mut statement = conn.prepare(&format!(
        "SELECT {DOC_LINE_COLUMNS} FROM {table} WHERE {parent_column} = ? ORDER BY sort_order ASC"
    ))?;
    let rows = statement.query_map(params![id], |row| {
        let mut map = serde_json::Map::new();
        map.insert("id".to_string(), Value::String(row.get::<_, String>(0)?));
        map.insert(
            "itemId".to_string(),
            row.get::<_, Option<String>>(1)?
                .map(Value::String)
                .unwrap_or(Value::Null),
        );
        map.insert(
            "description".to_string(),
            Value::String(row.get::<_, String>(2)?),
        );
        map.insert("qty".to_string(), Value::String(row.get::<_, String>(3)?));
        map.insert(
            "unitPrice".to_string(),
            Value::String(row.get::<_, String>(4)?),
        );
        map.insert(
            "taxRate".to_string(),
            Value::String(row.get::<_, String>(5)?),
        );
        if let Some(code_id) = row.get::<_, Option<String>>(6)? {
            map.insert("taxCodeId".to_string(), Value::String(code_id));
        }
        map.insert(
            "lineTotal".to_string(),
            Value::String(row.get::<_, String>(7)?),
        );
        Ok(Value::Object(map))
    })?;
    Ok(Value::Array(rows.collect::<Result<Vec<_>, _>>()?))
}

pub(crate) fn get_quote_lines(conn: &Connection, id: &str) -> SalesResult<Value> {
    doc_lines_json(conn, "sales_quote_lines", "sales_quote_id", id)
}

pub(crate) fn get_sales_order_lines(conn: &Connection, id: &str) -> SalesResult<Value> {
    doc_lines_json(conn, "sales_order_lines", "sales_order_id", id)
}

/// Adapt sales document lines to the shared `accounting/tax.ts` input.
pub(crate) fn taxable_lines(input: &[DocLineInput]) -> Vec<commerce::TaxableLine> {
    input
        .iter()
        .map(|line| commerce::TaxableLine {
            qty: line.qty.clone(),
            unit_price: line.unit_price.clone(),
            tax_rate: Some(line.tax_rate.clone()),
            tax_key: line.tax_key.clone(),
        })
        .collect()
}

fn assert_non_negative_decimal(value: &str, field: &str) -> SalesResult<String> {
    let parsed =
        parse_decimal(value).map_err(|_| Failure::plain(format!("invalid_{field}: {value}")))?;
    if is_negative_text(value) {
        return Err(Failure::plain(format!("invalid_{field}: {value}")));
    }
    Ok(money_str(&parsed))
}

struct HeaderTotals {
    subtotal: String,
    tax_amount: String,
    total: String,
}

fn resolve_header_totals(
    conn: &Connection,
    currency_code: &str,
    lines: Option<&[DocLineInput]>,
    legacy_subtotal: Option<&str>,
    legacy_total: Option<&str>,
    prices_include_tax: bool,
) -> SalesResult<(HeaderTotals, Vec<(DocLineInput, String)>)> {
    if let Some(lines) = lines.filter(|lines| !lines.is_empty()) {
        for line in lines {
            if let Some(item_id) = &line.item_id {
                require_sellable_item(conn, item_id)?;
            }
        }
        let mut options =
            commerce::tax_options(&region::base_currency(conn), region::tax_rounding(conn));
        options.prices_include_tax = prices_include_tax;
        let computed =
            commerce::compute_document_totals_with(currency_code, &taxable_lines(lines), &options)?;
        let totals = HeaderTotals {
            subtotal: money_str(&computed.subtotal),
            tax_amount: money_str(&computed.tax_amount),
            total: money_str(&computed.total),
        };
        let computed_lines = lines
            .iter()
            .zip(computed.lines.iter())
            .map(|(line, computed)| (line.clone(), money_str(&computed.total)))
            .collect();
        return Ok((totals, computed_lines));
    }
    let subtotal = assert_non_negative_decimal(legacy_subtotal.unwrap_or("0"), "subtotal")?;
    let total =
        assert_non_negative_decimal(legacy_total.or(legacy_subtotal).unwrap_or("0"), "total")?;
    let tax_amount = money_str(&d_sub(parse_decimal(&total)?, parse_decimal(&subtotal)?)?.abs());
    Ok((
        HeaderTotals {
            subtotal,
            tax_amount,
            total,
        },
        Vec::new(),
    ))
}

fn insert_doc_lines(
    conn: &Connection,
    table: &str,
    parent_column: &str,
    parent_id: &str,
    lines: &[(DocLineInput, String)],
) -> SalesResult<()> {
    let mut statement = conn.prepare(&format!(
        "INSERT INTO {table} (id, {parent_column}, item_id, description, qty, unit_price, \
         tax_rate, tax_code_id, line_total, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ))?;
    for (index, (line, line_total)) in lines.iter().enumerate() {
        let qty = money_str(&parse_decimal(&line.qty)?);
        let unit_price = money_str(&parse_decimal(&line.unit_price)?);
        let tax_rate = jsfmt::decimal_to_string(&parse_decimal(&line.tax_rate)?);
        statement.execute(params![
            nanoid::nanoid!(),
            parent_id,
            line.item_id,
            line.description,
            qty,
            unit_price,
            tax_rate,
            line.tax_code_id,
            line_total,
            index as i64
        ])?;
    }
    Ok(())
}

pub(crate) fn require_sellable_item(conn: &Connection, item_id: &str) -> SalesResult<()> {
    inventory::require_sellable_item(conn, item_id).map_err(stock_error)
}

pub(crate) fn is_service_item(conn: &Connection, item_id: &str) -> SalesResult<bool> {
    inventory::is_service_item(conn, item_id).map_err(stock_error)
}

pub(crate) fn payment_terms_days(conn: &Connection, customer_id: &str) -> SalesResult<i64> {
    let days: Option<Option<i64>> = conn
        .query_row(
            "SELECT payment_terms_days FROM customers WHERE id = ?",
            params![customer_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(days.flatten().unwrap_or(30))
}

pub(crate) fn default_due_at(
    conn: &Connection,
    customer_id: &str,
    issued_at: i64,
) -> SalesResult<i64> {
    Ok(issued_at + payment_terms_days(conn, customer_id)?.saturating_mul(SECONDS_PER_DAY))
}

fn guarded_update(
    conn: &Connection,
    sql: &str,
    params: &[SqlValue],
    entity: &str,
    id: &str,
) -> SalesResult<()> {
    let changes = conn.execute(sql, params_from_iter(params.iter()))?;
    if changes != 1 {
        return Err(Failure::plain(format!(
            "concurrent_modification: {entity} {id} changed while being updated"
        )));
    }
    Ok(())
}

fn denied_transition(from: &str, to: &str) -> Failure {
    Failure::plain(format!("invalid_status_transition: {from} \u{2192} {to}"))
}

fn assert_transition(table: &[(&str, &[&str])], current: &str, next: &str) -> SalesResult<()> {
    let allowed = table
        .iter()
        .find(|(from, _)| *from == current)
        .map(|(_, to)| *to)
        .unwrap_or(&[]);
    if !allowed.contains(&next) {
        return Err(denied_transition(current, next));
    }
    Ok(())
}

const QUOTE_TRANSITIONS: &[(&str, &[&str])] = &[
    ("draft", &["sent", "rejected"]),
    ("sent", &["accepted", "rejected"]),
    ("accepted", &["invoiced", "rejected"]),
    ("rejected", &[]),
    ("invoiced", &[]),
];

const ORDER_TRANSITIONS: &[(&str, &[&str])] = &[
    ("draft", &["confirmed", "cancelled"]),
    ("confirmed", &["invoiced", "cancelled"]),
    ("invoiced", &[]),
    ("cancelled", &[]),
];

fn create_document(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    kind: &str,
    payload: &Value,
) -> SalesResult<Value> {
    let transaction = conn.unchecked_transaction()?;
    let shape = create_document_in_tx(&transaction, now, actor, kind, payload)?;
    transaction.commit()?;
    Ok(shape)
}

/// `sales:createQuote` / `sales:createOrder` body inside the caller's
/// transaction (winning a CRM deal creates its quote with the deal).
pub(crate) fn create_document_in_tx(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    kind: &str,
    payload: &Value,
) -> SalesResult<Value> {
    let customer_id = req_str(payload, "customerId")?;
    let currency_code = req_str(payload, "currencyCode")?;
    let raw_lines = doc_line_inputs(payload);
    let subtotal = opt_str(payload, "subtotal");
    let total = opt_str(payload, "total");
    let fx_rate_locked_at = opt_i64(payload, "fxRateLockedAt");
    let prices_include_tax = payload
        .get("pricesIncludeTax")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let id = nanoid::nanoid!();
    let (table, line_table, parent_column) = if kind == "quote" {
        ("sales_quotes", "sales_quote_lines", "sales_quote_id")
    } else {
        ("sales_orders", "sales_order_lines", "sales_order_id")
    };
    masters::require_active_customer(conn, customer_id)?;
    let lines = match raw_lines {
        Some(lines) => Some(resolve_doc_tax_lines(conn, lines, "sales")?),
        None => None,
    };
    let (totals, computed_lines) = resolve_header_totals(
        conn,
        currency_code,
        lines.as_deref(),
        subtotal,
        total,
        prices_include_tax,
    )?;
    let document_number = sequences::allocate(
        conn,
        now,
        actor,
        if kind == "quote" {
            "sales_quote"
        } else {
            "sales_order"
        },
    )?;
    conn.execute(
        &format!(
            "INSERT INTO {table} (id, document_number, customer_id, currency_code, \
             fx_rate_locked_at, subtotal, tax_amount, prices_include_tax, total, status, issued_at_utc, \
             created_by_user_id, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', NULL, ?, ?, ?)"
        ),
        params![
            id,
            document_number,
            customer_id,
            currency_code,
            fx_rate_locked_at,
            totals.subtotal,
            totals.tax_amount,
            if prices_include_tax { 1 } else { 0 },
            totals.total,
            actor,
            now,
            now
        ],
    )?;
    insert_doc_lines(conn, line_table, parent_column, &id, &computed_lines)?;

    let row = if kind == "quote" {
        read_quote_row(conn, &id)?
    } else {
        read_order_row(conn, &id)?
    }
    .ok_or_else(|| Failure::plain(format!("document_not_found: {id}")))?;
    let shape = if kind == "quote" {
        quote_shape(&row)
    } else {
        order_shape(&row)
    };
    let lines_json = if kind == "quote" {
        get_quote_lines(conn, &id)?
    } else {
        get_sales_order_lines(conn, &id)?
    };
    let mut after = shape.clone();
    after["lines"] = lines_json.clone();
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: if kind == "quote" {
                "sales_quote"
            } else {
                "sales_order"
            },
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(after),
        },
    )?;
    Ok(shape)
}

fn update_draft_document(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    kind: &str,
    payload: &Value,
) -> SalesResult<Value> {
    let id = req_str(payload, "id")?;
    let before = if kind == "quote" {
        read_quote_row(conn, id)?
    } else {
        read_order_row(conn, id)?
    };
    let Some(before) = before else {
        let noun = if kind == "quote" {
            "quote"
        } else {
            "sales_order"
        };
        return Err(Failure::plain(format!("{noun}_not_found: {id}")));
    };
    let entity = if kind == "quote" {
        "sales_quote"
    } else {
        "sales_order"
    };
    if before.status != "draft" {
        return Err(Failure::plain(format!(
            "not_draft: {entity} is {}",
            before.status
        )));
    }
    let (table, line_table, parent_column) = if kind == "quote" {
        ("sales_quotes", "sales_quote_lines", "sales_quote_id")
    } else {
        ("sales_orders", "sales_order_lines", "sales_order_id")
    };
    let before_lines = if kind == "quote" {
        get_quote_lines(conn, id)?
    } else {
        get_sales_order_lines(conn, id)?
    };
    let customer_id = opt_str(payload, "customerId")
        .unwrap_or(&before.customer_id)
        .to_string();
    let currency_code = opt_str(payload, "currencyCode")
        .unwrap_or(&before.currency_code)
        .to_string();
    let prices_include_tax = payload
        .get("pricesIncludeTax")
        .and_then(Value::as_bool)
        .unwrap_or(before.prices_include_tax == 1);
    let new_lines = doc_line_inputs(payload).or_else(|| {
        // The flag alone changes what the stored lines add up to.
        let flipped = prices_include_tax != (before.prices_include_tax == 1);
        doc_line_inputs(&json!({ "lines": before_lines }))
            .filter(|lines| flipped && !lines.is_empty())
    });

    let transaction = conn.unchecked_transaction()?;
    if customer_id != before.customer_id {
        masters::require_active_customer(&transaction, &customer_id)?;
    }
    let new_lines = match new_lines {
        Some(lines) => Some(resolve_doc_tax_lines(&transaction, lines, "sales")?),
        None => None,
    };
    let mut totals = HeaderTotals {
        subtotal: before.subtotal.clone(),
        tax_amount: before.tax_amount.clone(),
        total: before.total.clone(),
    };
    if let Some(lines) = new_lines.as_ref() {
        let (computed, computed_lines) = if lines.is_empty() {
            (
                HeaderTotals {
                    subtotal: money_str(&Decimal::ZERO),
                    tax_amount: money_str(&Decimal::ZERO),
                    total: money_str(&Decimal::ZERO),
                },
                Vec::new(),
            )
        } else {
            resolve_header_totals(
                &transaction,
                &currency_code,
                Some(lines),
                None,
                None,
                prices_include_tax,
            )?
        };
        totals = computed;
        transaction.execute(
            &format!("DELETE FROM {line_table} WHERE {parent_column} = ?"),
            params![id],
        )?;
        insert_doc_lines(&transaction, line_table, parent_column, id, &computed_lines)?;
    } else if currency_code != before.currency_code
        && before_lines
            .as_array()
            .is_some_and(|lines| !lines.is_empty())
    {
        let stored = before_lines
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .map(|item| DocLineInput {
                        item_id: item
                            .get("itemId")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        description: item
                            .get("description")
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
                            .unwrap_or("0")
                            .to_string(),
                        tax_code_id: item
                            .get("taxCodeId")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        tax_key: None,
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let stored = resolve_doc_tax_lines(&transaction, stored, "sales")?;
        let (computed, _) = resolve_header_totals(
            &transaction,
            &currency_code,
            Some(&stored),
            None,
            None,
            prices_include_tax,
        )?;
        totals = computed;
    }
    guarded_update(
        &transaction,
        &format!(
            "UPDATE {table} SET customer_id = ?, currency_code = ?, subtotal = ?, \
             tax_amount = ?, prices_include_tax = ?, total = ?, updated_at = ? \
             WHERE id = ? AND status = 'draft'"
        ),
        &[
            SqlValue::Text(customer_id.clone()),
            SqlValue::Text(currency_code.clone()),
            SqlValue::Text(totals.subtotal.clone()),
            SqlValue::Text(totals.tax_amount.clone()),
            SqlValue::Integer(if prices_include_tax { 1 } else { 0 }),
            SqlValue::Text(totals.total.clone()),
            SqlValue::Integer(now),
            SqlValue::Text(id.to_string()),
        ],
        entity,
        id,
    )?;
    transaction.commit()?;

    let after_row = if kind == "quote" {
        read_quote_row(conn, id)?
    } else {
        read_order_row(conn, id)?
    }
    .ok_or_else(|| Failure::plain(format!("document_not_found: {id}")))?;
    let after_shape = if kind == "quote" {
        quote_shape(&after_row)
    } else {
        order_shape(&after_row)
    };
    let after_lines = if kind == "quote" {
        get_quote_lines(conn, id)?
    } else {
        get_sales_order_lines(conn, id)?
    };
    let before_shape = if kind == "quote" {
        quote_shape(&before)
    } else {
        order_shape(&before)
    };
    let mut before_audit = before_shape;
    before_audit["lines"] = before_lines;
    let mut after_audit = after_shape.clone();
    after_audit["lines"] = after_lines;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity,
            entity_id: id,
            action: "update",
            before: Some(before_audit),
            after: Some(after_audit),
        },
    )?;
    Ok(after_shape)
}

fn update_document_status(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    kind: &str,
    payload: &Value,
) -> SalesResult<Value> {
    let id = req_str(payload, "id")?;
    let status = req_str(payload, "status")?;
    let before = if kind == "quote" {
        read_quote_row(conn, id)?
    } else {
        read_order_row(conn, id)?
    };
    let Some(before) = before else {
        let noun = if kind == "quote" {
            "quote"
        } else {
            "sales_order"
        };
        return Err(Failure::plain(format!("{noun}_not_found: {id}")));
    };
    let transitions = if kind == "quote" {
        QUOTE_TRANSITIONS
    } else {
        ORDER_TRANSITIONS
    };
    let table = if kind == "quote" {
        "sales_quotes"
    } else {
        "sales_orders"
    };
    let entity = if kind == "quote" {
        "sales_quote"
    } else {
        "sales_order"
    };
    assert_transition(transitions, &before.status, status)?;
    let stamp =
        if (kind == "quote" && status == "sent") || (kind == "order" && status == "confirmed") {
            Some(now)
        } else {
            before.issued_at_utc
        };
    let transaction = conn.unchecked_transaction()?;
    guarded_update(
        &transaction,
        &format!(
            "UPDATE {table} SET status = ?, issued_at_utc = ?, updated_at = ? \
             WHERE id = ? AND status = ?"
        ),
        &[
            SqlValue::Text(status.to_string()),
            stamp.map_or(SqlValue::Null, SqlValue::Integer),
            SqlValue::Integer(now),
            SqlValue::Text(id.to_string()),
            SqlValue::Text(before.status.clone()),
        ],
        entity,
        id,
    )?;
    transaction.commit()?;

    let after_row = if kind == "quote" {
        read_quote_row(conn, id)?
    } else {
        read_order_row(conn, id)?
    }
    .ok_or_else(|| Failure::plain(format!("document_not_found: {id}")))?;
    let after_shape = if kind == "quote" {
        quote_shape(&after_row)
    } else {
        order_shape(&after_row)
    };
    let before_shape = if kind == "quote" {
        quote_shape(&before)
    } else {
        order_shape(&before)
    };
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity,
            entity_id: id,
            action: "update",
            before: Some(before_shape),
            after: Some(after_shape.clone()),
        },
    )?;
    Ok(after_shape)
}

fn get_document(conn: &Connection, kind: &str, payload: &Value) -> SalesResult<Value> {
    let id = req_str(payload, "id")?;
    let row = if kind == "quote" {
        read_quote_row(conn, id)?
    } else {
        read_order_row(conn, id)?
    };
    let Some(row) = row.filter(|row| row.deleted_at.is_none()) else {
        return Ok(Value::Null);
    };
    let shape = if kind == "quote" {
        quote_shape(&row)
    } else {
        order_shape_with_progress(conn, &row)?
    };
    let lines = if kind == "quote" {
        get_quote_lines(conn, id)?
    } else {
        get_sales_order_lines(conn, id)?
    };
    Ok(if kind == "quote" {
        json!({ "quote": shape, "lines": lines })
    } else {
        let stored = lines.as_array().map(Vec::as_slice).unwrap_or_default();
        let open = order_progress::open_service_lines(conn, &SALES, id, stored)?;
        let mut out = json!({ "order": shape, "lines": lines });
        if let Some(open) = open {
            out["openServiceLines"] = Value::Array(open);
        }
        out
    })
}

fn list_documents(conn: &Connection, now: i64, kind: &str, payload: &Value) -> SalesResult<Value> {
    let options = list_options(payload);
    let (mut where_parts, mut params) = commerce::build_doc_filter(
        &doc_filter(&options),
        &commerce::DocFilterOpts {
            party_column: "customer_id",
            has_due: false,
            now,
        },
    );
    where_parts.insert(0, "d.deleted_at IS NULL".to_string());
    let where_clause = where_parts.join(" AND ");
    let (limit, offset) = page_params(&options);
    params.push(SqlValue::Integer(limit));
    params.push(SqlValue::Integer(offset));
    let (select, from) = if kind == "quote" {
        (QUOTE_SELECT, QUOTE_FROM)
    } else {
        (ORDER_SELECT, ORDER_FROM)
    };
    let mut statement = conn.prepare(&format!(
        "SELECT {select} FROM {from} WHERE {where_clause} ORDER BY d.created_at DESC LIMIT ? OFFSET ?"
    ))?;
    let rows = statement
        .query_map(params_from_iter(params.iter()), read_quote_row_inner)?
        .collect::<Result<Vec<_>, _>>()?;
    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        let mut shape = if kind == "quote" {
            quote_shape(row)
        } else {
            order_shape_with_progress(conn, row)?
        };
        shape["lines"] = if kind == "quote" {
            get_quote_lines(conn, &row.id)?
        } else {
            get_sales_order_lines(conn, &row.id)?
        };
        out.push(shape);
    }
    Ok(if kind == "quote" {
        json!({ "quotes": Value::Array(out) })
    } else {
        json!({ "orders": Value::Array(out) })
    })
}

fn delete_document(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    kind: &str,
    payload: &Value,
) -> SalesResult<()> {
    let id = req_str(payload, "id")?;
    let entity = if kind == "quote" {
        "sales_quote"
    } else {
        "sales_order"
    };
    let before = if kind == "quote" {
        read_quote_row(conn, id)?
    } else {
        read_order_row(conn, id)?
    };
    let Some(before) = before.filter(|row| row.deleted_at.is_none()) else {
        let noun = if kind == "quote" {
            "quote"
        } else {
            "sales_order"
        };
        return Err(Failure::plain(format!("{noun}_not_found: {id}")));
    };
    if kind == "quote" {
        if before.status == "invoiced" {
            return Err(Failure::plain("not_draft: quote has already been invoiced"));
        }
        if before.status != "draft" && before.status != "rejected" {
            return Err(Failure::plain(format!(
                "not_draft: quote is {}",
                before.status
            )));
        }
    } else {
        if before.status != "draft" {
            return Err(Failure::plain(format!(
                "not_draft: sales_order is {}",
                before.status
            )));
        }
        let referenced: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM sales_invoices WHERE sales_order_id = ? AND deleted_at IS NULL \
                 AND status <> 'void' LIMIT 1",
                params![id],
                |row| row.get(0),
            )
            .optional()?;
        if referenced.is_some() {
            return Err(Failure::plain("not_draft: sales_order already invoiced"));
        }
    }
    let lines = if kind == "quote" {
        get_quote_lines(conn, id)?
    } else {
        get_sales_order_lines(conn, id)?
    };
    let transaction = conn.unchecked_transaction()?;
    let sql = if kind == "quote" {
        "UPDATE sales_quotes SET deleted_at = ?, updated_at = ? \
         WHERE id = ? AND deleted_at IS NULL AND status IN ('draft','rejected')"
    } else {
        "UPDATE sales_orders SET deleted_at = ?, updated_at = ? \
         WHERE id = ? AND deleted_at IS NULL AND status = 'draft'"
    };
    guarded_update(
        &transaction,
        sql,
        &[
            SqlValue::Integer(now),
            SqlValue::Integer(now),
            SqlValue::Text(id.to_string()),
        ],
        entity,
        id,
    )?;
    transaction.commit()?;
    let shape = if kind == "quote" {
        quote_shape(&before)
    } else {
        order_shape(&before)
    };
    let mut audit_before = shape;
    audit_before["lines"] = lines;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity,
            entity_id: id,
            action: "delete",
            before: Some(audit_before),
            after: None,
        },
    )?;
    Ok(())
}

// ── Shared GL helpers ───────────────────────────────────────────────────

/// One base-currency GL line (`sales/gl.ts#BaseGlLine`).
pub(crate) struct GlLine {
    pub account_id: String,
    pub debit: bool,
    pub base: Decimal,
    pub original: Option<Decimal>,
}

/// Sales GL lines posted through the shared `commerce::post_base_journal`
/// in the caller's transaction.
#[allow(clippy::too_many_arguments)]
pub(crate) fn post_document_journal(
    conn: &rusqlite::Transaction<'_>,
    now: i64,
    actor: Option<&str>,
    ref_type: &str,
    ref_id: &str,
    ts_utc: i64,
    memo: &str,
    currency_code: &str,
    fx_rate_locked: &str,
    lines: &[GlLine],
) -> SalesResult<Option<String>> {
    let input = commerce::BaseJournalInput {
        ref_type: ref_type.to_string(),
        ref_id: ref_id.to_string(),
        ts_utc,
        memo: memo.to_string(),
        posted_by: actor.map(str::to_string),
        currency_code: currency_code.to_string(),
        fx_rate_locked: fx_rate_locked.to_string(),
        lines: lines
            .iter()
            .map(|line| commerce::BaseGlLine {
                account_id: line.account_id.clone(),
                side: if line.debit {
                    commerce::GlSide::Debit
                } else {
                    commerce::GlSide::Credit
                },
                base: line.base,
                original: line.original,
            })
            .collect(),
    };
    Ok(commerce::post_base_journal_in_tx(conn, now, actor, &input)?)
}

pub(crate) fn system_account(conn: &Connection, now: i64, code: &str) -> SalesResult<String> {
    Ok(accounting::require_system_account(conn, now, code)?)
}

pub(crate) fn resolve_cash_account(
    conn: &Connection,
    now: i64,
    code: Option<&str>,
    method: Option<&str>,
) -> SalesResult<String> {
    Ok(commerce::resolve_cash_account_id(conn, now, code, method)?)
}

pub(crate) fn default_warehouse(conn: &Connection, now: i64) -> SalesResult<String> {
    Ok(commerce::default_warehouse_id(conn, now)?)
}

pub(crate) fn resolve_locked_rate(
    conn: &Connection,
    currency_code: &str,
    provided: Option<&str>,
    at_utc: i64,
) -> SalesResult<String> {
    let base = region::base_currency(conn);
    if currency_code == base {
        if let Some(provided) = provided {
            let parsed = parse_decimal(provided)?;
            if parsed != Decimal::ONE {
                return Err(Failure::plain(
                    "invalid_fx_rate: base-currency documents must use rate 1",
                ));
            }
        }
        return Ok("1".to_string());
    }
    if let Some(provided) = provided {
        let parsed = parse_decimal(provided)?;
        if is_negative_text(provided) || parsed.is_zero() {
            return Err(Failure::plain(format!("invalid_fx_rate: {provided}")));
        }
        return Ok(jsfmt::decimal_to_string(&parsed));
    }
    match commerce::find_rate_to_base(conn, currency_code, at_utc)? {
        Some(rate) => Ok(jsfmt::decimal_to_string(&rate)),
        None => Err(Failure::plain(format!(
            "fx_rate_missing: no {currency_code}->{base} rate; pass fxRateLocked"
        ))),
    }
}

pub(crate) fn system_entry_ts(
    conn: &Connection,
    ref_type: &str,
    ref_id: &str,
) -> SalesResult<Option<i64>> {
    Ok(commerce::system_entry_ts_utc(conn, ref_type, ref_id)?)
}

// ── Dispatch ────────────────────────────────────────────────────────────

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let conn = core.connection();
    let now = core.now();
    match channel {
        "sales:createQuote" => guarded(
            create_document(conn, now, ctx_actor, "quote", payload)
                .map(|quote| json!({ "ok": true, "quote": quote })),
        ),
        "sales:updateQuote" => guarded(
            update_draft_document(conn, now, ctx_actor, "quote", payload)
                .map(|quote| json!({ "ok": true, "quote": quote })),
        ),
        "sales:updateQuoteStatus" => guarded(
            update_document_status(conn, now, ctx_actor, "quote", payload)
                .map(|quote| json!({ "ok": true, "quote": quote })),
        ),
        "sales:deleteQuote" => guarded(
            delete_document(conn, now, ctx_actor, "quote", payload).map(|_| json!({ "ok": true })),
        ),
        "sales:getQuote" => match get_document(conn, "quote", payload) {
            Ok(Value::Null) => json!({
                "ok": false,
                "code": "SALES_NOT_FOUND",
                "message": format!("quote_not_found: {}", opt_str(payload, "id").unwrap_or("")),
            }),
            Ok(found) => json!({ "ok": true, "quote": found["quote"], "lines": found["lines"] }),
            Err(error) => failure_envelope(error),
        },
        "sales:listQuotes" => match list_documents(conn, now, "quote", payload) {
            Ok(value) => {
                let mut out = json!({ "ok": true });
                out["quotes"] = value["quotes"].clone();
                out
            }
            Err(error) => internal(error),
        },
        "sales:createOrder" => guarded(
            create_document(conn, now, ctx_actor, "order", payload)
                .map(|order| json!({ "ok": true, "order": order })),
        ),
        "sales:updateOrder" => guarded(
            update_draft_document(conn, now, ctx_actor, "order", payload)
                .map(|order| json!({ "ok": true, "order": order })),
        ),
        "sales:updateOrderStatus" => guarded(
            update_document_status(conn, now, ctx_actor, "order", payload)
                .map(|order| json!({ "ok": true, "order": order })),
        ),
        "sales:deleteOrder" => guarded(
            delete_document(conn, now, ctx_actor, "order", payload).map(|_| json!({ "ok": true })),
        ),
        "sales:getOrder" => match get_document(conn, "order", payload) {
            Ok(Value::Null) => json!({
                "ok": false,
                "code": "SALES_NOT_FOUND",
                "message": format!(
                    "sales_order_not_found: {}",
                    opt_str(payload, "id").unwrap_or("")
                ),
            }),
            Ok(found) => {
                let mut out = json!({ "ok": true });
                if let (Value::Object(map), Value::Object(found)) = (&mut out, found) {
                    map.extend(found);
                }
                out
            }
            Err(error) => failure_envelope(error),
        },
        "sales:listOrders" => match list_documents(conn, now, "order", payload) {
            Ok(value) => {
                let mut out = json!({ "ok": true });
                out["orders"] = value["orders"].clone();
                out
            }
            Err(error) => internal(error),
        },
        "sales:listInvoices" => match list_invoices(conn, now, payload) {
            Ok(rows) => json!({ "ok": true, "invoices": rows }),
            Err(error) => internal(error),
        },
        "sales:listOpenInvoices" => match list_open_invoices(conn, payload) {
            Ok(rows) => json!({ "ok": true, "invoices": rows }),
            Err(error) => internal(error),
        },
        "sales:listInvoicePayments" => match list_invoice_payments(conn, payload) {
            Ok(rows) => json!({ "ok": true, "payments": rows }),
            Err(error) => internal(error),
        },
        "sales:getInvoice" => guarded(get_invoice_response(conn, payload)),
        "sales:createInvoice" => guarded(
            create_invoice(conn, now, ctx_actor, payload)
                .map(|invoice| json!({ "ok": true, "invoice": invoice })),
        ),
        "sales:updateInvoice" => guarded(
            update_invoice(conn, now, ctx_actor, payload)
                .map(|invoice| json!({ "ok": true, "invoice": invoice })),
        ),
        "sales:deleteInvoice" => {
            guarded(delete_invoice(conn, now, ctx_actor, payload).map(|_| json!({ "ok": true })))
        }
        "sales:postInvoice" => guarded(
            post_invoice(conn, now, ctx_actor, payload)
                .map(|invoice| json!({ "ok": true, "invoice": invoice })),
        ),
        "sales:voidInvoice" => guarded(
            void_invoice(conn, now, ctx_actor, payload)
                .map(|invoice| json!({ "ok": true, "invoice": invoice })),
        ),
        "sales:recordPayment" => guarded(record_payment_response(conn, now, ctx_actor, payload)),
        "sales:recordCustomerReceipt" => guarded(payments::record_customer_receipt(
            conn, now, ctx_actor, payload,
        )),
        "sales:voidPayment" => guarded(void_payment(conn, now, ctx_actor, payload).map(|result| {
            let mut out = json!({ "ok": true });
            out["payment"] = result["payment"].clone();
            out["invoice"] = result["invoice"].clone();
            out
        })),
        "sales:getARAgings" => {
            let as_of = opt_i64(payload, "asOf").unwrap_or(now);
            match crate::accounting_reports::ar_agings(conn, as_of) {
                Ok(aging) => json!({ "ok": true, "aging": aging }),
                Err(error) => crate::guard::internal_error(&error.to_string()),
            }
        }
        "sales:generateInvoicePdf" => generate_invoice_pdf(core, payload),
        "sales:getCustomerStatement" => guarded(get_statement(conn, payload)),
        "sales:createCreditNote" => guarded(
            credit_notes::create_credit_note(conn, now, ctx_actor, payload)
                .map(|credit_note| json!({ "ok": true, "creditNote": credit_note })),
        ),
        "sales:postCreditNote" => guarded(
            credit_notes::post_credit_note(conn, now, ctx_actor, payload)
                .map(|credit_note| json!({ "ok": true, "creditNote": credit_note })),
        ),
        "sales:voidCreditNote" => guarded(
            credit_notes::void_credit_note(conn, now, ctx_actor, payload)
                .map(|credit_note| json!({ "ok": true, "creditNote": credit_note })),
        ),
        "sales:listCreditNotes" => match credit_notes::list_credit_notes(conn, payload) {
            Ok(rows) => json!({ "ok": true, "creditNotes": rows }),
            Err(error) => internal(error),
        },
        "sales:getCreditNote" => guarded(credit_notes::get_credit_note_response(conn, payload)),
        "sales:getReturnableLines" => guarded(credit_notes::get_returnable_lines(conn, payload)),
        _ => crate::guard::internal_error("not wired"),
    }
}

fn record_payment_response(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> SalesResult<Value> {
    let payment = record_payment(conn, now, actor, payload)?;
    let invoice_id = req_str(payload, "invoiceId")?;
    match get_invoice(conn, invoice_id)? {
        None => Ok(json!({
            "ok": false,
            "code": "SALES_NOT_FOUND",
            "message": format!("invoice_not_found: {invoice_id}"),
        })),
        Some(invoice) => Ok(json!({ "ok": true, "payment": payment, "invoice": invoice })),
    }
}

fn get_invoice_response(conn: &Connection, payload: &Value) -> SalesResult<Value> {
    let id = req_str(payload, "id")?;
    match get_invoice(conn, id)? {
        None => Ok(json!({
            "ok": false,
            "code": "SALES_NOT_FOUND",
            "message": format!("invoice_not_found: {id}"),
        })),
        Some(invoice) => Ok(json!({
            "ok": true,
            "invoice": invoice,
            "lines": get_invoice_lines(conn, id)?,
        })),
    }
}

fn get_statement(conn: &Connection, payload: &Value) -> SalesResult<Value> {
    let customer_id = req_str(payload, "customerId")?;
    let from = opt_i64(payload, "from");
    let to = opt_i64(payload, "to");
    let statement = commerce::build_statement(conn, "customer", customer_id, from, to)
        .map_err(Failure::from)?;
    Ok(json!({ "ok": true, "statement": statement }))
}
