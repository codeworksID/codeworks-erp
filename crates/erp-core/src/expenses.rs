//! `expenses:*` channels: expense categories, employee claims and cash
//! advances.
//!
//! Mirrors `src/main/hr/expenses.ts`, which also lists the journals.

use std::collections::BTreeMap;

use rusqlite::{named_params, params, Connection, OptionalExtension, Row, Transaction};
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Value};

use crate::accounting::{self, JournalInput, LineInput};
use crate::dispatch::Core;
use crate::error::CoreError;
use crate::hr::{
    clean, list_scope, may_access_employee, refuse, required, resolve_target_employee, str_of,
    write_audit, Change, HrError, HrResult,
};
use crate::validate::json_integer;
use crate::{bank, commerce, jsfmt, region};

const ADVANCES_ACCOUNT: &str = "1260";
const REIMBURSEMENTS_ACCOUNT: &str = "2330";
const INPUT_TAX_ACCOUNT: &str = "1400";

fn invalid<T>(message: impl Into<String>) -> HrResult<T> {
    refuse("EXPENSE_INVALID_INPUT", message)
}

fn conflict<T>(message: impl Into<String>) -> HrResult<T> {
    refuse("EXPENSE_CONFLICT", message)
}

fn decimal(text: &str) -> HrResult<Decimal> {
    Ok(jsfmt::parse_decimal(text)?)
}

fn money(value: &Decimal) -> String {
    jsfmt::to_fixed(value, 4)
}

/// An amount as stored: four decimals, still above zero after rounding.
fn positive_money(text: &str) -> HrResult<Decimal> {
    let amount = decimal(text)?.round_dp_with_strategy(4, RoundingStrategy::MidpointAwayFromZero);
    if amount <= Decimal::ZERO {
        return invalid("invalid_amount");
    }
    Ok(amount)
}

fn epoch_of(payload: &Value, key: &str) -> Option<i64> {
    payload.get(key).and_then(json_integer)
}

/// Who calls and when; every write takes both.
struct Call<'a> {
    now: i64,
    actor: Option<&'a str>,
}

impl Call<'_> {
    fn audit(
        &self,
        conn: &Connection,
        entity: &str,
        id: &str,
        action: &str,
        before: Option<Value>,
        after: Option<Value>,
    ) -> HrResult<()> {
        write_audit(
            conn,
            self.now,
            self.actor,
            Change {
                entity,
                id,
                action,
                before,
                after,
            },
        )
    }

    fn cash_account(&self, conn: &Connection, code: &str) -> HrResult<String> {
        match bank::cash_account_id_for_code(conn, self.now, code) {
            Ok(Some(id)) => Ok(id),
            Ok(None) => invalid(format!("invalid_cash_account: {code}")),
            Err(CoreError::Invalid(message))
                if message.starts_with("account_inactive: ")
                    || message.starts_with("account_not_found: ") =>
            {
                refuse("ACCOUNT_INVALID", message)
            }
            Err(error) => Err(error.into()),
        }
    }

    fn system_account(&self, tx: &Transaction, code: &str) -> HrResult<String> {
        Ok(accounting::require_system_account_in_tx(
            tx, self.now, code,
        )?)
    }

    /// Post one entry; zero lines are left out.
    fn post(
        &self,
        tx: &Transaction,
        ts_utc: i64,
        source: (&str, &str),
        memo: String,
        lines: Vec<Posting>,
    ) -> HrResult<()> {
        let currency = region::base_currency(tx);
        let lines = lines
            .into_iter()
            .filter(|line| line.debit > Decimal::ZERO || line.credit > Decimal::ZERO)
            .map(|line| LineInput {
                account_id: line.account_id,
                debit: money(&line.debit),
                credit: money(&line.credit),
                currency_code: currency.clone(),
                fx_rate_locked: "1".to_string(),
                original_currency_code: None,
                original_amount: None,
            })
            .collect();
        let journal = JournalInput {
            ts_utc,
            memo,
            ref_type: Some(source.0.to_string()),
            ref_id: Some(source.1.to_string()),
            posted_by: self.actor.map(str::to_string),
            lines,
        };
        accounting::insert_journal_entry_in_tx(tx, self.now, self.actor, &journal)?;
        Ok(())
    }

    /// Mirror a document's entry on its own date; nothing happens without one.
    fn reverse(&self, tx: &Transaction, ref_type: &str, id: &str, memo: String) -> HrResult<()> {
        commerce::reverse_system_entries_in_tx(
            tx,
            self.now,
            self.actor,
            ref_type,
            id,
            &format!("{ref_type}_void"),
            &memo,
        )?;
        Ok(())
    }
}

struct Posting {
    account_id: String,
    debit: Decimal,
    credit: Decimal,
}

