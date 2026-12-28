//! `budget:*` channel handlers (TODO 8).
//!
//! Mirrors `src/main/budget/service.ts`: yearly budgets per income / expense
//! account by month, actuals from the ledger (local months), and the
//! variance report. Errors are plain messages the module dispatcher answers
//! as `INTERNAL_ERROR`.

use rusqlite::{params, Connection, OptionalExtension};
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Value};

use crate::audit::{self, Entry};
use crate::dispatch::Core;
use crate::guard;
use crate::jsfmt::{js_trim, parse_decimal, round_significant, to_fixed};
use crate::localtime::local_midnight;
use crate::reports::sqlite_message;

const MONTHS: [u32; 12] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

fn overflow() -> String {
    "[DecimalError] overflow".to_string()
}

fn d_add(left: Decimal, right: Decimal) -> Result<Decimal, String> {
    left.checked_add(right)
        .map(|value| round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn d_sub(left: Decimal, right: Decimal) -> Result<Decimal, String> {
    left.checked_sub(right)
        .map(|value| round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn d_mul(left: Decimal, right: Decimal) -> Result<Decimal, String> {
    left.checked_mul(right)
        .map(|value| round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn d_div(left: Decimal, right: Decimal) -> Result<Decimal, String> {
    left.checked_div(right)
        .map(|value| round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn whole(value: Decimal) -> Decimal {
    value.round_dp_with_strategy(0, RoundingStrategy::MidpointAwayFromZero)
}

fn real_to_decimal(value: f64, // REAL: src/main/budget/service.ts:91
) -> Decimal {
    if value.is_finite() {
        parse_decimal(&format!("{value}")).unwrap_or(Decimal::ZERO)
    } else {
        Decimal::ZERO
    }
}

fn text(payload: &Value, key: &str) -> String {
    payload
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn integer(payload: &Value, key: &str) -> i64 {
    payload
        .get(key)
        .and_then(crate::validate::json_integer)
        .unwrap_or(0)
}

struct AccountRow {
    id: String,
    code: String,
    name: String,
    kind: String,
}

fn budget_accounts(conn: &Connection) -> Result<Vec<AccountRow>, String> {
    let mut statement = conn
        .prepare(
            "SELECT id, code, name, type FROM chart_of_accounts
             WHERE type IN ('revenue','expense') AND is_active = 1
             ORDER BY code ASC",
        )
        .map_err(|error| sqlite_message(&error))?;
    let rows = statement
        .query_map([], |row| {
            Ok(AccountRow {
                id: row.get(0)?,
                code: row.get(1)?,
                name: row.get(2)?,
                kind: row.get(3)?,
            })
        })
        .map_err(|error| sqlite_message(&error))?;
    let mut accounts = Vec::new();
    for row in rows {
        accounts.push(row.map_err(|error| sqlite_message(&error))?);
    }
    Ok(accounts)
}

fn list_budgets(conn: &Connection) -> Result<Vec<Value>, String> {
    let mut statement = conn
        .prepare(
            "SELECT b.id, b.year, b.name,
               coalesce(SUM(CASE WHEN a.type = 'revenue' THEN CAST(l.amount AS REAL) END), 0) AS income,
               coalesce(SUM(CASE WHEN a.type = 'expense' THEN CAST(l.amount AS REAL) END), 0) AS expense
             FROM budgets b
             LEFT JOIN budget_lines l ON l.budget_id = b.id
             LEFT JOIN chart_of_accounts a ON a.id = l.account_id
             GROUP BY b.id ORDER BY b.year DESC, b.name COLLATE NOCASE",
        )
        .map_err(|error| sqlite_message(&error))?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, f64>(3)?, // REAL: src/main/budget/service.ts:108
                row.get::<_, f64>(4)?, // REAL: src/main/budget/service.ts:109
            ))
        })
        .map_err(|error| sqlite_message(&error))?;
    let mut budgets = Vec::new();
    for row in rows {
        let (id, year, name, income, expense) = row.map_err(|error| sqlite_message(&error))?;
        budgets.push(json!({
            "id": id,
            "year": year,
            "name": name,
            "income": to_fixed(&real_to_decimal(income), 0),
            "expense": to_fixed(&real_to_decimal(expense), 0),
        }));
    }
    Ok(budgets)
}

fn get_budget(conn: &Connection, id: &str) -> Result<Value, String> {
    let budgets = list_budgets(conn)?;
    let Some(mut summary) = budgets
        .into_iter()
        .find(|budget| budget["id"].as_str() == Some(id))
    else {
        return Err(format!("budget_not_found: {id}"));
    };
    let mut by_account: Vec<(String, [String; 12])> = Vec::new();
    {
        let mut statement = conn
            .prepare("SELECT account_id, month, amount FROM budget_lines WHERE budget_id = ?")
            .map_err(|error| sqlite_message(&error))?;
        let rows = statement
            .query_map(params![id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(|error| sqlite_message(&error))?;
        for row in rows {
            let (account_id, month, amount) = row.map_err(|error| sqlite_message(&error))?;
            let months = match by_account
                .iter()
                .position(|(known, _)| known == &account_id)
            {
                Some(index) => &mut by_account[index].1,
                None => {
                    by_account.push((account_id, std::array::from_fn(|_| "0".to_string())));
                    let Some((_, months)) = by_account.last_mut() else {
                        continue;
                    };
                    months
                }
            };
            if (1..=12).contains(&month) {
                months[(month - 1) as usize] = amount;
            }
        }
    }
    let mut accounts = Vec::new();
    for account in budget_accounts(conn)? {
        let months = by_account
            .iter()
            .find(|(known, _)| known == &account.id)
            .map(|(_, months)| months.clone())
            .unwrap_or_else(|| std::array::from_fn(|_| "0".to_string()));
        accounts.push(json!({
            "accountId": account.id,
            "code": account.code,
            "name": account.name,
            "type": account.kind,
            "months": months,
        }));
    }
    summary["accounts"] = Value::Array(accounts);
    Ok(summary)
}

fn month_bounds(year: i32, month: u32) -> (i64, i64) {
    let start = local_midnight(year, month, 1).unwrap_or(0);
    let (next_year, next_month) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    let end = local_midnight(next_year, next_month, 1).unwrap_or(0) - 1;
    (start, end)
}

/// Actual per account per month for a year, keyed by account id.
fn actuals_for(conn: &Connection, year: i32) -> Result<Vec<(String, [Decimal; 12])>, String> {
    let mut out: Vec<(String, [Decimal; 12])> = Vec::new();
    let mut statement = conn
        .prepare(
            "SELECT l.account_id, a.type,
               SUM(CAST(l.debit AS REAL)) AS debit, SUM(CAST(l.credit AS REAL)) AS credit
             FROM journal_entry_lines l
             JOIN journal_entries e ON e.id = l.journal_entry_id
             JOIN chart_of_accounts a ON a.id = l.account_id
             WHERE e.deleted_at IS NULL AND a.type IN ('revenue','expense')
               AND e.ts_utc BETWEEN ? AND ?
             GROUP BY l.account_id, a.type",
        )
        .map_err(|error| sqlite_message(&error))?;
    for month in MONTHS {
        let (start, end) = month_bounds(year, month);
        let rows = statement
            .query_map(params![start, end], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<f64>>(2)?, // REAL: src/main/budget/service.ts:74
                    row.get::<_, Option<f64>>(3)?, // REAL: src/main/budget/service.ts:74
                ))
            })
            .map_err(|error| sqlite_message(&error))?;
        for row in rows {
            let (account_id, kind, debit, credit) = row.map_err(|error| sqlite_message(&error))?;
            let debit = real_to_decimal(debit.unwrap_or(0.0));
            let credit = real_to_decimal(credit.unwrap_or(0.0));
            let amount = whole(if kind == "revenue" {
                d_sub(credit, debit)?
            } else {
                d_sub(debit, credit)?
            });
            let index = match out.iter().position(|(known, _)| known == &account_id) {
                Some(index) => index,
                None => {
                    out.push((account_id, [Decimal::ZERO; 12]));
                    out.len() - 1
                }
            };
            out[index].1[(month - 1) as usize] = amount;
        }
    }
    Ok(out)
}

fn create(
    conn: &Connection,
    payload: &Value,
    ctx_actor: Option<&str>,
    now: i64,
) -> Result<Value, String> {
    let name = js_trim(&text(payload, "name")).to_string();
    if name.is_empty() {
        return Err("budget_name_required".to_string());
    }
    let year = integer(payload, "year") as i32;
    if !(2000..=2100).contains(&year) {
        return Err(format!("invalid_year: {year}"));
    }
    let clash: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM budgets WHERE year = ? AND name = ? COLLATE NOCASE",
            params![year, name],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| sqlite_message(&error))?;
    if clash.is_some() {
        return Err("budget_name_taken".to_string());
    }
    let id = nanoid::nanoid!();
    let from_actual_year = payload
        .get("fromActualYear")
        .and_then(crate::validate::json_integer);
    let growth_pct = payload
        .get("growthPct")
        .and_then(Value::as_str)
        .unwrap_or("0")
        .to_string();
    let growth = d_add(
        d_div(
            parse_decimal(if growth_pct.is_empty() {
                "0"
            } else {
                &growth_pct
            })
            .map_err(|error| error.to_string())?,
            Decimal::from(100),
        )?,
        Decimal::ONE,
    )?;

    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    transaction
        .execute(
            "INSERT INTO budgets (id, year, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            params![id, year, name, now, now],
        )
        .map_err(|error| sqlite_message(&error))?;
    if let Some(source_year) = from_actual_year {
        let mut insert = transaction
            .prepare(
                "INSERT INTO budget_lines (id, budget_id, account_id, month, amount) VALUES (?, ?, ?, ?, ?)",
            )
            .map_err(|error| sqlite_message(&error))?;
        for (account_id, months) in actuals_for(&transaction, source_year as i32)? {
            for (index, amount) in months.iter().enumerate() {
                let value = whole(d_mul(*amount, growth)?);
                if !value.is_zero() {
                    insert
                        .execute(params![
                            nanoid::nanoid!(),
                            id,
                            account_id,
                            (index + 1) as i64,
                            to_fixed(&value, 0)
                        ])
                        .map_err(|error| sqlite_message(&error))?;
                }
            }
        }
    }
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;

    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "budget",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(json!({ "year": year, "name": name })),
        },
    )
    .map_err(|error| error.to_string())?;
    get_budget(conn, &id)
}

fn save_lines(
    conn: &Connection,
    payload: &Value,
    ctx_actor: Option<&str>,
    now: i64,
) -> Result<Value, String> {
    let budget_id = text(payload, "budgetId");
    get_budget(conn, &budget_id)?;
    let allowed: Vec<String> = budget_accounts(conn)?
        .into_iter()
        .map(|account| account.id)
        .collect();
    let accounts = payload
        .get("accounts")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    {
        let mut delete = transaction
            .prepare("DELETE FROM budget_lines WHERE budget_id = ? AND account_id = ?")
            .map_err(|error| sqlite_message(&error))?;
        let mut insert = transaction
            .prepare(
                "INSERT INTO budget_lines (id, budget_id, account_id, month, amount) VALUES (?, ?, ?, ?, ?)",
            )
            .map_err(|error| sqlite_message(&error))?;
        for account in &accounts {
            let account_id = account
                .get("accountId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if !allowed.contains(&account_id) {
                return Err(format!("account_not_budgetable: {account_id}"));
            }
            let months = account
                .get("months")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if months.len() != 12 {
                return Err("budget_needs_12_months".to_string());
            }
            delete
                .execute(params![budget_id, account_id])
                .map_err(|error| sqlite_message(&error))?;
            for (index, raw) in months.iter().enumerate() {
                let raw = raw.as_str().unwrap_or("0");
                let value = parse_decimal(if raw.is_empty() { "0" } else { raw })
                    .map_err(|_| format!("invalid_amount: {raw}"))?;
                let rounded = whole(value);
                if !rounded.is_zero() {
                    insert
                        .execute(params![
                            nanoid::nanoid!(),
                            budget_id,
                            account_id,
                            (index + 1) as i64,
                            to_fixed(&rounded, 0)
                        ])
                        .map_err(|error| sqlite_message(&error))?;
                }
            }
        }
        transaction
            .execute(
                "UPDATE budgets SET updated_at = ? WHERE id = ?",
                params![now, budget_id],
            )
            .map_err(|error| sqlite_message(&error))?;
    }
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "budget",
            entity_id: &budget_id,
            action: "update",
            before: None,
            after: Some(json!({ "accounts": accounts.len() })),
        },
    )
    .map_err(|error| error.to_string())?;
    get_budget(conn, &budget_id)
}

