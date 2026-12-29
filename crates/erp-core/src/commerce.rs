//! Shared commerce helpers used by more than one channel module (TODO 3).
//!
//! Every function here mirrors a TypeScript helper; the TypeScript is the
//! oracle. They run inside the caller's transaction and never open their own.

use rusqlite::types::Value as SqlValue;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Value};

use crate::accounting::{self, JournalInput, LedgerError, LineInput};
use crate::error::CoreError;
use crate::jsfmt;
use crate::money;
use crate::reference;

#[allow(unused_imports)]
pub(crate) use crate::accounting_reports::{ap_agings, ar_agings};
#[allow(unused_imports)]
// bank re-exports: cash_account_id_for_code/ensure_cash_accounts from TODO 7 (commission payouts), list_cash_accounts from TODO 8 (dashboard)
pub(crate) use crate::bank::{cash_account_id_for_code, ensure_cash_accounts, list_cash_accounts};
#[allow(unused_imports)]
pub(crate) use crate::masters::{
    create_customer, create_supplier, payment_terms_days_for, require_active_customer,
    require_active_supplier,
};

/// Half-up addition rounded at decimal.js' 20 significant digits.
fn plus20(left: Decimal, right: Decimal) -> Decimal {
    jsfmt::round_significant(&left.saturating_add(right), 20)
}

fn db_failure(error: rusqlite::Error) -> LedgerError {
    LedgerError::Db(CoreError::Sqlite(error))
}

// ── Journal posting ─────────────────────────────────────────────────────

/// `accounting/service.ts#systemEntryTsUtc`: date of the earliest live system
/// entry for `(ref_type, ref_id)`.
pub(crate) fn system_entry_ts_utc(
    conn: &Connection,
    ref_type: &str,
    ref_id: &str,
) -> Result<Option<i64>, CoreError> {
    Ok(conn.query_row(
        "SELECT MIN(ts_utc) FROM journal_entries
         WHERE ref_type = ? AND ref_id = ? AND deleted_at IS NULL",
        params![ref_type, ref_id],
        |row| row.get(0),
    )?)
}

/// `accounting/service.ts#reverseSystemEntries`: the exact mirror (debit and
/// credit swapped, same line order) of every live system entry as one entry
/// tagged `void_ref_type`. `None` when the document posted nothing.
///
/// Production callers use the in-transaction variant; this wrapper stays for
/// the transaction-boundary test below, mirroring `post_base_journal`.
#[cfg(test)]
pub(crate) fn reverse_system_entries(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    ref_type: &str,
    ref_id: &str,
    void_ref_type: &str,
    memo: &str,
) -> Result<Option<String>, LedgerError> {
    let tx = conn.unchecked_transaction().map_err(db_failure)?;
    let entry =
        reverse_system_entries_in_tx(&tx, now, actor, ref_type, ref_id, void_ref_type, memo)?;
    tx.commit().map_err(db_failure)?;
    Ok(entry)
}

/// `reverse_system_entries` on the caller's transaction.
pub(crate) fn reverse_system_entries_in_tx(
    tx: &Transaction,
    now: i64,
    actor: Option<&str>,
    ref_type: &str,
    ref_id: &str,
    void_ref_type: &str,
    memo: &str,
) -> Result<Option<String>, LedgerError> {
    let mut statement = tx
        .prepare(
            "SELECT l.account_id, l.debit, l.credit, l.currency_code, l.fx_rate_locked,
                    l.original_currency_code, l.original_amount
             FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
             WHERE e.ref_type = ? AND e.ref_id = ? AND e.deleted_at IS NULL
             ORDER BY e.created_at ASC, l.rowid ASC",
        )
        .map_err(db_failure)?;
    let rows = statement
        .query_map(params![ref_type, ref_id], |row| {
            Ok(LineInput {
                account_id: row.get(0)?,
                debit: row.get(2)?,
                credit: row.get(1)?,
                currency_code: row.get(3)?,
                fx_rate_locked: row.get(4)?,
                original_currency_code: row.get(5)?,
                original_amount: row.get(6)?,
            })
        })
        .map_err(db_failure)?;
    let lines = rows.collect::<Result<Vec<_>, _>>().map_err(db_failure)?;
    if lines.is_empty() {
        return Ok(None);
    }
    let ts_utc = system_entry_ts_utc(tx, ref_type, ref_id)
        .map_err(LedgerError::Db)?
        .unwrap_or(now);
    let input = JournalInput {
        ts_utc,
        memo: memo.to_string(),
        ref_type: Some(void_ref_type.to_string()),
        ref_id: Some(ref_id.to_string()),
        posted_by: None,
        lines,
    };
    accounting::insert_journal_entry_in_tx(tx, now, actor, &input).map(Some)
}

/// One base-currency GL line (`sales/gl.ts#BaseGlLine`).
#[derive(Debug, Clone)]
pub struct BaseGlLine {
    /// Account id (from `require_system_account` / `resolve_cash_account_id`).
    pub account_id: String,
    pub side: GlSide,
    /// Base-currency (IDR) amount; zero / negative lines are dropped.
    pub base: Decimal,
    /// Document-currency amount (null when not meaningful, e.g. COGS).
    pub original: Option<Decimal>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GlSide {
    Debit,
    Credit,
}

/// `sales/gl.ts#postBaseJournal` input.
#[derive(Debug, Clone)]
pub struct BaseJournalInput {
    pub ref_type: String,
    pub ref_id: String,
    pub ts_utc: i64,
    pub memo: String,
    pub posted_by: Option<String>,
    pub currency_code: String,
    pub fx_rate_locked: String,
    pub lines: Vec<BaseGlLine>,
}

/// `sales/gl.ts#postBaseJournal`: balanced base-currency lines posted as one
/// journal entry. IDR lines lock rate `1`; foreign lines keep the given rate.
#[cfg(test)]
pub(crate) fn post_base_journal(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    input: &BaseJournalInput,
) -> Result<Option<String>, LedgerError> {
    let tx = conn.unchecked_transaction().map_err(db_failure)?;
    let entry = post_base_journal_in_tx(&tx, now, actor, input)?;
    tx.commit().map_err(db_failure)?;
    Ok(entry)
}

/// `post_base_journal` on the caller's transaction.
pub(crate) fn post_base_journal_in_tx(
    tx: &Transaction,
    now: i64,
    actor: Option<&str>,
    input: &BaseJournalInput,
) -> Result<Option<String>, LedgerError> {
    let base = crate::region::base_currency(tx);
    let foreign = input.currency_code != base;
    let lines = input
        .lines
        .iter()
        .filter(|line| line.base > Decimal::ZERO)
        .map(|line| LineInput {
            account_id: line.account_id.clone(),
            debit: if line.side == GlSide::Debit {
                money::money(&line.base)
            } else {
                "0".to_string()
            },
            credit: if line.side == GlSide::Credit {
                money::money(&line.base)
            } else {
                "0".to_string()
            },
            currency_code: base.clone(),
            fx_rate_locked: if foreign {
                input.fx_rate_locked.clone()
            } else {
                "1".to_string()
            },
            original_currency_code: if foreign {
                Some(input.currency_code.clone())
            } else {
                None
            },
            original_amount: if foreign {
                line.original.map(|value| money::money(&value))
            } else {
                None
            },
        })
        .collect();
    let journal = JournalInput {
        ts_utc: input.ts_utc,
        memo: input.memo.clone(),
        ref_type: Some(input.ref_type.clone()),
        ref_id: Some(input.ref_id.clone()),
        posted_by: input.posted_by.clone(),
        lines,
    };
    accounting::insert_journal_entry_in_tx(tx, now, actor, &journal).map(Some)
}

// ── Cash accounts ───────────────────────────────────────────────────────

/// `sales/gl.ts#resolveCashAccountId`: the explicit cash-account code when
/// given (any active cash / bank account), else derived from the method
/// (`cash` / `tunai` / `kas` / blank → 1100, anything else → 1110).
pub(crate) fn resolve_cash_account_id(
    conn: &Connection,
    now: i64,
    code: Option<&str>,
    method: Option<&str>,
) -> Result<String, CoreError> {
    if let Some(code) = code.filter(|code| !code.is_empty()) {
        return match crate::bank::cash_account_id_for_code(conn, now, code)? {
            Some(id) => Ok(id),
            None => Err(CoreError::Invalid(format!("invalid_cash_account: {code}"))),
        };
    }
    let is_cash = match method {
        None => true,
        Some(method) => {
            let method = method.to_lowercase();
            method.is_empty() || method == "cash" || method == "tunai" || method == "kas"
        }
    };
    let code = if is_cash { "1100" } else { "1110" };
    accounting::require_system_account(conn, now, code)
        .map_err(|error| CoreError::Invalid(error.to_string()))
}

// ── Warehouses ──────────────────────────────────────────────────────────

/// `sales/gl.ts#defaultWarehouseId`: the row flagged `is_default = 1`, falling
/// back to the lazily created MAIN warehouse.
pub(crate) fn default_warehouse_id(conn: &Connection, _now: i64) -> Result<String, CoreError> {
    conn.execute(
        "UPDATE warehouses SET is_default = 1
         WHERE code = 'MAIN'
           AND NOT EXISTS (SELECT 1 FROM warehouses WHERE is_default = 1)",
        [],
    )?;
    if let Some(id) = conn
        .query_row(
            "SELECT id FROM warehouses WHERE is_default = 1 ORDER BY code ASC LIMIT 1",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(id);
    }
    if let Some(id) = conn
        .query_row("SELECT id FROM warehouses WHERE code = 'MAIN'", [], |row| {
            row.get::<_, String>(0)
        })
        .optional()?
    {
        return Ok(id);
    }
    conn.execute(
        "INSERT OR IGNORE INTO warehouses (id, code, name, is_default) VALUES (?, 'MAIN', 'Main Warehouse', 1)",
        params![nanoid::nanoid!()],
    )?;
    conn.query_row("SELECT id FROM warehouses WHERE code = 'MAIN'", [], |row| {
        row.get(0)
    })
    .optional()?
    .ok_or_else(|| CoreError::Invalid("warehouse_not_found: MAIN".to_string()))
}

// ── List filters ────────────────────────────────────────────────────────

/// `sales/gl.ts#DocListFilter`.
#[derive(Debug, Clone, Default)]
pub struct DocListFilter {
    pub status: Vec<String>,
    pub party_id: Option<String>,
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub overdue_only: bool,
    pub search: Option<String>,
}

/// `sales/gl.ts#buildDocFilter` options: the party column on alias `d` and
/// whether the document table has a due date.
#[derive(Debug, Clone, Copy)]
pub struct DocFilterOpts<'a> {
    pub party_column: &'a str,
    pub has_due: bool,
    pub now: i64,
}

