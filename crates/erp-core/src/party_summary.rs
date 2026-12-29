//! `masters:getCustomerSummary` / `masters:getSupplierSummary` (TODO 9).
//!
//! A party summary is the party's net receivable / payable (the statement
//! closing balance in base currency), the open balance of posted documents
//! past their due date, the count of open posted documents and the most
//! recent document / payment / note timestamp. Mirrors
//! `src/main/sales/statement.ts` and `src/main/purchasing/statement.ts`.
//!
//! The settlement helpers are shared with the Sales and Purchasing plans and
//! are `pub(crate)` so those ports reuse the one computation:
//!
//! * [`invoice_settlement`] — Σ live payments + Σ posted credit notes applied
//!   to a sales invoice, in document currency and in base (each at its booked
//!   base amount). `as_of` restricts to events effective at that moment.
//! * [`bill_settlement`] — the supplier mirror: payments made + posted debit
//!   notes.
//! * [`bill_ap_base`] — the AP base amount of a posted vendor bill: stock
//!   movements valued at received cost (rounded to 4 dp) plus PPN in base,
//!   falling back to `total × rate` for bills without movements.

use rusqlite::types::Value as SqlValue;
use rusqlite::{params, Connection, OptionalExtension};
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Value};

use crate::error::CoreError;
use crate::jsfmt::{parse_decimal, round_significant};
use crate::money::{money, to_base};
use crate::{guard, Core};

/// The invoice settlement: what payments and credit notes have cleared.
pub(crate) struct InvoiceSettlement {
    /// Σ live payments, document currency.
    pub paid: Decimal,
    /// Σ posted credit notes, document currency.
    pub credited: Decimal,
    /// Σ live payments, booked base amount.
    pub paid_base: Decimal,
    /// Σ posted credit notes, booked base amount.
    pub credited_base: Decimal,
}

/// The bill settlement: what payments and debit notes have cleared.
pub(crate) struct BillSettlement {
    /// Σ live payments made, document currency.
    pub paid: Decimal,
    /// Σ posted debit notes, document currency.
    pub debited: Decimal,
    /// Σ live payments made, booked base amount.
    pub paid_base: Decimal,
    /// Σ posted debit notes, booked base amount.
    pub debited_base: Decimal,
}

fn overflow() -> CoreError {
    CoreError::Invalid("[DecimalError] overflow".to_string())
}

/// `a + b`, rounded to 20 significant digits like decimal.js `plus`.
fn add(a: Decimal, b: Decimal) -> Result<Decimal, CoreError> {
    let sum = a.checked_add(b).ok_or_else(overflow)?;
    Ok(round_significant(&sum, 20))
}

/// `a - b`, rounded to 20 significant digits like decimal.js `minus`.
fn sub(a: Decimal, b: Decimal) -> Result<Decimal, CoreError> {
    let difference = a.checked_sub(b).ok_or_else(overflow)?;
    Ok(round_significant(&difference, 20))
}

/// `a * b`, rounded to 20 significant digits like decimal.js `mul`.
fn mul(a: Decimal, b: Decimal) -> Result<Decimal, CoreError> {
    let product = a.checked_mul(b).ok_or_else(overflow)?;
    Ok(round_significant(&product, 20))
}

/// A booked base amount: `amount_base`, or `amount × rate` when it is null.
fn booked_base(amount: &str, amount_base: Option<&str>, rate: &str) -> Result<Decimal, CoreError> {
    match amount_base {
        Some(text) => parse_decimal(text),
        None => to_base(&parse_decimal(amount)?, &parse_decimal(rate)?),
    }
}

/// Round a money value to the four decimals `money` prints.
fn to_money(d: &Decimal) -> Decimal {
    d.round_dp_with_strategy(4, RoundingStrategy::MidpointAwayFromZero)
}

