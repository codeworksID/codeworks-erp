//! `construction:*` channel handlers (TODO 16).
//!
//! A port of `src/main/projects/construction.ts`: the RAB budget against
//! actual cost, change orders and the down payment.

use rusqlite::{params, Connection};
use rust_decimal::Decimal;
use serde_json::{json, Value};

use crate::dispatch::Core;
use crate::guard;

use crate::projects::service::{self, Failure, PResult, ProjectRow};

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let now = core.now();
    let conn = &core.conn;
    match channel {
        "construction:get" => finish(get(conn, payload, now)),
        "construction:saveBudgetLine" => finish(save_budget_line(conn, now, payload)),
        "construction:deleteBudgetLine" => finish(delete_budget_line(conn, payload)),
        "construction:addChangeOrder" => finish(add_change_order(conn, now, ctx_actor, payload)),
        "construction:deleteChangeOrder" => finish(delete_change_order(conn, now, payload)),
        "construction:billDownPayment" => finish(bill_down_payment(conn, now, ctx_actor, payload)),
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

fn construction_project(conn: &Connection, project_id: &str) -> PResult<ProjectRow> {
    let project = service::read_row(conn, project_id)?;
    service::require_kind(&project, "construction")?;
    Ok(project)
}

fn get(conn: &Connection, payload: &Value, now: i64) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    Ok(json!({
        "ok": true,
        "budgetLines": list_budget_lines(conn, &project_id)?,
        "budget": budget_vs_actual(conn, &project_id, now)?,
        "changeOrders": list_change_orders(conn, &project_id)?,
    }))
}

fn list_budget_lines(conn: &Connection, project_id: &str) -> PResult<Vec<Value>> {
    let mut statement = conn.prepare(
        "SELECT id, category, description, qty, unit, unit_cost, amount \
         FROM project_budget_lines WHERE project_id = ? ORDER BY sort ASC, rowid ASC",
    )?;
    let rows = statement
        .query_map(params![project_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows
        .into_iter()
        .map(
            |(id, category, description, qty, unit, unit_cost, amount)| {
                let category = if service::COST_CATEGORIES.contains(&category.as_str()) {
                    category
                } else {
                    "overhead".to_string()
                };
                json!({
                    "id": id,
                    "category": category,
                    "description": description,
                    "qty": qty,
                    "unit": unit,
                    "unitCost": unit_cost,
                    "amount": amount,
                })
            },
        )
        .collect())
}

fn save_budget_line(conn: &Connection, now: i64, payload: &Value) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    construction_project(conn, &project_id)?;
    let description =
        crate::jsfmt::js_trim(&opt_str(payload, "description").unwrap_or_default()).to_string();
    if description.is_empty() {
        return Err(Failure::invalid("description_required"));
    }
    let category = service::require_category(&opt_str(payload, "category").unwrap_or_default())?;
    let qty = service::dec(
        &opt_str(payload, "qty").unwrap_or_default(),
        "qty",
        false,
        None,
    )?;
    let unit_cost = service::dec(
        &opt_str(payload, "unitCost").unwrap_or_default(),
        "unit_cost",
        true,
        None,
    )?;
    let amount = crate::money::money(&service::mul20(qty, unit_cost)?);
    let unit = opt_str(payload, "unit")
        .map(|value| crate::jsfmt::js_trim(&value).to_string())
        .filter(|value| !value.is_empty());
    let id = match opt_str(payload, "id") {
        Some(id) => {
            let changes = conn.execute(
                "UPDATE project_budget_lines SET category = ?, description = ?, qty = ?, \
                 unit = ?, unit_cost = ?, amount = ? WHERE id = ? AND project_id = ?",
                params![
                    category,
                    description,
                    service::canonical(&qty),
                    unit,
                    crate::money::money(&unit_cost),
                    amount,
                    id,
                    project_id
                ],
            )?;
            if changes == 0 {
                return Err(Failure::not_found(format!("budget_line_not_found: {id}")));
            }
            id
        }
        None => {
            let id = nanoid::nanoid!();
            let sort: i64 = conn.query_row(
                "SELECT COALESCE(MAX(sort), 0) + 1 AS s FROM project_budget_lines \
                 WHERE project_id = ?",
                params![project_id],
                |row| row.get(0),
            )?;
            conn.execute(
                "INSERT INTO project_budget_lines \
                 (id, project_id, category, description, qty, unit, unit_cost, amount, sort, created_at) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    id,
                    project_id,
                    category,
                    description,
                    service::canonical(&qty),
                    unit,
                    crate::money::money(&unit_cost),
                    amount,
                    sort,
                    now
                ],
            )?;
            id
        }
    };
    let line = list_budget_lines(conn, &project_id)?
        .into_iter()
        .find(|value| value.get("id").and_then(Value::as_str) == Some(&id))
        .ok_or_else(|| Failure::Plain("budget_line_not_saved".to_string()))?;
    Ok(json!({ "ok": true, "line": line }))
}