/// Escape `%`, `_` and the escape char itself for `LIKE ? ESCAPE '\'`.
/// `%term%` pattern for a contains-match (use with `ESCAPE '\'`).
fn contains_pattern(value: &str) -> String {
    format!("%{}%", crate::search::escape_like(jsfmt::js_trim(value)))
}

/// `sales/gl.ts#buildDocFilter`: WHERE fragments (each already parenthesised as
/// the caller joins them with `AND`) and their positional parameters.
pub(crate) fn build_doc_filter(
    filter: &DocListFilter,
    opts: &DocFilterOpts<'_>,
) -> (Vec<String>, Vec<SqlValue>) {
    let mut where_clauses = Vec::new();
    let mut params: Vec<SqlValue> = Vec::new();
    if !filter.status.is_empty() {
        let placeholders = vec!["?"; filter.status.len()].join(", ");
        where_clauses.push(format!("d.status IN ({placeholders})"));
        for status in &filter.status {
            params.push(SqlValue::Text(status.clone()));
        }
    }
    if let Some(party_id) = &filter.party_id {
        where_clauses.push(format!("d.{} = ?", opts.party_column));
        params.push(SqlValue::Text(party_id.clone()));
    }
    if let Some(from) = filter.from {
        where_clauses.push("coalesce(d.issued_at_utc, d.created_at) >= ?".to_string());
        params.push(SqlValue::Integer(from));
    }
    if let Some(to) = filter.to {
        where_clauses.push("coalesce(d.issued_at_utc, d.created_at) <= ?".to_string());
        params.push(SqlValue::Integer(to));
    }
    if filter.overdue_only && opts.has_due {
        where_clauses.push(
            "d.status = 'posted' AND d.due_at_utc IS NOT NULL AND d.due_at_utc < ?".to_string(),
        );
        // Due today is not late yet.
        params.push(SqlValue::Integer(crate::localtime::day_start(opts.now)));
    }
    if let Some(search) = filter.search.as_deref() {
        let search = jsfmt::js_trim(search);
        if !search.is_empty() {
            let pattern = contains_pattern(search);
            where_clauses.push(
                "(d.document_number LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\' OR p.code LIKE ? ESCAPE '\\')"
                    .to_string(),
            );
            params.push(SqlValue::Text(pattern.clone()));
            params.push(SqlValue::Text(pattern.clone()));
            params.push(SqlValue::Text(pattern));
        }
    }
    (where_clauses, params)
}

// ── Tax ─────────────────────────────────────────────────────────────────

/// One taxable line input (`accounting/tax.ts#TaxableLineInput`).
#[derive(Debug, Clone)]
pub struct TaxableLine {
    pub qty: String,
    pub unit_price: String,
    pub tax_rate: Option<String>,
    pub tax_key: Option<String>,
}

/// `accounting/tax.ts#TaxOptions`: per-document rounding options
/// (design D5). The default equals today's behaviour.
#[derive(Clone, Debug)]
pub struct TaxOptions {
    pub prices_include_tax: bool,
    pub rounding: TaxRounding,
    pub base_currency: String,
}

/// The company's tax rounding setting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaxRounding {
    Down,
    HalfUp,
}

impl Default for TaxOptions {
    fn default() -> Self {
        Self {
            prices_include_tax: false,
            rounding: TaxRounding::Down,
            base_currency: "IDR".to_string(),
        }
    }
}

impl TaxRounding {
    pub fn from_setting(value: &str) -> TaxRounding {
        if value == "half_up" {
            TaxRounding::HalfUp
        } else {
            TaxRounding::Down
        }
    }
}

/// The company's tax options: the `tax.rounding` setting plus the
/// region's base currency. The document's inclusive flag is the caller's.
pub(crate) fn tax_options(base_currency: &str, rounding: &str) -> TaxOptions {
    TaxOptions {
        prices_include_tax: false,
        rounding: TaxRounding::from_setting(rounding),
        base_currency: base_currency.to_string(),
    }
}

/// One computed taxable line.
#[derive(Debug, Clone)]
pub struct ComputedLine {
    pub qty: Decimal,
    pub unit_price: Decimal,
    pub tax_rate: Decimal,
    pub tax_key: Option<String>,
    pub subtotal: Decimal,
    pub tax: Decimal,
    pub total: Decimal,
}

/// `accounting/tax.ts#ComputedTotals`.
#[derive(Debug, Clone, Default)]
pub struct DocumentTotals {
    pub lines: Vec<ComputedLine>,
    pub subtotal: Decimal,
    pub tax_amount: Decimal,
    pub total: Decimal,
}

fn parse_non_negative(value: &str, field: &str) -> Result<Decimal, CoreError> {
    let decimal = jsfmt::parse_decimal(value)
        .map_err(|_| CoreError::Invalid(format!("invalid_{field}: {value}")))?;
    // decimal.js `isNegative()`: a leading minus counts, `-0` included.
    if value.trim_start().starts_with('-') {
        return Err(CoreError::Invalid(format!("invalid_{field}: {value}")));
    }
    Ok(decimal)
}

/// `accounting/tax.ts#roundTax`: `down` applies only to the base
/// currency; every other document rounds half-up. The decimals come from
/// the currency catalogue (IDR 0, a code missing from it 2). Omitted
/// options equal today's behaviour (down, IDR base).
pub(crate) fn round_tax_with(amount: &Decimal, currency: &str, options: &TaxOptions) -> Decimal {
    let dp = reference::currency_decimals(currency);
    if options.rounding == TaxRounding::Down && currency == options.base_currency {
        amount.round_dp_with_strategy(dp, RoundingStrategy::ToZero)
    } else {
        amount.round_dp_with_strategy(dp, RoundingStrategy::MidpointAwayFromZero)
    }
}

fn mul20(left: Decimal, right: Decimal) -> Decimal {
    jsfmt::round_significant(&left.saturating_mul(right), 20)
}

