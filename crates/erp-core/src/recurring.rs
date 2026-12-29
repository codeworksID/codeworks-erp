//! `recurring:*` channel handlers (TODO 15).
//!
//! A port of `src/main/recurring/service.ts` (the TypeScript is the oracle):
//! recurring invoice templates and `recurring:runDue`, which creates one
//! draft invoice per due occurrence.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};

use crate::audit::{self, Entry};
use crate::commerce::{self, TaxableLine};
use crate::dispatch::Core;
use crate::guard;
use crate::inventory;
use crate::localtime;
use crate::masters;
use crate::region;
use crate::sales;

type PResult<T> = Result<T, String>;

const SELECT: &str = "r.id, r.customer_id, c.name AS customer_name, r.currency_code, \
     r.lines_json, r.interval, r.next_run_date, r.end_date, r.is_active, r.last_invoice_id, \
     r.created_at, r.updated_at, r.prices_include_tax";
const FROM: &str = "recurring_invoices r LEFT JOIN customers c ON c.id = r.customer_id";
const MAX_CATCH_UP: usize = 24;

fn sqlite_message(error: &rusqlite::Error) -> String {
    match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) => message.clone(),
        other => other.to_string(),
    }
}

fn opt_text(payload: &Value, key: &str) -> Option<String> {
    payload.get(key).and_then(Value::as_str).map(str::to_string)
}

fn opt_bool(payload: &Value, key: &str) -> Option<bool> {
    payload.get(key).and_then(Value::as_bool)
}

fn has_key(payload: &Value, key: &str) -> bool {
    payload.get(key).is_some()
}

struct Row {
    id: String,
    customer_id: String,
    customer_name: Option<String>,
    currency_code: String,
    lines_json: String,
    interval: String,
    next_run_date: String,
    end_date: Option<String>,
    is_active: i64,
    last_invoice_id: Option<String>,
    created_at: i64,
    updated_at: i64,
    prices_include_tax: bool,
}

fn read_row_from(row: &rusqlite::Row<'_>) -> rusqlite::Result<Row> {
    Ok(Row {
        id: row.get(0)?,
        customer_id: row.get(1)?,
        customer_name: row.get(2)?,
        currency_code: row.get(3)?,
        lines_json: row.get(4)?,
        interval: row.get(5)?,
        next_run_date: row.get(6)?,
        end_date: row.get(7)?,
        is_active: row.get(8)?,
        last_invoice_id: row.get(9)?,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
        prices_include_tax: row.get::<_, i64>(12)? == 1,
    })
}

fn parse_lines(json_text: &str) -> Value {
    match serde_json::from_str::<Value>(json_text) {
        Ok(Value::Array(lines)) => Value::Array(lines),
        _ => Value::Array(Vec::new()),
    }
}

fn to_shape(row: &Row) -> Value {
    let mut shape = json!({
        "id": row.id,
        "customerId": row.customer_id,
        "customerName": row.customer_name,
        "currencyCode": row.currency_code,
        "lines": parse_lines(&row.lines_json),
        "interval": row.interval,
        "nextRunDate": row.next_run_date,
        "endDate": row.end_date,
        "isActive": row.is_active == 1,
        "lastInvoiceId": row.last_invoice_id,
        "createdAt": row.created_at,
        "updatedAt": row.updated_at,
    });
    // Like the other documents: the key is there only when it is true.
    if row.prices_include_tax {
        shape["pricesIncludeTax"] = Value::Bool(true);
    }
    shape
}

fn read_row(conn: &Connection, id: &str) -> PResult<Option<Row>> {
    conn.query_row(
        &format!("SELECT {SELECT} FROM {FROM} WHERE r.id = ?"),
        params![id],
        read_row_from,
    )
    .optional()
    .map_err(|error| sqlite_message(&error))
}

