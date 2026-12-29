//! Request validation for the `sales:*` channels (mirrors the zod schemas).

use serde_json::{Map, Value};

use crate::validate::{
    decimal_regex, is_zero_decimal, optional_bool, optional_integer_range, optional_string_len,
    require_array, require_enum, require_integer_range, require_string, require_string_len,
};

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const MAX_LINES: usize = 500;

fn decimal_text(text: &str) -> bool {
    decimal_regex().is_match(text)
}

fn negative_text(text: &str) -> bool {
    text.starts_with('-') && !is_zero_decimal(text)
}

fn check_decimal(text: &str, sign: &str) -> Result<(), String> {
    if !decimal_text(text) {
        return Err("must be a finite decimal number".to_string());
    }
    match sign {
        "positive" => {
            if text.starts_with('-') || is_zero_decimal(text) {
                return Err("must be greater than zero".to_string());
            }
        }
        "nonNegative" => {
            if negative_text(text) {
                return Err("must not be negative".to_string());
            }
        }
        _ => {}
    }
    Ok(())
}

fn tax_rate_ok(text: &str) -> Result<(), String> {
    check_decimal(text, "nonNegative")?;
    let value: f64 = text // REAL: src/shared/ipc.ts:473
        .parse()
        .map_err(|_| "must be a finite number".to_string())?;
    if value > 100.0 {
        return Err("must be at most 100".to_string());
    }
    Ok(())
}

fn required_decimal(object: &Map<String, Value>, key: &str, sign: &str) -> Result<(), String> {
    let text = require_string(object, key)?;
    check_decimal(&text, sign).map_err(|message| format!("{key}: {message}"))
}

fn optional_decimal(object: &Map<String, Value>, key: &str, sign: &str) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(Value::String(text)) => {
            check_decimal(text, sign).map_err(|message| format!("{key}: {message}"))
        }
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn optional_tax_rate(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None => Ok(()),
        Some(Value::String(text)) => {
            tax_rate_ok(text).map_err(|message| format!("{key}: {message}"))
        }
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn required_tax_rate(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    let text = require_string(object, key)?;
    tax_rate_ok(&text).map_err(|message| format!("{key}: {message}"))
}

fn optional_nullable_string_len(
    object: &Map<String, Value>,
    key: &str,
    min: usize,
) -> Result<(), String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(()),
        Some(Value::String(_)) => require_string_len(object, key, min, None),
        Some(_) => Err(format!("{key}: not a string")),
    }
}

fn document_line(line: &Value, index: usize) -> Result<(), String> {
    let line = line
        .as_object()
        .ok_or_else(|| format!("lines[{index}]: not an object"))?;
    optional_string_len(line, "id", 1, None)?;
    optional_string_len(line, "itemId", 1, None)?;
    require_string_len(line, "description", 0, Some(500))?;
    required_decimal(line, "qty", "positive")?;
    required_decimal(line, "unitPrice", "nonNegative")?;
    required_tax_rate(line, "taxRate")?;
    optional_string_len(line, "taxCodeId", 1, None)
}

fn invoice_line(line: &Value, index: usize) -> Result<(), String> {
    let line = line
        .as_object()
        .ok_or_else(|| format!("lines[{index}]: not an object"))?;
    require_string_len(line, "itemId", 1, None)?;
    required_decimal(line, "qty", "positive")?;
    required_decimal(line, "unitPrice", "nonNegative")?;
    optional_tax_rate(line, "taxRate")?;
    optional_string_len(line, "taxCodeId", 1, None)
}

fn credit_note_line(line: &Value, index: usize) -> Result<(), String> {
    let line = line
        .as_object()
        .ok_or_else(|| format!("lines[{index}]: not an object"))?;
    optional_string_len(line, "itemId", 1, None)?;
    match line.get("description") {
        None => {}
        Some(Value::String(text)) => {
            if text.chars().count() > 500 {
                return Err(format!("lines[{index}]: description: too long"));
            }
        }
        Some(_) => return Err(format!("lines[{index}]: description: not a string")),
    }
    required_decimal(line, "qty", "positive")?;
    optional_decimal(line, "unitPrice", "nonNegative")?;
    optional_tax_rate(line, "taxRate")?;
    optional_string_len(line, "taxCodeId", 1, None)?;
    optional_bool(line, "restock")
}

fn lines(
    object: &Map<String, Value>,
    min: usize,
    validate: fn(&Value, usize) -> Result<(), String>,
) -> Result<(), String> {
    let items = require_array(object, "lines", min, MAX_LINES)?;
    for (index, item) in items.iter().enumerate() {
        validate(item, index)?;
    }
    Ok(())
}

fn optional_lines(
    object: &Map<String, Value>,
    min: usize,
    max: usize,
    validate: fn(&Value, usize) -> Result<(), String>,
) -> Result<(), String> {
    match object.get("lines") {
        None => Ok(()),
        Some(Value::Array(items)) => {
            if items.len() < min {
                return Err("lines: too short".to_string());
            }
            if items.len() > max {
                return Err("lines: too long".to_string());
            }
            for (index, item) in items.iter().enumerate() {
                validate(item, index)?;
            }
            Ok(())
        }
        Some(_) => Err("lines: not an array".to_string()),
    }
}