pub(crate) fn compute_document_totals_with(
    currency: &str,
    input: &[TaxableLine],
    options: &TaxOptions,
) -> Result<DocumentTotals, CoreError> {
    let mut lines = Vec::with_capacity(input.len());
    for line in input {
        let qty = parse_non_negative(&line.qty, "qty")?;
        if qty.is_zero() {
            return Err(CoreError::Invalid(format!("invalid_qty: {}", line.qty)));
        }
        let unit_price = parse_non_negative(&line.unit_price, "unit_price")?;
        let rate_text = line.tax_rate.as_deref().unwrap_or("0");
        let tax_rate = parse_non_negative(rate_text, "tax_rate")?;
        if tax_rate > Decimal::from(100) {
            return Err(CoreError::Invalid(format!("invalid_tax_rate: {rate_text}")));
        }
        let subtotal = mul20(qty, unit_price);
        lines.push(ComputedLine {
            qty,
            unit_price,
            tax_rate,
            tax_key: line.tax_key.clone(),
            subtotal,
            tax: Decimal::ZERO,
            total: subtotal,
        });
    }

    let mut groups: Vec<(String, Decimal, Vec<usize>)> = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        let key = match &line.tax_key {
            Some(tax_key) => format!(
                "{}\u{0000}{}",
                tax_key,
                jsfmt::decimal_to_string(&line.tax_rate)
            ),
            None => jsfmt::decimal_to_string(&line.tax_rate),
        };
        match groups.iter_mut().find(|(existing, _, _)| *existing == key) {
            Some((_, _, indexes)) => indexes.push(index),
            None => groups.push((key, line.tax_rate, vec![index])),
        }
    }

    let mut tax_amount = Decimal::ZERO;
    for (_, rate, indexes) in &groups {
        if rate.is_zero() {
            continue;
        }
        let mut base = Decimal::ZERO;
        for index in indexes {
            base = plus20(base, lines[*index].subtotal);
        }
        // Exclusive: tax on the summed DPP; inclusive: tax backed out of
        // the summed gross (G × r / (100 + r)).
        let factor = if options.prices_include_tax {
            let denominator = rate.saturating_add(Decimal::from(100));
            rate.checked_div(denominator)
                .ok_or_else(|| CoreError::Invalid("[DecimalError] overflow".to_string()))?
        } else {
            rate.checked_div(Decimal::from(100))
                .ok_or_else(|| CoreError::Invalid("[DecimalError] overflow".to_string()))?
        };
        let group_tax = round_tax_with(&mul20(base, factor), currency, options);
        let mut allocated = Decimal::ZERO;
        for (position, index) in indexes.iter().enumerate() {
            let share = if position == indexes.len() - 1 {
                group_tax.saturating_sub(allocated)
            } else {
                round_tax_with(&mul20(lines[*index].subtotal, factor), currency, options)
            };
            allocated = plus20(allocated, share);
            let line = &mut lines[*index];
            line.tax = share;
            if options.prices_include_tax {
                line.subtotal = line.subtotal.saturating_sub(share);
                line.total = plus20(line.subtotal, share);
            } else {
                line.total = plus20(line.subtotal, share);
            }
        }
        tax_amount = plus20(tax_amount, group_tax);
    }

    let mut subtotal = Decimal::ZERO;
    for line in &lines {
        subtotal = plus20(subtotal, line.subtotal);
    }
    Ok(DocumentTotals {
        lines,
        subtotal,
        tax_amount,
        total: plus20(subtotal, tax_amount),
    })
}

/// A line's unit price without the tax inside it: what goods are worth in
/// stock and what a service costs. An exclusive price is returned as is.
pub(crate) fn net_unit_price(line: &ComputedLine, prices_include_tax: bool) -> Decimal {
    if !prices_include_tax {
        return line.unit_price;
    }
    line.subtotal
        .checked_div(line.qty)
        .unwrap_or(line.unit_price)
}

/// The order line's tax code, for a bill or invoice made from its receipt or
/// delivery. The agreed rate always wins: a code that was switched off or
/// changed its rate since is left out instead of refusing the document.
pub(crate) fn carried_tax_code(
    conn: &Connection,
    code_id: Option<&str>,
    rate: &str,
    side: &str,
) -> Option<String> {
    let resolved = crate::taxes::resolve_line_tax_code(conn, code_id, Some(rate), side).ok()?;
    let same = jsfmt::parse_decimal(&resolved.tax_rate).ok()? == jsfmt::parse_decimal(rate).ok()?;
    resolved.tax_code_id.filter(|_| same)
}

// ── FX ──────────────────────────────────────────────────────────────────

/// `fx/rates.ts#resolveLockedRate`: the newest rate on or before `at`, inverse
/// rows included, as a decimal. `fx::rate_to_base` holds the lookup itself.
pub(crate) fn find_rate_to_base(
    conn: &Connection,
    currency: &str,
    at: i64,
) -> Result<Option<Decimal>, CoreError> {
    if currency == crate::region::base_currency(conn) {
        return Ok(Some(Decimal::ONE));
    }
    match crate::fx::rate_to_base(conn, currency, at) {
        Ok(Some((rate, _, _))) => Ok(Some(jsfmt::parse_decimal(&rate)?)),
        Ok(None) => Ok(None),
        Err(message) => Err(CoreError::Invalid(message)),
    }
}

// ── Party statements ────────────────────────────────────────────────────

struct StatementEvent {
    date: i64,
    order: i32,
    ref_type: String,
    ref_id: String,
    document_number: Option<String>,
    reference: Option<String>,
    currency_code: String,
    amount: Decimal,
    amount_base: Decimal,
    sign: i32,
}

