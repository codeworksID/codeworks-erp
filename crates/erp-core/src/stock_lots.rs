//! Stock lot engine: item settings (D4), lot allocation rules (D5) and
//! expiry status/date rules (D9).
//!
//! Shared by `inventory:*` movements and the `lots:*` channels, and
//! exported for document posting/void paths (todos 5/6).

use std::collections::{HashMap, HashSet};

use chrono::{Duration, NaiveDate};
use rusqlite::{params, Connection, OptionalExtension};
use rust_decimal::Decimal;
use serde_json::{json, Value};

use crate::audit::{self, Entry};
use crate::dispatch::Core;
use crate::{jsfmt, localtime};

// ── Errors ──────────────────────────────────────────────────────────────

/// A refused lot call: the exact plan code and message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum StockLotError {
    LotsNotTracked(String),
    LotsNotAllowed(String),
    LotsRequired(String),
    LotsQtyMismatch(String),
    LotsDuplicate(String),
    SerialQty(String),
    SerialInStock(String),
    LotDateMismatch(String),
    LotNotFound(String),
    LotInsufficient(String),
    SerialsRequired(String),
    NotFound(String),
    NotDraft(String),
    TrackingNotStock(String),
    TrackingLocked(String),
    Internal(String),
}

impl StockLotError {
    pub(crate) fn code(&self) -> Option<&'static str> {
        match self {
            StockLotError::LotsNotTracked(_) => Some("LOTS_NOT_TRACKED"),
            StockLotError::LotsNotAllowed(_) => Some("LOTS_NOT_ALLOWED"),
            StockLotError::LotsRequired(_) => Some("LOTS_REQUIRED"),
            StockLotError::LotsQtyMismatch(_) => Some("LOTS_QTY_MISMATCH"),
            StockLotError::LotsDuplicate(_) => Some("LOTS_DUPLICATE"),
            StockLotError::SerialQty(_) => Some("SERIAL_QTY"),
            StockLotError::SerialInStock(_) => Some("SERIAL_IN_STOCK"),
            StockLotError::LotDateMismatch(_) => Some("LOT_DATE_MISMATCH"),
            StockLotError::LotNotFound(_) => Some("LOT_NOT_FOUND"),
            StockLotError::LotInsufficient(_) => Some("LOT_INSUFFICIENT"),
            StockLotError::SerialsRequired(_) => Some("SERIALS_REQUIRED"),
            StockLotError::NotDraft(_) => Some("NOT_DRAFT"),
            StockLotError::NotFound(_) => Some("NOT_FOUND"),
            StockLotError::TrackingNotStock(_) => Some("TRACKING_NOT_STOCK"),
            StockLotError::TrackingLocked(_) => Some("TRACKING_LOCKED"),
            StockLotError::Internal(_) => None,
        }
    }

    pub(crate) fn message(&self) -> String {
        match self {
            StockLotError::LotsNotTracked(value) => format!("lots_not_tracked: {value}"),
            StockLotError::LotsNotAllowed(value) => format!("lots_not_allowed: {value}"),
            StockLotError::LotsRequired(value) => format!("lots_required: {value}"),
            StockLotError::LotsQtyMismatch(value) => format!("lots_qty_mismatch: {value}"),
            StockLotError::LotsDuplicate(value) => format!("lots_duplicate: {value}"),
            StockLotError::SerialQty(value) => format!("serial_qty: {value}"),
            StockLotError::SerialInStock(value) => format!("serial_in_stock: {value}"),
            StockLotError::LotDateMismatch(value) => format!("lot_date_mismatch: {value}"),
            StockLotError::LotNotFound(value) => format!("lot_not_found: {value}"),
            StockLotError::LotInsufficient(value) => format!("lot_insufficient: {value}"),
            StockLotError::SerialsRequired(value) => format!("serials_required: {value}"),
            StockLotError::NotFound(message)
            | StockLotError::NotDraft(message)
            | StockLotError::Internal(message) => message.clone(),
            StockLotError::TrackingNotStock(value) => format!("tracking_not_stock: {value}"),
            StockLotError::TrackingLocked(value) => format!("tracking_locked: {value}"),
        }
    }

    pub(crate) fn envelope(&self) -> Value {
        match self.code() {
            Some(code) => json!({ "ok": false, "code": code, "message": self.message() }),
            None => crate::guard::internal_error(&self.message()),
        }
    }

    fn item_not_found(id: &str) -> StockLotError {
        StockLotError::NotFound(format!("item_not_found: {id}"))
    }

    fn supplier_not_found(id: &str) -> StockLotError {
        StockLotError::NotFound(format!("supplier_not_found: {id}"))
    }

    fn lot_not_found_id(id: &str) -> StockLotError {
        StockLotError::NotFound(format!("lot_not_found: {id}"))
    }
}

/// The eleven D5 codes every movement/document refusal may answer with.
pub(crate) fn code_from_message(message: &str) -> Option<&'static str> {
    let prefix = message.split(':').next()?;
    match prefix {
        "lots_not_tracked" => Some("LOTS_NOT_TRACKED"),
        "lots_not_allowed" => Some("LOTS_NOT_ALLOWED"),
        "lots_required" => Some("LOTS_REQUIRED"),
        "lots_qty_mismatch" => Some("LOTS_QTY_MISMATCH"),
        "lots_duplicate" => Some("LOTS_DUPLICATE"),
        "serial_qty" => Some("SERIAL_QTY"),
        "serial_in_stock" => Some("SERIAL_IN_STOCK"),
        "lot_date_mismatch" => Some("LOT_DATE_MISMATCH"),
        "lot_not_found" => Some("LOT_NOT_FOUND"),
        "lot_insufficient" => Some("LOT_INSUFFICIENT"),
        "serials_required" => Some("SERIALS_REQUIRED"),
        _ => None,
    }
}

pub(crate) fn is_lot_code(code: &str) -> bool {
    matches!(
        code,
        "LOTS_NOT_TRACKED"
            | "LOTS_NOT_ALLOWED"
            | "LOTS_REQUIRED"
            | "LOTS_QTY_MISMATCH"
            | "LOTS_DUPLICATE"
            | "SERIAL_QTY"
            | "SERIAL_IN_STOCK"
            | "LOT_DATE_MISMATCH"
            | "LOT_NOT_FOUND"
            | "LOT_INSUFFICIENT"
            | "SERIALS_REQUIRED"
    )
}

impl std::fmt::Display for StockLotError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message())
    }
}

impl From<rusqlite::Error> for StockLotError {
    fn from(error: rusqlite::Error) -> StockLotError {
        StockLotError::Internal(error.to_string())
    }
}

impl From<crate::error::CoreError> for StockLotError {
    fn from(error: crate::error::CoreError) -> StockLotError {
        StockLotError::Internal(error.to_string())
    }
}

// ── Types ───────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Tracking {
    None,
    Batch,
    Serial,
}