/// Σ live payments + Σ posted credit notes applied to a sales invoice.
pub(crate) fn invoice_settlement(
    conn: &Connection,
    invoice_id: &str,
    fx_rate_locked: &str,
    as_of: Option<i64>,
) -> Result<InvoiceSettlement, CoreError> {
    let mut paid = Decimal::ZERO;
    let mut paid_base = Decimal::ZERO;
    match as_of {
        None => {
            let mut statement = conn.prepare(
                "SELECT amount, amount_base FROM payments_received
                 WHERE applied_to_invoice_id = ? AND voided_at_utc IS NULL",
            )?;
            let rows = statement.query_map([invoice_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })?;
            for row in rows {
                let (amount, amount_base) = row?;
                paid = add(paid, parse_decimal(&amount)?)?;
                paid_base = add(
                    paid_base,
                    booked_base(&amount, amount_base.as_deref(), fx_rate_locked)?,
                )?;
            }
        }
        Some(instant) => {
            let mut statement = conn.prepare(
                "SELECT amount, amount_base FROM payments_received
                 WHERE applied_to_invoice_id = ?
                   AND paid_at_utc <= ? AND (voided_at_utc IS NULL OR voided_at_utc > ?)",
            )?;
            let rows = statement.query_map(params![invoice_id, instant, instant], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })?;
            for row in rows {
                let (amount, amount_base) = row?;
                paid = add(paid, parse_decimal(&amount)?)?;
                paid_base = add(
                    paid_base,
                    booked_base(&amount, amount_base.as_deref(), fx_rate_locked)?,
                )?;
            }
        }
    }

    let mut credited = Decimal::ZERO;
    let mut credited_base = Decimal::ZERO;
    let (sql, binds): (&str, Vec<SqlValue>) = match as_of {
        None => (
            "SELECT total, total_base, fx_rate_locked FROM sales_credit_notes
             WHERE invoice_id = ? AND status = 'posted' AND deleted_at IS NULL",
            vec![SqlValue::Text(invoice_id.to_string())],
        ),
        Some(instant) => (
            "SELECT total, total_base, fx_rate_locked FROM sales_credit_notes
             WHERE invoice_id = ? AND deleted_at IS NULL AND status IN ('posted', 'void')
               AND posted_at_utc IS NOT NULL AND posted_at_utc <= ?
               AND (voided_at_utc IS NULL OR voided_at_utc > ?)",
            vec![
                SqlValue::Text(invoice_id.to_string()),
                SqlValue::Integer(instant),
                SqlValue::Integer(instant),
            ],
        ),
    };
    let mut statement = conn.prepare(sql)?;
    let rows = statement.query_map(rusqlite::params_from_iter(binds), |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?;
    for row in rows {
        let (total, total_base, rate) = row?;
        credited = add(credited, parse_decimal(&total)?)?;
        credited_base = add(
            credited_base,
            booked_base(&total, total_base.as_deref(), &rate)?,
        )?;
    }

    Ok(InvoiceSettlement {
        paid,
        credited,
        paid_base,
        credited_base,
    })
}

/// Σ live payments + Σ posted debit notes applied to a vendor bill.
pub(crate) fn bill_settlement(
    conn: &Connection,
    bill_id: &str,
    fx_rate_locked: &str,
    as_of: Option<i64>,
) -> Result<BillSettlement, CoreError> {
    let mut paid = Decimal::ZERO;
    let mut paid_base = Decimal::ZERO;
    match as_of {
        None => {
            let mut statement = conn.prepare(
                "SELECT amount, amount_base FROM payments_made
                 WHERE applied_to_bill_id = ? AND voided_at_utc IS NULL",
            )?;
            let rows = statement.query_map([bill_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })?;
            for row in rows {
                let (amount, amount_base) = row?;
                paid = add(paid, parse_decimal(&amount)?)?;
                paid_base = add(
                    paid_base,
                    booked_base(&amount, amount_base.as_deref(), fx_rate_locked)?,
                )?;
            }
        }
        Some(instant) => {
            let mut statement = conn.prepare(
                "SELECT amount, amount_base FROM payments_made
                 WHERE applied_to_bill_id = ?
                   AND paid_at_utc <= ? AND (voided_at_utc IS NULL OR voided_at_utc > ?)",
            )?;
            let rows = statement.query_map(params![bill_id, instant, instant], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })?;
            for row in rows {
                let (amount, amount_base) = row?;
                paid = add(paid, parse_decimal(&amount)?)?;
                paid_base = add(
                    paid_base,
                    booked_base(&amount, amount_base.as_deref(), fx_rate_locked)?,
                )?;
            }
        }
    }

    let mut debited = Decimal::ZERO;
    let mut debited_base = Decimal::ZERO;
    let (sql, binds): (&str, Vec<SqlValue>) = match as_of {
        None => (
            "SELECT total, total_base, fx_rate_locked FROM purchase_debit_notes
             WHERE bill_id = ? AND status = 'posted' AND deleted_at IS NULL",
            vec![SqlValue::Text(bill_id.to_string())],
        ),
        Some(instant) => (
            "SELECT total, total_base, fx_rate_locked FROM purchase_debit_notes
             WHERE bill_id = ? AND deleted_at IS NULL AND status IN ('posted', 'void')
               AND posted_at_utc IS NOT NULL AND posted_at_utc <= ?
               AND (voided_at_utc IS NULL OR voided_at_utc > ?)",
            vec![
                SqlValue::Text(bill_id.to_string()),
                SqlValue::Integer(instant),
                SqlValue::Integer(instant),
            ],
        ),
    };
    let mut statement = conn.prepare(sql)?;
    let rows = statement.query_map(rusqlite::params_from_iter(binds), |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?;
    for row in rows {
        let (total, total_base, rate) = row?;
        debited = add(debited, parse_decimal(&total)?)?;
        debited_base = add(
            debited_base,
            booked_base(&total, total_base.as_deref(), &rate)?,
        )?;
    }

    Ok(BillSettlement {
        paid,
        debited,
        paid_base,
        debited_base,
    })
}

