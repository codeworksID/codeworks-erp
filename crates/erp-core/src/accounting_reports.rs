//! `accounting:*` report channels: account balance, trial balance and the
//! AR / AP ageing views (TODO 8).
//!
//! Mirrors `src/main/accounting/service.ts:1000-1600` and
//! `src/main/ipc/accounting-handler.ts:283-309`. Every figure is computed in
//! the base currency (IDR) with decimal.js semantics: each line side goes
//! through [`line_to_base`] (the ledger's one FX rule) and every addition is
//! rounded to 20 significant digits, exactly like `Decimal#plus`. Ordering is
//! the SQL `ORDER BY` the TypeScript service uses; the ageing item order the
//! service sorts in JavaScript (due date, then document id) is reproduced here
//! because no SQL clause defines it.

use std::collections::HashMap;

use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use rust_decimal::Decimal;
use serde_json::{json, Value};

use crate::accounting::line_to_base;
use crate::error::CoreError;
use crate::jsfmt::{parse_decimal, round_significant};
use crate::money::money;
use crate::{guard, localtime, validate, Core};

/// Canonical AR / AP account codes (`service.ts:73,76`).
const AR_ACCOUNT_CODE: &str = "1200";
const AP_ACCOUNT_CODE: &str = "2100";

fn overflow() -> CoreError {
    CoreError::Invalid("[DecimalError] overflow".to_string())
}

/// decimal.js `plus`, rounded to 20 significant digits.
fn d_add(left: Decimal, right: Decimal) -> Result<Decimal, CoreError> {
    left.checked_add(right)
        .map(|sum| round_significant(&sum, 20))
        .ok_or_else(overflow)
}

/// decimal.js `minus`, rounded to 20 significant digits.
fn d_sub(left: Decimal, right: Decimal) -> Result<Decimal, CoreError> {
    left.checked_sub(right)
        .map(|difference| round_significant(&difference, 20))
        .ok_or_else(overflow)
}

/// Read `asOf` (validation already guarantees an integer ≥ 0 when required).
/// Balances and open items hold everything dated on that local day.
fn as_of(payload: &Value, fallback: i64) -> i64 {
    payload
        .get("asOf")
        .and_then(validate::json_integer)
        .unwrap_or(fallback)
}

fn error_message(err: &CoreError) -> String {
    match err {
        CoreError::Sqlite(rusqlite::Error::SqliteFailure(_, Some(message))) => message.clone(),
        other => other.to_string(),
    }
}

fn table_exists(conn: &Connection, table: &str) -> rusqlite::Result<bool> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            params![table],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

// ── Account balance ──────────────────────────────────────────────────────

