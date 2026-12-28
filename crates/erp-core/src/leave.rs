//! `leave:*` channels: leave types, yearly balances and requests, and the
//! unpaid days a payroll run picks up.
//!
//! Mirrors `src/main/hr/leave.ts`.

use std::collections::HashSet;

use chrono::{Datelike, NaiveDate};
use rusqlite::{named_params, params, Connection, OptionalExtension, Row};
use rust_decimal::Decimal;
use serde_json::{json, Value};

use crate::dispatch::Core;
use crate::hr::{
    clean, deducts_unpaid_leave, is_admin, list_scope, may_access_employee, parse_date, refuse,
    require_employee, required, resolve_target_employee, str_of, write_audit, Change, HrError,
    HrResult,
};
use crate::jsfmt;
use crate::validate::json_integer;

const MAX_YEAR_DAYS: Decimal = Decimal::from_parts(366, 0, 0, false, 0);
/// A payroll line holds at most a month of unpaid days.
const MAX_LINE_DAYS: Decimal = Decimal::from_parts(31, 0, 0, false, 0);

fn invalid<T>(message: impl Into<String>) -> HrResult<T> {
    refuse("LEAVE_INVALID_INPUT", message)
}

fn type_not_found<T>(id: &str) -> HrResult<T> {
    refuse("LEAVE_NOT_FOUND", format!("type_not_found: {id}"))
}

fn decimal(text: &str) -> HrResult<Decimal> {
    Ok(jsfmt::parse_decimal(text)?)
}

fn days2(value: &Decimal) -> String {
    jsfmt::to_fixed(value, 2)
}

fn is_half_days(value: Decimal) -> bool {
    (value * Decimal::TWO).fract().is_zero()
}

fn year_days(text: &str) -> HrResult<String> {
    let value = decimal(text)?;
    if !is_half_days(value) || value > MAX_YEAR_DAYS {
        return invalid("invalid_days");
    }
    Ok(days2(&value))
}

fn flag(value: &Value, key: &str) -> bool {
    value.get(key) == Some(&Value::Bool(true))
}

// ── Types ───────────────────────────────────────────────────────────────

const TYPE_SELECT: &str = "SELECT id, system_key, name, is_paid, track_balance, days_per_year, \
     is_active, sort_order FROM leave_types";

struct LeaveType {
    id: String,
    system_key: Option<String>,
    name: Option<String>,
    is_paid: bool,
    track_balance: bool,
    days_per_year: Option<String>,
    is_active: bool,
    sort_order: i64,
}

impl LeaveType {
    fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            system_key: row.get(1)?,
            name: row.get(2)?,
            is_paid: row.get(3)?,
            track_balance: row.get(4)?,
            days_per_year: row.get(5)?,
            is_active: row.get(6)?,
            sort_order: row.get(7)?,
        })
    }

    fn shape(&self) -> Value {
        json!({
            "id": self.id,
            "systemKey": self.system_key,
            "name": self.name,
            "isPaid": self.is_paid,
            "trackBalance": self.track_balance,
            "daysPerYear": self.days_per_year,
            "isActive": self.is_active,
            "sortOrder": self.sort_order,
        })
    }
}

fn types_of(conn: &Connection, include_inactive: bool) -> HrResult<Vec<LeaveType>> {
    let mut statement = conn.prepare(&format!(
        "{TYPE_SELECT} WHERE ? = 1 OR is_active = 1 ORDER BY sort_order, rowid"
    ))?;
    let rows = statement.query_map([include_inactive], LeaveType::from_row)?;
    Ok(rows.collect::<Result<_, _>>()?)
}

fn shapes(types: &[LeaveType]) -> Value {
    types.iter().map(LeaveType::shape).collect()
}

fn read_type(conn: &Connection, id: &str) -> HrResult<LeaveType> {
    let found = conn
        .query_row(
            &format!("{TYPE_SELECT} WHERE id = ?"),
            [id],
            LeaveType::from_row,
        )
        .optional()?;
    match found {
        Some(leave_type) => Ok(leave_type),
        None => type_not_found(id),
    }
}

