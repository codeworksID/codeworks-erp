//! `commission:*` channel handlers.
//!
//! Mirrors the salespeople and commission half of
//! `src/main/pricing/service.ts#listSalespeople` through
//! `#voidCommissionPayout`: NOCASE name order, rowid-ordered customer
//! lists, the posted / paid report with REAL invoice bases and whole-rupiah
//! half-up amounts, and payouts booked Dr 5650 / Cr cash.

use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Value};

use crate::accounting::{self, JournalInput, LedgerError, LineInput};
use crate::audit::{self, Entry};
use crate::bank::{self, Failure as BankFailure};
use crate::commerce;
use crate::dispatch::Core;
use crate::guard;
use crate::jsfmt;
use crate::money;

/// `SYSTEM_ACCOUNT_CODES.commission`.
const COMMISSION_ACCOUNT: &str = "5650";

/// Anything a handler can refuse with.
enum Failure {
    Ledger(LedgerError),
    Plain(String),
}

impl From<LedgerError> for Failure {
    fn from(error: LedgerError) -> Self {
        Failure::Ledger(error)
    }
}

impl From<rusqlite::Error> for Failure {
    fn from(error: rusqlite::Error) -> Self {
        Failure::Plain(sqlite_message(&error))
    }
}

fn sqlite_message(error: &rusqlite::Error) -> String {
    match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) => message.clone(),
        other => other.to_string(),
    }
}

/// decimal.js `new Decimal(text)`; a failure carries its exact message.
fn dec(text: &str) -> Result<Decimal, Failure> {
    jsfmt::parse_decimal(text)
        .map_err(|_| Failure::Plain(format!("[DecimalError] Invalid argument: {text}")))
}

fn overflow() -> Failure {
    Failure::Plain("[DecimalError] overflow".to_string())
}