/// What a posted bill added to payables (2100), in base currency: read from
/// its own journal, so goods, services, tax and rounding are all in it. Files
/// from before bills posted a journal fall back to stock value + tax.
pub(crate) fn bill_ap_base(
    conn: &Connection,
    bill_id: &str,
    total: &str,
    tax_amount: &str,
    fx_rate_locked: &str,
) -> Result<Decimal, CoreError> {
    if let Some(posted) = bill_ap_posted(conn, bill_id)? {
        return Ok(posted);
    }
    let rate = parse_decimal(fx_rate_locked)?;
    let mut statement = conn.prepare_cached(
        "SELECT qty_in, unit_cost FROM stock_movements
         WHERE ref_type = 'vendor_bill' AND ref_id = ?",
    )?;
    let rows = statement.query_map([bill_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut inventory = Decimal::ZERO;
    let mut seen = false;
    for row in rows {
        let (qty_in, unit_cost) = row?;
        let value = mul(parse_decimal(&qty_in)?, parse_decimal(&unit_cost)?)?;
        inventory = add(inventory, value)?;
        seen = true;
    }
    if !seen {
        return to_base(&parse_decimal(total)?, &rate);
    }
    let rounded = to_money(&inventory);
    add(rounded, to_base(&parse_decimal(tax_amount)?, &rate)?)
}

fn bill_ap_posted(conn: &Connection, bill_id: &str) -> Result<Option<Decimal>, CoreError> {
    // CROSS JOIN keeps this order: SQLite would start at the account and read
    // every payables line of the company for each bill.
    let mut statement = conn.prepare_cached(
        "SELECT l.credit FROM journal_entries e
           CROSS JOIN journal_entry_lines l ON l.journal_entry_id = e.id
           CROSS JOIN chart_of_accounts a ON a.id = l.account_id
          WHERE e.ref_type = 'vendor_bill' AND e.ref_id = ? AND e.deleted_at IS NULL
            AND a.code = '2100'",
    )?;
    let credits = statement
        .query_map([bill_id], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut posted = Decimal::ZERO;
    for credit in credits {
        posted = add(posted, parse_decimal(&credit)?)?;
    }
    Ok((!posted.is_zero()).then_some(posted))
}

/// The signed base sum of a customer's statement events (no date range).
fn customer_outstanding(conn: &Connection, customer_id: &str) -> Result<Decimal, CoreError> {
    let mut total = Decimal::ZERO;

    let mut statement = conn.prepare(
        "SELECT total, fx_rate_locked, status, voided_at_utc FROM sales_invoices
         WHERE customer_id = ? AND deleted_at IS NULL AND posted_at_utc IS NOT NULL
           AND status IN ('posted', 'paid', 'void')",
    )?;
    let rows = statement.query_map([customer_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, Option<i64>>(3)?,
        ))
    })?;
    for row in rows {
        let (amount, rate, status, voided_at) = row?;
        let base = to_base(&parse_decimal(&amount)?, &parse_decimal(&rate)?)?;
        total = add(total, base)?;
        if status == "void" && voided_at.is_some() {
            total = sub(total, base)?;
        }
    }

    let mut statement = conn.prepare(
        "SELECT p.amount, p.amount_base, i.fx_rate_locked, p.voided_at_utc
         FROM payments_received p JOIN sales_invoices i ON i.id = p.applied_to_invoice_id
         WHERE p.customer_id = ?",
    )?;
    let rows = statement.query_map([customer_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, Option<i64>>(3)?,
        ))
    })?;
    for row in rows {
        let (amount, amount_base, rate, voided_at) = row?;
        let base = booked_base(&amount, amount_base.as_deref(), &rate)?;
        total = sub(total, base)?;
        if voided_at.is_some() {
            total = add(total, base)?;
        }
    }

    let mut statement = conn.prepare(
        "SELECT total, total_base, fx_rate_locked, status, voided_at_utc
         FROM sales_credit_notes
         WHERE customer_id = ? AND deleted_at IS NULL AND posted_at_utc IS NOT NULL
           AND status IN ('posted', 'void')",
    )?;
    let rows = statement.query_map([customer_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, Option<i64>>(4)?,
        ))
    })?;
    for row in rows {
        let (amount, total_base, rate, status, voided_at) = row?;
        let base = booked_base(&amount, total_base.as_deref(), &rate)?;
        total = sub(total, base)?;
        if status == "void" && voided_at.is_some() {
            total = add(total, base)?;
        }
    }

    Ok(total)
}

