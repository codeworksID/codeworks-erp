//! `payroll:*` channel handlers.
//!
//! A port of `src/main/payroll/service.ts` (the TypeScript is the oracle):
//! employees, kasbon loans, monthly runs, the six-account posting, voids,
//! THR and the configurable BPJS rates. The arithmetic lives in `tax`.

pub mod generic;
mod tax;

use std::collections::HashMap;

use chrono::{DateTime, Datelike, LocalResult, NaiveDate, TimeZone, Utc};
use chrono_tz::Tz;
use rusqlite::{params, Connection, OptionalExtension};
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Map, Value};

use crate::accounting::{self, JournalInput, LedgerError, LineInput};
use crate::audit::{self, Entry};
use crate::bank;
use crate::commerce;
use crate::dispatch::Core;
use crate::guard;
use crate::hr;
use crate::jsfmt;
use crate::leave;
use crate::localtime;
use crate::reference::currency_decimals;
use crate::region;
use crate::settings;

use tax::{LineInput as TaxLineInput, OvertimeInput, PayrollConfig};

const CONFIG_SETTING: &str = "payroll.config";
const SCHEME_SETTING: &str = "payroll.scheme";
const SALARY_ACCOUNT: &str = "5200";
const EMPLOYER_BPJS_ACCOUNT: &str = "5210";
const PPH21_ACCOUNT: &str = "2310";
const BPJS_ACCOUNT: &str = "2320";
const ADVANCES_ACCOUNT: &str = "1250";

const EMPLOYEE_COLUMNS: &str =
    "id, code, name, nik, npwp, ptkp_status, position, join_date, end_date, \
     base_salary, fixed_allowance, bpjs_kesehatan, bpjs_ketenagakerjaan, bank_name, bank_account, \
     is_active, overtime_eligible, annual_leave";

// ── Failures ────────────────────────────────────────────────────────────

enum Failure {
    NotFound(String),
    Invalid(String),
    Conflict(String),
    Account(String),
    Scheme(String),
    Thr(String),
    Ledger(LedgerError),
    Internal(String),
}

impl From<rusqlite::Error> for Failure {
    fn from(error: rusqlite::Error) -> Self {
        Failure::Internal(sqlite_message(&error))
    }
}

impl From<LedgerError> for Failure {
    fn from(error: LedgerError) -> Self {
        Failure::Ledger(error)
    }
}

fn sqlite_message(error: &rusqlite::Error) -> String {
    match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) => message.clone(),
        other => other.to_string(),
    }
}

fn envelope(failure: Failure) -> Value {
    match failure {
        Failure::NotFound(message) => {
            json!({ "ok": false, "code": "PAYROLL_NOT_FOUND", "message": message })
        }
        Failure::Invalid(message) => {
            json!({ "ok": false, "code": "PAYROLL_INVALID_INPUT", "message": message })
        }
        Failure::Conflict(message) => {
            json!({ "ok": false, "code": "PAYROLL_CONFLICT", "message": message })
        }
        Failure::Account(message) => {
            json!({ "ok": false, "code": "ACCOUNT_INVALID", "message": message })
        }
        Failure::Scheme(message) => {
            json!({ "ok": false, "code": "SCHEME_INVALID", "message": message })
        }
        Failure::Thr(message) => {
            json!({ "ok": false, "code": "THR_NOT_AVAILABLE", "message": message })
        }
        Failure::Ledger(error) => {
            let message = error.to_string();
            match error {
                LedgerError::Inactive(_) | LedgerError::NotFound(_) => {
                    json!({ "ok": false, "code": "ACCOUNT_INVALID", "message": message })
                }
                LedgerError::PeriodClosed { .. } => {
                    json!({ "ok": false, "code": "PERIOD_CLOSED", "message": message })
                }
                other => guard::internal_error(&other.to_string()),
            }
        }
        Failure::Internal(message) => guard::internal_error(&message),
    }
}

fn invalid(message: impl Into<String>) -> Failure {
    Failure::Invalid(message.into())
}

// ── Decimal helpers ─────────────────────────────────────────────────────

fn parse_decimal(text: &str) -> Option<Decimal> {
    jsfmt::parse_decimal(text).ok()
}

fn is_whole(text: &str) -> bool {
    !text.is_empty()
        && text.chars().all(|c| c.is_ascii_digit() || c == '.')
        && text.matches('.').count() <= 1
        && !text.starts_with('.')
        && !text.ends_with('.')
}

