//! `hr:*` and `attendance:*` channels: user-employee links, the HR setting,
//! clock in / out, corrections, punch import and the monthly report. The
//! caller helpers here also serve `leave.rs` and `expenses.rs`.
//!
//! Mirrors `src/main/hr/*.ts`. Work dates use the region time zone.

use std::collections::HashMap;
use std::sync::OnceLock;

use chrono::{DateTime, LocalResult, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Utc};
use chrono_tz::Tz;
use regex::Regex;
use rusqlite::{named_params, params, Connection, OptionalExtension, Row};
use rust_decimal::Decimal;
use serde_json::{json, Value};

use crate::accounting::LedgerError;
use crate::audit::{self, Entry};
use crate::company_db::Members;
use crate::dispatch::Core;
use crate::error::CoreError;
use crate::validate::json_integer;
use crate::{guard, jsfmt, region, settings};

const DAY: i64 = 86_400;
const MAX_SKIPPED_SHOWN: usize = 200;

// ── Refusals ────────────────────────────────────────────────────────────

#[derive(Debug)]
pub(crate) enum HrError {
    Refused(&'static str, String),
    Internal(String),
}

pub(crate) type HrResult<T> = Result<T, HrError>;

impl HrError {
    pub(crate) fn envelope(&self) -> Value {
        match self {
            HrError::Refused(code, message) => {
                json!({ "ok": false, "code": code, "message": message })
            }
            HrError::Internal(message) => guard::internal_error(message),
        }
    }
}

impl From<rusqlite::Error> for HrError {
    fn from(error: rusqlite::Error) -> Self {
        HrError::Internal(error.to_string())
    }
}

impl From<CoreError> for HrError {
    fn from(error: CoreError) -> Self {
        HrError::Internal(error.to_string())
    }
}

/// Ledger refusals keep the codes `toModuleError` gives them.
impl From<LedgerError> for HrError {
    fn from(error: LedgerError) -> Self {
        let message = error.to_string();
        match error {
            LedgerError::PeriodClosed { .. } => HrError::Refused("PERIOD_CLOSED", message),
            LedgerError::Inactive(_) | LedgerError::NotFound(_) => {
                HrError::Refused("ACCOUNT_INVALID", message)
            }
            _ => HrError::Internal(message),
        }
    }
}

pub(crate) fn refuse<T>(code: &'static str, message: impl Into<String>) -> HrResult<T> {
    Err(HrError::Refused(code, message.into()))
}

pub(crate) fn str_of<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload.get(key).and_then(Value::as_str)
}

pub(crate) fn required<'a>(payload: &'a Value, key: &str) -> &'a str {
    str_of(payload, key).unwrap_or_default()
}

/// Trimmed text; absent, null or empty is `None`.
pub(crate) fn clean(text: Option<&str>) -> Option<String> {
    let text = jsfmt::js_trim(text.unwrap_or_default());
    (!text.is_empty()).then(|| text.to_string())
}

fn note_of(payload: &Value) -> Option<String> {
    clean(str_of(payload, "note"))
}

// ── The caller (design D4) ──────────────────────────────────────────────

pub(crate) struct Employee {
    pub id: String,
    pub code: String,
    pub name: String,
    pub position: Option<String>,
}

/// Admin role, or no actor at all (direct calls).
pub(crate) fn is_admin(conn: &Connection, actor: Option<&str>) -> rusqlite::Result<bool> {
    let Some(actor) = actor else {
        return Ok(true);
    };
    let role: Option<String> = conn
        .query_row("SELECT role FROM users WHERE id = ?", [actor], |row| {
            row.get(0)
        })
        .optional()?;
    Ok(role.as_deref() == Some("admin"))
}

/// The caller's linked employee, when that employee is active.
pub(crate) fn my_employee(conn: &Connection, actor: Option<&str>) -> HrResult<Option<Employee>> {
    Ok(conn
        .query_row(
            "SELECT e.id, e.code, e.name, e.position \
             FROM hr_employee_users hu JOIN employees e ON e.id = hu.employee_id \
             WHERE hu.user_id = ? AND e.is_active = 1",
            [actor],
            |row| {
                Ok(Employee {
                    id: row.get(0)?,
                    code: row.get(1)?,
                    name: row.get(2)?,
                    position: row.get(3)?,
                })
            },
        )
        .optional()?)
}