fn delete_budget_line(conn: &Connection, payload: &Value) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    construction_project(conn, &project_id)?;
    let id = opt_str(payload, "id").unwrap_or_default();
    conn.execute(
        "DELETE FROM project_budget_lines WHERE id = ? AND project_id = ?",
        params![id, project_id],
    )?;
    Ok(json!({ "ok": true }))
}

fn budget_vs_actual(conn: &Connection, project_id: &str, _now: i64) -> PResult<Vec<Value>> {
    let mut budget: Vec<(String, Decimal)> = Vec::new();
    for line in list_budget_lines(conn, project_id)? {
        let category = line
            .get("category")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let amount = line
            .get("amount")
            .and_then(Value::as_str)
            .and_then(service::parse_decimal)
            .unwrap_or(Decimal::ZERO);
        add_to(&mut budget, category, amount)?;
    }
    let mut actual: Vec<(String, Decimal)> = Vec::new();
    let mut costs = conn.prepare(
        "SELECT category, amount FROM project_costs WHERE project_id = ? AND voided_at IS NULL",
    )?;
    let rows = costs.query_map(params![project_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    for row in rows {
        let (category, amount) = row?;
        add_to(
            &mut actual,
            category,
            service::parse_decimal(&amount).unwrap_or(Decimal::ZERO),
        )?;
    }
    let mut bills = conn.prepare(
        "SELECT d.category, v.subtotal FROM project_documents d \
         JOIN vendor_bills v ON v.id = d.doc_id \
         WHERE d.project_id = ? AND d.doc_type = 'vendor_bill' AND v.deleted_at IS NULL \
           AND v.status NOT IN ('void', 'draft')",
    )?;
    let rows = bills.query_map(params![project_id], |row| {
        Ok((row.get::<_, Option<String>>(0)?, row.get::<_, String>(1)?))
    })?;
    for row in rows {
        let (category, subtotal) = row?;
        add_to(
            &mut actual,
            category.unwrap_or_else(|| "unassigned".to_string()),
            service::parse_decimal(&subtotal).unwrap_or(Decimal::ZERO),
        )?;
    }
    let row = |category: &str, budget: Decimal, actual: Decimal| -> PResult<Value> {
        let used_pct = if budget > Decimal::ZERO {
            crate::jsfmt::to_fixed(
                &service::mul20(service::div20(actual, budget)?, Decimal::from(100))?,
                1,
            )
        } else {
            String::new()
        };
        Ok(json!({
            "category": category,
            "budget": crate::money::money(&budget),
            "actual": crate::money::money(&actual),
            "usedPct": if used_pct.is_empty() { Value::Null } else { json!(used_pct) },
        }))
    };
    let mut rows_out = Vec::new();
    for category in service::COST_CATEGORIES {
        rows_out.push(row(
            category,
            lookup(&budget, category),
            lookup(&actual, category),
        )?);
    }
    let (_, co_budget) = service::change_order_totals(conn, project_id)?;
    if !co_budget.is_zero() {
        rows_out.push(row("changeOrders", co_budget, Decimal::ZERO)?);
    }
    let unassigned = lookup(&actual, "unassigned");
    if !unassigned.is_zero() {
        rows_out.push(row("unassigned", Decimal::ZERO, unassigned)?);
    }
    Ok(rows_out)
}

fn add_to(map: &mut Vec<(String, Decimal)>, key: String, value: Decimal) -> PResult<()> {
    if let Some(entry) = map.iter_mut().find(|(name, _)| name == &key) {
        entry.1 = service::add20(entry.1, value)?;
    } else {
        map.push((key, value));
    }
    Ok(())
}

fn lookup(map: &[(String, Decimal)], key: &str) -> Decimal {
    map.iter()
        .find(|(name, _)| name == key)
        .map(|(_, value)| *value)
        .unwrap_or(Decimal::ZERO)
}

fn list_change_orders(conn: &Connection, project_id: &str) -> PResult<Vec<Value>> {
    let mut statement = conn.prepare(
        "SELECT id, number, date, description, amount, budget_amount \
         FROM project_change_orders WHERE project_id = ? ORDER BY date ASC, rowid ASC",
    )?;
    let rows = statement
        .query_map(params![project_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows
        .into_iter()
        .map(|(id, number, date, description, amount, budget_amount)| {
            json!({
                "id": id,
                "number": number,
                "date": date,
                "description": description,
                "amount": amount,
                "budgetAmount": budget_amount,
            })
        })
        .collect())
}

fn add_change_order(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    let project = construction_project(conn, &project_id)?;
    service::require_active(&project)?;
    let description =
        crate::jsfmt::js_trim(&opt_str(payload, "description").unwrap_or_default()).to_string();
    if description.is_empty() {
        return Err(Failure::invalid("description_required"));
    }
    let sign = if payload.get("deduct").and_then(Value::as_bool) == Some(true) {
        -Decimal::ONE
    } else {
        Decimal::ONE
    };
    let amount = service::mul20(
        service::dec(
            &opt_str(payload, "amount").unwrap_or_default(),
            "amount",
            false,
            None,
        )?,
        sign,
    )?;
    let budget_amount = service::mul20(
        service::dec(
            &opt_str(payload, "budgetAmount").unwrap_or_else(|| "0".to_string()),
            "budget_amount",
            true,
            None,
        )?,
        sign,
    )?;
    if service::add20(service::contract_total(conn, &project)?, amount)?
        < service::billing_totals(conn, &project.id)?.gross
    {
        return Err(Failure::conflict("contract_below_billed"));
    }
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) AS n FROM project_change_orders WHERE project_id = ?",
        params![project.id],
        |row| row.get(0),
    )?;
    let id = nanoid::nanoid!();
    let date = opt_i64(payload, "date").unwrap_or_default();
    conn.execute(
        "INSERT INTO project_change_orders \
         (id, project_id, number, date, description, amount, budget_amount, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            id,
            project.id,
            format!("CO-{:03}", count + 1),
            date,
            description,
            crate::money::money(&amount),
            crate::money::money(&budget_amount),
            now
        ],
    )?;
    let created = list_change_orders(conn, &project.id)?
        .into_iter()
        .find(|value| value.get("id").and_then(Value::as_str) == Some(&id))
        .ok_or_else(|| Failure::Plain("change_order_not_created".to_string()))?;
    crate::audit::write(
        conn,
        now,
        actor,
        crate::audit::Entry {
            actor,
            entity: "project",
            entity_id: &project.id,
            action: "update",
            before: None,
            after: Some(json!({ "changeOrder": created.clone() })),
        },
    )
    .map_err(|error| Failure::Plain(error.to_string()))?;
    Ok(json!({ "ok": true, "changeOrder": created }))
}