/// `sales/statement.ts#buildStatement` / `purchasing/statement.ts`: fold the
/// party's ledger events into opening, closing and per-row balances.
///
/// Events are sourced exactly like the TypeScript — from the document
/// tables (`customerEvents` / `supplierEvents`), not the GL — so the
/// `reference` is the payment's own `reference` / the note's `reason` and
/// void rows are dated by `voided_at_utc`.
pub(crate) fn build_statement(
    conn: &Connection,
    kind: &str,
    party_id: &str,
    from: Option<i64>,
    to: Option<i64>,
) -> Result<Value, CoreError> {
    let debit_side = if kind == "customer" { 1 } else { -1 };
    let party_table = match kind {
        "customer" => "customers",
        "supplier" => "suppliers",
        other => {
            return Err(CoreError::Invalid(format!(
                "invalid_statement_kind: {other}"
            )))
        }
    };

    let party: Option<(String, String)> = conn
        .query_row(
            &format!("SELECT code, name FROM {party_table} WHERE id = ?"),
            params![party_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((party_code, party_name)) = party else {
        let noun = if kind == "customer" {
            "customer"
        } else {
            "supplier"
        };
        return Err(CoreError::Invalid(format!("{noun}_not_found: {party_id}")));
    };

    // The TypeScript sources events from the document tables, not the GL:
    // `sales/statement.ts#customerEvents` / `purchasing/statement.ts#
    // supplierEvents`. Every refType keeps its own order and sign, void
    // events are dated by `voided_at_utc` and the reference is the payment's
    // own `reference` / the note's `reason`.
    let mut events: Vec<StatementEvent> = Vec::new();

    // Documents (invoices / vendor bills): order 0, sign +1, the document
    // date `issued_at_utc ?? posted_at_utc`; a void adds order 3 sign -1 at
    // `voided_at_utc`. An invoice's base amount is `total × fx_rate_locked`
    // (`toBase`); a bill's is its booked AP base
    // (`purchasing/service.ts#billApBase`: stock movements at received cost
    // plus PPN in base, `total × rate` fallback).
    let (document_sql, document_is_bill) = if kind == "customer" {
        (
            "SELECT id, document_number, currency_code, fx_rate_locked, total, tax_amount, status,
                    issued_at_utc, posted_at_utc, voided_at_utc
             FROM sales_invoices
             WHERE customer_id = ? AND deleted_at IS NULL AND posted_at_utc IS NOT NULL
               AND status IN ('posted', 'paid', 'void')",
            false,
        )
    } else {
        (
            "SELECT id, document_number, currency_code, fx_rate_locked, total, tax_amount, status,
                    issued_at_utc, posted_at_utc, voided_at_utc
             FROM vendor_bills
             WHERE supplier_id = ? AND deleted_at IS NULL AND posted_at_utc IS NOT NULL
               AND status IN ('posted', 'paid', 'void')",
            true,
        )
    };
    {
        let mut statement = conn.prepare(document_sql)?;
        let rows = statement.query_map(params![party_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, Option<i64>>(7)?,
                row.get::<_, i64>(8)?,
                row.get::<_, Option<i64>>(9)?,
            ))
        })?;
        for row in rows {
            let (
                ref_id,
                document_number,
                currency_code,
                fx_rate_locked,
                total,
                tax_amount,
                status,
                issued_at_utc,
                posted_at_utc,
                voided_at_utc,
            ) = row?;
            let amount = jsfmt::parse_decimal(&total)?;
            let amount_base = if document_is_bill {
                crate::party_summary::bill_ap_base(
                    conn,
                    &ref_id,
                    &total,
                    &tax_amount,
                    &fx_rate_locked,
                )?
            } else {
                money::to_base(&amount, &jsfmt::parse_decimal(&fx_rate_locked)?)?
            };
            let date = issued_at_utc.unwrap_or(posted_at_utc);
            events.push(StatementEvent {
                date,
                order: 0,
                ref_type: "invoice".to_string(),
                ref_id: ref_id.clone(),
                document_number: document_number.clone(),
                reference: None,
                currency_code: currency_code.clone(),
                amount,
                amount_base,
                sign: 1,
            });
            if status == "void" && voided_at_utc.is_some() {
                events.push(StatementEvent {
                    date: voided_at_utc.unwrap_or(date),
                    order: 3,
                    ref_type: "invoice_void".to_string(),
                    ref_id,
                    document_number,
                    reference: None,
                    currency_code,
                    amount,
                    amount_base,
                    sign: -1,
                });
            }
        }
    }

    // Payments: order 1, sign -1 at `paid_at_utc` with the payment's own
    // `reference`; a void adds order 4 sign +1 at `voided_at_utc`. The base
    // amount is the booked `amount_base`, or `amount × fx_rate_locked` of the
    // applied document when it is null.
    let payment_sql = if kind == "customer" {
        "SELECT p.id, p.currency_code, p.amount, p.amount_base, p.paid_at_utc,
                p.reference, p.voided_at_utc, i.fx_rate_locked, i.document_number
         FROM payments_received p JOIN sales_invoices i ON i.id = p.applied_to_invoice_id
         WHERE p.customer_id = ?"
    } else {
        "SELECT p.id, p.currency_code, p.amount, p.amount_base, p.paid_at_utc,
                p.reference, p.voided_at_utc, b.fx_rate_locked, b.document_number
         FROM payments_made p JOIN vendor_bills b ON b.id = p.applied_to_bill_id
         WHERE p.supplier_id = ?"
    };
    {
        let mut statement = conn.prepare(payment_sql)?;
        let rows = statement.query_map(params![party_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<i64>>(6)?,
                row.get::<_, String>(7)?,
                row.get::<_, Option<String>>(8)?,
            ))
        })?;
        for row in rows {
            let (
                ref_id,
                currency_code,
                amount,
                amount_base,
                paid_at_utc,
                reference,
                voided_at_utc,
                fx_rate_locked,
                document_number,
            ) = row?;
            let amount = jsfmt::parse_decimal(&amount)?;
            let amount_base = match amount_base.as_deref() {
                Some(text) => jsfmt::parse_decimal(text)?,
                None => money::to_base(&amount, &jsfmt::parse_decimal(&fx_rate_locked)?)?,
            };
            events.push(StatementEvent {
                date: paid_at_utc,
                order: 1,
                ref_type: "payment".to_string(),
                ref_id: ref_id.clone(),
                document_number: document_number.clone(),
                reference: reference.clone(),
                currency_code: currency_code.clone(),
                amount,
                amount_base,
                sign: -1,
            });
            if voided_at_utc.is_some() {
                events.push(StatementEvent {
                    date: voided_at_utc.unwrap_or(paid_at_utc),
                    order: 4,
                    ref_type: "payment_void".to_string(),
                    ref_id,
                    document_number,
                    reference,
                    currency_code,
                    amount,
                    amount_base,
                    sign: 1,
                });
            }
        }
    }

    // Credit / debit notes: order 2, sign -1 at the document date with the
    // note's `reason` as reference; a void adds order 5 sign +1 at
    // `voided_at_utc`. The base amount is the booked `total_base`, or
    // `total × fx_rate_locked` when it is null. The `refType` values reuse
    // the sales names: `credit_note` is a customer credit note or a
    // purchase debit note (retur pembelian).
    let note_sql = if kind == "customer" {
        "SELECT id, document_number, currency_code, fx_rate_locked, total, total_base, status,
                reason, issued_at_utc, posted_at_utc, voided_at_utc
         FROM sales_credit_notes
         WHERE customer_id = ? AND deleted_at IS NULL AND posted_at_utc IS NOT NULL
           AND status IN ('posted', 'void')"
    } else {
        "SELECT id, document_number, currency_code, fx_rate_locked, total, total_base, status,
                reason, issued_at_utc, posted_at_utc, voided_at_utc
         FROM purchase_debit_notes
         WHERE supplier_id = ? AND deleted_at IS NULL AND posted_at_utc IS NOT NULL
           AND status IN ('posted', 'void')"
    };
    {
        let mut statement = conn.prepare(note_sql)?;
        let rows = statement.query_map(params![party_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, Option<String>>(7)?,
                row.get::<_, Option<i64>>(8)?,
                row.get::<_, i64>(9)?,
                row.get::<_, Option<i64>>(10)?,
            ))
        })?;
        for row in rows {
            let (
                ref_id,
                document_number,
                currency_code,
                fx_rate_locked,
                total,
                total_base,
                status,
                reason,
                issued_at_utc,
                posted_at_utc,
                voided_at_utc,
            ) = row?;
            let amount = jsfmt::parse_decimal(&total)?;
            let amount_base = match total_base.as_deref() {
                Some(text) => jsfmt::parse_decimal(text)?,
                None => money::to_base(&amount, &jsfmt::parse_decimal(&fx_rate_locked)?)?,
            };
            let date = issued_at_utc.unwrap_or(posted_at_utc);
            events.push(StatementEvent {
                date,
                order: 2,
                ref_type: "credit_note".to_string(),
                ref_id: ref_id.clone(),
                document_number: document_number.clone(),
                reference: reason.clone(),
                currency_code: currency_code.clone(),
                amount,
                amount_base,
                sign: -1,
            });
            if status == "void" && voided_at_utc.is_some() {
                events.push(StatementEvent {
                    date: voided_at_utc.unwrap_or(date),
                    order: 5,
                    ref_type: "credit_note_void".to_string(),
                    ref_id,
                    document_number,
                    reference: reason,
                    currency_code,
                    amount,
                    amount_base,
                    sign: 1,
                });
            }
        }
    }

    events.sort_by(|a, b| {
        a.date
            .cmp(&b.date)
            .then_with(|| a.order.cmp(&b.order))
            .then_with(|| jsfmt::locale_compare_ids(&a.ref_id, &b.ref_id))
    });

    let mut open_base = Decimal::ZERO;
    let mut open_cur: Vec<(String, Decimal)> = Vec::new();
    let mut rows: Vec<Value> = Vec::new();
    let mut run_base = Decimal::ZERO;
    let mut run_cur: Vec<(String, Decimal)> = Vec::new();
    let zero = money::money(&Decimal::ZERO);
    for event in &events {
        let delta_base = event
            .amount_base
            .checked_mul(Decimal::from(event.sign))
            .ok_or_else(|| CoreError::Invalid("[DecimalError] overflow".to_string()))?;
        let delta = event
            .amount
            .checked_mul(Decimal::from(event.sign))
            .ok_or_else(|| CoreError::Invalid("[DecimalError] overflow".to_string()))?;
        if let Some(from) = from {
            if event.date < from {
                open_base = plus20(open_base, delta_base);
                add_currency(&mut open_cur, &event.currency_code, delta);
                continue;
            }
        }
        if let Some(to) = to {
            if event.date > to {
                continue;
            }
        }
        if rows.is_empty() {
            run_base = open_base;
            run_cur = open_cur.clone();
        }
        run_base = plus20(run_base, delta_base);
        add_currency(&mut run_cur, &event.currency_code, delta);
        let is_debit = event.sign == debit_side;
        rows.push(json!({
            "date": event.date,
            "documentNumber": event.document_number,
            "refType": event.ref_type,
            "refId": event.ref_id,
            "reference": event.reference,
            "currencyCode": event.currency_code,
            "debit": if is_debit { money::money(&event.amount) } else { zero.clone() },
            "credit": if is_debit { zero.clone() } else { money::money(&event.amount) },
            "debitBase": if is_debit { money::money(&event.amount_base) } else { zero.clone() },
            "creditBase": if is_debit { zero.clone() } else { money::money(&event.amount_base) },
            "balanceBase": money::money(&run_base),
            "balance": money::money(&currency_balance(&run_cur, &event.currency_code)),
        }));
    }
    if rows.is_empty() {
        run_base = open_base;
        run_cur = open_cur.clone();
    }

    Ok(json!({
        "partyId": party_id,
        "partyCode": party_code,
        "partyName": party_name,
        "from": from,
        "to": to,
        "baseCurrency": crate::region::base_currency(conn),
        "openingBalanceBase": money::money(&open_base),
        "closingBalanceBase": money::money(&run_base),
        "openingBalances": currency_list(&mut open_cur),
        "closingBalances": currency_list(&mut run_cur),
        "rows": rows,
    }))
}

