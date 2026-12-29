//! `notifications:list`: derived home-screen notifications.
//!
//! Mirrors `src/main/notifications/service.ts` together with the open-item
//! query of `src/main/accounting/service.ts`, the low-stock totals of
//! `src/main/inventory/service.ts` and the recurring-date semantics of
//! `new Date(y, m - 1, d)`. Everything is computed on every call; nothing is
//! stored.
//!
//! Amounts are base-currency (IDR) 4-dp strings and every decimal.js
//! arithmetic result is rounded back to 20 significant digits, exactly like
//! decimal.js.

use std::collections::HashMap;

use chrono::{Datelike, Days, NaiveDate};
use rusqlite::types::Value as SqlValue;
use rusqlite::{params_from_iter, Connection, OptionalExtension};
use rust_decimal::prelude::ToPrimitive;
use rust_decimal::Decimal;
use serde_json::{Map, Value};

use crate::error::CoreError;
use crate::hr::is_admin;
use crate::jsfmt::{self, locale_compare_ids, to_fixed};
use crate::localtime;
use crate::money::money;
use crate::schedule;
use crate::{guard, Core};

const DAY: i64 = 86_400;

// ── decimal helpers ───────────────────────────────────────────────────────

/// decimal.js `new Decimal(text)`; a failure carries its exact message.
fn dec(text: &str) -> Result<Decimal, CoreError> {
    jsfmt::parse_decimal(text)
        .map_err(|_| CoreError::Invalid(format!("[DecimalError] Invalid argument: {text}")))
}

fn overflow() -> CoreError {
    CoreError::Invalid("[DecimalError] overflow".to_string())
}

