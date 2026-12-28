//! Printable invoice HTML (`generateInvoicePdf`).

use std::fs;
use std::path::Path;

use serde_json::{json, Value};

use super::*;
use crate::dispatch::Core;

fn esc(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

fn line_rows(lines: &Value) -> String {
    let Some(items) = lines.as_array() else {
        return String::new();
    };
    items
        .iter()
        .map(|line| {
            let text = |key: &str| esc(line.get(key).and_then(Value::as_str).unwrap_or(""));
            format!(
                "<tr>\n        <td>{}</td>\n        <td>{}</td>\n        <td>{}</td>\n        <td>{}</td>\n        <td style=\"text-align:right\">{}</td>\n      </tr>",
                text("itemId"),
                text("qty"),
                text("unitPrice"),
                text("taxRate"),
                text("lineTotal")
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub(crate) fn generate_invoice_pdf(core: &Core, payload: &Value) -> Value {
    let invoice_id = match opt_str(payload, "invoiceId") {
        Some(id) => id,
        None => return json!({ "ok": false, "reason": "invoiceId: required" }),
    };
    let conn = core.connection();
    let invoice = match invoicing::get_invoice(conn, invoice_id) {
        Ok(Some(invoice)) => invoice,
        Ok(None) => {
            return json!({ "ok": false, "reason": format!("invoice_not_found: {invoice_id}") })
        }
        Err(error) => return failure_envelope(error),
    };
    let lines = match invoicing::get_invoice_lines(conn, invoice_id) {
        Ok(lines) => lines,
        Err(error) => return failure_envelope(error),
    };
    let customer: Option<(String, String)> = conn
        .query_row(
            "SELECT code, name FROM customers WHERE id = ?",
            rusqlite::params![invoice["customerId"].as_str().unwrap_or("")],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .ok();
    let Some(dir) = core.exports_dir() else {
        return crate::guard::internal_error("no data folder");
    };
    let title = invoice["documentNumber"]
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| invoice_id.to_string());
    let customer_name = customer
        .as_ref()
        .map(|(_, name)| name.clone())
        .unwrap_or_else(|| invoice["customerId"].as_str().unwrap_or("").to_string());
    let customer_code = customer
        .as_ref()
        .map(|(code, _)| code.clone())
        .unwrap_or_default();
    let fx_at = invoice["fxRateLockedAt"]
        .as_i64()
        .map(|value| value.to_string())
        .unwrap_or_else(|| "-".to_string());
    let due = invoice["dueAtUtc"]
        .as_i64()
        .map(|value| value.to_string())
        .unwrap_or_else(|| "-".to_string());
    let html = format!(
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\" />\n<title>Invoice {title}</title>\n<style>\n  body {{ font-family: system-ui, sans-serif; max-width: 720px; margin: 2rem auto; color: #111; }}\n  h1 {{ font-size: 1.4rem; margin-bottom: 0.25rem; }}\n  .muted {{ color: #666; }}\n  table {{ width: 100%; border-collapse: collapse; margin-top: 1rem; }}\n  th, td {{ border: 1px solid #ccc; padding: 0.4rem 0.6rem; text-align: left; }}\n  th {{ background: #f5f5f5; }}\n  .totals {{ margin-top: 1rem; text-align: right; }}\n  .totals div {{ padding: 0.15rem 0; }}\n</style>\n</head>\n<body>\n<h1>Invoice</h1>\n<div class=\"muted\">{title}</div>\n<div>Customer: {name} ({code})</div>\n<div>Currency: {currency} \u{b7} FX locked: {fx} @ {fx_at}</div>\n<div>Status: {status} \u{b7} Due: {due}</div>\n<table>\n<thead><tr><th>Item</th><th>Qty</th><th>Unit</th><th>Tax %</th><th style=\"text-align:right\">Total</th></tr></thead>\n<tbody>\n{rows}\n</tbody>\n</table>\n<div class=\"totals\">\n  <div>Subtotal: {subtotal}</div>\n  <div>Tax: {tax}</div>\n  <div><strong>Total: {total}</strong></div>\n</div>\n</body>\n</html>",
        title = esc(&title),
        name = esc(&customer_name),
        code = esc(&customer_code),
        currency = esc(invoice["currencyCode"].as_str().unwrap_or("")),
        fx = esc(invoice["fxRateLocked"].as_str().unwrap_or("")),
        fx_at = esc(&fx_at),
        status = esc(invoice["status"].as_str().unwrap_or("")),
        due = esc(&due),
        rows = line_rows(&lines),
        subtotal = esc(invoice["subtotal"].as_str().unwrap_or("")),
        tax = esc(invoice["taxAmount"].as_str().unwrap_or("")),
        total = esc(invoice["total"].as_str().unwrap_or("")),
    );
    if let Err(error) = fs::create_dir_all(&dir) {
        return crate::guard::internal_error(&error.to_string());
    }
    let path = dir.join(format!("invoice-{invoice_id}.html"));
    if let Err(error) = fs::write(&path, html) {
        return crate::guard::internal_error(&error.to_string());
    }
    json!({ "ok": true, "path": path_string(&path) })
}

fn path_string(path: &Path) -> String {
    path.to_string_lossy().to_string()
}
