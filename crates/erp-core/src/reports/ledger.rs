//! Financial reports from the ledger (`src/main/accounting/reports.ts`) and
//! the per-party aging (`src/main/accounting/aging-by-party.ts`).
//!
//! Every figure is base currency: each line side goes through
//! [`line_to_base`] and every addition is rounded to 20 significant digits,
//! exactly like `decimal.js`. Outputs are `toFixed(4)` strings.

use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use rust_decimal::Decimal;
use serde_json::{json, Value};

use super::buckets::{auto_granularity, enumerate_buckets, listed_key, Granularity};
use super::ReportError;
use crate::accounting::{line_to_base, resolve_document_link};
use crate::bank;
use crate::jsfmt::{parse_decimal, round_significant};
use crate::localtime::{day_end, local_midnight, oldest_day_first};
use crate::money::money;

const MIN_SAFE_INTEGER: i64 = -9_007_199_254_740_991;
const SALES_RETURNS_CODE: &str = "4200";
const COGS_CODE: &str = "5100";

fn overflow() -> ReportError {
    ReportError::Internal("[DecimalError] overflow".to_string())
}

/// `decimal.js` `plus` / `minus` / `times` / `div` round to 20 significant
/// digits at every step.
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

// ── Accounts and lines ────────────────────────────────────────────────────

struct Account {
    id: String,
    code: String,
    name: String,
    kind: String,
}

fn load_accounts(conn: &Connection) -> Result<Vec<Account>, ReportError> {
    let mut statement =
        conn.prepare("SELECT id, code, name, type FROM chart_of_accounts ORDER BY code ASC")?;
    let rows = statement.query_map([], |row| {
        Ok(Account {
            id: row.get(0)?,
            code: row.get(1)?,
            name: row.get(2)?,
            kind: row.get(3)?,
        })
    })?;
    let mut accounts = Vec::new();
    for row in rows {
        accounts.push(row?);
    }
    Ok(accounts)
}

fn find_account<'a>(accounts: &'a [Account], id: &str) -> Option<&'a Account> {
    accounts.iter().find(|account| account.id == id)
}

#[derive(Clone)]
struct LineRow {
    entry_id: String,
    ts_utc: i64,
    account_id: String,
    debit: String,
    credit: String,
    currency_code: String,
    fx_rate_locked: String,
}

fn lines_in_range(
    conn: &Connection,
    from: Option<i64>,
    to: i64,
) -> Result<Vec<LineRow>, ReportError> {
    let mut lines = Vec::new();
    each_line(conn, from, to, |line| {
        lines.push(line.clone());
        Ok(())
    })?;
    Ok(lines)
}

/// Every live line dated `from..=to`, oldest first, one at a time.
fn each_line(
    conn: &Connection,
    from: Option<i64>,
    to: i64,
    mut visit: impl FnMut(&LineRow) -> Result<(), ReportError>,
) -> Result<(), ReportError> {
    let mut statement = conn.prepare(
        "SELECT e.id AS entry_id, e.ts_utc, l.account_id, l.debit, l.credit, l.currency_code, l.fx_rate_locked
         FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
         WHERE e.deleted_at IS NULL AND e.ts_utc >= ? AND e.ts_utc <= ?
         ORDER BY e.ts_utc ASC, e.created_at ASC, l.rowid ASC",
    )?;
    let rows = statement.query_map(params![from.unwrap_or(MIN_SAFE_INTEGER), to], |row| {
        Ok(LineRow {
            entry_id: row.get(0)?,
            ts_utc: row.get(1)?,
            account_id: row.get(2)?,
            debit: row.get(3)?,
            credit: row.get(4)?,
            currency_code: row.get(5)?,
            fx_rate_locked: row.get(6)?,
        })
    })?;
    for row in rows {
        visit(&row?)?;
    }
    Ok(())
}

/// Base-currency debit − credit of one line.
fn net_of(base: &str, line: &LineRow) -> Result<Decimal, ReportError> {
    let debit = line_to_base(
        base,
        &parse_decimal(&line.debit)?,
        &line.currency_code,
        &line.fx_rate_locked,
    )?;
    let credit = line_to_base(
        base,
        &parse_decimal(&line.credit)?,
        &line.currency_code,
        &line.fx_rate_locked,
    )?;
    d_sub(debit, credit)
}

/// Σ(debit − credit) per account id, in first-seen order.
fn net_by_account(
    conn: &Connection,
    from: Option<i64>,
    to: i64,
) -> Result<AccountTotals, ReportError> {
    let mut nets = AccountNets::default();
    let base = crate::region::base_currency(conn);
    each_line(conn, from, to, |line| nets.add(&base, line))?;
    Ok(nets.0)
}