fn add_currency(list: &mut Vec<(String, Decimal)>, currency: &str, delta: Decimal) {
    match list.iter_mut().find(|(code, _)| code == currency) {
        Some((_, amount)) => *amount = plus20(*amount, delta),
        None => list.push((currency.to_string(), delta)),
    }
}

fn currency_balance(list: &[(String, Decimal)], currency: &str) -> Decimal {
    list.iter()
        .find(|(code, _)| code == currency)
        .map(|(_, amount)| *amount)
        .unwrap_or(Decimal::ZERO)
}

fn currency_list(list: &mut [(String, Decimal)]) -> Value {
    list.sort_by(|(a, _), (b, _)| jsfmt::locale_compare_ids(a, b));
    Value::Array(
        list.iter()
            .map(|(currency, amount)| {
                json!({ "currencyCode": currency, "amount": money::money(amount) })
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn conn() -> Connection {
        let conn = Connection::open_in_memory().expect("open memory db");
        conn.execute_batch(
            "CREATE TABLE chart_of_accounts (
                id TEXT PRIMARY KEY,
                code TEXT NOT NULL UNIQUE,
                name TEXT NOT NULL,
                type TEXT NOT NULL,
                parent_id TEXT,
                is_active INTEGER NOT NULL DEFAULT 1,
                created_by_user_id TEXT,
                created_at INTEGER,
                updated_at INTEGER
            );
            CREATE TABLE cash_accounts (
                account_id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                bank_name TEXT,
                account_number TEXT,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE currencies (code TEXT PRIMARY KEY);
            CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
            CREATE TABLE audit_log (
                id TEXT PRIMARY KEY,
                actor_user_id TEXT,
                entity TEXT,
                entity_id TEXT,
                action TEXT,
                before_json TEXT,
                after_json TEXT,
                ts_utc INTEGER,
                prev_hash TEXT,
                row_hash TEXT
            );
            CREATE TABLE journal_entries (
                id TEXT PRIMARY KEY,
                ts_utc INTEGER NOT NULL,
                memo TEXT NOT NULL,
                ref_type TEXT,
                ref_id TEXT,
                posted_by_user_id TEXT,
                deleted_at INTEGER,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE journal_entry_lines (
                id TEXT PRIMARY KEY,
                journal_entry_id TEXT NOT NULL,
                account_id TEXT NOT NULL,
                debit TEXT NOT NULL,
                credit TEXT NOT NULL,
                currency_code TEXT NOT NULL,
                fx_rate_locked TEXT NOT NULL,
                original_currency_code TEXT,
                original_amount TEXT,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE fx_rates (
                base_currency TEXT NOT NULL,
                quote_currency TEXT NOT NULL,
                rate TEXT NOT NULL,
                as_of_utc INTEGER NOT NULL,
                source TEXT
            );
            CREATE TABLE customers (
                id TEXT PRIMARY KEY,
                code TEXT,
                name TEXT,
                default_currency TEXT,
                payment_terms_days INTEGER,
                deleted_at INTEGER
            );
            CREATE TABLE suppliers (
                id TEXT PRIMARY KEY,
                code TEXT,
                name TEXT,
                default_currency TEXT,
                payment_terms_days INTEGER,
                deleted_at INTEGER
            );
            CREATE TABLE vendor_bills (
                id TEXT PRIMARY KEY,
                supplier_id TEXT,
                document_number TEXT,
                currency_code TEXT NOT NULL DEFAULT 'IDR',
                fx_rate_locked TEXT NOT NULL DEFAULT '1',
                total TEXT NOT NULL DEFAULT '0',
                tax_amount TEXT NOT NULL DEFAULT '0',
                status TEXT NOT NULL DEFAULT 'draft',
                issued_at_utc INTEGER,
                posted_at_utc INTEGER,
                voided_at_utc INTEGER,
                deleted_at INTEGER
            );
            CREATE TABLE payments_made (
                id TEXT PRIMARY KEY,
                supplier_id TEXT,
                applied_to_bill_id TEXT,
                currency_code TEXT NOT NULL DEFAULT 'IDR',
                amount TEXT NOT NULL DEFAULT '0',
                amount_base TEXT,
                paid_at_utc INTEGER NOT NULL DEFAULT 0,
                reference TEXT,
                voided_at_utc INTEGER
            );
            CREATE TABLE purchase_debit_notes (
                id TEXT PRIMARY KEY,
                supplier_id TEXT,
                document_number TEXT,
                currency_code TEXT NOT NULL DEFAULT 'IDR',
                fx_rate_locked TEXT NOT NULL DEFAULT '1',
                total TEXT NOT NULL DEFAULT '0',
                total_base TEXT,
                status TEXT NOT NULL DEFAULT 'draft',
                reason TEXT,
                issued_at_utc INTEGER,
                posted_at_utc INTEGER,
                voided_at_utc INTEGER,
                deleted_at INTEGER
            );
            CREATE TABLE sales_invoices (
                id TEXT PRIMARY KEY,
                customer_id TEXT,
                document_number TEXT,
                currency_code TEXT NOT NULL DEFAULT 'IDR',
                fx_rate_locked TEXT NOT NULL DEFAULT '1',
                total TEXT NOT NULL DEFAULT '0',
                tax_amount TEXT NOT NULL DEFAULT '0',
                status TEXT NOT NULL DEFAULT 'draft',
                issued_at_utc INTEGER,
                posted_at_utc INTEGER,
                voided_at_utc INTEGER,
                deleted_at INTEGER
            );
            CREATE TABLE payments_received (
                id TEXT PRIMARY KEY,
                customer_id TEXT,
                applied_to_invoice_id TEXT,
                currency_code TEXT NOT NULL DEFAULT 'IDR',
                amount TEXT NOT NULL DEFAULT '0',
                amount_base TEXT,
                paid_at_utc INTEGER NOT NULL DEFAULT 0,
                reference TEXT,
                voided_at_utc INTEGER
            );
            CREATE TABLE sales_credit_notes (
                id TEXT PRIMARY KEY,
                customer_id TEXT,
                document_number TEXT,
                currency_code TEXT NOT NULL DEFAULT 'IDR',
                fx_rate_locked TEXT NOT NULL DEFAULT '1',
                total TEXT NOT NULL DEFAULT '0',
                total_base TEXT,
                status TEXT NOT NULL DEFAULT 'draft',
                reason TEXT,
                issued_at_utc INTEGER,
                posted_at_utc INTEGER,
                voided_at_utc INTEGER,
                deleted_at INTEGER
            );
            CREATE TABLE stock_movements (
                id TEXT PRIMARY KEY,
                ref_type TEXT,
                ref_id TEXT,
                qty_in TEXT,
                unit_cost TEXT
            );
            CREATE TABLE warehouses (id TEXT PRIMARY KEY, code TEXT, name TEXT, is_default INTEGER);",
        )
        .expect("schema");
        conn
    }

    #[test]
    fn resolve_cash_account_rejects_non_cash_code() {
        let conn = conn();
        let error = resolve_cash_account_id(&conn, 0, Some("2100"), None)
            .expect_err("2100 is not a cash account");
        assert_eq!(error.to_string(), "invalid_cash_account: 2100");
    }

    #[test]
    fn resolve_cash_account_falls_back_to_method() {
        let conn = conn();
        let cash = resolve_cash_account_id(&conn, 0, None, Some("Tunai")).expect("cash");
        let bank = resolve_cash_account_id(&conn, 0, None, Some("transfer")).expect("bank");
        assert_ne!(cash, bank);
    }

    #[test]
    fn commerce_reexports_every_consumer_name() {
        let _ = ap_agings;
        let _ = ar_agings;
        let _ = cash_account_id_for_code;
        let _ = ensure_cash_accounts;
        let _ = list_cash_accounts;
        let _ = create_customer;
        let _ = create_supplier;
        let _ = payment_terms_days_for;
        let _ = require_active_customer;
        let _ = require_active_supplier;
    }

    #[test]
    fn masters_guards_and_payment_terms_default() {
        let conn = conn();
        let missing = require_active_customer(&conn, "missing").expect_err("missing customer");
        assert_eq!(missing.to_string(), "customer_not_found: missing");
        let missing = require_active_supplier(&conn, "missing").expect_err("missing supplier");
        assert_eq!(missing.to_string(), "supplier_not_found: missing");

        conn.execute_batch(
            "INSERT INTO customers (id, code, name, default_currency, payment_terms_days)
             VALUES ('c1', 'C-1', 'Budi', 'USD', 14);
             INSERT INTO suppliers (id, code, name, default_currency) VALUES ('s1', 'S-1', 'ACME', 'IDR');",
        )
        .unwrap();
        assert_eq!(
            require_active_customer(&conn, "c1").unwrap(),
            ("c1".to_string(), "USD".to_string())
        );
        assert_eq!(
            require_active_supplier(&conn, "s1").unwrap(),
            ("s1".to_string(), "IDR".to_string())
        );
        assert_eq!(payment_terms_days_for(&conn, "customer", "c1").unwrap(), 14);
        assert_eq!(
            payment_terms_days_for(&conn, "customer", "missing").unwrap(),
            30
        );
        assert_eq!(payment_terms_days_for(&conn, "supplier", "s1").unwrap(), 30);
    }

    #[test]
    fn supplier_statement_uses_debit_side_minus_one() {
        let conn = conn();
        conn.execute_batch(
            "INSERT INTO suppliers (id, code, name, default_currency) VALUES ('s1', 'S-1', 'ACME', 'IDR');
             INSERT INTO vendor_bills (id, supplier_id, document_number, currency_code, fx_rate_locked,
                                      total, tax_amount, status, issued_at_utc, posted_at_utc)
             VALUES ('b1', 's1', 'BILL-001/2027', 'IDR', '1', '110.0000', '0', 'posted', 90, 100);
             INSERT INTO payments_made (id, supplier_id, applied_to_bill_id, currency_code, amount,
                                       paid_at_utc)
             VALUES ('p1', 's1', 'b1', 'IDR', '110.0000', 120);",
        )
        .unwrap();

        // The bill (credit, order 0) then the payment (debit, order 1):
        // AP signs stay -1/+1 per the TypeScript, but debitSide -1 puts the
        // payment in the debit column.
        let statement = build_statement(&conn, "supplier", "s1", None, None).unwrap();
        let rows = statement["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["refType"], "invoice");
        assert_eq!(rows[0]["debit"], "0.0000");
        assert_eq!(rows[0]["credit"], "110.0000");
        assert_eq!(rows[1]["refType"], "payment");
        assert_eq!(rows[1]["debit"], "110.0000");
        assert_eq!(rows[1]["credit"], "0.0000");
        assert_eq!(statement["closingBalanceBase"], "0.0000");
    }

    /// The customer (AR) fold over one fixture of every document kind: an
    /// invoice, a payment carrying a `reference`, a voided payment dated by
    /// `voided_at_utc` (not the reversal's ts), and a credit note whose
    /// `reason` is the row reference. Mirrors the locked parity fixtures
    /// (payment reference `TRF-1`, note reason `Rusak`).
    #[test]
    fn customer_statement_sources_events_from_documents() {
        let conn = conn();
        conn.execute_batch(
            "INSERT INTO customers (id, code, name, default_currency) VALUES ('c1', 'C-1', 'Budi', 'IDR');
             INSERT INTO sales_invoices
               (id, customer_id, document_number, currency_code, fx_rate_locked, total, tax_amount,
                status, issued_at_utc, posted_at_utc)
             VALUES ('i1', 'c1', 'INV-001/2027', 'IDR', '1', '10000.0000', '0', 'posted', 90, 100);
             INSERT INTO payments_received
               (id, customer_id, applied_to_invoice_id, currency_code, amount, paid_at_utc,
                reference, voided_at_utc)
             VALUES ('p1', 'c1', 'i1', 'IDR', '4000.0000', 200, 'TRF-1', 300);
             INSERT INTO sales_credit_notes
               (id, customer_id, document_number, currency_code, fx_rate_locked, total, status,
                reason, issued_at_utc, posted_at_utc)
             VALUES ('n1', 'c1', 'CN-001/2027', 'IDR', '1', '1100.0000', 'posted',
                     'Retur', 250, 250);",
        )
        .unwrap();

        let statement = build_statement(&conn, "customer", "c1", None, None).unwrap();
        let rows = statement["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 4);

        // date order: invoice (90) < payment (200) < credit note (250) <
        // payment_void dated by voided_at_utc (300).
        assert_eq!(rows[0]["refType"], "invoice");
        assert_eq!(rows[0]["date"], 90);
        assert_eq!(rows[0]["documentNumber"], "INV-001/2027");
        assert_eq!(rows[0]["reference"], Value::Null);
        assert_eq!(rows[0]["debit"], "10000.0000");
        assert_eq!(rows[0]["balanceBase"], "10000.0000");

        assert_eq!(rows[1]["refType"], "payment");
        assert_eq!(rows[1]["date"], 200);
        assert_eq!(rows[1]["documentNumber"], "INV-001/2027");
        assert_eq!(rows[1]["reference"], "TRF-1");
        assert_eq!(rows[1]["credit"], "4000.0000");
        assert_eq!(rows[1]["balanceBase"], "6000.0000");

        assert_eq!(rows[2]["refType"], "credit_note");
        assert_eq!(rows[2]["date"], 250);
        assert_eq!(rows[2]["documentNumber"], "CN-001/2027");
        assert_eq!(rows[2]["reference"], "Retur");
        assert_eq!(rows[2]["credit"], "1100.0000");
        assert_eq!(rows[2]["balanceBase"], "4900.0000");

        // The void row is dated by the document's voided_at_utc (300), keeps
        // the payment's reference and lands in the debit column.
        assert_eq!(rows[3]["refType"], "payment_void");
        assert_eq!(rows[3]["date"], 300);
        assert_eq!(rows[3]["documentNumber"], "INV-001/2027");
        assert_eq!(rows[3]["reference"], "TRF-1");
        assert_eq!(rows[3]["debit"], "4000.0000");
        assert_eq!(rows[3]["balanceBase"], "8900.0000");

        assert_eq!(statement["closingBalanceBase"], "8900.0000");
    }

    /// Void dating and `invoice_void` / `credit_note_void` rows for the
    /// customer side: a voided invoice folds back at `voided_at_utc`.
    #[test]
    fn customer_statement_dates_void_rows_by_voided_at_utc() {
        let conn = conn();
        conn.execute_batch(
            "INSERT INTO customers (id, code, name, default_currency) VALUES ('c1', 'C-1', 'Budi', 'IDR');
             INSERT INTO sales_invoices
               (id, customer_id, document_number, currency_code, fx_rate_locked, total, tax_amount,
                status, issued_at_utc, posted_at_utc, voided_at_utc)
             VALUES ('i1', 'c1', 'INV-001/2027', 'IDR', '1', '100.0000', '0', 'void', 90, 100, 180);
             INSERT INTO sales_credit_notes
               (id, customer_id, document_number, currency_code, fx_rate_locked, total, status,
                reason, issued_at_utc, posted_at_utc, voided_at_utc)
             VALUES ('n1', 'c1', 'CN-001/2027', 'IDR', '1', '20.0000', 'void',
                     'Retur', 50, 60, 300);",
        )
        .unwrap();

        let statement = build_statement(&conn, "customer", "c1", None, None).unwrap();
        let rows = statement["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 4);
        // Date order: credit note (50) < invoice (90) < invoice_void (180) <
        // credit_note_void (300).
        assert_eq!(rows[0]["refType"], "credit_note");
        assert_eq!(rows[0]["date"], 50);
        assert_eq!(rows[0]["reference"], "Retur");
        assert_eq!(rows[1]["refType"], "invoice");
        assert_eq!(rows[1]["date"], 90);
        assert_eq!(rows[2]["refType"], "invoice_void");
        assert_eq!(rows[2]["date"], 180);
        assert_eq!(rows[2]["documentNumber"], "INV-001/2027");
        assert_eq!(rows[2]["credit"], "100.0000");
        assert_eq!(rows[3]["refType"], "credit_note_void");
        assert_eq!(rows[3]["date"], 300);
        assert_eq!(rows[3]["reference"], "Retur");
        assert_eq!(rows[3]["debit"], "20.0000");
        // 20 - 100 + 100 - 20 = 0
        assert_eq!(statement["closingBalanceBase"], "0.0000");
    }

    /// The supplier (AP) mirror: a bill, a payment with its `reference`, a
    /// voided payment dated by `voided_at_utc`, a debit note whose `reason`
    /// is the row reference (refType still `credit_note`) and a voided bill.
    /// Mirrors the locked parity fixture (debit note reason `Rusak`).
    #[test]
    fn supplier_statement_sources_events_from_documents() {
        let conn = conn();
        conn.execute_batch(
            "INSERT INTO suppliers (id, code, name, default_currency) VALUES ('s1', 'S-1', 'ACME', 'IDR');
             INSERT INTO vendor_bills
               (id, supplier_id, document_number, currency_code, fx_rate_locked, total, tax_amount,
                status, issued_at_utc, posted_at_utc)
             VALUES ('b1', 's1', 'BILL-001/2027', 'IDR', '1', '11100.0000', '0', 'posted', 90, 100);
             INSERT INTO vendor_bills
               (id, supplier_id, document_number, currency_code, fx_rate_locked, total, tax_amount,
                status, issued_at_utc, posted_at_utc, voided_at_utc)
             VALUES ('b2', 's1', 'BILL-002/2027', 'IDR', '1', '500.0000', '0', 'void', 40, 50, 350);
             INSERT INTO payments_made
               (id, supplier_id, applied_to_bill_id, currency_code, amount, paid_at_utc,
                reference, voided_at_utc)
             VALUES ('p1', 's1', 'b1', 'IDR', '5000.0000', 200, 'TRF-1', NULL);
             INSERT INTO payments_made
               (id, supplier_id, applied_to_bill_id, currency_code, amount, paid_at_utc,
                reference, voided_at_utc)
             VALUES ('p2', 's1', 'b1', 'IDR', '100.0000', 210, NULL, 300);
             INSERT INTO purchase_debit_notes
               (id, supplier_id, document_number, currency_code, fx_rate_locked, total, status,
                reason, issued_at_utc, posted_at_utc)
             VALUES ('n1', 's1', 'DN-001/2027', 'IDR', '1', '1110.0000', 'posted',
                     'Rusak', 250, 250);",
        )
        .unwrap();

        let statement = build_statement(&conn, "supplier", "s1", None, None).unwrap();
        let rows = statement["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 7);

        // Date order: b2 invoice (40) < b1 invoice (90) < payment (200) <
        // payment (210) < debit note (250) < payment_void (300) <
        // invoice_void (350).
        assert_eq!(rows[0]["refType"], "invoice");
        assert_eq!(rows[0]["refId"], "b2");
        assert_eq!(rows[0]["date"], 40);
        assert_eq!(rows[0]["documentNumber"], "BILL-002/2027");
        assert_eq!(rows[0]["credit"], "500.0000");

        assert_eq!(rows[1]["refType"], "invoice");
        assert_eq!(rows[1]["refId"], "b1");
        assert_eq!(rows[1]["date"], 90);
        assert_eq!(rows[1]["documentNumber"], "BILL-001/2027");
        assert_eq!(rows[1]["credit"], "11100.0000");

        assert_eq!(rows[2]["refType"], "payment");
        assert_eq!(rows[2]["refId"], "p1");
        assert_eq!(rows[2]["date"], 200);
        assert_eq!(rows[2]["documentNumber"], "BILL-001/2027");
        assert_eq!(rows[2]["reference"], "TRF-1");
        assert_eq!(rows[2]["debit"], "5000.0000");

        assert_eq!(rows[3]["refType"], "payment");
        assert_eq!(rows[3]["refId"], "p2");
        assert_eq!(rows[3]["date"], 210);
        assert_eq!(rows[3]["reference"], Value::Null);
        assert_eq!(rows[3]["debit"], "100.0000");

        // A purchase debit note keeps the sales refType name and carries its
        // `reason` as the reference.
        assert_eq!(rows[4]["refType"], "credit_note");
        assert_eq!(rows[4]["refId"], "n1");
        assert_eq!(rows[4]["date"], 250);
        assert_eq!(rows[4]["documentNumber"], "DN-001/2027");
        assert_eq!(rows[4]["reference"], "Rusak");
        assert_eq!(rows[4]["debit"], "1110.0000");

        assert_eq!(rows[5]["refType"], "payment_void");
        assert_eq!(rows[5]["refId"], "p2");
        assert_eq!(rows[5]["date"], 300);
        assert_eq!(rows[5]["documentNumber"], "BILL-001/2027");
        assert_eq!(rows[5]["credit"], "100.0000");

        // The voided bill folds its own 500 back out at its voided_at_utc
        // (350), not at the reversal entry's ts.
        assert_eq!(rows[6]["refType"], "invoice_void");
        assert_eq!(rows[6]["refId"], "b2");
        assert_eq!(rows[6]["date"], 350);
        assert_eq!(rows[6]["documentNumber"], "BILL-002/2027");
        assert_eq!(rows[6]["debit"], "500.0000");

        // 500 + 11100 - 5000 - 100 - 1110 + 100 - 500 = 4990
        assert_eq!(statement["closingBalanceBase"], "4990.0000");
    }

    #[test]
    fn find_rate_to_base_short_circuits_base_currency() {
        let conn = conn();
        assert_eq!(
            find_rate_to_base(&conn, "IDR", 100).unwrap(),
            Some(Decimal::ONE)
        );
    }

    #[test]
    fn find_rate_to_base_reads_direct_and_inverse_rows() {
        let conn = conn();
        conn.execute_batch(
            "INSERT INTO fx_rates (base_currency, quote_currency, rate, as_of_utc, source)
             VALUES ('USD', 'IDR', '15000', 100, NULL), ('IDR', 'USD', '0.00007', 50, NULL),
                    ('IDR', 'EUR', '0.5', 90, NULL);",
        )
        .unwrap();
        assert_eq!(
            find_rate_to_base(&conn, "USD", 100).unwrap(),
            Some(Decimal::from(15000))
        );
        // Inverse-only row: 1 / 0.5 = 2, rounded to 10 dp.
        assert_eq!(
            find_rate_to_base(&conn, "EUR", 90).unwrap(),
            Some(Decimal::from(2))
        );

        conn.execute_batch(
            "INSERT INTO fx_rates (base_currency, quote_currency, rate, as_of_utc, source)
             VALUES ('GBP', 'IDR', '9', 100, NULL), ('IDR', 'GBP', '2', 150, NULL);",
        )
        .unwrap();
        // A strictly newer inverse row wins over the direct row.
        assert_eq!(
            find_rate_to_base(&conn, "GBP", 150).unwrap(),
            Some(Decimal::new(5, 1))
        );
    }

    #[test]
    fn post_and_reverse_preserve_original_currency_and_amount() {
        let conn = conn();
        conn.execute_batch(
            "INSERT INTO chart_of_accounts (id, code, name, type) VALUES
               ('a1', '1300', 'Persediaan', 'asset'), ('a2', '2100', 'Hutang Usaha', 'liability');
             INSERT INTO currencies (code) VALUES ('IDR'), ('USD');",
        )
        .unwrap();
        let input = BaseJournalInput {
            ref_type: "invoice".to_string(),
            ref_id: "d1".to_string(),
            ts_utc: 100,
            memo: "Beli barang".to_string(),
            posted_by: None,
            currency_code: "USD".to_string(),
            fx_rate_locked: "16000".to_string(),
            lines: vec![
                BaseGlLine {
                    account_id: "a1".to_string(),
                    side: GlSide::Debit,
                    base: Decimal::from(160000),
                    original: Some(Decimal::from(10)),
                },
                BaseGlLine {
                    account_id: "a2".to_string(),
                    side: GlSide::Credit,
                    base: Decimal::from(160000),
                    original: Some(Decimal::from(10)),
                },
            ],
        };
        let id = post_base_journal(&conn, 50, None, &input)
            .unwrap()
            .expect("entry id");
        let original: (Option<String>, Option<String>, String, String) = conn
            .query_row(
                "SELECT original_currency_code, original_amount, debit, credit
                 FROM journal_entry_lines WHERE journal_entry_id = ? ORDER BY rowid LIMIT 1",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(original.0.as_deref(), Some("USD"));
        assert_eq!(original.1.as_deref(), Some("10.0000"));
        assert_eq!(original.2, "160000.0000");
        assert_eq!(original.3, "0.0000");

        let voided =
            reverse_system_entries(&conn, 60, None, "invoice", "d1", "invoice_void", "Batal")
                .unwrap()
                .expect("reversal id");
        let mirrored: (Option<String>, Option<String>, String, String) = conn
            .query_row(
                "SELECT original_currency_code, original_amount, debit, credit
                 FROM journal_entry_lines WHERE journal_entry_id = ? ORDER BY rowid LIMIT 1",
                params![voided],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(mirrored.0.as_deref(), Some("USD"));
        assert_eq!(mirrored.1.as_deref(), Some("10.0000"));
        assert_eq!(mirrored.2, "0.0000");
        assert_eq!(mirrored.3, "160000.0000");
    }

    // ── Tax engine, ported from tests/tax-engine.test.ts ────────────────

    fn tax_options_for(rounding: TaxRounding, base_currency: &str) -> TaxOptions {
        TaxOptions {
            prices_include_tax: false,
            rounding,
            base_currency: base_currency.to_string(),
        }
    }

    /// `down`, IDR base: an Indonesian company.
    fn indonesian() -> TaxOptions {
        tax_options_for(TaxRounding::Down, "IDR")
    }

    fn half_up_usd() -> TaxOptions {
        tax_options_for(TaxRounding::HalfUp, "USD")
    }

    fn inclusive(options: TaxOptions) -> TaxOptions {
        TaxOptions {
            prices_include_tax: true,
            ..options
        }
    }

    fn taxable(qty: &str, unit_price: &str, rate: &str) -> TaxableLine {
        TaxableLine {
            qty: qty.to_string(),
            unit_price: unit_price.to_string(),
            tax_rate: Some(rate.to_string()),
            tax_key: None,
        }
    }

    fn coded(line: TaxableLine, key: &str) -> TaxableLine {
        TaxableLine {
            tax_key: Some(key.to_string()),
            ..line
        }
    }

    /// `[subtotal, tax, total]` of the document, then of every line.
    fn totals(currency: &str, lines: &[TaxableLine], options: &TaxOptions) -> Vec<[String; 3]> {
        let result = compute_document_totals_with(currency, lines, options).expect("totals");
        let text = |subtotal: &Decimal, tax: &Decimal, total: &Decimal| {
            [
                money::money(subtotal),
                money::money(tax),
                money::money(total),
            ]
        };
        let mut out = vec![text(&result.subtotal, &result.tax_amount, &result.total)];
        out.extend(
            result
                .lines
                .iter()
                .map(|line| text(&line.subtotal, &line.tax, &line.total)),
        );
        out
    }

    fn tax_of(currency: &str, lines: &[TaxableLine], options: &TaxOptions) -> String {
        totals(currency, lines, options)[0][1].clone()
    }

    #[test]
    fn tax_is_rounded_down_per_rate_group_and_the_last_line_takes_the_rest() {
        // DPP 2030 x 11% = 223.3 -> 223; 111.65 -> 111, then 223 - 111 = 112.
        let lines = [
            taxable("1", "1015", "11"),
            taxable("1", "1015", "11"),
            taxable("3", "100", "0"),
        ];
        let want = [
            ["2330.0000", "223.0000", "2553.0000"],
            ["1015.0000", "111.0000", "1126.0000"],
            ["1015.0000", "112.0000", "1127.0000"],
            ["300.0000", "0.0000", "300.0000"],
        ];
        assert_eq!(totals("IDR", &lines, &indonesian()), want);
        assert_eq!(totals("IDR", &lines, &TaxOptions::default()), want);
    }

    #[test]
    fn rounds_down_only_in_the_base_currency_with_the_down_rule() {
        // 10.05 x 11% = 1.1055; 1015 x 11% = 111.65.
        let dollars = [taxable("1", "10.05", "11")];
        let rupiah = [taxable("1", "1015", "11")];
        assert_eq!(tax_of("USD", &dollars, &indonesian()), "1.1100");
        assert_eq!(tax_of("USD", &dollars, &half_up_usd()), "1.1100");
        let down_usd = tax_options_for(TaxRounding::Down, "USD");
        assert_eq!(tax_of("USD", &dollars, &down_usd), "1.1000");
        assert_eq!(tax_of("IDR", &rupiah, &down_usd), "112.0000");
        assert_eq!(tax_of("IDR", &rupiah, &indonesian()), "111.0000");
        // half_up never rounds down, even in the base currency.
        let half_up_idr = tax_options_for(TaxRounding::HalfUp, "IDR");
        assert_eq!(tax_of("IDR", &rupiah, &half_up_idr), "112.0000");
    }

    #[test]
    fn decimals_come_from_the_currency_catalogue() {
        // JPY has none: 111.65 -> 112, or 111 in a JPY company that rounds down.
        let yen = [taxable("1", "1015", "11")];
        assert_eq!(tax_of("JPY", &yen, &half_up_usd()), "112.0000");
        let down_jpy = tax_options_for(TaxRounding::Down, "JPY");
        assert_eq!(tax_of("JPY", &yen, &down_jpy), "111.0000");
        // KWD has three: 10.005 x 11% = 1.10055 -> 1.101, or 1.100 down.
        let dinar = [taxable("1", "10.005", "11")];
        assert_eq!(
            totals("KWD", &dinar, &half_up_usd()),
            [
                ["10.0050", "1.1010", "11.1060"],
                ["10.0050", "1.1010", "11.1060"],
            ]
        );
        let down_kwd = tax_options_for(TaxRounding::Down, "KWD");
        assert_eq!(tax_of("KWD", &dinar, &down_kwd), "1.1000");
        // A code missing from the catalogue has two.
        let unknown = [taxable("1", "10.05", "11")];
        assert_eq!(tax_of("ZZZ", &unknown, &half_up_usd()), "1.1100");
    }

    #[test]
    fn inclusive_prices_back_the_tax_out_of_one_line() {
        // 1000 x 11 / 111 = 99.099.. -> 99.
        assert_eq!(
            totals(
                "IDR",
                &[taxable("1", "1000", "11")],
                &inclusive(indonesian())
            ),
            [
                ["901.0000", "99.0000", "1000.0000"],
                ["901.0000", "99.0000", "1000.0000"],
            ]
        );
        // 1100 / 111 = 9.9099.. -> 9.91.
        assert_eq!(
            totals(
                "USD",
                &[taxable("2", "50", "11")],
                &inclusive(half_up_usd())
            ),
            [
                ["90.0900", "9.9100", "100.0000"],
                ["90.0900", "9.9100", "100.0000"],
            ]
        );
    }

    #[test]
    fn inclusive_group_tax_is_split_and_the_last_line_takes_the_rest() {
        // Per line 110.55 / 111 = 0.9959.. -> 1.00; group 331.65 / 111 -> 2.99.
        let lines = [
            taxable("1", "10.05", "11"),
            taxable("1", "10.05", "11"),
            taxable("1", "10.05", "11"),
        ];
        assert_eq!(
            totals("USD", &lines, &inclusive(half_up_usd())),
            [
                ["27.1600", "2.9900", "30.1500"],
                ["9.0500", "1.0000", "10.0500"],
                ["9.0500", "1.0000", "10.0500"],
                ["9.0600", "0.9900", "10.0500"],
            ]
        );
    }

    #[test]
    fn inclusive_prices_with_several_rates() {
        // 11%: 1009 -> 99.99.. -> 99, group 2018 -> 199, line 4 takes 100.
        // 12%: 1120 x 12 / 112 = 120 exactly.
        let lines = [
            taxable("1", "1009", "11"),
            taxable("1", "500", "0"),
            taxable("1", "1120", "12"),
            taxable("1", "1009", "11"),
        ];
        assert_eq!(
            totals("IDR", &lines, &inclusive(indonesian())),
            [
                ["3319.0000", "319.0000", "3638.0000"],
                ["910.0000", "99.0000", "1009.0000"],
                ["500.0000", "0.0000", "500.0000"],
                ["1000.0000", "120.0000", "1120.0000"],
                ["909.0000", "100.0000", "1009.0000"],
            ]
        );
    }

    #[test]
    fn equal_rates_under_different_tax_codes_stay_separate() {
        let line = || taxable("1", "1015", "11");
        // Separate: 111.65 -> 111 twice; one group would give 223.
        assert_eq!(
            totals(
                "IDR",
                &[coded(line(), "code:A"), coded(line(), "code:B")],
                &indonesian()
            ),
            [
                ["2030.0000", "222.0000", "2252.0000"],
                ["1015.0000", "111.0000", "1126.0000"],
                ["1015.0000", "111.0000", "1126.0000"],
            ]
        );
        // A code line and a plain line are two groups as well.
        let mixed = [coded(line(), "code:A"), line()];
        assert_eq!(tax_of("IDR", &mixed, &indonesian()), "222.0000");
        // One code is one group.
        let same = [coded(line(), "code:A"), coded(line(), "code:A")];
        assert_eq!(tax_of("IDR", &same, &indonesian()), "223.0000");
    }

    /// decimal.js kept 20 digits of 19/119 and lost the last unit here
    /// (9091.499 and 76); the exact answers are 9091.5 and 76.5 -> 77.
    #[test]
    fn inclusive_tax_that_comes_out_even_is_not_rounded_away() {
        let down_kwd = inclusive(tax_options_for(TaxRounding::Down, "KWD"));
        let german = [taxable("0.5", "113883", "19")];
        assert_eq!(tax_of("KWD", &german, &down_kwd), "9091.5000");
        let half_up_idr = inclusive(tax_options_for(TaxRounding::HalfUp, "IDR"));
        let half = [taxable("1", "376.5", "25.5")];
        assert_eq!(tax_of("IDR", &half, &half_up_idr), "77.0000");
    }
}