fn parse_date(value: &str) -> Option<(i32, u32, u32)> {
    let bytes = value.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    if !bytes
        .iter()
        .enumerate()
        .all(|(index, byte)| index == 4 || index == 7 || byte.is_ascii_digit())
    {
        return None;
    }
    let year = value[0..4].parse::<i32>().ok()?;
    let month = value[5..7].parse::<u32>().ok()?;
    let day = value[8..10].parse::<u32>().ok()?;
    chrono::NaiveDate::from_ymd_opt(year, month, day)?;
    Some((year, month, day))
}

fn assert_date(value: &str, field: &str) -> PResult<()> {
    if parse_date(value).is_none() {
        return Err(format!("invalid_{field}: {value}"));
    }
    Ok(())
}

fn format_date(date: chrono::NaiveDate) -> String {
    use chrono::Datelike;
    format!("{:04}-{:02}-{:02}", date.year(), date.month(), date.day())
}

fn advance_date(value: &str, interval: &str) -> PResult<String> {
    use chrono::{Datelike, Duration, NaiveDate};
    let (year, month, day) = parse_date(value).ok_or_else(|| format!("invalid_date: {value}"))?;
    if interval == "weekly" {
        let date = NaiveDate::from_ymd_opt(year, month, day)
            .ok_or_else(|| format!("invalid_date: {value}"))?;
        return Ok(format_date(date + Duration::days(7)));
    }
    let (next_year, next_month) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    let first = NaiveDate::from_ymd_opt(next_year, next_month, 1)
        .ok_or_else(|| format!("invalid_date: {value}"))?;
    let last_day = if next_month == 12 {
        NaiveDate::from_ymd_opt(next_year + 1, 1, 1)
    } else {
        NaiveDate::from_ymd_opt(next_year, next_month + 1, 1)
    }
    .ok_or_else(|| format!("invalid_date: {value}"))?
    .pred_opt()
    .ok_or_else(|| format!("invalid_date: {value}"))?;
    let clamped = day.min(last_day.day());
    Ok(format_date(first.with_day(clamped).unwrap_or(first)))
}

fn local_midnight(value: &str) -> PResult<i64> {
    let (year, month, day) = parse_date(value).ok_or_else(|| format!("invalid_date: {value}"))?;
    localtime::local_midnight(year, month, day).ok_or_else(|| format!("invalid_date: {value}"))
}

