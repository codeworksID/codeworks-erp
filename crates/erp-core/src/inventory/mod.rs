//! `inventory:*` channel handlers.
//!
//! Mirrors `src/main/inventory/service.ts` (items + stock movements +
//! stock levels), `src/main/inventory/operations.ts` (warehouses, stock
//! adjustments / opname, transfers, stock card), and the two IPC handlers
//! (`inventory-handler.ts` for items/stock, `b2-handler.ts` for the rest).
//!
//! Money and quantities are decimal strings (4 dp); the moving average is
//! `(on_hand * avg + qty_in * unit_cost) / new_qty` on a receipt and stays
//! unchanged on an issue (a reversal issue may remove units at the original
//! receipt cost and re-average the remainder). Every write runs in one
//! transaction where TypeScript has one, and the audit image matches the
//! TypeScript shape key for key.

use std::collections::{HashMap, HashSet};

use regex::Regex;
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Transaction};
use rust_decimal::Decimal;
use serde_json::{json, Value};

use crate::accounting::{self, JournalInput, LedgerError, LineInput};
use crate::audit::{self, Entry};
use crate::dispatch::Core;
use crate::error::CoreError;
use crate::stock_lots::{self, LotAllocation};
use crate::{guard, jsfmt, localtime, region, sequences};

const ITEM_COLUMNS: &str = "id, sku, name, uom, default_cost, sell_price, min_qty, is_active, \
     efaktur_opt, efaktur_code, efaktur_unit, item_type, expense_account_id, barcode, created_at, \
     updated_at, deleted_at";

const ADJ_SELECT: &str = "SELECT a.id, a.document_number, a.warehouse_id, w.name AS \
     warehouse_name, a.kind, a.reason, a.status, a.posted_at_utc, a.created_by_user_id, \
     a.created_at, a.updated_at FROM stock_adjustments a LEFT JOIN warehouses w ON w.id = \
     a.warehouse_id";

const TRF_SELECT: &str = "SELECT t.id, t.document_number, t.from_warehouse_id, wf.name AS \
     from_name, t.to_warehouse_id, wt.name AS to_name, t.status, t.note, t.posted_at_utc, \
     t.created_by_user_id, t.created_at, t.updated_at FROM stock_transfers t LEFT JOIN \
     warehouses wf ON wf.id = t.from_warehouse_id LEFT JOIN warehouses wt ON wt.id = \
     t.to_warehouse_id";

/// Ordering used by the item list and the stock levels.
const UNLIMITED_ROWS: i64 = -1;

// ── Errors ──────────────────────────────────────────────────────────────

/// A refused inventory call: an optional stable code (the operations
/// `InventoryOpError` / `InsufficientStockError` families) and the exact
/// message TypeScript throws.
pub(crate) struct InvError {
    code: Option<&'static str>,
    message: String,
}

impl InvError {
    fn op(code: &'static str, message: impl Into<String>) -> InvError {
        InvError {
            code: Some(code),
            message: message.into(),
        }
    }

    fn plain(message: impl Into<String>) -> InvError {
        InvError {
            code: None,
            message: message.into(),
        }
    }

    fn envelope(&self) -> Value {
        match self.code {
            Some(code) => error(code, self.message.clone()),
            None => guard::internal_error(&self.message),
        }
    }

    /// The exact TypeScript error text, for callers that map it themselves.
    pub(crate) fn message(&self) -> &str {
        &self.message
    }

    /// A lot-engine refusal keeps its plan code and message verbatim.
    pub(crate) fn from_stock_lot(error: stock_lots::StockLotError) -> InvError {
        match error.code() {
            Some(code) => InvError::op(code, error.message()),
            None => InvError::plain(error.message()),
        }
    }
}

impl std::fmt::Display for InvError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<rusqlite::Error> for InvError {
    fn from(err: rusqlite::Error) -> InvError {
        InvError::plain(sqlite_message(&err))
    }
}

fn error(code: &str, message: String) -> Value {
    json!({ "ok": false, "code": code, "message": message })
}

fn sqlite_message(error: &rusqlite::Error) -> String {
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

fn core_error(error: CoreError) -> InvError {
    InvError::plain(core_message(&error))
}

fn ledger_error(error: LedgerError) -> InvError {
    let message = error.to_string();
    match error {
        LedgerError::PeriodClosed { .. } => InvError::op("PERIOD_CLOSED", message),
        LedgerError::Inactive(_) => InvError::op("ACCOUNT_INACTIVE", message),
        other => InvError::plain(other.to_string()),
    }
}

/// `inventory-handler.ts` error mapping for the item channels.
fn items_envelope(err: InvError) -> Value {
    if let Some(code @ ("INVENTORY_ITEM_NOT_FOUND" | "INVENTORY_HAS_STOCK")) = err.code {
        return error(code, err.message);
    }
    let lowered = err.message.to_lowercase();
    if lowered.contains("already exists")
        || lowered.contains("unique")
        || lowered.contains("invalid_")
        || lowered.contains("item_has_stock_history")
        || lowered.contains("barcode_exists")
    {
        return error("INVENTORY_INVALID_INPUT", err.message);
    }
    if lowered.contains("item_not_found") {
        return error("INVENTORY_ITEM_NOT_FOUND", err.message);
    }
    guard::internal_error(&err.message)
}

/// `b2-handler.ts#toB2Error` for the operations channels.
fn b2_envelope(err: InvError) -> Value {
    if let Some(code) = err.code {
        return error(code, err.message);
    }
    if err.message.contains("item_not_found") {
        return error("INVENTORY_NOT_FOUND", err.message);
    }
    guard::internal_error(&err.message)
}

// ── Decimal helpers ─────────────────────────────────────────────────────

/// 4-dp half-up text (`toFixed(4)`).
fn q(value: &Decimal) -> String {
    jsfmt::to_fixed(value, 4)
}

/// decimal.js precision after every arithmetic step.
fn rs20(value: Decimal) -> Decimal {
    jsfmt::round_significant(&value, 20)
}

fn zero() -> Decimal {
    Decimal::ZERO
}

/// decimal.js `isNegative()`: a leading minus counts, `-0` included.
fn is_negative_text(raw: &str) -> bool {
    raw.trim_start().starts_with('-')
}

fn parse_quantity(raw: &str, field: &str, allow_zero: bool) -> Result<Decimal, InvError> {
    let Ok(value) = jsfmt::parse_decimal(raw) else {
        return Err(InvError::plain(format!("invalid_{field}: {raw}")));
    };
    if is_negative_text(raw) || (!allow_zero && value.is_zero()) {
        return Err(InvError::plain(format!("invalid_{field}: {raw}")));
    }
    Ok(value)
}

/// The operations `parseQty`: a refusal carries INVENTORY_INVALID_INPUT.
fn parse_quantity_op(raw: &str, field: &str, allow_zero: bool) -> Result<Decimal, InvError> {
    parse_quantity(raw, field, allow_zero)
        .map_err(|err| InvError::op("INVENTORY_INVALID_INPUT", err.message))
}

/// Item cost check (`assertCost` in the service).
fn assert_cost(raw: &str, field: &str) -> Result<Decimal, InvError> {
    let Ok(value) = jsfmt::parse_decimal(raw) else {
        return Err(InvError::plain(format!("invalid_{field}: {raw}")));
    };
    if is_negative_text(raw) {
        return Err(InvError::plain(format!("invalid_{field}: {raw}")));
    }
    Ok(value)
}

// ── Payload helpers ─────────────────────────────────────────────────────

fn text<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload.get(key).and_then(Value::as_str)
}

fn field_str<'a>(payload: &'a Value, key: &str) -> &'a str {
    text(payload, key).unwrap_or_default()
}

fn opt_string(payload: &Value, key: &str) -> Option<String> {
    text(payload, key).map(str::to_string)
}

/// Absent → `None`, `null` → `Some(None)`, string → `Some(Some(s))`.
fn opt_nullable(payload: &Value, key: &str) -> Option<Option<String>> {
    match payload.get(key) {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(value)) => Some(Some(value.clone())),
        Some(_) => None,
    }
}

fn payload_i64(payload: &Value, key: &str) -> Option<i64> {
    payload.get(key).and_then(Value::as_i64)
}

// ── Items ───────────────────────────────────────────────────────────────

#[derive(Clone)]
struct ItemRow {
    id: String,
    sku: String,
    name: String,
    uom: String,
    default_cost: String,
    sell_price: String,
    min_qty: Option<String>,
    is_active: i64,
    efaktur_opt: Option<String>,
    efaktur_code: Option<String>,
    efaktur_unit: Option<String>,
    item_type: String,
    expense_account_id: Option<String>,
    barcode: Option<String>,
    deleted_at: Option<i64>,
}

fn read_item_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ItemRow> {
    Ok(ItemRow {
        id: row.get(0)?,
        sku: row.get(1)?,
        name: row.get(2)?,
        uom: row.get(3)?,
        default_cost: row.get(4)?,
        sell_price: row.get(5)?,
        min_qty: row.get(6)?,
        is_active: row.get(7)?,
        efaktur_opt: row.get(8)?,
        efaktur_code: row.get(9)?,
        efaktur_unit: row.get(10)?,
        item_type: row.get(11)?,
        expense_account_id: row.get(12)?,
        barcode: row.get(13)?,
        deleted_at: row.get(16)?,
    })
}

fn read_item_any(conn: &Connection, id: &str) -> Result<Option<ItemRow>, InvError> {
    conn.query_row(
        &format!("SELECT {ITEM_COLUMNS} FROM items WHERE id = ?"),
        params![id],
        read_item_row,
    )
    .optional()
    .map_err(InvError::from)
}

fn read_item_live(conn: &Connection, id: &str) -> Result<Option<ItemRow>, InvError> {
    conn.query_row(
        &format!("SELECT {ITEM_COLUMNS} FROM items WHERE id = ? AND deleted_at IS NULL"),
        params![id],
        read_item_row,
    )
    .optional()
    .map_err(InvError::from)
}

fn require_active_item(conn: &Connection, id: &str) -> Result<ItemRow, InvError> {
    read_item_live(conn, id)?.ok_or_else(|| InvError::plain(format!("item_not_found: {id}")))
}

fn item_json(row: &ItemRow) -> Value {
    json!({
        "id": row.id.clone(),
        "sku": row.sku.clone(),
        "name": row.name.clone(),
        "uom": row.uom.clone(),
        "defaultCost": row.default_cost.clone(),
        "sellPrice": row.sell_price.clone(),
        "minQty": row.min_qty.clone(),
        "isActive": row.is_active == 1 && row.deleted_at.is_none(),
        "efakturOpt": row.efaktur_opt.clone(),
        "efakturCode": row.efaktur_code.clone(),
        "efakturUnit": row.efaktur_unit.clone(),
        "itemType": if row.item_type == "service" { "service" } else { "stock" },
        "expenseAccountId": row.expense_account_id.clone(),
        "barcode": row.barcode.clone(),
    })
}