/// `getAccountBalance`: Σdebit − Σcredit up to the day of `asOf`, in the base
/// currency.
fn account_balance(conn: &Connection, payload: &Value, now: i64) -> Result<Value, CoreError> {
    let account_id = payload
        .get("accountId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let as_of = as_of(payload, now);

    let base = crate::region::base_currency(conn);
    let mut balance = Decimal::ZERO;
    {
        let mut statement = conn.prepare(
            "SELECT l.debit, l.credit, l.currency_code, l.fx_rate_locked FROM journal_entry_lines l
             JOIN journal_entries e ON e.id = l.journal_entry_id
             WHERE l.account_id = ? AND e.deleted_at IS NULL AND e.ts_utc <= ?",
        )?;
        let rows = statement.query_map(params![account_id, localtime::day_end(as_of)], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?;
        for row in rows {
            let (debit, credit, currency, rate) = row?;
            let debit = line_to_base(&base, &parse_decimal(&debit)?, &currency, &rate)?;
            let credit = line_to_base(&base, &parse_decimal(&credit)?, &currency, &rate)?;
            balance = d_add(balance, debit)?;
            balance = d_sub(balance, credit)?;
        }
    }

    Ok(json!({ "ok": true, "balance": money(&balance) }))
}

// ── Trial balance ───────────────────────────────────────────────────────

/// One chart account, read in `ORDER BY code ASC` order.
struct TrialAccount {
    id: String,
    code: String,
    name: String,
    type_: String,
    is_active: i64,
}

fn is_account_type(value: &str) -> bool {
    matches!(
        value,
        "asset" | "liability" | "equity" | "revenue" | "expense"
    )
}

/// `getTrialBalance`: every account in code order with its base-currency
/// Σdebit / Σcredit over every live line up to the day of `asOf`.
fn trial_balance(conn: &Connection, payload: &Value, now: i64) -> Result<Value, CoreError> {
    let as_of = as_of(payload, now);

    let accounts = {
        let mut statement = conn.prepare(
            "SELECT id, code, name, type, is_active FROM chart_of_accounts ORDER BY code ASC",
        )?;
        let accounts = statement
            .query_map([], |row| {
                Ok(TrialAccount {
                    id: row.get(0)?,
                    code: row.get(1)?,
                    name: row.get(2)?,
                    type_: row.get(3)?,
                    is_active: row.get(4)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        accounts
    };

    let base = crate::region::base_currency(conn);
    // Per-account totals, keyed by account id; the key set is tiny.
    let mut sums: Vec<(String, Decimal, Decimal)> = Vec::new();
    {
        let mut statement = conn.prepare(
            "SELECT l.account_id, l.debit, l.credit, l.currency_code, l.fx_rate_locked
             FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
             WHERE e.deleted_at IS NULL AND e.ts_utc <= ?",
        )?;
        let rows = statement.query_map(params![localtime::day_end(as_of)], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        })?;
        for row in rows {
            let (account_id, debit, credit, currency, rate) = row?;
            let debit = line_to_base(&base, &parse_decimal(&debit)?, &currency, &rate)?;
            let credit = line_to_base(&base, &parse_decimal(&credit)?, &currency, &rate)?;
            let index = match sums.iter().position(|(id, _, _)| id == &account_id) {
                Some(index) => index,
                None => {
                    sums.push((account_id, Decimal::ZERO, Decimal::ZERO));
                    sums.len() - 1
                }
            };
            let total = &mut sums[index];
            total.1 = d_add(total.1, debit)?;
            total.2 = d_add(total.2, credit)?;
        }
    }
    let sum_of = |id: &str| {
        sums.iter()
            .find(|(account_id, _, _)| account_id == id)
            .map_or((Decimal::ZERO, Decimal::ZERO), |(_, debit, credit)| {
                (*debit, *credit)
            })
    };

    let mut total_debit = Decimal::ZERO;
    let mut total_credit = Decimal::ZERO;
    let mut rows: Vec<Value> = Vec::new();
    for account in &accounts {
        let (debit, credit) = sum_of(&account.id);
        if account.is_active != 1 && debit.is_zero() && credit.is_zero() {
            continue;
        }
        total_debit = d_add(total_debit, debit)?;
        total_credit = d_add(total_credit, credit)?;
        let type_ = if is_account_type(&account.type_) {
            account.type_.clone()
        } else {
            "asset".to_string()
        };
        rows.push(json!({
            "accountId": account.id,
            "code": account.code,
            "name": account.name,
            "type": type_,
            "isActive": account.is_active == 1,
            "debit": money(&debit),
            "credit": money(&credit),
            "balance": money(&d_sub(debit, credit)?),
        }));
    }

    Ok(json!({
        "ok": true,
        "asOf": as_of,
        "baseCurrency": crate::region::base_currency(conn),
        "rows": rows,
        "totalDebit": money(&total_debit),
        "totalCredit": money(&total_credit),
        "isBalanced": total_debit == total_credit,
    }))
}

// ── AR / AP ageing from journal lines ──────────────────────────────────

/// One document table reached through `ref_type` / `ref_id`.
struct MappedRef {
    ref_type: &'static str,
    void_ref_type: &'static str,
    table: &'static str,
    doc_column: &'static str,
}

/// `OpenItemsSpec`: the anchor account and the documents that settle it.
pub(crate) struct OpenSpec {
    account_code: &'static str,
    /// `LOWER(name) LIKE` patterns of the loose fallback match.
    name_patterns: [&'static str; 3],
    doc_ref_types: [&'static str; 2],
    mapped: [MappedRef; 2],
    doc_table: &'static str,
    party_table: &'static str,
    party_column: &'static str,
    /// +1 for debit-normal (AR), -1 for credit-normal (AP).
    sign: i64,
}

/// The document row behind an open item (`due_at`, number, party, name).
type OpenDocRow = (Option<i64>, Option<String>, Option<String>, Option<String>);

/// One open (unsettled) receivable / payable document.
pub(crate) struct OpenItem {
    pub(crate) doc_id: String,
    pub(crate) document_number: Option<String>,
    pub(crate) party_id: String,
    pub(crate) party_name: String,
    pub(crate) due_at_utc: i64,
    pub(crate) open: Decimal,
}

pub(crate) const AR_SPEC: OpenSpec = OpenSpec {
    account_code: AR_ACCOUNT_CODE,
    name_patterns: ["%piutang%", "%receivable%", "%ar %"],
    doc_ref_types: ["sales_invoice", "sales_invoice_void"],
    mapped: [
        MappedRef {
            ref_type: "payment_received",
            void_ref_type: "payment_received_void",
            table: "payments_received",
            doc_column: "applied_to_invoice_id",
        },
        MappedRef {
            ref_type: "sales_credit_note",
            void_ref_type: "sales_credit_note_void",
            table: "sales_credit_notes",
            doc_column: "invoice_id",
        },
    ],
    doc_table: "sales_invoices",
    party_table: "customers",
    party_column: "customer_id",
    sign: 1,
};

pub(crate) const AP_SPEC: OpenSpec = OpenSpec {
    account_code: AP_ACCOUNT_CODE,
    name_patterns: ["%hutang%", "%payable%", "%ap %"],
    doc_ref_types: ["vendor_bill", "vendor_bill_void"],
    mapped: [
        MappedRef {
            ref_type: "payment_made",
            void_ref_type: "payment_made_void",
            table: "payments_made",
            doc_column: "applied_to_bill_id",
        },
        MappedRef {
            ref_type: "purchase_debit_note",
            void_ref_type: "purchase_debit_note_void",
            table: "purchase_debit_notes",
            doc_column: "bill_id",
        },
    ],
    doc_table: "vendor_bills",
    party_table: "suppliers",
    party_column: "supplier_id",
    sign: -1,
};

/// `findArAccount` / `findApAccount`: the canonical code wins, else the loose
/// `LOWER(name) LIKE` match in code order.
fn find_anchor_account(conn: &Connection, spec: &OpenSpec) -> rusqlite::Result<Option<String>> {
    let by_code: Option<String> = conn
        .query_row(
            "SELECT id FROM chart_of_accounts WHERE code = ?",
            params![spec.account_code],
            |row| row.get(0),
        )
        .optional()?;
    if by_code.is_some() {
        return Ok(by_code);
    }
    let patterns = spec.name_patterns;
    let by_name: Option<String> = conn
        .query_row(
            "SELECT id FROM chart_of_accounts
             WHERE LOWER(name) LIKE ? OR LOWER(name) LIKE ? OR LOWER(name) LIKE ?
             ORDER BY code ASC LIMIT 1",
            params![patterns[0], patterns[1], patterns[2]],
            |row| row.get(0),
        )
        .optional()?;
    Ok(by_name)
}

/// `listOpenItemsCore`: the anchor-account lines dated up to the day of `asOf`,
/// summed per document (post + void, payments, credit / debit notes).
pub(crate) fn list_open_items(
    conn: &Connection,
    spec: &OpenSpec,
    as_of: i64,
) -> Result<Vec<OpenItem>, CoreError> {
    let Some(account_id) = find_anchor_account(conn, spec)? else {
        return Ok(Vec::new());
    };

    let mut mapped: Vec<&MappedRef> = Vec::new();
    for candidate in &spec.mapped {
        if table_exists(conn, candidate.table)? {
            mapped.push(candidate);
        }
    }

    let mut case_parts: Vec<String> = Vec::new();
    let mut joins: Vec<String> = Vec::new();
    let mut ref_types: Vec<SqlValue> = spec
        .doc_ref_types
        .iter()
        .map(|name| SqlValue::Text((*name).to_string()))
        .collect();
    let mut case_params: Vec<SqlValue> = Vec::new();
    let mut join_params: Vec<SqlValue> = Vec::new();
    for (index, item) in mapped.iter().enumerate() {
        case_parts.push(format!(
            "WHEN e.ref_type IN (?, ?) THEN m{index}.{}",
            item.doc_column
        ));
        case_params.push(SqlValue::Text(item.ref_type.to_string()));
        case_params.push(SqlValue::Text(item.void_ref_type.to_string()));
        joins.push(format!(
            "LEFT JOIN {} m{index} ON m{index}.id = e.ref_id AND e.ref_type IN (?, ?)",
            item.table
        ));
        join_params.push(SqlValue::Text(item.ref_type.to_string()));
        join_params.push(SqlValue::Text(item.void_ref_type.to_string()));
        ref_types.push(SqlValue::Text(item.ref_type.to_string()));
        ref_types.push(SqlValue::Text(item.void_ref_type.to_string()));
    }
    let doc_id_expr = if case_parts.is_empty() {
        "e.ref_id".to_string()
    } else {
        format!("CASE {} ELSE e.ref_id END", case_parts.join(" "))
    };
    let placeholders = vec!["?"; ref_types.len()].join(", ");
    let sql = format!(
        "SELECT {doc_id_expr} AS doc_id, l.debit, l.credit, l.currency_code, l.fx_rate_locked
         FROM journal_entry_lines l
         JOIN journal_entries e ON e.id = l.journal_entry_id
         {joins}
         WHERE l.account_id = ? AND e.deleted_at IS NULL AND e.ts_utc <= ?
           AND e.ref_type IN ({placeholders})",
        joins = joins.join(" ")
    );

    let mut binds: Vec<SqlValue> = Vec::new();
    binds.extend(case_params);
    binds.extend(join_params);
    binds.push(SqlValue::Text(account_id));
    binds.push(SqlValue::Integer(localtime::day_end(as_of)));
    binds.extend(ref_types);

    let rows: Vec<(Option<String>, String, String, String, String)> = {
        let mut statement = conn.prepare(&sql)?;
        let mapped_rows = statement.query_map(params_from_iter(binds), |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        })?;
        mapped_rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    // Insertion order matches the TypeScript `Map`; the report is bucketed.
    let base = crate::region::base_currency(conn);
    let mut per_doc: Vec<(String, Decimal)> = Vec::new();
    let mut index_of: HashMap<String, usize> = HashMap::new();
    for (doc_id, debit, credit, currency, rate) in rows {
        let Some(doc_id) = doc_id else { continue };
        let net = d_sub(
            line_to_base(&base, &parse_decimal(&debit)?, &currency, &rate)?,
            line_to_base(&base, &parse_decimal(&credit)?, &currency, &rate)?,
        )?;
        let signed = if spec.sign == 1 {
            net
        } else {
            d_sub(Decimal::ZERO, net)?
        };
        match index_of.get(&doc_id) {
            Some(&index) => per_doc[index].1 = d_add(per_doc[index].1, signed)?,
            None => {
                index_of.insert(doc_id.clone(), per_doc.len());
                per_doc.push((doc_id, signed));
            }
        }
    }

    let doc_sql = format!(
        "SELECT d.due_at_utc, d.document_number, d.{party} AS party_id, p.name AS party_name
         FROM {doc_table} d LEFT JOIN {party_table} p ON p.id = d.{party}
         WHERE d.id = ?",
        party = spec.party_column,
        doc_table = spec.doc_table,
        party_table = spec.party_table,
    );
    let mut items: Vec<OpenItem> = Vec::new();
    {
        let mut statement = conn.prepare(&doc_sql)?;
        for (doc_id, open) in per_doc {
            if open <= Decimal::ZERO {
                continue;
            }
            let doc: Option<OpenDocRow> = statement
                .query_row(params![doc_id], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })
                .optional()?;
            let Some((Some(due_at_utc), document_number, Some(party_id), party_name)) = doc else {
                continue;
            };
            items.push(OpenItem {
                doc_id,
                document_number,
                party_id,
                party_name: party_name.unwrap_or_default(),
                due_at_utc,
                open,
            });
        }
    }
    // `items.sort((a, b) => a.dueAtUtc - b.dueAtUtc || a.docId.localeCompare(b.docId))`.
    items.sort_by(|left, right| {
        left.due_at_utc
            .cmp(&right.due_at_utc)
            .then_with(|| left.doc_id.cmp(&right.doc_id))
    });

    Ok(items)
}

/// `agingBucketFor`: `current` when not yet due, then 1-30 / 31-60 / 61-90 /
/// 90+ days overdue. Days are calendar days: due today is not yet overdue.
pub(crate) fn aging_bucket_for(as_of: i64, due_at_utc: i64) -> &'static str {
    let days_overdue = localtime::day_number(as_of) - localtime::day_number(due_at_utc);
    if days_overdue <= 0 {
        "current"
    } else if days_overdue <= 30 {
        "b0_30"
    } else if days_overdue <= 60 {
        "b31_60"
    } else if days_overdue <= 90 {
        "b61_90"
    } else {
        "b90Plus"
    }
}

/// `buildAgingReport`: decimal-exact bucket sums over the open items.
pub(crate) fn build_aging_report(
    conn: &Connection,
    as_of: i64,
    items: &[OpenItem],
) -> Result<Value, CoreError> {
    let mut sums = [Decimal::ZERO; 5];
    let mut counts = [0i64; 5];
    for item in items {
        if item.open <= Decimal::ZERO {
            continue;
        }
        let index = match aging_bucket_for(as_of, item.due_at_utc) {
            "current" => 0,
            "b0_30" => 1,
            "b31_60" => 2,
            "b61_90" => 3,
            _ => 4,
        };
        sums[index] = d_add(sums[index], item.open)?;
        counts[index] += 1;
    }

    let mut total = Decimal::ZERO;
    for sum in &sums {
        total = d_add(total, *sum)?;
    }

    Ok(json!({
        "asOf": as_of,
        "baseCurrency": crate::region::base_currency(conn),
        "buckets": {
            "current": money(&sums[0]),
            "b0_30": money(&sums[1]),
            "b31_60": money(&sums[2]),
            "b61_90": money(&sums[3]),
            "b90Plus": money(&sums[4]),
        },
        "counts": {
            "current": counts[0],
            "b0_30": counts[1],
            "b31_60": counts[2],
            "b61_90": counts[3],
            "b90Plus": counts[4],
        },
        "total": money(&total),
    }))
}

/// Accounts-receivable aging as of `as_of` (the `sales/partySummary` shape).
pub(crate) fn ar_agings(conn: &Connection, as_of: i64) -> Result<Value, CoreError> {
    let items = list_open_items(conn, &AR_SPEC, as_of)?;
    build_aging_report(conn, as_of, &items)
}

/// Accounts-payable aging as of `as_of` (the `purchasing/partySummary` shape).
pub(crate) fn ap_agings(conn: &Connection, as_of: i64) -> Result<Value, CoreError> {
    let items = list_open_items(conn, &AP_SPEC, as_of)?;
    build_aging_report(conn, as_of, &items)
}

fn aging_report(
    conn: &Connection,
    spec: &OpenSpec,
    payload: &Value,
    now: i64,
) -> Result<Value, CoreError> {
    let as_of = as_of(payload, now);
    let items = list_open_items(conn, spec, as_of)?;
    let aging = build_aging_report(conn, as_of, &items)?;
    Ok(json!({ "ok": true, "aging": aging }))
}

// ── Dispatch ────────────────────────────────────────────────────────────

/// Dispatch one `accounting:*` report channel.
pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    _ctx_actor: Option<&str>,
) -> Value {
    let conn = &core.conn;
    let now = core.now();
    let result = match channel {
        "accounting:getAccountBalance" => account_balance(conn, payload, now),
        "accounting:getTrialBalance" => trial_balance(conn, payload, now),
        "accounting:getARAgings" => aging_report(conn, &AR_SPEC, payload, now),
        "accounting:getAPAgings" => aging_report(conn, &AP_SPEC, payload, now),
        _ => return guard::internal_error("unknown accounting report channel"),
    };
    match result {
        Ok(value) => value,
        Err(error) => guard::internal_error(&error_message(&error)),
    }
}