/// Replace the whole list. Types are switched off, never deleted.
fn save_types(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> HrResult<Value> {
    let before = types_of(conn, true)?;
    let none = Vec::new();
    let given = payload
        .get("types")
        .and_then(Value::as_array)
        .unwrap_or(&none);
    let stored = |id: &str| before.iter().find(|stored| stored.id == id);

    let ids = || given.iter().filter_map(|item| str_of(item, "id"));
    if let Some(id) = ids().find(|id| stored(id).is_none()) {
        return type_not_found(id);
    }
    let mut seen = HashSet::new();
    if let Some(id) = ids().find(|id| !seen.insert(*id)) {
        return invalid(format!("type_duplicate: {id}"));
    }
    if let Some(missing) = before.iter().find(|item| !seen.contains(item.id.as_str())) {
        return invalid(format!("type_missing: {}", missing.id));
    }
    if given
        .iter()
        .any(|item| str_of(item, "id").is_none() && clean(str_of(item, "name")).is_none())
    {
        return invalid("type_name_required");
    }
    for item in given {
        let is_annual = str_of(item, "id")
            .and_then(stored)
            .is_some_and(|old| old.system_key.as_deref() == Some("annual"));
        if flag(item, "trackBalance") && str_of(item, "daysPerYear").is_none() && !is_annual {
            return invalid("days_per_year_required");
        }
    }
    let days = given
        .iter()
        .map(|item| str_of(item, "daysPerYear").map(year_days).transpose())
        .collect::<HrResult<Vec<_>>>()?;

    let tx = conn.unchecked_transaction()?;
    for (order, (item, days_per_year)) in given.iter().zip(&days).enumerate() {
        let name = clean(str_of(item, "name"));
        let order = order as i64;
        match str_of(item, "id") {
            Some(id) => tx.execute(
                "UPDATE leave_types SET name = ?, is_paid = ?, track_balance = ?, \
                 days_per_year = ?, is_active = ?, sort_order = ?, updated_at = ? WHERE id = ?",
                params![
                    name,
                    flag(item, "isPaid"),
                    flag(item, "trackBalance"),
                    days_per_year,
                    flag(item, "isActive"),
                    order,
                    now,
                    id
                ],
            )?,
            None => tx.execute(
                "INSERT INTO leave_types (id, system_key, name, is_paid, track_balance, \
                 days_per_year, is_active, sort_order, created_at, updated_at) \
                 VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    nanoid::nanoid!(),
                    name,
                    flag(item, "isPaid"),
                    flag(item, "trackBalance"),
                    days_per_year,
                    flag(item, "isActive"),
                    order,
                    now,
                    now
                ],
            )?,
        };
    }
    let after = shapes(&types_of(&tx, true)?);
    write_audit(
        &tx,
        now,
        actor,
        Change {
            entity: "leave_types",
            id: "leave_types",
            action: "save",
            before: Some(shapes(&before)),
            after: Some(after.clone()),
        },
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true, "types": after }))
}

// ── Balances ────────────────────────────────────────────────────────────