fn debit(account_id: String, amount: Decimal) -> Posting {
    Posting {
        account_id,
        debit: amount,
        credit: Decimal::ZERO,
    }
}

fn credit(account_id: String, amount: Decimal) -> Posting {
    Posting {
        account_id,
        debit: Decimal::ZERO,
        credit: amount,
    }
}

// ── Categories ──────────────────────────────────────────────────────────

const CATEGORY_SELECT: &str = "SELECT c.id, c.name, c.account_code, COALESCE(a.name, ''), \
        c.is_active \
     FROM expense_categories c LEFT JOIN chart_of_accounts a ON a.code = c.account_code";

struct Category {
    id: String,
    name: String,
    account_code: String,
    account_name: String,
    is_active: bool,
}

impl Category {
    fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            name: row.get(1)?,
            account_code: row.get(2)?,
            account_name: row.get(3)?,
            is_active: row.get(4)?,
        })
    }

    fn shape(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "accountCode": self.account_code,
            "accountName": self.account_name,
            "isActive": self.is_active,
        })
    }
}

fn categories(conn: &Connection, include_inactive: bool) -> HrResult<Vec<Category>> {
    let mut statement = conn.prepare(&format!(
        "{CATEGORY_SELECT} WHERE ? = 1 OR c.is_active = 1 ORDER BY c.name, c.rowid"
    ))?;
    let rows = statement.query_map([include_inactive], Category::from_row)?;
    Ok(rows.collect::<Result<_, _>>()?)
}

fn find_category(conn: &Connection, id: &str) -> HrResult<Option<Category>> {
    Ok(conn
        .query_row(
            &format!("{CATEGORY_SELECT} WHERE c.id = ?"),
            [id],
            Category::from_row,
        )
        .optional()?)
}

/// An active expense account; one of the starter chart is added when absent.
fn require_expense_account(call: &Call, tx: &Transaction, code: &str) -> HrResult<()> {
    let row: Option<(String, bool)> = tx
        .query_row(
            "SELECT type, is_active FROM chart_of_accounts WHERE code = ?",
            [code],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let usable = match &row {
        Some((kind, is_active)) => *is_active && kind == "expense",
        None => accounting::seed_chart_type(code) == Some("expense"),
    };
    if !usable {
        return refuse("ACCOUNT_INVALID", format!("account_invalid: {code}"));
    }
    if row.is_none() {
        call.system_account(tx, code)?;
    }
    Ok(())
}

fn save_category(conn: &Connection, call: &Call, payload: &Value) -> HrResult<Value> {
    let name = jsfmt::js_trim(required(payload, "name"));
    let given_id = str_of(payload, "id");
    let before = match given_id {
        None => None,
        Some(id) => match find_category(conn, id)? {
            None => return refuse("EXPENSE_NOT_FOUND", format!("category_not_found: {id}")),
            found => found,
        },
    };
    let key = name.to_lowercase();
    if categories(conn, true)?
        .iter()
        .any(|other| Some(other.id.as_str()) != given_id && other.name.to_lowercase() == key)
    {
        return conflict("category_name_taken");
    }
    let account_code = required(payload, "accountCode");
    let active = payload.get("isActive") != Some(&Value::Bool(false));
    let id = given_id.map_or_else(|| nanoid::nanoid!(), str::to_string);

    let tx = conn.unchecked_transaction()?;
    require_expense_account(call, &tx, account_code)?;
    if before.is_some() {
        tx.execute(
            "UPDATE expense_categories SET name = ?, account_code = ?, is_active = ?, \
             updated_at = ? WHERE id = ?",
            params![name, account_code, active, call.now, id],
        )?;
    } else {
        tx.execute(
            "INSERT INTO expense_categories (id, name, account_code, is_active, created_at, \
             updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            params![id, name, account_code, active, call.now, call.now],
        )?;
    }
    let after = find_category(&tx, &id)?.map(|category| category.shape());
    call.audit(
        &tx,
        "expense_category",
        &id,
        if before.is_some() { "update" } else { "create" },
        before.map(|category| category.shape()),
        after.clone(),
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true, "category": after }))
}

// ── Advances: reading ───────────────────────────────────────────────────

const ADVANCE_SELECT: &str = "SELECT a.*, e.code AS employee_code, e.name AS employee_name, \
        c.code AS cash_account_code \
     FROM employee_advances a JOIN employees e ON e.id = a.employee_id \
     JOIN chart_of_accounts c ON c.id = a.cash_account_id";

struct Advance {
    id: String,
    employee_id: String,
    employee_code: String,
    employee_name: String,
    issued_at_utc: i64,
    amount: String,
    cash_account_code: String,
    note: Option<String>,
    status: String,
    created_at: i64,
    settled: Decimal,
    returned: Decimal,
    open: Decimal,
}

