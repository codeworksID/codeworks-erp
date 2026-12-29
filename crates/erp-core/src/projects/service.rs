//! Shared projects service: a port of `src/main/projects/service.ts`.
//!
//! Money is Decimal at 4 dp, percentages 2 dp half-up; every write is
//! audited with the same entity/action the TypeScript uses.

use std::str::FromStr;

use rusqlite::{params, Connection, OptionalExtension, Transaction};
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Value};

use crate::accounting::{memo_text, require_system_account, LedgerError};
use crate::audit::{self, Entry};
use crate::bank;
use crate::commerce::{self, BaseGlLine, BaseJournalInput, GlSide};
use crate::inventory;
use crate::jsfmt::{js_number_to_string, js_trim, round_significant, to_fixed};
use crate::localtime;
use crate::money::money;
use crate::party_summary;
use crate::sales;
use crate::stock_lots;

pub(crate) const COST_CATEGORIES: [&str; 5] =
    ["material", "labour", "subcontract", "equipment", "overhead"];
pub(crate) const TERMIN_ITEM_SKU: &str = "PROJ-TERMIN";
pub(crate) const PROJECT_COST_ACCOUNT: &str = "5150";
const PROJECT_KINDS: [&str; 2] = ["services", "construction"];
const BILLING_TYPES: [&str; 3] = ["fixed", "time", "retainer"];
const PROJECT_STATUSES: [&str; 3] = ["active", "completed", "cancelled"];
const TASK_STATUSES: [&str; 3] = ["todo", "doing", "done"];

/// Anything a project handler can refuse with.
pub(crate) enum Failure {
    Plain(String),
    Code(&'static str, String),
    Ledger(LedgerError),
}

pub(crate) type PResult<T> = Result<T, Failure>;

impl Failure {
    pub(crate) fn invalid(message: impl Into<String>) -> Failure {
        Failure::Code("PROJECT_INVALID_INPUT", message.into())
    }

    pub(crate) fn not_found(message: impl Into<String>) -> Failure {
        Failure::Code("PROJECT_NOT_FOUND", message.into())
    }

    pub(crate) fn conflict(message: impl Into<String>) -> Failure {
        Failure::Code("PROJECT_CONFLICT", message.into())
    }

    pub(crate) fn message(&self) -> String {
        match self {
            Failure::Plain(message) => message.clone(),
            Failure::Code(_, message) => message.clone(),
            Failure::Ledger(error) => error.to_string(),
        }
    }

    pub(crate) fn envelope(self) -> Value {
        match &self {
            Failure::Code(code, message) => {
                json!({ "ok": false, "code": code, "message": message })
            }
            Failure::Ledger(LedgerError::Inactive(_) | LedgerError::NotFound(_)) => {
                json!({ "ok": false, "code": "ACCOUNT_INVALID", "message": self.message() })
            }
            Failure::Ledger(LedgerError::PeriodClosed { .. }) => {
                json!({ "ok": false, "code": "PERIOD_CLOSED", "message": self.message() })
            }
            Failure::Ledger(_) => crate::guard::internal_error(&self.message()),
            Failure::Plain(message) => {
                if let Some(code) = stock_lots::code_from_message(message) {
                    json!({ "ok": false, "code": code, "message": message })
                } else {
                    crate::guard::internal_error(message)
                }
            }
        }
    }
}

impl From<rusqlite::Error> for Failure {
    fn from(error: rusqlite::Error) -> Failure {
        Failure::Plain(sales::sqlite_message(&error))
    }
}

impl From<crate::error::CoreError> for Failure {
    fn from(error: crate::error::CoreError) -> Failure {
        Failure::Plain(error.to_string())
    }
}

impl From<LedgerError> for Failure {
    fn from(error: LedgerError) -> Failure {
        Failure::Ledger(error)
    }
}

impl From<inventory::InvError> for Failure {
    fn from(error: inventory::InvError) -> Failure {
        Failure::Plain(error.message().to_string())
    }
}

impl From<stock_lots::StockLotError> for Failure {
    fn from(error: stock_lots::StockLotError) -> Failure {
        match error.code() {
            Some(code) => Failure::Code(code, error.message()),
            None => Failure::Plain(error.message()),
        }
    }
}

fn sales_failure(error: sales::Failure) -> Failure {
    Failure::Plain(error.to_string())
}

// ── Decimal helpers ─────────────────────────────────────────────────────

fn overflow() -> Failure {
    Failure::Plain("[DecimalError] overflow".to_string())
}

pub(crate) fn add20(a: Decimal, b: Decimal) -> PResult<Decimal> {
    a.checked_add(b)
        .map(|value| round_significant(&value, 20))
        .ok_or_else(overflow)
}

pub(crate) fn sub20(a: Decimal, b: Decimal) -> PResult<Decimal> {
    a.checked_sub(b)
        .map(|value| round_significant(&value, 20))
        .ok_or_else(overflow)
}

pub(crate) fn mul20(a: Decimal, b: Decimal) -> PResult<Decimal> {
    a.checked_mul(b)
        .map(|value| round_significant(&value, 20))
        .ok_or_else(overflow)
}

pub(crate) fn div20(a: Decimal, b: Decimal) -> PResult<Decimal> {
    a.checked_div(b)
        .map(|value| round_significant(&value, 20))
        .ok_or_else(overflow)
}

pub(crate) fn round2(value: Decimal) -> Decimal {
    value.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
}

pub(crate) fn round0(value: Decimal) -> Decimal {
    value.round_dp_with_strategy(0, RoundingStrategy::MidpointAwayFromZero)
}

pub(crate) fn fixed2(value: Decimal) -> String {
    to_fixed(&round2(value), 2)
}

pub(crate) fn canonical(value: &Decimal) -> String {
    value.normalize().to_string()
}

pub(crate) fn parse_decimal(value: &str) -> Option<Decimal> {
    Decimal::from_str(value).ok()
}

pub(crate) fn decimal_from_number(
    value: f64, // REAL: src/main/projects/service.ts:307
) -> Decimal {
    parse_decimal(&js_number_to_string(value)).unwrap_or(Decimal::ZERO)
}

/// `dec(value, field, { allowZero, max })`.
pub(crate) fn dec(
    value: &str,
    field: &str,
    allow_zero: bool,
    max: Option<Decimal>,
) -> PResult<Decimal> {
    let Some(parsed) = parse_decimal(value) else {
        return Err(Failure::invalid(format!("invalid_{field}: {value}")));
    };
    if parsed.is_sign_negative() || (!allow_zero && parsed.is_zero()) {
        return Err(Failure::invalid(format!("invalid_{field}: {value}")));
    }
    if let Some(maximum) = max {
        if parsed > maximum {
            return Err(Failure::invalid(format!("invalid_{field}: {value}")));
        }
    }
    Ok(parsed)
}

// ── Row & summary ───────────────────────────────────────────────────────

pub(crate) struct ProjectRow {
    pub id: String,
    pub code: String,
    pub name: String,
    pub kind: String,
    pub customer_id: String,
    pub customer_name: String,
    pub status: String,
    pub contract_value: String,
    pub retention_pct: String,
    pub tax_rate: String,
    pub billing_type: String,
    pub retainer_amount: String,
    pub down_payment_pct: String,
    pub withholding_rate: String,
    pub start_date: Option<i64>,
    pub end_date: Option<i64>,
    pub notes: Option<String>,
}

const PROJECT_SELECT: &str = "SELECT p.id, p.code, p.name, p.kind, p.customer_id, \
     c.name AS customer_name, p.status, p.contract_value, p.retention_pct, p.tax_rate, \
     p.billing_type, p.retainer_amount, p.down_payment_pct, p.withholding_rate, p.start_date, \
     p.end_date, p.notes FROM projects p JOIN customers c ON c.id = p.customer_id";

fn read_row_from(row: &rusqlite::Row<'_>) -> rusqlite::Result<ProjectRow> {
    Ok(ProjectRow {
        id: row.get(0)?,
        code: row.get(1)?,
        name: row.get(2)?,
        kind: row.get(3)?,
        customer_id: row.get(4)?,
        customer_name: row.get(5)?,
        status: row.get(6)?,
        contract_value: row.get(7)?,
        retention_pct: row.get(8)?,
        tax_rate: row.get(9)?,
        billing_type: row.get(10)?,
        retainer_amount: row.get(11)?,
        down_payment_pct: row.get(12)?,
        withholding_rate: row.get(13)?,
        start_date: row.get(14)?,
        end_date: row.get(15)?,
        notes: row.get(16)?,
    })
}

pub(crate) fn read_row(conn: &Connection, id: &str) -> PResult<ProjectRow> {
    conn.query_row(
        &format!("{PROJECT_SELECT} WHERE p.id = ?"),
        params![id],
        read_row_from,
    )
    .optional()?
    .ok_or_else(|| Failure::not_found(format!("project_not_found: {id}")))
}

pub(crate) fn kind_of(row: &ProjectRow) -> &'static str {
    if row.kind == "construction" {
        "construction"
    } else {
        "services"
    }
}