fn require_my_employee(conn: &Connection, actor: Option<&str>) -> HrResult<Employee> {
    match my_employee(conn, actor)? {
        Some(employee) => Ok(employee),
        None => refuse("HR_NO_EMPLOYEE_LINK", "no_employee_link"),
    }
}

pub(crate) fn exists(conn: &Connection, sql: &str, id: &str) -> HrResult<bool> {
    Ok(conn.query_row(sql, [id], |_| Ok(())).optional()?.is_some())
}

pub(crate) fn require_employee(conn: &Connection, id: &str) -> HrResult<()> {
    if exists(conn, "SELECT 1 FROM employees WHERE id = ?", id)? {
        Ok(())
    } else {
        refuse("HR_NOT_FOUND", format!("employee_not_found: {id}"))
    }
}

/// Whose leave or expenses a call is about: the named employee, or the
/// caller's own when none is named. Staff act for their own employee only.
pub(crate) fn resolve_target_employee(
    conn: &Connection,
    actor: Option<&str>,
    employee_id: Option<&str>,
    require_active: bool,
) -> HrResult<Employee> {
    let Some(id) = employee_id else {
        return require_my_employee(conn, actor);
    };
    if !is_admin(conn, actor)? && require_my_employee(conn, actor)?.id != id {
        return refuse("FORBIDDEN", "hr_employee_forbidden");
    }
    let employee = conn
        .query_row(
            "SELECT id, code, name, position FROM employees \
             WHERE id = ? AND (? = 0 OR is_active = 1)",
            params![id, require_active],
            |row| {
                Ok(Employee {
                    id: row.get(0)?,
                    code: row.get(1)?,
                    name: row.get(2)?,
                    position: row.get(3)?,
                })
            },
        )
        .optional()?;
    match employee {
        Some(employee) => Ok(employee),
        None => refuse("HR_NOT_FOUND", format!("employee_not_found: {id}")),
    }
}

/// The employee a list is limited to; `None` means all of them (admins).
pub(crate) fn list_scope(
    conn: &Connection,
    actor: Option<&str>,
    employee_id: Option<&str>,
) -> HrResult<Option<String>> {
    if employee_id.is_none() && is_admin(conn, actor)? {
        return Ok(None);
    }
    resolve_target_employee(conn, actor, employee_id, false).map(|employee| Some(employee.id))
}

/// Admins may see everybody's records, staff those of their own employee.
pub(crate) fn may_access_employee(
    conn: &Connection,
    actor: Option<&str>,
    employee_id: &str,
) -> HrResult<bool> {
    Ok(is_admin(conn, actor)?
        || my_employee(conn, actor)?.is_some_and(|mine| mine.id == employee_id))
}

pub(crate) struct Change<'a> {
    pub entity: &'a str,
    pub id: &'a str,
    pub action: &'a str,
    pub before: Option<Value>,
    pub after: Option<Value>,
}

pub(crate) fn write_audit(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    change: Change,
) -> HrResult<()> {
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: change.entity,
            entity_id: change.id,
            action: change.action,
            before: change.before,
            after: change.after,
        },
    )?;
    Ok(())
}

// ── Setting `hr.config` ─────────────────────────────────────────────────

const CONFIG_SETTING: &str = "hr.config";

/// Missing or unreadable means switched off.
pub(crate) fn deducts_unpaid_leave(conn: &Connection) -> rusqlite::Result<bool> {
    let raw: Option<Option<String>> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?",
            [CONFIG_SETTING],
            |row| row.get(0),
        )
        .optional()?;
    let config: Value = raw
        .flatten()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    Ok(config.get("unpaidLeavePayroll") == Some(&Value::Bool(true)))
}

fn get_config(conn: &Connection) -> HrResult<Value> {
    let on = deducts_unpaid_leave(conn)?;
    Ok(json!({ "ok": true, "config": { "unpaidLeavePayroll": on } }))
}