fn d_add(left: Decimal, right: Decimal) -> Result<Decimal, Failure> {
    left.checked_add(right)
        .map(|value| jsfmt::round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn d_sub(left: Decimal, right: Decimal) -> Result<Decimal, Failure> {
    left.checked_sub(right)
        .map(|value| jsfmt::round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn d_mul(left: Decimal, right: Decimal) -> Result<Decimal, Failure> {
    left.checked_mul(right)
        .map(|value| jsfmt::round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn d_div(left: Decimal, right: Decimal) -> Result<Decimal, Failure> {
    left.checked_div(right)
        .map(|value| jsfmt::round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn round0(value: Decimal) -> Decimal {
    value.round_dp_with_strategy(0, RoundingStrategy::MidpointAwayFromZero)
}

fn failure(error: Failure) -> Value {
    let message = error_message(&error);
    match error {
        Failure::Ledger(LedgerError::Inactive(_) | LedgerError::NotFound(_)) => {
            json!({ "ok": false, "code": "ACCOUNT_INVALID", "message": message })
        }
        Failure::Ledger(LedgerError::PeriodClosed { .. }) => {
            json!({ "ok": false, "code": "PERIOD_CLOSED", "message": message })
        }
        Failure::Ledger(error) => guard::internal_error(&error.to_string()),
        Failure::Plain(_) => guard::internal_error(&message),
    }
}

fn error_message(error: &Failure) -> String {
    match error {
        Failure::Ledger(error) => error.to_string(),
        Failure::Plain(message) => message.clone(),
    }
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    match channel {
        "commission:listSalespeople" => list_salespeople(core),
        "commission:saveSalesperson" => save_salesperson(core, payload, ctx_actor),
        "commission:assignCustomers" => assign_customers(core, payload),
        "commission:setInvoiceSalesperson" => set_invoice_salesperson(core, payload),
        "commission:report" => report(core, payload),
        "commission:pay" => pay(core, payload, ctx_actor),
        "commission:voidPayout" => void_payout(core, payload, ctx_actor),
        _ => guard::internal_error("not wired"),
    }
}

fn text<'a>(payload: &'a Value, key: &str) -> &'a str {
    payload.get(key).and_then(Value::as_str).unwrap_or_default()
}

fn optional_text<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload.get(key).and_then(Value::as_str)
}

// ── Salespeople ───────────────────────────────────────────────────────────

fn query_salespeople(conn: &Connection) -> Result<Vec<Value>, Failure> {
    let mut owned: HashMap<String, Vec<String>> = HashMap::new();
    let mut statement = conn
        .prepare(
            "SELECT id, salesperson_id FROM customers WHERE salesperson_id IS NOT NULL AND deleted_at IS NULL",
        )?;
    let rows = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    for (id, salesperson_id) in rows {
        owned.entry(salesperson_id).or_default().push(id);
    }
    let mut statement = conn
        .prepare(
            "SELECT s.id, s.name, s.phone, s.commission_rate, s.is_active,
               (SELECT COUNT(*) FROM customers WHERE salesperson_id = s.id AND deleted_at IS NULL) AS customer_count
             FROM salespeople s ORDER BY s.name COLLATE NOCASE",
        )?;
    let rows = statement
        .query_map([], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "name": row.get::<_, String>(1)?,
                "phone": row.get::<_, Option<String>>(2)?,
                "commissionRate": row.get::<_, String>(3)?,
                "isActive": row.get::<_, i64>(4)? == 1,
                "customerCount": row.get::<_, i64>(5)?,
            }))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows
        .into_iter()
        .map(|mut row| {
            let customer_ids = row
                .get("id")
                .and_then(Value::as_str)
                .and_then(|id| owned.get(id))
                .cloned()
                .unwrap_or_default();
            if let Value::Object(map) = &mut row {
                map.insert(
                    "customerIds".to_string(),
                    Value::Array(customer_ids.into_iter().map(Value::String).collect()),
                );
            }
            row
        })
        .collect())
}

fn list_salespeople(core: &Core) -> Value {
    match query_salespeople(&core.conn) {
        Ok(salespeople) => json!({ "ok": true, "salespeople": salespeople }),
        Err(error) => failure(error),
    }
}

fn save_salesperson(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let now = core.now();
    let conn = &core.conn;
    let existing_id = optional_text(payload, "id");
    let name = jsfmt::js_trim(text(payload, "name")).to_string();
    if name.is_empty() {
        return failure(Failure::Plain("salesperson_name_required".to_string()));
    }
    let raw_rate = text(payload, "commissionRate");
    let rate = match dec(if raw_rate.is_empty() { "0" } else { raw_rate }) {
        Ok(rate) => rate,
        Err(error) => return failure(error),
    };
    if rate < Decimal::ZERO || rate > Decimal::new(100, 0) {
        return failure(Failure::Plain(format!(
            "invalid_commission_rate: {raw_rate}"
        )));
    }
    let id = existing_id
        .map(str::to_string)
        .unwrap_or_else(|| nanoid::nanoid!());
    let update = existing_id.is_some_and(|id| !id.is_empty());
    let phone = optional_text(payload, "phone");
    let active = if payload.get("isActive").and_then(Value::as_bool) == Some(false) {
        0
    } else {
        1
    };
    let rate_text = jsfmt::decimal_to_string(&rate);
    let written = if update {
        conn.execute(
            "UPDATE salespeople SET name = ?, phone = ?, commission_rate = ?, is_active = ?, updated_at = ? WHERE id = ?",
            params![name, phone, rate_text, active, now, id],
        )
        .map(|changed| changed != 0)
    } else {
        conn.execute(
            "INSERT INTO salespeople (id, name, phone, commission_rate, is_active, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![id, name, phone, rate_text, active, now, now],
        )
        .map(|_| true)
    };
    match written {
        Ok(true) => {}
        Ok(false) => return failure(Failure::Plain(format!("salesperson_not_found: {id}"))),
        Err(error) => return failure(Failure::Plain(sqlite_message(&error))),
    }
    if id.is_empty() {
        return failure(Failure::Plain("entityId: too short".to_string()));
    }
    if let Err(error) = audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "salesperson",
            entity_id: &id,
            action: if update { "update" } else { "create" },
            before: None,
            after: Some(json!({ "name": name, "commissionRate": rate_text })),
        },
    ) {
        return failure(Failure::Plain(error.to_string()));
    }
    match query_salespeople(conn).map(|people| {
        people
            .into_iter()
            .find(|person| person.get("id").and_then(Value::as_str) == Some(id.as_str()))
    }) {
        Ok(Some(person)) => json!({ "ok": true, "salesperson": person }),
        Ok(None) => failure(Failure::Plain(format!("salesperson_not_found: {id}"))),
        Err(error) => failure(error),
    }
}