pub(crate) fn require_kind(row: &ProjectRow, kind: &str) -> PResult<()> {
    let actual = kind_of(row);
    if actual != kind {
        return Err(Failure::invalid(format!("project_is_{actual}")));
    }
    Ok(())
}

pub(crate) fn require_active(row: &ProjectRow) -> PResult<()> {
    if row.status != "active" {
        return Err(Failure::conflict("project_not_active"));
    }
    Ok(())
}

pub(crate) struct BillingTotals {
    pub(crate) gross: Decimal,
    pub(crate) retention_held: Decimal,
    pub(crate) dp_billed: Decimal,
    pub(crate) dp_recovered: Decimal,
}

pub(crate) fn billing_totals(conn: &Connection, project_id: &str) -> PResult<BillingTotals> {
    let mut statement = conn.prepare(
        "SELECT b.kind, b.gross, b.retention, b.dp_recovery FROM project_billings b \
         JOIN sales_invoices i ON i.id = b.invoice_id \
         WHERE b.project_id = ? AND i.deleted_at IS NULL AND i.status <> 'void'",
    )?;
    let rows = statement.query_map(params![project_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
        ))
    })?;
    let mut totals = BillingTotals {
        gross: Decimal::ZERO,
        retention_held: Decimal::ZERO,
        dp_billed: Decimal::ZERO,
        dp_recovered: Decimal::ZERO,
    };
    for row in rows {
        let (kind, gross, retention, dp_recovery) = row?;
        let gross = parse_decimal(&gross).ok_or_else(overflow)?;
        match kind.as_str() {
            "retention" => totals.retention_held = sub20(totals.retention_held, gross)?,
            "down_payment" => totals.dp_billed = add20(totals.dp_billed, gross)?,
            "progress" => {
                totals.gross = add20(totals.gross, gross)?;
                let retention = parse_decimal(&retention).ok_or_else(overflow)?;
                let dp_recovery = parse_decimal(&dp_recovery).ok_or_else(overflow)?;
                totals.retention_held = add20(totals.retention_held, retention)?;
                totals.dp_recovered = add20(totals.dp_recovered, dp_recovery)?;
            }
            _ => {}
        }
    }
    Ok(totals)
}

pub(crate) fn change_order_totals(
    conn: &Connection,
    project_id: &str,
) -> PResult<(Decimal, Decimal)> {
    let mut statement = conn
        .prepare("SELECT amount, budget_amount FROM project_change_orders WHERE project_id = ?")?;
    let rows = statement.query_map(params![project_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut amount = Decimal::ZERO;
    let mut budget = Decimal::ZERO;
    for row in rows {
        let (row_amount, row_budget) = row?;
        amount = add20(amount, parse_decimal(&row_amount).ok_or_else(overflow)?)?;
        budget = add20(budget, parse_decimal(&row_budget).ok_or_else(overflow)?)?;
    }
    Ok((amount, budget))
}

pub(crate) fn contract_total(conn: &Connection, row: &ProjectRow) -> PResult<Decimal> {
    let base = parse_decimal(&row.contract_value).ok_or_else(overflow)?;
    let (amount, _) = change_order_totals(conn, &row.id)?;
    add20(base, amount)
}

fn budget_lines_total(conn: &Connection, project_id: &str) -> PResult<Decimal> {
    let mut statement =
        conn.prepare("SELECT amount FROM project_budget_lines WHERE project_id = ?")?;
    let rows = statement.query_map(params![project_id], |row| row.get::<_, String>(0))?;
    let mut total = Decimal::ZERO;
    for row in rows {
        total = add20(total, parse_decimal(&row?).ok_or_else(overflow)?)?;
    }
    Ok(total)
}

pub(crate) fn labour_cost_of(conn: &Connection, project_id: &str) -> PResult<Decimal> {
    let mut statement = conn.prepare(
        "SELECT t.hours, m.cost_rate FROM project_time t \
         JOIN project_members m ON m.id = t.member_id WHERE t.project_id = ?",
    )?;
    let rows = statement.query_map(params![project_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut total = Decimal::ZERO;
    for row in rows {
        let (hours, rate) = row?;
        let hours = parse_decimal(&hours).ok_or_else(overflow)?;
        let rate = parse_decimal(&rate).ok_or_else(overflow)?;
        total = add20(total, mul20(hours, rate)?)?;
    }
    Ok(total)
}

fn profit_of(conn: &Connection, project_id: &str) -> PResult<(Decimal, Decimal)> {
    let mut statement = conn.prepare(
        "WITH docs AS (SELECT doc_type, doc_id FROM project_documents WHERE project_id = ?), \
         refs AS ( \
           SELECT 'sales_invoice' AS t, doc_id AS id FROM docs WHERE doc_type = 'sales_invoice' \
           UNION ALL SELECT 'vendor_bill', doc_id FROM docs WHERE doc_type = 'vendor_bill' \
           UNION ALL SELECT 'sales_credit_note', n.id FROM sales_credit_notes n \
             JOIN docs d ON d.doc_type = 'sales_invoice' AND d.doc_id = n.invoice_id \
           UNION ALL SELECT 'purchase_debit_note', n.id FROM purchase_debit_notes n \
             JOIN docs d ON d.doc_type = 'vendor_bill' AND d.doc_id = n.bill_id \
           UNION ALL SELECT 'payment_received', p.id FROM payments_received p \
             JOIN docs d ON d.doc_type = 'sales_invoice' AND d.doc_id = p.applied_to_invoice_id \
           UNION ALL SELECT 'project_cost', c.id FROM project_costs c WHERE c.project_id = ? \
         ) \
         SELECT a.type, a.code, r.t AS ref_type, \
                SUM(CAST(l.debit AS REAL) - CAST(l.credit AS REAL)) AS net \
         FROM refs r \
         JOIN journal_entries e ON e.ref_id = r.id AND (e.ref_type = r.t OR e.ref_type = r.t || '_void') \
           AND e.deleted_at IS NULL \
         JOIN journal_entry_lines l ON l.journal_entry_id = e.id \
         JOIN chart_of_accounts a ON a.id = l.account_id \
         GROUP BY a.type, a.code, r.t",
    )?;
    let rows = statement.query_map(params![project_id, project_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, f64>(3)?, // REAL: src/main/projects/service.ts:290
        ))
    })?;
    let mut revenue = Decimal::ZERO;
    let mut costs = Decimal::ZERO;
    for row in rows {
        let (account_type, code, ref_type, net) = row?;
        // REAL: src/main/projects/service.ts:290
        let net = decimal_from_number(net);
        if account_type == "revenue" {
            revenue = sub20(revenue, net)?;
        } else if account_type == "expense"
            || (code == "1300" && (ref_type == "vendor_bill" || ref_type == "purchase_debit_note"))
        {
            costs = add20(costs, net)?;
        }
    }
    Ok((revenue, costs))
}

pub(crate) fn to_summary(conn: &Connection, row: &ProjectRow) -> PResult<Value> {
    let totals = billing_totals(conn, &row.id)?;
    let (co_amount, co_budget) = change_order_totals(conn, &row.id)?;
    let contract = add20(
        parse_decimal(&row.contract_value).ok_or_else(overflow)?,
        co_amount,
    )?;
    let (revenue, costs) = profit_of(conn, &row.id)?;
    let labour = labour_cost_of(conn, &row.id)?;
    let (tasks_total, tasks_done): (i64, Option<i64>) = conn.query_row(
        "SELECT COUNT(*) AS n, SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done \
         FROM project_tasks WHERE project_id = ?",
        params![row.id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let status = if PROJECT_STATUSES.contains(&row.status.as_str()) {
        row.status.clone()
    } else {
        "active".to_string()
    };
    let billing_type = if BILLING_TYPES.contains(&row.billing_type.as_str()) {
        row.billing_type.clone()
    } else {
        "fixed".to_string()
    };
    let billed_pct = if contract.is_zero() {
        "0.00".to_string()
    } else {
        fixed2(mul20(div20(totals.gross, contract)?, Decimal::from(100))?)
    };
    let change_orders_total = co_amount;
    Ok(json!({
        "id": row.id,
        "code": row.code,
        "name": row.name,
        "kind": kind_of(row),
        "customerId": row.customer_id,
        "customerName": row.customer_name,
        "status": status,
        "contractValue": money(&parse_decimal(&row.contract_value).ok_or_else(overflow)?),
        "changeOrdersTotal": money(&change_orders_total),
        "contractTotal": money(&contract),
        "retentionPct": row.retention_pct,
        "taxRate": row.tax_rate,
        "billingType": billing_type,
        "retainerAmount": money(&parse_decimal(&row.retainer_amount).ok_or_else(overflow)?),
        "downPaymentPct": row.down_payment_pct,
        "withholdingRate": row.withholding_rate,
        "startDate": row.start_date,
        "endDate": row.end_date,
        "notes": row.notes,
        "billedGross": money(&totals.gross),
        "billedPct": billed_pct,
        "retentionHeld": money(&totals.retention_held),
        "downPaymentBilled": money(&totals.dp_billed),
        "downPaymentOutstanding": money(&sub20(totals.dp_billed, totals.dp_recovered)?),
        "budgetTotal": money(&add20(budget_lines_total(conn, &row.id)?, co_budget)?),
        "tasksDone": tasks_done.unwrap_or(0),
        "tasksTotal": tasks_total,
        "revenue": money(&revenue),
        "costs": money(&costs),
        "labourCost": money(&labour),
        "profit": money(&sub20(sub20(revenue, costs)?, labour)?),
    }))
}

// ── List / create / update ──────────────────────────────────────────────

pub(crate) fn list_projects(conn: &Connection, payload: &Value, _now: i64) -> PResult<Value> {
    let kind = payload.get("kind").and_then(Value::as_str);
    let sql = match kind {
        Some(_) => format!("{PROJECT_SELECT} WHERE p.kind = ? ORDER BY p.code ASC"),
        None => format!("{PROJECT_SELECT} ORDER BY p.code ASC"),
    };
    let mut statement = conn.prepare(&sql)?;
    let rows: Vec<ProjectRow> = match kind {
        Some(kind) => statement
            .query_map(params![kind], read_row_from)?
            .collect::<Result<Vec<_>, _>>()?,
        None => statement
            .query_map([], read_row_from)?
            .collect::<Result<Vec<_>, _>>()?,
    };
    let mut projects = Vec::new();
    for row in rows {
        projects.push(to_summary(conn, &row)?);
    }
    Ok(json!({ "ok": true, "projects": projects }))
}

fn next_code(conn: &Connection, kind: &str) -> PResult<String> {
    let prefix = if kind == "construction" {
        "KON-"
    } else {
        "PRJ-"
    };
    let mut statement = conn.prepare("SELECT code FROM projects WHERE code LIKE ?")?;
    let rows = statement.query_map(params![format!("{prefix}%")], |row| row.get::<_, String>(0))?;
    let mut max = 0i64;
    for row in rows {
        let code = row?;
        let suffix = code.chars().skip(4).collect::<String>();
        let parsed = suffix.parse::<i64>().unwrap_or(0);
        max = max.max(parsed);
    }
    Ok(format!("{prefix}{:04}", max + 1))
}

fn require_customer(conn: &Connection, customer_id: &str) -> PResult<()> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM customers WHERE id = ? AND deleted_at IS NULL",
            params![customer_id],
            |row| row.get(0),
        )
        .optional()?;
    if found.is_none() {
        return Err(Failure::invalid(format!(
            "customer_not_found: {customer_id}"
        )));
    }
    Ok(())
}

fn opt_str(payload: &Value, key: &str) -> Option<String> {
    payload.get(key).and_then(Value::as_str).map(str::to_string)
}

fn opt_i64(payload: &Value, key: &str) -> Option<i64> {
    payload.get(key).and_then(Value::as_i64)
}

fn has(payload: &Value, key: &str) -> bool {
    payload.get(key).is_some()
}

fn pct_field(payload: &Value, key: &str, field: &str, previous: &str) -> PResult<String> {
    match payload.get(key) {
        None => Ok(previous.to_string()),
        Some(Value::String(value)) => {
            let parsed = dec(value, field, true, Some(Decimal::from(100)))?;
            Ok(fixed2(parsed))
        }
        Some(_) => Err(Failure::invalid(format!("invalid_{field}: <non-string>"))),
    }
}

pub(crate) fn create_project(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let kind = opt_str(payload, "kind").unwrap_or_else(|| "services".to_string());
    if !PROJECT_KINDS.contains(&kind.as_str()) {
        return Err(Failure::invalid(format!("invalid_kind: {kind}")));
    }
    let name = js_trim(&opt_str(payload, "name").unwrap_or_default()).to_string();
    if name.is_empty() {
        return Err(Failure::invalid("name_required"));
    }
    let customer_id = opt_str(payload, "customerId").unwrap_or_default();
    require_customer(conn, &customer_id)?;
    let contract = dec(
        &opt_str(payload, "contractValue").unwrap_or_default(),
        "contract_value",
        true,
        None,
    )?;
    let retention = dec(
        &opt_str(payload, "retentionPct").unwrap_or_else(|| "0".to_string()),
        "retention_pct",
        true,
        Some(Decimal::from(100)),
    )?;
    let billing_type = opt_str(payload, "billingType").unwrap_or_else(|| "fixed".to_string());
    if !BILLING_TYPES.contains(&billing_type.as_str()) {
        return Err(Failure::invalid(format!(
            "invalid_billing_type: {billing_type}"
        )));
    }
    let id = nanoid::nanoid!();
    let code = next_code(conn, &kind)?;
    let tax_rate = opt_str(payload, "taxRate").unwrap_or_else(|| "11".to_string());
    let retainer = dec(
        &opt_str(payload, "retainerAmount").unwrap_or_else(|| "0".to_string()),
        "retainer_amount",
        true,
        None,
    )?;
    let down_payment = dec(
        &opt_str(payload, "downPaymentPct").unwrap_or_else(|| "0".to_string()),
        "down_payment_pct",
        true,
        Some(Decimal::from(100)),
    )?;
    let withholding = dec(
        &opt_str(payload, "withholdingRate").unwrap_or_else(|| "0".to_string()),
        "withholding_rate",
        true,
        Some(Decimal::from(100)),
    )?;
    let notes = opt_str(payload, "notes")
        .map(|value| js_trim(&value).to_string())
        .filter(|value| !value.is_empty());
    conn.execute(
        "INSERT INTO projects (id, code, name, kind, customer_id, status, contract_value, \
         retention_pct, tax_rate, billing_type, retainer_amount, down_payment_pct, \
         withholding_rate, start_date, end_date, notes, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            id,
            code,
            name,
            kind,
            customer_id,
            money(&contract),
            fixed2(retention),
            tax_rate,
            if kind == "services" {
                billing_type
            } else {
                "fixed".to_string()
            },
            money(&retainer),
            fixed2(down_payment),
            fixed2(withholding),
            opt_i64(payload, "startDate"),
            opt_i64(payload, "endDate"),
            notes,
            now,
            now
        ],
    )?;
    let created = to_summary(conn, &read_row(conn, &id)?)?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "project",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(created.clone()),
        },
    )
    .map_err(|error| Failure::Plain(error.to_string()))?;
    Ok(json!({ "ok": true, "project": created }))
}

