//! `services:*` channel handlers (TODO 16).
//!
//! A port of `src/main/projects/services.ts`: team rates, timesheets, the
//! unbilled summary, billing by time and the monthly retainer.

use rusqlite::{params, Connection, OptionalExtension};
use rust_decimal::Decimal;
use serde_json::{json, Value};

use crate::dispatch::Core;
use crate::guard;

use crate::projects::service::{self, Failure, PResult, ProjectRow};

fn live_invoice(alias: &str) -> String {
    format!(
        "EXISTS (SELECT 1 FROM sales_invoices i WHERE i.id = {alias}.invoice_id \
         AND i.deleted_at IS NULL AND i.status <> 'void')"
    )
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let now = core.now();
    let conn = &core.conn;
    match channel {
        "services:get" => finish(get(conn, payload)),
        "services:saveMember" => finish(save_member(conn, now, payload)),
        "services:logTime" => finish(log_time(conn, now, payload)),
        "services:deleteTime" => finish(delete_time(conn, payload)),
        "services:billTime" => finish(bill_time(conn, now, ctx_actor, payload)),
        "services:billRetainer" => finish(bill_retainer(conn, now, ctx_actor, payload)),
        _ => guard::handler_not_implemented(channel),
    }
}

fn finish(result: PResult<Value>) -> Value {
    match result {
        Ok(value) => value,
        Err(error) => error.envelope(),
    }
}

fn opt_str(payload: &Value, key: &str) -> Option<String> {
    payload.get(key).and_then(Value::as_str).map(str::to_string)
}

fn opt_i64(payload: &Value, key: &str) -> Option<i64> {
    payload.get(key).and_then(Value::as_i64)
}

fn services_project(conn: &Connection, project_id: &str) -> PResult<ProjectRow> {
    let project = service::read_row(conn, project_id)?;
    service::require_kind(&project, "services")?;
    Ok(project)
}

fn get(conn: &Connection, payload: &Value) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    Ok(json!({
        "ok": true,
        "members": list_members(conn, &project_id)?,
        "time": list_time(conn, &project_id)?,
        "unbilled": unbilled(conn, &project_id)?,
    }))
}

fn list_members(conn: &Connection, project_id: &str) -> PResult<Vec<Value>> {
    let mut statement = conn.prepare(
        "SELECT m.id, m.name, m.role, m.bill_rate, m.cost_rate, m.is_active, \
                COALESCE((SELECT SUM(CAST(hours AS REAL)) FROM project_time t \
                  WHERE t.member_id = m.id), 0) AS total_hours \
         FROM project_members m WHERE m.project_id = ? ORDER BY m.is_active DESC, m.name ASC",
    )?;
    let rows = statement
        .query_map(params![project_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, i64>(5)?,
                row.get::<_, f64>(6)?, // REAL: src/main/projects/services.ts:71
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows
        .into_iter()
        .map(
            |(id, name, role, bill_rate, cost_rate, is_active, total_hours)| {
                // REAL: src/main/projects/services.ts:71
                let hours = service::decimal_from_number(total_hours);
                json!({
                    "id": id,
                    "name": name,
                    "role": role,
                    "billRate": bill_rate,
                    "costRate": cost_rate,
                    "isActive": is_active == 1,
                    "hours": crate::jsfmt::to_fixed(&hours, 2),
                })
            },
        )
        .collect())
}

fn save_member(conn: &Connection, now: i64, payload: &Value) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    services_project(conn, &project_id)?;
    let name = crate::jsfmt::js_trim(&opt_str(payload, "name").unwrap_or_default()).to_string();
    if name.is_empty() {
        return Err(Failure::invalid("name_required"));
    }
    let bill = crate::money::money(&service::dec(
        &opt_str(payload, "billRate").unwrap_or_default(),
        "bill_rate",
        true,
        None,
    )?);
    let cost = crate::money::money(&service::dec(
        &opt_str(payload, "costRate").unwrap_or_default(),
        "cost_rate",
        true,
        None,
    )?);
    let role = opt_str(payload, "role")
        .map(|value| crate::jsfmt::js_trim(&value).to_string())
        .filter(|value| !value.is_empty());
    let is_active = payload.get("isActive").and_then(Value::as_bool) != Some(false);
    let id = match opt_str(payload, "id").filter(|id| !id.is_empty()) {
        Some(id) => {
            let changes = conn.execute(
                "UPDATE project_members SET name = ?, role = ?, bill_rate = ?, cost_rate = ?, \
                 is_active = ? WHERE id = ? AND project_id = ?",
                params![
                    name,
                    role,
                    bill,
                    cost,
                    if is_active { 1 } else { 0 },
                    id,
                    project_id
                ],
            )?;
            if changes == 0 {
                return Err(Failure::not_found(format!("member_not_found: {id}")));
            }
            id
        }
        None => {
            let id = nanoid::nanoid!();
            conn.execute(
                "INSERT INTO project_members \
                 (id, project_id, name, role, bill_rate, cost_rate, is_active, created_at) \
                 VALUES (?, ?, ?, ?, ?, ?, 1, ?)",
                params![id, project_id, name, role, bill, cost, now],
            )?;
            id
        }
    };
    let member = list_members(conn, &project_id)?
        .into_iter()
        .find(|value| value.get("id").and_then(Value::as_str) == Some(&id))
        .ok_or_else(|| Failure::Plain("member_not_saved".to_string()))?;
    Ok(json!({ "ok": true, "member": member }))
}