fn require_salesperson(conn: &Connection, id: &str) -> Result<(), Failure> {
    let row: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM salespeople WHERE id = ?",
            params![id],
            |row| row.get(0),
        )
        .optional()?;
    if row.is_none() {
        return Err(Failure::Plain(format!("salesperson_not_found: {id}")));
    }
    Ok(())
}

fn assign_customers(core: &mut Core, payload: &Value) -> Value {
    let now = core.now();
    let salesperson_id = optional_text(payload, "salespersonId");
    if let Some(id) = salesperson_id.filter(|id| !id.is_empty()) {
        if let Err(error) = require_salesperson(&core.conn, id) {
            return failure(error);
        }
    }
    let customers: Vec<String> = payload
        .get("customerIds")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let transaction = match core.conn.unchecked_transaction() {
        Ok(transaction) => transaction,
        Err(error) => return failure(Failure::Plain(sqlite_message(&error))),
    };
    for customer in &customers {
        if let Err(error) = transaction.execute(
            "UPDATE customers SET salesperson_id = ?, updated_at = ? WHERE id = ?",
            params![salesperson_id, now, customer],
        ) {
            return failure(Failure::Plain(sqlite_message(&error)));
        }
    }
    if let Err(error) = transaction.commit() {
        return failure(Failure::Plain(sqlite_message(&error)));
    }
    json!({ "ok": true })
}

fn set_invoice_salesperson(core: &Core, payload: &Value) -> Value {
    let invoice_id = text(payload, "invoiceId");
    let salesperson_id = optional_text(payload, "salespersonId");
    if let Some(id) = salesperson_id.filter(|id| !id.is_empty()) {
        if let Err(error) = require_salesperson(&core.conn, id) {
            return failure(error);
        }
    }
    match core.conn.execute(
        "UPDATE sales_invoices SET salesperson_id = ? WHERE id = ? AND deleted_at IS NULL",
        params![salesperson_id, invoice_id],
    ) {
        Ok(0) => failure(Failure::Plain(format!("invoice_not_found: {invoice_id}"))),
        Ok(_) => json!({ "ok": true }),
        Err(error) => failure(Failure::Plain(sqlite_message(&error))),
    }
}

// ── Report ────────────────────────────────────────────────────────────────

fn report(core: &Core, payload: &Value) -> Value {
    let from = payload
        .get("from")
        .and_then(Value::as_i64)
        .unwrap_or_default();
    let to = payload
        .get("to")
        .and_then(Value::as_i64)
        .unwrap_or_default();
    let basis = text(payload, "basis");
    match build_report(&core.conn, from, to, basis) {
        Ok(report) => json!({ "ok": true, "report": report }),
        Err(error) => failure(error),
    }
}