fn d_add(a: Decimal, b: Decimal) -> Result<Decimal, CoreError> {
    a.checked_add(b)
        .map(|value| jsfmt::round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn d_sub(a: Decimal, b: Decimal) -> Result<Decimal, CoreError> {
    a.checked_sub(b)
        .map(|value| jsfmt::round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn d_mul(a: Decimal, b: Decimal) -> Result<Decimal, CoreError> {
    a.checked_mul(b)
        .map(|value| jsfmt::round_significant(&value, 20))
        .ok_or_else(overflow)
}

/// `lineToBase`: base-currency lines at face value, others at their locked
/// rate (`1` when the snapshot is an empty string).
fn line_to_base(
    base: &str,
    amount: &str,
    currency: &str,
    rate: &str,
) -> Result<Decimal, CoreError> {
    let amount = dec(amount)?;
    if currency == base {
        return Ok(amount);
    }
    let rate = if rate.is_empty() {
        dec("1")?
    } else {
        dec(rate)?
    };
    d_mul(amount, rate)
}

/// Calendar days from `earlier` to `later`: 0 on the same local day.
fn days_between(later: i64, earlier: i64) -> i64 {
    localtime::day_number(later) - localtime::day_number(earlier)
}

fn floor_days(later: i64, earlier: i64) -> i64 {
    let diff = later - earlier;
    if diff <= 0 {
        0
    } else {
        diff / DAY
    }
}

// ── entries and envelopes ─────────────────────────────────────────────────

struct Entry {
    id: String,
    ref_type: &'static str,
    label: String,
    sublabel: Option<String>,
    amount: Option<String>,
    date_utc: Option<i64>,
    days: Option<i64>,
    qty: Option<String>,
}

impl Entry {
    /// The `NativeEntry` key order from `src/shared/ipc.ts`.
    fn into_json(self) -> Value {
        let mut object = Map::new();
        object.insert("id".to_string(), Value::String(self.id));
        object.insert(
            "refType".to_string(),
            Value::String(self.ref_type.to_string()),
        );
        object.insert("label".to_string(), Value::String(self.label));
        object.insert(
            "sublabel".to_string(),
            self.sublabel.map_or(Value::Null, Value::String),
        );
        object.insert(
            "amount".to_string(),
            self.amount.map_or(Value::Null, Value::String),
        );
        object.insert("dateUtc".to_string(), json_i64(self.date_utc));
        object.insert("days".to_string(), json_i64(self.days));
        if let Some(qty) = self.qty {
            object.insert("qty".to_string(), Value::String(qty));
        }
        Value::Object(object)
    }
}

fn json_i64(value: Option<i64>) -> Value {
    value.map_or(Value::Null, Value::from)
}

fn notification_json(
    kind: &str,
    severity: &str,
    count: usize,
    total: Option<String>,
    entries: Vec<Entry>,
) -> Value {
    let mut object = Map::new();
    object.insert("kind".to_string(), Value::String(kind.to_string()));
    object.insert("severity".to_string(), Value::String(severity.to_string()));
    object.insert("count".to_string(), Value::from(count as u64));
    object.insert(
        "total".to_string(),
        total.map_or(Value::Null, Value::String),
    );
    object.insert(
        "entries".to_string(),
        Value::Array(entries.into_iter().map(Entry::into_json).collect()),
    );
    Value::Object(object)
}

// ── open AR / AP items (shared with the accounting port) ──────────────────

/// One open receivable / payable document derived from the ledger.
pub(crate) struct OpenItem {
    pub doc_id: String,
    pub doc_type: &'static str,
    pub document_number: Option<String>,
    pub party_name: String,
    pub due_at_utc: i64,
    pub open: Decimal,
}

/// One child document that maps to its parent invoice / bill.
struct MappedRef {
    ref_type: &'static str,
    void_ref_type: &'static str,
    table: &'static str,
    doc_column: &'static str,
}

struct OpenSpec {
    doc_type: &'static str,
    account_code: &'static str,
    name_patterns: [&'static str; 3],
    doc_ref_types: [&'static str; 2],
    mapped: [MappedRef; 2],
    doc_table: &'static str,
    party_table: &'static str,
    party_column: &'static str,
    sign: i32,
}

const AR_SPEC: OpenSpec = OpenSpec {
    doc_type: "sales_invoice",
    account_code: "1200",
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

const AP_SPEC: OpenSpec = OpenSpec {
    doc_type: "vendor_bill",
    account_code: "2100",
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

/// Open receivables (unpaid sales invoices) as of `as_of`, from the ledger.
pub(crate) fn open_receivables(conn: &Connection, as_of: i64) -> Result<Vec<OpenItem>, CoreError> {
    list_open_items(conn, &AR_SPEC, as_of)
}

/// Open payables (unpaid vendor bills) as of `as_of`, from the ledger.
pub(crate) fn open_payables(conn: &Connection, as_of: i64) -> Result<Vec<OpenItem>, CoreError> {
    list_open_items(conn, &AP_SPEC, as_of)
}

fn table_exists(conn: &Connection, table: &str) -> Result<bool, CoreError> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            [table],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

fn has_column(conn: &Connection, table: &str, column: &str) -> bool {
    let Ok(mut statement) = conn.prepare(&format!("PRAGMA table_info({table})")) else {
        return false;
    };
    let found = match statement.query_map([], |row| row.get::<_, String>(1)) {
        Ok(rows) => rows.filter_map(Result::ok).any(|name| name == column),
        Err(_) => false,
    };
    found
}

fn find_account(
    conn: &Connection,
    code: &str,
    patterns: [&str; 3],
) -> Result<Option<String>, CoreError> {
    let by_code: Option<String> = conn
        .query_row(
            "SELECT id FROM chart_of_accounts WHERE code = ? LIMIT 1",
            [code],
            |row| row.get(0),
        )
        .optional()?;
    if by_code.is_some() {
        return Ok(by_code);
    }
    let by_name: Option<String> = conn
        .query_row(
            "SELECT id FROM chart_of_accounts
             WHERE LOWER(name) LIKE ? OR LOWER(name) LIKE ? OR LOWER(name) LIKE ?
             ORDER BY code ASC LIMIT 1",
            patterns,
            |row| row.get(0),
        )
        .optional()?;
    Ok(by_name)
}

/// The canonical open-item computation: sums the anchor-account lines dated
/// up to the day of `as_of` per document, resolving payments and credit / debit
/// notes through their mapped documents.
fn list_open_items(
    conn: &Connection,
    spec: &OpenSpec,
    as_of: i64,
) -> Result<Vec<OpenItem>, CoreError> {
    let Some(account_id) = find_account(conn, spec.account_code, spec.name_patterns)? else {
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
            "LEFT JOIN {table} m{index} ON m{index}.id = e.ref_id AND e.ref_type IN (?, ?)",
            table = item.table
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
        mapped_rows.collect::<Result<Vec<_>, _>>()?
    };

    let base = crate::region::base_currency(conn);
    let sign = Decimal::from(spec.sign);
    let mut order: Vec<String> = Vec::new();
    let mut totals: HashMap<String, Decimal> = HashMap::new();
    for (doc_id, debit, credit, currency, rate) in rows {
        let Some(doc_id) = doc_id else { continue };
        let net = d_sub(
            line_to_base(&base, &debit, &currency, &rate)?,
            line_to_base(&base, &credit, &currency, &rate)?,
        )?;
        let signed = d_mul(net, sign)?;
        match totals.get_mut(&doc_id) {
            Some(total) => *total = d_add(*total, signed)?,
            None => {
                totals.insert(doc_id.clone(), signed);
                order.push(doc_id);
            }
        }
    }

    let doc_sql = format!(
        "SELECT d.due_at_utc, d.document_number, p.name AS party_name
         FROM {docs} d LEFT JOIN {parties} p ON p.id = d.{column}
         WHERE d.id = ?",
        docs = spec.doc_table,
        parties = spec.party_table,
        column = spec.party_column
    );
    let mut doc_statement = conn.prepare(&doc_sql)?;
    let mut items: Vec<OpenItem> = Vec::new();
    for doc_id in order {
        let open = totals
            .get(&doc_id)
            .copied()
            .ok_or_else(|| CoreError::Invalid("missing open total".to_string()))?;
        if open <= Decimal::ZERO {
            continue;
        }
        let document: Option<(Option<i64>, Option<String>, Option<String>)> = doc_statement
            .query_row([&doc_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .optional()?;
        let Some((Some(due_at_utc), document_number, party_name)) = document else {
            continue;
        };
        items.push(OpenItem {
            doc_id,
            doc_type: spec.doc_type,
            document_number,
            party_name: party_name.unwrap_or_default(),
            due_at_utc,
            open,
        });
    }
    items.sort_by(|left, right| {
        left.due_at_utc
            .cmp(&right.due_at_utc)
            .then_with(|| locale_compare_ids(&left.doc_id, &right.doc_id))
    });
    Ok(items)
}

fn money_notification(
    kind: &str,
    severity: &str,
    items: &[OpenItem],
    days_of: impl Fn(&OpenItem) -> i64,
) -> Result<Option<Value>, CoreError> {
    if items.is_empty() {
        return Ok(None);
    }
    let mut total = Decimal::ZERO;
    for item in items {
        total = d_add(total, item.open)?;
    }
    let mut top: Vec<&OpenItem> = items.iter().collect();
    top.sort_by(|left, right| right.open.cmp(&left.open));
    let entries: Vec<Entry> = top
        .into_iter()
        .take(5)
        .map(|item| Entry {
            id: item.doc_id.clone(),
            ref_type: item.doc_type,
            label: item
                .document_number
                .clone()
                .unwrap_or_else(|| item.doc_id.clone()),
            sublabel: Some(item.party_name.clone()),
            amount: Some(money(&item.open)),
            date_utc: Some(item.due_at_utc),
            days: Some(days_of(item)),
            qty: None,
        })
        .collect();
    Ok(Some(notification_json(
        kind,
        severity,
        items.len(),
        Some(money(&total)),
        entries,
    )))
}

// ── low stock ─────────────────────────────────────────────────────────────

fn low_stock(conn: &Connection) -> Result<Option<Value>, CoreError> {
    let items: Vec<(String, String, String, Option<String>)> = {
        let mut statement = conn.prepare(
            "SELECT id, sku, name, min_qty FROM items
             WHERE deleted_at IS NULL AND item_type = 'stock' ORDER BY sku ASC",
        )?;
        let rows = statement.query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    let mut sums: HashMap<String, Decimal> = HashMap::new();
    {
        let mut statement = conn.prepare("SELECT item_id, qty, avg_cost FROM stock_levels")?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        for row in rows {
            let (item_id, qty, avg_cost) = row?;
            let qty = dec(&qty)?;
            // Parsed for its error only; the notification never prints it.
            dec(&avg_cost)?;
            let total = sums.entry(item_id).or_insert(Decimal::ZERO);
            *total = d_add(*total, qty)?;
        }
    }

    let mut entries: Vec<Entry> = Vec::new();
    for (id, sku, name, min_qty) in items {
        let qty = sums.get(&id).copied().unwrap_or(Decimal::ZERO);
        let is_low = match &min_qty {
            Some(text) => qty <= dec(text)?,
            None => false,
        };
        if !is_low {
            continue;
        }
        entries.push(Entry {
            id,
            ref_type: "item",
            label: name,
            sublabel: Some(sku),
            amount: None,
            date_utc: None,
            days: None,
            qty: Some(to_fixed(&qty, 4)),
        });
    }
    if entries.is_empty() {
        return Ok(None);
    }
    let count = entries.len();
    Ok(Some(notification_json(
        "lowStock",
        "warning",
        count,
        None,
        entries.into_iter().take(10).collect(),
    )))
}

// ── expiry notifications ─────────────────────────────────────────────────

fn utc_date(unix: i64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp(unix, 0)
        .map(|moment| moment.date_naive().format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "1970-01-01".to_string())
}

fn parse_utc_date(text: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(text, "%Y-%m-%d").ok()
}

fn lot_notifications(
    conn: &Connection,
    now: i64,
) -> Result<(Option<Value>, Option<Value>), CoreError> {
    if !table_exists(conn, "stock_lots")? {
        return Ok((None, None));
    }
    let today = utc_date(now);
    let Some(today_date) = parse_utc_date(&today) else {
        return Ok((None, None));
    };
    let cutoff = today_date
        .checked_add_days(Days::new(30))
        .map(|day| day.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| today.clone());

    let mut sums: HashMap<String, Decimal> = HashMap::new();
    {
        let mut statement = conn.prepare("SELECT lot_id, qty FROM stock_lot_levels")?;
        let rows = statement.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (lot_id, qty_raw) = row?;
            let qty = dec(&qty_raw)?;
            let total = sums.entry(lot_id).or_insert(Decimal::ZERO);
            *total = d_add(*total, qty)?;
        }
    }

    let mut statement = conn.prepare(
        "SELECT l.id, l.lot_no, l.expiry_date, i.name, i.sku \
         FROM stock_lots l JOIN items i ON i.id = l.item_id \
         WHERE l.expiry_date IS NOT NULL \
         ORDER BY l.expiry_date ASC, l.lot_no ASC, i.sku ASC, l.id ASC",
    )?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut expired: Vec<Entry> = Vec::new();
    let mut expiring: Vec<Entry> = Vec::new();
    for (id, lot_no, expiry_date, item_name, sku) in rows {
        let qty = sums.get(&id).copied().unwrap_or(Decimal::ZERO);
        if qty <= Decimal::ZERO {
            continue;
        }
        let is_expired = expiry_date.as_str() < today.as_str();
        if !is_expired && expiry_date.as_str() > cutoff.as_str() {
            continue;
        }
        let expiry_day = parse_utc_date(&expiry_date);
        let date_utc = expiry_day
            .and_then(|day| day.and_hms_opt(0, 0, 0))
            .map(|moment| moment.and_utc().timestamp());
        let days = expiry_day.map(|day| {
            if is_expired {
                today_date.signed_duration_since(day).num_days()
            } else {
                day.signed_duration_since(today_date).num_days()
            }
        });
        let entry = Entry {
            id,
            ref_type: "stock_lot",
            label: lot_no,
            sublabel: Some(format!("{item_name} ({sku})")),
            amount: None,
            date_utc,
            days,
            qty: Some(to_fixed(&qty, 4)),
        };
        if is_expired {
            expired.push(entry);
        } else {
            expiring.push(entry);
        }
    }

    let expired_notice = if expired.is_empty() {
        None
    } else {
        let count = expired.len();
        Some(notification_json(
            "expiredLots",
            "critical",
            count,
            None,
            expired.into_iter().take(10).collect(),
        ))
    };
    let expiring_notice = if expiring.is_empty() {
        None
    } else {
        let count = expiring.len();
        Some(notification_json(
            "expiringLots",
            "warning",
            count,
            None,
            expiring.into_iter().take(10).collect(),
        ))
    };
    Ok((expired_notice, expiring_notice))
}

// ── overdue work orders ──────────────────────────────────────────────────

fn work_orders_overdue(conn: &Connection, now: i64) -> Result<Option<Value>, CoreError> {
    if !table_exists(conn, "work_orders")? {
        return Ok(None);
    }
    let mut statement = conn.prepare(
        "SELECT w.id, w.document_number, w.due_at_utc, w.qty, i.name, i.sku \
         FROM work_orders w JOIN items i ON i.id = w.item_id \
         WHERE w.status = 'draft' AND w.due_at_utc IS NOT NULL AND w.due_at_utc < ? \
         ORDER BY w.due_at_utc ASC, w.document_number ASC",
    )?;
    let rows = statement
        .query_map([localtime::day_start(now)], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    if rows.is_empty() {
        return Ok(None);
    }
    let count = rows.len();
    let mut entries = Vec::new();
    for (id, document_number, due_at_utc, qty_raw, item_name, sku) in rows.into_iter().take(10) {
        let qty = dec(&qty_raw)?;
        entries.push(Entry {
            id,
            ref_type: "work_order",
            label: document_number.unwrap_or_default(),
            sublabel: Some(format!("{item_name} ({sku})")),
            amount: None,
            date_utc: Some(due_at_utc),
            days: Some(days_between(now, due_at_utc)),
            qty: Some(to_fixed(&qty, 4)),
        });
    }
    Ok(Some(notification_json(
        "workOrdersOverdue",
        "warning",
        count,
        None,
        entries,
    )))
}

// ── stale drafts ──────────────────────────────────────────────────────────

struct DraftTable {
    table: &'static str,
    ref_type: &'static str,
}

const DRAFT_TABLES: [DraftTable; 9] = [
    DraftTable {
        table: "sales_quotes",
        ref_type: "sales_quote",
    },
    DraftTable {
        table: "sales_orders",
        ref_type: "sales_order",
    },
    DraftTable {
        table: "sales_invoices",
        ref_type: "sales_invoice",
    },
    DraftTable {
        table: "sales_credit_notes",
        ref_type: "sales_credit_note",
    },
    DraftTable {
        table: "purchase_orders",
        ref_type: "purchase_order",
    },
    DraftTable {
        table: "vendor_bills",
        ref_type: "vendor_bill",
    },
    DraftTable {
        table: "purchase_debit_notes",
        ref_type: "purchase_debit_note",
    },
    DraftTable {
        table: "stock_adjustments",
        ref_type: "stock_adjustment",
    },
    DraftTable {
        table: "stock_transfers",
        ref_type: "stock_transfer",
    },
];

fn stale_drafts(conn: &Connection, now: i64) -> Result<Option<Value>, CoreError> {
    let cutoff = now - 7 * DAY;
    let mut entries: Vec<Entry> = Vec::new();
    for draft in DRAFT_TABLES {
        if !has_column(conn, draft.table, "status") {
            continue;
        }
        let deleted = if has_column(conn, draft.table, "deleted_at") {
            "AND deleted_at IS NULL"
        } else {
            ""
        };
        let sql = format!(
            "SELECT id, document_number, created_at FROM {table}
             WHERE status = 'draft' {deleted} AND created_at < ? ORDER BY created_at ASC",
            table = draft.table
        );
        let mut statement = conn.prepare(&sql)?;
        let rows = statement.query_map([cutoff], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?;
        for row in rows {
            let (id, document_number, created_at) = row?;
            entries.push(Entry {
                label: document_number.unwrap_or_else(|| id.clone()),
                id,
                ref_type: draft.ref_type,
                sublabel: None,
                amount: None,
                date_utc: Some(created_at),
                days: Some(floor_days(now, created_at)),
                qty: None,
            });
        }
    }
    if entries.is_empty() {
        return Ok(None);
    }
    entries.sort_by_key(|entry| entry.date_utc.unwrap_or(0));
    let count = entries.len();
    Ok(Some(notification_json(
        "staleDrafts",
        "info",
        count,
        None,
        entries.into_iter().take(10).collect(),
    )))
}

// ── CRM activities (personal) ─────────────────────────────────────────────

/// Open activities assigned to the caller whose reminder or due time has come.
fn crm_activities(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
) -> Result<Option<Value>, CoreError> {
    let Some(actor) = ctx_actor else {
        return Ok(None);
    };
    if !has_column(conn, "crm_activities", "due_at_utc") {
        return Ok(None);
    }
    let mut statement = conn.prepare(
        "SELECT a.id, a.subject, COALESCE(l.contact_name, d.title), a.due_at_utc
         FROM crm_activities a
         LEFT JOIN crm_leads l ON l.id = a.lead_id LEFT JOIN crm_deals d ON d.id = a.deal_id
         WHERE a.assigned_user_id = ? AND a.done_at IS NULL
           AND COALESCE(a.remind_at_utc, a.due_at_utc) <= ?
           AND (a.lead_id IS NULL OR l.deleted_at IS NULL)
           AND (a.deal_id IS NULL OR d.deleted_at IS NULL)
         ORDER BY a.due_at_utc, a.rowid",
    )?;
    let rows = statement.query_map(rusqlite::params![actor, now], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, i64>(3)?,
        ))
    })?;
    let mut entries: Vec<Entry> = Vec::new();
    let mut late = false;
    for row in rows {
        let (id, subject, related_label, due_at_utc) = row?;
        late |= due_at_utc < now;
        entries.push(Entry {
            id,
            ref_type: "crm_activity",
            label: subject,
            sublabel: related_label,
            amount: None,
            date_utc: Some(due_at_utc),
            days: Some((now - due_at_utc).div_euclid(DAY)),
            qty: None,
        });
    }
    if entries.is_empty() {
        return Ok(None);
    }
    let count = entries.len();
    Ok(Some(notification_json(
        "crmActivities",
        if late { "critical" } else { "warning" },
        count,
        None,
        entries.into_iter().take(10).collect(),
    )))
}

// ── Waiting for a decision (admins) ───────────────────────────────────────

fn leave_requests_pending(conn: &Connection) -> Result<Option<Value>, CoreError> {
    if !has_column(conn, "leave_requests", "start_date") {
        return Ok(None);
    }
    let mut statement = conn.prepare(
        "SELECT r.id, e.name, r.start_date || '..' || r.end_date, r.created_at
         FROM leave_requests r JOIN employees e ON e.id = r.employee_id
         WHERE r.status = 'submitted' ORDER BY r.created_at, r.rowid",
    )?;
    let entries = statement
        .query_map([], |row| {
            Ok(Entry {
                id: row.get(0)?,
                ref_type: "leave_request",
                label: row.get(1)?,
                sublabel: row.get(2)?,
                amount: None,
                date_utc: row.get(3)?,
                days: None,
                qty: None,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    if entries.is_empty() {
        return Ok(None);
    }
    let count = entries.len();
    Ok(Some(notification_json(
        "leaveRequestsPending",
        "info",
        count,
        None,
        entries.into_iter().take(10).collect(),
    )))
}

fn expense_claims_pending(conn: &Connection) -> Result<Option<Value>, CoreError> {
    if !has_column(conn, "expense_claims", "submitted_at") {
        return Ok(None);
    }
    let mut statement = conn.prepare(
        "SELECT c.id, c.title, e.name, c.total, c.submitted_at
         FROM expense_claims c JOIN employees e ON e.id = c.employee_id
         WHERE c.status = 'submitted' ORDER BY c.submitted_at, c.rowid",
    )?;
    let entries = statement
        .query_map([], |row| {
            Ok(Entry {
                id: row.get(0)?,
                ref_type: "expense_claim",
                label: row.get(1)?,
                sublabel: row.get(2)?,
                amount: row.get(3)?,
                date_utc: row.get(4)?,
                days: None,
                qty: None,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    if entries.is_empty() {
        return Ok(None);
    }
    let mut total = Decimal::ZERO;
    for amount in entries.iter().filter_map(|entry| entry.amount.as_deref()) {
        total += jsfmt::parse_decimal(amount)?;
    }
    let count = entries.len();
    Ok(Some(notification_json(
        "expenseClaimsPending",
        "info",
        count,
        Some(to_fixed(&total, 4)),
        entries.into_iter().take(10).collect(),
    )))
}

// ── recurring invoices ────────────────────────────────────────────────────

fn recurring_due(conn: &Connection, now: i64) -> Result<Option<Value>, CoreError> {
    if !has_column(conn, "recurring_invoices", "next_run_date") {
        return Ok(None);
    }
    let today = localtime::local_date_string(now);
    let mut statement = conn.prepare(
        "SELECT r.id, r.next_run_date, c.name AS customer_name
         FROM recurring_invoices r LEFT JOIN customers c ON c.id = r.customer_id
         WHERE r.is_active = 1 AND r.next_run_date <= ?
           AND (r.end_date IS NULL OR r.end_date >= r.next_run_date)
         ORDER BY r.next_run_date ASC",
    )?;
    let rows = statement.query_map([today], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
        ))
    })?;
    let mut entries: Vec<Entry> = Vec::new();
    for row in rows {
        let (id, next_run_date, customer_name) = row?;
        entries.push(Entry {
            label: customer_name.unwrap_or_else(|| id.clone()),
            id,
            ref_type: "recurring_invoice",
            sublabel: Some(next_run_date.clone()),
            amount: None,
            date_utc: recurring_date_utc(&next_run_date),
            days: None,
            qty: None,
        });
    }
    if entries.is_empty() {
        return Ok(None);
    }
    let count = entries.len();
    Ok(Some(notification_json(
        "recurringDue",
        "warning",
        count,
        None,
        entries.into_iter().take(10).collect(),
    )))
}

/// JavaScript `Number(text)` for a date part, truncated toward zero
/// (`None` when it is `NaN`). The exact decimal parser keeps hex, octal,
/// binary and `Infinity` text rejected, as the plan's accepted difference
/// allows.
fn js_number(text: &str) -> Option<i64> {
    let trimmed = jsfmt::js_trim(text);
    if trimmed.is_empty() {
        return Some(0);
    }
    jsfmt::parse_decimal(trimmed).ok()?.to_i64()
}

/// Local midnight of JavaScript `new Date(y, m - 1, d)` for `YYYY-MM-DD`
/// text: a missing part defaults to 1 (year 1970), an explicit 0 rolls back,
/// and years 0-99 mean 1900-1999.
fn recurring_date_utc(text: &str) -> Option<i64> {
    let mut parts = text.split('-');
    let year = match parts.next() {
        Some(part) => js_number(part)?,
        None => 1970,
    };
    let month = match parts.next() {
        Some(part) => js_number(part)?,
        None => 1,
    };
    let day = match parts.next() {
        Some(part) => js_number(part)?,
        None => 1,
    };
    let year = if (0..=99).contains(&year) {
        year + 1900
    } else {
        year
    };
    let month_index = year.checked_mul(12)?.checked_add(month - 1)?;
    let target_year = i32::try_from(month_index.div_euclid(12)).ok()?;
    let target_month = u32::try_from(month_index.rem_euclid(12) + 1).ok()?;
    let base = NaiveDate::from_ymd_opt(target_year, target_month, 1)?;
    let offset = day - 1;
    let date = if offset >= 0 {
        base.checked_add_days(Days::new(offset as u64))?
    } else {
        base.checked_sub_days(Days::new(offset.unsigned_abs()))?
    };
    localtime::local_midnight(date.year(), date.month(), date.day())
}

// ── channel ───────────────────────────────────────────────────────────────

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    _payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    match channel {
        "notifications:list" => {
            let now = core.now();
            match run(core.connection(), now, ctx_actor) {
                Ok(mut value) => {
                    if let (Some(problem), Some(list)) =
                        (backup_problem(core), value["notifications"].as_array_mut())
                    {
                        list.push(problem);
                    }
                    value
                }
                Err(error) => guard::internal_error(&error_message(&error)),
            }
        }
        _ => guard::internal_error("unknown notifications channel"),
    }
}

/// The latest backup failed or left a company out. Shown to those who can do
/// something about it, in every company, until a complete backup is made.
fn backup_problem(core: &Core) -> Option<Value> {
    if !core.caller.as_ref()?.home_admin {
        return None;
    }
    let problem = schedule::problem(core.data_dir.as_deref()?)?;
    if problem.reason.is_some() {
        return Some(notification_json(
            "backupFailed",
            "critical",
            1,
            None,
            Vec::new(),
        ));
    }
    let entries: Vec<Entry> = problem
        .missing
        .into_iter()
        .map(|company| Entry {
            id: format!("company-{}", company.id),
            ref_type: "backup",
            label: company.name,
            sublabel: None,
            amount: None,
            date_utc: None,
            days: None,
            qty: None,
        })
        .collect();
    let count = entries.len();
    Some(notification_json(
        "backupIncomplete",
        "critical",
        count,
        None,
        entries,
    ))
}

fn error_message(error: &CoreError) -> String {
    match error {
        CoreError::Invalid(text) => text.clone(),
        other => other.to_string(),
    }
}

fn run(conn: &Connection, now: i64, ctx_actor: Option<&str>) -> Result<Value, CoreError> {
    let mut notifications: Vec<Value> = Vec::new();

    let overdue: Vec<OpenItem> = open_receivables(conn, now)?
        .into_iter()
        .filter(|item| days_between(now, item.due_at_utc) > 0)
        .collect();
    if let Some(value) = money_notification("overdueInvoices", "critical", &overdue, |item| {
        days_between(now, item.due_at_utc)
    })? {
        notifications.push(value);
    }

    let soon: Vec<OpenItem> = open_payables(conn, now)?
        .into_iter()
        .filter(|item| (0..=7).contains(&days_between(item.due_at_utc, now)))
        .collect();
    if let Some(value) = money_notification("billsDueSoon", "warning", &soon, |item| {
        days_between(item.due_at_utc, now)
    })? {
        notifications.push(value);
    }

    if let Some(value) = low_stock(conn)? {
        notifications.push(value);
    }
    let (expired_lots, expiring_lots) = lot_notifications(conn, now)?;
    if let Some(value) = expired_lots {
        notifications.push(value);
    }
    if let Some(value) = expiring_lots {
        notifications.push(value);
    }
    if let Some(value) = work_orders_overdue(conn, now)? {
        notifications.push(value);
    }
    if let Some(value) = crm_activities(conn, now, ctx_actor)? {
        notifications.push(value);
    }
    if is_admin(conn, ctx_actor)? {
        notifications.extend(leave_requests_pending(conn)?);
        notifications.extend(expense_claims_pending(conn)?);
    }
    if let Some(value) = stale_drafts(conn, now)? {
        notifications.push(value);
    }
    if let Some(value) = recurring_due(conn, now)? {
        notifications.push(value);
    }

    Ok(serde_json::json!({
        "ok": true,
        "generatedAt": now,
        "notifications": notifications,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn_with_lots() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(
            "CREATE TABLE items (id TEXT PRIMARY KEY, sku TEXT NOT NULL, name TEXT NOT NULL);
             CREATE TABLE stock_lots (
               id TEXT PRIMARY KEY, item_id TEXT NOT NULL, lot_no TEXT NOT NULL,
               expiry_date TEXT, mfg_date TEXT
             );
             CREATE TABLE stock_lot_levels (
               lot_id TEXT NOT NULL, warehouse_id TEXT NOT NULL, qty TEXT NOT NULL
             );
             INSERT INTO items (id, sku, name) VALUES ('item-1', 'SKU-1', 'Vaksin');
             INSERT INTO stock_lots (id, item_id, lot_no, expiry_date) VALUES
               ('lot-exp', 'item-1', 'L-EXP', '2027-01-10'),
               ('lot-today', 'item-1', 'L-TODAY', '2027-01-15'),
               ('lot-30', 'item-1', 'L-30', '2027-02-14'),
               ('lot-31', 'item-1', 'L-31', '2027-02-15'),
               ('lot-empty', 'item-1', 'L-EMPTY', '2027-02-01');
             INSERT INTO stock_lot_levels (lot_id, warehouse_id, qty) VALUES
               ('lot-exp', 'wh-1', '1.0000'),
               ('lot-today', 'wh-1', '2.0000'),
               ('lot-30', 'wh-1', '3.0000'),
               ('lot-31', 'wh-1', '4.0000'),
               ('lot-empty', 'wh-1', '0.0000');",
        )
        .expect("schema");
        conn
    }

    fn entry_labels(notification: &Value) -> Vec<String> {
        notification["entries"]
            .as_array()
            .expect("entries")
            .iter()
            .map(|entry| entry["label"].as_str().expect("label").to_string())
            .collect()
    }

    #[test]
    fn expiring_lots_boundary_is_thirty_days() {
        let conn = conn_with_lots();
        // 1_800_000_000 = 2027-01-15T08:00:00Z, so today is 2027-01-15.
        let (expired, expiring) =
            lot_notifications(&conn, 1_800_000_000).expect("lot notifications");
        let expired = expired.expect("expired lots");
        assert_eq!(entry_labels(&expired), vec!["L-EXP"]);
        let expiring = expiring.expect("expiring lots");
        assert_eq!(entry_labels(&expiring), vec!["L-TODAY", "L-30"]);
        let entries = expiring["entries"].as_array().expect("entries");
        assert_eq!(entries[0]["days"].as_i64(), Some(0));
        assert_eq!(entries[1]["days"].as_i64(), Some(30));
        assert_eq!(entries[1]["dateUtc"].as_i64(), Some(1_802_563_200));
    }
}