pub(crate) fn update_project(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let id = opt_str(payload, "id").unwrap_or_default();
    let before = read_row(conn, &id)?;
    let name = match payload.get("name") {
        None => before.name.clone(),
        Some(Value::String(value)) => js_trim(value).to_string(),
        Some(_) => return Err(Failure::invalid("invalid_name: <non-string>")),
    };
    if name.is_empty() {
        return Err(Failure::invalid("name_required"));
    }
    let contract = match payload.get("contractValue") {
        None => parse_decimal(&before.contract_value).ok_or_else(overflow)?,
        Some(Value::String(value)) => dec(value, "contract_value", true, None)?,
        Some(_) => return Err(Failure::invalid("invalid_contract_value: <non-string>")),
    };
    let (co_amount, _) = change_order_totals(conn, &id)?;
    let totals = billing_totals(conn, &id)?;
    if sub20(add20(contract, co_amount)?, totals.gross)?.is_sign_negative() {
        return Err(Failure::conflict("contract_below_billed"));
    }
    let status = match opt_str(payload, "status") {
        Some(status) => {
            if !PROJECT_STATUSES.contains(&status.as_str()) {
                return Err(Failure::invalid(format!("invalid_status: {status}")));
            }
            status
        }
        None => before.status.clone(),
    };
    if let Some(billing_type) = opt_str(payload, "billingType") {
        if !BILLING_TYPES.contains(&billing_type.as_str()) {
            return Err(Failure::invalid(format!(
                "invalid_billing_type: {billing_type}"
            )));
        }
    }
    let billing_type = if kind_of(&before) == "services" {
        opt_str(payload, "billingType").unwrap_or_else(|| before.billing_type.clone())
    } else {
        "fixed".to_string()
    };
    let retention = pct_field(
        payload,
        "retentionPct",
        "retention_pct",
        &before.retention_pct,
    )?;
    let down_payment = pct_field(
        payload,
        "downPaymentPct",
        "down_payment_pct",
        &before.down_payment_pct,
    )?;
    let withholding = pct_field(
        payload,
        "withholdingRate",
        "withholding_rate",
        &before.withholding_rate,
    )?;
    let tax_rate = opt_str(payload, "taxRate").unwrap_or_else(|| before.tax_rate.clone());
    let retainer = match payload.get("retainerAmount") {
        None => before.retainer_amount.clone(),
        Some(Value::String(value)) => money(&dec(value, "retainer_amount", true, None)?),
        Some(_) => return Err(Failure::invalid("invalid_retainer_amount: <non-string>")),
    };
    let start_date = if has(payload, "startDate") {
        match payload.get("startDate") {
            Some(Value::Null) | None => None,
            Some(value) => value.as_i64(),
        }
    } else {
        before.start_date
    };
    let end_date = if has(payload, "endDate") {
        match payload.get("endDate") {
            Some(Value::Null) | None => None,
            Some(value) => value.as_i64(),
        }
    } else {
        before.end_date
    };
    let notes = if has(payload, "notes") {
        match payload.get("notes") {
            Some(Value::String(value)) => {
                let trimmed = js_trim(value).to_string();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed)
                }
            }
            _ => None,
        }
    } else {
        before.notes.clone()
    };
    conn.execute(
        "UPDATE projects SET name = ?, status = ?, contract_value = ?, retention_pct = ?, \
         tax_rate = ?, billing_type = ?, retainer_amount = ?, down_payment_pct = ?, \
         withholding_rate = ?, start_date = ?, end_date = ?, notes = ?, updated_at = ? \
         WHERE id = ?",
        params![
            name,
            status,
            money(&contract),
            retention,
            tax_rate,
            billing_type,
            retainer,
            down_payment,
            withholding,
            start_date,
            end_date,
            notes,
            now,
            id
        ],
    )?;
    let after = to_summary(conn, &read_row(conn, &id)?)?;
    let before_summary = to_summary(conn, &before)?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "project",
            entity_id: &id,
            action: "update",
            before: Some(before_summary),
            after: Some(after.clone()),
        },
    )
    .map_err(|error| Failure::Plain(error.to_string()))?;
    Ok(json!({ "ok": true, "project": after }))
}