impl Advance {
    fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get("id")?,
            employee_id: row.get("employee_id")?,
            employee_code: row.get("employee_code")?,
            employee_name: row.get("employee_name")?,
            issued_at_utc: row.get("issued_at_utc")?,
            amount: row.get("amount")?,
            cash_account_code: row.get("cash_account_code")?,
            note: row.get("note")?,
            status: row.get("status")?,
            created_at: row.get("created_at")?,
            settled: Decimal::ZERO,
            returned: Decimal::ZERO,
            open: Decimal::ZERO,
        })
    }

    /// Add up what claims and returns already used.
    fn with_settlements(mut self, conn: &Connection) -> HrResult<Self> {
        let mut statement = conn.prepare(
            "SELECT kind, amount FROM employee_advance_settlements WHERE advance_id = ?",
        )?;
        let rows = statement.query_map([&self.id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (kind, amount) = row?;
            let amount = decimal(&amount)?;
            if kind == "claim" {
                self.settled += amount;
            } else {
                self.returned += amount;
            }
        }
        self.open = decimal(&self.amount)? - self.settled - self.returned;
        Ok(self)
    }

    fn shape(&self) -> Value {
        json!({
            "id": self.id,
            "employeeId": self.employee_id,
            "employeeCode": self.employee_code,
            "employeeName": self.employee_name,
            "issuedAtUtc": self.issued_at_utc,
            "amount": self.amount,
            "settled": money(&self.settled),
            "returned": money(&self.returned),
            "open": money(&self.open),
            "cashAccountCode": self.cash_account_code,
            "note": self.note,
            "status": self.status,
            "createdAt": self.created_at,
        })
    }
}

fn find_advance(conn: &Connection, id: &str) -> HrResult<Option<Advance>> {
    conn.query_row(
        &format!("{ADVANCE_SELECT} WHERE a.id = ?"),
        [id],
        Advance::from_row,
    )
    .optional()?
    .map(|advance| advance.with_settlements(conn))
    .transpose()
}

fn read_advance(conn: &Connection, id: &str) -> HrResult<Advance> {
    match find_advance(conn, id)? {
        Some(advance) => Ok(advance),
        None => refuse("EXPENSE_NOT_FOUND", format!("advance_not_found: {id}")),
    }
}

fn set_advance_status(conn: &Connection, now: i64, id: &str, status: &str) -> HrResult<()> {
    conn.execute(
        "UPDATE employee_advances SET status = ?, updated_at = ? WHERE id = ?",
        params![status, now, id],
    )?;
    Ok(())
}

// ── Claims ──────────────────────────────────────────────────────────────

const CLAIM_SELECT: &str = "SELECT c.*, e.code AS employee_code, e.name AS employee_name, \
        COALESCE(u.display_name, u.username) AS decided_by_name, \
        a.code AS paid_cash_account_code \
     FROM expense_claims c JOIN employees e ON e.id = c.employee_id \
     LEFT JOIN users u ON u.id = c.decided_by_user_id \
     LEFT JOIN chart_of_accounts a ON a.id = c.paid_cash_account_id";

fn claim_shape(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, String>("id")?,
        "employeeId": row.get::<_, String>("employee_id")?,
        "employeeCode": row.get::<_, String>("employee_code")?,
        "employeeName": row.get::<_, String>("employee_name")?,
        "status": row.get::<_, String>("status")?,
        "title": row.get::<_, String>("title")?,
        "note": row.get::<_, Option<String>>("note")?,
        "total": row.get::<_, String>("total")?,
        "taxTotal": row.get::<_, String>("tax_total")?,
        "advanceId": row.get::<_, Option<String>>("advance_id")?,
        "settledFromAdvance": row.get::<_, String>("settled_from_advance")?,
        "payable": row.get::<_, String>("payable")?,
        "submittedAt": row.get::<_, Option<i64>>("submitted_at")?,
        "decidedByName": row.get::<_, Option<String>>("decided_by_name")?,
        "decidedAt": row.get::<_, Option<i64>>("decided_at")?,
        "decisionNote": row.get::<_, Option<String>>("decision_note")?,
        "approvedAtUtc": row.get::<_, Option<i64>>("approved_at_utc")?,
        "paidAtUtc": row.get::<_, Option<i64>>("paid_at_utc")?,
        "paidCashAccountCode": row.get::<_, Option<String>>("paid_cash_account_code")?,
        "createdAt": row.get::<_, i64>("created_at")?,
        "updatedAt": row.get::<_, i64>("updated_at")?,
    }))
}