fn list_filters(object: &Map<String, Value>) -> Result<(), String> {
    optional_integer_range(object, "limit", 0, MAX_SAFE_INTEGER)?;
    optional_integer_range(object, "offset", 0, MAX_SAFE_INTEGER)?;
    optional_string_len(object, "customerId", 1, None)?;
    match object.get("status") {
        None => {}
        Some(Value::Array(items)) => {
            if items.len() > 10 {
                return Err("status: too long".to_string());
            }
            for item in items {
                match item {
                    Value::String(text) if !text.is_empty() && text.chars().count() <= 20 => {}
                    Value::String(_) => return Err("status: invalid string".to_string()),
                    _ => return Err("status: not a string".to_string()),
                }
            }
        }
        Some(_) => return Err("status: not an array".to_string()),
    }
    optional_integer_range(object, "from", 0, MAX_SAFE_INTEGER)?;
    optional_integer_range(object, "to", 0, MAX_SAFE_INTEGER)?;
    optional_bool(object, "overdueOnly")?;
    match object.get("search") {
        None => {}
        Some(Value::String(text)) if text.chars().count() <= 100 => {}
        Some(Value::String(_)) => return Err("search: too long".to_string()),
        Some(_) => return Err("search: not a string".to_string()),
    }
    Ok(())
}

fn create_document(object: &Map<String, Value>) -> Result<(), String> {
    require_string_len(object, "customerId", 1, None)?;
    require_string_len(object, "currencyCode", 1, None)?;
    optional_lines(object, 0, MAX_LINES, document_line)?;
    optional_decimal(object, "subtotal", "nonNegative")?;
    optional_decimal(object, "total", "nonNegative")?;
    optional_bool(object, "pricesIncludeTax")?;
    optional_integer_range(object, "fxRateLockedAt", 0, MAX_SAFE_INTEGER)
}

fn update_document(object: &Map<String, Value>) -> Result<(), String> {
    require_string_len(object, "id", 1, None)?;
    optional_string_len(object, "customerId", 1, None)?;
    optional_string_len(object, "currencyCode", 1, None)?;
    optional_bool(object, "pricesIncludeTax")?;
    optional_lines(object, 0, MAX_LINES, document_line)
}

fn create_invoice(object: &Map<String, Value>) -> Result<(), String> {
    require_string_len(object, "customerId", 1, None)?;
    require_string_len(object, "currencyCode", 1, None)?;
    optional_string_len(object, "salesOrderId", 1, None)?;
    optional_string_len(object, "salesQuoteId", 1, None)?;
    optional_decimal(object, "fxRateLocked", "positive")?;
    optional_integer_range(object, "fxRateLockedAt", 0, MAX_SAFE_INTEGER)?;
    lines(object, 1, invoice_line)?;
    optional_integer_range(object, "issuedAtUtc", 0, MAX_SAFE_INTEGER)?;
    optional_integer_range(object, "dueAtUtc", 0, MAX_SAFE_INTEGER)?;
    optional_bool(object, "pricesIncludeTax")
}

fn update_invoice(object: &Map<String, Value>) -> Result<(), String> {
    require_string_len(object, "invoiceId", 1, None)?;
    optional_string_len(object, "customerId", 1, None)?;
    optional_string_len(object, "currencyCode", 1, None)?;
    optional_nullable_string_len(object, "salesOrderId", 1)?;
    optional_decimal(object, "fxRateLocked", "positive")?;
    optional_lines(object, 1, MAX_LINES, invoice_line)?;
    optional_integer_range(object, "issuedAtUtc", 0, MAX_SAFE_INTEGER)?;
    optional_integer_range(object, "dueAtUtc", 0, MAX_SAFE_INTEGER)?;
    optional_bool(object, "pricesIncludeTax")
}

fn record_payment(object: &Map<String, Value>) -> Result<(), String> {
    require_string_len(object, "customerId", 1, None)?;
    require_string_len(object, "invoiceId", 1, None)?;
    required_decimal(object, "amount", "positive")?;
    require_string_len(object, "currencyCode", 1, None)?;
    match object.get("method") {
        None => {}
        Some(Value::String(_)) => {}
        Some(_) => return Err("method: not a string".to_string()),
    }
    match object.get("reference") {
        None => {}
        Some(Value::String(_)) => {}
        Some(_) => return Err("reference: not a string".to_string()),
    }
    optional_integer_range(object, "paidAtUtc", 0, MAX_SAFE_INTEGER)?;
    match object.get("cashAccountCode") {
        None => Ok(()),
        Some(Value::String(text))
            if text.len() >= 3 && text.len() <= 6 && text.chars().all(|c| c.is_ascii_digit()) =>
        {
            Ok(())
        }
        Some(_) => Err("cashAccountCode: invalid".to_string()),
    }
}