fn set_config(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> HrResult<Value> {
    let on = payload.get("unpaidLeavePayroll") == Some(&Value::Bool(true));
    let stored = json!({ "unpaidLeavePayroll": on }).to_string();
    settings::set_setting(conn, now, actor, CONFIG_SETTING, Some(&stored))?;
    get_config(conn)
}

// ── Links (design D9) ───────────────────────────────────────────────────

const LINK_SELECT: &str = "SELECT e.id, e.code, e.name, e.is_active, u.id, u.username, \
        COALESCE(u.display_name, u.username) \
     FROM employees e LEFT JOIN hr_employee_users hu ON hu.employee_id = e.id \
     LEFT JOIN users u ON u.id = hu.user_id";

fn link_shape(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "employeeId": row.get::<_, String>(0)?,
        "employeeCode": row.get::<_, String>(1)?,
        "employeeName": row.get::<_, String>(2)?,
        "isActive": row.get::<_, i64>(3)? == 1,
        "userId": row.get::<_, Option<String>>(4)?,
        "username": row.get::<_, Option<String>>(5)?,
        "userDisplayName": row.get::<_, Option<String>>(6)?,
    }))
}

fn list_links(conn: &Connection) -> HrResult<Value> {
    let mut stmt = conn.prepare(&format!("{LINK_SELECT} ORDER BY e.code"))?;
    let links: Vec<Value> = stmt.query_map([], link_shape)?.collect::<Result<_, _>>()?;
    Ok(json!({ "ok": true, "links": links }))
}

fn set_employee_user(
    conn: &Connection,
    members: &Members<'_>,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> HrResult<Value> {
    let employee_id = required(payload, "employeeId");
    let user_id = str_of(payload, "userId");
    require_employee(conn, employee_id)?;
    if let Some(user) = user_id {
        if !exists(
            conn,
            "SELECT 1 FROM users WHERE id = ? AND deleted_at IS NULL",
            user,
        )? || !members.contains(user)?
        {
            return refuse("HR_NOT_FOUND", format!("user_not_found: {user}"));
        }
        let taken = conn
            .query_row(
                "SELECT 1 FROM hr_employee_users WHERE user_id = ? AND employee_id <> ?",
                params![user, employee_id],
                |_| Ok(()),
            )
            .optional()?;
        if taken.is_some() {
            return refuse("HR_CONFLICT", format!("user_already_linked: {user}"));
        }
    }
    let tx = conn.unchecked_transaction()?;
    let read = || {
        tx.query_row(
            &format!("{LINK_SELECT} WHERE e.id = ?"),
            [employee_id],
            link_shape,
        )
    };
    let before = read()?["userId"].clone();
    match user_id {
        None => {
            tx.execute(
                "DELETE FROM hr_employee_users WHERE employee_id = ?",
                [employee_id],
            )?;
        }
        Some(user) if before.as_str() != Some(user) => {
            tx.execute(
                "INSERT INTO hr_employee_users (employee_id, user_id, created_at) \
                 VALUES (?, ?, ?) ON CONFLICT (employee_id) DO UPDATE SET \
                 user_id = excluded.user_id, created_at = excluded.created_at",
                params![employee_id, user, now],
            )?;
        }
        Some(_) => {}
    }
    write_audit(
        &tx,
        now,
        actor,
        Change {
            entity: "employee_user",
            id: employee_id,
            action: "save",
            before: Some(json!({ "userId": before })),
            after: Some(json!({ "userId": user_id })),
        },
    )?;
    let link = read()?;
    tx.commit()?;
    Ok(json!({ "ok": true, "link": link }))
}

// ── Region-local time (design D10) ──────────────────────────────────────

fn region_tz(conn: &Connection) -> Tz {
    region::timezone(conn)
        .parse()
        .unwrap_or(chrono_tz::Asia::Jakarta)
}

/// `YYYY-MM-DD` of an instant.
fn date_of(tz: Tz, epoch: i64) -> String {
    DateTime::<Utc>::from_timestamp(epoch, 0)
        .map(|instant| instant.with_timezone(&tz).format("%Y-%m-%d").to_string())
        .unwrap_or_default()
}