/// [`net_by_account`] from the start up to `cut` and up to `to` (`cut <= to`)
/// in one pass: the lines come oldest first, so the first is a prefix.
fn net_by_account_twice(
    conn: &Connection,
    cut: i64,
    to: i64,
) -> Result<(AccountTotals, AccountTotals), ReportError> {
    let mut nets = AccountNets::default();
    let mut at_cut = None;
    let base = crate::region::base_currency(conn);
    each_line(conn, None, to, |line| {
        if line.ts_utc > cut && at_cut.is_none() {
            at_cut = Some(nets.0.clone());
        }
        nets.add(&base, line)
    })?;
    Ok((at_cut.unwrap_or_else(|| nets.0.clone()), nets.0))
}

type AccountTotals = Vec<(String, Decimal)>;

#[derive(Default)]
struct AccountNets(AccountTotals);

impl AccountNets {
    fn add(&mut self, base: &str, line: &LineRow) -> Result<(), ReportError> {
        let net = net_of(base, line)?;
        match self.0.iter_mut().find(|(id, _)| id == &line.account_id) {
            Some((_, total)) => *total = d_add(*total, net)?,
            None => self.0.push((line.account_id.clone(), net)),
        }
        Ok(())
    }
}

// ── Profit & loss ─────────────────────────────────────────────────────────

#[derive(Clone, Copy, PartialEq, Eq)]
enum PlSection {
    Revenue,
    SalesReturns,
    Cogs,
    Expenses,
}

impl PlSection {
    fn key(self) -> &'static str {
        match self {
            PlSection::Revenue => "revenue",
            PlSection::SalesReturns => "salesReturns",
            PlSection::Cogs => "cogs",
            PlSection::Expenses => "expenses",
        }
    }

    fn index(self) -> usize {
        match self {
            PlSection::Revenue => 0,
            PlSection::SalesReturns => 1,
            PlSection::Cogs => 2,
            PlSection::Expenses => 3,
        }
    }
}

fn pl_section_of(account: &Account) -> Option<PlSection> {
    if account.kind == "revenue" {
        return Some(if account.code == SALES_RETURNS_CODE {
            PlSection::SalesReturns
        } else {
            PlSection::Revenue
        });
    }
    if account.kind == "expense" {
        return Some(if account.code == COGS_CODE {
            PlSection::Cogs
        } else {
            PlSection::Expenses
        });
    }
    None
}

fn pl_amount(section: PlSection, net: Decimal) -> Decimal {
    if section == PlSection::Revenue {
        Decimal::ZERO - net
    } else {
        net
    }
}

struct PlSums {
    per_account: Vec<(String, Decimal)>,
    per_section: [Decimal; 4],
}

fn pl_sums(accounts: &[Account], nets: &[(String, Decimal)]) -> Result<PlSums, ReportError> {
    let mut per_account: Vec<(String, Decimal)> = Vec::new();
    let mut per_section = [Decimal::ZERO; 4];
    for (id, net) in nets {
        let Some(account) = find_account(accounts, id) else {
            continue;
        };
        let Some(section) = pl_section_of(account) else {
            continue;
        };
        let amount = pl_amount(section, *net);
        per_account.push((id.clone(), amount));
        let index = section.index();
        per_section[index] = d_add(per_section[index], amount)?;
    }
    Ok(PlSums {
        per_account,
        per_section,
    })
}

fn pl_per_account(sums: &PlSums, id: &str) -> Option<Decimal> {
    sums.per_account
        .iter()
        .find(|(account_id, _)| account_id == id)
        .map(|(_, amount)| *amount)
}

fn pl_totals(sections: &[Decimal; 4]) -> Result<Value, ReportError> {
    let net_revenue = d_sub(sections[0], sections[1])?;
    let gross_profit = d_sub(net_revenue, sections[2])?;
    let net_profit = d_sub(gross_profit, sections[3])?;
    Ok(json!({
        "revenue": money(&sections[0]),
        "salesReturns": money(&sections[1]),
        "netRevenue": money(&net_revenue),
        "cogs": money(&sections[2]),
        "grossProfit": money(&gross_profit),
        "expenses": money(&sections[3]),
        "netProfit": money(&net_profit),
    }))
}

fn profit_loss_value(
    conn: &Connection,
    from: i64,
    to: i64,
    compare: Option<(i64, i64)>,
) -> Result<Value, ReportError> {
    let nets = net_by_account(conn, Some(from), to)?;
    profit_loss_from(conn, from, to, &nets, compare)
}