fn claim_lines(conn: &Connection, claim_id: &str) -> HrResult<Vec<Value>> {
    let mut statement = conn.prepare(
        "SELECT l.id, l.expense_date, l.category_id, c.name AS category_name, c.account_code, \
         l.description, l.amount, l.tax_code_id, l.tax_rate, l.tax_amount \
         FROM expense_claim_lines l JOIN expense_categories c ON c.id = l.category_id \
         WHERE l.claim_id = ? ORDER BY l.sort_order",
    )?;
    let rows = statement.query_map([claim_id], |row| {
        Ok(json!({
            "id": row.get::<_, String>("id")?,
            "expenseDate": row.get::<_, String>("expense_date")?,
            "categoryId": row.get::<_, String>("category_id")?,
            "categoryName": row.get::<_, String>("category_name")?,
            "accountCode": row.get::<_, String>("account_code")?,
            "description": row.get::<_, Option<String>>("description")?,
            "amount": row.get::<_, String>("amount")?,
            "taxCodeId": row.get::<_, Option<String>>("tax_code_id")?,
            "taxRate": row.get::<_, String>("tax_rate")?,
            "taxAmount": row.get::<_, String>("tax_amount")?,
        }))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Status of a claim the caller may see; `None` for any other id.
pub(crate) fn visible_claim_status(
    conn: &Connection,
    actor: Option<&str>,
    id: &str,
) -> HrResult<Option<String>> {
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT employee_id, status FROM expense_claims WHERE id = ?",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    match row {
        Some((employee_id, status)) if may_access_employee(conn, actor, &employee_id)? => {
            Ok(Some(status))
        }
        _ => Ok(None),
    }
}

fn get_claim(conn: &Connection, actor: Option<&str>, id: &str) -> HrResult<Value> {
    if visible_claim_status(conn, actor, id)?.is_none() {
        return refuse("EXPENSE_NOT_FOUND", format!("claim_not_found: {id}"));
    }
    let mut claim = conn.query_row(&format!("{CLAIM_SELECT} WHERE c.id = ?"), [id], claim_shape)?;
    claim["lines"] = Value::Array(claim_lines(conn, id)?);
    Ok(claim)
}

fn list_claims(conn: &Connection, actor: Option<&str>, payload: &Value) -> HrResult<Value> {
    let scope = list_scope(conn, actor, str_of(payload, "employeeId"))?;
    let mut statement = conn.prepare(&format!(
        "{CLAIM_SELECT} \
         WHERE (:employee IS NULL OR c.employee_id = :employee) \
           AND (:status IS NULL OR c.status = :status) \
         ORDER BY c.created_at DESC, c.rowid DESC"
    ))?;
    let claims = statement
        .query_map(
            named_params! { ":employee": scope, ":status": str_of(payload, "status") },
            claim_shape,
        )?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(json!({ "ok": true, "claims": claims }))
}

fn draft_claim(conn: &Connection, actor: Option<&str>, id: &str) -> HrResult<Value> {
    let claim = get_claim(conn, actor, id)?;
    if str_of(&claim, "status") != Some("draft") {
        return conflict(format!("claim_not_draft: {id}"));
    }
    Ok(claim)
}

struct Line {
    expense_date: String,
    category_id: String,
    description: Option<String>,
    amount: Decimal,
    tax_code_id: Option<String>,
    tax_rate: Decimal,
    tax_amount: Decimal,
}

/// Check a line against its category and tax code; the tax is inside the
/// amount.
fn prepare_line(conn: &Connection, line: &Value) -> HrResult<Line> {
    let category_id = required(line, "categoryId");
    if !find_category(conn, category_id)?.is_some_and(|category| category.is_active) {
        return invalid(format!("category_not_found: {category_id}"));
    }
    let tax_code_id = str_of(line, "taxCodeId");
    let mut tax_rate = Decimal::ZERO;
    if let Some(id) = tax_code_id {
        let rate: Option<String> = conn
            .query_row(
                "SELECT rate FROM tax_codes WHERE id = ? AND is_active = 1",
                [id],
                |row| row.get(0),
            )
            .optional()?;
        match rate {
            Some(rate) => tax_rate = decimal(&rate)?,
            None => return invalid(format!("tax_code_not_found: {id}")),
        }
    }
    let amount = positive_money(required(line, "amount"))?;
    let tax_amount = (amount * tax_rate / (Decimal::ONE_HUNDRED + tax_rate))
        .round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero);
    Ok(Line {
        expense_date: required(line, "expenseDate").to_string(),
        category_id: category_id.to_string(),
        description: clean(str_of(line, "description")),
        amount,
        tax_code_id: tax_code_id.map(str::to_string),
        tax_rate,
        tax_amount,
    })
}

fn save_claim(conn: &Connection, call: &Call, payload: &Value) -> HrResult<Value> {
    let before = str_of(payload, "id")
        .map(|id| draft_claim(conn, call.actor, id))
        .transpose()?;
    let given_employee = str_of(payload, "employeeId");
    let employee_id = match &before {
        Some(claim) => {
            let stored = required(claim, "employeeId");
            if given_employee.is_some_and(|given| given != stored) {
                return invalid("employee_fixed");
            }
            stored.to_string()
        }
        None => resolve_target_employee(conn, call.actor, given_employee, true)?.id,
    };
    if let Some(id) = str_of(payload, "advanceId") {
        let usable = find_advance(conn, id)?
            .is_some_and(|advance| advance.status == "open" && advance.employee_id == employee_id);
        if !usable {
            return invalid(format!("advance_not_open: {id}"));
        }
    }
    let none = Vec::new();
    let lines = payload
        .get("lines")
        .and_then(Value::as_array)
        .unwrap_or(&none)
        .iter()
        .map(|line| prepare_line(conn, line))
        .collect::<HrResult<Vec<_>>>()?;

    // An omitted field keeps the stored value, an explicit null clears it.
    let kept = |key: &str| {
        let source = if payload.get(key).is_some() {
            Some(payload)
        } else {
            before.as_ref()
        };
        source.and_then(|source| str_of(source, key))
    };
    let title = jsfmt::js_trim(required(payload, "title"));
    let note = clean(kept("note"));
    let advance_id = kept("advanceId");
    let total = money(&lines.iter().map(|line| line.amount).sum());
    let tax_total = money(&lines.iter().map(|line| line.tax_amount).sum());
    let id = str_of(payload, "id").map_or_else(|| nanoid::nanoid!(), str::to_string);

    let tx = conn.unchecked_transaction()?;
    if before.is_some() {
        tx.execute(
            "UPDATE expense_claims SET title = ?, note = ?, total = ?, tax_total = ?, \
             advance_id = ?, updated_at = ? WHERE id = ?",
            params![title, note, total, tax_total, advance_id, call.now, id],
        )?;
        tx.execute("DELETE FROM expense_claim_lines WHERE claim_id = ?", [&id])?;
    } else {
        tx.execute(
            "INSERT INTO expense_claims (id, employee_id, status, title, note, total, tax_total, \
             advance_id, created_by_user_id, created_at, updated_at) \
             VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                id,
                employee_id,
                title,
                note,
                total,
                tax_total,
                advance_id,
                call.actor,
                call.now,
                call.now
            ],
        )?;
    }
    for (order, line) in lines.iter().enumerate() {
        tx.execute(
            "INSERT INTO expense_claim_lines (id, claim_id, expense_date, category_id, \
             description, amount, tax_code_id, tax_rate, tax_amount, sort_order) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                nanoid::nanoid!(),
                id,
                line.expense_date,
                line.category_id,
                line.description,
                money(&line.amount),
                line.tax_code_id,
                money(&line.tax_rate),
                money(&line.tax_amount),
                order as i64
            ],
        )?;
    }
    let action = if before.is_some() { "update" } else { "create" };
    finish_claim(tx, call, &id, action, before)
}