/// `isServiceItem` — deleted rows included (reversals read them).
pub(crate) fn is_service_item(conn: &Connection, item_id: &str) -> Result<bool, InvError> {
    let row: Option<String> = conn
        .query_row(
            "SELECT item_type FROM items WHERE id = ?",
            params![item_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(InvError::from)?;
    Ok(row.as_deref() == Some("service"))
}

/// `expenseAccountForItem` — the item's own expense account, else 5900.
pub(crate) fn expense_account_for_item(
    conn: &Connection,
    now: i64,
    item_id: &str,
) -> Result<String, InvError> {
    let account: Option<Option<String>> = conn
        .query_row(
            "SELECT expense_account_id FROM items WHERE id = ?",
            params![item_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(InvError::from)?;
    match account.flatten() {
        Some(id) => Ok(id),
        None => accounting::require_system_account(conn, now, "5900").map_err(ledger_error),
    }
}

/// `requireSellableItem`: live, not soft-deleted and active.
pub(crate) fn require_sellable_item(conn: &Connection, item_id: &str) -> Result<(), InvError> {
    let row: Option<(i64, Option<i64>)> = conn
        .query_row(
            "SELECT is_active, deleted_at FROM items WHERE id = ?",
            params![item_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(InvError::from)?;
    let Some((is_active, deleted_at)) = row else {
        return Err(InvError::plain(format!("item_not_found: {item_id}")));
    };
    if deleted_at.is_some() {
        return Err(InvError::plain(format!("item_not_found: {item_id}")));
    }
    if is_active != 1 {
        return Err(InvError::plain(format!("item_inactive: {item_id}")));
    }
    Ok(())
}

struct TypeFields {
    item_type: Option<String>,
    expense_account_id: Option<Option<String>>,
}

fn normalize_type_fields(
    conn: &Connection,
    item_type: Option<Option<String>>,
    expense_account_id: Option<Option<String>>,
) -> Result<TypeFields, InvError> {
    let mut out = TypeFields {
        item_type: None,
        expense_account_id: None,
    };
    if let Some(value) = item_type.flatten() {
        if value != "stock" && value != "service" {
            return Err(InvError::plain(format!("invalid_item_type: {value}")));
        }
        out.item_type = Some(value);
    }
    if let Some(value) = expense_account_id {
        let id = value.unwrap_or_default();
        if !id.is_empty() {
            let account: Option<(String, i64)> = conn
                .query_row(
                    "SELECT type, is_active FROM chart_of_accounts WHERE id = ?",
                    params![id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(InvError::from)?;
            match account {
                Some((kind, active)) if active == 1 && kind == "expense" => {}
                _ => return Err(InvError::plain(format!("invalid_expense_account: {id}"))),
            }
        }
        out.expense_account_id = Some(if id.is_empty() { None } else { Some(id) });
    }
    Ok(out)
}

struct EfakturFields {
    efaktur_opt: Option<Option<String>>,
    efaktur_code: Option<Option<String>>,
    efaktur_unit: Option<Option<String>>,
}

fn efaktur_code_re() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[0-9]{6}$").expect("valid efaktur code regex"))
}

/// DJP `UM.0001`..`UM.0039`.
fn is_efaktur_unit_code(value: &str) -> bool {
    match value.strip_prefix("UM.") {
        Some(digits) if digits.len() == 4 && digits.chars().all(|c| c.is_ascii_digit()) => {
            matches!(digits.parse::<u32>(), Ok(number) if (1..=39).contains(&number))
        }
        _ => false,
    }
}

fn normalize_efaktur_fields(
    efaktur_opt: Option<Option<String>>,
    efaktur_code: Option<Option<String>>,
    efaktur_unit: Option<Option<String>>,
) -> Result<EfakturFields, InvError> {
    let mut out = EfakturFields {
        efaktur_opt: None,
        efaktur_code: None,
        efaktur_unit: None,
    };
    if let Some(value) = efaktur_opt {
        let value = value.unwrap_or_default();
        if !value.is_empty() && value != "A" && value != "B" {
            return Err(InvError::plain(format!("invalid_efaktur_opt: {value}")));
        }
        out.efaktur_opt = Some(if value.is_empty() { None } else { Some(value) });
    }
    if let Some(value) = efaktur_code {
        let value = jsfmt::js_trim(&value.unwrap_or_default()).to_string();
        if !value.is_empty() && !efaktur_code_re().is_match(&value) {
            return Err(InvError::plain(format!("invalid_efaktur_code: {value}")));
        }
        out.efaktur_code = Some(if value.is_empty() { None } else { Some(value) });
    }
    if let Some(value) = efaktur_unit {
        let value = jsfmt::js_trim(&value.unwrap_or_default()).to_string();
        if !value.is_empty() && !is_efaktur_unit_code(&value) {
            return Err(InvError::plain(format!("invalid_efaktur_unit: {value}")));
        }
        out.efaktur_unit = Some(if value.is_empty() { None } else { Some(value) });
    }
    Ok(out)
}

fn barcode_re() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[A-Za-z0-9-]{4,40}$").expect("valid barcode regex"))
}

/// Tri-state barcode: absent keeps the old value, blank clears it.
fn normalize_barcode(value: Option<Option<String>>) -> Result<Option<Option<String>>, InvError> {
    let Some(value) = value else {
        return Ok(None);
    };
    let trimmed = jsfmt::js_trim(&value.unwrap_or_default()).to_string();
    if trimmed.is_empty() {
        return Ok(Some(None));
    }
    if !barcode_re().is_match(&trimmed) {
        return Err(InvError::plain(format!("invalid_barcode: {trimmed}")));
    }
    Ok(Some(Some(trimmed)))
}

/// `inventory:createItem` input (C4: other modules create items too).
pub(crate) struct CreateItemInput {
    pub sku: Option<String>,
    pub name: String,
    pub uom: Option<String>,
    pub default_cost: Option<String>,
    pub sell_price: Option<String>,
    pub min_qty: Option<Option<String>>,
    pub efaktur_opt: Option<Option<String>>,
    pub efaktur_code: Option<Option<String>>,
    pub efaktur_unit: Option<Option<String>>,
    pub item_type: Option<String>,
    pub expense_account_id: Option<Option<String>>,
    pub barcode: Option<Option<String>>,
    pub created_by_user_id: Option<String>,
}

/// A scan must mean one item, so live items never share a barcode.
fn assert_barcode_free(conn: &Connection, barcode: &str, except_id: &str) -> Result<(), InvError> {
    let clash: Option<String> = conn
        .query_row(
            "SELECT sku FROM items WHERE barcode = ? AND deleted_at IS NULL AND id <> ? LIMIT 1",
            params![barcode, except_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(InvError::from)?;
    match clash {
        Some(sku) => Err(InvError::plain(format!("barcode_exists: {sku}"))),
        None => Ok(()),
    }
}

pub(crate) fn create_item(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    input: &CreateItemInput,
) -> Result<Value, InvError> {
    let transaction = conn.unchecked_transaction().map_err(InvError::from)?;
    let created = create_item_in_tx(&transaction, now, actor, input)?;
    transaction.commit().map_err(InvError::from)?;
    Ok(created)
}

/// `inventory:createItem` body inside the caller's transaction.
pub(crate) fn create_item_in_tx(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    input: &CreateItemInput,
) -> Result<Value, InvError> {
    let id = nanoid::nanoid!();
    let uom = input.uom.clone().unwrap_or_else(|| "pcs".to_string());
    let default_cost = input
        .default_cost
        .clone()
        .unwrap_or_else(|| "0".to_string());
    assert_cost(&default_cost, "default_cost")?;
    let sell_price = input.sell_price.clone().unwrap_or_else(|| "0".to_string());
    assert_cost(&sell_price, "sell_price")?;
    let min_qty = input.min_qty.clone().flatten();
    if let Some(value) = &min_qty {
        assert_cost(value, "min_qty")?;
    }
    let efaktur = normalize_efaktur_fields(
        input.efaktur_opt.clone(),
        input.efaktur_code.clone(),
        input.efaktur_unit.clone(),
    )?;
    let types = normalize_type_fields(
        conn,
        input.item_type.clone().map(Some),
        input.expense_account_id.clone(),
    )?;
    let barcode = normalize_barcode(input.barcode.clone())?.flatten();
    if let Some(code) = &barcode {
        assert_barcode_free(conn, code, &id)?;
    }
    let mut sku = input
        .sku
        .as_deref()
        .map(|value| jsfmt::js_trim(value).to_string())
        .unwrap_or_default();

    if sku.is_empty() {
        sku = sequences::allocate(conn, now, actor, "inventory_item").map_err(core_error)?;
    }
    let inserted = conn.execute(
        "INSERT INTO items (id, sku, name, uom, default_cost, sell_price, min_qty, is_active, \
         efaktur_opt, efaktur_code, efaktur_unit, item_type, expense_account_id, barcode, \
         created_by_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, \
         ?, ?, ?, ?, ?)",
        params![
            id,
            sku,
            input.name,
            uom,
            default_cost,
            sell_price,
            min_qty,
            efaktur.efaktur_opt.clone().flatten(),
            efaktur.efaktur_code.clone().flatten(),
            efaktur.efaktur_unit.clone().flatten(),
            types
                .item_type
                .clone()
                .unwrap_or_else(|| "stock".to_string()),
            types.expense_account_id.clone().flatten(),
            barcode,
            input.created_by_user_id,
            now,
            now
        ],
    );
    if let Err(err) = inserted {
        let message = sqlite_message(&err);
        if message.to_lowercase().contains("unique") {
            return Err(InvError::plain(format!("SKU already exists: {sku}")));
        }
        return Err(InvError::from(err));
    }
    let row = read_item_any(conn, &id)?
        .ok_or_else(|| InvError::plain(format!("item_not_found: {id}")))?;
    let after = item_json(&row);
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor: input.created_by_user_id.as_deref(),
            entity: "item",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(after.clone()),
        },
    )
    .map_err(core_error)?;
    Ok(after)
}

struct UpdateItemInput {
    sku: Option<String>,
    name: Option<String>,
    uom: Option<String>,
    default_cost: Option<String>,
    sell_price: Option<String>,
    min_qty: Option<Option<String>>,
    is_active: Option<bool>,
    efaktur_opt: Option<Option<String>>,
    efaktur_code: Option<Option<String>>,
    efaktur_unit: Option<Option<String>>,
    item_type: Option<String>,
    expense_account_id: Option<Option<String>>,
    barcode: Option<Option<String>>,
}

fn update_item(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    id: &str,
    input: &UpdateItemInput,
) -> Result<Value, InvError> {
    let before = require_active_item(conn, id)?;

    let sku = match input.sku.as_deref() {
        Some(value) if !jsfmt::js_trim(value).is_empty() => jsfmt::js_trim(value).to_string(),
        _ => before.sku.clone(),
    };
    let name = input.name.clone().unwrap_or_else(|| before.name.clone());
    let uom = input.uom.clone().unwrap_or_else(|| before.uom.clone());
    let default_cost = input
        .default_cost
        .clone()
        .unwrap_or_else(|| before.default_cost.clone());
    assert_cost(&default_cost, "default_cost")?;
    let sell_price = input
        .sell_price
        .clone()
        .unwrap_or_else(|| before.sell_price.clone());
    assert_cost(&sell_price, "sell_price")?;
    let min_qty = match &input.min_qty {
        Some(value) => value.clone(),
        None => before.min_qty.clone(),
    };
    if let Some(value) = &min_qty {
        assert_cost(value, "min_qty")?;
    }
    let is_active = match input.is_active {
        Some(value) => i64::from(value),
        None => before.is_active,
    };
    let efaktur = normalize_efaktur_fields(
        input.efaktur_opt.clone(),
        input.efaktur_code.clone(),
        input.efaktur_unit.clone(),
    )?;
    let efaktur_opt = match efaktur.efaktur_opt {
        Some(value) => value,
        None => before.efaktur_opt.clone(),
    };
    let efaktur_code = match efaktur.efaktur_code {
        Some(value) => value,
        None => before.efaktur_code.clone(),
    };
    let efaktur_unit = match efaktur.efaktur_unit {
        Some(value) => value,
        None => before.efaktur_unit.clone(),
    };
    let types = normalize_type_fields(
        conn,
        input.item_type.clone().map(Some),
        input.expense_account_id.clone(),
    )?;
    let item_type = types
        .item_type
        .clone()
        .unwrap_or_else(|| before.item_type.clone());
    let expense_account_id = match types.expense_account_id {
        Some(value) => value,
        None => before.expense_account_id.clone(),
    };
    let barcode = match normalize_barcode(input.barcode.clone())? {
        Some(value) => value,
        None => before.barcode.clone(),
    };
    if let Some(code) = barcode.as_ref().filter(|_| barcode != before.barcode) {
        assert_barcode_free(conn, code, id)?;
    }
    if item_type == "service" && before.item_type != "service" {
        let moved = conn
            .query_row(
                "SELECT 1 FROM stock_movements WHERE item_id = ? LIMIT 1",
                params![id],
                |_| Ok(()),
            )
            .optional()
            .map_err(InvError::from)?;
        if moved.is_some() {
            return Err(InvError::plain(format!("item_has_stock_history: {id}")));
        }
    }

    let updated = conn.execute(
        "UPDATE items SET sku = ?, name = ?, uom = ?, default_cost = ?, sell_price = ?, \
         min_qty = ?, is_active = ?, efaktur_opt = ?, efaktur_code = ?, efaktur_unit = ?, \
         item_type = ?, expense_account_id = ?, barcode = ?, updated_at = ? WHERE id = ?",
        params![
            sku,
            name,
            uom,
            default_cost,
            sell_price,
            min_qty,
            is_active,
            efaktur_opt,
            efaktur_code,
            efaktur_unit,
            item_type,
            expense_account_id,
            barcode,
            now,
            id
        ],
    );
    if let Err(err) = updated {
        let message = sqlite_message(&err);
        if message.to_lowercase().contains("unique") {
            return Err(InvError::plain(format!("SKU already exists: {sku}")));
        }
        return Err(InvError::from(err));
    }

    let after_row =
        read_item_any(conn, id)?.ok_or_else(|| InvError::plain(format!("item_not_found: {id}")))?;
    let before_json = item_json(&before);
    let after = item_json(&after_row);
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor: None,
            entity: "item",
            entity_id: id,
            action: "update",
            before: Some(before_json),
            after: Some(after.clone()),
        },
    )
    .map_err(core_error)?;
    Ok(after)
}

fn has_stock(conn: &Connection, id: &str) -> Result<bool, InvError> {
    let mut statement = conn
        .prepare("SELECT qty FROM stock_levels WHERE item_id = ?")
        .map_err(InvError::from)?;
    let rows = statement
        .query_map(params![id], |row| row.get::<_, String>(0))
        .map_err(InvError::from)?;
    for qty in rows {
        let qty = jsfmt::parse_decimal(&qty.map_err(InvError::from)?).map_err(core_error)?;
        if !qty.is_zero() {
            return Ok(true);
        }
    }
    Ok(false)
}

fn soft_delete_item(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    id: &str,
) -> Result<Value, InvError> {
    let before = require_active_item(conn, id)?;
    if has_stock(conn, id)? {
        return Err(InvError::op(
            "INVENTORY_HAS_STOCK",
            format!("item_has_stock: {id}"),
        ));
    }
    conn.execute(
        "UPDATE items SET deleted_at = ?, updated_at = ? WHERE id = ?",
        params![now, now, id],
    )
    .map_err(InvError::from)?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor: None,
            entity: "item",
            entity_id: id,
            action: "delete",
            before: Some(item_json(&before)),
            after: None,
        },
    )
    .map_err(core_error)?;
    Ok(json!({ "ok": true }))
}

// ── Stock levels and movements ──────────────────────────────────────────

fn level_json(item_id: &str, warehouse_id: &str, qty: &str, avg_cost: &str) -> Value {
    json!({
        "itemId": item_id,
        "warehouseId": warehouse_id,
        "qty": qty,
        "avgCost": avg_cost,
    })
}

fn read_level(
    conn: &Connection,
    item_id: &str,
    warehouse_id: &str,
) -> Result<Option<(Decimal, Decimal)>, InvError> {
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT qty, avg_cost FROM stock_levels WHERE item_id = ? AND warehouse_id = ?",
            params![item_id, warehouse_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(InvError::from)?;
    let Some((qty, avg_cost)) = row else {
        return Ok(None);
    };
    let qty = jsfmt::parse_decimal(&qty).map_err(core_error)?;
    let avg_cost = jsfmt::parse_decimal(&avg_cost).map_err(core_error)?;
    Ok(Some((qty, avg_cost)))
}

/// The stored moving average for one item/warehouse (`restockUnitCost`).
pub(crate) fn avg_cost(
    conn: &Connection,
    item_id: &str,
    warehouse_id: &str,
) -> Result<Option<Decimal>, CoreError> {
    let level: Option<String> = conn
        .query_row(
            "SELECT avg_cost FROM stock_levels WHERE item_id = ? AND warehouse_id = ?",
            params![item_id, warehouse_id],
            |row| row.get(0),
        )
        .optional()?;
    level.map(|value| jsfmt::parse_decimal(&value)).transpose()
}

/// `getStockLevel` (C4 and the `inventory:getStockLevel` channel).
pub(crate) fn get_stock_level(
    conn: &Connection,
    item_id: &str,
    warehouse_id: &str,
) -> Result<Value, InvError> {
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT qty, avg_cost FROM stock_levels WHERE item_id = ? AND warehouse_id = ?",
            params![item_id, warehouse_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(InvError::from)?;
    Ok(match row {
        Some((qty, avg_cost)) => level_json(item_id, warehouse_id, &qty, &avg_cost),
        None => Value::Null,
    })
}

/// A stock-movement input shared by the channel and the C4 consumers.
pub(crate) struct StockMoveInput {
    pub item_id: String,
    pub warehouse_id: String,
    pub qty: String,
    pub unit_cost: Option<String>,
    pub ref_type: Option<String>,
    pub ref_id: Option<String>,
    pub created_by_user_id: Option<String>,
    pub allow_deleted_item: bool,
    pub reverse_at_unit_cost: Option<String>,
    pub ts_utc: Option<i64>,
    pub lot_allocation: Option<LotAllocation>,
}

/// One inserted stock movement: its id and the stored amount strings.
pub(crate) struct StockMoveResult {
    pub id: String,
    pub qty_in: String,
    pub qty_out: String,
    pub unit_cost: String,
}

/// A movement read back for a document (voids and cost lookups).
pub(crate) struct StockMovementRow {
    pub id: String,
    pub item_id: String,
    pub warehouse_id: String,
    pub qty_in: String,
    pub qty_out: String,
    pub unit_cost: String,
}

#[cfg(test)]
/// Count the committed stock movements (rollback tests read only).
pub(crate) fn stock_movement_count(conn: &Connection) -> Result<i64, InvError> {
    conn.query_row("SELECT COUNT(*) FROM stock_movements", [], |row| row.get(0))
        .map_err(InvError::from)
}

/// Movements booked against any of `refs`, in insertion order.
pub(crate) fn movements_for_refs(
    conn: &Connection,
    refs: &[(&str, &str)],
) -> Result<Vec<StockMovementRow>, InvError> {
    if refs.is_empty() {
        return Ok(Vec::new());
    }
    let mut sql = String::from(
        "SELECT id, item_id, warehouse_id, qty_in, qty_out, unit_cost FROM stock_movements WHERE ",
    );
    for index in 0..refs.len() {
        if index > 0 {
            sql.push_str(" OR ");
        }
        sql.push_str("(ref_type = ? AND ref_id = ?)");
    }
    sql.push_str(" ORDER BY rowid ASC");
    let mut values: Vec<&str> = Vec::with_capacity(refs.len() * 2);
    for (ref_type, ref_id) in refs {
        values.push(ref_type);
        values.push(ref_id);
    }
    let mut statement = conn.prepare(&sql).map_err(InvError::from)?;
    let rows = statement
        .query_map(params_from_iter(values), |row| {
            Ok(StockMovementRow {
                id: row.get(0)?,
                item_id: row.get(1)?,
                warehouse_id: row.get(2)?,
                qty_in: row.get(3)?,
                qty_out: row.get(4)?,
                unit_cost: row.get(5)?,
            })
        })
        .map_err(InvError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(InvError::from)?;
    Ok(rows)
}

fn require_stock_item(
    conn: &Connection,
    item_id: &str,
    allow_deleted: bool,
) -> Result<ItemRow, InvError> {
    let row = if allow_deleted {
        read_item_any(conn, item_id)?
    } else {
        read_item_live(conn, item_id)?
    };
    let row = row.ok_or_else(|| InvError::plain(format!("item_not_found: {item_id}")))?;
    if row.item_type == "service" {
        return Err(InvError::plain(format!(
            "service_item_has_no_stock: {item_id}"
        )));
    }
    Ok(row)
}

fn movement_audit(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    input: &StockMoveInput,
    movement_id: &str,
    amounts: (&str, &str, &str),
) -> Result<(), InvError> {
    let (qty_in, qty_out, unit_cost) = amounts;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor: input.created_by_user_id.as_deref(),
            entity: "stock_movement",
            entity_id: movement_id,
            action: "create",
            before: None,
            after: Some(json!({
                "id": movement_id,
                "itemId": input.item_id,
                "warehouseId": input.warehouse_id,
                "qtyIn": qty_in,
                "qtyOut": qty_out,
                "unitCost": unit_cost,
            })),
        },
    )
    .map_err(core_error)
}

fn receive_stock_inner(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    input: &StockMoveInput,
) -> Result<StockMoveResult, InvError> {
    let item = require_stock_item(conn, &input.item_id, input.allow_deleted_item)?;
    let qty = parse_quantity(&input.qty, "qty", false)?;
    let unit_cost_raw = input.unit_cost.clone().unwrap_or(item.default_cost.clone());
    let unit_cost = match jsfmt::parse_decimal(&unit_cost_raw) {
        Ok(value) if !is_negative_text(&unit_cost_raw) => value,
        _ => {
            return Err(InvError::plain(format!(
                "invalid_unit_cost: {unit_cost_raw}"
            )))
        }
    };
    let ts_utc = input.ts_utc.unwrap_or(now);
    let movement_id = nanoid::nanoid!();

    let level = read_level(conn, &input.item_id, &input.warehouse_id)?;
    let (old_qty, old_avg) = level.unwrap_or((zero(), zero()));
    let new_qty = rs20(old_qty + qty);
    let total = rs20(rs20(old_qty * old_avg) + rs20(qty * unit_cost));
    let new_avg = rs20(total / new_qty);

    let qty_string = q(&qty);
    let unit_cost_string = q(&unit_cost);
    let new_qty_string = q(&new_qty);
    let new_avg_string = q(&new_avg);
    let zero_string = q(&zero());

    conn.execute(
        "INSERT INTO stock_movements (id, ts_utc, item_id, warehouse_id, qty_in, qty_out, \
         unit_cost, ref_type, ref_id, created_by_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            movement_id,
            ts_utc,
            input.item_id,
            input.warehouse_id,
            qty_string,
            zero_string,
            unit_cost_string,
            input.ref_type,
            input.ref_id,
            input.created_by_user_id
        ],
    )
    .map_err(InvError::from)?;
    conn.execute(
        "INSERT INTO stock_levels (item_id, warehouse_id, qty, avg_cost) VALUES (?, ?, ?, ?) \
         ON CONFLICT(item_id, warehouse_id) DO UPDATE SET qty = excluded.qty, avg_cost = \
         excluded.avg_cost",
        params![
            input.item_id,
            input.warehouse_id,
            new_qty_string,
            new_avg_string
        ],
    )
    .map_err(InvError::from)?;

    if let Some(LotAllocation::Inbound(entries)) = &input.lot_allocation {
        stock_lots::apply_inbound_lots(
            conn,
            now,
            &movement_id,
            &input.item_id,
            &input.warehouse_id,
            entries,
        )
        .map_err(InvError::from_stock_lot)?;
    }

    movement_audit(
        conn,
        now,
        actor,
        input,
        &movement_id,
        (&qty_string, &zero_string, &unit_cost_string),
    )?;
    Ok(StockMoveResult {
        id: movement_id,
        qty_in: qty_string,
        qty_out: zero_string,
        unit_cost: unit_cost_string,
    })
}

/// One receipt inside the caller's transaction.
pub(crate) fn receive_stock_in_tx(
    tx: &Transaction<'_>,
    now: i64,
    actor: Option<&str>,
    input: &StockMoveInput,
) -> Result<StockMoveResult, InvError> {
    receive_stock_inner(tx, now, actor, input)
}

fn issue_stock_inner(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    input: &StockMoveInput,
) -> Result<StockMoveResult, InvError> {
    require_stock_item(conn, &input.item_id, input.allow_deleted_item)?;
    let qty = parse_quantity(&input.qty, "qty", false)?;

    let level = read_level(conn, &input.item_id, &input.warehouse_id)?;
    let (on_hand, old_avg) = level.unwrap_or((zero(), zero()));
    if qty > on_hand {
        return Err(InvError::op(
            "INVENTORY_INSUFFICIENT_STOCK",
            format!(
                "insufficient_stock: item {} on-hand {} < requested {}",
                input.item_id,
                q(&on_hand),
                q(&qty)
            ),
        ));
    }

    let ts_utc = input.ts_utc.unwrap_or(now);
    let movement_id = nanoid::nanoid!();
    let new_qty = rs20(on_hand - qty);
    let new_qty_string = q(&new_qty);
    let qty_string = q(&qty);
    let mut unit_cost_string = q(&old_avg);
    let mut new_avg_string = q(&old_avg);
    if let Some(raw) = &input.reverse_at_unit_cost {
        let reverse_cost = jsfmt::parse_decimal(raw)
            .map_err(|_| InvError::plain(format!("invalid_unit_cost: {raw}")))?;
        unit_cost_string = q(&reverse_cost);
        if new_qty.is_zero() {
            new_avg_string = q(&zero());
        } else {
            let remaining = rs20(rs20(on_hand * old_avg) - rs20(qty * reverse_cost));
            let avg = if remaining < zero() {
                zero()
            } else {
                rs20(remaining / new_qty)
            };
            new_avg_string = q(&avg);
        }
    }
    let zero_string = q(&zero());

    conn.execute(
        "INSERT INTO stock_movements (id, ts_utc, item_id, warehouse_id, qty_in, qty_out, \
         unit_cost, ref_type, ref_id, created_by_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            movement_id,
            ts_utc,
            input.item_id,
            input.warehouse_id,
            zero_string,
            qty_string,
            unit_cost_string,
            input.ref_type,
            input.ref_id,
            input.created_by_user_id
        ],
    )
    .map_err(InvError::from)?;
    conn.execute(
        "UPDATE stock_levels SET qty = ?, avg_cost = ? WHERE item_id = ? AND warehouse_id = ?",
        params![
            new_qty_string,
            new_avg_string,
            input.item_id,
            input.warehouse_id
        ],
    )
    .map_err(InvError::from)?;

    if let Some(LotAllocation::Outbound(entries)) = &input.lot_allocation {
        stock_lots::apply_outbound_lots(conn, &movement_id, &input.warehouse_id, entries)
            .map_err(InvError::from_stock_lot)?;
    }

    movement_audit(
        conn,
        now,
        actor,
        input,
        &movement_id,
        (&zero_string, &qty_string, &unit_cost_string),
    )?;
    Ok(StockMoveResult {
        id: movement_id,
        qty_in: zero_string,
        qty_out: qty_string,
        unit_cost: unit_cost_string,
    })
}

/// One issue inside the caller's transaction.
pub(crate) fn issue_stock_in_tx(
    tx: &Transaction<'_>,
    now: i64,
    actor: Option<&str>,
    input: &StockMoveInput,
) -> Result<StockMoveResult, InvError> {
    issue_stock_inner(tx, now, actor, input)
}

// ── Warehouses ──────────────────────────────────────────────────────────

struct WarehouseRow {
    id: String,
    code: String,
    name: String,
    is_default: i64,
}

fn warehouse_detail(id: &str, code: &str, name: &str, is_default: i64) -> Value {
    json!({
        "id": id,
        "code": code,
        "name": name,
        "isDefault": is_default == 1,
        "isSystem": code == "MAIN",
    })
}

fn warehouse_json(row: &WarehouseRow) -> Value {
    warehouse_detail(&row.id, &row.code, &row.name, row.is_default)
}

fn read_warehouse(conn: &Connection, id: &str) -> Result<Option<WarehouseRow>, InvError> {
    conn.query_row(
        "SELECT id, code, name, is_default FROM warehouses WHERE id = ?",
        params![id],
        |row| {
            Ok(WarehouseRow {
                id: row.get(0)?,
                code: row.get(1)?,
                name: row.get(2)?,
                is_default: row.get(3)?,
            })
        },
    )
    .optional()
    .map_err(InvError::from)
}

fn require_warehouse(conn: &Connection, id: &str) -> Result<WarehouseRow, InvError> {
    read_warehouse(conn, id)?
        .ok_or_else(|| InvError::op("INVENTORY_NOT_FOUND", format!("warehouse_not_found: {id}")))
}

/// `ensureDefaultWarehouse`: repair the flag, then create MAIN once.
pub(crate) fn ensure_default_warehouse(conn: &Connection, _now: i64) -> Result<Value, InvError> {
    conn.execute(
        "UPDATE warehouses SET is_default = 1 WHERE code = 'MAIN' AND NOT EXISTS \
         (SELECT 1 FROM warehouses WHERE is_default = 1)",
        [],
    )
    .map_err(InvError::from)?;
    if let Some(row) = conn
        .query_row(
            "SELECT id, code, name, is_default FROM warehouses WHERE code = ?",
            params!["MAIN"],
            |row| {
                Ok(WarehouseRow {
                    id: row.get(0)?,
                    code: row.get(1)?,
                    name: row.get(2)?,
                    is_default: row.get(3)?,
                })
            },
        )
        .optional()
        .map_err(InvError::from)?
    {
        return Ok(warehouse_json(&row));
    }
    let id = nanoid::nanoid!();
    conn.execute(
        "INSERT OR IGNORE INTO warehouses (id, code, name, is_default) VALUES (?, ?, ?, ?)",
        params![id, "MAIN", "Main Warehouse", 1],
    )
    .map_err(InvError::from)?;
    let row = conn
        .query_row(
            "SELECT id, code, name, is_default FROM warehouses WHERE code = ?",
            params!["MAIN"],
            |row| {
                Ok(WarehouseRow {
                    id: row.get(0)?,
                    code: row.get(1)?,
                    name: row.get(2)?,
                    is_default: row.get(3)?,
                })
            },
        )
        .optional()
        .map_err(InvError::from)?
        .ok_or_else(|| InvError::plain("warehouse_not_found: MAIN"))?;
    Ok(warehouse_json(&row))
}

fn warehouse_code_re() -> &'static Regex {
    static REGEX: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[A-Z0-9._-]{1,20}$").expect("valid warehouse code regex"))
}