fn receipt(object: &Map<String, Value>) -> Result<(), String> {
    require_string_len(object, "customerId", 1, None)?;
    require_integer_range(object, "paidAtUtc", 0, MAX_SAFE_INTEGER)?;
    match object.get("cashAccountCode") {
        Some(Value::String(text))
            if text.len() >= 3 && text.len() <= 6 && text.chars().all(|c| c.is_ascii_digit()) => {}
        _ => return Err("cashAccountCode: invalid".to_string()),
    }
    match object.get("method") {
        None => {}
        Some(Value::String(text)) if text.chars().count() <= 50 => {}
        Some(_) => return Err("method: invalid".to_string()),
    }
    match object.get("reference") {
        None => {}
        Some(Value::String(text)) if text.chars().count() <= 200 => {}
        Some(_) => return Err("reference: invalid".to_string()),
    }
    let allocations = require_array(object, "allocations", 1, 200)?;
    for (index, allocation) in allocations.iter().enumerate() {
        let allocation = allocation
            .as_object()
            .ok_or_else(|| format!("allocations[{index}]: not an object"))?;
        require_string_len(allocation, "invoiceId", 1, None)?;
        required_decimal(allocation, "amount", "positive")?;
    }
    Ok(())
}

fn create_credit_note(object: &Map<String, Value>) -> Result<(), String> {
    optional_string_len(object, "invoiceId", 1, None)?;
    optional_string_len(object, "customerId", 1, None)?;
    optional_string_len(object, "currencyCode", 1, None)?;
    optional_decimal(object, "fxRateLocked", "positive")?;
    optional_integer_range(object, "issuedAtUtc", 0, MAX_SAFE_INTEGER)?;
    optional_bool(object, "pricesIncludeTax")?;
    match object.get("reason") {
        None => {}
        Some(Value::String(text)) if text.chars().count() <= 500 => {}
        Some(_) => return Err("reason: invalid".to_string()),
    }
    lines(object, 1, credit_note_line)
}

fn list_credit_notes(object: &Map<String, Value>) -> Result<(), String> {
    optional_string_len(object, "customerId", 1, None)?;
    optional_string_len(object, "invoiceId", 1, None)?;
    match object.get("status") {
        None => {}
        Some(Value::Array(items)) => {
            if items.len() > 3 {
                return Err("status: too long".to_string());
            }
            for item in items {
                let text = item
                    .as_str()
                    .ok_or_else(|| "status: not a string".to_string())?;
                if !matches!(text, "draft" | "posted" | "void") {
                    return Err("status: invalid option".to_string());
                }
            }
        }
        Some(_) => return Err("status: not an array".to_string()),
    }
    optional_integer_range(object, "limit", 0, MAX_SAFE_INTEGER)?;
    optional_integer_range(object, "offset", 0, MAX_SAFE_INTEGER)
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "sales:listQuotes" | "sales:listOrders" | "sales:listInvoices" => list_filters(object),
        "sales:createQuote" | "sales:createOrder" => create_document(object),
        "sales:updateQuote" | "sales:updateOrder" => update_document(object),
        "sales:updateQuoteStatus" => {
            require_string_len(object, "id", 1, None)?;
            require_enum(
                object,
                "status",
                &["draft", "sent", "accepted", "rejected", "invoiced"],
            )
        }
        "sales:updateOrderStatus" => {
            require_string_len(object, "id", 1, None)?;
            require_enum(
                object,
                "status",
                &["draft", "confirmed", "invoiced", "cancelled"],
            )
        }
        "sales:deleteQuote" | "sales:deleteOrder" | "sales:getQuote" | "sales:getOrder"
        | "sales:getInvoice" => require_string_len(object, "id", 1, None),
        "sales:createInvoice" => create_invoice(object),
        "sales:updateInvoice" => update_invoice(object),
        "sales:deleteInvoice" | "sales:voidInvoice" | "sales:postInvoice" => {
            require_string_len(object, "invoiceId", 1, None)
        }
        "sales:recordPayment" => record_payment(object),
        "sales:recordCustomerReceipt" => receipt(object),
        "sales:voidPayment" => require_string_len(object, "paymentId", 1, None),
        "sales:getARAgings" => optional_integer_range(object, "asOf", 0, MAX_SAFE_INTEGER),
        "sales:generateInvoicePdf" => require_string_len(object, "invoiceId", 1, None),
        "sales:listOpenInvoices" => require_string_len(object, "customerId", 1, None),
        "sales:listInvoicePayments" => require_string_len(object, "invoiceId", 1, None),
        "sales:getCustomerStatement" => {
            require_string_len(object, "customerId", 1, None)?;
            optional_integer_range(object, "from", 0, MAX_SAFE_INTEGER)?;
            optional_integer_range(object, "to", 0, MAX_SAFE_INTEGER)
        }
        "sales:createCreditNote" => create_credit_note(object),
        "sales:postCreditNote" | "sales:voidCreditNote" => {
            require_string_len(object, "creditNoteId", 1, None)
        }
        "sales:listCreditNotes" => list_credit_notes(object),
        "sales:getCreditNote" => require_string_len(object, "id", 1, None),
        "sales:getReturnableLines" => require_string_len(object, "invoiceId", 1, None),
        _ => Ok(()),
    }
}