/// Record a change to a claim, commit it and answer with its new state.
fn finish_claim(
    tx: Transaction,
    call: &Call,
    id: &str,
    action: &str,
    before: Option<Value>,
) -> HrResult<Value> {
    let after = get_claim(&tx, call.actor, id)?;
    call.audit(
        &tx,
        "expense_claim",
        id,
        action,
        before,
        Some(after.clone()),
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true, "claim": after }))
}

fn delete_claim(conn: &Connection, call: &Call, id: &str) -> HrResult<Value> {
    let before = draft_claim(conn, call.actor, id)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM expense_claim_lines WHERE claim_id = ?", [id])?;
    tx.execute("DELETE FROM expense_claims WHERE id = ?", [id])?;
    call.audit(&tx, "expense_claim", id, "delete", Some(before), None)?;
    tx.commit()?;
    Ok(json!({ "ok": true }))
}

fn submit_claim(conn: &Connection, call: &Call, id: &str) -> HrResult<Value> {
    let before = draft_claim(conn, call.actor, id)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "UPDATE expense_claims SET status = 'submitted', submitted_at = ?, updated_at = ? \
         WHERE id = ?",
        params![call.now, call.now, id],
    )?;
    finish_claim(tx, call, id, "update", Some(before))
}

fn cancel_claim(conn: &Connection, call: &Call, id: &str) -> HrResult<Value> {
    let before = get_claim(conn, call.actor, id)?;
    if !matches!(str_of(&before, "status"), Some("draft" | "submitted")) {
        return conflict(format!("claim_not_cancellable: {id}"));
    }
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "UPDATE expense_claims SET status = 'cancelled', updated_at = ? WHERE id = ?",
        params![call.now, id],
    )?;
    finish_claim(tx, call, id, "update", Some(before))
}