/// Unix seconds of a local date and time. A time that occurs twice takes
/// the earlier instant; one skipped by a clock change moves forward to the
/// first minute that exists.
fn to_utc(tz: Tz, wall: NaiveDateTime) -> i64 {
    for minute in 0..=(24 * 60) {
        match tz.from_local_datetime(&(wall + chrono::Duration::minutes(minute))) {
            LocalResult::Single(instant) => return instant.timestamp(),
            LocalResult::Ambiguous(first, second) => {
                return first.timestamp().min(second.timestamp())
            }
            LocalResult::None => {}
        }
    }
    wall.and_utc().timestamp()
}

pub(crate) fn parse_date(text: &str) -> Option<NaiveDate> {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    let regex = REGEX
        .get_or_init(|| Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$").expect("valid date regex"));
    if !regex.is_match(text) {
        return None;
    }
    NaiveDate::parse_from_str(text, "%Y-%m-%d").ok()
}

fn parse_time(text: &str) -> Option<NaiveTime> {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    let regex = REGEX.get_or_init(|| {
        Regex::new(r"^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$").expect("valid time regex")
    });
    if !regex.is_match(text) {
        return None;
    }
    let format = if text.len() == 5 { "%H:%M" } else { "%H:%M:%S" };
    NaiveTime::parse_from_str(text, format).ok()
}

/// Hours with two decimals, half up.
fn hours_of(seconds: i64) -> String {
    jsfmt::to_fixed(&(Decimal::from(seconds) / Decimal::from(3600)), 2)
}

// ── Attendance records (design D10) ─────────────────────────────────────

const RECORD_SELECT: &str = "SELECT r.id, r.employee_id, e.code, e.name, r.work_date, \
        r.clock_in_utc, r.clock_out_utc, r.source, r.note, r.created_at, r.updated_at \
     FROM attendance_records r JOIN employees e ON e.id = r.employee_id";

struct Record {
    id: String,
    employee_id: String,
    code: String,
    name: String,
    work_date: String,
    clock_in: i64,
    clock_out: Option<i64>,
    source: String,
    note: Option<String>,
    created_at: i64,
    updated_at: i64,
}

impl Record {
    fn read(row: &Row<'_>) -> rusqlite::Result<Record> {
        Ok(Record {
            id: row.get(0)?,
            employee_id: row.get(1)?,
            code: row.get(2)?,
            name: row.get(3)?,
            work_date: row.get(4)?,
            clock_in: row.get(5)?,
            clock_out: row.get(6)?,
            source: row.get(7)?,
            note: row.get(8)?,
            created_at: row.get(9)?,
            updated_at: row.get(10)?,
        })
    }

    fn hours(&self) -> Option<String> {
        self.clock_out.map(|out| hours_of(out - self.clock_in))
    }

    fn shape(&self) -> Value {
        json!({
            "id": self.id,
            "employeeId": self.employee_id,
            "employeeCode": self.code,
            "employeeName": self.name,
            "workDate": self.work_date,
            "clockInUtc": self.clock_in,
            "clockOutUtc": self.clock_out,
            "hours": self.hours(),
            "source": self.source,
            "note": self.note,
            "createdAt": self.created_at,
            "updatedAt": self.updated_at,
        })
    }

    /// One day of the monthly report.
    fn day(&self) -> Value {
        json!({
            "workDate": self.work_date,
            "clockInUtc": self.clock_in,
            "clockOutUtc": self.clock_out,
            "hours": self.hours(),
            "source": self.source,
        })
    }
}

fn record_for(conn: &Connection, employee_id: &str, date: &str) -> HrResult<Option<Record>> {
    Ok(conn
        .query_row(
            &format!("{RECORD_SELECT} WHERE r.employee_id = ? AND r.work_date = ?"),
            [employee_id, date],
            Record::read,
        )
        .optional()?)
}

struct Day<'a> {
    employee_id: &'a str,
    work_date: &'a str,
    clock_in: i64,
    clock_out: Option<i64>,
    source: &'a str,
    note: Option<&'a str>,
}