fn build_report(conn: &Connection, from: i64, to: i64, basis: &str) -> Result<Value, Failure> {
    let statuses = if basis == "paid" {
        "('paid')"
    } else {
        "('posted','paid')"
    };
    // REAL: src/main/pricing/service.ts:446-447 (CAST(... AS REAL))
    let mut statement = conn.prepare(&format!(
        "SELECT d.id, d.document_number, coalesce(d.issued_at_utc, d.created_at) AS issued_at,
           d.status, d.salesperson_id, c.name AS customer_name,
           CAST(d.subtotal AS REAL) * CAST(d.fx_rate_locked AS REAL) AS base,
           coalesce((SELECT SUM(CAST(n.subtotal AS REAL) * CAST(n.fx_rate_locked AS REAL))
                     FROM sales_credit_notes n
                     WHERE n.invoice_id = d.id AND n.status = 'posted' AND n.deleted_at IS NULL), 0) AS credited
         FROM sales_invoices d JOIN customers c ON c.id = d.customer_id
         WHERE d.deleted_at IS NULL AND d.status IN {statuses}
           AND coalesce(d.issued_at_utc, d.created_at) BETWEEN ? AND ?
         ORDER BY issued_at ASC, d.document_number ASC"
    ))?;
    let invoices = statement
        .query_map(params![from, to], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "documentNumber": row.get::<_, Option<String>>(1)?,
                "issuedAtUtc": row.get::<_, i64>(2)?,
                "status": row.get::<_, String>(3)?,
                "salespersonId": row.get::<_, Option<String>>(4)?,
                "customerName": row.get::<_, String>(5)?,
                "base": row.get::<_, f64>(6)?, // REAL: src/main/pricing/service.ts:446
                "credited": row.get::<_, f64>(7)?, // REAL: src/main/pricing/service.ts:449
            }))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let people = query_salespeople(conn)?;
    let mut rate_of: HashMap<String, Decimal> = HashMap::new();
    for person in &people {
        let id = person.get("id").and_then(Value::as_str).unwrap_or_default();
        let rate = person
            .get("commissionRate")
            .and_then(Value::as_str)
            .unwrap_or_default();
        rate_of.insert(id.to_string(), dec(rate)?);
    }
    struct Aggregate {
        count: i64,
        sales: Decimal,
        earned: Decimal,
    }
    let mut aggregates: HashMap<String, Aggregate> = HashMap::new();
    let mut out = Vec::with_capacity(invoices.len());
    for invoice in &invoices {
        let raw_base = invoice
            .get("base")
            .and_then(Value::as_f64)
            .unwrap_or_default();
        let credited = invoice
            .get("credited")
            .and_then(Value::as_f64)
            .unwrap_or_default();
        let base = round0(Decimal::max(
            d_sub(real_decimal(raw_base)?, real_decimal(credited)?)?,
            Decimal::ZERO,
        ));
        let salesperson_id = invoice
            .get("salespersonId")
            .and_then(Value::as_str)
            .map(str::to_string);
        let commission = match &salesperson_id {
            Some(id) => {
                let rate = rate_of.get(id).copied().unwrap_or(Decimal::ZERO);
                round0(d_div(d_mul(base, rate)?, Decimal::new(100, 0))?)
            }
            None => Decimal::ZERO,
        };
        if let Some(id) = &salesperson_id {
            let aggregate = aggregates.entry(id.clone()).or_insert(Aggregate {
                count: 0,
                sales: Decimal::ZERO,
                earned: Decimal::ZERO,
            });
            aggregate.count += 1;
            aggregate.sales = d_add(aggregate.sales, base)?;
            aggregate.earned = d_add(aggregate.earned, commission)?;
        }
        out.push(json!({
            "invoiceId": invoice.get("id").cloned().unwrap_or(Value::Null),
            "documentNumber": invoice.get("documentNumber").cloned().unwrap_or(Value::Null),
            "issuedAtUtc": invoice.get("issuedAtUtc").cloned().unwrap_or(Value::Null),
            "customerName": invoice.get("customerName").cloned().unwrap_or(Value::Null),
            "status": invoice.get("status").cloned().unwrap_or(Value::Null),
            "salespersonId": salesperson_id,
            "base": jsfmt::to_fixed(&base, 0),
            "commission": jsfmt::to_fixed(&commission, 0),
        }));
    }
    let payouts = list_payouts(conn, from, to)?;
    let mut paid_by: HashMap<String, Decimal> = HashMap::new();
    for payout in &payouts {
        if payout.get("voided").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let id = payout
            .get("salespersonId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let amount = dec(payout
            .get("amount")
            .and_then(Value::as_str)
            .unwrap_or_default())?;
        let total = paid_by.get(&id).copied().unwrap_or(Decimal::ZERO);
        paid_by.insert(id, d_add(total, amount)?);
    }
    let mut rows = Vec::new();
    for person in &people {
        let id = person.get("id").and_then(Value::as_str).unwrap_or_default();
        let active = person.get("isActive").and_then(Value::as_bool) == Some(true);
        if !(aggregates.contains_key(id) || paid_by.contains_key(id) || active) {
            continue;
        }
        let (count, sales, earned) = match aggregates.get(id) {
            Some(aggregate) => (aggregate.count, aggregate.sales, aggregate.earned),
            None => (0, Decimal::ZERO, Decimal::ZERO),
        };
        let paid = paid_by.get(id).copied().unwrap_or(Decimal::ZERO);
        let due = Decimal::max(d_sub(earned, paid)?, Decimal::ZERO);
        rows.push(json!({
            "salespersonId": id,
            "name": person.get("name").cloned().unwrap_or(Value::Null),
            "rate": person.get("commissionRate").cloned().unwrap_or(Value::Null),
            "invoiceCount": count,
            "sales": jsfmt::to_fixed(&sales, 0),
            "earned": jsfmt::to_fixed(&earned, 0),
            "paid": jsfmt::to_fixed(&paid, 0),
            "due": jsfmt::to_fixed(&due, 0),
        }));
    }
    Ok(json!({
        "from": from,
        "to": to,
        "basis": basis,
        "rows": rows,
        "invoices": out,
        "payouts": payouts,
    }))
}