/// Expense and input-tax debits of a claim, each account once, by code.
fn claim_debits(tx: &Transaction, call: &Call, claim: &Value) -> HrResult<Vec<Posting>> {
    let mut expense: BTreeMap<String, Decimal> = BTreeMap::new();
    let mut tax: BTreeMap<String, Decimal> = BTreeMap::new();
    for line in claim
        .get("lines")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let tax_amount = decimal(required(line, "taxAmount"))?;
        *expense
            .entry(required(line, "accountCode").to_string())
            .or_default() += decimal(required(line, "amount"))? - tax_amount;
        if let Some(id) = str_of(line, "taxCodeId") {
            let account: Option<String> = tx.query_row(
                "SELECT input_account_code FROM tax_codes WHERE id = ?",
                [id],
                |row| row.get(0),
            )?;
            *tax.entry(account.unwrap_or_else(|| INPUT_TAX_ACCOUNT.to_string()))
                .or_default() += tax_amount;
        }
    }
    expense
        .into_iter()
        .chain(tax)
        .filter(|(_, amount)| *amount > Decimal::ZERO)
        .map(|(code, amount)| Ok(debit(call.system_account(tx, &code)?, amount)))
        .collect()
}

fn decide_claim(conn: &Connection, call: &Call, payload: &Value) -> HrResult<Value> {
    let id = required(payload, "id");
    let claim = get_claim(conn, call.actor, id)?;
    if str_of(&claim, "status") != Some("submitted") {
        return conflict(format!("claim_not_submitted: {id}"));
    }
    let note = clean(str_of(payload, "note"));
    let tx = conn.unchecked_transaction()?;
    if str_of(payload, "decision") != Some("approve") {
        tx.execute(
            "UPDATE expense_claims SET status = 'rejected', decided_by_user_id = ?, \
             decided_at = ?, decision_note = ?, updated_at = ? WHERE id = ?",
            params![call.actor, call.now, note, call.now, id],
        )?;
        return finish_claim(tx, call, id, "update", Some(claim));
    }

    let ts_utc = epoch_of(payload, "approvedAtUtc").unwrap_or(call.now);
    let total = decimal(required(&claim, "total"))?;
    let advance = match str_of(&claim, "advanceId") {
        Some(advance_id) => {
            find_advance(&tx, advance_id)?.filter(|advance| advance.status == "open")
        }
        None => None,
    };
    let open = advance
        .as_ref()
        .map_or(Decimal::ZERO, |advance| advance.open);
    let settled = total.min(open);
    let payable = total - settled;
    let mut lines = claim_debits(&tx, call, &claim)?;
    if settled > Decimal::ZERO {
        lines.push(credit(call.system_account(&tx, ADVANCES_ACCOUNT)?, settled));
    }
    if payable > Decimal::ZERO {
        lines.push(credit(
            call.system_account(&tx, REIMBURSEMENTS_ACCOUNT)?,
            payable,
        ));
    }
    let memo = format!(
        "{} {}",
        accounting::memo_text(&tx, "Klaim biaya", "Expense claim"),
        required(&claim, "employeeCode")
    );
    call.post(&tx, ts_utc, ("expense_claim", id), memo, lines)?;
    if let Some(advance) = advance.filter(|_| settled > Decimal::ZERO) {
        tx.execute(
            "INSERT INTO employee_advance_settlements (id, advance_id, kind, claim_id, amount, \
             cash_account_id, at_utc, created_at) VALUES (?, ?, 'claim', ?, ?, NULL, ?, ?)",
            params![
                nanoid::nanoid!(),
                advance.id,
                id,
                money(&settled),
                ts_utc,
                call.now
            ],
        )?;
        if settled == open {
            set_advance_status(&tx, call.now, &advance.id, "closed")?;
        }
    }
    let paid = payable.is_zero();
    tx.execute(
        "UPDATE expense_claims SET status = ?, settled_from_advance = ?, payable = ?, \
         approved_at_utc = ?, paid_at_utc = ?, decided_by_user_id = ?, decided_at = ?, \
         decision_note = ?, updated_at = ? WHERE id = ?",
        params![
            if paid { "paid" } else { "approved" },
            money(&settled),
            money(&payable),
            ts_utc,
            paid.then_some(ts_utc),
            call.actor,
            call.now,
            note,
            call.now,
            id
        ],
    )?;
    finish_claim(tx, call, id, "post", Some(claim))
}

