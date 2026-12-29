//! `bank:*` and `cashAccounts:*` channel handlers (TODO 9).
//!
//! Mirrors `src/main/bank/service.ts` and the bank part of
//! `src/main/ipc/modules-dispatch.ts`: cash accounts and the `bank:*`
//! reconciliation channels. Amounts are IDR
//! TEXT decimals at 4 dp, except the two REAL sums of `debit - credit` the
//! TypeScript service reads as a JS number (cash balance and the summary's
//! book balance); both are converted back through `Decimal::from_str` of the
//! shortest round-trip number formatting.

use std::str::FromStr;

use rusqlite::{params, Connection, OptionalExtension};
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Value};

use crate::accounting::{self, JournalInput, LedgerError, LineInput};
use crate::audit::{self, Entry};
use crate::error::CoreError;
use crate::jsfmt::{js_trim, parse_decimal, to_fixed};
use crate::money::money;
use crate::{guard, localtime, Core};

/// Decimal places every statement amount is stored at.
const MONEY_DP: u32 = 4;

/// How far apart a statement row and a ledger line may be for autoMatch.
const AUTO_MATCH_WINDOW_DAYS: i64 = 5;

/// Largest integer a JavaScript number holds exactly (`Number.MAX_SAFE_INTEGER`).
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// `(debit - credit)` per cash account, read as a JS number.
/// The balance is as of the bound moment, like the chart of accounts.
const CASH_ACCOUNT_SELECT: &str = "
  SELECT c.account_id, a.code, a.name, c.kind, c.bank_name, c.account_number, a.is_active,
    (SELECT SUM(CAST(l.debit AS REAL) - CAST(l.credit AS REAL))
       FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
      WHERE l.account_id = c.account_id AND e.deleted_at IS NULL AND e.ts_utc <= ?) AS balance
  FROM cash_accounts c JOIN chart_of_accounts a ON a.id = c.account_id";

/// Ledger balance of one account up to a moment.
const BOOK_BALANCE: &str = "
  SELECT SUM(CAST(l.debit AS REAL) - CAST(l.credit AS REAL))
    FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
   WHERE l.account_id = ? AND e.deleted_at IS NULL AND e.ts_utc <= ?";

/// The typed bank refusals; Display is the TypeScript message verbatim.
#[derive(Debug)]
pub(crate) enum BankError {
    NotFound(String),
    InvalidInput(String),
    Conflict(String),
}

impl std::fmt::Display for BankError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            BankError::NotFound(message)
            | BankError::InvalidInput(message)
            | BankError::Conflict(message) => f.write_str(message),
        }
    }
}

/// Anything a handler can refuse with, mapped to the wire envelope.
pub(crate) enum Failure {
    Bank(BankError),
    Ledger(LedgerError),
    Internal(String),
}

impl From<BankError> for Failure {
    fn from(error: BankError) -> Self {
        Failure::Bank(error)
    }
}

impl From<rusqlite::Error> for Failure {
    fn from(error: rusqlite::Error) -> Self {
        Failure::Internal(sqlite_message(&error))
    }
}

/// A SQLite failure as the SQLite message, as the bridge reports it.
fn sqlite_message(error: &rusqlite::Error) -> String {
    match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) => message.clone(),
        other => other.to_string(),
    }
}