impl Tracking {
    fn parse(raw: &str) -> Tracking {
        match raw {
            "batch" => Tracking::Batch,
            "serial" => Tracking::Serial,
            _ => Tracking::None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Tracking::None => "none",
            Tracking::Batch => "batch",
            Tracking::Serial => "serial",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Direction {
    In,
    Out,
}

#[derive(Debug, Clone)]
pub(crate) struct RawLot {
    pub lot_no: String,
    pub qty: String,
    pub expiry_date: Option<String>,
    pub mfg_date: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct ResolvedInboundLot {
    pub lot_no: String,
    pub qty: String,
    pub expiry_date: Option<String>,
    pub mfg_date: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct ResolvedOutboundLot {
    pub lot_id: String,
    pub lot_no: String,
    pub qty: String,
}

#[derive(Debug, Clone)]
pub(crate) enum LotAllocation {
    Inbound(Vec<ResolvedInboundLot>),
    Outbound(Vec<ResolvedOutboundLot>),
}

#[derive(Debug, Clone)]
pub(crate) struct AllocationRow {
    pub lot_id: String,
    pub lot_no: String,
    pub expiry_date: Option<String>,
    pub qty: String,
}

#[derive(Debug, Clone)]
pub(crate) struct SuggestResult {
    pub allocations: Vec<AllocationRow>,
    pub short_qty: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ItemSettings {
    item_id: String,
    tracking: Tracking,
    preferred_supplier_id: Option<String>,
    weight_kg: Option<String>,
}

impl ItemSettings {
    fn default_for(item_id: &str) -> ItemSettings {
        ItemSettings {
            item_id: item_id.to_string(),
            tracking: Tracking::None,
            preferred_supplier_id: None,
            weight_kg: None,
        }
    }

    fn to_json(&self) -> Value {
        json!({
            "itemId": self.item_id,
            "tracking": self.tracking.as_str(),
            "preferredSupplierId": self.preferred_supplier_id.clone(),
            "weightKg": self.weight_kg.clone(),
        })
    }
}

struct ItemTracking {
    sku: String,
    service: bool,
    tracking: Tracking,
}

type LotDetailRow = (
    String,
    String,
    String,
    String,
    String,
    Option<String>,
    Option<String>,
);

// ── Decimal helpers ─────────────────────────────────────────────────────

fn dec(raw: &str) -> Result<Decimal, StockLotError> {
    jsfmt::parse_decimal(raw)
        .map_err(|_| StockLotError::Internal(format!("invalid decimal: {raw}")))
}

fn rs20(value: Decimal) -> Decimal {
    jsfmt::round_significant(&value, 20)
}

fn f4(value: &Decimal) -> String {
    jsfmt::to_fixed(value, 4)
}

fn utc_date(unix: i64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp(unix, 0)
        .map(|moment| moment.date_naive().format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "1970-01-01".to_string())
}

fn shift_date(date: &str, days: i64) -> String {
    NaiveDate::parse_from_str(date, "%Y-%m-%d")
        .ok()
        .and_then(|day| day.checked_add_signed(Duration::days(days)))
        .map(|day| day.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| date.to_string())
}

fn lot_status(expiry_date: Option<&str>, today: &str) -> &'static str {
    match expiry_date {
        None => "ok",
        Some(expiry) if expiry < today => "expired",
        Some(expiry) if expiry <= shift_date(today, 30).as_str() => "expiring",
        Some(_) => "ok",
    }
}

fn normalize_weight(raw: Option<String>) -> Result<Option<String>, StockLotError> {
    match raw {
        None => Ok(None),
        Some(text) => Ok(Some(f4(&dec(&text)?))),
    }
}

// ── Reads ───────────────────────────────────────────────────────────────

fn read_item_tracking(
    conn: &Connection,
    item_id: &str,
) -> Result<Option<ItemTracking>, StockLotError> {
    let row: Option<(String, String, String)> = conn
        .query_row(
            "SELECT i.sku, i.item_type, COALESCE(s.tracking, 'none') \
             FROM items i LEFT JOIN item_stock_settings s ON s.item_id = i.id \
             WHERE i.id = ? AND i.deleted_at IS NULL",
            params![item_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    Ok(row.map(|(sku, item_type, tracking)| ItemTracking {
        sku,
        service: item_type == "service",
        tracking: Tracking::parse(&tracking),
    }))
}

fn read_settings(conn: &Connection, item_id: &str) -> Result<Option<ItemSettings>, StockLotError> {
    let row: Option<(String, Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT tracking, preferred_supplier_id, weight_kg FROM item_stock_settings \
             WHERE item_id = ?",
            params![item_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    match row {
        None => Ok(None),
        Some((tracking, preferred_supplier_id, weight_kg)) => Ok(Some(ItemSettings {
            item_id: item_id.to_string(),
            tracking: Tracking::parse(&tracking),
            preferred_supplier_id,
            weight_kg: normalize_weight(weight_kg)?,
        })),
    }
}

fn lot_total_qty(conn: &Connection, lot_id: &str) -> Result<Decimal, StockLotError> {
    let mut stmt = conn.prepare("SELECT qty FROM stock_lot_levels WHERE lot_id = ?")?;
    let rows = stmt.query_map(params![lot_id], |row| row.get::<_, String>(0))?;
    let mut total = Decimal::ZERO;
    for row in rows {
        total = rs20(total + dec(&row?)?);
    }
    Ok(total)
}

fn item_stock_total(conn: &Connection, item_id: &str) -> Result<Decimal, StockLotError> {
    let mut stmt = conn.prepare("SELECT qty FROM stock_levels WHERE item_id = ?")?;
    let rows = stmt.query_map(params![item_id], |row| row.get::<_, String>(0))?;
    let mut total = Decimal::ZERO;
    for row in rows {
        total = rs20(total + dec(&row?)?);
    }
    Ok(total)
}

// ── Item settings (D4) ──────────────────────────────────────────────────

pub(crate) fn get_item_settings(conn: &Connection, item_id: &str) -> Result<Value, StockLotError> {
    if read_item_tracking(conn, item_id)?.is_none() {
        return Err(StockLotError::item_not_found(item_id));
    }
    let settings =
        read_settings(conn, item_id)?.unwrap_or_else(|| ItemSettings::default_for(item_id));
    Ok(json!({ "ok": true, "settings": settings.to_json() }))
}

pub(crate) fn set_item_settings(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, StockLotError> {
    let item_id = payload
        .get("itemId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let item = read_item_tracking(conn, &item_id)?
        .ok_or_else(|| StockLotError::item_not_found(&item_id))?;
    let tracking = Tracking::parse(
        payload
            .get("tracking")
            .and_then(Value::as_str)
            .unwrap_or("none"),
    );
    if item.service && tracking != Tracking::None {
        return Err(StockLotError::TrackingNotStock(item.sku));
    }
    let preferred_supplier_id = payload
        .get("preferredSupplierId")
        .and_then(Value::as_str)
        .map(str::to_string);
    if let Some(supplier_id) = &preferred_supplier_id {
        let exists: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM suppliers WHERE id = ? AND deleted_at IS NULL",
                params![supplier_id],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(StockLotError::supplier_not_found(supplier_id));
        }
    }
    let before =
        read_settings(conn, &item_id)?.unwrap_or_else(|| ItemSettings::default_for(&item_id));
    if tracking != before.tracking && item_stock_total(conn, &item_id)? > Decimal::ZERO {
        return Err(StockLotError::TrackingLocked(item.sku));
    }
    let weight_kg = normalize_weight(
        payload
            .get("weightKg")
            .and_then(Value::as_str)
            .map(str::to_string),
    )?;
    let after = ItemSettings {
        item_id: item_id.clone(),
        tracking,
        preferred_supplier_id,
        weight_kg,
    };
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO item_stock_settings \
         (item_id, tracking, preferred_supplier_id, weight_kg, updated_at) \
         VALUES (?, ?, ?, ?, ?) \
         ON CONFLICT(item_id) DO UPDATE SET \
           tracking = excluded.tracking, \
           preferred_supplier_id = excluded.preferred_supplier_id, \
           weight_kg = excluded.weight_kg, \
           updated_at = excluded.updated_at",
        params![
            item_id,
            after.tracking.as_str(),
            after.preferred_supplier_id.as_deref(),
            after.weight_kg.as_deref(),
            now
        ],
    )?;
    audit::write(
        &tx,
        now,
        actor,
        Entry {
            actor: None,
            entity: "item_stock_settings",
            entity_id: &item_id,
            action: "update",
            before: Some(before.to_json()),
            after: Some(after.to_json()),
        },
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true, "settings": after.to_json() }))
}

// ── Line allocation (D5) ────────────────────────────────────────────────

/// Parse the optional inline `lots` array of an inventory movement request.
pub(crate) fn parse_inline_lots(payload: &Value) -> Result<Option<Vec<RawLot>>, StockLotError> {
    match payload.get("lots") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(items)) => {
            let mut lots = Vec::with_capacity(items.len());
            for item in items {
                let Some(object) = item.as_object() else {
                    return Err(StockLotError::Internal("lots: invalid entry".to_string()));
                };
                lots.push(RawLot {
                    lot_no: object
                        .get("lotNo")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    qty: object
                        .get("qty")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    expiry_date: object
                        .get("expiryDate")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    mfg_date: object
                        .get("mfgDate")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                });
            }
            Ok(Some(lots))
        }
        Some(_) => Err(StockLotError::Internal("lots: not an array".to_string())),
    }
}

fn structural_checks(
    raw: &[RawLot],
    tracking: Tracking,
    sku: &str,
    qty: &Decimal,
) -> Result<(), StockLotError> {
    let mut seen = HashSet::new();
    for entry in raw {
        if !seen.insert(entry.lot_no.as_str()) {
            return Err(StockLotError::LotsDuplicate(entry.lot_no.clone()));
        }
    }
    if tracking == Tracking::Serial {
        for entry in raw {
            if !(dec(&entry.qty)? - Decimal::ONE).is_zero() {
                return Err(StockLotError::SerialQty(sku.to_string()));
            }
        }
    }
    let mut sum = Decimal::ZERO;
    for entry in raw {
        sum = rs20(sum + dec(&entry.qty)?);
    }
    if !(sum - *qty).is_zero() {
        return Err(StockLotError::LotsQtyMismatch(sku.to_string()));
    }
    Ok(())
}

/// Resolve and validate one line's lots before any write. `None` means the
/// item is untracked (or missing, so the movement writer keeps its error).
pub(crate) fn resolve_line_lots(
    conn: &Connection,
    item_id: &str,
    warehouse_id: &str,
    qty: &str,
    direction: Direction,
    moves_stock: bool,
    raw_lots: Option<&[RawLot]>,
) -> Result<Option<LotAllocation>, StockLotError> {
    let Some(item) = read_item_tracking(conn, item_id)? else {
        return Ok(None);
    };
    let raw = raw_lots.unwrap_or(&[]);
    if item.service || item.tracking == Tracking::None {
        if !raw.is_empty() {
            return Err(StockLotError::LotsNotTracked(item.sku));
        }
        return Ok(None);
    }
    if !moves_stock {
        if !raw.is_empty() {
            return Err(StockLotError::LotsNotAllowed(item.sku));
        }
        return Ok(Some(match direction {
            Direction::In => LotAllocation::Inbound(Vec::new()),
            Direction::Out => LotAllocation::Outbound(Vec::new()),
        }));
    }
    let qty = dec(qty)?;
    match direction {
        Direction::In => {
            if raw.is_empty() {
                return Err(StockLotError::LotsRequired(item.sku));
            }
            structural_checks(raw, item.tracking, &item.sku, &qty)?;
            let mut entries = Vec::with_capacity(raw.len());
            for entry in raw {
                let existing: Option<(String, Option<String>, Option<String>)> = conn
                    .query_row(
                        "SELECT id, expiry_date, mfg_date FROM stock_lots \
                         WHERE item_id = ? AND lot_no = ?",
                        params![item_id, entry.lot_no],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                    )
                    .optional()?;
                if let Some((lot_id, stored_expiry, stored_mfg)) = existing {
                    if let (Some(entry_date), Some(stored)) =
                        (entry.expiry_date.as_deref(), stored_expiry.as_deref())
                    {
                        if entry_date != stored {
                            return Err(StockLotError::LotDateMismatch(entry.lot_no.clone()));
                        }
                    }
                    if let (Some(entry_date), Some(stored)) =
                        (entry.mfg_date.as_deref(), stored_mfg.as_deref())
                    {
                        if entry_date != stored {
                            return Err(StockLotError::LotDateMismatch(entry.lot_no.clone()));
                        }
                    }
                    if item.tracking == Tracking::Serial
                        && lot_total_qty(conn, &lot_id)? > Decimal::ZERO
                    {
                        return Err(StockLotError::SerialInStock(entry.lot_no.clone()));
                    }
                }
                entries.push(ResolvedInboundLot {
                    lot_no: entry.lot_no.clone(),
                    qty: f4(&dec(&entry.qty)?),
                    expiry_date: entry.expiry_date.clone(),
                    mfg_date: entry.mfg_date.clone(),
                });
            }
            Ok(Some(LotAllocation::Inbound(entries)))
        }
        Direction::Out => {
            if raw.is_empty() {
                if item.tracking == Tracking::Serial {
                    return Err(StockLotError::SerialsRequired(item.sku));
                }
                let fefo = fefo_allocations(conn, item_id, warehouse_id, &qty)?;
                let entries = fefo
                    .allocations
                    .into_iter()
                    .map(|row| ResolvedOutboundLot {
                        lot_id: row.lot_id,
                        lot_no: row.lot_no,
                        qty: row.qty,
                    })
                    .collect();
                return Ok(Some(LotAllocation::Outbound(entries)));
            }
            structural_checks(raw, item.tracking, &item.sku, &qty)?;
            let mut resolved = Vec::with_capacity(raw.len());
            for entry in raw {
                let lot: Option<String> = conn
                    .query_row(
                        "SELECT id FROM stock_lots WHERE item_id = ? AND lot_no = ?",
                        params![item_id, entry.lot_no],
                        |row| row.get(0),
                    )
                    .optional()?;
                let Some(lot_id) = lot else {
                    return Err(StockLotError::LotNotFound(entry.lot_no.clone()));
                };
                resolved.push((lot_id, entry.lot_no.clone(), dec(&entry.qty)?));
            }
            for (lot_id, lot_no, entry_qty) in &resolved {
                let level: Option<String> = conn
                    .query_row(
                        "SELECT qty FROM stock_lot_levels WHERE lot_id = ? AND warehouse_id = ?",
                        params![lot_id, warehouse_id],
                        |row| row.get(0),
                    )
                    .optional()?;
                let available = match level {
                    Some(raw) => dec(&raw)?,
                    None => Decimal::ZERO,
                };
                if *entry_qty > available {
                    return Err(StockLotError::LotInsufficient(lot_no.clone()));
                }
            }
            Ok(Some(LotAllocation::Outbound(
                resolved
                    .into_iter()
                    .map(|(lot_id, lot_no, entry_qty)| ResolvedOutboundLot {
                        lot_id,
                        lot_no,
                        qty: f4(&entry_qty),
                    })
                    .collect(),
            )))
        }
    }
}

/// FEFO: expiry ascending with NULL last, then lot_no, created_at, id.
pub(crate) fn fefo_allocations(
    conn: &Connection,
    item_id: &str,
    warehouse_id: &str,
    qty: &Decimal,
) -> Result<SuggestResult, StockLotError> {
    let mut stmt = conn.prepare(
        "SELECT l.id, l.lot_no, l.expiry_date, v.qty \
         FROM stock_lots l JOIN stock_lot_levels v ON v.lot_id = l.id \
         WHERE l.item_id = ? AND v.warehouse_id = ? \
         ORDER BY (l.expiry_date IS NULL), l.expiry_date ASC, l.lot_no ASC, \
                  l.created_at ASC, l.id ASC",
    )?;
    let rows = stmt.query_map(params![item_id, warehouse_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, String>(3)?,
        ))
    })?;
    let mut remaining = *qty;
    let mut allocations = Vec::new();
    for row in rows {
        if remaining <= Decimal::ZERO {
            break;
        }
        let (lot_id, lot_no, expiry_date, level_raw) = row?;
        let level_qty = dec(&level_raw)?;
        if level_qty <= Decimal::ZERO {
            continue;
        }
        let take = if level_qty < remaining {
            level_qty
        } else {
            remaining
        };
        allocations.push(AllocationRow {
            lot_id,
            lot_no,
            expiry_date,
            qty: f4(&take),
        });
        remaining = rs20(remaining - take);
    }
    let short = if remaining < Decimal::ZERO {
        Decimal::ZERO
    } else {
        remaining
    };
    Ok(SuggestResult {
        allocations,
        short_qty: f4(&short),
    })
}

// ── Apply / reversal (D5, inside the caller's transaction) ──────────────

pub(crate) fn apply_inbound_lots(
    conn: &Connection,
    now: i64,
    movement_id: &str,
    item_id: &str,
    warehouse_id: &str,
    entries: &[ResolvedInboundLot],
) -> Result<(), StockLotError> {
    for entry in entries {
        let existing: Option<(String, Option<String>, Option<String>)> = conn
            .query_row(
                "SELECT id, expiry_date, mfg_date FROM stock_lots \
                 WHERE item_id = ? AND lot_no = ?",
                params![item_id, entry.lot_no],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        let lot_id = match existing {
            Some((id, expiry_date, mfg_date)) => {
                if (expiry_date.is_none() && entry.expiry_date.is_some())
                    || (mfg_date.is_none() && entry.mfg_date.is_some())
                {
                    conn.execute(
                        "UPDATE stock_lots SET expiry_date = COALESCE(expiry_date, ?), \
                         mfg_date = COALESCE(mfg_date, ?) WHERE id = ?",
                        params![entry.expiry_date, entry.mfg_date, id],
                    )?;
                }
                id
            }
            None => {
                let id = nanoid::nanoid!();
                conn.execute(
                    "INSERT INTO stock_lots \
                     (id, item_id, lot_no, expiry_date, mfg_date, created_at) \
                     VALUES (?, ?, ?, ?, ?, ?)",
                    params![
                        id,
                        item_id,
                        entry.lot_no,
                        entry.expiry_date,
                        entry.mfg_date,
                        now
                    ],
                )?;
                id
            }
        };
        let level: Option<String> = conn
            .query_row(
                "SELECT qty FROM stock_lot_levels WHERE lot_id = ? AND warehouse_id = ?",
                params![lot_id, warehouse_id],
                |row| row.get(0),
            )
            .optional()?;
        let current = match level {
            Some(raw) => dec(&raw)?,
            None => Decimal::ZERO,
        };
        let entry_qty = dec(&entry.qty)?;
        conn.execute(
            "INSERT INTO stock_lot_levels (lot_id, warehouse_id, qty) VALUES (?, ?, ?) \
             ON CONFLICT(lot_id, warehouse_id) DO UPDATE SET qty = excluded.qty",
            params![lot_id, warehouse_id, f4(&rs20(current + entry_qty))],
        )?;
        conn.execute(
            "INSERT INTO stock_movement_lots (movement_id, lot_id, qty) VALUES (?, ?, ?)",
            params![movement_id, lot_id, f4(&entry_qty)],
        )?;
    }
    Ok(())
}

pub(crate) fn apply_outbound_lots(
    conn: &Connection,
    movement_id: &str,
    warehouse_id: &str,
    entries: &[ResolvedOutboundLot],
) -> Result<(), StockLotError> {
    for entry in entries {
        let level: Option<String> = conn
            .query_row(
                "SELECT qty FROM stock_lot_levels WHERE lot_id = ? AND warehouse_id = ?",
                params![entry.lot_id, warehouse_id],
                |row| row.get(0),
            )
            .optional()?;
        let current = match level {
            Some(raw) => dec(&raw)?,
            None => Decimal::ZERO,
        };
        let entry_qty = dec(&entry.qty)?;
        if entry_qty > current {
            return Err(StockLotError::LotInsufficient(entry.lot_no.clone()));
        }
        conn.execute(
            "UPDATE stock_lot_levels SET qty = ? WHERE lot_id = ? AND warehouse_id = ?",
            params![f4(&rs20(current - entry_qty)), entry.lot_id, warehouse_id],
        )?;
        conn.execute(
            "INSERT INTO stock_movement_lots (movement_id, lot_id, qty) VALUES (?, ?, ?)",
            params![movement_id, entry.lot_id, f4(&entry_qty)],
        )?;
    }
    Ok(())
}

/// Reversal/transfer helper: copies the original movement's lot rows onto
/// the reversing movement and adjusts levels in that movement's direction.
/// Taking stock out validates availability first (LOT_INSUFFICIENT).
#[allow(dead_code)] // wired by document void/transfer flows in todos 5/6.
pub(crate) fn reverse_movement_lots(
    conn: &Connection,
    original_movement_id: &str,
    reversing_movement_id: &str,
) -> Result<(), StockLotError> {
    let reversing: Option<(String, String, String)> = conn
        .query_row(
            "SELECT warehouse_id, qty_in, qty_out FROM stock_movements WHERE id = ?",
            params![reversing_movement_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((warehouse_id, qty_in, _qty_out)) = reversing else {
        return Err(StockLotError::NotFound(format!(
            "movement_not_found: {reversing_movement_id}"
        )));
    };
    let mut stmt = conn.prepare(
        "SELECT ml.lot_id, l.lot_no, ml.qty \
         FROM stock_movement_lots ml JOIN stock_lots l ON l.id = ml.lot_id \
         WHERE ml.movement_id = ? ORDER BY ml.rowid ASC",
    )?;
    let rows = stmt
        .query_map(params![original_movement_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    if rows.is_empty() {
        return Ok(());
    }
    let inbound = dec(&qty_in)? > Decimal::ZERO;
    if inbound {
        for (lot_id, _lot_no, qty_raw) in &rows {
            let level: Option<String> = conn
                .query_row(
                    "SELECT qty FROM stock_lot_levels WHERE lot_id = ? AND warehouse_id = ?",
                    params![lot_id, warehouse_id],
                    |row| row.get(0),
                )
                .optional()?;
            let current = match level {
                Some(raw) => dec(&raw)?,
                None => Decimal::ZERO,
            };
            let qty = dec(qty_raw)?;
            conn.execute(
                "INSERT INTO stock_lot_levels (lot_id, warehouse_id, qty) VALUES (?, ?, ?) \
                 ON CONFLICT(lot_id, warehouse_id) DO UPDATE SET qty = excluded.qty",
                params![lot_id, warehouse_id, f4(&rs20(current + qty))],
            )?;
            conn.execute(
                "INSERT INTO stock_movement_lots (movement_id, lot_id, qty) VALUES (?, ?, ?)",
                params![reversing_movement_id, lot_id, f4(&qty)],
            )?;
        }
        return Ok(());
    }
    for (lot_id, lot_no, qty_raw) in &rows {
        let level: Option<String> = conn
            .query_row(
                "SELECT qty FROM stock_lot_levels WHERE lot_id = ? AND warehouse_id = ?",
                params![lot_id, warehouse_id],
                |row| row.get(0),
            )
            .optional()?;
        let available = match level {
            Some(raw) => dec(&raw)?,
            None => Decimal::ZERO,
        };
        if dec(qty_raw)? > available {
            return Err(StockLotError::LotInsufficient(lot_no.clone()));
        }
    }
    for (lot_id, _lot_no, qty_raw) in &rows {
        let level: Option<String> = conn
            .query_row(
                "SELECT qty FROM stock_lot_levels WHERE lot_id = ? AND warehouse_id = ?",
                params![lot_id, warehouse_id],
                |row| row.get(0),
            )
            .optional()?;
        let available = match level {
            Some(raw) => dec(&raw)?,
            None => Decimal::ZERO,
        };
        let qty = dec(qty_raw)?;
        conn.execute(
            "UPDATE stock_lot_levels SET qty = ? WHERE lot_id = ? AND warehouse_id = ?",
            params![f4(&rs20(available - qty)), lot_id, warehouse_id],
        )?;
        conn.execute(
            "INSERT INTO stock_movement_lots (movement_id, lot_id, qty) VALUES (?, ?, ?)",
            params![reversing_movement_id, lot_id, f4(&qty)],
        )?;
    }
    Ok(())
}

// ── Channels ────────────────────────────────────────────────────────────

pub(crate) fn list_lots(
    conn: &Connection,
    now: i64,
    payload: &Value,
) -> Result<Value, StockLotError> {
    let item_id = payload.get("itemId").and_then(Value::as_str);
    let warehouse_id = payload.get("warehouseId").and_then(Value::as_str);
    let expiring_within = payload.get("expiringWithinDays").and_then(Value::as_i64);
    let include_empty = payload
        .get("includeEmpty")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let today = utc_date(now);
    let cutoff = expiring_within.map(|days| shift_date(&today, days));
    let mut stmt = conn.prepare(
        "SELECT l.id, l.item_id, i.sku, i.name, l.lot_no, l.expiry_date, l.mfg_date \
         FROM stock_lots l JOIN items i ON i.id = l.item_id \
         WHERE (?1 IS NULL OR l.item_id = ?1) \
         ORDER BY (l.expiry_date IS NULL), l.expiry_date ASC, i.sku ASC, l.lot_no ASC",
    )?;
    let rows = stmt
        .query_map(params![item_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut lots = Vec::new();
    for (id, row_item_id, sku, item_name, lot_no, expiry_date, mfg_date) in rows {
        let qty = if let Some(warehouse_id) = warehouse_id {
            let level: Option<String> = conn
                .query_row(
                    "SELECT qty FROM stock_lot_levels WHERE lot_id = ? AND warehouse_id = ?",
                    params![id, warehouse_id],
                    |row| row.get(0),
                )
                .optional()?;
            let Some(raw) = level else { continue };
            dec(&raw)?
        } else {
            lot_total_qty(conn, &id)?
        };
        if !include_empty && qty <= Decimal::ZERO {
            continue;
        }
        if let Some(cutoff) = &cutoff {
            match &expiry_date {
                Some(expiry) if expiry <= cutoff => {}
                _ => continue,
            }
        }
        let status = lot_status(expiry_date.as_deref(), &today);
        lots.push(json!({
            "id": id,
            "itemId": row_item_id,
            "sku": sku,
            "itemName": item_name,
            "lotNo": lot_no,
            "expiryDate": expiry_date,
            "mfgDate": mfg_date,
            "qty": f4(&qty),
            "status": status,
        }));
    }
    Ok(json!({ "ok": true, "lots": lots }))
}

pub(crate) fn get_lot(conn: &Connection, now: i64, id: &str) -> Result<Value, StockLotError> {
    let row: Option<LotDetailRow> = conn
        .query_row(
            "SELECT l.id, l.item_id, i.sku, i.name, l.lot_no, l.expiry_date, l.mfg_date \
             FROM stock_lots l JOIN items i ON i.id = l.item_id WHERE l.id = ?",
            params![id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            },
        )
        .optional()?;
    let Some((lot_id, item_id, sku, item_name, lot_no, expiry_date, mfg_date)) = row else {
        return Err(StockLotError::lot_not_found_id(id));
    };
    let mut stmt = conn.prepare(
        "SELECT v.warehouse_id, w.code, w.name, v.qty \
         FROM stock_lot_levels v JOIN warehouses w ON w.id = v.warehouse_id \
         WHERE v.lot_id = ? ORDER BY w.code ASC",
    )?;
    let levels = stmt
        .query_map(params![lot_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut total = Decimal::ZERO;
    let mut level_json = Vec::with_capacity(levels.len());
    for (warehouse_id, code, name, qty_raw) in levels {
        let qty = dec(&qty_raw)?;
        total = rs20(total + qty);
        level_json.push(json!({
            "warehouseId": warehouse_id,
            "warehouseCode": code,
            "warehouseName": name,
            "qty": f4(&qty),
        }));
    }
    let status = lot_status(expiry_date.as_deref(), &utc_date(now));
    Ok(json!({
        "ok": true,
        "lot": {
            "id": lot_id,
            "itemId": item_id,
            "sku": sku,
            "itemName": item_name,
            "lotNo": lot_no,
            "expiryDate": expiry_date,
            "mfgDate": mfg_date,
            "qty": f4(&total),
            "status": status,
            "levels": level_json,
        },
    }))
}

pub(crate) fn suggest_lots(conn: &Connection, payload: &Value) -> Result<Value, StockLotError> {
    let item_id = payload
        .get("itemId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let warehouse_id = payload
        .get("warehouseId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let qty = dec(payload
        .get("qty")
        .and_then(Value::as_str)
        .unwrap_or_default())?;
    let item =
        read_item_tracking(conn, item_id)?.ok_or_else(|| StockLotError::item_not_found(item_id))?;
    if item.service || item.tracking == Tracking::None {
        return Err(StockLotError::LotsNotTracked(item.sku));
    }
    if item.tracking == Tracking::Serial && qty.fract() != Decimal::ZERO {
        return Err(StockLotError::SerialQty(item.sku));
    }
    let suggestion = fefo_allocations(conn, item_id, warehouse_id, &qty)?;
    let allocations: Vec<Value> = suggestion
        .allocations
        .into_iter()
        .map(|row| {
            json!({
                "lotId": row.lot_id,
                "lotNo": row.lot_no,
                "expiryDate": row.expiry_date,
                "qty": row.qty,
            })
        })
        .collect();
    Ok(json!({
        "ok": true,
        "allocations": allocations,
        "shortQty": suggestion.short_qty,
    }))
}

// ── Document lots (D7) ──────────────────────────────────────────────────

#[derive(Clone, Debug)]
pub(crate) struct DocLotInput {
    pub line_id: String,
    pub lots: Vec<RawLot>,
}

#[derive(Clone, Debug)]
pub(crate) struct StoredDocLot {
    pub line_id: String,
    pub lot_no: String,
    pub qty: String,
    pub expiry_date: Option<String>,
    pub mfg_date: Option<String>,
}

type DocHeaderRow = (String, Option<String>, Option<String>, Option<String>);

struct DocHeader {
    status: String,
    _warehouse_id: Option<String>,
    receipt_id: Option<String>,
    delivery_order_id: Option<String>,
}

struct DocLine {
    item_id: Option<String>,
    qty: Option<String>,
    diff_qty: Option<String>,
    restock: Option<i64>,
}

fn read_document_header(
    conn: &Connection,
    doc_type: &str,
    doc_id: &str,
) -> Result<Option<DocHeader>, StockLotError> {
    let sql = match doc_type {
        "goods_receipt" => "SELECT status, warehouse_id, NULL, NULL FROM goods_receipts WHERE id = ? AND deleted_at IS NULL",
        "vendor_bill" => "SELECT status, NULL, goods_receipt_id, NULL FROM vendor_bills WHERE id = ? AND deleted_at IS NULL",
        "sales_credit_note" => "SELECT status, NULL, NULL, NULL FROM sales_credit_notes WHERE id = ? AND deleted_at IS NULL",
        "stock_adjustment" => "SELECT status, warehouse_id, NULL, NULL FROM stock_adjustments WHERE id = ?",
        "delivery_order" => "SELECT status, warehouse_id, NULL, NULL FROM delivery_orders WHERE id = ? AND deleted_at IS NULL",
        "sales_invoice" => "SELECT status, NULL, NULL, delivery_order_id FROM sales_invoices WHERE id = ? AND deleted_at IS NULL",
        "purchase_debit_note" => "SELECT status, NULL, NULL, NULL FROM purchase_debit_notes WHERE id = ? AND deleted_at IS NULL",
        "stock_transfer" => "SELECT status, from_warehouse_id, NULL, NULL FROM stock_transfers WHERE id = ?",
        _ => return Ok(None),
    };
    let row: Option<DocHeaderRow> = conn
        .query_row(sql, params![doc_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .optional()?;
    Ok(row.map(
        |(status, warehouse_id, receipt_id, delivery_order_id)| DocHeader {
            status,
            _warehouse_id: warehouse_id,
            receipt_id,
            delivery_order_id,
        },
    ))
}

fn read_document_lines(
    conn: &Connection,
    doc_type: &str,
    doc_id: &str,
) -> Result<HashMap<String, DocLine>, StockLotError> {
    let sql = match doc_type {
        "goods_receipt" => "SELECT id, item_id, qty, NULL, NULL FROM goods_receipt_lines WHERE goods_receipt_id = ? ORDER BY sort_order ASC, rowid ASC",
        "vendor_bill" => "SELECT id, item_id, qty, NULL, NULL FROM vendor_bill_lines WHERE vendor_bill_id = ? ORDER BY rowid ASC",
        "sales_credit_note" => "SELECT id, item_id, qty, NULL, restock FROM sales_credit_note_lines WHERE credit_note_id = ? ORDER BY rowid ASC",
        "stock_adjustment" => "SELECT id, item_id, NULL, diff_qty, NULL FROM stock_adjustment_lines WHERE adjustment_id = ? ORDER BY rowid ASC",
        "delivery_order" => "SELECT id, item_id, qty, NULL, NULL FROM delivery_order_lines WHERE delivery_order_id = ? ORDER BY sort_order ASC, rowid ASC",
        "sales_invoice" => "SELECT id, item_id, qty, NULL, NULL FROM sales_invoice_lines WHERE sales_invoice_id = ? ORDER BY rowid ASC",
        "purchase_debit_note" => "SELECT id, item_id, qty, NULL, restock FROM purchase_debit_note_lines WHERE debit_note_id = ? ORDER BY rowid ASC",
        "stock_transfer" => "SELECT id, item_id, qty, NULL, NULL FROM stock_transfer_lines WHERE transfer_id = ? ORDER BY rowid ASC",
        _ => return Ok(HashMap::new()),
    };
    let mut statement = conn.prepare(sql)?;
    let rows = statement
        .query_map(params![doc_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<i64>>(4)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut map = HashMap::new();
    for (id, item_id, qty, diff_qty, restock) in rows {
        map.insert(
            id,
            DocLine {
                item_id,
                qty,
                diff_qty,
                restock,
            },
        );
    }
    Ok(map)
}

fn validate_doc_line_lots(
    conn: &Connection,
    doc_type: &str,
    header: &DocHeader,
    line: &DocLine,
    raw: &[RawLot],
) -> Result<(), StockLotError> {
    let Some(item_id) = line.item_id.as_deref() else {
        return Ok(());
    };
    let Some(item) = read_item_tracking(conn, item_id)? else {
        return Ok(());
    };
    if item.service || item.tracking == Tracking::None {
        if !raw.is_empty() {
            return Err(StockLotError::LotsNotTracked(item.sku));
        }
        return Ok(());
    }
    let (direction, moves_stock, qty) = if doc_type == "stock_adjustment" {
        let diff = dec(line.diff_qty.as_deref().unwrap_or("0"))?;
        if diff.is_zero() {
            if raw.is_empty() {
                return Ok(());
            }
            return structural_checks(raw, item.tracking, &item.sku, &Decimal::ZERO);
        }
        let direction = if diff > Decimal::ZERO {
            Direction::In
        } else {
            Direction::Out
        };
        (direction, true, diff.abs())
    } else {
        let qty = dec(line.qty.as_deref().unwrap_or("0"))?;
        let (direction, moves_stock) = match doc_type {
            "vendor_bill" => (Direction::In, header.receipt_id.is_none()),
            "sales_credit_note" => (Direction::In, line.restock == Some(1)),
            "sales_invoice" => (Direction::Out, header.delivery_order_id.is_none()),
            "purchase_debit_note" => (Direction::Out, line.restock == Some(1)),
            "delivery_order" | "stock_transfer" => (Direction::Out, true),
            _ => (Direction::In, true),
        };
        (direction, moves_stock, qty)
    };
    if !moves_stock {
        if !raw.is_empty() {
            return Err(StockLotError::LotsNotAllowed(item.sku));
        }
        return Ok(());
    }
    if raw.is_empty() {
        return Ok(());
    }
    structural_checks(raw, item.tracking, &item.sku, &qty)?;
    if direction == Direction::Out {
        for entry in raw {
            let exists: Option<i64> = conn
                .query_row(
                    "SELECT 1 FROM stock_lots WHERE item_id = ? AND lot_no = ?",
                    params![item_id, entry.lot_no],
                    |row| row.get(0),
                )
                .optional()?;
            if exists.is_none() {
                return Err(StockLotError::LotNotFound(entry.lot_no.clone()));
            }
        }
    }
    Ok(())
}

fn doc_lot_json(row: &StoredDocLot) -> Value {
    json!({
        "lineId": row.line_id,
        "lotNo": row.lot_no,
        "qty": row.qty,
        "expiryDate": row.expiry_date,
        "mfgDate": row.mfg_date,
    })
}

pub(crate) fn store_document_lots(
    conn: &Connection,
    doc_type: &str,
    doc_id: &str,
    lines: &[DocLotInput],
) -> Result<Vec<StoredDocLot>, StockLotError> {
    let header = read_document_header(conn, doc_type, doc_id)?
        .ok_or_else(|| StockLotError::NotFound(format!("document_not_found: {doc_id}")))?;
    if header.status != "draft" {
        return Err(StockLotError::NotDraft(format!(
            "document_not_draft: {doc_id}"
        )));
    }
    let doc_lines = read_document_lines(conn, doc_type, doc_id)?;
    for line in lines {
        if !doc_lines.contains_key(&line.line_id) {
            return Err(StockLotError::NotFound(format!(
                "line_not_found: {}",
                line.line_id
            )));
        }
    }
    for line in lines {
        let meta = doc_lines
            .get(&line.line_id)
            .ok_or_else(|| StockLotError::NotFound(format!("line_not_found: {}", line.line_id)))?;
        validate_doc_line_lots(conn, doc_type, &header, meta, &line.lots)?;
    }
    let mut stored = Vec::new();
    for line in lines {
        for lot in &line.lots {
            stored.push(StoredDocLot {
                line_id: line.line_id.clone(),
                lot_no: lot.lot_no.clone(),
                qty: f4(&dec(&lot.qty)?),
                expiry_date: lot.expiry_date.clone(),
                mfg_date: lot.mfg_date.clone(),
            });
        }
    }
    if conn.is_autocommit() {
        let transaction = conn.unchecked_transaction()?;
        write_document_lots(&transaction, doc_type, doc_id, &stored)?;
        transaction.commit()?;
    } else {
        write_document_lots(conn, doc_type, doc_id, &stored)?;
    }
    Ok(stored)
}

fn write_document_lots(
    conn: &Connection,
    doc_type: &str,
    doc_id: &str,
    stored: &[StoredDocLot],
) -> Result<(), StockLotError> {
    conn.execute(
        "DELETE FROM document_line_lots WHERE doc_type = ? AND doc_id = ?",
        params![doc_type, doc_id],
    )?;
    for (index, row) in stored.iter().enumerate() {
        conn.execute(
            "INSERT INTO document_line_lots (id, doc_type, doc_id, line_id, lot_no, qty, expiry_date, mfg_date, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                nanoid::nanoid!(),
                doc_type,
                doc_id,
                row.line_id,
                row.lot_no,
                row.qty,
                row.expiry_date,
                row.mfg_date,
                index as i64
            ],
        )?;
    }
    Ok(())
}

pub(crate) fn read_document_lots(
    conn: &Connection,
    doc_type: &str,
    doc_id: &str,
) -> Result<Vec<StoredDocLot>, StockLotError> {
    let header = read_document_header(conn, doc_type, doc_id)?;
    if header.is_none() {
        return Err(StockLotError::NotFound(format!(
            "document_not_found: {doc_id}"
        )));
    }
    let mut statement = conn.prepare(
        "SELECT line_id, lot_no, qty, expiry_date, mfg_date FROM document_line_lots WHERE doc_type = ? AND doc_id = ? ORDER BY sort_order ASC",
    )?;
    let rows = statement
        .query_map(params![doc_type, doc_id], |row| {
            Ok(StoredDocLot {
                line_id: row.get(0)?,
                lot_no: row.get(1)?,
                qty: row.get(2)?,
                expiry_date: row.get(3)?,
                mfg_date: row.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub(crate) fn document_lots_for_line(
    conn: &Connection,
    doc_type: &str,
    doc_id: &str,
    line_id: &str,
) -> Result<Vec<RawLot>, StockLotError> {
    let mut statement = conn.prepare(
        "SELECT lot_no, qty, expiry_date, mfg_date FROM document_line_lots WHERE doc_type = ? AND doc_id = ? AND line_id = ? ORDER BY sort_order ASC",
    )?;
    let rows = statement
        .query_map(params![doc_type, doc_id, line_id], |row| {
            Ok(RawLot {
                lot_no: row.get(0)?,
                qty: row.get(1)?,
                expiry_date: row.get(2)?,
                mfg_date: row.get(3)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub(crate) fn clear_document_lots(
    conn: &Connection,
    doc_type: &str,
    doc_id: &str,
) -> Result<(), StockLotError> {
    conn.execute(
        "DELETE FROM document_line_lots WHERE doc_type = ? AND doc_id = ?",
        params![doc_type, doc_id],
    )?;
    Ok(())
}

pub(crate) fn parse_doc_lot_inputs(payload: &Value) -> Result<Vec<DocLotInput>, StockLotError> {
    let mut out = Vec::new();
    let lines = payload
        .get("lines")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for line in &lines {
        let line_id = line
            .get("lineId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let mut lots = Vec::new();
        if let Some(items) = line.get("lots").and_then(Value::as_array) {
            for item in items {
                lots.push(RawLot {
                    lot_no: item
                        .get("lotNo")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    qty: item
                        .get("qty")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    expiry_date: item
                        .get("expiryDate")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    mfg_date: item
                        .get("mfgDate")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                });
            }
        }
        out.push(DocLotInput { line_id, lots });
    }
    Ok(out)
}

struct TraceRef {
    document_number: Option<String>,
    party_type: Option<&'static str>,
    party_id: Option<String>,
    party_name: Option<String>,
}

impl TraceRef {
    fn none() -> Self {
        Self {
            document_number: None,
            party_type: None,
            party_id: None,
            party_name: None,
        }
    }
}

fn query_party_ref(
    conn: &Connection,
    sql: &str,
    ref_id: &str,
    party_type: &'static str,
) -> Result<TraceRef, StockLotError> {
    let row: Option<(Option<String>, Option<String>, Option<String>)> = conn
        .query_row(sql, params![ref_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .optional()?;
    let Some((document_number, party_id, party_name)) = row else {
        return Ok(TraceRef::none());
    };
    if party_id.is_none() {
        return Ok(TraceRef {
            document_number,
            party_type: None,
            party_id: None,
            party_name: None,
        });
    }
    Ok(TraceRef {
        document_number,
        party_type: Some(party_type),
        party_id,
        party_name,
    })
}

fn query_doc_ref(conn: &Connection, sql: &str, ref_id: &str) -> Result<TraceRef, StockLotError> {
    let document_number: Option<Option<String>> = conn
        .query_row(sql, params![ref_id], |row| row.get(0))
        .optional()?;
    let Some(document_number) = document_number else {
        return Ok(TraceRef::none());
    };
    Ok(TraceRef {
        document_number,
        party_type: None,
        party_id: None,
        party_name: None,
    })
}

fn resolve_trace_ref(
    conn: &Connection,
    ref_type: Option<&str>,
    ref_id: Option<&str>,
) -> Result<TraceRef, StockLotError> {
    let (Some(ref_type), Some(ref_id)) = (ref_type, ref_id) else {
        return Ok(TraceRef::none());
    };
    let base = ref_type.strip_suffix("_void").unwrap_or(ref_type);
    match base {
        "sales_invoice" => query_party_ref(
            conn,
            "SELECT si.document_number, si.customer_id, c.name \
             FROM sales_invoices si LEFT JOIN customers c ON c.id = si.customer_id \
             WHERE si.id = ?",
            ref_id,
            "customer",
        ),
        "delivery_order" => query_party_ref(
            conn,
            "SELECT d.document_number, d.customer_id, c.name \
             FROM delivery_orders d LEFT JOIN customers c ON c.id = d.customer_id \
             WHERE d.id = ?",
            ref_id,
            "customer",
        ),
        "sales_credit_note" => query_party_ref(
            conn,
            "SELECT n.document_number, n.customer_id, c.name \
             FROM sales_credit_notes n LEFT JOIN customers c ON c.id = n.customer_id \
             WHERE n.id = ?",
            ref_id,
            "customer",
        ),
        "vendor_bill" => query_party_ref(
            conn,
            "SELECT b.document_number, b.supplier_id, s.name \
             FROM vendor_bills b LEFT JOIN suppliers s ON s.id = b.supplier_id \
             WHERE b.id = ?",
            ref_id,
            "supplier",
        ),
        "goods_receipt" => query_party_ref(
            conn,
            "SELECT gr.document_number, po.supplier_id, s.name \
             FROM goods_receipts gr LEFT JOIN purchase_orders po ON po.id = gr.purchase_order_id \
             LEFT JOIN suppliers s ON s.id = po.supplier_id \
             WHERE gr.id = ?",
            ref_id,
            "supplier",
        ),
        "purchase_debit_note" => query_party_ref(
            conn,
            "SELECT n.document_number, n.supplier_id, s.name \
             FROM purchase_debit_notes n LEFT JOIN suppliers s ON s.id = n.supplier_id \
             WHERE n.id = ?",
            ref_id,
            "supplier",
        ),
        "stock_adjustment" => query_doc_ref(
            conn,
            "SELECT document_number FROM stock_adjustments WHERE id = ?",
            ref_id,
        ),
        "stock_transfer" => query_doc_ref(
            conn,
            "SELECT document_number FROM stock_transfers WHERE id = ?",
            ref_id,
        ),
        "project_cost" => query_party_ref(
            conn,
            "SELECT p.code, p.customer_id, c.name \
             FROM project_costs pc JOIN projects p ON p.id = pc.project_id \
             LEFT JOIN customers c ON c.id = p.customer_id \
             WHERE pc.id = ?",
            ref_id,
            "customer",
        ),
        "work_order" => query_doc_ref(
            conn,
            "SELECT document_number FROM work_orders WHERE id = ?",
            ref_id,
        ),
        _ => Ok(TraceRef::none()),
    }
}

pub(crate) fn trace_lot(conn: &Connection, now: i64, lot_id: &str) -> Result<Value, StockLotError> {
    let lot_response = get_lot(conn, now, lot_id)?;
    let lot = lot_response.get("lot").cloned().unwrap_or(Value::Null);
    let mut stmt = conn.prepare(
        "SELECT m.ts_utc, m.ref_type, m.ref_id, m.warehouse_id, w.code, m.qty_in, ml.qty, m.rowid \
         FROM stock_movement_lots ml \
         JOIN stock_movements m ON m.id = ml.movement_id \
         JOIN warehouses w ON w.id = m.warehouse_id \
         WHERE ml.lot_id = ?",
    )?;
    let rows = stmt
        .query_map(params![lot_id], |row| {
            let movement = (
                row.get::<_, i64>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
            );
            Ok((movement.0, row.get(7)?, movement))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let rows = localtime::oldest_day_first(rows);
    let mut movements = Vec::with_capacity(rows.len());
    for (ts_utc, ref_type, ref_id, warehouse_id, warehouse_code, qty_in, lot_qty) in rows {
        let reference = resolve_trace_ref(conn, ref_type.as_deref(), ref_id.as_deref())?;
        let inbound = dec(&qty_in)? > Decimal::ZERO;
        movements.push(json!({
            "tsUtc": ts_utc,
            "refType": ref_type,
            "refId": ref_id,
            "documentNumber": reference.document_number,
            "partyType": reference.party_type,
            "partyId": reference.party_id,
            "partyName": reference.party_name,
            "warehouseId": warehouse_id,
            "warehouseCode": warehouse_code,
            "qtyIn": if inbound { lot_qty.clone() } else { "0.0000".to_string() },
            "qtyOut": if inbound { "0.0000".to_string() } else { lot_qty },
        }));
    }
    Ok(json!({
        "ok": true,
        "lot": lot,
        "movements": movements,
    }))
}

pub fn handle(core: &mut Core, channel: &str, payload: &Value, actor: Option<&str>) -> Value {
    let now = core.now();
    let result = match channel {
        "lots:getItemSettings" => get_item_settings(
            &core.conn,
            payload
                .get("itemId")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        ),
        "lots:setItemSettings" => set_item_settings(&core.conn, now, actor, payload),
        "lots:list" => list_lots(&core.conn, now, payload),
        "lots:get" => get_lot(
            &core.conn,
            now,
            payload
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        ),
        "lots:trace" => trace_lot(
            &core.conn,
            now,
            payload
                .get("lotId")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        ),
        "lots:suggest" => suggest_lots(&core.conn, payload),
        "lots:setDocumentLots" => {
            let doc_type = payload
                .get("docType")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let doc_id = payload
                .get("docId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            parse_doc_lot_inputs(payload)
                .and_then(|lines| store_document_lots(&core.conn, doc_type, doc_id, &lines))
                .map(|stored| {
                    json!({
                        "ok": true,
                        "lots": stored.iter().map(doc_lot_json).collect::<Vec<_>>(),
                    })
                })
        }
        "lots:forDocument" => {
            let doc_type = payload
                .get("docType")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let doc_id = payload
                .get("docId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            read_document_lots(&core.conn, doc_type, doc_id).map(|rows| {
                json!({
                    "ok": true,
                    "lots": rows.iter().map(doc_lot_json).collect::<Vec<_>>(),
                })
            })
        }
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

// ── Unit tests ──────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn test_conn() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(
            "CREATE TABLE items (
               id TEXT PRIMARY KEY, sku TEXT NOT NULL, name TEXT NOT NULL,
               item_type TEXT NOT NULL DEFAULT 'stock', deleted_at INTEGER
             );
             CREATE TABLE item_stock_settings (
               item_id TEXT PRIMARY KEY, tracking TEXT NOT NULL DEFAULT 'none',
               preferred_supplier_id TEXT, weight_kg TEXT, updated_at INTEGER NOT NULL
             );
             CREATE TABLE stock_lots (
               id TEXT PRIMARY KEY, item_id TEXT NOT NULL, lot_no TEXT NOT NULL,
               expiry_date TEXT, mfg_date TEXT, created_at INTEGER NOT NULL
             );
             CREATE UNIQUE INDEX stock_lots_item_lot_unique ON stock_lots (item_id, lot_no);
             CREATE TABLE stock_lot_levels (
               lot_id TEXT NOT NULL, warehouse_id TEXT NOT NULL, qty TEXT NOT NULL,
               PRIMARY KEY (lot_id, warehouse_id)
             );
             CREATE TABLE stock_movements (
               id TEXT PRIMARY KEY, ts_utc INTEGER NOT NULL, item_id TEXT NOT NULL,
               warehouse_id TEXT NOT NULL, qty_in TEXT NOT NULL, qty_out TEXT NOT NULL,
               unit_cost TEXT NOT NULL, ref_type TEXT, ref_id TEXT, created_by_user_id TEXT
             );
             CREATE TABLE stock_movement_lots (
               movement_id TEXT NOT NULL, lot_id TEXT NOT NULL, qty TEXT NOT NULL,
               PRIMARY KEY (movement_id, lot_id)
             );
             CREATE TABLE stock_levels (
               item_id TEXT NOT NULL, warehouse_id TEXT NOT NULL, qty TEXT NOT NULL,
               avg_cost TEXT NOT NULL, PRIMARY KEY (item_id, warehouse_id)
             );",
        )
        .expect("schema");
        conn
    }

    fn seed_item(conn: &Connection, item_id: &str, sku: &str, tracking: &str) {
        conn.execute(
            "INSERT INTO items (id, sku, name, item_type, deleted_at) VALUES (?, ?, ?, 'stock', NULL)",
            params![item_id, sku, sku],
        )
        .expect("item");
        conn.execute(
            "INSERT INTO item_stock_settings (item_id, tracking, updated_at) VALUES (?, ?, 0)",
            params![item_id, tracking],
        )
        .expect("settings");
    }

    fn seed_lot(
        conn: &Connection,
        id: &str,
        item_id: &str,
        lot_no: &str,
        expiry: Option<&str>,
        warehouse: &str,
        qty: &str,
    ) {
        conn.execute(
            "INSERT INTO stock_lots (id, item_id, lot_no, expiry_date, mfg_date, created_at) \
             VALUES (?, ?, ?, ?, NULL, 0)",
            params![id, item_id, lot_no, expiry],
        )
        .expect("lot");
        conn.execute(
            "INSERT INTO stock_lot_levels (lot_id, warehouse_id, qty) VALUES (?, ?, ?)",
            params![id, warehouse, qty],
        )
        .expect("level");
    }

    #[test]
    fn fefo_orders_expiry_with_null_last() {
        let conn = test_conn();
        seed_item(&conn, "it", "SKU", "batch");
        seed_lot(&conn, "l-a3", "it", "A3", None, "wh", "4");
        seed_lot(&conn, "l-a0", "it", "A0", Some("2027-01-10"), "wh", "1");
        seed_lot(&conn, "l-a2", "it", "A2", Some("2027-01-25"), "wh", "3");
        seed_lot(&conn, "l-a1", "it", "A1", Some("2027-03-01"), "wh", "5");
        let result = fefo_allocations(&conn, "it", "wh", &dec("20").unwrap()).expect("fefo");
        let order: Vec<&str> = result
            .allocations
            .iter()
            .map(|row| row.lot_no.as_str())
            .collect();
        assert_eq!(order, vec!["A0", "A2", "A1", "A3"]);
        let qtys: Vec<&str> = result
            .allocations
            .iter()
            .map(|row| row.qty.as_str())
            .collect();
        assert_eq!(qtys, vec!["1.0000", "3.0000", "5.0000", "4.0000"]);
        assert_eq!(result.short_qty, "7.0000");
    }

    #[test]
    fn inbound_rejects_duplicate_lot_numbers() {
        let conn = test_conn();
        seed_item(&conn, "it", "SKU-LOT", "batch");
        let raw = vec![
            RawLot {
                lot_no: "A1".to_string(),
                qty: "1".to_string(),
                expiry_date: None,
                mfg_date: None,
            },
            RawLot {
                lot_no: "A1".to_string(),
                qty: "1".to_string(),
                expiry_date: None,
                mfg_date: None,
            },
        ];
        let error =
            resolve_line_lots(&conn, "it", "wh", "2", Direction::In, true, Some(&raw)).unwrap_err();
        assert_eq!(error.code(), Some("LOTS_DUPLICATE"));
        assert_eq!(error.message(), "lots_duplicate: A1");
    }

    #[test]
    fn inbound_rejects_lots_that_do_not_add_up() {
        let conn = test_conn();
        seed_item(&conn, "it", "SKU-LOT", "batch");
        let raw = vec![RawLot {
            lot_no: "A1".to_string(),
            qty: "1".to_string(),
            expiry_date: None,
            mfg_date: None,
        }];
        let error =
            resolve_line_lots(&conn, "it", "wh", "2", Direction::In, true, Some(&raw)).unwrap_err();
        assert_eq!(error.code(), Some("LOTS_QTY_MISMATCH"));
        assert_eq!(error.message(), "lots_qty_mismatch: SKU-LOT");
    }

    #[test]
    fn outbound_rejects_a_short_lot_after_existence_checks() {
        let conn = test_conn();
        seed_item(&conn, "it", "SKU-LOT", "batch");
        seed_lot(&conn, "l-a1", "it", "A1", None, "wh", "2");
        let raw = vec![RawLot {
            lot_no: "A1".to_string(),
            qty: "3".to_string(),
            expiry_date: None,
            mfg_date: None,
        }];
        let error = resolve_line_lots(&conn, "it", "wh", "3", Direction::Out, true, Some(&raw))
            .unwrap_err();
        assert_eq!(error.code(), Some("LOT_INSUFFICIENT"));
        assert_eq!(error.message(), "lot_insufficient: A1");
    }
}