// ── Detail ──────────────────────────────────────────────────────────────

type InvoiceDocRow = (
    String,
    String,
    Option<String>,
    String,
    String,
    Option<i64>,
    String,
    String,
    Option<String>,
    f64, // REAL: src/main/projects/service.ts:610
);

type BillDocRow = (
    String,
    String,
    Option<String>,
    String,
    String,
    Option<i64>,
    String,
    String,
    Option<String>,
    Option<f64>, // REAL: src/main/projects/service.ts:622
);

type CostRow = (
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<i64>,
    i64,
);

fn documents_of(conn: &Connection, id: &str) -> PResult<Vec<Value>> {
    let mut invoices = conn.prepare(
        "SELECT 'sales_invoice' AS doc_type, i.id, i.document_number, c.name AS party, i.status, \
                coalesce(i.issued_at_utc, i.created_at) AS date, i.subtotal, i.total, d.category, \
                (SELECT COALESCE(SUM(CAST(p.amount AS REAL)), 0) FROM payments_received p \
                   WHERE p.applied_to_invoice_id = i.id AND p.voided_at_utc IS NULL \
                     AND p.method LIKE 'withholding_%') AS withheld \
         FROM project_documents d JOIN sales_invoices i ON i.id = d.doc_id \
         JOIN customers c ON c.id = i.customer_id \
         WHERE d.project_id = ? AND d.doc_type = 'sales_invoice' AND i.deleted_at IS NULL",
    )?;
    let invoice_rows: Vec<InvoiceDocRow> = invoices
        .query_map(params![id], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
                row.get(6)?,
                row.get(7)?,
                row.get(8)?,
                row.get(9)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut bills = conn.prepare(
        "SELECT 'vendor_bill' AS doc_type, b.id, b.document_number, s.name AS party, b.status, \
                coalesce(b.issued_at_utc, b.created_at) AS date, b.subtotal, b.total, d.category, \
                NULL AS withheld \
         FROM project_documents d JOIN vendor_bills b ON b.id = d.doc_id \
         JOIN suppliers s ON s.id = b.supplier_id \
         WHERE d.project_id = ? AND d.doc_type = 'vendor_bill' AND b.deleted_at IS NULL",
    )?;
    let bill_rows: Vec<BillDocRow> = bills
        .query_map(params![id], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
                row.get(6)?,
                row.get(7)?,
                row.get(8)?,
                row.get(9)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut documents: Vec<(Option<i64>, Value)> = Vec::new();
    for row in invoice_rows {
        let (
            doc_type,
            doc_id,
            document_number,
            party,
            status,
            date,
            subtotal,
            total,
            category,
            withheld,
        ) = row;
        let invoice = if status == "posted" || status == "paid" {
            sales::read_invoice_row(conn, &doc_id).map_err(sales_failure)?
        } else {
            None
        };
        let open = match &invoice {
            Some(invoice) => {
                let settlement =
                    party_summary::invoice_settlement(conn, &doc_id, &invoice.fx_rate_locked, None)
                        .map_err(|error| Failure::Plain(error.to_string()))?;
                let total = parse_decimal(&total).ok_or_else(overflow)?;
                let open = sub20(sub20(total, settlement.paid)?, settlement.credited)?;
                Some(if open.is_sign_negative() {
                    Decimal::ZERO
                } else {
                    open
                })
            }
            None => None,
        };
        let category = category.filter(|value| COST_CATEGORIES.contains(&value.as_str()));
        documents.push((
            date,
            json!({
                "docType": doc_type,
                "docId": doc_id,
                "documentNumber": document_number,
                "partyName": party,
                "status": status,
                "date": date,
                "subtotal": subtotal,
                "total": total,
                "category": category,
                "balance": open.map(|value| money(&value)),
                "withheld": money(&decimal_from_number(withheld)),
            }),
        ));
    }
    for row in bill_rows {
        let (doc_type, doc_id, document_number, party, status, date, subtotal, total, category, _) =
            row;
        let category = category.filter(|value| COST_CATEGORIES.contains(&value.as_str()));
        documents.push((
            date,
            json!({
                "docType": doc_type,
                "docId": doc_id,
                "documentNumber": document_number,
                "partyName": party,
                "status": status,
                "date": date,
                "subtotal": subtotal,
                "total": total,
                "category": category,
                "balance": Value::Null,
                "withheld": Value::Null,
            }),
        ));
    }
    documents.sort_by_key(|(date, _)| date.unwrap_or(0));
    Ok(documents.into_iter().map(|(_, value)| value).collect())
}

pub(crate) fn billings_of(conn: &Connection, id: &str) -> PResult<Vec<Value>> {
    let mut statement = conn.prepare(
        "SELECT b.id, b.kind, b.description, b.gross, b.retention, b.dp_recovery, b.invoice_id, \
                i.document_number, i.status AS invoice_status, b.created_at \
         FROM project_billings b JOIN sales_invoices i ON i.id = b.invoice_id \
         WHERE b.project_id = ? ORDER BY b.created_at ASC, b.rowid ASC",
    )?;
    let rows = statement
        .query_map(params![id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, Option<String>>(7)?,
                row.get::<_, String>(8)?,
                row.get::<_, i64>(9)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows
        .into_iter()
        .map(
            |(
                id,
                kind,
                description,
                gross,
                retention,
                dp_recovery,
                invoice_id,
                document_number,
                invoice_status,
                created_at,
            )| {
                let kind = if matches!(
                    kind.as_str(),
                    "progress" | "retention" | "down_payment" | "time" | "retainer"
                ) {
                    kind
                } else {
                    "progress".to_string()
                };
                json!({
                    "id": id,
                    "kind": kind,
                    "description": description,
                    "gross": gross,
                    "retention": retention,
                    "dpRecovery": dp_recovery,
                    "invoiceId": invoice_id,
                    "documentNumber": document_number,
                    "invoiceStatus": invoice_status,
                    "createdAt": created_at,
                })
            },
        )
        .collect())
}

fn tasks_of(conn: &Connection, id: &str) -> PResult<Vec<Value>> {
    let mut statement = conn.prepare(
        "SELECT t.id, t.title, t.due_date, t.status, t.is_milestone, t.amount, t.invoice_id, \
                i.document_number \
         FROM project_tasks t LEFT JOIN sales_invoices i ON i.id = t.invoice_id \
         WHERE t.project_id = ? \
         ORDER BY t.sort ASC, t.due_date IS NULL, t.due_date ASC, t.rowid ASC",
    )?;
    let rows = statement
        .query_map(params![id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<i64>>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, Option<String>>(7)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows
        .into_iter()
        .map(
            |(id, title, due_date, status, is_milestone, amount, invoice_id, document_number)| {
                let status = if TASK_STATUSES.contains(&status.as_str()) {
                    status
                } else {
                    "todo".to_string()
                };
                json!({
                    "id": id,
                    "title": title,
                    "dueDate": due_date,
                    "status": status,
                    "isMilestone": is_milestone == 1,
                    "amount": amount,
                    "invoiceId": invoice_id,
                    "documentNumber": document_number,
                })
            },
        )
        .collect())
}

fn costs_of(conn: &Connection, id: &str) -> PResult<Vec<Value>> {
    let mut statement = conn.prepare(
        "SELECT c.id, c.kind, c.category, c.date, c.description, c.item_id, it.name AS item_name, \
                c.qty, c.unit_cost, c.amount, c.account_code, c.cash_account_code, c.rebillable, \
                c.invoice_id, c.voided_at, c.rowid \
         FROM project_costs c LEFT JOIN items it ON it.id = c.item_id \
         WHERE c.project_id = ?",
    )?;
    let rows = statement
        .query_map(params![id], |row| {
            let cost = (
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, Option<String>>(7)?,
                row.get::<_, Option<String>>(8)?,
                row.get::<_, String>(9)?,
                row.get::<_, String>(10)?,
                row.get::<_, Option<String>>(11)?,
                row.get::<_, i64>(12)?,
                row.get::<_, Option<String>>(13)?,
                row.get::<_, Option<i64>>(14)?,
            );
            Ok((cost.3, row.get(15)?, cost))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let rows = localtime::newest_day_first(rows, 0, -1);
    Ok(rows
        .into_iter()
        .map(
            |(
                id,
                kind,
                category,
                date,
                description,
                item_id,
                item_name,
                qty,
                unit_cost,
                amount,
                account_code,
                cash_account_code,
                rebillable,
                invoice_id,
                voided_at,
            )| {
                let category = if COST_CATEGORIES.contains(&category.as_str()) {
                    category
                } else {
                    "overhead".to_string()
                };
                json!({
                    "id": id,
                    "kind": if kind == "material" { "material" } else { "expense" },
                    "category": category,
                    "date": date,
                    "description": description,
                    "itemId": item_id,
                    "itemName": item_name,
                    "qty": qty,
                    "unitCost": unit_cost,
                    "amount": amount,
                    "accountCode": account_code,
                    "cashAccountCode": cash_account_code,
                    "rebillable": rebillable == 1,
                    "invoiceId": invoice_id,
                    "voided": voided_at.is_some(),
                })
            },
        )
        .collect())
}

pub(crate) fn get_project(conn: &Connection, payload: &Value, _now: i64) -> PResult<Value> {
    let id = opt_str(payload, "id").unwrap_or_default();
    let row = read_row(conn, &id)?;
    let mut project = match to_summary(conn, &row)? {
        Value::Object(map) => map,
        _ => return Err(Failure::Plain("summary_not_object".to_string())),
    };
    project.insert(
        "documents".to_string(),
        Value::Array(documents_of(conn, &id)?),
    );
    project.insert(
        "billings".to_string(),
        Value::Array(billings_of(conn, &id)?),
    );
    project.insert("tasks".to_string(), Value::Array(tasks_of(conn, &id)?));
    project.insert(
        "costEntries".to_string(),
        Value::Array(costs_of(conn, &id)?),
    );
    Ok(json!({ "ok": true, "project": Value::Object(project) }))
}

// ── Documents ───────────────────────────────────────────────────────────

pub(crate) fn link_document(conn: &Connection, now: i64, payload: &Value) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    let doc_type = opt_str(payload, "docType").unwrap_or_default();
    let doc_id = opt_str(payload, "docId").unwrap_or_default();
    let project = read_row(conn, &project_id)?;
    if doc_type == "sales_invoice" {
        let customer: Option<String> = conn
            .query_row(
                "SELECT customer_id FROM sales_invoices WHERE id = ? AND deleted_at IS NULL",
                params![doc_id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(customer) = customer else {
            return Err(Failure::not_found(format!("invoice_not_found: {doc_id}")));
        };
        if customer != project.customer_id {
            return Err(Failure::invalid("invoice_customer_differs"));
        }
    } else if doc_type == "vendor_bill" {
        let found: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM vendor_bills WHERE id = ? AND deleted_at IS NULL",
                params![doc_id],
                |row| row.get(0),
            )
            .optional()?;
        if found.is_none() {
            return Err(Failure::not_found(format!("bill_not_found: {doc_id}")));
        }
    } else {
        return Err(Failure::invalid(format!("invalid_doc_type: {doc_type}")));
    }
    let category = if doc_type == "vendor_bill" {
        match opt_str(payload, "category") {
            Some(value) => Some(require_category(&value)?),
            None => None,
        }
    } else {
        None
    };
    let existing: Option<String> = conn
        .query_row(
            "SELECT project_id FROM project_documents WHERE doc_type = ? AND doc_id = ?",
            params![doc_type, doc_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(existing) = existing {
        if existing != project_id {
            return Err(Failure::conflict("document_in_another_project"));
        }
        conn.execute(
            "UPDATE project_documents SET category = ? WHERE project_id = ? AND doc_type = ? AND doc_id = ?",
            params![category, project_id, doc_type, doc_id],
        )?;
        return Ok(json!({ "ok": true }));
    }
    conn.execute(
        "INSERT INTO project_documents (project_id, doc_type, doc_id, category, created_at) \
         VALUES (?, ?, ?, ?, ?)",
        params![project_id, doc_type, doc_id, category, now],
    )?;
    Ok(json!({ "ok": true }))
}

pub(crate) fn unlink_document(conn: &Connection, payload: &Value) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    let doc_type = opt_str(payload, "docType").unwrap_or_default();
    let doc_id = opt_str(payload, "docId").unwrap_or_default();
    let billed: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM project_billings WHERE project_id = ? AND invoice_id = ?",
            params![project_id, doc_id],
            |row| row.get(0),
        )
        .optional()?;
    let billed = match billed {
        Some(value) => Some(value),
        None => conn
            .query_row(
                "SELECT 1 FROM project_time WHERE project_id = ? AND invoice_id = ?",
                params![project_id, doc_id],
                |row| row.get(0),
            )
            .optional()?,
    };
    if billed.is_some() {
        return Err(Failure::conflict("billing_invoice_stays_linked"));
    }
    conn.execute(
        "DELETE FROM project_documents WHERE project_id = ? AND doc_type = ? AND doc_id = ?",
        params![project_id, doc_type, doc_id],
    )?;
    Ok(json!({ "ok": true }))
}

pub(crate) fn require_category(value: &str) -> PResult<String> {
    if !COST_CATEGORIES.contains(&value) {
        return Err(Failure::invalid(format!("invalid_category: {value}")));
    }
    Ok(value.to_string())
}

// ── Invoices the project creates ────────────────────────────────────────

pub(crate) fn project_item_id(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    sku: &str,
    name: &str,
    uom: &str,
) -> PResult<String> {
    let existing: Option<String> = conn
        .query_row(
            "SELECT id FROM items WHERE sku = ? AND deleted_at IS NULL",
            params![sku],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = existing {
        return Ok(id);
    }
    if !conn.is_autocommit() {
        return project_item_in_tx(conn, now, actor, sku, name, uom);
    }
    let input = inventory::CreateItemInput {
        sku: Some(sku.to_string()),
        name: name.to_string(),
        uom: Some(uom.to_string()),
        default_cost: None,
        sell_price: None,
        min_qty: None,
        efaktur_opt: None,
        efaktur_code: None,
        efaktur_unit: None,
        item_type: Some("service".to_string()),
        expense_account_id: None,
        barcode: None,
        created_by_user_id: actor.map(str::to_string),
    };
    let created = inventory::create_item(conn, now, actor, &input)?;
    created
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| Failure::Plain("item_not_created".to_string()))
}

/// Create the project service item through the caller's open transaction.
///
/// `inventory::create_item` opens its own transaction, which SQLite refuses
/// inside an outer one. The billing flows call this while their transaction is
/// open, so the item and its audit row roll back with the invoice.
fn project_item_in_tx(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    sku: &str,
    name: &str,
    uom: &str,
) -> PResult<String> {
    let input = inventory::CreateItemInput {
        sku: Some(sku.to_string()),
        name: name.to_string(),
        uom: Some(uom.to_string()),
        default_cost: None,
        sell_price: None,
        min_qty: None,
        efaktur_opt: None,
        efaktur_code: None,
        efaktur_unit: None,
        item_type: Some("service".to_string()),
        expense_account_id: None,
        barcode: None,
        created_by_user_id: actor.map(str::to_string),
    };
    let created = inventory::create_item_in_tx(conn, now, actor, &input).map_err(Failure::from)?;
    created
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| Failure::Plain("item_not_created".to_string()))
}

/// Create a DRAFT invoice for the project's customer and link it.
pub(crate) fn create_project_invoice(
    transaction: &Transaction<'_>,
    now: i64,
    actor: Option<&str>,
    project: &ProjectRow,
    lines: &[(String, String, String)],
    issued_at: Option<i64>,
) -> PResult<String> {
    let invoice_lines: Vec<Value> = lines
        .iter()
        .map(|(item_id, qty, unit_price)| {
            json!({
                "itemId": item_id,
                "qty": qty,
                "unitPrice": unit_price,
                "taxRate": project.tax_rate,
            })
        })
        .collect();
    let mut payload = json!({
        "customerId": project.customer_id,
        "currencyCode": crate::region::base_currency(transaction),
        "lines": invoice_lines,
        "createdByUserId": actor,
    });
    if let Some(issued_at) = issued_at {
        payload["issuedAtUtc"] = json!(issued_at);
    }
    let invoice =
        sales::create_invoice_in_tx(transaction, now, actor, &payload).map_err(sales_failure)?;
    let invoice_id = invoice
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| Failure::Plain("invoice_not_created".to_string()))?;
    transaction.execute(
        "INSERT INTO project_documents (project_id, doc_type, doc_id, created_at) \
         VALUES (?, 'sales_invoice', ?, ?)",
        params![project.id, invoice_id, now],
    )?;
    Ok(invoice_id)
}

/// One project billing row (`insertBilling`).
pub(crate) struct BillingDraft<'a> {
    pub project_id: &'a str,
    pub kind: &'a str,
    pub description: &'a str,
    pub gross: Decimal,
    pub retention: Decimal,
    pub dp_recovery: Decimal,
    pub invoice_id: &'a str,
}

/// Record a billing row for an invoice the project created.
pub(crate) fn insert_billing(
    conn: &Connection,
    now: i64,
    draft: &BillingDraft<'_>,
) -> PResult<String> {
    let id = nanoid::nanoid!();
    conn.execute(
        "INSERT INTO project_billings \
         (id, project_id, kind, description, gross, retention, dp_recovery, invoice_id, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            id,
            draft.project_id,
            draft.kind,
            draft.description,
            money(&draft.gross),
            money(&draft.retention),
            money(&draft.dp_recovery),
            draft.invoice_id,
            now
        ],
    )?;
    Ok(id)
}

pub(crate) fn read_billing(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    project_id: &str,
    billing_id: &str,
) -> PResult<Value> {
    let billing = billings_of(conn, project_id)?
        .into_iter()
        .find(|value| value.get("id").and_then(Value::as_str) == Some(billing_id))
        .ok_or_else(|| Failure::Plain("billing_not_created".to_string()))?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "project_billing",
            entity_id: billing_id,
            action: "create",
            before: None,
            after: Some(billing.clone()),
        },
    )
    .map_err(|error| Failure::Plain(error.to_string()))?;
    Ok(json!({ "ok": true, "billing": billing }))
}

