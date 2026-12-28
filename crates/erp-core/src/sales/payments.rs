//! Customer receipts (`recordCustomerReceipt`) — one receipt over several invoices.

use rusqlite::Connection;
use serde_json::{json, Value};

use super::invoicing::{
    apply_payment_in_tx, invoice_shape, read_invoice_row, read_payment_shape,
    require_payable_invoice, PaymentOptions,
};
use super::*;
use crate::masters;

struct Allocation {
    invoice_id: String,
    amount: String,
}

fn allocations(payload: &Value) -> Vec<Allocation> {
    payload
        .get("allocations")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|item| Allocation {
                    invoice_id: item
                        .get("invoiceId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    amount: item
                        .get("amount")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                })
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn record_customer_receipt(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> SalesResult<Value> {
    let customer_id = req_str(payload, "customerId")?;
    let paid_at = req_i64(payload, "paidAtUtc")?;
    let cash_account_code = req_str(payload, "cashAccountCode")?;
    let method = opt_str(payload, "method");
    let reference = opt_str(payload, "reference");
    let allocations = allocations(payload);
    if allocations.is_empty() {
        return Err(Failure::plain("receipt_has_no_allocations"));
    }
    let mut seen: Vec<&str> = Vec::new();
    for allocation in &allocations {
        if seen.contains(&allocation.invoice_id.as_str()) {
            return Err(Failure::plain(format!(
                "duplicate_allocation: {}",
                allocation.invoice_id
            )));
        }
        seen.push(&allocation.invoice_id);
    }

    let mut payment_ids: Vec<String> = Vec::new();
    let transaction = conn.unchecked_transaction()?;
    masters::require_active_customer(&transaction, customer_id)?;
    for allocation in &allocations {
        let invoice = require_payable_invoice(&transaction, &allocation.invoice_id, customer_id)?;
        let amount = match jsfmt::parse_decimal(&allocation.amount) {
            Ok(value) if !is_negative_text(&allocation.amount) && !value.is_zero() => value,
            _ => {
                return Err(Failure::plain(format!(
                    "invalid_amount: {}",
                    allocation.amount
                )))
            }
        };
        let payment_id = apply_payment_in_tx(
            &transaction,
            &invoice,
            now,
            &PaymentOptions {
                amount,
                paid_at,
                method,
                reference,
                cash_account_code: Some(cash_account_code),
                actor,
                debit_account_id: None,
            },
        )?;
        payment_ids.push(payment_id);
    }
    transaction.commit()?;

    let mut payments = Vec::with_capacity(payment_ids.len());
    for payment_id in &payment_ids {
        let shape = read_payment_shape(conn, payment_id)?;
        audit::write(
            conn,
            now,
            actor,
            Entry {
                actor,
                entity: "payment_received",
                entity_id: payment_id,
                action: "create",
                before: None,
                after: Some(shape.clone()),
            },
        )?;
        payments.push(shape);
    }
    let mut invoices = Vec::with_capacity(allocations.len());
    for allocation in &allocations {
        let row = read_invoice_row(conn, &allocation.invoice_id)?.ok_or_else(|| {
            Failure::plain(format!("invoice_not_found: {}", allocation.invoice_id))
        })?;
        invoices.push(invoice_shape(conn, &row)?);
    }
    Ok(json!({
        "ok": true,
        "payments": payments,
        "invoices": invoices,
    }))
}