/// Insert or replace the times of one employee's day, then audit it.
fn write_day(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    before: Option<&Record>,
    day: Day,
) -> HrResult<Value> {
    let tx = conn.unchecked_transaction()?;
    match before {
        None => tx.execute(
            "INSERT INTO attendance_records (id, employee_id, work_date, clock_in_utc, \
             clock_out_utc, source, note, created_by_user_id, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                nanoid::nanoid!(),
                day.employee_id,
                day.work_date,
                day.clock_in,
                day.clock_out,
                day.source,
                day.note,
                actor,
                now,
                now
            ],
        )?,
        Some(record) => tx.execute(
            "UPDATE attendance_records SET clock_in_utc = ?, clock_out_utc = ?, source = ?, \
             note = ?, updated_at = ? WHERE id = ?",
            params![
                day.clock_in,
                day.clock_out,
                day.source,
                day.note,
                now,
                record.id
            ],
        )?,
    };
    let after = record_for(&tx, day.employee_id, day.work_date)?
        .ok_or_else(|| HrError::Internal("attendance row unreadable".to_string()))?;
    write_audit(
        &tx,
        now,
        actor,
        Change {
            entity: "attendance",
            id: &after.id,
            action: if before.is_none() { "create" } else { "update" },
            before: before.map(Record::shape),
            after: Some(after.shape()),
        },
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true, "record": after.shape() }))
}

fn clock_in(conn: &Connection, now: i64, actor: Option<&str>, payload: &Value) -> HrResult<Value> {
    let employee = require_my_employee(conn, actor)?;
    let date = date_of(region_tz(conn), now);
    if record_for(conn, &employee.id, &date)?.is_some() {
        return refuse(
            "ATTENDANCE_ALREADY_CLOCKED_IN",
            format!("already_clocked_in: {date}"),
        );
    }
    write_day(
        conn,
        now,
        actor,
        None,
        Day {
            employee_id: &employee.id,
            work_date: &date,
            clock_in: now,
            clock_out: None,
            source: "app",
            note: note_of(payload).as_deref(),
        },
    )
}

fn clock_out(conn: &Connection, now: i64, actor: Option<&str>) -> HrResult<Value> {
    let employee = require_my_employee(conn, actor)?;
    let date = date_of(region_tz(conn), now);
    let Some(today) = record_for(conn, &employee.id, &date)? else {
        return refuse(
            "ATTENDANCE_NOT_CLOCKED_IN",
            format!("not_clocked_in: {date}"),
        );
    };
    if today.clock_out.is_some() {
        return refuse(
            "ATTENDANCE_ALREADY_CLOCKED_OUT",
            format!("already_clocked_out: {date}"),
        );
    }
    write_day(
        conn,
        now,
        actor,
        Some(&today),
        Day {
            employee_id: &employee.id,
            work_date: &date,
            clock_in: today.clock_in,
            clock_out: Some(now),
            source: &today.source,
            note: today.note.as_deref(),
        },
    )
}

fn records_in(conn: &Connection, period: &str, employee: Option<&str>) -> HrResult<Vec<Record>> {
    let mut stmt = conn.prepare(&format!(
        "{RECORD_SELECT} WHERE substr(r.work_date, 1, 7) = :period \
           AND (:employee IS NULL OR r.employee_id = :employee) \
         ORDER BY r.work_date, e.code"
    ))?;
    let rows = stmt.query_map(
        named_params! { ":period": period, ":employee": employee },
        Record::read,
    )?;
    Ok(rows.collect::<Result<_, _>>()?)
}

fn list(conn: &Connection, actor: Option<&str>, payload: &Value) -> HrResult<Value> {
    let period = required(payload, "period");
    let wanted = str_of(payload, "employeeId");
    let records = if is_admin(conn, actor)? {
        if let Some(id) = wanted {
            require_employee(conn, id)?;
        }
        records_in(conn, period, wanted)?
    } else {
        let mine = require_my_employee(conn, actor)?;
        if wanted.is_some_and(|id| id != mine.id) {
            return refuse("FORBIDDEN", "hr_employee_forbidden");
        }
        records_in(conn, period, Some(&mine.id))?
    };
    let records: Vec<Value> = records.iter().map(Record::shape).collect();
    Ok(json!({ "ok": true, "records": records }))
}