fn termin_item_id(conn: &Connection, now: i64, actor: Option<&str>) -> PResult<String> {
    project_item_id(conn, now, actor, TERMIN_ITEM_SKU, "Termin proyek", "termin")
}

pub(crate) fn bill_progress(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    let project = read_row(conn, &project_id)?;
    require_active(&project)?;
    let contract = contract_total(conn, &project)?;
    let gross = match (
        payload.get("percent").and_then(Value::as_str),
        payload.get("amount").and_then(Value::as_str),
    ) {
        (Some(percent), _) => {
            let percent = dec(percent, "percent", false, Some(Decimal::from(100)))?;
            round2(div20(mul20(contract, percent)?, Decimal::from(100))?)
        }
        (None, Some(amount)) => dec(amount, "amount", false, None)?,
        (None, None) => return Err(Failure::invalid("percent_or_amount_required")),
    };
    let totals = billing_totals(conn, &project.id)?;
    if add20(totals.gross, gross)? > contract {
        return Err(Failure::conflict("billing_exceeds_contract"));
    }
    let retention = round2(div20(
        mul20(
            gross,
            parse_decimal(&project.retention_pct).ok_or_else(overflow)?,
        )?,
        Decimal::from(100),
    )?);
    let dp_outstanding = sub20(totals.dp_billed, totals.dp_recovered)?;
    let dp_recovery = if dp_outstanding > Decimal::ZERO {
        let proposed = round2(div20(
            mul20(
                gross,
                parse_decimal(&project.down_payment_pct).ok_or_else(overflow)?,
            )?,
            Decimal::from(100),
        )?);
        proposed.min(dp_outstanding)
    } else {
        Decimal::ZERO
    };
    let net = sub20(sub20(gross, retention)?, dp_recovery)?;
    if net <= Decimal::ZERO {
        return Err(Failure::conflict("nothing_left_to_invoice"));
    }
    let description = opt_str(payload, "description")
        .map(|value| js_trim(&value).to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "Termin".to_string());
    let issued_at = opt_i64(payload, "issuedAtUtc");
    let tx = conn.unchecked_transaction()?;
    let item_id = termin_item_id(&tx, now, actor)?;
    let invoice_id = create_project_invoice(
        &tx,
        now,
        actor,
        &project,
        &[(item_id, "1".to_string(), money(&net))],
        issued_at,
    )?;
    let billing_id = insert_billing(
        &tx,
        now,
        &BillingDraft {
            project_id: &project.id,
            kind: "progress",
            description: &description,
            gross,
            retention,
            dp_recovery,
            invoice_id: &invoice_id,
        },
    )?;
    let response = read_billing(&tx, now, actor, &project.id, &billing_id)?;
    tx.commit()?;
    Ok(response)
}