/// The profit and loss of a period whose account totals are already known.
fn profit_loss_from(
    conn: &Connection,
    from: i64,
    to: i64,
    nets: &[(String, Decimal)],
    compare: Option<(i64, i64)>,
) -> Result<Value, ReportError> {
    let accounts = load_accounts(conn)?;
    let current = pl_sums(&accounts, nets)?;
    let comparison = match compare {
        Some((compare_from, compare_to)) => Some(pl_sums(
            &accounts,
            &net_by_account(conn, Some(compare_from), compare_to)?,
        )?),
        None => None,
    };

    let mut sections = Vec::new();
    for section in [
        PlSection::Revenue,
        PlSection::SalesReturns,
        PlSection::Cogs,
        PlSection::Expenses,
    ] {
        let mut rows = Vec::new();
        for account in &accounts {
            if pl_section_of(account) != Some(section) {
                continue;
            }
            let amount = pl_per_account(&current, &account.id);
            let compare_amount = comparison
                .as_ref()
                .and_then(|cmp| pl_per_account(cmp, &account.id));
            let amount_zero = amount.is_none_or(|value| value.is_zero());
            let compare_zero = compare_amount.is_none_or(|value| value.is_zero());
            if amount_zero && compare_zero {
                continue;
            }
            rows.push(json!({
                "accountId": account.id,
                "code": account.code,
                "name": account.name,
                "amount": money(&amount.unwrap_or(Decimal::ZERO)),
                "compareAmount": comparison
                    .as_ref()
                    .map(|_| Value::String(money(&compare_amount.unwrap_or(Decimal::ZERO))))
                    .unwrap_or(Value::Null),
            }));
        }
        sections.push(json!({
            "key": section.key(),
            "rows": rows,
            "subtotal": money(&current.per_section[section.index()]),
            "compareSubtotal": comparison
                .as_ref()
                .map(|cmp| Value::String(money(&cmp.per_section[section.index()])))
                .unwrap_or(Value::Null),
        }));
    }

    Ok(json!({
        "baseCurrency": crate::region::base_currency(conn),
        "from": from,
        "to": to,
        "compareFrom": compare.map(|(value, _)| Value::from(value)).unwrap_or(Value::Null),
        "compareTo": compare.map(|(_, value)| Value::from(value)).unwrap_or(Value::Null),
        "sections": sections,
        "totals": pl_totals(&current.per_section)?,
        "compareTotals": match &comparison {
            Some(cmp) => pl_totals(&cmp.per_section)?,
            None => Value::Null,
        },
    }))
}

pub(super) fn profit_loss(conn: &Connection, payload: &Value) -> Result<Value, ReportError> {
    let from = integer(payload, "from");
    let to = integer(payload, "to");
    let compare = match (
        payload
            .get("compareFrom")
            .and_then(crate::validate::json_integer),
        payload
            .get("compareTo")
            .and_then(crate::validate::json_integer),
    ) {
        (Some(compare_from), Some(compare_to)) => Some((compare_from, compare_to)),
        _ => None,
    };
    profit_loss_value(conn, from, to, compare)
}

// ── Balance sheet ─────────────────────────────────────────────────────────

fn fiscal_year_start(conn: &Connection, ts_utc: i64) -> i64 {
    let (year, month, _) = crate::localtime::local_ymd(ts_utc);
    let start_month = crate::region::effective(conn).fiscal_year_start_month;
    let start_month = if (1..=12).contains(&start_month) {
        start_month as u32
    } else {
        1
    };
    let start_year = if (month as i64) < i64::from(start_month) {
        year - 1
    } else {
        year
    };
    local_midnight(start_year, start_month, 1).unwrap_or(0)
}

fn earnings_of(accounts: &[Account], nets: &[(String, Decimal)]) -> Result<Decimal, ReportError> {
    let mut earnings = Decimal::ZERO;
    for (id, net) in nets {
        let Some(account) = find_account(accounts, id) else {
            continue;
        };
        if account.kind == "revenue" || account.kind == "expense" {
            earnings = d_sub(earnings, *net)?;
        }
    }
    Ok(earnings)
}