/// JS number → Decimal exactly as decimal.js reads `new Decimal(number)`.
fn real_decimal(value: f64, // REAL: src/main/pricing/service.ts:469
) -> Result<Decimal, Failure> {
    dec(&jsfmt::js_number_to_string(value))
}

fn list_payouts(conn: &Connection, from: i64, to: i64) -> Result<Vec<Value>, Failure> {
    let mut statement = conn.prepare(
        "SELECT p.id, p.salesperson_id, s.name, p.paid_at_utc, p.amount, p.cash_account_code, p.note, p.voided_at_utc
         FROM commission_payouts p JOIN salespeople s ON s.id = p.salesperson_id
         WHERE p.paid_at_utc BETWEEN ? AND ?
         ORDER BY p.paid_at_utc ASC",
    )?;
    let rows = statement
        .query_map(params![from, to], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "salespersonId": row.get::<_, String>(1)?,
                "salespersonName": row.get::<_, String>(2)?,
                "paidAtUtc": row.get::<_, i64>(3)?,
                "amount": row.get::<_, String>(4)?,
                "cashAccountCode": row.get::<_, String>(5)?,
                "note": row.get::<_, Option<String>>(6)?,
                "voided": row.get::<_, Option<i64>>(7)?.is_some(),
            }))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

// ── Payouts ───────────────────────────────────────────────────────────────

/// `ensureCashAccounts` runs before the lookup, so its refusal (an inactive
/// 1100 / 1110) surfaces as ACCOUNT_INVALID before `invalid_cash_account`.
fn ensure_cash(conn: &Connection, now: i64) -> Result<(), Failure> {
    match commerce::ensure_cash_accounts(conn, now) {
        Ok(()) => Ok(()),
        Err(BankFailure::Ledger(error)) => Err(Failure::Ledger(error)),
        Err(BankFailure::Bank(error)) => Err(Failure::Plain(error.to_string())),
        Err(BankFailure::Internal(message)) => Err(Failure::Plain(message)),
    }
}