fn validate_template(
    conn: &Connection,
    currency_code: &str,
    lines: &Value,
    prices_include_tax: bool,
    interval: &str,
    next_run_date: &str,
    end_date: Option<&str>,
) -> PResult<()> {
    let Some(lines) = lines.as_array() else {
        return Err("recurring_has_no_lines".to_string());
    };
    if interval != "weekly" && interval != "monthly" {
        return Err(format!("invalid_interval: {interval}"));
    }
    if lines.is_empty() {
        return Err("recurring_has_no_lines".to_string());
    }
    let mut taxable = Vec::with_capacity(lines.len());
    for line in lines {
        let item_id = line
            .get("itemId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        inventory::require_sellable_item(conn, item_id)
            .map_err(|error| error.message().to_string())?;
        taxable.push(TaxableLine {
            qty: line
                .get("qty")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            unit_price: line
                .get("unitPrice")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            tax_rate: line
                .get("taxRate")
                .and_then(Value::as_str)
                .map(str::to_string),
            tax_key: None,
        });
    }
    let mut options =
        commerce::tax_options(&region::base_currency(conn), region::tax_rounding(conn));
    options.prices_include_tax = prices_include_tax;
    commerce::compute_document_totals_with(currency_code, &taxable, &options)
        .map_err(|error| error.to_string())?;
    assert_date(next_run_date, "next_run_date")?;
    if let Some(end_date) = end_date {
        assert_date(end_date, "end_date")?;
        if end_date < next_run_date {
            return Err("end_date_before_next_run_date".to_string());
        }
    }
    Ok(())
}

fn validate_customer(conn: &Connection, customer_id: &str) -> PResult<()> {
    masters::require_active_customer(conn, customer_id)
        .map(|_| ())
        .map_err(|error| error.to_string())
}

fn create_recurring(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let id = nanoid::nanoid!();
    let customer_id = opt_text(payload, "customerId").unwrap_or_default();
    let currency_code = opt_text(payload, "currencyCode").unwrap_or_default();
    let lines = payload
        .get("lines")
        .cloned()
        .unwrap_or_else(|| Value::Array(Vec::new()));
    let interval = opt_text(payload, "interval").unwrap_or_default();
    let next_run_date = opt_text(payload, "nextRunDate").unwrap_or_default();
    let end_date = opt_text(payload, "endDate");
    let is_active = opt_bool(payload, "isActive").unwrap_or(true);
    let prices_include_tax = opt_bool(payload, "pricesIncludeTax").unwrap_or(false);

    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    validate_customer(&transaction, &customer_id)?;
    validate_template(
        &transaction,
        &currency_code,
        &lines,
        prices_include_tax,
        &interval,
        &next_run_date,
        end_date.as_deref(),
    )?;
    transaction
        .execute(
            "INSERT INTO recurring_invoices \
             (id, customer_id, currency_code, lines_json, interval, next_run_date, end_date, \
              is_active, prices_include_tax, last_invoice_id, created_by_user_id, created_at, \
              updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)",
            params![
                id,
                customer_id,
                currency_code,
                serde_json::to_string(&lines).map_err(|error| error.to_string())?,
                interval,
                next_run_date,
                end_date,
                if is_active { 1 } else { 0 },
                if prices_include_tax { 1 } else { 0 },
                actor,
                now,
                now
            ],
        )
        .map_err(|error| sqlite_message(&error))?;
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;

    let row = read_row(conn, &id)?.ok_or_else(|| format!("recurring_not_found: {id}"))?;
    let shape = to_shape(&row);
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "recurring_invoice",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(shape.clone()),
        },
    )
    .map_err(|error| error.to_string())?;
    Ok(shape)
}

fn update_recurring(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let id = opt_text(payload, "id").unwrap_or_default();
    let before = read_row(conn, &id)?.ok_or_else(|| format!("recurring_not_found: {id}"))?;
    let customer_id = opt_text(payload, "customerId").unwrap_or_else(|| before.customer_id.clone());
    let currency_code =
        opt_text(payload, "currencyCode").unwrap_or_else(|| before.currency_code.clone());
    let lines = match payload.get("lines") {
        Some(value) => value.clone(),
        None => parse_lines(&before.lines_json),
    };
    let interval = opt_text(payload, "interval").unwrap_or_else(|| before.interval.clone());
    let next_run_date =
        opt_text(payload, "nextRunDate").unwrap_or_else(|| before.next_run_date.clone());
    let end_date = if has_key(payload, "endDate") {
        opt_text(payload, "endDate")
    } else {
        before.end_date.clone()
    };
    let is_active = match opt_bool(payload, "isActive") {
        Some(value) => value,
        None => before.is_active == 1,
    };
    let prices_include_tax =
        opt_bool(payload, "pricesIncludeTax").unwrap_or(before.prices_include_tax);
    validate_customer(conn, &customer_id)?;
    validate_template(
        conn,
        &currency_code,
        &lines,
        prices_include_tax,
        &interval,
        &next_run_date,
        end_date.as_deref(),
    )?;
    let changed = conn
        .execute(
            "UPDATE recurring_invoices SET customer_id = ?, currency_code = ?, lines_json = ?, \
             interval = ?, next_run_date = ?, end_date = ?, is_active = ?, \
             prices_include_tax = ?, updated_at = ? \
             WHERE id = ? AND updated_at = ?",
            params![
                customer_id,
                currency_code,
                serde_json::to_string(&lines).map_err(|error| error.to_string())?,
                interval,
                next_run_date,
                end_date,
                if is_active { 1 } else { 0 },
                if prices_include_tax { 1 } else { 0 },
                now,
                id,
                before.updated_at
            ],
        )
        .map_err(|error| sqlite_message(&error))?;
    if changed != 1 {
        return Err(format!("concurrent_modification: recurring {id}"));
    }
    let after = read_row(conn, &id)?.ok_or_else(|| format!("recurring_not_found: {id}"))?;
    let after_shape = to_shape(&after);
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "recurring_invoice",
            entity_id: &id,
            action: "update",
            before: Some(to_shape(&before)),
            after: Some(after_shape.clone()),
        },
    )
    .map_err(|error| error.to_string())?;
    Ok(after_shape)
}