/// The signed base sum of a supplier's statement events (no date range).
fn supplier_outstanding(conn: &Connection, supplier_id: &str) -> Result<Decimal, CoreError> {
    let mut total = Decimal::ZERO;

    let mut statement = conn.prepare(
        "SELECT id, total, tax_amount, fx_rate_locked, status, voided_at_utc
         FROM vendor_bills
         WHERE supplier_id = ? AND deleted_at IS NULL AND posted_at_utc IS NOT NULL
           AND status IN ('posted', 'paid', 'void')",
    )?;
    let rows = statement.query_map([supplier_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, Option<i64>>(5)?,
        ))
    })?;
    for row in rows {
        let (id, amount, tax_amount, rate, status, voided_at) = row?;
        let base = bill_ap_base(conn, &id, &amount, &tax_amount, &rate)?;
        total = add(total, base)?;
        if status == "void" && voided_at.is_some() {
            total = sub(total, base)?;
        }
    }

    let mut statement = conn.prepare(
        "SELECT p.amount, p.amount_base, b.fx_rate_locked, p.voided_at_utc
         FROM payments_made p JOIN vendor_bills b ON b.id = p.applied_to_bill_id
         WHERE p.supplier_id = ?",
    )?;
    let rows = statement.query_map([supplier_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, Option<i64>>(3)?,
        ))
    })?;
    for row in rows {
        let (amount, amount_base, rate, voided_at) = row?;
        let base = booked_base(&amount, amount_base.as_deref(), &rate)?;
        total = sub(total, base)?;
        if voided_at.is_some() {
            total = add(total, base)?;
        }
    }

    let mut statement = conn.prepare(
        "SELECT total, total_base, fx_rate_locked, status, voided_at_utc
         FROM purchase_debit_notes
         WHERE supplier_id = ? AND deleted_at IS NULL AND posted_at_utc IS NOT NULL
           AND status IN ('posted', 'void')",
    )?;
    let rows = statement.query_map([supplier_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, Option<i64>>(4)?,
        ))
    })?;
    for row in rows {
        let (amount, total_base, rate, status, voided_at) = row?;
        let base = booked_base(&amount, total_base.as_deref(), &rate)?;
        total = sub(total, base)?;
        if status == "void" && voided_at.is_some() {
            total = add(total, base)?;
        }
    }

    Ok(total)
}