pub(super) fn balance_sheet(conn: &Connection, payload: &Value) -> Result<Value, ReportError> {
    let as_of = integer(payload, "asOf");
    let accounts = load_accounts(conn)?;
    let fy_start = fiscal_year_start(conn, as_of);
    let (prior_nets, nets) = net_by_account_twice(conn, fy_start - 1, day_end(as_of))?;
    let retained = earnings_of(&accounts, &prior_nets)?;
    let current_year = d_sub(earnings_of(&accounts, &nets)?, retained)?;

    let mut assets: Vec<Value> = Vec::new();
    let mut liabilities: Vec<Value> = Vec::new();
    let mut equity: Vec<Value> = Vec::new();
    let mut sums = [Decimal::ZERO; 3];
    for account in &accounts {
        let index = match account.kind.as_str() {
            "asset" => 0,
            "liability" => 1,
            "equity" => 2,
            _ => continue,
        };
        let net = nets
            .iter()
            .find(|(id, _)| id == &account.id)
            .map(|(_, value)| *value)
            .unwrap_or(Decimal::ZERO);
        if net.is_zero() {
            continue;
        }
        let amount = if index == 0 { net } else { Decimal::ZERO - net };
        let row = json!({
            "accountId": account.id,
            "code": account.code,
            "name": account.name,
            "amount": money(&amount),
            "computed": Value::Null,
        });
        match index {
            0 => assets.push(row),
            1 => liabilities.push(row),
            _ => equity.push(row),
        }
        sums[index] = d_add(sums[index], amount)?;
    }
    equity.push(json!({
        "accountId": Value::Null,
        "code": Value::Null,
        "name": "Laba Ditahan",
        "amount": money(&retained),
        "computed": "retainedEarnings",
    }));
    equity.push(json!({
        "accountId": Value::Null,
        "code": Value::Null,
        "name": "Laba Tahun Berjalan",
        "amount": money(&current_year),
        "computed": "currentYearEarnings",
    }));
    sums[2] = d_add(d_add(sums[2], retained)?, current_year)?;
    let liabilities_and_equity = d_add(sums[1], sums[2])?;
    let difference = d_sub(sums[0], liabilities_and_equity)?;

    Ok(json!({
        "baseCurrency": crate::region::base_currency(conn),
        "asOf": as_of,
        "fiscalYearStart": fy_start,
        "sections": [
            { "key": "assets", "rows": assets, "subtotal": money(&sums[0]) },
            { "key": "liabilities", "rows": liabilities, "subtotal": money(&sums[1]) },
            { "key": "equity", "rows": equity, "subtotal": money(&sums[2]) },
        ],
        "retainedEarnings": money(&retained),
        "currentYearEarnings": money(&current_year),
        "totalAssets": money(&sums[0]),
        "totalLiabilities": money(&sums[1]),
        "totalEquity": money(&sums[2]),
        "totalLiabilitiesAndEquity": money(&liabilities_and_equity),
        "difference": money(&difference),
        "isBalanced": difference.abs() < Decimal::new(1, 2),
    }))
}

// ── Cash accounts ─────────────────────────────────────────────────────────

fn map_cash_failure(error: bank::Failure) -> ReportError {
    match error {
        bank::Failure::Ledger(crate::accounting::LedgerError::Inactive(id)) => {
            ReportError::AccountInactive(id)
        }
        bank::Failure::Ledger(other) => ReportError::Internal(other.to_string()),
        bank::Failure::Bank(other) => ReportError::Internal(other.to_string()),
        bank::Failure::Internal(message) => ReportError::Internal(message),
    }
}

fn ensure_cash(conn: &Connection, now: i64) -> Result<(), ReportError> {
    bank::ensure_cash_accounts(conn, now).map_err(map_cash_failure)
}

/// Ledger account ids of every registered cash / bank account.
fn cash_account_ids(conn: &Connection, now: i64) -> Result<Vec<String>, ReportError> {
    ensure_cash(conn, now)?;
    let mut statement = conn.prepare("SELECT account_id FROM cash_accounts")?;
    let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
    let mut ids = Vec::new();
    for row in rows {
        ids.push(row?);
    }
    Ok(ids)
}

// ── Cash flow ─────────────────────────────────────────────────────────────

const CASH_FLOW_CATEGORIES: [&str; 5] = [
    "customerReceipts",
    "supplierPayments",
    "expenses",
    "capital",
    "other",
];

fn category_index(ref_type: Option<&str>, counterparts: &[&Account]) -> usize {
    let base = ref_type
        .map(|value| value.strip_suffix("_void").unwrap_or(value))
        .unwrap_or("");
    if base == "payment_received" || base == "sales_credit_note" {
        return 0;
    }
    if base == "payment_made" || base == "purchase_debit_note" {
        return 1;
    }
    let has_code = |code: &str| counterparts.iter().any(|account| account.code == code);
    if has_code("1200") || counterparts.iter().any(|account| account.kind == "revenue") {
        return 0;
    }
    if has_code("2100") || has_code("1300") || has_code("1400") {
        return 1;
    }
    if counterparts.iter().any(|account| account.kind == "equity") {
        return 3;
    }
    if counterparts.iter().any(|account| account.kind == "expense") {
        return 2;
    }
    4
}