fn pay(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let now = core.now();
    let conn = &core.conn;
    let salesperson_id = text(payload, "salespersonId");
    if let Err(error) = require_salesperson(conn, salesperson_id) {
        return failure(error);
    }
    let raw_amount = text(payload, "amount");
    let amount = match dec(raw_amount) {
        Ok(amount) => amount,
        Err(error) => return failure(error),
    };
    if amount <= Decimal::ZERO {
        return failure(Failure::Plain(format!("invalid_amount: {raw_amount}")));
    }
    let code = text(payload, "cashAccountCode");
    if let Err(error) = ensure_cash(conn, now) {
        return failure(error);
    }
    let cash_id = match bank::cash_account_id_for_code(conn, now, code) {
        Ok(Some(id)) => id,
        Ok(None) => return failure(Failure::Plain(format!("invalid_cash_account: {code}"))),
        Err(error) => return failure(Failure::Plain(error.to_string())),
    };
    let note = optional_text(payload, "note");
    let paid_at = payload
        .get("paidAtUtc")
        .and_then(Value::as_i64)
        .unwrap_or_default();
    let id = nanoid::nanoid!();
    let amount_text = money::money(&amount);
    let transaction = match conn.unchecked_transaction() {
        Ok(transaction) => transaction,
        Err(error) => return failure(Failure::Plain(sqlite_message(&error))),
    };
    // The payout row, its journal entry and its audit row commit together: a
    // journal refusal (closed period, inactive account) rolls the payout back.
    let result = (|| -> Result<(), Failure> {
        transaction.execute(
            "INSERT INTO commission_payouts
               (id, salesperson_id, paid_at_utc, amount, cash_account_code, note, created_by_user_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            params![id, salesperson_id, paid_at, amount_text, code, note, ctx_actor, now],
        )?;
        // TypeScript resolves 5650 while building the journal lines, i.e.
        // before `postJournalEntry` asserts the period, so an inactive 5650
        // outranks a closed period. A missing 5650 is seeded only once the
        // period is known to be open: the seed lives inside this transaction,
        // so the closed-period refusal rolls it back.
        let existing: Option<(String, i64)> = transaction
            .query_row(
                "SELECT id, is_active FROM chart_of_accounts WHERE code = ?",
                params![COMMISSION_ACCOUNT],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let commission_account = match existing {
            Some((id, 1)) => id,
            Some((id, _)) => return Err(Failure::Ledger(LedgerError::Inactive(id))),
            None => {
                accounting::assert_period_open(&transaction, paid_at)?;
                accounting::require_system_account_in_tx(&transaction, now, COMMISSION_ACCOUNT)?
            }
        };
        let memo = match note {
            Some(note) if !note.is_empty() => format!("Komisi: {note}"),
            _ => "Komisi penjualan".to_string(),
        };
        let lines = vec![
            LineInput {
                account_id: commission_account,
                debit: amount_text.clone(),
                credit: "0".to_string(),
                currency_code: crate::region::base_currency(&transaction),
                fx_rate_locked: "1".to_string(),
                original_currency_code: None,
                original_amount: None,
            },
            LineInput {
                account_id: cash_id,
                debit: "0".to_string(),
                credit: amount_text.clone(),
                currency_code: crate::region::base_currency(&transaction),
                fx_rate_locked: "1".to_string(),
                original_currency_code: None,
                original_amount: None,
            },
        ];
        let journal = JournalInput {
            ts_utc: paid_at,
            memo,
            ref_type: Some("commission_payout".to_string()),
            ref_id: Some(id.clone()),
            posted_by: ctx_actor.map(str::to_string),
            lines,
        };
        accounting::insert_journal_entry_in_tx(&transaction, now, ctx_actor, &journal)?;
        audit::write(
            &transaction,
            now,
            ctx_actor,
            Entry {
                actor: None,
                entity: "commission_payout",
                entity_id: &id,
                action: "create",
                before: None,
                after: Some(json!({ "salespersonId": salesperson_id, "amount": amount_text })),
            },
        )
        .map_err(|error| Failure::Plain(error.to_string()))?;
        Ok(())
    })();
    if let Err(error) = result {
        return failure(error);
    }
    if let Err(error) = transaction.commit() {
        return failure(Failure::Plain(sqlite_message(&error)));
    }
    json!({ "ok": true })
}

fn void_payout(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let now = core.now();
    let conn = &core.conn;
    let id = text(payload, "id");
    let row: Option<(i64, Option<i64>)> = match conn
        .query_row(
            "SELECT paid_at_utc, voided_at_utc FROM commission_payouts WHERE id = ?",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
    {
        Ok(row) => row,
        Err(error) => return failure(Failure::Plain(sqlite_message(&error))),
    };
    let Some((_, voided_at)) = row else {
        return failure(Failure::Plain(format!("commission_payout_not_found: {id}")));
    };
    if voided_at.is_some() {
        return json!({ "ok": true });
    }
    let transaction = match conn.unchecked_transaction() {
        Ok(transaction) => transaction,
        Err(error) => return failure(Failure::Plain(sqlite_message(&error))),
    };
    // The reversal, the void stamp and the audit row commit together: a
    // journal refusal leaves the payout un-voided and posts no reversal.
    let result = (|| -> Result<(), Failure> {
        commerce::reverse_system_entries_in_tx(
            &transaction,
            now,
            ctx_actor,
            "commission_payout",
            id,
            "commission_payout_void",
            "Batal pembayaran komisi",
        )?;
        transaction.execute(
            "UPDATE commission_payouts SET voided_at_utc = ? WHERE id = ?",
            params![now, id],
        )?;
        audit::write(
            &transaction,
            now,
            ctx_actor,
            Entry {
                actor: None,
                entity: "commission_payout",
                entity_id: id,
                action: "update",
                before: None,
                after: Some(json!({ "voided": true })),
            },
        )
        .map_err(|error| Failure::Plain(error.to_string()))?;
        Ok(())
    })();
    if let Err(error) = result {
        return failure(error);
    }
    if let Err(error) = transaction.commit() {
        return failure(Failure::Plain(sqlite_message(&error)));
    }
    json!({ "ok": true })
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::dispatch::{ArgonParams, CoreConfig};

    const NOW: i64 = 1_800_000_000;

    fn open_core() -> Core {
        let migrations = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle");
        let mut core = Core::open(CoreConfig {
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
        .expect("open core");
        core.set_now(Some(NOW));
        core
    }

    fn seed_salesperson(core: &Core) {
        core.conn
            .execute(
                "INSERT INTO salespeople (id, name, commission_rate, is_active, created_at, updated_at)
                 VALUES ('sp-1', 'Andi', '5', 1, ?1, ?1)",
                params![NOW],
            )
            .expect("salesperson");
    }

    fn seed_commission_account(core: &Core) {
        core.conn
            .execute(
                "INSERT INTO chart_of_accounts (id, code, name, type, is_active, created_at, updated_at)
                 VALUES ('acc-5650', '5650', 'Beban Komisi Penjualan', 'expense', 1, ?1, ?1)",
                params![NOW],
            )
            .expect("commission account");
    }

    fn close_through(core: &Core, date: &str) {
        core.conn
            .execute(
                "INSERT INTO settings (key, value, updated_at)
                 VALUES ('accounting.closed_through_date', ?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                params![date, NOW],
            )
            .expect("close period");
    }

    fn count(core: &Core, sql: &str) -> i64 {
        core.conn
            .query_row(sql, [], |row| row.get(0))
            .expect("count")
    }

    fn payout_id(core: &Core) -> String {
        core.conn
            .query_row("SELECT id FROM commission_payouts", [], |row| row.get(0))
            .expect("payout id")
    }

    fn pay_payload() -> Value {
        json!({
            "salespersonId": "sp-1",
            "amount": "1000",
            "paidAtUtc": NOW,
            "cashAccountCode": "1100",
            "note": "Januari",
        })
    }

    #[test]
    fn pay_rolls_back_payout_journal_and_audit_when_the_journal_fails() {
        let mut core = open_core();
        seed_salesperson(&core);
        seed_commission_account(&core);
        // NOW (2027-01-15) sits inside the closed-through window, so the
        // journal step fails after the payout row has been inserted.
        close_through(&core, "2027-01-31");

        let response = pay(&mut core, &pay_payload(), None);

        assert_eq!(response.get("ok"), Some(&Value::Bool(false)));
        assert_eq!(
            response.get("code").and_then(Value::as_str),
            Some("PERIOD_CLOSED")
        );
        assert_eq!(count(&core, "SELECT COUNT(*) FROM commission_payouts"), 0);
        assert_eq!(count(&core, "SELECT COUNT(*) FROM journal_entries"), 0);
        assert_eq!(
            count(
                &core,
                "SELECT COUNT(*) FROM audit_log WHERE entity = 'commission_payout'"
            ),
            0
        );
    }

    #[test]
    fn void_rolls_back_reversal_and_audit_when_the_journal_fails() {
        let mut core = open_core();
        seed_salesperson(&core);
        seed_commission_account(&core);
        let paid = pay(&mut core, &pay_payload(), None);
        assert_eq!(paid.get("ok"), Some(&Value::Bool(true)), "{paid}");
        assert_eq!(count(&core, "SELECT COUNT(*) FROM journal_entries"), 1);

        // The reversal posts at the payout date, so closing that period makes
        // the reversal fail after the void transaction has started.
        close_through(&core, "2027-01-31");
        let id = payout_id(&core);
        let response = void_payout(&mut core, &json!({ "id": id }), None);

        assert_eq!(response.get("ok"), Some(&Value::Bool(false)));
        assert_eq!(
            response.get("code").and_then(Value::as_str),
            Some("PERIOD_CLOSED")
        );
        assert_eq!(
            count(
                &core,
                "SELECT COUNT(*) FROM commission_payouts WHERE voided_at_utc IS NULL"
            ),
            1
        );
        assert_eq!(
            count(
                &core,
                "SELECT COUNT(*) FROM journal_entries WHERE ref_type = 'commission_payout_void'"
            ),
            0
        );
        assert_eq!(count(&core, "SELECT COUNT(*) FROM journal_entries"), 1);
        assert_eq!(
            count(
                &core,
                "SELECT COUNT(*) FROM audit_log WHERE entity = 'commission_payout'"
            ),
            1
        );
    }
}