pub(crate) fn release_retention(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    let project = read_row(conn, &project_id)?;
    let held = billing_totals(conn, &project.id)?.retention_held;
    if held <= Decimal::ZERO {
        return Err(Failure::conflict("no_retention_held"));
    }
    let issued_at = opt_i64(payload, "issuedAtUtc");
    let description = opt_str(payload, "description")
        .map(|value| js_trim(&value).to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "Retensi".to_string());
    let tx = conn.unchecked_transaction()?;
    let item_id = termin_item_id(&tx, now, actor)?;
    let invoice_id = create_project_invoice(
        &tx,
        now,
        actor,
        &project,
        &[(item_id, "1".to_string(), money(&held))],
        issued_at,
    )?;
    let billing_id = insert_billing(
        &tx,
        now,
        &BillingDraft {
            project_id: &project.id,
            kind: "retention",
            description: &description,
            gross: held,
            retention: Decimal::ZERO,
            dp_recovery: Decimal::ZERO,
            invoice_id: &invoice_id,
        },
    )?;
    let response = read_billing(&tx, now, actor, &project.id, &billing_id)?;
    tx.commit()?;
    Ok(response)
}

// ── Tasks & milestones ──────────────────────────────────────────────────

pub(crate) fn save_task(conn: &Connection, now: i64, payload: &Value) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    read_row(conn, &project_id)?;
    let title = js_trim(&opt_str(payload, "title").unwrap_or_default()).to_string();
    if title.is_empty() {
        return Err(Failure::invalid("title_required"));
    }
    let status = opt_str(payload, "status").unwrap_or_else(|| "todo".to_string());
    if !TASK_STATUSES.contains(&status.as_str()) {
        return Err(Failure::invalid(format!("invalid_status: {status}")));
    }
    let amount = money(&dec(
        &opt_str(payload, "amount").unwrap_or_else(|| "0".to_string()),
        "amount",
        true,
        None,
    )?);
    let is_milestone = payload.get("isMilestone").and_then(Value::as_bool) == Some(true);
    let due_date = match payload.get("dueDate") {
        Some(Value::Null) | None => None,
        Some(value) => value.as_i64(),
    };
    let id = match opt_str(payload, "id") {
        Some(id) => {
            let existing: Option<Option<String>> = conn
                .query_row(
                    "SELECT invoice_id FROM project_tasks WHERE id = ? AND project_id = ?",
                    params![id, project_id],
                    |row| row.get(0),
                )
                .optional()?;
            let Some(invoice_id) = existing else {
                return Err(Failure::not_found(format!("task_not_found: {id}")));
            };
            conn.execute(
                "UPDATE project_tasks SET title = ?, due_date = ?, status = ?, is_milestone = ?, \
                 amount = CASE WHEN invoice_id IS NULL THEN ? ELSE amount END WHERE id = ?",
                params![
                    title,
                    due_date,
                    status,
                    if is_milestone { 1 } else { 0 },
                    amount,
                    id
                ],
            )?;
            let _ = invoice_id;
            id
        }
        None => {
            let id = nanoid::nanoid!();
            let sort: i64 = conn.query_row(
                "SELECT COALESCE(MAX(sort), 0) + 1 AS s FROM project_tasks WHERE project_id = ?",
                params![project_id],
                |row| row.get(0),
            )?;
            conn.execute(
                "INSERT INTO project_tasks (id, project_id, title, due_date, status, is_milestone, \
                 amount, sort, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    id,
                    project_id,
                    title,
                    due_date,
                    status,
                    if is_milestone { 1 } else { 0 },
                    amount,
                    sort,
                    now
                ],
            )?;
            id
        }
    };
    let task = tasks_of(conn, &project_id)?
        .into_iter()
        .find(|value| value.get("id").and_then(Value::as_str) == Some(&id))
        .ok_or_else(|| Failure::Plain("task_not_saved".to_string()))?;
    Ok(json!({ "ok": true, "task": task }))
}

