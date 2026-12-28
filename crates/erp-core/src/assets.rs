//! `assets:*` channel handlers (fixed assets).
//!
//! Mirrors `src/main/assets/service.ts` and the asset part of
//! `src/main/ipc/modules-dispatch.ts`: register (optionally booking the
//! purchase), rename, monthly straight-line depreciation and disposal with
//! gain / loss. Amounts are IDR TEXT decimals at 4 dp; the monthly charge is
//! derived at 2 dp half-up and the final month takes the raw remainder.
//!
//! Ledger inserts go through `accounting::insert_journal_entry_in_tx` so the
//! run / disposal and their journal share one transaction and one posting
//! implementation.

use chrono::{Datelike, NaiveDate};
use chrono_tz::Tz;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Map, Value};

use crate::accounting::{self, JournalInput, LedgerError, LineInput};
use crate::audit::{self, Entry};
use crate::error::CoreError;
use crate::jsfmt::{js_trim, parse_decimal, round_significant};
use crate::money::money;
use crate::validate::json_integer;
use crate::{bank, guard, Core};

/// Asset account codes (`ASSET_ACCOUNT_CODES`).
const ASSET_ACCOUNT: &str = "1600";
const ACCUMULATED_ACCOUNT: &str = "1690";
const EXPENSE_ACCOUNT: &str = "5950";
const GAIN_ACCOUNT: &str = "4300";
const LOSS_ACCOUNT: &str = "5960";
const EQUITY_ACCOUNT: &str = "3100";

const ASSET_COLUMNS: &str = "id, code, name, category, acquired_at, cost, salvage_value, \
useful_life_months, asset_account_id, accumulated_account_id, expense_account_id, status, \
disposed_at, disposal_proceeds, notes";

struct AssetRow {
    id: String,
    code: String,
    name: String,
    category: Option<String>,
    acquired_at: i64,
    cost: String,
    salvage_value: String,
    useful_life_months: i64,
    asset_account_id: String,
    accumulated_account_id: String,
    expense_account_id: String,
    status: String,
    disposed_at: Option<i64>,
    disposal_proceeds: Option<String>,
    notes: Option<String>,
}

struct DepreciationRow {
    period: String,
    amount: String,
    journal_entry_id: String,
}

/// The typed asset refusals; the code is the envelope code.
enum AssetError {
    NotFound(String),
    InvalidInput(String),
    Conflict(String),
}

impl AssetError {
    fn code(&self) -> &'static str {
        match self {
            AssetError::NotFound(_) => "ASSET_NOT_FOUND",
            AssetError::InvalidInput(_) => "ASSET_INVALID_INPUT",
            AssetError::Conflict(_) => "ASSET_CONFLICT",
        }
    }

    fn message(&self) -> &str {
        match self {
            AssetError::NotFound(message)
            | AssetError::InvalidInput(message)
            | AssetError::Conflict(message) => message,
        }
    }
}

/// Anything a handler can refuse with, mapped to the wire envelope.
enum Failure {
    Asset(AssetError),
    Ledger(LedgerError),
    Internal(String),
}

impl From<AssetError> for Failure {
    fn from(error: AssetError) -> Self {
        Failure::Asset(error)
    }
}

impl From<LedgerError> for Failure {
    fn from(error: LedgerError) -> Self {
        Failure::Ledger(error)
    }
}

impl From<rusqlite::Error> for Failure {
    fn from(error: rusqlite::Error) -> Self {
        Failure::Internal(sqlite_message(&error))
    }
}

impl From<CoreError> for Failure {
    fn from(error: CoreError) -> Self {
        Failure::Internal(match error {
            CoreError::Invalid(message) => message,
            other => other.to_string(),
        })
    }
}

fn sqlite_message(error: &rusqlite::Error) -> String {
    match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) => message.clone(),
        other => other.to_string(),
    }
}

fn invalid(message: String) -> Failure {
    Failure::Asset(AssetError::InvalidInput(message))
}

fn overflow() -> Failure {
    Failure::Internal("[DecimalError] overflow".to_string())
}