fn save(conn: &Connection, now: i64, actor: Option<&str>, payload: &Value) -> HrResult<Value> {
    let employee_id = required(payload, "employeeId");
    let work_date = required(payload, "workDate");
    let clock_in = payload
        .get("clockInUtc")
        .and_then(json_integer)
        .unwrap_or(0);
    let clock_out = payload.get("clockOutUtc").and_then(json_integer);
    require_employee(conn, employee_id)?;
    if date_of(region_tz(conn), clock_in) != work_date {
        return refuse("ATTENDANCE_INVALID_INPUT", "clock_in_date_mismatch");
    }
    if clock_out.is_some_and(|out| out <= clock_in || out > clock_in + DAY) {
        return refuse("ATTENDANCE_INVALID_INPUT", "invalid_clock_out");
    }
    let before = record_for(conn, employee_id, work_date)?;
    write_day(
        conn,
        now,
        actor,
        before.as_ref(),
        Day {
            employee_id,
            work_date,
            clock_in,
            clock_out,
            source: "manual",
            note: note_of(payload).as_deref(),
        },
    )
}

fn delete(conn: &Connection, now: i64, actor: Option<&str>, id: &str) -> HrResult<Value> {
    let record = conn
        .query_row(
            &format!("{RECORD_SELECT} WHERE r.id = ?"),
            [id],
            Record::read,
        )
        .optional()?;
    let Some(record) = record else {
        return refuse(
            "ATTENDANCE_NOT_FOUND",
            format!("attendance_not_found: {id}"),
        );
    };
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM attendance_records WHERE id = ?", [id])?;
    write_audit(
        &tx,
        now,
        actor,
        Change {
            entity: "attendance",
            id,
            action: "delete",
            before: Some(record.shape()),
            after: None,
        },
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true }))
}

// ── Punch import (design D11) ───────────────────────────────────────────

struct PunchDay {
    row: usize,
    employee_id: String,
    date: String,
    punches: Vec<i64>,
}

/// First and last of a day's times; no clock-out when they are the same.
fn day_span(times: impl IntoIterator<Item = i64>) -> (i64, Option<i64>) {
    let (mut first, mut last) = (i64::MAX, i64::MIN);
    for time in times {
        first = first.min(time);
        last = last.max(time);
    }
    (first, (last > first).then_some(last))
}

fn active_employees_by_code(conn: &Connection) -> HrResult<HashMap<String, String>> {
    let mut stmt =
        conn.prepare("SELECT code, id FROM employees WHERE is_active = 1 ORDER BY code")?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut by_code = HashMap::new();
    for row in rows {
        let (code, id) = row?;
        by_code
            .entry(jsfmt::js_trim(&code).to_lowercase())
            .or_insert(id);
    }
    Ok(by_code)
}