pub(super) fn cash_flow(
    conn: &Connection,
    now: i64,
    payload: &Value,
) -> Result<Value, ReportError> {
    let from = integer(payload, "from");
    let to = integer(payload, "to");
    // Accounts load before the cash rows are ensured: on a fresh database the
    // first call registers Kas / Bank but lists no cash accounts.
    let accounts = load_accounts(conn)?;
    let cash_ids = cash_account_ids(conn, now)?;
    let cash_accounts: Vec<&Account> = accounts
        .iter()
        .filter(|account| cash_ids.contains(&account.id))
        .collect();
    let cash_set: Vec<&str> = cash_accounts
        .iter()
        .map(|account| account.id.as_str())
        .collect();

    let (opening_nets, closing_nets) = net_by_account_twice(conn, from - 1, to)?;

    let mut inflow = [Decimal::ZERO; 5];
    let mut outflow = [Decimal::ZERO; 5];
    let base = crate::region::base_currency(conn);
    let lines = lines_in_range(conn, Some(from), to)?;
    let mut by_entry: Vec<(&str, Vec<usize>)> = Vec::new();
    let mut position_of: HashMap<&str, usize> = HashMap::new();
    for (index, line) in lines.iter().enumerate() {
        match position_of.get(line.entry_id.as_str()) {
            Some(&position) => by_entry[position].1.push(index),
            None => {
                position_of.insert(&line.entry_id, by_entry.len());
                by_entry.push((&line.entry_id, vec![index]));
            }
        }
    }
    for (entry_id, indexes) in by_entry {
        let mut cash_net = Decimal::ZERO;
        let mut counterparts: Vec<&Account> = Vec::new();
        for index in indexes {
            let line = &lines[index];
            if cash_set.contains(&line.account_id.as_str()) {
                cash_net = d_add(cash_net, net_of(&base, line)?)?;
            } else if let Some(account) = find_account(&accounts, &line.account_id) {
                counterparts.push(account);
            }
        }
        if cash_net.is_zero() {
            continue;
        }
        let ref_type: Option<Option<String>> = conn
            .query_row(
                "SELECT ref_type FROM journal_entries WHERE id = ?",
                params![entry_id],
                |row| row.get(0),
            )
            .optional()?;
        let ref_type = ref_type.flatten();
        let category = category_index(ref_type.as_deref(), &counterparts);
        if cash_net > Decimal::ZERO {
            inflow[category] = d_add(inflow[category], cash_net)?;
        } else {
            outflow[category] = d_add(outflow[category], Decimal::ZERO - cash_net)?;
        }
    }

    let mut opening = Decimal::ZERO;
    let mut closing = Decimal::ZERO;
    let mut account_rows = Vec::new();
    for account in &cash_accounts {
        let open = opening_nets
            .iter()
            .find(|(id, _)| id == &account.id)
            .map(|(_, value)| *value)
            .unwrap_or(Decimal::ZERO);
        let close = closing_nets
            .iter()
            .find(|(id, _)| id == &account.id)
            .map(|(_, value)| *value)
            .unwrap_or(Decimal::ZERO);
        opening = d_add(opening, open)?;
        closing = d_add(closing, close)?;
        account_rows.push(json!({
            "accountId": account.id,
            "code": account.code,
            "name": account.name,
            "opening": money(&open),
            "closing": money(&close),
        }));
    }

    let mut net_change = Decimal::ZERO;
    let mut categories = Vec::new();
    for (index, key) in CASH_FLOW_CATEGORIES.iter().enumerate() {
        let net = d_sub(inflow[index], outflow[index])?;
        net_change = d_add(net_change, net)?;
        categories.push(json!({
            "key": key,
            "inflow": money(&inflow[index]),
            "outflow": money(&outflow[index]),
            "net": money(&net),
        }));
    }
    Ok(json!({
        "baseCurrency": crate::region::base_currency(conn),
        "from": from,
        "to": to,
        "openingCash": money(&opening),
        "closingCash": money(&closing),
        "netChange": money(&net_change),
        "categories": categories,
        "accounts": account_rows,
        "isReconciled": d_add(opening, net_change)? == closing,
    }))
}

// ── General ledger ────────────────────────────────────────────────────────