fn pay_claim(conn: &Connection, call: &Call, payload: &Value) -> HrResult<Value> {
    let id = required(payload, "id");
    let claim = get_claim(conn, call.actor, id)?;
    if str_of(&claim, "status") != Some("approved") {
        return conflict(format!("claim_not_approved: {id}"));
    }
    let cash_id = call.cash_account(conn, required(payload, "cashAccountCode"))?;
    let paid_at = epoch_of(payload, "paidAtUtc").unwrap_or(0);
    let amount = decimal(required(&claim, "payable"))?;
    let tx = conn.unchecked_transaction()?;
    let lines = vec![
        debit(call.system_account(&tx, REIMBURSEMENTS_ACCOUNT)?, amount),
        credit(cash_id.clone(), amount),
    ];
    let memo = format!(
        "{} {}",
        accounting::memo_text(&tx, "Pembayaran klaim biaya", "Expense claim payment"),
        required(&claim, "employeeCode")
    );
    call.post(&tx, paid_at, ("expense_claim_payment", id), memo, lines)?;
    tx.execute(
        "UPDATE expense_claims SET status = 'paid', paid_at_utc = ?, paid_cash_account_id = ?, \
         updated_at = ? WHERE id = ?",
        params![paid_at, cash_id, call.now, id],
    )?;
    finish_claim(tx, call, id, "post", Some(claim))
}

fn void_claim(conn: &Connection, call: &Call, id: &str) -> HrResult<Value> {
    let claim = get_claim(conn, call.actor, id)?;
    if !matches!(str_of(&claim, "status"), Some("approved" | "paid")) {
        return conflict(format!("claim_not_posted: {id}"));
    }
    let code = required(&claim, "employeeCode");
    let tx = conn.unchecked_transaction()?;
    call.reverse(
        &tx,
        "expense_claim_payment",
        id,
        format!(
            "{} {code}",
            accounting::memo_text(
                &tx,
                "Batal pembayaran klaim biaya",
                "Void expense claim payment"
            )
        ),
    )?;
    call.reverse(
        &tx,
        "expense_claim",
        id,
        format!(
            "{} {code}",
            accounting::memo_text(&tx, "Batal klaim biaya", "Void expense claim")
        ),
    )?;
    tx.execute(
        "DELETE FROM employee_advance_settlements WHERE claim_id = ?",
        [id],
    )?;
    if let Some(advance_id) = str_of(&claim, "advanceId") {
        let reopens = find_advance(&tx, advance_id)?
            .is_some_and(|advance| advance.status == "closed" && advance.open > Decimal::ZERO);
        if reopens {
            set_advance_status(&tx, call.now, advance_id, "open")?;
        }
    }
    tx.execute(
        "UPDATE expense_claims SET status = 'void', updated_at = ? WHERE id = ?",
        params![call.now, id],
    )?;
    finish_claim(tx, call, id, "void", Some(claim))
}

// ── Advances ────────────────────────────────────────────────────────────

fn list_advances(conn: &Connection, actor: Option<&str>, payload: &Value) -> HrResult<Value> {
    let scope = list_scope(conn, actor, str_of(payload, "employeeId"))?;
    let mut statement = conn.prepare(&format!(
        "{ADVANCE_SELECT} \
         WHERE (:employee IS NULL OR a.employee_id = :employee) \
           AND (:status IS NULL OR a.status = :status) \
         ORDER BY a.issued_at_utc DESC, a.rowid DESC"
    ))?;
    let rows = statement
        .query_map(
            named_params! { ":employee": scope, ":status": str_of(payload, "status") },
            Advance::from_row,
        )?
        .collect::<Result<Vec<_>, _>>()?;
    let advances = rows
        .into_iter()
        .map(|advance| Ok(advance.with_settlements(conn)?.shape()))
        .collect::<HrResult<Vec<_>>>()?;
    Ok(json!({ "ok": true, "advances": advances }))
}

/// Record a change to an advance, commit it and answer with its new state.
fn finish_advance(
    tx: Transaction,
    call: &Call,
    id: &str,
    action: &str,
    before: Option<&Advance>,
) -> HrResult<Value> {
    let after = read_advance(&tx, id)?.shape();
    call.audit(
        &tx,
        "employee_advance",
        id,
        action,
        before.map(Advance::shape),
        Some(after.clone()),
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true, "advance": after }))
}

fn issue_advance(conn: &Connection, call: &Call, payload: &Value) -> HrResult<Value> {
    let employee = resolve_target_employee(conn, call.actor, str_of(payload, "employeeId"), true)?;
    let amount = positive_money(required(payload, "amount"))?;
    let cash_id = call.cash_account(conn, required(payload, "cashAccountCode"))?;
    let issued_at = epoch_of(payload, "issuedAtUtc").unwrap_or(0);
    let id = nanoid::nanoid!();
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO employee_advances (id, employee_id, issued_at_utc, amount, cash_account_id, \
         note, status, created_by_user_id, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)",
        params![
            id,
            employee.id,
            issued_at,
            money(&amount),
            cash_id,
            clean(str_of(payload, "note")),
            call.actor,
            call.now,
            call.now
        ],
    )?;
    let lines = vec![
        debit(call.system_account(&tx, ADVANCES_ACCOUNT)?, amount),
        credit(cash_id, amount),
    ];
    let memo = format!(
        "{} {}",
        accounting::memo_text(&tx, "Uang muka karyawan", "Employee advance"),
        employee.code
    );
    call.post(&tx, issued_at, ("employee_advance", &id), memo, lines)?;
    finish_advance(tx, call, &id, "create", None)
}