/// `{ ok:false, code, message }`.
fn envelope(failure: Failure) -> Value {
    match failure {
        Failure::Bank(BankError::NotFound(message)) => {
            json!({ "ok": false, "code": "BANK_NOT_FOUND", "message": message })
        }
        Failure::Bank(BankError::InvalidInput(message)) => {
            json!({ "ok": false, "code": "BANK_INVALID_INPUT", "message": message })
        }
        Failure::Bank(BankError::Conflict(message)) => {
            json!({ "ok": false, "code": "BANK_CONFLICT", "message": message })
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

/// JS `String#trim` then the null-for-blank convention (`cleanText`).
fn clean_text(value: Option<&str>, max: usize) -> Result<Option<String>, Failure> {
    let text = js_trim(value.unwrap_or(""));
    // JavaScript `String#length` counts UTF-16 code units (`cleanText` uses it).
    if text.encode_utf16().count() > max {
        return Err(BankError::InvalidInput(format!("text_too_long: {max}")).into());
    }
    Ok(if text.is_empty() {
        None
    } else {
        Some(text.to_string())
    })
}

/// Read one `SUM(CAST(... AS REAL) ...)` as JS `Number` then a decimal.
fn real_sum_to_decimal(value: Option<f64>) -> Result<Decimal, Failure> {
    let value = value.unwrap_or(0.0);
    Decimal::from_str(&format!("{value}"))
        .map_err(|_| Failure::Internal(format!("invalid real sum: {value}")))
}

/// Register 1100 Kas and 1110 Bank as cash accounts (idempotent).
pub(crate) fn ensure_cash_accounts(conn: &Connection, now: i64) -> Result<(), Failure> {
    for (code, kind) in [("1100", "cash"), ("1110", "bank")] {
        let account_id =
            accounting::require_system_account(conn, now, code).map_err(Failure::Ledger)?;
        conn.execute(
            "INSERT OR IGNORE INTO cash_accounts (account_id, kind, created_at) VALUES (?, ?, ?)",
            params![account_id, kind, now],
        )?;
    }
    Ok(())
}

/// Ledger account id of an active cash account by code, or `None`.
///
/// Mirrors `bank/service.ts#cashAccountIdForCode`: 1100 / 1110 are registered
/// first, so those codes answer even on a fresh database.
pub(crate) fn cash_account_id_for_code(
    conn: &Connection,
    now: i64,
    code: &str,
) -> Result<Option<String>, CoreError> {
    ensure_cash_accounts(conn, now).map_err(|failure| match failure {
        Failure::Bank(error) => CoreError::Invalid(error.to_string()),
        Failure::Ledger(error) => CoreError::Invalid(error.to_string()),
        Failure::Internal(message) => CoreError::Invalid(message),
    })?;
    Ok(conn
        .query_row(
            "SELECT a.id FROM cash_accounts c JOIN chart_of_accounts a ON a.id = c.account_id
             WHERE a.code = ? AND a.is_active = 1",
            params![code],
            |row| row.get(0),
        )
        .optional()?)
}

struct CashAccountRow {
    account_id: String,
    code: String,
    name: String,
    kind: String,
    bank_name: Option<String>,
    account_number: Option<String>,
    is_active: i64,
    balance: Option<f64>,
}

fn read_cash_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<CashAccountRow> {
    Ok(CashAccountRow {
        account_id: row.get(0)?,
        code: row.get(1)?,
        name: row.get(2)?,
        kind: row.get(3)?,
        bank_name: row.get(4)?,
        account_number: row.get(5)?,
        is_active: row.get(6)?,
        balance: row.get(7)?,
    })
}

fn to_cash_account(row: &CashAccountRow) -> Result<Value, Failure> {
    let balance = real_sum_to_decimal(row.balance)?;
    Ok(json!({
        "accountId": row.account_id,
        "code": row.code,
        "name": row.name,
        "kind": if row.kind == "cash" { "cash" } else { "bank" },
        "bankName": row.bank_name,
        "accountNumber": row.account_number,
        "isActive": row.is_active == 1,
        "balance": money(&balance),
    }))
}

/// Every cash / bank account (inactive ones only when asked), by code.
pub(crate) fn list_cash_accounts(
    conn: &Connection,
    now: i64,
    include_inactive: bool,
) -> Result<Value, Failure> {
    ensure_cash_accounts(conn, now)?;
    let as_of = localtime::day_end(now);
    let where_clause = if include_inactive {
        ""
    } else {
        "WHERE a.is_active = 1"
    };
    let sql = format!("{CASH_ACCOUNT_SELECT} {where_clause} ORDER BY a.code ASC");
    let mut statement = conn.prepare(&sql)?;
    let rows = statement.query_map([as_of], read_cash_row)?;
    let mut accounts = Vec::new();
    for row in rows {
        accounts.push(to_cash_account(&row?)?);
    }
    Ok(json!({ "ok": true, "asOf": as_of, "accounts": accounts }))
}

fn get_cash_account(conn: &Connection, now: i64, account_id: &str) -> Result<Value, Failure> {
    ensure_cash_accounts(conn, now)?;
    let sql = format!("{CASH_ACCOUNT_SELECT} WHERE c.account_id = ?");
    let row = conn
        .query_row(
            &sql,
            params![localtime::day_end(now), account_id],
            read_cash_row,
        )
        .optional()?;
    match row {
        Some(row) => to_cash_account(&row),
        None => Err(BankError::NotFound(format!("cash_account_not_found: {account_id}")).into()),
    }
}

/// Whether the account holds money today or once its later-dated entries are
/// counted too.
fn holds_money(conn: &Connection, now: i64, account_id: &str) -> Result<bool, Failure> {
    let balance_at = |as_of: i64| -> Result<Decimal, Failure> {
        let balance: Option<f64> = conn
            .query_row(BOOK_BALANCE, params![account_id, as_of], |row| row.get(0))
            .optional()?
            .flatten();
        real_sum_to_decimal(balance)
    };
    Ok(!balance_at(localtime::day_end(now))?.is_zero() || !balance_at(i64::MAX)?.is_zero())
}

/// Next free code in 1101..1199 for a new cash / bank account.
fn next_cash_code(conn: &Connection) -> Result<String, Failure> {
    let mut used: Vec<String> = Vec::new();
    {
        let mut statement =
            conn.prepare("SELECT code FROM chart_of_accounts WHERE code LIKE '11__'")?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        for row in rows {
            used.push(row?);
        }
    }
    for n in 1101..=1199 {
        let code = n.to_string();
        if !used.contains(&code) {
            return Ok(code);
        }
    }
    Err(BankError::Conflict("no_free_cash_account_code".to_string()).into())
}

fn create_cash_account(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let name = clean_text(payload.get("name").and_then(Value::as_str), 120)?;
    let Some(name) = name else {
        return Err(BankError::InvalidInput("name_required".to_string()).into());
    };
    let kind = payload
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if kind != "cash" && kind != "bank" {
        return Err(BankError::InvalidInput(format!("invalid_kind: {kind}")).into());
    }
    let bank_name = clean_text(payload.get("bankName").and_then(Value::as_str), 120)?;
    let account_number = clean_text(payload.get("accountNumber").and_then(Value::as_str), 60)?;

    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| Failure::Internal(sqlite_message(&error)))?;
    ensure_cash_accounts(&transaction, now)?;
    let code = next_cash_code(&transaction)?;
    let account_id = nanoid::nanoid!();
    transaction.execute(
        "INSERT INTO chart_of_accounts
         (id, code, name, type, parent_id, is_active, created_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, 'asset', NULL, 1, ?, ?, ?)",
        params![account_id, code, name, ctx_actor, now, now],
    )?;
    transaction.execute(
        "INSERT INTO cash_accounts (account_id, kind, bank_name, account_number, created_at)
         VALUES (?, ?, ?, ?, ?)",
        params![account_id, kind, bank_name, account_number, now],
    )?;
    transaction
        .commit()
        .map_err(|error| Failure::Internal(sqlite_message(&error)))?;

    let account = get_cash_account(conn, now, &account_id)?;
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "account",
            entity_id: &account_id,
            action: "create",
            before: None,
            after: Some(json!({
                "id": account_id,
                "code": code,
                "name": name,
                "type": "asset",
                "parentId": null,
                "isActive": true,
                "createdAt": now,
                "updatedAt": now,
            })),
        },
    )
    .map_err(|error| Failure::Internal(error.to_string()))?;
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "cash_account",
            entity_id: &account_id,
            action: "create",
            before: None,
            after: Some(account.clone()),
        },
    )
    .map_err(|error| Failure::Internal(error.to_string()))?;
    Ok(json!({ "ok": true, "account": account }))
}