fn text(value: Option<&str>) -> Option<String> {
    value
        .map(jsfmt::js_trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// `amount(value, field)`: decimal.js parse then whole rupiah half up.
fn amount_of(value: Option<&str>, field: &str) -> Result<String, Failure> {
    let trimmed = value.unwrap_or("0");
    let trimmed = trimmed.trim();
    let source = if trimmed.is_empty() { "0" } else { trimmed };
    let Some(parsed) = parse_decimal(source) else {
        return Err(invalid(format!("invalid_{field}: {source}")));
    };
    if parsed.is_sign_negative() {
        return Err(invalid(format!("invalid_{field}: {source}")));
    }
    let rounded = tax::whole(parsed);
    if rounded == "-0" {
        Ok("0".to_string())
    } else {
        Ok(rounded)
    }
}

/// `days(value, field, max)`: non-negative, at most `max`, 2 dp.
fn days_of(value: Option<&str>, field: &str, max: u32) -> Result<String, Failure> {
    let trimmed = value.unwrap_or("0");
    let trimmed = trimmed.trim();
    let source = if trimmed.is_empty() { "0" } else { trimmed };
    let Some(parsed) = parse_decimal(source) else {
        return Err(invalid(format!("invalid_{field}: {source}")));
    };
    if parsed.is_sign_negative() || parsed > Decimal::from(max) {
        return Err(invalid(format!("invalid_{field}: {source}")));
    }
    let rounded = parsed.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero);
    Ok(jsfmt::decimal_to_string(&rounded))
}

fn whole_string(value: Decimal) -> String {
    tax::whole(value)
}

fn half_up(value: Decimal) -> Decimal {
    value.round_dp_with_strategy(0, RoundingStrategy::MidpointAwayFromZero)
}

// ── Calendar ────────────────────────────────────────────────────────────

fn days_in_month(year: i32, month: u32) -> u32 {
    let (next_year, next_month) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    let first_next = Utc
        .with_ymd_and_hms(next_year, next_month, 1, 0, 0, 0)
        .single()
        .unwrap_or_default()
        .timestamp();
    let first = Utc
        .with_ymd_and_hms(year, month, 1, 0, 0, 0)
        .single()
        .unwrap_or_default()
        .timestamp();
    ((first_next - first) / 86_400) as u32
}

fn parse_period(period: &str) -> Option<(i32, u32)> {
    let bytes = period.as_bytes();
    if bytes.len() != 7 || bytes[4] != b'-' {
        return None;
    }
    let year_text = period.get(0..4)?;
    let month_text = period.get(5..7)?;
    if !year_text.chars().all(|c| c.is_ascii_digit())
        || !month_text.chars().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    let year: i32 = year_text.parse().ok()?;
    let month: u32 = month_text.parse().ok()?;
    if !(1..=12).contains(&month) {
        return None;
    }
    Some((year, month))
}

/// Noon Jakarta on the last day of a period.
fn period_end_utc(period: &str) -> Result<i64, Failure> {
    let Some((year, month)) = parse_period(period) else {
        return Err(invalid(format!("invalid_period: {period}")));
    };
    let day = days_in_month(year, month);
    Ok(Utc
        .with_ymd_and_hms(year, month, day, 5, 0, 0)
        .single()
        .map(|dt| dt.timestamp())
        .unwrap_or_default())
}

fn period_start_utc(conn: &Connection, period: &str) -> i64 {
    let Some((year, month)) = parse_period(period) else {
        return 0;
    };
    zoned_midnight_utc(conn, year, month)
}

fn region_tz(conn: &Connection) -> Tz {
    crate::region::timezone(conn)
        .parse()
        .unwrap_or(chrono_tz::Asia::Jakarta)
}

fn zoned_midnight_utc(conn: &Connection, year: i32, month: u32) -> i64 {
    let tz = region_tz(conn);
    let Some(naive) =
        NaiveDate::from_ymd_opt(year, month, 1).and_then(|date| date.and_hms_opt(0, 0, 0))
    else {
        return 0;
    };
    match tz.from_local_datetime(&naive) {
        LocalResult::Single(dt) => dt.timestamp(),
        LocalResult::Ambiguous(first, second) => first.timestamp().min(second.timestamp()),
        LocalResult::None => {
            for minute in 1..=(24 * 60) {
                let candidate = naive + chrono::Duration::minutes(minute);
                match tz.from_local_datetime(&candidate) {
                    LocalResult::Single(dt) => return dt.timestamp(),
                    LocalResult::Ambiguous(first, second) => {
                        return first.timestamp().min(second.timestamp())
                    }
                    LocalResult::None => {}
                }
            }
            0
        }
    }
}

fn local_ymd(conn: &Connection, epoch: i64) -> (i32, u32, u32) {
    let tz = region_tz(conn);
    match DateTime::<Utc>::from_timestamp(epoch, 0) {
        Some(dt) => {
            let local = dt.with_timezone(&tz);
            (local.year(), local.month(), local.day())
        }
        None => (1970, 1, 1),
    }
}

fn local_day(conn: &Connection, epoch: i64) -> u32 {
    local_ymd(conn, epoch).2
}

// ── Config ──────────────────────────────────────────────────────────────

fn get_config(conn: &Connection) -> Result<PayrollConfig, Failure> {
    let mut config = PayrollConfig::default();
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?",
            [CONFIG_SETTING],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten();
    let Some(raw) = raw else {
        return Ok(config);
    };
    let Ok(Value::Object(parsed)) = serde_json::from_str::<Value>(&raw) else {
        return Ok(config);
    };
    for key in tax::CONFIG_KEYS {
        if let Some(Value::String(value)) = parsed.get(key) {
            if is_whole(value) {
                config.set(key, value.clone());
            }
        }
    }
    Ok(config)
}

fn set_config(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let mut config = get_config(conn)?;
    for key in tax::CONFIG_KEYS {
        if let Some(Value::String(value)) = payload.get(key) {
            config.set(key, value.clone());
        }
    }
    let stored = config.to_json().to_string();
    settings::set_setting(conn, now, actor, CONFIG_SETTING, Some(&stored))
        .map_err(|error| Failure::Internal(error.to_string()))?;
    Ok(config.to_json())
}

// ── Generic scheme (design D7) ──────────────────────────────────────────

/// The engine the effective country selects: Indonesia keeps today's one.
fn is_generic(conn: &Connection) -> bool {
    region::effective(conn).country != "ID"
}

/// Base-currency decimals the generic engine rounds and prints with.
fn payroll_decimals(conn: &Connection) -> u32 {
    currency_decimals(&region::base_currency(conn))
}

fn read_scheme(conn: &Connection) -> generic::Scheme {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?",
            [SCHEME_SETTING],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .ok()
        .flatten()
        .flatten();
    match raw {
        Some(text) => match serde_json::from_str::<Value>(&text) {
            Ok(value) => generic::Scheme::from_json(&value),
            Err(_) => generic::default_scheme(),
        },
        None => generic::default_scheme(),
    }
}

fn scheme_answer(conn: &Connection, scheme: &generic::Scheme) -> Value {
    json!({
        "ok": true,
        "mode": if is_generic(conn) { "generic" } else { "ID" },
        "scheme": scheme.to_json(),
    })
}

fn get_scheme(conn: &Connection) -> Value {
    scheme_answer(conn, &read_scheme(conn))
}

/// In generic mode the scheme's work days drive pay, unpaid days and pro-rata.
fn run_config(conn: &Connection) -> Result<PayrollConfig, Failure> {
    let mut config = get_config(conn)?;
    if is_generic(conn) {
        config.work_days_per_month = read_scheme(conn).work_days_per_month;
    }
    Ok(config)
}

fn set_scheme(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let empty = Value::Null;
    let scheme = generic::Scheme::from_json(payload.get("scheme").unwrap_or(&empty));
    if let Some(problem) = scheme.problem() {
        return Err(Failure::Scheme(problem));
    }
    let stored = scheme.to_json().to_string();
    settings::set_setting(conn, now, actor, SCHEME_SETTING, Some(&stored))
        .map_err(|error| Failure::Internal(error.to_string()))?;
    Ok(scheme_answer(conn, &scheme))
}

// ── Employees ───────────────────────────────────────────────────────────

#[derive(Clone)]
struct Allowance {
    name: String,
    amount: String,
    kind: String,
}

#[derive(Clone)]
struct Employee {
    id: String,
    code: String,
    name: String,
    nik: Option<String>,
    npwp: Option<String>,
    ptkp_status: String,
    position: Option<String>,
    join_date: Option<i64>,
    end_date: Option<i64>,
    base_salary: String,
    fixed_allowance: String,
    bpjs_kesehatan: bool,
    bpjs_ketenagakerjaan: bool,
    bank_name: Option<String>,
    bank_account: Option<String>,
    is_active: bool,
    overtime_eligible: bool,
    annual_leave: String,
    allowances: Vec<Allowance>,
}

fn allowances_of(conn: &Connection, employee_id: &str) -> Result<Vec<Allowance>, Failure> {
    let mut statement = conn.prepare(
        "SELECT name, amount, kind FROM employee_allowances WHERE employee_id = ? ORDER BY sort ASC, rowid ASC",
    )?;
    let rows = statement
        .query_map([employee_id], |row| {
            Ok(Allowance {
                name: row.get(0)?,
                amount: row.get(1)?,
                kind: row.get(2)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows
        .into_iter()
        .map(|a| Allowance {
            name: a.name,
            amount: a.amount,
            kind: if a.kind == "daily" {
                "daily".to_string()
            } else {
                "fixed".to_string()
            },
        })
        .collect())
}

fn employee_from_row(conn: &Connection, row: &rusqlite::Row<'_>) -> rusqlite::Result<Employee> {
    let _ = conn;
    let ptkp: String = row.get(5)?;
    Ok(Employee {
        id: row.get(0)?,
        code: row.get(1)?,
        name: row.get(2)?,
        nik: row.get(3)?,
        npwp: row.get(4)?,
        ptkp_status: if tax::PTKP_STATUSES.contains(&ptkp.as_str()) {
            ptkp
        } else {
            "TK/0".to_string()
        },
        position: row.get(6)?,
        join_date: row.get(7)?,
        end_date: row.get(8)?,
        base_salary: row.get(9)?,
        fixed_allowance: row.get(10)?,
        bpjs_kesehatan: row.get::<_, i64>(11)? == 1,
        bpjs_ketenagakerjaan: row.get::<_, i64>(12)? == 1,
        bank_name: row.get(13)?,
        bank_account: row.get(14)?,
        is_active: row.get::<_, i64>(15)? == 1,
        overtime_eligible: row.get::<_, i64>(16)? == 1,
        annual_leave: row.get(17)?,
        allowances: Vec::new(),
    })
}

fn read_employee(conn: &Connection, id: &str) -> Result<Employee, Failure> {
    let mut employee = conn
        .query_row(
            &format!("SELECT {EMPLOYEE_COLUMNS} FROM employees WHERE id = ?"),
            [id],
            |row| employee_from_row(conn, row),
        )
        .optional()?
        .ok_or_else(|| Failure::NotFound(format!("employee_not_found: {id}")))?;
    employee.allowances = allowances_of(conn, id)?;
    Ok(employee)
}

fn leave_taken_in(conn: &Connection, employee_id: &str, year: &str) -> Result<Decimal, Failure> {
    let mut statement = conn.prepare(
        "SELECT l.leave_days FROM payroll_lines l JOIN payroll_runs r ON r.id = l.run_id
         WHERE l.employee_id = ? AND r.status = 'posted' AND r.period LIKE ?",
    )?;
    let rows = statement
        .query_map(params![employee_id, format!("{year}-%")], |row| {
            row.get::<_, String>(0)
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows.iter().fold(Decimal::ZERO, |sum, value| {
        sum + parse_decimal(value).unwrap_or_default()
    }))
}

fn loan_balances(conn: &Connection, employee_id: &str) -> Result<Vec<Value>, Failure> {
    let mut statement = conn.prepare(
        "SELECT l.id, l.employee_id, e.name AS employee_name, l.date, l.amount, l.installment,
                l.note, l.voided_at
         FROM employee_loans l JOIN employees e ON e.id = l.employee_id
         WHERE l.employee_id = ? ORDER BY l.date ASC, l.rowid ASC",
    )?;
    struct Row {
        id: String,
        employee_id: String,
        employee_name: String,
        date: i64,
        amount: String,
        installment: String,
        note: Option<String>,
        voided_at: Option<i64>,
    }
    let rows = statement
        .query_map([employee_id], |row| {
            Ok(Row {
                id: row.get(0)?,
                employee_id: row.get(1)?,
                employee_name: row.get(2)?,
                date: row.get(3)?,
                amount: row.get(4)?,
                installment: row.get(5)?,
                note: row.get(6)?,
                voided_at: row.get(7)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let pool = conn
        .query_row(
            "SELECT COALESCE(SUM(CAST(l.loan_deduction AS REAL)), 0)
             FROM payroll_lines l JOIN payroll_runs r ON r.id = l.run_id
             WHERE l.employee_id = ? AND r.status = 'posted'",
            [employee_id],
            |row| row.get::<_, f64>(0), // REAL: src/main/payroll/service.ts:432
        )
        .unwrap_or(0.0);
    let mut pool_decimal = Decimal::from_f64_retain(pool).unwrap_or_default();
    let mut out = Vec::new();
    for row in rows {
        let amount = parse_decimal(&row.amount).unwrap_or_default();
        let repaid = if row.voided_at.is_some() {
            Decimal::ZERO
        } else {
            let repaid = if pool_decimal < amount {
                pool_decimal
            } else {
                amount
            };
            pool_decimal -= repaid;
            repaid
        };
        let outstanding = if row.voided_at.is_some() {
            Decimal::ZERO
        } else {
            amount - repaid
        };
        out.push(json!({
            "id": row.id,
            "employeeId": row.employee_id,
            "employeeName": row.employee_name,
            "date": row.date,
            "amount": row.amount,
            "installment": row.installment,
            "note": row.note,
            "repaid": whole_string(repaid),
            "outstanding": whole_string(outstanding),
            "voided": row.voided_at.is_some(),
        }));
    }
    Ok(out)
}

fn loan_outstanding(conn: &Connection, employee_id: &str) -> Result<Decimal, Failure> {
    Ok(loan_balances(conn, employee_id)?
        .iter()
        .filter_map(|loan| loan.get("outstanding").and_then(Value::as_str))
        .fold(Decimal::ZERO, |sum, value| {
            sum + parse_decimal(value).unwrap_or_default()
        }))
}

fn employee_json(conn: &Connection, employee: &Employee, now: i64) -> Result<Value, Failure> {
    let (year, _, _) = localtime::local_ymd(now);
    let leave_taken = leave_taken_in(conn, &employee.id, &year.to_string())?;
    let outstanding = loan_outstanding(conn, &employee.id)?;
    let allowances: Vec<Value> = employee
        .allowances
        .iter()
        .map(|a| json!({ "name": a.name, "amount": a.amount, "kind": a.kind }))
        .collect();
    Ok(json!({
        "id": employee.id,
        "code": employee.code,
        "name": employee.name,
        "nik": employee.nik,
        "npwp": employee.npwp,
        "ptkpStatus": employee.ptkp_status,
        "position": employee.position,
        "joinDate": employee.join_date,
        "endDate": employee.end_date,
        "baseSalary": employee.base_salary,
        "fixedAllowance": employee.fixed_allowance,
        "bpjsKesehatan": employee.bpjs_kesehatan,
        "bpjsKetenagakerjaan": employee.bpjs_ketenagakerjaan,
        "bankName": employee.bank_name,
        "bankAccount": employee.bank_account,
        "isActive": employee.is_active,
        "overtimeEligible": employee.overtime_eligible,
        "annualLeave": employee.annual_leave,
        "allowances": allowances,
        "leaveTaken": jsfmt::to_fixed(&leave_taken, 1),
        "loanOutstanding": whole_string(outstanding),
    }))
}

fn list_employees(conn: &Connection, now: i64) -> Result<Vec<Value>, Failure> {
    let mut statement = conn.prepare(&format!(
        "SELECT {EMPLOYEE_COLUMNS} FROM employees ORDER BY code ASC"
    ))?;
    let mut rows = statement
        .query_map([], |row| employee_from_row(conn, row))?
        .collect::<Result<Vec<_>, _>>()?;
    for employee in &mut rows {
        employee.allowances = allowances_of(conn, &employee.id)?;
    }
    rows.iter()
        .map(|employee| employee_json(conn, employee, now))
        .collect()
}

fn prepare_allowances(payload: &Value) -> Result<Vec<Allowance>, Failure> {
    let Some(list) = payload.get("allowances").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for item in list {
        let name = item
            .get("name")
            .and_then(Value::as_str)
            .map(jsfmt::js_trim)
            .unwrap_or_default();
        if name.is_empty() {
            return Err(invalid("allowance_name_required"));
        }
        let amount = amount_of(item.get("amount").and_then(Value::as_str), "allowance")?;
        let kind = if item.get("kind").and_then(Value::as_str) == Some("daily") {
            "daily"
        } else {
            "fixed"
        };
        out.push(Allowance {
            name: name.to_string(),
            amount,
            kind: kind.to_string(),
        });
    }
    Ok(out)
}

fn save_allowances(
    conn: &Connection,
    employee_id: &str,
    allowances: &[Allowance],
) -> Result<(), Failure> {
    conn.execute(
        "DELETE FROM employee_allowances WHERE employee_id = ?",
        [employee_id],
    )?;
    let mut statement = conn.prepare(
        "INSERT INTO employee_allowances (id, employee_id, name, amount, kind, sort)
         VALUES (?, ?, ?, ?, ?, ?)",
    )?;
    for (index, allowance) in allowances.iter().enumerate() {
        statement.execute(params![
            nanoid::nanoid!(),
            employee_id,
            allowance.name,
            allowance.amount,
            allowance.kind,
            index as i64,
        ])?;
    }
    Ok(())
}

fn create_employee(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let name = payload
        .get("name")
        .and_then(Value::as_str)
        .map(jsfmt::js_trim)
        .unwrap_or_default();
    if name.is_empty() {
        return Err(invalid("name_required"));
    }
    let allowances = prepare_allowances(payload)?;
    let ptkp = payload
        .get("ptkpStatus")
        .and_then(Value::as_str)
        .unwrap_or("TK/0");
    if !tax::PTKP_STATUSES.contains(&ptkp) {
        return Err(invalid(format!("invalid_ptkp_status: {ptkp}")));
    }
    let base_salary = amount_of(
        payload.get("baseSalary").and_then(Value::as_str),
        "base_salary",
    )?;
    let fixed_allowance = amount_of(
        payload.get("fixedAllowance").and_then(Value::as_str),
        "fixed_allowance",
    )?;
    let annual_leave = days_of(
        Some(
            payload
                .get("annualLeave")
                .and_then(Value::as_str)
                .unwrap_or("12"),
        ),
        "annual_leave",
        60,
    )?;
    let count: i64 = conn.query_row("SELECT COUNT(*) AS n FROM employees", [], |row| row.get(0))?;
    let id = nanoid::nanoid!();
    let code = format!("EMP-{:04}", count + 1);
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO employees (id, code, name, nik, npwp, ptkp_status, position, join_date, end_date,
           base_salary, fixed_allowance, bpjs_kesehatan, bpjs_ketenagakerjaan, bank_name, bank_account,
           is_active, overtime_eligible, annual_leave, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)",
        params![
            id,
            code,
            name,
            text(payload.get("nik").and_then(Value::as_str)),
            text(payload.get("npwp").and_then(Value::as_str)),
            ptkp,
            text(payload.get("position").and_then(Value::as_str)),
            payload.get("joinDate").and_then(Value::as_i64),
            payload.get("endDate").and_then(Value::as_i64),
            base_salary,
            fixed_allowance,
            if payload.get("bpjsKesehatan").and_then(Value::as_bool) == Some(false) { 0 } else { 1 },
            if payload.get("bpjsKetenagakerjaan").and_then(Value::as_bool) == Some(false) { 0 } else { 1 },
            text(payload.get("bankName").and_then(Value::as_str)),
            text(payload.get("bankAccount").and_then(Value::as_str)),
            if payload.get("overtimeEligible").and_then(Value::as_bool) == Some(false) { 0 } else { 1 },
            annual_leave,
            now,
            now,
        ],
    )?;
    save_allowances(&tx, &id, &allowances)?;
    let created = read_employee(&tx, &id)?;
    let after = employee_json(&tx, &created, now)?;
    audit::write(
        &tx,
        now,
        actor,
        Entry {
            actor: None,
            entity: "employee",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(after.clone()),
        },
    )
    .map_err(|error| Failure::Internal(error.to_string()))?;
    tx.commit()?;
    Ok(after)
}

fn update_employee(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let before_employee = read_employee(conn, id)?;
    let before = employee_json(conn, &before_employee, now)?;
    let name = match payload.get("name").and_then(Value::as_str) {
        Some(name) => name.trim().to_string(),
        None => before_employee.name.clone(),
    };
    if name.is_empty() {
        return Err(invalid("name_required"));
    }
    let allowances = if payload.get("allowances").is_some() {
        Some(prepare_allowances(payload)?)
    } else {
        None
    };
    let pick_text = |key: &str, current: &Option<String>| -> Option<String> {
        match payload.get(key) {
            None => current.clone(),
            Some(_) => text(payload.get(key).and_then(Value::as_str)),
        }
    };
    let nik = pick_text("nik", &before_employee.nik);
    let npwp = pick_text("npwp", &before_employee.npwp);
    let position = pick_text("position", &before_employee.position);
    let bank_name = pick_text("bankName", &before_employee.bank_name);
    let bank_account = pick_text("bankAccount", &before_employee.bank_account);
    let ptkp = match payload.get("ptkpStatus").and_then(Value::as_str) {
        Some(status) => {
            if !tax::PTKP_STATUSES.contains(&status) {
                return Err(invalid(format!("invalid_ptkp_status: {status}")));
            }
            status.to_string()
        }
        None => before_employee.ptkp_status.clone(),
    };
    let join_date = match payload.get("joinDate") {
        None => before_employee.join_date,
        Some(_) => payload.get("joinDate").and_then(Value::as_i64),
    };
    let end_date = match payload.get("endDate") {
        None => before_employee.end_date,
        Some(_) => payload.get("endDate").and_then(Value::as_i64),
    };
    let base_salary = match payload.get("baseSalary").and_then(Value::as_str) {
        Some(value) => amount_of(Some(value), "base_salary")?,
        None => before_employee.base_salary.clone(),
    };
    let fixed_allowance = match payload.get("fixedAllowance").and_then(Value::as_str) {
        Some(value) => amount_of(Some(value), "fixed_allowance")?,
        None => before_employee.fixed_allowance.clone(),
    };
    let bpjs_kesehatan = payload
        .get("bpjsKesehatan")
        .and_then(Value::as_bool)
        .unwrap_or(before_employee.bpjs_kesehatan);
    let bpjs_tk = payload
        .get("bpjsKetenagakerjaan")
        .and_then(Value::as_bool)
        .unwrap_or(before_employee.bpjs_ketenagakerjaan);
    let is_active = payload
        .get("isActive")
        .and_then(Value::as_bool)
        .unwrap_or(before_employee.is_active);
    let overtime_eligible = payload
        .get("overtimeEligible")
        .and_then(Value::as_bool)
        .unwrap_or(before_employee.overtime_eligible);
    let annual_leave = match payload.get("annualLeave").and_then(Value::as_str) {
        Some(value) => days_of(Some(value), "annual_leave", 60)?,
        None => before_employee.annual_leave.clone(),
    };
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "UPDATE employees SET name = ?, nik = ?, npwp = ?, ptkp_status = ?, position = ?,
           join_date = ?, end_date = ?, base_salary = ?, fixed_allowance = ?, bpjs_kesehatan = ?,
           bpjs_ketenagakerjaan = ?, bank_name = ?, bank_account = ?, is_active = ?,
           overtime_eligible = ?, annual_leave = ?, updated_at = ? WHERE id = ?",
        params![
            name,
            nik,
            npwp,
            ptkp,
            position,
            join_date,
            end_date,
            base_salary,
            fixed_allowance,
            if bpjs_kesehatan { 1 } else { 0 },
            if bpjs_tk { 1 } else { 0 },
            bank_name,
            bank_account,
            if is_active { 1 } else { 0 },
            if overtime_eligible { 1 } else { 0 },
            annual_leave,
            now,
            id,
        ],
    )?;
    if let Some(allowances) = allowances {
        save_allowances(&tx, id, &allowances)?;
    }
    let after_employee = read_employee(&tx, id)?;
    let after = employee_json(&tx, &after_employee, now)?;
    audit::write(
        &tx,
        now,
        actor,
        Entry {
            actor: None,
            entity: "employee",
            entity_id: id,
            action: "update",
            before: Some(before),
            after: Some(after.clone()),
        },
    )
    .map_err(|error| Failure::Internal(error.to_string()))?;
    tx.commit()?;
    Ok(after)
}

// ── Loans ───────────────────────────────────────────────────────────────

fn list_loans(conn: &Connection, employee_id: Option<&str>) -> Result<Vec<Value>, Failure> {
    let ids: Vec<String> = match employee_id {
        Some(id) => vec![id.to_string()],
        None => {
            let mut statement = conn.prepare("SELECT DISTINCT employee_id FROM employee_loans")?;
            let rows = statement
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        }
    };
    let mut loans = Vec::new();
    for id in ids {
        loans.extend(loan_balances(conn, &id)?);
    }
    loans.sort_by(|a, b| {
        let left = a.get("date").and_then(Value::as_i64).unwrap_or(0);
        let right = b.get("date").and_then(Value::as_i64).unwrap_or(0);
        right.cmp(&left)
    });
    Ok(loans)
}

fn default_loan_deduction(conn: &Connection, employee_id: &str) -> Result<String, Failure> {
    let mut total = Decimal::ZERO;
    for loan in loan_balances(conn, employee_id)? {
        if loan.get("voided").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let installment = parse_decimal(
            loan.get("installment")
                .and_then(Value::as_str)
                .unwrap_or("0"),
        )
        .unwrap_or_default();
        let outstanding = parse_decimal(
            loan.get("outstanding")
                .and_then(Value::as_str)
                .unwrap_or("0"),
        )
        .unwrap_or_default();
        total += if installment < outstanding {
            installment
        } else {
            outstanding
        };
    }
    Ok(whole_string(total))
}

fn cash_account(conn: &Connection, now: i64, code: &str) -> Result<String, Failure> {
    match bank::cash_account_id_for_code(conn, now, code) {
        Ok(Some(id)) => Ok(id),
        Ok(None) => Err(invalid(format!("invalid_cash_account: {code}"))),
        Err(error) => {
            let message = error.to_string();
            if message.starts_with("account_inactive: ")
                || message.starts_with("account_not_found: ")
            {
                Err(Failure::Account(message))
            } else {
                Err(Failure::Internal(message))
            }
        }
    }
}

fn ledger_line(conn: &Connection, account: String, debit: Decimal, credit: Decimal) -> LineInput {
    LineInput {
        account_id: account,
        debit: jsfmt::to_fixed(&debit, 4),
        credit: jsfmt::to_fixed(&credit, 4),
        currency_code: crate::region::base_currency(conn),
        fx_rate_locked: "1".to_string(),
        original_currency_code: None,
        original_amount: None,
    }
}

fn work_days_per_month(config: &PayrollConfig) -> Decimal {
    // TS: `new Decimal(config.workDaysPerMonth || '21')` - only an empty
    // string falls back, so a stored '0' stays zero.
    if config.work_days_per_month.is_empty() {
        Decimal::from(21)
    } else {
        parse_decimal(&config.work_days_per_month).unwrap_or(Decimal::ZERO)
    }
}

fn create_loan(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let employee_id = payload
        .get("employeeId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    read_employee(conn, employee_id)?;
    let amount_text = amount_of(payload.get("amount").and_then(Value::as_str), "amount")?;
    let amount = parse_decimal(&amount_text).unwrap_or_default();
    if amount <= Decimal::ZERO {
        return Err(invalid("invalid_amount"));
    }
    let installment_text = amount_of(
        payload.get("installment").and_then(Value::as_str),
        "installment",
    )?;
    let installment = parse_decimal(&installment_text).unwrap_or_default();
    if installment <= Decimal::ZERO {
        return Err(invalid("invalid_installment"));
    }
    let cash_code = payload
        .get("cashAccountCode")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let cash_id = cash_account(conn, now, cash_code)?;
    let date = payload
        .get("date")
        .and_then(Value::as_i64)
        .unwrap_or_default();
    let note = payload.get("note").and_then(Value::as_str);
    let note_text = text(note);
    let id = nanoid::nanoid!();
    let advances = accounting::require_system_account(conn, now, ADVANCES_ACCOUNT)?;
    let memo = match &note_text {
        Some(note) => format!("Kasbon {note}"),
        None => "Kasbon".to_string(),
    };
    let journal = JournalInput {
        ts_utc: date,
        memo,
        ref_type: Some("employee_loan".to_string()),
        ref_id: Some(id.clone()),
        posted_by: actor.map(str::to_string),
        lines: vec![
            ledger_line(conn, advances, amount, Decimal::ZERO),
            ledger_line(conn, cash_id, Decimal::ZERO, amount),
        ],
    };
    let notes_text = note_text;
    let stored_installment = if installment < amount {
        installment_text
    } else {
        amount_text.clone()
    };
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO employee_loans (id, employee_id, date, amount, installment, note, cash_account_code, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            id,
            employee_id,
            date,
            amount_text,
            stored_installment,
            notes_text,
            cash_code,
            now,
        ],
    )?;
    accounting::insert_journal_entry_in_tx(&tx, now, actor, &journal)?;
    let mut raw = Map::new();
    raw.insert("employeeId".to_string(), json!(employee_id));
    raw.insert("date".to_string(), json!(date));
    raw.insert(
        "amount".to_string(),
        json!(payload
            .get("amount")
            .and_then(Value::as_str)
            .unwrap_or_default()),
    );
    raw.insert(
        "installment".to_string(),
        json!(payload
            .get("installment")
            .and_then(Value::as_str)
            .unwrap_or_default()),
    );
    if let Some(note) = payload.get("note") {
        raw.insert("note".to_string(), note.clone());
    }
    raw.insert("cashAccountCode".to_string(), json!(cash_code));
    audit::write(
        &tx,
        now,
        actor,
        Entry {
            actor: None,
            entity: "employee_loan",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(Value::Object(raw)),
        },
    )
    .map_err(|error| Failure::Internal(error.to_string()))?;
    tx.commit()?;
    loan_balances(conn, employee_id)?
        .into_iter()
        .find(|loan| loan.get("id").and_then(Value::as_str) == Some(id.as_str()))
        .ok_or_else(|| Failure::Internal("loan_not_found_after_create".to_string()))
}

fn void_loan(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let row: Option<(String, i64, Option<i64>)> = conn
        .query_row(
            "SELECT employee_id, date, voided_at FROM employee_loans WHERE id = ?",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((employee_id, date, voided_at)) = row else {
        return Err(Failure::NotFound(format!("loan_not_found: {id}")));
    };
    if voided_at.is_some() {
        return Ok(json!({ "ok": true }));
    }
    let repaid = loan_balances(conn, &employee_id)?
        .into_iter()
        .find(|loan| loan.get("id").and_then(Value::as_str) == Some(id))
        .and_then(|loan| {
            loan.get("repaid")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| "0".to_string());
    if parse_decimal(&repaid).unwrap_or_default() > Decimal::ZERO {
        return Err(Failure::Conflict("loan_partly_repaid".to_string()));
    }
    let _ = date;
    let tx = conn.unchecked_transaction()?;
    commerce::reverse_system_entries_in_tx(
        &tx,
        now,
        actor,
        "employee_loan",
        id,
        "employee_loan_void",
        "Void kasbon",
    )?;
    tx.execute(
        "UPDATE employee_loans SET voided_at = ? WHERE id = ?",
        params![now, id],
    )?;
    audit::write(
        &tx,
        now,
        actor,
        Entry {
            actor: None,
            entity: "employee_loan",
            entity_id: id,
            action: "update",
            before: None,
            after: Some(json!({ "voided": true })),
        },
    )
    .map_err(|error| Failure::Internal(error.to_string()))?;
    tx.commit()?;
    Ok(json!({ "ok": true }))
}

// ── Runs ────────────────────────────────────────────────────────────────

struct LineInputs {
    salary: String,
    allowance: String,
    allowances: Vec<Value>,
    overtime: String,
    bonus: String,
    thr: String,
    other_deduction: String,
    loan_deduction: String,
    unpaid_days: String,
    leave_days: String,
    ot_workday_hours: String,
    ot_workday_days: String,
    ot_restday_hours: String,
    ot_restday_days: String,
    prorate_days: Option<i64>,
    month_days: Option<i64>,
}

struct LineRow {
    id: String,
    run_id: String,
    employee_id: String,
    employee_code: String,
    employee_name: String,
    ptkp_status: String,
    salary: String,
    allowance: String,
    overtime: String,
    bonus: String,
    thr: String,
    other_deduction: String,
    loan_deduction: String,
    unpaid_days: String,
    leave_days: String,
    ot_workday_hours: String,
    ot_workday_days: String,
    ot_restday_hours: String,
    ot_restday_days: String,
    allowances_json: String,
    prorate_days: Option<i64>,
    month_days: Option<i64>,
    final_period: i64,
    result_json: String,
    overtime_eligible: i64,
    annual_leave: String,
}

const LINE_SELECT: &str = "SELECT l.*, e.code, e.name, e.overtime_eligible, e.annual_leave \
     FROM payroll_lines l JOIN employees e ON e.id = l.employee_id";

fn line_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<LineRow> {
    Ok(LineRow {
        id: row.get("id")?,
        run_id: row.get("run_id")?,
        employee_id: row.get("employee_id")?,
        employee_code: row.get("code")?,
        employee_name: row.get("name")?,
        ptkp_status: row.get("ptkp_status")?,
        salary: row.get("salary")?,
        allowance: row.get("allowance")?,
        overtime: row.get("overtime")?,
        bonus: row.get("bonus")?,
        thr: row.get("thr")?,
        other_deduction: row.get("other_deduction")?,
        loan_deduction: row.get("loan_deduction")?,
        unpaid_days: row.get("unpaid_days")?,
        leave_days: row.get("leave_days")?,
        ot_workday_hours: row.get("ot_workday_hours")?,
        ot_workday_days: row.get("ot_workday_days")?,
        ot_restday_hours: row.get("ot_restday_hours")?,
        ot_restday_days: row.get("ot_restday_days")?,
        allowances_json: row.get("allowances_json")?,
        prorate_days: row.get("prorate_days")?,
        month_days: row.get("month_days")?,
        final_period: row.get("final_period")?,
        result_json: row.get("result_json")?,
        overtime_eligible: row.get("overtime_eligible")?,
        annual_leave: row.get("annual_leave")?,
    })
}

fn inputs_of(row: &LineRow) -> LineInputs {
    LineInputs {
        salary: row.salary.clone(),
        allowance: row.allowance.clone(),
        allowances: serde_json::from_str(&row.allowances_json).unwrap_or_else(|_| Vec::new()),
        overtime: row.overtime.clone(),
        bonus: row.bonus.clone(),
        thr: row.thr.clone(),
        other_deduction: row.other_deduction.clone(),
        loan_deduction: row.loan_deduction.clone(),
        unpaid_days: row.unpaid_days.clone(),
        leave_days: row.leave_days.clone(),
        ot_workday_hours: row.ot_workday_hours.clone(),
        ot_workday_days: row.ot_workday_days.clone(),
        ot_restday_hours: row.ot_restday_hours.clone(),
        ot_restday_days: row.ot_restday_days.clone(),
        prorate_days: row.prorate_days,
        month_days: row.month_days,
    }
}

fn read_run(conn: &Connection, id: &str) -> Result<Value, Failure> {
    struct RunHeader {
        id: String,
        period: String,
        status: String,
        paid_at: Option<i64>,
        cash_account_id: Option<String>,
    }
    let row: Option<RunHeader> = conn
        .query_row(
            "SELECT id, period, status, paid_at, cash_account_id FROM payroll_runs WHERE id = ?",
            [id],
            |row| {
                Ok(RunHeader {
                    id: row.get(0)?,
                    period: row.get(1)?,
                    status: row.get(2)?,
                    paid_at: row.get(3)?,
                    cash_account_id: row.get(4)?,
                })
            },
        )
        .optional()?;
    let Some(RunHeader {
        id,
        period,
        status,
        paid_at,
        cash_account_id,
    }) = row
    else {
        return Err(Failure::NotFound(format!("payroll_run_not_found: {id}")));
    };
    let cash_account_code: Option<String> = match &cash_account_id {
        Some(account_id) => conn
            .query_row(
                "SELECT code FROM chart_of_accounts WHERE id = ?",
                [account_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?,
        None => None,
    };
    Ok(json!({
        "id": id,
        "period": period,
        "status": status,
        "paidAt": paid_at,
        "cashAccountCode": cash_account_code,
    }))
}

fn proration_of(conn: &Connection, employee: &Employee, period: &str) -> Option<(i64, i64)> {
    let (year, month) = parse_period(period)?;
    let days = i64::from(days_in_month(year, month));
    let start = period_start_utc(conn, period);
    let end = period_end_utc(period).ok()? + 86_400;
    let mut first = 1_i64;
    let mut last = days;
    if let Some(join) = employee.join_date {
        if join >= start && join < end {
            first = i64::from(local_day(conn, join));
        }
    }
    if let Some(leave) = employee.end_date {
        if leave >= start && leave < end {
            last = i64::from(local_day(conn, leave));
        }
    }
    let worked = (last - first + 1).max(0);
    if worked >= days {
        None
    } else {
        Some((worked, days))
    }
}

fn full_wage(employee: &Employee) -> Decimal {
    employee
        .allowances
        .iter()
        .filter(|a| a.kind == "fixed")
        .fold(
            parse_decimal(&employee.base_salary).unwrap_or_default()
                + parse_decimal(&employee.fixed_allowance).unwrap_or_default(),
            |sum, a| sum + parse_decimal(&a.amount).unwrap_or_default(),
        )
}

fn pay_for(
    conn: &Connection,
    employee: &Employee,
    period: &str,
    unpaid_days: &str,
    leave_days: &str,
    config: &PayrollConfig,
) -> LineInputs {
    let proration = proration_of(conn, employee, period);
    let ratio = match proration {
        Some((days, month)) => Decimal::from(days) / Decimal::from(month),
        None => Decimal::ONE,
    };
    let work_days = work_days_per_month(config);
    let present = (half_up(work_days * ratio)
        - parse_decimal(unpaid_days).unwrap_or_default()
        - parse_decimal(leave_days).unwrap_or_default())
    .max(Decimal::ZERO);
    let mut fixed = half_up(parse_decimal(&employee.fixed_allowance).unwrap_or_default() * ratio);
    let mut paid = Vec::new();
    for allowance in &employee.allowances {
        let rate = parse_decimal(&allowance.amount).unwrap_or_default();
        let amount = if allowance.kind == "daily" {
            half_up(rate * present)
        } else {
            half_up(rate * ratio)
        };
        if allowance.kind != "daily" {
            fixed += amount;
        }
        paid.push(json!({
            "name": allowance.name,
            "kind": allowance.kind,
            "rate": allowance.amount,
            "amount": whole_string(amount),
        }));
    }
    LineInputs {
        salary: whole_string(half_up(
            parse_decimal(&employee.base_salary).unwrap_or_default() * ratio,
        )),
        allowance: whole_string(fixed),
        allowances: paid,
        overtime: "0".to_string(),
        bonus: "0".to_string(),
        thr: "0".to_string(),
        other_deduction: "0".to_string(),
        loan_deduction: "0".to_string(),
        unpaid_days: "0".to_string(),
        leave_days: "0".to_string(),
        ot_workday_hours: "0".to_string(),
        ot_workday_days: "0".to_string(),
        ot_restday_hours: "0".to_string(),
        ot_restday_days: "0".to_string(),
        prorate_days: proration.map(|(days, _)| days),
        month_days: proration.map(|(_, month)| month),
    }
}

struct Ytd {
    gross: String,
    pph21: String,
    deductible: String,
    months: i64,
}

fn ytd_for(conn: &Connection, employee_id: &str, period: &str) -> Result<Ytd, Failure> {
    let year = period.get(0..4).unwrap_or("0000");
    let mut statement = conn.prepare(
        "SELECT l.result_json FROM payroll_lines l JOIN payroll_runs r ON r.id = l.run_id
         WHERE l.employee_id = ? AND r.status = 'posted' AND r.period LIKE ? AND r.period < ?",
    )?;
    let rows = statement
        .query_map(params![employee_id, format!("{year}-%"), period], |row| {
            row.get::<_, String>(0)
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut gross = Decimal::ZERO;
    let mut pph = Decimal::ZERO;
    let mut deductible = Decimal::ZERO;
    for raw in &rows {
        let Ok(result) = serde_json::from_str::<Value>(raw) else {
            continue;
        };
        let value = |key: &str| -> Decimal {
            result
                .get(key)
                .and_then(Value::as_str)
                .and_then(parse_decimal)
                .unwrap_or_default()
        };
        gross += value("taxableGross");
        pph += value("pph21");
        deductible += value("jhtEmployee") + value("jpEmployee");
    }
    Ok(Ytd {
        gross: whole_string(gross),
        pph21: whole_string(pph),
        deductible: whole_string(deductible),
        months: rows.len() as i64,
    })
}

fn is_final_period(conn: &Connection, employee: &Employee, period: &str) -> bool {
    if period.ends_with("-12") {
        return true;
    }
    let Some(end_date) = employee.end_date else {
        return false;
    };
    end_date >= period_start_utc(conn, period)
        && end_date <= period_end_utc(period).unwrap_or_default() + 86_400
}

struct Computed {
    result: ComputedResult,
    final_period: bool,
}

enum ComputedResult {
    Id(tax::LineResult),
    Generic(generic::GenericResult),
}

impl ComputedResult {
    fn to_json(&self) -> Value {
        match self {
            ComputedResult::Id(result) => result.to_json(),
            ComputedResult::Generic(result) => result.to_json(),
        }
    }
}

fn compute(
    conn: &Connection,
    employee: &Employee,
    period: &str,
    inputs: &LineInputs,
    config: &PayrollConfig,
) -> Result<Computed, Failure> {
    if is_generic(conn) {
        let scheme = read_scheme(conn);
        let wage = full_wage(employee);
        let decimals = payroll_decimals(conn);
        let work_days = parse_decimal(&scheme.work_days_per_month)
            .filter(|d| *d > Decimal::ZERO)
            .unwrap_or_else(|| Decimal::from(21));
        let unpaid = wage / work_days * parse_decimal(&inputs.unpaid_days).unwrap_or_default();
        let daily = inputs
            .allowances
            .iter()
            .filter(|a| a.get("kind").and_then(Value::as_str) == Some("daily"))
            .fold(Decimal::ZERO, |sum, a| {
                sum + a
                    .get("amount")
                    .and_then(Value::as_str)
                    .and_then(parse_decimal)
                    .unwrap_or_default()
            });
        let result = generic::compute(
            &generic::GenericInput {
                salary: inputs.salary.clone(),
                allowance: inputs.allowance.clone(),
                daily_allowance: jsfmt::to_fixed(&daily, decimals),
                unpaid_deduction: jsfmt::to_fixed(
                    &unpaid
                        .round_dp_with_strategy(decimals, RoundingStrategy::MidpointAwayFromZero),
                    decimals,
                ),
                overtime: inputs.overtime.clone(),
                bonus: inputs.bonus.clone(),
                other_deduction: inputs.other_deduction.clone(),
                loan_deduction: inputs.loan_deduction.clone(),
                overtime_eligible: employee.overtime_eligible,
                ot_workday_hours: inputs.ot_workday_hours.clone(),
                ot_restday_hours: inputs.ot_restday_hours.clone(),
            },
            &scheme,
            decimals,
        );
        return Ok(Computed {
            result: ComputedResult::Generic(result),
            final_period: false,
        });
    }
    let ytd = ytd_for(conn, &employee.id, period)?;
    let final_period = is_final_period(conn, employee, period);
    let wage = full_wage(employee);
    let work_days = work_days_per_month(config);
    let unpaid_deduction = if work_days > Decimal::ZERO {
        half_up(wage / work_days * parse_decimal(&inputs.unpaid_days).unwrap_or_default())
    } else {
        Decimal::ZERO
    };
    let overtime = if employee.overtime_eligible {
        tax::overtime_pay(&OvertimeInput {
            wage,
            divisor: &config.overtime_divisor,
            workday_hours: &inputs.ot_workday_hours,
            workday_days: &inputs.ot_workday_days,
            restday_hours: &inputs.ot_restday_hours,
            restday_days: &inputs.ot_restday_days,
        })
    } else {
        Decimal::ZERO
    };
    let daily = inputs
        .allowances
        .iter()
        .filter(|a| a.get("kind").and_then(Value::as_str) == Some("daily"))
        .fold(Decimal::ZERO, |sum, a| {
            sum + a
                .get("amount")
                .and_then(Value::as_str)
                .and_then(parse_decimal)
                .unwrap_or_default()
        });
    let result = tax::compute_line(
        &TaxLineInput {
            ptkp: employee.ptkp_status.clone(),
            salary: inputs.salary.clone(),
            allowance: inputs.allowance.clone(),
            overtime: inputs.overtime.clone(),
            overtime_pay: whole_string(overtime),
            daily_allowance: whole_string(daily),
            bonus: inputs.bonus.clone(),
            thr: inputs.thr.clone(),
            unpaid_deduction: whole_string(unpaid_deduction),
            other_deduction: inputs.other_deduction.clone(),
            loan_deduction: inputs.loan_deduction.clone(),
            bpjs_kesehatan: employee.bpjs_kesehatan,
            bpjs_ketenagakerjaan: employee.bpjs_ketenagakerjaan,
            final_period,
            months_worked: ytd.months + 1,
            ytd_gross: ytd.gross,
            ytd_pph21: ytd.pph21,
            ytd_deductible: ytd.deductible,
        },
        config,
    );
    Ok(Computed {
        result: ComputedResult::Id(result),
        final_period,
    })
}

struct LineTarget<'a> {
    line_id: &'a str,
    run_id: &'a str,
    insert: bool,
}

fn write_line(
    conn: &Connection,
    target: LineTarget<'_>,
    employee: &Employee,
    period: &str,
    inputs: &LineInputs,
    config: &PayrollConfig,
) -> Result<(), Failure> {
    let computed = compute(conn, employee, period, inputs, config)?;
    if target.insert {
        conn.execute(
            "INSERT INTO payroll_lines (ptkp_status, salary, allowance, overtime, bonus, thr,
               other_deduction, loan_deduction, unpaid_days, leave_days, ot_workday_hours,
               ot_workday_days, ot_restday_hours, ot_restday_days, allowances_json, prorate_days,
               month_days, final_period, result_json, id, run_id, employee_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                employee.ptkp_status,
                inputs.salary,
                inputs.allowance,
                inputs.overtime,
                inputs.bonus,
                inputs.thr,
                inputs.other_deduction,
                inputs.loan_deduction,
                inputs.unpaid_days,
                inputs.leave_days,
                inputs.ot_workday_hours,
                inputs.ot_workday_days,
                inputs.ot_restday_hours,
                inputs.ot_restday_days,
                Value::Array(inputs.allowances.clone()).to_string(),
                inputs.prorate_days,
                inputs.month_days,
                if computed.final_period { 1 } else { 0 },
                computed.result.to_json().to_string(),
                target.line_id,
                target.run_id,
                employee.id,
            ],
        )?;
    } else {
        conn.execute(
            "UPDATE payroll_lines SET ptkp_status = ?, salary = ?, allowance = ?, overtime = ?,
               bonus = ?, thr = ?, other_deduction = ?, loan_deduction = ?, unpaid_days = ?,
               leave_days = ?, ot_workday_hours = ?, ot_workday_days = ?, ot_restday_hours = ?,
               ot_restday_days = ?, allowances_json = ?, prorate_days = ?, month_days = ?,
               final_period = ?, result_json = ? WHERE id = ?",
            params![
                employee.ptkp_status,
                inputs.salary,
                inputs.allowance,
                inputs.overtime,
                inputs.bonus,
                inputs.thr,
                inputs.other_deduction,
                inputs.loan_deduction,
                inputs.unpaid_days,
                inputs.leave_days,
                inputs.ot_workday_hours,
                inputs.ot_workday_days,
                inputs.ot_restday_hours,
                inputs.ot_restday_days,
                Value::Array(inputs.allowances.clone()).to_string(),
                inputs.prorate_days,
                inputs.month_days,
                if computed.final_period { 1 } else { 0 },
                computed.result.to_json().to_string(),
                target.line_id,
            ],
        )?;
    }
    Ok(())
}

fn line_json(conn: &Connection, row: &LineRow) -> Result<Value, Failure> {
    let result: Value = serde_json::from_str(&row.result_json).unwrap_or_else(|_| json!({}));
    let get = |key: &str| -> Value {
        result
            .get(key)
            .cloned()
            .unwrap_or_else(|| Value::String("0".to_string()))
    };
    let run_period: String = conn.query_row(
        "SELECT period FROM payroll_runs WHERE id = ?",
        [&row.run_id],
        |r| r.get(0),
    )?;
    let year = run_period.get(0..4).unwrap_or("0000");
    let taken: f64 = conn // REAL: src/main/payroll/service.ts:897
        .query_row(
            "SELECT COALESCE(SUM(CAST(l.leave_days AS REAL)), 0) AS n FROM payroll_lines l
         JOIN payroll_runs x ON x.id = l.run_id
         WHERE l.employee_id = ? AND x.status = 'posted' AND x.period LIKE ? AND x.period < ?",
            params![row.employee_id, format!("{year}-%"), run_period],
            |r| r.get(0),
        )?;
    let annual_leave = parse_decimal(&row.annual_leave).unwrap_or_default();
    let balance = annual_leave - Decimal::from_f64_retain(taken).unwrap_or_default();
    let mut out = Map::new();
    let generic = result.get("items").is_some();
    for key in [
        "earnings",
        "overtimePay",
        "dailyAllowance",
        "unpaidDeduction",
        "kesEmployer",
        "kesEmployee",
        "jhtEmployer",
        "jhtEmployee",
        "jpEmployer",
        "jpEmployee",
        "jkk",
        "jkm",
        "taxableGross",
        "terCategory",
    ] {
        if generic && key == "terCategory" {
            out.insert(key.to_string(), json!(tax::ter_category(&row.ptkp_status)));
            continue;
        }
        out.insert(key.to_string(), get(key));
    }
    out.insert(
        "terRate".to_string(),
        if generic {
            Value::Null
        } else {
            result.get("terRate").cloned().unwrap_or(Value::Null)
        },
    );
    for key in ["pph21", "netPay", "employerBpjs"] {
        out.insert(key.to_string(), get(key));
    }
    let allowances =
        serde_json::from_str::<Value>(&row.allowances_json).unwrap_or_else(|_| json!([]));
    let fields: [(&str, Value); 20] = [
        ("salary", json!(row.salary)),
        ("allowance", json!(row.allowance)),
        ("allowances", allowances),
        ("overtime", json!(row.overtime)),
        ("bonus", json!(row.bonus)),
        ("thr", json!(row.thr)),
        ("otherDeduction", json!(row.other_deduction)),
        ("loanDeduction", json!(row.loan_deduction)),
        ("unpaidDays", json!(row.unpaid_days)),
        ("leaveDays", json!(row.leave_days)),
        ("otWorkdayHours", json!(row.ot_workday_hours)),
        ("otWorkdayDays", json!(row.ot_workday_days)),
        ("otRestdayHours", json!(row.ot_restday_hours)),
        ("otRestdayDays", json!(row.ot_restday_days)),
        ("prorateDays", json!(row.prorate_days)),
        ("monthDays", json!(row.month_days)),
        ("id", json!(row.id)),
        ("employeeId", json!(row.employee_id)),
        ("employeeCode", json!(row.employee_code)),
        ("employeeName", json!(row.employee_name)),
    ];
    for (key, value) in fields {
        out.insert(key.to_string(), value);
    }
    out.insert("ptkpStatus".to_string(), json!(row.ptkp_status));
    out.insert(
        "overtimeEligible".to_string(),
        json!(row.overtime_eligible == 1),
    );
    out.insert(
        "leaveBalance".to_string(),
        json!(jsfmt::to_fixed(&balance, 1)),
    );
    out.insert("finalPeriod".to_string(), json!(row.final_period == 1));
    if generic {
        out.insert(
            "items".to_string(),
            result.get("items").cloned().unwrap_or_else(|| json!([])),
        );
    }
    Ok(Value::Object(out))
}

fn get_run(conn: &Connection, id: &str) -> Result<Value, Failure> {
    let mut run = read_run(conn, id)?;
    let mut statement = conn.prepare(&format!(
        "{LINE_SELECT} WHERE l.run_id = ? ORDER BY e.code ASC"
    ))?;
    let rows = statement
        .query_map([id], line_row)?
        .collect::<Result<Vec<_>, _>>()?;
    let mut lines = Vec::new();
    for row in &rows {
        lines.push(line_json(conn, row)?);
    }
    let mut sums: HashMap<&str, Decimal> = HashMap::new();
    let generic = is_generic(conn);
    let decimals = payroll_decimals(conn);
    for (index, line) in lines.iter().enumerate() {
        let field = |key: &str| -> Decimal {
            line.get(key)
                .and_then(Value::as_str)
                .and_then(parse_decimal)
                .unwrap_or_default()
        };
        *sums.entry("earnings").or_default() += field("earnings");
        *sums.entry("pph21").or_default() += field("pph21");
        let employee_deductions = if generic {
            rows.get(index)
                .and_then(|row| serde_json::from_str::<Value>(&row.result_json).ok())
                .and_then(|result| {
                    result
                        .get("employeeDeductions")
                        .and_then(Value::as_str)
                        .and_then(parse_decimal)
                })
                .unwrap_or_default()
        } else {
            field("kesEmployee") + field("jhtEmployee") + field("jpEmployee")
        };
        *sums.entry("employeeBpjs").or_default() += employee_deductions;
        *sums.entry("employerBpjs").or_default() += field("employerBpjs");
        *sums.entry("otherDeduction").or_default() += field("otherDeduction");
        *sums.entry("loanDeduction").or_default() += field("loanDeduction");
        *sums.entry("netPay").or_default() += field("netPay");
    }
    let total = |key: &str| {
        let value = *sums.get(key).unwrap_or(&Decimal::ZERO);
        if generic {
            jsfmt::to_fixed(&value, decimals)
        } else {
            whole_string(value)
        }
    };
    run["totals"] = json!({
        "earnings": total("earnings"),
        "pph21": total("pph21"),
        "employeeBpjs": total("employeeBpjs"),
        "employerBpjs": total("employerBpjs"),
        "otherDeduction": total("otherDeduction"),
        "loanDeduction": total("loanDeduction"),
        "netPay": total("netPay"),
    });
    run["lines"] = Value::Array(lines);
    Ok(run)
}

fn list_runs(conn: &Connection) -> Result<Vec<Value>, Failure> {
    let mut statement =
        conn.prepare("SELECT id FROM payroll_runs ORDER BY period DESC, created_at DESC")?;
    let ids = statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut out = Vec::new();
    for id in ids {
        let run = get_run(conn, &id)?;
        let Some(object) = run.as_object() else {
            continue;
        };
        let employees = object
            .get("lines")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        out.push(json!({
            "id": object.get("id"),
            "period": object.get("period"),
            "status": object.get("status"),
            "paidAt": object.get("paidAt"),
            "cashAccountCode": object.get("cashAccountCode"),
            "totals": object.get("totals"),
            "employees": employees,
        }));
    }
    Ok(out)
}

fn create_run(conn: &Connection, now: i64, payload: &Value) -> Result<Value, Failure> {
    let period = payload
        .get("period")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if parse_period(period).is_none() {
        return Err(invalid(format!("invalid_period: {period}")));
    }
    let clash = conn
        .query_row(
            "SELECT 1 FROM payroll_runs WHERE period = ? AND status <> 'void'",
            [period],
            |_| Ok(()),
        )
        .optional()?;
    if clash.is_some() {
        return Err(Failure::Conflict("period_already_has_run".to_string()));
    }
    let start = period_start_utc(conn, period);
    let end = period_end_utc(period)? + 86_400;
    let mut statement = conn.prepare(&format!(
        "SELECT {EMPLOYEE_COLUMNS} FROM employees ORDER BY code ASC"
    ))?;
    let mut staff = statement
        .query_map([], |row| employee_from_row(conn, row))?
        .collect::<Result<Vec<_>, _>>()?;
    for employee in &mut staff {
        employee.allowances = allowances_of(conn, &employee.id)?;
    }
    staff.retain(|employee| {
        employee.is_active
            && employee.join_date.is_none_or(|join| join < end)
            && employee.end_date.is_none_or(|leave| leave >= start)
    });
    if staff.is_empty() {
        return Err(invalid("no_active_employees"));
    }
    let config = run_config(conn)?;
    let id = nanoid::nanoid!();
    let deduct_leave = hr::deducts_unpaid_leave(conn)?;
    let mut leave_requests = Vec::new();
    let mut prepared = Vec::new();
    for employee in &staff {
        let mut unpaid_days = "0".to_string();
        if deduct_leave {
            let (days, requests) = leave::unpaid_leave_due(conn, &employee.id, period)?;
            unpaid_days = days_of(Some(&days.to_string()), "unpaid_days", 31)?;
            leave_requests.extend(requests);
        }
        let mut inputs = pay_for(conn, employee, period, &unpaid_days, "0", &config);
        inputs.unpaid_days = unpaid_days;
        inputs.loan_deduction = default_loan_deduction(conn, &employee.id)?;
        prepared.push((employee.clone(), inputs));
    }
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO payroll_runs (id, period, status, created_at, updated_at) VALUES (?, ?, 'draft', ?, ?)",
        params![id, period, now, now],
    )?;
    for request in &leave_requests {
        tx.execute(
            "UPDATE leave_requests SET payroll_run_id = ? WHERE id = ?",
            params![id, request],
        )?;
    }
    for (employee, inputs) in &prepared {
        write_line(
            &tx,
            LineTarget {
                line_id: &nanoid::nanoid!(),
                run_id: &id,
                insert: true,
            },
            employee,
            period,
            inputs,
            &config,
        )?;
    }
    tx.commit()?;
    get_run(conn, &id)
}

fn update_line(conn: &Connection, now: i64, payload: &Value) -> Result<Value, Failure> {
    let line_id = payload
        .get("lineId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let row = conn
        .query_row(
            &format!("{LINE_SELECT} WHERE l.id = ?"),
            [line_id],
            line_row,
        )
        .optional()?
        .ok_or_else(|| Failure::NotFound(format!("payroll_line_not_found: {line_id}")))?;
    let run = read_run(conn, &row.run_id)?;
    if run.get("status").and_then(Value::as_str) != Some("draft") {
        return Err(Failure::Conflict("run_not_draft".to_string()));
    }
    let period = run
        .get("period")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let employee = read_employee(conn, &row.employee_id)?;
    let current = inputs_of(&row);
    let money = |key: &str, field: &str, previous: &str| -> Result<String, Failure> {
        match payload.get(key).and_then(Value::as_str) {
            Some(value) => amount_of(Some(value), field),
            None => Ok(previous.to_string()),
        }
    };
    let day = |key: &str, field: &str, previous: &str, max: u32| -> Result<String, Failure> {
        match payload.get(key).and_then(Value::as_str) {
            Some(value) => days_of(Some(value), field, max),
            None => Ok(previous.to_string()),
        }
    };
    let config = run_config(conn)?;
    let unpaid = day("unpaidDays", "unpaid_days", &current.unpaid_days, 31)?;
    let leave = day("leaveDays", "leave_days", &current.leave_days, 31)?;
    let paid = pay_for(conn, &employee, &period, &unpaid, &leave, &config);
    let next = LineInputs {
        salary: paid.salary,
        allowance: paid.allowance,
        allowances: paid.allowances,
        prorate_days: paid.prorate_days,
        month_days: paid.month_days,
        overtime: money("overtime", "overtime", &current.overtime)?,
        bonus: money("bonus", "bonus", &current.bonus)?,
        thr: money("thr", "thr", &current.thr)?,
        other_deduction: money(
            "otherDeduction",
            "other_deduction",
            &current.other_deduction,
        )?,
        loan_deduction: money("loanDeduction", "loan_deduction", &current.loan_deduction)?,
        unpaid_days: unpaid,
        leave_days: leave,
        ot_workday_hours: day(
            "otWorkdayHours",
            "ot_workday_hours",
            &current.ot_workday_hours,
            200,
        )?,
        ot_workday_days: day(
            "otWorkdayDays",
            "ot_workday_days",
            &current.ot_workday_days,
            31,
        )?,
        ot_restday_hours: day(
            "otRestdayHours",
            "ot_restday_hours",
            &current.ot_restday_hours,
            200,
        )?,
        ot_restday_days: day(
            "otRestdayDays",
            "ot_restday_days",
            &current.ot_restday_days,
            31,
        )?,
    };
    let _ = now;
    write_line(
        conn,
        LineTarget {
            line_id: &row.id,
            run_id: &row.run_id,
            insert: false,
        },
        &employee,
        &period,
        &next,
        &config,
    )?;
    get_run(conn, &row.run_id)
}

fn calculate_thr(conn: &Connection, payload: &Value) -> Result<Value, Failure> {
    if is_generic(conn) {
        return Err(Failure::Thr(
            "THR applies only to companies in Indonesia".to_string(),
        ));
    }
    let run_id = payload
        .get("runId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let run = read_run(conn, run_id)?;
    if run.get("status").and_then(Value::as_str) != Some("draft") {
        return Err(Failure::Conflict("run_not_draft".to_string()));
    }
    let period = run
        .get("period")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let end = period_end_utc(&period)?;
    let mut statement = conn.prepare(&format!("{LINE_SELECT} WHERE l.run_id = ?"))?;
    let rows = statement
        .query_map([run_id], line_row)?
        .collect::<Result<Vec<_>, _>>()?;
    let config = get_config(conn)?;
    let tx = conn.unchecked_transaction()?;
    for row in &rows {
        let employee = read_employee(&tx, &row.employee_id)?;
        let months: i64 = match employee.join_date {
            Some(join) => {
                let (ay, am, ad) = local_ymd(conn, join);
                let (by, bm, bd) = local_ymd(conn, end);
                (i64::from(by) - i64::from(ay)) * 12 + (i64::from(bm) - i64::from(am))
                    - if bd < ad { 1 } else { 0 }
            }
            None => 12,
        };
        let thr = if months < 1 {
            Decimal::ZERO
        } else {
            let months = months.min(12);
            half_up(full_wage(&employee) * Decimal::from(months) / Decimal::from(12))
        };
        let mut next = inputs_of(row);
        next.thr = whole_string(thr);
        write_line(
            &tx,
            LineTarget {
                line_id: &row.id,
                run_id,
                insert: false,
            },
            &employee,
            &period,
            &next,
            &config,
        )?;
    }
    tx.commit()?;
    get_run(conn, run_id)
}

fn delete_run(conn: &Connection, payload: &Value) -> Result<Value, Failure> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let run = read_run(conn, id)?;
    if run.get("status").and_then(Value::as_str) != Some("draft") {
        return Err(Failure::Conflict("run_not_draft".to_string()));
    }
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "UPDATE leave_requests SET payroll_run_id = NULL WHERE payroll_run_id = ?",
        [id],
    )?;
    tx.execute("DELETE FROM payroll_lines WHERE run_id = ?", [id])?;
    tx.execute("DELETE FROM payroll_runs WHERE id = ?", [id])?;
    tx.commit()?;
    Ok(json!({ "ok": true }))
}

fn post_run(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let run_id = payload
        .get("runId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let run = get_run(conn, run_id)?;
    if run.get("status").and_then(Value::as_str) != Some("draft") {
        return Err(Failure::Conflict("run_not_draft".to_string()));
    }
    let cash_code = payload
        .get("cashAccountCode")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let cash_id = cash_account(conn, now, cash_code)?;
    let totals = run.get("totals").cloned().unwrap_or_else(|| json!({}));
    let total = |key: &str| -> Decimal {
        totals
            .get(key)
            .and_then(Value::as_str)
            .and_then(parse_decimal)
            .unwrap_or_default()
    };
    let pph = total("pph21");
    let bpjs = total("employeeBpjs") + total("employerBpjs");
    let zero = Decimal::ZERO;
    let salary_account = accounting::require_system_account(conn, now, SALARY_ACCOUNT)?;
    let employer_account = accounting::require_system_account(conn, now, EMPLOYER_BPJS_ACCOUNT)?;
    let pph_account = accounting::require_system_account(conn, now, PPH21_ACCOUNT)?;
    let bpjs_account = accounting::require_system_account(conn, now, BPJS_ACCOUNT)?;
    let advances_account = accounting::require_system_account(conn, now, ADVANCES_ACCOUNT)?;
    let mut lines = vec![
        ledger_line(conn, salary_account, total("earnings"), zero),
        ledger_line(conn, employer_account, total("employerBpjs"), zero),
        ledger_line(conn, cash_id.clone(), zero, total("netPay")),
        if pph >= zero {
            ledger_line(conn, pph_account, zero, pph)
        } else {
            ledger_line(conn, pph_account, -pph, zero)
        },
        ledger_line(conn, bpjs_account, zero, bpjs),
        ledger_line(
            conn,
            advances_account,
            zero,
            total("otherDeduction") + total("loanDeduction"),
        ),
    ];
    lines.retain(|line| line.debit != "0.0000" || line.credit != "0.0000");
    let period = run
        .get("period")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let ts = period_end_utc(&period)?;
    let journal = JournalInput {
        ts_utc: ts,
        memo: format!("Payroll {period}"),
        ref_type: Some("payroll_run".to_string()),
        ref_id: Some(run_id.to_string()),
        posted_by: actor.map(str::to_string),
        lines,
    };
    let tx = conn.unchecked_transaction()?;
    accounting::insert_journal_entry_in_tx(&tx, now, actor, &journal)?;
    tx.execute(
        "UPDATE payroll_runs SET status = 'posted', paid_at = ?, cash_account_id = ?, updated_at = ?
         WHERE id = ? AND status = 'draft'",
        params![ts, cash_id, now, run_id],
    )?;
    let after = get_run(&tx, run_id)?;
    let mut header = after.clone();
    if let Some(object) = header.as_object_mut() {
        object.remove("lines");
    }
    audit::write(
        &tx,
        now,
        actor,
        Entry {
            actor: None,
            entity: "payroll_run",
            entity_id: run_id,
            action: "update",
            before: None,
            after: Some(header),
        },
    )
    .map_err(|error| Failure::Internal(error.to_string()))?;
    tx.commit()?;
    Ok(after)
}

fn void_run(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let run = read_run(conn, id)?;
    if run.get("status").and_then(Value::as_str) != Some("posted") {
        return Err(Failure::Conflict("run_not_posted".to_string()));
    }
    let period = run
        .get("period")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let later = conn
        .query_row(
            "SELECT 1 FROM payroll_runs WHERE status = 'posted' AND period > ?
             AND substr(period, 1, 4) = substr(?, 1, 4)",
            params![period, period],
            |_| Ok(()),
        )
        .optional()?;
    if later.is_some() {
        return Err(Failure::Conflict("later_run_posted".to_string()));
    }
    let tx = conn.unchecked_transaction()?;
    commerce::reverse_system_entries_in_tx(
        &tx,
        now,
        actor,
        "payroll_run",
        id,
        "payroll_run_void",
        &format!("Void payroll {period}"),
    )?;
    tx.execute(
        "UPDATE payroll_runs SET status = 'void', updated_at = ? WHERE id = ?",
        params![now, id],
    )?;
    tx.execute(
        "UPDATE leave_requests SET payroll_run_id = NULL WHERE payroll_run_id = ?",
        [id],
    )?;
    tx.commit()?;
    get_run(conn, id)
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
        "payroll:getScheme" => Ok(get_scheme(conn)),
        "payroll:setScheme" => set_scheme(conn, now, ctx_actor, payload),
        "payroll:listEmployees" => {
            list_employees(conn, now).map(|employees| json!({ "ok": true, "employees": employees }))
        }
        "payroll:createEmployee" => create_employee(conn, now, ctx_actor, payload)
            .map(|employee| json!({ "ok": true, "employee": employee })),
        "payroll:updateEmployee" => update_employee(conn, now, ctx_actor, payload)
            .map(|employee| json!({ "ok": true, "employee": employee })),
        "payroll:listRuns" => list_runs(conn).map(|runs| json!({ "ok": true, "runs": runs })),
        "payroll:getRun" => get_run(
            conn,
            payload
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )
        .map(|run| json!({ "ok": true, "run": run })),
        "payroll:createRun" => {
            create_run(conn, now, payload).map(|run| json!({ "ok": true, "run": run }))
        }
        "payroll:updateLine" => {
            update_line(conn, now, payload).map(|run| json!({ "ok": true, "run": run }))
        }
        "payroll:deleteRun" => delete_run(conn, payload),
        "payroll:postRun" => {
            post_run(conn, now, ctx_actor, payload).map(|run| json!({ "ok": true, "run": run }))
        }
        "payroll:voidRun" => {
            void_run(conn, now, ctx_actor, payload).map(|run| json!({ "ok": true, "run": run }))
        }
        "payroll:calculateThr" => {
            calculate_thr(conn, payload).map(|run| json!({ "ok": true, "run": run }))
        }
        "payroll:listLoans" => list_loans(conn, payload.get("employeeId").and_then(Value::as_str))
            .map(|loans| json!({ "ok": true, "loans": loans })),
        "payroll:createLoan" => create_loan(conn, now, ctx_actor, payload)
            .map(|loan| json!({ "ok": true, "loan": loan })),
        "payroll:voidLoan" => void_loan(conn, now, ctx_actor, payload),
        "payroll:getConfig" => {
            get_config(conn).map(|config| json!({ "ok": true, "config": config.to_json() }))
        }
        "payroll:setConfig" => set_config(conn, now, ctx_actor, payload)
            .map(|config| json!({ "ok": true, "config": config })),
        _ => return guard::internal_error("not wired"),
    };
    match result {
        Ok(value) => value,
        Err(failure) => envelope(failure),
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use crate::accounting::{insert_journal_entry_in_tx, JournalInput, LedgerError, LineInput};
    use crate::dispatch::{ArgonParams, Core, CoreConfig};

    const NOW: i64 = 1_800_000_000;

    fn open_core() -> Core {
        let migrations = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle");
        Core::open(CoreConfig {
            db_path: ":memory:".to_string(),
            migrations_dir: migrations,
            pepper: "test-pepper".to_string(),
            argon: ArgonParams {
                memory_cost: 1024,
                time_cost: 2,
                parallelism: 1,
            },
            app_version: "0.1.0".to_string(),
            system_language: "en-US".to_string(),
            backups_dir: None,
            suppress_welcome: false,
        })
        .expect("open core")
    }

    fn line(account_id: &str, debit: &str, credit: &str) -> LineInput {
        LineInput {
            account_id: account_id.to_string(),
            debit: debit.to_string(),
            credit: credit.to_string(),
            currency_code: "IDR".to_string(),
            fx_rate_locked: "1".to_string(),
            original_currency_code: None,
            original_amount: None,
        }
    }

    #[test]
    fn a_failed_payroll_journal_rolls_back_the_run_row() {
        let core = open_core();
        core.conn
            .execute(
                "INSERT INTO chart_of_accounts (id, code, name, type, is_active) \
                 VALUES (?, ?, ?, ?, ?)",
                rusqlite::params!["acc-live", "9100", "Live", "asset", 1],
            )
            .expect("insert live account");
        core.conn
            .execute(
                "INSERT INTO chart_of_accounts (id, code, name, type, is_active) \
                 VALUES (?, ?, ?, ?, ?)",
                rusqlite::params!["acc-off", "9101", "Off", "asset", 0],
            )
            .expect("insert inactive account");

        let tx = core.conn.unchecked_transaction().expect("begin");
        tx.execute(
            "INSERT INTO payroll_runs (id, period, status, created_at, updated_at)
             VALUES (?, ?, 'draft', ?, ?)",
            rusqlite::params!["run-1", "2026-01", NOW, NOW],
        )
        .expect("insert run inside transaction");
        let input = JournalInput {
            ts_utc: NOW,
            memo: "rollback probe".to_string(),
            ref_type: Some("payroll_run".to_string()),
            ref_id: Some("run-1".to_string()),
            posted_by: None,
            lines: vec![
                line("acc-live", "1000.0000", "0"),
                line("acc-off", "0", "1000.0000"),
            ],
        };
        let result = insert_journal_entry_in_tx(&tx, NOW, None, &input);
        assert!(matches!(result, Err(LedgerError::Inactive(ref id)) if id.as_str() == "acc-off"));
        drop(tx);

        let remaining: i64 = core
            .conn
            .query_row(
                "SELECT COUNT(*) FROM payroll_runs WHERE id = 'run-1'",
                [],
                |row| row.get(0),
            )
            .expect("count runs");
        assert_eq!(remaining, 0);
    }
}