fn delete_recurring(conn: &Connection, now: i64, actor: Option<&str>, id: &str) -> PResult<Value> {
    let before = read_row(conn, id)?.ok_or_else(|| format!("recurring_not_found: {id}"))?;
    let transaction = conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    transaction
        .execute("DELETE FROM recurring_invoices WHERE id = ?", params![id])
        .map_err(|error| sqlite_message(&error))?;
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "recurring_invoice",
            entity_id: id,
            action: "delete",
            before: Some(to_shape(&before)),
            after: None,
        },
    )
    .map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true }))
}

fn list_recurring(conn: &Connection, payload: &Value) -> PResult<Value> {
    let filter = opt_text(payload, "customerId");
    let mut statement = match &filter {
        Some(_) => conn.prepare(&format!(
            "SELECT {SELECT} FROM {FROM} WHERE r.customer_id = ? ORDER BY r.next_run_date ASC"
        )),
        None => conn.prepare(&format!(
            "SELECT {SELECT} FROM {FROM} ORDER BY r.next_run_date ASC"
        )),
    }
    .map_err(|error| sqlite_message(&error))?;
    let rows = match &filter {
        Some(customer_id) => statement
            .query_map(params![customer_id], read_row_from)
            .map_err(|error| sqlite_message(&error))?
            .collect::<Result<Vec<_>, _>>(),
        None => statement
            .query_map([], read_row_from)
            .map_err(|error| sqlite_message(&error))?
            .collect::<Result<Vec<_>, _>>(),
    }
    .map_err(|error| sqlite_message(&error))?;
    let templates: Vec<Value> = rows.iter().map(to_shape).collect();
    Ok(json!({ "ok": true, "templates": templates }))
}