fn import_punches(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> HrResult<Value> {
    let tz = region_tz(conn);
    let tx = conn.unchecked_transaction()?;
    let by_code = active_employees_by_code(&tx)?;
    let mut skipped: Vec<Value> = Vec::new();
    let mut days: Vec<PunchDay> = Vec::new();
    let mut index_of: HashMap<(String, String), usize> = HashMap::new();
    let rows = payload.get("rows").and_then(Value::as_array);
    for (index, row) in rows.into_iter().flatten().enumerate() {
        let number = index + 1;
        let code = jsfmt::js_trim(required(row, "employeeCode"));
        let date_text = required(row, "date");
        let mut skip = |code: &str, reason: &str| {
            skipped.push(json!({ "row": number, "code": code, "reason": reason }));
        };
        let Some(employee_id) = by_code.get(&code.to_lowercase()) else {
            skip("unknown_employee", code);
            continue;
        };
        let Some(date) = parse_date(date_text) else {
            skip("invalid_row", "date");
            continue;
        };
        let Some(time) = parse_time(required(row, "time")) else {
            skip("invalid_row", "time");
            continue;
        };
        let at = *index_of
            .entry((employee_id.clone(), date_text.to_string()))
            .or_insert_with(|| {
                days.push(PunchDay {
                    row: number,
                    employee_id: employee_id.clone(),
                    date: date_text.to_string(),
                    punches: Vec::new(),
                });
                days.len() - 1
            });
        days[at].punches.push(to_utc(tz, date.and_time(time)));
    }

    let (mut created, mut updated, mut unchanged) = (0, 0, 0);
    for day in &days {
        let punches = day.punches.iter().copied();
        let Some(stored) = record_for(&tx, &day.employee_id, &day.date)? else {
            let (first, last) = day_span(punches);
            tx.execute(
                "INSERT INTO attendance_records (id, employee_id, work_date, clock_in_utc, \
                 clock_out_utc, source, created_by_user_id, created_at, updated_at) \
                 VALUES (?, ?, ?, ?, ?, 'import', ?, ?, ?)",
                params![
                    nanoid::nanoid!(),
                    day.employee_id,
                    day.date,
                    first,
                    last,
                    actor,
                    now,
                    now
                ],
            )?;
            created += 1;
            continue;
        };
        if stored.source == "manual" {
            skipped.push(json!({ "row": day.row, "code": "manual_kept", "reason": day.date }));
            continue;
        }
        let (first, last) = day_span(punches.chain([stored.clock_in]).chain(stored.clock_out));
        if (first, last) == (stored.clock_in, stored.clock_out) {
            unchanged += 1;
            continue;
        }
        tx.execute(
            "UPDATE attendance_records SET clock_in_utc = ?, clock_out_utc = ?, updated_at = ? \
             WHERE id = ?",
            params![first, last, now, stored.id],
        )?;
        updated += 1;
    }

    let mut result = json!({
        "created": created,
        "updated": updated,
        "unchanged": unchanged,
        "skippedCount": skipped.len(),
    });
    if created + updated > 0 {
        write_audit(
            &tx,
            now,
            actor,
            Change {
                entity: "attendance_import",
                id: "punches",
                action: "create",
                before: None,
                after: Some(result.clone()),
            },
        )?;
    }
    tx.commit()?;
    skipped.truncate(MAX_SKIPPED_SHOWN);
    result["ok"] = json!(true);
    result["skipped"] = Value::Array(skipped);
    Ok(result)
}

// ── Monthly report (design D12) ─────────────────────────────────────────

fn monthly_report(conn: &Connection, payload: &Value) -> HrResult<Value> {
    let period = required(payload, "period");
    let wanted = str_of(payload, "employeeId");
    if let Some(id) = wanted {
        require_employee(conn, id)?;
    }
    let mut by_employee: HashMap<String, Vec<Record>> = HashMap::new();
    for record in records_in(conn, period, wanted)? {
        by_employee
            .entry(record.employee_id.clone())
            .or_default()
            .push(record);
    }
    let mut stmt = conn.prepare("SELECT id, code, name, is_active FROM employees ORDER BY code")?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, i64>(3)?,
        ))
    })?;
    let mut employees = Vec::new();
    for row in rows {
        let (id, code, name, is_active) = row?;
        let days = by_employee.remove(&id).unwrap_or_default();
        let shown = match wanted {
            Some(wanted) => wanted == id,
            None => is_active == 1 || !days.is_empty(),
        };
        if !shown {
            continue;
        }
        let seconds: i64 = days
            .iter()
            .filter_map(|day| day.clock_out.map(|out| out - day.clock_in))
            .sum();
        employees.push(json!({
            "employeeId": id,
            "employeeCode": code,
            "employeeName": name,
            "daysPresent": days.len(),
            "incompleteDays": days.iter().filter(|day| day.clock_out.is_none()).count(),
            "totalHours": hours_of(seconds),
            "days": days.iter().map(Record::day).collect::<Vec<_>>(),
        }));
    }
    Ok(json!({ "ok": true, "period": period, "employees": employees }))
}

// ── Channels ────────────────────────────────────────────────────────────