fn update_cash_account(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let account_id = payload
        .get("accountId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let before = get_cash_account(conn, now, account_id)?;
    let before_name = before
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let before_active = before
        .get("isActive")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let before_bank_name = before.get("bankName").and_then(Value::as_str);
    let before_account_number = before.get("accountNumber").and_then(Value::as_str);

    let name = match payload.get("name") {
        None => Some(before_name.clone()),
        Some(Value::String(text)) => clean_text(Some(text), 120)?,
        Some(_) => Some(before_name.clone()),
    };
    let Some(name) = name else {
        return Err(BankError::InvalidInput("name_required".to_string()).into());
    };
    let is_active = payload.get("isActive").and_then(Value::as_bool);
    if is_active == Some(false) && holds_money(conn, now, account_id)? {
        return Err(BankError::Conflict("cash_account_has_balance".to_string()).into());
    }
    let bank_name = match payload.get("bankName") {
        None => Ok(before_bank_name.map(str::to_string)),
        Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => clean_text(Some(text), 120),
        Some(_) => Ok(before_bank_name.map(str::to_string)),
    }?;
    let account_number = match payload.get("accountNumber") {
        None => Ok(before_account_number.map(str::to_string)),
        Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => clean_text(Some(text), 60),
        Some(_) => Ok(before_account_number.map(str::to_string)),
    }?;

    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| Failure::Internal(sqlite_message(&error)))?;
    transaction.execute(
        "UPDATE chart_of_accounts SET name = ?, is_active = ?, updated_at = ? WHERE id = ?",
        params![
            name,
            if is_active.unwrap_or(before_active) {
                1
            } else {
                0
            },
            now,
            account_id
        ],
    )?;
    transaction.execute(
        "UPDATE cash_accounts SET bank_name = ?, account_number = ? WHERE account_id = ?",
        params![bank_name, account_number, account_id],
    )?;
    transaction
        .commit()
        .map_err(|error| Failure::Internal(sqlite_message(&error)))?;

    // Deactivating 1100 / 1110 commits, then the module breaks on this read.
    let after = get_cash_account(conn, now, account_id)?;
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "cash_account",
            entity_id: account_id,
            action: "update",
            before: Some(before),
            after: Some(after.clone()),
        },
    )
    .map_err(|error| Failure::Internal(error.to_string()))?;
    Ok(json!({ "ok": true, "account": after }))
}