pub(crate) fn run_due(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let today = opt_text(payload, "today").unwrap_or_else(|| localtime::local_date_string(now));
    assert_date(&today, "today")?;
    let due: Vec<String> = {
        let mut statement = conn
            .prepare(
                "SELECT id FROM recurring_invoices WHERE is_active = 1 AND next_run_date <= ? \
                 ORDER BY next_run_date ASC",
            )
            .map_err(|error| sqlite_message(&error))?;
        let rows = statement
            .query_map(params![today], |row| row.get::<_, String>(0))
            .map_err(|error| sqlite_message(&error))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| sqlite_message(&error))?
    };
    let mut created = Vec::new();
    let mut errors = Vec::new();

    for id in due {
        let mut created_here = Vec::new();
        let mut failed: Option<String> = None;
        for _ in 0..MAX_CATCH_UP {
            let transaction = conn
                .unchecked_transaction()
                .map_err(|error| sqlite_message(&error))?;
            let Some(row) = read_row(&transaction, &id)? else {
                break;
            };
            if row.is_active != 1 || row.next_run_date > today {
                break;
            }
            let date = row.next_run_date.clone();
            if let Some(end_date) = &row.end_date {
                if &date > end_date {
                    transaction
                        .execute(
                            "UPDATE recurring_invoices SET is_active = 0, updated_at = ? WHERE id = ?",
                            params![now, id],
                        )
                        .map_err(|error| sqlite_message(&error))?;
                    transaction
                        .commit()
                        .map_err(|error| sqlite_message(&error))?;
                    break;
                }
            }
            let lines = parse_lines(&row.lines_json);
            let invoice_lines: Vec<Value> = lines
                .as_array()
                .map(|items| {
                    items
                        .iter()
                        .map(|line| {
                            let mut mapped = Map::new();
                            mapped.insert(
                                "itemId".to_string(),
                                line.get("itemId").cloned().unwrap_or(Value::Null),
                            );
                            mapped.insert(
                                "qty".to_string(),
                                line.get("qty").cloned().unwrap_or(Value::Null),
                            );
                            mapped.insert(
                                "unitPrice".to_string(),
                                line.get("unitPrice").cloned().unwrap_or(Value::Null),
                            );
                            if let Some(tax_rate) = line.get("taxRate") {
                                mapped.insert("taxRate".to_string(), tax_rate.clone());
                            }
                            let code = commerce::carried_tax_code(
                                &transaction,
                                line.get("taxCodeId").and_then(Value::as_str),
                                line.get("taxRate").and_then(Value::as_str).unwrap_or("0"),
                                "sales",
                            );
                            if let Some(code) = code {
                                mapped.insert("taxCodeId".to_string(), Value::String(code));
                            }
                            Value::Object(mapped)
                        })
                        .collect()
                })
                .unwrap_or_default();
            let issued_at = local_midnight(&date)?;
            let invoice_payload = json!({
                "customerId": row.customer_id,
                "currencyCode": row.currency_code,
                "lines": invoice_lines,
                "pricesIncludeTax": row.prices_include_tax,
                "issuedAtUtc": issued_at,
                "createdByUserId": null,
            });
            let invoice =
                match sales::create_invoice_in_tx(&transaction, now, actor, &invoice_payload) {
                    Ok(invoice) => invoice,
                    Err(error) => {
                        failed = Some(error.to_string());
                        break;
                    }
                };
            let invoice_id = invoice
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let next = advance_date(&date, &row.interval)?;
            let active = row
                .end_date
                .as_deref()
                .is_none_or(|end| next.as_str() <= end);
            transaction
                .execute(
                    "UPDATE recurring_invoices SET next_run_date = ?, last_invoice_id = ?, \
                     is_active = ?, updated_at = ? WHERE id = ?",
                    params![next, invoice_id, if active { 1 } else { 0 }, now, id],
                )
                .map_err(|error| sqlite_message(&error))?;
            transaction
                .commit()
                .map_err(|error| sqlite_message(&error))?;
            created_here.push(json!({
                "templateId": id,
                "invoiceId": invoice_id,
                "runDate": date,
            }));
        }
        if let Some(message) = failed {
            errors.push(json!({ "templateId": id, "message": message }));
        }
        created.extend(created_here.iter().cloned());
        if !created_here.is_empty() {
            audit::write(
                conn,
                now,
                actor,
                Entry {
                    actor,
                    entity: "recurring_invoice",
                    entity_id: &id,
                    action: "update",
                    before: None,
                    after: Some(json!({ "run": created_here })),
                },
            )
            .map_err(|error| error.to_string())?;
        }
    }
    Ok(json!({ "ok": true, "created": created, "errors": errors }))
}

fn guarded(message: String) -> Value {
    let code = if message.to_lowercase().contains("recurring_not_found") {
        "RECURRING_NOT_FOUND"
    } else {
        "RECURRING_INVALID_INPUT"
    };
    json!({ "ok": false, "code": code, "message": message })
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
        "recurring:list" => {
            list_recurring(conn, payload).unwrap_or_else(|message| guard::internal_error(&message))
        }
        "recurring:create" => create_recurring(conn, now, ctx_actor, payload)
            .map(|template| json!({ "ok": true, "template": template }))
            .unwrap_or_else(guarded),
        "recurring:update" => update_recurring(conn, now, ctx_actor, payload)
            .map(|template| json!({ "ok": true, "template": template }))
            .unwrap_or_else(guarded),
        "recurring:delete" => {
            let id = opt_text(payload, "id").unwrap_or_default();
            delete_recurring(conn, now, ctx_actor, &id).unwrap_or_else(guarded)
        }
        "recurring:runDue" => run_due(conn, now, ctx_actor, payload)
            .unwrap_or_else(|message| guard::internal_error(&message)),
        _ => guard::handler_not_implemented(channel),
    }
}