pub(crate) fn delete_task(conn: &Connection, payload: &Value) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    let id = opt_str(payload, "id").unwrap_or_default();
    let row: Option<Option<String>> = conn
        .query_row(
            "SELECT invoice_id FROM project_tasks WHERE id = ? AND project_id = ?",
            params![id, project_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(invoice_id) = row else {
        return Err(Failure::not_found(format!("task_not_found: {id}")));
    };
    if invoice_id.is_some() {
        return Err(Failure::conflict("milestone_already_billed"));
    }
    conn.execute("DELETE FROM project_tasks WHERE id = ?", params![id])?;
    Ok(json!({ "ok": true }))
}

pub(crate) fn bill_milestone(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    let task_id = opt_str(payload, "taskId").unwrap_or_default();
    let task: Option<(String, i64, String, Option<String>)> = conn
        .query_row(
            "SELECT title, is_milestone, amount, invoice_id FROM project_tasks \
             WHERE id = ? AND project_id = ?",
            params![task_id, project_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    let Some((title, is_milestone, amount, invoice_id)) = task else {
        return Err(Failure::not_found(format!("task_not_found: {task_id}")));
    };
    if invoice_id.is_some() {
        return Err(Failure::conflict("milestone_already_billed"));
    }
    if is_milestone != 1 || parse_decimal(&amount).unwrap_or(Decimal::ZERO) <= Decimal::ZERO {
        return Err(Failure::invalid("not_a_billable_milestone"));
    }
    let mut progress_payload = json!({
        "projectId": project_id,
        "description": title,
        "amount": amount,
    });
    if let Some(issued_at) = opt_i64(payload, "issuedAtUtc") {
        progress_payload["issuedAtUtc"] = json!(issued_at);
    }
    let billing = bill_progress(conn, now, actor, &progress_payload)?;
    let invoice_id = billing
        .get("billing")
        .and_then(|value| value.get("invoiceId"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_default();
    conn.execute(
        "UPDATE project_tasks SET invoice_id = ? WHERE id = ?",
        params![invoice_id, task_id],
    )?;
    Ok(billing)
}

// ── Costs booked to the job ─────────────────────────────────────────────

fn require_expense_account(conn: &Connection, now: i64, code: &str) -> PResult<String> {
    let row: Option<(String, String, i64)> = conn
        .query_row(
            "SELECT id, type, is_active FROM chart_of_accounts WHERE code = ?",
            params![code],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((id, account_type, is_active)) = row else {
        if code == PROJECT_COST_ACCOUNT {
            return require_system_account(conn, now, code).map_err(Failure::from);
        }
        return Err(Failure::invalid(format!("invalid_expense_account: {code}")));
    };
    if account_type != "expense" || is_active != 1 {
        return Err(Failure::invalid(format!("invalid_expense_account: {code}")));
    }
    Ok(id)
}

pub(crate) fn add_expense(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    let project = read_row(conn, &project_id)?;
    require_active(&project)?;
    let description = js_trim(&opt_str(payload, "description").unwrap_or_default()).to_string();
    if description.is_empty() {
        return Err(Failure::invalid("description_required"));
    }
    let date = opt_i64(payload, "date").unwrap_or_default();
    let amount = dec(
        &opt_str(payload, "amount").unwrap_or_default(),
        "amount",
        false,
        None,
    )?;
    let category = require_category(&opt_str(payload, "category").unwrap_or_default())?;
    let cash_code = opt_str(payload, "cashAccountCode").unwrap_or_default();
    let account_code = opt_str(payload, "accountCode")
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| PROJECT_COST_ACCOUNT.to_string());
    let expense_id = require_expense_account(conn, now, &account_code)?;
    let cash_id = bank::cash_account_id_for_code(conn, now, &cash_code)
        .map_err(|error| Failure::Plain(error.to_string()))?;
    let Some(cash_id) = cash_id else {
        return Err(Failure::invalid(format!(
            "invalid_cash_account: {cash_code}"
        )));
    };
    let id = nanoid::nanoid!();
    let rebillable = payload.get("rebillable").and_then(Value::as_bool) == Some(true);
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO project_costs (id, project_id, kind, category, date, description, amount, \
         account_code, cash_account_code, rebillable, created_at) \
         VALUES (?, ?, 'expense', ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            id,
            project.id,
            category,
            date,
            description,
            money(&amount),
            account_code,
            cash_code,
            if rebillable { 1 } else { 0 },
            now
        ],
    )?;
    let input = BaseJournalInput {
        ref_type: "project_cost".to_string(),
        ref_id: id.clone(),
        ts_utc: date,
        memo: format!("{} · {}", project.code, description),
        posted_by: actor.map(str::to_string),
        currency_code: crate::region::base_currency(conn),
        fx_rate_locked: "1".to_string(),
        lines: vec![
            BaseGlLine {
                account_id: expense_id,
                side: GlSide::Debit,
                base: amount,
                original: None,
            },
            BaseGlLine {
                account_id: cash_id,
                side: GlSide::Credit,
                base: amount,
                original: None,
            },
        ],
    };
    commerce::post_base_journal_in_tx(&tx, now, actor, &input).map_err(Failure::from)?;
    tx.commit()?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "project_cost",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(payload.clone()),
        },
    )
    .map_err(|error| Failure::Plain(error.to_string()))?;
    let cost = costs_of(conn, &project.id)?
        .into_iter()
        .find(|value| value.get("id").and_then(Value::as_str) == Some(&id))
        .ok_or_else(|| Failure::Plain("cost_not_created".to_string()))?;
    Ok(json!({ "ok": true, "cost": cost }))
}

pub(crate) fn issue_material(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    let project = read_row(conn, &project_id)?;
    require_active(&project)?;
    let date = opt_i64(payload, "date").unwrap_or_default();
    let item_id = opt_str(payload, "itemId").unwrap_or_default();
    let qty = dec(
        &opt_str(payload, "qty").unwrap_or_default(),
        "qty",
        false,
        None,
    )?;
    let category =
        require_category(&opt_str(payload, "category").unwrap_or_else(|| "material".to_string()))?;
    let item_name: Option<String> = conn
        .query_row(
            "SELECT name FROM items WHERE id = ? AND deleted_at IS NULL",
            params![item_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(item_name) = item_name else {
        return Err(Failure::not_found(format!("item_not_found: {item_id}")));
    };
    let id = nanoid::nanoid!();
    let description = opt_str(payload, "description")
        .map(|value| js_trim(&value).to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or(item_name);
    let tx = conn.unchecked_transaction()?;
    let warehouse_id = commerce::default_warehouse_id(&tx, now)?;
    let qty_text = canonical(&qty);
    let inline_lots = stock_lots::parse_inline_lots(payload)?;
    let lot_allocation = stock_lots::resolve_line_lots(
        &tx,
        &item_id,
        &warehouse_id,
        &qty_text,
        stock_lots::Direction::Out,
        true,
        inline_lots.as_deref(),
    )?;
    let movement = inventory::issue_stock_in_tx(
        &tx,
        now,
        actor,
        &inventory::StockMoveInput {
            item_id: item_id.clone(),
            warehouse_id,
            qty: qty_text.clone(),
            unit_cost: None,
            ref_type: Some("project_cost".to_string()),
            ref_id: Some(id.clone()),
            created_by_user_id: actor.map(str::to_string),
            allow_deleted_item: false,
            reverse_at_unit_cost: None,
            ts_utc: Some(date),
            lot_allocation,
        },
    )?;
    let unit_cost = parse_decimal(&movement.unit_cost).ok_or_else(overflow)?;
    let amount = round2(mul20(qty, unit_cost)?);
    tx.execute(
        "INSERT INTO project_costs (id, project_id, kind, category, date, description, item_id, \
         qty, unit_cost, amount, account_code, created_at) \
         VALUES (?, ?, 'material', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            id,
            project.id,
            category,
            date,
            description,
            item_id,
            canonical(&qty),
            movement.unit_cost,
            money(&amount),
            PROJECT_COST_ACCOUNT,
            now
        ],
    )?;
    let debit = require_system_account(&tx, now, PROJECT_COST_ACCOUNT).map_err(Failure::from)?;
    let credit = require_system_account(&tx, now, "1300").map_err(Failure::from)?;
    let input = BaseJournalInput {
        ref_type: "project_cost".to_string(),
        ref_id: id.clone(),
        ts_utc: date,
        memo: format!("{} · {}", project.code, description),
        posted_by: actor.map(str::to_string),
        currency_code: crate::region::base_currency(conn),
        fx_rate_locked: "1".to_string(),
        lines: vec![
            BaseGlLine {
                account_id: debit,
                side: GlSide::Debit,
                base: amount,
                original: None,
            },
            BaseGlLine {
                account_id: credit,
                side: GlSide::Credit,
                base: amount,
                original: None,
            },
        ],
    };
    commerce::post_base_journal_in_tx(&tx, now, actor, &input).map_err(Failure::from)?;
    tx.commit()?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "project_cost",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(payload.clone()),
        },
    )
    .map_err(|error| Failure::Plain(error.to_string()))?;
    let cost = costs_of(conn, &project.id)?
        .into_iter()
        .find(|value| value.get("id").and_then(Value::as_str) == Some(&id))
        .ok_or_else(|| Failure::Plain("cost_not_created".to_string()))?;
    Ok(json!({ "ok": true, "cost": cost }))
}

pub(crate) fn void_cost(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    let id = opt_str(payload, "id").unwrap_or_default();
    let row: Option<CostRow> = conn
        .query_row(
            "SELECT kind, item_id, qty, unit_cost, invoice_id, voided_at, date \
             FROM project_costs WHERE id = ? AND project_id = ?",
            params![id, project_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            },
        )
        .optional()?;
    let Some((kind, _item_id, _qty, _unit_cost, invoice_id, voided_at, date)) = row else {
        return Err(Failure::not_found(format!("cost_not_found: {id}")));
    };
    if voided_at.is_some() {
        return Ok(json!({ "ok": true }));
    }
    if invoice_id.is_some() {
        return Err(Failure::conflict("cost_already_rebilled"));
    }
    let tx = conn.unchecked_transaction()?;
    if kind == "material" {
        let movements = {
            let mut statement = tx.prepare(
                "SELECT id, item_id, warehouse_id, qty_out, unit_cost FROM stock_movements \
                 WHERE ref_type = 'project_cost' AND ref_id = ? ORDER BY rowid ASC",
            )?;
            let rows = statement.query_map(params![id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                ))
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        for (original_id, item_id, warehouse_id, qty_out, unit_cost) in movements {
            let reversing = inventory::receive_stock_in_tx(
                &tx,
                now,
                actor,
                &inventory::StockMoveInput {
                    item_id,
                    warehouse_id,
                    qty: qty_out,
                    unit_cost: Some(unit_cost),
                    ref_type: Some("project_cost_void".to_string()),
                    ref_id: Some(id.clone()),
                    created_by_user_id: actor.map(str::to_string),
                    allow_deleted_item: false,
                    reverse_at_unit_cost: None,
                    ts_utc: Some(date),
                    lot_allocation: None,
                },
            )?;
            stock_lots::reverse_movement_lots(&tx, &original_id, &reversing.id)?;
        }
    }
    commerce::reverse_system_entries_in_tx(
        &tx,
        now,
        actor,
        "project_cost",
        &id,
        "project_cost_void",
        memo_text(&tx, "Batal biaya proyek", "Void project cost"),
    )
    .map_err(Failure::from)?;
    tx.execute(
        "UPDATE project_costs SET voided_at = ? WHERE id = ?",
        params![now, id],
    )?;
    tx.commit()?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "project_cost",
            entity_id: &id,
            action: "update",
            before: None,
            after: Some(json!({ "id": id, "voided": true })),
        },
    )
    .map_err(|error| Failure::Plain(error.to_string()))?;
    Ok(json!({ "ok": true }))
}

// ── Tax the customer withholds ──────────────────────────────────────────

pub(crate) fn record_project_withholding(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> PResult<Value> {
    let project_id = opt_str(payload, "projectId").unwrap_or_default();
    let project = read_row(conn, &project_id)?;
    let invoice_id = opt_str(payload, "invoiceId").unwrap_or_default();
    let linked: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM project_documents WHERE project_id = ? AND doc_type = 'sales_invoice' \
             AND doc_id = ?",
            params![project.id, invoice_id],
            |row| row.get(0),
        )
        .optional()?;
    if linked.is_none() {
        return Err(Failure::not_found("invoice_not_in_project"));
    }
    let invoice = sales::read_invoice_row(conn, &invoice_id).map_err(sales_failure)?;
    let Some(invoice) = invoice else {
        return Err(Failure::not_found("invoice_not_found"));
    };
    let amount = match opt_str(payload, "amount") {
        Some(amount) => dec(&amount, "amount", false, None)?,
        None => round0(div20(
            mul20(
                parse_decimal(&invoice.subtotal).ok_or_else(overflow)?,
                parse_decimal(&project.withholding_rate).ok_or_else(overflow)?,
            )?,
            Decimal::from(100),
        )?),
    };
    if amount <= Decimal::ZERO {
        return Err(Failure::invalid("withholding_rate_is_zero"));
    }
    let kind = if kind_of(&project) == "construction" {
        "pph42"
    } else {
        "pph23"
    };
    let mut withholding = json!({
        "invoiceId": invoice_id,
        "kind": kind,
        "amount": money(&amount),
    });
    if let Some(reference) = opt_str(payload, "reference") {
        withholding["reference"] = json!(reference);
    }
    if let Some(paid_at) = opt_i64(payload, "paidAtUtc") {
        withholding["paidAtUtc"] = json!(paid_at);
    }
    if let Some(actor) = actor {
        withholding["actorUserId"] = json!(actor);
    }
    if let Some(tax_code_id) = opt_str(payload, "taxCodeId") {
        withholding["taxCodeId"] = json!(tax_code_id);
    }
    sales::record_withholding(conn, now, actor, &withholding)
        .map_err(|error| Failure::conflict(error.to_string()))?;
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
mod transaction_tests {
    use std::path::PathBuf;

    use super::*;

    const NOW: i64 = 1_800_000_000;
    const PROJECT: &str = "proj-tx";
    const CUSTOMER: &str = "cust-tx";
    const TERMIN_ITEM: &str = "item-termin-tx";

    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().expect("open memory db");
        let migrations = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle");
        crate::db::migrate(&mut conn, &migrations).expect("migrate");
        conn.execute(
            "INSERT INTO currencies (code, name, symbol) VALUES ('IDR', 'Rupiah', 'Rp')",
            [],
        )
        .expect("currency");
        conn.execute(
            "INSERT INTO customers (id, code, name, default_currency, created_at, updated_at) \
             VALUES (?1, 'C1', 'Tx Customer', 'IDR', ?2, ?2)",
            params![CUSTOMER, NOW],
        )
        .expect("customer");
        conn.execute(
            "INSERT INTO items (id, sku, name, uom, default_cost, sell_price, min_qty, is_active, \
             item_type, created_at, updated_at) \
             VALUES (?1, 'PROJ-TERMIN', 'Termin proyek', 'termin', '0', '0', '0', 1, 'service', ?2, ?2)",
            params![TERMIN_ITEM, NOW],
        )
        .expect("termin item");
        conn.execute(
            "INSERT INTO projects (id, code, name, customer_id, kind, status, contract_value, \
             retention_pct, tax_rate, billing_type, retainer_amount, down_payment_pct, \
             withholding_rate, created_at, updated_at) \
             VALUES (?1, 'PRJ-TX', 'Tx Project', ?2, 'services', 'active', '1000', '0', '0', \
             'fixed', '0', '0', '0', ?3, ?3)",
            params![PROJECT, CUSTOMER, NOW],
        )
        .expect("project");
        conn
    }

    fn count(conn: &Connection, table: &str) -> i64 {
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .expect("count")
    }

    #[test]
    fn a_billing_insert_failure_rolls_back_the_project_invoice() {
        let conn = conn();
        conn.execute_batch(
            "CREATE TRIGGER fail_billing BEFORE INSERT ON project_billings
             BEGIN SELECT RAISE(ABORT, 'billing boom'); END;",
        )
        .expect("trigger");
        let payload = json!({ "projectId": PROJECT, "amount": "500" });
        let error =
            bill_progress(&conn, NOW, None, &payload).expect_err("the billing insert must fail");
        assert!(
            error.message().contains("billing boom"),
            "unexpected: {}",
            error.message()
        );
        assert_eq!(count(&conn, "sales_invoices"), 0);
        assert_eq!(count(&conn, "sales_invoice_lines"), 0);
        assert_eq!(count(&conn, "project_billings"), 0);
        assert_eq!(count(&conn, "project_documents"), 0);
        assert_eq!(count(&conn, "audit_log"), 0);
    }

    #[test]
    fn a_billing_insert_failure_rolls_back_the_project_item_and_its_audit() {
        let conn = conn();
        conn.execute("DELETE FROM items WHERE sku = 'PROJ-TERMIN'", [])
            .expect("drop the seeded termin item");
        conn.execute_batch(
            "CREATE TRIGGER fail_billing BEFORE INSERT ON project_billings
             BEGIN SELECT RAISE(ABORT, 'billing boom'); END;",
        )
        .expect("trigger");
        let payload = json!({ "projectId": PROJECT, "amount": "500" });
        let error =
            bill_progress(&conn, NOW, None, &payload).expect_err("the billing insert must fail");
        assert!(
            error.message().contains("billing boom"),
            "unexpected: {}",
            error.message()
        );
        assert_eq!(count(&conn, "project_billings"), 0);
        assert_eq!(count(&conn, "sales_invoices"), 0);
        assert_eq!(count(&conn, "sales_invoice_lines"), 0);
        let items: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM items WHERE sku = 'PROJ-TERMIN'",
                [],
                |row| row.get(0),
            )
            .expect("item count");
        assert_eq!(items, 0, "the project item must roll back");
        let item_audits: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM audit_log WHERE entity = 'item' AND action = 'create'",
                [],
                |row| row.get(0),
            )
            .expect("item audit count");
        assert_eq!(item_audits, 0, "the item audit row must roll back");
        assert_eq!(count(&conn, "audit_log"), 0);
    }
}