fn entitled_days(
    conn: &Connection,
    employee_id: &str,
    leave_type: &LeaveType,
    year: i64,
) -> HrResult<Decimal> {
    let own: Option<String> = conn
        .query_row(
            "SELECT days FROM leave_entitlements \
             WHERE employee_id = ? AND leave_type_id = ? AND year = ?",
            params![employee_id, leave_type.id, year],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(days) = own.as_ref().or(leave_type.days_per_year.as_ref()) {
        return decimal(days);
    }
    if leave_type.system_key.as_deref() != Some("annual") {
        return Ok(Decimal::ZERO);
    }
    let annual: String = conn.query_row(
        "SELECT annual_leave FROM employees WHERE id = ?",
        [employee_id],
        |row| row.get(0),
    )?;
    decimal(&annual)
}

struct Balance {
    entitled: Option<Decimal>,
    taken: Decimal,
    pending: Decimal,
}

impl Balance {
    fn remaining(&self) -> Option<Decimal> {
        self.entitled
            .map(|entitled| entitled - self.taken - self.pending)
    }

    fn shape(&self, leave_type: &LeaveType) -> Value {
        json!({
            "leaveTypeId": leave_type.id,
            "systemKey": leave_type.system_key,
            "name": leave_type.name,
            "isPaid": leave_type.is_paid,
            "trackBalance": leave_type.track_balance,
            "entitled": self.entitled.as_ref().map(days2),
            "taken": days2(&self.taken),
            "pending": days2(&self.pending),
            "remaining": self.remaining().as_ref().map(days2),
        })
    }
}

fn balance_of(
    conn: &Connection,
    employee_id: &str,
    leave_type: &LeaveType,
    year: i64,
) -> HrResult<Balance> {
    let used = |status: &str| -> HrResult<Decimal> {
        let mut statement = conn.prepare(
            "SELECT days FROM leave_requests WHERE employee_id = ? AND leave_type_id = ? \
             AND status = ? AND substr(start_date, 1, 4) = ?",
        )?;
        let rows = statement.query_map(
            params![employee_id, leave_type.id, status, year.to_string()],
            |row| row.get::<_, String>(0),
        )?;
        let mut sum = Decimal::ZERO;
        for days in rows {
            sum += decimal(&days?)?;
        }
        Ok(sum)
    };
    Ok(Balance {
        entitled: if leave_type.track_balance {
            Some(entitled_days(conn, employee_id, leave_type, year)?)
        } else {
            None
        },
        taken: used("approved")?,
        pending: used("submitted")?,
    })
}

fn year_of(payload: &Value) -> i64 {
    payload.get("year").and_then(json_integer).unwrap_or(0)
}

fn get_balances(conn: &Connection, actor: Option<&str>, payload: &Value) -> HrResult<Value> {
    let employee = resolve_target_employee(conn, actor, str_of(payload, "employeeId"), false)?;
    let year = year_of(payload);
    let mut balances = Vec::new();
    for leave_type in types_of(conn, false)? {
        balances.push(balance_of(conn, &employee.id, &leave_type, year)?.shape(&leave_type));
    }
    Ok(json!({
        "ok": true,
        "employeeId": employee.id,
        "year": year,
        "balances": balances,
    }))
}

/// Override an employee's days for one year; null goes back to the default.
fn set_entitlement(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> HrResult<Value> {
    let employee_id = required(payload, "employeeId");
    let type_id = required(payload, "leaveTypeId");
    let year = year_of(payload);
    require_employee(conn, employee_id)?;
    let leave_type = read_type(conn, type_id)?;
    if !leave_type.track_balance {
        return invalid(format!("type_not_tracked: {type_id}"));
    }
    let days = str_of(payload, "days").map(year_days).transpose()?;

    let tx = conn.unchecked_transaction()?;
    let key = params![employee_id, type_id, year];
    let stored: Option<String> = tx
        .query_row(
            "SELECT days FROM leave_entitlements \
             WHERE employee_id = ? AND leave_type_id = ? AND year = ?",
            key,
            |row| row.get(0),
        )
        .optional()?;
    match &days {
        None => tx.execute(
            "DELETE FROM leave_entitlements \
             WHERE employee_id = ? AND leave_type_id = ? AND year = ?",
            key,
        )?,
        Some(days) => tx.execute(
            "INSERT INTO leave_entitlements (employee_id, leave_type_id, year, days, updated_at) \
             VALUES (?, ?, ?, ?, ?) ON CONFLICT (employee_id, leave_type_id, year) \
             DO UPDATE SET days = excluded.days, updated_at = excluded.updated_at",
            params![employee_id, type_id, year, days, now],
        )?,
    };
    write_audit(
        &tx,
        now,
        actor,
        Change {
            entity: "leave_entitlement",
            id: &format!("{employee_id}:{type_id}:{year}"),
            action: "save",
            before: Some(json!({ "days": stored })),
            after: Some(json!({ "days": days })),
        },
    )?;
    let balance = balance_of(&tx, employee_id, &leave_type, year)?.shape(&leave_type);
    tx.commit()?;
    Ok(json!({ "ok": true, "balance": balance }))
}

// ── Requests ────────────────────────────────────────────────────────────

const REQUEST_SELECT: &str = "SELECT r.*, e.code AS employee_code, e.name AS employee_name, \
        t.system_key AS leave_type_key, t.name AS leave_type_name, t.is_paid, \
        COALESCE(u.display_name, u.username) AS decided_by_name \
     FROM leave_requests r JOIN employees e ON e.id = r.employee_id \
     JOIN leave_types t ON t.id = r.leave_type_id \
     LEFT JOIN users u ON u.id = r.decided_by_user_id";

struct Request {
    id: String,
    employee_id: String,
    status: String,
    is_paid: bool,
    payroll_run_id: Option<String>,
    shape: Value,
}

fn request_from_row(row: &Row<'_>) -> rusqlite::Result<Request> {
    let request = Request {
        id: row.get("id")?,
        employee_id: row.get("employee_id")?,
        status: row.get("status")?,
        is_paid: row.get("is_paid")?,
        payroll_run_id: row.get("payroll_run_id")?,
        shape: Value::Null,
    };
    let shape = json!({
        "id": request.id,
        "employeeId": request.employee_id,
        "employeeCode": row.get::<_, String>("employee_code")?,
        "employeeName": row.get::<_, String>("employee_name")?,
        "leaveTypeId": row.get::<_, String>("leave_type_id")?,
        "leaveTypeKey": row.get::<_, Option<String>>("leave_type_key")?,
        "leaveTypeName": row.get::<_, Option<String>>("leave_type_name")?,
        "isPaid": request.is_paid,
        "startDate": row.get::<_, String>("start_date")?,
        "endDate": row.get::<_, String>("end_date")?,
        "days": row.get::<_, String>("days")?,
        "reason": row.get::<_, Option<String>>("reason")?,
        "status": request.status,
        "requestedByUserId": row.get::<_, Option<String>>("requested_by_user_id")?,
        "decidedByName": row.get::<_, Option<String>>("decided_by_name")?,
        "decidedAt": row.get::<_, Option<i64>>("decided_at")?,
        "decisionNote": row.get::<_, Option<String>>("decision_note")?,
        "deductInPayroll": row.get::<_, bool>("deduct_in_payroll")?,
        "payrollRunId": request.payroll_run_id,
        "createdAt": row.get::<_, i64>("created_at")?,
        "updatedAt": row.get::<_, i64>("updated_at")?,
    });
    Ok(Request { shape, ..request })
}

/// The request, when the caller may see it; otherwise as if it did not exist.
fn read_request(conn: &Connection, actor: Option<&str>, id: &str) -> HrResult<Request> {
    let found = conn
        .query_row(
            &format!("{REQUEST_SELECT} WHERE r.id = ?"),
            [id],
            request_from_row,
        )
        .optional()?;
    match found {
        Some(request) if may_access_employee(conn, actor, &request.employee_id)? => Ok(request),
        _ => refuse("LEAVE_NOT_FOUND", format!("leave_request_not_found: {id}")),
    }
}

fn list_requests(conn: &Connection, actor: Option<&str>, payload: &Value) -> HrResult<Value> {
    let scope = list_scope(conn, actor, str_of(payload, "employeeId"))?;
    let year = payload
        .get("year")
        .and_then(json_integer)
        .map(|year| year.to_string());
    let mut statement = conn.prepare(&format!(
        "{REQUEST_SELECT} \
         WHERE (:employee IS NULL OR r.employee_id = :employee) \
           AND (:status IS NULL OR r.status = :status) \
           AND (:year IS NULL OR substr(r.start_date, 1, 4) = :year) \
         ORDER BY r.start_date DESC, r.rowid DESC"
    ))?;
    let requests = statement
        .query_map(
            named_params! {
                ":employee": scope,
                ":status": str_of(payload, "status"),
                ":year": year,
            },
            |row| request_from_row(row).map(|request| request.shape),
        )?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(json!({ "ok": true, "requests": requests }))
}

/// Record a change to a request and answer with its new state.
fn finish(
    tx: &Connection,
    now: i64,
    actor: Option<&str>,
    id: &str,
    before: Option<Request>,
) -> HrResult<Value> {
    let after = read_request(tx, actor, id)?.shape;
    write_audit(
        tx,
        now,
        actor,
        Change {
            entity: "leave_request",
            id,
            action: if before.is_some() { "update" } else { "create" },
            before: before.map(|request| request.shape),
            after: Some(after.clone()),
        },
    )?;
    Ok(json!({ "ok": true, "request": after }))
}

fn create_request(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> HrResult<Value> {
    let employee = resolve_target_employee(conn, actor, str_of(payload, "employeeId"), true)?;
    let leave_type = read_type(conn, required(payload, "leaveTypeId"))?;
    if !leave_type.is_active {
        return type_not_found(&leave_type.id);
    }
    let start = required(payload, "startDate");
    let end = required(payload, "endDate");
    let (Some(first), Some(last)) = (parse_date(start), parse_date(end)) else {
        return invalid("invalid_dates");
    };
    if last < first || start.get(..4) != end.get(..4) {
        return invalid("invalid_dates");
    }
    let days = decimal(required(payload, "days"))?;
    let span = (last - first).num_days() + 1;
    if !is_half_days(days) || days > Decimal::from(span) {
        return invalid("invalid_days");
    }
    let other: Option<String> = conn
        .query_row(
            "SELECT id FROM leave_requests \
             WHERE employee_id = ? AND status IN ('submitted','approved') \
             AND start_date <= ? AND end_date >= ? ORDER BY start_date, rowid LIMIT 1",
            params![employee.id, end, start],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(other) = other {
        return refuse("LEAVE_OVERLAP", format!("leave_overlap: {other}"));
    }
    let year = start
        .get(..4)
        .and_then(|year| year.parse().ok())
        .unwrap_or(0);
    if let Some(remaining) = balance_of(conn, &employee.id, &leave_type, year)?.remaining() {
        if days > remaining {
            return refuse(
                "LEAVE_BALANCE_EXCEEDED",
                format!("leave_balance_exceeded: {}", days2(&remaining)),
            );
        }
    }
    let id = nanoid::nanoid!();
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO leave_requests (id, employee_id, leave_type_id, start_date, end_date, days, \
         reason, status, requested_by_user_id, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, 'submitted', ?, ?, ?)",
        params![
            id,
            employee.id,
            leave_type.id,
            start,
            end,
            days2(&days),
            clean(str_of(payload, "reason")),
            actor,
            now,
            now
        ],
    )?;
    let answer = finish(&tx, now, actor, &id, None)?;
    tx.commit()?;
    Ok(answer)
}

fn cancel_request(conn: &Connection, now: i64, actor: Option<&str>, id: &str) -> HrResult<Value> {
    let before = read_request(conn, actor, id)?;
    if before.payroll_run_id.is_some() {
        return refuse("LEAVE_CONFLICT", format!("leave_in_payroll: {id}"));
    }
    let cancellable = match before.status.as_str() {
        "submitted" => true,
        "approved" => is_admin(conn, actor)?,
        _ => false,
    };
    if !cancellable {
        return refuse("LEAVE_CONFLICT", format!("leave_not_cancellable: {id}"));
    }
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "UPDATE leave_requests SET status = 'cancelled', updated_at = ? WHERE id = ?",
        params![now, id],
    )?;
    let answer = finish(&tx, now, actor, id, Some(before))?;
    tx.commit()?;
    Ok(answer)
}

struct LeavePart {
    start: NaiveDate,
    end: NaiveDate,
    days: Decimal,
}

/// A long unpaid leave as one part per calendar month, so that each payroll
/// run deducts its own share (a line holds at most a month). The days follow
/// the calendar in half-day steps; a month whose share is zero joins the next.
fn monthly_parts(first: NaiveDate, last: NaiveDate, days: Decimal) -> Vec<LeavePart> {
    let span = Decimal::from((last - first).num_days() + 1);
    let two = Decimal::TWO;
    let mut parts = Vec::new();
    let mut from = first;
    let mut given = Decimal::ZERO;
    for day in first.iter_days().take_while(|day| *day <= last) {
        let month_ends = day.succ_opt().is_some_and(|next| next.day() == 1);
        if day != last && !month_ends {
            continue;
        }
        let due = if day == last {
            days
        } else {
            let elapsed = Decimal::from((day - first).num_days() + 1);
            (days * elapsed / span * two).floor() / two
        };
        if due == given {
            continue;
        }
        parts.push(LeavePart {
            start: from,
            end: day,
            days: due - given,
        });
        given = due;
        from = day.succ_opt().unwrap_or(day);
    }
    parts
}

/// Shorten the approved request to its first part and add the others.
fn split_by_month(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    before: &Request,
    days: Decimal,
) -> HrResult<()> {
    let date = |key: &str| before.shape[key].as_str().and_then(parse_date);
    let (Some(first), Some(last)) = (date("startDate"), date("endDate")) else {
        return Ok(());
    };
    let parts = monthly_parts(first, last, days);
    let Some((head, rest)) = parts.split_first() else {
        return Ok(());
    };
    conn.execute(
        "UPDATE leave_requests SET end_date = ?, days = ? WHERE id = ?",
        params![head.end.to_string(), days2(&head.days), before.id],
    )?;
    for part in rest {
        let id = nanoid::nanoid!();
        conn.execute(
            "INSERT INTO leave_requests (id, employee_id, leave_type_id, start_date, end_date, \
             days, reason, status, requested_by_user_id, decided_by_user_id, decided_at, \
             decision_note, deduct_in_payroll, created_at, updated_at) \
             SELECT ?, employee_id, leave_type_id, ?, ?, ?, reason, status, requested_by_user_id, \
             decided_by_user_id, decided_at, decision_note, deduct_in_payroll, created_at, \
             updated_at FROM leave_requests WHERE id = ?",
            params![
                id,
                part.start.to_string(),
                part.end.to_string(),
                days2(&part.days),
                before.id
            ],
        )?;
        finish(conn, now, actor, &id, None)?;
    }
    Ok(())
}

fn decide_request(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> HrResult<Value> {
    let id = required(payload, "id");
    let before = read_request(conn, actor, id)?;
    if before.status != "submitted" {
        return refuse("LEAVE_CONFLICT", format!("leave_not_submitted: {id}"));
    }
    let approve = str_of(payload, "decision") == Some("approve");
    let deduct = approve && !before.is_paid && deducts_unpaid_leave(conn)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "UPDATE leave_requests SET status = ?, deduct_in_payroll = ?, decided_by_user_id = ?, \
         decided_at = ?, decision_note = ?, updated_at = ? WHERE id = ?",
        params![
            if approve { "approved" } else { "rejected" },
            deduct,
            actor,
            now,
            clean(str_of(payload, "note")),
            now,
            id
        ],
    )?;
    let days = decimal(before.shape["days"].as_str().unwrap_or("0"))?;
    if deduct && days > MAX_LINE_DAYS {
        split_by_month(&tx, now, actor, &before, days)?;
    }
    let answer = finish(&tx, now, actor, id, Some(before))?;
    tx.commit()?;
    Ok(answer)
}

// ── Payroll ─────────────────────────────────────────────────────────────

/// Approved unpaid leave a run for `period` deducts: everything that began by
/// the end of the month and no run has taken yet, oldest first. What does not
/// fit in one line waits for a later run.
pub(crate) fn unpaid_leave_due(
    conn: &Connection,
    employee_id: &str,
    period: &str,
) -> rusqlite::Result<(Decimal, Vec<String>)> {
    let mut statement = conn.prepare(
        "SELECT id, days FROM leave_requests WHERE employee_id = ? AND status = 'approved' \
         AND deduct_in_payroll = 1 AND payroll_run_id IS NULL AND start_date <= ? \
         ORDER BY start_date, rowid",
    )?;
    let rows = statement.query_map(params![employee_id, format!("{period}-31")], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut total = Decimal::ZERO;
    let mut request_ids = Vec::new();
    for row in rows {
        let (id, days) = row?;
        let next = total + jsfmt::parse_decimal(&days).unwrap_or_default();
        if next > MAX_LINE_DAYS {
            break;
        }
        total = next;
        request_ids.push(id);
    }
    Ok((total, request_ids))
}

// ── Channels ────────────────────────────────────────────────────────────

fn run(
    conn: &Connection,
    now: i64,
    channel: &str,
    payload: &Value,
    actor: Option<&str>,
) -> HrResult<Value> {
    match channel {
        "leave:listTypes" => {
            let types = types_of(conn, flag(payload, "includeInactive"))?;
            Ok(json!({ "ok": true, "types": shapes(&types) }))
        }
        "leave:saveTypes" => save_types(conn, now, actor, payload),
        "leave:getBalances" => get_balances(conn, actor, payload),
        "leave:setEntitlement" => set_entitlement(conn, now, actor, payload),
        "leave:listRequests" => list_requests(conn, actor, payload),
        "leave:createRequest" => create_request(conn, now, actor, payload),
        "leave:cancelRequest" => cancel_request(conn, now, actor, required(payload, "id")),
        "leave:decideRequest" => decide_request(conn, now, actor, payload),
        _ => Err(HrError::Internal("unknown leave channel".to_string())),
    }
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let now = core.now();
    run(core.connection(), now, channel, payload, ctx_actor)
        .unwrap_or_else(|error| error.envelope())
}