fn normalize_warehouse_code(code: &str) -> Result<String, InvError> {
    let normalized = jsfmt::js_trim(code).to_uppercase();
    if !warehouse_code_re().is_match(&normalized) {
        return Err(InvError::op(
            "INVENTORY_INVALID_INPUT",
            format!("invalid_warehouse_code: {code}"),
        ));
    }
    Ok(normalized)
}

fn create_warehouse(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, InvError> {
    ensure_default_warehouse(conn, now)?;
    let code = normalize_warehouse_code(field_str(payload, "code"))?;
    let name = jsfmt::js_trim(field_str(payload, "name")).to_string();
    if name.is_empty() {
        return Err(InvError::op(
            "INVENTORY_INVALID_INPUT",
            "warehouse_name_required",
        ));
    }
    let is_default = payload.get("isDefault").and_then(Value::as_bool) == Some(true);
    let id = nanoid::nanoid!();
    let transaction = conn.unchecked_transaction().map_err(InvError::from)?;
    let exists = transaction
        .query_row(
            "SELECT 1 FROM warehouses WHERE code = ?",
            params![code],
            |_| Ok(()),
        )
        .optional()
        .map_err(InvError::from)?
        .is_some();
    if exists {
        return Err(InvError::op(
            "INVENTORY_DUPLICATE_CODE",
            format!("warehouse_code_exists: {code}"),
        ));
    }
    if is_default {
        transaction
            .execute("UPDATE warehouses SET is_default = 0", [])
            .map_err(InvError::from)?;
    }
    transaction
        .execute(
            "INSERT INTO warehouses (id, code, name, is_default) VALUES (?, ?, ?, ?)",
            params![id, code, name, i64::from(is_default)],
        )
        .map_err(InvError::from)?;
    let row = read_warehouse(&transaction, &id)?
        .ok_or_else(|| InvError::plain(format!("warehouse_not_found: {id}")))?;
    audit::write(
        &transaction,
        now,
        actor,
        Entry {
            actor: None,
            entity: "warehouse",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(warehouse_json(&row)),
        },
    )
    .map_err(core_error)?;
    transaction.commit().map_err(InvError::from)?;
    Ok(warehouse_json(&row))
}

fn update_warehouse(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, InvError> {
    let id = field_str(payload, "id");
    let transaction = conn.unchecked_transaction().map_err(InvError::from)?;
    let before = read_warehouse(&transaction, id)?
        .ok_or_else(|| InvError::op("INVENTORY_NOT_FOUND", format!("warehouse_not_found: {id}")))?;
    let code = match text(payload, "code") {
        Some(value) => normalize_warehouse_code(value)?,
        None => before.code.clone(),
    };
    if before.code == "MAIN" && code != "MAIN" {
        return Err(InvError::op(
            "INVENTORY_INVALID_INPUT",
            "main_warehouse_code_is_fixed",
        ));
    }
    if code != before.code {
        let exists = transaction
            .query_row(
                "SELECT 1 FROM warehouses WHERE code = ?",
                params![code],
                |_| Ok(()),
            )
            .optional()
            .map_err(InvError::from)?
            .is_some();
        if exists {
            return Err(InvError::op(
                "INVENTORY_DUPLICATE_CODE",
                format!("warehouse_code_exists: {code}"),
            ));
        }
    }
    let name = match text(payload, "name") {
        Some(value) => jsfmt::js_trim(value).to_string(),
        None => before.name.clone(),
    };
    if name.is_empty() {
        return Err(InvError::op(
            "INVENTORY_INVALID_INPUT",
            "warehouse_name_required",
        ));
    }
    let mut is_default = before.is_default;
    match payload.get("isDefault").and_then(Value::as_bool) {
        Some(true) => {
            transaction
                .execute(
                    "UPDATE warehouses SET is_default = 0 WHERE id <> ?",
                    params![id],
                )
                .map_err(InvError::from)?;
            is_default = 1;
        }
        Some(false) if before.is_default == 1 => {
            return Err(InvError::op(
                "INVENTORY_INVALID_INPUT",
                "default_warehouse_required",
            ));
        }
        _ => {}
    }
    transaction
        .execute(
            "UPDATE warehouses SET code = ?, name = ?, is_default = ? WHERE id = ?",
            params![code, name, is_default, id],
        )
        .map_err(InvError::from)?;
    let after = read_warehouse(&transaction, id)?
        .ok_or_else(|| InvError::op("INVENTORY_NOT_FOUND", format!("warehouse_not_found: {id}")))?;
    audit::write(
        &transaction,
        now,
        actor,
        Entry {
            actor: None,
            entity: "warehouse",
            entity_id: id,
            action: "update",
            before: Some(warehouse_json(&before)),
            after: Some(warehouse_json(&after)),
        },
    )
    .map_err(core_error)?;
    transaction.commit().map_err(InvError::from)?;
    Ok(warehouse_json(&after))
}

fn list_warehouses(conn: &Connection, now: i64) -> Result<Value, InvError> {
    ensure_default_warehouse(conn, now)?;
    let mut statement = conn
        .prepare(
            "SELECT id, code, name, is_default FROM warehouses ORDER BY is_default DESC, code ASC",
        )
        .map_err(InvError::from)?;
    let rows = statement
        .query_map([], |row| {
            Ok(WarehouseRow {
                id: row.get(0)?,
                code: row.get(1)?,
                name: row.get(2)?,
                is_default: row.get(3)?,
            })
        })
        .map_err(InvError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(InvError::from)?;
    let warehouses: Vec<Value> = rows.iter().map(warehouse_json).collect();
    Ok(json!({ "ok": true, "warehouses": warehouses }))
}

// ── Stock adjustments ───────────────────────────────────────────────────

struct AdjustmentRow {
    id: String,
    document_number: Option<String>,
    warehouse_id: String,
    warehouse_name: Option<String>,
    kind: String,
    reason: Option<String>,
    status: String,
    posted_at_utc: Option<i64>,
    created_by_user_id: Option<String>,
    created_at: i64,
    updated_at: i64,
}

struct AdjustmentLineRow {
    id: String,
    item_id: String,
    sku: Option<String>,
    name: Option<String>,
    uom: Option<String>,
    system_qty: String,
    counted_qty: String,
    diff_qty: String,
    unit_cost: String,
}

fn read_adjustment_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AdjustmentRow> {
    Ok(AdjustmentRow {
        id: row.get(0)?,
        document_number: row.get(1)?,
        warehouse_id: row.get(2)?,
        warehouse_name: row.get(3)?,
        kind: row.get(4)?,
        reason: row.get(5)?,
        status: row.get(6)?,
        posted_at_utc: row.get(7)?,
        created_by_user_id: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
    })
}

fn read_adjustment(conn: &Connection, id: &str) -> Result<Option<AdjustmentRow>, InvError> {
    conn.query_row(
        &format!("{ADJ_SELECT} WHERE a.id = ?"),
        params![id],
        read_adjustment_row,
    )
    .optional()
    .map_err(InvError::from)
}

fn read_adjustment_lines(conn: &Connection, id: &str) -> Result<Vec<AdjustmentLineRow>, InvError> {
    let mut statement = conn
        .prepare(
            "SELECT l.id, l.item_id, i.sku, i.name, i.uom, l.system_qty, l.counted_qty, \
             l.diff_qty, l.unit_cost FROM stock_adjustment_lines l LEFT JOIN items i ON i.id = \
             l.item_id WHERE l.adjustment_id = ? ORDER BY l.rowid ASC",
        )
        .map_err(InvError::from)?;
    let rows = statement
        .query_map(params![id], |row| {
            Ok(AdjustmentLineRow {
                id: row.get(0)?,
                item_id: row.get(1)?,
                sku: row.get(2)?,
                name: row.get(3)?,
                uom: row.get(4)?,
                system_qty: row.get(5)?,
                counted_qty: row.get(6)?,
                diff_qty: row.get(7)?,
                unit_cost: row.get(8)?,
            })
        })
        .map_err(InvError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(InvError::from)?;
    Ok(rows)
}

fn adjustment_line_json(row: &AdjustmentLineRow) -> Result<Value, InvError> {
    let diff = jsfmt::parse_decimal(&row.diff_qty).map_err(core_error)?;
    let cost = jsfmt::parse_decimal(&row.unit_cost).map_err(core_error)?;
    Ok(json!({
        "id": row.id.clone(),
        "itemId": row.item_id.clone(),
        "sku": row.sku.clone().unwrap_or_default(),
        "name": row.name.clone().unwrap_or_default(),
        "uom": row.uom.clone().unwrap_or_default(),
        "systemQty": row.system_qty.clone(),
        "countedQty": row.counted_qty.clone(),
        "diffQty": row.diff_qty.clone(),
        "unitCost": row.unit_cost.clone(),
        "valueDiff": q(&rs20(diff * cost)),
    }))
}

fn adjustment_json(row: &AdjustmentRow, lines: &[AdjustmentLineRow]) -> Result<Value, InvError> {
    let mut total = zero();
    for line in lines {
        let diff = jsfmt::parse_decimal(&line.diff_qty).map_err(core_error)?;
        let cost = jsfmt::parse_decimal(&line.unit_cost).map_err(core_error)?;
        total = rs20(total + rs20(diff * cost));
    }
    Ok(json!({
        "id": row.id.clone(),
        "documentNumber": row.document_number.clone(),
        "warehouseId": row.warehouse_id.clone(),
        "warehouseName": row.warehouse_name.clone().unwrap_or_default(),
        "kind": row.kind.clone(),
        "reason": row.reason.clone(),
        "status": row.status.clone(),
        "postedAtUtc": row.posted_at_utc,
        "createdByUserId": row.created_by_user_id.clone(),
        "createdAt": row.created_at,
        "updatedAt": row.updated_at,
        "lineCount": lines.len(),
        "totalValueDiff": q(&total),
    }))
}

fn adjustment_snapshot(conn: &Connection, id: &str) -> Result<Value, InvError> {
    let row = read_adjustment(conn, id)?.ok_or_else(|| {
        InvError::op("INVENTORY_NOT_FOUND", format!("adjustment_not_found: {id}"))
    })?;
    let lines = read_adjustment_lines(conn, id)?;
    let mut value = adjustment_json(&row, &lines)?;
    let mut line_values = Vec::with_capacity(lines.len());
    for line in &lines {
        line_values.push(adjustment_line_json(line)?);
    }
    value["lines"] = Value::Array(line_values);
    Ok(value)
}

/// Current valuation cost: the moving average when stock is on hand, else
/// the item's default cost.
fn current_cost(
    conn: &Connection,
    item_id: &str,
    warehouse_id: &str,
    default_cost: &str,
) -> Result<Decimal, InvError> {
    if let Some((qty, avg_cost)) = read_level(conn, item_id, warehouse_id)? {
        if qty > zero() && avg_cost > zero() {
            return Ok(avg_cost);
        }
    }
    jsfmt::parse_decimal(default_cost).map_err(core_error)
}

fn require_item_row(conn: &Connection, item_id: &str) -> Result<ItemRow, InvError> {
    let row = read_item_live(conn, item_id)?
        .ok_or_else(|| InvError::op("INVENTORY_NOT_FOUND", format!("item_not_found: {item_id}")))?;
    if row.item_type == "service" {
        return Err(InvError::op(
            "INVENTORY_INVALID_INPUT",
            format!("service_item_has_no_stock: {item_id}"),
        ));
    }
    Ok(row)
}

fn require_operations_item(conn: &Connection, item_id: &str) -> Result<ItemRow, InvError> {
    let row = conn
        .query_row(
            &format!(
                "SELECT {ITEM_COLUMNS} FROM items WHERE id = ? AND deleted_at IS NULL AND \
                 is_active = 1"
            ),
            params![item_id],
            read_item_row,
        )
        .optional()
        .map_err(InvError::from)?
        .ok_or_else(|| InvError::op("INVENTORY_NOT_FOUND", format!("item_not_found: {item_id}")))?;
    if row.item_type == "service" {
        return Err(InvError::op(
            "INVENTORY_INVALID_INPUT",
            format!("service_item_has_no_stock: {item_id}"),
        ));
    }
    Ok(row)
}

fn assert_unique_items(ids: impl Iterator<Item = String>) -> Result<(), InvError> {
    let mut seen = HashSet::new();
    for id in ids {
        if !seen.insert(id) {
            return Err(InvError::op(
                "INVENTORY_INVALID_INPUT",
                "duplicate_item_in_lines",
            ));
        }
    }
    Ok(())
}

fn write_adjustment_lines(
    conn: &Connection,
    adjustment_id: &str,
    warehouse_id: &str,
    lines: &[(String, String)],
    whole_warehouse: bool,
) -> Result<(), InvError> {
    let mut all = lines.to_vec();
    if whole_warehouse {
        let explicit: HashSet<&str> = lines.iter().map(|(id, _)| id.as_str()).collect();
        let mut statement = conn
            .prepare(
                "SELECT s.item_id, s.qty FROM stock_levels s JOIN items i ON i.id = s.item_id \
                 WHERE s.warehouse_id = ? AND i.deleted_at IS NULL ORDER BY i.sku ASC",
            )
            .map_err(InvError::from)?;
        let stocked = statement
            .query_map(params![warehouse_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(InvError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(InvError::from)?;
        for (item_id, qty) in stocked {
            if !explicit.contains(item_id.as_str()) {
                all.push((item_id, qty));
            }
        }
    }
    if all.is_empty() {
        return Err(InvError::op(
            "INVENTORY_INVALID_INPUT",
            "adjustment_has_no_lines",
        ));
    }
    assert_unique_items(all.iter().map(|(id, _)| id.clone()))?;

    for (item_id, counted_raw) in &all {
        let item = require_item_row(conn, item_id)?;
        let counted = parse_quantity_op(counted_raw, "counted_qty", true)?;
        let system = match read_level(conn, item_id, warehouse_id)? {
            Some((qty, _)) => qty,
            None => zero(),
        };
        let cost = current_cost(conn, item_id, warehouse_id, &item.default_cost)?;
        conn.execute(
            "INSERT INTO stock_adjustment_lines (id, adjustment_id, item_id, system_qty, \
             counted_qty, diff_qty, unit_cost) VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![
                nanoid::nanoid!(),
                adjustment_id,
                item_id,
                q(&system),
                q(&counted),
                q(&rs20(counted - system)),
                q(&cost)
            ],
        )
        .map_err(InvError::from)?;
    }
    Ok(())
}

fn create_adjustment(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, InvError> {
    let warehouse_id = field_str(payload, "warehouseId").to_string();
    let kind = field_str(payload, "kind").to_string();
    let reason = text(payload, "reason").map(str::to_string);
    let whole_warehouse = payload.get("wholeWarehouse").and_then(Value::as_bool) == Some(true);
    if whole_warehouse && kind != "opname" {
        return Err(InvError::op(
            "INVENTORY_INVALID_INPUT",
            "whole_warehouse_requires_opname",
        ));
    }
    let lines = payload_lines(payload, "lines");
    let id = nanoid::nanoid!();
    let transaction = conn.unchecked_transaction().map_err(InvError::from)?;
    require_warehouse(&transaction, &warehouse_id)?;
    let document_number =
        sequences::allocate(&transaction, now, actor, "stock_adjustment").map_err(core_error)?;
    transaction
        .execute(
            "INSERT INTO stock_adjustments (id, document_number, warehouse_id, kind, reason, \
             status, posted_at_utc, created_by_user_id, created_at, updated_at) VALUES (?, ?, ?, \
             ?, ?, 'draft', NULL, ?, ?, ?)",
            params![
                id,
                document_number,
                warehouse_id,
                kind,
                reason,
                actor,
                now,
                now
            ],
        )
        .map_err(InvError::from)?;
    write_adjustment_lines(&transaction, &id, &warehouse_id, &lines, whole_warehouse)?;
    let snapshot = adjustment_snapshot(&transaction, &id)?;
    audit::write(
        &transaction,
        now,
        actor,
        Entry {
            actor,
            entity: "stock_adjustment",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(snapshot.clone()),
        },
    )
    .map_err(core_error)?;
    transaction.commit().map_err(InvError::from)?;
    Ok(snapshot)
}

fn update_adjustment(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, InvError> {
    let id = field_str(payload, "id");
    let transaction = conn.unchecked_transaction().map_err(InvError::from)?;
    let before = read_adjustment(&transaction, id)?.ok_or_else(|| {
        InvError::op("INVENTORY_NOT_FOUND", format!("adjustment_not_found: {id}"))
    })?;
    if before.status != "draft" {
        return Err(InvError::op(
            "INVENTORY_INVALID_STATUS",
            format!("adjustment_not_draft: {id}"),
        ));
    }
    let before_snapshot = adjustment_snapshot(&transaction, id)?;
    let reason = match opt_nullable(payload, "reason") {
        Some(value) => value,
        None => before.reason.clone(),
    };
    let changed = transaction
        .execute(
            "UPDATE stock_adjustments SET reason = ?, updated_at = ? WHERE id = ? AND status = \
             'draft'",
            params![reason, now, id],
        )
        .map_err(InvError::from)?;
    if changed != 1 {
        return Err(InvError::op(
            "INVENTORY_INVALID_STATUS",
            format!("adjustment_not_draft: {id}"),
        ));
    }
    if payload.get("lines").is_some() {
        transaction
            .execute(
                "DELETE FROM stock_adjustment_lines WHERE adjustment_id = ?",
                params![id],
            )
            .map_err(InvError::from)?;
        stock_lots::clear_document_lots(&transaction, "stock_adjustment", id)
            .map_err(InvError::from_stock_lot)?;
        let lines = payload_lines(payload, "lines");
        write_adjustment_lines(&transaction, id, &before.warehouse_id, &lines, false)?;
    }
    let after = adjustment_snapshot(&transaction, id)?;
    audit::write(
        &transaction,
        now,
        actor,
        Entry {
            actor: None,
            entity: "stock_adjustment",
            entity_id: id,
            action: "update",
            before: Some(before_snapshot),
            after: Some(after.clone()),
        },
    )
    .map_err(core_error)?;
    transaction.commit().map_err(InvError::from)?;
    Ok(after)
}

struct PlannedMovement {
    line_id: String,
    item_id: String,
    qty: String,
    unit_cost: Option<String>,
    cost: Decimal,
}

/// Stock in / out typed in by hand, without a purchase or a sale. The books
/// follow: in is Dr 1300 / Cr 3100 (starting stock), out is Dr 5300 / Cr 1300.
/// Mirrors `operations.ts#moveStockByHand`.
fn move_stock_by_hand(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    direction: stock_lots::Direction,
    input: &StockMoveInput,
) -> Result<(), InvError> {
    let inbound = matches!(direction, stock_lots::Direction::In);
    let transaction = conn.unchecked_transaction().map_err(InvError::from)?;
    accounting::assert_period_open(&transaction, now).map_err(ledger_error)?;
    let moved = if inbound {
        receive_stock_in_tx(&transaction, now, actor, input)?
    } else {
        issue_stock_in_tx(&transaction, now, actor, input)?
    };
    let qty = if inbound {
        &moved.qty_in
    } else {
        &moved.qty_out
    };
    let qty = jsfmt::parse_decimal(qty).map_err(core_error)?;
    let unit_cost = jsfmt::parse_decimal(&moved.unit_cost).map_err(core_error)?;
    let value = rs20(qty * unit_cost)
        .round_dp_with_strategy(4, rust_decimal::RoundingStrategy::MidpointAwayFromZero);
    if !value.is_zero() {
        let sku: String = transaction
            .query_row(
                "SELECT sku FROM items WHERE id = ?",
                params![input.item_id],
                |row| row.get(0),
            )
            .map_err(InvError::from)?;
        let other_code = if inbound { "3100" } else { "5300" };
        check_system_account(&transaction, "1300")?;
        let inventory = accounting::require_system_account_in_tx(&transaction, now, "1300")
            .map_err(ledger_error)?;
        check_system_account(&transaction, other_code)?;
        let other = accounting::require_system_account_in_tx(&transaction, now, other_code)
            .map_err(ledger_error)?;
        let (debit_account, credit_account) = if inbound {
            (inventory, other)
        } else {
            (other, inventory)
        };
        let amount = q(&value);
        let currency = region::base_currency(&transaction);
        let line = |account_id: String, debit: &str, credit: &str| LineInput {
            account_id,
            debit: debit.to_string(),
            credit: credit.to_string(),
            currency_code: currency.clone(),
            fx_rate_locked: "1".to_string(),
            original_currency_code: None,
            original_amount: None,
        };
        let journal = JournalInput {
            ts_utc: now,
            memo: format!(
                "{} {sku}",
                if inbound {
                    accounting::memo_text(&transaction, "Stok masuk", "Stock in")
                } else {
                    accounting::memo_text(&transaction, "Stok keluar", "Stock out")
                }
            ),
            ref_type: Some("stock_movement".to_string()),
            ref_id: Some(moved.id.clone()),
            posted_by: actor.map(str::to_string),
            lines: vec![
                line(debit_account, &amount, "0"),
                line(credit_account, "0", &amount),
            ],
        };
        accounting::insert_journal_entry_in_tx(&transaction, now, actor, &journal)
            .map_err(ledger_error)?;
    }
    transaction.commit().map_err(InvError::from)
}

fn check_system_account(conn: &Connection, code: &str) -> Result<(), InvError> {
    let row: Option<(String, i64)> = conn
        .query_row(
            "SELECT id, is_active FROM chart_of_accounts WHERE code = ?",
            params![code],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(InvError::from)?;
    if let Some((id, active)) = row {
        if active != 1 {
            return Err(InvError::op(
                "ACCOUNT_INACTIVE",
                format!("account_inactive: {id}"),
            ));
        }
    }
    Ok(())
}

fn post_adjustment(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, InvError> {
    let id = field_str(payload, "id");
    let before = read_adjustment(conn, id)?.ok_or_else(|| {
        InvError::op("INVENTORY_NOT_FOUND", format!("adjustment_not_found: {id}"))
    })?;
    if before.status != "draft" {
        return Err(InvError::op(
            "INVENTORY_INVALID_STATUS",
            format!("adjustment_not_draft: {id}"),
        ));
    }
    accounting::assert_period_open(conn, now).map_err(ledger_error)?;
    let lines = read_adjustment_lines(conn, id)?;

    // Plan every movement read-only first, in line order, so a refusal
    // (missing item, service item, insufficient stock) writes nothing.
    let mut planned: Vec<PlannedMovement> = Vec::new();
    let mut adjustment_lots: HashMap<String, Option<LotAllocation>> = HashMap::new();
    let mut net = zero();
    for line in &lines {
        let diff = jsfmt::parse_decimal(&line.diff_qty).map_err(core_error)?;
        if diff.is_zero() {
            continue;
        }
        let item: Option<(String, String)> = conn
            .query_row(
                "SELECT default_cost, item_type FROM items WHERE id = ?",
                params![line.item_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(InvError::from)?;
        let Some((default_cost, item_type)) = item else {
            return Err(InvError::plain(format!("item_not_found: {}", line.item_id)));
        };
        if item_type == "service" {
            return Err(InvError::plain(format!(
                "service_item_has_no_stock: {}",
                line.item_id
            )));
        }
        let plan = if diff > zero() {
            let cost = current_cost(conn, &line.item_id, &before.warehouse_id, &default_cost)?;
            let raw = stock_lots::document_lots_for_line(conn, "stock_adjustment", id, &line.id)
                .map_err(InvError::from_stock_lot)?;
            let allocation = stock_lots::resolve_line_lots(
                conn,
                &line.item_id,
                &before.warehouse_id,
                &q(&diff),
                stock_lots::Direction::In,
                true,
                Some(&raw),
            )
            .map_err(InvError::from_stock_lot)?;
            adjustment_lots.insert(line.id.clone(), allocation);
            PlannedMovement {
                line_id: line.id.clone(),
                item_id: line.item_id.clone(),
                qty: q(&diff),
                unit_cost: Some(q(&cost)),
                cost,
            }
        } else {
            let (on_hand, avg_cost) =
                read_level(conn, &line.item_id, &before.warehouse_id)?.unwrap_or((zero(), zero()));
            let requested = rs20(-diff);
            if requested > on_hand {
                return Err(InvError::op(
                    "INVENTORY_INSUFFICIENT_STOCK",
                    format!(
                        "insufficient_stock: item {} on-hand {} < requested {}",
                        line.item_id,
                        q(&on_hand),
                        q(&requested)
                    ),
                ));
            }
            let raw = stock_lots::document_lots_for_line(conn, "stock_adjustment", id, &line.id)
                .map_err(InvError::from_stock_lot)?;
            let allocation = stock_lots::resolve_line_lots(
                conn,
                &line.item_id,
                &before.warehouse_id,
                &q(&requested),
                stock_lots::Direction::Out,
                true,
                Some(&raw),
            )
            .map_err(InvError::from_stock_lot)?;
            adjustment_lots.insert(line.id.clone(), allocation);
            PlannedMovement {
                line_id: line.id.clone(),
                item_id: line.item_id.clone(),
                qty: q(&requested),
                unit_cost: None,
                cost: avg_cost,
            }
        };
        net = rs20(net + rs20(diff * plan.cost));
        planned.push(plan);
    }
    let value = net.round_dp_with_strategy(4, rust_decimal::RoundingStrategy::MidpointAwayFromZero);
    let accounts = if value.is_zero() {
        None
    } else {
        check_system_account(conn, "1300")?;
        check_system_account(conn, "5300")?;
        let inventory =
            accounting::require_system_account(conn, now, "1300").map_err(ledger_error)?;
        let variance =
            accounting::require_system_account(conn, now, "5300").map_err(ledger_error)?;
        Some((inventory, variance))
    };
    let before_snapshot = adjustment_snapshot(conn, id)?;

    let transaction = conn.unchecked_transaction().map_err(InvError::from)?;
    for plan in &planned {
        let input = StockMoveInput {
            item_id: plan.item_id.clone(),
            warehouse_id: before.warehouse_id.clone(),
            qty: plan.qty.clone(),
            unit_cost: plan.unit_cost.clone(),
            ref_type: Some("stock_adjustment".to_string()),
            ref_id: Some(id.to_string()),
            created_by_user_id: actor.map(str::to_string),
            allow_deleted_item: true,
            reverse_at_unit_cost: None,
            ts_utc: None,
            lot_allocation: adjustment_lots.get(&plan.line_id).cloned().flatten(),
        };
        if plan.unit_cost.is_some() {
            receive_stock_inner(&transaction, now, actor, &input)?;
        } else {
            issue_stock_inner(&transaction, now, actor, &input)?;
        }
        transaction
            .execute(
                "UPDATE stock_adjustment_lines SET unit_cost = ? WHERE id = ?",
                params![q(&plan.cost), plan.line_id],
            )
            .map_err(InvError::from)?;
    }

    if let Some((inventory, variance)) = accounts {
        let abs = q(&value.abs());
        let gain = value > zero();
        let debit_account = if gain {
            inventory.clone()
        } else {
            variance.clone()
        };
        let credit_account = if gain { variance } else { inventory };
        let journal = JournalInput {
            ts_utc: now,
            memo: format!(
                "{} {}",
                if before.kind == "opname" {
                    accounting::memo_text(&transaction, "Stok opname", "Stock opname")
                } else {
                    accounting::memo_text(&transaction, "Penyesuaian stok", "Stock adjustment")
                },
                before
                    .document_number
                    .clone()
                    .unwrap_or_else(|| id.to_string())
            ),
            ref_type: Some("stock_adjustment".to_string()),
            ref_id: Some(id.to_string()),
            posted_by: actor.map(str::to_string),
            lines: vec![
                LineInput {
                    account_id: debit_account,
                    debit: abs.clone(),
                    credit: "0".to_string(),
                    currency_code: region::base_currency(conn),
                    fx_rate_locked: "1".to_string(),
                    original_currency_code: None,
                    original_amount: None,
                },
                LineInput {
                    account_id: credit_account,
                    debit: "0".to_string(),
                    credit: abs,
                    currency_code: region::base_currency(conn),
                    fx_rate_locked: "1".to_string(),
                    original_currency_code: None,
                    original_amount: None,
                },
            ],
        };
        accounting::insert_journal_entry_in_tx(&transaction, now, actor, &journal)
            .map_err(ledger_error)?;
    }

    let changed = transaction
        .execute(
            "UPDATE stock_adjustments SET status = 'posted', posted_at_utc = ?, updated_at = ? \
             WHERE id = ? AND status = 'draft'",
            params![now, now, id],
        )
        .map_err(InvError::from)?;
    if changed != 1 {
        return Err(InvError::op(
            "INVENTORY_INVALID_STATUS",
            format!("adjustment_not_draft: {id}"),
        ));
    }
    let after = adjustment_snapshot(&transaction, id)?;
    audit::write(
        &transaction,
        now,
        actor,
        Entry {
            actor,
            entity: "stock_adjustment",
            entity_id: id,
            action: "update",
            before: Some(before_snapshot),
            after: Some(after.clone()),
        },
    )
    .map_err(core_error)?;
    transaction.commit().map_err(InvError::from)?;
    Ok(after)
}

fn list_adjustments(conn: &Connection, payload: &Value) -> Result<Value, InvError> {
    let mut where_parts: Vec<&str> = Vec::new();
    let mut values: Vec<String> = Vec::new();
    if let Some(status) = text(payload, "status") {
        where_parts.push("a.status = ?");
        values.push(status.to_string());
    }
    if let Some(warehouse_id) = text(payload, "warehouseId") {
        where_parts.push("a.warehouse_id = ?");
        values.push(warehouse_id.to_string());
    }
    let where_clause = if where_parts.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", where_parts.join(" AND "))
    };
    let limit = payload_i64(payload, "limit").unwrap_or(UNLIMITED_ROWS);
    let offset = payload_i64(payload, "offset").unwrap_or(0);
    let sql = format!(
        "{ADJ_SELECT} {where_clause} ORDER BY a.created_at DESC, a.rowid DESC LIMIT ? OFFSET ?"
    );
    let mut statement = conn.prepare(&sql).map_err(InvError::from)?;
    let mut bound: Vec<&dyn rusqlite::ToSql> = values
        .iter()
        .map(|value| value as &dyn rusqlite::ToSql)
        .collect();
    bound.push(&limit);
    bound.push(&offset);
    let rows = statement
        .query_map(bound.as_slice(), read_adjustment_row)
        .map_err(InvError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(InvError::from)?;
    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        let lines = read_adjustment_lines(conn, &row.id)?;
        out.push(adjustment_json(row, &lines)?);
    }
    Ok(json!({ "ok": true, "adjustments": out }))
}

fn get_adjustment(conn: &Connection, payload: &Value) -> Result<Value, InvError> {
    let id = field_str(payload, "id");
    let value = match read_adjustment(conn, id)? {
        Some(_) => adjustment_snapshot(conn, id)?,
        None => Value::Null,
    };
    Ok(json!({ "ok": true, "adjustment": value }))
}

// ── Transfers ───────────────────────────────────────────────────────────

struct TransferRow {
    id: String,
    document_number: Option<String>,
    from_warehouse_id: String,
    from_name: Option<String>,
    to_warehouse_id: String,
    to_name: Option<String>,
    status: String,
    note: Option<String>,
    posted_at_utc: Option<i64>,
    created_by_user_id: Option<String>,
    created_at: i64,
    updated_at: i64,
}

struct TransferLineRow {
    id: String,
    item_id: String,
    sku: Option<String>,
    name: Option<String>,
    uom: Option<String>,
    qty: String,
}

fn read_transfer_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<TransferRow> {
    Ok(TransferRow {
        id: row.get(0)?,
        document_number: row.get(1)?,
        from_warehouse_id: row.get(2)?,
        from_name: row.get(3)?,
        to_warehouse_id: row.get(4)?,
        to_name: row.get(5)?,
        status: row.get(6)?,
        note: row.get(7)?,
        posted_at_utc: row.get(8)?,
        created_by_user_id: row.get(9)?,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
    })
}

fn read_transfer(conn: &Connection, id: &str) -> Result<Option<TransferRow>, InvError> {
    conn.query_row(
        &format!("{TRF_SELECT} WHERE t.id = ?"),
        params![id],
        read_transfer_row,
    )
    .optional()
    .map_err(InvError::from)
}

fn read_transfer_lines(conn: &Connection, id: &str) -> Result<Vec<TransferLineRow>, InvError> {
    let mut statement = conn
        .prepare(
            "SELECT l.id, l.item_id, i.sku, i.name, i.uom, l.qty FROM stock_transfer_lines l \
             LEFT JOIN items i ON i.id = l.item_id WHERE l.transfer_id = ? ORDER BY l.rowid ASC",
        )
        .map_err(InvError::from)?;
    let rows = statement
        .query_map(params![id], |row| {
            Ok(TransferLineRow {
                id: row.get(0)?,
                item_id: row.get(1)?,
                sku: row.get(2)?,
                name: row.get(3)?,
                uom: row.get(4)?,
                qty: row.get(5)?,
            })
        })
        .map_err(InvError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(InvError::from)?;
    Ok(rows)
}

fn transfer_json(row: &TransferRow, line_count: usize) -> Value {
    json!({
        "id": row.id.clone(),
        "documentNumber": row.document_number.clone(),
        "fromWarehouseId": row.from_warehouse_id.clone(),
        "fromWarehouseName": row.from_name.clone().unwrap_or_default(),
        "toWarehouseId": row.to_warehouse_id.clone(),
        "toWarehouseName": row.to_name.clone().unwrap_or_default(),
        "status": row.status.clone(),
        "note": row.note.clone(),
        "postedAtUtc": row.posted_at_utc,
        "createdByUserId": row.created_by_user_id.clone(),
        "createdAt": row.created_at,
        "updatedAt": row.updated_at,
        "lineCount": line_count,
    })
}

fn transfer_snapshot(conn: &Connection, id: &str) -> Result<Value, InvError> {
    let row = read_transfer(conn, id)?
        .ok_or_else(|| InvError::op("INVENTORY_NOT_FOUND", format!("transfer_not_found: {id}")))?;
    let lines = read_transfer_lines(conn, id)?;
    let mut value = transfer_json(&row, lines.len());
    let line_values: Vec<Value> = lines
        .iter()
        .map(|line| {
            json!({
                "id": line.id.clone(),
                "itemId": line.item_id.clone(),
                "sku": line.sku.clone().unwrap_or_default(),
                "name": line.name.clone().unwrap_or_default(),
                "uom": line.uom.clone().unwrap_or_default(),
                "qty": line.qty.clone(),
            })
        })
        .collect();
    value["lines"] = Value::Array(line_values);
    Ok(value)
}

fn create_transfer(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, InvError> {
    let from_id = field_str(payload, "fromWarehouseId").to_string();
    let to_id = field_str(payload, "toWarehouseId").to_string();
    if from_id == to_id {
        return Err(InvError::op(
            "INVENTORY_INVALID_INPUT",
            "transfer_same_warehouse",
        ));
    }
    let lines = payload_lines(payload, "lines");
    if lines.is_empty() {
        return Err(InvError::op(
            "INVENTORY_INVALID_INPUT",
            "transfer_has_no_lines",
        ));
    }
    assert_unique_items(lines.iter().map(|(id, _)| id.clone()))?;
    let note = text(payload, "note").map(str::to_string);
    let id = nanoid::nanoid!();
    let transaction = conn.unchecked_transaction().map_err(InvError::from)?;
    require_warehouse(&transaction, &from_id)?;
    require_warehouse(&transaction, &to_id)?;
    let document_number =
        sequences::allocate(&transaction, now, actor, "stock_transfer").map_err(core_error)?;
    transaction
        .execute(
            "INSERT INTO stock_transfers (id, document_number, from_warehouse_id, \
             to_warehouse_id, status, note, posted_at_utc, created_by_user_id, created_at, \
             updated_at) VALUES (?, ?, ?, ?, 'draft', ?, NULL, ?, ?, ?)",
            params![id, document_number, from_id, to_id, note, actor, now, now],
        )
        .map_err(InvError::from)?;
    for (item_id, qty_raw) in &lines {
        require_item_row(&transaction, item_id)?;
        let qty = parse_quantity_op(qty_raw, "qty", false)?;
        transaction
            .execute(
                "INSERT INTO stock_transfer_lines (id, transfer_id, item_id, qty) VALUES (?, ?, ?, ?)",
                params![nanoid::nanoid!(), id, item_id, q(&qty)],
            )
            .map_err(InvError::from)?;
    }
    let snapshot = transfer_snapshot(&transaction, &id)?;
    audit::write(
        &transaction,
        now,
        actor,
        Entry {
            actor,
            entity: "stock_transfer",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(snapshot.clone()),
        },
    )
    .map_err(core_error)?;
    transaction.commit().map_err(InvError::from)?;
    Ok(snapshot)
}

fn post_transfer(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, InvError> {
    let id = field_str(payload, "id");
    let transaction = conn.unchecked_transaction().map_err(InvError::from)?;
    let before = read_transfer(&transaction, id)?
        .ok_or_else(|| InvError::op("INVENTORY_NOT_FOUND", format!("transfer_not_found: {id}")))?;
    if before.status != "draft" {
        return Err(InvError::op(
            "INVENTORY_INVALID_STATUS",
            format!("transfer_not_draft: {id}"),
        ));
    }
    accounting::assert_period_open(&transaction, now).map_err(ledger_error)?;
    let before_snapshot = transfer_snapshot(&transaction, id)?;
    let lines = read_transfer_lines(&transaction, id)?;
    let mut lot_allocations: Vec<Option<LotAllocation>> = Vec::with_capacity(lines.len());
    for line in &lines {
        let raw = stock_lots::document_lots_for_line(&transaction, "stock_transfer", id, &line.id)
            .map_err(InvError::from_stock_lot)?;
        let allocation = stock_lots::resolve_line_lots(
            &transaction,
            &line.item_id,
            &before.from_warehouse_id,
            &line.qty,
            stock_lots::Direction::Out,
            true,
            Some(&raw),
        )
        .map_err(InvError::from_stock_lot)?;
        lot_allocations.push(allocation);
    }
    for (index, line) in lines.iter().enumerate() {
        let allocation = lot_allocations.get(index).cloned().flatten();
        let inbound = allocation.as_ref().map(|allocation| match allocation {
            LotAllocation::Outbound(entries) => LotAllocation::Inbound(
                entries
                    .iter()
                    .map(|row| stock_lots::ResolvedInboundLot {
                        lot_no: row.lot_no.clone(),
                        qty: row.qty.clone(),
                        expiry_date: None,
                        mfg_date: None,
                    })
                    .collect(),
            ),
            LotAllocation::Inbound(entries) => LotAllocation::Inbound(entries.clone()),
        });
        let out = issue_stock_inner(
            &transaction,
            now,
            actor,
            &StockMoveInput {
                item_id: line.item_id.clone(),
                warehouse_id: before.from_warehouse_id.clone(),
                qty: line.qty.clone(),
                unit_cost: None,
                ref_type: Some("stock_transfer".to_string()),
                ref_id: Some(id.to_string()),
                created_by_user_id: actor.map(str::to_string),
                allow_deleted_item: true,
                reverse_at_unit_cost: None,
                ts_utc: None,
                lot_allocation: allocation,
            },
        )?;
        let unit_cost = out.unit_cost;
        receive_stock_inner(
            &transaction,
            now,
            actor,
            &StockMoveInput {
                item_id: line.item_id.clone(),
                warehouse_id: before.to_warehouse_id.clone(),
                qty: line.qty.clone(),
                unit_cost: Some(unit_cost),
                ref_type: Some("stock_transfer".to_string()),
                ref_id: Some(id.to_string()),
                created_by_user_id: actor.map(str::to_string),
                allow_deleted_item: true,
                reverse_at_unit_cost: None,
                ts_utc: None,
                lot_allocation: inbound,
            },
        )?;
    }
    let changed = transaction
        .execute(
            "UPDATE stock_transfers SET status = 'posted', posted_at_utc = ?, updated_at = ? \
             WHERE id = ? AND status = 'draft'",
            params![now, now, id],
        )
        .map_err(InvError::from)?;
    if changed != 1 {
        return Err(InvError::op(
            "INVENTORY_INVALID_STATUS",
            format!("transfer_not_draft: {id}"),
        ));
    }
    let after = transfer_snapshot(&transaction, id)?;
    audit::write(
        &transaction,
        now,
        actor,
        Entry {
            actor,
            entity: "stock_transfer",
            entity_id: id,
            action: "update",
            before: Some(before_snapshot),
            after: Some(after.clone()),
        },
    )
    .map_err(core_error)?;
    transaction.commit().map_err(InvError::from)?;
    Ok(after)
}

fn update_transfer(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, InvError> {
    let id = field_str(payload, "id");
    let transaction = conn.unchecked_transaction().map_err(InvError::from)?;
    let before = read_transfer(&transaction, id)?
        .ok_or_else(|| InvError::op("INVENTORY_NOT_FOUND", format!("transfer_not_found: {id}")))?;
    if before.status != "draft" {
        return Err(InvError::op(
            "INVENTORY_NOT_DRAFT",
            format!("transfer_not_draft: {id}"),
        ));
    }
    let before_snapshot = transfer_snapshot(&transaction, id)?;
    let from_id = text(payload, "fromWarehouseId")
        .map(str::to_string)
        .unwrap_or_else(|| before.from_warehouse_id.clone());
    let to_id = text(payload, "toWarehouseId")
        .map(str::to_string)
        .unwrap_or_else(|| before.to_warehouse_id.clone());
    if from_id == to_id {
        return Err(InvError::op(
            "INVENTORY_INVALID_INPUT",
            "transfer_same_warehouse",
        ));
    }
    require_warehouse(&transaction, &from_id)?;
    require_warehouse(&transaction, &to_id)?;
    let note = match opt_nullable(payload, "note") {
        Some(value) => value,
        None => before.note.clone(),
    };
    if let Some(lines_value) = payload.get("lines") {
        let lines = payload_lines(payload, "lines");
        if lines.is_empty() {
            return Err(InvError::op(
                "INVENTORY_INVALID_INPUT",
                "transfer_has_no_lines",
            ));
        }
        assert_unique_items(lines.iter().map(|(id, _)| id.clone()))?;
        let changed = transaction
            .execute(
                "UPDATE stock_transfers SET from_warehouse_id = ?, to_warehouse_id = ?, note = ?, \
                 updated_at = ? WHERE id = ? AND status = 'draft'",
                params![from_id, to_id, note, now, id],
            )
            .map_err(InvError::from)?;
        if changed != 1 {
            return Err(InvError::op(
                "INVENTORY_NOT_DRAFT",
                format!("transfer_not_draft: {id}"),
            ));
        }
        transaction
            .execute(
                "DELETE FROM stock_transfer_lines WHERE transfer_id = ?",
                params![id],
            )
            .map_err(InvError::from)?;
        stock_lots::clear_document_lots(&transaction, "stock_transfer", id)
            .map_err(InvError::from_stock_lot)?;
        for (item_id, qty_raw) in &lines {
            require_operations_item(&transaction, item_id)?;
            let qty = parse_quantity_op(qty_raw, "qty", false)?;
            transaction
                .execute(
                    "INSERT INTO stock_transfer_lines (id, transfer_id, item_id, qty) VALUES (?, ?, ?, ?)",
                    params![nanoid::nanoid!(), id, item_id, q(&qty)],
                )
                .map_err(InvError::from)?;
        }
        let _ = lines_value;
    } else {
        let changed = transaction
            .execute(
                "UPDATE stock_transfers SET from_warehouse_id = ?, to_warehouse_id = ?, note = ?, \
                 updated_at = ? WHERE id = ? AND status = 'draft'",
                params![from_id, to_id, note, now, id],
            )
            .map_err(InvError::from)?;
        if changed != 1 {
            return Err(InvError::op(
                "INVENTORY_NOT_DRAFT",
                format!("transfer_not_draft: {id}"),
            ));
        }
    }
    let after = transfer_snapshot(&transaction, id)?;
    audit::write(
        &transaction,
        now,
        actor,
        Entry {
            actor,
            entity: "stock_transfer",
            entity_id: id,
            action: "update",
            before: Some(before_snapshot),
            after: Some(after.clone()),
        },
    )
    .map_err(core_error)?;
    transaction.commit().map_err(InvError::from)?;
    Ok(after)
}

fn delete_transfer(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, InvError> {
    let id = field_str(payload, "id");
    let transaction = conn.unchecked_transaction().map_err(InvError::from)?;
    let before = read_transfer(&transaction, id)?
        .ok_or_else(|| InvError::op("INVENTORY_NOT_FOUND", format!("transfer_not_found: {id}")))?;
    if before.status != "draft" {
        return Err(InvError::op(
            "INVENTORY_NOT_DRAFT",
            format!("transfer_not_draft: {id}"),
        ));
    }
    let before_snapshot = transfer_snapshot(&transaction, id)?;
    transaction
        .execute(
            "DELETE FROM stock_transfer_lines WHERE transfer_id = ?",
            params![id],
        )
        .map_err(InvError::from)?;
    stock_lots::clear_document_lots(&transaction, "stock_transfer", id)
        .map_err(InvError::from_stock_lot)?;
    let changed = transaction
        .execute(
            "DELETE FROM stock_transfers WHERE id = ? AND status = 'draft'",
            params![id],
        )
        .map_err(InvError::from)?;
    if changed != 1 {
        return Err(InvError::op(
            "INVENTORY_NOT_DRAFT",
            format!("transfer_not_draft: {id}"),
        ));
    }
    audit::write(
        &transaction,
        now,
        actor,
        Entry {
            actor,
            entity: "stock_transfer",
            entity_id: id,
            action: "delete",
            before: Some(before_snapshot),
            after: None,
        },
    )
    .map_err(core_error)?;
    transaction.commit().map_err(InvError::from)?;
    Ok(json!({ "ok": true }))
}

fn list_transfers(conn: &Connection, payload: &Value) -> Result<Value, InvError> {
    let mut where_parts: Vec<&str> = Vec::new();
    let mut values: Vec<String> = Vec::new();
    if let Some(status) = text(payload, "status") {
        where_parts.push("t.status = ?");
        values.push(status.to_string());
    }
    if let Some(warehouse_id) = text(payload, "warehouseId") {
        where_parts.push("(t.from_warehouse_id = ? OR t.to_warehouse_id = ?)");
        values.push(warehouse_id.to_string());
        values.push(warehouse_id.to_string());
    }
    let where_clause = if where_parts.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", where_parts.join(" AND "))
    };
    let limit = payload_i64(payload, "limit").unwrap_or(UNLIMITED_ROWS);
    let offset = payload_i64(payload, "offset").unwrap_or(0);
    let sql = format!(
        "{TRF_SELECT} {where_clause} ORDER BY t.created_at DESC, t.rowid DESC LIMIT ? OFFSET ?"
    );
    let mut statement = conn.prepare(&sql).map_err(InvError::from)?;
    let mut bound: Vec<&dyn rusqlite::ToSql> = values
        .iter()
        .map(|value| value as &dyn rusqlite::ToSql)
        .collect();
    bound.push(&limit);
    bound.push(&offset);
    let rows = statement
        .query_map(bound.as_slice(), read_transfer_row)
        .map_err(InvError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(InvError::from)?;
    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) AS n FROM stock_transfer_lines WHERE transfer_id = ?",
                params![row.id],
                |row| row.get(0),
            )
            .map_err(InvError::from)?;
        out.push(transfer_json(row, usize::try_from(count).unwrap_or(0)));
    }
    Ok(json!({ "ok": true, "transfers": out }))
}

fn get_transfer(conn: &Connection, payload: &Value) -> Result<Value, InvError> {
    let id = field_str(payload, "id");
    let value = match read_transfer(conn, id)? {
        Some(_) => transfer_snapshot(conn, id)?,
        None => Value::Null,
    };
    Ok(json!({ "ok": true, "transfer": value }))
}

/// `lines` as `(itemId, qty-or-countedQty)` pairs.
fn payload_lines(payload: &Value, key: &str) -> Vec<(String, String)> {
    let Some(Value::Array(lines)) = payload.get(key) else {
        return Vec::new();
    };
    let number_key = if key == "lines" {
        if lines
            .first()
            .and_then(|line| line.get("countedQty"))
            .is_some()
        {
            "countedQty"
        } else {
            "qty"
        }
    } else {
        "qty"
    };
    lines
        .iter()
        .filter_map(|line| {
            Some((
                line.get("itemId").and_then(Value::as_str)?.to_string(),
                line.get(number_key).and_then(Value::as_str)?.to_string(),
            ))
        })
        .collect()
}

// ── Stock card ──────────────────────────────────────────────────────────

fn get_stock_card(conn: &Connection, payload: &Value) -> Result<Value, InvError> {
    let item_id = field_str(payload, "itemId");
    let item: Option<(String, String, String, String)> = conn
        .query_row(
            "SELECT id, sku, name, uom FROM items WHERE id = ?",
            params![item_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(InvError::from)?;
    let Some((item_id, sku, name, uom)) = item else {
        return Err(InvError::op(
            "INVENTORY_NOT_FOUND",
            format!("item_not_found: {item_id}"),
        ));
    };

    let warehouse_id = text(payload, "warehouseId").map(str::to_string);
    let from = payload_i64(payload, "from");
    let to = payload_i64(payload, "to");

    let mut sql = String::from(
        "SELECT id, ts_utc, warehouse_id, qty_in, qty_out, unit_cost, ref_type, ref_id, rowid \
         FROM stock_movements WHERE item_id = ?",
    );
    if warehouse_id.is_some() {
        sql.push_str(" AND warehouse_id = ?");
    }
    if to.is_some() {
        sql.push_str(" AND ts_utc <= ?");
    }

    let mut statement = conn.prepare(&sql).map_err(InvError::from)?;
    let mut bound: Vec<&dyn rusqlite::ToSql> = vec![&item_id];
    if let Some(value) = &warehouse_id {
        bound.push(value);
    }
    if let Some(value) = &to {
        bound.push(value);
    }
    let movements = statement
        .query_map(bound.as_slice(), |row| {
            let movement = (
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, Option<String>>(7)?,
            );
            Ok((movement.1, row.get(8)?, movement))
        })
        .map_err(InvError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(InvError::from)?;
    // Only the display order: costs were fixed when each movement was booked.
    let movements = localtime::oldest_day_first(movements);

    let mut qty = zero();
    let mut value = zero();
    let mut opening_qty = zero();
    let mut opening_value = zero();
    let mut rows: Vec<Value> = Vec::new();
    for (movement_id, ts_utc, movement_warehouse, qty_in, qty_out, unit_cost, ref_type, ref_id) in
        movements
    {
        let delta_qty = rs20(
            jsfmt::parse_decimal(&qty_in).map_err(core_error)?
                - jsfmt::parse_decimal(&qty_out).map_err(core_error)?,
        );
        let delta_value = rs20(delta_qty * jsfmt::parse_decimal(&unit_cost).map_err(core_error)?);
        qty = rs20(qty + delta_qty);
        value = rs20(value + delta_value);
        if let Some(from_ts) = from {
            if ts_utc < from_ts {
                opening_qty = qty;
                opening_value = value;
                continue;
            }
        }
        let (link_type, link_id, document_number) =
            accounting::resolve_document_link(conn, ref_type.as_deref(), ref_id.as_deref())
                .map_err(core_error)?;
        let avg_cost = if qty.is_zero() {
            zero()
        } else {
            rs20(value / qty)
        };
        rows.push(json!({
            "movementId": movement_id,
            "tsUtc": ts_utc,
            "warehouseId": movement_warehouse,
            "qtyIn": qty_in,
            "qtyOut": qty_out,
            "unitCost": unit_cost,
            "value": q(&delta_value),
            "runningQty": q(&qty),
            "runningValue": q(&value),
            "avgCost": q(&avg_cost),
            "refType": ref_type,
            "refId": ref_id,
            "linkType": link_type,
            "linkId": link_id,
            "documentNumber": document_number,
        }));
    }

    Ok(json!({
        "ok": true,
        "card": {
            "itemId": item_id,
            "sku": sku,
            "name": name,
            "uom": uom,
            "warehouseId": warehouse_id,
            "from": from,
            "to": to,
            "openingQty": q(&opening_qty),
            "openingValue": q(&opening_value),
            "closingQty": q(&qty),
            "closingValue": q(&value),
            "rows": rows,
        },
    }))
}

// ── Item / stock channel bodies ─────────────────────────────────────────

fn list_items(conn: &Connection, payload: &Value) -> Result<Value, InvError> {
    let limit = payload_i64(payload, "limit").unwrap_or(UNLIMITED_ROWS);
    let offset = payload_i64(payload, "offset").unwrap_or(0);
    let include_deleted = payload.get("includeDeleted").and_then(Value::as_bool) == Some(true);
    let where_clause = if include_deleted {
        ""
    } else {
        "WHERE deleted_at IS NULL"
    };
    let sql = format!(
        "SELECT {ITEM_COLUMNS} FROM items {where_clause} ORDER BY sku ASC LIMIT ? OFFSET ?"
    );
    let mut statement = conn.prepare(&sql).map_err(InvError::from)?;
    let rows = statement
        .query_map(params![limit, offset], read_item_row)
        .map_err(InvError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(InvError::from)?;
    let items: Vec<Value> = rows.iter().map(item_json).collect();
    Ok(json!({ "ok": true, "items": items }))
}

fn list_stock_levels(conn: &Connection, payload: &Value) -> Result<Value, InvError> {
    let warehouse_id = text(payload, "warehouseId")
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let mut sql = String::from(
        "SELECT s.item_id, s.warehouse_id, s.qty, s.avg_cost, i.sku, i.name, i.uom, i.min_qty \
         FROM stock_levels s JOIN items i ON i.id = s.item_id",
    );
    if warehouse_id.is_some() {
        sql.push_str(" WHERE s.warehouse_id = ?");
    }
    sql.push_str(" ORDER BY i.sku ASC");
    let mut statement = conn.prepare(&sql).map_err(InvError::from)?;
    let mut bound: Vec<&dyn rusqlite::ToSql> = Vec::new();
    if let Some(value) = &warehouse_id {
        bound.push(value);
    }
    let rows = statement
        .query_map(bound.as_slice(), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, Option<String>>(7)?,
            ))
        })
        .map_err(InvError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(InvError::from)?;
    let mut levels = Vec::with_capacity(rows.len());
    for (item_id, row_warehouse, qty_text, avg_cost, sku, name, uom, min_qty) in rows {
        let qty_value = jsfmt::parse_decimal(&qty_text).map_err(core_error)?;
        let avg_value = jsfmt::parse_decimal(&avg_cost).map_err(core_error)?;
        let is_low = match &min_qty {
            Some(threshold) => qty_value <= jsfmt::parse_decimal(threshold).map_err(core_error)?,
            None => false,
        };
        levels.push(json!({
            "itemId": item_id,
            "warehouseId": row_warehouse,
            "qty": qty_text,
            "avgCost": avg_cost,
            "sku": sku,
            "name": name,
            "uom": uom,
            "minQty": min_qty,
            "stockValue": q(&rs20(qty_value * avg_value)),
            "isLow": is_low,
        }));
    }
    let totals = item_stock_totals(conn, warehouse_id.as_deref())?;
    Ok(json!({ "ok": true, "levels": levels, "totals": totals }))
}

fn item_stock_totals(
    conn: &Connection,
    warehouse_id: Option<&str>,
) -> Result<Vec<Value>, InvError> {
    let mut statement = conn
        .prepare(
            "SELECT id, sku, name, uom, min_qty FROM items WHERE deleted_at IS NULL AND \
             item_type = 'stock' ORDER BY sku ASC",
        )
        .map_err(InvError::from)?;
    let items = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        })
        .map_err(InvError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(InvError::from)?;
    let level_sql = if warehouse_id.is_some() {
        "SELECT item_id, qty, avg_cost FROM stock_levels WHERE warehouse_id = ?"
    } else {
        "SELECT item_id, qty, avg_cost FROM stock_levels"
    };
    let mut level_statement = conn.prepare(level_sql).map_err(InvError::from)?;
    let mut bound: Vec<&dyn rusqlite::ToSql> = Vec::new();
    if let Some(value) = &warehouse_id {
        bound.push(value);
    }
    let levels = level_statement
        .query_map(bound.as_slice(), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(InvError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(InvError::from)?;
    let mut sums: std::collections::HashMap<String, (Decimal, Decimal)> = Default::default();
    for (item_id, qty_text, avg_cost) in levels {
        let qty = jsfmt::parse_decimal(&qty_text).map_err(core_error)?;
        let avg = jsfmt::parse_decimal(&avg_cost).map_err(core_error)?;
        let entry = sums.entry(item_id).or_insert_with(|| (zero(), zero()));
        entry.0 = rs20(entry.0 + qty);
        entry.1 = rs20(entry.1 + rs20(qty * avg));
    }
    let mut out = Vec::with_capacity(items.len());
    for (item_id, sku, name, uom, min_qty) in items {
        let (qty, value) = sums
            .get(&item_id)
            .copied()
            .unwrap_or_else(|| (zero(), zero()));
        let avg_cost = if qty.is_zero() {
            zero()
        } else {
            rs20(value / qty)
        };
        let is_low = match &min_qty {
            Some(threshold) => qty <= jsfmt::parse_decimal(threshold).map_err(core_error)?,
            None => false,
        };
        out.push(json!({
            "itemId": item_id,
            "sku": sku,
            "name": name,
            "uom": uom,
            "qty": q(&qty),
            "avgCost": q(&avg_cost),
            "stockValue": q(&value),
            "minQty": min_qty,
            "isLow": is_low,
        }));
    }
    Ok(out)
}

fn list_stock_movements(conn: &Connection, payload: &Value) -> Result<Value, InvError> {
    let item_id = field_str(payload, "itemId");
    let limit = payload_i64(payload, "limit").unwrap_or(UNLIMITED_ROWS);
    let source = "stock_movements WHERE item_id = ?";
    let item = [SqlValue::Text(item_id.to_string())];
    let Some(window) =
        localtime::day_window(conn, source, &item, limit, 0).map_err(InvError::from)?
    else {
        return Ok(json!({ "ok": true, "movements": [] }));
    };
    let mut statement = conn
        .prepare(&format!(
            "SELECT id, ts_utc, item_id, warehouse_id, qty_in, qty_out, unit_cost, ref_type, \
             ref_id, created_by_user_id, rowid FROM {source} AND ts_utc >= ? AND ts_utc <= ?"
        ))
        .map_err(InvError::from)?;
    let rows = statement
        .query_map(params![item_id, window.from, window.to], |row| {
            let movement = json!({
                "id": row.get::<_, String>(0)?,
                "tsUtc": row.get::<_, i64>(1)?,
                "itemId": row.get::<_, String>(2)?,
                "warehouseId": row.get::<_, String>(3)?,
                "qtyIn": row.get::<_, String>(4)?,
                "qtyOut": row.get::<_, String>(5)?,
                "unitCost": row.get::<_, String>(6)?,
                "refType": row.get::<_, Option<String>>(7)?,
                "refId": row.get::<_, Option<String>>(8)?,
                "createdByUserId": row.get::<_, Option<String>>(9)?,
            });
            Ok((row.get(1)?, row.get(10)?, movement))
        })
        .map_err(InvError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(InvError::from)?;
    let rows = localtime::newest_day_first(rows, window.skip, limit);
    Ok(json!({ "ok": true, "movements": rows }))
}

// ── Channel dispatch ────────────────────────────────────────────────────

fn create_item_payload(payload: &Value) -> CreateItemInput {
    CreateItemInput {
        sku: opt_string(payload, "sku"),
        name: field_str(payload, "name").to_string(),
        uom: opt_string(payload, "uom"),
        default_cost: opt_string(payload, "defaultCost"),
        sell_price: opt_string(payload, "sellPrice"),
        min_qty: opt_nullable(payload, "minQty"),
        efaktur_opt: opt_nullable(payload, "efakturOpt"),
        efaktur_code: opt_nullable(payload, "efakturCode"),
        efaktur_unit: opt_nullable(payload, "efakturUnit"),
        item_type: opt_string(payload, "itemType"),
        expense_account_id: opt_nullable(payload, "expenseAccountId"),
        barcode: opt_nullable(payload, "barcode"),
        created_by_user_id: None,
    }
}

fn update_item_payload(payload: &Value) -> UpdateItemInput {
    UpdateItemInput {
        sku: opt_string(payload, "sku"),
        name: opt_string(payload, "name"),
        uom: opt_string(payload, "uom"),
        default_cost: opt_string(payload, "defaultCost"),
        sell_price: opt_string(payload, "sellPrice"),
        min_qty: opt_nullable(payload, "minQty"),
        is_active: payload.get("isActive").and_then(Value::as_bool),
        efaktur_opt: opt_nullable(payload, "efakturOpt"),
        efaktur_code: opt_nullable(payload, "efakturCode"),
        efaktur_unit: opt_nullable(payload, "efakturUnit"),
        item_type: opt_string(payload, "itemType"),
        expense_account_id: opt_nullable(payload, "expenseAccountId"),
        barcode: opt_nullable(payload, "barcode"),
    }
}

fn stock_move_payload(payload: &Value) -> StockMoveInput {
    StockMoveInput {
        item_id: field_str(payload, "itemId").to_string(),
        warehouse_id: field_str(payload, "warehouseId").to_string(),
        qty: field_str(payload, "qty").to_string(),
        unit_cost: opt_string(payload, "unitCost"),
        ref_type: opt_string(payload, "refType"),
        ref_id: opt_string(payload, "refId"),
        created_by_user_id: None,
        allow_deleted_item: false,
        reverse_at_unit_cost: None,
        ts_utc: None,
        lot_allocation: None,
    }
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let now = core.now();
    let conn = &core.conn;
    let result = (|| -> Result<Value, InvError> {
        match channel {
            "inventory:createItem" => {
                let item = create_item(conn, now, ctx_actor, &create_item_payload(payload))?;
                Ok(json!({ "ok": true, "item": item }))
            }
            "inventory:updateItem" => {
                let item = update_item(
                    conn,
                    now,
                    ctx_actor,
                    field_str(payload, "id"),
                    &update_item_payload(payload),
                )?;
                Ok(json!({ "ok": true, "item": item }))
            }
            "inventory:softDeleteItem" => {
                soft_delete_item(conn, now, ctx_actor, field_str(payload, "id"))
            }
            "inventory:listItems" => list_items(conn, payload),
            "inventory:getStockLevel" => {
                let level = get_stock_level(
                    conn,
                    field_str(payload, "itemId"),
                    field_str(payload, "warehouseId"),
                )?;
                Ok(json!({ "ok": true, "level": level }))
            }
            "inventory:listStockLevels" => list_stock_levels(conn, payload),
            "inventory:listStockMovements" => list_stock_movements(conn, payload),
            "inventory:getDefaultWarehouse" => {
                let warehouse = ensure_default_warehouse(conn, now)?;
                Ok(json!({
                    "ok": true,
                    "warehouse": {
                        "id": warehouse.get("id").cloned().unwrap_or(Value::Null),
                        "code": warehouse.get("code").cloned().unwrap_or(Value::Null),
                        "name": warehouse.get("name").cloned().unwrap_or(Value::Null),
                    },
                }))
            }
            "inventory:listWarehouses" => list_warehouses(conn, now),
            "inventory:createWarehouse" => {
                let warehouse = create_warehouse(conn, now, ctx_actor, payload)?;
                Ok(json!({ "ok": true, "warehouse": warehouse }))
            }
            "inventory:updateWarehouse" => {
                let warehouse = update_warehouse(conn, now, ctx_actor, payload)?;
                Ok(json!({ "ok": true, "warehouse": warehouse }))
            }
            "inventory:createAdjustment" => {
                let adjustment = create_adjustment(conn, now, ctx_actor, payload)?;
                Ok(json!({ "ok": true, "adjustment": adjustment }))
            }
            "inventory:updateAdjustment" => {
                let adjustment = update_adjustment(conn, now, ctx_actor, payload)?;
                Ok(json!({ "ok": true, "adjustment": adjustment }))
            }
            "inventory:postAdjustment" => {
                let adjustment = post_adjustment(conn, now, ctx_actor, payload)?;
                Ok(json!({ "ok": true, "adjustment": adjustment }))
            }
            "inventory:getAdjustment" => get_adjustment(conn, payload),
            "inventory:listAdjustments" => list_adjustments(conn, payload),
            "inventory:createTransfer" => {
                let transfer = create_transfer(conn, now, ctx_actor, payload)?;
                Ok(json!({ "ok": true, "transfer": transfer }))
            }
            "inventory:updateTransfer" => {
                let transfer = update_transfer(conn, now, ctx_actor, payload)?;
                Ok(json!({ "ok": true, "transfer": transfer }))
            }
            "inventory:deleteTransfer" => delete_transfer(conn, now, ctx_actor, payload),
            "inventory:postTransfer" => {
                let transfer = post_transfer(conn, now, ctx_actor, payload)?;
                Ok(json!({ "ok": true, "transfer": transfer }))
            }
            "inventory:getTransfer" => get_transfer(conn, payload),
            "inventory:listTransfers" => list_transfers(conn, payload),
            "inventory:getStockCard" => get_stock_card(conn, payload),
            "inventory:receiveStock" => {
                let warehouse = ensure_default_warehouse(conn, now)?;
                let warehouse_id = match text(payload, "warehouseId") {
                    Some(value) if !value.is_empty() => value.to_string(),
                    _ => warehouse
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                };
                let mut input = stock_move_payload(payload);
                input.warehouse_id = warehouse_id.clone();
                let raw_lots =
                    stock_lots::parse_inline_lots(payload).map_err(InvError::from_stock_lot)?;
                input.lot_allocation = stock_lots::resolve_line_lots(
                    conn,
                    &input.item_id,
                    &input.warehouse_id,
                    &input.qty,
                    stock_lots::Direction::In,
                    true,
                    raw_lots.as_deref(),
                )
                .map_err(InvError::from_stock_lot)?;
                move_stock_by_hand(conn, now, ctx_actor, stock_lots::Direction::In, &input)?;
                let level = get_stock_level(conn, &input.item_id, &warehouse_id)?;
                if level.is_null() {
                    return Ok(error(
                        "INVENTORY_ITEM_NOT_FOUND",
                        "stock level not found".to_string(),
                    ));
                }
                Ok(json!({ "ok": true, "level": level }))
            }
            "inventory:issueStock" => {
                let warehouse = ensure_default_warehouse(conn, now)?;
                let warehouse_id = match text(payload, "warehouseId") {
                    Some(value) if !value.is_empty() => value.to_string(),
                    _ => warehouse
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                };
                let mut input = stock_move_payload(payload);
                input.warehouse_id = warehouse_id.clone();
                let raw_lots =
                    stock_lots::parse_inline_lots(payload).map_err(InvError::from_stock_lot)?;
                input.lot_allocation = stock_lots::resolve_line_lots(
                    conn,
                    &input.item_id,
                    &input.warehouse_id,
                    &input.qty,
                    stock_lots::Direction::Out,
                    true,
                    raw_lots.as_deref(),
                )
                .map_err(InvError::from_stock_lot)?;
                move_stock_by_hand(conn, now, ctx_actor, stock_lots::Direction::Out, &input)?;
                let level = get_stock_level(conn, &input.item_id, &warehouse_id)?;
                if level.is_null() {
                    return Ok(error(
                        "INVENTORY_ITEM_NOT_FOUND",
                        "stock level not found".to_string(),
                    ));
                }
                Ok(json!({ "ok": true, "level": level }))
            }
            _ => Ok(guard::internal_error("not wired")),
        }
    })();

    match result {
        Ok(value) => value,
        Err(err) => {
            if channel.starts_with("inventory:createItem")
                || channel.starts_with("inventory:updateItem")
                || channel.starts_with("inventory:softDeleteItem")
                || channel.starts_with("inventory:listItems")
                || channel.starts_with("inventory:getStockLevel")
                || channel.starts_with("inventory:listStockLevels")
                || channel.starts_with("inventory:listStockMovements")
                || channel.starts_with("inventory:getDefaultWarehouse")
            {
                items_envelope(err)
            } else if channel.starts_with("inventory:receiveStock")
                || channel.starts_with("inventory:issueStock")
            {
                if let Some(code) = err.code {
                    if stock_lots::is_lot_code(code) {
                        return err.envelope();
                    }
                }
                if matches!(
                    err.code,
                    Some("INVENTORY_INSUFFICIENT_STOCK" | "PERIOD_CLOSED" | "ACCOUNT_INACTIVE")
                ) {
                    return err.envelope();
                }
                if err.message.to_lowercase().contains("item_not_found") {
                    return error("INVENTORY_ITEM_NOT_FOUND", err.message);
                }
                guard::internal_error(&err.message)
            } else {
                b2_envelope(err)
            }
        }
    }
}
