//! Sales, purchasing and tax reports (`src/main/reports/business.ts`).
//!
//! The range applies to the DOCUMENT date `COALESCE(issued, posted, created)`.
//! Only posted / paid invoices and bills count (notes: posted), soft-deleted
//! rows are excluded, and every amount is base currency in 4-dp strings.

use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use rust_decimal::Decimal;
use serde_json::{json, Value};

use super::buckets::{bucket_key, enumerate_buckets, Granularity};
use super::ReportError;
use crate::jsfmt::{locale_compare_text, parse_decimal, round_significant, to_fixed};
use crate::localtime::oldest_day_first;
use crate::money::money;

pub(crate) const DOC_DATE_SQL: &str = "COALESCE(d.issued_at_utc, d.posted_at_utc, d.created_at)";

fn overflow() -> ReportError {
    ReportError::Internal("[DecimalError] overflow".to_string())
}

fn d_add(left: Decimal, right: Decimal) -> Result<Decimal, ReportError> {
    left.checked_add(right)
        .map(|value| round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn d_sub(left: Decimal, right: Decimal) -> Result<Decimal, ReportError> {
    left.checked_sub(right)
        .map(|value| round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn d_mul(left: Decimal, right: Decimal) -> Result<Decimal, ReportError> {
    left.checked_mul(right)
        .map(|value| round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn d_div(left: Decimal, right: Decimal) -> Result<Decimal, ReportError> {
    left.checked_div(right)
        .map(|value| round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn integer(payload: &Value, key: &str) -> i64 {
    payload
        .get(key)
        .and_then(crate::validate::json_integer)
        .unwrap_or(0)
}

fn text(payload: &Value, key: &str) -> String {
    payload
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn table_exists(conn: &Connection, table: &str) -> Result<bool, ReportError> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            params![table],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

struct DocRow {
    id: String,
    document_number: Option<String>,
    party_id: Option<String>,
    party_code: Option<String>,
    party_name: Option<String>,
    party_tax_id: Option<String>,
    party_tax_id_type: Option<String>,
    currency_code: String,
    fx_rate_locked: String,
    tax_amount: String,
    total: String,
    doc_date: i64,
}

struct DocSpec {
    table: &'static str,
    party_table: &'static str,
    party_column: &'static str,
    statuses: [&'static str; 2],
    status_count: usize,
    tax_id_type_sql: &'static str,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DocKind {
    Invoice,
    Bill,
    CreditNote,
    DebitNote,
}

fn spec_of(kind: DocKind) -> DocSpec {
    match kind {
        DocKind::Invoice => DocSpec {
            table: "sales_invoices",
            party_table: "customers",
            party_column: "customer_id",
            statuses: ["posted", "paid"],
            status_count: 2,
            tax_id_type_sql: "p.tax_id_type",
        },
        DocKind::Bill => DocSpec {
            table: "vendor_bills",
            party_table: "suppliers",
            party_column: "supplier_id",
            statuses: ["posted", "paid"],
            status_count: 2,
            tax_id_type_sql: "NULL",
        },
        DocKind::CreditNote => DocSpec {
            table: "sales_credit_notes",
            party_table: "customers",
            party_column: "customer_id",
            statuses: ["posted", "posted"],
            status_count: 1,
            tax_id_type_sql: "p.tax_id_type",
        },
        DocKind::DebitNote => DocSpec {
            table: "purchase_debit_notes",
            party_table: "suppliers",
            party_column: "supplier_id",
            statuses: ["posted", "posted"],
            status_count: 1,
            tax_id_type_sql: "NULL",
        },
    }
}

/// Live documents of a kind whose document date is in range (by date).
fn load_docs(
    conn: &Connection,
    kind: DocKind,
    from: i64,
    to: i64,
) -> Result<Vec<DocRow>, ReportError> {
    let spec = spec_of(kind);
    if !table_exists(conn, spec.table)? {
        return Ok(Vec::new());
    }
    let statuses: Vec<&str> = spec.statuses[..spec.status_count].to_vec();
    let placeholders = vec!["?"; statuses.len()].join(", ");
    let sql = format!(
        "SELECT d.id, d.document_number, d.{party} AS party_id, p.code AS party_code,
                p.name AS party_name, p.tax_id AS party_tax_id,
                {tax_type} AS party_tax_id_type,
                d.currency_code, d.fx_rate_locked, d.tax_amount, d.total,
                {doc_date} AS doc_date, d.rowid
         FROM {table} d LEFT JOIN {party_table} p ON p.id = d.{party}
         WHERE d.deleted_at IS NULL
           AND d.status IN ({placeholders})
           AND {doc_date} >= ? AND {doc_date} <= ?",
        party = spec.party_column,
        tax_type = spec.tax_id_type_sql,
        doc_date = DOC_DATE_SQL,
        table = spec.table,
        party_table = spec.party_table,
    );
    let mut statement = conn.prepare(&sql)?;
    let mut binds: Vec<rusqlite::types::Value> = statuses
        .iter()
        .map(|value| rusqlite::types::Value::Text((*value).to_string()))
        .collect();
    binds.push(rusqlite::types::Value::Integer(from));
    binds.push(rusqlite::types::Value::Integer(to));
    let rows = statement.query_map(rusqlite::params_from_iter(binds), |row| {
        let doc = DocRow {
            id: row.get(0)?,
            document_number: row.get(1)?,
            party_id: row.get(2)?,
            party_code: row.get(3)?,
            party_name: row.get(4)?,
            party_tax_id: row.get(5)?,
            party_tax_id_type: row.get(6)?,
            currency_code: row.get(7)?,
            fx_rate_locked: row.get(8)?,
            tax_amount: row.get(9)?,
            total: row.get(10)?,
            doc_date: row.get(11)?,
        };
        Ok((doc.doc_date, row.get(12)?, doc))
    })?;
    Ok(oldest_day_first(
        rows.collect::<rusqlite::Result<Vec<_>>>()?,
    ))
}

struct DocAmounts {
    dpp: Decimal,
    tax: Decimal,
    total: Decimal,
}

fn doc_amounts(row: &DocRow) -> Result<DocAmounts, ReportError> {
    let total = crate::money::to_base(
        &parse_decimal(&row.total)?,
        &parse_decimal(&row.fx_rate_locked)?,
    )?;
    let tax = crate::money::to_base(
        &parse_decimal(&row.tax_amount)?,
        &parse_decimal(&row.fx_rate_locked)?,
    )?;
    Ok(DocAmounts {
        dpp: d_sub(total, tax)?,
        tax,
        total,
    })
}

fn range(payload: &Value) -> (i64, i64) {
    (integer(payload, "from"), integer(payload, "to"))
}

// ── Sales / purchases by party ────────────────────────────────────────────

struct PartyAcc {
    party_id: String,
    code: String,
    name: String,
    count: i64,
    dpp: Decimal,
    tax: Decimal,
    total: Decimal,
    returns: Decimal,
}

/// Totals in first-seen order, found by id.
struct Found<T> {
    list: Vec<T>,
    at: HashMap<String, usize>,
}

impl<T> Found<T> {
    fn new() -> Self {
        Found {
            list: Vec::new(),
            at: HashMap::new(),
        }
    }

    fn entry(&mut self, id: &str, start: impl FnOnce() -> T) -> &mut T {
        let index = match self.at.get(id) {
            Some(&index) => index,
            None => {
                self.at.insert(id.to_string(), self.list.len());
                self.list.push(start());
                self.list.len() - 1
            }
        };
        &mut self.list[index]
    }
}

fn party_acc<'a>(acc: &'a mut Found<PartyAcc>, row: &DocRow) -> &'a mut PartyAcc {
    let party_id = row.party_id.as_deref().unwrap_or_default();
    acc.entry(party_id, || PartyAcc {
        party_id: party_id.to_string(),
        code: row.party_code.clone().unwrap_or_default(),
        name: row.party_name.clone().unwrap_or_default(),
        count: 0,
        dpp: Decimal::ZERO,
        tax: Decimal::ZERO,
        total: Decimal::ZERO,
        returns: Decimal::ZERO,
    })
}

fn by_party(
    conn: &Connection,
    payload: &Value,
    doc_kind: DocKind,
    return_kind: DocKind,
) -> Result<Value, ReportError> {
    let (from, to) = range(payload);
    let mut acc: Found<PartyAcc> = Found::new();
    for row in load_docs(conn, doc_kind, from, to)? {
        let amounts = doc_amounts(&row)?;
        let entry = party_acc(&mut acc, &row);
        entry.count += 1;
        entry.dpp = d_add(entry.dpp, amounts.dpp)?;
        entry.tax = d_add(entry.tax, amounts.tax)?;
        entry.total = d_add(entry.total, amounts.total)?;
    }
    for row in load_docs(conn, return_kind, from, to)? {
        let amounts = doc_amounts(&row)?;
        let entry = party_acc(&mut acc, &row);
        entry.returns = d_add(entry.returns, amounts.dpp)?;
    }

    let mut totals = (
        0i64,
        Decimal::ZERO,
        Decimal::ZERO,
        Decimal::ZERO,
        Decimal::ZERO,
    );
    let mut rows = Vec::new();
    for entry in &acc.list {
        totals.0 += entry.count;
        totals.1 = d_add(totals.1, entry.dpp)?;
        totals.2 = d_add(totals.2, entry.tax)?;
        totals.3 = d_add(totals.3, entry.total)?;
        totals.4 = d_add(totals.4, entry.returns)?;
        let net = d_sub(entry.dpp, entry.returns)?;
        rows.push((
            net,
            json!({
                "partyId": entry.party_id,
                "code": entry.code,
                "name": entry.name,
                "documentCount": entry.count,
                "subtotal": money(&entry.dpp),
                "tax": money(&entry.tax),
                "total": money(&entry.total),
                "returns": money(&entry.returns),
                "net": money(&net),
            }),
        ));
    }
    rows.sort_by(|left, right| {
        right.0.cmp(&left.0).then_with(|| {
            locale_compare_text(
                left.1["name"].as_str().unwrap_or(""),
                right.1["name"].as_str().unwrap_or(""),
            )
        })
    });

    Ok(json!({
        "baseCurrency": crate::region::base_currency(conn),
        "from": from,
        "to": to,
        "rows": rows.into_iter().map(|(_, row)| row).collect::<Vec<_>>(),
        "totals": {
            "documentCount": totals.0,
            "subtotal": money(&totals.1),
            "tax": money(&totals.2),
            "total": money(&totals.3),
            "returns": money(&totals.4),
            "net": money(&d_sub(totals.1, totals.4)?),
        },
    }))
}

pub(super) fn sales_by_customer(conn: &Connection, payload: &Value) -> Result<Value, ReportError> {
    by_party(conn, payload, DocKind::Invoice, DocKind::CreditNote)
}

pub(super) fn purchases_by_supplier(
    conn: &Connection,
    payload: &Value,
) -> Result<Value, ReportError> {
    by_party(conn, payload, DocKind::Bill, DocKind::DebitNote)
}

// ── Sales by item ─────────────────────────────────────────────────────────

struct ItemAcc {
    item_id: String,
    qty: Decimal,
    revenue: Decimal,
    cogs: Decimal,
}

fn item_acc<'a>(acc: &'a mut Found<ItemAcc>, item_id: &str) -> &'a mut ItemAcc {
    acc.entry(item_id, || ItemAcc {
        item_id: item_id.to_string(),
        qty: Decimal::ZERO,
        revenue: Decimal::ZERO,
        cogs: Decimal::ZERO,
    })
}

fn pct(margin: Decimal, revenue: Decimal) -> Result<Value, ReportError> {
    if revenue.is_zero() {
        return Ok(Value::Null);
    }
    let value = d_mul(d_div(margin, revenue)?, Decimal::from(100))?;
    Ok(Value::String(to_fixed(&value, 2)))
}

pub(super) fn sales_by_item(conn: &Connection, payload: &Value) -> Result<Value, ReportError> {
    let (from, to) = range(payload);
    let mut acc: Found<ItemAcc> = Found::new();

    for invoice in load_docs(conn, DocKind::Invoice, from, to)? {
        {
            let mut statement = conn.prepare_cached(
                "SELECT item_id, qty, unit_price FROM sales_invoice_lines WHERE sales_invoice_id = ?",
            )?;
            let rows = statement.query_map(params![invoice.id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?;
            for row in rows {
                let (item_id, qty, unit_price) = row?;
                let entry = item_acc(&mut acc, &item_id);
                let qty_value = parse_decimal(&qty)?;
                entry.qty = d_add(entry.qty, qty_value)?;
                let amount = d_mul(qty_value, parse_decimal(&unit_price)?)?;
                entry.revenue = d_add(
                    entry.revenue,
                    crate::money::to_base(&amount, &parse_decimal(&invoice.fx_rate_locked)?)?,
                )?;
            }
        }
        {
            let mut statement = conn.prepare_cached(
                "SELECT item_id, qty_out, unit_cost FROM stock_movements WHERE ref_type = ? AND ref_id = ?",
            )?;
            let rows = statement.query_map(params!["sales_invoice", invoice.id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?;
            for row in rows {
                let (item_id, qty_out, unit_cost) = row?;
                let entry = item_acc(&mut acc, &item_id);
                entry.cogs = d_add(
                    entry.cogs,
                    d_mul(parse_decimal(&qty_out)?, parse_decimal(&unit_cost)?)?,
                )?;
            }
        }
    }

    if table_exists(conn, "sales_credit_note_lines")? {
        for note in load_docs(conn, DocKind::CreditNote, from, to)? {
            {
                let mut statement = conn.prepare_cached(
                    "SELECT item_id, qty, unit_price FROM sales_credit_note_lines
                     WHERE credit_note_id = ? AND item_id IS NOT NULL",
                )?;
                let rows = statement.query_map(params![note.id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })?;
                for row in rows {
                    let (item_id, qty, unit_price) = row?;
                    let entry = item_acc(&mut acc, &item_id);
                    let qty_value = parse_decimal(&qty)?;
                    entry.qty = d_sub(entry.qty, qty_value)?;
                    let amount = d_mul(qty_value, parse_decimal(&unit_price)?)?;
                    entry.revenue = d_sub(
                        entry.revenue,
                        crate::money::to_base(&amount, &parse_decimal(&note.fx_rate_locked)?)?,
                    )?;
                }
            }
            {
                let mut statement = conn.prepare_cached(
                    "SELECT item_id, qty_in, unit_cost FROM stock_movements WHERE ref_type = ? AND ref_id = ?",
                )?;
                let rows = statement.query_map(params!["sales_credit_note", note.id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })?;
                for row in rows {
                    let (item_id, qty_in, unit_cost) = row?;
                    let entry = item_acc(&mut acc, &item_id);
                    entry.cogs = d_sub(
                        entry.cogs,
                        d_mul(parse_decimal(&qty_in)?, parse_decimal(&unit_cost)?)?,
                    )?;
                }
            }
        }
    }

    let mut statement = conn.prepare("SELECT sku, name FROM items WHERE id = ?")?;
    let mut totals = (Decimal::ZERO, Decimal::ZERO, Decimal::ZERO);
    let mut rows: Vec<(Decimal, Value)> = Vec::new();
    for entry in &acc.list {
        let item: Option<(String, String)> = statement
            .query_row(params![entry.item_id], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()?;
        let (sku, name) = item.unwrap_or_default();
        let margin = d_sub(entry.revenue, entry.cogs)?;
        totals.0 = d_add(totals.0, entry.qty)?;
        totals.1 = d_add(totals.1, entry.revenue)?;
        totals.2 = d_add(totals.2, entry.cogs)?;
        rows.push((
            entry.revenue,
            json!({
                "itemId": entry.item_id,
                "sku": sku,
                "name": name,
                "qty": money(&entry.qty),
                "revenue": money(&entry.revenue),
                "cogs": money(&entry.cogs),
                "margin": money(&margin),
                "marginPct": pct(margin, entry.revenue)?,
            }),
        ));
    }
    rows.sort_by(|left, right| right.0.cmp(&left.0));
    let total_margin = d_sub(totals.1, totals.2)?;
    Ok(json!({
        "baseCurrency": crate::region::base_currency(conn),
        "from": from,
        "to": to,
        "rows": rows.into_iter().map(|(_, row)| row).collect::<Vec<_>>(),
        "totals": {
            "qty": money(&totals.0),
            "revenue": money(&totals.1),
            "cogs": money(&totals.2),
            "margin": money(&total_margin),
            "marginPct": pct(total_margin, totals.1)?,
        },
    }))
}

// ── Sales by period ───────────────────────────────────────────────────────

fn granularity(payload: &Value) -> Granularity {
    Granularity::parse(&text(payload, "granularity")).unwrap_or(Granularity::Month)
}

pub(super) fn sales_by_period(conn: &Connection, payload: &Value) -> Result<Value, ReportError> {
    let (from, to) = range(payload);
    let granularity = granularity(payload);
    let buckets = enumerate_buckets(from, to, granularity);
    struct PeriodAcc {
        key: String,
        count: i64,
        dpp: Decimal,
        tax: Decimal,
        total: Decimal,
        returns: Decimal,
    }
    let mut acc: Vec<PeriodAcc> = buckets
        .iter()
        .map(|bucket| PeriodAcc {
            key: bucket.key.clone(),
            count: 0,
            dpp: Decimal::ZERO,
            tax: Decimal::ZERO,
            total: Decimal::ZERO,
            returns: Decimal::ZERO,
        })
        .collect();
    for invoice in load_docs(conn, DocKind::Invoice, from, to)? {
        let key = bucket_key(invoice.doc_date, granularity);
        let Some(entry) = acc.iter_mut().find(|entry| entry.key == key) else {
            continue;
        };
        let amounts = doc_amounts(&invoice)?;
        entry.count += 1;
        entry.dpp = d_add(entry.dpp, amounts.dpp)?;
        entry.tax = d_add(entry.tax, amounts.tax)?;
        entry.total = d_add(entry.total, amounts.total)?;
    }
    for note in load_docs(conn, DocKind::CreditNote, from, to)? {
        let key = bucket_key(note.doc_date, granularity);
        if let Some(entry) = acc.iter_mut().find(|entry| entry.key == key) {
            entry.returns = d_add(entry.returns, doc_amounts(&note)?.dpp)?;
        }
    }
    let mut rows = Vec::new();
    for (bucket, entry) in buckets.iter().zip(acc.iter()) {
        rows.push(json!({
            "key": bucket.key,
            "from": bucket.from,
            "to": bucket.to,
            "invoiceCount": entry.count,
            "subtotal": money(&entry.dpp),
            "tax": money(&entry.tax),
            "total": money(&entry.total),
            "returns": money(&entry.returns),
            "net": money(&d_sub(entry.dpp, entry.returns)?),
        }));
    }
    Ok(json!({
        "baseCurrency": crate::region::base_currency(conn),
        "from": from,
        "to": to,
        "granularity": match granularity {
            Granularity::Day => "day",
            Granularity::Week => "week",
            Granularity::Month => "month",
        },
        "rows": rows,
    }))
}

// ── PPN summary ───────────────────────────────────────────────────────────

fn vat_status(net: Decimal) -> &'static str {
    if net > Decimal::ZERO {
        "payable"
    } else if net < Decimal::ZERO {
        "overpaid"
    } else {
        "nil"
    }
}

fn to_ppn_row(row: &DocRow) -> Result<Value, ReportError> {
    let amounts = doc_amounts(row)?;
    let npwp = match row.party_tax_id_type.as_deref() {
        None | Some("tin") => row.party_tax_id.clone(),
        _ => None,
    };
    Ok(json!({
        "id": row.id,
        "documentNumber": row.document_number,
        "dateUtc": row.doc_date,
        "partyId": row.party_id,
        "partyName": row.party_name.clone().unwrap_or_default(),
        "npwp": npwp,
        "currencyCode": row.currency_code,
        "fxRateLocked": row.fx_rate_locked,
        "dpp": money(&amounts.dpp),
        "ppn": money(&amounts.tax),
    }))
}

fn add_by_month(
    map: &mut Vec<(String, Decimal)>,
    ts: i64,
    value: Decimal,
) -> Result<(), ReportError> {
    let key = bucket_key(ts, Granularity::Month);
    match map.iter().position(|(entry, _)| entry == &key) {
        Some(index) => map[index].1 = d_add(map[index].1, value)?,
        None => map.push((key, value)),
    }
    Ok(())
}

pub(super) fn ppn_summary(conn: &Connection, payload: &Value) -> Result<Value, ReportError> {
    let (from, to) = range(payload);
    let buckets = enumerate_buckets(from, to, Granularity::Month);
    let mut keluaran: Vec<(String, Decimal)> = Vec::new();
    let mut masukan: Vec<(String, Decimal)> = Vec::new();
    let invoices = load_docs(conn, DocKind::Invoice, from, to)?;
    let credit_notes = load_docs(conn, DocKind::CreditNote, from, to)?;
    let bills = load_docs(conn, DocKind::Bill, from, to)?;
    let debit_notes = load_docs(conn, DocKind::DebitNote, from, to)?;
    for row in &invoices {
        add_by_month(&mut keluaran, row.doc_date, doc_amounts(row)?.tax)?;
    }
    for row in &credit_notes {
        add_by_month(
            &mut keluaran,
            row.doc_date,
            Decimal::ZERO - doc_amounts(row)?.tax,
        )?;
    }
    for row in &bills {
        add_by_month(&mut masukan, row.doc_date, doc_amounts(row)?.tax)?;
    }
    for row in &debit_notes {
        add_by_month(
            &mut masukan,
            row.doc_date,
            Decimal::ZERO - doc_amounts(row)?.tax,
        )?;
    }

    let mut total_keluaran = Decimal::ZERO;
    let mut total_masukan = Decimal::ZERO;
    let mut months = Vec::new();
    for bucket in &buckets {
        let ok = keluaran
            .iter()
            .find(|(key, _)| key == &bucket.key)
            .map(|(_, value)| *value)
            .unwrap_or(Decimal::ZERO);
        let om = masukan
            .iter()
            .find(|(key, _)| key == &bucket.key)
            .map(|(_, value)| *value)
            .unwrap_or(Decimal::ZERO);
        total_keluaran = d_add(total_keluaran, ok)?;
        total_masukan = d_add(total_masukan, om)?;
        let net = d_sub(ok, om)?;
        months.push(json!({
            "key": bucket.key,
            "from": bucket.from,
            "to": bucket.to,
            "ppnKeluaran": money(&ok),
            "ppnMasukan": money(&om),
            "net": money(&net),
            "status": vat_status(net),
        }));
    }
    let total_net = d_sub(total_keluaran, total_masukan)?;
    let doc_rows = |docs: &[DocRow]| -> Result<Vec<Value>, ReportError> {
        let mut rows = Vec::new();
        for doc in docs {
            rows.push(to_ppn_row(doc)?);
        }
        Ok(rows)
    };
    Ok(json!({
        "baseCurrency": crate::region::base_currency(conn),
        "from": from,
        "to": to,
        "months": months,
        "totals": {
            "ppnKeluaran": money(&total_keluaran),
            "ppnMasukan": money(&total_masukan),
            "net": money(&total_net),
            "status": vat_status(total_net),
        },
        "invoices": doc_rows(&invoices)?,
        "creditNotes": doc_rows(&credit_notes)?,
        "bills": doc_rows(&bills)?,
        "debitNotes": doc_rows(&debit_notes)?,
    }))
}