fn list_time(conn: &Connection, project_id: &str) -> PResult<Vec<Value>> {
    let sql = format!(
        "SELECT t.id, t.member_id, m.name AS member_name, m.bill_rate, t.date, t.hours, \
                t.description, t.billable, \
                CASE WHEN {} THEN t.invoice_id END AS live_invoice, i.document_number \
         FROM project_time t JOIN project_members m ON m.id = t.member_id \
         LEFT JOIN sales_invoices i ON i.id = t.invoice_id \
         WHERE t.project_id = ? ORDER BY t.date DESC, t.rowid DESC",
        live_invoice("t")
    );
    let mut statement = conn.prepare(&sql)?;
    let rows = statement
        .query_map(params![project_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, i64>(7)?,
                row.get::<_, Option<String>>(8)?,
                row.get::<_, Option<String>>(9)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut entries = Vec::new();
    for row in rows {
        let (
            id,
            member_id,
            member_name,
            bill_rate,
            date,
            hours,
            description,
            billable,
            live_invoice,
            document_number,
        ) = row;
        let hours_decimal = service::parse_decimal(&hours).unwrap_or(Decimal::ZERO);
        let rate = service::parse_decimal(&bill_rate).unwrap_or(Decimal::ZERO);
        let amount = crate::money::money(&service::mul20(hours_decimal, rate)?);
        entries.push(json!({
            "id": id,
            "memberId": member_id,
            "memberName": member_name,
            "date": date,
            "hours": hours,
            "description": description,
            "billable": billable == 1,
            "invoiceId": live_invoice,
            "documentNumber": if live_invoice.is_some() { document_number } else { None },
            "amount": amount,
        }));
    }
    Ok(entries)
}

fn log_time(conn: &Connection, now: i64, payload: &Value) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    let project = services_project(conn, &project_id)?;
    service::require_active(&project)?;
    let hours = service::dec(
        &opt_str(payload, "hours").unwrap_or_default(),
        "hours",
        false,
        Some(Decimal::from(24)),
    )?;
    let member_id = opt_str(payload, "memberId").unwrap_or_default();
    let member: Option<i64> = conn
        .query_row(
            "SELECT is_active FROM project_members WHERE id = ? AND project_id = ?",
            params![member_id, project_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(is_active) = member else {
        return Err(Failure::not_found(format!("member_not_found: {member_id}")));
    };
    if is_active != 1 {
        return Err(Failure::conflict("member_inactive"));
    }
    let id = nanoid::nanoid!();
    let date = opt_i64(payload, "date").unwrap_or_default();
    let description = opt_str(payload, "description")
        .map(|value| crate::jsfmt::js_trim(&value).to_string())
        .filter(|value| !value.is_empty());
    let billable = payload.get("billable").and_then(Value::as_bool) != Some(false);
    conn.execute(
        "INSERT INTO project_time (id, project_id, member_id, date, hours, description, billable, \
         created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            id,
            project_id,
            member_id,
            date,
            crate::jsfmt::to_fixed(&hours, 2),
            description,
            if billable { 1 } else { 0 },
            now
        ],
    )?;
    let entry = list_time(conn, &project_id)?
        .into_iter()
        .find(|value| value.get("id").and_then(Value::as_str) == Some(&id))
        .ok_or_else(|| Failure::Plain("time_not_logged".to_string()))?;
    Ok(json!({ "ok": true, "entry": entry }))
}

fn delete_time(conn: &Connection, payload: &Value) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    services_project(conn, &project_id)?;
    let id = opt_str(payload, "id").unwrap_or_default();
    let sql = format!(
        "SELECT CASE WHEN {} THEN 1 ELSE 0 END AS billed FROM project_time t \
         WHERE t.id = ? AND t.project_id = ?",
        live_invoice("t")
    );
    let billed: Option<i64> = conn
        .query_row(&sql, params![id, project_id], |row| row.get(0))
        .optional()?;
    let Some(billed) = billed else {
        return Err(Failure::not_found(format!("time_not_found: {id}")));
    };
    if billed == 1 {
        return Err(Failure::conflict("time_already_billed"));
    }
    conn.execute("DELETE FROM project_time WHERE id = ?", params![id])?;
    Ok(json!({ "ok": true }))
}

fn unbilled(conn: &Connection, project_id: &str) -> PResult<Value> {
    let time_sql = format!(
        "SELECT t.hours, m.bill_rate FROM project_time t \
         JOIN project_members m ON m.id = t.member_id \
         WHERE t.project_id = ? AND t.billable = 1 AND NOT {}",
        live_invoice("t")
    );
    let mut statement = conn.prepare(&time_sql)?;
    let rows = statement
        .query_map(params![project_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut hours = Decimal::ZERO;
    let mut amount = Decimal::ZERO;
    for row in rows {
        let (row_hours, rate) = row;
        let row_hours = service::parse_decimal(&row_hours).unwrap_or(Decimal::ZERO);
        let rate = service::parse_decimal(&rate).unwrap_or(Decimal::ZERO);
        hours = service::add20(hours, row_hours)?;
        amount = service::add20(amount, service::mul20(row_hours, rate)?)?;
    }
    let expense_sql = format!(
        "SELECT c.amount FROM project_costs c WHERE c.project_id = ? AND c.rebillable = 1 \
         AND c.voided_at IS NULL AND NOT {}",
        live_invoice("c")
    );
    let mut statement = conn.prepare(&expense_sql)?;
    let rows = statement
        .query_map(params![project_id], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut expenses = Decimal::ZERO;
    for row in rows {
        expenses = service::add20(
            expenses,
            service::parse_decimal(&row).unwrap_or(Decimal::ZERO),
        )?;
    }
    Ok(json!({
        "hours": crate::jsfmt::to_fixed(&hours, 2),
        "timeAmount": crate::money::money(&amount),
        "expenses": crate::money::money(&expenses),
        "total": crate::money::money(&service::add20(amount, expenses)?),
    }))
}

fn bill_time(conn: &Connection, now: i64, actor: Option<&str>, payload: &Value) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    let project = services_project(conn, &project_id)?;
    service::require_active(&project)?;
    let time_sql = format!(
        "SELECT t.id, t.member_id, t.hours, m.name, m.bill_rate FROM project_time t \
         JOIN project_members m ON m.id = t.member_id \
         WHERE t.project_id = ? AND t.billable = 1 AND NOT {}",
        live_invoice("t")
    );
    let mut statement = conn.prepare(&time_sql)?;
    let time_rows = statement
        .query_map(params![project.id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    // First-seen member order, like the TypeScript Map.
    let mut by_member: Vec<(String, Decimal, Decimal, Vec<String>)> = Vec::new();
    for (id, member_id, hours, _name, bill_rate) in time_rows {
        let hours = service::parse_decimal(&hours).unwrap_or(Decimal::ZERO);
        let rate = service::parse_decimal(&bill_rate).unwrap_or(Decimal::ZERO);
        if let Some(entry) = by_member
            .iter_mut()
            .find(|(member, _, _, _)| member == &member_id)
        {
            entry.1 = service::add20(entry.1, hours)?;
            entry.3.push(id);
        } else {
            by_member.push((member_id, hours, rate, vec![id]));
        }
    }
    let include_expenses = payload.get("includeExpenses").and_then(Value::as_bool) == Some(true);
    let expenses: Vec<(String, String)> = if include_expenses {
        let sql = format!(
            "SELECT c.id, c.amount FROM project_costs c WHERE c.project_id = ? AND c.rebillable = 1 \
             AND c.voided_at IS NULL AND NOT {}",
            live_invoice("c")
        );
        let mut statement = conn.prepare(&sql)?;
        let rows = statement.query_map(params![project.id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    } else {
        Vec::new()
    };
    let hour_item =
        service::project_item_id(conn, now, actor, "PROJ-JASA", "Jasa profesional", "jam")?;
    let mut lines: Vec<(String, String, String)> = Vec::new();
    let mut total = Decimal::ZERO;
    for (_, hours, rate, _) in &by_member {
        if *rate <= Decimal::ZERO {
            continue;
        }
        lines.push((
            hour_item.clone(),
            crate::jsfmt::to_fixed(hours, 2),
            crate::money::money(rate),
        ));
        total = service::add20(total, service::mul20(*hours, *rate)?)?;
    }
    if !expenses.is_empty() {
        let reimb =
            service::project_item_id(conn, now, actor, "PROJ-REIMB", "Penggantian biaya", "paket")?;
        for (_, amount) in &expenses {
            lines.push((reimb.clone(), "1".to_string(), amount.clone()));
            total = service::add20(
                total,
                service::parse_decimal(amount).unwrap_or(Decimal::ZERO),
            )?;
        }
    }
    if lines.is_empty() {
        return Err(Failure::conflict("nothing_to_bill"));
    }
    let tx = conn.unchecked_transaction()?;
    let invoice_id = service::create_project_invoice(
        &tx,
        now,
        actor,
        &project,
        &lines,
        opt_i64(payload, "issuedAtUtc"),
    )?;
    for (_, hours, rate, ids) in &by_member {
        if *rate <= Decimal::ZERO {
            continue;
        }
        for id in ids {
            tx.execute(
                "UPDATE project_time SET invoice_id = ? WHERE id = ?",
                params![invoice_id, id],
            )?;
        }
        let _ = hours;
    }
    for (id, _) in &expenses {
        tx.execute(
            "UPDATE project_costs SET invoice_id = ? WHERE id = ?",
            params![invoice_id, id],
        )?;
    }
    let billing_id = service::insert_billing(
        &tx,
        now,
        &service::BillingDraft {
            project_id: &project.id,
            kind: "time",
            description: "Jasa per jam",
            gross: total,
            retention: Decimal::ZERO,
            dp_recovery: Decimal::ZERO,
            invoice_id: &invoice_id,
        },
    )?;
    let response = service::read_billing(&tx, now, actor, &project.id, &billing_id)?;
    tx.commit()?;
    Ok(response)
}

fn bill_retainer(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    let project = services_project(conn, &project_id)?;
    service::require_active(&project)?;
    let amount = service::parse_decimal(&project.retainer_amount).unwrap_or(Decimal::ZERO);
    if amount <= Decimal::ZERO {
        return Err(Failure::invalid("retainer_amount_is_zero"));
    }
    let customer: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM customers WHERE id = ? AND deleted_at IS NULL",
            params![project.customer_id],
            |row| row.get(0),
        )
        .optional()?;
    if customer.is_none() {
        return Err(Failure::Plain(format!(
            "customer_not_found: {}",
            project.customer_id
        )));
    }
    let description = opt_str(payload, "description")
        .map(|value| crate::jsfmt::js_trim(&value).to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "Retainer".to_string());
    let tx = conn.unchecked_transaction()?;
    let item_id = service::project_item_id(
        &tx,
        now,
        actor,
        "PROJ-RETAINER",
        "Retainer bulanan",
        "bulan",
    )?;
    let invoice_id = service::create_project_invoice(
        &tx,
        now,
        actor,
        &project,
        &[(item_id, "1".to_string(), crate::money::money(&amount))],
        opt_i64(payload, "issuedAtUtc"),
    )?;
    let billing_id = service::insert_billing(
        &tx,
        now,
        &service::BillingDraft {
            project_id: &project.id,
            kind: "retainer",
            description: &description,
            gross: amount,
            retention: Decimal::ZERO,
            dp_recovery: Decimal::ZERO,
            invoice_id: &invoice_id,
        },
    )?;
    crate::audit::write(
        &tx,
        now,
        actor,
        crate::audit::Entry {
            actor,
            entity: "project",
            entity_id: &project.id,
            action: "update",
            before: None,
            after: Some(json!({ "retainer": billing_id })),
        },
    )
    .map_err(|error| Failure::Plain(error.to_string()))?;
    let response = service::read_billing(&tx, now, actor, &project.id, &billing_id)?;
    tx.commit()?;
    Ok(response)
}