fn return_advance(conn: &Connection, call: &Call, payload: &Value) -> HrResult<Value> {
    let before = read_advance(conn, required(payload, "advanceId"))?;
    let id = before.id.as_str();
    if before.status != "open" {
        return conflict(format!("advance_not_open: {id}"));
    }
    let amount = positive_money(required(payload, "amount"))?;
    if amount > before.open {
        return invalid(format!("advance_return_exceeds: {}", money(&before.open)));
    }
    let cash_id = call.cash_account(conn, required(payload, "cashAccountCode"))?;
    let returned_at = epoch_of(payload, "returnedAtUtc").unwrap_or(0);
    let settlement_id = nanoid::nanoid!();
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO employee_advance_settlements (id, advance_id, kind, claim_id, amount, \
         cash_account_id, at_utc, created_at) VALUES (?, ?, 'return', NULL, ?, ?, ?, ?)",
        params![
            settlement_id,
            id,
            money(&amount),
            cash_id,
            returned_at,
            call.now
        ],
    )?;
    let lines = vec![
        debit(cash_id, amount),
        credit(call.system_account(&tx, ADVANCES_ACCOUNT)?, amount),
    ];
    let memo = format!(
        "{} {}",
        accounting::memo_text(
            &tx,
            "Pengembalian uang muka karyawan",
            "Employee advance return"
        ),
        before.employee_code
    );
    call.post(
        &tx,
        returned_at,
        ("employee_advance_return", &settlement_id),
        memo,
        lines,
    )?;
    if amount == before.open {
        set_advance_status(&tx, call.now, id, "closed")?;
    }
    finish_advance(tx, call, id, "update", Some(&before))
}

fn void_advance(conn: &Connection, call: &Call, id: &str) -> HrResult<Value> {
    let before = read_advance(conn, id)?;
    let used = crate::hr::exists(
        conn,
        "SELECT 1 FROM employee_advance_settlements WHERE advance_id = ?",
        id,
    )?;
    if used {
        return conflict(format!("advance_has_settlements: {id}"));
    }
    if before.status != "open" {
        return conflict(format!("advance_not_open: {id}"));
    }
    let tx = conn.unchecked_transaction()?;
    call.reverse(
        &tx,
        "employee_advance",
        id,
        format!(
            "{} {}",
            accounting::memo_text(&tx, "Batal uang muka karyawan", "Void employee advance"),
            before.employee_code
        ),
    )?;
    set_advance_status(&tx, call.now, id, "void")?;
    finish_advance(tx, call, id, "void", Some(&before))
}

// ── Channels ────────────────────────────────────────────────────────────

fn run(conn: &Connection, call: &Call, channel: &str, payload: &Value) -> HrResult<Value> {
    let id = required(payload, "id");
    match channel {
        "expenses:listCategories" => {
            let all = payload.get("includeInactive") == Some(&Value::Bool(true));
            let list: Vec<Value> = categories(conn, all)?.iter().map(Category::shape).collect();
            Ok(json!({ "ok": true, "categories": list }))
        }
        "expenses:saveCategory" => save_category(conn, call, payload),
        "expenses:listClaims" => list_claims(conn, call.actor, payload),
        "expenses:getClaim" => Ok(json!({ "ok": true, "claim": get_claim(conn, call.actor, id)? })),
        "expenses:saveClaim" => save_claim(conn, call, payload),
        "expenses:deleteClaim" => delete_claim(conn, call, id),
        "expenses:submitClaim" => submit_claim(conn, call, id),
        "expenses:cancelClaim" => cancel_claim(conn, call, id),
        "expenses:decideClaim" => decide_claim(conn, call, payload),
        "expenses:payClaim" => pay_claim(conn, call, payload),
        "expenses:voidClaim" => void_claim(conn, call, id),
        "expenses:listAdvances" => list_advances(conn, call.actor, payload),
        "expenses:issueAdvance" => issue_advance(conn, call, payload),
        "expenses:returnAdvance" => return_advance(conn, call, payload),
        "expenses:voidAdvance" => void_advance(conn, call, id),
        _ => Err(HrError::Internal("unknown expenses channel".to_string())),
    }
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let call = Call {
        now: core.now(),
        actor: ctx_actor,
    };
    run(core.connection(), &call, channel, payload).unwrap_or_else(|error| error.envelope())
}