pub(super) fn general_ledger(conn: &Connection, payload: &Value) -> Result<Value, ReportError> {
    let account_id = text(payload, "accountId");
    let from = integer(payload, "from");
    let to = integer(payload, "to");
    let account: Option<(String, String, String, String)> = conn
        .query_row(
            "SELECT id, code, name, type FROM chart_of_accounts WHERE id = ?",
            params![account_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    let Some((id, code, name, kind)) = account else {
        return Err(ReportError::AccountNotFound(account_id));
    };
    let sign = if kind == "asset" || kind == "expense" {
        1
    } else {
        -1
    };

    let base = crate::region::base_currency(conn);
    let mut opening = Decimal::ZERO;
    {
        let mut statement = conn.prepare(
            "SELECT l.debit, l.credit, l.currency_code, l.fx_rate_locked
             FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
             WHERE l.account_id = ? AND e.deleted_at IS NULL AND e.ts_utc < ?",
        )?;
        let rows = statement.query_map(params![id, from], |row| {
            Ok(LineRow {
                entry_id: String::new(),
                ts_utc: 0,
                account_id: String::new(),
                debit: row.get(0)?,
                credit: row.get(1)?,
                currency_code: row.get(2)?,
                fx_rate_locked: row.get(3)?,
            })
        })?;
        for row in rows {
            opening = d_add(opening, net_of(&base, &row?)?)?;
        }
    }

    let mut statement = conn.prepare(
        "SELECT l.id AS line_id, e.id AS entry_id, e.ts_utc, e.memo, e.ref_type, e.ref_id,
                l.debit, l.credit, l.currency_code, l.fx_rate_locked, e.rowid
         FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
         WHERE l.account_id = ? AND e.deleted_at IS NULL AND e.ts_utc >= ? AND e.ts_utc <= ?
         ORDER BY l.rowid ASC",
    )?;
    let rows = statement.query_map(params![id, from, to], |row| {
        let line = (
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, i64>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, Option<String>>(4)?,
            row.get::<_, Option<String>>(5)?,
            row.get::<_, String>(6)?,
            row.get::<_, String>(7)?,
            row.get::<_, String>(8)?,
            row.get::<_, String>(9)?,
        );
        Ok((line.2, row.get(10)?, line))
    })?;
    // The sort is stable, so the lines of one entry keep their order.
    let rows = oldest_day_first(rows.collect::<rusqlite::Result<Vec<_>>>()?);

    let sign_decimal = Decimal::from(sign);
    let mut running = d_mul(opening, sign_decimal)?;
    let mut total_debit = Decimal::ZERO;
    let mut total_credit = Decimal::ZERO;
    let mut out = Vec::new();
    for row in rows {
        let (
            line_id,
            entry_id,
            ts_utc,
            memo,
            ref_type,
            ref_id,
            debit_text,
            credit_text,
            currency,
            rate,
        ) = row;
        let debit = line_to_base(&base, &parse_decimal(&debit_text)?, &currency, &rate)?;
        let credit = line_to_base(&base, &parse_decimal(&credit_text)?, &currency, &rate)?;
        total_debit = d_add(total_debit, debit)?;
        total_credit = d_add(total_credit, credit)?;
        running = d_add(running, d_mul(d_sub(debit, credit)?, sign_decimal)?)?;
        let (link_type, link_id, document_number) =
            resolve_document_link(conn, ref_type.as_deref(), ref_id.as_deref())?;
        out.push(json!({
            "journalEntryId": entry_id,
            "lineId": line_id,
            "tsUtc": ts_utc,
            "memo": memo.unwrap_or_default(),
            "debit": money(&debit),
            "credit": money(&credit),
            "balance": money(&running),
            "refType": ref_type,
            "refId": ref_id,
            "linkType": link_type,
            "linkId": link_id,
            "documentNumber": document_number,
        }));
    }

    Ok(json!({
        "baseCurrency": crate::region::base_currency(conn),
        "account": { "id": id, "code": code, "name": name, "type": kind },
        "normalSide": if sign == 1 { "debit" } else { "credit" },
        "from": from,
        "to": to,
        "openingBalance": money(&d_mul(opening, sign_decimal)?),
        "totalDebit": money(&total_debit),
        "totalCredit": money(&total_credit),
        "closingBalance": money(&running),
        "rows": out,
    }))
}

// ── Aging by party ────────────────────────────────────────────────────────
//
// `getAgingByParty`: the same open items the AR / AP aging cards bucket
// (`accounting_reports::list_open_items`), grouped per party and sorted by
// total descending (stable, so equal totals keep the open-item order).

fn aging_buckets(value: &Value) -> Value {
    json!({
        "buckets": value["buckets"].clone(),
        "counts": value["counts"].clone(),
        "total": value["total"].clone(),
    })
}

pub(super) fn aging_by_party(
    conn: &Connection,
    _now: i64,
    payload: &Value,
) -> Result<Value, ReportError> {
    let kind = text(payload, "kind");
    let as_of = integer(payload, "asOf");
    let spec = if kind == "ap" {
        &crate::accounting_reports::AP_SPEC
    } else {
        &crate::accounting_reports::AR_SPEC
    };
    let doc_type = if kind == "ap" {
        "vendor_bill"
    } else {
        "sales_invoice"
    };
    let open = crate::accounting_reports::list_open_items(conn, spec, as_of)?;

    let mut groups: Vec<(String, String, Vec<usize>)> = Vec::new();
    let mut group_of: HashMap<&str, usize> = HashMap::new();
    for (index, item) in open.iter().enumerate() {
        match group_of.get(item.party_id.as_str()) {
            Some(&position) => groups[position].2.push(index),
            None => {
                group_of.insert(&item.party_id, groups.len());
                groups.push((item.party_id.clone(), item.party_name.clone(), vec![index]));
            }
        }
    }

    struct PartyRow {
        party_id: String,
        party_name: String,
        subtotal: Value,
        total: Decimal,
        items: Vec<Value>,
    }
    let mut parties: Vec<PartyRow> = Vec::new();
    for (party_id, party_name, indexes) in groups {
        let items: Vec<&crate::accounting_reports::OpenItem> =
            indexes.iter().map(|index| &open[*index]).collect();
        let subset: Vec<crate::accounting_reports::OpenItem> = indexes
            .iter()
            .map(|index| crate::accounting_reports::OpenItem {
                doc_id: open[*index].doc_id.clone(),
                document_number: open[*index].document_number.clone(),
                party_id: open[*index].party_id.clone(),
                party_name: open[*index].party_name.clone(),
                due_at_utc: open[*index].due_at_utc,
                open: open[*index].open,
            })
            .collect();
        let subtotal = crate::accounting_reports::build_aging_report(conn, as_of, &subset)?;
        let total = subtotal["total"]
            .as_str()
            .and_then(|text| parse_decimal(text).ok())
            .unwrap_or(Decimal::ZERO);
        let item_rows: Vec<Value> = items
            .iter()
            .map(|item| {
                json!({
                    "docId": item.doc_id,
                    "docType": doc_type,
                    "documentNumber": item.document_number,
                    "dueAtUtc": item.due_at_utc,
                    "open": money(&item.open),
                    "bucket": crate::accounting_reports::aging_bucket_for(as_of, item.due_at_utc),
                })
            })
            .collect();
        parties.push(PartyRow {
            party_id,
            party_name,
            subtotal: aging_buckets(&subtotal),
            total,
            items: item_rows,
        });
    }
    parties.sort_by(|left, right| right.total.cmp(&left.total));

    let mut party_rows = Vec::new();
    for party in &parties {
        let mut row = aging_buckets(&party.subtotal);
        let mut ordered = serde_json::Map::new();
        ordered.insert("partyId".to_string(), Value::String(party.party_id.clone()));
        ordered.insert(
            "partyName".to_string(),
            Value::String(party.party_name.clone()),
        );
        ordered.insert("buckets".to_string(), row["buckets"].take());
        ordered.insert("counts".to_string(), row["counts"].take());
        ordered.insert("total".to_string(), row["total"].take());
        ordered.insert("items".to_string(), Value::Array(party.items.clone()));
        party_rows.push(Value::Object(ordered));
    }

    let totals = crate::accounting_reports::build_aging_report(conn, as_of, &open)?;
    Ok(json!({
        "kind": kind,
        "asOf": as_of,
        "baseCurrency": crate::region::base_currency(conn),
        "parties": party_rows,
        "totals": {
            "asOf": totals["asOf"],
            "baseCurrency": crate::region::base_currency(conn),
            "buckets": totals["buckets"],
            "counts": totals["counts"],
            "total": totals["total"],
        },
    }))
}

// ── Dashboard ─────────────────────────────────────────────────────────────

fn balance_of(
    conn: &Connection,
    accounts: &[Account],
    code: &str,
    to: i64,
) -> Result<Decimal, ReportError> {
    let Some(account) = accounts.iter().find(|account| account.code == code) else {
        return Ok(Decimal::ZERO);
    };
    let mut statement = conn.prepare(
        "SELECT l.debit, l.credit, l.currency_code, l.fx_rate_locked
         FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
         WHERE l.account_id = ? AND e.deleted_at IS NULL AND e.ts_utc <= ?",
    )?;
    let rows = statement.query_map(params![account.id, day_end(to)], |row| {
        Ok(LineRow {
            entry_id: String::new(),
            ts_utc: 0,
            account_id: String::new(),
            debit: row.get(0)?,
            credit: row.get(1)?,
            currency_code: row.get(2)?,
            fx_rate_locked: row.get(3)?,
        })
    })?;
    let base = crate::region::base_currency(conn);
    let mut total = Decimal::ZERO;
    for row in rows {
        total = d_add(total, net_of(&base, &row?)?)?;
    }
    Ok(total)
}

fn inventory_value(conn: &Connection) -> Result<Decimal, ReportError> {
    let mut statement = conn.prepare("SELECT qty, avg_cost FROM stock_levels")?;
    let rows = statement.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut total = Decimal::ZERO;
    for row in rows {
        let (qty, avg_cost) = row?;
        total = d_add(
            total,
            d_mul(parse_decimal(&qty)?, parse_decimal(&avg_cost)?)?,
        )?;
    }
    Ok(total)
}

pub(super) fn dashboard_summary(
    conn: &Connection,
    now: i64,
    payload: &Value,
) -> Result<Value, ReportError> {
    let from = integer(payload, "from");
    let to = integer(payload, "to");
    let accounts = load_accounts(conn)?;

    let granularity = auto_granularity(from, to);
    let buckets = enumerate_buckets(from, to, granularity);
    let mut revenue_by_key: Vec<(String, Decimal)> = Vec::new();
    let mut expense_by_key: Vec<(String, Decimal)> = Vec::new();
    let base = crate::region::base_currency(conn);
    let mut nets = AccountNets::default();
    for line in &lines_in_range(conn, Some(from), to)? {
        nets.add(&base, line)?;
        let Some(account) = find_account(&accounts, &line.account_id) else {
            continue;
        };
        let Some(section) = pl_section_of(account) else {
            continue;
        };
        let key = listed_key(&buckets, line.ts_utc, granularity);
        let amount = pl_amount(section, net_of(&base, line)?);
        match section {
            PlSection::Revenue => match revenue_by_key.iter().position(|(k, _)| k == &key) {
                Some(index) => revenue_by_key[index].1 = d_add(revenue_by_key[index].1, amount)?,
                None => revenue_by_key.push((key, amount)),
            },
            PlSection::SalesReturns => match revenue_by_key.iter().position(|(k, _)| k == &key) {
                Some(index) => revenue_by_key[index].1 = d_sub(revenue_by_key[index].1, amount)?,
                None => revenue_by_key.push((key, Decimal::ZERO - amount)),
            },
            _ => match expense_by_key.iter().position(|(k, _)| k == &key) {
                Some(index) => expense_by_key[index].1 = d_add(expense_by_key[index].1, amount)?,
                None => expense_by_key.push((key, amount)),
            },
        }
    }
    let pl = profit_loss_from(conn, from, to, &nets.0, None)?;
    let mut series = Vec::new();
    for bucket in &buckets {
        let revenue = revenue_by_key
            .iter()
            .find(|(key, _)| key == &bucket.key)
            .map(|(_, value)| *value)
            .unwrap_or(Decimal::ZERO);
        let expenses = expense_by_key
            .iter()
            .find(|(key, _)| key == &bucket.key)
            .map(|(_, value)| *value)
            .unwrap_or(Decimal::ZERO);
        series.push(json!({
            "key": bucket.key,
            "from": bucket.from,
            "to": bucket.to,
            "revenue": money(&revenue),
            "expenses": money(&expenses),
            "netProfit": money(&d_sub(revenue, expenses)?),
        }));
    }

    ensure_cash(conn, now)?;
    let mut cash_rows: Vec<(String, String)> = Vec::new();
    {
        let mut statement = conn.prepare(
            "SELECT a.code, c.kind FROM cash_accounts c JOIN chart_of_accounts a ON a.id = c.account_id
             ORDER BY a.code ASC",
        )?;
        let rows = statement.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            cash_rows.push(row?);
        }
    }
    let mut cash = Decimal::ZERO;
    let mut bank = Decimal::ZERO;
    for (code, kind) in cash_rows {
        let balance = balance_of(conn, &accounts, &code, to)?;
        if kind == "cash" {
            cash = d_add(cash, balance)?;
        } else {
            bank = d_add(bank, balance)?;
        }
    }

    Ok(json!({
        "baseCurrency": crate::region::base_currency(conn),
        "from": from,
        "to": to,
        "revenue": pl["totals"]["revenue"],
        "salesReturns": pl["totals"]["salesReturns"],
        "netRevenue": pl["totals"]["netRevenue"],
        "cogs": pl["totals"]["cogs"],
        "grossProfit": pl["totals"]["grossProfit"],
        "operatingExpenses": pl["totals"]["expenses"],
        "netProfit": pl["totals"]["netProfit"],
        "ar": crate::commerce::ar_agings(conn, to)?,
        "ap": crate::commerce::ap_agings(conn, to)?,
        "cash": { "cash": money(&cash), "bank": money(&bank), "total": money(&d_add(cash, bank)?) },
        "inventoryValue": money(&inventory_value(conn)?),
        "granularity": match granularity {
            Granularity::Day => "day",
            Granularity::Week => "week",
            Granularity::Month => "month",
        },
        "series": series,
    }))
}