/// `{ ok:false, code, message }`.
fn envelope(failure: Failure) -> Value {
    match failure {
        Failure::Asset(error) => {
            json!({ "ok": false, "code": error.code(), "message": error.message() })
        }
        Failure::Ledger(error) => {
            let message = error.to_string();
            match error {
                LedgerError::NotFound(_) | LedgerError::Inactive(_) => {
                    json!({ "ok": false, "code": "ACCOUNT_INVALID", "message": message })
                }
                LedgerError::PeriodClosed { .. } => {
                    json!({ "ok": false, "code": "PERIOD_CLOSED", "message": message })
                }
                _ => guard::internal_error(&message),
            }
        }
        Failure::Internal(message) => guard::internal_error(&message),
    }
}

// ── Decimal helpers ──────────────────────────────────────────────────────

fn add(left: Decimal, right: Decimal) -> Result<Decimal, Failure> {
    left.checked_add(right)
        .map(|value| round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn sub(left: Decimal, right: Decimal) -> Result<Decimal, Failure> {
    left.checked_sub(right)
        .map(|value| round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn div(left: Decimal, right: Decimal) -> Result<Decimal, Failure> {
    left.checked_div(right)
        .map(|value| round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn parse(text: &str) -> Result<Decimal, Failure> {
    parse_decimal(text).map_err(Failure::from)
}

fn depreciable(row: &AssetRow) -> Result<Decimal, Failure> {
    sub(parse(&row.cost)?, parse(&row.salvage_value)?)
}

fn monthly(row: &AssetRow) -> Result<Decimal, Failure> {
    let life = Decimal::from(row.useful_life_months);
    Ok(div(depreciable(row)?, life)?
        .round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero))
}

/// Service-side positive decimal (`positive()`), keeping the TS message.
fn positive(value: &str, field: &str, allow_zero: bool) -> Result<Decimal, Failure> {
    let decimal = match parse_decimal(value) {
        Ok(decimal) => decimal,
        Err(_) => return Err(invalid(format!("invalid_{field}: {value}"))),
    };
    if decimal.is_sign_negative() || (!allow_zero && decimal.is_zero()) {
        return Err(invalid(format!("invalid_{field}: {value}")));
    }
    Ok(decimal)
}

// ── Period helpers (fixed UTC+7, never the machine zone) ─────────────────

fn parse_period(period: &str) -> Result<(i32, u32), AssetError> {
    let bytes = period.as_bytes();
    let valid = bytes.len() == 7
        && bytes[4] == b'-'
        && bytes[..4].iter().all(u8::is_ascii_digit)
        && bytes[5..].iter().all(u8::is_ascii_digit);
    if !valid {
        return Err(AssetError::InvalidInput(format!(
            "invalid_period: {period}"
        )));
    }
    let year = period[..4]
        .parse::<i32>()
        .map_err(|_| AssetError::InvalidInput(format!("invalid_period: {period}")))?;
    let month = period[5..]
        .parse::<u32>()
        .map_err(|_| AssetError::InvalidInput(format!("invalid_period: {period}")))?;
    if !(1..=12).contains(&month) {
        return Err(AssetError::InvalidInput(format!(
            "invalid_period: {period}"
        )));
    }
    Ok((year, month))
}

/// `periodOf`: the `YYYY-MM` of a timestamp in the region's time zone.
fn period_of(conn: &Connection, ts_utc: i64) -> Result<String, Failure> {
    let moment = chrono::DateTime::<chrono::Utc>::from_timestamp(ts_utc, 0)
        .ok_or_else(|| invalid(format!("invalid_period: {ts_utc}")))?;
    let tz: Tz = crate::region::timezone(conn)
        .parse()
        .unwrap_or(chrono_tz::Asia::Jakarta);
    let local = moment.with_timezone(&tz);
    Ok(format!("{:04}-{:02}", local.year(), local.month()))
}

fn add_months(period: &str, n: i64) -> Result<String, Failure> {
    let (year, month) = parse_period(period)?;
    let total = i64::from(year) * 12 + i64::from(month) - 1 + n;
    let year = total.div_euclid(12);
    let month = total.rem_euclid(12) + 1;
    Ok(format!("{year}-{month:02}"))
}

/// `periodEndUtc`: 05:00 UTC on the last day of the month.
fn period_end_utc(period: &str) -> Result<i64, Failure> {
    let (year, month) = parse_period(period)?;
    let next = if month == 12 {
        NaiveDate::from_ymd_opt(year + 1, 1, 1)
    } else {
        NaiveDate::from_ymd_opt(year, month + 1, 1)
    }
    .ok_or_else(|| invalid(format!("invalid_period: {period}")))?;
    let last = next
        .pred_opt()
        .ok_or_else(|| invalid(format!("invalid_period: {period}")))?;
    let moment = last
        .and_hms_opt(5, 0, 0)
        .ok_or_else(|| invalid(format!("invalid_period: {period}")))?;
    Ok(moment.and_utc().timestamp())
}

// ── Reads and shapes ─────────────────────────────────────────────────────

fn read_row(conn: &Connection, id: &str) -> Result<AssetRow, Failure> {
    let row = conn
        .query_row(
            &format!("SELECT {ASSET_COLUMNS} FROM fixed_assets WHERE id = ?"),
            params![id],
            |row| {
                Ok(AssetRow {
                    id: row.get(0)?,
                    code: row.get(1)?,
                    name: row.get(2)?,
                    category: row.get(3)?,
                    acquired_at: row.get(4)?,
                    cost: row.get(5)?,
                    salvage_value: row.get(6)?,
                    useful_life_months: row.get(7)?,
                    asset_account_id: row.get(8)?,
                    accumulated_account_id: row.get(9)?,
                    expense_account_id: row.get(10)?,
                    status: row.get(11)?,
                    disposed_at: row.get(12)?,
                    disposal_proceeds: row.get(13)?,
                    notes: row.get(14)?,
                })
            },
        )
        .optional()?;
    row.ok_or_else(|| Failure::Asset(AssetError::NotFound(format!("asset_not_found: {id}"))))
}

fn read_rows(conn: &Connection, active_only: bool) -> Result<Vec<AssetRow>, Failure> {
    let filter = if active_only {
        " WHERE status = 'active'"
    } else {
        ""
    };
    let mut statement = conn.prepare(&format!(
        "SELECT {ASSET_COLUMNS} FROM fixed_assets{filter} ORDER BY code ASC"
    ))?;
    let rows = statement
        .query_map([], |row| {
            Ok(AssetRow {
                id: row.get(0)?,
                code: row.get(1)?,
                name: row.get(2)?,
                category: row.get(3)?,
                acquired_at: row.get(4)?,
                cost: row.get(5)?,
                salvage_value: row.get(6)?,
                useful_life_months: row.get(7)?,
                asset_account_id: row.get(8)?,
                accumulated_account_id: row.get(9)?,
                expense_account_id: row.get(10)?,
                status: row.get(11)?,
                disposed_at: row.get(12)?,
                disposal_proceeds: row.get(13)?,
                notes: row.get(14)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn posted_rows(conn: &Connection, asset_id: &str) -> Result<Vec<DepreciationRow>, Failure> {
    let mut statement = conn.prepare(
        "SELECT period, amount, journal_entry_id FROM fixed_asset_depreciation
         WHERE asset_id = ? ORDER BY period ASC",
    )?;
    let rows = statement
        .query_map(params![asset_id], |row| {
            Ok(DepreciationRow {
                period: row.get(0)?,
                amount: row.get(1)?,
                journal_entry_id: row.get(2)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn shape(conn: &Connection, row: &AssetRow) -> Result<Value, Failure> {
    let rows = posted_rows(conn, &row.id)?;
    let mut accumulated = Decimal::ZERO;
    for item in &rows {
        accumulated = add(accumulated, parse(&item.amount)?)?;
    }
    let disposed = row.status == "disposed";
    let cost = parse(&row.cost)?;
    let book_value = if disposed {
        Decimal::ZERO
    } else {
        sub(cost, accumulated)?
    };
    let category = row.category.clone().map_or(Value::Null, Value::String);
    let notes = row.notes.clone().map_or(Value::Null, Value::String);
    let proceeds = row
        .disposal_proceeds
        .clone()
        .map_or(Value::Null, Value::String);
    let through = rows
        .last()
        .map_or(Value::Null, |item| Value::String(item.period.clone()));
    Ok(json!({
        "id": row.id,
        "code": row.code,
        "name": row.name,
        "category": category,
        "acquiredAt": row.acquired_at,
        "cost": money(&cost),
        "salvageValue": money(&parse(&row.salvage_value)?),
        "usefulLifeMonths": row.useful_life_months,
        "status": if disposed { "disposed" } else { "active" },
        "disposedAt": row.disposed_at,
        "disposalProceeds": proceeds,
        "notes": notes,
        "accumulated": money(&accumulated),
        "bookValue": money(&book_value),
        "depreciatedThrough": through,
        "monthlyAmount": money(&monthly(row)?),
    }))
}

fn schedule(conn: &Connection, asset_id: &str) -> Result<Value, Failure> {
    let rows = posted_rows(conn, asset_id)?
        .into_iter()
        .map(|item| {
            json!({
                "period": item.period,
                "amount": item.amount,
                "journalEntryId": item.journal_entry_id,
            })
        })
        .collect::<Vec<_>>();
    Ok(Value::Array(rows))
}

// ── Ledger posting inside the caller's transaction ───────────────────────

#[allow(clippy::too_many_arguments)]
fn asset_journal(
    conn: &Connection,
    ts_utc: i64,
    memo: String,
    ref_type: &str,
    ref_id: &str,
    actor: Option<&str>,
    lines: Vec<(String, String, String)>,
) -> JournalInput {
    JournalInput {
        ts_utc,
        memo,
        ref_type: Some(ref_type.to_string()),
        ref_id: Some(ref_id.to_string()),
        posted_by: actor.map(str::to_string),
        lines: lines
            .into_iter()
            .map(|(account_id, debit, credit)| LineInput {
                account_id,
                debit,
                credit,
                currency_code: crate::region::base_currency(conn),
                fx_rate_locked: "1".to_string(),
                original_currency_code: None,
                original_amount: None,
            })
            .collect(),
    }
}

// ── Services ─────────────────────────────────────────────────────────────

fn next_code(conn: &Connection) -> Result<String, Failure> {
    let mut statement = conn.prepare("SELECT code FROM fixed_assets WHERE code LIKE 'FA-%'")?;
    let codes = statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut max = 0_i64;
    for code in codes {
        if let Some(rest) = code.strip_prefix("FA-") {
            if let Ok(value) = rest.trim().parse::<i64>() {
                if value > max {
                    max = value;
                }
            }
        }
    }
    Ok(format!("FA-{:04}", max + 1))
}

/// `cashAccountIdForCode`: ensure Kas / Bank first (the TS quirk), then look
/// up an active cash account by code.
fn cash_account_id_for_code(
    conn: &Connection,
    now: i64,
    code: &str,
) -> Result<Option<String>, Failure> {
    match bank::ensure_cash_accounts(conn, now) {
        Ok(()) => {}
        Err(bank::Failure::Ledger(error)) => return Err(Failure::Ledger(error)),
        Err(bank::Failure::Bank(error)) => return Err(Failure::Internal(error.to_string())),
        Err(bank::Failure::Internal(message)) => return Err(Failure::Internal(message)),
    }
    Ok(conn
        .query_row(
            "SELECT a.id FROM cash_accounts c JOIN chart_of_accounts a ON a.id = c.account_id
             WHERE a.code = ? AND a.is_active = 1",
            params![code],
            |row| row.get(0),
        )
        .optional()?)
}

fn clean_text(payload: &Map<String, Value>, key: &str) -> Option<String> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .map(js_trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn create_asset(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let object = payload.as_object().cloned().unwrap_or_default();
    let name = object
        .get("name")
        .and_then(Value::as_str)
        .map(js_trim)
        .unwrap_or_default()
        .to_string();
    if name.is_empty() {
        return Err(invalid("name_required".to_string()));
    }
    let cost = positive(
        object.get("cost").and_then(Value::as_str).unwrap_or("0"),
        "cost",
        false,
    )?;
    let salvage = positive(
        object
            .get("salvageValue")
            .and_then(Value::as_str)
            .unwrap_or("0"),
        "salvage_value",
        true,
    )?;
    if salvage >= cost {
        return Err(invalid("salvage_not_below_cost".to_string()));
    }
    let acquired_at = object.get("acquiredAt").and_then(json_integer).unwrap_or(0);
    let useful_life_months = object
        .get("usefulLifeMonths")
        .and_then(json_integer)
        .unwrap_or(0);
    if !(1..=600).contains(&useful_life_months) {
        return Err(invalid(format!(
            "invalid_useful_life: {useful_life_months}"
        )));
    }

    let funding_code = object.get("fundingAccountCode").and_then(Value::as_str);
    let mut funding_account_id: Option<String> = None;
    if let Some(code) = funding_code.filter(|code| !code.is_empty()) {
        let found = if code == EQUITY_ACCOUNT {
            Some(
                accounting::require_system_account(conn, now, EQUITY_ACCOUNT)
                    .map_err(Failure::Ledger)?,
            )
        } else {
            cash_account_id_for_code(conn, now, code)?
        };
        match found {
            Some(account_id) => funding_account_id = Some(account_id),
            None => {
                return Err(invalid(format!("invalid_funding_account: {code}")));
            }
        }
    }

    let id = nanoid::nanoid!();
    let transaction = conn.unchecked_transaction()?;
    let asset_account = accounting::require_system_account(&transaction, now, ASSET_ACCOUNT)
        .map_err(Failure::Ledger)?;
    let mut entry_id: Option<String> = None;
    if let Some(funding_account_id) = funding_account_id {
        let amount = money(&cost);
        let journal = asset_journal(
            conn,
            acquired_at,
            format!("Fixed asset {name}"),
            "fixed_asset",
            &id,
            ctx_actor,
            vec![
                (asset_account.clone(), amount.clone(), "0.0000".to_string()),
                (funding_account_id, "0.0000".to_string(), amount),
            ],
        );
        entry_id = Some(
            accounting::insert_journal_entry_in_tx(&transaction, now, ctx_actor, &journal)
                .map_err(Failure::Ledger)?,
        );
    }
    let code = next_code(&transaction)?;
    let accumulated = accounting::require_system_account(&transaction, now, ACCUMULATED_ACCOUNT)
        .map_err(Failure::Ledger)?;
    let expense = accounting::require_system_account(&transaction, now, EXPENSE_ACCOUNT)
        .map_err(Failure::Ledger)?;
    transaction.execute(
        "INSERT INTO fixed_assets (id, code, name, category, acquired_at, cost, salvage_value, useful_life_months,
           asset_account_id, accumulated_account_id, expense_account_id, acquisition_entry_id, status, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)",
        params![
            id,
            code,
            name,
            clean_text(&object, "category"),
            acquired_at,
            money(&cost),
            money(&salvage),
            useful_life_months,
            asset_account,
            accumulated,
            expense,
            entry_id,
            clean_text(&object, "notes"),
            now,
            now,
        ],
    )?;
    transaction.commit()?;

    let created = shape(conn, &read_row(conn, &id)?)?;
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "fixed_asset",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(created.clone()),
        },
    )?;
    Ok(created)
}

fn update_asset(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let object = payload.as_object().cloned().unwrap_or_default();
    let id = object.get("id").and_then(Value::as_str).unwrap_or_default();
    let before = read_row(conn, id)?;
    let name = match object.get("name") {
        None => before.name.clone(),
        Some(Value::String(text)) => js_trim(text).to_string(),
        Some(_) => before.name.clone(),
    };
    if name.is_empty() {
        return Err(invalid("name_required".to_string()));
    }
    let category = match object.get("category") {
        None => before.category.clone(),
        Some(Value::Null) => None,
        Some(Value::String(text)) => {
            let text = js_trim(text);
            if text.is_empty() {
                None
            } else {
                Some(text.to_string())
            }
        }
        Some(_) => before.category.clone(),
    };
    let notes = match object.get("notes") {
        None => before.notes.clone(),
        Some(Value::Null) => None,
        Some(Value::String(text)) => {
            let text = js_trim(text);
            if text.is_empty() {
                None
            } else {
                Some(text.to_string())
            }
        }
        Some(_) => before.notes.clone(),
    };
    conn.execute(
        "UPDATE fixed_assets SET name = ?, category = ?, notes = ?, updated_at = ? WHERE id = ?",
        params![name, category, notes, now, id],
    )?;
    let after = shape(conn, &read_row(conn, id)?)?;
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "fixed_asset",
            entity_id: id,
            action: "update",
            before: Some(shape(conn, &before)?),
            after: Some(after.clone()),
        },
    )?;
    Ok(after)
}

fn depreciate_asset(
    conn: &Transaction,
    now: i64,
    ctx_actor: Option<&str>,
    row: &AssetRow,
    through: &str,
) -> Result<i64, Failure> {
    let rows = posted_rows(conn, &row.id)?;
    let mut posted = Decimal::ZERO;
    for item in &rows {
        posted = add(posted, parse(&item.amount)?)?;
    }
    let total = depreciable(row)?;
    let first = add_months(&period_of(conn, row.acquired_at)?, 1)?;
    let per = monthly(row)?;
    let mut count = 0_i64;
    let mut index = rows.len() as i64;
    while index < row.useful_life_months {
        let period = add_months(&first, index)?;
        if period.as_str() > through {
            break;
        }
        let last = index == row.useful_life_months - 1;
        let remaining = sub(total, posted)?;
        let amount = if last { remaining } else { per.min(remaining) };
        if amount <= Decimal::ZERO {
            break;
        }
        let value = money(&amount);
        let journal = asset_journal(
            conn,
            period_end_utc(&period)?,
            format!("Depreciation {} {} {period}", row.code, row.name),
            "fixed_asset_depreciation",
            &row.id,
            ctx_actor,
            vec![
                (
                    row.expense_account_id.clone(),
                    value.clone(),
                    "0.0000".to_string(),
                ),
                (
                    row.accumulated_account_id.clone(),
                    "0.0000".to_string(),
                    value.clone(),
                ),
            ],
        );
        let entry_id = accounting::insert_journal_entry_in_tx(conn, now, ctx_actor, &journal)
            .map_err(Failure::Ledger)?;
        conn.execute(
            "INSERT INTO fixed_asset_depreciation (id, asset_id, period, amount, journal_entry_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?)",
            params![nanoid::nanoid!(), row.id, period, value, entry_id, now],
        )?;
        posted = add(posted, amount)?;
        count += 1;
        index += 1;
    }
    Ok(count)
}

fn run_depreciation(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    payload: &Value,
) -> Result<(i64, i64), Failure> {
    let through = payload
        .get("through")
        .and_then(Value::as_str)
        .unwrap_or_default();
    parse_period(through)?;
    let transaction = conn.unchecked_transaction()?;
    let rows = read_rows(&transaction, true)?;
    let mut posted = 0_i64;
    let mut assets = 0_i64;
    for row in &rows {
        let count = depreciate_asset(&transaction, now, ctx_actor, row, through)?;
        posted += count;
        if count > 0 {
            assets += 1;
        }
    }
    transaction.commit()?;
    if posted > 0 {
        audit::write(
            conn,
            now,
            ctx_actor,
            Entry {
                actor: None,
                entity: "fixed_asset_depreciation",
                entity_id: through,
                action: "create",
                before: None,
                after: Some(json!({
                    "through": through,
                    "posted": posted,
                    "assets": assets,
                })),
            },
        )?;
    }
    Ok((posted, assets))
}

fn dispose_asset(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let object = payload.as_object().cloned().unwrap_or_default();
    let id = object.get("id").and_then(Value::as_str).unwrap_or_default();
    let row = read_row(conn, id)?;
    if row.status != "active" {
        return Err(Failure::Asset(AssetError::Conflict(
            "asset_already_disposed".to_string(),
        )));
    }
    let disposed_at = object.get("disposedAt").and_then(json_integer).unwrap_or(0);
    if disposed_at < row.acquired_at {
        return Err(invalid("disposal_before_acquisition".to_string()));
    }
    let proceeds = positive(
        object
            .get("proceeds")
            .and_then(Value::as_str)
            .unwrap_or("0"),
        "proceeds",
        true,
    )?;
    let mut cash_id: Option<String> = None;
    if proceeds > Decimal::ZERO {
        cash_id = match object.get("cashAccountCode").and_then(Value::as_str) {
            Some(code) => cash_account_id_for_code(conn, now, code)?,
            None => None,
        };
        if cash_id.is_none() {
            return Err(invalid("cash_account_required".to_string()));
        }
    }

    let transaction = conn.unchecked_transaction()?;
    let through = add_months(&period_of(conn, disposed_at)?, -1)?;
    depreciate_asset(&transaction, now, ctx_actor, &row, &through)?;
    let posted = posted_rows(&transaction, &row.id)?;
    let mut accumulated = Decimal::ZERO;
    for item in &posted {
        accumulated = add(accumulated, parse(&item.amount)?)?;
    }
    let cost = parse(&row.cost)?;
    let result = sub(add(proceeds, accumulated)?, cost)?;
    let mut lines: Vec<(String, String, String)> = vec![
        (
            row.accumulated_account_id.clone(),
            money(&accumulated),
            "0.0000".to_string(),
        ),
        (
            row.asset_account_id.clone(),
            "0.0000".to_string(),
            money(&cost),
        ),
    ];
    if let Some(cash_id) = cash_id.as_ref().filter(|_| proceeds > Decimal::ZERO) {
        lines.push((cash_id.clone(), money(&proceeds), "0.0000".to_string()));
    }
    if result > Decimal::ZERO {
        let gain = accounting::require_system_account(&transaction, now, GAIN_ACCOUNT)
            .map_err(Failure::Ledger)?;
        lines.push((gain, "0.0000".to_string(), money(&result)));
    }
    if result < Decimal::ZERO {
        let loss = accounting::require_system_account(&transaction, now, LOSS_ACCOUNT)
            .map_err(Failure::Ledger)?;
        lines.push((loss, money(&result.abs()), "0.0000".to_string()));
    }
    lines.retain(|(_, debit, credit)| debit.as_str() != "0.0000" || credit.as_str() != "0.0000");
    let journal = asset_journal(
        conn,
        disposed_at,
        format!("Disposal {} {}", row.code, row.name),
        "fixed_asset_disposal",
        &row.id,
        ctx_actor,
        lines,
    );
    let entry_id = accounting::insert_journal_entry_in_tx(&transaction, now, ctx_actor, &journal)
        .map_err(Failure::Ledger)?;
    transaction.execute(
        "UPDATE fixed_assets SET status = 'disposed', disposed_at = ?, disposal_proceeds = ?,
           disposal_entry_id = ?, updated_at = ? WHERE id = ? AND status = 'active'",
        params![disposed_at, money(&proceeds), entry_id, now, row.id],
    )?;
    transaction.commit()?;

    let after = shape(conn, &read_row(conn, &row.id)?)?;
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "fixed_asset",
            entity_id: &row.id,
            action: "update",
            before: None,
            after: Some(after.clone()),
        },
    )?;
    Ok(after)
}

// ── Handler ──────────────────────────────────────────────────────────────

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let conn = &core.conn;
    let now = core.now();
    let result: Result<Value, Failure> = match channel {
        "assets:list" => read_rows(conn, false).and_then(|rows| {
            let mut assets = Vec::with_capacity(rows.len());
            for row in &rows {
                assets.push(shape(conn, row)?);
            }
            Ok(json!({ "ok": true, "assets": assets }))
        }),
        "assets:get" => {
            let id = payload
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default();
            read_row(conn, id).and_then(|row| {
                let mut asset = shape(conn, &row)?;
                if let (Some(object), Value::Array(items)) =
                    (asset.as_object_mut(), schedule(conn, id)?)
                {
                    object.insert("schedule".to_string(), Value::Array(items));
                }
                Ok(json!({ "ok": true, "asset": asset }))
            })
        }
        "assets:create" => create_asset(conn, now, ctx_actor, payload)
            .map(|asset| json!({ "ok": true, "asset": asset })),
        "assets:update" => update_asset(conn, now, ctx_actor, payload)
            .map(|asset| json!({ "ok": true, "asset": asset })),
        "assets:runDepreciation" => run_depreciation(conn, now, ctx_actor, payload)
            .map(|(posted, assets)| json!({ "ok": true, "posted": posted, "assets": assets })),
        "assets:dispose" => dispose_asset(conn, now, ctx_actor, payload)
            .map(|asset| json!({ "ok": true, "asset": asset })),
        _ => return guard::internal_error("unknown assets channel"),
    };
    match result {
        Ok(value) => value,
        Err(failure) => envelope(failure),
    }
}

#[cfg(test)]
mod tests {
    use super::add_months;

    #[test]
    fn months_cross_the_year_boundary() {
        assert_eq!(add_months("2026-12", 1).ok().as_deref(), Some("2027-01"));
        assert_eq!(add_months("2027-01", -1).ok().as_deref(), Some("2026-12"));
    }
}