/// Overdue base + open count for a customer's posted invoices.
fn customer_open(
    conn: &Connection,
    customer_id: &str,
    now: i64,
) -> Result<(Decimal, i64), CoreError> {
    let mut overdue = Decimal::ZERO;
    let mut open = 0i64;
    let mut statement = conn.prepare(
        "SELECT id, total, fx_rate_locked, due_at_utc FROM sales_invoices
         WHERE customer_id = ? AND deleted_at IS NULL AND status = 'posted'",
    )?;
    let rows = statement.query_map([customer_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, Option<i64>>(3)?,
        ))
    })?;
    for row in rows {
        let (id, amount, rate, due_at) = row?;
        let settlement = invoice_settlement(conn, &id, &rate, None)?;
        let total = parse_decimal(&amount)?;
        let due = sub(sub(total, settlement.paid)?, settlement.credited)?;
        if to_money(&due) <= Decimal::ZERO {
            continue;
        }
        open += 1;
        if let Some(due_at) = due_at {
            if due_at < now {
                let total_base = to_base(&total, &parse_decimal(&rate)?)?;
                let open_base = sub(
                    sub(total_base, settlement.paid_base)?,
                    settlement.credited_base,
                )?;
                let balance_due_base = if open_base < Decimal::ZERO {
                    Decimal::ZERO
                } else {
                    to_money(&open_base)
                };
                overdue = add(overdue, balance_due_base)?;
            }
        }
    }
    Ok((overdue, open))
}

/// Overdue base + open count for a supplier's posted bills.
fn supplier_open(
    conn: &Connection,
    supplier_id: &str,
    now: i64,
) -> Result<(Decimal, i64), CoreError> {
    let mut overdue = Decimal::ZERO;
    let mut open = 0i64;
    let mut statement = conn.prepare(
        "SELECT id, total, tax_amount, fx_rate_locked, due_at_utc FROM vendor_bills
         WHERE supplier_id = ? AND deleted_at IS NULL AND status = 'posted'",
    )?;
    let rows = statement.query_map([supplier_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, Option<i64>>(4)?,
        ))
    })?;
    for row in rows {
        let (id, amount, tax_amount, rate, due_at) = row?;
        let settlement = bill_settlement(conn, &id, &rate, None)?;
        let total = parse_decimal(&amount)?;
        let due = sub(sub(total, settlement.paid)?, settlement.debited)?;
        if to_money(&due) <= Decimal::ZERO {
            continue;
        }
        open += 1;
        if let Some(due_at) = due_at {
            if due_at < now {
                let ap_base = bill_ap_base(conn, &id, &amount, &tax_amount, &rate)?;
                let open_base = sub(sub(ap_base, settlement.paid_base)?, settlement.debited_base)?;
                let balance_due_base = if open_base < Decimal::ZERO {
                    Decimal::ZERO
                } else {
                    to_money(&open_base)
                };
                overdue = add(overdue, balance_due_base)?;
            }
        }
    }
    Ok((overdue, open))
}

/// `MAX(ts)` of the documents, payments and notes that pin last activity.
fn customer_last_activity(conn: &Connection, customer_id: &str) -> Result<Option<i64>, CoreError> {
    let sql = "SELECT MAX(ts) AS ts FROM (
         SELECT MAX(coalesce(updated_at, created_at)) AS ts FROM sales_invoices WHERE customer_id = ? AND deleted_at IS NULL
         UNION ALL SELECT MAX(paid_at_utc) FROM payments_received WHERE customer_id = ?
         UNION ALL SELECT MAX(updated_at) FROM sales_credit_notes WHERE customer_id = ? AND deleted_at IS NULL
         UNION ALL SELECT MAX(updated_at) FROM sales_orders WHERE customer_id = ? AND deleted_at IS NULL
         UNION ALL SELECT MAX(updated_at) FROM sales_quotes WHERE customer_id = ? AND deleted_at IS NULL)";
    Ok(conn.query_row(
        sql,
        params![
            customer_id,
            customer_id,
            customer_id,
            customer_id,
            customer_id
        ],
        |row| row.get(0),
    )?)
}