#[cfg(test)]
mod run_due_transaction {
    use super::*;
    use std::path::PathBuf;

    const NOW: i64 = 1_800_000_000;
    const CUSTOMER: &str = "cust-run-due";
    const ITEM: &str = "item-run-due";

    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().expect("open memory db");
        let migrations = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle");
        crate::db::migrate(&mut conn, &migrations).expect("migrate");
        conn.execute(
            "INSERT INTO currencies (code, name, symbol, decimal_places, is_active) \
             VALUES ('IDR', 'Rupiah', 'Rp', 2, 1)",
            [],
        )
        .expect("currency");
        conn.execute(
            "INSERT INTO customers (id, code, name, default_currency, created_at, updated_at) \
             VALUES (?1, 'C1', 'Run Due Customer', 'IDR', ?2, ?2)",
            params![CUSTOMER, NOW],
        )
        .expect("customer");
        conn.execute(
            "INSERT INTO items (id, sku, name, created_at, updated_at) \
             VALUES (?1, 'SKU1', 'Run Due Item', ?2, ?2)",
            params![ITEM, NOW],
        )
        .expect("item");
        conn.execute(
            "INSERT INTO recurring_invoices (id, customer_id, currency_code, lines_json, \
             interval, next_run_date, is_active, created_at, updated_at) \
             VALUES ('rec-1', ?1, 'IDR', ?2, 'monthly', '2027-01-31', 1, ?3, ?3)",
            params![
                CUSTOMER,
                json!([{ "itemId": ITEM, "qty": "1", "unitPrice": "100" }]).to_string(),
                NOW
            ],
        )
        .expect("template");
        conn
    }

    fn count(conn: &Connection, table: &str) -> i64 {
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .expect("count")
    }

    #[test]
    fn a_schedule_update_failure_rolls_back_that_runs_invoice() {
        let conn = conn();
        conn.execute_batch(
            "CREATE TRIGGER fail_schedule BEFORE UPDATE ON recurring_invoices
             BEGIN SELECT RAISE(ABORT, 'schedule boom'); END;",
        )
        .expect("trigger");
        let error = run_due(&conn, NOW, None, &json!({ "today": "2027-02-01" }))
            .expect_err("the schedule update must fail");
        assert!(error.contains("schedule boom"), "unexpected error: {error}");
        assert_eq!(count(&conn, "sales_invoices"), 0);
        assert_eq!(count(&conn, "sales_invoice_lines"), 0);
        assert_eq!(count(&conn, "audit_log"), 0);
        let (next, last): (String, Option<String>) = conn
            .query_row(
                "SELECT next_run_date, last_invoice_id FROM recurring_invoices WHERE id = 'rec-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("schedule");
        assert_eq!(next, "2027-01-31");
        assert_eq!(last, None);
    }
}

/// Ported from `tests/b1-purchasing-recurring-search.test.ts`.
#[cfg(test)]
mod tests {
    use super::advance_date;

    fn next(date: &str, interval: &str) -> String {
        advance_date(date, interval).expect("valid date")
    }

    #[test]
    fn monthly_keeps_the_day_and_clamps_to_the_month_end() {
        assert_eq!(next("2026-01-31", "monthly"), "2026-02-28");
        assert_eq!(next("2028-01-31", "monthly"), "2028-02-29");
        assert_eq!(next("2026-10-31", "monthly"), "2026-11-30");
    }

    #[test]
    fn december_rolls_over_to_january_of_the_next_year() {
        assert_eq!(next("2026-12-15", "monthly"), "2027-01-15");
        assert_eq!(next("2026-12-31", "monthly"), "2027-01-31");
        assert_eq!(next("2026-11-30", "monthly"), "2026-12-30");
        assert_eq!(next("2026-12-28", "weekly"), "2027-01-04");
    }

    #[test]
    fn weekly_adds_seven_days() {
        assert_eq!(next("2026-02-25", "weekly"), "2026-03-04");
    }
}