fn delete(
    conn: &Connection,
    payload: &Value,
    ctx_actor: Option<&str>,
    now: i64,
) -> Result<Value, String> {
    let id = text(payload, "id");
    get_budget(conn, &id)?;
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    transaction
        .execute("DELETE FROM budget_lines WHERE budget_id = ?", params![id])
        .map_err(|error| sqlite_message(&error))?;
    transaction
        .execute("DELETE FROM budgets WHERE id = ?", params![id])
        .map_err(|error| sqlite_message(&error))?;
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "budget",
            entity_id: &id,
            action: "delete",
            before: None,
            after: None,
        },
    )
    .map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true }))
}

fn vs_actual(conn: &Connection, payload: &Value) -> Result<Value, String> {
    let month = integer(payload, "month");
    if !(1..=12).contains(&month) {
        return Err(format!("invalid_month: {month}"));
    }
    let budget = get_budget(conn, &text(payload, "budgetId"))?;
    let year = budget["year"].as_i64().unwrap_or(0) as i32;
    let actuals = actuals_for(conn, year)?;
    let zero = Decimal::ZERO;
    let mut income_budget = zero;
    let mut income_actual = zero;
    let mut expense_budget = zero;
    let mut expense_actual = zero;
    let mut rows = Vec::new();
    for account in budget["accounts"].as_array().cloned().unwrap_or_default() {
        let months: Vec<Decimal> = account["months"]
            .as_array()
            .map(|values| {
                values
                    .iter()
                    .map(|value| {
                        value
                            .as_str()
                            .and_then(|text| parse_decimal(text).ok())
                            .unwrap_or(Decimal::ZERO)
                    })
                    .collect()
            })
            .unwrap_or_default();
        let account_id = account["accountId"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        let actual = actuals
            .iter()
            .find(|(known, _)| known == &account_id)
            .map(|(_, values)| *values)
            .unwrap_or([Decimal::ZERO; 12]);
        let mut budget_ytd = zero;
        let mut actual_ytd = zero;
        let mut budget_total = zero;
        for (index, value) in actual.iter().take(month as usize).enumerate() {
            budget_ytd = d_add(budget_ytd, *months.get(index).unwrap_or(&zero))?;
            actual_ytd = d_add(actual_ytd, *value)?;
        }
        for value in &months {
            budget_total = d_add(budget_total, *value)?;
        }
        if budget_ytd.is_zero() && actual_ytd.is_zero() && budget_total.is_zero() {
            continue;
        }
        let kind = account["type"].as_str().unwrap_or_default();
        if kind == "revenue" {
            income_budget = d_add(income_budget, budget_ytd)?;
            income_actual = d_add(income_actual, actual_ytd)?;
        } else {
            expense_budget = d_add(expense_budget, budget_ytd)?;
            expense_actual = d_add(expense_actual, actual_ytd)?;
        }
        let used_pct = if budget_ytd.is_zero() {
            Value::Null
        } else {
            Value::String(to_fixed(
                &d_mul(d_div(actual_ytd, budget_ytd)?, Decimal::from(100))?,
                1,
            ))
        };
        rows.push(json!({
            "accountId": account_id,
            "code": account["code"],
            "name": account["name"],
            "type": kind,
            "budgetMonth": to_fixed(months.get((month - 1) as usize).unwrap_or(&zero), 0),
            "actualMonth": to_fixed(&actual[(month - 1) as usize], 0),
            "budgetYtd": to_fixed(&budget_ytd, 0),
            "actualYtd": to_fixed(&actual_ytd, 0),
            "varianceYtd": to_fixed(&d_sub(actual_ytd, budget_ytd)?, 0),
            "usedPct": used_pct,
        }));
    }
    Ok(json!({
        "budgetId": budget["id"],
        "year": year,
        "month": month,
        "rows": rows,
        "totals": {
            "income": {
                "budgetYtd": to_fixed(&income_budget, 0),
                "actualYtd": to_fixed(&income_actual, 0),
            },
            "expense": {
                "budgetYtd": to_fixed(&expense_budget, 0),
                "actualYtd": to_fixed(&expense_actual, 0),
            },
            "profit": {
                "budgetYtd": to_fixed(&d_sub(income_budget, expense_budget)?, 0),
                "actualYtd": to_fixed(&d_sub(income_actual, expense_actual)?, 0),
            },
        },
    }))
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let now = core.now();
    let result = match channel {
        "budget:list" => {
            list_budgets(&core.conn).map(|budgets| json!({ "ok": true, "budgets": budgets }))
        }
        "budget:get" => get_budget(&core.conn, &text(payload, "id"))
            .map(|budget| json!({ "ok": true, "budget": budget })),
        "budget:create" => create(&core.conn, payload, ctx_actor, now)
            .map(|budget| json!({ "ok": true, "budget": budget })),
        "budget:saveLines" => save_lines(&core.conn, payload, ctx_actor, now)
            .map(|budget| json!({ "ok": true, "budget": budget })),
        "budget:delete" => delete(&core.conn, payload, ctx_actor, now),
        "budget:vsActual" => {
            vs_actual(&core.conn, payload).map(|report| json!({ "ok": true, "report": report }))
        }
        _ => return guard::internal_error("not wired"),
    };
    match result {
        Ok(value) => value,
        Err(message) => guard::internal_error(&message),
    }
}