/// `MAX(ts)` of the bills, payments, debit notes and POs.
fn supplier_last_activity(conn: &Connection, supplier_id: &str) -> Result<Option<i64>, CoreError> {
    let sql = "SELECT MAX(ts) AS ts FROM (
         SELECT MAX(updated_at) AS ts FROM vendor_bills WHERE supplier_id = ? AND deleted_at IS NULL
         UNION ALL SELECT MAX(paid_at_utc) FROM payments_made WHERE supplier_id = ?
         UNION ALL SELECT MAX(updated_at) FROM purchase_debit_notes WHERE supplier_id = ? AND deleted_at IS NULL
         UNION ALL SELECT MAX(updated_at) FROM purchase_orders WHERE supplier_id = ? AND deleted_at IS NULL)";
    Ok(conn.query_row(
        sql,
        params![supplier_id, supplier_id, supplier_id, supplier_id],
        |row| row.get(0),
    )?)
}

/// Open documents or money on account: deleting the party would hide them.
pub(crate) fn has_balance(
    conn: &Connection,
    customer: bool,
    id: &str,
    now: i64,
) -> Result<bool, CoreError> {
    let (outstanding, open) = if customer {
        (
            customer_outstanding(conn, id)?,
            customer_open(conn, id, now)?.1,
        )
    } else {
        (
            supplier_outstanding(conn, id)?,
            supplier_open(conn, id, now)?.1,
        )
    };
    Ok(open > 0 || !outstanding.is_zero())
}

fn customer_summary_value(
    conn: &Connection,
    customer_id: &str,
    now: i64,
) -> Result<Value, CoreError> {
    let exists: Option<String> = conn
        .query_row(
            "SELECT id FROM customers WHERE id = ?",
            [customer_id],
            |row| row.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Ok(json!({
            "ok": false,
            "code": "MASTERS_CUSTOMER_NOT_FOUND",
            "message": format!("customer_not_found: {customer_id}"),
        }));
    }

    let outstanding = customer_outstanding(conn, customer_id)?;
    let (overdue, open) = customer_open(conn, customer_id, now)?;
    let last_activity = customer_last_activity(conn, customer_id)?;
    Ok(json!({
        "ok": true,
        "summary": {
            "partyId": customer_id,
            "baseCurrency": crate::region::base_currency(conn),
            "outstandingBase": money(&outstanding),
            "overdueBase": money(&overdue),
            "openDocumentCount": open,
            "lastActivityAt": last_activity,
        },
    }))
}

fn supplier_summary_value(
    conn: &Connection,
    supplier_id: &str,
    now: i64,
) -> Result<Value, CoreError> {
    let exists: Option<String> = conn
        .query_row(
            "SELECT id FROM suppliers WHERE id = ?",
            [supplier_id],
            |row| row.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Ok(json!({
            "ok": false,
            "code": "MASTERS_SUPPLIER_NOT_FOUND",
            "message": format!("supplier_not_found: {supplier_id}"),
        }));
    }

    let outstanding = supplier_outstanding(conn, supplier_id)?;
    let (overdue, open) = supplier_open(conn, supplier_id, now)?;
    let last_activity = supplier_last_activity(conn, supplier_id)?;
    Ok(json!({
        "ok": true,
        "summary": {
            "partyId": supplier_id,
            "baseCurrency": crate::region::base_currency(conn),
            "outstandingBase": money(&outstanding),
            "overdueBase": money(&overdue),
            "openDocumentCount": open,
            "lastActivityAt": last_activity,
        },
    }))
}

/// The message an escaped TypeScript error carries into `internal_error`.
fn error_message(err: &CoreError) -> String {
    match err {
        CoreError::Sqlite(rusqlite::Error::SqliteFailure(_, Some(message))) => message.clone(),
        other => other.to_string(),
    }
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    _ctx_actor: Option<&str>,
) -> Value {
    let now = core.now();
    let result = match channel {
        "masters:getCustomerSummary" => {
            let customer_id = payload
                .get("customerId")
                .and_then(Value::as_str)
                .unwrap_or("");
            customer_summary_value(&core.conn, customer_id, now)
        }
        "masters:getSupplierSummary" => {
            let supplier_id = payload
                .get("supplierId")
                .and_then(Value::as_str)
                .unwrap_or("");
            supplier_summary_value(&core.conn, supplier_id, now)
        }
        _ => return guard::internal_error("unknown party summary channel"),
    };
    match result {
        Ok(value) => value,
        Err(err) => guard::internal_error(&error_message(&err)),
    }
}