// ── Reconciliation ───────────────────────────────────────────────────────

fn require_reconcilable(conn: &Connection, now: i64, account_id: &str) -> Result<(), Failure> {
    get_cash_account(conn, now, account_id).map(|_| ())
}

fn parse_amount(raw: &str) -> Result<Decimal, Failure> {
    let parsed = parse_decimal(js_trim(raw));
    match parsed {
        Ok(value) if !value.is_zero() => {
            Ok(value.round_dp_with_strategy(MONEY_DP, RoundingStrategy::MidpointAwayFromZero))
        }
        _ => Err(BankError::InvalidInput(format!("invalid_amount: {raw}")).into()),
    }
}

/// `money()` of an already-rounded amount, unsigned when it rounds to zero.
fn format_amount(value: &Decimal) -> String {
    let rounded = value.round_dp_with_strategy(MONEY_DP, RoundingStrategy::MidpointAwayFromZero);
    if rounded.is_zero() {
        to_fixed(&Decimal::ZERO, MONEY_DP)
    } else {
        money(&rounded)
    }
}

fn import_statement(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let account_id = payload
        .get("accountId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    require_reconcilable(conn, now, account_id)?;
    let rows = payload
        .get("rows")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if rows.is_empty() {
        return Err(BankError::InvalidInput("no_rows".to_string()).into());
    }
    struct PreparedRow {
        date: i64,
        description: String,
        reference: Option<String>,
        amount: String,
    }
    let mut prepared = Vec::with_capacity(rows.len());
    for row in &rows {
        let date = row.get("date").and_then(Value::as_i64).unwrap_or_default();
        let description =
            clean_text(row.get("description").and_then(Value::as_str), 300)?.unwrap_or_default();
        let reference = clean_text(row.get("reference").and_then(Value::as_str), 120)?;
        let raw = row
            .get("amount")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let amount = parse_amount(raw)?;
        prepared.push(PreparedRow {
            date,
            description,
            reference,
            amount: format_amount(&amount),
        });
    }

    let import_id = nanoid::nanoid!();
    let mut imported: i64 = 0;
    let mut duplicates: i64 = 0;
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| Failure::Internal(sqlite_message(&error)))?;
    for row in &prepared {
        let exists = transaction
            .query_row(
                "SELECT 1 FROM bank_statement_lines
                 WHERE account_id = ? AND tx_date >= ? AND tx_date <= ? AND amount = ?
                   AND description = ? AND coalesce(reference, '') = coalesce(?, '')
                 LIMIT 1",
                params![
                    account_id,
                    localtime::day_start(row.date),
                    localtime::day_end(row.date),
                    row.amount,
                    row.description,
                    row.reference
                ],
                |_| Ok(()),
            )
            .optional()?;
        if exists.is_some() {
            duplicates += 1;
            continue;
        }
        transaction.execute(
            "INSERT INTO bank_statement_lines
             (id, account_id, tx_date, description, reference, amount, import_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                nanoid::nanoid!(),
                account_id,
                row.date,
                row.description,
                row.reference,
                row.amount,
                import_id,
                now
            ],
        )?;
        imported += 1;
    }
    transaction
        .commit()
        .map_err(|error| Failure::Internal(sqlite_message(&error)))?;

    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "bank_statement",
            entity_id: &import_id,
            action: "create",
            before: None,
            after: Some(json!({
                "accountId": account_id,
                "imported": imported,
                "duplicates": duplicates,
            })),
        },
    )
    .map_err(|error| Failure::Internal(error.to_string()))?;
    Ok(json!({
        "ok": true,
        "importId": import_id,
        "imported": imported,
        "duplicates": duplicates,
    }))
}