fn delete_change_order(conn: &Connection, now: i64, payload: &Value) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    let project = construction_project(conn, &project_id)?;
    let id = opt_str(payload, "id").unwrap_or_default();
    let amount: Option<String> = conn
        .query_row(
            "SELECT amount FROM project_change_orders WHERE id = ? AND project_id = ?",
            params![id, project_id],
            |row| row.get(0),
        )
        .ok();
    let Some(amount) = amount else {
        return Err(Failure::not_found(format!("change_order_not_found: {id}")));
    };
    let amount = service::parse_decimal(&amount).unwrap_or(Decimal::ZERO);
    let total = service::contract_total(conn, &project)?;
    if service::sub20(total, amount)? < service::billing_totals(conn, &project.id)?.gross {
        return Err(Failure::conflict("contract_below_billed"));
    }
    conn.execute(
        "DELETE FROM project_change_orders WHERE id = ?",
        params![id],
    )?;
    let _ = now;
    Ok(json!({ "ok": true }))
}

fn bill_down_payment(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    let project = construction_project(conn, &project_id)?;
    service::require_active(&project)?;
    let pct = service::parse_decimal(&project.down_payment_pct).unwrap_or(Decimal::ZERO);
    if pct <= Decimal::ZERO {
        return Err(Failure::invalid("down_payment_pct_is_zero"));
    }
    let totals = service::billing_totals(conn, &project.id)?;
    if totals.dp_billed > Decimal::ZERO {
        return Err(Failure::conflict("down_payment_already_billed"));
    }
    if totals.gross > Decimal::ZERO {
        return Err(Failure::conflict("termin_already_billed"));
    }
    let amount = service::round2(service::div20(
        service::mul20(service::contract_total(conn, &project)?, pct)?,
        Decimal::from(100),
    )?);
    if amount <= Decimal::ZERO {
        return Err(Failure::invalid("contract_is_zero"));
    }
    let issued_at = opt_i64(payload, "issuedAtUtc");
    let tx = conn.unchecked_transaction()?;
    let item_id =
        service::project_item_id(&tx, now, actor, "PROJ-DP", "Uang muka proyek", "paket")?;
    let invoice_id = service::create_project_invoice(
        &tx,
        now,
        actor,
        &project,
        &[(item_id, "1".to_string(), crate::money::money(&amount))],
        issued_at,
    )?;
    let billing_id = service::insert_billing(
        &tx,
        now,
        &service::BillingDraft {
            project_id: &project.id,
            kind: "down_payment",
            description: &format!("Uang muka {}%", service::round0(pct)),
            gross: amount,
            retention: Decimal::ZERO,
            dp_recovery: Decimal::ZERO,
            invoice_id: &invoice_id,
        },
    )?;
    let response = service::read_billing(&tx, now, actor, &project.id, &billing_id)?;
    tx.commit()?;
    Ok(response)
}