fn run(
    conn: &Connection,
    members: Members<'_>,
    now: i64,
    channel: &str,
    payload: &Value,
    actor: Option<&str>,
) -> HrResult<Value> {
    match channel {
        "hr:me" => {
            let employee = my_employee(conn, actor)?.map(
                |e| json!({ "id": e.id, "code": e.code, "name": e.name, "position": e.position }),
            );
            Ok(json!({ "ok": true, "employee": employee }))
        }
        "hr:listEmployeeLinks" => list_links(conn),
        "hr:setEmployeeUser" => set_employee_user(conn, &members, now, actor, payload),
        "hr:getConfig" => get_config(conn),
        "hr:setConfig" => set_config(conn, now, actor, payload),
        "attendance:clockIn" => clock_in(conn, now, actor, payload),
        "attendance:clockOut" => clock_out(conn, now, actor),
        "attendance:list" => list(conn, actor, payload),
        "attendance:save" => save(conn, now, actor, payload),
        "attendance:delete" => delete(conn, now, actor, required(payload, "id")),
        "attendance:importPunches" => import_punches(conn, now, actor, payload),
        "attendance:monthlyReport" => monthly_report(conn, payload),
        _ => Err(HrError::Internal("unknown hr channel".to_string())),
    }
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let now = core.now();
    core.members()
        .map_err(HrError::from)
        .and_then(|members| run(core.connection(), members, now, channel, payload, ctx_actor))
        .unwrap_or_else(|error| error.envelope())
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_800_000_000;

    fn test_conn() -> Connection {
        let mut conn = Connection::open_in_memory().expect("memory db");
        let migrations = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle");
        crate::db::migrate(&mut conn, &migrations).expect("migrate");
        for (id, code) in [("a", "EMP-1"), ("b", "EMP-2")] {
            conn.execute(
                "INSERT INTO employees (id, code, name, ptkp_status, base_salary, \
                 fixed_allowance, is_active, annual_leave, created_at, updated_at) \
                 VALUES (?, ?, ?, 'TK/0', '0', '0', 1, '12', 0, 0)",
                params![id, code, code],
            )
            .expect("employee");
        }
        conn
    }

    #[test]
    fn hr_import_merges_punches_and_keeps_manual_rows() {
        let conn = test_conn();
        conn.execute(
            "INSERT INTO attendance_records (id, employee_id, work_date, clock_in_utc, \
             source, created_at, updated_at) VALUES ('m', 'b', '2027-01-10', 5, 'manual', 0, 0)",
            [],
        )
        .expect("manual row");
        let payload = json!({ "rows": [
            { "employeeCode": "emp-1", "date": "2027-01-10", "time": "17:00" },
            { "employeeCode": "EMP-1", "date": "2027-01-10", "time": "08:00" },
            { "employeeCode": "EMP-2", "date": "2027-01-10", "time": "08:00" },
        ]});
        let first = import_punches(&conn, NOW, None, &payload).expect("import");
        assert_eq!(first["created"], 1);
        assert_eq!(first["skipped"][0]["code"], "manual_kept");
        assert_eq!(first["skipped"][0]["row"], 3);
        let record = record_for(&conn, "a", "2027-01-10")
            .expect("read")
            .expect("row");
        assert_eq!(record.hours().as_deref(), Some("9.00"));
        let manual = record_for(&conn, "b", "2027-01-10")
            .expect("read")
            .expect("row");
        assert_eq!((manual.clock_in, manual.clock_out), (5, None));
        let again = import_punches(&conn, NOW, None, &payload).expect("import");
        assert_eq!(
            (&again["created"], &again["unchanged"]),
            (&json!(0), &json!(1))
        );
    }

    #[test]
    fn hr_hours_round_half_up_to_two_decimals() {
        assert_eq!(hours_of(0), "0.00");
        assert_eq!(hours_of(30_600), "8.50");
        // 18 s = 0.005 h exactly.
        assert_eq!(hours_of(18), "0.01");
        assert_eq!(hours_of(17), "0.00");
    }

    #[test]
    fn hr_local_times_follow_clock_changes() {
        let tz = chrono_tz::Europe::Madrid;
        let at = |date: &str, time: &str| {
            let date = parse_date(date).expect("date");
            to_utc(tz, date.and_time(parse_time(time).expect("time")))
        };
        // 02:30 does not exist on 28 March 2027; 03:00 is the first minute after.
        assert_eq!(at("2027-03-28", "02:30"), at("2027-03-28", "03:00"));
        // 02:30 happens twice on 31 October 2027; the earlier one is summer time.
        assert_eq!(at("2027-10-31", "02:30") + 5400, at("2027-10-31", "03:00"));
        assert!(parse_date("2027-02-30").is_none());
        assert!(parse_time("24:00").is_none());
    }
}