/// `(from, to)`, both inclusive, defaulting to the whole range.
fn range(payload: &Value) -> (i64, i64) {
    let from = payload.get("from").and_then(Value::as_i64).unwrap_or(0);
    let to = payload
        .get("to")
        .and_then(Value::as_i64)
        .unwrap_or(MAX_SAFE_INTEGER);
    (from, to)
}

fn list_statement_lines(conn: &Connection, now: i64, payload: &Value) -> Result<Value, Failure> {
    let account_id = payload
        .get("accountId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    require_reconcilable(conn, now, account_id)?;
    let (from, to) = range(payload);
    let mut statement = conn.prepare(
        "SELECT s.id, s.account_id, s.tx_date, s.description, s.reference, s.amount,
                s.journal_line_id, e.memo AS matched_memo, e.ts_utc AS matched_date, s.rowid
         FROM bank_statement_lines s
         LEFT JOIN journal_entry_lines l ON l.id = s.journal_line_id
         LEFT JOIN journal_entries e ON e.id = l.journal_entry_id
         WHERE s.account_id = ? AND s.tx_date >= ? AND s.tx_date <= ?",
    )?;
    let rows = statement.query_map(params![account_id, from, to], |row| {
        let line = json!({
            "id": row.get::<_, String>(0)?,
            "accountId": row.get::<_, String>(1)?,
            "txDate": row.get::<_, i64>(2)?,
            "description": row.get::<_, String>(3)?,
            "reference": row.get::<_, Option<String>>(4)?,
            "amount": row.get::<_, String>(5)?,
            "journalLineId": row.get::<_, Option<String>>(6)?,
            "matchedMemo": row.get::<_, Option<String>>(7)?,
            "matchedDate": row.get::<_, Option<i64>>(8)?,
        });
        Ok((row.get(2)?, row.get(9)?, line))
    })?;
    let lines = localtime::oldest_day_first(rows.collect::<rusqlite::Result<Vec<_>>>()?);
    Ok(json!({ "ok": true, "lines": lines }))
}

fn list_book_lines(conn: &Connection, now: i64, payload: &Value) -> Result<Value, Failure> {
    let account_id = payload
        .get("accountId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    require_reconcilable(conn, now, account_id)?;
    let (from, to) = range(payload);
    let mut statement = conn.prepare(
        "SELECT l.id AS line_id, e.id AS entry_id, e.ts_utc, e.memo, e.ref_type, e.ref_id,
                l.debit, l.credit, s.id AS statement_line_id, l.rowid
         FROM journal_entry_lines l
         JOIN journal_entries e ON e.id = l.journal_entry_id
         LEFT JOIN bank_statement_lines s ON s.journal_line_id = l.id
         WHERE l.account_id = ? AND e.deleted_at IS NULL
           AND e.ts_utc >= ? AND e.ts_utc <= ?
           AND NOT (e.ref_type IS NOT NULL AND e.ref_type LIKE '%\\_void' ESCAPE '\\')
           AND NOT EXISTS (
             SELECT 1 FROM journal_entries v
             WHERE v.ref_type = e.ref_type || '_void' AND v.ref_id = e.ref_id AND v.deleted_at IS NULL)",
    )?;
    let rows = statement.query_map(params![account_id, from, to], |row| {
        let debit: String = row.get(6)?;
        let credit: String = row.get(7)?;
        let line = (
            json!({
                "journalLineId": row.get::<_, String>(0)?,
                "journalEntryId": row.get::<_, String>(1)?,
                "tsUtc": row.get::<_, i64>(2)?,
                "memo": row.get::<_, String>(3)?,
                "refType": row.get::<_, Option<String>>(4)?,
                "refId": row.get::<_, Option<String>>(5)?,
                "statementLineId": row.get::<_, Option<String>>(8)?,
            }),
            debit,
            credit,
        );
        Ok((row.get(2)?, row.get(9)?, line))
    })?;
    let mut lines = Vec::new();
    for (mut shape, debit, credit) in
        localtime::oldest_day_first(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    {
        let debit = parse_decimal(&debit).map_err(|error| Failure::Internal(error.to_string()))?;
        let credit =
            parse_decimal(&credit).map_err(|error| Failure::Internal(error.to_string()))?;
        let amount = debit
            .checked_sub(credit)
            .ok_or_else(|| Failure::Internal("[DecimalError] overflow".to_string()))?;
        shape["amount"] = Value::String(money(&amount));
        lines.push(shape);
    }
    Ok(json!({ "ok": true, "lines": lines }))
}

struct StatementLineRow {
    id: String,
    account_id: String,
    tx_date: i64,
    description: String,
    amount: String,
    journal_line_id: Option<String>,
}

fn read_statement_line(conn: &Connection, id: &str) -> Result<StatementLineRow, Failure> {
    let row = conn
        .query_row(
            "SELECT id, account_id, tx_date, description, amount, journal_line_id
             FROM bank_statement_lines WHERE id = ?",
            params![id],
            |row| {
                Ok(StatementLineRow {
                    id: row.get(0)?,
                    account_id: row.get(1)?,
                    tx_date: row.get(2)?,
                    description: row.get(3)?,
                    amount: row.get(4)?,
                    journal_line_id: row.get(5)?,
                })
            },
        )
        .optional()?;
    match row {
        Some(row) => Ok(row),
        None => Err(BankError::NotFound(format!("statement_line_not_found: {id}")).into()),
    }
}

/// The reconciliation book lines of one account (all dates).
fn book_lines_of(conn: &Connection, now: i64, account_id: &str) -> Result<Vec<Value>, Failure> {
    let payload = json!({ "accountId": account_id });
    let value = list_book_lines(conn, now, &payload)?;
    Ok(value
        .get("lines")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

fn match_statement_line(conn: &Connection, now: i64, payload: &Value) -> Result<Value, Failure> {
    let statement_line_id = payload
        .get("statementLineId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let journal_line_id = payload
        .get("journalLineId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let statement = read_statement_line(conn, statement_line_id)?;
    if statement.journal_line_id.is_some() {
        return Err(BankError::Conflict("statement_line_already_matched".to_string()).into());
    }
    let book = book_lines_of(conn, now, &statement.account_id)?
        .into_iter()
        .find(|line| line.get("journalLineId").and_then(Value::as_str) == Some(journal_line_id));
    let Some(book) = book else {
        return Err(BankError::NotFound(format!("book_line_not_found: {journal_line_id}")).into());
    };
    if book
        .get("statementLineId")
        .and_then(Value::as_str)
        .is_some()
    {
        return Err(BankError::Conflict("book_line_already_matched".to_string()).into());
    }
    let book_amount = book
        .get("amount")
        .and_then(Value::as_str)
        .and_then(|text| parse_decimal(text).ok())
        .unwrap_or_default();
    let statement_amount = parse_decimal(&statement.amount).unwrap_or_default();
    if book_amount != statement_amount {
        return Err(BankError::InvalidInput("amounts_differ".to_string()).into());
    }
    conn.execute(
        "UPDATE bank_statement_lines SET journal_line_id = ? WHERE id = ?",
        params![journal_line_id, statement.id],
    )?;
    Ok(json!({ "ok": true }))
}

fn unmatch_statement_line(conn: &Connection, payload: &Value) -> Result<Value, Failure> {
    let statement_line_id = payload
        .get("statementLineId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    read_statement_line(conn, statement_line_id)?;
    conn.execute(
        "UPDATE bank_statement_lines SET journal_line_id = NULL WHERE id = ?",
        params![statement_line_id],
    )?;
    Ok(json!({ "ok": true }))
}

fn delete_statement_line(conn: &Connection, payload: &Value) -> Result<Value, Failure> {
    let statement_line_id = payload
        .get("statementLineId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let statement = read_statement_line(conn, statement_line_id)?;
    if statement.journal_line_id.is_some() {
        return Err(BankError::Conflict("statement_line_matched".to_string()).into());
    }
    conn.execute(
        "DELETE FROM bank_statement_lines WHERE id = ?",
        params![statement.id],
    )?;
    Ok(json!({ "ok": true }))
}

fn auto_match(conn: &Connection, now: i64, payload: &Value) -> Result<Value, Failure> {
    let account_id = payload
        .get("accountId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    require_reconcilable(conn, now, account_id)?;
    let statement_value = list_statement_lines(conn, now, &json!({ "accountId": account_id }))?;
    let statement: Vec<Value> = statement_value
        .get("lines")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|line| line.get("journalLineId").and_then(Value::as_str).is_none())
        .collect();
    let free: Vec<Value> = book_lines_of(conn, now, account_id)?
        .into_iter()
        .filter(|line| {
            line.get("statementLineId")
                .and_then(Value::as_str)
                .is_none()
        })
        .collect();
    let free_amounts: Vec<(String, Decimal, i64)> = free
        .iter()
        .map(|line| {
            let id = line
                .get("journalLineId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let amount = line
                .get("amount")
                .and_then(Value::as_str)
                .and_then(|text| parse_decimal(text).ok())
                .unwrap_or_default();
            let day = localtime::day_number(
                line.get("tsUtc")
                    .and_then(Value::as_i64)
                    .unwrap_or_default(),
            );
            (id, amount, day)
        })
        .collect();

    let mut taken: Vec<String> = Vec::new();
    let mut matched: i64 = 0;
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| Failure::Internal(sqlite_message(&error)))?;
    for row in &statement {
        let amount = row
            .get("amount")
            .and_then(Value::as_str)
            .and_then(|text| parse_decimal(text).ok())
            .unwrap_or_default();
        let tx_day = localtime::day_number(
            row.get("txDate")
                .and_then(Value::as_i64)
                .unwrap_or_default(),
        );
        let mut candidates: Vec<(&str, i64)> = free_amounts
            .iter()
            .filter(|(id, free_amount, day)| {
                !taken.iter().any(|taken_id| taken_id == id)
                    && *free_amount == amount
                    && (day - tx_day).abs() <= AUTO_MATCH_WINDOW_DAYS
            })
            .map(|(id, _, day)| (id.as_str(), (day - tx_day).abs()))
            .collect();
        candidates.sort_by_key(|(_, gap)| *gap);
        let Some((best, best_gap)) = candidates.first().copied() else {
            continue;
        };
        if candidates.get(1).is_some_and(|(_, gap)| *gap == best_gap) {
            continue;
        }
        let statement_line_id = row.get("id").and_then(Value::as_str).unwrap_or_default();
        transaction.execute(
            "UPDATE bank_statement_lines SET journal_line_id = ? WHERE id = ?",
            params![best, statement_line_id],
        )?;
        taken.push(best.to_string());
        matched += 1;
    }
    transaction
        .commit()
        .map_err(|error| Failure::Internal(sqlite_message(&error)))?;
    Ok(json!({ "ok": true, "matched": matched }))
}

fn record_from_statement(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let statement_line_id = payload
        .get("statementLineId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let counter_account_id = payload
        .get("counterAccountId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let statement = read_statement_line(conn, statement_line_id)?;
    if statement.journal_line_id.is_some() {
        return Err(BankError::Conflict("statement_line_already_matched".to_string()).into());
    }
    if counter_account_id == statement.account_id {
        return Err(
            BankError::InvalidInput("counter_account_is_the_cash_account".to_string()).into(),
        );
    }
    let amount = parse_decimal(&statement.amount).unwrap_or_default();
    let abs = money(&amount.abs());
    let money_in = amount > Decimal::ZERO;
    let memo = match payload.get("memo").and_then(Value::as_str) {
        Some(text) => js_trim(text).to_string(),
        None => String::new(),
    };
    let memo = if memo.is_empty() {
        statement.description.clone()
    } else {
        memo
    };
    let lines = vec![
        LineInput {
            account_id: statement.account_id.clone(),
            debit: if money_in {
                abs.clone()
            } else {
                "0".to_string()
            },
            credit: if money_in {
                "0".to_string()
            } else {
                abs.clone()
            },
            currency_code: crate::region::base_currency(conn).to_string(),
            fx_rate_locked: "1".to_string(),
            original_currency_code: None,
            original_amount: None,
        },
        LineInput {
            account_id: counter_account_id.to_string(),
            debit: if money_in {
                "0".to_string()
            } else {
                abs.clone()
            },
            credit: if money_in {
                abs.clone()
            } else {
                "0".to_string()
            },
            currency_code: crate::region::base_currency(conn).to_string(),
            fx_rate_locked: "1".to_string(),
            original_currency_code: None,
            original_amount: None,
        },
    ];
    let input = JournalInput {
        ts_utc: statement.tx_date,
        memo,
        ref_type: Some("bank_statement".to_string()),
        ref_id: Some(statement.id.clone()),
        posted_by: None,
        lines,
    };
    let entry_id =
        accounting::post_journal_entry(conn, now, ctx_actor, &input).map_err(Failure::Ledger)?;
    let line_id: Option<String> = conn
        .query_row(
            "SELECT id FROM journal_entry_lines
             WHERE journal_entry_id = ? AND account_id = ?
             ORDER BY rowid ASC LIMIT 1",
            params![entry_id, statement.account_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(line_id) = line_id else {
        return Err(Failure::Internal(
            "posted entry has no cash line".to_string(),
        ));
    };
    conn.execute(
        "UPDATE bank_statement_lines SET journal_line_id = ? WHERE id = ?",
        params![line_id, statement.id],
    )?;
    Ok(json!({ "ok": true, "journalEntryId": entry_id }))
}

fn add_amounts<'a>(values: impl Iterator<Item = &'a Value>) -> Result<Decimal, Failure> {
    let mut total = Decimal::ZERO;
    for value in values {
        let amount = value
            .as_str()
            .and_then(|text| parse_decimal(text).ok())
            .unwrap_or_default();
        total = total
            .checked_add(amount)
            .ok_or_else(|| Failure::Internal("[DecimalError] overflow".to_string()))?;
    }
    Ok(total)
}

fn reconciliation_summary(conn: &Connection, now: i64, payload: &Value) -> Result<Value, Failure> {
    let account_id = payload
        .get("accountId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let as_of = payload
        .get("asOf")
        .and_then(Value::as_i64)
        .unwrap_or_default();
    let last = localtime::day_end(as_of);
    require_reconcilable(conn, now, account_id)?;
    let balance: Option<f64> = conn
        .query_row(BOOK_BALANCE, params![account_id, last], |row| row.get(0))
        .optional()?
        .flatten();
    let book_balance = real_sum_to_decimal(balance)?;
    let book: Vec<Value> =
        list_book_lines(conn, now, &json!({ "accountId": account_id, "to": last }))?
            .get("lines")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|line| {
                line.get("statementLineId")
                    .and_then(Value::as_str)
                    .is_none()
            })
            .collect();
    let statement: Vec<Value> =
        list_statement_lines(conn, now, &json!({ "accountId": account_id, "to": last }))?
            .get("lines")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|line| line.get("journalLineId").and_then(Value::as_str).is_none())
            .collect();
    let book_total = add_amounts(book.iter().filter_map(|line| line.get("amount")))?;
    let statement_total = add_amounts(statement.iter().filter_map(|line| line.get("amount")))?;
    let expected = book_balance
        .checked_sub(book_total)
        .and_then(|value| value.checked_add(statement_total))
        .ok_or_else(|| Failure::Internal("[DecimalError] overflow".to_string()))?;
    Ok(json!({
        "ok": true,
        "summary": {
            "accountId": account_id,
            "asOf": as_of,
            "bookBalance": money(&book_balance),
            "unmatchedBook": {
                "count": book.len(),
                "total": money(&book_total),
            },
            "unmatchedStatement": {
                "count": statement.len(),
                "total": money(&statement_total),
            },
            "expectedStatementBalance": money(&expected),
        },
    }))
}

// ── Handler ─────────────────────────────────────────────────────────────

/// Dispatch one `bank:*` / `cashAccounts:*` channel.
pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let conn = &core.conn;
    let now = core.now();
    let result = match channel {
        "cashAccounts:list" => {
            let include_inactive = payload
                .get("includeInactive")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            list_cash_accounts(conn, now, include_inactive)
        }
        "cashAccounts:create" => create_cash_account(conn, now, ctx_actor, payload),
        "cashAccounts:update" => update_cash_account(conn, now, ctx_actor, payload),
        "bank:importStatement" => import_statement(conn, now, ctx_actor, payload),
        "bank:listStatement" => list_statement_lines(conn, now, payload),
        "bank:listBookLines" => list_book_lines(conn, now, payload),
        "bank:autoMatch" => auto_match(conn, now, payload),
        "bank:match" => match_statement_line(conn, now, payload),
        "bank:unmatch" => unmatch_statement_line(conn, payload),
        "bank:deleteStatementLine" => delete_statement_line(conn, payload),
        "bank:recordFromStatement" => record_from_statement(conn, now, ctx_actor, payload),
        "bank:summary" => reconciliation_summary(conn, now, payload),
        _ => return guard::internal_error("unknown bank channel"),
    };
    match result {
        Ok(value) => value,
        Err(failure) => envelope(failure),
    }
}
